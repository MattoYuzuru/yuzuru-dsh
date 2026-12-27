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

test('handoff during generation, immediate return to voice, late answer delivered exactly once and never spoken', { timeout:3000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await fixture(t, { fast:input => {
    if (input.turnId !== 'slow') return basic;
    started.resolve();
    return release.promise;
  } });
  const slow = f.post('slow', 'Уточни срок сдачи');
  await started.promise;
  await f.control('chat_handoff');
  const before = (await f.chat()).at(-1);
  assert.match(before.text, /Ответ ещё готовится/);
  await f.control('resume_voice');
  const audio = [];
  f.eventBus.subscribe(frame => { if (frame.type === 'call.tts.chunk') audio.push(frame.payload.turnId); });
  release.resolve('{"track":"fast_only"}\nДо конца марта.');
  await slow;
  assert.equal((await f.chat()).filter(row => row.text.includes('До конца марта.')).length, 1);
  assert.equal(audio.length, 0);
  await f.post('next', 'А во сколько?');
  assert.match(JSON.stringify(f.prompts.at(-1).messages), /До конца марта/);
  assert.ok(audio.includes('next'));
  await f.control('chat_handoff');
  assert.equal((await f.chat()).filter(row => row.text.includes('До конца марта.')).length, 1);
});

test('call closes during a background operation: keep requests, flag unknown effects and offer a draft without re-execution', { timeout:3000 }, async t => {
  const f = await fixture(t, { fast:() => background, deep:({ signal }) =>
    new Promise(resolve => signal.addEventListener('abort', () => resolve({ spokenAmendment:'Ложный успех' }), { once:true })) });
  await f.post('d', 'Отметь решение — остаёмся на месте');
  const turn = await f.post('task', 'Сравни транспорт и гостиницы');
  assert.ok(turn.deepSpawned);
  await f.control('chat_handoff');
  assert.match((await f.chat()).at(-1).text, /Фоновая работа продолжается/);
  const { callRecord } = await f.end();
  const message = (await f.chat()).at(-1);
  assert.match(callRecord.summary, /Сравни транспорт и гостиницы/);
  assert.match(callRecord.summary, /Решение · остаёмся на месте/);
  assert.match(callRecord.summary, /Проверьте|проверить/);
  assert.doesNotMatch(callRecord.summary, /Ложный успех|продолжается/);
  assert.equal(message.callMeta.unfinished, true);
  let target, draft;
  const store = { state:{ selectedBotId:botId }, setReplyTarget(_, value) { target = value; } };
  const followup = client().DotsVoiceFollowup({ message, store, onDraft:value => { draft = value; } });
  followup.children.find(item => item?.children.includes('Revisit request')).props.onClick();
  const reply = await resolveChatReply(f.repository, botId, target);
  assert.match(reply.quote, /Сравни транспорт/);
  assert.match(draft, /do not repeat|without repeating/iu);
  assert.equal(f.prompts.length, 1);
});

test('interrupted response is explicitly incomplete in the handoff and summary; no next answer invented', async t => {
  const f = await fixture(t);
  await f.post('ask', 'Где встретимся?');
  const receipt = await f.control('barge_in', { turnId:'ask', spokenCharOffset:7 });
  assert.equal(receipt.record.spokenText, 'Детали');
  await f.control('chat_handoff');
  assert.match((await f.chat()).at(-1).text, /ответ прерван/iu);
  const { callRecord } = await f.end();
  assert.match(callRecord.summary, /ответ прерван/iu);
  assert.match(callRecord.summary, /Где встретимся/);
  assert.doesNotMatch(callRecord.summary, /завтра/);
});

test('an earlier interruption followed by a complete new answer does not create a ghost task', async t => {
  const f = await fixture(t);
  await f.post('ask', 'Уточни детали');
  await f.control('barge_in', { turnId:'ask', spokenCharOffset:4 });
  await f.post('more', 'Изменим условия');
  await f.control('playback_ended', { turnId:'more' });
  await f.end();
  assert.ok(!(await f.chat()).at(-1).callMeta.unfinished);
});

test('fast stream stalls after partial audio, releases the turn, reports status to chat, ignores late output and recovers', { timeout:3000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await fixture(t, { fast:async function* (input) {
    if (input.turnId !== 'slow') { yield basic; return; }
    yield '{"track":"fast_only"}\nХочу уточнить одну деталь. Подождите, пожалуйста. ';
    started.resolve(input.signal);
    await release.promise;
    yield 'Опоздавшая часть.';
  } });
  t.mock.timers.enable({ apis:['setTimeout'] });
  const emitted = [];
  f.eventBus.subscribe(frame => emitted.push(frame));
  const pending = f.post('slow', 'Сколько материалов осталось?');
  const signal = await started.promise;
  await tick();
  assert.ok(emitted.some(evt => evt.type === 'call.tts.chunk'));
  await f.control('chat_handoff');
  t.mock.timers.tick(17999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(2);
  await tick();
  assert.equal(signal.aborted, true);
  const stopped = await pending;
  assert.equal(stopped.failed, true);
  assert.match(stopped.spokenText, /не дождался/iu);
  assert.match((await f.chat()).at(-1).text, /не дождался/iu);
  await f.control('resume_voice');
  assert.equal((await f.post('save', 'Сохрани последний ответ в чат.')).noteSaved, false);
  await f.post('ok', 'Поменяем тему');
  const n = emitted.length;
  release.resolve();
  await tick();
  assert.equal(emitted.length, n);
  const { callRecord } = await f.end();
  assert.doesNotMatch(JSON.stringify(callRecord), /Опоздавшая часть|Хочу уточнить/);
  assert.match(JSON.stringify(callRecord), /Детали уточним/);
});

test('first-token stall releases promptly on hangup, with no tool launch or late events, even for an uncooperative provider',
  { timeout:3000 }, async t => {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const f = await fixture(t, { fast:({ signal }) => { started.resolve(signal); return release.promise; } });
    const output = [];
    f.eventBus.subscribe(frame => output.push(frame));
    const request = f.post('untouched', 'Покажи время встречи');
    const signal = await started.promise;
    const completion = await f.end();
    assert.ok(signal.aborted);
    assert.equal((await request).aborted, true);
    assert.match(completion.callRecord.summary, /Ответ не получен · Покажи время встречи/);
    const n = output.length;
    release.resolve(background);
    await tick();
    assert.equal(output.length, n);
  });

test('visible progress renews the idle deadline, with a hard bound on endless trickles', { timeout:3000 }, async t => {
  const started = Promise.withResolvers();
  let next = Promise.withResolvers();
  const f = await fixture(t, { fast:async function* (input) {
    yield '{"track":"fast_only"}\nВ начале';
    started.resolve(input.signal);
    while (!input.signal.aborted) {
      const part = await next.promise;
      next = Promise.withResolvers();
      yield part;
    }
  } });
  t.mock.timers.enable({ apis:['setTimeout'] });
  const result = f.post('progress', 'Выбери удобное время');
  const signal = await started.promise;
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(16_000);
    next.resolve(' следующего');
    await tick();
    assert.equal(signal.aborted, false, 'word ' + i);
  }
  t.mock.timers.tick(1001);
  assert.equal(signal.aborted, true);
  assert.equal((await result).failed, true);
  next.resolve(' календарного месяца');
  await f.end();
});

test('one stalled answer after a handoff does not imply the separate task failed, nor duplicate it', { timeout:3000 }, async t => {
  const release = Promise.withResolvers(), delayed = Promise.withResolvers(), deepStarted = Promise.withResolvers();
  let runs = 0;
  const f = await fixture(t, {
    fast:async function* () { yield background + ' По очереди проверю каждый из критериев. '; await delayed.promise; },
    deep:async () => { runs++; deepStarted.resolve(); return release.promise; },
  });
  t.mock.timers.enable({ apis:['setTimeout'] });
  const question = f.post('progress', 'Сравни красный и синий варианты');
  await deepStarted.promise;
  await f.control('chat_handoff');
  t.mock.timers.tick(18_001);
  const stopped = await question;
  release.resolve({ spokenAmendment:'Выбран синий.' });
  await stopped.deepPromise;
  delayed.resolve();
  await f.end();
  assert.ok(stopped.failed);
  assert.match(stopped.spokenText, /работа продолжается/iu);
  assert.doesNotMatch(stopped.spokenText, /повтор/iu);
  const messages = await f.chat();
  assert.equal(runs, 1);
  assert.equal(messages.filter(m => m.role === 'assistant' && m.text.includes('Выбран синий')).length, 1);
  assert.ok(!messages.at(-1).callMeta.unfinished);
});

test('offline voice does not invent a tradeoff or recite memory, save an unavailable reply or declare a missing model successful', async t => {
  const f = await fixture(t);
  f.manager.orchestrator.fastInvoker = null;
  f.manager.orchestrator.deepInvoker = null;
  f.manager.prewarmer.finalizeForTurn = async () => ({ bundle:{ lifeGraphHits:[{ summary:'PRIVATE_FROM_GRAPH' }] } });
  const result = await f.post('food', 'Сравни бананы и яблоки');
  if (result.deepPromise) await result.deepPromise;
  assert.match(result.spokenText, /модель не ответила|модель недоступна/iu);
  assert.doesNotMatch(result.spokenText, /латентност|профил|запустил|PRIVATE_FROM_GRAPH/iu);
  assert.equal((await f.post('last', 'Запиши свой последний ответ в чат.')).noteSaved, false);
  assert.equal(f.eventBus.eventsSince().filter(e => e.type === 'call.deep.status' && e.payload.state === 'completed').length, 0);
  const { callRecord } = await f.end();
  assert.match(callRecord.summary, /Сравни бананы и яблоки/);
  assert.doesNotMatch(callRecord.summary, /латентност|профил|PRIVATE_FROM_GRAPH/iu);
  assert.ok((await f.chat()).at(-1).callMeta.unfinished);
});

test('direct voice controls stay out of tool and reasoning prompts, even if a draft was withdrawn', async t => {
  const f = await fixture(t, { fast:() => background });
  const prompts = [];
  f.manager.orchestrator.deepInvoker = null;
  f.manager.orchestrator.botRunner = {
    jobsAnchor:{ admit:async (id, opts) => opts.runFn({ parent:{ id }, signal:opts.signal }) },
    invokeIsolatedWorker:async ({ prompt }) => { prompts.push(prompt); return { text:'Нашёл данные.' }; },
  };
  await f.post('pin', 'Отметь решение — СКРЫТАЯ_КОМАНДА');
  await f.mark('pin', null);
  await f.post('note', 'Запиши в чат: СКРЫТАЯ_ЗАМЕТКА');
  const work = await f.post('go', 'Проверь почту');
  await work.deepPromise;
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Проверь почту/);
  assert.doesNotMatch(prompts[0], /СКРЫТАЯ_КОМАНДА|СКРЫТАЯ_ЗАМЕТКА|Сохранил в чате/);
});

test('tool worker without output and deep model without output cannot report completion', async t => {
  const f = await fixture(t, { fast:() => background, deep:async () => ({}) });
  const work = await f.post('blank', 'Сравни два плана');
  await work.deepPromise;
  const states = () => f.eventBus.eventsSince().filter(e => e.type === 'call.deep.status').map(e => e.payload.state);
  assert.ok(states().includes('failed'));
  assert.ok(!states().includes('completed'));
  f.manager.orchestrator.deepInvoker = null;
  f.manager.orchestrator.botRunner = {
    jobsAnchor:{ admit:async (id, opts) => opts.runFn({ parent:{ id }, signal:opts.signal }) },
    invokeIsolatedWorker:async () => ({ text:'' }),
  };
  const blank = await f.post('empty', 'Проверь почту');
  await blank.deepPromise;
  assert.ok(!states().includes('completed'));
  assert.equal((await f.end()).callRecord.summary.includes('Проверьте результат'), true);
});

test('missing action worker never asks a language-only route to pretend it used tools', async t => {
  const f = await fixture(t, { fast:() => background });
  let calls = 0;
  f.manager.orchestrator.ctx = { llm:{ prepareCall:async () => {
    calls++;
    return { async *stream() { yield { type:'text-delta', text:'Уже отправил.' }; } };
  } } };
  const work = await f.post('email', 'Проверь почту');
  await work.deepPromise;
  assert.equal(calls, 0);
  const { callRecord } = await f.end();
  assert.match(JSON.stringify(callRecord.transcript), /Исполнитель сейчас недоступен/);
  assert.match(callRecord.summary, /Проверьте результат/);
  assert.doesNotMatch(JSON.stringify(callRecord), /Уже отправил/);
});

test('one stalled worker obeys its own budget and drops late updates without dropping another task', { timeout:3000 }, async t => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  let current;
  const f = await fixture(t, { fast:() => background, deep:async input => {
    if (input.turnId !== 'hung') return second.promise;
    current = input;
    return first.promise;
  } });
  t.mock.timers.enable({ apis:['setTimeout'] });
  f.bot.governance = { budgets:{ maxWallClockMs:5000 } };
  const hung = await f.post('hung', 'Сравни две статьи');
  t.mock.timers.tick(2500);
  const healthy = await f.post('healthy', 'А ещё сравни версии');
  await f.control('chat_handoff');
  t.mock.timers.tick(2501);
  await tick();
  const stopped = current.signal.aborted;
  const pending = f.manager._sessions.get(f.callId).activeDeepControllers.size;
  first.resolve({ spokenAmendment:'Неожиданный поздний ответ' });
  second.resolve({ spokenAmendment:'Найдено три версии.' });
  await Promise.all([hung.deepPromise, healthy.deepPromise]);
  await current.updateLane('lane_1', { state:'running' });
  assert.equal(stopped, true);
  assert.equal(pending, 1);
  const chat = await f.chat();
  assert.doesNotMatch(JSON.stringify(chat), /Неожиданный поздний ответ/);
  assert.match(JSON.stringify(chat), /Найдено три версии/);
  assert.match(JSON.stringify(chat), /лимит времени/iu);
  assert.doesNotMatch(JSON.stringify(f.manager.getState(f.callId)), /Неожиданный поздний ответ/);
  assert.match((await f.end()).callRecord.summary, /Сравни две статьи/);
});

test('switching back from local-only cannot forward that conversation, even through interrupted speech or the next deep task', async t => {
  const f = await fixture(t);
  await f.control('switch_brain', { policy:{ billingPolicy:'free_only' } });
  await f.post('local', 'ЛОКАЛЬНЫЙ_МАРКЕР');
  await f.control('barge_in', { turnId:'local', spokenCharOffset:4 });
  await f.control('switch_brain', { policy:{ billingPolicy:'subscription_first' } });
  await f.post('other', 'Изменим тему');
  const prompt = f.prompts.at(-1);
  assert.ok(prompt);
  assert.equal(prompt.turnId, 'other');
  assert.equal(prompt.bargeInRecord, null);
  assert.doesNotMatch(JSON.stringify(prompt.messages), /ЛОКАЛЬНЫЙ_МАРКЕР/);
  assert.equal((await f.control('mark_options')).enabled, false);
  assert.equal((await f.control('chat_handoff')).restricted, true);
  await f.end();
  assert.doesNotMatch(JSON.stringify(await f.chat()), /ЛОКАЛЬНЫЙ_МАРКЕР/);
});

test('a change of route during local prewarm cannot submit the utterance to the newly selected model', { timeout:3000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await fixture(t);
  await f.control('switch_brain', { policy:{ billingPolicy:'free_only' } });
  f.manager.prewarmer.finalizeForTurn = () => { started.resolve(); return release.promise; };
  const pending = f.post('local', 'ЛОКАЛЬНЫЙ_ЗАПРОС');
  await started.promise;
  await f.control('switch_brain', { policy:{ billingPolicy:'subscription_first' } });
  release.resolve({ bundle:null });
  assert.equal((await pending).aborted, true);
  assert.equal(f.prompts.length, 0);
  await f.post('next', 'Подготовь список продуктов');
  assert.equal(f.prompts.length, 1);
  assert.doesNotMatch(JSON.stringify(f.prompts[0].messages), /ЛОКАЛЬНЫЙ_ЗАПРОС/);
});

test('local deep work arriving after a route change cannot enter the next fast prompt', { timeout:3000 }, async t => {
  const release = Promise.withResolvers(), entered = Promise.withResolvers();
  const f = await fixture(t, { fast:input => input.turnId === 'local' ? background : basic,
    deep:() => { entered.resolve(); return release.promise; } });
  await f.control('switch_brain', { policy:{ billingPolicy:'free_only' } });
  const result = await f.post('local', 'Сравни бананы и яблоки');
  if (!result.deepSpawned) assert.fail('Local comparison did not start');
  await entered.promise;
  await f.control('switch_brain', { policy:{ billingPolicy:'subscription_first' } });
  release.resolve({ spokenAmendment:'Яблоки. ЛОКАЛЬНЫЙ_МАРКЕР.' });
  await result.deepPromise;
  await f.post('next', 'Какие яблоки?');
  const prompt = f.prompts.at(-1);
  assert.equal(prompt.turnId, 'next');
  assert.doesNotMatch(JSON.stringify([prompt.messages,prompt.injectedAmendments]), /ЛОКАЛЬНЫЙ_МАРКЕР|бананы и яблоки/);
});

for (const stage of ['partial', 'recognizing']) {
  test('local audio remains local if the user switches the route during ' + stage, { timeout:3000 }, async t => {
    const f = await fixture(t);
    const release = Promise.withResolvers(), entered = Promise.withResolvers();
    f.manager._localVoice = { transcribeCallChunk:async () => {
      entered.resolve();
      await release.promise;
      return { text:'ЛОКАЛЬНЫЙ_МАРКЕР. Длительное распознавание.', peakDb:-8, durationMs:1900 };
    } };
    await f.control('switch_brain', { policy:{ billingPolicy:'free_only' } });
    const data = { callId:f.callId, turnId:'slow', audioBase64:'AA==' };
    let final;
    if (stage === 'partial') await f.post('slow', 'ЛОКАЛЬНЫЙ_МАРКЕР', { isPartial:true, seq:1 });
    else {
      final = f.manager.handleAudioChunk(data);
      await entered.promise;
    }
    await f.control('switch_brain', { policy:{ billingPolicy:'subscription_first' } });
    release.resolve();
    assert.equal((await (final ?? f.manager.handleAudioChunk(data))).aborted, true);
    assert.equal(f.prompts.length, 0);
    await f.end();
    assert.doesNotMatch(JSON.stringify(await f.chat()), /ЛОКАЛЬНЫЙ_МАРКЕР/);
  });
}

for (const [result, summary, state] of [
  [{ status:'awaiting_approval', awaitingApproval:true }, /подтверждени/iu, 'awaiting_approval'],
  [{ status:'failed', policyDenied:true }, /Проверьте результат/iu, 'failed'],
  [{ ok:false }, /Проверьте результат/iu, 'failed'],
  [{ simulated:true }, /имитация|тестовый режим/iu, 'simulated'],
]) test('nonexecuted worker output is never a successful amendment: ' + JSON.stringify(result), async t => {
  const f = await fixture(t, { fast:() => background });
  f.manager.orchestrator.deepInvoker = null;
  f.manager.orchestrator.botRunner = {
    jobsAnchor:{ admit:async (id, opts) => opts.runFn({ parent:{ id }, signal:opts.signal }) },
    invokeIsolatedWorker:async () => ({ ...result, summary:'INTERNAL_REASON', bodyMarkdown:'Сделал. СКРЫТЫЙ_ЧЕРНОВИК' }),
  };
  const work = await f.post('approval', 'Проверь почту');
  await work.deepPromise;
  const states = f.eventBus.eventsSince().filter(e => e.type === 'call.deep.status').map(e => e.payload.state);
  assert.ok(states.includes(state));
  assert.ok(!states.includes('completed'));
  const { callRecord } = await f.end();
  assert.match(callRecord.summary, summary);
  assert.doesNotMatch(JSON.stringify([callRecord, f.eventBus.eventsSince(), await f.chat()]), /INTERNAL_REASON|СКРЫТЫЙ_ЧЕРНОВИК/);
});
