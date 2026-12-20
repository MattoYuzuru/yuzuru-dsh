import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { createWebSmartRuntime, apply } from '../index.js'
import { API_ROUTES } from '../core/http-controller.js'
import { PROMPT_SECTION_NAME, PROMPT_SECTION_ORDER } from '../core/tools.js'
import { MCP_TOOLS, createMcpHandler, startStdioMcpServer } from '../core/mcp-server.js'
import { SMART_SEARCH_PROVIDER_ID } from '../core/search-provider.js'
import { SMART_FETCH_PROVIDER_ID } from '../core/fetch-provider.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function createMockCtx() {
  const searchProviders = new Map()
  const fetchProviders = new Map()
  const tools = new Map()
  const routes = new Map()
  const promptSections = []
  const effects = []

  const web = {
    searchProviders,
    fetchProviders,
    registerSearchProvider(provider) {
      searchProviders.set(provider.id, provider)
      return () => searchProviders.delete(provider.id)
    },
    registerFetchProvider(provider) {
      fetchProviders.set(provider.id, provider)
      return () => fetchProviders.delete(provider.id)
    },
    listProviders() {
      return {
        search: [...searchProviders.keys()],
        fetch: [...fetchProviders.keys()],
      }
    },
    getActiveSelection() {
      return { search: SMART_SEARCH_PROVIDER_ID, fetch: SMART_FETCH_PROVIDER_ID }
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
        const idx = promptSections.indexOf(def)
        if (idx >= 0) promptSections.splice(idx, 1)
      }
    },
  }

  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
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
      return () => {}
    },
  }

  return { ctx, web, tools, routes, promptSections, effects }
}

function createLongArticleHtml() {
  const filler = Array.from({ length: 40 }, (_, i) =>
    `<p>Background paragraph ${i + 1}: standard product architecture overview and historical release context.</p>`
  ).join('\n')
  return `<!doctype html>
<html>
<head><title>Acme Cloud Pricing & API Docs</title></head>
<body>
  <header><nav><a href="/">Home</a><a href="/blog">Blog</a><a href="/login">Login</a></nav></header>
  <main>
    <article>
      <h1>Acme Cloud Platform</h1>
      <section>
        <h2>Overview</h2>
        ${filler}
      </section>
      <section>
        <h2>Pricing Tiers</h2>
        <table>
          <thead><tr><th>Plan</th><th>Monthly Price</th><th>Rate Limit</th></tr></thead>
          <tbody>
            <tr><td>Starter</td><td>$19/mo</td><td>60 req/min</td></tr>
            <tr><td>Pro</td><td>$79/mo</td><td>600 req/min</td></tr>
            <tr><td>Enterprise</td><td>Custom</td><td>10000 req/min</td></tr>
          </tbody>
        </table>
      </section>
      <section>
        <h2>Authentication</h2>
        <p>Pass Bearer token via Authorization header. Keys rotate every 90 days.</p>
      </section>
    </article>
  </main>
  <footer>Copyright 2026 Acme Inc. Cookie policy. Privacy.</footer>
</body>
</html>`
}

function createMockFetchImpl() {
  let pageFetches = 0
  const html = createLongArticleHtml()

  const fetchImpl = async (url) => {
    const u = String(url)
    pageFetches += 1
    // Small delay so concurrent subagent requests coalesce deterministically.
    await new Promise(r => setTimeout(r, 25))
    return new Response(html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
      },
    })
  }

  return { fetchImpl, getPageFetches: () => pageFetches }
}

function createMockGeminiFetch() {
  let calls = 0
  const fetchImpl = async (url, init) => {
    calls += 1
    const u = String(url)
    await new Promise(r => setTimeout(r, 20))
    if (u.includes('generateContent')) {
      const body = JSON.parse(init?.body || '{}')
      const isSearch = Array.isArray(body.tools) && body.tools.some(t => t.google_search)
      if (isSearch) {
        return Response.json({
          candidates: [{
            content: {
              parts: [{ text: 'Acme Cloud offers Starter ($19/mo) and Pro ($79/mo) plans.' }],
            },
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: 'https://docs.acme.example/pricing', title: 'Acme Pricing' } },
                { web: { uri: 'https://docs.acme.example/api', title: 'Acme API' } },
              ],
              groundingSupports: [
                {
                  segment: { text: 'Starter is $19/mo and Pro is $79/mo.' },
                  groundingChunkIndices: [0],
                },
              ],
            },
          }],
        })
      }
      // Focused LLM extraction response
      return Response.json({
        candidates: [{
          content: {
            parts: [{ text: 'Pricing Tiers:\n- Starter: $19/mo (60 req/min)\n- Pro: $79/mo (600 req/min)\n- Enterprise: Custom (10000 req/min)' }],
          },
        }],
      })
    }
    return new Response('Not Found', { status: 404 })
  }
  return { fetchImpl, getCalls: () => calls }
}

test('createWebSmartRuntime integrates search, fetch, web_extract, parallel subagents, and HTTP API end-to-end', async () => {
  const tmpDir = makeTempDir('dsh-web-smart-int-')
  const { ctx, web, tools, routes, promptSections } = createMockCtx()
  const mockPage = createMockFetchImpl()
  const mockGemini = createMockGeminiFetch()

  const runtime = await createWebSmartRuntime(
    ctx,
    {
      cache: { enabled: true, persistDir: tmpDir },
      search: {
        policy: 'free-first',
        googleGrounding: { enabled: true, resolveRedirectUrls: false, dailyQuotaLimit: 50 },
      },
    },
    {
      fetchImpl: mockPage.fetchImpl,
      geminiFetchImpl: mockGemini.fetchImpl,
      env: { GEMINI_API_KEY: 'test-gemini-key' },
      quotaStatePath: path.join(tmpDir, 'quota.json'),
    },
  )

  try {
    // 1. Verify DSH registrations
    assert.ok(web.searchProviders.has(SMART_SEARCH_PROVIDER_ID))
    assert.ok(web.fetchProviders.has(SMART_FETCH_PROVIDER_ID))
    assert.ok(tools.has('web_extract'))
    assert.equal(promptSections.length, 1)
    assert.equal(promptSections[0].name, PROMPT_SECTION_NAME)
    assert.equal(promptSections[0].order, PROMPT_SECTION_ORDER)
    assert.equal(promptSections[0].interpolate, false)
    assert.ok(routes.has(API_ROUTES.STATUS))
    assert.ok(routes.has(API_ROUTES.CONFIG))
    assert.ok(routes.has(API_ROUTES.CACHE_CLEAR))
    assert.ok(routes.has(API_ROUTES.TEST))

    // 2. Parallel subagent search coalescing (3 concurrent calls -> 1 Gemini API call)
    const searchResults = await Promise.all([
      runtime.searchProvider.search({ query: 'Acme Cloud pricing' }),
      runtime.searchProvider.search({ query: '  acme   cloud PRICING ' }),
      runtime.searchProvider.search({ query: 'Acme Cloud pricing' }),
    ])
    assert.equal(mockGemini.getCalls(), 1, 'concurrent identical searches should coalesce into 1 upstream call')
    for (const sr of searchResults) {
      assert.equal(sr.sources.length, 2)
      assert.match(sr.content, /\$19\/mo/)
    }

    // 3. Parallel subagent fetch coalescing (3 concurrent calls -> 1 HTTP fetch)
    const fetchUrl = 'https://docs.acme.example/pricing?utm_source=test'
    const fetchResults = await Promise.all([
      runtime.fetchProvider.fetch({ url: fetchUrl }),
      runtime.fetchProvider.fetch({ url: 'https://docs.acme.example/pricing' }),
      runtime.fetchProvider.fetch({ url: 'https://docs.acme.example/pricing#top' }),
    ])
    assert.equal(mockPage.getPageFetches(), 1, 'canonical URL normalization + coalescing should do 1 HTTP fetch')
    assert.equal(fetchResults[0].statusCode, 200)
    assert.match(fetchResults[0].body.content, /Pricing Tiers/)
    assert.doesNotMatch(fetchResults[0].body.content, /Cookie policy/)

    // 4. Model-facing `web_extract` tool execution + output rendering
    const extractTool = tools.get('web_extract')
    assert.equal(extractTool.isConcurrencySafe(), true)
    assert.equal(extractTool.presentCall({ url: fetchUrl, focus: 'pricing' }).kind, 'fetch')

    // Validation error on empty focus
    await assert.rejects(() => extractTool.execute({ url: fetchUrl, focus: '   ' }), /non-empty `focus`/)

    const extractVal = await extractTool.execute({
      url: 'https://docs.acme.example/pricing',
      focus: 'pricing tiers and monthly prices',
      mode: 'local',
      maxChars: 1500,
    })
    assert.equal(mockPage.getPageFetches(), 1, 'web_extract should reuse warm fetch cache')
    assert.equal(extractVal.modeUsed, 'local')
    assert.match(extractVal.content, /\$79\/mo/)
    assert.ok(extractVal.savedChars > 0)
    assert.ok(extractVal.snapshotPath, 'long fetched page should persist markdown snapshot')
    assert.ok(fs.existsSync(extractVal.snapshotPath))

    const rendered = extractTool.output.render({ url: fetchUrl, focus: 'pricing' }, extractVal)
    assert.equal(rendered.length, 1)
    assert.match(rendered[0].text, /Untrusted external web content/i)
    assert.match(rendered[0].text, /snapshot=/)
    assert.match(rendered[0].text, /\$79\/mo/)

    // 5. HTTP API: GET /api/web-smart
    const statusRes = await routes.get(API_ROUTES.STATUS).fetch(new Request('http://dsh.internal/api/web-smart'))
    assert.equal(statusRes.status, 200)
    assert.equal(statusRes.headers.get('cache-control'), 'no-store')
    const statusJson = await statusRes.json()
    assert.equal(statusJson.ok, true)
    assert.equal(statusJson.telemetry.totals.searches, 3)
    assert.equal(statusJson.telemetry.totals.fetches, 4) // 3 direct + 1 from web_extract
    assert.equal(statusJson.telemetry.totals.extracts, 1)
    assert.equal(statusJson.quota.configured, true)
    assert.equal(statusJson.quota.usedToday, 1)
    assert.deepEqual(statusJson.activeSelection, { search: 'smart-search', fetch: 'smart-fetch' })

    // 6. HTTP API: POST /api/web-smart/config (and confirm filesystem paths cannot be mutated via HTTP)
    const origPersistDir = runtime.getConfig().cache.persistDir
    const origConfigDir = runtime.getConfig().search.googleGrounding.configDir
    const cfgRes = await routes.get(API_ROUTES.CONFIG).fetch(new Request('http://dsh.internal/api/web-smart/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        config: {
          search: { policy: 'parallel-merge', googleGrounding: { configDir: '/tmp/evil-config-dir' } },
          fetch: { enableJinaFallback: true },
          cache: { persistDir: '/tmp/evil-cache-dir' },
        },
      }),
    }))
    assert.equal(cfgRes.status, 200)
    const cfgJson = await cfgRes.json()
    assert.equal(cfgJson.config.search.policy, 'parallel-merge')
    assert.equal(cfgJson.config.fetch.enableJinaFallback, true)
    assert.equal(runtime.getConfig().search.policy, 'parallel-merge')
    assert.equal(runtime.getConfig().cache.persistDir, origPersistDir)
    assert.equal(runtime.getConfig().search.googleGrounding.configDir, origConfigDir)

    // 7. HTTP API: POST /api/web-smart/test (search, fetch, extract)
    const testSearchRes = await routes.get(API_ROUTES.TEST).fetch(new Request('http://dsh.internal/api/web-smart/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'search', query: 'Acme Cloud pricing' }),
    }))
    const testSearchJson = await testSearchRes.json()
    assert.equal(testSearchJson.ok, true)
    assert.equal(testSearchJson.kind, 'search')
    assert.equal(testSearchJson.count, 2)

    const testExtractRes = await routes.get(API_ROUTES.TEST).fetch(new Request('http://dsh.internal/api/web-smart/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'extract', url: 'https://docs.acme.example/pricing', focus: 'rate limits', mode: 'llm' }),
    }))
    const testExtractJson = await testExtractRes.json()
    assert.equal(testExtractJson.ok, true)
    assert.equal(testExtractJson.provider, 'llm')
    assert.match(testExtractJson.preview, /600 req\/min/)

    // 8. HTTP API: POST /api/web-smart/cache/clear
    const clearRes = await routes.get(API_ROUTES.CACHE_CLEAR).fetch(new Request('http://dsh.internal/api/web-smart/cache/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }))
    const clearJson = await clearRes.json()
    assert.equal(clearJson.ok, true)
    assert.ok(clearJson.cleared.clearedMemory >= 1)
    assert.equal(clearJson.cache.memoryEntries, 0)
  } finally {
    await runtime.dispose()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // Verify clean unregistration on dispose
  assert.equal(web.searchProviders.size, 0)
  assert.equal(web.fetchProviders.size, 0)
  assert.equal(tools.size, 0)
  assert.equal(routes.size, 0)
  assert.equal(promptSections.length, 0)
})

test('apply() registers lifecycle cleanup via ctx.effect', async () => {
  const tmpDir = makeTempDir('dsh-web-smart-apply-')
  const { ctx, web, effects } = createMockCtx()
  try {
    await apply(ctx, { cache: { persistDir: tmpDir } })
    assert.ok(web.searchProviders.has(SMART_SEARCH_PROVIDER_ID))
    assert.equal(effects.length, 1)
    await effects[0]()
    assert.equal(web.searchProviders.size, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('MCP JSON-RPC handler & stdio server handle initialize, tools/list, all 3 tools/call, and errors cleanly', async () => {
  const tmpDir = makeTempDir('dsh-web-smart-mcp-')
  const { ctx } = createMockCtx()
  const mockPage = createMockFetchImpl()
  const mockGemini = createMockGeminiFetch()

  const runtime = await createWebSmartRuntime(
    ctx,
    {
      cache: { enabled: true, persistDir: tmpDir },
      search: { googleGrounding: { enabled: true, resolveRedirectUrls: false } },
    },
    {
      fetchImpl: mockPage.fetchImpl,
      geminiFetchImpl: mockGemini.fetchImpl,
      env: { GEMINI_API_KEY: 'test-key' },
      quotaStatePath: path.join(tmpDir, 'quota.json'),
    },
  )

  try {
    const handler = createMcpHandler({
      searchProvider: runtime.searchProvider,
      fetchProvider: runtime.fetchProvider,
      extractService: runtime.extractService,
      telemetry: runtime.telemetry,
    })

    // 1. initialize
    const init = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    })
    assert.equal(init.id, 1)
    assert.equal(init.result.serverInfo.name, 'dsh-web-smart')
    assert.deepEqual(init.result.capabilities, { tools: {} })

    // 2. notifications/initialized -> null
    const notif = await handler.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(notif, null)

    // 3. ping
    const ping = await handler.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })
    assert.deepEqual(ping.result, {})

    // 4. tools/list
    const list = await handler.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    assert.deepEqual(list.result.tools.map(t => t.name), MCP_TOOLS.map(t => t.name))
    assert.deepEqual(list.result.tools.map(t => t.name), ['smart_web_search', 'smart_web_fetch', 'smart_web_extract'])

    // 5. tools/call: smart_web_search
    const searchCall = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'smart_web_search', arguments: { query: 'Acme pricing', maxResults: 5 } },
    })
    assert.equal(searchCall.result.isError, undefined)
    assert.match(searchCall.result.content[0].text, /Acme Pricing/)

    // 6. tools/call: smart_web_fetch
    const fetchCall = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'smart_web_fetch', arguments: { url: 'https://docs.acme.example/pricing' } },
    })
    assert.equal(fetchCall.result.isError, undefined)
    assert.match(fetchCall.result.content[0].text, /Pricing Tiers/)

    // 7. tools/call: smart_web_extract
    const extractCall = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'smart_web_extract',
        arguments: { url: 'https://docs.acme.example/pricing', focus: 'monthly price', mode: 'local' },
      },
    })
    assert.equal(extractCall.result.isError, undefined)
    assert.match(extractCall.result.content[0].text, /\$19\/mo/)

    // 8. Unknown tool -> -32602
    const badTool = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'nonexistent', arguments: {} },
    })
    assert.equal(badTool.error.code, -32602)

    // 9. Unknown method -> -32601
    const badMethod = await handler.handleMessage({ jsonrpc: '2.0', id: 8, method: 'resources/list' })
    assert.equal(badMethod.error.code, -32601)

    // 10. Stdio JSON-RPC transport loop (including parse error & EOF shutdown)
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const outputChunks = []
    stdout.on('data', c => outputChunks.push(c.toString('utf8')))

    const srv = startStdioMcpServer(
      {
        searchProvider: runtime.searchProvider,
        fetchProvider: runtime.fetchProvider,
        extractService: runtime.extractService,
        telemetry: runtime.telemetry,
      },
      { stdin, stdout },
    )

    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' })}\n`)
    stdin.write('not-valid-json\n')
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' })}\n`)
    stdin.end()

    await srv.done
    const lines = outputChunks.join('').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(lines.length, 3)
    const pingResp = lines.find(l => l.id === 10)
    const parseErrResp = lines.find(l => l.id === null)
    const listResp = lines.find(l => l.id === 11)
    assert.deepEqual(pingResp?.result, {})
    assert.equal(parseErrResp?.error?.code, -32700)
    assert.equal(listResp?.result?.tools?.length, 3)
  } finally {
    await runtime.dispose()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('client.js, bin/mcp-server.js, and index.js pass node --check and client.js registers native Plugins slots', () => {
  for (const rel of ['client.js', 'bin/mcp-server.js', 'index.js', 'core/tools.js', 'core/http-controller.js', 'core/mcp-server.js']) {
    execFileSync(process.execPath, ['--check', path.join(ROOT_DIR, rel)], { stdio: 'pipe' })
  }

  // Execute client.js inside a minimal browser sandbox to verify slot & locale registration.
  let loadedModule = null
  const savedWindow = globalThis.window
  try {
    globalThis.window = {
      __ModuleLoader__: {
        load(mod) {
          loadedModule = mod
        },
      },
    }
    const source = fs.readFileSync(path.join(ROOT_DIR, 'client.js'), 'utf8')
    new Function(source)()
  } finally {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
  }

  assert.ok(loadedModule)
  assert.equal(loadedModule.id, '@local/dsh-web-smart')

  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: fn => fn,
    useEffect: () => {},
    useState: init => [init, () => {}],
  }
  const plugin = loadedModule.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error(`Unexpected require: ${name}`)
  })

  const registeredSlots = []
  const registeredLocales = {}
  const fakeClientCtx = {
    effect(fn) { fn() },
    locale: {
      register(ns, dicts) {
        registeredLocales[ns] = dicts
        return () => {}
      },
    },
    slots: {
      inject(_name, cb) { cb() },
      register(meta, component) {
        registeredSlots.push({ meta, component })
        return () => {}
      },
    },
  }
  plugin.apply(fakeClientCtx)

  assert.ok(registeredLocales['web-smart']?.en)
  assert.ok(registeredLocales['web-smart']?.ru)
  assert.equal(registeredSlots.length, 2)
  assert.equal(registeredSlots[0].meta.name, 'plugins.bundle.config')
  assert.equal(registeredSlots[0].meta.key, '@local/dsh-web-smart')
  assert.equal(registeredSlots[1].meta.name, 'plugins.bundle.activation')
  assert.equal(registeredSlots[1].meta.key, '@local/dsh-web-smart')
})
