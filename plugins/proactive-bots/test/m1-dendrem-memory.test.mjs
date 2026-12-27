import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { DomainProactiveRepository } from '../core/storage/domain-repository.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { BotMemoryService, HotBeliefState } from '../core/memory/bot-memory-service.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { buildRecallBlock } from '../core/memory/recall-engine.js';
import { buildInjectPlan } from '../core/memory/inject-plan.js';
import { savedStatementCommand } from '../core/memory/saved-command.js';
import { CrossBotMemoryProtocol } from '../core/memory/cross-bot-protocol.js';
import { NightlyDreamer } from '../core/memory/dreamer.js';
import { foldCyrillic, buildFtsMatchQuery, ruStem } from '../core/memory/cyrillic-fold.js';
import { AuditLedger } from '../core/security/audit-ledger.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { validateBotManifest } from '../core/domain/schemas.js';
import { PolicyDeniedError, SecurityInvariantError } from '../core/shared/errors.js';

function createTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dots-m1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeStorageDomain() {
  const tables = new Map();
  const makeTable = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    const map = tables.get(name);
    return {
      get: k => map.get(k),
      put: async (k, v) => { map.set(k, v); },
      delete: async k => map.delete(k),
      entries: () => map.entries(),
      keys: () => map.keys(),
    };
  };
  return { table: makeTable, close: async () => {} };
}

test('U1: prepared statement cache, Russian ё/е & irregular morphology FTS5, and literalTerms across all personal queries', async t => {
  const dir = createTempDir(t);
  let ms = Date.parse('2026-05-01T12:00:00Z');
  const clock = () => new Date(ms);
  const store = new SqliteDendremStore({ dbPath: join(dir, 'm1.sqlite'), clock });
  t.after(() => store.close());

  const dendrem = new DendremService(store, { clock });
  const botMemory = new BotMemoryService(store, { clock });
  const ingestor = new AutoMemoryIngestor({ sqliteStore: store, dendrem, botMemory, clock });
  const bot = {
    id: 'dot-ru',
    memoryScope: {
      allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
      lifeGraphReadSlices: ['personal', 'work'],
    },
  };

  // Prepared statement cache populated and reused
  assert.ok(store._stmtCache instanceof Map);
  const s1 = store._stmt('SELECT COUNT(*) AS cnt FROM warm_vectors');
  const s2 = store._stmt('SELECT COUNT(*) AS cnt FROM warm_vectors');
  assert.equal(s1, s2);
  assert.ok(store._stmtCache.size > 0);

  // Store raw text containing `ё` and oblique Russian nouns/irregular stems
  await ingestor.ingestTurn({
    bot,
    runId: 'ru-1',
    source: 'user_chat',
    trustedUserText: true,
    userText: 'Мой отчёт по самолёту готов. Я купил зелёного чая и встретил друзей два дня назад.',
  });

  // Raw display text must preserve `ё` untouched
  const storedTurn = store.findTurn(bot.id, 'ru-1');
  assert.match(storedTurn.content, /отчёт по самолёту/);
  assert.match(storedTurn.content, /зелёного чая/);

  // Personal queries (NOT explicitSearch!) must match `ё` via `е` AND oblique stems
  const q1 = await buildRecallBlock(ingestor, { bot, queryText: 'Что там с моим отчетом по самолету?' });
  assert.match(q1.markdown, /отчёт по самолёту/);

  const q2 = await buildRecallBlock(ingestor, { bot, queryText: 'Что у меня про чай?' });
  assert.match(q2.markdown, /зелёного чая/);

  const q3 = await buildRecallBlock(ingestor, { bot, queryText: 'Что я делал в этот день?' });
  assert.match(q3.markdown, /два дня назад/);

  // Legacy DB row ё<->е OR-expansion
  const ftsQuery = buildFtsMatchQuery('отчет самолет');
  assert.match(ftsQuery, /"отчет"\*/);
  assert.match(ftsQuery, /"отчёт"\*/);
  assert.match(ftsQuery, /"самолёт"\*/);

  // Simulate legacy un-folded FTS row directly in life_edges_fts
  store.upsertEdge({
    id: 'edge_legacy_yo',
    fromEntityId: 'ent_user_self',
    toEntityId: 'ent_plane',
    relation: 'tracks',
    summaryText: 'Полёты на вертолёте',
    compartment: 'PERSONAL_PRIVATE',
    trustTier: 'T0_USER_EXPLICIT',
    status: 'confirmed',
    provenance: { sourceKind: 'user_chat', botId: bot.id },
    createdAt: clock().toISOString(),
    updatedAt: clock().toISOString(),
  });
  store.db.prepare('UPDATE life_edges_fts SET summary_text_norm = ? WHERE edge_id = ?').run('', 'edge_legacy_yo');
  const legacyHits = store.searchEdgesFts('полеты вертолет', { promptOnly: true });
  assert.ok(legacyHits.some(h => h.edge.id === 'edge_legacy_yo'));

  // foldCyrillic preserves tokens + expands K=V+fact
  const folded = foldCyrillic('Меня зовут Алиса, отчёт готов', { relation: 'name_is' });
  assert.ok(folded.includes('алиса'));
  assert.ok(folded.includes('отчет'));
  assert.ok(folded.includes('имя'));

  // Cache size stays bounded
  assert.ok(store._stmtCache.size <= 512);
});

test('U1: un-gated two-phase searchEdgeVectorsTwoTable + RRF (k=60) inside (compartment, syncPolicy) boundaries', () => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  const dendrem = new DendremService(store);
  dendrem.registerBotAccessProfile('b1', {
    allowedCompartments: ['PUBLIC', 'INTERNAL', 'CONFIDENTIAL_NDA'],
    lifeGraphReadSlices: ['*'],
  });

  // Insert 200 edges; verify un-gated vector scan works without candidateIds
  for (let i = 0; i < 200; i++) {
    const isTarget = i === 137;
    const isNda = i < 10;
    dendrem.upsertEdge({
      id: `e_${i}`,
      fromEntityId: 'ent_user',
      toEntityId: `ent_${i}`,
      relation: 'note',
      summaryText: isTarget ? 'Quantum photonics lab notes' : (isNda ? `Quantum NDA secret ${i}` : `Ordinary journal entry ${i}`),
      compartment: isNda ? 'CONFIDENTIAL_NDA' : 'INTERNAL',
      syncPolicy: isNda ? 'mac_only' : 'cloud_mirror',
      trustTier: 'T0_USER_EXPLICIT',
      status: 'confirmed',
    }, { caller: 'user' });
  }

  // Un-gated vector search (no candidateIds)
  const vecOnly = store.searchEdgeVectorsTwoTable('Quantum photonics lab', { limit: 5, isLocalRoute: false });
  assert.equal(vecOnly[0].edge.id, 'e_137');
  assert.equal(vecOnly.some(h => h.edge.compartment === 'CONFIDENTIAL_NDA'), false);

  // RRF fusion in DendremService.search() within identical (compartment, syncPolicy) boundaries
  const localHits = dendrem.search('b1', 'Quantum photonics', { limit: 10, isLocalRoute: true });
  const remoteHits = dendrem.search('b1', 'Quantum photonics', { limit: 10, isLocalRoute: false });
  const targetLocal = localHits.find(h => h.edge.id === 'e_137');
  const targetRemote = remoteHits.find(h => h.edge.id === 'e_137');
  assert.ok(targetLocal);
  assert.ok(targetRemote);
  // CONFIDENTIAL_NDA/mac_only ranks must not alter INTERNAL/cloud_mirror RRF score!
  assert.equal(targetLocal.rrfScore, targetRemote.rrfScore);
  store.close();
});

test('U2: ingestVoiceCall keeps Active Context Digest untainted, saves full summary as episodic_run + semantic_note', async () => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  const dendrem = new DendremService(store);
  const botMemory = new BotMemoryService(store);
  const ingestor = new AutoMemoryIngestor({ sqliteStore: store, dendrem, botMemory });
  const bot = { id: 'b_voice', memoryScope: { allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'] } };

  // Pre-seed clean Active Context Digest
  await ingestor.ingestTurn({
    bot,
    runId: 'clean-1',
    source: 'user_chat',
    trustedUserText: true,
    userText: 'We discussed Atlas architecture.',
    assistantText: 'Got it.',
  });
  const digestBefore = botMemory.list(bot.id, { layer: 'working_core' }).find(r => r.tags.includes('auto_digest'));
  assert.equal(digestBefore.tainted, false);
  assert.equal(digestBefore.trustTier, 'T1_VERIFIED_LOCAL');

  // Voice call with 24 turns (> 16 line old cap!) and full summary
  const turns = [];
  for (let i = 1; i <= 24; i++) {
    turns.push({ role: i % 2 ? 'user' : 'assistant', text: `Voice turn number ${i} discussing topic_${i}` });
  }
  const callRes = await ingestor.ingestVoiceCall({
    bot,
    callRecord: {
      callId: 'call_24',
      summary: 'Full multi-topic voice call summary including turn 24 details.',
      turns,
    },
  });

  assert.equal(callRes.digestUpdated, false);
  assert.ok(callRes.episodicId);
  assert.ok(callRes.semanticNoteId);

  // Clean digest must remain UNTAINTED!
  const digestAfter = botMemory.list(bot.id, { layer: 'working_core' }).find(r => r.tags.includes('auto_digest'));
  assert.equal(digestAfter.tainted, false);
  assert.equal(digestAfter.trustTier, 'T1_VERIFIED_LOCAL');

  // Full 24 turns preserved (no 16-line cap) + semantic_note persisted with tainted=true & origin='voice_call'
  const ep = store.getBotMemoryRaw(callRes.episodicId, { botId: bot.id });
  const note = store.getBotMemoryRaw(callRes.semanticNoteId, { botId: bot.id });
  assert.match(ep.content, /Voice turn number 24/);
  assert.equal(ep.tainted, true);
  assert.equal(ep.trustTier, 'T3_EXTERNAL_UNTRUSTED');
  assert.equal(ep.metadata?.origin, 'voice_call');
  assert.equal(note.layer, 'semantic_note');
  assert.equal(note.tainted, true);
  assert.equal(note.trustTier, 'T3_EXTERNAL_UNTRUSTED');
  assert.equal(note.metadata?.origin, 'voice_call');

  store.close();
});

test('U2: savedStatementCommand accepts optional { route, modelRouter } while staying backward-compatible', async () => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  let ms = Date.parse('2026-06-01T10:00:00Z');
  const clock = () => new Date(ms);
  const dendrem = new DendremService(store, { clock });
  const botMemory = new BotMemoryService(store, { clock });
  const memory = new AutoMemoryIngestor({ sqliteStore: store, dendrem, botMemory, clock });

  const localBot = {
    id: 'dot_local',
    status: 'active',
    modelRouting: { pinnedRoute: null, billingPolicy: 'free_only' },
    memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'], lifeGraphReadSlices: ['personal'], lifeGraphWritePolicy: 'propose_only' },
  };

  // Save a mac_only fact
  const saveCmd = savedStatementCommand('Запомни: мой пропуск Кварц — локальный.');
  const res1 = store._runInTransaction(() => saveCmd({
    memory, bot: localBot, runId: 'r1', userText: 'Запомни: мой пропуск Кварц — локальный.', now: clock(),
    route: { provider: 'ollama', model: 'qwen3' },
  }));
  assert.equal(res1.changed, true);
  const edge = store.listEdgesRaw()[0];
  store.upsertEdge({ ...edge, syncPolicy: 'mac_only' });

  // Edit via modelRouter.resolveRoute (when explicit route omitted)
  ms += 1000;
  const editCmd = savedStatementCommand('Поправка: мой пропуск Кварц — титановый.');
  const fakeRouter = { resolveRoute: () => ({ selected: { provider: 'mlx', model: 'local-4bit' } }) };
  const res2 = store._runInTransaction(() => editCmd({
    memory, bot: localBot, runId: 'r2', userText: 'Поправка: мой пропуск Кварц — титановый.', now: clock(),
    modelRouter: fakeRouter,
  }));
  assert.equal(res2.changed, true);

  // Also works when both route and modelRouter are omitted (falls back to free_only -> ollama)
  ms += 1000;
  const cancelCmd = savedStatementCommand('Мой пропуск Кварц больше не действует.');
  const res3 = store._runInTransaction(() => cancelCmd({
    memory, bot: localBot, runId: 'r3', userText: 'Мой пропуск Кварц больше не действует.', now: clock(),
  }));
  assert.equal(res3.changed, true);
  store.close();
});

test('U2: CrossBotMemoryProtocol + DendremService.canRead unify cross_bot_grants, manifest grants, lifeGraphSlices & multi-CaMeL provenance', async () => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  const repo = new MemoryProactiveRepository();
  const auditLedger = new AuditLedger({ repository: repo });
  const dendrem = new DendremService(store, { auditLedger, repository: repo });
  const botMem = new BotMemoryService(store);
  const cross = new CrossBotMemoryProtocol(store, { auditLedger, repository: repo });

  const requesterBot = validateBotManifest({
    id: 'bot_chief',
    name: 'Chief',
    role: 'chief_meta',
    status: 'active',
    memoryScope: {
      allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
      lifeGraphReadSlices: ['finance'],
      crossBotReadGrants: ['bot_fin'],
    },
  });
  await repo.saveBot(requesterBot);

  botMem.upsert({
    botId: 'bot_fin',
    layer: 'semantic_note',
    title: 'Budget',
    content: 'Savings target 25%.',
    compartment: 'PERSONAL_PRIVATE',
    trustTier: 'T3_EXTERNAL_UNTRUSTED',
    tainted: true,
  }, { caller: 'agent' });

  // Manifest-derived grant via repository works + preserves multi-CaMeL provenance
  const crossRes = await cross.queryCrossBotMemory({
    requesterBotId: 'bot_chief',
    targetBotId: 'bot_fin',
    query: 'Savings',
  });
  assert.equal(crossRes.records.length, 1);
  assert.equal(crossRes.records[0].originBotId, 'bot_fin');
  assert.equal(crossRes.records[0].trustTier, 'T3_EXTERNAL_UNTRUSTED');
  assert.equal(crossRes.records[0].tainted, true);
  assert.equal(crossRes.records[0].crossBotProvenance.originBotId, 'bot_fin');

  // Audit actor resolved chief_meta properly via repository
  const audits = await auditLedger.query({ actionTypes: ['memory.cross_read'] });
  assert.equal(audits[0].actor, 'bot_chief');

  // DendremService.canRead unifies SQLite cross_bot_grants + lifeGraphSlices
  dendrem.registerBotAccessProfile('bot_helper', {
    allowedCompartments: ['PUBLIC', 'INTERNAL'],
    lifeGraphReadSlices: ['work'],
  });
  const finEdge = dendrem.upsertEdge({
    id: 'edge_fin_slice',
    fromEntityId: 'ent_user',
    toEntityId: 'ent_budget',
    relation: 'budget',
    summaryText: 'Monthly budget 1000',
    domainSlice: 'finance',
    compartment: 'PERSONAL_PRIVATE',
    trustTier: 'T0_USER_EXPLICIT',
    status: 'confirmed',
    provenance: { botId: 'bot_fin', sourceKind: 'user_chat' },
  }, { caller: 'user' }).edge;

  assert.equal(dendrem.canRead('bot_helper', finEdge), false);
  cross.grantAccess({
    requesterBotId: 'bot_helper',
    targetBotId: 'bot_fin',
    layers: ['semantic_note'],
    lifeGraphSlices: ['finance'],
    allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
    scope: 'standing',
    grantedBy: 'user_ui_approval',
  });
  assert.equal(dendrem.canRead('bot_helper', finEdge), true);
  assert.equal(dendrem.search('bot_helper', 'Monthly budget').some(h => h.edge.id === finEdge.id), true);

  store.close();
});

test('U2: SqliteDendremStore.clearBotMemory(botId) and DendremService.clearAll()', () => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  const dendrem = new DendremService(store);
  const botMem = new BotMemoryService(store);
  const cross = new CrossBotMemoryProtocol(store);

  botMem.upsert({ botId: 'b1', layer: 'semantic_note', title: 'B1 note', content: 'Keep b1' });
  botMem.upsert({ botId: 'b2', layer: 'semantic_note', title: 'B2 note', content: 'Keep b2' });
  botMem.upsertSkillRecord({ botId: 'b1', skillId: 'sk1', title: 'B1 skill', content: 'Open app', approved: true });
  dendrem.upsertEdge({
    id: 'edge_b1', fromEntityId: 'ent_user_self', toEntityId: 'ent_b1', relation: 'tracks',
    summaryText: 'B1 edge', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed',
    provenance: { botId: 'b1', sourceKind: 'user_chat' },
  }, { caller: 'user' });
  dendrem.upsertEdge({
    id: 'edge_b2', fromEntityId: 'ent_user_self', toEntityId: 'ent_b2', relation: 'tracks',
    summaryText: 'B2 edge', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed',
    provenance: { botId: 'b2', sourceKind: 'user_chat' },
  }, { caller: 'user' });
  store.upsertProspectiveTrigger({
    id: 'pt_b1', botId: 'b1', cueSignature: 'ping', createdAt: '2026-01-01T00:00:00Z',
  });
  cross.grantAccess({ requesterBotId: 'b1', targetBotId: 'b2', layers: ['semantic_note'], scope: 'standing' });
  store.db.prepare('INSERT INTO dream_schedules VALUES (?, 1, ?, 0, NULL, NULL)').run('b1', '03:00');
  store.db.prepare('INSERT INTO dream_schedules VALUES (?, 1, ?, 0, NULL, NULL)').run('b2', '03:00');

  const cleared = store.clearBotMemory('b1');
  assert.equal(cleared.cleared, true);
  assert.equal(store.listBotMemoriesRaw('b1').length, 0);
  assert.equal(store.listBotMemoriesRaw('b2').length, 1);
  assert.equal(store.getEdgeRaw('edge_b1'), null);
  assert.ok(store.getEdgeRaw('edge_b2'));
  assert.equal(store.listArmedProspectiveTriggers({ botId: 'b1' }).length, 0);
  assert.equal(store.listGrantsRaw({ requesterBotId: 'b1' }).length, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM dream_schedules WHERE bot_id = ?').get('b1').c, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM dream_schedules WHERE bot_id = ?').get('b2').c, 1);

  dendrem.clearAll();
  assert.equal(store.listBotMemoriesRaw().length, 0);
  assert.equal(store.listEdgesRaw({ includeRevoked: true }).length, 0);
  store.close();
});

test('U3: InjectPlan BP1/BP2/Tier3 runtime_state, ConvoMem passthrough, SQL prewarm list & HotBeliefState, DomainProactiveRepository OPT-5', async () => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  const clock = () => new Date('2026-05-10T12:00:00Z');
  const dendrem = new DendremService(store, { clock });
  const botMemory = new BotMemoryService(store, { clock });
  const ingestor = new AutoMemoryIngestor({ sqliteStore: store, dendrem, botMemory, clock });

  const soul = { rawMarkdown: '# Soul\nStatic contract' };
  const ep1 = botMemory.upsert({
    botId: 'b1', layer: 'episodic_run', title: 'Alpha', content: 'Alpha discussion',
    compartment: 'INTERNAL', syncPolicy: 'mac_only',
  });
  const pastEp = botMemory.upsert({
    botId: 'b1', layer: 'episodic_run', title: 'Old', content: 'Superseded turn',
    sourceRunId: 'run_past', compartment: 'INTERNAL',
  });
  store.suppressHistory('b1', 'run_past');
  botMemory.upsert({
    botId: 'b1', layer: 'episodic_run', title: 'Tainted', content: 'Untrusted note',
    trustTier: 'T3_EXTERNAL_UNTRUSTED', tainted: true,
  });

  // SQL-filtered prewarm excludes past_run / suppressed / tainted / expired
  const prewarmRows = botMemory.listRecentForPrewarm('b1', {
    limit: 16, allowedCompartments: ['PUBLIC', 'INTERNAL'], isLocalRoute: true,
  });
  assert.deepEqual(prewarmRows.map(r => r.id), [ep1.id]);

  // InjectPlan BP1 invariant when selfAwareness changes; selfAwareness lives in Tier 3
  const p1 = buildInjectPlan({
    botSoul: soul,
    workingCoreRecords: [{ id: 'wc1', title: 'Core', content: 'Stable fact', trustTier: 'T1_VERIFIED_LOCAL' }],
    appendOnlyLog: [{ role: 'user', content: 'Turn 1' }],
    episodicRecords: [ep1],
    selfAwareness: 'model=gpt-a quota=80% time=12:00',
    userQuery: 'What did we discuss about Alpha?',
  });
  const p2 = buildInjectPlan({
    botSoul: soul,
    workingCoreRecords: [{ id: 'wc1', title: 'Core', content: 'Stable fact', trustTier: 'T1_VERIFIED_LOCAL' }],
    appendOnlyLog: [{ role: 'user', content: 'Turn 1' }],
    episodicRecords: [ep1],
    selfAwareness: 'model=gpt-b quota=40% time=12:05',
    userQuery: 'What did we discuss about Alpha?',
  });
  assert.equal(p1.cacheBreakpoints.bp1.hash, p2.cacheBreakpoints.bp1.hash);
  assert.equal(p1.cacheBreakpoints.bp2.hash, p2.cacheBreakpoints.bp2.hash);
  assert.equal(p1.retrievalMode, 'convomem_small_corpus_passthrough');
  assert.match(p1.tiers.tier3VolatileTail, /<runtime_state>/);
  assert.doesNotMatch(p1.tiers.tier0FrozenSink, /quota=80%/);

  // buildRecallBlock forwards InjectPlan & exposes localOnly/mac_only stats
  const bot = { id: 'b1', memoryScope: { allowedCompartments: ['PUBLIC', 'INTERNAL'], lifeGraphReadSlices: ['personal'] } };
  const recallRes = await buildRecallBlock(ingestor, {
    bot, queryText: 'What about Alpha?', route: { provider: 'ollama' },
    botSoul: soul, selfAwareness: 'quota=99%',
    episodicRecords: [ep1], smallCorpusPassthrough: true,
  });
  assert.ok(recallRes.injectPlan);
  assert.equal(recallRes.injectPlan.retrievalMode, 'convomem_small_corpus_passthrough');
  assert.equal(recallRes.stats.hasMacOnly, true);
  assert.equal(recallRes.stats.localOnly, true);
  assert.equal(recallRes.stats.maxSyncPolicy, 'mac_only');

  // HotBeliefState System 2 lane commit & route filtering
  const hbs = new HotBeliefState({ clock: () => Date.parse('2026-05-10T12:00:00Z') });
  hbs.commitSystem2Lane('b1', {
    summary: 'Mac-only research brief',
    compartment: 'CONFIDENTIAL_NDA',
    syncPolicy: 'mac_only',
    sourceRunId: 'lane_1',
  });
  assert.equal(hbs.getForRoute('b1', { isLocalRoute: false, allowedCompartments: ['PUBLIC', 'INTERNAL', 'CONFIDENTIAL_NDA'] }).summary, '');
  assert.equal(hbs.getForRoute('b1', { isLocalRoute: true, allowedCompartments: ['PUBLIC', 'INTERNAL', 'CONFIDENTIAL_NDA'] }).summary, 'Mac-only research brief');
  hbs.clear('b1');
  assert.equal(hbs.get('b1'), null);

  // DomainProactiveRepository OPT-5 indices (slug lookup, out-of-order chat append + 400 cap)
  const domRepo = new DomainProactiveRepository(createFakeStorageDomain());
  const savedBot = await domRepo.saveBot({ id: 'b_opt', name: 'OptBot', slug: 'opt-bot', status: 'active' });
  assert.equal((await domRepo.getBotBySlug('opt-bot'))?.id, savedBot.id);
  for (let i = 0; i < 405; i++) {
    const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    await domRepo.appendChatMessage({ id: `m_${i}`, botId: 'b_opt', role: 'user', text: `msg ${i}`, createdAt: ts });
  }
  await domRepo.appendChatMessage({
    id: 'm_old_insert', botId: 'b_opt', role: 'user', text: 'out of order',
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 200, 500)).toISOString(),
  });
  const msgs = await domRepo.listChatMessages('b_opt', { limit: 400 });
  assert.equal(msgs.length, 400);
  assert.ok(msgs.some(m => m.id === 'm_old_insert'));
  for (let i = 1; i < msgs.length; i++) {
    assert.ok(msgs[i - 1].createdAt <= msgs[i].createdAt);
  }
  await domRepo.close();
  store.close();
});

test('U4: 2-hop PPR over life_edges + memory_evidence, safe restoreSnapshot + maxSnapshots=14, salience sync & O(E) disconfirming audit', async () => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  let nowMs = Date.parse('2026-06-01T12:00:00Z');
  const clock = () => new Date(nowMs);
  const dendrem = new DendremService(store, { clock });
  const botMem = new BotMemoryService(store, { clock });
  const dreamer = new NightlyDreamer(store, botMem, { clock });

  // 2-hop graph: ent_proj -> ent_team (hop 1) -> ent_deadline (hop 2), plus forbidden hop
  dendrem.upsertEdge({
    id: 'hop1', fromEntityId: 'ent_proj', toEntityId: 'ent_team', relation: 'owned_by',
    summaryText: 'Orion project owned by RoboticsTeam', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed',
  }, { caller: 'user' });
  dendrem.upsertEdge({
    id: 'hop2', fromEntityId: 'ent_team', toEntityId: 'ent_deadline', relation: 'targets',
    summaryText: 'RoboticsTeam targets HardwareFreeze June 30', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed',
  }, { caller: 'user' });
  dendrem.upsertEdge({
    id: 'hop2_proposed', fromEntityId: 'ent_team', toEntityId: 'ent_secret', relation: 'targets',
    summaryText: 'Unconfirmed HardwareFreeze rumor', trustTier: 'T2_PROPOSED', status: 'proposed',
  }, { caller: 'agent' });

  const pprHits = dendrem.search('user', 'Orion project', { limit: 10, promptOnly: true });
  assert.ok(pprHits.some(h => h.edge.id === 'hop1'));
  assert.ok(pprHits.some(h => h.edge.id === 'hop2'));
  assert.equal(pprHits.some(h => h.edge.id === 'hop2_proposed'), false);

  // maxSnapshots = 14 cap
  for (let i = 0; i < 18; i++) {
    nowMs += 1000;
    store.createSnapshot(`snap_${i}`);
  }
  assert.equal(store.listSnapshots({ limit: 50 }).length, 14);

  // Safe restoreSnapshot preserves dream_reviews/dream_inputs AND post-snapshot non-tainted T0 edges
  const ep = botMem.upsert({
    botId: 'b_dream', layer: 'episodic_run', title: 'Dream ep', content: 'Dream observation',
    compartment: 'PERSONAL_PRIVATE', trustTier: 'T1_VERIFIED_LOCAL',
  });
  store.db.prepare('INSERT INTO dream_schedules VALUES (?, 1, ?, 0, NULL, NULL)').run('b_dream', '03:00');
  store.db.prepare('INSERT INTO dream_modes VALUES (?, ?, ?)').run('b_dream', 'full', 'salt1');
  store.db.prepare('INSERT INTO dream_inputs(bot_id, record_id, fingerprint, signals, counters, local_only) VALUES (?, ?, ?, ?, ?, 0)')
    .run('b_dream', ep.id, 'fp1', '["concise"]', '[]');
  store.db.prepare('INSERT INTO dream_reviews(id, bot_id, rule, status, reviewed_at, expires_at, proof, votes, last_input, local_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0)')
    .run('rev_1', 'b_dream', 'concise', 'applied', '2026-06-01T12:00:00Z', '2026-07-01T12:00:00Z', '{}', '{}');
  store.db.prepare('INSERT INTO dream_links(review_id, record_id) VALUES (?, ?)').run('rev_1', ep.id);

  const preSnap = store.createSnapshot('global-pre');
  // Post-snapshot T0_USER_EXPLICIT lives_in edge (not stated_fact, supersedesId=null)
  dendrem.upsertEdge({
    id: 't0_post_live', fromEntityId: 'ent_user_self', toEntityId: 'ent_vienna', relation: 'lives_in',
    summaryText: 'I live in Vienna', domainSlice: 'personal', compartment: 'PERSONAL_PRIVATE',
    trustTier: 'T0_USER_EXPLICIT', status: 'confirmed', provenance: { sourceKind: 'user_chat', botId: 'b_dream' },
  }, { caller: 'user' });

  store.restoreSnapshot(preSnap.snapshotId);
  assert.ok(store.getEdgeRaw('t0_post_live'));
  const revRow = store.db.prepare('SELECT status, rule FROM dream_reviews WHERE id = ?').get('rev_1');
  assert.equal(revRow.status, 'applied');
  assert.equal(revRow.rule, 'concise');

  // NightlyDreamer salience sync on decay + O(E) scoped disconfirming audit
  const oldIso = '2025-01-01T00:00:00Z';
  dendrem.upsertEdge({
    id: 'decay_edge', fromEntityId: 'ent_user_self', toEntityId: 'ent_old', relation: 'tracks',
    summaryText: 'Old project note', decayClass: 'Episodic', weight: 0.8, lastAccessedAt: oldIso,
    trustTier: 'T0_USER_EXPLICIT', status: 'confirmed', provenance: { botId: 'b_dream' },
  }, { caller: 'user' });
  // Unrelated positive & negative preferences in same domainSlice='personal' with distinct exclusivityKey
  dendrem.upsertEdge({
    id: 'pos_coffee', fromEntityId: 'ent_user_self', toEntityId: 'ent_coffee', relation: 'prefers',
    exclusivityKey: 'preference:coffee', summaryText: 'I like coffee', domainSlice: 'personal',
    polarity: 'positive', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed', provenance: { botId: 'b_dream' },
  }, { caller: 'user' });
  dendrem.upsertEdge({
    id: 'neg_rain', fromEntityId: 'ent_user_self', toEntityId: 'ent_rain', relation: 'dislikes',
    exclusivityKey: 'preference:rain', summaryText: 'I dislike rain risk', domainSlice: 'personal',
    polarity: 'negative', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed', provenance: { botId: 'b_dream' },
  }, { caller: 'user' });

  const cycleRes = await dreamer.runCycle({ botId: 'b_dream' });
  assert.ok(cycleRes.nrem.decayedEdges >= 1);
  const decayedEdge = store.getEdgeRaw('decay_edge');
  const vecSal = store.db.prepare('SELECT salience FROM warm_vectors WHERE record_id = ?').get('decay_edge').salience;
  assert.equal(vecSal, decayedEdge.weight);

  // Scoped disconfirming audit does NOT falsely flag pos_coffee against neg_rain
  assert.equal(cycleRes.rem.disconfirmingAudit.some(f => f.claimEdgeId === 'pos_coffee'), false);

  store.close();
});

test('U5: M1<->M3 metadata_json + BotMemoryService skill helpers (upsertSkillRecord, listSkillRecords, getSkillRecord, deleteSkillRecord)', () => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  const botMemory = new BotMemoryService(store);

  const envelope = {
    skillId: 'export_pdf',
    revision: 2,
    approved: true,
    cloud: false,
    source: 'recording',
    observations: 3,
    versions: [{ number: 1, title: 'Export PDF', steps: [{ app: 'Numbers', text: 'Click Export' }] }],
  };

  const saved = botMemory.upsertSkillRecord({
    botId: 'b_dive',
    skillId: 'export_pdf',
    title: 'Export Deliveries to PDF',
    content: 'Open Deliveries report in Numbers and export as PDF',
    approved: true,
    cloud: false,
    metadata: envelope,
  });

  assert.equal(saved.layer, 'procedural_skill');
  assert.equal(saved.trustTier, 'T2_CONFIRMED');
  assert.equal(saved.compartment, 'PERSONAL_PRIVATE');
  assert.equal(saved.syncPolicy, 'mac_only');
  assert.equal(saved.metadata?.skillId, 'export_pdf');
  assert.equal(saved.metadata?.revision, 2);

  // Untrusted tainted procedural promotion still blocked!
  assert.throws(() => botMemory.upsertSkillRecord({
    botId: 'b_dive',
    skillId: 'evil_skill',
    title: 'Evil',
    content: 'Steal keys',
    tainted: true,
    trustTier: 'T3_EXTERNAL_UNTRUSTED',
  }), SecurityInvariantError);

  const listRemote = botMemory.listSkillRecords('b_dive', { isLocalRoute: false });
  assert.equal(listRemote.length, 0);
  const listLocal = botMemory.listSkillRecords('b_dive', { isLocalRoute: true });
  assert.equal(listLocal.length, 1);

  const fetched = botMemory.getSkillRecord('b_dive', 'export_pdf');
  assert.equal(fetched?.id, saved.id);
  assert.deepEqual(fetched?.metadata?.versions, envelope.versions);

  // FTS5 searchable
  const fts = store.listBotMemoriesRaw('b_dive', { layer: 'procedural_skill', recallTerms: ['Deliveries'] });
  assert.equal(fts.length, 1);

  assert.equal(botMemory.deleteSkillRecord('b_dive', 'export_pdf'), true);
  assert.equal(botMemory.getSkillRecord('b_dive', 'export_pdf'), null);
  assert.equal(botMemory.deleteSkillRecord('b_dive', 'export_pdf'), false);

  store.close();
});

test('Gate 2 Regressions: empty lifeGraphSlices:[], dream_input_retire restoreSnapshot, and RU feminine adjective stemming', () => {
  // 1. Empty lifeGraphSlices: [] on cross_bot_grants denies non-PUBLIC slices
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  const dendrem = new DendremService(store);
  const botMem = new BotMemoryService(store);
  const cross = new CrossBotMemoryProtocol(store);

  dendrem.registerBotAccessProfile('bot_reader', {
    allowedCompartments: ['PUBLIC', 'INTERNAL'],
    lifeGraphReadSlices: [],
  });
  const privEdge = dendrem.upsertEdge({
    id: 'e_priv_slice',
    fromEntityId: 'ent_user_self',
    toEntityId: 'ent_health',
    relation: 'stated_fact',
    domainSlice: 'health',
    summaryText: 'Health secret',
    compartment: 'PERSONAL_PRIVATE',
    trustTier: 'T0_USER_EXPLICIT',
    status: 'confirmed',
    provenance: { botId: 'bot_owner', sourceKind: 'user_chat' },
  }, { caller: 'user', botId: 'bot_owner' }).edge;

  cross.grantAccess({
    requesterBotId: 'bot_reader',
    targetBotId: 'bot_owner',
    layers: ['semantic_note'],
    lifeGraphSlices: [],
    allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
    scope: 'standing',
    grantedBy: 'user_ui_approval',
  });
  assert.equal(dendrem.canRead('bot_reader', privEdge), false);

  // 2. restoreSnapshot recovers applied dream_reviews even when dream_input_retire fired post-snapshot
  const ep = botMem.upsert({
    botId: 'bot_dream_retire',
    layer: 'episodic_run',
    title: 'Dream source',
    content: 'Concise report preference',
    compartment: 'PERSONAL_PRIVATE',
    trustTier: 'T1_VERIFIED_LOCAL',
  });
  store.db.prepare('INSERT INTO dream_schedules VALUES (?, 1, ?, 0, NULL, NULL)').run('bot_dream_retire', '03:00');
  store.db.prepare('INSERT INTO dream_modes VALUES (?, ?, ?)').run('bot_dream_retire', 'full', 'salt2');
  store.db.prepare('INSERT INTO dream_inputs(bot_id, record_id, fingerprint, signals, counters, local_only) VALUES (?, ?, ?, ?, ?, 0)')
    .run('bot_dream_retire', ep.id, 'fp_retire', '["concise"]', '[]');
  store.db.prepare('INSERT INTO dream_reviews(id, bot_id, rule, status, reviewed_at, expires_at, proof, votes, last_input, local_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0)')
    .run('rev_retire', 'bot_dream_retire', 'concise', 'applied', '2026-06-01T12:00:00Z', '2026-07-01T12:00:00Z', '{"distinctRequests":3}', '{"sameModel":false}');
  store.db.prepare('INSERT INTO dream_links(review_id, record_id) VALUES (?, ?)').run('rev_retire', ep.id);

  const snap = store.createSnapshot('before-retire', { botId: 'bot_dream_retire' });
  // Post-snapshot deletion triggers ON DELETE CASCADE -> dream_input_retire!
  store.deleteBotMemoryRaw(ep.id, { botId: 'bot_dream_retire' });
  const retired = store.db.prepare('SELECT status, rule, proof FROM dream_reviews WHERE id = ?').get('rev_retire');
  assert.equal(retired.status, 'retired');
  assert.equal(retired.rule, null);

  store.restoreSnapshot(snap.snapshotId, { botId: 'bot_dream_retire' });
  const restoredRev = store.db.prepare('SELECT status, rule, proof, votes FROM dream_reviews WHERE id = ?').get('rev_retire');
  assert.equal(restoredRev.status, 'applied');
  assert.equal(restoredRev.rule, 'concise');
  assert.equal(restoredRev.proof, '{"distinctRequests":3}');
  assert.equal(restoredRev.votes, '{"sameModel":false}');

  // 3. RU feminine adjective stemming: главная / главную / главной / главный -> главн
  assert.equal(ruStem('главная'), 'главн');
  assert.equal(ruStem('главную'), 'главн');
  assert.equal(ruStem('главной'), 'главн');
  assert.equal(ruStem('главный'), 'главн');
  assert.equal(ruStem('красивая'), 'красив');
  assert.equal(ruStem('красивую'), 'красив');
  assert.equal(ruStem('красивой'), 'красив');
  assert.equal(ruStem('красивый'), 'красив');
  assert.equal(ruStem('большая'), 'большой');
  assert.equal(ruStem('музея'), 'музей');
  assert.equal(ruStem('чая'), 'чай');

  botMem.upsert({
    botId: 'bot_adj',
    layer: 'semantic_note',
    title: 'Главная страница',
    content: 'Главная цель проекта — скорость.',
    compartment: 'INTERNAL',
  });
  const adjHits = store.listBotMemoriesRaw('bot_adj', { recallTerms: ['главной'] });
  assert.equal(adjHits.length, 1);

  store.close();
});

test('M1: SqliteDendremStore migrates legacy pre-0.4.1 DB without run_hash/search_text_norm/summary_text_norm cleanly and idempotently', (t) => {
  const dir = createTempDir(t);
  const dbPath = join(dir, 'legacy-dendrem.sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE bot_memory_records (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      layer TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      pinned INTEGER NOT NULL DEFAULT 0,
      compartment TEXT NOT NULL DEFAULT 'INTERNAL',
      sync_policy TEXT NOT NULL DEFAULT 'cloud_mirror',
      trust_tier TEXT NOT NULL DEFAULT 'T1_VERIFIED_LOCAL',
      tainted INTEGER NOT NULL DEFAULT 0,
      decay_class TEXT NOT NULL DEFAULT 'Semantic',
      token_estimate INTEGER NOT NULL DEFAULT 1,
      importance REAL NOT NULL DEFAULT 0.5,
      access_count INTEGER NOT NULL DEFAULT 1,
      source_run_id TEXT,
      lineage_json TEXT NOT NULL DEFAULT '[]',
      last_accessed_at TEXT NOT NULL,
      expires_at TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE bot_memory_fts USING fts5(
      title, content, tags_json, content='bot_memory_records', content_rowid='rowid'
    );
    CREATE TRIGGER bot_memory_ai AFTER INSERT ON bot_memory_records BEGIN
      INSERT INTO bot_memory_fts(rowid,title,content,tags_json) VALUES(new.rowid,new.title,new.content,new.tags_json);
    END;
    CREATE TRIGGER bot_memory_ad AFTER DELETE ON bot_memory_records BEGIN
      INSERT INTO bot_memory_fts(bot_memory_fts,rowid,title,content,tags_json) VALUES('delete',old.rowid,old.title,old.content,old.tags_json);
    END;
    CREATE TRIGGER bot_memory_au AFTER UPDATE OF title, content, tags_json ON bot_memory_records BEGIN
      INSERT INTO bot_memory_fts(bot_memory_fts,rowid,title,content,tags_json) VALUES('delete',old.rowid,old.title,old.content,old.tags_json);
      INSERT INTO bot_memory_fts(rowid,title,content,tags_json) VALUES(new.rowid,new.title,new.content,new.tags_json);
    END;
    CREATE TABLE life_edges (
      id TEXT PRIMARY KEY,
      from_entity_id TEXT NOT NULL,
      to_entity_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      summary_text TEXT NOT NULL,
      domain_slice TEXT NOT NULL DEFAULT 'personal',
      compartment TEXT NOT NULL DEFAULT 'INTERNAL',
      sync_policy TEXT NOT NULL DEFAULT 'cloud_mirror',
      trust_tier TEXT NOT NULL DEFAULT 'T2_PROPOSED',
      tainted INTEGER NOT NULL DEFAULT 0,
      decay_class TEXT NOT NULL DEFAULT 'Semantic',
      proof_count INTEGER NOT NULL DEFAULT 1,
      access_count INTEGER NOT NULL DEFAULT 1,
      weight REAL NOT NULL DEFAULT 0.7,
      confidence REAL NOT NULL DEFAULT 0.7,
      status TEXT NOT NULL DEFAULT 'confirmed',
      valid_from TEXT NOT NULL,
      valid_to TEXT,
      created_at TEXT NOT NULL,
      expired_at TEXT,
      revoked_by TEXT,
      supersedes_id TEXT,
      exclusivity_key TEXT,
      polarity TEXT NOT NULL DEFAULT 'positive',
      provenance_json TEXT NOT NULL DEFAULT '{}',
      last_accessed_at TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE life_edges_fts USING fts5(
      edge_id UNINDEXED,
      from_entity_id UNINDEXED,
      to_entity_id UNINDEXED,
      relation,
      summary_text,
      compartment UNINDEXED
    );
  `);
  const ts = '2026-06-01T10:00:00.000Z';
  legacy.prepare(`
    INSERT INTO bot_memory_records (
      id, bot_id, layer, title, content, tags_json, source_run_id, last_accessed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('mem_legacy_1', 'bot_legacy', 'semantic_note', 'Отчёт за июнь', 'Нужно сверить звёздный отчёт по полётам', '["финансы"]', 'run_legacy_1', ts, ts, ts);
  legacy.prepare(`
    INSERT INTO life_edges (
      id, from_entity_id, to_entity_id, relation, summary_text, valid_from, created_at, last_accessed_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('edge_legacy_1', 'ent_a', 'ent_b', 'prefers', 'Любит зелёный чай', ts, ts, ts, ts);
  legacy.close();

  const migrated = new SqliteDendremStore({ dbPath });
  const cols = migrated.db.prepare("SELECT name FROM pragma_table_info('bot_memory_records')").all().map(r => r.name);
  assert.ok(cols.includes('metadata_json'));
  assert.ok(cols.includes('search_text_norm'));
  assert.ok(cols.includes('run_hash'));
  const idx = migrated.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_botmem_run_hash'").get();
  assert.ok(idx);
  const row = migrated.db.prepare('SELECT search_text_norm, run_hash FROM bot_memory_records WHERE id = ?').get('mem_legacy_1');
  assert.ok(row.search_text_norm.includes('отчет'));
  assert.ok(typeof row.run_hash === 'string' && row.run_hash.length === 64);

  const memHits = migrated.listBotMemoriesRaw('bot_legacy', { recallTerms: ['звездный'] });
  assert.equal(memHits.length, 1);
  assert.equal(memHits[0].id, 'mem_legacy_1');

  const edgeHits = migrated.searchEdgesFts('зеленый', { allowedCompartments: ['INTERNAL'] });
  assert.equal(edgeHits.length, 1);
  assert.equal(edgeHits[0].edge.id, 'edge_legacy_1');
  migrated.close();

  // Reopen a second time to verify idempotency
  const reopened = new SqliteDendremStore({ dbPath });
  assert.equal(reopened.listBotMemoriesRaw('bot_legacy', { recallTerms: ['отчет'] }).length, 1);
  reopened.close();
});
