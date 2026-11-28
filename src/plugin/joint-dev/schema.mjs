/**
 * Interop schemas for the joint-dev control plane and PlanB decision center.
 *
 * These are plain JSON Schema documents, not a new validator: `buildPlan` and the fleet-joint
 * protocol remain the runtime authorities. The schemas exist so two independently deployed
 * machines (or a panel) can agree on the shape of a plan, a proposal and a ballot without
 * inferring it from examples.
 */

export const JOINT_PLAN_SCHEMA_ID = 'https://twinsearth.dev/schemas/w2m/joint-plan-1.json';
export const JOINT_PROPOSAL_SCHEMA_ID = 'https://twinsearth.dev/schemas/w2m/joint-proposal-1.json';
export const JOINT_BALLOT_SCHEMA_ID = 'https://twinsearth.dev/schemas/w2m/joint-ballot-1.json';

const sideEffect = { type: 'string', enum: ['read_only', 'mutating', 'unknown'] };

export const JOINT_PLAN_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: JOINT_PLAN_SCHEMA_ID,
  title: 'W2M joint plan',
  type: 'object',
  additionalProperties: false,
  required: ['v', 'title', 'base_commit', 'steps', 'plan_sha256'],
  properties: {
    v: { type: 'integer', const: 1 },
    title: { type: 'string', maxLength: 200 },
    base_commit: { type: ['string', 'null'] },
    acceptance_criteria: {
      type: 'array',
      maxItems: 16,
      items: { type: 'string', minLength: 1, maxLength: 400 },
    },
    tier: { type: 'string', maxLength: 40 },
    importance: { type: 'string', enum: ['normal', 'critical'] },
    merge_policy: {
      type: 'string',
      enum: ['single', 'score-fuse', 'winner', 'manual_quality_gated', 'all_unique', 'diff-sections-only'],
    },
    budget_hint: { type: 'object' },
    task_tree: {
      type: 'array',
      maxItems: 64,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['node_id', 'parent_id', 'step_ids', 'child_node_ids'],
        properties: {
          node_id: { type: 'string', minLength: 1, maxLength: 80 },
          parent_id: { type: ['string', 'null'] },
          title: { type: 'string', maxLength: 200 },
          tier: { type: 'string', maxLength: 40 },
          importance: { type: 'string', enum: ['normal', 'critical'] },
          merge_policy: { type: 'string', maxLength: 80 },
          budget_hint: { type: 'object' },
          task_id: { type: 'string', maxLength: 80 },
          step_ids: { type: 'array', maxItems: 16, items: { type: 'string' } },
          child_node_ids: { type: 'array', maxItems: 64, items: { type: 'string' } },
        },
      },
    },
    steps: {
      type: 'array',
      minItems: 1,
      maxItems: 16,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['step_id', 'machine_id', 'command_argv', 'cwd_rel', 'command_hash', 'write_scope', 'side_effect', 'depends_on', 'timeout_ms'],
        properties: {
          step_id: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$' },
          machine_id: { type: 'string', minLength: 1 },
          command_argv: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string' } },
          cwd_rel: { type: 'string' },
          command_hash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          write_scope: { type: 'array', maxItems: 8, items: { type: 'string' } },
          side_effect: sideEffect,
          side_effect_reason: { type: 'string' },
          depends_on: { type: 'array', maxItems: 8, items: { type: 'string' } },
          timeout_ms: { type: ['integer', 'null'], minimum: 1 },
          tier: { type: 'string', maxLength: 40 },
          importance: { type: 'string', enum: ['normal', 'critical'] },
          merge_policy: { type: 'string', maxLength: 80 },
          budget_hint: { type: 'object' },
          task_id: { type: 'string', maxLength: 80 },
        },
      },
    },
    plan_sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  },
});

export const JOINT_PROPOSAL_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: JOINT_PROPOSAL_SCHEMA_ID,
  title: 'W2M PlanB proposal',
  type: 'object',
  additionalProperties: false,
  required: ['proposal_id', 'machine_id', 'received_at', 'sections', 'summary', 'bytes', 'content_sha256'],
  properties: {
    proposal_id: { type: 'string', minLength: 1 },
    machine_id: { type: 'string', minLength: 1 },
    platform: { type: 'string', maxLength: 80 },
    state: {
      type: 'string',
      enum: ['consistent', 'divergent', 'divergent-platform', 'partial', 'failed', 'unverifiable'],
    },
    pool_seq: { type: 'integer', minimum: 1 },
    received_at: { type: 'integer', minimum: 0 },
    sections: {
      type: 'array',
      minItems: 1,
      maxItems: 24,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['section_id', 'title', 'content', 'content_hash'],
        properties: {
          section_id: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1, maxLength: 200 },
          content: { type: 'string', minLength: 1, maxLength: 65536 },
          content_hash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        },
      },
    },
    summary: { type: 'string' },
    bytes: { type: 'integer', minimum: 1 },
    content_sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  },
});

const scoreEntry = {
  oneOf: [
    { type: 'number', minimum: 0, maximum: 100 },
    {
      type: 'object',
      additionalProperties: false,
      required: ['total'],
      properties: {
        total: { type: 'number', minimum: 0, maximum: 100 },
        dimensions: {
          type: 'object',
          additionalProperties: false,
          properties: {
            correctness: { type: 'number', minimum: 0, maximum: 100 },
            feasibility: { type: 'number', minimum: 0, maximum: 100 },
            coverage: { type: 'number', minimum: 0, maximum: 100 },
            risk: { type: 'number', minimum: 0, maximum: 100 },
            cost: { type: 'number', minimum: 0, maximum: 100 },
            completeness: { type: 'number', minimum: 0, maximum: 100 },
            maintainability: { type: 'number', minimum: 0, maximum: 100 },
            platform_fit: { type: 'number', minimum: 0, maximum: 100 },
          },
        },
        rationale: { type: 'string', maxLength: 2000 },
      },
    },
  ],
};

export const JOINT_BALLOT_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: JOINT_BALLOT_SCHEMA_ID,
  title: 'W2M PlanB score ballot',
  type: 'object',
  additionalProperties: false,
  required: ['machine_id', 'scores', 'submitted_at'],
  properties: {
    machine_id: { type: 'string', minLength: 1 },
    judge: { type: 'boolean' },
    advisory: { type: 'boolean' },
    scores: {
      type: 'object',
      minProperties: 1,
      additionalProperties: scoreEntry,
    },
    submitted_at: { type: 'integer', minimum: 0 },
  },
});

export function jointSchemaBundle() {
  return {
    plans: { id: JOINT_PLAN_SCHEMA_ID, schema: JOINT_PLAN_SCHEMA },
    proposals: { id: JOINT_PROPOSAL_SCHEMA_ID, schema: JOINT_PROPOSAL_SCHEMA },
    ballots: { id: JOINT_BALLOT_SCHEMA_ID, schema: JOINT_BALLOT_SCHEMA },
  };
}
