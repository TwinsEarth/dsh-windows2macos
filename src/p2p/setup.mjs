/**
 * `w2m p2p setup`: create the independent WebRTC pool config.
 *
 * This command never edits `cordis.patch.yml`. It writes `$DSH_HOME/w2m/webrtc-pool.json` with mode
 * 0600, so DSH's profile convergence can replace the profile patch without taking the pool
 * credentials with it.
 *
 * Two entry points:
 *   - `--from-backup` scans `cordis.patch.yml.bak-*` and restores the newest complete
 *     `dsh-p2p-webrtc` block (the Mac fleet has such a backup);
 *   - explicit `--signal-url ... --token-stdin` for a machine with no backup. The token is read from
 *     stdin so it does not land in shell history or the process list.
 */

import { createHash } from 'node:crypto';

import {
  canonicalizePoolConfig,
  findLatestBackupConfig,
  loadPoolConfig,
  poolConfigPath,
  resolveDshHome,
  sanitizeProviderConfig,
  writePoolConfigFile,
} from './config-source.mjs';

function parseArgs(argv) {
  const out = {
    fromBackup: false,
    tokenStdin: false,
    dryRun: false,
    force: false,
    signalUrl: '',
    token: '',
    providerCommand: '',
    providerArgs: [],
    providerCwd: '',
    dshHome: '',
    profile: '',
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case '--from-backup':
        out.fromBackup = true;
        break;
      case '--token-stdin':
        out.tokenStdin = true;
        break;
      case '--dry-run':
        out.dryRun = true;
        break;
      case '--force':
        out.force = true;
        break;
      case '--json':
        out.json = true;
        break;
      case '--signal-url':
        out.signalUrl = next();
        break;
      case '--token':
        out.token = next();
        break;
      case '--provider-command':
        out.providerCommand = next();
        break;
      case '--provider-arg':
        out.providerArgs.push(next());
        break;
      case '--provider-cwd':
        out.providerCwd = next();
        break;
      case '--dsh-home':
        out.dshHome = next();
        break;
      case '--profile':
        out.profile = next();
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return out;
}

/** Read stdin once; used only by `--token-stdin`. */
export function readStdinToken(stream = process.stdin) {
  return new Promise((resolve, reject) => {
    let data = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      data += chunk;
      if (data.length > 16_384) {
        reject(new Error('token on stdin is unexpectedly large'));
      }
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(data.trim()));
  });
}

function fingerprint(value) {
  if (typeof value !== 'string' || value === '') return null;
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function redactedConfig(config) {
  const copy = { ...config };
  if (copy.signalToken !== undefined) copy.signalToken = copy.signalToken === '' ? '' : '<redacted>';
  if (copy.peerPublicKey !== undefined) copy.peerPublicKey = copy.peerPublicKey === '' ? '' : '<redacted>';
  if (copy.peerKeys !== undefined && copy.peerKeys !== null && typeof copy.peerKeys === 'object') {
    copy.peerKeys = Object.fromEntries(Object.keys(copy.peerKeys).map((key) => [key, '<redacted>']));
  }
  if (Array.isArray(copy.turnServers)) {
    copy.turnServers = copy.turnServers.map((server) => ({
      ...server,
      username: server?.username === undefined ? undefined : '<redacted>',
      credential: server?.credential === undefined ? undefined : '<redacted>',
    }));
  }
  return copy;
}

/**
 * @param {string[]} argv
 * @param {{env?:object, stdin?:NodeJS.ReadableStream, now?:()=>Date, stdout?:(s:string)=>void,
 *   stderr?:(s:string)=>void}} [io]
 * @returns {Promise<{exitCode:number, result:object}>}
 */
export async function runP2pSetup(argv, io = {}) {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? ((text) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text) => process.stderr.write(text));
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    const result = { ok: false, code: 'W2M_P2P_SETUP_BAD_ARGUMENT', detail: error.message };
    if (argv.includes('--json')) stdout(`${JSON.stringify(result, null, 2)}\n`);
    else stderr(`w2m p2p setup: ${result.detail}\n`);
    return { exitCode: 2, result };
  }
  if (options.help === true) {
    stdout(
      'usage: w2m p2p setup [--from-backup] [--signal-url ws://...] [--token-stdin]\n' +
        '                     [--provider-command <executable>] [--provider-arg <arg>]...\n' +
        '                     [--provider-cwd <dir>] [--dsh-home <dir>] [--dry-run] [--json]\n',
    );
    return { exitCode: 0, result: { ok: true, help: true } };
  }

  const dshHome = resolveDshHome(options.dshHome, env);
  const configFile = poolConfigPath(dshHome);
  const existing = loadPoolConfig({ dshHome, env, profile: options.profile || 'desktop' });
  let config = { ...existing.config };
  let source = null;
  let backup = null;
  const warnings = [];

  if (options.fromBackup === true) {
    backup = findLatestBackupConfig({ dshHome, ...(options.profile ? { profile: options.profile } : {}) });
    if (backup.ok !== true) {
      const result = {
        ok: false,
        code: backup.code,
        detail: backup.detail,
        next:
          'no backup was found; inject the token once with ' +
          '`w2m p2p setup --signal-url ws://... --token-stdin --provider-command ...`',
        candidates: backup.candidates,
      };
      if (options.json) stdout(`${JSON.stringify(result, null, 2)}\n`);
      else stderr(`w2m p2p setup: ${result.detail}\n${result.next}\n`);
      return { exitCode: 3, result };
    }
    config = { ...config, ...backup.config };
    source = 'backup';
  }

  if (options.signalUrl !== '') config.signalUrl = options.signalUrl;
  if (options.providerCommand !== '') config.providerCommand = options.providerCommand;
  if (options.providerArgs.length > 0) config.providerArgs = options.providerArgs;
  if (options.providerCwd !== '') config.providerCwd = options.providerCwd;
  if (options.tokenStdin === true) {
    try {
      const token = await readStdinToken(io.stdin ?? process.stdin);
      if (token !== '') config.signalToken = token;
    } catch (error) {
      const result = { ok: false, code: 'W2M_P2P_TOKEN_STDIN_FAILED', detail: error.message };
      if (options.json) stdout(`${JSON.stringify(result, null, 2)}\n`);
      else stderr(`w2m p2p setup: ${result.detail}\n`);
      return { exitCode: 4, result };
    }
  } else if (options.token !== '') {
    config.signalToken = options.token;
  }

  config = canonicalizePoolConfig(config);
  // Never persist an absolute path that exists only on the machine which produced the config:
  // strip it here and let the launcher re-resolve locally. A local absolute path the operator
  // configured on this machine, and bare command names, are kept untouched.
  const providerSource = backup !== null && backup.ok === true ? 'backup' : 'setup';
  config = sanitizeProviderConfig(config, { source: providerSource, cwd: config.providerCwd ?? '' });
  if (config.providerHint) {
    warnings.push(
      `providerCommand was an absolute path absent on this machine; cleared and re-resolved locally (${config.providerHint.original_basename})`,
    );
  }
  // A setup command exists to make the shared pool usable; a bare explicit injection should not
  // leave the row in single mode or with autoStart off. Existing explicit values still win.
  if (config.mode === undefined) config.mode = 'pool';
  if (config.autoStart === undefined) config.autoStart = true;
  if (typeof config.signalUrl !== 'string' || config.signalUrl === '') {
    const result = {
      ok: false,
      code: 'W2M_P2P_SIGNAL_URL_REQUIRED',
      detail: 'no signalUrl in the backup/existing config and --signal-url was not supplied',
      next: 'run `w2m p2p setup --signal-url ws://... --token-stdin`',
    };
    if (options.json) stdout(`${JSON.stringify(result, null, 2)}\n`);
    else stderr(`w2m p2p setup: ${result.detail}\n`);
    return { exitCode: 5, result };
  }
  if (typeof config.signalToken !== 'string' || config.signalToken === '') {
    warnings.push('signalToken is empty; a signaling server that requires a token will refuse the join');
  }
  if (backup !== null && backup.ok === true) {
    warnings.push(`restored from ${backup.file} (profile=${backup.profile})`);
  }

  const result = {
    ok: true,
    dry_run: options.dryRun === true,
    source: source ?? (options.signalUrl !== '' ? 'explicit' : 'existing'),
    path: configFile,
    mode: '0600',
    config_source: options.dryRun === true ? (existing.config_source ?? 'none') : 'config_file',
    backup_file: backup?.ok === true ? backup.file : null,
    backup_candidates: backup?.candidates ?? [],
    warnings,
    config: redactedConfig(config),
  };
  if (options.dryRun === true) {
    if (options.json) stdout(`${JSON.stringify(result, null, 2)}\n`);
    else stdout(`w2m p2p setup: dry run; would write ${configFile}\n`);
    return { exitCode: 0, result };
  }

  const written = writePoolConfigFile(config, { dshHome, ...(io.now ? { now: io.now } : {}) });
  if (written.ok !== true) {
    const failed = { ...result, ok: false, code: written.code, detail: written.detail };
    if (options.json) stdout(`${JSON.stringify(failed, null, 2)}\n`);
    else stderr(`w2m p2p setup: ${written.detail}\n`);
    return { exitCode: 6, result: failed };
  }
  const output = { ...result, path: written.path, bytes: written.bytes, mode: written.mode };
  if (options.json) stdout(`${JSON.stringify(output, null, 2)}\n`);
  else {
    stdout(`w2m p2p setup: wrote ${written.path} (${written.mode}, ${written.bytes} bytes)\n`);
    if (warnings.length > 0) for (const warning of warnings) stderr(`  warning: ${warning}\n`);
    stdout('next: restart DSH, then run `w2m p2p doctor --json`\n');
  }
  return { exitCode: 0, result: output };
}

export { fingerprint };
