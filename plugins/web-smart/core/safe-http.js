/**
 * DNS-pinned outbound HTTP transport for `@local/dsh-web-smart`.
 *
 * Security invariant: whenever a hostname is resolved for an actual socket
 * connection, every returned address is validated as public and the socket
 * connects only to those validated addresses through a custom `lookup`
 * callback. This closes the check-then-fetch DNS rebinding (TOCTOU) gap:
 * the address validated is the address connected to.
 *
 * Inside DeepSeek Harness Host, `undici` is loaded dynamically: a short-lived
 * `Agent` with the validating lookup is used for direct requests, and explicit
 * `ProxyAgent` instances built from environment proxy variables are used only
 * for public hosts that are not covered by `NO_PROXY` (never an unpinned
 * global fetch). In standalone Node environments without `undici`, the same
 * validating lookup is applied to direct `node:http` / `node:https` requests.
 *
 * @module @local/dsh-web-smart/core/safe-http
 */

import http from 'node:http'
import https from 'node:https'
import { PassThrough, Readable } from 'node:stream'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { checkDnsSafety, classifyHostname, isBlockedHostname } from './adapters.js'
import {
  defaultDnsLookup,
  isBypassedByNoProxy,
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

function pickEnv(env, lowerName, upperName) {
  for (const name of [lowerName, upperName]) {
    const value = env?.[name]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function effectivePort(url) {
  return url.port || (url.protocol === 'https:' ? '443' : '80')
}

function acceptProxyCandidate(raw) {
  if (!raw) return { state: 'absent' }
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return { state: 'rejected' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { state: 'rejected' }
  }
  return { state: 'accepted', value: parsed.toString() }
}

function resolveProxyScheme(own, ...fallbacks) {
  if (own.state === 'accepted') return own.value
  if (own.state === 'rejected') return null
  for (const fallback of fallbacks) {
    if (typeof fallback === 'string' && fallback.length > 0) return fallback
  }
  return null
}

let cachedDshProxyModulePromise = null

async function loadDshProxyModule() {
  if (!cachedDshProxyModulePromise) {
    cachedDshProxyModulePromise = (async () => {
      try {
        const mod = await import('@deepseek-ai/dsh-http-proxy')
        return mod && typeof mod.proxyRouteFor === 'function' ? mod : null
      } catch {
        return null
      }
    })()
  }
  return cachedDshProxyModulePromise
}

/**
 * Resolve the explicit HTTP(S) proxy URL for a target URL from environment
 * variables, matching DSH's proxy-policy precedence:
 * - a scheme's own variable wins;
 * - a rejected scheme-specific slot (malformed or SOCKS/non-HTTP(S)) keeps
 *   that scheme direct and never borrows another scheme's proxy;
 * - when a slot is absent, ALL_PROXY is tried first, then for HTTPS only the
 *   accepted HTTP proxy.
 * Loopback/private targets and NO_PROXY matches return null. Every direct
 * connection still uses the pinned validating lookup.
 *
 * @param {URL} url
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {string | null}
 */
export function resolveProxyUrlFor(url, env = process.env) {
  if (!(url instanceof URL)) return null
  if (classifyHostname(url.hostname) !== 'public') return null
  if (isBypassedByNoProxy(url.hostname, env, effectivePort(url))) return null
  const all = acceptProxyCandidate(pickEnv(env, 'all_proxy', 'ALL_PROXY'))
  const allValue = all.state === 'accepted' ? all.value : null
  const ownHttp = acceptProxyCandidate(pickEnv(env, 'http_proxy', 'HTTP_PROXY'))
  const ownHttps = acceptProxyCandidate(pickEnv(env, 'https_proxy', 'HTTPS_PROXY'))
  const httpProxy = resolveProxyScheme(ownHttp, allValue)
  const httpsProxy = resolveProxyScheme(ownHttps, allValue, httpProxy)
  const selected = url.protocol === 'https:' ? httpsProxy : url.protocol === 'http:' ? httpProxy : null
  return selected || null
}

function normalizeAcceptedProxy(raw) {
  const accepted = acceptProxyCandidate(raw)
  return accepted.state === 'accepted' ? accepted.value : null
}

/**
 * Resolve a proxy URL using DSH's authoritative active proxy route when the
 * Host package is available (preserving rejected-slot state that env
 * normalization erases), otherwise falling back to the local env resolver.
 */
function resolveHostProxyUrl(url, env, dshProxyModule) {
  if (!(url instanceof URL)) return null
  if (classifyHostname(url.hostname) !== 'public') return null
  if (dshProxyModule) {
    try {
      const route = dshProxyModule.proxyRouteFor(url)
      if (route && route.proxied === true) {
        return normalizeAcceptedProxy(typeof route.proxy === 'string' ? route.proxy : '')
      }
      return null
    } catch {
      return null
    }
  }
  return resolveProxyUrlFor(url, env)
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

function wrapDecompressedStream(res, responseHeaders, maxDecompressedBytes) {
  const rawEncoding = responseHeaders.get('content-encoding')
  if (!rawEncoding) return res
  const encodings = rawEncoding
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && s !== 'identity')
  if (encodings.length === 0) return res

  const stages = []
  for (let i = encodings.length - 1; i >= 0; i -= 1) {
    const enc = encodings[i]
    if (enc === 'gzip' || enc === 'x-gzip') {
      stages.push(zlib.createGunzip())
    } else if (enc === 'deflate') {
      stages.push(zlib.createInflate())
    } else if (enc === 'br') {
      stages.push(zlib.createBrotliDecompress())
    } else {
      // Unknown encoding: return raw stream untouched
      for (const s of stages) s.destroy()
      return res
    }
  }

  responseHeaders.delete('content-encoding')
  responseHeaders.delete('content-length')

  const out = new PassThrough()
  const all = [res, ...stages, out]
  let totalBytes = 0

  const abortAll = (err) => {
    for (const stream of all) {
      if (stream !== out) {
        try { stream.destroy() } catch {}
      }
    }
    if (!out.destroyed) out.destroy(err)
  }

  for (let i = 0; i < all.length - 1; i += 1) {
    const src = all[i]
    const dst = all[i + 1]
    src.on('error', abortAll)
    if (dst === out && Number.isFinite(maxDecompressedBytes) && maxDecompressedBytes > 0) {
      src.on('data', (chunk) => {
        totalBytes += chunk.length
        if (totalBytes > maxDecompressedBytes) {
          abortAll(blockedError(`Response exceeds maximum decompressed size of ${maxDecompressedBytes} bytes`, 'WEB_FETCH_TOO_LARGE'))
        }
      })
    }
    src.pipe(dst)
  }

  const origDestroy = out.destroy.bind(out)
  out.destroy = (err) => {
    for (const stream of all) {
      if (stream !== out) {
        try { stream.destroy() } catch {}
      }
    }
    return origDestroy(err)
  }
  return out
}

function buildProxyAuthHeader(proxyUrlObj) {
  if (!proxyUrlObj.username && !proxyUrlObj.password) return null
  const user = decodeURIComponent(proxyUrlObj.username || '')
  const pass = decodeURIComponent(proxyUrlObj.password || '')
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`
}

function issueProxiedRequest(parsed, proxyUrl, { method, headers, body, signal }, onResponse, onError) {
  const proxyParsed = new URL(proxyUrl)
  const proxyTransport = proxyParsed.protocol === 'https:' ? https : http
  const proxyPort = Number(proxyParsed.port) || (proxyParsed.protocol === 'https:' ? 443 : 80)
  const proxyAuth = buildProxyAuthHeader(proxyParsed)

  if (parsed.protocol === 'http:') {
    const reqHeaders = { ...headers, host: parsed.host }
    if (proxyAuth) reqHeaders['proxy-authorization'] = proxyAuth
    const req = proxyTransport.request(
      {
        hostname: proxyParsed.hostname,
        port: proxyPort,
        method,
        path: parsed.toString(),
        headers: reqHeaders,
        agent: false,
        ...(signal ? { signal } : {}),
      },
      onResponse
    )
    req.on('error', onError)
    if (body !== undefined && body !== null) req.write(body)
    req.end()
    return
  }

  // HTTPS target over HTTP(S) proxy via CONNECT tunnel
  const targetPort = parsed.port || '443'
  const authority = `${parsed.hostname}:${targetPort}`
  const connectHeaders = { host: authority }
  if (proxyAuth) connectHeaders['proxy-authorization'] = proxyAuth

  const connectReq = proxyTransport.request({
    hostname: proxyParsed.hostname,
    port: proxyPort,
    method: 'CONNECT',
    path: authority,
    headers: connectHeaders,
    agent: false,
    ...(signal ? { signal } : {}),
  })

  let settled = false
  const failConnect = (err) => {
    if (settled) return
    settled = true
    onError(err)
  }
  connectReq.on('error', failConnect)
  connectReq.on('connect', (connectRes, socket, head) => {
    if (settled) {
      socket.destroy()
      return
    }
    if (connectRes.statusCode !== 200) {
      socket.destroy()
      failConnect(new Error(`Proxy CONNECT failed with HTTP ${connectRes.statusCode}`))
      return
    }
    settled = true
    if (head && head.length > 0) socket.unshift(head)
    let tlsSocket
    try {
      tlsSocket = tls.connect({
        socket,
        servername: stripBrackets(parsed.hostname),
      })
    } catch (err) {
      socket.destroy()
      onError(err)
      return
    }
    const req = https.request(
      parsed,
      {
        method,
        headers,
        createConnection: () => tlsSocket,
        agent: false,
        ...(signal ? { signal } : {}),
      },
      onResponse
    )
    req.on('error', onError)
    if (body !== undefined && body !== null) req.write(body)
    req.end()
  })
  connectReq.end()
}

/**
 * Minimal fetch-compatible GET/HEAD/POST over `node:http`/`node:https` with a
 * pinned validating lookup, zlib decompression, and proxy support. Redirects
 * are intentionally not followed.
 */
function nodePinnedFetch(
  urlInput,
  init = {},
  { lookup, allowLocalhost = false, env = process.env, dshProxyModule = null, httpAgent = false, httpsAgent = false } = {}
) {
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
    if (init?.body !== undefined && init?.body !== null) {
      if (typeof init.body !== 'string' && !(init.body instanceof Uint8Array)) {
        reject(new TypeError('Unsupported request body type'))
        return
      }
    }

    const method = String(init?.method || 'GET').toUpperCase()
    const headers = normalizeRequestHeaders(init?.headers)
    const proxyUrl = resolveHostProxyUrl(parsed, env, dshProxyModule)

    const onResponse = (res) => {
      const status = typeof res.statusCode === 'number' && res.statusCode >= 200 && res.statusCode <= 599
        ? res.statusCode
        : 502
      if (init?.redirect === 'error' && status >= 300 && status < 400) {
        res.destroy()
        reject(new Error(`Unexpected redirect (HTTP ${status})`))
        return
      }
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
        const bodyStream = nullBody ? null : wrapDecompressedStream(res, responseHeaders, init?.maxResponseBytes)
        const body = bodyStream ? Readable.toWeb(bodyStream) : null
        resolve(new Response(body, { status, headers: responseHeaders }))
      } catch (err) {
        res.destroy()
        reject(err)
      }
    }

    if (proxyUrl) {
      try {
        issueProxiedRequest(parsed, proxyUrl, { method, headers, body: init?.body, signal }, onResponse, reject)
      } catch (err) {
        reject(err)
      }
      return
    }

    const transport = parsed.protocol === 'https:' ? https : http
    const agent = parsed.protocol === 'https:' ? httpsAgent : httpAgent
    let request
    try {
      request = transport.request(
        parsed,
        {
          method,
          headers,
          lookup,
          agent,
          ...(signal ? { signal } : {}),
        },
        onResponse
      )
    } catch (err) {
      reject(err)
      return
    }
    request.on('error', (err) => reject(err))
    if (init?.body !== undefined && init?.body !== null) {
      request.write(init.body)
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
  forceNodePinned = false,
} = {}) {
  const lookup = createSafeLookup({ dnsLookup, allowLocalhost })
  const mod = forceNodePinned ? null : await loadUndiciModule()
  const dshProxyModule = await loadDshProxyModule()

  const usesProxyFor = (urlOrHostname) => {
    if (urlOrHostname instanceof URL) return Boolean(resolveHostProxyUrl(urlOrHostname, env, dshProxyModule))
    if (typeof urlOrHostname === 'string') {
      if (/^https?:\/\//i.test(urlOrHostname)) {
        try {
          return Boolean(resolveHostProxyUrl(new URL(urlOrHostname), env, dshProxyModule))
        } catch {
          return false
        }
      }
      const hostClass = classifyHostname(urlOrHostname)
      if (hostClass !== 'public') return false
      if (isBypassedByNoProxy(urlOrHostname, env)) return false
      try {
        return Boolean(
          resolveHostProxyUrl(new URL(`http://${urlOrHostname}/`), env, dshProxyModule) ||
          resolveHostProxyUrl(new URL(`https://${urlOrHostname}/`), env, dshProxyModule)
        )
      } catch {
        return false
      }
    }
    return false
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
      const proxyAgents = new Map()
      const getProxyAgent = (proxyUrl) => {
        const existing = proxyAgents.get(proxyUrl)
        if (existing) return existing
        if (typeof mod.ProxyAgent !== 'function') {
          throw blockedError(
            'Proxy is configured but undici ProxyAgent is unavailable',
            'WEB_BLOCKED_URL'
          )
        }
        let proxyAgent = null
        try {
          proxyAgent = new mod.ProxyAgent({ uri: proxyUrl })
        } catch {
          try {
            proxyAgent = new mod.ProxyAgent(proxyUrl)
          } catch {
            proxyAgent = null
          }
        }
        if (!proxyAgent) {
          throw blockedError('Proxy is configured but the proxy agent could not be created', 'WEB_BLOCKED_URL')
        }
        proxyAgents.set(proxyUrl, proxyAgent)
        return proxyAgent
      }
      const proxyUrlFor = (urlInput) => {
        const parsed = urlInput instanceof URL ? urlInput : new URL(String(urlInput))
        return resolveHostProxyUrl(parsed, env, dshProxyModule)
      }
      const fetchImpl = async (urlInput, init = {}) => {
        const parsed = urlInput instanceof URL ? urlInput : new URL(String(urlInput))
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw blockedError(`Unsupported URL scheme "${parsed.protocol}"`, 'WEB_INVALID_URL')
        }
        if (isBlockedHostname(parsed.hostname, { allowLocalhost })) {
          throw blockedError(`Blocked private or local host "${parsed.hostname}"`, 'WEB_BLOCKED_URL')
        }
        const proxyUrl = proxyUrlFor(parsed)
        if (proxyUrl) {
          return await mod.fetch(parsed.toString(), { ...init, dispatcher: getProxyAgent(proxyUrl) })
        }
        return await mod.fetch(parsed.toString(), { ...init, dispatcher: agent })
      }
      const close = async () => {
        if (closed) return
        closed = true
        for (const current of [agent, ...proxyAgents.values()]) {
          try {
            await current.destroy?.()
          } catch {
            // Best-effort socket teardown.
          }
          try {
            await current.close?.()
          } catch {
            // Best-effort agent close.
          }
        }
      }
      return {
        mode: 'undici-pinned',
        fetch: fetchImpl,
        willUseProxy: async (urlOrHostname) => usesProxyFor(urlOrHostname),
        close,
      }
    }
  }

  let closed = false
  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 })
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 })
  return {
    mode: 'node-pinned',
    fetch: async (urlInput, init = {}) =>
      await nodePinnedFetch(urlInput, init, { lookup, allowLocalhost, env, dshProxyModule, httpAgent, httpsAgent }),
    willUseProxy: async (urlOrHostname) => usesProxyFor(urlOrHostname),
    close: async () => {
      if (closed) return
      closed = true
      try { httpAgent.destroy() } catch {}
      try { httpsAgent.destroy() } catch {}
    },
  }
}

function proxyEnvKey(env) {
  if (!env || typeof env !== 'object') return ''
  return [
    env.HTTP_PROXY ?? '',
    env.http_proxy ?? '',
    env.HTTPS_PROXY ?? '',
    env.https_proxy ?? '',
    env.ALL_PROXY ?? '',
    env.all_proxy ?? '',
    env.NO_PROXY ?? '',
    env.no_proxy ?? '',
  ].join('|')
}

/**
 * Keep-alive pool for `SafeFetchSession` with idle timeout eviction and
 * deterministic `dispose()` cleanup. Automatically rotates when `allowLocalhost`
 * or proxy environment variables change.
 */
export class SafeFetchSessionPool {
  constructor({
    dnsLookup = defaultDnsLookup,
    allowLocalhost = false,
    env = process.env,
    idleTimeoutMs = 60_000,
    forceNodePinned = false,
  } = {}) {
    this.dnsLookup = dnsLookup
    this.allowLocalhost = Boolean(allowLocalhost)
    this.env = env
    this.idleTimeoutMs = Math.max(0, Math.trunc(idleTimeoutMs))
    this.forceNodePinned = Boolean(forceNodePinned)

    this._entry = null
    this._idleTimer = null
    this._disposed = false
    this._creating = null
  }

  _clearIdle() {
    if (this._idleTimer !== null) {
      clearTimeout(this._idleTimer)
      this._idleTimer = null
    }
  }

  _scheduleIdle(entry) {
    this._clearIdle()
    if (this._disposed || this.idleTimeoutMs <= 0 || !entry || entry.leases > 0) return
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null
      if (this._entry === entry && entry.leases === 0) {
        this._entry = null
        void entry.session.close().catch(() => {})
      }
    }, this.idleTimeoutMs)
    this._idleTimer.unref?.()
  }

  updateOptions({ allowLocalhost } = {}) {
    if (typeof allowLocalhost === 'boolean' && allowLocalhost !== this.allowLocalhost) {
      this.allowLocalhost = allowLocalhost
      this._retireCurrent()
    }
  }

  _retireCurrent() {
    this._clearIdle()
    const current = this._entry
    if (!current) return
    this._entry = null
    current.retired = true
    if (current.leases === 0) {
      void current.session.close().catch(() => {})
    }
  }

  async acquire() {
    if (this._disposed) {
      throw blockedError('SafeFetchSessionPool is disposed', 'WEB_ABORTED')
    }
    this._clearIdle()
    const desiredKey = `${this.allowLocalhost ? '1' : '0'}:${proxyEnvKey(this.env)}`
    if (this._entry && this._entry.key !== desiredKey) {
      this._retireCurrent()
    }

    if (!this._entry) {
      if (!this._creating || this._creating.key !== desiredKey) {
        const creatingPromise = createSafeFetchSession({
          dnsLookup: this.dnsLookup,
          allowLocalhost: this.allowLocalhost,
          env: this.env,
          forceNodePinned: this.forceNodePinned,
        })
        this._creating = { key: desiredKey, promise: creatingPromise }
      }
      const pending = this._creating
      let session
      try {
        session = await pending.promise
      } finally {
        if (this._creating === pending) this._creating = null
      }
      if (this._disposed) {
        await session.close().catch(() => {})
        throw blockedError('SafeFetchSessionPool is disposed', 'WEB_ABORTED')
      }
      if (!this._entry) {
        this._entry = { key: desiredKey, session, leases: 0, retired: false }
      } else if (this._entry.key !== desiredKey) {
        await session.close().catch(() => {})
        return this.acquire()
      }
    }

    const activeEntry = this._entry
    activeEntry.leases += 1
    let released = false
    return {
      mode: activeEntry.session.mode,
      fetch: activeEntry.session.fetch,
      willUseProxy: activeEntry.session.willUseProxy,
      close: async () => {
        if (released) return
        released = true
        activeEntry.leases = Math.max(0, activeEntry.leases - 1)
        if (activeEntry.leases === 0) {
          if (activeEntry.retired || this._disposed || this._entry !== activeEntry) {
            await activeEntry.session.close().catch(() => {})
          } else {
            this._scheduleIdle(activeEntry)
          }
        }
      },
    }
  }

  async dispose() {
    this._disposed = true
    this._clearIdle()
    const current = this._entry
    this._entry = null
    if (current) {
      current.retired = true
      await current.session.close().catch(() => {})
    }
    const creating = this._creating
    this._creating = null
    if (creating) {
      try {
        const session = await creating.promise
        await session.close().catch(() => {})
      } catch {}
    }
  }
}
