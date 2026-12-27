import test from 'node:test';
import assert from 'node:assert/strict';
import { createProactiveBotsRuntime } from '../index.js';
import { historyQuestion, datedHistoryLine } from '../core/execution/history-answer.js';

const prefix = 'Поищи в нашей переписке. ';
const english = 'Search our chat history. ';
test('an explicit history reader isolates the topic including web citations and reported imperatives', () => {
  for (const [head, topic, math] of [
    [prefix, 'Что мы обсуждали в интернете насчёт выставки?', false],
    [prefix, 'Когда мне сказали «проверь в интернете»?', true],
    [prefix, 'Что значит "открой https://example.com"?', false],
    [prefix, 'Я говорил: прочитай на сайте программы. Какой это был сайт?', false],
    [prefix, 'Сколько дней прошло с моей выставки?', true],
    [english, 'What was the link to the weather website?', false],
    [english, 'When did you say “search the web”?', true],
    [english, 'Who asked to open https://example.org?', false],
  ]) assert.deepEqual(historyQuestion(head + topic), { topic, reasoning: math });
  for (const q of [null, 3, '', 'What did I say?', prefix, 'Напомни, где мы это обсуждали.',
    'Переведи: «' + prefix + 'где маяк?»', prefix + 'Без памяти. Где маяк?',
    prefix + 'Что я писал о маяке? И проверь в интернете текущую цену.',
    prefix + 'Какой музей я выбрал и посмотри на сайте его часы работы.',
    english + 'Which ferry did I pick? Please check current tickets online.',
    english + 'What did I choose, then search the web for a better deal.',
    english + 'A'.repeat(4096)]) assert.equal(historyQuestion(q), null, String(q).slice(0, 100));
  assert.equal(datedHistoryLine({ createdAt: '2026-03-01T01:40:00+03:00' }, 'a'), '[2026-02-28T22:40Z] a');
  assert.equal(datedHistoryLine({ createdAt: 'missing' }, 'b'), 'b');
});

const provider = 'qwen-token-plan-individual';
const model = 'qwen3.8-flash';

async function fixture(t, toolAttempt = false) {
  const calls = [];
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => [provider], listModels: () => [{ id: model }],
    prepareCall: (cfg, _, tune) => ({
      config: { ...tune({ ...cfg, tools: ['host'] }, { reasoning: { efforts: ['off', 'low', 'high'] } }),
        tools: ['host'], cwd: '/host-context' },
      async *stream(body) {
        calls.push(body);
        if (toolAttempt) yield { type: 'tool-call', name: 'test' };
        yield { type: 'text-delta', text: 'Тестовый ответ.' };
        yield { type: 'usage', usage: { inputTokens: 194, outputTokens: 18, totalTokens: 212 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }),
  } }, {}, { clock: () => new Date('2026-10-24T11:00:00Z'), env: {}, dbPath: ':memory:',
    forensicJsonlPath: null, fetchImpl: async () => { throw Error('offline'); } });
  t.after(() => runtime.dispose());
  const botId = 'bot_prime';
  const ask = promptOverride => runtime.primeHandlers.bot_trigger_now({ botId, promptOverride },
    { _callerContext: { kind: 'http_owner' } });
  const bot = await runtime.repository.getBot(botId);
  return { runtime, botId, ask, bot, calls };
}

test('direct owner chat uses one dated, metered, no-tool call without consuming reminders or reinforcing its own answer', async t => {
  const { runtime, botId, ask, bot, calls } = await fixture(t);
  await runtime.memoryIngestor.ingestTurn({ bot, source: 'user_chat', trustedUserText: true,
    runId: 'earlier', userText: 'В воскресенье мы идём на выставку маяков.', assistantText: 'marker_earlier' });
  await runtime.repository.appendChatMessage({ botId, role: 'user', runId: 'recent',
    createdAt: '2026-10-21T09:30:10Z', text: 'Перенёс на послезавтра. marker_later' });
  await runtime.repository.appendChatMessage({ botId, role: 'user', runId: 'blocked',
    text: 'do_not_repeat' });
  runtime.sqliteStore.suppressHistory(botId, 'blocked');
  const ingestor = runtime.memoryIngestor;
  let lesson = 0, general = 0, reflected = 0;
  const before = ingestor._preparedCues.size;
  const build = ingestor.buildPromptMemoryBlock.bind(ingestor);
  ingestor.buildPromptMemoryBlock = opts => { if (!opts.historyOnly) general++; return build(opts); };
  ingestor.ingestTurn = async () => { reflected++; };
  runtime.features.dive.recall = async () => { lesson++; return 'secret_lesson'; };
  const prompts = ['Когда я иду на выставку маяков?', 'Что мы обсуждали про сайт выставки маяков?'];
  for (const [index, topic] of prompts.entries()) {
    const result = await ask(prefix + topic);
    assert.equal(result.run.status, 'completed');
    assert.equal(result.chatMessage.text, 'Тестовый ответ.');
    assert.equal(calls.length, index + 1);
    const call = calls.at(-1);
    const packed = call.messages[0].content[0].text;
    assert.equal(call.reasoningEffort, 'low');
    assert.equal(call.tools, undefined);
    assert.equal(call.cwd, undefined);
    assert.equal(call.system, calls[0].system);
    assert.equal(call.messages.length, 1);
    assert.match(call.system, /fallible records/);
    assert.doesNotMatch(call.system, /marker|2026|Two-Beat Mode|secret_lesson/);
    assert.match(packed, /marker_earlier/);
    assert.match(packed, /2026-10-21T09:30Z.*marker_later/);
    assert.match(packed, /2026-10-24T11:00Z/);
    assert.ok(packed.endsWith(topic));
    assert.doesNotMatch(packed, /do_not_repeat|secret_lesson|Two-Beat Mode/);
    assert.equal(ingestor._preparedCues.size, before);
    assert.deepEqual({ lesson, general, reflected }, { lesson: 0, general: 0, reflected: 0 });
  }
  assert.ok(runtime.features.performance.snapshot().byRole.some(r => r.role === 'historyAnswer' && r.input === 388));
});

test('owner effort choices survive history retrieval, including off', async t => {
  const { runtime, bot, ask, calls } = await fixture(t);
  for (const reasoningEffort of ['off', 'high']) {
    await runtime.repository.saveBot({ ...bot, modelRouting: { ...bot.modelRouting,
      pinnedRoute: { provider, model, reasoningEffort } } });
    const answer = await ask(english + 'How many bikes did I sell?');
    assert.equal(answer.run.status, 'completed');
    assert.equal(calls.at(-1).reasoningEffort, reasoningEffort);
  }
  assert.equal(calls.length, 2);
});

test('blocked tool responses cannot fall back to a general worker or a false success', async t => {
  const { runtime, ask, calls } = await fixture(t, true);
  let worker = 0;
  runtime.botRunner.workerInvoker = async () => { ++worker; throw Error('unexpected'); };
  const result = await ask(prefix + 'Что мы обсуждали о сайте погоды?');
  assert.equal(result.run.status, 'failed');
  assert.equal(worker, 0);
  assert.ok(calls.length >= 1 && calls.every(c => c.tools === undefined && /fallible records/.test(c.system)));
  assert.doesNotMatch(result.chatMessage?.text ?? '', /Тестовый ответ/);
});

test('external channel text, a quoted search and explicit opt-out do not open the owner archive', async t => {
  const { runtime, bot, ask, calls } = await fixture(t);
  const ingestor = runtime.memoryIngestor;
  let reads = 0;
  const build = ingestor.buildPromptMemoryBlock.bind(ingestor);
  ingestor.buildPromptMemoryBlock = opts => { ++reads; return build(opts); };
  await runtime.repository.appendChatMessage({ botId: bot.id, role: 'user', text: 'marker_private' });
  await ask(prefix + 'Без памяти. Где ближайший паром?');
  await ask('Переведи «' + prefix + 'Где ближайший паром?»');
  await runtime.botRunner.executeTick({ bot, triggerKind: 'user_chat', trustedUserText: true,
    directUserRequest: true, source: 'telegram', channelId: 'isolated_chat',
    promptOverride: prefix + 'Где ближайший паром?' });
  assert.equal(reads, 0);
  assert.ok(calls.length >= 3);
  assert.doesNotMatch(JSON.stringify(calls), /marker_private|fallible records/);
});
