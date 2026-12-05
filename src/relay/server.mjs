import { guardBlobRoute, guardResultEnvelope, guardTaskBody } from './redline-guard.mjs';
import { assertControlEnvelope } from '../util/redline-core.mjs';
import { CLUSTER_ROUTES, createClusterSync } from './cluster-sync.mjs';
import { createChatStore } from './chat-store.mjs';
import { exportProjectState, mergeProjectState } from './project-sync.mjs';
/**
 * W2M Rabbit relay — node:http / node:https server.
 *
 * PROTOCOL.md §1 endpoints, §3 SSE, §7 errors
 * PROTOCOL-v0.1.2.md §3 deployment params, §4 /healthz, §5 operator token,
 *                     §6 pair rate limit, §7 persistence, §8 SSE hardening.
 *
 * Zero third-party dependencies: only `node:` builtins.
 */

import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';

/**
 * The relay's own version.
 *
 * Two facts pull in different directions:
 *
 *   - the relay IS the plugin package (`bin/w2m-rabbit.mjs` lives in it), so the package version is
 *     the honest default;
 *   - the relay also has its own deployment release line. `W2M_RELAY_VERSION=3.0.0` declares "this
 *     host runs Relay 3.0.0" while the package it was unpacked from is the plugin release (3.3.15).
 *
 * The explicit override therefore wins. A relay whose version is silently reported from the package
 * would make a deployment of 3.0.0 look like a no-op in `/healthz` and in client capability checks.
 * Empty/unset means "follow the package"; a missing package (single-file bundles) falls back to
 * `unknown`.
 */
function readRelayVersion() {
  const override = process.env.W2M_RELAY_VERSION;
  if (typeof override === 'string' && override.trim() !== '') return override.trim();
  try {
    const pkg = createRequire(import.meta.url)('../../package.json');
    if (typeof pkg?.version === 'string' && pkg.version !== '') return pkg.version;
  } catch { /* packaged without package.json */ }
  return 'unknown';
}
export const RELAY_VERSION = readRelayVersion();

/**
 * Capabilities a dispatcher may rely on. A relay that does not advertise a feature is an older
 * relay: joint-dev must refuse rather than assume the field will be honoured.
 */
export const RELAY_FEATURES = Object.freeze([
  'target-machines',
  'result-projection',
  'guard-v1',
  'relay-version-v1',
  'chat-text-only-v1',
  'chat-enc-v2',
  'remote-view-v1',
]);
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import {
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  ProtocolError,
  RabbitState,
  rfc3339,
} from './state.mjs';

// v1.2.7: the content-addressed blob channel carries ARTIFACTS, so its frame limit cannot be the JSON frame limit.
//
// MAX_FRAME_BYTES (64 KiB) is exactly the inline threshold: any blob is larger than an inline result by construction, so with
// one shared limit the blob channel could never accept a single byte -- a pipeline blob upload from a real relay failed with
// FRAME_TOO_LARGE while the fake relay in the tests accepted it. The dataflow hard cap stays the agent-side bound; this is the
// transport bound, and it is still bounded.
export const BLOB_FRAME_BYTES = 16 * 1024 * 1024; // 16 MiB per blob frame -- the same cap the agent's dataflow plan uses.
//
// v1.2.8-beta.1: it was 1 MiB while the agent's hard cap is 16 MiB, so an artifact between the two failed its upload with
// BLOB_UPLOAD_FAILED even though the agent had accepted it. One number for "how large may one artifact be" is the honest shape;
// the JSON frame limit stays 64 KiB for every other route.
import { createFleetMessages } from './fleet-messages.mjs';
import { createRemoteMediaBroker, parseRemoteFrame } from './remote-media.mjs';
import { createRemoteRequestBroker } from './remote-requests.mjs';
import { can as mayAct } from '../util/policy-matrix.mjs';
import { createFleetMemory } from './fleet-memory.mjs';
import { createJoinChallenges } from './join-challenge.mjs';
import { createAdmission } from './admission.mjs';
import { Persistence } from './persistence.mjs';
import { JointStore, JOINT_READ_DEFAULT_FRAMES, JOINT_READ_MAX_BYTES, JOINT_READ_MAX_FRAMES, JOINT_RELAY_OFFSET_BASE } from './joint-store.mjs';
import { JointRelay, jointStatusFor, JOINT_RELAY_MIN_PLUGIN_VERSION } from './joint-relay.mjs';
import { JOINT_RELAY_FRAME_TYPES, JOINT_RELAY_MAX_FRAME_BYTES } from '../util/joint-frame.mjs';
import { PeerRegistry } from './peers.mjs';
import { PeerInviteStore } from './state/peer-invites.mjs';
import { aggregateTask, buildReport, taskProgress } from './report.mjs';
import { renderMetrics, METRICS_CONTENT_TYPE } from './metrics.mjs';
import { createRelayMergeWorkerService } from './merge-worker-service.mjs';
import { createTurnCredentialIssuer } from './turn-credentials.mjs';
// v0.3.0 §9: request signing. This import is the entire point of the module --
// until the HTTP layer calls it, HMAC support does not exist for any real request.
import { DEFAULT_SKEW_SECONDS, NonceCache, verifyRequest } from '../signing.mjs';
// v0.7.11: per-device Ed25519 verification, tried before the shared secret.
import {
  SIGNATURE_HEADER as DEVICE_SIGNATURE_HEADER,
  verifyDeviceSignature,
} from '../chatops/device-signing.mjs';

export const DEFAULT_SSE_KEEPALIVE_MS = 15_000; // §3.2: every 15s a `: keepalive` line
export const DEFAULT_SWEEP_INTERVAL_MS = 1_000;
export const DEFAULT_RUNTIME_REAP_INTERVAL_MS = 60_000;
export const DEFAULT_PAIR_RATE_LIMIT_PER_MINUTE = 5; // v0.1.2 §6
// The window length is a unit and lives with the limiter. Both names are kept: `DEFAULT_WINDOW_MS` is the
// local binding this module uses, and `RATE_LIMIT_WINDOW_MS` is the name this module has always exported.
// `export ... from` would NOT have worked here -- it re-exports without creating a local binding, so the
// constructor below saw `RATE_LIMIT_WINDOW_MS is not defined` while the export itself looked fine.
import { DEFAULT_WINDOW_MS, SlidingWindowRateLimiter } from '../util/rate-limit.mjs';
export { DEFAULT_WINDOW_MS as RATE_LIMIT_WINDOW_MS };
export const DEFAULT_STATE_DIR = path.join(os.homedir(), '.w2m');

/**
 * The environment variable that opts in to printing the operator token on a start that did not
 * generate it (MEDIUM-6 of the v0.5.9 review).
 *
 * The value is printed **once, on the start that generated it**, because that is the only moment at
 * which it exists nowhere else yet; every other start has `<state>/operator-token.txt` to read it
 * from, and a relay's stdout ends up in journald, a container log or a CI transcript — where a
 * credential that authorises dispatching to the whole fleet does not belong. `W2M_PRINT_OPERATOR_TOKEN=1`
 * (or `printOperatorToken: true`, which is the same switch for an embedder) restores the old
 * behaviour for an operator who genuinely needs it in the log, and says so in the banner when it does.
 */
export const PRINT_OPERATOR_TOKEN_ENV = 'W2M_PRINT_OPERATOR_TOKEN';

/**
 * Resolve that opt-in, so the relay and the CLI agree on one answer.
 *
 * @param {object} [options] Relay options; `printOperatorToken: true` is the programmatic spelling.
 * @returns {'option'|'env'|null} Why printing was asked for, or null.
 */
export function printOperatorTokenOptIn(options = {}) {
  if (options.printOperatorToken === true) return 'option';
  const raw = process.env[PRINT_OPERATOR_TOKEN_ENV];
  if (raw === '1' || raw === 'true') return 'env';
  return null;
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/** v0.1.2 §3: `/w2m/` → `/w2m`; '' / '/' → '/'. Never returns a trailing slash. */
export function normalizeBasePath(value) {
  if (value === undefined || value === null || value === '') return '/';
  let p = String(value).trim();
  if (p === '' || p === '/') return '/';
  if (!p.startsWith('/')) p = `/${p}`;
  p = p.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return p === '' ? '/' : p;
}

function normalizePath(pathname) {
  if (!pathname) return '/';
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

function sendJson(res, status, body, extraHeaders = {}) {
  if (res.writableEnded) return undefined;
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  return res.end(payload);
}

function sendError(res, err) {
  if (err instanceof ProtocolError) {
    const body = err.toBody();
    // §6 just says the 429 "carries retry_after_seconds" without pinning the
    // location, so it is emitted both inside error.detail (the §7 shape) and as a
    // top-level convenience field. Both are additive.
    const retryAfter = err.detail?.retry_after_seconds;
    if (typeof retryAfter === 'number') body.retry_after_seconds = retryAfter;
    sendJson(res, err.status, body, err.headers ?? {});
    return;
  }
  sendJson(res, 500, {
    error: {
      code: 'INTERNAL',
      message: err?.message ? String(err.message) : 'internal error',
      detail: {},
    },
  });
}

/**
 * Joint route errors are deliberately narrow: code, field name and limit only. The relay must never
 * echo a rejected frame body, because that would turn a validation error into a content leak.
 */
function sendJointError(res, result) {
  const status = jointStatusFor(result.code);
  const retryAfter = result.code === 'JOINT_RELAY_BACKPRESSURE' || result.code === 'JOINT_RELAY_RATE_LIMITED'
    ? { 'retry-after': '1' }
    : {};
  return sendJson(res, status, {
    ok: false,
    error: { code: result.code },
    detail: result.detail ?? null,
  }, retryAfter);
}

function sendJointResult(res, result) {
  if (result?.ok !== true) return sendJointError(res, result);
  return sendJson(res, 200, {
    ok: true,
    rabbit_time: rfc3339(Date.now()),
    ...result,
  });
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : null;
}

function firstHeaderValue(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return null;
  const first = raw.split(',')[0].trim();
  return first === '' ? null : first;
}

/**
 * Read one header case-insensitively from a plain Node headers object.
 *
 * `signing.mjs` does this internally, but the device-key path needs it before deciding whether that
 * module applies at all, so it is needed here too. Node lower-cases incoming header names, and a
 * test that builds a request by hand may not, so both spellings are tried.
 */
function readHeader(headers, name) {
  if (headers === null || headers === undefined) return null;
  const found = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return found === undefined ? null : firstHeaderValue(headers[found]);
}

/**
 * Read a request body with a hard byte cap.
 * @returns {Promise<{tooLarge?:boolean, buffer?:Buffer, aborted?:boolean}>}
 */
function readBody(req, limit) {
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      resolve({ tooLarge: true });
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        finish({ tooLarge: true });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish({ buffer: Buffer.concat(chunks) }));
    req.on('error', () => finish({ aborted: true }));
    req.on('aborted', () => finish({ aborted: true }));
  });
}

/**
 * Read the raw body bytes with a hard byte cap.
 *
 * v0.3.0 §9: the body is read exactly ONCE per request and the bytes are kept,
 * because an HMAC covers the exact received octets -- re-serialising parsed JSON
 * would produce different bytes (key order, whitespace) and break every signature.
 */
async function readRawBody(req, limit) {
  const body = await readBody(req, limit);
  if (body.tooLarge) {
    throw new ProtocolError('FRAME_TOO_LARGE', `request frame exceeds ${limit} bytes`, { limit_bytes: limit });
  }
  if (body.aborted) throw new ProtocolError('BAD_REQUEST', 'request aborted before the body was complete');
  return body.buffer;
}

/** Parse an already-read body buffer as a JSON object. */
function parseJsonBody(buffer) {
  const raw = buffer === null || buffer === undefined ? '' : buffer.toString('utf8');
  if (raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ProtocolError('BAD_REQUEST', 'request body must be a JSON object');
    }
    return parsed;
  } catch (err) {
    if (err instanceof ProtocolError) throw err;
    throw new ProtocolError('BAD_REQUEST', 'request body is not valid JSON', { parse_error: String(err.message) });
  }
}

/** Methods that can carry a body the signature must cover. */
function methodHasBody(method) {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
}

/* ------------------------------------------------------------------ */
/* request signing (v0.3.0 §9)                                         */
/* ------------------------------------------------------------------ */

/**
 * Operator-facing hints. The `code` says what happened; the hint says what to do
 * about it, because "signature mismatch" without a direction is a support ticket.
 */
const SIGNATURE_HINTS = Object.freeze({
  SIGNATURE_REQUIRED: 'this relay runs with --require-signature; sign the request (PROTOCOL-v0.3.0.md §9)',
  SIGNATURE_INCOMPLETE: 'all three of X-W2M-Signature, X-W2M-Timestamp and X-W2M-Nonce must be present together',
  SIGNATURE_MISMATCH: 'the signature matches no configured secret — check for a stale or half-rotated secret',
  SIGNATURE_EXPIRED: 'the timestamp is outside the accepted clock-skew window — check the sending machine clock',
  SIGNATURE_REPLAY: 'this nonce was already used — generate a fresh nonce for every request',
  SIGNATURE_BAD_TIMESTAMP: 'X-W2M-Timestamp must be whole unix seconds',
  SIGNATURE_BAD_NONCE: 'X-W2M-Nonce must be at least 8 characters',
  SIGNING_NOT_CONFIGURED:
    'the relay has --require-signature enabled but no --signing-secret configured; '
    + 'this is a RELAY configuration error, not a client problem',
});

const SIGNATURE_PROTOCOL_CODES = new Set(Object.keys(SIGNATURE_HINTS));

/** Turn a `verifyRequest` rejection into the §7 error envelope.
 *  `ProtocolError` resolves the HTTP status from `ERROR_STATUS`, so the mapping
 *  table lives in exactly one place (state.mjs) instead of being duplicated here. */
function signatureError(decision) {
  const code = SIGNATURE_PROTOCOL_CODES.has(decision.code) ? decision.code : 'SIGNATURE_MISMATCH';
  return new ProtocolError(code, decision.error, {
    code,
    reason: decision.error,
    hint: SIGNATURE_HINTS[code] ?? null,
  });
}

/**
 * Read an optional secret, failing loudly on a value that is present but unusable.
 *
 * `signing.mjs` calls a silently-disabled secret the failure mode it exists to
 * prevent. Treating `signingSecret: 12345` (or `{}`) as "not configured" would do
 * exactly that at the wiring layer, so it is an error instead.
 */
function readSecretValue(value, label) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new ProtocolError('BAD_REQUEST',
      `${label} must be a non-empty string when provided (got ${typeof value}); `
      + 'refusing to silently run without the signing you asked for', { option: label, received_type: typeof value });
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* pair rate limiting (v0.1.2 §6)                                      */
/* ------------------------------------------------------------------ */

/**
 * Per-IP sliding window. Successful pairs count too, otherwise a working pairing
 * code could be used to flush the failure budget.
 */
/*
 * The limiter MOVED to `src/util/rate-limit.mjs` in v0.30.0.
 *
 * It never used anything from this file, and when the approval gate needed the same window, importing it
 * from here made an `agent` module depend on the `relay` layer -- which `scripts/layer-model.mjs` refused,
 * correctly. `agent` is rank 2 and `relay` is rank 3, so the edge points up; moving the class to `util`
 * (rank 0, a leaf) lets both depend on it in the only direction the model allows.
 *
 * Re-exported rather than merely imported, because `SlidingWindowRateLimiter` and `RATE_LIMIT_WINDOW_MS` are
 * part of this module's published surface and `test/relay.test.mjs` imports the class from here.
 */
export { SlidingWindowRateLimiter };

/* ------------------------------------------------------------------ */
/* server                                                              */
/* ------------------------------------------------------------------ */

export class RelayServer {
  constructor(options = {}) {
    this.options = options;
    this.basePath = normalizeBasePath(options.basePath);
    this.trustProxy = options.trustProxy === true;
    this.frameLimitBytes = options.frameLimitBytes ?? MAX_FRAME_BYTES;
    this.keepaliveMs = options.keepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.runtimeReapIntervalMs = Number.isFinite(Number(options.runtimeReapIntervalMs)) && Number(options.runtimeReapIntervalMs) >= 0
      ? Number(options.runtimeReapIntervalMs)
      : DEFAULT_RUNTIME_REAP_INTERVAL_MS;
    this.pairRateLimitPerMinute = Number.isFinite(options.pairRateLimitPerMinute)
      ? options.pairRateLimitPerMinute : DEFAULT_PAIR_RATE_LIMIT_PER_MINUTE;

    // §3: `logger: null` silences. The default writes to STDERR on purpose —
    // stdout belongs to protocol output (e.g. the CLI's `--json` line), and mixing
    // prose into it breaks `| ConvertFrom-Json` / `| jq`.
    this.logger = options.logger === undefined
      ? ((msg) => process.stderr.write(`${msg}\n`))
      : options.logger;
    this.startupMessages = [];

    /* ---- persistence (§7) ---- */
    const rawStateDir = options.stateDir ?? (typeof options.state === 'string' ? options.state : null);
    const persistEnabled = options.persist !== false && rawStateDir !== '';
    const stateDir = persistEnabled
      ? path.resolve(rawStateDir === null || rawStateDir === undefined ? DEFAULT_STATE_DIR : String(rawStateDir))
      : null;
    this.persistence = new Persistence({
      dir: stateDir,
      now: () => (this.state ? this.state.nowMs() : Date.now()),
    });

    /* ---- state ---- */
    const injected = options.state && typeof options.state === 'object' ? options.state : null;
    this.state = injected ?? new RabbitState({ ...options, persistence: this.persistence });
    this.state.setPersistence(this.persistence);

    /* ---- joint PlanB relay fallback (v3.9.5) ---- */
    /**
     * Control-plane only. `off` keeps the embedded/default relay byte-for-byte: no directory,
     * no route and no advertised feature. The product CLI defaults to `auto`, which opens the
     * store and advertises `joint-relay-v1`; P2P remains preferred, this is the fallback.
     */
    const jointMode = options.jointRelayFallback ?? options.jointRelay ?? 'off';
    this.jointEnabled = jointMode === 'auto' || jointMode === true;
    this.jointStore = this.jointEnabled && this.persistence.enabled
      ? new JointStore({ dir: this.persistence.dir, now: () => this.state.nowMs() })
      : null;
    this.jointRelay = this.jointStore === null
      ? null
      : new JointRelay({
        store: this.jointStore,
        now: () => this.state.nowMs(),
        relayId: this.state.relayId,
        resolveDevice: (machineId) => this.state.devices.get(machineId) ?? null,
      });
    this._jointRate = new Map();
    this._jointInflight = new Map();

    /* ---- relay-resident merge worker (optional) ---- */
    this.mergeWorker = null;
    if (options.mergeWorker !== undefined && options.mergeWorker !== null) {
      const configured = typeof options.mergeWorker === 'object' ? options.mergeWorker : {};
      const service = createRelayMergeWorkerService({
        state: this.state,
        config: configured,
        logger: (message) => this.logger?.(message),
        now: () => this.state.nowMs(),
      });
      if (service.ok !== true) {
        throw new ProtocolError('BAD_REQUEST', `merge worker refused: ${service.code}`, {
          code: service.code,
          detail: service.detail ?? null,
        });
      }
      this.mergeWorker = service;
    }

    /* ---- short-lived TURN credentials (optional) ---- */
    this.turnCredentials = null;
    if (options.turn !== undefined && options.turn !== null) {
      const turn = typeof options.turn === 'object' ? options.turn : {};
      const issuer = createTurnCredentialIssuer({
        urls: turn.urls ?? [],
        secret: turn.secret ?? '',
        ttlSeconds: turn.ttlSeconds,
        now: () => this.state.nowMs(),
      });
      if (issuer.ok !== true) {
        throw new ProtocolError('BAD_REQUEST', `turn credentials refused: ${issuer.code}`, {
          code: issuer.code,
        });
      }
      this.turnCredentials = issuer;
    }

    // v0.3.9: P2P signalling. Ephemeral by design -- see src/relay/peers.mjs.
    this.peers = options.peers ?? new PeerRegistry({ nowMs: () => this.state.nowMs() });

    // v3.9.3: bounded pairing invites. Control-plane rendezvous only; see src/relay/state/peer-invites.mjs.
    this.invites = options.invites ?? new PeerInviteStore({ nowMs: () => this.state.nowMs() });

    this.relayId = this.state.relayId;
    this._startedAtMs = this.state.nowMs();

    /* ---- Phase 2: durable chat + shared project objects ---- */
    /**
     * Chat used to be memory-only (`this.fleetMessages` was created lazily by two routes). Phase 2
     * gives it a durable replication log first, then replicates that log between relays: a message
     * that is only in memory cannot be synced usefully, because a restart would drop it on both the
     * origin and the receiver.
     */
    this.chatStore = null;
    this._chatDeletedSessions = new Set();
    this._applyingChatDeletion = false;
    this.applyChatRecord = (record) => this._applyChatRecord(record);
    this.projectSource = {
      exportPage: (offset, limit) => this._exportProjectPage(offset, limit),
      applyProject: (remote) => this._applyRemoteProject(remote),
    };
    if (this.persistence.enabled) {
      try {
        this.chatStore = createChatStore({
          dir: this.persistence.dir,
          now: () => this.state.nowMs(),
          ...(typeof options.chatStoreMode === 'string' ? { chatStoreMode: options.chatStoreMode } : {}),
          ...(Number.isFinite(options.cluster?.chatRetentionDays) ? { retentionDays: options.cluster.chatRetentionDays } : {}),
          ...(Number.isFinite(options.cluster?.chatHardCapBytes) ? { hardCapBytes: options.cluster.chatHardCapBytes } : {}),
        });
        const loaded = this.chatStore.load();
        for (const sessionId of loaded.deletedSessions ?? []) {
          if (typeof sessionId === 'string') this._chatDeletedSessions.add(sessionId);
        }
        this.state.restoreReadMarks(loaded.readMarks ?? []);
        try { this.chatStore.prune(); } catch { /* retention is best effort; load already filtered */ }
        this.fleetMessages = createFleetMessages({
          now: () => this.state.nowMs(),
          initialMessages: loaded.messages ?? [],
          onAppend: (message) => {
            try {
              this.chatStore?.appendMessage({ origin: this._recordOriginId(), message });
            } catch (err) {
              this.logger?.(`[w2m-rabbit] chat persistence append failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          },
          onDelete: (sessionId) => {
            if (this._applyingChatDeletion) return;
            try {
              this.chatStore?.appendSessionDeleted({ origin: this._recordOriginId(), session_id: sessionId });
            } catch { /* a deletion that cannot be recorded stays local */ }
          },
        });
      } catch (err) {
        this.startupMessages.push(`[w2m-rabbit] !! chat persistence failed to load: ${err instanceof Error ? err.message : String(err)}; chat starts empty`);
      }
    }
    this.fleetMessages ??= createFleetMessages({ now: () => this.state.nowMs() });

    /* ---- startup recovery (§7) ---- */
    if (this.persistence.enabled) {
      const snapshot = this.persistence.loadDevices();
      this.persistence.devicesMissing = snapshot.missing;
      const ledger = this.persistence.loadLedger();
      /**
       * v3.0.0: replay the imported cluster ledger together with the local one.
       *
       * The imported file is append-only and written by `cluster-sync.mjs`; replaying it here is what
       * makes a task created on another relay survive a restart of this one. Sorting by the entry
       * timestamp keeps the combined order as close to "when it happened" as the two files allow.
       * `cluster-sync.mjs` never persists `operator.key.registered` entries (per-relay authority), so
       * replaying the imported file cannot import one.
       */
      const imported = this.persistence.loadClusterLedger().map((record) => record.entry);
      const mergedLedger = imported.length === 0 ? ledger : [...ledger, ...imported];
      if (imported.length > 0) {
        mergedLedger.sort((a, b) => {
          const left = Date.parse(a?.ts ?? '');
          const right = Date.parse(b?.ts ?? '');
          return (Number.isFinite(left) ? left : 0) - (Number.isFinite(right) ? right : 0);
        });
      }
      const revived = this.state.restore({ devices: snapshot.devices, ledger: mergedLedger });
      this.persistence.revivedDevices = revived.revived_devices;
      this.persistence.revivedTasks = revived.revived_tasks;
    }

    /* ---- v3.0.0: relay cluster sync (peer-to-peer pull) ---- */
    this.cluster = null;
    if (options.cluster !== undefined && options.cluster !== null && options.cluster.enabled === true) {
      if (!this.persistence.enabled) {
        this.startupMessages.push('[w2m-rabbit] !! cluster sync requested but persistence is off (--no-persist); cross-relay sync disabled');
      } else {
        this.cluster = createClusterSync({
          state: this.state,
          persistence: this.persistence,
          config: options.cluster,
          relayVersion: RELAY_VERSION,
          logger: this.logger,
          fetchImpl: options.fetchImpl,
          now: () => this.state.nowMs(),
          chatStore: this.chatStore,
          applyChatRecord: this.applyChatRecord,
          chatMaintenance: () => this._maintainChat(),
          projectSource: this.projectSource,
        });
        this.cluster.ensureNodeId();
      }
    }

    /* ---- operator token (§5) ---- */
    this._initOperatorToken(options);

    /* ---- v0.3.0 §9 request signing ---- */
    this.signingSecrets = [
      readSecretValue(options.signingSecret, 'signingSecret'),
      readSecretValue(options.signingSecretPrevious, 'signingSecretPrevious'),
    ].filter((s) => s !== null); // newest first: keyIndex 0 = current, 1 = previous
    this.signingConfigured = this.signingSecrets.length > 0;
    this.requireSignature = options.requireSignature === true;
    /**
     * v0.3.3: whether `GET /metrics` exists.
     *
     * Defaults to off. A monitoring endpoint that appears without being asked for is a surface nobody
     * chose, and the operator can turn it on with `--metrics` when a scraper exists.
     */
    this.metricsEnabled = options.metrics === true;
    this.signatureSkewSeconds = Number.isFinite(options.signatureSkewSeconds)
      ? options.signatureSkewSeconds : DEFAULT_SKEW_SECONDS;
    // One cache per relay instance: replay defence is stateful, and two relays
    // sharing a cache would let a nonce blocked on one be replayed on the other.
    this.nonceCache = options.nonceCache ?? new NonceCache({
      max: options.nonceCacheMax ?? 20_000,
      retentionMs: options.nonceCacheRetentionMs ?? 10 * 60_000,
    });
    this.nonceRetentionMs = options.nonceCacheRetentionMs ?? 10 * 60_000;

    /* ---- /v1/pair rate limit (§6) ---- */
    this.pairLimiter = new SlidingWindowRateLimiter({
      limit: this.pairRateLimitPerMinute,
      windowMs: DEFAULT_WINDOW_MS,
      now: () => this.state.nowMs(),
    });

    /* ---- transport ---- */
    this.tlsCertPath = options.tlsCert ?? null;
    this.tlsKeyPath = options.tlsKey ?? null;
    if ((this.tlsCertPath && !this.tlsKeyPath) || (!this.tlsCertPath && this.tlsKeyPath)) {
      throw new ProtocolError('BAD_REQUEST', 'tlsCert and tlsKey must be provided together', {
        tls_cert: this.tlsCertPath, tls_key: this.tlsKeyPath,
      });
    }
    const handler = (req, res) => {
      this.handle(req, res).catch((err) => this.reportError(req, res, err));
    };
    if (this.tlsCertPath) {
      let cert;
      let key;
      try {
        cert = fs.readFileSync(this.tlsCertPath);
        key = fs.readFileSync(this.tlsKeyPath);
      } catch (err) {
        // Never silently fall back to plain HTTP: that would be a security downgrade.
        throw new ProtocolError('BAD_REQUEST', `cannot read TLS material: ${err.message}`, {
          tls_cert: this.tlsCertPath, tls_key: this.tlsKeyPath,
        });
      }
      this.server = https.createServer({ cert, key }, handler);
      this.scheme = 'https';
    } else {
      this.server = http.createServer(handler);
      this.scheme = 'http';
    }

    // v0.1.2 BUG-1: an externally supplied code must be REGISTERED, not merely
    // assigned — otherwise the banner advertises a code /v1/pair does not know.
    this.pairingCode = typeof options.pairingCode === 'string' && options.pairingCode.trim() !== ''
      ? this.state.registerPairingCode(options.pairingCode, { ttlMs: options.pairingCodeTtlMs })
      : this.state.createPairingCode();
    this.subscribers = new Set();
    this.host = null;
    this.port = null;
    this._sweepTimer = null;
    this._runtimeReapTimer = null;
    this._lastRuntimeReap = null;

    // SSE connections are long-lived: never let Node time the request out.
    this.server.requestTimeout = options.requestTimeoutMs ?? 0;
    this.server.headersTimeout = options.headersTimeoutMs ?? 60_000;

    this._buildStartupMessages();
  }

  /**
   * Diagnostics sink. `logger: null` is the documented "silent" value, and a
   * caller-supplied logger may throw — neither may break a request. (A direct
   * `this.logger(...)` call after `res.writeHead()` once threw a TypeError that
   * surfaced as "Cannot write headers after they are sent to the client".)
   */
  /**
   * Attach cluster sync to a relay that is already constructed (also used by the integration tests to
   * start three relays on OS-assigned ports before their peer URLs exist).
   *
   * @param {object} config normalized cluster configuration
   * @returns {import('./cluster-sync.mjs').ClusterSync}
   */
  attachCluster(config) {
    if (this.cluster !== null) throw new ProtocolError('BAD_REQUEST', 'cluster sync is already attached to this relay');
    if (!this.persistence.enabled) throw new ProtocolError('PERSISTENCE_DISABLED', 'cluster sync needs a persistent state directory (cursors and the imported ledger)');
    this.cluster = createClusterSync({
      state: this.state,
      persistence: this.persistence,
      config,
      relayVersion: RELAY_VERSION,
      logger: this.logger,
      fetchImpl: this.options.fetchImpl,
      now: () => this.state.nowMs(),
      chatStore: this.chatStore,
      applyChatRecord: this.applyChatRecord,
      chatMaintenance: () => this._maintainChat(),
      projectSource: this.projectSource,
    });
    this.cluster.ensureNodeId();
    if (this.server?.listening === true) this.cluster.start();
    return this.cluster;
  }

  /* ---------------- Phase 2: chat + project domain glue ---------------- */

  /** Stable origin for records this relay creates (cluster node id, else the per-state instance id). */
  _recordOriginId() {
    if (this.cluster?.nodeId) return this.cluster.nodeId;
    try { return this.persistence?.loadInstanceId?.() ?? 'inst-local'; } catch { return 'inst-local'; }
  }

  /** One page of whole project-room states for a peer. */
  _exportProjectPage(offset, limit) {
    const all = exportProjectState(this.state);
    const start = Number.isInteger(offset) && offset >= 0 ? Math.min(offset, all.length) : 0;
    const max = Number.isInteger(limit) && limit > 0 ? limit : 3;
    const projects = all.slice(start, start + max);
    return { projects, next_offset: start + projects.length, has_more: start + projects.length < all.length };
  }

  /** Merge one peer project state, then broadcast/persist the events it imported. */
  _applyRemoteProject(remote) {
    if (remote === null || typeof remote !== 'object') return { changed: false, conflicts: 0 };
    const before = this.state.projects?.allEvents?.()?.length ?? 0;
    const merged = mergeProjectState(this.state, remote, { nowMs: this.state.nowMs(), nodeId: this._recordOriginId() });
    if (merged?.changed === true) {
      const events = this.state.projects?.allEvents?.() ?? [];
      for (const event of events.slice(before)) this.state.broadcastProjectEvent(event);
      this.state.persistProjectState();
    }
    return merged ?? { changed: false, conflicts: 0 };
  }

  /** Apply one imported chat replication record to the live relay. */
  _applyChatRecord(record) {
    if (record === null || typeof record !== 'object' || record.data === null || typeof record.data !== 'object') return;
    const data = record.data;
    if (record.kind === 'chat.message') {
      // A tombstone is final: a peer may still be shipping a message it accepted before it saw the deletion, and
      // inserting it would make the deleted conversation reappear on this relay.
      if (this._chatDeletedSessions.has(data.session_id)) return;
      try { this.fleetMessages?.insertImported(data); } catch (err) { this._log(`[w2m-rabbit] imported chat message rejected: ${err instanceof Error ? err.message : String(err)}`); }
      return;
    }
    if (record.kind === 'chat.read') {
      if (typeof data.session_id === 'string' && typeof data.machine_id === 'string' && Number.isFinite(data.at_ms)) {
        try {
          this.state.markRead(data.session_id, data.machine_id, {
            at_ms: data.at_ms,
            message_id: typeof data.message_id === 'string' ? data.message_id : null,
          });
        } catch { /* a read watermark is not worth failing the round */ }
      }
      return;
    }
    if (record.kind === 'chat.session.deleted' && typeof data.session_id === 'string') {
      const sessionId = data.session_id;
      this._chatDeletedSessions.add(sessionId);
      this._applyingChatDeletion = true;
      try { this.fleetMessages?.deleteSession(sessionId); } finally { this._applyingChatDeletion = false; }
    }
  }

  /** Retention/compaction for chat: 7 days + byte cap, in memory and on disk. */
  _maintainChat() {
    if (this.chatStore === null || this.fleetMessages === null) return;
    const retentionDays = Number.isFinite(this.cluster?.config?.chatRetentionDays) ? this.cluster.config.chatRetentionDays : 7;
    const hardCapBytes = Number.isFinite(this.cluster?.config?.chatHardCapBytes) ? this.cluster.config.chatHardCapBytes : undefined;
    const cutoffMs = this.state.nowMs() - retentionDays * 24 * 60 * 60 * 1000;
    try { this.fleetMessages.pruneBefore(cutoffMs, { maxBytes: hardCapBytes }); } catch { /* memory prune is best effort */ }
    try { this.chatStore.prune(); } catch (err) { this._log(`[w2m-rabbit] chat prune failed: ${err instanceof Error ? err.message : String(err)}`); }
  }

  /**
   * Delete one chat session's history locally and, through the replication log, on every peer.
   *
   * Deleting a conversation used to be a store-only operation with no caller: the tombstone set was written but never
   * read, so a restart or a new node re-seeded the "deleted" history from disk. The Phase 2 closure is that `load()`
   * filters tombstoned sessions and imported messages for them are refused; this method is the single write path that
   * any future delete route will call, and the restart tests drive it directly. There is deliberately **no**
   * device-facing HTTP delete route in this merge -- adding one is a protocol change that needs its own review (see
   * `docs/RELAY-CLUSTER-SYNC-PHASE2-DESIGN.md` §5.4).
   *
   * @returns {{ok: boolean, deleted: boolean, tombstoned: boolean} | {ok: false, code: string}}
   */
  deleteChatSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return { ok: false, code: 'BAD_SESSION' };
    const alreadyDeleted = this._chatDeletedSessions.has(sessionId);
    this._chatDeletedSessions.add(sessionId);
    // The `onDelete` hook writes the tombstone; suppress it here so this method appends exactly one record whether or
    // not the session still had rows in memory.
    this._applyingChatDeletion = true;
    try { this.fleetMessages?.deleteSession(sessionId); } finally { this._applyingChatDeletion = false; }
    const persistable = this.chatStore !== null;
    if (!alreadyDeleted && persistable) {
      try {
        this.chatStore.appendSessionDeleted({ origin: this._recordOriginId(), session_id: sessionId });
      } catch (err) {
        this._log(`[w2m-rabbit] chat tombstone persistence failed: ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, code: 'CHAT_DELETE_NOT_PERSISTED', deleted: true, tombstoned: false };
      }
    }
    // Without persistence (`--no-persist`) a deletion is memory-only: no log exists to replicate it from, and the
    // result says so rather than claiming a durable tombstone.
    return { ok: true, deleted: true, tombstoned: persistable };
  }

  _log(message) {
    if (typeof this.logger !== 'function') return;
    try {
      this.logger(message);
    } catch { /* a broken logger must never break the relay */ }
  }

  /**
   * Last-resort error path for a request whose handler rejected.
   * Once the status line is on the wire (SSE, streamed report) the response can no
   * longer be rewritten — the only honest action is to end the stream, loudly.
   */
  reportError(req, res, err) {
    if (res.headersSent) {
      this._log(`[w2m-rabbit] !! error after the response had started on ${req.method} ${req.url}: `
        + `${err?.stack ?? err}`);
      try { res.end(); } catch { /* already gone */ }
      return;
    }
    sendError(res, err);
  }

  _initOperatorToken(options) {
    const wantsRequired = options.operatorTokenRequired !== false;
    const explicit = options.operatorToken;
    const persisted = this.persistence.enabled ? this.persistence.readOperatorToken() : null;
    /**
     * Why the token may be printed, when it may be: `'generated'` is the one start whose token exists
     * nowhere else until this process writes it, and `'option'`/`'env'` are the documented opt-ins.
     * @type {'generated'|'option'|'env'|null}
     */
    this.operatorTokenPrintReason = printOperatorTokenOptIn(options);

    if (!wantsRequired || explicit === '') {
      this.operatorToken = null;
      this.operatorTokenRequired = false;
      this.operatorTokenSource = 'disabled';
      this.operatorTokenPrintable = false;
      this.operatorTokenPrintReason = null;
      return;
    }
    this.operatorTokenRequired = true;
    if (typeof explicit === 'string' && explicit.length > 0) {
      this.operatorToken = explicit;
      this.operatorTokenSource = 'option';
      this.persistence.writeOperatorToken(explicit);
    } else if (persisted) {
      // §5.1 + §7: keep the token stable across restarts, otherwise every restart
      // would silently invalidate the plugin's configured operatorToken.
      this.operatorToken = persisted;
      this.operatorTokenSource = 'restored';
    } else {
      this.operatorToken = randomBytes(32).toString('hex');
      this.operatorTokenSource = 'generated';
      this.persistence.writeOperatorToken(this.operatorToken);
    }
    // MEDIUM-6: the material is printed only by the start that generated it, or when the operator has
    // explicitly asked for it. "The posture, never the material" still holds everywhere else.
    if (this.operatorTokenSource === 'generated') {
      this.operatorTokenPrintReason = this.operatorTokenPrintReason ?? 'generated';
    }
    this.operatorTokenPrintable = this.operatorTokenPrintReason !== null;
  }

  _buildStartupMessages() {
    const m = this.startupMessages;
    m.push(`[w2m-rabbit] relay_id=${this.relayId}`);
    m.push(`[w2m-rabbit] base_path=${this.basePath}${this.basePath === '/' ? ' (root)' : ''}`);
    m.push(`[w2m-rabbit] trust_proxy=${this.trustProxy}${this.trustProxy ? '' : ' (X-Forwarded-* ignored)'}`);
    m.push(`[w2m-rabbit] pair_rate_limit=${this.pairRateLimitPerMinute === 0 ? 'disabled' : `${this.pairRateLimitPerMinute}/min/IP`}`);
    // §9: report the posture, never the material.
    if (this.signingConfigured) {
      m.push(`[w2m-rabbit] request signing=ON (${this.signingSecrets.length} secret(s)`
        + `${this.signingSecrets.length > 1 ? ', rotation active' : ''})`
        + `${this.requireSignature ? ' - REQUIRED: unsigned /v1/* is rejected with 401' : ' - optional: unsigned requests are still accepted'}`);
    } else if (this.requireSignature) {
      m.push('[w2m-rabbit] !! CONFIGURATION ERROR: --require-signature is set but no --signing-secret was provided. '
        + 'Every /v1/* request will fail with 500 SIGNING_NOT_CONFIGURED (this is the RELAY\'s fault, not the client\'s). '
        + 'Either set --signing-secret or drop --require-signature.');
    } else {
      m.push('[w2m-rabbit] request signing=off (no signing secret configured; behaviour is identical to v0.2.3)');
    }
    if (this.persistence.enabled) {
      m.push(`[w2m-rabbit] persistence=on dir=${this.persistence.dir} `
        + `revived_devices=${this.persistence.revivedDevices} revived_tasks=${this.persistence.revivedTasks}`);
    } else {
      m.push('[w2m-rabbit] persistence=off (in-memory only; devices and tasks are lost on restart)');
    }
    if (this.cluster !== null) {
      const clusterStatus = this.cluster.status();
      const peers = this.cluster.config.peers.map((peer) => `${peer.id}@${peer.url}`).join(', ');
      m.push(`[w2m-rabbit] cluster sync=ON node_id=${clusterStatus.node_id} peers=[${peers}] `
        + `first_sync_in=${Math.round(this.cluster.config.bootMinMs / 1000)}-${Math.round(this.cluster.config.bootMaxMs / 1000)}s `
        + `interval=${Math.round(this.cluster.config.intervalMs / 60000)}min jitter=${Math.round(this.cluster.config.jitterMs / 1000)}s`);
    } else if (this.persistence.enabled) {
      m.push('[w2m-rabbit] cluster sync=off (single relay; set --cluster-peers/--cluster-secret to enable)');
    }
    if (this.persistence.devicesCorrupt) {
      m.push('[w2m-rabbit] !! WARNING: devices.json was CORRUPT — started from an EMPTY device table; '
        + 'every machine must pair again. The damaged file was left untouched.');
    }
    for (const w of this.persistence.warnings) {
      m.push(`[w2m-rabbit] !! ${w.file}: ${w.message}`);
    }
    if (this.operatorTokenRequired) {
      // MEDIUM-6: the token is material, not posture, so it is printed as rarely as it can be — on the
      // start that generated it (`operatorTokenSource === 'generated'`) or when `printOperatorToken` /
      // `W2M_PRINT_OPERATOR_TOKEN=1` asked for it — and once, never twice. Where it is stored is said in
      // every case, including the case where there is nowhere to store it.
      //
      // DELIBERATE, do not "fix": on that one start the CLI prints the value a second time, in its own
      // stdout banner. Two sinks for one start is not a leak — the defect was printing it on *every*
      // start, restored ones included — and the box is the documented first-start handoff a human reads
      // (docs/DEPLOY.md §2.4, test/crossnetwork.test.mjs). Collapsing the pair would trade a documented
      // behaviour for one saved line on one start.
      const tokenFile = this.persistence.operatorTokenFile ?? null;
      const stored = tokenFile === null
        ? 'persistence is off, so this token exists only in this process and cannot be read back later'
        : `stored at ${tokenFile} (0600)`;
      if (this.operatorTokenPrintable) {
        m.push(`[w2m-rabbit] operator token (${this.operatorTokenSource}) - required for POST /v1/task:`);
        m.push(`[w2m-rabbit]   ${this.operatorToken}`);
        m.push(`[w2m-rabbit]   printed once because ${this.operatorTokenPrintReason === 'generated'
          ? 'this start generated it' : `${this.operatorTokenPrintReason} asked for it (${PRINT_OPERATOR_TOKEN_ENV})`}`
          + ` - and ${stored}`);
      } else {
        m.push(`[w2m-rabbit] operator token (${this.operatorTokenSource}) - required for POST /v1/task, NOT printed`);
        m.push(`[w2m-rabbit]   read it from ${tokenFile ?? '<state>/operator-token.txt'} - ${stored}`);
        m.push(`[w2m-rabbit]   set ${PRINT_OPERATOR_TOKEN_ENV}=1 to print it on this start as well`);
      }
    } else {
      m.push('[w2m-rabbit] !! WARNING: OPERATOR TOKEN DISABLED (--operator-token "") - '
        + 'any device that can reach this relay can dispatch tasks to the whole group. '
        + 'Only acceptable on a trusted LAN / for debugging; /v1/task then requires a device token.');
    }
  }

  get url() {
    if (this.host === null || this.port === null) return null;
    const host = this.host.includes(':') ? `[${this.host}]` : this.host;
    const prefix = this.basePath === '/' ? '' : this.basePath;
    return `${this.scheme}://${host}:${this.port}${prefix}`;
  }

  listen({ host = '127.0.0.1', port = 0 } = {}) {
    return new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      this.server.once('error', onError);
      this.server.listen(port, host, () => {
        this.server.removeListener('error', onError);
        const addr = this.server.address();
        this.host = addr.address;
        this.port = addr.port;
        this._sweepTimer = setInterval(() => {
          this.maintenance();
        }, this.sweepIntervalMs);
        this._sweepTimer.unref?.();
        if (this.runtimeReapIntervalMs > 0) {
          this._runtimeReapTimer = setInterval(() => {
            this.reapRuntime('timer');
          }, this.runtimeReapIntervalMs);
          this._runtimeReapTimer.unref?.();
        }
        this.mergeWorker?.start();
        // v3.0.0: the first peer pull is scheduled 60–600 s from now (random), never at listen time —
        // a rolling restart of three relays must not make them all pull at the same instant.
        this.cluster?.start();
        if (this.logger) {
          this._log(`[w2m-rabbit] listening on ${this.url}  pairing code: ${this.pairingCode}`);
          for (const message of this.startupMessages) this._log(message);
        }
        resolve({
          host: this.host,
          port: this.port,
          url: this.url,
          pairingCode: this.pairingCode,
          relayId: this.relayId,
          basePath: this.basePath,
          operatorToken: this.operatorToken,
          operatorTokenRequired: this.operatorTokenRequired,
          // The CLI prints its own banner, so it has to reach the same conclusion this class did rather
          // than re-deriving one from the token's presence (MEDIUM-6).
          operatorTokenSource: this.operatorTokenSource,
          operatorTokenPrintable: this.operatorTokenPrintable === true,
          operatorTokenPrintReason: this.operatorTokenPrintReason ?? null,
          scheme: this.scheme,
          cluster: this.cluster === null ? null : this.cluster.status(),
          runtime_reap_interval_ms: this.runtimeReapIntervalMs,
          merge_worker: this.mergeWorker?.status() ?? null,
          turn: this.turnCredentials?.describe() ?? null,
        });
      });
    });
  }

  sweep() {
    return this.state.sweepExpired();
  }

  /**
   * Run the P0 runtime reaper. The timer and the operator HTTP route share this method so a
   * background sweep and a manual sweep cannot drift in semantics. A background failure is logged
   * and recorded, never thrown into the timer.
   *
   * @param {'timer'|'http'} source
   */
  reapRuntime(source = 'http') {
    const started = Date.now();
    try {
      const swept = this.state.sweepRuntime();
      this._lastRuntimeReap = {
        ...swept,
        source,
        duration_ms: Math.max(0, Date.now() - started),
      };
      if (source === 'timer') {
        const total = Object.values(swept.counts ?? {}).reduce((sum, value) => sum + Number(value ?? 0), 0);
        if (total > 0) {
          this._log(`[w2m-rabbit] runtime reaper (${source}) expired ${total} lease(s): `
            + Object.entries(swept.counts ?? {}).map(([kind, count]) => `${kind}=${count}`).join(', '));
        }
      }
      return swept;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this._lastRuntimeReap = {
        ok: false,
        code: 'RUNTIME_REAP_FAILED',
        detail,
        source,
        at: new Date(this.state.nowMs()).toISOString(),
        duration_ms: Math.max(0, Date.now() - started),
      };
      this._log(`[w2m-rabbit] runtime reaper (${source}) failed: ${detail}`);
      return {
        ok: false,
        code: 'RUNTIME_REAP_FAILED',
        detail,
        counts: { merge_claims: 0, lock_leases: 0, review_due_dates: 0 },
      };
    }
  }

  /** Last runtime sweep, for diagnostics and tests. */
  runtimeReapStatus() {
    return this._lastRuntimeReap === null ? null : { ...this._lastRuntimeReap };
  }

  async close() {
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    this._sweepTimer = null;
    if (this._runtimeReapTimer) clearInterval(this._runtimeReapTimer);
    this._runtimeReapTimer = null;
    await this.mergeWorker?.stop();
    this.cluster?.stop();
    // v0.4.0: a deferred P2P offer is a pending timer, and a closed relay must not fire one.
    this.state.clearPendingOffers?.();
    for (const sub of [...this.subscribers]) this._closeSubscriber(sub);
    await new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  /* ---------------- proxy awareness (v0.1.2 §3) ---------------- */

  /** `X-Forwarded-For` first hop is honoured ONLY under `trustProxy`. */
  clientIp(req) {
    if (this.trustProxy) {
      const forwarded = firstHeaderValue(req.headers['x-forwarded-for']);
      if (forwarded) return forwarded;
    }
    return req.socket?.remoteAddress ?? 'unknown';
  }

  /** `X-Forwarded-Proto` is honoured ONLY under `trustProxy`. */
  effectiveScheme(req) {
    if (this.trustProxy) {
      const proto = firstHeaderValue(req.headers['x-forwarded-proto']);
      if (proto) return proto.toLowerCase();
    }
    return this.scheme;
  }

  /* ---------------- request dispatch ---------------- */

  async handle(req, res) {
    let url;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      throw new ProtocolError('BAD_REQUEST', 'malformed request URL');
    }
    const rawPath = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    // §3: strip the deployment prefix, then route. `/healthz` also answers at the
    // root because health checks are usually pointed straight at the container.
    // `stripped` keeps the literal request path (no trailing-slash normalisation)
    // because that is what a signature covers; `path` is the normalised route key.
    let stripped;
    if (this.basePath === '/') {
      stripped = rawPath;
    } else if (rawPath === this.basePath) {
      stripped = '/';
    } else if (rawPath.startsWith(`${this.basePath}/`)) {
      stripped = rawPath.slice(this.basePath.length);
    } else if (rawPath === '/healthz') {
      stripped = '/healthz';
    } else {
      // Outside the prefix: an explicit 404, never a gateway-style 502.
      throw new ProtocolError('NOT_FOUND', `path is outside the configured base path ${this.basePath}`, {
        path: rawPath, base_path: this.basePath,
      });
    }
    const path = normalizePath(stripped);
    // B3/V12：basePath 剥离与 URL 规范化之后立即拒绝数据面 blob 路由，
    // 覆盖 `..`、`%2e%2e`、basePath 前缀等变形；在读取 body 之前返回。
    // Percent-encoded dot segments are not resolved by WHATWG URL, so the gate resolves them itself:
    const gatePath = (() => {
      try { return normalizePath(new URL(decodeURIComponent(path), 'http://gate.invalid').pathname); } catch { return path; }
    })();
    if (gatePath === '/v1/fleet/blob-sessions' || gatePath.startsWith('/v1/fleet/blob-sessions/')
        || gatePath === '/v1/fleet/blob-latest' || gatePath.startsWith('/v1/fleet/blobs')) {
      const refusal = guardBlobRoute(method);
      return sendJson(res, refusal.status, refusal.body);
    }
    const signedPath = `${stripped}${url.search}`;

    // v0.3.0 §9: read the body ONCE, before routing. An HMAC covers the exact
    // received bytes, so no route may consume the stream first and re-serialise.
    /** v1.2.7: only the blob channel gets the larger frame cap; every JSON route keeps the 64 KiB frame limit. */
    const blobFrameLimit = method === 'PUT' && path.startsWith('/v1/fleet/blobs/') ? BLOB_FRAME_BYTES : this.frameLimitBytes;
    // P1.5/3.7.6: the sealed frame cap is 100 KiB, which is ~137 KiB once base64-encoded inside
    // JSON; 160 KiB gives that one opaque route its headroom and no other JSON route gets it.
    // v3.9.4: joint control frames have their own 16 KiB wire ceiling. The route is gated before
    // authentication so an oversized body cannot cost a signature check.
    const jointRoute = path === '/v1/joint' || path.startsWith('/v1/joint/');
    const bodyFrameLimit = method === 'POST' && path === '/v1/remote/frame'
      ? 160 * 1024
      : jointRoute ? JOINT_RELAY_MAX_FRAME_BYTES : blobFrameLimit;
    const rawBody = methodHasBody(method) ? await readRawBody(req, bodyFrameLimit) : null;
    const takeJson = () => parseJsonBody(rawBody);

    /* ---- public endpoints ---- */
    // `/healthz` and `/v1/pair` are permanently exempt from signature checks:
    // the first is an operations probe that must not need credentials, the second
    // is the bootstrap step that happens before the two sides share a secret.
    if (method === 'GET' && path === '/healthz') {
      return sendJson(res, 200, this.healthBody(req));
    }
    if (method === 'GET' && path === '/v1/meta') {
      return sendJson(res, 200, {
        ok: true,
        relay_id: this.relayId,
        version: RELAY_VERSION,
        features: this.jointRelay === null ? {} : {
          joint_relay: {
            v: 1,
            max_frame_bytes: JOINT_RELAY_MAX_FRAME_BYTES,
            transports: ['relay-control'],
            content_planes: ['git'],
            frame_types: JOINT_RELAY_FRAME_TYPES,
            retention_days: 7,
            min_plugin_version: JOINT_RELAY_MIN_PLUGIN_VERSION,
            offset_base: JOINT_RELAY_OFFSET_BASE,
            read: {
              since: 'exclusive',
              default_limit: JOINT_READ_DEFAULT_FRAMES,
              max_frames: JOINT_READ_MAX_FRAMES,
              max_bytes: JOINT_READ_MAX_BYTES,
            },
            open_retention_days: 30,
          },
        },
      });
    }
    if (method === 'POST' && path === '/v1/pair') {
      this.enforcePairRateLimit(req);
      const result = this.state.pair(takeJson());
      return sendJson(res, 200, result);
    }
    /* ---- v3.9.4: joint PlanB relay fallback (control plane only) ---- */
    if (jointRoute) {
      if (this.jointRelay === null) {
        return sendJson(res, 404, { ok: false, error: { code: 'JOINT_RELAY_DISABLED' } });
      }
      const token = bearerToken(req);
      const device = token === null ? null : this.state.authenticate(token);
      if (device === null) {
        return sendJson(res, 401, { ok: false, error: { code: 'JOINT_RELAY_DEVICE_REQUIRED' } });
      }
      const rate = this.jointRateAllow(device.machine_id);
      if (rate.ok !== true) return sendJointError(res, rate);
      let handled;
      try {
        handled = this.handleJointRoute({ res, method, path, url, device, takeJson });
      } catch (error) {
        if (typeof error?.code === 'string' && error.code.startsWith('JOINT_RELAY_')) {
          return sendJointError(res, { ok: false, code: error.code, detail: { round_id: error.round_id ?? null } });
        }
        throw error;
      }
      if (handled !== null) return handled;
      return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND' } });
    }
    /* ---- v3.0.0: relay cluster sync (peer-only, cluster HMAC — never a device/operator token) ---- */
    if (CLUSTER_ROUTES.includes(path)) {
      if (this.cluster === null) {
        throw new ProtocolError('NOT_FOUND', 'cluster sync is not enabled on this relay', { hint: 'start the relay with --cluster-peers and --cluster-secret' });
      }
      const routed = this.cluster.route({
        method,
        path,
        headers: req.headers,
        query: url.searchParams,
        ip: this.clientIp(req),
      });
      // Snapshots are pre-encoded (gzip) by cluster-sync: device caps and ledger JSON compress ~5–10x,
      // and the uncompressed response was large enough to time out on slower relay-to-relay links.
      if (routed.raw !== undefined) {
        res.writeHead(routed.status, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          ...(routed.headers ?? {}),
        });
        return res.end(routed.raw);
      }
      return sendJson(res, routed.status, routed.body);
    }
    /**
     * v1.2.4: cancellation over HTTP. state.cancelTask has existed since the task ledger gained a cancel flag, but no route
     * reached it -- the capability was real on paper and unreachable on the wire. Same authorization as dispatch: cancelling
     * a fleet task is an operator act, not something a device token confers.
     */
    const cancelMatch = path.match(/^\/v1\/tasks\/([^/]+)\/cancel$/);
    if (method === 'POST' && cancelMatch !== null) {
      this.authorizeTaskDispatch(req);
      this.enforceSignature(req, { method, signedPath, body: rawBody });
      const body = takeJson();
      const cancelled = this.state.cancelTask(decodeURIComponent(cancelMatch[1]), typeof body.reason === 'string' && body.reason !== '' ? body.reason : undefined);
      return sendJson(res, 200, {
        protocol_version: PROTOCOL_VERSION,
        rabbit_time: this.state.nowIso(),
        ok: true,
        task: { task_id: cancelled.task_id, cancelled: cancelled.cancelled === true, cancel_reason: cancelled.cancel_reason ?? null },
      });
    }
    /**
     * v1.2.5: a role is an operator decision, so this route sits with dispatch — before the device gate, where an operator
     * token is accepted.
     */
    const memberMatch = path.match(/^\/v1\/fleet\/members\/([^/]+)$/);
    if (method === 'PUT' && memberMatch !== null) {
      this.authorizeTaskDispatch(req);
      this.enforceSignature(req, { method, signedPath, body: rawBody });
      const body = takeJson();
      const changed = this.state.setMemberRole(decodeURIComponent(memberMatch[1]), body.role);
      if (changed.ok !== true) {
        return sendJson(res, 400, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: changed.code }, detail: changed.detail ?? null });
      }
      return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, member: changed.member });
    }
    /**
     * v0.3.3 `/metrics`: machine-readable fleet state for a monitoring system.
     *
     * Token-free, like `/healthz` and for the same reason: a scraper that needs the operator token
     * would put that token in a Prometheus config file, which is a credential in a place nobody
     * reviews. It is also exempt from signature checks for the same reason -- there is no secret to
     * sign with on the scraper side.
     *
     * Exposed only when the relay was asked for it (`--metrics`). A monitoring endpoint that appears
     * by default is a surface nobody chose, and the whole point of the defaults elsewhere is that the
     * relay binds nothing the operator did not ask for.
     */
    if (method === 'GET' && path === '/metrics') {
      if (!this.metricsEnabled) {
        // 404 rather than 403: a disabled endpoint should look absent, not forbidden. A 403 tells a
        // scanner the surface exists.
        throw new ProtocolError('NOT_FOUND', 'metrics are not enabled on this relay', { hint: 'start the relay with --metrics' });
      }
      const publishedBody = renderMetrics(this.state, { nowMs: this.state.nowMs() });
      // v1.3.10-beta.23: the M7 reliability registry is appended. It renders nothing until a call site records something, so
      // the existing exposition is unchanged on relays that never instrument.
      const registryBody = typeof this.state.metrics?.renderPrometheus === 'function' ? this.state.metrics.renderPrometheus() : '';
      const body = registryBody === '' ? publishedBody : publishedBody + '# reliability registry\n' + registryBody;
      res.writeHead(200, {
        'content-type': METRICS_CONTENT_TYPE,
        'content-length': Buffer.byteLength(body, 'utf8'),
        'cache-control': 'no-store',
      });
      return res.end(body);
    }
    // §5: dispatching tasks needs the operator token, not a device token.
    if (method === 'POST' && path === '/v1/task') {
      const principal = this.authorizeTaskDispatch(req);
      this.enforceSignature(req, { method, signedPath, body: rawBody });
      const body = takeJson();
      if (principal.machine_id && !body.created_by) body.created_by = principal.machine_id;
      const taskGuard = guardTaskBody(body);
      if (taskGuard.ok !== true) {
        return sendJson(res, taskGuard.status, taskGuard.body);
      }
      const controlPlane = assertControlEnvelope(body);
      if (controlPlane.ok !== true) {
        return sendJson(res, controlPlane.status, {
          protocol_version: PROTOCOL_VERSION,
          ok: false,
          error: { code: controlPlane.code, detail: controlPlane.detail },
        });
      }
      const result = this.state.createTask(body);
      return sendJson(res, 200, result);
    }

    /* ---- v1.1.6: reachable WITHOUT a device token ---- */
    this.joinChallenges ??= createJoinChallenges({
      now: () => this.state.nowMs(),
      publicKeyFor: (fingerprint) => this.state.accountKeyFor(fingerprint),
    });
    const admissionPollMatch = /^\/v1\/fleet\/admission\/([^/]+)$/.exec(path);
    if (method === 'GET' && admissionPollMatch && url.searchParams.get('poll_token') !== null) {
      this.admission ??= createAdmission({ now: () => this.state.nowMs() });
      const polled = this.admission.poll(decodeURIComponent(admissionPollMatch[1]), url.searchParams.get('poll_token'));
      if (polled.ok !== true) throw new ProtocolError('NOT_FOUND', 'unknown admission request');
      return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...polled });
    }
    if (method === 'GET' && path === '/v1/fleet/admission/challenge') {
      const issued = this.joinChallenges.issue(url.searchParams.get('fingerprint') ?? '', url.searchParams.get('machine_id') ?? '');
      if (issued.ok !== true) throw new ProtocolError('BAD_REQUEST', 'challenge refused: ' + issued.code, { code: issued.code });
      return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...issued });
    }
    if (method === 'POST' && path === '/v1/fleet/admission/request') {
      const body = takeJson();
      this.admission ??= createAdmission({ now: () => this.state.nowMs() });
      const proof = this.joinChallenges.consume({ challenge_id: body.challenge_id, machine_id: body.machine_id, signature: body.signature });
      if (proof.ok !== true) throw new ProtocolError('UNAUTHORIZED', 'join proof refused: ' + proof.code, { code: proof.code });
      const result = this.admission.requestAdmission({ machine_id: body.machine_id, machine_name: body.machine_name ?? null, account_fingerprint: proof.fingerprint });
      return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...result });
    }

    /**
     * P0 runtime reaper: one operator-only sweep for expired merge claims, lock leases and review
     * due dates. Operators can call it before a deploy or from a timer; it never settles a queue
     * item or touches a live lease.
     */
    if (method === 'POST' && path === '/v1/runtime/reap') {
      const token = bearerToken(req);
      if (token === null || token !== this.operatorToken) {
        throw new ProtocolError('UNAUTHORIZED', 'runtime reaping needs the operator token');
      }
      const swept = this.reapRuntime('http');
      if (swept.ok === false) {
        throw new ProtocolError('RUNTIME_REAP_FAILED', swept.detail ?? 'runtime reaper failed', {
          code: swept.code ?? 'RUNTIME_REAP_FAILED',
        });
      }
      return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...swept });
    }

    /**
     * v1.3.10-beta.14: project-room writes (M4).
     *
     * The operator token still owns global project creation. A paired machine may also create a
     * project, and then owns it: that is what turns "the room is read-only from a tool" into a
     * usable write surface without handing every machine the relay's operator credential.
     */
    if (method === 'POST' && (path === '/v1/projects' || /^\/v1\/projects\/[^/]+\/members$/.test(path))) {
      const token = bearerToken(req);
      const device = token === null ? null : this.state.authenticate(token);
      const isOperator = token !== null && token === this.operatorToken;
      if (!isOperator && device === null) {
        throw new ProtocolError('UNAUTHORIZED', 'creating a project or changing membership needs an operator token or a paired device token');
      }
      const body = takeJson();
      const membersMatch = /^\/v1\/projects\/([^/]+)\/members$/.exec(path);
      if (membersMatch !== null) {
        const target = decodeURIComponent(membersMatch[1]);
        if (!isOperator) {
          const allowed = this.state.projects.mayAct({ projectId: target, member: { kind: 'machine', id: device.machine_id }, action: 'members' });
          if (allowed.ok !== true) {
            try { this.state.metrics.inc('wm_project_room_write_denied_total', { action: 'member_add', reason: allowed.code }); } catch { /* metrics */ }
            throw new ProtocolError('FORBIDDEN_ACTION', 'only a project owner may change membership', { required_role: 'owner', current_role: allowed.current_role ?? null });
          }
        }
        const added = this.state.projects.addMember({ projectId: target, member: { kind: body?.member?.kind, id: body?.member?.id, name: body?.member?.name ?? null }, role: body?.role ?? 'worker' });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, member: added.member, snapshot: this.state.projects.snapshot({ projectId: target }) });
      }
      if (body?.origin !== undefined && body?.origin !== null && (typeof body.origin !== 'object' || Array.isArray(body.origin))) {
        throw new ProtocolError('INVALID_ORIGIN', 'origin must be a JSON object or null', { received: typeof body.origin });
      }
      const createdBy = isOperator
        ? { kind: 'operator', id: typeof body?.created_by?.id === 'string' ? body.created_by.id : 'operator', name: typeof body?.created_by?.name === 'string' ? body.created_by.name : null }
        : { kind: 'machine', id: device.machine_id, name: device.machine_name ?? null };
      const created = this.state.projects.createProject({
        name: body?.name,
        origin: body?.origin ?? null,
        createdBy,
      });
      const createdId = created.project.project.project_id;
      if (Array.isArray(body?.members)) {
        for (const entry of body.members) {
          this.state.projects.addMember({ projectId: createdId, member: { kind: entry?.kind, id: entry?.id, name: entry?.name ?? null }, role: entry?.role ?? 'worker' });
        }
      }
      return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, project: this.state.projects.snapshot({ projectId: createdId }) });
    }

    /**
     * P0 write surface: members beyond add, settings, and an explicit project event append. Every
     * mutation is role-checked against the project room, and a refusal is counted so an operator can
     * see "the tool tried and was told no" without reading every response.
     */
    const roomWriteMatch = /^\/v1\/projects\/([^/]+)\/(members\/(?:remove|role)|settings|events)$/.exec(path);
    if (method === 'POST' && roomWriteMatch !== null) {
      const projectId = decodeURIComponent(roomWriteMatch[1]);
      const actionName = roomWriteMatch[2];
      const token = bearerToken(req);
      const device = token === null ? null : this.state.authenticate(token);
      const isOperator = token !== null && token === this.operatorToken;
      if (!isOperator && device === null) throw new ProtocolError('UNAUTHORIZED', 'project writes need a paired device token');
      const actionLabel = actionName === 'settings' ? 'settings_update' : actionName === 'events' ? 'event_append' : 'member_manage';
      if (!isOperator) {
        const requiredAction = actionName === 'settings' ? 'settings' : actionName === 'events' ? 'dispatch' : 'members';
        const allowed = this.state.projects.mayAct({ projectId, member: { kind: 'machine', id: device.machine_id }, action: requiredAction });
        if (allowed.ok !== true) {
          try { this.state.metrics.inc('wm_project_room_write_denied_total', { action: actionLabel, reason: allowed.code }); } catch { /* metrics */ }
          throw new ProtocolError('FORBIDDEN_ACTION', 'project role does not allow this write', { action: requiredAction, required_role: allowed.required_role ?? null, current_role: allowed.current_role ?? null });
        }
      }
      const body = takeJson();
      if (actionName === 'settings') {
        const updated = this.state.projects.updateSettings({ projectId, settings: body?.settings, actor: isOperator ? { kind: 'operator', id: 'operator' } : { kind: 'machine', id: device.machine_id } });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, ...updated });
      }
      if (actionName === 'events') {
        const appended = this.state.projects.appendEvent({
          projectId,
          type: typeof body?.type === 'string' && body.type !== '' ? body.type : 'event.appended',
          actor: isOperator ? { kind: 'operator', id: 'operator' } : { kind: 'machine', id: device.machine_id },
          payload: body?.payload ?? {},
        });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, event: appended.event });
      }
      const member = { kind: body?.member?.kind, id: body?.member?.id };
      if (actionName === 'members/remove') {
        const removed = this.state.projects.removeMember({ projectId, member });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, removed });
      }
      const changed = this.state.projects.setRole({ projectId, member, role: body?.role });
      return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, ...changed });
    }

    /**
     * P0 reviews: a patch is reviewed as a content-addressed object. Create is a worker act,
     * decisions are a maintainer act, and the gate answers the merge queue's exact question.
     */
    const reviewMatch = /^\/v1\/projects\/([^/]+)\/reviews(?:\/([^/]+))?(?:\/(decisions|gate))?$/.exec(path);
    if (reviewMatch !== null) {
      const projectId = decodeURIComponent(reviewMatch[1]);
      if (projectId === this.state.defaultProjectId) throw new ProtocolError('BAD_REQUEST', 'reviews require an explicit project; the default project has no membership table');
      const reviewId = reviewMatch[2] === undefined ? null : decodeURIComponent(reviewMatch[2]);
      const reviewAction = reviewMatch[3] ?? null;
      const token = bearerToken(req);
      const device = token === null ? null : this.state.authenticate(token);
      if (device === null) throw new ProtocolError('UNAUTHORIZED', 'reviews need a paired device token');
      const member = { kind: 'machine', id: device.machine_id };
      const roleOf = (candidate) => {
        if (candidate?.kind !== 'machine') return null;
        const entry = this.state.projects.memberOf({ projectId, member: { kind: candidate.kind, id: candidate.id } });
        return entry?.role ?? null;
      };
      if (method === 'GET' && reviewId === null) {
        const allowed = this.state.projects.mayAct({ projectId, member, action: 'read' });
        if (allowed.ok !== true) throw new ProtocolError('FORBIDDEN_ACTION', 'not a member of this project');
        const status = url.searchParams.get('status');
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, reviews: this.state.reviews.list({ projectId, status: status === null ? null : String(status) }) });
      }
      if (method === 'GET' && reviewId === 'gate') {
        const sha256 = url.searchParams.get('sha256');
        const allowed = this.state.projects.mayAct({ projectId, member, action: 'read' });
        if (allowed.ok !== true) throw new ProtocolError('FORBIDDEN_ACTION', 'not a member of this project');
        const gate = this.state.reviewGate({ projectId, sha256 });
        return sendJson(res, gate.ok === true ? 200 : 409, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...gate });
      }
      if (method === 'GET' && reviewId !== null && reviewAction === null) {
        const review = this.state.reviews.get({ reviewId });
        if (review === null || review.project_id !== projectId) throw new ProtocolError('NOT_FOUND', 'unknown review', { review_id: reviewId });
        const allowed = this.state.projects.mayAct({ projectId, member, action: 'read' });
        if (allowed.ok !== true) throw new ProtocolError('FORBIDDEN_ACTION', 'not a member of this project');
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, review });
      }
      if (method === 'POST' && reviewId === null) {
        const allowed = this.state.projects.mayAct({ projectId, member, action: 'artifact' });
        if (allowed.ok !== true) throw new ProtocolError('FORBIDDEN_ACTION', 'review requests need a worker role');
        const body = takeJson();
        const reviewers = Array.isArray(body?.reviewers) ? body.reviewers.map((entry) => ({ kind: entry?.kind ?? 'machine', id: entry?.id })) : [];
        const created = this.state.reviews.create({
          projectId,
          target: { kind: body?.target?.kind ?? 'patch', sha256: body?.target?.sha256, source_task_id: body?.target?.source_task_id ?? null, diffstat: body?.target?.diffstat ?? null },
          requestedBy: member,
          reviewers,
          requiredApprovals: Number.isInteger(body?.required_approvals) ? body.required_approvals : 1,
          dueAt: typeof body?.due_at === 'string' ? body.due_at : null,
          roleOf,
          allowSelfReview: body?.allow_self_review === true && allowed.role === 'owner',
        });
        return sendJson(res, created.ok === true ? 200 : 403, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...created });
      }
      if (method === 'POST' && reviewId !== null && reviewAction === 'decisions') {
        const allowed = this.state.projects.mayAct({ projectId, member, action: 'merge' });
        if (allowed.ok !== true) throw new ProtocolError('FORBIDDEN_ACTION', 'review decisions need a maintainer role');
        const body = takeJson();
        const decided = this.state.reviews.decide({
          reviewId,
          reviewer: member,
          decision: body?.decision,
          comment: body?.comment ?? null,
          findings: Array.isArray(body?.findings) ? body.findings : [],
        });
        return sendJson(res, decided.ok === true ? 200 : 403, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...decided });
      }
      throw new ProtocolError('BAD_REQUEST', 'reviews accept list/get/create/decide or GET gate?sha256=', { method, path });
    }


    /**
     * v1.3.12-beta.2: grant administration (execution-authorization model).
     *
     * Revoking is an operator act: it stops one authorisation from being dispatched. The task list is the audit view --
     * every task that carried a grant, with the argv hash and key id it was authorised under -- and deliberately returns
     * only operator-readable data, never result bodies.
     */
      /**
       * v1.6.2: whole-relay fleet overview for an operator. Aggregate counts are public on /healthz;
       * the per-fleet rows are not, because they name other accounts fleets.
       */
      if (method === 'GET' && path === '/v1/fleets') {
        const auth = this.authorizeTaskDispatch(req);
        if (auth.role !== 'operator') throw new ProtocolError('OPERATOR_REQUIRED', 'listing fleets is an operator view');
        const summary = this.state.fleetSummary();
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, ...summary });
      }

    if (path === '/v1/grants/revoke' || path === '/v1/grants') {
      const auth = this.authorizeTaskDispatch(req);
      if (auth.role !== 'operator') throw new ProtocolError('OPERATOR_REQUIRED', 'only the operator may administer grants');
      if (method === 'POST' && path === '/v1/grants/revoke') {
        const body = takeJson();
        const revoked = this.state.revokeGrant({ grantId: body?.grant_id, reason: body?.reason ?? null });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...revoked });
      }
      if (method === 'GET' && path === '/v1/grants') {
        const audit = this.state.grantedTasks();
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, ...audit });
      }
      throw new ProtocolError('BAD_REQUEST', 'grants accept GET (audit) or POST /revoke', { method, path });
    }

    /**
     * v1.3.13-beta.4: project refs and the merge queue (task model: branch, merge, conflict).
     *
     * Reads take the device token of a paired machine; advancing a ref and settling a queue item are operator acts, because
     * they state where the branch is and what a patch did. A merge that would move the head from a base that is no longer
     * current is refused and the item stays queued -- the model never silently rewrites history.
     */
    const refsMatch = /^\/v1\/projects\/([^/]+)\/refs(?:\/advance)?$/.exec(path);
    if (refsMatch !== null) {
      const projectId = decodeURIComponent(refsMatch[1]);
      const wantsAdvance = path.endsWith('/advance');
      if (!wantsAdvance && method === 'GET') {
        const token = bearerToken(req);
        if (token === null || this.state.authenticate(token) === null) throw new ProtocolError('UNAUTHORIZED', 'reading refs needs a paired device token');
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, refs: this.state.refs.listRefs({ projectId }) });
      }
      if (wantsAdvance && method === 'POST') {
        const auth = this.authorizeTaskDispatch(req);
        if (auth.role !== 'operator') throw new ProtocolError('OPERATOR_REQUIRED', 'advancing a ref is an operator act');
        const body = takeJson();
        const moved = this.state.refs.advance({ projectId, branch: body?.branch, from: body?.from ?? null, to: body?.to, reason: body?.reason ?? null });
        return sendJson(res, moved.ok === true ? 200 : 409, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...moved });
      }
      throw new ProtocolError('BAD_REQUEST', 'refs accept GET or POST /advance', { method, path });
    }
    const mergeMatch = /^\/v1\/projects\/([^/]+)\/merge-queue(?:\/([^/]+))?(?:\/(claim|release|complete))?$/.exec(path);
    if (mergeMatch !== null) {
      const projectId = decodeURIComponent(mergeMatch[1]);
      const queueId = mergeMatch[2] === undefined ? null : decodeURIComponent(mergeMatch[2]);
      const action = mergeMatch[3] ?? null;
      if (method === 'GET' && queueId === null) {
        const token = bearerToken(req);
        if (token === null || this.state.authenticate(token) === null) throw new ProtocolError('UNAUTHORIZED', 'reading the merge queue needs a paired device token');
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, items: this.state.refs.listQueue({ projectId }) });
      }
      const token = bearerToken(req);
      const device = token === null ? null : this.state.authenticate(token);
      const isOperator = token !== null && token === this.operatorToken;
      if (!isOperator && device === null) throw new ProtocolError('UNAUTHORIZED', 'merge queue mutations need an operator or paired device token');
      const holder = isOperator ? null : device.machine_id;
      const requireMerge = () => {
        if (isOperator) return;
        const allowed = this.state.projects.mayAct({ projectId, member: { kind: 'machine', id: device.machine_id }, action: 'merge' });
        if (allowed.ok !== true) throw new ProtocolError('FORBIDDEN_ACTION', 'merge queue mutations need a maintainer role', { required_role: 'maintainer', current_role: allowed.current_role ?? null });
      };
      if (method === 'POST' && queueId === null) {
        if (!isOperator) throw new ProtocolError('OPERATOR_REQUIRED', 'enqueueing a patch is an operator act');
        const body = takeJson();
        const gate = this.state.reviewGate({ projectId, sha256: body?.patch_sha256 });
        if (gate.ok !== true) {
          try { this.state.metrics.inc('wm_merge_gate_refused_total', { reason: String(gate.code ?? 'REVIEW_REQUIRED') }); } catch { /* metrics */ }
          return sendJson(res, 409, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...gate });
        }
        const queued = this.state.refs.enqueue({ projectId, branch: body?.branch, patchSha256: body?.patch_sha256, baseCommit: body?.base_commit, sourceTaskId: body?.source_task_id ?? null });
        return sendJson(res, queued.ok === true ? 200 : 400, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...queued, review: gate.required === true ? { review_id: gate.review_id } : null });
      }
      if (method === 'POST' && queueId !== null && action === 'claim') {
        requireMerge();
        const body = takeJson();
        const claimed = this.state.refs.claim({ queueId, holder: typeof body?.holder === 'string' && body.holder !== '' ? body.holder : holder, ttlMs: Number(body?.ttl_ms) });
        return sendJson(res, claimed.ok === true ? 200 : 409, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...claimed });
      }
      if (method === 'POST' && queueId !== null && action === 'release') {
        requireMerge();
        const body = takeJson();
        const released = this.state.refs.release({ queueId, holder: typeof body?.holder === 'string' && body.holder !== '' ? body.holder : holder });
        return sendJson(res, released.ok === true ? 200 : 409, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...released });
      }
      if (method === 'POST' && queueId !== null && action === 'complete') {
        requireMerge();
        const body = takeJson();
        const queuedItem = this.state.refs.listQueue({ projectId }).find((item) => item.queue_id === queueId);
        if (queuedItem === undefined) throw new ProtocolError('NOT_FOUND', 'unknown merge queue item', { queue_id: queueId });
        if (typeof body?.patch_sha256 === 'string' && body.patch_sha256 !== queuedItem.patch_sha256) {
          return sendJson(res, 409, {
            protocol_version: PROTOCOL_VERSION,
            rabbit_time: this.state.nowIso(),
            ok: false,
            code: 'MERGE_PATCH_BINDING_MISMATCH',
            queue_patch_sha256: queuedItem.patch_sha256,
          });
        }
        const gate = this.state.reviewGate({ projectId, sha256: queuedItem.patch_sha256 });
        if (gate.ok !== true) {
          try { this.state.metrics.inc('wm_merge_gate_refused_total', { reason: String(gate.code ?? 'REVIEW_REQUIRED') }); } catch { /* metrics */ }
          return sendJson(res, 409, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...gate });
        }
        const settled = this.state.refs.complete({
          queueId,
          outcome: body?.outcome,
          headCommit: body?.head_commit ?? null,
          conflictSha256: body?.conflict_sha256 ?? null,
          holder: typeof body?.holder === 'string' && body.holder !== '' ? body.holder : holder,
          evidence: body?.evidence ?? null,
        });
        return sendJson(res, settled.ok === true ? 200 : 409, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...settled });
      }
      throw new ProtocolError('BAD_REQUEST', 'merge queue accepts GET, POST enqueue, /claim, /release or /complete', { method, path });
    }

    /**
     * v1.3.14-beta.1 (collaboration model): shared objects. Two clients in the same project read the SAME board and the SAME
     * artifact index; before this they each filtered the global task list and disagreed as soon as one of them looked late.
     */
    const sharedMatch = /^\/v1\/projects\/([^/]+)\/(board|artifacts)$/.exec(path);
    if (sharedMatch !== null) {
      const projectId = decodeURIComponent(sharedMatch[1]);
      const resource = sharedMatch[2];
      const readDevice = () => {
        const token = bearerToken(req);
        const caller = token === null ? null : this.state.authenticate(token);
        if (caller === null) throw new ProtocolError('UNAUTHORIZED', 'reading a project object needs a paired device token');
        return caller;
      };
      if (method === 'GET') {
        const caller = readDevice();
        const snapshot = this.state.projectSnapshot(projectId);
        const isDefault = snapshot.project.project_id === this.state.defaultProjectId;
        if (!isDefault) {
          const member = this.state.projects.memberOf({ projectId, member: { kind: 'machine', id: caller.machine_id } });
          if (member === null) throw new ProtocolError('NOT_FOUND', 'unknown project', { project_id: projectId });
        }
        if (resource === 'board') return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, ...this.state.projectBoard({ projectId }) });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, artifacts: this.state.listArtifacts({ projectId }) });
      }
      if (method === 'POST' && resource === 'artifacts') {
        const auth = this.authorizeTaskDispatch(req);
        if (auth.role !== 'operator') throw new ProtocolError('OPERATOR_REQUIRED', 'registering a project artifact is an operator act');
        const body = takeJson();
        const registered = this.state.registerArtifact({ projectId, sha256: body?.sha256, bytes: body?.bytes, kind: body?.kind ?? 'artifact', sourceTaskId: body?.source_task_id ?? null });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...registered });
      }
      throw new ProtocolError('BAD_REQUEST', 'project objects accept GET, or POST artifacts', { method, path });
    }

    /**
     * v1.3.14-beta.2 (collaboration model): decisions and project memory as shared objects. The board answers "what is
     * happening", these answer "what did we agree" -- and both are one object per project, not a per-client copy.
     */
    const knowledgeMatch = /^\/v1\/projects\/([^/]+)\/(decisions|memory)$/.exec(path);
    if (knowledgeMatch !== null) {
      const projectId = decodeURIComponent(knowledgeMatch[1]);
      const resource = knowledgeMatch[2];
      const readDevice = () => {
        const token = bearerToken(req);
        const caller = token === null ? null : this.state.authenticate(token);
        if (caller === null) throw new ProtocolError('UNAUTHORIZED', 'reading a project object needs a paired device token');
        return caller;
      };
      const requireReadable = (caller) => {
        const snapshot = this.state.projectSnapshot(projectId);
        if (snapshot.project.project_id === this.state.defaultProjectId) return;
        const member = this.state.projects.memberOf({ projectId, member: { kind: 'machine', id: caller.machine_id } });
        if (member === null) throw new ProtocolError('NOT_FOUND', 'unknown project', { project_id: projectId });
      };
      if (method === 'GET') {
        const caller = readDevice();
        requireReadable(caller);
        if (resource === 'decisions') return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, decisions: this.state.listDecisions({ projectId }) });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, document: this.state.getProjectMemory({ projectId }) });
      }
      const auth = this.authorizeTaskDispatch(req);
      if (auth.role !== 'operator') throw new ProtocolError('OPERATOR_REQUIRED', 'writing shared project objects is an operator act');
      const body = takeJson();
      if (method === 'POST' && resource === 'decisions') {
        const added = this.state.addDecision({ projectId, title: body?.title, text: body?.text ?? null, actor: { kind: 'operator', id: 'operator' }, refs: body?.refs ?? {}, kind: body?.kind ?? 'decision' });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...added });
      }
      if (method === 'PUT' && resource === 'memory') {
        const updated = this.state.setProjectMemory({ projectId, text: body?.text, actor: { kind: 'operator', id: 'operator' } });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...updated });
      }
      throw new ProtocolError('BAD_REQUEST', 'decisions accept GET/POST, memory accepts GET/PUT', { method, path });
    }

    /**
     * v1.3.14-beta.3 (collaboration model): notifications for shared-object events. The rows are broadcast to project
     * members, read with a per-reader watermark, and deduplicated inside the notifications module; a client that reconnects
     * asks for everything after its watermark instead of re-reading the whole event stream.
     */
    const notifyMatch = /^\/v1\/projects\/([^/]+)\/notifications(?:\/(unread|read))?$/.exec(path);
    if (notifyMatch !== null) {
      const projectId = decodeURIComponent(notifyMatch[1]);
      const action = notifyMatch[2] ?? null;
      const token = bearerToken(req);
      const caller = token === null ? null : this.state.authenticate(token);
      if (caller === null) throw new ProtocolError('UNAUTHORIZED', 'notifications need a paired device token');
      const snapshot = this.state.projectSnapshot(projectId);
      if (snapshot.project.project_id !== this.state.defaultProjectId) {
        const member = this.state.projects.memberOf({ projectId, member: { kind: 'machine', id: caller.machine_id } });
        if (member === null) throw new ProtocolError('NOT_FOUND', 'unknown project', { project_id: projectId });
      }
      const reader = { kind: 'machine', id: caller.machine_id };
      if (method === 'GET' && action === null) {
        const url = new URL(req.url, 'http://relay.invalid');
        const sinceMs = Number(url.searchParams.get('since_ms') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 200);
        const listed = this.state.notifications.list({ projectId, sinceMs: Number.isFinite(sinceMs) ? sinceMs : 0, limit: Number.isFinite(limit) ? Math.max(1, Math.min(500, limit)) : 200 });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, ...listed });
      }
      if (method === 'GET' && action === 'unread') return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, ...this.state.notifications.unread({ projectId, reader }) });
      if (method === 'POST' && action === 'read') {
        const body = takeJson();
        const marked = this.state.notifications.markRead({ projectId, reader, watermarkMs: body?.watermark_ms });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...marked });
      }
      throw new ProtocolError('BAD_REQUEST', 'notifications accept GET, GET /unread or POST /read', { method, path });
    }

    /**
     * v1.3.14-beta.4 (collaboration model): a project-scoped SSE stream.
     *
     * `ready` names the project and its last event seq, `since_seq` replays the room events a client missed, then every new
     * room event is pushed as `project.event`. Clients in the same project therefore apply the same ordered events instead
     * of each polling a different view.
     */
    const projectStreamMatch = /^\/v1\/projects\/([^/]+)\/stream$/.exec(path);
    if (projectStreamMatch !== null && method === 'GET') {
      const projectId = decodeURIComponent(projectStreamMatch[1]);
      const token = bearerToken(req);
      const caller = token === null ? null : this.state.authenticate(token);
      if (caller === null) throw new ProtocolError('UNAUTHORIZED', 'project events need a paired device token');
      const snapshot = this.state.projectSnapshot(projectId);
      if (snapshot.project.project_id !== this.state.defaultProjectId) {
        const member = this.state.projects.memberOf({ projectId, member: { kind: 'machine', id: caller.machine_id } });
        if (member === null) throw new ProtocolError('NOT_FOUND', 'unknown project', { project_id: projectId });
      }
      const sinceRaw = url.searchParams.get('since_seq');
      const sinceSeq = sinceRaw !== null && /^[0-9]+$/.test(sinceRaw) ? Number(sinceRaw) : 0;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      const frame = (entry) => {
        try { res.write('id: ' + entry.seq + '\nevent: project.event\ndata: ' + JSON.stringify({ project_id: entry.project_id, seq: entry.seq, type: entry.type, payload: entry.payload }) + '\n\n'); } catch { /* closed */ }
      };
      const replayed = this.state.projects.events({ projectId, sinceSeq, limit: 500 });
      if (replayed.truncated === true) {
        // An aborted stream that missed more events than one page holds must be told so explicitly;
        // otherwise it believes ready.last_event_seq is the whole story.
        res.write('event: notice\ndata: ' + JSON.stringify({ code: 'PROJECT_REPLAY_TRUNCATED', project_id: projectId, next_seq: replayed.next_seq, latest_seq: replayed.latest_seq, remaining: replayed.remaining }) + '\n\n');
      }
      res.write('event: ready\ndata: ' + JSON.stringify({ protocol_version: PROTOCOL_VERSION, project_id: projectId, last_event_seq: replayed.latest_seq ?? replayed.next_seq, replayed_through: replayed.next_seq }) + '\n\n');
      for (const entry of replayed.events) frame(entry);
      const unsubscribe = this.state.onProjectEvent((entry) => { if (entry.project_id === projectId) frame(entry); });
      const keepalive = setInterval(() => { try { res.write(': keepalive\n\n'); } catch { /* closed */ } }, this.keepaliveMs);
      let closed = false;
      const done = () => { if (closed) return; closed = true; clearInterval(keepalive); unsubscribe(); try { res.end(); } catch { /* already closed */ } };
      req.on('close', done);
      res.on('close', done);
      return true;
    }

    /* ---- everything below requires `Authorization: Bearer <device_token>` ---- */
    const token = bearerToken(req);
    const device = token ? this.state.authenticate(token) : null;
    if (!device) {
      throw new ProtocolError('UNAUTHORIZED', 'missing or invalid device_token', {});
    }
    this.state.touchDevice(device.machine_id);

    /**
     * Short-lived TURN credentials. The relay holds the coturn shared secret; a paired device
     * gets an expiry-prefixed username and its HMAC, never the secret. The same route is
     * deliberately device-only: an operator token is not a peer and does not need relay
     * allocation.
     */
    if (method === 'GET' && path === '/v1/turn-credentials') {
      if (this.turnCredentials === null) {
        throw new ProtocolError('NOT_FOUND', 'TURN credentials are not configured on this relay', {
          code: 'TURN_NOT_CONFIGURED',
        });
      }
      const url = new URL(req.url ?? '/', 'http://w2m-relay.invalid');
      const requestedTtl = url.searchParams.get('ttl');
      const issued = this.turnCredentials.issue({
        machineId: device.machine_id,
        ...(requestedTtl === null ? {} : { ttlSeconds: Number(requestedTtl) }),
      });
      if (issued.ok !== true) {
        throw new ProtocolError('BAD_REQUEST', 'could not issue TURN credentials', { code: issued.code });
      }
      return sendJson(res, 200, {
        protocol_version: PROTOCOL_VERSION,
        rabbit_time: this.state.nowIso(),
        ...issued,
      });
    }

    const projectLockMatch = /^\/v1\/projects\/([^/]+)\/locks(?:\/([^/]+)(?:\/(renew))?)?$/.exec(path);
    if (projectLockMatch !== null && method !== undefined) {
      const projectId = decodeURIComponent(projectLockMatch[1]);
      const lockId = projectLockMatch[2] === undefined ? null : decodeURIComponent(projectLockMatch[2]);
      const action = projectLockMatch[3] ?? null;
      const roomMember = { kind: 'machine', id: device.machine_id };
      const snapshot = this.state.projectSnapshot(projectId);
      const isDefault = snapshot.project.project_id === this.state.defaultProjectId;
      const membership = isDefault ? { role: 'worker' } : this.state.projects.memberOf({ projectId, member: roomMember });
      if (membership === null) return sendJson(res, 404, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: false, error: { code: 'NOT_FOUND', message: 'unknown project' } });
      const roleRank = { observer: 0, worker: 1, maintainer: 2, owner: 3 };
      const canWrite = roleRank[membership.role] >= roleRank.worker;
      if (method === 'GET' && lockId === null) {
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, locks: this.state.locks.list({ projectId }) });
      }
      if (method === 'POST' && lockId === null) {
        if (!canWrite) return sendJson(res, 403, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: false, error: { code: 'FORBIDDEN_ACTION', message: 'acquiring a lock needs worker or above', required_role: 'worker', current_role: membership.role } });
        const body = takeJson();
        let acquired;
        try {
          acquired = this.state.locks.acquire({ projectId, kind: body?.kind, target: body?.target, holder: { kind: "machine", id: device.machine_id }, reason: body?.reason ?? null, leaseMs: Number.isFinite(body?.lease_ms) ? body.lease_ms : undefined });
        } catch (error) {
          if (error?.name === 'LockError') throw new ProtocolError(error.code, error.message, error.detail ?? {});
          throw error;
        }
        if (acquired.ok === true) this.state.metrics?.inc('wm_lock_acquired_total', { kind: String(body?.kind ?? '') });
        else if (acquired.code === 'LOCK_HELD') this.state.metrics?.inc('wm_lock_conflict_total', { kind: String(body?.kind ?? '') });
        return sendJson(res, acquired.ok ? 200 : 409, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...acquired });
      }
      if (method === 'POST' && lockId !== null && action === 'renew') {
        const renewed = this.state.locks.renew({ projectId, lockId, holder: { kind: "machine", id: device.machine_id } });
        return sendJson(res, renewed.ok ? 200 : 409, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...renewed });
      }
      if (method === 'DELETE' && lockId !== null) {
        const force = url.searchParams.get('force') === '1';
        const reason = url.searchParams.get('reason');
        const released = force
          ? this.state.locks.forceRelease({ projectId, lockId, actor: { kind: "machine", id: device.machine_id }, actorRole: membership.role, reason })
          : this.state.locks.release({ projectId, lockId, holder: { kind: "machine", id: device.machine_id } });
        return sendJson(res, released.ok ? 200 : 409, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...released });
      }
      return sendJson(res, 405, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'unsupported lock operation' } });
    }

    /**
     * v1.3.10-beta.14: project-room reads (M4). Below the device guard, so the device is already authenticated.
     *
     * A machine sees the default project and the projects it is a member of; a project it is not a member of answers
     * NOT_FOUND, so a project existence is not leaked. The snapshot carries last_event_seq, and the events route returns
     * the slice after since_seq, which is what lets a client resume after a disconnect.
     */
    if (method === 'GET' && (path === '/v1/projects' || path.startsWith('/v1/projects/'))) {
      const match = /^\/v1\/projects(?:\/([^/]+))?(?:\/(events|members))?$/.exec(path);
      if (match === null) throw new ProtocolError('NOT_FOUND', 'unknown route', { path });
      const projectId = match[1] === undefined ? null : decodeURIComponent(match[1]);
      const sub = match[2] ?? null;
      const readSnapshot = (id) => {
        let snapshot;
        try {
          snapshot = this.state.projectSnapshot(id);
        } catch (error) {
          if (error?.code === 'BAD_REQUEST' || error?.code === 'PROJECT_NOT_FOUND') throw new ProtocolError('NOT_FOUND', 'unknown project', { project_id: id });
          throw error;
        }
        if (snapshot.project.project_id === this.state.defaultProjectId) return snapshot;
        const member = this.state.projects.memberOf({ projectId: id, member: { kind: 'machine', id: device.machine_id } });
        if (member === null) throw new ProtocolError('NOT_FOUND', 'unknown project', { project_id: id });
        return snapshot;
      };
      if (projectId === null) {
        const mine = this.state.projects.listProjects({ member: { kind: 'machine', id: device.machine_id } }).projects;
        if (!mine.some((project) => project.project_id === this.state.defaultProjectId)) mine.unshift({ project_id: this.state.defaultProjectId, name: 'default', origin: null });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, projects: mine });
      }
      if (sub === null) return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, ...readSnapshot(projectId) });
      if (sub === 'events') {
        readSnapshot(projectId);
        const raw = url.searchParams.get('since_seq');
        const sinceSeq = raw !== null && /^[0-9]+$/.test(raw) ? Number(raw) : 0;
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, ...this.state.projectEvents(projectId, { sinceSeq }) });
      }
      throw new ProtocolError('BAD_REQUEST', 'unsupported project route', { method, path });
    }


    // v0.3.0 §9: writes are always checked (tolerating unsigned unless required);
    // reads are only checked when the relay was explicitly told to require
    // signatures. See `enforceSignature` for the reasoning.
    this.enforceSignature(req, { method, signedPath, body: rawBody });

    /* ---- v1.2.5: members and read watermarks ---- */

    if (method === 'GET' && path === '/v1/fleet/members') {
      return sendJson(res, 200, {
        protocol_version: PROTOCOL_VERSION,
        rabbit_time: this.state.nowIso(),
        ok: true,
        members: this.state.listMembers(),
      });
    }
    const readMatch = path.match(/^\/v1\/fleet\/read\/([^/]+)$/);
    if (readMatch !== null) {
      const sessionId = decodeURIComponent(readMatch[1]);
      if (method === 'PUT') {
        const body = takeJson();
        const controlPlane = assertControlEnvelope(body);
        if (controlPlane.ok !== true) {
          return sendJson(res, controlPlane.status, {
            protocol_version: PROTOCOL_VERSION,
            ok: false,
            error: { code: controlPlane.code, detail: controlPlane.detail },
          });
        }
        const markInput = {
          at_ms: Number.isFinite(body.at_ms) ? body.at_ms : this.state.nowMs(),
          message_id: typeof body.message_id === 'string' ? body.message_id : null,
        };
        const marked = this.state.markRead(sessionId, device.machine_id, markInput);
        if (marked.ok !== true) return sendJson(res, 400, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: marked.code } });
        // Phase 2: read watermarks are durable and replicated, so unread counts agree on standbys.
        try {
          this.chatStore?.appendRead({
            origin: this._recordOriginId(),
            session_id: sessionId,
            machine_id: device.machine_id,
            at_ms: markInput.at_ms,
            message_id: markInput.message_id,
          });
        } catch (err) {
          this._log(`[w2m-rabbit] chat read-mark persistence failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, ...marked });
      }
      if (method === 'GET') {
        this.fleetMessages ??= createFleetMessages({ now: () => this.state.nowMs() });
        const mark = this.state.readMark(sessionId, device.machine_id);
        const listed = this.fleetMessages.list({ session_id: sessionId, limit: 200, for_machine_id: device.machine_id });
        const messages = listed.ok === true ? listed.messages : [];
        const floor = mark === null ? 0 : mark.at_ms;
        const unread = messages.filter((message) => Number.isFinite(message?.at_ms) && message.at_ms > floor && message.machine_id !== device.machine_id).length;
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ok: true, session_id: sessionId, mark, unread });
      }
      return sendJson(res, 405, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: 'METHOD_NOT_ALLOWED' } });
    }
    if (method === 'GET' && path === '/v1/stream') {
      return this.handleStream(req, res, url, device);
    }
    if (method === 'POST' && path === '/v1/heartbeat') {
      const body = takeJson();
      body.machine_id = body.machine_id ?? device.machine_id;
      const result = this.state.heartbeat(body);
      return sendJson(res, 200, result);
    }
    if (method === 'POST' && path === '/v1/result') {
      const body = takeJson();
      // Default: hard-refuse any result envelope carrying data-plane fields (stdout/stderr heads,
      // command argv, untracked, diff numstat, blob pointers, ...). The legacy window that accepted
      // old envelopes and projected them is explicit opt-in only: W2M_DATA_PLANE_GUARD=window. It is
      // logged as a written waiver and annotated on the response; there is no silent bypass.
      const dataPlaneGuardMode = String(process.env.W2M_DATA_PLANE_GUARD ?? 'enforce');
      const resultGuard = guardResultEnvelope(body);
      if (resultGuard.ok !== true && dataPlaneGuardMode !== 'window') {
        return sendJson(res, resultGuard.status, resultGuard.body);
      }
      if (resultGuard.ok !== true) {
        this._log(`[w2m-rabbit] !! W2M_DATA_PLANE_GUARD=window: legacy result envelope accepted after projection; refused fields: ${JSON.stringify(resultGuard.body?.detail?.fields ?? [])}`);
      }
      const result = this.state.submitResult(body);
      const { _instanceKey, ...clean } = result;
      return sendJson(res, 200, { ...clean, ...(dataPlaneGuardMode === 'window' ? { data_plane_guard: 'window' } : {}) });
    }

    if (method === 'GET' && path === '/v1/devices') {
        /**
         * v1.5.5: device enumeration is fleet-scoped.
         *
         * This endpoint used to return every device on the relay; state.mjs even recorded the narrowing
         * as a pending step. The observation that forced it: another account's machine (its own fleet id,
         * its own fleet key) appeared in this fleet's machine list -- correct fleet binding, wrong list.
         *
         * Migration rule, the same one task dispatch already obeys: a relay with no fleet configured
         * keeps the historical behaviour for fleetless devices, a scoped relay serves its own fleet, and
         * a fleet-bound device always sees exactly its own fleet and nothing else.
         */
        const callerFleet = typeof device?.fleet_id === 'string' && device.fleet_id !== '' ? device.fleet_id : null;
        const relayFleet = this.state.fleetId ?? null;
        const allDevices = this.state.listDevices();
        const devices = callerFleet === null
          ? (relayFleet === null ? allDevices : allDevices.filter((entry) => entry.fleet_id === relayFleet))
          : allDevices.filter((entry) => entry.fleet_id === callerFleet);
        return sendJson(res, 200, {
          protocol_version: PROTOCOL_VERSION,
          rabbit_time: this.state.nowIso(),
          devices,
          });
      }
      if (method === 'GET' && path === '/v1/tasks') {
      const rawLimit = url.searchParams.get('limit');
      let limit = 50;
      if (rawLimit !== null) {
        limit = Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1) {
          throw new ProtocolError('BAD_REQUEST', 'limit must be a positive integer', { limit: rawLimit });
        }
      }
      return sendJson(res, 200, {
        protocol_version: PROTOCOL_VERSION,
        rabbit_time: this.state.nowIso(),
        tasks: this.state.listTasks({ limit, fleetId: device.fleet_id ?? null }),
      });
    }

    const taskMatch = /^\/v1\/tasks\/([^/]+)$/.exec(path);
    const reportMatch = /^\/v1\/tasks\/([^/]+)\/report$/.exec(path);
    // v0.3.0: cross-machine RTT status. The plugin may run on a different machine
    // than the agent, so this has to come from the relay, not from a local file.
    const agentStatusMatch = /^\/v1\/agents\/([^/]+)\/status$/.exec(path);
    // v0.3.9: P2P candidate rendezvous. `/announce` is checked before the read route
    // so that a machine literally named "announce" cannot shadow it.
    const peerReadMatch = /^\/v1\/peer\/([^/]+)$/.exec(path);
    /* ---- v1.1.6 admission ---- */
    const admissionDecideMatch = /^\/v1\/fleet\/admission\/([^/]+)\/decide$/.exec(path);
    const memberRemoveMatch = /^\/v1\/fleet\/members\/([^/]+)\/remove$/.exec(path);
    const removalVoteMatch = /^\/v1\/fleet\/removals\/([^/]+)\/vote$/.exec(path);

    /* ---- v0.3.9 P2P signalling ---- */
    if (method === 'POST' && path === '/v1/peer/announce') {
      const body = takeJson();
      try {
        // `device.machine_id`, never `body.machine_id`: a paired machine may only
        // announce addresses for itself, or it could aim a peer's punch at a third party.
        const result = this.peers.announce(device.machine_id, body);
        return sendJson(res, 200, {
          protocol_version: PROTOCOL_VERSION,
          rabbit_time: this.state.nowIso(),
          ...result,
        });
      } catch (error) {
        throw new ProtocolError('BAD_REQUEST', error.message, { code: error.code ?? 'BAD_ANNOUNCEMENT' });
      }
    }

    /* ---- v3.9.3 P2P pairing invites (control plane only) ---- */
    const inviteMatch = /^\/v1\/peer\/invite\/([^/]+)\/(accept|decline|status)$/.exec(path);
    if (method === 'POST' && path === '/v1/peer/invite') {
      const body = takeJson();
      try {
        // `device.machine_id` is the sender, never a body field: a paired machine may only invite
        // for itself, or it could aim a third party at a room. The body carries the target + the
        // deterministic room/role the sender derived locally.
        const invite = this.invites.issue({
          from: device.machine_id,
          to: body?.to,
          room: body?.room,
          host: body?.host,
          protocol: body?.protocol,
          ...(Number.isInteger(body?.ttl_ms) ? { ttlMs: body.ttl_ms } : {}),
        });
        return sendJson(res, 200, {
          protocol_version: PROTOCOL_VERSION,
          rabbit_time: this.state.nowIso(),
          invite,
        });
      } catch (error) {
        throw new ProtocolError('BAD_REQUEST', error.message, { code: error.code ?? 'INVITE_REFUSED' });
      }
    }

    if (method === 'GET' && path === '/v1/peer/invites') {
      return sendJson(res, 200, {
        protocol_version: PROTOCOL_VERSION,
        rabbit_time: this.state.nowIso(),
        invites: this.invites.listFor(device.machine_id),
      });
    }

    if (inviteMatch !== null) {
      const inviteId = decodeURIComponent(inviteMatch[1]);
      const action = inviteMatch[2];
      if (action === 'status' && method === 'GET') {
        const status = this.invites.status(inviteId);
        if (status === null) {
          throw new ProtocolError('NOT_FOUND', 'unknown or settled invite', { code: 'INVITE_NOT_FOUND' });
        }
        return sendJson(res, 200, {
          protocol_version: PROTOCOL_VERSION,
          rabbit_time: this.state.nowIso(),
          invite: { id: inviteId, ...status },
        });
      }
      if (action === 'accept' && method === 'POST') {
        const accepted = this.invites.accept(inviteId, device.machine_id);
        if (accepted === null) {
          throw new ProtocolError('NOT_FOUND', 'unknown, settled or expired invite', {
            code: 'INVITE_NOT_FOUND',
          });
        }
        return sendJson(res, 200, {
          protocol_version: PROTOCOL_VERSION,
          rabbit_time: this.state.nowIso(),
          invite: accepted,
        });
      }
      if (action === 'decline' && method === 'POST') {
        const body = takeJson();
        const declined = this.invites.decline(inviteId, device.machine_id, body?.reason);
        if (declined === null) {
          throw new ProtocolError('NOT_FOUND', 'unknown, settled or expired invite', {
            code: 'INVITE_NOT_FOUND',
          });
        }
        return sendJson(res, 200, {
          protocol_version: PROTOCOL_VERSION,
          rabbit_time: this.state.nowIso(),
          invite: declined,
        });
      }
      throw new ProtocolError('BAD_REQUEST', 'unsupported invite action', { action });
    }

    if (method === 'GET' && peerReadMatch) {
      const machineId = decodeURIComponent(peerReadMatch[1]);
      const entry = this.peers.get(machineId);
      if (!entry) {
        // A named 404 rather than an empty list: "this machine has not announced" and
        // "this machine announced nothing reachable" call for different responses, and
        // an empty candidate list would send the caller into a punch that cannot work.
        throw new ProtocolError('NOT_FOUND', `no live P2P announcement for ${machineId}`, {
          machine_id: machineId,
          hint: 'the peer must POST /v1/peer/announce first, and announcements expire',
        });
      }
      return sendJson(res, 200, {
        protocol_version: PROTOCOL_VERSION,
        rabbit_time: this.state.nowIso(),
        peer: entry,
      });
    }

    if (method === 'GET' && agentStatusMatch) {
      const machineId = decodeURIComponent(agentStatusMatch[1]);
      const status = this.state.deviceStatus(machineId);
      if (!status) {
        throw new ProtocolError('NOT_FOUND', 'unknown machine_id', { machine_id: machineId });
      }
      return sendJson(res, 200, {
        protocol_version: PROTOCOL_VERSION,
        rabbit_time: this.state.nowIso(),
        ...status,
      });
    }

    if (method === 'GET' && reportMatch) {
      const taskId = decodeURIComponent(reportMatch[1]);
      this.state.sweepExpired();
      const format = url.searchParams.get('format') ?? 'json';
      const report = buildReport(this.state, taskId, { format });
      if (res.writableEnded) return undefined;
      res.writeHead(200, {
        'content-type': report.contentType,
        'content-length': Buffer.byteLength(report.body, 'utf8'),
        'cache-control': 'no-store',
      });
      return res.end(report.body);
    }

    if (method === 'GET' && taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]);
      this.state.sweepExpired();
      const task = this.state.requireTask(taskId);
      const aggregate = aggregateTask(this.state, taskId);
      return sendJson(res, 200, {
        protocol_version: PROTOCOL_VERSION,
        rabbit_time: this.state.nowIso(),
        task: this.state.taskSummary(task),
        leases: [...task.leases.values()],
        aggregate,
        progress: taskProgress(this.state, taskId),
      });
    }


    /* ---- v1.1.6 admission: the caller is always `device.machine_id`, never a body field ---- */
    this.admission ??= createAdmission({ now: () => this.state.nowMs() });

    if (method === 'GET' && path === '/v1/fleet/admission/pending') {
      return sendJson(res, 200, {
        protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(),
        pending: this.admission.pendingFor(),
      });
    }

    if (method === 'POST' && admissionDecideMatch) {
      const body = takeJson();
      const result = this.admission.decide(decodeURIComponent(admissionDecideMatch[1]), {
        decision: body.decision, decided_by: device.machine_id, auto: body.auto === true,
      });
      if (result.ok !== true) throw new ProtocolError('BAD_REQUEST', 'admission decision refused: ' + result.code, result);
      return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...result });
    }

    if (method === 'POST' && memberRemoveMatch) {
      const body = takeJson();
      const result = this.admission.remove(decodeURIComponent(memberRemoveMatch[1]), {
        requested_by: device.machine_id, reason: typeof body.reason === 'string' ? body.reason : null,
      });
      if (result.ok !== true) throw new ProtocolError('BAD_REQUEST', 'removal refused: ' + result.code, result);
      return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...result });
    }

    if (method === 'POST' && removalVoteMatch) {
      const body = takeJson();
      const result = this.admission.vote(decodeURIComponent(removalVoteMatch[1]), {
        machine_id: device.machine_id, vote: body.vote,
      });
      if (result.ok !== true) throw new ProtocolError('BAD_REQUEST', 'vote refused: ' + result.code, result);
      return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...result });
    }

    /* ---- v1.1.17: fleet chat ---- */
    //
    // Both endpoints sit AFTER the device gate on purpose: a message must be attributable to a paired machine, and
    // "who said this" is exactly the machine_id the token resolves to -- never a body field, which would let one machine
    // speak as another. The refusal codes from the store are passed through unchanged (FLEET_QUOTA_EXCEEDED included)
    // because a caller that cannot tell "too big" from "over quota" from "not text" cannot tell the operator what to do.
    this.fleetMessages ??= createFleetMessages({ now: () => this.state.nowMs() });
    this.fleetMemory ??= createFleetMemory({ now: () => this.state.nowMs() });

    if (path === '/v1/remote/request') {
      // P1.5 signalling: one pending request per target, relay memory only.
      this.remoteRequests ??= createRemoteRequestBroker();
      if (method === 'POST') {
        const body = takeJson();
        const controlPlane = assertControlEnvelope(body);
        if (controlPlane.ok !== true) {
          return sendJson(res, controlPlane.status, {
            protocol_version: PROTOCOL_VERSION,
            ok: false,
            error: { code: controlPlane.code, detail: controlPlane.detail },
          });
        }
        const target = typeof body?.target === 'string' ? body.target : '';
        if (target === '' || this.state.devices.get(target)?.fleet_id !== device.fleet_id) {
          return sendJson(res, 403, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: 'REMOTE_REQUEST_BAD', message: 'target is not in this fleet' } });
        }
        if (body?.viewer_machine_id !== undefined && body.viewer_machine_id !== device.machine_id) {
          return sendJson(res, 403, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: 'REMOTE_REQUEST_BAD', message: 'viewer_machine_id must be this machine' } });
        }
        const posted = this.remoteRequests.post(body);
        if (posted.ok !== true) return sendJson(res, 400, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: posted.code, message: 'remote.request refused' } });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, ok: true, target: posted.target, ttl_ms: posted.ttl_ms });
      }
      if (method === 'GET') {
        const target = url.searchParams.get('target');
        if (target !== device.machine_id) return sendJson(res, 403, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: 'REMOTE_REQUEST_BAD', message: 'only the target may read its request' } });
        const taken = this.remoteRequests.take(target);
        if (taken.ok !== true) return sendJson(res, 404, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: taken.code, message: 'remote.request unavailable' } });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, ok: true, ...taken });
      }
      return sendJson(res, 405, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'GET or POST only' } });
    }

    if (path === '/v1/remote/ack') {
      /**
       * v3.6.0: the target's warm-up answer for a WebRTC remote-view request.
       *
       * This is control plane only: no frame bytes, no capture, no key material
       * beyond the session id. A target may only answer for itself; a viewer may
       * only read an ack recorded for its own machine id.
       */
      this.remoteRequests ??= createRemoteRequestBroker();
      if (method === 'POST') {
        const body = takeJson();
        const controlPlane = assertControlEnvelope(body);
        if (controlPlane.ok !== true) {
          return sendJson(res, controlPlane.status, {
            protocol_version: PROTOCOL_VERSION,
            ok: false,
            error: { code: controlPlane.code, detail: controlPlane.detail },
          });
        }
        const target = typeof body?.target === 'string' ? body.target : '';
        if (target !== device.machine_id) {
          return sendJson(res, 403, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: 'REMOTE_ACK_BAD', message: 'only the target may answer' } });
        }
        const posted = this.remoteRequests.ack(body);
        if (posted.ok !== true) return sendJson(res, 400, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: posted.code, message: 'remote.ack refused' } });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, ok: true, target: posted.target, session_id: posted.session_id });
      }
      if (method === 'GET') {
        const sessionId = url.searchParams.get('session_id');
        const target = url.searchParams.get('target');
        if (typeof sessionId !== 'string' || sessionId === '') {
          return sendJson(res, 400, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: 'REMOTE_ACK_BAD', message: 'session_id is required' } });
        }
        if (typeof target !== 'string' || target === '') {
          return sendJson(res, 400, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: 'REMOTE_ACK_BAD', message: 'target is required' } });
        }
        const taken = this.remoteRequests.takeAck(target, sessionId, device.machine_id);
        if (taken.ok !== true) {
          const status = taken.code === 'REMOTE_ACK_FORBIDDEN' ? 403 : 404;
          return sendJson(res, status, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: taken.code, message: 'remote.ack unavailable' } });
        }
        return sendJson(res, 200, {
          protocol_version: PROTOCOL_VERSION,
          ok: true,
          session_id: taken.session_id,
          target: taken.target,
          prepared: taken.prepared,
          reason: taken.reason,
        });
      }
      return sendJson(res, 405, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'GET or POST only' } });
    }

    if (path === '/v1/remote/frame') {
      // P1.5: opaque ciphertext only. The body is never logged, parsed as media
      // or persisted; the broker keeps one newest frame per session with a TTL.
      this.remoteMedia ??= createRemoteMediaBroker();
      if (method === 'POST') {
        const body = takeJson();
        const parsed = parseRemoteFrame(body);
        if (parsed.ok !== true) {
          return sendJson(res, 400, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: parsed.code, message: 'remote.frame refused' } });
        }
        if (parsed.target !== device.machine_id) {
          return sendJson(res, 403, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: 'REMOTE_MEDIA_BAD_SESSION', message: 'only the target machine may publish its frame' } });
        }
        const opened = this.remoteMedia.open(parsed.session_id, parsed.target);
        if (opened.ok !== true) return sendJson(res, 400, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: opened.code, message: 'remote.frame refused' } });
        const stored = this.remoteMedia.put(parsed.session_id, parsed.target, parsed.ciphertext, parsed.public_key);
        if (stored.ok !== true) return sendJson(res, 413, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: stored.code, message: 'remote.frame refused' } });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, ok: true, bytes: stored.bytes });
      }
      if (method === 'GET') {
        const sessionId = url.searchParams.get('session_id');
        const target = url.searchParams.get('target');
        const taken = this.remoteMedia.take(sessionId, target);
        if (taken.ok !== true) return sendJson(res, 404, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: taken.code, message: 'remote.frame unavailable' } });
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, ok: true, ct: taken.ciphertext.toString('base64'), public_key: taken.public_key ?? null, bytes: taken.bytes, at_ms: taken.at });
      }
      return sendJson(res, 405, { protocol_version: PROTOCOL_VERSION, ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'GET or POST only' } });
    }

    if (method === 'POST' && path === '/v1/fleet/messages') {
      /**
       * v1.2.6: posting to the group is a dispatch-class action. An observer may read the flow and may not speak into it, and
       * the refusal names the action and both roles so it is actionable.
       */
      const permitted = mayAct({ role: this.state.roleOf(device.machine_id), action: 'dispatch' });
      if (permitted.ok !== true) {
        return sendJson(res, 403, {
          protocol_version: PROTOCOL_VERSION,
          ok: false,
          error: { code: permitted.code, message: 'role may not post to the fleet group' },
          detail: {
            action: permitted.action,
            required_level: permitted.required_level,
            current_level: permitted.current_level,
            required_role: permitted.required_role,
            current_role: permitted.current_role,
          },
        });
      }
      const body = takeJson();
      const controlPlane = assertControlEnvelope(body);
      if (controlPlane.ok !== true) {
        return sendJson(res, controlPlane.status, {
          protocol_version: PROTOCOL_VERSION,
          ok: false,
          error: { code: controlPlane.code, detail: controlPlane.detail },
        });
      }
      // A deleted session id is retired: `load()` filters its history forever, so accepting a new message would report
      // success for a message that is invisible after the next restart. (Reachable only through the relay-level delete
      // path / cluster tombstone; there is no device-facing delete route in this merge.)
      if (this._chatDeletedSessions.has(body.session_id)) {
        throw new ProtocolError('BAD_REQUEST', 'this chat session was deleted; its session id is retired', { code: 'SESSION_DELETED' });
      }
      const posted = this.fleetMessages.post({
        session_id: body.session_id,
        fleet_id: device.fleet_id ?? null,
        machine_id: device.machine_id,
        to: body.to,
        thread_id: body.thread_id,
        reply_to: body.reply_to,
        text: body.text,
        mentions: body.mentions,
        enc: body.enc,
        reply_state: body.reply_state,
        idempotency_key: body.idempotency_key,
      });
      if (posted.ok !== true) {
        throw new ProtocolError('BAD_REQUEST', 'message refused: ' + posted.code, { code: posted.code, ...(posted.detail ?? {}) });
      }
      return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), message: posted.message, ...(posted.deduped === true ? { deduped: true } : {}) });
    }

    if (method === 'GET' && path === '/v1/fleet/messages/stream') {
      /**
       * v1.1.17: a notification channel, not a message channel.
       *
       * The event carries the id and the session -- never the text -- so a client that connects learns "something was
       * said" and then fetches it through GET /v1/fleet/messages, which is where membership is actually checked. A
       * broadcast carrying text would hand every message to every connected listener and make the check decorative.
       *
       * The stream sits behind the device gate: an unpaired client cannot listen.
       */
      const sessionId = url.searchParams.get('session_id');
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(': connected\n\n');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      const keepalive = setInterval(() => { try { res.write(': keepalive\n\n'); } catch { /* closed */ } }, 15_000);
      if (typeof keepalive.unref === 'function') keepalive.unref();
      const unsubscribe = this.fleetMessages.subscribe(sessionId, (event) => {
        try {
          // v1.2.5: a listener learns whether IT was named, and nothing else about the text.
          const mentioned = Array.isArray(event.mentions) && event.mentions.includes(device.machine_id);
          const payload = {
            session_id: event.session_id,
            message_id: event.message_id,
            machine_id: event.machine_id,
            at_ms: event.at_ms,
            to: event.to ?? 'all',
            ...(mentioned ? { mention: true } : {}),
          };
          res.write('event: new_message\ndata: ' + JSON.stringify(payload) + '\n\n');
        } catch { /* the reader went away; close() below cleans up */ }
      });
      const done = () => { clearInterval(keepalive); unsubscribe(); try { res.end(); } catch { /* already closed */ } };
      req.on('close', done);
      return undefined;
    }

    if (method === 'GET' && path === '/v1/fleet/messages') {
      const sinceRaw = url.searchParams.get('since_ms');
      const limitRaw = url.searchParams.get('limit');
      const listed = this.fleetMessages.list({
        session_id: url.searchParams.get('session_id') ?? '',
        since_ms: sinceRaw === null ? null : Number(sinceRaw),
        limit: limitRaw === null ? 50 : Number(limitRaw),
        // Addressing/correlation filters. `for_me=1` is answered from the authenticated device identity, never from a
        // caller-supplied machine id: a reader must not be able to ask for another machine's private messages.
        // v1.5.5: a reader sees the chat of the fleet it belongs to; a device without a fleet keeps the
          // historical unqualified view.
          fleet_id: device.fleet_id ?? null,
          for_machine_id: url.searchParams.get('for_me') === '1' ? device.machine_id : null,
        thread_id: url.searchParams.get('thread_id'),
        to: url.searchParams.get('to'),
      });
      return sendJson(res, 200, {
        protocol_version: PROTOCOL_VERSION,
        rabbit_time: this.state.nowIso(),
        ...listed,
          // v1.5.5: only the caller's fleet messages leave the process.
          messages: (listed.messages ?? []).filter((m) => (m.fleet_id ?? null) === (device.fleet_id ?? null)),
        usage: this.fleetMessages.usage(),   // shown with every read so a client can warn before the quota refuses a post
      });
    }

    // v1.2.2: shared memory writes. Compare-and-swap on a revision, because two machines appending to one document is
    // otherwise last-writer-wins over the whole thing -- a record one machine added would vanish because the other had an
    // older copy. A stale writer gets 409 and the records it has not read; it is NOT retried here, because retrying in
    // the transport turns a visible conflict into a silent overwrite.
    if (path.startsWith('/v1/fleet/memory/')) {
      const doc = decodeURIComponent(path.slice('/v1/fleet/memory/'.length));
      if (doc === '') throw new ProtocolError('BAD_REQUEST', 'memory doc is required', { method, path });
        // v1.5.5: a fleet's memory must not be addressable by another fleet on the same relay.
        const docKey = typeof device.fleet_id === 'string' && device.fleet_id !== '' ? device.fleet_id + '::' + doc : doc;
      this.fleetMemory ??= createFleetMemory({ now: () => this.state.nowMs() });
      if (method === 'GET') {
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...this.fleetMemory.get(docKey) });
      }
      if (method === 'PUT') {
        const body = takeJson();
        const appended = this.fleetMemory.append({
          doc: docKey,
          if_revision: Number.isInteger(body.if_revision) ? body.if_revision : null,
          author_machine_id: device.machine_id,
          records: Array.isArray(body.records) ? body.records : (typeof body.text === 'string' ? [body.text] : []),
        });
        if (appended.ok !== true) {
          const status = appended.code === 'REVISION_CONFLICT' ? 409 : 400;
          return sendJson(res, status, {
            protocol_version: PROTOCOL_VERSION, ok: false,
            error: { code: appended.code }, detail: appended.detail ?? null,
          });
        }
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, rabbit_time: this.state.nowIso(), ...appended });
      }
      throw new ProtocolError('BAD_REQUEST', 'memory accepts GET or PUT', { method, path });
    }

    throw new ProtocolError('NOT_FOUND', `no route for ${method} ${path}`, { method, path });
  }

  /** §4: the operations answer — "is the relay there, did it restart, are my machines connected". */
  /**
   * Per-machine 120 frames/min (2/s, burst 20) and fleet 1,200/min (20/s, burst 20).
   * A token bucket is used instead of a sliding window so a client that legitimately bursts a
   * 20-frame page does not get punished for the next minute.
   */
  jointRateAllow(machineId) {
    const now = this.state.nowMs();
    const take = (key, ratePerSecond, burst) => {
      const previous = this._jointRate.get(key) ?? { tokens: burst, at: now };
      const elapsed = Math.max(0, now - previous.at) / 1000;
      const tokens = Math.min(burst, previous.tokens + elapsed * ratePerSecond);
      if (tokens < 1) {
        this._jointRate.set(key, { tokens, at: now });
        return false;
      }
      this._jointRate.set(key, { tokens: tokens - 1, at: now });
      return true;
    };
    if (!take('fleet', 20, 20)) return { ok: false, code: 'JOINT_RELAY_RATE_LIMITED', detail: { scope: 'fleet' } };
    if (!take('machine:' + machineId, 2, 20)) {
      return { ok: false, code: 'JOINT_RELAY_RATE_LIMITED', detail: { scope: 'machine' } };
    }
    return { ok: true };
  }

  jointInflightStart(machineId, roundId) {
    const machine = this._jointInflight.get('machine:' + machineId) ?? 0;
    if (machine >= 8) return { ok: false, code: 'JOINT_RELAY_BACKPRESSURE', detail: { scope: 'machine', limit: 8 } };
    const round = this._jointInflight.get('round:' + roundId) ?? 0;
    if (round >= 64) return { ok: false, code: 'JOINT_RELAY_BACKPRESSURE', detail: { scope: 'round', limit: 64 } };
    this._jointInflight.set('machine:' + machineId, machine + 1);
    this._jointInflight.set('round:' + roundId, round + 1);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this._jointInflight.set('machine:' + machineId, Math.max(0, (this._jointInflight.get('machine:' + machineId) ?? 1) - 1));
        this._jointInflight.set('round:' + roundId, Math.max(0, (this._jointInflight.get('round:' + roundId) ?? 1) - 1));
      },
    };
  }

  /**
   * `/v1/joint/**` dispatch. Returns `null` when the path is not a joint route so the caller can
   * fall through to the legacy router (a stray `/v1/joint/...` still gets a 404, never a task).
   */
  handleJointRoute({ res, method, path, url, device, takeJson }) {
    if (method === 'GET' && path === '/v1/joint/rounds') {
      return sendJointResult(res, this.jointRelay.list({ device }));
    }
    if (method === 'POST' && path === '/v1/joint/rounds') {
      const body = takeJson();
      const frame = body?.frame ?? body;
      if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
        return sendJointError(res, { ok: false, code: 'JOINT_RELAY_FRAME_INVALID', detail: { field: 'frame' } });
      }
      const inflight = this.jointInflightStart(device.machine_id, String(frame.round_id ?? '_'));
      if (inflight.ok !== true) return sendJointError(res, inflight);
      try {
        return sendJointResult(res, this.jointRelay.open({ frame, device }));
      } finally {
        inflight.release();
      }
    }
    if (method === 'POST' && path === '/v1/joint/frames') {
      const body = takeJson();
      const frame = body?.frame ?? body;
      if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
        return sendJointError(res, { ok: false, code: 'JOINT_RELAY_FRAME_INVALID', detail: { field: 'frame' } });
      }
      const roundId = String(frame.round_id ?? body?.round_id ?? '');
      const inflight = this.jointInflightStart(device.machine_id, roundId);
      if (inflight.ok !== true) return sendJointError(res, inflight);
      try {
        return sendJointResult(res, this.jointRelay.append({ roundId, frame, device }));
      } finally {
        inflight.release();
      }
    }
    if (method === 'GET' && path === '/v1/joint/head') {
      const roundId = String(url.searchParams.get('round_id') ?? '');
      return sendJointResult(res, this.jointRelay.head({ roundId, device }));
    }
    if (method === 'GET' && path === '/v1/joint/frames') {
      const roundId = String(url.searchParams.get('round_id') ?? '');
      const rawSince = url.searchParams.get('since');
      const rawAfter = url.searchParams.get('after_offset');
      const rawLimit = Number(url.searchParams.get('limit') ?? String(JOINT_READ_DEFAULT_FRAMES));
      const parsedSince = rawSince === null ? (rawAfter === null ? null : Number(rawAfter)) : Number(rawSince);
      const since = Number.isSafeInteger(parsedSince) ? parsedSince : null;
      const limit = Number.isSafeInteger(rawLimit) ? rawLimit : JOINT_READ_DEFAULT_FRAMES;
      return sendJointResult(res, this.jointRelay.read({ roundId, since, afterOffset: null, limit, device }));
    }
    if (method === 'POST' && path === '/v1/joint/ack') {
      const body = takeJson();
      return sendJointResult(res, this.jointRelay.ack({
        roundId: String(body?.round_id ?? ''),
        device,
        offset: Number(body?.offset),
        frameSha256: typeof body?.frame_sha256 === 'string' ? body.frame_sha256 : null,
        reportId: typeof body?.report_id === 'string' ? body.report_id : null,
      }));
    }
    if (method === 'GET' && path === '/v1/joint/acks') {
      return sendJointResult(res, this.jointRelay.acks({ roundId: String(url.searchParams.get('round_id') ?? ''), device }));
    }
    if (method === 'GET' && path === '/v1/joint/results') {
      return sendJointResult(res, this.jointRelay.results({ roundId: String(url.searchParams.get('round_id') ?? ''), device }));
    }
    return null;
  }

  healthBody(req) {
    return {
      ...this.state.stats(),
      // v0.3.9: how many machines currently have a live P2P announcement. Ephemeral,
      // so this drops to 0 by itself when nobody is refreshing.
      ...this.peers.stats(),
      ok: true,
      /**
       * v0.6.2: hoisted out of `persistence` so it cannot be missed by a reader that only looks at
       * the top level. `degraded: true` means this relay is answering requests while failing to record
       * them -- the one relay failure that presents as health. `ok` deliberately stays true: the relay
       * still serves the fleet, and flipping it would turn a recording problem into an outage.
       */
      degraded: this.persistence.enabled && this.persistence.degraded,
      degraded_reason: this.persistence.degraded
        ? `ledger appends are failing (${this.persistence.lastAppendError ?? 'unknown error'}); results are served but not durably recorded`
        : null,
      protocol_version: PROTOCOL_VERSION,
      rabbit_time: this.state.nowIso(),
      uptime_ms: this.state.nowMs() - this._startedAtMs,
      relay_id: this.relayId,
      version: RELAY_VERSION,
      relay_version: RELAY_VERSION,
      features: [
        ...(this.cluster === null ? RELAY_FEATURES : [...RELAY_FEATURES, ...this.cluster.featureBits()]),
        ...(this.jointRelay === null ? [] : ['joint-relay-v1']),
      ],
      // v3.0.0: peer-pull diagnostics only (node id, cursors, counts). Never the cluster secret, never
      // the synchronized payloads: this endpoint is public.
      cluster: this.cluster === null ? null : this.cluster.status(),
      started_at: rfc3339(this._startedAtMs),
      effective_scheme: this.effectiveScheme(req),
      base_path: this.basePath,
      operator_token_required: this.operatorTokenRequired,
      pair_rate_limit: this.pairRateLimitPerMinute,
      // v0.3.0: fleet-wide latency. Every numeric field is null (never 0) when no
      // machine has reported a FRESH measurement.
      rtt: this.state.rttSummary(),
      // v0.3.0 §9: signature status only — never the secret, not even a prefix.
      signing: {
        configured: this.signingConfigured,
        required: this.requireSignature,
        previous_secret_accepted: this.signingSecrets.length > 1,
        skew_seconds: this.signatureSkewSeconds,
      },
      persistence: this.persistence.describe(),
    };
  }

  /* ---------------- request signing (v0.3.0 §9) ---------------- */

  /**
   * Should this request be signature-checked at all?
   *
   * RULING (see PROTOCOL-v0.3.0.md §9.4): every WRITE is checked; READS are
   * checked only when `--require-signature` is on.
   *
   * Reads are not checked in the default modes because unsigned reads are
   * accepted anyway, so "verify when a signature happens to be present" would be
   * theatre -- an attacker simply omits the headers -- while adding a brand new
   * way for a poll or an SSE reconnect to fail. What a read leaks is topology,
   * which the device token already gates; what a write can do is change state,
   * which is what replay and tampering actually threaten.
   */
  shouldCheckSignature(method) {
    if (this.requireSignature) return true; // explicit hard mode: nothing is exempt
    const isRead = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
    return !isRead;
  }

  /** Run `verifyRequest` and throw the mapped §7 error on rejection. */
  enforceSignature(req, { method, signedPath, body }) {
    if (!this.shouldCheckSignature(method)) return { skipped: true };
    const decision = this.verifySignature(req, { method, signedPath, body });
    if (decision.ok !== true) throw signatureError(decision);
    return decision;
  }

  /**
   * Thin adapter over the frozen `signing.mjs` contract.
   *
   * `path` is the ROUTED path with the query string, NOT the raw request URL: with
   * `--base-path /w2m` the same client must produce the same signature whether a
   * proxy passes `/w2m/v1/result` through or strips it to `/v1/result`. The routed
   * path is the only value both sides agree on in all three deployment forms, so
   * clients sign `/v1/result` and never `https://host/w2m/v1/result`.
   */
  /**
   * Verify a request's signature (v0.7.11).
   *
   * Two mechanisms, and the order between them is the whole design:
   *
   * **1. Per-device Ed25519, when the sender is a device with a stored public key.** This is the
   * one that proves *which* device signed. It is tried **first** because a device key is strictly
   * stronger evidence than a shared secret, and because a device that registered a key must not
   * fall back to the weaker mechanism by accident.
   *
   * **2. HMAC over a shared secret, otherwise.** Every device that paired before v0.7.10 arrives
   * here — which is every device today — and nothing about its behaviour changes.
   *
   * ## Why this converges with no second deployment
   *
   * A device that has not been updated sends no signature header, so mechanism 1 finds no key and
   * mechanism 2 answers exactly as before. A device that *has* been updated sends a signature, its
   * public key is on file from pairing, and it is verified with it. So a fleet updates one machine
   * at a time and each machine gets the strongest mechanism available **to it** the moment it
   * starts sending one — no flag, no rollout step, no coordination.
   *
   * ## What this deliberately does not do
   *
   * It does not **require** a device key. `requireSignature` still means "a signature must be
   * present", and either mechanism satisfies it. Making a *device key* mandatory is a separate,
   * later switch, because turning it on today would refuse all four machines at once.
   */
  verifySignature(req, { method, signedPath, body }) {
    const viaDevice = this.verifyWithDeviceKey(req, { method, signedPath, body });
    if (viaDevice !== null) return viaDevice;

    return verifyRequest({
      headers: req.headers, // plain Node object; signing.mjs reads it case-insensitively
      method,
      path: signedPath,
      body: body ?? '',
      secrets: this.signingSecrets,
      nonces: this.nonceCache,
      nowMs: this.state.nowMs(),
      skewSeconds: this.signatureSkewSeconds,
      required: this.requireSignature,
    });
  }

  /**
   * Try the per-device Ed25519 path.
   *
   * Returns `null` when the mechanism does not apply — no signature presented, or the signing
   * machine is not a device whose public key we hold — so the caller falls through. Returns a
   * decision when it *does* apply, **including when it fails**: a device that registered a key and
   * then presented a bad signature must not get a second chance through the shared secret, since
   * that would make the stronger mechanism optional for anyone able to produce a malformed one.
   */
  verifyWithDeviceKey(req, { method, signedPath, body }) {
    const header = readHeader(req.headers, DEVICE_SIGNATURE_HEADER);
    if (typeof header !== 'string' || header === '') return null;

    const machineId = this.machineIdForRequest(req);
    if (machineId === null) return null;
    const publicKey = this.state.devices.get(machineId)?.public_key;
    if (typeof publicKey !== 'string' || publicKey === '') return null;

    const decision = verifyDeviceSignature({
      headers: req.headers,
      publicKeyPem: publicKey,
      method,
      path: signedPath,
      body: body ?? '',
      nowMs: this.state.nowMs(),
      skewSeconds: this.signatureSkewSeconds,
      // `accept`, not `remember` -- the name this class actually exposes. It reports whether the
      // nonce was new, which is exactly the contract `verifyDeviceSignature` expects.
      nonces: (nonce, at) => this.nonceCache.accept(nonce, at),
    });
    if (decision.ok) return { ...decision, machine_id: machineId, keyIndex: null };
    return decision;
  }

  /**
   * Which machine a request claims to be, from either credential.
   *
   * An **operator token is not a machine**, so it resolves to `null` and the device path does not
   * apply — consistent with `authorizeTaskDispatch`, which reports `machine_id: null` for an
   * operator. That is why an operator-token request keeps using the shared secret.
   */
  machineIdForRequest(req) {
    const token = bearerToken(req);
    if (!token) return null;
    if (this.operatorToken !== null && token === this.operatorToken) return null;
    return this.state.authenticate(token)?.machine_id ?? null;
  }

  /** Periodic maintenance, called by the sweep timer. */
  maintenance() {
    const expired = this.sweep();
    /**
     * v0.9.1: presence expiry, alongside lease expiry.
     *
     * `this.sweep()` writes off lease *holds*; this writes off *presence*. They were conflated, so a
     * machine that stopped existing was only ever noticed when its SSE stream detached — and a
     * half-open stream never detaches.
     */
    const silent = this.state.sweepSilentDevices();
    if (silent.length > 0) {
      this._log(`[w2m-rabbit] marked ${silent.length} silent device(s) offline: `
        + silent.map((s) => `${s.machine_name} (${Math.round(s.silent_ms / 1000)}s)`).join(', '));
    }
    this.pairLimiter.prune();
    this.peers.sweep();
    // Keep the nonce cache from growing without bound in a long-running process.
    this.nonceCache.prune(this.nonceRetentionMs, this.state.nowMs());
    return expired;
  }

  /* ---------------- auth helpers ---------------- */

  /** §6: every /v1/pair attempt counts, success included. */
  enforcePairRateLimit(req) {
    if (this.pairRateLimitPerMinute <= 0) return;
    const ip = this.clientIp(req);
    const verdict = this.pairLimiter.hit(ip);
    if (verdict.allowed) return;
    const err = new ProtocolError(
      'RATE_LIMITED',
      `too many /v1/pair attempts from ${ip}: limit is ${verdict.limit} per ${verdict.window_seconds}s`,
      {
        retry_after_seconds: verdict.retry_after_seconds,
        limit: verdict.limit,
        window_seconds: verdict.window_seconds,
        scope: 'pair',
      },
    );
    err.headers = { 'retry-after': String(verdict.retry_after_seconds) };
    throw err;
  }

  /**
   * §5: `POST /v1/task` needs the operator token.
   *  - required (default): operator token, else 401 OPERATOR_REQUIRED
   *  - disabled (`--operator-token ''`): falls back to v1 semantics, i.e. a paired device token
   */
  authorizeTaskDispatch(req) {
    const token = bearerToken(req);
    if (this.operatorTokenRequired) {
      if (!token) {
        throw new ProtocolError(
          'OPERATOR_REQUIRED',
          'POST /v1/task requires the operator token. A device_token is machine credentials and cannot '
          + `dispatch tasks; read the operator token from ${this.persistence.operatorTokenFile ?? '<state>/operator-token.txt'} `
          + 'or pass --operator-token / W2M_OPERATOR_TOKEN.',
          { operator_token_file: this.persistence.operatorTokenFile ?? null },
        );
      }
      if (token !== this.operatorToken) {
        const asDevice = this.state.authenticate(token);
        throw new ProtocolError(
          'OPERATOR_REQUIRED',
          asDevice
            ? 'this is a device_token (machine credentials); dispatching tasks requires the operator_token — '
              + 'they are two different credentials'
            : 'invalid operator token: it does not match the relay operator token',
          {
            device_token_detected: Boolean(asDevice),
            machine_id: asDevice?.machine_id ?? null,
            operator_token_file: this.persistence.operatorTokenFile ?? null,
          },
        );
      }
      return { role: 'operator', machine_id: null };
    }
    const device = token ? this.state.authenticate(token) : null;
    if (!device) {
      throw new ProtocolError(
        'UNAUTHORIZED',
        'the operator token requirement is disabled on this relay, but /v1/task still requires a valid device_token',
        {},
      );
    }
    return { role: 'device', machine_id: device.machine_id };
  }

  /* ---------------- SSE (§3) ---------------- */

  handleStream(req, res, url, device) {
    const machineId = device.machine_id;
    const requested = url.searchParams.get('machine_id');
    if (requested !== null && requested !== machineId) {
      throw new ProtocolError('BAD_REQUEST', 'machine_id does not match the device_token', {
        machine_id: requested, token_machine_id: machineId,
      });
    }

    let from = null;
    const seqParam = url.searchParams.get('seq');
    const lastEventId = req.headers['last-event-id'];
    if (seqParam !== null) {
      from = Number(seqParam);
      if (!Number.isInteger(from) || from < 1) {
        throw new ProtocolError('BAD_REQUEST', 'seq must be a positive integer', { seq: seqParam });
      }
    } else if (typeof lastEventId === 'string' && lastEventId.trim() !== '') {
      const last = Number(lastEventId);
      if (!Number.isInteger(last) || last < 0) {
        throw new ProtocolError('BAD_REQUEST', 'Last-Event-ID must be a non-negative integer', { last_event_id: lastEventId });
      }
      from = last + 1;
    }

    // §8.5: these two headers are the fix for "connects but no events" behind
    // nginx-style proxies and tunnels, which buffer event streams by default.
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const sub = { machineId, res, write: null, timer: null, closed: false };

    const writeEvent = (event) => {
      if (res.writableEnded) return;
      res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };

    let live = false;
    const queue = [];
    const deliver = (entry) => {
      if (entry.target && entry.target !== machineId) return;
      writeEvent(entry.event);
    };
    const unsubscribe = this.state.onEvent((entry) => {
      if (!live) { queue.push(entry); return; }
      deliver(entry);
    });

    // §3.1: the first frame MUST be `ready`; §8.3 adds `relay_id`.
    const readySeq = this.state.reserveSeq();
    writeEvent({
      type: 'ready',
      seq: readySeq,
      protocol_version: PROTOCOL_VERSION,
      rabbit_time: this.state.nowIso(),
      machine_id: machineId,
      relay_id: this.relayId,
    });

    if (from !== null) {
      const oldest = this.state.oldestBufferedSeq();
      const lastBuffered = this.state.lastBufferedSeq();
      // `fromFuture` is judged against EVERY seq this process has allocated (a client
      // can legitimately hold a `ready` seq, which is not buffered), while the
      // reported window bounds describe the replay ring the client can actually use.
      const lastSeq = this.state.lastSeq();
      // Two distinct ways for a cursor to be out of sync with THIS process:
      //
      //   from < oldest     the cursor is older than the replay window (buffer rot)
      //   from > lastSeq+1  the cursor cannot exist here at all. Sequence numbers
      //                     restart at 1 in every process, so a cursor from a
      //                     previous relay process is AHEAD of a freshly started
      //                     relay. This was the silent case: `13 < 1` is false, the
      //                     client got no notice, `replayEntries(13)` matched
      //                     nothing, and the agent then reset its cursor to the
      //                     `ready` seq -- stepping over every event it had missed.
      const tooOld = from < oldest && oldest > 1;
      const fromFuture = from > lastSeq + 1;
      if (tooOld || fromFuture) {
        // §8.4: tell the client where to re-align, not just that replay failed.
        writeEvent({
          type: 'notice',
          seq: this.state.reserveSeq(),
          rabbit_time: this.state.nowIso(),
          level: 'warn',
          code: 'REPLAY_TRUNCATED',
          message: tooOld
            ? `requested seq ${from} is older than the buffer head ${oldest}`
            : `requested seq ${from} is beyond this process' last seq ${lastSeq}: the cursor came from a `
              + 'previous relay process, whose sequence numbering restarted at 1',
          machine_id: machineId,
          requested_seq: from,
          oldest_available_seq: oldest,
          last_available_seq: lastBuffered,
          relay_id: this.relayId,
          reason: tooOld ? 'buffer_truncated' : 'cursor_ahead_of_relay',
        });
      }
      // A cursor from a previous process is meaningless here, so honouring it
      // literally (replay from `from`) would deliver NOTHING and also lose every
      // event that fell into the gap -- not only offers, but `task.cancel`,
      // `notice`, `peer.*`. Re-align to the head of the window instead: the client
      // asked to be resynchronised, and the ring is exactly what we still have.
      const replayFrom = fromFuture ? oldest : from;
      for (const entry of this.state.replayEntries(replayFrom)) deliver(entry);
    }

    live = true;
    for (const entry of queue) deliver(entry);
    queue.length = 0;

    // §8.6: re-state work this machine was handed while its stream was down.
    //
    // An offer is a single event; if the stream is not connected at that instant
    // -- after a relay restart, a tunnel drop, or any interruption -- the event
    // is lost and the lease waits out its whole window before being swept. The
    // machine is meanwhile online and idle. Re-delivering on connect is what
    // makes a reconnect recover work instead of silently losing it.
    //
    // Only unclaimed leases are re-offered; `running` is excluded so a task that
    // has already begun cannot be handed out a second time and executed twice.
    const redelivered = this.state.redeliverPendingOffers(machineId);
    if (redelivered.count > 0) {
      this._log(`[w2m-rabbit] re-offered ${redelivered.count} pending task(s) to ${machineId} on reconnect`);
    }

    // §3.2: `: keepalive` comment every 15s.
    sub.timer = setInterval(() => {
      if (res.writableEnded) return;
      res.write(': keepalive\n\n');
    }, this.keepaliveMs);
    sub.timer.unref?.();

    sub.write = writeEvent;
    sub.unsubscribe = unsubscribe;
    this.subscribers.add(sub);
    device.streams = (device.streams ?? 0) + 1;
    // v0.3.0: relay-observed reconnect counter. A first attach is not a reconnect,
    // so the reported `reconnect_attempts` is (attaches - 1).
    this.state.noteStreamConnect(machineId);

    const onClose = () => this._closeSubscriber(sub);
    req.on('close', onClose);
    res.on('close', onClose);
    res.on('error', onClose);
    return undefined;
  }

  _closeSubscriber(sub) {
    if (!sub || sub.closed) return;
    sub.closed = true;
    this.subscribers.delete(sub);
    if (sub.timer) clearInterval(sub.timer);
    sub.timer = null;
    sub.unsubscribe?.();
    const device = this.state.devices.get(sub.machineId);
    if (device) {
      device.streams = Math.max(0, (device.streams ?? 1) - 1);
      if (device.streams === 0) this.state.setOnline(sub.machineId, false, 'stream_closed');
    }
    if (!sub.res.writableEnded) {
      try { sub.res.end(); } catch { /* already gone */ }
    }
  }
}

/** Convenience factory. */
export function createRelayServer(options = {}) {
  return new RelayServer(options);
}

/** Create + listen in one call. */
export async function startRelayServer(options = {}) {
  const relay = createRelayServer(options);
  await relay.listen(options);
  return relay;
}

export {
  Persistence,
  ProtocolError,
  RabbitState,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  rfc3339,
};
export default createRelayServer;



