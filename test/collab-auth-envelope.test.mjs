/**
 * W1 服务端身份链 —— 身份信封 / Actor / 公钥指纹 / 登记测试（§3.5 / §3.6 / §3.7）。
 *
 * Pure function-level tests. Key pairs are generated in memory; nothing private is persisted.
 */

import { describe, it } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import assert from 'node:assert/strict';

import {
  parseIdentityHeaders,
  publicKeyFingerprint,
  buildActor,
  registerOperatorKey,
  bindMemberPublicKey,
  MACHINE_HEADER,
  TIMESTAMP_HEADER,
  NONCE_HEADER,
  SIGNATURE_HEADER,
  CLIENT_VERSION_HEADER,
} from '../src/relay/auth/envelope.mjs';

function makeEd25519() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

describe('parseIdentityHeaders', () => {
  it('parses all identity headers, including the standalone client-version header', () => {
    const headers = {
      [MACHINE_HEADER]: 'machine-0001',
      [TIMESTAMP_HEADER]: '1700000000',
      [NONCE_HEADER]: 'nonce-parse-0001',
      [SIGNATURE_HEADER]: 'v1=abcd',
      [CLIENT_VERSION_HEADER]: '3.9.2',
    };
    const parsed = parseIdentityHeaders(headers);
    assert.deepEqual(parsed, {
      machineId: 'machine-0001',
      timestampSec: 1700000000,
      nonce: 'nonce-parse-0001',
      signature: 'v1=abcd',
      clientVersion: '3.9.2',
    });
  });

  it('returns nulls for absent or non-conforming fields, without throwing', () => {
    const parsed = parseIdentityHeaders({
      [TIMESTAMP_HEADER]: 'not-a-number',
      [NONCE_HEADER]: '   ',
    });
    assert.deepEqual(parsed, {
      machineId: null,
      timestampSec: null,
      nonce: null,
      signature: null,
      clientVersion: null,
    });
  });

  it('reads headers case-insensitively, like Node delivers them', () => {
    const headers = Object.fromEntries(
      Object.entries({
        [MACHINE_HEADER]: 'machine-upper',
        [TIMESTAMP_HEADER]: '1700000000',
        [NONCE_HEADER]: 'nonce-upper-0001',
        [SIGNATURE_HEADER]: 'v1=abcd',
      }).map(([k, v]) => [k.toUpperCase(), v]),
    );
    const parsed = parseIdentityHeaders(headers);
    assert.equal(parsed.machineId, 'machine-upper');
    assert.equal(parsed.timestampSec, 1700000000);
  });

  it('does not gate on client_version: the header is only passed through', () => {
    const parsed = parseIdentityHeaders({ [CLIENT_VERSION_HEADER]: '0.0.1-legacy' });
    assert.equal(parsed.clientVersion, '0.0.1-legacy');
  });
});

describe('publicKeyFingerprint', () => {
  it('returns a stable 12-hex fingerprint for an ed25519 SPKI public key', () => {
    const { publicKeyPem } = makeEd25519();
    const fp = publicKeyFingerprint(publicKeyPem);
    assert.match(fp, /^[0-9a-f]{12}$/);
    assert.equal(fp, publicKeyFingerprint(publicKeyPem));
  });

  it('rejects a private-key-shaped PEM', () => {
    const { privateKeyPem } = makeEd25519();
    assert.equal(publicKeyFingerprint(privateKeyPem), null);
  });

  it('rejects garbage and non-ed25519 keys', () => {
    assert.equal(publicKeyFingerprint('not a pem'), null);
    assert.equal(publicKeyFingerprint(''), null);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    assert.equal(publicKeyFingerprint(rsaPem), null);
  });
});

describe('buildActor', () => {
  it('builds a member actor with machine_id set', () => {
    const { publicKeyPem } = makeEd25519();
    const actor = buildActor({
      actorId: 'machine-0001',
      actorKind: 'member',
      fleetId: 'fleet-test',
      machineId: 'machine-0001',
      publicKeyPem,
    });
    assert.deepEqual(actor, {
      actor_id: 'machine-0001',
      actor_kind: 'member',
      fleet_id: 'fleet-test',
      machine_id: 'machine-0001',
      public_key_fingerprint: publicKeyFingerprint(publicKeyPem),
    });
  });

  it('builds an operator actor with machine_id null', () => {
    const { publicKeyPem } = makeEd25519();
    const actor = buildActor({
      actorId: 'operator-key-01',
      actorKind: 'operator',
      fleetId: null,
      machineId: null,
      publicKeyPem,
    });
    assert.equal(actor.actor_kind, 'operator');
    assert.equal(actor.machine_id, null);
  });

  it('throws on an unusable public key rather than emitting a null fingerprint', () => {
    assert.throws(() => buildActor({
      actorId: 'x',
      actorKind: 'member',
      fleetId: null,
      machineId: 'x',
      publicKeyPem: 'garbage',
    }), /ed25519/);
  });
});

describe('registerOperatorKey', () => {
  it('T20-shape: registers a valid ed25519 public key and records the ledger event', () => {
    const { publicKeyPem } = makeEd25519();
    const state = { operatorKeys: new Map() };
    const events = [];
    state._ledger = (event) => events.push(event);

    const result = registerOperatorKey(state, { keyId: 'operator-key-01', publicKeyPem });
    assert.equal(result.ok, true);
    assert.equal(result.keyId, 'operator-key-01');
    const record = state.operatorKeys.get('operator-key-01');
    assert.equal(record.public_key_pem, publicKeyPem);
    assert.match(record.created_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'operator.key.registered');
  });

  it('rejects a private-key PEM with BAD_PUBLIC_KEY and does not write the table', () => {
    const { privateKeyPem } = makeEd25519();
    const state = { operatorKeys: new Map() };
    const result = registerOperatorKey(state, { keyId: 'operator-key-bad', publicKeyPem: privateKeyPem });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BAD_PUBLIC_KEY');
    assert.equal(state.operatorKeys.size, 0);
  });

  it('rejects garbage and non-ed25519 keys with BAD_PUBLIC_KEY', () => {
    const state = { operatorKeys: new Map() };
    assert.equal(registerOperatorKey(state, { keyId: 'k1', publicKeyPem: 'nope' }).code, 'BAD_PUBLIC_KEY');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    assert.equal(registerOperatorKey(state, { keyId: 'k2', publicKeyPem: rsaPem }).code, 'BAD_PUBLIC_KEY');
    assert.equal(state.operatorKeys.size, 0);
  });

  it('rejects a missing key id with BAD_REQUEST', () => {
    const { publicKeyPem } = makeEd25519();
    const state = { operatorKeys: new Map() };
    const result = registerOperatorKey(state, { keyId: '', publicKeyPem });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BAD_REQUEST');
  });
});

describe('bindMemberPublicKey', () => {
  it('rejects a bad public key before consuming the challenge', () => {
    const state = { members: new Map() };
    let consumeCalled = false;
    const challenges = { consume: () => { consumeCalled = true; return { ok: true, fingerprint: 'fp' }; } };
    const result = bindMemberPublicKey(state, challenges, {
      machine_id: 'machine-0001',
      public_key: 'garbage',
      challenge_id: 'ch-1',
      signature: 'sig-1',
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BAD_PUBLIC_KEY');
    assert.equal(consumeCalled, false);
    assert.equal(state.members.size, 0);
  });

  it('rejects a private-key-shaped public key', () => {
    const { privateKeyPem } = makeEd25519();
    const state = { members: new Map() };
    const challenges = { consume: () => ({ ok: true, fingerprint: 'fp' }) };
    const result = bindMemberPublicKey(state, challenges, {
      machine_id: 'machine-0002',
      public_key: privateKeyPem,
      challenge_id: 'ch-2',
      signature: 'sig-2',
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BAD_PUBLIC_KEY');
  });

  it('passes through the challenge failure code', () => {
    const { publicKeyPem } = makeEd25519();
    const state = { members: new Map() };
    const challenges = { consume: () => ({ ok: false, code: 'CHALLENGE_INVALID' }) };
    const result = bindMemberPublicKey(state, challenges, {
      machine_id: 'machine-0003',
      public_key: publicKeyPem,
      challenge_id: 'ch-3',
      signature: 'sig-3',
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CHALLENGE_INVALID');
    assert.equal(state.members.size, 0);
  });

  it('writes the member record after a successful challenge consumption', () => {
    const { publicKeyPem } = makeEd25519();
    const state = { members: new Map() };
    const challenges = { consume: () => ({ ok: true, fingerprint: 'fp-0001' }) };
    const result = bindMemberPublicKey(state, challenges, {
      machine_id: 'machine-0004',
      public_key: publicKeyPem,
      challenge_id: 'ch-4',
      signature: 'sig-4',
    });
    assert.equal(result.ok, true);
    assert.equal(result.machine_id, 'machine-0004');
    const record = state.members.get('machine-0004');
    assert.equal(record.public_key, publicKeyPem);
    assert.match(record.public_key_fingerprint, /^[0-9a-f]{12}$/);
    assert.ok(record.added_at_ms > 0);
  });

  it('does not silently overwrite an existing binding with a different key', () => {
    const first = makeEd25519();
    const second = makeEd25519();
    const state = { members: new Map() };
    const challenges = { consume: () => ({ ok: true, fingerprint: 'fp' }) };
    bindMemberPublicKey(state, challenges, {
      machine_id: 'machine-0005',
      public_key: first.publicKeyPem,
      challenge_id: 'ch-5',
      signature: 'sig-5',
    });
    const result = bindMemberPublicKey(state, challenges, {
      machine_id: 'machine-0005',
      public_key: second.publicKeyPem,
      challenge_id: 'ch-6',
      signature: 'sig-6',
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'KEY_MISMATCH');
    assert.equal(state.members.get('machine-0005').public_key, first.publicKeyPem);
  });

  it('rejects a malformed binding request with BAD_REQUEST', () => {
    const state = { members: new Map() };
    const challenges = { consume: () => ({ ok: true }) };
    const result = bindMemberPublicKey(state, challenges, { machine_id: '', public_key: 'x', challenge_id: 'ch', signature: 'sig' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BAD_REQUEST');
  });
});
