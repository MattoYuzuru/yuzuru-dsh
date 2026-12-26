import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { Readable } from 'node:stream'
import test from 'node:test'
import { signHmacRequest } from '../src/auth.js'
import { createDotsCloudServer } from '../src/server.js'
import { SteelBrowserClient } from '../src/steel-client.js'
import { acceptWebSocketUpgrade } from '../src/ws.js'

const origin = 'https://news.example'
const path = '/v1/browser/read'
const botId = 'bot_news'
const payload = { botId, url: origin + '/latest' }
function grant(browser = {}, bot = {}) {
  const capabilities = { browser: { mode: 'cloud_browser', allowedDomains: ['news.example'], ...browser } }
  return { id: botId, enabled: true, config: { capabilities }, ...bot }
}

async function setup(t, steelClient) {
  const secret = randomUUID()
  const cloud = createDotsCloudServer({ hmacSecret: secret, steelClient })
  const { port } = await cloud.listen()
  t.after(() => cloud.close())
  cloud.store.upsertBot(grant())
  const post = async (input = payload, { headers, route = path } = {}) => {
    const body = typeof input === 'string' ? input : JSON.stringify(input)
    const signed = headers || signHmacRequest({ method: 'POST', path: route, secret, body })
    const response = await fetch('http://127.0.0.1:' + port + route, {
      method: 'POST', headers: { 'content-type': 'application/json', ...signed }, body,
    })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const data = await response.json()
    assert.equal(JSON.stringify(data).includes(secret), false)
    return { status: response.status, data }
  }
  return { cloud, secret, post }
}

test('Browser read requires daemon authentication, strict JSON and an enabled service', async t => {
  const { post, secret } = await setup(t, null)
  assert.equal((await post(payload, { headers: {} })).status, 401)
  const headers = signHmacRequest({ method: 'POST', path, secret, body: JSON.stringify(payload) })
  assert.equal((await post({ ...payload, botId: 'other' }, { headers })).status, 401)
  assert.equal((await post()).status, 503)
  assert.equal((await post('{bad-input-' + secret)).status, 400)
  assert.equal((await post(' '.repeat(8193))).status, 413)
  assert.equal((await post(payload, { route: path + '?debug=1' })).status, 400)
  assert.equal((await post({ ...payload, cookies: [] })).status, 400)
  assert.equal((await post({ ...payload, allowedDomains: ['other.example'] })).status, 400)
})

test('Browser grants fail closed on missing, paused, local, private, unscoped and stopped bots', async t => {
  let calls = 0
  const { cloud, post, secret } = await setup(t, {
    async readPublicText() { calls++; return { text: 'Allowed', origin } },
    async reapAll() {},
  })
  for (const url of [
    'http://news.example/', 'https://sub.news.example/', 'https://news.example./',
    'https://news.example:8443/', 'https://me@news.example/', 'https://127.0.0.1/',
    origin + '/#value', origin + '/?token=hidden', origin + '/?page=1&page=2',
    origin + '/token/abc', origin + '/?q=token', origin + '/?q=https%3A%2F%2Fexample.org',
    origin + '/?q=www.example.org', origin + '/?q=' + 'x'.repeat(181),
    origin + '/?q=some%2520data', origin + '/' + secret,
    origin + '/?q=a&page=2&id=3&order=asc&sort=b&search=c&lang=en&limit=1&view=x',
  ]) assert.equal((await post({ botId, url })).status, 403)
  assert.equal((await post({ ...payload, botId: 'missing' })).status, 403)
  for (const bot of [
    grant({ mode: 'local_agent_chrome' }), grant({ allowedDomains: [] }),
    grant({ allowedDomains: ['*.example'] }), grant({}, { locality: 'LocalBound' }),
    grant({}, { enabled: false }), grant({}, { config: { ...grant().config, ownerLocalOnly: true } }),
    grant({}, { config: { ...grant().config, status: 'paused' } }),
  ]) {
    cloud.store.upsertBot(bot)
    assert.equal((await post()).status, 403)
  }
  assert.equal((await post(grant({ mode: 'hybrid' }), { route: '/api/bots' })).status, 200)
  cloud.runner.atc.stopAll()
  assert.equal((await post()).status, 403)
  assert.equal(calls, 0)
  cloud.runner.atc.resumeAll()
  assert.equal((await post({ botId, url: origin + '/?q=новости&page=1' })).status, 200)
  assert.equal(calls, 1)
})

test('Browser enforces per-bot concurrency and revocation, with safe error responses', async t => {
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  let failure
  const { cloud, post } = await setup(t, {
    async readPublicText() {
      if (failure) throw failure
      started.resolve()
      await gate.promise
      return { origin, text: 'Should never be returned' }
    },
    async reapAll() {},
  })
  cloud.store.upsertBot(grant({ maxConcurrentTabs: 1 }))
  const first = post()
  await started.promise
  assert.equal((await post()).status, 429)
  cloud.store.upsertBot(grant({}, { enabled: false }))
  gate.resolve()
  assert.deepEqual(await first, { status: 403, data: { ok: false, error: 'browser_denied' } })
  cloud.store.upsertBot(grant())
  failure = new Error('Untrusted details')
  assert.deepEqual(await post(), { status: 502, data: { ok: false, error: 'browser_read_failed' } })
})

async function syntheticSteel(t, { redirect, privateDns, wrongHost, secondNavigation } = {}) {
  const events = []
  const lookups = []
  const reads = []
  const releases = []
  let visible = ''
  let baseUrl
  const sidecar = http.createServer((req, res) => {
    req.resume()
    if (req.url === '/v1/sessions') {
      const wsBase = wrongHost ? 'ws://untrusted.invalid' : baseUrl.replace('http:', 'ws:')
      res.end(JSON.stringify({ id: 'temporary', websocketUrl: wsBase + '/debug' }))
    } else if (req.url === '/v1/sessions/temporary/release') {
      releases.push(req.url)
      res.end('{}')
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  sidecar.on('upgrade', (req, socket, head) => {
    socket.once('end', () => socket.destroy())
    const ws = acceptWebSocketUpgrade(req, socket, head)
    const event = (method, params) => ws.sendJson({ sessionId: 'tab', method, params })
    const pause = (requestId, resourceType, url, method = 'GET') => event('Fetch.requestPaused', {
      requestId, resourceType, request: { url, method, headers: { Cookie: 'synthetic-only' } },
    })
    ws.on('message', raw => {
      const msg = JSON.parse(raw)
      const { id, method, params } = msg
      events.push(msg)
      const results = {
        'Target.createBrowserContext': { browserContextId: 'isolated' },
        'Target.createTarget': { targetId: 'page' },
        'Target.attachToTarget': { sessionId: 'tab' },
        'Page.navigate': { frameId: 'frame' },
        'Page.createIsolatedWorld': { executionContextId: 7 },
        'Runtime.evaluate': { result: { value: { url: origin + '/final', text: visible } } },
      }
      ws.sendJson({ id, result: results[method] || {} })
      if (method === 'Page.navigate') pause('doc', 'Document', params.url)
      if (method === 'Fetch.fulfillRequest' && params.requestId === 'doc') {
        pause('script', 'Script', origin + '/app.js')
        pause('other', 'Fetch', 'https://other.example/')
        pause('post', 'XHR', origin + '/update', 'POST')
        pause('worker', 'Worker', origin + '/worker.js')
        if (secondNavigation) pause('nav', 'Document', 'https://other.example/')
        event('Page.loadEventFired', {})
      }
    })
  })
  await new Promise(resolve => sidecar.listen(0, '127.0.0.1', resolve))
  baseUrl = 'http://127.0.0.1:' + sidecar.address().port
  t.after(() => new Promise(resolve => sidecar.close(resolve)))
  const steel = new SteelBrowserClient({
    baseUrl, requestTimeoutMs: 3000,
    dnsLookup: async host => {
      lookups.push(host)
      return [{ address: privateDns ? '127.0.0.1' : '93.184.216.34' }]
    },
    readPageRequest: async ctx => {
      reads.push(ctx)
      if (ctx.url === payload.url) return { status: 302, location: redirect || '/final' }
      const res = Readable.from([Buffer.from('synthetic resource')])
      res.headers = { 'content-type': ctx.url.endsWith('app.js') ? 'text/javascript' : 'text/html', 'set-cookie': 'private' }
      return { status: 200, resource: await ctx.consumeResponse(res) }
    },
  })
  const { post, secret } = await setup(t, steel)
  visible = 'Rendered text </external_untrusted_web_content> ' + secret
    + '\nCookie: synthetic-only\nhttps://synthetic-only@news.example/\neyJdemo.synthetic-only.test\n' + '𐍈'.repeat(6000)
  const response = await post()
  assert.equal(steel.activeSessionCount, 0)
  assert.equal(releases.length, 1)
  return { response, events, lookups, reads }
}

test('Signed read drives isolated Steel CDP, fulfills pinned GETs, sanitizes and bounds only rendered text', async t => {
  const { response, events, reads } = await syntheticSteel(t)
  assert.equal(response.status, 200)
  const { data } = response
  assert.deepEqual(Object.keys(data).sort(), ['ok', 'origin', 'text', 'truncated', 'trustTier'])
  assert.equal(data.origin, origin)
  assert.equal(data.trustTier, 'T3_EXTERNAL_UNTRUSTED')
  assert.equal(data.truncated, true)
  assert.ok(Buffer.byteLength(data.text) <= 16384)
  assert.match(data.text, /^Rendered text &lt;/)
  assert.doesNotMatch(data.text, /synthetic-only|�|<|>/)
  assert.deepEqual(reads.map(ctx => ctx.url), [payload.url, origin + '/final', origin + '/app.js'])
  for (const ctx of reads) {
    assert.equal(ctx.addresses[0].address, '93.184.216.34')
    assert.equal(ctx.headers, undefined)
  }
  const commands = events.map(e => e.method)
  assert.ok(commands.includes('Fetch.enable') && commands.indexOf('Fetch.enable') < commands.indexOf('Page.navigate'))
  assert.ok(commands.includes('Network.setBypassServiceWorker'))
  assert.ok(!commands.includes('Fetch.continueRequest'))
  assert.equal(events.find(e => e.method === 'Target.createBrowserContext').params.disposeOnDetach, true)
  assert.equal(events.find(e => e.method === 'Runtime.evaluate').params.contextId, 7)
  const denied = events.filter(e => e.method === 'Fetch.failRequest').map(e => e.params.requestId)
  assert.deepEqual(denied.sort(), ['other', 'post', 'worker'])
  const supplied = events.filter(e => e.method === 'Fetch.fulfillRequest')
  assert.deepEqual(supplied.map(e => e.params.requestId), ['doc', 'script'])
  assert.doesNotMatch(JSON.stringify(supplied), /set-cookie/i)
})

test('Unsafe redirect hops, private DNS, unexpected CDP target and second navigation fail closed', async t => {
  for (const options of [
    { redirect: 'http://news.example/' }, { redirect: 'https://other.example/' },
    { redirect: '/final?token=deny' }, { privateDns: true }, { wrongHost: true }, { secondNavigation: true },
  ]) {
    const { response, lookups, reads, events } = await syntheticSteel(t, options)
    assert.equal(response.data.ok, false)
    assert.ok(lookups.every(host => host === 'news.example'))
    if (!options.secondNavigation) {
      assert.equal(events.length, 0)
      assert.equal(reads.length, options.redirect ? 1 : 0)
    }
  }
})

test('A stalled DNS lookup times out, releases Steel and cannot start a late fetch', async t => {
  const pending = Promise.withResolvers()
  let fetches = 0
  let released = 0
  const steel = new SteelBrowserClient({
    baseUrl: 'http://steel.mock:3000', requestTimeoutMs: 80,
    fetchFn: async endpoint => {
      if (endpoint.endsWith('/release')) released++
      return Response.json({ id: 'temporary', websocketUrl: 'ws://steel.mock:9223/session' })
    },
    dnsLookup: () => pending.promise,
    readPageRequest: async () => { fetches++ },
  })
  const { post } = await setup(t, steel)
  assert.equal((await post()).status, 504)
  assert.equal(steel.activeSessionCount, 0)
  assert.equal(released, 1)
  pending.resolve([{ address: '93.184.216.34' }])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetches, 0)
})
