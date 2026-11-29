/**
 * P2P peer residency: the small file that makes a pool survive a DSH restart.
 *
 * The WebRTC pool is process-local. `p2p_webrtc_start` pins the peers it actually prepared, `stop`
 * unpins the one it closed, and mount-time rehydration re-prepares what is still pinned. This is
 * state, not a credential: it holds machine ids and timestamps only — never keys, tokens or
 * addresses. Writes are best-effort and never throw into the mount path; a corrupt file is reported
 * as `corrupt: true` and treated as empty rather than taking the plugin down.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const RESIDENCY_VERSION = 1;
export const MAX_RESIDENCY_PEERS = 32;
export const DEFAULT_RESIDENCY_BASENAME = 'p2p-residency.json';

const MAX_ID_LENGTH = 160;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const iso = (ms) => new Date(ms).toISOString();

function emptyDocument() {
  return { v: RESIDENCY_VERSION, updated_at: null, peers: [] };
}

/** Coerce one stored peer row; anything malformed is dropped, not repaired into a guess. */
function normalizePeer(raw) {
  if (!isRecord(raw)) return null;
  const machineId = text(raw.machine_id);
  if (machineId === null || machineId.length > MAX_ID_LENGTH) return null;
  return {
    machine_id: machineId,
    pinned_at: typeof raw.pinned_at === 'string' ? raw.pinned_at : null,
    last_ok_at: typeof raw.last_ok_at === 'string' ? raw.last_ok_at : null,
    last_error: text(raw.last_error),
  };
}

/**
 * @param {{file: string, maxPeers?: number, now?: () => number}} options
 */
export function createResidencyStore(options = {}) {
  const file = typeof options.file === 'string' && options.file !== '' ? options.file : null;
  const maxPeers = Number.isFinite(Number(options.maxPeers))
    ? Math.max(1, Math.min(MAX_RESIDENCY_PEERS, Math.floor(Number(options.maxPeers))))
    : MAX_RESIDENCY_PEERS;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  let lastCorrupt = false;
  let lastWriteError = null;

  function read() {
    if (file === null) {
      lastCorrupt = false;
      return emptyDocument();
    }
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      lastCorrupt = false;
      return emptyDocument();
    }
    try {
      const parsed = JSON.parse(raw);
      if (!isRecord(parsed)) throw new Error('not an object');
      const peers = [];
      const seen = new Set();
      for (const row of Array.isArray(parsed.peers) ? parsed.peers : []) {
        const peer = normalizePeer(row);
        if (peer === null || seen.has(peer.machine_id)) continue;
        seen.add(peer.machine_id);
        peers.push(peer);
      }
      peers.sort((left, right) => String(left.pinned_at ?? '').localeCompare(String(right.pinned_at ?? '')));
      lastCorrupt = false;
      return {
        v: RESIDENCY_VERSION,
        updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : null,
        peers: peers.slice(0, maxPeers),
      };
    } catch {
      lastCorrupt = true;
      return emptyDocument();
    }
  }

  function write(document) {
    if (file === null) return { ok: false, code: 'P2P_RESIDENCY_UNAVAILABLE' };
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const body = JSON.stringify({ ...document, v: RESIDENCY_VERSION, updated_at: iso(now()) }, null, 2) + '\n';
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, body, { encoding: 'utf8', mode: 0o600 });
      renameSync(temp, file);
      lastWriteError = null;
      return { ok: true };
    } catch (error) {
      lastWriteError = error instanceof Error ? error.message : String(error);
      return { ok: false, code: 'P2P_RESIDENCY_WRITE_FAILED', detail: lastWriteError };
    }
  }

  function upsert(peer, patch) {
    const document = read();
    const at = iso(now());
    const existing = document.peers.find((row) => row.machine_id === peer);
    if (existing === undefined) {
      if (document.peers.length >= maxPeers) {
        return { ok: false, code: 'P2P_RESIDENCY_LIMIT', detail: { max: maxPeers, peer } };
      }
      document.peers.push({
        machine_id: peer,
        pinned_at: at,
        last_ok_at: patch.last_ok_at ?? null,
        last_error: patch.last_error ?? null,
      });
    } else {
      Object.assign(existing, patch, { machine_id: peer });
    }
    const saved = write(document);
    return saved.ok === true ? { ok: true, peer, count: document.peers.length } : saved;
  }

  function requirePeer(value) {
    const peer = text(value);
    if (peer === null || peer.length > MAX_ID_LENGTH) return { ok: false, code: 'P2P_RESIDENCY_PEER_INVALID' };
    return { ok: true, peer };
  }

  return {
    file,
    maxPeers,
    /** Pin a peer that was actually prepared; repeated pin preserves the first `pinned_at`. */
    pin(value) {
      const checked = requirePeer(value);
      if (checked.ok !== true) return checked;
      return upsert(checked.peer, { last_ok_at: iso(now()), last_error: null });
    },
    /** Record a successful rehydration without changing when the peer was pinned. */
    markOk(value) {
      const checked = requirePeer(value);
      if (checked.ok !== true) return checked;
      return upsert(checked.peer, { last_ok_at: iso(now()), last_error: null });
    },
    markError(value, error) {
      const checked = requirePeer(value);
      if (checked.ok !== true) return checked;
      return upsert(checked.peer, { last_error: text(error) });
    },
    unpin(value) {
      const checked = requirePeer(value);
      if (checked.ok !== true) return checked;
      if (file === null) return { ok: true, peer: checked.peer, removed: false, count: 0 };
      const document = read();
      const before = document.peers.length;
      document.peers = document.peers.filter((row) => row.machine_id !== checked.peer);
      if (document.peers.length === before) return { ok: true, peer: checked.peer, removed: false, count: before };
      const saved = write(document);
      return saved.ok === true
        ? { ok: true, peer: checked.peer, removed: true, count: document.peers.length }
        : saved;
    },
    clear() {
      const saved = write(emptyDocument());
      return saved.ok === true ? { ok: true, count: 0 } : saved;
    },
    /** Public, credential-free view for `p2p_webrtc_status`. */
    snapshot() {
      const document = read();
      return {
        v: RESIDENCY_VERSION,
        available: file !== null,
        corrupt: lastCorrupt,
        write_error: lastWriteError,
        updated_at: document.updated_at,
        count: document.peers.length,
        max: maxPeers,
        peers: document.peers.map((row) => ({ ...row })),
      };
    },
    /** Machine ids only, for rehydration. */
    peers() {
      return read().peers.map((row) => row.machine_id);
    },
  };
}
