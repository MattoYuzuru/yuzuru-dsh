import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createTelegramLoopbackForwarder, MacLaptopBridge } from '../bridge/mac-bridge.js'
import { signEd25519Request, signHmacRequest } from '../src/auth.js'
import { CloudLlmClient } from '../src/llm-client.js'
import { createDotsCloudServer } from '../src/server.js'
import { SteelBrowserClient } from '../src/steel-client.js'
import { TRUST_TIERS } from '../src/store.js'
import { TelegramMcpClient } from '../src/telegram-mcp-client.js'
import { VaultBroker } from '../src/vault.js'
import { connectWebSocket } from '../src/ws.js'

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex')

test('Full E2E: self-hosted cloud Dot Brain + Mock Telegram MCP + Mock Steel + Real Mac Bridge over loopback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-e2e-'))
  const cloudDbPath = path.join(tmpDir, 'cloud-brain.sqlite')
  const bridgeDbPath = path.join(tmpDir, 'mac-outbox.sqlite')

  // Generate real Ed25519 keypair + bearer + HMAC secrets for auth tests
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' })
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const BEARER = 'dots-e2e-bearer-secret-999999'
  const HMAC_SECRET = 'dots-e2e-hmac-secret-888888'

  // 1. Mock Streamable-HTTP `telegram-mcp` server
  let tgMsgId = 200
  const tgSent = []
  const tgReplies = []
  const tgInbox = []

  const mockTelegram = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'tg_e2e_sess' })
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
          tgMsgId += 1
          tgSent.push({ id: tgMsgId, chatId: args.chat_id, message: args.message })
          tgInbox.push({ id: tgMsgId, sender: 'me', text: args.message })
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'tg_e2e_sess' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: `Sent message_id=${tgMsgId}` }] } }))
          return
        }
        if (name === 'reply_to_message') {
          tgMsgId += 1
          tgReplies.push({ id: tgMsgId, replyTo: args.message_id, text: args.text })
          tgInbox.push({ id: tgMsgId, sender: 'me', text: args.text })
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'tg_e2e_sess' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: `Replied message_id=${tgMsgId}` }] } }))
          return
        }
        if (name === 'get_messages_after') {
          const afterId = Number(args.after_id || 0)
          const msgs = tgInbox.filter(m => m.id > afterId)
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'tg_e2e_sess' })
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ chat_id: args.chat_id, messages: msgs, has_more: false }) }] },
          }))
          return
        }
      }
      res.writeHead(404)
      res.end()
    })
  })

  // 2. Mock Steel Browser server
  let steelSeq = 0
  let steelActive = 0
  const mockSteel = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      if (req.url === '/v1/sessions') {
        steelSeq += 1
        steelActive += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: `st_${steelSeq}`, websocketUrl: `ws://127.0.0.1/st_${steelSeq}` }))
        return
      }
      if (req.url === '/v1/scrape') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ content: { markdown: `# Scraped from ${body.url}\nRelease v2.0 live!` } }))
        return
      }
      if (req.url?.includes('/release')) {
        steelActive = Math.max(0, steelActive - 1)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })

  // 3. Mock Subscription-First LLM server
  const mockLlm = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { content: 'Release v2.0 is live; recommend approving changelog draft.' } }],
        usage: { prompt_tokens: 180, completion_tokens: 24 },
      }))
    })
  })

  await Promise.all([
    new Promise(r => mockTelegram.listen(0, '127.0.0.1', r)),
    new Promise(r => mockSteel.listen(0, '127.0.0.1', r)),
    new Promise(r => mockLlm.listen(0, '127.0.0.1', r)),
  ])
  const tgPort = mockTelegram.address().port
  const steelPort = mockSteel.address().port
  const llmPort = mockLlm.address().port

  // 4. Start real `dsh-dots-cloud` server
  const vault = new VaultBroker()
  vault.load({
    allowEnvFallback: false,
    secrets: {
      dsh_dots_auth_token: BEARER,
      dsh_dots_hmac_secret: HMAC_SECRET,
      dsh_dots_bridge_pubkey: pubPem,
      qwen_api_key: 'sk-qwen-e2e-sub-key-123456',
    },
  })

  const steelClient = new SteelBrowserClient({
    baseUrl: `http://127.0.0.1:${steelPort}`,
    maxSessions: 2,
    dnsLookup: async () => [{ address: '93.184.216.34' }],
    // Deterministic redirect probe (no external network in tests).
    redirectProbeFetch: async () => ({ status: 200, headers: new Headers(), body: null }),
  })
  const llmClient = new CloudLlmClient({
    vault,
    routingPolicy: 'subscription_first',
    allowCashFallback: false,
    routes: [{
      id: 'qwen-token-plan-individual',
      tier: 'subscription',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${llmPort}/v1`,
      model: 'qwen3-coder-plus',
      vaultKey: 'qwen_api_key',
      priority: 1,
    }],
  })
  const telegramClient = new TelegramMcpClient({
    mode: 'cloud_mcp',
    mcpUrl: `http://127.0.0.1:${tgPort}/mcp`,
    targetChatId: 'me',
  })

  const cloud = createDotsCloudServer({
    dbPath: cloudDbPath,
    vault,
    steelClient,
    llmClient,
    telegramClient,
  })
  const { port: cloudPort } = await cloud.listen({ host: '127.0.0.1', port: 0 })
  const baseUrl = `http://127.0.0.1:${cloudPort}`

  let macBridge = null
  let tgForwarder = null

  try {
    // ---- STEP 1: Auth Enforcement (Bearer, HMAC-SHA256, Ed25519, WS 401, cache-control: no-store) ----
    const healthRes = await fetch(`${baseUrl}/healthz`)
    assert.equal(healthRes.status, 200)
    assert.equal(healthRes.headers.get('cache-control'), 'no-store')

    const unauthRes = await fetch(`${baseUrl}/api/status`)
    assert.equal(unauthRes.status, 401)

    const badBearer = await fetch(`${baseUrl}/api/status`, { headers: { authorization: 'Bearer wrong-token' } })
    assert.equal(badBearer.status, 401)

    const okBearer = await fetch(`${baseUrl}/api/status`, { headers: { authorization: `Bearer ${BEARER}` } })
    assert.equal(okBearer.status, 200)
    assert.equal((await okBearer.json()).authMethod, 'bearer')

    const hmacHeaders = signHmacRequest({ secret: HMAC_SECRET, method: 'GET', path: '/api/status', body: '' })
    const okHmac = await fetch(`${baseUrl}/api/status`, { headers: hmacHeaders })
    assert.equal(okHmac.status, 200)
    assert.equal((await okHmac.json()).authMethod, 'hmac-sha256')

    const edHeaders = signEd25519Request({ privateKeyPem: privPem, method: 'GET', path: '/api/status', body: '' })
    const okEd = await fetch(`${baseUrl}/api/status`, { headers: edHeaders })
    assert.equal(okEd.status, 200)
    assert.equal((await okEd.json()).authMethod, 'ed25519')

    await assert.rejects(() => connectWebSocket(`ws://127.0.0.1:${cloudPort}/api/bridge/ws`), /401/)

    // ---- STEP 2: 24/7 Cloud Autonomous Mission + Steel Scrape + Telegram MCP Alert while Mac is OFFLINE ----
    const cloudMisRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${BEARER}` },
      body: JSON.stringify({
        id: 'mis_cloud_release_watch',
        botId: 'release-watcher',
        title: 'Monitor Release Feed',
        locality: 'CloudAutonomous',
        priority: 'P1',
        payload: {
          scrapeUrl: 'https://example.com/releases',
          prompt: 'Analyze the scraped release page and summarize.',
          requiresApproval: true,
          notifyTelegram: true,
        },
      }),
    })
    assert.equal(cloudMisRes.status, 200)
    const cloudMisJson = await cloudMisRes.json()
    assert.equal(cloudMisJson.outcome.status, 'waiting_approval')
    assert.equal(steelActive, 0) // Steel session cleanly reaped!
    assert.equal(tgSent.length, 1)
    assert.ok(tgSent[0].message.includes('Approval needed'))
    const approvalId = cloudMisJson.outcome.result.approvalId
    assert.ok(approvalId)

    // ---- STEP 3: User sends `/approve <id>` via Telegram -> Cloud Runner polls & approves! ----
    tgMsgId += 1
    tgInbox.push({ id: tgMsgId, sender: 'owner', text: `/approve ${approvalId} ship it` })
    const pollRes = await fetch(`${baseUrl}/api/telegram/poll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${BEARER}` },
    })
    const pollJson = await pollRes.json()
    assert.equal(pollJson.processed.length, 1)
    assert.equal(pollJson.processed[0].command, 'approve')
    assert.equal(cloud.store.getApproval(approvalId).status, 'approved')
    assert.equal(cloud.store.getMission('mis_cloud_release_watch').status, 'completed')
    assert.equal(tgReplies.length, 1)

    // Emergency `/stopall` killswitch blocks alerts, `/resume` restores!
    tgMsgId += 1
    tgInbox.push({ id: tgMsgId, sender: 'owner', text: '/stopall' })
    await cloud.runner.pollTelegramCommands()
    assert.equal(cloud.runner.atc.isStopped(), true)
    const suppressed = await cloud.runner.sendProactiveAlert({ text: 'Should not send during stopall' })
    assert.equal(suppressed.sent, false)
    assert.equal(suppressed.reason, 'emergency_stop_all')
    tgMsgId += 1
    tgInbox.push({ id: tgMsgId, sender: 'owner', text: '/resume' })
    await cloud.runner.pollTelegramCommands()
    assert.equal(cloud.runner.atc.isStopped(), false)

    // ---- STEP 4: Zero-token ProspectiveMatcher (<2ms) + Nightly Dreamer (No Taint Laundering) ----
    cloud.store.upsertProspectiveTrigger({
      id: 'pt_invoice',
      botId: 'finance-dot',
      cueSignature: 'invoice',
      compartment: 'GENERAL',
      predicate: { oneShot: true },
    })
    const obs = cloud.runner.prospective.match({ text: 'Received invoice #42 from cloud vendor', compartment: 'GENERAL' })
    assert.equal(obs.matched.length, 1)
    assert.ok(obs.elapsedMs < 50)

    const dreamReport = await cloud.runner.runNightlyDreamer({ dateKey: '2026-12-18' })
    assert.ok(dreamReport.nremProposals.length >= 1)
    // Because we scraped untrusted web content into GENERAL, NREM proposal MUST stay tainted (No Taint Laundering!)
    assert.equal(dreamReport.nremProposals[0].trustTier, TRUST_TIERS.T3_EXTERNAL_UNTRUSTED)

    // ---- STEP 5: Seed Cloud state & park TWO LocalBound missions while Mac is OFFLINE ----
    const baseSoul = '# SOUL\n## Rules\nBe crisp.\n## Hours\n09:00-21:00'
    cloud.syncEngine.push({
      nodeId: 'cloud',
      mutations: [
        {
          idempotencyKey: 'seed_soul',
          entityType: 'soul',
          entityId: 'SOUL.md',
          payload: { content: baseSoul, trustTier: TRUST_TIERS.T0_USER_EXPLICIT },
        },
        {
          idempotencyKey: 'seed_mem_del',
          entityType: 'life_entity',
          entityId: 'mem_to_forget',
          compartment: 'PERSONAL',
          payload: { content: 'Temporary note to be forgotten' },
        },
        {
          idempotencyKey: 'seed_cancel_ent',
          entityType: 'life_entity',
          entityId: 'trip_booking',
          compartment: 'PERSONAL',
          payload: { content: 'Trip booking active' },
        },
      ],
    })

    // Park LocalBound mission #1 (valid — should run on Mac wake!)
    const park1 = await cloud.runner.dispatchMission({
      id: 'mis_local_obsidian',
      botId: 'notes-dot',
      title: 'Sync Obsidian Note',
      locality: 'LocalBound',
      requiredCapability: 'local.fs',
      priority: 'P1',
      payload: { capability: 'local.fs', action: 'write_note', args: { note: 'Release v2.0 summary' } },
    })
    assert.equal(park1.status, 'waiting_local_bridge')
    assert.equal(cloud.store.listHandoffEnvelopes('mis_local_obsidian').length, 1)

    // Park LocalBound mission #2 (will be CANCELLED before Mac wakes — Cancellation-First MUST drop it!)
    const park2 = await cloud.runner.dispatchMission({
      id: 'mis_local_cancelled',
      botId: 'travel-dot',
      title: 'Export Boarding Pass to Local Folder',
      locality: 'LocalBound',
      requiredCapability: 'local.fs',
      priority: 'P1',
      cancellationCheckQuery: 'entity:trip_booking',
      payload: { capability: 'local.fs', action: 'write_note', args: { note: 'Should NEVER run!' } },
    })
    assert.equal(park2.status, 'waiting_local_bridge')

    // Revoke `trip_booking` BEFORE Mac reconnects
    cloud.syncEngine.push({
      nodeId: 'telegram',
      mutations: [{
        idempotencyKey: 'revoke_trip',
        entityType: 'life_entity',
        entityId: 'trip_booking',
        compartment: 'PERSONAL',
        op: 'REVOKE',
        payload: { status: 'revoked', revokedBy: 'user:telegram' },
      }],
    })

    // ---- STEP 6: Real Mac Laptop Bridge wakes up, runs Delta Sync + Cancellation-First Flush + Reverse-RPC! ----
    let localHandlerExecutions = 0
    const executedNotes = []

    macBridge = new MacLaptopBridge({
      nodeId: 'mac-peer',
      primaryUrl: baseUrl,
      enableSshFallback: false,
      authToken: BEARER,
      ed25519PrivateKeyPem: privPem,
      dbPath: bridgeDbPath,
      allowedFsRoots: [tmpDir],
      heartbeatIntervalMs: 0,
      primaryReprobeIntervalMs: 0,
      syncIntervalMs: 0,
      handlers: {
        'local.fs': async (action, args) => {
          localHandlerExecutions += 1
          executedNotes.push({ action, args })
          return { written: true, note: args.note, executionNumber: localHandlerExecutions }
        },
      },
    })

    // Queue offline Mac mutations BEFORE connecting:
    //  a) ForgetTombstone for `mem_to_forget`
    //  b) SOUL.md T0 edit
    //  c) Mac-only `CONFIDENTIAL_NDA` item -> blocked on client outbox!
    macBridge.enqueueMutation({
      entityType: 'forget_tombstone',
      entityId: 'mem_to_forget',
      compartment: 'PERSONAL',
      op: 'TOMBSTONE',
      payload: { reason: 'deleted_in_obsidian' },
    })
    macBridge.enqueueMutation({
      entityType: 'soul',
      entityId: 'SOUL.md',
      payload: {
        content: '# SOUL\n## Rules\nBe crisp and direct.\n## Hours\n09:00-21:00',
        baseSha256: sha256(baseSoul),
        trustTier: TRUST_TIERS.T0_USER_EXPLICIT,
      },
    })
    const ndaAttempt = macBridge.enqueueMutation({
      entityType: 'life_entity',
      entityId: 'nda_local_secret',
      compartment: 'CONFIDENTIAL_NDA',
      payload: { content: 'Never leaves Mac!' },
    })
    assert.equal(ndaAttempt.enqueued, false)
    assert.equal(ndaAttempt.reason, 'mac_only_blocked_on_client')

    const flushDonePromise = new Promise(resolve => cloud.bridgeHub.once('flush:completed', resolve))
    await macBridge.start()
    const flushSummary = await flushDonePromise

    // Verify Delta Sync pushed Mac's offline ForgetTombstone & SOUL edit and pulled Cloud history!
    assert.equal(cloud.store.isTombstoned('mem_to_forget'), true)
    assert.ok(cloud.store.getSoulDocument('SOUL.md').content.includes('Be crisp and direct.'))
    assert.equal(macBridge.outbox.pendingCount(), 0)
    assert.ok(macBridge.outbox.listPulledChanges().length >= 1)

    // Verify Cancellation-First Flush: `mis_local_cancelled` was cancelled & NEVER ran on Mac;
    // `mis_local_obsidian` executed cleanly via Reverse-RPC!
    assert.equal(flushSummary.cancelled, 1)
    assert.equal(flushSummary.dispatched, 1)
    assert.equal(cloud.store.getMission('mis_local_cancelled').status, 'cancelled')
    assert.equal(cloud.store.getMission('mis_local_obsidian').status, 'completed')
    assert.equal(localHandlerExecutions, 1)
    assert.equal(executedNotes[0].args.note, 'Release v2.0 summary')

    // ---- STEP 7: Reverse-RPC FencingEpoch + Idempotency Ring Buffer ----
    const epoch = cloud.bridgeHub.getCurrentFencingEpoch()
    const rpc1 = await cloud.bridgeHub.invokeLocalTool({
      capability: 'local.fs',
      action: 'write_note',
      args: { note: 'Idempotent op' },
      missionId: 'mis_idem',
      stepIndex: 1,
      fencingEpoch: epoch,
      idempotencyKey: 'idem-key-001',
    })
    // Replay exact same idempotencyKey -> MUST return cached result WITHOUT executing handler again!
    const rpc2 = await cloud.bridgeHub.invokeLocalTool({
      capability: 'local.fs',
      action: 'write_note',
      args: { note: 'Idempotent op' },
      missionId: 'mis_idem',
      stepIndex: 1,
      fencingEpoch: epoch,
      idempotencyKey: 'idem-key-001',
    })
    assert.equal(localHandlerExecutions, 2) // Only ran once for `mis_idem` (total = 2)!
    assert.deepEqual(rpc1, rpc2)

    // Stale FencingEpoch MUST be rejected!
    await assert.rejects(() => cloud.bridgeHub.invokeLocalTool({
      capability: 'local.fs',
      action: 'write_note',
      args: { note: 'Stale epoch attempt' },
      fencingEpoch: epoch - 1,
      idempotencyKey: 'idem-key-stale',
    }), /STALE_FENCING_EPOCH|stale fencing_epoch/i)

    // ---- STEP 8: Mode 1 Mac Loopback Forwarder for Single Shared `telegram-mcp` Session ----
    tgForwarder = createTelegramLoopbackForwarder({
      listenHost: '127.0.0.1',
      listenPort: 0,
      getUpstream: () => ({ host: '127.0.0.1', port: tgPort }),
    })
    const fwdAddr = await tgForwarder.listen()
    const fwdClient = new TelegramMcpClient({
      mode: 'cloud_mcp',
      mcpUrl: `http://127.0.0.1:${fwdAddr.port}/mcp`,
    })
    const fwdSent = await fwdClient.sendMessage('Forwarded over single shared MTProto session!')
    assert.ok(fwdSent.messageId)

    // ---- STEP 9: `bridge.draining` prevents new RPC dispatch & parks LocalBound mission cleanly ----
    const drainingPromise = new Promise(resolve => cloud.bridgeHub.once('node:draining', resolve))
    await macBridge.beginDrain({ reason: 'mac_will_sleep' })
    await drainingPromise
    const parkedDuringDrain = await cloud.runner.dispatchMission({
      id: 'mis_during_drain',
      botId: 'notes-dot',
      title: 'Sleep-safe local task',
      locality: 'LocalBound',
      requiredCapability: 'local.fs',
      payload: { capability: 'local.fs', action: 'write_note', args: { note: 'Wait for wake' } },
    })
    assert.equal(parkedDuringDrain.status, 'waiting_local_bridge')

    // ---- STEP 10: SHA-256 Audit Chain Verification & Fast Graceful Shutdown (<2s) ----
    const auditVerify = cloud.store.verifyAuditChain()
    assert.equal(auditVerify.ok, true)
    assert.ok(auditVerify.count >= 5)

    await macBridge.stop()
    macBridge = null
    await tgForwarder.close()
    tgForwarder = null

    const shutdownStart = Date.now()
    await cloud.close({ timeoutMs: 1500 })
    const shutdownElapsed = Date.now() - shutdownStart
    assert.ok(shutdownElapsed < 2000, `Graceful shutdown took ${shutdownElapsed}ms (>= 2000ms)`)
    assert.equal(vault.get('dsh_dots_auth_token'), null) // RAM Vault zeroized!
  } finally {
    if (macBridge) await macBridge.stop().catch(() => {})
    if (tgForwarder) await tgForwarder.close().catch(() => {})
    await cloud.close({ timeoutMs: 500 }).catch(() => {})
    await Promise.all([
      new Promise(r => mockTelegram.close(r)),
      new Promise(r => mockSteel.close(r)),
      new Promise(r => mockLlm.close(r)),
    ])
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
