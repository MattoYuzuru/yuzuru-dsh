import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProactiveBotsRuntime } from '../index.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { DualBrainOrchestrator, TtsRouter } from '../core/voice-call/index.js';

const botId = 'bot_prime';
const engineId = 'openai-gpt-realtime-2.1-mini';
const voice = 'marin';
const prompt = 'Сводка по Вологде';
const ignored = 'Таблица Гатчина';
const answer = 'Проверяю исходные данные.';

async function setup(t, { blockFirstAudio = false, windowAnswer = answer } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-voice-dive-'));
  const routes = new Map(), handles = [], spoken = [], fast = [], deep = [], speech = [];
  const streaming = Promise.withResolvers();
  const ctx = { connection: { fetch: { register(route) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  } } } };
  const ramGuard = { check: async () => ({ allowed: true }) };
  const ttsRouter = new TtsRouter({
    env: {}, ramGuard, defaultEngineId: engineId, defaultVoice: voice,
    cloudProvider: {
      isAvailable: async () => true,
      async *synthesizeStream(request) {
        const { text, engineId, voice, signal } = request;
        spoken.push({ text, engineId, voice });
        const chunk = { engineId, voice, format: 'pcm16', sampleRate: 24000, audioBase64: 'AQIDBA==' };
        yield { ...chunk, chunkIndex: 0 };
        if (blockFirstAudio && spoken.length === 1) {
          streaming.resolve(signal);
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          yield { ...chunk, chunkIndex: 1 };
        }
      },
    },
  });
  const orchestrator = new DualBrainOrchestrator({
    modelRouter: new ModelRouter(),
    fastInvoker: async input => {
      fast.push(input);
      const header = input.autoDeep ? { track: 'fast_only' }
        : { track: 'spawn_deep', deep_brief: 'Compare', lanes: ['compare'] };
      return JSON.stringify(header) + '\n' + (input.autoDeep ? answer : windowAnswer);
    },
    deepInvoker: async input => { deep.push(input); },
  });
  const runtime = await createProactiveBotsRuntime(ctx, { dataDir }, {
    dbPath: ':memory:', forensicJsonlPath: null, env: {}, available: true, ramGuard, ttsRouter, orchestrator,
    fetchImpl: async () => { throw new Error('offline'); },
    localVoice: { async transcribeCallChunk(input) {
      speech.push(input);
      return { text: 'А что с планом на завтра?', durationMs: 1800, peakDb: -10 };
    } },
    async launchNative({ onMessage, onClose, signal }) {
      const handle = {
        signal, closed: false, send() {},
        close() { this.closed = true; onClose(false); },
        phase: (phase, source) => onMessage({ kind: 'state', phase, source }),
        frame: () => onMessage({ kind: 'frame', app: 'Numbers', labels: [prompt, ignored], jpeg: '/9j/AAAA' }),
      };
      handles.push(handle);
      return handle;
    },
  });
  t.after(async () => {
    await runtime.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function send(resource, body) {
    const path = '/api/proactive-bots/' + resource;
    const req = new Request('http://dsh.internal' + path, body && { method: 'POST', body: JSON.stringify(body) });
    const res = await routes.get(path).fetch(req);
    return res.json();
  }
  const dive = (action, data) => send('dive', { botId, action, ...data });
  const start = () => send('call/start', { botId, language: 'ru', ttsEngineId: engineId, voice, autoDeep: true });
  const { call: { callId } } = await start();
  const audio = (turnId, data = { audioBase64: 'AA==' }) => send('call/audio-chunk', { callId, turnId, ...data });
  const control = (action, data) => send('call/control', { callId, action, ...data });
  const live = [];
  runtime.eventBus.subscribe(frame => live.push(frame));
  const frames = type => live.filter(f => f.type === type).map(f => f.payload);
  async function capture(source) {
    const { session: { id } } = await dive(source);
    const handle = handles.at(-1);
    handle.phase('idle', '');
    handle.phase('picking', source);
    handle.phase('recording', source);
    handle.frame();
    return { handle, id };
  }
  async function share() {
    const { handle, id } = await capture('snapshot');
    handle.phase('review', 'snapshot');
    assert.ok(handle.closed);
    const review = await dive('review', { id });
    assert.deepEqual(review.events[0].labels, [prompt, ignored]);
    assert.equal('jpeg' in review.events[0], false);
    const request = { id, prompt, destination: 'voice', localOnly: false };
    assert.equal((await dive('share', request)).ok, false);
    const { shareId } = await dive('share', { ...request, cloudConsent: true });
    assert.ok(shareId);
    return () => control('share_context', { text: prompt, shareId });
  }
  return { runtime, routes, handles, spoken, fast, deep, speech, streaming, frames, capture, share, send, start, dive, audio, control };
}

test('voice requests review, then only the approved excerpt reaches one fast turn across handoff and resume', async t => {
  const f = await setup(t);
  const asked = await f.audio('screen', { text: 'Прайм, посмотри на мой экран.' });
  assert.equal(asked.uiRequest, 'review_window');
  assert.equal(f.handles.length, 0);
  assert.equal((await f.audio('unreviewed', { text: 'Проверь данные', reviewedExcerpt: prompt })).ok, false);
  const submit = await f.share();
  assert.ok((await f.control('chat_handoff')).chatMode);
  assert.equal((await submit()).ok, false);
  assert.equal(f.fast.length, 0);
  assert.equal((await f.control('resume_voice')).chatMode, false);
  const shared = await submit();
  assert.equal(shared.ok, true);
  assert.equal((await submit()).ok, false);
  assert.equal(f.fast.length, 1);
  assert.equal(f.fast[0].autoDeep, false);
  assert.ok(f.fast[0].messages.at(-1).content.includes(prompt));
  assert.doesNotMatch(JSON.stringify(f.fast), /Гатчина|\/9j\/AAAA/);
  assert.equal(f.deep.length, 0);
  await f.control('playback_ended', { turnId: shared.turnId });
  await f.audio('next');
  assert.equal(f.speech.length, 1);
  assert.equal(f.fast[1].autoDeep, true);
  assert.equal(f.spoken.length, 2);
  assert.ok(f.spoken.every(s => s.voice === voice && s.engineId === engineId && s.text === answer));
  const ended = await f.control('hangup');
  const chat = await f.runtime.repository.listChatMessages(botId);
  assert.doesNotMatch(JSON.stringify([f.fast[1], f.runtime.eventBus.eventsSince(), chat, ended]), /Вологде|Гатчина|\/9j\/AAAA/);
});

test('barge-in during a reviewed window answer aborts audio and leaves the same voice for the next turn', { timeout: 5000 }, async t => {
  const f = await setup(t, { blockFirstAudio: true });
  const submit = await f.share();
  const pending = submit();
  const signal = await f.streaming.promise;
  assert.equal(f.frames('call.tts.chunk').length, 1);
  const result = await f.control('barge_in', { spokenCharOffset: 8 });
  assert.ok(result.record);
  assert.equal(signal.aborted, true);
  assert.equal((await pending).ok, false);
  assert.equal((await submit()).ok, false);
  await f.audio('next');
  assert.equal(f.speech.length, 1);
  assert.equal(f.fast.length, 2);
  assert.doesNotMatch(JSON.stringify(f.fast[1]), /Вологде|Гатчина/);
  const chunks = f.frames('call.tts.chunk');
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every(c => c.engineId === engineId && c.voice === voice && c.chunkIndex === 0));
  assert.equal(chunks[1].turnId, 'next');
});

for (const interrupt of [false, true]) {
  test('a quoted window answer stays ephemeral during handoff, replay, notes and later turns, interrupt=' + interrupt, async t => {
    const f = await setup(t, { blockFirstAudio:interrupt, windowAnswer:prompt + '.' });
    const pending = (await f.share())();
    if (interrupt) {
      await f.streaming.promise;
      const { record } = await f.control('barge_in', { spokenCharOffset:9 });
      assert.doesNotMatch(JSON.stringify(record), /Сводка|Вологде/);
    }
    const shared = await pending;
    if (!interrupt) await f.control('playback_ended', { turnId:shared.turnId });
    assert.ok(f.spoken[0].text.includes('Вологде'));
    assert.equal((await f.audio('note', { text:'Сохрани свой последний ответ в чат.' })).noteSaved, false);
    await f.control('chat_handoff');
    await f.control('resume_voice');
    await f.audio('next');
    const ended = await f.control('hangup');
    const chat = await f.runtime.repository.listChatMessages(botId);
    assert.doesNotMatch(JSON.stringify([f.fast.slice(1), f.runtime.eventBus.eventsSince(), chat, ended]), /Сводка|Вологде/);
  });
}

test('window capture and audio coexist without sharing, pausing the Dot releases both', async t => {
  const f = await setup(t);
  const { handle } = await f.capture('window');
  assert.equal((await f.dive('snapshot')).ok, false);
  assert.equal(f.handles.length, 1);
  await f.audio('normal');
  assert.equal(f.fast.length, 1);
  assert.doesNotMatch(JSON.stringify([f.fast, f.spoken]), /Вологде|Гатчина/);
  assert.equal((await f.send('kill-switch', { action: 'pause_bot', botId })).paused, true);
  assert.ok(handle.closed && handle.signal.aborted);
  assert.equal((await f.send('dive')).session, null);
  assert.equal(f.runtime.callManager.getState().activeCall, null);
  assert.equal((await f.start()).ok, false);
  assert.equal((await f.dive('snapshot')).ok, false);
  assert.equal((await f.send('kill-switch', { action: 'resume_bot', botId })).paused, false);
  assert.ok((await f.start()).call.callId);
  assert.equal((await f.send('dive')).session, null);
});

for (const action of ['reset', 'dispose']) {
  test(action + ' releases the active window and in-flight audio, and rejects late frames', { timeout: 5000 }, async t => {
    const f = await setup(t, { blockFirstAudio: true });
    const { handle } = await f.capture('window');
    const pending = f.audio('held');
    const signal = await f.streaming.promise;
    assert.equal(f.frames('call.tts.chunk').length, 1);
    if (action === 'reset') assert.ok((await f.send('onboarding', { action })).reset);
    else await f.runtime.dispose();
    assert.equal(signal.aborted, true);
    assert.ok(handle.closed && handle.signal.aborted);
    handle.frame();
    const result = await pending;
    assert.ok(result.aborted || result.ok === false);
    assert.equal(f.runtime.callManager.getState().activeCall, null);
    assert.equal(f.frames('call.tts.chunk').some(c => c.chunkIndex === 1), false);
    if (action === 'reset') {
      assert.equal((await f.send('dive')).session, null);
      assert.ok((await f.start()).call.callId);
    } else assert.equal(f.routes.size, 0);
  });
}

test('a stuck client audio graph stops synthesis only for the matching turn, leaving text and voice intact', { timeout:5000 }, async t => {
  const f = await setup(t,{ blockFirstAudio:true });
  const reply = f.audio('first');
  const signal = await f.streaming.promise;
  const { turnId, voiceEpoch, playbackSeq } = f.frames('call.tts.chunk')[0];
  const receipt = { turnId, voiceEpoch, playbackSeq, failed:true };
  for (const mismatch of [{ turnId:'other' }, { voiceEpoch:voiceEpoch + 1 }, { playbackSeq:0 }, { playbackSeq:playbackSeq + 1 }]) {
    const stale = await f.control('playback_ended', { ...receipt, ...mismatch });
    assert.equal(stale.ignored,'stale_playback');
    assert.equal(signal.aborted,false);
  }
  assert.equal((await f.control('playback_ended',receipt)).textOnly,true);
  assert.ok(signal.aborted);
  assert.equal((await reply).spokenText, answer);
  assert.equal(f.frames('call.tts.chunk').length,1);
  assert.equal(f.frames('call.fast.delta').at(-1).playbackPending,false);
  assert.equal(f.frames('call.barge_in_ack').length,0);
  assert.equal((await f.audio('second')).spokenText,answer);
  assert.equal((await f.control('playback_ended',receipt)).ignored,'stale_playback');
  assert.equal(f.frames('call.tts.chunk').length,2);
  assert.ok(f.spoken.every(s => s.voice === voice && s.engineId === engineId));
  const ended = await f.control('hangup');
  assert.deepEqual(ended.callRecord.transcript.filter(t => t.role === 'assistant').map(t => t.text),[answer,answer]);
});

test('owner endpoints never offer a window turn as a mark; privacy revokes existing pins before SQL ingestion', async t => {
  const f = await setup(t, { windowAnswer:prompt + '.' });
  const shared = await (await f.share())();
  await f.control('playback_ended', { turnId:shared.turnId });
  const candidate = { turnId:shared.turnId, mark:'question', role:'user', botId };
  assert.equal((await f.control('mark_turn', candidate)).ok, false);
  await f.audio('owner', { text:'Договорились о прогулке' });
  assert.equal((await f.control('mark_turn', { ...candidate, turnId:'owner', botId:'other' })).ok, false);
  const review = await f.control('mark_turn', { ...candidate, turnId:'owner' });
  assert.ok(review.enabled);
  assert.deepEqual(review.rows, [{ turnId:'owner', mark:'question' }]);
  const privateTurn = await f.audio('private', { text:'Без памяти' });
  assert.match(privateTurn.spokenText, /не буду сохранять/iu);
  assert.equal((await f.control('mark_options', { botId })).enabled, false);
  const ended = await f.control('hangup');
  const id = ended.callRecord.id;
  assert.equal(f.runtime.memoryIngestor.isHistorySuppressed(botId, id), true);
  assert.equal(f.runtime.sqliteStore.findTurn(botId, id), null);
  const record = await f.runtime.repository.getCallRecord(id);
  assert.deepEqual(record.transcript, []);
  const chat = await f.runtime.repository.listChatMessages(botId);
  assert.doesNotMatch(JSON.stringify([chat, record]), /Вологде|прогулке|Без памяти/);
  assert.equal(chat.at(-1).metadata.localOnly, true);
});
