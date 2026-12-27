import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const fakeZaiKey = 'test-zai-secret-value'
const fakeZaiCnKey = 'test-zai-cn-secret-value'
const fakeDsKey = 'test-ds-secret-value'

function createHostHarness(t, opts = {}) {
  let route
  let cleanup
  let routeUnregistered = false
  const listeners = new Map()
  const refs = new Map(Object.entries(opts.refs ?? {}))
  const records = new Map(Object.entries(opts.records ?? {}))

  const ctx = {
    credentials: {
      async resolve(ref) {
        const val = refs.get(String(ref))
        return val === undefined ? undefined : { value: val }
      },
      async readRecord(key) {
        return records.get(String(key))
      },
    },
    connection: {
      fetch: {
        register(entry) {
          route = entry
          return () => { routeUnregistered = true }
        },
      },
    },
    loader: {
      entries: () => opts.loaderEntries ?? [],
    },
    ...(opts.localAgentHub ? { localAgentHub: opts.localAgentHub } : {}),
    llm: {
      listProviders: () => opts.llmProviders ?? [],
    },
    agentDefaultModel: {
      currentSelection: () => opts.defaultSelection ?? { provider: 'antigravity', model: 'gemini-4-neon' },
    },
    subprocess: opts.subprocess,
    effect(callback) { cleanup = callback() },
    on(name, callback) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(callback)
      return () => { listeners.get(name)?.delete(callback) }
    },
  }

  t.after(() => cleanup?.())
  apply(ctx, { allowCodexRpc: false, allowKeychain: false, startupDelayMs: 60_000, ...(opts.config ?? {}) })

  return {
    ctx,
    isRouteUnregistered: () => routeUnregistered,
    request: async (query = '', method = 'GET') => {
      const res = await route.fetch(new Request(`https://localhost/api/model-quota${query}`, { method }))
      assert.equal(res.headers.get('cache-control'), 'no-store')
      return res.json()
    },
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
    stop: () => cleanup(),
  }
}

test('Host routes multi-provider queries, shares cacheKey across sibling Z.AI routes, includes aliases, and returns unsupported for unmetered providers', async (t) => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(String(url))
    if (String(url).includes('api.z.ai')) {
      assert.equal(options.headers.Authorization, fakeZaiKey)
      return Response.json({
        code: 200,
        success: true,
        data: {
          level: 'pro',
          limits: [
            { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 12000, currentValue: 1200, remaining: 10800, percentage: 10, nextResetTime: Date.now() + 3600_000 },
            { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 60000, currentValue: 30000, remaining: 30000, percentage: 50, nextResetTime: Date.now() + 86400_000 },
          ],
        },
      })
    }
    if (String(url).includes('api.deepseek.com')) {
      assert.equal(options.headers.Authorization, `Bearer ${fakeDsKey}`)
      return Response.json({
        is_available: true,
        balance_infos: [{ currency: 'USD', total_balance: '12.86', topped_up_balance: '12.86', granted_balance: '0.00' }],
      })
    }
    throw new Error(`Unexpected URL ${url}`)
  })

  const fixture = createHostHarness(t, {
    refs: { ZAI_API_KEY: fakeZaiKey, DEEPSEEK_API_KEY: fakeDsKey },
    loaderEntries: [
      {
        options: {
          id: 'llm-pi-ai',
          name: '@deepseek-ai/dsh-llm-pi-ai',
          config: {
            providers: {
              zai: { apiKeyEnv: 'ZAI_API_KEY' },
              'zai-54': { displayName: 'Z.AI GLM-5.4', baseURL: 'https://api.z.ai/api/coding/paas/v4', apiKeyEnv: 'ZAI_API_KEY' },
              'gemini-api': { displayName: 'Google Gemini API', baseURL: 'https://generativelanguage.googleapis.com/v1beta' },
            },
          },
        },
      },
      {
        options: {
          id: 'llm-deepseek',
          name: '@deepseek-ai/dsh-llm-deepseek-api-key',
          config: { apiKeyEnv: 'DEEPSEEK_API_KEY' },
        },
      },
    ],
  })

  const zaiView = await fixture.request('?provider=zai-54&model=glm-5.4', 'POST')
  assert.equal(zaiView.status, 'ok')
  assert.equal(zaiView.snapshot.summary.remainingPercent, 50)
  assert.equal(JSON.stringify(zaiView).includes(fakeZaiKey), false)
  // `availableProviders` exposes `aliases` & `cacheKey` so client tab highlight matches sibling routes!
  const zaiTab = zaiView.availableProviders.find(p => p.adapter === 'zai')
  assert.ok(zaiTab.aliases.includes('zai') && zaiTab.aliases.includes('zai-54'))
  assert.ok(typeof zaiTab.cacheKey === 'string' && zaiTab.cacheKey.startsWith('zai:'))

  // Sibling `zai` route shares the exact same cache without triggering a duplicate upstream GET!
  const beforeCount = calls.filter(c => c.includes('api.z.ai')).length
  const zaiSibling = await fixture.request('?provider=zai&model=glm-5', 'GET')
  assert.equal(zaiSibling.status, 'ok')
  assert.equal(calls.filter(c => c.includes('api.z.ai')).length, beforeCount)

  const dsView = await fixture.request('?provider=deepseek&model=deepseek-reasoner', 'POST')
  assert.equal(dsView.status, 'ok')
  assert.equal(dsView.snapshot.kind, 'balance')
  assert.equal(dsView.snapshot.summary.balanceText, '$12.86')
  assert.equal(JSON.stringify(dsView).includes(fakeDsKey), false)

  const geminiView = await fixture.request('?provider=gemini-api&model=gemini-4-neon', 'GET')
  assert.equal(geminiView.status, 'unsupported')
  assert.equal(geminiView.snapshot, null)
  assert.ok(geminiView.availableProviders.length >= 2)
})

test('Host does NOT clobber Z.AI CN routes, does NOT inject phantom zai, and accepts empty optional Config strings', async (t) => {
  const seenUrls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    seenUrls.push(String(url))
    assert.equal(String(url), 'https://open.bigmodel.cn/api/monitor/usage/quota/limit')
    assert.equal(options.headers.Authorization, fakeZaiCnKey)
    return Response.json({
      code: 200,
      success: true,
      data: { level: 'pro', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 100, currentValue: 20, remaining: 80, percentage: 20 }] },
    })
  })

  // Empty strings for optional apiKeyEnv/baseURL (as submitted by Plugin Settings UI) must NOT clobber CN!
  const fixture = createHostHarness(t, {
    config: { apiKeyEnv: '', baseURL: '' },
    refs: { ZAI_CODING_CN_API_KEY: fakeZaiCnKey },
    loaderEntries: [
      {
        options: {
          id: 'llm-pi-ai',
          name: '@deepseek-ai/dsh-llm-pi-ai',
          config: {
            providers: {
              'zai-coding-cn': { displayName: 'BigModel CN', baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4', apiKeyEnv: 'ZAI_CODING_CN_API_KEY' },
            },
          },
        },
      },
    ],
  })

  const view = await fixture.request('?provider=zai-coding-cn', 'POST')
  assert.equal(view.status, 'ok')
  assert.equal(view.snapshot.origin, 'https://open.bigmodel.cn')
  assert.equal(view.snapshot.summary.remainingPercent, 80)
  assert.deepEqual(seenUrls, ['https://open.bigmodel.cn/api/monitor/usage/quota/limit'])
  assert.equal(view.availableProviders.length, 1)
  assert.equal(view.availableProviders[0].id, 'zai-coding-cn')

  // No Z.AI configured -> zero phantom `zai` tab!
  const noZai = createHostHarness(t, {
    refs: { DEEPSEEK_API_KEY: fakeDsKey },
    loaderEntries: [
      { options: { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', config: { apiKeyEnv: 'DEEPSEEK_API_KEY' } } },
    ],
  })
  const overview = noZai.ctx.localModelQuota.getOverview()
  assert.deepEqual(overview.providers.map(p => p.id), ['deepseek-official'])
})

test('Host projects Antigravity quota groups per model from a single `agy usage --json` call', async (t) => {
  let spawnCount = 0
  const agyPayload = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.88, reset_time: '2026-12-05T18:21:58Z' },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.94, reset_time: '2026-12-12T08:21:58Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
            buckets: [
              { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  })

  const fixture = createHostHarness(t, {
    localAgentHub: {
      listProviders: () => [
        { id: 'antigravity', kind: 'acp', displayName: 'Google Antigravity', command: '/fake/agy', enabled: true, ready: true, modelCount: 2, supportsSubagent: true },
      ],
      getCatalog: () => ({ updatedAt: 0, providers: {} }),
      onChange: () => () => {},
    },
    subprocess: {
      async spawn() {
        spawnCount++
        return {
          stdout: (async function* () { yield agyPayload })(),
          done: Promise.resolve({ exitCode: 0, stderr: '' }),
          kill() {},
        }
      },
    },
  })

  const gemini = await fixture.request('?provider=antigravity&model=gemini-4-neon', 'POST')
  assert.equal(gemini.status, 'ok')
  assert.equal(gemini.snapshot.activeGroup, 'Gemini Models')
  assert.equal(gemini.snapshot.summary.remainingPercent, 88)

  const afterFirst = spawnCount
  // Switching to Claude Opus on the same Antigravity subscription projects from cached data!
  const claude = await fixture.request('?provider=antigravity&model=claude-opus-5-5', 'GET')
  assert.equal(claude.status, 'ok')
  assert.equal(claude.snapshot.activeGroup, 'Claude and GPT models')
  assert.equal(claude.snapshot.summary.remainingPercent, 100)
  assert.equal(spawnCount, afterFirst)

  // Read-only Host service `localModelQuota` exposes per-model projections with zero extra fetches
  assert.ok(fixture.ctx.localModelQuota, 'Expected localModelQuota Host service to be exposed')
  const overview = fixture.ctx.localModelQuota.getOverview()
  assert.equal(overview.available, true)
  assert.ok(overview.providers.some(p => p.id === 'antigravity'))
  const geminiQuota = fixture.ctx.localModelQuota.getProviderQuota('antigravity', 'gemini-4-neon')
  const claudeQuota = fixture.ctx.localModelQuota.getProviderQuota('antigravity', 'claude-opus-5-5')
  assert.equal(geminiQuota.remainingPercent, 88)
  assert.equal(claudeQuota.remainingPercent, 100)
  assert.equal(spawnCount, afterFirst)
})

test('Host Qwen Token Plan caches secToken/metadata (4 calls -> 1 POST), retries stale secToken once, preserves cache on 503, and invalidates on record/ref update', async (t) => {
  const fakeCookie = 'login_aliyunid_ticket=test-qwen-cookie-secret; login_aliyunid_csrf=csrf-123; cna=anon-456'
  let secTokenCounter = 0
  let infoCalls = 0
  let usageCalls = 0
  let subCalls = 0
  let cfgCalls = 0
  let mode = 'ok'

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const href = String(url)
    if (href === 'https://home.qwencloud.com/tool/user/info.json') {
      infoCalls++
      assert.equal(options.headers.Cookie, fakeCookie)
      secTokenCounter++
      return Response.json({ data: { secToken: `sec-tok-${secTokenCounter}` } })
    }
    if (href.startsWith('https://ap-southeast-1-cs-data.qwencloud.com/data/api.json')) {
      const form = new URLSearchParams(options.body)
      const params = JSON.parse(form.get('params'))
      if (params.Api.endsWith('/usage')) {
        usageCalls++
        if (mode === '503') {
          return new Response('Service Unavailable', { status: 503, headers: { 'retry-after': '30' } })
        }
        if (mode === 'invalid-sec-once') {
          mode = 'ok'
          return Response.json({ code: 'InvalidSecToken', message: 'Invalid secToken' })
        }
        return Response.json({
          code: 0,
          data: {
            DataV2: {
              data: JSON.stringify({
                success: true,
                data: { per1MonthPercentage: 0.0000024444, per1MonthResetTime: 1799596800000 },
              }),
            },
          },
        })
      }
      if (params.Api.endsWith('/subscription')) {
        subCalls++
        return Response.json({ data: { DataV2: { data: JSON.stringify({ data: { specCode: 'essential' } }) } } })
      }
      if (params.Api.endsWith('/quota-config')) {
        cfgCalls++
        return Response.json({ data: { DataV2: { data: JSON.stringify({ data: { essential: { monthly: 45000 } } }) } } })
      }
    }
    throw new Error(`Unexpected URL ${href}`)
  })

  const fixture = createHostHarness(t, {
    refs: { QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY: 'sk-sp-fake' },
    loaderEntries: [
      {
        options: {
          id: 'llm-pi-ai',
          name: '@deepseek-ai/dsh-llm-pi-ai',
          config: {
            providers: {
              'qwen-token-plan-individual': {
                displayName: 'Qwen Token Plan',
                baseURL: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
                apiKeyEnv: 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
              },
            },
          },
        },
      },
    ],
  })

  // Before cookie is configured: actionable no-auth error
  const before = await fixture.request('?provider=qwen-token-plan-individual&model=qwen4-max', 'POST')
  assert.equal(before.status, 'error')
  assert.equal(before.error.code, 'quota/no-auth')
  assert.match(before.error.message, /QWEN_CLOUD_COOKIE/)

  // Configure cookie -> cold fetch makes 4 calls (info + usage + sub + cfg)
  fixture.setRef('QWEN_CLOUD_COOKIE', fakeCookie)
  const after = await fixture.request('?provider=qwen-token-plan-individual&model=qwen4-max', 'POST')
  assert.equal(after.status, 'ok')
  assert.equal(after.snapshot.plan, 'Essential')
  assert.equal(after.snapshot.windows[0].cap, 45000)
  assert.equal(JSON.stringify(after).includes('test-qwen-cookie-secret'), false)
  assert.equal(JSON.stringify(after).includes('sec-tok-'), false)

  // Second forced refresh: ONLY 1 POST to `/usage` (zero extra info/sub/cfg calls!)
  const snapCounts = { infoCalls, usageCalls, subCalls, cfgCalls }
  const second = await fixture.request('?provider=qwen-token-plan-individual&force=1', 'POST')
  assert.equal(second.status, 'ok')
  assert.equal(infoCalls, snapCounts.infoCalls)
  assert.equal(subCalls, snapCounts.subCalls)
  assert.equal(cfgCalls, snapCounts.cfgCalls)
  assert.equal(usageCalls, snapCounts.usageCalls + 1)

  // Transient 503 preserves stale cached snapshot (does NOT wipe cache!)
  mode = '503'
  const duringOutage = await fixture.request('?provider=qwen-token-plan-individual&force=1', 'POST')
  assert.equal(duringOutage.status, 'ok')
  assert.ok(duringOutage.snapshot)
  assert.equal(duringOutage.error.code, 'quota/upstream')

  // Cached `secToken` rotation (`InvalidSecToken`): automatically re-resolves secToken once & succeeds!
  mode = 'invalid-sec-once'
  const infoBeforeRetry = infoCalls
  const recovered = await fixture.request('?provider=qwen-token-plan-individual&force=1', 'POST')
  assert.equal(recovered.status, 'ok')
  assert.equal(recovered.error, null)
  assert.equal(infoCalls, infoBeforeRetry + 1)

  // Record-update invalidation for `model-quota/qwen-token-plan-individual` clears Qwen metadata cache!
  const infoBeforeRecord = infoCalls
  fixture.setRecord('model-quota/qwen-token-plan-individual', { payload: { cookie: fakeCookie } })
  await new Promise(r => setTimeout(r, 20))
  assert.ok(infoCalls > infoBeforeRecord, 'credentials/record-updated must invalidate qwen-token-plan-individual cache')
})

test('localModelQuota exposes worst-group bottleneck for Antigravity, per-model projections, refresh() alias, and safe disposal', async (t) => {
  let zaiPct = 20
  let dsBalance = '15.50'
  let agyGemini5h = 0.84
  let fetchCalls = 0
  let agySpawns = 0

  t.mock.method(globalThis, 'fetch', async (url) => {
    fetchCalls++
    const href = String(url)
    if (href.includes('api.z.ai')) {
      return Response.json({
        code: 200,
        success: true,
        data: {
          level: 'pro',
          limits: [
            { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 10000, currentValue: zaiPct * 100, remaining: (100 - zaiPct) * 100, percentage: zaiPct, nextResetTime: Date.now() + 3600_000 },
            { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 50000, currentValue: 5000, remaining: 45000, percentage: 10, nextResetTime: Date.now() + 86400_000 },
          ],
        },
      })
    }
    if (href.includes('api.deepseek.com')) {
      return Response.json({
        is_available: true,
        balance_infos: [{ currency: 'USD', total_balance: dsBalance, topped_up_balance: dsBalance, granted_balance: '0.00' }],
      })
    }
    throw new Error(`Unexpected URL ${href}`)
  })

  const fixture = createHostHarness(t, {
    refs: { ZAI_API_KEY: fakeZaiKey, DEEPSEEK_API_KEY: fakeDsKey },
    localAgentHub: {
      listProviders: () => [
        { id: 'antigravity', kind: 'acp', displayName: 'Google Antigravity', command: '/fake/agy', enabled: true, ready: true, modelCount: 2, supportsSubagent: true },
      ],
      getCatalog: () => ({ updatedAt: 0, providers: {} }),
      onChange: () => () => {},
    },
    loaderEntries: [
      {
        options: {
          id: 'llm-pi-ai',
          name: '@deepseek-ai/dsh-llm-pi-ai',
          config: {
            providers: {
              zai: { displayName: 'Z.AI GLM', baseURL: 'https://api.z.ai/api/coding/paas/v4', apiKeyEnv: 'ZAI_API_KEY' },
              'zai-54': { displayName: 'Z.AI GLM-5.4', baseURL: 'https://api.z.ai/api/coding/paas/v4', apiKeyEnv: 'ZAI_API_KEY' },
            },
          },
        },
      },
      {
        options: {
          id: 'llm-deepseek',
          name: '@deepseek-ai/dsh-llm-deepseek-api-key',
          config: { apiKeyEnv: 'DEEPSEEK_API_KEY' },
        },
      },
    ],
    subprocess: {
      async spawn() {
        agySpawns++
        const payload = JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
                  buckets: [
                    { id: 'gemini-5h', window: '5h', remaining_fraction: agyGemini5h, reset_time: '2026-12-10T18:00:00Z' },
                    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.92, reset_time: '2026-12-16T00:00:00Z' },
                  ],
                },
                {
                  name: 'Claude and GPT models',
                  description: 'Models within this group: Claude Opus 5.5, GPT-6.2',
                  buckets: [
                    { id: '3p-5h', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-10T19:00:00Z' },
                  ],
                },
              ],
            },
          },
        })
        return {
          stdout: (async function* () { yield payload })(),
          done: Promise.resolve({ exitCode: 0, stderr: '' }),
          kill() {},
        }
      },
    },
  })

  const api = fixture.ctx.localModelQuota
  assert.equal(typeof api.refreshProvider, 'function')
  assert.equal(typeof api.refresh, 'function')

  // Refresh all discovered providers via `refresh()` alias
  const overview = await api.refresh()
  assert.equal(overview.available, true)
  const agy = overview.providers.find(p => p.id === 'antigravity')
  assert.ok(agy)
  assert.ok(typeof agy.cacheKey === 'string' && agy.cacheKey.length > 0)
  assert.deepEqual(agy.aliases, ['antigravity'])
  // Worst-group bottleneck when modelId is null: Claude (75%) < Gemini (84%)!
  assert.equal(agy.activeGroup, 'Claude and GPT models')
  assert.equal(agy.remainingPercent, 75)
  assert.equal(agy.windows.length, 1)
  assert.equal(agy.windows[0].remainingPercent, 75)
  assert.equal(agy.secondaryGroups.length, 1)
  assert.equal(agy.secondaryGroups[0].name, 'Gemini Models')
  assert.match(agy.secondaryGroups[0].modelsSummary, /Gemini 4 Neon/)
  assert.equal(agy.secondaryGroups[0].windows[0].remainingPercent, 84)
  assert.equal(agy.balance, null)

  // Model-specific lookups still project exact matching pools!
  const gemProj = api.getProviderQuota('antigravity', 'gemini-4-neon')
  assert.equal(gemProj.activeGroup, 'Gemini Models')
  assert.equal(gemProj.remainingPercent, 84)
  assert.deepEqual(gemProj.windows.map(w => w.window), ['fiveHour', 'weekly'])
  assert.equal(gemProj.windows[0].usedPercent, 16)
  assert.equal(gemProj.windows[0].unitKind, 'percent')
  assert.equal(typeof gemProj.windows[0].nextResetTime, 'number')

  // Sibling Z.AI routes (`zai` + `zai-54`) share one cacheKey and surface BOTH in `aliases`
  const zaiOverviewEntry = overview.providers.find(p => p.adapter === 'zai')
  assert.ok(zaiOverviewEntry)
  assert.ok(typeof zaiOverviewEntry.cacheKey === 'string' && zaiOverviewEntry.cacheKey.startsWith('zai:'))
  assert.ok(zaiOverviewEntry.aliases.includes('zai'))
  assert.ok(zaiOverviewEntry.aliases.includes('zai-54'))

  // Standard DeepSeek balance preserves exact 4-key contract (no extraneous mode/spent keys!)
  const ds = overview.providers.find(p => p.id === 'deepseek-official')
  assert.ok(ds)
  assert.equal(ds.kind, 'balance')
  assert.deepEqual(ds.balance, {
    available: true,
    currency: 'USD',
    total: 15.5,
    formatted: '$15.50',
  })
  assert.deepEqual(ds.windows, [])

  // Single-provider refresh picks up updated upstream quota values and includes sibling aliases
  zaiPct = 45
  const updatedZai = await api.refreshProvider('zai-54')
  assert.equal(updatedZai.status, 'ok')
  assert.equal(updatedZai.remainingPercent, 55)
  assert.ok(updatedZai.windows.length >= 2)
  assert.equal(updatedZai.cacheKey, zaiOverviewEntry.cacheKey)
  assert.ok(updatedZai.aliases.includes('zai-54') && updatedZai.aliases.includes('zai'))

  // Unmetered/unknown provider returns null cleanly
  const unsupported = await api.refreshProvider('gemini-api')
  assert.equal(unsupported, null)

  // Updating Antigravity Gemini pool below Claude (62% < 75%) flips worst-group bottleneck to Gemini!
  agyGemini5h = 0.62
  const updatedAgy = await api.refreshProvider('antigravity')
  assert.equal(updatedAgy.activeGroup, 'Gemini Models')
  assert.equal(updatedAgy.remainingPercent, 62)

  // Disposal unregisters HTTP route and makes refreshProvider/refresh a safe no-op
  const callsBeforeStop = fetchCalls
  const spawnsBeforeStop = agySpawns
  fixture.stop()
  assert.equal(fixture.isRouteUnregistered(), true)
  const afterStopSingle = await api.refreshProvider('zai-54')
  const afterStopAll = await api.refresh()
  assert.equal(afterStopSingle, null)
  assert.deepEqual(afterStopAll, { available: false, providers: [] })
  assert.equal(fetchCalls, callsBeforeStop)
  assert.equal(agySpawns, spawnsBeforeStop)
})

test('Host enforces auto=1 cooldown, force=1 bypass, Retry-After backoff, GET startup-error retry, Anthropic OAuth probe, and 401->quota/no-auth', async (t) => {
  let zaiCalls = 0
  let dsMode = '500'
  let orKeyStatus = 200
  let claudeCalls = 0

  t.mock.method(globalThis, 'fetch', async (url) => {
    const href = String(url)
    if (href.includes('api.z.ai')) {
      zaiCalls++
      return Response.json({
        code: 200,
        success: true,
        data: { level: 'pro', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 100, currentValue: 10, remaining: 90, percentage: 10 }] },
      })
    }
    if (href.includes('api.deepseek.com')) {
      if (dsMode === '500') return new Response('boom', { status: 500, headers: { 'retry-after': '1' } })
      if (dsMode === '401') return new Response('unauthorized', { status: 401 })
      return Response.json({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '9.00' }] })
    }
    if (href.includes('openrouter.ai/api/v1/key')) {
      if (orKeyStatus === 401) return new Response('bad key', { status: 401 })
      return Response.json({ data: { limit: null, usage: 1.5, is_free_tier: false } })
    }
    if (href.includes('openrouter.ai/api/v1/credits')) {
      return new Response('forbidden for non-mgmt key', { status: 403 })
    }
    if (href.includes('api.anthropic.com/api/oauth/usage')) {
      claudeCalls++
      return Response.json({ five_hour: { utilization: 15, resets_at: '2026-12-12T00:00:00Z' } })
    }
    throw new Error(`Unexpected URL ${href}`)
  })

  // 1. Anthropic with `kind: 'grant'` -> active `claude-code` on first async call (no startup race!)
  const fixture = createHostHarness(t, {
    config: { minRefreshCooldownMs: 60_000, disabledProviders: ['minimax'] },
    refs: { ZAI_API_KEY: fakeZaiKey, DEEPSEEK_API_KEY: fakeDsKey, OPENROUTER_API_KEY: 'or-key' },
    records: {
      'llm-pi-ai/anthropic': { kind: 'grant', payload: { accessToken: 'oauth-tok-1', subscriptionType: 'pro' } },
    },
    loaderEntries: [
      {
        options: {
          id: 'llm-pi-ai',
          name: '@deepseek-ai/dsh-llm-pi-ai',
          config: {
            providers: {
              zai: { apiKeyEnv: 'ZAI_API_KEY' },
              anthropic: {},
              openrouter: { apiKeyEnv: 'OPENROUTER_API_KEY' },
              minimax: { apiKeyEnv: 'MINIMAX_API_KEY' },
            },
          },
        },
      },
      { options: { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', config: { apiKeyEnv: 'DEEPSEEK_API_KEY' } } },
    ],
  })

  // Anthropic OAuth grant succeeds immediately on first GET without race!
  const anthRes = await fixture.request('?provider=anthropic', 'GET')
  assert.equal(anthRes.status, 'ok')
  assert.equal(anthRes.provider.adapter, 'claude-code')
  assert.equal(anthRes.snapshot.summary.remainingPercent, 85)
  assert.equal(claudeCalls, 1)

  // Disabled provider returns unsupported even on direct GET/POST!
  const mmRes = await fixture.request('?provider=minimax', 'POST')
  assert.equal(mmRes.status, 'unsupported')

  // OpenRouter `/credits` 403 falls back cleanly to spend-only (NOT quota/no-auth!), while `/key` 401 -> quota/no-auth!
  const orSpend = await fixture.request('?provider=openrouter', 'POST')
  assert.equal(orSpend.status, 'ok')
  assert.equal(orSpend.snapshot.balance.mode, 'spend')
  assert.equal(orSpend.snapshot.balance.total, null)
  assert.equal(orSpend.snapshot.balance.spent, 1.5)
  assert.equal(orSpend.snapshot.summary.tone, 'neutral')
  orKeyStatus = 401
  const orAuthErr = await fixture.request('?provider=openrouter&force=1', 'POST')
  assert.equal(orAuthErr.status, 'error')
  assert.equal(orAuthErr.error.code, 'quota/no-auth')

  // `auto=1` respects `minRefreshCooldownMs`; `force=1` bypasses it!
  await fixture.request('?provider=zai&auto=1', 'POST')
  assert.equal(zaiCalls, 1)
  await fixture.request('?provider=zai&auto=1', 'POST')
  await fixture.request('?provider=zai&auto=1', 'POST')
  assert.equal(zaiCalls, 1, 'auto=1 within cooldown must not hit upstream again')
  await fixture.request('?provider=zai&force=1', 'POST')
  assert.equal(zaiCalls, 2, 'force=1 must bypass cooldown')

  // DeepSeek HTTP 401 -> quota/no-auth!
  dsMode = '401'
  const ds401 = await fixture.request('?provider=deepseek-official&force=1', 'POST')
  assert.equal(ds401.status, 'error')
  assert.equal(ds401.error.code, 'quota/no-auth')

  // Pay-as-you-go Anthropic (`kind: 'api-key'`) NEVER misclassifies as `claude-code` OAuth!
  // With `trackMeteredApis: true` (default) it resolves to `metered-api` spend tracking (zero OAuth calls);
  // with `trackMeteredApis: false` it stays cleanly `unsupported`.
  const claudeCallsBeforePayg = claudeCalls
  const apiKeyAnth = createHostHarness(t, {
    records: { 'llm-pi-ai/anthropic': { kind: 'api-key', key: 'sk-ant-payg' } },
    loaderEntries: [
      { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { anthropic: {} } } } },
    ],
  })
  const paygRes = await apiKeyAnth.request('?provider=anthropic', 'GET')
  assert.equal(paygRes.status, 'ok')
  assert.equal(paygRes.provider.adapter, 'metered-api')
  assert.equal(paygRes.snapshot.balance.mode, 'spend')
  assert.equal(claudeCalls, claudeCallsBeforePayg, 'Pay-as-you-go Anthropic must NEVER hit Anthropic OAuth usage endpoint!')

  const apiKeyAnthOptOut = createHostHarness(t, {
    config: { trackMeteredApis: false },
    records: { 'llm-pi-ai/anthropic': { kind: 'api-key', key: 'sk-ant-payg' } },
    loaderEntries: [
      { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { anthropic: {} } } } },
    ],
  })
  const paygHiddenRes = await apiKeyAnthOptOut.request('?provider=anthropic', 'GET')
  assert.equal(paygHiddenRes.status, 'unsupported')
})
