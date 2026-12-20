import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSoundPlayer, DEFAULT_SOUNDS_DIR, soundFilePath } from '../core/sounds.js';

async function waitForFileContent(filePath, { minLines = 1, timeoutMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, 'utf8').trim();
      if (content && content.split('\n').length >= minLines) return content;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

test('E2E: real /usr/bin/afplay plays the bundled NEON Bell MP3 and reports corrupt files', { skip: process.platform !== 'darwin' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sn-e2e-afplay-'));
  const soundsDir = join(root, 'sounds');
  mkdirSync(soundsDir);
  const good = join(soundsDir, 'neon-bell.mp3');
  writeFileSync(good, readFileSync(join(DEFAULT_SOUNDS_DIR, 'neon-bell.mp3')));
  writeFileSync(join(soundsDir, 'cracked-bell.mp3'), 'NOT_AN_MP3');
  const player = createSoundPlayer({ platform: 'darwin', startupProbeMs: 130 });
  try {
    const ok = await player.playFile(soundFilePath('builtin:neon-bell', { soundsDir }), { volume: 0.01 });
    assert.equal(ok.played, true);
    const bad = await player.playFile(soundFilePath('builtin:cracked-bell', { soundsDir }), { volume: 0.01 });
    assert.equal(bad.played, false);
    assert.equal(bad.reason, 'playback-failed');
  } finally {
    player.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('E2E: real subprocess playback keeps OS-level concurrency <= 1 under five simultaneous calls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sn-e2e-serial-'));
  const activeDir = join(root, 'active-pids');
  const logFile = join(root, 'concurrency.jsonl');
  mkdirSync(activeDir);
  const script = join(root, 'mock-afplay.sh');
  writeFileSync(script, `#!/bin/sh
ACTIVE_DIR=${JSON.stringify(activeDir)}
LOG_FILE=${JSON.stringify(logFile)}
PID_FILE="$ACTIVE_DIR/$$"
echo "$$" > "$PID_FILE"
LIVE=$(ls -1 "$ACTIVE_DIR" | wc -l | tr -d ' ')
echo "$$ $LIVE $*" >> "$LOG_FILE"
SLEEP_PID=""
cleanup() {
  if [ -n "$SLEEP_PID" ]; then kill "$SLEEP_PID" 2>/dev/null || true; fi
  rm -f "$PID_FILE"
  exit 0
}
trap cleanup TERM INT
sleep 0.6 &
SLEEP_PID=$!
wait "$SLEEP_PID"
cleanup
`);
  chmodSync(script, 0o755);
  const player = createSoundPlayer({ platform: 'darwin', afplayPath: script, startupProbeMs: 80, killGraceMs: 150 });
  try {
    const first = await player.playFile('/tmp/one.mp3', { volume: 0.5 });
    assert.equal(first.played, true);
    await waitForFileContent(logFile, { minLines: 1 });
    const burst = await Promise.all([2, 3, 4, 5].map((i) => player.playFile(`/tmp/${i}.mp3`, { volume: 0.5 })));
    assert.equal(burst.filter((r) => r.played === true).length, 1);
    assert.equal(burst.filter((r) => r.reason === 'preempted').length, 3);
    const content = await waitForFileContent(logFile, { minLines: 2 });
    const lines = content.split('\n');
    assert.equal(lines.length, 2);
    assert.equal(Math.max(...lines.map((line) => Number(line.split(' ')[1]))), 1);
  } finally {
    player.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
