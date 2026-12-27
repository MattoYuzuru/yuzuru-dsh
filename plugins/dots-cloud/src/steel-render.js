/**
 * Isolated Steel CDP renderer. Chromium gets a fresh context with a dead proxy.
 * Never continue a paused browser request. Supply only bytes fetched over pinned
 * HTTPS, without browser headers, response cookies, or any ambient credentials.
 */
import { setTimeout as delay } from 'node:timers/promises'
import { lookup } from 'node:dns/promises'
import { isIPv4 } from 'node:net'
import { connectWebSocket } from './ws.js'
import { pinnedRedirectProbe, resolveSafePublicUrl, validateRedirectChain } from './ssrf-guard.js'

const CSP = [
  "sandbox allow-scripts allow-same-origin", "default-src 'none'", "base-uri 'none'",
  "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'", "worker-src 'none'", "form-action 'none'", "frame-src 'none'",
].join('; ')
const SUPPORTED = {
  Document: ['text/html', 'text/plain'],
  Script: ['application/javascript', 'text/javascript'],
  Stylesheet: ['text/css'],
  Fetch: ['application/json', 'text/plain', 'text/html'],
  XHR: ['application/json', 'text/plain', 'text/html'],
}

// Some self-hosted Steel builds advertise the sidecar's container IPv4
// instead of its compose name. Resolve only the configured name, never a
// response-provided hostname. A matching numeric WS endpoint stays pinned.
export async function debuggerEndpoint(baseUrl, websocketUrl, resolveHost = lookup) {
  const base = URL.parse(baseUrl)
  const ws = URL.parse(websocketUrl)
  const deny = () => { throw new Error('Invalid Steel debugger endpoint') }
  if (!base || !ws || !['http:', 'https:'].includes(base.protocol)
    || ws.protocol !== (base.protocol === 'https:' ? 'wss:' : 'ws:')
    || (ws.port !== base.port && ws.port !== '9223')
    || ws.username || ws.password || ws.hash) deny()
  if (ws.hostname === base.hostname) return ws.href
  if (base.origin !== 'http://steel-browser:3000' || !isIPv4(ws.hostname)
    || !/^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(ws.hostname)) deny()
  let records
  try { records = await resolveHost(base.hostname, { all: true, verbatim: true }) } catch { deny() }
  if (!Array.isArray(records) || !records.some(r => r?.family === 4 && r.address === ws.hostname)) deny()
  return ws.href
}

async function consumeResponse(res) {
  const mime = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') {
    throw new Error('Unsupported content encoding')
  }
  let size = 0
  const chunks = []
  for await (const chunk of res) {
    size += chunk.length
    if (size > 2 * 1024 * 1024) throw new Error('Page too large')
    chunks.push(chunk)
  }
  return { mime, bytes: Buffer.concat(chunks) }
}

function openProtocol(ws, signal, onEvent) {
  const pending = new Map()
  let sequence = 0
  const fail = () => {
    for (const { reject } of pending.values()) reject(new Error('Steel disconnected'))
    pending.clear()
    ws.terminate()
  }
  ws.once('close', fail)
  signal.addEventListener('abort', fail, { once: true })
  ws.on('message', raw => {
    try {
      const msg = JSON.parse(raw)
      const waiter = pending.get(msg.id)
      if (waiter) {
        pending.delete(msg.id)
        if (msg.error) waiter.reject(new Error('Steel command failed'))
        else waiter.resolve(msg.result)
      } else if (msg.method) {
        onEvent(msg).catch(fail)
      }
    } catch { fail() }
  })
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const id = ++sequence
    ws.sendJson({ id, method, params, sessionId })
    pending.set(id, { resolve, reject })
  })
}

export async function renderPublicText({ url, assertUrl, signal, baseUrl, websocketUrl, dnsLookup, request = pinnedRedirectProbe }) {
  const endpoint = await debuggerEndpoint(baseUrl, websocketUrl)
  const origin = new URL(url).origin
  const check = candidate => {
    signal.throwIfAborted()
    assertUrl(candidate)
    if (new URL(candidate).origin !== origin) throw new Error('Cross-origin redirect denied')
  }

  // Follow HTTP redirects once, before navigation. Never fetch the document twice.
  let document
  const chain = await validateRedirectChain(url, {
    dnsLookup, signal, assertUrl: check,
    requestFn: async ctx => {
      check(ctx.url)
      const response = await request({ ...ctx, consumeResponse })
      if (response.status === 200) document = response.resource
      return response
    },
  })
  if (!SUPPORTED.Document.includes(document?.mime)) throw new Error('No public document')
  check(chain.url)
  const ws = await connectWebSocket(endpoint, { signal, timeoutMs: 5000, maxPayloadBytes: 512 * 1024 })
  let sessionId
  let documentServed = false
  let paused = 0
  let resources = 0
  let remaining = 8 * 1024 * 1024
  let inFlight = 0
  let loaded = false
  let quietSince = Date.now()
  const send = openProtocol(ws, signal, async event => {
    if (!sessionId || event.sessionId !== sessionId) return
    if (event.method === 'Page.loadEventFired' && documentServed) {
      loaded = true
      quietSince = Date.now()
    }
    if (event.method !== 'Fetch.requestPaused') return
    if (++paused > 128) throw new Error('Too many page requests')
    const { requestId, request: req, resourceType } = event.params
    const deny = () => page('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
    if (resourceType === 'Document' && (documentServed || req.url !== chain.url)) {
      throw new Error('Unexpected navigation')
    }
    if (req.method !== 'GET' || !Object.hasOwn(SUPPORTED, resourceType)) return deny()
    if (++resources > 32 || inFlight >= 6 || remaining <= 0) return deny()
    inFlight++
    try {
      let resource
      if (resourceType === 'Document') {
        documentServed = true
        resource = document
      } else {
        try {
          check(req.url)
          const target = await resolveSafePublicUrl(req.url, { dnsLookup })
          check(target.url)
          const response = await request({ ...target, signal, consumeResponse })
          if (response.status === 200) resource = response.resource
        } catch { return deny() }
      }
      if (!SUPPORTED[resourceType].includes(resource?.mime)
        || (remaining -= resource.bytes.length) < 0) return deny()
      await page('Fetch.fulfillRequest', {
        requestId, responseCode: 200, body: resource.bytes.toString('base64'),
        responseHeaders: [
          { name: 'Content-Type', value: resource.mime + '; charset=utf-8' },
          { name: 'Content-Security-Policy', value: CSP },
          { name: 'X-Content-Type-Options', value: 'nosniff' },
          { name: 'X-DNS-Prefetch-Control', value: 'off' },
          { name: 'Cache-Control', value: 'no-store' },
        ],
      })
    } finally {
      inFlight--
      quietSince = Date.now()
    }
  })
  const page = (method, params) => send(method, params, sessionId)
  try {
    const { browserContextId } = await send('Target.createBrowserContext', {
      disposeOnDetach: true, proxyServer: 'http://127.0.0.1:1', proxyBypassList: '<-loopback>',
    })
    if (!browserContextId) throw new Error('No isolated browser context')
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
    const attached = await send('Target.attachToTarget', { targetId, flatten: true })
    sessionId = attached.sessionId
    if (!sessionId) throw new Error('No page session')
    await page('Page.enable')
    await page('Network.enable')
    await page('Network.setBypassServiceWorker', { bypass: true })
    await page('Network.setCacheDisabled', { cacheDisabled: true })
    await page('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
    check(chain.url)
    const nav = await page('Page.navigate', { url: chain.url })
    if (nav.errorText || !nav.frameId) throw new Error('Navigation failed')
    while (!loaded || inFlight || Date.now() - quietSince < 300) {
      if (!ws.isOpen) throw new Error('Browser disconnected')
      await delay(50, undefined, { signal })
    }
    // Read through a fresh isolated world, independent of page-defined JS globals.
    const { executionContextId } = await page('Page.createIsolatedWorld', { frameId: nav.frameId })
    if (!executionContextId) throw new Error('No isolated reader')
    const result = await page('Runtime.evaluate', {
      contextId: executionContextId, returnByValue: true,
      expression: '({url:location.href,text:(document.body?.innerText || "").slice(0,65536)})',
    })
    const value = result.result?.value
    if (result.exceptionDetails || value?.url !== chain.url || typeof value.text !== 'string') {
      throw new Error('Invalid browser read')
    }
    check(value.url)
    return { text: value.text, origin }
  } finally {
    ws.terminate() // disposeOnDetach also covers protocol failures and cancellation.
  }
}
