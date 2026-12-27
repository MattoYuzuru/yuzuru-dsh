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
