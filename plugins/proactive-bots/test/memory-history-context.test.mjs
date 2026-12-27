import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { retireMemory } from '../core/memory/memory-lineage.js';
import { estimateTokens } from '../core/shared/hash.js';

const bot = { id: 'dot', memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'], lifeGraphWritePolicy: 'disabled' },
  initiative: { quietHours: { timezone: 'Asia/Kathmandu' } } };
const local = { provider: 'local', model: 'offline' };

function setup(t) {
  let ms = Date.parse('2026-09-10T18:10:00Z');
  const clock = () => new Date(ms);
  const sqliteStore = new SqliteDendremStore({ dbPath: ':memory:', clock });
  t.after(() => sqliteStore.close());
  const memory = new AutoMemoryIngestor({ clock, sqliteStore, botMemory: new BotMemoryService(sqliteStore, { clock }) });
  let n = 0;
  const say = async (userText, assistantText, options) => {
    const result = await memory.ingestTurn({ bot, source: 'user_chat', trustedUserText: true,
      runId: 'message' + ++n, userText, assistantText, route: local, ...options });
    ms += 900_000;
    return result;
  };
  const ask = async (queryText, maxTokens = 1400, route = local) => {
    const block = await memory.buildPromptMemoryBlock({ bot, queryText, maxTokens, route });
    assert.ok(!block.stats.memoryUnavailable);
    assert.ok(block.stats.tokenEstimate <= maxTokens);
    assert.equal(block.stats.tokenEstimate, estimateTokens(block.markdown));
    assert.equal(block.markdown.split('\n').filter(line => line.startsWith('- ')).length, block.evidenceIds.length);
    assert.equal(block.evidenceIds.length, new Set(block.evidenceIds).size);
    return block;
  };
  return { say, ask, memory, sqliteStore };
}

const extra = 'Вариант для общего обсуждения. '.repeat(39);
const prices = [1167, 2034, 3381, 4792, 5516, 6074, 7501, 8893];

test('the eight separate invoices stay attached to their own speakers and dates despite verbose replies', async t => {
  const { say, ask } = setup(t);
  const ids = [];
  for (const [i, price] of prices.entries()) {
    const entry = await say('Тираж для выставки. Заказ номер ' + (i + 1) + '. ' +
      'Печатали по общему шаблону и без дополнительных правок. ' +
      'Курьер приехал на следующий день, поэтому внесли в ведомость отдельной строкой. ' +
      'Заплатили ' + price + ' руб.', 'Для сравнения можно заложить 9800 руб. ' + extra);
    ids.push(entry.episodicId);
  }
  const query = 'Поищи в нашей переписке. Сколько мы заплатили за каждый тираж для выставки?';
  const full = await ask(query);
  const lines = full.markdown.split('\n').filter(line => line.startsWith('- '));
  assert.deepEqual(full.evidenceIds, ids.slice().reverse());
  for (const [index, id] of full.evidenceIds.entries()) {
    const line = lines[index];
    const author = line.split(' Dot: ')[0];
    assert.match(author, /User: /);
    assert.ok(author.includes('Заплатили ' + prices[ids.indexOf(id)] + ' руб.'), 'source ' + index);
    assert.doesNotMatch(author, /9800/);
    assert.match(line, /Dot: Для сравнения/);
  }
  for (const cap of [0, 120, 239, 300, 410, 512, 820, 1024, 1400, 3000]) {
    const result = await ask(query, cap);
    assert.deepEqual(result.evidenceIds, full.evidenceIds.slice(0, result.evidenceIds.length));
  }
});

test('the reference clock is distinct from the UTC timestamp of the earlier message across local midnight', async t => {
  const { say, ask } = setup(t);
  await say('I submitted the Meridian proposal just now.', 'Recorded.');
  const question = 'How many minutes have passed since I submitted the Meridian proposal?';
  const result = await ask('Search our chat history. ' + question);
  assert.match(result.markdown, /2026-09-10T18:10:00/);
  assert.match(result.markdown, /2026-09-11 00:10 Asia\/Kathmandu/);
  assert.doesNotMatch((await ask(question)).markdown, /Asia\/Kathmandu/);
  assert.doesNotMatch((await ask('Search our chat history. Meridian')).markdown, /Asia\/Kathmandu/);
});

test('explicit advice can fill the cut sentence in more than one reply without switching speakers', async t => {
  const { say, ask } = setup(t);
  const codes = ['U18', 'D13', 'W70', 'H22'];
  for (const [i, code] of codes.entries()) {
    await say('I need the depot for consignment ' + i + '.',
      'For this depot I previously suggested using the first available gate. ' +
      'The short stop for staff change is usually over by the end of the morning. ' +
      'After checking the route around the second warehouse, the driver has confirmed that the heavy vehicles can use the side road, so the terminal to use for this particular consignment is ' + code + '. ' +
      'Then carry the signed receipt. '.repeat(40));
  }
  const { markdown } = await ask('Search our chat history. What did you suggest for each depot?', 590);
  for (const code of codes) assert.ok(markdown.includes('is ' + code + '.'), code);
  assert.equal((markdown.match(/Dot: /gu) ?? []).length, 4);
});

test('enrichment cannot restore filtered speech, private routes, bypassed turns or a removed record', async t => {
  const { say, ask, memory, sqliteStore } = setup(t);
  const input = 'I submitted Meridian in September. Did it cost 999?';
  const { episodicId } = await say(input, 'I would guess 777. ' + extra);
  const direct = 'Search our chat history. What did I tell you about Meridian?';
  const raw = await ask(direct);
  assert.match(raw.markdown, /User: I submitted Meridian in September\./);
  assert.doesNotMatch(raw.markdown, /999|777|Dot:/);
  assert.equal((await ask(direct + ' Do not search our chat history.')).markdown, '');
  const remote = { provider: 'external' };
  const timeQuestion = 'Search our chat history. When did I submit Meridian?';
  const external = await ask(timeQuestion, 1400, remote);
  assert.match(external.markdown, /Question time: 2026-09-10T18:25Z/);
  assert.doesNotMatch(external.markdown, /Kathmandu/);
  const record = sqliteStore.getBotMemoryRaw(episodicId, { botId: bot.id });
  sqliteStore.upsertBotMemory({ ...record, syncPolicy: 'mac_only' });
  assert.equal((await ask(timeQuestion, 3000, remote)).markdown, '');
  assert.match((await ask(timeQuestion)).markdown, /Meridian/);
  memory._scrub = text => text.replaceAll('777', '[removed]');
  assert.doesNotMatch((await ask(timeQuestion)).markdown, /777/);
  retireMemory(sqliteStore, { memories: [record] });
  assert.ok(sqliteStore.getBotMemoryRaw(episodicId, { botId: bot.id }));
  assert.equal((await ask(timeQuestion, 3000)).markdown, '');
  retireMemory(sqliteStore, { memories: [record], forget: true });
  assert.ok(!sqliteStore.getBotMemoryRaw(episodicId, { botId: bot.id }));
  assert.equal((await ask(timeQuestion, 3000)).markdown, '');
});

test('unverified sources keep their speaker labels and do not receive contextual expansion', async t => {
  const { say, ask } = setup(t);
  await say('Orchard parcel. ' + 'Spare packaging. '.repeat(24) + 'End of receipt.',
    'Unreviewed answer.', { tainted: true });
  const result = await ask('Search our chat history. When did the Orchard parcel arrive?', 3000);
  assert.ok(result.tainted);
  assert.match(result.markdown, /Unverified speaker: Orchard parcel/);
  assert.doesNotMatch(result.markdown, /Question time:|End of receipt|User: /);
});
