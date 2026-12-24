/**
 * TeamAgent scheduled tasks: periodic agent runs driven by a self-contained five-field cron
 * parser, plus a shared versioned market of parameterised task templates.
 */

import { TEAM_AGENT_CODE, fail, isPlainObject, isValidId, newId } from './shared.mjs';

const FIELD_RANGES = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dom', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dow', min: 0, max: 7 },
];
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseField(text, { name, min, max }) {
  if (typeof text !== 'string' || text.trim() === '') return fail(TEAM_AGENT_CODE.CRON_INVALID, `empty ${name} field`);
  const values = new Set();
  for (const part of text.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) <= 0) return fail(TEAM_AGENT_CODE.CRON_INVALID, `bad step in ${name}: ${part}`);
      step = Number(stepPart);
    }
    let lo;
    let hi;
    if (rangePart === '*') {
      lo = min;
      hi = max;
    } else if (/^\d+-\d+$/.test(rangePart)) {
      [lo, hi] = rangePart.split('-').map(Number);
    } else if (/^\d+$/.test(rangePart)) {
      lo = Number(rangePart);
      hi = stepPart === undefined ? lo : max;
    } else {
      return fail(TEAM_AGENT_CODE.CRON_INVALID, `bad ${name} token: ${part}`);
    }
    if (lo < min || hi > max || lo > hi) return fail(TEAM_AGENT_CODE.CRON_INVALID, `${name} out of range: ${part}`);
    for (let value = lo; value <= hi; value += step) {
      values.add(name === 'dow' && value === 7 ? 0 : value);
    }
  }
  if (values.size === 0) return fail(TEAM_AGENT_CODE.CRON_INVALID, `${name} matches nothing`);
  return { ok: true, values };
}

export function parseCron(expression) {
  if (typeof expression !== 'string') return fail(TEAM_AGENT_CODE.CRON_INVALID, 'cron expression must be a string');
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return fail(TEAM_AGENT_CODE.CRON_INVALID, 'cron must have exactly 5 fields (minute hour dom month dow)');
  const parsed = {};
  for (let index = 0; index < 5; index += 1) {
    const result = parseField(fields[index], FIELD_RANGES[index]);
    if (!result.ok) return result;
    parsed[FIELD_RANGES[index].name] = result.values;
  }
  return {
    ok: true,
    expression: expression.trim(),
    fields: parsed,
    domRestricted: fields[2] !== '*',
    dowRestricted: fields[4] !== '*',
  };
}

export function cronMatches(parsed, date) {
  if (!parsed?.ok) return false;
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return false;
  const f = parsed.fields;
  if (!f.minute.has(d.getMinutes())) return false;
  if (!f.hour.has(d.getHours())) return false;
  if (!f.month.has(d.getMonth() + 1)) return false;
  const domOk = f.dom.has(d.getDate());
  const dowOk = f.dow.has(d.getDay());
  if (parsed.domRestricted && parsed.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

/** Next matching minute strictly after `from`, or null if none within a year. */
export function nextFireTime(expression, from = new Date()) {
  const parsed = typeof expression === 'string' ? parseCron(expression) : expression;
  if (!parsed.ok) return null;
  const cursor = from instanceof Date ? new Date(from.getTime()) : new Date(from);
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  for (let i = 0; i < 527_040; i += 1) {
    if (cronMatches(parsed, cursor)) return new Date(cursor.getTime());
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}

function validateTemplateInput(input) {
  if (!isPlainObject(input)) return fail(TEAM_AGENT_CODE.TEMPLATE_INVALID, 'template must be an object');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '') return fail(TEAM_AGENT_CODE.TEMPLATE_INVALID, 'name is required');
  const sopId = typeof input.sopId === 'string' ? input.sopId.trim() : '';
  if (!/^[a-z][a-z0-9-]{1,47}$/.test(sopId)) return fail(TEAM_AGENT_CODE.TEMPLATE_INVALID, 'sopId is required');
  const promptTemplate = typeof input.promptTemplate === 'string' ? input.promptTemplate.trim() : '';
  if (promptTemplate === '') return fail(TEAM_AGENT_CODE.TEMPLATE_INVALID, 'promptTemplate is required');
  const params = [];
  const declared = new Set();
  for (const raw of Array.isArray(input.params) ? input.params : []) {
    const paramName = typeof raw === 'string' ? raw : raw?.name;
    if (!PARAM_NAME.test(String(paramName ?? ''))) return fail(TEAM_AGENT_CODE.TEMPLATE_INVALID, `bad param name ${paramName}`);
    if (declared.has(paramName)) return fail(TEAM_AGENT_CODE.TEMPLATE_INVALID, `duplicate param ${paramName}`);
    declared.add(paramName);
    const meta = typeof raw === 'string' ? {} : raw;
    params.push({
      name: paramName,
      required: meta.required !== false && meta.default === undefined,
      default: meta.default === undefined ? null : String(meta.default),
      description: typeof meta.description === 'string' ? meta.description : '',
    });
  }
  const used = new Set();
  let match;
  PLACEHOLDER.lastIndex = 0;
  while ((match = PLACEHOLDER.exec(promptTemplate)) !== null) {
    used.add(match[1]);
    if (!declared.has(match[1])) return fail(TEAM_AGENT_CODE.TEMPLATE_INVALID, `placeholder {{${match[1]}}} is not declared in params`);
  }
  if (input.cron !== undefined) {
    const cron = parseCron(input.cron);
    if (!cron.ok) return cron;
  }
  return {
    ok: true,
    template: {
      name,
      description: typeof input.description === 'string' ? input.description : '',
      sopId,
      promptTemplate,
      params,
      cron: typeof input.cron === 'string' ? input.cron.trim() : null,
      tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
    },
  };
}

export function renderTemplate(template, params = {}) {
  if (!isPlainObject(params)) return fail(TEAM_AGENT_CODE.TEMPLATE_INVALID, 'params must be an object');
  const values = {};
  for (const param of template.params ?? []) {
    const provided = params[param.name] !== undefined && params[param.name] !== null && String(params[param.name]).trim() !== '';
    if (!provided) {
      if (param.required) return fail(TEAM_AGENT_CODE.TEMPLATE_INVALID, `missing required param ${param.name}`);
      if (param.default !== null) values[param.name] = param.default;
      continue;
    }
    values[param.name] = String(params[param.name]);
  }
  const prompt = String(template.promptTemplate).replace(PLACEHOLDER, (_, key) => values[key] ?? `{{${key}}}`);
  return { ok: true, prompt, params: values };
}

function slugify(name) {
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return /^[a-z][a-z0-9-]{1,47}$/.test(slug) ? slug.slice(0, 48) : `tpl-${newId('x').slice(2, 10)}`;
}

export function createScheduleService({ store, engine, now = () => new Date().toISOString(), repoPath = '', maxInFlight = 3, maxQueued = 3 } = {}) {
  if (!store) throw new TypeError('store is required');
  if (!engine) throw new TypeError('engine is required');
  const ACTIVE_RUN_STATUS = new Set(['running', 'waiting_gate', 'waiting_child', 'paused']);
  const stamp = () => (typeof now === 'function' ? now() : new Date().toISOString());
  const nowDate = () => {
    const value = now();
    return value instanceof Date ? value : new Date(value);
  };

  function normalizeMaxQueued(value, fallback) {
    if (value === undefined) return fallback;
    const num = Number(value);
    if (!Number.isInteger(num) || num < 1 || num > 20) return null;
    return num;
  }

  // ------------------------------------------------------------ templates market

  function templateVersions(id) {
    const listed = store.list(`templates/${id}`);
    if (!listed.ok) return [];
    return listed.entries
      .map((entry) => /^(\d+)\.json$/.exec(entry))
      .filter(Boolean)
      .map((match) => Number(match[1]))
      .sort((a, b) => a - b);
  }

  function getTemplate(id, version) {
    if (!isValidId(id)) return fail(TEAM_AGENT_CODE.TEMPLATE_INVALID, String(id));
    const versions = templateVersions(id);
    if (versions.length === 0) return fail(TEAM_AGENT_CODE.NOT_FOUND, `template ${id}`);
    const wanted = version === undefined ? versions[versions.length - 1] : Number(version);
    if (!versions.includes(wanted)) return fail(TEAM_AGENT_CODE.NOT_FOUND, `template ${id}@${version}`);
    const loaded = store.read(`templates/${id}/${wanted}.json`);
    if (!loaded.ok) return loaded;
    return { ok: true, template: loaded.value };
  }

  function saveTemplate(input, { actor = 'human', publish = true } = {}) {
    const validated = validateTemplateInput(input);
    if (!validated.ok) return validated;
    const id = typeof input.id === 'string' && isValidId(input.id) ? input.id : slugify(input.name);
    const versions = templateVersions(id);
    const version = (versions[versions.length - 1] ?? 0) + 1;
    const template = {
      ...validated.template,
      id,
      version,
      status: publish ? 'published' : 'draft',
      createdBy: actor,
      createdAt: stamp(),
      updatedAt: stamp(),
    };
    if (versions.length > 0) {
      const previous = store.read(`templates/${id}/${versions[versions.length - 1]}.json`);
      if (previous.ok && previous.value?.createdAt) template.createdAt = previous.value.createdAt;
    }
    const written = store.write(`templates/${id}/${version}.json`, template);
    if (!written.ok) return written;
    store.write(`templates/${id}/latest.json`, { version });
    const index = store.read('templates/index.json');
    const ids = new Set(index.ok && Array.isArray(index.value?.ids) ? index.value.ids : []);
    ids.add(id);
    store.write('templates/index.json', { ids: [...ids].sort() });
    return { ok: true, template };
  }

  function listTemplates() {
    const index = store.read('templates/index.json');
    const ids = index.ok && Array.isArray(index.value?.ids) ? index.value.ids : [];
    const templates = [];
    for (const id of ids) {
      const latest = getTemplate(id);
      if (!latest.ok) continue;
      const template = latest.template;
      templates.push({
        id: template.id,
        name: template.name,
        description: template.description,
        sopId: template.sopId,
        version: template.version,
        versions: templateVersions(id).length,
        params: template.params,
        cron: template.cron,
        tags: template.tags,
      });
    }
    templates.sort((a, b) => a.id.localeCompare(b.id));
    return { ok: true, templates };
  }

  // ------------------------------------------------------------ schedules

  function saveJob(job) {
    job.updatedAt = stamp();
    store.write(`schedules/${job.id}.json`, job);
    const index = store.read('schedules/index.json');
    const ids = new Set(index.ok && Array.isArray(index.value?.ids) ? index.value.ids : []);
    ids.add(job.id);
    store.write('schedules/index.json', { ids: [...ids].sort() });
    return { ok: true, job };
  }

  function createJob(input = {}) {
    if (!isPlainObject(input)) return fail(TEAM_AGENT_CODE.SCHEDULE_INVALID, 'job must be an object');
    const name = typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : 'Scheduled task';
    const cron = parseCron(input.cron);
    if (!cron.ok) return cron;
    let sopId = typeof input.sopId === 'string' ? input.sopId.trim() : '';
    let templateId = null;
    let templateVersion = null;
    let prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (input.templateId) {
      const loaded = input.templateVersion !== undefined ? getTemplate(input.templateId, input.templateVersion) : getTemplate(input.templateId);
      if (!loaded.ok) return fail(TEAM_AGENT_CODE.SCHEDULE_INVALID, `template ${input.templateId} not found`);
      const rendered = renderTemplate(loaded.template, input.params ?? {});
      if (!rendered.ok) return rendered;
      templateId = loaded.template.id;
      templateVersion = loaded.template.version;
      sopId = sopId || loaded.template.sopId;
      prompt = rendered.prompt;
    }
    if (!/^[a-z][a-z0-9-]{1,47}$/.test(sopId)) return fail(TEAM_AGENT_CODE.SCHEDULE_INVALID, 'sopId is required');
    if (prompt === '') return fail(TEAM_AGENT_CODE.SCHEDULE_INVALID, 'prompt or templateId is required');
    const jobMaxQueued = normalizeMaxQueued(input.maxQueued, maxQueued);
    if (jobMaxQueued === null) return fail(TEAM_AGENT_CODE.SCHEDULE_INVALID, 'maxQueued must be an integer 1..20');
    const next = nextFireTime(cron, nowDate());
    const job = {
      id: typeof input.id === 'string' && isValidId(input.id) ? input.id : newId('sched'),
      name,
      cron: cron.expression,
      sopId,
      prompt,
      templateId,
      templateVersion,
      params: isPlainObject(input.params) ? input.params : {},
      repoPath: typeof input.repoPath === 'string' ? input.repoPath : repoPath,
      enabled: input.enabled !== false,
      maxQueued: jobMaxQueued,
      runIds: [],
      lastRunAt: null,
      lastError: null,
      lastSkippedAt: null,
      lastSkipReason: null,
      nextRunAt: next ? next.toISOString() : null,
      createdAt: stamp(),
      updatedAt: stamp(),
    };
    return saveJob(job);
  }

  function getJob(id) {
    if (!isValidId(id)) return fail(TEAM_AGENT_CODE.SCHEDULE_INVALID, String(id));
    const loaded = store.read(`schedules/${id}.json`);
    if (!loaded.ok) return fail(TEAM_AGENT_CODE.NOT_FOUND, `schedule ${id}`);
    return { ok: true, job: loaded.value };
  }

  function listJobs() {
    const index = store.read('schedules/index.json');
    const ids = index.ok && Array.isArray(index.value?.ids) ? index.value.ids : [];
    const jobs = [];
    for (const id of ids) {
      const loaded = getJob(id);
      if (loaded.ok) jobs.push(loaded.job);
    }
    return { ok: true, jobs };
  }

  function updateJob(id, patch = {}) {
    const loaded = getJob(id);
    if (!loaded.ok) return loaded;
    const job = loaded.job;
    if (patch.name !== undefined) job.name = String(patch.name);
    if (patch.cron !== undefined) {
      const cron = parseCron(patch.cron);
      if (!cron.ok) return cron;
      job.cron = cron.expression;
      const next = nextFireTime(cron, nowDate());
      job.nextRunAt = next ? next.toISOString() : null;
    }
    if (patch.enabled !== undefined) job.enabled = Boolean(patch.enabled);
    if (patch.prompt !== undefined) job.prompt = String(patch.prompt);
    if (patch.repoPath !== undefined) job.repoPath = String(patch.repoPath);
    if (patch.maxQueued !== undefined) {
      const jobMaxQueued = normalizeMaxQueued(patch.maxQueued, null);
      if (jobMaxQueued === null) return fail(TEAM_AGENT_CODE.SCHEDULE_INVALID, 'maxQueued must be an integer 1..20');
      job.maxQueued = jobMaxQueued;
    }
    return saveJob(job);
  }

  function deleteJob(id) {
    const loaded = getJob(id);
    if (!loaded.ok) return loaded;
    store.write(`schedules/${id}.json`, { ...loaded.job, deletedAt: stamp(), enabled: false });
    return { ok: true, id };
  }

  /**
   * Fire every enabled job whose nextRunAt is due. Before doing anything each job is checked
   * against the in-flight queue: if the same job (or the same SOP + prompt) already has an active
   * run it is a duplicate, and if the queue watermark is reached the job backs off silently —
   * nextRunAt still advances so it never refires for the same minute.
   */
  async function tick(at) {
    const current = at instanceof Date ? at : at ? new Date(at) : nowDate();
    const currentIso = current.toISOString();
    const listed = listJobs();
    const fired = [];
    const skipped = [];
    const errors = [];
    let activeRuns = [];
    let pendingGates = [];
    try {
      const runsListed = await engine.listRuns({});
      activeRuns = runsListed.ok ? runsListed.runs.filter((entry) => ACTIVE_RUN_STATUS.has(entry.status)) : [];
      const gatesListed = await engine.listGates({ status: 'pending' });
      pendingGates = gatesListed.ok ? gatesListed.gates : [];
    } catch {
      activeRuns = [];
      pendingGates = [];
    }
    const recordSkip = (job, reason, detail = {}) => {
      job.lastSkippedAt = currentIso;
      job.lastSkipReason = reason;
      const next = nextFireTime(job.cron, current);
      job.nextRunAt = next ? next.toISOString() : null;
      saveJob(job);
      skipped.push({ jobId: job.id, reason, ...detail });
    };
    for (const job of listed.jobs) {
      if (!job.enabled) continue;
      if (job.deletedAt) continue;
      if (!job.nextRunAt || job.nextRunAt > currentIso) continue;
      try {
        let prompt = job.prompt;
        if (job.templateId) {
          const template = getTemplate(job.templateId, job.templateVersion ?? undefined);
          if (!template.ok) throw new Error(`template ${job.templateId} missing`);
          const rendered = renderTemplate(template.template, job.params ?? {});
          if (!rendered.ok) throw new Error(rendered.detail ?? 'template render failed');
          prompt = rendered.prompt;
        }
        // 1. Dedupe: the same schedule already in flight, or an active run of the same SOP + prompt.
        const duplicate = activeRuns.find(
          (run) => run.scheduleId === job.id || (run.sopId === job.sopId && run.promptPreview === prompt.slice(0, 200)),
        );
        if (duplicate) {
          recordSkip(job, 'duplicate_in_flight', { activeRunId: duplicate.id });
          continue;
        }
        // 2. Queue watermark: active runs or pending human gates are already at the ceiling.
        const jobWatermark = Number.isInteger(job.maxQueued) ? job.maxQueued : maxQueued;
        if (activeRuns.length >= maxInFlight || activeRuns.length >= jobWatermark || pendingGates.length >= jobWatermark) {
          recordSkip(job, 'queue_watermark', {
            activeRuns: activeRuns.length,
            pendingGates: pendingGates.length,
            maxQueued: jobWatermark,
          });
          continue;
        }
        const created = await engine.createRun({
          sopId: job.sopId,
          prompt,
          title: `${job.name} @ ${currentIso}`,
          repoPath: job.repoPath,
          scheduleId: job.id,
          actor: 'agent:scheduler',
        });
        if (!created.ok) throw new Error(`${created.code}: ${created.detail ?? ''}`);
        const advanced = await engine.advance(created.run.id);
        job.runIds = [...(job.runIds ?? []), created.run.id];
        job.lastRunAt = currentIso;
        job.lastError = null;
        const next = nextFireTime(job.cron, current);
        job.nextRunAt = next ? next.toISOString() : null;
        saveJob(job);
        const status = advanced.ok ? advanced.run.status : created.run.status;
        fired.push({ jobId: job.id, runId: created.run.id, status });
        if (ACTIVE_RUN_STATUS.has(status)) {
          activeRuns.push({
            id: created.run.id,
            status,
            scheduleId: job.id,
            sopId: job.sopId,
            promptPreview: prompt.slice(0, 200),
          });
        }
      } catch (error) {
        job.lastError = error instanceof Error ? error.message : String(error);
        job.lastRunAt = currentIso;
        const next = nextFireTime(job.cron, current);
        job.nextRunAt = next ? next.toISOString() : null;
        saveJob(job);
        errors.push({ jobId: job.id, detail: job.lastError });
      }
    }
    return { ok: errors.length === 0, fired, skipped, errors, at: currentIso };
  }

  return {
    saveTemplate,
    getTemplate,
    listTemplates,
    renderTemplate,
    createJob,
    getJob,
    listJobs,
    updateJob,
    deleteJob,
    tick,
    parseCron,
    nextFireTime,
  };
}