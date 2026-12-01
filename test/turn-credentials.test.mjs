import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import {
  createTurnCredentialIssuer,
  DEFAULT_TURN_TTL_SECONDS,
  isIssuedTurnCredential,
  TURN_CREDENTIAL_CODE,
} from '../src/relay/turn-credentials.mjs';

test('mints a coturn REST credential with an expiry-prefixed username', () => {
  const issuer = createTurnCredentialIssuer({
    urls: ['turn:turn.example.test:3479?transport=udp'],
    secret: 'shared-secret',
    ttlSeconds: 600,
    now: () => Date.parse('2026-12-02T00:00:00Z'),
  });
  assert.equal(issuer.ok, true);
  const issued = issuer.issue({ machineId: 'm-alpha' });
  assert.equal(issued.ok, true);
  assert.equal(isIssuedTurnCredential(issued), true);
  assert.equal(issued.expires_at_ms, Date.parse('2026-12-02T00:10:00Z'));
  assert.equal(issued.username, '1796170200:m-alpha');
  const expected = createHmac('sha1', 'shared-secret').update(issued.username).digest('base64');
  assert.equal(issued.credential, expected);
  assert.deepEqual(issued.urls, ['turn:turn.example.test:3479?transport=udp']);
  assert.equal(issued.ttl_seconds, 600);
});

test('the default TTL is one hour and the requested TTL is clamped, never trusted', () => {
  const issuer = createTurnCredentialIssuer({
    urls: 'turn:127.0.0.1:3479',
    secret: 's',
    now: () => 0,
  });
  assert.equal(issuer.ttl_seconds, DEFAULT_TURN_TTL_SECONDS);
  assert.equal(issuer.issue({ machineId: 'm' }).ttl_seconds, DEFAULT_TURN_TTL_SECONDS);
  assert.equal(issuer.issue({ machineId: 'm', ttlSeconds: 1 }).ttl_seconds, 60);
  assert.equal(issuer.issue({ machineId: 'm', ttlSeconds: 10_000_000 }).ttl_seconds, 86_400);
});

test('a missing secret or URL is a typed refusal, not an issuer with no credentials', () => {
  assert.deepEqual(createTurnCredentialIssuer({ urls: [], secret: 'x' }), {
    ok: false,
    code: TURN_CREDENTIAL_CODE.URLS_REQUIRED,
  });
  assert.deepEqual(createTurnCredentialIssuer({ urls: ['turn:127.0.0.1:3479'], secret: '' }), {
    ok: false,
    code: TURN_CREDENTIAL_CODE.SECRET_REQUIRED,
  });
  const issuer = createTurnCredentialIssuer({ urls: ['turn:127.0.0.1:3479'], secret: 'x' });
  assert.deepEqual(issuer.issue({ machineId: '  ' }), {
    ok: false,
    code: TURN_CREDENTIAL_CODE.BAD_MACHINE_ID,
  });
});

test('status describes the deployment without leaking the shared secret', () => {
  const issuer = createTurnCredentialIssuer({
    urls: ['turn:127.0.0.1:3479'],
    secret: 'never-print-me',
  });
  const description = issuer.describe();
  assert.deepEqual(description, {
    enabled: true,
    urls: ['turn:127.0.0.1:3479'],
    ttl_seconds: 3600,
    secret_configured: true,
  });
  assert.equal(JSON.stringify(description).includes('never-print-me'), false);
});
