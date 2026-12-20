import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { buildKvCacheSafeInjectPlan, CloudLlmClient } from '../src/llm-client.js'
import { assertSafePublicUrl, SteelBrowserClient } from '../src/steel-client.js'
import { parseTelegramCommand, TelegramMcpClient } from '../src/telegram-mcp-client.js'
import { VaultBroker } from '../src/vault.js'

test('TelegramMcpClient: Streamable-HTTP JSON + SSE handshake, send/poll/reply, and command parsing', async () => {
  let msgSeq = 100
  const calls = []
  const inbox = [
    { id: 101, sender: 'owner', text: '/approve apr_abc123 looks good' },
    { id: 102, sender: 'owner', text: '/snooze apr_xyz 2h' },
    { id: 103, sender: 'owner', text: '/stopall urgent' },
  ]

  const mockMcp = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      calls.push(rpc.method)

      if (rpc.method === 'initialize') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': 'sess_tg_001',
        })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }))
        return
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202)
        res.end()
        return
      }
      if (rpc.method === 'tools/call') {
        const { name, arguments: args } = rpc.params
        if (name === 'send_message') {
          msgSeq += 1
          // Return SSE stream response to test Streamable-HTTP SSE parser too!
          const sse = `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: `Sent to ${args.chat_id}. message_id=${msgSeq}` }] },
          })}\n\n`
          res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess_tg_001' })
          res.end(sse)
          return
        }
        if (name === 'get_messages_after') {
          const afterId = Number(args.after_id || 0)
          const filtered = inbox.filter(m => m.id > afterId)
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess_tg_001' })
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ chat_id: args.chat_id, messages: filtered, has_more: false }) }],
            },
          }))
          return
        }
      }
      res.writeHead(400)
      res.end()
    })
  })

  await new Promise(resolve => mockMcp.listen(0, '127.0.0.1', resolve))
  const { port } = mockMcp.address()

  try {
    const client = new TelegramMcpClient({
      mode: 'cloud_mcp',
      mcpUrl: `http://127.0.0.1:${port}/mcp`,
      targetChatId: 'me',
    })

    const sent = await client.sendMessage('Hello from the cloud Dot!')
    assert.equal(sent.via, 'cloud_mcp')
    assert.equal(sent.messageId, '101')
    assert.equal(client.sessionId, 'sess_tg_001')

    const polled = await client.pollMessages({ afterId: 100 })
    assert.equal(polled.messages.length, 3)
    assert.equal(polled.nextAfterId, 103)

    assert.deepEqual(parseTelegramCommand('/approve apr_1 ok'), { type: 'approve', approvalId: 'apr_1', note: 'ok' })
    assert.deepEqual(parseTelegramCommand('/reject apr_2 no'), { type: 'reject', approvalId: 'apr_2', note: 'no' })
    assert.deepEqual(parseTelegramCommand('/snooze apr_3 2h'), { type: 'snooze', approvalId: 'apr_3', duration: '2h' })
    assert.deepEqual(parseTelegramCommand('/stopall'), { type: 'stopall', reason: 'telegram_stopall' })
    assert.deepEqual(parseTelegramCommand('/dot news-dot summarize AI news'), { type: 'dot', botId: 'news-dot', prompt: 'summarize AI news' })

    // Mode 2 Reverse-RPC via BridgeHub mock
    const fakeHub = {
      hasOnlineCapability: (cap) => cap === 'local.telegram',
      invokeLocalTool: async ({ capability, action, args }) => {
        assert.equal(capability, 'local.telegram')
        assert.equal(action, 'send_message')
        return { content: [{ type: 'text', text: `ok ${args.message} message_id=555` }] }
      },
    }
    const mode2 = new TelegramMcpClient({ mode: 'mac_bridge', bridgeHub: fakeHub })
    const sent2 = await mode2.sendMessage('Routed via Mac Bridge')
    assert.equal(sent2.via, 'mac_bridge')
    assert.equal(sent2.messageId, '555')
  } finally {
    await new Promise(resolve => mockMcp.close(resolve))
  }
})

test('SteelBrowserClient: SSRF guard, maxSessions=2 cap, and session auto-reap on timeout', async () => {
  // 1. SSRF Guard blocks loopback, RFC1918, link-local, metadata, IPv6 private, and DNS rebinding!
  const blockedUrls = [
    'http://127.0.0.1:3840/api/status',
    'http://localhost:8765/mcp',
    'http://10.0.0.1:3840/healthz',
    'http://172.16.0.10:3840/api/status',
    'http://192.168.1.1/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]:3840/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'file:///etc/passwd',
  ]
  for (const bad of blockedUrls) {
    await assert.rejects(() => assertSafePublicUrl(bad, { dnsLookup: null }), /Blocked|Invalid/)
  }

  // DNS rebinding check
  await assert.rejects(
    () => assertSafePublicUrl('https://evil-rebind.example', { dnsLookup: async () => [{ address: '127.0.0.1' }] }),
    /SSRF|Blocked DNS/,
  )

  // Public IP passes
  const safe = await assertSafePublicUrl('https://example.com/news', { dnsLookup: async () => [{ address: '93.184.216.34' }] })
  assert.equal(safe, 'https://example.com/news')

  // 2. maxSessions = 2 enforcement + timeout auto-reap
  let seq = 0
  const released = []
  const steel = new SteelBrowserClient({
    baseUrl: 'http://steel.mock:3000',
    maxSessions: 2,
    sessionTimeoutMs: 120,
    dnsLookup: async () => [{ address: '93.184.216.34' }],
    fetchFn: async (url) => {
      if (url.endsWith('/v1/sessions')) {
        seq += 1
        return { ok: true, json: async () => ({ id: `sess_${seq}`, websocketUrl: `ws://steel/sess_${seq}` }) }
      }
      if (url.includes('/release')) {
        const m = url.match(/sessions\/([^/]+)\/release/)
        if (m) released.push(m[1])
        return { ok: true, json: async () => ({ ok: true }) }
      }
      return { ok: true, json: async () => ({ content: { markdown: '# Public News' } }) }
    },
  })

  const s1 = await steel.createSession({ timeoutMs: 80 })
  const s2 = await steel.createSession({ timeoutMs: 80 })
  assert.equal(steel.activeSessionCount, 2)

  // 3rd concurrent session MUST be rejected!
  await assert.rejects(() => steel.createSession(), /maxSessions \(2\) reached/)

  // Wait for auto-reap timer to release both sessions automatically!
  await new Promise(r => setTimeout(r, 140))
  assert.equal(steel.activeSessionCount, 0)
  assert.ok(released.includes(s1.id))
  assert.ok(released.includes(s2.id))
})

test('CloudLlmClient: subscription_first routing, cash gate, and KV-cache-safe InjectPlan', async () => {
  const vault = new VaultBroker()
  vault.load({
    allowEnvFallback: false,
    secrets: {
      qwen_api_key: 'sk-qwen-sub-123456',
      zai_api_key: 'zai-sub-123456',
      deepseek_api_key: 'sk-deepseek-cash-123456',
    },
  })

  const calledUrls = []
  const llm = new CloudLlmClient({
    vault,
    routingPolicy: 'subscription_first',
    allowCashFallback: false,
    fetchFn: async (url) => {
      calledUrls.push(url)
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Digest ready.' } }],
          usage: { prompt_tokens: 120, completion_tokens: 30 },
        }),
      }
    },
  })

  // Cash routes excluded when allowCashFallback is false
  const eligible = llm.selectRoutes()
  assert.deepEqual(eligible.map(r => r.id), ['qwen-token-plan-individual', 'zai-54'])

  const messages = buildKvCacheSafeInjectPlan({
    frozenSystemPrompt: 'Static SOUL rules',
    recalledMemories: [
      { trustTier: 'T0_USER_EXPLICIT', compartment: 'WORK', l0Abstract: 'Confirmed axiom' },
      { trustTier: 'T2_PROPOSED', compartment: 'WORK', l0Abstract: 'Quarantined hypothesis MUST NOT APPEAR' },
    ],
    userPrompt: 'Summarize daily updates',
  })
  assert.equal(messages[0].role, 'system')
  assert.equal(messages[0].content, 'Static SOUL rules')
  const tail = messages[messages.length - 1].content
  assert.ok(tail.includes('Confirmed axiom'))
  assert.ok(!tail.includes('Quarantined hypothesis'))

  const res = await llm.complete({ messages })
  assert.equal(res.routeId, 'qwen-token-plan-individual')
  assert.equal(res.tier, 'subscription')
  assert.equal(res.costUsd, 0)
  assert.ok(calledUrls[0].includes('dashscope'))

  // With cash fallback enabled, deepseek-official appears AFTER subscription routes
  const eligibleWithCash = llm.selectRoutes({ allowCash: true })
  assert.deepEqual(eligibleWithCash.map(r => r.id), ['qwen-token-plan-individual', 'zai-54', 'deepseek-official'])
})
