/**
 * relay 红线守卫（relay 专用；字段表/字节上限/平面口径唯一来源 util/redline-core）。
 *
 * 守卫分两层：
 *   1. 内容/体积：`assertControlEnvelope` 拒绝数据面字段、疑似大块内容与超 16 KiB 信封；
 *   2. 数据面平面：信封若声明 `plane`/`data_plane` 与 `endpoint`，`assertPlane` 校验通道
 *      只能是 p2p/ssh/git，且端点不得指向 relay 自身。
 *
 * 协议错误形状沿用既有调用方（protocol_version/error.code），既有错误码保持不变。
 */
import { assertControlEnvelope, assertPlane, forbiddenControlKeys } from '../util/redline-core.mjs';

export const MAX_CONTROL_BYTES = 16 * 1024;
const PROTOCOL_VERSION = 1;

const MESSAGES = {
  DATA_PLANE_FORBIDDEN: 'the payload carries data-plane content; relay stores metadata only',
  CONTROL_TOO_LARGE: 'the control message exceeds the 16 KiB limit',
  BAD_REQUEST: 'the request body is not a JSON object',
  PLANE_FORBIDDEN: 'declared data-plane channel is not a direct peer-to-peer channel',
};

function refuse(status, code, detail = {}) {
  return {
    status,
    body: {
      protocol_version: PROTOCOL_VERSION,
      ok: false,
      code,
      reason: code,
      detail,
      error: { code, message: MESSAGES[code] ?? code, detail },
    },
  };
}

/**
 * Result envelope 上一律拒绝的字段：任务输出正文、命令 argv、代码差异统计、未跟踪文件清单、
 * 数据面指针/输出模式。插件侧信封构造不归 relay 管；relay 只保证不合规信封在此被拒住。
 */
const FORBIDDEN_RESULT_FIELDS = Object.freeze([
  'stdout_head', 'stdout_tail', 'stderr_head', 'stderr_tail',
  'command_argv', 'untracked', 'diff_numstat',
  'blob_sha256', 'blob_url', 'output_mode',
]);

/** 把 core 断言的拒绝形状映射为守卫既有响应形状。 */
function mapCoreRefusal(refusal) {
  if (refusal.code === 'CONTROL_ENVELOPE_INVALID') return refuse(400, 'BAD_REQUEST');
  if (refusal.code === 'CONTROL_ENVELOPE_TOO_LARGE') {
    return refuse(413, 'CONTROL_TOO_LARGE', refusal.detail);
  }
  return refuse(422, 'DATA_PLANE_FORBIDDEN', refusal.detail);
}

/** 若信封声明了数据面通道/端点，校验平面不得指向 relay。无声明则放行。 */
function guardDeclaredPlane(envelope) {
  const plane = envelope.plane ?? envelope.data_plane;
  const endpoint = envelope.endpoint ?? envelope.endpoint_url;
  if (plane === undefined && endpoint === undefined) return { ok: true };
  const checked = assertPlane({ plane, endpoint, relayBase: envelope.relay_base ?? undefined });
  if (checked.ok !== true) {
    return refuse(422, 'PLANE_FORBIDDEN', checked.detail);
  }
  return { ok: true };
}

export function guardTaskBody(body) {
  const scanned = assertControlEnvelope(body, { maxBytes: MAX_CONTROL_BYTES });
  if (scanned.ok !== true) {
    const mapped = mapCoreRefusal(scanned);
    mapped.body.detail = { ...mapped.body.detail, fields: forbiddenControlKeys(body) };
    return mapped;
  }
  const planeCheck = guardDeclaredPlane(body);
  if (planeCheck.ok !== true) return planeCheck;
  return { ok: true };
}

export function guardResultEnvelope(envelope) {
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) return refuse(400, 'BAD_REQUEST');
  const explicit = FORBIDDEN_RESULT_FIELDS.filter((key) => key in envelope);
  const scanned = assertControlEnvelope(envelope, { maxBytes: MAX_CONTROL_BYTES });
  if (scanned.ok !== true) return mapCoreRefusal(scanned);
  if (explicit.length > 0) {
    return refuse(422, 'DATA_PLANE_FORBIDDEN', { fields: explicit, paths: [] });
  }
  const planeCheck = guardDeclaredPlane(envelope);
  if (planeCheck.ok !== true) return planeCheck;
  return { ok: true };
}

export function guardBlobRoute(method) {
  return {
    status: 403,
    body: {
      protocol_version: PROTOCOL_VERSION,
      ok: false,
      code: 'DATA_PLANE_REFUSED',
      error: { code: 'DATA_PLANE_REFUSED', message: 'relay never stores data-plane objects', detail: { method } },
    },
  };
}
