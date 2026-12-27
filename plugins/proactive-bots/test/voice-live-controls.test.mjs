import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { parseCallCommand } from '../core/voice-call/call-commands.js';
import {
  CallHttpController, CallSessionManager, DualBrainOrchestrator, TtsRouter, SpeculativePrewarmer,
} from '../core/voice-call/index.js';

const audioSource = readFileSync(new URL('../client/src/08-voice-call-audio.js', import.meta.url), 'utf8');
const { CallPlaybackEngine, DualHorizonSegmenter } = vm.runInNewContext(
  audioSource + '\n({ CallPlaybackEngine, DualHorizonSegmenter })', { setTimeout, clearTimeout },
);
const pending = () => new Promise(() => {});
async function fixture(t, { fastInvoker, transcribe, local = {}, prewarmer, redactor } = {}) {
  const repository = new MemoryProactiveRepository();
  const modelRouter = new ModelRouter();
  const eventBus = new ProactiveEventBus();
  const ramGuard = { check: async () => ({ allowed: true }) };
  const prompts = [];
  const orchestrator = new DualBrainOrchestrator({
    modelRouter, fastInvoker: async input => {
      prompts.push(input);
      if (fastInvoker) return fastInvoker(input);
      return '{"track":"fast_only"}\nПринесу карту и компас.';
    },
  });
  const manager = new CallSessionManager({
    modelRouter, repository, eventBus, orchestrator, ramGuard, redactor,
    localVoice: {
      status: async () => ({ sttModelId: 'test-stt' }),
      transcribeCallChunk: transcribe,
      ...local,
    },
    prewarmer,
    ttsRouter: new TtsRouter({ env: {}, ramGuard, defaultEngineId: 'browser-webspeech' }),
  });
  t.after(() => manager.dispose());
  const { callId } = await manager.startCall({ botId: 'alpha', language: 'ru' });
  const post = async payload => {
    const res = await new CallHttpController(manager).handleAudioChunk(new Request('https://dots.invalid/call/audio-chunk', {
      method: 'POST', body: JSON.stringify({ callId, ...payload }),
    }));
    assert.equal(res.status, 200);
    return res.json();
  };
  const live = [];
  eventBus.subscribe(frame => live.push(frame));
  const frames = type => live.filter(f => f.type === type).map(f => f.payload);
  return { manager, callId, post, frames, prompts, repository };
}

test('direct RU / EN commands distinguish explicit call controls from conversation and external chat', () => {
  for (const phrase of ['Прайм, можешь завершить звонок?', 'Давай закончим наш разговор.', 'Положи трубку, пожалуйста.',
    'Всё, спасибо, заверши этот звонок', 'Альфа, отбой!', 'Could you please hang up?', 'End this call now.',
    "OK, let's finish the call.", 'Please hang up the phone.']) {
    assert.equal(parseCallCommand(phrase, 'Альфа')?.kind, 'hangup', phrase);
  }
  for (const phrase of ['Не завершай звонок', 'Почему он сказал «положи трубку»?', 'Если я скажу «отбой», отключишься?',
    'Как завершить звонок?', 'Заверши звонок завтра', 'Не сохраняй это в чат', 'Пока', 'Спасибо', 'Do not hang up.',
    'Could you explain how to end the call?', 'If I say end the call', 'Save the file', 'Отправь в чат Telegram привет',
    'Send a note to the chat with John', 'Write in a Telegram chat', 'Hang up after taking notes']) {
    assert.equal(parseCallCommand(phrase), null, phrase);
  }
  assert.equal(parseCallCommand('Запиши в чат: «Заверши звонок»').text, 'Заверши звонок');
  assert.equal(parseCallCommand('Сохрани, пожалуйста, это мне в чат.').source, 'last');
  assert.equal(parseCallCommand('Напиши в чат: ответ').text, 'ответ');
  assert.equal(parseCallCommand('Положи, пожалуйста, трубку').kind, 'hangup');
  assert.equal(parseCallCommand('Сохрани в чате итоги нашего звонка.').source, 'summary');
  assert.equal(parseCallCommand('Save a summary of this call in the chat.').source, 'summary');
});

test('STT final writes one redacted local message with a receipt, no worker, no external post, no hangup', async t => {
  const { manager, callId, post, frames, repository, prompts } = await fixture(t, {
    transcribe: async ({ isPartial }) => ({ text: isPartial ? 'Заверши звонок' : 'Запиши мне в чат Dots: Встреча в 15:30 MARKER.', durationMs: 2000 }),
    redactor: { scrubString: s => s.replaceAll('MARKER', '[redacted]') },
  });
  const input = { turnId: 'spoken', audioBase64: 'AAAA', seq: 1 };
  await post({ ...input, isPartial: true });
  assert.equal(frames('call.ending').length, 0);
  assert.equal((await repository.listChatMessages('alpha')).length, 0);
  const receipts = await Promise.all([post(input), post(input)]);
  assert.equal(receipts.filter(r => r.noteSaved).length, 1);
  assert.equal(prompts.length, 0);
  const [note] = await repository.listChatMessages('alpha');
  assert.equal(note.text, 'Встреча в 15:30 [redacted].');
  assert.equal(note.callId, callId);
  assert.equal(note.role, 'assistant');
  assert.equal(note.metadata.tainted, true);
  assert.equal(note.metadata.source, 'voice_note');
  assert.deepEqual(frames('chat/message'), [note]);
  assert.equal(frames('call.fast.delta')[0].fullText, 'Сохранил в чате.');
  assert.equal(frames('call.tts.chunk').length, 1);
  assert.equal(frames('call.tts.chunk')[0].text.includes('MARKER'), false);
  assert.equal((await repository.listChatMessages('other')).length, 0);
  assert.ok(manager.getState(callId).activeTurnId);
  assert.equal(JSON.stringify(manager._sessions.get(callId).fullTranscript).includes('MARKER'), false);
});

test('save previous answer, user phrase, summary and a composed note without reading previous receipts', async t => {
  const { post, repository, prompts } = await fixture(t, {
    fastInvoker: ({ transcript }) => transcript === 'план похода' ? '1. Выбрать маршрут.\n2. Собрать вещи.' : 'Берём карту.',
  });
  await post({ text: 'Что взять с собой?' });
  await post({ text: 'Сохрани свой последний ответ в чат.' });
  await post({ text: 'Save what I just said in chat.' });
  await post({ text: 'Save that in our Dots chat' });
  await post({ text: 'Сохрани в чате итоги разговора' });
  await post({ text: 'Напиши мне в чат план похода' });
  const notes = await repository.listChatMessages('alpha');
  assert.deepEqual(notes.slice(0, 3).map(n => n.text), ['Берём карту.', 'Что взять с собой?', 'Берём карту.']);
  assert.match(notes[3].text, /Что взять с собой/);
  assert.doesNotMatch(notes[3].text, /Сохранил в чате/);
  assert.equal(notes[4].text, '1. Выбрать маршрут.\n2. Собрать вещи.');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].autoDeep, false);
  assert.match(prompts[1].systemPrompt, /standalone message/);
});

test('missing reference, unsuccessful storage and failed draft never produce false success or a worker action', async t => {
  const { post, frames, repository } = await fixture(t, { fastInvoker: () => { throw Error('provider offline'); } });
  assert.equal((await post({ text: 'Save this in chat' })).noteSaved, false);
  assert.equal((await post({ text: 'Write a short poem in chat' })).noteSaved, false);
  repository.appendChatMessage = async () => { throw Error('storage offline'); };
  assert.equal((await post({ text: 'Запиши в чат: Команда А.' })).noteSaved, false);
  assert.equal(frames('chat/message').length, 0);
  assert.equal(frames('call.deep.status').length, 0);
  assert.equal(frames('call.fast.delta').length, 3);
  assert.match(frames('call.fast.delta').at(-1).fullText, /Не удалось/);
});

test('voice hangup closes UI before slow summary, aborts inference, persists call once', async t => {
  const entered = Promise.withResolvers();
  let stopped = false;
  const { manager, callId, post, frames, repository } = await fixture(t, {
    fastInvoker: ({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => { stopped = true; resolve('late'); });
      entered.resolve();
    }),
  });
  const first = post({ turnId: 'a', text: 'Hello! Can we talk?' });
  await entered.promise;
  const saving = Promise.withResolvers(), release = Promise.withResolvers();
  const save = repository.saveCallRecord.bind(repository);
  repository.saveCallRecord = async record => { saving.resolve(); await release.promise; return save(record); };
  const last = post({ turnId: 'b', text: 'Could you hang up?' });
  await saving.promise;
  assert.equal(stopped, true);
  assert.equal(frames('call.ending').length, 1);
  assert.equal(manager.getState().activeCall, null);
  assert.equal(frames('call.ended').length, 0);
  release.resolve();
  assert.equal((await last).reason, 'voice_hangup');
  assert.equal((await first).aborted, true);
  assert.equal(frames('call.ended').length, 1);
  assert.equal((await repository.getCallRecord(callId)).reason, 'voice_hangup');
  assert.equal(frames('call.tts.chunk').length, 0);
});

test('mute invalidates unfinished STT, hold admits only intentional push-to-talk and keeps output silent', async t => {
  const stt = Promise.withResolvers(), entered = Promise.withResolvers();
  const { manager, callId, post, frames } = await fixture(t, {
    transcribe: ({ audio }) => {
      if (audio === 'AA==') { entered.resolve(); return stt.promise; }
      return { text: 'Запиши в чат: Тест' };
    },
  });
  const old = post({ audioBase64: 'AA==', turnId: 'old' });
  await entered.promise;
  await manager.handleControl({ callId, action: 'mute', muted: true });
  await manager.handleControl({ callId, action: 'mute', muted: false });
  stt.resolve({ text: 'Положи трубку' });
  assert.equal((await old).reason, 'capture_changed');
  await manager.handleControl({ callId, action: 'hold', held: true });
  assert.equal((await post({ audioBase64: 'Aw==' })).reason, 'on_hold');
  assert.equal((await post({ audioBase64: 'Aw==', pushToTalk: true })).noteSaved, true);
  assert.equal(manager.getState(callId).state, 'HOLD');
  assert.equal(frames('call.tts.chunk').length, 0);
});

test('a late final transcript cannot hang up a newer turn and model action headers cannot switch speakers', async t => {
  const old = Promise.withResolvers(), started = Promise.withResolvers();
  const { manager, callId, post, frames } = await fixture(t, {
    transcribe: () => { started.resolve(); return old.promise; },
    fastInvoker: () => '{"track":"action","action":"switch_voice","params":{"engineId":"browser-webspeech","voice":"Yuri"}}\nЯ здесь.',
  });
  const first = post({ turnId: 'a', audioBase64: 'AA==' });
  await started.promise;
  await post({ turnId: 'b', text: 'Ты на связи?' });
  old.resolve({ text: 'Заверши звонок' });
  assert.equal((await first).reason, 'superseded_final');
  assert.equal(manager._sessions.get(callId).voiceEpoch, 0);
  assert.equal(frames('call.config.updated').length, 0);
  assert.equal(frames('call.tts.chunk').length, 1);
  assert.ok(Number.isFinite(frames('call.tts.chunk')[0].ttfaMs));
});

test('slow setup and memory probes do not block conversation and late results cannot revive ended sessions', { timeout: 3500 }, async t => {
  const read = Promise.withResolvers();
  const prewarmer = new SpeculativePrewarmer({ readOnlyProbes: [{ id: 'timeout', readOnly: true, fn: () => read.promise }] });
  const { post, callId } = await fixture(t, { local: { prepareModel: pending }, prewarmer });
  const reply = await post({ text: 'Когда мы выходим?', turnId: 'slow' });
  assert.equal(reply.spokenText, 'Принесу карту и компас.');
  await post({ text: 'Заверши звонок' });
  read.resolve([]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prewarmer.getHotContext(callId, 'slow'), null);
});

test('Web Speech defers first clause for quality, pins a single voice across languages and fails closed on device loss', t => {
  let voices = [], changed;
  const heard = [], results = [];
  const env = {
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    speechSynthesis: {
      addEventListener(_type, fn) { changed = fn; },
      removeEventListener() {}, getVoices: () => voices,
      speak(utterance) { heard.push(utterance); }, cancel() {},
    },
  };
  const playback = new CallPlaybackEngine({ env, onVoiceResult: r => results.push(r) });
  t.after(() => playback.dispose());
  const say = (text, opts = {}) => playback.enqueueChunk({
    turnId: 'one', voiceEpoch: 0, text, engineId: 'browser-webspeech', voice: 'Milena',
    lang: 'ru-RU', voiceExplicit: false, localOnly: true, ...opts,
  });
  say('Привет.');
  say('API.', { lang: 'en-US' });
  assert.equal(heard.length, 0);
  const premium = { name: 'Катя (Premium)', lang: 'ru-RU', voiceURI: 'ru-premium', localService: true };
  const basic = { name: 'Milena', lang: 'ru-RU', voiceURI: 'ru', localService: true };
  const remote = { name: 'Yuri', lang: 'ru-RU', voiceURI: 'remote', localService: false };
  voices = [basic, remote, premium, { name: 'Samantha', lang: 'en-US', localService: true }];
  changed();
  assert.equal(heard.length, 2);
  assert.ok(heard.every(u => u.voice === premium && u.lang === 'ru-RU'));
  heard.forEach(u => u.onend());
  voices = [remote, basic, { ...premium }];
  say('New language', { lang: 'en-US', voice: 'Samantha', voiceExplicit: true });
  assert.equal(heard[2].voice.voiceURI, 'ru-premium');
  heard[2].onend();
  voices = [remote, basic];
  say('Не переключаться.');
  assert.equal(results.at(-1).ok, false);
  assert.equal(heard.length, 3);
  say('Новая настройка', { voiceEpoch: 1, voiceExplicit: true });
  assert.equal(heard[3].voice, basic);
  say('Устаревший фрагмент');
  assert.equal(heard.length, 4);
  voices = [remote];
  say('Не отправлять в облако.', { voiceEpoch: 2, voice: 'Yuri', voiceExplicit: true });
  assert.equal(heard.length, 4);
  assert.equal(results.at(-1).ok, false);
});

test('reset between microphones drops all pre-roll audio and preserves unique turn identifiers', () => {
  const segmenter = new DualHorizonSegmenter({ minVoicedFrames: 1 });
  segmenter.pushFrame(new Float32Array(512).fill(0.9), false);
  segmenter.reset();
  segmenter.pushFrame(new Float32Array(512).fill(0.2), true);
  const first = segmenter.flush();
  assert.equal(first.samples.length, 512);
  segmenter.pushFrame(new Float32Array(512).fill(0.2), true);
  assert.notEqual(segmenter.flush().turnId, first.turnId);
});

test('final speech preempts speculative STT and hangup aborts both stalled STT and model warmup', { timeout: 2000 }, async t => {
  const started = Promise.withResolvers(), final = Promise.withResolvers();
  let prepareSignal;
  const { manager, post, callId } = await fixture(t, {
    local: { prepareModel: async (_id, signal) => { prepareSignal = signal; } },
    transcribe: async ({ isPartial }, signal) => {
      (isPartial ? started : final).resolve(signal);
      return pending();
    },
  });
  const a = post({ turnId: 'ping', audioBase64: 'AA==', isPartial: true });
  const partialSignal = await started.promise;
  const b = post({ turnId: 'ping', audioBase64: 'AAAA' });
  const finalSignal = await final.promise;
  assert.equal(partialSignal.aborted, true);
  assert.equal((await a).ignored, true);
  await manager.endCall(callId);
  assert.equal(prepareSignal.aborted, true);
  assert.equal(finalSignal.aborted, true);
  assert.equal((await b).reason, 'call_ended');
});

test('queue drain in a synthesis gap does not end the turn or block further interruption', { timeout: 2000 }, async t => {
  const next = Promise.withResolvers();
  const { manager, callId, post, frames } = await fixture(t, {
    fastInvoker: async function* () {
      yield 'Первая длинная фраза закончилась. ';
      await next.promise;
      yield 'Вот вторая фраза.';
    },
  });
  const sent = Promise.withResolvers();
  manager.eventBus.subscribeTopic('call.tts.chunk', () => sent.resolve());
  const turn = post({ turnId: 'gap', text: 'Какой маршрут?' });
  await sent.promise;
  await manager.handleControl({ callId, action: 'playback_ended', turnId: 'gap' });
  assert.equal(manager.getState(callId).activeTurnId, 'gap');
  next.resolve();
  await turn;
  assert.ok(frames('call.tts.chunk').length > 1);
  assert.equal(frames('call.fast.delta').at(-1).playbackPending, true);
  assert.equal(manager.getState(callId).state, 'FAST_SPEAKING');
  await manager.handleControl({ callId, action: 'playback_ended', turnId: 'gap' });
  assert.equal(manager.getState(callId).state, 'LISTENING');
});

test('switching into local-only mode also restricts speech, including manual cloud selection', async t => {
  const { manager, callId, post, frames } = await fixture(t);
  await manager.handleControl({ callId, action: 'switch_brain', policy: { billingPolicy: 'free_only' } });
  await post({ turnId: 'local', text: 'Запиши в чат: Карта' });
  assert.equal(frames('call.tts.chunk').at(-1).localOnly, true);
  await assert.rejects(manager.handleControl({ callId, action: 'switch_voice', engineId: 'yandex-speechkit-v3' }), /local-only/);
  assert.equal(manager.getState(callId).tts.engineId, 'browser-webspeech');
});

test('a late manual voice check cannot override the latest selection', async t => {
  const { manager, callId } = await fixture(t);
  const old = Promise.withResolvers();
  let attempts = 0;
  manager.ramGuard.check = async () => ++attempts === 1 ? old.promise : { allowed: true };
  const change = voice => manager.handleControl({ callId, action: 'switch_voice', engineId: 'browser-webspeech', voice });
  const first = change('Milena');
  await change('Yuri');
  old.resolve({ allowed: true });
  assert.equal((await first).stale, true);
  assert.equal(manager.getState(callId).tts.voice, 'Yuri');
});

test('command-only calls keep local notes out of automatic model summaries', async t => {
  const { manager, callId, post, repository } = await fixture(t);
  let requests = 0;
  manager.ctx = { llm: { prepareCall() { requests++; } } };
  manager.orchestrator.ctx = manager.ctx;
  await post({ turnId: 'one', text: 'Write in chat: CODEWORD' });
  await post({ turnId: 'end', text: 'Hang up' });
  assert.equal(requests, 0);
  const record = await repository.getCallRecord(callId);
  assert.doesNotMatch(record.summary, /CODEWORD/);
  assert.match(record.transcript[0].text, /CODEWORD/);
});

test('a placeholder STT status defers to the actual adapter selection', async t => {
  const seen = [];
  const { manager, callId, post } = await fixture(t, {
    local: { status: async () => ({ sttModelId: 'default' }), prepareModel: async id => { seen.push(id); } },
    transcribe: ({ modelId }) => { seen.push(modelId); return { modelId: 'actual-stt', text: 'Привет.' }; },
  });
  await post({ turnId: 'recognize', audioBase64: 'AA==' });
  assert.deepEqual(seen, [undefined, undefined]);
  assert.equal(manager.getState(callId).sttModelId, 'actual-stt');
});
