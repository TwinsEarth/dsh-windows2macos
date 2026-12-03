/**
 * Server half of @twinsearth/restore-dsh-plugin.
 *
 * The plugin deliberately requires no Cordis service to mount: the panel routes are registered when
 * the host exposes a Connection service, and a headless host still loads with a clear status. The
 * only product surfaces are:
 *
 *   GET  /api/w2m/restore-point/health
 *   GET  /api/w2m/restore-point/status
 *   GET  /api/w2m/restore-point/estimate
 *   POST /api/w2m/restore-point/create
 *   POST /api/w2m/restore-point/plan
 *   POST /api/w2m/restore-point/restore
 *   POST /api/w2m/restore-point/import
 *   POST /api/w2m/restore-point/pick-root
 *   POST /api/w2m/restore-point/pick-file
 *   POST /api/w2m/restore-point/settings
 *   POST /api/w2m/restore-point/auto/run
 */

import {
  createAuto,
  createManual,
  getEstimate,
  getStatus,
  importPoint,
  normalizeConfig,
  pickImportFile,
  pickRoot,
  planRestore,
  restorePoint,
  saveSettings,
  startAutoScheduler,
} from './restore-point/service.mjs';

export const name = 'restore-dsh-plugin';
export const inject = [];

export const ROUTE_PREFIX = '/api/w2m/restore-point';
export const ROUTE_PATHS = Object.freeze({
  health: `${ROUTE_PREFIX}/health`,
  status: `${ROUTE_PREFIX}/status`,
  estimate: `${ROUTE_PREFIX}/estimate`,
  create: `${ROUTE_PREFIX}/create`,
  plan: `${ROUTE_PREFIX}/plan`,
  restore: `${ROUTE_PREFIX}/restore`,
  import: `${ROUTE_PREFIX}/import`,
  pickRoot: `${ROUTE_PREFIX}/pick-root`,
  pickFile: `${ROUTE_PREFIX}/pick-file`,
  settings: `${ROUTE_PREFIX}/settings`,
  autoRun: `${ROUTE_PREFIX}/auto/run`,
});

export const RESTORE_CONFIRM_TOKEN = 'restore';
const NO_STORE = Object.freeze({ 'cache-control': 'no-store' });

function json(payload, init = {}) {
  return Response.json(payload, { headers: NO_STORE, ...init });
}

function fail(reason_code, detail, status = 400) {
  return json({ ok: false, reason_code, detail }, { status });
}

async function readBody(request) {
  try {
    const body = await request.json();
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {};
  } catch {
    return {};
  }
}

function configWithOverrides(config, body) {
  const next = { ...config };
  for (const key of ['root', 'sessionScope', 'includeConfig', 'includePlugins', 'includeSessions', 'includePluginPackages', 'profile', 'keepManual', 'keepAuto', 'autoEnabled', 'autoTime']) {
    if (body[key] !== undefined) next[key] = body[key];
  }
  return next;
}

function describeConfig(raw) {
  const config = normalizeConfig(raw);
  return {
    root: config.root,
    auto_enabled: config.autoEnabled,
    auto_time: config.autoTime,
    keep_manual: config.keepManual,
    keep_auto: config.keepAuto,
    session_scope: config.sessionScope,
    include_config: config.includeConfig,
    include_plugins: config.includePlugins,
    include_sessions: config.includeSessions,
    include_plugin_packages: config.includePluginPackages,
    profile: config.profile,
    advanced_enabled: config.advanced.enabled,
  };
}

/**
 * Mount the route surface. Exported for the unit tests and for a host that wants to mount it with a
 * fake connection registry.
 */
export function registerRoutes(ctx, rawConfig, deps = {}) {
  const status = { mounted: false, reason: 'the host has no Connection service', paths: Object.values(ROUTE_PATHS) };
  if (typeof ctx?.inject !== 'function') return status;
  ctx.inject(['connection'], (webCtx) => {
    const registry = webCtx?.connection?.fetch;
    if (registry === undefined || typeof registry.register !== 'function') {
      status.reason = 'the connection service carries no fetch registry';
      return;
    }
    let busy = false;
    const guarded = async (label, work) => {
      if (busy) return fail('RESTORE_BUSY', 'another restore-point operation is already running', 409);
      busy = true;
      try {
        return await work();
      } catch (error) {
        ctx.logger?.warn?.(`${name}: ${label} failed: ${error instanceof Error ? error.message : String(error)}`);
        return fail('RESTORE_INTERNAL', error instanceof Error ? error.message : String(error), 500);
      } finally {
        busy = false;
      }
    };
    const register = (method, url, handler) => {
      registry.register({
        path: url,
        methods: [method],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method !== method) return fail('METHOD_NOT_ALLOWED', `${request.method} is not a method this route answers`, 405);
          return handler(request);
        },
      });
    };

    register('GET', ROUTE_PATHS.health, async () => json({ ok: true, plugin: name, mounted: true }));
    register('GET', ROUTE_PATHS.status, async () => json(getStatus(rawConfig, deps)));
    register('GET', ROUTE_PATHS.estimate, async () => json(getEstimate(rawConfig, deps)));
    register('POST', ROUTE_PATHS.create, async (request) => guarded('create', async () => {
      const body = await readBody(request);
      const config = configWithOverrides(rawConfig, body);
      return json(await createManual(config, deps));
    }));
    register('POST', ROUTE_PATHS.plan, async (request) => {
      const body = await readBody(request);
      if (typeof body.file !== 'string' || body.file === '') return fail('RESTORE_FILE_REQUIRED', 'body.file is required');
      return json(planRestore(configWithOverrides(rawConfig, body), body.file, deps));
    });
    register('POST', ROUTE_PATHS.restore, async (request) => {
      const body = await readBody(request);
      if (typeof body.file !== 'string' || body.file === '') return fail('RESTORE_FILE_REQUIRED', 'body.file is required');
      if (body.confirm !== RESTORE_CONFIRM_TOKEN) {
        return fail('RESTORE_CONFIRM_REQUIRED', `pass confirm:"${RESTORE_CONFIRM_TOKEN}" to apply a restore`, 400);
      }
      return guarded('restore', async () => json(await restorePoint(configWithOverrides(rawConfig, body), body, deps)));
    });
    register('POST', ROUTE_PATHS.import, async (request) => {
      const body = await readBody(request);
      if (typeof body.file !== 'string' || body.file === '') return fail('RESTORE_FILE_REQUIRED', 'body.file is required');
      return guarded('import', async () => json(importPoint(configWithOverrides(rawConfig, body), body, deps)));
    });
    register('POST', ROUTE_PATHS.pickRoot, async () => json(await pickRoot(rawConfig, deps)));
    register('POST', ROUTE_PATHS.pickFile, async () => json(await pickImportFile(rawConfig)));
    register('POST', ROUTE_PATHS.settings, async (request) => {
      const body = await readBody(request);
      const saved = saveSettings(rawConfig, body, deps);
      if (!saved.ok) return json(saved, { status: 400 });
      return json({ ...saved, status: getStatus(rawConfig, deps) });
    });
    register('POST', ROUTE_PATHS.autoRun, async () => guarded('auto', async () => json(await createAuto(rawConfig, deps))));
    status.mounted = true;
    status.reason = null;
  });
  return status;
}

/**
 * Cordis entry point. The returned disposer carries the mount report for tests.
 *
 * @param {object} ctx
 * @param {object} [config]
 * @param {{dshHome?: string, runner?: Function, loadDefineTool?: Function}} [deps]
 */
export function apply(ctx, config = {}, deps = {}) {
  const normalized = normalizeConfig(config);
  ctx.logger?.info?.(`${name}: configured root=${normalized.root || '(unset)'} auto=${normalized.autoEnabled ? normalized.autoTime : 'off'}`);
  let disposed = false;
  const routes = registerRoutes(ctx, config, deps);
  const stopScheduler = startAutoScheduler({
    getConfig: () => config,
    dshHome: deps.dshHome,
    onRun: async (liveConfig) => {
      await createAuto(liveConfig, deps);
    },
    onError: (error) => {
      ctx.logger?.warn?.(`${name}: automatic restore point failed: ${error instanceof Error ? error.message : String(error)}`);
    },
  });
  ctx.effect?.(() => () => {
    disposed = true;
    stopScheduler();
  });
  const dispose = () => {
    disposed = true;
    stopScheduler();
  };
  for (const [key, value] of Object.entries({
    ok: true,
    mounted: true,
    plugin: name,
    registered: [],
    routes: Object.values(ROUTE_PATHS),
    routes_mounted: routes.mounted,
    config: describeConfig(config),
    disposed: () => disposed,
  })) {
    dispose[key] = value;
  }
  dispose.displayName = name;
  return dispose;
}

export default apply;
