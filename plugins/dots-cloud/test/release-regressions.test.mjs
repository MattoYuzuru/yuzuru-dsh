import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { MacLaptopBridge } from '../bridge/mac-bridge.js'
import { ensureBridgeAuth, saveBridgeAuthFileAtomic } from '../src/auth.js'
import { BridgeHub } from '../src/bridge-hub.js'
import { CloudRunner } from '../src/cloud-runner.js'
import { loadRuntimeConfig } from '../src/config.js'
import { buildKvCacheSafeInjectPlan, CloudLlmClient } from '../src/llm-client.js'
import { createDotsCloudServer } from '../src/server.js'
import {
  pinnedRedirectProbe,
  resolveSafePublicUrl,
  validateRedirectChain,
} from '../src/ssrf-guard.js'
import { CloudStore, TAINT_RANK, TRUST_TIERS } from '../src/store.js'
import { isMacOnlyCompartment, SyncEngine } from '../src/sync-engine.js'
import { VaultBroker } from '../src/vault.js'
import { connectWebSocket } from '../src/ws.js'
import { resolveInstallOptions, renderBridgePlist } from '../scripts/install-mac-bridge.mjs'
import { extractAllowlistedSecrets, parseCredentialsYaml } from '../scripts/sync-vault-to-cloud.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_DIR = path.resolve(__dirname, '..')

test('SSRF: redirect probe uses pinned validated addresses and validates each hop with one DNS lookup', async () => {
  let dnsCalls = 0
  const seen = []
  const chain = await validateRedirectChain('https://first.example/start', {
    dnsLookup: async () => {
      dnsCalls += 1
      return [{ address: '93.184.216.34', family: 4 }]
    },
    requestFn: async (ctx) => {
      seen.push(ctx)
      if (ctx.url === 'https://first.example/start') return { status: 302, location: 'https://second.example/final' }
      return { status: 200, location: null }
    },
  })
  assert.equal(chain.url, 'https://second.example/final')
  // One resolution per hop, and the request receives the already-validated IP (no second lookup).
  assert.equal(dnsCalls, 2)
  assert.equal(seen.length, 2)
  assert.equal(seen[0].addresses[0].address, '93.184.216.34')
  assert.equal(seen[1].hostname, 'second.example')

  const info = await resolveSafePublicUrl('https://public.example/', {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  })
  assert.equal(info.addresses[0].address, '93.184.216.34')
  // Pinned probe refuses private addresses outright.
  await assert.rejects(
    () => pinnedRedirectProbe({
      url: 'http://127.0.0.1:1/',
      hostname: '127.0.0.1',
      port: 1,
      isHttps: false,
      addresses: [{ address: '127.0.0.1', family: 4 }],
    }),
    err => err.code === 'SSRF_DNS_REQUIRED',
  )
})

test('Privacy compartments: separator/type variants are blocked on client and server', () => {
  const variants = [
    ['CONFIDENTIAL-NDA', {}],
    ['SECRET NO MEMORY', {}],
    ['MAC-ONLY', {}],
    ['mac.only', {}],
    ['PERSONAL', { syncPolicy: 'mac-only' }],
    ['PERSONAL', { ownerLocalOnly: 'true' }],
    ['client/CONFIDENTIAL-NDA', {}],
    ['WORK', { confidentiality: 'CONFIDENTIAL-NDA' }],
  ]
  for (const [compartment, payload] of variants) {
    assert.equal(isMacOnlyCompartment(compartment, payload), true, `${compartment} ${JSON.stringify(payload)}`)
  }
  assert.equal(isMacOnlyCompartment('WORK', { confidence: 'high' }), false)

  const store = new CloudStore(':memory:')
  const sync = new SyncEngine(store)
  const res = sync.push({
    nodeId: 'mac-peer',
    mutations: variants.map(([compartment, payload], i) => ({
      idempotencyKey: `variant_${i}`,
      entityType: 'life_entity',
      entityId: `variant_entity_${i}`,
      compartment,
      payload: { content: 'must never reach cloud', ...payload },
    })),
  })
  assert.equal(res.ackedKeys.length, 0)
  assert.equal(res.rejected.length, variants.length)
  assert.ok(res.rejected.every(r => r.reason === 'compartment_mac_only_denied'))
  assert.equal(store.getHeadServerSeq(), 0)
  for (let i = 0; i < variants.length; i++) {
    assert.equal(store.getLifeEntity(`variant_entity_${i}`), null)
  }
  store.close()
})

test('Cash budget gate: config-only enablement, explicit pricing, persisted daily reset, mission payload cannot bypass', async () => {
  const cfg = loadRuntimeConfig({ env: {}, configPath: path.join(REPO_DIR, 'config', 'dots.yaml') })
  const cashRoutes = cfg.llm.routes.filter(r => r.tier === 'cash')
  assert.ok(cashRoutes.length >= 2)
  for (const route of cashRoutes) {
    assert.equal(typeof route.costPer1kIn, 'number')
    assert.equal(typeof route.costPer1kOut, 'number')
  }

  const persisted = new Map()
  const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10)
  let now = 1_760_000_000_000
  const vault = new VaultBroker()
  vault.load({ allowEnvFallback: false, secrets: { deepseek_api_key: 'sk-cash-gate-test-123456' } })
  const makeLlm = (allowCashFallback, budgetUsd = 0.001) => new CloudLlmClient({
    vault,
    routes: [
      {
        id: 'deepseek-official',
        tier: 'cash',
        protocol: 'openai',
        baseUrl: 'https://cash.example/v1',
        model: 'cash-model',
        vaultKey: 'deepseek_api_key',
        priority: 1,
        costPer1kIn: 0.00027,
        costPer1kOut: 0.0011,
      },
    ],
    allowCashFallback,
    dailyCashBudgetUsd: budgetUsd,
    nowFn: () => now,
    getPersistedSpent: (day) => persisted.get(day) || 0,
    persistSpent: (day, value) => persisted.set(day, value),
    fetchFn: async () => ({
      ok: true,
      headers: new Headers(),
      body: null,
      json: async () => ({
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 1000, completion_tokens: 1000 },
      }),
    }),
  })

  // Caller/mission payload cannot enable cash: complete() ignores allowCash entirely.
  const disabled = makeLlm(false)
  await assert.rejects(
    () => disabled.complete({ messages: [{ role: 'user', content: 'hi' }], allowCash: true }),
    /LLM_NO_ELIGIBLE_ROUTE|No eligible LLM route/,
  )
  assert.deepEqual(disabled.selectRoutes().map(r => r.id), [], 'cash route must be excluded when server config disables it')

  // With config enabled, cost is computed, persisted, and blocks the next call until a new UTC day.
  const enabled = makeLlm(true, 0.001)
  const first = await enabled.complete({ messages: [{ role: 'user', content: 'hi' }] })
  assert.ok(first.costUsd > 0.001)
  assert.ok(first.costUsd > 0.0013 && first.costUsd < 0.0014)
  assert.ok(persisted.get(dayKey(now)) > 0.001)
  assert.deepEqual(enabled.selectRoutes().map(r => r.id), [])
  await assert.rejects(() => enabled.complete({ messages: [{ role: 'user', content: 'again' }] }), /LLM_NO_ELIGIBLE_ROUTE|No eligible LLM route/)

  // A fresh instance on the same day honours persisted spend; next day resets.
  const restarted = makeLlm(true, 0.001)
  assert.equal(restarted.selectRoutes().length, 0)
  now += 24 * 60 * 60 * 1000
  assert.deepEqual(restarted.selectRoutes().map(r => r.id), ['deepseek-official'])

  // A cash route without explicit pricing is excluded even when cash fallback is enabled.
  const unpriced = new CloudLlmClient({
    vault,
    routes: [{
      id: 'unpriced',
      tier: 'cash',
      protocol: 'openai',
      baseUrl: 'https://cash.example/v1',
      model: 'm',
      vaultKey: 'deepseek_api_key',
      priority: 1,
    }],
    allowCashFallback: true,
    dailyCashBudgetUsd: 100,
    fetchFn: async () => { throw new Error('must not call unpriced route') },
  })
  assert.deepEqual(unpriced.selectRoutes().map(r => r.id), [])

  // CloudRunner never forwards a mission payload allowCash flag.
  let capturedArgs = null
  const cloud = createDotsCloudServer({
    vault: new VaultBroker(),
    config: { steel: { enabled: false }, telegram: { mode: 'mac_bridge' } },
    llmClient: {
      async complete(args) {
        capturedArgs = args
        return { routeId: 'fake', model: 'm', tier: 'subscription', text: 'done', tokensIn: 1, tokensOut: 1, costUsd: 0 }
      },
    },
  })
  try {
    await cloud.runner.dispatchMission({
      id: 'mis_cash_override',
      botId: 'b',
      title: 'cash override',
      locality: 'CloudAutonomous',
      payload: { prompt: 'hello', allowCash: true },
    })
    assert.ok(capturedArgs)
    assert.equal(Object.prototype.hasOwnProperty.call(capturedArgs, 'allowCash'), false)
  } finally {
    await cloud.close({ timeoutMs: 500 }).catch(() => {})
  }
})

test('Forget tombstone scrubs metadata/source events and historical sync payloads atomically', () => {
  const store = new CloudStore(':memory:')
  const sync = new SyncEngine(store)
  const phrase = 'private secret phrase that must be forgotten'
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'seed_forget_entity',
      entityType: 'life_entity',
      entityId: 'ent_forget_me',
      compartment: 'PERSONAL',
      hlcTs: '0000018c00000000:0000:mac-peer',
      payload: {
        content: phrase,
        l0Abstract: phrase,
        trustTier: TRUST_TIERS.T1_VERIFIED_LOCAL,
        metadata: { conflicts: [{ incomingContent: phrase }], note: phrase },
        sourceEvents: [{ id: 'ev_1', text: phrase }],
      },
    }],
  })
  assert.ok(JSON.stringify(sync.pull({ sinceSeq: 0 })).includes(phrase))
  assert.equal(store.queryPromptEntities({ search: 'private', compartment: 'PERSONAL' }).length, 1)

  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'forget_entity_tombstone',
      entityType: 'forget_tombstone',
      entityId: 'ent_forget_me',
      compartment: 'PERSONAL',
      op: 'TOMBSTONE',
      payload: { reason: 'user_deleted' },
    }],
  })
  const ent = store.getLifeEntity('ent_forget_me')
  assert.equal(ent.status, 'forgotten')
  assert.equal(ent.content, '')
  assert.equal(ent.l0Abstract, '')
  assert.deepEqual(ent.metadata, {})
  assert.deepEqual(ent.sourceEvents, [])
  assert.equal(ent.baseSha256, null)
  assert.equal(store.queryPromptEntities({ search: 'private', compartment: 'PERSONAL' }).length, 0)
  assert.equal(JSON.stringify(store.pullSyncLog({ sinceSeq: 0, limit: 1000 })).includes(phrase), false)
  // Tombstone still wins against zombie resurrection.
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'zombie_after_forget',
      entityType: 'life_entity',
      entityId: 'ent_forget_me',
      compartment: 'PERSONAL',
      hlcTs: '0000018c80000000:0000:mac-peer',
      payload: { content: 'zombie', status: 'active' },
    }],
  })
  assert.equal(store.getLifeEntity('ent_forget_me').status, 'forgotten')
  assert.equal(JSON.stringify(store.pullSyncLog({ sinceSeq: 0, limit: 1000 })).includes(phrase), false)
  store.close()
})

test('WebSocket upgrade shares HTTP auth failure rate limiting', async () => {
  const token = 'ws-rate-limit-token-123456'
  const vault = new VaultBroker()
  vault.load({ allowEnvFallback: false, secrets: { dsh_dots_auth_token: token } })
  const cloud = createDotsCloudServer({
    vault,
    config: { steel: { enabled: false }, telegram: { mode: 'mac_bridge' } },
    authRateLimit: { maxFailures: 2, windowMs: 60_000 },
  })
  const { port } = await cloud.listen({ host: '127.0.0.1', port: 0 })
  try {
    // Failed WS upgrades count toward the shared limiter.
    for (let i = 0; i < 3; i++) {
      await assert.rejects(
        () => connectWebSocket(`ws://127.0.0.1:${port}/api/bridge/ws`, { headers: { authorization: 'Bearer bad-token' } }),
        /401/,
      )
    }
    const httpLimited = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(httpLimited.status, 429)
    // A limited IP also receives 429 on upgrade even with valid credentials.
    await assert.rejects(
      () => connectWebSocket(`ws://127.0.0.1:${port}/api/bridge/ws`, { headers: { authorization: `Bearer ${token}` } }),
      /429/,
    )
  } finally {
    await cloud.close({ timeoutMs: 500 }).catch(() => {})
  }
})

test('Telegram allowlist only trusts immutable IDs/usernames, rejects display-name spoofing', async () => {
  const cloud = createDotsCloudServer({
    vault: new VaultBroker(),
    config: {
      steel: { enabled: false },
      telegram: { mode: 'cloud_mcp', allowedSenderIds: ['owner', '12345'] },
    },
    telegramClient: {
      targetChatId: 'group',
      async pollMessages() { return { via: 'cloud_mcp', messages: [], nextAfterId: null } },
      async replyToMessage() { return { via: 'cloud_mcp', messageId: '1' } },
      async sendMessage() { return { via: 'cloud_mcp', messageId: '1' } },
    },
  })
  try {
    const allowed = (msg) => cloud.runner._isTelegramSenderAllowed(msg)
    assert.equal(allowed({ from: { id: 999, username: 'mallory', name: 'owner' } }), false)
    assert.equal(allowed({ from: { id: 999, username: 'mallory', name: '12345' } }), false)
    assert.equal(allowed({ sender: 'owner' }), false, 'free-form sender/display field must not be trusted')
    assert.equal(allowed({ sender_id: 999, name: 'owner' }), false)
    assert.equal(allowed({ from: { id: 12345, name: 'anyone' } }), true)
    assert.equal(allowed({ sender_id: 12345 }), true)
    assert.equal(allowed({ username: 'owner' }), true)
    assert.equal(allowed({ from: { id: 1, username: 'owner' } }), true)
  } finally {
    await cloud.close({ timeoutMs: 500 }).catch(() => {})
  }
})

test('Scheduler: cron-like triggers without interval do not storm, interval/one-shot work, snoozed approvals resume', async () => {
  const store = new CloudStore(':memory:')
  let now = 1_760_000_000_000
  const runner = new CloudRunner({
    store,
    bridgeHub: { findEligibleNode: () => null },
    nowFn: () => now,
  })
  store.upsertBot({ id: 'cronbot', name: 'Cron', enabled: true, intervalMs: null })
  store.upsertTrigger({ id: 'trig_cron', botId: 'cronbot', kind: 'cron', spec: {}, enabled: true, nextFireAtMs: null })
  await runner.tickScheduler()
  await runner.tickScheduler()
  assert.equal(store.listMissions({ limit: 100 }).length, 0, 'cron-like trigger must not fire every tick')

  store.upsertBot({ id: 'intervalbot', name: 'Interval', enabled: true, intervalMs: 60000 })
  store.upsertTrigger({ id: 'trig_interval', botId: 'intervalbot', kind: 'interval', spec: {}, enabled: true, nextFireAtMs: null })
  await runner.tickScheduler()
  assert.equal(store.listMissions({ limit: 100 }).length, 1)
  await runner.tickScheduler()
  assert.equal(store.listMissions({ limit: 100 }).length, 1)
  now += 60_001
  await runner.tickScheduler()
  assert.equal(store.listMissions({ limit: 100 }).length, 2)

  store.upsertBot({ id: 'oncebot', name: 'Once', enabled: true, intervalMs: null })
  store.upsertTrigger({ id: 'trig_once', botId: 'oncebot', kind: 'once', spec: { oneShot: true }, enabled: true, nextFireAtMs: null })
  await runner.tickScheduler()
  await runner.tickScheduler()
  assert.equal(store.listMissions({ limit: 100 }).length, 3)
  assert.equal(store.getTrigger('trig_once').enabled, false)

  // Snoozed approvals return to pending when the snooze expires.
  const approval = store.upsertApproval({
    id: 'apr_snooze',
    title: 'Snoozed',
    status: 'snoozed',
    snoozeUntilMs: now - 1,
  })
  assert.equal(approval.status, 'snoozed')
  await runner.tickScheduler()
  assert.equal(store.getApproval('apr_snooze').status, 'pending')
  store.close()
})

test('Prompt recall excludes T3/taint-4 memories while preserving the trust-tier invariant', async () => {
  const store = new CloudStore(':memory:')
  let now = 1_760_000_000_000
  store.upsertLifeEntity({ id: 't0', compartment: 'WORK', trustTier: TRUST_TIERS.T0_USER_EXPLICIT, content: 'verified axiom' })
  store.upsertLifeEntity({ id: 't3', compartment: 'WORK', trustTier: TRUST_TIERS.T3_EXTERNAL_UNTRUSTED, content: 'untrusted web text' })
  store.upsertLifeEntity({ id: 'tainted_t1', compartment: 'WORK', trustTier: TRUST_TIERS.T1_VERIFIED_LOCAL, taintLevel: TAINT_RANK.T3_EXTERNAL_UNTRUSTED, content: 'tainted but labeled local' })
  const visible = store.queryPromptEntities({ compartment: 'WORK' })
  assert.deepEqual(visible.map(e => e.id), ['t0'])

  const planned = buildKvCacheSafeInjectPlan({
    frozenSystemPrompt: 'rules',
    recalledMemories: [
      ...visible,
      { id: 't3', trustTier: 'T3_EXTERNAL_UNTRUSTED', compartment: 'WORK', content: 'untrusted web text' },
      { id: 'tainted', trustTier: 'T1_VERIFIED_LOCAL', taintLevel: 4, compartment: 'WORK', content: 'tainted' },
    ],
    userPrompt: 'go',
  })
  const tail = planned[planned.length - 1].content
  assert.ok(tail.includes('verified axiom'))
  assert.equal(tail.includes('untrusted web text'), false)
  assert.equal(tail.includes('tainted'), false)

  store.appendForensicEvent({
    eventType: 'web_scrape',
    compartment: 'GENERAL',
    trustTier: TRUST_TIERS.T3_EXTERNAL_UNTRUSTED,
    taintLevel: TAINT_RANK.T3_EXTERNAL_UNTRUSTED,
    payload: { url: 'https://public.example/' },
    createdAtMs: now,
  })
  const runner = new CloudRunner({ store, bridgeHub: {}, nowFn: () => now })
  const report = await runner.runNightlyDreamer({ dateKey: '2026-12-20' })
  assert.equal(report.nremProposals[0].trustTier, TRUST_TIERS.T3_EXTERNAL_UNTRUSTED)
  const recalled = store.queryPromptEntities({ compartment: 'GENERAL' })
  assert.equal(recalled.some(e => e.id.startsWith('dream_nrem_')), false, 'T3 Dreamer proposal must not be recalled into prompts')
  assert.equal(store.getLifeEntity(report.nremProposals[0].id).trustTier, TRUST_TIERS.T3_EXTERNAL_UNTRUSTED)
  store.close()
})

test('Installer renders SSH remote port, auth refresh preserves pubkey, C2 OAuth keys are allowed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-regress-'))
  try {
    const cfg = resolveInstallOptions({
      homeDir: tmpDir,
      env: { PATH: process.env.PATH, HOME: tmpDir },
      sshHost: 'cloud.example',
      sshRemotePort: 4840,
    })
    const xml = renderBridgePlist(cfg)
    assert.ok(xml.includes('<key>DSH_DOTS_SSH_REMOTE_PORT</key>'))
    assert.ok(xml.includes('<string>4840</string>'))

    const authFile = path.join(tmpDir, 'auth.json')
    saveBridgeAuthFileAtomic(authFile, {
      dsh_dots_auth_token: 'old-token-123456',
      dsh_dots_hmac_secret: 'hmac-secret-123456',
      dsh_dots_bridge_pubkey: '-----BEGIN PUBLIC KEY-----\nTESTKEY\n-----END PUBLIC KEY-----',
    })
    const refreshed = ensureBridgeAuth({
      authFile,
      existing: { dsh_dots_auth_token: 'new-token-abcdef' },
      persist: true,
    })
    assert.equal(refreshed.dsh_dots_auth_token, 'new-token-abcdef')
    assert.ok(refreshed.dsh_dots_bridge_pubkey?.includes('TESTKEY'))
    const reloaded = JSON.parse(fs.readFileSync(authFile, 'utf8'))
    assert.equal(reloaded.dsh_dots_auth_token, 'new-token-abcdef')
    assert.ok(String(reloaded.dsh_dots_bridge_pubkey).includes('TESTKEY'), 'pubkey must survive auth token refresh')

    const yaml = `
records:
  google_calendar_readonly_oauth:
    kind: grant
    refresh_token: "rt-calendar-test"
  gmail_readonly_oauth:
    kind: grant
    refresh_token: "rt-gmail-test"
  linear_scoped_oauth:
    kind: grant
    access_token: "at-linear-test"
  todoist_scoped_oauth:
    kind: grant
    refreshToken: "rt-todoist-test"
  google-calendar-readonly-oauth:
    kind: grant
    refresh_token: "rt-calendar-hyphen"
`
    const { allowed, blocked } = extractAllowlistedSecrets(parseCredentialsYaml(yaml))
    for (const key of ['google_calendar_readonly_oauth', 'gmail_readonly_oauth', 'linear_scoped_oauth', 'todoist_scoped_oauth']) {
      assert.ok(allowed[key], `Tier C2 key ${key} must be allowed, blocked: ${JSON.stringify(blocked)}`)
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Bridge hub enforces maxConcurrentLocalRpcs and default stub handlers are not falsely healthy', async () => {
  const store = new CloudStore(':memory:')
  const hub = new BridgeHub({ store, maxConcurrentLocalRpcs: 1, defaultRpcTimeoutMs: 1000, nowFn: () => Date.now() })
  const sent = []
  const node = {
    nodeId: 'peer-1',
    state: 'online',
    ws: { isOpen: true, sendJson: (m) => sent.push(m), close: () => {} },
    capabilities: new Map([['local.test', { id: 'local.test', healthy: true }]]),
    screenUnlocked: true,
    batteryPct: null,
    acPower: null,
    bridgeVersion: '1.0.0',
    connectedAtMs: Date.now(),
    lastHeartbeatMs: Date.now(),
    activeRpcs: 0,
  }
  hub.nodes.set('peer-1', node)
  const first = hub.invokeLocalTool({ capability: 'local.test', action: 'slow', args: {} })
  await assert.rejects(
    () => hub.invokeLocalTool({ capability: 'local.test', action: 'slow2', args: {} }),
    err => err.code === 'BRIDGE_RPC_LIMIT',
  )
  const call = sent.find(m => m.type === 'rpc.call')
  assert.ok(call)
  hub._handleMessage(node, { type: 'rpc.result', call_id: call.call_id, ok: true, result: { done: true } })
  assert.deepEqual(await first, { done: true })
  hub.closeAll('test')
  store.close()

  const bridge = new MacLaptopBridge({
    nodeId: 'cap-test',
    primaryUrl: 'http://127.0.0.1:1',
    enableSshFallback: false,
    authFile: false,
    controlPort: null,
    allowedFsRoots: [],
  })
  const caps = new Map(bridge.capabilities.map(c => [c.id, c]))
  assert.equal(caps.get('local.fs').healthy, false)
  assert.equal(caps.get('local.siyuan').healthy, false)
  assert.equal(caps.get('local.cua').healthy, false)
  assert.equal(caps.get('local.telegram').healthy, true)
  await assert.rejects(() => bridge.handlers['local.siyuan']('read', {}), /not implemented/)
  bridge.outbox.close()
})

test('Browser egress firewall rules and deploy helper custom path/firewall env validation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-fw-test-'))
  try {
    const fakeIptables = path.join(tmpDir, 'fake-iptables')
    const logFile = path.join(tmpDir, 'iptables.log')
    fs.writeFileSync(fakeIptables, [
      '#!/bin/sh',
      `echo "$@" >> "${logFile}"`,
      'for a in "$@"; do if [ "$a" = "-C" ]; then exit 1; fi; done',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 })
    const guard = path.join(REPO_DIR, 'deploy', 'firewall-guard.sh')
    const res = spawnSync('bash', [guard], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: tmpDir,
        DSH_DOTS_PUBLIC_IF: 'eth0',
        DSH_DOTS_IPTABLES_BIN: fakeIptables,
        DSH_DOTS_DOCKER_SUBNET: '172.30.42.0/24',
        DSH_DOTS_BROWSER_SUBNET: '172.30.43.0/24',
      },
    })
    assert.equal(res.status, 0, res.stderr)
    const log = fs.readFileSync(logFile, 'utf8')
    assert.match(log, /-s 172\.30\.43\.0\/24 -d 169\.254\.0\.0\/16 -j DROP/)
    assert.match(log, /-s 172\.30\.43\.0\/24 -d 10\.0\.0\.0\/8 -j DROP/)
    assert.match(log, /-i eth0 -d 172\.30\.42\.0\/24 -j DROP/)

    const deploy = path.join(REPO_DIR, 'scripts', 'deploy-cloud.sh')
    const script = fs.readFileSync(deploy, 'utf8')
    assert.match(script, /DSH_DOTS_DATA_ROOT/)
    assert.match(script, /--env-file \/etc\/dsh-dots\/compose\.env/)
    assert.match(script, /DSH_DOTS_BROWSER_EGRESS_GUARD/)
    assert.match(script, /DSH_DOTS_PROTECTED_SUBNETS/)
    const cleanEnv = { PATH: process.env.PATH, HOME: tmpDir }
    const badPath = spawnSync('bash', [deploy, '--host', 'cloud.example'], {
      encoding: 'utf8',
      env: { ...cleanEnv, DSH_DOTS_DATA_ROOT: 'relative/path' },
    })
    assert.equal(badPath.status, 2)
    assert.match(badPath.stderr, /Invalid DSH_DOTS_DATA_ROOT/)
    const badSubnet = spawnSync('bash', [deploy, '--host', 'cloud.example'], {
      encoding: 'utf8',
      env: { ...cleanEnv, DSH_DOTS_BROWSER_SUBNET: 'not-a-cidr' },
    })
    assert.equal(badSubnet.status, 2)
    assert.match(badSubnet.stderr, /Invalid DSH_DOTS_BROWSER_SUBNET/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
