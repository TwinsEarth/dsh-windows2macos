/**
 * `/api/w2m/default-preset` — the settings handoff behind the fleet-mode toggle.
 *
 * The route has no W2M copy of the preset: it reads and writes DSH's own
 * `agent-preset-registry` namespace. These tests pin the three operations the UI relies on
 * (read, set PTC, remove the override), the refusal paths, and the fact that an unavailable
 * settings service is a named value rather than a plugin crash.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALLOWED_DEFAULT_PRESETS,
  DEFAULT_PRESET_ROUTE_PATH,
  registerDefaultPresetRoute,
} from '../src/plugin/default-preset-route.mjs';

/**
 * Mount the route behind a stand-in Connection registry and return a request function.
 *
 * @param {{settings?: object|null, namespace?: boolean, refuseWrite?: boolean}} [options]
 */
function harness(options = {}) {
  const state = { selectedDefault: null };
  const calls = [];
  const namespace = options.namespace === false
    ? []
    : [{ ns: 'agent-preset-registry', revision: 7 }];
  const settings = options.settings === undefined
    ? {
        describe: () => namespace.map((entry) => ({
          ...entry,
          value: {
            default: 'standard',
            ...(state.selectedDefault === null ? {} : { selectedDefault: state.selectedDefault }),
          },
        })),
        update: async (ns, patch) => {
          calls.push({ op: 'update', ns, patch });
          if (options.refuseWrite === true) throw new Error('refused by the settings provider');
          if (typeof patch.selectedDefault === 'string') state.selectedDefault = patch.selectedDefault;
          return { ns, value: { default: 'standard', ...(state.selectedDefault === null ? {} : { selectedDefault: state.selectedDefault }) } };
        },
        mutate: async (ns, ops) => {
          calls.push({ op: 'mutate', ns, ops });
          for (const item of ops) {
            if (item.op === 'unset' && item.path.length === 1 && item.path[0] === 'selectedDefault') state.selectedDefault = null;
          }
          return { ns, value: { default: 'standard' } };
        },
      }
    : options.settings;

  let definition = null;
  const ctx = {
    inject: (services, callback) => {
      if (services.includes('connection')) {
        callback({ connection: { fetch: { register: (value) => { definition = value; } } } });
      }
    },
    get: (name) => (name === 'settings' ? settings : undefined),
  };
  const status = registerDefaultPresetRoute(ctx);
  assert.equal(status.mounted, true);
  assert.equal(definition?.path, DEFAULT_PRESET_ROUTE_PATH);
  return {
    status,
    calls,
    state,
    request: async (method, body) => {
      const init = { method, headers: { accept: 'application/json' } };
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      return definition.fetch(new Request(`http://localhost${DEFAULT_PRESET_ROUTE_PATH}`, init));
    },
  };
}

describe('default-preset route', () => {
  it('reads the effective deployment and user values', async () => {
    const route = harness();
    const response = await route.request('GET');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true,
      deployment_default: 'standard',
      selected_default: null,
    });
  });

  it('sets PTC through the settings namespace and reads it back', async () => {
    const route = harness();
    const response = await route.request('POST', { preset: 'ptc' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true,
      deployment_default: 'standard',
      selected_default: 'ptc',
    });
    assert.deepEqual(route.calls, [{ op: 'update', ns: 'agent-preset-registry', patch: { selectedDefault: 'ptc' } }]);
  });

  it('removes the override with an unset, restoring the deployment default', async () => {
    const route = harness();
    await route.request('POST', { preset: 'ptc' });
    const response = await route.request('POST', { preset: null });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true,
      deployment_default: 'standard',
      selected_default: null,
    });
    assert.deepEqual(route.calls[1], {
      op: 'mutate',
      ns: 'agent-preset-registry',
      ops: [{ op: 'unset', path: ['selectedDefault'] }],
    });
  });

  it('refuses an unreviewed preset without writing anything', async () => {
    const route = harness();
    const response = await route.request('POST', { preset: 'auto' });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.code, 'PRESET_NOT_ALLOWED');
    assert.equal(body.error.includes(ALLOWED_DEFAULT_PRESETS.join(', ')), true);
    assert.deepEqual(route.calls, []);
  });

  it('reports a missing settings service as 503 rather than crashing the plugin', async () => {
    let definition = null;
    const ctx = {
      inject: (services, callback) => callback({ connection: { fetch: { register: (value) => { definition = value; } } } }),
      get: () => undefined,
    };
    const status = registerDefaultPresetRoute(ctx);
    assert.equal(status.mounted, true);
    const response = await definition.fetch(new Request(`http://localhost${DEFAULT_PRESET_ROUTE_PATH}`, { method: 'GET' }));
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'PRESET_SETTINGS_UNAVAILABLE');
  });

  it('reports a provider refusal as a named 409 and keeps the previous default', async () => {
    const route = harness({ refuseWrite: true });
    const response = await route.request('POST', { preset: 'ptc' });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'PRESET_UPDATE_REFUSED');
    assert.equal(route.state.selectedDefault, null);
  });
});
