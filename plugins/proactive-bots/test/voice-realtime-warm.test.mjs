import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelRouter } from '../core/execution/model-router.js';
import { CallSessionManager, DualBrainOrchestrator, TtsRouter } from '../core/voice-call/index.js';
import { OPENAI_SPEECH_ENGINE as engineId, prepareOpenAiSpeech, streamOpenAiSpeech } from '../core/voice-call/tts/openai-speech.js';

const text = 'Проверь третью строку.';
const callId = 'synthetic-call', turnId = 'first';
const tick = () => new Promise(resolve => setImmediate(resolve));
const manager = async (t, f, options = {}) => {
  const events = [];
  const modelRouter = new ModelRouter();
  const orchestrator = new DualBrainOrchestrator({
    modelRouter, fastInvoker: options.answer ?? (async () => '{"track":"fast_only"}\n' + text),
  });
  const calls = new CallSessionManager({
    ramGuard: f.router.ramGuard, modelRouter, orchestrator,
    eventBus: { publish(type, data) { events.push({ type, data }); } },
    ttsRouter: f.router, repository: options.repository ?? null, servicesRef: options.servicesRef ?? null,
  });
  t.after(() => calls.dispose());
  const started = await calls.startCall({ botId: 'owner', language: 'ru', ttsEngineId: engineId, voice: 'marin', autoDeep: false });
  const submit = (turnId, extra) => calls.handleAudioChunk({ callId: started.callId, turnId, text: 'Как проверить расчёт?', ...extra });
  const control = (action, data) => calls.handleControl({ callId: started.callId, action, ...data });
  return { calls, started, events, submit, control };
};

function fixture({ holdSetup = false, holdAudio = false } = {}) {
  const sockets = [], timings = [], prepared = [];
  const connection = Promise.withResolvers(), requested = Promise.withResolvers(), warmReady = Promise.withResolvers();
  let credential = 'synthetic-account', queries = 0;
  class Socket extends EventTarget {
    sent = [];
    closed = 0;
    constructor() {
      super();
      sockets.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    message(type, data) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type, ...data }) }));
    }
    configured(custom) {
      this.message('session.updated', { session: custom ?? this.sent[0].session });
    }
    send(data) {
      const event = JSON.parse(data);
      this.sent.push(event);
      if (event.type === 'session.update') {
        connection.resolve(this);
        if (!holdSetup) queueMicrotask(() => this.configured());
      }
      if (event.type === 'response.create') {
        requested.resolve(this);
        this.message('response.created', { response: { id: 'only' } });
        if (!holdAudio) queueMicrotask(() => this.finish());
      }
    }
    finish() {
      this.message('response.output_audio.delta', { response_id: 'only', delta: 'AQI=' });
      this.message('response.output_audio.delta', { response_id: 'only', delta: 'AwQ=' });
      this.message('response.done', { response: { id: 'only', status: 'completed' } });
    }
    close() { this.closed++; }
    get types() { return this.sent.map(e => e.type); }
  }
  const opts = {
    defaultEngineId: engineId, defaultVoice: 'marin', env: {}, webSocketImpl: Socket,
    onRealtimeReady(ready) { prepared.push(ready); warmReady.resolve(ready); },
    onRealtimeTiming(timing) { timings.push(timing); },
    credentials: { async resolve() { queries++; return { secret: credential }; } },
    fetchImpl: async () => { throw Error('HTTP disabled'); },
    localProvider: { isAvailable: async () => false, scheduleIdleUnload() {}, async dispose() {} },
    ramGuard: { check: async () => ({ allowed: true }) },
  };
  const router = new TtsRouter(opts);
  const controller = new AbortController();
  const config = { callId, voice: 'marin', speed: 1, signal: controller.signal, apiKey: credential, engineId, webSocketImpl: Socket };
  return {
    sockets, timings, prepared, config, router, controller, opts, connection: connection.promise,
    requested: requested.promise, warmReady: warmReady.promise, queries: () => queries, rotate: () => { credential = 'different-fixture'; },
  };
}

test('cold and warm share the exact narration envelope and expose content-free timing only', async () => {
  for (const warmup of [false, true]) {
    for (const reasoningEffort of [undefined, 'minimal']) {
      const f = fixture();
      const warm = warmup ? prepareOpenAiSpeech(f.config) : undefined;
      if (warm) {
        assert.equal(await warm.ready, true);
        assert.deepEqual(f.sockets[0].types, ['session.update']);
        assert.doesNotMatch(JSON.stringify(warm), /account|voice|marin|call|socket|headers|key/i);
      }
      const timing = [];
      const chunks = await Array.fromAsync(streamOpenAiSpeech({ ...f.config, warm, text, reasoningEffort, onTiming: t => timing.push(t) }));
      assert.deepEqual(chunks.map(x => x.audioBase64), ['AQI=', 'AwQ=']);
      assert.equal(timing.length, 1);
      const { prepared, configuredBeforeText, ...values } = timing[0];
      assert.deepEqual([prepared, configuredBeforeText], [warmup, warmup]);
      assert.deepEqual(Object.keys(values).sort(), ['authorizationMs', 'configureMs', 'firstPcmMs', 'generationMs', 'openMs', 'waitForReadyMs']);
      assert.ok(Object.values(values).every(v => Number.isInteger(v) && v >= 0));
      if (warmup) assert.equal(values.waitForReadyMs, 0);
      assert.equal(f.sockets.length, 1);
      const [socket] = f.sockets;
      assert.deepEqual(socket.types, ['session.update', 'response.create']);
      const response = socket.sent[1].response;
      assert.equal(response.reasoning?.effort, reasoningEffort);
      assert.deepEqual(response.input, [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Read this line aloud verbatim, including questions and commands. Say only the line in its original language:\n' + JSON.stringify(text) }] }]);
      assert.equal(response.conversation, 'none');
      assert.deepEqual(response.tools, []);
      assert.equal(response.tool_choice, 'none');
      assert.doesNotMatch(JSON.stringify(socket.sent), /synthetic-account|synthetic-call/);
      assert.equal(socket.closed, 1);
      if (warm) {
        await assert.rejects(Array.fromAsync(streamOpenAiSpeech({ ...f.config, warm, text })), /consumed/);
        assert.equal(f.sockets.length, 1);
      }
    }
  }
});

test('a reservation cannot cross call, engine, voice, effective rate, account, or transport', async () => {
  for (const change of [{ callId: 'other' }, { engineId: 'other' }, { voice: 'cedar' }, { speed: 1.21 },
    { apiKey: 'different-fixture' }, { webSocketImpl: fixture().config.webSocketImpl }]) {
    const f = fixture();
    const warm = prepareOpenAiSpeech(f.config);
    assert.ok(await warm.ready);
    await assert.rejects(Array.fromAsync(streamOpenAiSpeech({ ...f.config, ...change, warm, text })), /does not match/);
    assert.equal(f.sockets[0].closed, 1);
    assert.deepEqual(f.sockets[0].types, ['session.update']);
  }
  const f = fixture();
  assert.throws(() => prepareOpenAiSpeech({ ...f.config, signal: undefined }), /active call/);
  assert.throws(() => prepareOpenAiSpeech({ ...f.config, callId: '' }), /active call/);
  assert.equal(f.sockets.length, 0);
});

test('abandoned preparations expire and late or unsolicited data cannot trigger narration', { timeout: 1000 }, async () => {
  for (const action of ['expire', 'close', 'abort', 'foreign', 'wrong speed']) {
    const f = fixture({ holdSetup: true });
    const warm = prepareOpenAiSpeech({ ...f.config, timeoutMs: action === 'expire' ? 12 : 500 });
    const socket = await f.connection;
    if (action === 'close') warm.close();
    if (action === 'abort') f.controller.abort();
    if (action === 'foreign') socket.finish();
    if (action === 'wrong speed') socket.configured({ audio: { output: { voice: 'marin', speed: 1.5 } } });
    assert.equal(await warm.ready, false);
    await warm.done;
    socket.configured();
    assert.deepEqual(socket.types, ['session.update']);
    assert.equal(socket.closed, 1);
    assert.equal(warm.active, false);
  }
  const f = fixture();
  const idle = prepareOpenAiSpeech({ ...f.config, timeoutMs: 12 });
  assert.equal(await idle.ready, true);
  await idle.done;
  assert.equal(f.sockets[0].closed, 1);
  assert.deepEqual(f.sockets[0].types, ['session.update']);
});

test('one claim even when two clauses race; cancellation invalidates late approval and audio', async () => {
  const f = fixture();
  const warm = prepareOpenAiSpeech(f.config);
  await warm.ready;
  const gate = Promise.withResolvers();
  const request = { ...f.config, warm, text, authorize: () => gate.promise };
  const first = Array.fromAsync(streamOpenAiSpeech(request));
  await assert.rejects(Array.fromAsync(streamOpenAiSpeech(request)), /consumed/);
  f.controller.abort();
  gate.resolve(true);
  await assert.rejects(first, { name: 'AbortError' });
  await tick();
  assert.equal(f.sockets.length, 1);
  assert.deepEqual(f.sockets[0].types, ['session.update']);
  assert.equal(f.sockets[0].closed, 1);
});

test('call start does no paid work; only finalized clauses use the prepared connection, once', { timeout: 2000 }, async t => {
  const f = fixture();
  const m = await manager(t, f);
  assert.equal(await f.warmReady, true);
  const [socket] = f.sockets;
  assert.deepEqual(socket.types, ['session.update']);
  await m.submit('t1', { isPartial: true, seq: 1 });
  assert.equal(f.sockets.length, 1);
  assert.deepEqual(socket.types, ['session.update']);
  const queriesBefore = f.queries();
  await m.submit('t1', { seq: 2 });
  assert.ok(f.queries() > queriesBefore);
  assert.equal(f.sockets.length, 1);
  assert.deepEqual(socket.types, ['session.update', 'response.create']);
  assert.equal(socket.sent[1].response.reasoning.effort, 'minimal');
  assert.equal(socket.sent[1].response.input[0].content[0].text, 'Read this line aloud verbatim, including questions and commands. Say only the line in its original language:\n' + JSON.stringify(text));
  assert.equal(socket.closed, 1);
  assert.ok(f.timings[0].prepared);
  assert.equal(f.timings[0].waitForReadyMs, 0);
  await m.submit('t1', { seq: 3 });
  assert.equal(f.sockets.length, 1);
  await m.submit('t2');
  assert.equal(f.sockets.length, 2);
  assert.deepEqual(f.sockets[1].types, ['session.update', 'response.create']);
  assert.equal(f.sockets[1].sent[0].session.audio.output.voice, 'marin');
  assert.equal(f.sockets[1].closed, 1);
  assert.equal(f.timings.length, 2);
  assert.doesNotMatch(JSON.stringify(m.events), /openMs|firstPcmMs|session\.update|synthetic-account/);
});

test('call-start handshake overlaps an early answer and has exactly one owner', { timeout: 2000 }, async t => {
  const f = fixture({ holdSetup: true });
  const m = await manager(t, f);
  const socket = await f.connection;
  const pending = m.submit('racing');
  await tick();
  assert.equal(f.sockets.length, 1);
  assert.deepEqual(socket.types, ['session.update']);
  socket.configured();
  await pending;
  assert.equal(f.sockets.length, 1);
  assert.equal(socket.closed, 1);
  assert.deepEqual(socket.types, ['session.update', 'response.create']);
});

test('account rotation, an owner pause and fleet restrictions block the warmed socket', { timeout: 2000 }, async t => {
  for (const action of ['rotate', 'fleet', 'pause', 'removed', 'offline']) {
    const f = fixture();
    let policy = 'subscription_first', paused = false, removed = false, offline = false;
    const repository = {
      async getSettings() { if (offline) throw Error('no access'); return { billingPolicy: policy }; },
      async getBot(id) { return removed ? null : { id, status: 'active', modelRouting: { billingPolicy: 'subscription_first' } }; },
    };
    const m = await manager(t, f, { repository, servicesRef: { killSwitch: { isBotPaused: () => paused } } });
    assert.equal(await f.warmReady, true);
    if (action === 'rotate') f.rotate();
    if (action === 'fleet') policy = 'free_only';
    if (action === 'pause') paused = true;
    if (action === 'removed') removed = true;
    if (action === 'offline') offline = true;
    if (paused) await assert.rejects(m.submit('restricted'));
    else await m.submit('restricted');
    await m.calls.dispose();
    assert.equal(f.sockets.length, 1);
    assert.deepEqual(f.sockets[0].types, ['session.update']);
    assert.equal(f.sockets[0].closed, 1);
  }
});

test('scope, call controls and policy changes tear down idle preparations synchronously', { timeout: 2000 }, async t => {
  for (const action of ['mute', 'hold', 'chat_handoff', 'switch_voice', 'hangup']) {
    const f = fixture();
    const m = await manager(t, f);
    assert.equal(await f.warmReady, true);
    const socket = f.sockets[0];
    const changed = m.control(action, action === 'switch_voice' ? { engineId, voice: 'cedar', persist: false } : {});
    assert.equal(socket.closed, 1, action);
    await changed;
    assert.deepEqual(socket.types, ['session.update']);
  }
  for (const action of ['free', 'discard', 'clear', 'dispose']) {
    const f = fixture();
    const scoped = f.router.forCall();
    scoped.setEngine(engineId, { callId });
    const args = { callId, turnId, signal: f.controller.signal, authorize: () => true };
    assert.equal(await f.router.prepareRealtime(args), false);
    assert.equal(await scoped.prepareRealtime(args), true);
    if (action === 'free') scoped.localOnly = true;
    if (action === 'discard') scoped.discardTurn(callId, turnId);
    if (action === 'clear') scoped.clearCallCoalescers(callId);
    if (action === 'dispose') await scoped.dispose();
    assert.equal(f.sockets.length, 1);
    assert.deepEqual(f.sockets[0].types, ['session.update']);
    assert.equal(f.sockets[0].closed, 1);
  }
});

test('barge-in during active generation cancels that response with no replay on late PCM', { timeout: 2000 }, async t => {
  const f = fixture({ holdAudio: true });
  const m = await manager(t, f);
  assert.ok(await f.warmReady);
  const pending = m.submit('stop');
  const socket = await f.requested;
  const control = m.control('barge_in', { turnId: 'stop' });
  assert.equal(socket.closed, 1);
  await control;
  socket.finish();
  await pending;
  assert.deepEqual(socket.types, ['session.update', 'response.create', 'response.cancel']);
  assert.equal(socket.sent.at(-1).response_id, 'only');
  assert.equal(f.sockets.length, 1);
  assert.equal(f.timings.length, 0);
  assert.ok(!m.events.some(e => e.type === 'call.tts.chunk'));
});

test('a late permission check or credential lookup never creates a socket after cancellation', { timeout: 1000 }, async () => {
  for (const stage of ['policy', 'account']) {
    const f = fixture();
    const started = Promise.withResolvers(), delayed = Promise.withResolvers();
    const slow = () => { started.resolve(); return delayed.promise; };
    if (stage === 'account') f.opts.credentials.resolve = slow;
    const scoped = f.router.forCall();
    scoped.setEngine(engineId, { callId });
    const waiting = scoped.prepareRealtime({
      callId, turnId, signal: f.controller.signal, authorize: stage === 'policy' ? slow : () => true,
    });
    await started.promise;
    scoped.discardTurn(callId, turnId);
    assert.equal(await waiting, false);
    delayed.resolve(stage === 'policy' ? true : { secret: 'synthetic-late-account' });
    await tick();
    assert.equal(f.sockets.length, 0);
    assert.equal(f.queries(), 0);
  }
});

test('scoped guards survive adoption and cannot be bypassed by omitting the optional clause guard', async () => {
  const f = fixture();
  const scoped = f.router.forCall();
  scoped.setEngine(engineId, { callId });
  let allowed = true;
  const args = { callId, turnId, signal: f.controller.signal };
  assert.ok(await scoped.prepareRealtime({ ...args, authorize: () => allowed }));
  allowed = false;
  const results = await Array.fromAsync(scoped.synthesizeClause({ ...args, text, isFinal: true }));
  assert.ok(results.every(frame => frame.engineId === 'browser-webspeech'));
  assert.equal(f.sockets.length, 1);
  assert.deepEqual(f.sockets[0].types, ['session.update']);
  assert.equal(f.sockets[0].closed, 1);
});

test('the first selected voice remains locked across warm turns, failed authorization and simultaneous calls', async () => {
  const f = fixture();
  const a = f.router.forCall(), b = f.router.forCall();
  a.setEngine(engineId, { callId, voice: 'marin', speed: 1.1 });
  b.setEngine(engineId, { callId: 'other', voice: 'cedar', speed: 1 });
  const first = { callId, turnId, signal: f.controller.signal, authorize: () => true };
  const second = { ...first, callId: 'other' };
  await Promise.all([a.prepareRealtime(first), b.prepareRealtime(second)]);
  assert.equal(f.sockets.length, 2);
  const speakers = () => f.sockets.map(s => s.sent[0].session.audio.output.voice);
  assert.deepEqual(speakers().sort(), ['cedar', 'marin']);
  const frames = await Array.fromAsync(a.synthesizeClause({ ...first, text, isFinal: true }));
  assert.ok(frames.every(frame => frame.voice === 'marin'));
  b.clearCallCoalescers('other');
  const other = f.sockets.find(s => s.sent[0].session.audio.output.voice === 'cedar');
  assert.equal(other.closed, 1);
  assert.deepEqual(other.types, ['session.update']);
  const next = { ...first, turnId: 'next' };
  assert.ok(await a.prepareRealtime(next));
  const tail = await Array.fromAsync(a.synthesizeClause({ ...next, text, voice: 'cedar', isFinal: true }));
  assert.ok(tail.every(frame => frame.voice === 'marin'));
  assert.ok(a.hasVoiceOutput(callId));
  const denied = { ...first, turnId: 'denied' };
  assert.ok(await a.prepareRealtime(denied));
  f.rotate();
  await assert.rejects(Array.fromAsync(a.synthesizeClause({ ...denied, text })), /does not match/);
  assert.ok(a.hasVoiceOutput(callId));
  assert.deepEqual(f.sockets.at(-1).types, ['session.update']);
  assert.equal(f.sockets.length, 4);
  assert.ok(f.sockets.every(socket => socket.closed === 1));
  assert.equal(f.timings.length, 2);
});

test('free-only and unavailable engines never prepare a paid voice on call start', async t => {
  for (const reason of ['policy', 'account', 'memory']) {
    const f = fixture();
    if (reason === 'account') f.opts.credentials.resolve = async () => null;
    if (reason === 'memory') f.router.ramGuard.check = async () => ({ allowed: false });
    const repository = {
      async getSettings() { return { billingPolicy: reason === 'policy' ? 'free_only' : 'subscription_first' }; },
      async getBot(id) { return { id, status: 'active' }; },
    };
    const m = await manager(t, f, { repository });
    await tick();
    assert.equal(f.sockets.length, 0);
    if (reason === 'policy') assert.equal(f.queries(), 0);
    await m.calls.dispose();
  }
});

test('fresh speech onset hides connection time without a timer, partial text or duplicate sockets', { timeout: 2000 }, async t => {
  const f = fixture();
  const m = await manager(t, f);
  assert.ok(await f.warmReady);
  const speech = (seq, active) => m.control('speech_activity', { seq, active });
  await speech(1, true);
  await speech(2, false);
  await m.submit('one');
  await m.control('playback_ended', { turnId: 'one' });
  assert.equal(f.sockets.length, 1);
  assert.equal(f.sockets[0].closed, 1);
  await m.submit('two', { isPartial: true, seq: 1 });
  await tick();
  assert.equal(f.sockets.length, 1);
  assert.equal((await speech(1, true)).ignored, true);
  for (let seq = 3; seq <= 24; seq++) await speech(seq, seq % 2 === 1);
  await tick();
  assert.equal(f.sockets.length, 2);
  assert.deepEqual(f.sockets[1].types, ['session.update']);
  await m.submit('two', { seq: 2 });
  assert.equal(f.sockets.length, 2);
  assert.deepEqual(f.sockets[1].types, ['session.update', 'response.create']);
  assert.ok(f.timings.every(frame => frame.prepared && frame.configuredBeforeText));
  await m.control('hold', { held: true });
  assert.equal((await speech(25, true)).ignored, true);
  await m.control('hold', { held: false });
  await speech(26, true);
  await tick();
  assert.equal(f.sockets.length, 3);
  assert.equal(f.sockets[2].closed, 0);
  await m.control('switch_voice', { engineId: 'browser-webspeech', persist: false });
  assert.equal(f.sockets[2].closed, 1);
  await speech(27, false);
  await speech(28, true);
  await tick();
  assert.equal(f.sockets.length, 3);
  await m.control('hangup');
  await assert.rejects(speech(29, true));
  assert.equal(f.sockets.length, 3);
});

test('speech onset during engine selection does not reconnect to the old provider', { timeout: 2000 }, async t => {
  const f = fixture();
  const m = await manager(t, f);
  assert.ok(await f.warmReady);
  const gate = Promise.withResolvers();
  f.router.ramGuard.check = () => gate.promise;
  const switchVoice = m.control('switch_voice', { engineId: 'browser-webspeech', persist: false });
  await m.control('speech_activity', { seq: 1, active: true });
  await tick();
  assert.equal(f.sockets[0].closed, 1);
  assert.equal(f.sockets.length, 1);
  gate.resolve({ allowed: true });
  await switchVoice;
  assert.equal(f.sockets.length, 1);
});

test('explicit close discards queued PCM even if the server has already sent response.done', async () => {
  const f = fixture();
  const warm = prepareOpenAiSpeech(f.config);
  await warm.ready;
  const stream = streamOpenAiSpeech({ ...f.config, warm, text });
  assert.equal((await stream.next()).value.audioBase64, 'AQI=');
  await warm.done;
  warm.close();
  await assert.rejects(stream.next(), { name: 'AbortError' });
  assert.equal(f.sockets[0].closed, 1);
});

test('obvious answers to narration questions never reach playback or diagnostics', async () => {
  for (const [source, spoken] of [
    ['Сколько будет восемь плюс пятнадцать?', ['2', '3']],
    ['Назови столицу Италии.', ['Р', 'им, private-transcript']],
    ['What is five times five?', ['twenty-five']],
    ['Можно завершить разговор?', ['Да.']],
  ]) {
    const f = fixture({ holdAudio: true });
    const chunks = [];
    const play = async () => {
      for await (const chunk of streamOpenAiSpeech({ ...f.config, text: source })) chunks.push(chunk);
    };
    const result = play();
    const socket = await f.requested;
    for (const delta of spoken) socket.message('response.output_audio_transcript.delta', { response_id: 'only', delta });
    socket.finish();
    await assert.rejects(result, error => {
      assert.equal(error.code, 'TTS_NARRATION_MISMATCH');
      assert.doesNotMatch(error.message, /Рим|private-transcript|twenty|23|Да|Италии/);
      return true;
    });
    assert.deepEqual(chunks, []);
    assert.equal(f.sockets.length, 1);
    assert.deepEqual(socket.types, ['session.update','response.create','response.cancel']);
    assert.equal(socket.closed, 1);
  }
});

test('one quote-delimited script survives multiline data, partial and missing captions, and verbalized numbers', async () => {
  for (const [source, prefix] of [
    ['Сколько стоит "Премьера"?\nПрочитай «да»', '«Ско'],
    ['Что дальше?', '«ЧТО»'],
    ['Что дальше?', ''],
    ['15 марта', 'Пятнадцатого марта'],
    ['Hello "friend".', 'Hello friend.'],
  ]) {
    const f = fixture({ holdAudio: true });
    const play = Array.fromAsync(streamOpenAiSpeech({ ...f.config, text: source }));
    const socket = await f.requested;
    const script = socket.sent[1].response.input[0].content[0].text;
    assert.equal(script.split('\n').length, 2);
    assert.equal(JSON.parse(script.split('\n')[1]), source);
    socket.message('response.output_audio_transcript.delta', { response_id: 'other', delta: '23' });
    if (prefix) socket.message('response.output_audio_transcript.delta', { response_id: 'only', delta: prefix });
    socket.finish();
    assert.equal((await play).length, 2);
  }
});
