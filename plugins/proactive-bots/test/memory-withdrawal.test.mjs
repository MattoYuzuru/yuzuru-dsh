import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { extractUserFacts } from '../core/memory/fact-extractor.js';
import { disownedRevision } from '../core/memory/attribution.js';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dots-retracted-'));
  const bot = { id: 'dot', memoryScope: {
    allowedCompartments: ['PERSONAL_PRIVATE'], lifeGraphReadSlices: ['personal', 'study'],
  } };
  let store, memory, ms = Date.UTC(2026, 8, 3);
  const clock = () => new Date(ms);
  const reopen = () => {
    store?.close();
    store = new SqliteDendremStore({ dbPath: join(dir, 'memory.sqlite'), clock });
    memory = new AutoMemoryIngestor({ clock, sqliteStore: store,
      botMemory: new BotMemoryService(store, { clock }), dendrem: new DendremService(store, { clock }) });
  };
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  reopen();
  return {
    reopen, active: () => store.listEdgesRaw().map(row => row.id).sort(),
    say: (userText, runId) => {
      ms += 1000;
      return memory.ingestTurn({ bot, runId, source: 'user_chat', trustedUserText: true, userText });
    },
    ask: async queryText => {
      const result = await memory.buildPromptMemoryBlock({ bot, queryText });
      assert.ok(!result.stats.memoryUnavailable);
      return result.markdown;
    },
  };
}

for (const [label, original, withdrawn, query, expected, rejected] of [
  ['preference', 'Я люблю сельдерей.', 'Я больше не люблю сельдерей. Беру слова обратно.', 'Что я люблю?', /люблю сельдерей/, /не люблю/],
  ['move', 'Я живу в Гатчине.', 'Я переехал в Ирбит. Не учитывай это.', 'Где я живу?', /Гатчине/, /Ирбит/],
  ['name', 'Меня зовут Герман.', 'Меня зовут Семён. Беру свои слова обратно!', 'Как меня зовут?', /Герман/, /Семён/],
  ['deadline', 'Дедлайн по Берёзе — 16 мая.', 'Дедлайн по Берёзе — 27 мая.\nБеру это обратно.', 'Когда у меня дедлайн по Берёзе?', /16 мая/, /27 мая/],
  ['English preference', 'I like oats.', "I don't like oats. I take that back.", 'What do I like?', /like oats/, /don.t like/],
  ['English move', 'I live in Brookfield.', 'I moved to Lakefield. Disregard that.', 'Where do I live?', /Brookfield/, /Lakefield/],
  ['English name', 'My name is Alice.', 'My name is Eva. Ignore that.', 'What is my name?', /Alice/, /Eva/],
  ['English deadline', 'Deadline for Lantern — 12 May.', 'Deadline for Lantern — 15 May. I take it back.', 'When is my deadline for Lantern?', /12 May/, /15 May/],
]) {
  test('withdrawn ' + label + ' retains the confirmed source across reopen', async t => {
    const f = setup(t);
    const first = await f.say(original, 'a');
    assert.equal(first.extractedCount, 1);
    const ids = f.active();
    assert.match(await f.ask(query), expected);
    const second = await f.say(withdrawn, 'b');
    assert.ok(second.episodicId);
    f.reopen();
    const actual = await f.ask(query);
    assert.match(actual, expected);
    assert.doesNotMatch(actual, rejected);
    assert.deepEqual(f.active(), ids);
    assert.equal(second.extractedCount, 0);
    assert.deepEqual(extractUserFacts(withdrawn), []);
  });
}

test('direct recall rejects a withdrawn statement, history keeps it and a subsequent real change is accepted', async t => {
  const f = setup(t);
  await f.say('Мой парус — алый.', 'a');
  await f.say('Мой парус теперь белый. Беру слова обратно.', 'b');
  f.reopen();
  const ask = () => f.ask('Какой сейчас мой парус?');
  const current = await ask();
  assert.match(current, /алый/);
  assert.doesNotMatch(current, /белый/);
  assert.match(await f.ask('Найди в переписке сообщения про парус.'), /белый.*Беру слова обратно/);
  await f.say('Мой парус теперь синий.', 'c');
  const later = await ask();
  assert.match(later, /синий/);
  assert.doesNotMatch(later, /алый|белый/);
});

test('mention, question, initial retraction and normal replacement are not a trailing withdrawal', () => {
  for (const text of [
    'Я живу в Пскове. Беру слова обратно?', 'Я живу в Пскове. Беру вещи обратно.',
    'Я живу в Пскове. Фраза «Беру слова обратно» звучит странно.',
    'Беру слова обратно. Я живу в Пскове.', 'Я живу в Пскове. Не учитывай это расстояние.',
    'Я живу в Пскове. Беру слова обратно. Я живу в Твери.',
    'I live in Redford. Ignore that notice.', 'I take it back. I live in Redford.',
    'Я больше не люблю сельдерей.', 'Я живу в Пскове. Это ошибка в приложении.',
  ]) {
    assert.equal(disownedRevision(text), false);
    assert.ok(extractUserFacts(text).length);
  }
});
