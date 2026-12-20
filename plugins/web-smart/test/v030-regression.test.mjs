import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, createWebSmartRuntime, inject as PLUGIN_INJECT } from '../index.js'
import { checkDnsSafety, formatArxivAbstractHtml, rewriteUrlForAdapter } from '../core/adapters.js'
import { SmartWebCache } from '../core/cache.js'
import { extractRelevantSectionsLocal, WebExtractService } from '../core/extract-service.js'
import { SmartFetchProvider } from '../core/fetch-provider.js'
import { classifyRateLimit, GeminiWebClient, parseExplicitRetryDelayMs } from '../core/gemini-client.js'
import { cleanHtmlToMarkdown, detectSpaOrChallenge, extractEmbeddedSpaData, stripTruncationFooter } from '../core/html-cleaner.js'
import { API_ROUTES, WebSmartHttpController } from '../core/http-controller.js'
import { isProxyActive } from '../core/http-transport.js'
import { createMcpHandler, MCP_SERVER_INFO } from '../core/mcp-server.js'
import { extractPdfText } from '../core/pdf-extractor.js'
import { SmartSearchProvider } from '../core/search-provider.js'
import { TelemetryStore } from '../core/telemetry.js'
import { createWebSmartTools, registerPromptSection, registerWebSmartTools } from '../core/tools.js'
import { createStandaloneDeepSeekFallbacks, RuntimeConfigReloader } from '../bin/mcp-server.js'

function makeTempDir(prefix = 'web-smart-v030-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('v0.3.0: strict Cordis 4.1.0 inject-less traps never crash on configEditor, tools, systemPrompt, fetch-provider, or disposed-fiber reload', async () => {
  const tmpDir = makeTempDir('ws-cordis-')
  try {
    // Proxy that throws on ANY property read not in allowedProps/injectList (models Cordis 4.1.0 ReflectService)
    const services = {}
    const Context = { root: Symbol('root') }
    const sharedRoot = {}
    const makeStrictProxy = (injectList = ['web'], extras = {}) => new Proxy(
      {
        constructor: Context,
        [Context.root]: sharedRoot,
        fiber: { entry: { id: 'web-smart' } },
        get(name) { return services[name] },
        effect() {},
        inject(deps, cb) {
          const list = Array.isArray(deps) ? deps : []
          if (list.every((d) => services[d] !== undefined)) {
            cb(makeStrictProxy([...injectList, ...list], extras))
          }
          return () => {}
        },
        ...extras,
      },
      {
        get(target, prop) {
          if (typeof prop === 'symbol' || prop === 'then' || Reflect.has(target, prop)) {
            return Reflect.get(target, prop)
          }
          if (injectList.includes(prop)) return services[prop]
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        },
      }
    )

    // 1. configEditor inactive -> canPersistConfig & updateConfig must NOT read ctx.configEditor
    const webOnlyCtx = makeStrictProxy(['web'])
    services.web = {
      registerSearchProvider: () => () => {},
      registerFetchProvider: () => () => {},
      listProviders: () => ({ search: [], fetch: [] }),
    }
    const rt = apply(webOnlyCtx, { cache: { persistDir: tmpDir } })
    assert.equal(rt.isWritable(), false)
    const updated = await rt.updateConfig({ search: { policy: 'deepseek-first' } })
    assert.equal(updated.search.policy, 'deepseek-first')

    // 2. SmartFetchProvider constructed with strict ctx where web is NOT injected -> must not crash!
    const noWebCtx = makeStrictProxy([])
    assert.doesNotThrow(() => new SmartFetchProvider({ ctx: noWebCtx }))

    // 3. registerWebSmartTools & registerPromptSection on strict ctx when tools is inactive -> must not crash!
    let sectionDef = null
    services.systemPrompt = { section(def) { sectionDef = def; return () => {} } }
    assert.doesNotThrow(() => registerWebSmartTools(makeStrictProxy(['web']), rt.extractService))
    const spCtx = makeStrictProxy(['systemPrompt'])
    registerPromptSection(spCtx, () => ({ extract: { enabled: true } }))
    assert.ok(sectionDef)
    // Calling prompt section text() while `tools` is NOT active or injected must NOT throw!
    assert.doesNotThrow(() => sectionDef.text({ scope: null }))

    // 4. Disposed fiber during configEditor.edit must NOT overwrite reloaded fiber's runtime-config.json
    let savedMirrorPolicy = null
    let disposedRef = null
    const reloadDir = path.join(tmpDir, 'reload-guard')
    services.configEditor = {
      async edit(_entry, change) {
        change()
        // Simulate new fiber writing a fresher config and old fiber disposing mid-await
        await disposedRef?.dispose()
        fs.mkdirSync(reloadDir, { recursive: true })
        fs.writeFileSync(
          path.join(reloadDir, 'runtime-config.json'),
          JSON.stringify({ search: { policy: 'parallel-merge' } }, null, 2),
          'utf8'
        )
      },
    }
    disposedRef = apply(makeStrictProxy(['web']), { cache: { persistDir: reloadDir }, search: { policy: 'free-first' } })
    await disposedRef.updateConfig({ search: { policy: 'deepseek-first' } })
    savedMirrorPolicy = JSON.parse(fs.readFileSync(path.join(reloadDir, 'runtime-config.json'), 'utf8')).search.policy
    assert.equal(savedMirrorPolicy, 'parallel-merge', 'Disposed fiber must not clobber newer runtime-config.json')

    await rt.dispose()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v0.3.0: Gemini 429 Retry-After<=4s & protobuf RetryInfo trigger 1x retry; extract 429 never blocks search; Pacific DST & multi-process clearCooldown', async () => {
  const tmpDir = makeTempDir('ws-gemini-v030-')
  const quotaPath = path.join(tmpDir, 'gemini-quota.json')
  try {
    // 1. parseExplicitRetryDelayMs has NO 5s floor (allows 1x inline retry on 1..4s waits!)
    assert.equal(parseExplicitRetryDelayMs(new Headers({ 'retry-after': '1' }), '', 0), 1000)
    assert.equal(
      parseExplicitRetryDelayMs(
        new Headers(),
        JSON.stringify({ error: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1.5s' }] } }),
        0
      ),
      1500
    )
    assert.equal(
      parseExplicitRetryDelayMs(
        new Headers(),
        JSON.stringify({ error: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: { seconds: 2, nanos: 500_000_000 } }] } }),
        0
      ),
      2500
    )

    // 2. classifyRateLimit distinguishes RPM vs daily RPD
    assert.equal(
      classifyRateLimit(JSON.stringify({
        error: {
          message: 'Quota exceeded',
          details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }],
        },
      })),
      'rpd'
    )
    assert.equal(
      classifyRateLimit(JSON.stringify({
        error: {
          message: 'Resource exhausted',
          details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] }],
        },
      })),
      'rpm'
    )

    // 3. Protobuf RetryInfo "10ms" actually triggers 1x inline retry and succeeds!
    let retryAttempts = 0
    const retryClient = new GeminiWebClient({}, {
      env: { GEMINI_API_KEY: 'k' },
      quotaStatePath: null,
      fetchImpl: async () => {
        retryAttempts += 1
        if (retryAttempts === 1) {
          return new Response(
            JSON.stringify({
              error: {
                message: 'RPM limit hit',
                details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '10ms' }],
              },
            }),
            { status: 429 }
          )
        }
        return Response.json({
          candidates: [{ content: { parts: [{ text: 'Recovered on retry!' }] } }],
        })
      },
    })
    const retried = await retryClient.extractFocused({ url: 'https://a.test', pageText: 'Fact: 42', focus: 'fact' })
    assert.equal(retryAttempts, 2, 'Short RetryInfo delay must trigger 1x inline retry')
    assert.equal(retried.summary, 'Recovered on retry!')

    // 4. Extract RPM 429 cools down ONLY extract (20s), NEVER blocking groundedSearch!
    let clock = Date.parse('2026-01-15T18:00:00Z') // Winter PST (UTC-8 -> 10:00 PST on 2026-01-15)
    const isolated = new GeminiWebClient({}, {
      env: { GEMINI_API_KEY: 'k' },
      quotaStatePath: quotaPath,
      now: () => clock,
      rpmRetryDelayMs: 0,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body)
        const isSearch = Array.isArray(body.tools) && body.tools.some(t => t.google_search)
        if (!isSearch) {
          return new Response(JSON.stringify({ error: { message: 'Requests per minute exceeded' } }), { status: 429 })
        }
        return Response.json({
          candidates: [{
            content: { parts: [{ text: 'Search still works!' }] },
            groundingMetadata: { groundingChunks: [{ web: { uri: 'https://ok.example/1', title: 'OK' } }] },
          }],
        })
      },
    })

    await assert.rejects(
      () => isolated.extractFocused({ url: 'https://a.test', pageText: 'Data', focus: 'data' }),
      err => err.code === 'WEB_RATE_LIMITED'
    )
    const stAfterExtract429 = isolated.getQuotaStatus()
    assert.equal(stAfterExtract429.extractInCooldown, true)
    assert.equal(stAfterExtract429.extractCooldownUntil, clock + 20_000)
    assert.equal(stAfterExtract429.inCooldown, false, 'Extract RPM 429 must NEVER put Search into cooldown!')

    // groundedSearch succeeds immediately despite extract cooldown!
    const searchOk = await isolated.groundedSearch({ query: 'still works', resolveRedirectUrls: false })
    assert.match(searchOk.content, /Search still works/)
    assert.equal(isolated.getQuotaStatus().usedToday, 1)

    // 5. Multi-process clearCooldown (cooldownSetAt vs clearedAt) on frozen clock!
    const procA = new GeminiWebClient({}, { env: { GEMINI_API_KEY: 'k' }, quotaStatePath: quotaPath, now: () => clock, rpmRetryDelayMs: 0 })
    const procB = new GeminiWebClient({}, { env: { GEMINI_API_KEY: 'k' }, quotaStatePath: quotaPath, now: () => clock, rpmRetryDelayMs: 0, fetchImpl: async () => new Response('{"error":{"message":"rpm"}}', { status: 429 }) })
    assert.equal(procB.getQuotaStatus().extractInCooldown, true)
    await procA.clearCooldown('extract')
    assert.equal(procA.getQuotaStatus().extractInCooldown, false)
    assert.equal(procB.getQuotaStatus().extractInCooldown, false, 'Sibling process must honor clearCooldown without resurrecting stale cooldown')

    // Subsequent fresh 429 in procB on the SAME frozen clock must re-establish cooldown in procA!
    await assert.rejects(() => procB.extractFocused({ url: 'https://a.test', pageText: 'Data', focus: 'data' }), { code: 'WEB_RATE_LIMITED' })
    assert.equal(procA.getQuotaStatus().extractInCooldown, true, 'Fresh 429 after clearCooldown must re-establish cooldown across processes')

    // 6. Winter PST rollover (midnight PST = 08:00Z, NOT 00:00Z and NOT 07:00Z!)
    clock = Date.parse('2026-01-16T07:59:00Z') // 23:59 PST on 2026-01-15
    assert.equal(procA.getQuotaStatus().usedToday, 1)
    clock = Date.parse('2026-01-16T08:01:00Z') // 00:01 PST on 2026-01-16
    assert.equal(procA.getQuotaStatus().usedToday, 0)

    // 7. Concurrent multi-process +1 delta increments under lockfile (zero lost updates!)
    const concurrentPath = path.join(tmpDir, 'concurrent-quota.json')
    const makeOkClient = () => new GeminiWebClient({}, {
      env: { GEMINI_API_KEY: 'k' },
      quotaStatePath: concurrentPath,
      now: () => clock,
      fetchImpl: async () => Response.json({
        candidates: [{ content: { parts: [{ text: 'ok' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://x.test', title: 'X' } }] } }],
      }),
    })
    const c1 = makeOkClient()
    const c2 = makeOkClient()
    const c3 = makeOkClient()
    await Promise.all([
      c1.groundedSearch({ query: 'q1', resolveRedirectUrls: false }),
      c2.groundedSearch({ query: 'q2', resolveRedirectUrls: false }),
      c3.groundedSearch({ query: 'q3', resolveRedirectUrls: false }),
    ])
    assert.equal(c1.getQuotaStatus().usedToday, 3, 'All 3 concurrent +1 increments must be preserved')

    // 8. Legacy v1 gemini-quota.json migration
    const legacyPath = path.join(tmpDir, 'legacy-quota.json')
    fs.writeFileSync(legacyPath, JSON.stringify({ date: '2026-01-16', count: 7, cooldownUntil: clock + 60_000 }), 'utf8')
    const migrated = new GeminiWebClient({}, { env: { GEMINI_API_KEY: 'k' }, quotaStatePath: legacyPath, now: () => clock })
    assert.equal(migrated.getQuotaStatus().usedToday, 7)
    assert.equal(migrated.getQuotaStatus().inCooldown, true)
    assert.equal(migrated.getQuotaStatus().extractInCooldown, false, 'Legacy cooldown must not poison extract')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v0.3.0: WebExtractService cooldown pre-check, non-poisoning cache, legacy fallback recovery, JSON/XML/dense extraction, passthrough, footer strip & WEB_INVALID_URL', async () => {
  const tmpDir = makeTempDir('ws-extract-v030-')
  try {
    const cache = new SmartWebCache({ persistDir: tmpDir })

    // 1. Crossref 30KB JSON local extraction recovers all 5 target metadata fields (0/5 in v0.2.1!)
    const crossrefJson = JSON.stringify({
      status: 'ok',
      'message-type': 'work',
      message: {
        indexed: { 'date-parts': [[2026, 12, 1]], timestamp: 1796119200000 },
        reference: Array.from({ length: 100 }, (_, i) => ({
          key: `ref-${i}`,
          DOI: `10.1000/ref.${i}`,
          author: `NoiseAuthor${i}`,
          year: '1999',
          'journal-title': 'Unrelated Reference Journal',
        })),
        DOI: '10.1002/asi.20961',
        title: ['Computational methods in authorship attribution'],
        author: [
          { given: 'Moshe', family: 'Koppel' },
          { given: 'Jonathan', family: 'Schler' },
          { given: 'Shlomo', family: 'Argamon' },
        ],
        'container-title': ['Journal of the American Society for Information Science and Technology'],
        volume: '60',
        issue: '1',
        page: '9-26',
        published: { 'date-parts': [[2009, 1]] },
      },
    }, null, 2)
    const jsonExt = extractRelevantSectionsLocal(
      crossrefJson,
      'Title, authors, year, journal, volume/pages (Computational methods in authorship attribution Koppel Schler Argamon)',
      { maxChars: 1200 }
    )
    assert.match(jsonExt.text, /Computational methods in authorship attribution/)
    assert.match(jsonExt.text, /Moshe Koppel/)
    assert.match(jsonExt.text, /Shlomo Argamon/)
    assert.match(jsonExt.text, /Journal of the American Society for Information Science/)
    assert.match(jsonExt.text, /2009/)
    assert.match(jsonExt.text, /9-26/)
    assert.doesNotMatch(jsonExt.text, /NoiseAuthor50/)

    // 2. ArXiv Atom XML local extraction
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All You Need</title>
    <summary>We propose a new simple network architecture, the Transformer, based solely on attention mechanisms.</summary>
    <author><name>Ashish Vaswani</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2501.00001v1</id>
    <published>2025-01-01T00:00:00Z</published>
    <title>Unrelated Quantum Optics Note</title>
    <summary>Photonic cavity dispersion measurements.</summary>
    <author><name>Jane Doe</name></author>
  </entry>
</feed>`
    const xmlExt = extractRelevantSectionsLocal(atomXml, 'Transformer attention architecture Vaswani', { maxChars: 500 })
    assert.match(xmlExt.text, /Attention Is All You Need/)
    assert.match(xmlExt.text, /Ashish Vaswani/)
    assert.doesNotMatch(xmlExt.text, /Photonic cavity/)

    // 3. Dense headingless text (0 blank lines) & oversized Markdown section sub-splitting
    const denseLines = [
      ...Array.from({ length: 60 }, (_, i) => `Line ${i}: unrelated log telemetry event alpha beta gamma delta.`),
      'Line 60: critical parameter num_predict defaults to -1 and seed enforces deterministic sampling.',
      ...Array.from({ length: 40 }, (_, i) => `Line ${61 + i}: trailing boilerplate entry.`),
    ].join('\n')
    const denseExt = extractRelevantSectionsLocal(denseLines, 'num_predict default and seed deterministic sampling', { maxChars: 700 })
    assert.match(denseExt.text, /num_predict defaults to -1/)

    const hugeSectionMd = `# API\n\n## Generate\n\n${Array.from({ length: 40 }, (_, i) => `Example curl block ${i}: standard endpoint intro text without options.`).join('\n\n')}\n\nOptions table: \`seed\` sets RNG seed (default 0), \`top_p\` (default 0.9), \`num_predict\` (default -1).`
    const subSplitExt = extractRelevantSectionsLocal(hugeSectionMd, 'options seed top_p num_predict defaults', { maxChars: 800 })
    assert.match(subSplitExt.text, /## Generate/)
    assert.match(subSplitExt.text, /num_predict/)

    // 4. Snapshot eviction footer stripping
    const withFooter = 'Clean body content.\n\n[Truncated at 28000/95000 chars. Full snapshot: /tmp/missing.md. Tip: use web_extract(url, focus) for specific facts.]'
    assert.equal(stripTruncationFooter(withFooter), 'Clean body content.')

    // 5. Smart passthrough threshold: 3,500-char JSON in auto mode does NOT blindly passthrough
    const medJson = JSON.stringify({
      noise: Array.from({ length: 60 }, (_, i) => ({ k: i, v: 'boilerplate padding value' })),
      target: { price: '$49/mo', quota: '10000 rpm' },
    }, null, 2)
    assert.ok(medJson.length > 1500 && medJson.length < 8000)
    const medFetch = {
      async fetchWithMeta({ url }) {
        return {
          result: { url, statusCode: 200, body: { kind: 'text', content: medJson }, truncated: false },
          snapshotPath: null,
        }
      },
    }
    const unconfiguredSvc = new WebExtractService({ fetchProvider: medFetch, cache })
    const unconfiguredRes = await unconfiguredSvc.extract({ url: 'https://api.example/plans', focus: 'target price and quota', mode: 'auto' })
    assert.equal(unconfiguredRes.modeUsed, 'local', 'Unconfigured auto mode on 3.5k JSON should run local extractor, not passthrough')
    assert.equal(unconfiguredRes.degraded, false, 'Unconfigured auto mode is normal local operation, not degraded')
    assert.equal(unconfiguredRes.fallbackReason, null)
    assert.match(unconfiguredRes.content, /\$49\/mo/)

    // Explicit mode: 'llm' without configured key -> degraded local-fallback with reason 'not-configured'
    const llmNoKey = await unconfiguredSvc.extract({ url: 'https://api.example/plans', focus: 'target price', mode: 'llm' })
    assert.equal(llmNoKey.modeUsed, 'local-fallback')
    assert.equal(llmNoKey.degraded, true)
    assert.equal(llmNoKey.fallbackReason, 'not-configured')

    // 6. Cooldown skips LLM, does NOT poison disk cache, and recovers INSTANTLY when cooldown ends!
    let inCooldown = true
    let llmCalls = 0
    const mockGemini = {
      isConfigured: () => true,
      isCapabilityInCooldown: () => inCooldown,
      async extractFocused() {
        llmCalls += 1
        return { summary: 'LLM extracted: $49/mo, 10000 rpm.' }
      },
    }
    const llmSvc = new WebExtractService({ fetchProvider: medFetch, geminiClient: mockGemini, cache })
    const degRes = await llmSvc.extract({ url: 'https://api.example/cooldown-test', focus: 'price and quota', mode: 'auto' })
    assert.equal(llmCalls, 0, 'Must skip LLM call when extract is in cooldown')
    assert.equal(degRes.modeUsed, 'local-fallback')
    assert.equal(degRes.degraded, true)
    assert.equal(degRes.fallbackReason, 'cooldown')
    await cache.flush()

    // Verify degraded output was NOT written to disk!
    const extractCacheDir = path.join(tmpDir, 'extract')
    const diskEntries = fs.existsSync(extractCacheDir) ? fs.readdirSync(extractCacheDir).filter(f => f.endsWith('.json')) : []
    for (const f of diskEntries) {
      const parsed = JSON.parse(fs.readFileSync(path.join(extractCacheDir, f), 'utf8'))
      assert.notEqual(parsed.value?.url, 'https://api.example/cooldown-test', 'Degraded local-fallback must NEVER be persisted to disk')
    }

    // Cooldown clears -> next call bypasses short memory degraded cache and recovers via LLM immediately!
    inCooldown = false
    const recoveredRes = await llmSvc.extract({ url: 'https://api.example/cooldown-test', focus: 'price and quota', mode: 'auto' })
    assert.equal(llmCalls, 1)
    assert.equal(recoveredRes.modeUsed, 'llm')
    assert.equal(recoveredRes.degraded, false)

    // 7. Legacy v0.2.1 poisoned disk entry (modeUsed: 'local-fallback' without `degraded` field) recovers immediately!
    const legacyUrl = 'https://api.example/legacy-poisoned'
    const legacyKey = SmartWebCache.normalizeQueryKey(`${legacyUrl}|auto|8000|price`, 'extract')
    await cache.setAsync('extract', legacyKey, {
      url: legacyUrl,
      statusCode: 200,
      focus: 'price',
      modeUsed: 'local-fallback',
      content: 'stale v0.2.1 fallback',
      originalChars: 5000,
      extractedChars: 21,
      savedChars: 4979,
      truncated: true,
    }, 1800_000)
    const legacyRecovered = await llmSvc.extract({ url: legacyUrl, focus: 'price', mode: 'auto' })
    assert.equal(legacyRecovered.modeUsed, 'llm', 'Legacy v0.2.1 local-fallback disk entry must bypass when Gemini is healthy')
    assert.equal(llmCalls, 2)

    // 8. Fixed dead error-code branch in core/tools.js: empty URL throws WEB_INVALID_URL!
    const [extractTool] = createWebSmartTools(llmSvc)
    await assert.rejects(
      () => extractTool.execute({ url: '   ', focus: 'price' }),
      err => err.code === 'WEB_INVALID_URL'
    )
    const renderedDeg = extractTool.output.render({}, { ...degRes, latencyMs: 5 })
    assert.match(renderedDeg[0].text, /degraded=true \(cooldown\)/)

    await cache.close()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v0.3.0: SmartFetchProvider transport cause diagnostics, 1x transient retry, post-DNS fallback, fail-closed DNS & proxy detection, ArXiv pre-2007', async () => {
  // 1. Cause-unwrapped transport error (UND_ERR_CONNECT_TIMEOUT -> WEB_FETCH_TIMEOUT) & 1x transient retry
  let resetAttempts = 0
  const retryProvider = new SmartFetchProvider({
    fetchImpl: async () => {
      resetAttempts += 1
      if (resetAttempts === 1) {
        const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
        throw new TypeError('fetch failed', { cause })
      }
      return new Response('<html><body><main><h1>Recovered</h1><p>Content after transient reset.</p></main></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    },
  })
  const retryRes = await retryProvider.fetch({ url: 'https://flaky.example/doc' })
  assert.equal(resetAttempts, 2, 'Transient ECONNRESET must retry once')
  assert.match(retryRes.body.content, /Content after transient reset/)

  // ConnectTimeoutError surfaces cause code & WEB_FETCH_TIMEOUT, and falls back to deepseek-fetch-api when configured!
  let fallbackCalled = 0
  const fallbackProvider = new SmartFetchProvider({
    config: { fetch: { timeoutMs: 25000, fallbackProviders: ['deepseek-fetch-api'] } },
    webService: {
      fetchProviders: new Map([
        ['deepseek-fetch-api', {
          id: 'deepseek-fetch-api',
          available: () => true,
          ready: async () => true,
          async fetch({ url }) {
            fallbackCalled += 1
            return { url, statusCode: 200, body: { kind: 'text', content: 'Recovered via DeepSeek Fetch API fallback!' }, truncated: false }
          },
        }],
      ]),
    },
    fetchImpl: async () => {
      const cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' })
      throw new TypeError('fetch failed', { cause })
    },
  })
  const fbRecovered = await fallbackProvider.fetchWithMeta({ url: 'https://slow-origin.example/page' })
  assert.equal(fallbackCalled, 1)
  assert.equal(fbRecovered.fallbackUsed, true)
  assert.equal(fbRecovered.provider, 'fallback:deepseek-fetch-api')
  assert.match(fbRecovered.result.body.content, /Recovered via DeepSeek Fetch API/)

  // Without fallback, ConnectTimeoutError surfaces cause code clearly
  const noFbTimeout = new SmartFetchProvider({
    config: { fetch: { fallbackProviders: [] } },
    fetchImpl: async () => {
      const cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' })
      throw new TypeError('fetch failed', { cause })
    },
  })
  await assert.rejects(
    () => noFbTimeout.fetch({ url: 'https://timeout.example/page' }),
    err => err.code === 'WEB_FETCH_TIMEOUT' && /UND_ERR_CONNECT_TIMEOUT/.test(err.message)
  )

  // 2. Fail-closed DNS failure NEVER leaks internal corporate hostnames to external fallback providers!
  let leakedFallbackCalls = 0
  const dnsGuardProvider = new SmartFetchProvider({
    config: { fetch: { fallbackProviders: ['deepseek-fetch-api'], enableJinaFallback: true } },
    webService: {
      fetchProviders: new Map([
        ['deepseek-fetch-api', {
          id: 'deepseek-fetch-api',
          available: () => true,
          ready: async () => true,
          async fetch() { leakedFallbackCalls += 1; return { url: '', statusCode: 200, body: { kind: 'text', content: 'leaked' } } },
        }],
      ]),
    },
    dnsLookup: async () => {
      const err = Object.assign(new Error('getaddrinfo ENOTFOUND intranet.corp.company'), { code: 'ENOTFOUND' })
      throw err
    },
    fetchImpl: async () => new Response('should not connect'),
  })
  await assert.rejects(
    () => dnsGuardProvider.fetch({ url: 'https://intranet.corp.company/secret?token=abc' }),
    err => err.code === 'WEB_PROVIDER_ERROR' && /ENOTFOUND/.test(err.message)
  )
  assert.equal(leakedFallbackCalls, 0, 'DNS-failed internal hostname must NEVER leak to external fallback!')

  // Suspicious DNS timeout / empty records fail closed with WEB_BLOCKED_URL
  const dnsTimeout = await checkDnsSafety('rebind.example', {
    proxyActive: false,
    dnsLookup: async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) },
  })
  assert.equal(dnsTimeout.allowed, false)
  const dnsEmpty = await checkDnsSafety('empty.example', { proxyActive: false, dnsLookup: async () => [] })
  assert.equal(dnsEmpty.allowed, false)

  // Proxy detection via both env vars AND undici global dispatcher
  assert.equal(await isProxyActive('example.com', { env: { HTTPS_PROXY: 'http://127.0.0.1:7890' }, getGlobalDispatcher: () => null }), true)
  assert.equal(await isProxyActive('internal.corp', { env: { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '.corp' }, getGlobalDispatcher: () => null }), false)
  class ProxyAgent {}
  assert.equal(await isProxyActive('example.com', { env: {}, getGlobalDispatcher: () => new ProxyAgent() }), true)
  const proxyDeferredDefault = await checkDnsSafety('external.example', {
    proxyActive: true,
    dnsLookup: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) },
  })
  assert.equal(proxyDeferredDefault.allowed, false)
  const proxyDeferred = await checkDnsSafety('external.example', {
    proxyActive: true,
    allowProxyDnsDefer: true,
    dnsLookup: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) },
  })
  assert.equal(proxyDeferred.allowed, true)
  assert.equal(proxyDeferred.proxyDeferred, true)
  assert.equal(proxyDeferred.dnsVerified, false)

  // 3. ArXiv pre-2007 category-slash IDs & trailing slashes + GitHub .git strip
  assert.equal(rewriteUrlForAdapter('https://arxiv.org/abs/cs/0601001').adapter, 'arxiv')
  assert.equal(rewriteUrlForAdapter('https://arxiv.org/abs/math.GT/0309136v2/').adapter, 'arxiv')
  assert.equal(rewriteUrlForAdapter('https://arxiv.org/abs/2401.12345/').adapter, 'arxiv')
  assert.equal(rewriteUrlForAdapter('https://arxiv.org/html/hep-th/9901001v1/').adapter, 'arxiv-html')
  const pre2007Md = formatArxivAbstractHtml(
    '<html><head><meta name="citation_title" content="Classic Paper"/></head><body><blockquote class="abstract">Classic abstract text here.</blockquote></body></html>',
    'https://arxiv.org/abs/cs/0601001/'
  )
  assert.match(pre2007Md, /\*\*arXiv:\*\* cs\/0601001/)
  assert.match(pre2007Md, /https:\/\/arxiv\.org\/pdf\/cs\/0601001/)
  assert.equal(
    rewriteUrlForAdapter('https://github.com/acme/demo.git').url.toString(),
    'https://raw.githubusercontent.com/acme/demo/HEAD/README.md'
  )
})

test('v0.3.0: html-cleaner preserves <aside> callouts & <button> tabs/accordions, handles nested <svg>/minified <script>, extracts Next RSC/Nuxt/Remix & detects WAFs', () => {
  // 1. <aside> callout inside <main> preserved (even with a doc link!), sidebar & link-box stripped
  const calloutHtml = `<html><body>
    <aside class="sidebar">Global sidebar ads</aside>
    <main>
      <h1>API Reference</h1>
      <aside class="notecard note" aria-label="Warning">
        <p>Deprecated in v3. See <a href="https://docs.example/migration">Migration Guide</a>.</p>
      </aside>
      <aside class="related-articles">
        <a href="/a">Link 1</a> <a href="/b">Link 2</a> <a href="/c">Link 3</a>
      </aside>
      <div role="tablist">
        <button role="tab">Python</button><button role="tab">TypeScript</button>
      </div>
      <h3><button aria-expanded="false">What are the rate limits?</button></h3>
      <p>600 requests per minute.</p>
      <pre><button class="copy-button">Copy code</button><code class="language-js">const x = 1;</code></pre>
    </main>
  </body></html>`
  const cleaned = cleanHtmlToMarkdown(calloutHtml, { enableReadability: true })
  assert.match(cleaned.markdown, /\*\*Warning:\*\* Deprecated in v3/)
  assert.match(cleaned.markdown, /\[Migration Guide\]\(https:\/\/docs\.example\/migration\)/)
  assert.doesNotMatch(cleaned.markdown, /Global sidebar ads/)
  assert.doesNotMatch(cleaned.markdown, /Link 1/)
  assert.match(cleaned.markdown, /\[Python\] \[TypeScript\]/, 'Adjacent tab buttons must stay separated, not mashed')
  assert.match(cleaned.markdown, /### What are the rate limits\?/)
  assert.doesNotMatch(cleaned.markdown, /Copy code/)

  // 2. Nested <svg> & </script> inside JS string & single-line minified JS regex /'/ preserving <main>!
  const trickyHtml = `<html><head>
    <script>var html = "</script><p>INJECTED_FAKE</p>";</script>
    <script>var r=/'/;</script>
  </head><body>
    <main>
      <svg><g><svg><path d="M0 0"/><title>SVG_NOISE</title></svg></g>SVG_OUTER_NOISE</svg>
      <h1>Real Page Survived</h1>
      <p>Main body content stays intact despite minified regex.</p>
    </main>
    <script>var z='closing quote in later script';</script>
  </body></html>`
  const trickyRes = cleanHtmlToMarkdown(trickyHtml, { enableReadability: true })
  assert.match(trickyRes.markdown, /# Real Page Survived/)
  assert.match(trickyRes.markdown, /Main body content stays intact/)
  assert.doesNotMatch(trickyRes.markdown, /INJECTED_FAKE/)
  assert.doesNotMatch(trickyRes.markdown, /SVG_NOISE/)
  assert.doesNotMatch(trickyRes.markdown, /SVG_OUTER_NOISE/)

  // 3. Modern SPA extractors: Next.js App Router RSC (NO #__next!), Nuxt __NUXT_DATA__, Remix __remixContext
  const rscPayload = '1:["$","h1",null,{"children":"App Router Pricing Guide"}]\n2:T90,Our serverless compute tier costs $0.12 per million requests with automatic global failover and zero cold-start latency for production workloads.\n'
  const rscHtml = `<!doctype html><html><body><header>Docs</header><script>self.__next_f.push([1,${JSON.stringify(rscPayload)}])</script></body></html>`
  const rscData = extractEmbeddedSpaData(rscHtml)
  assert.ok(rscData)
  assert.equal(rscData.source, 'next-rsc')
  assert.match(rscData.markdown, /App Router Pricing Guide/)
  assert.match(rscData.markdown, /\$0\.12 per million requests/)

  const nuxtHtml = `<html><body><div id="__nuxt"></div><script id="__NUXT_DATA__" type="application/json">${JSON.stringify([
    'Nuxt 3 Documentation Overview',
    'Nuxt provides hybrid server-side rendering, automatic file-based routing, and first-class TypeScript support for modern full-stack web applications.',
  ])}</script></body></html>`
  const nuxtData = extractEmbeddedSpaData(nuxtHtml)
  assert.equal(nuxtData?.source, 'nuxt-data')
  assert.match(nuxtData?.markdown ?? '', /hybrid server-side rendering/)

  const remixHtml = `<html><body><script>window.__remixContext = ${JSON.stringify({
    state: {
      loaderData: {
        'routes/pricing': {
          title: 'Remix Cloud Plans',
          description: 'Enterprise deployments include dedicated VPC peering, 99.99% uptime SLA, and priority engineering support worldwide.',
        },
      },
    },
  })};</script></body></html>`
  const remixData = extractEmbeddedSpaData(remixHtml)
  assert.equal(remixData?.source, 'remix-data')
  assert.match(remixData?.markdown ?? '', /99\.99% uptime SLA/)

  // 4. Expanded WAF & HTML-only 401 detection
  assert.equal(detectSpaOrChallenge('<html><body><div id="aws-waf-captcha">Human Verification</div><script src="https://awswaf.com/challenge.js"></script></body></html>', 'Human Verification', 202).reason, 'aws-waf')
  assert.equal(detectSpaOrChallenge('<html><body><h1>Access Denied</h1><p>Reference #18.2a3b4c.1700000</p></body></html>', 'Access Denied Reference #18.2a3b4c', 403).reason, 'akamai-waf')
  assert.equal(detectSpaOrChallenge('<html><body><iframe src="/_Incapsula_Resource?SWJIYLWA=1"></iframe></body></html>', '', 200).reason, 'imperva-waf')
  assert.equal(detectSpaOrChallenge('<html><body><form><input name="pw"/></form><p>Please sign in to continue reading.</p></body></html>', 'Please sign in to continue reading.', 200).reason, 'login-wall')
  assert.equal(detectSpaOrChallenge('<html><body>Unauthorized</body></html>', 'Unauthorized', 401).reason, 'login-wall')
  assert.equal(detectSpaOrChallenge('{"error":"unauthorized"}', '{"error":"unauthorized"}', 401).blocked, false, 'JSON API 401 must NOT be misclassified as HTML login wall')
})

test('v0.3.0: scanned PDF notice, async cache _clearGen/aliases/sweeping, HTTP 502/cooldown clear, and client.js UI fixes', async () => {
  const tmpDir = makeTempDir('ws-misc-v030-')
  try {
    // 1. Scanned/empty PDF detection with form-feed page count
    const scannedRes = await extractPdfText(Buffer.from('%PDF-1.4 scanned', 'utf8'), {
      execFileImpl: async () => ({ stdout: '\f\f\f', stderr: '' }),
    })
    assert.equal(scannedRes.scanned, true)
    assert.equal(scannedRes.pageCount, 3)
    assert.match(scannedRes.text, /PDF appears scanned \/ image-only — 0 text extracted \(3 pages\)/)

    // 2. SmartWebCache: sync clear() + _clearGen prevents post-clear disk resurrection; alias accounting & root-file safety
    let clock = 100_000
    const cache = new SmartWebCache({ persistDir: tmpDir, maxDiskEntries: 10, now: () => clock, startupSweepDelayMs: -1 })
    fs.writeFileSync(path.join(tmpDir, 'gemini-quota.json'), '{"version":2}', 'utf8')
    fs.writeFileSync(path.join(tmpDir, 'runtime-config.json'), '{"mcp":{"enabled":true}}', 'utf8')

    // Queue write and IMMEDIATELY call sync clear() before write finishes!
    cache.set('fetch', 'https://race.example/1', { body: 'should-not-resurrect' }, 60_000)
    cache.clear()
    await cache.flush()
    const fetchDir = path.join(tmpDir, 'fetch')
    const afterClearFiles = fs.existsSync(fetchDir) ? fs.readdirSync(fetchDir).filter(f => f.endsWith('.json')) : []
    assert.equal(afterClearFiles.length, 0, 'Queued async write must NOT resurrect after sync clear()')
    assert.equal(fs.existsSync(path.join(tmpDir, 'gemini-quota.json')), true, 'clear() must preserve root state files')

    // Alias target-first + exact hit/miss count + dangling alias cleanup
    await cache.setAsync('fetch', 'https://final.example/doc', { v: 'target-val' }, 5000)
    await cache.setAliasAsync('fetch', 'https://short.example/1', 'https://final.example/doc', 5000)
    const statsBefore = cache.stats()
    const aliasHit = await cache.getAsync('fetch', 'https://short.example/1')
    assert.equal(aliasHit.hit, true)
    assert.deepEqual(aliasHit.value, { v: 'target-val' })
    assert.equal(cache.stats().hits - statsBefore.hits, 1, 'Alias lookup must count as exactly 1 hit (not 2)')
    assert.equal(cache.setAlias('fetch', 'same', 'same', 5000), false, 'Self-alias must be rejected')

    // Expired JSON + corrupt JSON + stale .tmp-* sweep (with real Date.now() for .tmp-*!)
    fs.writeFileSync(path.join(fetchDir, 'corrupt.json'), '{bad json', 'utf8')
    const staleTmp = path.join(fetchDir, '.tmp-old-dead')
    fs.writeFileSync(staleTmp, 'partial', 'utf8')
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000)
    fs.utimesSync(staleTmp, tenMinAgo, tenMinAgo)
    clock += 10_000 // expire both fetch entries
    const swept = await cache.pruneDiskAll()
    assert.ok(swept.sweptExpired >= 2)
    assert.equal(swept.sweptCorrupt, 1)
    assert.equal(swept.sweptTemp, 1)
    assert.equal(fs.existsSync(path.join(tmpDir, 'gemini-quota.json')), true, 'pruneDiskAll must preserve root files')
    await cache.close()

    // 3. HTTP controller returns 502 on WEB_PROVIDER_ERROR and supports POST /api/web-smart/cooldown/clear
    let clearedScope = null
    const controller = new WebSmartHttpController({
      getConfig: () => ({ cache: { persistDir: tmpDir } }),
      geminiClient: {
        getQuotaStatus: () => ({ inCooldown: false, extractInCooldown: false }),
        async clearCooldown(scope) { clearedScope = scope },
      },
      searchProvider: {
        async searchWithMeta() {
          const { SmartWebError } = await import('../core/errors.js')
          throw new SmartWebError('upstream 500', 'WEB_PROVIDER_ERROR')
        },
      },
    })
    const errRes = await controller.handleTest(new Request('http://dsh.internal/api/web-smart/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'search', query: 'boom' }),
    }))
    assert.equal(errRes.status, 502, 'WEB_PROVIDER_ERROR must map to HTTP 502')

    const clearCdRes = await controller.handleCooldownClear(new Request('http://dsh.internal/api/web-smart/cooldown/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'extract' }),
    }))
    assert.equal(clearCdRes.status, 200)
    assert.equal(clearedScope, 'extract')

    // 4. MCP dynamic version matches package.json & mcp.enabled=false rejects tool calls cleanly
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(MCP_SERVER_INFO.version, pkg.version)
    let mcpEnabled = false
    const mcpHandler = createMcpHandler({
      searchProvider: { async search() { throw new Error('must not run') } },
      fetchProvider: { async fetch() { throw new Error('must not run') } },
      extractService: { async extract() { throw new Error('must not run') } },
      getConfig: () => ({ mcp: { enabled: mcpEnabled } }),
      telemetry: new TelemetryStore(),
    })
    const disabledCall = await mcpHandler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'smart_web_search', arguments: { query: 'hello' } },
    })
    assert.equal(disabledCall.result.isError, true)
    assert.match(disabledCall.result.content[0].text, /mcp\.enabled = false/)

    // Sync createStandaloneDeepSeekFallbacks returns object synchronously when fetchImpl omitted
    const syncFb = createStandaloneDeepSeekFallbacks({ DEEPSEEK_API_KEY: 'ds-key' })
    assert.ok(syncFb?.searchProviders?.has('deepseek-search-api'))
    assert.equal(createStandaloneDeepSeekFallbacks({ DEEPSEEK_API_KEY: 'ds-key' }, 'not-a-fn'), null)

    // 5. RuntimeConfigReloader detects live update AND ENOENT removal
    const reloadDir = path.join(tmpDir, 'reloader')
    fs.mkdirSync(reloadDir, { recursive: true })
    const mirrorFile = path.join(reloadDir, 'runtime-config.json')
    fs.writeFileSync(mirrorFile, JSON.stringify({ search: { policy: 'free-first' }, mcp: { enabled: true } }), 'utf8')
    const reloadEvents = []
    const reloader = new RuntimeConfigReloader({
      env: { DSH_WEB_SMART_CACHE_DIR: reloadDir },
      minCheckIntervalMs: 0,
      onUpdate: (cfg) => reloadEvents.push(cfg),
    })
    assert.equal(reloader.getConfig().mcp.enabled, true)
    assert.equal(await reloader.checkAndReload(), false)
    fs.writeFileSync(mirrorFile, JSON.stringify({ search: { policy: 'deepseek-first' }, mcp: { enabled: false } }), 'utf8')
    assert.equal(await reloader.checkAndReload(), true)
    assert.equal(reloader.getConfig().mcp.enabled, false)
    assert.equal(reloader.getConfig().search.policy, 'deepseek-first')
    fs.unlinkSync(mirrorFile)
    assert.equal(await reloader.checkAndReload(), true)
    assert.equal(reloader.getConfig().mcp.enabled, true, 'Removing runtime-config.json must revert to env defaults')
    assert.equal(reloadEvents.length, 2)

    // 6. client.js uses verified DSH --dsw-alias-state-* tokens, renders unlimited quota & provider mismatch warning cleanly
    const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(clientSrc, /--dsw-alias-state-success-primary/)
    assert.match(clientSrc, /--dsw-alias-state-warn-/)
    assert.match(clientSrc, /--dsw-alias-state-error-primary/)
    assert.match(clientSrc, /\/api\/web-smart\/cooldown\/clear/)
    assert.match(clientSrc, /quotaUnlimited/)
    assert.match(clientSrc, /providerMismatchWarn/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v0.3.0 post-E2E hardening: RuntimeConfigReloader corrupt-JSON resilience & live BundleConfigPage hooks execution (unlimited quota, non-snapping inputs, non-clobbering save, cooldown clear, unmount abort)', async () => {
  const tmpDir = makeTempDir('ws-post-e2e-')
  try {
    // 1. RuntimeConfigReloader survives transiently corrupt/partial runtime-config.json without resetting live config
    const mirrorPath = path.join(tmpDir, 'runtime-config.json')
    fs.writeFileSync(
      mirrorPath,
      JSON.stringify({ search: { policy: 'deepseek-first' }, mcp: { enabled: false } }),
      'utf8'
    )
    const reloader = new RuntimeConfigReloader({
      env: { DSH_WEB_SMART_CACHE_DIR: tmpDir },
      minCheckIntervalMs: 0,
    })
    assert.equal(reloader.getConfig().mcp.enabled, false)
    assert.equal(reloader.getConfig().search.policy, 'deepseek-first')

    // Write truncated/corrupt JSON (simulating partial write)
    fs.writeFileSync(mirrorPath, '{"search":{"policy":"broken', 'utf8')
    assert.equal(await reloader.checkAndReload(), false, 'Corrupt JSON must not trigger reload or reset to defaults')
    assert.equal(reloader.getConfig().mcp.enabled, false, 'Last-known-good mcp.enabled=false must be preserved')
    assert.equal(reloader.getConfig().search.policy, 'deepseek-first', 'Last-known-good search.policy must be preserved')

    // Now write valid updated JSON -> must recover cleanly on next check
    fs.writeFileSync(
      mirrorPath,
      JSON.stringify({ search: { policy: 'parallel-merge' }, mcp: { enabled: true } }),
      'utf8'
    )
    assert.equal(await reloader.checkAndReload(), true, 'Must recover once valid JSON is written')
    assert.equal(reloader.getConfig().mcp.enabled, true)
    assert.equal(reloader.getConfig().search.policy, 'parallel-merge')

    // 2. Execute real client.js BundleConfigPage with a lightweight interactive React hooks runner
    const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    let registeredConfigPage = null
    let registeredLocales = null
    const states = []
    const effects = []
    let hookCursor = 0
    let unmounted = false
    let postUnmountSetStateCalls = 0

    const miniReact = {
      createElement(type, props, ...children) {
        return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
      },
      useState(init) {
        const idx = hookCursor++
        if (states.length <= idx) states.push(typeof init === 'function' ? init() : init)
        const setter = (val) => {
          if (unmounted) {
            postUnmountSetStateCalls += 1
            return
          }
          states[idx] = typeof val === 'function' ? val(states[idx]) : val
        }
        return [states[idx], setter]
      },
      useCallback(fn) {
        return fn
      },
      useEffect(fn, deps) {
        const idx = hookCursor++
        const prev = effects[idx]
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
        if (changed) {
          effects[idx] = { fn, deps, cleanup: prev?.cleanup, pending: true }
        }
      },
    }

    let loadedDef = null
    const prevWindow = globalThis.window
    const prevFetch = globalThis.fetch
    const fetchCalls = []
    let hangNextStatus = false
    let capturedAbortSignal = null

    const initialStatus = {
      ok: true,
      writable: true,
      config: {
        search: {
          policy: 'free-first',
          cacheTtlMs: 900_000, // 15m custom search TTL (must NOT be clobbered on unrelated save!)
          googleGrounding: { enabled: true, model: 'gemini-2.5-flash-lite', dailyQuotaLimit: 0, timeoutMs: 30_000 },
        },
        fetch: {
          cacheTtlMs: 1_800_000,
          maxBodyChars: 28_000,
          timeoutMs: 25_000,
          enableReadability: true,
          enablePdfExtract: true,
          enableGithubRewrite: true,
          enableArxivAdapter: true,
          enableSpaFallback: true,
          enableJinaFallback: false,
        },
        extract: { enabled: true, cacheTtlMs: 1_800_000, maxOutputChars: 8_000, timeoutMs: 20_000, useLlmWhenAvailable: true },
        cache: { enabled: true, persistDir: '/tmp/test-cache' },
        mcp: { enabled: true },
      },
      quota: {
        configured: true,
        keySource: 'environment:GEMINI_API_KEY',
        usedToday: 5,
        dailyLimit: 0,
        unlimited: true,
        remainingToday: null,
        extractUsedToday: 12,
        inCooldown: true,
        cooldownUntil: Date.now() + 25_000,
        extractInCooldown: true,
        extractCooldownUntil: Date.now() + 18_000,
      },
      providers: {
        search: [{ id: 'smart-search', title: 'Smart Search' }, { id: 'deepseek-search-api', title: 'DeepSeek' }],
        fetch: [{ id: 'smart-fetch', title: 'Smart Fetch' }],
      },
      activeSelection: { search: 'deepseek-search-api', fetch: 'smart-fetch' },
      telemetry: { totals: { searches: 5, fetches: 3, extracts: 2, cacheHits: 4, coalescedHits: 1 }, recentEvents: [] },
      cache: { memoryEntries: 4, coalescedHits: 1, persistDir: '/tmp/test-cache' },
    }

    try {
      globalThis.window = {
        __ModuleLoader__: {
          load(def) { loadedDef = def },
        },
      }
      globalThis.fetch = async (url, init = {}) => {
        fetchCalls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined })
        if (hangNextStatus && url === '/api/web-smart') {
          capturedAbortSignal = init.signal
          return await new Promise((_, reject) => {
            init.signal?.addEventListener('abort', () => {
              const err = new Error('Aborted')
              err.name = 'AbortError'
              reject(err)
            }, { once: true })
          })
        }
        if (url === '/api/web-smart/cooldown/clear') {
          return new Response(JSON.stringify({
            ...initialStatus,
            quota: { ...initialStatus.quota, inCooldown: false, cooldownUntil: 0, extractInCooldown: false, extractCooldownUntil: 0 },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url === '/api/web-smart/config') {
          const posted = JSON.parse(init.body)
          return new Response(JSON.stringify({
            ...initialStatus,
            config: posted.config,
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify(initialStatus), { status: 200, headers: { 'content-type': 'application/json' } })
      }

      new Function(clientSrc)()
      assert.ok(loadedDef)
      const pluginObj = loadedDef.factory((id) => (id === 'react' ? miniReact : null))
      pluginObj.apply({
        effect(fn) { fn() },
        locale: { register(_ns, map) { registeredLocales = map } },
        slots: {
          inject(_name, fn) { fn() },
          register(meta, Comp) {
            if (meta.name === 'plugins.bundle.config') registeredConfigPage = Comp
          },
        },
      })
      assert.equal(typeof registeredConfigPage, 'function')

      const t = (k) => registeredLocales.en[k] ?? k
      const renderTree = () => {
        hookCursor = 0
        const tree = registeredConfigPage({ t })
        for (const eff of effects) {
          if (eff && eff.pending) {
            eff.pending = false
            try { eff.cleanup?.() } catch {}
            eff.cleanup = eff.fn()
          }
        }
        return tree
      }

      const flattenText = (node) => {
        if (node === null || node === undefined || typeof node === 'boolean') return ''
        if (typeof node === 'string' || typeof node === 'number') return String(node)
        if (Array.isArray(node)) return node.map(flattenText).join(' ')
        return (node.children || []).map(flattenText).join(' ')
      }
      const findNodes = (node, pred, out = []) => {
        if (!node || typeof node !== 'object') return out
        if (Array.isArray(node)) {
          for (const item of node) findNodes(item, pred, out)
          return out
        }
        if (pred(node)) out.push(node)
        for (const ch of node.children || []) findNodes(ch, pred, out)
        return out
      }

      // Initial mount -> loads status
      renderTree()
      await new Promise((r) => setTimeout(r, 15))
      let tree = renderTree()
      const allText = flattenText(tree)

      // Unlimited quota renders cleanly (NOT "5 / 0 (0 remaining)")
      assert.match(allText, /Search today: 5 \(Unlimited\).*Extract: 12.*Resets midnight PT/)
      assert.doesNotMatch(allText, /5 \/ 0/)
      // Provider mismatch banner appears when activeSelection.search !== 'smart-search'
      assert.match(allText, /currently routing web traffic to search="deepseek-search-api"/)
      // Both search & extract cooldown badges + Clear cooldown button appear
      assert.match(allText, /Search cooldown until/)
      assert.match(allText, /Extract cooldown until/)

      // Click Clear Cooldown button -> calls /api/web-smart/cooldown/clear
      const clearCdBtn = findNodes(tree, (n) => n.type === 'button' && flattenText(n).includes('Clear cooldown'))[0]
      assert.ok(clearCdBtn, 'Clear cooldown button must render when in cooldown')
      clearCdBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      tree = renderTree()
      assert.ok(fetchCalls.some((c) => c.url === '/api/web-smart/cooldown/clear' && c.method === 'POST'))
      assert.doesNotMatch(flattenText(tree), /Search cooldown until/)

      // Numeric input editing: clearing dailyQuotaLimit to "" must NOT snap back mid-edit!
      const quotaInput = findNodes(tree, (n) => n.type === 'input' && n.props.inputMode === 'numeric')[0]
      assert.equal(quotaInput.props.value, '0')
      quotaInput.props.onChange({ target: { value: '' } })
      tree = renderTree()
      const quotaInputAfterClear = findNodes(tree, (n) => n.type === 'input' && n.props.inputMode === 'numeric')[0]
      assert.equal(quotaInputAfterClear.props.value, '', 'Clearing numeric input must stay empty while typing')
      quotaInputAfterClear.props.onChange({ target: { value: '0' } })
      tree = renderTree()

      // Save settings WITHOUT modifying Cache TTL or non-fetch timeouts -> must preserve search.cacheTtlMs=900000, search.googleGrounding.timeoutMs=30000, extract.timeoutMs=20000
      const saveBtn = findNodes(tree, (n) => n.type === 'button' && flattenText(n).includes('Save settings'))[0]
      assert.ok(saveBtn)
      saveBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      const saveCall = fetchCalls.find((c) => c.url === '/api/web-smart/config' && c.method === 'POST')
      assert.ok(saveCall)
      assert.equal(saveCall.body.config.search.googleGrounding.dailyQuotaLimit, 0, 'Unlimited quota 0 must persist as 0')
      assert.equal(saveCall.body.config.search.cacheTtlMs, 900_000, 'Unmodified search.cacheTtlMs must NOT be clobbered')
      assert.equal(saveCall.body.config.search.googleGrounding.timeoutMs, 30_000, 'search.googleGrounding.timeoutMs must NOT be clobbered by fetchTimeoutMs')
      assert.equal(saveCall.body.config.extract.timeoutMs, 20_000, 'extract.timeoutMs must NOT be clobbered by fetchTimeoutMs')

      // Unmount while refresh request is in-flight -> aborts controller and never calls setState after unmount
      tree = renderTree()
      hangNextStatus = true
      const refreshBtn = findNodes(tree, (n) => n.type === 'button' && flattenText(n) === 'Refresh')[0]
      assert.ok(refreshBtn)
      refreshBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(capturedAbortSignal && !capturedAbortSignal.aborted)
      unmounted = true
      for (const eff of effects) {
        try { eff?.cleanup?.() } catch {}
      }
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(capturedAbortSignal.aborted, true, 'Unmount must abort in-flight API requests')
      assert.equal(postUnmountSetStateCalls, 0, 'Must never call setState after unmount')
    } finally {
      globalThis.window = prevWindow
      globalThis.fetch = prevFetch
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
