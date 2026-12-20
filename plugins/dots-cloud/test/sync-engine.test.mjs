import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'
import { CloudStore, TAINT_RANK, TRUST_TIERS } from '../src/store.js'
import { compareHlc, formatHlc, SyncEngine } from '../src/sync-engine.js'

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex')

test('SyncEngine: batchId dedup, monotonic server_seq pull, ForgetTombstone anti-zombie, and No Taint Laundering', () => {
  const store = new CloudStore(':memory:')
  const sync = new SyncEngine(store, { nodeId: 'cloud' })

  const t1 = formatHlc(1_700_000_001_000, 0, 'mac-peer')
  const t2 = formatHlc(1_700_000_002_000, 0, 'cloud')
  const t3 = formatHlc(1_700_000_003_000, 0, 'mac-peer')
  assert.ok(compareHlc(t1, t2) < 0)
  assert.ok(compareHlc(t2, t3) < 0)

  // 1. Push batch with idempotent batchId
  const push1 = sync.push({
    batchId: 'batch-001',
    nodeId: 'mac-peer',
    mutations: [
      {
        idempotencyKey: 'k1',
        entityType: 'life_entity',
        entityId: 'mem_1',
        compartment: 'PROJECTS',
        op: 'UPSERT',
        hlcTs: t1,
        payload: { content: 'Initial project fact', trustTier: TRUST_TIERS.T3_EXTERNAL_UNTRUSTED },
      },
      {
        idempotencyKey: 'k2',
        entityType: 'forensic_event',
        entityId: 'for_1',
        compartment: 'PROJECTS',
        op: 'UPSERT',
        hlcTs: t1,
        payload: { eventType: 'web_scrape', data: { url: 'https://example.com' } },
      },
    ],
  })
  assert.equal(push1.ackedKeys.length, 2)
  assert.equal(push1.deduplicatedBatch, false)
  assert.equal(push1.headSeq, 2)

  // Replay exact same batchId -> deduplicated, headSeq unchanged!
  const push1Replay = sync.push({
    batchId: 'batch-001',
    nodeId: 'mac-peer',
    mutations: [{ idempotencyKey: 'k1', entityType: 'life_entity', entityId: 'mem_1', payload: {} }],
  })
  assert.equal(push1Replay.deduplicatedBatch, true)
  assert.equal(store.getHeadServerSeq(), 2)

  // 2. No Taint Laundering: newer update claiming T1_VERIFIED_LOCAL CANNOT lower T3 taint floor!
  sync.push({
    batchId: 'batch-002',
    nodeId: 'cloud',
    mutations: [{
      idempotencyKey: 'k3',
      entityType: 'life_entity',
      entityId: 'mem_1',
      compartment: 'PROJECTS',
      op: 'UPSERT',
      hlcTs: t2,
      payload: { content: 'Summarized version', trustTier: TRUST_TIERS.T1_VERIFIED_LOCAL, taintLevel: 1 },
    }],
  })
  const afterTaintCheck = store.getLifeEntity('mem_1')
  assert.equal(afterTaintCheck.taintLevel, TAINT_RANK.T3_EXTERNAL_UNTRUSTED)
  assert.equal(afterTaintCheck.trustTier, TRUST_TIERS.T3_EXTERNAL_UNTRUSTED)

  // 3. ForgetTombstone wins permanently against zombie resurrection (even with higher HLC!)
  sync.push({
    batchId: 'batch-003',
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'k4',
      entityType: 'forget_tombstone',
      entityId: 'mem_1',
      compartment: 'PROJECTS',
      op: 'TOMBSTONE',
      hlcTs: t2,
      payload: { reason: 'user_deleted_markdown' },
    }],
  })
  assert.equal(store.isTombstoned('mem_1'), true)
  assert.equal(store.getLifeEntity('mem_1').status, 'forgotten')

  const zombieAttempt = sync.push({
    batchId: 'batch-004',
    nodeId: 'cloud',
    mutations: [{
      idempotencyKey: 'k5',
      entityType: 'life_entity',
      entityId: 'mem_1',
      compartment: 'PROJECTS',
      op: 'UPSERT',
      hlcTs: t3,
      payload: { content: 'Zombie resurrection attempt', status: 'active' },
    }],
  })
  assert.equal(zombieAttempt.conflicts.length, 1)
  assert.equal(zombieAttempt.conflicts[0].resolution, 'tombstone_wins_zombie_blocked')
  assert.equal(store.getLifeEntity('mem_1').status, 'forgotten')

  // 4. Monotonic server_seq pull excluding own node
  const pulled = sync.pull({ sinceSeq: 0, excludeNodeId: 'mac-peer' })
  assert.ok(pulled.changes.every(c => c.originNode !== 'mac-peer'))
  assert.ok(pulled.changes.length >= 2)

  store.close()
})

test('SyncEngine: rejects OwnerLocalOnly / CONFIDENTIAL_NDA / SECRET_NO_MEMORY compartments', () => {
  const store = new CloudStore(':memory:')
  const sync = new SyncEngine(store)

  const res = sync.push({
    batchId: 'batch-privacy',
    nodeId: 'mac-peer',
    mutations: [
      {
        idempotencyKey: 'p1',
        entityType: 'life_entity',
        entityId: 'nda_doc_1',
        compartment: 'CONFIDENTIAL_NDA/client-x',
        payload: { content: 'Strict NDA secret' },
      },
      {
        idempotencyKey: 'p2',
        entityType: 'life_entity',
        entityId: 'secret_no_mem_1',
        compartment: 'SECRET_NO_MEMORY',
        payload: { content: 'Private key notes' },
      },
      {
        idempotencyKey: 'p3',
        entityType: 'life_entity',
        entityId: 'local_only_1',
        compartment: 'PERSONAL',
        payload: { content: 'Mac only note', syncPolicy: 'mac_only', ownerLocalOnly: true },
      },
    ],
  })

  assert.equal(res.ackedKeys.length, 0)
  assert.equal(res.rejected.length, 3)
  assert.ok(res.rejected.every(r => r.reason === 'compartment_mac_only_denied'))
  assert.equal(store.getLifeEntity('nda_doc_1'), null)
  assert.equal(store.getLifeEntity('secret_no_mem_1'), null)
  assert.equal(store.getLifeEntity('local_only_1'), null)
  assert.equal(store.getHeadServerSeq(), 0)

  store.close()
})

test('SyncEngine: SOUL.md & T0_USER_EXPLICIT never-lose-user-edit 3-way merge + conflict sidecar + daily_tasks LWW', () => {
  const store = new CloudStore(':memory:')
  const sync = new SyncEngine(store)

  const baseSoul = '# SOUL\n## Tone\nDirect and concise.\n## Schedule\nWake at 08:00.'
  const baseHash = sha256(baseSoul)

  // Seed canonical SOUL.md
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 's0',
      entityType: 'soul',
      entityId: 'SOUL.md',
      payload: { content: baseSoul, trustTier: TRUST_TIERS.T0_USER_EXPLICIT },
    }],
  })

  // 1. Non-T0 autonomous Dot edit MUST NOT overwrite SOUL.md -> routed to approval!
  const agentAttempt = sync.push({
    nodeId: 'cloud',
    mutations: [{
      idempotencyKey: 's_agent',
      entityType: 'soul',
      entityId: 'SOUL.md',
      payload: { content: 'Agent tried rewriting SOUL!', trustTier: TRUST_TIERS.T2_PROPOSED },
    }],
  })
  assert.equal(agentAttempt.conflicts[0].resolution, 'soul_non_t0_routed_to_approval')
  assert.equal(store.getSoulDocument('SOUL.md').content, baseSoul)
  assert.equal(store.listApprovals({ status: 'pending' }).length, 1)

  // 2. Non-overlapping concurrent T0 edits -> clean 3-way merge!
  const macEdit = '# SOUL\n## Tone\nDirect, concise, Russian preferred.\n## Schedule\nWake at 08:00.'
  const mobileEdit = '# SOUL\n## Tone\nDirect and concise.\n## Schedule\nWake at 08:30.'
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 's1',
      entityType: 'soul',
      entityId: 'SOUL.md',
      payload: { content: macEdit, baseSha256: baseHash, trustTier: TRUST_TIERS.T0_USER_EXPLICIT },
    }],
  })
  const mergeRes = sync.push({
    nodeId: 'mobile-peer',
    mutations: [{
      idempotencyKey: 's2',
      entityType: 'soul',
      entityId: 'SOUL.md',
      payload: { content: mobileEdit, baseContent: baseSoul, baseSha256: baseHash, trustTier: TRUST_TIERS.T0_USER_EXPLICIT },
    }],
  })
  assert.equal(mergeRes.conflicts.length, 0)
  const mergedDoc = store.getSoulDocument('SOUL.md')
  assert.ok(mergedDoc.content.includes('Russian preferred.'))
  assert.ok(mergedDoc.content.includes('Wake at 08:30.'))

  // 3. Overlapping concurrent edit on same section -> preserve canonical + save conflict sidecar!
  const overlapEdit = '# SOUL\n## Tone\nVerbose poetic style.\n## Schedule\nWake at 08:00.'
  const sidecarRes = sync.push({
    nodeId: 'mobile-peer',
    mutations: [{
      idempotencyKey: 's3',
      entityType: 'soul',
      entityId: 'SOUL.md',
      payload: { content: overlapEdit, baseContent: baseSoul, baseSha256: baseHash, trustTier: TRUST_TIERS.T0_USER_EXPLICIT },
    }],
  })
  assert.equal(sidecarRes.conflicts.length, 1)
  assert.equal(sidecarRes.conflicts[0].resolution, 'soul_conflict_sidecar')
  const finalSoul = store.getSoulDocument('SOUL.md')
  assert.equal(finalSoul.content, mergedDoc.content) // Canonical untouched!
  assert.equal(finalSoul.conflicts.length, 1)
  assert.equal(finalSoul.conflicts[0].incomingContent, overlapEdit)

  // 4. daily_task tie-breaker (`done` wins tie over `open`)
  const sameTs = formatHlc(1_700_000_010_000, 0, 'mac-peer')
  const sameTsTg = formatHlc(1_700_000_010_000, 0, 'telegram')
  sync.push({
    nodeId: 'mac-peer',
    mutations: [{
      idempotencyKey: 'dt1',
      entityType: 'daily_task',
      entityId: 'task-42',
      hlcTs: sameTs,
      payload: { dateKey: '2026-12-18', title: 'Deploy Wave 1C', status: 'open', notes: 'From Mac' },
    }],
  })
  sync.push({
    nodeId: 'telegram',
    mutations: [{
      idempotencyKey: 'dt2',
      entityType: 'daily_task',
      entityId: 'task-42',
      hlcTs: sameTsTg,
      payload: { status: 'done', notes: 'Done via Telegram' },
    }],
  })
  const task = store.getDailyTask('task-42')
  assert.equal(task.status, 'done')
  assert.ok(task.notes.includes('From Mac'))
  assert.ok(task.notes.includes('Done via Telegram'))

  store.close()
})
