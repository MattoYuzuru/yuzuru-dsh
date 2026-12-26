import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createProactiveBotsRuntime } from '../index.js';
import { isLocalSurfaceCommand } from '../core/surfaces/local.js';

const botId = 'bot_prime';

async function setup(t, overrides = {}) {
  const calls = [];
  const reject = name => () => { calls.push(name); throw new Error('Unexpected ' + name); };
  const runtime = await createProactiveBotsRuntime({
    llm: {
      listProviders: () => ['zai'],
      listModels: () => [{ id: 'glm-5.3-flash' }],
      prepareCall: reject('model'),
    },
  }, {}, { dbPath: ':memory:', env: {}, forensicJsonlPath: null,
    workerInvoker: reject('worker'), triageInvoker: reject('triage'), ...overrides });
  t.after(() => runtime.dispose());
  const events = [];
  runtime.eventBus.subscribe(e => events.push(e));
  const send = async (promptOverride, options = {}) => {
    const response = await runtime.http.handleBots(new Request('http://dsh.internal/api/proactive-bots/bots', {
      method: 'POST', body: JSON.stringify({ action: 'trigger', botId, promptOverride, ...options }),
    }));
    return response.json();
  };
  return { runtime, send, calls, events, reject, chat: () => runtime.repository.listChatMessages(botId) };
}

async function waitFor(predicate) {
  for (let i = 0; i < 250; i++) {
    if (await predicate()) return;
    await delay(4);
  }
  assert.fail('Timed out waiting for a local chat side effect');
}

test('owner commands produce normalized local cards without triage, routing, charges, memory writes or jobs', async t => {
  const { runtime, send, calls, events, reject, chat } = await setup(t);
  const { botRunner, repository } = runtime;
  botRunner.jobsAnchor.admit = reject('job');
  botRunner.modelRouter.resolveRoute = reject('route');
  botRunner.cashGuard.evaluatePreStep = reject('budget reservation');
  runtime.memoryIngestor.ingestTurn = reject('memory');
  const survey = await send('/poll Lunch? | Pasta | Rice');
  assert.equal(survey.kind, 'local_surface');
  assert.equal(survey.run, null);
  assert.equal(survey.chatMessage.text, 'Lunch?');
  assert.equal(survey.userMessage.runId, survey.chatMessage.runId);
  assert.equal(survey.chatMessage.metadata.surface.blocks[0].options[1].label, 'Rice');
  const target = { messageId: survey.chatMessage.id, quote: 'Lunch?' };
  for (const prompt of ['/места', '/seats', '/опрос Когда? | Вт | Чт']) {
    const ack = await send(prompt, { async: true, replyTo: target });
    assert.equal(ack.accepted, true);
    assert.equal(ack.userMessage.metadata.replyTo.messageId, target.messageId);
    await waitFor(() => events.some(e => e.type === 'bot/activity' && e.payload.runId === ack.runId && e.payload.phase === 'idle'));
    const pair = (await chat()).filter(m => m.runId === ack.runId);
    assert.deepEqual(pair.map(m => m.role), ['user', 'assistant']);
    assert.equal(pair[1].metadata.surface.blocks[0].kind, prompt.includes('|') ? 'choice' : 'seats');
    assert.doesNotMatch(pair[1].text, /createSurface|catalogId|@path/);
    const frames = events.filter(e => e.type === 'bot/activity' && e.payload.runId === ack.runId);
    assert.deepEqual(frames.map(e => e.payload.phase), ['typing', 'idle']);
  }
  assert.equal((await chat()).length, 8);
  assert.deepEqual(calls, []);
  assert.equal(events.filter(e => e.type === 'chat/message').length, 8);
  assert.equal(events.some(e => e.type.startsWith('run/')), false);
  assert.deepEqual(await repository.listRuns(), []);
  assert.equal(botRunner.chatProgress.size, 0);
  assert.equal(botRunner.pendingTicks.size, 0);
});

test('typos, secret-like values and dry runs stay local without rendering an active form', async t => {
  const { runtime, send, calls } = await setup(t);
  runtime.redactor.registerSecret('fixture', 'synthetic-only-value');
  for (const value of ['/poll', '/опрос День | Пн | Пн', '/seats please', '/poll Q | A | synthetic-only-value']) {
    const { chatMessage } = await send(value);
    assert.equal(chatMessage.metadata.localSurface, true);
    assert.equal(chatMessage.metadata.surface, undefined);
    assert.doesNotMatch(chatMessage.text, /synthetic-only-value/);
  }
  const dry = await send('/места', { dryRun: true });
  assert.equal(dry.chatMessage.dryRun, true);
  assert.equal(dry.chatMessage.metadata.surface, undefined);
  for (const value of ['/pollution', '/seatshare', 'Describe /poll', '/местами', 'Что такое /опрос?']) {
    assert.equal(isLocalSurfaceCommand(value), false);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await runtime.repository.listRuns(), []);
});

test('a command during a long task only closes its own typing state and paused bots stay paused', async t => {
  const gate = Promise.withResolvers();
  let started = 0;
  const { runtime, send, chat, events } = await setup(t, {
    workerInvoker: async () => { started++; return gate.promise; },
  });
  const task = await send('Найди файлы', { async: true });
  try {
    await waitFor(() => started === 1);
    const card = await send('/места', { async: true });
    await waitFor(() => events.some(e => e.type === 'bot/activity' && e.payload.phase === 'idle' && e.payload.runId === card.runId));
    assert.equal(runtime.botRunner.chatProgress.has(task.runId), true);
    assert.equal(events.some(e => e.type === 'bot/activity' && e.payload.runId === task.runId && e.payload.phase === 'idle'), false);
    assert.equal(started, 1);
  } finally { gate.resolve({ summary: 'Finished' }); }
  await waitFor(() => !runtime.botRunner.chatProgress.size);
  await runtime.killSwitch.triggerGlobal({ actor: 'user' });
  const before = await chat();
  assert.equal((await send('/seats', { async: true })).ok, false);
  assert.deepEqual(await chat(), before);
  assert.equal(started, 1);
});
