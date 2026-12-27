import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';
import { topicReminderCommand } from '../core/governor/reminder-command.js';

const botId = 'bot_prime';
const trip = 'Напомни, когда снова заговорим о поездке, проверить паспорт.';
const repeat = 'Когда снова заговорим о поездке, напомни проверить паспорт.';
const rome = 'When we discuss Rome, remind me to book flights.';
const listRu = 'Какие есть у меня активные напоминания?';
const listEn = 'What are my active reminders?';

async function setup(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-reminder-command-'));
  const calls = [];
  const runtime = await createProactiveBotsRuntime({}, { dataDir }, {
    env: {}, dbPath: ':memory:', forensicJsonlPath: null,
    fetchImpl: async () => { throw new Error('offline'); },
    workerInvoker: async request => {
      calls.push(request);
      return { summary: 'Ordinary reply.', bodyMarkdown: 'Ordinary reply.', tokensIn: 123, tokensOut: 4 };
    },
  });
  t.after(async () => { await runtime.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const metering = ['reserveSpend', 'settleSpend', 'recordSpend'].map(method => t.mock.method(runtime.cashGuard, method));
  const ask = async (promptOverride, extra = {}) => {
    const response = await runtime.http.handleBots(new Request('https://dots.invalid/api/proactive-bots/bots', {
      method: 'POST', body: JSON.stringify({ action: 'trigger', botId, promptOverride, ...extra }),
    }));
    assert.equal(response.status, 200);
    return response.json();
  };
  const pending = async () => (await (await runtime.http.handleMemory(
    new Request('https://dots.invalid/?scope=bot_memory&botId=' + botId))).json()).reminders;
  const noSpend = () => {
    assert.equal(calls.length, 0);
    for (const method of metering) assert.equal(method.mock.callCount(), 0);
  };
  return { runtime, ask, pending, calls, noSpend };
}

function local(turn, expected = 'completed') {
  assert.equal(turn.run.status, expected);
  assert.equal(turn.run.triggerKind, 'user_chat');
  assert.equal(turn.chatMessage.runId, turn.run.id);
  assert.equal(turn.chatMessage.metadata.route, 'local');
  assert.equal(turn.chatMessage.metadata.localOnly, true);
  assert.equal(turn.delivery, null);
  for (const key of ['totalTokensIn', 'totalTokensOut', 'totalUsd', 'toolCallCount']) assert.equal(turn.run.metrics[key], 0);
  assert.doesNotMatch(JSON.stringify(turn.run), /паспорт|flights/iu);
}

test('standalone RU and EN reminders do not invoke a worker, schedule a job or spend credit', async t => {
  const { runtime, ask, pending, calls, noSpend } = await setup(t);
  const triggers = await runtime.repository.getTriggers(botId);
  const turn = await ask(trip);
  local(turn);
  assert.match(turn.chatMessage.text, /Напомню проверить паспорт.+30 дней/);
  const saved = await pending();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].explicit, true);
  assert.ok(runtime.sqliteStore.findTurn(botId, turn.run.id));
  const duplicate = await ask(repeat);
  local(duplicate);
  assert.match(duplicate.chatMessage.text, /уже есть/);
  assert.deepEqual(await pending(), saved);
  const english = await ask('Remind me to check my visa when we talk about Lyon.');
  local(english);
  assert.match(english.chatMessage.text, /remind you to check your visa.+30 days/);
  assert.equal((await pending()).length, 2);
  assert.deepEqual(await runtime.repository.getTriggers(botId), triggers);
  noSpend();
  assert.equal((await ask('Обсудим поездку?')).chatMessage.text, 'Ordinary reply.\n\nНапоминание: проверить паспорт.');
  assert.equal((await ask('Обсудим поездку?')).chatMessage.text, 'Ordinary reply.');
  assert.equal((await ask('Lyon?')).chatMessage.text, 'Ordinary reply.\n\nReminder: check my visa.');
  assert.equal(calls.length, 3);
  const digest = runtime.sqliteStore.listBotMemoriesRaw(botId, { layer: 'working_core' });
  assert.doesNotMatch(JSON.stringify(digest), /паспорт|visa/iu);
  assert.deepEqual(await pending(), []);
});

test('concurrent equivalent requests share an active cue and a new request can re-arm it', async t => {
  const { ask, pending, noSpend } = await setup(t);
  const turns = await Promise.all([ask(trip), ask(repeat)]);
  for (const turn of turns) local(turn);
  assert.equal(turns.filter(t => t.chatMessage.text.includes('Напомню проверить паспорт')).length, 1);
  assert.equal(turns.filter(t => t.chatMessage.text.includes('уже есть')).length, 1);
  assert.equal((await pending()).length, 1);
  local(await ask('Отмени напоминание о поездке.'));
  assert.deepEqual(await pending(), []);
  local(await ask(trip));
  assert.equal((await pending()).length, 1);
  noSpend();
});

test('a short RU or EN list request reads only active topic reminders, with no spend, writes or delivery', async t => {
  const { runtime, ask, pending, noSpend } = await setup(t);
  local(await ask(trip));
  local(await ask(rome));
  const bot = await runtime.repository.getBot(botId);
  await runtime.memoryIngestor.ingestTurn({ bot, source: 'user_chat', trustedUserText: true,
    runId: 'earlier', userText: 'I need to return the ladder.' });
  const before = await pending();
  assert.equal(before.length, 3);
  const episodes = runtime.sqliteStore.listBotMemoriesRaw(botId);
  const snapshot = runtime.sqliteStore.listArmedProspectiveTriggers({ botId });
  for (const prompt of [listRu, 'Какие у меня есть активные напоминания?', 'Покажи мои напоминания по теме.',
    listEn, 'Do I have any pending reminders?', 'List my topic reminders.']) {
    const turn = await ask(prompt);
    local(turn);
    const text = turn.chatMessage.text;
    assert.match(text, /напоминания по теме|topic reminders/iu);
    assert.match(text, /проверить паспорт/u);
    assert.match(text, /book flights/u);
    assert.match(text, /(?:Из беседы|Inferred).*return the ladder/u);
    assert.match(text, /календар|calendar/iu);
    assert.doesNotMatch(text, /edge_|ctx_|bot_prime|earlier|prospective/iu);
    assert.equal(runtime.sqliteStore.findTurn(botId, turn.run.id), null);
    assert.equal(runtime.sqliteStore.isHistorySuppressed(botId, turn.run.id), false);
  }
  assert.deepEqual(runtime.sqliteStore.listArmedProspectiveTriggers({ botId }), snapshot);
  assert.deepEqual(await pending(), before);
  assert.deepEqual(runtime.sqliteStore.listBotMemoriesRaw(botId), episodes);
  noSpend();
});

test('a fired or cancelled reminder stays absent, even on a list request after discussing the topic', async t => {
  const { ask, calls, pending } = await setup(t);
  local(await ask(trip));
  local(await ask(rome));
  local(await ask('Cancel the Rome reminder.'));
  assert.match((await ask('Обсудим поездку?')).chatMessage.text, /Напоминание: проверить паспорт/);
  assert.deepEqual(await pending(), []);
  for (const prompt of [listRu, listEn]) {
    const turn = await ask(prompt);
    local(turn);
    assert.match(turn.chatMessage.text, /нет активных напоминаний по теме|no active topic reminders/iu);
    assert.match(turn.chatMessage.text, /расписани|schedule/iu);
    assert.doesNotMatch(turn.chatMessage.text, /паспорт|Rome|flights/iu);
  }
  assert.equal(calls.length, 1);
});

test('read-only memory access is enough for the local list, current ACL and storage errors cannot appear as an empty list', async t => {
  const { runtime, ask, pending, noSpend } = await setup(t);
  const bot = await runtime.repository.getBot(botId);
  local(await ask(trip));
  const scope = memoryScope => runtime.repository.saveBot({ ...bot, memoryScope: { ...bot.memoryScope, ...memoryScope } });
  await scope({ lifeGraphWritePolicy: 'disabled' });
  const read = await ask(listRu);
  local(read);
  assert.match(read.chatMessage.text, /проверить паспорт/);
  for (const guard of [{ allowedCompartments: ['PUBLIC'] }, { lifeGraphReadSlices: [] }]) {
    await scope(guard);
    const denied = await runtime.botRunner.executeTick({
      bot, promptOverride: listRu, triggerKind: 'user_chat', trustedUserText: true, directUserRequest: true,
    });
    assert.equal(denied.error, 'memory_unavailable');
    assert.doesNotMatch(denied.chatMessage.text, /паспорт|нет активных|запись/iu);
  }
  await runtime.repository.saveBot(bot);
  const fail = t.mock.method(runtime.sqliteStore, 'listArmedProspectiveTriggers', () => { throw Error('unavailable'); });
  const failed = await ask(listEn);
  local(failed, 'failed');
  assert.doesNotMatch(failed.chatMessage.text, /паспорт|no active|change/iu);
  fail.mock.restore();
  assert.equal((await pending()).length, 1);
  noSpend();
});

test('the list command does not intercept requests for time, other services, history, filters, mixed tasks or quotes', () => {
  for (const prompt of ['Какие у меня напоминания на завтра?', 'Какие у меня напоминания в календаре?',
    'Покажи напоминания и поставь будильник', 'Покажи мои напоминания о поездке.', 'Сколько сейчас времени?',
    'What are my reminders for next week?', 'Show me my reminders in Telegram.', 'Search our chat history. ' + listEn,
    'List my topic reminders and email Alice.', 'Show me reminders about Rome.', '«' + listRu + '»', 'Translate: ' + listEn,
    listRu + ' Найди в интернете варианты.', listEn + '\nOnly JSON.']) {
    assert.equal(topicReminderCommand(prompt), null, prompt);
  }
});

test('the list reflects cancellation and changed access while the local run is being saved', async t => {
  const { runtime, ask, pending, noSpend } = await setup(t);
  const bot = await runtime.repository.getBot(botId);
  local(await ask(trip));
  const [item] = await pending();
  const save = runtime.repository.saveRun.bind(runtime.repository);
  const beforeReply = update => t.mock.method(runtime.repository, 'saveRun', async run => {
    const saved = await save(run);
    if (run.summary === 'Local memory request') await update();
    return saved;
  });
  const cancel = beforeReply(() => runtime.sqliteStore.updateProspectiveTriggerStatus(item.id, 'cancelled'));
  const empty = await ask(listRu);
  local(empty);
  assert.match(empty.chatMessage.text, /нет активных напоминаний/);
  assert.doesNotMatch(empty.chatMessage.text, /паспорт/);
  cancel.mock.restore();
  local(await ask(rome));
  beforeReply(() => runtime.repository.saveBot({ ...bot, memoryScope: { ...bot.memoryScope, lifeGraphReadSlices: [] } }));
  const denied = await ask(listEn);
  local(denied, 'failed');
  assert.doesNotMatch(denied.chatMessage.text, /Rome|flights|no active/iu);
  assert.equal((await runtime.repository.getRun(denied.run.id)).status, 'failed');
  noSpend();
});

test('the local list stays within the owner bot, hides expired items without retiring them, and keeps content inert', async t => {
  const { runtime, ask, noSpend } = await setup(t);
  const bot = await runtime.repository.getBot(botId);
  local(await ask(trip));
  const [expired] = runtime.sqliteStore.listArmedProspectiveTriggers({ botId });
  for (const [id, text] of [[botId, 'When we discuss Rome, remind me to check ![pic](https://example.invalid/x).'],
    ['bot_other', 'When we discuss travel, remind me to pack a compass.']]) {
    await runtime.memoryIngestor.ingestTurn({ bot: { ...bot, id }, source: 'user_chat', trustedUserText: true,
      runId: 'earlier_' + id, userText: text });
  }
  assert.equal(runtime.sqliteStore.listArmedProspectiveTriggers({ botId: 'bot_other' }).length, 1);
  runtime.sqliteStore.upsertProspectiveTrigger({ ...expired, expiresAt: '2020-01-01T00:00:00.000Z' });
  const read = await ask(listEn);
  local(read);
  assert.match(read.chatMessage.text, /check !\\\[pic\\\]/u);
  assert.doesNotMatch(read.chatMessage.text, /паспорт|compass|!\[pic\]/iu);
  assert.equal(runtime.sqliteStore.getProspectiveTrigger(expired.id).status, 'armed');
  noSpend();
});

test('a long list names the owner panel for the remaining items and leaves all reminders active', async t => {
  const { ask, noSpend, pending } = await setup(t);
  for (const city of ['Rome', 'Berlin', 'Tokyo', 'Paris', 'Madrid', 'Beijing', 'Brussels', 'Denver', 'Oslo']) {
    local(await ask('When we discuss ' + city + ', remind me to check the forecast.'));
  }
  const read = await ask('What reminders do I have?');
  local(read);
  assert.equal(read.chatMessage.text.match(/check the forecast/gu)?.length, 8);
  assert.match(read.chatMessage.text, /Memory → Topic reminders/u);
  assert.equal((await pending()).length, 9);
  noSpend();
});

test('only an unambiguous active reminder can be cancelled, and cancellation is checked', async t => {
  const { runtime, ask, pending, noSpend } = await setup(t);
  local(await ask(rome));
  local(await ask('Next time we talk about Rome, remind me to call Alice.'));
  assert.match((await ask('Cancel the Rome reminder.')).chatMessage.text, /could not identify/);
  assert.equal((await pending()).length, 2);
  const fail = t.mock.method(runtime.sqliteStore, 'updateProspectiveTriggerStatus', () => {});
  local(await ask('Cancel the reminder to book flights.'), 'failed');
  assert.equal((await pending()).length, 2);
  fail.mock.restore();
  const cancelled = await ask('Cancel the reminder to book flights.');
  local(cancelled);
  assert.match(cancelled.chatMessage.text, /cancelled/);
  assert.match((await pending())[0].text, /call Alice/);
  local(await ask('Cancel the Rome reminder.'));
  assert.deepEqual(await pending(), []);
  assert.doesNotMatch((await ask('Cancel the Rome reminder.')).chatMessage.text, /cancelled/);
  local(await ask(trip));
  local(await ask('Больше не напоминай про паспорт.'));
  assert.deepEqual(await pending(), []);
  noSpend();
});

test('opt-outs, disabled writes, missing access and failed storage never get a success receipt', async t => {
  const { runtime, ask, pending, noSpend } = await setup(t);
  const bot = await runtime.repository.getBot(botId);
  for (const text of ['Без памяти. ' + trip, trip + ' Не сохраняй.', 'Without memory. ' + rome]) {
    local(await ask(text), 'failed');
  }
  for (const scope of [{ lifeGraphWritePolicy: 'disabled' }, { allowedCompartments: ['PUBLIC'] }, { lifeGraphReadSlices: [] }]) {
    await runtime.repository.saveBot({ ...bot, memoryScope: { ...bot.memoryScope, ...scope } });
    local(await ask(trip), 'failed');
  }
  await runtime.repository.saveBot(bot);
  const append = runtime.repository.appendChatMessage.bind(runtime.repository);
  const noUser = t.mock.method(runtime.repository, 'appendChatMessage', message =>
    message.role === 'user' ? Promise.resolve(null) : append(message));
  local(await ask(trip), 'failed');
  noUser.mock.restore();
  const fail = t.mock.method(runtime.sqliteStore, 'upsertProspectiveTrigger', () => {});
  const failed = await ask(trip);
  local(failed, 'failed');
  assert.equal(failed.error, 'memory_write_failed');
  assert.doesNotMatch(failed.chatMessage.text, /Напомню|паспорт/);
  assert.equal(runtime.sqliteStore.findTurn(botId, failed.run.id), null);
  assert.deepEqual(runtime.sqliteStore.listEdgesRaw(), []);
  assert.deepEqual(await pending(), []);
  fail.mock.restore();
  local(await ask(trip));
  assert.equal((await pending()).length, 1);
  noSpend();
});

test('a chat write failure cannot create a success receipt, retry finds the existing reminder', async t => {
  const { runtime, ask, pending, noSpend } = await setup(t);
  const append = runtime.repository.appendChatMessage.bind(runtime.repository);
  const fail = t.mock.method(runtime.repository, 'appendChatMessage', message =>
    message.metadata?.route === 'local' ? Promise.reject(new Error('offline')) : append(message));
  const blocked = await ask(trip);
  assert.equal(blocked.run.status, 'failed');
  assert.equal(blocked.run.metrics.totalUsd, 0);
  assert.doesNotMatch(blocked.chatMessage.text, /Напомню|паспорт/);
  fail.mock.restore();
  assert.match((await ask(trip)).chatMessage.text, /уже есть/);
  assert.equal((await pending()).length, 1);
  noSpend();
});

test('ordinary chat keeps handling quotes, time reminders, third parties, mixed requests and unrelated inputs', async t => {
  const { ask, calls, pending } = await setup(t);
  for (const prompt of [
    'Напомни завтра в девять проверить паспорт.', 'Напомни мне проверить паспорт.', 'Я обещаю проверить паспорт.',
    'Напомни, что мы обсуждали о поездке?', 'Remind me to book my flights tomorrow.', 'Remind Alice to book flights when we discuss Rome.',
    'Когда снова заговорим о поездке, напомни Маше проверить паспорт.', 'Если обсудим отпуск, напомни ему проверить паспорт.',
    'Когда обсудим поездку, напомни мне про паспорт.', '«' + trip + '»', 'Она сказала: ' + trip, 'Переведи: ' + rome,
    'Когда обсудим поездку, напомни проверить паспорт и напиши маршрут.', trip + ' А сейчас составь план.',
    'When we discuss Rome, remind me to book flights and tell me where to stay.', 'Cancel the flight to Rome.',
    'When we discuss Rome tomorrow, remind me to buy tickets.', 'Cancel the Rome reminder and book flights.',
    'Remind me to check when we discuss Lyon.', 'When we discuss my trip, remind me to book flights in two days.',
    'Поездка. Не напоминай про паспорт.', 'Do not remind me to book flights, but check prices.',
  ]) assert.equal(topicReminderCommand(prompt), null, prompt);
  for (const prompt of ['Напомни завтра в девять проверить паспорт.', '«' + trip + '»',
    'Когда снова заговорим о поездке, напомни Маше проверить паспорт.', 'Напомни Пете, когда заговорим о поездке, взять паспорт.',
    'Когда обсудим отпуск, напомни маме о паспорте.', 'Remind Alice to book flights when we discuss Rome.']) {
    const before = calls.length;
    await ask(prompt);
    assert.equal(calls.length, before + 1);
    assert.deepEqual(await pending(), []);
  }
});

test('only a new owner chat can take the shortcut, and current access is checked again', async t => {
  const { runtime, pending } = await setup(t);
  const bot = await runtime.repository.getBot(botId);
  const tick = options => runtime.botRunner.executeTick({
    bot, promptOverride: trip, triggerKind: 'user_chat', trustedUserText: true, directUserRequest: true, ...options,
  });
  for (const change of [{ trustedUserText: false }, { tainted: true }, { dryRun: true },
    { source: 'telegram', channelId: 'fixture', trustedUserText: false, noTools: true, readOnly: true, tainted: true }]) {
    for (const promptOverride of [trip, listRu]) {
      const turn = await tick({ ...change, promptOverride });
      assert.notEqual(turn.chatMessage?.metadata?.route, 'local');
    }
    assert.deepEqual(await pending(), []);
  }
  for (const next of [
    { ...bot, memoryScope: { ...bot.memoryScope, lifeGraphWritePolicy: 'disabled' } },
    { ...bot, governance: { ...bot.governance, riskOverrides: { ...bot.governance.riskOverrides, L1: 'ask_first' } } },
  ]) {
    await runtime.repository.saveBot(next);
    const refused = await tick({});
    assert.equal(refused.error, 'memory_unavailable');
    assert.deepEqual(await pending(), []);
  }
});
