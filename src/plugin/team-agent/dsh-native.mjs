/**
 * Native DSH host executor for TeamAgent.
 *
 * When W2M runs as a plugin inside the DSH desktop client, the host already owns a live agent
 * runtime (`ctx.subagents` + an in-process `spawn` provider + `ctx.agents`). Requiring the user to
 * install an external coding CLI there makes no sense: the client itself can spawn an isolated
 * child Agent with the same model/tools and a chosen working directory.
 *
 * This bridge exposes that host capability as the `dsh` executor:
 * - detection: reports `dsh` available without scanning PATH;
 * - execution: starts a child activation with `delivery: 'caller'`, waits for its final output,
 *   and maps it to the same result shape as the CLI runner.
 *
 * It is a no-op outside a DSH host (plain CLI, unit tests): `isAvailable()` stays false and the
 * regular PATH detector / spawn runner keep working unchanged.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { TEAM_AGENT_CODE } from './shared.mjs';
import { detectExecutors } from './executors.mjs';

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

function contentBlocksToText(output) {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return '';
  return output
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object' && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter((text) => text !== '')
    .join('\n');
}

export function createDshNativeExecutor(ctx, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const providerName = typeof options.provider === 'string' && options.provider !== '' ? options.provider : 'spawn';
  const toolContext = new AsyncLocalStorage();

  const readService = (name) => {
    try {
      if (typeof ctx?.get === 'function') {
        const service = ctx.get(name);
        if (service !== undefined && service !== null) return service;
      }
    } catch {
      /* a host without the service registry or without that service */
    }
    try {
      return ctx?.[name] ?? null;
    } catch {
      return null;
    }
  };

  function subagents() {
    const service = readService('subagents');
    return service && typeof service.startActivation === 'function' ? service : null;
  }

  function agents() {
    const service = readService('agents');
    return service && typeof service.list === 'function' ? service : null;
  }

  function isAvailable() {
    const runtime = subagents();
    const registry = agents();
    if (!runtime || !registry) return false;
    try {
      if (typeof runtime.getProvider === 'function' && !runtime.getProvider(providerName)) return false;
    } catch {
      return false;
    }
    return true;
  }

  /** Run `fn` with the calling tool's `exec.agent` / `exec.signal` visible to nested async calls. */
  function withToolExec(exec, fn) {
    if (!exec || typeof exec !== 'object') return fn();
    return toolContext.run({ agent: exec.agent ?? null, signal: exec.signal ?? null }, fn);
  }

  function pickParent() {
    const registry = agents();
    if (!registry) return null;
    const live = (candidate) => {
      if (!candidate || typeof candidate !== 'object') return false;
      try {
        return typeof registry.get === 'function' ? registry.get(candidate.id) === candidate : true;
      } catch {
        return false;
      }
    };
    const fromTool = toolContext.getStore()?.agent;
    if (live(fromTool)) return fromTool;
    try {
      const initiator = typeof registry.currentInitiator === 'function' ? registry.currentInitiator() : null;
      if (live(initiator)) return initiator;
    } catch {
      /* called outside an initiator-scoped boundary */
    }
    try {
      const liveAgents = registry.list();
      if (Array.isArray(liveAgents)) {
        const matched = liveAgents.find(live);
        if (matched) return matched;
        if (liveAgents.length > 0) return liveAgents[0];
      }
    } catch {
      /* no live agents */
    }
    return null;
  }

  async function run({ role, prompt, workspace, signal: outerSignal } = {}) {
    const startedAt = Date.now();
    const base = {
      executor: 'dsh',
      command: 'dsh',
      args: [],
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      native: true,
    };
    const finish = (patch) => ({ ...base, ...patch, durationMs: Date.now() - startedAt });

    const runtime = subagents();
    const registry = agents();
    if (!runtime || !registry || !isAvailable()) {
      return finish({
        ok: false,
        code: TEAM_AGENT_CODE.EXECUTOR_FAILED,
        detail: 'DSH 内置执行器不可用：当前宿主没有提供 subagents/agents 服务（仅 DSH 客户端内置，不依赖外部 CLI）',
      });
    }
    if (workspace && workspace.node && workspace.node !== 'local') {
      return finish({
        ok: false,
        code: TEAM_AGENT_CODE.EXECUTOR_FAILED,
        detail: 'DSH 内置执行器运行在 DSH 客户端宿主文件系统上，只支持本地沙箱（sandbox_mode=local）；请切换沙箱或改用外部 CLI 执行器',
      });
    }
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      return finish({
        ok: false,
        code: TEAM_AGENT_CODE.INPUT_INVALID,
        detail: 'prompt is required',
      });
    }
    const parent = pickParent();
    if (!parent) {
      return finish({
        ok: false,
        code: TEAM_AGENT_CODE.EXECUTOR_FAILED,
        detail: 'DSH 内置执行器需要从一个打开的 DSH 会话里发起（当前没有可用的父 Agent）',
      });
    }

    const toolSignal = toolContext.getStore()?.signal ?? null;
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    if (outerSignal && typeof outerSignal.addEventListener === 'function') {
      if (outerSignal.aborted) controller.abort();
      else outerSignal.addEventListener('abort', onAbort, { once: true });
    }
    if (toolSignal && typeof toolSignal.addEventListener === 'function') {
      if (toolSignal.aborted) controller.abort();
      else toolSignal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1, timeoutMs));
    timer.unref?.();

    let activation = null;
    try {
      const roleLabel = role && typeof role.id === 'string' && role.id !== '' ? role.id : 'agent';
      // DSH 0.4 rejects a local child whose cwd differs from its parent's
      // directory on the same execution host (EXEC_HOST_CWD_UNSUPPORTED).
      // Pass the workspace only when it agrees with the parent, otherwise
      // inherit the parent directory by omitting cwd.
      let cwd;
      if (workspace && typeof workspace.mountPath === 'string' && workspace.mountPath !== '') {
        const parentCwd = parent?.session?.header?.cwd;
        const sameDirectory = typeof parentCwd !== 'string' || parentCwd === ''
          || path.resolve(workspace.mountPath) === path.resolve(parentCwd)
          || (process.platform === 'win32' && path.resolve(workspace.mountPath).toLowerCase() === path.resolve(parentCwd).toLowerCase());
        if (sameDirectory) cwd = workspace.mountPath;
      }
      activation = await runtime.startActivation({
        provider: providerName,
        label: `TeamAgent ${roleLabel}`.slice(0, 120),
        prompt: [{ type: 'text', text: prompt }],
        parent,
        ...(cwd !== undefined ? { cwd } : {}),
        delivery: 'caller',
        signal: controller.signal,
      });
      const result = await activation.result;
      const stdout = contentBlocksToText(result?.output);
      if (result?.stopReason === 'completed') {
        return finish({ ok: true, exitCode: 0, stdout, stderr: '', timedOut });
      }
      const detail = result?.diagnostic || `DSH 子 Agent 未完成（stopReason=${String(result?.stopReason ?? 'unknown')}）`;
      return finish({
        ok: false,
        code: TEAM_AGENT_CODE.EXECUTOR_FAILED,
        exitCode: 1,
        stdout,
        stderr: detail,
        detail,
        timedOut,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return finish({
        ok: false,
        code: TEAM_AGENT_CODE.EXECUTOR_FAILED,
        stderr: detail,
        detail,
        timedOut,
      });
    } finally {
      clearTimeout(timer);
      if (outerSignal && typeof outerSignal.removeEventListener === 'function') outerSignal.removeEventListener('abort', onAbort);
      if (toolSignal && typeof toolSignal.removeEventListener === 'function') toolSignal.removeEventListener('abort', onAbort);
      if (activation && typeof activation.dispose === 'function') {
        try {
          await activation.dispose();
        } catch {
          /* the activation may already be torn down */
        }
      }
    }
  }

  return {
    native: true,
    providerName,
    isAvailable,
    available: isAvailable,
    withToolExec,
    run,
  };
}

/**
 * PATH detection plus the DSH host runtime. When the host provides the in-process subagent
 * runtime, `dsh` is marked available and placed first so novice quickstart picks the built-in
 * executor instead of asking for an external coding CLI.
 */
export function detectExecutorsWithHost(native, options = {}) {
  const detected = detectExecutors(options);
  if (!native || typeof native.isAvailable !== 'function' || !native.isAvailable()) return detected;
  const updated = detected.map((entry) =>
    entry.id === 'dsh'
      ? { ...entry, available: true, path: 'dsh:in-process', native: true, transport: 'dsh-subagent' }
      : entry,
  );
  const dsh = updated.find((entry) => entry.id === 'dsh');
  return dsh ? [dsh, ...updated.filter((entry) => entry !== dsh)] : updated;
}