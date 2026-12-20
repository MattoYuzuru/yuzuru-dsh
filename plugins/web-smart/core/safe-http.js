/**
 * DNS-pinned outbound HTTP transport for `@local/dsh-web-smart`.
 *
 * Security invariant: whenever a hostname is resolved for an actual socket
 * connection, every returned address is validated as public and the socket
 * connects only to those validated addresses through a custom `lookup`
 * callback. This closes the check-then-fetch DNS rebinding (TOCTOU) gap:
 * the address validated is the address connected to.
 *
 * Inside DeepSeek Harness Host, `undici` is loaded dynamically and a
 * short-lived `Agent` with the validating lookup is used for direct requests
 * (honoring an active proxy dispatcher through its normal remote DNS path).
 * In standalone Node environments without `undici`, the same validating lookup
 * is applied to `node:http` / `node:https` requests.
 *
 * @module @local/dsh-web-smart/core/safe-http
 */

import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'
import { checkDnsSafety, isBlockedHostname } from './adapters.js'
import {
  defaultDnsLookup,
  isBypassedByNoProxy,
  isNodeEnvProxyEnabled,
  isProxyActive,
  isProxyDispatcher,
  loadUndiciModule,
} from './http-transport.js'

function stripBrackets(hostname) {
  const value = String(hostname ?? '').trim()
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value
}

function blockedError(message, code = 'WEB_BLOCKED_URL') {
  const err = new Error(message)
  err.code = code
  return err
}

/**
 * Create a Node `lookup` callback that validates DNS results against the
 * private/metadata host policy and pins the connection to the validated
 * addresses returned by the resolver.
 *
 * @param {{
 *   dnsLookup?: (host: string, opts?: any) => Promise<any>,
 *   allowLocalhost?: boolean,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {(hostname: string, options?: any, callback?: Function) => void}
 */
export function createSafeLookup({
  dnsLookup = defaultDnsLookup,
  allowLocalhost = false,
  timeoutMs = 3000,
} = {}) {
  return function safeLookup(hostname, options, callback) {
    let opts = options
    let cb = callback
    if (typeof opts === 'function') {
      cb = opts
      opts = {}
    }
    if (typeof opts === 'number') opts = { family: opts }
    if (typeof cb !== 'function') return
    const lookupOptions = opts && typeof opts === 'object' ? opts : {}
    const host = stripBrackets(hostname)

    checkDnsSafety(host, {
      dnsLookup,
      allowLocalhost,
      timeoutMs,
      proxyActive: false,
    }).then(
      (result) => {
        if (!result.allowed || !Array.isArray(result.addresses) || result.addresses.length === 0) {
          // Any connect-time resolver failure is treated as a fail-closed SSRF block
          // so it is never eligible for external fallback providers.
          cb(blockedError(result.reason || `Blocked host "${host}"`, 'WEB_BLOCKED_URL'))
          return
        }
        let addresses = result.addresses
        if (lookupOptions.family === 4 || lookupOptions.family === 6) {
          addresses = addresses.filter((item) => item.family === lookupOptions.family)
        }
        if (addresses.length === 0) {
          const err = blockedError(`No matching address family for "${host}"`, 'ENOTFOUND')
          cb(err)
          return
        }
        if (lookupOptions.all) {
          cb(null, addresses.map((item) => ({ address: item.address, family: item.family })))
          return
        }
        cb(null, addresses[0].address, addresses[0].family)
      },
      (err) => cb(err)
    )
  }
}

function normalizeRequestHeaders(headers) {
  const out = {}
  if (!headers) return out
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    headers.forEach((value, key) => {
      out[String(key).toLowerCase()] = String(value)
    })
    return out
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined || value === null) continue
      out[String(key).toLowerCase()] = Array.isArray(value) ? value.map(String) : String(value)
    }
  }
  return out
}

/**
 * Minimal fetch-compatible GET/HEAD/POST over `node:http`/`node:https` with a
 * pinned validating lookup. Redirects are intentionally not followed.
 */
function nodePinnedFetch(urlInput, init = {}, { lookup, allowLocalhost = false } = {}) {
  return new Promise((resolve, reject) => {
    let parsed
    try {
      parsed = urlInput instanceof URL ? urlInput : new URL(String(urlInput))
    } catch (err) {
      reject(err)
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error(`Unsupported URL scheme "${parsed.protocol}"`))
      return
    }
    if (isBlockedHostname(parsed.hostname, { allowLocalhost })) {
      reject(blockedError(`Blocked private or local host "${parsed.hostname}"`))
      return
    }
    const signal = init?.signal
    if (signal?.aborted) {
      const err = new Error('The operation was aborted')
      err.name = 'AbortError'
      reject(err)
      return
    }

    const method = String(init?.method || 'GET').toUpperCase()
    const headers = normalizeRequestHeaders(init?.headers)
    const transport = parsed.protocol === 'https:' ? https : http
    let request
    try {
      request = transport.request(
        parsed,
        {
          method,
          headers,
          lookup,
          agent: false,
          ...(signal ? { signal } : {}),
        },
        (res) => {
          const status = typeof res.statusCode === 'number' && res.statusCode >= 200 && res.statusCode <= 599
            ? res.statusCode
            : 502
          const responseHeaders = new Headers()
          for (const [key, value] of Object.entries(res.headers)) {
            if (value === undefined) continue
            if (Array.isArray(value)) {
              for (const item of value) responseHeaders.append(key, String(item))
            } else {
              responseHeaders.append(key, String(value))
            }
          }
          const nullBody = method === 'HEAD' || status === 204 || status === 205 || status === 304
          if (nullBody) res.resume()
          try {
            const body = nullBody ? null : Readable.toWeb(res)
            resolve(new Response(body, { status, headers: responseHeaders }))
          } catch (err) {
            res.destroy()
            reject(err)
          }
        }
      )
    } catch (err) {
      reject(err)
      return
    }
    request.on('error', (err) => reject(err))
    if (init?.body !== undefined && init?.body !== null) {
      const body = init.body
      if (typeof body === 'string' || body instanceof Uint8Array) {
        request.write(body)
      } else {
        request.destroy()
        reject(new TypeError('Unsupported request body type'))
        return
      }
    }
    request.end()
  })
}

/**
 * Create a short-lived fetch session with DNS-pinned direct connections.
 * The caller must `await session.close()` after the response body has been
 * consumed or cancelled.
 *
 * @param {{
 *   dnsLookup?: (host: string, opts?: any) => Promise<any>,
 *   allowLocalhost?: boolean,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 */
export async function createSafeFetchSession({
  dnsLookup = defaultDnsLookup,
  allowLocalhost = false,
  env = process.env,
} = {}) {
  const lookup = createSafeLookup({ dnsLookup, allowLocalhost })
  const mod = await loadUndiciModule()
  let dispatcherIsProxy = false
  try {
    if (mod && typeof mod.getGlobalDispatcher === 'function') {
      dispatcherIsProxy = isProxyDispatcher(mod.getGlobalDispatcher())
    }
  } catch {
    dispatcherIsProxy = false
  }

  if (mod && typeof mod.fetch === 'function' && typeof mod.Agent === 'function') {
    let agent = null
    try {
      agent = new mod.Agent({ connect: { lookup } })
    } catch {
      agent = null
    }
    if (agent) {
      let closed = false
      const usesProxyFor = (hostname) =>
        dispatcherIsProxy && !isBypassedByNoProxy(hostname, env)
      const fetchImpl = async (urlInput, init = {}) => {
        const hostname = stripBrackets(new URL(String(urlInput)).hostname)
        if (usesProxyFor(hostname)) {
          return await mod.fetch(urlInput, init)
        }
        return await mod.fetch(urlInput, { ...init, dispatcher: agent })
      }
      const close = async () => {
        if (closed) return
        closed = true
        try {
          await agent.destroy?.()
        } catch {
          // Best-effort socket teardown.
        }
        try {
          await agent.close?.()
        } catch {
          // Best-effort agent close.
        }
      }
      return {
        mode: dispatcherIsProxy ? 'undici-proxy-aware' : 'undici-pinned',
        fetch: fetchImpl,
        willUseProxy: async (hostname) => usesProxyFor(stripBrackets(hostname)),
        close,
      }
    }
  }

  if (mod && typeof mod.fetch === 'function' && dispatcherIsProxy) {
    const usesProxyFor = (hostname) =>
      dispatcherIsProxy && !isBypassedByNoProxy(stripBrackets(hostname), env)
    return {
      mode: 'undici-proxy',
      fetch: async (urlInput, init = {}) => {
        const hostname = stripBrackets(new URL(String(urlInput)).hostname)
        if (usesProxyFor(hostname)) return await mod.fetch(urlInput, init)
        return await nodePinnedFetch(urlInput, init, { lookup, allowLocalhost })
      },
      willUseProxy: async (hostname) => usesProxyFor(hostname),
      close: async () => {},
    }
  }

  if (isNodeEnvProxyEnabled(env)) {
    const usesProxyFor = async (hostname) =>
      isProxyActive(stripBrackets(hostname), { env, getGlobalDispatcher: () => null })
    return {
      mode: 'node-env-proxy',
      fetch: async (urlInput, init = {}) => {
        const hostname = stripBrackets(new URL(String(urlInput)).hostname)
        if (await usesProxyFor(hostname)) {
          return await globalThis.fetch(urlInput, init)
        }
        return await nodePinnedFetch(urlInput, init, { lookup, allowLocalhost })
      },
      willUseProxy: usesProxyFor,
      close: async () => {},
    }
  }

  return {
    mode: 'node-pinned',
    fetch: async (urlInput, init = {}) => await nodePinnedFetch(urlInput, init, { lookup, allowLocalhost }),
    willUseProxy: async () => false,
    close: async () => {},
  }
}
