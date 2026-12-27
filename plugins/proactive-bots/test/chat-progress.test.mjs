import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProactiveBotsRuntime } from '../index.js';
import { isTaskStatus } from '../core/execution/chat-progress.js';

const botId = 'bot_prime';
const reply = row => ({ messageId: row.id, quote: row.text });
const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for expected runtime event');
}

async function setup(t, overrides = {}) {
  let ms = Date.now();
  const r = await createProactiveBotsRuntime({}, {}, {
    dbPath: ':memory:', forensicJsonlPath: null, clock: () => new Date(ms), ...overrides,
  });
  t.after(() => r.dispose());
  const bot = await r.repository.getBot(botId);
  const events = [];
  r.eventBus.subscribe(e => events.push(e));
  const send = async (promptOverride, options = {}) => {
    const response = await r.http.handleBots(new Request('http://dsh.internal/api/proactive-bots/bots', {
      method: 'POST', body: JSON.stringify({ action: 'trigger', botId, promptOverride, ...options }),
    }));
    return response.json();
  };
  return { r, bot, send, events, advance(n) { ms += n * 1000; }, chat: () => r.repository.listChatMessages(botId) };
}

test('standalone chat status intents never consume external lookups or additional instructions', () => {
  for (const q of ['Чё по статусу?', 'что там по задаче?', 'статус', 'Как продвигается работа?', 'Any updates?', 'На каком ты этапе?', '/status']) {
    assert.equal(isTaskStatus(q), true, q);
  }
  for (const q of ['проверь статус моего заказа', 'статус PR', 'что там по статусу и запусти тесты', 'как там погода', 'check server status', 'добавь статус в отчёт']) {
    assert.equal(isTaskStatus(q), false, q);
  }
});

test('real in-flight requests update the activity line and sparse durable chat, never a new worker', async t => {
  const started = Promise.withResolvers(), end = Promise.withResolvers();
  let calls = 0;
  const { r, send, chat, advance, events } = await setup(t, {
    workerInvoker: async args => { calls++; started.resolve(args); return end.promise; },
  });
  const launched = await send('Найди файлы', { async: true });
  const worker = await started.promise;
  const tool = name => worker.onToolCall(name, { query: 'private-argument' });
  tool('search');
  advance(16);
  tool('read_file');
  tool('read_file');
  tool('some_private_tool');
  await flush();
  const progress = (await chat()).filter(m => m.metadata?.beat === 'progress');
  assert.equal(progress.length, 1);
  assert.equal(progress[0].runId, launched.runId);
  assert.ok(events.some(e => e.type === 'bot/activity' && e.payload.label === progress[0].text));
  const count = events.filter(e => e.type === 'bot/activity').length;
  const status = await send('Ну, чё по статусу?', { async: true, replyTo: reply(progress[0]) });
  assert.equal(status.kind, 'task_status');
  assert.equal(status.run, null);
  assert.equal(status.chatMessage.metadata.targetRunId, launched.runId);
  assert.match(status.chatMessage.text, /инструментам 4/);
  assert.doesNotMatch(JSON.stringify(status), /private/);
  assert.equal(events.filter(e => e.type === 'bot/activity').length, count);
  assert.equal((await r.repository.listRuns()).length, 0);
  assert.equal(calls, 1);
  for (const name of ['search', 'read_file', 'some_private_tool', 'find']) {
    advance(31);
    tool(name);
  }
  await flush();
  assert.equal((await chat()).filter(m => m.metadata?.beat === 'progress').length, 3);
  // Blocked attempts must not appear as observed tool requests.
  const beforeDenied = events.filter(e => e.type === 'bot/activity').length;
  assert.equal(tool('run_command').abort, true);
  assert.equal(tool('apply_patch').abort, true);
  assert.equal(events.filter(e => e.type === 'bot/activity').length, beforeDenied);
  end.resolve({ summary: 'ok' });
  await until(() => !r.botRunner.chatProgress.size);
  const after = await send('Статус?', { replyTo: reply(status.chatMessage) });
  assert.match(after.chatMessage.text, /завершена/);
  assert.equal(r.botRunner.chatProgress.size, 0);
  assert.equal((await r.repository.listRuns()).length, 1);
  assert.equal(calls, 1);
});

test('reply selects its exact concurrent task or historical row, no fallback on foreign or missing target', async t => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  const { r, send, advance } = await setup(t, {
    workerInvoker: async () => gates[calls++].promise,
  });
  const a = await send('Проверь первый документ', { async: true });
  await until(() => calls === 1);
  advance(5);
  await send('Проверь второй документ', { async: true });
  await until(() => calls === 2);
  const all = await send('Статус?');
  assert.match(all.chatMessage.text, /Активных задач 2/);
  assert.match(all.chatMessage.text, /первый документ/);
  assert.match(all.chatMessage.text, /второй документ/);
  const one = await send('Как там?', { replyTo: reply(a.userMessage) });
  assert.equal(one.chatMessage.metadata.targetRunId, a.runId);
  assert.doesNotMatch(one.chatMessage.text, /второй/);
  gates[0].resolve({ summary: 'ok' });
  await until(() => !r.botRunner.chatProgress.has(a.runId));
  const finished = await send('Статус?', { replyTo: reply(a.userMessage) });
  assert.match(finished.chatMessage.text, /завершена/);
  const other = await r.repository.appendChatMessage({ botId: 'other', text: 'foreign' });
  assert.equal((await send('Статус?', { replyTo: reply(other) })).ok, false);
  const missing = await r.repository.appendChatMessage({ botId, text: 'No task' });
  assert.match((await send('Статус?', { replyTo: reply(missing) })).chatMessage.text, /Не могу подтвердить/);
  assert.equal(calls, 2);
  gates[1].resolve({ summary: 'ok' });
  await until(() => !r.botRunner.chatProgress.size);
});

test('live lane counts, failures and synthesis reflect actual results without steering or dispatcher calls', async t => {
  const gates = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  let n = 0;
  const { r, send, advance, bot, chat } = await setup(t, { workerInvoker: () => gates[n++].promise });
  const task = await r.laneManager.launchGroup({
    bot, originalPrompt: 'Изучи варианты', parentRunId: 'research', lanes: ['A', 'B', 'C'],
  });
  await until(() => n === 3);
  advance(20);
  gates[0].resolve({ summary: 'result' });
  await until(() => r.laneManager.getActiveGroup(bot.id).lanes.some(l => l.status === 'completed'));
  const check = () => send('Что там по статусу?', { async: true, replyTo: reply(task.ackMessage) });
  assert.match((await check()).chatMessage.text, /1\/3/);
  assert.equal((await chat()).filter(m => m.metadata?.beat === 'progress').length, 1);
  gates[1].resolve({ ok: false });
  await until(() => r.laneManager.getActiveGroup(bot.id).lanes.some(l => l.status === 'failed'));
  assert.match((await check()).chatMessage.text, /ошибок 1/);
  assert.equal(r.laneManager.getActiveGroup(bot.id).steeringNotes.length, 0);
  const synthesis = Promise.withResolvers();
  gates.push(synthesis);
  advance(35);
  gates[2].resolve({ summary: 'third' });
  await until(() => n === 4);
  assert.match((await check()).chatMessage.text, /2\/3.*собираю общий ответ/);
  assert.equal(n, 4);
  synthesis.resolve({ summary: 'final' });
  await task.donePromise;
  assert.equal(r.laneManager.activeProgress(botId).length, 0);
  assert.match((await check()).chatMessage.text, /завершена.*2\/3/);
});

test('stale executing rows are not live, cancellation suppresses late tool requests and status never routes', async t => {
  const start = Promise.withResolvers(), end = Promise.withResolvers();
  const { r, send, advance, chat } = await setup(t, {
    workerInvoker: args => { start.resolve(args); return end.promise; },
  });
  await r.repository.saveRun({ id: 'stale', botId, triggerKind: 'user_chat', status: 'executing' });
  await r.repository.appendChatMessage({ botId, role: 'user', runId: 'stale', text: 'Мой старый запрос' });
  const old = await r.primeHandlers.bot_trigger_now({ botId, promptOverride: 'Статус?' });
  assert.match(old.chatMessage.text, /Не могу подтвердить/);
  const request = await send('Проверь отчёт', { async: true });
  const args = await start.promise;
  r.killSwitch.abortBotRuns(botId);
  await until(() => !r.botRunner.chatProgress.size);
  advance(40);
  args.onToolCall('search');
  end.resolve({ summary: 'late' });
  await flush();
  assert.equal((await chat()).some(m => m.metadata?.beat === 'progress'), false);
  assert.match((await send('Статус?', { replyTo: reply(request.userMessage) })).chatMessage.text, /остановлена/);
});

test('Factory queries refresh the exact proposal, including a reply to the previous status', async t => {
  const { r, send } = await setup(t);
  const proposal = await r.repository.appendChatMessage({
    botId, role: 'assistant', text: 'Design proposal', metadata: { factory: { state: 'submitted' } },
  });
  const plans = [
    { messageId: proposal.id, runId: 'af-test', title: 'План', status: 'составляется план', providerLabel: 'provider' },
    { messageId: 'second', title: 'Другое', status: 'завершено' },
  ];
  let reads = 0;
  r.factoryBridge.listStatuses = async id => { assert.equal(id, botId); reads++; return plans; };
  const first = await send('Статус?', { replyTo: reply(proposal), async: true });
  assert.match(first.chatMessage.text, /provider.*составляется план/);
  assert.doesNotMatch(first.chatMessage.text, /Другое/);
  plans[0].status = 'план ждёт подтверждения';
  const next = await send('Что там?', { replyTo: reply(first.chatMessage) });
  assert.match(next.chatMessage.text, /ждёт подтверждения/);
  assert.match((await send('Статус планирования?')).chatMessage.text, /ждёт подтверждения/);
  assert.equal(reads, 3);
  assert.deepEqual(await r.repository.listRuns(), []);
});

test('scoped DSH guard reports only the matching child, once, and never exposes tool text', async t => {
  let guard;
  const start = Promise.withResolvers(), end = Promise.withResolvers();
  const { r, send, advance, chat } = await setup(t);
  r.botRunner.ctx = {
    tools: { guard(fn) { guard = fn; return () => { guard = null; }; } },
    localMcpScope: { setAgentPolicy() {}, clearAgentPolicy() {} },
    subagents: { async startActivation(spec) { start.resolve(spec); return { result: end.promise }; } },
  };
  const request = await send('Проверь данные', { async: true });
  const spec = await start.promise;
  advance(20);
  guard({ agentId: 'foreign', name: 'search' });
  guard({ name: 'read_file' });
  const valid = { agentId: spec.id, name: 'sensitive_tool', args: { query: 'private' } };
  guard(valid);
  guard(valid);
  const status = await send('Статус?', { replyTo: reply(request.userMessage) });
  assert.match(status.chatMessage.text, /инструментам 1/);
  const updates = (await chat()).filter(m => m.metadata?.beat === 'progress');
  assert.equal(updates.length, 1);
  assert.doesNotMatch(JSON.stringify(updates), /sensitive|private/);
  end.resolve({ status: 'completed', text: 'done' });
  await until(() => !r.botRunner.chatProgress.size);
  assert.equal(guard, null);
});

test('status distinguishes separate findings from an actual synthesis without new model work', async t => {
  let calls = 0;
  const { r, bot, send, chat } = await setup(t, {
    workerInvoker: () => ++calls === 3 ? { ok:false } : { summary:'test' },
  });
  const task = await r.laneManager.launchGroup({
    bot, originalPrompt:'Изучи варианты', parentRunId:'no-summary', lanes:['A','B'],
  });
  await task.donePromise;
  const msg = (await chat()).find(row => row.metadata?.unmerged);
  assert.match(msg.text, /отдельности/);
  const check = () => send('Статус?', { async:true, replyTo:reply(task.ackMessage) });
  assert.match((await check()).chatMessage.text, /отдельные ответы.*Свести их не удалось.*2\/2/);
  assert.equal(calls, 3);
});
