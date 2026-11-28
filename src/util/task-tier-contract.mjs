/**
 * Task-tier contract shared by the tool surface and the relay.
 *
 * The tier is a planning input, not a cosmetic label: `w2m_run` must either receive all three
 * fields or none, so a dispatch cannot silently mix "critical" with an unspecified merge policy.
 * The relay revalidates the same block because `POST /v1/task` is a public API and a tool-side
 * check alone would be bypassable.
 *
 * This module is intentionally in `util`: plugin and relay both depend on it, and util has no
 * intra-src imports, so the layer checker keeps the edge one-way and explicit.
 */

export const TASK_IMPORTANCE = Object.freeze({
  NORMAL: 'normal',
  CRITICAL: 'critical',
});

export const COST_MODE = Object.freeze({
  TYCOON: 'tycoon',
  PROFESSIONAL: 'professional',
  ECONOMY: 'economy',
});

export const MERGE_POLICY = Object.freeze({
  WINNER: 'winner',
  MANUAL_QUALITY_GATED: 'manual_quality_gated',
  ALL_UNIQUE: 'all_unique',
});

export const TASK_TIER_FIELDS = Object.freeze(['importance', 'merge_policy', 'cost_mode']);

const IMPORTANCE_VALUES = Object.freeze(Object.values(TASK_IMPORTANCE));
const COST_MODE_VALUES = Object.freeze(Object.values(COST_MODE));
const MERGE_POLICY_VALUES = Object.freeze(Object.values(MERGE_POLICY));

const ENUMS = Object.freeze({
  importance: IMPORTANCE_VALUES,
  merge_policy: MERGE_POLICY_VALUES,
  cost_mode: COST_MODE_VALUES,
});

function text(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Normalize an optional task-tier block.
 *
 * Contract:
 * - absent (`undefined`/`null`) => `{ok:true, tier:null}`; older dispatches stay byte-identical.
 * - present => all three fields are required. A partial declaration is refused rather than
 *   guessed, because the cost/merge policy would otherwise be invented by the relay.
 * - values are strict enums; an unknown value names the field it appeared in.
 */
export function normalizeTaskTier(input) {
  if (input === undefined || input === null) return { ok: true, tier: null };
  if (typeof input !== 'object' || Array.isArray(input)) {
    return {
      ok: false,
      code: 'TASK_TIER_INVALID',
      detail: { reason: 'task_tier must be an object', value: input },
    };
  }

  const normalized = {};
  const present = [];
  for (const field of TASK_TIER_FIELDS) {
    const value = text(input[field]);
    if (value === null) continue;
    present.push(field);
    normalized[field] = value;
  }
  if (present.length === 0) return { ok: true, tier: null };

  const missing = TASK_TIER_FIELDS.filter((field) => !present.includes(field));
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'TASK_TIER_INCOMPLETE',
      detail: { missing, provided: present },
    };
  }

  for (const field of TASK_TIER_FIELDS) {
    const allowed = ENUMS[field];
    if (!allowed.includes(normalized[field])) {
      return {
        ok: false,
        code: 'TASK_TIER_FIELD_INVALID',
        detail: { field, value: normalized[field], allowed: [...allowed] },
      };
    }
  }

  return {
    ok: true,
    tier: {
      importance: normalized.importance,
      merge_policy: normalized.merge_policy,
      cost_mode: normalized.cost_mode,
    },
  };
}
