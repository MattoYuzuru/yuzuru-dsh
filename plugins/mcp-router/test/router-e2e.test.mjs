import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { normalizeRouterConfig, parseConfigText, resolveHeadersCommand } from '../core/config.js'
import {
  createRouterEngine,
  estimateToolsTokens,
  ROUTER_TOOLS,
  startControlServer,
  startStdioRouterServer,
} from '../core/router-server.js'
import { validateArguments } from '../core/validator.js'
import { buildMigratedCordisPatch, buildRouterConfigFromCordis } from '../scripts/migrate-from-cordis.mjs'

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII='

function makeTempDir(prefix = 'mcp-router-e2e-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeMockStdioServer(dir) {
  const scriptPath = path.join(dir, 'mock-stdio-mcp.mjs')
  const code = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let callCount = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'mock-stdio', version: '1.0.0' },
        instructions: 'MOCK STDIO INSTRUCTIONS: Always specify ticker in uppercase.',
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return;
  }
  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'invest_get_quote',
            description: 'Fetch live market quote for a ticker symbol.',
            inputSchema: {
              type: 'object',
              properties: {
                ticker: { type: 'string', minLength: 1, title: 'Ticker Symbol' },
                delayMs: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }], default: null },
              },
              required: ['ticker'],
              additionalProperties: false,
            },
          },
        ],
      },
    });
    return;
  }
  if (method === 'resources/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          { uri: 'memo://market-status', name: 'Market Status', mimeType: 'text/plain' },
        ],
      },
    });
    return;
  }
  if (method === 'resources/read') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        contents: [{ uri: params.uri, mimeType: 'text/plain', text: 'OPEN' }],
      },
    });
    return;
  }
  if (method === 'tools/call') {
    callCount++;
    const delayMs = Number(params?.arguments?.delayMs ?? 0);
    const finish = () => {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            { type: 'text', text: JSON.stringify({ ticker: params.arguments.ticker, price: 312.5, pid: process.pid, callCount }) },
          ],
          structuredContent: { ticker: params.arguments.ticker, price: 312.5 },
        },
      });
    };
    if (delayMs > 0) setTimeout(finish, delayMs);
    else finish();
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
});
`
  fs.writeFileSync(scriptPath, code, 'utf8')
  return scriptPath
}

function writeMockHeadersScript(dir) {
  const scriptPath = path.join(dir, 'headers-helper.mjs')
  const code = `process.stdout.write(JSON.stringify({ Authorization: 'Token dynamic-secret-42', 'X-Helper': 'execFileSync-ok' }));`
  fs.writeFileSync(scriptPath, code, 'utf8')
  return scriptPath
}

async function startMockStreamableHttpServer() {
  let sessionCounter = 0
  let activeSessionId = null
  let expireNextCall = false
  let seenAuthHeader = null
  let initCount = 0

  const server = http.createServer((req, res) => {
    if (req.method === 'DELETE') {
      activeSessionId = null
      res.writeHead(204)
      res.end()
      return
    }
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seenAuthHeader = req.headers.authorization || null
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))

      if (body.method === 'initialize') {
        initCount++
        activeSessionId = `sess-${++sessionCounter}`
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': activeSessionId,
        })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-http-mcp', version: '1.0.0' },
              instructions: 'MOCK HTTP INSTRUCTIONS: Screenshots return raw PNG blocks.',
            },
          }),
        )
        return
      }

      if (body.method === 'notifications/initialized') {
        res.writeHead(202, { 'mcp-session-id': activeSessionId || '' })
        res.end()
        return
      }

      // Simulate expired session -> HTTP 404 once!
      const providedSession = req.headers['mcp-session-id']
      if (expireNextCall || !providedSession || providedSession !== activeSessionId) {
        expireNextCall = false
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Session not found or expired' }))
        return
      }

      if (body.method === 'tools/list') {
        // Respond via SSE (text/event-stream) to prove streaming SSE parsing works!
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'mcp-session-id': activeSessionId,
        })
        const toolsPayload = {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'get_screenshot',
                description: 'Capture a PNG screenshot of a design node.',
                inputSchema: {
                  type: 'object',
                  properties: {
                    nodeId: { type: 'string' },
                    format: { type: 'string', enum: ['png', 'webp'] },
                  },
                  required: ['nodeId'],
                  additionalProperties: false,
                },
              },
            ],
          },
        }
        res.write(`: keepalive\n\n`)
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`)
        res.write(`event: message\ndata: ${JSON.stringify(toolsPayload)}\n\n`)
        res.end()
        return
      }

      if (body.method === 'tools/call') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'mcp-session-id': activeSessionId,
        })
        const callPayload = {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [
              { type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' },
              { type: 'text', text: `Captured ${body.params.arguments.nodeId} on ${activeSessionId}` },
            ],
            structuredContent: {
              nodeId: body.params.arguments.nodeId,
              session: activeSessionId,
            },
          },
        }
        res.write(`event: message\ndata: ${JSON.stringify(callPayload)}\n\n`)
        res.end()
        return
      }

      res.writeHead(400)
      res.end()
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    expireNext: () => {
      expireNextCall = true
    },
    getStats: () => ({ initCount, activeSessionId, seenAuthHeader }),
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('HARD TOKEN GATE: static 3-tool surface stays strictly <= 900 tokens under DSH dsh-token-meter formula', () => {
  const rawTokens = estimateToolsTokens(ROUTER_TOOLS)
  // Also simulate DSH `dsh-mcp-client` prefixing (`mcp__mcp__<name>`, `parameters` key)
  const dshProjectedTools = ROUTER_TOOLS.map((t) => ({
    name: `mcp__mcp__${t.name}`,
    description: t.description,
    parameters: t.inputSchema,
  }))
  const dshTokens = estimateToolsTokens(dshProjectedTools)

  assert.equal(ROUTER_TOOLS.length, 3)
  assert.ok(rawTokens <= 900, `Raw static MCP router tools exceeded 900 token gate: ${rawTokens}`)
  assert.ok(dshTokens <= 900, `DSH-projected static tools exceeded 900 token gate: ${dshTokens}`)
})

test('router E2E: stdio + streamable-http SSE + image passthrough + 404 session retry + validation self-correction + idle reaper + control server', async () => {
  const tmpDir = makeTempDir()
  const mockStdioScript = writeMockStdioServer(tmpDir)
  const headersScript = writeMockHeadersScript(tmpDir)
  const httpMock = await startMockStreamableHttpServer()
  const cachePath = path.join(tmpDir, 'schemas.json')
  const controlPath = path.join(tmpDir, 'control.json')

  const config = normalizeRouterConfig({
    cachePath,
    controlPath,
    idleTtlMs: 220,
    servers: {
      quotes: {
        transport: 'stdio',
        command: process.execPath,
        args: [mockStdioScript],
        description: 'Live market quotes',
        category: 'finance',
        tags: ['tinvest', 'stocks'],
        idleTtlMs: 220,
      },
      design: {
        transport: 'streamable-http',
        url: httpMock.url,
        headersCommand: [process.execPath, headersScript],
        headersCommandTimeoutMs: 5000,
        description: 'Design screenshots over Streamable HTTP SSE',
        category: 'design',
        tags: ['figma', 'screenshot'],
      },
    },
  })

  const engine = createRouterEngine(config, {
    logger: () => {},
    reaperIntervalMs: 60,
  })
  const control = await startControlServer(engine, { port: 0, controlPath })

  try {
    // 1. Cold boot spawns ZERO stdio children!
    assert.equal(engine.pool.connections.size, 0, 'Cold boot must spawn 0 stdio upstreams')

    // 2. Refresh cache populates disk atomically from both stdio + Streamable-HTTP SSE
    const refreshRes = await engine.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'catalog', arguments: { refresh: true } },
    })
    assert.equal(refreshRes.result.isError, undefined)
    const catalogData = JSON.parse(refreshRes.result.content[0].text)
    assert.equal(catalogData.refresh.quotes.ok, true)
    assert.equal(catalogData.refresh.design.ok, true)
    assert.equal(fs.existsSync(cachePath), true)
    assert.equal(httpMock.getStats().seenAuthHeader, 'Token dynamic-secret-42')

    // 3. Search returns compact schema AND lazy server instructions ONLY for matched server
    const searchRes = await engine.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'search_tools', arguments: { query: 'фигма скриншот' } },
    })
    const searchPayload = JSON.parse(searchRes.result.content[0].text)
    assert.equal(searchPayload.results[0].server, 'design')
    assert.equal(searchPayload.results[0].tool, 'get_screenshot')
    assert.equal(
      searchPayload.serverInstructions.design,
      'MOCK HTTP INSTRUCTIONS: Screenshots return raw PNG blocks.',
    )
    assert.equal(searchPayload.serverInstructions.quotes, undefined)

    // 4. Local argument validation catches missing required field & invalid enum BEFORE hitting upstream,
    //    and returns compact schema for 1-turn self-correction!
    const badCallRes = await engine.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'call',
        arguments: { server: 'design', tool: 'get_screenshot', arguments: { format: 'bmp' } },
      },
    })
    assert.equal(badCallRes.result.isError, true)
    const errPayload = JSON.parse(badCallRes.result.content[0].text)
    assert.equal(errPayload.error, 'VALIDATION_ERROR')
    assert.ok(errPayload.issues.some((i) => i.path === '$.nodeId'))
    assert.ok(errPayload.issues.some((i) => i.path === '$.format'))
    assert.deepEqual(errPayload.inputSchema.required, ['nodeId'])

    // 5. Force HTTP 404 expired session -> router transparently reinitializes & returns verbatim multimodal image!
    httpMock.expireNext()
    const imgRes = await engine.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'call',
        arguments: { server: 'design', tool: 'get_screenshot', arguments: { nodeId: '12:34', format: 'png' } },
      },
    })
    assert.equal(imgRes.result.isError, undefined)
    assert.equal(httpMock.getStats().initCount, 2, 'Expected transparent re-init after HTTP 404')
    assert.equal(imgRes.result.content[0].type, 'image')
    assert.equal(imgRes.result.content[0].mimeType, 'image/png')
    assert.equal(imgRes.result.content[0].data, PNG_1X1_BASE64)
    assert.deepEqual(imgRes.result.structuredContent, { nodeId: '12:34', session: 'sess-2' })

    // 6. Resources forwarding works transparently
    const listRes = await engine.handleMessage({ jsonrpc: '2.0', id: 5, method: 'resources/list', params: {} })
    assert.equal(listRes.result.resources.length, 1)
    const readRes = await engine.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'resources/read',
      params: { uri: listRes.result.resources[0].uri },
    })
    assert.equal(readRes.result.contents[0].text, 'OPEN')

    // 7. Stdio idle reaper NEVER reaps an active in-flight call, then reaps once idle past TTL!
    const slowCallPromise = engine.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'call',
        arguments: { server: 'quotes', tool: 'invest_get_quote', arguments: { ticker: 'SBER', delayMs: 320 } },
      },
    })
    await new Promise((r) => setTimeout(r, 140))
    const reapedDuringFlight = await engine.pool.reapIdleNow(Date.now() + 10_000)
    assert.deepEqual(reapedDuringFlight, [], 'In-flight stdio call must NEVER be reaped')
    const slowCallRes = await slowCallPromise
    assert.equal(slowCallRes.result.isError, undefined)
    assert.equal(slowCallRes.result.structuredContent.ticker, 'SBER')

    // Now wait past idleTtlMs (220ms) and verify automatic reaping!
    await new Promise((r) => setTimeout(r, 340))
    assert.equal(engine.pool.connections.has('quotes'), false, 'Idle stdio child should be reaped after TTL')

    // 8. Authenticated loopback control server (`/health` and `/prewarm`)
    const unauth = await fetch(`${control.url}/health`)
    assert.equal(unauth.status, 401)

    const health = await fetch(`${control.url}/health`, {
      headers: { authorization: `Bearer ${control.token}` },
    })
    assert.equal(health.status, 200)
    const healthJson = await health.json()
    assert.equal(healthJson.ok, true)
    assert.equal(healthJson.cachedTools, 2)

    const prewarmRes = await fetch(`${control.url}/prewarm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${control.token}`,
      },
      body: JSON.stringify({ servers: ['quotes', 'nonexistent'] }),
    })
    assert.equal(prewarmRes.status, 202)
    const prewarmJson = await prewarmRes.json()
    assert.deepEqual(prewarmJson.queued, ['quotes'])
    assert.deepEqual(prewarmJson.ignored, ['nonexistent'])

    // Wait briefly for background prewarm to bring quotes online
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(engine.pool.connections.has('quotes'), true, 'Prewarm should connect stdio server in background')

    // 9. Verify framing over stdio streams (stdout strictly valid JSON-RPC lines!)
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const stdioLines = []
    stdout.setEncoding('utf8')
    stdout.on('data', (chunk) => {
      for (const l of chunk.split('\n')) {
        if (l.trim()) stdioLines.push(JSON.parse(l))
      }
    })
    const srv = startStdioRouterServer(engine, { stdin, stdout, stderr })
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' })}\n`)
    stdin.end()
    await srv.done
    assert.equal(stdioLines.length, 2)
    assert.equal(stdioLines[0].id, 99)
    assert.ok(stdioLines[0].result.instructions.includes('quotes'))
    assert.equal(stdioLines[1].result.tools.length, 3)

    // 10. Verify clean dispose finishes in <1s
    const disposeStart = Date.now()
    await control.close()
    await engine.dispose()
    const disposeElapsed = Date.now() - disposeStart
    assert.ok(disposeElapsed < 1000, `dispose() took ${disposeElapsed}ms, expected <1000ms`)
    assert.equal(fs.existsSync(controlPath), false, 'control.json should be cleaned up on close')
  } finally {
    await control.close().catch(() => {})
    await engine.dispose().catch(() => {})
    await httpMock.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('migrate-from-cordis safely parses real snapshot cordis.patch.yml and YAML config subset', async (t) => {
  const snapshotPath = process.env.DSH_MIGRATE_SNAPSHOT || ''
  if (!snapshotPath || !fs.existsSync(snapshotPath)) return t.skip('DSH_MIGRATE_SNAPSHOT not set')
  const rawYaml = fs.readFileSync(snapshotPath, 'utf8')
  const { routerConfig, migratedCount, enabledCount } = buildRouterConfigFromCordis(rawYaml)

  assert.equal(migratedCount, 15)
  assert.equal(enabledCount, 14)
  assert.equal(routerConfig.servers.agenttransfer.disabled, true)
  assert.ok(Array.isArray(routerConfig.servers.siyuan.headersCommand))
  assert.equal(routerConfig.servers.siyuan.transport, 'streamable-http')
  assert.equal(routerConfig.servers.telegram.url, 'http://127.0.0.1:8765/mcp')
  assert.equal(typeof routerConfig.servers['video-evidence'].cwd, 'string')
  assert.deepEqual(routerConfig.servers['tinvest-prod'].args, ['prod'])

  // Ensure normalized config validates cleanly
  const normalized = normalizeRouterConfig(routerConfig)
  assert.equal(Object.keys(normalized.servers).length, 15)

  // Preview patch replaces all 15 MCP blocks and adds gpt-6.3-astra compat flags
  const { patchedYaml, removedMcpBlocks, addedAstraCompat } = buildMigratedCordisPatch(rawYaml)
  assert.equal(removedMcpBlocks, 15)
  assert.equal(addedAstraCompat, true)
  assert.ok(patchedYaml.includes('serverName: mcp'))
  assert.ok(patchedYaml.includes('toolLoading: eager'))
  assert.ok(patchedYaml.includes('supportsAdditionalTools: true'))
  assert.ok(patchedYaml.includes("name: '@local/dsh-mcp-router'"))

  // Also test YAML parsing directly via core/config.js
  const yamlSample = `
version: 1
idleTtlMs: 300000
servers:
  demo:
    transport: stdio
    command: /usr/bin/env
    args:
      - node
      - server.js
    tags: [demo, test]
`
  const parsedYaml = await parseConfigText(yamlSample, 'mcp-router.yml')
  assert.equal(parsedYaml.idleTtlMs, 300000)
  assert.equal(parsedYaml.servers.demo.command, '/usr/bin/env')
  assert.deepEqual(parsedYaml.servers.demo.args, ['node', 'server.js'])
  assert.deepEqual(parsedYaml.servers.demo.tags, ['demo', 'test'])
})

test('CLI subprocess E2E: --refresh-cache + live stdio bin/mcp-router.js + validator nullable $ref + headersCommand no-shell + manifest checks', async () => {
  const tmpDir = makeTempDir('mcp-router-cli-')
  const mockStdioScript = writeMockStdioServer(tmpDir)
  const configPath = path.join(tmpDir, 'mcp-router.json')
  const cachePath = path.join(tmpDir, 'schemas.json')
  const binPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'mcp-router.js')

  fs.writeFileSync(
    configPath,
    JSON.stringify({
      version: 1,
      cachePath,
      servers: {
        quotes: {
          transport: 'stdio',
          command: process.execPath,
          args: [mockStdioScript],
          description: 'Mock quotes server',
          category: 'finance',
          tags: ['tinvest'],
        },
      },
    }),
    'utf8',
  )

  try {
    // 1. Run `--refresh-cache` CLI mode: writes atomic disk cache and emits nothing to stdout
    const refreshProc = spawnSync(
      process.execPath,
      [binPath, '--config', configPath, '--cache', cachePath, '--refresh-cache'],
      { encoding: 'utf8', timeout: 10_000 },
    )
    assert.equal(refreshProc.status, 0, `refresh-cache failed: ${refreshProc.stderr}`)
    assert.equal(refreshProc.stdout.trim(), '', 'refresh-cache must keep stdout clean')
    assert.equal(fs.existsSync(cachePath), true)
    const cachedJson = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
    assert.equal(cachedJson.servers.quotes.tools.length, 1)

    // 2. Spawn real `bin/mcp-router.js` stdio gateway process and speak JSON-RPC 2.0 over OS pipes
    const child = spawn(
      process.execPath,
      [binPath, '--config', configPath, '--cache', cachePath, '--no-control-server'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )

    const received = []
    let stdoutBuf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk
      let nl
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim()
        stdoutBuf = stdoutBuf.slice(nl + 1)
        if (line) received.push(JSON.parse(line))
      }
    })

    const waitForCount = async (n, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs
      while (received.length < n && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
    }

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'call', arguments: { server: 'quotes', tool: 'invest_get_quote', arguments: { ticker: 'YNDX', delayMs: null } } } })}\n`)

    await waitForCount(3)
    assert.equal(received.length, 3)
    assert.equal(received[0].result.serverInfo.name, 'dsh-mcp-router')
    assert.equal(received[1].result.tools.length, 3)
    assert.equal(received[2].result.structuredContent.ticker, 'YNDX')

    const exitPromise = new Promise((resolve) => child.once('exit', (code) => resolve(code)))
    child.stdin.end()
    const exitCode = await exitPromise
    assert.equal(exitCode, 0)

    // 3. Validator accepts null on nullable $ref & rejects non-matching $ref
    const refSchema = {
      type: 'object',
      properties: {
        optNode: { $ref: '#/$defs/Node', nullable: true },
      },
      $defs: {
        Node: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      },
    }
    assert.equal(validateArguments({ optNode: null }, refSchema).valid, true)
    assert.equal(validateArguments({ optNode: { id: 'a' } }, refSchema).valid, true)
    assert.equal(validateArguments({ optNode: {} }, refSchema).valid, false)

    // 4. headersCommand NEVER invokes a shell (shell metacharacters fail cleanly)
    assert.throws(() => resolveHeadersCommand('/bin/echo "{\\"a\\":\\"b\\"}"; echo pwned'))

    // 5. Package manifest invariants (zero runtime dependencies, valid exports & engines)
    const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'))
    assert.equal(pkg.name, '@local/dsh-mcp-router')
    assert.equal(pkg.dependencies, undefined, 'must have zero external runtime dependencies')
    assert.equal(pkg.engines.dsh, '^0.3.0-rc.1')
    assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
    for (const target of Object.values(pkg.exports)) {
      assert.equal(fs.existsSync(path.join(pkgRoot, target)), true, `Missing export target: ${target}`)
    }
    assert.equal(fs.existsSync(path.join(pkgRoot, pkg.bin['dsh-mcp-router'])), true)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
