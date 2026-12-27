import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { apply, classifyToolRisk, createMcpScopeRuntime, detectPrewarmServers, evaluateCall } from '../index.js'

function createMockCordisContext({ withTools = true, withApproval = null } = {}) {
  const listeners = new Map()
  const guards = []
  const effects = []
  const services = new Map()

  if (withTools) {
    services.set('tools', {
      guard(fn) {
        guards.push(fn)
        return () => {
          const idx = guards.indexOf(fn)
          if (idx !== -1) guards.splice(idx, 1)
        }
      },
    })
  }
  if (withApproval) {
    services.set('approval', withApproval)
  }

  const ctx = {
    get(name) {
      return services.get(name)
    },
    provide(name, value) {
      services.set(name, value)
      ctx[name] = value
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const list = listeners.get(event)
        if (!list) return
        const idx = list.indexOf(fn)
        if (idx !== -1) list.splice(idx, 1)
      }
    },
    effect(factory) {
      const cleanup = factory()
      if (typeof cleanup === 'function') effects.push(cleanup)
    },
    async runPreExecute(exec) {
      const chain = listeners.get('tools/pre-execute') ?? []
      let idx = 0
      const next = async () => {
        if (idx < chain.length) {
          const fn = chain[idx++]
          return await fn(exec, next)
        }
        return { kind: 'allow' }
      }
      return await next()
    },
    async runPostExecute(exec, result) {
      const chain = listeners.get('tools/post-execute') ?? []
      let idx = 0
      const next = async () => {
        if (idx < chain.length) {
          const fn = chain[idx++]
          return await fn(exec, result, next)
        }
        return { kind: 'accept' }
      }
      return await next()
    },
    async runPreStep(payload) {
      const chain = listeners.get('agent/pre-step') ?? []
      let idx = 0
      const next = async () => {
        if (idx < chain.length) {
          const fn = chain[idx++]
          return await fn(payload, next)
        }
        return { kind: 'enter', messages: payload.messages }
      }
      return await next()
    },
    checkGuards(exec) {
      for (const g of guards) {
        const res = g(exec)
        if (res !== undefined) return res
      }
      return undefined
    },
    disposeEffects() {
      for (const fn of effects.splice(0).reverse()) fn()
    },
    _guards: guards,
    _listeners: listeners,
  }

  return ctx
}

test('risk classifier accurately separates read-only vs mutating/destructive tools and fails closed on unknown verbs', () => {
  // Read-only tools
  assert.equal(classifyToolRisk('finance-mock', 'invest_get_portfolio').mutating, false)
  assert.equal(classifyToolRisk('telegram', 'get_history').mutating, false)
  assert.equal(classifyToolRisk('github', 'list_pull_requests').mutating, false)
  assert.equal(classifyToolRisk('kubernetes', 'kubectl_get').mutating, false)
  assert.equal(classifyToolRisk('wiki-mock', 'sql', { stmt: 'SELECT * FROM blocks LIMIT 5' }).mutating, false)
  assert.equal(classifyToolRisk('wiki-mock', 'block', { action: 'get', id: '1' }).mutating, false)

  // Mutating & destructive tools
  assert.equal(classifyToolRisk('finance-mock', 'invest_create_order').mutating, true)
  assert.equal(classifyToolRisk('finance-mock', 'invest_create_order').risk, 'destructive')
  assert.equal(classifyToolRisk('finance-mock', 'invest_cancel_order').mutating, true)
  assert.equal(classifyToolRisk('telegram', 'send_message').mutating, true)
  assert.equal(classifyToolRisk('telegram', 'ban_user').mutating, true)
  assert.equal(classifyToolRisk('telegram', 'delete_message').mutating, true)
  assert.equal(classifyToolRisk('github', 'merge_pull_request').mutating, true)
  assert.equal(classifyToolRisk('kubernetes', 'kubectl_delete').mutating, true)
  assert.equal(classifyToolRisk('docker', 'remove_container').mutating, true)
  assert.equal(classifyToolRisk('wiki-mock', 'block', { action: 'delete', id: '1' }).mutating, true)
  assert.equal(classifyToolRisk('wiki-mock', 'sql', { stmt: 'DELETE FROM blocks' }).mutating, true)

  // Unknown tool fails closed
  assert.equal(classifyToolRisk('custom', 'mystery_op').mutating, true)
})

test('read-only, allowServers, denyServers, and denyToolPatterns enforcement via tools.guard + tools/pre-execute + post-execute filtering', async () => {
  const ctx = createMockCordisContext({ withTools: true })
  apply(ctx, { routerServerName: 'mcp' })
  assert.ok(ctx.localMcpScope, 'ctx.localMcpScope service should be registered')

  const dotAgent = { id: 'dot-digest', session: { id: 'sess-digest' } }
  const clearPolicy = ctx.localMcpScope.setAgentPolicy(dotAgent, {
    allowServers: ['telegram', 'wiki-mock', 'finance-mock'],
    denyServers: ['finance-mock'], // hard deny overrides allowServers!
    mode: 'read-only',
    denyToolPatterns: ['export_*', 'telegram:ban_*'],
  })

  // Allowed read-only call on telegram
  const okExec = {
    name: 'mcp__mcp__call',
    agent: dotAgent,
    arguments: { server: 'telegram', tool: 'get_history', arguments: { chat_id: '123' } },
  }
  assert.equal(ctx.checkGuards(okExec), undefined)
  assert.deepEqual(await ctx.runPreExecute(okExec), { kind: 'allow' })

  // Blocked write call on telegram in read-only mode
  const writeExec = {
    name: 'mcp__mcp__call',
    agent: dotAgent,
    arguments: { server: 'telegram', tool: 'send_message', arguments: { chat_id: '123', text: 'hi' } },
  }
  assert.ok(ctx.checkGuards(writeExec)?.info?.code === 'MCP_SCOPE_READ_ONLY')
  const writePre = await ctx.runPreExecute(writeExec)
  assert.equal(writePre.kind, 'deny')
  assert.equal(writePre.info.code, 'MCP_SCOPE_READ_ONLY')

  // Blocked by denyServers even though present in allowServers
  const deniedServerExec = {
    name: 'mcp__mcp__call',
    agent: dotAgent,
    arguments: { server: 'finance-mock', tool: 'invest_get_portfolio', arguments: {} },
  }
  assert.equal(ctx.checkGuards(deniedServerExec)?.info?.code, 'MCP_SCOPE_SERVER_DENIED')

  // Blocked because outside allowServers
  const unlistedExec = {
    name: 'mcp__mcp__call',
    agent: dotAgent,
    arguments: { server: 'github', tool: 'list_pull_requests', arguments: {} },
  }
  assert.equal(ctx.checkGuards(unlistedExec)?.info?.code, 'MCP_SCOPE_SERVER_NOT_ALLOWED')

  // Blocked by denyToolPatterns glob
  const globExec = {
    name: 'mcp__mcp__call',
    agent: dotAgent,
    arguments: { server: 'telegram', tool: 'export_chat_history', arguments: {} },
  }
  assert.equal(ctx.checkGuards(globExec)?.info?.code, 'MCP_SCOPE_TOOL_DENIED')

  // Explicit forbidden server in search_tools is also blocked
  const badSearch = {
    name: 'mcp__mcp__search_tools',
    agent: dotAgent,
    arguments: { query: 'orders', server: 'finance-mock' },
  }
  assert.equal(ctx.checkGuards(badSearch)?.info?.code, 'MCP_SCOPE_SERVER_DENIED')

  // Unscoped catalog({ refresh: true }) under restricted policy is denied
  const badRefresh = {
    name: 'mcp__mcp__catalog',
    agent: dotAgent,
    arguments: { refresh: true },
  }
  assert.equal(ctx.checkGuards(badRefresh)?.info?.code, 'MCP_SCOPE_REFRESH_SCOPE_REQUIRED')

  // post-execute filters forbidden servers & write tools from search_tools output,
  // while preserving polymorphic read-capable tools (`block`, `sql`) in read-only discovery!
  const postRes = await ctx.runPostExecute(
    { name: 'mcp__mcp__search_tools', agent: dotAgent, arguments: { query: 'messages' } },
    {
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            query: 'messages',
            returned: 5,
            results: [
              { server: 'telegram', tool: 'get_history' },
              { server: 'telegram', tool: 'send_message' },
              { server: 'wiki-mock', tool: 'block', description: 'Read or update blocks', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'update'] } } } },
              { server: 'wiki-mock', tool: 'document', description: 'Write-only document tool', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['delete', 'update'] } } } },
              { server: 'finance-mock', tool: 'invest_get_portfolio' },
            ],
            serverInstructions: {
              telegram: 'TG note',
              'finance-mock': 'Prod note',
            },
          }),
        },
      ],
    },
  )
  assert.equal(postRes.kind, 'accept')
  const filteredJson = JSON.parse(postRes.content[0].text)
  assert.deepEqual(
    filteredJson.results.map((r) => `${r.server}:${r.tool}`),
    ['telegram:get_history', 'wiki-mock:block'],
  )
  assert.deepEqual(filteredJson.serverInstructions, { telegram: 'TG note' })

  // Actual execution of polymorphic tool without explicit read action STILL fails closed!
  const polyCallExec = {
    name: 'mcp__mcp__call',
    agent: dotAgent,
    arguments: { server: 'wiki-mock', tool: 'block', arguments: {} },
  }
  assert.equal(ctx.checkGuards(polyCallExec)?.info?.code, 'MCP_SCOPE_READ_ONLY')

  // Empty allowServers: [] blocks every server
  const lockedEval = evaluateCall(
    { server: 'telegram', tool: 'get_history', args: {} },
    { allowServers: [], mode: 'read-write' },
  )
  assert.equal(lockedEval.decision, 'deny')
  assert.equal(lockedEval.code, 'MCP_SCOPE_SERVER_NOT_ALLOWED')

  clearPolicy()
  assert.equal(ctx.localMcpScope.getAgentPolicy(dotAgent), undefined, 'getAgentPolicy must return undefined after clear')
  ctx.disposeEffects()
  assert.equal(ctx._guards.length, 0, 'ctx.effect teardown must unregister tools.guard')
})

test('ask-writes mode invokes ctx.approval on mutating calls and auto-allows reads', async () => {
  const approvalRequests = []
  let nextOutcome = 'allowed-once'
  const mockApproval = {
    async request(req) {
      approvalRequests.push(req)
      return nextOutcome
    },
  }

  const ctx = createMockCordisContext({ withTools: true, withApproval: mockApproval })
  apply(ctx, { routerServerName: 'mcp' })
  const agent = { id: 'interactive-1', session: { id: 's-1' } }
  ctx.localMcpScope.setAgentPolicy(agent, { mode: 'ask-writes' })

  // Read-only tool does NOT prompt approval
  const readRes = await ctx.runPreExecute({
    name: 'mcp__mcp__call',
    callId: 'c-read',
    agent,
    arguments: { server: 'github', tool: 'list_pull_requests', arguments: {} },
  })
  assert.deepEqual(readRes, { kind: 'allow' })
  assert.equal(approvalRequests.length, 0)

  // Mutating tool prompts approval -> allowed-once
  nextOutcome = 'allowed-once'
  const allowRes = await ctx.runPreExecute({
    name: 'mcp__mcp__call',
    callId: 'c-write-1',
    agent,
    arguments: { server: 'finance-mock', tool: 'invest_create_order', arguments: { lots: 1 } },
  })
  assert.deepEqual(allowRes, { kind: 'allow' })
  assert.equal(approvalRequests.length, 1)
  assert.equal(approvalRequests[0].toolName, 'mcp__mcp__call')
  assert.ok(approvalRequests[0].displayReason.en.includes('finance-mock:invest_create_order'))
  assert.ok(approvalRequests[0].displayReason.ru.includes('finance-mock:invest_create_order'))

  // Mutating tool rejected by user -> deny
  nextOutcome = 'rejected'
  const rejectRes = await ctx.runPreExecute({
    name: 'mcp__mcp__call',
    callId: 'c-write-2',
    agent,
    arguments: { server: 'kubernetes', tool: 'kubectl_delete', arguments: { name: 'pod-1' } },
  })
  assert.equal(rejectRes.kind, 'deny')
  assert.equal(rejectRes.info.code, 'APPROVAL_REJECTED')

  // Mutating tool cancelled -> cancel
  nextOutcome = 'cancelled'
  const cancelRes = await ctx.runPreExecute({
    name: 'mcp__mcp__call',
    callId: 'c-write-3',
    agent,
    arguments: { server: 'github', tool: 'merge_pull_request', arguments: { pullNumber: 7 } },
  })
  assert.deepEqual(cancelRes, { kind: 'cancel' })

  // When ctx.approval is absent, returns `{ kind: 'ask' }` for DSH pipeline serviceAsk()
  const noApprovalCtx = createMockCordisContext({ withTools: true, withApproval: null })
  apply(noApprovalCtx, { routerServerName: 'mcp' })
  noApprovalCtx.localMcpScope.setAgentPolicy('s-no-app', { mode: 'ask-writes' })
  const askRes = await noApprovalCtx.runPreExecute({
    name: 'mcp__mcp__call',
    agent: { id: 's-no-app' },
    arguments: { server: 'telegram', tool: 'send_message', arguments: {} },
  })
  assert.equal(askRes.kind, 'ask')
  assert.ok(askRes.displayReason.en.includes('telegram:send_message'))

  ctx.disposeEffects()
  noApprovalCtx.disposeEffects()
})

test('Turn-1 bilingual pre-warm hook sends authenticated POST /prewarm without mutating messages or failing when services absent', async () => {
  const receivedPrewarms = []
  const token = 'test-bearer-token-123'
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      receivedPrewarms.push({
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      })
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()

  try {
    // Also verify plugin activates cleanly with NO optional services (`tools` / `approval` absent!)
    const ctx = createMockCordisContext({ withTools: false, withApproval: null })
    const runtime = createMcpScopeRuntime(
      ctx,
      { routerServerName: 'mcp', enablePrewarm: true },
      {
        controlEndpoint: { url: `http://127.0.0.1:${port}`, token },
        routerConfig: {
          servers: {
            figma: { transport: 'stdio', command: 'node' },
            telegram: { transport: 'stdio', command: 'node' },
          },
        },
      },
    )

    const agent = { id: 'chat-42', session: { id: 'chat-42' } }
    runtime.service.setAgentPolicy(agent, { denyServers: ['telegram'] })

    const originalMessages = Object.freeze([
      Object.freeze({
        role: 'user',
        content: [{ type: 'text', text: 'Проверь макет в Фигме https://figma.com/file/abc и сообщения в телеграме' }],
      }),
    ])

    const decision = await ctx.runPreStep({
      agent,
      turn: 1,
      step: 1,
      messages: originalMessages,
    })

    // Zero mutation of messages!
    assert.equal(decision.kind, 'enter')
    assert.strictEqual(decision.messages, originalMessages)

    await new Promise((r) => setTimeout(r, 80))
    assert.equal(receivedPrewarms.length, 1)
    assert.equal(receivedPrewarms[0].url, '/prewarm')
    assert.equal(receivedPrewarms[0].auth, `Bearer ${token}`)
    // Figma is pre-warmed; telegram is excluded because denied by agent policy!
    assert.deepEqual(receivedPrewarms[0].body.servers, ['figma'])

    // Turn 2 does NOT fire prewarm again
    await ctx.runPreStep({
      agent,
      turn: 2,
      step: 1,
      messages: originalMessages,
    })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(receivedPrewarms.length, 1)

    // Bilingual detection helper check with generic server configs + user tags/aliases
    const serverConfigs = {
      'board-mock': { transport: 'stdio', command: 'node', tags: ['diagram', 'whiteboard'], searchAliases: ['юнидро'], disabled: false },
      'finance-mock': { transport: 'stdio', command: 'node', tags: ['portfolio'], searchAliases: ['тинькофф'], disabled: false },
    }
    const detected = detectPrewarmServers('Открой юнидро диаграмму и проверь портфель тинькофф', null, serverConfigs)
    assert.ok(detected.includes('board-mock'))
    assert.ok(detected.includes('finance-mock'))

    runtime.dispose()
  } finally {
    await new Promise((r) => srv.close(r))
  }
})

test('localMcpScope exposes runWithPolicy, evaluateToolExecution, listConfiguredServers, live config reload, and authenticated /api/mcp-router/status', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scope-api-'))
  const configPath = path.join(tmpDir, 'mcp-router.json')
  const cachePath = path.join(tmpDir, 'schemas.json')
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      version: 1,
      cachePath,
      servers: {
        'docs-mock': {
          transport: 'stdio',
          command: '/usr/bin/env',
          args: ['SECRET_TOKEN_ARG'],
          env: { SECRET_API_KEY: 'top-secret' },
          description: 'Docs server',
          tags: ['docs'],
          readOnlyHint: true,
        },
        'http-mock': {
          transport: 'streamable-http',
          url: 'https://private.example.invalid/mcp',
          headers: { Authorization: 'Bearer super-secret' },
          headersCommand: ['/usr/bin/env', 'auth-helper'],
          description: 'HTTP server',
          tags: ['api'],
          disabled: true,
        },
      },
    }),
  )
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      servers: {
        'docs-mock': { tools: [{ name: 'search_docs', description: 'Search docs' }], resources: [] },
      },
    }),
  )

  const routes = new Map()
  const ctx = createMockCordisContext({ withTools: true })
  ctx.provide('connection', {
    fetch: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  })

  const runtime = createMcpScopeRuntime(ctx, { routerServerName: 'mcp', configPath }, { configPollIntervalMs: 120 })
  try {
    const scope = ctx.localMcpScope

    // 1. listConfiguredServers returns ONLY non-secret metadata
    const servers = scope.listConfiguredServers()
    assert.equal(servers.length, 2)
    const docsMeta = servers.find((s) => s.id === 'docs-mock')
    assert.deepEqual(docsMeta, {
      id: 'docs-mock',
      name: 'docs-mock',
      description: 'Docs server',
      tags: ['docs'],
      readOnlyHint: true,
      enabled: true,
    })
    assert.equal(JSON.stringify(servers).includes('top-secret'), false)
    assert.equal(JSON.stringify(servers).includes('super-secret'), false)
    assert.equal(JSON.stringify(servers).includes('SECRET_TOKEN_ARG'), false)

    // 2. runWithPolicy isolates AsyncLocalStorage across awaits
    const asyncVerdict = await scope.runWithPolicy({ allowServers: ['docs-mock'], mode: 'read-only' }, async () => {
      await new Promise((r) => setTimeout(r, 10))
      const insideCall = scope.evaluateCall({ server: 'http-mock', tool: 'get_data', args: {} })
      const insideExec = scope.evaluateToolExecution('mcp__mcp__call', {
        server: 'docs-mock',
        tool: 'delete_doc',
        arguments: {},
      })
      return { insideCall, insideExec }
    })
    assert.equal(asyncVerdict.insideCall.decision, 'deny')
    assert.equal(asyncVerdict.insideExec.decision, 'deny')
    assert.equal(asyncVerdict.insideExec.matchedServer, 'docs-mock')
    assert.equal(asyncVerdict.insideExec.matchedTool, 'delete_doc')

    // 3. evaluateToolExecution handles gateway tools, direct MCP tools, and non-MCP tools
    const policy = { allowServers: ['docs-mock'], mode: 'read-only' }
    assert.equal(
      scope.evaluateToolExecution('mcp__mcp__catalog', { server: 'http-mock' }, policy).decision,
      'deny',
    )
    assert.equal(
      scope.evaluateToolExecution('mcp__mcp__catalog', { refresh: true }, policy).decision,
      'deny',
    )
    assert.equal(
      scope.evaluateToolExecution('mcp__mcp__search_tools', { query: 'docs', server: 'docs-mock' }, policy).decision,
      'allow',
    )
    assert.equal(
      scope.evaluateToolExecution('mcp__docs-mock__get_page', { id: '1' }, policy).decision,
      'allow',
    )
    assert.equal(
      scope.evaluateToolExecution('docs-mock_write_page', { id: '1' }, policy).decision,
      'deny',
    )
    assert.equal(scope.evaluateToolExecution('read_file', { path: 'a.txt' }, policy).decision, 'allow')
    assert.equal(scope.evaluateToolExecution('mcp__mcp__call', {}, policy).decision, 'deny')

    // 4. Live config reload updates listConfiguredServers()
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        cachePath,
        servers: {
          'docs-mock': { transport: 'stdio', command: 'node', description: 'Updated' },
          'wiki-mock': { transport: 'stdio', command: 'node', description: 'Added live', tags: ['wiki'] },
        },
      }),
    )
    await scope.reloadRouterConfig()
    const reloadedIds = scope.listConfiguredServers().map((s) => s.id)
    assert.deepEqual(reloadedIds, ['docs-mock', 'wiki-mock'])

    // 5. Authenticated /api/mcp-router/status endpoint returns diagnostics without secrets
    ctx.checkGuards({
      name: 'mcp__mcp__call',
      agent: { id: 'blocked-agent' },
      arguments: { server: 'http-mock', tool: 'write_item', arguments: {} },
    })
    scope.setAgentPolicy('blocked-agent', { mode: 'read-only' })
    ctx.checkGuards({
      name: 'mcp__mcp__call',
      agent: { id: 'blocked-agent' },
      arguments: { server: 'docs-mock', tool: 'write_item', arguments: {} },
    })

    const statusRoute = routes.get('/api/mcp-router/status')
    assert.ok(statusRoute, 'GET /api/mcp-router/status route should be registered')
    const statusRes = await statusRoute.fetch(new Request('http://localhost/api/mcp-router/status'))
    assert.equal(statusRes.status, 200)
    const statusJson = await statusRes.json()
    assert.equal(statusJson.ok, true)
    assert.equal(statusJson.cache.toolCount, 1)
    assert.equal(statusJson.servers.length, 2)
    assert.ok(statusJson.recentBlocks.length >= 1)
    assert.equal(JSON.stringify(statusJson).includes('top-secret'), false)
    assert.equal(JSON.stringify(statusJson).includes('super-secret'), false)
  } finally {
    runtime.dispose()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
