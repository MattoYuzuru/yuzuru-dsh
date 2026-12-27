import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { estimateTokens } from '../core/shared/hash.js';

const local = { provider: 'local', model: 'offline' };
const remote = { provider: 'external' };
const bot = { id: 'dot', memoryScope: {
  allowedCompartments: ['PERSONAL_PRIVATE', 'INTERNAL'], lifeGraphWritePolicy: 'disabled',
} };
const search = 'Search our chat history. ';
const prefix = 'Поищи в нашей переписке. ';

function setup(t) {
  let ms = Date.parse('2026-03-05T07:35:00Z');
  const clock = () => new Date(ms);
  const db = new SqliteDendremStore({ dbPath: ':memory:', clock });
  t.after(() => db.close());
  const memory = new AutoMemoryIngestor({ clock, sqliteStore: db, botMemory: new BotMemoryService(db, { clock }) });
  let n = 0;
  const say = async (userText, assistantText = 'Записано.', options) => {
    const { episodicId } = await memory.ingestTurn({ bot, source: 'user_chat', trustedUserText: true,
      runId: 'message' + ++n, userText, assistantText, route: local, ...options });
    ms += 60_000;
    return db.getBotMemoryRaw(episodicId, { botId: bot.id });
  };
  const ask = async (queryText, options) => {
    const input = { bot, route: local, queryText, historyOnly: true, maxTokens: 1400, ...options };
    const block = await memory.buildPromptMemoryBlock(input);
    assert.ok(!block.stats.memoryUnavailable);
    assert.ok(block.stats.tokenEstimate <= input.maxTokens);
    assert.equal(block.stats.tokenEstimate, estimateTokens(block.markdown));
    assert.equal(new Set(block.evidenceIds).size, block.evidenceIds.length);
    return block;
  };
  return { say, ask, memory, db, advance(days) { ms += days * 86_400_000; } };
}

test('direct archive reads can fill a missing operand after ranking, without changing the existing excerpts', async t => {
  const { say, ask } = setup(t);
  const start = await say('I counted 42 postcards on the table.');
  const used = await say('Of the postcards I gave 4 to my neighbors.');
  const lost = await say('I found five damaged postcards and tossed them.');
  const query = search + 'How many postcards remain after the neighbors and damaged ones?';
  const base = await ask(query, { historyOnly: false });
  assert.deepEqual(new Set(base.evidenceIds), new Set([used.id, lost.id]));
  const extended = await ask(query);
  assert.deepEqual(extended.evidenceIds, [...base.evidenceIds, start.id]);
  assert.match(extended.markdown, /42 postcards/);
  assert.equal(extended.historySlices.at(-1).runId, start.sourceRunId);
  assert.ok(extended.markdown.includes(extended.historySlices.at(-1).user));
  for (const line of base.markdown.split('\n').filter(l => l.startsWith('- '))) assert.ok(extended.markdown.includes(line));
  for (const maxTokens of [80, 175, 250, 300]) {
    const basic = await ask(query, { maxTokens, historyOnly: false });
    assert.equal((await ask(query, { maxTokens })).markdown, basic.markdown);
  }
  assert.equal((await ask('Без памяти. ' + query)).markdown, '');
});

test('one lookup finds an inflected plural and a two-word link in a statement, never a second hop', async t => {
  const { say, ask, db } = setup(t);
  await say('Зелёные коробки я заказала в количестве 25 штук.');
  await say('Встречаемся у розового фонтана. Кодовое слово — осенний экипаж.');
  await say('Осенний экипаж приезжает с северного вокзала.');
  await say('Наш маршрут «Сокровище» начинается у розового фонтана.');
  const raw = db.listBotMemoriesRaw.bind(db);
  const support = [];
  db.listBotMemoriesRaw = (id, opts) => {
    if (opts.layer === 'episodic_run' && opts.limit === 32) support.push(opts);
    return raw(id, opts);
  };
  const q = prefix + 'Где начинается маршрут «Сокровище»?';
  assert.doesNotMatch((await ask(q, { historyOnly: false })).markdown, /экипаж/);
  const linked = await ask(q);
  assert.match(linked.markdown, /осенний экипаж/);
  assert.doesNotMatch(linked.markdown, /вокзала/);
  assert.equal(support.length, 1);
  assert.ok(support[0].recallTerms.length <= 12);
  assert.equal((await ask(prefix + 'Сколько коробок я заказала?')).historySlices.length, 1);
  assert.match((await ask(prefix + 'Сколько коробок было?')).markdown, /25 штук/);
  assert.equal(support.length, 3);
});

test('a reply, unverified words or one repeated bridge word cannot supply the link', async t => {
  const { say, ask } = setup(t);
  await say('Северный бульвар приведёт к музею. Пароль прогулки — белая чайка.');
  await say('В саду «Луна» цветут пионы.', 'А я предлагаю северный бульвар!');
  await say('В саду «Восход» есть северный бульвар.', 'Да.', { trustedUserText: false });
  await say('В саду «Комета» мы скроем северный фасад.');
  for (const name of ['Луна', 'Восход', 'Комета']) {
    const q = prefix + 'Где находится «' + name + '»?';
    const result = await ask(q);
    assert.match(result.markdown, new RegExp(name, 'u'));
    assert.doesNotMatch(result.markdown, /чайка/);
  }
});

test('the supporting row must share the source scope, route, time, trust and suppression rights', async t => {
  const { say, ask, db, advance } = setup(t);
  const detail = await say('A silver lantern was left at platform number 16.');
  advance(1);
  const anchor = await say('The Horizon tour begins by the silver lantern.');
  const q = search + 'Where does the Horizon tour begin?';
  const yes = async () => assert.match((await ask(q)).markdown, /platform/);
  await yes();
  assert.doesNotMatch((await ask(q + ' Check today.')).markdown, /platform/);
  for (const diff of [{ compartment: 'INTERNAL' }, { syncPolicy: 'mac_only' }, { trustTier: 'T2_PROPOSED' },
    { expiresAt: '2026-03-05T13:00:00Z' }, { tainted: true }]) {
    db.upsertBotMemory({ ...detail, ...diff });
    for (const route of [local, remote]) {
      assert.doesNotMatch((await ask(q, { route })).markdown, /platform/, JSON.stringify(diff));
    }
    db.upsertBotMemory(detail);
    await yes();
  }
  advance(6);
  await say('The silver lantern will be on the new platform number 55.');
  advance(-6);
  assert.doesNotMatch((await ask(q)).markdown, /new platform/);
  db.suppressHistory(bot.id, detail.sourceRunId);
  assert.doesNotMatch((await ask(q)).markdown, /platform/);
  db.suppressHistory(bot.id, anchor.sourceRunId);
  assert.equal((await ask(q)).markdown, '');
});

test('reference day and archive day are distinct, including the day before yesterday', async t => {
  const { say, ask, advance } = setup(t);
  await say('Курс плетения будет в среду. My weaving lesson is on Wednesday.');
  advance(2);
  await say('Курс плетения будет ещё и в четверг. Weaving also meets on Thursday.');
  const en = search + 'When is weaving after today?';
  assert.match((await ask(en)).markdown, /Wednesday/);
  const ru = prefix + 'Когда после сегодняшнего дня курс плетения?';
  assert.match((await ask(ru)).markdown, /среду/);
  const old = await ask(search + 'What about weaving the day before yesterday?');
  assert.match(old.markdown, /Wednesday/);
  assert.doesNotMatch(old.markdown, /Thursday/);
  assert.doesNotMatch((await ask(prefix + 'Что про курс плетения сегодня?')).markdown, /среду/);
});
