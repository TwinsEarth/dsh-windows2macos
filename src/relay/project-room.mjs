/**
 * Project room (M4, v1.3.10-beta.12 slice).
 *
 * A project is the shared object a fleet lacks today: tasks, artifacts, memory, decisions and refs belong to it, and every
 * client reads the same membership and the same event sequence. This module owns the object, its members, the permission
 * matrix and the snapshot/event protocol; it deliberately holds no relay state of its own so it can be replayed and tested.
 *
 * Permissions are deny-by-default: an action is allowed only when the member's role is at or above the role the action
 * requires. A role change is an event, like every other mutation, so "who could do what, when" is answerable afterwards.
 */
export const PROJECT_ROLES = Object.freeze(['observer', 'worker', 'maintainer', 'owner']);

const RANK = Object.freeze({ observer: 0, worker: 1, maintainer: 2, owner: 3 });

/** action -> minimum role */
export const PROJECT_ACTIONS = Object.freeze({
  read: 'observer',
  dispatch: 'worker',
  artifact: 'worker',
  lock: 'worker',
  memory: 'maintainer',
  decide: 'maintainer',
  merge: 'maintainer',
  settings: 'maintainer',
  members: 'owner',
});

/** Settings a project may carry. Unknown keys are refused so a typo cannot look like a policy. */
export const PROJECT_SETTINGS = Object.freeze({
  merge_requires_review: 'boolean',
  merge_requires_tests: 'boolean',
});

export class ProjectRoomError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'ProjectRoomError';
    this.code = code;
    this.detail = detail;
  }
}

export function createProjectRoom({ now = () => Date.now(), onEvent = null } = {}) {
  const projects = new Map();
  const events = [];
  let seq = 0;
  let counter = 0;

  const emit = (projectId, type, actor, payload) => {
    seq += 1;
    const event = { seq, project_id: projectId, type, actor, payload, at: new Date(now()).toISOString() };
    events.push(event);
    if (typeof onEvent === 'function') onEvent(event);
    return event;
  };

  const requireProject = (projectId) => {
    const project = projects.get(projectId);
    if (!project) throw new ProjectRoomError('PROJECT_NOT_FOUND', 'unknown project', { project_id: projectId });
    return project;
  };

  /**
   * 机器身份的两种 kind 视为同一族：'machine'（运维/注册口径）与 'member'（请求主体口径）。
   * 同一个 machine_id 只要 kind 落在这一族里就算同一成员——否则 operator 用 kind:'machine'
   * 加的成员永远匹配不上以 actorKind:'member' 进来的签名请求，成员会被误判 403 NOT_A_MEMBER。
   */
  const MACHINE_KINDS = new Set(['machine', 'member']);
  const sameKind = (a, b) => a === b || (MACHINE_KINDS.has(a) && MACHINE_KINDS.has(b));

  const findMember = (project, member) => {
    if (!member || typeof member !== 'object' || typeof member.kind !== 'string' || typeof member.id !== 'string') return null;
    return project.members.find((entry) => sameKind(entry.kind, member.kind) && entry.id === member.id) ?? null;
  };

  return {
    /** Create a project; the creator becomes its owner. */
    createProject({ name, origin = null, createdBy, projectId = null }) {
      if (typeof name !== 'string' || name.trim() === '') throw new ProjectRoomError('BAD_REQUEST', 'project name is required');
      if (origin !== null && (typeof origin !== 'object' || Array.isArray(origin))) throw new ProjectRoomError('BAD_REQUEST', 'origin must be an object or null', { code: 'INVALID_ORIGIN' });
      if (!createdBy || typeof createdBy.kind !== 'string' || typeof createdBy.id !== 'string') throw new ProjectRoomError('BAD_REQUEST', 'createdBy member is required');
      counter += 1;
      const assigned = typeof projectId === 'string' && projectId !== '' ? projectId : 'prj-' + String(counter).padStart(4, '0') + '-' + now().toString(36);
      if (projects.has(assigned)) throw new ProjectRoomError('DUPLICATE_PROJECT', 'project id already exists', { project_id: assigned });
      const project = {
        project_id: assigned,
        name: name.trim(),
        origin: origin === null ? null : { ...origin },
        created_at: new Date(now()).toISOString(),
        created_by: { ...createdBy },
        settings: { merge_requires_review: false, merge_requires_tests: false },
        members: [{ ...createdBy, role: 'owner', joined_at: new Date(now()).toISOString() }],
      };
      projects.set(assigned, project);
      emit(assigned, 'project.created', createdBy, { name: project.name });
      return { ok: true, project: this.snapshot({ projectId: assigned }) };
    },
    addMember({ projectId, member, role }) {
      const project = requireProject(projectId);
      if (!PROJECT_ROLES.includes(role)) throw new ProjectRoomError('BAD_ROLE', 'unknown role', { role });
      if (!member || typeof member.kind !== 'string' || typeof member.id !== 'string' || typeof member.id === 'undefined') throw new ProjectRoomError('BAD_REQUEST', 'member needs kind and id');
      if (findMember(project, member) !== null) throw new ProjectRoomError('DUPLICATE_MEMBER', 'member already belongs to this project', { member });
      const entry = { kind: member.kind, id: member.id, name: typeof member.name === 'string' ? member.name : null, role, joined_at: new Date(now()).toISOString() };
      project.members.push(entry);
      emit(projectId, 'member.added', member, { role });
      return { ok: true, member: { ...entry } };
    },
    removeMember({ projectId, member }) {
      const project = requireProject(projectId);
      const index = project.members.findIndex((entry) => entry.kind === member?.kind && entry.id === member?.id);
      if (index < 0) throw new ProjectRoomError('MEMBER_NOT_FOUND', 'member does not belong to this project', { member });
      const [removed] = project.members.splice(index, 1);
      if (removed.role === 'owner' && project.members.every((entry) => entry.role !== 'owner')) {
        project.members.splice(index, 0, removed);
        throw new ProjectRoomError('LAST_OWNER', 'a project must keep at least one owner', { member });
      }
      emit(projectId, 'member.removed', member, { role: removed.role });
      return { ok: true };
    },
    setRole({ projectId, member, role }) {
      const project = requireProject(projectId);
      if (!PROJECT_ROLES.includes(role)) throw new ProjectRoomError('BAD_ROLE', 'unknown role', { role });
      const entry = findMember(project, member);
      if (entry === null) throw new ProjectRoomError('MEMBER_NOT_FOUND', 'member does not belong to this project', { member });
      if (entry.role === role) return { ok: true, member: { ...entry }, changed: false };
      const previous = entry.role;
      entry.role = role;
      emit(projectId, 'member.role_changed', member, { from: previous, to: role });
      return { ok: true, member: { ...entry }, changed: true };
    },
    /**
     * Update project policy. Only declared boolean settings are accepted: a merge gate that cannot be
     * read as a boolean is worse than no gate, because it looks enforced and is not.
     */
    updateSettings({ projectId, settings, actor = null }) {
      const project = requireProject(projectId);
      if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new ProjectRoomError('BAD_REQUEST', 'settings must be an object', { code: 'INVALID_SETTINGS' });
      }
      const next = {};
      for (const [key, value] of Object.entries(settings)) {
        const type = PROJECT_SETTINGS[key];
        if (type === undefined) throw new ProjectRoomError('BAD_REQUEST', 'unknown project setting', { code: 'UNKNOWN_SETTING', key });
        if (typeof value !== type) throw new ProjectRoomError('BAD_REQUEST', 'project setting has the wrong type', { code: 'INVALID_SETTING', key, expected: type });
        next[key] = value;
      }
      if (Object.keys(next).length === 0) return { ok: true, changed: false, settings: { ...project.settings } };
      const before = { ...project.settings };
      Object.assign(project.settings, next);
      const changed = Object.keys(next).filter((key) => before[key] !== project.settings[key]);
      if (changed.length > 0) emit(projectId, 'project.settings_updated', actor, { before, after: { ...project.settings }, changed });
      return { ok: true, changed: changed.length > 0, settings: { ...project.settings } };
    },
    memberOf({ projectId, member }) {
      const project = requireProject(projectId);
      return findMember(project, member);
    },
    /** Deny-by-default permission check. Returns a value; the caller decides whether to throw. */
    mayAct({ projectId, member, action }) {
      const project = requireProject(projectId);
      const required = PROJECT_ACTIONS[action];
      if (!required) throw new ProjectRoomError('BAD_REQUEST', 'unknown action', { action });
      const entry = findMember(project, member);
      if (entry === null) return { ok: false, code: 'NOT_A_MEMBER', action, required_role: required, current_role: null };
      if (RANK[entry.role] >= RANK[required]) return { ok: true, action, role: entry.role };
      return { ok: false, code: 'FORBIDDEN_ACTION', action, required_role: required, current_role: entry.role };
    },
    /** A project snapshot carrying the event sequence it is consistent with. */
    snapshot({ projectId, extras = {} }) {
      const project = requireProject(projectId);
      return {
        project: {
          project_id: project.project_id,
          name: project.name,
          origin: project.origin,
          created_at: project.created_at,
          created_by: project.created_by,
          settings: { ...project.settings },
        },
        members: project.members.map((entry) => ({ ...entry })),
        ...extras,
        last_event_seq: seq,
      };
    },
    /** Incremental events for one project, seq strictly greater than sinceSeq. */
    events({ projectId, sinceSeq = 0, limit = 200 }) {
      requireProject(projectId);
      const projectEvents = events.filter((event) => event.project_id === projectId);
      const available = projectEvents.filter((event) => event.seq > sinceSeq);
      const slice = available.slice(0, Math.max(0, limit));
      const latestSeq = projectEvents.length > 0 ? projectEvents[projectEvents.length - 1].seq : sinceSeq;
      return {
        events: slice.map((event) => ({ ...event, payload: { ...event.payload } })),
        next_seq: slice.length > 0 ? slice[slice.length - 1].seq : sinceSeq,
        latest_seq: latestSeq,
        oldest_available_seq: available.length > 0 ? available[0].seq : null,
        // More events exist than this page returned: the client must page with next_seq instead of
        // assuming the replay is complete (the old shape made an over-limit page look final).
        truncated: available.length > slice.length,
        remaining: Math.max(0, available.length - slice.length),
      };
    },
    /** Projects a member belongs to. */
    listProjects({ member }) {
      return { projects: [...projects.values()].filter((project) => findMember(project, member) !== null).map((project) => ({ project_id: project.project_id, name: project.name, origin: project.origin })) };
    },
    appendEvent({ projectId, type, actor, payload = {} }) {
      requireProject(projectId);
      return { ok: true, event: emit(projectId, type, actor, payload) };
    },
    /** Every event in the room, as copies (cross-relay export; the caller must not mutate the log). */
    allEvents() {
      return events.map((event) => JSON.parse(JSON.stringify(event)));
    },
    /**
     * Append an event that arrived from another relay, assigning this room's own seq.
     *
     * Deliberately silent: imported history must not look like a local mutation, so `onEvent`
     * (metrics, SSE push, notifications, persistence) is not invoked here. The caller decides how
     * imported events are surfaced and made durable.
     */
    importEvent(event) {
      if (event === null || typeof event !== 'object') throw new ProjectRoomError('BAD_REQUEST', 'event is required');
      if (typeof event.project_id !== 'string' || event.project_id === '') throw new ProjectRoomError('BAD_REQUEST', 'event.project_id is required');
      if (typeof event.type !== 'string' || event.type.trim() === '') throw new ProjectRoomError('BAD_REQUEST', 'event.type is required');
      if (typeof event.at !== 'string' || Number.isNaN(Date.parse(event.at))) throw new ProjectRoomError('BAD_REQUEST', 'event.at must be a timestamp', { at: event.at });
      seq += 1;
      const stored = {
        seq,
        project_id: event.project_id,
        type: event.type,
        actor: event.actor !== null && typeof event.actor === 'object' ? JSON.parse(JSON.stringify(event.actor)) : null,
        payload: event.payload !== null && typeof event.payload === 'object' ? JSON.parse(JSON.stringify(event.payload)) : {},
        at: event.at,
      };
      for (const key of Object.keys(event)) {
        if (key === 'seq' || key === 'project_id' || key === 'type' || key === 'actor' || key === 'payload' || key === 'at') continue;
        if (event[key] === undefined) continue;
        try { stored[key] = JSON.parse(JSON.stringify(event[key])); } catch { /* a field that cannot be copied is dropped */ }
      }
      events.push(stored);
      return JSON.parse(JSON.stringify(stored));
    },
    /**
     * Import a project another relay created (or fill in missing fields on one that already exists).
     *
     * A new project keeps the id/name/origin/created_at/created_by/settings/members it arrived with.
     * An existing project is only filled in where a field is missing, so a plain fill can never
     * clobber newer local metadata. A deterministic merge that has already decided a name/settings
     * pair is the winner can pass `options.overwriteMeta`; only name and settings are overwritten then.
     */
    importProject(project, members = null, options = {}) {
      if (project === null || typeof project !== 'object') throw new ProjectRoomError('BAD_REQUEST', 'project is required');
      const projectId = typeof project.project_id === 'string' ? project.project_id.trim() : '';
      if (projectId === '') throw new ProjectRoomError('BAD_REQUEST', 'project.project_id is required');
      const overwriteMeta = options !== null && typeof options === 'object' && options.overwriteMeta === true;
      const copy = (value) => JSON.parse(JSON.stringify(value));
      const isoOrNow = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : new Date(now()).toISOString());
      const actorOf = (value) => (value !== null && typeof value === 'object' && typeof value.kind === 'string' && typeof value.id === 'string' ? copy(value) : null);
      const settingsOf = (value) => {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return { merge_requires_review: false, merge_requires_tests: false };
        return copy(value);
      };
      const normalizeMembers = (rows) => {
        if (!Array.isArray(rows)) return [];
        const out = [];
        for (const row of rows) {
          if (row === null || typeof row !== 'object') continue;
          if (typeof row.kind !== 'string' || typeof row.id !== 'string' || row.id === '') continue;
          if (!PROJECT_ROLES.includes(row.role)) continue;
          out.push({
            kind: row.kind,
            id: row.id,
            name: typeof row.name === 'string' ? row.name : null,
            role: row.role,
            joined_at: isoOrNow(row.joined_at),
          });
        }
        return out;
      };
      const incomingName = typeof project.name === 'string' && project.name.trim() !== '' ? project.name.trim() : null;
      const incomingCreatedAt = isoOrNow(project.created_at);
      const incomingCreatedBy = actorOf(project.created_by);
      const existing = projects.get(projectId);
      if (existing === undefined) {
        counter += 1;
        const created = {
          project_id: projectId,
          name: incomingName ?? projectId,
          origin: project.origin !== null && project.origin !== undefined && typeof project.origin === 'object' ? copy(project.origin) : null,
          created_at: incomingCreatedAt,
          created_by: incomingCreatedBy ?? { kind: 'operator', id: 'relay' },
          settings: settingsOf(project.settings),
          members: normalizeMembers(members !== null ? members : project.members),
        };
        projects.set(projectId, created);
        return { ok: true, created: true, updated: false, project: copy(created) };
      }
      let updated = false;
      if (typeof existing.name !== 'string' || existing.name.trim() === '') {
        if (incomingName !== null) { existing.name = incomingName; updated = true; }
      }
      if ((existing.origin === null || typeof existing.origin !== 'object') && project.origin !== null && typeof project.origin === 'object') {
        existing.origin = copy(project.origin);
        updated = true;
      }
      if (typeof existing.created_at !== 'string' || Number.isNaN(Date.parse(existing.created_at))) {
        existing.created_at = incomingCreatedAt;
        updated = true;
      }
      if (existing.created_by === null || typeof existing.created_by !== 'object') {
        if (incomingCreatedBy !== null) { existing.created_by = incomingCreatedBy; updated = true; }
      }
      if (existing.settings === null || typeof existing.settings !== 'object') {
        existing.settings = settingsOf(project.settings);
        updated = true;
      } else if (project.settings !== null && typeof project.settings === 'object') {
        for (const key of Object.keys(project.settings)) {
          if (existing.settings[key] === undefined && project.settings[key] !== undefined) {
            existing.settings[key] = copy(project.settings[key]);
            updated = true;
          }
        }
      }
      if (!Array.isArray(existing.members)) { existing.members = normalizeMembers(members); updated = true; }
      if (overwriteMeta) {
        if (incomingName !== null && existing.name !== incomingName) { existing.name = incomingName; updated = true; }
        const remoteSettings = project.settings !== null && typeof project.settings === 'object' ? project.settings : {};
        const mergedSettings = settingsOf({ ...existing.settings, ...remoteSettings });
        if (JSON.stringify(mergedSettings) !== JSON.stringify(existing.settings)) { existing.settings = mergedSettings; updated = true; }
      }
      return { ok: true, created: false, updated, project: copy(existing) };
    },
    /** Replace a project's member list wholesale (cross-relay merge). Does not emit an event. */
    replaceMembers(projectId, members) {
      const project = requireProject(projectId);
      if (!Array.isArray(members)) throw new ProjectRoomError('BAD_REQUEST', 'members must be an array');
      const normalized = [];
      for (const member of members) {
        if (member === null || typeof member !== 'object') throw new ProjectRoomError('BAD_REQUEST', 'member entry is invalid');
        if (typeof member.kind !== 'string' || typeof member.id !== 'string' || member.id === '') throw new ProjectRoomError('BAD_REQUEST', 'member needs kind and id', { member });
        if (!PROJECT_ROLES.includes(member.role)) throw new ProjectRoomError('BAD_ROLE', 'unknown role', { role: member.role });
        normalized.push({
          kind: member.kind,
          id: member.id,
          name: typeof member.name === 'string' ? member.name : null,
          role: member.role,
          joined_at: typeof member.joined_at === 'string' && !Number.isNaN(Date.parse(member.joined_at)) ? member.joined_at : new Date(now()).toISOString(),
        });
      }
      project.members = normalized;
      return { ok: true, members: normalized.map((member) => ({ ...member })) };
    },
    /**
     * A6: self-contained state for persistence. Projects and the event log are plain data, so the
     * snapshot is the exact object that <stateDir>/projects can be rebuilt from.
     */
    toSnapshot() {
      return {
        v: 1,
        counter,
        seq,
        last_event_seq: seq,
        projects: [...projects.values()].map((project) => JSON.parse(JSON.stringify(project))),
        events: events.map((event) => JSON.parse(JSON.stringify(event))),
      };
    },
    /** Restore a snapshot produced by toSnapshot; refuses anything not shaped like one. */
    restore(snapshot) {
      if (snapshot === null || typeof snapshot !== 'object' || snapshot.v !== 1 || !Array.isArray(snapshot.projects) || !Array.isArray(snapshot.events)) {
        throw new ProjectRoomError('BAD_SNAPSHOT', 'project room snapshot is not shaped like v1');
      }
      projects.clear();
      for (const project of snapshot.projects) {
        if (typeof project?.project_id !== 'string' || !Array.isArray(project.members)) throw new ProjectRoomError('BAD_SNAPSHOT', 'project entry is invalid');
        projects.set(project.project_id, project);
      }
      events.length = 0;
      for (const event of snapshot.events) {
        if (event === null || typeof event !== 'object' || !Number.isInteger(event.seq) || typeof event.project_id !== 'string') throw new ProjectRoomError('BAD_SNAPSHOT', 'event entry is invalid');
        events.push(event);
      }
      seq = Math.max(Number.isInteger(snapshot.seq) ? snapshot.seq : 0, Number.isInteger(snapshot.last_event_seq) ? snapshot.last_event_seq : 0);
      counter = Number.isInteger(snapshot.counter) ? snapshot.counter : snapshot.projects.length;
      return { ok: true, projects: projects.size, events: events.length, last_event_seq: seq };
    },
    size() { return { projects: projects.size, events: events.length, last_seq: seq }; },
  };
}
