/**
 * The task tier is a planning contract, not a free-form label:
 * - absent means the old wire shape;
 * - present means all three fields, each a strict enum;
 * - a partial or unknown tier is refused by a named code, not defaulted.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  COST_MODE,
  MERGE_POLICY,
  TASK_IMPORTANCE,
  normalizeTaskTier,
} from '../src/util/task-tier-contract.mjs';

describe('task tier contract', () => {
  it('keeps the absent block as null so default dispatches stay byte-compatible', () => {
    assert.deepEqual(normalizeTaskTier(undefined), { ok: true, tier: null });
    assert.deepEqual(normalizeTaskTier(null), { ok: true, tier: null });
    assert.deepEqual(normalizeTaskTier({}), { ok: true, tier: null });
  });

  it('normalizes a complete tier and trims values', () => {
    const result = normalizeTaskTier({
      importance: ' critical ',
      merge_policy: ' manual_quality_gated ',
      cost_mode: ' professional ',
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.tier, {
      importance: TASK_IMPORTANCE.CRITICAL,
      merge_policy: MERGE_POLICY.MANUAL_QUALITY_GATED,
      cost_mode: COST_MODE.PROFESSIONAL,
    });
  });

  it('refuses a partial tier instead of inventing the missing policy', () => {
    const result = normalizeTaskTier({ importance: 'critical' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TASK_TIER_INCOMPLETE');
    assert.deepEqual(result.detail.provided, ['importance']);
    assert.deepEqual(result.detail.missing, ['merge_policy', 'cost_mode']);
  });

  it('refuses an unknown value and names the field', () => {
    const result = normalizeTaskTier({
      importance: 'critical',
      merge_policy: 'freeform',
      cost_mode: 'professional',
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TASK_TIER_FIELD_INVALID');
    assert.equal(result.detail.field, 'merge_policy');
    assert.equal(result.detail.value, 'freeform');
  });

  it('refuses a non-object block', () => {
    const result = normalizeTaskTier(['critical', 'winner', 'professional']);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TASK_TIER_INVALID');
  });
});
