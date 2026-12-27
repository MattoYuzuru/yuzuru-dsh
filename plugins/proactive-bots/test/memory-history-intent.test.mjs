import test from 'node:test';
import assert from 'node:assert/strict';
import { historySamples } from './fixtures/memory-history-intent.mjs';
import { explicitlySearchesHistory } from '../core/memory/recall-policy.js';
import { shouldBypassMemory, shouldSkipMemory } from '../core/memory/fact-extractor.js';
import { buildInjectPlan, needsPersonalMemory } from '../core/memory/inject-plan.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';

const bot = { id: 'dot', memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'], lifeGraphWritePolicy: 'disabled' } };
const ru = 'Поищи в нашей переписке. ';
const en = 'Search our chat history. ';

function setup(t) {
  let now = Date.UTC(2026, 6, 3, 10);
  const clock = () => new Date(now);
  const store = new SqliteDendremStore({ dbPath: ':memory:', clock });
  t.after(() => store.close());
  const memory = new AutoMemoryIngestor({ clock, sqliteStore: store, botMemory: new BotMemoryService(store, { clock }) });
  let id = 0;
  const say = (userText, assistantText, owner = bot) => memory.ingestTurn({ bot: owner, runId: 'example' + ++id,
    source: 'user_chat', trustedUserText: true, userText, assistantText });
  const ask = async queryText => {
    const { stats, markdown } = await memory.buildPromptMemoryBlock({ bot, queryText });
    assert.ok(!stats.memoryUnavailable, queryText);
    return markdown;
  };
  return { ask, say, memory, nextDay: () => { now += 86_400_000; } };
}

for (const sample of historySamples) {
  test(sample.lang + ': only a direct request retrieves the previous reply', async t => {
    const { ask, say } = setup(t);
    await say(sample.user, sample.reply);
    for (const q of sample.commands) {
      assert.equal(explicitlySearchesHistory(q), true, q);
      assert.equal(shouldBypassMemory(q), false, q);
      assert.equal(needsPersonalMemory(q), true, q);
      assert.ok((await ask(q)).includes(sample.marker), q);
    }
    for (const q of [...sample.incidental, ...sample.general]) {
      assert.equal(explicitlySearchesHistory(q), false, q);
      assert.equal(needsPersonalMemory(q), false, q);
      assert.equal(shouldSkipMemory(q), false, q);
      assert.equal(await ask(q), '', q);
    }
    for (const q of sample.general) assert.equal(shouldBypassMemory(q), false, q);
  });

  test(sample.lang + ': refusals bypass recent turns, pins, reminders and recall, including beyond the query limit', async t => {
    const { ask, say, memory } = setup(t);
    const refusal = sample.declines[0];
    assert.equal((await say(refusal, 'reply')).skipped, 'private_turn');
    let reads = 0;
    memory.sqliteStore = new Proxy({}, { get() { ++reads; throw new Error('unexpected access'); } });
    for (const q of [...sample.declines, ru + 'text '.repeat(1000) + refusal, en + 'текст '.repeat(1000) + refusal]) {
      assert.equal(shouldBypassMemory(q), true, q);
      assert.equal(shouldSkipMemory(q), true, q);
      assert.equal(explicitlySearchesHistory(q), false, q);
      assert.equal(needsPersonalMemory(q), false, q);
      assert.equal(await ask(q), '', q);
      const plan = buildInjectPlan({ userQuery: q, forcePersonalRecall: true, branchSummaries: ['marker'],
        appendOnlyLog: ['marker'], rankedRecallLines: ['marker'], activePlan: 'marker' });
      assert.doesNotMatch(JSON.stringify(plan), /marker/, q);
    }
    assert.equal(reads, 0);
  });
}

test('the two shortcuts keep the actual topic across languages, bots and speaker constraints', async t => {
  const { ask, say, memory } = setup(t);
  await say('Нужен срок у проекта Гиацинт.', 'Для Гиацинта выбрали 17 мая.');
  await say('Which ferry did we book?', 'The Starling ferry at noon.');
  await say('В нашем чате было сообщение о переписке?', 'Our chat history is empty.');
  await say('Гиацинт и ferry', 'other bot', { ...bot, id: 'unrelated' });
  const seen = [];
  memory.semanticRanker = { enabled: true, rank(query, rows) { seen.push(query); return rows; } };
  for (const [topic, answer] of [
    ['Какой срок у проекта Гиацинт?', '17 мая'],
    ['Which ferry did we book?', 'Starling'],
  ]) {
    const a = await ask(ru + topic);
    const b = await ask(en + topic);
    assert.ok(a.includes(answer));
    assert.equal(a, b);
    assert.doesNotMatch(a, /other bot|history is empty/);
    assert.deepEqual(seen.splice(0), [topic, topic]);
  }
  for (const prefix of [ru, en]) {
    const asked = await ask(prefix + 'What did I ask about the ferry?');
    assert.match(asked, /Which ferry/);
    assert.doesNotMatch(asked, /Starling/);
  }
  assert.equal(await ask('Какой срок у проекта Гиацинт?'), '');
  assert.equal(await ask('How do I book a ferry?'), '');
});

test('direct topics survive quotation and command vocabulary, even with an unrelated negative', async t => {
  const { ask, say } = setup(t);
  await say('Сорт чая?', 'Лунный сад.');
  await say('Сообщение про мост?', 'Ледоход.');
  await say('Новая выставка?', 'Литографии.');
  assert.match(await ask('Поищи в переписке «чая». Не ищи в интернете.'), /Лунный сад/);
  const result = await ask('Search our chat history. «Сообщение»');
  assert.match(result, /Ледоход/);
  assert.doesNotMatch(result, /Литографии|Лунный сад/);
});

test('indirect commands and general technical terminology stay out of transcript search', () => {
  for (const q of [
    'Он проверил нашу переписку.', 'She checked our conversation.', 'Сказала «найди в истории чата».',
    'They were searching through our earlier messages.', 'Он сказал: «Поищи в чате».', 'Example: Recall our conversation.',
  ]) {
    assert.equal(shouldBypassMemory(q), true, q);
    assert.equal(shouldSkipMemory(q), false, q);
    assert.equal(explicitlySearchesHistory(q), false, q);
    assert.equal(needsPersonalMemory(q), false, q);
  }
  for (const q of ['Check conversation examples.', 'Search chat bots for translation.', 'Check the chat-bot.',
    'Найди чат поддержки.', 'Посмотри на сообщения компилятора.']) {
    assert.equal(explicitlySearchesHistory(q), false, q);
    assert.equal(shouldBypassMemory(q), false, q);
    assert.equal(needsPersonalMemory(q), false, q);
  }
});

test('a personal reference to earlier discussion is not a reported command or a refusal', async t => {
  const { ask, say } = setup(t);
  await say('Which ferry did we book?', 'The Starling ferry at noon.');
  await say('Какой паром мы выбрали?', 'Паром «Маяк».');
  for (const [q, marker] of [
    ['Looking back at our conversation, which ferry did we book?', 'Starling'],
    ['I was looking back at our previous conversation about the ferry.', 'Starling'],
    ["I don't recall our previous conversations about the ferry.", 'Starling'],
    ['I cannot recall our chat. What did we discuss about the ferry?', 'Starling'],
    ['Я проверил нашу переписку. Какой паром мы выбрали?', 'Маяк'],
  ]) {
    assert.equal(shouldBypassMemory(q), false, q);
    assert.equal(explicitlySearchesHistory(q), false, q);
    assert.equal(needsPersonalMemory(q), true, q);
    assert.equal(shouldSkipMemory(q), false, q);
    assert.ok((await ask(q)).includes(marker), q);
  }
  for (const q of ['Не надо поднимать историю.', 'Не ищи в истории.', 'Не надо смотреть нашу переписку.',
    'Please do not search our previous chats.', 'Don’t look up our earlier messages.']) {
    assert.equal(shouldBypassMemory(q), true, q);
    assert.equal(shouldSkipMemory(q), true, q);
  }
});

test('today is a local-day filter for either shortcut, regardless of the question language', async t => {
  const { ask, say, nextDay } = setup(t);
  await say('Наш маршрут, ferry?', 'Yesterday-marker');
  nextDay();
  await say('Наш маршрут, ferry?', 'Today-marker');
  for (const q of ['Which ferry today?', 'Какой маршрут сегодня?']) {
    const a = await ask(ru + q);
    const b = await ask(en + q);
    assert.equal(a, b);
    assert.match(a, /Today-marker/);
    assert.doesNotMatch(a, /Yesterday-marker/);
  }
  assert.match(await ask(en + 'Which ferry yesterday?'), /Yesterday-marker/);
});
