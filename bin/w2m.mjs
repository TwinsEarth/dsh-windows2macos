#!/usr/bin/env node
/**
 * `w2m` umbrella CLI.
 *
 * v3.8.9 adds `w2m p2p setup` and `w2m p2p doctor`. The package previously exposed only narrow
 * purpose binaries; a stable `w2m` entry point is what lets the fleet run the same migration and
 * acceptance command on macOS, Windows and Linux.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runP2pDoctor } from '../src/p2p/doctor.mjs';
import { runP2pSetup } from '../src/p2p/setup.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function version() {
  try {
    return JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8')).version;
  } catch {
    return 'unknown';
  }
}

async function main(argv) {
  const [group, command, ...rest] = argv;
  if (group === '--version' || group === '-v') {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  if (group === undefined || group === '--help' || group === '-h' || group === 'help') {
    process.stdout.write(
      'usage: w2m <command>\n\n' +
        '  w2m p2p setup [--from-backup] [--signal-url ws://...] [--token-stdin] [--json]\n' +
        '  w2m p2p doctor [--json] [--skip-network]\n' +
        `\nversion ${version()}\n`,
    );
    return 0;
  }
  if (group !== 'p2p') {
    process.stderr.write(`w2m: unknown command group ${JSON.stringify(group)}\n`);
    return 2;
  }
  if (command === 'setup') {
    const { exitCode } = await runP2pSetup(rest);
    return exitCode;
  }
  if (command === 'doctor') {
    const { exitCode } = await runP2pDoctor(rest);
    return exitCode;
  }
  process.stderr.write(`w2m p2p: unknown command ${JSON.stringify(command ?? '')}\n`);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
