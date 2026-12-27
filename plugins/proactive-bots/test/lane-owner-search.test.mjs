import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';

async function fixture(t, { originalPrompt = 'Сравни две сметы', lanes = ['Цена', 'Срок'], max = 1, start = true,
  hold = n => n === 1, visit = () => false, fromOwner = false } = {}) {
  const calls = [], results = [], entered = Promise.withResolvers(), release = Promise.withResolvers();
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-lane-web-'));
  const runtime = await createProactiveBotsRuntime({}, { dataDir }, { dbPath: ':memory:', env: {}, forensicJsonlPath: null,
    fetchImpl: async () => { throw new Error('offline'); }, workerInvoker: async args => {
      const n = Number(/_L(\d+)_/.exec(args.runId)?.[1] ?? 0);
      if (n && hold(n)) { entered.resolve(args); await release.promise; }
      const search = n && visit(n) ? args.onToolCall('web_search', { query: 'example price' }) : null;
      results.push({ n, search, prompt: args.prompt });
      return { bodyMarkdown: n ? 'Результат-' + n : 'Сводка', tokensIn: 70, tokensOut: 15 };
    },
  });
  const lm = runtime.laneManager;
  t.after(async () => { release.resolve(); await runtime.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const worker = runtime.botRunner.invokeIsolatedWorker.bind(runtime.botRunner);
  runtime.botRunner.invokeIsolatedWorker = async args => { calls.push(args); return worker(args); };
  const bot = await runtime.repository.getBot('bot_prime');
  bot.modelRouting.maxParallelWorkers = max;
  await runtime.repository.saveBot(bot, { expectedRevision: bot.revision });
  const post = async (action, data = {}, method = 'handleLanes') => {
    const response = await runtime.http[method](new Request('https://dots.invalid/', {
      method: 'POST', body: JSON.stringify({ botId: bot.id, action, ...data }),
    }));
    assert.ok(response.ok, 'HTTP ' + response.status);
    return response.json();
  };
  const launched = start ? (fromOwner ? await post('launch', { originalPrompt, lanes })
    : await lm.launchGroup({ bot, originalPrompt, lanes })) : null;
  if (launched) await entered.promise;
  const groupId = launched?.group.groupId;
  return { runtime, lm, bot, calls, results, post, entered, release, groupId,
    send: promptOverride => post('trigger', { promptOverride, async: true }, 'handleBots'),
    finish: async () => {
      const done = launched.donePromise ?? lm._groupPromises.get(groupId);
      release.resolve();
      return done;
    },
  };
}

test('adding a live lookup through the owner API requires an observed read and excludes unchecked results from synthesis', { timeout: 3000 }, async t => {
  const f = await fixture(t);
  await f.post('add_lane', { groupId: f.groupId, title: 'Сверка', objective: 'Ещё проверь в интернете цену',
    ownerInput: false, webMode: 'offline' });
  const done = await f.finish();
  assert.deepEqual(f.calls.map(c => c.webRequired), [false, false, true, false]);
  assert.deepEqual(done.lanes.map(l => l.status), ['completed', 'completed', 'failed']);
  assert.doesNotMatch(f.calls.at(-1).prompt, /Результат-3/);
  assert.match(done.synthesisSummary, /2\/3/);
});

test('owner-defined initial slices and targeted instructions have independent requirements', { timeout: 3000 }, async t => {
  const f = await fixture(t, { fromOwner: true, visit: n => n !== 1, lanes: [
    { title: 'Цены', objective: 'Сравни тиражи' }, { title: 'НДС', objective: 'Проверь в интернете ставку' },
    { title: 'Отгрузка', objective: 'Уточни срок' },
  ] });
  await f.post('steer', { groupId: f.groupId, laneId: '3', instruction: 'Проверь онлайн срок', ownerInput: false });
  const done = await f.finish();
  assert.deepEqual(f.calls.map(c => c.webRequired), [false, true, true, false]);
  assert.ok(done.lanes.every(lane => lane.status === 'completed'));
  assert.ok(done.tainted);
});

test('a later owner instruction stops web reads for a queued lane without cancelling its work or a sibling', { timeout: 3000 }, async t => {
  const f = await fixture(t, { originalPrompt: 'Проверь в интернете тиражи', lanes: ['A', 'B', 'C'], visit: () => true });
  const reply = await f.send('В потоке 2 не ищи в интернете, используй мою смету.');
  assert.equal(reply.steered, true);
  assert.equal(reply.laneResult.note.laneId, 'lane_2');
  assert.match(reply.replyMessage.text, /Отключил веб-поиск в потоке 2/);
  const done = await f.finish();
  assert.deepEqual(f.calls.map(c => c.webRequired), [true, false, true, false]);
  assert.deepEqual(f.results.slice(0, 3).map(r => r.search.abort), [false, true, false]);
  assert.ok(done.lanes.every(lane => lane.status === 'completed'));
});

test('a withdrawal during active research blocks future web reads and applies to new lanes until an explicit update', { timeout: 3000 }, async t => {
  const f = await fixture(t, { originalPrompt: 'Check prices online', visit: () => true });
  const response = await f.send('Stop web search. Use the supplied prices.');
  assert.equal(response.steered, true);
  assert.match(response.replyMessage.text, /Stopped new web searches in all lanes/);
  await f.post('add_lane', { groupId: f.groupId, title: 'Supplier', objective: 'Compare totals' });
  await f.post('steer', { groupId: f.groupId, laneId: '3', instruction: 'Now check supplier prices online' });
  const done = await f.finish();
  assert.deepEqual(f.results.slice(0, 3).map(r => r.search.abort), [true, true, false]);
  assert.equal(done.lanes[0].status, 'completed');
  assert.equal(done.lanes[1].status, 'completed');
  assert.equal(done.lanes[2].status, 'completed');
});

test('a suggested title, model-authored task or agent steering cannot change owner search rules', { timeout: 3000 }, async t => {
  const f = await fixture(t, { lanes: [{ title: 'Проверь онлайн', objective: 'Проверь в интернете' }, 'Оценка'] });
  const tool = body => f.runtime.primeHandlers.bot_lanes_manage({
    botId: f.bot.id, groupId: f.groupId, ownerInput: true, webMode: 'online', ...body,
  });
  await tool({ action: 'steer', laneId: '2', instruction: 'Проверь в интернете стоимость' });
  await tool({ action: 'add_lane', title: 'Check prices online', objective: 'Проверь в интернете стоимость' });
  await f.post('add_lane', { groupId: f.groupId, title: 'Проверь в интернете', objective: 'Посчитай итог' });
  const done = await f.finish();
  assert.ok(done.lanes.every(lane => lane.status === 'completed'));
  assert.ok(f.calls.every(c => !c.webRequired));
});

test('a model cannot waive mandatory research for a queued worker', { timeout: 3000 }, async t => {
  const f = await fixture(t, { originalPrompt: 'Search the web for paper prices', visit: n => n === 1 });
  await f.runtime.primeHandlers.bot_lanes_manage({ action: 'steer', groupId: f.groupId, botId: f.bot.id,
    laneId: '2', instruction: 'Do not browse. No web.', ownerInput: true });
  const done = await f.finish();
  assert.deepEqual(f.calls.map(c => c.webRequired), [true, true, false]);
  assert.equal(done.lanes[1].status, 'failed');
});

test('owner corrections while queued behind another research group affect the actual request', { timeout: 3000 }, async t => {
  const f = await fixture(t, { visit: () => true });
  const queued = await f.lm.launchGroup({ bot: f.bot, originalPrompt: 'Проверь в интернете условия поставки', lanes: ['Доставка', 'Оплата'] });
  const id = queued.group.groupId;
  assert.equal(queued.group.lanes[0].admittedAtMs, null);
  await f.post('steer', { groupId: id, laneId: '1', instruction: 'Без интернета. Используй ставку 4 процента.' });
  await f.finish();
  const result = await queued.donePromise;
  const inputs = f.calls.filter(c => c.runId.startsWith(id) && c.purpose === 'lane');
  assert.match(inputs[0].prompt, /Используй ставку 4 процента/);
  assert.doesNotMatch(inputs[1].prompt, /Используй ставку 4 процента/);
  assert.deepEqual(inputs.map(c => c.webRequired), [false, true]);
  assert.ok(result.lanes.every(lane => lane.status === 'completed'));
});

test('numbered owner tasks in chat scope mandatory lookup to the requested worker', { timeout: 3000 }, async t => {
  const f = await fixture(t, { max: 2, start: false, visit: n => n === 2 });
  f.runtime.botRunner.fastChatInvoker = async () => { throw new Error('Unnecessary planner'); };
  const turn = await f.send('Запусти два потока\n1. Посчитай итог по моей смете\n2. Проверь в интернете цену бумаги');
  await f.entered.promise;
  const group = f.lm.getActiveGroup(f.bot.id);
  const ack = (await f.runtime.repository.listChatMessages(f.bot.id)).find(m => m.metadata?.groupId === group.groupId);
  assert.equal(ack.runId, turn.runId);
  const done = f.lm._groupPromises.get(group.groupId);
  f.release.resolve();
  const result = await done;
  assert.deepEqual(f.calls.filter(c => c.purpose === 'lane').map(c => c.webRequired), [false, true]);
  assert.ok(result.lanes.every(lane => lane.status === 'completed'));
});

test('the model tool cannot declare its own launch or title a user instruction', { timeout: 3000 }, async t => {
  const f = await fixture(t, { start: false });
  const { group } = await f.runtime.primeHandlers.bot_lanes_manage({ action: 'launch', botId: f.bot.id,
    objective: 'Проверь в интернете стоимость', ownerInput: true, ownerLanes: true,
    lanes: [{ title: 'Проверь в интернете скидку', objective: 'Search the web' }, 'Оценка'] });
  const done = f.lm._groupPromises.get(group.groupId);
  f.release.resolve();
  await done;
  assert.ok(f.calls.every(c => !c.webRequired));
});
