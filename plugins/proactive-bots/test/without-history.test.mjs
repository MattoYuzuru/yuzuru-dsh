import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/history-host.mjs';
import { isPublicLookup } from '../core/execution/native-research.js';

const marker = 'Лужошар';
async function session(t, attempt = false) {
  const f = await fixture(t, attempt);
  const { runtime, botId, bot } = f;
  const prior = 'Запомни: мой пропуск Берег — ' + marker + '.';
  await runtime.memoryIngestor.ingestTurn({ bot, source: 'user_chat', trustedUserText: true,
    runId: 'earlier', userText: prior, assistantText: 'marker_earlier' });
  await runtime.repository.appendChatMessage({ botId, role: 'user', runId: 'recent',
    createdAt: '2026-10-21T09:30:10Z', text: prior });
  let expanded = 0;
  runtime.repository.getSoul = async () => ({ identity: 'marker_soul', rawMarkdown: marker });
  runtime.botRunner.workerInvoker = async () => { expanded++; throw new Error('tools not permitted'); };
  runtime.laneManager.start = async () => { expanded++; throw new Error('no delegation'); };
  runtime.memoryIngestor.buildPromptMemoryBlock = async () => { expanded++; throw new Error('no recall'); };
  runtime.features.dive.recall = async () => { expanded++; return marker; };
  t.after(() => assert.equal(expanded, 0));
  return f;
}

test('no prior context via a deep worker, host defaults, lessons, opt-in planner, active tools or stored turns', async t => {
  const { runtime, ask, botId, calls } = await session(t);
  for (const prompt of [
    'Без памяти. Какой сейчас мой пропуск Берег?',
    'Какой сейчас мой пропуск Берег? Не читай историю чата.',
    'Не используй память. Какой сейчас мой значок на карте?',
    'Without memory. What is my current Birch pass?',
    'Без памяти. Объясни в два потока, чем синий цвет отличается от зелёного.',
    'Без памяти. Посмотри в Telegram мой значок.',
  ]) {
    const turn = await ask(prompt);
    assert.equal(turn.run.status, 'completed', prompt);
    assert.equal(turn.chatMessage.text, 'Тестовый ответ.');
    assert.equal(turn.run.metrics.toolCallCount, 0);
    assert.equal(runtime.sqliteStore.findTurn(botId, turn.run.id), null);
    assert.equal(runtime.memoryIngestor.isHistorySuppressed(botId, turn.run.id), true);
    assert.equal(calls.length, 1);
    const call = calls.shift();
    assert.equal(call.tools, undefined);
    assert.equal(call.cwd, undefined);
    assert.equal(call.messages.length, 1);
    assert.ok(call.messages[0].content[0].text.endsWith(prompt));
    assert.doesNotMatch(JSON.stringify(call), /Лужошар|marker|recalled_memory|conversation_history/);
  }
});

test('a provider tool request on an isolated turn is rejected and cannot relaunch a native worker', async t => {
  const { ask, calls } = await session(t, true);
  const turn = await ask('Без памяти. Какой сейчас мой пропуск Берег?');
  assert.equal(turn.run.status, 'failed');
  assert.equal(calls.length, 1);
  assert.doesNotMatch(turn.chatMessage.text, /Лужошар|Тестовый ответ/);
});

test('no-history public lookup can only use the dedicated preset, never a generic worker', async t => {
  const { ask, calls } = await session(t);
  const prompt = 'Без памяти. Открой в интернете https://www.iana.org/domains/reserved через web_fetch.';
  assert.equal(isPublicLookup(prompt), true);
  assert.equal(isPublicLookup('Без памяти. Найди данные в интернете из моего личного кабинета.'), false);
  assert.equal(isPublicLookup('Without memory. Read https://example.com and update the file.'), false);
  const turn = await ask(prompt);
  assert.equal(turn.run.status, 'failed');
  assert.equal(calls.length, 0);
});
