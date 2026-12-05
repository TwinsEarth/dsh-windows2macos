/**
 * v3.9.9: the receipt side of `w2m.joint.relay/1`.
 *
 * 3.9.8 taught a receiver to distrust the relay about *authority* (whose frame is this) and about
 * *state* (is this the round I hold). This module covers the remaining control traffic that used to
 * be validated by the relay frame schema and then dropped on the floor:
 *
 * - a ballot larger than one frame is paged, and a ballot missing a page is not a ballot;
 * - a report is acknowledged, and the acknowledgements are counted per machine;
 * - a merge is announced against a specific approval hash and reports its outcome against that same
 *   hash, so a merge cannot be recorded under an approval that authorised something else;
 * - a heartbeat is a transport lease, never a progress report and never a status change.
 *
 * Two rules run through all four:
 *
 * 1. Nothing here moves `round.status`. A receipt records what a peer said; only the close frame and
 *    the local dispatch gate change what the round *is*.
 * 2. Every check that fails fails closed with a code. A receipt that cannot be justified is not
 *    stored "for later"; it is refused, so an operator sees the refusal instead of a silent absence.
 */
import { createHash } from 'node:crypto';

import { canonicalJson } from '../../util/canonical-json.mjs';
import { finalPlanSha256 } from '../../util/joint-canonical.mjs';
import { ROUND_STATUS } from './protocol.mjs';

/** One ballot page may not exceed the frame's array limit; the byte budget keeps bodies < 9 KiB. */
export const JOINT_BALLOT_PAGE_MAX_ITEMS = 16;
export const JOINT_BALLOT_PAGE_MAX_BYTES = 4096;
/**
 * A ballot may declare any page count; a receiver must still bound what it is willing to store.
 * 256 pages is 4096 items at the frame limit -- far beyond a 64-proposal round, and small enough
 * that a hostile `pages` field cannot be used to make a receiver hold an unbounded page table.
 */
export const JOINT_BALLOT_MAX_PAGES = 256;
export const JOINT_MERGE_STATUSES = Object.freeze(['merged', 'conflict', 'failed', 'blocked']);
export const JOINT_DEFAULT_LEASE_MS = 30_000;
/** A lease is honoured for one extra interval: a single dropped heartbeat is not a dead machine. */
export const JOINT_LEASE_GRACE = 2;

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function fail(code, detail = {}) {
  return { ok: false, code, detail };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function participantIds(round) {
  return Array.isArray(round?.participants)
    ? round.participants.map((entry) => entry?.machine_id).filter((id) => typeof id === 'string')
    : [];
}

function eventOf(round, type, extra = {}, now = Date.now()) {
  return [...(round?.events ?? []), { at: Math.floor(now), type, ...extra }].slice(-500);
}

/**
 * The digest every page of one ballot commits to. It covers the ballot id and the FULL item list,
 * so page 2 and page 7 are provably pages of the same ballot and an assembled ballot is provably the
 * ballot the author meant to cast. Item order is the author's order and is preserved.
 */
export function canonicalBallotSha256(ballotId, items) {
  return sha256(canonicalJson({ ballot_id: String(ballotId ?? ''), items: Array.isArray(items) ? items : [] }));
}

/**
 * Split a ballot into frame-sized pages. Returns `[]` for an empty ballot so the caller can refuse
 * rather than publish a page with no items.
 */
export function chunkBallot(ballotId, items) {
  const all = Array.isArray(items) ? items : [];
  if (all.length === 0) return [];
  const ballotSha256 = canonicalBallotSha256(ballotId, all);
  const chunks = [];
  let current = [];
  let bytes = 0;
  for (const item of all) {
    const size = Buffer.byteLength(JSON.stringify(item), 'utf8');
    const overflow = current.length >= JOINT_BALLOT_PAGE_MAX_ITEMS || bytes + size > JOINT_BALLOT_PAGE_MAX_BYTES;
    if (current.length > 0 && overflow) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks.map((chunk, index) => ({
    ballot_id: String(ballotId ?? ''),
    page: index + 1,
    pages: chunks.length,
    items: chunk,
    ballot_sha256: ballotSha256,
  }));
}

function ballotPageKey(stage, from, ballotId) {
  return `${stage}\u0000${from}\u0000${ballotId}`;
}

/**
 * The digest a 3.9.8 publisher computed: it folded `page`/`pages` into the hashed object. Paging did
 * not exist then, so every such ballot is single-page and the constant fields bind nothing the
 * canonical digest does not already bind. Accepting it for `pages === 1` keeps a 3.9.8 peer's ballot
 * readable; a multi-page ballot must use the canonical digest, where the shared value is what makes
 * the pages provably one ballot.
 */
function legacyBallotSha256(ballotId, items) {
  return sha256(JSON.stringify({ ballot_id: String(ballotId ?? ''), page: 1, pages: 1, items }));
}

/**
 * Accept one page of a (possibly paged) ballot.
 *
 * The round is the storage: `relay_ballot_pages` keeps the pages seen so far, keyed by stage, author
 * and ballot id, so a page that arrives after a restart is still joined to its siblings. A page never
 * becomes a ballot on its own -- `complete` is only true once every page 1..pages is present AND the
 * reassembled items hash to the declared `ballot_sha256`.
 *
 * @returns {{ok:true, complete:false, waiting_for:number[]} |
 *           {ok:true, complete:true, items:object[], ballot_id:string, pages:number} |
 *           {ok:false, code:string, detail?:object}}
 */
export function acceptBallotPage({ round, from, stage = 'initial', body, now = Date.now() }) {
  if (!isObject(body)) return fail('JOINT_BALLOT_PAGE_INVALID', { field: 'body' });
  const ballotId = body.ballot_id;
  const page = body.page;
  const pages = body.pages;
  if (typeof ballotId !== 'string' || ballotId === '') return fail('JOINT_BALLOT_PAGE_INVALID', { field: 'ballot_id' });
  if (!Number.isSafeInteger(page) || page < 1) return fail('JOINT_BALLOT_PAGE_INVALID', { field: 'page' });
  if (!Number.isSafeInteger(pages) || pages < 1) return fail('JOINT_BALLOT_PAGE_INVALID', { field: 'pages' });
  if (page > pages) return fail('JOINT_BALLOT_PAGE_INVALID', { field: 'page', page, pages });
  if (pages > JOINT_BALLOT_MAX_PAGES) return fail('JOINT_BALLOT_PAGE_LIMIT', { field: 'pages', pages });
  if (!Array.isArray(body.items)) return fail('JOINT_BALLOT_PAGE_INVALID', { field: 'items' });
  if (typeof body.ballot_sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(body.ballot_sha256)) {
    return fail('JOINT_BALLOT_PAGE_INVALID', { field: 'ballot_sha256' });
  }
  const key = ballotPageKey(stage, from, ballotId);
  const store = { ...(round.relay_ballot_pages ?? {}) };
  const existing = store[key] ?? null;
  if (existing !== null) {
    // A second ballot id under one author is a re-cast, not a page: refusing keeps the pool stable.
    if (existing.pages !== pages || existing.ballot_sha256 !== body.ballot_sha256) {
      return fail('JOINT_BALLOT_PAGE_CONFLICT', {
        ballot_id: ballotId,
        pages: { known: existing.pages, got: pages },
        ballot_sha256: { known: existing.ballot_sha256, got: body.ballot_sha256 },
      });
    }
  }
  const pagesById = { ...(existing?.items_by_page ?? {}) };
  const stored = pagesById[String(page)];
  // Re-sent page: accepted only if it is byte-identical, so a relay cannot swap one page later.
  if (stored !== undefined && canonicalJson(stored) !== canonicalJson(body.items)) {
    return fail('JOINT_BALLOT_PAGE_CONFLICT', { ballot_id: ballotId, page });
  }
  pagesById[String(page)] = body.items;
  const nextEntry = {
    stage,
    ballot_id: ballotId,
    pages,
    ballot_sha256: body.ballot_sha256,
    items_by_page: pagesById,
    updated_at: Math.floor(now),
  };
  const waitingFor = [];
  for (let index = 1; index <= pages; index += 1) {
    if (pagesById[String(index)] === undefined) waitingFor.push(index);
  }
  const nextRound = {
    ...round,
    relay_ballot_pages: { ...store, [key]: nextEntry },
    updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
  };
  if (waitingFor.length > 0) {
    return { ok: true, complete: false, waiting_for: waitingFor, round: nextRound, ballot_id: ballotId, pages };
  }
  const items = [];
  for (let index = 1; index <= pages; index += 1) items.push(...pagesById[String(index)]);
  const actual = canonicalBallotSha256(ballotId, items);
  const legacy = pages === 1 ? legacyBallotSha256(ballotId, items) : null;
  if (actual !== body.ballot_sha256 && legacy !== body.ballot_sha256) {
    // The pages are individually fine but together they are not the ballot that was committed to.
    // Drop the whole entry: keeping a half-valid ballot invites a tally over the wrong pool.
    const cleared = { ...store };
    delete cleared[key];
    return fail('JOINT_BALLOT_PAGE_HASH_MISMATCH', {
      ballot_id: ballotId,
      declared: body.ballot_sha256,
      actual,
      round: { ...nextRound, relay_ballot_pages: cleared },
    });
  }
  const done = { ...store };
  delete done[key];
  return {
    ok: true,
    complete: true,
    items,
    ballot_id: ballotId,
    pages,
    round: { ...nextRound, relay_ballot_pages: done },
  };
}

/**
 * Drop the stored pages of one ballot. Called after the assembled ballot has been applied: leaving
 * the half-table behind would make `incompleteBallots` list a ballot that is already counted, and a
 * tally publisher would refuse forever.
 */
export function clearBallotPages({ round, stage = 'initial', from, ballotId }) {
  const key = ballotPageKey(stage, from, ballotId);
  const store = { ...(round?.relay_ballot_pages ?? {}) };
  if (store[key] === undefined) return { ok: true, round, cleared: false };
  delete store[key];
  return { ok: true, round: { ...round, relay_ballot_pages: store }, cleared: true };
}

/**
 * Ballots whose pages are not all present. A tally over such a round would rank a pool that the
 * author never voted on, so the tally publisher must refuse while this list is non-empty.
 */
export function incompleteBallots(round) {
  const pages = round?.relay_ballot_pages ?? {};
  return Object.values(pages)
    .filter((entry) => isObject(entry))
    .map((entry) => {
      const seen = Object.keys(entry.items_by_page ?? {}).map(Number);
      const missing = [];
      for (let index = 1; index <= entry.pages; index += 1) {
        if (!seen.includes(index)) missing.push(index);
      }
      return { ballot_id: entry.ballot_id, stage: entry.stage, pages: entry.pages, missing_pages: missing };
    })
    .filter((entry) => entry.missing_pages.length > 0);
}

/**
 * Record what one machine said about a report. `ack` is either `received` (the manifest and its
 * content were read) or `content_missing` (the manifest arrived but the content plane did not serve
 * it). Both are recorded: an ack that hides a content failure would make a lost report look delivered.
 */
export function applyReceivedReportAck({ round, from, body, now = Date.now() }) {
  if (!isObject(body)) return fail('JOINT_REPORT_ACK_INVALID', { field: 'body' });
  if (!participantIds(round).includes(from)) return fail('JOINT_REPORT_ACK_NOT_PARTICIPANT', { machine_id: from });
  if (body.ack !== 'received' && body.ack !== 'content_missing') {
    return fail('JOINT_REPORT_ACK_INVALID', { field: 'ack' });
  }
  const reportId = body.report_id;
  if (typeof reportId !== 'string' || reportId === '') return fail('JOINT_REPORT_ACK_INVALID', { field: 'report_id' });
  const reports = Array.isArray(round.reports) ? round.reports : [];
  if (!reports.some((report) => report?.report_id === reportId)) {
    return fail('JOINT_REPORT_ACK_UNKNOWN', { report_id: reportId });
  }
  const existing = (round.relay_report_acks ?? {})[reportId]?.[from] ?? null;
  const entry = { ack: body.ack, offset: Number.isSafeInteger(body.offset) ? body.offset : null, at: Math.floor(now) };
  if (existing !== null && existing.ack === entry.ack && existing.offset === entry.offset) {
    return { ok: true, round, reused: true, ack: existing };
  }
  // A later `content_missing` may follow an earlier `received` for the same report? No: the machine
  // read it or it did not. A flip means one of the two acks is wrong, and neither can be trusted.
  if (existing !== null && existing.ack !== entry.ack) {
    return fail('JOINT_REPORT_ACK_CONFLICT', { report_id: reportId, known: existing.ack, got: entry.ack });
  }
  return {
    ok: true,
    round: {
      ...round,
      relay_report_acks: {
        ...(round.relay_report_acks ?? {}),
        [reportId]: { ...((round.relay_report_acks ?? {})[reportId] ?? {}), [from]: entry },
      },
      events: eventOf(round, `report.ack.${entry.ack}`, { report_id: reportId, machine_id: from }, now),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
    ack: entry,
    reused: false,
  };
}

/**
 * Who has answered for a report. The author is never "missing" from its own report.
 *
 * `partial` is the honest middle state: some participants answered, some did not. It is deliberately
 * separate from `missing` so a caller cannot round "three of five" up to "delivered".
 */
export function reportAckState({ round, report_id: reportId }) {
  const reports = Array.isArray(round?.reports) ? round.reports : [];
  const report = reports.find((entry) => entry?.report_id === reportId) ?? null;
  const author = report?.machine_id ?? null;
  const expected = participantIds(round).filter((id) => id !== author).sort();
  const acks = (round?.relay_report_acks ?? {})[reportId] ?? {};
  const received = [];
  const contentMissing = [];
  const missing = [];
  for (const machineId of expected) {
    const entry = acks[machineId];
    if (entry === undefined) missing.push(machineId);
    else if (entry.ack === 'received') received.push(machineId);
    else contentMissing.push(machineId);
  }
  const answered = received.length + contentMissing.length;
  const state = expected.length === 0
    ? 'complete'
    : answered === 0
      ? 'pending'
      : answered === expected.length
        ? (contentMissing.length === 0 ? 'complete' : 'partial')
        : 'partial';
  return {
    report_id: reportId ?? null,
    author_machine_id: author,
    expected,
    received,
    content_missing: contentMissing,
    missing,
    answered: answered,
    state,
  };
}

/**
 * A merge announcement is worth nothing without the approval it claims. The receiver therefore
 * compares the frame against ITS OWN approval record for the final plan:
 *
 * - the plan hash must be this round's final plan, or the merge is against different bytes;
 * - the approval hash must be the local one, or the merge is authorised by something else;
 * - the stage must be `final` on both sides, or an analysis approval is being reused;
 * - the expiry must agree and must not have passed, or a spent approval is being replayed.
 *
 * `merged` is not decided here. This only records that a merge was announced under a valid
 * approval; whoever runs the merge calls `assertMergeAllowed` first.
 */
export function applyReceivedMergeReady({ round, from, body, localApproval = null, now = Date.now() }) {
  if (!isObject(body)) return fail('JOINT_MERGE_READY_INVALID', { field: 'body' });
  if (round?.initiator?.machine_id !== from) return fail('JOINT_MERGE_NOT_INITIATOR', { machine_id: from });
  const localPlanSha = finalPlanSha256(round?.final_plan ?? null);
  if (body.final_plan_sha256 !== localPlanSha) {
    return fail('JOINT_MERGE_PLAN_MISMATCH', { expected: localPlanSha, got: body.final_plan_sha256 ?? null });
  }
  if (localApproval === null || localApproval === undefined) {
    return fail('JOINT_MERGE_APPROVAL_MISSING', { merge_id: body.merge_id ?? null });
  }
  if (localApproval.approval_sha256 !== body.approval_sha256) {
    return fail('JOINT_MERGE_APPROVAL_MISMATCH', {
      expected: localApproval.approval_sha256 ?? null,
      got: body.approval_sha256 ?? null,
    });
  }
  const localStage = localApproval.stage === undefined || localApproval.stage === null ? 'plan' : String(localApproval.stage);
  if (String(body.approval_stage ?? '') !== localStage || localStage !== 'final') {
    return fail('JOINT_MERGE_APPROVAL_STAGE', { expected: 'final', local: localStage, got: body.approval_stage ?? null });
  }
  const localExpires = Date.parse(String(localApproval.expires_at ?? ''));
  if (!Number.isFinite(localExpires)) return fail('JOINT_MERGE_APPROVAL_EXPIRY_INVALID', { expires_at: localApproval.expires_at ?? null });
  if (body.approval_expires_at !== localExpires) {
    return fail('JOINT_MERGE_APPROVAL_EXPIRY_MISMATCH', { expected: localExpires, got: body.approval_expires_at ?? null });
  }
  if (Math.floor(now) >= localExpires) {
    return fail('JOINT_MERGE_APPROVAL_EXPIRED', { expires_at: localExpires, now: Math.floor(now) });
  }
  if (typeof body.merge_id !== 'string' || body.merge_id === '') return fail('JOINT_MERGE_READY_INVALID', { field: 'merge_id' });
  const ready = {
    merge_id: body.merge_id,
    approval_id: body.approval_id ?? null,
    approval_sha256: body.approval_sha256,
    approval_stage: localStage,
    approval_expires_at: localExpires,
    base_commit: body.base_commit,
    patch_commit: body.patch_commit,
    final_plan_sha256: body.final_plan_sha256,
    from,
    at: Math.floor(now),
  };
  const known = round.relay_merge_ready ?? null;
  if (known !== null && known.merge_id === ready.merge_id) {
    if (known.approval_sha256 !== ready.approval_sha256 || known.final_plan_sha256 !== ready.final_plan_sha256) {
      return fail('JOINT_MERGE_READY_CONFLICT', {
        merge_id: ready.merge_id,
        approval_sha256: { known: known.approval_sha256, got: ready.approval_sha256 },
        final_plan_sha256: { known: known.final_plan_sha256, got: ready.final_plan_sha256 },
      });
    }
    return { ok: true, round, reused: true, merge_ready: known };
  }
  if (known !== null) return fail('JOINT_MERGE_ID_CONFLICT', { known: known.merge_id, got: ready.merge_id });
  return {
    ok: true,
    round: {
      ...round,
      relay_merge_ready: ready,
      events: eventOf(round, 'merge.ready.received', { merge_id: ready.merge_id }, now),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
    merge_ready: ready,
    reused: false,
  };
}

/**
 * A merge result is only meaningful against the announcement it belongs to:
 *
 * - it must name a merge this machine was told about (`JOINT_MERGE_UNKNOWN` otherwise);
 * - it must carry the same approval hash as that announcement, so a result cannot be filed under a
 *   different decision than the one that authorised the work;
 * - `merged` requires a result commit and zero failing tests. A "merged" with a failed test run is a
 *   claim, not an outcome, and is refused rather than stored.
 */
export function applyReceivedMergeResult({ round, from, body, now = Date.now() }) {
  if (!isObject(body)) return fail('JOINT_MERGE_RESULT_INVALID', { field: 'body' });
  const ready = round?.relay_merge_ready ?? null;
  if (ready === null || ready.merge_id !== body.merge_id) {
    return fail('JOINT_MERGE_UNKNOWN', { merge_id: body.merge_id ?? null, known: ready?.merge_id ?? null });
  }
  if (body.approval_sha256 !== ready.approval_sha256) {
    return fail('JOINT_MERGE_APPROVAL_MISMATCH', { expected: ready.approval_sha256, got: body.approval_sha256 ?? null });
  }
  const status = String(body.status ?? '');
  if (!JOINT_MERGE_STATUSES.includes(status)) {
    return fail('JOINT_MERGE_RESULT_INVALID', { field: 'status', status });
  }
  const tests = isObject(body.tests) ? body.tests : null;
  if (tests === null) return fail('JOINT_MERGE_RESULT_INVALID', { field: 'tests' });
  const merged = status === 'merged';
  if (merged && (typeof body.result_commit !== 'string' || body.result_commit === '')) {
    return fail('JOINT_MERGE_RESULT_INVALID', { field: 'result_commit', reason: 'merged_without_commit' });
  }
  if (merged && Number(tests.failed) !== 0) {
    return fail('JOINT_MERGE_RESULT_INVALID', { field: 'tests.failed', tests_failed: tests.failed ?? null });
  }
  const result = {
    merge_id: body.merge_id,
    approval_sha256: body.approval_sha256,
    status,
    result_commit: body.result_commit ?? null,
    tests: {
      total: Number(tests.total ?? 0),
      passed: Number(tests.passed ?? 0),
      failed: Number(tests.failed ?? 0),
      skipped: Number(tests.skipped ?? 0),
    },
    error_code: body.error_code ?? null,
    artifact_hashes: Array.isArray(body.artifact_hashes) ? body.artifact_hashes.slice(0, 16) : [],
    from,
    at: Math.floor(now),
  };
  const known = round.relay_merge_result ?? null;
  if (known !== null && known.merge_id === result.merge_id) {
    if (known.status !== result.status || known.approval_sha256 !== result.approval_sha256
      || (known.result_commit ?? null) !== (result.result_commit ?? null)) {
      return fail('JOINT_MERGE_RESULT_CONFLICT', {
        merge_id: result.merge_id,
        status: { known: known.status, got: result.status },
      });
    }
    return { ok: true, round, reused: true, merge_result: known };
  }
  return {
    ok: true,
    round: {
      ...round,
      relay_merge_result: result,
      events: eventOf(round, 'merge.result.received', { merge_id: result.merge_id, status }, now),
      updated_at: Math.max(round.updated_at ?? 0, Math.floor(now)),
    },
    merge_result: result,
    reused: false,
  };
}

/**
 * The local gate in front of any merge work. Being told "merge ready" is not permission to merge:
 * the local approval record must still be present, for the same final plan, at the same hash, at the
 * final stage, and unexpired. This is the same contract `applyReceivedMergeReady` enforces, applied
 * again at the moment it matters, because a round can sit between the announcement and the merge for
 * longer than the approval's lifetime.
 */
export function assertMergeAllowed({ round, merge_id: mergeId = null, localApproval = null, now = Date.now() }) {
  const ready = round?.relay_merge_ready ?? null;
  if (ready === null) return fail('JOINT_MERGE_NOT_READY', {});
  if (mergeId !== null && ready.merge_id !== mergeId) {
    return fail('JOINT_MERGE_UNKNOWN', { merge_id: mergeId, known: ready.merge_id });
  }
  if (localApproval === null || localApproval === undefined) {
    return fail('JOINT_MERGE_APPROVAL_MISSING', { merge_id: ready.merge_id });
  }
  if (localApproval.approval_sha256 !== ready.approval_sha256) {
    return fail('JOINT_MERGE_APPROVAL_MISMATCH', {
      expected: localApproval.approval_sha256 ?? null,
      got: ready.approval_sha256,
    });
  }
  const localStage = localApproval.stage === undefined || localApproval.stage === null ? 'plan' : String(localApproval.stage);
  if (localStage !== 'final') return fail('JOINT_MERGE_APPROVAL_STAGE', { expected: 'final', local: localStage });
  const localExpires = Date.parse(String(localApproval.expires_at ?? ''));
  if (!Number.isFinite(localExpires)) return fail('JOINT_MERGE_APPROVAL_EXPIRY_INVALID', { expires_at: localApproval.expires_at ?? null });
  if (Math.floor(now) >= localExpires) return fail('JOINT_MERGE_APPROVAL_EXPIRED', { expires_at: localExpires, now: Math.floor(now) });
  const planSha = finalPlanSha256(round?.final_plan ?? null);
  if (planSha !== ready.final_plan_sha256) return fail('JOINT_MERGE_PLAN_MISMATCH', { expected: planSha, got: ready.final_plan_sha256 });
  return { ok: true, merge_id: ready.merge_id, approval_sha256: ready.approval_sha256 };
}

/**
 * A relay heartbeat is a transport lease: "I am still pulling this round". It is not progress (that
 * is a report) and it may not move the round's status. Storing it separately from the local
 * `heartbeats` map keeps the two vocabularies from contaminating each other.
 */
export function applyReceivedHeartbeat({ round, from, body, now = Date.now() }) {
  if (!participantIds(round).includes(from)) return fail('JOINT_HEARTBEAT_NOT_PARTICIPANT', { machine_id: from });
  if (!isObject(body)) return fail('JOINT_HEARTBEAT_INVALID', { field: 'body' });
  const at = Math.floor(now);
  const leaseMs = Number.isSafeInteger(body.lease_ms) && body.lease_ms > 0
    ? Math.min(body.lease_ms, 600_000)
    : JOINT_DEFAULT_LEASE_MS;
  const entry = {
    at,
    transport_state: String(body.transport_state ?? 'unknown').slice(0, 32),
    stage: String(body.stage ?? 'unknown').slice(0, 32),
    offset: Number.isSafeInteger(body.offset) ? body.offset : null,
    lease_ms: leaseMs,
  };
  const known = (round.relay_heartbeats ?? {})[from] ?? null;
  // Heartbeats are monotonic in time: an older one arriving late must not rewind a newer lease.
  if (known !== null && known.at > entry.at) return { ok: true, round, reused: true, heartbeat: known };
  return {
    ok: true,
    round: {
      ...round,
      relay_heartbeats: { ...(round.relay_heartbeats ?? {}), [from]: entry },
      updated_at: Math.max(round.updated_at ?? 0, at),
    },
    heartbeat: entry,
    reused: false,
  };
}

/**
 * Which peers have let their lease lapse. `self` is supplied by the caller: the round object does
 * not know which machine is reading it, and guessing (or reading a field that never existed) would
 * either report the reader as stale or drop a real peer. `closed` and `cancelled` rounds have no
 * live peers: a terminal round does not fail liveness, it simply ends it.
 */
export function peerLiveness({ round, self = null, now = Date.now(), grace = JOINT_LEASE_GRACE }) {
  const terminal = round?.status === ROUND_STATUS.CLOSED || round?.status === ROUND_STATUS.CANCELLED
    || round?.status === ROUND_STATUS.RELEASE_READY;
  const heartbeats = round?.relay_heartbeats ?? {};
  const peers = [];
  for (const machineId of participantIds(round)) {
    if (self !== null && machineId === self) continue;
    const entry = heartbeats[machineId] ?? null;
    if (entry === null) {
      peers.push({ machine_id: machineId, state: terminal ? 'terminal' : 'unknown', age_ms: null, lease_ms: null });
      continue;
    }
    const age = Math.max(0, Math.floor(now) - entry.at);
    const limit = entry.lease_ms * grace;
    peers.push({
      machine_id: machineId,
      state: terminal ? 'terminal' : (age > limit ? 'stale' : 'alive'),
      age_ms: age,
      lease_ms: entry.lease_ms,
      transport_state: entry.transport_state,
      last_offset: entry.offset,
    });
  }
  return {
    peers,
    stale: peers.filter((peer) => peer.state === 'stale').map((peer) => peer.machine_id),
    alive: peers.filter((peer) => peer.state === 'alive').map((peer) => peer.machine_id),
  };
}

/**
 * How far behind each machine is on acknowledging the log. `lag` is measured against the round's
 * head offset: a machine that has acked everything has lag 0, one that has never acked has lag equal
 * to the head. This is the only honest "did they see it" number -- a heartbeat says a machine is
 * connected, not that it read the frames.
 */
export function ackLag({ acks, headOffset, participants = [] }) {
  const map = isObject(acks) ? acks : {};
  const head = Number.isSafeInteger(headOffset) ? headOffset : 0;
  const ids = participants.length > 0
    ? participants
    : Object.keys(map);
  const rows = ids.map((machineId) => {
    const entry = map[machineId] ?? null;
    const offset = entry !== null && Number.isSafeInteger(entry.offset) ? entry.offset : null;
    return {
      machine_id: machineId,
      acked_offset: offset,
      lag: offset === null ? head : Math.max(0, head - offset),
      never_acked: offset === null,
    };
  });
  const maxLag = rows.reduce((worst, row) => Math.max(worst, row.lag), 0);
  return {
    head_offset: head,
    max_lag: maxLag,
    behind: rows.filter((row) => row.lag > 0).map((row) => row.machine_id),
    rows,
  };
}

/**
 * The machines whose final ballot the round actually needs.
 *
 * This mirrors `tallyRound`: with a judge the judge's ballot IS the decision and everyone else is
 * advisory; without a judge every non-abandoned participant must vote. Anything that reports a
 * "required" set differently from this would disagree with the tally it is supposed to describe.
 */
export function requiredMachines({ round }) {
  const judge = round?.judge_machine_id ?? null;
  const abandoned = new Set(Array.isArray(round?.abandoned_machines) ? round.abandoned_machines : []);
  const participants = participantIds(round).filter((id) => !abandoned.has(id));
  return judge === null ? participants : participants.filter((id) => id === judge);
}

/**
 * Participants that never answered at all -- no final ballot and no advisory ballot.
 *
 * These are the machines a close can honestly report as missing. A machine that cast an advisory
 * ballot did participate; calling it missing because its vote does not rank would be a lie about
 * what happened.
 */
export function missingMachinesAtClose({ round }) {
  const abandoned = new Set(Array.isArray(round?.abandoned_machines) ? round.abandoned_machines : []);
  const ballots = round?.ballots ?? {};
  const advisory = round?.advisory_ballots ?? {};
  return participantIds(round)
    .filter((id) => !abandoned.has(id))
    .filter((id) => ballots[id] === undefined && advisory[id] === undefined)
    .sort();
}

/**
 * Cross-check a close's declared `missing_machines` against the ballots this machine actually holds.
 *
 * The check is one-directional on purpose. A slow receiver holds a SUBSET of the ballots the closer
 * saw, so "the closer has votes I do not" is ordinary delivery lag and must not stall a close. The
 * reverse is a contradiction: if this machine holds X's ballot -- final or advisory -- X answered,
 * and a close that lists X as missing closed over a participant that did respond. That is refused.
 *
 * @returns {{ok:true, lagging:string[]} | {ok:false, code:string, detail:object}}
 */
export function checkCloseMissingMachines({ round, declared = [] }) {
  if (!Array.isArray(declared)) return fail('JOINT_CLOSE_MISSING_MACHINES_INVALID', { declared });
  const ballots = round?.ballots ?? {};
  const advisory = round?.advisory_ballots ?? {};
  const declaredSet = new Set(declared.filter((id) => typeof id === 'string'));
  const contradicted = participantIds(round)
    .filter((id) => (ballots[id] !== undefined || advisory[id] !== undefined) && declaredSet.has(id))
    .sort();
  if (contradicted.length > 0) {
    return fail('JOINT_CLOSE_MISSING_MACHINES_MISMATCH', { contradicted });
  }
  const held = (id) => ballots[id] !== undefined || advisory[id] !== undefined;
  return {
    ok: true,
    lagging: participantIds(round)
      .filter((id) => !held(id) && !declaredSet.has(id))
      .sort(),
  };
}

/**
 * Whether the round holds enough deciding votes to be tallied at all.
 *
 * This is `tallyRound`'s rule, not an invented one. With a judge, the judge's ballot is the whole
 * decision and other ballots are advisory, so only the judge's presence is required. Without a
 * judge, a short pool needs at least two deciding ballots (`JOINT_SCORE_QUORUM`); a full pool is
 * complete by definition. `min_votes` is reported alongside because the published tally has to be
 * cross-checked against it, but it is not the rule that decides whether a tally may exist.
 */
export function quorumState({ round }) {
  const participants = participantIds(round);
  const ballots = round?.ballots ?? {};
  const required = requiredMachines({ round });
  const cast = required.filter((machineId) => ballots[machineId] !== undefined);
  const minVotes = Number.isSafeInteger(round?.quorum?.min_votes) ? round.quorum.min_votes : participants.length;
  const minParticipants = Number.isSafeInteger(round?.quorum?.min_participants)
    ? round.quorum.min_participants
    : participants.length;
  const missingRequired = required.filter((machineId) => ballots[machineId] === undefined).sort();
  const judge = round?.judge_machine_id ?? null;
  const met = judge !== null
    ? missingRequired.length === 0
    : (missingRequired.length === 0 || cast.length >= 2);
  return {
    participants: participants.length,
    required: required.length,
    final_ballots: cast.length,
    min_votes: minVotes,
    min_participants: minParticipants,
    missing_required: missingRequired,
    missing_machines: missingMachinesAtClose({ round }),
    met,
  };
}

/**
 * The verdict a round's participation supports. Three states, no rounding up:
 *
 * - `blocked`: the tally this round supports would be refused -- a required final ballot is absent
 *   and the pool is too short to stand on two votes. There is no decision to publish.
 * - `partial`: a decision exists, but the evidence is short. Either the round was tallied with
 *   `allow_partial` over missing required ballots, or at least one participant never answered at
 *   all. A reader must be told which machines are absent.
 * - `success`: the decision stands and every non-abandoned participant answered.
 *
 * `ack_lag` is deliberately not part of the verdict. Lag says how far behind a machine is on reading
 * the log; ballots are what decide a round. A machine can be perfectly caught up and still abstain.
 */
export function roundOutcome({ round }) {
  const quorum = quorumState({ round });
  const tally = round?.tally ?? null;
  // A recorded tally marked partial is the closer admitting it counted a short pool on purpose.
  const allowedPartial = tally !== null && tally.partial === true;
  const short = quorum.met !== true || quorum.missing_required.length > 0;
  const verdict = short
    ? (allowedPartial ? 'partial' : 'blocked')
    : (quorum.missing_machines.length > 0 || allowedPartial ? 'partial' : 'success');
  return {
    verdict,
    quorum_met: quorum.met,
    final_ballots: quorum.final_ballots,
    required: quorum.required,
    min_votes: quorum.min_votes,
    missing_required: quorum.missing_required,
    missing_machines: quorum.missing_machines,
  };
}
