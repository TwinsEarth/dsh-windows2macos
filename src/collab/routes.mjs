/**
 * 路由分发（§3.3）。
 *
 * 只登记 §3.10 / §3.11 的 collab 自有路径；relay 的 86 条模式一条都不出现。
 * 未命中已登记路径 → 404，且在鉴权 / 限流之前判定存在性，避免 401/403/405 泄露路由。
 *
 * 装配顺序：body 读取 → 回环检查（仅 /metrics）→ 路由匹配 → 认证 → 版本门禁 →
 * 限流 → 幂等去重 → 域 handler。
 */

import {
  normalizePath,
  isLoopback,
  readBody,
  parseJsonBody,
  scanForbiddenKeys,
  sendJson,
  sendError,
  compareSemver,
} from './http-util.mjs';
import { MIN_CLIENT_VERSION } from './meta.mjs';
import { canonicalizePathname } from '../relay/auth/signature.mjs';

/** 路由表：method + 模式 + handler 键 + 读写类别。静态段优先于参数段匹配。 */
const ROUTES = [
  // 舰队成员（operator 注册公钥；只存公钥）
  { method: 'GET', pattern: '/v1/members', handler: 'members.listMembers', kind: 'read' },
  { method: 'POST', pattern: '/v1/members', handler: 'members.registerMember', kind: 'write' },
  // 锁
  { method: 'GET', pattern: '/v1/projects/:projectId/locks', handler: 'locks.listLocks', kind: 'read' },
  { method: 'POST', pattern: '/v1/projects/:projectId/locks', handler: 'locks.acquireLock', kind: 'write' },
  { method: 'POST', pattern: '/v1/projects/:projectId/locks/:lockId/renew', handler: 'locks.renewLock', kind: 'write' },
  { method: 'DELETE', pattern: '/v1/projects/:projectId/locks/:lockId', handler: 'locks.releaseLock', kind: 'write' },
  // 房间
  { method: 'GET', pattern: '/v1/projects', handler: 'room.listProjects', kind: 'read' },
  { method: 'POST', pattern: '/v1/projects', handler: 'room.createProject', kind: 'write' },
  { method: 'POST', pattern: '/v1/projects/:projectId/events', handler: 'room.appendEvent', kind: 'write' },
  { method: 'GET', pattern: '/v1/projects/:projectId/events', handler: 'room.listEvents', kind: 'read' },
  { method: 'POST', pattern: '/v1/projects/:projectId/members', handler: 'room.addMember', kind: 'write' },
  { method: 'POST', pattern: '/v1/projects/:projectId/members/remove', handler: 'room.removeMember', kind: 'write' },
  { method: 'POST', pattern: '/v1/projects/:projectId/members/role', handler: 'room.setRole', kind: 'write' },
  // 引用
  { method: 'GET', pattern: '/v1/projects/:projectId/refs', handler: 'refs.listRefs', kind: 'read' },
  { method: 'POST', pattern: '/v1/projects/:projectId/refs/advance', handler: 'refs.advanceRef', kind: 'write' },
  // 评审（gate 静态段先于 :reviewId）
  { method: 'GET', pattern: '/v1/projects/:projectId/reviews/gate', handler: 'reviews.reviewGate', kind: 'read' },
  { method: 'GET', pattern: '/v1/projects/:projectId/reviews', handler: 'reviews.listReviews', kind: 'read' },
  { method: 'GET', pattern: '/v1/projects/:projectId/reviews/:reviewId', handler: 'reviews.getReview', kind: 'read' },
  { method: 'POST', pattern: '/v1/projects/:projectId/reviews', handler: 'reviews.createReview', kind: 'write' },
  { method: 'POST', pattern: '/v1/projects/:projectId/reviews/:reviewId/decisions', handler: 'reviews.decideReview', kind: 'write' },
  // 队列
  { method: 'GET', pattern: '/v1/projects/:projectId/merge-queue', handler: 'queue.listQueue', kind: 'read' },
  { method: 'POST', pattern: '/v1/projects/:projectId/merge-queue', handler: 'queue.enqueue', kind: 'write' },
  { method: 'POST', pattern: '/v1/projects/:projectId/merge-queue/:queueId/claim', handler: 'queue.claim', kind: 'write' },
  { method: 'POST', pattern: '/v1/projects/:projectId/merge-queue/:queueId/release', handler: 'queue.release', kind: 'write' },
  { method: 'POST', pattern: '/v1/projects/:projectId/merge-queue/:queueId/complete', handler: 'queue.complete', kind: 'write' },
  { method: 'POST', pattern: '/v1/projects/:projectId/merge-queue/:queueId/assign', handler: 'queue.operatorAssign', kind: 'write' },
  // 策略
  { method: 'GET', pattern: '/v1/projects/:projectId/policy', handler: 'policy.getPolicyHandler', kind: 'read' },
  { method: 'PUT', pattern: '/v1/projects/:projectId/policy', handler: 'policy.updatePolicy', kind: 'write' },
  // 计划与审批
  { method: 'POST', pattern: '/v1/plans', handler: 'approvals.registerPlan', kind: 'write' },
  { method: 'POST', pattern: '/v1/plans/:planSha/consume', handler: 'approvals.consumeApproval', kind: 'write' },
  { method: 'GET', pattern: '/v1/plans/:planSha', handler: 'approvals.approvalStatus', kind: 'read' },
  // 对账 / 复盘
  { method: 'POST', pattern: '/v1/reconcile/claims', handler: 'reconcile.submitClaim', kind: 'write' },
  { method: 'GET', pattern: '/v1/reconcile/claims', handler: 'reconcile.listClaims', kind: 'read' },
  { method: 'POST', pattern: '/v1/retro-rules', handler: 'reconcile.proposeRule', kind: 'write' },
  { method: 'POST', pattern: '/v1/retro-rules/:ruleId/confirm', handler: 'reconcile.confirmRule', kind: 'write' },
  { method: 'GET', pattern: '/v1/retro-rules', handler: 'reconcile.listRules', kind: 'read' },
  // 证据
  { method: 'POST', pattern: '/v1/evidence', handler: 'evidence.recordEvidence', kind: 'write' },
  { method: 'GET', pattern: '/v1/evidence', handler: 'evidence.listEvidence', kind: 'read' },
  // 技能注册表
  { method: 'GET', pattern: '/v1/skills', handler: 'registry.listSkills', kind: 'read' },
  { method: 'GET', pattern: '/v1/skills/:name', handler: 'registry.getSkill', kind: 'read' },
  { method: 'POST', pattern: '/v1/skills/route', handler: 'registry.routeAction', kind: 'write' },
];

function matchRoute(method, pathname) {
  const segments = pathname.split('/').filter((segment) => segment !== '');
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const patternSegments = route.pattern.split('/').filter((segment) => segment !== '');
    if (patternSegments.length !== segments.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < patternSegments.length; i += 1) {
      const pattern = patternSegments[i];
      if (pattern.startsWith(':')) {
        params[pattern.slice(1)] = decodeURIComponent(segments[i]);
      } else if (pattern !== segments[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route, params };
  }
  return null;
}

function resolveHandler(handlers, key) {
  const [ns, name] = key.split('.');
  return handlers[ns]?.[name];
}

export function createRouter(deps) {
  const { auth, limiter, audit, handlers, domains, state, registry, now, shadow, metrics, store } = deps;

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = normalizePath(url.pathname);
    const method = req.method ?? 'GET';
    metrics?.hitRequest?.(method, pathname);

    // 公开契约端点（无需签名 / 不限写流）。
    if (method === 'GET' && pathname === '/v1/meta') {
      return sendJson(res, 200, deps.meta.buildMeta());
    }
    if (method === 'GET' && pathname === '/healthz') {
      return sendJson(res, 200, {
        ok: true,
        degraded: metrics?.degraded ?? false,
        uptime_ms: now() - deps.startedAt,
        time: new Date(now()).toISOString(),
      });
    }
    if (method === 'GET' && pathname === '/status') {
      return sendJson(res, 200, {
        status: 'running',
        version: deps.meta.SERVER_VERSION,
        api_version: deps.meta.API_VERSION,
        maintenance_until: null,
        started_at: new Date(deps.startedAt).toISOString(),
      });
    }
    if (method === 'GET' && pathname === '/metrics') {
      // 仅回环可达；非回环一律 404，不暴露端点存在性。
      if (!isLoopback(req.socket?.remoteAddress)) {
        return sendError(res, 404, 'NOT_FOUND');
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      res.end(metrics?.render());
      return;
    }

    // 路由存在性先于鉴权 / 限流判定。
    const matched = matchRoute(method, pathname);
    if (matched === null) {
      return sendError(res, 404, 'NOT_FOUND');
    }

    // 请求体读取与红线扫描（写 / 读统一；空体视为 {}）。
    const { bytes, error: bodyError } = await readBody(req);
    if (bodyError !== null) {
      metrics?.hitReject?.(bodyError.code);
      return sendError(res, bodyError.status, bodyError.code, bodyError.detail);
    }
    const { body, error: jsonError } = parseJsonBody(bytes);
    if (jsonError !== null) {
      metrics?.hitReject?.(jsonError.code);
      return sendError(res, jsonError.status, jsonError.code);
    }
    const forbidden = scanForbiddenKeys(body);
    if (forbidden.length > 0) {
      metrics?.hitReject?.('FORBIDDEN_DATA_KEY');
      return sendError(res, 422, 'FORBIDDEN_DATA_KEY', { keys: forbidden });
    }

    // 认证（保护路由）。基准路径按 W1 规则规范化：pathname + 排序后的 query。
    const canonicalPath = canonicalizePathname(pathname, url.searchParams);
    const authResult = auth.authenticate({ headers: req.headers, method, path: canonicalPath, body: bytes?.toString('utf8') ?? '' });
    if (authResult.ok !== true) {
      metrics?.hitReject?.(authResult.code);
      return sendError(res, authResult.status, authResult.code);
    }
    const principal = authResult.principal;

    // 客户端版本门禁。
    const clientVersion = req.headers?.['x-w2m-client-version'];
    if (typeof clientVersion === 'string' && compareSemver(clientVersion, MIN_CLIENT_VERSION) < 0) {
      metrics?.hitReject?.('CLIENT_VERSION_TOO_OLD');
      return sendJson(res, 403, {
        ok: false,
        error: {
          code: 'CLIENT_VERSION_TOO_OLD',
          min_client_version: MIN_CLIENT_VERSION,
          received_client_version: clientVersion,
        },
      });
    }

    // 限流：认证请求按 machine_id，匿名按 IP。
    const limitResult = limiter.check(principal, matched.route.kind);
    if (limitResult.allowed !== true) {
      metrics?.hitRateLimited?.();
      return sendError(res, 429, 'RATE_LIMITED', { retry_after_sec: limitResult.retryAfterSec }, { 'Retry-After': String(limitResult.retryAfterSec) });
    }

    // 影子模式：只读放行，写接口 503。
    if (shadow && matched.route.kind === 'write') {
      return sendError(res, 503, 'SHADOW_MODE_READ_ONLY');
    }

    const handler = resolveHandler(handlers, matched.route.handler);
    if (typeof handler !== 'function') {
      return sendError(res, 500, 'HANDLER_MISSING');
    }

    const ctx = {
      principal,
      store,
      audit,
      limiter,
      shadow,
      now,
      domains,
      state,
      registry,
      projectId: matched.params.projectId,
      lockId: matched.params.lockId,
      reviewId: matched.params.reviewId,
      queueId: matched.params.queueId,
      planSha: matched.params.planSha,
      ruleId: matched.params.ruleId,
      skillName: matched.params.name,
    };

    // 幂等去重：仅窗口内短路；命中回放首条响应，带 deduped:true。
    const opId = body?.idempotency_key;
    const idem = deps.idempotency;
    if (matched.route.kind === 'write' && typeof opId === 'string' && opId !== '' && idem) {
      const found = idem.lookup(principal.machineId, opId);
      if (found.hit === true) {
        return sendJson(res, found.entry.firstStatus, { ...found.entry.firstBody, deduped: true });
      }
    }

    let outcome;
    try {
      outcome = await handler(ctx, body, url.searchParams);
    } catch (err) {
      audit.append({ event: 'handler.error', actor: { kind: principal.actorKind ?? 'member', id: principal.machineId }, machineId: principal.machineId, result: 'refused', reasonCode: err?.code ?? 'INTERNAL' });
      return sendError(res, 500, 'INTERNAL');
    }

    const status = outcome?.status ?? 200;
    if (matched.route.kind === 'write' && typeof opId === 'string' && opId !== '' && idem && status >= 200 && status < 300) {
      idem.record(principal.machineId, opId, status, outcome.body);
    }
    metrics?.hitRespond?.(method, pathname, status);
    return sendJson(res, status, outcome.body, outcome.headers);
  }

  return { handle };
}
