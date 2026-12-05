/**
 * Control-plane rendezvous (`pair-rendezvous.mjs`) and its pool wiring:
 *
 *  - the passive side learns to dial through a verified invite;
 *  - a tampered / addressed-to-other / expired / unknown-peer invite is refused by named code and
 *    never pulls the machine into a room;
 *  - an explicit decline fails the pair fast, instead of waiting out the 20 s `peerTimeoutMs`;
 *  - the invite envelope carries no forbidden data-plane key and fits the 16 KiB control cap.
 *
 * The relay below is an in-memory `PeerInviteStore` behind the same `{ok,json,error}` envelope the
 * real relay returns; no network is touched.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  RENDEZVOUS_CODE,
  RENDEZVOUS_PROTOCOL,
  createInviteClient,
  verifyInvite,
  validateInviteControlShape,
  forbiddenKeysIn,
  localPairRoom,
  localPairRole,
} from '../src/agent/webrtc/pair-rendezvous.mjs';
import { PeerInviteStore } from '../src/relay/state/peer-invites.mjs';
import {
  WEBRTC_POOL_CODE,
  WebRtcTransportPool,
  pairRole,
  pairRoom,
} from '../src/agent/webrtc/pool.mjs';
import { MAX_CONTROL_BYTES, FORBIDDEN_DATA_KEYS } from '../src/util/redline-core.mjs';

function makeRelay(store, selfId) {
  const getJson = async (path) => {
    if (path === '/v1/peer/invites') {
      return { ok: true, json: { invites: store.listFor(selfId) } };
    }
    const statusMatch = /^\/v1\/peer\/invite\/([^/]+)\/status$/.exec(path);
    if (statusMatch !== null) {
      const status = store.status(statusMatch[1]);
      if (status === null) return { ok: false, status: 404, error: 'INVITE_NOT_FOUND' };
      return { ok: true, json: { invite: { id: statusMatch[1], ...status } } };
    }
    return { ok: false, status: 404, error: 'not found' };
  };

  const postJson = async (path, body = {}) => {
    if (path === '/v1/peer/invite') {
      try {
        const invite = store.issue({
          from: selfId,
          to: body.to,
          room: body.room,
          host: body.host,
          protocol: body.protocol,
          ttlMs: body.ttl_ms,
        });
        return { ok: true, json: { invite } };
      } catch (error) {
        return { ok: false, status: 400, error: error.code ?? 'INVITE_REFUSED' };
      }
    }
    const acceptMatch = /^\/v1\/peer\/invite\/([^/]+)\/accept$/.exec(path);
    if (acceptMatch !== null) {
      const accepted = store.accept(acceptMatch[1], selfId);
      if (accepted === null) return { ok: false, status: 404, error: 'INVITE_NOT_FOUND' };
      return { ok: true, json: { invite: accepted } };
    }
    const declineMatch = /^\/v1\/peer\/invite\/([^/]+)\/decline$/.exec(path);
    if (declineMatch !== null) {
      const declined = store.decline(declineMatch[1], selfId, body.reason);
      if (declined === null) return { ok: false, status: 404, error: 'INVITE_NOT_FOUND' };
      return { ok: true, json: { invite: declined } };
    }
    return { ok: false, status: 404, error: 'not found' };
  };

  return { getJson, postJson };
}

function makeStubInviteClient(outcome) {
  return {
    machineId: 'machine-a',
    async offer(peer) {
      return {
        ok: true,
        invite: {
          id: 'invite-stub-1',
          from: 'machine-a',
          to: peer,
          room: pairRoom('machine-a', peer),
          host: pairRole('machine-a', peer),
          protocol: RENDEZVOUS_PROTOCOL,
        },
      };
    },
    async waitAccepted() {
      if (outcome === 'declined') {
        return { ok: false, code: RENDEZVOUS_CODE.DECLINED, reason: 'WEBRTC_INVITE_UNKNOWN_PEER' };
      }
      return { ok: false, code: RENDEZVOUS_CODE.WAIT_TIMEOUT, detail: 'probe timed out' };
    },
    start() {},
    stop() {},
  };
}

function fakeTransportFactory() {
  return {
    ok: true,
    transport: {
      name: 'webrtc-v1',
      async start() {
        return { ok: true };
      },
      async stop() {
        return { ok: true };
      },
      async send() {
        return { ok: true };
      },
      onMessage() {
        return () => {};
      },
      paths() {
        return [];
      },
      diagnostics() {
        return { state: 'ready', path: { verdict: 'direct' } };
      },
    },
  };
}

describe('pair rendezvous', () => {
  it('offers, the passive side verifies and accepts, and the active side sees accepted', async () => {
    const now = 1_000_000;
    const store = new PeerInviteStore({ nowMs: () => now });
    const relayA = makeRelay(store, 'machine-a');
    const relayB = makeRelay(store, 'machine-b');
    const clientA = createInviteClient({
      machineId: 'machine-a',
      getJson: relayA.getJson,
      postJson: relayA.postJson,
      knownPeers: new Set(['machine-b']),
      now: () => now,
      sleep: async () => {},
    });
    const clientB = createInviteClient({
      machineId: 'machine-b',
      getJson: relayB.getJson,
      postJson: relayB.postJson,
      knownPeers: new Set(['machine-a']),
      now: () => now,
      sleep: async () => {},
    });

    const offer = await clientA.offer('machine-b');
    assert.equal(offer.ok, true, JSON.stringify(offer));

    const polled = await clientB.pollOnce();
    assert.equal(polled.accepted.length, 1);
    assert.equal(polled.declined.length, 0);
    assert.equal(polled.accepted[0].from, 'machine-a');

    const accepted = await clientA.waitAccepted(offer.invite.id, { timeoutMs: 1_000, intervalMs: 1 });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
  });

  it('refuses a tampered room, wrong target, self invite, unknown peer, bad protocol, role mismatch and expiry', async () => {
    let now = 1_000_000;
    const store = new PeerInviteStore({ nowMs: () => now });
    const base = store.issue({
      from: 'machine-a',
      to: 'machine-b',
      room: localPairRoom('machine-a', 'machine-b'),
      host: localPairRole('machine-a', 'machine-b'),
      protocol: RENDEZVOUS_PROTOCOL,
    });

    const check = (mutate, expectedCode) => {
      const invite = { ...base };
      mutate(invite);
      const result = verifyInvite(invite, {
        selfId: 'machine-b',
        knownPeers: new Set(['machine-a']),
        now: () => now,
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, expectedCode, `${expectedCode}: ${result.detail}`);
    };

    check((invite) => { invite.to = 'machine-c'; }, RENDEZVOUS_CODE.NOT_FOR_SELF);
    check((invite) => { invite.from = 'machine-b'; }, RENDEZVOUS_CODE.SELF_INVITE);
    check((invite) => { invite.room = 'w2m-pair-000000000000000000000000'; }, RENDEZVOUS_CODE.ROOM_MISMATCH);
    check((invite) => { invite.host = invite.host === 'host' ? 'client' : 'host'; }, RENDEZVOUS_CODE.ROLE_MISMATCH);
    check((invite) => { invite.protocol = 'w2m-webrtc/99'; }, RENDEZVOUS_CODE.BAD_PROTOCOL);

    const unknown = verifyInvite(base, { selfId: 'machine-b', knownPeers: new Set([]), now: () => now });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, RENDEZVOUS_CODE.UNKNOWN_PEER);

    now += 60_000;
    const expired = verifyInvite(base, { selfId: 'machine-b', knownPeers: new Set(['machine-a']), now: () => now });
    assert.equal(expired.ok, false);
    assert.equal(expired.code, RENDEZVOUS_CODE.EXPIRED);
  });

  it('a second accept of the settled invite is a replay and returns null', () => {
    const store = new PeerInviteStore();
    const invite = store.issue({
      from: 'machine-a',
      to: 'machine-b',
      room: localPairRoom('machine-a', 'machine-b'),
      host: localPairRole('machine-a', 'machine-b'),
      protocol: RENDEZVOUS_PROTOCOL,
    });
    assert.equal(store.accept(invite.id, 'machine-b') !== null, true);
    assert.equal(store.accept(invite.id, 'machine-b'), null);
  });

  it('the invite envelope has no forbidden data-plane key and fits the 16 KiB control cap', () => {
    const store = new PeerInviteStore();
    const invite = store.issue({
      from: 'machine-a',
      to: 'machine-b',
      room: localPairRoom('machine-a', 'machine-b'),
      host: localPairRole('machine-a', 'machine-b'),
      protocol: RENDEZVOUS_PROTOCOL,
    });

    const shape = validateInviteControlShape(invite);
    assert.equal(shape.ok, true, JSON.stringify(shape));
    assert.deepEqual(forbiddenKeysIn(invite), []);

    const bytes = Buffer.byteLength(JSON.stringify(invite), 'utf8');
    assert.ok(bytes <= MAX_CONTROL_BYTES, `envelope ${bytes} B exceeds ${MAX_CONTROL_BYTES} B`);

    for (const forbidden of FORBIDDEN_DATA_KEYS) {
      assert.equal(Object.prototype.hasOwnProperty.call(invite, forbidden), false, `forbidden key leaked: ${forbidden}`);
    }
    // The signal server token lives only on this machine's socket, never in the invite body.
    assert.equal('token' in invite, false);
  });

  it('a declined invite fails the pair fast with a named code, not a 20 s peer timeout', async () => {
    const pool = new WebRtcTransportPool({
      machineId: 'machine-a',
      signalUrl: 'ws://127.0.0.1:9/signal',
      resolvePeerKey: async () => ({ key: 'peer-public-key', error: null, source: 'test' }),
      inviteClient: makeStubInviteClient('declined'),
      transportFactory: fakeTransportFactory,
      startAttempts: 1,
      inviteAckTimeoutMs: 100,
      peerTimeoutMs: 20_000,
    });

    const startedAt = Date.now();
    const result = await pool.ensure('machine-b');
    const elapsed = Date.now() - startedAt;

    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, WEBRTC_POOL_CODE.INVITE_DECLINED);
    assert.match(result.detail, /^WEBRTC_INVITE_UNKNOWN_PEER/);
    // Far below the 20 s peer timeout: the decline is a probe answer, not a socket wait.
    assert.ok(elapsed < 1_000, `elapsed ${elapsed} ms should be fast`);

    const status = pool.peerStatus('machine-b');
    assert.equal(status.invite_state, 'declined');
    assert.equal(status.invite_reason, 'WEBRTC_INVITE_UNKNOWN_PEER');
    await pool.stop();
  });

  it('an invite probe timeout falls back to the transport outcome instead of failing the pair', async () => {
    const pool = new WebRtcTransportPool({
      machineId: 'machine-a',
      signalUrl: 'ws://127.0.0.1:9/signal',
      resolvePeerKey: async () => ({ key: 'peer-public-key', error: null, source: 'test' }),
      inviteClient: makeStubInviteClient('timeout'),
      transportFactory: fakeTransportFactory,
      startAttempts: 1,
      inviteAckTimeoutMs: 100,
    });

    const result = await pool.ensure('machine-b');
    assert.equal(result.ok, true, JSON.stringify(result));
    const status = pool.peerStatus('machine-b');
    assert.equal(status.invite_state, 'pending');
    await pool.stop();
  });
});
