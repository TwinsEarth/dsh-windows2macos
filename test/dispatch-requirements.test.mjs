/** w2m_run capability gate parsing: the plan's "needs macOS/node>=22" must reach the relay. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseRequirementsPayload } from '../src/plugin/tools/dispatch.mjs';

describe('w2m_run requirements_json', () => {
  it('absent means no gate and stays byte-compatible with the old payload', () => {
    assert.deepEqual(parseRequirementsPayload(undefined), { toolchain: {}, platform: [] });
  });

  it('accepts an object or a JSON string and normalizes platform names', () => {
    const object = parseRequirementsPayload({ platform: ['macOS', ' Windows '], toolchain: { node: '>=22' } });
    assert.deepEqual(object, { platform: ['macos', 'windows'], toolchain: { node: '>=22' } });
    const text = parseRequirementsPayload('{"platform":["linux"],"toolchain":{"git":">=2.40"}}');
    assert.deepEqual(text, { platform: ['linux'], toolchain: { git: '>=2.40' } });
  });

  it('refuses malformed JSON, non-string platforms and non-scalar toolchain ranges', () => {
    assert.throws(() => parseRequirementsPayload('{'), (error) => error.code === 'W2M_BAD_REQUIREMENTS');
    assert.throws(
      () => parseRequirementsPayload({ platform: [42] }),
      (error) => error.code === 'W2M_BAD_REQUIREMENTS',
    );
    assert.throws(
      () => parseRequirementsPayload({ toolchain: { node: { range: '>=22' } } }),
      (error) => error.code === 'W2M_BAD_REQUIREMENTS',
    );
  });

  it('caps the gate so a planner cannot turn it into an unbounded payload', () => {
    assert.throws(
      () => parseRequirementsPayload({ platform: Array.from({ length: 9 }, () => 'linux') }),
      (error) => error.code === 'W2M_BAD_REQUIREMENTS',
    );
    const toolchain = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`tool${index}`, '>=1']));
    assert.throws(
      () => parseRequirementsPayload({ toolchain }),
      (error) => error.code === 'W2M_BAD_REQUIREMENTS',
    );
  });
});
