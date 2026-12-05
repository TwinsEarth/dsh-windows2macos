/**
 * 联合编队服务层：把纯协议接到本地存储、既有计划/审批门禁和 P2P-only 传输。
 *
 * 这个类不调用模型，不生成命令，不签名审批，也不执行发布。它只编排状态：
 * - PlanA：open → analyze（buildPlan/savePlan）→ markDispatched（必须已有签名审批）→ report/tick；
 * - PlanB：open → propose（P2P 广播）→ 收案/评分 → tally（选优+补全）→ finalize（buildPlan）→ 同一门禁；
 * - 两种模式共用进度、弃权重派建议、closeout 和记忆。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPlan } from '../joint-dev/dispatch.mjs';
import { assertDispatchAllowed, loadApproval, loadPlan, savePlan } from '../joint-dev/plan-store.mjs';
import { blendDocuments, resolveDocumentConflicts } from '../joint-dev/blend.mjs';
import { materializeStdoutRef } from '../joint-dev/result-documents.mjs';
import { verifyArtifactRef } from '../../util/artifact-ref.mjs';
import { loadOperatorKey } from '../operator-key.mjs';
import {
  computeCommandHash,
  computePipelineCommandHash,
  normalizeCwdRel,
  SHELL_ID_DIRECT,
} from '../../relay/state.mjs';
import {
  addBallot,
  addMemory,
  addProposal,
  addReport,
  applyReceivedRefineOpen,
  applyReceivedTallySummary,
  applyReceivedRefineTallySummary,
  applyReceivedAbort,
  applyRelayClose,
  applyReceivedRefineTally,
  applyReceivedTally,
  addRefineBallot,
  buildRefineCandidates,
  openRefinement,
  tallyRefinement,
  hasMemorySecret,
  closeProposalWindow,
  HEARTBEAT_INTERVAL_MS,
  createRound,
  evaluateSixStateGate,
  FLEET_JOINT_VERSION,
  markRunning,
  normalizeProposal,
  publicRound,
  proposalSetSha256,
  proposalSetSummary,
  usesNPlusOneRefine,
  proposalExpectationMet,
  recordHeartbeat,
  setProposalExpectation,
  recordCloseout,
  recordPlan,
  ROUND_STATUS,
  tallyRound,
  tickRound,
  abandonmentCandidates,
  validateReceivedProposal,
} from './protocol.mjs';
import { buildFrame, FRAME_TYPE, parseFrame } from './p2p-bus.mjs';
import { stateSha256For } from '../../util/joint-canonical.mjs';
import { resolveCollabPolicy, negotiateRoute } from './collab-policy.mjs';
import { frameSha256, frameIdFor, parseRelayFrame, verifyRelayFrame } from '../../util/joint-frame.mjs';
import {
  acceptBallotPage,
  applyReceivedHeartbeat,
  applyReceivedMergeReady,
  applyReceivedMergeResult,
  applyReceivedReportAck,
  checkCloseMissingMachines,
  clearBallotPages,
  roundOutcome,
} from './relay-receipts.mjs';
function fingerprintRound(round) {
  return publicRound(round);
}

/**
 * v3.9.9: how often one round emits a transport lease. A heartbeat says "still pulling"; sending one
 * per supervisor tick (60 s) for every round would double the log for no extra information, so the
 * interval is the same as the tick but recorded per round and never sent for a terminal round.
 */
const JOINT_RELAY_HEARTBEAT_INTERVAL_MS = 60_000;

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * A result may carry an ArtifactRef for the body, but the ref is metadata only. It must belong
 * to this round's task, this executing machine and the same plan; otherwise the caller is citing
 * an artifact from another execution, and that is a refusal rather than a warning.
 */
function verifyResultRef(ref, { kind, taskId, machineId, planSha256 }) {
  if (ref === undefined || ref === null) return { ok: true, ref: null };
  const verified = verifyArtifactRef(ref);
  if (verified.ok !== true) {
    return {
      ok: false,
      code: 'JOINT_EXECUTION_RESULTS_REF_INVALID',
      detail: { kind, reason: verified.code },
    };
  }
  if (ref.kind !== kind) {
    return {
      ok: false,
      code: 'JOINT_EXECUTION_RESULTS_REF_INVALID',
      detail: { kind, actual_kind: ref.kind ?? null },
    };
  }
  if (typeof ref.task_id !== 'string' || ref.task_id !== taskId) {
    return {
      ok: false,
      code: 'JOINT_EXECUTION_RESULTS_REF_TASK_MISMATCH',
      detail: { kind, ref_task_id: ref.task_id ?? null },
    };
  }
  if (typeof ref.machine_id !== 'string' || ref.machine_id !== machineId) {
    return {
      ok: false,
      code: 'JOINT_EXECUTION_RESULTS_REF_MACHINE_MISMATCH',
      detail: { kind, ref_machine_id: ref.machine_id ?? null },
    };
  }
  if (typeof ref.plan_sha256 === 'string' && ref.plan_sha256 !== '' && ref.plan_sha256 !== planSha256) {
    return {
      ok: false,
      code: 'JOINT_EXECUTION_RESULTS_REF_PLAN_MISMATCH',
      detail: { kind, ref_plan_sha256: ref.plan_sha256 },
    };
  }
  return { ok: true, ref };
}

export class FleetJointService {
  /**
   * @param {{store: object, machineId: string, machineName?: string, bus?: object|null,
   *   now?: () => number, buildPlanFn?: Function, savePlanFn?: Function, loadPlanFn?: Function,
   *   approvalGateFn?: Function, operatorKeyFn?: Function, logger?: object|null,
   *   relayControl?: object|null}} options
   */
  constructor(options) {
    if (options?.store === null || typeof options?.store !== 'object')
      throw new TypeError('FleetJointService requires store');
    if (typeof options.machineId !== 'string' || options.machineId === '')
      throw new TypeError('FleetJointService requires machineId');
    this.store = options.store;
    this.machineId = options.machineId;
    this.machineName =
      typeof options.machineName === 'string' && options.machineName !== ''
        ? options.machineName
        : options.machineId.slice(0, 24);
    this.bus = options.bus ?? null;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.buildPlanFn = options.buildPlanFn ?? buildPlan;
    this.savePlanFn = options.savePlanFn ?? savePlan;
    this.loadPlanFn = options.loadPlanFn ?? loadPlan;
    this.approvalGateFn = options.approvalGateFn ?? assertDispatchAllowed;
    // v3.9.9: the merge gate compares a peer's announced approval hash against THIS machine's
    // approval record. Loading it is the same store read the dispatch gate uses; it is injectable so
    // a test can present an approval without writing one.
    this.loadApprovalFn = options.loadApprovalFn ?? loadApproval;
    this.operatorKeyFn = options.operatorKeyFn ?? loadOperatorKey;
    this.planStateDirOverride = typeof options.planStateDir === 'string' ? options.planStateDir : null;
    this.logger = options.logger ?? null;
    this.relayControl = options.relayControl ?? null;
    // v3.9.8: author public keys learned from the relay's registered-member view, used to verify
    // every incoming frame locally. The first key seen for a machine is pinned for the process; a
    // later, different key is a trust-root conflict and fails closed instead of being followed.
    this.relayMemberKeys = new Map();
    this.relayKeyConflicts = new Set();
    this.supervisor = null;
    this.lastP2PState = null;
    if (this.bus !== null) {
      this.bus.onFrame = (frame, peer) => {
        try {
          this.ingestFrame(frame, peer);
        } catch (error) {
          this.log?.(`fleet-joint: inbound frame failed: ${String(error?.message ?? error)}`);
        }
      };
      this.bus.attach();
      this.lastP2PState = this.p2pState();
    }
  }

  log(line) {
    try {
      this.logger?.warn?.(line);
    } catch {
      /* logging must never break the state machine */
    }
  }

  p2pState() {
    if (this.bus === null || typeof this.bus.state !== 'function') return { ready: false, reason: 'no_bus' };
    try {
      return this.bus.state();
    } catch {
      return { ready: false, reason: 'state_failed' };
    }
  }

  /**
   * Liveness heartbeat independent of the command executor. The service timer runs on the
   * plugin's event loop while `child_process` is executing, so a long command cannot suppress it.
   * It is recorded separately from `reports` and never satisfies the 30-minute progress gate.
   */
  heartbeatRound(round) {
    if (
      ![ROUND_STATUS.RUNNING, ROUND_STATUS.REASSIGNMENT_REQUIRED, ROUND_STATUS.VERIFYING].includes(
        round.status,
      )
    )
      return null;
    const ownSteps = round.plan_steps.filter((step) => step.machine_id === this.machineId);
    if (ownSteps.length === 0 && !round.assignments?.[this.machineId]) return null;
    const doneIds = new Set(
      round.reports.filter((report) => report.status === 'done').map((report) => report.step_id),
    );
    const pending = ownSteps.filter((step) => !doneIds.has(step.step_id));
    if (pending.length === 0 && ownSteps.length > 0) return null;
    const last = round.heartbeats?.[this.machineId]?.at ?? null;
    if (last !== null && this.now() - last < HEARTBEAT_INTERVAL_MS) return null;
    const stepIds = pending.map((step) => step.step_id);
    if (round.initiator.machine_id === this.machineId) {
      const recorded = recordHeartbeat({
        round,
        machine_id: this.machineId,
        state: round.status,
        step_ids: stepIds,
        now: this.now(),
      });
      if (recorded.ok !== true) return recorded;
      this.save(recorded.round);
      return { ok: true, local: true, heartbeat: recorded.heartbeat };
    }
    if (this.bus === null || typeof this.bus.sendTo !== 'function')
      return { ok: false, code: 'JOINT_P2P_UNAVAILABLE' };
    const built = buildFrame({
      round_id: round.round_id,
      from: this.machineId,
      type: FRAME_TYPE.HEARTBEAT,
      body: { state: round.status, step_ids: stepIds },
      now: this.now(),
    });
    if (built.ok !== true) return built;
    void this.bus.sendTo(round.initiator.machine_id, built.frame).catch(() => {});
    return { ok: true, local: false };
  }

  startSupervisor({ intervalMs = 60_000 } = {}) {
    if (this.supervisor !== null) return { ok: true, reused: true };
    if (this.bus !== null && typeof this.bus.attach === 'function') this.bus.attach();
    const tick = () => {
      try {
        const listed = this.store.listRounds({ limit: 200 });
        for (const summary of listed.rounds ?? []) {
          if (
            ![ROUND_STATUS.RUNNING, ROUND_STATUS.REASSIGNMENT_REQUIRED, ROUND_STATUS.COLLECTING].includes(
              summary.status,
            )
          )
            continue;
          const loaded = this.store.loadRound(summary.round_id);
          if (loaded.ok !== true) continue;
          // Liveness is sent by every participant, not just the initiator; the initiator owns
          // the report clock, but a participant's own process is the one that must prove it is
          // alive while its command runs.
          this.heartbeatRound(loaded.round);
          // Only the initiator owns the clock for a round: overdue markers, abandonment and
          // reassignment are global decisions. A participant ticking its invited copy would
          // create a divergent local history that no peer can reconcile.
          if (loaded.round.initiator.machine_id !== this.machineId) continue;
          // PlanB 收案窗口到点后由发起机自动关窗并广播；否则 round 会停在 collecting，
          // 方案被截止时间拒绝、评分却永远不开始。
          if (
            loaded.round.mode === 'planB' &&
            loaded.round.status === ROUND_STATUS.COLLECTING &&
            this.now() >= loaded.round.proposal_deadline_at
          ) {
            void this.closeProposals({ roundId: loaded.round.round_id }).catch((error) =>
              this.log(`fleet-joint: auto-close failed: ${String(error?.message ?? error)}`),
            );
            continue;
          }
          const result = tickRound({ round: loaded.round, now: this.now() });
          if (result.ok === true && result.events.length > 0) {
            this.store.saveRound(result.round);
            for (const event of result.events) this.audit(event.type, result.round, event);
          }
        }
        if (this.relayControl !== null && this.relayControl.available === true) {
          void this.syncRelayRounds().catch((error) =>
            this.log(`fleet-joint: relay sync failed: ${String(error?.message ?? error)}`),
          );
        }
      } catch (error) {
        this.log(`fleet-joint: supervisor tick failed: ${String(error?.message ?? error)}`);
      }
    };
    this.supervisor = setInterval(tick, intervalMs);
    if (typeof this.supervisor.unref === 'function') this.supervisor.unref();
    return { ok: true, reused: false, interval_ms: intervalMs };
  }

  stopSupervisor() {
    if (this.supervisor !== null) clearInterval(this.supervisor);
    this.supervisor = null;
    if (this.bus !== null && typeof this.bus.detach === 'function') this.bus.detach();
    return { ok: true };
  }

  audit(event, round, detail = {}) {
    try {
      this.store.appendAudit({
        round_id: round?.round_id,
        mode: round?.mode,
        event,
        status: round?.status,
        plan_sha256: round?.plan_sha256 ?? null,
        proposals: round?.proposals?.length ?? 0,
        ballots: Object.keys(round?.ballots ?? {}).length,
        ...detail,
      });
    } catch {
      /* audit is important but not a reason to lose a round */
    }
  }

  save(round) {
    const saved = this.store.saveRound(round);
    if (saved.ok !== true) return saved;
    return { ok: true, round, path: saved.path };
  }

  requireRound(roundId) {
    const loaded = this.store.loadRound(String(roundId ?? ''));
    if (loaded.ok !== true) return loaded;
    return { ok: true, round: loaded.round };
  }

  async open({
    mode,
    task,
    participants,
    collab_mode,
    importance,
    strategy,
    scope,
    server,
    project_id,
    sync_url,
    bandwidth_class,
    token_budget_remaining,
    history_samples,
    history_divergence_rate,
    history_quality_gain,
    history_rework_rate,
    judge_machine_id = null,
    merge_policy = null,
  }) {
    let effectiveMode = mode;
    let effectiveStrategy = strategy;
    if (mode === 'auto') {
      const preview = resolveCollabPolicy({
        mode: collab_mode,
        importance,
        priority: task?.priority,
        strategy,
        scope,
        server,
        project_id,
        sync_url,
      });
      if (preview.ok !== true) return preview;
      if (preview.policy.strategy === 'multi') {
        // 专业模式下“关键任务”仍要先过 Agent 路由协商；预算耗尽/带宽差时自动落回单机 PlanA，
        // 不是先把四台机器叫起来再发现没预算。
        const route =
          preview.policy.mode === 'professional' && (strategy === undefined || strategy === 'auto')
            ? negotiateRoute({
                mode: preview.policy.mode,
                importance: preview.policy.importance,
                token_budget_remaining:
                  toFiniteNumber(token_budget_remaining) ?? toFiniteNumber(task?.token_budget),
                bandwidth_class,
                history_samples,
                history_divergence_rate,
                history_quality_gain,
                history_rework_rate,
              })
            : { ok: true, route: 'multi' };
        if (route.route === 'single') {
          effectiveMode = 'planA';
          effectiveStrategy = 'single';
        } else {
          effectiveMode = 'planB';
        }
      } else {
        effectiveMode = 'planA';
      }
    }
    const created = createRound({
      mode: effectiveMode,
      task,
      initiator: { machine_id: this.machineId, name: this.machineName },
      participants,
      now: this.now(),
      collab_mode,
      importance,
      strategy: effectiveStrategy,
      scope,
      server,
      project_id,
      sync_url,
      judge_machine_id,
      merge_policy,
    });
    if (created.ok !== true) return created;
    const p2pState = this.p2pState();
    const p2pReady = p2pState.ready === true && p2pState.has_on_message === true;
    if (created.round.mode === 'planB' && p2pReady !== true) {
      // v3.9.4 PlanB control-plane fallback. The relay carries only signed manifests; the task,
      // proposals, reports and final plan travel through the git content plane. Without both a
      // relay control bus and a content store, PlanB stays fail-closed exactly as before.
      if (this.relayControl === null || this.relayControl.available !== true) {
        return {
          ok: false,
          code: 'JOINT_P2P_UNAVAILABLE',
          detail: p2pState.reason ?? 'shared WebRTC pool has no inbound subscription',
        };
      }
      created.round.transport = 'relay-control';
      created.round.relay_id = this.relayControl.relayId;
      created.round.relay_seq = 0;
      created.round.relay_prev_sha256 = null;
      created.round.content_repo = this.relayControl._contentRepo();
      const savedRelay = this.save(created.round);
      if (savedRelay.ok !== true) return savedRelay;
      const opened = await this.relayControl.openRound(created.round);
      if (opened.ok !== true) {
        const aborted = this.store.abortRound(created.round.round_id);
        this.audit('round.open_aborted', created.round);
        return {
          ...opened,
          round_id: created.round.round_id,
          aborted: aborted.ok === true,
          abort_error: aborted.ok === true ? null : aborted,
        };
      }
      created.round.relay_seq = opened.relay_seq;
      created.round.relay_prev_sha256 = opened.relay_prev_sha256;
      created.round.relay_offset = opened.offset ?? 0;
      const savedAfterOpen = this.save(created.round);
      if (savedAfterOpen.ok !== true) return savedAfterOpen;
      this.audit('round.opened', created.round);
      return {
        ok: true,
        round: publicRound(created.round),
        transport: 'relay-control',
        relay: {
          relay_id: created.round.relay_id,
          seq: created.round.relay_seq,
          offset: created.round.relay_offset,
          head_sha256: opened.head_sha256 ?? null,
        },
        p2p: p2pState,
        invite: null,
        next: `wait for proposals until ${new Date(created.round.proposal_deadline_at).toISOString()}`,
      };
    }
    const saved = this.save(created.round);
    if (saved.ok !== true) return saved;
    this.audit('round.opened', created.round);
    let invite = null;
    if (created.round.mode === 'planB') {
      // The task must reach every machine before anyone can compete on it. This invite is
      // P2P-only (a failure is reported, never routed through the relay).
      const built = buildFrame({
        round_id: created.round.round_id,
        from: this.machineId,
        type: FRAME_TYPE.INVITE,
        body: {
          v: created.round.v,
          initiator: created.round.initiator,
          participants: created.round.participants,
          task: created.round.task,
          opened_at: created.round.opened_at,
          collab: created.round.collab,
          judge_machine_id: created.round.judge_machine_id,
          merge_policy: created.round.merge_policy,
          proposal_window_ms: created.round.proposal_window_ms,
          score_window_ms: created.round.score_window_ms,
          proposal_deadline_at: created.round.proposal_deadline_at,
        },
        now: this.now(),
      });
      if (built.ok !== true) return { ...built, round: publicRound(created.round) };
      const peers = created.round.participants.map((machine) => machine.machine_id);
      const sent = await this.bus.broadcast({ peers, frame: built.frame });
      invite = { ok: sent.ok, code: sent.code ?? null, sent: sent.sent ?? [], failed: sent.failed ?? [], delivery: sent.delivery ?? [] };
      if (sent.ok !== true) {
        // No peer accepted the invite. Keeping a local `collecting` round would be a false state:
        // nobody can propose into it and an operator listing rounds would see work that never
        // started. Move the pre-saved file to rounds/aborted/ (audit keeps the attempt) and return
        // only the failure.
        if ((sent.sent ?? []).length === 0) {
          const aborted = this.store.abortRound(created.round.round_id);
          this.audit('round.open_aborted', created.round);
          return {
            ok: false,
            code: sent.code,
            detail: { sent: sent.sent ?? [], failed: sent.failed ?? [], delivery: sent.delivery ?? [] },
            round_id: created.round.round_id,
            aborted: aborted.ok === true,
            abort_error: aborted.ok === true ? null : aborted,
            invite,
          };
        }
        return {
          ok: false,
          code: sent.code,
          detail: { sent: sent.sent ?? [], failed: sent.failed ?? [], delivery: sent.delivery ?? [] },
          round: publicRound(created.round),
          invite,
        };
      }
    }
    return {
      ok: true,
      round: publicRound(created.round),
      p2p: this.p2pState(),
      invite,
      next:
        created.round.mode === 'planA'
          ? 'analyze with analysis_json and steps_json'
          : `wait for proposals until ${new Date(created.round.proposal_deadline_at).toISOString()}`,
    };
  }

  analyze({
    roundId,
    analysis,
    steps,
    task_tree,
    tier,
    importance,
    merge_policy,
    budget_hint,
    judge_machine_id = null,
    base_commit,
  }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.mode !== 'planA') return { ok: false, code: 'JOINT_MODE_NOT_PLAN_A' };
    if (loaded.round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_ANALYZE' };
    let inputRound = loaded.round;
    if (judge_machine_id !== null && judge_machine_id !== undefined) {
      if (!loaded.round.participants.some((machine) => machine.machine_id === judge_machine_id))
        return { ok: false, code: 'JOINT_JUDGE_NOT_PARTICIPANT', detail: { machine_id: judge_machine_id } };
      inputRound = { ...inputRound, judge_machine_id };
    }
    const built = this.buildPlanFn({
      base_commit: typeof base_commit === 'string' ? base_commit : undefined,
      ...(Array.isArray(steps) ? { steps } : {}),
      ...(task_tree === undefined || task_tree === null ? {} : { task_tree }),
      ...(tier === undefined || tier === null ? {} : { tier }),
      ...(importance === undefined || importance === null ? {} : { importance }),
      ...(merge_policy === undefined || merge_policy === null ? {} : { merge_policy }),
      ...(budget_hint === undefined || budget_hint === null ? {} : { budget_hint }),
    });
    if (built.ok !== true) return built;
    const savedPlan = this.savePlanFn({ stateDir: this.planStateDir(), plan: built.plan });
    if (savedPlan.ok !== true) return savedPlan;
    const recorded = recordPlan({ round: inputRound, analysis, plan: built.plan, steps, now: this.now() });
    if (recorded.ok !== true) return recorded;
    const saved = this.save(recorded.round);
    if (saved.ok !== true) return saved;
    this.audit('plan.created', recorded.round, { plan_sha256: built.plan.plan_sha256 });
    return {
      ok: true,
      round: publicRound(recorded.round),
      plan_sha256: built.plan.plan_sha256,
      steps: built.plan.steps.length,
      task_tree: built.plan.task_tree ?? null,
      merge_policy: built.plan.merge_policy ?? null,
      machines: [...new Set(built.plan.steps.map((step) => step.machine_id))],
      requires_operator_approval: true,
      path: savedPlan.path,
      initiator: this.machineId,
    };
  }

  planStateDir() {
    return this.planStateDirOverride ?? this.store.stateDir;
  }

  /**
   * v3.8.3: bind `w2m_run` to the approved plan before it dispatches anything.
   *
   * The round owns the command hash and the machine assignment; `w2m_run` only owns the
   * relay task. Matching the command against a planned step is what stops an approved plan
   * from being bypassed by an unplanned command, and it names the machines whose outputs
   * may enter the scoring chain. This method does not approve or dispatch: the round must
   * already be in RUNNING (i.e. markDispatched passed the signature gate).
   */
  prepareExecution({ roundId, command_argv, stages = null, cwd_rel = '.', mode = null } = {}) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    const round = loaded.round;
    if (round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_EXECUTION_ONLY_INITIATOR' };
    if (round.status !== ROUND_STATUS.RUNNING)
      return { ok: false, code: 'JOINT_EXECUTION_ROUND_NOT_RUNNING', detail: { status: round.status } };
    if (round.plan_sha256 === null || round.plan_steps.length === 0)
      return { ok: false, code: 'JOINT_EXECUTION_PLAN_MISSING' };
    if (
      mode !== null &&
      !['replicate', 'split', 'broadcast', 'pipeline', 'mapreduce'].includes(mode)
    ) {
      return { ok: false, code: 'JOINT_EXECUTION_MODE_UNSUPPORTED', detail: { mode } };
    }
    let cwd;
    try {
      cwd = normalizeCwdRel(cwd_rel ?? '.');
    } catch {
      return { ok: false, code: 'JOINT_EXECUTION_COMMAND_INVALID' };
    }

    /**
     * A pipeline is one relay task whose offer carries the whole chain. The plan still names
     * each stage as its own step, so binding means "all stage command hashes are planned, and
     * every stage belongs to the same machine set". It is not enough for the first stage to
     * match: a task that runs stage 2 on a machine the plan did not assign it to has already
     * escaped the approval gate.
     */
    if (mode === 'pipeline') {
      if (!Array.isArray(stages) || stages.length === 0) {
        return { ok: false, code: 'JOINT_EXECUTION_COMMAND_INVALID', detail: { stage_index: null } };
      }
      const stageMachines = [];
      const matchedStepIds = new Set();
      const stageHashes = [];
      for (let index = 0; index < stages.length; index += 1) {
        const stage = stages[index];
        const argv = stage?.command_argv;
        if (
          !Array.isArray(argv) ||
          argv.length === 0 ||
          argv.some((part) => typeof part !== 'string' || part === '')
        ) {
          return { ok: false, code: 'JOINT_EXECUTION_COMMAND_INVALID', detail: { stage_index: index } };
        }
        let stageCwd;
        let commandHash;
        try {
          stageCwd = normalizeCwdRel(stage?.cwd_rel ?? cwd);
          commandHash = computeCommandHash(argv, SHELL_ID_DIRECT, stageCwd);
        } catch {
          return { ok: false, code: 'JOINT_EXECUTION_COMMAND_INVALID', detail: { stage_index: index } };
        }
        const matches = round.plan_steps.filter((step) => step.command_hash === commandHash);
        if (matches.length === 0) {
          return {
            ok: false,
            code: 'JOINT_EXECUTION_STEP_NOT_FOUND',
            detail: {
              stage_index: index,
              command_hash: commandHash,
              planned: round.plan_steps.map((step) => step.command_hash),
            },
          };
        }
        stageHashes.push(commandHash);
        stageMachines.push([...new Set(matches.map((step) => step.machine_id))]);
        for (const step of matches) matchedStepIds.add(step.step_id);
      }
      const sameMachines = (left, right) =>
        left.length === right.length && left.every((machineId) => right.includes(machineId));
      if (!stageMachines.every((machines) => sameMachines(machines, stageMachines[0]))) {
        return {
          ok: false,
          code: 'JOINT_EXECUTION_TOPOLOGY_MISMATCH',
          detail: {
            reason: 'pipeline stages are assigned to different machine sets',
            stage_machine_ids: stageMachines,
          },
        };
      }
      const plannedMachineIds = [...new Set(stageMachines.flat())];
      const steps = round.plan_steps.filter((step) => matchedStepIds.has(step.step_id));
      const judgeMachineId = round.judge_machine_id ?? null;
      return {
        ok: true,
        round_id: round.round_id,
        command_hash: computePipelineCommandHash(
          stages.map((stage) => ({
            command_argv: stage.command_argv,
            cwd_rel: normalizeCwdRel(stage?.cwd_rel ?? cwd),
            continue_on_failure: stage?.continue_on_failure === true,
          })),
          SHELL_ID_DIRECT,
        ),
        stage_hashes: stageHashes,
        cwd_rel: cwd,
        step_ids: steps.map((step) => step.step_id),
        planned_machine_ids: plannedMachineIds,
        judge_machine_id: judgeMachineId,
        scoring_eligible_machine_ids: plannedMachineIds.filter((machineId) => machineId !== judgeMachineId),
      };
    }

    if (
      !Array.isArray(command_argv) ||
      command_argv.length === 0 ||
      command_argv.some((part) => typeof part !== 'string' || part === '')
    ) {
      return { ok: false, code: 'JOINT_EXECUTION_COMMAND_INVALID' };
    }
    let commandHash;
    try {
      commandHash = computeCommandHash(command_argv, SHELL_ID_DIRECT, cwd);
    } catch {
      return { ok: false, code: 'JOINT_EXECUTION_COMMAND_INVALID' };
    }
    const steps = round.plan_steps.filter((step) => step.command_hash === commandHash);
    if (steps.length === 0) {
      return {
        ok: false,
        code: 'JOINT_EXECUTION_STEP_NOT_FOUND',
        detail: { command_hash: commandHash, planned: round.plan_steps.map((step) => step.command_hash) },
      };
    }
    const plannedMachineIds = [...new Set(steps.map((step) => step.machine_id))];
    const judgeMachineId = round.judge_machine_id ?? null;
    return {
      ok: true,
      round_id: round.round_id,
      command_hash: commandHash,
      cwd_rel: cwd,
      step_ids: steps.map((step) => step.step_id),
      planned_machine_ids: plannedMachineIds,
      judge_machine_id: judgeMachineId,
      scoring_eligible_machine_ids: plannedMachineIds.filter((machineId) => machineId !== judgeMachineId),
    };
  }

  /**
   * Record the relay task created for a prepared execution. Execution topology (who ran
   * the command, who only observed) and scoring topology (who may be a scored candidate,
   * never the judge) are kept apart here rather than inferred later from leases in prose.
   */
  recordExecution({
    roundId,
    taskId,
    command_argv,
    stages = null,
    cwd_rel = '.',
    mode,
    leases = [],
    transport_policy = null,
  } = {}) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    const round = loaded.round;
    if (round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_EXECUTION_ONLY_INITIATOR' };
    if (round.status !== ROUND_STATUS.RUNNING)
      return { ok: false, code: 'JOINT_EXECUTION_ROUND_NOT_RUNNING', detail: { status: round.status } };
    if (typeof taskId !== 'string' || taskId === '')
      return { ok: false, code: 'JOINT_EXECUTION_TASK_ID_REQUIRED' };
    const prepared = this.prepareExecution({ roundId, command_argv, stages, cwd_rel, mode });
    if (prepared.ok !== true) return prepared;
    const executing = [];
    const observing = [];
    for (const lease of Array.isArray(leases) ? leases : []) {
      const machineId = typeof lease?.machine_id === 'string' ? lease.machine_id : '';
      if (machineId === '') continue;
      const list = lease?.state === 'observing' ? observing : executing;
      if (!list.includes(machineId)) list.push(machineId);
    }
    const foreign = executing.filter((machineId) => !prepared.planned_machine_ids.includes(machineId));
    if (foreign.length > 0) {
      return {
        ok: false,
        code: 'JOINT_EXECUTION_TOPOLOGY_MISMATCH',
        detail: {
          planned: prepared.planned_machine_ids,
          executing: foreign,
          note: 'the relay leased a machine the approved plan did not assign this command to',
        },
      };
    }
    const missing = prepared.planned_machine_ids.filter((machineId) => !executing.includes(machineId));
    const judgeMachineId = prepared.judge_machine_id;
    // Execution topology answers "who ran it"; scoring topology answers "whose output may be
    // scored, and who may submit the final ballot". They are deliberately separate objects:
    // an observer can be a scorer without ever being a candidate, and the judge can execute
    // without its output becoming a candidate.
    const candidateMachineIds = executing.filter((machineId) => machineId !== judgeMachineId);
    const advisoryScorerIds = round.participants
      .map((machine) => machine.machine_id)
      .filter((machineId) => machineId !== judgeMachineId);
    const finalScorerIds = judgeMachineId === null ? [] : [judgeMachineId];
    const record = {
      round_id: round.round_id,
      task_id: taskId,
      mode,
      command_hash: prepared.command_hash,
      cwd_rel: prepared.cwd_rel,
      step_ids: prepared.step_ids,
      planned_machine_ids: prepared.planned_machine_ids,
      executing_machine_ids: executing,
      observer_machine_ids: observing,
      missing_machine_ids: missing,
      execution_topology: {
        planned_machine_ids: prepared.planned_machine_ids,
        executing_machine_ids: executing,
        observer_machine_ids: observing,
        missing_machine_ids: missing,
        complete: missing.length === 0,
      },
      judge_machine_id: judgeMachineId,
      scoring_topology: {
        source: 'execution_binding',
        state: 'pending_results',
        candidate_machine_ids: candidateMachineIds,
        excluded_machine_ids: [],
        final_scorer_machine_ids: finalScorerIds,
        advisory_scorer_machine_ids: advisoryScorerIds,
        result_complete: false,
        result_state: null,
      },
      // Compatibility alias for callers that only need the candidate list. It is derived from
      // scoring_topology, never independently maintained.
      scoring_eligible_machine_ids: candidateMachineIds,
      transport_policy: transport_policy ?? null,
      bound_at: Math.floor(this.now()),
    };
    const stepIdsToBind = round.plan_steps
      .filter((step) => prepared.step_ids.includes(step.step_id) && executing.includes(step.machine_id))
      .map((step) => step.step_id);
    const already = new Set(stepIdsToBind);
    const boundSteps = round.plan_steps.map((step) =>
      already.has(step.step_id) ? { ...step, task_id: taskId } : step,
    );
    const previous = Array.isArray(round.executions) ? round.executions : [];
    const executions = [...previous.filter((entry) => entry?.task_id !== taskId), record];
    const saved = this.save({ ...round, plan_steps: boundSteps, execution: record, executions });
    if (saved.ok !== true) return saved;
    this.audit('execution.bound', saved.round, {
      task_id: taskId,
      mode,
      step_ids: stepIdsToBind,
      executing: executing.length,
      observers: observing.length,
    });
    return {
      ok: true,
      round: publicRound(saved.round),
      execution: record,
      scoring_eligible_machine_ids: candidateMachineIds,
      step_ids: stepIdsToBind,
    };
  }

  /**
   * Locate the round this initiator bound a task to, without requiring the caller to remember
   * `joint_round_id`. `w2m_wait` uses this so a completed task can still bind its result and
   * advance the round; a task that was never a joint execution is simply not found.
   */
  findExecutionByTask({ taskId } = {}) {
    if (typeof taskId !== 'string' || taskId === '') {
      return { ok: false, code: 'JOINT_EXECUTION_RESULTS_TASK_ID_REQUIRED' };
    }
    try {
      const listed = this.store.listRounds({ limit: 200 });
      for (const summary of listed.rounds ?? []) {
        const loaded = this.store.loadRound(summary.round_id);
        if (loaded.ok !== true) continue;
        if (loaded.round.initiator?.machine_id !== this.machineId) continue;
        const execution = (Array.isArray(loaded.round.executions) ? loaded.round.executions : []).find(
          (entry) => entry?.task_id === taskId,
        );
        if (execution !== undefined) {
          return { ok: true, round_id: loaded.round.round_id, execution };
        }
      }
    } catch {
      /* a wait is not allowed to fail because the local round index was unreadable */
    }
    return { ok: false, code: 'JOINT_EXECUTION_TASK_NOT_BOUND', detail: { task_id: taskId } };
  }

  /**
   * Preflight for `w2m_wait --joint_round_id`. It runs before the first poll so a wait that
   * cannot be attributed to an execution fails before the caller spends another poll window.
   */
  prepareExecutionResults({ roundId, taskId } = {}) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    const round = loaded.round;
    if (round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_EXECUTION_RESULTS_ONLY_INITIATOR' };
    if (typeof taskId !== 'string' || taskId === '')
      return { ok: false, code: 'JOINT_EXECUTION_RESULTS_TASK_ID_REQUIRED' };
    if (round.status !== ROUND_STATUS.RUNNING && round.status !== ROUND_STATUS.VERIFYING)
      return {
        ok: false,
        code: 'JOINT_EXECUTION_RESULTS_ROUND_NOT_RUNNING',
        detail: { status: round.status },
      };
    const executions = Array.isArray(round.executions) ? round.executions : [];
    const execution = executions.find((entry) => entry?.task_id === taskId) ?? null;
    if (execution === null) {
      return {
        ok: false,
        code: 'JOINT_EXECUTION_RESULTS_TASK_NOT_BOUND',
        detail: { task_id: taskId, bound_task_ids: executions.map((entry) => entry?.task_id ?? null) },
      };
    }
    return { ok: true, round, execution };
  }

  /**
   * Record the per-machine outputs of a dispatched task into the execution record, and derive
   * the scoring topology from those results.
   *
   * A machine becomes a scored candidate only when it actually executed, was not the judge,
   * reported a successful exit, and supplied a stdout sha256. Everything else is kept in
   * `excluded_machine_ids` with a reason, so "missing" never silently becomes "consistent".
   * An optional `stdout_ref` / `stderr_ref` ArtifactRef records where the body lives, but it is
   * metadata only: `content_complete` is true only when every candidate has a stdout_ref, and a
   * hash or a ref is never turned into a proposal here.
   */
  recordExecutionResults({ roundId, taskId, results = [], state = null } = {}) {
    const prepared = this.prepareExecutionResults({ roundId, taskId });
    if (prepared.ok !== true) return prepared;
    const { round, execution } = prepared;
    const planSha256 = round.plan_sha256 ?? null;
    if (!Array.isArray(results))
      return {
        ok: false,
        code: 'JOINT_EXECUTION_RESULTS_INVALID',
        detail: { reason: 'results must be an array' },
      };
    const expected = Array.isArray(execution.executing_machine_ids) ? execution.executing_machine_ids : [];
    const judgeMachineId = execution.judge_machine_id ?? null;
    const byMachine = new Map();
    for (const result of results) {
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        return {
          ok: false,
          code: 'JOINT_EXECUTION_RESULTS_INVALID',
          detail: { reason: 'result must be an object' },
        };
      }
      const machineId = typeof result.machine_id === 'string' ? result.machine_id.trim() : '';
      if (machineId === '')
        return {
          ok: false,
          code: 'JOINT_EXECUTION_RESULTS_INVALID',
          detail: { reason: 'machine_id required' },
        };
      if (!expected.includes(machineId))
        return {
          ok: false,
          code: 'JOINT_EXECUTION_RESULTS_MACHINE_UNPLANNED',
          detail: { machine_id: machineId, expected },
        };
      if (byMachine.has(machineId))
        return {
          ok: false,
          code: 'JOINT_EXECUTION_RESULTS_DUPLICATE_MACHINE',
          detail: { machine_id: machineId },
        };
      byMachine.set(machineId, result);
    }

    const normalizedResults = [];
    const candidates = [];
    const excluded = [];
    for (const machineId of expected) {
      const result = byMachine.get(machineId) ?? null;
      const refusal =
        typeof result?.refusal_reason === 'string' && result.refusal_reason !== ''
          ? result.refusal_reason
          : null;
      const status =
        typeof result?.status === 'string' && result.status !== ''
          ? result.status.toLowerCase()
          : typeof result?.outcome === 'string' && result.outcome !== ''
            ? result.outcome.toLowerCase()
            : null;
      const exitCode = Number.isInteger(result?.exit_code) ? result.exit_code : null;
      const stdoutSha256 =
        typeof result?.stdout_sha256 === 'string' && /^[a-f0-9]{64}$/i.test(result.stdout_sha256)
          ? result.stdout_sha256.toLowerCase()
          : null;
      const stdoutBytes = Number.isFinite(result?.stdout_bytes) ? result.stdout_bytes : null;
      const stdoutRefCheck = verifyResultRef(result?.stdout_ref ?? null, {
        kind: 'stdout',
        taskId,
        machineId,
        planSha256,
      });
      if (stdoutRefCheck.ok !== true) {
        return {
          ok: false,
          code: stdoutRefCheck.code,
          detail: { ...stdoutRefCheck.detail, machine_id: machineId },
        };
      }
      const stderrRefCheck = verifyResultRef(result?.stderr_ref ?? null, {
        kind: 'stderr',
        taskId,
        machineId,
        planSha256,
      });
      if (stderrRefCheck.ok !== true) {
        return {
          ok: false,
          code: stderrRefCheck.code,
          detail: { ...stderrRefCheck.detail, machine_id: machineId },
        };
      }
      const success =
        refusal === null &&
        (exitCode === 0 ||
          (exitCode === null &&
            (status === 'ok' || status === 'success' || status === 'done' || status === 'completed')));
      let reason = null;
      if (result === null) reason = 'missing_result';
      else if (machineId === judgeMachineId) reason = 'judge';
      else if (!success) reason = refusal === null ? `status:${status ?? 'unknown'}` : `refusal:${refusal}`;
      else if (stdoutSha256 === null) reason = 'stdout_sha256_missing';
      const candidate = reason === null;
      if (candidate) candidates.push(machineId);
      else excluded.push({ machine_id: machineId, reason });
      normalizedResults.push({
        machine_id: machineId,
        status,
        outcome: typeof result?.outcome === 'string' ? result.outcome : null,
        exit_code: exitCode,
        stdout_sha256: stdoutSha256,
        stdout_bytes: stdoutBytes,
        stdout_ref: stdoutRefCheck.ref,
        stderr_ref: stderrRefCheck.ref,
        content_available: stdoutRefCheck.ref !== null,
        refusal_reason: refusal,
        candidate,
        exclusion_reason: reason,
      });
    }

    const resultComplete = expected.every((machineId) => byMachine.has(machineId));
    const contentComplete =
      resultComplete &&
      candidates.length > 0 &&
      candidates.every((machineId) => {
        const result = normalizedResults.find((entry) => entry.machine_id === machineId);
        return result?.stdout_ref !== null && result?.stdout_ref !== undefined;
      });
    const finalScorerIds = judgeMachineId === null ? [] : [judgeMachineId];
    const advisoryScorerIds = round.participants
      .map((machine) => machine.machine_id)
      .filter((machineId) => machineId !== judgeMachineId);
    const topology = {
      source: 'execution_results',
      state: resultComplete ? 'ready' : 'partial',
      candidate_machine_ids: candidates,
      excluded_machine_ids: excluded,
      final_scorer_machine_ids: finalScorerIds,
      advisory_scorer_machine_ids: advisoryScorerIds,
      result_complete: resultComplete,
      content_complete: contentComplete,
      content_ref_count: normalizedResults.filter((entry) => entry.stdout_ref !== null).length,
      result_state: state === null || state === undefined ? null : String(state),
    };
    const recordedAt = Math.floor(this.now());
    const updatedExecution = {
      ...execution,
      results: normalizedResults,
      result_state: topology.result_state,
      result_complete: resultComplete,
      content_complete: contentComplete,
      results_recorded_at: recordedAt,
      scoring_eligible_machine_ids: candidates,
      scoring_topology: topology,
    };
    const executions = (Array.isArray(round.executions) ? round.executions : []).map((entry) =>
      entry?.task_id === taskId ? updatedExecution : entry,
    );
    const saved = this.save({
      ...round,
      executions,
      execution: updatedExecution,
      updated_at: Math.max(round.updated_at ?? 0, recordedAt),
    });
    if (saved.ok !== true) return saved;
    // A PlanA step dispatched as its own task has a relay result but no remote report. `stepDone`
    // treats that result as evidence; tick once so the round reaches verifying without waiting for
    // a report the remote machine cannot produce. A no-op for rounds that are not running.
    const ticked = tickRound({ round: saved.round, now: this.now() });
    let savedRound = saved.round;
    let tickEvents = [];
    if (ticked.ok === true && ticked.events.length > 0) {
      const resaved = this.save(ticked.round);
      if (resaved.ok === true) {
        savedRound = resaved.round;
        tickEvents = ticked.events;
        for (const event of tickEvents) this.audit(event.type, savedRound, event);
      }
    }
    this.audit('execution.results', savedRound, {
      task_id: taskId,
      reported: normalizedResults.length,
      candidates: candidates.length,
      excluded: excluded.length,
      complete: resultComplete,
    });
    // Entering `verifying` is a participant-visible transition; push it once so a participant's
    // `status` does not keep showing `running` until the initiator closes the round.
    if (round.status !== ROUND_STATUS.VERIFYING && savedRound.status === ROUND_STATUS.VERIFYING)
      void this.broadcastRoundState(savedRound);
    return {
      ok: true,
      round: publicRound(savedRound),
      execution: updatedExecution,
      scoring_topology: topology,
      ...(tickEvents.length === 0 ? {} : { events: tickEvents }),
    };
  }

  /**
   * Build a whole-document blend from artifacts that a real execution already recorded.
   *
   * The service never accepts raw caller text here: every source is a `{task_id, machine_id}`
   * pair that must already have a recorded stdout ArtifactRef for this round, and the body is
   * read back from the local dir sink with sha256/bytes verification. The blend itself is
   * line-based (`joint-dev/blend.mjs`); a conflict is never guessed away.
   *
   * `conflictPolicy: 'markers'` without `resolutions` returns the marker document with
   * `complete:false` and does not save it as a final deliverable. With `resolutions` keyed by
   * conflict id (text or `{variant_id}`), the resolved full text is saved under
   * `<stateDir>/blends/` and recorded in the round.
   */
  blendExecutionDocuments({
    roundId,
    base,
    variants = [],
    sinkRoot,
    conflictPolicy = 'fail',
    resolutions = {},
  } = {}) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    const round = loaded.round;
    if (!Array.isArray(variants) || variants.length < 2)
      return { ok: false, code: 'JOINT_BLEND_VARIANTS_REQUIRED', detail: { variants } };
    if (typeof sinkRoot !== 'string' || sinkRoot === '')
      return { ok: false, code: 'JOINT_BLEND_SINK_REQUIRED' };

    const sourceOf = (entry, role) => {
      const taskId = typeof entry?.task_id === 'string' ? entry.task_id : '';
      const machineId = typeof entry?.machine_id === 'string' ? entry.machine_id : '';
      if (taskId === '' || machineId === '')
        return { ok: false, code: 'JOINT_BLEND_SOURCE_INCOMPLETE', detail: { role, entry } };
      const execution = (Array.isArray(round.executions) ? round.executions : []).find(
        (candidate) => candidate?.task_id === taskId,
      );
      if (execution === undefined)
        return { ok: false, code: 'JOINT_BLEND_EXECUTION_NOT_FOUND', detail: { role, task_id: taskId } };
      const result = (Array.isArray(execution.results) ? execution.results : []).find(
        (candidate) => candidate?.machine_id === machineId,
      );
      if (result === undefined)
        return {
          ok: false,
          code: 'JOINT_BLEND_RESULT_NOT_FOUND',
          detail: { role, task_id: taskId, machine_id: machineId },
        };
      if (result.stdout_ref === null || result.stdout_ref === undefined)
        return {
          ok: false,
          code: 'JOINT_BLEND_RESULT_REF_MISSING',
          detail: { role, task_id: taskId, machine_id: machineId },
        };
      const checked = verifyResultRef(result.stdout_ref, {
        kind: 'stdout',
        taskId,
        machineId,
        planSha256: round.plan_sha256 ?? null,
      });
      if (checked.ok !== true) return { ok: false, code: checked.code, detail: { role, ...checked.detail } };
      const materialized = materializeStdoutRef(result.stdout_ref, { sinkRoot });
      if (materialized.ok !== true)
        return {
          ok: false,
          code: materialized.code,
          detail: { role, task_id: taskId, machine_id: machineId, ...materialized.detail },
        };
      return {
        ok: true,
        task_id: taskId,
        machine_id: machineId,
        ref: result.stdout_ref,
        sha256: materialized.sha256,
        bytes: materialized.bytes,
        text: materialized.text,
      };
    };

    const baseDoc = sourceOf(base, 'base');
    if (baseDoc.ok !== true) return baseDoc;
    const variantDocs = [];
    for (const variant of variants) {
      const doc = sourceOf(variant, 'variant');
      if (doc.ok !== true) return doc;
      variantDocs.push(doc);
    }
    const publicSource = (doc) => ({
      task_id: doc.task_id,
      machine_id: doc.machine_id,
      object_id: doc.ref.object_id,
      sha256: doc.sha256,
      bytes: doc.bytes,
    });

    // A task can execute on more than one machine (replicate/split/broadcast). The task id alone
    // is therefore not a unique variant id: two machines under one task would collide and the
    // blend would refuse itself as BLEND_VARIANT_DUPLICATE. Keep the task id for the ordinary
    // one-machine case, and qualify it with the machine only when the same task appears twice.
    const variantTaskCounts = new Map();
    for (const doc of variantDocs)
      variantTaskCounts.set(doc.task_id, (variantTaskCounts.get(doc.task_id) ?? 0) + 1);
    const variantId = (doc) =>
      variantTaskCounts.get(doc.task_id) > 1 ? `${doc.task_id}:${doc.machine_id}` : doc.task_id;
    const variantIds = variantDocs.map(variantId);

    const blended = blendDocuments({
      base: baseDoc.text,
      variants: variantDocs.map((doc, index) => ({ id: variantIds[index], text: doc.text })),
      conflictPolicy: conflictPolicy === 'markers' ? 'markers' : 'fail',
    });
    if (blended.ok !== true) {
      return {
        ok: false,
        code: blended.code ?? 'JOINT_BLEND_FAILED',
        detail: {
          ...(blended.detail ?? {}),
          base: publicSource(baseDoc),
          variants: variantDocs.map(publicSource),
        },
      };
    }

    let finalText = blended.merged_text;
    let complete = blended.complete === true;
    let conflicts = blended.conflicts ?? [];
    if (!complete && Object.keys(resolutions ?? {}).length > 0) {
      const resolved = resolveDocumentConflicts({ blend: blended, resolutions });
      if (resolved.ok !== true) {
        return {
          ok: false,
          code: resolved.code ?? 'JOINT_BLEND_RESOLUTION_FAILED',
          detail: {
            ...(resolved.detail ?? {}),
            conflicts,
            base: publicSource(baseDoc),
            variants: variantDocs.map(publicSource),
          },
        };
      }
      finalText = resolved.merged_text;
      complete = true;
      conflicts = resolved.conflicts ?? [];
    }

    const sourceRefs = [publicSource(baseDoc), ...variantDocs.map(publicSource)];
    if (!complete) {
      return {
        ok: true,
        complete: false,
        merged_text: finalText,
        conflicts,
        merged_sha256: createHash('sha256').update(finalText, 'utf8').digest('hex'),
        source_refs: sourceRefs,
        saved: false,
      };
    }

    const sha = createHash('sha256').update(finalText, 'utf8').digest('hex');
    const dir = join(this.store.stateDir, 'blends');
    mkdirSync(dir, { recursive: true });
    const baseName = `${String(roundId).replace(/[^a-zA-Z0-9_-]/g, '_')}-${String(baseDoc.task_id).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const path = join(dir, baseName + '.txt');
    const tmp = path + '.tmp-' + process.pid + '-' + Date.now().toString(36);
    writeFileSync(tmp, finalText, 'utf8');
    renameSync(tmp, path);

    const record = {
      round_id: roundId,
      task_id: baseDoc.task_id,
      variant_task_ids: [...new Set(variantDocs.map((doc) => doc.task_id))],
      variant_machine_ids: variantDocs.map((doc) => doc.machine_id),
      complete: true,
      conflict_policy: conflictPolicy === 'markers' ? 'markers' : 'fail',
      resolved_conflict_count: Array.isArray(conflicts) ? conflicts.length : 0,
      sha256: sha,
      bytes: Buffer.byteLength(finalText, 'utf8'),
      path,
      source_refs: sourceRefs,
      created_at: Math.floor(this.now()),
    };
    const saved = this.save({
      ...round,
      blends: [...(Array.isArray(round.blends) ? round.blends : []), record],
      updated_at: Math.max(round.updated_at ?? 0, record.created_at),
    });
    if (saved.ok !== true) return saved;
    this.audit('blend.document', saved.round, {
      task_id: baseDoc.task_id,
      variants: record.variant_machine_ids.length,
      sha256: sha,
      conflicts_resolved: record.resolved_conflict_count,
    });
    return {
      ok: true,
      complete: true,
      merged_text: finalText,
      merged_sha256: sha,
      conflicts,
      source_refs: sourceRefs,
      saved: true,
      path,
      round: publicRound(saved.round),
    };
  }

  markDispatched({ roundId, planSha256, dispatchEvidence = null, allowAgentApproval = false }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_MARK_DISPATCHED' };
    if (typeof planSha256 !== 'string' || loaded.round.plan_sha256 !== planSha256)
      return { ok: false, code: 'JOINT_PLAN_MISMATCH' };
    const plan = this.loadPlanFn({ stateDir: this.planStateDir(), planSha: planSha256 });
    if (plan.ok !== true) return plan;
    let trusted = [];
    try {
      const key = this.operatorKeyFn();
      if (key.ok === true) trusted = [key.key_id];
    } catch {
      /* no operator key: gate below stays closed */
    }
    // A PlanB round dispatches the merged final plan, which is a second human decision: the
    // approval that released the analysis plan is not enough. PlanA keeps stage=plan.
    const expectedStage = loaded.round.mode === 'planB' ? 'final' : 'plan';
    const gate = this.approvalGateFn({
      stateDir: this.planStateDir(),
      planSha: planSha256,
      requireSignature: true,
      requireHuman: expectedStage === 'final',
      allowAgentApproval: allowAgentApproval === true,
      expectedStage,
      trustedOperatorKeyIds: trusted,
    });
    if (gate.ok !== true) {
      return {
        ok: false,
        code: 'JOINT_DISPATCH_NOT_APPROVED',
        detail: gate.code,
        approval_detail: gate.detail ?? null,
        expected_stage: expectedStage,
      };
    }
    const running = markRunning({
      round: loaded.round,
      now: this.now(),
      dispatch_evidence: dispatchEvidence,
    });
    if (running.ok !== true) return running;
    const saved = this.save(running.round);
    if (saved.ok !== true) return saved;
    this.audit('round.dispatched', running.round, { plan_sha256: planSha256, approval_stage: expectedStage });
    void this.broadcastRoundState(running.round);
    return { ok: true, round: publicRound(running.round), dispatch_allowed: true };
  }

  async propose({ roundId, text: body, sections, platform = null, state = null, verification = null }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    const round = loaded.round;
    if (round.mode !== 'planB') return { ok: false, code: 'JOINT_MODE_NOT_PLAN_B' };
    if (!round.participants.some((machine) => machine.machine_id === this.machineId))
      return { ok: false, code: 'JOINT_NOT_PARTICIPANT' };
    if (round.judge_machine_id !== null && round.judge_machine_id === this.machineId)
      return { ok: false, code: 'JOINT_JUDGE_CANNOT_PROPOSE', detail: { machine_id: this.machineId } };
    const normalized = normalizeProposal({
      round_id: round.round_id,
      machine_id: this.machineId,
      text: body,
      sections,
      now: this.now(),
      platform,
      state,
      verification,
    });
    if (normalized.ok !== true) return normalized;
    const gate = addProposal({ round, proposal: normalized.proposal, now: this.now() });
    if (gate.ok !== true) return gate;
    // A repeated propose is an idempotent repair path: the first broadcast may have reached
    // only some participants. Reuse the stored proposal, but still put it on the wire again
    // so a receiver that missed the first frame can converge without operator state surgery.
    const reused = gate.reused === true;
    const built = buildFrame({
      round_id: round.round_id,
      from: this.machineId,
      type: FRAME_TYPE.PROPOSAL,
      body: { proposal: normalized.proposal },
      now: this.now(),
    });
    if (built.ok !== true) return built;
    // Persist the proposal before it leaves this machine. A partial P2P failure must not
    // leave the sender as the only machine that does not remember what it just proposed.
    const saved = this.save(gate.round);
    if (saved.ok !== true) return saved;
    if (round.transport === 'relay-control') {
      const published = await this.relayControl.publishProposal(gate.round, normalized.proposal);
      if (published.ok !== true) {
        this.audit('proposal.relay_failed', gate.round, { code: published.code ?? null });
        return {
          ...published,
          saved: true,
          round: publicRound(gate.round),
          proposal: normalized.proposal,
          reused,
        };
      }
      gate.round.relay_seq = published.relay_seq;
      gate.round.relay_prev_sha256 = published.relay_prev_sha256;
      gate.round.relay_offset = published.offset ?? gate.round.relay_offset ?? 0;
      this.rememberRelayManifest(gate.round, published.frame);
      const savedRelay = this.save(gate.round);
      if (savedRelay.ok !== true) return savedRelay;
      this.audit('proposal.received', gate.round, { machine_id: this.machineId });
      return {
        ok: true,
        round: publicRound(gate.round),
        proposal: normalized.proposal,
        reused,
        transport: 'relay-control',
        relay: { seq: gate.round.relay_seq, offset: gate.round.relay_offset },
      };
    }
    if (this.bus === null || typeof this.bus.broadcast !== 'function')
      return {
        ok: false,
        code: 'JOINT_P2P_UNAVAILABLE',
        round: publicRound(gate.round),
        proposal: normalized.proposal,
        saved: true,
      };
    const peers = round.participants.map((machine) => machine.machine_id);
    const sent = await this.bus.broadcast({ peers, frame: built.frame });
    if (sent.ok !== true) {
      this.audit('proposal.p2p_failed', gate.round, { count: gate.round.proposals.length });
      return {
        ok: false,
        code: sent.code,
        detail: { sent: sent.sent ?? [], failed: sent.failed ?? [], delivery: sent.delivery ?? [] },
        saved: true,
        round: publicRound(gate.round),
        proposal: normalized.proposal,
        reused,
      };
    }
    this.audit('proposal.received', gate.round, { machine_id: this.machineId });
    return {
      ok: true,
      round: publicRound(gate.round),
      proposal: normalized.proposal,
      reused,
      p2p: { ok: true, sent: sent.sent, failed: sent.failed, delivery: sent.delivery ?? [] },
    };
  }

  ingestInvite(incoming, peer = null) {
    const existing = this.requireRound(incoming.round_id);
    if (existing.ok === true) return { ok: true, ignored: true, reason: 'round_exists', peer };
    if (existing.code !== 'JOINT_ROUND_NOT_FOUND') return existing;
    const body = incoming.body ?? {};
    // Invite is the version handshake: a 3.8.1 initiator has no `v` here and must not be
    // silently half-understood by a 3.8.2 peer. Refuse the whole round instead.
    if (body.v !== FLEET_JOINT_VERSION)
      return {
        ok: false,
        code: 'JOINT_PROTOCOL_VERSION_MISMATCH',
        detail: { expected: FLEET_JOINT_VERSION, received: body.v ?? null },
      };
    if (body.mode !== undefined && body.mode !== 'planB') return { ok: false, code: 'JOINT_MODE_NOT_PLAN_B' };
    if (!body.initiator || body.initiator.machine_id !== incoming.from)
      return { ok: false, code: 'JOINT_INVITE_INITIATOR_MISMATCH' };
    if (
      !Array.isArray(body.participants) ||
      !body.participants.some((machine) => machine?.machine_id === this.machineId)
    )
      return { ok: false, code: 'JOINT_INVITE_NOT_FOR_ME' };
    const openedAt = Number.isFinite(body.opened_at) ? Math.floor(body.opened_at) : null;
    if (openedAt === null || openedAt > this.now() + 60_000)
      return { ok: false, code: 'JOINT_INVITE_TIME_INVALID' };
    const created = createRound({
      mode: 'planB',
      task: body.task,
      initiator: body.initiator,
      participants: body.participants,
      now: openedAt,
      collab_mode: body.collab?.mode,
      importance: body.collab?.importance,
      strategy: body.collab?.strategy,
      scope: body.collab?.sync?.scope,
      server: body.collab?.sync?.server,
      project_id: body.collab?.sync?.project_id,
      sync_url: body.collab?.sync?.sync_url,
      proposal_window_ms: body.proposal_window_ms,
      score_window_ms: body.score_window_ms,
      judge_machine_id: body.judge_machine_id ?? null,
      merge_policy: body.merge_policy ?? null,
    });
    if (created.ok !== true) return created;
    if (created.round.round_id !== incoming.round_id)
      return { ok: false, code: 'JOINT_INVITE_ROUND_MISMATCH' };
    if (body.proposal_deadline_at !== created.round.proposal_deadline_at)
      return { ok: false, code: 'JOINT_INVITE_DEADLINE_MISMATCH' };
    const saved = this.save(created.round);
    if (saved.ok !== true) return saved;
    this.audit('round.invited', created.round, { initiator: incoming.from });
    return { ok: true, round: publicRound(created.round), accepted: true, peer };
  }

  /**
   * 方案池补拉：只把摘要发给发起机，不把本地缺口的正文再绕一圈。
   *
   * 这条链路完全在 fleet-joint P2P 总线上；relay 的结果通道仍然不承载方案正文。relay 轮次走
   * `proposal_sync_request` / `proposal_sync_page` 控制帧，正文仍然只从 git 内容面取。
   */
  requestProposalSync(round, expectation = round.proposal_expectation) {
    if (round?.transport === 'relay-control') {
      void this.requestRelayProposalSync(round, { expectation }).catch((error) =>
        this.log(`fleet-joint: relay proposal sync request failed: ${String(error?.message ?? error)}`),
      );
      return;
    }
    if (this.bus === null || typeof this.bus.sendTo !== 'function') return;
    const initiator = round?.initiator?.machine_id;
    if (typeof initiator !== 'string' || initiator === '' || initiator === this.machineId) return;
    const built = buildFrame({
      round_id: round.round_id,
      from: this.machineId,
      type: FRAME_TYPE.PROPOSAL_SYNC_REQUEST,
      body: {
        proposal_set_sha256: expectation?.proposal_set_sha256 ?? null,
        have_proposal_ids: round.proposals.map((proposal) => proposal.proposal_id),
        proposal_pool_seq: round.proposal_pool_seq ?? 0,
      },
      now: this.now(),
    });
    if (built.ok !== true) return;
    void this.bus.sendTo(initiator, built.frame).catch(() => {});
  }

  /** 发起机响应补拉：逐份发送，单帧不叠加，避免 4×256KiB 撞 1MiB 上限。 */
  async serveProposalSync(round, requester, haveProposalIds = []) {
    if (round.initiator.machine_id !== this.machineId) return { ok: false, code: 'JOINT_SYNC_NOT_INITIATOR' };
    if (this.bus === null || typeof this.bus.sendTo !== 'function')
      return { ok: false, code: 'JOINT_P2P_UNAVAILABLE' };
    const have = new Set(Array.isArray(haveProposalIds) ? haveProposalIds : []);
    const sent = [];
    for (const proposal of round.proposals) {
      if (have.has(proposal.proposal_id)) continue;
      const built = buildFrame({
        round_id: round.round_id,
        from: this.machineId,
        type: FRAME_TYPE.PROPOSAL,
        body: { proposal },
        now: this.now(),
      });
      if (built.ok !== true) return built;
      const result = await this.bus.sendTo(requester, built.frame);
      sent.push({ proposal_id: proposal.proposal_id, ok: result.ok, code: result.code ?? null });
    }
    return { ok: sent.every((entry) => entry.ok), sent };
  }

  /**
   * v3.9.7: remember the manifest (body + git ref) of a proposal that crossed the relay, so this
   * machine can re-announce it in a `proposal_sync_page` without ever touching proposal text.
   */
  rememberRelayManifest(round, frame) {
    if (frame?.type !== 'proposal_manifest') return;
    const body = frame.body;
    if (body === null || typeof body !== 'object' || typeof body.proposal_id !== 'string') return;
    const ref = Array.isArray(frame.refs) ? frame.refs[body.ref] ?? null : null;
    if (ref === null || typeof ref !== 'object') return;
    const next = { ...(round.relay_proposal_manifests ?? {}) };
    next[body.proposal_id] = { body, ref };
    round.relay_proposal_manifests = next;
  }

  /**
   * v3.9.7: relay-mode proposal backfill. The request carries ids and a cursor only; the initiator
   * answers with manifest pages and the content still comes from the git content plane.
   */
  async requestRelayProposalSync(round, { expectation = null, cursor = null } = {}) {
    if (this.relayControl === null || this.relayControl.available !== true) {
      return { ok: false, code: 'JOINT_RELAY_UNAVAILABLE' };
    }
    const digest = expectation?.proposal_set_sha256 ?? round?.proposal_expectation?.proposal_set_sha256 ?? null;
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      return { ok: false, code: 'JOINT_PROPOSAL_SET_SHA_INVALID' };
    }
    const start = Number.isSafeInteger(cursor)
      ? cursor
      : (Number.isSafeInteger(round?.relay_sync_cursor) ? round.relay_sync_cursor : 0);
    const published = await this.relayControl.publishProposalSyncRequest(round, {
      haveProposalIds: (Array.isArray(round?.proposals) ? round.proposals : []).map((proposal) => proposal.proposal_id),
      cursor: start,
      proposalSetSha256: digest,
      to: round?.initiator?.machine_id ?? '*',
    });
    if (published.ok !== true) return published;
    round.relay_seq = published.relay_seq;
    round.relay_prev_sha256 = published.relay_prev_sha256;
    round.relay_offset = published.offset ?? round.relay_offset ?? null;
    round.relay_sync_cursor = start;
    round.relay_sync_done = false;
    this.save(round);
    this.audit('proposal.sync_requested.relay', round, { cursor: start, have: round.proposals?.length ?? 0 });
    return published;
  }

  /**
   * v3.9.7: initiator side of the relay backfill. One page of at most 8 manifests per frame; an
   * empty page with an unchanged cursor is the "nothing left" signal.
   */
  async serveRelayProposalSync(round, requester, { haveProposalIds = [], cursor = 0 } = {}) {
    if (round?.initiator?.machine_id !== this.machineId) return { ok: false, code: 'JOINT_SYNC_NOT_INITIATOR' };
    if (this.relayControl === null || this.relayControl.available !== true) {
      return { ok: false, code: 'JOINT_RELAY_UNAVAILABLE' };
    }
    const have = new Set((Array.isArray(haveProposalIds) ? haveProposalIds : []).map((id) => String(id)));
    const manifests = round.relay_proposal_manifests ?? {};
    const ordered = (Array.isArray(round.proposals) ? round.proposals : [])
      .map((proposal) => String(proposal.proposal_id))
      .sort((left, right) => left.localeCompare(right))
      .filter((id) => !have.has(id) && manifests[id] !== undefined);
    const start = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
    const items = ordered.slice(start, start + 8).map((id) => manifests[id]);
    const setSha256 = proposalSetSha256(round.proposals);
    if (typeof setSha256 !== 'string') return { ok: false, code: 'JOINT_PROPOSAL_SET_SHA_INVALID' };
    const published = await this.relayControl.publishProposalSyncPage(round, {
      items,
      nextCursor: start + items.length,
      setSha256,
      to: requester,
    });
    if (published.ok !== true) return published;
    round.relay_seq = published.relay_seq;
    round.relay_prev_sha256 = published.relay_prev_sha256;
    round.relay_offset = published.offset ?? round.relay_offset ?? null;
    this.save(round);
    this.audit('proposal.sync_served.relay', round, {
      requester,
      cursor: start,
      sent: items.length,
      next_cursor: start + items.length,
    });
    return { ok: true, sent: items.length, next_cursor: start + items.length };
  }

  /**
   * v3.9.4: consume one signed relay control frame. The relay authenticated the sender and
   * persisted the chain; this method only turns the control metadata back into local state and
   * fetches the referenced content from git. It never accepts content embedded in a frame.
   */
  async ingestRelayFrame(frame) {
    const parsed = typeof frame === 'string' ? parseRelayFrame(frame) : { ok: true, frame };
    if (parsed.ok !== true) return parsed;
    const incoming = parsed.frame;
    if (incoming.from === this.machineId) return { ok: true, ignored: true, reason: 'self' };
    if (this.relayControl === null || this.relayControl.available !== true)
      return { ok: false, code: 'JOINT_RELAY_UNAVAILABLE' };
    if (incoming.type === 'round_open') {
      const verifiedOpen = this.verifyIncomingRelayFrame(incoming);
      if (verifiedOpen.ok !== true) return verifiedOpen;
      return this.ingestRelayRoundOpen(incoming);
    }
    const loaded = this.requireRound(incoming.round_id);
    if (loaded.ok !== true) return loaded;
    const round = loaded.round;
    // A sender outside the round is refused for what it is. Only then verify the signature, before
    // any local state is touched: a frame rewritten after signing must not move a tally, adopt a
    // plan or change a round status.
    if (!round.participants.some((machine) => machine.machine_id === incoming.from))
      return { ok: false, code: 'JOINT_FRAME_SENDER_NOT_PARTICIPANT' };
    const verified = this.verifyIncomingRelayFrame(incoming);
    if (verified.ok !== true) return verified;
    if (incoming.type === 'proposal_manifest') {
      const content = await this.relayControl.readContent(incoming, {
        kind: 'proposal',
        id: incoming.body.proposal_id,
      });
      if (content.ok !== true) return content;
      const manifestCheck = this.checkRelayContentManifest(incoming, content.content);
      if (manifestCheck.ok !== true) return manifestCheck;
      const payload = content.content.payload ?? {};
      const proposal = {
        proposal_id: incoming.body.proposal_id,
        machine_id: incoming.from,
        sections: Array.isArray(payload.sections) ? payload.sections : [],
        platform: payload.platform ?? null,
        state: payload.state ?? null,
      };
      const checked = validateReceivedProposal({ round, proposal, now: this.now() });
      if (checked.ok !== true) return checked;
      const synth = buildFrame({
        round_id: incoming.round_id,
        from: incoming.from,
        type: FRAME_TYPE.PROPOSAL,
        body: { proposal: checked.proposal },
        now: this.now(),
      });
      if (synth.ok !== true) return synth;
      const applied = await this.ingestFrame(synth.frame, incoming.from);
      if (applied.ok !== true) return applied;
      const latest = this.requireRound(incoming.round_id);
      if (latest.ok === true) {
        this.rememberRelayManifest(latest.round, incoming);
        this.save(latest.round);
      }
      return applied;
    }
    if (incoming.type === 'proposal_sync_request') {
      // The request is addressed to the initiator; every other participant must let it pass
      // without stalling its own pull loop.
      if (round.initiator?.machine_id !== this.machineId) {
        return { ok: true, ignored: true, reason: 'not_initiator' };
      }
      const served = await this.serveRelayProposalSync(round, incoming.from, {
        haveProposalIds: incoming.body.have_proposal_ids,
        cursor: incoming.body.cursor,
      });
      if (served.ok !== true) return served;
      return { ok: true, accepted: false, sync_served: true, sent: served.sent };
    }
    if (incoming.type === 'proposal_sync_page') {
      if (incoming.to !== '*' && incoming.to !== this.machineId) {
        return { ok: true, ignored: true, reason: 'not_for_me' };
      }
      const items = Array.isArray(incoming.body.items) ? incoming.body.items : [];
      const appliedIds = [];
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        const ref = Array.isArray(incoming.refs) ? incoming.refs[item?.ref] : null;
        if (ref === null || ref === undefined) {
          return { ok: false, code: 'JOINT_CONTENT_REF_MISSING', detail: { index } };
        }
        // The page may only re-announce a blob that lives in the named author's own ref.
        const owner = String(ref.ref ?? '').split('/').pop();
        if (owner !== item.author_machine_id) {
          return { ok: false, code: 'JOINT_CONTENT_REF_INVALID', detail: { index, owner, author: item.author_machine_id } };
        }
        const content = await this.relayControl.readRef(ref, {
          roundId: incoming.round_id,
          kind: 'proposal',
          id: item.proposal_id,
        });
        if (content.ok !== true) return content;
        const payload = content.content.payload ?? {};
        const current = this.requireRound(incoming.round_id);
        if (current.ok !== true) return current;
        const proposal = {
          proposal_id: item.proposal_id,
          machine_id: item.author_machine_id,
          sections: Array.isArray(payload.sections) ? payload.sections : [],
          platform: payload.platform ?? null,
          state: payload.state ?? null,
        };
        const checked = validateReceivedProposal({ round: current.round, proposal, now: this.now() });
        if (checked.ok !== true) return checked;
        const synth = buildFrame({
          round_id: incoming.round_id,
          from: item.author_machine_id,
          type: FRAME_TYPE.PROPOSAL,
          body: { proposal: checked.proposal },
          now: this.now(),
        });
        if (synth.ok !== true) return synth;
        const applied = await this.ingestFrame(synth.frame, item.author_machine_id);
        if (applied.ok !== true) return applied;
        appliedIds.push(item.proposal_id);
      }
      const latest = this.requireRound(incoming.round_id);
      if (latest.ok !== true) return latest;
      const requested = Number.isSafeInteger(latest.round.relay_sync_cursor) ? latest.round.relay_sync_cursor : 0;
      const nextCursor = Number.isSafeInteger(incoming.body.next_cursor) ? incoming.body.next_cursor : requested;
      const more = items.length > 0 && nextCursor > requested;
      latest.round.relay_sync_cursor = more ? nextCursor : requested;
      latest.round.relay_sync_done = more !== true;
      this.save(latest.round);
      this.audit(more ? 'proposal.sync_page.relay' : 'proposal.sync_complete.relay', latest.round, {
        applied: appliedIds.length,
        next_cursor: nextCursor,
        more,
      });
      if (more) {
        void this.requestRelayProposalSync(latest.round, { cursor: nextCursor }).catch((error) =>
          this.log(`fleet-joint: relay proposal sync follow-up failed: ${String(error?.message ?? error)}`),
        );
      }
      return { ok: true, accepted: appliedIds.length > 0, sync_page: { applied: appliedIds.length, next_cursor: nextCursor, more } };
    }
    if (incoming.type === 'ballot' || incoming.type === 'refine_ballot') {
      // v3.9.9: a ballot may arrive as pages. Pages are accumulated on the round and only become a
      // ballot once every page is present and the reassembled items hash to the declared digest.
      const stage = incoming.type === 'refine_ballot' ? 'refine' : 'initial';
      const accepted = acceptBallotPage({
        round,
        from: incoming.from,
        stage,
        body: incoming.body ?? {},
        now: this.now(),
      });
      if (accepted.ok !== true) {
        // A hash mismatch invalidates every page of that ballot; persisting the cleared table stops
        // the next retry from assembling the same bad ballot.
        if (accepted.detail?.round) this.save(accepted.detail.round);
        return accepted;
      }
      if (accepted.complete !== true) {
        const savedPage = this.save(accepted.round);
        if (savedPage.ok !== true) return savedPage;
        this.audit('ballot.page.received', accepted.round, {
          ballot_id: accepted.ballot_id,
          pages: accepted.pages,
          waiting_for: accepted.waiting_for,
          via: 'relay',
        });
        return {
          ok: true,
          accepted: false,
          ballot_page: {
            ballot_id: accepted.ballot_id,
            pages: accepted.pages,
            waiting_for: accepted.waiting_for,
          },
        };
      }
      // `addBallot` takes a map keyed by id. The wire items are a list because each one also carries
      // a verdict and a reason code for the audit trail, and `validateScores` refuses those fields on
      // a score: only the total and the dimensions belong in the ballot this machine stores.
      const scores = {};
      for (const item of (Array.isArray(accepted.items) ? accepted.items : [])) {
        const id = item?.proposal_id ?? item?.candidate_id ?? null;
        if (typeof id !== 'string' || id === '') continue;
        scores[id] = item.dimensions === undefined || item.dimensions === null
          ? { total: item.total }
          : { total: item.total, dimensions: item.dimensions };
      }
      const synth = buildFrame({
        round_id: incoming.round_id,
        from: incoming.from,
        type: incoming.type === 'refine_ballot' ? FRAME_TYPE.REFINE_BALLOT : FRAME_TYPE.BALLOT,
        body: { scores, advisory: false },
        now: this.now(),
      });
      if (synth.ok !== true) return synth;
      const applied = await this.ingestFrame(synth.frame, incoming.from);
      if (applied.ok !== true) return applied;
      // The pages did their job; drop them so an applied ballot is not also an "incomplete" one.
      const latestBallot = this.requireRound(incoming.round_id);
      if (latestBallot.ok === true) {
        const cleared = clearBallotPages({
          round: latestBallot.round,
          stage,
          from: incoming.from,
          ballotId: accepted.ballot_id,
        });
        if (cleared.cleared === true) this.save(cleared.round);
      }
      if (accepted.pages > 1) {
        this.audit('ballot.pages.assembled', latestBallot.ok === true ? latestBallot.round : round, {
          ballot_id: accepted.ballot_id,
          pages: accepted.pages,
          items: scores.length,
        });
      }
      return applied;
    }
    if (incoming.type === 'scoring_open') {
      const synth = buildFrame({
        round_id: incoming.round_id,
        from: incoming.from,
        type: FRAME_TYPE.SCORING_OPEN,
        body: {
          proposals: round.proposals.length,
          proposal_set_sha256: incoming.body.proposal_set_sha256,
          gate: null,
        },
        now: this.now(),
      });
      if (synth.ok !== true) return synth;
      return this.ingestFrame(synth.frame, incoming.from);
    }
    if (incoming.type === 'refine_open') {
      const built = buildRefineCandidates({ round });
      if (built.ok !== true) return built;
      const wanted = new Set(Array.isArray(incoming.body.candidate_ids) ? incoming.body.candidate_ids : []);
      const candidates = built.candidates.filter((candidate) => wanted.has(candidate.candidate_id));
      const applied = applyReceivedRefineOpen({
        round,
        from: incoming.from,
        candidates,
        now: this.now(),
      });
      if (applied.ok !== true) return applied;
      const saved = this.save(applied.round);
      if (saved.ok !== true) return saved;
      this.audit('refine.open.received', applied.round, { candidates: candidates.length, via: 'relay' });
      return { ok: true, round: publicRound(applied.round), accepted: true };
    }
    if (incoming.type === 'report_manifest') {
      const content = await this.relayControl.readContent(incoming, {
        kind: 'report',
        id: incoming.body.report_id,
      });
      if (content.ok !== true) {
        // The manifest framed but the content plane did not serve it. Say so instead of staying
        // silent: an author that hears nothing cannot distinguish "still fetching" from "lost".
        await this.ackReport(round, incoming, 'content_missing');
        return content;
      }
      const payload = content.content.payload ?? {};
      const synth = buildFrame({
        round_id: incoming.round_id,
        from: incoming.from,
        type: FRAME_TYPE.REPORT,
        body: {
          step_id: incoming.body.step_id === 'round' ? null : incoming.body.step_id,
          status: incoming.body.status,
          percent: incoming.body.percent,
          summary: payload.summary ?? null,
        },
        now: this.now(),
      });
      if (synth.ok !== true) return synth;
      const appliedReport = await this.ingestFrame(synth.frame, incoming.from);
      if (appliedReport.ok === true) await this.ackReport(round, incoming, 'received');
      return appliedReport;
    }
    if (incoming.type === 'report_ack') {
      const applied = applyReceivedReportAck({
        round,
        from: incoming.from,
        body: incoming.body ?? {},
        now: this.now(),
      });
      if (applied.ok !== true) return applied;
      if (applied.reused === true) return { ok: true, accepted: false, reused: true, report_ack: applied.ack };
      const savedAck = this.save(applied.round);
      if (savedAck.ok !== true) return savedAck;
      this.audit('report.ack.received', applied.round, {
        report_id: incoming.body?.report_id ?? null,
        ack: applied.ack?.ack ?? null,
        via: 'relay',
      });
      return { ok: true, accepted: true, report_ack: applied.ack };
    }
    if (incoming.type === 'merge_ready') {
      // v3.9.9: the announcement is checked against THIS machine's approval before anything is
      // recorded. A merge announced under someone else's approval is not an announcement this
      // machine can act on, and storing it would let the later result appear authorised.
      const local = this.localMergeApproval(round);
      if (local.ok !== true) return local;
      const applied = applyReceivedMergeReady({
        round,
        from: incoming.from,
        body: incoming.body ?? {},
        localApproval: local.approval,
        now: this.now(),
      });
      if (applied.ok !== true) return applied;
      if (applied.reused === true) return { ok: true, accepted: false, reused: true, merge_ready: applied.merge_ready };
      const savedReady = this.save(applied.round);
      if (savedReady.ok !== true) return savedReady;
      this.audit('merge.ready.received', applied.round, {
        merge_id: applied.merge_ready?.merge_id ?? null,
        approval_sha256: applied.merge_ready?.approval_sha256 ?? null,
        via: 'relay',
      });
      return { ok: true, accepted: true, merge_ready: applied.merge_ready };
    }
    if (incoming.type === 'merge_result') {
      const applied = applyReceivedMergeResult({
        round,
        from: incoming.from,
        body: incoming.body ?? {},
        now: this.now(),
      });
      if (applied.ok !== true) return applied;
      if (applied.reused === true) return { ok: true, accepted: false, reused: true, merge_result: applied.merge_result };
      const savedResult = this.save(applied.round);
      if (savedResult.ok !== true) return savedResult;
      this.audit('merge.result.received', applied.round, {
        merge_id: applied.merge_result?.merge_id ?? null,
        status: applied.merge_result?.status ?? null,
        via: 'relay',
      });
      return { ok: true, accepted: true, merge_result: applied.merge_result };
    }
    if (incoming.type === 'heartbeat') {
      // A lease, not a progress report. It is recorded and never moves round.status.
      const applied = applyReceivedHeartbeat({
        round,
        from: incoming.from,
        body: incoming.body ?? {},
        now: this.now(),
      });
      if (applied.ok !== true) return applied;
      if (applied.reused === true) return { ok: true, accepted: false, reused: true };
      const savedBeat = this.save(applied.round);
      if (savedBeat.ok !== true) return savedBeat;
      return { ok: true, accepted: true, heartbeat: applied.heartbeat };
    }
    if (incoming.type === 'tally') {
      const applied = applyReceivedTallySummary({ round, from: incoming.from, tally: incoming.body ?? {}, now: this.now() });
      if (applied.ok !== true) return applied;
      const saved = this.save(applied.round);
      if (saved.ok !== true) return saved;
      this.audit('tally.received', applied.round, { via: 'relay', ballots: applied.round.relay_tally?.ballots ?? null });
      return { ok: true, round: publicRound(applied.round), accepted: true };
    }
    if (incoming.type === 'refine_tally') {
      const applied = applyReceivedRefineTallySummary({ round, from: incoming.from, refine_tally: incoming.body ?? {}, now: this.now() });
      if (applied.ok !== true) return applied;
      const saved = this.save(applied.round);
      if (saved.ok !== true) return saved;
      this.audit('refine.tally.received', applied.round, { via: 'relay' });
      return { ok: true, round: publicRound(applied.round), accepted: true };
    }
    if (incoming.type === 'abort') {
      const applied = applyReceivedAbort({
        round,
        from: incoming.from,
        reason_code: incoming.body?.reason_code,
        error_code: incoming.body?.error_code ?? null,
        now: this.now(),
      });
      if (applied.ok !== true) return applied;
      const saved = this.save(applied.round);
      if (saved.ok !== true) return saved;
      this.audit('round.aborted.received', applied.round, { via: 'relay', reason: incoming.body?.reason ?? null });
      return { ok: true, round: publicRound(applied.round), accepted: true };
    }
    if (incoming.type === 'close') {
      // v3.9.9: the close declares who never voted. This machine holds its own ballots, so it can
      // contradict a close that lists a machine whose ballot it already has -- that close counted an
      // incomplete vote. Checked before anything is fetched or applied: a contradictory close is
      // refused without side effects. The reverse (the closer saw votes this machine lacks) is
      // delivery lag and is only recorded.
      const missingCheck = checkCloseMissingMachines({
        round,
        declared: Array.isArray(incoming.body?.missing_machines) ? incoming.body.missing_machines : [],
      });
      if (missingCheck.ok !== true) return missingCheck;
      // v3.9.8: the close frame is bound to BOTH hashes. The final plan's canonical hash proves the
      // plan bytes; the control projection's state hash proves the round the plan was closed from.
      // Either mismatch refuses the close instead of recording a state this machine cannot justify.
      let finalPlan = null;
      if (Array.isArray(incoming.refs) && incoming.refs.length > 0 && incoming.body?.final_plan_ref !== null) {
        const content = await this.relayControl.readContent(incoming, { kind: 'final_plan', id: 'final_plan' });
        if (content.ok !== true) return content;
        finalPlan = content.content.payload ?? null;
      }
      const applied = applyRelayClose({
        round,
        from: incoming.from,
        status: incoming.body?.status,
        winner_proposal_id: incoming.body?.winner_proposal_id ?? null,
        final_plan: finalPlan,
        final_plan_sha256: incoming.body?.final_plan_sha256,
        state_sha256: incoming.body?.state_sha256,
        now: this.now(),
      });
      if (applied.ok !== true) return applied;
      // v3.9.9: the close declares who never voted. This machine holds its own ballots, so it can
      // contradict a close that lists a machine whose ballot it already has -- that close counted an
      // incomplete vote. The reverse (the closer saw votes this machine lacks) is delivery lag.
      applied.round.relay_close_outcome = {
        ...roundOutcome({ round: applied.round }),
        declared_missing: (incoming.body?.missing_machines ?? []).slice(0, 16),
        lagging: missingCheck.lagging,
      };
      const saved = this.save(applied.round);
      if (saved.ok !== true) return saved;
      this.audit('round.closed.received', applied.round, {
        via: 'relay',
        state_sha256: incoming.body?.state_sha256 ?? null,
        final_plan_sha256: incoming.body?.final_plan_sha256 ?? null,
        verdict: applied.round.relay_close_outcome.verdict,
        missing_machines: applied.round.relay_close_outcome.missing_machines,
      });
      return {
        ok: true,
        round: publicRound(applied.round),
        accepted: true,
        close_outcome: applied.round.relay_close_outcome,
      };
    }
    if (incoming.type === 'round_state_manifest') {
      // The projection is advisory metadata; the local round remains authoritative for content and
      // approval state. Only a terminal status is adopted. v3.9.8: the field is `round_status` --
      // the publisher never wrote `status`, so the old consumer never saw a terminal projection.
      const projection = incoming.body ?? {};
      const terminal = projection.round_status === ROUND_STATUS.CLOSED || projection.round_status === ROUND_STATUS.RELEASE_READY;
      if (terminal && round.status !== ROUND_STATUS.CLOSED && round.status !== ROUND_STATUS.RELEASE_READY) {
        // Recompute the projection for the DECLARED status: the publisher is already terminal and
        // this machine is not, so hashing the local status would never match by construction. A
        // mismatch only means the projection is not adopted -- it is advisory metadata, and the
        // close frame is the frame that actually gates a close on both hashes. Refusing the frame
        // here would stall the whole pull loop on metadata.
        const expected = stateSha256For(round, { status: projection.round_status });
        if (typeof projection.state_sha256 === 'string' && projection.state_sha256 !== expected) {
          this.audit('relay.projection_mismatch', round, { round_status: projection.round_status, round_id: round.round_id });
          return { ok: true, ignored: true, reason: 'projection_state_mismatch' };
        }
        const next = { ...round, status: projection.round_status, closed_at: this.now(), updated_at: this.now() };
        const saved = this.save(next);
        if (saved.ok !== true) return saved;
        return { ok: true, round: publicRound(next), accepted: true };
      }
      return { ok: true, ignored: true, reason: 'projection_only' };
    }
    return { ok: true, ignored: true, reason: 'unsupported_control_frame', type: incoming.type };
  }

  async ingestRelayRoundOpen(incoming) {
    const existing = this.requireRound(incoming.round_id);
    if (existing.ok === true) return { ok: true, ignored: true, reason: 'round_exists' };
    if (existing.code !== 'JOINT_ROUND_NOT_FOUND') return existing;
    const body = incoming.body ?? {};
    if (body.content_plane !== 'git') return { ok: false, code: 'JOINT_CONTENT_PLANE_UNAVAILABLE' };
    if (!Array.isArray(body.participants) || !body.participants.some((machine) => machine?.machine_id === this.machineId))
      return { ok: false, code: 'JOINT_INVITE_NOT_FOR_ME' };
    const policyContent = await this.relayControl.readContent(incoming, { kind: 'policy', id: 'policy' });
    if (policyContent.ok !== true) return policyContent;
    const policy = policyContent.content.payload ?? {};
    const created = createRound({
      mode: 'planB',
      task: policy.task,
      initiator: { machine_id: incoming.from, name: incoming.from.slice(0, 24) },
      participants: body.participants,
      now: incoming.ts,
      collab_mode: policy.collab?.mode,
      importance: policy.collab?.importance,
      strategy: policy.collab?.strategy,
      scope: policy.collab?.sync?.scope,
      server: policy.collab?.sync?.server,
      project_id: policy.collab?.sync?.project_id ?? body.project_id,
      sync_url: policy.collab?.sync?.sync_url,
      proposal_window_ms: policy.proposal_window_ms,
      score_window_ms: policy.score_window_ms,
      judge_machine_id: body.judge_machine_id ?? null,
      merge_policy: policy.merge_policy ?? null,
    });
    if (created.ok !== true) return created;
    if (created.round.round_id !== incoming.round_id)
      return { ok: false, code: 'JOINT_INVITE_ROUND_MISMATCH' };
    created.round.transport = 'relay-control';
    created.round.relay_id = body.relay_id ?? this.relayControl.relayId;
    created.round.relay_seq = 0;
    created.round.relay_prev_sha256 = null;
    created.round.content_repo = body.content_repo ?? null;
    if (Number.isFinite(body.proposal_deadline_at))
      created.round.proposal_deadline_at = body.proposal_deadline_at;
    const saved = this.save(created.round);
    if (saved.ok !== true) return saved;
    this.audit('round.invited.relay', created.round, { initiator: incoming.from });
    return { ok: true, round: publicRound(created.round), accepted: true };
  }

  /**
   * Pull every relay-visible PlanB round and ingest frames newer than the local cursor.
   *
   * v3.9.7 semantics:
   * - `since` is exclusive and lives in the round's own offset base; the base comes from `/head`
   *   and is stored next to the cursor. A cursor whose base cannot be established is never guessed:
   *   the round stops instead of reading a 0-based watermark against a 1-based log.
   * - the loop pages until `has_more === false`, so no frame is left behind a page boundary.
   * - a frame that fails the per-sender chain check or the ingest stops the round at that offset.
   *   The cursor never advances past a failed frame, so the next tick retries the same offset.
   */
  async syncRelayRounds({ roundId = null } = {}) {
    if (this.relayControl === null || this.relayControl.available !== true)
      return { ok: true, skipped: true, reason: 'relay_unavailable' };
    const bus = this.relayControl.bus;
    let ids = [];
    if (roundId !== null) ids = [String(roundId)];
    else {
      const listed = await bus.listRounds();
      if (listed.ok !== true) return listed;
      ids = (Array.isArray(listed.rounds) ? listed.rounds : []).map((round) => round.round_id).filter(Boolean);
    }
    const applied = [];
    const stopped = [];
    for (const id of ids) {
      let local = this.requireRound(id);
      if (local.ok !== true) {
        const head = await bus.head(id);
        if (head.ok !== true) continue;
        this.rememberRelayMemberKeys(head);
        const base = Number.isSafeInteger(head.offset_base) ? head.offset_base : 0;
        // The first frame is the opening manifest; ingest it before anything else.
        const first = await bus.read(id, { since: base - 1, limit: 1 });
        if (first.ok !== true) continue;
        const opening = Array.isArray(first.frames) ? first.frames[0] : null;
        if (opening === null) continue;
        const ingested = await this.ingestRelayFrame(opening.frame);
        if (ingested.ok !== true) continue;
        local = this.requireRound(id);
        if (local.ok !== true) continue;
        local.round.relay_cursor_base = base;
        this.save(local.round);
      }
      const head = await bus.head(id);
      if (head.ok !== true) continue;
      this.rememberRelayMemberKeys(head);
      const base = Number.isSafeInteger(head.offset_base) ? head.offset_base : 0;
      const storedBase = Number.isSafeInteger(local.round.relay_cursor_base) ? local.round.relay_cursor_base : null;
      const hasCursor = Number.isSafeInteger(local.round.relay_cursor);
      if (storedBase === null && hasCursor && base !== 0) {
        this.audit('relay.cursor_base_unknown', local.round, { cursor: local.round.relay_cursor, offset_base: base });
        stopped.push({ round_id: id, code: 'JOINT_RELAY_CURSOR_BASE_UNKNOWN' });
        continue;
      }
      if (storedBase !== null && storedBase !== base) {
        this.audit('relay.cursor_base_mismatch', local.round, { stored: storedBase, offset_base: base });
        stopped.push({ round_id: id, code: 'JOINT_RELAY_CURSOR_BASE_MISMATCH' });
        continue;
      }
      const fromStart = hasCursor !== true || local.round.relay_cursor < base;
      let cursor = hasCursor ? Math.max(local.round.relay_cursor, base - 1) : base - 1;
      const senderHeads = { ...(local.round.relay_sender_heads ?? {}) };
      let ackFrame = null;
      let stop = null;
      for (let page = 0; page < 64; page += 1) {
        const pageSince = cursor;
        const read = await bus.read(id, { since: pageSince, limit: 128 });
        if (read.ok !== true) {
          stop = { code: read.code ?? 'JOINT_RELAY_READ_FAILED', offset: cursor };
          break;
        }
        this.rememberRelayMemberKeys(read);
        const frames = Array.isArray(read.frames) ? read.frames : [];
        if (frames.length === 0) break;
        for (const entry of frames) {
          if (!Number.isSafeInteger(entry?.offset) || entry.offset <= cursor) {
            stop = { code: 'JOINT_RELAY_FRAME_INVALID', offset: entry?.offset ?? null };
            break;
          }
          const frame = entry.frame;
          const chain = this.checkRelayChain(senderHeads, frame, { fromStart });
          if (chain.ok !== true) {
            this.audit('relay.chain_gap', local.round, {
              offset: entry.offset,
              from: frame?.from ?? null,
              code: chain.code,
              detail: chain.detail ?? null,
            });
            stop = { code: chain.code, offset: entry.offset, detail: chain.detail ?? null };
            break;
          }
          const ingested = await this.ingestRelayFrame(frame);
          if (ingested.ok !== true) {
            this.audit('relay.frame_rejected', local.round, {
              offset: entry.offset,
              type: frame?.type ?? null,
              code: ingested.code ?? null,
            });
            stop = { code: ingested.code ?? 'JOINT_RELAY_FRAME_REJECTED', offset: entry.offset };
            break;
          }
          if (frame?.from !== this.machineId) {
            senderHeads[frame.from] = { seq: frame.seq, sha256: frameSha256(frame) };
          }
          cursor = entry.offset;
          ackFrame = frame;
          applied.push({ round_id: id, offset: entry.offset, type: frame?.type ?? null });
        }
        if (stop !== null) break;
        if (read.has_more !== true) break;
        // Progress is measured against the watermark this page was requested with: a page that
        // returns nothing new is a history gap, not a reason to spin.
        const nextOffset = Number.isSafeInteger(read.next_offset) ? read.next_offset : cursor;
        if (nextOffset <= pageSince) {
          stop = { code: 'JOINT_RELAY_HISTORY_GAP', offset: pageSince };
          break;
        }
      }
      const current = this.requireRound(id);
      if (current.ok === true) {
        current.round.relay_cursor = cursor;
        current.round.relay_cursor_base = base;
        current.round.relay_sender_heads = senderHeads;
        this.save(current.round);
      }
      if (ackFrame !== null && cursor >= base) await bus.ack(id, cursor, frameSha256(ackFrame));
      // v3.9.9: a lease per round, not per tick. Peers use it to tell "still pulling" from "gone";
      // it is throttled because a heartbeat on every supervisor tick would fill the round's log
      // faster than the work it describes.
      if (current.ok === true) await this.leaseIfDue(current.round);
      if (stop !== null) {
        this.audit('relay.sync_stopped', local.round, { code: stop.code, offset: stop.offset ?? null });
        stopped.push({ round_id: id, ...stop });
      }
    }
    return { ok: true, applied, stopped };
  }

  /**
   * v3.9.8: re-derive the proposal text the manifest committed to and compare hashes. The manifest
   * hash covers `## title\ncontent` sections joined by a blank line, so a blob that does not match
   * its own manifest is rejected before it can become a local proposal. A manifest that declares no
   * hash is left to the ordinary proposal validation below.
   */
  checkRelayContentManifest(frame, content) {
    const declared = frame?.body?.content_sha256;
    if (typeof declared !== 'string' || declared === '') return { ok: true };
    const payload = content?.payload ?? {};
    const text = (Array.isArray(payload.sections) ? payload.sections : [])
      .map((section) => `## ${String(section?.title ?? '')}\n${String(section?.content ?? '')}`)
      .join('\n\n');
    const actual = createHash('sha256').update(text, 'utf8').digest('hex');
    if (actual !== declared) {
      return {
        ok: false,
        code: 'JOINT_RELAY_CONTENT_HASH_MISMATCH',
        detail: { proposal_id: frame?.body?.proposal_id ?? null, declared, actual },
      };
    }
    return { ok: true };
  }

  /**
   * v3.9.8: learn the participants' registered public keys from a relay response. Keys are pinned
   * on first sight; a relay that later serves a DIFFERENT key for the same machine is recorded as a
   * conflict and every subsequent frame from that machine is refused.
   */
  rememberRelayMemberKeys(payload) {
    const keys = Array.isArray(payload?.member_keys) ? payload.member_keys : [];
    for (const entry of keys) {
      if (typeof entry?.device_id !== 'string' || entry.device_id === '') continue;
      if (typeof entry?.public_key !== 'string' || entry.public_key === '') continue;
      const known = this.relayMemberKeys.get(entry.device_id);
      if (known !== undefined && known !== entry.public_key) {
        this.relayKeyConflicts.add(entry.device_id);
        continue;
      }
      this.relayMemberKeys.set(entry.device_id, entry.public_key);
    }
  }

  /**
   * v3.9.9: carry a publish's chain progress back onto the round.
   *
   * Every relay frame advances the author's per-machine chain. A publisher that does not persist
   * the new `relay_seq` would reuse a sequence number on the next frame, and the relay would reject
   * the chain. Centralising it keeps the newly added control frames from drifting apart.
   */
  applyRelayPublish(round, published) {
    if (published?.ok !== true) return round;
    if (Number.isSafeInteger(published.relay_seq)) round.relay_seq = published.relay_seq;
    if (typeof published.relay_prev_sha256 === 'string') round.relay_prev_sha256 = published.relay_prev_sha256;
    if (Number.isSafeInteger(published.offset)) round.relay_offset = published.offset;
    return round;
  }

  /**
   * v3.9.9: acknowledge a report manifest, once.
   *
   * The ack is deduplicated against `relay_report_ack_sent`, because the pull loop re-reads a frame
   * whenever a later frame in the same page fails, and re-publishing the same ack every retry would
   * fill the round's log with noise. A failed ack never fails the report ingestion: the report is
   * already durable, and the author can see the report landed by its own tally.
   */
  async ackReport(round, frame, ack) {
    if (this.relayControl === null || this.relayControl.available !== true) return { ok: true, skipped: 'relay_unavailable' };
    const reportId = frame?.body?.report_id;
    if (typeof reportId !== 'string' || reportId === '') return { ok: true, skipped: 'no_report_id' };
    try {
      const current = this.requireRound(frame.round_id);
      if (current.ok !== true) return { ok: true, skipped: 'round_missing' };
      const sent = (current.round.relay_report_ack_sent ?? {})[reportId] ?? null;
      if (sent === ack) return { ok: true, reused: true, ack };
      const published = await this.relayControl.publishReportAck(current.round, {
        reportId,
        ack,
        offset: Number.isSafeInteger(current.round.relay_offset) ? current.round.relay_offset : 0,
      });
      if (published.ok !== true) {
        this.audit('report.ack.relay_failed', current.round, { report_id: reportId, ack, code: published.code ?? null });
        return { ok: false, code: published.code ?? 'JOINT_RELAY_UNAVAILABLE', detail: published.detail ?? null };
      }
      this.applyRelayPublish(current.round, published);
      current.round.relay_report_ack_sent = { ...(current.round.relay_report_ack_sent ?? {}), [reportId]: ack };
      this.save(current.round);
      return { ok: true, ack };
    } catch (error) {
      this.log(`fleet-joint: report ack failed: ${String(error?.message ?? error)}`);
      return { ok: false, code: 'JOINT_REPORT_ACK_FAILED' };
    }
  }

  /**
   * v3.9.9: this machine's approval for the round's plan, as the merge gate needs it.
   *
   * The merge gate compares the hash a peer announced with the hash of the record this machine
   * actually holds, so the record has to be loaded through the same store the dispatch gate uses.
   * A missing or expired record degrades to a specific refusal rather than to `null` with no reason.
   */
  localMergeApproval(round) {
    if (typeof round?.plan_sha256 !== 'string' || round.plan_sha256 === '') {
      return { ok: false, code: 'JOINT_MERGE_APPROVAL_MISSING', detail: { reason: 'no_plan' } };
    }
    try {
      const loaded = this.loadApprovalFn({
        stateDir: this.planStateDir(),
        planSha: round.plan_sha256,
        now: this.now(),
      });
      if (loaded.ok === true) return { ok: true, approval: loaded.approval ?? null, stage: loaded.stage ?? null };
      return {
        ok: false,
        code: loaded.code === 'APPROVAL_EXPIRED' ? 'JOINT_MERGE_APPROVAL_EXPIRED' : 'JOINT_MERGE_APPROVAL_MISSING',
        detail: { reason: loaded.code ?? null, expires_at: loaded.detail?.expires_at ?? null },
      };
    } catch (error) {
      return { ok: false, code: 'JOINT_MERGE_APPROVAL_MISSING', detail: { reason: String(error?.message ?? error) } };
    }
  }

  /**
   * v3.9.9: announce, from the initiator, that the final plan is about to be merged under a specific
   * approval. This is the frame that lets every other machine verify the merge was authorised; it is
   * refused here when this machine cannot back the claim with its own approval record.
   */
  async announceMerge(roundId, { mergeId, baseCommit, patchCommit } = {}) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.initiator?.machine_id !== this.machineId) {
      return { ok: false, code: 'JOINT_MERGE_NOT_INITIATOR', detail: { machine_id: this.machineId } };
    }
    if (this.relayControl === null || this.relayControl.available !== true) {
      return { ok: false, code: 'JOINT_RELAY_UNAVAILABLE' };
    }
    if (loaded.round.final_plan === null || loaded.round.final_plan === undefined) {
      return { ok: false, code: 'JOINT_MERGE_PLAN_MISSING', detail: { round_id: roundId } };
    }
    const local = this.localMergeApproval(loaded.round);
    if (local.ok !== true) return local;
    if (String(local.approval?.stage ?? 'plan') !== 'final') {
      return { ok: false, code: 'JOINT_MERGE_APPROVAL_STAGE', detail: { expected: 'final', got: local.approval?.stage ?? 'plan' } };
    }
    const id = String(mergeId ?? `mg_${String(loaded.round.plan_sha256 ?? '').slice(0, 16)}`).slice(0, 80);
    const published = await this.relayControl.publishMergeReady(loaded.round, {
      mergeId: id,
      approval: local.approval,
      baseCommit,
      patchCommit,
    });
    if (published.ok !== true) return published;
    this.applyRelayPublish(loaded.round, published);
    loaded.round.relay_merge_announced = {
      merge_id: id,
      approval_sha256: local.approval.approval_sha256,
      base_commit: String(baseCommit),
      patch_commit: String(patchCommit),
      at: Math.floor(this.now()),
    };
    const saved = this.save(loaded.round);
    if (saved.ok !== true) return saved;
    this.audit('merge.ready.published', loaded.round, {
      merge_id: id,
      approval_sha256: local.approval.approval_sha256,
      via: 'relay',
    });
    return { ok: true, merge_id: id, approval_sha256: local.approval.approval_sha256, relay_seq: published.relay_seq };
  }

  /**
   * v3.9.9: report the outcome of an announced merge. The frame must name the merge this machine
   * announced and the approval hash it announced with; anything else is a result filed under work
   * that was never authorised.
   */
  async reportMergeResult(roundId, {
    mergeId, status, resultCommit = null, tests = null, errorCode = null, artifactHashes = [],
  } = {}) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.initiator?.machine_id !== this.machineId) {
      return { ok: false, code: 'JOINT_MERGE_NOT_INITIATOR', detail: { machine_id: this.machineId } };
    }
    if (this.relayControl === null || this.relayControl.available !== true) {
      return { ok: false, code: 'JOINT_RELAY_UNAVAILABLE' };
    }
    const announced = loaded.round.relay_merge_announced ?? null;
    if (announced === null || announced.merge_id !== mergeId) {
      return { ok: false, code: 'JOINT_MERGE_UNKNOWN', detail: { merge_id: mergeId ?? null, known: announced?.merge_id ?? null } };
    }
    const remote = loaded.round.relay_merge_ready ?? null;
    if (remote !== null && remote.merge_id !== mergeId) {
      return { ok: false, code: 'JOINT_MERGE_UNKNOWN', detail: { merge_id: mergeId, ready: remote.merge_id } };
    }
    const local = this.localMergeApproval(loaded.round);
    if (local.ok !== true && local.code !== 'JOINT_MERGE_APPROVAL_EXPIRED') return local;
    const approval = local.ok === true ? local.approval : null;
    const approvalSha = approval?.approval_sha256 ?? announced.approval_sha256;
    if (approvalSha !== announced.approval_sha256) {
      return { ok: false, code: 'JOINT_MERGE_APPROVAL_MISMATCH', detail: { expected: announced.approval_sha256, got: approvalSha } };
    }
    const published = await this.relayControl.publishMergeResult(loaded.round, {
      mergeId,
      approval: { approval_sha256: approvalSha },
      status,
      resultCommit,
      tests,
      errorCode,
      artifactHashes,
    });
    if (published.ok !== true) return published;
    this.applyRelayPublish(loaded.round, published);
    loaded.round.relay_merge_announced = {
      ...announced,
      result_status: String(status ?? ''),
      result_commit: resultCommit ?? null,
      reported_at: Math.floor(this.now()),
    };
    const saved = this.save(loaded.round);
    if (saved.ok !== true) return saved;
    this.audit('merge.result.published', loaded.round, { merge_id: mergeId, status: String(status ?? ''), via: 'relay' });
    return { ok: true, merge_id: mergeId, status: String(status ?? ''), relay_seq: published.relay_seq };
  }

  /**
   * v3.9.9: publish a lease when this round's last one is old enough. A terminal round has no live
   * peers to reassure, and a relay-control round is the only kind whose peers can read the frame.
   */
  async leaseIfDue(round) {
    try {
      if (round?.transport !== 'relay-control') return { ok: true, skipped: true, reason: 'not_relay_control' };
      if ([ROUND_STATUS.CLOSED, ROUND_STATUS.CANCELLED, ROUND_STATUS.RELEASE_READY].includes(round.status)) {
        return { ok: true, skipped: true, reason: 'terminal' };
      }
      const last = Number.isSafeInteger(round.relay_heartbeat_sent_at) ? round.relay_heartbeat_sent_at : 0;
      if (this.now() - last < JOINT_RELAY_HEARTBEAT_INTERVAL_MS) return { ok: true, skipped: true, reason: 'not_due' };
      return await this.beatRelay(round.round_id, { transportState: 'pulling' });
    } catch (error) {
      this.log(`fleet-joint: relay heartbeat failed: ${String(error?.message ?? error)}`);
      return { ok: false, code: 'JOINT_HEARTBEAT_FAILED' };
    }
  }

  /**
   * v3.9.9: publish one transport lease. Only `transport_state`/`stage`/`offset` leave this machine;
   * a heartbeat never claims progress, and a peer that stops sending one is unreachable, not failed.
   */
  async beatRelay(roundId, { transportState = 'pulling', leaseMs = 30_000 } = {}) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (this.relayControl === null || this.relayControl.available !== true) {
      return { ok: true, skipped: true, reason: 'relay_unavailable' };
    }
    const published = await this.relayControl.publishHeartbeat(loaded.round, {
      transportState,
      offset: Number.isSafeInteger(loaded.round.relay_cursor) ? loaded.round.relay_cursor : 0,
      leaseMs,
    });
    if (published.ok !== true) return published;
    this.applyRelayPublish(loaded.round, published);
    loaded.round.relay_heartbeat_sent_at = Math.floor(this.now());
    this.save(loaded.round);
    return { ok: true, offset: published.offset, lease_ms: leaseMs };
  }

  /**
   * v3.9.8: independent receiver-side verification. The relay already verifies writes, but a
   * receiver that only trusts the store result cannot detect a relay that rewrote a stored frame.
   * Every frame is therefore checked against its AUTHOR's registered key, and `frame_id` is
   * recomputed from the frame bytes. Own frames are exempt: this machine signed them itself.
   */
  verifyIncomingRelayFrame(frame) {
    if (frame === null || typeof frame !== 'object') return { ok: false, code: 'JOINT_RELAY_FRAME_INVALID' };
    if (frame.from === this.machineId) return { ok: true };
    const machineId = typeof frame.from === 'string' ? frame.from : null;
    if (this.relayKeyConflicts.has(machineId)) {
      return { ok: false, code: 'JOINT_RELAY_KEY_CONFLICT', detail: { machine_id: machineId } };
    }
    const key = this.relayMemberKeys.get(machineId);
    if (typeof key !== 'string' || key === '') {
      return { ok: false, code: 'JOINT_RELAY_KEY_UNREGISTERED', detail: { machine_id: machineId } };
    }
    if (frameIdFor(frame) !== frame.frame_id) {
      return { ok: false, code: 'JOINT_RELAY_FRAME_ID_MISMATCH', detail: { machine_id: machineId, frame_id: frame.frame_id ?? null } };
    }
    if (verifyRelayFrame(frame, key) !== true) {
      return { ok: false, code: 'JOINT_RELAY_SIGNATURE_INVALID', detail: { machine_id: machineId, frame_id: frame.frame_id ?? null } };
    }
    return { ok: true };
  }

  /**
   * v3.9.7: per-sender chain continuity on the receiving side. The relay enforces the chain, but a
   * receiver that trusts it blindly cannot tell a dropped frame from a reordered one. Own frames are
   * skipped: this machine wrote them and already tracks its chain in `relay_prev_sha256`.
   *
   * When the pull resumes mid-log without a remembered head for that sender, the first frame seen is
   * accepted as the anchor -- the prefix is not verifiable from here -- and continuity is enforced
   * from that point on.
   */
  checkRelayChain(senderHeads, frame, { fromStart = false } = {}) {
    if (frame === null || typeof frame !== 'object') return { ok: false, code: 'JOINT_RELAY_FRAME_INVALID' };
    if (frame.from === this.machineId) return { ok: true };
    const head = senderHeads[frame.from] ?? null;
    if (head === null && fromStart !== true) return { ok: true };
    const expectedPrev = head === null ? null : head.sha256;
    if ((frame.prev_sha256 ?? null) !== expectedPrev) {
      return {
        ok: false,
        code: 'JOINT_RELAY_CHAIN_GAP',
        detail: { from: frame.from, expected_prev: expectedPrev, actual_prev: frame.prev_sha256 ?? null },
      };
    }
    const expectedSeq = head === null ? 1 : head.seq + 1;
    if (frame.seq !== expectedSeq) {
      return {
        ok: false,
        code: 'JOINT_RELAY_SEQ_GAP',
        detail: { from: frame.from, expected_seq: expectedSeq, actual_seq: frame.seq },
      };
    }
    return { ok: true };
  }

  async publishRelayClose(round) {
    if (this.relayControl === null || this.relayControl.available !== true) return { ok: true, skipped: true };
    if (round?.transport !== 'relay-control') return { ok: true, skipped: true };
    const published = await this.relayControl.publishClose(round, {
      status: round.status,
      finalPlan: round.final_plan ?? null,
      winnerProposalId: round.winner_proposal_id ?? null,
    });
    if (published.ok !== true) return published;
    round.relay_seq = published.relay_seq;
    round.relay_prev_sha256 = published.relay_prev_sha256;
    round.relay_offset = published.offset ?? round.relay_offset ?? 0;
    return this.save(round);
  }

  ingestFrame(frame, peer = null) {
    const raw = Buffer.isBuffer(frame) || typeof frame === 'string' ? frame : JSON.stringify(frame ?? {});
    const parsed = parseFrame(raw);
    if (parsed.ok !== true) return parsed;
    const incoming = parsed.frame;
    // The transport authenticates the peer key; the frame's `from` must be that peer, not
    // merely a name that happens to be in participants[]. No peer identity = no accepted frame.
    if (typeof peer !== 'string' || peer === '') return { ok: false, code: 'JOINT_FRAME_PEER_REQUIRED' };
    if (peer !== incoming.from)
      return { ok: false, code: 'JOINT_FRAME_PEER_MISMATCH', detail: { peer, from: incoming.from } };
    // Invite is the one frame that legitimately arrives before the round exists locally:
    // it is the leader handing the same task to every machine so each can propose.
    if (incoming.type === FRAME_TYPE.INVITE) return this.ingestInvite(incoming, peer);
    // A dispatched PlanA round must exist on every executor before that executor can report
    // progress: the leader sends a round snapshot at mark_dispatched, and executors adopt it.
    if (incoming.type === FRAME_TYPE.ROUND_STATE) return this.ingestRoundState(incoming, peer);
    const loaded = this.requireRound(incoming.round_id);
    if (loaded.ok !== true) return loaded;
    const round = loaded.round;
    if (!round.participants.some((machine) => machine.machine_id === incoming.from))
      return { ok: false, code: 'JOINT_FRAME_SENDER_NOT_PARTICIPANT' };
    if (incoming.from === this.machineId) return { ok: true, ignored: true, reason: 'self' };
    let next = round;
    if (incoming.type === FRAME_TYPE.SCORING_OPEN) {
      if (incoming.from !== round.initiator.machine_id)
        return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_CLOSE' };
      const expectedDigest =
        typeof incoming.body?.proposal_set_sha256 === 'string' ? incoming.body.proposal_set_sha256 : null;
      const localDigest = proposalSetSha256(round.proposals);
      if (expectedDigest !== null && expectedDigest !== localDigest) {
        // 方案池不完整：先记下发起机的摘要，向发起机请求缺口，不进入评分。
        const expected = setProposalExpectation({
          round,
          from: incoming.from,
          summary: incoming.body,
          now: this.now(),
        });
        if (expected.ok !== true) return expected;
        const savedExpected = this.save(expected.round);
        if (savedExpected.ok !== true) return savedExpected;
        this.audit('proposal.sync_required', expected.round, {
          expected: expectedDigest,
          local: localDigest,
          expected_count: incoming.body?.proposals ?? null,
          local_count: round.proposals.length,
        });
        this.requestProposalSync(expected.round);
        return {
          ok: true,
          round: publicRound(expected.round),
          accepted: false,
          sync_required: true,
          peer,
        };
      }
      const expectation =
        expectedDigest === null
          ? round
          : (setProposalExpectation({ round, from: incoming.from, summary: incoming.body, now: this.now() })
              .round ?? round);
      const closed = closeProposalWindow({ round: expectation, now: this.now(), force: true });
      if (closed.ok !== true) return closed;
      const rawGate = incoming.body?.gate;
      const incomingGate =
        rawGate !== null &&
        typeof rawGate === 'object' &&
        typeof rawGate.state === 'string' &&
        Array.isArray(rawGate.platform_groups) &&
        Array.isArray(rawGate.valid_proposal_ids)
          ? rawGate
          : evaluateSixStateGate({
              round: closed.round,
              state: incoming.body?.gate?.state ?? null,
              candidate_states: incoming.body?.candidate_states ?? null,
            });
      let nextRound = closed.round;
      if (incomingGate !== null) {
        nextRound = {
          ...nextRound,
          six_state: incomingGate.state,
          six_state_gate: incomingGate,
          ...(incomingGate.excluded_all === true ? { status: ROUND_STATUS.FAILED } : {}),
        };
      }
      const saved = this.save(nextRound);
      if (saved.ok !== true) return saved;
      this.audit('proposal.window_closed', nextRound, {
        proposals: nextRound.proposals.length,
        via: 'p2p',
        proposal_set_sha256: nextRound.proposal_set_sha256 ?? null,
      });
      return { ok: true, round: publicRound(nextRound), accepted: true, gate: incomingGate, peer };
    }
    if (incoming.type === FRAME_TYPE.MEMORY) {
      const entry = incoming.body?.entry;
      if (entry === null || typeof entry !== 'object' || entry.scope !== 'fleet')
        return { ok: false, code: 'JOINT_MEMORY_SCOPE_INVALID' };
      if (entry.round_id !== round.round_id) return { ok: false, code: 'JOINT_MEMORY_ROUND_MISMATCH' };
      if (typeof entry.text !== 'string' || entry.text.trim() === '' || entry.text.length > 8000)
        return { ok: false, code: 'JOINT_MEMORY_TEXT_INVALID' };
      if (hasMemorySecret(entry.text)) return { ok: false, code: 'JOINT_MEMORY_SECRET_REJECTED' };
      const savedMemory = this.store.appendMemory({
        ...entry,
        scope: 'fleet',
        sync: 'synced',
        synced_at: this.now(),
        from: incoming.from,
      });
      if (savedMemory.ok !== true) return savedMemory;
      this.audit('memory.received', round, { machine_id: incoming.from });
      return { ok: true, round: publicRound(round), accepted: true, peer };
    }
    if (incoming.type === FRAME_TYPE.PROPOSAL_SYNC_REQUEST) {
      if (round.initiator.machine_id !== this.machineId)
        return { ok: false, code: 'JOINT_SYNC_NOT_INITIATOR' };
      void this.serveProposalSync(round, incoming.from, incoming.body?.have_proposal_ids).catch((error) =>
        this.log(`fleet-joint: proposal sync failed: ${String(error?.message ?? error)}`),
      );
      return { ok: true, accepted: false, sync_served: true, peer };
    }
    if (incoming.type === FRAME_TYPE.HEARTBEAT) {
      // Heartbeats are only meaningful at the initiator: it owns the round clock. They are
      // recorded separately from reports and never move the abandonment clock.
      if (round.initiator.machine_id !== this.machineId)
        return { ok: true, ignored: true, reason: 'not_initiator', peer };
      const recorded = recordHeartbeat({
        round,
        machine_id: incoming.from,
        state: incoming.body?.state,
        step_ids: incoming.body?.step_ids,
        now: this.now(),
      });
      if (recorded.ok !== true) return recorded;
      const savedHeartbeat = this.save(recorded.round);
      if (savedHeartbeat.ok !== true) return savedHeartbeat;
      return { ok: true, round: publicRound(recorded.round), accepted: true, peer };
    }
    if (incoming.type === FRAME_TYPE.PROPOSAL) {
      const rawProposal = incoming.body?.proposal;
      const validated = validateReceivedProposal({ round, proposal: rawProposal, now: this.now() });
      if (validated.ok !== true) return validated;
      if (validated.proposal.machine_id !== incoming.from)
        return { ok: false, code: 'JOINT_FRAME_PROPOSAL_MISMATCH' };
      const added = addProposal({
        round: next,
        proposal: validated.proposal,
        now: this.now(),
        // 补拉帧可能晚于 scoring_open 到达；只有已登记 expectation 的缺口才允许补入。
        allowClosed: round.proposal_expectation !== null && round.status === ROUND_STATUS.SCORING,
      });
      if (added.ok !== true) {
        if (added.code === 'JOINT_PROPOSAL_DUPLICATE_MACHINE')
          return { ok: true, ignored: true, reason: 'duplicate_machine' };
        return added;
      }
      next = added.round;
      if (added.reused !== true) this.audit('proposal.received', next, { machine_id: incoming.from });
      const savedProposal = this.save(next);
      if (savedProposal.ok !== true) return savedProposal;
      // 补拉完成后本地 digest 与发起机一致，才真正进入评分。
      if (next.status === ROUND_STATUS.SCORING && proposalExpectationMet(next) === true) {
        const closed = closeProposalWindow({ round: next, now: this.now(), force: true });
        if (closed.ok !== true) return closed;
        const savedClosed = this.save(closed.round);
        if (savedClosed.ok !== true) return savedClosed;
        this.audit('proposal.sync_complete', closed.round, {
          proposals: closed.round.proposals.length,
          proposal_set_sha256: closed.round.proposal_set_sha256 ?? null,
        });
        return { ok: true, round: publicRound(closed.round), accepted: true, sync_complete: true, peer };
      }
      // 发起机收到非本机方案后，向其他机器补播一次；收件方按 proposal_id 幂等去重。
      if (next.initiator.machine_id === this.machineId && this.bus !== null) {
        const built = buildFrame({
          round_id: next.round_id,
          from: this.machineId,
          type: FRAME_TYPE.PROPOSAL,
          body: { proposal: added.proposal },
          now: this.now(),
        });
        if (built.ok === true) {
          const peers = next.participants
            .map((machine) => machine.machine_id)
            .filter((id) => id !== this.machineId && id !== incoming.from);
          if (peers.length > 0) void this.bus.broadcast({ peers, frame: built.frame }).catch(() => {});
        }
      }
      return { ok: true, round: publicRound(next), accepted: added.reused !== true, peer };
    }
    if (incoming.type === FRAME_TYPE.REFINE_OPEN) {
      if (incoming.from !== round.initiator.machine_id)
        return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_REFINE' };
      const opened = applyReceivedRefineOpen({
        round,
        from: incoming.from,
        candidates: incoming.body?.candidates,
        now: this.now(),
      });
      if (opened.ok !== true) return opened;
      const saved = this.save(opened.round);
      if (saved.ok !== true) return saved;
      this.audit('refine.open.received', opened.round, { candidates: opened.round.refine_candidates.length });
      return { ok: true, round: publicRound(opened.round), accepted: true, peer };
    }
    if (incoming.type === FRAME_TYPE.REFINE_BALLOT) {
      const added = addRefineBallot({
        round,
        machine_id: incoming.from,
        scores: incoming.body?.scores,
        now: this.now(),
        advisory: incoming.body?.advisory === true ? true : null,
      });
      if (added.ok !== true) {
        if (added.code === 'JOINT_BALLOT_DUPLICATE_CHANGED')
          return { ok: true, ignored: true, reason: 'duplicate_changed' };
        return added;
      }
      if (added.reused !== true)
        this.audit('refine.ballot.received', added.round, { machine_id: incoming.from });
      const saved = this.save(added.round);
      if (saved.ok !== true) return saved;
      return { ok: true, round: publicRound(added.round), accepted: added.reused !== true, peer };
    }
    if (incoming.type === FRAME_TYPE.REFINE_TALLY) {
      const applied = applyReceivedRefineTally({
        round,
        from: incoming.from,
        refine_tally: incoming.body?.refine_tally,
        refined_final_plan: incoming.body?.refined_final_plan,
        now: this.now(),
      });
      if (applied.ok !== true) return applied;
      if (applied.reused === true)
        return {
          ok: true,
          round: publicRound(applied.round),
          accepted: false,
          reason: 'duplicate_refine',
          peer,
        };
      const saved = this.save(applied.round);
      if (saved.ok !== true) return saved;
      this.audit('refine.tally.received', applied.round, {
        candidate_id: incoming.body?.refine_tally?.winner_candidate_id,
      });
      return { ok: true, round: publicRound(applied.round), accepted: true, peer };
    }
    if (incoming.type === FRAME_TYPE.TALLY) {
      const applied = applyReceivedTally({
        round,
        from: incoming.from,
        final_plan: incoming.body?.final_plan,
        tally: incoming.body?.tally,
        now: this.now(),
      });
      if (applied.ok !== true) return applied;
      if (applied.reused === true)
        return {
          ok: true,
          round: publicRound(applied.round),
          accepted: false,
          reason: 'duplicate_tally',
          peer,
        };
      const saved = this.save(applied.round);
      if (saved.ok !== true) return saved;
      this.audit('tally.received', applied.round, { machine_id: incoming.from });
      return { ok: true, round: publicRound(applied.round), accepted: true, peer };
    }
    if (incoming.type === FRAME_TYPE.BALLOT) {
      const added = addBallot({
        round: next,
        machine_id: incoming.from,
        scores: incoming.body?.scores,
        now: this.now(),
        advisory: incoming.body?.advisory === true ? true : null,
      });
      if (added.ok !== true) {
        if (added.code === 'JOINT_BALLOT_DUPLICATE_CHANGED')
          return { ok: true, ignored: true, reason: 'duplicate_changed' };
        return added;
      }
      if (added.reused !== true) this.audit('ballot.received', added.round, { machine_id: incoming.from });
      const saved = this.save(added.round);
      if (saved.ok !== true) return saved;
      return { ok: true, round: publicRound(added.round), accepted: added.reused !== true, peer };
    }
    if (incoming.type === FRAME_TYPE.REPORT) {
      const added = addReport({
        round: next,
        machine_id: incoming.from,
        step_id: incoming.body?.step_id ?? null,
        status: incoming.body?.status,
        percent: incoming.body?.percent ?? null,
        summary: incoming.body?.summary ?? null,
        now: this.now(),
      });
      if (added.ok !== true) return added;
      const saved = this.save(added.round);
      if (saved.ok !== true) return saved;
      this.audit('progress.report', added.round, {
        machine_id: incoming.from,
        step_id: incoming.body?.step_id ?? null,
      });
      return { ok: true, round: publicRound(added.round), accepted: true, peer };
    }
    return { ok: true, ignored: true, reason: 'frame_type_not_ingested' };
  }

  async closeProposals({ roundId, force = false, gate_state = null, candidate_states = null }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_CLOSE' };
    const closed = closeProposalWindow({ round: loaded.round, now: this.now(), force });
    if (closed.ok !== true) return closed;
    const gate = evaluateSixStateGate({
      round: closed.round,
      state: gate_state,
      candidate_states,
    });
    if (closed.already_closed === true && gate === null)
      return {
        ok: true,
        round: publicRound(closed.round),
        already_closed: true,
        gate: null,
        scoring_skipped: false,
      };
    let next = closed.round;
    let scoringSkipped = false;
    if (gate !== null) {
      next = {
        ...next,
        six_state: gate.state,
        six_state_gate: gate,
        candidate_states: {
          ...(next.candidate_states ?? {}),
          ...(candidate_states ?? {}),
        },
        updated_at: Math.max(next.updated_at ?? 0, this.now()),
      };
      if (gate.not_six_state === true) {
        const saved = this.save(next);
        if (saved.ok !== true) return saved;
        this.audit('gate.terminal_not_six', next, {
          terminal_verdict: gate.terminal_verdict,
          valid: gate.valid_count,
        });
        return {
          ok: false,
          code: 'JOINT_SIX_STATE_NOT_SCORABLE',
          detail: {
            terminal_verdict: gate.terminal_verdict,
            requires_more_results: gate.requires_more_results === true,
            valid_proposal_ids: gate.valid_proposal_ids,
          },
          round: publicRound(next),
          gate,
        };
      }
      if (gate.excluded_all === true || gate.action === 'exclude') {
        next = {
          ...next,
          status: ROUND_STATUS.FAILED,
          events: [
            ...next.events,
            {
              at: this.now(),
              type: 'gate.excluded',
              state: gate.state,
              excluded: gate.excluded_proposal_ids.length,
            },
          ].slice(-500),
        };
        const saved = this.save(next);
        if (saved.ok !== true) return saved;
        this.audit('gate.excluded', next, { count: gate.excluded_proposal_ids.length });
        // A failed/unverifiable gate is not a normal scoring-open. Peers still need the same
        // exclusion decision, otherwise one machine could keep collecting ballots while the
        // initiator has already closed the round.
        let excludedNotify = null;
        if (this.bus !== null && typeof this.bus.broadcast === 'function') {
          const built = buildFrame({
            round_id: next.round_id,
            from: this.machineId,
            type: FRAME_TYPE.SCORING_OPEN,
            body: {
              ...proposalSetSummary(next),
              scoring_deadline_at: next.scoring_deadline_at,
              gate,
            },
            now: this.now(),
          });
          if (built.ok !== true) return { ...built, round: publicRound(next), gate };
          const sent = await this.bus.broadcast({
            peers: next.participants.map((machine) => machine.machine_id),
            frame: built.frame,
          });
          excludedNotify = {
            ok: sent.ok,
            code: sent.code ?? null,
            sent: sent.sent ?? [],
            failed: sent.failed ?? [],
            delivery: sent.delivery ?? [],
          };
          if (sent.ok !== true)
            return {
              ok: false,
              code: sent.code,
              detail: { sent: sent.sent ?? [], failed: sent.failed ?? [], delivery: sent.delivery ?? [] },
              round: publicRound(next),
              gate,
              excluded: true,
              scoring_skipped: true,
              notify: excludedNotify,
            };
        }
        return {
          ok: true,
          round: publicRound(next),
          gate,
          excluded: true,
          scoring_skipped: true,
          already_closed: closed.already_closed === true,
          notify: excludedNotify,
        };
      }
      if (gate.skip_scoring === true) {
        const tallied = tallyRound({ round: next, now: this.now(), gate });
        if (tallied.ok !== true) return tallied;
        next = tallied.round;
        scoringSkipped = true;
      }
      // v1: partial is a record-only state. It must not open scoring; the caller has to obtain
      // the missing results first. Persist the gate so the partial attempt is auditable, then
      // return the explicit non-scoring error.
      if (gate.action === 'record' || gate.requires_more_results === true) {
        const saved = this.save(next);
        if (saved.ok !== true) return saved;
        this.audit('gate.partial', next, {
          state: gate.state,
          valid: gate.valid_count,
          requires_more_results: true,
        });
        return {
          ok: false,
          code: 'JOINT_SIX_STATE_PARTIAL',
          detail: {
            state: gate.state,
            valid_proposal_ids: gate.valid_proposal_ids,
            requires_more_results: true,
          },
          round: publicRound(next),
          gate,
        };
      }
    }
    const saved = this.save(next);
    if (saved.ok !== true) return saved;
    this.audit('proposal.window_closed', next, { proposals: next.proposals.length });
    let notify = null;
    if (next.transport === 'relay-control') {
      const published = scoringSkipped
        ? await this.relayControl.publishTally(next, next.tally, { stage: 'initial' })
        : await this.relayControl.publishScoringOpen(next, { gate });
      if (published.ok !== true) {
        return {
          ...published,
          round: publicRound(next),
          gate,
          scoring_skipped: scoringSkipped,
          notify: null,
        };
      }
      next.relay_seq = published.relay_seq;
      next.relay_prev_sha256 = published.relay_prev_sha256;
      next.relay_offset = published.offset ?? next.relay_offset ?? 0;
      const savedRelay = this.save(next);
      if (savedRelay.ok !== true) return savedRelay;
      notify = { ok: true, transport: 'relay-control', offset: next.relay_offset };
      return {
        ok: true,
        round: publicRound(next),
        gate,
        scoring_skipped: scoringSkipped,
        already_closed: closed.already_closed === true,
        notify,
      };
    }
    if (this.bus !== null) {
      const built = buildFrame({
        round_id: next.round_id,
        from: this.machineId,
        type: scoringSkipped ? FRAME_TYPE.TALLY : FRAME_TYPE.SCORING_OPEN,
        body: scoringSkipped
          ? { tally: next.tally, final_plan: next.final_plan }
          : {
              ...proposalSetSummary(next),
              scoring_deadline_at: next.scoring_deadline_at,
              ...(gate === null ? {} : { gate }),
            },
        now: this.now(),
      });
      if (built.ok !== true) return { ...built, round: publicRound(next) };
      const peers = next.participants.map((machine) => machine.machine_id);
      const sent = await this.bus.broadcast({ peers, frame: built.frame });
      notify = { ok: sent.ok, code: sent.code ?? null, sent: sent.sent ?? [], failed: sent.failed ?? [], delivery: sent.delivery ?? [] };
      if (sent.ok !== true)
        return {
          ok: false,
          code: sent.code,
          detail: { sent: sent.sent ?? [], failed: sent.failed ?? [], delivery: sent.delivery ?? [] },
          round: publicRound(next),
          gate,
          scoring_skipped: scoringSkipped,
          notify,
        };
    }
    return {
      ok: true,
      round: publicRound(next),
      gate,
      scoring_skipped: scoringSkipped,
      already_closed: closed.already_closed === true,
      notify,
    };
  }

  async score({ roundId, scores, stage = 'initial' }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.initiator.machine_id !== this.machineId && this.bus === null && loaded.round.transport !== 'relay-control')
      return { ok: false, code: 'JOINT_P2P_UNAVAILABLE' };
    const refineStage = stage === 'refine';
    const activeCandidates = refineStage
      ? (loaded.round.refine_candidates ?? [])
      : (loaded.round.proposals ?? []);
    // Execution binding v2: once a task is bound to a round, scoring may not pretend the
    // execution results are already available. `w2m_wait` writes this topology; until it does,
    // a score call is refused rather than evaluated against a stale/partial pool.
    const scoringTopology = loaded.round.execution?.scoring_topology ?? null;
    if (scoringTopology !== null && scoringTopology.source === 'execution_binding')
      return {
        ok: false,
        code: 'JOINT_SCORING_RESULTS_INCOMPLETE',
        detail: { task_id: loaded.round.execution?.task_id ?? null, state: scoringTopology.state ?? null },
      };
    if (
      scoringTopology !== null &&
      scoringTopology.source === 'execution_results' &&
      scoringTopology.result_complete !== true
    )
      return {
        ok: false,
        code: 'JOINT_SCORING_RESULTS_INCOMPLETE',
        detail: {
          task_id: loaded.round.execution?.task_id ?? null,
          missing_machine_ids: loaded.round.execution?.missing_machine_ids ?? [],
        },
      };
    if (scoringTopology !== null && scoringTopology.source === 'execution_results') {
      const allowedScorers = [
        ...(scoringTopology.final_scorer_machine_ids ?? []),
        ...(scoringTopology.advisory_scorer_machine_ids ?? []),
      ];
      if (allowedScorers.length > 0 && !allowedScorers.includes(this.machineId))
        return {
          ok: false,
          code: 'JOINT_SCORING_TOPOLOGY_MISMATCH',
          detail: { machine_id: this.machineId, allowed_scorer_machine_ids: allowedScorers },
        };
      const candidateIds = new Set(scoringTopology.candidate_machine_ids ?? []);
      if (activeCandidates.length > 0) {
        const outside = activeCandidates
          .filter((candidate) => !candidateIds.has(candidate.machine_id ?? candidate.source_machine_id))
          .map((candidate) => candidate.machine_id ?? candidate.source_machine_id ?? null);
        if (outside.length > 0)
          return {
            ok: false,
            code: 'JOINT_SCORING_CANDIDATE_MISMATCH',
            detail: { outside_candidate_machine_ids: outside, candidates: [...candidateIds] },
          };
      }
    }
    const judgeIsCandidate =
      loaded.round.judge_machine_id !== null &&
      activeCandidates.some(
        (candidate) =>
          (candidate.machine_id ?? candidate.source_machine_id) === loaded.round.judge_machine_id,
      );
    if (judgeIsCandidate)
      return {
        ok: false,
        code: 'JOINT_JUDGE_IS_CANDIDATE',
        detail: { judge_machine_id: loaded.round.judge_machine_id },
      };
    const added = refineStage
      ? addRefineBallot({ round: loaded.round, machine_id: this.machineId, scores, now: this.now() })
      : addBallot({ round: loaded.round, machine_id: this.machineId, scores, now: this.now() });
    if (added.ok !== true) return added;
    if (added.reused === true)
      return { ok: true, round: publicRound(added.round), reused: true, advisory: added.advisory === true };
    const built = buildFrame({
      round_id: loaded.round.round_id,
      from: this.machineId,
      type: refineStage ? FRAME_TYPE.REFINE_BALLOT : FRAME_TYPE.BALLOT,
      body: { scores: added.ballot.scores, advisory: added.advisory === true },
      now: this.now(),
    });
    if (built.ok !== true) return built;
    // Same rule as propose: the local ballot is durable before the network is touched.
    // Peers may miss a partial broadcast, but the scorer's own round must not lose its vote.
    const saved = this.save(added.round);
    if (saved.ok !== true) return saved;
    if (added.round.transport === 'relay-control') {
      const published = await this.relayControl.publishBallot(added.round, added.ballot, {
        stage: refineStage ? 'refine' : 'initial',
      });
      if (published.ok !== true) {
        // v3.9.9: a paged ballot that failed on page k already advanced the chain for pages 1..k-1.
        // Persisting that progress is what stops the retry from reusing a sequence the relay rejected.
        if (Number.isSafeInteger(published.relay_seq)) {
          this.applyRelayPublish(added.round, published);
          this.save(added.round);
        }
        this.audit('ballot.relay_failed', added.round, {
          code: published.code ?? null,
          pages_total: published.pages_total ?? null,
          page_failed: published.page_failed ?? null,
        });
        return {
          ...published,
          saved: true,
          round: publicRound(added.round),
        };
      }
      this.applyRelayPublish(added.round, published);
      const savedRelay = this.save(added.round);
      if (savedRelay.ok !== true) return savedRelay;
      this.audit('ballot.received', added.round, { machine_id: this.machineId });
      return {
        ok: true,
        round: publicRound(added.round),
        reused: false,
        advisory: added.advisory === true,
        judge: loaded.round.judge_machine_id === this.machineId,
        transport: 'relay-control',
        relay: {
          seq: added.round.relay_seq,
          offset: added.round.relay_offset,
          pages: published.pages ?? 1,
        },
      };
    }
    if (this.bus === null || typeof this.bus.broadcast !== 'function')
      return {
        ok: false,
        code: 'JOINT_P2P_UNAVAILABLE',
        saved: true,
        round: publicRound(added.round),
      };
    const peers = loaded.round.participants.map((machine) => machine.machine_id);
    const sent = await this.bus.broadcast({ peers, frame: built.frame });
    if (sent.ok !== true)
      return {
        ok: false,
        code: sent.code,
        detail: { sent: sent.sent ?? [], failed: sent.failed ?? [], delivery: sent.delivery ?? [] },
        saved: true,
        round: publicRound(added.round),
      };
    this.audit('ballot.received', added.round, { machine_id: this.machineId });
    return {
      ok: true,
      round: publicRound(added.round),
      reused: false,
      advisory: added.advisory === true,
      judge: loaded.round.judge_machine_id === this.machineId,
      p2p: { ok: true, sent: sent.sent, failed: sent.failed, delivery: sent.delivery ?? [] },
    };
  }

  async refine({ roundId }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.mode !== 'planB') return { ok: false, code: 'JOINT_MODE_NOT_PLAN_B' };
    if (loaded.round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_REFINE' };
    if (loaded.round.collab?.refine !== true && !usesNPlusOneRefine(loaded.round))
      return { ok: false, code: 'JOINT_REFINE_DISABLED' };
    if (loaded.round.status !== ROUND_STATUS.TALLIED)
      return { ok: false, code: 'JOINT_TALLY_REQUIRED', detail: { status: loaded.round.status } };
    if (loaded.round.tally?.grouped === true && loaded.round.tally?.winner_proposal_id === null)
      return {
        ok: false,
        code: 'JOINT_PLATFORM_CHOICE_REQUIRED',
        detail: { platform_groups: loaded.round.tally.platform_groups ?? [] },
      };
    let next = loaded.round;
    let reused = true;
    if (!Array.isArray(next.refine_candidates) || next.refine_candidates.length < 2) {
      const builtCandidates = buildRefineCandidates({ round: next });
      if (builtCandidates.ok !== true) return builtCandidates;
      const opened = openRefinement({
        round: next,
        candidates: builtCandidates.candidates,
        audit: builtCandidates.audit ?? null,
        now: this.now(),
      });
      if (opened.ok !== true) return opened;
      next = opened.round;
      reused = false;
      const saved = this.save(next);
      if (saved.ok !== true) return saved;
      this.audit('refine.open', next, { candidates: next.refine_candidates.length });
    }
    if (next.transport === 'relay-control') {
      const published = await this.relayControl.publishRefineOpen(next);
      if (published.ok !== true) return { ...published, round: publicRound(next), candidates: next.refine_candidates, reused };
      next.relay_seq = published.relay_seq;
      next.relay_prev_sha256 = published.relay_prev_sha256;
      next.relay_offset = published.offset ?? next.relay_offset ?? 0;
      const savedRelay = this.save(next);
      if (savedRelay.ok !== true) return savedRelay;
      return {
        ok: true,
        round: publicRound(next),
        candidates: next.refine_candidates,
        n_plus_one: usesNPlusOneRefine(next) && next.refine_audit?.truncated !== true,
        local_n_plus_one: next.refine_audit?.local_n_plus_one ?? usesNPlusOneRefine(next),
        transport_truncated: next.refine_audit?.truncated ?? false,
        local_original_count:
          next.refine_audit?.local_original_count ??
          next.refine_candidates.filter((candidate) => candidate.kind === 'original').length,
        reused,
        transport: 'relay-control',
        relay: { seq: next.relay_seq, offset: next.relay_offset },
      };
    }
    const built = buildFrame({
      round_id: next.round_id,
      from: this.machineId,
      type: FRAME_TYPE.REFINE_OPEN,
      body: { candidates: next.refine_candidates },
      now: this.now(),
    });
    if (built.ok !== true) return built;
    if (this.bus === null || typeof this.bus.broadcast !== 'function')
      return { ok: false, code: 'JOINT_P2P_UNAVAILABLE', round: publicRound(next) };
    const peers = next.participants.map((machine) => machine.machine_id);
    const sent = await this.bus.broadcast({ peers, frame: built.frame });
    if (sent.ok !== true)
      return {
        ok: false,
        code: sent.code,
        detail: { sent: sent.sent ?? [], failed: sent.failed ?? [], delivery: sent.delivery ?? [] },
        round: publicRound(next),
        candidates: next.refine_candidates,
      };
    return {
      ok: true,
      round: publicRound(next),
      candidates: next.refine_candidates,
      n_plus_one: usesNPlusOneRefine(next) && next.refine_audit?.truncated !== true,
      local_n_plus_one: next.refine_audit?.local_n_plus_one ?? usesNPlusOneRefine(next),
      transport_truncated: next.refine_audit?.truncated ?? false,
      local_original_count:
        next.refine_audit?.local_original_count ??
        next.refine_candidates.filter((candidate) => candidate.kind === 'original').length,
      reused,
      p2p: { ok: true, sent: sent.sent, failed: sent.failed, delivery: sent.delivery ?? [] },
    };
  }

  async refineTally({ roundId, allow_partial = false }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_REFINE' };
    const refined = tallyRefinement({ round: loaded.round, now: this.now(), allow_partial });
    if (refined.ok !== true) return refined;
    const saved = this.save(refined.round);
    if (saved.ok !== true) return saved;
    this.audit('refine.tally', refined.round, { candidate_id: refined.refine_tally.winner_candidate_id });
    if (refined.round.transport === 'relay-control') {
      const published = await this.relayControl.publishTally(refined.round, refined.refine_tally, { stage: 'refine' });
      if (published.ok !== true) return { ...published, saved: true, ...refined };
      refined.round.relay_seq = published.relay_seq;
      refined.round.relay_prev_sha256 = published.relay_prev_sha256;
      refined.round.relay_offset = published.offset ?? refined.round.relay_offset ?? 0;
      const savedRelay = this.save(refined.round);
      if (savedRelay.ok !== true) return savedRelay;
      return {
        ok: true,
        round: publicRound(refined.round),
        refine_tally: refined.refine_tally,
        refined_final_plan: refined.refined_final_plan,
        transport: 'relay-control',
        relay: { seq: refined.round.relay_seq, offset: refined.round.relay_offset },
      };
    }
    if (this.bus === null || typeof this.bus.broadcast !== 'function')
      return { ok: false, code: 'JOINT_P2P_UNAVAILABLE', saved: true, ...refined };
    const built = buildFrame({
      round_id: refined.round.round_id,
      from: this.machineId,
      type: FRAME_TYPE.REFINE_TALLY,
      body: { refine_tally: refined.refine_tally, refined_final_plan: refined.refined_final_plan },
      now: this.now(),
    });
    if (built.ok !== true) return built;
    const peers = refined.round.participants.map((machine) => machine.machine_id);
    const sent = await this.bus.broadcast({ peers, frame: built.frame });
    if (sent.ok !== true)
      return {
        ok: false,
        code: sent.code,
        detail: { sent: sent.sent ?? [], failed: sent.failed ?? [], delivery: sent.delivery ?? [] },
        saved: true,
        round: publicRound(refined.round),
        refine_tally: refined.refine_tally,
        refined_final_plan: refined.refined_final_plan,
      };
    return {
      ok: true,
      round: publicRound(refined.round),
      refine_tally: refined.refine_tally,
      refined_final_plan: refined.refined_final_plan,
      p2p: { ok: true, sent: sent.sent, failed: sent.failed, delivery: sent.delivery ?? [] },
    };
  }

  async tally({
    roundId,
    allow_partial = false,
    gate_state = null,
    candidate_states = null,
    preferred_platform = null,
  }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_TALLY' };
    if (loaded.round.transport !== 'relay-control' && (this.bus === null || typeof this.bus.broadcast !== 'function'))
      return { ok: false, code: 'JOINT_P2P_UNAVAILABLE' };
    const gate = evaluateSixStateGate({
      round: loaded.round,
      state: gate_state,
      candidate_states,
      preferred_platform,
    });
    let inputRound = loaded.round;
    if (gate !== null) {
      inputRound = {
        ...inputRound,
        six_state: gate.state,
        six_state_gate: gate,
        candidate_states: {
          ...(inputRound.candidate_states ?? {}),
          ...(candidate_states ?? {}),
        },
      };
    }
    const result = tallyRound({
      round: inputRound,
      now: this.now(),
      allow_partial,
      gate,
      preferred_platform,
    });
    if (result.ok !== true) return result;
    const saved = this.save(result.round);
    if (saved.ok !== true) return saved;
    this.audit('tally', result.round, {
      partial: result.tally.partial,
      count: result.tally.grouped ? (result.tally.groups?.length ?? 0) : 1,
    });
    if (result.round.transport === 'relay-control') {
      const published = await this.relayControl.publishTally(result.round, result.tally, { stage: 'initial' });
      if (published.ok !== true) {
        this.audit('tally.relay_failed', result.round, { code: published.code ?? null });
        return {
          ...published,
          saved: true,
          round: publicRound(result.round),
          tally: result.tally,
          final_plan: result.final_plan,
        };
      }
      result.round.relay_seq = published.relay_seq;
      result.round.relay_prev_sha256 = published.relay_prev_sha256;
      result.round.relay_offset = published.offset ?? result.round.relay_offset ?? 0;
      const savedRelay = this.save(result.round);
      if (savedRelay.ok !== true) return savedRelay;
      return {
        ok: true,
        round: publicRound(result.round),
        tally: result.tally,
        final_plan: result.final_plan,
        transport: 'relay-control',
        relay: { seq: result.round.relay_seq, offset: result.round.relay_offset },
      };
    }
    const built = buildFrame({
      round_id: result.round.round_id,
      from: this.machineId,
      type: FRAME_TYPE.TALLY,
      body: { tally: result.tally, final_plan: result.final_plan },
      now: this.now(),
    });
    if (built.ok !== true) return built;
    const peers = result.round.participants.map((machine) => machine.machine_id);
    const sent = await this.bus.broadcast({ peers, frame: built.frame });
    if (sent.ok !== true)
      return {
        ok: false,
        code: sent.code,
        detail: { sent: sent.sent ?? [], failed: sent.failed ?? [], delivery: sent.delivery ?? [] },
        saved: true,
        round: publicRound(result.round),
        tally: result.tally,
        final_plan: result.final_plan,
      };
    return {
      ok: true,
      round: publicRound(result.round),
      tally: result.tally,
      final_plan: result.final_plan,
      p2p: { ok: true, sent: sent.sent, failed: sent.failed, delivery: sent.delivery ?? [] },
    };
  }

  finalize({ roundId, analysis, steps, base_commit }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.mode !== 'planB') return { ok: false, code: 'JOINT_MODE_NOT_PLAN_B' };
    if (loaded.round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_FINALIZE' };
    if (loaded.round.status !== ROUND_STATUS.TALLIED && loaded.round.status !== ROUND_STATUS.PLANNED)
      return { ok: false, code: 'JOINT_TALLY_REQUIRED', detail: { status: loaded.round.status } };
    const built = this.buildPlanFn({
      base_commit: typeof base_commit === 'string' ? base_commit : undefined,
      steps,
    });
    if (built.ok !== true) return built;
    const savedPlan = this.savePlanFn({ stateDir: this.planStateDir(), plan: built.plan });
    if (savedPlan.ok !== true) return savedPlan;
    const recorded = recordPlan({ round: loaded.round, analysis, plan: built.plan, steps, now: this.now() });
    if (recorded.ok !== true) return recorded;
    const saved = this.save(recorded.round);
    if (saved.ok !== true) return saved;
    this.audit('plan.finalized', recorded.round, { plan_sha256: built.plan.plan_sha256 });
    return {
      ok: true,
      round: publicRound(recorded.round),
      plan_sha256: built.plan.plan_sha256,
      steps: built.plan.steps.length,
      requires_operator_approval: true,
      path: savedPlan.path,
    };
  }

  /** Re-push the local round to every participant; the initiator's own copy is the source. */
  async publishRoundState({ roundId }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_SYNC_STATE' };
    const pushed = await this.broadcastRoundState(loaded.round);
    return { ok: pushed.ok === true, round_id: roundId, sent: pushed.sent ?? [], failed: pushed.failed ?? [] };
  }

  /**
   * Publish the running round to every executor so a participant has the plan, its own
   * step and the participant list locally. Without this a participant's `report` is
   * refused with JOINT_ROUND_NOT_FOUND and progress stays `none` on the leader.
   *
   * Best effort: a failed push is logged and reported, never allowed to abort dispatch.
   */
  async broadcastRoundState(round) {
    const peers = (round.participants ?? [])
      .map((machine) => machine.machine_id)
      .filter((machineId) => machineId !== this.machineId);
    if (peers.length === 0) return { ok: true, sent: [], failed: [] };
    if (this.bus === null)
      return { ok: false, code: 'JOINT_P2P_UNAVAILABLE', sent: [], failed: [], delivered: false };
    const built = buildFrame({
      round_id: round.round_id,
      from: this.machineId,
      type: FRAME_TYPE.ROUND_STATE,
      body: { round },
      now: this.now(),
    });
    if (built.ok !== true) return built;
    const result = await this.bus.broadcast({ peers, frame: built.frame });
    if (result.ok !== true)
      this.log(
        `fleet-joint: round state push incomplete (${result.code ?? 'partial'}): ${JSON.stringify(result.failed ?? [])}`,
      );
    return { ok: result.ok === true, code: result.code ?? null, sent: result.sent ?? [], failed: result.failed ?? [] };
  }

  /**
   * Adopt a round snapshot pushed by its initiator. Only the initiator's own copy is
   * authoritative: a participant never overwrites a locally newer copy, and never adopts
   * a snapshot whose initiator is itself.
   */
  ingestRoundState(incoming, peer) {
    const snapshot = incoming.body?.round;
    if (snapshot === null || typeof snapshot !== 'object' || snapshot.round_id !== incoming.round_id)
      return { ok: false, code: 'JOINT_ROUND_STATE_INVALID' };
    if (snapshot.initiator?.machine_id !== incoming.from)
      return { ok: false, code: 'JOINT_ROUND_STATE_INITIATOR_MISMATCH', detail: { peer } };
    if (
      !Array.isArray(snapshot.participants) ||
      !snapshot.participants.some((machine) => machine.machine_id === this.machineId)
    )
      return { ok: false, code: 'JOINT_ROUND_STATE_SELF_NOT_PARTICIPANT' };
    if (snapshot.initiator.machine_id === this.machineId)
      return { ok: false, code: 'JOINT_ROUND_STATE_LOCAL_INITIATOR' };
    const existing = this.store.loadRound(incoming.round_id);
    if (existing.ok === true) {
      if (existing.round.initiator?.machine_id === this.machineId)
        return { ok: true, ignored: true, reason: 'local_is_initiator', peer };
      if (Number(existing.round.updated_at ?? 0) >= Number(snapshot.updated_at ?? 0))
        return { ok: true, ignored: true, reason: 'local_newer', peer };
    }
    const saved = this.save(snapshot);
    if (saved.ok !== true) return saved;
    this.audit('round.state_synced', snapshot, { from: incoming.from, status: snapshot.status ?? null });
    return { ok: true, round: publicRound(snapshot), accepted: true, peer };
  }

  async report({ roundId, stepId = null, status, percent = null, summary = null }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (!loaded.round.participants.some((machine) => machine.machine_id === this.machineId))
      return { ok: false, code: 'JOINT_NOT_PARTICIPANT' };
    const added = addReport({
      round: loaded.round,
      machine_id: this.machineId,
      step_id: stepId,
      status,
      percent,
      summary,
      now: this.now(),
    });
    if (added.ok !== true) return added;
    const saved = this.save(added.round);
    if (saved.ok !== true) return saved;
    this.audit('progress.report', added.round, { machine_id: this.machineId, step_id: stepId });
    if (added.round.transport === 'relay-control' && loaded.round.initiator.machine_id !== this.machineId) {
      const reportId = 'rp_' + createHash('sha256')
        .update(`${this.machineId}\n${stepId ?? ''}\n${added.report?.at ?? this.now()}`)
        .digest('hex')
        .slice(0, 16);
      const published = await this.relayControl.publishReport(added.round, {
        report_id: reportId,
        step_id: stepId ?? 'round',
        status,
        percent,
        summary: summary ?? '',
        steps: Array.isArray(added.round.plan_steps)
          ? added.round.plan_steps.map((step) => ({ step_id: step.step_id, status: 'pending' }))
          : [],
      });
      if (published.ok !== true) {
        return { ok: false, code: published.code, detail: published.detail ?? null, round: publicRound(added.round), saved: true };
      }
      added.round.relay_seq = published.relay_seq;
      added.round.relay_prev_sha256 = published.relay_prev_sha256;
      added.round.relay_offset = published.offset ?? added.round.relay_offset ?? 0;
      const savedRelay = this.save(added.round);
      if (savedRelay.ok !== true) return savedRelay;
      return {
        ok: true,
        round: publicRound(added.round),
        delivered: { ok: true, delivered: true, transport: 'relay-control', offset: added.round.relay_offset },
      };
    }
    let delivered = { ok: true, delivered: false, reason: 'initiator_is_self' };
    if (loaded.round.initiator.machine_id !== this.machineId) {
      if (this.bus === null) delivered = { ok: false, code: 'JOINT_P2P_UNAVAILABLE', delivered: false };
      else {
        const built = buildFrame({
          round_id: loaded.round.round_id,
          from: this.machineId,
          type: FRAME_TYPE.REPORT,
          body: { step_id: stepId, status, percent, summary },
          now: this.now(),
        });
        if (built.ok !== true) delivered = built;
        else {
          const result = await this.bus.broadcast({
            peers: [loaded.round.initiator.machine_id],
            frame: built.frame,
          });
          delivered = {
            ok: result.ok === true,
            delivered: result.ok === true,
            code: result.code ?? null,
            failed: result.failed ?? [],
          };
        }
      }
    }
    return { ok: true, round: publicRound(added.round), delivered };
  }

  status({ roundId, includeFinal = true }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    const view = publicRound(loaded.round, this.now());
    if (includeFinal !== true && view !== null) {
      view.final_plan = null;
      if (view.refine) {
        view.refine.candidates = view.refine.candidates.map(({ text, ...meta }) => meta);
        view.refine.final_plan = null;
      }
    }
    return { ok: true, round: view, p2p: this.p2pState() };
  }

  tick({ roundId = null } = {}) {
    if (roundId === null) {
      const listed = this.store.listRounds({ limit: 200 });
      const changed = [];
      for (const summary of listed.rounds ?? []) {
        const loaded = this.store.loadRound(summary.round_id);
        if (loaded.ok !== true) continue;
        // A participant may still call tick locally; it must not advance the leader's clock.
        if (loaded.round.initiator.machine_id !== this.machineId) continue;
        const result = tickRound({ round: loaded.round, now: this.now() });
        if (result.ok !== true) continue;
        if (result.events.length > 0) {
          this.store.saveRound(result.round);
          for (const event of result.events) this.audit(event.type, result.round, event);
          changed.push({ round_id: result.round.round_id, events: result.events });
        }
      }
      return { ok: true, changed };
    }
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_TICK' };
    const result = tickRound({ round: loaded.round, now: this.now() });
    if (result.ok !== true) return result;
    if (result.events.length > 0) {
      this.store.saveRound(result.round);
      for (const event of result.events) this.audit(event.type, result.round, event);
    }
    return { ok: true, round: publicRound(result.round), events: result.events };
  }

  closeout({ roundId, checks, retrospective = null, rules = [], errors = [] }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    if (loaded.round.initiator.machine_id !== this.machineId)
      return { ok: false, code: 'JOINT_ONLY_INITIATOR_CAN_CLOSE' };
    if (loaded.round.status !== ROUND_STATUS.VERIFYING)
      return { ok: false, code: 'JOINT_NOT_VERIFYING', detail: { status: loaded.round.status } };
    for (const value of [retrospective, ...rules, ...errors]) {
      if (hasMemorySecret(value)) return { ok: false, code: 'JOINT_MEMORY_SECRET_REJECTED' };
    }
    const recorded = recordCloseout({
      round: loaded.round,
      checks,
      retrospective,
      rules,
      errors,
      now: this.now(),
    });
    if (recorded.ok !== true) return recorded;
    const saved = this.save(recorded.round);
    if (saved.ok !== true) return saved;
    this.audit('closeout.recorded', recorded.round, {
      release_ready: recorded.closeout.checks.release === true,
    });
    if (recorded.round.transport === 'relay-control') {
      void this.publishRelayClose(recorded.round).catch((error) =>
        this.log(`fleet-joint: relay close failed: ${String(error?.message ?? error)}`),
      );
    }
    // `closed` is a participant-visible state. Only `markDispatched` (running) and `tally`
    // (tallied) pushed state before, so a participant stayed on `tallied` forever after the
    // initiator closed the round. Push the closed snapshot the same fire-and-forget way.
    void this.broadcastRoundState(recorded.round);
    const memoryWrites = [];
    for (const rule of recorded.closeout.rules)
      memoryWrites.push(
        this.store.appendMemory({ scope: 'rule', text: rule, at: this.now(), round_id: roundId }),
      );
    for (const error of recorded.closeout.errors)
      memoryWrites.push(
        this.store.appendMemory({ scope: 'error', text: error, at: this.now(), round_id: roundId }),
      );
    if (recorded.closeout.retrospective !== null)
      memoryWrites.push(
        this.store.appendMemory({
          scope: 'individual',
          text: recorded.closeout.retrospective,
          at: this.now(),
          round_id: roundId,
        }),
      );
    const memoryFailed = memoryWrites.find((entry) => entry.ok !== true) ?? null;
    return {
      ok: true,
      round: publicRound(recorded.round),
      closeout: recorded.closeout,
      release_ready: recorded.closeout.checks.release === true,
      release_executed: false,
      memory:
        memoryFailed === null
          ? { ok: true, written: memoryWrites.length }
          : {
              ok: false,
              code: memoryFailed.code,
              written: memoryWrites.filter((entry) => entry.ok === true).length,
            },
    };
  }

  async memory({ roundId, scope, text: body }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    const added = addMemory({ round: loaded.round, scope, text: body, now: this.now() });
    if (added.ok !== true) return added;
    if (added.round !== null) {
      const savedRound = this.save(added.round);
      if (savedRound.ok !== true) return savedRound;
    }
    const savedMemory = this.store.appendMemory(added.memory);
    if (savedMemory.ok !== true) return savedMemory;
    this.audit('memory.recorded', added.round, { count: 1 });
    let sync = { ok: true, scope, state: scope === 'fleet' ? 'pending' : 'local' };
    if (scope === 'fleet') {
      if (this.bus === null) {
        sync = { ok: false, code: 'JOINT_P2P_UNAVAILABLE', state: 'pending' };
      } else {
        const built = buildFrame({
          round_id: loaded.round.round_id,
          from: this.machineId,
          type: FRAME_TYPE.MEMORY,
          body: { entry: added.memory },
          now: this.now(),
        });
        if (built.ok !== true) {
          sync = { ok: false, code: built.code, state: 'pending' };
        } else {
          const peers = loaded.round.participants.map((machine) => machine.machine_id);
          const sent = await this.bus.broadcast({ peers, frame: built.frame });
          sync = {
            ok: sent.ok,
            code: sent.code ?? null,
            state: sent.ok === true ? 'synced' : 'pending',
            sent: sent.sent ?? [],
            failed: sent.failed ?? [],
            delivery: sent.delivery ?? [],
          };
          if (sent.ok === true)
            this.audit('memory.synced', loaded.round, { peers: (sent.sent ?? []).length });
        }
      }
    }
    return {
      ok: sync.ok === true,
      code: sync.ok === true ? undefined : sync.code,
      memory: added.memory,
      sync,
      round: added.round === null ? null : fingerprintRound(added.round),
    };
  }

  readMemory({ limit = 100 } = {}) {
    return this.store.readMemory({ limit });
  }

  list() {
    return this.store.listRounds({ limit: 200 });
  }

  /** 供工具层展示/测试的弃权候选，不执行重派。 */
  candidates({ roundId }) {
    const loaded = this.requireRound(roundId);
    if (loaded.ok !== true) return loaded;
    return {
      ok: true,
      candidates: abandonmentCandidates(loaded.round, this.now()),
      reassignment: loaded.round.reassignment,
    };
  }
}

export function createFleetJointService(options) {
  return new FleetJointService(options);
}

