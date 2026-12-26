import http from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import assert from 'node:assert/strict'
import { acceptWebSocketUpgrade } from '../src/ws.js'
import { RedactionEngine } from '../src/vault.js'
import { createBrowserSessions } from '../src/browser-sessions.js'

const botId = 'portal'
const origin = 'https://portal.example.org'
const url = origin + '/dashboard'
const probe = { action: 'probe', botId, url }
const ip = '93.184.216.34'
async function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dedicated-cloud-')))
  const file = join(base, 'policy.json')
  const profile = 'portal'
  const directory = join(base, 'dots-browser-' + profile)
  mkdirSync(directory, { mode: 0o700 })
  const marker = randomUUID()
  const state = { active: true, stopped: false, loggedIn: true, open: 0, closed: 0, methods: [], denied: [] }
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    const wsHost = state.badEndpoint ? 'outside.invalid' : '127.0.0.1'
    res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://' + wsHost + ':' + server.address().port + '/devtools/browser/session-1' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  const row = { botId, url, profile, port, accountMarker: marker }
  const policy = rows => writeFileSync(file, JSON.stringify({ sessions: rows }), { mode: 0o600 })
  policy([row])
  const profileArgs = ['chrome','--enable-automation','--no-proxy-server','--disable-quic','--disable-extensions',
    '--disable-sync','--disable-background-networking','--headless=new','--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + directory, '--remote-debugging-port=' + port,
    '--host-resolver-rules=MAP portal.example.org ' + ip + ', MAP * ~NOTFOUND']
  server.on('upgrade', (req, socket, head) => {
    socket.on('end', () => socket.destroy())
    const ws = acceptWebSocketUpgrade(req, socket, head)
    const event = (method, params) => ws.sendJson({ sessionId: 'session', method, params })
    const doc = { requestId: 'main', resourceType: 'Document', request: { url, method: 'GET' } }
    ws.on('message', raw => {
      const { id, method, params } = JSON.parse(raw)
      const reply = result => ws.sendJson({ id, result })
      state.methods.push(method)
      if (method === 'Browser.getBrowserCommandLine') return reply({ arguments: state.args || profileArgs })
      if (method === 'Target.createTarget') { state.open++; return reply({ targetId: 'owned' }) }
      if (method === 'Target.closeTarget') {
        assert.equal(params.targetId, 'owned')
        state.closed++
        return reply({ success: true })
      }
      if (method === 'Target.attachToTarget') return reply({ sessionId: 'session' })
      if (method === 'Page.navigate') {
        state.navigation = id
        assert.equal(params.url, url)
        event('Fetch.requestPaused', doc)
        return
      }
      if (method === 'Fetch.continueRequest' && params.requestId === 'main') {
        event('Fetch.requestPaused', { ...doc, responseStatusCode: state.redirect ? 302 : 200,
          responseHeaders: [{ name: 'content-type', value: 'text/html' }] })
      }
      if (method === 'Fetch.continueResponse') {
        assert.ok(params.responseHeaders.some(h => h.name === 'Content-Security-Policy' && h.value.includes("worker-src 'none'")))
        for (const [requestId, target, verb] of [['metadata','http://169.254.169.254','GET'], ['post', origin + '/write','POST']]) {
          event('Fetch.requestPaused', { requestId, resourceType: 'XHR', request: { url: target, method: verb } })
        }
        ws.sendJson({ id: state.navigation, result: { frameId: 'root' } })
        event('Page.loadEventFired', {})
      }
      if (method === 'Fetch.failRequest') state.denied.push(params.requestId)
      if (method === 'Page.getFrameTree') return reply({ frameTree: { frame: { id: 'root', securityOrigin: origin, url: state.moved || url } } })
      if (method === 'Page.createIsolatedWorld') return reply({ executionContextId: 7 })
      if (method === 'Runtime.callFunctionOn') {
        assert.equal(params.executionContextId, 7)
        assert.ok(!params.functionDeclaration.includes(marker))
        assert.ok(params.arguments[1].value === marker)
        const ready = state.loggedIn
        if (state.hang) { state.hang.resolve(); return }
        state.beforeReturn?.()
        return reply({ result: { value: ready ? { verified: true, text: 'Schedule\n' + marker + '\nemail@example.org\nsecret: value' } : { signedOut: true } } })
      }
      reply({})
    })
  })
  const caps = { mode: 'cloud_browser', allowedDomains: ['portal.example.org'] }
  const store = {
    getBot: id => id === botId ? { enabled: state.active, locality: 'HybridPreferLocal', config: { capabilities: { browser: caps } } } : null,
    isTombstoned: () => false,
  }
  const handler = createBrowserSessions({ store, runner: { atc: { isStopped: () => state.stopped } },
    env: { DSH_DOTS_BROWSER_SESSIONS_FILE: file }, redactor: new RedactionEngine(),
    dnsLookup: async () => state.dns || [{ address: ip, family: 4 }] })
  const call = async (input = probe, signal) => {
    const result = await handler({ rawBody: JSON.stringify(input), signal })
    assert.ok(!JSON.stringify(result).includes(marker))
    return result
  }
  t.after(() => { handler.dispose(); server.closeAllConnections(); server.close(); rmSync(base, { recursive: true, force: true }) })
  return { call, handler, state, file, row, policy, directory, profileArgs }
}

test('probe returns only a binding. Read navigates fresh owned tabs, blocks unsafe resources and strips account metadata', async t => {
  const { call, state } = await fixture(t)
  const grant = await call()
  assert.equal(grant.status, 200)
  assert.deepEqual(Object.keys(grant.body).sort(), ['binding','ok','origin'])
  const result = await call({ ...probe, action: 'read', binding: grant.body.binding })
  assert.equal(result.status, 200)
  assert.equal(result.body.trustTier, 'T3_EXTERNAL_UNTRUSTED')
  assert.match(result.body.text, /Schedule/)
  assert.doesNotMatch(result.body.text, /example.org|value/)
  assert.equal(state.open, 2)
  assert.equal(state.closed, 2)
  assert.deepEqual(state.denied, ['metadata','post','metadata','post'])
  assert.ok(!state.methods.some(name => /Cookies|Storage|Capture|Target.getTargets|Browser.close|Input\./.test(name)))
})

test('cross-account, unbound, unscoped, insecure profile, DNS and foreign endpoint fail before navigation', async t => {
  const { call, state, file, policy, row, directory, profileArgs } = await fixture(t)
  for (const input of [{ ...probe, cookies: {} }, { ...probe, profile: 'other' }, { ...probe, url: url + '?id=1' },
    { ...probe, action: 'read' }, { ...probe, action: 'click' }]) assert.equal((await call(input)).status, 400)
  for (const input of [{ ...probe, url: origin + '/other' }, { ...probe, botId: 'none' }, { ...probe, action: 'read', binding: 'c'.repeat(64) }]) {
    assert.equal((await call(input)).status, 403)
  }
  state.active = false
  assert.equal((await call()).status, 403)
  state.active = true
  state.stopped = true
  assert.equal((await call()).status, 403)
  state.stopped = false
  chmodSync(file, 0o644)
  assert.equal((await call()).status, 403)
  chmodSync(file, 0o600)
  policy([row, { ...row, botId: 'other' }])
  assert.equal((await call()).status, 403)
  policy([row])
  state.badEndpoint = true
  assert.equal((await call()).status, 403)
  state.badEndpoint = false
  for (const args of [profileArgs.slice(0,-1), [...profileArgs, '--no-sandbox'], [...profileArgs, '--user-data-dir=/other']]) {
    state.args = args
    assert.equal((await call()).status, 403)
  }
  state.args = null
  state.dns = ['127.0.0.1']
  assert.equal((await call()).status, 403)
  state.dns = ['93.184.216.35']
  assert.equal((await call()).status, 403)
  state.dns = null
  rmSync(directory, { recursive: true })
  symlinkSync(tmpdir(), directory)
  assert.equal((await call()).status, 403)
  assert.equal(state.open, 0)
})

test('sign-in challenge, policy removal or changed navigation cannot leak an authenticated result', async t => {
  const { call, state, policy } = await fixture(t)
  state.redirect = true
  assert.equal((await call()).status, 409)
  state.redirect = false
  state.loggedIn = false
  assert.equal((await call()).status, 409)
  state.loggedIn = true
  state.moved = origin + '/other'
  assert.equal((await call()).status, 403)
  state.moved = null
  const grant = await call()
  state.beforeReturn = () => policy([])
  assert.equal((await call({ ...probe, action: 'read', binding: grant.body.binding })).status, 403)
  assert.equal(state.open, state.closed)
})

test('one active session per bot, abort and disposal close only the task-owned target', async t => {
  const { call, state, handler } = await fixture(t)
  for (const dispose of [false,true]) {
    state.hang = Promise.withResolvers()
    const c = new AbortController()
    const first = call(probe, c.signal)
    await state.hang.promise
    assert.equal((await call()).status, 429)
    if (dispose) handler.dispose()
    else c.abort()
    assert.equal((await first).status, 504)
    assert.equal(state.closed, state.open)
  }
  assert.equal((await call()).status, 403)
})
