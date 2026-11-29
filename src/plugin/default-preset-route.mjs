/**
 * `/api/w2m/default-preset` (v3.8.0): the host half of the fleet-mode preset handoff.
 *
 *   GET  /api/w2m/default-preset
 *        → {ok, deployment_default, selected_default}
 *   POST /api/w2m/default-preset {preset:'ptc'}
 *        → {ok, deployment_default, selected_default}
 *   POST /api/w2m/default-preset {preset:null}
 *        → removes the user override, so the deployment default applies again
 *
 * The value is DSH's own `agent-preset-registry` setting, not a W2M copy. The settings service
 * persists it for sessions created after this call; it never switches or rewrites the current
 * session, which is why the composer's `[联合舰队]` toggle only changes the default for the next
 * conversation and leaves the in-session preset picker untouched. The caller may choose only the
 * two reviewed presets, and `null` is the reversible "use the deployment default" operation.
 */

export const DEFAULT_PRESET_ROUTE_PATH = '/api/w2m/default-preset';
export const AGENT_PRESET_SETTINGS_NS = 'agent-preset-registry';
export const ALLOWED_DEFAULT_PRESETS = Object.freeze(['ptc', 'standard']);

const NO_STORE = { 'cache-control': 'no-store' };
const PRESET_SET = new Set(ALLOWED_DEFAULT_PRESETS);

/**
 * Read the settings service without letting a missing optional service take down the plugin.
 *
 * @param {object} ctx Cordis context.
 * @returns {object|null}
 */
function settingsOf(ctx) {
  try {
    const settings = ctx?.get?.('settings');
    return settings !== null && typeof settings === 'object' ? settings : null;
  } catch {
    return null;
  }
}

/**
 * Project the registry namespace down to the two facts this route exposes. No user or base
 * section is returned: the page needs the effective values, not a second copy of the profile.
 *
 * @param {object|null} settings
 * @returns {{ok: boolean, deployment_default: string|null, selected_default: string|null}|{ok: false, code: string}}
 */
function readPresetState(settings) {
  try {
    const descriptor = settings
      .describe({ redactSecrets: true })
      .find((candidate) => candidate?.ns === AGENT_PRESET_SETTINGS_NS);
    if (descriptor === undefined) {
      return { ok: false, code: 'PRESET_SETTINGS_NAMESPACE_MISSING' };
    }
    const value = descriptor?.value;
    return {
      ok: true,
      deployment_default: typeof value?.default === 'string' ? value.default : null,
      selected_default: typeof value?.selectedDefault === 'string' ? value.selectedDefault : null,
    };
  } catch {
    return { ok: false, code: 'PRESET_SETTINGS_UNAVAILABLE' };
  }
}

/**
 * @param {object} ctx Cordis context.
 * @param {{settings?: object|(() => object|null)}} [deps] injectable seam for tests.
 * @returns {{mounted: boolean, reason: string|null}}
 */
export function registerDefaultPresetRoute(ctx, deps = {}) {
  const status = { mounted: false, reason: 'the host has no Connection service' };
  if (typeof ctx?.inject !== 'function') return status;
  ctx.inject(['connection'], (webCtx) => {
    const registry = webCtx?.connection?.fetch;
    if (registry === undefined || typeof registry.register !== 'function') {
      status.reason = 'the connection service carries no fetch registry';
      return;
    }
    const settingsForRequest = () => {
      if (typeof deps.settings === 'function') return deps.settings();
      if (deps.settings !== undefined) return deps.settings;
      return settingsOf(ctx);
    };

    registry.register({
      path: DEFAULT_PRESET_ROUTE_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const settings = settingsForRequest();
        if (settings === null || typeof settings !== 'object') {
          return Response.json(
            { ok: false, code: 'PRESET_SETTINGS_UNAVAILABLE', error: 'the host settings service is unavailable' },
            { status: 503, headers: NO_STORE },
          );
        }

        if (request.method === 'GET') {
          const state = readPresetState(settings);
          if (state.ok !== true) {
            return Response.json(
              { ok: false, code: state.code, error: 'the agent preset settings namespace is unavailable' },
              { status: 503, headers: NO_STORE },
            );
          }
          return Response.json({ ok: true, ...state }, { headers: NO_STORE });
        }

        let body = null;
        try {
          body = await request.json();
        } catch {
          /* refused below */
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return Response.json(
            { ok: false, code: 'PRESET_BAD_BODY', error: 'send a JSON object with a preset field' },
            { status: 400, headers: NO_STORE },
          );
        }
        if (!Object.hasOwn(body, 'preset')) {
          return Response.json(
            { ok: false, code: 'PRESET_REQUIRED', error: 'preset is required (ptc, standard, or null)' },
            { status: 400, headers: NO_STORE },
          );
        }
        const preset = body.preset;
        if (preset !== null && (typeof preset !== 'string' || !PRESET_SET.has(preset))) {
          return Response.json(
            { ok: false, code: 'PRESET_NOT_ALLOWED', error: `preset must be one of ${ALLOWED_DEFAULT_PRESETS.join(', ')}, or null` },
            { status: 400, headers: NO_STORE },
          );
        }

        try {
          if (preset === null) {
            if (typeof settings.mutate !== 'function') {
              throw new Error('the settings service cannot remove a value');
            }
            await settings.mutate(AGENT_PRESET_SETTINGS_NS, [{ op: 'unset', path: ['selectedDefault'] }]);
          } else {
            if (typeof settings.update !== 'function') {
              throw new Error('the settings service cannot merge a value');
            }
            await settings.update(AGENT_PRESET_SETTINGS_NS, { selectedDefault: preset });
          }
        } catch {
          return Response.json(
            { ok: false, code: 'PRESET_UPDATE_REFUSED', error: 'the host refused to change the default agent preset' },
            { status: 409, headers: NO_STORE },
          );
        }

        const state = readPresetState(settings);
        if (state.ok !== true) {
          return Response.json(
            { ok: false, code: state.code, error: 'the preset write completed but the settings namespace is unreadable' },
            { status: 503, headers: NO_STORE },
          );
        }
        return Response.json({ ok: true, ...state }, { headers: NO_STORE });
      },
    });
    status.mounted = true;
    status.reason = null;
  });
  return status;
}
