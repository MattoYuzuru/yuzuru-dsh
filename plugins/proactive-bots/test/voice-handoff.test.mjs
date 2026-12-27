import { voiceTranscriptReference } from '../core/voice-call/call-continuity.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { CallSessionManager, DualBrainOrchestrator, TtsRouter } from '../core/voice-call/index.js';
import { parseCallCommand } from '../core/voice-call/call-commands.js';

const botId = 'alpha';
const answer = text => '{"track":"fast_only"}\n' + text;
async function fixture(t) {
  const repository = new MemoryProactiveRepository();
  await repository.saveBot({ id:botId, name:'Alpha', slug:botId });
  const modelRouter = new ModelRouter(), eventBus = new ProactiveEventBus();
  const ramGuard = { check:async () => ({ allowed:true }) };
  const calls = [], events = [], gates = new Map(), servicesRef = { features:{} };
  const manager = new CallSessionManager({
    repository, modelRouter, eventBus, ramGuard, servicesRef,
    localVoice:{ transcribeCallChunk:async ({ audio }) => ({
      text:Buffer.from(audio,'base64').toString(), modelId:'gigaam-dev', durationMs:720, peakDb:-9, rmsDb:-17,
    }) },
    ttsRouter:new TtsRouter({ env:{}, ramGuard }),
    orchestrator:new DualBrainOrchestrator({ modelRouter, fastInvoker:request => {
      calls.push(request);
      const gate = gates.get(request.turnId);
      if (!gate) return answer('Новый ответ.');
      gate.started.resolve(request.signal);
      return gate.wait.promise;
    } }),
  });
  t.after(() => manager.dispose());
  const { callId } = await manager.startCall({ botId, language:'ru' });
  eventBus.subscribe(frame => events.push(frame));
  const control = (action, data) => manager.handleControl({ callId, action, ...data });
  const post = (turnId, text) => manager.handleAudioChunk({ callId, turnId, text });
  const speak = (turnId, text, extra) => manager.handleAudioChunk({
    callId, turnId, audioBase64:Buffer.from(text).toString('base64'), ...extra,
  });
  function delay(id = 'first') {
    const gate = { started:Promise.withResolvers(), wait:Promise.withResolvers() };
    gates.set(id, gate);
    return { ...gate, result:post(id, 'Вопрос ' + id) };
  }
  const chat = async () => (await repository.listChatMessages(botId)).map(row => row.text).join('\n');
  const frames = type => events.filter(f => f.type === type).map(f => f.payload);
  return { manager, callId, repository, session:manager._sessions.get(callId), servicesRef, delay,
    calls, frames, control, post, speak, chat };
}

for (const phrase of [null, 'в чат', 'Давай продолжим в чате.']) {
  test('handoff during generation with a second question before the first answer: ' + (phrase || 'button'),
    { timeout:3000 }, async t => {
      const f = await fixture(t);
      const first = f.delay();
      const signal = await first.started.promise;
      if (phrase) {
        const request = await f.speak('switch', phrase);
        assert.equal(request.uiRequest, 'chat_handoff');
        assert.equal(f.calls.length, 1);
      }
      assert.equal((await f.control('chat_handoff')).delivered, true);
      assert.match(await f.chat(), /Ответ ещё готовится/);
      await f.control('resume_voice');
      const second = f.delay('second');
      await second.started.promise;
      assert.equal(signal.aborted, false);
      assert.doesNotMatch(JSON.stringify(f.calls.at(-1).messages), /Вопрос first/);
      assert.doesNotMatch(voiceTranscriptReference(f.session, 'second'), /Вопрос first/);
      const n = f.frames('call.fast.delta').length;
      first.wait.resolve(answer('Первый ответ.'));
      await first.result;
      assert.match(await f.chat(), /Первый ответ/);
      assert.doesNotMatch(await f.chat(), /second/);
      assert.equal(f.session.activeTurnId, 'second');
      assert.equal(f.frames('call.fast.delta').length, n);
      second.wait.resolve(answer('Новый ответ.'));
      await second.result;
      assert.deepEqual(f.frames('call.tts.chunk').map(row => row.turnId), ['second']);
      await f.control('chat_handoff');
      for (const word of ['Первый ответ', 'second', 'Новый ответ']) assert.equal((await f.chat()).split(word).length, 2);
    });
}

test('hangup aborts both pending and resumed replies without late events', { timeout:3000 }, async t => {
  const f = await fixture(t);
  const a = f.delay(), first = await a.started.promise;
  await f.control('chat_handoff');
  await f.control('resume_voice');
  const b = f.delay('second'), second = await b.started.promise;
  assert.ok(!first.aborted && !second.aborted);
  await f.control('hangup');
  assert.ok(first.aborted && second.aborted);
  for (const delayed of [a,b]) {
    assert.ok((await delayed.result).aborted);
    delayed.wait.resolve(answer('Лишний текст.'));
  }
  assert.ok(!f.session.inFlightFinalTurns.size);
  assert.doesNotMatch(await f.chat(), /Лишний текст/);
  assert.equal(f.frames('call.tts.chunk').length, 0);
});

test('only final, direct call commands, with a full object when the target is ambiguous', async t => {
  const f = await fixture(t);
  for (const text of ['«В чат»', 'В чат Telegram', 'Не заверши', 'Заверши задание', 'Как перейти в чат?']) {
    assert.equal(parseCallCommand(text), null);
  }
  assert.equal((await f.speak('partial', 'В чат', { isPartial:true, seq:1 })).uiRequest, undefined);
  const practice = { matches:() => false, signal:new AbortController().signal };
  f.servicesRef.features.dive = { practiceVoice:() => practice };
  assert.ok(!(await f.speak('practice', 'Заверши')).ended);
  assert.equal(f.frames('call.ending').length, 0);
  assert.ok((await f.speak('explicit', 'Заверши звонок')).ended);
});

test('standalone short hangup when there is only the call', async t => {
  const f = await fixture(t);
  await f.post('question', 'Привет');
  f.session.recentPlayback = 'Заверши задание.';
  assert.equal((await f.speak('echo', 'Заверши.')).filteredReason, 'playback_echo');
  f.session.recentPlayback = 'Новый ответ.';
  assert.ok((await f.speak('done', 'Заверши.')).ended);
  assert.equal(f.calls.length, 1);
});

test('multiple parked answers can arrive in reverse order without exposing the next question', { timeout:3000 }, async t => {
  const f = await fixture(t);
  const parked = [];
  for (const id of ['one', 'two']) {
    const pending = f.delay(id);
    await pending.started.promise;
    await f.control('chat_handoff');
    await f.control('resume_voice');
    parked.push(pending);
  }
  await f.post('last', 'Только голосом');
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1).messages), /Вопрос (one|two)/);
  assert.doesNotMatch(voiceTranscriptReference(f.session, 'last'), /Вопрос (one|two)/);
  for (const [i, text] of [[1, 'Ответ два'], [0, 'Ответ один']]) {
    parked[i].wait.resolve(answer(text));
    await parked[i].result;
    assert.doesNotMatch(await f.chat(), /Только голосом|Новый ответ/);
  }
  assert.match(voiceTranscriptReference(f.session, 'last'), /Вопрос one.*Ответ один.*Вопрос two.*Ответ два/);
  assert.deepEqual(f.session.conversationHistory.map(r => r.turnId), ['one','one','two','two','last','last']);
  assert.deepEqual(f.frames('call.tts.chunk').map(row => row.turnId), ['last']);
  await f.control('chat_handoff');
  for (const phrase of ['Ответ один','Ответ два','Новый ответ']) assert.equal((await f.chat()).split(phrase).length, 2);
});

test('a late response rechecks memory settings after returning to voice', { timeout:3000 }, async t => {
  const f = await fixture(t);
  const old = f.delay();
  await old.started.promise;
  await f.control('chat_handoff');
  await f.control('resume_voice');
  await f.post('private', 'Без памяти');
  old.wait.resolve(answer('Частный ответ.'));
  await old.result;
  assert.doesNotMatch(await f.chat(), /Частный ответ/);
});

test('a parked failure does not consume the next question or interrupt its audio', { timeout:3000 }, async t => {
  const f = await fixture(t);
  const old = f.delay();
  await old.started.promise;
  await f.control('chat_handoff');
  await f.control('resume_voice');
  await f.post('last', 'Только голосом');
  old.wait.reject(Error('offline'));
  assert.equal((await old.result).failed, true);
  assert.equal(f.session.activeTurnId, 'last');
  assert.match(await f.chat(), /Ответ прервался/);
  await f.post('another', 'Другой вопрос.');
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1).messages), /Вопрос first/);
  assert.doesNotMatch(await f.chat(), /Только голосом|Новый ответ/);
});

test('switch before prewarm completes leaves the resumed controller alone', { timeout:3000 }, async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  f.manager.prewarmer.finalizeForTurn = ({ turnId }) => {
    if (turnId !== 'first') return {};
    started.resolve();
    return release.promise;
  };
  const first = f.delay();
  await started.promise;
  await f.control('chat_handoff');
  await f.control('resume_voice');
  const second = f.delay('second');
  const active = await second.started.promise;
  release.resolve({});
  await first.started.promise;
  first.wait.resolve(answer('Запоздалый ответ.'));
  await first.result;
  assert.ok(!active.aborted);
  assert.equal(f.session.activeTurnId, 'second');
  assert.match(await f.chat(), /Запоздалый ответ/);
  assert.doesNotMatch(await f.chat(), /second/);
  second.wait.resolve(answer('Вторая реплика.'));
  await second.result;
  assert.deepEqual(f.frames('call.tts.chunk').map(row => row.turnId), ['second']);
});

test('a system voice receipt locks this call without replacing inherited settings', async t => {
  const f = await fixture(t);
  const before = await f.repository.getBot(botId);
  await f.post('first', 'Привет');
  const [chunk] = f.frames('call.tts.chunk');
  assert.equal(chunk.voice, 'system-default');
  assert.equal((await f.control('browser_voice_result', {
    turnId:'first', voiceEpoch:chunk.voiceEpoch, voice:'Milena', ok:true,
  })).ok, true);
  assert.equal(f.session.ttsConfig.activeVoice, 'Milena');
  assert.deepEqual((await f.repository.getBot(botId)).voiceConfig, before.voiceConfig);
  await f.control('chat_handoff');
  await f.repository.saveSettings({ defaultTtsEngineId:'browser-webspeech', defaultTtsVoice:'Yuri' });
  await f.control('resume_voice');
  assert.equal(f.session.ttsConfig.activeVoice, 'Milena');
  await f.control('hangup');
  const next = await f.manager.startCall({ botId, language:'ru' });
  assert.equal(next.tts.voice,'Yuri');
});
