import { readFileSync } from 'node:fs';
/**
 * Tests for the **shipped browser half** (`lib/client.js`).
 *
 * # Why this file exists
 *
 * The client bundle is hand-written source, not build output, and it is loaded by the DSH web shell
 * through `window.__ModuleLoader__.load({ id, factory })`. That makes it the one artifact in this
 * package whose failure mode is invisible to every other test here: a typo in the registration id,
 * a `require` of a module the platform seed table does not hold, or a factory that throws on
 * materialization would compile, lint, pass `node --test`, and only ever show up as a composer with
 * no control in it.
 *
 * So the bundle is loaded here for real, against a stand-in module loader, and four things are
 * asserted:
 *
 *   1. **The entry shape is what the module system expects** — one `load()` call, the id equal to
 *      the package name (the boot graph addresses the row by package), and a factory that returns an
 *      object carrying `apply`.
 *   2. **The service contract holds** — every Cordis service the mounted body reads is declared in
 *      the exported `inject`, measured by mounting it behind a context that enforces Cordis's own
 *      rule (an undeclared service read throws). See "the activation contract" below: that rule is
 *      what took the whole app down in v0.5.5, and the fake `ctx` that used to live here was
 *      *more forgiving than the runtime* precisely where the runtime was fatal.
 *   3. **The registration is the seat the task requires** — announced through `slots.inject` on
 *      `conversation.input.left` and registered there with a unique id and a positive order, so it
 *      lands to the *right* of the shipped permission control rather than competing with it.
 *   4. **The stylesheet is installed once and owned** — a second `apply` in the same document must
 *      not add a second `<style>`, and the disposer handed to `ctx.effect` must remove the one tag
 *      it added. A control that leaks a stylesheet per page load is a page that slowly rots.
 *
 * React is stubbed and nothing is rendered: the pixels are the GUI observation's business. What this
 * file covers is everything that would stop the control from ever rendering — the entry shape, the
 * service contract, the seat, the injection contract, and the stylesheet's lifecycle. It is a
 * **bundle-loading test, not a renderer**: no attempt is made to emulate a React tree or a browser.
 *
 * `W2M_CLIENT_BUNDLE=<path>` points every load at another copy of the bundle — the same file with a
 * candidate fix, or a preserved release artifact. That is how the assertions below were proved in
 * both directions (they fail on the v0.5.5 tarball's bundle and pass here).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { TARGET_ROUTE_PATH } from '../src/plugin/fleet-target.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/**
 * The bundle under test: the tree's own, or the copy `W2M_CLIENT_BUNDLE` names.
 *
 * The override exists so the two-direction proof is reproducible without editing the tree: point it
 * at the bundle extracted from a preserved tarball and the activation assertions below must fail.
 */
const BUNDLE_PATH = process.env.W2M_CLIENT_BUNDLE === undefined || process.env.W2M_CLIENT_BUNDLE === ''
  ? path.join(HERE, '..', 'lib', 'client.js')
  : path.resolve(process.env.W2M_CLIENT_BUNDLE);

/** The slot the control occupies, and the seat the task forbids it from touching. */
const SEAT = 'conversation.input.left';
const FORBIDDEN_SEAT = 'conversation.input.permission';

/** The Cordis members every context has without declaring them (accessors and methods). */
const CORE_MEMBERS = {
  effect: (callback) => {
    const disposer = callback();
    return typeof disposer === 'function' ? disposer : () => {};
  },
  inject: () => ({ then: () => {} }),
  plugin: () => ({ then: () => {} }),
  on: () => () => {},
  get: () => undefined,
  logger: { error: () => {}, info: () => {}, warn: () => {} },
};

/**
 * Load `lib/client.js` the way the module system does.
 *
 * The bundle is a **script**, not a module: it registers itself on `window.__ModuleLoader__` and
 * expects `window`, `document`, `require`, `console` and `module` to exist. `node:vm` is how a test
 * can run it with exactly those bindings and no network, instead of the `Function` constructor
 * ESLint (rightly) refuses.
 *
 * @param {{document?: object|null, requireImpl?: (specifier: string) => unknown}} [options]
 * @returns {{loads: object[], exports: object, module: object, window: object, document: object|null, consoleErrors: string[]}}
 */
function loadBundle(options = {}) {
  const source = fs.readFileSync(BUNDLE_PATH, 'utf8');
  const loads = [];
  const window = {
    __ModuleLoader__: {
      load: (registration) => loads.push(registration),
    },
  };
  const hostDocument = options.document === undefined ? makeFakeDocument() : options.document;
  const requireImpl = options.requireImpl ?? ((specifier) => {
    if (specifier === 'react') return makeFakeReact();
    throw new Error(`the bundle required "${specifier}", which the platform seed table does not hold`);
  });
  const module = { exports: {} };
  const consoleErrors = [];
  // The bundle's own diagnostics go to the console at error level; recording them here is how the
  // "a failure says what happened" assertion below can read them.
  const hostConsole = {
    error: (...args) => consoleErrors.push(args.map((value) => (value instanceof Error ? value.message : String(value))).join(' ')),
    warn: () => {},
    log: () => {},
  };
  const context = vm.createContext({
    window,
    document: hostDocument,
    require: requireImpl,
    module,
    exports: module.exports,
    console: hostConsole,
    ...options.globals,
  });
  // The filename is only for stack traces; `timeout` bounds a bundle that loops forever.
  vm.runInContext(source, context, { filename: BUNDLE_PATH, timeout: 5_000 });
  assert.equal(loads.length, 1, 'a client bundle must register exactly one factory');
  const exports = loads[0].factory(requireImpl);
  return { loads, exports, module, window, document: hostDocument, consoleErrors };
}

/**
 * A context that enforces Cordis's service rule, instead of ignoring it.
 *
 * This is the whole lesson of the v0.5.5 outage in one function. A plain object returns `undefined`
 * for a service the plugin never declared, so **every** fake-`ctx` test in this repository was blind
 * to the defect by construction: the bundle shipped with `inject = []` while reading `ctx.locale`,
 * the real context threw `cannot get property "locale" without inject` inside `apply`, the entry
 * ended `failed`, and the web shell refuses to boot when any entry is not active. The app did not
 * start, twice.
 *
 * So this stand-in is deliberately *stricter* than the runtime in that one place: a read of an
 * undeclared service throws the runtime's own message. It hands over every declared service, and it
 * models `ctx.get(name)` as Cordis does — the inject-free lookup that returns `undefined` rather
 * than throwing, which is what makes an optional carrier (the locale service) safe to read.
 *
 * @param {{inject?: string[], services?: object, extra?: object}} [options]
 * @returns {object} the proxy context.
 */
function makeStrictContext(options = {}) {
  const declared = new Set(options.inject ?? []);
  const services = options.services ?? {};
  const target = {
    ...CORE_MEMBERS,
    // Cordis's inject-free lookup: no declaration, no throw, `undefined` when absent.
    get: (name) => services[name],
    ...options.extra,
  };
  return new Proxy(target, {
    get: (receiver, property) => {
      if (typeof property === 'symbol' || Reflect.has(receiver, property)) return Reflect.get(receiver, property);
      if (declared.has(property)) {
        if (!(property in services)) {
          throw new Error(`cannot get required service "${property}" in inactive context`);
        }
        return services[property];
      }
      throw new Error(`cannot get property "${property}" without inject`);
    },
  });
}

/** A slot registry stand-in with the two methods the bundle uses. */
function makeRegistry() {
  const announced = [];
  const registered = [];
  return {
    announced,
    registered,
    inject(key, callback) {
      announced.push(key);
      const entry = callback();
      registered.push(entry);
      // The real `slots.inject` returns the disposer that removes the declaration (and with it the
      // registration), which is what the v3.5.6 surface diff relies on to unregister a row.
      return () => {
        const at = registered.indexOf(entry);
        if (at >= 0) registered.splice(at, 1);
      };
    },
    register(options, component) {
      return { options, component };
    },
  };
}

/**
 * Let the surface probes (v3.5.6/B1) settle.
 *
 * Registration follows a probe by design -- that is the whole feature -- so a test that wants to see an
 * entry has to let the probe's microtasks and the fallback decision run first. Three macrotasks is more
 * than the four concurrent probes need, and it keeps the helper independent of timer implementation.
 */
async function settleW2mSurfaces() {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => { setTimeout(resolve, 0); });
}

/** A locale-service stand-in: `register` hands back the unregister disposer, `bind` a translator. */
function makeLocale(dicts = new Map()) {
  return {
    registered: dicts,
    register(namespace, dictionary) {
      dicts.set(namespace, dictionary);
      return () => dicts.delete(namespace);
    },
    bind(namespace) {
      return (key) => Object.values(dicts.get(namespace) ?? {})[0]?.[key] ?? key;
    },
  };
}

/** A React stand-in carrying only what the bundle actually calls. */
function makeFakeReact() {
  const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });
  return {
    createElement,
    Fragment: Symbol('Fragment'),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (initial) => ({ current: initial ?? null }),
  };
}

/** A `document` stand-in that records what the bundle appends and removes. */
function makeFakeDocument() {
  const bySelector = new Map();
  const appended = [];
  const removed = [];
  // A keyed listener registry, so a test can drive document-level effects (the unlock dialog's Escape
  // handler) the way the browser would: dispatch the event and let every registered listener see it.
  const listeners = new Map();
  const document = {
    head: {
      appendChild: (tag) => {
        appended.push(tag);
        bySelector.set(`style[data-plugin-css="${tag.dataset.pluginCss}"]`, tag);
        return tag;
      },
    },
    querySelector: (selector) => bySelector.get(selector) ?? null,
    createElement: (tagName) => ({
      tagName: tagName.toUpperCase(),
      dataset: {},
      textContent: '',
      value: '',
      style: {},
      select: () => {},
      remove: () => {
        removed.push(tagName);
        bySelector.delete(`style[data-plugin-css="${bySelector.size === 0 ? '' : ''}"]`);
      },
    }),
    addEventListener: (type, callback) => {
      const key = String(type);
      const set = listeners.get(key) ?? new Set();
      set.add(callback);
      listeners.set(key, set);
    },
    removeEventListener: (type, callback) => {
      const set = listeners.get(String(type));
      if (set !== undefined) set.delete(callback);
    },
    dispatchEvent: (event) => {
      const set = listeners.get(String(event?.type ?? ''));
      if (set !== undefined) {
        for (const callback of [...set]) callback(event);
      }
      return true;
    },
    listeners,
    appended,
    removed,
  };
  return document;
}

// ---------------------------------------------------------------------------------------------
// The entry shape
// ---------------------------------------------------------------------------------------------

describe('client bundle: the module-system entry', () => {
  it('registers one factory whose id is the package name', () => {
    const { loads } = loadBundle();
    const registration = loads[0];
    assert.equal(registration.id, '@twinsearth/w2m-dsh-plugin');
    assert.equal(typeof registration.factory, 'function', 'the module system calls factory(require)');
  });

  it('requires only React, which the platform seed table holds', () => {
    const required = [];
    loadBundle({
      requireImpl: (specifier) => {
        required.push(specifier);
        if (specifier === 'react') return makeFakeReact();
        throw new Error(`unexpected require: ${specifier}`);
      },
    });
    assert.deepEqual(required, ['react'], 'no third-party or host package may be required');
  });

  it('exports apply and an inject list, and no service beyond that', () => {
    const { exports } = loadBundle();
    assert.equal(typeof exports.apply, 'function');
    // Array.isArray rather than deepEqual: the bundle ran in its own vm realm, where `[]` has that
    // realm's Array prototype and a cross-realm deepEqual would be asserting the wrong thing.
    assert.ok(Array.isArray(exports.inject), 'the plugin declares an inject list');
  });

  it('does nothing at all at module scope except register the factory', () => {
    // A factory that renders, fetches or touches the DOM before it is materialized would run in
    // every page that merely *lists* the plugin.
    const fakeDocument = makeFakeDocument();
    const { loads } = loadBundle({ document: fakeDocument });
    assert.equal(loads.length, 1);
    assert.deepEqual(fakeDocument.appended, [], 'style injection belongs to apply(), not the factory');
  });
});

// ---------------------------------------------------------------------------------------------
// Composer popup containment (DSH 0.2.2-rc.1)
// ---------------------------------------------------------------------------------------------

describe('client bundle: composer popup containment', () => {
  it('portals popup menus to document.body when react-dom is available', () => {
    const document = makeFakeDocument();
    document.body = {};
    const menu = { type: 'menu' };
    const bundle = loadBundle({
      document,
      requireImpl: (specifier) => {
        if (specifier === 'react') return makeFakeReact();
        if (specifier === 'react-dom') {
          return { createPortal: (child, container) => ({ child, container }) };
        }
        throw new Error(`unexpected require(${specifier})`);
      },
    });
    const portaled = bundle.exports.portalNode(menu);
    assert.equal(portaled.child, menu);
    assert.equal(portaled.container, document.body);
  });

  it('keeps the inline menu when no document or react-dom is present', () => {
    const bundle = loadBundle();
    const menu = { type: 'menu' };
    assert.equal(bundle.exports.portalNode(menu), menu);
  });
});

// ---------------------------------------------------------------------------------------------
// The activation contract
// ---------------------------------------------------------------------------------------------
//
// This block is the one that would have caught v0.5.5 before it shipped, and the one that has to
// keep failing on the artifact it did ship. Cordis resolves `ctx.<name>` against the fiber's inject
// list: an undeclared service read *throws*, the entry ends `failed`, and the web shell treats a
// single failed entry as fatal (`web boot: 1 entry did not activate`) — the app does not start.
// Measured in a real browser against the shipped 0.5.5 bundle:
//
//   w2m-client-probe: apply threw for @twinsearth/w2m-dsh-plugin: cannot get property "locale" without inject
//   Error: web boot: 1 entry did not activate
//   @twinsearth/w2m-dsh-plugin: failed

describe('client bundle: the activation contract', () => {
  it('declares the seat service it reads, and only the services it may require', () => {
    const { exports } = loadBundle();
    const declared = [...exports.inject];
    assert.ok(declared.includes('slots'), 'the control registers into the slot registry, so it must declare it');
    // `locale` is an *optional* carrier: every declared name is a required dependency, and an entry
    // waiting on a service the composition does not provide never activates either — the audit
    // reports it as `pending`, which is just as fatal as `failed`. It is read with `ctx.get`.
    assert.equal(declared.includes('locale'), false, 'an optional carrier must not become a required dependency');
  });

  it('mounts behind a context that enforces the inject rule, with the services it declares', () => {
    const { exports } = loadBundle();
    const registry = makeRegistry();
    const locale = makeLocale();
    const ctx = makeStrictContext({
      inject: [...exports.inject],
      services: { slots: registry, locale },
    });
    assert.doesNotThrow(
      () => exports.apply(ctx),
      'an undeclared service read throws in Cordis and takes the whole app down; the bundle must read only what it declares',
    );
    // v3.5.6/B1 + v3.5.7: the GPW, desktop and queue-journal entries come from the surface book
    // (probe-driven), in one block right after the target control; the settings and composer entries follow.
    assert.deepEqual(registry.announced, ['conversation.input.left', 'conversation.input.left', 'main', 'sidebar.panellist', 'main', 'conversation.input.left', 'shell.overlay', 'settings.section', 'settings.section', 'settings.section', 'plugins.bundle.config', 'conversation.input.left', 'conversation.input.left', 'conversation.session.header.actions', 'conversation.view', 'shell.bottom', 'conversation.input.left', 'settings.section', 'conversation.input.left'], 'the entry still has to take its seat');
    assert.equal(registry.registered.length, 19);
    assert.equal(locale.registered.has('w2m.target'), true, 'the dictionaries go to the locale service when there is one');
  });

  it('does not fight an occupied single shell.bottom seat, and falls back to shell.overlay', () => {
    const { exports } = loadBundle();
    const registry = makeRegistry();
    registry.entries = (seat) => (seat === 'shell.bottom' ? [{ options: { id: 'experimental-inspector' } }] : []);
    const ctx = makeStrictContext({ inject: [...exports.inject], services: { slots: registry } });
    exports.apply(ctx);
    assert.equal(
      registry.announced.includes('shell.bottom'),
      false,
      'the host single slot belongs to its first occupant; a second registration must not be attempted',
    );
    const overlay = registry.registered.find(
      (entry) => entry.options.name === 'shell.overlay' && entry.options.id === 'w2m-fleet-status',
    );
    assert.ok(overlay, 'the status bar must still be mounted in the host list slot');
  });

  it('skips a duplicate mount of the same bundle on one slot service', () => {
    const { exports } = loadBundle();
    const registry = makeRegistry();
    const ctx = makeStrictContext({ inject: [...exports.inject], services: { slots: registry } });
    exports.apply(ctx);
    const firstCount = registry.registered.length;
    assert.doesNotThrow(() => exports.apply(ctx));
    assert.equal(registry.registered.length, firstCount, 'a second bundle copy must not double every seat');
  });

  it('mounts without a locale service at all, and says which strings it falls back to', () => {
    const { exports } = loadBundle();
    const registry = makeRegistry();
    const ctx = makeStrictContext({ inject: [...exports.inject], services: { slots: registry } });
    assert.doesNotThrow(() => exports.apply(ctx), 'a composition without a locale service must still get the control');
    const injected = registry.registered[0].options.inject('sess-1');
    assert.equal(injected.t('all'), '全部机器', 'the built-in dictionary is the fallback');
    // With no locale service, the registration waits on a child fiber rather than blocking the entry.
    assert.equal(typeof ctx.inject, 'function');
  });

  it('reads the optional locale service without the inject requirement', () => {
    const { exports } = loadBundle();
    const registry = makeRegistry();
    const lookups = [];
    const locale = makeLocale();
    const ctx = makeStrictContext({
      inject: [...exports.inject],
      services: { slots: registry, locale },
      extra: {
        get: (name) => {
          lookups.push(name);
          return name === 'locale' ? locale : undefined;
        },
      },
    });
    exports.apply(ctx);
    assert.ok(lookups.includes('locale'), 'the optional carrier is read with ctx.get(name), never as ctx.locale');
  });

  it('is a no-op, not a throw, when the context has no slot registry', () => {
    // The seat is the one thing this control cannot work without. A context that offers no registry
    // must cost the operator the control, never the page: an uncaught throw here fails the entry,
    // and one failed entry is fatal to the whole web boot.
    const { exports, consoleErrors } = loadBundle();
    const effects = [];
    const ctx = { effect: (callback) => effects.push(callback), get: () => undefined };
    assert.doesNotThrow(() => exports.apply(ctx));
    assert.equal(effects.length, 0, 'nothing to own when nothing was mounted');
    assert.equal(consoleErrors.length, 1, 'the skipped control is stated, not swallowed');
    assert.match(consoleErrors[0], /@twinsearth\/w2m-dsh-plugin/);
    assert.match(consoleErrors[0], /no slot registry/);
  });

  it('reports a failed activation with its cause, and still fails', () => {
    // The shell's audit prints the entry's name and the word "failed" and nothing else, so the cause
    // has to travel on the renderer console — the error-level channel the desktop crash log already
    // captures. Swallowing the error instead would boot a healthy-looking page with no control.
    const { exports, consoleErrors } = loadBundle();
    const broken = makeStrictContext({
      inject: [...exports.inject],
      services: {
        slots: {
          inject: () => {
            throw new Error('the seat refused the entry');
          },
          register: () => ({}),
        },
      },
    });
    assert.throws(() => exports.apply(broken), /the seat refused the entry/);
    assert.equal(consoleErrors.length, 1);
    assert.match(consoleErrors[0], /@twinsearth\/w2m-dsh-plugin/);
    assert.match(consoleErrors[0], /the seat refused the entry/);
  });
});

// ---------------------------------------------------------------------------------------------
// The seat
// ---------------------------------------------------------------------------------------------

describe('client bundle: the seat it registers into', () => {
  /** Apply the bundle against a recording slot registry. */
  function applyTo() {
    const announced = [];
    const registered = [];
    const effects = [];
    const ctx = {
      slots: {
        inject(key, callback) {
          announced.push(key);
          registered.push(callback());
          return () => {};
        },
        register(options, component) {
          return { options, component };
        },
      },
      effect: (callback) => {
        effects.push(callback);
        return () => {};
      },
    };
    const { exports } = loadBundle();
    exports.apply(ctx);
    return { announced, registered, effects };
  }

  it('announces and registers all five composer controls plus the sidebar and update sections into conversation.input.left', () => {
    const { announced, registered } = applyTo();
    // The order is the mount order: the target control first, then the surface book (gpw, desktop,
    // journal), then the settings/update sections, and finally the composer's own controls.
    assert.deepEqual(announced, ['conversation.input.left', 'conversation.input.left', 'main', 'sidebar.panellist', 'main', 'conversation.input.left', 'shell.overlay', 'settings.section', 'settings.section', 'settings.section', 'plugins.bundle.config', 'conversation.input.left', 'conversation.input.left', 'conversation.session.header.actions', 'conversation.view', 'shell.bottom', 'conversation.input.left', 'settings.section', 'conversation.input.left']);
    assert.equal(registered.length, 19);
    assert.equal(registered[0].options.name, SEAT);
  });

  it('never registers into the shipped permission seat', () => {
    const { announced, registered } = applyTo();
    assert.equal(announced.includes(FORBIDDEN_SEAT), false, 'that seat is single and shadows shipped UI');
    for (const entry of registered) assert.notEqual(entry.options.name, FORBIDDEN_SEAT);
  });

  it('registers with a unique id, a positive order and a label', () => {
    const { registered } = applyTo();
    const { options, component } = registered[0];
    assert.equal(options.id, 'w2m-target', 'a list slot keys its cells by id');
    assert.ok(Number.isFinite(options.order) && options.order > 0, 'order decides where in the row it lands');
    assert.equal(typeof options.label, 'string');
    assert.equal(typeof component, 'function', 'the occupant is a component');
  });

  it('passes the session id and a translator through inject', () => {
    const { registered } = applyTo();
    const injected = registered[0].options.inject('sess-42');
    assert.equal(injected.sessionId, 'sess-42', 'the session id is what makes the selection per-session');
    assert.equal(typeof injected.t, 'function', 'visible copy goes through the locale seam');
    assert.equal(injected.t('all'), '全部机器', 'and it works without a locale service');
    assert.equal(injected.t('costOne', { name: 'macmini' }), '本次会话的派发会送到 macmini');
    assert.deepEqual(Object.keys(injected), ['sessionId', 't']);
  });

  it('hands the stylesheet and the dictionaries to ctx.effect so unloading removes them', () => {
    const { effects } = applyTo();
    assert.ok(effects.length >= 1, 'the stylesheet at minimum is an owned side effect');
    for (const effect of effects) {
      const disposer = effect();
      assert.ok(typeof disposer === 'function' || disposer === undefined, 'an effect returns its cleanup or nothing');
    }
  });

  it('survives a host without ctx.effect instead of refusing to load', () => {
    const registered = [];
    const ctx = {
      slots: {
        inject: (_key, callback) => registered.push(callback()),
        register: (options, component) => ({ options, component }),
      },
    };
    const { exports } = loadBundle();
    assert.doesNotThrow(() => exports.apply(ctx));
    assert.equal(registered.length, 19);
  });
});

// ---------------------------------------------------------------------------------------------
// The declaration the host scans
// ---------------------------------------------------------------------------------------------

/**
 * What a host needs before it will ever fetch this bundle.
 *
 * Cheap, always-on counterpart to `test/loader-entry.test.mjs`: that file boots a real Harness and is
 * therefore skipped where none is installed, while these three declarations are what it depends on —
 * and the third one is the one v0.5.4 got wrong. The client module system identifies a package by the
 * specifier its Loader row carries (`exactPackageSpecifier` in `@deepseek-ai/dsh-client-modules`), so a
 * `/tools` row resolves to no manifest, no `dsh.client` declaration is read, and the browser half is
 * never composed — silently, with the host plugin still working. Measured on the v0.5.4 tarball: the
 * composed boot graph held rows for two other packages and none for this one.
 */
describe('client bundle: the declaration a host scans', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
  const patch = fs
    .readFileSync(path.join(HERE, '..', 'cordis.patch.yml'), 'utf8')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line));

  it('declares dsh.client for the web platform', () => {
    assert.equal(manifest.dsh?.client?.platform, 'web', 'without this the host never looks for a bundle');
  });

  it('exports the bundle at ./client, which is the path the host reads', () => {
    assert.equal(manifest.exports?.['./client'], './lib/client.js');
    assert.ok(fs.existsSync(BUNDLE_PATH), `the declared bundle is missing: ${BUNDLE_PATH}`);
  });

  it('is mounted by its package name, not a subpath, or the host cannot find the manifest', () => {
    const mounted = patch.map((line) => /^\s*name:\s*'([^']+)'\s*$/.exec(line)).find(Boolean);
    assert.ok(mounted !== undefined, 'cordis.patch.yml must still name the module it mounts');
    assert.equal(
      mounted[1],
      manifest.name,
      'the Loader row must carry the bare package specifier: a subpath (`…/tools`) resolves to no ' +
        'package.json, so `@deepseek-ai/dsh-client-modules` never composes this package’s client half',
    );
  });

  it('fetches the exact path the host registers, `/api` channel included', () => {
    // The host's Connection service mounts its fetch-route registry under `/api` and refuses any
    // other prefix, so a browser half that fetches `/w2m/target` while the host registers
    // `/api/w2m/target` is a control that 404s forever. Two constants, one path: they are compared
    // rather than trusted.
    const route = /const ROUTE = '([^']+)'/.exec(fs.readFileSync(BUNDLE_PATH, 'utf8'));
    assert.ok(route !== null, 'the bundle must name the route it fetches');
    assert.equal(route[1], TARGET_ROUTE_PATH);
    assert.ok(TARGET_ROUTE_PATH.startsWith('/api/'), 'the registry accepts only /api/… exact routes');
  });
});

// ---------------------------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------------------------

describe('client bundle: the stylesheet', () => {
  it('installs one style tag and removes exactly that tag', () => {
    const { exports } = loadBundle();
    const document = makeFakeDocument();
    const dispose = exports.injectStyle(document);
    assert.equal(document.appended.length, 1);
    assert.equal(document.appended[0].dataset.plugin, '@twinsearth/w2m-dsh-plugin');
    assert.match(document.appended[0].textContent, /w2mTarget_trigger/);
    assert.equal(typeof dispose, 'function');
    dispose();
    assert.deepEqual(document.removed, ['style']);
  });

  it('is idempotent per document, so two instances cannot stack stylesheets', () => {
    const { exports } = loadBundle();
    const document = makeFakeDocument();
    exports.injectStyle(document);
    const second = exports.injectStyle(document);
    assert.equal(document.appended.length, 1);
    assert.equal(second, null, 'the second call owns nothing, so it must not return a disposer');
  });

  it('styles with the shell theme tokens rather than its own colours', () => {
    const { exports } = loadBundle();
    const document = makeFakeDocument();
    exports.injectStyle(document);
    const css = document.appended[0].textContent;
    for (const token of [
      '--dsw-radius-sm',
      '--dsw-alias-label-secondary',
      '--dsw-alias-interactive-bg-hover',
      '--dsw-alias-state-business-primary',
      '--dsw-alias-state-success-primary',
      '--dsw-alias-state-warn-primary',
      '--dsw-alias-state-idle-primary',
    ]) {
      assert.ok(css.includes(`var(${token}`), `the control must style with ${token}`);
    }
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'no literal colours: they would be wrong in one theme');
  });

  it('matches the shipped control geometry in the same row', () => {
    const { exports } = loadBundle();
    const document = makeFakeDocument();
    exports.injectStyle(document);
    const css = document.appended[0].textContent;
    // The permission trigger next to it is 28px tall, radius-sm, 13px/500, gap 4px, pad 0 4px 0 8px.
    assert.match(css, /height:28px/);
    assert.match(css, /font-size:13px/);
    assert.match(css, /font-weight:500/);
    assert.match(css, /gap:4px/);
  });

  it('does not touch a document it was not given', () => {
    const { exports } = loadBundle();
    assert.equal(exports.injectStyle(null), null);
    assert.equal(exports.injectStyle(undefined), null);
  });

  it('board shows the four bucket counts and reads the host proxy (v1.2.11)', () => {
    const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    assert.ok(source.includes("className: 'w2mChat_boardCounts'"), 'the counts line exists');
    assert.ok(source.includes("/api/w2m/tasks?limit=20"), 'the board reads the relay through the host proxy');
    assert.ok(source.includes('准备'), 'the counts are labelled for the operator');
  });
});

it('searches the whole conversation after 1s (v2.2.6)', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(
    source.includes('paintRef.current(true); }, 1000);'),
    'search waits 1s after the last keystroke (v2.0.5 waited 3s, which read as "search does nothing")',
  );
  assert.ok(!source.includes('function viewportRect'), 'no viewport-only filter: a scrolled-out match is still a match');
  assert.ok(
    !source.includes("addEventListener('scroll', onScroll, true)"),
    'marks persist after a query settles, so scrolling no longer repaints them',
  );
  assert.ok(source.includes('const SEARCH_MAX_MARKS = 120;'), 'the wrap cap bounds paint cost, not the count');
  assert.ok(source.includes('return ranges.length;'), 'the count is every match, not only the wrapped ones');
  assert.ok(source.includes('function searchQueryAllowed'), 'pure numbers <= 100 are refused');
  assert.ok(source.includes('function isLoadingEarlier()'), 'the scroll control can see the loading row');
  assert.ok(source.includes('await waitForLoadSettled();'), 'the top button waits for in-flight history instead of re-pressing');
  assert.ok(source.includes('if (stagnant >= 2) break;'), 'two pages that add nothing end the loop instead of spinning');
});

// ---------------------------------------------------------------------------------------------
// The @machine handle a target click writes into the composer
// ---------------------------------------------------------------------------------------------

describe('client bundle: target @mention planning', () => {
  const { exports } = loadBundle();
  // Objects built inside the vm have that realm's prototypes; compare their plain data shape.
  const plain = (value) => JSON.parse(JSON.stringify(value));

  it('renders a plain name as @name and a spaced name as a quoted token', () => {
    assert.equal(exports.targetTokenForName('macmini'), '@macmini');
    assert.equal(exports.targetTokenForName('Mac mini'), '@"Mac mini"');
    assert.equal(exports.targetTokenForName('办公室/东区'), '@"办公室/东区"');
    assert.equal(exports.targetTokenForName('a"b'), null, 'an unescapable name gets no token');
    assert.equal(exports.targetTokenForName('   '), null, 'an empty name gets no token');
  });

  it('inserts at the caret with the spaces DSH needs to see a token boundary', () => {
    const empty = exports.planTargetMention({ draft: '', caret: { start: 0, end: 0, draftRev: 7 }, nextName: 'macmini' });
    assert.deepEqual(plain(empty), { kind: 'insert', text: '@macmini ', start: 0, end: 0, draftRev: 7 });

    const afterWord = exports.planTargetMention({ draft: 'run', caret: { start: 3, end: 3, draftRev: 8 }, nextName: 'macmini' });
    assert.deepEqual(plain(afterWord), { kind: 'insert', text: ' @macmini ', start: 3, end: 3, draftRev: 8 });

    const beforeSpace = exports.planTargetMention({ draft: 'run ', caret: { start: 4, end: 4, draftRev: 9 }, nextName: 'macmini' });
    assert.equal(beforeSpace.text, '@macmini ');
  });

  it('replaces the previous machine token instead of leaving two targets in the draft', () => {
    const plan = exports.planTargetMention({
      draft: '@alpha run this',
      caret: { start: 6, end: 6, draftRev: 3 },
      previousName: 'alpha',
      nextName: 'beta',
    });
    assert.deepEqual(plain(plan), { kind: 'replace', text: '@beta', start: 0, end: 6, draftRev: 3 });
  });

  it('clears the token when the target is cleared, and never duplicates an existing token', () => {
    assert.deepEqual(plain(exports.planTargetMention({
      draft: '@alpha run this',
      caret: { start: 6, end: 6, draftRev: 4 },
      previousName: 'alpha',
      nextName: null,
    })), { kind: 'remove', start: 0, end: 7, draftRev: 4 });

    assert.deepEqual(plain(exports.planTargetMention({
      draft: 'look @beta',
      caret: { start: 9, end: 9, draftRev: 5 },
      nextName: 'beta',
    })), { kind: 'present' });

    assert.deepEqual(plain(exports.planTargetMention({
      draft: '@alpha and @beta',
      caret: { start: 15, end: 15, draftRev: 6 },
      previousName: 'alpha',
      nextName: 'beta',
    })), { kind: 'remove', start: 0, end: 7, draftRev: 6 });
  });

  it('keeps a non-collapsed selection instead of consuming the operator’s words', () => {
    const plan = exports.planTargetMention({
      draft: 'rewrite me',
      caret: { start: 0, end: 10, draftRev: 8 },
      nextName: 'beta',
    });
    assert.deepEqual(plain(plan), { kind: 'insert', text: ' @beta ', start: 10, end: 10, draftRev: 8 });
  });

  it('maps a token span through a reference chip (clipboard offsets vs editor offsets)', () => {
    // Clipboard "chipped @alpha": the chip's clipboard text is 7 chars but one editor glyph.
    const plan = exports.planTargetMention({
      draft: 'chipped @alpha',
      occurrences: [{ offset: 0, length: 7 }],
      caret: { start: 9, end: 9, draftRev: 2 },
      previousName: 'alpha',
      nextName: null,
    });
    assert.deepEqual(plain(plan), { kind: 'remove', start: 2, end: 8, draftRev: 2 });
  });
});

/**
 * A minimal hook-capable React stand-in for one component.
 *
 * `client-bundle.test.mjs` otherwise checks the bundle as a module. This one test executes the real
 * `TargetSelect` function, clicks the real trigger and the real machine row, and inspects the editor
 * action the control calls — the half that a pure `planTargetMention` unit test cannot prove.
 */
function makeHookReact() {
  const hooks = [];
  let index = 0;
  let pending = [];
  let dirty = false;
  const fakeNode = {
    getBoundingClientRect: () => ({ left: 10, top: 700, width: 120, right: 130, bottom: 720 }),
    contains: () => false,
    focus: () => {},
  };
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const resolved = props ?? {};
      if (resolved.ref !== null && resolved.ref !== undefined && resolved.ref.current == null) {
        resolved.ref.current = fakeNode;
      }
      return { type, props: resolved, children };
    },
    useState(initial) {
      const at = index++;
      if (!(at in hooks)) hooks[at] = typeof initial === 'function' ? initial() : initial;
      return [hooks[at], (next) => {
        hooks[at] = typeof next === 'function' ? next(hooks[at]) : next;
        dirty = true;
      }];
    },
    useRef(initial) {
      const at = index++;
      if (!(at in hooks)) hooks[at] = { current: initial ?? null };
      return hooks[at];
    },
    useEffect(effect, deps) {
      const at = index++;
      const previous = hooks[at];
      const changed = previous === undefined
        || deps === undefined
        || deps.length !== previous.length
        || deps.some((value, i) => !Object.is(value, previous[i]));
      if (changed) {
        hooks[at] = deps ?? [];
        pending.push(effect);
      }
    },
  };
  const render = (component, props) => {
    let tree = null;
    for (let pass = 0; pass < 30; pass += 1) {
      index = 0;
      pending = [];
      dirty = false;
      tree = component(props);
      for (const effect of pending) effect();
      if (!dirty) break;
    }
    return tree;
  };
  return { React, render };
}

/** Walk the element tree the stand-in renderer returns (arrays and `children` only). */
function findBy(node, predicate, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) findBy(child, predicate, found);
    return found;
  }
  if (node === null || typeof node !== 'object') return found;
  if (predicate(node)) found.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) findBy(child, predicate, found);
  }
  return found;
}

/** Every string child of the element tree, in render order (used to read the panel's copy). */
function collectText(node, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, found);
    return found;
  }
  if (typeof node === 'string') {
    found.push(node);
    return found;
  }
  if (node === null || typeof node !== 'object') return found;
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectText(child, found);
  }
  return found;
}

/**
 * A hook-capable React stand-in that mounts one component, re-renders it, **and can unmount it**.
 *
 * {@link makeHookReact} intentionally drops cleanup functions; a mounted page's poll or timer is
 * exactly the kind of side effect a test has to be able to stop, so this one keeps each effect's
 * cleanup and hands back the unmount function. Re-rendering is what lets a test click a button,
 * let the handler's fetch promises settle, and read the rendered result. Hooks are keyed by call
 * order, which matches the component's fixed hook list.
 */
function makeMountReact() {
  const hooks = [];
  let index = 0;
  let cleanups = [];
  let pending = [];
  let dirty = false;
  let mounted = false;
  let lastTree = null;
  /** What a fake DOM ref's focus effect called: `focusable` (first enabled control), `panel`, `disabled`. */
  const refFocus = [];
  const runPending = () => {
    const effects = pending;
    pending = [];
    for (const effect of effects) {
      const cleanup = effect();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    }
  };
  const renderPass = (component, props) => {
    for (let pass = 0; pass < 60; pass += 1) {
      index = 0;
      dirty = false;
      lastTree = expandComponent(component(props));
      runPending();
      if (!dirty) break;
    }
    return lastTree;
  };
  /**
   * Render child function components the way React would.
   *
   * A page may render a pure child view; it uses no hooks, so expanding it here
   * cannot disturb the page's own hook order. Elements produced by `createElement` in this fake are
   * plain objects with a `type`, so a function `type` is exactly the child-component case.
   */
  const expandComponent = (node) => {
    if (Array.isArray(node)) return node.map(expandComponent);
    if (node === null || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return expandComponent(node.type(node.props));
    if (Array.isArray(node.children)) return { ...node, children: node.children.map(expandComponent) };
    return node;
  };
  const React = {
    // React attaches a DOM ref during commit. The one mounted component that relies on it here is the
    // unlock dialog's focus effect, so the fake resolves a ref to a small stand-in and records the focus
    // call — that is what lets the "focus enters the dialog" assertion exercise the real effect.
    createElement: (type, props, ...children) => {
      const resolved = props ?? {};
      if (resolved.ref !== null && resolved.ref !== undefined && typeof resolved.ref === 'object'
        && (resolved.ref.current === null || resolved.ref.current === undefined)) {
        resolved.ref.current = {
          focus: () => refFocus.push('panel'),
          querySelectorAll: () => [
            { disabled: true, focus: () => refFocus.push('disabled') },
            { getAttribute: () => null, focus: () => refFocus.push('focusable') },
          ],
        };
      }
      return { type, props: resolved, children };
    },
    useState(initial) {
      const at = index++;
      if (!(at in hooks)) hooks[at] = typeof initial === 'function' ? initial() : initial;
      return [hooks[at], (next) => {
        hooks[at] = typeof next === 'function' ? next(hooks[at]) : next;
        dirty = true;
      }];
    },
    useRef(initial) {
      const at = index++;
      if (!(at in hooks)) hooks[at] = { current: initial ?? null };
      return hooks[at];
    },
    useEffect(effect, deps) {
      const at = index++;
      const previous = hooks[at];
      const changed = previous === undefined
        || deps === undefined
        || deps.length !== previous.length
        || deps.some((value, i) => !Object.is(value, previous[i]));
      if (!changed) return;
      hooks[at] = deps ?? [];
      pending.push(effect);
    },
  };
  return {
    React,
    refFocus,
    mount(component, props) {
      index = 0;
      cleanups = [];
      pending = [];
      mounted = true;
      renderPass(component, props);
      return {
        get tree() { return lastTree; },
        rerender(nextProps = props) {
          if (mounted) renderPass(component, nextProps);
        },
        unmount() {
          if (!mounted) return;
          mounted = false;
          for (const cleanup of cleanups.reverse()) {
            try { cleanup(); } catch { /* a cleanup must not decide the test outcome */ }
          }
          cleanups = [];
        },
      };
    },
  };
}

describe('client bundle: selecting a machine writes the @mention', () => {
  it('clicks a machine row and asks the editor for one insertion at the caret', async () => {
    const machines = [
      { machine_id: 'a', name: 'alpha', online: true, local: true, os: 'win32', state: 'online' },
      { machine_id: 'b', name: 'beta', online: true, local: false, os: 'darwin', state: 'online' },
    ];
    let state = {
      selected: { machine_id: null, name: null, online: null, stale: false },
      machines,
      fleet: { ok: true, online: 2, total: 2 },
      relays: null,
    };
    let posted = null;
    const hostFetch = async (url, init = {}) => {
      if (init.method === 'POST') {
        posted = JSON.parse(init.body);
        const picked = machines.find((machine) => machine.machine_id === posted.machine_id) ?? null;
        state = {
          ...state,
          selected: picked === null
            ? { machine_id: null, name: null, online: null, stale: false }
            : { machine_id: picked.machine_id, name: picked.name, online: true, stale: false },
        };
      }
      return new Response(JSON.stringify(state), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const document = {
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const { React, render } = makeHookReact();
    const bundle = loadBundle({
      requireImpl: (specifier) => {
        if (specifier === 'react') return React;
        throw new Error(`unexpected require(${specifier})`);
      },
      document,
      globals: { fetch: hostFetch, AbortController, Response },
    });
    bundle.window.innerWidth = 1_200;
    bundle.window.innerHeight = 800;
    bundle.window.addEventListener = () => {};
    bundle.window.removeEventListener = () => {};

    const edits = [];
    const inputState = { draft: '', occurrences: [], phase: 'idle' };
    const inputActions = {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
      insertText: (text, span) => { edits.push({ text, span }); return true; },
    };
    const props = {
      sessionId: 'sess-ui',
      locked: false,
      t: (key) => key,
      inputActions,
      useInput: () => inputState,
    };

    const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

    let tree = render(bundle.exports.TargetSelect, props);
    await tick();
    tree = render(bundle.exports.TargetSelect, props);

    const triggers = findBy(tree, (node) => node.type === 'button'
      && String(node.props.className).includes('w2mTarget_trigger'));
    assert.equal(triggers.length, 1, 'the target control is mounted');
    triggers[0].props.onClick();

    // Opening runs two effects (reload seq and placement), and each schedules one more render.
    for (let pass = 0; pass < 3; pass += 1) {
      await tick();
      tree = render(bundle.exports.TargetSelect, props);
    }

    const rows = findBy(tree, (node) => node.type === 'button'
      && node.props.role === 'option'
      && String(node.props.title ?? '').startsWith('beta'));
    assert.equal(rows.length, 1, 'the online beta row is in the open menu');
    rows[0].props.onClick();
    await tick();
    render(bundle.exports.TargetSelect, props);

    assert.deepEqual(posted, { session_id: 'sess-ui', machine_id: 'b', machine_name: 'beta' });
    assert.deepEqual(JSON.parse(JSON.stringify(edits)), [{ text: '@beta ', span: { start: 0, end: 0, draftRev: 1 } }]);
  });
});

it('remote view refreshes its target roster while the panel stays open (v3.7.8)', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(source, /const loadRoster = \(\) => fetch\('\/api\/w2m\/target\?session_id=__global__'/u);
  assert.match(source, /setInterval\(loadRoster, 10_000\)/u);
  assert.match(source, /list\.some\(\(machine\) => machine\.machine_id === current\)/u, 'a stale selection is replaced instead of shown as the current target');
});
it('queue journal only records the official dock and real sessions (v3.2.6)', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(!source.includes('[class*="queue" i]'), 'no generic queue class scan: it captured drawer and page text');
  assert.ok(!source.includes('[data-testid*="pending" i]'), 'no generic pending scan either');
  assert.ok(source.includes('validSessionKey('), 'writes are gated on a real session key');
  assert.ok(source.includes("startsWith('page:')"), 'page-instance keys are refused');
  assert.ok(source.includes('data-w2m-queue-ui'), 'our own UI is marked and skipped by the capture');
});

it('the queue journal shows session titles and never session ids (v3.2.10)', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.equal(source.includes('Session ID'), false, 'the drawer must not render a Session ID label');
  assert.equal(source.includes('w2mJqEye'), false, 'the eye toggle is gone; ids are never shown');
  assert.equal(source.includes('showIds'), false, 'no id-visibility state remains');
  assert.ok(source.includes('clientSessionTitles'), 'titles come from the client sessions service');
  assert.ok(source.includes('未知会话'), 'an unknown session shows 未知会话 instead of an id');
  assert.ok(source.includes('jqHasContent'), 'records without a draft and without queued messages are filtered out');
});

it('v3.3.2: the history window is anchored in the composer and the original controls are restored', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes("id: 'w2m-history'"), 'the history button is the composer entry');
  assert.equal(source.includes("id: 'w2m-gpw-prompt'"), false, 'the old inline prompt entry stays retired');
  assert.equal(source.includes("'.w2mTarget_trigger{display:none"), false, 'the 全部机器 target control is visible again');
  assert.equal(source.includes("'.w2mCap_trigger{display:none"), false, 'the execution capability switch is visible again');
  assert.ok(source.includes("'.w2mJqDockChip{display:none!important}'"), 'the bottom queue dock chip stays hidden');
  assert.ok(source.includes('w2mHistWrap'), 'the history window is wrapped next to the history button');
  assert.ok(source.includes("'.w2mHistWindow{position:absolute"), 'the window is anchored above the composer, not fixed to the page bottom');
  // v3.5.6: registrations go through `mountSlotEntry`, so the two FleetChat contributions are counted by the
  // entry they mount, not by a call-site spelling.
  assert.equal((source.match(/}, FleetChat\)|, FleetChat, '/g) ?? []).length, 2, 'the fleet-chat composer panel and view tab are both back');
  assert.ok(source.includes('w2mChat_shotButton'), 'the restored fleet-chat panel is the v2.2.6 module');
  assert.ok(source.includes('全部机器'), 'the 全部机器 label is back');
  assert.ok(source.includes('pendingSubmissions'), 'the history window still lists pending human submissions');
  assert.ok(source.includes('writeComposer(text)'), 'clicking an entry fills the composer');
  assert.ok(source.includes('仅人类输入'), 'the window states it shows human input only');
});

it('v3.3.1: the sidebar opens an operation panel with the four sections', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('function W2mOpsPanel('), 'the operation panel exists');
  assert.ok(source.includes("['approvals', '智能分级&审批']"), 'approvals tab');
  assert.ok(source.includes("['queue', '消息与草稿']"), 'queue tab');
  assert.ok(source.includes("['decisions', '决策中心']"), 'decision tab');
  assert.ok(source.includes("['actions', '操作入口']"), 'actions tab');
  assert.ok(source.includes('function OpsQueueSection('), 'queue section');
  assert.ok(source.includes('function OpsDecisionSection('), 'decision section');
  assert.ok(source.includes('function OpsApprovalSection('), 'approval section');
  assert.ok(source.includes('function OpsActionsSection('), 'actions section');
  assert.ok(source.includes('function GpwAiSettings('), 'the AI settings component');
  assert.ok(source.includes('w2mAiChip'), 'the AI status chip');
  assert.ok(source.includes('模型原始返回'), 'a failed test shows the model raw reply');
  assert.ok(source.includes('测试中…'), 'the test button shows progress');
  assert.ok(source.includes('function GpwAiSettings(') && source.includes('w2mAiFeedback'), 'feedback is coloured');
  assert.ok(source.includes('w2mOpsPanel .w2mTarget_trigger'), 'the embedded target control is visible inside the ops panel');
});

it('v3.3.3: the bottom status bar keeps the two fleet ratios', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('本编队在线机器'), 'fleet machine ratio label');
  assert.ok(source.includes('在线编队 '), 'online fleets ratio label');
  assert.ok(source.includes('fleets_online') && source.includes('fleets_total'), 'the server totals read the fleets counters');
  assert.ok(source.includes('devices_online') && source.includes('devices_total'), 'the server machine ratio stays in the tooltip');
});

it('v3.3.5: parses end-of-turn choice prompts (single/multi, numbers/letters)', () => {
  const { exports } = loadBundle();
  const parse = exports.parseChoiceOptions;
  assert.equal(typeof parse, 'function');
  const numbered = parse('请选择下一步：\n1. 继续\n2. 停止\n3. 回滚');
  assert.equal((numbered?.options ?? []).map((option) => option.key).join(','), '1,2,3');
  assert.match(numbered?.question ?? '', /请选择/u);
  const letters = parse('选哪个？\nA. 方案一\nB. 方案二');
  assert.equal((letters?.options ?? []).map((option) => option.key).join(','), 'A,B');
  const multi = parse('可多选：\n[ ] 甲\n[ ] 乙\n[ ] 丙');
  assert.equal(multi?.multi, true);
  assert.equal(multi?.options?.length, 3);
  const inline = parse('请选择：1、继续 2、停止 3、回滚');
  assert.equal(inline?.options?.length, 3);
  assert.equal(parse('这是一段总结。\n- 第一点\n- 第二点'), null);
  assert.equal(parse('1. 只有一项'), null);
});

it('v3.3.5: the choice watcher mirrors prompts into the decision center and feeds the reply back', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('function installChoiceWatcher('), 'the watcher exists');
  assert.ok(source.includes("'/api/w2m/decisions/ingest'") || source.includes('api/w2m/decisions/ingest'), 'it ingests into the decision center');
  assert.ok(source.includes("event.type !== 'assistant/message'"), 'it reads the last assistant message');
  assert.ok(source.includes('本轮待选'), 'ticket title marks the pending choice');
  assert.ok(source.includes('dsh-choice:'), 'dedupe key prefix');
  assert.ok(source.includes('writeComposer(String(view.label))'), 'picking an option fills the composer with the humanized label');
});

it('v3.3.6: history and choice detection read the host session log and clear-all archives first', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('function sessionLogRequest('), 'the host session-log request helper exists');
  assert.ok(source.includes("/session-log?sessionId="), 'the history window queries the host session log');
  assert.ok(source.includes("'/history?limit=20'"), 'the drawer loads recoverable history snapshots');
  assert.ok(source.includes('历史快照 · '), 'the drawer shows the history snapshots section');
  assert.ok(source.includes('已归档到历史快照'), 'clear-all archives before clearing');
  const choiceStart = source.indexOf('function installChoiceWatcher(');
  const choiceEnd = source.indexOf('\n    }', choiceStart);
  const choiceBody = source.slice(choiceStart, choiceEnd);
  assert.ok(choiceBody.indexOf('sessionLogRequest(sessionId, 5)') < choiceBody.indexOf("source: 'w2m-choice-watch'"), 'choice detection asks the host log before the client service');
});

it('v3.3.9: search arrows activate a match, wrap, and center it in the real scroll surface', () => {
  const env = loadBundle();
  const document = env.document;
  document.body = undefined;
  const surface = {
    scrollTop: 0,
    scrollHeight: 2000,
    clientHeight: 400,
    parentElement: null,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 800, height: 400, bottom: 400, right: 800 }),
  };
  const makeMark = (top) => {
    const mark = {
      attrs: {},
      parentElement: surface,
      textContent: "match",
      getBoundingClientRect: () => ({ top, height: 20, bottom: top + 20, left: 0, right: 100 }),
      setAttribute(name, value) { this.attrs[name] = value; },
      getAttribute(name) { return this.attrs[name] ?? null; },
      removeAttribute(name) { delete this.attrs[name]; },
      scrollIntoView() { this.scrolled = true; },
    };
    return mark;
  };
  const marks = [makeMark(1000), makeMark(1400), makeMark(200)];
  document.querySelectorAll = (selector) => (String(selector).includes("mark.w2mSearchMark") ? marks : []);
  const activate = env.exports.activateSearchMark;
  assert.equal(typeof activate, "function");
  assert.equal(activate(0), 0);
  assert.equal(marks[0].getAttribute("data-active"), "true");
  assert.equal(marks[1].getAttribute("data-active"), null);
  assert.equal(marks[0].scrolled, true, "the active match is scrolled into view");
  assert.ok(surface.scrollTop > 0, "the real scroll surface was moved, not just the mark attribute");
  const before = surface.scrollTop;
  assert.equal(activate(1), 1, "next advances");
  assert.equal(marks[1].getAttribute("data-active"), "true");
  assert.equal(marks[0].getAttribute("data-active"), null);
  assert.ok(surface.scrollTop !== before, "the next match is centered too");
  assert.equal(activate(-1), 2, "previous wraps to the last match");
  assert.equal(marks[2].getAttribute("data-active"), "true");
});

it('v3.3.9: the search fix wires active styling and the shell scroller', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('function centerSearchMark('), 'centering helper exists');
  assert.ok(source.includes('function activateSearchMark('), 'activation helper exists');
  assert.ok(source.includes('w2mSearchMark[data-active="true"]'), 'the active match has its own style');
  assert.ok(source.includes('const base = activeRef.current >= 0 ? activeRef.current'), 'step uses the live active index, not a stale state');
  assert.ok(source.includes('function scrollableAncestors('), 'the shell scroller is discovered by walking ancestors');
});

it('v3.3.9: marks inside a shadow root are found and activated (document.querySelectorAll cannot see them)', () => {
  const env = loadBundle();
  const document = env.document;
  const surface = {
    scrollTop: 0,
    scrollHeight: 2000,
    clientHeight: 400,
    parentElement: null,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 800, height: 400, bottom: 400, right: 800 }),
  };
  const shadowMark = {
    attrs: {},
    parentElement: surface,
    getBoundingClientRect: () => ({ top: 900, height: 20, bottom: 920, left: 0, right: 100 }),
    setAttribute(name, value) { this.attrs[name] = value; },
    getAttribute(name) { return this.attrs[name] ?? null; },
    removeAttribute(name) { delete this.attrs[name]; },
    scrollIntoView() { this.scrolled = true; },
  };
  const shadowRoot = {
    querySelectorAll: (selector) => (String(selector).includes("mark.w2mSearchMark") ? [shadowMark] : []),
  };
  const region = { nodeType: 1, children: [], shadowRoot, querySelectorAll: () => [] };
  document.body = { nodeType: 1, children: [] };
  document.documentElement = { nodeType: 1, children: [] };
  document.querySelector = (selector) => (String(selector).includes("[data-conversation-region]") ? region : null);
  document.querySelectorAll = (selector) => (String(selector).includes("mark.w2mSearchMark") ? [] : []);
  assert.equal(env.exports.activateSearchMark(0), 0);
  assert.equal(shadowMark.getAttribute("data-active"), "true");
  assert.equal(shadowMark.scrolled, true);
});

it('v3.3.10: groups target machines into clients first and web hosts second', () => {
  const { exports } = loadBundle();
  const group = exports.groupTargetMachines;
  assert.equal(typeof group, "function");
  const machines = [
    { machine_id: "a", name: "win-desktop", os: "windows", kind: "client", online: true },
    { machine_id: "b", name: "tencent-relay", os: "linux", kind: "web", online: true },
    { machine_id: "c", name: "macmini", os: "macos", online: true },
    { machine_id: "d", name: "vultr-relay", kind: "web", online: true },
    { machine_id: "e", name: "mystery-box", online: true },
    { machine_id: "f", name: "old-win", os: "windows", online: false },
    { machine_id: "g", name: "old-relay", os: "linux", online: false },
  ];
  const grouped = group(machines);
  assert.equal(grouped.client.map((m) => m.machine_id).join(","), "a,c");
  assert.equal(grouped.web.map((m) => m.machine_id).join(","), "b,d,e");
  assert.equal(grouped.offline.map((m) => m.machine_id).join(","), "f,g");
  assert.equal(exports.targetMachineKindOf({ os: "linux" }), "web");
  assert.equal(exports.targetMachineKindOf({ name: "web-host", os: "windows" }), "web");
  assert.equal(exports.targetMachineKindOf({}), "web");
  assert.equal(exports.targetMachineKindOf({ os: "unknown" }), "web");
  assert.equal(exports.targetMachineKindOf({ os: "freebsd" }), "web");
  assert.equal(exports.targetMachineKindOf({ os: "windows" }), "client");
  assert.equal(exports.targetMachineKindOf({ os: "", kind: "client" }), "web");
});

it('v3.3.10: the target menu folds the web group by default', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('const [webOpen, setWebOpen] = React.useState(false)'), 'web group starts folded');
  assert.ok(source.includes("clientGroup: '客户端'"), 'client group label');
  assert.ok(source.includes("webGroup: 'Web端'"), 'web group label');
  assert.ok(source.includes('machineGroups.client.map(renderMachineOption)'), 'clients render first');
  assert.ok(source.includes('webOpen ? machineGroups.web.map(renderMachineOption) : []'), 'web machines only render after expanding');
  assert.ok(source.includes("cls('groupToggle')"), 'the web toggle exists');
  assert.ok(source.includes('unknownPlatform'), 'a missing platform is shown instead of hidden as online');
});

it('v3.3.14/v3.6.0: the queue drawer splits 人类输入 from a folded 机器生成 block', () => {
  const { exports } = loadBundle();
  const module = exports.createQueueJournalModule();
  const store = {
    state: {
      sessions: {},
      busy: '',
      status: '',
      error: '',
      history: [],
      entries: [
        { key: 'session-a', sessionKey: 'session-a', draft: 'human draft', queue: [{ text: 'queued one' }], updatedAt: '2026-11-19T12:00:00.000Z' },
        { key: 'page:machine', sessionKey: '', draft: 'machine draft', queue: [], updatedAt: '2026-11-19T11:00:00.000Z' },
      ],
    },
    refresh: () => {},
    clearAll: () => {},
    closeDrawer: () => {},
    restoreDraft: () => {},
    restoreQueue: () => {},
    clear: () => {},
  };
  const snap = { total: 1, clientTotal: 1, loading: false, open: true };
  const tree = module.__w2mHelpers.QueueJournalDrawerBody({ store, snap, portal: false });
  const drawer = findBy(tree, (node) => node.props?.['data-w2m-jq-drawer'] === '1');
  assert.equal(drawer.length, 1, 'the drawer renders from the factory, not from DOM append');
  const entries = findBy(tree, (node) => node.props?.['data-w2m-jq-entry'] !== undefined);
  assert.equal(entries.length, 2, 'both the human record and the folded machine record are in the tree');
  const text = collectText(tree).join('\n');
  assert.match(text, /人类输入 · 1 条/u, 'human input has its own block count');
  assert.match(text, /机器生成 · 1 条/u, 'machine records have a folded block count');
  assert.match(text, /human draft/u, 'the human draft is visible');
  assert.ok(findBy(tree, (node) => node.props?.['data-w2m-jq-restore-draft'] === 'session-a').length === 1,
    'the restore action carries a stable data marker');
  const machineFold = findBy(tree, (node) => node.props?.className === 'w2mJqClientFold');
  assert.equal(machineFold.length, 1, 'the machine block is a details element (folded by default)');
  assert.equal(machineFold[0].type, 'details');
});

it('v3.3.15: the target menu adds a folded offline group after clients and web hosts', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes("offlineGroup: '离线'"), 'offline group label');
  assert.ok(source.includes('const [offlineOpen, setOfflineOpen] = React.useState(false)'), 'offline starts folded');
  assert.ok(source.includes('machineGroups.offline.map(renderMachineOption)'), 'offline machines render in their own group');
  assert.ok(source.includes("key: '__offlineToggle__'"), 'the offline toggle exists');
  assert.ok(source.includes('setOfflineOpen(false)'), 'offline resets to folded on every open');
});

it('v3.3.17: the history panel defaults to newest first, with the draft pinned above it', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('function sortHistoryItems(items)'), 'one sort helper owns the history order');
  assert.ok(source.includes('setItems(sortHistoryItems(next))'), 'the loaded list goes through the sorter');
  assert.ok(source.includes('Number(right.at) - Number(left.at)'), 'timed entries are compared newest to oldest');
  assert.ok(source.includes("item?.key === 'draft'"), 'the current draft is kept outside the timestamp sort');
  assert.ok(source.includes('仅人类输入 · 从新到旧'), 'the panel says which order it uses');
});

it('v3.3.18: an empty sessionKey still counts as a human entry', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes("entry?.sessionKey || entry?.key"), 'empty sessionKey falls back to key');
  assert.ok(!source.includes("entry?.sessionKey ?? entry?.key"), 'nullish fallback would hide empty-string sessionKeys');
  assert.ok(source.includes("startsWith('session-')"), 'the human/machine split still keys off session-');
});

it('v3.4.0: a stored empty title falls back to the sessions map', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('function sessionTitleForEntry(entry, sessions)'), 'the title lookup is one helper');
  assert.ok(source.includes("const stored = String(entry?.title ?? '').trim();"), 'an empty stored title is detected before falling back');
  assert.ok(source.includes("for (const key of [bare, raw, 'session-' + bare])"), 'both raw uuid and session-<uuid> map keys are tried, bare uuid first');
  assert.ok(source.includes('sessionTitleForEntry(entry, store.state.sessions)'), 'entryCard uses the helper');
});

it('v3.4.4/v3.6.0: each floating badge follows its own subplugin route', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(source.includes('function subpluginRouteAvailable(route)'), 'one route probe');
  assert.ok(source.includes('function watchSubpluginRoute(route, onChange'), 'one availability watcher');
  assert.ok(source.includes("watchSubpluginRoute('/api/w2m/decisions'"), 'decision badge follows decision-center');
  assert.equal(source.includes("watchSubpluginRoute('/api/w2m/composer/journal?list=1'"), false,
    'the queue journal chip is a slot surface: it stays visible and the drawer reports a missing route, instead of hiding silently');
  assert.ok(source.includes("if (alive) setAvailable(response.status !== 404);"), 'GPW launcher follows dsh-gpw');
  assert.ok(source.includes('if (available !== true) return null;'), 'GPW launcher renders nothing while disabled');
  assert.ok(source.includes('data-w2m-jq-status'), 'the queue journal publishes its surface diagnostics in the UI');
  assert.ok(source.includes('function enterQueueJournalFallback('), 'a broken primary surface has an explicit fallback');
});

// ---------------------------------------------------------------------------------------------
// Queue journal slotted surfaces and diagnostics (v3.6.0)
// ---------------------------------------------------------------------------------------------
//
// The composer chip and the drawer are no longer DOM nodes appended to `document.body`: they are
// documented slot registrations (`conversation.input.left` + `shell.overlay`). What is asserted here
// is the part a DSH update can break silently: the registration targets, the version guard, the
// diagnostics contract (`window.__W2M_QUEUE_JOURNAL__`), the inputActions bridge, and the explicit
// `sidebar.panellist` fallback with its visible 「降级模式」 notice.

describe('client bundle: queue journal slots and diagnostics (v3.6.0)', () => {
  /** Apply the queue-journal factory against a recording registry. */
  function applyModule(options = {}) {
    const bundle = loadBundle(options.load);
    if (options.dshVersion !== undefined) bundle.window.__DSH_BOOT__ = { release: { version: options.dshVersion } };
    const registry = options.registry ?? makeRegistry();
    const module = bundle.exports.createQueueJournalModule();
    module.apply({
      slots: registry,
      get: () => undefined,
      effect: (callback) => {
        const disposer = callback();
        return typeof disposer === 'function' ? disposer : () => {};
      },
    });
    return { bundle, registry, module, diagnostics: module.diagnostic() };
  }

  /** A registry whose primary slots are missing (inject throws, as Cordis does for an unknown key). */
  function failingRegistry(failKeys) {
    const announced = [];
    const registered = [];
    return {
      announced,
      registered,
      inject(key, callback) {
        announced.push(key);
        if (failKeys.includes(key)) throw new Error(`slot "${key}" is not declared`);
        registered.push(callback());
        return () => {};
      },
      register(options, component) {
        return { options, component };
      },
    };
  }

  /** A queue-journal store stand-in for the pure drawer view (no refresh, no timers). */
  function stubStore(overrides = {}) {
    return {
      state: { sessions: {}, busy: '', status: '', error: '', history: [], entries: [], ...overrides.state },
      refresh: () => {},
      clearAll: () => {},
      closeDrawer: () => {},
      restoreDraft: () => {},
      restoreQueue: () => {},
      clear: () => {},
    };
  }

  /** Load the bundle with a hook-capable React stand-in (so the chip's effect can run). */
  function loadWithHooks(mountReact) {
    return loadBundle({
      requireImpl: (specifier) => {
        if (specifier === 'react') return mountReact.React;
        throw new Error(`the bundle required "${specifier}", which the platform seed table does not hold`);
      },
    });
  }

  it('registers the chip into conversation.input.left and the drawer into shell.overlay', () => {
    const { bundle, registry, module, diagnostics } = applyModule({ dshVersion: '0.2.2-rc.5' });
    assert.equal(diagnostics.status, 'slotted');
    assert.equal(diagnostics.surface, 'conversation.input.left+shell.overlay');
    assert.equal(diagnostics.dshVersion, '0.2.2-rc.5');
    assert.equal(diagnostics.reasons.length, 0, 'a tested version with both seats has nothing to report');
    assert.equal(diagnostics.slotAttempts.map((attempt) => attempt.slot).join(','), 'conversation.input.left,shell.overlay',
      'every candidate tried is recorded, in order');
    assert.ok(diagnostics.slotAttempts.every((attempt) => attempt.ok === true && attempt.reason === 'accepted'));
    assert.equal(module.TESTED_DSH_RANGE, '>=0.2.2-rc.1 <0.5.0');
    const chip = registry.registered.find((entry) => entry.options.name === 'conversation.input.left' && entry.options.id === 'w2m-queue-journal');
    const drawer = registry.registered.find((entry) => entry.options.name === 'shell.overlay');
    assert.ok(chip !== undefined && drawer !== undefined, 'both slotted surfaces are registered');
    assert.equal(chip.options.order, 46);
    assert.equal(drawer.options.order, 91);
    assert.equal(chip.component, module.__w2mHelpers.QueueJournalChip);
    assert.equal(drawer.component, module.__w2mHelpers.QueueJournalOverlay);
    const published = bundle.window.__W2M_QUEUE_JOURNAL__;
    assert.equal(published.status, 'slotted', 'the diagnostics object is published on window');
    assert.equal(published.surface, 'conversation.input.left+shell.overlay');
    assert.equal(typeof published.checkedAt, 'string');
    assert.equal(published.slotAttempts.length, 2, 'the published object carries the attempt log');
  });

  it('warns about an out-of-range DSH version without hiding the working seat', () => {
    const newer = applyModule({ dshVersion: '0.5.0' }).diagnostics;
    assert.equal(newer.status, 'unverified', 'an untested version is a warning state, not a removal');
    assert.equal(newer.surface, 'conversation.input.left+shell.overlay', 'both seats stay reported');
    assert.ok(newer.reasons.some((reason) => reason.startsWith('dsh-version-unverified:0.5.0')), 'the untested version is stated');
    const unknown = applyModule({}).diagnostics;
    assert.equal(unknown.dshVersion, null);
    assert.equal(unknown.status, 'slotted', 'a version that cannot be read is unknown, not a failure');
    assert.ok(unknown.reasons.includes('dsh-version-unavailable'), 'an unavailable version is said out loud');
    const { module } = applyModule({});
    assert.equal(module.__w2mHelpers.jqDshSupported('0.2.2-rc.1'), true);
    assert.equal(module.__w2mHelpers.jqDshSupported('0.2.2-rc.5'), true);
    assert.equal(module.__w2mHelpers.jqDshSupported('0.1.9'), false);
    assert.equal(module.__w2mHelpers.jqDshSupported('0.3.0-rc.2'), true, '0.3.0-rc.2 is the host 3.10.1 was tested against');
    assert.equal(module.__w2mHelpers.jqDshSupported('0.4.0-rc.1'), true, '0.4.0-rc.1 is the host 3.13.3 was adapted to');
    assert.equal(module.__w2mHelpers.jqDshSupported('0.4.0'), true);
    assert.equal(module.__w2mHelpers.jqDshSupported('0.5.0'), false);
    assert.equal(module.__w2mHelpers.jqDshSupported('not-a-version'), false);
  });

  it('keeps the drawer and chip visible with a one-line unverified notice and the detected version', () => {
    const mountReact = makeMountReact();
    const bundle = loadWithHooks(mountReact);
    bundle.window.__DSH_BOOT__ = { release: { version: '0.5.0' } };
    const module = bundle.exports.createQueueJournalModule();
    module.apply({ slots: makeRegistry(), get: () => undefined, effect: (callback) => callback() });
    assert.equal(module.diagnostic().status, 'unverified');
    const tree = module.__w2mHelpers.QueueJournalDrawerBody({
      store: stubStore(),
      snap: { total: 0, clientTotal: 0, loading: false, open: true },
      portal: false,
    });
    const notice = findBy(tree, (node) => node.props?.['data-w2m-jq-status'] === 'unverified' && node.props?.className === 'w2mJqNotice');
    assert.equal(notice.length, 1, 'exactly one notice carries data-w2m-jq-status="unverified"');
    const text = collectText(notice[0]).join('\n');
    assert.match(text, /0\.5\.0/u, 'the notice names the detected version');
    assert.match(text, /测试范围/u, 'the notice names the tested range');
    assert.ok(findBy(tree, (node) => node.props?.['data-w2m-jq-drawer'] === '1').length === 1, 'the drawer still renders');
    assert.ok(findBy(tree, (node) => node.props?.['data-w2m-jq-drawer'] === '1')[0].props['data-w2m-jq-status'] === 'unverified', 'the drawer carries the warning state');
    const handle = mountReact.mount(module.__w2mHelpers.QueueJournalChip, {
      sessionId: 'session-unverified',
      inputActions: { setDraft: () => {} },
      useInput: (selector) => selector({ draft: '', queue: [] }),
    });
    try {
      const chip = findBy(handle.tree, (node) => node.props?.['data-w2m-jq-chip'] === 'primary')[0];
      assert.equal(chip?.props?.['data-w2m-jq-status'], 'unverified', 'the chip reports the warning state and stays visible');
      assert.match(String(chip?.props?.title ?? ''), /0\.5\.0/u, 'the chip tooltip names the version');
    } finally { handle.unmount(); }
  });

  it('walks the chip candidate chain: a renamed first seat is named and the next candidate wins', () => {
    const registry = failingRegistry(['conversation.input.left']);
    const { bundle, diagnostics } = applyModule({ registry, dshVersion: '0.2.2-rc.5' });
    assert.equal(diagnostics.status, 'slotted');
    assert.equal(diagnostics.surface, 'conversation.composer.dock+shell.overlay', 'the second candidate is the surface');
    assert.equal(diagnostics.slotAttempts.map((attempt) => attempt.slot + ':' + attempt.ok).join(','),
      'conversation.input.left:false,conversation.composer.dock:true,shell.overlay:true');
    assert.ok(diagnostics.reasons.some((reason) => reason.startsWith('slot-inject-threw:conversation.input.left:')),
      `the failed candidate is named: ${JSON.stringify(diagnostics.reasons)}`);
    assert.ok(registry.registered.some((entry) => entry.options.name === 'conversation.composer.dock' && entry.options.id === 'w2m-queue-journal'));
    assert.equal(bundle.window.__W2M_QUEUE_JOURNAL__.surface, 'conversation.composer.dock+shell.overlay');
  });

  it('uses the second drawer candidate when shell.overlay is gone, keeping the chip seat', () => {
    const registry = failingRegistry(['shell.overlay']);
    const { diagnostics } = applyModule({ registry, dshVersion: '0.2.2-rc.5' });
    assert.equal(diagnostics.status, 'slotted');
    assert.equal(diagnostics.surface, 'conversation.input.left+shell.bottom');
    assert.ok(registry.registered.some((entry) => entry.options.name === 'shell.bottom' && entry.options.id === 'w2m-queue-journal'));
  });

  it('falls back to the visible sidebar entry when every candidate is missing, and records each attempt', () => {
    const registry = failingRegistry(['conversation.input.left', 'conversation.composer.dock', 'shell.overlay', 'shell.bottom']);
    const { bundle, diagnostics } = applyModule({ registry, dshVersion: '0.2.2-rc.5' });
    assert.equal(diagnostics.status, 'fallback');
    assert.equal(diagnostics.surface, 'sidebar.panellist');
    assert.ok(diagnostics.reasons.includes('slot-missing:conversation.input.left/conversation.composer.dock'));
    assert.ok(diagnostics.reasons.includes('slot-missing:shell.overlay/shell.bottom'));
    assert.equal(diagnostics.slotAttempts.map((attempt) => attempt.slot + ':' + attempt.ok).join(','),
      'conversation.input.left:false,conversation.composer.dock:false,sidebar.panellist:true,shell.overlay:false,shell.bottom:false');
    assert.ok(registry.registered.some((entry) => entry.options.name === 'sidebar.panellist' && entry.options.id === 'w2m-queue-journal'),
      'the same UI is still reachable from the sidebar');
    assert.equal(bundle.window.__W2M_QUEUE_JOURNAL__.status, 'fallback');
  });

  it('falls back to sidebar.panellist when no chip candidate can be injected, and names it', () => {
    const registry = failingRegistry(['conversation.input.left', 'conversation.composer.dock']);
    const { bundle, diagnostics } = applyModule({ registry, dshVersion: '0.2.2-rc.5' });
    assert.equal(diagnostics.status, 'fallback');
    assert.equal(diagnostics.surface, 'sidebar.panellist');
    assert.ok(diagnostics.reasons.some((reason) => reason.startsWith('slot-inject-threw:conversation.input.left:')), `reasons: ${JSON.stringify(diagnostics.reasons)}`);
    assert.ok(registry.announced.includes('sidebar.panellist'), 'the documented stable fallback is announced');
    const fallback = registry.registered.find((entry) => entry.options.name === 'sidebar.panellist' && entry.options.id === 'w2m-queue-journal');
    assert.ok(fallback !== undefined, 'the fallback entry is registered, not merely announced');
    assert.equal(bundle.window.__W2M_QUEUE_JOURNAL__.status, 'fallback');
  });

  it('falls back when both drawer slots are missing, without taking the chip down', () => {
    const registry = failingRegistry(['shell.overlay', 'shell.bottom']);
    const { diagnostics } = applyModule({ registry, dshVersion: '0.2.2-rc.5' });
    assert.equal(diagnostics.status, 'fallback');
    assert.ok(diagnostics.reasons.includes('slot-missing:shell.overlay/shell.bottom'));
    assert.ok(registry.registered.some((entry) => entry.options.name === 'conversation.input.left'), 'the chip seat was still taken');
    assert.ok(registry.registered.some((entry) => entry.options.name === 'sidebar.panellist'), 'the same UI remains reachable from the sidebar');
  });

  it('turns a failed refresh into a short reason that names route-missing vs host-error', async () => {
    const missing = loadBundle({ globals: { fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }) } }).exports.createQueueJournalModule();
    assert.equal(
      await missing.__w2mHelpers.jqFailureReason(Object.assign(new Error('HTTP 404'), { status: 404 })),
      '路由缺失（404）：宿主未挂载队列日志路由',
      'a 404 is a missing host route, not a broken journal',
    );
    assert.match(
      await missing.__w2mHelpers.jqFailureReason(Object.assign(new Error('HTTP 500'), { status: 500 })),
      /诊断路由也不可用/u,
      'when the diagnostics route is missing too, the reason says so instead of guessing',
    );
    const broken = loadBundle({
      globals: { fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, dir: 'xclient/queue-journal', entries: 2, lastWriteAt: null, writable: false, errors: ['journal-unreadable'] }) }) },
    }).exports.createQueueJournalModule();
    const reason = await broken.__w2mHelpers.jqFailureReason(Object.assign(new Error('HTTP 500'), { status: 500 }));
    assert.match(reason, /宿主错误（HTTP 500）/u, `the host error is stated: ${reason}`);
    assert.match(reason, /诊断路由可用：2 条记录/u, 'the diagnostics route is reported when it answers');
    assert.match(reason, /目录只读/u);
    assert.match(reason, /journal-unreadable/u);
    const drawer = broken.__w2mHelpers.QueueJournalDrawerBody({
      store: stubStore({ state: { error: reason } }),
      snap: { total: 0, clientTotal: 0, loading: false, open: true },
      portal: false,
    });
    assert.match(collectText(drawer).join('\n'), /路由缺失|宿主错误/u, 'the drawer shows the reason, not a bare failure');
  });

  it('turns a missing inputActions into the fallback, with the visible 降级模式 notice', () => {
    const mountReact = makeMountReact();
    const bundle = loadWithHooks(mountReact);
    bundle.window.__DSH_BOOT__ = { release: { version: '0.2.2-rc.5' } };
    const registry = makeRegistry();
    const module = bundle.exports.createQueueJournalModule();
    module.apply({ slots: registry, get: () => undefined, effect: (callback) => callback() });
    assert.equal(module.diagnostic().status, 'slotted');
    // The slot exists, but this host does not hand the chip the documented InputActions.
    const handle = mountReact.mount(module.__w2mHelpers.QueueJournalChip, {
      sessionId: 'session-live',
      useInput: (selector) => selector({ draft: 'hello', queue: [] }),
    });
    try {
      assert.equal(module.diagnostic().status, 'fallback');
      assert.ok(module.diagnostic().reasons.includes('input-actions-missing'));
      assert.ok(registry.registered.some((entry) => entry.options.name === 'sidebar.panellist'));
      assert.ok(findBy(handle.tree, (node) => node.props?.['data-w2m-jq-chip'] === 'primary').length === 1, 'the chip itself stays visible');
      const fallback = mountReact.mount(module.__w2mHelpers.QueueJournalFallbackEntry, {});
      try {
        const notice = findBy(fallback.tree, (node) => node.props?.['data-w2m-jq-status'] === 'fallback');
        assert.ok(notice.length > 0, 'the fallback notice carries data-w2m-jq-status="fallback"');
        const text = collectText(fallback.tree).join('\n');
        assert.match(text, /降级模式/u);
        assert.match(text, /DSH 版本可能不兼容/u);
      } finally { fallback.unmount(); }
    } finally { handle.unmount(); }
  });

  it('writes drafts through the slot inputActions bridge, never through findComposer', () => {
    const mountReact = makeMountReact();
    const bundle = loadWithHooks(mountReact);
    const registry = makeRegistry();
    const module = bundle.exports.createQueueJournalModule();
    module.apply({ slots: registry, get: () => undefined, effect: (callback) => callback() });
    const written = [];
    const handle = mountReact.mount(module.__w2mHelpers.QueueJournalChip, {
      sessionId: 'session-live',
      inputActions: { getDraft: () => 'slot draft', setDraft: (text) => written.push(text) },
      useInput: (selector) => selector({ draft: 'slot draft', queue: [{ content: [{ type: 'text', text: 'queued one' }], at: 1 }] }),
    });
    try {
      assert.equal(module.diagnostic().status, 'slotted');
      assert.equal(module.__w2mHelpers.setDraft('restored text'), true);
      assert.deepEqual(written, ['restored text'], 'restore goes through inputActions.setDraft');
      assert.equal(module.diagnostic().reasons.some((reason) => reason.startsWith('dom-composer-fallback')), false,
        'the DOM path is not used when the slot props are present');
    } finally { handle.unmount(); }
  });

  it('keeps the slot candidate chains in exactly one ordered list each', () => {
    const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    assert.ok(source.includes("const JQ_CHIP_SLOT_CANDIDATES = ['conversation.input.left', 'conversation.composer.dock']"),
      'the chip chain is one ordered list, so a renamed seat is a one-line change');
    assert.ok(source.includes("const JQ_OVERLAY_SLOT_CANDIDATES = ['shell.overlay', 'shell.bottom']"),
      'the drawer chain is one ordered list');
    assert.equal(source.includes('const JQ_CHIP_SLOT '), false, 'the old single-slot constant is gone');
    assert.equal(source.includes('JQ_OVERLAY_FALLBACK_SLOT'), false, 'the old drawer fallback constant is gone');
    assert.ok(source.includes('slotAttempts.push({ slot, ok: true, reason: \'accepted\' })'), 'every accepted attempt is recorded');
    assert.ok(source.includes('slotAttempts.push({ slot, ok: false, reason: \'inject-threw:\''), 'every refused attempt is recorded');
  });
});

describe('client bundle: the 编队版本 card (v3.5.0)', () => {
  /** A `/api/w2m/target` snapshot with (or without) the versions block under test. */
  function versionSnapshot(versions) {
    return {
      session_id: 'sess-drift',
      selected: { machine_id: null, name: null, selected_at: null, online: null, stale: false },
      machines: [],
      fleet: { ok: true, error: null, online: 2, total: 3, excluded: 1, rabbit_time: null },
      ...(versions === undefined ? {} : { versions }),
      host: { local_machine_name: null, detail_unavailable: false },
      relays: null,
    };
  }

  /** The block a 3.5.0 host sends when one machine is behind and one cannot report its version. */
  function driftVersions() {
    return {
      supported_min: '3.5.0',
      distribution: { '3.5.0': 2, '3.4.5': 1 },
      outdated: [{ machine_id: 'win-old', version: '3.4.5' }],
      unknown: [{ machine_id: 'mac-unknown' }],
      all_current: false,
    };
  }

  /**
   * Mount one exported component with the hook-capable React stand-in and a fake fetch.
   *
   * Every request is recorded so a test can assert *which* route the card read; `settle()` runs the
   * effects (the read) and re-renders once the promise has landed.
   */
  function mountWith(options = {}) {
    const mountReact = makeMountReact();
    const requests = [];
    const respond = options.fetch ?? (async () => ({ ok: true, status: 200, json: async () => versionSnapshot(driftVersions()) }));
    const bundle = loadBundle({
      document: options.document,
      requireImpl: (specifier) => {
        if (specifier === 'react') return mountReact.React;
        throw new Error(`unexpected require(${specifier})`);
      },
      globals: {
        fetch: async (url, init) => {
          requests.push(String(url));
          return respond(String(url), init);
        },
        AbortController,
        ...(options.globals ?? {}),
      },
    });
    const t = bundle.exports.makeTranslator(() => undefined);
    const handle = mountReact.mount(bundle.exports[options.component ?? 'FleetVersionsCard'], {
      t,
      sessionId: options.sessionId ?? 'sess-drift',
    });
    const settle = async (rounds = 1) => {
      for (let round = 0; round < rounds; round += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        handle.rerender();
      }
    };
    return { bundle, handle, requests, t, settle };
  }

  it('renders inside the operation panel actions section, next to the fleet target control', async () => {
    const capabilityResponse = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, capability: null }) });
    const targetResponse = async () => ({ ok: true, status: 200, json: async () => versionSnapshot(driftVersions()) });
    const { handle, requests, settle } = mountWith({
      component: 'OpsActionsSection',
      fetch: async (url) => (url.startsWith('/api/w2m/capability') ? capabilityResponse() : targetResponse()),
    });
    await settle(3);

    const cards = findBy(handle.tree, (node) => node.props?.['data-w2m-fleet-version-card'] === 'true');
    assert.equal(cards.length, 1, 'the card is rendered in the actions section, not as a new panel');
    assert.ok(requests.some((url) => url.startsWith('/api/w2m/target')), 'it reads the same target snapshot as the target control');

    const text = collectText(handle.tree).join('\n');
    assert.ok(text.includes('编队版本'), 'the card title is the Chinese default');
    assert.ok(text.includes('最低支持版本: 3.5.0'), 'the supported minimum is rendered');
    const rows = findBy(handle.tree, (node) => node.props?.['data-w2m-version-row'] !== undefined);
    assert.deepEqual(rows.map((node) => node.props['data-w2m-version-row']), ['3.5.0', '3.4.5'],
      'the stock distribution keeps the host order, newest first');
    assert.ok(text.includes('3.5.0 × 2') && text.includes('3.4.5 × 1'), 'each distribution row is version × count');
    const outdated = findBy(handle.tree, (node) => node.props?.['data-w2m-version-outdated'] === 'true');
    assert.equal(outdated.length, 1, 'the outdated machine is listed');
    assert.ok(collectText(outdated[0]).join('').includes('win-old @ 3.4.5'), 'the outdated row is machine_id @ version');
    const unknown = findBy(handle.tree, (node) => node.props?.['data-w2m-version-unknown'] === 'true');
    assert.equal(unknown.length, 1, 'the unknown-version machine is listed');
    assert.ok(collectText(unknown[0]).join('').includes('mac-unknown'));
    assert.equal(findBy(handle.tree, (node) => node.props?.['data-w2m-version-all-current'] === 'true').length, 0,
      'a drifting fleet does not show the all-current badge');

    // The refresh button re-reads the snapshot; the card is mounted, not polled, so this is the only
    // way the operator can ask again without leaving the tab.
    const readsBefore = requests.filter((url) => url.startsWith('/api/w2m/target')).length;
    findBy(handle.tree, (node) => node.props?.['data-w2m-version-refresh'] === 'true')[0].props.onClick();
    await settle();
    assert.equal(requests.filter((url) => url.startsWith('/api/w2m/target')).length, readsBefore + 1,
      'the refresh button re-fetches the target snapshot');
  });

  it('is mounted in the operation panel actions tab, with no new sidebar slot', () => {
    const source = readFileSync(BUNDLE_PATH, 'utf8');
    assert.ok(source.includes('function FleetVersionsCard('), 'the card exists');
    assert.ok(source.includes('function OpsActionsSection('), 'the section that owns it');
    const start = source.indexOf('function OpsActionsSection(');
    const end = source.indexOf('function FleetVersionsCard(', start);
    assert.ok(end > start, 'the card is declared after the section body');
    const section = source.slice(start, end);
    assert.ok(section.includes('h(FleetVersionsCard,'), 'the actions section renders the card');
    assert.ok(section.includes('h(TargetSelect,'), 'next to the fleet target control reading the same snapshot');
    assert.ok(source.includes("['actions', '操作入口']"), 'the operation-panel tab that shows the section');
    assert.ok(source.includes('h(OpsActionsSection, { t, sessionId })'), 'the panel body switches to that section');
    assert.equal(source.includes("id: 'w2m-fleet-versions'"), false, 'no extra sidebar entry was added for it');
  });

  it('an all-current fleet hides the outdated block and shows the badge', async () => {
    const { handle, settle } = mountWith({
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => versionSnapshot({
          supported_min: '3.5.0',
          distribution: { '3.5.0': 3 },
          outdated: [],
          unknown: [],
          all_current: true,
        }),
      }),
    });
    await settle();
    assert.equal(findBy(handle.tree, (node) => node.props?.['data-w2m-version-all-current'] === 'true').length, 1,
      'the all-current badge is shown');
    assert.equal(findBy(handle.tree, (node) => node.props?.['data-w2m-version-outdated'] === 'true').length, 0);
    const text = collectText(handle.tree).join('\n');
    assert.ok(!text.includes('落后机器'), 'the whole outdated block is hidden, not just its rows');
    assert.ok(text.includes('3.5.0 × 3'), 'the distribution is still rendered');
  });

  it('renders the neutral unavailable state for an older host or a failed read, without throwing', async () => {
    // ① a 2xx snapshot from a host that predates the versions block
    const older = mountWith({
      fetch: async () => ({ ok: true, status: 200, json: async () => versionSnapshot(undefined) }),
    });
    await older.settle();
    const olderCard = findBy(older.handle.tree, (node) => node.props?.['data-w2m-fleet-version-card'] === 'true');
    assert.equal(olderCard.length, 1, 'the card still renders');
    assert.equal(olderCard[0].props['data-w2m-version-state'], 'unavailable');
    assert.ok(collectText(older.handle.tree).join('\n').includes('版本信息未知'));
    assert.equal(findBy(older.handle.tree, (node) => node.props?.['data-w2m-version-copy'] === 'true').length, 0,
      'nothing honest to copy is offered without a block');

    // ② the route is absent on the host (404), which is how an older host answers
    const missing = mountWith({
      fetch: async () => ({ ok: false, status: 404, json: async () => ({ ok: false, error: 'not found' }) }),
    });
    await missing.settle();
    assert.equal(findBy(missing.handle.tree, (node) => node.props?.['data-w2m-fleet-version-card'] === 'true')[0]
      .props['data-w2m-version-state'], 'unavailable');

    // ③ the fetch itself fails (host/relay down): a value, not an exception
    const failed = mountWith({
      fetch: async () => { throw new Error('host down'); },
    });
    await failed.settle();
    assert.equal(findBy(failed.handle.tree, (node) => node.props?.['data-w2m-fleet-version-card'] === 'true')[0]
      .props['data-w2m-version-state'], 'unavailable');

    // ④ the host answered, but its own roster read failed: the empty block it still sends must not
    //    be presented as a drift-free fleet.
    const unreadable = mountWith({
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ...versionSnapshot({ supported_min: '3.5.0', distribution: {}, outdated: [], unknown: [], all_current: false }),
          fleet: { ok: false, error: 'the fleet could not be read', online: 0, total: 0, excluded: 0, rabbit_time: null },
        }),
      }),
    });
    await unreadable.settle();
    assert.equal(findBy(unreadable.handle.tree, (node) => node.props?.['data-w2m-fleet-version-card'] === 'true')[0]
      .props['data-w2m-version-state'], 'unavailable', 'an unreadable roster is "unknown", never "no outdated machines"');
  });

  it('copies the upgrade guidance through the clipboard and shows the copied state', async () => {
    const writes = [];
    const { handle, settle } = mountWith({
      globals: {
        navigator: { clipboard: { writeText: async (text) => { writes.push(text); } } },
      },
    });
    await settle();
    const copyButton = findBy(handle.tree, (node) => node.props?.['data-w2m-version-copy'] === 'true')[0];
    assert.ok(copyButton !== undefined, 'the copy button is rendered');
    assert.equal(collectText(copyButton).join(''), '一键复制升级指引');
    copyButton.props.onClick();
    await settle();
    assert.equal(writes.length, 1, 'the clipboard received the guidance exactly once');
    const guidance = writes[0];
    assert.ok(guidance.includes('升级到 @twinsearth/w2m-dsh-plugin@3.5.0'), 'the guidance names the target version');
    assert.ok(guidance.includes('npm i -g @twinsearth/w2m-dsh-plugin@3.5.0'), 'the npm command is in the guidance');
    assert.ok(guidance.includes('- win-old @ 3.4.5'), 'the outdated machine is named with its version');
    assert.ok(guidance.includes('- mac-unknown'), 'the unknown machine is named');
    const copiedButton = findBy(handle.tree, (node) => node.props?.['data-w2m-version-copy'] === 'true')[0];
    assert.equal(copiedButton.props['data-copied'], 'true', 'the copied state is visible');
    assert.equal(collectText(copiedButton).join(''), '已复制');
  });

  it('falls back to document.execCommand and is a safe no-op with no clipboard at all', async () => {
    // ① legacy path: navigator.clipboard is absent but the document can still copy
    let copyCalls = 0;
    let appended = 0;
    const legacyDocument = {
      body: { appendChild: () => { appended += 1; }, removeChild: () => {} },
      createElement: () => ({ style: {}, select: () => {}, value: '' }),
      execCommand: (command) => { copyCalls += 1; return command === 'copy'; },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const legacy = mountWith({ document: legacyDocument });
    await legacy.settle();
    findBy(legacy.handle.tree, (node) => node.props?.['data-w2m-version-copy'] === 'true')[0].props.onClick();
    await legacy.settle();
    assert.equal(copyCalls, 1, 'the legacy path ran exactly once');
    assert.equal(appended, 1, 'the textarea was attached for execCommand');
    assert.equal(findBy(legacy.handle.tree, (node) => node.props?.['data-w2m-version-copy'] === 'true')[0]
      .props['data-copied'], 'true');

    // ② headless: no navigator, no document body, no execCommand — no throw and no false claim
    const headlessDocument = {
      createElement: () => ({ style: {} }),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const headless = mountWith({ document: headlessDocument });
    await headless.settle();
    const headlessCopy = findBy(headless.handle.tree, (node) => node.props?.['data-w2m-version-copy'] === 'true')[0];
    assert.doesNotThrow(() => headlessCopy.props.onClick());
    await headless.settle();
    const after = findBy(headless.handle.tree, (node) => node.props?.['data-w2m-version-copy'] === 'true')[0];
    assert.equal(after.props['data-copied'], 'false', 'a headless page never claims a copy it did not make');
    assert.equal(collectText(after).join(''), '一键复制升级指引');
  });

  it('registers the panel.fleet.version.* strings in both dictionaries', () => {
    const { exports } = loadBundle();
    const registry = makeRegistry();
    const locale = makeLocale();
    const ctx = makeStrictContext({ inject: [...exports.inject], services: { slots: registry, locale } });
    exports.apply(ctx);
    const dictionary = locale.registered.get('w2m.target');
    assert.ok(dictionary !== undefined, 'the dictionaries reach the locale service');
    const suffixes = [
      'title', 'supportedMin', 'distribution', 'outdated', 'unknown', 'allCurrent',
      'refresh', 'copyGuidance', 'copied', 'unavailable', 'noOutdated', 'guidanceTitle',
    ];
    for (const suffix of suffixes) {
      const key = `panel.fleet.version.${suffix}`;
      assert.equal(typeof dictionary.zh[key], 'string', `the zh dictionary has ${key}`);
      assert.equal(typeof dictionary.en[key], 'string', `the en dictionary has ${key}`);
      assert.notEqual(dictionary.zh[key].trim(), '', `the zh value for ${key} is not empty`);
      assert.notEqual(dictionary.en[key].trim(), '', `the en value for ${key} is not empty`);
    }
    assert.equal(dictionary.zh['panel.fleet.version.title'], '编队版本', 'Chinese is the default');
    assert.equal(dictionary.en['panel.fleet.version.title'], 'Fleet versions');
    assert.notEqual(dictionary.zh['panel.fleet.version.unavailable'], dictionary.en['panel.fleet.version.unavailable'],
      'the unavailable copy is translated, not copied');
  });

  it('normalizes a partial block defensively and refuses to build guidance from an unusable one', () => {
    const { exports } = loadBundle();
    const block = exports.fleetVersionBlock({
      versions: {
        supported_min: '3.5.0',
        distribution: { '3.5.0': 2, '': 1, '3.4.5': 'x' },
        outdated: [{ machine_id: 'win-old', version: '3.4.5' }, { machine_id: '', version: '3.4.0' }],
        unknown: [{ machine_id: 'mac-unknown' }, null],
        all_current: false,
      },
    });
    assert.deepEqual(JSON.parse(JSON.stringify(block)), {
      supported_min: '3.5.0',
      distribution: [{ version: '3.5.0', count: 2 }],
      outdated: [{ machine_id: 'win-old', version: '3.4.5' }],
      unknown: [{ machine_id: 'mac-unknown' }],
      all_current: false,
    }, 'unnamed machines and non-numeric counts are dropped, not guessed at');
    assert.equal(exports.fleetVersionBlock(null), null);
    assert.equal(exports.fleetVersionBlock(undefined), null);
    assert.equal(exports.fleetVersionBlock({}), null, 'a host without the block is unavailable');
    assert.equal(exports.fleetVersionBlock({ versions: null }), null);
    assert.equal(exports.fleetVersionBlock({ versions: { distribution: {} } }), null,
      'no supported_min means no comparison, so the block is unusable');
    assert.equal(exports.buildVersionGuidance(null, exports.makeTranslator(() => undefined)), '');
    assert.equal(exports.buildVersionGuidance({ supported_min: '' }, exports.makeTranslator(() => undefined)), '');
  });
});

// ---------------------------------------------------------------------------------------------
// The decision-center UX (v3.6.1): session names instead of ids, humanized option labels
// ---------------------------------------------------------------------------------------------

describe('client bundle: the decision inbox names sessions and humanizes option labels (v3.6.1)', () => {
  it('shows a session title, keeps the raw id in the tooltip, and uses the documented fallback', () => {
    const { exports } = loadBundle();
    const titled = JSON.parse(JSON.stringify(exports.dcSessionView({
      sessionId: 'session-0123456789abcdef',
      sessionTitle: '修复队列并发',
    })));
    assert.deepEqual(titled, {
      name: '修复队列并发',
      raw: 'session-0123456789abcdef',
      titleAttr: 'session-0123456789abcdef',
      fallback: false,
    });
    const anonymous = JSON.parse(JSON.stringify(exports.dcSessionView({ sessionId: 'session-0123456789abcdef' })));
    assert.equal(anonymous.name, '未命名会话 · 尾 abcdef', 'a resolvable-but-untitled session gets the friendly tail, not the id');
    assert.equal(anonymous.raw, 'session-0123456789abcdef', 'the raw id survives for the tooltip/debug attribute');
    assert.equal(anonymous.fallback, true);
    const absent = JSON.parse(JSON.stringify(exports.dcSessionView({})));
    assert.equal(absent.name, '未命名会话', 'no id at all is still a sentence, not an empty string');
    assert.equal(absent.raw, '');
    const unknown = JSON.parse(JSON.stringify(exports.dcSessionView({ sessionId: 'unknown' })));
    assert.equal(unknown.name, '未命名会话');
    assert.equal(unknown.titleAttr, '', 'a placeholder id is never promoted to a tooltip');
    const external = JSON.parse(JSON.stringify(exports.dcSessionView({ sessionId: 'external', sessionTitle: '外部生产者' })));
    assert.equal(external.name, '外部生产者', 'a title hint wins even for a synthetic source id');

    const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    assert.ok(source.includes('dcSessionView'), 'the drawer renders through the shared view helper');
    assert.ok(source.includes('title: session.titleAttr'), 'the raw id rides the meta tooltip');
    assert.ok(source.includes("'data-w2m-dc-session-id'"), 'the raw id stays copyable for debugging');
    assert.ok(source.includes('store.sessionNameFor(state.sessionId)'), 'the session chip shows the name');
    assert.equal(source.includes("'会话 ' + String(ticket.source.sessionId).slice(0, 18)"), false, 'the raw id is gone from the primary meta text');
    assert.equal(source.includes("'只看会话：' + String(state.sessionId ?? '').slice(0, 18)"), false, 'the chip no longer prints a sliced id');
    assert.equal(source.includes('String(entry.sessionId).slice(0, 10)'), false, 'the quota footer no longer prints ids');
  });

  it('renders the humanized label with rawLabel only in the tooltip and a provenance marker', () => {
    const { exports } = loadBundle();
    const ai = JSON.parse(JSON.stringify(exports.dcOptionView(
      { value: 'fix', label: '继续修复', rawLabel: '是否继续修复队列并发呢？' },
      { optionsHumanized: { mode: 'ai' } },
    )));
    assert.deepEqual(ai, { label: '继续修复', rawLabel: '是否继续修复队列并发呢？', source: 'ai' });
    const rules = JSON.parse(JSON.stringify(exports.dcOptionView(
      { value: 'fix', label: '继续修复', rawLabel: '是否继续修复队列并发呢？' },
      { optionsHumanized: { mode: 'rules' } },
    )));
    assert.equal(rules.source, 'rules');
    const raw = JSON.parse(JSON.stringify(exports.dcOptionView({ value: 'fix', label: '继续修复' }, { optionsHumanized: { mode: 'ai' } })));
    assert.equal(raw.rawLabel, '', 'no tooltip when the label was never rewritten');
    assert.equal(raw.source, 'raw', 'a label identical to its raw text is not claimed as AI output');
    const identical = JSON.parse(JSON.stringify(exports.dcOptionView({ value: 'fix', label: '继续', rawLabel: '继续' }, { optionsHumanized: { mode: 'ai' } })));
    assert.equal(identical.rawLabel, '');
    assert.equal(identical.source, 'raw');

    const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    assert.ok(source.includes("'data-w2m-dc-option-source': view.source"), 'each option button carries its provenance');
    assert.ok(source.includes("title: view.rawLabel === '' ? view.label : '原选项：' + view.rawLabel"), 'the tooltip only appears when the raw text differs');
    assert.ok(source.includes('调用智能优化'), 'the per-ticket manual humanizer button exists');
    assert.ok(source.includes("DC_PREFIX + '/humanize-options'"), 'it POSTs the exact static route the host registers');
    assert.ok(source.includes('humanizeBtn.addEventListener'), 'the button is wired');
    assert.ok(source.includes('disabled: busy'), 'the manual run is disabled while another action is running');
    assert.ok(source.includes("'智能优化失败，可稍后重试：'"), 'a failed run gives retry guidance');
  });

  it('POSTs the ticket id, refreshes the inbox, and keeps the action disabled while running', async () => {
    const calls = [];
    let failing = false;
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).includes('/humanize-options')) {
        if (failing) return { ok: false, status: 409, async json() { return { ok: false, reason: 'ai-not-configured' }; } };
        return { ok: true, status: 200, async json() { return { ok: true, mode: 'ai', ticket: { id: 'dec_1' } }; } };
      }
      return { ok: true, status: 200, async json() { return { ok: true, items: [], counts: {} }; } };
    };
    const bundle = loadBundle({ globals: { fetch: fetchImpl } });
    assert.equal(typeof bundle.exports.createW2mDecisionStore, 'function', 'the store is exposed for the browser-less test');
    const store = bundle.exports.createW2mDecisionStore();
    const running = store.humanizeOptions({ id: 'dec_1' });
    assert.equal(store.state.busy, 'humanize:dec_1', 'the ticket owns the busy slot while the model runs');
    const out = await running;
    assert.equal(out.mode, 'ai');
    assert.equal(store.state.busy, '');
    assert.equal(store.state.status, '选项已智能优化');
    const humanizeCall = calls.find((entry) => entry.url.endsWith('/humanize-options'));
    assert.ok(humanizeCall !== undefined, 'the manual route was called');
    assert.equal(humanizeCall.init.method, 'POST');
    assert.equal(humanizeCall.init.credentials, 'same-origin', 'the host fence is the same-origin cookie');
    assert.deepEqual(JSON.parse(humanizeCall.init.body), { id: 'dec_1', by: 'w2m-ui' });
    assert.ok(calls.some((entry) => entry.url.includes('includeArchived=1')), 'the inbox is refreshed after a successful run');

    failing = true;
    calls.length = 0;
    const failed = await store.humanizeOptions({ id: 'dec_2' });
    assert.equal(failed, null);
    assert.match(store.state.status, /可稍后重试/u);
    assert.equal(store.state.busy, '', 'a failure releases the busy slot so the operator can retry');
    assert.equal(store.state.error, '', 'a humanizer failure is guidance, not a red inbox outage');
    assert.ok(calls.some((entry) => entry.url.includes('includeArchived=1')), 'a failed run still refreshes (rules may have landed)');
  });
});

// ---------------------------------------------------------------------------------------------
// v3.5.6/B1 + v3.5.7: four surface probes and conditional registration
// ---------------------------------------------------------------------------------------------
//
// Every remaining UI row that owns a surface answers a cheap `/health`: gpw, desktop, journal
// (chip + overlay + sidebar fallback) and decisions (the floating inbox). These tests drive the
// probe with an injected fetch and a fake slot registry, so the contract -- 2xx means mounted;
// 401/403 and every other status are an authoritative "no"; only a timeout/transport error leaves
// the question open; and the legacy always-register fallback happens only when nothing answered at
// all -- is measured rather than described.

const HEALTH = {
  gpw: '/api/w2m/gpw/health',
  desktop: '/api/w2m/desktop/health',
  journal: '/api/w2m/composer/journal/health',
  decisions: '/api/w2m/decisions/health',
  teamAgent: '/api/w2m/team-agent/health',
};

/** Every surface key, in the order the book declares them. */
const SURFACES = ['gpw', 'desktop', 'journal', 'decisions', 'teamAgent'];

/** A minimal fetch answer: the bundle only reads `ok`, `status` and `json()`. */
const answer = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** vm-realm values have that realm's prototypes; compare their plain data shape. */
const plain = (value) => JSON.parse(JSON.stringify(value));

/** The error the probe classifies as a timeout (the abort path) or as a transport failure. */
const stalled = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

describe('v3.5.7: the surface probe contract', () => {
  it('answers available only on 2xx, and treats 401/403 and every other status as a definitive no', async () => {
    const { exports } = loadBundle({ globals: { AbortController, setTimeout, clearTimeout } });
    const probe = await exports.probeW2mSurfaces(async (url) => {
      if (url === HEALTH.gpw) return answer(200, { ok: true });
      if (url === HEALTH.desktop) return answer(204);
      if (url === HEALTH.journal) return answer(401);
      throw new Error('connection reset');
    });
    assert.deepEqual(plain(probe.available), { gpw: true, desktop: true, journal: false, decisions: false, teamAgent: false });
    assert.equal(probe.reasons.gpw, 'ok');
    assert.equal(probe.reasons.desktop, 'ok', '204 is a 2xx answer: mounted and nothing to say');
    assert.equal(probe.reasons.journal, 'unauthorized', '401 is a definitive no: the fence answered before routing');
    assert.equal(probe.reasons.decisions, 'network-error');
    assert.equal(probe.ok, true);
    assert.equal(probe.fallback, false, 'http answers are authoritative even when one probe never answered');
    assert.equal(probe.definite, true, 'one answered row is enough to decide; the unanswered row is named in reasons');
    assert.equal(probe.probeBlocked, false);
    assert.equal(typeof probe.probedAt, 'string');
  });

  it('reports a timeout as unavailable and non-definitive, inside the one budget', async () => {
    const { exports } = loadBundle({ globals: { AbortController, setTimeout, clearTimeout } });
    // A fetch that never answers on its own and rejects only because the probe's controller aborted it:
    // that is the only way the timeout reason can be observed instead of hanging the suite.
    const stalling = (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(stalled()), { once: true });
    });
    const probe = await exports.probeW2mSurface('gpw', stalling, 5);
    assert.deepEqual(plain(probe), { available: false, reason: 'timeout', definite: false });
  });

  it('publishes probeBlocked for an all-401 host and fallback only for an all-timeout one', async () => {
    const { exports } = loadBundle({ globals: { AbortController, setTimeout, clearTimeout } });
    const blocked = await exports.probeW2mSurfaces(async () => answer(401));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.fallback, false, 'an all-401 host answered every probe');
    assert.equal(blocked.definite, true);
    assert.equal(blocked.probeBlocked, true);
    assert.deepEqual(plain(Object.values(blocked.reasons)), Array(SURFACES.length).fill('unauthorized'));
    const legacy = await exports.probeW2mSurfaces(async () => { throw stalled(); });
    assert.equal(legacy.fallback, true, 'nothing answered: keep the pre-v3.5.6 always-register behaviour');
    assert.equal(legacy.definite, false);
    assert.equal(legacy.probeBlocked, false, 'a timeout is not an auth answer');
  });
});

describe('v3.5.7: the surface book owns every UI row', () => {
  /** A fake DOM node, deep enough for the decision inbox to mount and be removed again. */
  function makeNode(tagName = 'div') {
    const node = {
      tagName: String(tagName).toUpperCase(),
      children: [],
      dataset: {},
      style: {},
      className: '',
      textContent: '',
      value: '',
      title: '',
      hidden: false,
      disabled: false,
      removed: false,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      append(...items) { node.children.push(...items); },
      appendChild(item) { node.children.push(item); return item; },
      replaceChildren(...items) { node.children = items; },
      addEventListener(type, listener) {
        const list = node.listeners.get(type) ?? [];
        list.push(listener);
        node.listeners.set(type, list);
      },
      dispatch(type, event = {}) {
        for (const listener of [...(node.listeners.get(type) ?? [])]) listener(event);
      },
      attributes: new Map(),
      listeners: new Map(),
      removeEventListener() {},
      setAttribute(name, value) { node.attributes.set(name, String(value)); },
      getAttribute(name) { return node.attributes.has(name) ? node.attributes.get(name) : null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      remove() { node.removed = true; },
      get lastChild() { return node.children[node.children.length - 1] ?? node; },
    };
    return node;
  }

  /** Depth-first search through the fake DOM. */
  function findNode(root, predicate) {
    if (root === null || typeof root !== 'object') return null;
    if (predicate(root)) return root;
    for (const child of root.children ?? []) {
      const found = findNode(child, predicate);
      if (found !== null) return found;
    }
    return null;
  }

  /** The bundle's fake document plus a body: the decision inbox mounts DOM nodes, not slot entries. */
  function surfaceDocument() {
    const document = makeFakeDocument();
    document.body = makeNode('body');
    document.createElement = (tagName) => makeNode(tagName);
    document.createTextNode = (text) => ({ textContent: String(text) });
    return document;
  }

  /** Load the bundle with a mutable health answer and a driveable visibility listener. */
  function mountSurfaces(initial, options = {}) {
    const state = { ...initial };
    const calls = [];
    const hostFetch = async (url) => {
      const key = Object.keys(HEALTH).find((name) => HEALTH[name] === url);
      if (key === undefined) return answer(404);
      calls.push(key);
      const mode = state[key];
      if (mode === 'timeout') throw stalled();
      if (mode === 'unauthorized') return answer(401);
      return mode === true ? answer(200, { ok: true }) : answer(404);
    };
    const bundle = loadBundle({
      document: surfaceDocument(),
      // A no-op interval: the poll must be installable so the visibility listener (the path these tests
      // drive) is registered, but nothing should actually fire on a 30 s timer inside a test.
      globals: { fetch: hostFetch, AbortController, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {} },
    });
    const listeners = new Map();
    bundle.window.addEventListener = (type, listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    };
    bundle.window.removeEventListener = () => {};
    const registry = makeRegistry();
    const baseCtx = {
      slots: registry,
      effect: (callback) => callback(),
      get: (name) => options.services?.[name],
    };
    bundle.exports.apply({ ...baseCtx, ...(options.context ?? {}) });
    // Only the *sidebar* entry is a surface: the settings sections reuse the same ids (`w2m-gpw`,
    // `w2m-remote-view`) on purpose and stay registered so a disabled row remains discoverable.
    const ids = () => registry.registered.filter((entry) => entry.options.name === 'sidebar.panellist').map((entry) => entry.options.id);
    const mainKeys = () => registry.registered.filter((entry) => entry.options.name === 'main').map((entry) => entry.options.key);
    const journalSlots = () => registry.registered.filter((entry) => entry.options.id === 'w2m-queue-journal').map((entry) => entry.options.name);
    const badges = () => bundle.document.body.children.filter((node) => node.className === 'w2mDcBadge' && node.removed !== true);
    const teamAgentCards = () => bundle.document.body.children.filter((node) => node.className === 'w2mTaFloat' && node.removed !== true);
    const reprobe = async () => {
      for (const listener of listeners.get('visibilitychange') ?? []) listener();
      await settleW2mSurfaces();
    };
    const diag = () => plain(bundle.window.__W2M_SURFACES__);
    return { bundle, registry, ids, mainKeys, journalSlots, badges, teamAgentCards, reprobe, calls, state, diag };
  }

  it('mounts exactly the gpw entries when only the gpw row answers', async () => {
    const host = mountSurfaces({ gpw: true, desktop: false, journal: false, decisions: false });
    await settleW2mSurfaces();
    assert.deepEqual(host.ids(), [], 'the operations panel is not pinned to the left sidebar by default');
    assert.deepEqual(host.mainKeys(), ['w2m-gpw']);
    assert.deepEqual(host.journalSlots(), [], 'a disabled journal row registers no chip, overlay or fallback');
    assert.deepEqual(host.badges(), [], 'a disabled decision row mounts no inbox');
    assert.equal(host.diag().fallback, false);
  });

  it('registers the GPW sidebar row only when the operator has opted in', () => {
    const bundle = loadBundle();
    const registry = makeRegistry();
    bundle.window.localStorage = {
      getItem: (key) => (key === 'w2m.gpw.sidebar.pinned' ? '1' : null),
      setItem: () => {},
    };
    bundle.exports.apply({ slots: registry, effect: (callback) => callback(), get: () => undefined });
    const rows = registry.registered.filter((entry) => entry.options.name === 'sidebar.panellist'
      && entry.options.id === 'w2m-gpw');
    assert.equal(rows.length, 1, 'the opt-in preference mounts exactly one row');
    assert.equal(rows[0].options.label(), '', 'the component draws the only label');
  });

  it('mounts exactly the desktop entries when only the desktop row answers', async () => {
    const host = mountSurfaces({ gpw: false, desktop: true, journal: false, decisions: false });
    await settleW2mSurfaces();
    assert.deepEqual(host.ids(), ['w2m-remote-view']);
    assert.deepEqual(host.mainKeys(), ['w2m-remote-view']);
    assert.deepEqual(host.journalSlots(), []);
    assert.deepEqual(host.badges(), []);
  });

  it('mounts the queue-journal module only while its row answers', async () => {
    const host = mountSurfaces({ gpw: false, desktop: false, journal: true, decisions: false });
    await settleW2mSurfaces();
    assert.deepEqual(host.journalSlots(), ['conversation.input.left', 'shell.overlay'], 'the chip and the drawer are the module');
    assert.deepEqual(host.ids(), [], 'the journal chip is a slot entry, not a sidebar surface');
    assert.equal(host.diag().available.journal, true);
    assert.equal(host.bundle.window.__W2M_QUEUE_JOURNAL__?.status, 'slotted');
    host.state.journal = false;
    await host.reprobe();
    assert.deepEqual(host.journalSlots(), [], 'the module is disposed with its row');
  });

  it('mounts the decision inbox only while its row answers', async () => {
    const host = mountSurfaces({ gpw: false, desktop: false, journal: false, decisions: true });
    await settleW2mSurfaces();
    assert.equal(host.badges().length, 1, 'the inbox badge is in the page');
    assert.equal(host.diag().available.decisions, true);
    host.state.decisions = false;
    await host.reprobe();
    assert.equal(host.badges().length, 0, 'the disposer removes the badge when the row goes away');
  });

  it('shows the TeamAgent novice floating window only while its row answers', async () => {
    const host = mountSurfaces({ gpw: false, desktop: false, journal: false, decisions: false, teamAgent: true });
    await settleW2mSurfaces();
    assert.equal(host.teamAgentCards().length, 1, 'the novice guide floats over the page');
    assert.equal(host.teamAgentCards()[0].style.display, 'block');
    assert.equal(host.diag().available.teamAgent, true);
    host.state.teamAgent = false;
    await host.reprobe();
    assert.equal(host.teamAgentCards().length, 0, 'disabling dsh-team-agent retracts the floating window');
  });

  it('closes the TeamAgent floating guide locally and shows it again after a fresh mount', async () => {
    const host = mountSurfaces({ gpw: false, desktop: false, journal: false, decisions: false, teamAgent: true });
    await settleW2mSurfaces();
    const card = host.teamAgentCards()[0];
    assert.equal(card.style.display, 'block');
    const close = findNode(card, (node) => node.className === 'w2mTaFloatClose');
    assert.ok(close, 'the floating guide has a close button');
    assert.equal(close.getAttribute('aria-label'), '关闭 TeamAgent 引导');
    close.dispatch('click');
    assert.equal(card.style.display, 'none', 'closing hides the guide for this mount');
    assert.equal(host.teamAgentCards().length, 1, 'closing does not unmount the surface');
    assert.equal(host.diag().available.teamAgent, true);
    host.state.teamAgent = false;
    await host.reprobe();
    host.state.teamAgent = true;
    await host.reprobe();
    assert.equal(host.teamAgentCards().length, 1);
    assert.equal(host.teamAgentCards()[0].style.display, 'block', 'a restart (fresh mount) shows the guide again');
  });

  it('adds TeamAgent /sop presets to the DSH command list while its row answers', async () => {
    const contributions = new Map();
    const drafts = [];
    let focused = 0;
    const commandUi = {
      register(contribution) {
        contributions.set(contribution.name, contribution);
        return () => { contributions.delete(contribution.name); };
      },
    };
    const sessions = {
      binding: (sessionId) => (sessionId === 'sess-1' ? { ctx: { sessionId } } : undefined),
    };
    const conversation = {
      input: {
        for: (actx) => ({
          setDraft(text) { drafts.push({ actx, text }); },
          focus() { focused += 1; },
        }),
      },
    };
    const context = {
      get: (name) => ({ commandUi, sessions, conversation }[name]),
      inject(deps, callback) {
        if (deps.includes('commandUi')) {
          return callback({ commandUi, get: (name) => ({ commandUi, sessions, conversation }[name]) });
        }
        return undefined;
      },
    };
    const host = mountSurfaces(
      { gpw: false, desktop: false, journal: false, decisions: false, teamAgent: true },
      { context, services: { commandUi, sessions, conversation } },
    );
    await settleW2mSurfaces();
    assert.deepEqual([...contributions.keys()].sort(), ['sop backend', 'sop bugfix', 'sop frontend', 'sop product']);
    const backend = contributions.get('sop backend');
    assert.match(backend.description(), /\/sop backend/);
    backend.ui.run({ sessionId: 'sess-1' });
    assert.deepEqual(drafts, [{ actx: { sessionId: 'sess-1' }, text: '/sop backend ' }]);
    assert.equal(focused, 1);
    host.state.teamAgent = false;
    await host.reprobe();
    assert.equal(contributions.size, 0, 'disabling dsh-team-agent removes its command list entries');
  });

  it('hides every surface for an all-401 host and says the probe was blocked', async () => {
    const host = mountSurfaces(Object.fromEntries(SURFACES.map((key) => [key, 'unauthorized'])));
    await settleW2mSurfaces();
    assert.deepEqual(host.ids(), []);
    assert.deepEqual(host.mainKeys(), []);
    assert.deepEqual(host.journalSlots(), []);
    assert.deepEqual(host.badges(), []);
    const diag = host.diag();
    assert.equal(diag.ok, false);
    assert.equal(diag.fallback, false, 'all-401 is an authoritative answer, not a probe failure');
    assert.equal(diag.definite, true);
    assert.equal(diag.probeBlocked, true);
  });

  it('hides every surface for an all-404 host: the shipped disabled rows', async () => {
    const host = mountSurfaces(Object.fromEntries(SURFACES.map((key) => [key, false])));
    await settleW2mSurfaces();
    assert.deepEqual(host.ids(), []);
    assert.deepEqual(host.mainKeys(), []);
    assert.deepEqual(host.journalSlots(), []);
    assert.deepEqual(host.badges(), []);
    assert.equal(host.diag().fallback, false);
    assert.equal(host.diag().probeBlocked, false);
  });

  it('treats a mixed 401/404 host as authoritative too', async () => {
    const host = mountSurfaces({ gpw: 'unauthorized', desktop: false, journal: false, decisions: false });
    await settleW2mSurfaces();
    assert.deepEqual(host.ids(), []);
    assert.deepEqual(host.journalSlots(), []);
    assert.deepEqual(host.badges(), []);
    assert.equal(host.diag().fallback, false);
    assert.equal(host.diag().definite, true);
    assert.equal(host.diag().probeBlocked, false);
  });

  it('registers every legacy entry only when nothing answered at all', async () => {
    const host = mountSurfaces(Object.fromEntries(SURFACES.map((key) => [key, 'timeout'])));
    await settleW2mSurfaces();
    assert.ok(host.ids().includes('w2m-remote-view'), 'the desktop row must stay registered when the probe cannot decide');
    assert.equal(host.ids().includes('w2m-backup'), false, 'the removed backup surface must never come back');
    assert.ok(host.mainKeys().includes('w2m-gpw'), 'the GPW main page still stays reachable, but its sidebar row is opt-in');
    assert.equal(host.ids().includes('w2m-gpw'), false, 'the operations panel is not pinned by default, even in the fallback');
    assert.deepEqual(host.journalSlots(), ['conversation.input.left', 'shell.overlay'], 'the journal was unconditional before v3.5.7 too');
    assert.equal(host.badges().length, 1, 'and so was the inbox');
    const diag = host.diag();
    assert.equal(diag.fallback, true, 'the diagnostics say why the entries are unconditional');
    assert.equal(diag.definite, false);
    assert.equal(diag.probeBlocked, false);
  });

  it('enables a surface after load and disposes it again without duplicating an entry', async () => {
    const host = mountSurfaces({ gpw: false, desktop: false, journal: false, decisions: false });
    await settleW2mSurfaces();
    assert.deepEqual(host.ids(), []);
    host.state.desktop = true;
    host.state.journal = true;
    host.state.decisions = true;
    await host.reprobe();
    assert.deepEqual(host.ids(), ['w2m-remote-view'], 'the enabled desktop row appears on the left sidebar');
    assert.ok(host.mainKeys().includes('w2m-remote-view'), 'the enabled desktop page appears after a re-probe');
    assert.equal(host.journalSlots().filter((name) => name === 'conversation.input.left').length, 1);
    assert.equal(host.badges().length, 1);
    await host.reprobe();
    assert.deepEqual(host.ids(), ['w2m-remote-view'], 'a second re-probe duplicates nothing');
    assert.deepEqual(host.journalSlots(), ['conversation.input.left', 'shell.overlay'], 'one chip and one drawer, not four entries');
    assert.equal(host.badges().length, 1, 'one inbox, not two');
    host.state.desktop = false;
    host.state.journal = false;
    host.state.decisions = false;
    await host.reprobe();
    assert.deepEqual(host.ids(), [], 'the disposer removed the sidebar entry');
    assert.deepEqual(host.journalSlots(), []);
    assert.equal(host.badges().length, 0);
    assert.ok(host.calls.length >= 16, 'every re-probe asks all four rows');
  });
});

describe('client bundle: remote-view action controls', () => {
  const source = fs.readFileSync(BUNDLE_PATH, 'utf8');

  it('renders the P2P/Relay switch, the one-click punch entry, and the top-right status', () => {
    assert.match(source, /REMOTE_REPAIR_URL = '\/api\/w2m\/p2p-webrtc\/repair'/);
    assert.match(source, /const remoteMode = \(config\) =>/);
    assert.match(source, /const switchMode = async \(next\) =>/);
    assert.match(source, /const punchP2P = async \(\) =>/);
    assert.match(source, /'一键打通 P2P'/);
    assert.match(source, /P2P_PUNCH_ATTEMPTS = 3/);
    assert.match(source, /const p2pPunchAttempts = \(config\) =>/);
    assert.match(source, /config\?\.punch_attempts/);
    assert.match(source, /config\?\.punch_backoff_ms/);
    assert.match(source, /const punchAttemptsLimit = p2pPunchAttempts\(remoteConfig\)/);
    assert.match(source, /P2P_PUNCH_RETRYABLE = new Set\(\[[\s\S]*?'WEBRTC_SIGNAL_PEER_TIMEOUT'[\s\S]*?\]\)/u, 'a signalling timeout is retried instead of reported after one attempt');
    assert.match(source, /const waitMs = punchBackoffMs \* attempt/);
    assert.match(source, /data-w2m-remote-transport-warning/);
    assert.match(source, /transportWarning\.configured/);
    assert.match(source, /role: 'status'/);
    assert.match(source, /'aria-live': 'polite'/);
    assert.match(source, /'data-w2m-remote-status': status\.key/);
    assert.match(source, /label: '已连接'.*state-success-primary/s);
    assert.match(source, /label: '无法连接'.*state-error-primary/s);
    assert.match(source, /label: '待连接'.*label-secondary/s);
    assert.match(source, /switchMode\('p2p'\)/);
    assert.match(source, /switchMode\('relay'\)/);
    assert.match(source, /if \(!enabled \|\| !live \|\| session === null\) return undefined;/);
    assert.match(source, /const ready = enabled && session !== null && frame\?\.data_base64;/);
    assert.match(source, /const \[repairNote, setRepairNote\] = React\.useState\(null\);/);
    assert.match(source, /setRepairNote\(\{ tone: 'pending', text: '1\/4 检查 WebRTC provider 与共享 pool…' \}\);/);
    assert.match(source, /body\?\.provider\?\.source === 'auto'/);
    assert.match(source, /'P2P 已打通：'/);
    assert.match(source, /'WebRTC 未就绪：/);
    assert.match(source, /'一键打通 P2P'/);
    assert.match(source, /'data-w2m-remote-repair-note': repairNote\.tone/);
  });
});
