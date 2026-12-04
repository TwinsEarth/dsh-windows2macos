/**
 * W1 服务端身份链 —— Ed25519 请求签名验签中间件（§3.1 / §3.2 / §3.3 / §3.4 / §3.8）。
 *
 * 秘密边界：本模块只持有公钥与签名验证逻辑；不生成、不保存、不打印任何私钥或对称密钥。
 *
 * 基准串复用既有 relay 实现 `../../signing.mjs` 的 `canonicalString()`（零密钥 HMAC-SHA256
 * body 摘要、`v1` 版本段、`\n` 分隔六段）。本模块**不**重新实现摘要，也不手写
 * `method|path|ts|nonce|<digest>` 拼接；空 body 摘要固定为 `b613679a…`，不是裸
 * `createHash('sha256')` 的 `e3b0c442…`。
 *
 * 本包不带 HMAC 共享秘密兜底回退；collab 硬模式下无签名请求一律拒绝。
 */

import { createPublicKey, verify as edVerify } from 'node:crypto';

import {
  canonicalString,
  NonceCache,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  NONCE_HEADER,
  SIGNATURE_VERSION,
  DEFAULT_SKEW_SECONDS,
} from '../../signing.mjs';
import { buildActor } from './envelope.mjs';

/** Header carrying the machine / operator identifier. */
const MACHINE_HEADER = 'x-w2m-machine';
/** Header carrying the legacy bearer, which the collab chain no longer accepts. */
const AUTHORIZATION_HEADER = 'authorization';

/**
 * Failure codes (§3.8, 13 literals — do not rename, merge or add). All failures return HTTP 401.
 */
export const AUTH_FAILURE_CODES = Object.freeze({
  SIGNATURE_REQUIRED: 'SIGNATURE_REQUIRED',
  SIGNATURE_INCOMPLETE: 'SIGNATURE_INCOMPLETE',
  SIGNATURE_MALFORMED: 'SIGNATURE_MALFORMED',
  SIGNATURE_VERSION_UNSUPPORTED: 'SIGNATURE_VERSION_UNSUPPORTED',
  SIGNATURE_BAD_TIMESTAMP: 'SIGNATURE_BAD_TIMESTAMP',
  SIGNATURE_BAD_NONCE: 'SIGNATURE_BAD_NONCE',
  SIGNATURE_SKEW: 'SIGNATURE_SKEW',
  KEY_UNKNOWN: 'KEY_UNKNOWN',
  KEY_REVOKED: 'KEY_REVOKED',
  SIGNATURE_BAD: 'SIGNATURE_BAD',
  SIGNATURE_REPLAY: 'SIGNATURE_REPLAY',
  OPERATOR_REQUIRED: 'OPERATOR_REQUIRED',
  BEARER_TOKEN_RETIRED: 'BEARER_TOKEN_RETIRED',
});

/** Parse `v1=<hex>`; returns null when the shape does not match. */
function parseSignature(presented) {
  if (typeof presented !== 'string') return null;
  const match = /^([a-z0-9]+)=([0-9a-f]+)$/i.exec(presented.trim());
  if (match === null) return null;
  return { version: match[1].toLowerCase(), hex: match[2].toLowerCase() };
}

/**
 * Rebuild the canonical public path: pathname plus a normalized query string (§3.3).
 *
 * Query parameters are sorted by key codepoint ascending; same-name multi-value entries keep
 * their relative order (Array.prototype.sort is stable). There is no trailing `?` when the query
 * is empty. The server rebuilds this path from its own `new URL(req.url)` parse; it never reads a
 * client-reported path header.
 *
 * @param {string} pathname
 * @param {URLSearchParams} searchParams
 * @returns {string}
 */
export function canonicalizePathname(pathname, searchParams) {
  const params = [...(searchParams ?? new URLSearchParams()).entries()];
  params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const query = params.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
  return query === '' ? String(pathname ?? '') : `${pathname}?${query}`;
}

/**
 * Canonical request string. Thin wrapper over the shared `canonicalString()` from
 * `src/signing.mjs` — the body hash and segment layout are owned by that implementation so the
 * relay, device and collab verifier stay byte-for-byte aligned.
 *
 * @param {{method: string, path: string, timestamp: number, nonce: string, body?: string|Buffer}} input
 * @returns {string}
 */
export function canonicalRequestString(input) {
  return canonicalString(input);
}

/**
 * Bounded in-memory nonce cache (§3.4). Wraps the shared `NonceCache`: Map, evict over-age
 * entries first, then oldest-first over capacity. Not persisted, not shared across processes;
 * the hard replay boundary is the clock window.
 *
 * @param {{max?: number, retentionMs?: number, now?: () => number}} [options]
 * @returns {NonceCache}
 */
export function createNonceCache(options = {}) {
  const { max = 20_000, retentionMs = 240_000 } = options;
  return new NonceCache({ max, retentionMs });
}

function readHeader(headers, name) {
  if (headers === null || headers === undefined) return null;
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    if (value === null || value === undefined) return null;
    return Array.isArray(value) ? (value[0] ?? null) : String(value);
  }
  const found = Object.keys(headers).find((k) => k.toLowerCase() === name);
  if (found === undefined) return null;
  const value = headers[found];
  if (value === null || value === undefined) return null;
  return Array.isArray(value) ? (value[0] ?? null) : String(value);
}

function fail(code, error) {
  return { ok: false, status: 401, code, error };
}

/**
 * Create the signature verification unit.
 *
 * @param {{members: {getPublicKey: (machineId: string) => string|null,
 *   isRevoked: (machineId: string) => boolean},
 *   operatorKeys: {getOperatorPublicKey: (operatorId: string) => string|null,
 *   isRevoked?: (operatorId: string) => boolean},
 *   nonces: NonceCache, fleetId: string|null, now?: () => number, skewSeconds?: number,
 *   requireSignature?: boolean}} deps
 * @returns {{verifyRequest: (input: {headers: object, method: string, path: string,
 *   body?: string|Buffer, requireOperator?: boolean}) => object}}
 */
export function createSignatureAuth(deps) {
  const { members, operatorKeys, nonces, fleetId = null } = deps;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const skewSeconds = Number.isInteger(deps.skewSeconds) ? deps.skewSeconds : DEFAULT_SKEW_SECONDS;
  const requireSignature = deps.requireSignature !== false;

  /**
   * Verify one signed request. Returns a decision object; verification-path exceptions (bad PEM,
   * bad hex) degrade to `SIGNATURE_BAD` rather than surfacing as a 500.
   *
   * @param {{headers: object, method: string, path: string, body?: string|Buffer,
   *   requireOperator?: boolean}} input
   * @returns {object}
   */
  function verifyRequest({ headers, method, path, body = '', requireOperator = false } = {}) {
    const presented = readHeader(headers, SIGNATURE_HEADER);
    const timestampRaw = readHeader(headers, TIMESTAMP_HEADER);
    const nonce = readHeader(headers, NONCE_HEADER);
    const actorId = readHeader(headers, MACHINE_HEADER);

    // A retired legacy bearer is refused outright; it is never looked up in a token table.
    const authorization = readHeader(headers, AUTHORIZATION_HEADER);
    if (typeof authorization === 'string' && /^\s*bearer\s+/i.test(authorization)) {
      return fail(AUTH_FAILURE_CODES.BEARER_TOKEN_RETIRED, 'legacy bearer tokens are retired in the collab chain');
    }

    const anySignatureHeader = presented !== null || timestampRaw !== null || nonce !== null;
    if (!anySignatureHeader) {
      if (requireSignature) {
        return fail(AUTH_FAILURE_CODES.SIGNATURE_REQUIRED, 'this relay requires a signed request');
      }
      return { ok: true, actor: null, unsigned: true };
    }
    if (presented === null || timestampRaw === null || nonce === null || actorId === null) {
      return fail(
        AUTH_FAILURE_CODES.SIGNATURE_INCOMPLETE,
        `a signed request must carry ${MACHINE_HEADER}, ${SIGNATURE_HEADER}, ${TIMESTAMP_HEADER} and ${NONCE_HEADER}`,
      );
    }

    const parsed = parseSignature(presented);
    if (parsed === null) {
      return fail(AUTH_FAILURE_CODES.SIGNATURE_MALFORMED, 'the signature is not v1=<hex>');
    }
    if (parsed.version !== SIGNATURE_VERSION) {
      return fail(
        AUTH_FAILURE_CODES.SIGNATURE_VERSION_UNSUPPORTED,
        `signature version ${parsed.version} is not ${SIGNATURE_VERSION}`,
      );
    }

    const timestamp = Number(timestampRaw);
    if (!Number.isInteger(timestamp) || !Number.isFinite(timestamp)) {
      return fail(AUTH_FAILURE_CODES.SIGNATURE_BAD_TIMESTAMP, 'x-w2m-timestamp must be whole unix seconds');
    }
    if (typeof nonce !== 'string' || nonce.length < 8) {
      return fail(AUTH_FAILURE_CODES.SIGNATURE_BAD_NONCE, 'x-w2m-nonce must be at least 8 characters');
    }

    // Skew is checked before spending a signature verification: a captured request replayed much
    // later is refused for the cheap reason. Bound is closed: skew <= skewSeconds passes,
    // skew > skewSeconds rejects (120 s passes, 121 s rejects).
    const nowMs = now();
    const nowSec = Math.floor(nowMs / 1000);
    const skew = Math.abs(nowSec - timestamp);
    if (skew > skewSeconds) {
      return fail(
        AUTH_FAILURE_CODES.SIGNATURE_SKEW,
        `timestamp is ${skew}s from now, beyond ${skewSeconds}s`,
      );
    }

    // Resolve the principal. Operator identities are matched against the operator registry
    // first; everything else falls through to the member registry.
    let actorKind;
    let publicKeyPem;
    const operatorPem = operatorKeys.getOperatorPublicKey(actorId);
    if (operatorPem !== null && operatorPem !== undefined) {
      actorKind = 'operator';
      publicKeyPem = operatorPem;
    } else {
      const operatorRevoked = typeof operatorKeys.isRevoked === 'function' && operatorKeys.isRevoked(actorId);
      if (operatorRevoked) {
        return fail(AUTH_FAILURE_CODES.KEY_REVOKED, `operator key ${actorId} has been revoked`);
      }
      if (members.isRevoked(actorId)) {
        return fail(AUTH_FAILURE_CODES.KEY_REVOKED, `member key ${actorId} has been revoked`);
      }
      publicKeyPem = members.getPublicKey(actorId);
      if (publicKeyPem === null || publicKeyPem === undefined) {
        return fail(AUTH_FAILURE_CODES.KEY_UNKNOWN, `no registered public key for ${actorId}`);
      }
      actorKind = 'member';
    }

    const canonical = canonicalRequestString({ method, path, timestamp, nonce, body });
    let verified = false;
    try {
      const key = createPublicKey(publicKeyPem);
      if (key.asymmetricKeyType !== 'ed25519') {
        return fail(AUTH_FAILURE_CODES.SIGNATURE_BAD, 'registered key is not ed25519');
      }
      verified = edVerify(null, Buffer.from(canonical, 'utf8'), key, Buffer.from(parsed.hex, 'hex'));
    } catch {
      // Unparseable key or malformed hex signature is a failed verification, not a crash.
      return fail(AUTH_FAILURE_CODES.SIGNATURE_BAD, 'the signature did not verify with the registered key');
    }
    if (!verified) {
      return fail(AUTH_FAILURE_CODES.SIGNATURE_BAD, 'the signature did not verify with the registered key');
    }

    // Record the nonce only after the signature checks out, so failed probes cannot burn
    // legitimate nonces.
    if (!nonces.accept(nonce, nowMs)) {
      return fail(AUTH_FAILURE_CODES.SIGNATURE_REPLAY, 'this nonce has already been used');
    }

    if (requireOperator && actorKind !== 'operator') {
      return fail(AUTH_FAILURE_CODES.OPERATOR_REQUIRED, 'this action requires an operator signature');
    }

    const actor = buildActor({
      actorId,
      actorKind,
      fleetId,
      machineId: actorKind === 'operator' ? null : actorId,
      publicKeyPem,
    });
    return { ok: true, actor, nonce };
  }

  return { verifyRequest };
}
