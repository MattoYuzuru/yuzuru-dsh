import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { join } from 'node:path';

// Relative 32 ms RMS envelopes from 12 synthetic Russian and English utterances.
// Each byte represents attenuation in 0.5 dB steps from the loudest frame.
// No audio or user recordings are embedded. See docs/voice-duplex.ru.md.
const traces = {
  "en-change": "EgcEBAYHCAsOH0VNYIiOkI6MFgcEBAglMypRIQQBAgMEAwUcQRwKAwABAwQFBgcICQwQHCo=",
  "en-complex": "JBMCAwYlLRcDBAQECBkcBAQEBhs4QSIQBAMEBg8TEgkCAQIULgYHFioiBQYdNx0VAgMEBAYYEgcJDRAbMWWKjo6PjIwqBQQEBAAEHS4uLAUCBAQKHTMNBA4oRjcFBAQEAwMACQQCAQEFGCZMIxMDEB0HBRsmEhUHBAYGCAoLESI=",
  "en-more": "EQMBAgEBCQQABg4PDwYAAQIDFDosBwAHHiZIIgIABigcDQ4FBQgIDRs5",
  "en-stop": "Ny0iHUsSAAECBAUJDy0=",
  "en-task": "KhMCBAIAAQICBh1ANjAGAgIBAg4pMEgcGAYFBgomQ0wOBQcIBgYFBQoMBAgXKEtEIBIWBQQEBAIABBQRBQYNJRgEBQcICQoLDQ0QGDI=",
  "en-yes": "DQMAAwQGCQsQHDc6OT0=",
  "ru-change": "CQUPCwEFDw8RFAoCAQIHDSNPipaXl5QPCAwBBAoIAwMDAwMDAgEABCUkExUGBhAMAgMEDCExbjYMCAkMEyY+",
  "ru-complex": "MjAyFA0GBQsPBQEBAQEDDQ8OCAQAAAEGCgMCAgwPJCcmBgQGHz4mBAUQEQ4FAwEDGzdDNjIiCAgLDxw0e5KYmJSSIgcLLEsNBA40RAoCBAYEBxcsMQkMIispCwoEBQMBAAABBgwKAgEIDAYHDxIFFzRGSB4XCwQGBgURLjgpCgsQGCc6",
  "ru-more": "CAEBByRJCAoPEBIOAgMDAQEAAAIHKzwMDQMFBQ81RF0yCwIDBAYiRQoJIS8yHgUGBgcGAgIDBAcLFCY6",
  "ru-stop": "LyczZi4CAAEDDjJ1QQ==",
  "ru-task": "EwgEBAQJBAEAAQIMHESJlpiXmJeJDgQGDBILAwQEBAUFBAYUK1FZEAgJDRQpUYqXmJiXlpAyBQUTLzAtEQQAAQQPEAEAAgICAQMKEQgAAAEAAAECAgMCAQEDAwUFBQUOITI=",
  "ru-yes": "CggKAAMDBgoOFyg="
};
const root = new URL('../client/src/', import.meta.url);
const source = ['08-voice-call-audio.js', '08b-microphone.js'].map(file => readFileSync(new URL(file, root), 'utf8')).join('\n');
let time = 0;
const { CallAudioPipeline, CallPlaybackReference } = runInNewContext(
  'const { Number, String, Math, Float32Array, Uint8Array, DataView } = globalThis;\n' + source +
    '\n({CallAudioPipeline, CallPlaybackReference})', {
  Float32Array, Uint8Array, DataView, Buffer, String, Number, Math, Date: { now: () => time },
});
const db = value => 10 ** (value / 20);
const rawDir = process.env.DOTS_SYNTHETIC_SPEECH_DIR;
const silence = () => new Float32Array(512);
function load(id) {
  if (!rawDir) {
    return Array.from(Buffer.from(traces[id], 'base64'), (code, index) => {
      const amplitude = Math.SQRT2 * db(-code / 2);
      return Float32Array.from({ length:512 }, (_, i) => amplitude * Math.sin((i + 512 * index) * 2 * Math.PI * 7 / 512));
    });
  }
  const wav = readFileSync(join(rawDir, id + '.wav'));
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  const start = wav.indexOf('data') + 8;
  assert.ok(start >= 44);
  const count = wav.readUInt32LE(start - 4) / 2;
  const pcm = Array.from({ length:Math.ceil(count / 512) }, (_, n) =>
    Float32Array.from({ length:512 }, (_, i) => {
      const j = 512 * n + i;
      return j < count ? wav.readInt16LE(start + 2 * j) / 32768 : 0;
    }));
  const rms = pcm.map(frame => Math.sqrt(frame.reduce((v, x) => v + x * x, 0) / 512));
  const max = Math.max(...rms);
  const voiced = value => value >= max * db(-34);
  return pcm.slice(rms.findIndex(voiced), rms.findLastIndex(voiced) + 1).map(frame => frame.map(v => v / max));
}
const cases = Object.fromEntries(Object.keys(traces).map(id => [id, load(id)]));

function run(clip, { peak = -20, noise = -56, playing = false, partial = '', boundary = 0, long = false, reference = '', lag = 87 } = {}) {
  const finals = [], delays = [];
  let seed = 93, start = 0, pending;
  time = 0;
  const echo = new CallPlaybackReference();
  const pipe = new CallAudioPipeline({
    playbackEngine:{ echo, audioContext:{ get currentTime() { return time / 1000; } } },
    env:{ btoa:s => Buffer.from(s, 'latin1').toString('base64') },
    onBargeIn() {
      delays.push(time - start);
      pipe.setBotSpeaking(false, { interrupted:true });
    },
    onSegment(turn) {
      if (turn.isPartial) {
        if (partial) pending = {
          turn, due:time + 256, text:time - start >= boundary * 32 && time - start <= (boundary + 8) * 32 ? partial : 'ok.',
        };
      } else {
        const duration = (turn.wavBytes.length - 44) / 32;
        finals.push({ onsetLost:Math.max(0, time - start - duration), lag:time - start - clip.length * 32 });
      }
    },
  });
  pipe.active = true;
  pipe.segmenter.longPauses = long;
  const gain = db(peak), floor = Math.sqrt(3) * db(noise);
  const mixedSpeech = Array.isArray(reference);
  const playback = mixedSpeech && rawDir ? reference : mixedSpeech ? clip.map((_, n) =>
    Float32Array.from({ length:512 }, (_, i) => Math.SQRT2 * Math.sin((i + 512 * n) * 2 * Math.PI * 17 / 512))) : clip;
  const send = (frame, index) => {
    time += 32;
    if (pending && time >= pending.due) {
      pipe.segmenter.acceptPartial(pending.turn.turnId, pending.turn.seq, pending.text);
      pending = null;
    }
    const mixed = new Float32Array(512);
    for (let i = 0; i < 512; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      mixed[i] = gain * frame[i] + floor * (seed / 2147483648 - 1);
      if (mixedSpeech && pipe.isBotSpeaking && playback[index]) mixed[i] += playback[index][i] * db(-29);
    }
    pipe.ingestSamples(mixed);
  };
  for (let i = 0; i < 12; i++) send(silence());
  if (playing) pipe.setBotSpeaking(true);
  start = time;
  if (reference) {
    const buffer = new Float32Array(playback.length * 512);
    playback.forEach((frame, i) => buffer.set(frame.map(v => v * 0.15), i * 512));
    const output = new Float32Array(buffer.length * 1.5);
    for (let i = 0; i < output.length; i++) {
      const t = i / 1.5, p = Math.floor(t);
      output[i] = buffer[p] + ((buffer[p + 1] ?? 0) - buffer[p]) * (t - p);
    }
    echo.schedule(output, 24000, (start - lag) / 1000, start / 1000);
  }
  clip.forEach(send);
  for (let i = 0; i < 60; i++) send(silence());
  return { finals, delays };
}
function stats(rows) {
  const series = key => {
    const values = rows.map(r => key === 'delay' ? r.delays[0] : r.finals.at(key === 'lag' ? -1 : 0)?.[key])
      .filter(Number.isFinite).sort((a,b) => a - b);
    const p = q => values[Math.ceil(q * values.length) - 1];
    return { p50:p(0.5), p95:p(0.95), max:p(1) };
  };
  return {
    total:rows.length, heard:rows.filter(r => r.finals.length).length, split:rows.filter(r => r.finals.length > 1).length,
    cuts:rows.filter(r => r.delays.length).length, clipped:rows.filter(r => r.finals[0]?.onsetLost > 0).length,
    lag:series('lag'), delay:series('delay'), onsetLost:series('onsetLost'),
  };
}
test('measured RU and EN synthetic speech matrix', t => {
  const results = {};
  for (const mode of ['listening', 'duplex', 'quiet', 'echo', 'loudEcho', 'pcmEcho', 'doubleTalk']) {
    const options = {
      listening:[-20,-26], duplex:[-20,-26], quiet:[-30], echo:[-36,-34], loudEcho:[-29], pcmEcho:[-29], doubleTalk:[-20,-26],
    }[mode];
    const rows = [];
    for (const [id, clip] of Object.entries(cases)) for (const peak of options) {
      for (const noise of [-56, -46]) rows.push(run(clip, {
        peak, noise, playing:mode !== 'listening', lag:noise === -56 ? 87.02 : 193.01,
        reference:mode === 'doubleTalk' ? cases[id.startsWith('ru-') ? 'en-complex' : 'ru-complex']
          : mode === 'pcmEcho' ? 'same' : '',
      }));
    }
    results[mode] = stats(rows);
  }
  for (const mode of ['autoPause','partialPause','longPause']) {
    const rows = [];
    for (const lang of ['ru', 'en']) for (const gap of [10, 16, 20, 25, 30, 36]) {
      const clip = [...cases[lang + '-task'], ...Array.from({ length:gap }, silence), ...cases[lang + '-more']];
      rows.push(run(clip, { partial:mode === 'partialPause' ? (lang === 'ru' ? 'изменения и' : 'changes and') : '',
        boundary:cases[lang + '-task'].length, long:mode === 'longPause' }));
    }
    results[mode] = stats(rows);
  }
  t.diagnostic(JSON.stringify(results));
  for (const mode of ['listening', 'duplex', 'quiet', 'doubleTalk']) {
    const row = results[mode];
    assert.equal(row.heard, row.total, mode + ' heard');
    assert.equal(row.cuts, mode === 'listening' ? 0 : row.total, mode + ' barge-in');
    assert.equal(row.split, 0, mode + ' endpoint');
    assert.equal(row.clipped, 0, mode + ' pre-roll');
    assert.ok(row.lag.p95 <= 900, mode + ' endpoint p95');
    if (mode !== 'listening') assert.ok(row.delay.p95 <= 256, mode + ' barge-in p95');
  }
  for (const mode of ['echo', 'pcmEcho']) {
    assert.equal(results[mode].cuts, 0, mode + ' false interruptions');
    assert.equal(results[mode].heard, 0, mode + ' spurious segments');
  }
  // With no reference, loud echo is indistinguishable from user speech.
  // Keep the stress control in the report without requiring it to fail.
  assert.ok(results.pcmEcho.cuts <= results.loudEcho.cuts);
  for (const mode of ['partialPause', 'longPause']) {
    assert.equal(results[mode].heard, results[mode].total);
    assert.equal(results[mode].split, 0);
    assert.ok(results[mode].split <= results.autoPause.split);
  }
  assert.ok(results.partialPause.lag.p95 < results.longPause.lag.p95);
});
