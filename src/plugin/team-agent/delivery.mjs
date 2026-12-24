/**
 * TeamAgent delivery: requirements tracked end-to-end (requirement → SOP run → PR/MR → merge),
 * plus tracker adapters for GitHub / GitLab / Gitee / Gongfeng.
 *
 * Network access is injected (`httpJson`) so the service runs offline in tests and calls are
 * auditable; without a transport every tracker call fails closed with TRACKER_FAILED.
 */

import { TEAM_AGENT_CODE, clampText, fail, isPlainObject, newId } from './shared.mjs';

const PROVIDER_PATTERNS = [
  { provider: 'github', pattern: /github\.com[:/](?<owner>[^/]+)\/(?<repo>[^/#?]+?)(?:\.git)?(?:[/#?].*)?$/i },
  { provider: 'gitlab', pattern: /gitlab\.com[:/](?<owner>.+?)\/(?<repo>[^/#?]+?)(?:\.git)?(?:[/#?].*)?$/i },
  { provider: 'gitee', pattern: /gitee\.com[:/](?<owner>[^/]+)\/(?<repo>[^/#?]+?)(?:\.git)?(?:[/#?].*)?$/i },
  { provider: 'gongfeng', pattern: /(?<host>git\.(?:woa\.com|code\.oa\.com|tencent\.com))[:/](?<owner>.+?)\/(?<repo>[^/#?]+?)(?:\.git)?(?:[/#?].*)?$/i },
];

export const PROTECTED_BRANCHES = Object.freeze(['main', 'master']);

export function parseRemote(url) {
  if (typeof url !== 'string' || url.trim() === '') return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'remote url is required');
  const value = url.trim();
  for (const { provider, pattern } of PROVIDER_PATTERNS) {
    const match = pattern.exec(value);
    if (!match) continue;
    const groups = match.groups ?? {};
    const owner = String(groups.owner ?? '').replace(/^\/+|\/+$/g, '');
    const repo = String(groups.repo ?? '').replace(/\.git$/i, '');
    if (owner === '' || repo === '') continue;
    const host = groups.host ?? (provider === 'github' ? 'github.com' : provider === 'gitlab' ? 'gitlab.com' : 'gitee.com');
    return { ok: true, remote: { provider, host, owner, repo, url: value, slug: `${owner}/${repo}` } };
  }
  return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, `unsupported remote: ${value}`);
}

function apiBaseFor(remote) {
  if (remote.provider === 'github') return 'https://api.github.com';
  if (remote.provider === 'gitlab') return 'https://gitlab.com/api/v4';
  if (remote.provider === 'gitee') return 'https://gitee.com/api/v5';
  return `https://${remote.host}/api/v3`;
}

/** Normalise a provider PR/MR payload into { number, state, merged, url, title }. */
function normalizePr(provider, payload) {
  if (!payload) return null;
  if (provider === 'github') {
    const state = payload.merged_at || payload.merged ? 'merged' : String(payload.state ?? 'open');
    return { number: payload.number ?? payload.id ?? null, state, merged: state === 'merged', url: payload.html_url ?? payload.url ?? '', title: payload.title ?? '' };
  }
  const state = payload.merged_at || payload.state === 'merged' ? 'merged' : String(payload.state ?? 'opened').replace('opened', 'open').replace('closed', 'closed');
  return { number: payload.iid ?? payload.number ?? payload.id ?? null, state, merged: state === 'merged', url: payload.web_url ?? payload.html_url ?? '', title: payload.title ?? '' };
}

export function createTrackerAdapter({ remote, httpJson, token } = {}) {
  const parsed = typeof remote === 'string' ? parseRemote(remote) : remote?.provider ? { ok: true, remote } : fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'remote is required');
  if (!parsed.ok) return { ok: false, ...parsed };
  const info = parsed.remote;
  const base = apiBaseFor(info);
  const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};
  const projectPath = encodeURIComponent(info.slug);

  function call(method, path, body) {
    if (typeof httpJson !== 'function') return Promise.resolve(fail(TEAM_AGENT_CODE.TRACKER_FAILED, 'tracker transport (httpJson) is not configured'));
    const url = path.startsWith('http') ? path : `${base}${path}`;
    return Promise.resolve(httpJson({ method, url, headers: { Accept: 'application/json', ...authHeaders }, body }))
      .then((response) => {
        if (!response || response.ok === false || (response.status && response.status >= 400)) {
          return fail(TEAM_AGENT_CODE.TRACKER_FAILED, `tracker ${method} ${url} failed: ${response?.status ?? response?.error ?? 'unknown'}`);
        }
        return { ok: true, json: response.json ?? response.body ?? response };
      })
      .catch((error) => fail(TEAM_AGENT_CODE.TRACKER_FAILED, error instanceof Error ? error.message : String(error)));
  }

  async function getPr({ head, base: target = 'main' } = {}) {
    if (!head) return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'head branch is required');
    let path;
    if (info.provider === 'github') {
      path = `/repos/${info.owner}/${info.repo}/pulls?state=all&head=${encodeURIComponent(`${info.owner}:${head}`)}&base=${encodeURIComponent(target)}`;
    } else if (info.provider === 'gitee') {
      path = `/repos/${info.owner}/${info.repo}/pulls?state=all&head=${encodeURIComponent(`${info.owner}:${head}`)}&base=${encodeURIComponent(target)}`;
    } else {
      path = `/projects/${projectPath}/merge_requests?state=all&source_branch=${encodeURIComponent(head)}&target_branch=${encodeURIComponent(target)}`;
    }
    const response = await call('GET', path);
    if (!response.ok) return response;
    const list = Array.isArray(response.json) ? response.json : [];
    const normalized = normalizePr(info.provider, list[0]);
    if (!normalized) return { ok: true, exists: false, pr: null };
    return { ok: true, exists: true, pr: normalized };
  }

  async function createPr({ head, base: target = 'main', title, body = '' } = {}) {
    if (!head || !title) return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'head and title are required');
    let path;
    let payload;
    if (info.provider === 'github') {
      path = `/repos/${info.owner}/${info.repo}/pulls`;
      payload = { head, base: target, title, body };
    } else if (info.provider === 'gitee') {
      path = `/repos/${info.owner}/${info.repo}/pulls`;
      payload = { head, base: target, title, body, access_token: token ?? undefined };
    } else {
      path = `/projects/${projectPath}/merge_requests`;
      payload = { source_branch: head, target_branch: target, title, description: body };
    }
    const response = await call('POST', path, payload);
    if (!response.ok) return response;
    return { ok: true, pr: normalizePr(info.provider, response.json), provider: info.provider };
  }

  async function mergePr({ number } = {}) {
    if (number === null || number === undefined) return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'PR number is required');
    let path;
    let payload;
    if (info.provider === 'github') {
      path = `/repos/${info.owner}/${info.repo}/pulls/${number}/merge`;
      payload = { merge_method: 'merge' };
    } else {
      path = `/projects/${projectPath}/merge_requests/${number}/merge`;
      payload = {};
    }
    const response = await call('PUT', path, payload);
    if (!response.ok) return response;
    return { ok: true, number, merged: true, provider: info.provider };
  }

  async function comment({ issue, body } = {}) {
    if (!issue || !body) return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'issue and body are required');
    const path =
      info.provider === 'github'
        ? `/repos/${info.owner}/${info.repo}/issues/${issue}/comments`
        : `/projects/${projectPath}/merge_requests/${issue}/notes`;
    const payload = info.provider === 'github' ? { body } : { body };
    const response = await call('POST', path, payload);
    if (!response.ok) return response;
    return { ok: true, provider: info.provider, issue };
  }

  return { ok: true, remote: info, provider: info.provider, getPr, createPr, mergePr, comment };
}

const REQUIREMENT_STATUSES = new Set(['open', 'in_progress', 'delivered', 'closed']);

export function createDeliveryService({ store, engine, now = () => new Date().toISOString(), httpJson, token, trackerFactory, defaultRepoPath = '' } = {}) {
  if (!store) throw new TypeError('store is required');
  if (!engine) throw new TypeError('engine is required');
  const stamp = () => (typeof now === 'function' ? now() : new Date().toISOString());

  function saveRequirement(requirement) {
    requirement.updatedAt = stamp();
    store.write(`requirements/${requirement.id}.json`, requirement);
    const index = store.read('requirements/index.json');
    const ids = new Set(index.ok && Array.isArray(index.value?.ids) ? index.value.ids : []);
    ids.add(requirement.id);
    store.write('requirements/index.json', { ids: [...ids].sort() });
    return { ok: true, requirement };
  }

  function getRequirement(id) {
    if (typeof id !== 'string' || id === '') return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, String(id));
    const loaded = store.read(`requirements/${id}.json`);
    if (!loaded.ok) return fail(TEAM_AGENT_CODE.NOT_FOUND, `requirement ${id}`);
    return { ok: true, requirement: loaded.value };
  }

  function listRequirements() {
    const index = store.read('requirements/index.json');
    const ids = index.ok && Array.isArray(index.value?.ids) ? index.value.ids : [];
    const requirements = [];
    for (const id of ids) {
      const loaded = getRequirement(id);
      if (loaded.ok) requirements.push(loaded.requirement);
    }
    requirements.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { ok: true, requirements };
  }

  function createRequirement(input = {}) {
    if (!isPlainObject(input)) return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'requirement must be an object');
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (title === '') return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'title is required');
    let remote = null;
    let parsedRemote = null;
    if (input.remote) {
      parsedRemote = parseRemote(input.remote.url ?? input.remote);
      if (!parsedRemote.ok) return parsedRemote;
      remote = parsedRemote.remote;
    }
    const requirement = {
      id: newId('req'),
      title,
      description: typeof input.description === 'string' ? input.description : '',
      source: input.source === 'tracker' ? 'tracker' : 'manual',
      externalId: input.externalId ? String(input.externalId) : null,
      sopId: typeof input.sopId === 'string' && input.sopId.trim() !== '' ? input.sopId.trim() : null,
      repoPath: typeof input.repoPath === 'string' && input.repoPath !== '' ? input.repoPath : defaultRepoPath,
      remote,
      status: 'open',
      runIds: [],
      deliveries: [],
      createdAt: stamp(),
      updatedAt: stamp(),
    };
    saveRequirement(requirement);
    return { ok: true, requirement };
  }

  function updateRequirement(id, patch = {}) {
    const loaded = getRequirement(id);
    if (!loaded.ok) return loaded;
    const requirement = loaded.requirement;
    if (patch.title !== undefined) requirement.title = String(patch.title);
    if (patch.description !== undefined) requirement.description = String(patch.description);
    if (patch.sopId !== undefined) requirement.sopId = patch.sopId ? String(patch.sopId) : null;
    if (patch.status !== undefined) {
      if (!REQUIREMENT_STATUSES.has(patch.status)) return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, `unknown status ${patch.status}`);
      requirement.status = patch.status;
    }
    if (patch.remote !== undefined) {
      const parsed = parseRemote(patch.remote);
      if (!parsed.ok) return parsed;
      requirement.remote = parsed.remote;
    }
    saveRequirement(requirement);
    return { ok: true, requirement };
  }

  async function startRequirement(id, { sopId, prompt, branch } = {}) {
    const loaded = getRequirement(id);
    if (!loaded.ok) return loaded;
    const requirement = loaded.requirement;
    const chosenSop = sopId ?? requirement.sopId;
    if (!chosenSop) return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'requirement has no sopId');
    const created = await engine.createRun({
      sopId: chosenSop,
      prompt: prompt ?? `${requirement.title}\n\n${requirement.description}`.trim(),
      requirementId: requirement.id,
      title: requirement.title,
      repoPath: requirement.repoPath,
      branch,
    });
    if (!created.ok) return created;
    requirement.runIds = [...requirement.runIds, created.run.id];
    requirement.status = 'in_progress';
    saveRequirement(requirement);
    const advanced = await engine.advance(created.run.id);
    return { ok: true, requirement, run: advanced.ok ? advanced.run : created.run, gate: advanced.gate ?? null, waitingGate: Boolean(advanced.waitingGate) };
  }

  function adapterFor(requirement) {
    if (!requirement.remote) return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'requirement has no remote');
    if (typeof trackerFactory === 'function') {
      const made = trackerFactory({ remote: requirement.remote });
      if (made?.ok === false) return made;
      return made;
    }
    return createTrackerAdapter({ remote: requirement.remote, httpJson, token });
  }

  function recordDelivery(requirement, delivery) {
    const existingIndex = requirement.deliveries.findIndex(
      (item) => item.head === delivery.head && item.base === delivery.base,
    );
    if (existingIndex >= 0) {
      requirement.deliveries[existingIndex] = { ...requirement.deliveries[existingIndex], ...delivery, updatedAt: stamp() };
    } else {
      requirement.deliveries.push({ id: newId('pr'), createdAt: stamp(), ...delivery });
    }
    if (delivery.merged) requirement.status = 'delivered';
    saveRequirement(requirement);
    return requirement.deliveries[existingIndex >= 0 ? existingIndex : requirement.deliveries.length - 1];
  }

  async function trackPull({ requirementId, runId = null, head, base = 'main', title, body = '' } = {}) {
    const loaded = getRequirement(requirementId);
    if (!loaded.ok) return loaded;
    const requirement = loaded.requirement;
    const adapter = adapterFor(requirement);
    if (adapter.ok === false) return adapter;
    if (!head) return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'head branch is required');
    let status = await adapter.getPr({ head, base });
    if (!status.ok) return status;
    if (!status.exists && title) {
      const created = await adapter.createPr({ head, base, title, body });
      if (!created.ok) return created;
      status = { ok: true, exists: true, pr: created.pr };
    }
    if (!status.exists) {
      const delivery = recordDelivery(requirement, { runId, head, base, state: 'missing', merged: false, url: null, title: title ?? '' });
      return { ok: true, requirement, delivery, exists: false };
    }
    const delivery = recordDelivery(requirement, {
      runId,
      head,
      base,
      number: status.pr.number,
      state: status.pr.state,
      merged: Boolean(status.pr.merged),
      url: status.pr.url,
      title: status.pr.title || title || '',
    });
    return { ok: true, requirement, delivery, exists: true, pr: status.pr };
  }

  async function refreshDelivery(requirementId, deliveryId) {
    const loaded = getRequirement(requirementId);
    if (!loaded.ok) return loaded;
    const requirement = loaded.requirement;
    const delivery = requirement.deliveries.find((item) => item.id === deliveryId);
    if (!delivery) return fail(TEAM_AGENT_CODE.NOT_FOUND, `delivery ${deliveryId}`);
    const adapter = adapterFor(requirement);
    if (adapter.ok === false) return adapter;
    const status = await adapter.getPr({ head: delivery.head, base: delivery.base });
    if (!status.ok) return status;
    if (!status.exists) {
      delivery.state = 'missing';
      delivery.checkedAt = stamp();
      saveRequirement(requirement);
      return { ok: true, requirement, delivery };
    }
    delivery.state = status.pr.state;
    delivery.merged = Boolean(status.pr.merged);
    delivery.url = status.pr.url || delivery.url;
    delivery.checkedAt = stamp();
    if (delivery.merged) requirement.status = 'delivered';
    saveRequirement(requirement);
    return { ok: true, requirement, delivery, pr: status.pr };
  }

  async function mergeBranch({ requirementId, head, base = 'main', title, body = '', actor = null, autonomous = false } = {}) {
    const loaded = getRequirement(requirementId);
    if (!loaded.ok) return loaded;
    const requirement = loaded.requirement;
    // Irreversible red line: an autonomous/agent actor may open a PR/MR but never merge into a
    // protected branch; that final merge is reserved for a human decision.
    const agentActor = typeof actor === 'string' && /^(agent|bot|system)[:_-]/i.test(actor);
    if (PROTECTED_BRANCHES.includes(String(base).toLowerCase()) && (agentActor || autonomous === true)) {
      return fail(TEAM_AGENT_CODE.PROTECTED_BRANCH, `actor ${actor ?? 'autonomous'} cannot merge into protected branch ${base}; a human must approve`);
    }
    const adapter = adapterFor(requirement);
    if (adapter.ok === false) return adapter;
    if (!head) return fail(TEAM_AGENT_CODE.DELIVERY_INVALID, 'head branch is required');
    let status = await adapter.getPr({ head, base });
    if (!status.ok) return status;
    if (!status.exists) {
      const created = await adapter.createPr({ head, base, title: title ?? requirement.title, body: body || requirement.description });
      if (!created.ok) return created;
      status = { ok: true, exists: true, pr: created.pr };
    }
    if (status.pr?.merged) {
      const delivery = recordDelivery(requirement, { head, base, number: status.pr.number, state: 'merged', merged: true, url: status.pr.url, title: status.pr.title });
      return { ok: true, requirement, delivery, merged: true, alreadyMerged: true };
    }
    const merged = await adapter.mergePr({ number: status.pr.number });
    if (!merged.ok) return merged;
    const delivery = recordDelivery(requirement, {
      head,
      base,
      number: status.pr.number,
      state: 'merged',
      merged: true,
      url: status.pr.url,
      title: status.pr.title || title || '',
      mergedAt: stamp(),
    });
    return { ok: true, requirement, delivery, merged: true };
  }

  return {
    createRequirement,
    updateRequirement,
    getRequirement,
    listRequirements,
    startRequirement,
    trackPull,
    refreshDelivery,
    mergeBranch,
    parseRemote,
  };
}

export { clampText };