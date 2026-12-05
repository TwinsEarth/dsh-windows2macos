/**
 * W1 服务端身份链 —— 身份信封、Actor 形状、公钥指纹与登记（§3.5 / §3.6 / §3.7）。
 *
 * 边界：本模块只处理公钥与身份形状，不持有、不生成、不落盘任何私钥或对称秘密。
 * 验签不在本模块（见 `signature.mjs`）；这里只做解析、形状校验、指纹派生与落表。
 */

import { createHash, createPublicKey } from 'node:crypto';

/** Header carrying the machine / operator identifier. */
export const MACHINE_HEADER = 'x-w2m-machine';
/** Header carrying the signing timestamp, in whole seconds. */
export const TIMESTAMP_HEADER = 'x-w2m-timestamp';
/** Header carrying the replay nonce. */
export const NONCE_HEADER = 'x-w2m-nonce';
/** Header carrying the signature, `v1=<hex>`. */
export const SIGNATURE_HEADER = 'x-w2m-signature';
/** Header carrying the client version; informational only, not part of the v1 signed string. */
export const CLIENT_VERSION_HEADER = 'x-w2m-client-version';

/**
 * Read a header case-insensitively. Supports both a `Headers`-like object with `.get(name)`
 * and a plain record (Node delivers lowercase names, but proxies may rewrite case).
 *
 * @param {Record<string, string|string[]|undefined>|{get(name: string): string|null}} headers
 * @param {string} name
 * @returns {string|null}
 */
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

/**
 * Parse the identity headers. Parsing and shape-checking only — no signature verification,
 * no clock check, no registry lookup. A field that does not match its expected type comes back
 * `null`; the verifier normalizes that into a failure code.
 *
 * @param {Record<string, string|string[]|undefined>|{get(name: string): string|null}} headers
 * @returns {{machineId: string|null, timestampSec: number|null, nonce: string|null,
 *   signature: string|null, clientVersion: string|null}}
 */
export function parseIdentityHeaders(headers) {
  const machineId = readHeader(headers, MACHINE_HEADER);
  const timestampRaw = readHeader(headers, TIMESTAMP_HEADER);
  const nonce = readHeader(headers, NONCE_HEADER);
  const signature = readHeader(headers, SIGNATURE_HEADER);
  const clientVersion = readHeader(headers, CLIENT_VERSION_HEADER);

  const timestampSec = parseTimestamp(timestampRaw);

  return {
    machineId: nonEmptyString(machineId),
    timestampSec,
    nonce: nonEmptyString(nonce),
    signature: nonEmptyString(signature),
    clientVersion: nonEmptyString(clientVersion),
  };
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function parseTimestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && Number.isFinite(parsed) ? parsed : null;
}

/**
 * Validate an Ed25519 SPKI public key PEM.
 *
 * Rejects anything that is not a string, any PEM carrying a private key (`BEGIN PRIVATE KEY` /
 * `BEGIN ENCRYPTED PRIVATE KEY`), anything `createPublicKey` cannot parse, and any non-ed25519
 * key. A private-key PEM would otherwise be silently converted to its public half by
 * `createPublicKey`, which is exactly the shape leak this guard exists to stop.
 *
 * @param {unknown} publicKeyPem
 * @returns {{ok: true, key: import('node:crypto').KeyObject} | {ok: false, code: string}}
 */
export function validateEd25519PublicKey(publicKeyPem) {
  if (typeof publicKeyPem !== 'string' || publicKeyPem.trim() === '') {
    return { ok: false, code: 'BAD_PUBLIC_KEY' };
  }
  if (/BEGIN (ENCRYPTED )?PRIVATE KEY/.test(publicKeyPem)) {
    return { ok: false, code: 'BAD_PUBLIC_KEY' };
  }
  let key;
  try {
    key = createPublicKey(publicKeyPem);
  } catch {
    return { ok: false, code: 'BAD_PUBLIC_KEY' };
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    return { ok: false, code: 'BAD_PUBLIC_KEY' };
  }
  return { ok: true, key };
}

/**
 * Public key fingerprint: `sha256(SPKI DER).hex`, first 12 characters.
 * A bad / non-ed25519 / private-key-shaped PEM returns `null` rather than throwing.
 *
 * @param {string} publicKeyPem
 * @returns {string|null}
 */
export function publicKeyFingerprint(publicKeyPem) {
  const validated = validateEd25519PublicKey(publicKeyPem);
  if (!validated.ok) return null;
  const der = validated.key.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex').slice(0, 12);
}

/**
 * Build the stable Actor shape handed to the redline / dispatch layers (§3.1).
 *
 * @param {{actorId: string, actorKind: 'member'|'operator', fleetId: string|null,
 *   machineId: string|null, publicKeyPem: string}} input
 * @returns {{actor_id: string, actor_kind: 'member'|'operator', fleet_id: string|null,
 *   machine_id: string|null, public_key_fingerprint: string}}
 * @throws {TypeError} when the public key is not a usable ed25519 SPKI key.
 */
export function buildActor({ actorId, actorKind, fleetId, machineId, publicKeyPem }) {
  const publicKeyFingerprintValue = publicKeyFingerprint(publicKeyPem);
  if (publicKeyFingerprintValue === null) {
    throw new TypeError('publicKeyPem is not a valid ed25519 SPKI public key');
  }
  return {
    actor_id: actorId,
    actor_kind: actorKind,
    fleet_id: fleetId,
    machine_id: machineId,
    public_key_fingerprint: publicKeyFingerprintValue,
  };
}

/**
 * Register an operator public key into the operator registry (§3.6).
 *
 * Registry record shape mirrors the existing operator-key ledger entry:
 * `{ key_id, public_key_pem, created_at }`, stored under `state.operatorKeys` and recorded
 * through `state._ledger` as `operator.key.registered`. Rotation / revocation is deleting the
 * `key_id` from the Map; this module never writes a private key or a shared secret.
 *
 * @param {{operatorKeys?: Map<string, object>, _ledger?: (event: object) => boolean|void}} state
 * @param {{keyId: string, publicKeyPem: string, createdAt?: string}} input
 * @returns {{ok: true, keyId: string} | {ok: false, code: string}}
 */
export function registerOperatorKey(state, input) {
  const { keyId, publicKeyPem, createdAt } = input ?? {};
  if (typeof keyId !== 'string' || keyId.trim() === '') {
    return { ok: false, code: 'BAD_REQUEST' };
  }
  const validated = validateEd25519PublicKey(publicKeyPem);
  if (!validated.ok) return { ok: false, code: validated.code };

  const record = {
    key_id: keyId,
    public_key_pem: publicKeyPem,
    created_at: typeof createdAt === 'string' && createdAt !== '' ? createdAt : new Date().toISOString(),
  };
  state.operatorKeys ??= new Map();
  state.operatorKeys.set(keyId, record);
  if (typeof state._ledger === 'function') {
    state._ledger({ type: 'operator.key.registered', key: record });
  }
  return { ok: true, keyId };
}

/**
 * Bind a member's public key to its `machine_id` after a join challenge has been consumed
 * successfully (§3.7). The challenge itself — issuance, one-time consumption, 5 min TTL,
 * per-fingerprint rate limit, machine-id binding — is reused from `createJoinChallenges` and is
 * not reimplemented here.
 *
 * @param {{members?: Map<string, object>}} state
 * @param {{consume: (request: object) => {ok: true, fingerprint: string} | {ok: false, code: string}}} challenges
 * @param {{machine_id: string, public_key: string, challenge_id: string, signature: string}} req
 * @returns {{ok: true, machine_id: string, public_key: string} | {ok: false, code: string}}
 */
export function bindMemberPublicKey(state, challenges, req) {
  const { machine_id: machineId, public_key: publicKeyPem, challenge_id: challengeId, signature } = req ?? {};
  if (
    typeof machineId !== 'string' || machineId === '' ||
    typeof challengeId !== 'string' || challengeId === '' ||
    typeof signature !== 'string' || signature === ''
  ) {
    return { ok: false, code: 'BAD_REQUEST' };
  }

  const validated = validateEd25519PublicKey(publicKeyPem);
  if (!validated.ok) return { ok: false, code: validated.code };

  const consumed = challenges.consume({ challenge_id: challengeId, machine_id: machineId, signature });
  if (!consumed.ok) return { ok: false, code: consumed.code };

  state.members ??= new Map();
  const fingerprint = publicKeyFingerprint(publicKeyPem);
  const existing = state.members.get(machineId);
  // A re-binding to a different key is an operator-signed change action, not a silent overwrite.
  if (existing !== undefined && existing.public_key_fingerprint !== fingerprint) {
    return { ok: false, code: 'KEY_MISMATCH' };
  }

  const record = {
    machine_id: machineId,
    public_key: publicKeyPem,
    public_key_fingerprint: fingerprint,
    added_at_ms: Date.now(),
  };
  state.members.set(machineId, record);
  return { ok: true, machine_id: machineId, public_key: publicKeyPem };
}
