/**
 * TeamAgent service facade: wires storage, roles, SOPs, sandbox, engine, chat, cost, schedule,
 * delivery, retro and the team features (projects, members, notifications, Needs review inbox)
 * into one object that the sub-plugin tools and the local CLI both call.
 */

import { TEAM_AGENT_SCHEMA, TEAM_AGENT_CODE, TEAM_AGENT_MODES, DEFAULT_TEAM_AGENT_MODE, clampText, createClock, createJsonStore, fail, isPlainObject, isValidId, newId, resolveTeamAgentRoot } from './shared.mjs';
import { PERMISSION_MODES, isExecutorId, listExecutors, detectExecutors } from './executors.mjs';
import { createRoleRepository } from './roles.mjs';
import { createSopRepository } from './sop.mjs';
import { DEFAULT_SANDBOX_IMAGE, createSandboxManager } from './sandbox.mjs';
import { createRunEngine } from './engine.mjs';
import { createChatService } from './chat.mjs';
import { createCostService } from './cost.mjs';
import { createScheduleService } from './schedule.mjs';
import { createDeliveryService } from './delivery.mjs';
import { createRsiService } from './rsi.mjs';

export const MEMBER_ROLES = Object.freeze(['owner', 'maintainer', 'developer', 'viewer']);

export function createTeamAgentService(options = {}) {
  const {
    mode = 'advanced',
    stateDir,
    now,
    sandboxMode = 'auto',
    image = DEFAULT_SANDBOX_IMAGE,
    socketPath,
    transport,
    localRunner,
    runner,
    spawnImpl,
    repoPath = '',
    defaultBranch = '',
    permissionMode = 'confirm',
    executorOverrides,
    runAgent,
    dshRunner,
    artifactProbe,
    hooks = {},
    autoRetro = true,
    httpJson,
    token,
    trackerFactory,
    chatRespond,
    dispatchRole,
    reviewer,
    priceTable,
    maxRollbacks,
    executorDetector,
  } = options;

  if (permissionMode !== undefined && !PERMISSION_MODES.includes(permissionMode)) {
    throw new TypeError(`permissionMode must be one of ${PERMISSION_MODES.join('|')}`);
  }
  const agentMode = TEAM_AGENT_MODES.includes(mode) ? mode : DEFAULT_TEAM_AGENT_MODE;
  const effectivePermissionMode = agentMode === 'novice' ? 'confirm' : (permissionMode ?? 'confirm');

  const root = resolveTeamAgentRoot(stateDir);
  const store = createJsonStore(root);
  const clock = createClock(now);
  const roleRepo = createRoleRepository({ store, now: clock });
  const sopRepo = createSopRepository({ store, now: clock });
  const sandboxManager = options.sandboxManager ?? createSandboxManager({
    mode: sandboxMode,
    image,
    socketPath,
    transport,
    localRunner,
    runner,
    spawnImpl,
    now: clock,
  });

  // ------------------------------------------------------------ notifications

  function notify({ type = 'info', title, detail, runId = null, gateId = null } = {}) {
    const entry = { id: newId('ntf'), type, title: String(title ?? ''), detail: detail === undefined ? null : String(detail), runId, gateId, at: clock() };
    store.appendJsonl('notifications.jsonl', entry);
    return entry;
  }

  function listNotifications({ limit = 50 } = {}) {
    const read = store.readJsonl('notifications.jsonl');
    const values = read.ok ? read.values : [];
    return { ok: true, notifications: values.slice(-limit).reverse() };
  }

  // ------------------------------------------------------------ engine hooks

  const engineHooks = {
    async onGateRequested(gate, run, node) {
      notify({ type: 'gate', title: `Human gate pending: ${node.label ?? node.id}`, detail: gate.prompt, runId: run.id, gateId: gate.id });
      if (typeof hooks.onGateRequested === 'function') {
        try {
          await hooks.onGateRequested(gate, run, node);
        } catch {
          /* hook errors are not run errors */
        }
      }
    },
    async onRunFinished(run) {
      notify({ type: 'run_finished', title: `Run ${run.status}: ${run.title ?? run.id}`, detail: run.error ? `${run.error.code ?? ''} ${run.error.detail ?? ''}`.trim() : null, runId: run.id });
      if (autoRetro && !run.parentRunId) {
        try {
          await rsi.retrospect(run.id);
        } catch {
          /* retro is best-effort */
        }
      }
      if (typeof hooks.onRunFinished === 'function') {
        try {
          await hooks.onRunFinished(run);
        } catch {
          /* hook errors are not run errors */
        }
      }
    },
  };

  const engine = createRunEngine({
    store,
    now: clock,
    sopRepo,
    roleRepo,
    sandboxManager,
    repoPath,
    defaultBranch,
    permissionMode: effectivePermissionMode,
    executorOverrides,
    runAgent,
    dshRunner,
    defaultExecutor: agentMode === 'novice' ? () => detectedExecutorIds()[0] ?? null : undefined,
    artifactProbe,
    hooks: engineHooks,
    maxRollbacks,
  });

  const chat = createChatService({ store, now: clock, engine, roleRepo, sopRepo, chatRespond, dispatchRole, reviewer });
  const cost = createCostService({ store, engine, now: clock, ...(priceTable ? { priceTable } : {}) });
  const schedule = createScheduleService({ store, engine, now: clock, repoPath });
  const delivery = createDeliveryService({ store, engine, now: clock, httpJson, token, trackerFactory, defaultRepoPath: repoPath });
  const rsi = createRsiService({ store, now: clock, sopRepo, roleRepo, engine });

  // ------------------------------------------------------------ team: projects & members

  function createProject(input = {}) {
    if (!isPlainObject(input)) return fail(TEAM_AGENT_CODE.INPUT_INVALID, 'project must be an object');
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name === '') return fail(TEAM_AGENT_CODE.INPUT_INVALID, 'name is required');
    const project = {
      id: newId('proj'),
      name,
      description: typeof input.description === 'string' ? input.description : '',
      repoPath: typeof input.repoPath === 'string' ? input.repoPath : '',
      remote: typeof input.remote === 'string' ? input.remote : '',
      createdAt: clock(),
    };
    store.write(`projects/${project.id}.json`, project);
    const index = store.read('projects/index.json');
    const ids = new Set(index.ok && Array.isArray(index.value?.ids) ? index.value.ids : []);
    ids.add(project.id);
    store.write('projects/index.json', { ids: [...ids].sort() });
    return { ok: true, project };
  }

  function listProjects() {
    const index = store.read('projects/index.json');
    const ids = index.ok && Array.isArray(index.value?.ids) ? index.value.ids : [];
    const projects = [];
    for (const id of ids) {
      const loaded = store.read(`projects/${id}.json`);
      if (loaded.ok) projects.push(loaded.value);
    }
    return { ok: true, projects };
  }

  function getProject(id) {
    if (!isValidId(id)) return fail(TEAM_AGENT_CODE.INPUT_INVALID, String(id));
    const loaded = store.read(`projects/${id}.json`);
    if (!loaded.ok) return fail(TEAM_AGENT_CODE.NOT_FOUND, `project ${id}`);
    return { ok: true, project: loaded.value };
  }

  function readMembers() {
    const loaded = store.read('members.json');
    return loaded.ok && Array.isArray(loaded.value?.members) ? loaded.value.members : [];
  }

  function addMember({ projectId, name, role = 'developer', actor = 'human' } = {}) {
    const project = projectId ? getProject(projectId) : { ok: true, project: null };
    if (!project.ok) return project;
    if (typeof name !== 'string' || name.trim() === '') return fail(TEAM_AGENT_CODE.INPUT_INVALID, 'member name is required');
    if (!MEMBER_ROLES.includes(role)) return fail(TEAM_AGENT_CODE.INPUT_INVALID, `role must be one of ${MEMBER_ROLES.join('|')}`);
    const members = readMembers();
    const member = { id: newId('mem'), projectId: projectId ?? null, name: name.trim(), role, addedBy: actor, createdAt: clock() };
    members.push(member);
    store.write('members.json', { members });
    return { ok: true, member, members: members.filter((item) => item.projectId === (projectId ?? null)) };
  }

  function listMembers(projectId) {
    const members = readMembers();
    return { ok: true, members: projectId ? members.filter((item) => item.projectId === projectId) : members };
  }

  function canMember(actor, projectId, minimum = 'developer') {
    if (!projectId) return { ok: true, allowed: true };
    const members = readMembers().filter((item) => item.projectId === projectId && item.name === actor);
    if (members.length === 0) return { ok: false, allowed: false, code: TEAM_AGENT_CODE.INPUT_INVALID, detail: `${actor} is not a member of ${projectId}` };
    const order = MEMBER_ROLES.indexOf(members[0].role);
    return { ok: true, allowed: order <= MEMBER_ROLES.indexOf(minimum), member: members[0] };
  }

  // ------------------------------------------------------------ Needs review inbox

  async function inbox() {
    const items = [];
    const gates = await engine.listGates({ status: 'pending' });
    for (const gateEntry of gates.gates) {
      const runLoaded = await engine.loadRun(gateEntry.runId);
      if (!runLoaded.ok) continue;
      const run = runLoaded.run;
      const gate = run.gates?.[gateEntry.gateId];
      if (!gate || gate.status !== 'pending') continue;
      items.push({
        kind: 'gate',
        gateId: gate.id,
        runId: run.id,
        nodeId: gate.nodeId,
        title: run.title ?? run.id,
        prompt: gate.prompt,
        packet: gate.packet ?? null,
        childRun: Boolean(run.parentRunId),
        createdAt: gate.createdAt,
      });
    }
    const runs = await engine.listRuns({});
    for (const summary of runs.runs) {
      if (summary.status !== 'succeeded') continue;
      if (summary.parentRunId) continue;
      if (store.has(`runs/${summary.id}/ack.json`)) continue;
      items.push({
        kind: 'run_review',
        runId: summary.id,
        title: summary.title,
        sopId: summary.sopId,
        sopVersion: summary.sopVersion,
        createdAt: summary.finishedAt ?? summary.createdAt,
      });
    }
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { ok: true, items, count: items.length };
  }

  function ack(runId, { by = 'human' } = {}) {
    if (typeof runId !== 'string' || runId === '') return fail(TEAM_AGENT_CODE.RUN_NOT_FOUND, String(runId));
    if (!store.has(`runs/${runId}.json`)) return fail(TEAM_AGENT_CODE.RUN_NOT_FOUND, runId);
    store.write(`runs/${runId}/ack.json`, { runId, by, at: clock() });
    return { ok: true, runId, ackedBy: by };
  }

  // ------------------------------------------------------------ status

  function detectExecutorStatuses() {
    const detected = typeof executorDetector === 'function' ? executorDetector() : detectExecutors();
    return Array.isArray(detected) ? detected : [];
  }

  function detectedExecutorIds() {
    const ids = [];
    for (const item of detectExecutorStatuses()) {
      if (item?.available && typeof item.id === 'string' && !ids.includes(item.id)) ids.push(item.id);
    }
    return ids;
  }

  async function noviceGuide({ session, sopId = 'backend', chosenExecutor } = {}) {
    const available = detectedExecutorIds();
    const recommended = chosenExecutor ?? available[0] ?? 'codebuddy';
    const sessionText = session?.id ?? '<session_id>';
    const steps = [
      {
        step: 1,
        title: '创建新手会话',
        tool: 'w2m_team_agent_chat',
        args: { action: 'quickstart', repo_path: repoPath || '' },
        cli: `w2m-team-agent quickstart --repo ${repoPath || '<repo>'}`,
        why: '自动选一个可用执行器（DSH 客户端内置优先，其次本机已安装的编程 CLI），并把权限固定为“先问我”。',
      },
      {
        step: 2,
        title: '用一句话提需求',
        tool: 'w2m_team_agent_chat',
        args: { action: 'send', session_id: sessionText, text: `/sop ${sopId} 你的需求` },
        cli: `w2m-team-agent chat send ${sessionText} "/sop ${sopId} 你的需求"`,
        why: '直接发 “/sop 你的需求”，主流程会自己跑；不需要先懂角色和节点。',
      },
      {
        step: 3,
        title: '只做人工拍板',
        tool: 'w2m_team_agent_gate',
        args: { action: 'list' },
        cli: 'w2m-team-agent gate inbox',
        why: '流程停下时会给你产物、退出码和审查摘要；通过、打回或拒绝都由你决定。',
      },
    ];
    return {
      ok: true,
      mode: agentMode,
      title: 'TeamAgent 新手模式',
      summary: '3 步完成：创建会话 → 发 “/sop 你的需求” → 人工拍板。',
      executor: recommended,
      detectedExecutors: available,
      repoPath: repoPath || null,
      sopId,
      steps,
      next: await nextGuideAction({ session, available, sopId }),
    };
  }

  async function nextGuideAction({ session, available, sopId = 'backend' } = {}) {
    const gates = await engine.listGates({ status: 'pending' });
    if (gates.gates.length > 0) {
      const gate = gates.gates[0];
      return {
        step: 3,
        kind: 'gate',
        title: '有待审批的人工门',
        tool: 'w2m_team_agent_gate',
        args: { action: 'packet', gate_id: gate.gateId },
        gateId: gate.gateId,
        runId: gate.runId,
      };
    }
    const sessions = chat.listSessions().sessions;
    const targetSession = session ?? sessions[0];
    if (!targetSession) {
      return {
        step: 1,
        kind: 'quickstart',
        title: '先创建一个新手会话',
        tool: 'w2m_team_agent_chat',
        args: { action: 'quickstart', repo_path: repoPath || '' },
      };
    }
    if (available.length === 0) {
      return {
        step: 2,
        kind: 'install-executor',
        title: '还没有检测到可用执行器',
        tool: 'w2m_team_agent_executors',
        args: { action: 'detect' },
        text: '在 DSH 客户端中请确认 DSH 内置执行器可用；其他环境请安装 CodeBuddy / Codex / Claude Code 等任一编程 CLI，再发送 /sop 需求。',
      };
    }
    return {
      step: 2,
      kind: 'send',
      title: '发送你的第一个需求',
      tool: 'w2m_team_agent_chat',
      args: { action: 'send', session_id: targetSession.id, text: `/sop ${sopId} 你的需求` },
      sessionId: targetSession.id,
    };
  }

  async function guide() {
    const sessions = chat.listSessions().sessions;
    return noviceGuide({ session: sessions[0] ?? null });
  }

  async function quickstartChat({ repoPath: requestedRepo, title, executor, sopId = 'backend', actor = 'human' } = {}) {
    const effectiveRepo = typeof requestedRepo === 'string' && requestedRepo.trim() !== '' ? requestedRepo.trim() : repoPath;
    const effectiveSop = typeof sopId === 'string' && sopId.trim() !== '' ? sopId.trim() : 'backend';
    const published = sopRepo.getPublished(effectiveSop);
    if (!published.ok) return published;
    const available = detectedExecutorIds();
    let chosenExecutor;
    if (typeof executor === 'string' && executor.trim() !== '') {
      if (!isExecutorId(executor.trim())) return fail(TEAM_AGENT_CODE.EXECUTOR_UNKNOWN, String(executor));
      chosenExecutor = executor.trim();
    } else {
      chosenExecutor = available[0] ?? 'codebuddy';
    }
    const created = chat.createSession({
      title: typeof title === 'string' && title.trim() !== '' ? title.trim() : 'TeamAgent 新手会话',
      executor: chosenExecutor,
      permissionMode: 'confirm',
      repoPath: effectiveRepo,
      actor,
    });
    if (!created.ok) return created;
    const guideResult = await noviceGuide({ session: created.session, sopId: effectiveSop, chosenExecutor });
    return {
      ...guideResult,
      session: created.session,
      executorAvailable: available.includes(chosenExecutor),
      welcome: `已创建新手会话。直接发送：/sop ${effectiveSop} 你的需求；停下来时用 w2m_team_agent_gate 审批。`,
    };
  }

  async function status() {
    const roles = roleRepo.list();
    const sops = sopRepo.list();
    const runs = await engine.listRuns({});
    const gates = await engine.listGates({ status: 'pending' });
    const requirements = delivery.listRequirements();
    const jobs = schedule.listJobs();
    const templates = schedule.listTemplates();
    const projects = listProjects();
    return {
      ok: true,
      schema: TEAM_AGENT_SCHEMA,
      mode: agentMode,
      root,
      repoPath: repoPath || null,
      sandbox: {
        mode: sandboxManager.requestedMode,
        resolved: sandboxManager.resolved(),
        image: sandboxManager.image,
      },
      permissionMode: effectivePermissionMode,
      executors: listExecutors().map((executor) => executor.id),
      permissionModes: [...PERMISSION_MODES],
      counts: {
        roles: roles.ok ? roles.roles.length : 0,
        sops: sops.ok ? sops.sops.length : 0,
        runs: runs.runs.length,
        pendingGates: gates.gates.length,
        requirements: requirements.requirements.length,
        schedules: jobs.jobs.length,
        templates: templates.templates.length,
        projects: projects.projects.length,
        chats: chat.listSessions().sessions.length,
      },
      recentRuns: runs.runs.slice(0, 10),
    };
  }

  // ------------------------------------------------------------ chat → SOP promotion

  const SOP_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
  const NODE_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;

  function slugifySopId(value) {
    return String(value ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
  }

  /**
   * Rule 1: get the flow working in chat first, then freeze it into an SOP. Roles consulted with
   * `@role:` in the session (plus the active run's SOP roles, if any) become ordered single-purpose
   * agent nodes, followed by a human approval gate. Saved as draft unless `publish === true`.
   */
  async function promoteSessionToSop(sessionId, { sopId, name, description = '', publish = false, actor = 'human', includeGate = true } = {}) {
    const loaded = chat.getSession(sessionId ?? '');
    if (!loaded.ok) return loaded;
    const session = loaded.session;
    const roleIds = [];
    for (const message of session.messages ?? []) {
      if (message?.kind === 'role' && typeof message.roleId === 'string' && !roleIds.includes(message.roleId)) roleIds.push(message.roleId);
    }
    if (session.activeRunId) {
      const runLoaded = await engine.loadRun(session.activeRunId);
      if (runLoaded.ok) {
        for (const node of runLoaded.run.sopSnapshot?.nodes ?? []) {
          if (node.type === 'agent' && typeof node.role === 'string' && !roleIds.includes(node.role)) roleIds.push(node.role);
        }
      }
    }
    if (roleIds.length === 0) {
      return fail(TEAM_AGENT_CODE.CHAT_INVALID, 'no @role consultation found in this session; run a few chat turns first, then promote');
    }
    let id;
    if (sopId !== undefined && sopId !== null && String(sopId).trim() !== '') {
      id = String(sopId).trim();
      if (!SOP_ID_RE.test(id)) return fail(TEAM_AGENT_CODE.SOP_INVALID, 'sop id must match /^[a-z][a-z0-9-]{1,47}$/');
    } else {
      const slug = slugifySopId(name ?? session.title);
      id = SOP_ID_RE.test(slug) ? slug : `chat-sop-${newId('x').slice(2, 8)}`;
    }
    const nodes = [];
    const usedNodeIds = new Set();
    for (const roleId of roleIds) {
      const roleLoaded = roleRepo.get(roleId);
      if (!roleLoaded.ok) return fail(TEAM_AGENT_CODE.ROLE_INVALID, `role ${roleId} not found`);
      const role = roleLoaded.role;
      let nodeId = roleId;
      if (!NODE_ID_RE.test(nodeId)) nodeId = `step-${nodes.length + 1}`;
      if (usedNodeIds.has(nodeId)) nodeId = `${nodeId.slice(0, 26)}-${nodes.length + 1}`;
      usedNodeIds.add(nodeId);
      const previous = nodes[nodes.length - 1]?.id;
      const produces = role.artifacts?.length ? [...role.artifacts] : [`${nodeId}.md`];
      const node = { id: nodeId, type: 'agent', role: roleId, label: role.name ?? roleId, produces };
      if (previous) {
        node.dependsOn = [previous];
        node.onFailure = previous;
      }
      nodes.push(node);
    }
    if (includeGate !== false) {
      const last = nodes[nodes.length - 1];
      let gateId = 'approve';
      while (usedNodeIds.has(gateId)) gateId = `${gateId}-gate`;
      const outputs = nodes.flatMap((node) => node.produces).join(', ');
      nodes.push({
        id: gateId,
        type: 'human_gate',
        label: '人工拍板',
        dependsOn: [last.id],
        prompt: `审阅 ${outputs}、测试/校验退出码与初审报告后拍板：通过，或带着问题打回。`,
        onFailure: last.id,
      });
    }
    const sopInput = {
      id,
      name: typeof name === 'string' && name.trim() !== '' ? name.trim() : session.title ?? id,
      description: typeof description === 'string' && description !== '' ? description : `Promoted from chat ${session.id}`,
      tags: ['promoted-from-chat'],
      nodes,
    };
    const saved = sopRepo.save(sopInput, { actor, publish: publish === true });
    if (!saved.ok) return saved;
    const updated = { ...session, promotedSopId: saved.sop.id, promotedSopVersion: saved.sop.version };
    store.write(`chats/${session.id}.json`, updated);
    return { ok: true, session: updated, sop: saved.sop, draft: saved.sop.status !== 'published', sourceSessionId: session.id, roles: roleIds };
  }

  // ------------------------------------------------------------ dispatch helper

  /** One entry point for the plugin tool: action-based dispatch with a uniform envelope. */
  async function dispatch(action, payload = {}) {
    try {
      switch (action) {
        case 'status':
          return await status();
        case 'guide':
          return await guide();
        case 'chat.quickstart':
          return await quickstartChat(payload);
        case 'executors':
          return { ok: true, executors: listExecutors(), detected: detectedExecutorIds(), detectedStatus: detectExecutorStatuses() };
        case 'role.list':
          return roleRepo.list();
        case 'role.get':
          return roleRepo.get(payload.id, payload.version);
        case 'role.save': {
          const saved = roleRepo.save(payload.role ?? payload, { actor: payload.actor });
          return saved;
        }
        case 'sop.list':
          return sopRepo.list();
        case 'sop.get':
          return payload.published ? sopRepo.getPublished(payload.id) : sopRepo.get(payload.id, payload.version);
        case 'sop.validate':
          return sopRepo.validate(payload.sop ?? payload);
        case 'sop.save':
          return sopRepo.save(payload.sop ?? payload, { actor: payload.actor, publish: payload.publish !== false });
        case 'sop.publish':
          return sopRepo.publish(payload.id, payload.version);
        case 'run.start': {
          const created = await engine.createRun({
            sopId: payload.sopId ?? payload.sop,
            version: payload.version,
            prompt: payload.prompt ?? payload.requirement,
            title: payload.title,
            repoPath: payload.repoPath,
            branch: payload.branch,
            requirementId: payload.requirementId ?? null,
            actor: payload.actor ?? 'human',
            permissionMode: payload.permissionMode,
            executor: payload.executor ?? null,
          });
          if (!created.ok) return created;
          const advanced = await engine.advance(created.run.id);
          return advanced.ok ? { ...advanced, run: advanced.run, id: created.run.id } : advanced;
        }
        case 'run.advance':
          return engine.advance(payload.runId ?? payload.id);
        case 'run.get':
          return engine.loadRun(payload.runId ?? payload.id);
        case 'run.list':
          return engine.listRuns({ status: payload.status, limit: payload.limit });
        case 'run.pause':
          return engine.pauseRun(payload.runId ?? payload.id, { by: payload.by ?? payload.actor });
        case 'run.resume':
          return engine.resumeRun(payload.runId ?? payload.id, { by: payload.by ?? payload.actor });
        case 'run.takeover':
          return engine.takeoverRun(payload.runId ?? payload.id, { by: payload.by ?? payload.actor });
        case 'run.cancel':
          return engine.cancelRun(payload.runId ?? payload.id, { by: payload.by ?? payload.actor, reason: payload.reason });
        case 'gate.list':
          return engine.listGates({ status: payload.status ?? 'pending' });
        case 'gate.packet':
          return engine.getGatePacket(payload.gateId ?? payload.id);
        case 'gate.decide':
          return engine.decideGate(payload.gateId ?? payload.id, {
            decision: payload.decision,
            by: payload.by ?? payload.actor,
            comment: payload.comment,
          });
        case 'inbox':
          return inbox();
        case 'inbox.ack':
          return ack(payload.runId ?? payload.id, { by: payload.by ?? payload.actor });
        case 'chat.create': {
          const createPayload = { ...payload };
          if (agentMode === 'novice') createPayload.permissionMode = 'confirm';
          if (!createPayload.executor) {
            const available = detectedExecutorIds();
            if (available.length > 0) createPayload.executor = available[0];
          }
          return chat.createSession(createPayload);
        }
        case 'chat.list':
          return chat.listSessions();
        case 'chat.get':
          return chat.getSession(payload.sessionId ?? payload.id);
        case 'chat.patch': {
          const patch = payload.patch ?? payload;
          if (agentMode === 'novice' && patch.permissionMode !== undefined && patch.permissionMode !== 'confirm') {
            return fail(TEAM_AGENT_CODE.CHAT_INVALID, 'novice mode only allows permissionMode=confirm; switch mode=advanced to change it');
          }
          return chat.patchSession(payload.sessionId ?? payload.id, patch);
        }
        case 'chat.send':
          return chat.sendMessage(payload.sessionId ?? payload.id, { text: payload.text, author: payload.author, actor: payload.actor });
        case 'chat.steer':
          return chat.steer(payload.sessionId ?? payload.id, { text: payload.text, author: payload.author, actor: payload.actor });
        case 'chat.files':
          return chat.listFiles(payload.sessionId ?? payload.id);
        case 'chat.file':
          return chat.readFile(payload.sessionId ?? payload.id, payload.path);
        case 'chat.promote':
          return promoteSessionToSop(payload.sessionId ?? payload.id, {
            sopId: payload.sopId ?? payload.sop_id,
            name: payload.name,
            description: payload.description,
            publish: payload.publish === true,
            actor: payload.actor,
            includeGate: payload.includeGate !== false,
          });
        case 'retro.get':
          return rsi.getRetro(payload.runId ?? payload.id);
        case 'retro.list':
          return rsi.listRetros();
        case 'retro.apply':
          return rsi.applyPrescription(payload.runId ?? payload.id, payload.prescriptionId, { actor: payload.actor });
        case 'insights':
          return cost.insights();
        case 'insights.export':
          return payload.format === 'svg' ? cost.exportSvg() : cost.exportHtml();
        case 'insights.ledger':
          return cost.ledger();
        case 'schedule.template.list':
          return schedule.listTemplates();
        case 'schedule.template.save':
          return schedule.saveTemplate(payload.template ?? payload, { actor: payload.actor });
        case 'schedule.template.render': {
          const loaded = schedule.getTemplate(payload.id, payload.version);
          return loaded.ok ? schedule.renderTemplate(loaded.template, payload.params ?? {}) : loaded;
        }
        case 'schedule.create':
          return schedule.createJob(payload);
        case 'schedule.list':
          return schedule.listJobs();
        case 'schedule.update':
          return schedule.updateJob(payload.id, payload.patch ?? payload);
        case 'schedule.delete':
          return schedule.deleteJob(payload.id);
        case 'schedule.tick':
          return schedule.tick(payload.at);
        case 'delivery.requirement.list':
          return delivery.listRequirements();
        case 'delivery.requirement.get':
          return delivery.getRequirement(payload.id ?? payload.requirementId);
        case 'delivery.requirement.create':
          return delivery.createRequirement(payload);
        case 'delivery.requirement.update':
          return delivery.updateRequirement(payload.id ?? payload.requirementId, payload.patch ?? payload);
        case 'delivery.requirement.start':
          return delivery.startRequirement(payload.id ?? payload.requirementId, payload);
        case 'delivery.pull.track':
          return delivery.trackPull(payload);
        case 'delivery.pull.refresh':
          return delivery.refreshDelivery(payload.requirementId ?? payload.id, payload.deliveryId);
        case 'delivery.branch.merge':
          return delivery.mergeBranch(payload);
        case 'project.list':
          return listProjects();
        case 'project.create':
          return createProject(payload);
        case 'member.list':
          return listMembers(payload.projectId);
        case 'member.add':
          return addMember(payload);
        case 'notifications':
          return listNotifications(payload);
        default:
          return fail(TEAM_AGENT_CODE.INPUT_INVALID, `unknown action ${action}`);
      }
    } catch (error) {
      return fail(TEAM_AGENT_CODE.INPUT_INVALID, error instanceof Error ? error.message : String(error));
    }
  }

  return {
    root,
    mode: agentMode,
    store,
    clock,
    sandboxManager,
    roleRepo,
    sopRepo,
    engine,
    chat,
    cost,
    schedule,
    delivery,
    rsi,
    notify,
    listNotifications,
    createProject,
    listProjects,
    getProject,
    addMember,
    listMembers,
    canMember,
    inbox,
    ack,
    status,
    guide,
    quickstart: quickstartChat,
    detectExecutors: detectExecutorStatuses,
    detectedExecutorIds,
    dispatch,
    isExecutorId,
    clampText,
  };
}