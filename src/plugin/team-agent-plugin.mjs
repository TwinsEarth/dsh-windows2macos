/**
 * TeamAgent sub-plugin: opt-in team-level AI coding-agent fleet collaboration
 * (LoopForge-compatible model: Executor / Role / SOP / Sandbox / Human gate).
 *
 * Mounting registers 11 tools and touches nothing else: no workspace is created, no executor is
 * spawned and no Docker socket is opened until a tool is actually called. The row ships
 * `disabled: true` in `cordis.patch.yml`.
 */

import { loadDefineTool } from './tools/shared.mjs';
import { createJsonOutput } from './show-me.mjs';
import { createTeamAgentService } from './team-agent/service.mjs';
import { detectExecutors, listExecutors } from './team-agent/executors.mjs';
import { createDshNativeExecutor, detectExecutorsWithHost } from './team-agent/dsh-native.mjs';
import { TEAM_AGENT_ROW_ID, TEAM_AGENT_SCHEMA, TEAM_AGENT_CODE, TEAM_AGENT_MODES, DEFAULT_TEAM_AGENT_MODE } from './team-agent/shared.mjs';

const DEFAULT_RESULT_OUTPUT = createJsonOutput({ enabled: true });
const json = (value) => JSON.stringify(value, null, 2);

export const ROW_ID = TEAM_AGENT_ROW_ID;
export const name = 'w2m-dsh-team-agent';
export const inject = ['tools'];
export const TEAM_AGENT_PREFIX = '/api/w2m/team-agent';
export const TEAM_AGENT_HEALTH_PATH = TEAM_AGENT_PREFIX + '/health';
export const TEAM_AGENT_GUIDE_PATH = TEAM_AGENT_PREFIX + '/guide';
export const TEAM_AGENT_QUICKSTART_PATH = TEAM_AGENT_PREFIX + '/quickstart';
export const TEAM_AGENT_COMMAND_NAME = 'sop';

export const TOOL_NAMES = [
  'w2m_team_agent_status',
  'w2m_team_agent_executors',
  'w2m_team_agent_roles',
  'w2m_team_agent_sops',
  'w2m_team_agent_run',
  'w2m_team_agent_gate',
  'w2m_team_agent_chat',
  'w2m_team_agent_retro',
  'w2m_team_agent_schedule',
  'w2m_team_agent_insights',
  'w2m_team_agent_delivery',
];

export const DEFAULT_SANDBOX_MODE = 'auto';
export const DEFAULT_NOVICE_SANDBOX_MODE = 'local';
export const DEFAULT_IMAGE = 'node:22-bookworm';
export const DEFAULT_PERMISSION_MODE = 'confirm';
export { TEAM_AGENT_MODES, DEFAULT_TEAM_AGENT_MODE };

function pick(obj, ...keys) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
  }
  return undefined;
}

/** Normalize the row config, accepting both camelCase and snake_case. */
export function normalizePluginConfig(config = {}) {
  const source = config && typeof config === 'object' ? config : {};
  const modeRaw = pick(source, 'mode', 'experienceMode', 'experience_mode') ?? DEFAULT_TEAM_AGENT_MODE;
  const mode = TEAM_AGENT_MODES.includes(modeRaw) ? modeRaw : DEFAULT_TEAM_AGENT_MODE;
  const defaultSandbox = mode === 'novice' ? DEFAULT_NOVICE_SANDBOX_MODE : DEFAULT_SANDBOX_MODE;
  const sandboxModeRaw = pick(source, 'sandboxMode', 'sandbox_mode', 'sandbox') ?? defaultSandbox;
  const sandboxMode = ['auto', 'docker', 'local'].includes(sandboxModeRaw) ? sandboxModeRaw : defaultSandbox;
  const permissionRaw = pick(source, 'permissionMode', 'permission_mode') ?? DEFAULT_PERMISSION_MODE;
  const permissionMode =
    mode === 'novice'
      ? DEFAULT_PERMISSION_MODE
      : ['confirm', 'auto-review', 'full-auto'].includes(permissionRaw)
        ? permissionRaw
        : DEFAULT_PERMISSION_MODE;
  return {
    mode,
    state_dir: String(pick(source, 'stateDir', 'state_dir') ?? ''),
    repo_path: String(pick(source, 'repoPath', 'repo_path') ?? ''),
    default_branch: String(pick(source, 'defaultBranch', 'default_branch', 'branch') ?? ''),
    sandbox_mode: sandboxMode,
    image: String(pick(source, 'image', 'sandboxImage', 'sandbox_image') ?? DEFAULT_IMAGE),
    docker_socket: String(pick(source, 'socketPath', 'dockerSocket', 'docker_socket') ?? ''),
    permission_mode: permissionMode,
    actor: String(pick(source, 'actor') ?? 'human'),
    max_rollbacks: Number.isInteger(pick(source, 'maxRollbacks', 'max_rollbacks')) ? Number(pick(source, 'maxRollbacks', 'max_rollbacks')) : undefined,
    executor_overrides: pick(source, 'executorOverrides', 'executor_overrides') ?? null,
  };
}

export function describeConfig(config = {}) {
  const cfg = normalizePluginConfig(config);
  return {
    schema: TEAM_AGENT_SCHEMA,
    mode: cfg.mode,
    state_dir: cfg.state_dir || '(default ~/.dsh/team-agent)',
    repo_path: cfg.repo_path || '(unset)',
    default_branch: cfg.default_branch || '(unset)',
    sandbox_mode: cfg.sandbox_mode,
    image: cfg.image,
    docker_socket: cfg.docker_socket || '(default per platform)',
    permission_mode: cfg.permission_mode,
    actor: cfg.actor,
  };
}

function boolParam(value) {
  return value === true || value === 'true';
}

export function buildTools({ service, defineTool, output, executors, executorDetector, nativeBridge } = {}) {
  if (service === null || typeof service !== 'object') throw new TypeError('TeamAgent service is required');
  if (typeof defineTool !== 'function') throw new TypeError('defineTool is required');
  const resultOutput = output ?? DEFAULT_RESULT_OUTPUT;
  const detect = typeof executorDetector === 'function' ? executorDetector : () => detectExecutors();
  const define = (definition) => {
    const execute = definition.execute;
    if (typeof execute === 'function' && nativeBridge && typeof nativeBridge.withToolExec === 'function') {
      definition.execute = (args, exec) => nativeBridge.withToolExec(exec, () => execute(args, exec));
    }
    return defineTool(definition);
  };
  const safe = async (run) => {
    try {
      return json(await run());
    } catch (error) {
      return json({ ok: false, code: TEAM_AGENT_CODE.INPUT_INVALID, detail: error instanceof Error ? error.message : String(error) });
    }
  };

  return [
    define({
      name: 'w2m_team_agent_status',
      description:
        'TeamAgent fleet status and team surface. action=status reports schema, mode (novice|advanced), state root, sandbox mode, ' +
        'executor ids, counts (roles/sops/runs/pendingGates/requirements/schedules/templates/projects/chats) and recent runs. ' +
        'action=guide returns the novice-friendly 3-step walkthrough and the single next action for the current state. ' +
        'action=inbox lists the unified Needs-review inbox (pending human gates + succeeded runs awaiting ack). ' +
        'action=ack acknowledges a finished run. action=project_create/project_list/member_add/member_list manage ' +
        'team projects and members; action=notifications lists the notification log. Read-mostly; writes only for ack/project/member.',
      parameters: {
        action: {
          type: 'string',
          enum: ['status', 'guide', 'inbox', 'ack', 'project_create', 'project_list', 'member_add', 'member_list', 'notifications'],
          description: 'status (default) | guide | inbox | ack | project_create | project_list | member_add | member_list | notifications',
        },
        run_id: { type: 'string', description: 'ack: run id to acknowledge' },
        by: { type: 'string', description: 'ack/member_add: actor name' },
        name: { type: 'string', description: 'project_create/member_add: name' },
        description: { type: 'string', description: 'project_create: description' },
        repo_path: { type: 'string', description: 'project_create: repository path' },
        project_id: { type: 'string', description: 'member_add/member_list: project id' },
        role: { type: 'string', description: 'member_add: owner|maintainer|developer|viewer' },
        limit: { type: 'number', description: 'notifications: max entries' },
      },
      output: resultOutput,
      async execute(args = {}) {
        const action = String(args.action ?? 'status');
        return safe(() => {
          if (action === 'guide') return service.dispatch('guide', {});
          if (action === 'inbox') return service.dispatch('inbox', {});
          if (action === 'ack') return service.dispatch('inbox.ack', { runId: args.run_id, by: args.by });
          if (action === 'project_create') return service.dispatch('project.create', { name: args.name, description: args.description, repoPath: args.repo_path });
          if (action === 'project_list') return service.dispatch('project.list', {});
          if (action === 'member_add') return service.dispatch('member.add', { projectId: args.project_id, name: args.name, role: args.role, actor: args.by });
          if (action === 'member_list') return service.dispatch('member.list', { projectId: args.project_id });
          if (action === 'notifications') return service.dispatch('notifications', { limit: args.limit });
          return service.dispatch('status', {});
        });
      },
      presentCall: () => ({ card: 'generic', title: 'w2m team agent status', kind: 'read', rawInput: {} }),
    }),
    define({
      name: 'w2m_team_agent_executors',
      description:
        'List the 10 executors TeamAgent can drive (codebuddy, codex, claude-code, opencode, cursor, ' +
        'antigravity, kimi, pi, dsh, zcode) with their binaries and permission-mode flags. `dsh` is DeepSeek ' +
        'Harness: inside the DSH desktop client it runs natively in-process (no external CLI needed). ' +
        'action=detect probes PATH plus the DSH host runtime to report which ones are available on this machine ' +
        '(read-only; never spawns an executor).',
      parameters: {
        action: { type: 'string', enum: ['list', 'detect'], description: 'list (default) | detect' },
        model: { type: 'string', description: 'detect: optional model name to annotate' },
      },
      output: resultOutput,
      async execute(args = {}) {
        const action = String(args.action ?? 'list');
        return safe(async () => {
          const catalog = typeof executors === 'function' ? executors() : listExecutors();
          if (action === 'detect') {
            const detected = await detect();
            return {
              ok: true,
              executors: catalog,
              detected,
              dshNative: Array.isArray(detected) && detected.some((item) => item?.id === 'dsh' && item?.available && item?.native === true),
              model: args.model ?? null,
            };
          }
          return { ok: true, executors: catalog, count: catalog.length };
        });
      },
      presentCall: () => ({ card: 'generic', title: 'w2m team agent executors', kind: 'read', rawInput: {} }),
    }),
    define({
      name: 'w2m_team_agent_roles',
      description:
        'Manage TeamAgent roles: a role = single-responsibility prompt + executor + model + rules + skills + MCP tools + artifacts + gates. ' +
        'Every composed prompt starts with the irreversible red lines (no merge, no issue close, no direct push to main, never touch a colleague branch). ' +
        'action=list returns all roles (7 builtin: planner, implementer, tester, reviewer, researcher, architect, conflict-resolver); action=get returns one ' +
        '(optionally a version); action=save validates and appends a new immutable version; action=versions lists versions.',
      parameters: {
        action: { type: 'string', enum: ['list', 'get', 'save', 'versions'], description: 'list (default) | get | save | versions' },
        id: { type: 'string', description: 'role id (/^[a-z][a-z0-9-]{1,47}$/)' },
        version: { type: 'number', description: 'get: optional version number' },
        role: { type: 'object', additionalProperties: true, description: 'save: role object {id,name,prompt,executor,model,rules,skills,mcpTools,artifacts,gates}' },
        actor: { type: 'string', description: 'save: actor recorded on the version' },
      },
      output: resultOutput,
      async execute(args = {}) {
        const action = String(args.action ?? 'list');
        return safe(() => {
          if (action === 'get') return service.dispatch('role.get', { id: args.id, version: args.version });
          if (action === 'save') return service.dispatch('role.save', { role: args.role, actor: args.actor });
          if (action === 'versions') return service.roleRepo.versions(args.id);
          return service.dispatch('role.list', {});
        });
      },
      presentCall: () => ({ card: 'generic', title: 'w2m team agent roles', kind: 'write', rawInput: {} }),
    }),
    define({
      name: 'w2m_team_agent_sops',
      description:
        'Manage TeamAgent SOPs (DAG workflows with agent / script / human_gate / sub_sop / preview nodes, declared ' +
        'artifacts, `verify` exit-code commands on agent/script nodes, upstream rollback edges, validation, version history and publish pointer). action=list, get ' +
        '(latest or version or published:true), validate, save (new version; publish defaults true), publish, versions. ' +
        'Four builtin SOPs ship: backend, frontend, bugfix, product.',
      parameters: {
        action: { type: 'string', enum: ['list', 'get', 'validate', 'save', 'publish', 'versions'], description: 'list (default) | get | validate | save | publish | versions' },
        id: { type: 'string', description: 'sop id (/^[a-z][a-z0-9-]{1,47}$/)' },
        version: { type: 'number', description: 'get/publish: optional version' },
        sop: { type: 'object', additionalProperties: true, description: 'save/validate: sop object {id,name,description,nodes:[...]}' },
        published: { type: 'boolean', description: 'get: return the published version' },
        actor: { type: 'string', description: 'save: actor recorded on the version' },
      },
      output: resultOutput,
      async execute(args = {}) {
        const action = String(args.action ?? 'list');
        return safe(() => {
          if (action === 'get') return service.dispatch('sop.get', { id: args.id, version: args.version, published: boolParam(args.published) });
          if (action === 'validate') return service.dispatch('sop.validate', { sop: args.sop });
          if (action === 'save') return service.dispatch('sop.save', { sop: args.sop, actor: args.actor, publish: args.publish !== false });
          if (action === 'publish') return service.dispatch('sop.publish', { id: args.id, version: args.version });
          if (action === 'versions') return service.sopRepo.versions(args.id);
          return service.dispatch('sop.list', {});
        });
      },
      presentCall: () => ({ card: 'generic', title: 'w2m team agent sops', kind: 'write', rawInput: {} }),
    }),
    define({
      name: 'w2m_team_agent_run',
      description:
        'Run a published SOP against a real workspace: action=start creates a run snapshot (SOP + roles) and ' +
        'advances until done or a human gate. Also advance, get, list (optionally by status), pause, resume, ' +
        'takeover (human takes ownership of the workspace) and cancel. Agent nodes drive the configured executor ' +
        '(`dsh` uses the DSH client built-in runtime in-process when available; other ids are coding CLIs), ' +
        'script/preview nodes run in the sandbox (Docker socket by default, local fallback in auto mode).',
      parameters: {
        action: {
          type: 'string',
          enum: ['start', 'advance', 'get', 'list', 'pause', 'resume', 'takeover', 'cancel'],
          description: 'start (default) | advance | get | list | pause | resume | takeover | cancel',
        },
        run_id: { type: 'string', description: 'run id for advance/get/pause/resume/takeover/cancel' },
        sop_id: { type: 'string', description: 'start: SOP id' },
        version: { type: 'number', description: 'start: optional SOP version' },
        prompt: { type: 'string', description: 'start: requirement text handed to the first nodes' },
        title: { type: 'string', description: 'start: run title' },
        repo_path: { type: 'string', description: 'start: repository path to mount into the workspace' },
        branch: { type: 'string', description: 'start: branch to checkout' },
        executor: { type: 'string', description: 'start: optional executor id (e.g. dsh for the DSH client built-in runtime; novice mode defaults to the detected available executor)' },
        status: { type: 'string', description: 'list: filter by run status' },
        limit: { type: 'number', description: 'list: max runs' },
        actor: { type: 'string', description: 'actor recorded on pause/resume/takeover/cancel' },
        reason: { type: 'string', description: 'cancel: reason' },
      },
      output: resultOutput,
      async execute(args = {}) {
        const action = String(args.action ?? 'start');
        return safe(() => {
          if (action === 'advance') return service.dispatch('run.advance', { runId: args.run_id });
          if (action === 'get') return service.dispatch('run.get', { runId: args.run_id });
          if (action === 'list') return service.dispatch('run.list', { status: args.status, limit: args.limit });
          if (action === 'pause') return service.dispatch('run.pause', { runId: args.run_id, by: args.actor });
          if (action === 'resume') return service.dispatch('run.resume', { runId: args.run_id, by: args.actor });
          if (action === 'takeover') return service.dispatch('run.takeover', { runId: args.run_id, by: args.actor });
          if (action === 'cancel') return service.dispatch('run.cancel', { runId: args.run_id, by: args.actor, reason: args.reason });
          return service.dispatch('run.start', {
            sopId: args.sop_id,
            version: args.version,
            prompt: args.prompt,
            title: args.title,
            repoPath: args.repo_path,
            branch: args.branch,
            actor: args.actor,
            executor: args.executor,
          });
        });
      },
      presentCall: () => ({ card: 'generic', title: 'w2m team agent run', kind: 'write', rawInput: {} }),
    }),
    define({
      name: 'w2m_team_agent_gate',
      description:
        'Human gate control. action=list lists gates (default pending); action=packet returns the decision packet ' +
        '(changed artifacts/source pointers, verify/test exit codes, review excerpt) for a gate; action=decide resolves a pending gate with ' +
        'decision=approved (continue), rework (roll back to the gate node onFailure target with the comment as ' +
        'feedback) or rejected (fail the run). Deciding a gate on a sub-SOP run also advances its parent run.',
      parameters: {
        action: { type: 'string', enum: ['list', 'packet', 'decide'], description: 'list (default) | packet | decide' },
        gate_id: { type: 'string', description: 'packet/decide: gate id' },
        decision: { type: 'string', enum: ['approved', 'rework', 'rejected'], description: 'decide: approved | rework | rejected' },
        comment: { type: 'string', description: 'decide: reviewer comment (used as feedback on rework)' },
        status: { type: 'string', description: 'list: gate status filter (default pending; "all" for every status)' },
        by: { type: 'string', description: 'decide: actor name' },
      },
      output: resultOutput,
      async execute(args = {}) {
        const action = String(args.action ?? 'list');
        return safe(() => {
          if (action === 'decide') return service.dispatch('gate.decide', { gateId: args.gate_id, decision: args.decision, comment: args.comment, by: args.by });
          if (action === 'packet') return service.dispatch('gate.packet', { gateId: args.gate_id });
          return service.dispatch('gate.list', { status: args.status === 'all' ? undefined : args.status ?? 'pending' });
        });
      },
      presentCall: () => ({ card: 'generic', title: 'w2m team agent gate', kind: 'write', rawInput: {} }),
    }),
    define({
      name: 'w2m_team_agent_chat',
      description:
        'Shared Chat workbench (Main Bot). action=quickstart creates a novice-ready session (detects an available executor, DSH client built-in first; ' +
        'keeps permissionMode=confirm) and returns the 3-step guide. action=create/list/get/patch sessions (executor, model, permissionMode); ' +
        'action=send posts a message (parsed @role:/@skill:/@requirement:/@sop:/@repo: references; `/sop <id> ...` starts ' +
        'a run; messages during an active run are queued); action=steer interrupts and pushes the text into the run ' +
        'feedback; action=files/file list and read the run artifacts for the sidebar; action=promote freezes the roles ' +
        'consulted in the chat (`@role:`) into a draft SOP with a human approval gate. permissionMode=auto-review uses ' +
        'an independent reviewer that only sees the current initiator text.',
      parameters: {
        action: { type: 'string', enum: ['quickstart', 'create', 'list', 'get', 'patch', 'send', 'steer', 'files', 'file', 'promote'], description: 'quickstart | create (default) | list | get | patch | send | steer | files | file | promote' },
        session_id: { type: 'string', description: 'session id' },
        sop_id: { type: 'string', description: 'quickstart: SOP id to suggest (default backend); promote: target SOP id' },
        name: { type: 'string', description: 'promote: SOP name' },
        publish: { type: 'boolean', description: 'promote: publish immediately (default false → draft)' },
        text: { type: 'string', description: 'send/steer: message text' },
        author: { type: 'string', description: 'send/steer: display author' },
        actor: { type: 'string', description: 'send/steer: initiator identity used by permission review' },
        executor: { type: 'string', description: 'create/patch: executor id' },
        model: { type: 'string', description: 'create/patch: model name' },
        permission_mode: { type: 'string', enum: ['confirm', 'auto-review', 'full-auto'], description: 'create/patch: permission mode' },
        title: { type: 'string', description: 'create/patch: session title' },
        repo_path: { type: 'string', description: 'create/patch: repository path' },
        path: { type: 'string', description: 'file: artifact relative path' },
      },
      output: resultOutput,
      async execute(args = {}) {
        const action = String(args.action ?? 'create');
        return safe(() => {
          if (action === 'quickstart') {
            return service.dispatch('chat.quickstart', {
              repoPath: args.repo_path,
              title: args.title,
              executor: args.executor,
              sopId: args.sop_id,
              actor: args.actor,
            });
          }
          if (action === 'list') return service.dispatch('chat.list', {});
          if (action === 'get') return service.dispatch('chat.get', { sessionId: args.session_id });
          if (action === 'patch') {
            return service.dispatch('chat.patch', {
              sessionId: args.session_id,
              patch: { executor: args.executor, model: args.model, permissionMode: args.permission_mode, title: args.title, repoPath: args.repo_path },
            });
          }
          if (action === 'send') return service.dispatch('chat.send', { sessionId: args.session_id, text: args.text, author: args.author, actor: args.actor });
          if (action === 'steer') return service.dispatch('chat.steer', { sessionId: args.session_id, text: args.text, author: args.author, actor: args.actor });
          if (action === 'files') return service.dispatch('chat.files', { sessionId: args.session_id });
          if (action === 'file') return service.dispatch('chat.file', { sessionId: args.session_id, path: args.path });
          if (action === 'promote') {
            return service.dispatch('chat.promote', {
              sessionId: args.session_id,
              sopId: args.sop_id,
              name: args.name,
              publish: boolParam(args.publish),
              actor: args.actor,
            });
          }
          return service.dispatch('chat.create', {
            title: args.title,
            executor: args.executor,
            model: args.model,
            permissionMode: args.permission_mode,
            repoPath: args.repo_path,
            actor: args.actor,
          });
        });
      },
      presentCall: () => ({ card: 'generic', title: 'w2m team agent chat', kind: 'write', rawInput: {} }),
    }),
    define({
      name: 'w2m_team_agent_retro',
      description:
        'Engineering-level RSI retrospective. action=get returns the retro for a run (health 0-100, breakdown, ' +
        'structured prescriptions that target the SOP or role); action=list lists retros; action=apply applies one ' +
        'prescription and writes a new version of the targeted SOP or role.',
      parameters: {
        action: { type: 'string', enum: ['get', 'list', 'apply'], description: 'get (default) | list | apply' },
        run_id: { type: 'string', description: 'run id' },
        prescription_id: { type: 'string', description: 'apply: prescription id from the retro' },
        actor: { type: 'string', description: 'apply: actor recorded on the new version' },
      },
      output: resultOutput,
      async execute(args = {}) {
        const action = String(args.action ?? 'get');
        return safe(() => {
          if (action === 'list') return service.dispatch('retro.list', {});
          if (action === 'apply') return service.dispatch('retro.apply', { runId: args.run_id, prescriptionId: args.prescription_id, actor: args.actor });
          return service.dispatch('retro.get', { runId: args.run_id });
        });
      },
      presentCall: () => ({ card: 'generic', title: 'w2m team agent retro', kind: 'read', rawInput: {} }),
    }),
    define({
      name: 'w2m_team_agent_schedule',
      description:
        'Scheduled agent tasks and the versioned parameterised template market. template_save / template_list / ' +
        'template_render manage templates ({{param}} placeholders, required params); create / list / update / delete ' +
        'manage cron jobs (5-field cron); tick fires every enabled job whose nextRunAt is due and starts its SOP run. ' +
        'tick dedupes in-flight runs per job and backs off silently when the queue watermark (maxQueued active runs or pending gates) is reached.',
      parameters: {
        action: {
          type: 'string',
          enum: ['template_save', 'template_list', 'template_render', 'create', 'list', 'update', 'delete', 'tick'],
          description: 'list (default) | template_save | template_list | template_render | create | update | delete | tick',
        },
        id: { type: 'string', description: 'job id or template id' },
        name: { type: 'string', description: 'create/template_save: name' },
        description: { type: 'string', description: 'template_save: description' },
        cron: { type: 'string', description: 'create/update/template_save: 5-field cron expression' },
        sop_id: { type: 'string', description: 'create/template_save: SOP id' },
        prompt: { type: 'string', description: 'create: prompt text (when not using a template)' },
        template_id: { type: 'string', description: 'create: template id' },
        template_version: { type: 'number', description: 'create/template_render: template version' },
        params: { type: 'object', additionalProperties: true, description: 'create/template_render: template parameters' },
        template: { type: 'object', additionalProperties: true, description: 'template_save: {name,description,sopId,promptTemplate,params,cron}' },
        template_params: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'template_save: param declarations [{name,required,default,description}]' },
        enabled: { type: 'boolean', description: 'create/update: enable or disable the job' },
        max_queued: { type: 'number', description: 'create/update: queue watermark (active runs / pending gates) 1..20, default 3' },
        repo_path: { type: 'string', description: 'create: repository path' },
        at: { type: 'string', description: 'tick: ISO time to tick at (default now)' },
        actor: { type: 'string', description: 'template_save: actor' },
      },
      output: resultOutput,
      async execute(args = {}) {
        const action = String(args.action ?? 'list');
        return safe(() => {
          if (action === 'template_list') return service.dispatch('schedule.template.list', {});
          if (action === 'template_save') {
            return service.dispatch('schedule.template.save', {
              template: {
                id: args.id,
                name: args.name,
                description: args.description,
                sopId: args.sop_id,
                promptTemplate: args.prompt,
                params: args.template_params,
                cron: args.cron,
              },
              actor: args.actor,
            });
          }
          if (action === 'template_render') return service.dispatch('schedule.template.render', { id: args.id, version: args.template_version, params: args.params });
          if (action === 'create') {
            return service.dispatch('schedule.create', {
              name: args.name,
              cron: args.cron,
              sopId: args.sop_id,
              prompt: args.prompt,
              templateId: args.template_id,
              templateVersion: args.template_version,
              params: args.params,
              enabled: args.enabled,
              maxQueued: args.max_queued,
              repoPath: args.repo_path,
            });
          }
          if (action === 'update') return service.dispatch('schedule.update', { id: args.id, patch: { name: args.name, cron: args.cron, enabled: args.enabled, prompt: args.prompt, maxQueued: args.max_queued } });
          if (action === 'delete') return service.dispatch('schedule.delete', { id: args.id });
          if (action === 'tick') return service.dispatch('schedule.tick', { at: args.at });
          return service.dispatch('schedule.list', {});
        });
      },
      presentCall: () => ({ card: 'generic', title: 'w2m team agent schedule', kind: 'write', rawInput: {} }),
    }),
    define({
      name: 'w2m_team_agent_insights',
      description:
        'Insights & cost: action=ledger returns the token/cost ledger per run priced from the configurable ' +
        'public list-price table; action=insights aggregates engineering metrics (success rate, rollback rate, ' +
        'avg cost per run, per-SOP breakdown); action=export produces static HTML/SVG reports; action=set_price ' +
        'overrides USD per 1M tokens for one model.',
      parameters: {
        action: { type: 'string', enum: ['ledger', 'insights', 'export', 'set_price'], description: 'insights (default) | ledger | export | set_price' },
        format: { type: 'string', enum: ['html', 'svg'], description: 'export: html (default) | svg' },
        model: { type: 'string', description: 'set_price: model name' },
        input_price: { type: 'number', description: 'set_price: USD per 1M input tokens' },
        output_price: { type: 'number', description: 'set_price: USD per 1M output tokens' },
      },
      output: resultOutput,
      async execute(args = {}) {
        const action = String(args.action ?? 'insights');
        return safe(() => {
          if (action === 'ledger') return service.dispatch('insights.ledger', {});
          if (action === 'export') return service.dispatch('insights.export', { format: args.format === 'svg' ? 'svg' : 'html' });
          if (action === 'set_price') return service.cost.setPrice(args.model, { input: args.input_price, output: args.output_price });
          return service.dispatch('insights', {});
        });
      },
      presentCall: () => ({ card: 'generic', title: 'w2m team agent insights', kind: 'read', rawInput: {} }),
    }),
    define({
      name: 'w2m_team_agent_delivery',
      description:
        'Requirement → delivery loop. requirement_create/list/get/update track requirements; requirement_start ' +
        'dispatches the requirement SOP into a run; pull_track records a PR/MR (GitHub/GitLab/Gitee/Gongfeng, ' +
        'detected from the remote URL) and detects merge; pull_refresh re-checks; branch_merge creates the PR/MR ' +
        'if needed and merges it directly — an agent/autonomous actor is refused (PROTECTED_BRANCH) on main/master.',
      parameters: {
        action: {
          type: 'string',
          enum: ['requirement_create', 'requirement_list', 'requirement_get', 'requirement_update', 'requirement_start', 'pull_track', 'pull_refresh', 'branch_merge'],
          description: 'requirement_list (default) | requirement_create | requirement_get | requirement_update | requirement_start | pull_track | pull_refresh | branch_merge',
        },
        id: { type: 'string', description: 'requirement id' },
        requirement_id: { type: 'string', description: 'requirement id' },
        title: { type: 'string', description: 'requirement_create: title' },
        description: { type: 'string', description: 'requirement_create/update: description' },
        remote: { type: 'string', description: 'requirement_create/update: repository remote URL' },
        sop_id: { type: 'string', description: 'requirement_create/start: SOP id' },
        repo_path: { type: 'string', description: 'requirement_create: local repository path' },
        status: { type: 'string', description: 'requirement_update: open|in_progress|delivered|closed' },
        head: { type: 'string', description: 'pull_track/refresh/branch_merge: source branch' },
        base: { type: 'string', description: 'pull/branch_merge: target branch (default main)' },
        run_id: { type: 'string', description: 'pull_track: link the PR/MR to a run' },
        delivery_id: { type: 'string', description: 'pull_refresh: delivery id' },
        branch: { type: 'string', description: 'requirement_start: branch to checkout' },
        actor: { type: 'string', description: 'branch_merge: actor identity (agent:/system: actors cannot merge protected branches)' },
        autonomous: { type: 'boolean', description: 'branch_merge: mark the call as autonomous (same guarded path as agent actors)' },
      },
      output: resultOutput,
      async execute(args = {}) {
        const action = String(args.action ?? 'requirement_list');
        return safe(() => {
          if (action === 'requirement_create') {
            return service.dispatch('delivery.requirement.create', {
              title: args.title,
              description: args.description,
              remote: args.remote,
              sopId: args.sop_id,
              repoPath: args.repo_path,
            });
          }
          if (action === 'requirement_get') return service.dispatch('delivery.requirement.get', { id: args.id ?? args.requirement_id });
          if (action === 'requirement_update') {
            return service.dispatch('delivery.requirement.update', {
              id: args.id ?? args.requirement_id,
              patch: { title: args.title, description: args.description, status: args.status, sopId: args.sop_id, remote: args.remote },
            });
          }
          if (action === 'requirement_start') return service.dispatch('delivery.requirement.start', { id: args.id ?? args.requirement_id, sopId: args.sop_id, branch: args.branch });
          if (action === 'pull_track') {
            return service.dispatch('delivery.pull.track', {
              requirementId: args.requirement_id ?? args.id,
              runId: args.run_id,
              head: args.head,
              base: args.base ?? 'main',
              title: args.title,
            });
          }
          if (action === 'pull_refresh') {
            return service.dispatch('delivery.pull.refresh', { requirementId: args.requirement_id ?? args.id, deliveryId: args.delivery_id });
          }
          if (action === 'branch_merge') {
            return service.dispatch('delivery.branch.merge', {
              requirementId: args.requirement_id ?? args.id,
              head: args.head,
              base: args.base ?? 'main',
              title: args.title,
              actor: args.actor,
              autonomous: boolParam(args.autonomous),
            });
          }
          return service.dispatch('delivery.requirement.list', {});
        });
      },
      presentCall: () => ({ card: 'generic', title: 'w2m team agent delivery', kind: 'write', rawInput: {} }),
    }),
  ];
}

/**
 * Browser routes for the novice-mode floating guide. Borrow the optional `connection` service the
 * same way the other W2M rows do; the health route is what tells the client surface book that the
 * `dsh-team-agent` row is mounted, so stopping/disabling the row makes the floating window retract.
 */
export function registerTeamAgentRoutes(ctx, service, cfg) {
  if (typeof ctx?.inject !== 'function') return;
  ctx.inject(['connection'], (webCtx) => {
    const registry = webCtx?.connection?.fetch;
    if (registry === undefined || typeof registry.register !== 'function') return;
    const noStore = { 'cache-control': 'no-store' };
    const json = (body, status = 200) => Response.json(body, { status, headers: noStore });

    registry.register({
      path: TEAM_AGENT_HEALTH_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => json({
        ok: true,
        row: ROW_ID,
        mounted: true,
        mode: cfg.mode,
        sandbox_mode: cfg.sandbox_mode,
        permission_mode: cfg.permission_mode,
        novice: cfg.mode === 'novice',
      }),
    });

    registry.register({
      path: TEAM_AGENT_GUIDE_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => json(await service.dispatch('guide', {})),
    });

    registry.register({
      path: TEAM_AGENT_QUICKSTART_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let body = null;
        try {
          body = await request.json();
        } catch {
          return json({ ok: false, code: 'BAD_REQUEST', detail: 'invalid JSON body' }, 400);
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return json({ ok: false, code: 'BAD_REQUEST', detail: 'body must be a JSON object' }, 400);
        }
        const payload = { actor: 'w2m-ui' };
        if (typeof body.repo_path === 'string' && body.repo_path !== '') payload.repoPath = body.repo_path;
        if (typeof body.title === 'string' && body.title !== '') payload.title = body.title;
        if (typeof body.executor === 'string' && body.executor !== '') payload.executor = body.executor;
        if (typeof body.sop_id === 'string' && body.sop_id !== '') payload.sopId = body.sop_id;
        if (typeof body.actor === 'string' && body.actor !== '') payload.actor = body.actor;
        return json(await service.dispatch('chat.quickstart', payload));
      },
    });
  });
}

/** Parse `/sop [sop-id] <requirement>` input typed after the host command name. */
export function parseSopCommandInput(rawInput) {
  const trimmed = String(rawInput ?? '').trim();
  if (trimmed === '') {
    return {
      ok: false,
      code: TEAM_AGENT_CODE.INPUT_INVALID,
      detail: '用法：/sop <sop-id> <需求>（例如 /sop backend 修复登录问题；省略 sop-id 时默认 backend）',
    };
  }
  const match = /^([a-z][a-z0-9-]{1,47})\s+([\s\S]+)$/.exec(trimmed);
  if (match !== null) return { ok: true, sopId: match[1], prompt: match[2].trim() };
  if (/^[a-z][a-z0-9-]{1,47}$/.test(trimmed)) {
    return { ok: false, code: TEAM_AGENT_CODE.INPUT_INVALID, detail: `缺少需求内容：/sop ${trimmed} <需求>` };
  }
  return { ok: true, sopId: 'backend', prompt: trimmed };
}

/** Execute one DSH host `/sop` command against the TeamAgent service. */
export async function executeTeamAgentSopCommand(service, rawInput, options = {}) {
  const parsed = parseSopCommandInput(rawInput);
  if (!parsed.ok) return { kind: 'error', text: parsed.detail };
  const { sopId, prompt } = parsed;
  const invoke = typeof options.nativeDsh?.withToolExec === 'function' && options.invocation
    ? (fn) => options.nativeDsh.withToolExec({ agent: options.invocation.agent, signal: options.invocation.signal }, fn)
    : (fn) => fn();
  try {
    return await invoke(async () => {
      const published = await service.dispatch('sop.get', { id: sopId, published: true });
      if (!published || published.ok !== true) {
        return { kind: 'error', text: `SOP "${sopId}" 未找到或尚未发布：${published?.detail ?? published?.code ?? 'not published'}` };
      }
      const listed = await service.dispatch('chat.list', {});
      const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
      const executors = await service.dispatch('executors', {});
      const available = new Set(Array.isArray(executors?.detected) ? executors.detected : []);
      let sessionId = '';
      if (available.size > 0) {
        const reusable = sessions.find((session) => typeof session?.id === 'string' && available.has(session.executor));
        if (reusable !== undefined) sessionId = reusable.id;
      }
      if (sessionId === '') {
        const created = await service.dispatch('chat.quickstart', { sopId, actor: 'dsh-command' });
        if (!created || created.ok !== true) {
          return { kind: 'error', text: `无法创建 TeamAgent 会话：${created?.detail ?? created?.code ?? 'unknown'}` };
        }
        if (typeof created.session?.id === 'string') sessionId = created.session.id;
      }
      if (sessionId === '') return { kind: 'error', text: '无法创建 TeamAgent 会话：未返回 session id' };
      const sent = await service.dispatch('chat.send', {
        sessionId,
        text: `/sop ${sopId} ${prompt}`,
        author: '你',
        actor: 'dsh-command',
      });
      if (!sent || sent.ok !== true) {
        return { kind: 'error', text: `SOP "${sopId}" 启动失败：${sent?.detail ?? sent?.code ?? 'unknown'}` };
      }
      if (sent.queued === true) {
        return { kind: 'success', text: `TeamAgent 当前运行尚未结束，已排队：/sop ${sopId} ${prompt}` };
      }
      const run = sent.run && typeof sent.run === 'object' ? sent.run : {};
      const reply = typeof sent.reply === 'string' && sent.reply !== '' ? sent.reply : `SOP "${sopId}" 已启动。`;
      return { kind: 'success', text: typeof run.id === 'string' && run.id !== '' ? `${reply}\nrun: ${run.id}` : reply };
    });
  } catch (error) {
    return { kind: 'error', text: `SOP 执行失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Register the host `/sop` command so it appears in the DSH composer's `/` and `+` command lists.
 * Optional: hosts without a `commands` service (plain CLI and most unit tests) simply skip it.
 */
export function registerTeamAgentCommands(ctx, service, options = {}) {
  if (typeof ctx?.inject !== 'function') return [];
  const registered = [];
  try {
    ctx.inject(['commands'], (child) => {
      const registry = child?.commands;
      if (!registry || typeof registry.register !== 'function') return;
      try {
        const definition = {
          name: TEAM_AGENT_COMMAND_NAME,
          description: '运行 TeamAgent SOP：/sop <sop-id> <需求>（默认 backend；如 /sop backend 修复登录问题）',
          input: { hint: 'backend <需求>（可省略 sop-id，默认 backend）' },
          handler: (invocation) =>
            executeTeamAgentSopCommand(service, invocation?.rawInput ?? '', { nativeDsh: options.nativeDsh, invocation }),
        };
        const dispose = registry.register(definition);
        registered.push(definition.name);
        if (typeof dispose === 'function' && typeof child?.effect === 'function') {
          child.effect(() => dispose, 'w2m-team-agent: sop command');
        }
      } catch (error) {
        ctx?.logger?.warn?.(`${name}: the /sop command was not registered: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  } catch (error) {
    ctx?.logger?.warn?.(`${name}: the commands service was not available: ${error instanceof Error ? error.message : String(error)}`);
  }
  return registered;
}

export async function apply(ctx, config = {}, deps = {}) {
  const cfg = normalizePluginConfig(config);
  const nativeDsh = deps.service ? null : (deps.nativeDsh ?? createDshNativeExecutor(ctx, deps.nativeOptions));
  const serviceOptions = { ...(deps.serviceOptions ?? {}) };
  if (nativeDsh && typeof serviceOptions.dshRunner !== 'function') {
    serviceOptions.dshRunner = (input) => nativeDsh.run(input);
  }
  if (nativeDsh && typeof serviceOptions.executorDetector !== 'function') {
    serviceOptions.executorDetector = () => detectExecutorsWithHost(nativeDsh);
  }
  const executorDetector = typeof serviceOptions.executorDetector === 'function' ? serviceOptions.executorDetector : undefined;
  const service =
    deps.service ?? createTeamAgentService({
      mode: cfg.mode,
      stateDir: cfg.state_dir,
      repoPath: cfg.repo_path,
      defaultBranch: cfg.default_branch,
      sandboxMode: cfg.sandbox_mode,
      image: cfg.image,
      socketPath: cfg.docker_socket || undefined,
      permissionMode: cfg.permission_mode,
      executorOverrides: cfg.executor_overrides ?? undefined,
      maxRollbacks: cfg.max_rollbacks,
      ...serviceOptions,
    });
  ctx?.logger?.info?.(
    `${name}: configured; mode=${cfg.mode} sandbox=${cfg.sandbox_mode} image=${cfg.image} repo=${cfg.repo_path || '(unset)'} permission=${cfg.permission_mode}`,
  );
  try {
    registerTeamAgentRoutes(ctx, service, cfg);
  } catch (error) {
    ctx?.logger?.warn?.(`${name}: browser guide routes were not registered: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    registerTeamAgentCommands(ctx, service, { nativeDsh, cfg });
  } catch (error) {
    ctx?.logger?.warn?.(`${name}: the /sop command was not registered: ${error instanceof Error ? error.message : String(error)}`);
  }

  let disposed = false;
  ctx?.effect?.(() => () => {
    disposed = true;
  });

  const defineTool =
    typeof deps.defineTool === 'function'
      ? deps.defineTool
      : (await (deps.loadDefineTool ?? loadDefineTool)()).defineTool;
  const registered = [];
  const install = (child) => {
    if (child === null || typeof child !== 'object' || child.tools === undefined || typeof child.tools.register !== 'function') {
      ctx?.logger?.warn?.(`${name}: the host provided no tools service; the TeamAgent tools are not registered`);
      return;
    }
    for (const definition of buildTools({ service, defineTool, executors: deps.executors, executorDetector, nativeBridge: nativeDsh })) {
      child.tools.register(definition);
      registered.push(definition.name);
    }
    ctx?.logger?.info?.(`${name}: registered ${registered.length} tool(s)`);
  };
  if (ctx?.tools) install(ctx);
  else if (typeof ctx?.inject === 'function') ctx.inject(['tools'], install);
  else install(ctx);

  const dispose = () => {
    disposed = true;
  };
  for (const [key, value] of Object.entries({
    ok: true,
    mounted: true,
    registered,
    disposed: () => disposed,
    service,
    config: describeConfig(cfg),
  })) {
    dispose[key] = value;
  }
  Object.defineProperty(dispose, 'name', { value: name, configurable: true });
  return dispose;
}