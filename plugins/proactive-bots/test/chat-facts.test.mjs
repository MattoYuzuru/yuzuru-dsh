import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/history-host.mjs';
import { conversationFact } from '../core/execution/chat-facts.js';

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
    if (i === 0) {
      assert.ok(runtime.sqliteStore.findTurn(botId, turn.run.id));
      assert.deepEqual(runtime.sqliteStore.listEdgesRaw(), []);
    }
    if (i === 1) assert.match(call.messages[0].content[0].text, /бантик/u);
  }
});

test('short follow-ups use a preceding local memory command only while it remains eligible', async t => {
  const { runtime, ask, botId, calls, time } = await fixture(t);
  const { previousFactQuestion } = await import('../core/execution/chat-facts.js');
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
