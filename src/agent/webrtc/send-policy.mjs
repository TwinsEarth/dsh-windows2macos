/**
 * Send-path policy for the WebRTC pool: which path a live `send()` uses, and what happens when
 * that path dies mid-flight.
 *
 * The four data-plane classes are LAN / P2P / TURN / relay. LAN and P2P are *outcomes* of ICE, not
 * configurations: the engine prefers a private host pair and falls back to srflx on its own. What
 * W2M can actually choose is whether TURN is allowed and whether the transport is forced onto the
 * relay. That gives two plans worth scheduling:
 *
 *   - `p2p`  — every configured ICE server, `iceTransportPolicy: 'all'`. LAN and P2P when they
 *              work, TURN only when they do not. This is the historical behaviour and stays first.
 *   - `turn` — TURN servers only, `iceTransportPolicy: 'relay'`. For the case where a direct pair
 *              connects but the live send still fails: the fix is to stop using that pair, not to
 *              retry it.
 *
 * A third class, the W2M WSS relay, is not a `webrtc-v1` transport and is not scheduled here; the
 * caller (Teams data plane) still owns that last resort.
 *
 * ## Why the switch is mandatory-only
 *
 * `createTransportPool` can also switch when a warm path measures faster. That needs warm paths to
 * exist, and a warm `webrtc-v1` transport means a second signaling room socket held open against
 * the same peer. Two live sockets for one pair is a collision the signaling server does not
 * support, so this policy never pre-builds a backup. It switches only when the active plan has
 * just failed a real send, which is exactly the moment the old transport is being torn down.
 *
 * ## Recovery
 *
 * A retired plan is not retired forever. After `cooldownMs` the next `send()` may step back up to
 * the preferred plan; if that probe fails, the same failure path retires it again. One wasted send
 * is the price of not staying on TURN for the life of the process.
 */

import { PATH_CLASS } from './path-class.mjs';
import { PATH_TIER, createTransportPool } from './transport-pool.mjs';

export const SEND_PLAN_ID = Object.freeze({ P2P: 'p2p', TURN: 'turn' });

export const SEND_POLICY_CODE = Object.freeze({
  NO_PLAN: 'SEND_POLICY_NO_PLAN',
  PLAN_UNAVAILABLE: 'WEBRTC_POOL_PLAN_UNAVAILABLE',
});

/** How long a failed plan stays cold before a send is allowed to probe it again. */
export const DEFAULT_PLAN_COOLDOWN_MS = 60_000;

const TURN_URL = /^turns?:/i;

/** Whether an ICE server list contains a TURN entry. */
export function hasTurnServer(servers = []) {
  if (!Array.isArray(servers)) return false;
  return servers.some((server) => {
    const urls = Array.isArray(server?.urls) ? server.urls : typeof server?.urls === 'string' ? [server.urls] : [];
    return urls.some((url) => TURN_URL.test(String(url)));
  });
}

/**
 * Restrict an ICE server list to what a plan is allowed to use.
 *
 * `relay` keeps only TURN entries (a relay-only transport with no relay server cannot allocate and
 * must be refused by name instead of quietly connecting directly); `direct` drops TURN entries;
 * anything else is returned unchanged.
 *
 * @param {Array<object>} servers
 * @param {'all'|'direct'|'relay'} mode
 * @returns {Array<object>}
 */
export function filterIceServersForPlan(servers = [], mode = 'all') {
  if (!Array.isArray(servers)) return [];
  if (mode !== 'direct' && mode !== 'relay') return servers;
  const keepTurn = mode === 'relay';
  const out = [];
  for (const server of servers) {
    if (server === null || typeof server !== 'object') continue;
    const urls = Array.isArray(server.urls) ? server.urls : typeof server.urls === 'string' ? [server.urls] : [];
    const kept = urls.filter((url) => TURN_URL.test(String(url)) === keepTurn);
    if (kept.length === 0) continue;
    out.push({ ...server, urls: kept });
  }
  return out;
}

/**
 * The ordered plans this machine may send over.
 *
 * The TURN plan is always described when relay is allowed; whether it can actually be built depends
 * on the peer's resolved ICE list, which is only known after the first successful resolution. The
 * pool skips a plan it has no TURN servers for and records that fact, so a fleet without TURN keeps
 * its single-plan behaviour.
 *
 * @param {{allowRelay?: boolean, preferP2p?: boolean}} [options]
 * @returns {Array<{id: string, kind: string, ice: 'all'|'relay', transport: object}>}
 */
export function deriveSendPlans({ allowRelay = true, preferP2p = true } = {}) {
  const plans = [
    {
      id: SEND_PLAN_ID.P2P,
      kind: PATH_CLASS.P2P,
      ice: 'all',
      transport: { preferP2p: preferP2p !== false, allowRelay: allowRelay !== false, iceTransportPolicy: 'all' },
    },
  ];
  if (allowRelay !== false) {
    plans.push({
      id: SEND_PLAN_ID.TURN,
      kind: PATH_CLASS.TURN,
      ice: 'relay',
      transport: { preferP2p: false, allowRelay: true, iceTransportPolicy: 'relay' },
    });
  }
  return plans;
}

/**
 * Per-peer send policy over `createTransportPool`.
 *
 * The policy owns no socket and performs no I/O: the pool builds and tears down transports, and
 * asks this object which plan should be active and what to do after a failure.
 *
 * @param {object} options
 * @param {string|null} [options.peer]
 * @param {Array<object>} options.plans
 * @param {number} [options.k]
 * @param {number} [options.dMs]
 * @param {number} [options.cooldownMs]
 * @param {() => number} [options.now]
 * @param {object|null} [options.metrics]
 * @returns {object} `{ok:true, ...}` or `{ok:false, code, detail}`
 */
export function createPeerSendPolicy({
  peer = null,
  plans = [],
  k,
  dMs,
  cooldownMs = DEFAULT_PLAN_COOLDOWN_MS,
  now = () => Date.now(),
  metrics = null,
} = {}) {
  if (!Array.isArray(plans) || plans.length === 0) {
    return { ok: false, code: SEND_POLICY_CODE.NO_PLAN, detail: 'no send plan was derived' };
  }
  const order = plans.map((plan) => plan.id);
  const rank = (id) => {
    const index = order.indexOf(id);
    return index === -1 ? order.length : index;
  };
  const pool = createTransportPool({
    plugins: plans.map((plan) => ({ id: plan.id, kind: plan.kind })),
    ...(Number.isFinite(Number(k)) ? { k: Number(k) } : {}),
    ...(Number.isFinite(Number(dMs)) ? { dMs: Number(dMs) } : {}),
    now,
    metrics,
    initial: plans[0].id,
  });
  if (pool.ok !== true) return pool;

  const planFor = (id) => plans.find((plan) => plan.id === id) ?? null;

  function activePlan() {
    return planFor(pool.active) ?? plans[0];
  }

  /** Feed a real send outcome (and the transport's own path class) into the scheduler. */
  function observe({ planId = pool.active, ok, rttMs = null } = {}) {
    if (planId === null || planId === undefined) return { ok: false, code: 'TRANSPORT_PLUGIN_UNKNOWN' };
    const result = pool.observe({ id: planId, ok: ok === true, rttMs });
    // A send that actually went out is proof the active plan is alive again, even if a previous
    // failure had marked it cold. `observe()` deliberately never promotes the active path, so this
    // is the one place that promotion happens.
    if (ok === true && result?.ok === true && result.entry?.tier === PATH_TIER.COLD) {
      pool.recover(planId);
    }
    return result;
  }

  /**
   * Retire the plan that just failed a real send and pick the next one.
   *
   * @param {string} [planId]
   * @returns {{action:'switch', from:string, to:string, mode:string} | {action:'exhausted', from:string|null}}
   */
  function fail(planId = pool.active) {
    const from = planId ?? null;
    if (from !== null) pool.retire(from, 'send-failed');
    // Only a plan that is still usable may take over. `createTransportPool.choose()` falls back to
    // *any* plan when everything is cold, which would promote a path that just failed; that is the
    // opposite of what a failure means.
    const usable = pool
      .snapshot()
      .paths.filter((entry) => entry.id !== from && entry.tier !== PATH_TIER.COLD)
      .sort((a, b) => rank(a.id) - rank(b.id));
    if (usable.length === 0) return { action: 'exhausted', from, active: pool.active };
    const to = usable[0].id;
    const applied = pool.apply({ action: 'switch', mode: 'mandatory', from, to, reason: 'send-failed' });
    return { action: 'switch', from, to, mode: 'mandatory', ok: applied?.ok === true };
  }

  /**
   * Step back up to a preferred plan that has been cold longer than the cooldown.
   *
   * This is a deliberate probe, not a measurement-driven switch: there is no live backup to
   * measure, so the only way to learn that the better path recovered is to try one send on it.
   *
   * @returns {{action:'switch', to:string, from:string|null, reason:string} | {action:'stay'}}
   */
  function maybeRecover() {
    const current = pool.active;
    const snapshot = pool.snapshot();
    const activeEntry = snapshot.paths.find((entry) => entry.id === current) ?? null;
    // A single-plan fleet has nothing to switch to; its "recovery" is simply clearing the cold
    // mark so the status does not claim a working path is dead.
    if (
      activeEntry?.tier === PATH_TIER.COLD &&
      Number.isFinite(activeEntry.retired_at) &&
      now() - activeEntry.retired_at >= cooldownMs
    ) {
      pool.recover(activeEntry.id);
      return { action: 'stay', recovered: activeEntry.id };
    }
    for (const entry of snapshot.paths) {
      if (entry.id === current) continue;
      if (entry.tier !== PATH_TIER.COLD) continue;
      if (rank(entry.id) >= rank(current)) continue;
      if (!Number.isFinite(entry.retired_at)) continue;
      if (now() - entry.retired_at < cooldownMs) continue;
      pool.recover(entry.id);
      const applied = pool.apply({
        action: 'switch',
        mode: 'mandatory',
        from: current,
        to: entry.id,
        reason: 'cooldown-recovery',
      });
      if (applied?.ok === true) {
        return { action: 'switch', to: entry.id, from: current, reason: 'cooldown-recovery' };
      }
    }
    return { action: 'stay' };
  }

  function snapshot() {
    const base = pool.snapshot();
    return {
      peer,
      active: pool.active,
      k: base.k,
      d_ms: base.d_ms,
      cooldown_ms: cooldownMs,
      switches: base.switches,
      plans: base.paths.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        tier: entry.tier,
        latency_ms: entry.latency_ms,
        failures: entry.failures,
        probes: entry.probes,
        retired_at: entry.retired_at ?? null,
      })),
    };
  }

  return { ok: true, peer, plans, activePlan, observe, fail, maybeRecover, snapshot };
}
