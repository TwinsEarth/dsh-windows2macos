/**
 * TeamAgent sandbox: a workspace is either a Docker container started through the host Docker
 * socket with the real repository bind-mounted, or a local directory executed with the host
 * toolchain (LoopForge's "local runner" mode).
 */

import { spawn as nodeSpawn } from 'node:child_process';
import http from 'node:http';
import { existsSync as fsExistsSync } from 'node:fs';
import { join } from 'node:path';
import { TEAM_AGENT_CODE, clampText, fail, isValidId } from './shared.mjs';

export const DEFAULT_SANDBOX_IMAGE = 'node:22-bookworm';
export const SANDBOX_MODES = Object.freeze(['auto', 'docker', 'local']);
export const SANDBOX_MOUNT_PATH = '/workspace/repo';
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

export function resolveDockerSocketPath(env = process.env, platform = process.platform) {
  if (env && typeof env.W2M_DOCKER_SOCKET === 'string' && env.W2M_DOCKER_SOCKET.trim() !== '') {
    return env.W2M_DOCKER_SOCKET.trim();
  }
  return platform === 'win32' ? '\\\\.\\pipe\\docker_engine' : '/var/run/docker.sock';
}

/** Docker's multiplexed stream framing: 1 byte type, 3 zero bytes, 4 byte big-endian size. */
export function demuxDockerStream(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  let stdout = '';
  let stderr = '';
  let offset = 0;
  let framed = false;
  while (offset + 8 <= buf.length) {
    const type = buf[offset];
    const size = buf.readUInt32BE(offset + 4);
    if (type > 2 || offset + 8 + size > buf.length) break;
    const chunk = buf.subarray(offset + 8, offset + 8 + size).toString('utf8');
    if (type === 2) stderr += chunk;
    else stdout += chunk;
    offset += 8 + size;
    framed = true;
  }
  if (!framed && offset === 0) return { stdout: buf.toString('utf8'), stderr: '' };
  if (offset < buf.length) stdout += buf.subarray(offset).toString('utf8');
  return { stdout, stderr };
}

/**
 * Minimal Docker Engine HTTP client over a unix socket / named pipe. `requestImpl` is injectable so
 * tests never touch a real socket.
 */
export function createDockerTransport({ socketPath, requestImpl, timeoutMs = 15_000 } = {}) {
  const socket = socketPath ?? resolveDockerSocketPath();
  const request = ({ method = 'GET', path, body, timeout = timeoutMs, headers = {} } = {}) => {
    if (typeof requestImpl === 'function') {
      return Promise.resolve(requestImpl({ method, path, body, headers, timeout, socketPath: socket })).then(
        (response) => {
          const status = Number(response?.status ?? 0);
          const buffer = Buffer.isBuffer(response?.body)
            ? response.body
            : Buffer.from(typeof response?.body === 'string' ? response.body : JSON.stringify(response?.json ?? {}));
          return {
            ok: response?.ok ?? (status >= 200 && status < 300),
            status,
            buffer,
            text: buffer.toString('utf8'),
            json: response?.json !== undefined ? response.json : tryJson(buffer),
            error: response?.error,
          };
        },
      );
    }
    return new Promise((resolvePromise) => {
      const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      const req = http.request(
        {
          socketPath: socket,
          method,
          path,
          headers: {
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
            ...headers,
          },
          timeout,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            const status = res.statusCode ?? 0;
            resolvePromise({
              ok: status >= 200 && status < 300,
              status,
              buffer,
              text: buffer.toString('utf8'),
              json: tryJson(buffer),
            });
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error(`docker request timed out after ${timeout}ms`));
      });
      req.on('error', (error) => {
        resolvePromise({ ok: false, status: 0, buffer: Buffer.alloc(0), text: '', json: null, error: error.message });
      });
      if (payload) req.write(payload);
      req.end();
    });
  };
  return { socketPath: socket, request };
}

function tryJson(buffer) {
  const text = buffer.toString('utf8').trim();
  if (text === '' || (text[0] !== '{' && text[0] !== '[')) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function quoteShell(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function createDockerSandboxHost({ transport, image = DEFAULT_SANDBOX_IMAGE, now = () => new Date().toISOString() } = {}) {
  if (!transport) throw new TypeError('transport is required');

  async function ping() {
    const res = await transport.request({ method: 'GET', path: '/_ping' });
    return res.ok && res.status === 200;
  }

  async function removeContainer(containerId) {
    if (!containerId) return { ok: false };
    return transport.request({ method: 'DELETE', path: `/containers/${encodeURIComponent(containerId)}?force=1` });
  }

  async function execRaw(containerId, { cmd, cwd, timeoutMs = 120_000, env } = {}) {
    if (!containerId) return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, 'containerId is required');
    const argv = Array.isArray(cmd) ? cmd.map(String) : ['sh', '-c', String(cmd ?? '')];
    const envList = env && typeof env === 'object' ? Object.entries(env).map(([key, value]) => `${key}=${value}`) : [];
    const created = await transport.request({
      method: 'POST',
      path: `/containers/${encodeURIComponent(containerId)}/exec`,
      body: {
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Cmd: argv,
        ...(cwd ? { WorkingDir: cwd } : {}),
        ...(envList.length > 0 ? { Env: envList } : {}),
      },
      timeout: timeoutMs,
    });
    if (!created.ok || !created.json?.Id) {
      return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, `exec create failed: ${created.text || created.error || created.status}`);
    }
    const execId = created.json.Id;
    const started = await transport.request({
      method: 'POST',
      path: `/exec/${encodeURIComponent(execId)}/start`,
      body: { Detach: false, Tty: false },
      timeout: timeoutMs,
    });
    if (!started.ok) {
      return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, `exec start failed: ${started.text || started.error || started.status}`);
    }
    const demuxed = demuxDockerStream(started.buffer ?? Buffer.from(started.text ?? '', 'utf8'));
    const inspected = await transport.request({ method: 'GET', path: `/exec/${encodeURIComponent(execId)}/json` });
    const exitCode = Number.isInteger(inspected.json?.ExitCode) ? inspected.json.ExitCode : 0;
    return {
      ok: true,
      exitCode,
      stdout: clampText(demuxed.stdout, 64_000),
      stderr: clampText(demuxed.stderr, 32_000),
    };
  }

  async function exec(workspace, { cmd, cwd, timeoutMs, env } = {}) {
    const workdir = cwd ? (cwd.startsWith('/') ? cwd : join(workspace.mountPath, cwd)) : workspace.mountPath;
    const result = await execRaw(workspace.containerId, { cmd, cwd: workdir, timeoutMs, env });
    if (!result.ok) return result;
    return { ...result, ok: result.exitCode === 0 };
  }

  async function createWorkspace({ id, repoPath, branch, mountPath = SANDBOX_MOUNT_PATH, timeoutMs } = {}) {
    if (!isValidId(id)) return fail(TEAM_AGENT_CODE.ID_INVALID, String(id));
    if (typeof repoPath !== 'string' || repoPath.trim() === '') {
      return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, 'repoPath is required');
    }
    if (branch !== undefined && branch !== null && branch !== '' && !BRANCH_PATTERN.test(branch)) {
      return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, `branch name is not allowed: ${branch}`);
    }
    const body = {
      Image: image,
      Cmd: ['sleep', 'infinity'],
      WorkingDir: mountPath,
      HostConfig: { Binds: [`${repoPath}:${mountPath}`], AutoRemove: false },
      Labels: { 'w2m.team-agent': '1', 'w2m.team-agent.workspace': id },
    };
    let created = await transport.request({
      method: 'POST',
      path: `/containers/create?name=${encodeURIComponent(`w2m-ta-${id}`)}`,
      body,
      timeout: timeoutMs,
    });
    if (created.status === 409) {
      created = await transport.request({ method: 'POST', path: '/containers/create', body, timeout: timeoutMs });
    }
    if (!created.ok || !created.json?.Id) {
      return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, `container create failed: ${created.text || created.error || created.status}`);
    }
    const containerId = created.json.Id;
    const started = await transport.request({
      method: 'POST',
      path: `/containers/${encodeURIComponent(containerId)}/start`,
      timeout: timeoutMs,
    });
    if (!started.ok) {
      await removeContainer(containerId);
      return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, `container start failed: ${started.text || started.error || started.status}`);
    }
    if (branch) {
      const checkout = await exec(
        { containerId, mountPath },
        { cmd: ['sh', '-c', `git -C ${quoteShell(mountPath)} checkout ${quoteShell(branch)}`], timeoutMs },
      );
      if (!checkout.ok) {
        await removeContainer(containerId);
        return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, `git checkout ${branch} failed: ${checkout.stderr || checkout.stdout}`);
      }
    }
    return {
      ok: true,
      workspace: {
        id,
        node: 'docker',
        containerId,
        repoPath,
        mountPath,
        branch: branch ?? null,
        image,
        createdAt: now(),
      },
    };
  }

  async function containerAction(workspace, action) {
    const containerId = typeof workspace === 'string' ? workspace : workspace?.containerId;
    if (!containerId) return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, 'containerId is required');
    const res = await transport.request({
      method: 'POST',
      path: `/containers/${encodeURIComponent(containerId)}/${action}`,
    });
    if (!res.ok && res.status !== 304) {
      return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, `${action} failed: ${res.text || res.error || res.status}`);
    }
    return { ok: true, containerId, action };
  }

  return {
    node: 'docker',
    ping,
    createWorkspace,
    exec,
    execRaw,
    pause: (workspace) => containerAction(workspace, 'pause'),
    resume: (workspace) => containerAction(workspace, 'unpause'),
    remove: async (workspace) => {
      const containerId = typeof workspace === 'string' ? workspace : workspace?.containerId;
      const res = await removeContainer(containerId);
      return res.ok || res.status === 404 ? { ok: true } : fail(TEAM_AGENT_CODE.SANDBOX_FAILED, res.text || res.error);
    },
  };
}

/** Spawn-based local command runner; used for the local sandbox and by script nodes. */
export function createLocalRunner({ spawnImpl = nodeSpawn, maxOutputBytes = 64_000, defaultTimeoutMs = 120_000 } = {}) {
  function run({ cmd, cwd, timeoutMs = defaultTimeoutMs, env } = {}) {
    const argv = Array.isArray(cmd) ? cmd.map(String) : null;
    const command = argv ? argv[0] : String(cmd ?? '');
    const args = argv ? argv.slice(1) : [];
    return new Promise((resolvePromise) => {
      let child;
      try {
        child = argv
          ? spawnImpl(command, args, { cwd, env: env ? { ...process.env, ...env } : process.env, stdio: ['ignore', 'pipe', 'pipe'] })
          : spawnImpl(command, [], { cwd, shell: true, env: env ? { ...process.env, ...env } : process.env, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        resolvePromise({ ok: false, code: TEAM_AGENT_CODE.EXECUTOR_FAILED, detail: error.message, exitCode: null, stdout: '', stderr: '', timedOut: false });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // process already gone
        }
      }, Math.max(1, timeoutMs));
      if (typeof timer.unref === 'function') timer.unref();
      const finish = (exitCode, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const ok = exitCode === 0 && !error && !timedOut;
        resolvePromise({
          ok,
          ...(ok ? {} : { code: timedOut ? TEAM_AGENT_CODE.EXECUTOR_FAILED : TEAM_AGENT_CODE.EXECUTOR_FAILED }),
          ...(error ? { detail: error.message } : {}),
          exitCode: exitCode ?? null,
          stdout: clampText(stdout, maxOutputBytes),
          stderr: clampText(stderr, maxOutputBytes),
          timedOut,
        });
      };
      child.stdout?.on('data', (chunk) => {
        if (stdout.length < maxOutputBytes) stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk) => {
        if (stderr.length < maxOutputBytes) stderr += chunk.toString('utf8');
      });
      child.on('error', (error) => finish(null, error));
      child.on('close', (code) => finish(code ?? 1));
    });
  }
  return { run };
}

export function createLocalSandboxHost({ runner, now = () => new Date().toISOString(), exists = fsExistsSync } = {}) {
  if (!runner) throw new TypeError('runner is required');
  return {
    node: 'local',
    async ping() {
      return true;
    },
    async createWorkspace({ id, repoPath, branch, mountPath } = {}) {
      if (!isValidId(id)) return fail(TEAM_AGENT_CODE.ID_INVALID, String(id));
      if (typeof repoPath !== 'string' || repoPath.trim() === '') {
        return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, 'repoPath is required for a local workspace');
      }
      if (!exists(repoPath)) return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, `repoPath does not exist: ${repoPath}`);
      if (branch !== undefined && branch !== null && branch !== '' && !BRANCH_PATTERN.test(branch)) {
        return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, `branch name is not allowed: ${branch}`);
      }
      return {
        ok: true,
        workspace: {
          id,
          node: 'local',
          repoPath,
          mountPath: mountPath ?? repoPath,
          branch: branch ?? null,
          checkedOut: !branch,
          paused: false,
          createdAt: now(),
        },
      };
    },
    async exec(workspace, { cmd, cwd, timeoutMs, env } = {}) {
      if (!workspace?.repoPath) return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, 'workspace is required');
      if (workspace.branch && !workspace.checkedOut) {
        const checkout = await runner.run({ cmd: ['git', '-C', workspace.repoPath, 'checkout', workspace.branch], timeoutMs });
        if (!checkout.ok) {
          return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, `git checkout ${workspace.branch} failed: ${checkout.stderr || checkout.stdout || checkout.detail}`);
        }
        workspace.checkedOut = true;
      }
      const workdir = cwd ? (cwd.startsWith('/') || /^[A-Za-z]:/.test(cwd) ? cwd : join(workspace.mountPath, cwd)) : workspace.mountPath;
      return runner.run({ cmd, cwd: workdir, timeoutMs, env });
    },
    async pause(workspace) {
      if (workspace) workspace.paused = true;
      return { ok: true };
    },
    async resume(workspace) {
      if (workspace) workspace.paused = false;
      return { ok: true };
    },
    async remove() {
      return { ok: true };
    },
  };
}

/**
 * Chooses docker or local. In `auto` mode the docker socket is pinged once and the answer cached for
 * the lifetime of the manager; an explicit `docker` mode that cannot reach the socket reports
 * SANDBOX_DOCKER_UNAVAILABLE instead of silently downgrading.
 */
export function createSandboxManager({
  mode = 'auto',
  transport,
  socketPath,
  image = DEFAULT_SANDBOX_IMAGE,
  localRunner,
  runner,
  spawnImpl,
  now = () => new Date().toISOString(),
  exists = fsExistsSync,
} = {}) {
  const requested = SANDBOX_MODES.includes(mode) ? mode : 'auto';
  const effectiveTransport = transport ?? createDockerTransport({ socketPath: socketPath ?? resolveDockerSocketPath(), requestImpl: spawnImpl?.requestImpl });
  const dockerHost = createDockerSandboxHost({ transport: effectiveTransport, image, now });
  const localHost = createLocalSandboxHost({ runner: localRunner ?? runner ?? createLocalRunner({ spawnImpl }), now, exists });
  let cached = requested === 'auto' ? null : requested;

  async function resolveMode() {
    if (cached) return cached;
    let available = false;
    try {
      available = await dockerHost.ping();
    } catch {
      available = false;
    }
    cached = available ? 'docker' : 'local';
    return cached;
  }

  function hostFor(workspace) {
    const node = workspace?.node ?? cached;
    return node === 'docker' ? dockerHost : localHost;
  }

  return {
    image,
    requestedMode: requested,
    resolved: () => cached,
    docker: () => dockerHost,
    local: () => localHost,
    resolveMode,
    async createWorkspace(options = {}) {
      const resolved = await resolveMode();
      if (resolved === 'docker') {
        const result = await dockerHost.createWorkspace(options);
        return result;
      }
      if (requested === 'docker') {
        return fail(TEAM_AGENT_CODE.SANDBOX_DOCKER_UNAVAILABLE, 'docker mode requested but the socket is unreachable');
      }
      return localHost.createWorkspace(options);
    },
    async exec(workspace, spec) {
      return hostFor(workspace).exec(workspace, spec);
    },
    async pause(workspace) {
      return hostFor(workspace).pause(workspace);
    },
    async resume(workspace) {
      return hostFor(workspace).resume(workspace);
    },
    async remove(workspace) {
      return hostFor(workspace).remove(workspace);
    },
    /** Human takeover: mark the workspace as manually owned so automation stops touching it. */
    takeover(workspace, { by } = {}) {
      if (!workspace) return fail(TEAM_AGENT_CODE.SANDBOX_FAILED, 'workspace is required');
      const updated = { ...workspace, takeover: { by: typeof by === 'string' ? by : 'human', at: now() } };
      return { ok: true, workspace: updated };
    },
  };
}