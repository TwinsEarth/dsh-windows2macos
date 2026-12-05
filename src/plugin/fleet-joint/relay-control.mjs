/**
 * PlanB over the relay control bus, with git as the content plane.
 *
 * This is the bridge between `FleetJointService`'s local round objects and `w2m.joint.relay/1`.
 * It performs the only two things the service may not do itself: put a proposal/report/rationale
 * in git, and put its signed manifest on the relay. A frame is published only after content
 * publication succeeded; a failed content write therefore cannot leave subscribers pointing at a
 * blob that was never created.
 *
 * The adapter is deliberately stateless. `relay_seq` and `relay_prev_sha256` live on the round so a
 * restart resumes the same per-machine chain instead of silently restarting it.
 */
import { createHash } from 'node:crypto';

import {
  buildRelayFrame,
  frameSha256,
  JOINT_RELAY_FRAME_TYPES,
} from '../../util/joint-frame.mjs';
import { finalPlanSha256, proposalSetSha256ForIds, sortedProposalIds } from '../../util/joint-canonical.mjs';
import { projectRound, roundStateFrameBody } from './relay-projection.mjs';

function fail(code, detail = {}) {
  return { ok: false, code, detail };
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function nextChain(round) {
  return {
    seq: Number.isSafeInteger(round?.relay_seq) ? round.relay_seq + 1 : 1,
    prev_sha256: typeof round?.relay_prev_sha256 === 'string' ? round.relay_prev_sha256 : null,
  };
}

function proposalPayload(proposal) {
  return {
    sections: (Array.isArray(proposal?.sections) ? proposal.sections : []).map((section) => ({
      title: String(section?.title ?? '').slice(0, 200),
      content: String(section?.content ?? ''),
    })),
    platform: proposal?.platform ?? null,
    state: proposal?.state ?? 'proposed',
  };
}

/**
 * The byte-identical text every receiver rebuilds from `proposalPayload`. The manifest's
 * `content_sha256`/`content_bytes` are checked against this string, not against the JSON envelope,
 * so a relay-side re-serialization cannot change what "the proposal content" means.
 */
function assembledProposalText(payload) {
  return (Array.isArray(payload?.sections) ? payload.sections : [])
    .map((section) => `## ${section.title}\n${section.content}`)
    .join('\n\n');
}

function reportPayload(report) {
  return {
    summary: typeof report?.summary === 'string' ? report.summary : '',
    steps: Array.isArray(report?.steps) ? report.steps : [],
  };
}

function rationalePayload(text) {
  return { text: typeof text === 'string' ? text : '' };
}

export class JointRelayControl {
  /**
   * @param {{bus: object, contentStore: object, signer: {privateKey: import('node:crypto').KeyObject, keyId: string},
   *          machineId: string, relayId: string, repoId: string, now?: () => number, logger?: object|null}} input
   */
  constructor(input = {}) {
    this.bus = input.bus ?? null;
    this.contentStore = input.contentStore ?? null;
    this.signer = input.signer ?? null;
    this.machineId = typeof input.machineId === 'string' ? input.machineId : '';
    this.relayId = typeof input.relayId === 'string' ? input.relayId : '';
    this.repoId = typeof input.repoId === 'string' ? input.repoId : '';
    this.now = input.now ?? Date.now;
    this.logger = input.logger ?? null;
  }

  get available() {
    return this.bus !== null
      && typeof this.bus.publish === 'function'
      && this.contentStore !== null
      && this.signer !== null
      && this.machineId !== ''
      && this.repoId !== '';
  }

  _contentRepo() {
    return { repo_id: this.repoId, default_branch: 'main' };
  }

  async _publish(round, type, body, refs = [], { to = '*' } = {}) {
    if (!this.available) return fail('JOINT_RELAY_UNAVAILABLE', {});
    if (!JOINT_RELAY_FRAME_TYPES.includes(type)) return fail('JOINT_RELAY_FRAME_INVALID', { type });
    const chain = nextChain(round);
    const built = buildRelayFrame({
      round_id: round.round_id,
      from: this.machineId,
      to,
      type,
      seq: chain.seq,
      prev_sha256: chain.prev_sha256,
      body,
      refs,
      now: this.now(),
      signer: { privateKey: this.signer.privateKey, keyId: this.signer.keyId ?? this.machineId },
    });
    if (built.ok !== true) return built;
    const sent = await this.bus.publish(built.frame);
    if (sent.ok !== true) return sent;
    return {
      ok: true,
      frame: built.frame,
      relay_seq: chain.seq,
      relay_prev_sha256: frameSha256(built.frame),
      offset: sent.offset ?? null,
      head_sha256: sent.head_sha256 ?? null,
    };
  }

  /** Publish the policy blob (task/config) and the opening frame that points at it. */
  async openRound(round) {
    if (!this.available) return fail('JOINT_RELAY_UNAVAILABLE', {});
    const policy = await this.contentStore.publish({
      roundId: round.round_id,
      machineId: this.machineId,
      kind: 'policy',
      id: 'policy',
      payload: {
        task: round.task,
        collab: round.collab ?? null,
        judge_machine_id: round.judge_machine_id ?? null,
        merge_policy: round.merge_policy ?? null,
        proposal_window_ms: round.proposal_window_ms,
        score_window_ms: round.score_window_ms,
      },
    });
    if (policy.ok !== true) return policy;
    const body = {
      protocol: 1,
      mode: 'planB',
      participants: round.participants.map((machine) => ({
        machine_id: machine.machine_id,
        role: machine.machine_id === round.judge_machine_id ? 'judge' : 'proposer',
      })),
      judge_machine_id: round.judge_machine_id ?? null,
      proposal_deadline_at: round.proposal_deadline_at,
      content_repo: this._contentRepo(),
      content_plane: 'git',
      quorum: { min_votes: round.participants.length, min_participants: round.participants.length },
      policy_sha256: policy.content_sha256,
      relay_id: this.relayId,
    };
    if (typeof round.project_id === 'string' && round.project_id !== '') body.project_id = round.project_id;
    const chain = nextChain(round);
    const built = buildRelayFrame({
      round_id: round.round_id,
      from: this.machineId,
      type: 'round_open',
      seq: chain.seq,
      prev_sha256: chain.prev_sha256,
      body,
      refs: [policy.ref],
      now: this.now(),
      signer: { privateKey: this.signer.privateKey, keyId: this.signer.keyId ?? this.machineId },
    });
    if (built.ok !== true) return built;
    // The round does not exist until this call creates it: openRound must go to
    // POST /v1/joint/rounds directly, never through publish (POST /v1/joint/frames),
    // which would 404 JOINT_RELAY_ROUND_NOT_FOUND on a real relay.
    const opened = await this.bus.openRound(built.frame);
    if (opened.ok !== true) return opened;
    return {
      ok: true,
      frame: built.frame,
      relay_seq: chain.seq,
      relay_prev_sha256: frameSha256(built.frame),
      offset: opened.offset ?? null,
      head_sha256: opened.head_sha256 ?? null,
      policy_ref: policy.ref,
    };
  }

  async publishProposal(round, proposal) {
    const content = await this.contentStore.publish({
      roundId: round.round_id,
      machineId: this.machineId,
      kind: 'proposal',
      id: proposal.proposal_id,
      payload: proposalPayload(proposal),
      maxBytes: 256 * 1024,
    });
    if (content.ok !== true) return content;
    const payload = proposalPayload(proposal);
    const assembled = assembledProposalText(payload);
    const body = {
      proposal_id: proposal.proposal_id,
      author_machine_id: this.machineId,
      revision: Number.isSafeInteger(proposal.revision) ? proposal.revision : 1,
      sections_count: payload.sections.length,
      content_bytes: Buffer.byteLength(assembled, 'utf8'),
      blob_bytes: content.ref.blob_bytes,
      content_sha256: typeof proposal.content_sha256 === 'string'
        ? proposal.content_sha256
        : sha256(assembled),
      blob_sha256: content.ref.blob_sha256,
      platform: String(payload.platform ?? 'unknown').slice(0, 64),
      state: String(payload.state ?? 'proposed').slice(0, 64),
      ref: 0,
    };
    return this._publish(round, 'proposal_manifest', body, [content.ref]);
  }

  async publishBallot(round, ballot, { stage = 'initial', rationale = null } = {}) {
    const refine = stage === 'refine';
    const idKey = refine ? 'candidate_id' : 'proposal_id';
    const rawScores = Array.isArray(ballot?.scores)
      ? ballot.scores
      : Object.entries(ballot?.scores ?? {}).map(([proposalId, score]) => ({
          proposal_id: proposalId,
          ...(score !== null && typeof score === 'object' ? score : { total: score }),
        }));
    const items = rawScores.map((score) => {
      const item = {
        [idKey]: String(score?.proposal_id ?? score?.candidate_id ?? score?.machine_id ?? ''),
        total: Number(score?.total ?? score?.score ?? 0),
        verdict: score?.verdict ?? 'abstain',
        reason_code: score?.reason_code ?? 'UNKNOWN',
      };
      if (score?.dimensions !== null && score?.dimensions !== undefined) item.dimensions = score.dimensions;
      return item;
    }).filter((item) => item[idKey] !== '');
    let refs = [];
    let rationaleRef = null;
    if (typeof rationale === 'string' && rationale !== '') {
      const content = await this.contentStore.publish({
        roundId: round.round_id,
        machineId: this.machineId,
        kind: 'rationale',
        id: String(ballot?.ballot_id ?? ('bl_' + sha256(JSON.stringify(items)).slice(0, 16))),
        payload: rationalePayload(rationale),
        maxBytes: 8 * 1024,
      });
      if (content.ok !== true) return content;
      refs = [content.ref];
      rationaleRef = 0;
    }
    const ballotId = String(ballot?.ballot_id ?? ('bl_' + sha256(JSON.stringify(items)).slice(0, 16)));
    const body = {
      ballot_id: ballotId,
      page: 1,
      pages: 1,
      items,
      ballot_sha256: sha256(JSON.stringify({ ballot_id: ballotId, page: 1, pages: 1, items })),
      ...(rationaleRef === null ? {} : { rationale_ref: rationaleRef }),
    };
    return this._publish(round, refine ? 'refine_ballot' : 'ballot', body, refs);
  }

  /**
   * v3.9.8: the tally frame carries the control summary only, so its `state_sha256` is the
   * projection *without* a final plan. A receiver computes the same value from its own pool and
   * ballots; the plan is bound later, in `close`.
   */
  async publishTally(round, tally, { stage = 'initial' } = {}) {
    const refine = stage === 'refine';
    const idKey = refine ? 'candidate_id' : 'proposal_id';
    const ranking = (Array.isArray(tally?.ranking) ? tally.ranking : []).map((item) => ({
      [idKey]: String(item?.proposal_id ?? item?.candidate_id ?? ''),
      total: Number(item?.total ?? 0),
    })).filter((item) => item[idKey] !== '');
    const body = {
      tally_id: String(tally?.tally_id ?? ('tl_' + sha256(JSON.stringify(ranking)).slice(0, 16))),
      [refine ? 'candidate_count' : 'proposal_count']: Number(tally?.[refine ? 'candidate_count' : 'proposal_count'] ?? ranking.length),
      ballot_count: Number(tally?.ballot_count ?? 0),
      quorum_met: tally?.quorum_met === true,
      [refine ? 'winner_candidate_id' : 'winner_proposal_id']: tally?.[refine ? 'winner_candidate_id' : 'winner_proposal_id'] ?? null,
      ranking,
      tally_sha256: String(tally?.tally_sha256 ?? sha256(JSON.stringify(ranking))),
      state_sha256: projectRound(round, { status: 'tallied', finalPlanSha256: null }).state_sha256,
    };
    return this._publish(round, refine ? 'refine_tally' : 'tally', body, []);
  }

  async publishScoringOpen(round, { gate = null } = {}) {
    return this._publish(round, 'scoring_open', {
      proposal_ids: sortedProposalIds(round?.proposals).slice(0, 64),
      proposal_set_sha256: proposalSetSha256ForIds(sortedProposalIds(round?.proposals)),
      scoring_deadline_at: Number(round?.scoring_deadline_at ?? this.now() + 300_000),
      gate_sha256: gate === null ? sha256('null') : sha256(JSON.stringify(gate)),
    }, []);
  }

  async publishRefineOpen(round) {
    const candidates = Array.isArray(round?.refine_candidates) ? round.refine_candidates : [];
    const body = {
      base_proposal_ids: (Array.isArray(round?.proposals) ? round.proposals : [])
        .map((proposal) => String(proposal.proposal_id))
        .slice(0, 64),
      candidate_ids: candidates
        .map((candidate) => String(candidate.candidate_id ?? ''))
        .filter((id) => id !== '')
        .slice(0, 64),
      scoring_deadline_at: Number(round?.refine_deadline_at ?? round?.score_deadline_at ?? this.now() + 300_000),
      policy_sha256: sha256(JSON.stringify(candidates.map((candidate) => candidate.candidate_id ?? ''))),
    };
    return this._publish(round, 'refine_open', body, []);
  }

  async publishReport(round, report) {
    const content = await this.contentStore.publish({
      roundId: round.round_id,
      machineId: this.machineId,
      kind: 'report',
      id: report.report_id,
      payload: reportPayload(report),
      maxBytes: 256 * 1024,
    });
    if (content.ok !== true) return content;
    const body = {
      report_id: report.report_id,
      step_id: report.step_id ?? 'round',
      status: String(report.status ?? 'unknown').slice(0, 32),
      percent: Number.isFinite(report.percent) ? Math.max(0, Math.min(100, Math.round(report.percent))) : 0,
      counts: {
        steps: Array.isArray(report.steps) ? report.steps.length : 0,
        done: Array.isArray(report.steps) ? report.steps.filter((step) => step.status === 'done').length : 0,
      },
      error_codes: Array.isArray(report.error_codes)
        ? report.error_codes.filter((code) => typeof code === 'string' && /^JOINT_[A-Z0-9_]+$/.test(code)).slice(0, 8)
        : [],
      summary_sha256: content.content_sha256,
      summary_ref: 0,
    };
    return this._publish(round, 'report_manifest', body, [content.ref]);
  }

  async publishState(round) {
    return this._publish(round, 'round_state_manifest', roundStateFrameBody(round, { offset: round.relay_offset ?? 0 }), []);
  }

  /**
   * v3.9.8: `close` binds the final plan by its canonical semantic hash and declares the control
   * state it closed over. A round with no final plan (grouped, no winner) closes with a null plan:
   * the hash is then the canonical hash of `null`, not a missing field, so the receiver can verify
   * "closed without a plan" instead of guessing.
   */
  async publishClose(round, { status = 'closed', finalPlan = null, winnerProposalId = null } = {}) {
    let refs = [];
    let finalPlanRef = null;
    if (finalPlan !== null && finalPlan !== undefined) {
      const content = await this.contentStore.publish({
        roundId: round.round_id,
        machineId: this.machineId,
        kind: 'final_plan',
        id: 'final_plan',
        payload: finalPlan,
        maxBytes: 256 * 1024,
      });
      if (content.ok !== true) return content;
      refs = [content.ref];
      finalPlanRef = 0;
    }
    const planSha = finalPlanSha256(finalPlan ?? null);
    return this._publish(round, 'close', {
      status: String(status).slice(0, 32),
      winner_proposal_id: winnerProposalId,
      final_plan_sha256: planSha,
      final_plan_ref: finalPlanRef,
      state_sha256: projectRound(round, {
        status: String(status).slice(0, 32),
        finalPlanSha256: planSha,
      }).state_sha256,
      missing_machines: [],
    }, refs);
  }

  async publishAbort(round, reason, errorCode = null) {
    return this._publish(round, 'abort', {
      reason_code: String(reason ?? 'aborted').slice(0, 64),
      ...(errorCode === null ? {} : { error_code: errorCode }),
    }, []);
  }

  /**
   * v3.9.7: ask the initiator for the proposal manifests this machine is missing. The request is
   * control metadata only -- ids and a cursor, never proposal text.
   */
  async publishProposalSyncRequest(round, { haveProposalIds = [], cursor = 0, proposalSetSha256, to = '*' } = {}) {
    if (typeof proposalSetSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(proposalSetSha256)) {
      return fail('JOINT_PROPOSAL_SET_SHA_INVALID', {});
    }
    const ids = (Array.isArray(haveProposalIds) ? haveProposalIds : [])
      .map((id) => String(id))
      .filter((id) => id !== '')
      .slice(0, 64);
    return this._publish(round, 'proposal_sync_request', {
      proposal_set_sha256: proposalSetSha256,
      have_proposal_ids: ids,
      cursor: Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0,
    }, [], { to });
  }

  /**
   * v3.9.7: answer a sync request with at most 8 manifests per frame. Each item keeps the author's
   * own git ref, so the requester fetches the content from the content plane and the relay still
   * carries no proposal text. `next_cursor` is the index the requester should ask for next; an
   * empty page with an unchanged cursor means "nothing left".
   */
  async publishProposalSyncPage(round, { items = [], nextCursor = 0, setSha256, to = '*' } = {}) {
    if (typeof setSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(setSha256)) {
      return fail('JOINT_PROPOSAL_SET_SHA_INVALID', {});
    }
    const page = (Array.isArray(items) ? items : []).slice(0, 8);
    const refs = [];
    const bodies = [];
    for (const item of page) {
      const body = item?.body ?? null;
      const ref = item?.ref ?? null;
      if (body === null || ref === null || typeof body !== 'object' || typeof ref !== 'object') {
        return fail('JOINT_RELAY_FRAME_INVALID', { field: 'items' });
      }
      refs.push(ref);
      bodies.push({ ...body, ref: refs.length - 1 });
    }
    return this._publish(round, 'proposal_sync_page', {
      items: bodies,
      next_cursor: Number.isSafeInteger(nextCursor) && nextCursor >= 0 ? nextCursor : 0,
      set_sha256: setSha256,
    }, refs, { to });
  }

  /**
   * Fetch and verify the content a manifest frame points at. The caller supplies the expected
   * kind/id because the relay frame itself is not trusted to name them.
   */
  async readContent(frame, { kind, id, refIndex = 0 }) {
    if (!this.contentStore?.enabled) return fail('JOINT_CONTENT_PLANE_UNAVAILABLE', {});
    const ref = Array.isArray(frame?.refs) ? frame.refs[refIndex] : null;
    if (ref === null || ref === undefined) return fail('JOINT_CONTENT_REF_MISSING', { ref_index: refIndex });
    return this.contentStore.fetch(ref, { roundId: frame.round_id, kind, id });
  }

  /**
   * v3.9.7: read a stored ref object directly. A `proposal_sync_page` re-announces other authors'
   * manifests, so the ref comes from the manifest this machine remembered, not from the frame.
   */
  async readRef(ref, { roundId, kind, id }) {
    if (!this.contentStore?.enabled) return fail('JOINT_CONTENT_PLANE_UNAVAILABLE', {});
    if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) {
      return fail('JOINT_CONTENT_REF_MISSING', {});
    }
    return this.contentStore.fetch(ref, { roundId, kind, id });
  }
}

export { proposalPayload, reportPayload, rationalePayload };

