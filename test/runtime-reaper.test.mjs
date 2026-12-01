import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createProjectLocks } from '../src/relay/project-locks.mjs';
import { createProjectRefs } from '../src/relay/project-refs.mjs';
import { createProjectReviews } from '../src/relay/project-reviews.mjs';

const SHA = 'a'.repeat(64);

describe('runtime leases are reaped instead of waiting for the next request', () => {
  it('releases an expired merge claim so another worker can take the item', () => {
    let clock = 1_000;
    const refs = createProjectRefs({ now: () => clock });
    const queued = refs.enqueue({ projectId: 'p1', branch: 'main', patchSha256: SHA, baseCommit: 'b'.repeat(40) });
    assert.equal(queued.ok, true);
    const claimed = refs.claim({ queueId: queued.item.queue_id, holder: 'worker-a', ttlMs: 1_000 });
    assert.equal(claimed.ok, true);

    clock += 1_001;
    const reaped = refs.reapExpiredClaims();
    assert.equal(reaped.length, 1);
    assert.equal(reaped[0].holder, 'worker-a');
    const taken = refs.claim({ queueId: queued.item.queue_id, holder: 'worker-b' });
    assert.equal(taken.ok, true);
    assert.equal(taken.item.claimed_by, 'worker-b');
  });

  it('does not reap a live merge claim', () => {
    let clock = 5_000;
    const refs = createProjectRefs({ now: () => clock });
    const queued = refs.enqueue({ projectId: 'p1', branch: 'main', patchSha256: SHA, baseCommit: 'b'.repeat(40) });
    refs.claim({ queueId: queued.item.queue_id, holder: 'worker-a', ttlMs: 10_000 });
    clock += 5_000;
    assert.equal(refs.reapExpiredClaims().length, 0);
  });

  it('expires a lock lease through the explicit sweep', () => {
    let clock = 10_000;
    const locks = createProjectLocks({ now: () => clock, defaultLeaseMs: 1_000 });
    const held = locks.acquire({ projectId: 'p1', kind: 'branch', target: { branch: 'main' }, holder: { kind: 'machine', id: 'm1' } });
    assert.equal(held.ok, true);
    clock += 1_001;
    const swept = locks.sweep();
    assert.equal(swept.length, 1);
    assert.equal(swept[0].lock_id, held.lock.lock_id);
  });

  it('expires a review whose due date passed and reports it once', () => {
    let clock = 20_000;
    const reviews = createProjectReviews({ now: () => clock });
    const created = reviews.create({
      projectId: 'p1',
      target: { kind: 'patch', sha256: SHA },
      requestedBy: { kind: 'machine', id: 'm1' },
      reviewers: [{ kind: 'machine', id: 'm2' }],
      dueAt: new Date(clock + 1_000).toISOString(),
    });
    assert.equal(created.ok, true);
    clock += 1_001;
    const swept = reviews.sweep();
    assert.equal(swept.length, 1);
    assert.equal(swept[0].review_id, created.review.review_id);
    assert.equal(reviews.sweep().length, 0);
  });
});
