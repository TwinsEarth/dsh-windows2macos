/**
 * Schedulable transport pool (hot / warm / cold) for the four data-plane paths.
 *
 * The current WebRTC adapter is serial: it tries LAN, then P2P, then TURN, then the WSS relay, and
 * only notices a dead path after the user already feels the stall. This pool keeps warm backups
 * probed at low frequency and makes the switch decision explicit:
 *
 *   - Mandatory: the active path is dead (two consecutive failed probes) -> switch immediately.
 *   - Discretionary: a warm path is better than the active one by at least `k` (default 1.5x) and
 *     has stayed better for `dMs` (default 5s) -> switch, so a single noisy sample cannot flap.
 *
 * The pool does not perform I/O. The caller feeds probe results, and `choose()` returns a decision
 * that the transport applies. This keeps the policy testable without a real TURN server.
 */
import { PATH_CLASS_ORDER } from './path-class.mjs';

export const PATH_TIER = Object.freeze({ HOT: 'hot', WARM: 'warm', COLD: 'cold' });

export const DEFAULT_SWITCH_K = 1.5;
export const DEFAULT_SWITCH_D_MS = 5_000;
export const DEFAULT_DEAD_AFTER_FAILURES = 2;

export const DEFAULT_SCTP_CONFIG = Object.freeze({
  max_buffered_amount: 4 * 1024 * 1024,
  max_fragment_bytes: 16 * 1024,
  partial_reliability: true,
  ordered: false,
});

/**
 * Normalize SCTP/DataChannel options exposed by a transport plugin. Values are clamped to sane
 * bounds; an invalid value falls back to the default rather than disabling backpressure.
 */
export function normalizeSctpConfig(value = {}) {
  const input = value !== null && typeof value === 'object' ? value : {};
  const maxBuffered = Number(input.max_buffered_amount ?? input.maxBufferedAmount);
  const maxFragment = Number(input.max_fragment_bytes ?? input.maxFragmentBytes);
  return {
    max_buffered_amount:
      Number.isFinite(maxBuffered) && maxBuffered >= 64 * 1024 ? Math.floor(maxBuffered) : DEFAULT_SCTP_CONFIG.max_buffered_amount,
    max_fragment_bytes:
      Number.isFinite(maxFragment) && maxFragment >= 1024 && maxFragment <= 256 * 1024
        ? Math.floor(maxFragment)
        : DEFAULT_SCTP_CONFIG.max_fragment_bytes,
    partial_reliability: input.partial_reliability ?? input.partialReliability ?? DEFAULT_SCTP_CONFIG.partial_reliability,
    ordered: input.ordered ?? DEFAULT_SCTP_CONFIG.ordered,
  };
}

function kindRank(kind) {
  const index = PATH_CLASS_ORDER.indexOf(kind);
  return index === -1 ? PATH_CLASS_ORDER.length : index;
}

/**
 * @param {{plugins?: Array<{id: string, kind: string, probe?: Function}>,
 *   k?: number, dMs?: number, now?: () => number, metrics?: object,
 *   deadAfterFailures?: number, initial?: string}} [options]
 */
export function createTransportPool({
  plugins = [],
  k = DEFAULT_SWITCH_K,
  dMs = DEFAULT_SWITCH_D_MS,
  now = () => Date.now(),
  metrics = null,
  deadAfterFailures = DEFAULT_DEAD_AFTER_FAILURES,
  initial = null,
} = {}) {
  if (!Array.isArray(plugins)) return { ok: false, code: 'TRANSPORT_POOL_PLUGINS_REQUIRED' };
  const entries = new Map();
  for (const plugin of plugins) {
    if (!plugin || typeof plugin.id !== 'string' || plugin.id.length === 0) {
      return { ok: false, code: 'TRANSPORT_PLUGIN_ID_REQUIRED' };
    }
    if (!PATH_CLASS_ORDER.includes(plugin.kind)) {
      return { ok: false, code: 'TRANSPORT_PLUGIN_KIND_INVALID', detail: plugin.kind };
    }
    if (entries.has(plugin.id)) return { ok: false, code: 'TRANSPORT_PLUGIN_DUPLICATE', detail: plugin.id };
    entries.set(plugin.id, {
      ...plugin,
      tier: PATH_TIER.WARM,
      failures: 0,
      probes: 0,
      probe_failures: 0,
      latency_ms: null,
      last_probe_at: null,
      last_result: null,
      retired_at: null,
    });
  }
  const first = initial ?? [...entries.values()].sort((a, b) => kindRank(a.kind) - kindRank(b.kind))[0]?.id ?? null;
  if (first !== null && !entries.has(first)) return { ok: false, code: 'TRANSPORT_POOL_INITIAL_UNKNOWN', detail: first };
  if (first !== null) {
    entries.get(first).tier = PATH_TIER.HOT;
  }
  let active = first;
  let badSince = null;
  let switches = 0;

  const setGauge = metrics?.setGauge ?? metrics?.set ?? null;
  const increment = metrics?.inc ?? metrics?.increment ?? null;

  function updateGauges() {
    if (typeof setGauge !== 'function') return;
    for (const tier of Object.values(PATH_TIER)) {
      const count = [...entries.values()].filter((entry) => entry.tier === tier).length;
      try { setGauge('wm_transport_path_pool_size', { tier }, count); } catch { /* metrics never decide a path */ }
    }
  }
  updateGauges();

  function recordProbe(id, result) {
    if (typeof increment === 'function') {
      try {
        increment('wm_transport_path_probe_total', {
          path: entries.get(id)?.kind ?? 'unknown',
          result: result === true ? 'ok' : 'fail',
        });
      } catch { /* metrics never decide a path */ }
    }
  }

  function observe({ id, ok, rttMs = null, at = now() } = {}) {
    const entry = entries.get(id);
    if (entry === undefined) return { ok: false, code: 'TRANSPORT_PLUGIN_UNKNOWN', detail: id };
    entry.probes += 1;
    entry.last_probe_at = at;
    entry.last_result = ok === true ? 'ok' : 'fail';
    recordProbe(id, ok);
    if (ok === true) {
      entry.failures = 0;
      if (Number.isFinite(Number(rttMs)) && Number(rttMs) >= 0) entry.latency_ms = Number(rttMs);
      if (entry.tier === PATH_TIER.COLD && id !== active) entry.tier = PATH_TIER.WARM;
    } else {
      entry.failures += 1;
      entry.probe_failures += 1;
      if (entry.failures >= deadAfterFailures && id !== active) entry.tier = PATH_TIER.COLD;
      if (entry.failures >= deadAfterFailures && id === active) {
        entry.tier = PATH_TIER.COLD;
        const decision = choose({ at, force: true });
        if (decision.action === 'switch') apply(decision, at);
      }
    }
    updateGauges();
    return { ok: true, entry: { ...entry }, active };
  }

  function retire(id, reason = 'send-failed') {
    const entry = entries.get(id);
    if (entry === undefined) return { ok: false, code: 'TRANSPORT_PLUGIN_UNKNOWN', detail: id };
    const wasActive = id === active;
    entry.tier = PATH_TIER.COLD;
    entry.last_result = 'fail';
    entry.last_probe_at = now();
    // The timestamp is what a cooldown-based recovery reads. Without it a retired path would be
    // cold for the life of the process even after the network that broke it came back.
    entry.retired_at = entry.last_probe_at;
    updateGauges();
    return { ok: true, id, reason, was_active: wasActive, active };
  }

  /** Bring a retired path back to warm so a later probe may use it. */
  function recover(id) {
    const entry = entries.get(id);
    if (entry === undefined) return { ok: false, code: 'TRANSPORT_PLUGIN_UNKNOWN', detail: id };
    if (entry.tier === PATH_TIER.COLD) {
      entry.tier = PATH_TIER.WARM;
      entry.failures = 0;
      entry.retired_at = null;
    }
    updateGauges();
    return { ok: true, id, tier: entry.tier, recovered: entry.tier !== PATH_TIER.COLD, active, now: now() };
  }

  function candidates() {
    return [...entries.values()]
      .filter((entry) => entry.id !== active && entry.tier !== PATH_TIER.COLD && typeof entry.latency_ms === 'number')
      .sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.latency_ms - b.latency_ms);
  }

  function choose({ at = now(), force = false } = {}) {
    const current = active === null ? null : entries.get(active);
    if (current === null || current.tier === PATH_TIER.COLD) {
      const pool = [...entries.values()].filter((entry) => entry.tier !== PATH_TIER.COLD);
      const fallback = pool.sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || (a.latency_ms ?? Infinity) - (b.latency_ms ?? Infinity))[0] ??
        [...entries.values()].sort((a, b) => kindRank(a.kind) - kindRank(b.kind))[0];
      if (fallback === undefined || fallback.id === active) return { action: 'stay', reason: 'no-alternative', active };
      return { action: 'switch', mode: 'mandatory', from: active, to: fallback.id, reason: force ? 'active-dead' : 'no-active' };
    }
    const pool = candidates();
    if (pool.length === 0) return { action: 'stay', reason: 'no-warm-path', active };
    const best = pool[0];
    if (current.latency_ms === null) {
      badSince = null;
      return { action: 'stay', reason: 'active-unmeasured', active };
    }
    const better = best.id !== current.id && best.latency_ms * k < current.latency_ms;
    if (!better) {
      badSince = null;
      return { action: 'stay', reason: 'within-threshold', active, best: best.id };
    }
    if (badSince === null) badSince = at;
    if (at - badSince < dMs) {
      return { action: 'stay', reason: 'hysteresis', active, best: best.id, pending_ms: dMs - (at - badSince) };
    }
    badSince = null;
    return { action: 'switch', mode: 'discretionary', from: current.id, to: best.id, reason: 'better-path', active };
  }

  function apply(decision, at = now()) {
    if (decision.action !== 'switch') return decision;
    const target = entries.get(decision.to);
    if (target === undefined) return { ok: false, code: 'TRANSPORT_PLUGIN_UNKNOWN', detail: decision.to };
    if (active !== null && entries.has(active)) {
      const previous = entries.get(active);
      // A dead path stays cold: promoting it to warm would make the next switch pick it again.
      if (previous.tier !== PATH_TIER.COLD) previous.tier = PATH_TIER.WARM;
    }
    target.tier = PATH_TIER.HOT;
    active = target.id;
    switches += 1;
    if (typeof increment === 'function') {
      try {
        increment('wm_transport_path_switch_total', {
          from: decision.from ?? 'none',
          to: decision.to,
          mode: decision.mode ?? 'mandatory',
        });
      } catch { /* metrics never decide a path */ }
    }
    updateGauges();
    return { ...decision, ok: true, at, switches };
  }

  function snapshot() {
    return {
      active,
      k,
      d_ms: dMs,
      switches,
      paths: [...entries.values()].map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        tier: entry.tier,
        latency_ms: entry.latency_ms,
        failures: entry.failures,
        probes: entry.probes,
        last_result: entry.last_result,
        last_probe_at: entry.last_probe_at,
        retired_at: entry.retired_at,
      })),
    };
  }

  return { ok: true, observe, retire, recover, choose, apply, snapshot, get active() { return active; } };
}


