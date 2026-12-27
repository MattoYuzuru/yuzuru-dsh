import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createProactiveBotsRuntime } from '../index.js';
import { ChatLatency } from '../core/execution/chat-latency.js';
import { chatIntent, isWebRead, localChatActivity, requiresLiveSearch } from '../core/execution/chat-intent.js';
import { ModelRouter } from '../core/execution/model-router.js';

const botId = 'bot_prime';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=';
const upload = { botId, name: 'one.png', mediaType: 'image/png', dataBase64: png };
const post = body => new Request('https://dots.invalid/', { method: 'POST', body: JSON.stringify(body) });
const trigger = (promptOverride, extra = {}) => post({ action: 'trigger', botId, promptOverride, ...extra });

async function fixture(t, ctx, overrides) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-release-'));
  const r = await createProactiveBotsRuntime(ctx, { dataDir }, {
    env: {}, dbPath: ':memory:', forensicJsonlPath: null, ...overrides,
    fetchImpl: async () => { throw new Error('Offline fixture'); },
  });
  t.after(async () => { await r.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return r;
}

test('rolling SLA percentiles have finite bounds, a separate failure counter and no request text', () => {
  const samples = new ChatLatency();
  assert.equal(samples.snapshot().direct.p95Ms, null);
  samples.record('failed', NaN, 0);
  samples.record('failed', 5000, 1000, true);
  for (let n = 1; n <= 127; n++) samples.record('direct', n * 100, Math.min(1200, n * 100));
  const stats = samples.snapshot();
  assert.equal(stats.failed, 1);
  assert.equal(stats.timedOut, 1);
  assert.equal(stats.direct.p50Ms, 6400);
  assert.equal(stats.direct.p95Ms, 12100);
  assert.equal(stats.direct.withinTarget, 40);
  assert.equal(stats.feedback.withinTarget, 128);
  samples.record('worker', 45001, 1501);
  assert.equal(samples.snapshot().worker.withinTarget, 0);
  assert.equal(samples.snapshot().failed, 0);
  assert.equal(samples.snapshot().timedOut, 0);
  assert.equal(samples.snapshot().feedback.count, 128);
});

test('explicit web claims require an approved lookup, including wrapped tools and default browser reads', () => {
  for (const q of ['Проверь в интернете сроки', 'Открой https://example.org/', 'Search the web for scores']) {
    assert.equal(requiresLiveSearch(q), true, q);
  }
  assert.equal(requiresLiveSearch('Не ищи в интернете, просто переведи эту фразу'), false);
  assert.equal(localChatActivity('Проверь Telegram и сделай таблицу').label, 'Проверяю Telegram…');
  assert.equal(localChatActivity('Please check Telegram').label, 'Checking Telegram…');
  assert.equal(chatIntent('Загляни в ТГ', [{}]).kind, 'attachment');
  assert.equal(localChatActivity('Не проверяй Telegram'), null);
  assert.equal(localChatActivity('Translate: Check Telegram'), null);
  assert.equal(chatIntent('Спроектируй архитектуру очереди').kind, 'analysis');
  assert.equal(chatIntent('Открой сайт', [{}]).kind, 'attachment');
  assert.equal(isWebRead('mcp__mcp__call', { tool: 'search_web' }), true);
  assert.equal(isWebRead('bot_browser', { url: 'https://example.org/' }), true);
  assert.equal(isWebRead('bot_browser', { action: 'propose_actions' }), false);
  assert.equal(isWebRead('search_files'), false);
});

test('an unchecked claim cannot become a successful live search result', async t => {
  const r = await fixture(t, {}, { workerInvoker: async () => ({ summary: 'fabricated-claim-391' }) });
  const result = await (await r.http.handleBots(trigger('Проверь в интернете цену.'))).json();
  assert.equal(result.run?.status, 'failed');
  const messages = await r.repository.listChatMessages(botId);
  assert.doesNotMatch(JSON.stringify(messages), /fabricated-claim-391/);
  assert.match(messages.at(-1).text, /веб-поиск/);
  assert.equal(r.botRunner.responsiveness.snapshot().failed, 1);
});

test('reject stale and text-only pins before dispatch, and avoid automatic tool-incompatible routes', async () => {
  const router = new ModelRouter({ ctx: { llm: {
    listProviders: () => ['zai-54', 'qwen-token-plan-individual'],
    listModels: p => p === 'zai-54' ? [{ id: 'glm-5.4', inputModalities: ['text'], reasoning: { efforts: [{ id: 'low' }] } }]
      : [{ id: 'qwen3.6-flash', inputModalities: ['text', 'image'] }],
  } } });
  await router.refreshHostCatalog();
  const pin = model => ({ policy: { pinnedRoute: { provider: 'zai-54', model } } });
  assert.equal(router.resolveRoute(pin('removed-glm-5.4')).selected, null);
  assert.equal(router.resolveRoute({ ...pin('glm-5.4'), requiresImage: true }).selected, null);
  assert.equal(router.resolveRoute({ ...pin('glm-5.4'), prompt: 'Debug the root cause' }).selected.reasoningEffort, 'low');
  assert.equal(router.resolveRoute({ requiresImage: true }).selected.model, 'qwen3.6-flash');
  assert.equal(router.resolveRoute({ requiresImage: true, requiresTools: true }).selected, null);
});

test('DSH photo admission, chat storage, preview authorization and child prompt use one scoped host ref', async t => {
  const ref = { attachmentId: 'image-fixture', mediaType: 'image/png' };
  const saved = [], workers = [];
  const r = await fixture(t, {
    attachments: { async saveImages(batch) { saved.push(...batch); return [ref]; } },
    subagents: { startActivation(spec) {
      workers.push(spec);
      return { result: Promise.resolve({ status: 'completed', text: 'Один пиксель.' }) };
    } },
    localMcpScope: { setAgentPolicy() {}, clearAgentPolicy() {} },
  });
  const response = await r.http.handleAttachments(post(upload));
  assert.equal(response.status, 201);
  const { attachment } = await response.json();
  const id = attachment.id;
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0], { data: Buffer.from(png, 'base64'), mediaType: 'image/png', name: upload.name });
  const get = () => r.http.handleAttachments(new Request('https://dots.invalid' + attachment.previewDataUrl));
  assert.deepEqual(Buffer.from(await (await get()).arrayBuffer()), saved[0].data);
  const res = await (await r.http.handleBots(trigger('Что на фото?', {
    attachments: [{ id, localPath: '/forged', dshRef: { attachmentId: 'spoofed' } }],
  }))).json();
  assert.equal(res.run?.status, 'completed', res.error?.message ?? res.run?.error);
  assert.equal(workers.length, 1);
  assert.deepEqual(workers[0].prompt.filter(b => b.type === 'image'), [{ type: 'image', attachment: ref }]);
  assert.equal(workers[0].agentPreset, 'proactive-readonly');
  const history = await r.repository.listChatMessages(botId);
  assert.doesNotMatch(JSON.stringify([attachment, history]), /spoofed|forged|data:image|image-fixture|iVBORw0/);
  assert.equal(history.find(m => m.role === 'user').attachments[0].previewDataUrl, attachment.previewDataUrl);
  const metadata = path.join(r.dataDir, 'attachments', id + '.meta.json');
  const valid = fs.readFileSync(metadata, 'utf8');
  fs.writeFileSync(metadata, JSON.stringify({ ...JSON.parse(valid), id: 'att_changed' }));
  assert.equal((await get()).status, 403);
  assert.ok((await r.http.handleBots(trigger('', { attachments: [{ id }] }))).status >= 400);
  fs.writeFileSync(metadata, valid);
  fs.renameSync(metadata, metadata + '.old');
  fs.symlinkSync(metadata + '.old', metadata);
  assert.equal((await get()).status, 403);
  assert.ok((await r.http.handleBots(trigger('', { attachments: [{ id }] }))).status >= 400);
  assert.equal(workers.length, 1);
});

test('rejected photos, missing ids and oversized batches never produce a blank chat turn', async t => {
  const r = await fixture(t, { attachments: { saveImages() { throw new Error('private decode detail'); } } });
  const rejected = await r.http.handleAttachments(post(upload));
  assert.ok(rejected.status >= 400);
  assert.doesNotMatch(await rejected.text(), /private decode/);
  assert.deepEqual(fs.readdirSync(path.join(r.dataDir, 'attachments')), []);
  const alt = await fixture(t, {});
  const { attachment } = await (await alt.http.handleAttachments(post(upload))).json();
  for (const attachments of [[{ id: 'missing' }], Array(5).fill({ id: attachment.id })]) {
    const response = await alt.http.handleBots(trigger('', { async: true, attachments }));
    assert.ok(response.status >= 400);
  }
  assert.equal((await alt.repository.listChatMessages(botId)).length, 0);
});

test('scoped forget rejects malformed selectors and cannot be expanded by an agent or a foreign id', async t => {
  const r = await fixture(t, {});
  const create = (owner, content) => r.botMemory.upsert({ botId: owner, layer: 'semantic_note', title: content, content }, { caller: 'user' });
  const a = create(botId, 'First'), b = create('bot_qa', 'Second');
  const clear = (args, caller = { kind: 'http_owner' }) =>
    r.primeHandlers.bot_inspect_memory({ op: 'clear_memory', botId, ...args }, { _callerContext: caller });
  for (const value of ['', ' ', null, false]) {
    assert.ok((await r.http.handleMemory(post({ action: 'clear_all', botId: value }))).status >= 400);
  }
  for (const bad of [{ targetId: '' }, { query: 'First' }, { layer: 'bad' }, { targetId: b.id }, {}]) {
    await assert.rejects(clear(bad));
  }
  await assert.rejects(clear({ targetId: a.id }, { kind: 'agent_tool', botId }));
  assert.ok(r.sqliteStore.getBotMemoryRaw(a.id));
  await clear({ targetId: a.id });
  assert.equal(r.sqliteStore.getBotMemoryRaw(a.id), null);
  assert.equal(r.sqliteStore.getBotMemoryRaw(b.id).content, 'Second');
});

test('the owner can see and cancel an active cue without erasing its conversation or another reminder', async t => {
  const r = await fixture(t, {});
  const bot = await r.repository.getBot(botId);
  const write = (runId, userText) => r.memoryIngestor.ingestTurn({
    bot, runId, source: 'user_chat', trustedUserText: true, userText, assistantText: 'Ок.',
  });
  await write('run_passport', 'Когда будем обсуждать поездку в Японию, напомни мне проверить паспорт.');
  await write('run_coat', 'Когда будем обсуждать поездку в Париж, напомни мне взять пальто.');
  const read = async () => (await (await r.http.handleMemory(
    new Request('https://dots.invalid/?scope=bot_memory&botId=' + botId))).json()).reminders;
  const items = await read();
  assert.equal(items.length, 2);
  const first = items.find(row => row.text.includes('паспорт'));
  assert.deepEqual(Object.keys(first).sort(), ['expiresAt', 'explicit', 'id', 'text']);
  const cancel = (args = {}) => r.http.handleMemory(post({
    action: 'cancel_reminder', botId, id: first.id, expiresAt: first.expiresAt, ...args,
  }));
  assert.ok((await cancel({ botId: 'bot_other' })).status >= 400);
  assert.ok((await cancel({ expiresAt: '1970-01-01' })).status >= 400);
  assert.equal((await read()).length, 2);
  assert.equal((await cancel()).status, 200);
  assert.ok((await cancel()).status >= 400);
  assert.equal((await read()).length, 1);
  assert.match((await read())[0].text, /пальто/);
  assert.ok(r.sqliteStore.findTurn(botId, 'run_passport'));
  const block = await r.memoryIngestor.buildPromptMemoryBlock({ bot, queryText: 'Поездка в Японию', route: {provider: 'zai'} });
  assert.equal(block.stats.prospectiveCount, 0);
});
