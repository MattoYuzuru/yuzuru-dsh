import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { VoicePerformance } from '../core/voice-call/voice-performance.js';
import { createFeature } from '../core/features/performance.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { DualBrainOrchestrator, TtsRouter } from '../core/voice-call/index.js';
import { createProactiveBotsRuntime } from '../index.js';
import { windowFixture } from './deepdive-live-fixture.mjs';

const client = file => readFileSync(new URL('../client/src/' + file, import.meta.url), 'utf8');
const readAudio = context => runInNewContext(client('08-voice-call-audio.js') + client('08b-microphone.js') +
  '\n({CallAudioPipeline, CallPlaybackEngine, DualHorizonSegmenter})', { setTimeout, clearTimeout, Buffer, ...context });
const web = 'browser-webspeech', cloud = 'openai-gpt-realtime-2.1-mini';
const privateMarker = 'PRIVATE_SYNTHETIC_ABC';
const noContent = value => assert.doesNotMatch(JSON.stringify(value),
  /PRIVATE_SYNTHETIC|Inventory|остаток|маршрут|AQIDBA|Выбери|voice_turn_|callId|voiceURI|audioBase64|turnId|speechText|fallbackReason/i);

test('two clocks, fixed vocabulary, counted once, 128 turns and 128 decisions, no late reset writes', () => {
  let now = 0;
  const metrics = new VoicePerformance(() => now);
  const old = metrics.begin(privateMarker);
  const before = metrics.decision();
  for (let i = 0; i < 145; i++) {
    const trace = metrics.begin(privateMarker);
    now += i;
    trace.recognized(privateMarker);
    trace.accepted(cloud);
    now += 900;
    trace.clause();
    now += 100;
    trace.clause();
    assert.ok(trace.emitted(privateMarker, true));
    assert.equal(trace.emitted(privateMarker, true), false);
    trace.fallback(privateMarker, privateMarker, privateMarker);
    assert.ok(trace.playback(448, 2100, 2300));
    assert.equal(trace.playback(448, 2100, 2600), false);
    if (i === 18) assert.equal(metrics.snapshot().timing.audio.p95Ms, null);
  }
  metrics.changed(privateMarker, privateMarker, privateMarker);
  const snap = metrics.snapshot();
  assert.equal(snap.turns, 128);
  assert.equal(snap.timing.recognition.p95Ms, 138);
  assert.equal(snap.timing.reply.p50Ms, 980);
  assert.equal(snap.timing.preparation.p50Ms, 900);
  assert.equal(snap.timing.synthesis.p50Ms, 100);
  assert.equal(snap.timing.audio.p50Ms, 1080);
  assert.equal(snap.timing.output.p50Ms, 200);
  assert.equal(snap.timing.started.withinTarget, 128);
  assert.deepEqual(snap.changes, [{ reason:'unavailable', from:'other', to:'other', count:128 }]);
  assert.deepEqual(snap.byEngine.map(e => e.id), ['other', 'other']);
  noContent(snap);
  metrics.reset();
  before('manual', web, cloud);
  old.accepted(cloud);
  old.fallback(cloud, web);
  old.failed('answer');
  assert.equal(old.emitted(web, false), false);
  assert.deepEqual(metrics.snapshot(), new VoicePerformance().snapshot());
});

async function host(t, { engineId = cloud, fail = '', blocked = false } = {}) {
  const routes = new Map(), chunks = [], dataDir = await mkdtemp(join(tmpdir(), 'dots-voice-metrics-'));
  const ctx = { connection:{ fetch:{ register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } } } };
  const ramGuard = { check:async ({ttsEngineId}) => ({ allowed: !(blocked && ttsEngineId === 'local-silero-v5') }) };
  let clause = 0;
  const ttsRouter = new TtsRouter({
    env:{}, ramGuard, defaultEngineId:engineId,
    localProvider:{ isAvailable:async () => false, status:() => ({}), dispose() {} },
    cloudProvider:{ isAvailable:async () => fail !== 'fallback', async *synthesizeStream(req) {
      if (fail === 'fallback' || (++clause > 1 && fail === 'tts')) throw new Error(privateMarker);
      const packet = { engineId:req.engineId, voice:req.voice, format:'pcm16', sampleRate:24000, audioBase64:'AQIDBA==' };
      yield { ...packet, chunkIndex:0 };
      yield { ...packet, chunkIndex:1 };
    } },
  });
  const orchestrator = new DualBrainOrchestrator({ modelRouter:new ModelRouter(), fastInvoker:async () =>
    '{"track":"fast_only"}\nВыбери маршрут на карте.' });
  if (fail === 'model') orchestrator.runFastTurn = async () => ({ failed:true });
  const runtime = await createProactiveBotsRuntime(ctx, { dataDir }, {
    dbPath:':memory:', forensicJsonlPath:null, env:{}, ramGuard, ttsRouter, orchestrator,
    fetchImpl:async () => { throw new Error('offline'); },
    localVoice:{ async transcribeCallChunk({audio}) {
      if (audio === 'error') throw new Error(privateMarker);
      return { text:'Как построить маршрут на завтра?', filtered:audio === 'filtered', durationMs:2200,
        peakDb:-12, modelId:'parakeet-v3', latencyMs:999999 };
    } },
  });
  t.after(async () => { await runtime.dispose(); await rm(dataDir, { recursive:true, force:true }); });
  const send = async (resource, body) => {
    const path = '/api/proactive-bots/' + resource;
    const req = new Request('http://dsh.internal' + path, body && { method:'POST', body:JSON.stringify(body) });
    return (await routes.get(path).fetch(req)).json();
  };
  const { call: {callId} } = await send('call/start', { botId:'bot_prime', ttsEngineId:engineId, language:'ru' });
  runtime.eventBus.subscribeTopic('call.tts.chunk', event => chunks.push(event.payload ?? event));
  return {
    runtime, chunks, reset:() => send('onboarding', { action:'reset' }), read:async () => (await send('performance')).voice, clear:() => send('performance',{action:'clear'}),
    audio:(turnId, overrides) => send('call/audio-chunk', { callId, turnId, audioBase64:'AQIDBA==', ...overrides }),
    control:(action, extras) => send('call/control', { callId, action, ...extras }),
  };
}

test('real owner call, recognizer, TTS stream and dashboard agree on one sample per final and reject stale receipts', async t => {
  const f = await host(t);
  await f.audio('p', { isPartial:true, seq:1 });
  await f.audio('typed', { text:'Как построить маршрут?' });
  assert.equal((await f.read()).turns, 0);
  const id = 'voice_turn_1';
  const reply = await f.audio(id);
  assert.ok(reply.ok && reply.spokenText);
  assert.ok((await f.audio(id)).ignored);
  const packets = f.chunks.filter(c => c.turnId === id);
  assert.equal(packets.filter(c => c.measureOutput).length, 1);
  assert.ok(packets.length > 1);
  const { playbackSeq, voiceEpoch } = packets[0];
  const ack = { playbackSeq, voiceEpoch, turnId:id, endpointMs:448, receivedMs:1340, startedMs:1400 };
  for (const bad of [{ playbackSeq:playbackSeq + 1 }, { voiceEpoch:voiceEpoch + 1 }, { turnId:'other' },
    { startedMs:1 }, { endpointMs:-1 }, { endpointMs:privateMarker }, { startedMs:180001 }, { receivedMs:null }]) {
    assert.equal((await f.control('voice_output', { ...ack, ...bad })).ok, false);
  }
  assert.equal((await f.read()).timing.started.count, 0);
  assert.equal((await f.control('voice_output', { ...ack, content:privateMarker, engineId:privateMarker })).ok, true);
  assert.equal((await f.control('voice_output', ack)).ok, false);
  const stats = await f.read();
  assert.equal(stats.turns, 1);
  assert.ok(stats.timing.recognition.p50Ms < 999999);
  assert.deepEqual(stats.byEngine.map(item => item.id), ['parakeet-v3', cloud]);
  assert.equal(stats.timing.audio.count, 1);
  assert.equal(stats.timing.reply.count, 1);
  assert.equal(stats.timing.received.p50Ms, 1340);
  assert.equal(stats.timing.started.p50Ms, 1400);
  assert.equal(stats.timing.output.p50Ms, 60);
  assert.equal(stats.timing.endpoint.p50Ms, 448);
  assert.equal(stats.unconfirmed, 0);
  noContent(stats);
  await f.control('barge_in', { turnId:id });
  await f.control('barge_in', { turnId:id });
  assert.equal((await f.read()).interruptions, 1);
  await f.audio('fresh');
  const next = f.chunks.find(c => c.turnId === 'fresh');
  await f.clear();
  assert.equal((await f.control('voice_output', { ...ack, turnId:'fresh', playbackSeq:next.playbackSeq })).ok, false);
  assert.deepEqual(await f.read(), new VoicePerformance().snapshot());
});

test('STT filters, provider errors, locked synthesis failures and rejected selections are distinct', async t => {
  const f = await host(t, { fail:'tts', blocked:true });
  await f.audio('failed', { audioBase64:'error' });
  await f.audio('filtered', { audioBase64:'filtered' });
  await f.audio('first');
  await f.audio('second');
  assert.equal((await f.control('switch_voice', { engineId:'local-silero-v5' })).ok, false);
  assert.ok((await f.control('switch_voice', { engineId:web, voice:privateMarker, persist:false })).ok);
  const stats = await f.read();
  assert.equal(stats.turns, 4);
  assert.equal(stats.filtered, 1);
  assert.equal(stats.recognitionErrors, 1);
  assert.equal(stats.synthesisErrors, 1);
  assert.equal(stats.byEngine.find(e => e.id === cloud).failed, 1);
  assert.deepEqual(stats.changes.map(c => c.reason), ['blocked', 'manual']);
  noContent(stats);
  const other = await host(t,{ fail:'model' });
  await other.audio('fail-model');
  const bad = await other.read();
  assert.equal(bad.answerErrors, 1);
  assert.equal(bad.synthesisErrors, 0);
  assert.equal(bad.timing.started.count, 0);
});

test('a Web Speech directive is never PCM, and failed playback is not a successful start', async t => {
  const f = await host(t,{ engineId:web });
  await f.audio('speech');
  const { turnId, voiceEpoch } = f.chunks[0];
  assert.equal((await f.read()).unconfirmed, 1);
  await f.control('browser_voice_result', { turnId, voiceEpoch, ok:false });
  const stats = await f.read();
  assert.equal(stats.timing.audio.count, 0);
  assert.equal(stats.timing.synthesis.count, 0);
  assert.equal(stats.timing.started.count, 0);
  assert.equal(stats.unconfirmed, 0);
  assert.equal(stats.playbackErrors, 1);
  assert.equal(stats.byEngine.find(e => e.id === web).failed, 1);
});

test('live window, synthetic OCR and all audio packets from that turn are excluded wholesale', async t => {
  const h = await windowFixture({ localVoice:{ transcribeCallChunk:async () => ({
    text:'Что в документе?', durationMs:1800, modelId:'parakeet-v3', peakDb:-10,
  }) } });
  t.after(() => h.dispose());
  h.services.features.performance = createFeature({});
  await h.open('local');
  const reply = await h.speak(null,'screen',{ audioBase64:'AQIDBA==' });
  assert.match(reply.spokenText,/остаток/);
  const audio = h.events('call.tts.chunk');
  assert.ok(audio.length && audio.every(c => c.visual && !c.measureOutput));
  assert.deepEqual(h.services.features.performance.snapshot().voice, new VoicePerformance().snapshot());
});

test('browser onstart, actual VAD pause and HTTP receipts survive chat return and device re-enumeration', async t => {
  const f = await host(t, { engineId:web });
  let now = 0;
  const { CallPlaybackEngine, CallAudioPipeline } = readAudio({ performance:{ now:() => now }, Float32Array });
  let voices = [{ name:'basic', voiceURI:'ru-1', lang:'ru-RU', localService:true }];
  const spoken = [], receipts = [], segments = [];
  const env = {
    SpeechSynthesisUtterance:class {},
    speechSynthesis:{ speak:u => spoken.push(u), getVoices:() => voices, cancel() {} },
  };
  const make = () => new CallPlaybackEngine({ env, onVoiceOutput:receipt => {
    assert.equal('voice' in receipt, false);
    assert.equal('text' in receipt, false);
    assert.equal('audioBase64' in receipt, false);
    receipts.push(f.control('voice_output', receipt));
  } });
  const first = make();
  t.after(() => first.dispose());
  const pipeline = new CallAudioPipeline({ env:{ btoa:s => Buffer.from(s,'latin1').toString('base64') },
    onSegment:seg => { if (!seg.isPartial) segments.push(seg); } });
  pipeline.active = true;
  for (let i=0; i<30; i++) {
    now += 32;
    pipeline.ingestSamples(new Float32Array(512).fill(i<11 ? .2 : 0));
  }
  assert.equal(segments.length, 1);
  const { turnId, endpointAt, endpointMs } = segments[0];
  assert.equal(endpointMs,448);
  first.noteEndpoint(turnId,endpointAt,endpointMs);
  await f.audio(turnId);
  now = endpointAt + 500;
  first.enqueueChunk(f.chunks[0]);
  assert.equal(receipts.length, 0);
  assert.equal(spoken.length, 1);
  now += 175;
  spoken[0].onstart();
  spoken[0].onstart();
  assert.equal(receipts.length, 1);
  assert.equal((await receipts[0]).ok, true);
  spoken[0].onend();
  const stats = await f.read();
  assert.equal(stats.timing.started.p50Ms,448 + 500 + 175);
  assert.equal(stats.timing.output.p50Ms,175);
  assert.equal(stats.timing.audio.count,0);
  assert.equal(stats.timing.received.count,0);
  noContent(stats);

  const identity = first.speechIdentity();
  first.dispose();
  await f.control('chat_handoff');
  const { voiceEpoch } = await f.control('resume_voice');
  const second = make();
  t.after(() => second.dispose());
  second.restoreSpeechIdentity(identity, voiceEpoch);
  voices = [{ ...voices[0], name:'new premium', voiceURI:'ru-2' }, { ...voices[0] }];
  await f.audio('resume');
  second.enqueueChunk(f.chunks.find(c => c.turnId === 'resume'));
  assert.equal(spoken[1].voice.voiceURI, 'ru-1');
  spoken[1].onend();
  second.enqueueChunk({ ...f.chunks[0], voiceEpoch:voiceEpoch+1, voice:'new premium', voiceExplicit:true });
  assert.equal(spoken[2].voice.voiceURI,'ru-2');
  spoken[2].onend();
});

test('Web Audio queueing, graph start, suspension and cancelled playback use separate signals', () => {
  let now = 0, id = 0, graphTime = 0;
  const timers = new Map(), reports = [];
  const { CallPlaybackEngine } = readAudio({
    performance:{ now:() => now },
    setTimeout:fn => { timers.set(++id,fn); return id; }, clearTimeout:id => timers.delete(id),
  });
  const tick = () => { const callbacks = Array.from(timers.values()); timers.clear(); callbacks.forEach(fn => fn()); };
  const ctx = {
    state:'running', get currentTime() { return graphTime; }, destination:{},
    createBuffer:(_n,len,rate) => ({ duration:len/rate, getChannelData:() => new Float32Array(len) }),
    createBufferSource:() => ({ connect() {}, start() {}, stop() {} }),
    createGain:() => ({ gain:{ value:1 }, connect() {}, disconnect() {} }),
  };
  const playback = new CallPlaybackEngine({ onVoiceOutput:receipt => reports.push(receipt) });
  playback.attachContext(ctx);
  function enqueue(turnId, playbackSeq) {
    playback.noteEndpoint(turnId, now, 640);
    now += 400;
    playback.enqueueChunk({ turnId, voiceEpoch:playbackSeq, playbackSeq, measureOutput:true, engineId:cloud,
      pcm16Base64:'AQIDBA==', text:privateMarker });
  }
  enqueue('a',1);
  assert.equal(reports.length, 0);
  now += 16;
  tick();
  assert.equal(reports.length, 0);
  graphTime = 0.020;
  now += 16;
  tick();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].startedMs, 1072);
  assert.equal(reports[0].receivedMs, 1040);
  assert.doesNotMatch(JSON.stringify(reports[0]),/PRIVATE_SYNTHETIC|AQIDBA/);
  enqueue('b',2);
  playback.stopImmediate();
  graphTime += 1;
  tick();
  assert.equal(reports.length, 1);
  ctx.state = 'suspended';
  enqueue('c',3);
  now += 5050;
  tick();
  assert.equal(reports.length, 2);
  assert.equal(reports[1].failed,true);
  assert.equal(reports[1].startedMs,undefined);
  playback.dispose();
  assert.equal(timers.size,0);
});

test('RU and EN dashboard uses coarse timings, delayed P95 and collapsed reasons with no provider data', () => {
  const perf = createFeature({});
  const sample = perf.voice.begin(privateMarker);
  sample.recognized(privateMarker);
  sample.accepted(cloud);
  sample.clause();
  sample.emitted(web,false,false);
  sample.playback(448, 810, 980);
  sample.fallback(cloud,web,'rate_limited');
  const data = perf.snapshot();
  for (const [lang, heading, reason] of [['ru','От речи до звука','Лимит провайдера'], ['en','Speech to playback','Provider limit']]) {
    const states = [data,'ready',0];
    const h = (tag, props, ...children) => typeof tag === 'function' ? tag(props) : {tag, props, children};
    const tree = runInNewContext(client('05x-performance.js') + '\nDotsPerformanceSettings({})', {
      h, useState:() => [states.shift(), () => {}], useEffect:() => {}, SmallIcon:() => null,
      detectLocaleLang:() => lang, dotsText:(_t, en, ru) => lang === 'ru' ? ru : en,
    });
    const details = [];
    function walk(node) {
      if (node?.tag === 'details') details.push(node);
      for (const child of node?.children ?? []) walk(child);
    }
    walk(tree);
    assert.equal(details.length,1);
    assert.equal(details[0].props.open,undefined);
    assert.ok(JSON.stringify(tree).includes(heading));
    assert.ok(JSON.stringify(details).includes(reason));
    assert.doesNotMatch(JSON.stringify(details), /P95 0|P95 980|P95 448/);
    noContent(details);
  }
});

test('actual automatic fallback stays pinned across turns, reports its cause once and clears on onboarding reset', async t => {
  const f = await host(t, { fail:'fallback' });
  await f.audio('one');
  await f.audio('two');
  assert.ok(f.chunks.length > 1 && f.chunks.every(c => c.engineId === web));
  const stats = await f.read();
  assert.equal(stats.turns,2);
  assert.deepEqual(stats.changes,[{ reason:'unavailable', from:cloud, to:web, count:1 }]);
  assert.equal(stats.byEngine.find(e => e.id === web).count, 2);
  assert.equal(stats.timing.audio.count, 0);
  noContent(stats);
  assert.ok((await f.reset()).reset);
  assert.deepEqual(await f.read(), new VoicePerformance().snapshot());
});

test('a short PCM packet can drain before its first output receipt reaches the server', async t => {
  const f = await host(t);
  await f.audio('tiny');
  const { turnId, voiceEpoch, playbackSeq } = f.chunks[0];
  const last = f.chunks.at(-1);
  assert.ok((await f.control('playback_ended', { turnId, playbackSeq:last.playbackSeq })).ok);
  assert.ok((await f.control('voice_output', { turnId, voiceEpoch, playbackSeq,
    endpointMs:448, receivedMs:666, startedMs:687 })).ok);
  assert.equal((await f.read()).timing.started.p50Ms,687);
});

test('empty dashboard shows latency goals once, then only stages with actual samples', () => {
  const perf = createFeature({});
  const render = () => {
    const states = [perf.snapshot(), 'ready', 0];
    const h = (tag, props, ...children) => typeof tag === 'function' ? tag(props) : { tag, props, children };
    return JSON.stringify(runInNewContext(client('05x-performance.js') + '\nDotsPerformanceSettings({})', {
      h, useState: () => [states.shift(), () => {}], useEffect: () => {}, SmallIcon: () => null,
      detectLocaleLang: () => 'ru', dotsText: (_t, en, ru) => ru,
    }));
  };
  const blank = render();
  assert.match(blank, /Что измеряем/);
  assert.match(blank, /Карточка без модели/);
  assert.match(blank, /От конца речи до звука/);
  assert.doesNotMatch(blank, /Нет замеров|P95|медиана по замерам/);
  perf.elapsed('local', 23);
  const card = render();
  assert.match(card, /Карточка без модели/);
  assert.match(card, /23 мс/);
  assert.doesNotMatch(card, /Нет замеров|Выполнение подзадачи|Что измеряем/);
  perf.elapsed('lane', 120, false);
  assert.match(render(), /Выполнение подзадачи/);
});
