import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BUILTIN_SOUNDS, createSoundPlayer, DEFAULT_SOUNDS_DIR, soundCatalog, soundFilePath } from '../core/sounds.js';

test('every catalog entry has an original file present under assets/sounds', () => {
  assert.equal(BUILTIN_SOUNDS.length, 8);
  assert.deepEqual(soundCatalog().sounds.map((s) => s.id), BUILTIN_SOUNDS.map((s) => s.id));
  for (const sound of BUILTIN_SOUNDS) {
    const path = soundFilePath(sound.id, { soundsDir: DEFAULT_SOUNDS_DIR });
    assert.ok(path && path.endsWith(`/${sound.file}`), `${sound.id} must resolve to its MP3`);
  }
});

test('soundFilePath rejects traversal, unknown ids, and a symlink escaping the sound directory', () => {
  assert.equal(soundFilePath('user:../../etc/passwd.wav'), null);
  assert.equal(soundFilePath('builtin:missing'), null);

  const root = mkdtempSync(join(tmpdir(), 'sn-sounds-'));
  const dir = join(root, 'sounds');
  const outside = join(root, 'outside.mp3');
  try {
    mkdirSync(dir);
    writeFileSync(outside, 'not an mp3');
    symlinkSync(outside, join(dir, 'neon-bell.mp3'), 'file');
    assert.equal(soundFilePath('builtin:neon-bell', { soundsDir: dir }), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sound player preempts active playback and reports startup failures', async () => {
  const killed = [];
  const running = [];
  const fakeExec = (command, args, opts, callback) => {
    const child = {
      killed: false,
      exitCode: null,
      signalCode: null,
      kill(signal) {
        killed.push(signal);
        this.killed = true;
        this.signalCode = signal;
        this.exitCode = 0;
        setTimeout(() => callback?.(new Error('killed'), '', ''), 0);
      },
      once() {},
      off() {},
      on() {},
    };
    running.push({ command, args, opts, child });
    return child;
  };
  const player = createSoundPlayer({ platform: 'darwin', execFile: fakeExec, startupProbeMs: 10, killGraceMs: 20 });
  const first = await player.playFile('/tmp/one.mp3', { volume: 0.5 });
  assert.equal(first.played, true);
  const result = await player.playFile('/tmp/two.mp3', { volume: 0.25 });
  assert.equal(result.played, true);
  assert.deepEqual(running.at(-1).args, ['-v', '0.25', '/tmp/two.mp3']);
  assert.equal(running.at(-1).command, '/usr/bin/afplay');
  assert.ok(killed.includes('SIGTERM'), 'previous child receives SIGTERM');
  assert.equal((await player.playFile('/tmp/three.mp3', { volume: 0 })).reason, 'muted');
  player.dispose();
  assert.equal((await player.playFile('/tmp/four.mp3')).reason, 'disposed');
});

test('sound player reports spawn failures instead of playing', async () => {
  const fakeExec = (command, args, opts, callback) => {
    const child = {
      killed: false, exitCode: null, signalCode: null,
      kill() {},
      once(ev, fn) { if (ev === 'error') setTimeout(() => fn(new Error('nope')), 0); },
      off() {},
      on() {},
    };
    setTimeout(() => callback?.(Object.assign(new Error('spawn'), { code: 'ENOENT' }), '', ''), 0);
    return child;
  };
  const player = createSoundPlayer({ platform: 'darwin', execFile: fakeExec, startupProbeMs: 30 });
  const out = await player.playFile('/tmp/x.mp3');
  assert.equal(out.played, false);
  assert.equal(out.reason, 'spawn-failed');
  player.dispose();
});

test('waitForExit waits for the real afplay exit status instead of trusting the startup probe', async () => {
  const fakeExec = (command, args, opts, callback) => {
    const child = {
      killed: false, exitCode: null, signalCode: null,
      kill() {}, once() {}, off() {}, on() {},
    };
    setTimeout(() => callback?.(Object.assign(new Error('decode failed'), { code: 1 }), '', ''), 40);
    return child;
  };
  const player = createSoundPlayer({ platform: 'darwin', execFile: fakeExec, startupProbeMs: 10 });
  const preview = await player.playFile('/tmp/slow-fail.mp3', { waitForExit: true });
  assert.equal(preview.played, false);
  assert.equal(preview.reason, 'playback-failed');
  player.dispose();
});
