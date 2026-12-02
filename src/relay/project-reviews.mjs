/**
 * Project reviews (M5, v1.3.10-beta.16 slice).
 *
 * A review is a control-plane task: it points at a content-addressed patch/artifact and asks maintainers for a verdict. The
 * verdict is a decision record, not a mutable flag: "approve" and "changes_requested" accumulate as history, and the review
 * status follows from those records. That is what lets a merge gate ask "does this exact patch sha have an approval?" and get
 * an answer that cannot be edited afterwards.
 *
 * Rules (docs/COLLAB/M5-MULTI-CLIENT-PRIMITIVES.md §3):
 *  - only maintainer/owner may be a reviewer, and only the listed reviewers may decide;
 *  - nobody reviews their own request (an owner may override, and the override is recorded);
 *  - a reviewer may not record the same verdict twice; a second approve on the same review is a refusal, not a no-op;
 *  - any changes_requested closes the round; the submitter opens a new review for a new revision;
 *  - approvals reach required_approvals -> approved; a due date can expire a pending review.
 */
export const REVIEW_STATUSES = Object.freeze(['pending', 'approved', 'changes_requested', 'expired']);
export const REVIEW_DECISIONS = Object.freeze(['approve', 'changes_requested', 'comment']);
const REVIEWER_ROLES = Object.freeze(['maintainer', 'owner']);

export class ReviewError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'ReviewError';
    this.code = code;
    this.detail = detail;
  }
}

const memberKey = (member) => (member && typeof member.kind === 'string' && typeof member.id === 'string' ? member.kind + ':' + member.id : null);

export function createProjectReviews({ now = () => Date.now(), onEvent = null, idPrefix = '' } = {}) {
  const reviews = new Map();
  const idScope = typeof idPrefix === 'string' && idPrefix !== '' ? idPrefix + '-' : '';
  let counter = 0;
  let seq = 0;

  const emit = (type, payload) => {
    seq += 1;
    const event = { seq, type, at: new Date(now()).toISOString(), payload };
    if (typeof onEvent === 'function') onEvent(event);
    return event;
  };

  /** Expire pending reviews whose due date passed; each expiry is an event. */
  const expireDue = () => {
    const expired = [];
    for (const review of reviews.values()) {
      if (review.status === 'pending' && review.due_at_ms !== null && review.due_at_ms <= now()) {
        review.status = 'expired';
        expired.push(review);
        emit('review.expired', { review_id: review.review_id, project_id: review.project_id, target: review.target });
      }
    }
    return expired;
  };

  const describe = (review) => ({
    review_id: review.review_id,
    project_id: review.project_id,
    target: { ...review.target },
    requested_by: { ...review.requested_by },
    reviewers: review.reviewers.map((entry) => ({ ...entry })),
    required_approvals: review.required_approvals,
    status: review.status,
    decisions: review.decisions.map((decision) => ({ ...decision })),
    created_at: review.created_at,
    due_at: review.due_at,
    approvals: review.decisions.filter((decision) => decision.decision === 'approve').length,
  });

  const approvalsOf = (review) => new Set(review.decisions.filter((decision) => decision.decision === 'approve').map((decision) => memberKey(decision.reviewer))).size;

  const asIso = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : null);
  const idCounter = (id) => {
    const match = /(\d+)$/.exec(id);
    return match === null ? 0 : Number(match[1]);
  };

  /** Rebuild one internal review from a serialised row; null when the row cannot be a review. */
  const normalizeReviewRow = (row) => {
    if (row === null || typeof row !== 'object') return null;
    if (typeof row.review_id !== 'string' || row.review_id === '') return null;
    if (typeof row.project_id !== 'string' || row.project_id === '') return null;
    if (row.target === null || typeof row.target !== 'object') return null;
    if (!['patch', 'artifact'].includes(row.target.kind)) return null;
    if (!/^[0-9a-f]{64}$/.test(String(row.target.sha256 ?? ''))) return null;
    if (row.requested_by === null || typeof row.requested_by !== 'object' || typeof row.requested_by.kind !== 'string' || typeof row.requested_by.id !== 'string') return null;
    const reviewers = [];
    if (Array.isArray(row.reviewers)) {
      for (const reviewer of row.reviewers) {
        if (reviewer === null || typeof reviewer !== 'object' || typeof reviewer.kind !== 'string' || typeof reviewer.id !== 'string') continue;
        reviewers.push({ kind: reviewer.kind, id: reviewer.id });
      }
    }
    if (reviewers.length === 0) return null;
    if (!REVIEW_STATUSES.includes(row.status)) return null;
    const decisions = [];
    if (Array.isArray(row.decisions)) {
      for (const decision of row.decisions) {
        if (decision === null || typeof decision !== 'object') continue;
        if (!REVIEW_DECISIONS.includes(decision.decision)) continue;
        if (decision.reviewer === null || typeof decision.reviewer !== 'object' || typeof decision.reviewer.kind !== 'string' || typeof decision.reviewer.id !== 'string') continue;
        const decidedAt = asIso(decision.decided_at);
        if (decidedAt === null) continue;
        decisions.push({
          reviewer: { kind: decision.reviewer.kind, id: decision.reviewer.id },
          decision: decision.decision,
          comment: typeof decision.comment === 'string' ? decision.comment : null,
          findings: Array.isArray(decision.findings) ? decision.findings.map((finding) => ({ file: finding?.file ?? null, line: Number.isInteger(finding?.line) ? finding.line : null, severity: finding?.severity ?? null, text: finding?.text ?? null })) : [],
          decided_at: decidedAt,
        });
      }
    }
    const createdAt = asIso(row.created_at);
    if (createdAt === null) return null;
    const updatedAt = asIso(row.updated_at);
    const dueAtMs = Number.isFinite(row.due_at_ms) ? row.due_at_ms : (Number.isFinite(Date.parse(row.due_at)) ? Date.parse(row.due_at) : null);
    return {
      review_id: row.review_id,
      project_id: row.project_id,
      target: {
        kind: row.target.kind,
        sha256: String(row.target.sha256),
        source_task_id: typeof row.target.source_task_id === 'string' ? row.target.source_task_id : null,
        diffstat: row.target.diffstat ?? null,
      },
      requested_by: { ...row.requested_by },
      reviewers,
      required_approvals: Number.isInteger(row.required_approvals) && row.required_approvals >= 1 ? row.required_approvals : 1,
      status: row.status,
      decisions,
      created_at: createdAt,
      due_at: dueAtMs === null ? null : new Date(dueAtMs).toISOString(),
      due_at_ms: dueAtMs,
      ...(updatedAt === null ? {} : { updated_at: updatedAt }),
    };
  };

  return {
    create({ projectId, target, requestedBy, reviewers, requiredApprovals = 1, dueAt = null, roleOf = null, allowSelfReview = false }) {
      if (typeof projectId !== 'string' || projectId === '') throw new ReviewError('INVALID_PROJECT', 'project_id is required');
      if (!target || typeof target !== 'object' || !/^[0-9a-f]{64}$/.test(String(target.sha256 ?? ''))) throw new ReviewError('INVALID_TARGET', 'target needs a sha256', { target });
      if (!['patch', 'artifact'].includes(target.kind)) throw new ReviewError('INVALID_TARGET', 'target.kind must be patch or artifact', { kind: target.kind });
      if (memberKey(requestedBy) === null) throw new ReviewError('INVALID_REQUESTER', 'requested_by needs kind and id');
      if (!Array.isArray(reviewers) || reviewers.length === 0) throw new ReviewError('INVALID_REVIEWERS', 'at least one reviewer is required');
      if (!Number.isInteger(requiredApprovals) || requiredApprovals < 1) throw new ReviewError('INVALID_APPROVALS', 'required_approvals must be a positive integer');
      for (const reviewer of reviewers) {
        if (memberKey(reviewer) === null) throw new ReviewError('INVALID_REVIEWERS', 'every reviewer needs kind and id', { reviewer });
        if (memberKey(reviewer) === memberKey(requestedBy) && !allowSelfReview) {
          return { ok: false, code: 'REVIEW_SELF_NOT_ALLOWED', reviewer };
        }
        if (typeof roleOf === 'function') {
          const role = roleOf(reviewer);
          if (!REVIEWER_ROLES.includes(role)) return { ok: false, code: 'REVIEW_PERMISSION', reviewer, role, required_role: 'maintainer' };
        }
      }
      counter += 1;
      const reviewId = 'rv-' + idScope + String(counter).padStart(6, '0');
      const dueMs = dueAt === null ? null : Date.parse(dueAt);
      const review = {
        review_id: reviewId,
        project_id: projectId,
        target: { kind: target.kind, sha256: String(target.sha256), source_task_id: target.source_task_id ?? null, diffstat: target.diffstat ?? null },
        requested_by: { ...requestedBy },
        reviewers: reviewers.map((reviewer) => ({ kind: reviewer.kind, id: reviewer.id })),
        required_approvals: requiredApprovals,
        status: 'pending',
        decisions: [],
        created_at: new Date(now()).toISOString(),
        due_at: dueMs === null || Number.isNaN(dueMs) ? null : new Date(dueMs).toISOString(),
        due_at_ms: dueMs === null || Number.isNaN(dueMs) ? null : dueMs,
      };
      reviews.set(reviewId, review);
      emit('review.requested', { review_id: reviewId, project_id: projectId, target: review.target, requested_by: review.requested_by, reviewers: review.reviewers, required_approvals: requiredApprovals });
      if (allowSelfReview && reviewers.some((reviewer) => memberKey(reviewer) === memberKey(requestedBy))) {
        emit('review.self_review_override', { review_id: reviewId, project_id: projectId, requested_by: review.requested_by });
      }
      return { ok: true, review: describe(review) };
    },
    decide({ reviewId, reviewer, decision, comment = null, findings = [] }) {
      expireDue();
      const review = reviews.get(reviewId);
      if (review === undefined) return { ok: false, code: 'REVIEW_NOT_FOUND', review_id: reviewId };
      if (!REVIEW_DECISIONS.includes(decision)) throw new ReviewError('INVALID_DECISION', 'unknown decision', { decision });
      if (memberKey(reviewer) === null || !review.reviewers.some((entry) => memberKey(entry) === memberKey(reviewer))) {
        return { ok: false, code: 'REVIEW_PERMISSION', reviewer, reviewers: review.reviewers };
      }
      if (review.status === 'expired') return { ok: false, code: 'REVIEW_EXPIRED', review_id: reviewId };
      const sameDirection = review.decisions.some((existing) => memberKey(existing.reviewer) === memberKey(reviewer) && existing.decision === decision);
      if (sameDirection) return { ok: false, code: 'REVIEW_ALREADY_DECIDED', review_id: reviewId, decision };
      if (review.status === 'changes_requested' && decision !== 'comment') {
        return { ok: false, code: 'REVIEW_ALREADY_DECIDED', review_id: reviewId, status: review.status };
      }
      const record = {
        reviewer: { kind: reviewer.kind, id: reviewer.id },
        decision,
        comment: typeof comment === 'string' ? comment : null,
        findings: Array.isArray(findings) ? findings.map((finding) => ({ file: finding?.file ?? null, line: Number.isInteger(finding?.line) ? finding.line : null, severity: finding?.severity ?? null, text: finding?.text ?? null })) : [],
        decided_at: new Date(now()).toISOString(),
      };
      review.decisions.push(record);
      if (decision === 'approve' && review.status === 'pending' && approvalsOf(review) >= review.required_approvals) review.status = 'approved';
      if (decision === 'changes_requested') review.status = 'changes_requested';
      emit('review.decided', { review_id: reviewId, project_id: review.project_id, requested_at: review.created_at, reviewer: record.reviewer, decision, comment: record.comment, findings: record.findings, status: review.status });
      if (review.status === 'approved') emit('review.approved', { review_id: reviewId, project_id: review.project_id, target: review.target, approvals: approvalsOf(review) });
      if (review.status === 'changes_requested') emit('review.changes_requested', { review_id: reviewId, project_id: review.project_id, target: review.target, reviewer: record.reviewer });
      return { ok: true, review: describe(review), decision: record };
    },
    get({ reviewId }) {
      expireDue();
      const review = reviews.get(reviewId);
      return review === undefined ? null : describe(review);
    },
    list({ projectId, status = null }) {
      expireDue();
      return [...reviews.values()]
        .filter((review) => review.project_id === projectId && (status === null || review.status === status))
        .map((review) => ({ review_id: review.review_id, target: review.target, status: review.status, approvals: approvalsOf(review), required_approvals: review.required_approvals, created_at: review.created_at, due_at: review.due_at }));
    },
    /** Merge gate (§3.2): is this exact patch sha approved by a review on this project? */
    approvedFor({ projectId, sha256 }) {
      expireDue();
      const approved = [...reviews.values()].find((review) => review.project_id === projectId && review.status === 'approved' && review.target.sha256 === sha256);
      return approved === undefined ? { ok: false, code: 'REVIEW_REQUIRED', sha256 } : { ok: true, review_id: approved.review_id };
    },
    /** Serialisable copy of every review (cross-relay merge / restart persistence). */
    snapshot() {
      return [...reviews.values()]
        .map((review) => ({
          ...describe(review),
          due_at_ms: review.due_at_ms,
          ...(typeof review.updated_at === 'string' ? { updated_at: review.updated_at } : {}),
        }))
        .sort((left, right) => (left.review_id < right.review_id ? -1 : left.review_id > right.review_id ? 1 : 0));
    },
    /** Replace the whole review table with rows produced by `snapshot()` or a merge of snapshots. */
    restore(rows) {
      if (!Array.isArray(rows)) return { ok: false, code: 'BAD_SNAPSHOT' };
      const rebuilt = new Map();
      let skipped = 0;
      let maxCounter = counter;
      for (const row of rows) {
        const review = normalizeReviewRow(row);
        if (review === null) { skipped += 1; continue; }
        rebuilt.set(review.review_id, review);
        maxCounter = Math.max(maxCounter, idCounter(review.review_id));
      }
      reviews.clear();
      for (const [reviewId, review] of rebuilt) reviews.set(reviewId, review);
      counter = maxCounter;
      seq = Math.max(seq, rebuilt.size);
      return { ok: true, restored: rebuilt.size, skipped };
    },
    size() { return { reviews: reviews.size, events: seq }; },
    /** Explicit due-date sweep for the runtime reaper. Reads also expire lazily. */
    sweep() {
      return expireDue().map((review) => ({ review_id: review.review_id, project_id: review.project_id, target: { ...review.target } }));
    },
    /** Low-cardinality gauge source: how many reviews are in each status right now. */
    counts() {
      expireDue();
      const byStatus = Object.fromEntries(REVIEW_STATUSES.map((status) => [status, 0]));
      for (const review of reviews.values()) byStatus[review.status] += 1;
      return { total: reviews.size, by_status: byStatus };
    },
  };
}



