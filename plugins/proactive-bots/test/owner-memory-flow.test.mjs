import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';

const botId = 'bot_prime';
const save = 'Запомни: мой абонемент Лира — серебряный.';
const birch = 'Remember that my Birch pass is Amber.';
const update = 'Поправка: мой абонемент Лира — золотой.';
const withdraw = 'Мой абонемент Лира больше не действует.';
const trip = 'Напомни, когда снова заговорим о поездке, проверить паспорт.';
const question = 'Какой сейчас мой абонемент Лира?';

async function setup(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-local-memory-http-'));
  let rt;
  const unexpected = [];
  const fail = async () => { unexpected.push('network or worker'); throw new Error('offline'); };
  const open = async () => {
    await rt?.dispose();
    rt = await createProactiveBotsRuntime({}, { dataDir }, {
      env: {}, dbPath: join(dataDir, 'memory.sqlite'), forensicJsonlPath: null,
      fetchImpl: fail, workerInvoker: fail,
    });
    for (const method of ['reserveSpend', 'settleSpend', 'recordSpend']) {
      t.mock.method(rt.cashGuard, method, () => { unexpected.push(method); throw new Error('unused'); });
    }
  };
  t.after(async () => {
    await rt?.dispose();
    await rm(dataDir, { recursive: true, force: true });
    assert.deepEqual(unexpected, []);
  });
  await open();
  async function post(data) {
    const response = await rt.http.handleBots(new Request('https://dots.invalid/api/proactive-bots/bots', {
      method: 'POST', body: JSON.stringify({ botId, ...data }),
    }));
    assert.equal(response.status, 200);
    return response.json();
  }
  async function ask(promptOverride, success = true) {
    const { run, chatMessage } = await post({ action: 'trigger', promptOverride });
    assert.equal(run.status, success ? 'completed' : 'failed');
    assert.equal(chatMessage.runId, run.id);
    assert.equal(chatMessage.metadata.route, 'local');
    assert.equal(chatMessage.metadata.localOnly, true);
    for (const key of ['totalTokensIn', 'totalTokensOut', 'totalUsd', 'toolCallCount']) assert.equal(run.metrics[key], 0);
    const rows = (await rt.repository.listChatMessages(botId)).filter(row => row.runId === run.id);
    assert.equal(rows.filter(row => row.role === 'user' && row.text === promptOverride).length, 1);
    assert.equal(rows.filter(row => row.role === 'assistant' && row.text === chatMessage.text).length, 1);
    assert.doesNotMatch(JSON.stringify(run), /Лира|Birch|паспорт|золотой|Amber/);
    return chatMessage.text;
  }
  async function recall(queryText = question) {
    const result = await rt.memoryIngestor.buildPromptMemoryBlock({
      bot: await rt.repository.getBot(botId), queryText, route: { provider: 'hosted', model: 'not-called' },
    });
    return result.markdown;
  }
  return { ask, post, open, recall, get runtime() { return rt; } };
}

test('updated budget and restart preserve independent saved facts and a topic reminder through owner HTTP', async t => {
  const f = await setup(t);
  const bot = await f.runtime.repository.getBot(botId);
  const changed = await f.post({ action: 'update', expectedRevision: bot.revision, patch: { budgets: { maxTokensPerRun: 1024 } } });
  assert.equal(changed.manifest.governance.budgets.maxTokensPerRun, 1024);
  assert.match(await f.ask(save), /Сохранил и проверил/u);
  assert.match(await f.ask(birch), /Saved and verified/u);
  assert.match(await f.ask(trip), /паспорт/u);
  await f.open();
  assert.match(await f.recall(), /серебряный/u);
  assert.match(await f.recall('What is my current Birch pass?'), /Amber/u);
  assert.match(await f.ask(update), /Сохранил и проверил/u);
  assert.doesNotMatch(await f.recall(), /серебряный/u);
  assert.match(await f.recall(), /золотой/u);
  assert.match(await f.ask(withdraw), /недействующую/u);
  await f.open();
  const current = await f.recall();
  assert.doesNotMatch(current, /золотой|серебряный/u);
  assert.match(current, /больше не действует/u);
  assert.match(await f.recall('What is my current Birch pass?'), /Amber/u);
  assert.match(await f.ask('Отмени напоминание о поездке.'), /^Отменил напоминание/u);
});

test('owner chat cannot confirm a saved fact after its write policy is disabled', async t => {
  const f = await setup(t);
  const bot = await f.runtime.repository.getBot(botId);
  await f.runtime.repository.saveBot({ ...bot, memoryScope: { ...bot.memoryScope, lifeGraphWritePolicy: 'disabled' } });
  assert.doesNotMatch(await f.ask(save, false), /Сохранил|серебряный/u);
  assert.deepEqual(f.runtime.sqliteStore.listEdgesRaw(), []);
  await f.open();
  assert.equal(await f.recall(), '');
});

test('unapplied memory requests are not promoted to current facts through short chat history', async t => {
  const f = await setup(t);
  const recent = async () => (await f.runtime.repository.listChatMessages(botId)).filter(row => row.role === 'user');
  const held = async row => f.runtime.memoryIngestor.isHistorySuppressed(botId, row.runId);
  assert.match(await f.ask(update), /Ничего не изменил/u);
  const [unapplied] = await recent();
  assert.ok(await held(unapplied));
  assert.equal(await f.recall(), '');
  assert.match(await f.ask(save), /Сохранил/u);
  const accepted = (await recent()).find(row => row.text === save);
  assert.equal(await held(accepted), false);
  const different = 'Запомни: мой абонемент Лира — бронзовый.';
  assert.match(await f.ask(different), /другое значение/u);
  assert.equal((await recent()).length, 3);
  const refused = (await recent()).find(row => row.text === different);
  await f.open();
  assert.ok(await held(refused));
  assert.ok(await held(unapplied));
  assert.equal(await held(accepted), false);
  assert.match(await f.recall(), /серебряный/u);
  assert.doesNotMatch(await f.recall(), /бронзовый|золотой/u);
});
