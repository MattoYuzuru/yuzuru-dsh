import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  validateBotManifest,
  validateBotSoul,
  validateHandoffEnvelope,
  validateLifeGraphEdge,
  validateLifeGraphEntity,
  validateModelRoutingPolicy,
  validateRiskOverrides,
  validateSecretBinding,
  validateTriggerSpec,
} from '../core/domain/schemas.js';
import { BOT_TEMPLATES, instantiateTemplate, listBotTemplates } from '../core/domain/templates.js';
import { ensurePrimeBootstrapped, PRIME_BOT_ID } from '../core/domain/prime-bootstrap.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { DomainProactiveRepository } from '../core/storage/domain-repository.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { ConflictError, SecurityInvariantError } from '../core/shared/errors.js';
import { createUlid } from '../core/shared/ids.js';
import { canonicalJson, keyedFingerprint, sha256Hex } from '../core/shared/hash.js';
import { createDisposalFence, getRootParkingStore } from '../core/shared/cordis-utils.js';

test('Shared utilities: deterministic ULID, canonical hashing, keyed fingerprint, disposal fence, WeakMap parking', () => {
  const u1 = createUlid({ nowMs: 1_700_000_000_000, rng: i => (i % 7) / 10 });
  const u2 = createUlid({ nowMs: 1_700_000_000_000, rng: i => (i % 7) / 10 });
  assert.equal(u1, u2);
  assert.equal(u1.length, 26);

  assert.equal(canonicalJson({ b: 1, a: { d: 4, c: 3 } }), canonicalJson({ a: { c: 3, d: 4 }, b: 1 }));
  assert.equal(sha256Hex({ b: 1, a: 2 }), sha256Hex({ a: 2, b: 1 }));
  const fp1 = keyedFingerprint('secret-key', 'payload');
  const fp2 = keyedFingerprint('secret-key', 'payload');
  const fp3 = keyedFingerprint('other-key', 'payload');
  assert.equal(fp1, fp2);
  assert.notEqual(fp1, fp3);

  const root = {};
  const slotA = getRootParkingStore({ root }, 'dots');
  slotA.set('paused', true);
  assert.equal(getRootParkingStore({ root }, 'dots').get('paused'), true);

  const fence = createDisposalFence('test');
  fence.assertAlive();
  fence.dispose();
  assert.throws(() => fence.assertAlive(), /disposed/i);
});

test('Hard Schema Invariant: L4 risk tier can NEVER be set to autonomous', () => {
  assert.throws(
    () => validateRiskOverrides({ L4: 'autonomous' }),
    err => err instanceof SecurityInvariantError && /L4.*autonomous/i.test(err.message),
  );

  assert.throws(
    () => validateBotManifest({
      name: 'Unsafe Bot',
      governance: { riskOverrides: { L0: 'autonomous', L4: 'autonomous' } },
    }),
    err => err instanceof SecurityInvariantError,
  );

  const valid = validateBotManifest({ name: 'Safe Bot' });
  assert.equal(valid.governance.riskOverrides.L4, 'ask_first');
  assert.equal(valid.modelRouting.billingPolicy, 'subscription_first');
  assert.deepEqual(valid.modelRouting.failoverLadder, [
    'same_tier_subscription',
    'adjacent_subscription',
    'free_local',
    'pause_and_ask',
  ]);
  assert.equal(valid.modelRouting.cashGuard.hardCapDailyUsd, 5.0);
  assert.equal(valid.modelRouting.quotaGuard.antigravity3pFloorPercent, 20);
});

test('Security Schema Validation: forbidden FS roots, plaintext secrets rejected, NDA forces mac_only', () => {
  assert.throws(
    () => validateBotManifest({
      name: 'Root FS Bot',
      capabilities: { filesystem: { mode: 'workspace_write', allowedRoots: ['/'] } },
    }),
    SecurityInvariantError,
  );

  assert.throws(
    () => validateSecretBinding({
      handle: 'gh',
      credentialRecordId: 'cred_1',
      injectionMode: 'http_header',
      allowedHosts: ['api.github.com'],
      secret: 'ghp_should_never_pass',
    }),
    SecurityInvariantError,
  );

  assert.throws(
    () => validateSecretBinding({
      handle: 'wildcard_bad',
      credentialRecordId: 'cred_1',
      injectionMode: 'http_header',
      allowedHosts: ['*'],
    }),
    SecurityInvariantError,
  );

  const ndaEntity = validateLifeGraphEntity({
    canonicalName: 'Secret Acquisition',
    compartment: 'CONFIDENTIAL_NDA',
    syncPolicy: 'cloud_mirror', // MUST be forcibly downgraded to mac_only!
  });
  assert.equal(ndaEntity.syncPolicy, 'mac_only');

  const secretEdge = validateLifeGraphEdge({
    fromEntityId: 'ent_1',
    toEntityId: 'ent_2',
    relation: 'owns',
    compartment: 'SECRET_NO_MEMORY',
    syncPolicy: 'cloud_mirror',
  });
  assert.equal(secretEdge.syncPolicy, 'mac_only');

  const handoff = validateHandoffEnvelope({
    missionId: 'msn_1',
    botId: 'bot_1',
    locality: 'LocalBound',
    requiredCapability: 'local.agent_chrome',
  });
  assert.equal(handoff.locality, 'LocalBound');
  assert.equal(handoff.fencingEpoch, 1);

  const routing = validateModelRoutingPolicy({});
  assert.equal(routing.billingPolicy, 'subscription_first');
  assert.equal(routing.cashGuard.blockOver272kCashCliff, true);

  const soul = validateBotSoul({ botId: 'bot_1', identity: 'Research helper' });
  assert.ok(soul.rawMarkdown.includes('Research helper'));

  const cronTrig = validateTriggerSpec({
    botId: 'bot_1',
    kind: 'cron',
    cron: { expression: '15 8 * * *', timezone: 'UTC' },
    promptTemplate: 'Morning check',
  });
  assert.equal(cronTrig.cron.expression, '15 8 * * *');
});

test('Prime bootstrap + scheduled and manual bot presets instantiate cleanly', async () => {
  const repo = new MemoryProactiveRepository();
  const prime = await ensurePrimeBootstrapped(repo);
  assert.equal(prime.id, PRIME_BOT_ID);
  assert.equal(prime.immutableSystemBot, true);
  assert.equal(prime.role, 'chief_meta');

  // Idempotent re-bootstrap
  const prime2 = await ensurePrimeBootstrapped(repo);
  assert.equal(prime2.id, PRIME_BOT_ID);

  const templates = listBotTemplates();
  assert.equal(templates.length, 10);
  const expectedIds = ['morning-chief', 'inbox-radar', 'research-scout', 'market-monitor', 'habit-coach', 'devops-guardian', 'learning-guide', 'choice-guide', 'writing-editor', 'meeting-notes'];
  assert.deepEqual(templates.map(t => t.id), expectedIds);

  for (const tpl of BOT_TEMPLATES) {
    const bundle = instantiateTemplate(tpl.id);
    assert.equal(bundle.manifest.governance.riskOverrides.L4, 'ask_first');
    assert.equal(bundle.manifest.modelRouting.billingPolicy, 'subscription_first');
    assert.ok(bundle.soul.identity.length > 10);
    assert.equal(bundle.triggers.length, expectedIds.indexOf(tpl.id) < 6 ? 1 : 0);
  }
});

test('MemoryProactiveRepository & DomainProactiveRepository enforce CAS revision & FIFO serialization', async () => {
  const memRepo = new MemoryProactiveRepository();
  const bot = await memRepo.saveBot(validateBotManifest({ id: 'bot_cas', name: 'CAS Bot', slug: 'cas-bot' }));
  assert.equal(bot.revision, 1);

  const updated = await memRepo.saveBot({ ...bot, name: 'CAS Bot v2' }, { expectedRevision: 1 });
  assert.equal(updated.revision, 2);

  await assert.rejects(
    () => memRepo.saveBot({ ...bot, name: 'Stale write' }, { expectedRevision: 1 }),
    ConflictError,
  );

  // Mock @deepseek-ai/dsh-storage-domain handle
  const makeMockTable = () => {
    const map = new Map();
    return {
      get: k => map.get(k),
      put: async (k, v) => { map.set(k, structuredClone(v)); },
      delete: async k => map.delete(k),
      keys: () => map.keys(),
      entries: () => map.entries(),
    };
  };
  const makeMockDomain = () => {
    const tables = new Map();
    return {
      table: name => {
        if (!tables.has(name)) tables.set(name, makeMockTable());
        return tables.get(name);
      },
      close: async () => {},
    };
  };
  const mockStorageDomain = { open: async () => makeMockDomain() };
  const domRepo = await DomainProactiveRepository.open(mockStorageDomain);
  const domBot = await domRepo.saveBot(validateBotManifest({ id: 'bot_dom', name: 'Dom Bot', slug: 'dom-bot' }));
  assert.equal((await domRepo.getBot('bot_dom')).name, 'Dom Bot');
  await assert.rejects(
    () => domRepo.saveBot({ ...domBot, name: 'Stale' }, { expectedRevision: 99 }),
    ConflictError,
  );
  await domRepo.close();
});

test('SqliteDendremStore: WAL mode on disk, Layer A forensic JSONL mirror, FTS5, warm vector cap + cold archive, 2-table SQL rescoring, snapshots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dendrem-'));
  const dbPath = join(dir, 'brain.sqlite');
  const jsonlPath = join(dir, 'forensic.jsonl');

  try {
    const store = new SqliteDendremStore({
      dbPath,
      forensicJsonlPath: jsonlPath,
      maxActiveVectors: 5, // small cap to test overflow eviction into cold_archive_index!
    });

    assert.equal(store.getJournalMode().toLowerCase(), 'wal');

    // Layer A forensic ledger + JSONL export mirror
    store.appendForensicEvent({
      actor: 'user',
      botId: 'bot_1',
      eventType: 'observation',
      payload: { fact: 'Tokyo flight budget under 65k RUB' },
    });
    const jsonlDisk = readFileSync(jsonlPath, 'utf8').trim();
    assert.ok(jsonlDisk.includes('Tokyo flight budget'));
    assert.ok(store.exportForensicJsonl().includes('Tokyo flight budget'));

    // Insert 8 edges + warm vectors -> cap=5 must evict 3 to cold_archive_index!
    for (let i = 1; i <= 8; i++) {
      const edge = validateLifeGraphEdge({
        id: `edge_${i}`,
        fromEntityId: 'ent_user',
        toEntityId: `ent_item_${i}`,
        relation: 'tracks',
        summaryText: i === 7 ? 'Tokyo Shinkansen rail pass research' : `Item number ${i} note`,
        trustTier: 'T0_USER_EXPLICIT',
        status: 'confirmed',
        weight: i * 0.1,
      });
      store.upsertEdge(edge);
      store.upsertWarmVector({
        recordId: edge.id,
        recordKind: 'edge',
        compartment: edge.compartment,
        text: edge.summaryText,
        salience: i * 0.1,
      });
    }

    assert.equal(store.getWarmVectorCount(), 5);
    assert.equal(store.listColdArchiveIndex().length, 3);
    assert.ok(store.getColdArchiveIndexBytes() > 0);

    // FTS5 search
    const ftsHits = store.searchEdgesFts('Shinkansen');
    assert.equal(ftsHits.length, 1);
    assert.equal(ftsHits[0].edge.id, 'edge_7');

    // 2-table SQL vector rescoring
    const vecHits = store.searchEdgeVectorsTwoTable('Tokyo Shinkansen rail');
    assert.ok(vecHits.length > 0);
    assert.equal(vecHits[0].edge.id, 'edge_7');

    // Snapshot & 1-click rollback
    const snap = store.createSnapshot('before-mutation');
    store.deleteEdgeRaw('edge_7');
    assert.equal(store.getEdgeRaw('edge_7'), null);
    store.restoreSnapshot(snap.snapshotId);
    assert.equal(store.getEdgeRaw('edge_7')?.id, 'edge_7');

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
