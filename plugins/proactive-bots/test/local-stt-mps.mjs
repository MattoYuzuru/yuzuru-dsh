// Manual opt-in only. Pipe 1–10 seconds of synthetic 16 kHz mono s16le on stdin.
// No file arguments, transcript logs, downloads or fallback to another service.
import assert from 'node:assert/strict';
import { createLocalStt } from '../core/voice-call/stt/index.js';
import { wav } from './local-stt-wav.mjs';

const parts = [];
let length = 0;
for await (const part of process.stdin) {
  length += part.length;
  assert.ok(length <= 320_000, 'Expected at most 10 seconds of synthetic PCM');
  parts.push(part);
}
assert.ok(length >= 32_000 && length % 2 === 0, 'Expected 1–10 seconds of synthetic PCM');
const raw = Buffer.concat(parts);
const audio = wav(new Int16Array(raw.buffer, raw.byteOffset, length / 2)).toString('base64');
const stt = createLocalStt();
assert.ok(stt, 'The pinned Apple Silicon installation is unavailable');
try {
  assert.equal(stt.status().engine.ready, false);
  const started = performance.now();
  await stt.prepareModel();
  const prepareMs = Math.round(performance.now() - started);
  assert.equal(stt.status().engine.ready, true);
  const partial = await stt.transcribeCallChunk({ audio, isPartial: true });
  assert.ok(partial.text.length > 0);
  const timings = [];
  for (let i = 0; i < 5; i++) {
    const final = await stt.transcribeCallChunk({ audio });
    assert.equal(final.modelId, 'gigaam-v4');
    assert.ok(final.text === partial.text, 'Partial and final disagree on identical input');
    timings.push(final.latencyMs);
  }
  const copies = Math.ceil(32 * 32_000 / length);
  const repeated = Buffer.concat(Array(copies).fill(raw));
  const long = await stt.transcribeCallChunk({
    audio: wav(new Int16Array(repeated.buffer, repeated.byteOffset, repeated.length / 2)).toString('base64'),
  });
  assert.ok(long.durationMs > 30_000 && long.text.length > partial.text.length);
  console.log(JSON.stringify({
    prepareMs, durationMs: partial.durationMs, partialMs: partial.latencyMs, finalMs: timings,
    longDurationMs: long.durationMs, longMs: long.latencyMs,
  }));
} finally {
  stt.dispose();
}
assert.equal(stt.status().engine.ready, false);
