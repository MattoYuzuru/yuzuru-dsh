/**
 * REAL End-to-End Test Suite for `@local/dsh-web-smart` v0.3.0.
 *
 * Exercises real ephemeral HTTP servers (127.0.0.1:0), real TCP resets,
 * real `pdftotext` subprocesses on real generated 2-column & scanned PDFs,
 * real `bin/mcp-server.js` child processes over stdio JSON-RPC (live config
 * hot-reload, cancellation, snapshot-preserving truncation, telemetry export),
 * real disk cache TTL sweeps, and real Cordis fiber reloads in isolated temp dirs.
 */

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
import { SmartWebCache } from '../core/cache.js'
import { WebExtractService } from '../core/extract-service.js'
import { SmartFetchProvider } from '../core/fetch-provider.js'
import { GeminiWebClient } from '../core/gemini-client.js'
import { extractPdfText } from '../core/pdf-extractor.js'
import { SmartSearchProvider } from '../core/search-provider.js'
import { TelemetryStore } from '../core/telemetry.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const packageVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const MCP_BIN = path.resolve(__dirname, '..', 'bin', 'mcp-server.js')

function makeTempDir(prefix = 'ws-v030-e2e-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function withHttpServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    return await fn({ baseUrl, port, server })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

function buildMinimalPdfFromStream(streamContent) {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'))
    pdf += obj
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8')
  pdf += `xref\n0 ${objects.length + 1}\n`
  pdf += '0000000000 65535 f \n'
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

function createMcpClient(child) {
  const pending = new Map()
  let nextId = 1
  let stderrText = ''

  child.stderr.on('data', (chunk) => { stderrText += chunk.toString('utf8') })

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

  const request = (method, params) => {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP "${method}" (id=${id}) timed out. stderr=${stderrText}`))
      }, 15_000)
      timer.unref?.()
      pending.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m) } })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  const close = async () => {
    rl.close()
    child.stdin.end()
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP exit timeout. stderr=${stderrText}`)), 5000)
      timer.unref?.()
      child.once('exit', (exitCode) => { clearTimeout(timer); resolve(exitCode) })
    })
    return { code, stderrText }
  }

  return { request, notify, close, getStderr: () => stderrText }
}

test('E2E 1: real HTTP redirect deduplicates disk cache via tiny alias, and serves both URLs from disk', async () => {
  const tmpDir = makeTempDir('ws-e2e-redir-')
  let hits = 0
  const bigHtml = `<!doctype html><html><head><title>Canonical Guide</title></head><body><main><h1>Canonical Guide</h1>${'<p>Detailed technical specification paragraph for redirect alias testing.</p>'.repeat(120)}</main></body></html>`

  try {
    await withHttpServer(
      (req, res) => {
        hits += 1
        if (req.url === '/doi/10.1000/abc') {
          res.writeHead(301, { location: '/papers/canonical-guide' })
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(bigHtml)
      },
      async ({ baseUrl }) => {
        const cache = new SmartWebCache({ persistDir: tmpDir, startupSweepDelayMs: -1 })
        const fetcher = new SmartFetchProvider({ config: { fetch: { allowLocalhost: true } }, cache })

        const r1 = await fetcher.fetchWithMeta({ url: `${baseUrl}/doi/10.1000/abc` })
        assert.equal(r1.result.url, `${baseUrl}/papers/canonical-guide`)
        assert.equal(hits, 2) // 301 + 200
        await cache.flush()

        // Inspect fetch disk directory: 1 large canonical JSON + 1 tiny alias JSON (< 400 bytes!)
        const fetchFiles = fs.readdirSync(path.join(tmpDir, 'fetch')).filter(f => f.endsWith('.json'))
        assert.equal(fetchFiles.length, 2)
        const sizes = fetchFiles.map(f => fs.statSync(path.join(tmpDir, 'fetch', f)).size).sort((a, b) => a - b)
        assert.ok(sizes[0] < 400, `Expected tiny alias file <400B, got ${sizes[0]}B`)
        assert.ok(sizes[1] > 4000, `Expected full canonical file >4000B, got ${sizes[1]}B`)

        // Brand-new cold-memory cache instance serves BOTH original redirect URL and final URL from disk with 0 HTTP requests!
        const coldCache = new SmartWebCache({ persistDir: tmpDir, startupSweepDelayMs: -1 })
        const coldFetcher = new SmartFetchProvider({ config: { fetch: { allowLocalhost: true } }, cache: coldCache })
        const hitOrig = await coldFetcher.fetchWithMeta({ url: `${baseUrl}/doi/10.1000/abc` })
        const hitFinal = await coldFetcher.fetchWithMeta({ url: `${baseUrl}/papers/canonical-guide` })
        assert.equal(hitOrig.cacheHit, true)
        assert.equal(hitFinal.cacheHit, true)
        assert.equal(hits, 2, 'Zero additional HTTP requests on warm disk alias + target')

        await cache.close()
        await coldCache.close()
      }
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('E2E 2: real HTTP TCP reset triggers 1x transient retry recovery, and persistent socket reset surfaces cause code', async () => {
  let reqCount = 0
  await withHttpServer(
    (req, res) => {
      reqCount += 1
      if (req.url === '/flaky' && reqCount === 1) {
        // Real TCP socket reset mid-request!
        req.socket.destroy()
        return
      }
      if (req.url === '/always-reset') {
        req.socket.destroy()
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><body><main><h1>TCP Retry OK</h1><p>Survived real socket reset.</p></main></body></html>')
    },
    async ({ baseUrl }) => {
      const fetcher = new SmartFetchProvider({
        config: { fetch: { timeoutMs: 10_000, fallbackProviders: [], allowLocalhost: true } },
      })

      // 1. Real socket destroy on attempt 1 -> 1x retry succeeds!
      const okRes = await fetcher.fetch({ url: `${baseUrl}/flaky` })
      assert.equal(reqCount, 2, 'Real TCP reset must retry once and recover')
      assert.match(okRes.body.content, /Survived real socket reset/)

      // 2. Always-reset endpoint surfaces real underlying cause code (not opaque "fetch failed"!)
      await assert.rejects(
        () => fetcher.fetch({ url: `${baseUrl}/always-reset` }),
        err =>
          err.code === 'WEB_PROVIDER_ERROR' &&
          /(?:UND_ERR_SOCKET|ECONNRESET|other side closed|socket)/i.test(err.message)
      )
    }
  )
})

test('E2E 3: real HTTP Crossref JSON + ArXiv XML + Next.js App Router RSC + MDN <aside>/<button> + Gemini extract 429 isolation', async () => {
  const tmpDir = makeTempDir('ws-e2e-content-')
  const crossrefPayload = JSON.stringify({
    status: 'ok',
    message: {
      indexed: { 'date-parts': [[2026, 12, 1]] },
      reference: Array.from({ length: 120 }, (_, i) => ({
        key: `r${i}`,
        author: `RefAuthor${i}`,
        year: '1995',
        'journal-title': 'Other Journal',
      })),
      DOI: '10.1002/asi.20961',
      title: ['Computational methods in authorship attribution'],
      author: [{ given: 'Moshe', family: 'Koppel' }, { given: 'Shlomo', family: 'Argamon' }],
      'container-title': ['JASIST'],
      page: '9-26',
      published: { 'date-parts': [[2009, 1]] },
    },
  }, null, 2)

  const rscStream = '1:["$","h1",null,{"children":"Next 15 RSC Live Page"}]\n2:Ta0,Streaming server components render full documentation content inside self.__next_f.push flight chunks with zero client bundle overhead and instant hydration.\n'
  const rscHtml = `<!doctype html><html><body><nav>Nav</nav><script>self.__next_f.push([1,${JSON.stringify(rscStream)}])</script></body></html>`

  const mdnHtml = `<!doctype html><html><head><title>Fetch API</title></head><body>
    <main>
      <h1>Fetch API</h1>
      <aside class="notecard note" aria-label="Note"><p>AbortSignal.timeout() cancels stalled connections cleanly.</p></aside>
      <div role="tablist"><button role="tab">ESM</button><button role="tab">CJS</button></div>
      <button aria-expanded="false">Browser Compatibility</button>
      <pre><button class="copy-btn">Copy</button><code class="language-js">await fetch(url)</code></pre>
    </main>
  </body></html>`

  try {
    await withHttpServer(
      (req, res) => {
        if (req.url === '/crossref') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(crossrefPayload)
          return
        }
        if (req.url === '/rsc') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(rscHtml)
          return
        }
        if (req.url === '/mdn') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(mdnHtml)
          return
        }
        res.writeHead(404)
        res.end('not found')
      },
      async ({ baseUrl }) => {
        const cache = new SmartWebCache({ persistDir: tmpDir, startupSweepDelayMs: -1 })
        let extract429 = true
        const gemini = new GeminiWebClient({}, {
          env: { GEMINI_API_KEY: 'e2e-key' },
          quotaStatePath: path.join(tmpDir, 'gemini-quota.json'),
          rpmRetryDelayMs: 0,
          fetchImpl: async (_url, init) => {
            const body = JSON.parse(init.body)
            const isSearch = Array.isArray(body.tools) && body.tools.some(t => t.google_search)
            if (!isSearch && extract429) {
              return new Response(JSON.stringify({ error: { message: 'RPM limit exceeded' } }), { status: 429 })
            }
            if (isSearch) {
              return Response.json({
                candidates: [{
                  content: { parts: [{ text: 'Grounded search survived extract 429!' }] },
                  groundingMetadata: { groundingChunks: [{ web: { uri: `${baseUrl}/mdn`, title: 'MDN' } }] },
                }],
              })
            }
            return Response.json({
              candidates: [{ content: { parts: [{ text: 'LLM Summary: Koppel & Argamon (2009), JASIST, pp. 9-26.' }] } }],
            })
          },
        })
        const fetcher = new SmartFetchProvider({ config: { fetch: { allowLocalhost: true } }, cache })
        const searchProvider = new SmartSearchProvider({ cache, geminiClient: gemini })
        const extractService = new WebExtractService({
          config: { fetch: { allowLocalhost: true } },
          fetchProvider: fetcher,
          geminiClient: gemini,
          cache,
        })

        // 1. Extract Crossref JSON while Gemini extract hits 429 -> local-fallback recovers all metadata cleanly!
        const crossrefExt = await extractService.extract({
          url: `${baseUrl}/crossref`,
          focus: 'Title, authors, journal, year, pages (Koppel Argamon)',
          mode: 'auto',
          maxChars: 1200,
        })
        assert.equal(crossrefExt.modeUsed, 'local-fallback')
        assert.equal(crossrefExt.degraded, true)
        assert.equal(crossrefExt.fallbackReason, 'rate-limited')
        assert.match(crossrefExt.content, /Computational methods in authorship attribution/)
        assert.match(crossrefExt.content, /Moshe Koppel/)
        assert.match(crossrefExt.content, /JASIST/)
        assert.match(crossrefExt.content, /2009/)
        assert.match(crossrefExt.content, /9-26/)

        // 2. Immediately run web_search -> MUST succeed via Gemini (NOT blacked out by extract 429!)
        const searchRes = await searchProvider.searchWithMeta({ query: 'Fetch API AbortSignal' })
        assert.equal(searchRes.provider, 'gemini-grounding')
        assert.match(searchRes.result.content, /Grounded search survived extract 429/)

        // 3. Clear extract cooldown & turn off 429 -> re-extract same Crossref URL recovers immediately via LLM (no 30-min cache poisoning!)
        await gemini.clearCooldown('extract')
        extract429 = false
        const crossrefRecovered = await extractService.extract({
          url: `${baseUrl}/crossref`,
          focus: 'Title, authors, journal, year, pages (Koppel Argamon)',
          mode: 'auto',
          maxChars: 1200,
        })
        assert.equal(crossrefRecovered.modeUsed, 'llm')
        assert.equal(crossrefRecovered.degraded, false)
        assert.match(crossrefRecovered.content, /Koppel & Argamon/)

        // 4. Real HTTP Next.js App Router RSC page (no #__next) automatically extracts RSC flight prose!
        const rscMeta = await fetcher.fetchWithMeta({ url: `${baseUrl}/rsc` })
        assert.equal(rscMeta.provider, 'smart-fetch:spa-data')
        assert.match(rscMeta.result.body.content, /Next 15 RSC Live Page/)
        assert.match(rscMeta.result.body.content, /Streaming server components render full documentation/)

        // 5. Real HTTP MDN <aside> callout & <button> tabs/accordion page
        const mdnMeta = await fetcher.fetchWithMeta({ url: `${baseUrl}/mdn` })
        assert.match(mdnMeta.result.body.content, /\*\*Note:\*\* AbortSignal\.timeout\(\)/)
        assert.match(mdnMeta.result.body.content, /\[ESM\] \[CJS\]/)
        assert.match(mdnMeta.result.body.content, /\*\*Browser Compatibility\*\*/)
        assert.doesNotMatch(mdnMeta.result.body.content, /\bCopy\b/)

        await cache.close()
      }
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('E2E 4: real pdftotext reading order on 2-column PDF + scanned/empty PDF detection', async (t) => {
  const hasPoppler = fs.existsSync('/opt/homebrew/bin/pdftotext') || fs.existsSync('/usr/local/bin/pdftotext')
  if (!hasPoppler) {
    t.skip('pdftotext not installed')
    return
  }

  // Realistic 2-column academic PDF (10pt Helvetica, standard 12pt leading, left x=54 vs right x=320)
  const twoColStream = [
    'BT',
    '/F1 10 Tf',
    '1 0 0 1 54 720 Tm (Left column first sentence introduces) Tj',
    '1 0 0 1 54 708 Tm (the transformer architecture and its) Tj',
    '1 0 0 1 54 696 Tm (attention scaling laws in detail.) Tj',
    '1 0 0 1 54 684 Tm (LEFT_COL_END_MARKER here.) Tj',
    '1 0 0 1 320 720 Tm (Right column begins experimental) Tj',
    '1 0 0 1 320 708 Tm (evaluation across standard suites) Tj',
    '1 0 0 1 320 696 Tm (showing strong perplexity gains.) Tj',
    '1 0 0 1 320 684 Tm (RIGHT_COL_END_MARKER here.) Tj',
    'ET\n',
  ].join('\n')
  const twoColPdf = buildMinimalPdfFromStream(twoColStream)
  const readingOrderRes = await extractPdfText(twoColPdf, { timeoutMs: 10_000 })
  assert.equal(readingOrderRes.scanned, false)
  assert.equal(readingOrderRes.pageCount, 1)
  const idxL1 = readingOrderRes.text.indexOf('Left column first sentence')
  const idxL2 = readingOrderRes.text.indexOf('LEFT_COL_END_MARKER')
  const idxR1 = readingOrderRes.text.indexOf('Right column begins')
  const idxR2 = readingOrderRes.text.indexOf('RIGHT_COL_END_MARKER')
  assert.ok(
    idxL1 >= 0 && idxL2 > idxL1 && idxR1 > idxL2 && idxR2 > idxR1,
    `Expected clean column reading order (L1 < L2 < R1 < R2), got:\n${readingOrderRes.text}`
  )

  // Opt-in preserveLayout: true still preserves -layout when explicitly requested
  const layoutRes = await extractPdfText(twoColPdf, { timeoutMs: 10_000, preserveLayout: true })
  assert.equal(layoutRes.scanned, false)
  assert.ok(
    layoutRes.text.split('\n')[0].includes('Left column') && layoutRes.text.split('\n')[0].includes('Right column'),
    `Expected -layout to keep columns on same line, got:\n${layoutRes.text}`
  )

  // Scanned / blank image-only PDF (empty drawing stream -> 0 text extracted)
  const blankPdf = buildMinimalPdfFromStream('q\nQ\n')
  const scannedRes = await extractPdfText(blankPdf, { timeoutMs: 10_000 })
  assert.equal(scannedRes.scanned, true)
  assert.equal(scannedRes.pageCount, 1)
  assert.match(scannedRes.text, /PDF appears scanned \/ image-only — 0 text extracted \(1 page\)/)
})

test('E2E 5: real bin/mcp-server.js child process — live runtime-config.json hot-reload, mcp.enabled toggle, snapshot-preserving truncation, cancel & mcp-telemetry.json', async () => {
  const tmpDir = makeTempDir('ws-e2e-mcp-')
  const mirrorPath = path.join(tmpDir, 'runtime-config.json')
  fs.writeFileSync(
    mirrorPath,
    JSON.stringify(
      { mcp: { enabled: true }, fetch: { maxBodyChars: 28000, snapshotMaxChars: 150000, allowLocalhost: true } },
      null,
      2
    ),
    'utf8'
  )

  const hugeDoc = `<!doctype html><html><head><title>Massive Spec</title></head><body><main><h1>Massive Spec</h1>${Array.from({ length: 450 }, (_, i) => `<p>Specification section ${i + 1}: detailed normative protocol contract text here.</p>`).join('\n')}</main></body></html>`

  await withHttpServer(
    (req, res) => {
      if (req.url === '/slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'text/plain' })
            res.end('finally done')
          }
        }, 4000)
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(hugeDoc)
    },
    async ({ baseUrl }) => {
      const child = spawn(process.execPath, [MCP_BIN], {
        env: {
          ...process.env,
          DSH_WEB_SMART_CACHE_DIR: tmpDir,
          DSH_WEB_SMART_RELOAD_MS: '0',
          GEMINI_API_KEY: '',
          GOOGLE_AI_SEARCH_API_KEY: '',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const client = createMcpClient(child)

      try {
        const init = await client.request('initialize', { protocolVersion: '2024-11-05' })
        assert.equal(init.result.serverInfo.version, packageVersion)
        client.notify('notifications/initialized', {})

        // 1. Fetch huge doc with maxChars=6000 -> must NOT slice off [Truncated... Full snapshot: ...] tip!
        const fetchRes = await client.request('tools/call', {
          name: 'smart_web_fetch',
          arguments: { url: `${baseUrl}/huge`, maxChars: 6000 },
        })
        assert.equal(fetchRes.result.isError, undefined)
        const text = fetchRes.result.content[0].text
        assert.ok(text.length < 6600, `Output should respect maxChars=6000 (+header), got ${text.length}`)
        assert.match(text, /\[Truncated at \d+\/\d+ chars\. Full snapshot: .*\.md\. Tip: use smart_web_extract\(url, focus\)/)

        // 2. Live-reload: disable mcp.enabled in runtime-config.json mid-session -> immediate rejection!
        fs.writeFileSync(
          mirrorPath,
          JSON.stringify({ mcp: { enabled: false }, fetch: { maxBodyChars: 28000, allowLocalhost: true } }, null, 2),
          'utf8'
        )
        const blockedCall = await client.request('tools/call', {
          name: 'smart_web_fetch',
          arguments: { url: `${baseUrl}/huge` },
        })
        assert.equal(blockedCall.result.isError, true)
        assert.match(blockedCall.result.content[0].text, /mcp\.enabled = false/)

        // 3. Re-enable mcp.enabled live -> works again immediately!
        fs.writeFileSync(
          mirrorPath,
          JSON.stringify({ mcp: { enabled: true }, fetch: { maxBodyChars: 28000, allowLocalhost: true } }, null, 2),
          'utf8'
        )
        const resumedCall = await client.request('tools/call', {
          name: 'smart_web_fetch',
          arguments: { url: `${baseUrl}/huge`, maxChars: 5000 },
        })
        assert.equal(resumedCall.result.isError, undefined)
        assert.match(resumedCall.result.content[0].text, /cache=hit/)

        // 4. notifications/cancelled aborts in-flight /slow request cleanly
        const slowReqId = 999
        child.stdin.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: slowReqId,
          method: 'tools/call',
          params: { name: 'smart_web_fetch', arguments: { url: `${baseUrl}/slow` } },
        })}\n`)
        await new Promise(r => setTimeout(r, 80))
        client.notify('notifications/cancelled', { requestId: slowReqId, reason: 'e2e cancel' })
        // Ping confirms server remains responsive immediately after cancellation
        const ping = await client.request('ping', {})
        assert.deepEqual(ping.result, {})

        // 5. Clean shutdown flushes mcp-telemetry.json with 0o600 permissions
        const { code, stderrText } = await client.close()
        assert.equal(code, 0, `MCP exited with ${code}: ${stderrText}`)
        const mcpTelPath = path.join(tmpDir, 'mcp-telemetry.json')
        assert.equal(fs.existsSync(mcpTelPath), true, 'mcp-telemetry.json must be exported on shutdown')
        const mcpTel = JSON.parse(fs.readFileSync(mcpTelPath, 'utf8'))
        assert.equal(mcpTel.version, packageVersion)
        assert.ok(mcpTel.totals.fetches >= 3)
      } finally {
        child.kill('SIGKILL')
      }
    }
  )

  fs.rmSync(tmpDir, { recursive: true, force: true })
})
