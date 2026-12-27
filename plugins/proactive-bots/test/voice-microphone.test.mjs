import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';

const source = (await Promise.all([
  '08-voice-call-audio.js', '08b-microphone.js', '09-voice-call-overlay.js',
].map(file => readFile(new URL('../client/src/' + file, import.meta.url), 'utf8')))).join('\n');

function loadClient(extras = {}) {
  return runInNewContext(source + '\n({CallAudioPipeline, ComposerDictationCapture, CallMicrophonePreference, CallInputSelect, CallVoicePicker, VoiceCallOverlay})', {
    Float32Array, Uint8Array, DataView, Buffer,
    dotsText: (t, en, ru) => t.lang === 'ru' ? ru : en,
    h: (type, props, ...children) => ({ type, props, children }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: current => ({ current }),
    ...extras,
  });
}

const { CallAudioPipeline, ComposerDictationCapture } = loadClient();
const input = (deviceId, label = deviceId) => ({ kind: 'audioinput', deviceId, label });
const speech = () => new Float32Array(512).fill(0.25);
const streamFor = id => {
  const track = Object.assign(new EventTarget(), {
    enabled: true, label: id + ' microphone', getSettings: () => ({ deviceId: id }),
    stopped: 0, stop() { this.stopped++; this.readyState = 'ended'; },
  });
  return { track, getTracks: () => [track], getAudioTracks: () => [track] };
};

function microphoneFixture() {
  const streams = [], requests = [], states = [], chunks = [], storage = new Map(), contexts = [];
  const media = Object.assign(new EventTarget(), {
    inventory: [input('default'), input('built-in'), input('headset', 'USB headset')],
    async enumerateDevices() { return this.inventory; },
    async getUserMedia(constraints) {
      requests.push(constraints);
      const stream = streamFor(constraints.audio.deviceId?.exact || 'built-in');
      streams.push(stream);
      return stream;
    },
  });
  const node = () => ({ connect() {}, disconnect() { this.disconnected = true; } });
  class AudioContext {
    constructor() { contexts.push(this); }
    sampleRate = 16000;
    state = 'running';
    createMediaStreamSource = node;
    createScriptProcessor() { return this.processor = node(); }
    createGain() { return { ...node(), gain: {} }; }
    async close() { this.state = 'closed'; }
  }
  const env = {
    AudioContext, navigator: { mediaDevices: media },
    localStorage: {
      getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
  };
  const make = options => new CallAudioPipeline({
    env, onMicrophoneChange: value => states.push(value), onSegment: value => chunks.push(value), ...options,
  });
  return { env, streams, requests, states, chunks, storage, contexts, media, make };
}

test('composer dictation uses the saved headset, drops interrupted takes and waits for an explicit restart', async () => {
  const { env, requests, storage, media, streams, contexts } = microphoneFixture();
  storage.set('dots.call.microphone.v1', 'headset');
  let interruptions = 0;
  for (const reason of ['ended', 'mute', 'devicechange']) {
    const take = new ComposerDictationCapture({ env, onInterrupt: () => interruptions++ });
    assert.equal(await take.start(), true);
    assert.equal(requests.at(-1).audio.deviceId.exact, 'headset');
    const track = streams.at(-1).track;
    for (let n = 0; n < 6; n++) take.processor.onaudioprocess({ inputBuffer: { getChannelData: speech } });
    assert.ok(take.totalSamples >= 1600);
    if (reason === 'devicechange') {
      media.inventory = [input('built-in')];
      media.dispatchEvent(new Event('devicechange'));
      await tick();
    } else track.dispatchEvent(new Event(reason));
    assert.equal(take.active, false);
    assert.equal((await take.stop()).audioBase64, '');
    assert.equal(track.stopped, 1);
    assert.equal(contexts.at(-1).state, 'closed');
    track.dispatchEvent(new Event('ended'));
    media.dispatchEvent(new Event('devicechange'));
  }
  await tick();
  assert.equal(interruptions, 3);
  assert.equal(requests.length, 3);
  assert.deepEqual([...storage.values()], ['headset']);
});

test('composer rejects device substitution and keeps permission and device failures local', async () => {
  const { env, storage, media } = microphoneFixture();
  storage.set('dots.call.microphone.v1', 'headset');
  const stream = streamFor('built-in');
  media.getUserMedia = async () => stream;
  await assert.rejects(new ComposerDictationCapture({ env }).start(), { name:'NotFoundError' });
  assert.equal(stream.track.stopped, 1);
  let requests = 0;
  media.getUserMedia = async ({ audio }) => {
    assert.equal(audio.deviceId.exact, 'headset');
    requests++;
    throw Object.assign(new Error('missing'), { name:'OverconstrainedError' });
  };
  await assert.rejects(new ComposerDictationCapture({ env }).start(), { name:'OverconstrainedError' });
  assert.equal(requests, 1);
  assert.deepEqual([...storage.values()], ['headset']);
});

test('live input selection stays local, reuses playing context, and persists only the explicit device ID', async () => {
  const { make, requests, contexts, streams, storage, media, states, env } = microphoneFixture();
  media.inventory.push(input(''), input('headset', 'USB headset'), { kind: 'videoinput', deviceId: 'camera' });
  const shared = new env.AudioContext();
  const pipe = make({ playbackEngine: { ensureContext: () => shared } });
  await pipe.start();
  assert.equal(requests[0].video, false);
  assert.equal(requests[0].audio.deviceId, undefined);
  await pipe.selectMicrophone('headset');
  await tick();
  assert.equal(streams[0].track.stopped, 1);
  assert.equal(requests[1].audio.deviceId.exact, 'headset');
  assert.equal(requests[1].audio.echoCancellation, true);
  assert.equal(states.at(-1).activeLabel, 'headset microphone');
  assert.deepEqual(Array.from(states.at(-1).inputs, i => i.id), ['built-in', 'headset']);
  assert.deepEqual([...storage.values()], ['headset']);
  await pipe.dispose();
  assert.equal(streams[1].track.stopped, 1);
  assert.equal(shared.state, 'running');
  assert.equal(contexts.length, 1);
  const next = make();
  await next.start();
  assert.equal(requests.at(-1).audio.deviceId.exact, 'headset');
  await next.selectMicrophone('');
  assert.equal(storage.size, 0);
  assert.equal(requests.at(-1).audio.deviceId, undefined);
  await next.dispose();
  assert.equal(contexts.at(-1).state, 'closed');
});

test('headset removal never opens a different device, exact replug resumes, and hangup removes listeners', async () => {
  const { make, requests, media, streams, states } = microphoneFixture();
  const pipe = make({ deviceId: 'headset' });
  await pipe.start();
  await tick();
  media.inventory = [input('built-in')];
  media.dispatchEvent(new Event('devicechange'));
  await tick();
  assert.equal(pipe.active, false);
  assert.equal(states.at(-1).status, 'missing');
  assert.equal(streams[0].track.stopped, 1);
  assert.equal(requests.length, 1);
  media.inventory.push(input('headset'));
  media.dispatchEvent(new Event('devicechange'));
  await tick();
  assert.equal(pipe.active, true);
  assert.equal(requests[1].audio.deviceId.exact, 'headset');
  streams[1].track.dispatchEvent(new Event('ended'));
  await tick();
  assert.equal(pipe.active, false);
  assert.equal(requests.length, 2);
  await pipe.dispose();
  media.dispatchEvent(new Event('devicechange'));
  await tick();
  assert.equal(requests.length, 2);
});

test('system default recovers after ended, while denial never falls back or reprompts on a device update', async () => {
  const { make, requests, media, streams, states } = microphoneFixture();
  const pipe = make();
  await pipe.start();
  streams[0].track.dispatchEvent(new Event('ended'));
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(pipe.active, true);
  let prompts = 0;
  media.getUserMedia = async () => {
    prompts++;
    throw Object.assign(new Error('private device label'), { name: 'NotAllowedError' });
  };
  await assert.rejects(pipe.selectMicrophone('headset'));
  media.dispatchEvent(new Event('devicechange'));
  await tick();
  assert.equal(prompts, 1);
  assert.equal(states.at(-1).status, 'denied');
  assert.doesNotMatch(JSON.stringify(states), /private device label/);
  assert.equal(pipe.active, false);
  await pipe.dispose();
});

test('only the system route follows a new headset without an ended event, OS mute clears partial audio', async () => {
  const { make, requests, media, streams, states } = microphoneFixture();
  const pipe = make();
  await pipe.start();
  await tick();
  media.inventory[0] = input('default', 'Default headset');
  media.dispatchEvent(new Event('devicechange'));
  await tick();
  assert.equal(streams[0].track.stopped, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].audio.deviceId, undefined);
  await pipe.selectMicrophone('headset');
  await tick();
  media.inventory[0] = input('default', 'Default built-in');
  media.dispatchEvent(new Event('devicechange'));
  await tick();
  assert.equal(requests.length, 3);
  const track = streams.at(-1).track;
  for (let i = 0; i < 10; i++) pipe.ingestSamples(speech());
  track.muted = true;
  track.dispatchEvent(new Event('mute'));
  assert.equal(pipe.flushSegment(), null);
  assert.equal(states.at(-1).status, 'interrupted');
  track.muted = false;
  track.dispatchEvent(new Event('unmute'));
  assert.equal(states.at(-1).status, 'ready');
  assert.ok(pipe.processor);
  await pipe.dispose();
});

test('mute and hold disable the track, discard partial samples and ignore stale processors, including during switching', async () => {
  const { make, streams, requests, chunks } = microphoneFixture();
  const pipe = make();
  await pipe.start();
  const old = pipe.processor.onaudioprocess;
  pipe.ingestSamples(new Float32Array(600).fill(0.2));
  pipe.setMuted(true);
  assert.equal(streams[0].track.enabled, false);
  assert.equal(pipe.remainder.length, 0);
  pipe.setHold(true);
  pipe.setMuted(false);
  assert.equal(streams[0].track.enabled, false);
  await pipe.selectMicrophone('headset');
  assert.equal(streams[0].track.stopped, 1);
  assert.equal(requests.length, 1);
  pipe.setHold(false);
  await tick();
  assert.equal(streams[1].track.enabled, true);
  for (let i = 0; i < 10; i++) old({ inputBuffer: { getChannelData: speech } });
  assert.equal(pipe.flushSegment(), null);
  for (let i = 0; i < 10; i++) pipe.processor.onaudioprocess({ inputBuffer: { getChannelData: speech } });
  pipe.setHold(true, { flush: true });
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].isPartial, false);
  assert.equal(streams[1].track.enabled, false);
  await pipe.dispose();
});

test('pending permission and worklet loads cannot revive a previous stream or corrupt its replacement', async () => {
  const { make, env, media } = microphoneFixture();
  const first = Promise.withResolvers(), moduleLoad = Promise.withResolvers();
  const old = streamFor('old'), upcoming = streamFor('headset'), final = streamFor('last');
  const shared = new env.AudioContext();
  let modules = 0;
  shared.audioWorklet = { addModule() { modules++; return moduleLoad.promise; } };
  const messages = [];
  Object.assign(env, {
    Blob, URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    AudioWorkletNode: class {
      port = { postMessage: value => messages.push(value), close() {} };
      connect() {} disconnect() {}
    },
  });
  media.getUserMedia = ({ audio }) => ({ old: first.promise, headset: upcoming, last: final })[audio.deviceId.exact];
  const pipe = make({ playbackEngine: { ensureContext: () => shared } });
  const oldStart = pipe.selectMicrophone('old');
  const nextStart = pipe.selectMicrophone('headset');
  await tick();
  const finalStart = pipe.selectMicrophone('last');
  await tick();
  first.resolve(old);
  moduleLoad.resolve();
  assert.equal(await oldStart, false);
  assert.equal(await nextStart, false);
  assert.equal(await finalStart, true);
  assert.equal(modules, 1);
  assert.equal(old.track.stopped, 1);
  assert.equal(upcoming.track.stopped, 1);
  assert.equal(final.track.stopped, 0);
  pipe.setMuted(true);
  pipe.setMuted(false);
  await pipe.dispose();
  assert.deepEqual(messages, ['stop', 'stop']);
  assert.equal(final.track.stopped, 1);
});

test('settings expose localized input options, prompt only on explicit request and immediately release the probe', async () => {
  const { env, media, requests, streams } = microphoneFixture();
  const cleanup = [];
  const { CallMicrophonePreference, CallInputSelect } = loadClient({
    ...env, useEffect: effect => cleanup.push(effect()),
  });
  const t = { lang: 'ru' };
  const view = CallMicrophonePreference({ t });
  await tick();
  assert.equal(requests.length, 0);
  const button = view.children.find(child => child?.type === 'button');
  await button.props.onClick();
  assert.equal(streams[0].track.stopped, 1);
  const select = CallInputSelect({ t, inputs: [{ id: 'headset', label: 'USB headset' }], selected: '' });
  assert.equal(select.props['aria-label'], 'Микрофон');
  assert.equal(select.children.at(-1).children[0], 'USB headset');
  cleanup.forEach(fn => fn());
  media.dispatchEvent(new Event('devicechange'));
  assert.equal(requests.length, 1);
});

test('overlay drops audio on blur, submits PTT on Space release, and cleans up only its final error toast', async () => {
  const { env, streams, requests, contexts } = microphoneFixture();
  const window = new EventTarget();
  const cleanup = [], sent = [], toasts = [];
  const { VoiceCallOverlay } = loadClient({
    ...env, window, clearTimeout, useEffect: effect => cleanup.push(effect()),
    useStore: store => store.state, resolveDotsTranslator: (_, t) => t,
    useDismissibleLayer() {}, applyDotsAppearanceStyle: () => ({}), formatDurationSec: () => '0',
    DEFAULT_TTS_ENGINES: [], PRIME_BOT_ID: 'prime', Badge() {}, SmallIcon() {}, BotMascotAvatar() {},
  });
  const store = {
    state: { bots: [], call: { active: true, callId: 'live', onHold: true, state: 'hold' } },
    setState(fn) { this.state = fn(this.state); },
    setCallLevels() {}, onTtsChunk: () => () => {}, onDeepCard: () => () => {},
    async sendCallAudioChunk(payload) { sent.push(payload); throw new Error('device details'); },
    showToast(message) { this.state.toast = { id: 1, message }; toasts.push(message); },
    dismissToast() { this.state.toast = null; },
  };
  VoiceCallOverlay({ store, t: key => key });
  const key = type => window.dispatchEvent(Object.assign(new Event(type), { code: 'Space' }));
  const speak = n => {
    for (let i = 0; i < n; i++) contexts[0].processor.onaudioprocess({ inputBuffer: { getChannelData: speech } });
  };
  assert.equal(requests.length, 0);
  key('keydown');
  await tick();
  speak(10);
  window.dispatchEvent(new Event('blur'));
  assert.equal(streams[0].track.enabled, false);
  assert.equal(store.state.call.pttActive, false);
  assert.equal(sent.length, 0);
  key('keydown');
  speak(65);
  await tick();
  assert.ok(sent.some(segment => segment.isPartial));
  assert.equal(toasts.length, 0);
  key('keyup');
  await tick();
  assert.equal(sent.at(-1).isPartial, false);
  assert.equal(sent.at(-1).pushToTalk, true);
  assert.doesNotMatch(JSON.stringify(sent), /deviceId|activeLabel|headset/);
  assert.equal(toasts.length, 1);
  assert.doesNotMatch(toasts[0], /device details/);
  assert.equal(streams[0].track.enabled, false);
  cleanup.forEach(fn => fn?.());
  key('keydown');
  assert.equal(streams[0].track.stopped, 1);
  assert.equal(store.state.call.pttActive, false);
  assert.equal(store.state.toast, null);
});

test('native headset and desktop rates yield exactly one second of 16 kHz speech across uneven blocks', () => {
  for (const rate of [8000, 16000, 24000, 44100, 48000, 96000]) {
    const pipe = microphoneFixture().make();
    pipe.active = true;
    pipe.rate = rate;
    for (let offset = 0; offset < rate; offset += 512) {
      pipe.ingestSamples(new Float32Array(Math.min(512, rate - offset)).fill(0.25));
    }
    const final = pipe.flushSegment();
    const samples = (final.wavBytes.length - 44) / 2 + pipe.remainder.length;
    assert.equal(samples, 16000, String(rate));
  }
});

test('voice picker offers installed speakers for the current language and separates provider presets', () => {
  let state;
  const saved = [];
  const { CallVoicePicker } = loadClient({
    useState: initial => [state ?? initial, value => { state = value; }],
    useEffect: effect => effect(),
    speechSynthesis: { getVoices: () => [
      { name: 'Milena', lang: 'ru-RU', localService: true },
      { name: 'Milena', lang: 'ru-RU', localService: true },
      { name: 'Premium', lang: 'en-US', localService: true },
      { name: 'Remote', lang: 'ru-RU', localService: false },
    ] },
  });
  const view = engine => CallVoicePicker({
    engine, call: { callId: 'live', language: 'ru', actualVoice: 'Milena' },
    t: { lang: 'ru' }, onSelect: (...args) => saved.push(args),
  });
  const browser = { id: 'browser-webspeech' };
  view(browser);
  const select = view(browser).children[1];
  assert.deepEqual(select.children.map(option => option.props.value), ['system-default', 'Milena']);
  assert.equal(select.props.value, 'Milena');
  select.props.onChange({ target: { value: 'system-default' } });
  const provider = view({ id: 'test-tts', voices: ['one', 'two'] }).children[1];
  provider.props.onChange({ target: { value: 'two' } });
  assert.deepEqual(saved, [['browser-webspeech', 'system-default'], ['test-tts', 'two']]);
});

test('unplug while opening an explicit input rejects a late track before any processor can hear it', async () => {
  const { make, media, requests, states, contexts } = microphoneFixture();
  const first = Promise.withResolvers();
  const original = media.getUserMedia.bind(media);
  media.getUserMedia = () => first.promise;
  const pipe = make({ deviceId: 'headset' });
  const pending = pipe.start();
  await tick();
  media.inventory = [input('built-in')];
  media.dispatchEvent(new Event('devicechange'));
  await tick();
  const late = streamFor('headset');
  first.resolve(late);
  assert.equal(await pending, false);
  assert.equal(late.track.stopped, 1);
  assert.equal(contexts.length, 0);
  assert.equal(states.at(-1).status, 'missing');
  media.getUserMedia = original;
  media.inventory.push(input('headset'));
  media.dispatchEvent(new Event('devicechange'));
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].audio.deviceId.exact, 'headset');
  assert.equal(pipe.active, true);
  await pipe.dispose();
});

test('default route changes during opening coalesce without a second pending permission request', async () => {
  for (const denied of [false, true]) {
    const { make, media, states } = microphoneFixture();
    const first = Promise.withResolvers();
    const old = streamFor('display');
    const next = streamFor('headset');
    let attempts = 0;
    media.getUserMedia = () => ++attempts === 1 ? first.promise : next;
    media.inventory[0] = input('default', 'Monitor');
    const pipe = make();
    const pending = pipe.start();
    await tick();
    for (const label of ['Internal', 'USB headset']) {
      media.inventory[0] = input('default', label);
      media.dispatchEvent(new Event('devicechange'));
      await tick();
    }
    assert.equal(attempts, 1);
    if (denied) {
      first.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
      await assert.rejects(pending);
      assert.equal(attempts, 1);
      assert.equal(states.at(-1).status, 'denied');
    } else {
      first.resolve(old);
      await pending;
      await tick();
      assert.equal(old.track.stopped, 1);
      assert.equal(attempts, 2);
      assert.equal(pipe.track, next.track);
      assert.ok(!states.some(s => s.activeLabel === old.track.label && s.status === 'ready'));
    }
    await pipe.dispose();
  }
});

test('ended followed by devicechange preserves one ongoing system-route turn and its partial sequence', async () => {
  const { make, media, streams, chunks } = microphoneFixture();
  const floor = [];
  const pipe = make({ onSpeechChange: active => floor.push(active) });
  await pipe.start();
  await tick();
  for (let i = 0; i < 45; i++) pipe.ingestSamples(speech());
  assert.equal(chunks.length, 1);
  assert.ok(chunks[0].isPartial);
  const updated = Promise.withResolvers();
  streams[0].track.dispatchEvent(new Event('ended'));
  media.inventory[0] = input('default', 'New route');
  media.enumerateDevices = () => updated.promise;
  media.dispatchEvent(new Event('devicechange'));
  await tick();
  updated.resolve(media.inventory);
  await tick();
  assert.equal(streams.length, 2);
  assert.equal(streams[0].track.stopped, 1);
  for (let i = 0; i < 8; i++) pipe.ingestSamples(speech());
  const final = pipe.flushSegment();
  assert.equal(final.turnId, chunks[0].turnId);
  assert.equal(final.seq, chunks[0].seq + 1);
  assert.equal(final.wavBytes.length, 44 + 53 * 1024);
  assert.deepEqual(floor, [true, false]);
  await pipe.dispose();
});

test('a failed input replacement, mute, hold or hangup discards buffered speech and cannot restore a previous turn', async () => {
  for (const action of ['deny', 'mute', 'hold', 'hangup']) {
    const { make, media, chunks } = microphoneFixture();
    const pipe = make();
    await pipe.start();
    for (let i = 0; i < 10; i++) pipe.ingestSamples(speech());
    const waiting = Promise.withResolvers();
    media.getUserMedia = () => waiting.promise;
    const opening = pipe.selectMicrophone('headset');
    const replacement = streamFor('headset');
    if (action === 'deny') {
      waiting.reject(Object.assign(new Error('denied'), { name:'NotAllowedError' }));
      await assert.rejects(opening);
    } else {
      if (action === 'mute') pipe.setMuted(true);
      if (action === 'hold') pipe.setHold(true);
      if (action === 'hangup') await pipe.dispose();
      waiting.resolve(replacement);
      await opening;
      if (action === 'hangup') assert.equal(replacement.track.stopped, 1);
      else assert.equal(replacement.track.enabled, false);
    }
    assert.equal(pipe.flushSegment(), null, action);
    assert.deepEqual(chunks, []);
    await pipe.dispose();
  }
});
