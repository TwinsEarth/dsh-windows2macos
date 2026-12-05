/**
 * w2m-gateway-discover — probe the local gateway for UPnP / NAT-PMP / PCP port-mapping
 * capability, and (unless `--no-map`) apply one short-lived temporary mapping that is
 * deleted before this process exits.
 *
 * This is a **discovery-only** probe. Its report feeds the direct-path doctor; it never
 * decides whether a straight-through connection exists. A SOAP-accepted mapping that the
 * outside cannot reach is reported `mapped_unverified`, not `mapped_verified`.
 *
 * Usage:
 *   w2m-gateway-discover [options]
 *
 * Options:
 *   --json              Always print one line of JSON to stdout (the default; kept as a
 *                       flag for symmetry with the other doctor probes).
 *   --timeout-ms <n>    Whole-discovery budget in milliseconds. Default 3000.
 *   --no-map            Discover capabilities only; do not call AddPortMapping.
 *   --verbose           Emit per-step diagnostics on stderr.
 *   -h, --help          Show this help.
 *
 * Exit codes:
 *   0  probe completed (the JSON report carries the disposition)
 *   2  bad usage
 */

import { parseArgs } from 'node:util';

import { discoverGateway } from '../src/p2p/gateway-discovery.mjs';
import { formatError, isMainModule } from '../src/util/cli.mjs';

const USAGE = `w2m-gateway-discover — gateway port-mapping capability probe

Usage:
  w2m-gateway-discover [options]

Options:
  --json              Print one line of JSON (default).
  --timeout-ms <n>    Discovery budget in ms. Default 3000.
  --no-map            Probe capabilities only; do not apply a mapping.
  --verbose           Per-step diagnostics on stderr.
  -h, --help          Show this help.
`;

function fail(message, code = 2) {
  process.stderr.write(`w2m-gateway-discover: ${message}\n`);
  process.exit(code);
}

const parsed = parseArgs({
  options: {
    json: { type: 'boolean', default: true },
    'timeout-ms': { type: 'string' },
    'no-map': { type: 'boolean', default: false },
    verbose: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
  allowPositionals: false,
});

const { values } = parsed;
if (values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}

let timeoutMs = 3000;
if (values['timeout-ms'] !== undefined) {
  timeoutMs = Number(values['timeout-ms']);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) {
    fail(`--timeout-ms must be an integer in 1..60000, got ${JSON.stringify(values['timeout-ms'])}`);
  }
}

const log = values.verbose
  ? (line) => process.stderr.write(`[gateway-discover] ${line}\n`)
  : () => {};

/**
 * Entry guard: shared `isMainModule`, never a hand-built `file://` URL comparison.
 * Importing this module must not run the probe.
 */
if (isMainModule(import.meta.url)) {
  let report;
  try {
    report = await discoverGateway({
      timeoutMs,
      noMap: values['no-map'],
      verbose: values.verbose,
      log,
    });
  } catch (error) {
    process.stderr.write(`w2m-gateway-discover: ${formatError(error)}\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exit(0);
}
