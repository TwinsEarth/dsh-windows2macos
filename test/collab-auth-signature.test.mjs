/**
 * W1 服务端身份链 —— 签名验签中间件测试（§3.1 / §3.2 / §3.4 / §3.8）。
 *
 * Pure function-level tests: injected clock, in-memory nonce cache, key pairs generated in
 * memory. No network port, no persisted state, no private key written to disk.
 */

import { describe, it } from 'node:test';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import assert from 'node:assert/strict';

import {
  createSignatureAuth,
  createNonceCache,
  canonicalRequestString,
  canonicalizePathname,
  AUTH_FAILURE_CODES,
} from '../src/relay/auth/signature.mjs';
// The shared canonical string implementation under test must be reused, not reimplemented.
import { canonicalString } from '../src/signing.mjs';

const NOW_SEC = 1_700_000_000;

function makeKeyPair(machineId) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    machineId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
}

function signHeaders(keys, { method, path, timestamp, nonce, body = '' }) {
  const canonical = canonicalString({ method, path, timestamp, nonce, body });
  const hex = edSign(null, Buffer.from(canonical, 'utf8'), keys.privateKey).toString('hex');
  return {
    'x-w2m-machine': keys.machineId,
    'x-w2m-timestamp': String(timestamp),
    'x-w2m-nonce': nonce,
    'x-w2m-signature': `v1=${hex}`,
  };
}

function makeAuth({ member, operator, revoked = new Set(), requireOperator = false, nowSec = NOW_SEC } = {}) {
  const members = {
    getPublicKey: (id) => (revoked.has(id) ? null : member && id === member.machineId ? member.publicKeyPem : null),
    isRevoked: (id) => revoked.has(id),
  };
  const operatorKeys = {
    getOperatorPublicKey: (id) => (operator && id === operator.machineId ? operator.publicKeyPem : null),
    isRevoked: () => false,
  };
  const nonces = createNonceCache();
  const auth = createSignatureAuth({
    members,
    operatorKeys,
    nonces,
    fleetId: 'fleet-test',
    now: () => nowSec * 1000,
    requireSignature: true,
  });
  return { auth, nonces, requireOperator };
}

const baseRequest = (headers, overrides = {}) => ({
  headers,
  method: 'POST',
  path: '/v1/projects',
  body: '{"a":1}',
  ...overrides,
});

describe('canonical string reuse', () => {
  it('delegates to the shared canonicalString instead of rehashing the body', () => {
    const input = { method: 'get', path: '/v1/projects?b=2&a=1', timestamp: NOW_SEC, nonce: 'n'.repeat(16), body: '{"a":1}' };
    assert.equal(canonicalRequestString(input), canonicalString(input));
  });

  it('pins the empty-body digest to the zero-key HMAC value b613679a…, not sha256("")', () => {
    const canonical = canonicalRequestString({ method: 'GET', path: '/', timestamp: 1, nonce: 'n'.repeat(16), body: '' });
    const bodyHash = canonical.split('\n').at(-1);
    assert.equal(bodyHash, 'b613679a0814d9ec772f95d778c35fc5ff1697c493715653c6c712144292c5ad');
    assert.notEqual(bodyHash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('canonicalizes query parameters by key order, dropping order differences', () => {
    const a = canonicalizePathname('/v1/projects', new URLSearchParams('b=2&a=1'));
    const b = canonicalizePathname('/v1/projects', new URLSearchParams('a=1&b=2'));
    assert.equal(a, '/v1/projects?a=1&b=2');
    assert.equal(a, b);
    assert.equal(canonicalizePathname('/v1/projects', new URLSearchParams('')), '/v1/projects');
  });
});

describe('positive round trips', () => {
  it('T1: a member signature verifies and the nonce is recorded', () => {
    const member = makeKeyPair('machine-0001');
    const { auth, nonces } = makeAuth({ member });
    const headers = signHeaders(member, { method: 'POST', path: '/v1/projects', timestamp: NOW_SEC, nonce: 'nonce-0001aaaa', body: '{"a":1}' });

    const result = auth.verifyRequest(baseRequest(headers));
    assert.equal(result.ok, true, result.error);
    assert.equal(result.actor.actor_kind, 'member');
    assert.equal(result.actor.actor_id, member.machineId);
    assert.equal(result.actor.machine_id, member.machineId);
    assert.equal(result.actor.fleet_id, 'fleet-test');
    assert.equal(typeof result.actor.public_key_fingerprint, 'string');
    assert.equal(result.nonce, 'nonce-0001aaaa');
    assert.equal(nonces.size, 1);
  });

  it('T14: an empty-body signature verifies', () => {
    const member = makeKeyPair('machine-0002');
    const { auth } = makeAuth({ member });
    const headers = signHeaders(member, { method: 'POST', path: '/v1/projects', timestamp: NOW_SEC, nonce: 'nonce-0002bbbb', body: '' });

    const result = auth.verifyRequest(baseRequest(headers, { body: '' }));
    assert.equal(result.ok, true, result.error);
  });

  it('T15: a reordered query verifies after canonicalization', () => {
    const member = makeKeyPair('machine-0003');
    const { auth } = makeAuth({ member });
    const signedPath = canonicalizePathname('/v1/projects', new URLSearchParams('b=2&a=1'));
    const headers = signHeaders(member, { method: 'GET', path: signedPath, timestamp: NOW_SEC, nonce: 'nonce-0003cccc', body: '' });

    const verifiedPath = canonicalizePathname('/v1/projects', new URLSearchParams('a=1&b=2'));
    const result = auth.verifyRequest({ headers, method: 'GET', path: verifiedPath, body: '' });
    assert.equal(result.ok, true, result.error);
  });

  it('T19: an operator signature verifies with machine_id null', () => {
    const operator = makeKeyPair('operator-key-01');
    const { auth } = makeAuth({ operator });
    const headers = signHeaders(operator, { method: 'POST', path: '/v1/task', timestamp: NOW_SEC, nonce: 'nonce-op-000001', body: '{"a":1}' });

    const result = auth.verifyRequest(baseRequest(headers, { path: '/v1/task' }));
    assert.equal(result.ok, true, result.error);
    assert.equal(result.actor.actor_kind, 'operator');
    assert.equal(result.actor.actor_id, 'operator-key-01');
    assert.equal(result.actor.machine_id, null);
  });
});

describe('clock window boundary', () => {
  it('T4: skew exactly 120 s passes (closed interval)', () => {
    const member = makeKeyPair('machine-0004');
    const { auth } = makeAuth({ member });
    const headers = signHeaders(member, { method: 'POST', path: '/v1/projects', timestamp: NOW_SEC - 120, nonce: 'nonce-0004dddd', body: '{"a":1}' });
    const result = auth.verifyRequest(baseRequest(headers));
    assert.equal(result.ok, true, result.error);
  });

  it('T5: skew 121 s is rejected with SIGNATURE_SKEW', () => {
    const member = makeKeyPair('machine-0005');
    const { auth } = makeAuth({ member });
    const headers = signHeaders(member, { method: 'POST', path: '/v1/projects', timestamp: NOW_SEC - 121, nonce: 'nonce-0005eeee', body: '{"a":1}' });
    const result = auth.verifyRequest(baseRequest(headers));
    assert.equal(result.ok, false);
    assert.equal(result.status, 401);
    assert.equal(result.code, AUTH_FAILURE_CODES.SIGNATURE_SKEW);
  });
});

describe('failure codes', () => {
  it('T2: no signature headers → SIGNATURE_REQUIRED', () => {
    const { auth } = makeAuth({});
    const result = auth.verifyRequest(baseRequest({}));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.SIGNATURE_REQUIRED);
  });

  it('T3: partial signature headers → SIGNATURE_INCOMPLETE', () => {
    const { auth } = makeAuth({});
    const result = auth.verifyRequest(baseRequest({ 'x-w2m-signature': 'v1=abcdef' }));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.SIGNATURE_INCOMPLETE);
  });

  it('SIGNATURE_MALFORMED when the signature is not v1=<hex>', () => {
    const { auth } = makeAuth({});
    const headers = {
      'x-w2m-machine': 'machine-x',
      'x-w2m-timestamp': String(NOW_SEC),
      'x-w2m-nonce': 'nonce-malformed-01',
      'x-w2m-signature': 'not-a-signature',
    };
    const result = auth.verifyRequest(baseRequest(headers));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.SIGNATURE_MALFORMED);
  });

  it('SIGNATURE_VERSION_UNSUPPORTED for a non-v1 version', () => {
    const { auth } = makeAuth({});
    const headers = {
      'x-w2m-machine': 'machine-x',
      'x-w2m-timestamp': String(NOW_SEC),
      'x-w2m-nonce': 'nonce-version-001',
      'x-w2m-signature': `v9=${'a'.repeat(64)}`,
    };
    const result = auth.verifyRequest(baseRequest(headers));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.SIGNATURE_VERSION_UNSUPPORTED);
  });

  it('SIGNATURE_BAD_TIMESTAMP for a non-numeric timestamp', () => {
    const { auth } = makeAuth({});
    const headers = {
      'x-w2m-machine': 'machine-x',
      'x-w2m-timestamp': 'abc',
      'x-w2m-nonce': 'nonce-ts-bad-0001',
      'x-w2m-signature': `v1=${'a'.repeat(64)}`,
    };
    const result = auth.verifyRequest(baseRequest(headers));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.SIGNATURE_BAD_TIMESTAMP);
  });

  it('SIGNATURE_BAD_NONCE for a nonce shorter than 8 characters', () => {
    const { auth } = makeAuth({});
    const headers = {
      'x-w2m-machine': 'machine-x',
      'x-w2m-timestamp': String(NOW_SEC),
      'x-w2m-nonce': 'short',
      'x-w2m-signature': `v1=${'a'.repeat(64)}`,
    };
    const result = auth.verifyRequest(baseRequest(headers));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.SIGNATURE_BAD_NONCE);
  });

  it('T10: unknown machine / no public key → KEY_UNKNOWN', () => {
    const member = makeKeyPair('machine-known');
    const { auth } = makeAuth({ member });
    const headers = signHeaders(member, { method: 'POST', path: '/v1/projects', timestamp: NOW_SEC, nonce: 'nonce-unknown-01', body: '{"a":1}' });
    const result = auth.verifyRequest(baseRequest({ ...headers, 'x-w2m-machine': 'machine-nobody' }));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.KEY_UNKNOWN);
  });

  it('T11: a revoked public key → KEY_REVOKED', () => {
    const member = makeKeyPair('machine-revoked');
    const { auth } = makeAuth({ member, revoked: new Set([member.machineId]) });
    const headers = signHeaders(member, { method: 'POST', path: '/v1/projects', timestamp: NOW_SEC, nonce: 'nonce-revoked-01', body: '{"a":1}' });
    const result = auth.verifyRequest(baseRequest(headers));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.KEY_REVOKED);
  });

  it('T6: a tampered body → SIGNATURE_BAD', () => {
    const member = makeKeyPair('machine-0006');
    const { auth } = makeAuth({ member });
    const headers = signHeaders(member, { method: 'POST', path: '/v1/projects', timestamp: NOW_SEC, nonce: 'nonce-body-00001', body: '{"a":1}' });
    const result = auth.verifyRequest(baseRequest(headers, { body: '{"a":2}' }));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.SIGNATURE_BAD);
  });

  it('T7: a tampered path → SIGNATURE_BAD', () => {
    const member = makeKeyPair('machine-0007');
    const { auth } = makeAuth({ member });
    const headers = signHeaders(member, { method: 'POST', path: '/v1/projects', timestamp: NOW_SEC, nonce: 'nonce-path-000001', body: '{"a":1}' });
    const result = auth.verifyRequest(baseRequest(headers, { path: '/v1/task' }));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.SIGNATURE_BAD);
  });

  it('T8: a tampered method → SIGNATURE_BAD', () => {
    const member = makeKeyPair('machine-0008');
    const { auth } = makeAuth({ member });
    const headers = signHeaders(member, { method: 'POST', path: '/v1/projects', timestamp: NOW_SEC, nonce: 'nonce-method-0001', body: '{"a":1}' });
    const result = auth.verifyRequest(baseRequest(headers, { method: 'GET' }));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.SIGNATURE_BAD);
  });

  it('SIGNATURE_BAD for a signature from a different key over the known identity', () => {
    const member = makeKeyPair('machine-0009');
    const impostor = makeKeyPair('machine-impostor');
    const { auth } = makeAuth({ member });
    const headers = signHeaders(impostor, { method: 'POST', path: '/v1/projects', timestamp: NOW_SEC, nonce: 'nonce-otherkey-1', body: '{"a":1}' });
    // The identity header claims the registered member, but the private key is the impostor's.
    headers['x-w2m-machine'] = member.machineId;
    const result = auth.verifyRequest(baseRequest(headers));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.SIGNATURE_BAD);
  });

  it('T9: a replayed nonce → SIGNATURE_REPLAY, and the table does not grow', () => {
    const member = makeKeyPair('machine-0010');
    const { auth, nonces } = makeAuth({ member });
    const headers = signHeaders(member, { method: 'POST', path: '/v1/projects', timestamp: NOW_SEC, nonce: 'nonce-replay-0001', body: '{"a":1}' });

    const first = auth.verifyRequest(baseRequest(headers));
    assert.equal(first.ok, true, first.error);
    assert.equal(nonces.size, 1);

    const second = auth.verifyRequest(baseRequest(headers));
    assert.equal(second.ok, false);
    assert.equal(second.code, AUTH_FAILURE_CODES.SIGNATURE_REPLAY);
    assert.equal(nonces.size, 1);
  });

  it('T16: a member signature on an operator action → OPERATOR_REQUIRED', () => {
    const member = makeKeyPair('machine-0011');
    const { auth } = makeAuth({ member });
    const headers = signHeaders(member, { method: 'POST', path: '/v1/task', timestamp: NOW_SEC, nonce: 'nonce-opreq-001', body: '{"a":1}' });
    const result = auth.verifyRequest(baseRequest(headers, { path: '/v1/task', requireOperator: true }));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.OPERATOR_REQUIRED);
  });

  it('T18: a legacy bearer → BEARER_TOKEN_RETIRED, no token-table lookup', () => {
    const { auth } = makeAuth({});
    const result = auth.verifyRequest(baseRequest({ authorization: 'Bearer old-legacy-token-1234567890' }));
    assert.equal(result.ok, false);
    assert.equal(result.code, AUTH_FAILURE_CODES.BEARER_TOKEN_RETIRED);
  });
});
