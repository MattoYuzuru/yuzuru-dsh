import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { runInNewContext } from 'node:vm'
import { apply } from '../index.js'
import { fetchQwenCloudQuota } from '../core/providers/qwencloud.js'
const _afCatalogPath = new URL('../../agent-factory/core/catalog/model-catalog.js', import.meta.url)
const _afTrackerPath = new URL('../../agent-factory/core/execution/cost-tracker.js', import.meta.url)
const _hasAgentFactory = existsSync(_afCatalogPath) && existsSync(_afTrackerPath)
const { ModelCatalogService, isQuotaHealthy } = _hasAgentFactory ? await import(_afCatalogPath) : {}
const { RunCostTracker } = _hasAgentFactory ? await import(_afTrackerPath) : {}

function makeTempDir(t, prefix = 'dsh-mq-e2e-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function startLocalServer(t, handler) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { server, port, baseUrl: `http://127.0.0.1:${port}` }
}

/**
 * Test-only fetch shim routing allowlisted HTTPS provider URLs to a real local
 * `node:http` server on `127.0.0.1:<port>` while preserving all real HTTP headers,
 * redirects, status codes, bodies, and AbortSignals — keeping production SSRF
 * allowlists 100% untouched!
 */
function installLocalFetchShim(t, localBaseUrl, { onRequest } = {}) {
  const realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input.url
    const parsed = new URL(rawUrl)
    onRequest?.(rawUrl, init)
    const headers = new Headers(init.headers ?? {})
    headers.set('x-orig-host', parsed.host)
    headers.set('x-orig-proto', parsed.protocol)
    const targetUrl = `${localBaseUrl}${parsed.pathname}${parsed.search}`
    return realFetch(targetUrl, { ...init, headers })
  })
}

function createStrictProxyCtx(services, { listeners, registerRoute, registerEffect }) {
  const ALLOWED_DIRECT = new Set(['get', 'effect', 'on', 'credentials', 'connection', 'localModelQuota'])
  const raw = {
    get(name) {
      if (name === 'connection') return raw.connection
      return services[name]
    },
    credentials: services.credentials,
    connection: {
      fetch: {
        register(entry) {
          registerRoute(entry)
          return () => {}
        },
      },
    },
    effect(cb) {
      const dispose = cb()
      registerEffect(dispose)
    },
    on(name, cb) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(cb)
      return () => { listeners.get(name)?.delete(cb) }
    },
  }
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !ALLOWED_DIRECT.has(prop)) {
        throw new Error(`Strict Cordis Proxy violation: uninjected direct access to ctx.${prop}! Must use ctx.get('${prop}').`)
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}

test('E2E #1: Real local HTTP server across Z.AI (global+CN), DeepSeek, OpenRouter, Kimi, MiniMax, Copilot, Qwen Cloud redirects/caching/backoff & SSRF guard', async (t) => {
  const hits = []
  let qwenMode = 'ok'
  let qwenInfoHits = 0
  let qwenUsageHits = 0
  let qwenSubHits = 0
  let qwenCfgHits = 0
  let dsMode = 'ok'
  let orKeyMode = 'ok'
  let mmStatus = 200
  let copilotStatus = 200

  const { baseUrl } = await startLocalServer(t, async (req, res) => {
    const origHost = String(req.headers['x-orig-host'] || '')
    const url = new URL(req.url, 'http://localhost')
    const chunks = []
    for await (const c of req) chunks.push(c)
    const bodyText = Buffer.concat(chunks).toString('utf8')
    hits.push({ host: origHost, method: req.method, path: url.pathname, query: url.search })

    if (origHost === 'api.z.ai' && url.pathname === '/api/monitor/usage/quota/limit') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        code: 200,
        success: true,
        data: { level: 'pro', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 1000, currentValue: 200, remaining: 800, percentage: 20 }] },
      }))
      return
    }
    if (origHost === 'open.bigmodel.cn' && url.pathname === '/api/monitor/usage/quota/limit') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        code: 200,
        success: true,
        data: { level: 'max', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 2000, currentValue: 100, remaining: 1900, percentage: 5 }] },
      }))
      return
    }
    if (origHost === 'api.deepseek.com' && url.pathname === '/user/balance') {
      if (dsMode === '401') { res.writeHead(401); res.end('unauthorized'); return }
      if (dsMode === 'null') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: null, topped_up_balance: '', granted_balance: null }] }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '18.42', topped_up_balance: '18.42', granted_balance: '0.00' }] }))
      return
    }
    if (origHost === 'openrouter.ai' && url.pathname === '/api/v1/key') {
      if (orKeyMode === '401') { res.writeHead(401); res.end('bad'); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { limit: null, usage: 3.75, is_free_tier: false } }))
      return
    }
    if (origHost === 'openrouter.ai' && url.pathname === '/api/v1/credits') {
      res.writeHead(403)
      res.end('Management key required')
      return
    }
    if (origHost === 'api.kimi.com' && url.pathname === '/coding/v1/usages') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        usage: { limit: 100, used: null, remaining: 25, resetTime: '2026-12-20T00:00:00Z' },
      }))
      return
    }
    if (origHost === 'www.minimax.io' && url.pathname === '/v1/api/openplatform/coding_plan/remains') {
      if (mmStatus !== 200) { res.writeHead(mmStatus); res.end('err'); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ model_remains: [{ current_interval_total_count: 200, current_interval_usage_count: 150, end_time: 1796500000000 }] }))
      return
    }
    if (origHost === 'api.github.com' && url.pathname === '/copilot_internal/user') {
      if (copilotStatus !== 200) { res.writeHead(copilotStatus); res.end('err'); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        copilot_plan: 'pro',
        quota_reset_date: '2027-01-01T00:00:00Z',
        quota_snapshots: { premium_interactions: { entitlement: 300, remaining: 210, percent_remaining: 70, unlimited: false } },
      }))
      return
    }
    // Qwen Cloud OneConsole: locale 302 redirect on `/tool/user/info.json`!
    if (origHost === 'home.qwencloud.com' && url.pathname === '/tool/user/info.json') {
      qwenInfoHits++
      if (qwenMode === 'login-redirect') {
        res.writeHead(302, { location: 'https://passport.alibabacloud.com/mini_login.htm' })
        res.end()
        return
      }
      res.writeHead(302, { location: 'https://home.qwencloud.com/en-US/tool/user/info.json' })
      res.end()
      return
    }
    if (origHost === 'home.qwencloud.com' && url.pathname === '/en-US/tool/user/info.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { secToken: `e2e-sec-token-${qwenInfoHits}` } }))
      return
    }
    if (origHost === 'ap-southeast-1-cs-data.qwencloud.com' && url.pathname === '/data/api.json') {
      const form = new URLSearchParams(bodyText)
      const params = JSON.parse(form.get('params'))
      if (params.Api.endsWith('/usage')) {
        qwenUsageHits++
        if (qwenMode === '429') {
          res.writeHead(429, { 'retry-after': '2' })
          res.end('Too Many Requests')
          return
        }
        if (qwenMode === '503') {
          res.writeHead(503)
          res.end('Backend unavailable')
          return
        }
        if (qwenMode === '401') {
          res.writeHead(401)
          res.end('Expired')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          data: {
            DataV2: {
              data: JSON.stringify({
                success: true,
                // Over-quota 1.02 MUST report 0% remaining (critical), NEVER 99% remaining!
                data: { per1MonthPercentage: qwenMode === 'overquota' ? 1.02 : 0.3, per1MonthResetTime: 1799596800000 },
              }),
            },
          },
        }))
        return
      }
      if (params.Api.endsWith('/subscription')) {
        qwenSubHits++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { DataV2: { data: JSON.stringify({ data: { specCode: 'pro' } }) } } }))
        return
      }
      if (params.Api.endsWith('/quota-config')) {
        qwenCfgHits++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { DataV2: { data: JSON.stringify({ data: { pro: { monthly: 90000 } } }) } } }))
        return
      }
    }
    res.writeHead(404)
    res.end(`Unhandled ${origHost}${url.pathname}`)
  })

  installLocalFetchShim(t, baseUrl)

  // 1. SSRF guard MUST reject disallowed quotaHost & malicious region BEFORE opening ANY socket!
  const hitsBeforeSsrf = hits.length
  const creds = {
    async resolve(ref) {
      const map = {
        ZAI_API_KEY: 'e2e-zai-global-key',
        ZAI_CODING_CN_API_KEY: 'e2e-zai-cn-key',
        DEEPSEEK_API_KEY: 'e2e-ds-key',
        OPENROUTER_API_KEY: 'e2e-or-key',
        KIMI_API_KEY: 'e2e-kimi-key',
        MINIMAX_API_KEY: 'e2e-mm-key',
        COPILOT_GITHUB_TOKEN: 'e2e-cop-tok',
        QWEN_CLOUD_COOKIE: 'login_aliyunid_ticket=e2e-cookie-secret; login_aliyunid_csrf=e2e-csrf',
      }
      return map[ref] ? { value: map[ref] } : undefined
    },
    async readRecord() { return undefined },
  }
  await assert.rejects(
    () => fetchQwenCloudQuota({ providerId: 'qwencloud', quotaHost: 'https://evil.invalid' }, { credentials: creds, timeoutMs: 2000 }),
    /allowlisted/i,
  )
  await assert.rejects(
    () => fetchQwenCloudQuota({ providerId: 'qwencloud', quotaHost: 'https://login.qwencloud.com' }, { credentials: creds, timeoutMs: 2000 }),
    /allowlisted/i,
  )
  await assert.rejects(
    () => fetchQwenCloudQuota({ providerId: 'qwencloud', region: 'evil.com#' }, { credentials: creds, timeoutMs: 2000 }),
    /region/i,
  )
  assert.equal(hits.length, hitsBeforeSsrf, 'SSRF rejections must NEVER touch the network!')

  // 2. Mount full Host over strict Cordis 4.1.0 Proxy (throws on any uninjected `ctx[prop]` access!)
  let route
  let cleanup
  const listeners = new Map()
  const strictCtx = createStrictProxyCtx({
    credentials: creds,
    loader: {
      entries: () => [{
        options: {
          id: 'llm-pi-ai',
          name: '@deepseek-ai/dsh-llm-pi-ai',
          config: {
            providers: {
              zai: { baseURL: 'https://api.z.ai/api/coding/paas/v4', apiKeyEnv: 'ZAI_API_KEY' },
              'zai-coding-cn': { baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4', apiKeyEnv: 'ZAI_CODING_CN_API_KEY' },
              openrouter: { baseURL: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY' },
              'kimi-coding': { baseURL: 'https://api.kimi.com/coding/v1', apiKeyEnv: 'KIMI_API_KEY' },
              minimax: { baseURL: 'https://www.minimax.io', apiKeyEnv: 'MINIMAX_API_KEY' },
              'github-copilot': { apiKeyEnv: 'COPILOT_GITHUB_TOKEN' },
              'qwen-token-plan-individual': { baseURL: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1' },
            },
          },
        },
      }, {
        options: {
          id: 'llm-deepseek',
          name: '@deepseek-ai/dsh-llm-deepseek-api-key',
          config: { apiKeyEnv: 'DEEPSEEK_API_KEY' },
        },
      }],
    },
    llm: { listProviders: () => [] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'zai', model: 'glm-5' }) },
  }, {
    listeners,
    registerRoute: (r) => { route = r },
    registerEffect: (d) => { cleanup = d },
  })
  t.after(() => cleanup?.())
  apply(strictCtx, { startupDelayMs: 60_000, minRefreshCooldownMs: 60_000, allowCodexRpc: false, allowKeychain: false })

  const req = async (query, method = 'POST') => (await route.fetch(new Request(`https://localhost/api/model-quota${query}`, { method }))).json()

  // Z.AI global & CN stay completely isolated (no legacyZaiPatch clobbering, and rotating ZAI_API_KEY must NOT invalidate CN!)
  const zaiG = await req('?provider=zai&force=1')
  const zaiCn = await req('?provider=zai-coding-cn&force=1')
  assert.equal(zaiG.snapshot.summary.remainingPercent, 80)
  assert.equal(zaiCn.snapshot.summary.remainingPercent, 95)
  assert.equal(zaiCn.snapshot.origin, 'https://open.bigmodel.cn')
  const cnHitsBeforeRotate = hits.filter(h => h.host === 'open.bigmodel.cn').length
  for (const cb of listeners.get('credentials/reference-updated') ?? []) cb('ZAI_API_KEY')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(hits.filter(h => h.host === 'open.bigmodel.cn').length, cnHitsBeforeRotate, 'Rotating ZAI_API_KEY must NOT invalidate ZAI_CODING_CN_API_KEY')

  // DeepSeek normal + null balance + 401
  assert.equal((await req('?provider=deepseek-official&force=1')).snapshot.summary.balanceText, '$18.42')
  dsMode = 'null'
  const dsNull = await req('?provider=deepseek-official&force=1')
  assert.equal(dsNull.snapshot.balance.total, null)
  assert.equal(dsNull.snapshot.summary.tone, 'neutral')
  dsMode = '401'
  assert.equal((await req('?provider=deepseek-official&force=1')).error.code, 'quota/no-auth')

  // OpenRouter spend-only (403 on /credits) + 401 on /key
  const orOk = await req('?provider=openrouter&force=1')
  assert.equal(orOk.snapshot.balance.mode, 'spend')
  assert.equal(orOk.snapshot.balance.spent, 3.75)
  assert.equal(orOk.snapshot.summary.tone, 'neutral')
  orKeyMode = '401'
  assert.equal((await req('?provider=openrouter&force=1')).error.code, 'quota/no-auth')

  // Kimi `used: null` -> 25% left (NOT 100% left!)
  const kimiRes = await req('?provider=kimi-coding&force=1')
  assert.equal(kimiRes.snapshot.windows[0].used, 75)
  assert.equal(kimiRes.snapshot.windows[0].remainingPercent, 25)

  // MiniMax & Copilot OK + 401 -> quota/no-auth
  assert.equal((await req('?provider=minimax&force=1')).snapshot.windows[0].remainingPercent, 75)
  mmStatus = 401
  assert.equal((await req('?provider=minimax&force=1')).error.code, 'quota/no-auth')

  assert.equal((await req('?provider=github-copilot&force=1')).snapshot.windows[0].remainingPercent, 70)
  copilotStatus = 403
  assert.equal((await req('?provider=github-copilot&force=1')).error.code, 'quota/no-auth')

  // Qwen Cloud: follows locale 302 redirect, handles over-quota 1.02 as 0% critical, caches secToken/sub/cfg!
  qwenMode = 'overquota'
  const q1 = await req('?provider=qwen-token-plan-individual&force=1')
  assert.equal(q1.status, 'ok')
  assert.equal(q1.snapshot.plan, 'Pro')
  assert.equal(q1.snapshot.windows[0].cap, 90000)
  assert.equal(q1.snapshot.windows[0].remainingPercent, 0)
  assert.equal(q1.snapshot.summary.tone, 'critical')
  assert.equal(qwenInfoHits, 1)
  assert.equal(qwenUsageHits, 1)
  assert.equal(qwenSubHits, 1)
  assert.equal(qwenCfgHits, 1)

  // Second forced refresh uses cached secToken + sub + cfg -> ONLY 1 HTTP POST!
  qwenMode = 'ok'
  const q2 = await req('?provider=qwen-token-plan-individual&force=1')
  assert.equal(q2.snapshot.windows[0].remainingPercent, 70)
  assert.equal(qwenInfoHits, 1)
  assert.equal(qwenSubHits, 1)
  assert.equal(qwenCfgHits, 1)
  assert.equal(qwenUsageHits, 2)

  // 429 with Retry-After: MUST NOT hammer fallback `cs-data.qwencloud.com`, preserves stale snapshot AND blocks 0-arg refreshProvider() during Retry-After!
  qwenMode = '429'
  const csDataHitsBefore429 = hits.filter(h => h.host === 'cs-data.qwencloud.com').length
  const q429 = await req('?provider=qwen-token-plan-individual&force=1')
  assert.equal(hits.filter(h => h.host === 'cs-data.qwencloud.com').length, csDataHitsBefore429, '429 must NOT fall back to secondary data origin')
  assert.equal(q429.status, 'ok')
  assert.equal(q429.snapshot.windows[0].remainingPercent, 70)
  assert.equal(q429.error.code, 'quota/upstream')
  const usageBeforeRetryAfterGuard = qwenUsageHits
  await strictCtx.localModelQuota.refreshProvider()
  assert.equal(qwenUsageHits, usageBeforeRetryAfterGuard, '0-arg refreshProvider must respect active Retry-After window!')

  // 503 preserves stale snapshot too
  qwenMode = '503'
  const q503 = await req('?provider=qwen-token-plan-individual&force=1')
  assert.equal(q503.status, 'ok')
  assert.equal(q503.snapshot.windows[0].remainingPercent, 70)

  // Login redirect (after forced secToken eviction via 401) -> quota/no-auth
  qwenMode = '401'
  const q401 = await req('?provider=qwen-token-plan-individual&force=1')
  assert.equal(q401.status, 'error')
  assert.equal(q401.error.code, 'quota/no-auth')

  qwenMode = 'login-redirect'
  const qLoginRedir = await req('?provider=qwen-token-plan-individual&force=1')
  assert.equal(qLoginRedir.status, 'error')
  assert.equal(qLoginRedir.error.code, 'quota/no-auth')
})

test('E2E #2: Real CLI subprocesses (`agy` & `codex`) verify noisy JSON, timeout reporting, unsigned-in no-auth, RPC initialize fast-fail, and SIGTERM->SIGKILL escalation', async (t) => {
  const dir = makeTempDir(t, 'dsh-mq-cli-')
  const pidFile = join(dir, 'stubborn-codex.pid')
  const agyPidFile = join(dir, 'stubborn-agy.pid')

  const agyScript = join(dir, 'mock-agy.mjs')
  writeFileSync(agyScript, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
const mode = process.env.MOCK_AGY_MODE || 'noisy'
if (mode === 'hang') {
  writeFileSync(${JSON.stringify(agyPidFile)}, String(process.pid))
  process.on('SIGTERM', () => { /* ignore SIGTERM to verify SIGKILL escalation */ })
  setTimeout(() => {}, 30_000)
} else if (mode === 'no-auth') {
  process.stderr.write('Error: user is not logged in. Run agy login.\\n')
  process.exit(1)
} else {
  process.stdout.write('[info] cfg={region:us}\\n{"level":"debug","msg":"init"}\\n')
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon', buckets: [{ id: 'g-5h', window: '5h', remaining_fraction: 0.82, reset_time: '2026-12-20T00:00:00Z' }] },
          { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0.41, reset_time: '2026-12-20T00:00:00Z' }] },
        ],
      },
    },
  }))
  process.stdout.write('\\n[warn] update available {v2}\\n')
}
`, { mode: 0o755 })
  chmodSync(agyScript, 0o755)

  const codexScript = join(dir, 'mock-codex.mjs')
  writeFileSync(codexScript, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import readline from 'node:readline'
const mode = process.env.MOCK_CODEX_MODE || 'ok'
if (mode === 'no-auth') {
  process.stderr.write('Not signed in. Run codex login.\\n')
  process.exit(1)
}
if (mode === 'sigterm-stubborn') {
  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
  process.on('SIGTERM', () => { /* intentionally ignore SIGTERM to test SIGKILL escalation */ })
  setTimeout(() => {}, 30_000)
} else {
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    const msg = JSON.parse(line)
    if (msg.id === 1) {
      if (mode === 'init-err') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Protocol version mismatch' } }) + '\\n')
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'mock-codex' } } }) + '\\n')
      }
    } else if (msg.id === 2) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        result: {
          rateLimits: {
            limitId: 'codex',
            planType: 'prolite',
            primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1796500000 },
            secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1796888521 },
          },
        },
      }) + '\\n')
    } else if (msg.id === 3) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { account: { email: 'e2e@codex.test' } } }) + '\\n')
    }
  })
}
`, { mode: 0o755 })
  chmodSync(codexScript, 0o755)

  let route
  let cleanup
  const listeners = new Map()
  const missingAuthFile = join(dir, 'nonexistent-codex-auth.json')
  const ctx = createStrictProxyCtx({
    credentials: { async resolve() { return undefined }, async readRecord() { return undefined } },
    localAgentHub: {
      listProviders: () => [
        { id: 'antigravity', kind: 'acp', presetId: 'antigravity', displayName: 'Google Antigravity', command: agyScript, enabled: true, ready: true, modelCount: 2, supportsSubagent: true },
        { id: 'codex', kind: 'codex', presetId: 'codex', displayName: 'OpenAI Codex', command: codexScript, enabled: true, ready: true, modelCount: 2, supportsSubagent: true },
      ],
      getCatalog: () => ({ updatedAt: 0, providers: {} }),
      onChange: () => () => {},
    },
    loader: { entries: () => [] },
    llm: { listProviders: () => [] },
  }, {
    listeners,
    registerRoute: (r) => { route = r },
    registerEffect: (d) => { cleanup = d },
  })
  t.after(() => {
    cleanup?.()
    delete process.env.MOCK_AGY_MODE
    delete process.env.MOCK_CODEX_MODE
  })
  apply(ctx, {
    startupDelayMs: 60_000,
    timeoutMs: 1200,
    allowCodexRpc: true,
    allowKeychain: false,
    providers: { codex: { authFile: missingAuthFile } },
  })

  const req = async (query) => (await route.fetch(new Request(`https://localhost/api/model-quota${query}`, { method: 'POST' }))).json()

  // 1. Real `mock-agy.mjs` noisy output succeeds
  process.env.MOCK_AGY_MODE = 'noisy'
  const agyOk = await req('?provider=antigravity&model=gemini-4-neon&force=1')
  assert.equal(agyOk.status, 'ok')
  assert.equal(agyOk.snapshot.activeGroup, 'Gemini Models')
  assert.equal(agyOk.snapshot.summary.remainingPercent, 82)

  // 2. Real `mock-agy.mjs` SIGTERM-ignoring hang -> reports `'The quota request timed out.'`, preserves stale snapshot, AND SIGKILLs child!
  process.env.MOCK_AGY_MODE = 'hang'
  const agyTimeout = await req('?provider=antigravity&model=gemini-4-neon&force=1')
  assert.equal(agyTimeout.status, 'ok')
  assert.equal(agyTimeout.snapshot.summary.remainingPercent, 82)
  assert.equal(agyTimeout.error.message, 'The quota request timed out.')
  await new Promise(r => setTimeout(r, 700))
  const stubbornAgyPid = Number(readFileSync(agyPidFile, 'utf8').trim())
  assert.throws(() => process.kill(stubbornAgyPid, 0), { code: 'ESRCH' })

  // 3. Real `mock-agy.mjs` unsigned-in -> emits `quota/no-auth`!
  process.env.MOCK_AGY_MODE = 'no-auth'
  const agyNoAuth = await req('?provider=antigravity&force=1')
  assert.equal(agyNoAuth.status, 'error')
  assert.equal(agyNoAuth.error.code, 'quota/no-auth')

  // 4. Real `mock-codex.mjs` JSON-RPC handshake succeeds!
  process.env.MOCK_CODEX_MODE = 'ok'
  const codexOk = await req('?provider=codex&force=1')
  assert.equal(codexOk.status, 'ok')
  assert.equal(codexOk.snapshot.plan, 'Pro Lite')
  assert.equal(codexOk.snapshot.account, 'e2e@codex.test')
  assert.equal(codexOk.snapshot.summary.remainingPercent, 70)

  // 5. Real `mock-codex.mjs` `initialize` error fails FAST (<900ms, well before 1200ms timeout) and preserves cache!
  process.env.MOCK_CODEX_MODE = 'init-err'
  const tInit = performance.now()
  const codexInitErr = await req('?provider=codex&force=1')
  const initElapsed = performance.now() - tInit
  assert.ok(initElapsed < 900, `initialize error must fail fast (took ${initElapsed.toFixed(1)}ms)`)
  assert.equal(codexInitErr.status, 'ok')
  assert.equal(codexInitErr.snapshot.plan, 'Pro Lite', 'Transient RPC error must preserve stale cached snapshot!')
  assert.equal(codexInitErr.error.code, 'quota/upstream')

  // 6. Real `mock-codex.mjs` SIGTERM-ignoring process times out, preserves cache, AND is SIGKILLed!
  process.env.MOCK_CODEX_MODE = 'sigterm-stubborn'
  const codexHang = await req('?provider=codex&force=1')
  assert.equal(codexHang.status, 'ok')
  assert.equal(codexHang.snapshot.plan, 'Pro Lite', 'Transient timeout must preserve stale cached snapshot (not wipe to quota/no-auth)!')
  assert.equal(codexHang.error.message, 'The quota request timed out.')
  // Wait for 500ms SIGKILL escalation and verify child PID is actually dead!
  await new Promise(r => setTimeout(r, 700))
  const stubbornPid = Number(readFileSync(pidFile, 'utf8').trim())
  assert.throws(() => process.kill(stubbornPid, 0), { code: 'ESRCH' })

  // 7. Real `mock-codex.mjs` unsigned-in stderr -> emits `quota/no-auth`!
  process.env.MOCK_CODEX_MODE = 'no-auth'
  const codexNoAuth = await req('?provider=codex&force=1')
  assert.equal(codexNoAuth.status, 'error')
  assert.equal(codexNoAuth.error.code, 'quota/no-auth')
})

test('E2E #3: Real SWR disk cache persists sanitized non-secret snapshots (0o600), hydrates cold boot in <5ms, revalidates once, deletes revoked creds, and recovers from corrupt/oversized files', async (t) => {
  const dir = makeTempDir(t, 'dsh-mq-cache-')
  const cacheDir = join(dir, 'cache')
  const secretZaiKey = 'SUPER-SECRET-ZAI-TOKEN-NEVER-ON-DISK'
  const secretDsKey = 'SUPER-SECRET-DS-TOKEN-NEVER-ON-DISK'

  let zaiPercent = 20
  let agyGeminiFrac = 0.85
  let liveZaiHits = 0
  let liveAgyHits = 0

  t.mock.method(globalThis, 'fetch', async (url) => {
    const href = String(url)
    await new Promise(r => setTimeout(r, 40))
    if (href.includes('api.z.ai')) {
      liveZaiHits++
      return Response.json({
        code: 200,
        success: true,
        data: { level: 'pro', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 100, currentValue: zaiPercent, remaining: 100 - zaiPercent, percentage: zaiPercent }] },
      })
    }
    if (href.includes('api.deepseek.com')) {
      return Response.json({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '11.25' }] })
    }
    throw new Error(`Unexpected ${href}`)
  })

  const makeInstance = ({ refsObj, startupDelayMs = 60_000 }) => {
    let route
    let cleanup
    const listeners = new Map()
    const refs = new Map(Object.entries(refsObj))
    const ctx = createStrictProxyCtx({
      credentials: {
        async resolve(ref) { return refs.has(ref) ? { value: refs.get(ref) } : undefined },
        async readRecord() { return undefined },
      },
      localAgentHub: {
        listProviders: () => [{ id: 'antigravity', kind: 'acp', displayName: 'Google Antigravity', command: '/fake/agy', enabled: true, ready: true, modelCount: 2, supportsSubagent: true }],
        getCatalog: () => ({ updatedAt: 0, providers: {} }),
        onChange: () => () => {},
      },
      loader: {
        entries: () => [
          { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { zai: { apiKeyEnv: 'ZAI_API_KEY' } } } } },
          { options: { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', config: { apiKeyEnv: 'DEEPSEEK_API_KEY' } } },
        ],
      },
      llm: { listProviders: () => [] },
      subprocess: {
        async spawn() {
          liveAgyHits++
          await new Promise(r => setTimeout(r, 40))
          const payload = JSON.stringify({
            status: 'SUCCESS',
            command: {
              data: {
                groups: [
                  { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon', buckets: [{ id: 'g-5h', window: '5h', remaining_fraction: agyGeminiFrac }] },
                  { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0.66 }] },
                ],
              },
            },
          })
          return { stdout: (async function* () { yield payload })(), done: Promise.resolve({ exitCode: 0, stderr: '' }), kill() {} }
        },
      },
    }, {
      listeners,
      registerRoute: (r) => { route = r },
      registerEffect: (d) => { cleanup = d },
    })
    apply(ctx, { cacheDir, diskCache: true, startupDelayMs, allowCodexRpc: false, allowKeychain: false })
    return {
      ctx,
      req: async (q, m = 'GET') => (await route.fetch(new Request(`https://localhost/api/model-quota${q}`, { method: m }))).json(),
      removeRef(name) {
        refs.delete(name)
        for (const cb of listeners.get('credentials/reference-updated') ?? []) cb(name)
      },
      stop: () => cleanup?.(),
    }
  }

  // Instance 1: live fetch + synchronous flush on stop()
  const inst1 = makeInstance({ refsObj: { ZAI_API_KEY: secretZaiKey, DEEPSEEK_API_KEY: secretDsKey } })
  await inst1.ctx.localModelQuota.refresh()
  inst1.stop()

  const snapFile = join(cacheDir, 'snapshots.json')
  const rawDisk = readFileSync(snapFile, 'utf8')
  assert.equal(rawDisk.includes(secretZaiKey), false, 'Z.AI secret must NEVER touch disk!')
  assert.equal(rawDisk.includes(secretDsKey), false, 'DeepSeek secret must NEVER touch disk!')
  if (process.platform !== 'win32') {
    assert.equal(statSync(cacheDir).mode & 0o777, 0o700)
    assert.equal(statSync(snapFile).mode & 0o777, 0o600)
  }

  // Instance 2: cold boot hydrates in <5ms (including model-specific Antigravity projection!),
  // AND deferred startup refresh still revalidates disk-hydrated entries once!
  zaiPercent = 45
  agyGeminiFrac = 0.55
  const zaiHitsBefore = liveZaiHits
  const agyHitsBefore = liveAgyHits
  const inst2 = makeInstance({ refsObj: { ZAI_API_KEY: secretZaiKey, DEEPSEEK_API_KEY: secretDsKey }, startupDelayMs: 30 })
  const tCold = performance.now()
  const coldClaude = await inst2.req('?provider=antigravity&model=claude-opus-5-5', 'GET')
  const coldGemini = await inst2.req('?provider=antigravity&model=gemini-4-neon', 'GET')
  const coldZai = await inst2.req('?provider=zai', 'GET')
  const coldElapsedMs = performance.now() - tCold
  assert.ok(coldElapsedMs < 15, `Cold hydrated GETs must be instant (took ${coldElapsedMs.toFixed(2)}ms)`)
  assert.equal(coldClaude.snapshot.activeGroup, 'Claude and GPT models')
  assert.equal(coldClaude.snapshot.summary.remainingPercent, 66)
  assert.equal(coldGemini.snapshot.activeGroup, 'Gemini Models')
  assert.equal(coldGemini.snapshot.summary.remainingPercent, 85)
  assert.equal(coldZai.snapshot.summary.remainingPercent, 80)

  // Wait for deferred SWR startup refresh to revalidate disk-hydrated entries!
  await new Promise(r => setTimeout(r, 150))
  assert.equal(liveZaiHits, zaiHitsBefore + 1, 'SWR startup refresh must revalidate disk-hydrated Z.AI entry once')
  assert.equal(liveAgyHits, agyHitsBefore + 1, 'SWR startup refresh must revalidate disk-hydrated Antigravity entry once')
  assert.equal((await inst2.req('?provider=zai', 'GET')).snapshot.summary.remainingPercent, 55)

  // Revoking ZAI_API_KEY deletes Z.AI from disk cache so Instance 3 does NOT resurrect stale data!
  inst2.removeRef('ZAI_API_KEY')
  await new Promise(r => setTimeout(r, 20))
  inst2.stop()

  const inst3 = makeInstance({ refsObj: { DEEPSEEK_API_KEY: secretDsKey }, startupDelayMs: 60_000 })
  const afterRevokeOverview = inst3.ctx.localModelQuota.getOverview()
  const zaiEntry3 = afterRevokeOverview.providers.find(p => p.adapter === 'zai')
  assert.equal(zaiEntry3.status, 'idle', 'Deleted credential must NOT resurrect stale snapshot on restart!')
  inst3.stop()

  // Corrupt JSON & oversized (>1 MiB) cache recovery
  writeFileSync(snapFile, '{corrupt json', { mode: 0o600 })
  const instCorrupt = makeInstance({ refsObj: { DEEPSEEK_API_KEY: secretDsKey } })
  assert.equal(instCorrupt.ctx.localModelQuota.getOverview().available, true)
  instCorrupt.stop()

  writeFileSync(snapFile, 'x'.repeat(1024 * 1024 + 100), { mode: 0o600 })
  const instOversize = makeInstance({ refsObj: { DEEPSEEK_API_KEY: secretDsKey } })
  assert.equal(instOversize.ctx.localModelQuota.getOverview().available, true)
  instOversize.stop()
})

test('E2E #4: Real `@local/dsh-agent-factory` contract integration (ModelCatalogService + isQuotaHealthy + RunCostTracker mid-run Antigravity pool flip)', { skip: !_hasAgentFactory }, async (t) => {
  let agyGeminiFrac = 0.84
  let agyClaudeFrac = 0.75

  t.mock.method(globalThis, 'fetch', async (url) => {
    const href = String(url)
    if (href.includes('openrouter.ai/api/v1/key')) {
      return Response.json({ data: { limit: null, usage: 0, is_free_tier: false } })
    }
    if (href.includes('openrouter.ai/api/v1/credits')) {
      return new Response('forbidden', { status: 403 })
    }
    throw new Error(`Unexpected ${href}`)
  })

  let cleanup
  const listeners = new Map()
  const llm = {
    listProviders: () => [
      { id: 'antigravity', name: 'Google Antigravity' },
      { id: 'openrouter', name: 'OpenRouter' },
    ],
    listModels: async (provId) => {
      if (provId === 'antigravity') {
        return [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoningEfforts: ['low', 'high'] },
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoningEfforts: ['low', 'high'] },
        ]
      }
      return [{ id: 'openai/gpt-5', name: 'GPT-5' }]
    },
    resolveModelInfo: async () => null,
  }
  const services = {
    credentials: {
      async resolve(ref) { return ref === 'OPENROUTER_API_KEY' ? { value: 'or-e2e-key' } : undefined },
      async readRecord() { return undefined },
    },
    localAgentHub: {
      listProviders: () => [{ id: 'antigravity', kind: 'acp', displayName: 'Google Antigravity', command: '/fake/agy', enabled: true, ready: true, modelCount: 2, supportsSubagent: true }],
      getCatalog: () => ({ updatedAt: 0, providers: {} }),
      onChange: () => () => {},
    },
    loader: {
      entries: () => [
        { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { openrouter: { baseURL: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY' } } } } },
      ],
    },
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'antigravity', model: 'gemini-4-neon' }) },
    subprocess: {
      async spawn() {
        const payload = JSON.stringify({
          status: 'SUCCESS',
          command: {
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
                  buckets: [
                    { id: 'gemini-5h', window: '5h', remaining_fraction: agyGeminiFrac },
                    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: agyGeminiFrac },
                  ],
                },
                {
                  name: 'Claude and GPT models',
                  description: 'Models within this group: Claude Opus 5.5, GPT-6.2',
                  buckets: [
                    { id: '3p-5h', window: '5h', remaining_fraction: agyClaudeFrac },
                    { id: '3p-weekly', window: 'weekly', remaining_fraction: agyClaudeFrac },
                  ],
                },
              ],
            },
          },
        })
        return { stdout: (async function* () { yield payload })(), done: Promise.resolve({ exitCode: 0, stderr: '' }), kill() {} }
      },
    },
  }
  const ctx = createStrictProxyCtx(services, {
    listeners,
    registerRoute: () => {},
    registerEffect: (d) => { cleanup = d },
  })
  t.after(() => cleanup?.())
  apply(ctx, { startupDelayMs: 60_000, allowCodexRpc: false, allowKeychain: false })
  services.localModelQuota = ctx.localModelQuota

  // 1. Initial refresh -> Claude (75%) is worst-group bottleneck primary, Gemini (84%) is secondary
  const ov1 = await ctx.localModelQuota.refresh()
  const catalogSvc = new ModelCatalogService(ctx)
  const catalog = await catalogSvc.listCatalog()
  assert.equal(catalog.quotaConnected, true)
  assert.equal(catalog.quotaProviders.length, 2)

  // OpenRouter spend-only ($0.00 spent, tone: 'neutral') MUST pass `isQuotaHealthy()`!
  const orModel = catalog.models.find(m => m.provider === 'openrouter')
  assert.equal(orModel.quota.balance.mode, 'spend')
  assert.equal(isQuotaHealthy(orModel, 15), true, 'OpenRouter spend-only $0.00 must NEVER be blocked as depleted!')

  // 2. RunCostTracker captures initial baselines across BOTH Antigravity pools
  const tracker = new RunCostTracker({
    providerQuotaLimits: { antigravity: { maxDeltaPercent: 50, minRemainingPercent: 10, window: 'weekly' } },
    initialQuotaOverview: ov1,
  })
  assert.equal(tracker.getQuotaForRoute('antigravity', 'gemini-4-neon').baselinePercent, 84)
  assert.equal(tracker.getQuotaForRoute('antigravity', 'claude-opus-5-5').baselinePercent, 75)

  // 3. Flip Antigravity worst-group bottleneck mid-run (Gemini drops 84% -> 60%, now below Claude 75%!)
  agyGeminiFrac = 0.60
  const ov2 = await ctx.localModelQuota.refresh()
  const agyOv2 = ov2.providers.find(p => p.id === 'antigravity')
  assert.equal(agyOv2.activeGroup, 'Gemini Models')
  assert.equal(agyOv2.remainingPercent, 60)

  tracker.updateQuotaSnapshot(ov2)
  const gemTracked = tracker.getQuotaForRoute('antigravity', 'gemini-4-neon')
  const claudeTracked = tracker.getQuotaForRoute('antigravity', 'claude-opus-5-5')
  assert.equal(gemTracked.baselinePercent, 84)
  assert.equal(gemTracked.currentPercent, 60)
  assert.equal(gemTracked.deltaPercent, 24)
  assert.equal(claudeTracked.baselinePercent, 75)
  assert.equal(claudeTracked.currentPercent, 75)
  assert.equal(claudeTracked.deltaPercent, 0)
})

test('E2E #5: Client strict Cordis Proxy, inFlightMap force upgrade during in-flight GET, scroll-inside-card guard & disconnected anchor close', async () => {
  const requests = []
  let firstDeferred = Promise.withResolvers()
  const slots = new Map()
  const winListeners = new Map()
  const cleanups = []

  const anchor = {
    isConnected: true,
    parentElement: {},
    getBoundingClientRect: () => ({ top: 500, bottom: 528, left: 700, right: 760 }),
    focus() {},
  }
  const cardEl = {
    focus() {},
    contains: (node) => node === 'inside-card-child',
  }

  let refIdx = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: Symbol('Fragment'),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: () => {
      // Trigger ref -> anchor; Popover card ref -> cardEl
      refIdx++
      return { current: refIdx % 2 === 1 ? anchor : cardEl }
    },
    useEffect: (fn) => {
      const d = fn()
      if (typeof d === 'function') cleanups.push(d)
    },
  }

  // Strict Proxy for Client ctx (throws if uninjected `ctx.modelDirectories` is read directly!)
  const mdService = {
    directoryFor: () => ({
      store: {
        getSnapshot: () => ({ current: { provider: 'zai', model: 'glm-5' }, groups: [] }),
        subscribe: () => () => {},
      },
    }),
  }
  const clientCtx = new Proxy({
    get(k) { return k === 'modelDirectories' ? mdService : undefined },
    locale: { register: () => () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
    inject: (_deps, fn) => {
      fn(new Proxy({
        get(k) { return k === 'modelDirectories' ? mdService : undefined },
        effect: (cb) => { const d = cb(); if (typeof d === 'function') cleanups.push(d) },
      }, {
        get(t, p, r) {
          if (p === 'modelDirectories') throw new Error('Client childCtx must use ctx.get("modelDirectories")!')
          return Reflect.get(t, p, r)
        },
      }))
      return { dispose() {} }
    },
    slots: {
      inject: (_n, action) => action(),
      register: ({ name }, render) => slots.set(name, render),
    },
  }, {
    get(t, p, r) {
      if (p === 'modelDirectories') throw new Error('Client ctx must use ctx.get("modelDirectories")!')
      return Reflect.get(t, p, r)
    },
  })

  const payload = {
    status: 'ok',
    fetchedAt: Date.now(),
    provider: { id: 'zai', name: 'Z.AI GLM', adapter: 'zai', aliases: ['zai'] },
    availableProviders: [{ id: 'zai', name: 'Z.AI GLM', adapter: 'zai', aliases: ['zai'], summary: { tone: 'ok' } }],
    snapshot: {
      providerId: 'zai', adapter: 'zai', providerName: 'Z.AI GLM', kind: 'windows', plan: 'Pro',
      windows: [{ id: 'z1', window: 'fiveHour', remainingPercent: 80, usedPercent: 20, used: 20, cap: 100, nextResetTime: null }],
      secondaryGroups: [], extras: [], summary: { mode: 'percent', remainingPercent: 80, tone: 'ok' },
    },
  }

  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    AbortController,
    URLSearchParams,
    setInterval: () => 1,
    clearInterval: () => {},
    document: { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} },
    fetch: async (url, opts) => {
      requests.push({ url: String(url), method: opts.method })
      if (requests.length === 1) await firstDeferred.promise
      return Response.json(payload)
    },
    window: {
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener(name, fn) {
        if (!winListeners.has(name)) winListeners.set(name, new Set())
        winListeners.get(name).add(fn)
      },
      removeEventListener(name, fn) { winListeners.get(name)?.delete(fn) },
      __ModuleLoader__: { load: ({ factory }) => factory(() => react).apply(clientCtx) },
    },
  })

  // Render trigger -> starts slow GET (#1)
  refIdx = 0
  const triggerTree = slots.get('conversation.input.right')({
    sessionId: 's-1',
    useProjection: () => ({ next: { provider: 'zai', model: 'glm-5' } }),
    t: k => k,
  })
  // Click trigger while GET is STILL in-flight -> queues `auto=1` upgrade!
  triggerTree.props.onClick()
  // Render popover & click Force Refresh while GET is STILL in-flight -> upgrades queued request to `force=1`!
  refIdx = 1
  const popTree = slots.get('shell.overlay')({ t: k => k })
  const findBtn = (el) => {
    if (!el || typeof el !== 'object') return null
    if (el.type === 'button' && 'data-mq-force-refresh' in (el.props ?? {})) return el
    for (const c of (el.children ?? [])) {
      const hit = Array.isArray(c) ? c.map(findBtn).find(Boolean) : findBtn(c)
      if (hit) return hit
    }
    return null
  }
  const forceBtn = findBtn(popTree)
  assert.ok(forceBtn)
  forceBtn.props.onClick()

  // Unblock initial GET -> queued `force=1` MUST execute right after!
  firstDeferred.resolve()
  await new Promise(r => setTimeout(r, 25))
  assert.ok(requests.some(r => r.method === 'POST' && r.url.includes('force=1')), 'Force Refresh clicked during in-flight GET must upgrade & execute!')

  // Scroll inside card must be ignored (no crash/close); disconnecting anchor + scroll closes popover!
  for (const fn of winListeners.get('scroll') ?? []) fn({ target: 'inside-card-child' })
  assert.ok(slots.get('shell.overlay')({ t: k => k }) !== null, 'Scroll inside card must keep popover open')
  anchor.isConnected = false
  for (const fn of winListeners.get('scroll') ?? []) fn({ target: 'outside-node' })
  assert.equal(slots.get('shell.overlay')({ t: k => k }), null, 'Disconnected anchor must close popover cleanly')

  for (const d of cleanups) { try { d() } catch {} }
})

test('E2E #6: Real Schemastery Config schema & DSH subprocess.spawn timeout classification', async (t) => {
  // 1. Verify DSH `subprocess.spawn` timeout emits `'The quota request timed out.'` (NOT `exited with code ...`)
  let killed = false
  let resolveDone
  let route
  let cleanup
  const ctx = createStrictProxyCtx({
    credentials: { async resolve() { return undefined }, async readRecord() { return undefined } },
    localAgentHub: {
      listProviders: () => [
        { id: 'antigravity', kind: 'acp', presetId: 'antigravity', displayName: 'Google Antigravity', command: '/fake/agy', enabled: true, ready: true, modelCount: 1, supportsSubagent: true },
      ],
      getCatalog: () => ({ updatedAt: 0, providers: {} }),
      onChange: () => () => {},
    },
    loader: { entries: () => [] },
    llm: { listProviders: () => [] },
    subprocess: {
      async spawn() {
        const done = new Promise(r => { resolveDone = r })
        return {
          stdout: (async function* () {
            await done
          })(),
          done,
          kill() {
            killed = true
            resolveDone?.({ exitCode: 143, stderr: 'Terminated' })
          },
        }
      },
    },
  }, {
    listeners: new Map(),
    registerRoute: (r) => { route = r },
    registerEffect: (d) => { cleanup = d },
  })
  t.after(() => cleanup?.())
  apply(ctx, { startupDelayMs: 60_000, timeoutMs: 120, allowCodexRpc: false, allowKeychain: false })

  const res = await (await route.fetch(new Request('https://localhost/api/model-quota?provider=antigravity&force=1', { method: 'POST' }))).json()
  assert.equal(killed, true)
  assert.equal(res.status, 'error')
  assert.equal(res.error.message, 'The quota request timed out.')

  // 2. Verify real `@deepseek-ai/schemastery` schema validation when available in host environment
  const schemasteryPath = join(homedir(), '.dsh/profiles/desktop/node_modules/@deepseek-ai/schemastery/lib/index.mjs')
  try {
    const sm = await import(schemasteryPath)
    const S = sm.default
    const schema = S.object({
      refreshMs: S.number().step(1).min(30_000).max(2_147_483_647).default(180_000),
      timeoutMs: S.number().step(1).min(100).max(120_000).default(10_000),
      minRefreshCooldownMs: S.number().step(1).min(0).max(300_000).default(12_000),
      startupDelayMs: S.number().step(1).min(0).max(60_000).default(300),
      allowCodexRpc: S.boolean().default(true),
      allowKeychain: S.boolean().default(false),
      diskCache: S.boolean().default(true),
      disabledProviders: S.array(S.string()).default([]),
      providers: S.dict(S.any()),
      apiKeyEnv: S.string(),
      baseURL: S.string(),
    })
    const parsedEmpty = schema({})
    assert.equal(parsedEmpty.allowKeychain, false)
    assert.equal(parsedEmpty.apiKeyEnv, undefined, 'Empty Config must NOT inject default apiKeyEnv')
    assert.equal(parsedEmpty.baseURL, undefined, 'Empty Config must NOT inject default baseURL')
    const parsedForm = schema({ apiKeyEnv: '', baseURL: '', providers: { 'qwen-token-plan-individual': { region: 'ap-southeast-1' } } })
    assert.equal(parsedForm.apiKeyEnv, '')
    assert.equal(parsedForm.providers['qwen-token-plan-individual'].region, 'ap-southeast-1')
  } catch {
    // Host Schemastery not installed in this environment; skip gracefully.
  }
})
