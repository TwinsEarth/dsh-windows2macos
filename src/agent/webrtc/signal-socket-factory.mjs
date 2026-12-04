/**
 * Signal WebSocket socket factory with proxy awareness.
 *
 * ## The 2026-12-04 failure
 *
 * On a machine where `dsh-2xray` installed a global undici `ProxyAgent` (`takeover=force`), the
 * signaling WebSocket failed with a `TypeError` / close 1006 against a relay that a plain RFC 6455
 * handshake reaches fine (`/health` 200, upgrade 101). The global dispatcher was the broken leg, not
 * the signal server.
 *
 * ## What this factory does
 *
 *  1. Inspect the effective global dispatcher and proxy environment for an active proxy.
 *  2. When a proxy is detected, build the signal socket on an independent **direct** dispatcher so the
 *     control plane does not inherit the proxy's CONNECT path. The user's global proxy setting and
 *     the xray configuration are never modified; this only chooses a dispatcher for this one socket.
 *  3. If no direct dispatcher can be obtained, refuse with a named `WEBRTC_SIGNAL_VIA_PROXY` code and
 *     a diagnostics hint (add the signal host to the proxy exemption list), instead of a bare
 *     `WebSocket error`.
 *  4. Record whether the socket went direct or via the global dispatcher, the redacted proxy URL and
 *     its source, so `diagnostics()` can answer "which path did the signaling socket take".
 *
 * There is no relay fallback for the data plane: this module only affects the one signal socket.
 */

/** Named proxy/socket refusals. */
export const SIGNAL_PROXY_CODE = Object.freeze({
  VIA_PROXY: 'WEBRTC_SIGNAL_VIA_PROXY',
  SOCKET_FAILED: 'WEBRTC_SIGNAL_SOCKET_FAILED',
});

const DISPATCHER_SYMBOLS = ['undici.globalDispatcher.1', 'undici.globalDispatcher.2'];

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];

/**
 * Read the current global undici dispatcher(s) the way `undici.getGlobalDispatcher()` registers
 * them. The symbol names are part of undici's public global registry, not an internal binding.
 * @returns {unknown[]}
 */
export function readGlobalDispatchers() {
  const out = [];
  for (const description of DISPATCHER_SYMBOLS) {
    const symbol = Symbol.for(description);
    const value = globalThis[symbol];
    if (value !== undefined && value !== null) out.push(value);
  }
  return out;
}

/**
 * Extract a proxy origin string from a dispatcher's public-ish fields. undici's `ProxyAgent` exposes
 * `proxy`/`origin`/`uri`; the shape varies between versions, so check the known fields without
 * assuming a private layout.
 * @param {unknown} dispatcher
 * @returns {string|null}
 */
function proxyOriginFromDispatcher(dispatcher) {
  if (dispatcher === null || typeof dispatcher !== 'object') return null;
  const candidates = [dispatcher.proxy, dispatcher.origin, dispatcher.uri, dispatcher.proxyUrl];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '') return candidate;
    if (candidate !== null && typeof candidate === 'object') {
      for (const field of ['origin', 'uri', 'proxyUrl', 'host']) {
        if (typeof candidate[field] === 'string' && candidate[field] !== '') return candidate[field];
      }
    }
  }
  return null;
}

/**
 * Redact credentials from a proxy URL for diagnostics. The proxy host/port stays; userinfo does not.
 * @param {string} raw
 * @returns {string}
 */
export function redactProxyUrl(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return '<unparseable-proxy-url>';
  }
}

/**
 * Decide whether an active proxy sits in front of outbound connections.
 *
 * @param {unknown[]} dispatchers
 * @param {Record<string,string|undefined>} env
 * @returns {{detected: boolean, proxyUrl: string|null, source: string|null}}
 */
export function detectProxy(dispatchers, env = process.env) {
  for (const dispatcher of dispatchers) {
    const name = dispatcher?.constructor?.name ?? '';
    const origin = proxyOriginFromDispatcher(dispatcher);
    if (name === 'ProxyAgent') {
      return { detected: true, proxyUrl: redactProxyUrl(origin) ?? '<proxy-agent>', source: 'global-dispatcher' };
    }
    if (origin !== null && /^(https?|socks5?):/i.test(origin)) {
      return { detected: true, proxyUrl: redactProxyUrl(origin), source: 'global-dispatcher' };
    }
  }
  for (const key of PROXY_ENV_KEYS) {
    const value = env?.[key];
    if (typeof value === 'string' && value !== '') {
      return { detected: true, proxyUrl: redactProxyUrl(value), source: `env:${key}` };
    }
  }
  return { detected: false, proxyUrl: null, source: null };
}

/**
 * Default undici loader. A dynamic import keeps the runtime dependency optional: the bare checkout
 * has no `undici` module, and a missing one degrades to the named `VIA_PROXY` refusal rather than a
 * hard crash.
 * @returns {Promise<object|null>}
 */
async function defaultLoadUndici() {
  try {
    const mod = await import('undici');
    return mod;
  } catch {
    return null;
  }
}

/**
 * @param {object} [options]
 * @param {Function} [options.WebSocketImpl]
 * @param {() => unknown[]} [options.dispatcherReader]
 * @param {object} [options.directDispatcher] An already-built direct dispatcher (test seam).
 * @param {() => Promise<object|null>} [options.loadUndici]
 * @param {Record<string,string|undefined>} [options.env]
 * @param {() => number} [options.now]
 */
export function createSignalSocketFactory({
  WebSocketImpl = globalThis.WebSocket,
  dispatcherReader = readGlobalDispatchers,
  directDispatcher = null,
  loadUndici = defaultLoadUndici,
  env = process.env,
  now = Date.now,
} = {}) {
  let resolvedDirect = directDispatcher;

  /**
   * Obtain a direct (non-proxy) dispatcher. Returns null when undici is unavailable and no
   * injected dispatcher was provided.
   * @returns {Promise<object|null>}
   */
  async function resolveDirectDispatcher() {
    if (resolvedDirect !== null && resolvedDirect !== undefined) return resolvedDirect;
    const mod = await loadUndici();
    if (mod === null || typeof mod.Agent !== 'function') return null;
    try {
      resolvedDirect = new mod.Agent({});
      return resolvedDirect;
    } catch {
      return null;
    }
  }

  /**
   * Create the signal socket. Resolves `{ok:true, socket, diagnostics}` or
   * `{ok:false, code, detail, diagnostics}`.
   * @param {string} url
   */
  async function create(url) {
    const proxy = detectProxy(dispatcherReader(), env);
    const baseDiagnostics = {
      checked_at: now(),
      proxy_detected: proxy.detected,
      proxy_url: proxy.proxyUrl,
      proxy_source: proxy.source,
    };

    if (!proxy.detected) {
      let socket;
      try {
        socket = new WebSocketImpl(url);
      } catch (error) {
        return {
          ok: false,
          code: SIGNAL_PROXY_CODE.SOCKET_FAILED,
          detail: error instanceof Error ? error.message : String(error),
          diagnostics: { ...baseDiagnostics, dispatcher: 'global', bypassed_proxy: false },
        };
      }
      return {
        ok: true,
        socket,
        diagnostics: { ...baseDiagnostics, dispatcher: 'global', bypassed_proxy: false },
      };
    }

    const direct = await resolveDirectDispatcher();
    if (direct === null) {
      return {
        ok: false,
        code: SIGNAL_PROXY_CODE.VIA_PROXY,
        detail: 'an active proxy dispatcher fronts the signal socket and no direct dispatcher is available; '
          + 'add the signal host to the proxy exemption (NO_PROXY) or install an undici Agent',
        diagnostics: {
          ...baseDiagnostics,
          dispatcher: 'blocked',
          bypassed_proxy: false,
          hint: `exclude the signal host from ${proxy.proxy_source ?? 'the proxy'} (${proxy.proxy_url ?? 'proxy'}), or configure a direct undici Agent`,
        },
      };
    }

    let socket;
    try {
      // undici's WebSocket accepts a per-connection `dispatcher`; this bypasses the global proxy
      // for this socket only. The global dispatcher itself is left untouched.
      socket = new WebSocketImpl(url, { dispatcher: direct });
    } catch (error) {
      return {
        ok: false,
        code: SIGNAL_PROXY_CODE.SOCKET_FAILED,
        detail: error instanceof Error ? error.message : String(error),
        diagnostics: { ...baseDiagnostics, dispatcher: 'direct', bypassed_proxy: true },
      };
    }
    return {
      ok: true,
      socket,
      diagnostics: { ...baseDiagnostics, dispatcher: 'direct', bypassed_proxy: true },
    };
  }

  return { create, detect: () => detectProxy(dispatcherReader(), env) };
}

export default createSignalSocketFactory;
