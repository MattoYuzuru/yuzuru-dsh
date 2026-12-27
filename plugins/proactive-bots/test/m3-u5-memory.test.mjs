import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLearning } from '../core/dive/learning.js';
import { createPractice } from '../core/dive/practice.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { buildPrimeManifest } from '../core/domain/prime-bootstrap.js';

test('U5 migrates legacy deepdive-skills.json to DendrEM procedural_skill via BotMemoryService and preserves AWM fields', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dive-u5-'));
  const sqliteStore = new SqliteDendremStore({ dbPath: join(dir, 'dendrem.sqlite') });
  const botMemory = new BotMemoryService(sqliteStore);
  const redactor = new RedactionEngine();
  const repository = new MemoryProactiveRepository();
  const bot = buildPrimeManifest();
  await repository.saveBot(bot);

  t.after(async () => {
    sqliteStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Seed a legacy deepdive-skills.json file
  const legacySkillId = 'legacy-skill-1';
  await writeFile(join(dir, 'deepdive-skills.json'), JSON.stringify({
    schema: 1,
    skills: [{
      id: legacySkillId,
      botId: bot.id,
      source: 'window',
      observations: 2,
      revision: 3,
      updatedAt: '2026-12-27T10:00:00.000Z',
      reviewed: true,
      approved: true,
      cloud: false,
      versions: [{
        number: 1,
        createdAt: '2026-12-27T10:00:00.000Z',
        reason: 'recording',
        title: 'Export monthly report',
        trigger: 'Monthly report export',
        outcome: 'Report saved to PDF',
        params: ['month'],
        steps: [
          {
            app: 'Numbers',
            text: 'Filter by {{month}}',
            origin: 'note',
            bundleId: 'com.apple.iWork.Numbers',
            axRole: 'AXButton',
            axIdentifier: 'Filter',
            preconditionCue: 'Table open',
            actionOp: 'press',
            postconditionCue: 'Filter popover visible',
            rationale: 'Restrict rows to target month',
          },
        ],
      }],
    }],
  }), { mode: 0o600 });

  const learning = createLearning({ dataDir: dir, sqliteStore, botMemory, redactor, repository });

  // GET triggers one-time idempotent migration into BotMemoryService procedural_skill
  const { skills } = await learning.handle({ method: 'GET', query: new URLSearchParams({ botId: bot.id }) });
  assert.equal(skills.length, 1);
  assert.equal(skills[0].id, legacySkillId);
  assert.equal(skills[0].approved, true);
  assert.equal(skills[0].version.steps[0].bundleId, 'com.apple.iWork.Numbers');
  assert.equal(skills[0].version.steps[0].actionOp, 'press');
  assert.equal(skills[0].version.steps[0].axIdentifier, 'Filter');

  // Verify persisted inside DendrEM BotMemoryService
  const stored = botMemory.listSkillRecords(bot.id);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].layer, 'procedural_skill');
  assert.equal(stored[0].trustTier, 'T2_CONFIRMED');
  assert.equal(stored[0].syncPolicy, 'mac_only');

  // Verify skill.revoke -> skill.approve works cleanly on DendrEM backend
  const revoked = await learning.handle({
    method: 'POST',
    body: { action: 'skill.revoke', botId: bot.id, id: legacySkillId, revision: skills[0].revision },
  });
  assert.equal(revoked.skill.approved, false);
  const storedRevoked = botMemory.getSkillRecord(bot.id, legacySkillId);
  assert.equal(storedRevoked.trustTier, 'T2_PROPOSED');

  // Re-approve with cloud: true
  const reapproved = await learning.handle({
    method: 'POST',
    body: { action: 'skill.approve', botId: bot.id, id: legacySkillId, revision: revoked.skill.revision, cloud: true },
  });
  assert.equal(reapproved.skill.approved, true);
  assert.equal(reapproved.skill.cloud, true);
  assert.equal(botMemory.getSkillRecord(bot.id, legacySkillId).syncPolicy, 'cloud_mirror');

  // Recall returns checklist with AWM actionOp/bundleId metadata
  const recalled = await learning.recall({ botId: bot.id, query: 'Export monthly report', localOnly: false });
  assert.match(recalled, /com\.apple\.iWork\.Numbers/);
  assert.match(recalled, /press/);
});

test('practice.js records per-step episodic_run outcomes and T2_PROPOSED Reflexion notes on failure', async t => {
  const sqliteStore = new SqliteDendremStore();
  const botMemory = new BotMemoryService(sqliteStore);
  const redactor = new RedactionEngine();
  const repository = new MemoryProactiveRepository();
  const bot = buildPrimeManifest();
  await repository.saveBot(bot);

  t.after(() => sqliteStore.close());

  const learning = createLearning({ dataDir: ':memory:', sqliteStore, botMemory, redactor, repository });
  const ingested = await learning.ingest({
    botId: bot.id,
    source: 'demo',
    locale: 'en',
    events: [
      { kind: 'note', atMs: 0, app: 'Numbers', labels: [], note: 'Open "Deliveries" report' },
      { kind: 'note', atMs: 1000, app: 'Numbers', labels: [], note: 'Export report as "PDF"' },
    ],
  });
  const [{ id, revision }] = (await learning.handle({ method: 'GET', query: new URLSearchParams({ botId: bot.id }) })).skills;
  await learning.handle({ method: 'POST', body: { action: 'skill.approve', botId: bot.id, id, revision } });

  const practice = createPractice({
    services: { botMemory, redactor, repository, dataDir: ':memory:' },
    learning,
    active: async () => bot,
    native: async () => ({ send() {}, close() {} }),
    supported: true,
    now: Date.now,
    config: b => ({ language: b.language || 'en', mode: 'local', style: 'whale', palette: 'sapphire', exclusions: [] }),
    privateText: () => false,
    checkSource: () => {},
  });

  // 1. Start practice and advance step -> records episodic_run
  const started = await practice.handle({
    action: 'practice.start',
    botId: bot.id,
    id,
    revision: revision + 1,
    surface: 'list',
  });
  const nextRes = await practice.handle({
    action: 'practice.next',
    botId: bot.id,
    id: started.practice.id,
    version: started.practice.version,
  });
  assert.equal(nextRes.practice.step, 2);
  const episodes = botMemory.list(bot.id, { layer: 'episodic_run' });
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].trustTier, 'T1_VERIFIED_LOCAL');

  // 2. Simulate capture/revocation failure -> records T2_PROPOSED Reflexion semantic_note
  practice.invalidate({ botId: bot.id, id });
  const reflexions = botMemory.list(bot.id, { layer: 'semantic_note' });
  assert.equal(reflexions.length, 1);
  assert.equal(reflexions[0].trustTier, 'T2_PROPOSED');
  assert.match(reflexions[0].title, /Reflexion: Practice revoked/);
});
