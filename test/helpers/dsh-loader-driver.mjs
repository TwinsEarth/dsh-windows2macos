/**
 * Boot one DSH profile through the **real Loader** and report what its tree settled to.
 *
 * # Why this is a separate process
 *
 * The Loader, the profile composer and the plugin bundles all live inside the Harness
 * installation (`resources/app.asar/dsh/node_modules`), and an ASAR archive is readable only by the
 * Harness runtime — Electron's patched `fs` — not by a plain `node`. So this driver must be started
 * by that runtime:
 *
 *   "DeepSeek Harness.exe" --expose-internals <this file> <harnessRoot> <dshHome> <profile>
 *
 * (or, from a shell the Harness itself launched, `node <this file> …` with
 * `DSH_DESKTOP_NODE_EXECUTABLE` pointing at the same binary). `test/loader-entry.test.mjs` finds the
 * installation and spawns this file; nothing here is a stand-in for the loader — `runProfile` is the
 * exact function `dsh --profile <name>` runs, over the exact profile directory the installer wrote.
 *
 * # What it reports
 *
 * One line of JSON on stdout, prefixed `W2M-LOADER-REPORT:`, holding
 *
 *   stages   one line per step, so a failure names the stage it happened in instead of arriving as
 *            one opaque error string;
 *   entries  every Loader entry with the fiber state it settled to (2 = active, 3 = failed) and the
 *            error the fiber recorded, so "the entry is active" is a measurement, not an inference
 *            from the absence of a message;
 *   failedFibers  a **registry-wide sweep** of every fiber in the process, not just the entries this
 *            test already knows about. A failure that lands on a *child* fiber — a route refused
 *            inside an injected callback, say — leaves the parent entry `active`, so per-entry state
 *            cannot see it; `loader.await()` cannot either, because cordis settles its import tasks
 *            with `Promise.allSettled`. The sweep is the only thing in this file that would notice;
 *   tools    the names the `tools` service hands the model, read through its own projection;
 *   client   the host-side composition: whether the real `clientModules` host half accepted this
 *            package's `dsh.client` declaration and composed a boot-graph row for it, plus the
 *            bundle path and URL it read;
 *   clientActivation  the *activation* half of the client story, driven through the real client
 *            module system and the real Cordis loader with no browser
 *            (`test/helpers/dsh-client-activation.mjs`): each entry's fiber state in the page's own
 *            runtime, and the slot seats a completed `apply` took;
 *   clientPage  the same question asked of a real browser: the profile's own Web app booted headless
 *            (`test/helpers/dsh-page-boot.mjs`), with `arrived` true only when this package's
 *            stylesheet is in the document. Skipped — loudly, never silently passed — when no
 *            Chromium-based browser is installed.
 *
 * The process disposes the tree and exits on its own: the profile's tree owns sockets and timers, so
 * a report that hung would be a report that never arrived.
 *
 * Usage: <harness runtime> driver.mjs <harnessRoot> <dshHome> <profile> [appArgsJson] [overlayPath]
 *
 * `appArgsJson` is the app flag array the profile's own app parses (the web app accepts
 * `["--port","0","--no-open"]`, which makes a web-shaped composition bindable from a test);
 * `overlayPath` is an extra patch layer applied over the profile's, which is how the test keeps the
 * plugin's own status call off the network and how it can mount a deliberately failing probe.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { activateClientEntries } from './dsh-client-activation.mjs';
import { bootPage, findBrowser } from './dsh-page-boot.mjs';

const REPORT_PREFIX = 'W2M-LOADER-REPORT:';

/**
 * Read one argument, or fail with usage rather than booting the wrong profile.
 *
 * @param {number} index - Position in `process.argv`.
 * @param {string} name - Argument name for the diagnostic.
 * @returns {string}
 */
function requiredArgument(index, name) {
  const value = process.argv[index];
  if (typeof value !== 'string' || value === '') {
    process.stderr.write(`w2m-loader-driver: missing <${name}>\n`);
    process.stderr.write('usage: driver.mjs <harnessRoot> <dshHome> <profile> [appArgsJson] [overlayPath]\n');
    process.exit(2);
  }
  return value;
}

const harnessRoot = requiredArgument(2, 'harnessRoot');
const dshHome = requiredArgument(3, 'dshHome');
const profile = requiredArgument(4, 'profile');
const appArgs = process.argv[5] === undefined || process.argv[5] === '' ? [] : JSON.parse(process.argv[5]);
const overlay = process.argv[6] === undefined || process.argv[6] === '' || process.argv[6] === '-' ? null : process.argv[6];
if (!Array.isArray(appArgs) || appArgs.some((value) => typeof value !== 'string')) {
  process.stderr.write('w2m-loader-driver: <appArgsJson> must be a JSON array of strings\n');
  process.exit(2);
}

/** URL of the modules inside the installation's ASAR archive. */
const packages = pathToFileURL(path.join(harnessRoot, 'resources', 'app.asar', 'dsh', 'node_modules')).href;

process.env.DSH_HOME = dshHome;

const { runProfile } = await import(`${packages}/@deepseek-ai/dsh/lib/profile-boot.js`);
const { loadLayeredEnv } = await import(`${packages}/@deepseek-ai/dsh-app-boot/lib/index.js`);
const clientModules = await import(`${packages}/@deepseek-ai/dsh-client-modules/lib/index.js`);

/** Every log line at warn or above, so a failed service can be quoted instead of guessed at. */
const diagnostics = [];
const record = ({ name, type, args }) => {
  diagnostics.push(`${type}: ${name}: ${args.map((value) => (typeof value === 'string' ? value : JSON.stringify(value))).join(' ')}`);
};

/** Fiber states, by the numbers cordis uses. */
const STATE = { 0: 'pending', 1: 'loading', 2: 'active', 3: 'failed', 4: 'disposed', 5: 'unloading' };

/** Every stage the driver reached, mirrored to stderr as it happens. */
const stages = [];

/**
 * Mark one stage.
 *
 * A stage line goes to stderr immediately, so a run that dies or hangs still says how far it got;
 * the same list travels in the report, so a failing assertion can say which step it belongs to
 * instead of quoting one long error string.
 *
 * @param {string} name - the stage.
 */
function stage(name) {
  stages.push(name);
  process.stderr.write(`w2m-loader-driver: [stage] ${name}\n`);
}

/**
 * Snapshot every entry the Loader keeps, deepest last.
 *
 * A failed fiber keeps its reason in `_error` (cordis also writes it to the logger, which is why the
 * audit warning on stderr carries it); both are reported so the failure text travels with the
 * measurement instead of having to be matched up from a log by hand.
 *
 * @param {object} ctx - The booted root context.
 * @returns {object[]}
 */
function entryReport(ctx) {
  return [...ctx.loader.entries()].map((entry) => {
    const reason = entry.fiber?.error ?? entry.fiber?._error ?? null;
    return {
      id: entry.options.id ?? null,
      module: entry.options.name ?? null,
      disabled: entry.disabled === true,
      state: entry.fiber?.state ?? null,
      phase: STATE[entry.fiber?.state] ?? 'absent',
      error: reason === null ? null : String(reason?.message ?? reason),
    };
  });
}

/**
 * Sweep every fiber in the process for a failure, and name the entry each one belongs to.
 *
 * The per-entry report above answers "did *this* entry die". This one answers "did anything die",
 * which is a different and larger question: cordis keeps child fibers under their parent's runtime,
 * a child failure leaves the parent entry `active`, and the Loader's own `await()` swallows both
 * import failures and child failures (`Promise.allSettled`). A regression that only kills a child —
 * the refused fetch route this package shipped in v0.5.4 is exactly that shape — is invisible to
 * every other field in this report.
 *
 * @param {object} ctx - The booted root context.
 * @returns {object[]} one row per failed fiber.
 */
function failedFiberReport(ctx) {
  const failed = [];
  for (const runtime of ctx.registry.values()) {
    for (const fiber of runtime.fibers ?? []) {
      if (fiber.state !== 3) continue;
      const reason = fiber.error ?? fiber._error ?? null;
      const entry = fiber.entry ?? null;
      failed.push({
        entry: entry?.options?.id ?? null,
        id: entry?.options?.name ?? runtime.name ?? null,
        module: entry?.options?.name ?? null,
        name: fiber.name ?? runtime.name ?? null,
        error: reason === null ? '(no error recorded on the fiber)' : String(reason?.message ?? reason),
        stack: reason instanceof Error && typeof reason.stack === 'string' ? reason.stack.split('\n').slice(0, 4).join('\n') : null,
      });
    }
  }
  return failed;
}

/**
 * The URL a browser should open, with this process's launch token on it.
 *
 * Two host generations answer this differently, and opening the wrong one still loads a page --
 * just not the app: an unauthenticated browser gets the "Connect to this Host" screen, which looks
 * exactly like "the plugin never rendered" and sends the reader hunting a defect that is not there.
 *
 *   - 0.2.x: the `connection` service exposes `authenticatedUrl(baseUrl)`.
 *   - 0.3.0: it does not. The token now rides on the web server's own `webserver/entry-url` event
 *     (`@deepseek-ai/dsh-web-app` emits it with the app root and
 *     `@deepseek-ai/dsh-host-authentication-token` pushes the `dsh web` entry carrying `?token=`).
 *     Asking the same event the host asks is the supported route; reading the token provider's
 *     private field would be a guess about its shape.
 *
 * The source is reported so a future host that answers neither is visible as `raw` in the report.
 *
 * @param {object} ctx - the booted root context.
 * @param {object} webServer - the live `webServer` service (the event's `this`).
 * @param {string} rawUrl - the listener URL without credentials.
 * @returns {{url: string, source: string}} the URL to open and which contract answered.
 */
function pageUrl(ctx, webServer, rawUrl) {
  const connection = ctx.get('connection');
  if (typeof connection?.authenticatedUrl === 'function') {
    return { url: connection.authenticatedUrl(rawUrl), source: 'connection.authenticatedUrl' };
  }
  const entries = [];
  try {
    ctx.emit(webServer, 'webserver/entry-url', rawUrl, entries);
  } catch {
    return { url: rawUrl, source: 'raw (entry-url threw)' };
  }
  const authenticated = entries.find(
    (entry) => typeof entry?.url === 'string' && /[?&]token=/u.test(entry.url),
  );
  if (authenticated !== undefined) return { url: authenticated.url, source: 'webserver/entry-url' };
  return { url: rawUrl, source: 'raw' };
}

/**
 * Ask the `tools` service which tools a model would see.
 *
 * The accessor moved: 0.2.x answers `schemas()` (the model-facing projection), 0.3.0 removed it and
 * answers `getAll()` over the root the scope selects. Both are the *same question* — what the model
 * is offered, not what the plugin registered — so the gate reads whichever this host speaks and
 * keeps measuring one thing. Reading `getAll()` as a fallback rather than preferring it is
 * deliberate: on a 0.2.x host `schemas()` is the projection the model actually receives.
 *
 * @param {object} ctx - The booted root context.
 * @returns {string[]}
 */
function toolReport(ctx) {
  const tools = ctx.get('tools');
  if (tools === undefined) return [];
  const listed = typeof tools.schemas === 'function' ? tools.schemas() : tools.getAll();
  return listed
    .map((schema) => schema?.name)
    .filter((name) => typeof name === 'string')
    .sort();
}

/**
 * Read the boot graph a web composition already composed, or compose one against the settled tree.
 *
 * This is the same service the web profile loads (`@deepseek-ai/dsh-client-modules`, the `modules`
 * row of the web app's bundle patch). A web-shaped profile already has it, and then the graph read is
 * the one the browser would have been served; a base-only profile has no browser to serve, so the
 * service is mounted here instead — still the real scanner, which resolves the package's `dsh.client`
 * declaration, its `./client` export and the bundle bytes through the live Loader, and throws
 * `ClientPackageCompositionError` when any of that is missing.
 *
 * @param {object} ctx - The booted root context.
 * @returns {Promise<object>}
 */
async function clientReport(ctx) {
  const before = diagnostics.length;
  const existing = ctx.get('clientModules');
  if (existing === undefined) {
    const fiber = ctx.plugin(clientModules.ClientModuleRegistry ?? clientModules.default);
    await fiber;
  }
  const registry = ctx.get('clientModules');
  if (registry === undefined) {
    return {
      host: 'mounted-here',
      accepted: false,
      error: diagnostics.slice(before).join('\n') || 'the client-modules service did not activate',
      graphEntries: [],
    };
  }
  const graph = registry.graph();
  return {
    host: existing === undefined ? 'mounted-here' : 'the profile’s own modules row',
    accepted: true,
    error: null,
    bundlePath: registry.clientPath('@twinsearth/w2m-dsh-plugin') ?? null,
    graphEntries: graph.entries.map((row) => ({ id: row.id, url: row.url, immediately: row.immediately === true })),
  };
}

/**
 * Ask the plugin's own `w2m_status` whether the composer control has a route on this host.
 *
 * This is the only host-side answer to "is the browser control attached", and it is the tool that
 * exists to give it: `target_selection.attached` is true exactly when the route pair is registered on
 * the live `connection.fetch` registry. The call is made against the profile's own config, so the
 * caller is responsible for pointing `rabbitUrl` somewhere harmless.
 *
 * @param {object} ctx - The booted root context.
 * @returns {Promise<object|null>}
 */
async function targetSelectionReport(ctx) {
  const tools = ctx.get('tools');
  const definition = tools?.get?.('w2m_status');
  if (definition === undefined) return null;
  try {
    return JSON.parse(await definition.execute({}, {})).target_selection ?? null;
  } catch (error) {
    return { attached: null, detail: `w2m_status threw: ${error?.message ?? String(error)}`, sessions_with_a_target: null };
  }
}

let report;
try {
  stage('boot the profile through runProfile');
  const { ctx } = await runProfile({
    environment: loadLayeredEnv('dsh'),
    profile,
    patchFiles: overlay === null ? [] : [overlay],
    args: appArgs,
  });
  ctx.logger.exporter({ levels: { default: 2 }, export: record });
  stage('profile booted');

  // The composer controls only render inside a Session; a fresh profile has no Workspace, so the
  // real page would stop at the Workspace picker before any `.w2mCap_trigger` exists. Register one
  // throwaway Workspace through the profile's own service before the page boots.
  stage('seed a Workspace for the page');
  const workDir = path.join(dshHome, 'profiles', profile, 'w2m-page-workspace');
  fs.mkdirSync(workDir, { recursive: true });
  const workspaceRegistry = ctx.get('workspaceRegistry');
  if (workspaceRegistry !== undefined && typeof workspaceRegistry.create === 'function') {
    try {
      await workspaceRegistry.create(workDir, 'W2M Page');
      stage('Workspace seeded');
    } catch (error) {
      stage(`Workspace seed skipped: ${error?.message ?? String(error)}`);
    }
  } else {
    stage('Workspace seed skipped: no workspaceRegistry');
  }

  stage('read the loader entries and sweep every fiber');
  const entries = entryReport(ctx);
  const failedFibers = failedFiberReport(ctx);

  stage('read the tools service');
  const tools = toolReport(ctx);

  stage('read the client composition (host half)');
  const client = await clientReport(ctx);

  stage('activate the client entries (real module system + Cordis, no browser)');
  const registry = ctx.get('clientModules');
  const clientActivation = registry === undefined
    ? { mounted: [], entries: [], seats: [], skipped: 'the client-modules host half is not in this composition' }
    : await activateClientEntries({
        packages,
        registry,
        profileDir: path.join(dshHome, 'profiles', profile),
      });

  stage('boot the page in a headless browser (when one is installed)');
  const browser = findBrowser();
  const webServer = ctx.get('webServer');
  const connection = ctx.get('connection');
  let clientPage;
  if (browser.executable === null) {
    clientPage = { skipped: browser.reason };
  } else if (webServer === undefined) {
    clientPage = { skipped: 'this composition serves no Web app, so there is no page to open' };
  } else {
    const rawUrl = `http://127.0.0.1:${String(webServer.port ?? 0)}`;
    const { url, source: urlSource } = pageUrl(ctx, webServer, rawUrl);
    clientPage = await bootPage({ url, executable: browser.executable });
    clientPage.urlSource = urlSource;
    // v3.6.0: the queue journal's persistence is a file, so read the file the page's own host wrote.
    // This is the assertion a route mock cannot make: the draft really landed under
    // `$DSH_HOME/xclient/queue-journal`, the location the subplugin documents.
    const journalFile = path.join(dshHome, 'xclient', 'queue-journal', 'composer-journal.json');
    const journal = { path: journalFile, exists: fs.existsSync(journalFile), entries: null, probeDraft: null, error: null };
    if (journal.exists) {
      try {
        const raw = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
        const rows = Object.values(raw).filter((row) => row !== null && typeof row === 'object');
        journal.entries = rows.length;
        journal.probeDraft = rows.find((row) => String(row?.draft ?? '').includes('probe-journal-draft'))?.draft ?? null;
      } catch (error) {
        journal.error = String(error?.message ?? error);
      }
    }
    clientPage.journal = journal;
  }

  stage('read the composer control’s route from w2m_status');
  const targetSelection = await targetSelectionReport(ctx);
  const routeProbe = (() => {
    if (connection === undefined) return { present: false, routes: [] };
    const routes = connection.fetchRoutes instanceof Map ? [...connection.fetchRoutes.keys()] : [];
    return {
      present: true,
      routes,
      target: routes.includes('/api/w2m/target'),
      capability: routes.includes('/api/w2m/capability'),
      defaultPreset: routes.includes('/api/w2m/default-preset'),
    };
  })();

  stage('exercise the fleet default-preset route against the real settings service');
  const defaultPreset = await (async () => {
    const route = connection?.fetchRoutes instanceof Map
      ? connection.fetchRoutes.get('/api/w2m/default-preset')
      : undefined;
    if (route === undefined || typeof route.fetch !== 'function') {
      return { ok: false, code: 'ROUTE_MISSING' };
    }
    const call = async (method, body) => {
      const init = { method, headers: { accept: 'application/json' } };
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const response = await route.fetch(new Request('http://127.0.0.1/api/w2m/default-preset', init));
      return { status: response.status, body: await response.json() };
    };
    const before = await call('GET');
    if (before.body?.ok !== true) return { ok: false, code: 'GET_FAILED', before };
    const set = await call('POST', { preset: 'ptc' });
    const after = await call('GET');
    const restored = await call('POST', { preset: null });
    return {
      ok: set.body?.ok === true && after.body?.selected_default === 'ptc' && restored.body?.ok === true,
      before,
      set,
      after,
      restored,
    };
  })();

  report = {
    ok: true,
    profile,
    dshHome,
    stages,
    entries,
    failedFibers,
    tools,
    client,
    clientActivation,
    clientPage,
    targetSelection,
    routeProbe,
    defaultPreset,
    diagnostics,
  };

  stage('dispose the profile tree');
  await ctx.fiber.dispose();
} catch (error) {
  report = {
    ok: false,
    profile,
    dshHome,
    stages,
    error: `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`,
    stack: String(error?.stack ?? '').split('\n').slice(0, 8).join('\n'),
    diagnostics,
  };
}

process.stdout.write(`${REPORT_PREFIX}${JSON.stringify(report)}\n`);
process.exit(report.ok ? 0 : 1);
