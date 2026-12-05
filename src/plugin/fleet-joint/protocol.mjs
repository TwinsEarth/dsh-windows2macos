/**
 * 联合编队协议（纯函数）。
 *
 * 这一层只回答“一个联合任务此刻是什么状态、能不能接收方案/评分、应该选谁、谁该被弃权”，
 * 不读写磁盘、不发送网络消息、不调用模型。服务层（service.mjs）负责持久化、P2P 广播和门禁，
 * 工具层（tools.mjs）只做参数校验与结果投影。
 *
 * 两个模式共用同一套 round 外壳：
 * - planA：发起机先提交分析 → 拆解 steps → 生成既有 joint-dev 计划 → 人工审批/派发；
 * - planB：发起机只开窗，各机独立提交方案，10 分钟内收齐，各机独立评分，汇总选优后
 *   再由发起机把最终方案拆成 steps，走同一套计划/审批/派发。
 *
 * 安全边界：
 * - 这里不产生 argv、不签名、不派发；steps 的 argv 只经既有 buildPlan 校验。
 * - planB 的提案和评分只应通过 P2P 到达；本模块不知道传输，调用方必须把 transport 事实写进 round。
 */
import { createHash } from 'node:crypto';

import { classifyCommandSideEffect } from '../../agent/allowed-commands.mjs';
import {
  isSixStateVerdict,
  isTerminal,
  SIX_STATE,
  SIX_STATES,
} from '../../chatops/fleet.mjs';
import {
  EXECUTION_STRATEGY,
  resolveCollabPolicy,
} from './collab-policy.mjs';
import {
  finalPlanSha256 as canonicalFinalPlanSha256,
  proposalSetSha256ForIds,
  sortedProposalIds,
  stateSha256For,
} from '../../util/joint-canonical.mjs';

/** Re-exported so existing callers keep their import path while the vocabulary stays single-sourced. */
export { SIX_STATE, SIX_STATES };

export const FLEET_JOINT_VERSION = 3;
export const MODE_PLAN_A = 'planA';
export const MODE_PLAN_B = 'planB';
export const MODES = Object.freeze([MODE_PLAN_A, MODE_PLAN_B]);

/** 形状/协议类失败不可重试；网络/不可用/超时类失败可重试。 */
const NON_RETRYABLE_CODES = new Set([
  'JOINT_FRAME_TOO_LARGE',
  'JOINT_FRAME_INVALID',
  'JOINT_FRAME_TYPE_INVALID',
  'JOINT_FRAME_ID_MISMATCH',
  'JOINT_FRAME_NOT_JSON',
  'JOINT_FRAME_UNKNOWN',
]);

/** 一个交付失败码是否值得重试：形状/协议问题重试无意义，网络/不可用/超时可以。 */
export function classifyDeliveryRetryable(code) {
  if (typeof code !== 'string' || code === '') return true;
  return !NON_RETRYABLE_CODES.has(code);
}

/** 用户口径：PlanB 方案收集窗口固定 10 分钟；到点后不再接收新方案。 */
export const PROPOSAL_WINDOW_MS = 10 * 60 * 1000;
/** 用户口径：执行期每 30 分钟必须有一次进度。 */
export const PROGRESS_INTERVAL_MS = 30 * 60 * 1000;
/**
 * 独立于命令执行的存活心跳。5 分钟一次，只证明服务进程还在，不能替代 30 分钟进度，
 * 也不能把弃权计时器复位。
 */
export const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
/**
 * 结构化评分维度。
 *
 * 3.8.3 的 refine 评分新增 correctness/completeness/maintainability/platform_fit 四维；
 * 初评仍保留 3.8.x 的 feasibility/coverage/risk/cost，ballot 也继续接受裸数字，避免旧
 * round/评分表在升级后被判为未知字段。
 */
export const SCORE_DIMENSIONS = Object.freeze([
  'correctness',
  'feasibility',
  'coverage',
  'risk',
  'cost',
  'completeness',
  'maintainability',
  'platform_fit',
]);
/** 二次评分（原始 N 个有效候选 + 唯一融合稿）使用的四维口径。 */
export const REFINE_SCORE_DIMENSIONS = Object.freeze([
  'correctness',
  'completeness',
  'maintainability',
  'platform_fit',
]);

/** 任务树合并策略：single=单稿直接采用；score-fuse=按评分选优并生成唯一融合稿。 */
export const MERGE_POLICIES = Object.freeze(['single', 'score-fuse']);
/**
 * 兼容旧 joint-dev 计划已接受的合并策略名；它们不是 3.8.3 的新枚举，但历史计划不能因为
 * 升级而被重新判为非法。
 */
export const LEGACY_MERGE_POLICIES = Object.freeze([
  'winner',
  'manual_quality_gated',
  'all_unique',
  'diff-sections-only',
]);

/** 与 Relay §6.3 一致的六个判定值；`pending/refused` 不是判定值。 */
export const SIX_STATE_ACTIONS = Object.freeze({
  [SIX_STATE.CONSISTENT]: 'skip',
  [SIX_STATE.DIVERGENT]: 'score',
  [SIX_STATE.DIVERGENT_PLATFORM]: 'group',
  // v1: an incomplete result set is recorded as partial, not scored. Only `divergent`
  // (and `divergent-platform` inside its own group) may open scoring.
  [SIX_STATE.PARTIAL]: 'record',
  [SIX_STATE.FAILED]: 'exclude',
  [SIX_STATE.UNVERIFIABLE]: 'exclude',
});
export const SIX_STATE_EXCLUDED = Object.freeze([SIX_STATE.FAILED, SIX_STATE.UNVERIFIABLE]);
export const SIX_STATE_SCORING = Object.freeze([SIX_STATE.DIVERGENT, SIX_STATE.DIVERGENT_PLATFORM]);
/** 用户口径：其余机器都完成后，最后一台超过 1 小时无结果即弃权。 */
export const ABANDON_AFTER_MS = 60 * 60 * 1000;
/** 评分窗口是收集窗口之后的 10 分钟；不是用户硬性要求，但避免评分无限悬空。 */
export const SCORE_WINDOW_MS = 10 * 60 * 1000;

export const ROUND_STATUS = Object.freeze({
  ANALYSIS: 'analysis',
  PLANNED: 'planned',
  COLLECTING: 'collecting',
  SCORING: 'scoring',
  TALLIED: 'tallied',
  RUNNING: 'running',
  REASSIGNMENT_REQUIRED: 'reassignment_required',
  VERIFYING: 'verifying',
  CLOSED: 'closed',
  RELEASE_READY: 'release_ready',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

export const PROPOSAL_MAX_BYTES = 256 * 1024;
export const PROPOSAL_MAX_SECTIONS = 24;
export const REPORT_MAX = 500;
export const TASK_MAX_BYTES = 64 * 1024;

const STATUS_TRANSITIONS = Object.freeze({
  [ROUND_STATUS.ANALYSIS]: new Set([ROUND_STATUS.PLANNED, ROUND_STATUS.CANCELLED, ROUND_STATUS.FAILED]),
  [ROUND_STATUS.PLANNED]: new Set([
    ROUND_STATUS.RUNNING,
    ROUND_STATUS.PLANNED,
    ROUND_STATUS.CANCELLED,
    ROUND_STATUS.FAILED,
  ]),
  [ROUND_STATUS.COLLECTING]: new Set([ROUND_STATUS.SCORING, ROUND_STATUS.CANCELLED, ROUND_STATUS.FAILED]),
  [ROUND_STATUS.SCORING]: new Set([
    ROUND_STATUS.TALLIED,
    ROUND_STATUS.SCORING,
    ROUND_STATUS.CANCELLED,
    ROUND_STATUS.FAILED,
  ]),
  [ROUND_STATUS.TALLIED]: new Set([
    ROUND_STATUS.PLANNED,
    ROUND_STATUS.TALLIED,
    ROUND_STATUS.CANCELLED,
    ROUND_STATUS.FAILED,
  ]),
  [ROUND_STATUS.RUNNING]: new Set([
    ROUND_STATUS.VERIFYING,
    ROUND_STATUS.REASSIGNMENT_REQUIRED,
    ROUND_STATUS.CLOSED,
    ROUND_STATUS.RELEASE_READY,
    ROUND_STATUS.CANCELLED,
    ROUND_STATUS.FAILED,
  ]),
  [ROUND_STATUS.REASSIGNMENT_REQUIRED]: new Set([
    ROUND_STATUS.RUNNING,
    ROUND_STATUS.VERIFYING,
    ROUND_STATUS.CANCELLED,
    ROUND_STATUS.FAILED,
  ]),
  [ROUND_STATUS.VERIFYING]: new Set([ROUND_STATUS.CLOSED, ROUND_STATUS.RELEASE_READY, ROUND_STATUS.FAILED]),
  [ROUND_STATUS.CLOSED]: new Set([]),
  [ROUND_STATUS.RELEASE_READY]: new Set([ROUND_STATUS.CLOSED]),
  [ROUND_STATUS.FAILED]: new Set([]),
  [ROUND_STATUS.CANCELLED]: new Set([]),
});

const CLOSEOUT_CHECKS = Object.freeze(['tests', 'real_machine', 'package', 'gate', 'deploy']);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function shortHash(prefix, value, length = 24) {
  return `${prefix}_${sha256(value).slice(0, length)}`;
}

function text(value, maxBytes) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (Buffer.byteLength(trimmed, 'utf8') > maxBytes) return null;
  return trimmed;
}

function normalizeImportance(value) {
  const level = text(value, 32);
  if (level === null) return null;
  const lower = level.toLowerCase();
  if (lower === 'normal') return 'normal';
  if (lower === 'core' || lower === 'critical' || lower === 'high' || lower === 'urgent' || lower === 'p0' || lower === 'p1')
    return 'critical';
  return null;
}

export function normalizeMergePolicy(value, { allowLegacy = true } = {}) {
  const policy = text(value, 80);
  if (policy === null) return null;
  const allowed = allowLegacy ? [...MERGE_POLICIES, ...LEGACY_MERGE_POLICIES] : [...MERGE_POLICIES];
  return allowed.includes(policy) ? policy : null;
}

function normalizeBudgetHint(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const encoded = JSON.stringify(value);
    if (Buffer.byteLength(encoded, 'utf8') > 4096) return null;
    const parsed = JSON.parse(encoded);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Metadata-only step fields; never command output and never data-plane bytes. */
function normalizeStepContract(step) {
  if (step === null || typeof step !== 'object' || Array.isArray(step)) return {};
  const result = {};
  const tier = text(step.tier, 40);
  if (tier !== null) result.tier = tier;
  const importance = normalizeImportance(step.importance);
  if (importance !== null) result.importance = importance;
  const mergePolicy = normalizeMergePolicy(step.merge_policy);
  if (mergePolicy !== null) result.merge_policy = mergePolicy;
  const budget = normalizeBudgetHint(step.budget_hint);
  if (budget !== null) result.budget_hint = budget;
  const taskId = text(step.task_id ?? step.node_id, 80);
  if (taskId !== null) result.task_id = taskId;
  return result;
}

export function normalizeSixState(value) {
  const state = text(value, 40);
  if (state === null) return null;
  return isSixStateVerdict(state) ? state : null;
}

/**
 * A terminal relay verdict, including the three v0.3.0 extras (`timeout`, `cancelled`,
 * `degraded`). The joint gate accepts only the six scoring states, but it must still recognize
 * these three: silently treating a terminal `timeout` as "no gate" would open scoring on an
 * incomplete result set.
 */
export function normalizeTerminalVerdict(value) {
  const state = text(value, 40);
  if (state === null) return null;
  return isTerminal(state) ? state : null;
}

function candidateStateFrom(value) {
  if (typeof value === 'string') {
    const state = normalizeSixState(value);
    return state === null ? null : { state, platform: null, reason: null };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const state = normalizeSixState(value.state ?? value.verdict ?? value.status);
  if (state === null) return null;
  return {
    state,
    platform: text(value.platform, 80),
    reason: text(value.reason ?? value.detail, 400),
  };
}

/** Read the authoritative gate state from explicit options or the round's persisted aliases. */
function declaredSixState(round, explicit = null) {
  return (
    normalizeSixState(explicit) ??
    normalizeSixState(round?.six_state?.state) ??
    normalizeSixState(round?.six_state) ??
    normalizeSixState(round?.six_state_gate?.state) ??
    normalizeSixState(round?.gate_state) ??
    normalizeSixState(round?.gate?.state) ??
    null
  );
}

/** The same aliases, but keeps the v0.3.0 terminal extras so the gate can refuse them. */
function declaredTerminalVerdict(round, explicit = null) {
  return (
    normalizeTerminalVerdict(explicit) ??
    normalizeTerminalVerdict(round?.six_state?.state) ??
    normalizeTerminalVerdict(round?.six_state) ??
    normalizeTerminalVerdict(round?.six_state_gate?.state) ??
    normalizeTerminalVerdict(round?.gate_state) ??
    normalizeTerminalVerdict(round?.gate?.state) ??
    null
  );
}

function proposalCandidateStates(round) {
  const map = new Map();
  const explicit = round?.candidate_states;
  if (explicit !== null && typeof explicit === 'object' && !Array.isArray(explicit)) {
    for (const [proposalId, value] of Object.entries(explicit)) {
      const normalized = candidateStateFrom(value);
      if (normalized !== null) map.set(proposalId, normalized);
    }
  }
  for (const proposal of Array.isArray(round?.proposals) ? round.proposals : []) {
    if (typeof proposal?.proposal_id !== 'string' || map.has(proposal.proposal_id)) continue;
    const normalized = candidateStateFrom(proposal.state ?? proposal.verification ?? proposal.verdict);
    if (normalized !== null) map.set(proposal.proposal_id, normalized);
  }
  return map;
}

/**
 * 六态门（纯函数）。它只回答“这轮候选能不能评分、按什么范围评分、哪些必须排除”，
 * 不生成计划、不写盘、不做跨平台择优。
 *
 * `explicitState` 可来自 close_proposals/tally 的调用方；没有显式状态时，从候选自带的
 * `state`/`verification.state` 推导。完全没有状态信息时返回 null，旧 round 保持 3.8.x 行为。
 */
export function evaluateSixStateGate({ round, state = null, candidate_states = null, preferred_platform = null } = {}) {
  const proposals = Array.isArray(round?.proposals) ? round.proposals : [];
  if (proposals.length === 0 && state === null && candidate_states === null && declaredTerminalVerdict(round) === null)
    return null;
  const explicitObject = state !== null && typeof state === 'object' && !Array.isArray(state) ? state : null;
  const states = proposalCandidateStates(
    candidate_states === null
      ? round
      : { ...round, candidate_states: { ...(round?.candidate_states ?? {}), ...(candidate_states ?? {}) } },
  );
  const explicitState = declaredSixState(round, explicitObject?.state ?? state);
  const terminal = declaredTerminalVerdict(round, explicitObject?.state ?? state);
  if (terminal !== null && !isSixStateVerdict(terminal)) {
    return {
      state: null,
      terminal_verdict: terminal,
      action: 'record',
      excluded_proposal_ids: [],
      valid_proposal_ids: proposals.map((proposal) => proposal.proposal_id),
      candidate_count: proposals.length,
      valid_count: proposals.length,
      platform_groups: [],
      grouped: false,
      excluded_all: false,
      preferred_platform: text(preferred_platform, 80),
      selected_platform: null,
      selected_proposal_ids: null,
      skip_scoring: false,
      scoring_allowed: false,
      requires_more_results: terminal === 'timeout',
      not_six_state: true,
    };
  }
  if (explicitState === null && states.size === 0) return null;

  const excluded = new Set();
  for (const [proposalId, value] of states) {
    if (SIX_STATE_EXCLUDED.includes(value.state)) excluded.add(proposalId);
  }
  for (const proposalId of explicitObject?.excluded_proposal_ids ?? [])
    if (typeof proposalId === 'string') excluded.add(proposalId);
  // A round-level failed/unverifiable verdict is authoritative for the whole candidate set:
  // there is no subset of proposals that may still be scored.
  if (explicitState !== null && SIX_STATE_EXCLUDED.includes(explicitState)) {
    for (const proposal of proposals) excluded.add(proposal.proposal_id);
  }
  const validProposals = proposals.filter((proposal) => !excluded.has(proposal.proposal_id));
  const platforms = new Map();
  for (const proposal of validProposals) {
    const platform = states.get(proposal.proposal_id)?.platform ?? text(proposal.platform, 80) ?? 'unknown';
    if (!platforms.has(platform)) platforms.set(platform, []);
    platforms.get(platform).push(proposal.proposal_id);
  }
  const platformGroups = [...platforms.entries()]
    .map(([platform, proposalIds]) => ({ platform, proposal_ids: proposalIds }))
    .sort((left, right) => left.platform.localeCompare(right.platform));

  let derived = explicitState;
  if (derived === null) {
    const validStates = validProposals.map((proposal) => states.get(proposal.proposal_id)?.state).filter(Boolean);
    if (validStates.length === 0 && validProposals.length === 0) derived = SIX_STATE.UNVERIFIABLE;
    else if (validStates.length === 0) derived = SIX_STATE.PARTIAL;
    else if (validStates.includes(SIX_STATE.DIVERGENT_PLATFORM)) derived = SIX_STATE.DIVERGENT_PLATFORM;
    else if (validStates.includes(SIX_STATE.DIVERGENT)) derived = SIX_STATE.DIVERGENT;
    else if (validStates.includes(SIX_STATE.PARTIAL)) derived = SIX_STATE.PARTIAL;
    else if (validStates.every((value) => value === SIX_STATE.CONSISTENT)) derived = SIX_STATE.CONSISTENT;
    else derived = SIX_STATE.PARTIAL;
  }

  let action = SIX_STATE_ACTIONS[derived] ?? 'record';
  if (excluded.size > 0 && action !== 'group' && action !== 'skip' && action !== 'record') {
    action = action === 'exclude' ? 'exclude' : 'score';
  }
  if (validProposals.length === 0) action = 'exclude';
  const scoringAllowed = action === 'score' || action === 'group';

  const chosenPlatform = text(preferred_platform, 80);
  const selectedGroup =
    chosenPlatform !== null ? platformGroups.find((group) => group.platform === chosenPlatform) ?? null : null;
  return {
    state: derived,
    action,
    excluded_proposal_ids: [...excluded],
    valid_proposal_ids: validProposals.map((proposal) => proposal.proposal_id),
    candidate_count: proposals.length,
    valid_count: validProposals.length,
    platform_groups: platformGroups,
    grouped: action === 'group' && platformGroups.length > 1,
    excluded_all: validProposals.length === 0,
    preferred_platform: chosenPlatform,
    selected_platform: selectedGroup?.platform ?? null,
    selected_proposal_ids: selectedGroup?.proposal_ids ?? null,
    skip_scoring: action === 'skip',
    scoring_allowed: scoringAllowed,
    requires_more_results: derived === SIX_STATE.PARTIAL,
  };
}

function normalizeParticipant(entry) {
  if (typeof entry === 'string') {
    const machineId = text(entry, 200);
    return machineId === null ? null : { machine_id: machineId, name: machineId.slice(0, 24) };
  }
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const machineId = text(entry.machine_id, 200);
  if (machineId === null) return null;
  const name = text(entry.name, 80) ?? machineId.slice(0, 24);
  return { machine_id: machineId, name };
}

export function roundIdFor({ mode, task, initiator, openedAt, policy }) {
  return shortHash(
    'jr',
    JSON.stringify({
      mode,
      title: task?.title ?? '',
      brief: task?.brief ?? '',
      initiator: initiator?.machine_id ?? '',
      opened_at: openedAt,
      collab_mode: policy?.mode ?? '',
      importance: policy?.importance ?? '',
      strategy: policy?.strategy ?? '',
      judge_machine_id: policy?.judge_machine_id ?? '',
      merge_policy: policy?.merge_policy ?? '',
      project_id: policy?.sync?.project_id ?? '',
    }),
  );
}

export function proposalIdFor({ round_id, machine_id, text: body }) {
  return shortHash('pr', JSON.stringify({ round_id, machine_id, body }), 16);
}

export function sectionIdFor({ round_id, machine_id, title, content }) {
  return shortHash('se', JSON.stringify({ round_id, machine_id, title, content }), 12);
}

/**
 * Canonical identity of a proposal pool. The set is the lexicographically sorted array of proposal
 * ids: v3.9.8 dropped the content hashes and arrival order, because a machine that had fetched a
 * different subset computed a different digest for the same set and could never converge.
 */
export function proposalSetSha256(proposals) {
  if (!Array.isArray(proposals)) return null;
  return proposalSetSha256ForIds(sortedProposalIds(proposals));
}

/** One-line count/digest pair for frames that must not carry the proposals themselves. */
export function proposalSetSummary(round) {
  return {
    proposals: Array.isArray(round?.proposals) ? round.proposals.length : 0,
    proposal_set_sha256: proposalSetSha256(round?.proposals),
    proposal_pool_seq: Number.isInteger(round?.proposal_pool_seq) ? round.proposal_pool_seq : 0,
    proposal_ids: Array.isArray(round?.proposals)
      ? round.proposals.map((proposal) => proposal.proposal_id)
      : [],
  };
}

export function canonicalTask(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'JOINT_TASK_INVALID' };
  }
  const title = text(input.title, 240);
  const brief = text(input.brief ?? input.description, TASK_MAX_BYTES);
  if (title === null) return { ok: false, code: 'JOINT_TASK_TITLE_REQUIRED' };
  if (brief === null) return { ok: false, code: 'JOINT_TASK_BRIEF_REQUIRED' };
  const priority =
    typeof input.priority === 'string' && input.priority.trim() !== ''
      ? input.priority.trim().slice(0, 32)
      : 'normal';
  return {
    ok: true,
    task: {
      title,
      brief,
      priority,
      token_budget:
        typeof input.token_budget === 'string' ? input.token_budget.trim().slice(0, 32) : 'normal',
      created_at: Number.isFinite(input.created_at) ? Math.floor(input.created_at) : Date.now(),
    },
  };
}

/**
 * 开一个联合任务。PlanA 进入 analysis；PlanB 进入 collecting 并打开 10 分钟窗口。
 * 发起机只是“本轮调用 open 的机器”，不是固定角色。
 */
export function createRound({
  mode,
  task,
  initiator,
  participants,
  now = Date.now(),
  proposal_window_ms = PROPOSAL_WINDOW_MS,
  score_window_ms = SCORE_WINDOW_MS,
  collab_mode,
  importance,
  strategy,
  scope,
  server,
  project_id,
  sync_url,
  judge_machine_id = null,
  merge_policy = null,
}) {
  if (!MODES.includes(mode)) return { ok: false, code: 'JOINT_MODE_INVALID', detail: { mode } };
  const taskResult = canonicalTask(task);
  if (taskResult.ok !== true) return taskResult;
  const normalizedInitiator = normalizeParticipant(initiator);
  if (normalizedInitiator === null) return { ok: false, code: 'JOINT_INITIATOR_REQUIRED' };
  if (!Array.isArray(participants) || participants.length < 2)
    return { ok: false, code: 'JOINT_PARTICIPANTS_TOO_FEW' };
  if (participants.length > 64) return { ok: false, code: 'JOINT_PARTICIPANTS_TOO_MANY' };
  const machines = [];
  const seen = new Set();
  for (const entry of participants) {
    const normalized = normalizeParticipant(entry);
    if (normalized === null) return { ok: false, code: 'JOINT_PARTICIPANT_INVALID' };
    if (seen.has(normalized.machine_id)) continue;
    seen.add(normalized.machine_id);
    machines.push(normalized);
  }
  if (!seen.has(normalizedInitiator.machine_id)) machines.unshift(normalizedInitiator);
  if (machines.length < 2) return { ok: false, code: 'JOINT_PARTICIPANTS_TOO_FEW' };
  const judge =
    judge_machine_id === null || judge_machine_id === undefined
      ? null
      : normalizeParticipant({ machine_id: judge_machine_id });
  if (judge_machine_id !== null && judge_machine_id !== undefined && judge === null)
    return { ok: false, code: 'JOINT_JUDGE_INVALID' };
  if (judge !== null && !machines.some((machine) => machine.machine_id === judge.machine_id))
    return { ok: false, code: 'JOINT_JUDGE_NOT_PARTICIPANT', detail: { machine_id: judge.machine_id } };
  const normalizedMergePolicy =
    merge_policy === null || merge_policy === undefined ? null : normalizeMergePolicy(merge_policy);
  if (merge_policy !== null && merge_policy !== undefined && normalizedMergePolicy === null)
    return { ok: false, code: 'JOINT_MERGE_POLICY_INVALID', detail: { merge_policy } };
  const policyResult = resolveCollabPolicy({
    mode: collab_mode,
    importance,
    priority: taskResult.task.priority,
    strategy: strategy ?? (mode === MODE_PLAN_B ? EXECUTION_STRATEGY.MULTI : EXECUTION_STRATEGY.AUTO),
    scope,
    server,
    project_id,
    sync_url,
  });
  if (policyResult.ok !== true) return policyResult;
  const policy = policyResult.policy;
  const openedAt = Math.max(0, Math.floor(now));
  const windowMs = Number.isFinite(proposal_window_ms)
    ? Math.max(0, Math.floor(proposal_window_ms))
    : PROPOSAL_WINDOW_MS;
  const scoreMs = Number.isFinite(score_window_ms)
    ? Math.max(0, Math.floor(score_window_ms))
    : SCORE_WINDOW_MS;
  const round = {
    v: FLEET_JOINT_VERSION,
    round_id: roundIdFor({
      mode,
      task: taskResult.task,
      initiator: normalizedInitiator,
      openedAt,
      policy: { ...policy, judge_machine_id: judge?.machine_id ?? null, merge_policy: normalizedMergePolicy },
    }),
    mode,
    status: mode === MODE_PLAN_A ? ROUND_STATUS.ANALYSIS : ROUND_STATUS.COLLECTING,
    collab: policy,
    judge_machine_id: judge?.machine_id ?? null,
    merge_policy: normalizedMergePolicy,
    initiator: normalizedInitiator,
    participants: machines,
    task: taskResult.task,
    opened_at: openedAt,
    updated_at: openedAt,
    proposal_window_ms: windowMs,
    proposal_deadline_at: openedAt + windowMs,
    score_window_ms: scoreMs,
    scoring_deadline_at: openedAt + windowMs + scoreMs,
    analysis: null,
    task_tree: null,
    tier: null,
    importance: policy.importance,
    budget_hint: null,
    plan_sha256: null,
    plan_steps: [],
    execution: null,
    executions: [],
    assignments: {},
    proposals: [],
    proposal_pool_seq: 0,
    proposal_set_sha256: null,
    proposal_expectation: null,
    ballots: {},
    advisory_ballots: {},
    heartbeats: {},
    last_heartbeat_at: null,
    tally: null,
    final_plan: null,
    refine_candidates: [],
    refine_ballots: {},
    advisory_refine_ballots: {},
    refine_tally: null,
    refined_final_plan: null,
    refine_deadline_at: null,
    six_state: null,
    six_state_gate: null,
    candidate_states: {},
    reports: [],
    events: [],
    abandoned_machines: [],
    reassignment: null,
    manual_queue: [],
    closeout: null,
    memory: [],
  };
  return { ok: true, round };
}

export function canTransition(round, next) {
  const allowed = STATUS_TRANSITIONS[round?.status];
  return allowed instanceof Set && allowed.has(next);
}

export function transitionRound(round, next, now = Date.now()) {
  if (round === null || typeof round !== 'object') return { ok: false, code: 'JOINT_ROUND_INVALID' };
  if (!canTransition(round, next))
    return { ok: false, code: 'JOINT_TRANSITION_INVALID', detail: { from: round.status, to: next } };
  return {
    ok: true,
    round: { ...round, status: next, updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)) },
  };
}

function normalizeAnalysis(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const summary = text(input.summary ?? input.analysis, 8000);
  if (summary === null) return null;
  const approach = text(input.approach, 8000) ?? '';
  const risks = Array.isArray(input.risks)
    ? input.risks
        .map((entry) => text(entry, 2000))
        .filter((entry) => entry !== null)
        .slice(0, 32)
    : [];
  const workstreams = Array.isArray(input.workstreams)
    ? input.workstreams
        .map((entry) => text(entry, 2000))
        .filter((entry) => entry !== null)
        .slice(0, 64)
    : [];
  return { summary, approach, risks, workstreams };
}

/**
 * 记录 PlanA 的分析与 steps。steps 已经是 buildPlan 校验后的计划步骤，调用方负责构建/保存计划。
 * 这样协议层不需要知道 argv 细节，也不会把模型给的命令直接写进 round。
 */
export function recordPlan({ round, analysis, plan, _steps, now = Date.now() }) {
  if (round?.mode !== MODE_PLAN_A && round?.mode !== MODE_PLAN_B)
    return { ok: false, code: 'JOINT_MODE_INVALID' };
  const normalizedAnalysis = normalizeAnalysis(analysis);
  if (normalizedAnalysis === null) return { ok: false, code: 'JOINT_ANALYSIS_INVALID' };
  if (
    plan === null ||
    typeof plan !== 'object' ||
    typeof plan.plan_sha256 !== 'string' ||
    !Array.isArray(plan.steps)
  ) {
    return { ok: false, code: 'JOINT_PLAN_INVALID' };
  }
  const distinctMachines = new Set(plan.steps.map((step) => step.machine_id));
  for (const machineId of distinctMachines) {
    if (!round.participants.some((machine) => machine.machine_id === machineId)) {
      return { ok: false, code: 'JOINT_STEP_MACHINE_NOT_PARTICIPANT', detail: { machine_id: machineId } };
    }
  }
  if (
    round.mode === MODE_PLAN_B &&
    round.status !== ROUND_STATUS.TALLIED &&
    round.status !== ROUND_STATUS.PLANNED
  ) {
    return { ok: false, code: 'JOINT_TALLY_REQUIRED', detail: { status: round.status } };
  }
  if (
    round.mode === MODE_PLAN_A &&
    round.status !== ROUND_STATUS.ANALYSIS &&
    round.status !== ROUND_STATUS.PLANNED
  ) {
    return { ok: false, code: 'JOINT_ANALYSIS_PHASE_CLOSED', detail: { status: round.status } };
  }
  const assignments = {};
  for (const step of plan.steps) {
    if (!assignments[step.machine_id]) assignments[step.machine_id] = [];
    assignments[step.machine_id].push(step.step_id);
  }
  return {
    ok: true,
    round: {
      ...round,
      status: ROUND_STATUS.PLANNED,
      analysis: normalizedAnalysis,
      ...(plan.task_tree === undefined || plan.task_tree === null ? {} : { task_tree: plan.task_tree }),
      ...(typeof plan.tier === 'string' && plan.tier !== '' ? { tier: plan.tier } : {}),
      ...(plan.importance === undefined || plan.importance === null ? {} : { importance: plan.importance }),
      ...(plan.merge_policy === undefined || plan.merge_policy === null
        ? {}
        : { merge_policy: plan.merge_policy }),
      ...(plan.budget_hint === undefined || plan.budget_hint === null ? {} : { budget_hint: plan.budget_hint }),
      plan_sha256: plan.plan_sha256,
      plan_steps: plan.steps.map((step) => {
        const writeScope = Array.isArray(step.write_scope) ? [...step.write_scope] : [];
        const classified = classifyCommandSideEffect(step.command_argv);
        const metadata = normalizeStepContract(step);
        return {
          step_id: step.step_id,
          machine_id: step.machine_id,
          command_hash: step.command_hash,
          // Never trust a caller-supplied classification: the plan is re-derived here from the
          // argv the plan actually carries, and a write scope still outranks the classifier.
          side_effect: writeScope.length > 0 ? 'mutating' : classified.side_effect,
          depends_on: Array.isArray(step.depends_on) ? [...step.depends_on] : [],
          write_scope: writeScope,
          ...metadata,
        };
      }),
      assignments,
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
  };
}

function splitSections(raw) {
  const body = raw.trim();
  if (body === '') return [];
  const parts = [];
  const heading = /^#{1,4}\s+([^\n]{1,200})\n/gm;
  let match;
  const starts = [];
  while ((match = heading.exec(body)) !== null) {
    starts.push({ index: match.index, title: match[1].trim(), contentStart: match.index + match[0].length });
  }
  if (starts.length === 0 || starts[0].index > 0) {
    const preface = starts.length === 0 ? body : body.slice(0, starts[0].index).trim();
    if (preface !== '') parts.push({ title: '方案概览', content: preface });
  }
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index];
    const end = index + 1 < starts.length ? starts[index + 1].index : body.length;
    const content = body.slice(start.contentStart, end).trim();
    if (content !== '') parts.push({ title: start.title, content });
  }
  return parts;
}

function normalizeSections(input, _roundId, _machineId) {
  if (Array.isArray(input)) {
    const sections = [];
    for (const entry of input) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const title = text(entry.title, 200) ?? `方案段落 ${sections.length + 1}`;
      const content = text(entry.content ?? entry.text, 64 * 1024);
      if (content === null) return null;
      sections.push({ title, content });
    }
    return sections;
  }
  if (typeof input === 'string') return splitSections(input);
  return null;
}

/**
 * 归一化一份竞选方案。方案正文保存在本机 round 文件里（不写审计），带内容 hash 便于去重。
 * 允许纯文本或结构化 sections；纯文本按 Markdown 标题切段，至少保留一个“方案概览”。
 */
export function normalizeProposal({ round_id, machine_id, text: body, sections, now = Date.now(), platform = null, state = null, verification = null }) {
  const raw = typeof body === 'string' ? body : null;
  const inputSections = raw === null ? sections : raw;
  const normalizedSections = normalizeSections(inputSections, round_id, machine_id);
  if (normalizedSections === null || normalizedSections.length === 0)
    return { ok: false, code: 'JOINT_PROPOSAL_EMPTY' };
  if (normalizedSections.length > PROPOSAL_MAX_SECTIONS)
    return { ok: false, code: 'JOINT_PROPOSAL_TOO_MANY_SECTIONS' };
  const assembled = normalizedSections
    .map((section) => `## ${section.title}\n${section.content}`)
    .join('\n\n');
  if (Buffer.byteLength(assembled, 'utf8') > PROPOSAL_MAX_BYTES)
    return { ok: false, code: 'JOINT_PROPOSAL_TOO_LARGE' };
  const proposalId = proposalIdFor({ round_id, machine_id, text: assembled });
  const sixState = normalizeSixState(state ?? verification?.state);
  if ((state !== null && state !== undefined) || (verification?.state !== undefined && verification?.state !== null)) {
    if (sixState === null) return { ok: false, code: 'JOINT_PROPOSAL_STATE_INVALID' };
  }
  const candidatePlatform = text(platform ?? verification?.platform, 80);
  return {
    ok: true,
    proposal: {
      proposal_id: proposalId,
      machine_id,
      received_at: Math.max(0, Math.floor(now)),
      ...(candidatePlatform === null ? {} : { platform: candidatePlatform }),
      ...(sixState === null ? {} : { state: sixState }),
      sections: normalizedSections.map((section) => ({
        section_id: sectionIdFor({ round_id, machine_id, title: section.title, content: section.content }),
        title: section.title,
        content: section.content,
        content_hash: sha256(section.content),
      })),
      summary: text(normalizedSections[0].content, 1600),
      bytes: Buffer.byteLength(assembled, 'utf8'),
      content_sha256: sha256(assembled),
    },
  };
}

export function canAcceptProposal(round, now = Date.now()) {
  if (round?.mode !== MODE_PLAN_B) return { ok: false, code: 'JOINT_MODE_NOT_PLAN_B' };
  if (round.status !== ROUND_STATUS.COLLECTING)
    return { ok: false, code: 'JOINT_PROPOSAL_WINDOW_CLOSED', detail: { status: round.status } };
  if (Math.floor(now) > round.proposal_deadline_at)
    return {
      ok: false,
      code: 'JOINT_PROPOSAL_WINDOW_CLOSED',
      detail: { deadline_at: round.proposal_deadline_at },
    };
  return { ok: true };
}

/**
 * 校验从 P2P 收到的方案，不能信任对方给的 proposal_id/hash/section_id。
 * 重新拼正文、重新计算 id 和 content hash；不一致即拒绝。
 */
export function validateReceivedProposal({ round, proposal, now = Date.now() }) {
  if (proposal === null || typeof proposal !== 'object' || Array.isArray(proposal))
    return { ok: false, code: 'JOINT_FRAME_PROPOSAL_INVALID' };
  if (
    typeof proposal.machine_id !== 'string' ||
    !round.participants.some((machine) => machine.machine_id === proposal.machine_id)
  ) {
    return { ok: false, code: 'JOINT_PROPOSAL_SENDER_NOT_PARTICIPANT' };
  }
  if (
    !Array.isArray(proposal.sections) ||
    proposal.sections.length === 0 ||
    proposal.sections.length > PROPOSAL_MAX_SECTIONS
  ) {
    return { ok: false, code: 'JOINT_PROPOSAL_SECTIONS_INVALID' };
  }
  const sections = [];
  for (const section of proposal.sections) {
    if (section === null || typeof section !== 'object' || Array.isArray(section))
      return { ok: false, code: 'JOINT_PROPOSAL_SECTIONS_INVALID' };
    const title = text(section.title, 200) ?? `方案段落 ${sections.length + 1}`;
    const content = text(section.content, 64 * 1024);
    if (content === null) return { ok: false, code: 'JOINT_PROPOSAL_SECTIONS_INVALID' };
    sections.push({ title, content });
  }
  const assembled = sections.map((section) => `## ${section.title}\n${section.content}`).join('\n\n');
  if (Buffer.byteLength(assembled, 'utf8') > PROPOSAL_MAX_BYTES)
    return { ok: false, code: 'JOINT_PROPOSAL_TOO_LARGE' };
  const normalized = normalizeProposal({
    round_id: round.round_id,
    machine_id: proposal.machine_id,
    text: assembled,
    now,
    platform: proposal.platform,
    state: proposal.state ?? proposal.verification?.state,
    verification: proposal.verification,
  });
  if (normalized.ok !== true) return normalized;
  if (typeof proposal.proposal_id !== 'string' || proposal.proposal_id !== normalized.proposal.proposal_id) {
    return { ok: false, code: 'JOINT_PROPOSAL_ID_MISMATCH' };
  }
  if (
    typeof proposal.content_sha256 === 'string' &&
    proposal.content_sha256 !== normalized.proposal.content_sha256
  ) {
    return { ok: false, code: 'JOINT_PROPOSAL_HASH_MISMATCH' };
  }
  return {
    ok: true,
    proposal: {
      ...normalized.proposal,
      // pool_seq is assigned by the initiator's decision center, not by the sender; preserving it
      // is what makes a snapshot backfill converge on the same ordinal as the canonical pool.
      ...(Number.isInteger(proposal.pool_seq) && proposal.pool_seq > 0
        ? { pool_seq: proposal.pool_seq }
        : {}),
    },
  };
}

export function addProposal({ round, proposal, now = Date.now(), allowClosed = false }) {
  const gate = allowClosed === true ? { ok: true } : canAcceptProposal(round, now);
  if (gate.ok !== true) return gate;
  if (!round.participants.some((machine) => machine.machine_id === proposal.machine_id)) {
    return { ok: false, code: 'JOINT_PROPOSAL_SENDER_NOT_PARTICIPANT' };
  }
  // The adjudicator must stay independent of the candidate pool. This is enforced at admission,
  // not only at scoring time, so a judge cannot become a producer and then grade its own plan.
  if (round.judge_machine_id !== null && proposal.machine_id === round.judge_machine_id) {
    return {
      ok: false,
      code: 'JOINT_JUDGE_CANNOT_PROPOSE',
      detail: { machine_id: proposal.machine_id },
    };
  }
  // A backfill may only add a proposal the initiator's snapshot actually named. Without this
  // gate any participant could inject an extra proposal after scoring_open and force every
  // honest machine back into an incomplete-pool state.
  if (allowClosed === true && round.proposal_expectation !== null) {
    const expectedIds = Array.isArray(round.proposal_expectation.proposal_ids)
      ? round.proposal_expectation.proposal_ids
      : [];
    if (expectedIds.length > 0 && !expectedIds.includes(proposal.proposal_id)) {
      return {
        ok: false,
        code: 'JOINT_PROPOSAL_NOT_IN_EXPECTATION',
        detail: { proposal_id: proposal.proposal_id },
      };
    }
  }
  const existing = round.proposals.find((entry) => entry.proposal_id === proposal.proposal_id);
  if (existing !== undefined) return { ok: true, round, reused: true, proposal: existing };
  const existingByMachine = round.proposals.find((entry) => entry.machine_id === proposal.machine_id);
  if (existingByMachine !== undefined) {
    // 补拉场景：同一个 machine 的正文必须逐字节相同；只有发起机给的 canonical seq 可以更新。
    if (existingByMachine.content_sha256 !== proposal.content_sha256) {
      return {
        ok: false,
        code: 'JOINT_PROPOSAL_DUPLICATE_MACHINE',
        detail: { machine_id: proposal.machine_id },
      };
    }
    if (Number.isInteger(proposal.pool_seq) && proposal.pool_seq !== existingByMachine.pool_seq) {
      const updated = { ...existingByMachine, pool_seq: proposal.pool_seq };
      return {
        ok: true,
        round: {
          ...round,
          proposals: round.proposals
            .map((entry) => (entry.machine_id === proposal.machine_id ? updated : entry))
            .sort(
              (left, right) =>
                (left.pool_seq ?? Number.MAX_SAFE_INTEGER) - (right.pool_seq ?? Number.MAX_SAFE_INTEGER) ||
                left.received_at - right.received_at ||
                left.proposal_id.localeCompare(right.proposal_id),
            ),
          proposal_pool_seq: Math.max(round.proposal_pool_seq ?? 0, proposal.pool_seq),
          proposal_set_sha256: proposalSetSha256(
            round.proposals.map((entry) => (entry.machine_id === proposal.machine_id ? updated : entry)),
          ),
          updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
        },
        reused: true,
        proposal: updated,
      };
    }
    return { ok: true, round, reused: true, proposal: existingByMachine };
  }
  const nextSeq =
    Number.isInteger(proposal.pool_seq) && proposal.pool_seq > 0
      ? proposal.pool_seq
      : (Number.isInteger(round.proposal_pool_seq) ? round.proposal_pool_seq : 0) + 1;
  const conflicting = round.proposals.find(
    (entry) => Number.isInteger(entry.pool_seq) && entry.pool_seq === nextSeq && entry.proposal_id !== proposal.proposal_id,
  );
  if (conflicting !== undefined) {
    return { ok: false, code: 'JOINT_PROPOSAL_SEQ_CONFLICT', detail: { pool_seq: nextSeq } };
  }
  const stamped = { ...proposal, pool_seq: nextSeq };
  const nextProposals = [...round.proposals, stamped].sort(
    (left, right) =>
      (left.pool_seq ?? Number.MAX_SAFE_INTEGER) - (right.pool_seq ?? Number.MAX_SAFE_INTEGER) ||
      left.received_at - right.received_at ||
      left.proposal_id.localeCompare(right.proposal_id),
  );
  const event = {
    at: Math.floor(now),
    type: 'proposal.received',
    machine_id: proposal.machine_id,
    proposal_id: proposal.proposal_id,
    pool_seq: nextSeq,
  };
  return {
    ok: true,
    round: {
      ...round,
      proposals: nextProposals,
      proposal_pool_seq: Math.max(round.proposal_pool_seq ?? 0, nextSeq),
      proposal_set_sha256: proposalSetSha256(nextProposals),
      events: [...round.events, event].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, event.at),
    },
    reused: false,
    proposal: stamped,
  };
}

/** 到点关窗；幂等。`force` 只用于发起机已决定提前收案，并 P2P 通知其他机器同步。 */
export function closeProposalWindow({ round, now = Date.now(), force = false }) {
  if (round?.mode !== MODE_PLAN_B) return { ok: false, code: 'JOINT_MODE_NOT_PLAN_B' };
  if (round.status !== ROUND_STATUS.COLLECTING) {
    if (round.status === ROUND_STATUS.SCORING || round.status === ROUND_STATUS.TALLIED)
      return { ok: true, round, already_closed: true };
    return { ok: false, code: 'JOINT_PROPOSAL_WINDOW_CLOSED', detail: { status: round.status } };
  }
  if (force !== true && Math.floor(now) < round.proposal_deadline_at) {
    return {
      ok: false,
      code: 'JOINT_PROPOSAL_WINDOW_OPEN',
      detail: { remaining_ms: round.proposal_deadline_at - Math.floor(now) },
    };
  }
  return {
    ok: true,
    round: {
      ...round,
      status: ROUND_STATUS.SCORING,
      scoring_deadline_at: Math.max(
        round.scoring_deadline_at,
        Math.floor(now) + (round.score_window_ms ?? SCORE_WINDOW_MS),
      ),
      proposal_set_sha256: proposalSetSha256(round.proposals),
      proposal_pool_seq: Number.isInteger(round.proposal_pool_seq) ? round.proposal_pool_seq : 0,
      events: [
        ...round.events,
        { at: Math.floor(now), type: 'proposal.window_closed', proposals: round.proposals.length },
      ].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
  };
}

/**
 * Record the initiator's proposal-set summary when `scoring_open` arrives. The local pool can
 * lag behind (a machine was offline while the last proposal was broadcast); storing the expected
 * digest makes that lag visible and gives the sync request something to converge on.
 */
export function setProposalExpectation({ round, from, summary, now = Date.now() }) {
  if (round?.initiator?.machine_id !== from) return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_CLOSE' };
  const expect = {
    proposal_set_sha256: typeof summary?.proposal_set_sha256 === 'string' ? summary.proposal_set_sha256 : null,
    proposals: Number.isInteger(summary?.proposals) ? summary.proposals : null,
    proposal_pool_seq: Number.isInteger(summary?.proposal_pool_seq) ? summary.proposal_pool_seq : null,
    proposal_ids: Array.isArray(summary?.proposal_ids)
      ? summary.proposal_ids.filter((id) => typeof id === 'string').slice(0, 32)
      : [],
    from,
    received_at: Math.floor(now),
  };
  return {
    ok: true,
    round: {
      ...round,
      proposal_expectation: expect,
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
      events: [
        ...round.events,
        {
          at: Math.floor(now),
          type: 'proposal.sync_required',
          expected: expect.proposal_set_sha256,
          local: proposalSetSha256(round.proposals),
          expected_count: expect.proposals,
          local_count: round.proposals.length,
        },
      ].slice(-500),
    },
  };
}

/** True when the local pool is byte-for-byte the set the initiator closed the window on. */
export function proposalExpectationMet(round) {
  const expect = round?.proposal_expectation;
  if (expect === null || typeof expect !== 'object') return null;
  return proposalSetSha256(round.proposals) === expect.proposal_set_sha256;
}

/**
 * Record an independent liveness heartbeat. This is deliberately separate from `reports` and
 * `last_report_at`: a heartbeat proves the service process is alive while a command runs, but it
 * must never satisfy the 30-minute progress rule or reset the abandonment clock.
 */
export function recordHeartbeat({ round, machine_id, state: leaseState = 'running', step_ids = [], now = Date.now() }) {
  if (!round?.participants?.some((machine) => machine.machine_id === machine_id)) {
    return { ok: false, code: 'JOINT_HEARTBEAT_NOT_PARTICIPANT' };
  }
  const at = Math.floor(now);
  const next = {
    machine_id,
    at,
    state: typeof leaseState === 'string' ? leaseState.slice(0, 40) : 'running',
    step_ids: Array.isArray(step_ids)
      ? step_ids.filter((id) => typeof id === 'string').slice(0, 16)
      : [],
  };
  return {
    ok: true,
    round: {
      ...round,
      heartbeats: { ...(round.heartbeats ?? {}), [machine_id]: next },
      last_heartbeat_at: Math.max(round.last_heartbeat_at ?? 0, at),
      updated_at: Math.max(round.updated_at ?? 0, at),
    },
    heartbeat: next,
  };
}

/** 30-minute progress is a report, not a heartbeat; heartbeat never satisfies this predicate. */
export function progressOverdue(round, machine_id, now = Date.now()) {
  const reports = (round?.reports ?? []).filter((report) => report.machine_id === machine_id);
  if (reports.length === 0) return true;
  const last = Math.max(...reports.map((report) => report.at));
  return Math.floor(now) - last > PROGRESS_INTERVAL_MS;
}
function scoringProposalIds(round) {
  const excluded = new Set();
  const gate =
    round?.six_state_gate ??
    evaluateSixStateGate({ round });
  for (const proposalId of gate?.excluded_proposal_ids ?? []) excluded.add(proposalId);
  if (gate?.excluded_all === true) return [];
  return round.proposals
    .map((proposal) => proposal.proposal_id)
    .filter((proposalId) => !excluded.has(proposalId));
}

export function validateScores({ round, machine_id, scores }) {
  if (round?.status !== ROUND_STATUS.SCORING && round?.status !== ROUND_STATUS.TALLIED) {
    return { ok: false, code: 'JOINT_SCORING_CLOSED', detail: { status: round?.status } };
  }
  if (!round.participants.some((machine) => machine.machine_id === machine_id)) {
    return { ok: false, code: 'JOINT_SCORER_NOT_PARTICIPANT' };
  }
  // A machine that missed one or more proposals must not score a partial pool: its ballot would
  // silently renormalize the ranking. The initiator's digest is the completeness gate.
  if (round.proposal_expectation !== null && proposalExpectationMet(round) !== true) {
    return {
      ok: false,
      code: 'JOINT_PROPOSAL_POOL_INCOMPLETE',
      detail: {
        expected: round.proposal_expectation?.proposal_set_sha256 ?? null,
        local: proposalSetSha256(round.proposals),
      },
    };
  }
  const skipGate =
    round.six_state_gate?.skip_scoring === true ||
    round.gate?.skip_scoring === true ||
    round.six_state === SIX_STATE.CONSISTENT ||
    round.gate_state === SIX_STATE.CONSISTENT ||
    evaluateSixStateGate({ round })?.skip_scoring === true;
  if (skipGate) {
    return { ok: false, code: 'JOINT_SCORING_SKIPPED', detail: { state: round.six_state_gate?.state ?? round.six_state ?? null } };
  }
  const exclusionGate =
    round.six_state_gate?.excluded_all === true ? round.six_state_gate : evaluateSixStateGate({ round });
  if (exclusionGate?.excluded_all === true)
    return { ok: false, code: 'JOINT_GATE_EXCLUDED', detail: { state: exclusionGate.state } };
  if (exclusionGate?.action === 'record' || exclusionGate?.requires_more_results === true)
    return {
      ok: false,
      code: 'JOINT_SIX_STATE_PARTIAL',
      detail: { state: exclusionGate.state, valid_proposal_ids: exclusionGate.valid_proposal_ids },
    };
  if (scores === null || typeof scores !== 'object' || Array.isArray(scores))
    return { ok: false, code: 'JOINT_SCORES_INVALID' };
  const proposalIds = new Set(scoringProposalIds(round));
  const normalized = {};
  for (const proposalId of proposalIds) {
    const value = scores[proposalId];
    // 3.8.2: a ballot may be a bare total (3.8.1 shape) or a structured object with dimensions.
    // Both normalize to {total, dimensions, rationale}; the tally reads `.total` only.
    let total;
    const dimensions = {};
    let rationale = null;
    if (typeof value === 'number') {
      total = value;
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const key of Object.keys(value)) {
        if (key !== 'total' && key !== 'dimensions' && key !== 'rationale') {
          return { ok: false, code: 'JOINT_SCORE_FIELD_UNKNOWN', detail: { proposal_id: proposalId, field: key } };
        }
      }
      total = value.total;
      if (value.dimensions !== undefined) {
        if (value.dimensions === null || typeof value.dimensions !== 'object' || Array.isArray(value.dimensions)) {
          return { ok: false, code: 'JOINT_SCORE_DIMENSIONS_INVALID', detail: { proposal_id: proposalId } };
        }
        for (const dimension of SCORE_DIMENSIONS) {
          if (value.dimensions[dimension] === undefined) continue;
          const score = value.dimensions[dimension];
          if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) {
            return {
              ok: false,
              code: 'JOINT_SCORE_DIMENSION_INVALID',
              detail: { proposal_id: proposalId, dimension },
            };
          }
          dimensions[dimension] = Math.round(score * 100) / 100;
        }
        for (const key of Object.keys(value.dimensions)) {
          if (!SCORE_DIMENSIONS.includes(key)) {
            return { ok: false, code: 'JOINT_SCORE_DIMENSION_UNKNOWN', detail: { proposal_id: proposalId, dimension: key } };
          }
        }
      }
      if (value.rationale !== undefined && value.rationale !== null) {
        if (typeof value.rationale !== 'string' || value.rationale.length > 2000) {
          return { ok: false, code: 'JOINT_SCORE_RATIONALE_INVALID', detail: { proposal_id: proposalId } };
        }
        rationale = value.rationale;
      }
    } else {
      return { ok: false, code: 'JOINT_SCORE_INVALID', detail: { proposal_id: proposalId } };
    }
    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0 || total > 100) {
      return { ok: false, code: 'JOINT_SCORE_INVALID', detail: { proposal_id: proposalId } };
    }
    normalized[proposalId] = {
      total: Math.round(total * 100) / 100,
      dimensions,
      rationale,
    };
  }
  for (const key of Object.keys(scores)) {
    if (!proposalIds.has(key))
      return { ok: false, code: 'JOINT_SCORE_UNKNOWN_PROPOSAL', detail: { proposal_id: key } };
  }
  return { ok: true, scores: normalized };
}

export function addBallot({ round, machine_id, scores, now = Date.now(), advisory = null }) {
  if (
    round.judge_machine_id !== null &&
    (round.proposals ?? []).some((proposal) => proposal.machine_id === round.judge_machine_id)
  ) {
    return { ok: false, code: 'JOINT_JUDGE_IS_CANDIDATE', detail: { judge_machine_id: round.judge_machine_id } };
  }
  const validated = validateScores({ round, machine_id, scores });
  if (validated.ok !== true) return validated;
  // Only the declared judge's ballot is final. Every other participant's score is an advisory
  // self-report: useful for audit and UI, never an input to the ranking. This is enforced by
  // identity, not by a peer-supplied `advisory:false` flag.
  const hasJudge = round.judge_machine_id !== null && round.judge_machine_id !== undefined;
  const isAdvisory = hasJudge
    ? machine_id !== round.judge_machine_id
    : advisory === true;
  const ballotKey = isAdvisory ? 'advisory_ballots' : 'ballots';
  const existing = (round[ballotKey] ?? {})[machine_id];
  if (existing !== undefined) {
    const same =
      Object.keys(validated.scores).every(
        (key) => JSON.stringify(existing.scores[key]) === JSON.stringify(validated.scores[key]),
      ) &&
      Object.keys(existing.scores).length === Object.keys(validated.scores).length;
    if (same) return { ok: true, round, reused: true, ballot: existing, advisory: isAdvisory };
    return { ok: false, code: 'JOINT_BALLOT_DUPLICATE_CHANGED', detail: { machine_id } };
  }
  const ballot = {
    machine_id,
    scores: validated.scores,
    submitted_at: Math.floor(now),
    ...(isAdvisory ? { advisory: true } : { judge: round.judge_machine_id === machine_id }),
  };
  return {
    ok: true,
    round: {
      ...round,
      [ballotKey]: { ...(round[ballotKey] ?? {}), [machine_id]: ballot },
      events: [
        ...round.events,
        {
          at: ballot.submitted_at,
          type: isAdvisory ? 'ballot.advisory' : 'ballot.received',
          machine_id,
          proposals: Object.keys(validated.scores).length,
        },
      ].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, ballot.submitted_at),
    },
    reused: false,
    ballot,
    advisory: isAdvisory,
  };
}

function sectionFingerprint(section) {
  const normalized = String(section.content ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return sha256(
    `${String(section.title ?? '')
      .trim()
      .toLowerCase()}|${normalized}`,
  );
}

/**
 * 评分汇总与选优。
 *
 * 3.8.3 P0 口径：
 * 1. 六态门先于评分：consistent 直接采纳共识稿并跳过评分；failed/unverifiable 的候选排除；
 *    divergent-platform 只允许平台内比较，绝不跨平台择优。
 * 2. 只有 `judge_machine_id` 的票是最终裁决；其他参与机的票是 advisory self-report，单独
 *    保存但不进入排名。
 * 3. 普通 `divergent` 仍按总分/平均分/票数/到达时间排序；`score-fuse` 不做模块级嫁接，
 *    只取整稿冠军（融合稿在 refine 阶段唯一生成）。
 */
export function tallyRound({
  round,
  now = Date.now(),
  allow_partial = false,
  gate = null,
  gate_state = null,
  candidate_states = null,
  preferred_platform = null,
}) {
  if (round?.mode !== MODE_PLAN_B) return { ok: false, code: 'JOINT_MODE_NOT_PLAN_B' };
  if (round.status !== ROUND_STATUS.SCORING && round.status !== ROUND_STATUS.TALLIED) {
    return { ok: false, code: 'JOINT_SCORING_CLOSED', detail: { status: round.status } };
  }
  if (round.proposals.length === 0) return { ok: false, code: 'JOINT_NO_PROPOSALS' };
  if (
    round.judge_machine_id !== null &&
    round.judge_machine_id !== undefined &&
    round.proposals.some((proposal) => proposal.machine_id === round.judge_machine_id)
  ) {
    return { ok: false, code: 'JOINT_JUDGE_IS_CANDIDATE', detail: { judge_machine_id: round.judge_machine_id } };
  }
  if (round.proposal_expectation !== null && proposalExpectationMet(round) !== true) {
    return {
      ok: false,
      code: 'JOINT_PROPOSAL_POOL_INCOMPLETE',
      detail: {
        expected: round.proposal_expectation?.proposal_set_sha256 ?? null,
        local: proposalSetSha256(round.proposals),
      },
    };
  }
  const activeGate =
    gate ??
    (gate_state !== null
      ? evaluateSixStateGate({ round, state: gate_state, candidate_states, preferred_platform })
      : round.six_state_gate ??
        evaluateSixStateGate({ round, state: null, candidate_states, preferred_platform }));
  if (activeGate !== null && activeGate.excluded_all === true)
    return {
      ok: false,
      code: 'JOINT_GATE_EXCLUDED',
      detail: { state: activeGate.state, excluded: activeGate.excluded_proposal_ids },
    };
  if (activeGate !== null && (activeGate.action === 'record' || activeGate.requires_more_results === true))
    return {
      ok: false,
      code: 'JOINT_SIX_STATE_PARTIAL',
      detail: {
        state: activeGate.state,
        valid_proposal_ids: activeGate.valid_proposal_ids,
        requires_more_results: true,
      },
    };
  const validIds = new Set(activeGate?.valid_proposal_ids ?? round.proposals.map((proposal) => proposal.proposal_id));
  const validProposals = round.proposals.filter((proposal) => validIds.has(proposal.proposal_id));
  if (validProposals.length === 0)
    return { ok: false, code: 'JOINT_GATE_EXCLUDED', detail: { state: activeGate?.state ?? null } };

  // `consistent` means the machines already agree; a ballot cannot add information and is skipped.
  if (activeGate?.skip_scoring === true) {
    const winner = validProposals
      .slice()
      .sort(
        (left, right) =>
          (left.pool_seq ?? Number.MAX_SAFE_INTEGER) - (right.pool_seq ?? Number.MAX_SAFE_INTEGER) ||
          left.received_at - right.received_at ||
          left.proposal_id.localeCompare(right.proposal_id),
      )[0];
    const ranking = [{
      proposal_id: winner.proposal_id,
      machine_id: winner.machine_id,
      platform: winner.platform ?? null,
      pool_seq: winner.pool_seq ?? null,
      sum: 0,
      average: 0,
      ballots: 0,
      dimensions: {},
      received_at: winner.received_at,
      section_count: winner.sections.length,
      consensus: true,
    }];
    const final = assembleFinalPlan({ winner, supplements: [], ranking, partial: false });
    const tally = {
      winner_proposal_id: winner.proposal_id,
      winner_machine_id: winner.machine_id,
      ranking,
      supplements: [],
      ballots: 0,
      required_ballots: 0,
      partial: false,
      missing_machine_ids: [],
      judge_machine_id: round.judge_machine_id ?? null,
      advisory_ballots: Object.keys(round.advisory_ballots ?? {}).length,
      final_ballot_machine_ids: [],
      gate_state: activeGate.state,
      gate: activeGate,
      skipped_scoring: true,
      consensus_count: validProposals.length,
      grouped: false,
      requires_platform_choice: false,
      tallied_at: Math.floor(now),
      final_sha256: sha256(final.text),
    };
    return {
      ok: true,
      round: {
        ...round,
        status: ROUND_STATUS.TALLIED,
        tally,
        final_plan: final,
        six_state: activeGate.state,
        six_state_gate: activeGate,
        events: [
          ...round.events,
          {
            at: tally.tallied_at,
            type: 'tally.consistent',
            winner_proposal_id: winner.proposal_id,
            gate_state: activeGate.state,
          },
        ].slice(-500),
        updated_at: Math.max(round.updated_at ?? 0, tally.tallied_at),
      },
      tally,
      final_plan: final,
    };
  }

  const judgeMachineId = round.judge_machine_id ?? null;
  const required = judgeMachineId === null
    ? round.participants.filter((machine) => !round.abandoned_machines.includes(machine.machine_id))
    : round.participants.filter((machine) => machine.machine_id === judgeMachineId);
  if (judgeMachineId !== null && required.length === 0)
    return { ok: false, code: 'JOINT_JUDGE_NOT_PARTICIPANT', detail: { judge_machine_id: judgeMachineId } };
  const finalBallots =
    judgeMachineId === null
      ? round.ballots
      : round.ballots[judgeMachineId] === undefined
        ? {}
        : { [judgeMachineId]: round.ballots[judgeMachineId] };
  const missing = required.filter((machine) => finalBallots[machine.machine_id] === undefined);
  if (judgeMachineId !== null && missing.length > 0) {
    return {
      ok: false,
      code: 'JOINT_JUDGE_SCORE_REQUIRED',
      detail: { judge_machine_id: judgeMachineId, advisory_ballots: Object.keys(round.advisory_ballots ?? {}).length },
    };
  }
  if (missing.length > 0 && allow_partial !== true) {
    return {
      ok: false,
      code: 'JOINT_SCORE_INCOMPLETE',
      detail: {
        missing_machine_ids: missing.map((machine) => machine.machine_id),
        received: Object.keys(finalBallots).length,
        required: required.length,
      },
    };
  }
  if (judgeMachineId === null && missing.length > 0 && Object.keys(finalBallots).length < 2) {
    return { ok: false, code: 'JOINT_SCORE_QUORUM', detail: { received: Object.keys(finalBallots).length } };
  }

  const proposalById = new Map(validProposals.map((proposal) => [proposal.proposal_id, proposal]));
  const rankProposals = (proposals) =>
    proposals
      .map((proposal) => {
        const values = [];
        const dimensionSums = {};
        for (const ballot of Object.values(finalBallots)) {
          const score = ballot.scores[proposal.proposal_id];
          const total = typeof score === 'number' ? score : score?.total;
          if (typeof total === 'number') {
            values.push(total);
            for (const dimension of SCORE_DIMENSIONS) {
              const dimensionScore = score?.dimensions?.[dimension];
              if (typeof dimensionScore === 'number') {
                dimensionSums[dimension] = (dimensionSums[dimension] ?? 0) + dimensionScore;
              }
            }
          }
        }
        const sum = values.reduce((total, value) => total + value, 0);
        const average = values.length === 0 ? 0 : sum / values.length;
        const dimensions = {};
        for (const [dimension, dimensionSum] of Object.entries(dimensionSums)) {
          dimensions[dimension] = Math.round((dimensionSum / values.length) * 100) / 100;
        }
        return {
          proposal_id: proposal.proposal_id,
          machine_id: proposal.machine_id,
          platform: proposal.platform ?? null,
          pool_seq: proposal.pool_seq ?? null,
          sum: Math.round(sum * 100) / 100,
          average: Math.round(average * 100) / 100,
          ballots: values.length,
          dimensions,
          received_at: proposal.received_at,
          section_count: proposal.sections.length,
        };
      })
      .sort(
        (left, right) =>
          right.sum - left.sum ||
          right.average - left.average ||
          right.ballots - left.ballots ||
          left.received_at - right.received_at ||
          left.proposal_id.localeCompare(right.proposal_id),
      );

  const groupDefs = activeGate?.grouped === true
    ? activeGate.platform_groups
        .map((group) => ({
          platform: group.platform,
          proposal_ids: group.proposal_ids.filter((proposalId) => validIds.has(proposalId)),
        }))
        .filter((group) => group.proposal_ids.length > 0)
    : [];
  const selectedPlatform = activeGate?.selected_platform ?? text(preferred_platform, 80) ?? null;
  let scopeProposals = validProposals;
  let scopeGroups = null;
  if (groupDefs.length > 1) {
    if (selectedPlatform === null) {
      const groups = groupDefs.map((group) => {
        const proposals = group.proposal_ids.map((proposalId) => proposalById.get(proposalId)).filter(Boolean);
        const ranking = rankProposals(proposals);
        return {
          platform: group.platform,
          proposal_ids: group.proposal_ids,
          ranking,
          winner_proposal_id: ranking[0]?.proposal_id ?? null,
          winner_machine_id: ranking[0]?.machine_id ?? null,
          ballots: Object.keys(finalBallots).length,
        };
      });
      const ranking = groups.flatMap((group) =>
        group.ranking.map((entry) => ({ ...entry, platform: group.platform, group_winner: group.winner_proposal_id === entry.proposal_id })),
      );
      const tally = {
        winner_proposal_id: null,
        winner_machine_id: null,
        ranking,
        supplements: [],
        groups,
        grouped: true,
        requires_platform_choice: true,
        platform_groups: groups.map((group) => ({
          platform: group.platform,
          proposal_ids: group.proposal_ids,
          winner_proposal_id: group.winner_proposal_id,
          winner_machine_id: group.winner_machine_id,
        })),
        ballots: Object.keys(finalBallots).length,
        required_ballots: required.length,
        partial: missing.length > 0,
        missing_machine_ids: missing.map((machine) => machine.machine_id),
        judge_machine_id: judgeMachineId,
        advisory_ballots: Object.keys(round.advisory_ballots ?? {}).length,
        final_ballot_machine_ids: Object.keys(finalBallots),
        gate_state: activeGate.state,
        gate: activeGate,
        skipped_scoring: false,
        tallied_at: Math.floor(now),
        final_sha256: null,
      };
      return {
        ok: true,
        round: {
          ...round,
          status: ROUND_STATUS.TALLIED,
          tally,
          final_plan: null,
          six_state: activeGate.state,
          six_state_gate: activeGate,
          events: [
            ...round.events,
            {
              at: tally.tallied_at,
              type: 'tally.grouped',
              gate_state: activeGate.state,
              groups: groups.length,
            },
          ].slice(-500),
          updated_at: Math.max(round.updated_at ?? 0, tally.tallied_at),
        },
        tally,
        final_plan: null,
      };
    }
    const selected = groupDefs.find((group) => group.platform === selectedPlatform);
    if (selected === undefined)
      return { ok: false, code: 'JOINT_PLATFORM_UNKNOWN', detail: { platform: selectedPlatform } };
    scopeProposals = selected.proposal_ids.map((proposalId) => proposalById.get(proposalId)).filter(Boolean);
    scopeGroups = groupDefs.map((group) => {
      const proposals = group.proposal_ids.map((proposalId) => proposalById.get(proposalId)).filter(Boolean);
      const groupRanking = rankProposals(proposals);
      return {
        platform: group.platform,
        proposal_ids: group.proposal_ids,
        ranking: groupRanking,
        winner_proposal_id: groupRanking[0]?.proposal_id ?? null,
        winner_machine_id: groupRanking[0]?.machine_id ?? null,
        ballots: Object.keys(finalBallots).length,
      };
    });
  }

  const ranking = rankProposals(scopeProposals);
  if (ranking.length === 0)
    return { ok: false, code: 'JOINT_GATE_EXCLUDED', detail: { state: activeGate?.state ?? null } };
  const winner = proposalById.get(ranking[0].proposal_id);
  const supplements = [];
  // score-fuse / n+1 is a whole-draft policy: no section-level grafting from runner-ups.
  if (!usesNPlusOneRefine(round)) {
    const winnerFingerprints = new Set(winner.sections.map(sectionFingerprint));
    for (const entry of ranking.slice(1, 3)) {
      const proposal = proposalById.get(entry.proposal_id);
      for (const section of proposal.sections) {
        const fingerprint = sectionFingerprint(section);
        if (winnerFingerprints.has(fingerprint)) continue;
        winnerFingerprints.add(fingerprint);
        supplements.push({
          proposal_id: proposal.proposal_id,
          machine_id: proposal.machine_id,
          rank: ranking.findIndex((rankingEntry) => rankingEntry.proposal_id === proposal.proposal_id) + 1,
          section_id: section.section_id,
          title: section.title,
          content: section.content,
          score: entry.sum,
        });
        if (supplements.length >= 8) break;
      }
      if (supplements.length >= 8) break;
    }
  }
  const final = assembleFinalPlan({ winner, supplements, ranking, partial: missing.length > 0 });
  const tally = {
    winner_proposal_id: winner.proposal_id,
    winner_machine_id: winner.machine_id,
    ranking,
    supplements: supplements.map((section) => ({
      proposal_id: section.proposal_id,
      machine_id: section.machine_id,
      rank: section.rank,
      section_id: section.section_id,
      title: section.title,
      score: section.score,
    })),
    groups: scopeGroups,
    grouped: scopeGroups !== null,
    selected_platform: selectedPlatform,
    requires_platform_choice: false,
    ballots: Object.keys(finalBallots).length,
    required_ballots: required.length,
    partial: missing.length > 0,
    missing_machine_ids: missing.map((machine) => machine.machine_id),
    judge_machine_id: judgeMachineId,
    advisory_ballots: Object.keys(round.advisory_ballots ?? {}).length,
    final_ballot_machine_ids: Object.keys(finalBallots),
    gate_state: activeGate?.state ?? null,
    gate: activeGate ?? null,
    skipped_scoring: false,
    tallied_at: Math.floor(now),
    final_sha256: sha256(final.text),
  };
  return {
    ok: true,
    round: {
      ...round,
      status: ROUND_STATUS.TALLIED,
      tally,
      final_plan: final,
      six_state: activeGate?.state ?? round.six_state ?? null,
      six_state_gate: activeGate ?? round.six_state_gate ?? null,
      events: [
        ...round.events,
        {
          at: tally.tallied_at,
          type: 'tally',
          winner_proposal_id: winner.proposal_id,
          ballots: tally.ballots,
          partial: tally.partial,
          gate_state: tally.gate_state,
        },
      ].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, tally.tallied_at),
    },
    tally,
    final_plan: final,
  };
}

/**
 * 把发起机广播的 tally 帧落到参与机本地 round。
 *
 * 只接受发起机、且只接受“最终文本 + tally”自洽的帧：final_sha256 必须等于实际文本哈希，
 * winner 必须是本地已收到的 proposal。参与机不改票、不重算排名，避免各机算法漂移。
 */
export function applyReceivedTally({ round, from, final_plan, tally, now = Date.now() }) {
  if (round.initiator.machine_id !== from) return { ok: false, code: 'JOINT_TALLY_NOT_INITIATOR' };
  const consistentClose =
    round.status === ROUND_STATUS.COLLECTING &&
    tally?.skipped_scoring === true &&
    tally?.gate_state === SIX_STATE.CONSISTENT;
  if (!consistentClose && round.status !== ROUND_STATUS.SCORING && round.status !== ROUND_STATUS.TALLIED)
    return { ok: false, code: 'JOINT_SCORING_CLOSED', detail: { status: round.status } };
  if (tally === null || typeof tally !== 'object')
    return { ok: false, code: 'JOINT_TALLY_FINAL_INVALID' };
  const groupedNoWinner = tally.grouped === true && tally.winner_proposal_id === null;
  if (groupedNoWinner) {
    if (final_plan !== null && final_plan !== undefined)
      return { ok: false, code: 'JOINT_TALLY_FINAL_INVALID' };
    if (!Array.isArray(tally.groups) || tally.groups.length < 2)
      return { ok: false, code: 'JOINT_TALLY_FINAL_INVALID' };
  } else {
    const final = final_plan;
    if (
      final === null ||
      typeof final !== 'object' ||
      typeof final.text !== 'string' ||
      final.text.trim() === '' ||
      Buffer.byteLength(final.text, 'utf8') > 512 * 1024 ||
      !Array.isArray(final.sections)
    )
      return { ok: false, code: 'JOINT_TALLY_FINAL_INVALID' };
    if (typeof tally.final_sha256 !== 'string' || sha256(final.text) !== tally.final_sha256)
      return { ok: false, code: 'JOINT_TALLY_HASH_MISMATCH' };
    if (!round.proposals.some((proposal) => proposal.proposal_id === tally.winner_proposal_id))
      return { ok: false, code: 'JOINT_TALLY_WINNER_UNKNOWN' };
    if (
      round.status === ROUND_STATUS.TALLIED &&
      round.final_plan?.text === final.text &&
      round.tally?.final_sha256 === tally.final_sha256
    )
      return { ok: true, round, reused: true };
  }
  return {
    ok: true,
    round: {
      ...round,
      status: ROUND_STATUS.TALLIED,
      tally,
      final_plan: groupedNoWinner ? null : final_plan,
      ...(typeof tally.gate_state === 'string' ? { six_state: tally.gate_state } : {}),
      ...(tally.gate && typeof tally.gate === 'object' ? { six_state_gate: tally.gate } : {}),
      events: [
        ...round.events,
        {
          at: now,
          type: groupedNoWinner ? 'tally.grouped_received' : 'tally.received',
          winner_proposal_id: tally.winner_proposal_id,
          ballots: tally.ballots,
          partial: tally.partial === true,
          gate_state: tally.gate_state ?? null,
        },
      ].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, now),
    },
  };
}

export const REFINE_MAX_CANDIDATES = 3;
export const REFINE_MAX_BYTES = 900 * 1024;
/** P2P transport is capped at four full candidates: top three originals + exactly one fused. */
export const REFINE_MAX_TRANSPORT_CANDIDATES = 4;
export const REFINE_MAX_TRANSPORT_ORIGINALS = 3;

function proposalText(proposal) {
  if (typeof proposal?.text === 'string' && proposal.text !== '') return proposal.text;
  if (!Array.isArray(proposal?.sections)) return null;
  return proposal.sections.map((section) => `## ${section.title}\n${section.content}`).join('\n\n');
}

function refineCandidateFrom({ kind, source_proposal_id, source_machine_id, text }) {
  const candidateId = shortHash(
    'rc',
    JSON.stringify({ kind, source_proposal_id: source_proposal_id ?? null, text }),
    12,
  );
  return {
    candidate_id: candidateId,
    kind,
    // Whole-text blending is its own mode. Module grafting is a MergePlan v1 manifest and never
    // arrives as a refine candidate, so a caller cannot mistake one for the other.
    merge_mode: kind === 'blended' ? 'whole_text_blended' : 'whole_text_candidate',
    source_proposal_id: source_proposal_id ?? null,
    source_machine_id: source_machine_id ?? null,
    sha256: sha256(text),
    bytes: Buffer.byteLength(text, 'utf8'),
    text,
  };
}

/** 3.8.3 的 N+1 模式：所有有效原始稿 + 恰好一份整稿融合候选；不再做模块级嫁接。 */
export function usesNPlusOneRefine(round) {
  const tree = round?.task_tree;
  const treeFuses = Array.isArray(tree)
    ? tree.some((node) => node?.merge_policy === 'score-fuse')
    : tree?.merge_policy === 'score-fuse';
  const declaresJudge = round?.judge_machine_id !== null && round?.judge_machine_id !== undefined;
  return (
    round?.merge_policy === 'score-fuse' ||
    round?.merge_policy === 'single' ||
    round?.refine_mode === 'n+1' ||
    declaresJudge ||
    treeFuses
  );
}

/**
 * 初评之后的二次评分候选。
 *
 * 3.8.3（merge_policy=score-fuse / judge_machine_id 存在时）：
 * - 原始 N 个有效候选全部保留，id 与 proposal_id 一一对应；
 * - 唯一融合稿只生成一次，取冠军整稿（或调用方显式给的 fused_text），不拼接任何 section；
 * - 候选总数严格 N+1，排名仍由裁判在四维上独立完成。
 *
 * 旧 round（没有 score-fuse 标记）仍走 3.8.x 的最多 3 候选路径，避免历史 round 语义漂移。
 */
export function buildRefineCandidates({ round, max_candidates } = {}) {
  if (round?.mode !== MODE_PLAN_B) return { ok: false, code: 'JOINT_MODE_NOT_PLAN_B' };
  if (
    round.judge_machine_id !== null &&
    round.judge_machine_id !== undefined &&
    round.proposals.some((proposal) => proposal.machine_id === round.judge_machine_id)
  ) {
    return { ok: false, code: 'JOINT_JUDGE_IS_CANDIDATE', detail: { judge_machine_id: round.judge_machine_id } };
  }
  if (round.status !== ROUND_STATUS.TALLIED) return { ok: false, code: 'JOINT_TALLY_REQUIRED' };
  if (round.tally === null || round.final_plan === null)
    return { ok: false, code: 'JOINT_TALLY_REQUIRED' };
  if (round.tally.grouped === true && round.tally.winner_proposal_id === null)
    return {
      ok: false,
      code: 'JOINT_PLATFORM_CHOICE_REQUIRED',
      detail: { platform_groups: round.tally.platform_groups ?? [] },
    };
  const nPlusOne = usesNPlusOneRefine(round);
  if (nPlusOne) {
    const ranking = Array.isArray(round.tally?.ranking) ? round.tally.ranking : [];
    const proposals = new Map(round.proposals.map((proposal) => [proposal.proposal_id, proposal]));
    const excludedIds = new Set([
      ...(round.gate?.excluded_proposal_ids ?? []),
      ...(round.six_state_gate?.excluded_proposal_ids ?? []),
    ]);
    // A candidate that was recorded as failed/unverifiable/partial (or as a non-scored
    // consistent draft) is not part of N merely because it still sits in round.proposals.
    // Undefined state remains the legacy path; only declared non-scoring states are removed.
    for (const proposal of round.proposals) {
      const proposalState = text(proposal.state, 40);
      if (proposalState !== null && !SIX_STATE_SCORING.includes(proposalState)) {
        excludedIds.add(proposal.proposal_id);
      }
    }
    const orderedIds =
      ranking.length > 0
        ? ranking
            .map((entry) => entry.proposal_id)
            .filter((proposalId) => proposals.has(proposalId) && !excludedIds.has(proposalId))
        : round.proposals
            .map((proposal) => proposal.proposal_id)
            .filter((proposalId) => !excludedIds.has(proposalId));
    const candidates = [];
    const auditEntries = [];
    const dropped = [];
    const winner = proposals.get(round.tally.winner_proposal_id);
    if (winner === undefined) return { ok: false, code: 'JOINT_TALLY_WINNER_UNKNOWN' };
    const fusedText =
      typeof round.tally.fused_text === 'string' && round.tally.fused_text.trim() !== ''
        ? round.tally.fused_text
        : proposalText(winner);
    if (fusedText === null || fusedText.trim() === '')
      return { ok: false, code: 'JOINT_REFINE_FUSED_EMPTY' };
    const fusedSize = Buffer.byteLength(fusedText, 'utf8');
    if (fusedSize > REFINE_MAX_BYTES)
      return { ok: false, code: 'JOINT_REFINE_TOO_LARGE', detail: { fused_bytes: fusedSize } };
    const fused = refineCandidateFrom({
      kind: 'fused',
      source_proposal_id: winner.proposal_id,
      source_machine_id: winner.machine_id,
      text: fusedText,
    });
    // The full valid N is kept locally as hashes/ranking/elimination reasons. Only the first
    // three originals (by the initial tally ranking) plus the single fused draft cross P2P.
    let bytes = fusedSize;
    let localOriginalCount = 0;
    for (let index = 0; index < orderedIds.length; index += 1) {
      const proposalId = orderedIds[index];
      const proposal = proposals.get(proposalId);
      const candidateText = proposalText(proposal);
      if (candidateText === null) {
        dropped.push(proposalId);
        continue;
      }
      localOriginalCount += 1;
      const candidate = refineCandidateFrom({
        kind: 'original',
        source_proposal_id: proposal.proposal_id,
        source_machine_id: proposal.machine_id,
        text: candidateText,
      });
      const size = Buffer.byteLength(candidateText, 'utf8');
      let selected = false;
      let eliminationReason = null;
      if (candidates.filter((entry) => entry.kind === 'original').length >= REFINE_MAX_TRANSPORT_ORIGINALS) {
        eliminationReason = 'transport_top3_limit';
      } else if (bytes + size > REFINE_MAX_BYTES) {
        eliminationReason = 'transport_byte_limit';
      } else {
        selected = true;
        bytes += size;
        candidates.push({ ...candidate, platform: proposal.platform ?? null });
      }
      auditEntries.push({
        candidate_id: candidate.candidate_id,
        kind: 'original',
        source_proposal_id: proposal.proposal_id,
        source_machine_id: proposal.machine_id,
        platform: proposal.platform ?? null,
        sha256: candidate.sha256,
        bytes: size,
        rank: index + 1,
        selected_for_transport: selected,
        elimination_reason: eliminationReason,
      });
    }
    candidates.push({ ...fused, platform: winner.platform ?? null });
    auditEntries.push({
      candidate_id: fused.candidate_id,
      kind: 'fused',
      source_proposal_id: winner.proposal_id,
      source_machine_id: winner.machine_id,
      platform: winner.platform ?? null,
      sha256: fused.sha256,
      bytes: fusedSize,
      rank: localOriginalCount + 1,
      selected_for_transport: true,
      elimination_reason: null,
    });
    if (candidates.length < 2)
      return { ok: false, code: 'JOINT_REFINE_CANDIDATES_TOO_FEW', detail: { count: candidates.length } };
    const transportedOriginalCount = candidates.filter((candidate) => candidate.kind === 'original').length;
    const transportTruncated = localOriginalCount > transportedOriginalCount;
    return {
      ok: true,
      // Do not label a truncated transmission as N+1. The local evaluation still has N+1
      // candidates via `local_n_plus_one`, but the P2P-visible set is top3 + fused.
      n_plus_one: !transportTruncated,
      local_n_plus_one: true,
      candidates,
      // N is the scored original count, not the number that fitted into the 4-slot P2P frame.
      original_count: localOriginalCount,
      transported_original_count: transportedOriginalCount,
      local_original_count: localOriginalCount,
      transport_truncated: transportTruncated,
      fused_candidate_id: fused.candidate_id,
      dropped_proposal_ids: dropped,
      audit: {
        local_original_count: localOriginalCount,
        transported_original_count: transportedOriginalCount,
        max_transport_candidates: REFINE_MAX_TRANSPORT_CANDIDATES,
        truncated: transportTruncated,
        local_n_plus_one: true,
        entries: auditEntries,
      },
    };
  }

  const limit = Number.isInteger(max_candidates)
    ? max_candidates
    : Number.isInteger(round.collab?.max_candidates)
      ? round.collab.max_candidates
      : REFINE_MAX_CANDIDATES;
  if (limit < 2) return { ok: false, code: 'JOINT_REFINE_DISABLED' };
  const ranking = Array.isArray(round.tally?.ranking) ? round.tally.ranking : [];
  const proposals = new Map(round.proposals.map((proposal) => [proposal.proposal_id, proposal]));
  const candidates = [];
  const seen = new Set();
  let bytes = 0;
  const add = (kind, proposalId, text, machineId) => {
    if (typeof text !== 'string' || text.trim() === '') return;
    const size = Buffer.byteLength(text, 'utf8');
    if (size > REFINE_MAX_BYTES || bytes + size > REFINE_MAX_BYTES) return;
    const candidate = refineCandidateFrom({
      kind,
      source_proposal_id: proposalId,
      source_machine_id: machineId,
      text,
    });
    if (seen.has(candidate.sha256)) return;
    seen.add(candidate.sha256);
    bytes += size;
    candidates.push(candidate);
  };
  const winner = proposals.get(round.tally.winner_proposal_id);
  if (winner !== undefined) {
    const winnerText = proposalText(winner);
    if (winnerText !== null) add('winner_draft', winner.proposal_id, winnerText, winner.machine_id);
  }
  add('blended', round.tally.winner_proposal_id, round.final_plan.text, round.tally.winner_machine_id);
  const runnerUpId = ranking[1]?.proposal_id ?? null;
  if (runnerUpId !== null) {
    const runnerUp = proposals.get(runnerUpId);
    if (runnerUp !== undefined) {
      const runnerText = proposalText(runnerUp);
      if (runnerText !== null) add('runner_up', runnerUp.proposal_id, runnerText, runnerUp.machine_id);
    }
  }
  const thirdId = ranking[2]?.proposal_id ?? null;
  if (candidates.length < limit && thirdId !== null) {
    const third = proposals.get(thirdId);
    if (third !== undefined) {
      const thirdText = proposalText(third);
      if (thirdText !== null) add('third', third.proposal_id, thirdText, third.machine_id);
    }
  }
  if (candidates.length < 2)
    return {
      ok: false,
      code: 'JOINT_REFINE_CANDIDATES_TOO_FEW',
      detail: {
        count: candidates.length,
        ranking: ranking.length,
        final_bytes: Buffer.byteLength(round.final_plan?.text ?? '', 'utf8'),
        winner_bytes: winner === undefined ? null : Buffer.byteLength(proposalText(winner) ?? '', 'utf8'),
      },
    };
  return { ok: true, n_plus_one: false, candidates: candidates.slice(0, Math.max(2, Math.min(4, limit))) };
}

export function openRefinement({ round, candidates, audit = null, now = Date.now() }) {
  if (round?.status !== ROUND_STATUS.TALLIED) return { ok: false, code: 'JOINT_TALLY_REQUIRED' };
  if (Array.isArray(round.refine_candidates) && round.refine_candidates.length > 0) {
    if (usesNPlusOneRefine(round)) {
      if (round.refine_candidates.length > REFINE_MAX_TRANSPORT_CANDIDATES)
        return {
          ok: false,
          code: 'JOINT_REFINE_TOO_LARGE',
          detail: { count: round.refine_candidates.length, max: REFINE_MAX_TRANSPORT_CANDIDATES },
        };
      const fused = round.refine_candidates.filter((candidate) => candidate?.kind === 'fused');
      if (fused.length !== 1)
        return { ok: false, code: 'JOINT_REFINE_FUSED_COUNT_INVALID', detail: { fused: fused.length } };
    }
    if (
      round.judge_machine_id !== null &&
      round.judge_machine_id !== undefined &&
      round.refine_candidates.some((candidate) => candidate?.source_machine_id === round.judge_machine_id)
    ) {
      return { ok: false, code: 'JOINT_JUDGE_IS_CANDIDATE', detail: { judge_machine_id: round.judge_machine_id } };
    }
    return { ok: true, round, reused: true };
  }
  if (!Array.isArray(candidates) || candidates.length < 2)
    return { ok: false, code: 'JOINT_REFINE_CANDIDATES_TOO_FEW' };
  if (usesNPlusOneRefine(round)) {
    if (candidates.length > REFINE_MAX_TRANSPORT_CANDIDATES)
      return {
        ok: false,
        code: 'JOINT_REFINE_TOO_LARGE',
        detail: { count: candidates.length, max: REFINE_MAX_TRANSPORT_CANDIDATES },
      };
    const fused = candidates.filter((candidate) => candidate?.kind === 'fused');
    if (fused.length !== 1)
      return { ok: false, code: 'JOINT_REFINE_FUSED_COUNT_INVALID', detail: { fused: fused.length } };
    if (candidates.length - 1 < 1)
      return { ok: false, code: 'JOINT_REFINE_CANDIDATES_TOO_FEW' };
  }
  if (
    round.judge_machine_id !== null &&
    round.judge_machine_id !== undefined &&
    candidates.some((candidate) => candidate?.source_machine_id === round.judge_machine_id)
  ) {
    return { ok: false, code: 'JOINT_JUDGE_IS_CANDIDATE', detail: { judge_machine_id: round.judge_machine_id } };
  }
  return {
    ok: true,
    round: {
      ...round,
      refine_candidates: candidates.map((candidate) => ({
        candidate_id: candidate.candidate_id,
        kind: candidate.kind,
        merge_mode: candidate.merge_mode ?? (candidate.kind === 'blended' ? 'whole_text_blended' : 'whole_text_candidate'),
        source_proposal_id: candidate.source_proposal_id ?? null,
        source_machine_id: candidate.source_machine_id ?? null,
        platform: candidate.platform ?? null,
        sha256: candidate.sha256,
        bytes: candidate.bytes,
        text: candidate.text,
      })),
      refine_ballots: {},
      advisory_refine_ballots: round.advisory_refine_ballots ?? {},
      refine_audit: audit ?? round.refine_audit ?? null,
      refine_tally: null,
      refined_final_plan: null,
      refine_deadline_at: Math.floor(now) + SCORE_WINDOW_MS,
      events: [...round.events, { at: Math.floor(now), type: 'refine.open', candidates: candidates.length }].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
    reused: false,
  };
}

export function validateRefineScores({ round, machine_id, scores }) {
  if (round?.status !== ROUND_STATUS.TALLIED) return { ok: false, code: 'JOINT_TALLY_REQUIRED' };
  if (!Array.isArray(round.refine_candidates) || round.refine_candidates.length < 2)
    return { ok: false, code: 'JOINT_REFINE_NOT_OPEN' };
  if (
    round.judge_machine_id !== null &&
    round.judge_machine_id !== undefined &&
    round.refine_candidates.some((candidate) => candidate?.source_machine_id === round.judge_machine_id)
  ) {
    return { ok: false, code: 'JOINT_JUDGE_IS_CANDIDATE', detail: { judge_machine_id: round.judge_machine_id } };
  }
  if (!round.participants.some((machine) => machine.machine_id === machine_id))
    return { ok: false, code: 'JOINT_SCORER_NOT_PARTICIPANT' };
  if (scores === null || typeof scores !== 'object' || Array.isArray(scores))
    return { ok: false, code: 'JOINT_SCORES_INVALID' };
  const ids = new Set(round.refine_candidates.map((candidate) => candidate.candidate_id));
  const normalized = {};
  for (const candidateId of ids) {
    const value = scores[candidateId];
    let total;
    const dimensions = {};
    let rationale = null;
    if (typeof value === 'number') {
      total = value;
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const key of Object.keys(value)) {
        if (key !== 'total' && key !== 'dimensions' && key !== 'rationale')
          return { ok: false, code: 'JOINT_SCORE_FIELD_UNKNOWN', detail: { candidate_id: candidateId, field: key } };
      }
      total = value.total;
      if (value.dimensions !== undefined) {
        if (value.dimensions === null || typeof value.dimensions !== 'object' || Array.isArray(value.dimensions))
          return { ok: false, code: 'JOINT_SCORE_DIMENSIONS_INVALID', detail: { candidate_id: candidateId } };
        for (const dimension of REFINE_SCORE_DIMENSIONS) {
          if (value.dimensions[dimension] === undefined) continue;
          const score = value.dimensions[dimension];
          if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100)
            return {
              ok: false,
              code: 'JOINT_SCORE_DIMENSION_INVALID',
              detail: { candidate_id: candidateId, dimension },
            };
          dimensions[dimension] = Math.round(score * 100) / 100;
        }
        for (const key of Object.keys(value.dimensions)) {
          if (!REFINE_SCORE_DIMENSIONS.includes(key))
            return {
              ok: false,
              code: 'JOINT_SCORE_DIMENSION_UNKNOWN',
              detail: { candidate_id: candidateId, dimension: key },
            };
        }
      }
      if (value.rationale !== undefined && value.rationale !== null) {
        if (typeof value.rationale !== 'string' || value.rationale.length > 2000)
          return { ok: false, code: 'JOINT_SCORE_RATIONALE_INVALID', detail: { candidate_id: candidateId } };
        rationale = value.rationale;
      }
    } else {
      return { ok: false, code: 'JOINT_SCORE_INVALID', detail: { candidate_id: candidateId } };
    }
    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0 || total > 100)
      return { ok: false, code: 'JOINT_SCORE_INVALID', detail: { candidate_id: candidateId } };
    normalized[candidateId] = {
      total: Math.round(total * 100) / 100,
      dimensions,
      rationale,
    };
  }
  for (const key of Object.keys(scores)) if (!ids.has(key))
    return { ok: false, code: 'JOINT_SCORE_UNKNOWN_CANDIDATE', detail: { candidate_id: key } };
  return { ok: true, scores: normalized };
}

export function addRefineBallot({ round, machine_id, scores, now = Date.now(), advisory = null }) {
  const validated = validateRefineScores({ round, machine_id, scores });
  if (validated.ok !== true) return validated;
  const hasJudge = round.judge_machine_id !== null && round.judge_machine_id !== undefined;
  const isAdvisory = hasJudge
    ? machine_id !== round.judge_machine_id
    : advisory === true;
  const ballotKey = isAdvisory ? 'advisory_refine_ballots' : 'refine_ballots';
  const existing = (round[ballotKey] ?? {})[machine_id];
  if (existing !== undefined) {
    const same =
      Object.keys(validated.scores).every(
        (key) => JSON.stringify(existing.scores[key]) === JSON.stringify(validated.scores[key]),
      ) && Object.keys(existing.scores).length === Object.keys(validated.scores).length;
    if (same) return { ok: true, round, reused: true, ballot: existing, advisory: isAdvisory };
    return { ok: false, code: 'JOINT_BALLOT_DUPLICATE_CHANGED', detail: { machine_id } };
  }
  const ballot = {
    machine_id,
    scores: validated.scores,
    submitted_at: Math.floor(now),
    ...(isAdvisory ? { advisory: true } : { judge: round.judge_machine_id === machine_id }),
  };
  return {
    ok: true,
    round: {
      ...round,
      [ballotKey]: { ...(round[ballotKey] ?? {}), [machine_id]: ballot },
      events: [
        ...round.events,
        {
          at: ballot.submitted_at,
          type: isAdvisory ? 'refine.ballot.advisory' : 'refine.ballot.received',
          machine_id,
          candidates: Object.keys(validated.scores).length,
        },
      ].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, ballot.submitted_at),
    },
    reused: false,
    ballot,
    advisory: isAdvisory,
  };
}

export function tallyRefinement({ round, now = Date.now(), allow_partial = false }) {
  if (round?.status !== ROUND_STATUS.TALLIED) return { ok: false, code: 'JOINT_TALLY_REQUIRED' };
  if (!Array.isArray(round.refine_candidates) || round.refine_candidates.length < 2)
    return { ok: false, code: 'JOINT_REFINE_NOT_OPEN' };
  const judgeMachineId = round.judge_machine_id ?? null;
  if (
    judgeMachineId !== null &&
    round.refine_candidates.some((candidate) => candidate?.source_machine_id === judgeMachineId)
  ) {
    return { ok: false, code: 'JOINT_JUDGE_IS_CANDIDATE', detail: { judge_machine_id: judgeMachineId } };
  }
  const required = judgeMachineId === null
    ? round.participants.filter((machine) => !round.abandoned_machines.includes(machine.machine_id))
    : round.participants.filter((machine) => machine.machine_id === judgeMachineId);
  if (judgeMachineId !== null && required.length === 0)
    return { ok: false, code: 'JOINT_JUDGE_NOT_PARTICIPANT', detail: { judge_machine_id: judgeMachineId } };
  const ballots =
    judgeMachineId === null
      ? (round.refine_ballots ?? {})
      : round.refine_ballots?.[judgeMachineId] === undefined
        ? {}
        : { [judgeMachineId]: round.refine_ballots[judgeMachineId] };
  const missing = required.filter((machine) => ballots[machine.machine_id] === undefined);
  if (judgeMachineId !== null && missing.length > 0)
    return {
      ok: false,
      code: 'JOINT_JUDGE_SCORE_REQUIRED',
      detail: { judge_machine_id: judgeMachineId, advisory_ballots: Object.keys(round.advisory_refine_ballots ?? {}).length },
    };
  if (missing.length > 0 && allow_partial !== true)
    return {
      ok: false,
      code: 'JOINT_SCORE_INCOMPLETE',
      detail: { missing_machine_ids: missing.map((machine) => machine.machine_id), received: Object.keys(ballots).length },
    };
  if (judgeMachineId === null && missing.length > 0 && Object.keys(ballots).length < 2)
    return { ok: false, code: 'JOINT_SCORE_QUORUM', detail: { received: Object.keys(ballots).length } };
  if (round.gate?.grouped === true || round.six_state_gate?.grouped === true || round.tally?.grouped === true) {
    const platforms = new Set(round.refine_candidates.map((candidate) => candidate.platform ?? 'unknown'));
    if (platforms.size > 1)
      return {
        ok: false,
        code: 'JOINT_CROSS_PLATFORM_REFINE',
        detail: { platforms: [...platforms] },
      };
  }
  const ranking = round.refine_candidates
    .map((candidate, index) => {
      const values = [];
      const dimensionSums = {};
      for (const ballot of Object.values(ballots)) {
        const score = ballot.scores?.[candidate.candidate_id];
        const total = typeof score === 'number' ? score : score?.total;
        if (typeof total !== 'number') continue;
        values.push(total);
        for (const dimension of REFINE_SCORE_DIMENSIONS) {
          const dimensionScore = score?.dimensions?.[dimension];
          if (typeof dimensionScore === 'number')
            dimensionSums[dimension] = (dimensionSums[dimension] ?? 0) + dimensionScore;
        }
      }
      const sum = values.reduce((total, value) => total + value, 0);
      const average = values.length === 0 ? 0 : sum / values.length;
      const dimensions = {};
      for (const [dimension, dimensionSum] of Object.entries(dimensionSums))
        dimensions[dimension] = Math.round((dimensionSum / values.length) * 100) / 100;
      return {
        candidate_id: candidate.candidate_id,
        kind: candidate.kind,
        source_proposal_id: candidate.source_proposal_id ?? null,
        source_machine_id: candidate.source_machine_id,
        platform: candidate.platform ?? null,
        sha256: candidate.sha256,
        sum: Math.round(sum * 100) / 100,
        average: Math.round(average * 100) / 100,
        ballots: values.length,
        dimensions,
        order: index,
      };
    })
    .sort(
      (left, right) =>
        right.sum - left.sum ||
        right.average - left.average ||
        right.ballots - left.ballots ||
        left.order - right.order,
    );
  if (ranking.length === 0) return { ok: false, code: 'JOINT_REFINE_CANDIDATES_TOO_FEW' };
  const winner = ranking[0];
  const chosen = round.refine_candidates.find((candidate) => candidate.candidate_id === winner.candidate_id);
  const refined = {
    text: chosen.text,
    candidate_id: chosen.candidate_id,
    kind: chosen.kind,
    merge_mode: chosen.merge_mode ?? (chosen.kind === 'blended' ? 'whole_text_blended' : 'whole_text_candidate'),
    source_machine_id: chosen.source_machine_id,
    final_sha256: chosen.sha256,
  };
  const fusedCount = round.refine_candidates.filter((candidate) => candidate.kind === 'fused').length;
  const localOriginalCount =
    round.refine_audit?.local_original_count ??
    round.refine_candidates.filter((candidate) => candidate.kind === 'original').length;
  const transportTruncated = round.refine_audit?.truncated === true;
  const refineTally = {
    winner_candidate_id: chosen.candidate_id,
    winner_kind: chosen.kind,
    winner_machine_id: chosen.source_machine_id,
    ranking,
    ballots: Object.keys(ballots).length,
    required_ballots: required.length,
    partial: missing.length > 0,
    missing_machine_ids: missing.map((machine) => machine.machine_id),
    judge_machine_id: judgeMachineId,
    advisory_ballots: Object.keys(round.advisory_refine_ballots ?? {}).length,
    final_ballot_machine_ids: Object.keys(ballots),
    n_plus_one: fusedCount === 1 && transportTruncated !== true,
    local_n_plus_one: fusedCount === 1,
    transport_truncated: transportTruncated,
    local_original_count: localOriginalCount,
    tallied_at: Math.floor(now),
    final_sha256: chosen.sha256,
  };
  return {
    ok: true,
    round: {
      ...round,
      refine_tally: refineTally,
      refined_final_plan: refined,
      events: [...round.events, { at: refineTally.tallied_at, type: 'refine.tally', candidate_id: chosen.candidate_id, partial: refineTally.partial }].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
    refine_tally: refineTally,
    refined_final_plan: refined,
  };
}

export function applyReceivedRefineOpen({ round, from, candidates, now = Date.now() }) {
  if (round?.initiator?.machine_id !== from) return { ok: false, code: 'JOINT_REFINE_NOT_INITIATOR' };
  if (round.status !== ROUND_STATUS.TALLIED) return { ok: false, code: 'JOINT_TALLY_REQUIRED' };
  if (!Array.isArray(candidates) || candidates.length < 2 || candidates.length > REFINE_MAX_TRANSPORT_CANDIDATES)
    return {
      ok: false,
      code: 'JOINT_REFINE_CANDIDATES_INVALID',
      detail: { count: candidates?.length ?? null, max: REFINE_MAX_TRANSPORT_CANDIDATES },
    };
  if (usesNPlusOneRefine(round)) {
    const fused = candidates.filter((candidate) => candidate?.kind === 'fused');
    if (fused.length !== 1)
      return { ok: false, code: 'JOINT_REFINE_FUSED_COUNT_INVALID', detail: { fused: fused.length } };
  }
  if (
    round.judge_machine_id !== null &&
    round.judge_machine_id !== undefined &&
    candidates.some((candidate) => candidate?.source_machine_id === round.judge_machine_id)
  ) {
    return { ok: false, code: 'JOINT_JUDGE_IS_CANDIDATE', detail: { judge_machine_id: round.judge_machine_id } };
  }
  const normalized = [];
  for (const candidate of candidates) {
    if (candidate === null || typeof candidate !== 'object' || typeof candidate.text !== 'string')
      return { ok: false, code: 'JOINT_REFINE_CANDIDATES_INVALID' };
    if (sha256(candidate.text) !== candidate.sha256)
      return { ok: false, code: 'JOINT_REFINE_HASH_MISMATCH' };
    normalized.push({
      candidate_id: candidate.candidate_id,
      kind: candidate.kind,
      merge_mode: candidate.merge_mode ?? (candidate.kind === 'blended' ? 'whole_text_blended' : 'whole_text_candidate'),
      source_proposal_id: candidate.source_proposal_id ?? null,
      source_machine_id: candidate.source_machine_id ?? null,
      platform: candidate.platform ?? null,
      sha256: candidate.sha256,
      bytes: Buffer.byteLength(candidate.text, 'utf8'),
      text: candidate.text,
    });
  }
  const transportedOriginalCount = normalized.filter((candidate) => candidate.kind === 'original').length;
  return {
    ok: true,
    round: {
      ...round,
      refine_candidates: normalized,
      refine_transport: {
        candidate_count: normalized.length,
        original_count: transportedOriginalCount,
        max_candidates: REFINE_MAX_TRANSPORT_CANDIDATES,
        local_audit_available: false,
      },
      refine_ballots: round.refine_ballots ?? {},
      advisory_refine_ballots: round.advisory_refine_ballots ?? {},
      refine_deadline_at: Math.floor(now) + SCORE_WINDOW_MS,
      events: [...round.events, { at: Math.floor(now), type: 'refine.open.received', candidates: normalized.length }].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
  };
}

export function applyReceivedRefineTally({ round, from, refine_tally, refined_final_plan, now = Date.now() }) {
  if (round?.initiator?.machine_id !== from) return { ok: false, code: 'JOINT_REFINE_NOT_INITIATOR' };
  if (round.status !== ROUND_STATUS.TALLIED) return { ok: false, code: 'JOINT_TALLY_REQUIRED' };
  if (refine_tally === null || typeof refine_tally !== 'object')
    return { ok: false, code: 'JOINT_REFINE_TALLY_INVALID' };
  if (refined_final_plan === null || typeof refined_final_plan !== 'object' || typeof refined_final_plan.text !== 'string')
    return { ok: false, code: 'JOINT_REFINE_TALLY_INVALID' };
  if (sha256(refined_final_plan.text) !== refined_final_plan.final_sha256)
    return { ok: false, code: 'JOINT_REFINE_HASH_MISMATCH' };
  if (!round.refine_candidates.some((candidate) => candidate.candidate_id === refine_tally.winner_candidate_id))
    return { ok: false, code: 'JOINT_REFINE_WINNER_UNKNOWN' };
  if (
    !round.refine_candidates.some(
      (candidate) =>
        candidate.candidate_id === refine_tally.winner_candidate_id &&
        candidate.sha256 === refined_final_plan.final_sha256,
    )
  )
    return { ok: false, code: 'JOINT_REFINE_WINNER_MISMATCH' };
  if (round.refine_tally?.winner_candidate_id === refine_tally.winner_candidate_id &&
      round.refined_final_plan?.text === refined_final_plan.text)
    return { ok: true, round, reused: true };
  return {
    ok: true,
    round: {
      ...round,
      refine_tally,
      refined_final_plan,
      events: [...round.events, { at: Math.floor(now), type: 'refine.tally.received', candidate_id: refine_tally.winner_candidate_id }].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
  };
}

/**
 * v3.9.8: adopt the control summary of a relay `tally` frame.
 *
 * A relay frame cannot carry the final plan text, so the tally and the plan arrive in two frames:
 * `tally` here, `close` later. This function therefore adopts only what the frame actually proves
 * -- the initiator's tally identity, winner and ranking -- and refuses anything that disagrees with
 * the local pool. The final plan is NOT invented from a winner; it is accepted only in
 * `applyRelayClose`, after its canonical hash and the control projection have both been verified.
 */
export function applyReceivedTallySummary({ round, from, tally, now = Date.now() }) {
  if (round?.initiator?.machine_id !== from) return { ok: false, code: 'JOINT_TALLY_NOT_INITIATOR' };
  if (round.status !== ROUND_STATUS.SCORING && round.status !== ROUND_STATUS.TALLIED) {
    return { ok: false, code: 'JOINT_SCORING_CLOSED', detail: { status: round.status } };
  }
  if (tally === null || typeof tally !== 'object' || Array.isArray(tally)) {
    return { ok: false, code: 'JOINT_TALLY_FINAL_INVALID' };
  }
  const tallyId = text(tally.tally_id, 80);
  if (tallyId === null) return { ok: false, code: 'JOINT_TALLY_FINAL_INVALID' };
  const winner = tally.winner_proposal_id ?? null;
  if (winner !== null && !round.proposals.some((proposal) => proposal.proposal_id === winner)) {
    return { ok: false, code: 'JOINT_TALLY_WINNER_UNKNOWN', detail: { winner_proposal_id: winner } };
  }
  const ranking = Array.isArray(tally.ranking) ? tally.ranking : [];
  if (ranking.length > 64) return { ok: false, code: 'JOINT_TALLY_FINAL_INVALID' };
  for (const entry of ranking) {
    const id = entry?.proposal_id;
    if (typeof id !== 'string' || !round.proposals.some((proposal) => proposal.proposal_id === id)) {
      return { ok: false, code: 'JOINT_TALLY_WINNER_UNKNOWN', detail: { proposal_id: id ?? null } };
    }
  }
  const participants = Array.isArray(round.participants) ? round.participants.length : 0;
  const ballotCount = Number(tally.ballot_count ?? 0);
  if (!Number.isSafeInteger(ballotCount) || ballotCount < 0 || ballotCount > participants) {
    return { ok: false, code: 'JOINT_TALLY_FINAL_INVALID', detail: { ballot_count: tally.ballot_count ?? null } };
  }
  const minVotes = Number.isSafeInteger(round.quorum?.min_votes) ? round.quorum.min_votes : participants;
  const quorumMet = ballotCount >= minVotes;
  if ((tally.quorum_met === true) !== quorumMet) {
    return {
      ok: false,
      code: 'JOINT_TALLY_QUORUM_MISMATCH',
      detail: { quorum_met: tally.quorum_met === true, ballot_count: ballotCount, min_votes: minVotes },
    };
  }
  // The tally is published over the control state without a released plan, so that is the only
  // projection both machines can compute at this stage.
  const expectedState = stateSha256For(round, { status: ROUND_STATUS.TALLIED, finalPlanSha256: null });
  if (typeof tally.state_sha256 === 'string' && tally.state_sha256 !== expectedState) {
    return {
      ok: false,
      code: 'JOINT_RELAY_STATE_MISMATCH',
      detail: { stage: 'tally', expected: expectedState, got: tally.state_sha256 },
    };
  }
  if (round.status === ROUND_STATUS.TALLIED && round.relay_tally?.tally_id === tallyId) {
    return { ok: true, round, reused: true };
  }
  return {
    ok: true,
    round: {
      ...round,
      status: ROUND_STATUS.TALLIED,
      relay_tally: {
        tally_id: tallyId,
        winner_proposal_id: winner,
        ranking: ranking.map((entry) => ({ proposal_id: entry.proposal_id, total: Number(entry.total ?? 0) })),
        ballot_count: ballotCount,
        quorum_met: quorumMet,
        tally_sha256: typeof tally.tally_sha256 === 'string' ? tally.tally_sha256 : null,
        state_sha256: typeof tally.state_sha256 === 'string' ? tally.state_sha256 : null,
        received_at: Math.floor(now),
      },
      events: [...round.events, { at: Math.floor(now), type: 'tally.summary.received', tally_id: tallyId, winner_proposal_id: winner }].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
  };
}

/** v3.9.8: same split as `applyReceivedTallySummary`, for the refine tally. */
export function applyReceivedRefineTallySummary({ round, from, refine_tally, now = Date.now() }) {
  if (round?.initiator?.machine_id !== from) return { ok: false, code: 'JOINT_REFINE_NOT_INITIATOR' };
  if (round.status !== ROUND_STATUS.TALLIED) return { ok: false, code: 'JOINT_TALLY_REQUIRED' };
  if (refine_tally === null || typeof refine_tally !== 'object' || Array.isArray(refine_tally)) {
    return { ok: false, code: 'JOINT_REFINE_TALLY_INVALID' };
  }
  const tallyId = text(refine_tally.tally_id, 80);
  if (tallyId === null) return { ok: false, code: 'JOINT_REFINE_TALLY_INVALID' };
  const winner = refine_tally.winner_candidate_id ?? null;
  const candidates = Array.isArray(round.refine_candidates) ? round.refine_candidates : [];
  if (winner !== null && !candidates.some((candidate) => candidate.candidate_id === winner)) {
    return { ok: false, code: 'JOINT_REFINE_WINNER_UNKNOWN', detail: { candidate_id: winner } };
  }
  const ranking = Array.isArray(refine_tally.ranking) ? refine_tally.ranking : [];
  for (const entry of ranking) {
    const id = entry?.candidate_id;
    if (typeof id !== 'string' || !candidates.some((candidate) => candidate.candidate_id === id)) {
      return { ok: false, code: 'JOINT_REFINE_WINNER_UNKNOWN', detail: { candidate_id: id ?? null } };
    }
  }
  const participants = Array.isArray(round.participants) ? round.participants.length : 0;
  const ballotCount = Number(refine_tally.ballot_count ?? 0);
  if (!Number.isSafeInteger(ballotCount) || ballotCount < 0 || ballotCount > participants) {
    return { ok: false, code: 'JOINT_REFINE_TALLY_INVALID', detail: { ballot_count: refine_tally.ballot_count ?? null } };
  }
  const expectedState = stateSha256For(round, { status: ROUND_STATUS.TALLIED, finalPlanSha256: null });
  if (typeof refine_tally.state_sha256 === 'string' && refine_tally.state_sha256 !== expectedState) {
    return {
      ok: false,
      code: 'JOINT_RELAY_STATE_MISMATCH',
      detail: { stage: 'refine_tally', expected: expectedState, got: refine_tally.state_sha256 },
    };
  }
  if (round.relay_refine_tally?.tally_id === tallyId) return { ok: true, round, reused: true };
  return {
    ok: true,
    round: {
      ...round,
      relay_refine_tally: {
        tally_id: tallyId,
        winner_candidate_id: winner,
        ballot_count: ballotCount,
        quorum_met: refine_tally.quorum_met === true,
        tally_sha256: typeof refine_tally.tally_sha256 === 'string' ? refine_tally.tally_sha256 : null,
        state_sha256: typeof refine_tally.state_sha256 === 'string' ? refine_tally.state_sha256 : null,
        received_at: Math.floor(now),
      },
      events: [...round.events, { at: Math.floor(now), type: 'refine.tally.summary.received', tally_id: tallyId, candidate_id: winner }].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
  };
}

/** v3.9.8: a relay `abort` frame is an initiator-only terminal claim. */
export function applyReceivedAbort({ round, from, reason_code, error_code = null, now = Date.now() }) {
  if (round?.initiator?.machine_id !== from) return { ok: false, code: 'JOINT_ABORT_NOT_INITIATOR' };
  if ([ROUND_STATUS.CLOSED, ROUND_STATUS.RELEASE_READY, ROUND_STATUS.CANCELLED].includes(round.status)) {
    return { ok: true, round, reused: true };
  }
  const reason = text(reason_code, 64);
  if (reason === null) return { ok: false, code: 'JOINT_ABORT_REASON_INVALID' };
  if (error_code !== null && (typeof error_code !== 'string' || !/^JOINT_[A-Z0-9_]{1,64}$/.test(error_code))) {
    return { ok: false, code: 'JOINT_ABORT_REASON_INVALID' };
  }
  return {
    ok: true,
    round: {
      ...round,
      status: ROUND_STATUS.CANCELLED,
      relay_abort: { reason_code: reason, error_code, at: Math.floor(now) },
      events: [...round.events, { at: Math.floor(now), type: 'round.aborted.received', reason_code: reason }].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
  };
}

/**
 * v3.9.8: consume a relay `close` frame.
 *
 * The relay never carries the final-plan text in the frame, so the caller fetches the payload from
 * the content plane first. Acceptance is then a two-hash gate:
 *
 * 1. `final_plan_sha256` must equal the canonical hash of that payload -- a plan that is not the
 *    one the initiator closed over is refused (`JOINT_RELAY_PLAN_HASH_MISMATCH`).
 * 2. `state_sha256` must equal the local control projection with the declared status and that plan
 *    hash -- a receiver whose pool or ballots disagree with the closing state refuses the close
 *    (`JOINT_RELAY_STATE_MISMATCH`) instead of adopting a plan it cannot reproduce.
 */
export function applyRelayClose({
  round,
  from,
  status,
  winner_proposal_id = null,
  final_plan = null,
  final_plan_sha256,
  state_sha256,
  now = Date.now(),
}) {
  if (round?.initiator?.machine_id !== from) return { ok: false, code: 'JOINT_CLOSE_NOT_INITIATOR' };
  const declared = String(status ?? '');
  if (declared !== ROUND_STATUS.CLOSED && declared !== ROUND_STATUS.RELEASE_READY) {
    return { ok: false, code: 'JOINT_CLOSE_STATUS_INVALID', detail: { status: declared } };
  }
  if (final_plan !== null) {
    if (typeof final_plan !== 'object' || typeof final_plan.text !== 'string' || final_plan.text.trim() === '') {
      return { ok: false, code: 'JOINT_TALLY_FINAL_INVALID' };
    }
  }
  const planSha = canonicalFinalPlanSha256(final_plan);
  if (typeof final_plan_sha256 !== 'string' || final_plan_sha256 !== planSha) {
    return {
      ok: false,
      code: 'JOINT_RELAY_PLAN_HASH_MISMATCH',
      detail: { expected: planSha, got: final_plan_sha256 ?? null },
    };
  }
  if (winner_proposal_id !== null) {
    if (typeof winner_proposal_id !== 'string' || !round.proposals.some((proposal) => proposal.proposal_id === winner_proposal_id)) {
      return { ok: false, code: 'JOINT_TALLY_WINNER_UNKNOWN', detail: { winner_proposal_id } };
    }
    if (round.relay_tally?.winner_proposal_id !== undefined
      && round.relay_tally.winner_proposal_id !== null
      && round.relay_tally.winner_proposal_id !== winner_proposal_id) {
      return {
        ok: false,
        code: 'JOINT_TALLY_WINNER_MISMATCH',
        detail: { tally_winner: round.relay_tally.winner_proposal_id, close_winner: winner_proposal_id },
      };
    }
  }
  const expectedState = stateSha256For(round, { status: declared, finalPlanSha256: planSha });
  if (typeof state_sha256 !== 'string' || state_sha256 !== expectedState) {
    return {
      ok: false,
      code: 'JOINT_RELAY_STATE_MISMATCH',
      detail: { stage: 'close', expected: expectedState, got: state_sha256 ?? null },
    };
  }
  if (round.status === declared && round.final_plan_sha256 === planSha) {
    return { ok: true, round, reused: true };
  }
  return {
    ok: true,
    round: {
      ...round,
      status: declared,
      final_plan,
      final_plan_sha256: planSha,
      winner_proposal_id,
      closed_at: round.closed_at ?? Math.floor(now),
      events: [...round.events, { at: Math.floor(now), type: 'round.closed.received', state_sha256 }].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
  };
}

export function assembleFinalPlan({ winner, supplements, ranking, partial = false }) {
  const sections = winner.sections.map((section) => ({
    source: 'winner',
    source_proposal_id: winner.proposal_id,
    source_machine_id: winner.machine_id,
    title: section.title,
    content: section.content,
  }));
  for (const supplement of supplements) {
    sections.push({
      source: 'supplement',
      source_proposal_id: supplement.proposal_id,
      source_machine_id: supplement.machine_id,
      source_rank: supplement.rank,
      title: `${supplement.title}（补充：${supplement.machine_id} · 第${supplement.rank}名）`,
      content: supplement.content,
    });
  }
  const lines = [
    `# 联合舰队最终方案${partial ? '（部分评分）' : ''}`,
    '',
    `冠军：${winner.machine_id} · ${winner.proposal_id}`,
    `评分机器数：${ranking[0]?.ballots ?? 0}`,
    '',
  ];
  for (const section of sections) {
    lines.push(`## ${section.title}`, '', section.content, '');
  }
  return { text: lines.join('\n').trim(), sections };
}

function reportStatus(value) {
  return ['running', 'done', 'blocked', 'failed', 'progress'].includes(value) ? value : null;
}

export function addReport({
  round,
  machine_id,
  step_id,
  status,
  percent = null,
  summary = null,
  now = Date.now(),
}) {
  if (!round.participants.some((machine) => machine.machine_id === machine_id))
    return { ok: false, code: 'JOINT_REPORT_MACHINE_NOT_PARTICIPANT' };
  // Once the leader has abandoned a machine, a late "done" from that same machine cannot
  // resurrect the lease or overwrite the reassignment decision.
  if (round.abandoned_machines.includes(machine_id))
    return { ok: false, code: 'JOINT_MACHINE_ABANDONED', detail: { machine_id } };
  const normalizedStatus = reportStatus(status);
  if (normalizedStatus === null) return { ok: false, code: 'JOINT_REPORT_STATUS_INVALID' };
  const normalizedSummary = summary === null ? null : text(summary, 4000);
  if (summary !== null && normalizedSummary === null)
    return { ok: false, code: 'JOINT_REPORT_SUMMARY_INVALID' };
  const step =
    step_id === null || step_id === undefined
      ? null
      : (round.plan_steps.find((entry) => entry.step_id === step_id) ?? null);
  if (step_id !== null && step_id !== undefined && step === null)
    return { ok: false, code: 'JOINT_REPORT_STEP_UNKNOWN', detail: { step_id } };
  if (step !== null && step.machine_id !== machine_id)
    return { ok: false, code: 'JOINT_REPORT_STEP_NOT_YOURS', detail: { step_id } };
  const normalizedPercent =
    percent === null || percent === undefined
      ? null
      : typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100
        ? Math.round(percent)
        : NaN;
  if (Number.isNaN(normalizedPercent)) return { ok: false, code: 'JOINT_REPORT_PERCENT_INVALID' };
  const report = {
    at: Math.max(0, Math.floor(now)),
    machine_id,
    step_id: step_id ?? null,
    status: normalizedStatus,
    percent: normalizedPercent,
    summary: normalizedSummary,
  };
  return {
    ok: true,
    round: {
      ...round,
      reports: [...round.reports, report].slice(-REPORT_MAX),
      events: [
        ...round.events,
        {
          at: report.at,
          type: 'progress.report',
          machine_id,
          step_id: report.step_id,
          status: report.status,
        },
      ].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, report.at),
    },
    report,
  };
}

/** 最近一次每台机器的进度时间；缺失时用 round 开始时间。 */
export function progressSnapshot(round, now = Date.now()) {
  const lastByMachine = {};
  const lastByStep = {};
  for (const report of round.reports) {
    if (report.step_id !== null) lastByStep[report.step_id] = report;
    lastByMachine[report.machine_id] = report;
  }
  const machines = round.participants.map((machine) => {
    const last = lastByMachine[machine.machine_id] ?? null;
    const at = last?.at ?? round.opened_at;
    return {
      machine_id: machine.machine_id,
      name: machine.name,
      last_at: at,
      last_status: last?.status ?? 'none',
      overdue: Math.floor(now) - at > PROGRESS_INTERVAL_MS,
      abandoned: round.abandoned_machines.includes(machine.machine_id),
    };
  });
  const steps = round.plan_steps.map((step) => {
    const last = lastByStep[step.step_id] ?? null;
    return {
      step_id: step.step_id,
      machine_id: step.machine_id,
      status: last?.status ?? 'pending',
      percent: last?.percent ?? null,
      last_at: last?.at ?? null,
    };
  });
  return { machines, steps, lastByMachine, lastByStep };
}

function stepDone(round, stepId) {
  for (let index = round.reports.length - 1; index >= 0; index -= 1) {
    const report = round.reports[index];
    if (report.step_id === stepId) return report.status === 'done';
  }
  // PlanA may dispatch each step separately. The remote machine has no local round to report
  // against, and the initiator cannot report on its behalf, so the relay task result is the
  // evidence that the step actually ran. Keep it second: a local report, when present, remains
  // the stronger evidence and still decides the last word.
  const step = (round.plan_steps ?? []).find((entry) => entry.step_id === stepId) ?? null;
  if (step === null || typeof step.task_id !== 'string' || step.task_id === '') return false;
  const executions = Array.isArray(round.executions) ? round.executions : [];
  for (const execution of executions) {
    if (execution?.task_id !== step.task_id) continue;
    const result = (execution.results ?? []).find((entry) => entry?.machine_id === step.machine_id) ?? null;
    if (result === null) continue;
    if (typeof result.refusal_reason === 'string' && result.refusal_reason !== '') continue;
    if (result.exit_code === 0) return true;
    if (
      result.exit_code === null &&
      ['ok', 'success', 'done', 'completed'].includes(String(result.status ?? '').toLowerCase())
    )
      return true;
  }
  return false;
}

/**
 * 计算弃权候选：某台机器的未完成步骤仍在，其他机器负责的步骤都已 done，
 * 且距离其他机器全部完成已经超过 1 小时。只返回建议，不自动改派。
 */
export function abandonmentCandidates(round, now = Date.now()) {
  if (round.status !== ROUND_STATUS.RUNNING && round.status !== ROUND_STATUS.REASSIGNMENT_REQUIRED) return [];
  const pendingByMachine = new Map();
  const doneAtByStep = new Map();
  for (const step of round.plan_steps) {
    const reports = round.reports.filter((report) => report.step_id === step.step_id);
    const doneReport = reports.length === 0 ? null : reports[reports.length - 1];
    if (doneReport?.status === 'done') doneAtByStep.set(step.step_id, doneReport.at);
    else {
      if (!pendingByMachine.has(step.machine_id)) pendingByMachine.set(step.machine_id, []);
      pendingByMachine.get(step.machine_id).push(step);
    }
  }
  if (pendingByMachine.size === 0) return [];
  // The 1-hour clock starts when the *other* machines finish, not when the lagging machine
  // happens to report one of its own steps. Including a laggard's partial progress here would
  // let it postpone its own abandonment indefinitely.
  const allDoneAt = round.plan_steps
    .filter((step) => !pendingByMachine.has(step.machine_id))
    .map((step) => doneAtByStep.get(step.step_id))
    .filter((at) => typeof at === 'number');
  if (allDoneAt.length === 0) return [];
  const latestDoneAt = Math.max(...allDoneAt);
  if (Math.floor(now) - latestDoneAt < ABANDON_AFTER_MS) return [];
  return [...pendingByMachine.entries()].map(([machineId, steps]) => ({
    machine_id: machineId,
    pending_steps: steps.map((step) => step.step_id),
    since_last_other_done_ms: Math.floor(now) - latestDoneAt,
    recommended_at: Math.floor(now),
  }));
}

 /** 生成重派建议；requires_operator_approval 永远为 true，模型不能自行派发。 */
 export function buildReassignment({ round, candidate, now = Date.now() }) {
  if (round?.status !== ROUND_STATUS.RUNNING && round?.status !== ROUND_STATUS.REASSIGNMENT_REQUIRED) {
    return { ok: false, code: 'JOINT_ROUND_NOT_RUNNING' };
  }
  const otherMachines = round.participants.filter(
    (machine) =>
      machine.machine_id !== candidate.machine_id && !round.abandoned_machines.includes(machine.machine_id),
  );
  if (otherMachines.length === 0) return { ok: false, code: 'JOINT_NO_REASSIGNMENT_TARGET' };
  const steps = candidate.pending_steps.map((stepId) => round.plan_steps.find((entry) => entry.step_id === stepId));
  // 3.8.2: only a proven read-only step may be re-dispatched automatically. `unknown` and
  // `mutating` both go to the operator queue, because a repeated write is not recoverable by a
  // retry policy.
  const autoSteps = steps.filter((step) => step?.side_effect === 'read_only');
  const manualSteps = steps.filter((step) => step?.side_effect !== 'read_only');
  const reassigned = autoSteps.map((step, index) => ({
    original_step_id: step.step_id,
    machine_id: otherMachines[index % otherMachines.length].machine_id,
    command_hash: step.command_hash ?? null,
    side_effect: step.side_effect ?? 'unknown',
  }));
  return {
    ok: true,
    reassignment: {
      abandoned_machine_id: candidate.machine_id,
      pending_steps: candidate.pending_steps,
      reassigned_steps: reassigned,
      manual_queue_steps: manualSteps.map((step) => ({
        step_id: step.step_id,
        side_effect: step.side_effect ?? 'unknown',
        reason: step.side_effect === 'mutating' ? 'non_idempotent_write' : 'side_effect_unknown',
        command_hash: step.command_hash ?? null,
      })),
      auto_redispatch_count: autoSteps.length,
      manual_queue_count: manualSteps.length,
      requires_operator_approval: true,
      reason: 'ABANDONED_AFTER_1H',
      created_at: Math.floor(now),
    },
  };
 }

/**
 * 状态推进（由服务层定时器或 tick 工具调用）。只做三件低速、确定的事：
 * 1. 到点关方案窗；
 * 2. 记录 30 分钟未汇报；
 * 3. 计算 1 小时弃权候选并生成重派建议（不执行）。
 * 评分汇总不自动触发：需要每台机器的评分到齐，由 tally 明确执行。
 */
export function tickRound({ round, now = Date.now() }) {
  let current = round;
  const events = [];
  if (
    current.mode === MODE_PLAN_B &&
    current.status === ROUND_STATUS.COLLECTING &&
    Math.floor(now) >= current.proposal_deadline_at
  ) {
    const closed = closeProposalWindow({ round: current, now });
    if (closed.ok === true) {
      current = closed.round;
      events.push({ type: 'proposal.window_closed', at: Math.floor(now) });
    }
  }
  if (current.status === ROUND_STATUS.RUNNING || current.status === ROUND_STATUS.REASSIGNMENT_REQUIRED) {
    const snapshot = progressSnapshot(current, now);
    for (const machine of snapshot.machines) {
      if (
        machine.overdue &&
        !current.events.some(
          (event) =>
            event.type === 'progress.overdue' &&
            event.machine_id === machine.machine_id &&
            Math.floor(now) - event.at < PROGRESS_INTERVAL_MS,
        )
      ) {
        events.push({
          type: 'progress.overdue',
          at: Math.floor(now),
          machine_id: machine.machine_id,
          last_at: machine.last_at,
          // Proves the overdue decision came from the 30-minute report clock, not from liveness:
          // a fresh heartbeat beside an old report is still overdue.
          last_heartbeat_at: current.heartbeats?.[machine.machine_id]?.at ?? null,
          decision_basis: 'report',
        });
      }
    }
    const candidates = abandonmentCandidates(current, now);
    for (const candidate of candidates) {
      if (current.abandoned_machines.includes(candidate.machine_id)) continue;
      const built = buildReassignment({ round: current, candidate, now });
      if (built.ok !== true) continue;
      current = {
        ...current,
        status: ROUND_STATUS.REASSIGNMENT_REQUIRED,
        abandoned_machines: [...current.abandoned_machines, candidate.machine_id],
        reassignment: built.reassignment,
        manual_queue: [
          ...(current.manual_queue ?? []),
          ...(built.reassignment.manual_queue_steps ?? []).map((step) => ({
            ...step,
            abandoned_machine_id: candidate.machine_id,
            queued_at: Math.floor(now),
          })),
        ],
        events: [
          ...current.events,
          {
            at: Math.floor(now),
            type: 'machine.abandoned',
            machine_id: candidate.machine_id,
            pending_steps: candidate.pending_steps,
          },
        ].slice(-500),
        updated_at: Math.max(current.updated_at ?? 0, Math.floor(now)),
      };
      events.push({
        type: 'machine.abandoned',
        at: Math.floor(now),
        machine_id: candidate.machine_id,
        reassignment: built.reassignment,
      });
    }
  }
  if (current.plan_steps.length > 0) {
    const allDone = current.plan_steps.every((step) => stepDone(current, step.step_id));
    if (allDone && [ROUND_STATUS.RUNNING, ROUND_STATUS.REASSIGNMENT_REQUIRED].includes(current.status)) {
      current = {
        ...current,
        status: ROUND_STATUS.VERIFYING,
        updated_at: Math.max(current.updated_at ?? 0, Math.floor(now)),
      };
      events.push({ type: 'round.verifying', at: Math.floor(now) });
    }
  }
  for (const event of events) {
    if (
      current.events.some(
        (entry) =>
          entry.type === event.type && entry.at === event.at && entry.machine_id === event.machine_id,
      )
    )
      continue;
    current = { ...current, events: [...current.events, event].slice(-500) };
  }
  return { ok: true, round: current, events };
}

export function markRunning({ round, now = Date.now(), dispatch_evidence = null }) {
  if (round?.status !== ROUND_STATUS.PLANNED)
    return { ok: false, code: 'JOINT_ROUND_NOT_PLANNED', detail: { status: round?.status } };
  if (round.plan_sha256 === null) return { ok: false, code: 'JOINT_PLAN_MISSING' };
  return {
    ok: true,
    round: {
      ...round,
      status: ROUND_STATUS.RUNNING,
      dispatched_at: Math.floor(now),
      dispatch_evidence: dispatch_evidence ?? null,
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
  };
}

/**
 * 闭环检查。发布永远不在这里执行：release_ready 只是“可以交给人类按发布流程操作”，
 * 不会 npm publish、不会 git tag、不会触发市场索引。
 */
export function recordCloseout({
  round,
  checks,
  retrospective = null,
  rules = [],
  errors = [],
  now = Date.now(),
}) {
  if (round === null || typeof round !== 'object') return { ok: false, code: 'JOINT_ROUND_INVALID' };
  if (checks === null || typeof checks !== 'object' || Array.isArray(checks))
    return { ok: false, code: 'JOINT_CLOSEOUT_CHECKS_INVALID' };
  const normalized = {};
  for (const key of CLOSEOUT_CHECKS) normalized[key] = checks[key] === true;
  normalized.release = checks.release === true;
  const missing = CLOSEOUT_CHECKS.filter((key) => normalized[key] !== true);
  if (missing.length > 0) {
    return { ok: false, code: 'JOINT_CLOSEOUT_INCOMPLETE', detail: { missing } };
  }
  const normalizedRetro = retrospective === null ? null : text(retrospective, 8000);
  if (retrospective !== null && normalizedRetro === null)
    return { ok: false, code: 'JOINT_RETROSPECTIVE_INVALID' };
  const closeout = {
    checks: normalized,
    retrospective: normalizedRetro,
    rules: Array.isArray(rules)
      ? rules
          .map((entry) => text(entry, 2000))
          .filter((entry) => entry !== null)
          .slice(0, 32)
      : [],
    errors: Array.isArray(errors)
      ? errors
          .map((entry) => text(entry, 2000))
          .filter((entry) => entry !== null)
          .slice(0, 32)
      : [],
    recorded_at: Math.floor(now),
    release_executed: false,
  };
  const status = normalized.release === true ? ROUND_STATUS.RELEASE_READY : ROUND_STATUS.CLOSED;
  return {
    ok: true,
    round: {
      ...round,
      status,
      closeout,
      events: [
        ...round.events,
        { at: closeout.recorded_at, type: 'closeout.recorded', release_ready: normalized.release === true },
      ].slice(-500),
      updated_at: Math.max(round.updated_at ?? 0, closeout.recorded_at),
    },
    closeout,
  };
}

/** 记忆/复盘文本中是否含私钥、常见 token 或密钥赋值。 */
export function hasMemorySecret(value) {
  if (typeof value !== 'string') return false;
  return (
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value) ||
    /(?:^|\s)(?:sk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{16,}/.test(value) ||
    /\b(?:operator[_-]?token|device[_-]?token|fleet[_-]?key|api[_-]?key|access[_-]?token|password|secret)\b\s*[:=]\s*\S{8,}/i.test(
      value,
    )
  );
}

/** 记忆条目：individual 或 fleet；只保存文本，不保存凭据。 */
export function addMemory({ round, scope, text: body, now = Date.now() }) {
  if (!['individual', 'fleet'].includes(scope)) return { ok: false, code: 'JOINT_MEMORY_SCOPE_INVALID' };
  const normalized = text(body, 8000);
  if (normalized === null) return { ok: false, code: 'JOINT_MEMORY_TEXT_INVALID' };
  // The memory file is plaintext and long-lived; a pasted credential is not recoverable
  // once written. Refuse the entry instead of storing a redacted half-truth.
  if (hasMemorySecret(normalized)) {
    return { ok: false, code: 'JOINT_MEMORY_SECRET_REJECTED' };
  }
  const entry = {
    scope,
    text: normalized,
    at: Math.floor(now),
    round_id: round?.round_id ?? null,
    sync: scope === 'fleet' ? 'pending' : 'local',
  };
  return {
    ok: true,
    memory: entry,
    round:
      round === null
        ? null
        : {
            ...round,
            memory: [...(round.memory ?? []), entry].slice(-200),
            updated_at: Math.max(round.updated_at ?? 0, entry.at),
          },
  };
}

/**
 * PlanB participation, as a first-class field rather than something the caller must derive from
 * `proposals` and `ballots` arrays. D11: a round can sit in `scoring` forever because one machine
 * has no active agent to propose or score; the initiator needs to see exactly which machines are
 * missing and what the quorum is before asking a human to intervene.
 */
export function participationSummary(round) {
  if (round === null || typeof round !== 'object') return null;
  const abandoned = new Set(Array.isArray(round.abandoned_machines) ? round.abandoned_machines : []);
  const judgeId = round.judge_machine_id ?? null;
  const participants = (Array.isArray(round.participants) ? round.participants : []).filter(
    (machine) => machine && typeof machine.machine_id === 'string' && !abandoned.has(machine.machine_id),
  );
  const eligible = judgeId === null ? participants : participants.filter((machine) => machine.machine_id === judgeId);
  const proposalBy = new Set((round.proposals ?? []).map((proposal) => proposal.machine_id));
  const ballotBy = new Set(Object.keys(round.ballots ?? {}));
  const rows = eligible.map((machine) => ({
    machine_id: machine.machine_id,
    name: machine.name ?? null,
    has_proposal: proposalBy.has(machine.machine_id),
    has_ballot: ballotBy.has(machine.machine_id),
    needs_active_agent: !proposalBy.has(machine.machine_id) || !ballotBy.has(machine.machine_id),
  }));
  const proposalsMissing = rows.filter((row) => !row.has_proposal).map((row) => row.machine_id);
  const ballotsMissing = rows.filter((row) => !row.has_ballot).map((row) => row.machine_id);
  const quorumRequired = judgeId === null ? Math.min(2, eligible.length) : 1;
  const ballotsReceived = rows.filter((row) => row.has_ballot).length;
  const proposalsReceived = rows.filter((row) => row.has_proposal).length;
  let blockedBy = null;
  if (eligible.length === 0) blockedBy = 'JOINT_NO_PARTICIPANTS';
  else if (proposalsReceived === 0) blockedBy = 'JOINT_PROPOSAL_REQUIRED';
  else if (ballotsReceived < quorumRequired) blockedBy = 'JOINT_SCORE_QUORUM';
  else if (ballotsMissing.length > 0) blockedBy = 'JOINT_SCORE_INCOMPLETE';
  return {
    judge_only: judgeId !== null,
    quorum_required: quorumRequired,
    proposals_received: proposalsReceived,
    ballots_received: ballotsReceived,
    proposals_missing_machine_ids: proposalsMissing,
    ballots_missing_machine_ids: ballotsMissing,
    ready_to_tally: blockedBy === null,
    blocked_by: blockedBy,
    machines: rows,
  };
}

export function publicRound(round, now = Date.now()) {
  if (round === null || typeof round !== 'object') return null;
  const snapshot = progressSnapshot(round, now);
  return {
    round_id: round.round_id,
    mode: round.mode,
    status: round.status,
    participation: round.mode === 'planB' ? participationSummary(round) : null,
    initiator: round.initiator,
    participants: round.participants,
    task: {
      title: round.task?.title ?? null,
      priority: round.task?.priority ?? 'normal',
      brief_bytes: Buffer.byteLength(round.task?.brief ?? '', 'utf8'),
    },
    opened_at: round.opened_at,
    updated_at: round.updated_at,
    collab: round.collab ?? null,
    importance: round.importance ?? round.collab?.importance ?? null,
    tier: round.tier ?? null,
    merge_policy: round.merge_policy ?? null,
    budget_hint: round.budget_hint ?? null,
    task_tree: round.task_tree ?? null,
    judge_machine_id: round.judge_machine_id ?? null,
    six_state: round.six_state ?? null,
    gate: round.six_state_gate ?? null,
    candidate_states: round.candidate_states ?? {},
    strategy: round.collab?.strategy ?? null,
    sync: round.collab?.sync ?? null,
    proposal_deadline_at: round.proposal_deadline_at,
    scoring_deadline_at: round.scoring_deadline_at,
    plan_sha256: round.plan_sha256,
    execution: round.execution ?? null,
    executions: round.executions ?? [],
    proposal_pool_seq: round.proposal_pool_seq ?? 0,
    proposal_set_sha256: round.proposal_set_sha256 ?? proposalSetSha256(round.proposals),
    proposal_expectation: round.proposal_expectation ?? null,
    steps: round.plan_steps.map((step) => ({
      step_id: step.step_id,
      machine_id: step.machine_id,
      command_hash: step.command_hash,
      side_effect: step.side_effect ?? 'unknown',
      depends_on: step.depends_on,
      ...(step.task_id === undefined ? {} : { task_id: step.task_id }),
      ...(step.tier === undefined ? {} : { tier: step.tier }),
      ...(step.importance === undefined ? {} : { importance: step.importance }),
      ...(step.merge_policy === undefined ? {} : { merge_policy: step.merge_policy }),
      ...(step.budget_hint === undefined ? {} : { budget_hint: step.budget_hint }),
    })),
    assignments: round.assignments,
    proposals: round.proposals.map((proposal) => ({
      proposal_id: proposal.proposal_id,
      machine_id: proposal.machine_id,
      platform: proposal.platform ?? null,
      state: proposal.state ?? null,
      pool_seq: proposal.pool_seq ?? null,
      received_at: proposal.received_at,
      sections: proposal.sections.map((section) => ({
        section_id: section.section_id,
        title: section.title,
        bytes: Buffer.byteLength(section.content, 'utf8'),
      })),
      summary: proposal.summary,
    })),
    ballots: Object.values(round.ballots).map((ballot) => ({
      machine_id: ballot.machine_id,
      submitted_at: ballot.submitted_at,
      proposals: Object.keys(ballot.scores).length,
      judge: ballot.judge === true,
    })),
    advisory_ballots: Object.values(round.advisory_ballots ?? {}).map((ballot) => ({
      machine_id: ballot.machine_id,
      submitted_at: ballot.submitted_at,
      proposals: Object.keys(ballot.scores).length,
      advisory: true,
    })),
    tally: round.tally,
    refine: {
      deadline_at: round.refine_deadline_at ?? null,
      candidates:
        Array.isArray(round.refine_candidates)
          ? round.refine_candidates.map((candidate) => ({
              candidate_id: candidate.candidate_id,
              kind: candidate.kind,
              source_machine_id: candidate.source_machine_id,
              source_proposal_id: candidate.source_proposal_id ?? null,
              platform: candidate.platform ?? null,
              bytes: candidate.bytes,
              sha256: candidate.sha256,
              text: candidate.text,
            }))
          : [],
      ballots: Object.values(round.refine_ballots ?? {}).map((ballot) => ({
        machine_id: ballot.machine_id,
        submitted_at: ballot.submitted_at,
        candidates: Object.keys(ballot.scores).length,
        judge: ballot.judge === true,
      })),
      advisory_ballots: Object.values(round.advisory_refine_ballots ?? {}).map((ballot) => ({
        machine_id: ballot.machine_id,
        submitted_at: ballot.submitted_at,
        candidates: Object.keys(ballot.scores).length,
        advisory: true,
      })),
      tally: round.refine_tally,
      final_plan: round.refined_final_plan,
      audit: round.refine_audit ?? null,
      transport: round.refine_transport ?? null,
      n_plus_one:
        round.refine_audit?.truncated === true
          ? false
          : round.refine_audit?.local_n_plus_one ?? usesNPlusOneRefine(round),
      local_n_plus_one: round.refine_audit?.local_n_plus_one ?? usesNPlusOneRefine(round),
      local_original_count: round.refine_audit?.local_original_count ?? null,
      transport_truncated: round.refine_audit?.truncated === true,
    },
    analysis: round.analysis,
    final_plan:
      round.final_plan === null
        ? null
        : {
            text: round.final_plan.text,
            sections: round.final_plan.sections.map((section) => ({
              title: section.title,
              source: section.source,
              source_machine_id: section.source_machine_id,
            })),
          },
    progress: snapshot.machines.map((machine) => ({
      machine_id: machine.machine_id,
      last_at: machine.last_at,
      last_status: machine.last_status,
      overdue: machine.overdue,
      abandoned: machine.abandoned,
      last_heartbeat_at: round.heartbeats?.[machine.machine_id]?.at ?? null,
      heartbeat_state: round.heartbeats?.[machine.machine_id]?.state ?? null,
    })),
    last_heartbeat_at: round.last_heartbeat_at ?? null,
    abandoned_machines: round.abandoned_machines,
    reassignment: round.reassignment,
    manual_queue: round.manual_queue ?? [],
    closeout: round.closeout,
    memory: round.memory,
  };
}

export const __test = { STATUS_TRANSITIONS, CLOSEOUT_CHECKS, sectionFingerprint, stepDone, scoringProposalIds };
