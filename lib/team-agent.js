/**
 * Package-facing entry for the opt-in TeamAgent sub-plugin:
 * `@twinsearth/w2m-dsh-plugin/dsh-team-agent`.
 *
 * Seam only: the composition root is `src/plugin/team-agent-plugin.mjs`, the modules live under
 * `src/plugin/team-agent/`. Not re-exported from `lib/index.js`; the row ships `disabled: true`.
 */
export {
  apply,
  buildTools,
  DEFAULT_IMAGE,
  DEFAULT_PERMISSION_MODE,
  DEFAULT_SANDBOX_MODE,
  describeConfig,
  inject,
  name,
  normalizePluginConfig,
  ROW_ID,
  TOOL_NAMES,
} from '../src/plugin/team-agent-plugin.mjs';
export {
  MEMBER_ROLES,
  createTeamAgentService,
} from '../src/plugin/team-agent/service.mjs';
export {
  TEAM_AGENT_CODE,
  TEAM_AGENT_ROW_ID,
  TEAM_AGENT_SCHEMA,
  createClock,
  createJsonStore,
  resolveTeamAgentRoot,
} from '../src/plugin/team-agent/shared.mjs';
export {
  EXECUTORS,
  EXECUTOR_IDS,
  PERMISSION_MODES,
  buildExecutorInvocation,
  createExecutorRunner,
  detectExecutors,
  getExecutor,
  isExecutorId,
  listExecutors,
  resolveExecutor,
  summarizeInvocation,
} from '../src/plugin/team-agent/executors.mjs';
export {
  createDshNativeExecutor,
  detectExecutorsWithHost,
} from '../src/plugin/team-agent/dsh-native.mjs';
export {
  GATE_KINDS,
  ROLE_ID_PATTERN,
  builtinRoles,
  createRoleRepository,
  validateRole,
} from '../src/plugin/team-agent/roles.mjs';
export {
  NODE_ID_PATTERN,
  SOP_ID_PATTERN,
  SOP_NODE_TYPES,
  ancestorsOf,
  builtinSops,
  createSopRepository,
  downstreamOf,
  toGraph,
  topoOrder,
  validateSop,
} from '../src/plugin/team-agent/sop.mjs';
export {
  DEFAULT_SANDBOX_IMAGE,
  SANDBOX_MODES,
  SANDBOX_MOUNT_PATH,
  createDockerSandboxHost,
  createDockerTransport,
  createLocalRunner,
  createLocalSandboxHost,
  demuxDockerStream,
  resolveDockerSocketPath,
  createSandboxManager,
} from '../src/plugin/team-agent/sandbox.mjs';
export { createRunEngine, summarizeRun } from '../src/plugin/team-agent/engine.mjs';
export { assessRisk, createChatService, parseReferences } from '../src/plugin/team-agent/chat.mjs';
export {
  DEFAULT_PRICE_TABLE,
  computeRunCost,
  createCostService,
  priceFor,
} from '../src/plugin/team-agent/cost.mjs';
export {
  nextFireTime,
  parseCron,
  cronMatches,
  renderTemplate,
  createScheduleService,
} from '../src/plugin/team-agent/schedule.mjs';
export {
  createDeliveryService,
  createTrackerAdapter,
  parseRemote,
} from '../src/plugin/team-agent/delivery.mjs';
export {
  buildRetrospective,
  createRsiService,
  scoreRun,
} from '../src/plugin/team-agent/rsi.mjs';