/**
 * TURN Allocate probe shipped inside the package (unlike `scripts/`, `src/` is in the npm files
 * list). `w2m p2p doctor` spawns it with the provider Node so it loads the same `node-datachannel`
 * addon as the provider.
 *
 * Pass condition: at least one `typ relay` candidate. A host/srflx candidate alone is not an
 * allocation.
 *
 * usage: node turn-allocate-probe.mjs --provider-cwd <dir> --turn <url[,url]> [--wait-ms 8000]
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';

const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = args[index + 1];
  return value === undefined || value.startsWith('--') ? fallback : value;
}

const providerCwd = arg('provider-cwd', '');
const urls = String(arg('turn', process.env.W2M_TURN_PROBE_URLS ?? '') ?? '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
const waitMs = Number(arg('wait-ms', '8000'));

if (providerCwd === '' || urls.length === 0) {
  process.stdout.write(`${JSON.stringify({ ok: false, detail: 'provider-cwd and turn are required' })}\n`);
  process.exit(2);
}

let ndc;
try {
  const requireFromProvider = createRequire(join(providerCwd, 'package.json'));
  ndc = requireFromProvider('node-datachannel');
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, detail: `node-datachannel load failed: ${error.message}` })}\n`);
  process.exit(3);
}

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function probe(url, index) {
  const candidates = [];
  const pc = new ndc.PeerConnection(`turn-doctor-${index}`, {
    iceServers: [url],
    maxMessageSize: 4 * 1024 * 1024,
  });
  pc.onLocalCandidate((candidate) => candidates.push(candidate));
  pc.createDataChannel('probe');
  pc.setLocalDescription();
  await sleep(waitMs);
  const relay = candidates.filter((candidate) => /\btyp relay\b/.test(candidate));
  try {
    pc.close();
  } catch {
    /* cleanup must not hide evidence */
  }
  return {
    url: url.replace(/^(turn|turns):[^@]*@/i, '$1:<redacted>@'),
    ok: relay.length > 0,
    relay_count: relay.length,
    relay_candidates: relay,
    candidate_count: candidates.length,
  };
}

const results = [];
for (let index = 0; index < urls.length; index += 1) results.push(await probe(urls[index], index));
// Emit the verdict first. `ndc.cleanup()` raises an access violation on Windows
// (exit 0xC0000005) after the candidates are already collected, so keep it off
// win32 — process exit reclaims the addon anyway.
process.stdout.write(
  `${JSON.stringify({ ok: results.every((result) => result.ok), wait_ms: waitMs, results })}\n`,
);
if (process.platform !== 'win32') {
  try {
    ndc.cleanup();
  } catch {
    /* library cleanup is not a probe result */
  }
}
process.exit(0);
