import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { MacLaptopBridge, msUntilNextLocalMidnight } from '../bridge/mac-bridge.js'
import { AtcGovernor } from '../src/cloud-runner.js'
import { createDotsCloudServer } from '../src/server.js'
import { CloudStore } from '../src/store.js'
import { TelegramMcpClient } from '../src/telegram-mcp-client.js'
import { VaultBroker } from '../src/vault.js'

test('AtcGovernor: Deep Focus P0 override, L2 hourly bucket, and exponential dismiss backoff', () => {
  let fakeNow = 1_700_000_000_000
  const store = new CloudStore(':memory:')
  const atc = new AtcGovernor({
    store,
    maxL2PerHour: 2,
    baseDismissBackoffMs: 1000,
    nowFn: () => fakeNow,
  })

  // Deep Focus blocks P2 but allows P0
  atc.setDeepFocus(true)
  assert.equal(atc.evaluateInitiative({ botId: 'b1', priority: 'P2', requestedLevel: 'L2' }).allow, false)
  assert.equal(atc.evaluateInitiative({ botId: 'b1', priority: 'P0', requestedLevel: 'L2' }).allow, true)
  atc.setDeepFocus(false)

  // L2 token bucket allows 2/hr, blocks 3rd
  assert.equal(atc.evaluateInitiative({ botId: 'b1', priority: 'P2', requestedLevel: 'L2' }).allow, true)
  assert.equal(atc.evaluateInitiative({ botId: 'b1', priority: 'P2', requestedLevel: 'L2' }).allow, true)
  const third = atc.evaluateInitiative({ botId: 'b1', priority: 'P2', requestedLevel: 'L2' })
  assert.equal(third.allow, false)
  assert.equal(third.reason, 'l2_hourly_bucket_exhausted')

  // Advance 61 minutes -> bucket resets; test exponential dismiss backoff + auto-demote L2 -> L1 after 2 dismissals
  fakeNow += 61 * 60 * 1000
  atc.recordDismiss('b2')
  assert.equal(atc.evaluateInitiative({ botId: 'b2', priority: 'P2', requestedLevel: 'L2' }).reason, 'dismiss_backoff_active')
  fakeNow += 2000
  atc.recordDismiss('b2') // 2nd consecutive dismissal -> 2s backoff + 7d demotion to L1
  fakeNow += 3000
  const demoted = atc.evaluateInitiative({ botId: 'b2', priority: 'P2', requestedLevel: 'L2' })
  assert.equal(demoted.allow, true)
  assert.equal(demoted.level, 'L1')

  store.close()
})

test('MacLaptopBridge: direct -> SSH fallback transport, Mode 2 local.telegram Reverse-RPC, AbortSignal cancel, control HTTP & midnight scheduler', async () => {
  assert.ok(msUntilNextLocalMidnight() >= 1000 && msUntilNextLocalMidnight() <= 24 * 60 * 60 * 1000 + 2000)

  // Mock local Mac `telegram-mcp` on loopback (Mode 2)
  const localTgSent = []
  const mockLocalTg = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'local_mac_tg' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }))
        return
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202)
        res.end()
        return
      }
      if (rpc.method === 'tools/call') {
        localTgSent.push(rpc.params)
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'local_mac_tg' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: 'Sent via Mac local telegram-mcp message_id=909' }] },
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise(r => mockLocalTg.listen(0, '127.0.0.1', r))
  const localTgPort = mockLocalTg.address().port

  const BEARER = 'bridge-edge-token-123456'
  const vault = new VaultBroker()
  vault.load({ allowEnvFallback: false, secrets: { dsh_dots_auth_token: BEARER } })

  // Cloud configured for Mode 2 (`mac_bridge`) telegram-mcp!
  const cloud = createDotsCloudServer({
    vault,
    config: { telegram: { mode: 'mac_bridge' }, steel: { enabled: false } },
  })
  // Wire telegramClient explicitly with bridgeHub in Mode 2
  cloud.runner.telegramClient = new TelegramMcpClient({ mode: 'mac_bridge', bridgeHub: cloud.bridgeHub })
  const { port: cloudPort } = await cloud.listen({ host: '127.0.0.1', port: 0 })

  let cancelReceived = false
  let bridge = null

  try {
    // Configure primaryUrl as unreachable port so bridge automatically falls back to sshLocalPort (= cloudPort)!
    bridge = new MacLaptopBridge({
      nodeId: 'mac-failover-test',
      primaryUrl: 'http://127.0.0.1:1', // Unreachable -> simulates primary transport down
      sshLocalPort: cloudPort,           // Already listening -> simulates active SSH forward!
      enableSshFallback: true,
      probeTimeoutMs: 250,
      authToken: BEARER,
      localTelegramMcpUrl: `http://127.0.0.1:${localTgPort}/mcp`,
      controlPort: 0,
      heartbeatIntervalMs: 0,
      primaryReprobeIntervalMs: 0,
      syncIntervalMs: 0,
      handlers: {
        'local.slow': async (_action, _args, { signal }) => {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 5000)
            signal.addEventListener('abort', () => {
              cancelReceived = true
              clearTimeout(t)
              reject(new Error('aborted_on_mac'))
            }, { once: true })
          })
          return { done: true }
        },
      },
    })
    bridge.capabilities.push({ id: 'local.slow', healthy: true })

    await bridge.start()
    assert.equal(bridge.activeTransport, 'ssh_fallback')

    // 1. Mode 2 Telegram alert routed Cloud -> Reverse-RPC `local.telegram` -> Mac local `telegram-mcp`!
    const tgRes = await cloud.runner.sendProactiveAlert({
      botId: 'mode2-dot',
      priority: 'P1',
      level: 'L2',
      text: 'Hello via Mode 2 Reverse-RPC local.telegram!',
    })
    assert.equal(tgRes.sent, true)
    assert.equal(tgRes.via, 'mac_bridge')
    assert.equal(tgRes.messageId, '909')
    assert.equal(localTgSent.length, 1)

    // 2. AbortSignal cancellation propagation (`rpc.cancel` reaches Mac handler!)
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 40)
    await assert.rejects(() => cloud.bridgeHub.invokeLocalTool({
      capability: 'local.slow',
      action: 'wait',
      args: {},
      signal: ac.signal,
    }), /RPC_ABORTED|aborted/i)
    await new Promise(r => setTimeout(r, 40))
    assert.equal(cancelReceived, true)

    // 3. Local HTTP control server (`/status` + on-demand `POST /sync`)
    const ctrlPort = bridge._controlServer.address().port
    const stRes = await fetch(`http://127.0.0.1:${ctrlPort}/status`)
    const stJson = await stRes.json()
    assert.equal(stJson.ok, true)
    assert.equal(stJson.transport, 'ssh_fallback')

    bridge.enqueueMutation({ entityType: 'daily_task', entityId: 'ctrl_task_1', payload: { title: 'Control sync task' } })
    const syncRes = await fetch(`http://127.0.0.1:${ctrlPort}/sync`, { method: 'POST' })
    const syncJson = await syncRes.json()
    assert.equal(syncJson.ok, true)
    assert.equal(syncJson.pushed, 1)
    assert.equal(cloud.store.getDailyTask('ctrl_task_1')?.title, 'Control sync task')

    // 4. Outbox jittered failure backoff + wake retry reset
    bridge.enqueueMutation({ entityType: 'daily_task', entityId: 'retry_task_1', payload: { title: 'Retry me' } })
    const readyBefore = bridge.outbox.getReady(10, Date.now())
    bridge.outbox.recordFailure([readyBefore[0].idempotencyKey], 'network_down', Date.now(), () => 0.5)
    assert.equal(bridge.outbox.getReady(10, Date.now()).length, 0) // Deferred by backoff!
    bridge.outbox.resetRetries()
    assert.equal(bridge.outbox.getReady(10, Date.now()).length, 1) // Immediately ready on wake!
  } finally {
    if (bridge) await bridge.stop().catch(() => {})
    await cloud.close({ timeoutMs: 500 }).catch(() => {})
    await new Promise(r => mockLocalTg.close(r))
  }
})

test('scripts/sync-vault-to-cloud.mjs --dry-run prints ONLY key names, NEVER secret values', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-sync-cli-'))
  const credFile = path.join(tmpDir, '.credentials.yaml')
  try {
    fs.writeFileSync(credFile, `
records:
  llm-pi-ai/qwen:
    kind: api-key
    apiKey: "SUPER_SECRET_QWEN_VALUE_DO_NOT_PRINT"
  llm-pi-ai/codex:
    kind: grant
    refresh_token: "SUPER_SECRET_CODEX_MAC_ONLY"
`, 'utf8')

    const out = execFileSync(
      process.execPath,
      [path.resolve('scripts/sync-vault-to-cloud.mjs'), '--dry-run', '--input', credFile],
      { cwd: path.resolve('.'), encoding: 'utf8' },
    )
    assert.ok(!out.includes('SUPER_SECRET_QWEN_VALUE_DO_NOT_PRINT'))
    assert.ok(!out.includes('SUPER_SECRET_CODEX_MAC_ONLY'))
    const parsed = JSON.parse(out)
    assert.ok(parsed.allowedKeys.includes('qwen_api_key'))
    assert.ok(parsed.blockedKeys.some(b => b.key === 'codex_oauth'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
