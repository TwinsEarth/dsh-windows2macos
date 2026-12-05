/**
 * The control projection of a PlanB round.
 *
 * A relay subscriber must be able to answer "which proposals exist, who voted, is it tallied"
 * without receiving any proposal text. This module is the only place that reduces a local round
 * (which does hold text) to the fields the relay is allowed to see.
 *
 * v3.9.8 moved the digest rules into `util/joint-canonical.mjs` so the sender, the receiver and any
 * future verifier share one definition. The important consequence is that `state_sha256` is now
 * reproducible by a receiving machine: it covers only derived control fields, never the local
 * `stage` string, never a tally hash, and it binds the final-plan semantic hash once a plan exists.
 */
import {
  canonicalStage,
  controlProjection,
  proposalSetSha256ForIds,
  sha256Text,
  sortedProposalIds,
  stateSha256For,
} from '../../util/joint-canonical.mjs';

function ballotCounts(round) {
  return controlProjection(round).ballot_counts;
}

function tallySha(round) {
  if (typeof round?.tally?.tally_sha256 === 'string') return round.tally.tally_sha256;
  if (round?.tally === null || round?.tally === undefined) return null;
  return sha256Text(JSON.stringify({
    winner_proposal_id: round.tally.winner_proposal_id ?? null,
    ranking: Array.isArray(round.tally.ranking) ? round.tally.ranking : [],
    ballot_count: round.tally.ballot_count ?? null,
  }));
}

/**
 * @param {object} round a local fleet-joint round
 * @param {{status?: string|null, finalPlanSha256?: string|null}} [options]
 *   `status` lets a `close` frame be verified against the state it declares; `finalPlanSha256: null`
 *   is the tally stage, where no plan has been released yet.
 * @returns {{round_id:string, round_status:string, stage:string, proposal_ids:string[],
 *            proposal_set_sha256:string, ballot_counts:Record<string,number>,
 *            final_plan_sha256:string, tally_sha256:string|null, state_sha256:string}}
 */
export function projectRound(round, options = {}) {
  const projection = controlProjection(round, options);
  return {
    round_id: String(round?.round_id ?? ''),
    ...projection,
    proposal_set_sha256: proposalSetSha256ForIds(sortedProposalIds(round?.proposals)),
    tally_sha256: tallySha(round),
    state_sha256: stateSha256For(round, options),
  };
}

export function roundStateFrameBody(round, { offset = null } = {}) {
  const projection = projectRound(round);
  return {
    round_status: projection.round_status,
    stage: projection.stage,
    proposal_set_sha256: projection.proposal_set_sha256,
    proposal_ids: projection.proposal_ids,
    ballot_counts: projection.ballot_counts,
    final_plan_sha256: projection.final_plan_sha256,
    tally_sha256: projection.tally_sha256,
    state_sha256: projection.state_sha256,
    offset: offset === null ? (round?.relay_offset ?? 0) : offset,
  };
}

export { canonicalStage, ballotCounts };
