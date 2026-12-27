import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { runInNewContext } from 'node:vm'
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
// Run the actual isolated-world function against a synthetic document.
function simulatePage(params, state, marker) {
  class Element {
    getAttribute(key) { return key === 'aria-label' ? this.label : null }
    hasAttribute() { return false }
    matches() { return false }
    closest() { return null }
    checkVisibility() { return true }
    getClientRects() { return [1] }
  }
  class HTMLInputElement extends Element {
    label = 'Filter'
    set value(text) { state.filter = text }
    dispatchEvent(e) { state.events.push(e.type) }
  }
  class HTMLButtonElement extends Element {
    label = 'Next page'
    click() { state.clicks++ }
  }
  const lines = [marker, 'Schedule', state.filter || '', 'email@example.org', 'secret: value']
  const controls = [new HTMLButtonElement(), new HTMLInputElement()]
  if (state.duplicate) controls.push(new HTMLButtonElement())
  if (state.form) for (const control of controls) control.form = {}
  const document = {
    body: {}, readyState: 'complete',
    querySelector: () => state.loggedIn ? null : {},
    createTreeWalker: () => ({ nextNode: () => lines.length ? { parentElement: new Element(), nodeValue: lines.shift() } : null }),
    querySelectorAll: () => controls,
  }
  const window = {}
  window.top = window
  const args = params.arguments.map(arg => arg.value)
  return runInNewContext('(' + params.functionDeclaration + ')(...args)', {
    args, document, window, location: { href: url }, HTMLInputElement, HTMLButtonElement, NodeFilter: { SHOW_TEXT: 4 }, Event,
  }, { timeout: 500 })
}

async function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dedicated-cloud-')))
  const file = join(base, 'policy.json')
  const profile = 'portal'
  const directory = join(base, 'dots-browser-' + profile)
  mkdirSync(directory, { mode: 0o700 })
  const marker = randomUUID()
  const state = { active: true, stopped: false, loggedIn: true, open: 0, closed: 0, methods: [], denied: [], events: [], clicks: 0 }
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
      if (method === 'Target.createTarget') {
        state.open++
        if (state.holdCreate) return state.holdCreate.resolve(() => reply({ targetId: 'owned' }))
        return reply({ targetId: 'owned' })
      }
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
        if (state.hang) { state.hang.resolve(); return }
        state.beforeReturn?.()
        return reply({ result: { value: simulatePage(params, state, marker) } })
      }
      reply({})
    })
  })
  const caps = { mode: 'cloud_browser', allowedDomains: ['portal.example.org'] }
  const store = {
    db: new DatabaseSync(':memory:'),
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
  t.after(() => { handler.dispose(); store.db.close(); server.closeAllConnections(); server.close(); rmSync(base, { recursive: true, force: true }) })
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

test('dedicated Linux sessions require process isolation and each browser sandbox layer', async t => {
  const { call, state, profileArgs } = await fixture(t)
  for (const flag of [
    '--disable-namespace-sandbox', '--disable-seccomp-filter-sandbox', '--disable-setuid-sandbox',
    '--disable-gpu-sandbox', '--disable-landlock-sandbox', '--disable-webnn-compiler-sandbox',
    '--no-zygote-sandbox', '--single-process', '--disable-namespace-sandbox=true',
  ]) {
    state.args = [...profileArgs, flag]
    assert.equal((await call()).status, 403)
  }
  assert.equal(state.open, 0)
  assert.ok(state.methods.every(method => method === 'Browser.getBrowserCommandLine'))
  state.args = profileArgs
  assert.equal((await call()).status, 200)
  assert.equal(state.closed, 1)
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

test('authenticated control requires a fresh operator-bound page, one-use approval and one visible non-form element', async t => {
  const { call, state, row, policy } = await fixture(t)
  const click = { action: 'click', label: 'Next page' }
  const fill = { action: 'fill', label: 'Filter' }
  const controls = [click, fill]
  const stale = await call()
  policy([{ ...row, controls }])
  const { binding } = (await call()).body
  const read = { ...probe, action: 'read', binding }
  const input = {
    ...read, action: 'control', control: click,
    approvalId: 'apr_' + 'a'.repeat(26), expiresAt: Date.now() + 120_000,
  }
  assert.notEqual(binding, stale.body.binding)
  assert.deepEqual((await call(read)).body.controls, controls)
  for (const patch of [{ approvalId: 'no' }, { expiresAt: 0 }, { expiresAt: Date.now() + 999_999 }, { secret: true }]) {
    assert.equal((await call({ ...input, ...patch })).status, 400)
  }
  const denied = async patch => assert.equal((await call({ ...input, ...patch })).status, 403)
  await denied({ binding: stale.body.binding })
  for (const control of [{ ...click, label: 'Other' }, { ...click, filter: 'Text' }, fill,
    { ...fill, filter: 'password' }, { ...fill, filter: '123456' }, { ...fill, filter: 'https://example.org/' }]) {
    await denied({ control })
  }
  assert.equal(state.clicks, 0)
  const acted = await call(input)
  assert.equal(acted.status, 200)
  assert.equal(acted.body.actionsTaken, 1)
  await denied({})
  assert.equal(state.clicks, 1)
  const filtered = await call({ ...input, approvalId: 'apr_' + 'b'.repeat(26), control: { ...fill, filter: 'Алгебра' } })
  assert.equal(filtered.status, 200)
  assert.match(filtered.body.text, /Алгебра/)
  assert.deepEqual(state.events, ['input','change'])
  state.duplicate = true
  await denied({ approvalId: 'apr_' + 'c'.repeat(26) })
  state.duplicate = false
  state.form = true
  await denied({ approvalId: 'apr_' + 'd'.repeat(26) })
  state.form = false
  state.loggedIn = false
  assert.equal((await call({ ...input, approvalId: 'apr_' + 'e'.repeat(26) })).status, 409)
  state.loggedIn = true
  for (const bad of [[click,click], [{ ...click, label: 'Save' }], [{ ...fill, extra: true }]]) {
    policy([{ ...row, controls: bad }])
    assert.equal((await call()).status, 403)
  }
  assert.equal(state.clicks, 1)
  assert.equal(state.open, state.closed)
})

test('cancel after Chrome created a tab but before its acknowledgement closes the tab without navigation', async t => {
  const { call, state } = await fixture(t)
  const controller = new AbortController()
  state.holdCreate = Promise.withResolvers()
  const run = call(probe, controller.signal)
  const acknowledge = await state.holdCreate.promise
  controller.abort()
  await new Promise(resolve => setTimeout(resolve, 10))
  acknowledge()
  assert.equal((await run).status, 504)
  assert.equal(state.open, 1)
  assert.equal(state.closed, 1)
  assert.ok(!state.methods.includes('Target.attachToTarget'))
  assert.ok(!state.methods.includes('Page.navigate'))
})

test('signed discovery lists only exact scoped pages, never account metadata, network or browser sessions', async t => {
  const { call, state, policy, row } = await fixture(t)
  const list = { action: 'discover', botId }
  const settings = { ...row, controls: [{ action: 'click', label: 'Next page' }] }
  policy([settings, { ...row, url: origin + '/lessons' }, { ...row, url: origin + '/oauth' },
    { ...row, url: origin + '/home?user=1' }, { ...row, profile: 'blocked', port: 2345, url: 'https://other.example.org/' }])
  state.dns = ['127.0.0.1']
  state.loggedIn = false
  assert.deepEqual(await call(list), { status: 200, body: { ok: true, pages: [url, origin + '/lessons'] } })
  assert.equal((await call({ ...list, botId: 'missing' })).status, 403)
  assert.equal((await call({ ...list, url })).status, 400)
  state.stopped = true
  assert.equal((await call(list)).status, 403)
  state.stopped = false
  state.active = false
  assert.equal((await call(list)).status, 403)
  assert.deepEqual(state.methods, [])
})

test('aborted cloud DNS never retains an active slot or navigates late', async t => {
  const { call, state } = await fixture(t)
  const lookup = Promise.withResolvers()
  state.dns = lookup.promise
  const stop = new AbortController()
  const pending = call(probe, stop.signal)
  stop.abort()
  assert.equal((await pending).status, 504)
  state.dns = null
  assert.equal((await call()).status, 200)
  lookup.resolve([{ address: ip, family: 4 }])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.open, 1)
  assert.equal(state.closed, 1)
})
