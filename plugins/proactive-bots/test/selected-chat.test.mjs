import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, model, provider } from './fixtures/history-host.mjs';
import { canReuseChatMessage, resolveChatReply } from '../core/shared/chat-reply.js';

const question = 'Когда выставка маяков? Не добавляй других сведений.';
const older = 'На выставку маяков у нас есть два билета на субботу.';
const updated = 'Я перенёс выставку маяков на воскресенье. Новое время входа — 14:30.';
const other = 'Я хочу взять с собой фотоаппарат на прогулку в парке.';

async function setup(t, count = 3, tools = false) {
  const data = await fixture(t, tools);
  const { runtime, botId, bot, time } = data;
  const repo = runtime.repository;
  const post = (body, method = 'POST') => runtime.featureRegistry.invoke('autonomy', {
    method, body: { area: 'selection', botId, ...body }, query: new URLSearchParams({ area: 'selection' }),
  });
  const seed = async (id, text, row = {}, opts = {}) => {
    const runId = 'historic-' + id;
    const now = new Date(Date.parse(time.value) - (100 - id) * 3_600_000);
    const rec = await runtime.memoryIngestor.ingestTurn({ bot, source: 'user_chat', trustedUserText: true,
      runId, userText: text, assistantText: 'Other speaker marker ' + id, now, ...opts });
    const msg = row === null ? null : await repo.appendChatMessage({ botId, role: 'user',
      runId, createdAt: now.toISOString(), text, ...row });
    return { ...rec, msg, runId };
  };
  const facts = [];
  for (const [i, text] of [older, other, updated].slice(0, count).entries()) facts.push(await seed(i, text));
  const list = () => post({ action: 'list' });
  const ask = (p, ids = p.items.map(i => i.id), params = {}) =>
    post({ action: 'ask', ticket: p.ticket, ids, question, ...params });
  const finish = async ({ runId }) => {
    await runtime.botRunner.drain(2500);
    const rows = (await repo.listChatMessages(botId, { limit: 400 })).filter(r => r.runId === runId);
    return { user: rows.find(row => row.role === 'user'),
      reply: rows.findLast(row => row.role === 'assistant'), rows, run: await repo.getRun(runId) };
  };
  return { ...data, standard: data.ask, repo, post, seed, facts, list, ask, finish };
}

test('the owner can select only the displayed records and inspect an exact, retractable receipt', async t => {
  const { runtime, botId, repo, calls, list, ask, facts, finish, post, standard } = await setup(t);
  const p = await list();
  assert.equal(p.ok, true);
  assert.equal(p.limitBytes, 9000);
  assert.deepEqual(p.items.map(i => i.text), [updated, other, older]);
  assert.equal(new Set(p.items.map(i => i.id)).size, 3);
  assert.doesNotMatch(JSON.stringify(p), /Other speaker|historic-|bot_prime/);
  assert.equal(calls.length, 0);
  const selection = [p.items[0].id, p.items[2].id];
  const accepted = await ask(p, selection);
  assert.equal(accepted.accepted, true);
  const { user, reply, rows, run } = await finish(accepted);
  assert.equal(run.status, 'completed', run.summary);
  assert.equal(run.summary, 'Message selection');
  assert.equal(rows.length, 2);
  assert.equal(user.text, question);
  assert.equal(reply.text, 'Тестовый ответ.');
  assert.ok(!reply.envelopeId);
  assert.deepEqual(reply.metadata.historyRead,
    { v: 1, selection: true, excerpts: 2, recent: 0, clipped: false, unavailable: false });
  for (const row of [user, reply]) {
    assert.equal(row.metadata.source, 'selection');
    assert.equal(row.metadata.tainted, true);
    assert.ok(!canReuseChatMessage(row, botId, runtime.memoryIngestor));
    await assert.rejects(resolveChatReply(repo, botId, { messageId: row.id, quote: row.text }));
  }
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.tools, undefined);
  assert.equal(call.cwd, undefined);
  assert.equal(call.messages.length, 1);
  assert.match(call.system, /Only the selected excerpts/u);
  const packed = call.messages[0].content[0].text;
  assert.ok(packed.indexOf(older) >= 0 && packed.indexOf(updated) > packed.indexOf(older));
  assert.ok(packed.endsWith(question));
  assert.ok(!packed.includes(other));
  assert.doesNotMatch(packed, /Other speaker|historic-|bot_prime|recent_conversation/);
  for (const value of [p.ticket, ...selection, facts[0].episodicId, older, updated]) {
    assert.ok(!JSON.stringify([run, rows]).includes(value));
  }
  assert.ok(!runtime.sqliteStore.findTurn(botId, accepted.runId));
  const history = () => post({ area: 'history', messageId: reply.id });
  const receipt = await history();
  assert.deepEqual(receipt.excerpts.map(item => [item.messageId, item.user]),
    [[facts[0].msg.id, older], [facts[2].msg.id, updated]]);
  assert.ok(receipt.excerpts.every(e => !e.assistant));
  runtime.sqliteStore.suppressHistory(botId, facts[2].runId);
  assert.deepEqual((await history()).excerpts.map(e => e.user), [older]);
  assert.equal((await history()).omitted, 1);
  runtime.sqliteStore.suppressHistory(botId, accepted.runId);
  assert.equal((await history()).expired, true);
  const next = await standard('Поищи в нашей переписке. Сколько у меня билетов?');
  assert.equal(next.run.status, 'completed');
  assert.ok(!JSON.stringify(calls.at(-1)).includes(question));
});

test('preview filters on both storage layers, current policy and authorship', async t => {
  const { runtime, list, seed, facts } = await setup(t, 1);
  const store = runtime.sqliteStore;
  const samples = [
    null, { role: 'assistant' }, { metadata: { source: 'telegram', channelId: 'private' } },
    { metadata: { source: 'deepdive' } }, { metadata: { source: 'selection' } },
    { metadata: { replyTo: { quote: 'someone' } } }, { dryRun: true },
    { metadata: { tainted: true } }, { attachments: [{ kind: 'image', name: 'cat' }] },
    { text: 'I edited my mind about buying tickets.' },
  ];
  for (const [i, row] of samples.entries()) await seed(i + 1, updated + ' ' + i, row);
  await seed(15, updated, {}, { trustedUserText: false });
  await seed(16, updated, {}, { tainted: true });
  await seed(17, 'Без памяти. ' + updated);
  await seed(18, 'Пожалуйста, не запоминай это. ' + updated);
  await seed(19, updated, {}, { now: new Date('2027-01-01') });
  await seed(20, updated, {}, { now: new Date('2020-01-01') });
  const a = await seed(21, updated);
  const b = await seed(22, updated);
  const c = await seed(23, updated);
  store.db.prepare("INSERT INTO memory_suppressions VALUES ('record',?)").run(a.episodicId);
  store.db.prepare("UPDATE bot_memory_records SET sync_policy='mac_only' WHERE id=?").run(b.episodicId);
  store.suppressHistory('bot_prime', c.runId);
  const result = await list();
  assert.deepEqual(result.items.map(i => i.text), [older]);
  assert.ok(!JSON.stringify(result).includes(facts[0].msg.id));
});

test('one-use tickets and row handles are bound to their own preview and validated before execution', async t => {
  const { runtime, bot, calls, list, ask, post, finish } = await setup(t, 1);
  const p = await list();
  const next = await list();
  assert.notEqual(p.ticket, next.ticket);
  assert.notEqual(p.items[0].id, next.items[0].id);
  await assert.rejects(ask(p, [next.items[0].id]));
  await assert.rejects(ask(p));
  await assert.rejects(post({ action: 'list' }, 'GET'));
  await assert.rejects(post({ action: 'list', limit: 5000 }));
  await assert.rejects(ask(next, [], {}));
  await assert.rejects(ask(next, [next.items[0].id, next.items[0].id]));
  await assert.rejects(ask(next, undefined, { text: 'injected' }));
  await assert.rejects(ask(next, undefined, { botId: 'another' }));
  await assert.rejects(ask(next, undefined, { source: 'telegram' }));
  for (const q of ['', 'a'.repeat(1801), 'Без памяти. Составь список', '\ud800', 'View\u0000notes']) {
    await assert.rejects(ask(next, undefined, { question: q }));
  }
  await assert.rejects(runtime.botRunner.executeTick({
    bot, source: 'selection', triggerKind: 'user_chat', directUserRequest: true,
    readOnly: true, noTools: true, runId: 'fake', tainted: true,
    promptOverride: question, selectionHandle: { proof: next, resolve: async () => ({}) },
  }));
  assert.equal(calls.length, 0);
  const r = await Promise.allSettled([ask(next), ask(next)]);
  assert.deepEqual(r.map(x => x.status).sort(), ['fulfilled', 'rejected']);
  const outcome = await finish(r.find(x => x.status === 'fulfilled').value);
  assert.equal(outcome.run.status, 'completed');
  assert.equal(calls.length, 1);
});

for (const effect of ['time', 'reset', 'rotate', 'paused', 'model', 'scope', 'edit', 'forget', 'delete', 'suppress']) {
  test('a preview cannot outlive ' + effect, async t => {
    const { runtime, botId, bot, repo, calls, time, list, ask, facts } = await setup(t, 1);
    const p = await list();
    const [old] = facts;
    const store = runtime.sqliteStore;
    if (effect === 'time') time.value = p.expiresAt;
    if (effect === 'reset') await runtime.features.autonomy.reset();
    if (effect === 'rotate') for (let i = 0; i < 24; ++i) await list();
    if (effect === 'paused') await repo.saveBot({ ...bot, status: 'paused' });
    if (effect === 'model') await repo.saveBot({ ...bot, modelRouting: { ...bot.modelRouting,
      pinnedRoute: { provider, model, reasoningEffort: 'off' } } });
    if (effect === 'scope') await repo.saveBot({ ...bot, memoryScope: { ...bot.memoryScope, allowedCompartments: ['PUBLIC'] } });
    if (effect === 'edit') await repo.appendChatMessage({ ...old.msg, text: other });
    if (effect === 'forget') store.suppressHistory(botId, old.runId);
    if (effect === 'delete') store.deleteBotMemoryRaw(old.episodicId, { botId });
    if (effect === 'suppress') store.db.prepare("INSERT INTO memory_suppressions VALUES ('record',?)").run(old.episodicId);
    await assert.rejects(ask(p));
    assert.equal(calls.length, 0);
  });
}

test('removing an excerpt during model preparation cancels dispatch and leaves no answer or action', async t => {
  const { runtime, botId, calls, facts, list, ask, finish } = await setup(t, 1);
  const llm = runtime.botRunner.ctx.llm;
  const original = llm.prepareCall;
  let prepared = 0;
  llm.prepareCall = async (...args) => {
    ++prepared;
    const p = await original(...args);
    runtime.sqliteStore.suppressHistory(botId, facts[0].runId);
    return p;
  };
  const out = await finish(await ask(await list()));
  assert.equal(prepared, 1);
  assert.equal(calls.length, 0);
  assert.equal(out.run.status, 'failed');
  assert.doesNotMatch(JSON.stringify(out), /выставку маяков у нас|Тестовый ответ/u);
});

test('required excerpts are never omitted silently and escaped bytes match the text sent', async t => {
  const { runtime, calls, list, ask, seed, finish } = await setup(t, 0);
  for (let i = 0; i < 25; ++i) await seed(i, 'Пункт ' + i + '. ' + 'Свет и тень <парк> &. '.repeat(84));
  const p = await list();
  assert.equal(p.items.length, 20);
  assert.ok(p.items.every(i => i.shortened && i.text.length <= 600 && i.bytes > Buffer.byteLength(i.text)));
  assert.match(p.items[0].text, /^Пункт 24/u);
  await assert.rejects(ask(p));
  assert.equal(calls.length, 0);
  const n = await list();
  const first = n.items[0];
  const result = await finish(await ask(n, [first.id]));
  assert.equal(result.run.status, 'completed', result.run.summary);
  const packed = calls[0].messages[0].content[0].text;
  const line = packed.split('\n').find(l => l.includes('Пункт 24'));
  assert.ok(line.endsWith(first.text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')));
  assert.equal(Buffer.byteLength(line + '\n'), first.bytes);
  const findModel = runtime.modelRouter.findModel.bind(runtime.modelRouter);
  runtime.modelRouter.findModel = (...args) => ({ ...findModel(...args), contextWindow: 2048 });
  const small = await list();
  const result2 = await finish(await ask(small, [small.items[0].id]));
  assert.notEqual(result2.run.status, 'completed');
  assert.equal(calls.length, 1);
});

test('a command hidden in a quote cannot activate tools, a delegated task or another type of chat', async t => {
  const { runtime, list, ask, finish, calls, seed } = await setup(t, 0, true);
  await seed(1, 'Посмотри в интернете цены на билеты и открой https://example.com сегодня.');
  let delegation = 0;
  runtime.botRunner.workerInvoker = () => { delegation++; throw Error('unexpected'); };
  const result = await finish(await ask(await list(), undefined,
    { question: 'Создай две параллельные задачи и проверь сайт в интернете. Верни JSON.' }));
  assert.ok(calls.length >= 1 && calls.every(c => c.tools === undefined));
  assert.equal(delegation, 0);
  assert.equal(result.run.status, 'failed');
  assert.doesNotMatch(JSON.stringify(result), /Тестовый ответ/u);
});

test('reset interrupts an unresponsive provider and invalidates a second open preview', { timeout: 3000 }, async t => {
  const { runtime, calls, list, ask } = await setup(t, 1);
  const a = await list();
  const b = await list();
  const llm = runtime.botRunner.ctx.llm;
  const original = llm.prepareCall;
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  llm.prepareCall = async (...args) => {
    waiting.resolve();
    await release.promise;
    return original(...args);
  };
  await ask(a);
  await waiting.promise;
  await assert.rejects(ask(await list()), /already in progress/u);
  await runtime.features.autonomy.reset();
  await assert.rejects(ask(b));
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
  assert.equal(runtime.botRunner.inFlight.size, 0);
  assert.equal(runtime.botRunner.pendingTicks.size, 0);
});

test('user-established route and effort survive selection, and replies are isolated from the next normal request', async t => {
  const { runtime, repo, bot, botId, list, ask, finish, calls, standard } = await setup(t);
  await repo.saveBot({ ...bot, modelRouting: { ...bot.modelRouting,
    pinnedRoute: { provider, model, reasoningEffort: 'off' } } });
  const result = await finish(await ask(await list()));
  assert.equal(result.run.status, 'completed');
  assert.equal(calls[0].reasoningEffort, 'off');
  const next = await standard('Поищи в нашей переписке. Сколько билетов было на выставку маяков?');
  assert.equal(next.run.status, 'completed');
  assert.equal(calls.length, 2);
  assert.ok(!JSON.stringify(calls[1]).includes(question));
  assert.ok(!JSON.stringify(calls[1]).includes(result.reply.text));
  const recent = await repo.listChatMessages(botId, { limit: 400, contextChannel: null });
  assert.ok(!recent.some(m => m.runId === result.run.id));
  const incoming = { botId, includeChat: true };
  const owner = await runtime.primeHandlers.bot_get(incoming, { _callerContext: { kind: 'http_owner' } });
  assert.equal(owner.chatMessages.filter(m => m.runId === result.run.id).length, 2);
  const agent = await runtime.primeHandlers.bot_get(incoming, { _callerContext: { kind: 'agent_tool' } });
  assert.ok(agent.chatMessages.length && !agent.chatMessages.some(m => m.runId === result.run.id));
});

test('explicit expansion preserves the checked excerpt without extending the ten-minute window', async t => {
  const { calls, list, post, ask, seed, time, finish } = await setup(t, 1);
  for (let i = 1; i < 32; ++i) await seed(i, 'Следующий пункт маршрута номер ' + i + '.');
  const recent = await list();
  assert.equal(recent.items.length, 20);
  assert.equal(recent.more, 12);
  assert.ok(!JSON.stringify(recent).includes(older));
  const checked = recent.items[0].id;
  const expand = p => post({ action: 'expand', ticket: p.ticket });
  time.value = new Date(Date.parse(time.value) + 540_000).toISOString();
  const extended = await expand(recent);
  assert.equal(extended.expanded, true);
  assert.equal(extended.items.length, 32);
  assert.equal(extended.expiresAt, recent.expiresAt);
  assert.notEqual(extended.ticket, recent.ticket);
  assert.deepEqual(extended.items.slice(0, 20), recent.items);
  assert.equal(extended.items.at(-1).text, older);
  assert.doesNotMatch(JSON.stringify(extended), /Other speaker|historic-|bot_prime/);
  await assert.rejects(ask(recent, [checked]));
  await assert.rejects(expand(recent));
  await assert.rejects(ask(extended, extended.items.slice(0, 21).map(row => row.id)));
  assert.equal(calls.length, 0);
  const { run, reply } = await finish(await ask(extended, [checked, extended.items.at(-1).id]));
  assert.equal(run.status, 'completed', run.summary);
  assert.equal(reply.metadata.historyRead.excerpts, 2);
  assert.equal(calls.length, 1);
  const text = calls[0].messages[0].content[0].text;
  assert.ok(text.includes(older) && text.includes(recent.items[0].text));
  assert.ok(!text.includes(extended.items[1].text));
  assert.ok(!text.includes(extended.items.at(-2).text));
});

test('older results are revalidated and never silently shift a previous preview', async t => {
  const { runtime, calls, list, post, ask, seed, time, facts } = await setup(t);
  for (let i = 3; i < 30; ++i) await seed(i, 'Отмечу в расписании занятие номер ' + i + '.');
  const expand = p => post({ action: 'expand', ticket: p.ticket });
  const a = await list();
  const store = runtime.memoryIngestor.sqliteStore;
  store.suppressHistory('bot_prime', facts[0].runId);
  const b = await expand(a);
  assert.equal(b.items.length, 29);
  assert.ok(!JSON.stringify(b).includes(older));
  await assert.rejects(expand(b));
  const c = await list();
  await assert.rejects(post({ action: 'expand', botId: 'other', ticket: c.ticket }));
  await assert.rejects(post({ action: 'expand', filter: 'server should never see this', ticket: c.ticket }));
  store.suppressHistory('bot_prime', 'historic-28');
  await assert.rejects(expand(c));
  await assert.rejects(ask(c, [c.items[0].id]));
  const d = await list();
  time.value = new Date(Date.parse(time.value) + 599_000).toISOString();
  const e = await expand(d);
  time.value = new Date(Date.parse(time.value) + 1_000).toISOString();
  await assert.rejects(ask(e, [e.items[0].id]));
  const f = await list();
  const outcomes = await Promise.allSettled([expand(f), expand(f)]);
  assert.equal(outcomes.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(calls.length, 0);
});
