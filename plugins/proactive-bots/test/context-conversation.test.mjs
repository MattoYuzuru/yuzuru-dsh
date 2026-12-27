import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';
import { assembleContext, contextLimit, estimatedText } from '../core/execution/context-budget.js';
import { formatRecallBlock } from '../core/memory/inject-plan.js';

const botId = 'bot_prime';
const read = input => input.messages[0].content[0].text;

async function fixture(t, reply = () => 'Хорошо.') {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-context-'));
  const inputs = [];
  let step = 0;
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => ['zai'],
    listModels: () => [{ id: 'glm-5.3-flash', contextWindow: 8192 }],
    prepareCall: config => ({ config, async *stream(body) {
      inputs.push(body);
      yield { type: 'text-delta', text: '{"mode":"direct"}\n' + reply(read(body)) };
      yield { type: 'usage', usage: { inputTokens: 110, outputTokens: 20 } };
      yield { type: 'finish', stopReason: 'stop' };
    } }),
  } }, { dataDir }, { dbPath: ':memory:', env: {}, forensicJsonlPath: null,
    clock: () => new Date(Date.now() + ++step), fetchImpl: async () => { throw new Error('offline'); } });
  t.after(async () => { await runtime.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const ask = async promptOverride => (await runtime.http.handleBots(new Request('https://dots.invalid/api/proactive-bots/bots', {
    method: 'POST', body: JSON.stringify({ action: 'trigger', botId, promptOverride }),
  }))).json();
  return { runtime, ask, inputs, model: runtime.modelRouter.models[0] };
}

test('estimate includes the actual delimiters, attachment descriptions and image allowance once', () => {
  for (const contextWindow of [2048, 4096, 32768, 272000, 1000000]) {
    for (let n = 0; n < 80; n++) {
      const request = 'Какой итог? 🧭 ' + '文'.repeat(n);
      const system = 'System '.repeat(n % 3);
      const images = contextWindow > 2048 ? 1 : 0;
      const model = { contextWindow };
      const required = ['Название файла', 'Quoted reference'];
      const result = assembleContext({ model, system, request, reserve: 400, images, required,
        memory: 'z'.repeat(n + 1), history: ['User: Hello.', '🧭🚉'.repeat(n * 60)], lesson: 'A' });
      assert.equal(result.input, estimatedText(system + '\n' + result.userText) + 96 + 1536 * images);
      assert.ok(result.input + 400 <= contextLimit(model));
      assert.ok(result.userText.endsWith([...required, request].join('\n\n')));
      assert.ok(result.userText.isWellFormed());
      assert.doesNotMatch(result.userText, /\ufffd/);
    }
  }
});

test('a changing recall result follows stable history and keeps complete ranked facts inside the envelope', () => {
  const history = ['User: Confirm arrival at 19:35.', 'Dot: Хорошо.'];
  const opts = { history, request: 'Where are we meeting?', role: 'reflex', model: { contextWindow: 4096 } };
  const recall = formatRecallBlock(['[Reminder | I1 | test] Принеси договор.',
    ...Array.from({ length: 10 }, (_, n) => 'Detail ' + n + ' ' + 'вариант '.repeat(100) + ' END')]);
  const initial = assembleContext({ ...opts, memory: recall });
  const second = assembleContext({ ...opts, history: [...history, 'User: Another clue'], memory: 'Another recall' });
  assert.ok(initial.clipped);
  assert.deepEqual(initial.reminders, [0]);
  assert.match(initial.userText, /19:35[\s\S]*Принеси договор[\s\S]*END\n<\/recalled_memory_data>/);
  const head = initial.userText.split('</conversation_history>')[0];
  assert.ok(head.length > 50 && second.userText.startsWith(head));
  assert.ok(initial.userText.split('\n').filter(line => line.startsWith('- Detail ')).every(line => line.endsWith(' END')));
  const clipped = assembleContext({ ...opts,
    history: [...history, 'Dot: first ' + '🔭'.repeat(8000) + ' Final value €29.53'] });
  assert.match(clipped.userText, /19:35[\s\S]*first[\s\S]*\[omitted\][\s\S]*€29.53/);
});

test('a reminder from a mixed request stays armed until the prompt has room for its cue', async t => {
  const { ask, inputs, model, runtime } = await fixture(t);
  const armed = () => runtime.sqliteStore.listArmedProspectiveTriggers({ botId }).length;
  await ask('Когда будем обсуждать поездку в Японию, напомни мне проверить паспорт. Как дела?');
  assert.equal(armed(), 1);
  model.contextWindow = 1640;
  const prompt = 'Что положить в чемодан для поездки в Японию? ';
  const small = await ask(prompt + 'Описание. '.repeat(27));
  assert.equal(small.run.status, 'completed');
  assert.equal(small.chatMessage.text, 'Хорошо.');
  assert.doesNotMatch(read(inputs.at(-1)), /\[Reminder \|/);
  assert.doesNotMatch(inputs.at(-1).system, /pending reminder for this topic/i);
  assert.equal(armed(), 1);
  model.contextWindow = 8192;
  const result = await ask(prompt);
  assert.match(read(inputs.at(-1)), /\[Reminder \| I1 \| [^\]]+\] проверить паспорт/);
  assert.equal(result.chatMessage.text, 'Хорошо.\n\nНапоминание: проверить паспорт.');
  assert.equal((await runtime.repository.listChatMessages(botId)).at(-1).text, result.chatMessage.text);
  assert.equal(armed(), 0);
  assert.equal((await ask(prompt)).chatMessage.text, 'Хорошо.');
  assert.doesNotMatch(read(inputs.at(-1)), /Напоминание: проверить паспорт/);
});

test('a local command never reaches the model, including cross-language replies and ordinary discussion after firing', async t => {
  const { ask, inputs, runtime } = await fixture(t);
  const command = 'When we discuss travel, remind me to pack a compass.';
  const saved = await ask(command);
  assert.equal(saved.chatMessage.metadata.route, 'local');
  assert.equal(inputs.length, 0);
  const armed = () => runtime.sqliteStore.listArmedProspectiveTriggers({ botId }).length;
  assert.equal(armed(), 1);
  const match = await ask('Can we discuss travel again?');
  assert.equal(match.chatMessage.text, 'Хорошо.\n\nReminder: pack a compass.');
  assert.equal(armed(), 0);
  const later = await ask('Can we discuss travel again?');
  assert.equal(later.chatMessage.text, 'Хорошо.');
  assert.equal(armed(), 0);
  assert.equal(inputs.length, 2);
  for (const input of inputs) {
    assert.doesNotMatch(read(input), /compass|\[Reminder \|/iu);
    assert.doesNotMatch(input.system, /compass|pending reminder for this topic/iu);
  }
  const rows = await runtime.repository.listChatMessages(botId);
  assert.equal(rows.find(m => m.id === saved.userMessage.id).text, command);
  assert.equal(rows.find(m => m.id === match.chatMessage.id).text, match.chatMessage.text);
});

test('only an explicit owner read can get a local reminder as evidence, without replay or delivery', async t => {
  const { ask, inputs, runtime } = await fixture(t, prompt => prompt.includes('компас') ? 'Взять компас.' : 'Хорошо.');
  const command = 'Когда снова заговорим о поездке, напомни взять компас.';
  const saved = await ask(command);
  const armed = () => runtime.sqliteStore.listArmedProspectiveTriggers({ botId }).length;
  const current = 'Какие у меня есть активные напоминания о поездке?';
  const history = 'Поищи в нашей переписке. Что мы обсуждали о поездке?';
  const question = 'Что мы обсуждали о поездке?';
  const status = await ask(current);
  assert.equal(status.chatMessage.text, 'Взять компас.');
  assert.doesNotMatch(status.run.summary, /компас/iu);
  assert.match(read(inputs.at(-1)), /взять компас/iu);
  assert.equal(armed(), 1);
  await ask(history);
  assert.match(read(inputs.at(-1)), /взять компас/iu);
  assert.equal(armed(), 1);
  assert.equal((await ask(question)).chatMessage.text, 'Хорошо.\n\nНапоминание: взять компас.');
  assert.doesNotMatch(read(inputs.at(-1)), /компас/iu);
  assert.equal(armed(), 0);
  assert.equal((await ask(current)).chatMessage.text, 'Хорошо.');
  assert.doesNotMatch(read(inputs.at(-1)), /компас/iu);
  await ask(history);
  assert.match(read(inputs.at(-1)), /взять компас/iu);
  const edge = runtime.sqliteStore.listEdgesRaw().find(e => e.provenance.runId === saved.run.id);
  runtime.dendrem.hardForget(edge.id, { botId });
  await ask(history);
  assert.doesNotMatch(read(inputs.at(-1)), /компас/iu);
});

test('a failed final chat write cannot consume the prepared reminder, a later turn can deliver it', async t => {
  const { ask, runtime } = await fixture(t);
  const armed = () => runtime.sqliteStore.listArmedProspectiveTriggers({ botId });
  await ask('Напомни, когда снова заговорим о поездке, проверить паспорт.');
  assert.equal(armed().length, 1);
  const append = runtime.repository.appendChatMessage.bind(runtime.repository);
  let attempted;
  const reject = t.mock.method(runtime.repository, 'appendChatMessage', async message => {
    if (message.role === 'assistant' && message.text.includes('Напоминание: проверить паспорт')) {
      attempted = message;
      throw new Error('test write failed');
    }
    return append(message);
  });
  const question = 'Что насчёт поездки?';
  await ask(question);
  assert.equal(attempted.metadata.beat, 'direct');
  assert.equal(armed().length, 1);
  assert.equal((await runtime.repository.listChatMessages(botId)).some(m => m.text.includes('Напоминание: проверить паспорт')), false);
  reject.mock.restore();
  const result = await ask(question);
  assert.equal(result.chatMessage.text, 'Хорошо.\n\nНапоминание: проверить паспорт.');
  assert.equal(armed().length, 0);
});

for (const contextWindow of [2048, 4096, 32768, 1000000]) {
  test('first reply retains the owner’s final correction after status traffic, window ' + contextWindow, async t => {
    const { ask, inputs, model, runtime } = await fixture(t);
    model.contextWindow = contextWindow;
    model.maxTokens = 256;
    const add = (text, fields) => runtime.repository.appendChatMessage({ botId, role: 'assistant', text, ...fields });
    await add('Goal: short report. ' + 'черновик '.repeat(115) + 'Final amount 37 USD.', { role: 'user' });
    for (let i = 0; i < 17; i++) await add('status-marker', { metadata: { beat: 'progress' } });
    await add('internal-marker', { role: 'tool' });
    await add('suppressed-marker', { runId: 'private' });
    runtime.sqliteStore.suppressHistory(botId, 'private');
    await add('local-marker', { metadata: { localOnly: true } });
    await add('telegram-marker', { metadata: { source: 'telegram', channelId: 'paired' } });
    await add('partial-marker', { partial: true, metadata: { streaming: true } });
    await add('ok');
    const result = await ask('Какую сумму я выбрал?');
    assert.equal(result.run.status, 'completed');
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].maxTokens, 256);
    assert.match(read(inputs[0]), /Goal: short report[\s\S]*37 USD/);
    assert.doesNotMatch(read(inputs[0]), /-marker/);
  });
}

test('continuation after an A2UI selection retains the accepted price and excludes unused choices and payloads', async t => {
  const { ask, inputs, runtime } = await fixture(t);
  const { chatMessage } = await ask('/compare Plans\nStarter | 0 EUR | unused-marker | https://example.com/free\nPremium | 14.95 EUR | Calls');
  const answer = await runtime.features.surfaces.handle({ method: 'POST', body: {
    action: 'submit', botId, messageId: chatMessage.id, surfaceId: 'pick', answers: { root: ['o2'] },
  } });
  assert.equal(answer.interrupted, false);
  assert.equal(inputs.length, 0, 'local selection stays in chat until the next question');
  await ask('Какой вариант я выбрал?');
  assert.equal(inputs.length, 1);
  for (const body of inputs) {
    assert.match(read(body), /Premium · 14\.95 EUR/);
    assert.doesNotMatch(read(body), /unused-marker|example\.com|surfaceId|@path|createSurface/);
  }
});
