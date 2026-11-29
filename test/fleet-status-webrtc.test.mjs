import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { readP2PStatus } from '../src/plugin/tools/fleet.mjs';
import { releaseSharedWebRtcPool, setSharedWebRtcPool } from '../src/plugin/webrtc-pool-registry.mjs';

function runtime() {
  return {
    machineId: 'test-machine',
    devicePath: 'C:/tmp/device.json',
    identityError: null,
    node: null,
    inboxDir: null,
    encryption: {
      enabled: false,
      public_key: null,
      error: null,
      peers_known: 0,
      handshakes: 0,
      encrypted_channels: 0,
      plaintext_channels: 0,
      refused: 0,
      refusals: [],
    },
    events: {
      results: 0,
      frames: 0,
      refused: [],
      last_at: null,
      inbox_path: null,
      mode_honoured: false,
    },
    error: null,
    reason: null,
    start: null,
  };
}

describe('w2m_status p2p.webrtc reads the shared pool', () => {
  it('clears the stale signalUrl reason when a shared pool is ready', async () => {
    const pool = {
      send() {},
      diagnostics() {
        return {
          ok: true,
          name: 'webrtc-v1-pool',
          signal_url: 'ws://example.test/w2m/webrtc?token=secret',
          signal_token: '<redacted>',
          peer_count: 1,
          peers: [{ peer: 'peer-a', state: 'ready' }],
        };
      },
    };
    const published = setSharedWebRtcPool(pool, { owner: 'fleet-status-test' });
    assert.equal(published.ok, true);
    try {
      const status = await readP2PStatus(
        { webrtc: { enabled: false, buildable: false, reason: 'webrtc.signalUrl (or W2M_WEBRTC_SIGNAL_URL) is not set' } },
        runtime(),
      );
      assert.equal(status.webrtc.buildable, true);
      assert.equal(status.webrtc.enabled, true);
      assert.equal(status.webrtc.reason, null);
      assert.equal(status.webrtc.signal_url, 'ws://example.test/w2m/webrtc?token=<redacted>');
      assert.equal(status.webrtc.shared_pool.signal_token, '<redacted>');
      assert.equal(status.webrtc.shared_pool.peer_count, 1);
    } finally {
      releaseSharedWebRtcPool('fleet-status-test', pool);
    }
  });

  it('keeps the configured reason when no shared pool is published', async () => {
    const status = await readP2PStatus(
      { webrtc: { enabled: false, buildable: false, reason: 'webrtc.signalUrl (or W2M_WEBRTC_SIGNAL_URL) is not set' } },
      runtime(),
    );
    assert.equal(status.webrtc.buildable, false);
    assert.equal(status.webrtc.reason, 'webrtc.signalUrl (or W2M_WEBRTC_SIGNAL_URL) is not set');
    assert.equal(status.webrtc.shared_pool, null);
  });
});
