import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { UsageLedger } from '../core/ledger.js'
import { normalizeMoonshotBalance } from '../core/providers/moonshot.js'
import { normalizeOpenAiQuota, parseOpenAiCosts } from '../core/providers/openai.js'
import { extractRateLimitWindows, parseGatewayBillingPayload, parseRateLimitReset } from '../core/providers/metered-shared.js'
import { priceTokenUsage } from '../core/pricing.js'

function makeTempDir(t, prefix = 'dsh-mq-v050-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createV050Harness(t, opts = {}) {
  let route
  const cleanups = []
  let remoteService = null
  const listeners = new Map()
  const refs = new Map(Object.entries(opts.refs ?? {}))
  const records = new Map(Object.entries(opts.records ?? {}))
  let loaderEntries = opts.loaderEntries ?? []
  let llmProviders = opts.llmProviders ?? []
  let configurableProviders = opts.configurableProviders ?? []
  let defaultSel = opts.defaultSelection ?? null

  class FakeTypertRemoteService {
    constructor(serviceCtx, serviceName) {
      this.ctx = serviceCtx
      this.serviceName = serviceName
      remoteService = this
    }
  }

  const ctx = {
    get(name) {
      if (name === 'credentials') return ctx.credentials
      if (name === 'connection') return ctx.connection
      if (name === 'loader') return { entries: () => loaderEntries }
      if (name === 'llm') {
        return {
          listProviders: () => llmProviders,
          listConfigurableProviders: () => configurableProviders,
        }
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => defaultSel }
      }
      if (name === 'subprocess') return opts.subprocess
      return undefined
    },
    credentials: {
      async resolve(ref) {
        const val = refs.get(String(ref))
        return val === undefined ? undefined : { value: val }
      },
      async readRecord(key) {
        return records.get(String(key))
      },
      async listRecords() {
        return [...records.entries()].map(([key, rec]) => ({ key, kind: rec.kind }))
      },
    },
    connection: {
      fetch: {
        register(entry) {
          route = entry
          return () => {}
        },
      },
    },
    effect(cb) { cleanups.push(cb()) },
    on(name, cb) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(cb)
      return () => { listeners.get(name)?.delete(cb) }
    },
  }

  t.after(() => { for (const fn of cleanups.reverse()) fn?.() })
  apply(ctx, {
    allowCodexRpc: false,
    allowKeychain: false,
    startupDelayMs: 60_000,
    ...(opts.config ?? {}),
  }, {
    TypertRemoteService: FakeTypertRemoteService,
  })

  return {
    ctx,
    getRoute: () => route,
    getRemoteService: () => remoteService,
    async request(query = '', { method = 'GET', headers = {}, body = undefined, signal = undefined } = {}) {
      const req = new Request(`https://localhost/api/model-quota${query}`, { method, headers, body, signal })
      return route.fetch(req)
    },
    async json(query = '', optsArg = {}) {
      const res = await this.request(query, optsArg)
      return { status: res.status, data: await res.json() }
    },
    setLoaderEntries(next) { loaderEntries = next },
    setLlmProviders(next) { llmProviders = next },
    setConfigurableProviders(next) { configurableProviders = next },
    setDefaultSelection(next) { defaultSel = next },
    setRef(name, value) {
      if (value === undefined) refs.delete(name)
      else refs.set(name, value)
      for (const cb of listeners.get('credentials/reference-updated') ?? []) cb(name)
    },
    setRecord(key, value) {
      if (value === undefined) records.delete(key)
      else records.set(key, value)
      for (const cb of listeners.get('credentials/record-updated') ?? []) cb(key)
    },
    emit(name, ...args) {
      for (const cb of listeners.get(name) ?? []) cb(...args)
    },
    /** Invoke the registered `llm/stream` waterfall listeners exactly like DSH `LlmRuntime`. */
    async runLlmStream(options, chunks) {
      const frozenOpts = Object.freeze({ ...options })
      const cbs = [...(listeners.get('llm/stream') ?? [])]
      let base = async function* () {
        for (const ch of chunks) yield ch
      }
      for (let i = cbs.length - 1; i >= 0; i--) {
        const nextFn = base
        const fn = cbs[i]
        base = () => fn(frozenOpts, nextFn)
      }
      const received = []
      for await (const ch of base()) received.push(ch)
      return received
    },
    stop: () => { for (const fn of cleanups.splice(0).reverse()) fn?.() },
  }
}

test('OpenAI API adapter: standard key + $200 prepaid budget + live llm/stream spend deduction + disk persistence (zero secrets) + 429/exhausted alerts', async (t) => {
  const cacheDir = makeTempDir(t, 'dsh-mq-openai-')
  const secretKey = 'sk-proj-NEVER-ON-DISK-OPENAI-TEST'
  let modelsHits = 0
  let modelsStatus = 200

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const href = String(url)
    if (href === 'https://api.openai.com/v1/models') {
      modelsHits++
      assert.equal(init.headers.Authorization, `Bearer ${secretKey}`)
      if (modelsStatus === 401) return new Response('unauthorized', { status: 401 })
      return Response.json({ data: [{ id: 'gpt-6.3-astra' }] }, {
        headers: {
          'x-ratelimit-limit-requests': '500',
          'x-ratelimit-remaining-requests': '499',
          'x-ratelimit-reset-requests': '12s',
        },
      })
    }
    throw new Error(`Unexpected URL ${href}`)
  })

  const h = createV050Harness(t, {
    refs: { OPENAI_API_KEY: secretKey },
    loaderEntries: [{
      options: {
        id: 'llm-pi-ai',
        name: '@deepseek-ai/dsh-llm-pi-ai',
        config: {
          providers: {
            openai: {
              displayName: 'OpenAI API',
              api: 'openai-responses',
              baseURL: 'https://api.openai.com/v1',
              apiKeyEnv: 'OPENAI_API_KEY',
            },
          },
        },
      },
    }],
    config: { cacheDir, diskCache: true, postTurnRefreshDelayMs: 60_000 },
  })

  // 1. OpenAI API is auto-discovered immediately with rate-limit header window!
  const initial = await h.json('?provider=openai', { method: 'POST' })
  assert.equal(initial.status, 200)
  assert.equal(initial.data.status, 'ok')
  assert.equal(initial.data.provider.adapter, 'openai')
  assert.equal(initial.data.provider.shortLabel, 'OpenAI')
  assert.equal(initial.data.provider.supportsBudget, true)
  assert.equal(modelsHits, 1)
  assert.equal(JSON.stringify(initial.data).includes(secretKey), false)

  // 2. Set $200 prepaid credit via authenticated HTTP endpoint (rejects missing CSRF header!)
  const badCsrf = await h.request('?budget=1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'openai', amountUsd: 200, period: 'prepaid' }),
  })
  assert.equal(badCsrf.status, 400)

  const setRes = await h.json('?budget=1', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-model-quota': 'budget' },
    body: JSON.stringify({ provider: 'openai', amountUsd: 200, period: 'prepaid' }),
  })
  assert.equal(setRes.status, 200)
  assert.equal(setRes.data.budget.amountUsd, 200)
  assert.equal(setRes.data.budget.period, 'prepaid')
  assert.equal(setRes.data.snapshot.kind, 'windows')
  assert.equal(setRes.data.snapshot.windows[0].cap, 200)
  assert.equal(setRes.data.snapshot.windows[0].remaining, 200)
  assert.equal(setRes.data.snapshot.windows[0].remainingPercent, 100)
  assert.equal(setRes.data.snapshot.windows[0].unitKind, 'usd')
  // Reprojected instantaneously without extra /v1/models network call!
  assert.equal(modelsHits, 1)

  // 3. Simulate a real `llm/stream` turn on `gpt-6.3-astra`:
  //    1,000,000 input (>272k long-context tier -> $16/1M = $16) + 100,000 output ($60/1M = $6) = $22!
  const events = []
  const unsub = h.ctx.localModelQuota.subscribe(ev => events.push(ev))
  const yielded = await h.runLlmStream(
    { provider: 'openai', model: 'gpt-6.3-astra' },
    [
      { type: 'text-delta', index: 0, text: 'hello' },
      { type: 'usage', usage: { inputTokens: 1_000_000, outputTokens: 100_000 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  )
  assert.equal(yielded.length, 3, 'Stream waterfall must pass through all chunks transparently')
  assert.ok(events.some(e => e.type === 'telemetry' && e.providerId === 'openai'))
  assert.equal(modelsHits, 1, 'Live spend deduction must NOT spam /v1/models on every turn!')

  const afterTurn = await h.json('?provider=openai')
  assert.equal(afterTurn.data.snapshot.windows[0].used, 22)
  assert.equal(afterTurn.data.snapshot.windows[0].remaining, 178)
  assert.equal(afterTurn.data.snapshot.windows[0].remainingPercent, 89)
  unsub()

  // 4. Simulate live `QUOTA_EXCEEDED` error from `llm/stream` -> immediately reports 0% critical!
  await h.runLlmStream(
    { provider: 'openai', model: 'gpt-6.3-astra' },
    [{ type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXCEEDED', status: 429, message: 'credit_balance_exhausted' } } }],
  )
  const exhausted = await h.json('?provider=openai')
  assert.equal(exhausted.data.snapshot.plan, 'Quota Exhausted')
  assert.equal(exhausted.data.snapshot.summary.remainingPercent, 0)
  assert.equal(exhausted.data.snapshot.summary.tone, 'critical')

  // 5. Flush to disk, verify ledger.json permissions & zero secrets, and verify restart retains $200 budget & $15 spend!
  h.stop()
  const ledgerPath = join(cacheDir, 'ledger.json')
  const ledgerRaw = readFileSync(ledgerPath, 'utf8')
  assert.equal(ledgerRaw.includes(secretKey), false)
  if (process.platform !== 'win32') {
    assert.equal(statSync(ledgerPath).mode & 0o777, 0o600)
  }

  const h2 = createV050Harness(t, {
    refs: { OPENAI_API_KEY: secretKey },
    loaderEntries: [{
      options: {
        id: 'llm-pi-ai',
        name: '@deepseek-ai/dsh-llm-pi-ai',
        config: { providers: { openai: { baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' } } },
      },
    }],
    config: { cacheDir, diskCache: true },
  })
  const afterRestart = await h2.json('?provider=openai', { method: 'POST' })
  assert.equal(afterRestart.data.budget.amountUsd, 200)
  assert.equal(afterRestart.data.snapshot.windows[0].used, 22)
  assert.equal(afterRestart.data.snapshot.windows[0].remaining, 178)

  // 6. Revoked API key returns `quota/no-auth`!
  modelsStatus = 401
  const revoked = await h2.json('?provider=openai&force=1', { method: 'POST' })
  assert.equal(revoked.data.status, 'error')
  assert.equal(revoked.data.error.code, 'quota/no-auth')
})

test('OpenAI Admin Key (/v1/organization/costs), Moonshot balance, and custom OpenAI-compatible gateway billing probe', async (t) => {
  const now = Date.now()
  const nowSec = Math.floor(now / 1000)
  const parsedCosts = parseOpenAiCosts({
    data: [
      { start_time: nowSec - 60, results: [{ amount: { value: 4.25 } }, { amount: { value: 1.75 } }] },
    ],
  }, now)
  assert.equal(parsedCosts.todayUsd, 6)
  assert.equal(parsedCosts.monthUsd, 6)

  const snapWithBudget = normalizeOpenAiQuota({
    authoritativeSpend: parsedCosts,
    budget: { amountUsd: 200, period: 'monthly', baselineSpendUsd: 0 },
  }, { now })
  assert.equal(snapWithBudget.kind, 'windows')
  assert.equal(snapWithBudget.windows[0].used, 6)
  assert.equal(snapWithBudget.windows[0].remaining, 194)
  assert.equal(snapWithBudget.windows[0].remainingPercent, 97)

  const moonshot = normalizeMoonshotBalance({
    status: true,
    data: { available_balance: 42.5, cash_balance: 30, voucher_balance: 12.5 },
  })
  assert.equal(moonshot.kind, 'balance')
  assert.equal(moonshot.balance.formatted, '$42.50')
  assert.equal(moonshot.balance.breakdown.length, 2)

  // Rate-limit header parser & gateway billing payload parser
  assert.ok(parseRateLimitReset('6m0s', 1_000_000) === 1_360_000)
  assert.ok(parseRateLimitReset('500ms', 1_000_000) === 1_000_500)
  const rlWins = extractRateLimitWindows(new Headers({
    'x-ratelimit-limit-tokens': '100000',
    'x-ratelimit-remaining-tokens': '25000',
    'x-ratelimit-reset-tokens': '30s',
  }), 1_000_000)
  assert.equal(rlWins.length, 1)
  assert.equal(rlWins[0].remainingPercent, 25)

  const gw = parseGatewayBillingPayload({ total_granted: 200, total_used: 35, total_available: 165 })
  assert.equal(gw.total, 165)

  // Live Admin key fetch + custom gateway 1-time billing probe
  let probeHits = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const href = String(url)
    if (href.startsWith('https://api.openai.com/v1/organization/costs')) {
      assert.equal(init.headers.Authorization, 'Bearer sk-admin-test-123')
      return Response.json({
        data: [{ start_time: nowSec - 30, results: [{ amount: { value: 12.5 } }] }],
      })
    }
    if (href === 'https://gateway.example.com/v1/dashboard/billing/credit_grants') {
      probeHits++
      return Response.json({ total_granted: 200, total_used: 20, total_available: 180 })
    }
    throw new Error(`Unexpected URL ${href}`)
  })

  const h = createV050Harness(t, {
    refs: {
      OPENAI_API_KEY: 'sk-proj-abc',
      OPENAI_ADMIN_KEY: 'sk-admin-test-123',
      ACME_API_KEY: 'acme-key-1',
    },
    loaderEntries: [
      {
        options: {
          id: 'llm-pi-ai',
          name: '@deepseek-ai/dsh-llm-pi-ai',
          config: { providers: { openai: { apiKeyEnv: 'OPENAI_API_KEY' } } },
        },
      },
      // DSH 0.3 `@deepseek-ai/dsh-llm-pi-ai/provider` single-row provider!
      {
        options: {
          id: 'llm-pi-ai-acme',
          name: '@deepseek-ai/dsh-llm-pi-ai/provider',
          config: {
            provider: 'acme-gateway',
            displayName: 'Acme Gateway',
            baseURL: 'https://gateway.example.com/v1',
            apiKeyEnv: 'ACME_API_KEY',
          },
        },
      },
    ],
  })

  const oa = await h.json('?provider=openai', { method: 'POST' })
  assert.equal(oa.data.status, 'ok')
  assert.equal(oa.data.snapshot.plan, 'Organization Costs')
  assert.equal(oa.data.snapshot.balance.formatted, '$12.50')

  // Single-row `@deepseek-ai/dsh-llm-pi-ai/provider` auto-discovered & upgraded via gateway billing probe!
  const acme = await h.json('?provider=acme-gateway', { method: 'POST' })
  assert.equal(acme.data.status, 'ok')
  assert.equal(acme.data.provider.adapter, 'metered-api')
  assert.equal(acme.data.snapshot.kind, 'balance')
  assert.equal(acme.data.snapshot.balance.formatted, '$180.00')
  assert.equal(probeHits, 1)
})

test('Agnostic discovery: listConfigurableProviders enrichment, late Anthropic OAuth fix, Hero defaultSelection fix, dynamic registerAdapter & Gateway Remote Stream push', async (t) => {
  let claudeCalls = 0
  let customFetches = 0
  let zaiCalls = 0

  t.mock.method(globalThis, 'fetch', async (url) => {
    const href = String(url)
    if (href.includes('api.anthropic.com/api/oauth/usage')) {
      claudeCalls++
      return Response.json({ five_hour: { utilization: 10, resets_at: '2026-12-20T00:00:00Z' } })
    }
    if (href.includes('api.z.ai')) {
      zaiCalls++
      return Response.json({
        code: 200,
        success: true,
        data: { level: 'pro', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 100, currentValue: 20, remaining: 80, percentage: 20 }] },
      })
    }
    throw new Error(`Unexpected URL ${href}`)
  })

  const h = createV050Harness(t, {
    refs: { ZAI_API_KEY: 'zai-k', GROQ_API_KEY: 'groq-k' },
    defaultSelection: { provider: 'groq', model: 'llama-4' },
    // Start WITHOUT anthropic (reproduces the old permanent-false startup race!)
    loaderEntries: [
      { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { zai: {} } } } },
      { options: { id: 'third-party-groq', name: '@community/dsh-llm-groq', config: { profile: { apiKeyEnv: 'GROQ_API_KEY' } } } },
    ],
    llmProviders: [
      { id: 'zai', name: 'Z.AI' },
      { id: 'groq', name: 'Groq Cloud' },
    ],
    configurableProviders: [
      { provider: 'zai', displayName: 'Z.AI GLM', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'zai'], defaultBaseURL: 'https://api.z.ai/api/coding/paas/v4', nativeAuth: { env: ['ZAI_API_KEY'], oauth: false } },
      // Dormant catalog provider NOT in llmProviders/loader -> MUST NOT appear as phantom active target!
      { provider: 'baseten', displayName: 'Baseten', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'baseten'], defaultBaseURL: 'https://inference.baseten.co/v1', nativeAuth: { env: ['BASETEN_API_KEY'], oauth: false } },
      // Generic third-party plugin discovered purely through `listConfigurableProviders()` + `settingsNs`/`settingsPath`!
      { provider: 'groq', displayName: 'Groq Cloud', settingsNs: 'third-party-groq', settingsPath: ['profile'], defaultBaseURL: 'https://api.groq.com/openai/v1', nativeAuth: { env: ['GROQ_API_KEY'], oauth: false } },
    ],
    config: { postTurnRefreshDelayMs: 15, minRefreshCooldownMs: 0 },
  })

  // 1. Open owner-only Gateway Remote Stream (`localModelQuotaStream/follow`) and verify `/api/model-quota?stream=1` never opens SSE!
  const nonSseRes = await h.request('?stream=1', { method: 'GET', headers: { accept: 'text/event-stream' } })
  assert.equal(nonSseRes.status, 200)
  assert.doesNotMatch(nonSseRes.headers.get('content-type') || '', /text\/event-stream/, 'must never hold an indefinite /api SSE stream')

  const remoteSvc = h.getRemoteService()
  assert.ok(remoteSvc, 'must register TypertRemoteService')
  assert.equal(remoteSvc.serviceName, 'localModelQuotaStream')
  const streamAbort = new AbortController()
  assert.throws(() => remoteSvc.follow(streamAbort.signal), /Owner/)
  remoteSvc.ctx.invocation = { peer: { principal: { kind: 'owner' } } }
  const remoteStream = remoteSvc.follow(streamAbort.signal)
  const baselineFrame = (await remoteStream.next()).value
  assert.equal(baselineFrame.type, 'baseline')
  const helloData = baselineFrame.payload
  // Dormant `baseten` is NOT present; `zai` (enriched with defaultBaseURL & ZAI_API_KEY!) and `groq` (third-party!) ARE present!
  const initIds = helloData.availableProviders.map(p => p.id)
  assert.ok(initIds.includes('zai'))
  assert.ok(initIds.includes('groq'))
  assert.equal(initIds.includes('baseten'), false)

  // 2. Hero-screen default GET (no ?provider=) resolves `defaultSelection` (`groq`) instead of flashing Z.AI!
  const hero = await h.json('')
  assert.equal(hero.data.provider.id, 'groq')

  // 3. Post-turn automatic refresh via `llm/stream` on `zai`!
  const zaiBefore = zaiCalls
  await h.runLlmStream({ provider: 'zai', model: 'glm-5' }, [{ type: 'finish', reason: { kind: 'stop' } }])
  await new Promise(r => setTimeout(r, 60))
  assert.equal(zaiCalls, zaiBefore + 1, 'Completed turn on Z.AI must trigger debounced post-turn refresh!')

  // 4. Late-added Anthropic OAuth AFTER startup (verifies permanent-false race fix!)
  h.setLoaderEntries([
    { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { zai: {}, anthropic: {} } } } },
  ])
  h.setRecord('llm-pi-ai/anthropic', { kind: 'grant', payload: { accessToken: 'late-oauth-token', subscriptionType: 'max_5x' } })
  await new Promise(r => setTimeout(r, 40))
  const lateAnth = await h.json('?provider=anthropic', { method: 'GET' })
  assert.equal(lateAnth.data.status, 'ok')
  assert.equal(lateAnth.data.provider.adapter, 'claude-code')
  assert.equal(lateAnth.data.snapshot.summary.remainingPercent, 90)
  assert.ok(claudeCalls >= 1)

  // 5. Runtime `registerAdapter` + `registerDiscoverySource` + SSE push notification!
  const unregSource = h.ctx.localModelQuota.registerDiscoverySource(() => [
    { providerId: 'stellar-cloud', providerName: 'Stellar Cloud', baseURL: 'https://stellar.example.com' },
  ])
  const unregAdapter = h.ctx.localModelQuota.registerAdapter({
    id: 'stellar',
    label: 'Stellar Cloud',
    shortLabel: 'Stellar',
    priority: 5,
    match: (d) => (d.providerId === 'stellar-cloud' ? 99 : 0),
    cacheKey: (t) => `stellar:${t.providerId}`,
    async fetch(target) {
      customFetches++
      return {
        project: () => ({
          providerId: target.providerId,
          adapter: 'stellar',
          providerName: 'Stellar Cloud',
          kind: 'windows',
          plan: 'Enterprise',
          windows: [{ id: 's-1', window: 'daily', remainingPercent: 77, usedPercent: 23, nextResetTime: null }],
          secondaryGroups: [],
          extras: [],
          summary: { mode: 'percent', remainingPercent: 77, primaryWindow: 'daily', balanceText: null, tone: 'ok' },
        }),
      }
    },
  })

  const stellar = await h.json('?provider=stellar-cloud', { method: 'POST' })
  assert.equal(stellar.data.status, 'ok')
  assert.equal(stellar.data.provider.shortLabel, 'Stellar')
  assert.equal(stellar.data.snapshot.summary.remainingPercent, 77)
  assert.ok(customFetches >= 1)
  assert.ok(h.ctx.localModelQuota.listAdapters().some(a => a.id === 'stellar'))

  // Gateway Remote Stream received real-time `update` frames!
  const updateFrame = (await remoteStream.next()).value
  assert.equal(updateFrame.type, 'update')

  // 6. Direct `reportTelemetry` snapshot push callback!
  const pushed = h.ctx.localModelQuota.reportTelemetry('stellar-cloud', {
    snapshot: {
      providerId: 'stellar-cloud',
      adapter: 'stellar',
      providerName: 'Stellar Cloud',
      kind: 'windows',
      plan: 'Enterprise',
      windows: [{ id: 's-1', window: 'daily', remainingPercent: 55, usedPercent: 45, nextResetTime: null }],
      secondaryGroups: [],
      extras: [],
      summary: { mode: 'percent', remainingPercent: 55, primaryWindow: 'daily', balanceText: null, tone: 'ok' },
    },
  })
  assert.equal(pushed, true)
  assert.equal(h.ctx.localModelQuota.getProviderQuota('stellar-cloud').remainingPercent, 55)

  // Unregister custom adapter + source cleanly
  unregAdapter()
  unregSource()
  assert.equal(h.ctx.localModelQuota.listAdapters().some(a => a.id === 'stellar'), false)

  streamAbort.abort()
  await remoteStream.return?.()
})

test('pricing calculator prices GPT-6 tiered models accurately and leaves unknown models unpriced', () => {
  const normal = priceTokenUsage('gpt-6.3-astra', { inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 100_000 })
  assert.equal(normal.priced, true)
  // 0.1M * 8 ($0.8) + 0.05M * 40 ($2.0) + 0.1M * 0.4 ($0.04) = $2.84
  assert.equal(normal.usd, 2.84)

  // Long context tier (>272,000 prompt tokens: $16 input, $60 output)
  const tiered = priceTokenUsage('gpt-6.3-astra', { inputTokens: 300_000, outputTokens: 10_000 })
  assert.equal(tiered.priced, true)
  // 0.3M * 16 ($4.8) + 0.01M * 60 ($0.6) = $5.40
  assert.equal(tiered.usd, 5.4)

  const sol = priceTokenUsage('gpt-6.2-sol', { inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 100_000 })
  assert.equal(sol.usd, 0.71)
  const terra = priceTokenUsage('gpt-6.1-terra', { inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 100_000 })
  assert.equal(terra.usd, 0.355)

  const unknown = priceTokenUsage('mystery-local-model-999', { inputTokens: 1000, outputTokens: 500 })
  assert.equal(unknown.priced, false)
  assert.equal(unknown.usd, null)
  assert.equal(unknown.tokens, 1500)
})

test('UsageLedger.getStats includes reasoningTokens in totalTokens, priceTokenUsage prefers ctx.modelPricing, and currentDiscovery memoizes + invalidates on localAgentHub.onChange', async (t) => {
  // 1. UsageLedger.getStats includes reasoningTokens
  const ledger = new UsageLedger()
  ledger.recordUsage('gemini:test', {
    usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 50, reasoningTokens: 450 },
    spendUsd: 0.01,
    priced: true,
  })
  const stats = ledger.getStats('gemini:test')
  assert.equal(stats.totalTokens, 2000)
  assert.equal(stats.reasoningTokens, 450)

  // 2. priceTokenUsage queries ctx.modelPricing first and falls back cleanly when absent
  const calls = []
  const fakeModelPricing = {
    priceUsage(u) {
      calls.push(u)
      if (u.provider === 'custom-proxy') return null
      if (u.model === 'custom-cloud-model') {
        return { matched: true, matchedModel: 'p/custom-cloud-model', totalUsd: 1.234567 }
      }
      return null
    },
  }
  const viaService = priceTokenUsage(
    'custom-cloud-model',
    { inputTokens: 100, outputTokens: 50, reasoningTokens: 25 },
    null,
    { modelPricing: fakeModelPricing, providerId: 'custom-proxy' },
  )
  assert.equal(viaService.priced, true)
  assert.equal(viaService.usd, 1.234567)
  assert.equal(calls.length, 2, 'Retries without provider alias when custom provider lookup misses')

  // 3. Memoized currentDiscovery() avoids redundant scans and invalidates on localAgentHub.onChange
  let listCalls = 0
  let hubProviders = [{ id: 'codex', kind: 'codex', displayName: 'OpenAI Codex', enabled: true, ready: true, modelCount: 2, supportsSubagent: true }]
  const hubListeners = new Set()
  const cleanups = []
  let route
  const ctx = {
    get(name) {
      if (name === 'credentials') return ctx.credentials
      if (name === 'connection') return ctx.connection
      if (name === 'modelPricing') return fakeModelPricing
      if (name === 'localAgentHub') {
        return {
          listProviders: () => { listCalls++; return hubProviders },
          getCatalog: () => ({ updatedAt: 0, providers: {} }),
          onChange(fn) { hubListeners.add(fn); return () => hubListeners.delete(fn) },
        }
      }
      return undefined
    },
    credentials: { async resolve() { return undefined }, async readRecord() { return undefined }, async listRecords() { return [] } },
    connection: { fetch: { register(e) { route = e; return () => {} } } },
    effect(cb) { cleanups.push(cb()) },
    on() { return () => {} },
  }
  t.after(() => { for (const fn of cleanups.reverse()) fn?.() })
  apply(ctx, { startupDelayMs: 60_000, allowCodexRpc: false, allowKeychain: false })

  const ov1 = ctx.localModelQuota.getOverview()
  const ov2 = ctx.localModelQuota.getOverview()
  const ov3 = ctx.localModelQuota.getOverview()
  assert.equal(ov1.providers.length, 1)
  assert.equal(ov2.providers.length, 1)
  assert.equal(ov3.providers.length, 1)
  assert.equal(listCalls, 1, 'Memoized currentDiscovery() must NOT re-scan on repeated getOverview calls')

  // Emit localAgentHub.onChange -> invalidates discovery cache after debounce
  hubProviders = [
    ...hubProviders,
    { id: 'claude-code', kind: 'claude-code', displayName: 'Claude Code', enabled: true, ready: true, modelCount: 1, supportsSubagent: true },
  ]
  for (const fn of hubListeners) fn()
  await new Promise(r => setTimeout(r, 450))
  const ovAfter = ctx.localModelQuota.getOverview()
  assert.equal(ovAfter.providers.length, 2)
  assert.ok(route)
})
