import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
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
  assert.equal(classifyToolRisk('tinvest-prod', 'invest_get_portfolio').mutating, false)
  assert.equal(classifyToolRisk('telegram', 'get_history').mutating, false)
  assert.equal(classifyToolRisk('github', 'list_pull_requests').mutating, false)
  assert.equal(classifyToolRisk('kubernetes', 'kubectl_get').mutating, false)
  assert.equal(classifyToolRisk('siyuan', 'sql', { stmt: 'SELECT * FROM blocks LIMIT 5' }).mutating, false)
  assert.equal(classifyToolRisk('siyuan', 'block', { action: 'get', id: '1' }).mutating, false)

  // Mutating & destructive tools
  assert.equal(classifyToolRisk('tinvest-prod', 'invest_create_order').mutating, true)
  assert.equal(classifyToolRisk('tinvest-prod', 'invest_create_order').risk, 'destructive')
  assert.equal(classifyToolRisk('tinvest-prod', 'invest_cancel_order').mutating, true)
  assert.equal(classifyToolRisk('telegram', 'send_message').mutating, true)
  assert.equal(classifyToolRisk('telegram', 'ban_user').mutating, true)
  assert.equal(classifyToolRisk('telegram', 'delete_message').mutating, true)
  assert.equal(classifyToolRisk('github', 'merge_pull_request').mutating, true)
  assert.equal(classifyToolRisk('kubernetes', 'kubectl_delete').mutating, true)
  assert.equal(classifyToolRisk('docker', 'remove_container').mutating, true)
  assert.equal(classifyToolRisk('siyuan', 'block', { action: 'delete', id: '1' }).mutating, true)
  assert.equal(classifyToolRisk('siyuan', 'sql', { stmt: 'DELETE FROM blocks' }).mutating, true)

  // Unknown tool fails closed
  assert.equal(classifyToolRisk('custom', 'mystery_op').mutating, true)
})

test('read-only, allowServers, denyServers, and denyToolPatterns enforcement via tools.guard + tools/pre-execute + post-execute filtering', async () => {
  const ctx = createMockCordisContext({ withTools: true })
  apply(ctx, { routerServerName: 'mcp' })
  assert.ok(ctx.localMcpScope, 'ctx.localMcpScope service should be registered')

  const dotAgent = { id: 'dot-digest', session: { id: 'sess-digest' } }
  const clearPolicy = ctx.localMcpScope.setAgentPolicy(dotAgent, {
    allowServers: ['telegram', 'siyuan', 'tinvest-prod'],
    denyServers: ['tinvest-prod'], // hard deny overrides allowServers!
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
    arguments: { server: 'tinvest-prod', tool: 'invest_get_portfolio', arguments: {} },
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
    arguments: { query: 'orders', server: 'tinvest-prod' },
  }
  assert.equal(ctx.checkGuards(badSearch)?.info?.code, 'MCP_SCOPE_SERVER_DENIED')

  // post-execute filters forbidden servers & write tools from search_tools output
  const postRes = await ctx.runPostExecute(
    { name: 'mcp__mcp__search_tools', agent: dotAgent, arguments: { query: 'messages' } },
    {
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            query: 'messages',
            returned: 3,
            results: [
              { server: 'telegram', tool: 'get_history' },
              { server: 'telegram', tool: 'send_message' },
              { server: 'tinvest-prod', tool: 'invest_get_portfolio' },
            ],
            serverInstructions: {
              telegram: 'TG note',
              'tinvest-prod': 'Prod note',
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
    ['telegram:get_history'],
  )
  assert.deepEqual(filteredJson.serverInstructions, { telegram: 'TG note' })

  // Empty allowServers: [] blocks every server
  const lockedEval = evaluateCall(
    { server: 'telegram', tool: 'get_history', args: {} },
    { allowServers: [], mode: 'read-write' },
  )
  assert.equal(lockedEval.decision, 'deny')
  assert.equal(lockedEval.code, 'MCP_SCOPE_SERVER_NOT_ALLOWED')

  clearPolicy()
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
    arguments: { server: 'tinvest-prod', tool: 'invest_create_order', arguments: { lots: 1 } },
  })
  assert.deepEqual(allowRes, { kind: 'allow' })
  assert.equal(approvalRequests.length, 1)
  assert.equal(approvalRequests[0].toolName, 'mcp__mcp__call')
  assert.ok(approvalRequests[0].displayReason.en.includes('tinvest-prod:invest_create_order'))
  assert.ok(approvalRequests[0].displayReason.ru.includes('tinvest-prod:invest_create_order'))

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
      { controlEndpoint: { url: `http://127.0.0.1:${port}`, token } },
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

    // Bilingual detection helper check
    const detected = detectPrewarmServers('Открой юнидро диаграмму и проверь портфель тинькофф')
    assert.ok(detected.includes('unidraw'))
    assert.ok(detected.includes('tinvest-prod'))

    runtime.dispose()
  } finally {
    await new Promise((r) => srv.close(r))
  }
})
