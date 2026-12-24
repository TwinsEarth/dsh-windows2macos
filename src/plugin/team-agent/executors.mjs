/**
 * TeamAgent executors: the ten coding CLIs that do the actual work.
 *
 * The catalog is data, not code: each executor declares its binary, how the prompt is delivered
 * (argv or stdin), a model flag and the per-permission-mode arguments. Nothing here spawns a
 * process at import time; `detectExecutors` only walks PATH and `createExecutorRunner` spawns with
 * `shell: false` so a prompt can never become a shell command.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { TEAM_AGENT_CODE, fail } from './shared.mjs';

export const PERMISSION_MODES = Object.freeze(['confirm', 'auto-review', 'full-auto']);

/**
 * The ten LoopForge-compatible executors. `permissionArgs` maps the three permission modes onto
 * each CLI's own flag vocabulary; an empty list means the CLI has no such switch and the mode is
 * enforced by the human gate / reviewer instead.
 */
export const EXECUTORS = Object.freeze([
  {
    id: 'codebuddy',
    label: 'CodeBuddy',
    bin: 'codebuddy',
    aliases: ['code-buddy'],
    prompt: { mode: 'argv', flag: '-p' },
    argsPrefix: [],
    modelFlag: '--model',
    permissionArgs: { confirm: [], 'auto-review': [], 'full-auto': ['--dangerously-skip-permissions'] },
  },
  {
    id: 'codex',
    label: 'Codex',
    bin: 'codex',
    aliases: [],
    prompt: { mode: 'argv', flag: null },
    argsPrefix: ['exec'],
    modelFlag: '--model',
    permissionArgs: {
      confirm: ['--sandbox', 'read-only'],
      'auto-review': ['--sandbox', 'workspace-write'],
      'full-auto': ['--full-auto'],
    },
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    bin: 'claude',
    aliases: ['claude'],
    prompt: { mode: 'argv', flag: '-p' },
    argsPrefix: [],
    modelFlag: '--model',
    permissionArgs: {
      confirm: ['--permission-mode', 'default'],
      'auto-review': ['--permission-mode', 'acceptEdits'],
      'full-auto': ['--permission-mode', 'bypassPermissions'],
    },
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    bin: 'opencode',
    aliases: ['open-code'],
    prompt: { mode: 'argv', flag: null },
    argsPrefix: ['run'],
    modelFlag: '-m',
    permissionArgs: { confirm: [], 'auto-review': [], 'full-auto': [] },
  },
  {
    id: 'cursor',
    label: 'Cursor CLI',
    bin: 'cursor-agent',
    aliases: ['cursor-cli', 'cursor-agent'],
    prompt: { mode: 'argv', flag: '-p' },
    argsPrefix: [],
    modelFlag: '--model',
    permissionArgs: {
      confirm: [],
      'auto-review': ['--force'],
      'full-auto': ['--force'],
    },
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    bin: 'agy',
    aliases: ['agy'],
    prompt: { mode: 'argv', flag: '-p' },
    argsPrefix: [],
    modelFlag: '--model',
    permissionArgs: { confirm: [], 'auto-review': [], 'full-auto': ['--yolo'] },
  },
  {
    id: 'kimi',
    label: 'Kimi Code',
    bin: 'kimi',
    aliases: ['kimi-code'],
    prompt: { mode: 'argv', flag: '-p' },
    argsPrefix: [],
    modelFlag: '--model',
    permissionArgs: { confirm: [], 'auto-review': [], 'full-auto': ['--yolo'] },
  },
  {
    id: 'pi',
    label: 'Pi',
    bin: 'pi',
    aliases: [],
    prompt: { mode: 'argv', flag: '-p' },
    argsPrefix: [],
    modelFlag: '--model',
    permissionArgs: { confirm: [], 'auto-review': [], 'full-auto': [] },
  },
  {
    id: 'dsh',
    label: 'DeepSeek Harness',
    bin: 'dsh',
    aliases: ['deepseek-harness', 'deepseek'],
    prompt: { mode: 'argv', flag: '-p' },
    argsPrefix: [],
    modelFlag: '--model',
    permissionArgs: { confirm: [], 'auto-review': [], 'full-auto': [] },
  },
  {
    id: 'zcode',
    label: 'ZCode',
    bin: 'zcode',
    aliases: ['z-code'],
    prompt: { mode: 'argv', flag: '-p' },
    argsPrefix: [],
    modelFlag: '--model',
    permissionArgs: { confirm: [], 'auto-review': [], 'full-auto': [] },
  },
]);

export const EXECUTOR_IDS = Object.freeze(EXECUTORS.map((executor) => executor.id));

export function isExecutorId(id) {
  return typeof id === 'string' && EXECUTORS.some((executor) => executor.id === id);
}

/** Look up by id or alias. Returns the catalog entry (frozen) or null. */
export function getExecutor(id) {
  if (typeof id !== 'string') return null;
  const wanted = id.trim().toLowerCase();
  return (
    EXECUTORS.find((executor) => executor.id === wanted || executor.aliases.includes(wanted)) ?? null
  );
}

function cloneExecutor(executor) {
  return {
    ...executor,
    aliases: [...executor.aliases],
    prompt: { ...executor.prompt },
    argsPrefix: [...executor.argsPrefix],
    permissionArgs: Object.fromEntries(
      PERMISSION_MODES.map((mode) => [mode, [...(executor.permissionArgs?.[mode] ?? [])]]),
    ),
  };
}

/**
 * Resolve an executor with optional operator overrides (`executorOverrides: { codex: { bin: '...' } }`).
 * Only the fields a user may reasonably override are merged; an unknown id is refused, not guessed.
 */
export function resolveExecutor(id, overrides) {
  const base = getExecutor(id);
  if (base === null) return fail(TEAM_AGENT_CODE.EXECUTOR_UNKNOWN, String(id));
  const merged = cloneExecutor(base);
  const override =
    overrides && typeof overrides === 'object' ? overrides[base.id] ?? overrides[id] : undefined;
  if (override && typeof override === 'object') {
    if (typeof override.bin === 'string' && override.bin.trim() !== '') merged.bin = override.bin.trim();
    if (Array.isArray(override.argsPrefix)) merged.argsPrefix = override.argsPrefix.map(String);
    if (typeof override.modelFlag === 'string') merged.modelFlag = override.modelFlag;
    if (Array.isArray(override.extraArgs)) merged.extraArgs = override.extraArgs.map(String);
    if (override.permissionArgs && typeof override.permissionArgs === 'object') {
      for (const mode of PERMISSION_MODES) {
        if (Array.isArray(override.permissionArgs[mode])) {
          merged.permissionArgs[mode] = override.permissionArgs[mode].map(String);
        }
      }
    }
  }
  merged.extraArgs = Array.isArray(merged.extraArgs) ? merged.extraArgs : [];
  return { ok: true, executor: merged };
}

/** Public, serialisable catalog (no functions). */
export function listExecutors() {
  return EXECUTORS.map((executor) => ({
    id: executor.id,
    label: executor.label,
    bin: executor.bin,
    aliases: [...executor.aliases],
    prompt: { ...executor.prompt },
    modelFlag: executor.modelFlag,
    permissionArgs: cloneExecutor(executor).permissionArgs,
  }));
}

function isExecutableOnPath(bin, { pathEnv, pathExt, platform, exists }) {
  const exts = platform === 'win32' ? pathExt : [''];
  for (const dir of pathEnv.split(platform === 'win32' ? ';' : delimiter)) {
    if (dir === '') continue;
    for (const ext of exts) {
      const candidate = join(dir, `${bin}${ext}`);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Report which of the ten CLIs exist on this machine. Pure PATH scan — nothing is spawned, so a
 * status call never starts a coding agent by accident.
 */
export function detectExecutors(options = {}) {
  const platform = options.platform ?? process.platform;
  const pathEnv = options.pathEnv ?? process.env.PATH ?? '';
  const pathExt = options.pathExt ?? (platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : ['']);
  const exists = typeof options.exists === 'function' ? options.exists : existsSync;
  return EXECUTORS.map((executor) => {
    const resolved = resolveExecutor(executor.id, options.overrides);
    const spec = resolved.ok ? resolved.executor : cloneExecutor(executor);
    const found = isExecutableOnPath(spec.bin, { pathEnv, pathExt, platform, exists });
    return {
      id: executor.id,
      label: executor.label,
      bin: spec.bin,
      available: found !== null,
      path: found,
    };
  });
}

/**
 * Build the argv for one executor run. Never a shell string: the prompt is either one argv entry
 * or written to stdin, so quotes, newlines and `$(...)` in a requirement stay data.
 */
export function buildExecutorInvocation(id, options = {}) {
  const resolved = resolveExecutor(id, options.overrides);
  if (!resolved.ok) return resolved;
  const executor = resolved.executor;
  const permissionMode = options.permissionMode ?? 'confirm';
  if (!PERMISSION_MODES.includes(permissionMode)) {
    return fail(TEAM_AGENT_CODE.INPUT_INVALID, `permissionMode must be one of ${PERMISSION_MODES.join('|')}`);
  }
  const prompt = typeof options.prompt === 'string' ? options.prompt : '';
  if (prompt === '') return fail(TEAM_AGENT_CODE.INPUT_INVALID, 'prompt is required');
  const args = [...executor.argsPrefix];
  if (typeof options.model === 'string' && options.model.trim() !== '' && executor.modelFlag) {
    args.push(executor.modelFlag, options.model.trim());
  }
  args.push(...(executor.permissionArgs[permissionMode] ?? []));
  args.push(...executor.extraArgs);
  if (Array.isArray(options.extraArgs)) args.push(...options.extraArgs.map(String));
  let stdin = null;
  if (executor.prompt.mode === 'stdin') {
    stdin = prompt;
  } else if (executor.prompt.flag) {
    args.push(executor.prompt.flag, prompt);
  } else {
    args.push(prompt);
  }
  return {
    ok: true,
    executor: executor.id,
    command: executor.bin,
    args,
    stdin,
    cwd: typeof options.cwd === 'string' ? options.cwd : null,
    permissionMode,
  };
}

/** The invocation with the prompt body collapsed, safe to store in a run event. */
export function summarizeInvocation(invocation) {
  if (!invocation || invocation.ok === false) return { ok: false, code: invocation?.code ?? null };
  return {
    executor: invocation.executor,
    command: invocation.command,
    args: invocation.args.map((arg) => (arg.length > 120 ? `${arg.slice(0, 117)}...` : arg)),
    stdin: invocation.stdin === null ? null : `${invocation.stdin.length} chars`,
    cwd: invocation.cwd,
    permissionMode: invocation.permissionMode,
  };
}

/**
 * Spawn one executor. The spawn function is injectable so the engine suite can drive the whole
 * SOP pipeline without installing any coding CLI.
 */
export function createExecutorRunner(options = {}) {
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const defaultTimeoutMs = Number.isFinite(options.defaultTimeoutMs) ? options.defaultTimeoutMs : 10 * 60_000;
  const maxOutputBytes = Number.isFinite(options.maxOutputBytes) ? options.maxOutputBytes : 64 * 1024;

  function run(id, runOptions = {}) {
    const invocation = buildExecutorInvocation(id, runOptions);
    if (!invocation.ok) return Promise.resolve(invocation);
    const timeoutMs = Number.isFinite(runOptions.timeoutMs) ? runOptions.timeoutMs : defaultTimeoutMs;
    const startedAt = now();
    return new Promise((resolvePromise) => {
      let child;
      try {
        child = spawnImpl(invocation.command, invocation.args, {
          cwd: invocation.cwd ?? undefined,
          env: runOptions.env ?? process.env,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        resolvePromise({
          ok: false,
          code: TEAM_AGENT_CODE.EXECUTOR_FAILED,
          detail: error instanceof Error ? error.message : String(error),
          executor: invocation.executor,
          command: invocation.command,
          args: invocation.args,
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '',
          durationMs: now() - startedAt,
          timedOut: false,
        });
        return;
      }
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      const append = (chunk, which) => {
        const text = chunk.toString('utf8');
        if (which === 'stdout') stdout = (stdout + text).slice(-maxOutputBytes);
        else stderr = (stderr + text).slice(-maxOutputBytes);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
          setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              /* already gone */
            }
          }, 1_000).unref?.();
        } catch {
          /* already gone */
        }
      }, Math.max(1, timeoutMs));
      timer.unref?.();
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(result);
      };
      child.stdout?.on('data', (chunk) => append(chunk, 'stdout'));
      child.stderr?.on('data', (chunk) => append(chunk, 'stderr'));
      child.on('error', (error) => {
        finish({
          ok: false,
          code: TEAM_AGENT_CODE.EXECUTOR_FAILED,
          detail: error.message,
          executor: invocation.executor,
          command: invocation.command,
          args: invocation.args,
          exitCode: null,
          signal: null,
          stdout,
          stderr,
          durationMs: now() - startedAt,
          timedOut,
        });
      });
      child.on('close', (exitCode, signal) => {
        finish({
          ok: exitCode === 0 && !timedOut,
          executor: invocation.executor,
          command: invocation.command,
          args: invocation.args,
          exitCode,
          signal,
          stdout,
          stderr,
          durationMs: now() - startedAt,
          timedOut,
          ...(exitCode === 0 && !timedOut ? {} : { code: TEAM_AGENT_CODE.EXECUTOR_FAILED }),
        });
      });
      try {
        if (invocation.stdin !== null) child.stdin?.write(invocation.stdin);
        child.stdin?.end();
      } catch {
        /* the child may have exited before stdin was written */
      }
    });
  }

  return { run };
}