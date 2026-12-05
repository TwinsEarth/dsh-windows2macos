/**
 * P2P configuration sources and the independent pool file.
 *
 * v3.8.9 moves the durable WebRTC pool settings out of `cordis.patch.yml` (which DSH's profile
 * convergence may rewrite) and into `$DSH_HOME/w2m/webrtc-pool.json` with mode 0600. The old
 * profile row and the two environment variables keep working, in this order:
 *
 *   1. `dsh-p2p-webrtc.config` in the profile patch;
 *   2. `$DSH_HOME/w2m/webrtc-pool.json`;
 *   3. `W2M_WEBRTC_SIGNAL_URL` / `W2M_WEBRTC_SIGNAL_TOKEN`.
 *
 * Fields are merged with that precedence. A lower source may fill a field the higher source left
 * empty (for example a migrated file supplies the token when the profile only names the URL), but
 * an explicit higher-priority value is never replaced.
 *
 * No error message from this module ever includes a token.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import {
  classifyProviderCommand,
  sanitizeForeignProviderCommand,
} from '../agent/webrtc/provider-node.mjs';
import { extractRowConfig } from './yaml.mjs';

export const CONFIG_FILE_FORMAT = 'w2m-webrtc-pool/1';
export const P2P_CONFIG_SOURCE = Object.freeze({
  PROFILE: 'profile',
  FILE: 'config_file',
  ENV: 'env',
  NONE: 'none',
});

/** All config fields the file may carry, in camelCase (the patch spelling). */
const CONFIG_FIELDS = [
  'mode',
  'autoStart',
  'signalUrl',
  'signalToken',
  'rabbitUrl',
  'room',
  'role',
  'peerId',
  'peerMachineId',
  'machineId',
  'peerPublicKey',
  'peerKeys',
  'deviceKeyDir',
  'deviceKeyFile',
  'allowCreateDeviceKey',
  'providerCommand',
  'providerArgs',
  'providerCwd',
  'providerEnv',
  'providerHint',
  'iceServers',
  'turnServers',
  'turnPolicy',
  'turnCredentialsUrl',
  'preferP2p',
  'allowRelay',
  'maxRttMs',
  'connectTimeoutMs',
  'handshakeTimeoutMs',
  'peerTimeoutMs',
  'statsPollMs',
  'maxFragmentBytes',
];

const ALIASES = {
  signalurl: 'signalUrl',
  signal_url: 'signalUrl',
  signaltoken: 'signalToken',
  signal_token: 'signalToken',
  rabbiturl: 'rabbitUrl',
  rabbit_url: 'rabbitUrl',
  providercommand: 'providerCommand',
  provider_command: 'providerCommand',
  providerargs: 'providerArgs',
  provider_args: 'providerArgs',
  providercwd: 'providerCwd',
  provider_cwd: 'providerCwd',
  providerenv: 'providerEnv',
  provider_env: 'providerEnv',
  providerhint: 'providerHint',
  provider_hint: 'providerHint',
  iceservers: 'iceServers',
  ice_servers: 'iceServers',
  turnservers: 'turnServers',
  turn_servers: 'turnServers',
  turnpolicy: 'turnPolicy',
  turn_policy: 'turnPolicy',
  turncredentialsurl: 'turnCredentialsUrl',
  turn_credentials_url: 'turnCredentialsUrl',
  preferp2p: 'preferP2p',
  prefer_p2p: 'preferP2p',
  allowrelay: 'allowRelay',
  allow_relay: 'allowRelay',
  maxrttms: 'maxRttMs',
  max_rtt_ms: 'maxRttMs',
  connecttimeoutms: 'connectTimeoutMs',
  connect_timeout_ms: 'connectTimeoutMs',
  handshaketimeoutms: 'handshakeTimeoutMs',
  handshake_timeout_ms: 'handshakeTimeoutMs',
  peertimeoutms: 'peerTimeoutMs',
  peer_timeout_ms: 'peerTimeoutMs',
  statspollms: 'statsPollMs',
  stats_poll_ms: 'statsPollMs',
  maxfragmentbytes: 'maxFragmentBytes',
  max_fragment_bytes: 'maxFragmentBytes',
  maxpeers: 'maxPeers',
  max_peers: 'maxPeers',
  autostart: 'autoStart',
  autonrestore: 'autoRestore',
  peermachineid: 'peerMachineId',
  machineid: 'machineId',
  peerpublickey: 'peerPublicKey',
  peerkeys: 'peerKeys',
  devicekeydir: 'deviceKeyDir',
  devicekeyfile: 'deviceKeyFile',
  allowcreatedevicekey: 'allowCreateDeviceKey',
};

/** Resolve DSH_HOME from an explicit dependency, the environment, or `~/.dsh`. */
export function resolveDshHome(explicit, env = process.env) {
  if (typeof explicit === 'string' && explicit !== '') return resolve(explicit);
  const value = env?.DSH_HOME;
  if (typeof value === 'string' && value !== '') return resolve(value);
  return join(homedir(), '.dsh');
}

/** `$DSH_HOME/w2m/webrtc-pool.json`. */
export function poolConfigPath(dshHome) {
  return join(dshHome, 'w2m', 'webrtc-pool.json');
}

function canonicalKey(key) {
  const lower = String(key).toLowerCase();
  return ALIASES[lower] ?? (CONFIG_FIELDS.includes(key) ? key : null);
}

/** Convert a snake_case/camelCase object into the canonical camelCase fields. */
export function canonicalizePoolConfig(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return {};
  const source = input.config && typeof input.config === 'object' && !Array.isArray(input.config)
    ? input.config
    : input;
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    const canonical = canonicalKey(key);
    if (canonical === null || value === undefined) continue;
    out[canonical] = value;
  }
  return out;
}

/**
 * Strip a foreign absolute `providerCommand` before a config is persisted.
 *
 * A local absolute path the operator configured on this machine is kept; a bare command is kept.
 * An absolute path that does not exist here (copied from another machine's profile) is dropped and
 * replaced by a `providerHint` that records the local re-resolution without carrying any foreign
 * drive-letter path back into the file.
 *
 * @param {object} config
 * @param {{source?:string, cwd?:string}} [options]
 * @returns {object} a new config object
 */
export function sanitizeProviderConfig(config, { source = 'setup', cwd = '' } = {}) {
  const out = { ...config };
  const raw = typeof out.providerCommand === 'string' ? out.providerCommand : '';
  const { command, hint } = sanitizeForeignProviderCommand(raw, { cwd, source });
  if (command === '') delete out.providerCommand;
  else out.providerCommand = command;
  if (hint) out.providerHint = hint;
  return out;
}

function hasValue(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/**
 * Read the independent file.
 *
 * @returns {{present:boolean, config:object, error:string|null, mode_ok:boolean|null, path:string}}
 */
export function readPoolConfigFile(file) {
  const result = { present: false, config: {}, error: null, mode_ok: null, path: file };
  if (!existsSync(file)) return result;
  result.present = true;
  try {
    const info = statSync(file);
    // POSIX only; Windows stat mode carries no group/other bits we can enforce here.
    if (process.platform !== 'win32') result.mode_ok = (info.mode & 0o077) === 0;
  } catch {
    result.mode_ok = null;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    result.error = `could not parse ${file}: ${error instanceof Error ? error.message : String(error)}`;
    return result;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    result.error = `${file} is not a JSON object`;
    return result;
  }
  result.config = canonicalizePoolConfig(parsed);
  return result;
}

/**
 * Write the independent file atomically with mode 0600.
 *
 * @param {object} config canonical or camelCase fields
 * @param {{dshHome:string, now?:()=>Date}} options
 * @returns {{ok:true, path:string, bytes:number, mode:string}|{ok:false, code:string, detail:string}}
 */
export function writePoolConfigFile(config, { dshHome, now = () => new Date() } = {}) {
  if (typeof dshHome !== 'string' || dshHome === '') {
    return { ok: false, code: 'WEBRTC_POOL_CONFIG_MISSING', detail: 'DSH_HOME could not be resolved' };
  }
  const base = canonicalizePoolConfig(config);
  const canonical = sanitizeProviderConfig(base, {
    source: 'config_file',
    cwd: typeof base.providerCwd === 'string' ? base.providerCwd : '',
  });
  const payload = {
    format: CONFIG_FILE_FORMAT,
    updated_at: now().toISOString(),
    ...canonical,
  };
  const file = poolConfigPath(dshHome);
  const dir = dirname(file);
  const temp = join(dir, `.webrtc-pool.json.tmp-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* Windows: ACLs, not POSIX mode */
    }
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(temp, 0o600);
    } catch {
      /* Windows: ACLs, not POSIX mode */
    }
    renameSync(temp, file);
    try {
      chmodSync(file, 0o600);
    } catch {
      /* Windows: ACLs, not POSIX mode */
    }
    return { ok: true, path: file, bytes: Buffer.byteLength(JSON.stringify(payload)), mode: '0600' };
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* best effort */
    }
    return { ok: false, code: 'WEBRTC_POOL_CONFIG_WRITE_FAILED', detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Read `dsh-p2p-webrtc.config` from one profile patch. */
export function readProfileConfig({ dshHome, profile = 'desktop' } = {}) {
  const file = join(dshHome, 'profiles', profile, 'cordis.patch.yml');
  if (!existsSync(file)) return { present: false, config: {}, file, error: null };
  try {
    const extracted = extractRowConfig(readFileSync(file, 'utf8'), 'dsh-p2p-webrtc');
    if (!extracted.found) return { present: false, config: {}, file, error: null };
    return {
      present: extracted.config !== null,
      config: canonicalizePoolConfig(extracted.config ?? {}),
      file,
      error: extracted.config === null ? extracted.reason : null,
    };
  } catch (error) {
    return { present: false, config: {}, file, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Profiles that either contain the W2M package or carry a patch file, desktop first. */
export function listProfileNames(dshHome) {
  const root = join(dshHome, 'profiles');
  let names = [];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => existsSync(join(root, name, 'cordis.patch.yml')))
      .sort();
  } catch {
    return [];
  }
  return names.sort((a, b) => (a === 'desktop' ? -1 : b === 'desktop' ? 1 : a.localeCompare(b)));
}

/**
 * Operator-level TURN override, read from the environment.
 *
 * Deliberately applied *after* the profile/file layers: the desktop app owns its
 * `cordis.patch.yml`, so an operator who exports `W2M_TURN_URL` (plus `W2M_TURN_USER` /
 * `W2M_TURN_PASS`) is overriding a shipped profile row on purpose, without editing files the
 * app may rewrite. `W2M_TURN_URL` accepts a comma-separated list of `turn:`/`turns:` URLs.
 *
 * @param {object} [env]
 * @returns {{urls:string[], username?:string, credential?:string}|null} null when unset/invalid.
 */
export function turnServersFromEnv(env = process.env) {
  const raw = env?.W2M_TURN_URL;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const urls = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => /^turns?:/i.test(part));
  if (urls.length === 0) return null;
  const entry = { urls };
  if (typeof env.W2M_TURN_USER === 'string' && env.W2M_TURN_USER !== '') {
    entry.username = env.W2M_TURN_USER;
  }
  if (typeof env.W2M_TURN_PASS === 'string' && env.W2M_TURN_PASS !== '') {
    entry.credential = env.W2M_TURN_PASS;
  }
  return entry;
}

/**
 * Resolve the effective P2P configuration.
 *
 * @param {{profileConfig?:object, fileConfig?:object, env?:object, profile_file?:string,
 *   config_file?:string, config_file_present?:boolean, config_file_error?:string,
 *   config_file_mode_ok?:boolean|null}} input
 */
export function resolvePoolConfig(input = {}) {
  const profile = canonicalizePoolConfig(input.profileConfig ?? {});
  const file = canonicalizePoolConfig(input.fileConfig ?? {});
  const env = input.env ?? process.env;
  const envConfig = {};
  if (typeof env.W2M_WEBRTC_SIGNAL_URL === 'string' && env.W2M_WEBRTC_SIGNAL_URL !== '') {
    envConfig.signalUrl = env.W2M_WEBRTC_SIGNAL_URL;
  }
  if (typeof env.W2M_WEBRTC_SIGNAL_TOKEN === 'string' && env.W2M_WEBRTC_SIGNAL_TOKEN !== '') {
    envConfig.signalToken = env.W2M_WEBRTC_SIGNAL_TOKEN;
  }

  const layers = [
    [P2P_CONFIG_SOURCE.PROFILE, profile],
    [P2P_CONFIG_SOURCE.FILE, file],
    [P2P_CONFIG_SOURCE.ENV, envConfig],
  ];
  const config = {};
  let signalSource = P2P_CONFIG_SOURCE.NONE;
  for (const key of CONFIG_FIELDS) {
    for (const [name, layer] of layers) {
      if (!hasValue(layer[key])) continue;
      config[key] = layer[key];
      if (key === 'signalUrl') signalSource = name;
      break;
    }
  }

  // Operator override: an exported TURN server wins over the profile row. The signal fields keep
  // the conservative profile→file→env order because a profile's signal URL is paired with its own
  // token; TURN has no such pairing, and a stale profile TURN is exactly the blocker this overrides.
  const envTurn = turnServersFromEnv(env);
  if (envTurn !== null) {
    config.turnServers = [envTurn];
    if (config.allowRelay === undefined) config.allowRelay = true;
  }

  const warnings = [];
  // `autoStart` is an enable switch, not a value to negotiate: a durable file or an explicit
  // environment setting must be able to turn the pool on even when a shipped profile row still
  // carries the old `autoStart: false` default. A profile `true` still wins in the other direction.
  if (layers.some(([, layer]) => layer.autoStart === true)) config.autoStart = true;
  if (input.config_file_present === true && input.config_file_mode_ok === false) {
    warnings.push(`${input.config_file ?? 'webrtc-pool.json'} is readable by group or others; expected mode 0600`);
  }
  if (input.config_file_error) warnings.push(input.config_file_error);
  if (input.profile_file && input.profile_error === 'config-missing') {
    warnings.push(`${input.profile_file} has a dsh-p2p-webrtc row without a config block`);
  }

  return {
    config,
    config_source: signalSource,
    turn_source: envTurn !== null ? P2P_CONFIG_SOURCE.ENV : P2P_CONFIG_SOURCE.NONE,
    signal_url_present: typeof config.signalUrl === 'string' && config.signalUrl !== '',
    signal_token_present: typeof config.signalToken === 'string' && config.signalToken !== '',
    profile_config_present: Object.keys(profile).length > 0,
    config_file_present: input.config_file_present === true,
    config_file: input.config_file ?? null,
    profile_file: input.profile_file ?? null,
    warnings,
  };
}

/**
 * Load the effective configuration from all three sources.
 * @param {{dshHome?:string, profile?:string, env?:object, profileConfig?:object}} options
 */
export function loadPoolConfig(options = {}) {
  const dshHome = resolveDshHome(options.dshHome, options.env ?? process.env);
  const profile =
    options.profileConfig !== undefined
      ? { present: true, config: canonicalizePoolConfig(options.profileConfig), file: null, error: null }
      : readProfileConfig({ dshHome, profile: options.profile ?? 'desktop' });
  const filePath = poolConfigPath(dshHome);
  const file = readPoolConfigFile(filePath);
  const resolved = resolvePoolConfig({
    profileConfig: profile.config,
    fileConfig: file.config,
    env: options.env ?? process.env,
    profile_file: profile.file,
    profile_error: profile.error,
    config_file: filePath,
    config_file_present: file.present,
    config_file_error: file.error,
    config_file_mode_ok: file.mode_ok,
  });
  return {
    ...resolved,
    dsh_home: dshHome,
    profile_name: options.profile ?? 'desktop',
    profile_present: profile.present,
    profile_error: profile.error,
    file_read: file,
  };
}

/**
 * Scan profile patches for the newest complete `dsh-p2p-webrtc` config block.
 *
 * Backups are named `cordis.patch.yml.bak-*`; both the timestamp-suffixed writer in this project
 * (`bak-<ISO>`) and the epoch form observed on the Mac fleet (`bak-<epoch-ms>`) are scanned.
 *
 * @returns {{ok:true, file:string, mtime_ms:number, config:object, candidates:string[]}
 *   | {ok:false, code:string, detail:string, candidates:string[]}}
 */
export function findLatestBackupConfig({ dshHome, profile } = {}) {
  const profiles = profile
    ? [profile]
    : listProfileNames(dshHome).length > 0
      ? listProfileNames(dshHome)
      : ['desktop'];
  const candidates = [];
  let best = null;
  for (const name of profiles) {
    const dir = join(dshHome, 'profiles', name);
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/^cordis\.patch\.yml\.bak-/.test(entry.name)) continue;
      const file = join(dir, entry.name);
      candidates.push(file);
      let info;
      try {
        info = statSync(file);
      } catch {
        continue;
      }
      let extracted;
      try {
        extracted = extractRowConfig(readFileSync(file, 'utf8'), 'dsh-p2p-webrtc');
      } catch {
        continue;
      }
      if (!extracted.found || extracted.config === null) continue;
      const config = canonicalizePoolConfig(extracted.config);
      if (!hasValue(config.signalUrl)) continue;
      if (best === null || info.mtimeMs > best.mtime_ms) {
        best = { file, mtime_ms: info.mtimeMs, config, profile: name };
      }
    }
  }
  candidates.sort();
  if (best === null) {
    return {
      ok: false,
      code: 'W2M_P2P_BACKUP_NOT_FOUND',
      detail: `no complete dsh-p2p-webrtc config found in cordis.patch.yml.bak-* under ${join(dshHome, 'profiles')}`,
      candidates,
    };
  }
  return { ok: true, ...best, candidates };
}

/** A redacted config view for doctor output. */
export function describePoolConfigForDoctor(config = {}) {
  const providerClass = classifyProviderCommand(
    typeof config.providerCommand === 'string' ? config.providerCommand : '',
  );
  return {
    signal_url: typeof config.signalUrl === 'string' ? config.signalUrl : null,
    signal_token_present: typeof config.signalToken === 'string' && config.signalToken !== '',
    provider_command: typeof config.providerCommand === 'string' ? basename(config.providerCommand) : null,
    provider_command_kind: providerClass.kind,
    provider_command_absolute: providerClass.absolute,
    provider_hint: config.providerHint ?? null,
    provider_cwd: typeof config.providerCwd === 'string' ? config.providerCwd : null,
    turn_server_count: Array.isArray(config.turnServers) ? config.turnServers.length : 0,
    ice_server_count: Array.isArray(config.iceServers) ? config.iceServers.length : 0,
  };
}
