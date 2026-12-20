import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { BridgeOutboxStore, MacLaptopBridge } from '../bridge/mac-bridge.js'
import { ensureBridgeAuth, saveBridgeAuthFileAtomic, signHmacRequest } from '../src/auth.js'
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
import { CloudStore, isVisibleInPrompt, normalizeTrustTier, TAINT_RANK, TRUST_TIERS } from '../src/store.js'
import { isMacOnlyCompartment, SyncEngine } from '../src/sync-engine.js'
import { classifySecret, containsBankCardPan, VaultBroker } from '../src/vault.js'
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
    ['GENERAL', { compartment: 'CONFIDENTIAL-NDA' }],
    ['GENERAL', { metadata: { compartment: 'SECRET-NO-MEMORY' } }],
    ['GENERAL', { metadata: { syncPolicy: 'mac-only' } }],
    ['GENERAL', { policy: { privacy: 'owner-local-only' } }],
  ]
  for (const [compartment, payload] of variants) {
    assert.equal(isMacOnlyCompartment(compartment, payload), true, `${compartment} ${JSON.stringify(payload)}`)
  }
  assert.equal(isMacOnlyCompartment('WORK', { confidence: 'high' }), false)
  // Deeply nested restricted markers are still detected (and extreme depth fails closed).
  const deepPayload = { content: 'nested' }
  let cursor = deepPayload
  for (let i = 0; i < 12; i++) {
    cursor.metadata = {}
    cursor = cursor.metadata
  }
  cursor.syncPolicy = 'mac-only'
  assert.equal(isMacOnlyCompartment('GENERAL', deepPayload), true)
  const tooDeep = {}
  let deepCursor = tooDeep
  for (let i = 0; i < 40; i++) {
    deepCursor.metadata = {}
    deepCursor = deepCursor.metadata
  }
  assert.equal(isMacOnlyCompartment('GENERAL', tooDeep), true)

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

  // Mac client outbox also rejects a restricted marker hidden under a benign outer compartment.
  const bridge = new MacLaptopBridge({
    nodeId: 'outbox-test',
    primaryUrl: 'http://127.0.0.1:1',
    enableSshFallback: false,
    authFile: false,
    controlPort: null,
  })
  const blocked = bridge.enqueueMutation({
    entityType: 'life_entity',
    entityId: 'hidden_nda',
    payload: { compartment: 'CONFIDENTIAL-NDA', content: 'secret' },
  })
  assert.equal(blocked.enqueued, false)
  assert.equal(blocked.reason, 'mac_only_blocked_on_client')
  assert.equal(bridge.outbox.pendingCount(), 0)
  bridge.outbox.close()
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

  // Unknown tier values are excluded (a typo cannot bypass pricing/budget gating).
  const unknownTier = new CloudLlmClient({
    vault,
    routes: [{
      id: 'weird',
      tier: 'premium',
      protocol: 'openai',
      baseUrl: 'https://cash.example/v1',
      model: 'm',
      vaultKey: 'deepseek_api_key',
      priority: 1,
    }],
    allowCashFallback: true,
    fetchFn: async () => { throw new Error('must not call unknown-tier route') },
  })
  assert.deepEqual(unknownTier.selectRoutes().map(r => r.id), [])

  // Missing usage on a metered response fails closed and exhausts the daily budget.
  const missingUsage = new CloudLlmClient({
    vault,
    routes: [{
      id: 'deepseek-official',
      tier: 'cash',
      protocol: 'openai',
      baseUrl: 'https://cash.example/v1',
      model: 'm',
      vaultKey: 'deepseek_api_key',
      priority: 1,
      costPer1kIn: 0.00027,
      costPer1kOut: 0.0011,
    }],
    allowCashFallback: true,
    dailyCashBudgetUsd: 1.5,
    nowFn: () => now,
    fetchFn: async () => ({
      ok: true,
      headers: new Headers(),
      body: null,
      json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
    }),
  })
  await assert.rejects(() => missingUsage.complete({ messages: [{ role: 'user', content: 'hi' }] }), /no valid token usage/)
  assert.deepEqual(missingUsage.selectRoutes().map(r => r.id), [], 'missing usage must exhaust budget')

  // With two cash routes, missing usage on the first must stop before calling the second paid endpoint.
  let cashCalls = 0
  const twoCash = new CloudLlmClient({
    vault,
    routes: [
      { id: 'deepseek-official', tier: 'cash', protocol: 'openai', baseUrl: 'https://cash1.example/v1', model: 'm1', vaultKey: 'deepseek_api_key', priority: 1, costPer1kIn: 0.00027, costPer1kOut: 0.0011 },
      { id: 'cash-two', tier: 'cash', protocol: 'openai', baseUrl: 'https://cash2.example/v1', model: 'm2', vaultKey: 'deepseek_api_key', priority: 2, costPer1kIn: 0.00027, costPer1kOut: 0.0011 },
    ],
    allowCashFallback: true,
    dailyCashBudgetUsd: 1.5,
    nowFn: () => now,
    fetchFn: async () => {
      cashCalls += 1
      return { ok: true, headers: new Headers(), body: null, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) }
    },
  })
  await assert.rejects(() => twoCash.complete({ messages: [{ role: 'user', content: 'hi' }] }), /no valid token usage/)
  assert.equal(cashCalls, 1, 'second cash route must not be called after missing-usage budget abort')
  assert.deepEqual(twoCash.selectRoutes().map(r => r.id), [])

  // Ambiguous paid failures (HTTP 5xx, malformed 2xx body, timeout/abort) also stop further cash routes.
  for (const mode of ['http500', 'malformed', 'abort']) {
    let ambiguousCalls = 0
    const ambiguous = new CloudLlmClient({
      vault,
      routes: [
        { id: 'deepseek-official', tier: 'cash', protocol: 'openai', baseUrl: 'https://cash1.example/v1', model: 'm1', vaultKey: 'deepseek_api_key', priority: 1, costPer1kIn: 0.00027, costPer1kOut: 0.0011 },
        { id: 'cash-two', tier: 'cash', protocol: 'openai', baseUrl: 'https://cash2.example/v1', model: 'm2', vaultKey: 'deepseek_api_key', priority: 2, costPer1kIn: 0.00027, costPer1kOut: 0.0011 },
      ],
      allowCashFallback: true,
      dailyCashBudgetUsd: 1.5,
      nowFn: () => now,
      fetchFn: async () => {
        ambiguousCalls += 1
        if (mode === 'abort') throw new Error('request aborted after dispatch')
        if (mode === 'http500') return { ok: false, status: 500, headers: new Headers(), body: null, text: async () => 'provider error' }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: null,
          json: async () => { throw new Error('malformed JSON / stream error') },
        }
      },
    })
    await assert.rejects(() => ambiguous.complete({ messages: [{ role: 'user', content: 'hi' }] }))
    assert.equal(ambiguousCalls, 1, `ambiguous ${mode} failure must stop further cash candidates`)
  }

  // Invalid/non-finite budgets fail closed to zero (cash disabled).
  for (const invalidBudget of ['abc', Infinity, -1]) {
    const badBudget = new CloudLlmClient({
      vault,
      routes: [{ id: 'deepseek-official', tier: 'cash', protocol: 'openai', baseUrl: 'https://cash.example/v1', model: 'm', vaultKey: 'deepseek_api_key', priority: 1, costPer1kIn: 0.00027, costPer1kOut: 0.0011 }],
      allowCashFallback: true,
      dailyCashBudgetUsd: invalidBudget,
      fetchFn: async () => { throw new Error('bad budget must not call cash route') },
    })
    assert.deepEqual(badBudget.selectRoutes().map(r => r.id), [], `invalid budget ${String(invalidBudget)} must disable cash`)
  }

  // Concurrent completions are serialized: only one can pass the budget before spend is recorded.
  const concurrent = new CloudLlmClient({
    vault,
    routes: [{
      id: 'deepseek-official',
      tier: 'cash',
      protocol: 'openai',
      baseUrl: 'https://cash.example/v1',
      model: 'm',
      vaultKey: 'deepseek_api_key',
      priority: 1,
      costPer1kIn: 0.00027,
      costPer1kOut: 0.0011,
    }],
    allowCashFallback: true,
    dailyCashBudgetUsd: 0.001,
    nowFn: () => now + 2 * 24 * 60 * 60 * 1000,
    fetchFn: async () => {
      await new Promise(r => setTimeout(r, 15))
      return {
        ok: true,
        headers: new Headers(),
        body: null,
        json: async () => ({
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 1000, completion_tokens: 1000 },
        }),
      }
    },
  })
  const concurrentResults = await Promise.allSettled([
    concurrent.complete({ messages: [{ role: 'user', content: 'one' }] }),
    concurrent.complete({ messages: [{ role: 'user', content: 'two' }] }),
  ])
  assert.equal(concurrentResults.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(concurrentResults.filter(r => r.status === 'rejected').length, 1)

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

test('Forget tombstones are entity-type aware: SOUL, conflicts and daily tasks are purged and blocked', () => {
  const store = new CloudStore(':memory:')
  const sync = new SyncEngine(store)
  const sha256 = s => crypto.createHash('sha256').update(s).digest('hex')
  const baseSoul = '# SOUL\n## Tone\nDirect.\n## Hours\n09:00-21:00'
  const soulPhrase = 'SOUL_CONFLICT_SECRET_PHRASE'
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'soul_base',
      entityType: 'soul',
      entityId: 'SOUL.md',
      payload: { content: baseSoul, trustTier: TRUST_TIERS.T0_USER_EXPLICIT },
    }],
  })
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'soul_edit_1',
      entityType: 'soul',
      entityId: 'SOUL.md',
      payload: { content: '# SOUL\n## Tone\nDirect, concise.\n## Hours\n09:00-21:00', baseSha256: sha256(baseSoul), trustTier: TRUST_TIERS.T0_USER_EXPLICIT },
    }],
  })
  sync.push({
    nodeId: 'mobile-peer',
    mutations: [{
      idempotencyKey: 'soul_edit_conflict',
      entityType: 'soul',
      entityId: 'SOUL.md',
      payload: { content: `# SOUL\n## Tone\n${soulPhrase}.\n## Hours\n09:00-21:00`, baseContent: baseSoul, baseSha256: sha256(baseSoul), trustTier: TRUST_TIERS.T0_USER_EXPLICIT },
    }],
  })
  assert.ok(JSON.stringify(store.getSoulDocument('SOUL.md').conflicts).includes(soulPhrase))
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'soul_tombstone',
      entityType: 'forget_tombstone',
      entityId: 'SOUL.md',
      compartment: 'PERSONAL',
      op: 'TOMBSTONE',
      payload: { reason: 'user_forget', targetEntityType: 'soul' },
    }],
  })
  assert.equal(store.getSoulDocument('SOUL.md'), null)
  assert.equal(JSON.stringify(store.pullSyncLog({ sinceSeq: 0, limit: 1000 })).includes(soulPhrase), false)
  // Post-tombstone SOUL edits (even T0) are blocked.
  const resurrect = sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'soul_resurrect',
      entityType: 'soul',
      entityId: 'SOUL.md',
      payload: { content: 'resurrected', trustTier: TRUST_TIERS.T0_USER_EXPLICIT },
    }],
  })
  assert.equal(resurrect.conflicts[0].resolution, 'tombstone_wins_zombie_blocked')
  assert.equal(store.getSoulDocument('SOUL.md'), null)

  // Daily tasks are purged by a tombstone and cannot be resurrected.
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'task_seed',
      entityType: 'daily_task',
      entityId: 'task_forget_me',
      payload: { dateKey: '2026-12-20', title: 'Private task', notes: 'TASK_SECRET_PHRASE', status: 'open' },
    }],
  })
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'task_tombstone',
      entityType: 'forget_tombstone',
      entityId: 'task_forget_me',
      op: 'TOMBSTONE',
      payload: { reason: 'user_forget', targetEntityType: 'daily_task' },
    }],
  })
  assert.equal(store.getDailyTask('task_forget_me'), null)
  assert.equal(JSON.stringify(store.pullSyncLog({ sinceSeq: 0, limit: 1000 })).includes('TASK_SECRET_PHRASE'), false)
  const taskResurrect = sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'task_resurrect',
      entityType: 'daily_task',
      entityId: 'task_forget_me',
      payload: { title: 'Should not return', notes: 'x' },
    }],
  })
  assert.equal(taskResurrect.conflicts[0].resolution, 'tombstone_wins_zombie_blocked')
  assert.equal(store.getDailyTask('task_forget_me'), null)
  store.close()
})

test('Forget tombstone purges every stored table, exact proposal prefixes, and blocks re-creation at store/API/runner', async () => {
  const store = new CloudStore(':memory:')
  const secret = 'TOMBSTONE_TABLE_SECRET_PHRASE'
  store.upsertLifeEntity({ id: 'ent_forget_target', compartment: 'WORK', content: 'base' })
  store.upsertLifeEdge({ id: 'edge_forget', srcId: 'ent_forget_target', dstId: 'other_node', relation: 'related', metadata: { note: secret } })
  store.upsertBot({ id: 'bot_forget', name: 'Forget bot' })
  store.upsertTrigger({ id: 'trig_forget', botId: 'bot_forget', kind: 'interval', spec: { note: secret } })
  store.upsertProspectiveTrigger({ id: 'pt_forget', botId: 'bot_forget', cueSignature: secret, then: secret })
  store.upsertMission({ id: 'mis_forget', botId: 'bot_forget', title: secret, payload: { note: secret } })
  store.createRun({ id: 'run_forget', missionId: 'mis_forget', botId: 'bot_forget', output: { note: secret } })
  store.upsertHandoffEnvelope({ id: 'hof_forget', missionId: 'mis_forget', openRequirements: [secret] })
  store.upsertApproval({ id: 'apr_linked', missionId: 'mis_forget', title: secret, summary: secret })
  store.recordDelivery({ id: 'del_linked', missionId: 'mis_forget', approvalId: 'apr_linked', body: secret })
  store.appendForensicEvent({ eventId: 'for_forget', eventType: 'note', payload: { note: secret } })
  const auditEvent = store.appendAuditEvent({ eventType: 'note', actor: 'cloud', subjectId: 'mis_forget', payload: { note: secret } })
  assert.ok(auditEvent.eventId)

  // Exact prefix/case-sensitive proposal purge: unrelated proposal-like IDs must survive.
  store.upsertLifeEntity({ id: 'ent_1__proposal_111', compartment: 'WORK', content: 'derived' })
  store.upsertLifeEntity({ id: 'entX1__proposal_222', compartment: 'WORK', content: 'keep-case-wildcard' })
  store.upsertLifeEntity({ id: 'ENT_ABC__proposal_1', compartment: 'WORK', content: 'keep-case-release' })
  store.upsertLifeEntity({ id: 'keep__proposal_9', compartment: 'WORK', content: 'keep-percent' })
  store.recordTombstone({ entityId: 'ent_1', compartment: 'WORK' })
  assert.equal(store.getLifeEntity('ent_1__proposal_111'), null)
  assert.ok(store.getLifeEntity('entX1__proposal_222'))
  store.recordTombstone({ entityId: 'ent_abc', compartment: 'WORK' })
  assert.ok(store.getLifeEntity('ENT_ABC__proposal_1'))
  store.recordTombstone({ entityId: '%', compartment: 'WORK' })
  assert.ok(store.getLifeEntity('keep__proposal_9'))

  // Purge all tables for the forgotten IDs and linked foreign-key ownership.
  store.recordTombstone({ entityId: 'bot_forget', compartment: 'WORK' })
  store.recordTombstone({ entityId: 'trig_forget', compartment: 'WORK' })
  store.recordTombstone({ entityId: 'pt_forget', compartment: 'WORK' })
  store.recordTombstone({ entityId: 'mis_forget', compartment: 'WORK' })
  store.recordTombstone({ entityId: 'run_forget', compartment: 'WORK' })
  store.recordTombstone({ entityId: 'hof_forget', compartment: 'WORK' })
  store.recordTombstone({ entityId: 'del_linked', compartment: 'WORK' })
  store.recordTombstone({ entityId: 'for_forget', compartment: 'WORK' })
  store.recordTombstone({ entityId: 'edge_forget', compartment: 'WORK' })
  for (const table of ['missions', 'runs', 'handoff_envelopes', 'approvals', 'deliveries', 'forensic_events', 'life_edges', 'triggers', 'prospective_triggers']) {
    const row = store.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get()
    assert.equal(Number(row.cnt), 0, `table ${table} still has rows after tombstone purge`)
  }
  // Audit payload is scrubbed while the hash chain remains verifiable.
  assert.equal(JSON.stringify(store.listAuditEvents(100)).includes(secret), false)
  assert.equal(store.verifyAuditChain().ok, true)
  assert.equal(JSON.stringify(store.listAuditEvents(100)).includes('forgotten'), true)

  // Direct store writes for a forgotten ID fail closed.
  store.recordTombstone({ entityId: 'ent_forget_target', compartment: 'WORK' })
  assert.throws(() => store.upsertBot({ id: 'bot_forget', name: 'resurrect' }), err => err.code === 'ENTITY_FORGOTTEN' && err.statusCode === 410)
  assert.throws(() => store.upsertLifeEntity({ id: 'ent_forget_target', compartment: 'WORK', content: 'resurrect' }), err => err.code === 'ENTITY_FORGOTTEN')
  assert.equal(store.upsertDailyTask({ taskId: 'task_ok', title: 'ok' }).taskId, 'task_ok')

  // HTTP API rejects resurrection after forget with 410.
  const token = 'tombstone-api-token-123456'
  const vault = new VaultBroker()
  vault.load({ allowEnvFallback: false, secrets: { dsh_dots_auth_token: token } })
  const cloud = createDotsCloudServer({ vault, config: { steel: { enabled: false }, telegram: { mode: 'mac_bridge' }, dreamer: { enabled: false } } })
  const { port } = await cloud.listen({ host: '127.0.0.1', port: 0 })
  try {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const createBot = await fetch(`http://127.0.0.1:${port}/api/bots`, {
      method: 'POST', headers, body: JSON.stringify({ id: 'api_forget_bot', name: 'to forget' }),
    })
    assert.equal(createBot.status, 200)
    const forget = await fetch(`http://127.0.0.1:${port}/api/memory/forget`, {
      method: 'POST', headers, body: JSON.stringify({ entityId: 'api_forget_bot' }),
    })
    assert.equal(forget.status, 200)
    const resurrect = await fetch(`http://127.0.0.1:${port}/api/bots`, {
      method: 'POST', headers, body: JSON.stringify({ id: 'api_forget_bot', name: 'resurrect' }),
    })
    assert.equal(resurrect.status, 410)
    assert.equal(cloud.store.getBot('api_forget_bot'), null)
  } finally {
    await cloud.close({ timeoutMs: 500 }).catch(() => {})
  }

  // A running mission tombstoned while awaiting the LLM must not re-upsert its result.
  const cloud2 = createDotsCloudServer({
    vault: new VaultBroker(),
    config: { steel: { enabled: false }, telegram: { mode: 'mac_bridge' }, dreamer: { enabled: false } },
    llmClient: {
      async complete() {
        cloud2.store.recordTombstone({ entityId: 'mis_midflight', compartment: 'WORK' })
        return { routeId: 'fake', model: 'm', tier: 'subscription', text: 'forgotten result', tokensIn: 1, tokensOut: 1, costUsd: 0 }
      },
    },
  })
  try {
    const outcome = await cloud2.runner.dispatchMission({
      id: 'mis_midflight',
      botId: 'b',
      title: 'midflight forget',
      locality: 'CloudAutonomous',
      payload: { prompt: 'hi' },
    })
    assert.equal(outcome.status, 'cancelled')
    assert.equal(cloud2.store.getMission('mis_midflight'), null)
  } finally {
    await cloud2.close({ timeoutMs: 500 }).catch(() => {})
  }
  store.close()
})

test('Forget tombstone cascades bot ownership, soul-proposal approvals, edge history and computed edge IDs', () => {
  const store = new CloudStore(':memory:')
  const sync = new SyncEngine(store)
  const edgePhrase = 'EDGE_SECRET_PHRASE'
  const botPhrase = 'BOT_SECRET_PHRASE'
  const soulPhrase = 'SOUL_PROPOSAL_SECRET_PHRASE'

  // Bot tombstone removes bot-owned triggers, prospective triggers, missions, runs, approvals, deliveries.
  store.upsertBot({ id: 'bot_owner', name: 'Owner bot' })
  store.upsertTrigger({ id: 'trig_owned', botId: 'bot_owner', kind: 'interval', spec: { note: botPhrase } })
  store.upsertProspectiveTrigger({ id: 'pt_owned', botId: 'bot_owner', cueSignature: botPhrase, predicate: { note: botPhrase } })
  store.upsertMission({ id: 'mis_owned', botId: 'bot_owner', title: botPhrase, payload: { note: botPhrase } })
  store.createRun({ id: 'run_owned', missionId: 'mis_owned', botId: 'bot_owner', output: { note: botPhrase } })
  store.upsertApproval({ id: 'apr_owned', missionId: 'mis_owned', botId: 'bot_owner', title: botPhrase, summary: botPhrase })
  store.recordDelivery({ id: 'del_owned', missionId: 'mis_owned', approvalId: 'apr_owned', botId: 'bot_owner', body: botPhrase })
  store.recordTombstone({ entityId: 'bot_owner', compartment: 'WORK' })
  for (const table of ['bots', 'triggers', 'prospective_triggers', 'missions', 'runs', 'approvals', 'deliveries']) {
    assert.equal(Number(store.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get().cnt), 0, `bot-owned table ${table} not purged`)
  }

  // Edge history in sync_log and Mac pulled caches is scrubbed when an endpoint entity is forgotten.
  store.upsertLifeEntity({ id: 'ent_edge_src', compartment: 'WORK', content: 'src' })
  store.upsertLifeEntity({ id: 'ent_edge_dst', compartment: 'WORK', content: 'dst' })
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'edge_seed',
      entityType: 'life_edge',
      entityId: 'edge_derived',
      compartment: 'WORK',
      payload: { srcId: 'ent_edge_src', dstId: 'ent_edge_dst', relation: 'links', metadata: { note: edgePhrase } },
    }],
  })
  assert.ok(JSON.stringify(store.pullSyncLog({ sinceSeq: 0, limit: 1000 })).includes(edgePhrase))
  store.recordTombstone({ entityId: 'ent_edge_src', compartment: 'WORK' })
  assert.equal(Number(store.db.prepare("SELECT COUNT(*) AS cnt FROM life_edges WHERE src_id = 'ent_edge_src' OR dst_id = 'ent_edge_src'").get().cnt), 0)
  assert.equal(JSON.stringify(store.pullSyncLog({ sinceSeq: 0, limit: 1000 })).includes(edgePhrase), false)
  const outbox = new BridgeOutboxStore(':memory:')
  outbox.recordPulledChanges([{
    serverSeq: 33,
    entityType: 'life_edge',
    entityId: 'edge_derived',
    payload: { srcId: 'ent_edge_src', dstId: 'ent_edge_dst', metadata: { note: edgePhrase } },
    originNode: 'cloud',
  }])
  outbox.scrubEntity('ent_edge_src')
  assert.equal(JSON.stringify(outbox.listPulledChanges()).includes(edgePhrase), false)
  outbox.recordPulledChanges([{
    serverSeq: 34,
    entityType: 'life_edge',
    entityId: 'edge_derived_2',
    payload: { srcId: 'ent_local_edge', dstId: 'other', metadata: { note: edgePhrase } },
    originNode: 'cloud',
  }])
  outbox.enqueue({ entityType: 'forget_tombstone', entityId: 'ent_local_edge', op: 'TOMBSTONE', payload: { reason: 'local' } })
  assert.equal(JSON.stringify(outbox.listPulledChanges()).includes(edgePhrase), false)
  outbox.close()

  // SOUL proposal approvals are purged with the SOUL document.
  store.upsertApproval({ id: 'apr_soul_proposal', kind: 'soul_proposal', title: 'SOUL proposal', payload: { docId: 'SOUL.md', proposedContent: soulPhrase } })
  store.saveSoulDocument({ docId: 'SOUL.md', content: 'secret soul' })
  store.recordTombstone({ entityId: 'SOUL.md', compartment: 'PERSONAL' })
  assert.equal(store.getSoulDocument('SOUL.md'), null)
  assert.equal(store.getApproval('apr_soul_proposal'), null)
  assert.equal(JSON.stringify(store.listApprovals({ limit: 100 })).includes(soulPhrase), false)

  // Tombstone boundary guards: audit event IDs and computed edge IDs cannot be recreated.
  store.recordTombstone({ entityId: 'aud_forgotten', compartment: 'WORK' })
  assert.throws(
    () => store.appendAuditEvent({ eventId: 'aud_forgotten', eventType: 'test', actor: 'cloud', payload: { secret: botPhrase } }),
    err => err.code === 'ENTITY_FORGOTTEN',
  )
  store.recordTombstone({ entityId: 'node_a:links:node_b', compartment: 'WORK' })
  assert.throws(
    () => store.upsertLifeEdge({ srcId: 'node_a', relation: 'links', dstId: 'node_b', metadata: { note: edgePhrase } }),
    err => err.code === 'ENTITY_FORGOTTEN',
  )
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

  // Unknown/case-variant trust tiers normalize or fail closed to T3/taint-4 (never prompt-visible).
  const sync = new SyncEngine(store)
  sync.push({
    nodeId: 'mac-peer',
    mutations: [
      {
        idempotencyKey: 'tier_lower',
        entityType: 'life_entity',
        entityId: 'tier_lower_entity',
        compartment: 'WORK',
        payload: { content: 'lowercase t3 content', trustTier: 't3_external_untrusted' },
      },
      {
        idempotencyKey: 'tier_unknown',
        entityType: 'life_entity',
        entityId: 'tier_unknown_entity',
        compartment: 'WORK',
        payload: { content: 'unknown tier content', trustTier: 'UNTRUSTED' },
      },
    ],
  })
  for (const id of ['tier_lower_entity', 'tier_unknown_entity']) {
    const ent = store.getLifeEntity(id)
    assert.equal(ent.trustTier, TRUST_TIERS.T3_EXTERNAL_UNTRUSTED)
    assert.equal(ent.taintLevel, TAINT_RANK.T3_EXTERNAL_UNTRUSTED)
  }
  assert.deepEqual(store.queryPromptEntities({ compartment: 'WORK' }).map(e => e.id), ['t0'])
  assert.equal(normalizeTrustTier('t2_confirmed'), TRUST_TIERS.T2_CONFIRMED)
  assert.equal(normalizeTrustTier('bogus'), TRUST_TIERS.T3_EXTERNAL_UNTRUSTED)

  // Explicit low taintLevel cannot lower the tier floor or launder T3 content into T1.
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'taint_launder_seed',
      entityType: 'life_entity',
      entityId: 'taint_launder_entity',
      compartment: 'WORK',
      hlcTs: '0000018c10000000:0000:mac-peer',
      payload: { content: 'EXTERNAL_LAUNDER_SECRET_TEXT', trustTier: TRUST_TIERS.T3_EXTERNAL_UNTRUSTED, taintLevel: 0 },
    }],
  })
  const seededTainted = store.getLifeEntity('taint_launder_entity')
  assert.equal(seededTainted.trustTier, TRUST_TIERS.T3_EXTERNAL_UNTRUSTED)
  assert.equal(seededTainted.taintLevel, 4)
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'taint_launder_update',
      entityType: 'life_entity',
      entityId: 'taint_launder_entity',
      compartment: 'WORK',
      hlcTs: '0000018c20000000:0000:mac-peer',
      payload: { content: 'EXTERNAL_LAUNDER_SECRET_TEXT', metadata: { reviewed: true }, trustTier: TRUST_TIERS.T1_VERIFIED_LOCAL, taintLevel: 1 },
    }],
  })
  const afterLaunder = store.getLifeEntity('taint_launder_entity')
  assert.equal(afterLaunder.trustTier, TRUST_TIERS.T3_EXTERNAL_UNTRUSTED)
  assert.equal(afterLaunder.taintLevel, 4)
  const recalledAfterLaunder = store.queryPromptEntities({ compartment: 'WORK' })
  assert.equal(recalledAfterLaunder.some(e => e.id === 'taint_launder_entity'), false)
  const planAfterLaunder = buildKvCacheSafeInjectPlan({
    frozenSystemPrompt: 'rules',
    recalledMemories: recalledAfterLaunder,
    userPrompt: 'go',
  })
  assert.equal(JSON.stringify(planAfterLaunder).includes('EXTERNAL_LAUNDER_SECRET_TEXT'), false)

  // Forensic T3 event with explicit taint 0 still produces a taint-4 Dreamer proposal.
  store.appendForensicEvent({
    eventId: 'for_taint_zero',
    eventType: 'web_scrape',
    compartment: 'GENERAL',
    trustTier: TRUST_TIERS.T3_EXTERNAL_UNTRUSTED,
    taintLevel: 0,
    payload: { url: 'https://public.example/taint' },
    createdAtMs: now,
  })
  const taintForensic = store.listForensicEvents(20).find(e => e.eventId === 'for_taint_zero')
  assert.equal(taintForensic.taintLevel, 4)
  const runner2 = new CloudRunner({ store, bridgeHub: {}, nowFn: () => now })
  const report2 = await runner2.runNightlyDreamer({ dateKey: '2026-12-21' })
  assert.ok(report2.nremProposals.some(p => p.maxTaint === 4 && p.trustTier === TRUST_TIERS.T3_EXTERNAL_UNTRUSTED))

  // T2_PROPOSED quarantine cannot be lowered to prompt-visible T1 by a newer HLC mutation.
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'proposed_seed',
      entityType: 'life_entity',
      entityId: 'proposed_launder_entity',
      compartment: 'WORK',
      hlcTs: '0000018c30000000:0000:mac-peer',
      payload: { content: 'unconfirmed synthetic claim', trustTier: TRUST_TIERS.T2_PROPOSED },
    }],
  })
  assert.equal(store.queryPromptEntities({ compartment: 'WORK' }).some(e => e.id === 'proposed_launder_entity'), false)
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'proposed_lower_tier',
      entityType: 'life_entity',
      entityId: 'proposed_launder_entity',
      compartment: 'WORK',
      hlcTs: '0000018c40000000:0000:mac-peer',
      payload: { content: 'unconfirmed synthetic claim', trustTier: TRUST_TIERS.T1_VERIFIED_LOCAL, taintLevel: 1 },
    }],
  })
  const proposedAfter = store.getLifeEntity('proposed_launder_entity')
  assert.equal(proposedAfter.trustTier, TRUST_TIERS.T2_PROPOSED)
  assert.ok(proposedAfter.taintLevel >= TAINT_RANK.T2_PROPOSED)
  assert.equal(store.queryPromptEntities({ compartment: 'WORK' }).some(e => e.id === 'proposed_launder_entity'), false)

  // Direct store overwrite cannot lower T3/taint-4 or T2_PROPOSED; confirmation transition still works.
  store.upsertLifeEntity({ id: 'direct_t3_floor', compartment: 'WORK', content: 'external', trustTier: TRUST_TIERS.T3_EXTERNAL_UNTRUSTED, taintLevel: 4 })
  store.upsertLifeEntity({ id: 'direct_t3_floor', compartment: 'WORK', content: 'external', trustTier: TRUST_TIERS.T1_VERIFIED_LOCAL, taintLevel: 1 })
  const directFloor = store.getLifeEntity('direct_t3_floor')
  assert.equal(directFloor.trustTier, TRUST_TIERS.T3_EXTERNAL_UNTRUSTED)
  assert.equal(directFloor.taintLevel, 4)
  assert.equal(store.queryPromptEntities({ compartment: 'WORK' }).some(e => e.id === 'direct_t3_floor'), false)
  store.upsertLifeEntity({ id: 'direct_proposal', compartment: 'WORK', content: 'draft', trustTier: TRUST_TIERS.T2_PROPOSED })
  store.upsertLifeEntity({ id: 'direct_proposal', compartment: 'WORK', content: 'draft', trustTier: TRUST_TIERS.T1_VERIFIED_LOCAL })
  assert.equal(store.getLifeEntity('direct_proposal').trustTier, TRUST_TIERS.T2_PROPOSED)
  store.upsertLifeEntity({ id: 'direct_proposal', compartment: 'WORK', content: 'confirmed', trustTier: TRUST_TIERS.T2_CONFIRMED })
  assert.equal(store.getLifeEntity('direct_proposal').trustTier, TRUST_TIERS.T2_CONFIRMED)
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

  // RPC errors are redacted with the vault redactor before rejection/persistence.
  const secretToken = 'sk-bridge-rpc-secret-123456789'
  const vault = new VaultBroker()
  vault.load({ allowEnvFallback: false, secrets: { openai_api_key: secretToken } })
  const redactedHub = new BridgeHub({ store, redactor: vault.redactor, defaultRpcTimeoutMs: 1000, nowFn: () => Date.now() })
  const sent2 = []
  const node2 = {
    ...node,
    nodeId: 'peer-redact',
    ws: { isOpen: true, sendJson: m => sent2.push(m), close: () => {} },
    activeRpcs: 0,
  }
  redactedHub.nodes.set('peer-redact', node2)
  const pending = redactedHub.invokeLocalTool({ capability: 'local.test', action: 'fail', args: {} })
  const call2 = sent2.find(m => m.type === 'rpc.call')
  redactedHub._handleMessage(node2, { type: 'rpc.result', call_id: call2.call_id, ok: false, error: `Mac failed with ${secretToken}` })
  await assert.rejects(() => pending, (err) => {
    assert.equal(err.message.includes(secretToken), false)
    assert.match(err.message, /\[REDACTED\]/)
    return true
  })
  redactedHub.closeAll('test')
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
  // A throwing outbox read must not leave _syncing stuck forever.
  const originalGetReady = bridge.outbox.getReady.bind(bridge.outbox)
  bridge.outbox.getReady = () => { throw new Error('outbox boom') }
  await assert.rejects(() => bridge.syncNow(), /outbox boom/)
  assert.equal(bridge._syncing, false)
  bridge.outbox.getReady = originalGetReady
  bridge.outbox.close()
})

test('WS null JSON is rejected without crashing; signed POST with empty body completes; Telegram /sync and unknown /approve work', async () => {
  const token = 'ws-null-guard-token-123456'
  const hmac = 'ws-null-guard-hmac-abcdef'
  const vault = new VaultBroker()
  vault.load({
    allowEnvFallback: false,
    secrets: { dsh_dots_auth_token: token, dsh_dots_hmac_secret: hmac },
  })
  const replies = []
  const fakeTelegram = {
    targetChatId: 'me',
    async pollMessages() { return { via: 'cloud_mcp', messages: [], nextAfterId: null } },
    async replyToMessage(id, text) { replies.push({ id, text }); return { via: 'cloud_mcp', messageId: '1' } },
    async sendMessage(text) { replies.push({ text }); return { via: 'cloud_mcp', messageId: '1' } },
  }
  const cloud = createDotsCloudServer({
    vault,
    telegramClient: fakeTelegram,
    config: { steel: { enabled: false }, telegram: { mode: 'cloud_mcp' }, dreamer: { enabled: false } },
  })
  const { port } = await cloud.listen({ host: '127.0.0.1', port: 0 })
  let ws = null
  try {
    // Valid authenticated upgrade sending JSON `null` must get bridge.error, not an uncaught exception.
    ws = await connectWebSocket(`ws://127.0.0.1:${port}/api/bridge/ws?nodeId=null-test`, {
      headers: { authorization: `Bearer ${token}` },
    })
    const messages = []
    ws.on('message', (raw) => messages.push(JSON.parse(String(raw))))
    ws.send('null')
    await new Promise(r => setTimeout(r, 30))
    assert.ok(messages.some(m => m.type === 'bridge.error' && m.error === 'invalid_message'))
    ws.sendJson({ type: 'bridge.hello', node_id: 'null-test', state: 'online', capabilities: [] })
    await new Promise(r => setTimeout(r, 30))
    assert.ok(messages.some(m => m.type === 'bridge.welcome'))

    // Mac side handler also ignores null/non-object server messages.
    const bridge = new MacLaptopBridge({
      nodeId: 'null-handler-test',
      primaryUrl: 'http://127.0.0.1:1',
      enableSshFallback: false,
      authFile: false,
      controlPort: null,
    })
    await bridge._handleServerMessage(null)
    await bridge._handleServerMessage('text')
    bridge.outbox.close()

    // HMAC-signed POST with an empty body must not hang by attempting to read the body twice.
    const signedHeaders = signHmacRequest({ secret: hmac, method: 'POST', path: '/api/dreamer/run', body: '' })
    const res = await fetch(`http://127.0.0.1:${port}/api/dreamer/run`, {
      method: 'POST',
      headers: signedHeaders,
      signal: AbortSignal.timeout(1500),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)

    // Telegram /sync replies and acknowledges; unknown explicit approval ID must not approve another approval.
    const syncRes = await cloud.runner._handleTelegramCommand({ type: 'sync' }, { id: 501 })
    assert.equal(syncRes.syncRequested, true)
    assert.ok(replies.at(-1).text.includes('Sync requested'))
    const approvalA = cloud.store.upsertApproval({ id: 'apr_keep_pending', title: 'Keep pending' })
    const badApprove = await cloud.runner._handleTelegramCommand({ type: 'approve', approvalId: 'apr_typo_unknown' }, { id: 502 })
    assert.equal(badApprove.found, false)
    assert.ok(replies.at(-1).text.includes('Approval not found'))
    assert.equal(cloud.store.getApproval(approvalA.id).status, 'pending')
  } finally {
    if (ws) { try { ws.close() } catch {} }
    await cloud.close({ timeoutMs: 500 }).catch(() => {})
  }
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
    assert.match(log, /-I INPUT -s 172\.30\.43\.0\/24 -j DROP/)
    assert.match(log, /-s 172\.30\.43\.0\/24 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT/)
    const insertLines = log.split('\n').filter(l => l.includes('-I DOCKER-USER') && l.includes('-s 172.30.43.0/24'))
    assert.ok(insertLines.length > 0)
    assert.ok(insertLines[insertLines.length - 1].includes('ESTABLISHED,RELATED'), 'ESTABLISHED accept must be inserted after/above browser DROP rules')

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

test('Nested OAuth grant secrets are registered recursively for redaction', () => {
  const vault = new VaultBroker()
  const deepGrant = { kind: 'grant', payload: {} }
  let deepCursor = deepGrant.payload
  for (let i = 0; i < 12; i++) {
    deepCursor.wrapper = {}
    deepCursor = deepCursor.wrapper
  }
  deepCursor.refresh_token = 'deep-nested-refresh-token-abcdef123456'
  vault.load({
    allowEnvFallback: false,
    secrets: {
      google_calendar_readonly_oauth: {
        kind: 'grant',
        payload: {
          refresh_token: 'nested-refresh-token-123456',
          access_token: 'nested-access-token-abcdef',
          nested: [{ token: 'deep-array-token-789012' }],
        },
      },
      gmail_readonly_oauth: deepGrant,
    },
  })
  const raw = 'leak nested-refresh-token-123456 and nested-access-token-abcdef and deep-array-token-789012 and deep-nested-refresh-token-abcdef123456'
  const clean = vault.redactor.redactString(raw)
  for (const secret of ['nested-refresh-token-123456', 'nested-access-token-abcdef', 'deep-array-token-789012', 'deep-nested-refresh-token-abcdef123456']) {
    assert.equal(clean.includes(secret), false, `nested OAuth secret leaked: ${secret}`)
  }
  assert.equal((clean.match(/\[REDACTED\]/g) || []).length, 4)
  const redactedObj = vault.redactor.redactObject({ grant: { refresh_token: 'anything', payload: { accessToken: 'x' } } })
  assert.equal(redactedObj.grant.refresh_token, '[REDACTED]')
  assert.equal(redactedObj.grant.payload.accessToken, '[REDACTED]')
  assert.equal(isVisibleInPrompt(TRUST_TIERS.T3_EXTERNAL_UNTRUSTED), false)
  assert.equal(isVisibleInPrompt(TRUST_TIERS.T0_USER_EXPLICIT), true)
  // Bank card PAN detection requires standalone boundaries and must not reject random hex tokens.
  assert.equal(containsBankCardPan('card 4111 1111 1111 1111'), true)
  assert.equal(containsBankCardPan('token a4111111111111111f embedded'), false)
  assert.equal(containsBankCardPan('x_4111111111111111'), false)
  assert.equal(classifySecret('dsh_dots_auth_token', 'a4111111111111111f').allowed, true)
  for (let i = 0; i < 300; i++) {
    const token = (i.toString(16).padStart(2, '0') + '4111111111111111' + 'abcdef0123456789'.repeat(4)).slice(0, 64)
    assert.equal(classifySecret('dsh_dots_hmac_secret', token).allowed, true)
  }
})

test('sync_batches cache never persists conflict sidecar content and scrubs escaped entity IDs', () => {
  const store = new CloudStore(':memory:')
  const sync = new SyncEngine(store)
  const phrase = 'secret conflict phrase that must not be cached'

  // Seed a T0 entity, then a batch containing a conflicting lower-trust edit and a tombstone in one batch.
  sync.push({
    nodeId: 'cloud',
    mutations: [{
      idempotencyKey: 'seed_t0_batch',
      entityType: 'life_entity',
      entityId: 'ent_batch_secret',
      compartment: 'WORK',
      hlcTs: '0000018c00000000:0000:cloud',
      payload: { content: 'canonical', trustTier: TRUST_TIERS.T0_USER_EXPLICIT, status: 'active' },
    }],
  })
  const sameBatchId = 'batch_conflict_and_tombstone'
  const res = sync.push({
    batchId: sameBatchId,
    nodeId: 'mac-peer',
    mutations: [
      {
        idempotencyKey: 'mac:life_entity:ent_batch_secret:conflict',
        entityType: 'life_entity',
        entityId: 'ent_batch_secret',
        compartment: 'WORK',
        hlcTs: '0000018c00001000:0000:mac-peer',
        payload: { content: phrase, trustTier: TRUST_TIERS.T0_USER_EXPLICIT, status: 'active' },
      },
      {
        idempotencyKey: 'mac:forget_tombstone:ent_batch_secret:tombstone',
        entityType: 'forget_tombstone',
        entityId: 'ent_batch_secret',
        compartment: 'WORK',
        op: 'TOMBSTONE',
        hlcTs: '0000018c00002000:0000:mac-peer',
        payload: { reason: 'same_batch_forget' },
      },
    ],
  })
  assert.equal(res.ackedKeys.length, 2)
  const cached = store.getSyncBatch(sameBatchId)
  assert.ok(cached)
  assert.equal(JSON.stringify(cached).includes(phrase), false)
  assert.equal(JSON.stringify(cached).includes('ent_batch_secret'), false, 'tombstoned entity references must not remain in cached batch result')
  // Replaying the same batch returns the deduplicated summary without the forgotten content.
  const replay = sync.push({ batchId: sameBatchId, nodeId: 'mac-peer', mutations: [] })
  assert.equal(replay.deduplicatedBatch, true)
  assert.equal(JSON.stringify(replay).includes(phrase), false)
  assert.equal(JSON.stringify(store.pullSyncLog({ sinceSeq: 0, limit: 1000 })).includes(phrase), false)

  // Escaped entity IDs: conflict cache row from an earlier batch is structurally scrubbed on later tombstone.
  const escapedId = 'ent_"quote"\\slash'
  const escapedBatch = 'batch_escaped_legacy'
  sync.push({
    nodeId: 'cloud',
    mutations: [{
      idempotencyKey: 'seed_escaped',
      entityType: 'life_entity',
      entityId: escapedId,
      compartment: 'WORK',
      hlcTs: '0000018c00010000:0000:cloud',
      payload: { content: 'base', trustTier: TRUST_TIERS.T0_USER_EXPLICIT, status: 'active' },
    }],
  })
  store.saveSyncBatch(escapedBatch, 'mac-peer', {
    batchId: escapedBatch,
    ackedKeys: ['legacy_key'],
    rejected: [],
    conflicts: [{ entityId: escapedId, resolution: 't0_conflict_sidecar_preserved', sidecar: { incomingContent: 'second secret phrase escaped' } }],
    headSeq: 1,
    deduplicatedBatch: false,
  })
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'escaped_tombstone',
      entityType: 'forget_tombstone',
      entityId: escapedId,
      compartment: 'WORK',
      op: 'TOMBSTONE',
      hlcTs: '0000018c00012000:0000:mac-peer',
      payload: { reason: 'escaped_forget' },
    }],
  })
  assert.equal(store.getSyncBatch(escapedBatch), null)
  assert.equal(JSON.stringify(store.pullSyncLog({ sinceSeq: 0, limit: 1000 })).includes('second secret phrase escaped'), false)
  store.close()
})

test('Auth pubkey-only update persists; Mac outbox removes cached rows for tombstoned entities', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-pubkey-test-'))
  try {
    const authFile = path.join(tmpDir, 'auth.json')
    saveBridgeAuthFileAtomic(authFile, {
      dsh_dots_auth_token: 'token-a-123456',
      dsh_dots_hmac_secret: 'hmac-a-123456',
      dsh_dots_bridge_pubkey: 'pub-old',
    })
    const updated = ensureBridgeAuth({
      authFile,
      existing: { dsh_dots_bridge_pubkey: 'pub-new' },
      persist: true,
    })
    assert.equal(updated.dsh_dots_bridge_pubkey, 'pub-new')
    assert.equal(updated.persisted, true)
    const reloaded = JSON.parse(fs.readFileSync(authFile, 'utf8'))
    assert.equal(reloaded.dsh_dots_bridge_pubkey, 'pub-new')
    assert.equal(reloaded.dsh_dots_auth_token, 'token-a-123456')

    const outbox = new BridgeOutboxStore(':memory:')
    outbox.recordPulledChanges([{
      serverSeq: 7,
      entityType: 'life_entity',
      entityId: 'ent_scrub',
      payload: { content: 'forgotten phrase' },
      originNode: 'cloud',
    }])
    outbox.enqueue({ entityType: 'life_entity', entityId: 'ent_scrub', payload: { content: 'pending forgotten' } })
    assert.ok(JSON.stringify(outbox.listPulledChanges()).includes('forgotten phrase'))
    assert.equal(outbox.pendingCount(), 1)
    outbox.scrubEntity('ent_scrub')
    assert.equal(JSON.stringify(outbox.listPulledChanges()).includes('forgotten phrase'), false)
    assert.equal(outbox.pendingCount(), 0)
    outbox.close()

    // Locally enqueued forget tombstone also removes cached plaintext while keeping the tombstone queued.
    const localOutbox = new BridgeOutboxStore(':memory:')
    localOutbox.recordPulledChanges([{
      serverSeq: 9,
      entityType: 'life_entity',
      entityId: 'ent_local_forget',
      payload: { content: 'local forgotten phrase' },
      originNode: 'cloud',
    }])
    localOutbox.enqueue({ entityType: 'life_entity', entityId: 'ent_local_forget', payload: { content: 'pending edit' } })
    const forgetRes = localOutbox.enqueue({
      entityType: 'forget_tombstone',
      entityId: 'ent_local_forget',
      op: 'TOMBSTONE',
      payload: { reason: 'local_delete' },
    })
    assert.equal(forgetRes.enqueued, true)
    assert.equal(JSON.stringify(localOutbox.listPulledChanges()).includes('local forgotten phrase'), false)
    assert.equal(localOutbox.pendingCount(), 1)
    localOutbox.close()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Deploy helper loads local .env safely, prints resolved config, rejects unsupported tmpfs paths, and backup derives DATA_ROOT', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-deploy-env-'))
  try {
    const pkgCopy = path.join(tmpDir, 'pkg')
    fs.mkdirSync(path.join(pkgCopy, 'scripts'), { recursive: true })
    fs.copyFileSync(path.join(REPO_DIR, 'scripts', 'deploy-cloud.sh'), path.join(pkgCopy, 'scripts', 'deploy-cloud.sh'))
    fs.writeFileSync(path.join(pkgCopy, '.env'), [
      '# comment line',
      'PATH=/should/not/be/loaded',
      'DSH_DOTS_DATA_ROOT=/tmp/custom-dots-data',
      'DSH_DOTS_CONFIG_DIR=/tmp/custom-dots-config',
      'DSH_DOTS_HOST_PORT=4840',
      'DSH_DOTS_NODE_ID=custom-node',
      'DSH_DOTS_TELEGRAM_CHAT_ID=-100123456',
      'DSH_DOTS_TELEGRAM_ALLOWED_SENDERS=owner,12345',
      'DSH_DOTS_TELEGRAM_BIND_ADDR=127.0.0.1',
      'DSH_DOTS_TELEGRAM_HOST_PORT=9876',
      'DSH_DOTS_BACKUP_RETENTION_DAYS=30',
      'DSH_DOTS_VAULT_HOST_PATH=/run/dsh-dots-secrets/custom_vault',
      'DSH_DOTS_TELEGRAM_ENV_FILE="/run/dsh-dots-secrets/custom_tg.env" # inline comment',
      'DSH_DOTS_ALLOWED_BINDS=127.0.0.1,::1,localhost',
      'DSH_DOTS_VPN_BIND_ADDR=192.0.2.10',
      'DSH_DOTS_VPN_HOST_PORT=4841',
      'DSH_DOTS_TELEGRAM_VPN_BIND_ADDR=192.0.2.11',
      '',
    ].join('\n'))
    const cleanEnv = { PATH: process.env.PATH, HOME: tmpDir }
    const print = spawnSync('bash', [
      path.join(pkgCopy, 'scripts', 'deploy-cloud.sh'),
      '--host', 'cloud.example',
      '--print-config',
    ], { encoding: 'utf8', env: cleanEnv })
    assert.equal(print.status, 0, print.stderr)
    const resolved = Object.fromEntries(print.stdout.trim().split('\n').map(l => {
      const idx = l.indexOf('=')
      return [l.slice(0, idx), l.slice(idx + 1)]
    }))
    assert.equal(resolved.DSH_DOTS_DATA_ROOT, '/tmp/custom-dots-data')
    assert.equal(resolved.DSH_DOTS_CONFIG_DIR, '/tmp/custom-dots-config')
    assert.equal(resolved.DSH_DOTS_HOST_PORT, '4840')
    assert.equal(resolved.DSH_DOTS_NODE_ID, 'custom-node')
    assert.equal(resolved.DSH_DOTS_TELEGRAM_CHAT_ID, '-100123456')
    assert.equal(resolved.DSH_DOTS_TELEGRAM_ALLOWED_SENDERS, 'owner,12345')
    assert.equal(resolved.DSH_DOTS_TELEGRAM_HOST_PORT, '9876')
    assert.equal(resolved.DSH_DOTS_BACKUP_RETENTION_DAYS, '30')
    assert.equal(resolved.DSH_DOTS_VAULT_HOST_PATH, '/run/dsh-dots-secrets/custom_vault')
    assert.equal(resolved.DSH_DOTS_TELEGRAM_ENV_FILE, '/run/dsh-dots-secrets/custom_tg.env')
    assert.equal(resolved.DSH_DOTS_VPN_BIND_ADDR, '192.0.2.10')
    assert.equal(resolved.DSH_DOTS_VPN_HOST_PORT, '4841')
    assert.equal(resolved.DSH_DOTS_TELEGRAM_VPN_BIND_ADDR, '192.0.2.11')
    assert.equal(print.stdout.includes('should/not/be/loaded'), false)

    const scriptText = fs.readFileSync(path.join(REPO_DIR, 'scripts', 'deploy-cloud.sh'), 'utf8')
    assert.match(scriptText, /RSYNC_ARGS\+=\(--exclude "\$_protected"\)/)
    assert.match(scriptText, /backup\.env/)
    assert.match(scriptText, /export DSH_DOTS_DB_PATH=/)
    assert.match(scriptText, /DSH_DOTS_TELEGRAM_ENV_FILE\}.*systemd|sed .*telegram_mcp\.env/)
    assert.match(scriptText, /DSH_DOTS_TELEGRAM_ALLOWED_SENDERS=\$\{TELEGRAM_ALLOWED_SENDERS\}/)
    assert.match(scriptText, /DSH_DOTS_VPN_BIND_ADDR=\$\{VPN_BIND_ADDR\}/)
    assert.match(scriptText, /DSH_DOTS_TELEGRAM_VPN_BIND_ADDR=\$\{TELEGRAM_VPN_BIND_ADDR\}/)
    const gitignorePath = path.join(REPO_DIR, '.gitignore')
    if (fs.existsSync(gitignorePath)) {
      assert.match(fs.readFileSync(gitignorePath, 'utf8'), /\.data\//)
    }

    // Custom credential paths outside the tmpfs mount are rejected by the deploy helper.
    const badVault = spawnSync('bash', [
      path.join(pkgCopy, 'scripts', 'deploy-cloud.sh'),
      '--host', 'cloud.example',
      '--print-config',
    ], {
      encoding: 'utf8',
      env: { ...cleanEnv, DSH_DOTS_VAULT_HOST_PATH: '/tmp/plaintext-vault' },
    })
    assert.equal(badVault.status, 2)
    assert.match(badVault.stderr, /tmpfs credential mount/)
    const badTelegramBind = spawnSync('bash', [
      path.join(pkgCopy, 'scripts', 'deploy-cloud.sh'),
      '--host', 'cloud.example',
      '--print-config',
    ], {
      encoding: 'utf8',
      env: { ...cleanEnv, DSH_DOTS_TELEGRAM_BIND_ADDR: '0.0.0.0' },
    })
    assert.equal(badTelegramBind.status, 2)
    assert.match(badTelegramBind.stderr, /Refusing non-loopback DSH_DOTS_TELEGRAM_BIND_ADDR/)
    for (const badTmpfs of ['/run/dsh-dots-secrets/..', '/run/dsh-dots-secrets/.']) {
      const bad = spawnSync('bash', [
        path.join(pkgCopy, 'scripts', 'deploy-cloud.sh'),
        '--host', 'cloud.example',
        '--print-config',
      ], {
        encoding: 'utf8',
        env: { ...cleanEnv, DSH_DOTS_VAULT_HOST_PATH: badTmpfs },
      })
      assert.equal(bad.status, 2)
      assert.match(bad.stderr, /real credential filename|tmpfs credential mount/)
    }
    const samePaths = spawnSync('bash', [
      path.join(pkgCopy, 'scripts', 'deploy-cloud.sh'),
      '--host', 'cloud.example',
      '--print-config',
    ], {
      encoding: 'utf8',
      env: {
        ...cleanEnv,
        DSH_DOTS_VAULT_HOST_PATH: '/run/dsh-dots-secrets/same',
        DSH_DOTS_TELEGRAM_ENV_FILE: '/run/dsh-dots-secrets/same',
      },
    })
    assert.equal(samePaths.status, 2)
    assert.match(samePaths.stderr, /must differ/)

    // Duplicate slashes normalize; custom data/config dirs inside the deploy tree are rsync-protected.
    const remoteTree = spawnSync('bash', [
      path.join(pkgCopy, 'scripts', 'deploy-cloud.sh'),
      '--host', 'cloud.example',
      '--print-config',
    ], {
      encoding: 'utf8',
      env: {
        ...cleanEnv,
        DSH_DOTS_DATA_ROOT: '/srv/dsh-dots//data',
        DSH_DOTS_CONFIG_DIR: '/srv/dsh-dots//custom-config',
        DSH_DOTS_TELEGRAM_DATA_DIR: '/srv/dsh-dots//tgdata',
      },
    })
    assert.equal(remoteTree.status, 0, remoteTree.stderr)
    const treeResolved = Object.fromEntries(remoteTree.stdout.trim().split('\n').map(l => {
      const idx = l.indexOf('=')
      return [l.slice(0, idx), l.slice(idx + 1)]
    }))
    assert.equal(treeResolved.DSH_DOTS_DATA_ROOT, '/srv/dsh-dots/data')
    assert.equal(treeResolved.DSH_DOTS_CONFIG_DIR, '/srv/dsh-dots/custom-config')
    assert.equal(treeResolved.DSH_DOTS_TELEGRAM_DATA_DIR, '/srv/dsh-dots/tgdata')
    const protectedPaths = treeResolved.RSYNC_PROTECTED_PATHS.split(' ')
    for (const expected of ['/data', '/custom-config', '/tgdata']) {
      assert.ok(protectedPaths.includes(expected), `missing rsync-protected path ${expected}: ${treeResolved.RSYNC_PROTECTED_PATHS}`)
    }
    const equalRemote = spawnSync('bash', [
      path.join(pkgCopy, 'scripts', 'deploy-cloud.sh'),
      '--host', 'cloud.example',
      '--print-config',
    ], {
      encoding: 'utf8',
      env: { ...cleanEnv, DSH_DOTS_DATA_ROOT: '/srv/dsh-dots' },
    })
    assert.equal(equalRemote.status, 2)
    assert.match(equalRemote.stderr, /must not equal the install directory/)
    const dotSegments = spawnSync('bash', [
      path.join(pkgCopy, 'scripts', 'deploy-cloud.sh'),
      '--host', 'cloud.example',
      '--print-config',
    ], {
      encoding: 'utf8',
      env: {
        ...cleanEnv,
        DSH_DOTS_DATA_ROOT: '/srv/dsh-dots/./data',
        DSH_DOTS_CONFIG_DIR: '/srv/dsh-dots//custom-config/.',
      },
    })
    assert.equal(dotSegments.status, 0, dotSegments.stderr)
    const dotResolved = Object.fromEntries(dotSegments.stdout.trim().split('\n').map(l => {
      const idx = l.indexOf('=')
      return [l.slice(0, idx), l.slice(idx + 1)]
    }))
    assert.equal(dotResolved.DSH_DOTS_DATA_ROOT, '/srv/dsh-dots/data')
    assert.equal(dotResolved.DSH_DOTS_CONFIG_DIR, '/srv/dsh-dots/custom-config')
    assert.ok(dotResolved.RSYNC_PROTECTED_PATHS.split(' ').includes('/data'))
    assert.ok(dotResolved.RSYNC_PROTECTED_PATHS.split(' ').includes('/custom-config'))
    const dotEqual = spawnSync('bash', [
      path.join(pkgCopy, 'scripts', 'deploy-cloud.sh'),
      '--host', 'cloud.example',
      '--print-config',
    ], { encoding: 'utf8', env: { ...cleanEnv, DSH_DOTS_DATA_ROOT: '/srv/dsh-dots/.' } })
    assert.equal(dotEqual.status, 2)
    assert.match(dotEqual.stderr, /must not equal the install directory/)
    assert.ok(
      scriptText.indexOf('chown -R 10001:10001 "$DATA_ROOT" "$TELEGRAM_DATA_DIR"')
      > scriptText.indexOf('chown -R "$(id -un):$(id -gn)" /srv/dsh-dots'),
      'data ownership must be re-asserted after the app-tree chown',
    )

    // backup-sqlite.sh derives DB/backup paths from DSH_DOTS_DATA_ROOT.
    const backup = spawnSync('bash', [path.join(REPO_DIR, 'deploy', 'backup-sqlite.sh')], {
      encoding: 'utf8',
      env: { ...cleanEnv, DSH_DOTS_DATA_ROOT: '/tmp/custom-backup-root' },
    })
    assert.equal(backup.status, 0, backup.stderr)
    assert.match(backup.stderr, /\/tmp\/custom-backup-root\/db\/brain\.sqlite/)

    // Entrypoints use fileURLToPath (work from paths containing spaces).
    const spaced = path.join(tmpDir, 'dir with spaces')
    fs.mkdirSync(path.join(spaced, 'scripts'), { recursive: true })
    fs.mkdirSync(path.join(spaced, 'src'), { recursive: true })
    for (const file of ['src/auth.js', 'src/vault.js', 'scripts/sync-vault-to-cloud.mjs']) {
      fs.copyFileSync(path.join(REPO_DIR, file), path.join(spaced, file))
    }
    const credFile = path.join(tmpDir, 'credentials.yaml')
    fs.writeFileSync(credFile, 'refs:\n  DEEPSEEK_API_KEY: "sk-space-test-123456"\n')
    const cliSpace = spawnSync(process.execPath, [
      path.join(spaced, 'scripts', 'sync-vault-to-cloud.mjs'),
      '--dry-run',
      '--input', credFile,
      '--auth-file', path.join(tmpDir, 'auth-space.json'),
    ], { encoding: 'utf8', env: { ...cleanEnv, HOME: tmpDir } })
    assert.equal(cliSpace.status, 0, cliSpace.stderr)
    assert.ok(cliSpace.stdout.includes('dsh_vault_sync.audit'))
    const bridgeCode = fs.readFileSync(path.join(REPO_DIR, 'bridge', 'mac-bridge.js'), 'utf8')
    const syncCliCode = fs.readFileSync(path.join(REPO_DIR, 'scripts', 'sync-vault-to-cloud.mjs'), 'utf8')
    assert.equal(bridgeCode.includes('new URL(import.meta.url).pathname'), false)
    assert.equal(syncCliCode.includes('new URL(import.meta.url).pathname'), false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
