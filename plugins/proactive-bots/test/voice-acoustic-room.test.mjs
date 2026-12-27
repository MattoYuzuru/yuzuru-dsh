import { test } from 'node:test';
import assert from 'node:assert/strict';
import { client } from './voice-duplex-ui.mjs';

const gain = db => 10 ** (db / 20);
const sine = (sample, hz) => Math.sin(2 * Math.PI * hz * sample / 16000);

function room({ noise, colour = 0, reflection = 0.53, delay = 1459, withPlayback = true, leakGain = 0.4 }) {
  let time = 0, seed = 169, floor = 0;
  const { CallAudioPipeline, CallPlaybackEngine } = client({ Date: { now: () => time } });
  const { echo } = new CallPlaybackEngine();
  const cuts = [], turns = [], changes = [];
  const pipe = new CallAudioPipeline({
    playbackEngine: { echo, audioContext: { get currentTime() { return time / 1000; } } },
    onBargeIn() {
      cuts.push(time);
      pipe.setBotSpeaking(false, { interrupted: true });
      echo.clear();
    },
    onSpeechChange(value) { changes.push(value); },
    onSegment(turn) { if (!turn.isPartial) turns.push(turn); },
  });
  pipe.active = true;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  };
  // A non-repeating broadband signal keeps both acoustic paths identifiable.
  const far = Float32Array.from({ length: 48000 }, () => random() * 0.3);
  let playbackAt;
  function play() {
    pipe.setBotSpeaking(true);
    playbackAt = time;
    if (withPlayback) echo.schedule(far, 16000, time / 1000, time / 1000);
  }
  function send(count, voice = 0) {
    for (let frame = 0; frame < count; frame++) {
      const pcm = new Float32Array(512);
      for (let i = 0; i < pcm.length; i++) {
        floor = colour * floor + gain(noise) * Math.sqrt(3 * (1 - colour ** 2)) * random();
        const k = (time - playbackAt) * 16 + i - delay;
        const leak = withPlayback && pipe.isBotSpeaking ? leakGain * ((far[k] || 0) + reflection * (far[k - 193] || 0)) : 0;
        pcm[i] = floor + leak + voice * Math.SQRT2 * sine(time * 16 + i, 205);
      }
      time += 32;
      pipe.ingestSamples(pcm);
    }
    return time;
  }
  return { pipe, cuts, turns, changes, send, play };
}

test('constant background above the opening threshold never owns the floor or delays a sharp stop', () => {
  for (const noise of [-41, -38, -35]) for (const colour of [0, 0.84]) {
    const f = room({ noise, colour, withPlayback: false });
    const onset = f.send(40);
    assert.deepEqual(f.changes, []);
    f.play();
    f.send(8, gain(-23));
    f.send(36);
    assert.deepEqual(f.cuts, [onset + 64]);
    assert.deepEqual(f.changes, [true, false]);
    assert.equal(f.turns.length, 1);
    assert.equal(f.pipe.segmenter.inUtterance, false);
  }
});

test('a sustained quiet vowel at startup does not become room noise', () => {
  const f = room({ noise: -55 });
  f.send(24, gain(-36));
  assert.equal(f.pipe.hasFloor, true);
  f.send(30);
  assert.equal(f.turns.length, 1);
});

test('one similar vowel does not establish a leak, and old matches expire', () => {
  const { CallPlaybackEngine } = client();
  const { echo } = new CallPlaybackEngine();
  const playback = Float32Array.from({ length: 16000 }, (_, i) => 0.1 * sine(i, 218.75));
  echo.schedule(playback, 16000, 0);
  const similar = Float32Array.from({ length: 512 }, (_, i) => 0.03 * sine(i, 218.75) + 0.015 * sine(i, 437.5));
  assert.equal(echo.matches(similar, 0.4), false);
  assert.equal(echo.matches(playback.subarray(0, 512), 0.45), true);
  assert.equal(echo.matches(similar, 0.9), false);
});

test('a fractional PCM delay matches either side of the nearest sample', () => {
  const { CallPlaybackEngine } = client();
  const { echo } = new CallPlaybackEngine();
  let seed = 712;
  const playback = Float32Array.from({ length: 16000 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return 0.16 * (seed / 2147483648 - 1);
  });
  for (const step of [-1, 1]) {
    echo.clear();
    echo.schedule(playback, 16000, 0);
    const leak = Float32Array.from({ length: 512 }, (_, i) =>
      0.55 * playback[4800 + i] + 0.45 * playback[4800 + i + step]);
    assert.equal(echo.matches(leak, 0.5), true);
  }
});

test('direct PCM and a wall reflection do not cut playback, a second voice still cuts in two frames', () => {
  for (const delay of [731, 3329]) for (const noise of [-54, -44, -36]) {
    const f = room({ noise, delay, colour: 0.72 });
    f.send(20);
    f.play();
    const onset = f.send(42);
    assert.deepEqual(f.cuts, []);
    assert.deepEqual(f.changes, []);
    f.send(7, gain(-27));
    assert.deepEqual(f.cuts, [onset + 64]);
    f.send(32);
    assert.equal(f.turns.length, 1);
    assert.deepEqual(f.changes, [true, false]);
  }
});

test('weak onset during scheduled PCM fits the bounded lead without lengthening the short endpoint', () => {
  const f = room({ noise: -60, leakGain: 0 });
  f.send(20);
  f.play();
  // Headset playback has no acoustic leak into the microphone.
  f.send(14, gain(-38));
  f.send(37, gain(-20));
  f.send(14);
  assert.equal(f.turns.length, 1);
  assert.equal(f.turns[0].endpointMs, 448);
  assert.equal(f.turns[0].wavBytes.length, 44 + (14 + 37 + 14) * 1024);
});

test('quiet headset speech can interrupt with PCM, while an unknown playback source keeps its higher threshold', () => {
  for (const withPlayback of [false, true]) {
    const f = room({ noise: -56, leakGain: 0, withPlayback });
    const onset = f.send(24);
    f.play();
    f.send(8, gain(-36));
    assert.deepEqual(f.cuts, withPlayback ? [onset + 64] : []);
    f.send(20);
    assert.equal(f.turns.length, withPlayback ? 1 : 0);
  }
});

test('fractional reflections and the fading tail are removed from the actual interruption WAV', () => {
  let time = 0, seed = 126, t = -24, stop = Infinity;
  const { CallAudioPipeline, CallPlaybackEngine } = client({ Date: { now: () => time } });
  const { echo } = new CallPlaybackEngine();
  const turns = [];
  const pipe = new CallAudioPipeline({
    playbackEngine: { echo, audioContext: { get currentTime() { return time / 1000; } } },
    onBargeIn() {
      stop = (t + 1) * 512;
      pipe.setBotSpeaking(false, { interrupted: true });
      echo.clear();
    },
    onSegment(turn) {
      if (!turn.isPartial) turns.push({ end: (t + 1) * 512, wav: Buffer.from(turn.wavBytes) });
    },
  });
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  };
  const far = Float32Array.from({ length: 48000 }, () => random() * 0.3);
  const leak = k => (far[k] || 0) * Math.max(0, Math.min(1, (stop + 240 - k) / 240));
  const onset = 42 * 512;
  const near = k => k >= onset && k < onset + 15 * 512 ? 0.065 * sine(k, 191) : 0;
  pipe.active = true;
  echo.schedule(far, 16000, 24 * 0.032);
  for (; t < 90; t++) {
    if (t === 0) pipe.setBotSpeaking(true);
    const frame = Float32Array.from({ length: 512 }, (_, i) => {
      const k = t * 512 + i, j = k - 4789;
      return near(k) + random() * 0.0007 + 0.29 * leak(j) + 0.19 * leak(j - 1)
        + 0.16 * leak(j - 123) - 0.09 * leak(j - 264) + 0.07 * leak(j - 541);
    });
    time = (t + 25) * 32 + [0, 3, 1, 5][(t + 24) % 4];
    pipe.ingestSamples(frame);
    if (t === 43) {
      assert.equal(stop, onset + 1024);
      assert.equal(echo.pages.size, 0);
    }
  }
  assert.equal(turns.length, 1);
  assert.equal(pipe.echoTail, null);
  const { end, wav } = turns[0];
  const start = end - (wav.length - 44) / 2;
  assert.ok(start <= onset && end >= onset + 15 * 512);
  // Compare the first 320 ms to the near signal alone. Nearly all of this
  // window overlaps the delayed output, including after clearing the queue.
  let error = 0, signal = 0;
  for (let k = onset; k < onset + 5120; k++) {
    const sample = wav.readInt16LE(44 + 2 * (k - start)) / 32768;
    error += (sample - near(k)) ** 2;
    signal += near(k) ** 2;
  }
  assert.ok(error < 0.02 * signal, 'relative error power ' + (error / signal).toFixed(4));
});

test('muting forgets the room model, keeps scheduled output, and discards a pending fade', () => {
  const { CallAudioPipeline, CallPlaybackEngine } = client();
  const playbackEngine = new CallPlaybackEngine();
  const { echo } = playbackEngine;
  const pipe = new CallAudioPipeline({ playbackEngine });
  const playback = Float32Array.from({ length: 16000 }, (_, i) => 0.1 * sine(i, 176));
  echo.schedule(playback, 16000, 0);
  assert.equal(echo.matches(playback.subarray(0, 512), 0.25), true);
  pipe.echoTail = echo.predictTail();
  assert.ok(pipe.echoTail);
  pipe.setMuted(true);
  assert.equal(pipe.echoTail, null);
  assert.equal(echo.predictTail(), null);
  assert.equal(echo.pages.size, 1);
});

test('noise crossing the opening threshold still calibrates and releases the floor after a spoken turn', () => {
  const { CallAudioPipeline } = client();
  const turns = [];
  const pipe = new CallAudioPipeline({
    onSegment(turn) { if (!turn.isPartial) turns.push(turn); },
  });
  pipe.active = true;
  let seed = 294;
  const noise = () => {
    for (let t = 0; t < 32; t++) {
      const frame = Float32Array.from({ length: 512 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 2147483648 - 1;
      });
      const rms = Math.sqrt(frame.reduce((sum, x) => sum + x * x, 0) / frame.length);
      const scale = gain(t % 2 ? -42.4 : -41.6) / rms;
      pipe.ingestSamples(frame.map(x => x * scale));
    }
  };
  noise();
  assert.ok(Math.abs(pipe.vad.noiseFloorDb + 42) < 1);
  assert.equal(pipe.segmenter.inUtterance, false);
  for (let t = 0; t < 10; t++) {
    pipe.ingestSamples(Float32Array.from({ length: 512 }, (_, i) => 0.1 * sine(t * 512 + i, 194)));
  }
  noise();
  assert.equal(turns.length, 1);
  assert.equal(pipe.segmenter.inUtterance, false);
});

test('a brief gap permits a second within-phrase pause but the allowance expires and never stacks', () => {
  const f = room({ noise: -60, withPlayback: false });
  const words = n => f.send(n, gain(-20));
  f.send(16);
  words(8);
  f.send(3);
  words(6);
  f.send(14);
  assert.equal(f.turns.length, 0);
  words(8);
  f.send(27);
  assert.equal(f.turns.length, 1);
  assert.equal(f.turns[0].endpointMs, 864);

  words(8);
  f.send(4);
  words(7);
  f.send(16);
  assert.equal(f.turns.length, 1);
  f.send(1);
  assert.equal(f.turns.length, 2);
  assert.equal(f.turns[1].endpointMs, 544);

  words(8);
  f.send(3);
  words(20);
  f.send(14);
  assert.equal(f.turns.length, 3);
  assert.equal(f.turns[2].endpointMs, 448);

  // Check each actual ASR input separately. Joining WAVs would hide a split.
  const patterns = f.turns.map(turn => {
    const wav = Buffer.from(turn.wavBytes);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
    const voiced = [];
    for (let offset = 44; offset < wav.length; offset += 1024) {
      let peak = 0;
      for (let i = 0; i < 1024; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(offset + i)));
      voiced.push(peak > 2000 ? '1' : '0');
    }
    return voiced.join('').split(/0+/).filter(Boolean).map(run => run.length);
  });
  assert.deepEqual(patterns, [[8, 6, 8], [8, 7], [8, 20]]);
});
