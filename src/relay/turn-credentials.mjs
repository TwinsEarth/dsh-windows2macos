/**
 * Short-lived TURN credentials (coturn REST API, RFC 5766 long-term credential mechanism).
 *
 * The relay is the only component that holds the TURN shared secret. A device asks the relay for
 * credentials, gets a username whose prefix is the expiry timestamp and an HMAC-SHA1 credential,
 * and hands both to its ICE stack. coturn with `use-auth-secret` validates the same HMAC, so the
 * secret never reaches a client and a leaked credential stops working at the expiry.
 *
 * This module is deliberately separate from `turn-pool.mjs`: that file orders servers; this file
 * mints credentials. Neither knows the other's internals.
 */
import { createHmac } from 'node:crypto';

export const TURN_CREDENTIAL_CODE = Object.freeze({
  SECRET_REQUIRED: 'TURN_SECRET_REQUIRED',
  URLS_REQUIRED: 'TURN_URLS_REQUIRED',
  BAD_MACHINE_ID: 'TURN_BAD_MACHINE_ID',
  BAD_TTL: 'TURN_BAD_TTL',
});

export const DEFAULT_TURN_TTL_SECONDS = 3600;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 86_400;
const TURN_SCHEME = /^turns?:/i;

function cleanUrls(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return list
    .filter((url) => typeof url === 'string' && TURN_SCHEME.test(url.trim()))
    .map((url) => url.trim());
}

function clampTtl(value, fallback = DEFAULT_TURN_TTL_SECONDS) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.floor(number)));
}

/**
 * @param {{urls?: string|string[], secret?: string, ttlSeconds?: number, now?: () => number}} [options]
 */
export function createTurnCredentialIssuer({
  urls = [],
  secret = '',
  ttlSeconds = DEFAULT_TURN_TTL_SECONDS,
  now = Date.now,
} = {}) {
  const clean = cleanUrls(urls);
  if (clean.length === 0) {
    return { ok: false, code: TURN_CREDENTIAL_CODE.URLS_REQUIRED };
  }
  if (typeof secret !== 'string' || secret === '') {
    return { ok: false, code: TURN_CREDENTIAL_CODE.SECRET_REQUIRED };
  }
  const defaultTtl = clampTtl(ttlSeconds);

  function issue({ machineId, ttlSeconds: requestedTtl } = {}) {
    const machine = typeof machineId === 'string' ? machineId.trim() : '';
    if (machine === '') return { ok: false, code: TURN_CREDENTIAL_CODE.BAD_MACHINE_ID };
    const ttl = clampTtl(requestedTtl, defaultTtl);
    const expiresAtMs = now() + ttl * 1000;
    const expiresAt = Math.floor(expiresAtMs / 1000);
    const username = `${expiresAt}:${machine}`;
    const credential = createHmac('sha1', secret).update(username).digest('base64');
    return {
      ok: true,
      urls: [...clean],
      username,
      credential,
      ttl_seconds: ttl,
      expires_at: new Date(expiresAtMs).toISOString(),
      expires_at_ms: expiresAtMs,
    };
  }

  return {
    ok: true,
    enabled: true,
    urls: [...clean],
    ttl_seconds: defaultTtl,
    issue,
    describe() {
      return {
        enabled: true,
        urls: [...clean],
        ttl_seconds: defaultTtl,
        // The secret is never part of a status object. This boolean is the only fact callers need.
        secret_configured: true,
      };
    },
  };
}

/** Constant-time-ish shape check used before a credential is returned to a device. */
export function isIssuedTurnCredential(value) {
  return value !== null
    && typeof value === 'object'
    && value.ok === true
    && Array.isArray(value.urls)
    && value.urls.length > 0
    && typeof value.username === 'string'
    && typeof value.credential === 'string';
}
