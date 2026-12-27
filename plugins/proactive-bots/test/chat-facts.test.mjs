import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/history-host.mjs';
import { conversationFact, previousFactQuestion } from '../core/execution/chat-facts.js';

test('short typed observations are distinct from current tasks, live data and instructions', () => {
  for (const text of ['Мой значок на карте — бантик.', 'Моя метка — лютик.', 'My Birch pass is Amber.']) {
    assert.equal(conversationFact(text), 'statement', text);
  }
  for (const text of ['Какой сейчас мой абонемент Лира?', 'Какой мой знак на плане?', 'What is my current Birch pass?']) {
    assert.equal(conversationFact(text), 'question', text);
  }
  for (const text of ['Какой мой баланс?', 'Какая моя следующая встреча?', 'Какой сейчас мой активный тариф?',
    'What is my next payment?', 'What is my calendar for today?', 'Какой мой статус в Telegram?',
    'Какой мой абонемент Лира? Сравни условия.', 'My next meeting is at 6.', 'Без памяти. Какая моя метка?',
    'Мой значок — бантик. Поменяй его.', '«Моя метка — лютик»', 'Если мой значок — бантик, что тогда?',
    'My pass is Jade and send that to Alex', 'Мой пропуск Лира больше не действует.',
    'Запомни: моя метка — лютик.', 'Поправка: моя метка — лютик.']) {
    assert.equal(conversationFact(text), null, text);
  }
});

test('one-turn escalation can use verified chat evidence but cannot call a worker to look for missing personal data', async t => {
  const { runtime, botId, ask, calls, time } = await fixture(t);
  let external = 0;
  runtime.botRunner.workerInvoker = async () => { external++; throw new Error('tools not needed'); };
  const prompts = ['Мой значок на карте — бантик.', 'Какой сейчас мой значок на карте?',
    'Какой сейчас мой абонемент Нора?', 'What is my current Birch pass?'];
  for (const [i, prompt] of prompts.entries()) {
    time.value = new Date(Date.parse(time.value) + 60_000).toISOString();
    const turn = await ask(prompt);
    assert.equal(turn.run.status, 'completed', prompt);
    assert.equal(turn.run.metrics.toolCallCount, 0);
    assert.equal(external, 0);
    assert.equal(calls.length, 1);
    const call = calls.shift();
    assert.equal(call.tools, undefined);
    assert.equal(call.cwd, undefined);
    assert.equal(call.messages.length, 1);
    assert.ok(call.messages[0].content[0].text.endsWith(prompt));
    if (i > 0) assert.match(call.system, /Do not offer to look it up, request account numbers, credentials/);
    if (i === 0) {
      assert.ok(runtime.sqliteStore.findTurn(botId, turn.run.id));
      assert.deepEqual(runtime.sqliteStore.listEdgesRaw(), []);
    }
    if (i === 1) assert.match(call.messages[0].content[0].text, /бантик/u);
  }
});

test('short follow-ups use a preceding local memory command only while it remains eligible', async t => {
  const { runtime, ask, botId, calls, time } = await fixture(t);
  const check = (text='А что у меня сейчас?') => previousFactQuestion(
    text, runtime.repository, runtime.memoryIngestor, botId, 'upcoming');
  assert.equal(await check(), null);
  const send = prompt => {
    time.value = new Date(Date.parse(time.value) + 60_000).toISOString();
    return ask(prompt);
  };
  await send('Запомни: мой абонемент Лира — серебряный.');
  assert.equal(await check('Что у меня сейчас в календаре?'), null);
  assert.equal(await check('А что сейчас?'), 'question');
  await send('Поправка: мой абонемент Лира — золотой.');
  const withdrawn = await send('Мой абонемент Лира больше не действует.');
  assert.equal(await check(), 'question');
  assert.equal(await check('What do I have now?'), 'question');
  assert.equal(await check('Without memory. What do I have now?'), null);
  assert.equal(calls.length, 0);
  runtime.botRunner.workerInvoker = async () => { throw new Error('tools not needed'); };
  const answered = await send('А что у меня сейчас?');
  assert.equal(answered.run.status, 'completed');
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls[0]), /серебряный|золотой/iu);
  assert.match(JSON.stringify(calls[0]), /больше не действует/iu);
  assert.equal(await check(), null);
  assert.equal(await previousFactQuestion('А что у меня сейчас?', runtime.repository,
    runtime.memoryIngestor, botId, answered.run.id), 'question');
  runtime.sqliteStore.suppressHistory(botId, withdrawn.run.id);
  assert.equal(await previousFactQuestion('А что у меня сейчас?', runtime.repository,
    runtime.memoryIngestor, botId, answered.run.id), null);
});

test('a follow-up to a local reminder keeps the normal answer but cannot reopen chat tools after the cue fired', async t => {
  const { runtime, ask, botId, calls, time } = await fixture(t);
  const workers = [];
  runtime.botRunner.workerInvoker = async request => {
    workers.push(request.prompt);
    // Simulate an escalation re-reading a prior command from the owner chat.
    const history = await runtime.repository.listChatMessages(botId);
    const text = history.some(row => row.text.includes('passport')) ? 'Check your passport.' : 'No match.';
    return { summary: text, bodyMarkdown: text, tokensIn: 100, tokensOut: 4, toolCallCount: 2 };
  };
  const turns = [];
  for (const prompt of [
    'Remember that my gym membership is Silver.', 'Correction: my gym membership is Gold.',
    'What is my current gym membership?', 'When we discuss the trip, remind me to check my passport.',
    'Can we discuss the trip?', 'What about the trip?',
  ]) {
    time.value = new Date(Date.parse(time.value) + 60_000).toISOString();
    const { run, chatMessage } = await ask(prompt);
    assert.equal(run.status, 'completed', prompt);
    turns.push({ text: chatMessage.text, armed: runtime.sqliteStore.listArmedProspectiveTriggers({ botId }).length });
  }
  assert.deepEqual(turns.map(turn => turn.armed), [0, 0, 0, 1, 0, 0]);
  assert.deepEqual(workers, []);
  assert.equal(turns[4].text, 'Тестовый ответ.\n\nReminder: check my passport.');
  assert.equal(turns[5].text, 'Тестовый ответ.');
  assert.equal(calls.length, 3);
  for (const call of calls.slice(-2)) {
    assert.equal(call.tools, undefined);
    assert.equal(call.cwd, undefined);
    assert.doesNotMatch(JSON.stringify(call), /passport/iu);
  }
  const request = 'Find the file about the trip.';
  await ask(request);
  assert.deepEqual(workers, [request]);
});

test('only the whole topic of a verified recent reminder narrows continuation tools', async t => {
  const { runtime, ask, botId } = await fixture(t);
  const check = (text, id = botId, runId = 'next') => previousFactQuestion(
    text, runtime.repository, runtime.memoryIngestor, id, runId);
  const topic = 'А что с выставкой маяков?';
  assert.equal(await check(topic), null);
  const source = await ask('Когда снова заговорим о выставке маяков, напомни взять каталог.');
  assert.equal(await check(topic), 'conversation');
  assert.equal(await check('Давай обсудим выставку маяков.'), 'conversation');
  assert.equal(await check(topic, botId, source.run.id), null);
  assert.equal(await check(topic, 'bot_other'), null);
  for (const prompt of [
    'А что с выставкой?', 'Что с выставкой камней?', 'Что с выставкой маяков в Лондоне?',
    'А что с каталогом?', 'Покажи сайт выставки маяков.', 'Поищи в нашей переписке. А что с выставкой маяков?',
    'А что с выставкой маяков? Посмотри в файлах.', 'Давай обсудим выставку маяков и купим билеты.',
    '«А что с выставкой маяков?»', 'Без памяти. А что с выставкой маяков?',
  ]) assert.equal(await check(prompt), null, prompt);
  const bot = await runtime.repository.getBot(botId);
  await runtime.repository.saveBot({ ...bot, memoryScope: { ...bot.memoryScope, lifeGraphReadSlices: [] } });
  assert.equal(await check(topic), null);
  await runtime.repository.saveBot(bot);
  runtime.sqliteStore.suppressHistory(botId, source.run.id);
  assert.equal(await check(topic), null);
});

test('an older command with its verified local receipt stays out of automatic recall without rewriting the source', async t => {
  const { runtime, ask, botId, bot, calls } = await fixture(t);
  const runId = 'before-markers';
  const text = 'When we discuss the festival, remind me to pack a compass.';
  const stamp = { botId, runId };
  await runtime.repository.appendChatMessage({ ...stamp, role: 'user', text });
  await runtime.memoryIngestor.ingestTurn({ bot, source: 'user_chat', trustedUserText: true, runId, userText: text });
  const [trigger] = runtime.sqliteStore.listArmedProspectiveTriggers({ botId });
  const source = runtime.sqliteStore.findTurn(botId, runId);
  assert.equal(trigger.payload.localOnly, undefined);
  assert.ok(!source.tags.includes('local_reminder'));
  const prompt = 'Can we discuss the festival?';
  const check = () => previousFactQuestion(prompt, runtime.repository, runtime.memoryIngestor, botId, 'upcoming');
  assert.equal(await check(), null);
  await runtime.repository.appendChatMessage({ ...stamp, role: 'assistant', text: 'Confirmed.',
    metadata: { route: 'local', beat: 'direct', localOnly: true } });
  assert.equal(await check(), 'conversation');
  runtime.botRunner.workerInvoker = async () => { throw new Error('tools not needed'); };
  assert.equal((await ask(prompt)).chatMessage.text, 'Тестовый ответ.\n\nReminder: pack a compass.');
  assert.equal((await ask(prompt)).chatMessage.text, 'Тестовый ответ.');
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(calls), /compass/iu);
  assert.deepEqual(runtime.sqliteStore.findTurn(botId, runId), source);
  const after = runtime.sqliteStore.getProspectiveTrigger(trigger.id);
  assert.equal(after.status, 'fired');
  assert.deepEqual(after.payload, trigger.payload);
  await ask('Search our chat history. What did we discuss about the festival?');
  assert.match(JSON.stringify(calls.at(-1)), /pack a compass/iu);
});

test('revocation while locating an old receipt cannot leave a stale cue in the prompt', async t => {
  const { runtime, botId, bot } = await fixture(t);
  const memory = runtime.memoryIngestor;
  await memory.ingestTurn({ bot, source: 'user_chat', trustedUserText: true, runId: 'earlier',
    userText: 'When we discuss sailing, remind me to pack a compass.' });
  const [trigger] = runtime.sqliteStore.listArmedProspectiveTriggers({ botId });
  const block = await memory.buildPromptMemoryBlock({
    bot, runId: 'follow-up', queryText: 'What about sailing?',
    reminderRuns: async () => {
      runtime.dendrem.hardForget(trigger.linkedEdgeIds[0], { botId });
      return new Set();
    },
  });
  assert.equal(runtime.sqliteStore.getProspectiveTrigger(trigger.id), null);
  assert.equal(block.prospectiveCount, 0);
  assert.doesNotMatch(block.markdown, /compass/u);
});
