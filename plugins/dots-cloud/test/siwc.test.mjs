import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { createCloudAdapter } from '../src/cloud-adapter.js'
import { createDotsCloudServer } from '../src/server.js'
import { createPlan } from '../src/siwc/plan.js'
import { openRecords } from '../src/siwc/records.js'
import { serveLogin } from '../src/siwc/login.js'
import { beginSignIn, resource, signOut } from '../src/siwc/client.js'

const issuer = 'https://auth.openai.com'
const endpoint = issuer + '/api/accounts/oauth/token'
const permissions = 'offline_access resource.invoke chatgpt.tokens.use.direct openid profile email'
const account = 'personal'
const ownerId = 312345678
const session = { alias: account, ownerId, port: 14885 }
const turn = { botId: 'cloud', channelId: randomUUID(), text: 'Привет!' }
const model = 'example-model'
const timeout = { timeout: 5000 }

function fixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'siwc-test-')))
  const directory = join(temp, 'siwc')
  const records = openRecords(directory, true)
  const client = 'oaiapp_' + randomUUID()
  const profile = { profile: account, enabled: true, directory, models: [model], dailyRequests: 2 }
  const config = { telegramRemote: { ownerId, enabled: true, chatgptPlan: profile, routeIds: ['baseline'] } }
  const stub = { now: Date.now(), subject: randomUUID(), replies: [], auth: [], renewal: 0, revoked: 0 }
  const now = () => stub.now
  const secret = randomUUID()
  const flags = []
  const jose = {
    createLocalJWKSet: () => ({}),
    async jwtVerify(value, keys, options) {
      if (stub.badSignature || options.issuer !== issuer || options.audience !== client || !options.algorithms.includes('RS256')) {
        throw new Error('test signature')
      }
      return { payload: { nonce: stub.wrongNonce ? randomUUID() : stub.nonce, sub: stub.subject, iat: now() / 1000 } }
    },
  }
  const fetchFn = async (target, init) => {
    flags.push(init.redirect === 'error' && init.credentials === 'omit')
    if (target === issuer + '/.well-known/openid-configuration') return Response.json({
      issuer, token_endpoint: endpoint, jwks_uri: issuer + '/.well-known/jwks.json',
      authorization_endpoint: issuer + '/api/accounts/authorize', revocation_endpoint: issuer + '/revoke',
    })
    if (target === issuer + '/.well-known/jwks.json') return Response.json({ keys: [] })
    if (target === issuer + '/revoke') {
      stub.revoked++
      return new Response(null, { status: 200 })
    }
    if (target === endpoint) {
      const fields = new URLSearchParams(init.body)
      const refresh = fields.get('grant_type') === 'refresh_token'
      if (refresh) stub.renewal++
      const challenge = createHash('sha256').update(fields.get('code_verifier') || '').digest('base64url')
      stub.auth.push(fields.get('resource') === resource && fields.get('client_id') === client &&
        !fields.has('client_secret') && (refresh ? !fields.has('scope') : challenge === stub.challenge))
      return Response.json({
        token_type: 'Bearer', id_token: randomUUID(), access_token: secret, refresh_token: randomUUID(),
        scope: stub.deny ? 'openid email' : permissions, expires_in: 3600,
      })
    }
    if (target === resource + '/models') return Response.json({ models: [
      { visibility: 'list', slug: model, display_name: 'Test Model' },
      { visibility: 'list', slug: secret },
      { visibility: 'list', slug: 'bad-label', display_name: secret },
      { visibility: 'hidden', slug: 'hidden-model' }, { visibility: 'list', slug: 'other-model' },
    ] })
    if (target === resource + '/responses') {
      stub.replies.push(JSON.parse(init.body))
      if (stub.wait) await stub.wait.promise
      const events = [
        { type: 'response.output_text.delta', delta: 'Проверка ' + secret },
        { type: 'response.reasoning_text.delta', delta: 'never expose reasoning' },
        ...(stub.missing ? [] : [stub.event ?? { type: 'response.completed', response: { status: 'completed' } }]),
      ]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
        { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
    }
    throw new Error('unexpected network route')
  }
  const api = { records, ...session, fetchFn, jose, now }
  function callback(link) {
    const params = new URL(link).searchParams
    stub.nonce = params.get('nonce')
    stub.challenge = params.get('code_challenge')
    return new URLSearchParams({ client_id: client, code: randomUUID(), state: params.get('state') })
  }
  async function login() {
    const attempt = beginSignIn(api)
    return attempt.finish(callback(attempt.authorizeUrl), async () => true)
  }
  const plan = createPlan({ config, fetchFn, now })
  const app = createDotsCloudServer({ config })
  const adapter = createCloudAdapter({ ...app, plan, config })
  t.after(async () => {
    await app.close()
    records.close()
    rmSync(temp, { recursive: true, force: true })
  })
  return { records, callback, login, plan, app, config, adapter, flags, stub, api, profile, directory, secret }
}

test('Plan login is explicit, host-local and owner-bound. Denial, stale state, altered identity or missing scope never replace a session', async t => {
  const f = fixture(t)
  assert.equal(createPlan({ config: {} }), null)
  assert.deepEqual(f.plan.routes(), [])
  assert.equal(f.flags.length, 0)
  const first = beginSignIn(f.api)
  const params = new URL(first.authorizeUrl).searchParams
  assert.equal(params.get('client_id'), 'dynamic_agent_client')
  assert.equal(params.get('agent_name_hint'), 'Dots Cloud')
  assert.match(params.get('ext_agent_host_id'), /^urn:uuid:/)
  assert.equal(params.get('resource'), resource)
  assert.match(params.get('scope'), /chatgpt.tokens.use.direct/)
  const callback = f.callback(first.authorizeUrl)
  await assert.rejects(first.finish(new URLSearchParams({ state: 'wrong' })))
  assert.equal(f.flags.length, 0)
  callback.set('error', 'access_denied')
  await assert.rejects(first.finish(callback))
  assert.equal(f.flags.length, 0)
  for (const flag of ['badSignature', 'wrongNonce', 'deny']) {
    f.stub[flag] = true
    await assert.rejects(f.login())
    assert.deepEqual(f.plan.routes(), [])
    f.stub[flag] = false
  }
  const denied = beginSignIn(f.api)
  await assert.rejects(denied.finish(f.callback(denied.authorizeUrl), async () => false))
  assert.deepEqual(f.plan.routes(), [])
  const result = await f.login()
  assert.ok(!result.models.includes(f.secret))
  assert.ok(!JSON.stringify(f.records.read(account).models).includes(f.secret))
  const selected = f.plan.routes()
  assert.equal(selected.length, 1)
  assert.ok(f.stub.auth.every(Boolean))
  assert.ok(f.flags.every(Boolean))
  const second = beginSignIn(f.api)
  assert.equal(new URL(second.authorizeUrl).searchParams.has('agent_name_hint'), false)
  f.stub.subject = randomUUID()
  await assert.rejects(second.finish(f.callback(second.authorizeUrl), async () => true))
  assert.deepEqual(f.plan.routes(), selected)
  f.config.telegramRemote.ownerId++
  assert.deepEqual(f.plan.routes(), [])
  for (const name of readdirSync(f.directory)) {
    const file = join(f.directory, name)
    assert.equal(statSync(file).mode & 0o077, 0)
    assert.ok(!readFileSync(file).includes(f.secret))
  }
})

test('A custom route keeps its name and remains selectable with no plan sign-in', async t => {
  const f = fixture(t)
  const id = 'siwc-compatible'
  f.config.telegramRemote.chatgptPlan.enabled = false
  f.config.telegramRemote.routeIds = [id]
  const llmClient = { selectRoutes: () => [{ id, protocol: 'openai', model: 'own-model' }] }
  const adapter = createCloudAdapter({ ...f.app, config: f.config, llmClient })
  assert.equal((await adapter.describe()).modelId, id)
  assert.equal(f.flags.length, 0)
})

test('Owner cancellation releases the bot even if a provider ignores its signal', timeout, async t => {
  const f = fixture(t)
  await f.login()
  f.stub.wait = Promise.withResolvers()
  const active = { ...turn, modelId: f.plan.routes()[0].id, requestId: randomUUID() }
  const pending = assert.rejects(f.adapter.ask(active), { name: 'AbortError' })
  while (!f.stub.replies.length) await new Promise(resolve => setImmediate(resolve))
  await f.adapter.cancel(active)
  await pending
  assert.deepEqual(await f.adapter.history(active), [])
  f.stub.wait.resolve()
  await f.adapter.ask({ ...active, requestId: randomUUID() })
  assert.equal((await f.adapter.history(active)).length, 2)
})

test('Logout waits for credential rotation and revokes the current registration', timeout, async t => {
  const f = fixture(t)
  await f.login()
  const next = randomUUID()
  const another = openRecords(f.directory)
  t.after(() => another.close())
  const wait = Promise.withResolvers()
  const rotation = f.records.update(account, async old => {
    await wait.promise
    return { ...old, credentials: { ...old.credentials, refresh: next } }
  })
  let latest = false
  const logout = signOut(another, account, (url, init) => {
    if (url === issuer + '/revoke') latest = new URLSearchParams(init.body).get('token') === next
    return f.api.fetchFn(url, init)
  })
  wait.resolve()
  const [, ok] = await Promise.all([rotation, logout])
  assert.ok(ok && latest)
  assert.deepEqual(f.plan.routes(), [])
})

test('Only explicit plan selection can invoke stream inference. Separate context, usage cap, renewal and revocation endure restart', async t => {
  const f = fixture(t)
  await f.login()
  assert.equal((await f.adapter.describe()).modelId, '')
  const [{ id: modelId }] = f.plan.routes()
  const active = { ...turn, modelId }
  const reply = await f.adapter.ask(active)
  assert.equal(reply.text, 'Проверка [REDACTED]')
  const body = f.stub.replies[0]
  assert.deepEqual(Object.keys(body).sort(), ['input', 'instructions', 'model', 'store', 'stream'])
  assert.equal(body.stream, true)
  assert.equal(body.store, false)
  assert.equal(body.model, model)
  assert.deepEqual(body.input, [{ role: 'user', content: turn.text }])
  assert.deepEqual(await f.adapter.history(turn), [])
  assert.equal((await f.adapter.history(active)).length, 2)
  f.stub.now += 3600_000
  await f.adapter.ask(active)
  assert.equal(f.stub.renewal, 1)
  const restarted = createCloudAdapter({ ...f.app, config: f.config, plan: f.plan })
  await assert.rejects(restarted.ask(active), { code: 'plan_limit' })
  assert.equal(f.stub.replies.length, 2)
  assert.equal(await signOut(f.records, account, f.api.fetchFn), true)
  assert.equal(f.stub.revoked, 1)
  await assert.rejects(f.adapter.ask(active), { code: 'plan_login' })
  assert.deepEqual(f.plan.routes(), [])
  assert.equal(f.stub.replies.length, 2)
})

test('Missing terminal event and plan-limited partial responses are discarded without fallback or history', async t => {
  const f = fixture(t)
  await f.login()
  const active = { ...turn, modelId: f.plan.routes()[0].id }
  f.stub.missing = true
  await assert.rejects(f.adapter.ask(active), { code: 'incomplete' })
  f.stub.missing = false
  f.stub.event = { type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }
  await assert.rejects(f.adapter.ask(active), { code: 'plan_limit' })
  assert.deepEqual(await f.adapter.history(active), [])
  assert.equal(f.stub.replies.length, 2)
})

test('Local browser handoff rejects foreign requests. Only matching owner confirmation commits a registration', timeout, async t => {
  const f = fixture(t)
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const ready = Promise.withResolvers()
  const approval = Promise.withResolvers()
  const login = serveLogin({ ...f.api, port, ready: ready.resolve, prompt: () => approval.promise })
  const url = await ready.promise
  assert.equal((await fetch(url + 'start', { method: 'POST' })).status, 404)
  const redirect = await fetch(url + 'start', { method: 'POST', redirect: 'manual', headers: { origin: new URL(url).origin } })
  assert.equal(redirect.status, 303)
  const callback = f.callback(redirect.headers.get('location'))
  const challenge = await fetch(url + 'auth/callback?' + callback)
  const digits = /<h2>(\d{6})<\/h2>/.exec(await challenge.text())?.[1]
  assert.ok(digits && !f.plan.routes().length)
  approval.resolve(digits)
  await login
  assert.equal(f.plan.routes().length, 1)
})

test('Disconnect while a provider is responding fences late output and never silently falls back', timeout, async t => {
  const f = fixture(t)
  await f.login()
  f.stub.wait = Promise.withResolvers()
  const active = { ...turn, modelId: f.plan.routes()[0].id }
  const pending = assert.rejects(f.adapter.ask(active), { code: 'plan_login' })
  while (!f.stub.replies.length) await new Promise(resolve => setImmediate(resolve))
  await signOut(f.records, account, f.api.fetchFn)
  f.stub.wait.resolve()
  await pending
  assert.equal(f.stub.replies.length, 1)
  assert.equal(f.app.store.db.prepare("SELECT count(*) n FROM kv_state WHERE key LIKE 'telegram_history:%'").get().n, 0)
})

test('A confirmed new chat resets only this ChatGPT profile context, preserving its login, limits and ordinary API history', async t => {
  const f = fixture(t)
  await f.login()
  const [{ id: modelId }] = f.plan.routes()
  const selected = { ...turn, modelId }
  const key = 'telegram_history:' + ownerId + ':' + turn.channelId + ':' + turn.botId
  f.app.store.setKv(key, [{ role: 'user', text: 'Отдельный API' }])
  await f.adapter.ask(selected)
  const pending = f.adapter.newChat(selected)
  assert.equal(pending.plan, true)
  assert.equal(pending.count, 2)
  assert.equal(f.adapter.newChat(selected, pending.stamp).cleared, true)
  assert.deepEqual(await f.adapter.history(selected), [])
  assert.equal((await f.adapter.history(turn))[0].text, 'Отдельный API')
  assert.equal(f.plan.routes()[0].id, modelId)
  assert.equal(f.stub.replies.length, 1)
  await f.adapter.ask({ ...selected, text: 'После сброса' })
  assert.deepEqual(f.stub.replies[1].input, [{ role: 'user', content: 'После сброса' }])
  await assert.rejects(f.adapter.ask(selected), { code: 'plan_limit' })
})
