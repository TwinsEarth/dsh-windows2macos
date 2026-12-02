#!/usr/bin/env node
/**
 * Release gate for a stable version: one command for the checks that have actually delayed a release.
 *
 * The 3.8.7 release spent most of its wall clock on two avoidable loops:
 *
 *   1. the full declared suite ran twice on Windows, and the second run (with an installed Harness) hit
 *      preflight's 30-minute suite ceiling and had to be abandoned;
 *   2. the tarball was packed before the acceptance record was added, so `claims` found the record in
 *      the tree but not in the package and the package had to be rebuilt and the gate re-run.
 *
 * This script does not replace `preflight.mjs`. It replaces the local *duplicate* of it: `check` is a
 * seconds-long content gate, and `prepare` packs only after the release commit exists, so the tarball
 * the tag publishes is the tarball this gate measured. The full suite and the real preflight stay in
 * CI, where they run once, on the host the release workflow pins.
 *
 * Usage:
 *   node scripts/release-check.mjs check
 *   node scripts/release-check.mjs prepare
 *   node scripts/release-check.mjs verify [<version>]
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isMainModule } from '../src/util/cli.mjs';
import { validateEvidence } from '../src/acceptance/evidence.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STABLE = /^\d+\.\d+\.\d+$/;

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** Run git and return its output without throwing; callers decide whether the failure is a problem. */
function git(args, cwd = ROOT) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  };
}

/**
 * Check every manifest that carries the version.
 *
 * `.claude-plugin/marketplace.json` has three copies (top-level, metadata and the plugin entry); the
 * Codex file carries the version inside an `@scope/name@version` argument. Both were missed by
 * hand-edits before, so they are read structurally rather than searched for a number.
 *
 * @param {{file: string, label: string, value: unknown}[]} entries
 * @param {string} expected
 * @returns {string[]}
 */
export function versionAgreementProblems(entries, expected) {
  const problems = [];
  for (const entry of entries) {
    if (entry.value !== expected) {
      problems.push(`${entry.file}${entry.label} is ${JSON.stringify(entry.value)}, expected ${expected}`);
    }
  }
  return problems;
}

/** Collect the version entries from the repository's manifests. */
export function manifestVersionEntries(root = ROOT) {
  const entries = [];
  const addJson = (file) => {
    const path = join(root, file);
    const json = readJson(path);
    entries.push({ file, label: '', value: json.version });
    return json;
  };
  addJson('package.json');
  addJson('plugin.json');
  addJson('.claude-plugin/plugin.json');
  const marketplace = addJson('.claude-plugin/marketplace.json');
  entries.push({
    file: '.claude-plugin/marketplace.json',
    label: ' metadata.version',
    value: marketplace.metadata?.version,
  });
  for (const [index, plugin] of (marketplace.plugins ?? []).entries()) {
    entries.push({
      file: '.claude-plugin/marketplace.json',
      label: ` plugins[${index}].version`,
      value: plugin.version,
    });
  }
  const codexPath = join(root, 'codex/mcp-servers.toml');
  const codex = readFileSync(codexPath, 'utf8');
  const matches = [
    ...codex.matchAll(
      new RegExp(`@twinsearth/w2m-dsh-plugin@([0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?)`, 'g'),
    ),
  ];
  if (matches.length === 0) {
    entries.push({ file: 'codex/mcp-servers.toml', label: ' package pin', value: null });
  } else {
    for (const match of matches)
      entries.push({ file: 'codex/mcp-servers.toml', label: ' package pin', value: match[1] });
  }
  return entries;
}

/**
 * The newest CHANGELOG heading must be the version being released, and it must have a body.
 *
 * A heading alone is not an entry: the release body is derived from this section, and an empty one
 * would publish an empty note while every version check still passed.
 *
 * @param {string} text
 * @param {string} version
 * @returns {string[]}
 */
export function changelogProblems(text, version) {
  const lines = text.split('\n');
  const headings = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^## \[([^\]]+)\]/.exec(lines[index]);
    if (match !== null) headings.push({ version: match[1], index });
  }
  if (headings.length === 0) return ['CHANGELOG.md has no version headings'];
  const problems = [];
  if (headings[0].version !== version) {
    problems.push(`the newest CHANGELOG entry is ${headings[0].version}, expected ${version}`);
  }
  const start = headings.find((heading) => heading.version === version);
  if (start === undefined) {
    problems.push(`CHANGELOG.md has no "## [${version}]" entry`);
    return problems;
  }
  const next = headings.find((heading) => heading.index > start.index);
  const body = lines
    .slice(start.index + 1, next?.index ?? lines.length)
    .join('\n')
    .trim();
  if (body === '') problems.push(`the CHANGELOG entry for ${version} is empty`);
  return problems;
}

/** A release commit may not leave tracked edits behind; untracked scratch files are allowed. */
export function worktreeProblems(porcelain) {
  return porcelain
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '' && !line.startsWith('??'))
    .map((line) => `tracked change not committed: ${line}`);
}

/**
 * Check the acceptance directory without reading git.
 *
 * The version field is checked here as well as by the generic schema: a valid record for a different
 * version would satisfy the schema but say nothing about this release.
 */
export function acceptanceProblems(root, version) {
  const directory = join(root, 'docs', 'acceptance', version);
  if (!existsSync(directory))
    return { problems: [`no acceptance directory at docs/acceptance/${version}`], files: [] };
  const files = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort();
  if (files.length === 0) return { problems: [`docs/acceptance/${version} has no JSON record`], files: [] };
  const problems = [];
  for (const name of files) {
    const path = join(directory, name);
    let record;
    try {
      record = readJson(path);
    } catch (error) {
      problems.push(`${name}: not valid JSON (${error.message})`);
      continue;
    }
    const verdict = validateEvidence(record);
    for (const error of verdict.errors) problems.push(`${name}: ${error.field}: ${error.message}`);
    if (record.version !== version)
      problems.push(`${name}: version is ${JSON.stringify(record.version)}, expected ${version}`);
  }
  return { problems, files };
}

/** The packed tree must carry every source document the release claims, including the acceptance record. */
export function tarballListingProblems(listing, acceptancePaths) {
  const entries = new Set(listing);
  const problems = [];
  if (!entries.has('package/package.json')) problems.push('the tarball has no package/package.json');
  if (!entries.has('package/CHANGELOG.md')) problems.push('the tarball has no package/CHANGELOG.md');
  for (const path of acceptancePaths) {
    const packed = `package/${path.replaceAll('\\', '/')}`;
    if (!entries.has(packed)) {
      problems.push(`the tarball is missing ${packed} -- repack after committing the acceptance record`);
    }
  }
  return problems;
}

function listTarball(path) {
  const result = spawnSync('tar', ['-tzf', path], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) {
    return {
      ok: false,
      entries: [],
      detail: (result.stderr ?? result.error?.message ?? 'tar failed').trim(),
    };
  }
  return {
    ok: true,
    entries: result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
    detail: '',
  };
}

function tarballPackageVersion(path) {
  const result = spawnSync('tar', ['-xOzf', path, 'package/package.json'], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0)
    return { version: null, detail: (result.stderr ?? result.error?.message ?? 'tar failed').trim() };
  try {
    return { version: JSON.parse(result.stdout).version, detail: '' };
  } catch (error) {
    return { version: null, detail: error.message };
  }
}

function contentCheck(version) {
  const problems = [];
  if (!STABLE.test(version)) problems.push(`version ${version} is not a stable x.y.z version`);
  try {
    problems.push(...versionAgreementProblems(manifestVersionEntries(), version));
  } catch (error) {
    problems.push(`could not read a version manifest: ${error.message}`);
  }
  try {
    problems.push(...changelogProblems(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), version));
  } catch (error) {
    problems.push(`could not read CHANGELOG.md: ${error.message}`);
  }
  const acceptance = acceptanceProblems(ROOT, version);
  problems.push(...acceptance.problems);
  return { problems, acceptance };
}

function committedCheck(version, acceptanceFiles) {
  const problems = [];
  const status = git(['status', '--porcelain']);
  if (!status.ok) problems.push(`git status failed: ${status.stderr}`);
  else problems.push(...worktreeProblems(status.stdout));

  for (const name of acceptanceFiles) {
    const path = relative(ROOT, join(ROOT, 'docs', 'acceptance', version, name)).replaceAll('\\', '/');
    const tracked = git(['ls-files', '--error-unmatch', path]);
    if (!tracked.ok) problems.push(`${path} is not committed -- the tag would not contain it`);
  }

  const tag = git(['tag', '-l', `v${version}`]);
  if (tag.ok && tag.stdout !== '') problems.push(`tag v${version} already exists locally`);
  return problems;
}

function packCheck(version, acceptanceFiles) {
  const name = `twinsearth-w2m-dsh-plugin-${version}.tgz`;
  const path = join(ROOT, 'dist', name);
  if (!existsSync(path))
    return {
      problems: [`no tarball at dist/${name} -- run npm run release:prepare`],
      path,
      bytes: 0,
      sha256: '',
    };
  const listing = listTarball(path);
  if (!listing.ok)
    return { problems: [`could not list dist/${name}: ${listing.detail}`], path, bytes: 0, sha256: '' };
  const paths = acceptanceFiles.map((file) =>
    relative(ROOT, join(ROOT, 'docs', 'acceptance', version, file)),
  );
  const problems = tarballListingProblems(listing.entries, paths);
  const packed = tarballPackageVersion(path);
  if (packed.version !== version)
    problems.push(
      `the tarball package.json version is ${JSON.stringify(packed.version)}, expected ${version}`,
    );
  const bytes = readFileSync(path);
  return { problems, path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function printProblems(problems) {
  for (const problem of problems) process.stderr.write(`  FAIL ${problem}\n`);
}

function report(version, result, success = 'GREEN: manifests, CHANGELOG, acceptance and packed tree agree') {
  const label = result.path === undefined ? '' : ` ${result.bytes} B  sha256 ${result.sha256}`;
  process.stdout.write(`\nrelease gate ${version}${label}\n`);
  if (result.problems.length > 0) {
    printProblems(result.problems);
    process.stdout.write(`\nRED: ${result.problems.length} problem(s); do not tag\n`);
    return 1;
  }
  process.stdout.write(`  ${success}\n`);
  return 0;
}

function check(version) {
  const content = contentCheck(version);
  return report(version, { problems: content.problems }, 'GREEN: manifests, CHANGELOG and acceptance agree');
}

function prepare(version) {
  const content = contentCheck(version);
  if (content.problems.length > 0) return report(version, { problems: content.problems });

  const committed = committedCheck(version, content.acceptance.files);
  if (committed.length > 0) return report(version, { problems: committed });

  const packed = spawnSync(process.execPath, ['scripts/pack.mjs', '--out', 'dist'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (packed.status !== 0) {
    return report(version, { problems: [`scripts/pack.mjs exited ${packed.status}`] });
  }

  const tarball = packCheck(version, content.acceptance.files);
  return report(version, {
    problems: tarball.problems,
    path: tarball.path,
    bytes: tarball.bytes,
    sha256: tarball.sha256,
  });
}

function verify(version) {
  const args = [
    'scripts/verify-release-bytes.mjs',
    version,
    '--dist',
    join('dist', `twinsearth-w2m-dsh-plugin-${version}.tgz`),
  ];
  const result = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
  return result.status ?? 1;
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const command = argv[0] ?? 'check';
  const versionFlag = argv.indexOf('--version');
  const version = versionFlag >= 0 ? argv[versionFlag + 1] : readJson(join(ROOT, 'package.json')).version;
  if (!STABLE.test(version)) {
    process.stderr.write(`release-check: ${version} is not a stable x.y.z version\n`);
    process.exit(2);
  }
  let code;
  if (command === 'check') code = check(version);
  else if (command === 'prepare') code = prepare(version);
  else if (command === 'verify') code = verify(version);
  else {
    process.stderr.write('usage: release-check.mjs check|prepare|verify [--version <x.y.z>]\n');
    code = 2;
  }
  process.exit(code);
}
