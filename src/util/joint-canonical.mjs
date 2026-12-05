/**
 * Canonical control-state vocabulary shared by the plugin (sender and receiver) and the relay.
 *
 * v3.9.8 moved frame verification to the receiving machine, so two machines now have to agree on a
 * digest without asking the relay what it is. That only works if every input of the digest is
 * derived, never observed:
 *
 * - `proposal_set_sha256` is the hash of the lexicographically sorted proposal id array. It used to
 *   hash `{proposal_id, content_sha256}` pairs in arrival order, which made the digest depend on
 *   which proposals a machine happened to have already fetched.
 * - `stage` is derived from `round_status`. The stored `stage` field is a local convenience that two
 *   machines legitimately disagree on (one is `verifying`, the other still `running`), and a hash
 *   that includes it would reject honest rounds.
 * - `state_sha256` covers exactly the control projection from the design: round_status, stage,
 *   proposal_ids, ballot_counts, final_plan_sha256. `tally_sha256` is deliberately excluded so a
 *   tally body can carry `state_sha256` without a circular dependency, and no proposal text, ref or
 *   clock is ever inside.
 * - `final_plan_sha256` hashes the canonical JSON of the final-plan payload, not the git blob. The
 *   blob hash covers the content-plane envelope (`schema/kind/round_id/id/payload`); the semantic
 *   hash covers what the plan means, so the two are separate on purpose.
 *
 * `final_plan_sha256` is `null` while a round has no final plan. `canonicalJson(null)` is the string
 * `null`, so a "no plan yet" state still has a well-defined hash instead of a special case.
 */
import { createHash } from 'node:crypto';

import { canonicalJson } from './canonical-json.mjs';

/** Bumped whenever the projection changes shape. Peers on another profile cannot agree on hashes. */
export const JOINT_STATE_PROFILE = 'joint-state-v2';

const STAGE_BY_STATUS = Object.freeze({
  analysis: 'analysis',
  planned: 'proposal',
  collecting: 'proposal',
  scoring: 'scoring',
  tallied: 'tally',
  running: 'execute',
  reassignment_required: 'execute',
  verifying: 'verify',
  closed: 'closed',
  release_ready: 'closed',
  failed: 'failed',
  cancelled: 'cancelled',
});

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Deterministic phase name for a status; never read the local `stage` field. */
export function canonicalStage(status) {
  return STAGE_BY_STATUS[String(status ?? '')] ?? 'unknown';
}

/** Sorted, de-duplicated proposal ids. Sorting is what makes the set hash order-independent. */
export function sortedProposalIds(proposals) {
  const ids = Array.isArray(proposals)
    ? proposals.map((proposal) => (typeof proposal === 'string' ? proposal : proposal?.proposal_id))
    : [];
  return [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))].sort();
}

export function proposalSetSha256ForIds(ids) {
  const sorted = Array.isArray(ids)
    ? [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))].sort()
    : [];
  return sha256Text(canonicalJson(sorted));
}

/** `null` means "this round has no final plan"; it still hashes, to the canonical text `null`. */
export function finalPlanSha256(payload) {
  return sha256Text(canonicalJson(payload === undefined ? null : payload));
}

function ballotCounts(round) {
  const counts = {};
  const ballots = round?.ballots;
  if (ballots === null || typeof ballots !== 'object') return counts;
  for (const [machineId, ballot] of Object.entries(ballots)) {
    if (typeof machineId !== 'string' || machineId === '') continue;
    const count = Array.isArray(ballot?.items) ? ballot.items.length : Number(ballot?.count);
    counts[machineId] = Number.isSafeInteger(count) && count >= 0 ? count : 0;
  }
  return counts;
}

/**
 * The exact object `state_sha256` is computed over.
 *
 * @param {object} round
 * @param {{status?: string|null, finalPlanSha256?: string|null}} [options]
 *   `status` overrides the round's status (a `close` frame declares the state it closed in).
 *   `finalPlanSha256` is `undefined` to use the round's own plan, `null` to force "no plan"
 *   (the tally stage, where the plan has not been released yet).
 */
export function controlProjection(round, { status = undefined, finalPlanSha256: planSha } = {}) {
  const roundStatus = String((status === undefined ? round?.status : status) ?? 'unknown').slice(0, 32);
  const ids = sortedProposalIds(round?.proposals);
  const plan = planSha === undefined
    ? finalPlanSha256(round?.final_plan ?? null)
    : planSha;
  return {
    round_status: roundStatus,
    stage: canonicalStage(roundStatus),
    proposal_ids: ids,
    ballot_counts: ballotCounts(round),
    final_plan_sha256: plan,
  };
}

export function stateSha256For(round, options) {
  return sha256Text(canonicalJson(controlProjection(round, options)));
}

export { sha256Text };
