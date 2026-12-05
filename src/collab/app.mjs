/**
 * 装配层（§3.2）：独立组装 collab 服务。
 *
 * - 自己的持久化目录、域实例、限流、审计、注册表、认证适配与路由分发；
 *   不引入 `src/relay/server.mjs` 的任何路由 / handler / middleware，不读 relay 状态单例。
 * - 启动时 `recoverAll()` 恢复全部域状态；恢复完成才 listen。
 * - 定时任务：队列超时扫描（1 min）、幂等表清扫（1 h）、审计 90 天裁剪（24 h）；
 *   `stop()` / `dispose()` 清掉全部定时器。
 */

import http from 'node:http';
import crypto from 'node:crypto';

import { createProjectLocks } from '../relay/project-locks.mjs';
import { createProjectRefs } from '../relay/project-refs.mjs';
import { createProjectReviews } from '../relay/project-reviews.mjs';
import { createProjectRoom } from '../relay/project-room.mjs';
import { loadTeamsSkillRegistry } from '../plugin/teams/skill-registry.mjs';

import { createStore } from './store.mjs';
import { createRateLimiter } from './ratelimit.mjs';
import { createIdempotencyStore } from './idempotency.mjs';
import { createCollabAudit } from './audit.mjs';
import { createAuthMiddleware } from './auth.mjs';
import { createRouter } from './routes.mjs';
import * as meta from './meta.mjs';

import * as locksHandlers from './handlers/locks.mjs';
import * as roomHandlers from './handlers/room.mjs';
import * as refsHandlers from './handlers/refs.mjs';
import * as reviewsHandlers from './handlers/reviews.mjs';
import * as queueHandlers from './handlers/queue.mjs';
import * as policyHandlers from './handlers/policy.mjs';
import * as approvalsHandlers from './handlers/approvals.mjs';
import * as reconcileHandlers from './handlers/reconcile.mjs';
import * as evidenceHandlers from './handlers/evidence.mjs';
import * as registryHandlers from './handlers/registry.mjs';
import * as membersHandlers from './handlers/members.mjs';

function createMembersRegistry() {
  /** @type {Map<string, {machine_id:string, public_key:string, public_key_fingerprint:string, role:string, added_at_ms:number}>} */
  const map = new Map();

  return {
    map,
    register(record) {
      map.set(record.machine_id, record);
    },
    getPublicKey(id) {
      return map.get(id)?.public_key ?? null;
    },
    isRevoked() {
      return false;
    },
    getRole(id) {
      return map.get(id)?.role ?? 'worker';
    },
    isRegistered(id) {
      return map.has(id);
    },
    list() {
      return [...map.values()];
    },
  };
}

function createMetrics() {
  const counters = { requests: 0, rejected: 0, rateLimited: 0 };
  const byCode = new Map();

  return {
    hitRequest() { counters.requests += 1; },
    hitReject(code) { counters.rejected += 1; byCode.set(code, (byCode.get(code) ?? 0) + 1); },
    hitRateLimited() { counters.rateLimited += 1; },
    hitRespond() {},
    degraded: false,
    recoveryMs: 0,
    setRecoveryMs(ms) { this.recoveryMs = ms; },
    render() {
      const lines = [
        `# TYPE w2m_requests_total counter`,
        `w2m_requests_total ${counters.requests}`,
        `# TYPE w2m_rejected_total counter`,
        `w2m_rejected_total ${counters.rejected}`,
        `# TYPE w2m_rate_limited_total counter`,
        `w2m_rate_limited_total ${counters.rateLimited}`,
        `# TYPE w2m_recovery_ms gauge`,
        `w2m_recovery_ms ${this.recoveryMs}`,
      ];
      for (const [code, count] of byCode) {
        lines.push(`w2m_rejected_by_code{code="${code}"} ${count}`);
      }
      const locksHeld = domainsSnapshot?.locks?.size()?.held ?? 0;
      const queueItems = domainsSnapshot?.refs?.size()?.items ?? 0;
      lines.push(`# TYPE w2m_locks_held gauge`, `w2m_locks_held ${locksHeld}`);
      lines.push(`# TYPE w2m_queue_items gauge`, `w2m_queue_items ${queueItems}`);
      const audit = auditSnapshot?.verify();
      lines.push(`# TYPE w2m_audit_chain_broken gauge`, `w2m_audit_chain_broken ${audit?.ok === false ? 1 : 0}`);
      return lines.join('\n') + '\n';
    },
  };
}

let domainsSnapshot = null;
let auditSnapshot = null;

export function createCollabApp(options) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const stateDir = options.stateDir;
  const shadow = options.shadow === true;
  const startedAt = now();

  const store = createStore({ stateDir, now });
  const members = createMembersRegistry();
  const limiter = createRateLimiter({ now });
  const idempotency = createIdempotencyStore({ now });
  const audit = createCollabAudit({ file: `${stateDir}/audit.jsonl`, now });
  const registry = loadTeamsSkillRegistry();

  const domains = {
    locks: createProjectLocks({ now }),
    refs: createProjectRefs({ now }),
    reviews: createProjectReviews({ now }),
    room: createProjectRoom({ now }),
  };
  domainsSnapshot = domains;
  auditSnapshot = audit;

  const state = {
    members,
    policies: new Map(),
    queues: new Map(),
    plans: new Map(),
    consumed: new Set(),
    claims: [],
    rules: new Map(),
    evidence: [],
    roomEventKeys: new Set(),
  };

  // 操作员引导公钥（一次性信任锚；只存公钥，不持私钥）。
  const operatorKeys = {
    _records: new Map(),
    getOperatorPublicKey(id) {
      return this._records.get(id)?.public_key ?? null;
    },
    isRevoked() {
      return false;
    },
    registerOperator(record) {
      this._records.set(record.key_id, record);
    },
  };
  if (options.operatorPubkeyPem) {
    operatorKeys.registerOperator({
      key_id: 'bootstrap-operator',
      public_key: options.operatorPubkeyPem,
      created_at: new Date(startedAt).toISOString(),
    });
    let operatorFingerprint = null;
    try {
      operatorFingerprint = crypto
        .createHash('sha256')
        .update(crypto.createPublicKey(options.operatorPubkeyPem).export({ type: 'spki', format: 'der' }))
        .digest('base64');
    } catch {
      operatorFingerprint = null;
    }
    members.register({
      machine_id: 'bootstrap-operator',
      public_key: options.operatorPubkeyPem,
      public_key_fingerprint: operatorFingerprint,
      role: 'operator',
      added_at_ms: startedAt,
    });
  }

  const auth = createAuthMiddleware({
    members,
    operatorKeys,
    fleetId: options.fleetId ?? null,
    now,
    requireSignature: true,
  });

  const handlers = {
    members: membersHandlers,
    locks: locksHandlers,
    room: roomHandlers,
    refs: refsHandlers,
    reviews: reviewsHandlers,
    queue: queueHandlers,
    policy: policyHandlers,
    approvals: approvalsHandlers,
    reconcile: reconcileHandlers,
    evidence: evidenceHandlers,
    registry: registryHandlers,
  };

  const metrics = createMetrics();

  const router = createRouter({
    auth,
    limiter,
    audit,
    handlers,
    meta,
    domains,
    state,
    registry,
    now,
    shadow,
    metrics,
    store,
    idempotency,
    startedAt,
  });

  const httpServer = http.createServer((req, res) => {
    router.handle(req, res).catch((err) => {
      audit.append({ event: 'server.error', actor: { kind: 'system', id: 'local' }, result: 'refused', reasonCode: err?.code ?? 'INTERNAL' });
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ ok: false, error: { code: 'INTERNAL' } }));
      }
    });
  });

  const timers = [];

  function recoverAll() {
    const t0 = now();
    store.recoverAll();

    // 快照类恢复。
    const files = store.describe().files;

    const memberRows = store.readSnapshot('members.json');
    if (Array.isArray(memberRows)) {
      for (const row of memberRows) {
        // 老快照里 public_key_fingerprint 可能是 null（本轮之前的记录）。
        // 读回时补齐，避免 GET /v1/members 对已登记机器回 null，让运维无法核对身份。
        if (row && (row.public_key_fingerprint === null || row.public_key_fingerprint === undefined) && typeof row.public_key === 'string') {
          try {
            row.public_key_fingerprint = crypto
              .createHash('sha256')
              .update(crypto.createPublicKey(row.public_key).export({ type: 'spki', format: 'der' }))
              .digest('base64');
          } catch {
            row.public_key_fingerprint = null;
          }
        }
        members.register(row);
      }
    }

    const lockRows = store.readSnapshot('locks.json');
    if (Array.isArray(lockRows) && lockRows.length > 0) domains.locks.restore(lockRows);

    const refsSnap = store.readSnapshot('refs.json');
    if (refsSnap !== null) domains.refs.restore(refsSnap);

    const roomSnap = store.readSnapshot('room.json');
    if (roomSnap !== null) {
      try { domains.room.restore(roomSnap); } catch { /* 坏快照跳过 */ }
    }

    const reviewRows = store.readSnapshot('reviews.json');
    if (Array.isArray(reviewRows) && reviewRows.length > 0) domains.reviews.restore(reviewRows);

    for (const file of files) {
      if (file.endsWith('/policy.json')) {
        const projectId = file.split('/')[1];
        const policy = store.readSnapshot(file);
        if (policy !== null) state.policies.set(projectId, policy);
      }
    }

    // JSONL 重放。
    const replayBySuffix = (suffix) => files.filter((file) => file.endsWith(suffix));

    for (const file of replayBySuffix('/reviews.jsonl')) {
      const rows = store.replay(file);
      const latest = new Map();
      for (const row of rows) {
        if (row?.review?.review_id) latest.set(row.review.review_id, row.review);
      }
      if (latest.size > 0) domains.reviews.restore([...latest.values()]);
    }

    for (const file of replayBySuffix('/room.jsonl')) {
      for (const row of store.replay(file)) {
        const event = row?.event;
        if (event?.project_id && event?.actor?.id && Number.isInteger(event.client_seq)) {
          state.roomEventKeys.add(`${event.project_id}\n${event.actor.id}\n${event.client_seq}`);
        }
      }
    }

    for (const file of replayBySuffix('/queue.jsonl')) {
      for (const row of store.replay(file)) {
        if (row?.item?.queue_id) state.queues.set(row.item.queue_id, row.item);
      }
    }

    for (const row of store.replay('plans.jsonl')) {
      if (row?.plan?.plan_sha256) state.plans.set(row.plan.plan_sha256, row.plan);
    }
    for (const row of store.replay('approvals-consumed.jsonl')) {
      if (row?.approval_sha256) state.consumed.add(row.approval_sha256);
    }
    for (const row of store.replay('reconcile.jsonl')) {
      if (row?.claim) state.claims.push(row.claim);
    }
    for (const row of store.replay('retro-rules.jsonl')) {
      if (row?.rule?.rule_id) state.rules.set(row.rule.rule_id, row.rule);
    }
    for (const row of store.replay('evidence.jsonl')) {
      if (row?.evidence) state.evidence.push(row.evidence);
    }

    metrics.setRecoveryMs(now() - t0);
    return { restored: { locks: domains.locks.size().recorded, queue: state.queues.size, plans: state.plans.size }, skipped: 0 };
  }

  function startTimers() {
    timers.push(setInterval(() => queueHandlers.scanTimeouts(buildCtx()), 60_000));
    timers.push(setInterval(() => idempotency.sweepExpired(), 3_600_000));
    timers.push(setInterval(() => audit.prune(), 24 * 3_600_000));
    for (const timer of timers) {
      if (typeof timer.unref === 'function') timer.unref();
    }
  }

  function buildCtx() {
    return {
      principal: { machineId: 'system', actorKind: 'system', role: 'operator' },
      store,
      audit,
      limiter,
      shadow,
      now,
      domains,
      state,
      registry,
    };
  }

  async function start() {
    recoverAll();
    // 启动后立即按 90 天保留裁剪一次审计（定时器为运行期兜底）。
    audit.prune();
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen({ host: options.host, port: options.port });
      httpServer.once('listening', resolve);
    });
    startTimers();
    const address = httpServer.address();
    return { listenInfo: { host: address.address, port: address.port } };
  }

  async function stop() {
    disposeTimers();
    try {
      store.writeSnapshot('members.json', members.list());
      store.writeSnapshot('locks.json', domains.locks.snapshot());
      store.writeSnapshot('refs.json', domains.refs.snapshot());
      store.writeSnapshot('reviews.json', domains.reviews.snapshot());
      store.writeSnapshot('room.json', domains.room.toSnapshot());
      for (const [projectId, policy] of state.policies) {
        store.writeSnapshot(`projects/${projectId}/policy.json`, policy);
      }
      store.snapshotAll();
    } catch {
      // 关闭期快照失败不阻断排空。
    }
    await new Promise((resolve) => {
      httpServer.close(() => resolve());
      setTimeout(resolve, 2_000).unref?.();
    });
  }

  function disposeTimers() {
    for (const timer of timers) clearInterval(timer);
    timers.length = 0;
  }

  function dispose() {
    disposeTimers();
  }

  return {
    start,
    stop,
    dispose,
    httpServer,
    router,
    // 测试 / 引导接缝：登记成员公钥（只存公钥与标识符）。
    registerMember(record) {
      members.register(record);
    },
    state,
    domains,
    audit,
    metrics,
    store,
    recoverAll,
  };
}
