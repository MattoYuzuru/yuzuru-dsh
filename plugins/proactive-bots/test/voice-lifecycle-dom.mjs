// Optional client integration, using the same external dependencies as scripts/qa-preview/history.mjs.
// npm run build:client && node --test test/voice-lifecycle-dom.mjs (set DOTS_QA_DEPS to the external directory)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Script, runInNewContext } from 'node:vm';

process.env.NODE_ENV = 'production';
const require = createRequire(resolve(process.env.DOTS_QA_DEPS, 'package.json'));
const { JSDOM } = require('jsdom');
const source = new Script(await readFile(new URL('../client.js', import.meta.url), 'utf8'), { filename:'client.js' });
const until = async (label, fn) => {
  for (let i = 0; i < 120; i++) { await sleep(5); if (fn()) return; }
  assert.fail('timeout waiting for ' + label);
};
const input = (deviceId, label = deviceId, groupId = deviceId) => ({ kind:'audioinput', deviceId, label, groupId });
const pcm = { engineId:'fixture', voice:'Fixture PCM', audioBase64:Buffer.alloc(6400, 7).toString('base64'), sampleRate:16000 };
const speech = { engineId:'browser-webspeech', voice:'system-default', lang:'en-US', localOnly:true };

async function setup(t) {
  const dom = new JSDOM('<div id="app"></div>', { url:'https://dots.invalid/', runScripts:'outside-only', pretendToBeVisual:true });
  const w = dom.window, d = w.document;
  w.HTMLCanvasElement.prototype.getContext = () => null;
  Object.assign(globalThis, { window:w, document:d, HTMLElement:w.HTMLElement });
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { flushSync } = require('react-dom');
  let plugin;
  w.__ModuleLoader__ = { load:spec => { plugin = spec.factory(name => { assert.equal(name,'react'); return React; }); } };
  source.runInContext(dom.getInternalVMContext());
  const tracks = [], contexts = [], sources = [], utterances = [], nodes = [], requests = [], unexpected = [];
  let worklet, module, session = 0, epoch = 0, seq = 0;
  const media = w.navigator.mediaDevices = Object.assign(new w.EventTarget(), {
    inputs:[input('default','Default microphone','internal'), input('internal'), input('bt-one','Bluetooth headset'), input('bt-two','Bluetooth headset')],
    async enumerateDevices() { return this.inputs; },
    async getUserMedia({ audio }) {
      const deviceId = audio.deviceId?.exact || this.inputs[0].groupId;
      const track = Object.assign(new w.EventTarget(), { label:deviceId, enabled:true, readyState:'live',
        getSettings:() => ({ deviceId }), stop() { this.readyState = 'ended'; } });
      tracks.push(track);
      return { getTracks:() => [track], getAudioTracks:() => [track] };
    },
  });
  w.Blob = Blob;
  w.URL.createObjectURL = blob => { module = blob; return 'blob:fixture'; };
  w.URL.revokeObjectURL = () => {};
  const node = () => ({ connect() {}, disconnect() {} });
  w.AudioContext = class extends w.EventTarget {
    constructor() { super(); contexts.push(this); }
    state = 'running';
    sampleRate = 48000;
    currentTime = 0;
    audioWorklet = { async addModule() {
      runInNewContext(await module.text(), {
        AudioWorkletProcessor:class { port = {}; },
        Float32Array:w.Float32Array, registerProcessor:(_, Ctor) => { worklet = Ctor; },
      });
    } };
    createGain() { return { ...node(), gain:{} }; }
    createMediaStreamSource = node;
    createBuffer(_, length, rate) { return { duration:length / rate, getChannelData:() => new w.Float32Array(length) }; }
    createBufferSource() { return { ...node(), start(at) { this.at = at; sources.push(this); }, stop() { this.stopped = true; } }; }
    change(state) {
      this.state = state;
      this.dispatchEvent(new w.Event('statechange'));
    }
    async resume() { this.change('running'); }
    async close() { this.change('closed'); }
  };
  w.AudioWorkletNode = class {
    constructor() {
      nodes.push(this);
      this.capture = new worklet();
      this.port = { close() {}, postMessage:data => this.capture.port.onmessage({ data }) };
      this.capture.port.postMessage = data => this.port.onmessage?.({ data });
    }
    connect() {} disconnect() {}
  };
  w.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  w.speechSynthesis = Object.assign(new w.EventTarget(), {
    voices:[{ voiceURI:'one', lang:'en-US', name:'Fixture one', localService:true }],
    getVoices() { return this.voices; },
    speak(utt) { utterances.push(utt); utt.onstart?.(); },
    cancel() { for (const utt of utterances) utt.canceled = true; },
  });
  const tr = key => plugin.LOCALES.en[key] ?? key;
  const capture = {
    answer: body => ({ ok:true, muted:body.muted, held:body.held, inputSeq:body.inputSeq }),
    async respond(body) { return this.answer(body); },
  };
  const store = new plugin.DotsClientStore({ t:tr, fetchImpl:async (path, opts) => {
    const body = JSON.parse(opts.body ?? '{}');
    requests.push(body);
    const ok = data => Response.json({ ok:true, ...data });
    if (path === plugin.API.CALL_START) {
      epoch = seq = 0;
      return ok({ callId:'call-' + ++session, state:'listening' });
    }
    if (path === plugin.API.CALL_CONTROL) {
      if (body.action === 'mute' || body.action === 'hold') return ok(await capture.respond(body));
      if (body.action === 'chat_handoff') { epoch++; return ok({ delivered:true }); }
      if (body.action === 'resume_voice') return ok({ voiceEpoch:epoch });
      return ok();
    }
    if (path === plugin.API.CALL_AUDIO_CHUNK) return ok({ text:'Fixture reply' });
    unexpected.push(path);
    throw new Error('Unmocked request');
  } });
  store.loadBotDetail = store.loadBotRuntime = async () => {};
  store.setState({ loaded:true, loading:false, interfaceLanguage:'en', bots:[{ id:'fixture', name:'Fixture' }] });
  const root = createRoot(d.getElementById('app'));
  t.after(() => {
    flushSync(() => root.unmount());
    store.dispose();
    w.close();
    assert.deepEqual(unexpected, []);
    assert.ok(tracks.every(track => track.readyState === 'ended'));
    assert.ok(contexts.every(ctx => ctx.state === 'closed'));
    assert.doesNotMatch(JSON.stringify(requests), /bt-one|bt-two|Default microphone|Bluetooth headset/);
  });
  flushSync(() => root.render(React.createElement(plugin.VoiceCallOverlay, { store, t:tr })));
  const mic = () => d.querySelector('select[aria-label="Microphone"]');
  const start = async () => {
    const count = nodes.length;
    await store.startCall('fixture');
    await until('microphone connected', () => nodes.length === count + 1 && mic()?.options.length === 4);
  };
  const button = label => [...d.querySelectorAll('button')].find(el => el.textContent.trim() === label || el.title === label);
  const click = label => {
    const el = button(label);
    assert.ok(el && !el.disabled, 'enabled ' + label);
    flushSync(() => el.click());
  };
  const select = id => flushSync(() => {
    mic().value = id;
    mic().dispatchEvent(new w.Event('change',{ bubbles:true }));
  });
  const route = id => {
    media.inputs[0] = input('default', 'Default microphone', id);
    media.dispatchEvent(new w.Event('devicechange'));
  };
  const speak = (n, amp, processor = nodes.at(-1)) => {
    for (let i = 0; i < n * 12; i++) processor.capture.process([[new w.Float32Array(128).fill(amp)]]);
  };
  const chunk = (turnId, packet = pcm) => flushSync(() => store.applyFrame({
    type:'call.tts.chunk', payload:{ callId:store.state.call.callId, turnId, voiceEpoch:epoch, playbackSeq:++seq, text:'Response.', ...packet },
  }));
  const finals = () => requests.filter(r => r.audioBase64 && !r.isPartial);
  await start();
  return { w, tr, media, store, tracks, contexts, requests, nodes, sources, utterances, start, button, click, select, route, speak, chunk, finals, capture };
}

test('live microphone replacement keeps both sides of one utterance and one playback clock', async t => {
  const f = await setup(t);
  f.speak(10, 0.125);
  f.select('bt-one');
  await until('manual switch', () => f.nodes.length === 2);
  assert.equal(f.tracks[0].readyState, 'ended');
  assert.equal(f.tracks[1].label, 'bt-one');
  f.speak(5, 0.5, f.nodes[0]); // detached worklet
  f.speak(10, 0.25);
  f.speak(20, 0);
  assert.equal(f.finals().length, 1);
  const wav = Buffer.from(f.finals()[0].audioBase64, 'base64');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readInt16LE(44), 4096);
  assert.equal(wav.readInt16LE(44 + 10 * 1024), 8192);
  assert.equal(f.contexts.length, 1);
});

test('system route follows a headset with the same label while PCM continues', async t => {
  const f = await setup(t);
  f.chunk('first');
  f.route('bt-one');
  await until('first headset', () => f.nodes.length === 2);
  f.route('bt-two');
  await until('second headset', () => f.nodes.length === 3);
  assert.equal(f.tracks.at(-1).label, 'bt-two');
  assert.equal(f.contexts.length, 1);
  assert.ok(!f.sources[0].stopped);
  f.speak(12, 0.15);
  f.speak(20, 0);
  await until('fade stopped', () => f.sources[0].stopped);
  assert.equal(f.requests.filter(r => r.action === 'barge_in').length, 1);
  assert.equal(f.finals().length, 1);
});

test('late TTS after interruption, chat, return and a new call cannot revive sound or overwrite call status', async t => {
  const f = await setup(t);
  f.chunk('answer', speech);
  const late = f.utterances[0].onend;
  f.speak(10, 0.125);
  f.speak(20, 0);
  await until('recognition', () => f.button('To chat')?.disabled === false);
  assert.ok(f.utterances[0].canceled);
  f.chunk('answer', pcm);
  assert.equal(f.sources.length, 0);
  assert.equal(f.store.state.call.state, 'listening');
  f.click('To chat');
  assert.equal(f.tracks[0].readyState,'ended');
  await until('handoff', () => f.button('Resume call')?.disabled === false);
  f.w.speechSynthesis.voices.unshift({ voiceURI:'two', name:'Premium', lang:'en-US', localService:true });
  f.chunk('delayed', pcm);
  assert.equal(f.store.state.call.state, 'listening');
  f.click('Resume call');
  await until('resume', () => f.nodes.length === 2);
  f.chunk('delayed', { ...pcm, voiceEpoch:0 });
  assert.equal(f.store.state.call.state, 'listening');
  assert.equal(f.sources.length, 0);
  f.speak(10, 0.15);
  f.speak(20, 0);
  assert.deepEqual(f.finals().map(r => r.turnId), ['voice_turn_1','voice_turn_2']);
  f.chunk('voice_turn_2', speech);
  late();
  assert.equal(f.utterances.length, 2);
  assert.equal(f.utterances[1].voice.voiceURI, 'one');
  assert.ok(!f.utterances[1].canceled);
  f.click(f.tr('call.hangup'));
  assert.ok(f.utterances[1].canceled);
  assert.equal(f.tracks[1].readyState,'ended');
  await f.start();
  f.chunk('answer', { ...pcm, callId:'call-1' });
  assert.equal(f.sources.length, 0);
  f.chunk('answer');
  assert.equal(f.sources.length, 1);
  assert.equal(f.tracks.length, 3);
});

test('pagehide closes the graph before the page can freeze, a fresh call owns its own audio', async t => {
  const f = await setup(t);
  f.chunk('talking', speech);
  f.w.dispatchEvent(new f.w.Event('pagehide'));
  assert.equal(f.store.state.call.active, false);
  assert.equal(f.tracks[0].readyState, 'ended');
  assert.equal(f.contexts[0].state, 'closed');
  assert.ok(f.utterances[0].canceled);
  await until('overlay dismissed', () => !f.button('To chat'));
  await f.start();
  assert.equal(f.tracks[1].enabled, true);
  f.store.dispose();
  assert.equal(f.tracks[1].readyState, 'ended');
  assert.equal(f.contexts[1].state, 'closed');
  assert.deepEqual(f.requests.filter(r => r.action === 'hangup').map(r => r.callId), ['call-1', 'call-2']);
});

test('mute survives a lost request, stale broadcasts and a headset swap until explicit unmute succeeds', async t => {
  const f = await setup(t);
  const frame = (type, payload) => f.store.applyFrame({ type, payload:{ callId:'call-1', ...payload } });
  f.capture.respond = () => { throw Error('offline'); };
  f.click(f.tr('call.mute'));
  assert.equal(f.tracks[0].enabled, false);
  await until('mute failure', () => f.button('Retry · Mute'));
  frame('call.state', { state:'LISTENING', muted:false });
  frame('call.config.updated', { muted:false });
  assert.equal(f.store.state.call.muted, true);
  assert.equal(f.button(f.tr('call.unmute')).getAttribute('aria-pressed'), 'true');
  f.capture.respond = f.capture.answer;
  f.click('Retry · Mute');
  await until('mute confirmed', () => f.store.state.call.muteControl.phase === 'confirmed');
  const delayed = Promise.withResolvers();
  f.capture.respond = async body => { await delayed.promise; return f.capture.answer(body); };
  f.click(f.tr('call.unmute'));
  frame('call.config.updated', { muted:false, muteSeq:3 });
  f.select('bt-one');
  assert.equal(f.tracks[0].readyState, 'ended');
  assert.equal(f.tracks.length, 1);
  assert.ok(f.button('Keep microphone off'));
  delayed.reject(Error('response lost'));
  await until('can explicitly retry opening', () => f.button('Retry · Unmute'));
  assert.equal(f.tracks.length, 1);
  f.capture.respond = f.capture.answer;
  f.click('Retry · Unmute');
  await until('new mic after confirmation', () => f.tracks[1]?.enabled);
  assert.equal(f.tracks[1].label, 'bt-one');
  frame('call.config.updated', { muted:true, muteSeq:2 });
  assert.equal(f.store.state.call.muted, false);
});

test('Space cannot open a pending or failed hold and late unmute cannot undo a second mute', async t => {
  const f = await setup(t);
  const gate = Promise.withResolvers();
  f.capture.respond = async body => { await gate.promise; return f.capture.answer(body); };
  const press = () => f.w.dispatchEvent(new f.w.KeyboardEvent('keydown', { code:'Space', bubbles:true }));
  f.click(f.tr('call.hold'));
  press();
  assert.equal(f.tracks[0].enabled, false);
  gate.reject(Error('offline'));
  await until('hold failure', () => f.button('Retry · Enable PTT'));
  press();
  assert.equal(f.tracks[0].enabled, false);
  f.capture.respond = f.capture.answer;
  f.click('Retry · Enable PTT');
  await until('confirmed PTT', () => f.w.document.body.textContent.includes(f.tr('call.pttHint')));
  press();
  await until('live PTT', () => f.tracks[0].enabled);
  f.click(f.tr('call.mute'));
  assert.equal(f.tracks[0].enabled, false);
  await until('mute applied', () => f.store.state.call.muteControl.phase === 'confirmed');
  const unmute = Promise.withResolvers();
  f.capture.respond = async body => { if (body.muted === false) await unmute.promise; return f.capture.answer(body); };
  f.click(f.tr('call.unmute'));
  f.click('Keep microphone off');
  f.click('Exit PTT');
  await until('out of PTT', () => f.store.state.call.onHold === false);
  unmute.resolve();
  await sleep(10);
  assert.equal(f.store.state.call.muted, true);
  assert.equal(f.tracks[0].enabled, false);
  assert.equal(f.finals().length, 0);
});

test('PTT cancels the previous speaker even on delayed packets during and after Space', async t => {
  const f = await setup(t);
  f.chunk('talking', speech);
  f.click(f.tr('call.hold'));
  assert.ok(f.utterances[0].canceled);
  assert.equal(f.tracks[0].enabled, false);
  const key = type => f.w.dispatchEvent(new f.w.KeyboardEvent(type, { code:'Space', bubbles:true }));
  await until('PTT confirmed', () => f.w.document.body.textContent.includes(f.tr('call.pttHint')));
  key('keydown');
  await until('PTT enabled', () => f.tracks[0].enabled);
  f.chunk('talking');
  assert.equal(f.sources.length, 0);
  f.speak(10, 0.125);
  key('keyup');
  assert.equal(f.tracks[0].enabled, false);
  assert.equal(f.finals().length, 1);
  assert.equal(f.finals()[0].pushToTalk, true);
  f.click('Exit PTT and listen continuously');
  await until('PTT transcript', () => !f.store.state.call.onHold && f.button('To chat')?.disabled === false);
  f.chunk('talking');
  assert.equal(f.sources.length, 0);
  f.chunk('new');
  assert.equal(f.sources.length, 1);
});

test('a Web Speech device error cancels the remaining clauses, stale callbacks and later packets of that turn', async t => {
  const f = await setup(t);
  f.chunk('answer', speech);
  f.chunk('answer', { ...speech, clauseIndex:1 });
  const late = f.utterances[1].onend;
  f.utterances[0].onerror();
  assert.ok(f.utterances[1].canceled);
  late();
  f.chunk('answer', { ...speech, clauseIndex:2 });
  assert.equal(f.utterances.length, 2);
  assert.equal(f.store.state.call.ttsUnavailable, true);
  assert.equal(f.store.state.call.state, 'listening');
  f.chunk('retry', { ...speech, voiceEpoch:1 });
  assert.equal(f.utterances.length, 3);
  assert.equal(f.store.state.call.ttsUnavailable, false);
});

test('a typed turn interrupts Web Speech waiting for the OS voice list', async t => {
  const f = await setup(t);
  const voices = f.w.speechSynthesis.voices;
  f.w.speechSynthesis.voices = [];
  f.chunk('old', speech);
  assert.equal(f.utterances.length, 0);
  const field = f.w.document.querySelector('.dots-call-text-bar input');
  Object.getOwnPropertyDescriptor(f.w.HTMLInputElement.prototype, 'value').set.call(field, 'Typed turn');
  field.dispatchEvent(new f.w.Event('input', { bubbles:true }));
  await until('typed draft', () => !f.w.document.querySelector('.dots-call-text-bar button').disabled);
  f.w.document.querySelector('.dots-call-text-bar button').click();
  f.w.speechSynthesis.voices = voices;
  f.w.speechSynthesis.dispatchEvent(new f.w.Event('voiceschanged'));
  assert.equal(f.utterances.length, 0);
  assert.equal(f.requests.filter(r => r.action === 'barge_in' && r.turnId === 'old').length, 1);
  assert.ok(f.requests.some(r => r.text === 'Typed turn'));
});

test('interrupted input graph gives feedback before any playback and recovers without reacquiring a track', async t => {
  const f = await setup(t);
  const ctx = f.contexts[0];
  f.speak(10, 0.125);
  ctx.change('interrupted');
  await until('paused input indication', () => f.button('Retry'));
  assert.match(f.w.document.body.textContent, /Microphone paused by system/);
  assert.doesNotMatch(f.w.document.body.textContent, /Listening to you/);
  f.click('Retry');
  await until('user-initiated graph resume', () => ctx.state === 'running' && !f.button('Retry'));
  assert.equal(f.tracks.length, 1);
  f.speak(10, 0.25);
  f.speak(20, 0);
  assert.equal(f.finals().length, 1);
  const wav = Buffer.from(f.finals()[0].audioBase64, 'base64');
  assert.equal(wav.readInt16LE(44), 4096);
  assert.equal(wav.readInt16LE(44 + 10 * 1024), 8192);
  ctx.change('suspended');
  await until('paused input indication', () => f.button('Retry'));
  ctx.change('running');
  await until('automatic graph resume', () => !f.button('Retry'));
  assert.equal(f.tracks.length, 1);
});

test('a long graph pause unlocks chat before retry and drops even the unfinished worklet block', async t => {
  const f = await setup(t);
  f.speak(10, 0.125);
  f.nodes[0].capture.process([[new f.w.Float32Array(128).fill(0.125)]]);
  const ctx = f.contexts[0];
  ctx.change('interrupted');
  await until('paused while speaking', () => f.button('Retry') && f.button('To chat')?.disabled);
  await sleep(3050);
  await until('chat enabled while paused', () => f.button('To chat')?.disabled === false);
  assert.equal(ctx.state, 'interrupted');
  assert.equal(f.tracks[0].readyState, 'live');
  assert.deepEqual(f.requests.filter(r => r.action === 'speech_activity').map(r => r.active), [true, false]);
  assert.equal(f.finals().length, 0);
  f.click('Retry');
  await until('same input resumed', () => ctx.state === 'running' && !f.button('Retry'));
  f.speak(10, 0.25);
  f.speak(20, 0);
  assert.equal(f.finals().length, 1);
  assert.equal(Buffer.from(f.finals()[0].audioBase64, 'base64').readInt16LE(44), 8192);
  assert.equal(f.tracks.length, 1);
  assert.equal(f.contexts.length, 1);
});

test('a late permission grant from before chat cannot replace the resumed call or open a second graph', async t => {
  const f = await setup(t);
  const grant = Promise.withResolvers();
  const acquire = f.media.getUserMedia.bind(f.media);
  f.media.getUserMedia = () => grant.promise;
  f.select('bt-one');
  assert.equal(f.tracks[0].readyState, 'ended');
  f.click('To chat');
  await until('parked', () => f.button('Resume call')?.disabled === false);
  assert.equal(f.contexts[0].state, 'closed');
  f.media.getUserMedia = acquire;
  f.click('Resume call');
  await until('replacement call graph', () => f.nodes.length === 2);
  assert.equal(f.tracks[1].label, 'bt-one');
  const late = await acquire({ audio:{ deviceId:{ exact:'bt-one' } } });
  grant.resolve(late);
  await until('late track release', () => f.tracks[2].readyState === 'ended');
  assert.equal(f.contexts.length, 2);
  assert.equal(f.tracks[1].readyState, 'live');
  f.speak(10, 0.125);
  f.speak(20, 0);
  assert.equal(f.finals().length, 1);
});
