/**
 * HTTP 叶子工具：路径规范化、回环判定、请求体读取与红线扫描、响应写出、
 * 版本比较与基础校验器。无 collab 内部依赖。
 */

import { MAX_CONTROL_BYTES, FORBIDDEN_DATA_KEYS } from '../util/redline-core.mjs';

export { MAX_CONTROL_BYTES, FORBIDDEN_DATA_KEYS };

const FORBIDDEN_SET = new Set(FORBIDDEN_DATA_KEYS.map((key) => key.toLowerCase()));

/** 去尾斜杠（根路径除外），与 WHATWG URL 解析后的 pathname 配套。 */
export function normalizePath(pathname) {
  if (typeof pathname !== 'string' || pathname === '') return '/';
  let normalized = pathname;
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized === '' ? '/' : normalized;
}

/** 仅回环地址放行 `/metrics`；IPv4-mapped IPv6 一并识别。 */
export function isLoopback(remoteAddress) {
  if (typeof remoteAddress !== 'string' || remoteAddress === '') return false;
  if (remoteAddress === '127.0.0.1' || remoteAddress === '::1') return true;
  if (remoteAddress === '::ffff:127.0.0.1') return true;
  return false;
}

/** 读取请求体；超过 16 KiB 拒绝（413 BODY_TOO_LARGE）。返回 { bytes, error }。 */
export async function readBody(req, { maxBytes = MAX_CONTROL_BYTES } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > maxBytes) {
      return { bytes: null, error: { status: 413, code: 'BODY_TOO_LARGE', detail: { max_bytes: maxBytes } } };
    }
    chunks.push(part);
  }
  return { bytes: Buffer.concat(chunks), error: null };
}

/** 递归扫描数据面禁字段；返回命中路径数组（小写键匹配）。 */
export function scanForbiddenKeys(value, path = '', hits = []) {
  if (value === null || typeof value !== 'object') return hits;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => scanForbiddenKeys(entry, `${path}[${index}]`, hits));
    return hits;
  }
  for (const [key, child] of Object.entries(value)) {
    const keyPath = path === '' ? key : `${path}.${key}`;
    if (FORBIDDEN_SET.has(key.toLowerCase())) hits.push(keyPath);
    else scanForbiddenKeys(child, keyPath, hits);
  }
  return hits;
}

/** 解析 JSON 请求体；坏 JSON → 400 INVALID_JSON。 */
export function parseJsonBody(bytes) {
  if (bytes === null || bytes.length === 0) return { body: {}, error: null };
  try {
    return { body: JSON.parse(bytes.toString('utf8')), error: null };
  } catch {
    return { body: null, error: { status: 400, code: 'INVALID_JSON' } };
  }
}

export function utf8Len(text) {
  return Buffer.byteLength(typeof text === 'string' ? text : String(text), 'utf8');
}

/** 写出 JSON 响应。 */
export function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && value !== null) res.setHeader(key, String(value));
  }
  res.end(body);
}

export function sendError(res, status, code, extra = {}) {
  sendJson(res, status, { ok: false, error: { code, ...extra } });
}

/** sha256 hex64 校验。 */
export const isSha256Hex = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
/** commit hash：7–64 位十六进制。 */
export const isCommitHex = (value) => typeof value === 'string' && /^[0-9a-f]{7,64}$/.test(value);
/** 机器 / 成员标识符：非空 ≤128 字节。 */
export const isValidMachineId = (value) => typeof value === 'string' && value.trim() !== '' && utf8Len(value) <= 128;

/**
 * 语义版本比较（x.y.z，忽略预发布后缀）。client < min 返回 -1。
 * 非规范版本按 0.0.0 处理，避免坏版本号被当成新客户端放行。
 */
export function compareSemver(client, min) {
  const parse = (version) => {
    if (typeof version !== 'string') return [0, 0, 0];
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
    if (match === null) return [0, 0, 0];
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const a = parse(client);
  const b = parse(min);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** 稳定 JSON（键排序），供需要内容摘要的场景使用。 */
export function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + stableJson(value[k])).join(',') + '}';
}

let idCounter = 0;
/** 生成带前缀的短序号 ID（进程内唯一即可，单点语义）。 */
export function nextId(prefix) {
  idCounter += 1;
  const stamp = Date.now().toString(36);
  return `${prefix}-${stamp}-${String(idCounter).padStart(6, '0')}`;
}
