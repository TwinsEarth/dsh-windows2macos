/**
 * w2m-rabbit — start the W2M relay (Rabbit).
 *
 * The relay is a plain `node:http` server with no third-party dependencies, so
 * it can run on any machine that has Node: a laptop, a small VPS, or whichever
 * of your machines happens to be on all the time.
 *
 * Design notes that matter at this layer:
 *
 * * The pairing code is the only credential that grants admission, it is shown
 *   once, and it is consumed on first successful use. A relay that started
 *   silently accepting unknown devices would be a relay anyone on the LAN could
 *   join.
 * * State lives in `--state`, and `state.json` records the pairing code so that
 *   restarting the relay does not silently invalidate every paired machine.
 * * Nothing about a project is read here. The relay never holds a working copy
 *   and never holds a model credential.
 */

import { parseArgs } from 'node:util';
import { createRelayServer } from '../src/relay/server.mjs';
import { normalizeClusterConfig } from '../src/relay/cluster-sync.mjs';
import { isMainModule, resolveStateDir, formatError } from '../src/util/cli.mjs';

const USAGE = `w2m-rabbit — W2M relay (Rabbit)

Usage:
  w2m-rabbit [options]

Deployment:
  --host <addr>          Bind address. Default 127.0.0.1. Use 0.0.0.0 to accept
                         other machines (see README, "Security").
  --port <n>             Port. Default 8787. 0 asks the OS for a free port.
  --base-path <p>        Prefix the relay is mounted under, e.g. /w2m, for a
                         reverse proxy or tunnel that forwards the prefix
                         through unchanged. Default /.  [env W2M_BASE_PATH]
  --trust-proxy          Believe X-Forwarded-Proto / X-Forwarded-For. Enable ONLY
                         behind a proxy you control: otherwise a client can forge
                         its address and bypass the pairing rate limit.
  --tls-cert <file>      Terminate TLS here. Requires --tls-key.
  --tls-key <file>       Private key for --tls-cert.
  --pair-rate-limit <n>  Pairing attempts per IP per minute. Default 5. 0 = off.

Credentials and state:
  --operator-token <t>   Token that authorises SENDING work. Generated and
                         written to <state>/operator-token.txt if omitted.
                         Pass an empty string to remove the requirement.
                         [env W2M_OPERATOR_TOKEN]
  --print-operator-token Print the token in this banner even when this start did
                         not generate it. Default off: the token is printed on
                         the start that generated it (and is always written to
                         <state>/operator-token.txt, 0600). [env W2M_PRINT_OPERATOR_TOKEN=1]
  --state <dir>          State directory. Default <DSH_HOME>/xclient/rabbit.
  --no-persist           Keep everything in memory; forget devices and tasks on
                         restart.
  --pairing-code <c>     Use a fixed pairing code instead of a generated one.
--fleet <id>           Bind this relay to one account's fleet. Omitted, the relay serves
                       every device (the pre-v0.7.7 behaviour). Set, a device with no
                       fleet reaches nothing and a device in another fleet is invisible.

Request signing (v0.3.0):
  --signing-secret <s>   Shared secret for HMAC-signed requests. Unset means the relay does
                         not verify signatures at all, which is the v0.2.3 behaviour.
                         Pass an empty string to switch signing off explicitly.
                         [env W2M_SIGNING_SECRET]
  --signing-secret-previous <s>
                         The outgoing secret during a rotation. Both are accepted, so machines
                         can be moved over one at a time instead of all at once.
                         Requires --signing-secret.
  --require-signature    Reject unsigned requests with 401 SIGNATURE_REQUIRED. Only takes
                         effect once a secret is configured; the relay refuses to start if
                         this is set without one, rather than silently verifying nothing.
  --signature-skew <s>   Allowed clock difference in seconds. Default 120.

Cluster sync (v3.0.0):
  --cluster-peers <json> Pull durable state from peer relays, e.g.
                         [{"id":"node-0123456789abcdef","url":"http://106.53.197.47:8787"}].
                         Omitted/empty keeps this relay single-node (no cluster routes).
                         [env W2M_RELAY_PEERS]
  --cluster-secret <b64> Shared cluster secret (base64, 32 bytes). Required when peers
                         are configured. Never printed, never logged. [env W2M_RELAY_CLUSTER_SECRET]
  --cluster-node-id <id> Stable node id (node-<8-32 hex>) used in cursors and peer lists.
                         Default: generated once into <state>/cluster-node.json.
                         [env W2M_RELAY_NODE_ID]
  --cluster-sync-ms <n>  Periodic sync interval. Default 3600000 (1 hour).
                         [env W2M_RELAY_SYNC_INTERVAL_MS]
                         Optional source allow-list: [env W2M_RELAY_CLUSTER_ALLOW_IPS=ip1,ip2]
                         First-sync window override: [env W2M_RELAY_SYNC_BOOT_MIN_MS / MAX_MS]
                         Snapshot sizing: [env W2M_RELAY_SYNC_CHUNK_BYTES / W2M_RELAY_SYNC_TIMEOUT_MS]
                         (snapshots are gzipped; chunk bytes is the plaintext ledger chunk cap)

  Phase 2 domains (v3.1.0, on by default when cluster sync is configured):
                         Chat: [env W2M_RELAY_CHAT_SYNC_MS=60000]
                               first sync window: [env W2M_RELAY_CHAT_SYNC_BOOT_MIN_MS / MAX_MS]
                               retention/cap: [env W2M_RELAY_CHAT_RETENTION_DAYS=7 /
                                               W2M_RELAY_CHAT_HARD_CAP_BYTES=209715200]
                               page size: [env W2M_RELAY_CHAT_PAGE_BYTES=131072]
                         Project room: [env W2M_RELAY_PROJECTS_SYNC_MS=3600000]
                         Disable one domain: W2M_RELAY_CHAT_SYNC=0 / W2M_RELAY_PROJECTS_SYNC=0

Observability:
  --metrics              Serve GET /metrics in Prometheus text format. Off by default, and
                         token-free like /healthz, so a scraper never needs a credential in
                         its own config file.

P0 runtime closure:
  --runtime-reap-ms <n>  Sweep expired merge claims, project locks and reviews every n ms.
                         Default 60000. 0 disables the timer (the operator route still works).
  --merge-worker-project <id>
                         Enable the relay-resident merge worker for this project. Requires
                         --merge-worker-repo and --merge-worker-patches.
  --merge-worker-repo <dir>
                         Repository mirror the worker may create worktrees from.
  --merge-worker-patches <dir>
                         Directory holding <sha256>.patch / .diff files.
  --merge-worker-branch <b>
                         Branch the worker promotes. Default main.
  --merge-worker-test <cmd>
                         Test command run in the integration worktree before promotion.
  --merge-worker-holder <id>
                         Claim holder name. Default relay-merge-worker-<pid>.
  --merge-worker-ms <n>  Poll interval. Default 5000, minimum 250.
  --merge-worker-max <n> Items per pass. Default 1, maximum 10.

TURN credentials (optional, coturn REST API):
  --turn-url <url>       Public turn:/turns: URL. Repeat for multiple TURN nodes.
  --turn-secret <s>      coturn static-auth-secret / shared secret. Required with --turn-url.
                         Never printed; only the boolean secret_configured appears in status.
  --turn-ttl-seconds <n> Credential lifetime. Default 3600, clamped to 60..86400.

Joint PlanB relay fallback (v3.9.5, control plane only):
  --joint-relay-fallback <off|auto>
                         auto (default): persist signed control frames under <state>/joint and
                         advertise joint-relay-v1; only used when P2P is not ready.
                         off: no /v1/joint routes and no advertised feature.
                         The relay never carries proposal text, rationale, artifacts, logs or
                         patches; those stay on the git content plane.

Tuning:
  --heartbeat-ms <n>     Expected heartbeat interval. Default 10000.
  --grace-ms <n>         Extra grace before a silent lease is expired. Default 30000.
  --json                 Print machine-readable status lines instead of prose.
  -h, --help             Show this help.

Exit codes:
  0  stopped normally (SIGINT/SIGTERM)
  2  bad usage
  3  failed to bind or to start
`;

function fail(message, code = 2) {
  process.stderr.write(`w2m-rabbit: ${message}\n`);
  process.exit(code);
}

let parsed;
try {
  parsed = parseArgs({
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      state: { type: 'string' },
      'pairing-code': { type: 'string' },
      // v0.7.7: bind this relay to a fleet. Omitted means every device, which is the
      // pre-v0.7.7 behaviour and therefore the migration-safe default.
      fleet: { type: 'string' },
      'heartbeat-ms': { type: 'string' },
      'grace-ms': { type: 'string' },
      'base-path': { type: 'string' },
      'trust-proxy': { type: 'boolean', default: false },
      'tls-cert': { type: 'string' },
      'tls-key': { type: 'string' },
      'pair-rate-limit': { type: 'string' },
      'operator-token': { type: 'string' },
      'print-operator-token': { type: 'boolean', default: false },
      // v0.3.0 request signing. `--signing-secret ''` switches signing off explicitly.
      'signing-secret': { type: 'string' },
      'signing-secret-previous': { type: 'string' },
      'require-signature': { type: 'boolean', default: false },
  metrics: { type: 'boolean', default: false },
      'signature-skew': { type: 'string' },
      // v3.0.0 relay-to-relay cluster sync.
      'cluster-peers': { type: 'string' },
      'cluster-secret': { type: 'string' },
      'cluster-node-id': { type: 'string' },
      'cluster-sync-ms': { type: 'string' },
      // P0 runtime closure: the reaper runs on a timer by default, and the merge worker is
      // opt-in because it needs a repository mirror and a patch directory on this host.
      'runtime-reap-ms': { type: 'string' },
      'merge-worker-project': { type: 'string' },
      'merge-worker-repo': { type: 'string' },
      'merge-worker-patches': { type: 'string' },
      'merge-worker-branch': { type: 'string' },
      'merge-worker-test': { type: 'string' },
      'merge-worker-holder': { type: 'string' },
      'merge-worker-ms': { type: 'string' },
      'merge-worker-max': { type: 'string' },
      // Short-lived TURN credentials (coturn REST API). Both flags are required together;
      // the secret stays on the relay and never appears in a status line.
      'turn-url': { type: 'string', multiple: true },
      'turn-secret': { type: 'string' },
      'turn-ttl-seconds': { type: 'string' },
      // v3.9.5: control-plane-only PlanB fallback. Default auto; off keeps legacy relays unchanged.
      'joint-relay-fallback': { type: 'string' },
      'no-persist': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  });
} catch (error) {
  fail(`${error.message}\n\n${USAGE}`);
}

const { values } = parsed;
if (values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}

const port = values.port === undefined ? 8787 : Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  fail(`--port must be an integer in 0..65535, got ${JSON.stringify(values.port)}`);
}

const heartbeatMs = values['heartbeat-ms'] === undefined ? undefined : Number(values['heartbeat-ms']);
if (heartbeatMs !== undefined && (!Number.isFinite(heartbeatMs) || heartbeatMs <= 0)) {
  fail(`--heartbeat-ms must be a positive number, got ${JSON.stringify(values['heartbeat-ms'])}`);
}

const graceMs = values['grace-ms'] === undefined ? undefined : Number(values['grace-ms']);
if (graceMs !== undefined && (!Number.isFinite(graceMs) || graceMs < 0)) {
  fail(`--grace-ms must be a non-negative number, got ${JSON.stringify(values['grace-ms'])}`);
}

/* ---------- v0.1.2 deployment options ---------- */

// A base path is normalised to either '/' or '/prefix' with no trailing slash,
// so the router can compare one canonical form instead of guessing.
const rawBasePath = values['base-path'] ?? process.env.W2M_BASE_PATH ?? '/';
let basePath = String(rawBasePath).trim();
if (basePath === '' || basePath === '/') {
  basePath = '/';
} else {
  if (!basePath.startsWith('/')) basePath = `/${basePath}`;
  basePath = basePath.replace(/\/+$/, '');
}

const tlsCert = values['tls-cert'];
const tlsKey = values['tls-key'];
if ((tlsCert && !tlsKey) || (!tlsCert && tlsKey)) {
  fail('--tls-cert and --tls-key must be given together');
}

const pairRateLimit = values['pair-rate-limit'] === undefined
  ? undefined
  : Number(values['pair-rate-limit']);
if (pairRateLimit !== undefined && (!Number.isInteger(pairRateLimit) || pairRateLimit < 0)) {
  fail(`--pair-rate-limit must be a non-negative integer, got ${JSON.stringify(values['pair-rate-limit'])}`);
}

// Distinguish "not supplied" (generate one) from "supplied empty" (explicitly
// turn the requirement off). `parseArgs` gives the same value for both, so the
// presence of the flag is checked separately -- silently treating `''` as
// "generate one" would leave a user who asked for no operator token with one
// they do not know.
const operatorTokenFlag = process.argv.some((a) => a === '--operator-token' || a.startsWith('--operator-token='));
const operatorTokenValue = values['operator-token'] ?? process.env.W2M_OPERATOR_TOKEN;
const operatorToken = operatorTokenValue === undefined
  ? undefined
  : (String(operatorTokenValue) === '' ? null : String(operatorTokenValue));
const operatorTokenRequired = !(operatorTokenFlag && operatorToken === null);

/* ---------- v0.3.0 request signing ---------- */

// `''` means "explicitly off", the same convention as --operator-token. A *non-string* value is a
// configuration error and must not become "signing disabled": silently losing signature
// verification because a flag was misspelled is precisely the failure the signing module is written
// to prevent, and it is invisible from the client side.
/**
 * Resolve one signing secret from a flag, falling back to an environment variable.
 *
 * @param {unknown} flagValue - Value from `--signing-secret*`.
 * @param {string} envName - Environment variable to fall back to.
 * @param {string} label - Flag name for the error message.
 * @returns {string|undefined} The secret, or undefined when not configured.
 */
function resolveSigningSecret(flagValue, envName, label) {
  const raw = flagValue ?? process.env[envName];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    fail(
      `${label} must be a string; got ${typeof raw}. Signing is never silently disabled -- ` +
        'pass an empty string to switch it off deliberately.',
    );
  }
  if (raw === '') return undefined; // explicit opt-out
  return raw;
}

const signingSecret = resolveSigningSecret(values['signing-secret'], 'W2M_SIGNING_SECRET', '--signing-secret');
const signingSecretPrevious = resolveSigningSecret(
  values['signing-secret-previous'],
  'W2M_SIGNING_SECRET_PREVIOUS',
  '--signing-secret-previous',
);
const requireSignature = values['require-signature'] === true;

// Requiring a signature with no secret to verify against is a contradiction, and the relay must say
// so at startup rather than accept every request and report 500 on each one.
if (requireSignature && signingSecret === undefined) {
  fail(
    '--require-signature needs --signing-secret (or W2M_SIGNING_SECRET). Refusing to start: ' +
      'every request would be rejected as a server misconfiguration instead of being verified.',
  );
}
if (signingSecretPrevious !== undefined && signingSecret === undefined) {
  fail('--signing-secret-previous only makes sense alongside --signing-secret. Refusing to start.');
}

const skewRaw = values['signature-skew'];
const signatureSkewSeconds = skewRaw === undefined ? undefined : Number(skewRaw);
if (signatureSkewSeconds !== undefined && (!Number.isFinite(signatureSkewSeconds) || signatureSkewSeconds <= 0)) {
  fail(`--signature-skew must be a positive number of seconds, got ${JSON.stringify(skewRaw)}`);
}

/* ---------- v3.0.0 relay cluster sync ---------- */

/**
 * Cluster sync is opt-in: configured only when peers or a secret are supplied. A relay without it is
 * byte-for-byte the single-node relay (no `/v1/cluster/*` routes, no scheduler, no extra feature bit),
 * which keeps the upgrade safe for a host that is not part of a cluster yet.
 */
const clusterPeersRaw = values['cluster-peers'] ?? process.env.W2M_RELAY_PEERS;
const clusterSecretRaw = values['cluster-secret'] ?? process.env.W2M_RELAY_CLUSTER_SECRET;
const clusterNodeIdRaw = values['cluster-node-id'] ?? process.env.W2M_RELAY_NODE_ID;
let cluster;
if (clusterPeersRaw !== undefined || clusterSecretRaw !== undefined) {
  const envNumber = (name, label) => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n)) fail(`${name} (${label}) must be a number, got ${JSON.stringify(raw)}`);
    return n;
  };
  try {
    cluster = normalizeClusterConfig({
      enabled: true,
      peers: clusterPeersRaw,
      secret: clusterSecretRaw,
      nodeId: clusterNodeIdRaw,
      intervalMs: values['cluster-sync-ms'] === undefined ? envNumber('W2M_RELAY_SYNC_INTERVAL_MS', 'periodic sync interval') : Number(values['cluster-sync-ms']),
      bootMinMs: envNumber('W2M_RELAY_SYNC_BOOT_MIN_MS', 'first sync minimum delay'),
      bootMaxMs: envNumber('W2M_RELAY_SYNC_BOOT_MAX_MS', 'first sync maximum delay'),
      jitterMs: envNumber('W2M_RELAY_SYNC_JITTER_MS', 'periodic sync jitter'),
      // Snapshot sizing: a raw snapshot is several MB on the live fleet; smaller chunks and a longer
      // timeout help slow relay-to-relay links (responses are gzipped, this is the plaintext cap).
      chunkBytes: envNumber('W2M_RELAY_SYNC_CHUNK_BYTES', 'snapshot chunk bytes'),
      requestTimeoutMs: envNumber('W2M_RELAY_SYNC_TIMEOUT_MS', 'peer request timeout'),
      devicePageSize: envNumber('W2M_RELAY_SYNC_DEVICE_PAGE_SIZE', 'devices per page'),
      // Phase 2 domains. Chat is incremental and cheap enough for a short interval; project room
      // state is small but changes rarely, so it follows the hourly rhythm. Both are on by default
      // when cluster sync is configured; `=0` turns one domain off without disabling the cluster.
      chatSyncMs: envNumber('W2M_RELAY_CHAT_SYNC_MS', 'chat sync interval'),
      projectSyncMs: envNumber('W2M_RELAY_PROJECTS_SYNC_MS', 'project room sync interval'),
      chatBootMinMs: envNumber('W2M_RELAY_CHAT_SYNC_BOOT_MIN_MS', 'chat first sync minimum delay'),
      chatBootMaxMs: envNumber('W2M_RELAY_CHAT_SYNC_BOOT_MAX_MS', 'chat first sync maximum delay'),
      chatRetentionDays: envNumber('W2M_RELAY_CHAT_RETENTION_DAYS', 'chat retention days'),
      chatHardCapBytes: envNumber('W2M_RELAY_CHAT_HARD_CAP_BYTES', 'chat hard cap bytes'),
      chatPageBytes: envNumber('W2M_RELAY_CHAT_PAGE_BYTES', 'chat page plaintext bytes'),
      chatEnabled: process.env.W2M_RELAY_CHAT_SYNC !== '0',
      projectEnabled: process.env.W2M_RELAY_PROJECTS_SYNC !== '0',
      // Optional source allow-list for the two cluster routes. Default: HMAC only, any source address.
      allowIps: typeof process.env.W2M_RELAY_CLUSTER_ALLOW_IPS === 'string' && process.env.W2M_RELAY_CLUSTER_ALLOW_IPS.trim() !== ''
        ? process.env.W2M_RELAY_CLUSTER_ALLOW_IPS.split(',').map((entry) => entry.trim()).filter(Boolean)
        : [],
    });
  } catch (error) {
    fail(`cluster sync configuration is invalid: ${error.message}`);
  }
}

/* ---------- P0 runtime closure: reaper + relay-resident merge worker ---------- */

const runtimeReapRaw = values['runtime-reap-ms'];
let runtimeReapIntervalMs;
if (runtimeReapRaw !== undefined) {
  const parsed = Number(runtimeReapRaw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    fail(`--runtime-reap-ms must be a non-negative number, got ${JSON.stringify(runtimeReapRaw)}`);
  }
  runtimeReapIntervalMs = Math.floor(parsed);
}

const mergeWorkerProject = values['merge-worker-project'];
const mergeWorkerRepo = values['merge-worker-repo'];
const mergeWorkerPatches = values['merge-worker-patches'];
const mergeWorkerRequested = mergeWorkerProject !== undefined
  || mergeWorkerRepo !== undefined
  || mergeWorkerPatches !== undefined;
let mergeWorker;
if (mergeWorkerRequested) {
  if (!mergeWorkerProject || !mergeWorkerRepo || !mergeWorkerPatches) {
    fail('--merge-worker-project, --merge-worker-repo and --merge-worker-patches are all required to enable the merge worker');
  }
  const intervalRaw = values['merge-worker-ms'];
  const interval = intervalRaw === undefined ? undefined : Number(intervalRaw);
  if (interval !== undefined && (!Number.isFinite(interval) || interval < 250)) {
    fail(`--merge-worker-ms must be a number >= 250, got ${JSON.stringify(intervalRaw)}`);
  }
  const maxRaw = values['merge-worker-max'];
  const maxItems = maxRaw === undefined ? undefined : Number(maxRaw);
  if (maxItems !== undefined && (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 10)) {
    fail(`--merge-worker-max must be an integer in 1..10, got ${JSON.stringify(maxRaw)}`);
  }
  mergeWorker = {
    enabled: true,
    projectId: mergeWorkerProject,
    repoDir: mergeWorkerRepo,
    patchDir: mergeWorkerPatches,
    branch: values['merge-worker-branch'] ?? 'main',
    testCommand: values['merge-worker-test'] ?? '',
    holder: values['merge-worker-holder'],
    intervalMs: interval,
    maxItems,
  };
}

const turnUrlsFlag = values['turn-url'];
const turnUrls = turnUrlsFlag !== undefined
  ? turnUrlsFlag
  : (typeof process.env.W2M_TURN_URLS === 'string' && process.env.W2M_TURN_URLS.trim() !== ''
    ? process.env.W2M_TURN_URLS.split(',').map((url) => url.trim()).filter(Boolean)
    : []);
const turnSecret = values['turn-secret'] ?? process.env.W2M_TURN_SECRET;
let turn;
if (turnUrls.length > 0 || (turnSecret !== undefined && turnSecret !== '')) {
  if (turnUrls.length === 0 || turnSecret === undefined || turnSecret === '') {
    fail('--turn-url and --turn-secret are all required to enable short-lived TURN credentials');
  }
  const ttlRaw = values['turn-ttl-seconds'] ?? process.env.W2M_TURN_TTL_SECONDS;
  const ttl = ttlRaw === undefined ? undefined : Number(ttlRaw);
  if (ttl !== undefined && (!Number.isFinite(ttl) || ttl <= 0)) {
    fail(`--turn-ttl-seconds must be a positive number, got ${JSON.stringify(ttlRaw)}`);
  }
  turn = { urls: turnUrls, secret: turnSecret, ttlSeconds: ttl };
}

const jointRelayFallbackRaw = values['joint-relay-fallback'] ?? 'auto';
if (jointRelayFallbackRaw !== 'off' && jointRelayFallbackRaw !== 'auto') {
  fail(`--joint-relay-fallback must be off or auto, got ${JSON.stringify(jointRelayFallbackRaw)}`);
}
const jointRelayFallback = jointRelayFallbackRaw;

const stateDir = resolveStateDir(values.state, 'rabbit');
// Diagnostics go to stderr, data goes to stdout. `--json` promises one machine
// readable line on stdout, so the pairing-code rotation notice must not land
// there and break `| jq` / `| ConvertFrom-Json`.
const log = (line) => process.stdout.write(`${line}\n`);
const diag = (line) => process.stderr.write(`${line}\n`);

/**
 * Run only when executed, never when imported.
 *
 * `package.json` publishes this file as an `exports` subpath, and an unguarded top-level body means
 * **importing that subpath executes the program**. Measured, not inferred: on the sibling `w2m-localside.mjs`, a
 * statement placed after the import never ran and node exited with code 2.
 *
 * **A published entry point that terminates whichever process imports it is a plugin that stops the client from
 * starting** -- the defect this closes. `w2m-mcp.mjs` already carried the guard and was the only bin that
 * behaved, so the fix gives the others the same one rather than withdrawing the exports: **a subpath that is
 * importable and inert is strictly better than one that is neither.**
 */
if (isMainModule(import.meta.url)) {
  let relay;
  let listenInfo;
  let pairingCode;
  try {
    relay = createRelayServer({
      stateDir,
      pairingCode: values['pairing-code'],
      heartbeatIntervalMs: heartbeatMs,
      leaseGraceMs: graceMs,
      // v0.1.2 deployment options
      basePath,
      trustProxy: Boolean(values['trust-proxy']),
      tlsCert: tlsCert ?? null,
      tlsKey: tlsKey ?? null,
      operatorToken,
      operatorTokenRequired,
      // MEDIUM-6: the token is printed by the start that generated it, or when the operator asks for it
      // here (--print-operator-token / W2M_PRINT_OPERATOR_TOKEN=1). The relay resolves both, so the
      // banner below and the relay's own startup lines can never disagree about it.
      printOperatorToken: values['print-operator-token'] === true,
      pairRateLimitPerMinute: pairRateLimit,
      persist: !values['no-persist'],
      // v0.3.0 request signing. Undefined means "not configured", which the relay treats as
      // "do not verify" -- byte-for-byte the v0.2.3 behaviour.
      signingSecret,
      signingSecretPrevious,
      requireSignature,
      metrics: values.metrics === true,
      signatureSkewSeconds,
      // P0 runtime closure: undefined keeps the server default (60 s); 0 disables the timer.
      runtimeReapIntervalMs,
      mergeWorker,
      turn,
      jointRelayFallback,
      // v3.0.0: undefined keeps the relay single-node; a normalized config enables the peer routes
      // and the 1-hour/random-boot sync scheduler.
      cluster,
    });
    // The pairing code rotates on every successful pairing, so the CLI has to
    // follow it rather than print it once: an operator pairing a second machine
    // needs the *current* code, not the one that was already consumed.
    //
    // Listeners receive the buffered *entry* (`{seq, event, target}`), not the
    // event itself -- `entry.event` is the frame that goes on the wire.
    relay.state.onEvent((entry) => {
      const event = entry?.event ?? entry;
      if (event?.type === 'notice' && event.code === 'PAIRING_CODE_ROTATED' && event.pairing_code) {
        pairingCode = event.pairing_code;
        // In --json mode this must not touch stdout: a rotation would otherwise
        // corrupt the very output the flag exists to produce.
        const out = values.json ? diag : log;
        out('');
        out('  Pairing code rotated after a successful pairing.');
        out(`  新的配对码 / NEW PAIRING CODE:  ${pairingCode}`);
        out('');
      }
    });
    listenInfo = await relay.listen({
      host: values.host ?? '127.0.0.1',
      port,
    });
    pairingCode = listenInfo.pairingCode;
  } catch (error) {
    fail(formatError(error), 3);
  }

  const boundPort = listenInfo.port;
  const boundHost = listenInfo.host;
  const scheme = listenInfo.scheme ?? (tlsCert ? 'https' : 'http');
  // Prefer what the relay reports (it knows whether TLS is active); fall back to
  // the bound address so a 0.0.0.0 bind is not advertised as a usable URL.
  const publicUrl = listenInfo.publicUrl ?? `${scheme}://${boundHost === '0.0.0.0' ? '<this-host>' : boundHost}:${boundPort}${basePath === '/' ? '' : basePath}`;
  const resolvedOperatorToken = listenInfo.operatorToken ?? operatorToken ?? null;

  if (values.json) {
    log(JSON.stringify({
      event: 'listening',
      url: listenInfo.url,
      publicUrl,
      host: boundHost,
      port: boundPort,
      scheme,
      basePath,
      stateDir,
      persist: !values['no-persist'],
      trustProxy: Boolean(values['trust-proxy']),
      pairRateLimit: pairRateLimit ?? 5,
      operatorTokenRequired,
      // The token itself is deliberately absent. This line is the one people pipe
      // into a log or a file, and a credential written there is a credential
      // leaked; it is printed to stderr and stored at
      // <stateDir>/operator-token.txt (0600), which is where a secret belongs.
      operatorTokenPresent: Boolean(operatorTokenRequired && resolvedOperatorToken),
      pairingCode,
      relayId: listenInfo.relayId ?? null,
      protocolVersion: 1,
      // v3.0.0: posture only — node id, peers, cursors. The cluster secret is never part of this line.
      cluster: listenInfo.cluster ?? null,
    }));
  } else {
    log('');
    log('  W2M relay (Rabbit) is listening.');
    log('');
    log(`  URL          ${publicUrl}`);
    log(`  Bind         ${boundHost}:${boundPort}${scheme === 'https' ? ' (TLS)' : ''}`);
    if (basePath !== '/') log(`  Base path    ${basePath}`);
    log(`  State        ${stateDir}${values['no-persist'] ? '  (persistence DISABLED)' : ''}`);
    log(`  Protocol     v1   relay id ${listenInfo.relayId ?? '(none)'}`);
    if (listenInfo.cluster !== null && listenInfo.cluster !== undefined) {
      const peerList = (listenInfo.cluster.peers ?? []).map((peer) => `${peer.id}@${peer.url}`).join(', ');
      log(`  Cluster      ON   node ${listenInfo.cluster.node_id}`);
      log(`               peers: ${peerList}`);
      log(`               first sync in ${Math.round((listenInfo.cluster.boot_delay_ms?.min ?? 60000) / 1000)}-`
        + `${Math.round((listenInfo.cluster.boot_delay_ms?.max ?? 600000) / 1000)}s (random), then every `
        + `${Math.round((listenInfo.cluster.interval_ms ?? 3600000) / 60000)} min`);
    } else {
      log('  Cluster      OFF  (single relay; --cluster-peers + --cluster-secret to enable)');
    }

    if (values['trust-proxy']) {
      log('');
      log('  NOTE: --trust-proxy is ON. The relay believes X-Forwarded-For and');
      log('        X-Forwarded-Proto. Only safe behind a proxy you control.');
    }
    if (boundHost === '0.0.0.0' && scheme === 'http') {
      log('');
      log('  NOTE: bound to 0.0.0.0 over plain HTTP. Fine on a Tailscale/WireGuard');
      log('        address (already encrypted); NOT fine on a public interface --');
      log('        use --tls-cert/--tls-key or a TLS-terminating proxy there.');
    }

    log('');
    if (operatorTokenRequired && resolvedOperatorToken) {
      // MEDIUM-6: this banner is the *machine's* stdout, and stdout is what journald, a container log or
      // a CI transcript keeps. The token authorises dispatching to every machine in the group, so it is
      // printed only on the start that generated it — the one moment it exists nowhere else — or when
      // --print-operator-token / W2M_PRINT_OPERATOR_TOKEN=1 asked for it explicitly. Every other start
      // says where to read it and how to change that answer.
      //
      // DELIBERATE, do not "fix": on that generating start the relay's own startup line prints the value
      // too (on stderr). The pair is the intended shape — this box is the operator-facing handoff, that
      // line is the log copy — and every other start prints it in neither place.
      if (listenInfo.operatorTokenPrintable === true) {
        log('  ┌────────────────────────────────────────────────────────────┐');
        log('  │  OPERATOR TOKEN (needed to SEND instructions, keep secret)  │');
        log(`  │  ${String(resolvedOperatorToken).padEnd(56)}│`);
        log('  └────────────────────────────────────────────────────────────┘');
        log(`  Printed once because ${listenInfo.operatorTokenPrintReason === 'generated'
          ? 'this start generated it'
          : `${listenInfo.operatorTokenPrintReason ?? 'an option'} asked for it`}.`);
        log(`  Also written to ${stateDir}/operator-token.txt (0600).`);
      } else {
        log('  OPERATOR TOKEN — not printed (this start did not generate it).');
        log(`  Read it from ${stateDir}/operator-token.txt (0600).`);
        log('  To print it here as well: --print-operator-token, or W2M_PRINT_OPERATOR_TOKEN=1.');
      }
      log('  Device tokens cannot send work; this is what authorises it.');
    } else if (!operatorTokenRequired) {
      log('  ⚠  OPERATOR TOKEN REQUIREMENT IS OFF (--operator-token "").');
      log('     Any paired device can send work to any other. Trusted LAN only.');
    }

    log('');
    if (pairingCode) {
      log('  ┌──────────────────────────────────────────────┐');
      log(`  │  配对码 / PAIRING CODE:  ${String(pairingCode).padEnd(19)}│`);
      log('  └──────────────────────────────────────────────┘');
      log('');
      log('  Run this on every machine you want in the group:');
      log('');
      log(`    w2m-localside --rabbit ${listenInfo.url} --pair ${pairingCode} \\`);
      log('                  --project <path-to-project> --name <machine-name>');
      log('');
      log('  The code rotates after each successful pairing; the new one is');
      log('  printed here, so you can pair the next machine without restarting.');
    }
    if (boundHost === '0.0.0.0') {
      log('  NOTE: bound to 0.0.0.0 -- other machines on your network can reach this');
      log('        relay. It carries no TLS and no authentication beyond device tokens.');
      log('');
    }
  }

  let stopping = false;
  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    if (!values.json) log(`\n  ${signal} received, shutting down...`);
    try {
      await relay.close();
    } catch (error) {
      process.stderr.write(`w2m-rabbit: error while closing: ${formatError(error)}\n`);
      process.exit(1);
    }
    process.exit(0);
  }

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}


