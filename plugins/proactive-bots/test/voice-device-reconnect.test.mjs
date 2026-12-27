import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { client } from './voice-duplex-ui.mjs';

const route = id => ({ kind:'audioinput', deviceId:'default', groupId:id, label:'Default' });
const input = deviceId => ({ kind:'audioinput', deviceId, label:deviceId });
const packet = (turnId, playbackSeq) => ({
  turnId, playbackSeq, voiceEpoch:1, text:'Test.', sampleRate:16000,
  audioBase64:Buffer.alloc(6400, 7).toString('base64'),
});

function fixture(t) {
  const tracks = [], requests = [], contexts = [], sources = [], chunks = [], issues = [];
  const timers = new Map();
  let time = 0, index = 0;
  const media = Object.assign(new EventTarget(), {
    inputs:[route('internal'), input('internal'), input('usb')],
    async enumerateDevices() { return this.inputs; },
    async getUserMedia({ audio }) {
      requests.push(audio.deviceId?.exact || 'system');
      if (this.wait) return this.wait.promise;
      const id = audio.deviceId?.exact || this.inputs[0]?.groupId || this.inputs[1]?.deviceId;
      return this.stream(id);
    },
    stream(id) {
      const track = Object.assign(new EventTarget(), {
        enabled:true, readyState:'live', label:id, getSettings:() => ({ deviceId:id }),
        stop() { this.readyState = 'ended'; },
        end() { this.stop(); this.dispatchEvent(new Event('ended')); },
      });
      tracks.push(track);
      return { getAudioTracks:() => [track], getTracks:() => [track] };
    },
    async change(...inputs) {
      this.inputs = inputs;
      this.dispatchEvent(new Event('devicechange'));
      await tick();
    },
  });
  const node = () => ({ connect() {}, disconnect() { this.disconnected = true; } });
  const { CallAudioPipeline, CallPlaybackEngine } = client({
    performance:{ now:() => time },
    setTimeout(fn, duration) { timers.set(++index, { fn, at:time + duration }); return index; },
    clearTimeout(id) { timers.delete(id); },
    navigator:{ mediaDevices:media },
    AudioContext:class extends EventTarget {
      constructor() { super(); contexts.push(this); }
      sampleRate = 16000;
      state = 'running';
      currentTime = 0;
      createGain() { return { ...node(), gain:{} }; }
      createMediaStreamSource = node;
      createScriptProcessor = node;
      createBuffer(_, length, rate) { return { duration:length / rate, getChannelData:() => new Float32Array(length) }; }
      createBufferSource() {
        return { ...node(), start() { sources.push(this); }, stop() { this.stopped = true; } };
      }
      change(state) { this.state = state; this.dispatchEvent(new Event('statechange')); }
      async close() { this.change('closed'); }
    },
  });
  const playback = new CallPlaybackEngine({ onPlaybackIssue:issue => issues.push(issue) });
  const pipe = new CallAudioPipeline({ playbackEngine:playback, onSegment:seg => chunks.push(seg) });
  function advance(ms, runTimers = true) {
    time += ms;
    if (!runTimers) return;
    for (const [id, { fn, at }] of [...timers]) if (at <= time && timers.delete(id)) fn();
  }
  function speak(n, amp) {
    for (let i = 0; i < n; i++) pipe.processor.onaudioprocess({ inputBuffer:{ getChannelData:() => new Float32Array(512).fill(amp) } });
  }
  t.after(async () => {
    await pipe.dispose();
    playback.dispose();
    assert.equal(timers.size, 0);
    assert.equal(getEventListeners(media, 'devicechange').length, 0);
    for (const track of tracks) {
      assert.equal(track.readyState, 'ended');
      for (const name of ['ended', 'mute', 'unmute']) assert.equal(getEventListeners(track, name).length, 0);
    }
    for (const ctx of contexts) {
      assert.equal(ctx.state, 'closed');
      assert.equal(getEventListeners(ctx, 'statechange').length, 0);
    }
  });
  return { pipe, playback, speak, advance, tracks, media, requests, contexts, sources, chunks, issues };
}

for (const order of ['ended first', 'devicechange first']) {
  test('system input survives a temporary empty inventory and an alias-only replug, ' + order, async t => {
    const f = fixture(t);
    await f.pipe.start();
    await tick();
    f.speak(45, 0.125);
    if (order === 'ended first') f.tracks[0].end();
    await f.media.change();
    if (order === 'devicechange first') f.tracks[0].end();
    await tick();
    assert.equal(f.pipe.status, 'missing');
    assert.deepEqual(f.requests, ['system']);
    f.advance(500);
    await f.media.change(route('usb'));
    assert.equal(f.pipe.track?.label, 'usb');
    f.speak(10, 0.25);
    f.speak(22, 0);
    const final = f.chunks.at(-1);
    assert.ok(f.chunks[0].isPartial);
    assert.equal(f.chunks.filter(c => !c.isPartial).length, 1);
    assert.ok(f.chunks.every((c, i) => c.turnId === final.turnId && c.seq === i + 1));
    assert.equal(final.isPartial, false);
    const wav = Buffer.from(final.wavBytes);
    assert.equal(wav.readInt16LE(44), 4096);
    assert.equal(wav.readInt16LE(44 + 45 * 1024), 8192);
  });
}

for (const state of ['interrupted', 'suspended']) {
  test('a live input releases speech after three seconds ' + state + ' without requesting another track', async t => {
    const f = fixture(t);
    await f.pipe.start();
    const ctx = f.contexts[0];
    f.speak(10, 0.125);
    ctx.change(state);
    f.advance(2999);
    assert.equal(f.pipe.hasFloor, true);
    ctx.change(state); // A second notification must not restart the deadline.
    f.advance(1);
    assert.equal(f.pipe.hasFloor, false);
    assert.equal(f.pipe.status, 'interrupted');
    assert.equal(f.tracks[0].readyState, 'live');
    assert.equal(f.chunks.length, 0);
    ctx.change('running');
    f.speak(10, 0.25);
    const wav = Buffer.from(f.pipe.flushSegment().wavBytes);
    assert.equal(wav.length, 44 + 10 * 1024);
    assert.equal(wav.readInt16LE(44), 8192);
    assert.deepEqual(f.requests, ['system']);
  });
}

test('audio arriving before a delayed timeout and statechange cannot revive an expired turn', async t => {
  const f = fixture(t);
  await f.pipe.start();
  f.speak(45, 0.125);
  const ctx = f.contexts[0];
  ctx.change('interrupted');
  f.advance(3100, false);
  ctx.state = 'running';
  f.speak(1, 0.125); // Queued by the old processor.
  assert.equal(f.pipe.hasFloor, false);
  ctx.change('running');
  f.speak(10, 0.25);
  f.advance(0);
  const final = f.pipe.flushSegment();
  assert.notEqual(final.turnId, f.chunks[0].turnId);
  assert.equal(final.seq, 1);
  assert.equal(final.wavBytes.length, 44 + 10 * 1024);
});

test('a late PTT release during suspension discards speech even if the timer is throttled', async t => {
  const f = fixture(t);
  f.pipe.segmenter.manualEndpoint = true;
  await f.pipe.start();
  f.speak(10, 0.125);
  f.contexts[0].change('suspended');
  f.advance(3100, false);
  f.pipe.setHold(true, { flush:true });
  assert.equal(f.pipe.hasFloor, false);
  assert.equal(f.chunks.length, 0);
});

test('a brief input pause preserves partial speech and cancels its deadline on resume', async t => {
  const f = fixture(t);
  await f.pipe.start();
  f.speak(45, 0.125);
  f.contexts[0].change('suspended');
  f.advance(2500);
  f.contexts[0].change('running');
  f.speak(10, 0.25);
  f.advance(600);
  assert.equal(f.pipe.hasFloor, true);
  const final = f.pipe.flushSegment();
  assert.equal(final.turnId, f.chunks[0].turnId);
  assert.equal(final.seq, 2);
  assert.equal(final.wavBytes.length, 44 + 55 * 1024);
  assert.deepEqual(f.requests, ['system']);
});

test('replug after the grace period never appends a different phrase to a lost input', async t => {
  const f = fixture(t);
  await f.pipe.start();
  f.speak(10, 0.125);
  f.tracks[0].end();
  await f.media.change();
  f.advance(3100);
  assert.equal(f.pipe.hasFloor, false);
  await f.media.change(route('usb'), input('usb'));
  f.speak(10, 0.25);
  assert.equal(Buffer.from(f.pipe.flushSegment().wavBytes).readInt16LE(44), 8192);
});

for (const reason of ['NotFoundError', 'NotReadableError', 'NotAllowedError']) {
  test('a stale system route rejects after the new input appears with ' + reason, async t => {
    const f = fixture(t);
    await f.pipe.start();
    await tick();
    f.speak(10, 0.125);
    const slow = f.media.wait = Promise.withResolvers();
    await f.media.change(route('usb'), input('usb'));
    await f.media.change(route('internal'), input('internal'));
    assert.deepEqual(f.requests, ['system', 'system']);
    f.media.wait = null;
    slow.reject(Object.assign(new Error(), { name:reason }));
    await tick();
    if (reason === 'NotAllowedError') {
      await f.media.change(route('usb'), input('usb'));
      assert.equal(f.pipe.status, 'denied');
      assert.equal(f.requests.length, 2);
      assert.equal(f.pipe.flushSegment(), null);
      return;
    }
    assert.equal(f.pipe.track?.label, 'internal');
    f.speak(10, 0.25);
    assert.equal(Buffer.from(f.pipe.flushSegment().wavBytes).readInt16LE(44), 4096);
    assert.equal(f.requests.length, 3);
  });
}

test('an externally closed graph releases input, fails queued audio and permits an explicit retry', async t => {
  const f = fixture(t);
  await f.pipe.start();
  f.playback.enqueueChunk(packet('old', 1));
  await f.contexts[0].close();
  assert.equal(f.pipe.status, 'unavailable');
  assert.equal(f.tracks[0].readyState, 'ended');
  assert.equal(await f.pipe.retryInput(), true);
  assert.equal(f.contexts.length, 2);
  assert.equal(f.pipe.context, f.playback.audioContext);
  assert.equal(f.sources[0].stopped, true);
  assert.equal(f.issues.length, 1);
  f.playback.enqueueChunk(packet('old', 2));
  f.playback.enqueueChunk(packet('fresh', 3));
  assert.equal(f.sources.length, 2);
});

test('a disconnected output failing during setup cannot strand playback or revive on disposal', async t => {
  const f = fixture(t);
  await f.pipe.start();
  const ctx = f.contexts[0];
  const create = ctx.createBufferSource;
  ctx.createBufferSource = () => { throw new Error('device gone'); };
  f.playback.enqueueChunk(packet('fault', 1));
  assert.equal(f.issues.length, 1);
  assert.equal(f.playback.isSpeaking, false);
  ctx.createBufferSource = create;
  f.playback.enqueueChunk(packet('fault', 2));
  f.playback.enqueueChunk(packet('new', 3));
  assert.equal(f.sources.length, 1);
  await f.pipe.dispose();
  f.playback.dispose();
  f.playback.enqueueChunk(packet('late', 4));
  assert.equal(f.contexts.length, 1);
});

test('explicit replug waits for the pending request and cannot bypass a permission denial', async t => {
  const f = fixture(t);
  const wait = f.media.wait = Promise.withResolvers();
  const opening = f.pipe.selectMicrophone('usb');
  await tick();
  await f.media.change(input('internal'));
  f.media.wait = null;
  await f.media.change(input('internal'), input('usb'));
  wait.reject(Object.assign(new Error(), { name:'NotAllowedError' }));
  await opening.catch(() => {});
  assert.deepEqual(f.requests, ['usb']);
  assert.equal(f.pipe.status, 'denied');
  assert.equal(f.pipe.active, false);
});

test('manual headset only rejoins its own route, mute and PTT discard the buffered turn during a gap', async t => {
  const f = fixture(t);
  await f.pipe.selectMicrophone('usb');
  await tick();
  for (const action of ['mute', 'hold', 'replug']) {
    f.speak(10, 0.125);
    await f.media.change(route('internal'), input('internal'));
    assert.equal(f.pipe.status, 'missing');
    const before = f.requests.length;
    f.pipe.setMuted(action === 'mute');
    f.pipe.setHold(action === 'hold');
    await f.media.change(route('internal'), input('internal'), input('usb'));
    if (action !== 'replug') {
      assert.equal(f.requests.length, before);
      assert.equal(f.pipe.flushSegment(), null);
      f.pipe.setMuted(false);
      f.pipe.setHold(false);
      await tick();
    }
    assert.equal(f.pipe.track?.label, 'usb');
  }
  f.speak(10, 0.25);
  assert.equal(Buffer.from(f.pipe.flushSegment().wavBytes).readInt16LE(44), 4096);
  assert.ok(f.requests.every(id => id === 'usb'));
});

function overlay(t) {
  const slots = [], spoken = [], requests = [];
  let stop, deliver, cancellations = 0, index;
  const mediaDevices = {
    async getUserMedia({ audio }) {
      requests.push(audio.deviceId?.exact || 'system');
      const track = { stop() { this.stopped = true; } };
      return { getTracks:() => [track] };
    },
  };
  const node = () => ({ connect() {}, disconnect() {} });
  const { VoiceCallOverlay } = client({
    useDiveLiveWindow({ stopAudio }) { stop = stopAudio; return { acceptsSpeech:() => true }; },
    useRef:current => slots[index++] ??= { current }, useState:value => [value, () => {}],
    useEffect(effect, deps) {
      const i = index++, prior = slots[i];
      if (prior && deps.every((d, j) => d === prior.deps[j])) return;
      prior?.cleanup?.();
      slots[i] = { cleanup:effect(), deps };
    },
    useStore:store => store.state,
    navigator:{ mediaDevices },
    localStorage:{ getItem() { throw new Error('disabled'); }, setItem() { throw new Error('disabled'); } },
    AudioContext:class {
      sampleRate = 16000;
      state = 'running';
      createGain() { return { ...node(), gain:{} }; }
      createMediaStreamSource = node;
      createScriptProcessor = node;
      async close() { this.state = 'closed'; }
    },
    useDismissibleLayer() {}, applyDotsAppearanceStyle:() => ({}), resolveDotsTranslator:(_, tr) => tr,
    formatDurationSec:() => '0', DEFAULT_TTS_ENGINES:[], PRIME_BOT_ID:'prime',
    Badge() {}, SmallIcon() {}, BotMascotAvatar() {}, DotsDiveShare() {},
    SpeechSynthesisUtterance:class {},
    speechSynthesis:{ speak:utt => spoken.push(utt), cancel() { cancellations++; } },
  });
  const store = {
    state:{ bots:[], call:{ active:true, callId:'live', state:'listening' } },
    onTtsChunk(fn) { deliver = fn; return () => {}; }, onDeepCard:() => () => {},
    setState(fn) { this.state = fn(this.state); }, setCallLevels() {}, sendCallControl() {},
  };
  const render = () => {
    index = 0;
    return VoiceCallOverlay({ store, t:key => key });
  };
  const view = render();
  t.after(() => slots.forEach(slot => slot.cleanup?.()));
  const say = (turnId, visual = false) => deliver({ turnId, visual, engineId:'browser-webspeech', text:'Test.' });
  return { view, render, store, requests, stop, say, spoken, count:() => cancellations };
}

test('return from chat preserves the selected input with disabled browser storage and respects mute', async t => {
  const ui = overlay(t);
  const control = el => el?.props?.mic ? el.props : el?.children?.map(control).find(Boolean);
  await tick();
  control(ui.view).onSelect('usb');
  await tick();
  ui.store.state.call = { ...ui.store.state.call, voiceInChat:true };
  ui.render();
  ui.store.state.call = { ...ui.store.state.call, voiceInChat:false, muted:true };
  ui.render();
  await tick();
  assert.deepEqual(ui.requests, ['system', 'usb']);
  ui.store.state.call = { ...ui.store.state.call, muted:false, onHold:true };
  ui.render();
  await tick();
  assert.deepEqual(ui.requests, ['system', 'usb'], 'switching directly from mute to hold must not request input');
  ui.store.state.call = { ...ui.store.state.call, onHold:false };
  ui.render();
  await tick();
  assert.deepEqual(ui.requests, ['system', 'usb', 'usb']);
});

test('stopping DeepDive cancels pending visual speech even behind a newer nonvisual packet', t => {
  const { say, spoken, stop, count } = overlay(t);
  say('window', true);
  say('ordinary');
  assert.equal(spoken.length, 2);
  stop();
  assert.equal(count(), 1);
  assert.equal(spoken[0].onend, null);
  say('window', true);
  assert.equal(spoken.length, 2);
  say('another-window', true);
  spoken.at(-1).onend();
  say('new-ordinary');
  stop();
  assert.equal(count(), 1, 'a completed window reply cannot cancel unrelated speech');
});

test('after an output stall, delayed packets from every discarded turn stay silent', async t => {
  const f = fixture(t);
  await f.pipe.start();
  f.playback.enqueueChunk({ ...packet('window', 1), visual:true });
  f.playback.enqueueChunk(packet('reply', 2));
  assert.equal(f.playback.hasWindowSpeech(), true);
  f.advance(3100);
  assert.equal(f.issues.length, 1);
  assert.equal(f.playback.hasWindowSpeech(), false);
  assert.ok(f.sources.every(source => source.stopped && source.disconnected));
  f.playback.enqueueChunk({ ...packet('window', 3), visual:true });
  f.playback.enqueueChunk(packet('reply', 4));
  f.playback.enqueueChunk(packet('new', 5));
  assert.equal(f.sources.length, 3);
});

test('release during a slow system switch sends only the PTT prefix and leaves the new track disabled', async t => {
  const f = fixture(t);
  f.pipe.segmenter.manualEndpoint = true;
  await f.pipe.start();
  await tick();
  f.speak(12, 0.125);
  const old = f.pipe.processor.onaudioprocess;
  const wait = f.media.wait = Promise.withResolvers();
  await f.media.change(route('usb'), input('usb'));
  f.pipe.setHold(true, { flush:true });
  wait.resolve(f.media.stream('usb'));
  await tick();
  assert.equal(f.chunks.length, 1);
  assert.equal(f.chunks[0].wavBytes.length, 44 + 12 * 1024);
  assert.equal(f.pipe.track.enabled, false);
  old({ inputBuffer:{ getChannelData:() => new Float32Array(5120).fill(0.5) } });
  assert.equal(f.pipe.flushSegment(), null);
});

test('a default alias with no group or label follows the removal of its physical device', async t => {
  const f = fixture(t);
  const alias = { kind:'audioinput', deviceId:'default' };
  f.media.inputs = [alias, input('internal')];
  await f.pipe.start();
  await tick();
  await f.media.change(alias, input('usb'));
  assert.equal(f.pipe.track.label, 'usb');
  await f.media.change(alias, input('internal'));
  assert.equal(f.pipe.track.label, 'internal');
  assert.deepEqual(f.requests, ['system', 'system', 'system']);
});

test('an explicit track silently remapped by the host cannot continue on another microphone', async t => {
  const f = fixture(t);
  await f.pipe.selectMicrophone('usb');
  await tick();
  f.pipe.track.getSettings = () => ({ deviceId:'internal' });
  await f.media.change(route('internal'), input('internal'), input('usb'));
  assert.equal(f.tracks[0].readyState, 'ended');
  assert.equal(f.pipe.status, 'missing');
  assert.deepEqual(f.requests, ['usb']);
});
