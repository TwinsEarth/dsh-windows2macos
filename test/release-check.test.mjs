import test from 'node:test';
import assert from 'node:assert/strict';
import {
  changelogProblems,
  manifestVersionEntries,
  tarballListingProblems,
  versionAgreementProblems,
  worktreeProblems,
} from '../scripts/release-check.mjs';

test('version agreement names every copy that disagrees', () => {
  const entries = [
    { file: 'package.json', label: '', value: '3.8.7' },
    { file: '.claude-plugin/marketplace.json', label: ' metadata.version', value: '3.8.6' },
    { file: '.claude-plugin/marketplace.json', label: ' plugins[0].version', value: '3.8.7' },
  ];
  const problems = versionAgreementProblems(entries, '3.8.7');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /marketplace\.json metadata\.version/);
});

test('the manifest reader sees all three marketplace versions and the codex pin', () => {
  const entries = manifestVersionEntries();
  const marketplace = entries.filter((entry) => entry.file === '.claude-plugin/marketplace.json');
  assert.equal(marketplace.length, 3);
  const codex = entries.filter((entry) => entry.file === 'codex/mcp-servers.toml');
  assert.equal(codex.length, 1);
});

test('a CHANGELOG whose newest entry is older than the release is refused', () => {
  const text = '# Changes\n\n## [3.8.7] — 2026-12-01\n\nbody\n\n## [3.8.6] — 2026-11-30\n\nbody\n';
  assert.deepEqual(changelogProblems(text, '3.8.7'), []);
  assert.match(changelogProblems(text, '3.8.8')[0], /newest CHANGELOG entry is 3.8.7/);
});

test('a CHANGELOG heading without a body is not an entry', () => {
  const text = '# Changes\n\n## [3.8.7] — 2026-12-01\n\n## [3.8.6] — 2026-11-30\n\nbody\n';
  assert.match(changelogProblems(text, '3.8.7')[0], /entry for 3\.8\.7 is empty/);
});

test('only tracked edits block a release; scratch files do not', () => {
  const porcelain = ' M src/relay/state.mjs\n?? .tmp-release.log\n?? docs/acceptance/3.8.8/NEW.json\n';
  const problems = worktreeProblems(porcelain);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /src\/relay\/state\.mjs/);
});

test('a tarball packed before the acceptance record is refused by name', () => {
  const listing = ['package/package.json', 'package/CHANGELOG.md', 'package/docs/acceptance/3.8.6/OLD.json'];
  const problems = tarballListingProblems(listing, ['docs/acceptance/3.8.7/NEW.json']);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /package\/docs\/acceptance\/3\.8\.7\/NEW\.json/);
  assert.match(problems[0], /repack after committing/);
});

test('a tarball carrying the record and the manifest passes', () => {
  const listing = ['package/package.json', 'package/CHANGELOG.md', 'package/docs/acceptance/3.8.7/NEW.json'];
  assert.deepEqual(tarballListingProblems(listing, ['docs/acceptance/3.8.7/NEW.json']), []);
});
