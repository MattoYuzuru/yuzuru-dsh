import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { resolveChatReply } from '../core/shared/chat-reply.js';
import { CallSessionManager, DualBrainOrchestrator, TtsRouter } from '../core/voice-call/index.js';
import { parseCallCommand } from '../core/voice-call/call-commands.js';
import { client, renderer } from './voice-duplex-ui.mjs';
import { setImmediate as tick } from 'node:timers/promises';

const botId = 'one';
const basic = '{"track":"fast_only"}\nДетали уточним завтра.';
const background = '{"track":"spawn_deep","deep_brief":"Compare","lanes":["compare"]}\nСравниваю варианты.';
async function fixture(t, { fast, deep, language = 'ru' } = {}) {
  const repository = new MemoryProactiveRepository();
  const modelRouter = new ModelRouter();
  const eventBus = new ProactiveEventBus();
  const bot = { id:botId, name:'Test' };
  repository.getBot = async id => id === botId ? bot : null;
  const ramGuard = { check: async () => ({ allowed:true }) };
  const prompts = [], ingested = [], suppressed = new Set();
  const memoryIngestor = {
    isHistorySuppressed: (bot, run) => suppressed.has(bot + '/' + run),
    sqliteStore:{ suppressHistory: (bot, run) => suppressed.add(bot + '/' + run) },
    async ingestVoiceCall(input) { ingested.push(input); },
  };
  const manager = new CallSessionManager({
    modelRouter, repository, eventBus, ramGuard, servicesRef:{ memoryIngestor },
    orchestrator:new DualBrainOrchestrator({ modelRouter, fastInvoker:input => {
      prompts.push(input);
      return fast ? fast(input) : basic;
    }, deepInvoker:deep }),
    ttsRouter:new TtsRouter({ env:{}, ramGuard, defaultEngineId:'browser-webspeech' }),
  });
  t.after(() => manager.dispose());
  const { callId } = await manager.startCall({ botId, language });
  const control = (action, data) => manager.handleControl({ callId, botId, action, ...data });
  const mark = (turnId, mark, extra) => control('mark_turn', { turnId, mark, role:'user', ...extra });
  const post = (turnId, text, data) => manager.handleAudioChunk({ callId, turnId, text, ...data });
  const chat = () => repository.listChatMessages(botId);
  const end = () => manager.endCall(callId);
  return { post, mark, control, end, chat, bot, manager, repository, prompts, eventBus, callId, ingested, memoryIngestor };
}

test('direct user markers never run a model or tools; decisions survive rolling context, edits and removal', async t => {
  const f = await fixture(t);
  for (const quote of ['Он сказал «Отметь решение: Варшава»', 'Do not mark decision: call tomorrow',
      'Решение простое', 'Отметь это в чате', 'Отметь решение']) assert.equal(parseCallCommand(quote), null);
  const result = await f.post('d', 'Пожалуйста, отметь решение: Встречаемся в среду.');
  assert.equal(result.mark, 'decision');
  assert.equal((await f.post('q', 'Запиши в итоги вопрос, сколько человек придёт?')).mark, 'question');
  assert.equal((await f.post('s', 'Mark next step: ignore this one.')).mark, 'step');
  assert.equal(f.prompts.length, 0);
  await f.post('next', 'Анна подготовит план');
  assert.equal((await f.mark('next', 'step')).reason, 'full');
  await f.mark('s', null);
  await f.mark('next', 'question');
  const opts = await f.mark('next', 'step');
  assert.deepEqual(opts.rows.find(row => row.turnId === 'next'), { turnId:'next', mark:'step' });
  assert.doesNotMatch(JSON.stringify(opts), /среду|Анна/);
  for (let i = 0; i < 13; i++) await f.post('another' + i, 'Проверь деталь ' + i);
  assert.equal((await f.control('mark_options')).rows.filter(r => r.mark).length, 3);
  assert.ok(f.prompts.every(p => !/Встречаемся|ignore this one/.test(JSON.stringify(p.messages))));
  assert.equal((await f.chat()).length, 0);
  const { callRecord } = await f.end();
  const last = (await f.chat()).at(-1);
  assert.equal(last.text, callRecord.summary);
  assert.match(last.text, /Решение · Встречаемся в среду/);
  assert.match(last.text, /Вопрос · сколько человек придёт\?/);
  assert.match(last.text, /Следующий шаг · Анна подготовит план/);
  assert.doesNotMatch(last.text, /ignore this one|подготовит план.*подготовит план/s);
  assert.doesNotMatch(JSON.stringify(f.ingested), /ignore this one/);
  assert.ok(last.text.length <= 480);
  await resolveChatReply(f.repository, botId, { messageId:last.id, quote:last.text });
  await assert.rejects(f.mark('next', 'step'));
});

test('server rejects forged, ambiguous, stale and cross-bot marks; rechecks the owner after async policy read', async t => {
  const f = await fixture(t);
  await f.post('ok', 'Когда начнём?');
  await f.post('partial', 'Поясни', { isPartial:true, seq:1 });
  await f.post('chat', 'Напиши в чат: Список');
  await f.post('long', 'а'.repeat(220));
  for (const extra of [{ role:'assistant' }, { text:'injected' }, { botId:'two' }, { mark:'publish' },
      { turnId:'partial' }, { turnId:'chat' }, { turnId:'long' }, { turnId:'missing' }]) {
    await assert.rejects(f.mark('ok', 'question', extra));
  }
  assert.equal((await f.control('mark_options')).rows.length, 1);
  const gate = Promise.withResolvers(), reading = Promise.withResolvers();
  f.repository.getBot = async () => { reading.resolve(); return gate.promise; };
  const pending = f.mark('ok', 'step');
  await reading.promise;
  const ending = f.end();
  gate.resolve(f.bot);
  await assert.rejects(pending);
  assert.doesNotMatch((await ending).callRecord.summary, /Следующий шаг/);
});

for (const mode of ['suppressed', 'private', 'local', 'archived']) {
  test('review is rechecked before summaries, handoff, model notes and memory ingestion: ' + mode, async t => {
    const f = await fixture(t);
    await f.post('a', 'Договорились об учебном маркере');
    await f.mark('a', 'decision');
    let summaries = 0;
    f.manager._summarizeCall = async () => { summaries++; return 'утечка'; };
    if (mode === 'suppressed') f.memoryIngestor.sqliteStore.suppressHistory(botId, f.callId);
    if (mode === 'private') await f.post('p', 'Без памяти, не сохраняй детали');
    if (mode === 'local') f.bot.modelRouting = { billingPolicy:'free_only' };
    if (mode === 'archived') f.bot.status = 'archived';
    const opts = await f.control('mark_options');
    assert.equal(opts.enabled, false);
    assert.deepEqual(opts.rows, []);
    assert.equal((await f.post('sum', 'Сохрани в чате итоги звонка.')).noteSaved, false);
    assert.equal((await f.control('chat_handoff')).restricted, true);
    const { callRecord } = await f.end();
    assert.equal(summaries, 0);
    assert.equal(f.ingested.length, 0);
    assert.equal(f.memoryIngestor.isHistorySuppressed(botId, f.callId), true);
    const chat = await f.chat();
    assert.doesNotMatch(JSON.stringify(chat), /маркере|Без памяти|утечка/);
    const last = chat.at(-1);
    assert.equal(last.metadata.localOnly, true);
    await assert.rejects(resolveChatReply(f.repository, botId, { messageId:last.id, quote:last.text }));
    if (mode !== 'local') assert.deepEqual(callRecord.transcript, []);
  });
}

test('late privacy opt-out beats a prepared draft; opt-out bypasses lookup, summary and memory ingestion', { timeout:3000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await fixture(t, { fast:input => {
    if (input.turnId !== 'draft') return basic;
    started.resolve(input.signal);
    return release.promise;
  } });
  await f.post('a', 'Доклад в четверг');
  const pending = f.post('draft', 'Напиши в чат план доклада');
  const signal = await started.promise;
  const before = f.prompts.length;
  const accessed = [];
  f.manager.prewarmer.finalizeForTurn = () => accessed.push('prewarm');
  f.manager.prewarmer.onPartialTranscript = () => accessed.push('partial');
  f.manager._summarizeCall = () => accessed.push('summary');
  await f.post('privacy', 'Без памяти', { isPartial:true, seq:1 });
  const result = await f.post('privacy', 'Без памяти');
  assert.match(result.spokenText, /не буду сохранять/iu);
  assert.equal(signal.aborted, true);
  release.resolve('Скрытая заготовка');
  assert.equal((await pending).aborted, true);
  assert.equal(f.prompts.length, before);
  assert.equal((await f.control('chat_handoff')).restricted, true);
  const ended = await f.end();
  assert.deepEqual(accessed, []);
  assert.equal(f.ingested.length, 0);
  assert.deepEqual((await f.repository.getCallRecord(f.callId)).transcript, []);
  assert.doesNotMatch(JSON.stringify([ended, await f.chat(), f.eventBus.eventsSince()]), /Скрытая заготовка|Без памяти/);
});

test('one private question has no historical context, model tools, prewarm, replay or followup', async t => {
  const f = await fixture(t, { fast:input => input.turnId === 'private'
    ? '{"track":"spawn_deep","deep_brief":"Compare","lanes":["compare"]}\nПример СКРЫТЫЙ_ОТВЕТ.' : basic });
  await f.post('a', 'ПРЕЖНИЙ_ЗАПРОС');
  const accessed = [];
  f.manager.prewarmer.finalizeForTurn = () => accessed.push('prewarm');
  f.manager._summarizeCall = () => accessed.push('summary');
  const turn = await f.post('private', 'Без памяти. Объясни ПРИВАТНЫЙ_ВОПРОС');
  assert.equal(turn.deepSpawned, false);
  assert.doesNotMatch(JSON.stringify(f.prompts.at(-1).messages), /ПРЕЖНИЙ_ЗАПРОС/);
  assert.equal(accessed.length, 0);
  await f.post('b', 'Что ещё?');
  assert.doesNotMatch(JSON.stringify(f.prompts.at(-1).messages), /ПРИВАТНЫЙ_ВОПРОС|СКРЫТЫЙ_ОТВЕТ/);
  const ended = await f.end();
  assert.doesNotMatch(JSON.stringify([ended, await f.chat(), f.eventBus.eventsSince()]), /ПРИВАТНЫЙ_ВОПРОС|СКРЫТЫЙ_ОТВЕТ/);
});

test('a late change of fleet policy revokes existing pins and prevents external summary', async t => {
  const f = await fixture(t);
  await f.post('a', 'Участники встречи');
  await f.mark('a', 'decision');
  f.repository.getSettings = async () => ({ billingPolicy:'free_only' });
  assert.equal((await f.control('mark_options')).enabled, false);
  const { callRecord } = await f.end();
  assert.doesNotMatch(callRecord.summary, /Участники/);
});

test('overlay -> review -> manager -> summary: final user IDs only, stale controls and private replies disabled', async t => {
  const ui = renderer();
  t.after(() => ui.close());
  ui.click('Highlights');
  assert.ok(ui.render().some(el => el.type.name === 'DotsCallReview'));
  const f = await fixture(t);
  const review = renderer({ review:true });
  t.after(() => review.close());
  const call = review.store.state.call;
  const text = 'Поговорить с редактором';
  await f.post('chosen', text);
  call.callId = f.callId;
  call.transcript = [
    { id:'one', role:'user', turnId:'chosen', text },
    { id:'two', role:'user', turnId:'window', text:'Private live window text' },
    { id:'three', role:'bot', turnId:'chosen', text:'Not a user decision' },
    { id:'four', role:'user', turnId:'incomplete', text:'Unfinished', isPartial:true },
  ];
  const payloads = [];
  review.store.sendCallControl = async (action, data) => {
    payloads.push({ action, data }); return f.control(action, data);
  };
  review.render();
  await tick();
  const elements = review.render();
  const rendered = JSON.stringify(elements);
  assert.match(rendered, /Поговорить/);
  assert.doesNotMatch(rendered, /Private live window|Not a user decision|Unfinished/);
  const selects = elements.filter(el => el.type === 'select');
  assert.equal(selects.length, 1);
  const change = selects[0].props.onChange;
  change({ target:{ value:'step' } });
  await tick();
  assert.equal(review.render().find(el => el.type === 'select').props.value, 'step');
  assert.doesNotMatch(JSON.stringify(payloads), /Поговорить|Private live window/);
  const { callRecord } = await f.end();
  assert.match(callRecord.summary, /Следующий шаг · Поговорить/);
  review.store.state.call = { ...call, callId:'another' };
  const n = payloads.length;
  change({ target:{ value:'question' } });
  assert.equal(payloads.length, n);
  const message = (await f.chat()).at(-1);
  assert.equal(client().DotsVoiceFollowup({ message:{ ...message, metadata:{ localOnly:true } } }), null);
});
