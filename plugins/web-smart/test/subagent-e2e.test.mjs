import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { apply, createWebSmartRuntime } from '../index.js'
import { isPrivateHostname, isSafeRedirect } from '../core/adapters.js'
import { SmartWebCache } from '../core/cache.js'
import { SmartFetchProvider, SMART_FETCH_PROVIDER_ID } from '../core/fetch-provider.js'
import { SmartSearchProvider, SMART_SEARCH_PROVIDER_ID } from '../core/search-provider.js'
import { API_ROUTES } from '../core/http-controller.js'
import { SmartWebError } from '../core/errors.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
const MCP_BIN = path.join(ROOT_DIR, 'bin', 'mcp-server.js')

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/**
 * Strict mirror of `@deepseek-ai/dsh-tool-web` `web_search` output schema (`additionalProperties: false`).
 */
function assertStrictDshSearchResult(value) {
  assert.equal(typeof value, 'object')
  assert.notEqual(value, null)
  assert.equal(Array.isArray(value), false)

  const allowedRoot = new Set(['content', 'sources', 'truncated'])
  for (const key of Object.keys(value)) {
    assert.ok(allowedRoot.has(key), `Unexpected extra key in search result: ${key}`)
  }

  if (Object.prototype.hasOwnProperty.call(value, 'content')) {
    assert.equal(typeof value.content, 'string')
    assert.ok(value.content.length > 0, 'content must be omitted when empty')
  }

  assert.equal(typeof value.truncated, 'boolean')
  assert.ok(Array.isArray(value.sources), 'sources must be an array')

  const allowedSource = new Set(['url', 'title', 'snippet', 'summary', 'publishedAt'])
  for (const src of value.sources) {
    assert.equal(typeof src, 'object')
    assert.notEqual(src, null)
    for (const key of Object.keys(src)) {
      assert.ok(allowedSource.has(key), `Unexpected extra key in source: ${key}`)
    }
    assert.equal(typeof src.url, 'string')
    assert.ok(src.url.length > 0, 'source.url must be non-empty')
    for (const opt of ['title', 'snippet', 'summary', 'publishedAt']) {
      if (Object.prototype.hasOwnProperty.call(src, opt)) {
        assert.equal(typeof src[opt], 'string', `source.${opt} must be string when present`)
        assert.ok(src[opt].length > 0, `source.${opt} must be omitted when empty`)
      }
    }
  }
}

/**
 * Strict mirror of `@deepseek-ai/dsh-tool-web` `web_fetch` output schema (`additionalProperties: false`).
 */
function assertStrictDshFetchResult(value) {
  assert.equal(typeof value, 'object')
  assert.notEqual(value, null)
  assert.equal(Array.isArray(value), false)

  const keys = Object.keys(value).sort()
  assert.deepEqual(keys, ['body', 'statusCode', 'truncated', 'url'], `Fetch result keys mismatch: ${keys.join(',')}`)
  assert.equal(typeof value.url, 'string')
  assert.ok(Number.isInteger(value.statusCode), `statusCode must be integer, got ${value.statusCode}`)
  assert.equal(typeof value.truncated, 'boolean')

  assert.equal(typeof value.body, 'object')
  assert.notEqual(value.body, null)
  const bodyKeys = Object.keys(value.body).sort()
  assert.deepEqual(bodyKeys, ['content', 'kind'], `Fetch body keys mismatch: ${bodyKeys.join(',')}`)
  assert.ok(value.body.kind === 'html' || value.body.kind === 'text', `Invalid body.kind: ${value.body.kind}`)
  assert.equal(typeof value.body.content, 'string')
}

/**
 * Create a strict DSH `WebRuntime`-compatible mock that enforces duplicate-provider
 * rejection (`WEB_DUPLICATE_PROVIDER`) and exposes `selectSearchProvider` / `selectFetchProvider`.
 */
function createStrictDshCtx({ configuredSearch = SMART_SEARCH_PROVIDER_ID, configuredFetch = SMART_FETCH_PROVIDER_ID } = {}) {
  const searchProviders = new Map()
  const fetchProviders = new Map()
  const tools = new Map()
  const routes = new Map()
  const promptSections = []
  const effects = []

  const web = {
    searchProviders,
    fetchProviders,
    config: {
      searchProvider: { get: () => configuredSearch },
      fetchProvider: { get: () => configuredFetch },
    },
    registerSearchProvider(provider) {
      if (searchProviders.has(provider.id)) {
        throw new SmartWebError(`a web provider with id "${provider.id}" is already registered`, 'WEB_DUPLICATE_PROVIDER')
      }
      searchProviders.set(provider.id, provider)
      return () => { searchProviders.delete(provider.id) }
    },
    registerFetchProvider(provider) {
      if (fetchProviders.has(provider.id)) {
        throw new SmartWebError(`a web provider with id "${provider.id}" is already registered`, 'WEB_DUPLICATE_PROVIDER')
      }
      fetchProviders.set(provider.id, provider)
      return () => { fetchProviders.delete(provider.id) }
    },
    listProviders() {
      return {
        search: [...searchProviders.values()].map(p => ({ id: p.id, title: p.title, description: p.description })),
        fetch: [...fetchProviders.values()].map(p => ({ id: p.id, title: p.title, description: p.description })),
      }
    },
    selectSearchProvider() {
      const p = searchProviders.get(configuredSearch)
      if (!p) throw new SmartWebError('missing', 'WEB_PROVIDER_CONFIGURED_MISSING')
      return p
    },
    selectFetchProvider() {
      const p = fetchProviders.get(configuredFetch)
      if (!p) throw new SmartWebError('missing', 'WEB_PROVIDER_CONFIGURED_MISSING')
      return p
    },
  }

  const toolsService = {
    include(source) {
      const defs = source.getAll()
      for (const def of defs) {
        if (tools.has(def.name)) throw new Error(`Duplicate tool: ${def.name}`)
        tools.set(def.name, def)
      }
      return () => { for (const def of defs) tools.delete(def.name) }
    },
  }

  const systemPrompt = {
    section(def) {
      promptSections.push(def)
      return () => {
        const i = promptSections.indexOf(def)
        if (i >= 0) promptSections.splice(i, 1)
      }
    },
  }

  const connection = {
    fetch: {
      register(route) {
        if (routes.has(route.path)) throw new Error(`Duplicate route: ${route.path}`)
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    },
  }

  const services = { web, tools: toolsService, systemPrompt, connection }

  const ctx = {
    web,
    tools: toolsService,
    systemPrompt,
    connection,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    get(key) {
      return services[key]
    },
    effect(factory) {
      const cleanup = factory()
      if (typeof cleanup === 'function') effects.push(cleanup)
      return () => { cleanup?.() }
    },
  }

  return { ctx, web, tools, routes, promptSections, effects }
}

function createMcpClient(child) {
  const pending = new Map()
  let nextId = 1
  let stderrText = ''

  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8')
  })

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const msg = JSON.parse(trimmed)
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id)
      pending.delete(msg.id)
      resolve(msg)
    }
  })

  function request(method, params) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP request "${method}" (id=${id}) timed out. stderr=${stderrText}`))
      }, 15_000)
      timer.unref?.()
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer)
          resolve(msg)
        },
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  function notify(method, params) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  async function close() {
    rl.close()
    child.stdin.end()
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP child did not exit. stderr=${stderrText}`)), 5000)
      timer.unref?.()
      child.once('exit', (exitCode) => {
        clearTimeout(timer)
        resolve(exitCode)
      })
    })
    return { code, stderrText }
  }

  return { request, notify, close, getStderr: () => stderrText }
}

test('strict DSH dsh-tool-web contract: provider metadata, search & fetch output schemas, and extra-key stripping', async () => {
  const tmpDir = makeTempDir('dsh-web-smart-schema-')
  try {
    const cache = new SmartWebCache({ enabled: true, persistDir: tmpDir })

    // Fallback search provider that deliberately injects extra non-schema keys & blank strings
    const dirtyFallbackSearch = {
      id: 'deepseek-search-api',
      available: () => true,
      ready: async () => true,
      async search() {
        return {
          content: '  Clean answer text  ',
          extraRootKey: 'MUST_BE_STRIPPED',
          truncated: 0,
          sources: [
            {
              url: 'https://example.org/doc',
              title: 'Example Doc',
              snippet: '   ',
              summary: 'Concise summary',
              publishedAt: '',
              score: 0.99,
              extraNested: true,
            },
            {
              url: '   ',
              title: 'Invalid empty URL should be dropped',
            },
          ],
        }
      },
    }

    const searchProviders = new Map([['deepseek-search-api', dirtyFallbackSearch]])
    const searchProvider = new SmartSearchProvider({
      config: { search: { policy: 'deepseek-first', fallbackProviders: ['deepseek-search-api'] } },
      cache,
      webService: { searchProviders },
    })

    // Provider picker metadata must follow DSH LocalizedText (string or { en, ... } map)
    assert.equal(typeof searchProvider.id, 'string')
    assert.equal(typeof searchProvider.title, 'string')
    assert.equal(typeof searchProvider.description, 'object')
    assert.equal(typeof searchProvider.description.en, 'string')
    assert.equal(typeof searchProvider.description.ru, 'string')

    const searchRes = await searchProvider.search({ query: 'schema audit test', maxResults: 5 })
    assertStrictDshSearchResult(searchRes)
    assert.equal(searchRes.sources.length, 1)
    assert.equal('snippet' in searchRes.sources[0], false)
    assert.equal('publishedAt' in searchRes.sources[0], false)
    assert.equal('score' in searchRes.sources[0], false)

    // Repeat search via cache must ALSO pass strict schema validation
    const cachedSearchRes = await searchProvider.search({ query: 'schema audit test', maxResults: 5 })
    assertStrictDshSearchResult(cachedSearchRes)

    // SmartFetchProvider metadata & strict output schema
    const fetchProvider = new SmartFetchProvider({
      config: { fetch: { enableJinaFallback: true } },
      cache,
      fetchImpl: async (url) => {
        if (String(url).startsWith('https://r.jina.ai/')) {
          throw new Error('Jina fallback must NEVER be called for private/local URLs')
        }
        return new Response('<html><body><main><h1>Docs</h1><p>Strict schema body.</p></main></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      },
    })

    assert.equal(typeof fetchProvider.id, 'string')
    assert.equal(typeof fetchProvider.title, 'string')
    assert.equal(typeof fetchProvider.description, 'object')
    assert.equal(typeof fetchProvider.description.en, 'string')
    assert.equal(typeof fetchProvider.description.ru, 'string')

    const fetchRes = await fetchProvider.fetch({ url: 'https://example.org/docs' })
    assertStrictDshFetchResult(fetchRes)
    assert.equal(fetchRes.statusCode, 200)
    assert.equal(fetchRes.body.kind, 'text')
    assert.match(fetchRes.body.content, /Strict schema body/)

    // Inject corrupted extra keys into cache entry and confirm fetch() sanitizes strictly
    const key = SmartWebCache.normalizeUrlKey('https://example.org/corrupt')
    cache.set('fetch', key, {
      result: {
        url: 'https://example.org/corrupt',
        statusCode: 200.7,
        body: { kind: 'text', content: 'Cached body', extraBodyProp: 123 },
        truncated: 1,
        extraResultProp: 'bad',
      },
      provider: 'smart-fetch',
    }, 60_000)

    const sanitizedCachedFetch = await fetchProvider.fetch({ url: 'https://example.org/corrupt' })
    assertStrictDshFetchResult(sanitizedCachedFetch)
    assert.equal(sanitizedCachedFetch.statusCode, 200)
    assert.equal(sanitizedCachedFetch.truncated, true)

    // Private/local SPA shell with enableJinaFallback=true must NOT call r.jina.ai
    const privateSpaProvider = new SmartFetchProvider({
      config: {
        fetch: { enableJinaFallback: true, enableSpaFallback: true, allowLocalhost: true },
      },
      fetchImpl: async (url) => {
        if (String(url).includes('r.jina.ai')) {
          throw new Error('SSRF leak: forwarded private URL to r.jina.ai')
        }
        return new Response('<html><body><div id="root"></div><script src="/app.js"></script></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
      },
    })
    const localSpaRes = await privateSpaProvider.fetch({ url: 'http://127.0.0.1:9999/internal-spa' })
    assertStrictDshFetchResult(localSpaRes)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('SSRF hardening blocks CGNAT, multicast, non-canonical IPv4, IPv4-compatible/translated/NAT64 IPv6, and local domains', () => {
  const mustBlock = [
    '100.64.0.1',
    '100.100.100.200', // Alibaba Cloud metadata
    '100.127.255.254',
    '169.254.169.254', // AWS/GCP/Azure metadata
    '192.0.0.1',
    '198.18.0.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '2130706433', // decimal 127.0.0.1
    '0x7f000001', // hex 127.0.0.1
    '0177.0.0.1', // octal 127.0.0.1
    '127.1',
    '[::7f00:1]', // IPv4-compatible IPv6 ::127.0.0.1
    '[::127.0.0.1]',
    '[0:0:0:0:0:ffff:7f00:1]',
    '[::ffff:0:127.0.0.1]', // IPv4-translated IPv6
    '[64:ff9b::127.0.0.1]', // NAT64
    '[64:ff9b::7f00:1]',
    '[64:ff9b::a9fe:a9fe]', // NAT64 -> 169.254.169.254
    '[ff02::1]', // IPv6 multicast
    '[fec0::1]', // site-local
    '[100::1]', // discard prefix
    'localhost.localdomain',
    'printer.home.arpa',
    'localhost..',
    '127.0.0.1..',
  ]
  for (const host of mustBlock) {
    assert.equal(isPrivateHostname(host), true, `Expected ${host} to be classified as private/blocked`)
  }

  const mustAllow = [
    '1.1.1.1',
    '8.8.8.8',
    '100.63.255.255',
    '100.128.0.1',
    '2606:4700:4700::1111',
    '[::ffff:8.8.8.8]',
    '[64:ff9b::8.8.8.8]',
    'example.com',
    'docs.github.com',
  ]
  for (const host of mustAllow) {
    assert.equal(isPrivateHostname(host), false, `Expected ${host} to be classified as public`)
  }

  // Redirect SSRF checks
  assert.equal(isSafeRedirect('https://public.example/a', 'http://[::7f00:1]/secret').allowed, false)
  assert.equal(isSafeRedirect('https://public.example/a', 'http://100.100.100.200/latest/meta-data').allowed, false)
  assert.equal(isSafeRedirect('https://public.example/a', 'http://[64:ff9b::169.254.169.254]/').allowed, false)
  assert.equal(isSafeRedirect('https://public.example/a', 'https://other.example/b').allowed, true)
})

test('1 orchestrator + 5 parallel subagents: coalescing, leader abort isolation, zero unhandled rejections, telemetry, and Cordis reload', async () => {
  const tmpDir = makeTempDir('dsh-web-smart-stress-')
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  try {
    const { ctx, web, tools, routes, effects } = createStrictDshCtx()
    let geminiCalls = 0
    let soloSearchSignalAborted = false
    let pageCalls = 0
    let soloFetchSignalAborted = false

    const geminiFetchImpl = async (_url, init) => {
      geminiCalls += 1
      const body = JSON.parse(init?.body || '{}')
      const text = body?.contents?.[0]?.parts?.[0]?.text || ''
      const isSoloAbort = text.includes('solo-abort-term')

      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, isSoloAbort ? 250 : 60)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          if (isSoloAbort) soloSearchSignalAborted = true
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        }, { once: true })
      })

      return Response.json({
        candidates: [{
          content: { parts: [{ text: `Grounded answer for ${text.slice(-32)}` }] },
          groundingMetadata: {
            groundingChunks: [
              { web: { uri: 'https://docs.example.com/spec', title: 'Spec Docs' } },
            ],
            groundingSupports: [
              { segment: { text: 'Authoritative snippet.' }, groundingChunkIndices: [0] },
            ],
          },
        }],
      })
    }

    const fetchImpl = async (url, init) => {
      pageCalls += 1
      const u = String(url)
      const isSoloAbort = u.includes('solo-abort-page')

      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, isSoloAbort ? 250 : 60)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          if (isSoloAbort) soloFetchSignalAborted = true
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        }, { once: true })
      })

      return new Response(
        `<html><body><main><h1>Page ${u}</h1><p>Clean content paragraph for stress testing.</p></main></body></html>`,
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
      )
    }

    const runtime = await createWebSmartRuntime(
      ctx,
      {
        cache: { enabled: true, persistDir: tmpDir },
        search: { policy: 'free-first', googleGrounding: { enabled: true, resolveRedirectUrls: false } },
      },
      {
        geminiFetchImpl,
        fetchImpl,
        env: { GEMINI_API_KEY: 'stress-test-key' },
        quotaStatePath: path.join(tmpDir, 'quota.json'),
      }
    )

    // --- Part A: 1 orchestrator + 5 parallel subagents searching ---
    const leaderAbort = new AbortController()
    const soloAbort = new AbortController()
    setTimeout(() => leaderAbort.abort(new Error('subagent-1-cancelled')), 15)
    setTimeout(() => soloAbort.abort(new Error('subagent-5-cancelled')), 15)

    const [s1, s2, s3, s4, s5] = await Promise.allSettled([
      // Subagents 1, 2, 3 share identical normalized query; leader (#1) aborts mid-flight!
      runtime.searchProvider.search({ query: 'DeepSeek Harness Architecture' }, leaderAbort.signal),
      runtime.searchProvider.search({ query: '  deepseek   harness architecture ' }),
      runtime.searchProvider.search({ query: 'DEEPSEEK HARNESS ARCHITECTURE' }),
      // Subagent 4 queries a distinct term
      runtime.searchProvider.search({ query: 'Cordis v4 fiber lifecycle' }),
      // Subagent 5 queries a distinct term and aborts solo
      runtime.searchProvider.search({ query: 'solo-abort-term' }, soloAbort.signal),
    ])

    assert.equal(s1.status, 'rejected', 'Aborted leader subagent must reject')
    assert.equal(s1.reason.code, 'WEB_ABORTED')
    assert.equal(s2.status, 'fulfilled', 'Coalesced follower #2 must survive leader abort')
    assert.equal(s3.status, 'fulfilled', 'Coalesced follower #3 must survive leader abort')
    assert.equal(s4.status, 'fulfilled', 'Independent subagent #4 must succeed')
    assert.equal(s5.status, 'rejected', 'Aborted solo subagent #5 must reject')
    assert.equal(s5.reason.code, 'WEB_ABORTED')
    assert.equal(soloSearchSignalAborted, true, 'Upstream request must abort when ALL waiters abort')

    assertStrictDshSearchResult(s2.value)
    assertStrictDshSearchResult(s3.value)
    assertStrictDshSearchResult(s4.value)
    // 3 upstream calls total: 1 coalesced for (s1+s2+s3), 1 for s4, 1 aborted for s5
    assert.equal(geminiCalls, 3)

    // Orchestrator follow-up query for the same term must hit cache (even though original leader aborted!)
    const orchSearch = await runtime.searchProvider.search({ query: 'deepseek harness architecture' })
    assertStrictDshSearchResult(orchSearch)
    assert.equal(geminiCalls, 3, 'Orchestrator follow-up should hit cache populated by surviving coalesced search')

    // --- Part B: 1 orchestrator + 5 parallel subagents fetching ---
    const fetchLeaderAbort = new AbortController()
    const fetchSoloAbort = new AbortController()
    setTimeout(() => fetchLeaderAbort.abort(new Error('fetch-1-cancelled')), 15)
    setTimeout(() => fetchSoloAbort.abort(new Error('fetch-5-cancelled')), 15)

    const [f1, f2, f3, f4, f5] = await Promise.allSettled([
      runtime.fetchProvider.fetch({ url: 'https://docs.example.com/shared?utm_source=s1' }, fetchLeaderAbort.signal),
      runtime.fetchProvider.fetch({ url: 'https://docs.example.com/shared#intro' }),
      runtime.fetchProvider.fetch({ url: 'https://docs.example.com/shared' }),
      runtime.fetchProvider.fetch({ url: 'https://docs.example.com/other' }),
      runtime.fetchProvider.fetch({ url: 'https://docs.example.com/solo-abort-page' }, fetchSoloAbort.signal),
    ])

    assert.equal(f1.status, 'rejected')
    assert.equal(f1.reason.code, 'WEB_ABORTED')
    assert.equal(f2.status, 'fulfilled', 'Coalesced fetch follower #2 must survive leader abort')
    assert.equal(f3.status, 'fulfilled', 'Coalesced fetch follower #3 must survive leader abort')
    assert.equal(f4.status, 'fulfilled')
    assert.equal(f5.status, 'rejected')
    assert.equal(f5.reason.code, 'WEB_ABORTED')
    assert.equal(soloFetchSignalAborted, true, 'Upstream fetch must abort when solo caller aborts')

    assertStrictDshFetchResult(f2.value)
    assertStrictDshFetchResult(f3.value)
    assertStrictDshFetchResult(f4.value)
    assert.equal(pageCalls, 3)

    // Orchestrator follow-up fetch hits cache
    const orchFetch = await runtime.fetchProvider.fetch({ url: 'https://docs.example.com/shared' })
    assertStrictDshFetchResult(orchFetch)
    assert.equal(pageCalls, 3)

    // --- Part C: Telemetry accuracy & activeSelection via real WebRuntime methods ---
    const statusRes = await routes.get(API_ROUTES.STATUS).fetch(new Request('http://dsh.internal/api/web-smart'))
    assert.equal(statusRes.status, 200)
    const statusJson = await statusRes.json()
    assert.deepEqual(statusJson.activeSelection, {
      search: SMART_SEARCH_PROVIDER_ID,
      fetch: SMART_FETCH_PROVIDER_ID,
    })
    assert.equal(statusJson.telemetry.totals.searches, 6) // 5 subagents + 1 orchestrator cache hit
    assert.equal(statusJson.telemetry.totals.fetches, 6) // 5 subagents + 1 orchestrator cache hit
    assert.equal(statusJson.telemetry.totals.cacheHits, 2)
    assert.equal(statusJson.telemetry.totals.coalescedHits, 4) // 2 search followers + 2 fetch followers
    assert.equal(statusJson.telemetry.totals.errors, 4) // 2 aborted searches + 2 aborted fetches

    // --- Part D: Double-dispose + Synchronous Cordis Reload Safety (no WEB_DUPLICATE_PROVIDER) ---
    await runtime.dispose()
    await runtime.dispose() // idempotent second dispose

    assert.equal(web.searchProviders.size, 0)
    assert.equal(web.fetchProviders.size, 0)
    assert.equal(tools.size, 0)
    assert.equal(routes.size, 0)

    // Simulate synchronous Cordis apply() -> dispose() -> immediate re-apply() without awaiting!
    const rt1 = apply(ctx, { cache: { persistDir: tmpDir } })
    assert.equal(web.searchProviders.has(SMART_SEARCH_PROVIDER_ID), true)
    assert.equal(web.fetchProviders.has(SMART_FETCH_PROVIDER_ID), true)
    assert.equal(effects.length, 1)

    // Trigger effect cleanup synchronously (without awaiting the returned Promise)
    const cleanupPromise = effects.pop()()
    // Immediately re-apply on the exact same tick — must NOT throw WEB_DUPLICATE_PROVIDER!
    const rt2 = apply(ctx, { cache: { persistDir: tmpDir }, search: { policy: 'parallel-merge' } })
    assert.equal(web.searchProviders.has(SMART_SEARCH_PROVIDER_ID), true)
    assert.equal(web.fetchProviders.has(SMART_FETCH_PROVIDER_ID), true)
    assert.equal(rt2.getConfig().search.policy, 'parallel-merge')

    await cleanupPromise
    await rt1.dispose() // safe after already disposed
    await rt2.dispose()

    // Allow microtasks to flush before asserting zero unhandled rejections
    await new Promise(r => setTimeout(r, 30))
    assert.deepEqual(unhandled, [], `Unexpected unhandled rejections: ${unhandled.map(String).join('; ')}`)
  } finally {
    process.off('unhandledRejection', onUnhandled)
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('2 independent child bin/mcp-server.js stdio processes share cross-process disk cache over real JSON-RPC', async () => {
  const tmpDir = makeTempDir('dsh-web-smart-xproc-')
  let httpRequests = 0

  const server = http.createServer((req, res) => {
    httpRequests += 1
    const filler = Array.from({ length: 20 }, (_, i) =>
      `<p>Cross-process documentation paragraph ${i + 1} with architectural context.</p>`
    ).join('\n')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html>
<html>
<head><title>Cross-Process Shared Cache Guide</title></head>
<body>
  <nav><a href="/">Home</a><a href="/login">Sign In</a></nav>
  <main>
    <article>
      <h1>Shared Cache Guide</h1>
      <h2>Overview</h2>
      ${filler}
      <h2>Rate Limits</h2>
      <table>
        <thead><tr><th>Tier</th><th>RPM</th><th>Price</th></tr></thead>
        <tbody>
          <tr><td>Free</td><td>60 rpm</td><td>$0</td></tr>
          <tr><td>Scale</td><td>2400 rpm</td><td>$99/mo</td></tr>
        </tbody>
      </table>
    </article>
  </main>
  <footer>Cookie consent banner</footer>
</body>
</html>`)
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}/guide`

  // Seed a search cache entry on disk to verify cross-process smart_web_search disk reuse too
  const seedCache = new SmartWebCache({ enabled: true, persistDir: tmpDir })
  const searchKey = SmartWebCache.normalizeQueryKey('cross process cached query', 'free-first:auto:10')
  seedCache.set('search', searchKey, {
    content: 'Cached cross-process search summary.',
    sources: [{ url: 'https://example.org/xproc', title: 'Cross Process Source', snippet: 'Shared disk snippet.' }],
    truncated: false,
  }, 600_000)
  await seedCache.flush()
  fs.writeFileSync(
    path.join(tmpDir, 'runtime-config.json'),
    JSON.stringify({ fetch: { allowLocalhost: true } }),
    'utf8'
  )

  const spawnEnv = {
    ...process.env,
    DSH_WEB_SMART_CACHE_DIR: tmpDir,
    GEMINI_API_KEY: '',
    GOOGLE_AI_SEARCH_API_KEY: '',
  }

  const child1 = spawn(process.execPath, [MCP_BIN], { env: spawnEnv, stdio: ['pipe', 'pipe', 'pipe'] })
  const child2 = spawn(process.execPath, [MCP_BIN], { env: spawnEnv, stdio: ['pipe', 'pipe', 'pipe'] })
  const client1 = createMcpClient(child1)
  const client2 = createMcpClient(child2)

  try {
    // 1. Handshake both independent MCP child processes
    const [init1, init2] = await Promise.all([
      client1.request('initialize', { protocolVersion: '2024-11-05' }),
      client2.request('initialize', { protocolVersion: '2024-11-05' }),
    ])
    assert.equal(init1.result.serverInfo.name, 'dsh-web-smart')
    assert.equal(init2.result.serverInfo.name, 'dsh-web-smart')
    client1.notify('notifications/initialized', {})
    client2.notify('notifications/initialized', {})

    const list1 = await client1.request('tools/list', {})
    assert.deepEqual(
      list1.result.tools.map(t => t.name),
      ['smart_web_search', 'smart_web_fetch', 'smart_web_extract']
    )

    // 2. Process 1 fetches from real local HTTP server (cold cache -> 1 HTTP hit)
    const fetch1 = await client1.request('tools/call', {
      name: 'smart_web_fetch',
      arguments: { url: baseUrl },
    })
    assert.equal(fetch1.result.isError, undefined)
    const text1 = fetch1.result.content[0].text
    assert.match(text1, /Shared Cache Guide/)
    assert.match(text1, /2400 rpm/)
    assert.doesNotMatch(text1, /Cookie consent banner/)
    assert.doesNotMatch(text1, /cache=hit/)
    assert.equal(httpRequests, 1, 'Process 1 should perform exactly 1 HTTP request')

    // 3. Process 2 fetches canonical equivalent URL (different tracking params + hash) -> MUST hit disk cache!
    const fetch2 = await client2.request('tools/call', {
      name: 'smart_web_fetch',
      arguments: { url: `${baseUrl}?utm_source=agent2&fbclid=xyz#rates` },
    })
    assert.equal(fetch2.result.isError, undefined)
    const text2 = fetch2.result.content[0].text
    assert.match(text2, /cache=hit/, 'Process 2 must serve from shared cross-process disk cache')
    assert.match(text2, /2400 rpm/)
    assert.equal(httpRequests, 1, 'Process 2 must NOT hit upstream HTTP server when disk cache is warm')

    // 4. Process 2 runs smart_web_extract -> MUST reuse shared disk cache with zero new HTTP requests
    const extract2 = await client2.request('tools/call', {
      name: 'smart_web_extract',
      arguments: { url: baseUrl, focus: 'rate limits and price', mode: 'local', maxChars: 1500 },
    })
    assert.equal(extract2.result.isError, undefined)
    assert.match(extract2.result.content[0].text, /\$99\/mo/)
    assert.equal(httpRequests, 1, 'smart_web_extract in Process 2 must reuse warm disk cache')

    // 5. Process 2 runs smart_web_search -> MUST hit shared disk search cache even with no Gemini API key!
    const search2 = await client2.request('tools/call', {
      name: 'smart_web_search',
      arguments: { query: '  CROSS   process CACHED query ', maxResults: 5 },
    })
    assert.equal(search2.result.isError, undefined)
    assert.match(search2.result.content[0].text, /Cross Process Source/)
    assert.match(search2.result.content[0].text, /Cached cross-process search summary/)

    // 6. Clean EOF shutdown of both child processes
    const [exit1, exit2] = await Promise.all([client1.close(), client2.close()])
    assert.equal(exit1.code, 0, `Process 1 exited with ${exit1.code}: ${exit1.stderrText}`)
    assert.equal(exit2.code, 0, `Process 2 exited with ${exit2.code}: ${exit2.stderrText}`)
  } finally {
    child1.kill('SIGKILL')
    child2.kill('SIGKILL')
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
