/**
 * 联合协作策略：把“任务重要性 + 协作模式”落成一组可执行、可审计的预算/复制/评分规则。
 *
 * 这是纯函数，不发网络请求、不读凭据、不生成命令。服务层只把结果写进 round；真正的
 * 派发、审批和发布仍走既有门禁。
 *
 * 三种模式的产品口径：
 * - tycoon：不省 Token/带宽/存储，默认所有任务都多机重算，结果全量复制；
 * - professional：Token 充足但有限额，普通任务单机、关键任务多机，Agent 可按预算协商；
 * - economy：带宽可接受但 Token 要省，默认单机只跑一次，结果融合后按需同步。
 */

export const COLLAB_MODE = Object.freeze({
  TYCOON: 'tycoon',
  PROFESSIONAL: 'professional',
  ECONOMY: 'economy',
});

export const TASK_IMPORTANCE = Object.freeze({
  NORMAL: 'normal',
  CRITICAL: 'critical',
});

export const EXECUTION_STRATEGY = Object.freeze({
  SINGLE: 'single',
  MULTI: 'multi',
  AUTO: 'auto',
});

export const SYNC_SCOPE = Object.freeze({
  PERSONAL: 'personal',
  TEAM: 'team',
});

export const SYNC_SERVER = Object.freeze({
  NONE: 'none',
  RELAY: 'relay',
  CUSTOM: 'custom',
});

/**
 * v3.8.3: execution routing and scoring depth are two separate decisions.
 *
 * The old `compute`/`scoring_agents` pair mixed them: `compute='routed'` said where the command
 * runs, while `scoring_agents='all_participants'` said who pays for evaluating it. A professional
 * multi-machine task can route execution to a subset (saving execution tokens) and still require
 * every participant to score (spending scoring tokens). Naming them separately is what makes the
 * saving explicit instead of implied.
 */
export const EXECUTION_ROUTING = Object.freeze({
  ALL_MACHINES: 'all_machines',
  SELECTED_MACHINES: 'selected_machines',
  SINGLE_MACHINE: 'single_machine',
});

export const SCORING_DEPTH = Object.freeze({
  ALL_PARTICIPANTS: 'all_participants',
  INITIATOR_ONLY: 'initiator_only',
  NONE: 'none',
});

/** 冷启动阈值：少于 5 个同类任务样本时，没有可用的 divergent 率。 */
export const ROUTING_HISTORY_MIN_SAMPLES = 5;
/** 历史 divergent 率达到该值时，关键任务才值得多机重算。 */
export const ROUTING_DIVERGENCE_THRESHOLD = 0.25;
/** 历史质量增益达到该值时才为“质量”付费；低于它为负/无收益。 */
export const QUALITY_GAIN_MIN = 0.05;
/** 返工风险达到该值时，单机省下的 Token 不值得返工成本。 */
export const REWORK_RISK_HIGH = 0.3;
/** 返工风险处于该区间且质量增益不差时，也偏向多机。 */
export const REWORK_RISK_MODERATE = 0.1;

export const ROUTING_BASIS = Object.freeze({
  COLD_START: 'cold_start',
  HISTORY: 'history',
  POLICY_FIXED: 'policy_fixed',
});

const MODES = new Set(Object.values(COLLAB_MODE));
const IMPORTANCES = new Set(Object.values(TASK_IMPORTANCE));
const STRATEGIES = new Set(Object.values(EXECUTION_STRATEGY));
const SCOPES = new Set(Object.values(SYNC_SCOPE));
const SERVERS = new Set(Object.values(SYNC_SERVER));

function trim(value, max = 200) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text === '' ? null : text.slice(0, max);
}

/** 显式 importance 优先；否则 high/critical 的 priority 视为关键任务。 */
export function resolveImportance({ importance, priority } = {}) {
  const explicit = trim(importance, 32);
  // `core` is the roadmap term used by the operator; the wire enum keeps `critical`.
  if (explicit === 'core') return TASK_IMPORTANCE.CRITICAL;
  if (explicit !== null && IMPORTANCES.has(explicit)) return explicit;
  const p = trim(priority, 32);
  if (p === 'high' || p === 'critical' || p === 'urgent' || p === 'p0' || p === 'p1')
    return TASK_IMPORTANCE.CRITICAL;
  return TASK_IMPORTANCE.NORMAL;
}

export function normalizeCollabMode(value) {
  const mode = trim(value, 32);
  return mode !== null && MODES.has(mode) ? mode : COLLAB_MODE.PROFESSIONAL;
}

export function normalizeStrategy(value) {
  const strategy = trim(value, 32);
  return strategy !== null && STRATEGIES.has(strategy) ? strategy : EXECUTION_STRATEGY.AUTO;
}

/**
 * 默认策略：
 * - tycoon：所有任务多机；
 * - professional：关键任务多机，普通任务单机；
 * - economy：所有任务单机，结果融合/缓存。
 */
export function defaultStrategy({ mode, importance }) {
  if (mode === COLLAB_MODE.TYCOON) return EXECUTION_STRATEGY.MULTI;
  if (mode === COLLAB_MODE.ECONOMY) return EXECUTION_STRATEGY.SINGLE;
  return importance === TASK_IMPORTANCE.CRITICAL ? EXECUTION_STRATEGY.MULTI : EXECUTION_STRATEGY.SINGLE;
}

function normalizeScope({ scope, project_id } = {}) {
  const explicit = trim(scope, 16);
  if (explicit !== null && SCOPES.has(explicit)) return explicit;
  return trim(project_id, 128) === null ? SYNC_SCOPE.PERSONAL : SYNC_SCOPE.TEAM;
}

function normalizeProjectId(value) {
  const projectId = trim(value, 128);
  if (projectId === null) return null;
  return /^[A-Za-z0-9._-]{1,128}$/.test(projectId) ? projectId : null;
}

/** 不带凭据的同步地址：只接受 http(s)，去掉 query/hash，拒绝 userinfo。 */
function normalizeSyncUrl(value) {
  const raw = trim(value, 2048);
  if (raw === null) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username !== '' || url.password !== '') return null;
  return `${url.origin}${url.pathname}`.replace(/\/$/, '');
}

function normalizeServer({ server, scope, project_id } = {}) {
  const explicit = trim(server, 16);
  if (explicit !== null && SERVERS.has(explicit)) return explicit;
  if (scope === SYNC_SCOPE.PERSONAL) return SYNC_SERVER.NONE;
  return trim(project_id, 128) === null ? SYNC_SERVER.NONE : SYNC_SERVER.RELAY;
}

/**
 * @param {{mode?: string, importance?: string, priority?: string, strategy?: string,
 *   scope?: string, server?: string, project_id?: string, sync_url?: string,
 *   token_budget?: string, bandwidth?: string}} [input]
 * @returns {{ok: true, policy: object} | {ok: false, code: string, detail?: object}}
 */
export function resolveCollabPolicy(input = {}) {
  const source = input !== null && typeof input === 'object' ? input : {};
  const mode = normalizeCollabMode(source.mode ?? source.collab_mode);
  const importance = resolveImportance({ importance: source.importance, priority: source.priority });
  const requested = normalizeStrategy(source.strategy);
  const strategy = requested === EXECUTION_STRATEGY.AUTO ? defaultStrategy({ mode, importance }) : requested;
  const warnings = [];

  // economy 的契约是“只跑一次”，显式 multi 会把预算打穿；这里拒绝而不是偷偷降级。
  if (mode === COLLAB_MODE.ECONOMY && strategy === EXECUTION_STRATEGY.MULTI) {
    return {
      ok: false,
      code: 'COLLAB_ECONOMY_REQUIRES_SINGLE',
      detail: 'economy 模式按单机执行；需要多机重算请切到 professional/tycoon',
    };
  }

  const scope = normalizeScope({ scope: source.scope, project_id: source.project_id });
  const projectId = normalizeProjectId(source.project_id);
  if (scope === SYNC_SCOPE.TEAM && projectId === null) {
    return { ok: false, code: 'COLLAB_PROJECT_ID_REQUIRED' };
  }
  const server = normalizeServer({ server: source.server, scope, project_id: source.project_id });
  if (scope === SYNC_SCOPE.TEAM && server === SYNC_SERVER.NONE) {
    return { ok: false, code: 'COLLAB_SYNC_SERVER_REQUIRED' };
  }
  const syncUrl = normalizeSyncUrl(source.sync_url);
  if (server === SYNC_SERVER.CUSTOM && syncUrl === null) {
    return { ok: false, code: 'COLLAB_SYNC_URL_REQUIRED' };
  }

  const multi = strategy === EXECUTION_STRATEGY.MULTI;
  const compute =
    mode === COLLAB_MODE.PROFESSIONAL && multi
      ? 'routed'
      : multi
        ? 'all'
        : 'single';
  const executionRouting =
    multi
      ? (mode === COLLAB_MODE.PROFESSIONAL
        ? EXECUTION_ROUTING.SELECTED_MACHINES
        : EXECUTION_ROUTING.ALL_MACHINES)
      : EXECUTION_ROUTING.SINGLE_MACHINE;
  const scoringDepth = multi ? SCORING_DEPTH.ALL_PARTICIPANTS : SCORING_DEPTH.INITIATOR_ONLY;
  const savedTokenClasses =
    multi
      ? (mode === COLLAB_MODE.PROFESSIONAL ? ['execution_tokens'] : [])
      : ['execution_tokens', 'scoring_tokens'];
  const replication =
    mode === COLLAB_MODE.TYCOON
      ? 'all'
      : mode === COLLAB_MODE.ECONOMY
        ? 'fused'
        : multi
          ? 'selected'
          : 'none';
  const refine = multi;
  const maxCandidates = multi
    ? mode === COLLAB_MODE.TYCOON
      ? 4
      : 3
    : 1;

  if (mode === COLLAB_MODE.PROFESSIONAL && multi)
    warnings.push('professional 模式的多机任务需按 token_budget 协商，超出预算应降级单机');
  // v3.8.3: economy 的 fused 同步通道还没有数据面承接（artifact sink / 哈希同步协议未闭合）。
  // 这里显式标记，而不是把 fused 当作已可用；调用方看到 true 应拒绝把它当生产同步路径。
  const syncChannelNotReady = mode === COLLAB_MODE.ECONOMY;
  if (syncChannelNotReady) {
    warnings.push('economy 的 sync_channel_not_ready=true：artifact sink / 哈希同步协议尚未闭合，不能作为生产同步路径');
  }

  return {
    ok: true,
    policy: {
      mode,
      importance,
      strategy,
      compute,
      execution_routing: executionRouting,
      scoring_depth: scoringDepth,
      saved_token_classes: savedTokenClasses,
      replication,
      refine,
      max_candidates: maxCandidates,
      scoring_agents: multi ? 'all_participants' : 'initiator',
      reuse_single_result: !multi,
      sync_channel_not_ready: syncChannelNotReady,
      sync_channel_code: syncChannelNotReady ? 'SYNC_CHANNEL_NOT_READY' : null,
      sync: {
        scope,
        server,
        project_id: projectId,
        sync_url: server === SYNC_SERVER.CUSTOM ? syncUrl : null,
        mode: replication,
        channel_not_ready: syncChannelNotReady,
      },
      warnings,
    },
  };
}

/**
 * Agent 协商入口：在专业模式下，只有关键任务才可能多机；普通任务/预算耗尽/带宽差降级单机。
 *
 * v3.8.4 冷启动规则：新编队或新任务类型没有历史 divergent 率时，不假装“规则判断单机”是
 * 数据结论。`history_samples < 5` 一律标记 `routing_basis.kind='cold_start'`，并落在
 * “core（critical）强制多机，其余单机”的静态规则上；有历史后才按 divergent 率阈值判断。
 * 调用方必须把这个 basis 写进 round/审计，否则复盘时无法区分两种单机。
 */
export function negotiateRoute({
  mode,
  importance,
  token_budget_remaining,
  bandwidth_class,
  history_samples,
  history_divergence_rate,
  history_quality_gain,
  history_rework_rate,
} = {}) {
  const policy = normalizeCollabMode(mode);
  const level = resolveImportance({ importance });
  const samples = Number.isFinite(history_samples) && history_samples >= 0
    ? Math.floor(history_samples)
    : 0;
  const rate = Number.isFinite(history_divergence_rate)
    && history_divergence_rate >= 0
    && history_divergence_rate <= 1
    ? history_divergence_rate
    : null;
  // Quality gain may be negative (multi-machine made things worse), so its domain is [-1, 1];
  // rework risk is a probability and must stay in [0, 1]. Invalid values are reported as null
  // rather than silently coerced to zero.
  const qualityGain = Number.isFinite(history_quality_gain)
    && history_quality_gain >= -1
    && history_quality_gain <= 1
    ? history_quality_gain
    : null;
  const reworkRisk = Number.isFinite(history_rework_rate)
    && history_rework_rate >= 0
    && history_rework_rate <= 1
    ? history_rework_rate
    : null;
  const coldStart = samples < ROUTING_HISTORY_MIN_SAMPLES;
  const signals = {
    quality_gain_estimate: qualityGain,
    rework_risk_estimate: reworkRisk,
    quality_gain_min: QUALITY_GAIN_MIN,
    rework_risk_high: REWORK_RISK_HIGH,
    rework_risk_moderate: REWORK_RISK_MODERATE,
  };

  if (policy === COLLAB_MODE.ECONOMY) {
    return {
      ok: true,
      route: 'single',
      reason: 'economy_single_run',
      routing_basis: {
        kind: ROUTING_BASIS.POLICY_FIXED,
        rule: 'economy_single_run',
        history_samples: samples,
        history_divergence_rate: rate,
        ...signals,
        min_samples: ROUTING_HISTORY_MIN_SAMPLES,
      },
    };
  }
  if (policy === COLLAB_MODE.TYCOON) {
    return {
      ok: true,
      route: 'multi',
      reason: 'tycoon_all_results',
      routing_basis: {
        kind: ROUTING_BASIS.POLICY_FIXED,
        rule: 'tycoon_all_results',
        history_samples: samples,
        history_divergence_rate: rate,
        ...signals,
        min_samples: ROUTING_HISTORY_MIN_SAMPLES,
      },
    };
  }

  const basis = coldStart
    ? {
      kind: ROUTING_BASIS.COLD_START,
      rule: 'core_force_multi_else_single',
      history_samples: samples,
      history_divergence_rate: rate,
      ...signals,
      min_samples: ROUTING_HISTORY_MIN_SAMPLES,
    }
    : {
      kind: ROUTING_BASIS.HISTORY,
      rule: qualityGain === null && reworkRisk === null
        ? 'divergence_rate_threshold'
        : 'quality_gain_and_rework_risk',
      history_samples: samples,
      history_divergence_rate: rate,
      ...signals,
      threshold: ROUTING_DIVERGENCE_THRESHOLD,
      min_samples: ROUTING_HISTORY_MIN_SAMPLES,
    };

  const decision = (route, reason) => ({
    ok: true,
    route,
    reason,
    quality_gain_estimate: qualityGain,
    rework_risk_estimate: reworkRisk,
    routing_basis: basis,
  });
  const budget = Number.isFinite(token_budget_remaining) ? token_budget_remaining : null;
  const budgetBlocked = budget !== null && budget <= 0;
  const bandwidthPoor = bandwidth_class === 'poor';
  if (level === TASK_IMPORTANCE.NORMAL) return decision('single', 'normal_task');
  if (budgetBlocked) return decision('single', 'token_budget_exhausted');
  if (bandwidthPoor) return decision('single', 'bandwidth_poor');

  if (!coldStart) {
    // Rework risk is checked before quality gain: a high chance of redoing the task is a
    // reliability cost, even when the expected score gain is small. A negative gain is then
    // checked before "quality_gain_low" so a bad multi-machine history is named as such.
    if (reworkRisk !== null && reworkRisk >= REWORK_RISK_HIGH)
      return decision('multi', 'rework_risk_high');
    if (qualityGain !== null && qualityGain < 0)
      return decision('single', 'quality_gain_negative');
    if (qualityGain !== null && qualityGain >= QUALITY_GAIN_MIN)
      return decision('multi', 'quality_gain_high');
    if (reworkRisk !== null && reworkRisk >= REWORK_RISK_MODERATE)
      return decision('multi', 'rework_risk_moderate');
    if (qualityGain !== null && qualityGain < QUALITY_GAIN_MIN)
      return decision('single', 'quality_gain_low');
    if (reworkRisk !== null && reworkRisk < REWORK_RISK_MODERATE)
      return decision('single', 'rework_risk_low');
    if (rate !== null && rate < ROUTING_DIVERGENCE_THRESHOLD)
      return decision('single', 'history_divergence_low');
    if (rate !== null && rate >= ROUTING_DIVERGENCE_THRESHOLD)
      return decision('multi', 'history_divergence_high');
    return decision('single', 'history_rate_missing');
  }
  return decision('multi', 'critical_task_budget_ok');
}
