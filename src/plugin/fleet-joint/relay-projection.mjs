/**
 * The control projection of a PlanB round.
 *
 * A relay subscriber must be able to answer "which proposals exist, who voted, is it tallied"
 * without receiving any proposal text. This module is the only place that reduces a local round
 * (which does hold text) to the fields the relay is allowed to see. The `state_sha256` is over the
 * projection itself, so two machines that agree on the control state compute the same hash even
 * when their local JSON key order differs.
 */
import { createHash } from 'node:crypto';

import { canonicalJson } from '../../util/canonical-json.mjs';

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function proposalIds(round) {
  return Array.isArray(round?.proposals)
    ? round.proposals.map((proposal) => proposal?.proposal_id).filter((id) => typeof id === 'string')
    : [];
}

function ballotCounts(round) {
  const counts = {};
  const ballots = round?.ballots;
  if (ballots === null || typeof ballots !== 'object') return counts;
  for (const [machineId, ballot] of Object.entries(ballots)) {
    if (typeof machineId !== 'string') continue;
    counts[machineId] = Array.isArray(ballot?.items) ? ballot.items.length : Number(ballot?.count) || 0;
  }
  return counts;
}

function tallySha(round) {
  if (typeof round?.tally?.tally_sha256 === 'string') return round.tally.tally_sha256;
  if (round?.tally === null || round?.tally === undefined) return null;
  return sha256(canonicalJson({
    winner_proposal_id: round.tally.winner_proposal_id ?? null,
    ranking: Array.isArray(round.tally.ranking) ? round.tally.ranking : [],
    ballot_count: round.tally.ballot_count ?? null,
  }));
}

/**
 * @param {object} round a local fleet-joint round
 * @returns {{round_id:string, round_status:string, stage:string, proposal_ids:string[],
 *            proposal_set_sha256:string|null, ballot_counts:Record<string,number>,
 *            tally_sha256:string|null, state_sha256:string}}
 */
export function projectRound(round) {
  const ids = proposalIds(round);
  const base = {
    round_id: String(round?.round_id ?? ''),
    round_status: String(round?.status ?? 'unknown').slice(0, 32),
    stage: String(round?.stage ?? round?.status ?? 'unknown').slice(0, 32),
    proposal_ids: ids,
    proposal_set_sha256: typeof round?.proposal_set_sha256 === 'string'
      ? round.proposal_set_sha256
      : sha256(canonicalJson(ids)),
    ballot_counts: ballotCounts(round),
  };
  return { ...base, tally_sha256: tallySha(round), state_sha256: sha256(canonicalJson(base)) };
}

export function roundStateFrameBody(round, { offset = null } = {}) {
  const projection = projectRound(round);
  return {
    round_status: projection.round_status,
    stage: projection.stage,
    proposal_set_sha256: projection.proposal_set_sha256,
    proposal_ids: projection.proposal_ids,
    ballot_counts: projection.ballot_counts,
    tally_sha256: projection.tally_sha256,
    state_sha256: projection.state_sha256,
    offset: offset === null ? (round?.relay_offset ?? 0) : offset,
  };
}
