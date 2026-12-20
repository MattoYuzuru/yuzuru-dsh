/**
 * Host-aware HTTP transport, proxy detection & DNS lookup helpers for `@local/dsh-web-smart`.
 *
 * Inside DeepSeek Harness Host, dynamically loads `undici` so requests obey
 * DSH's installed `undici.setGlobalDispatcher(...)` proxy policy and DNS checks
 * accurately detect active proxies. In standalone MCP or Node environments without
 * `undici`, falls back cleanly to `globalThis.fetch`.
 *
 * @module @local/dsh-web-smart/core/http-transport
 */

import dns from 'node:dns';

const DNS_CACHE_TTL_MS = 60_000;
const DNS_CACHE_MAX_ENTRIES = 512;

let cachedUndiciPromise = null;

/**
 * Dynamically load `undici` once (cached across calls).
 * Returns `null` if `undici` is unavailable in this runtime.
 *
 * @returns {Promise<Record<string, any> | null>}
 */
export async function loadUndiciModule() {
  if (!cachedUndiciPromise) {
    cachedUndiciPromise = (async () => {
      try {
        const mod = await import('undici');
        return mod && typeof mod === 'object' ? mod : null;
      } catch {
        // Standalone MCP or environment without undici package.
        return null;
      }
    })();
  }
  return cachedUndiciPromise;
}

/**
 * Resolve the process-default fetch function, preferring `undici.fetch` when
 * installed (to honor DSH proxy dispatchers) and falling back to `globalThis.fetch`.
 *
 * @returns {Promise<typeof globalThis.fetch>}
 */
export async function resolveDefaultFetch() {
  const mod = await loadUndiciModule();
  if (typeof mod?.fetch === 'function') {
    return mod.fetch;
  }
  return globalThis.fetch;
}

/**
 * Check whether `hostname` matches a `NO_PROXY` / `no_proxy` bypass pattern.
 *
 * @param {string} hostname
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {boolean}
 */
export function isBypassedByNoProxy(hostname, env = process.env) {
  const rawNoProxy = env?.NO_PROXY || env?.no_proxy || '';
  if (typeof rawNoProxy !== 'string' || !rawNoProxy.trim()) return false;
  const host = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;

  for (const part of rawNoProxy.split(',')) {
    const rule = part.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;
    const ruleHost = rule
      .replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
      .replace(/:\d+$/, '')
      .replace(/^\./, '')
      .replace(/^\[|\]$/g, '');
    if (!ruleHost) continue;
    if (host === ruleHost || host.endsWith(`.${ruleHost}`)) return true;
  }
  return false;
}

/**
 * Check whether an outbound HTTP/HTTPS/SOCKS proxy is active for `hostname`,
 * inspecting BOTH standard proxy environment variables AND `undici.getGlobalDispatcher()`
 * (used by DeepSeek Harness Desktop GUI proxy settings).
 *
 * @param {string} [hostname='']
 * @param {{ env?: Record<string, string | undefined>, getGlobalDispatcher?: () => any }} [options]
 * @returns {Promise<boolean>}
 */
export async function isProxyActive(hostname = '', options = {}) {
  const env = options.env ?? process.env;
  const hasProxyEnv = Boolean(
    (typeof env?.HTTPS_PROXY === 'string' && env.HTTPS_PROXY.trim()) ||
    (typeof env?.https_proxy === 'string' && env.https_proxy.trim()) ||
    (typeof env?.HTTP_PROXY === 'string' && env.HTTP_PROXY.trim()) ||
    (typeof env?.http_proxy === 'string' && env.http_proxy.trim()) ||
    (typeof env?.ALL_PROXY === 'string' && env.ALL_PROXY.trim()) ||
    (typeof env?.all_proxy === 'string' && env.all_proxy.trim())
  );

  if (hasProxyEnv && !isBypassedByNoProxy(hostname, env)) {
    return true;
  }

  try {
    let dispatcher = null;
    if (typeof options.getGlobalDispatcher === 'function') {
      dispatcher = options.getGlobalDispatcher();
    } else {
      const mod = await loadUndiciModule();
      if (typeof mod?.getGlobalDispatcher === 'function') {
        dispatcher = mod.getGlobalDispatcher();
      }
    }
    if (dispatcher && typeof dispatcher === 'object') {
      const ctorName = String(dispatcher.constructor?.name ?? '');
      if (/proxy/i.test(ctorName)) {
        return !isBypassedByNoProxy(hostname, env);
      }
      // Some custom/wrapped dispatchers expose nested proxy agent or uri properties
      if (typeof dispatcher.proxyUri === 'string' || dispatcher.proxyAgent) {
        return !isBypassedByNoProxy(hostname, env);
      }
    }
  } catch {
    // Ignore dispatcher inspection errors.
  }

  return false;
}

/**
 * Detect whether an undici dispatcher instance is an outbound proxy agent.
 *
 * @param {any} dispatcher
 * @returns {boolean}
 */
export function isProxyDispatcher(dispatcher) {
  if (!dispatcher || typeof dispatcher !== 'object') return false;
  const ctorName = String(dispatcher.constructor?.name ?? '');
  if (/proxy/i.test(ctorName)) return true;
  if (typeof dispatcher.proxyUri === 'string' || dispatcher.proxyAgent) return true;
  return false;
}

/**
 * Whether Node's built-in fetch is configured to honor HTTP(S)_PROXY env vars
 * (`NODE_USE_ENV_PROXY=1` or `--use-env-proxy`).
 *
 * @param {Record<string, string | undefined>} [env=process.env]
 * @param {string[]} [execArgv=process.execArgv]
 * @returns {boolean}
 */
export function isNodeEnvProxyEnabled(env = process.env, execArgv = process.execArgv) {
  const flag = env?.NODE_USE_ENV_PROXY;
  if (flag === '1' || String(flag).toLowerCase() === 'true') return true;
  if (Array.isArray(execArgv) && execArgv.includes('--use-env-proxy')) return true;
  const nodeOptions = String(env?.NODE_OPTIONS ?? '');
  return /(?:^|\s)--use-env-proxy(?:\s|$)/.test(nodeOptions);
}

/** @type {Map<string, { addresses: Array<{ address: string, family: number }>, expiresAt: number }>} */
const dnsCache = new Map();

/**
 * Perform a cached, timeout-bounded `dns.promises.lookup(hostname, { all: true, verbatim: true })`.
 *
 * @param {string} hostname
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<Array<{ address: string, family: number }>>}
 */
export async function defaultDnsLookup(hostname, { timeoutMs = 3000 } = {}) {
  const key = String(hostname ?? '').trim().toLowerCase();
  if (!key) return [];

  const now = Date.now();
  const cached = dnsCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.addresses;
  }

  let timer;
  try {
    const lookupPromise = dns.promises.lookup(key, { all: true, verbatim: true });
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`DNS lookup timed out for "${key}"`);
        err.code = 'ETIMEDOUT';
        reject(err);
      }, timeoutMs);
      timer.unref?.();
    });
    const raw = await Promise.race([lookupPromise, timeoutPromise]);
    const addresses = Array.isArray(raw)
      ? raw
          .filter((item) => item && typeof item.address === 'string')
          .map((item) => ({ address: item.address, family: item.family ?? 0 }))
      : [];

    if (dnsCache.size >= DNS_CACHE_MAX_ENTRIES) {
      const oldest = dnsCache.keys().next().value;
      if (oldest !== undefined) dnsCache.delete(oldest);
    }
    dnsCache.set(key, { addresses, expiresAt: now + DNS_CACHE_TTL_MS });
    return addresses;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Clear the internal DNS lookup cache (primarily for tests).
 */
export function clearDnsCache() {
  dnsCache.clear();
}
