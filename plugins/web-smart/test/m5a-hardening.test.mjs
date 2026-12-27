import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { apply } from '../index.js'
import { SmartWebCache } from '../core/cache.js'
import { DEFAULT_CONFIG, serializeConfigForPatch } from '../core/config.js'
import { extractRelevantSectionsLocal, WebExtractService } from '../core/extract-service.js'
import * as extractRanker from '../core/local-ranker.js'
import { SmartFetchProvider } from '../core/fetch-provider.js'
import { GeminiWebClient } from '../core/gemini-client.js'
import {
  cleanHtmlToMarkdown,
  decodeHtmlEntities,
  detectSpaOrChallenge,
  extractEmbeddedSpaData,
  hasEmbeddedSpaMarkers,
  stripTruncationFooter,
  truncateSafe,
} from '../core/html-cleaner.js'
import * as htmlTokenizer from '../core/html-tokenizer.js'
import { API_ROUTES, WebSmartHttpController } from '../core/http-controller.js'
import { createMcpHandler } from '../core/mcp-server.js'
import { createSafeFetchSession, SafeFetchSessionPool } from '../core/safe-http.js'
import { TelemetryStore } from '../core/telemetry.js'
import { PROMPT_SECTION_ORDER } from '../core/tools.js'
import { createMcpTelemetryExporter } from '../bin/mcp-server.js'

function makeTempDir(prefix = 'web-smart-m5a-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function withServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  try {
    return await fn(`http://127.0.0.1:${addr.port}`, server)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

test('M5a: PROMPT_SECTION_ORDER moved to 2565 to avoid collision with proactive-bots 2560', () => {
  assert.equal(PROMPT_SECTION_ORDER, 2565)
})

test('M5a: node-pinned transport decompresses gzip/deflate/br and strips content-encoding/content-length', async () => {
  const payload = 'Hello compressed web-smart world! '.repeat(20)
  await withServer((req, res) => {
    const u = req.url || '/'
    if (u === '/gzip') {
      const gz = zlib.gzipSync(payload)
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': String(gz.length) })
      res.end(gz)
      return
    }
    if (u === '/deflate') {
      const df = zlib.deflateSync(payload)
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'deflate', 'content-length': String(df.length) })
      res.end(df)
      return
    }
    if (u === '/br') {
      const br = zlib.brotliCompressSync(payload)
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'br', 'content-length': String(br.length) })
      res.end(br)
      return
    }
    res.writeHead(404)
    res.end('nope')
  }, async (baseUrl) => {
    const session = await createSafeFetchSession({
      allowLocalhost: true,
      forceNodePinned: true,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    })
    try {
      assert.equal(session.mode, 'node-pinned')
      for (const pathName of ['/gzip', '/deflate', '/br']) {
        const res = await session.fetch(`${baseUrl}${pathName}`)
        assert.equal(res.status, 200)
        assert.equal(res.headers.get('content-encoding'), null, `${pathName} must strip content-encoding after decompression`)
        assert.equal(res.headers.get('content-length'), null, `${pathName} must strip stale compressed content-length`)
        assert.equal(await res.text(), payload)
      }
    } finally {
      await session.close()
    }
  })
})

test('M5a: node-pinned honors HTTP_PROXY and NO_PROXY env variables cleanly', async () => {
  const proxiedRequests = []
  await withServer((req, res) => {
    proxiedRequests.push({ method: req.method, url: req.url })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('via-forward-proxy')
  }, async (proxyBaseUrl) => {
    await withServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('direct-bypass')
    }, async (directBaseUrl) => {
      const session = await createSafeFetchSession({
        allowLocalhost: true,
        forceNodePinned: true,
        env: {
          HTTP_PROXY: proxyBaseUrl,
          NO_PROXY: 'bypass.example',
        },
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      })
      try {
        assert.equal(await session.willUseProxy('http://upstream.example:8080/docs'), true)
        const r1 = await session.fetch('http://upstream.example:8080/docs')
        assert.equal(await r1.text(), 'via-forward-proxy')
        assert.equal(proxiedRequests.length, 1)
        assert.equal(proxiedRequests[0].url, 'http://upstream.example:8080/docs')

        // Direct fetch respects NO_PROXY
        const directHost = new URL(directBaseUrl).hostname
        const sessionNoProxy = await createSafeFetchSession({
          allowLocalhost: true,
          forceNodePinned: true,
          env: {
            HTTP_PROXY: proxyBaseUrl,
            NO_PROXY: directHost,
          },
          dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        })
        try {
          const r2 = await sessionNoProxy.fetch(`${directBaseUrl}/ok`)
          assert.equal(await r2.text(), 'direct-bypass')
          assert.equal(proxiedRequests.length, 1)
        } finally {
          await sessionNoProxy.close()
        }
      } finally {
        await session.close()
      }
    })
  })
})

test('M5a: SafeFetchSessionPool reuses keep-alive sessions across SmartFetchProvider requests, preserves redirect DNS revalidation, and cleans up on dispose', async () => {
  const seenRemotePorts = new Set()
  await withServer((req, res) => {
    seenRemotePorts.add(req.socket.remotePort)
    if (req.url === '/hop') {
      res.writeHead(302, { location: 'http://rebind.example/secret' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html><body><article><p>Keep-alive page content paragraph enough length for readability.</p></article></body></html>')
  }, async (baseUrl) => {
    const tmpDir = makeTempDir('ws-pool-')
    try {
      const dnsLookups = []
      const pool = new SafeFetchSessionPool({
        allowLocalhost: true,
        forceNodePinned: true,
        idleTimeoutMs: 5000,
        dnsLookup: async hostname => {
          dnsLookups.push(hostname)
          if (hostname === 'rebind.example') return [{ address: '169.254.169.254', family: 4 }]
          return [{ address: '127.0.0.1', family: 4 }]
        },
      })

      const s1 = await pool.acquire()
      const r1 = await s1.fetch(`${baseUrl}/p1`)
      await r1.text()
      await s1.close()

      const s2 = await pool.acquire()
      const r2 = await s2.fetch(`${baseUrl}/p2`)
      await r2.text()
      await s2.close()

      // Same underlying session & keep-alive TCP socket reused!
      assert.equal(seenRemotePorts.size, 1, 'Pooled keep-alive session should reuse TCP connection')
      assert.equal(s1.fetch, s2.fetch)

      await pool.dispose()
      await assert.rejects(() => pool.acquire(), /disposed/)

      // SmartFetchProvider pools sessions AND enforces DNS safety on every redirect hop
      const cache = new SmartWebCache({ persistDir: tmpDir, startupSweepDelayMs: -1 })
      const provider = new SmartFetchProvider({
        config: { fetch: { allowLocalhost: true } },
        cache,
        dnsLookup: async hostname => {
          if (hostname === 'rebind.example') return [{ address: '169.254.169.254', family: 4 }]
          return [{ address: '127.0.0.1', family: 4 }]
        },
      })
      await provider.fetch({ url: `${baseUrl}/a` })
      await provider.fetch({ url: `${baseUrl}/b` })
      await assert.rejects(
        () => provider.fetch({ url: `${baseUrl}/hop` }),
        err => err?.code === 'WEB_REDIRECT_BLOCKED',
      )
      await provider.dispose()
      await cache.close()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

test('M5a: standalone core/mcp-server.js honors live runtime-config.json reloads and preserves meta.snapshotPath on tight maxChars', async () => {
  const tmpDir = makeTempDir('ws-mcp-standalone-')
  try {
    const mirrorPath = path.join(tmpDir, 'runtime-config.json')
    const snapshotPath = path.join(tmpDir, 'snapshots', 'snap-tight.md')
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true })
    fs.writeFileSync(snapshotPath, 'snapshot', 'utf8')

    const cache = new SmartWebCache({ persistDir: tmpDir, startupSweepDelayMs: -1 })
    const longContent = 'Detailed documentation line about API limits and retries. '.repeat(40)
    const mockFetch = {
      cache,
      updateConfig() {},
      async fetchWithMeta() {
        return {
          provider: 'smart-fetch',
          cacheHit: false,
          coalesced: false,
          snapshotPath,
          fullChars: longContent.length,
          result: {
            url: 'https://docs.example/api',
            statusCode: 200,
            truncated: true,
            body: { content: longContent },
          },
        }
      },
    }
    const mockSearch = {
      cache,
      updateConfig() {},
      async search() {
        return { content: 'ok', sources: [] }
      },
    }
    const mockExtract = {
      cache,
      updateConfig() {},
      async extract() {
        return { text: 'extracted facts', mode: 'local', source: 'local', url: 'https://docs.example/api', focus: 'api' }
      },
    }

    const { handleMessage } = createMcpHandler({
      searchProvider: mockSearch,
      fetchProvider: mockFetch,
      extractService: mockExtract,
    })

    // 1. Tight maxChars=500 must still preserve meta.snapshotPath in body!
    const tightRes = await handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'smart_web_fetch', arguments: { url: 'https://docs.example/api', maxChars: 500 } },
    })
    assert.ok(tightRes.result.content[0].text.includes(snapshotPath), 'Snapshot path must survive tight maxChars=500')

    // 2. Write runtime-config.json disabling extract -> immediate hot reload in standalone handler
    fs.writeFileSync(mirrorPath, JSON.stringify({ extract: { enabled: false }, mcp: { enabled: true } }), 'utf8')
    const extractDisabledRes = await handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'smart_web_extract', arguments: { url: 'https://docs.example/api', focus: 'api' } },
    })
    assert.equal(extractDisabledRes.result.isError, true)
    assert.match(extractDisabledRes.result.content[0].text, /extract\.enabled = false/)

    // 3. Toggle mcp.enabled = false mid-session -> immediate rejection without bin/mcp-server.js
    fs.writeFileSync(mirrorPath, JSON.stringify({ mcp: { enabled: false } }), 'utf8')
    const mcpDisabledRes = await handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'smart_web_search', arguments: { query: 'test' } },
    })
    assert.equal(mcpDisabledRes.result.isError, true)
    assert.match(mcpDisabledRes.result.content[0].text, /mcp\.enabled = false/)

    await cache.close()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('M5a: concurrent mcp-telemetry exporters merge per-PID shards safely without clobbering', async () => {
  const tmpDir = makeTempDir('ws-tel-shards-')
  try {
    const t1 = new TelemetryStore()
    const t2 = new TelemetryStore()
    t1.recordSearch({ query: 'q1', provider: 'gemini-grounding', latencyMs: 100, ok: true })
    t1.recordFetch({ url: 'https://a.example', provider: 'smart-fetch', rawChars: 1000, cleanedChars: 200, latencyMs: 50, ok: true })

    t2.recordSearch({ query: 'q2', provider: 'deepseek-search-api', latencyMs: 200, ok: true })
    t2.recordExtract({ url: 'https://b.example', mode: 'local', inputChars: 800, outputChars: 150, latencyMs: 30, ok: true })

    const e1 = createMcpTelemetryExporter(tmpDir, t1, { debounceMs: 10, shardId: 'proc-101' })
    const e2 = createMcpTelemetryExporter(tmpDir, t2, { debounceMs: 10, shardId: 'proc-202' })

    e1.schedule()
    e2.schedule()
    await Promise.all([e1.flushAndClose(), e2.flushAndClose()])

    const mergedDisk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'mcp-telemetry.json'), 'utf8'))
    assert.equal(mergedDisk.totals.searches, 2)
    assert.equal(mergedDisk.totals.fetches, 1)
    assert.equal(mergedDisk.totals.extracts, 1)
    assert.equal(mergedDisk.search.byProvider['gemini-grounding'], 1)
    assert.equal(mergedDisk.search.byProvider['deepseek-search-api'], 1)
    assert.equal(mergedDisk.recentEvents.length, 4)

    // HttpController also merges shards dynamically on read
    const controller = new WebSmartHttpController({
      getConfig: () => ({ cache: { persistDir: tmpDir } }),
    })
    const status = controller.buildStatusPayload()
    assert.equal(status.mcpTelemetry.totals.searches, 2)
    assert.equal(status.mcpTelemetry.totals.fetches, 1)
    assert.equal(status.mcpTelemetry.totals.extracts, 1)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('M5a: UI save omits machine-specific default cache.persistDir and fetch.userAgent from cordis.patch.yml unless explicitly overridden', async () => {
  const tmpDir = makeTempDir('ws-patch-clean-')
  const savedPatches = []
  try {
    const routes = new Map()
    const services = {
      configEditor: {
        async edit(_entry, builder) {
          savedPatches.push(builder())
        },
      },
      connection: {
        fetch: {
          register(route) {
            routes.set(route.path, route)
            return () => {}
          },
        },
      },
    }
    const ctx = {
      fiber: { entry: { id: 'web-smart' } },
      get(name) { return services[name] },
      inject(deps, cb) {
        if (deps.every(d => services[d])) {
          const child = {
            ...ctx,
            effect() {},
            get(name) { return services[name] },
          }
          cb(child)
        }
        return { dispose() {} }
      },
      on() { return () => {} },
      effect() {},
      logger() { return { info() {}, warn() {}, error() {}, debug() {} } },
    }

    // Override persistDir via env/non-explicit? No: pass NO rawConfig.cache.persistDir and mock HOME? Wait:
    // Pass rawConfig without cache.persistDir or fetch.userAgent, just like default cordis startup!
    // Use overrides.cache to isolate disk writes to tmpDir while keeping rawConfig default.
    const cache = new SmartWebCache({ persistDir: tmpDir, startupSweepDelayMs: -1 })
    const runtime = apply(ctx, { search: { policy: 'free-first' } }, {
      cache,
      quotaStatePath: path.join(tmpDir, 'gemini-quota.json'),
      geminiConfigDir: tmpDir,
    })

    // Simulate UI save sending full config payload (including default persistDir & userAgent)
    const configRoute = routes.get(API_ROUTES.CONFIG)
    assert.ok(configRoute)
    const res = await configRoute.fetch(
      new Request('http://dsh.internal/api/web-smart/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          config: {
            search: { policy: 'parallel-merge' },
            cache: { enabled: true, persistDir: '/Users/someone/.dsh/cache/web-smart' },
            fetch: { maxBodyChars: 24000, userAgent: DEFAULT_CONFIG.fetch.userAgent },
          },
        }),
      }),
    )
    assert.equal(res.status, 200)
    assert.equal(savedPatches.length, 1)
    assert.equal('persistDir' in savedPatches[0].cache, false, 'Default cache.persistDir must not be written to cordis.patch.yml')
    assert.equal('userAgent' in savedPatches[0].fetch, false, 'Default fetch.userAgent must not be written to cordis.patch.yml')

    // Explicit non-default override MUST be preserved in serializeConfigForPatch(..., { omitMachineDefaults: true, keepUserAgent: true })
    const explicit = serializeConfigForPatch(
      { fetch: { userAgent: 'custom-ua/2.0' }, cache: { persistDir: '/opt/custom-cache' } },
      { omitMachineDefaults: true, keepPersistDir: true, keepUserAgent: true },
    )
    assert.equal(explicit.cache.persistDir, '/opt/custom-cache')
    assert.equal(explicit.fetch.userAgent, 'custom-ua/2.0')

    await runtime.dispose?.()
    await cache.close()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('M5a: L2 cache skips first-write full prune scan and evicts expired snapshots via snapshotTtlMs', async () => {
  const tmpDir = makeTempDir('ws-cache-ttl-')
  try {
    let clock = Date.now()
    let pruneCalls = 0
    const cache = new SmartWebCache({
      persistDir: tmpDir,
      maxDiskEntries: 50,
      pruneIntervalMs: 30_000,
      snapshotTtlMs: 5_000,
      startupSweepDelayMs: -1,
      now: () => clock,
    })
    const origPrune = cache.pruneDisk.bind(cache)
    cache.pruneDisk = async (...args) => {
      pruneCalls += 1
      return origPrune(...args)
    }

    // Very first write must NOT trigger full pruneDisk scan!
    await cache.setAsync('fetch', 'https://first.example/1', { ok: true }, 60_000)
    await cache.flush()
    assert.equal(pruneCalls, 0, 'First write must not trigger immediate full pruneDisk scan')

    // Write 2 snapshots: backdate one past snapshotTtlMs, keep one fresh
    const oldSnap = await cache.saveSnapshot('https://old.example/page', 'old body')
    const freshSnap = await cache.saveSnapshot('https://fresh.example/page', 'fresh body')
    assert.ok(oldSnap && freshSnap)
    const oldDate = new Date(clock - 10_000)
    fs.utimesSync(oldSnap, oldDate, oldDate)

    const swept = await cache.pruneDiskAll()
    assert.equal(swept.sweptExpired, 1)
    assert.equal(fs.existsSync(oldSnap), false, 'Expired snapshot must be evicted')
    assert.equal(fs.existsSync(freshSnap), true, 'Fresh snapshot must remain')

    await cache.close()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('M5a: GeminiWebClient avoids fs.statSync and refreshes external quota state asynchronously', async () => {
  const geminiSrc = fs.readFileSync(new URL('../core/gemini-client.js', import.meta.url), 'utf8')
  assert.equal(/fs\.statSync\s*\(/.test(geminiSrc), false, 'core/gemini-client.js must not call synchronous fs.statSync')

  const tmpDir = makeTempDir('ws-gemini-async-')
  try {
    const quotaPath = path.join(tmpDir, 'gemini-quota.json')
    const now = Date.now()
    const client = new GeminiWebClient({}, {
      env: { GEMINI_API_KEY: 'test-key' },
      quotaStatePath: quotaPath,
      now: () => now,
      fetchImpl: async () => new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'answer' }] }, groundingMetadata: { groundingChunks: [] } }],
      }), { status: 200 }),
    })

    // Simulate external process writing a cooldown to gemini-quota.json AFTER construction
    const today = client.getQuotaStatus().date
    fs.writeFileSync(quotaPath, JSON.stringify({
      version: 2,
      date: today,
      search: { count: 2, cooldownUntil: now + 60_000, cooldownSetAt: now, clearedAt: 0, lastReason: 'rpm' },
      extract: { count: 0, cooldownUntil: 0, cooldownSetAt: 0, clearedAt: 0, lastReason: null },
    }), 'utf8')

    // Async groundedSearch refreshes quota asynchronously and rejects with WEB_RATE_LIMITED
    await assert.rejects(
      () => client.groundedSearch({ query: 'hello' }),
      err => err?.code === 'WEB_RATE_LIMITED',
    )
    assert.equal(client.getQuotaStatus().usedToday, 2)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('M5a: modular split preserves all public exports across html-cleaner/html-tokenizer and extract-service/local-ranker', () => {
  assert.equal(typeof decodeHtmlEntities, 'function')
  assert.equal(typeof truncateSafe, 'function')
  assert.equal(typeof stripTruncationFooter, 'function')
  assert.equal(typeof hasEmbeddedSpaMarkers, 'function')
  assert.equal(typeof detectSpaOrChallenge, 'function')
  assert.equal(typeof cleanHtmlToMarkdown, 'function')
  assert.equal(typeof extractEmbeddedSpaData, 'function')

  assert.equal(typeof htmlTokenizer.parseHtmlTree, 'function')
  assert.equal(typeof htmlTokenizer.decodeHtmlEntities, 'function')
  assert.equal(typeof htmlTokenizer.truncateSafe, 'function')

  assert.equal(typeof extractRelevantSectionsLocal, 'function')
  assert.equal(typeof WebExtractService, 'function')
  assert.equal(typeof extractRanker.extractRelevantSectionsLocal, 'function')
  assert.equal(typeof extractRanker.looksLikeStructuredJsonOrXml, 'function')
})
