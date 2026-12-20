import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { validateWav, WhisperEngine, parseWhisperOutput } from '../core/index.js';

function wav(seconds = 0.01) {
  const samples = Math.round(16000 * seconds);
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVE', 8);
  bytes.write('fmt ', 12); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

function fixture(behavior, options = {}) {
  const calls = [];
  const children = [];
  const spawn = (path, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kills = [];
    child.closed = false;
    child.close = (code = 0) => { if (!child.closed) { child.closed = true; child.emit('close', code); } };
    child.kill = signal => { child.kills.push(signal); queueMicrotask(() => child.close(null)); return true; };
    const call = { path, args, opts, child, output: args[args.indexOf('-of') + 1] + '.json', input: args[args.indexOf('-f') + 1] };
    calls.push(call); children.push(child);
    queueMicrotask(() => Promise.resolve(behavior?.(call) ?? fs.writeFile(call.output, JSON.stringify({ transcription: [{ text: ' Привет' }, { text: ' мир ' }] })).then(() => child.close())).catch(error => { child.emit('error', error); child.close(1); }));
    return child;
  };
  const engine = new WhisperEngine({ cliPath: '/fixture/bin/whisper-cli', modelPath: '/fixture/model.bin', spawn,
    tmpDir: tmpdir(), timeoutMs: 1000, killGraceMs: 10, ...options });
  return { engine, calls, children };
}

const code = expected => error => error.code === expected;

test('canonical generated WAV accepts bytes, typed subviews and canonical base64 only', () => {
  const bytes = wav();
  assert.equal(validateWav(bytes).audioSeconds, 0.01);
  assert.deepEqual(validateWav(bytes.toString('base64')).bytes, bytes);
  assert.deepEqual(validateWav({ data: bytes.toString('base64'), format: 'wav' }).bytes, bytes);
  const padded = Buffer.concat([Buffer.from('xx'), bytes, Buffer.from('xx')]);
  const view = new Uint8Array(padded.buffer, padded.byteOffset + 2, bytes.length);
  assert.deepEqual(validateWav(view).bytes, bytes);
  const original = validateWav(bytes).bytes; bytes[44] = 7; assert.equal(original[44], 0);
  for (const invalid of ['', 'AAAA=', 'YWJj\n', 'Zh==', 'data:audio/wav;base64,AAAA', { data: 'AAAA', format: 'mp3' }, new Uint8Array(44)]) {
    assert.throws(() => validateWav(invalid), code('INVALID_AUDIO'));
  }
  for (const [offset, value] of [[20, 3], [22, 2], [24, 44100], [34, 8], [40, 1]]) {
    const bad = wav(); bad.writeUInt32LE(value, offset); assert.throws(() => validateWav(bad), code('INVALID_AUDIO'));
  }
  assert.throws(() => validateWav(wav(1), { maxAudioSeconds: 0.1 }), code('AUDIO_TOO_LARGE'));
  assert.throws(() => validateWav(wav(), { maxAudioSeconds: 1000 }), code('INVALID_CONFIG'));
});

test('JSON parser supports whisper transcription and plain text, rejects malformed structures', () => {
  assert.equal(parseWhisperOutput('{"text":" hello "}'), 'hello');
  assert.equal(parseWhisperOutput('{"transcription":[{"text":"a"},{"text":" b"}]}'), 'a b');
  for (const invalid of ['{}', 'no json', '{"transcription":[{"text":1}]}', '{"text":"\\u0000"}']) assert.throws(() => parseWhisperOutput(invalid), code('INVALID_MODEL_OUTPUT'));
  assert.throws(() => parseWhisperOutput('{"text":"long"}', 2), code('INVALID_MODEL_OUTPUT'));
});

test('stat-only health never spawns or opens model content', async () => {
  let spawns = 0;
  let stats = 0;
  const engine = new WhisperEngine({ cliPath: '/fake/cli', modelPath: '/fake/model', spawn: () => { spawns++; }, fs: {
    stat: async path => { stats++; return { isFile: () => true, size: path.endsWith('cli') ? 100 : 100000, mode: 0o755 }; },
  } });
  const health = await engine.health();
  assert.equal(health.ready, true); assert.equal(health.coldStart, true); assert.equal(health.mode, 'cli-per-request');
  assert.equal(stats, 2); assert.equal(spawns, 0);
  await engine.dispose(); assert.equal((await engine.health()).ready, false);
});

test('missing and nonexecutable health stats fail without reading or spawning', async () => {
  const engine = new WhisperEngine({ cliPath: '/fake/cli', modelPath: '/fake/model', spawn: () => assert.fail('health must not spawn'), fs: {
    stat: async path => { if (path.endsWith('cli')) return { isFile: () => true, size: 10, mode: 0o600 }; throw Object.assign(Error('fixture'), { code: 'ENOENT' }); },
  } });
  const result = await engine.health();
  assert.equal(result.ready, false); assert.equal(result.cli.valid, false); assert.equal(result.model.reason, 'missing');
  await engine.dispose();
});

test('exact shell-free argv, private inputs, bounded parsed result and cleanup', async () => {
  let directory;
  const f = fixture(async call => {
    directory = dirname(call.input);
    assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(call.input)).mode & 0o777, 0o600);
    assert.deepEqual(await fs.readFile(call.input), wav());
    await fs.writeFile(call.output, '{"transcription":[{"text":" Привет мир "}]}');
    call.child.close();
  });
  const result = await f.engine.transcribe({ audio: wav(), language: 'ru', hints: ['DeepSeek', '$(never execute)'] });
  assert.equal(result.text, 'Привет мир'); assert.equal(result.audioSeconds, 0.01); assert.ok(result.inferenceSeconds >= 0);
  assert.deepEqual(f.calls[0].args, ['-m', '/fixture/model.bin', '-f', f.calls[0].input, '-l', 'ru', '-oj', '-of', f.calls[0].output.slice(0, -5), '--prompt', 'DeepSeek, $(never execute)', '--carry-initial-prompt']);
  assert.equal(f.calls[0].opts.shell, false);
  await assert.rejects(fs.stat(directory), error => error.code === 'ENOENT');
  await f.engine.dispose();
});

test('admission, queued cancellation, dispose, and active kill wait before cleanup', async () => {
  let started;
  const begin = new Promise(resolve => { started = resolve; });
  const f = fixture(call => { started(call); return true; }, { maxQueue: 1 });
  const active = f.engine.transcribe({ audio: wav() });
  const activeRejected = assert.rejects(active, code('ABORTED'));
  const call = await begin;
  const controller = new AbortController();
  const queued = f.engine.transcribe({ audio: wav() }, controller.signal);
  const queuedRejected = assert.rejects(queued, code('ABORTED'));
  await assert.rejects(f.engine.transcribe({ audio: wav() }), code('BUSY'));
  controller.abort(); await queuedRejected;
  await f.engine.dispose(); await activeRejected;
  assert.deepEqual(call.child.kills, ['SIGTERM']); assert.equal(call.child.closed, true);
  await assert.rejects(fs.stat(dirname(call.input)), error => error.code === 'ENOENT');
  await assert.rejects(f.engine.transcribe({ audio: wav() }), code('DISPOSED'));
});

test('accepted queued requests run serially and retain their validated private audio copies', async () => {
  let releaseStart;
  const started = new Promise(resolve => { releaseStart = resolve; });
  let starts = 0;
  const f = fixture(async call => {
    if (++starts === 1) { releaseStart(call); return; }
    assert.equal((await fs.readFile(call.input))[44], 0);
    await fs.writeFile(call.output, '{"text":"second"}'); call.child.close();
  });
  const first = f.engine.transcribe({ audio: wav() });
  const initial = await started;
  const bytes = wav(); const second = f.engine.transcribe({ audio: bytes }); bytes[44] = 99;
  assert.equal(starts, 1);
  await fs.writeFile(initial.output, '{"text":"first"}'); initial.child.close();
  assert.equal((await first).text, 'first'); assert.equal((await second).text, 'second');
  assert.equal(starts, 2); await f.engine.dispose();
});

test('timeout SIGKILL escalation waits for child close, then cleans private files', async () => {
  const f = fixture(call => {
    call.child.kill = signal => {
      call.child.kills.push(signal);
      if (signal === 'SIGKILL') queueMicrotask(() => call.child.close(null));
      return true;
    };
    return true;
  }, { timeoutMs: 10, killGraceMs: 5 });
  await assert.rejects(f.engine.transcribe({ audio: wav() }), code('TIMEOUT'));
  assert.deepEqual(f.children[0].kills, ['SIGTERM', 'SIGKILL']);
  await assert.rejects(fs.stat(dirname(f.calls[0].input)), error => error.code === 'ENOENT');
  await f.engine.dispose();
});

test('failure, bounded stdout, bounded JSON and malformed JSON all clean up', async () => {
  const cases = [
    ['MODEL_FAILED', call => { call.child.stderr.write('private error context'); call.child.close(7); return true; }],
    ['OUTPUT_LIMIT', call => { call.child.stdout.write(Buffer.alloc(1025)); return true; }],
    ['OUTPUT_LIMIT', async call => { await fs.writeFile(call.output, Buffer.alloc(1025)); call.child.close(); }],
    ['INVALID_MODEL_OUTPUT', async call => { await fs.writeFile(call.output, 'not-json'); call.child.close(); }],
    ['SPAWN_FAILED', call => { call.child.emit('error', new Error('secret cli details')); call.child.close(); return true; }],
  ];
  for (const [expected, behavior] of cases) {
    const f = fixture(behavior, { maxOutputBytes: 1024 });
    await assert.rejects(f.engine.transcribe({ audio: wav() }), error => error.code === expected && !error.message.includes('private') && !error.message.includes('secret'));
    await assert.rejects(fs.stat(dirname(f.calls[0].input)), error => error.code === 'ENOENT');
    await f.engine.dispose();
  }
});

test('pre-cancel, bad language/hints/config, and spawn throws never invoke real subprocess', async () => {
  const f = fixture();
  const cancelled = AbortSignal.abort();
  await assert.rejects(f.engine.transcribe({ audio: wav() }, cancelled), code('ABORTED'));
  await assert.rejects(f.engine.transcribe({ audio: wav(), language: '--evil' }), code('INVALID_LANGUAGE'));
  await assert.rejects(f.engine.transcribe({ audio: wav(), hints: ['a\nb'] }), code('INVALID_HINTS'));
  assert.equal(f.calls.length, 0);
  assert.throws(() => new WhisperEngine({ cliPath: 'relative', modelPath: '/m' }), code('INVALID_CONFIG'));
  const throwing = new WhisperEngine({ cliPath: '/fake/cli', modelPath: '/fake/model', spawn: () => { throw Error('private path'); } });
  await assert.rejects(throwing.transcribe({ audio: wav() }), code('SPAWN_FAILED'));
  await throwing.dispose(); await f.engine.dispose();
});
