import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { NightlyDreamer } from '../core/memory/dreamer.js';
import { shouldBypassMemory, shouldSkipMemory } from '../core/memory/fact-extractor.js';
import { buildInjectPlan } from '../core/memory/inject-plan.js';
import { CrossBotMemoryProtocol } from '../core/memory/cross-bot-protocol.js';

function setup(t, disk = false) {
  const dir = disk && mkdtempSync(join(tmpdir(), 'dots-memory-check-'));
  let time = Date.parse('2026-04-04T12:30:00Z');
  const clock = () => new Date(time);
  const bot = {
    id: 'dot-a', memoryScope: {
      allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
      lifeGraphReadSlices: ['personal', 'study', 'project'], episodicRetentionDays: 2,
    },
  };
  const ctx = { bot, clock, advance: ms => { time += ms; } };
  function open() {
    ctx.store?.close();
    const store = new SqliteDendremStore({
      clock, ...(dir ? { dbPath: join(dir, 'memory.sqlite'), forensicJsonlPath: join(dir, 'mirror.jsonl') } : {}),
    });
    const dendrem = new DendremService(store, { clock });
    const botMemory = new BotMemoryService(store, { clock });
    const ingestor = new AutoMemoryIngestor({ sqliteStore: store, dendrem, botMemory, clock });
    const dream = new NightlyDreamer(store, botMemory, { clock });
    Object.assign(ctx, { store, dendrem, botMemory, ingestor, dream });
  }
  open();
  t.after(() => {
    ctx.store.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const route = { provider: 'remote', model: 'mock' };
  return Object.assign(ctx, {
    reopen: open, mirror: () => readFileSync(join(dir, 'mirror.jsonl'), 'utf8'),
    edges: () => ctx.store.listEdgesRaw(),
    say: (runId, userText, opts = {}) => ctx.ingestor.ingestTurn({
      bot, runId, source: 'user_chat', trustedUserText: true, userText, route, ...opts,
    }),
    recall: (runId, queryText, opts = {}) => ctx.ingestor.buildPromptMemoryBlock({ bot, queryText, runId, route, ...opts }),
  });
}

const withdrawalExamples = [
  ['ru', 'Запомни: мой пропуск Лира — 314.', 'Мой пропуск Лира больше не действует.',
    'Какой сейчас мой пропуск Лира?', 'Поищи в нашей переписке про пропуск Лира.', /— 314/, /больше не действует/],
  ['en', 'Remember that my Brookline pass is Amber.', 'My Brookline pass is no longer valid.',
    'What is my current Brookline pass?', 'Search our chat history about my Brookline pass.', /Amber/, /no longer valid/],
];

for (const [lang, original, withdrawal, query, history, old, note] of withdrawalExamples) {
  for (const days of [0, 3]) {
    test(`withdrawal of a saved statement, ${lang}, ${days} days after revocation`, async t => {
      const f = setup(t, true);
      const saved = await f.say('save', original);
      assert.equal(saved.extractedCount, 1);
      assert.match((await f.recall('before', query)).markdown, old);
      f.advance(1000);
      const revoked = await f.say('withdrawal', withdrawal);
      f.advance(days * 86400000);
      f.reopen();
      for (const maxTokens of [250, 1400]) {
        const now = await f.recall('now', query, { maxTokens });
        assert.ok(!now.stats.memoryUnavailable);
        assert.doesNotMatch(now.markdown, old);
        if (!days) {
          assert.match(now.markdown, note);
          assert.ok(now.evidenceIds.includes(revoked.episodicId));
        }
      }
      const earlier = await f.recall('history', history, { historyOnly: true });
      if (!days) {
        assert.match(earlier.markdown, old);
        assert.match(earlier.markdown, note);
      } else {
        assert.doesNotMatch(earlier.markdown, old);
        assert.doesNotMatch(earlier.markdown, note);
      }
    });
  }
}

test('a saved statement withdrawal spares its price, another object and later assignments across reopen', async t => {
  const f = setup(t, true);
  const [, original, withdrawal, query, , old] = withdrawalExamples[0];
  await f.say('save', original);
  const saved = f.edges()[0];
  await f.say('other', 'Запомни: мой пропуск Веста — медный.');
  await f.say('price', 'Запомни: мой пропуск Лира стоит 880.');
  const before = f.store.createSnapshot('before');
  f.advance(1000);
  await f.say('withdrawal', withdrawal);
  assert.ok(f.ingestor.isHistorySuppressed(f.bot.id, 'save'));
  f.reopen();
  f.store.restoreSnapshot(before.snapshotId);
  assert.equal(f.store.getEdgeRaw(saved.id).status, 'retracted');
  assert.doesNotMatch((await f.recall('restored', query)).markdown, old);
  assert.match((await f.recall('other-question', 'Какой мой пропуск Веста?')).markdown, /медный/);
  assert.match((await f.recall('price-question', 'Сколько стоит мой пропуск Лира?')).markdown, /стоит 880/);
  f.advance(2000);
  await f.say('replacement', 'Запомни: мой пропуск Лира — золотой.');
  f.advance(3 * 86400000);
  f.reopen();
  const fresh = await f.recall('fresh', query);
  assert.doesNotMatch(fresh.markdown, old);
  assert.match(fresh.markdown, /золотой/);
});

test('a late withdrawal cannot supersede a newer reaffirmation', async t => {
  const f = setup(t, true);
  const [, original, withdrawal, query, , old] = withdrawalExamples[1];
  await f.say('save', original);
  f.advance(1000);
  const now = f.clock();
  f.advance(1000);
  await f.say('again', original);
  await f.say('late', withdrawal, { now });
  f.advance(3 * 86400000);
  f.reopen();
  assert.match((await f.recall('still', query)).markdown, old);
  assert.equal(f.edges()[0].proofCount, 2);
});

test('another owner, a guess, restricted or ambiguous input cannot permanently retract a saved statement', async t => {
  const [, original, withdrawal, query, , old] = withdrawalExamples[0];
  const f = setup(t, true);
  await f.say('save', original);
  const edge = f.edges()[0];
  const restricted = memoryScope => ({ bot: { ...f.bot, memoryScope: { ...f.bot.memoryScope, ...memoryScope } } });
  const cases = [
    ['Мой пропуск Лира отозван?'], ['Мой пропуск Лира, возможно, отозван.'],
    ['Мой пропуск Лира отозван. Беру слова обратно.'], ['Переведи: мой пропуск Лира отозван.'],
    ['Мой пропуск Лира отозван. Это пример.'], ['Мой пропуск Лира плюс отозван.'],
    ['Мой пропуск Лира отозван. Не сохраняй.'], ['Без памяти. Мой пропуск Лира отозван.'],
    ['Мне написали «Мой пропуск Лира отозван».'], ['Мой пропуск Лира и браслет отозваны.'],
    ['Мой пропуск Лира действителен.', { assistantText: withdrawal }],
    [withdrawal, { trustedUserText: false }], [withdrawal, { source: 'proactive_tick' }],
    [withdrawal, { bot: { ...f.bot, id: 'foreign' } }], [withdrawal, { now: new Date('2029-01-10') }],
    [withdrawal, restricted({ lifeGraphWritePolicy: 'disabled' })],
    [withdrawal, restricted({ lifeGraphReadSlices: [] })], [withdrawal, restricted({ allowedCompartments: [] })],
  ];
  for (const [index, [text, opts]] of cases.entries()) {
    f.advance(1000);
    await f.say('probe-' + index, text, opts);
    assert.deepEqual(f.store.getEdgeRaw(edge.id), edge, text);
  }
  await f.say('additional', 'Запомни: мой пропуск Лира — запасной.');
  f.advance(1000);
  await f.say('ambiguous', withdrawal);
  f.advance(3 * 86400000);
  f.reopen();
  const result = await f.recall('both', query);
  assert.match(result.markdown, old);
  assert.match(result.markdown, /запасной/);
});

test('a shorter retention policy cannot revive the older sources, and a new explicit save is allowed', async t => {
  const [, original, withdrawal, query, history, old, note] = withdrawalExamples[1];
  const f = setup(t, true);
  f.bot.memoryScope.episodicRetentionDays = 180;
  const earlier = await f.say('first', original);
  const compact = () => f.botMemory.compactRecords(f.bot.id, [earlier.episodicId],
    { title: 'Brookline', summaryContent: 'My Brookline pass is Amber.' });
  const summary = compact();
  f.advance(1000);
  await f.say('again', original);
  const saved = f.edges()[0];
  assert.equal(saved.proofCount, 2);
  f.bot.memoryScope.episodicRetentionDays = 90;
  f.advance(1000);
  await f.say('withdrawal', withdrawal);
  const during = await f.recall('during', query);
  assert.match(during.markdown, note);
  assert.doesNotMatch(during.markdown, old);
  assert.ok(!f.store.listBotMemoriesRaw(f.bot.id).some(row => row.id === summary.id));
  assert.throws(compact, /quarantined/);
  f.advance(90 * 86400000);
  f.reopen();
  for (const id of ['first', 'again']) assert.ok(f.ingestor.isHistorySuppressed(f.bot.id, id));
  assert.equal((await f.recall('now', query)).markdown, '');
  const past = await f.recall('history', history, { historyOnly: true });
  assert.match(past.markdown, old);
  assert.doesNotMatch(past.markdown, note);
  assert.equal((await f.recall('private', 'Without memory. ' + history)).markdown, '');
  f.dendrem.hardForget(earlier.episodicId);
  assert.ok(!(await f.recall('forgotten', history, { historyOnly: true })).evidenceIds.includes(earlier.episodicId));
  await f.say('renew', original);
  f.reopen();
  const fresh = await f.recall('fresh', query);
  assert.match(fresh.markdown, old);
  assert.ok(!fresh.evidenceIds.includes(saved.id));
  assert.equal(f.edges()[0].provenance.runId, 'renew');
});

test('withdrawing a single saved claim cannot suppress a compound original or a third-party assertion', async t => {
  const f = setup(t, true);
  for (const [original, withdrawal] of [
    ['Запомни: моя карта Сосна — Май. Я люблю груши.', 'Моя карта Сосна отозвана.'],
    ['Remember: my friend\'s membership is Jasper.', 'My friend\'s membership is cancelled.'],
    ['Запомни: наш абонемент Утро — зелёный.', 'Наш абонемент Утро отменён.'],
  ]) {
    await f.say(original, original);
    const active = f.edges();
    assert.ok(active.some(edge => edge.provenance.runId === original));
    f.advance(1000);
    await f.say(withdrawal, withdrawal);
    assert.deepEqual(f.edges(), active);
    assert.equal(f.ingestor.isHistorySuppressed(f.bot.id, original), false);
  }
});

test('a withdrawal itself survives when its prompt recalled the obsolete statement', async t => {
  const [, original, withdrawal, query, history, old, note] = withdrawalExamples[0];
  const f = setup(t, true);
  await f.say('save', original);
  f.advance(1000);
  const context = await f.recall('withdrawal', withdrawal);
  assert.match(context.markdown, old);
  const revoked = await f.say('withdrawal', withdrawal, { assistantText: 'Отмечено.' });
  f.reopen();
  const current = await f.recall('current', query);
  assert.match(current.markdown, note);
  assert.doesNotMatch(current.markdown, old);
  assert.ok(current.evidenceIds.includes(revoked.episodicId));
  const earlier = await f.recall('history', history, { historyOnly: true });
  assert.match(earlier.markdown, old);
  assert.match(earlier.markdown, note);
});

test('a saved withdrawal respects local routing, and a failed write leaves the original intact', async t => {
  const [, original, withdrawal, query, , old, note] = withdrawalExamples[0];
  const f = setup(t, true);
  const local = { route: { provider: 'agent-hub:ollama' } };
  await f.say('save', original);
  const edge = f.edges()[0];
  f.store.upsertEdge({ ...edge, syncPolicy: 'mac_only' });
  f.advance(1000);
  await f.say('remote', withdrawal);
  assert.equal(f.store.getEdgeRaw(edge.id).status, 'confirmed');
  f.advance(1000);
  const append = f.store.appendForensicEvent.bind(f.store);
  f.store.appendForensicEvent = event => {
    if (event.eventType === 'life_graph.edge.withdraw') throw new Error('test interruption');
    return append(event);
  };
  await assert.rejects(f.say('local', withdrawal, local), /test interruption/);
  f.reopen();
  assert.equal(f.store.getEdgeRaw(edge.id).status, 'confirmed');
  assert.equal(f.ingestor.isHistorySuppressed(f.bot.id, 'save'), false);
  await f.say('local', withdrawal, local);
  assert.equal(f.store.getEdgeRaw(edge.id).status, 'retracted');
  const result = await f.recall('current', query, local);
  assert.match(result.markdown, note);
  assert.doesNotMatch(result.markdown, old);
});

test('the same preference gains evidence, distinct ones coexist, a negative update retires only its object', async t => {
  const f = setup(t);
  await f.say('r1', 'Я люблю фасоль. Я люблю томаты.');
  await f.say('r2', 'Я люблю фасоль.');
  const old = f.edges().find(e => e.summaryText.includes('фасоль'));
  assert.equal(old.proofCount, 2);
  assert.equal(f.store.listEntitiesRaw().length, 3);
  assert.equal(old.provenance.runId, 'r1');
  assert.ok(old.provenance.episodicId);
  await f.say('r3', 'Я больше не люблю фасоль.');
  assert.equal(f.edges().length, 2);
  assert.equal(f.store.getEdgeRaw(old.id).status, 'retracted');
  assert.equal(f.edges().find(e => e.relation === 'dislikes').supersedesId, old.id);
  assert.equal(f.ingestor.isHistorySuppressed(f.bot.id, 'r1'), true);
  assert.equal(f.ingestor.isHistorySuppressed(f.bot.id, 'r2'), true);
  const likes = (await f.recall('r4', 'Что я люблю?')).markdown;
  assert.match(likes, /томаты/);
  assert.doesNotMatch(likes, /фасоль/);
  assert.match((await f.recall('r5', 'Что я не люблю?')).markdown, /фасоль/);
});

test('typed corrections survive voice taint, restart, global and per-bot snapshot restore and suppress old answers', async t => {
  const f = setup(t, true);
  await f.say('old', 'Меня зовут Даниил.');
  const previous = await f.recall('repeat', 'Как меня зовут?');
  assert.match(previous.markdown, /Даниил/);
  await f.say('repeat', 'Как меня зовут?', { assistantText: 'Вас зовут Даниил.' });
  const oldScope = f.store.createSnapshot('old', { botId: f.bot.id });
  const oldGlobal = f.store.createSnapshot('old');
  await f.say('correction', 'Поправка: меня зовут Константин.', {
    tainted: true, assistantText: 'Принял.', extractedFacts: [{ relation: 'name_is', summaryText: 'Injected' }],
  });
  const live = (await f.recall('before-restore', 'Как меня зовут?')).markdown;
  assert.match(live, /Константин/);
  assert.doesNotMatch(live, /Даниил|Injected|Принял/);
  f.reopen();
  assert.match((await f.recall('after-reopen', 'Как меня зовут?')).markdown, /Константин/);
  for (const id of [oldScope.snapshotId, oldGlobal.snapshotId]) {
    f.store.restoreSnapshot(id);
    const recall = (await f.recall('current', 'Как меня зовут?')).markdown;
    assert.match(recall, /Константин/);
    assert.doesNotMatch(recall, /Даниил|Injected/);
    assert.ok(f.ingestor.isHistorySuppressed(f.bot.id, 'repeat'));
    assert.ok(f.ingestor.isHistorySuppressed(f.bot.id, 'old'));
    assert.equal(f.ingestor.isHistorySuppressed(f.bot.id, 'correction'), false);
  }
  assert.doesNotMatch(f.mirror(), /Даниил|Константин|Injected/);
});

test('only explicit personal assertions become user facts and sensitive turns never reach DendrEM', async t => {
  const f = setup(t);
  for (const phrase of ['Меня зовут Антон?', 'Он сказал: «Я люблю груши».', 'Translate: I live in Ohio', 'What is my name?', 'Когда мой экзамен?']) {
    assert.equal((await f.say(phrase, phrase)).extractedCount, 0);
  }
  const foreign = { trustedUserText: false };
  await f.say('untrusted', 'Меня зовут Елена', foreign);
  await f.say('scheduled', 'Я учусь в Москве', { source: 'proactive_tick' });
  assert.equal(f.edges().length, 0);
  const discarded = await f.say('private', 'Не запоминай, я живу в Архангельске.');
  assert.equal(discarded.skipped, 'private_turn');
  assert.equal((await f.say('redaction', 'Запомни: пароль SYNTHETIC_TEST_VALUE')).skipped, 'private_turn');
  assert.doesNotMatch(JSON.stringify(f.store.listBotMemoriesRaw()), /Архангельск|SYNTHETIC_TEST_VALUE/);
  assert.equal(f.ingestor.isHistorySuppressed(f.bot.id, 'private'), true);
  await f.ingestor.ingestVoiceCall({
    bot: f.bot, callRecord: { id: 'call', turns: [{ role: 'user', text: 'I live in Munich' }] },
  });
  assert.ok(f.edges().every(e => e.tainted && e.trustTier === 'T2_PROPOSED'));
  await f.say('verified', 'I live in London.');
  assert.match((await f.recall('q', 'Where do I live?')).markdown, /London/);
  assert.doesNotMatch((await f.recall('q2', 'Where do I live?')).markdown, /Munich/);
});

test('unverified chat and voice can establish conversation history but not a personal assertion', async t => {
  const f = setup(t, true);
  const typed = await f.say('guest', 'I chose an amber tablet.', { trustedUserText: false });
  await f.ingestor.ingestVoiceCall({
    bot: f.bot, callRecord: { id: 'guest-voice', turns: [{ role: 'user', text: 'I chose a silver camera.' }] },
  });
  f.botMemory.upsert({
    id: 'legacy', botId: f.bot.id, layer: 'episodic_run', title: 'Earlier chat',
    content: '[2025-03-08T03:00:00Z] (user_chat)\nUser: I chose a green backpack.',
    trustTier: 'T3_EXTERNAL_UNTRUSTED', tainted: true,
  }, { caller: 'agent' });
  f.reopen();
  for (const [i, topic] of ['tablet', 'camera', 'backpack'].entries()) {
    const current = await f.recall('ask' + i, 'What color is my ' + topic + '?');
    assert.equal(current.markdown, '', topic);
    const history = await f.recall('history' + i, 'What did we discuss about the ' + topic + '?');
    assert.match(history.markdown, /TAINTED/);
    assert.ok(history.markdown.includes(topic));
    if (topic !== 'camera') assert.match(history.markdown, /Unverified speaker:/);
  }
  const record = f.store.getBotMemoryRaw(typed.episodicId, { botId: f.bot.id });
  assert.equal(record.trustTier, 'T3_EXTERNAL_UNTRUSTED');
  assert.equal(record.tainted, true);
  assert.equal(f.edges().length, 0);
});

test('one-turn memory bypass precedes cue, hint, history and fact selection and is suppressed on replay', async t => {
  const f = setup(t, true);
  await f.say('known', 'My name is Era. When we discuss Atlas, remind me to check the figures.');
  const query = 'Atlas. What is my name?';
  assert.equal((await f.recall('normal', query)).prospectiveCount, 1);
  for (const phrase of ['Без памяти', 'не используй мою память', 'не учитывайте историю чата',
    'не обращайся к памяти', 'off-the-record', 'off the record', 'Do not use memory',
    'without using my stored memories', 'Don’t\nuse chat history']) {
    const text = query + ' '.repeat(4100) + phrase;
    assert.ok(shouldBypassMemory(text), phrase);
    assert.ok(shouldSkipMemory(text));
    const block = await f.recall('private', text);
    assert.equal(block.markdown, '');
    assert.deepEqual(block.evidenceIds, []);
    const plan = buildInjectPlan({ userQuery: text, forcePersonalRecall: true, activePlan: 'marker',
      rankedRecallLines: ['marker'], appendOnlyLog: ['marker'], branchSummaries: ['marker'] });
    assert.equal(plan.injectedMemoryTokens, 0);
    assert.doesNotMatch(JSON.stringify(plan), /marker/);
  }
  assert.equal(shouldBypassMemory("Don't store this. What's my name?"), false);
  assert.equal(shouldSkipMemory("Don't store this. What's my name?"), true);
  assert.equal(shouldBypassMemory('Do not use memoryless algorithms'), false);
  assert.equal((await f.say('private', query + ' Off the record.')).skipped, 'private_turn');
  f.reopen();
  assert.equal(f.ingestor.isHistorySuppressed(f.bot.id, 'private'), true);
  assert.equal((await f.say('private', 'My name is Echo.')).skipped, 'already_ingested');
  assert.match((await f.recall('later', 'What is my name?')).markdown, /Era/);
  assert.equal((await f.recall('later', 'Atlas')).prospectiveCount, 1);
});

test('private voice utterance beyond clipping and shortened retry leave no transcript or fact', async t => {
  const f = setup(t, true);
  const voice = text => f.ingestor.ingestVoiceCall({ bot: f.bot, callRecord: {
    callId: 'private-call', turns: [{ role: 'user', text: 'My name is Echo.' }, { role: 'user', text }],
  } });
  assert.equal((await voice('Example '.repeat(90) + 'Не сохраняй.')).skipped, 'private_turn');
  f.reopen();
  assert.equal((await voice('Shorter retry')).skipped, 'private_turn');
  assert.equal(f.store.listBotMemoriesRaw().length, 0);
  assert.equal(f.edges().length, 0);
});

test('reminders survive restart, budget misses, retries and ingestion without a saved answer', async t => {
  const f = setup(t, true);
  await f.say('create', 'Когда будем обсуждать поездку в Японию, напомни мне проверить паспорт.');
  f.reopen();
  const question = 'Давай обсудим поездку в Японию';
  assert.equal((await f.recall('no', 'Расскажи мне про Барселону')).prospectiveCount, 0);
  assert.equal((await f.recall('tiny', question, { maxTokens: 10 })).prospectiveCount, 0);
  await f.say('tiny', question);
  assert.equal(f.store.listArmedProspectiveTriggers().length, 1);
  const one = await f.recall('next', question);
  assert.match(one.markdown, /проверить паспорт/);
  assert.equal(one.prospectiveCount, 1);
  assert.equal((await f.recall('next', question)).markdown, one.markdown);
  await f.say('next', question, { assistantText: 'Проверьте паспорт.' });
  assert.equal(f.store.listArmedProspectiveTriggers().length, 1);
  await f.recall('retry', question);
  const bot = { ...f.bot, status: 'active' };
  await f.ingestor.withReminderReply({
    repository: { getBot: async () => bot }, bot, runId: 'retry', route: { provider: 'remote', model: 'mock' },
    userText: question, assistantText: 'Проверьте паспорт.',
  }, async text => {
    assert.equal(text, 'Проверьте паспорт.');
    return { id: 'saved', botId: bot.id, runId: 'retry', role: 'assistant', text, metadata: { beat: 'direct' } };
  });
  assert.equal(f.store.listArmedProspectiveTriggers().length, 0);
  assert.equal((await f.recall('later', question)).prospectiveCount, 0);
});

test('a local reminder survives restart without turning into automatic evidence on a broader history match', async t => {
  const f = setup(t, true);
  const source = await f.say('create', 'When we discuss travel, remind me to pack a compass.', { localReminder: true });
  assert.equal(source.digestUpdated, false);
  f.reopen();
  const active = 'What are my active reminders?';
  const history = 'Search our chat history. What did we discuss about travel?';
  const recall = (text, opts) => f.recall('read', text, opts).then(result => result.markdown);
  assert.doesNotMatch(await recall('Can we discuss travel again?'), /compass/u);
  assert.doesNotMatch(await recall(active), /compass/u);
  assert.match(await recall(active, { ownerReminders: true }), /compass/u);
  assert.match(await recall(history, { historyOnly: true }), /compass/u);
  const [trigger] = f.store.listArmedProspectiveTriggers();
  assert.doesNotMatch(JSON.stringify(trigger), /compass|travel/u);
  f.store.updateProspectiveTriggerStatus(trigger.id, 'cancelled');
  f.reopen();
  assert.doesNotMatch(await recall('What did we discuss about my travel reminders?', { ownerReminders: true }), /compass/u);
  assert.doesNotMatch(await recall(active, { ownerReminders: true }), /compass/u);
  assert.match(await recall(history, { historyOnly: true }), /compass/u);
});

test('a concurrent final write cannot repeat the same local reminder', async t => {
  const f = setup(t);
  const bot = { ...f.bot, status: 'active' };
  await f.say('request', 'When we discuss Rome, remind me to confirm flights.');
  const ctx = { repository: { getBot: async () => bot }, bot, route: { provider: 'remote', model: 'mock' },
    userText: 'Rome?', assistantText: 'Ready.' };
  for (const id of ['one', 'two']) await f.recall(id, ctx.userText);
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const first = f.ingestor.withReminderReply({ ...ctx, runId: 'one' }, async text => {
    started.resolve(text);
    await pending.promise;
    return { id: 'm', botId: bot.id, runId: 'one', role: 'assistant', text, metadata: { beat: 'single' } };
  });
  assert.equal(await started.promise, 'Ready.\n\nReminder: confirm flights.');
  assert.equal(f.store.listArmedProspectiveTriggers().length, 1);
  const second = await f.ingestor.withReminderReply({ ...ctx, runId: 'two' }, async (text = ctx.assistantText) => text);
  assert.equal(second, 'Ready.');
  pending.resolve();
  assert.equal((await first).text, 'Ready.\n\nReminder: confirm flights.');
  assert.equal(f.store.listArmedProspectiveTriggers().length, 0);
});

test('a prepared reminder does not bypass revocation, provider, privacy or redaction at chat write', async t => {
  const f = setup(t);
  const bot = { ...f.bot, status: 'active' };
  await f.say('request', 'When we discuss Rome, remind me to confirm flights.');
  const ctx = { repository: { getBot: async () => bot }, bot, route: { provider: 'remote', model: 'mock' },
    runId: 'one', userText: 'Rome?', assistantText: 'Ready.' };
  const block = await f.recall(ctx.runId, ctx.userText);
  assert.equal(block.prospectiveCount, 1);
  const send = options => f.ingestor.withReminderReply({ ...ctx, ...options }, async (text = ctx.assistantText) => text);
  for (const change of [{ runId: 'two' }, { route: { provider: 'other', model: 'mock' } },
    { userText: 'Rome? Without memory.' }, { userText: 'Rome? Не сохраняй.' }, { assistantText: '[REDACTED]' },
    { repository: { getBot: async () => ({ ...bot, memoryScope: { allowedCompartments: [] } }) } },
    { repository: { getBot: async () => undefined } }]) assert.equal(await send(change), ctx.assistantText);
  f.ingestor.redactor = { scrubString: text => text.replace('flights', '[REDACTED]') };
  assert.equal(await send(), ctx.assistantText);
  f.ingestor.redactor = null;
  const edge = f.store.getEdgeRaw(block.stats.prospectiveEdgeIds[0]);
  f.store.upsertEdge({ ...edge, summaryText: 'When we discuss Rome, remind me to change flights' });
  assert.equal(await send(), ctx.assistantText);
  f.store.upsertEdge(edge);
  assert.equal(f.store.listArmedProspectiveTriggers().length, 1);
  f.dendrem.hardForget(block.stats.prospectiveEdgeIds[0], { botId: bot.id });
  assert.equal(await send(), ctx.assistantText);
});

test('hard forget cascades through episodes, compacted notes, FTS, triggers and snapshots without erasing unrelated evidence', async t => {
  const f = setup(t, true);
  const stored = await f.say('source', 'When we discuss Tokyo, remind me to check Serendipity.');
  const edge = f.edges()[0];
  const derived = f.botMemory.compactRecords(f.bot.id, [stored.episodicId], {
    title: 'Summary', summaryContent: 'Serendipity and Tokyo',
  });
  const keep = f.botMemory.upsert({ botId: f.bot.id, title: 'Other', content: 'Keep', layer: 'semantic_note' });
  const snap = f.store.createSnapshot();
  assert.throws(() => f.dendrem.hardForget(edge.id, { botId: 'other' }), /scope/);
  assert.equal(f.store.listArmedProspectiveTriggers().length, 1);
  f.dendrem.hardForget(edge.id, { botId: f.bot.id });
  assert.equal(f.store.getEntityRaw(edge.toEntityId), null);
  assert.ok(f.store.isTombstoned(edge.id));
  assert.equal(f.store.listArmedProspectiveTriggers().length, 0);
  assert.equal(f.store.getBotMemoryRaw(stored.episodicId), null);
  assert.equal(f.store.getBotMemoryRaw(derived.id), null);
  assert.doesNotMatch(JSON.stringify(f.store.getSnapshot(snap.snapshotId)), /Serendipity/);
  f.reopen();
  f.store.restoreSnapshot(snap.snapshotId);
  assert.equal(f.store.searchEdgesFts('Serendipity').length, 0);
  assert.equal(f.store.listBotMemoriesRaw(f.bot.id, { recallTerms: ['Serendipity'] }).length, 0);
  assert.equal(f.store.getBotMemoryRaw(keep.id).content, 'Keep');
  assert.ok(f.ingestor.isHistorySuppressed(f.bot.id, 'source'));
  assert.equal(f.store.getEdgeRaw(edge.id), null);
  assert.doesNotMatch(f.store.exportForensicJsonl(), /Serendipity/);
});

test('scoped clear cannot destroy a second bot graph or resurrect a cleared layer', async t => {
  const f = setup(t);
  const other = { ...f.bot, id: 'other' };
  await f.say('mine', 'Я люблю яблоки.');
  await f.say('theirs', 'Я люблю молоко.', { bot: other });
  const snap = f.store.createSnapshot('both');
  await f.ingestor.clearMemory({ botId: f.bot.id, includeLifeGraph: true, clearAll: true });
  f.store.restoreSnapshot(snap.snapshotId);
  assert.equal(f.edges().length, 1);
  assert.equal(f.edges()[0].provenance.botId, other.id);
  assert.equal(f.store.listBotMemoriesRaw(f.bot.id).length, 0);
  assert.ok(f.store.listBotMemoriesRaw(other.id).length);
  assert.throws(() => f.botMemory.compactRecords(f.bot.id, [f.store.listBotMemoriesRaw(other.id)[0].id],
    { summaryContent: 'copied' }), /source/);
});

test('nightly compaction preserves a long-tail observation and does not recursively grow previous summaries', async t => {
  const f = setup(t);
  f.botMemory.upsert({ botId: f.bot.id, layer: 'episodic_run', title: 'Build', content: 'filler '.repeat(400) + 'Orion 73ms' });
  await f.say('typed', 'Я работаю над проектом Атлас.');
  await f.dream.runCycle({ botId: f.bot.id });
  f.advance(86_400_000);
  await f.dream.runCycle({ botId: f.bot.id });
  const summaries = f.botMemory.list(f.bot.id).filter(r => r.tags.includes('nrem_summary'));
  assert.equal(summaries.length, 1);
  assert.match((await f.recall('later', 'What did we discuss yesterday about Orion?')).markdown, /73ms/);
  assert.equal(f.botMemory.list(f.bot.id, { layer: 'episodic_run' }).length, 1);
  f.advance(86_400_000);
  assert.equal(f.botMemory.list(f.bot.id, { layer: 'episodic_run' }).length, 0);
});

test('async compaction cannot overwrite edits, reinsert a forgotten record or lose concurrent writes', async t => {
  const f = setup(t);
  const record = f.botMemory.upsert({ botId: f.bot.id, layer: 'episodic_run', title: 'Solo', content: 'ForgetOrchid' });
  await f.dream.runCycle({ botId: f.bot.id, compactorFn: async () => {
    f.dendrem.hardForget(record.id);
    f.botMemory.upsert({ botId: f.bot.id, layer: 'semantic_note', title: 'New', content: 'Concurrent' });
    return 'ForgetOrchid';
  } });
  assert.doesNotMatch(JSON.stringify(f.botMemory.list(f.bot.id)), /ForgetOrchid/);
  assert.equal(f.botMemory.list(f.bot.id).some(r => r.content === 'Concurrent'), true);
});

test('a remote cross-bot grant respects source expiry, compartment and locality across compaction', async t => {
  const f = setup(t);
  const src = f.botMemory.upsert({
    botId: f.bot.id, layer: 'episodic_run', title: 'offline', content: 'Local',
    compartment: 'PERSONAL_PRIVATE', syncPolicy: 'mac_only', expiresAt: '2026-04-05T00:00:00Z',
  });
  const summary = f.botMemory.compactRecords(f.bot.id, [src.id], { title: 'summary', summaryContent: 'Local' });
  assert.equal(summary.syncPolicy, src.syncPolicy);
  assert.equal(summary.compartment, src.compartment);
  assert.equal(summary.expiresAt, src.expiresAt);
  const cross = new CrossBotMemoryProtocol(f.store, { clock: f.clock });
  const query = { requesterBotId: 'other', targetBotId: f.bot.id };
  cross.grantAccess({ ...query, layers: ['working_core'], allowedCompartments: ['PERSONAL_PRIVATE'], scope: 'standing' });
  assert.equal((await cross.queryCrossBotMemory(query)).records.length, 0);
  assert.equal((await cross.queryCrossBotMemory({ ...query, isLocalRoute: true })).records.length, 1);
  f.advance(86_400_000);
  assert.equal((await cross.queryCrossBotMemory({ ...query, isLocalRoute: true })).records.length, 0);
});

test('existing profile FTS is populated exactly once, stays current on edit and removes cleared rows', async t => {
  const f = setup(t, true);
  const rec = f.botMemory.upsert({ botId: f.bot.id, layer: 'semantic_note', title: 'Topic', content: 'Лимонад' });
  // Simulate v2 without the new external-content index. This DB is disposable.
  f.store.db.exec('DROP TRIGGER bot_memory_ai; DROP TRIGGER bot_memory_au; DROP TRIGGER bot_memory_ad; DROP TABLE bot_memory_fts');
  f.reopen();
  const search = term => f.store.listBotMemoriesRaw(f.bot.id, { recallTerms: [term], limit: 3 });
  assert.equal(search('лимонад').length, 1);
  f.botMemory.upsert({ ...rec, content: 'Кисель' });
  assert.equal(search('лимонад').length, 0);
  f.reopen();
  assert.equal(search('кисель').length, 1);
  await f.ingestor.clearMemory({ botId: f.bot.id, layer: 'semantic_note' });
  assert.equal(search('кисель').length, 0);
});

test('one committed run records one observation and a failed correction cannot leak partial writes', async t => {
  const f = setup(t, true);
  const original = await f.say('first', 'I live in Perth.');
  const retried = await f.say('first', 'I live in Perth.');
  assert.equal(retried.episodicId, original.episodicId);
  assert.equal(f.edges()[0].proofCount, 1);
  const before = f.mirror();
  const upsert = f.store.upsertEdge.bind(f.store);
  f.store.upsertEdge = edge => {
    if (edge.summaryText.includes('Boston')) throw new Error('injected failure');
    return upsert(edge);
  };
  await assert.rejects(() => f.say('next', 'I live in Boston.'), /injected failure/);
  assert.equal(f.mirror(), before);
  assert.equal(f.store.findTurn(f.bot.id, 'next'), null);
  assert.equal(f.ingestor.isHistorySuppressed(f.bot.id, 'first'), false);
  assert.match((await f.recall('recall', 'Where do I live?')).markdown, /Perth/);
  f.store.upsertEdge = upsert;
  await f.say('next', 'I live in Boston.');
  assert.match((await f.recall('recall', 'Where do I live?')).markdown, /Boston/);
});

test('inflected category chooses the right object and never a similar unrelated preference', async t => {
  const f = setup(t);
  await f.say('tea', 'Запомни, я предпочитаю чай сорта Малахит.');
  await f.say('coffee', 'Предпочитаю кофе сорта Опал.');
  const result = await f.recall('tea-query', 'Какой сорт чая я предпочитаю?');
  assert.match(result.markdown, /Малахит/);
  assert.doesNotMatch(result.markdown, /Опал/);
  assert.equal((await f.recall('wine', 'Какой сорт вина я предпочитаю?')).markdown, '');
});

test('invalid selectors cannot turn a narrow request into a broad clear', async t => {
  const f = setup(t);
  const a = f.botMemory.upsert({ botId: f.bot.id, layer: 'semantic_note', title: 'one', content: 'Test' });
  const b = f.botMemory.upsert({ botId: f.bot.id, layer: 'semantic_note', title: 'two', content: 'Other' });
  for (const bad of [{ botId: ' ', clearAll: true }, { botId: f.bot.id, layer: ' ' }, { botId: f.bot.id, scope: 'typo' }]) {
    await assert.rejects(() => f.ingestor.clearMemory(bad));
  }
  assert.equal(f.botMemory.list(f.bot.id).length, 2);
  await f.ingestor.clearMemory({ botId: f.bot.id, targetId: a.id });
  assert.equal(f.store.getBotMemoryRaw(a.id), null);
  assert.ok(f.store.getBotMemoryRaw(b.id));
});

test('selection applies compartment and route before the candidate limit', async t => {
  const f = setup(t);
  const edge = (i, labels) => f.dendrem.upsertEdge({
    fromEntityId: 'user', toEntityId: 'topic' + i, relation: 'build', domainSlice: 'project',
    summaryText: 'Aurora ' + i, ...labels,
  }, { caller: 'user' });
  for (let i = 0; i < 10; i++) edge(i, { syncPolicy: 'mac_only' });
  for (let i = 10; i < 20; i++) edge(i, { compartment: 'CONFIDENTIAL_NDA' });
  edge('visible', { summaryText: 'Aurora allowed signal after many irrelevant confidential matches' });
  const results = f.dendrem.search({ botId: f.bot.id, ...f.bot.memoryScope }, 'Aurora', { isLocalRoute: false, limit: 1 });
  assert.equal(results.length, 1);
  assert.match(results[0].edge.summaryText, /allowed signal/);
});

test('forgetting an episode retracts facts with no surviving evidence, while another observation keeps its own fact', async t => {
  const f = setup(t);
  const a = await f.say('initial', 'Я люблю чай. Я люблю шоколад.');
  const b = await f.say('later', 'Я люблю чай.');
  const tea = f.edges().find(e => e.summaryText.includes('чай'));
  f.dendrem.hardForget(a.episodicId, { botId: f.bot.id });
  assert.equal(f.edges().length, 1);
  assert.equal(f.edges()[0].id, tea.id);
  assert.equal(f.edges()[0].proofCount, 1);
  assert.equal(f.edges()[0].provenance.episodicId, b.episodicId);
  assert.match((await f.recall('tea', 'Что я люблю?')).markdown, /чай/);
  f.dendrem.hardForget(b.episodicId, { botId: f.bot.id });
  assert.equal(f.edges().length, 0);
});

test('scoped forget also removes an unshared target synthesized by the previous ingestor', t => {
  const f = setup(t);
  const target = f.dendrem.upsertEntity({ id: 'legacy-target', canonicalName: 'Preference: cocoa', summary: 'I like cocoa' }, { caller: 'user' });
  f.store.upsertEntity({ ...target, provenance: [], attributes: {} });
  const { edge } = f.dendrem.upsertEdge({
    fromEntityId: 'ent_user_self', toEntityId: target.id, summaryText: target.summary, relation: 'prefers',
    provenance: { botId: f.bot.id, sourceKind: 'user_chat', runId: 'legacy' },
  }, { caller: 'user' });
  f.dendrem.hardForget(edge.id, { botId: f.bot.id });
  assert.equal(f.store.getEntityRaw(target.id), null);
  assert.equal(f.ingestor.isHistorySuppressed(f.bot.id, 'legacy'), true);
});

test('asking about active reminders cannot revive a cancelled reminder from its original transcript', async t => {
  const f = setup(t);
  await f.say('intent', 'Когда будем обсуждать поездку в Японию, напомни мне проверить паспорт.');
  const question = 'Какие у меня есть активные напоминания?';
  assert.match((await f.recall('before', question)).markdown, /паспорт/);
  await f.say('cancel', 'Больше не напоминай мне про паспорт');
  assert.equal(f.store.listArmedProspectiveTriggers().length, 0);
  assert.doesNotMatch((await f.recall('after', question)).markdown, /паспорт/);
});

test('named deadline changes supersede only that task across graph restore, reversion and expiry', async t => {
  const f = setup(t, true);
  await f.say('alpha', 'My deadline for Altair: 2026-05-07.');
  await f.say('beta', 'Дедлайн по Сириусу — 11 мая.');
  await f.say('other', 'У меня экзамен по Сириусу 14 июня.');
  const first = f.store.createSnapshot('other tasks');
  f.advance(60_000);
  await f.say('new-alpha', 'Correction: my deadline for Altair: 2026-06-22.');
  await f.say('new-beta', 'Поправка: дедлайн по Сириусу — 25 мая.');
  const middle = f.store.createSnapshot('after change');
  const current = async () => {
    const alpha = (await f.recall('qa', 'When is my deadline for Altair?')).markdown;
    assert.match(alpha, /2026-06-22/);
    assert.doesNotMatch(alpha, /2026-05-07|Сириус/);
    const beta = (await f.recall('qb', 'Когда у меня дедлайн по Сириусу?')).markdown;
    assert.match(beta, /25 мая/);
    assert.doesNotMatch(beta, /11 мая|Altair|экзамен/);
    assert.equal(f.edges().filter(e => e.relation === 'academic_event').length, 3);
    assert.ok(f.edges().some(e => e.summaryText.includes('экзамен')));
  };
  await current();
  f.advance(3 * 86_400_000);
  f.reopen();
  f.store.restoreSnapshot(first.snapshotId);
  await current();
  // Explicitly returning to the first value requires a fresh edge, not resurrection.
  await f.say('alpha-again', 'My deadline for Altair: 2026-05-07.');
  f.reopen();
  for (const snapshot of [first, middle]) {
    f.store.restoreSnapshot(snapshot.snapshotId);
    const result = await f.recall('qa', 'When is my deadline for Altair?');
    assert.match(result.markdown, /2026-05-07/);
    assert.doesNotMatch(result.markdown, /2026-06-22/);
    assert.equal(f.store.getEdgeRaw(result.evidenceIds[0]).provenance.runId, 'alpha-again');
  }
  f.dendrem.hardForget(f.edges().find(e => e.summaryText.includes('Altair')).id);
  f.reopen();
  for (const snapshot of [middle, first]) {
    f.store.restoreSnapshot(snapshot.snapshotId);
    assert.equal((await f.recall('again', 'When is my deadline for Altair?')).markdown, '');
    assert.match((await f.recall('beta', 'Когда у меня дедлайн по Сириусу?')).markdown, /25 мая/);
  }
});

test('named task lookup is exact before top-k and still respects access boundaries', async t => {
  const f = setup(t, true);
  for (let i = 1; i <= 45; i++) await f.say('task-' + i, 'My deadline for Orion-' + i + ': 2026-07-12.');
  await f.say('change', 'My deadline for Orion-2: 2026-08-03.');
  f.reopen();
  for (let i = 1; i <= 46; i++) {
    const result = await f.recall('q', 'When is my deadline for Orion-' + i + '?');
    assert.equal(result.lifeGraphCount, i === 46 ? 0 : 1);
    if (i <= 45) assert.ok(result.markdown.includes('Orion-' + i + ': ' + (i === 2 ? '2026-08-03' : '2026-07-12')));
    else assert.equal(result.markdown, '');
  }
  f.bot.memoryScope.lifeGraphReadSlices = [];
  assert.equal((await f.recall('restricted', 'When is my deadline for Orion-2?')).markdown, '');
});

test('upgrading a legacy named deadline preserves one authorized match until the owner changes it', async t => {
  const f = setup(t, true);
  await f.say('initial', 'My deadline for Altair: 2026-04-15.');
  const old = f.edges()[0];
  f.store.upsertEdge({ ...old, exclusivityKey: null });
  f.reopen();
  const query = 'When is my deadline for Altair?';
  assert.match((await f.recall('before', query)).markdown, /2026-04-15/);
  assert.equal(f.store.getEdgeRaw(old.id).exclusivityKey, null);
  await f.say('change', 'My deadline for Altair is Friday.');
  assert.equal(f.store.getEdgeRaw(old.id).status, 'retracted');
  assert.match((await f.recall('after', query)).markdown, /Friday/);
  await f.say('remove', 'My deadline for Altair: cancelled.');
  const result = await f.recall('after-cancel', query);
  assert.match(result.markdown, /cancelled/);
  assert.doesNotMatch(result.markdown, /Friday|2026-04-15/);
});

test('older asynchronous correction cannot replace an owner reaffirmation or re-enter through an episode', async t => {
  const f = setup(t, true);
  await f.say('now', 'I live in Perth.');
  f.advance(180_000);
  await f.say('again', 'I live in Perth.');
  const snapshot = f.store.createSnapshot('latest');
  const result = await f.say('late', 'I live in Sydney.', { now: new Date(+f.clock() - 60_000) });
  assert.equal(result.skipped, 'superseded_turn');
  assert.equal(f.ingestor.isHistorySuppressed(f.bot.id, 'late'), true);
  assert.equal(f.store.listEntitiesRaw().some(e => e.canonicalName === 'Sydney'), false);
  assert.equal((await f.recall('late-history', 'What did we discuss about Sydney?')).markdown, '');
  f.reopen();
  f.store.restoreSnapshot(snapshot.snapshotId);
  assert.match((await f.recall('current', 'Where do I live?')).markdown, /Perth/);
  await f.say('correct', 'I live in Rome. I live in Perth. I live in Rome.');
  assert.match((await f.recall('after', 'Where do I live?')).markdown, /Rome/);
  assert.equal(f.edges().filter(e => e.relation === 'lives_in').length, 1);
});

test('clock rollback excludes future episodes and facts before the bounded search window', async t => {
  const f = setup(t, true);
  const title = 'Orion';
  f.botMemory.upsert({ botId: f.bot.id, layer: 'episodic_run', title, content: 'Orion present' });
  f.advance(60_000);
  for (let i = 0; i < 132; i++) {
    f.botMemory.upsert({ botId: f.bot.id, layer: 'episodic_run', title, content: 'Orion Orion future ' + i });
    f.dendrem.upsertEdge({ fromEntityId: 'owner', toEntityId: 'future-' + i, relation: 'tracks',
      summaryText: 'Orion future ' + i, compartment: 'PERSONAL_PRIVATE' }, { caller: 'user' });
  }
  f.advance(-60_000);
  f.reopen();
  f.dendrem.upsertEdge({ fromEntityId: 'owner', toEntityId: 'existing', relation: 'tracks',
    summaryText: 'Orion present graph', compartment: 'PERSONAL_PRIVATE' }, { caller: 'user' });
  const result = await f.recall('current', 'What about Orion?');
  assert.equal(result.episodicCount, 1);
  assert.equal(result.lifeGraphCount, 1);
  assert.doesNotMatch(result.markdown, /future/);
  f.advance(60_000);
  assert.match((await f.recall('next', 'What about Orion?')).markdown, /future/);
});
