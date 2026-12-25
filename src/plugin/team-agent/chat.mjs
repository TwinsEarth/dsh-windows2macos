/**
 * TeamAgent Chat workbench: one shared session backed by one Main Bot and one workspace.
 *
 * - every session carries its own executor / model / permission mode
 * - `@role:`, `@skill:`, `@requirement:`, `@sop:`, `@repo:` references are parsed out of the text
 * - messages sent while a run is active are queued; `steer` interrupts and is pushed straight into
 *   the running run's feedback so the next agent step reads it
 * - `auto-review` asks an independent reviewer that only ever sees the current initiator's text,
 *   never earlier messages from other members
 */

import { TEAM_AGENT_CODE, clampText, fail, isPlainObject, newId } from './shared.mjs';
import { PERMISSION_MODES, isExecutorId } from './executors.mjs';

const REF_PATTERN = /@(role|skill|requirement|sop|repo):([A-Za-z0-9._/\-\u4e00-\u9fa5]+)/g;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'taken_over']);

export function parseReferences(text) {
  const refs = { role: [], skill: [], requirement: [], sop: [], repo: [] };
  const source = typeof text === 'string' ? text : '';
  let match;
  REF_PATTERN.lastIndex = 0;
  while ((match = REF_PATTERN.exec(source)) !== null) {
    const kind = match[1];
    const value = match[2];
    if (!refs[kind].includes(value)) refs[kind].push(value);
  }
  return { refs, text: source.replace(REF_PATTERN, '').replace(/\s+/g, ' ').trim() };
}

const DESTRUCTIVE = [
  /rm\s+-rf\s+[/~]/,
  /git\s+push\s+.*--force/,
  /git\s+reset\s+--hard/,
  /drop\s+(table|database)/i,
  /--no-verify/,
  /force[- ]?push/i,
  // Irreversible red lines: direct push to main/master, merging PR/MR, closing issues.
  /git\s+push\s+(?:[^\s;]+\s+)*(?:main|master)\b/i,
  /\b(?:gh|glab)\s+(?:pr|mr)\s+merge\b/i,
  /\b(?:gh|glab)\s+issue\s+(?:close|delete)\b/i,
];

export function assessRisk(text) {
  const value = typeof text === 'string' ? text : '';
  const hits = DESTRUCTIVE.filter((pattern) => pattern.test(value)).map((pattern) => String(pattern));
  return { level: hits.length > 0 ? 'high' : 'low', hits };
}

export function createChatService({ store, now = () => new Date().toISOString(), engine, roleRepo, chatRespond, dispatchRole, reviewer } = {}) {
  if (!store) throw new TypeError('store is required');
  if (!engine) throw new TypeError('engine is required');
  const stamp = () => (typeof now === 'function' ? now() : new Date().toISOString());

  function saveSession(session) {
    session.updatedAt = stamp();
    store.write(`chats/${session.id}.json`, session);
    const ids = new Set(listIds());
    ids.add(session.id);
    store.write('chats/index.json', { ids: [...ids].sort() });
    return { ok: true, session };
  }

  function listIds() {
    const index = store.read('chats/index.json');
    return index.ok && Array.isArray(index.value?.ids) ? index.value.ids : [];
  }

  function getSession(id) {
    if (typeof id !== 'string' || id === '') return fail(TEAM_AGENT_CODE.CHAT_INVALID, String(id));
    const loaded = store.read(`chats/${id}.json`);
    if (!loaded.ok) return fail(TEAM_AGENT_CODE.NOT_FOUND, `chat ${id}`);
    return { ok: true, session: loaded.value };
  }

  function listSessions() {
    const out = [];
    for (const id of listIds()) {
      const loaded = store.read(`chats/${id}.json`);
      if (!loaded.ok) continue;
      const session = loaded.value;
      out.push({
        id: session.id,
        title: session.title,
        executor: session.executor,
        model: session.model,
        permissionMode: session.permissionMode,
        activeRunId: session.activeRunId ?? null,
        queued: session.queue?.length ?? 0,
        messages: session.messages?.length ?? 0,
        updatedAt: session.updatedAt,
      });
    }
    out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { ok: true, sessions: out };
  }

  function createSession(options = {}) {
    const executor = options.executor ?? 'codebuddy';
    if (!isExecutorId(executor)) return fail(TEAM_AGENT_CODE.EXECUTOR_UNKNOWN, String(executor));
    const permissionMode = options.permissionMode ?? 'confirm';
    if (!PERMISSION_MODES.includes(permissionMode)) {
      return fail(TEAM_AGENT_CODE.CHAT_INVALID, `permissionMode must be one of ${PERMISSION_MODES.join('|')}`);
    }
    const timestamp = stamp();
    const session = {
      id: newId('chat'),
      title: typeof options.title === 'string' && options.title.trim() !== '' ? options.title.trim() : 'TeamAgent chat',
      executor,
      model: typeof options.model === 'string' ? options.model.trim() : '',
      permissionMode,
      repoPath: typeof options.repoPath === 'string' ? options.repoPath : '',
      actor: typeof options.actor === 'string' ? options.actor : 'human',
      messages: [],
      queue: [],
      steer: null,
      activeRunId: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    saveSession(session);
    return { ok: true, session };
  }

  function patchSession(id, patch = {}) {
    const loaded = getSession(id);
    if (!loaded.ok) return loaded;
    const session = loaded.session;
    if (patch.executor !== undefined) {
      if (!isExecutorId(patch.executor)) return fail(TEAM_AGENT_CODE.EXECUTOR_UNKNOWN, String(patch.executor));
      session.executor = patch.executor;
    }
    if (patch.model !== undefined) session.model = String(patch.model);
    if (patch.permissionMode !== undefined) {
      if (!PERMISSION_MODES.includes(patch.permissionMode)) {
        return fail(TEAM_AGENT_CODE.CHAT_INVALID, `permissionMode must be one of ${PERMISSION_MODES.join('|')}`);
      }
      session.permissionMode = patch.permissionMode;
    }
    if (patch.title !== undefined) session.title = String(patch.title);
    if (patch.repoPath !== undefined) session.repoPath = String(patch.repoPath);
    saveSession(session);
    return { ok: true, session };
  }

  function appendMessage(session, message) {
    const entry = { id: newId('msg'), at: stamp(), ...message };
    session.messages.push(entry);
    if (session.messages.length > 400) session.messages.splice(0, session.messages.length - 400);
    return entry;
  }

  /**
   * Independent review model: no tools, no credentials, and — critically — only the initiator's
   * own text, never the rest of the shared conversation.
   */
  function reviewAction({ session, actor, text }) {
    const risk = assessRisk(text);
    const initiator = typeof actor === 'string' && actor !== '' ? actor : session.actor;
    if (typeof reviewer === 'function') {
      const verdict = reviewer({ actor: initiator, text, risk, sessionId: session.id });
      if (isPlainObject(verdict)) return verdict;
    }
    if (risk.level === 'high') {
      return { approved: false, risk: 'high', reason: `destructive operation flagged: ${risk.hits.join(', ')}` };
    }
    return { approved: true, risk: 'low', reason: 'routine operation initiated by a session member' };
  }

  function permissionDecision(session, { actor, text }) {
    const mode = session.permissionMode ?? 'confirm';
    if (mode === 'full-auto') {
      const risk = assessRisk(text);
      if (risk.level === 'high') return { decision: 'ask', reason: `destructive command requires confirmation: ${risk.hits.join(', ')}` };
      return { decision: 'allow', mode };
    }
    if (mode === 'auto-review') {
      const verdict = reviewAction({ session, actor, text });
      if (verdict.approved) return { decision: 'allow', mode, review: verdict };
      return { decision: 'ask', mode, reason: verdict.reason, review: verdict };
    }
    const risk = assessRisk(text);
    return { decision: 'ask', mode, reason: risk.level === 'high' ? risk.hits.join(', ') : 'confirm mode requires approval for mutating actions' };
  }

  function activeRun(session) {
    if (!session.activeRunId) return null;
    const loaded = store.read(`runs/${session.activeRunId}.json`);
    return loaded.ok ? loaded.value : null;
  }

  async function dispatchTurn(session, { text, actor, refs, parsed }) {
    const timestamp = stamp();
    // 1. Explicit SOP dispatch: `/sop <id> ...` or `@sop:<id>`.
    const sopCommand = /^\/sop\s+([a-z][a-z0-9-]{1,47})\b([\s\S]*)$/.exec(parsed);
    const sopId = refs.sop[0] ?? (sopCommand ? sopCommand[1] : null);
    if (sopId) {
      const prompt = sopCommand ? sopCommand[2].trim() || parsed : parsed;
      const created = await engine.createRun({
        sopId,
        prompt: prompt || text,
        title: `${session.title}: ${(prompt || text).slice(0, 50)}`,
        repoPath: session.repoPath,
        actor,
        permissionMode: session.permissionMode === 'full-auto' ? 'full-auto' : session.permissionMode,
        executor: session.executor,
      });
      if (created.ok === false) {
        appendMessage(session, { role: 'assistant', kind: 'error', text: `SOP 启动失败（${created.code}）：${created.detail ?? ''}` });
        saveSession(session);
        return { ok: false, code: created.code, detail: created.detail, session };
      }
      session.activeRunId = created.run.id;
      saveSession(session);
      const advanced = await engine.advance(created.run.id);
      const run = advanced.ok ? advanced.run : created.run;
      session.activeRunId = run.id;
      const reply = describeRun(run);
      appendMessage(session, { role: 'assistant', kind: 'run', text: reply, runId: run.id, data: { status: run.status, gate: advanced.gate ?? null } });
      saveSession(session);
      return { ok: true, session, run, reply };
    }

    // 2. `@role:<id> <question>`: read-only consult with a single role.
    if (refs.role.length > 0 && roleRepo) {
      const roleId = refs.role[0];
      const roleLoaded = roleRepo.get(roleId);
      if (!roleLoaded.ok) {
        appendMessage(session, { role: 'assistant', kind: 'error', text: `未找到角色 ${roleId}` });
        saveSession(session);
        return { ok: false, code: roleLoaded.code, session };
      }
      const role = roleLoaded.role;
      let output;
      if (typeof dispatchRole === 'function') {
        const dispatched = await dispatchRole({ session, role, text: parsed, actor });
        output = dispatched?.ok === false ? `角色执行失败：${dispatched.detail ?? dispatched.code}` : String(dispatched?.output ?? dispatched?.text ?? '');
      } else {
        output = `[${role.name} · ${role.executor}] 只读咨询：${parsed || text}`;
      }
      appendMessage(session, { role: 'assistant', kind: 'role', roleId, text: clampText(output, 8_000), data: { executor: role.executor } });
      appendMessage(session, { role: 'system', kind: 'note', text: `@${role.name} 的咨询结论已同步给 Main Bot，由 Main Bot 统筹后续动作。` });
      saveSession(session);
      return { ok: true, session, reply: output };
    }

    // 3. Main Bot: small change / question.
    const decision = permissionDecision(session, { actor, text });
    if (decision.decision === 'ask') {
      appendMessage(session, { role: 'assistant', kind: 'approval', text: `等待确认（${decision.mode}）：${decision.reason}`, data: decision });
      saveSession(session);
      return { ok: true, session, pendingApproval: decision };
    }
    let reply;
    if (typeof chatRespond === 'function') {
      const responded = await chatRespond({ session, text: parsed || text, actor, refs });
      reply = typeof responded === 'string' ? responded : String(responded?.text ?? '');
    } else {
      reply = `Main Bot 已收到（${session.executor}${session.model ? ` / ${session.model}` : ''}，权限 ${session.permissionMode}）：${parsed || text}`;
    }
    appendMessage(session, { role: 'assistant', kind: 'text', text: clampText(reply, 8_000), data: decision.review ? { review: decision.review } : undefined });
    saveSession(session);
    void timestamp;
    return { ok: true, session, reply };
  }

  function describeRun(run) {
    const waiting = Object.values(run.gates ?? {}).find((gate) => gate.status === 'pending');
    if (waiting) return `SOP ${run.sopId}@v${run.sopVersion} 正在等待人工门（${waiting.nodeId}）：${waiting.prompt}`;
    if (run.status === 'succeeded') return `SOP ${run.sopId}@v${run.sopVersion} 已完成。`;
    if (run.status === 'failed') return `SOP ${run.sopId}@v${run.sopVersion} 失败：${run.error?.code ?? ''} ${run.error?.detail ?? ''}`.trim();
    return `SOP ${run.sopId}@v${run.sopVersion} 状态：${run.status}`;
  }

  async function sendMessage(sessionId, { text, author = 'human', actor } = {}) {
    if (typeof text !== 'string' || text.trim() === '') return fail(TEAM_AGENT_CODE.CHAT_INVALID, 'text is required');
    const loaded = getSession(sessionId);
    if (!loaded.ok) return loaded;
    const session = loaded.session;
    const who = typeof actor === 'string' && actor !== '' ? actor : session.actor;
    const parsedRefs = parseReferences(text);
    const run = activeRun(session);
    const busy = run && !TERMINAL.has(run.status) && run.status !== 'waiting_gate';
    const userMessage = appendMessage(session, {
      role: 'user',
      kind: 'text',
      author: typeof author === 'string' ? author : 'human',
      text,
      refs: parsedRefs.refs,
    });
    if (busy) {
      session.queue.push({ id: newId('q'), text, author: userMessage.author, actor: who, at: userMessage.at });
      appendMessage(session, { role: 'system', kind: 'queued', text: `消息已排队（当前运行 ${run.id} 进行中），将在本轮结束后发送。`, data: { queueLength: session.queue.length } });
      saveSession(session);
      return { ok: true, session, queued: true, queueLength: session.queue.length };
    }
    saveSession(session);
    return dispatchTurn(session, { text, actor: who, refs: parsedRefs.refs, parsed: parsedRefs.text });
  }

  /** Interrupt the active run and push the message straight into its feedback channel. */
  async function steer(sessionId, { text, author = 'human', actor } = {}) {
    if (typeof text !== 'string' || text.trim() === '') return fail(TEAM_AGENT_CODE.CHAT_INVALID, 'text is required');
    const loaded = getSession(sessionId);
    if (!loaded.ok) return loaded;
    const session = loaded.session;
    const run = activeRun(session);
    if (!run || TERMINAL.has(run.status)) {
      return sendMessage(sessionId, { text, author, actor });
    }
    const steerEntry = { id: newId('steer'), text, author, at: stamp() };
    session.steer = steerEntry;
    appendMessage(session, { role: 'user', kind: 'steer', author: steerEntry.author, text, data: { steerId: steerEntry.id } });
    run.feedback = run.feedback ?? [];
    run.feedback.push(`[steer by ${author}] ${clampText(text, 2_000)}`);
    (run.events = run.events ?? []).push({ seq: run.events.length + 1, at: stamp(), type: 'chat.steer', text: clampText(text, 500) });
    run.updatedAt = stamp();
    store.write(`runs/${run.id}.json`, run);
    appendMessage(session, { role: 'assistant', kind: 'steer', text: `已打断并向运行 ${run.id} 发送 Steer 指令。`, data: { runId: run.id } });
    saveSession(session);
    return { ok: true, session, steered: true, runId: run.id, steer: steerEntry };
  }

  /** Send the next queued message once the active run is no longer busy. */
  async function drainQueue(sessionId) {
    const loaded = getSession(sessionId);
    if (!loaded.ok) return loaded;
    const session = loaded.session;
    if (!session.queue?.length) return { ok: true, session, drained: 0 };
    const run = activeRun(session);
    if (run && !TERMINAL.has(run.status) && run.status !== 'waiting_gate') {
      return { ok: true, session, drained: 0, busy: true };
    }
    const next = session.queue.shift();
    saveSession(session);
    const result = await sendMessage(sessionId, { text: next.text, author: next.author, actor: next.actor });
    return { ...result, drained: 1 };
  }

  /** Sidebar file list: artifacts produced by the session's active (or last) run. */
  function listFiles(sessionId) {
    const loaded = getSession(sessionId);
    if (!loaded.ok) return loaded;
    const session = loaded.session;
    const runLoaded = session.activeRunId ? store.read(`runs/${session.activeRunId}.json`) : fail(TEAM_AGENT_CODE.NOT_FOUND, 'no run');
    if (!runLoaded.ok) return { ok: true, files: [] };
    const run = runLoaded.value;
    const files = [];
    for (const state of Object.values(run.nodes ?? {})) {
      for (const artifact of state.artifacts ?? []) {
        const relPath = typeof artifact === 'string' ? artifact : artifact.path;
        files.push({
          path: relPath,
          nodeId: state.id,
          previewPath: `runs/${run.id}/artifacts/${state.id}/${relPath}`,
          bytes: typeof artifact === 'object' ? artifact.bytes ?? null : null,
        });
      }
    }
    return { ok: true, runId: run.id, files };
  }

  /** Read one artifact's source, for the sidebar code viewer. */
  function readFile(sessionId, relPath) {
    const listed = listFiles(sessionId);
    if (!listed.ok) return listed;
    const match = listed.files.find((file) => file.path === relPath);
    if (!match) return fail(TEAM_AGENT_CODE.NOT_FOUND, `artifact ${relPath}`);
    const loaded = store.readText(match.previewPath);
    if (!loaded.ok) return loaded;
    return { ok: true, path: relPath, runId: listed.runId, text: loaded.text };
  }

  return {
    createSession,
    getSession,
    listSessions,
    patchSession,
    sendMessage,
    steer,
    drainQueue,
    listFiles,
    readFile,
    parseReferences,
    permissionDecision,
    reviewAction,
  };
}