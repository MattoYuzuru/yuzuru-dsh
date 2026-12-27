import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createLocalStt } from '../core/voice-call/stt/index.js';
import { createAdapter } from '../core/voice-call/stt/adapter.js';
import { wav } from './local-stt-wav.mjs';

const samples = new Int16Array(8000).fill(8192);
const wave = wav(samples);
const audio = wave.toString('base64');

function fixture(t) {
  const workers = [];
  const stt = createAdapter(() => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    for (const stream of [child, child.stdin, child.stdout]) {
      stream.ref = () => { stream.referenced = true; };
      stream.unref = () => { stream.referenced = false; };
    }
    child.kill = () => { child.killed = true; };
    child.frames = [];
    child.stdin.on('data', frame => child.frames.push(frame));
    child.reply = response => child.stdout.write(JSON.stringify(response) + '\n');
    workers.push(child);
    return child;
  });
  t.after(() => stt.dispose());
  return { stt, workers };
}

test('absent environment never launches a fallback from PATH or model options', () => {
  const original = process.env.HOME;
  try {
    process.env.HOME = '/dev/null';
    assert.equal(createLocalStt({ python: '/bin/sh' }), null);
  } finally {
    if (original == null) delete process.env.HOME;
    else process.env.HOME = original;
  }
});

test('status, invalid WAV, oversize, silence and pre-aborted input never start Python', async t => {
  const { stt, workers } = fixture(t);
  assert.deepEqual(stt.status(), stt.composerStatus({}));
  assert.equal(stt.status().engine.ready, false);
  assert.equal(stt.status().settings.sttModelId, 'gigaam-v4');
  for (const offset of [0, 4, 8, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const bad = Buffer.from(wave);
    bad[offset] ^= 1;
    await assert.rejects(stt.transcribeCallChunk({ audio: bad.toString('base64') }), /WAV/);
  }
  for (const invalid of [undefined, 'file:///path', 'A'.repeat(5_120_064), audio + '!']) {
    await assert.rejects(stt.transcribeCallChunk({ audio: invalid }), /WAV/);
  }
  for (const pcm of [new Int16Array(8000), samples.slice(0, 500)]) {
    const result = await stt.transcribeCallChunk({ audio: wav(pcm).toString('base64') });
    assert.ok(result.filtered);
    assert.equal(result.text, '');
  }
  await assert.rejects(stt.transcribeCallChunk({ audio }, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(workers.length, 0);
});

test('one warm worker receives only framed PCM and is released on idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { stt, workers } = fixture(t);
  const preparation = stt.prepareModel('other');
  const pending = stt.transcribeCallChunk({
    audioBase64: audio, previousText: 'private', sessionId: 'private', modelId: '../../ignored',
  });
  assert.equal(workers.length, 1);
  const [child] = workers;
  assert.equal(child.frames.length, 0);
  child.reply({ ready: true });
  assert.deepEqual(await preparation, { ready: true, modelId: 'gigaam-v4' });
  assert.equal(stt.status().engine.ready, true);
  assert.deepEqual(child.frames, [wave.subarray(40)]);
  child.stdout.write('{"text":"При');
  child.stdout.write('вет!"}\n');
  const result = await pending;
  assert.equal(result.text, 'Привет!');
  assert.equal(result.durationMs, 500);
  assert.equal(result.modelId, 'gigaam-v4');
  assert.ok(Math.abs(result.peakDb + 12.04) < 0.01);
  assert.equal(result.peakDb, result.rmsDb);
  assert.equal(child.referenced, false);
  t.mock.timers.tick(89_999);
  const next = stt.transcribeCallChunk({ audio });
  t.mock.timers.tick(10);
  assert.equal(child.referenced, true);
  child.reply({ text: '' });
  assert.equal((await next).filtered, true);
  t.mock.timers.tick(90_001);
  assert.ok(child.killed);
  assert.equal(stt.status().engine.ready, false);
  const restart = stt.prepareModel();
  assert.equal(workers.length, 2);
  child.emit('exit', 1);
  workers[1].reply({ ready: true });
  assert.equal((await restart).ready, true);
});

test('queued PCM owns its bytes and a cancelled final releases the worker', async t => {
  const { stt, workers } = fixture(t);
  const input = Buffer.from(wave);
  const ac = new AbortController();
  const final = stt.transcribeCallChunk({ audio: input }, ac.signal);
  input.fill(0);
  workers[0].reply({ ready: true });
  assert.deepEqual(workers[0].frames, [wave.subarray(40)]);
  ac.abort();
  await assert.rejects(final, { name: 'AbortError' });
  assert.ok(workers[0].killed);
});

test('a cancelled partial cannot resolve a later final, queued partials coalesce', async t => {
  const { stt, workers } = fixture(t);
  const ac = new AbortController();
  const partial = { audio, isPartial: true, coalesceKey: 'same' };
  const old = stt.transcribeCallChunk(partial, ac.signal);
  const [child] = workers;
  child.reply({ ready: true });
  ac.abort();
  await assert.rejects(old, { name: 'AbortError' });
  const stale = stt.transcribeCallChunk(partial);
  const another = new AbortController();
  const newer = stt.transcribeCallChunk(partial, another.signal);
  await assert.rejects(stale, { name: 'AbortError' });
  const final = stt.transcribeCallChunk({ audio });
  another.abort();
  await assert.rejects(newer, { name: 'AbortError' });
  assert.equal(child.frames.length, 1);
  child.reply({ text: 'discard' });
  assert.equal(child.frames.length, 2);
  child.reply({ text: 'final' });
  assert.equal((await final).text, 'final');
  assert.equal(workers.length, 1);
});

test('cancel during startup, hung inference and disposal settle every caller', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { stt, workers } = fixture(t);
  const ac = new AbortController();
  const warm = stt.prepareModel(undefined, ac.signal);
  ac.abort();
  await assert.rejects(warm, { name: 'AbortError' });
  assert.ok(workers[0].killed);
  const stuck = stt.transcribeCallChunk({ audio });
  workers[1].reply({ ready: true });
  t.mock.timers.tick(20_001);
  await assert.rejects(stuck, /timed out/);
  assert.ok(workers[1].killed);
  const waiting = Array.from({ length: 6 }, () => stt.transcribeCallChunk({ audio }));
  await assert.rejects(stt.prepareModel(), /busy/);
  stt.dispose();
  await Promise.all(waiting.map(request => assert.rejects(request, /disposed/)));
  await assert.rejects(stt.transcribeCallChunk({ audio }), /disposed/);
  assert.ok(workers[2].killed);
});

test('unexpected replies, oversized output and stream errors fail closed without leaking data', async t => {
  const { stt, workers } = fixture(t);
  for (const fail of [
    c => c.reply({ text: 'wrong message' }),
    c => c.stdout.write('secret\n'),
    c => c.stdout.write('X'.repeat(65_537)),
    c => c.stdin.emit('error', new Error('private data')),
    c => c.emit('error', new Error('private data')),
    c => c.emit('exit', 1),
  ]) {
    const request = stt.transcribeCallChunk({ audio });
    fail(workers.at(-1));
    await assert.rejects(request, { message: 'Local GigaAM-v4 unavailable' });
    assert.ok(workers.at(-1).killed);
  }
});
