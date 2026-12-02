/**
 * Transport router: the send path for a pool of transport plugins.
 *
 * `transport-pool.mjs` is the policy (hot/warm/cold, mandatory and discretionary switches). This
 * module is the I/O half that was missing: it owns the plugin transports, routes each `send()` to
 * the active path, records the result, and retries on the next path when the active one fails.
 *
 * The router is deliberately transport-agnostic. A plugin is:
 *
 *   { id, kind, transport, probe? }
 *
 * `kind` is one of `lan|p2p|turn|relay`; `transport` must satisfy the W2M transport shape. The
 * default router can therefore sit above WebRTC (p2p/turn) and a relay or UDP fallback without
 * either implementation knowing about the other.
 *
 * It does not invent a fallback when the caller supplied none: an exhausted router returns
 * `TRANSPORT_ROUTER_ALL_FAILED`, never a silent success.
 *
 * Status: production `WebRtcTransportPool.send()` now does its own plan switching through
 * `send-policy.mjs`, so the router is the composition option for *multiple transport instances*
 * (WebRTC plus a relay/UDP adapter), not the path the WebRTC pool itself uses.
 */
import { createTransportPool } from './transport-pool.mjs';

/**
 * A local shape check, not an import from `agent/transport.mjs`: `webrtc/` is a lower layer and
 * must not depend upward on the registry module. The router only needs the I/O contract.
 */
function isTransportShape(transport) {
  if (transport === null || typeof transport !== 'object') return false;
  for (const method of ['start', 'stop', 'send', 'onMessage']) {
    if (typeof transport[method] !== 'function') return false;
  }
  return true;
}

export const TRANSPORT_ROUTER_CODE = Object.freeze({
  BAD_PLUGINS: 'TRANSPORT_ROUTER_BAD_PLUGINS',
  NO_PATH: 'TRANSPORT_ROUTER_NO_PATH',
  ALL_FAILED: 'TRANSPORT_ROUTER_ALL_FAILED',
  START_FAILED: 'TRANSPORT_ROUTER_START_FAILED',
  STOPPED: 'TRANSPORT_ROUTER_STOPPED',
});

/**
 * @param {{
 *   plugins?: Array<{id: string, kind: string, transport: object, probe?: Function}>,
 *   initial?: string|null,
 *   k?: number,
 *   dMs?: number,
 *   metrics?: object|null,
 *   now?: () => number,
 *   logger?: ((message: string) => void)|null,
 *   maxAttempts?: number,
 * }} [options]
 */
export function createTransportRouter({
  plugins = [],
  initial = null,
  k = undefined,
  dMs = undefined,
  metrics = null,
  now = Date.now,
  logger = null,
  maxAttempts = null,
} = {}) {
  if (!Array.isArray(plugins)) {
    return { ok: false, code: TRANSPORT_ROUTER_CODE.BAD_PLUGINS, detail: 'plugins must be an array' };
  }
  const accepted = [];
  const refused = [];
  const seen = new Set();
  for (const plugin of plugins) {
    if (plugin === null || typeof plugin !== 'object' || typeof plugin.id !== 'string' || plugin.id === '') {
      refused.push({ plugin: plugin?.id ?? null, reason: 'id is required' });
      continue;
    }
    if (seen.has(plugin.id)) {
      refused.push({ plugin: plugin.id, reason: 'duplicate id' });
      continue;
    }
    const shape = isTransportShape(plugin.transport);
    if (shape !== true) {
      refused.push({ plugin: plugin.id, reason: 'transport shape requires start/stop/send/onMessage' });
      continue;
    }
    seen.add(plugin.id);
    accepted.push({ ...plugin });
  }
  if (accepted.length === 0) {
    return {
      ok: false,
      code: TRANSPORT_ROUTER_CODE.BAD_PLUGINS,
      detail: 'no plugin passed the transport shape check',
      refused,
    };
  }

  const pool = createTransportPool({
    plugins: accepted.map((plugin) => ({
      id: plugin.id,
      kind: plugin.kind,
      probe: typeof plugin.probe === 'function' ? plugin.probe : null,
    })),
    ...(initial === null ? {} : { initial }),
    ...(Number.isFinite(Number(k)) ? { k: Number(k) } : {}),
    ...(Number.isFinite(Number(dMs)) ? { dMs: Number(dMs) } : {}),
    metrics,
    now,
  });
  if (pool.ok !== true) return pool;

  const byId = new Map(accepted.map((plugin) => [plugin.id, plugin]));
  const handlers = new Set();
  const unsubscribers = [];
  const attemptsDefault = Number.isInteger(Number(maxAttempts)) && Number(maxAttempts) > 0
    ? Math.min(Number(maxAttempts), accepted.length)
    : accepted.length;
  const stats = {
    starts: 0,
    sends: 0,
    send_failures: 0,
    bytes_sent: 0,
    switches: 0,
  };
  let state = 'idle';
  let lastError = null;

  const log = (message) => {
    if (typeof logger === 'function') logger(message);
  };

  const activePlugin = () => byId.get(pool.active) ?? null;

  const emit = (event) => {
    for (const handler of handlers) {
      try {
        handler(event);
      } catch (error) {
        lastError = {
          code: 'TRANSPORT_ROUTER_HANDLER_THREW',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
  };

  const attach = (plugin) => {
    if (typeof plugin.transport.onMessage !== 'function') return;
    const unsubscribe = plugin.transport.onMessage((event) => {
      emit({
        ...event,
        via: plugin.id,
        path_kind: plugin.kind,
        transport: plugin.transport.name ?? plugin.id,
      });
    });
    if (typeof unsubscribe === 'function') unsubscribers.push(unsubscribe);
  };

  const applyDecision = (decision) => {
    if (decision?.action !== 'switch') return false;
    const applied = pool.apply(decision, now());
    if (applied?.ok === true) {
      stats.switches += 1;
      log(`[w2m-transport-router] ${decision.mode ?? 'mandatory'} switch ${decision.from ?? 'none'} -> ${decision.to} (${decision.reason ?? ''})`);
      return true;
    }
    return false;
  };

  const mark = (id, ok, rttMs = null) => {
    const observed = pool.observe({ id, ok, rttMs, at: now() });
    if (observed.ok !== true) return observed;
    // A failure that made the active path cold is switched immediately inside `observe`;
    // a first failure is allowed one more sample, which is the anti-flap rule.
    if (ok !== true) {
      const decision = pool.choose({ at: now(), force: true });
      applyDecision(decision);
    }
    return observed;
  };

  const router = {
    name: 'transport-router',
    get active() { return pool.active; },
    async start() {
      if (state === 'ready') return { ok: true, started: false, active: pool.active };
      if (state === 'stopped') return { ok: false, code: TRANSPORT_ROUTER_CODE.STOPPED };
      state = 'starting';
      stats.starts += 1;
      for (const plugin of accepted) {
        try {
          const started = await plugin.transport.start();
          if (started?.ok !== true) {
            refused.push({ plugin: plugin.id, reason: started?.code ?? 'start failed' });
            mark(plugin.id, false);
            continue;
          }
          plugin.started = true;
          attach(plugin);
        } catch (error) {
          refused.push({ plugin: plugin.id, reason: error instanceof Error ? error.message : String(error) });
          mark(plugin.id, false);
        }
      }
      if (pool.active === null) {
        state = 'failed';
        return {
          ok: false,
          code: TRANSPORT_ROUTER_CODE.START_FAILED,
          detail: 'no plugin started',
          refused,
        };
      }
      state = 'ready';
      return { ok: true, started: true, active: pool.active, refused };
    },
    async stop() {
      if (state === 'stopped') return { ok: true, stopped: false };
      state = 'stopped';
      for (const unsubscribe of unsubscribers.splice(0)) {
        try { unsubscribe(); } catch { /* already detached */ }
      }
      for (const plugin of accepted) {
        try { await plugin.transport.stop?.(); } catch { /* stop is best effort per plugin */ }
      }
      return { ok: true, stopped: true };
    },
    async send(peer, payload) {
      if (state !== 'ready') {
        return { ok: false, code: state === 'stopped' ? TRANSPORT_ROUTER_CODE.STOPPED : TRANSPORT_ROUTER_CODE.NO_PATH, detail: state };
      }
      const attempts = [];
      for (let index = 0; index < attemptsDefault; index += 1) {
        const plugin = activePlugin();
        if (plugin === null) break;
        let result;
        try {
          result = await plugin.transport.send(peer, payload);
        } catch (error) {
          result = {
            ok: false,
            code: 'TRANSPORT_ROUTER_SEND_THREW',
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        attempts.push({
          plugin: plugin.id,
          kind: plugin.kind,
          ok: result?.ok === true,
          code: result?.ok === true ? null : (result?.code ?? 'TRANSPORT_ROUTER_SEND_FAILED'),
        });
        stats.sends += 1;
        if (result?.ok === true) {
          stats.bytes_sent += Number(result.bytes ?? (typeof payload === 'string' ? Buffer.byteLength(payload) : 0)) || 0;
          mark(plugin.id, true, result.rtt_ms ?? null);
          return {
            ...result,
            ok: true,
            via: plugin.id,
            path_kind: plugin.kind,
            attempts,
          };
        }
        stats.send_failures += 1;
        lastError = {
          code: result?.code ?? 'TRANSPORT_ROUTER_SEND_FAILED',
          detail: result?.detail ?? null,
          plugin: plugin.id,
        };
        mark(plugin.id, false);
        // A failed `send()` is a hard signal, not a noisy probe. Retire the path immediately and
        // let the pool's mandatory branch pick the next non-cold path; never cycle back to the
        // path that just failed while another one is available.
        pool.retire(plugin.id, result?.code ?? 'TRANSPORT_ROUTER_SEND_FAILED');
        const decision = pool.choose({ at: now(), force: true });
        if (decision.action === 'switch') {
          if (!applyDecision(decision)) break;
        } else if (pool.active === plugin.id) {
          break;
        }
        // `mark` / `retire` may have switched the active path; loop and try it.
      }
      return {
        ok: false,
        code: TRANSPORT_ROUTER_CODE.ALL_FAILED,
        detail: attempts.length === 0 ? 'no active path' : 'every attempted path failed',
        attempts,
        last_error: lastError,
      };
    },
    onMessage(handler) {
      if (typeof handler !== 'function') return () => {};
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    paths() {
      return {
        active: pool.active,
        pool: pool.snapshot(),
        plugins: accepted.map((plugin) => ({
          id: plugin.id,
          kind: plugin.kind,
          started: plugin.started === true,
          active: plugin.id === pool.active,
          paths: typeof plugin.transport.paths === 'function' ? plugin.transport.paths() : [],
        })),
      };
    },
    diagnostics() {
      return {
        name: 'transport-router',
        state,
        active: pool.active,
        active_kind: activePlugin()?.kind ?? null,
        pool: pool.snapshot(),
        refused,
        stats: { ...stats },
        last_error: lastError,
        plugins: accepted.map((plugin) => ({
          id: plugin.id,
          kind: plugin.kind,
          started: plugin.started === true,
          transport: plugin.transport.name ?? null,
          diagnostics: typeof plugin.transport.diagnostics === 'function' ? plugin.transport.diagnostics() : null,
        })),
      };
    },
    async probe(timeoutMs = 5_000) {
      const results = [];
      for (const plugin of accepted) {
        if (plugin.started !== true) {
          results.push({ id: plugin.id, ok: false, code: 'NOT_STARTED' });
          continue;
        }
        if (typeof plugin.probe === 'function') {
          try {
            const probed = await plugin.probe({ timeoutMs, transport: plugin.transport });
            results.push({ id: plugin.id, ...probed });
            mark(plugin.id, probed?.ok === true, probed?.rtt_ms ?? null);
            continue;
          } catch (error) {
            results.push({ id: plugin.id, ok: false, code: 'PROBE_THREW', detail: error instanceof Error ? error.message : String(error) });
            mark(plugin.id, false);
            continue;
          }
        }
        if (typeof plugin.transport.probe === 'function') {
          try {
            const probed = await plugin.transport.probe(timeoutMs);
            results.push({ id: plugin.id, ...probed });
            mark(plugin.id, probed?.ok === true, probed?.rtt_ms ?? null);
          } catch (error) {
            results.push({ id: plugin.id, ok: false, code: 'PROBE_THREW', detail: error instanceof Error ? error.message : String(error) });
            mark(plugin.id, false);
          }
          continue;
        }
        // No probe hook: a transport that cannot prove liveness is not promoted by guessing.
        results.push({ id: plugin.id, ok: false, code: 'PROBE_UNSUPPORTED' });
      }
      return { ok: results.some((result) => result.ok === true), active: pool.active, results };
    },
    snapshot() {
      return {
        state,
        active: pool.active,
        pool: pool.snapshot(),
        stats: { ...stats },
        refused,
      };
    },
  };

  return { ok: true, router, pool, refused };
}
