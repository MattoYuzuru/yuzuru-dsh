/**
 * Reproducible before/after benchmark suite for `@local/dsh-model-quota` v0.3.0.
 * Uses only isolated `os.tmpdir()` directories and never touches `~/.dsh/*`.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { apply } from '../index.js'
import { normalizeAntigravity } from '../core/providers/antigravity.js'
import { normalizeCodexHttp } from '../core/providers/codex.js'
import { normalizeQwenCloudQuota } from '../core/providers/qwencloud.js'
import { normalizeZaiQuota } from '../core/providers/zai.js'

const LATENCY_MS = 20
const AGY_LATENCY_MS = 80
const cacheDir = mkdtempSync(join(tmpdir(), 'dsh-mq-bench-'))

const origFetch = globalThis.fetch
let httpCalls = 0
let qwenCalls = 0
let zaiCalls = 0
let agySpawns = 0

globalThis.fetch = async (url, opts) => {
  httpCalls++
  const href = String(url)
  await new Promise(r => setTimeout(r, LATENCY_MS))
  if (href.includes('home.qwencloud.com/tool/user/info.json')) {
    qwenCalls++
    return Response.json({ data: { secToken: 'sec-tok-bench' } })
  }
  if (href.includes('cs-data.qwencloud.com')) {
    qwenCalls++
    const form = new URLSearchParams(opts.body)
    const params = JSON.parse(form.get('params'))
    if (params.Api.endsWith('/usage')) {
      return Response.json({ data: { DataV2: { data: JSON.stringify({ data: { per1MonthPercentage: 0.25, per1MonthResetTime: 1799596800000 } }) } } })
    }
    if (params.Api.endsWith('/subscription')) {
      return Response.json({ data: { DataV2: { data: JSON.stringify({ data: { specCode: 'essential' } }) } } })
    }
    return Response.json({ data: { DataV2: { data: JSON.stringify({ data: { essential: { monthly: 45000 } } }) } } })
  }
  if (href.includes('api.z.ai')) {
    zaiCalls++
    return Response.json({ code: 200, success: true, data: { level: 'pro', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 12000, currentValue: 1200, remaining: 10800, percentage: 10 }] } })
  }
  throw new Error(`Unexpected ${href}`)
}

function mountHost(config = {}) {
  let route
  let cleanup
  const listeners = new Map()
  const ctx = {
    credentials: {
      async resolve(ref) {
        if (ref === 'ZAI_API_KEY') return { value: 'k' }
        if (ref === 'QWEN_CLOUD_COOKIE') return { value: 'c=1' }
        return undefined
      },
      async readRecord() { return undefined },
    },
    connection: { fetch: { register(e) { route = e; return () => {} } } },
    localAgentHub: {
      listProviders: () => [{ id: 'antigravity', kind: 'acp', displayName: 'Google Antigravity', command: '/fake/agy', enabled: true, ready: true, modelCount: 1, supportsSubagent: true }],
      getCatalog: () => ({ updatedAt: 0, providers: {} }),
      onChange: () => () => {},
    },
    loader: {
      entries: () => [{
        options: {
          id: 'llm-pi-ai',
          name: '@deepseek-ai/dsh-llm-pi-ai',
          config: {
            providers: {
              zai: { apiKeyEnv: 'ZAI_API_KEY' },
              'qwen-token-plan-individual': { baseURL: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1', apiKeyEnv: 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY' },
            },
          },
        },
      }],
    },
    llm: { listProviders: () => [] },
    subprocess: {
      async spawn() {
        agySpawns++
        await new Promise(r => setTimeout(r, AGY_LATENCY_MS))
        const payload = JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'g-5h', window: '5h', remaining_fraction: 0.9 }] }] } } })
        return { stdout: (async function* () { yield payload })(), done: Promise.resolve({ exitCode: 0, stderr: '' }), kill() {} }
      },
    },
    effect(cb) { cleanup = cb() },
    on(name, cb) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(cb)
      return () => listeners.get(name)?.delete(cb)
    },
  }
  const t0 = performance.now()
  apply(ctx, { allowCodexRpc: false, allowKeychain: false, cacheDir, diskCache: true, ...config })
  const applyMs = performance.now() - t0
  return { ctx, route, listeners, applyMs, stop: () => cleanup?.() }
}

try {
  // 1. Cold boot sync impact
  const inst1 = mountHost()
  const syncBootCalls = { httpCalls, agySpawns }

  // Populate live data once (and flush to SWR disk cache)
  await inst1.ctx.localModelQuota.refresh()

  // 2. Qwen Cloud 10 forced refreshes (metadata cached: 1 POST per refresh instead of 4 HTTP calls!)
  const qwenBeforeForced = qwenCalls
  const tQwenForced = performance.now()
  for (let i = 0; i < 10; i++) {
    await inst1.route.fetch(new Request('https://localhost/api/model-quota?provider=qwen-token-plan-individual&force=1', { method: 'POST' }))
  }
  const qwen10ForcedMs = performance.now() - tQwenForced
  const qwen10ForcedHttp = qwenCalls - qwenBeforeForced

  // 3. Qwen Cloud 10 auto=1 popover clicks within cooldown
  const qwenBeforeAuto = qwenCalls
  const tQwenAuto = performance.now()
  for (let i = 0; i < 10; i++) {
    await inst1.route.fetch(new Request('https://localhost/api/model-quota?provider=qwen-token-plan-individual&auto=1', { method: 'POST' }))
  }
  const qwen10AutoMs = performance.now() - tQwenAuto
  const qwen10AutoHttp = qwenCalls - qwenBeforeAuto

  // 4. 10 rapid popover clicks on Antigravity (`auto=1` within cooldown)
  const agyBefore = agySpawns
  const tPop = performance.now()
  for (let i = 0; i < 10; i++) {
    await inst1.route.fetch(new Request('https://localhost/api/model-quota?provider=antigravity&model=gemini-4-neon&auto=1', { method: 'POST' }))
  }
  const popover10Ms = performance.now() - tPop
  const popover10Spawns = agySpawns - agyBefore

  // 5. 10 rapid `llm/adapters-updated` burst events (debounced + cooldown-guarded)
  const zaiBefore = zaiCalls
  for (let i = 0; i < 10; i++) {
    for (const cb of inst1.listeners.get('llm/adapters-updated') ?? []) cb()
    await new Promise(r => setTimeout(r, 25))
  }
  await new Promise(r => setTimeout(r, 500))
  const adapterStormZaiCalls = zaiCalls - zaiBefore

  inst1.stop()

  // 6. Cold restart with SWR disk cache -> time-to-first-snapshot on `GET`
  const inst2 = mountHost({ startupDelayMs: 60_000 })
  const tColdGet = performance.now()
  const coldAgy = await (await inst2.route.fetch(new Request('https://localhost/api/model-quota?provider=antigravity&model=gemini-4-neon', { method: 'GET' }))).json()
  const coldHydratedGetMs = performance.now() - tColdGet
  if (coldAgy.status !== 'ok' || coldAgy.snapshot?.summary?.remainingPercent !== 90) {
    throw new Error('Expected hydrated SWR disk cache snapshot on cold GET!')
  }
  inst2.stop()

  // 7. Normalization throughput (20,000 ops)
  const agyData = { groups: [{ name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon', buckets: [{ id: 'g-5h', window: '5h', remaining_fraction: 0.88 }] }] }
  const zaiData = { data: { level: 'pro', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 12000, currentValue: 1200, remaining: 10800, percentage: 10 }] } }
  const qwenData = { data: { DataV2: { data: JSON.stringify({ data: { per1MonthPercentage: 0.25, per1MonthResetTime: 1799596800000 } }) } } }
  const codexData = { email: 'a@b.com', plan_type: 'pro', rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_at: 1796500000 } } }
  const tNorm = performance.now()
  for (let i = 0; i < 5000; i++) {
    normalizeAntigravity(agyData, { modelId: 'gemini-4-neon' })
    normalizeZaiQuota(zaiData)
    normalizeQwenCloudQuota(qwenData)
    normalizeCodexHttp(codexData)
  }
  const normMs = performance.now() - tNorm

  console.log(JSON.stringify({
    version: '0.3.0-upgraded',
    applyMs: Number(inst1.applyMs.toFixed(3)),
    syncBootCalls,
    coldHydratedGetMs: Number(coldHydratedGetMs.toFixed(3)),
    qwen10ForcedRefreshes: { totalMs: Number(qwen10ForcedMs.toFixed(1)), httpCalls: qwen10ForcedHttp },
    qwen10AutoPopoverClicks: { totalMs: Number(qwen10AutoMs.toFixed(2)), httpCalls: qwen10AutoHttp },
    popover10ClicksAntigravity: { totalMs: Number(popover10Ms.toFixed(2)), agySpawns: popover10Spawns },
    adapterStorm10Events: { zaiCalls: adapterStormZaiCalls },
    normalize20kOpsMs: Number(normMs.toFixed(1)),
  }, null, 2))
} finally {
  globalThis.fetch = origFetch
  rmSync(cacheDir, { recursive: true, force: true })
}
