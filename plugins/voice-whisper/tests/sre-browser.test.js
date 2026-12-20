import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceCapture, SpeechSegmenter, encodeWave, resampleMono, toBase64, levelFromRms } from '../runtime/browser.js';

// Synthetic Web Audio graph: no microphone, no audio thread, no real worklet.
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const stream = () => { const track = new EventTarget(); track.stopped = 0; track.stop = function () { this.stopped++; }; return { track, getTracks: () => [track], getAudioTracks: () => [track] }; };
const tone = (seconds, rate = 16000, amplitude = 0.3) => { const out = new Float32Array(Math.round(seconds * rate)); for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin(i / 8); return out; };
const silence = (seconds, rate = 16000) => new Float32Array(Math.round(seconds * rate));
function environment({ permission, close, worklet = true, rate = 16000 } = {}) {
  const stats = { media: 0, contexts: 0, closes: 0, modules: 0, nodes: [], urls: 0, revoked: 0 };
  const input = stream();
  class Node { connect() {} disconnect() { this.disconnected = true; } }
  class Context {
    constructor(options) { stats.contexts++; this.state = 'running'; this.sampleRate = options?.sampleRate ?? rate; this.destination = new Node(); this.audioWorklet = worklet ? { addModule: async () => { stats.modules++; } } : undefined; }
    createMediaStreamSource() { return new Node(); }
    createAnalyser() { const node = new Node(); node.fftSize = 2048; node.getFloatTimeDomainData = buffer => buffer.fill(0.1); return node; }
    createGain() { const node = new Node(); node.gain = { value: 1 }; return node; }
    createScriptProcessor() { const node = new Node(); stats.nodes.push(node); return node; }
    async close() { stats.closes++; if (close) await close(); this.state = 'closed'; }
  }
  class WorkletNode extends Node { constructor(context, name) { super(); assert.equal(name, 'lv-pcm'); this.port = { onmessage: null }; stats.nodes.push(this); } }
  const env = {
    navigator: { mediaDevices: { async getUserMedia(options) { stats.media++; assert.equal(options.video, false); return permission ? permission(stats.media) : input; } } },
    AudioContext: Context, AudioWorkletNode: WorkletNode, Blob, URL: { createObjectURL: () => { stats.urls++; return 'blob:synthetic'; }, revokeObjectURL: () => { stats.revoked++; } },
    btoa: text => Buffer.from(text, 'binary').toString('base64')
  };
  const feed = samples => { const node = stats.nodes.at(-1); if (node.port) node.port.onmessage({ data: samples }); else node.onaudioprocess({ inputBuffer: { getChannelData: () => samples } }); };
  return { env, stats, input, feed };
}

test('browser helpers and capture construction are cold and synthetic encoding has the bounded PCM contract', () => {
  const f = environment(); const capture = new VoiceCapture({ env: f.env });
  assert.equal(capture.phase, 'idle'); assert.equal(f.stats.media, 0); assert.equal(f.stats.contexts, 0);
  const bytes = encodeWave(new Float32Array([-1, 1, NaN, Infinity])); const view = new DataView(bytes.buffer);
  assert.equal(Buffer.from(bytes.subarray(0, 4)).toString(), 'RIFF'); assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint16(22, true), 1); assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getInt16(44, true), -32768); assert.equal(view.getInt16(46, true), 32767); assert.equal(view.getInt16(48, true), 0);
  assert.equal(toBase64(bytes, f.env), Buffer.from(bytes).toString('base64'));
  assert.equal(resampleMono([new Float32Array([1, 1, 1, 1]), new Float32Array([-1, -1, -1, -1])], 32000)[0], 0);
  assert.equal(levelFromRms(0), 0); assert.equal(levelFromRms(0.0005), 0); assert.ok(levelFromRms(0.05) > 0.5); assert.equal(levelFromRms(2), 1);
  assert.equal(f.stats.media, 0);
});

test('segmenter cuts at a pause after the minimum length and skips silent fragments', () => {
  const segmenter = new SpeechSegmenter({ sampleRate: 16000, minSeconds: 2, maxSeconds: 6 });
  assert.deepEqual(segmenter.push(tone(2.5)), []);
  const cut = segmenter.push(silence(0.5)); assert.equal(cut.length, 1); assert.equal(cut[0].speech, true);
  assert.ok(cut[0].samples.length > 2.5 * 16000 && cut[0].samples.length < 3 * 16000, 'Cut must land inside the pause');
  const quiet = segmenter.push(silence(6.5)); assert.ok(quiet.length >= 1); assert.ok(quiet.every(segment => !segment.speech), 'Silence must never be sent to Whisper');
  segmenter.push(tone(1)); const tail = segmenter.flush(); assert.equal(tail.speech, true); assert.equal(segmenter.flush(), null);
});

test('segmenter forces a cut at the maximum length even without a pause', () => {
  const segmenter = new SpeechSegmenter({ sampleRate: 16000, minSeconds: 2, maxSeconds: 4 });
  const out = segmenter.push(tone(9)); assert.equal(out.length, 2);
  for (const segment of out) { assert.ok(segment.samples.length <= 4 * 16000); assert.ok(segment.samples.length >= 3 * 16000); }
});

test('pre-aborted capture never requests permission', async () => {
  const f = environment(); const capture = new VoiceCapture({ env: f.env });
  await assert.rejects(capture.start(AbortSignal.abort()), error => error.name === 'AbortError');
  assert.equal(f.stats.media, 0); assert.equal(f.stats.contexts, 0);
});

test('cancelled permission request releases a late grant without creating an audio graph', async () => {
  const permission = deferred(); const f = environment({ permission: () => permission.promise });
  const capture = new VoiceCapture({ env: f.env }); const pending = capture.start(); const rejected = assert.rejects(pending, error => error.name === 'AbortError');
  assert.equal(capture.phase, 'requesting'); await capture.cancel(); permission.resolve(f.input); await rejected;
  assert.equal(f.input.track.stopped, 1); assert.equal(f.stats.contexts, 0); assert.equal(capture.phase, 'idle');
});

test('streaming capture emits fragments during recording and returns the tail on Stop', async () => {
  const segments = [], f = environment(); const capture = new VoiceCapture({ env: f.env, segmentSeconds: 4, onSegment: bytes => segments.push(bytes) });
  await capture.start(); assert.equal(capture.phase, 'recording'); assert.equal(f.stats.modules, 1); assert.equal(f.stats.revoked, 1);
  f.feed(tone(2.5)); f.feed(silence(0.5)); assert.equal(segments.length, 1, 'A pause after the minimum length must emit a fragment');
  assert.equal(new DataView(segments[0].buffer).getUint32(24, true), 16000); assert.ok(capture.level() > 0); assert.ok(Math.abs(capture.elapsed() - 3) < 0.01);
  f.feed(tone(1)); const first = capture.stop(), second = capture.stop(); assert.equal(first, second);
  const tail = await first; assert.ok(tail instanceof Uint8Array); assert.ok(tail.length > 44);
  assert.equal(f.stats.closes, 1); assert.ok(f.input.track.stopped >= 1); assert.equal(capture.phase, 'idle'); assert.equal(capture.level(), 0);
  const node = f.stats.nodes.at(-1); assert.equal(node.port.onmessage, null, 'The PCM processor must be detached on Stop'); assert.equal(node.disconnected, true);
  capture.accept(tone(5), capture.generation); assert.equal(segments.length, 1, 'Audio after Stop must be ignored');
});

test('a silent recording returns no tail, and the ScriptProcessor fallback resamples a native-rate context', async () => {
  const quiet = environment(); const capture = new VoiceCapture({ env: quiet.env }); await capture.start(); quiet.feed(silence(1)); assert.equal(await capture.stop(), null);
  const f = environment({ worklet: false }); f.env.AudioContext = class extends f.env.AudioContext { constructor() { super(); this.sampleRate = 48000; } };
  const fallback = new VoiceCapture({ env: f.env }); await fallback.start(); f.feed(tone(1, 48000)); const tail = await fallback.stop();
  assert.equal((tail.length - 44) / 2, 16000, 'Native-rate audio must be resampled to 16 kHz');
});

test('duration limit and a disconnected microphone ask the owner to stop instead of discarding audio', async () => {
  const reasons = [], f = environment(); const capture = new VoiceCapture({ env: f.env, maxSeconds: 1, onLimit: reason => reasons.push(reason) });
  await capture.start(); f.feed(tone(0.6)); f.feed(tone(0.6)); assert.deepEqual(reasons, ['duration']); assert.equal(capture.phase, 'recording');
  assert.ok(Math.abs(capture.elapsed() - 1) < 0.001, 'Samples past the limit are not kept');
  f.input.track.dispatchEvent(new Event('ended')); assert.deepEqual(reasons, ['duration', 'ended']);
  assert.ok((await capture.stop()).length > 44); await capture.dispose();
});

test('dispose waits for AudioContext closure before resolving', async () => {
  const closed = deferred(); const f = environment({ close: () => closed.promise });
  const capture = new VoiceCapture({ env: f.env }); await capture.start();
  let settled = false; const disposal = capture.dispose().then(() => { settled = true; });
  await Promise.resolve(); assert.equal(settled, false); closed.resolve(); await disposal; assert.equal(settled, true); assert.equal(f.stats.closes, 1);
});

test('late permission result from an old generation cannot release a new recording', async () => {
  const firstPermission = deferred(), firstStream = stream(), secondStream = stream();
  const f = environment({ permission: call => call === 1 ? firstPermission.promise : secondStream });
  const capture = new VoiceCapture({ env: f.env });
  const first = capture.start(); const rejected = assert.rejects(first, error => error.name === 'AbortError');
  await capture.cancel(); await capture.start(); assert.equal(capture.phase, 'recording');
  firstPermission.resolve(firstStream); await rejected;
  try { assert.equal(capture.phase, 'recording'); assert.equal(secondStream.track.stopped, 0); assert.equal(firstStream.track.stopped, 1); }
  finally { await capture.dispose(); }
});
