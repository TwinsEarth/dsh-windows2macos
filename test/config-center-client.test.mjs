import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const CLIENT = fileURLToPath(new URL('../lib/client.js', import.meta.url));

describe('config-centre client surface', () => {
  const source = readFileSync(CLIENT, 'utf8');

  it('registers a dedicated settings section before the existing sections', () => {
    const match = /\{ id: 'w2m-config-center', order: 10, label: \(\) => '参数中心', inject: \(\) => \(\{ t \}\) \}, ConfigCenterSection/.exec(source);
    assert.ok(match, 'the settings section must be mounted with id w2m-config-center, order 10 and the 参数中心 label');
    assert.ok(source.indexOf('function ConfigCenterSection()') < source.indexOf("id: 'w2m-config-center'"));
    assert.match(source, /mountSlotEntry\(slots, 'settings\.section', \{ id: 'w2m-gpw', order: 12/);
  });

  it('loads the catalogue from the route and exposes save, reset, toggle and copy', () => {
    const body = source.slice(source.indexOf('function ConfigCenterSection()'), source.indexOf('/** v3.3.10: group the roster'));
    assert.match(body, /fetch\('\/api\/w2m\/config-center'/);
    assert.match(body, /action: 'save'/);
    assert.match(body, /action: 'reset'/);
    assert.match(body, /action: 'toggle'/);
    assert.match(body, /navigator\.clipboard\.writeText/);
    assert.match(body, /window\.confirm/);
  });

  it('never renders a secret value and keeps existing secrets blank until replaced', () => {
    const body = source.slice(source.indexOf('function ConfigCenterSection()'), source.indexOf('/** v3.3.10: group the roster'));
    assert.match(body, /field\.type === 'secret'/);
    assert.match(body, /type: 'password'/);
    assert.match(body, /field\.secret === true\) value = ''/);
    assert.match(body, /留空保持不变/);
    assert.equal(/value: String\(field\.value\)/.test(body), false, 'the generic input must not be used for secret fields');
  });
});
