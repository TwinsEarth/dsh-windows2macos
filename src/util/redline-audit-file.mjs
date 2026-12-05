/**
 * W2 包 2：可落盘的审计哈希链（JSONL + fsync + 链校验 + 90 天轮转）。
 *
 * 记录形状与 `src/util/redline-core.mjs` 的内存版 `createAudit` 对齐，并按规格
 * `docs/design/collab-w2-redline.md` §3.6 / §4 补齐 actor 与路由元数据字段。
 *
 * 边界：
 * - 本模块只提供库函数，不挂任何路由，不 import `src/relay/*` / `src/plugin/*`。
 * - 红线二：审计记录只允许元数据；白名单外字段一律拒绝；任何字段不得承载用户正文。
 * - 并发：同进程内追加是同步文件临界区（open → write → fsync → close），事件循环
 *   不会在中途切换，天然串行；本模块不做跨进程文件锁，多进程并发追加不在保证范围。
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';

export const AUDIT_VERSION = 1;
export const DEFAULT_RETENTION_DAYS = 90;
const DAY_MS = 86_400_000;

/** 审计禁字段（递归扫描），对齐规格 §3.6.1 与 joint-dev/audit-file.mjs:8。 */
export const AUDIT_FORBIDDEN_KEYS = Object.freeze([
  'content', 'data', 'file', 'files', 'patch', 'stdout', 'stderr',
  'diff', 'blob', 'bytes', 'text', 'base64',
]);

/**
 * 调用方可在事件对象里提供的元数据白名单。
 * 系统字段（v / seq / prev_sha256 / record_sha256 / chain_epoch）由本模块填充，
 * 不接受调用方传入。
 */
export const AUDIT_ALLOWED_KEYS = Object.freeze([
  'event', 'actor_kind', 'actor_id', 'actor_status',
  'plan_sha256', 'step_id', 'task_id', 'machine_id',
  'outcome', 'reason_code', 'control_bytes', 'control_sha256', 'at',
]);

const FORBIDDEN_SET = new Set(AUDIT_FORBIDDEN_KEYS);
const HEX64 = /^[0-9a-f]{64}$/;
const ACTOR_STATUSES = Object.freeze(['bound', 'anonymous']);
const OUTCOMES = Object.freeze(['accepted', 'refused', 'truncated']);

const BYTE_LIMITS = Object.freeze({
  event: 64,
  actor_kind: 16,
  actor_id: 128,
  step_id: 32,
  task_id: 64,
  machine_id: 128,
  reason_code: 64,
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectForbidden(value, path, hits) {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectForbidden(entry, `${path}[${index}]`, hits));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const keyPath = path === '' ? key : `${path}.${key}`;
    if (FORBIDDEN_SET.has(key.toLowerCase())) hits.push(keyPath);
    else collectForbidden(child, keyPath, hits);
  }
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function utf8Len(text) {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * 校验事件对象：类型 / 白名单 / 禁字段 / 字段形状与上限。
 * @returns {{ok:true, fields:object} | {ok:false, code:string, detail:object}}
 */
function validateEvent(event) {
  if (!isPlainObject(event)) {
    return { ok: false, code: 'AUDIT_EVENT_INVALID', detail: {} };
  }

  // 先做递归禁字段扫描：嵌套在任意层级的内容键必须被定位并拒绝，
  // 即使外层包裹键本身不在白名单内。
  const forbidden = [];
  collectForbidden(event, '', forbidden);
  if (forbidden.length > 0) {
    return { ok: false, code: 'AUDIT_CONTENT_FORBIDDEN', detail: { keys: forbidden } };
  }

  const unknown = Object.keys(event).filter((key) => !AUDIT_ALLOWED_KEYS.includes(key));
  if (unknown.length > 0) {
    return {
      ok: false,
      code: 'FIELD_UNKNOWN',
      detail: { unknown, allowed: AUDIT_ALLOWED_KEYS.slice() },
    };
  }

  const invalid = (field, reason, got) => ({
    ok: false,
    code: 'AUDIT_EVENT_INVALID',
    detail: { field, reason, ...(got === undefined ? {} : { got }) },
  });

  const fields = {};

  // event：必填，非空字符串，≤64 UTF-8 字节。
  if (typeof event.event !== 'string' || event.event.trim() === '') {
    return invalid('event', 'required_non_empty_string');
  }
  if (utf8Len(event.event) > BYTE_LIMITS.event) return invalid('event', 'byte_limit', event.event);
  fields.event = event.event;

  // 可空字符串字段。
  const optionalString = (key, limit) => {
    const value = event[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') return invalid(key, 'must_be_string_or_null');
    if (utf8Len(value) > limit) return invalid(key, 'byte_limit', value);
    return value;
  };

  for (const key of ['actor_kind', 'actor_id', 'step_id', 'task_id', 'machine_id', 'reason_code']) {
    const checked = optionalString(key, BYTE_LIMITS[key]);
    if (checked && checked.ok === false) return checked;
    fields[key] = checked;
  }

  if (event.actor_status === undefined || event.actor_status === null) {
    fields.actor_status = 'anonymous';
  } else if (!ACTOR_STATUSES.includes(event.actor_status)) {
    return invalid('actor_status', 'enum', event.actor_status);
  } else {
    fields.actor_status = event.actor_status;
  }

  if (event.outcome === undefined || event.outcome === null) {
    fields.outcome = null;
  } else if (!OUTCOMES.includes(event.outcome)) {
    return invalid('outcome', 'enum', event.outcome);
  } else {
    fields.outcome = event.outcome;
  }

  const optionalHex64 = (key) => {
    const value = event[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !HEX64.test(value)) return invalid(key, 'must_be_64_lowercase_hex', value);
    return value;
  };
  for (const key of ['plan_sha256', 'control_sha256']) {
    const checked = optionalHex64(key);
    if (checked && checked.ok === false) return checked;
    fields[key] = checked;
  }

  if (event.control_bytes === undefined || event.control_bytes === null) {
    fields.control_bytes = null;
  } else if (!Number.isInteger(event.control_bytes) || event.control_bytes < 0) {
    return invalid('control_bytes', 'must_be_non_negative_integer', event.control_bytes);
  } else {
    fields.control_bytes = event.control_bytes;
  }

  if (event.at === undefined || event.at === null) {
    // 留空，由追加时按 now() 填 ISO8601。
  } else {
    if (typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))) {
      return invalid('at', 'must_be_iso8601_string', event.at);
    }
    fields.at = event.at;
  }

  return { ok: true, fields };
}

function readLines(file) {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  if (raw === '') return [];
  return raw.split('\n').filter((line) => line.trim() !== '');
}

/**
 * 追加一条审计记录到 JSONL 文件；写入后 fsync。
 *
 * @param {string} file 审计文件路径（位于服务端数据目录，不得指向仓库工作树）
 * @param {object} event 元数据事件对象（白名单见 AUDIT_ALLOWED_KEYS）
 * @param {{now?: () => number, prev?: string|null, seq?: number}} [options]
 * @returns {{ok:true, record:object} | {ok:false, code:string, detail?:object}}
 */
export function appendAuditRecord(file, event, options = {}) {
  const now = options.now ?? Date.now;
  const validated = validateEvent(event);
  if (!validated.ok) return validated;

  let lines;
  try {
    lines = readLines(file);
  } catch (error) {
    return { ok: false, code: 'AUDIT_TAIL_CORRUPT', detail: { error: error?.code ?? 'READ_FAILED' } };
  }

  let previous = null;
  let seq = 1;
  if (lines !== null && lines.length > 0) {
    let last;
    try {
      last = JSON.parse(lines[lines.length - 1]);
    } catch {
      // 尾行损坏：拒写，不重置链（沿用 audit-file.mjs:62-64）。
      return { ok: false, code: 'AUDIT_TAIL_CORRUPT', detail: { line: lines.length } };
    }
    previous = last.record_sha256 ?? null;
    seq = Number.isInteger(last.seq) ? last.seq + 1 : lines.length + 1;
  }
  if (Number.isInteger(options.seq)) seq = options.seq;
  if (Object.prototype.hasOwnProperty.call(options, 'prev')) previous = options.prev;

  const body = {
    v: AUDIT_VERSION,
    seq,
    at: validated.fields.at ?? new Date(now()).toISOString(),
    event: validated.fields.event,
    actor_kind: validated.fields.actor_kind ?? null,
    actor_id: validated.fields.actor_id ?? null,
    actor_status: validated.fields.actor_status ?? 'anonymous',
    plan_sha256: validated.fields.plan_sha256 ?? null,
    step_id: validated.fields.step_id ?? null,
    task_id: validated.fields.task_id ?? null,
    machine_id: validated.fields.machine_id ?? null,
    outcome: validated.fields.outcome ?? null,
    reason_code: validated.fields.reason_code ?? null,
    control_bytes: validated.fields.control_bytes ?? null,
    control_sha256: validated.fields.control_sha256 ?? null,
    prev_sha256: previous,
  };
  const record_sha256 = sha256Hex(stableJson(body));
  const record = { ...body, record_sha256 };

  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, JSON.stringify(record) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, record };
}

/**
 * 逐行重算哈希校验链完整性；返回第一处问题并定位断点。
 *
 * @param {string} file 审计文件路径
 * @returns {{ok:true, count:number, head:string|null} |
 *   {ok:false, code:'AUDIT_CHAIN_BROKEN'|'AUDIT_ENTRY_TAMPERED'|'AUDIT_JSON_BROKEN',
 *    detail:{seq:number, line:number, expected?:string|null, actual?:string|null}}}
 */
export function verifyAuditChain(file) {
  let lines;
  try {
    lines = readLines(file);
  } catch {
    return { ok: true, count: 0, head: null };
  }
  if (lines === null || lines.length === 0) return { ok: true, count: 0, head: null };

  let expectedPrev = null;
  let head = null;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    let record;
    try {
      record = JSON.parse(lines[i]);
    } catch {
      return {
        ok: false,
        code: 'AUDIT_JSON_BROKEN',
        detail: { seq: lineNo, line: lineNo },
      };
    }

    const stored = record.record_sha256 ?? null;
    const body = { ...record };
    delete body.record_sha256;

    // 轮转边界记录（chain_epoch 非空）视为合法链起点：其前驱已随旧代归档，
    // 不校验 prev_sha256，但自身哈希仍必须可复核。
    const isEpochHead = body.chain_epoch != null;
    if (!isEpochHead && body.prev_sha256 !== expectedPrev) {
      return {
        ok: false,
        code: 'AUDIT_CHAIN_BROKEN',
        detail: {
          seq: body.seq ?? lineNo,
          line: lineNo,
          expected: expectedPrev,
          actual: body.prev_sha256,
        },
      };
    }

    const recomputed = sha256Hex(stableJson(body));
    if (recomputed !== stored) {
      return {
        ok: false,
        code: 'AUDIT_ENTRY_TAMPERED',
        detail: {
          seq: body.seq ?? lineNo,
          line: lineNo,
          expected: stored,
          actual: recomputed,
        },
      };
    }

    expectedPrev = stored;
    head = stored;
  }

  return { ok: true, count: lines.length, head };
}

/**
 * 按保留期（默认 90 天）裁剪过期记录，按代轮转：旧代整体删除，保留段重链，
 * 新首条 `prev_sha256=null` 并写 `chain_epoch` 标记链边界。
 *
 * @param {string} file 审计文件路径
 * @param {{retentionDays?: number, now?: () => number}} [options]
 * @returns {{ok:true, retained:number, purged:number, epoch:string|null} |
 *   {ok:false, code:'AUDIT_JSON_BROKEN', detail:{seq:number, line:number}}}
 */
export function purgeExpiredAudit(file, options = {}) {
  const retentionDays = Number.isInteger(options.retentionDays) && options.retentionDays > 0
    ? options.retentionDays
    : DEFAULT_RETENTION_DAYS;
  const now = options.now ?? Date.now;

  let lines;
  try {
    lines = readLines(file);
  } catch {
    return { ok: true, retained: 0, purged: 0, epoch: null };
  }
  if (lines === null || lines.length === 0) return { ok: true, retained: 0, purged: 0, epoch: null };

  const records = [];
  for (let i = 0; i < lines.length; i += 1) {
    let record;
    try {
      record = JSON.parse(lines[i]);
    } catch {
      return {
        ok: false,
        code: 'AUDIT_JSON_BROKEN',
        detail: { seq: i + 1, line: i + 1 },
      };
    }
    records.push(record);
  }

  const cutoff = now() - retentionDays * DAY_MS;
  const expired = [];
  const retained = [];
  for (const record of records) {
    const timestamp = Date.parse(record.at);
    // 时间戳不可解析的记录保留（删除方向 fail-open，避免误删未知件）。
    if (Number.isFinite(timestamp) && timestamp < cutoff) expired.push(record);
    else retained.push(record);
  }

  if (expired.length === 0) {
    return { ok: true, retained: records.length, purged: 0, epoch: records[0]?.chain_epoch ?? null };
  }

  const tail = expired[expired.length - 1];
  const epoch = sha256Hex(`audit-epoch:${tail.record_sha256 ?? 'null'}:${new Date(now()).toISOString()}`);

  const rebuilt = [];
  let prevHash = null;
  retained.forEach((record, index) => {
    const body = { ...record };
    delete body.record_sha256;
    if (index === 0) {
      body.prev_sha256 = null;
      body.chain_epoch = epoch;
    } else {
      body.prev_sha256 = prevHash;
      if (body.chain_epoch === undefined) body.chain_epoch = null;
    }
    const record_sha256 = sha256Hex(stableJson(body));
    rebuilt.push({ ...body, record_sha256 });
    prevHash = record_sha256;
  });

  const fd = fs.openSync(file, 'w');
  try {
    const content = rebuilt.map((record) => JSON.stringify(record)).join('\n');
    fs.writeSync(fd, rebuilt.length > 0 ? content + '\n' : '');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  return { ok: true, retained: rebuilt.length, purged: expired.length, epoch };
}

/**
 * 内存版 `createAudit` 的文件后端对照件：保持 `append / records / verify / head`
 * 同名接口，底层落到 JSONL 文件。既有 `redline-core.mjs` 的 `createAudit` 不受影响。
 *
 * @param {string} file 审计文件路径
 * @param {{now?: () => number, prev?: string|null, seq?: number}} [options]
 */
export function createFileAudit(file, options = {}) {
  return {
    append: (event) => appendAuditRecord(file, event, options),
    records: () => {
      const lines = readLines(file);
      if (lines === null) return [];
      return lines.map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter((record) => record !== null);
    },
    verify: () => verifyAuditChain(file),
    head: () => {
      const result = verifyAuditChain(file);
      return result.ok ? result.head : null;
    },
  };
}
