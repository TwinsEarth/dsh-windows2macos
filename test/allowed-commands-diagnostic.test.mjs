import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { matchAllowedCommand, MATCH_REFUSAL } from '../src/agent/allowed-commands.mjs';

describe('built-in fleet diagnostic', () => {
  it('admits exactly node --version even when the machine allow-list omitted it', () => {
    const result = matchAllowedCommand(['node', '--version'], []);
    assert.equal(result.allowed, true);
    assert.equal(result.builtin_diagnostic, true);
    assert.deepEqual(result.prefix, ['node', '--version']);
  });

  it('accepts node.exe on Windows and still refuses a relative executable', () => {
    assert.equal(matchAllowedCommand(['node.exe', '--version'], []).allowed, true);
    const relative = matchAllowedCommand(['./node', '--version'], []);
    assert.equal(relative.allowed, false);
    assert.equal(relative.reason_code, MATCH_REFUSAL.EXECUTABLE_RELATIVE_PATH);
  });

  it('does not widen the exemption to node -v or extra trailing arguments', () => {
    for (const argv of [['node', '-v'], ['node', '--version', '--experimental-strip-types'], ['git', '--version']]) {
      const result = matchAllowedCommand(argv, []);
      assert.equal(result.allowed, false, argv.join(' '));
      assert.equal(result.reason_code, MATCH_REFUSAL.NOT_ALLOWED);
    }
  });

  it('keeps normal allow-list behaviour for every other argv', () => {
    assert.equal(matchAllowedCommand(['node', '--test'], [['node', '--test']]).allowed, true);
    assert.equal(matchAllowedCommand(['node', '--test'], []).allowed, false);
  });
});
