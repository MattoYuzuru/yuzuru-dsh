// Offline React integration using the same external dependencies as voice-lifecycle-dom.mjs.
// DOTS_QA_DEPS=/path/to/qa-directory node --test test/dictation-dom.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Script } from 'node:vm';

process.env.NODE_ENV = 'production';
const require = createRequire(resolve(process.env.DOTS_QA_DEPS, 'package.json'));
const { JSDOM } = require('jsdom');
const source = new Script(await readFile(new URL('../client.js', import.meta.url), 'utf8'), { filename:'client.js' });
const local = { available:true, provider:'localVoice', providerId:'dots-local-gigaam', providerLabel:'GigaAM v4 · Dots',
  modelId:'fixture-model', language:'ru' };
const external = { available:true, provider:'speechToText', providerId:'provider-a', providerLabel:'Speech Service' };
const until = async (label, check) => {
  for (let i=0; i<150; i++) { await sleep(5); if (check()) return; }
  assert.fail('timeout waiting for ' + label);
};

async function setup(t, status = local) {
  const dom = new JSDOM('<div id="app"></div>', { url:'https://dots.invalid/', runScripts:'outside-only', pretendToBeVisual:true });
  const w = dom.window, d = w.document;
  w.HTMLCanvasElement.prototype.getContext = () => null;
  Object.assign(globalThis, { window:w, document:d, HTMLElement:w.HTMLElement });
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { flushSync } = require('react-dom');
  const tracks = [], contexts = [], posts = [], recognizers = [], unexpected = [];
  const host = { status };
  w.confirm = () => unexpected.push('confirm');
  w.SpeechRecognition = class {
    start() { recognizers.push(this); }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; this.onend(); }
    deliver(transcript) { this.onresult({ results:[[{ transcript }]] }); }
  };
  w.navigator.mediaDevices = Object.assign(new w.EventTarget(), {
    async getUserMedia({ audio }) {
      const deviceId = audio.deviceId?.exact;
      if (host.failed) throw Object.assign(new Error('private headset'), { name:'OverconstrainedError' });
      const track = Object.assign(new w.EventTarget(), { deviceId, getSettings:() => ({ deviceId }), stop() { this.stopped = true; } });
      tracks.push(track);
      await host.permission;
      return { getTracks:() => [track] };
    },
  });
  const node = () => ({ connect() {}, disconnect() {} });
  w.AudioContext = class extends w.EventTarget {
    constructor() { super(); contexts.push(this); }
    state = 'running';
    sampleRate = 16000;
    createGain() { return { ...node(), gain:{} }; }
    createMediaStreamSource = node;
    createScriptProcessor() { return this.processor = node(); }
    async close() { this.state = 'closed'; }
  };
  let plugin;
  w.__ModuleLoader__ = { load:spec => { plugin = spec.factory(name => { assert.equal(name,'react'); return React; }); } };
  source.runInContext(dom.getInternalVMContext());
  const tr = key => plugin.LOCALES.en[key] ?? key;
  const store = new plugin.DotsClientStore({ t:tr, fetchImpl:async (url, opts) => {
    if (url === plugin.API.DICTATION_STATUS) {
      if (host.offline) throw new Error('offline');
      return Response.json({ ok:true, ...host.status });
    }
    if (host.allowCalls && url === plugin.API.CALL_START) return Response.json({ ok:true, callId:'test-call' });
    if (host.allowCalls && url === plugin.API.CALL_CONTROL) return Response.json({ ok:true });
    if (url === plugin.API.DICTATION_TRANSCRIBE) {
      posts.push(JSON.parse(opts.body));
      return host.conflict ? Response.json({ ok:false }, { status:409 }) : Response.json({ ok:true, text:'Spoken text' });
    }
    unexpected.push(url);
    throw new Error('Unmocked request');
  } });
  store.loadRouting = async () => {};
  const bots = ['a','b'].map(id => ({ id, name:id, status:'active' }));
  store.setState({ loaded:true, loading:false, compactStudio:true, rightPanelOpen:false,
    interfaceLanguage:'en', selectedBotId:'a', bots });
  await store.loadDictationStatus();
  const root = createRoot(d.getElementById('app'));
  t.after(() => {
    flushSync(() => root.unmount());
    store.dispose();
    w.close();
    assert.deepEqual(unexpected, []);
    assert.ok(tracks.every(track => track.stopped));
    assert.ok(contexts.every(ctx => ctx.state === 'closed'));
    assert.doesNotMatch(JSON.stringify(posts), /private headset/);
  });
  flushSync(() => root.render(React.createElement(plugin.DotsStudioPage, { store, t:tr })));
  const set = patch => flushSync(() => store.setState(patch));
  const one = selector => d.querySelector(selector);
  const input = () => one('.dots-composer-input');
  const type = value => flushSync(() => {
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(input(), value);
    input().dispatchEvent(new w.Event('input', { bubbles:true }));
  });
  const mic = () => one('.dots-composer-pill button[aria-label="Voice dictation"]');
  const stop = () => one('.dots-composer-pill .is-rec-active');
  const consent = () => one('[role="group"][aria-label="Voice dictation"]');
  const button = label => [...consent().querySelectorAll('button')].find(el => el.textContent === label);
  const click = el => {
    assert.ok(el && !el.disabled, 'enabled button');
    flushSync(() => el.click());
  };
  const submit = async () => {
    contexts.at(-1).processor.onaudioprocess({ inputBuffer:{ getChannelData:() => new w.Float32Array(3200).fill(0.1) } });
    click(stop());
    await until('finished take', mic);
  };
  return { w, store, tracks, contexts, recognizers, posts, host, set, input, type, mic, stop, consent, button, click, submit, one };
}

test('the headset, local model and language stay fixed across a status update and a 409 never retries', async t => {
  const { w, store, tracks, posts, host, input, type, mic, stop, click, submit } = await setup(t);
  w.localStorage.setItem('dots.call.microphone.v1', 'private headset');
  type('Draft');
  assert.match(mic().title, /Local.*GigaAM v4.*fixture-model/);
  host.offline = true;
  click(mic());
  await until('offline', () => mic() && store.state.toast?.message.includes('unavailable'));
  assert.match(mic().title, /GigaAM/);
  assert.equal(tracks.length, 0);
  host.offline = false;
  click(mic());
  await until('listening', stop);
  assert.equal(tracks[0].deviceId, 'private headset');
  host.status = external;
  await store.loadDictationStatus();
  await until('status update', () => store.state.dictation.providerId === 'provider-a');
  assert.match(stop().title, /GigaAM/);
  host.conflict = true;
  await submit();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].expectedProvider, 'localVoice');
  assert.equal(posts[0].expectedProviderId, 'dots-local-gigaam');
  assert.equal(posts[0].language, 'ru');
  assert.equal(posts[0].previousText, 'Draft');
  assert.equal(input().value, 'Draft');
  assert.match(store.state.toast.message, /provider changed/);
  assert.equal(tracks[0].stopped, true);
});

test('each external provider asks before recording, remembers only window consent and never receives draft context', async t => {
  const { w, host, tracks, posts, store, click, mic, stop, consent, button, type, input, submit } = await setup(t, external);
  type('Private draft');
  const ask = async () => { click(mic()); await until('consent', consent); };
  await ask();
  assert.match(consent().textContent, /Speech Service.*cloud/);
  click(button('Cancel'));
  assert.equal(tracks.length, 0);
  await ask();
  click(button('Use in this window'));
  await until('approved', stop);
  await submit();
  assert.equal(posts[0].expectedProvider, 'speechToText');
  assert.equal(posts[0].expectedProviderId, 'provider-a');
  assert.equal(Object.hasOwn(posts[0], 'previousText'), false);
  assert.equal(input().value, 'Private draft Spoken text');
  click(mic());
  await until('same provider', stop);
  type('/практика local search');
  await until('private command cancels', mic);
  assert.equal(tracks.at(-1).stopped, true);
  click(mic());
  await until('private command stays local', mic);
  assert.match(store.state.toast.message, /Practice needs local/);
  assert.equal(tracks.length, 2);
  assert.equal(posts.length, 1);
  type('');
  host.status = { ...external, providerId:'provider-b' };
  await ask();
  host.status = { ...external, providerId:'provider-c' };
  click(button('Use in this window'));
  await until('changed while confirming', mic);
  assert.equal(tracks.length, 2);
  await ask();
  click(button('Cancel'));
  assert.doesNotMatch(JSON.stringify(w.localStorage), /provider-[abc]|Speech Service/);
});

test('Web Speech needs separate consent, handles a delayed result and aborts on private input or pagehide', async t => {
  const { w, recognizers, tracks, posts, host, click, mic, stop, consent, button, type, input } = await setup(t, external);
  click(mic());
  await until('fresh window permission', consent);
  click(button('Use in this window'));
  await until('external recording', stop);
  click(stop());
  await until('empty take', mic);
  host.status = { available:false };
  click(mic());
  await until('browser consent', consent);
  assert.match(consent().textContent, /Web Speech.*default microphone.*cloud/);
  assert.equal(recognizers.length, 0);
  click(button('Use in this window'));
  await until('browser recording', stop);
  click(stop());
  assert.equal(recognizers[0].stopped, true);
  recognizers[0].deliver('First words');
  recognizers[0].onend();
  await until('browser result', () => input().value === 'First words' && mic());
  click(mic());
  await until('browser remembered', stop);
  type('/practice');
  assert.equal(recognizers[1].aborted, true);
  recognizers[1].deliver('Stale');
  click(mic());
  await until('practice needs local speech', mic);
  assert.equal(recognizers.length, 2);
  assert.equal(input().value, '/practice');
  type('');
  click(mic());
  await until('browser restart', stop);
  w.dispatchEvent(new w.Event('pagehide'));
  await until('page hidden', mic);
  assert.equal(recognizers[2].aborted, true);
  assert.equal(tracks.length, 1);
  assert.equal(posts.length, 0);
});

test('missing headset, cancellation during access, system pause and leaving the chat discard the take', async t => {
  const { w, store, tracks, contexts, posts, host, set, mic, stop, click, one } = await setup(t);
  w.localStorage.setItem('dots.call.microphone.v1', 'private headset');
  host.failed = true;
  click(mic());
  await until('failed access', mic);
  assert.match(store.state.toast.message, /Reconnect/);
  assert.doesNotMatch(store.state.toast.message, /private headset/);
  host.failed = false;
  const gate = Promise.withResolvers();
  host.permission = gate.promise;
  click(mic());
  await until('pending access', () => tracks.length);
  click(one('.dots-composer-pill button[aria-label="Cancel"]'));
  gate.resolve();
  await until('late track released', () => tracks[0].stopped);
  assert.equal(contexts.length, 0);
  click(mic());
  await until('retry', stop);
  contexts[0].state = 'interrupted';
  contexts[0].dispatchEvent(new w.Event('statechange'));
  await until('interruption', mic);
  assert.equal(tracks[1].stopped, true);
  assert.match(store.state.toast.message, /interrupted/);
  click(mic());
  await until('restart', stop);
  set({ selectedBotId:'b' });
  assert.equal(tracks[2].stopped, true);
  assert.equal(w.localStorage.getItem('dots.call.microphone.v1'), 'private headset');
  assert.equal(posts.length, 0);
});

test('opening or resuming a call preempts delayed and active dictation even with the call minimized', async t => {
  const { host, tracks, contexts, store, posts, set, click, mic, stop } = await setup(t);
  host.allowCalls = true;
  const gate = Promise.withResolvers();
  host.permission = gate.promise;
  click(mic());
  await until('permission pending', () => tracks.length);
  const opening = store.startCall('a');
  gate.resolve();
  await opening;
  await until('late input discarded', () => tracks[0].stopped && !mic());
  assert.equal(contexts.length, 0);
  const call = patch => set({ call:{ ...store.state.call, ...patch } });
  call({ minimized:true });
  assert.equal(mic(), null);
  call({ voiceInChat:true, changingChannel:true });
  assert.equal(mic(), null);
  call({ changingChannel:false, handoffFailed:true });
  assert.equal(mic(), null);
  call({ handoffFailed:false });
  click(mic());
  await until('dictation after handoff', stop);
  call({ changingChannel:true });
  assert.equal(tracks[1].stopped, true);
  assert.equal(contexts[0].state, 'closed');
  call({ changingChannel:false, voiceInChat:false });
  assert.equal(mic(), null);
  await store.endCall();
  await until('hangup restored control', mic);
  click(mic());
  await until('another take', stop);
  const retry = store.startCall('b');
  assert.equal(tracks[2].stopped, true);
  await retry;
  await store.endCall();
  assert.equal(posts.length, 0);
});

test('the custom hook still receives the chat id and current text and late results stay in their chat', async t => {
  const { w, tracks, posts, click, mic, input, type, set } = await setup(t);
  const gate = Promise.withResolvers();
  let payload;
  w.__dshDotsDictationProvider = data => { payload = { ...data }; return gate.promise; };
  type('My draft');
  click(mic());
  assert.deepEqual(payload, { botId:'a', currentText:'My draft' });
  set({ selectedBotId:'b' });
  set({ selectedBotId:'a' });
  gate.resolve('Stale result');
  await until('original draft', () => input().value === 'My draft');
  assert.equal(tracks.length, 0);
  assert.equal(posts.length, 0);
});
