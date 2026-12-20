import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_DEBOUNCE_MS,
  FOCUS_STRATEGIES,
  OPEN_PATH,
  createWindowFocuser,
} from '../core/focus.js';

test('createWindowFocuser activates DeepSeek Harness via dsh://open with zero shell and hardcoded args', async () => {
  const calls = [];
  const focuser = createWindowFocuser({
    platform: 'darwin',
    execFile(cmd, args, opts, cb) {
      calls.push({ cmd, args, opts });
      queueMicrotask(() => cb(null));
      return { killed: false, kill() { this.killed = true; }, on() {} };
    },
  });

  const out = await focuser.focusWindow();
  assert.deepEqual(out, { focused: true, strategy: 'url' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, OPEN_PATH);
  assert.deepEqual(calls[0].args, ['dsh://open']);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(FOCUS_STRATEGIES.length, 3);
  focuser.dispose();
});

test('createWindowFocuser cascades cleanly to bundle ID and app name only on failure', async () => {
  const attempted = [];
  const focuser = createWindowFocuser({
    platform: 'darwin',
    execFile(_cmd, args, _opts, cb) {
      attempted.push(args);
      const fail = attempted.length < 3;
      queueMicrotask(() => cb(fail ? new Error('not found') : null));
      return { killed: false, kill() { this.killed = true; }, on() {} };
    },
  });

  const out = await focuser.focusWindow();
  assert.deepEqual(out, { focused: true, strategy: 'app' });
  assert.deepEqual(attempted, [
    ['dsh://open'],
    ['-b', 'com.deepseek.dsh'],
    ['-a', 'DeepSeek Harness'],
  ]);
  focuser.dispose();
});

test('createWindowFocuser debounces successful focus within 350ms but allows immediate retry after total failure', async () => {
  let clock = 1000;
  let shouldFail = true;
  let spawns = 0;

  const focuser = createWindowFocuser({
    platform: 'darwin',
    debounceMs: DEFAULT_DEBOUNCE_MS,
    now: () => clock,
    execFile(_cmd, _args, _opts, cb) {
      spawns += 1;
      queueMicrotask(() => cb(shouldFail ? new Error('fail') : null));
      return { killed: false, kill() { this.killed = true; }, on() {} };
    },
  });

  // All 3 strategies fail -> should NOT set lastFocusAt.
  const failed = await focuser.focusWindow();
  assert.deepEqual(failed, { focused: false, reason: 'focus-failed' });
  assert.equal(spawns, 3);

  // Immediate retry at +50ms succeeds (not suppressed by debounce!).
  clock += 50;
  shouldFail = false;
  const ok = await focuser.focusWindow();
  assert.deepEqual(ok, { focused: true, strategy: 'url' });
  assert.equal(spawns, 4);

  // Repeat click at +100ms is debounced.
  clock += 100;
  const debounced = await focuser.focusWindow();
  assert.deepEqual(debounced, { focused: false, reason: 'debounced' });
  assert.equal(spawns, 4);

  // After debounce window (+350ms), focus succeeds again.
  clock += DEFAULT_DEBOUNCE_MS;
  const okAgain = await focuser.focusWindow();
  assert.deepEqual(okAgain, { focused: true, strategy: 'url' });
  assert.equal(spawns, 5);
  focuser.dispose();
});

test('createWindowFocuser enforces single-flight guard and never cascades fallbacks after dispose()', async () => {
  const attempted = [];
  let releaseFirst;
  const focuser = createWindowFocuser({
    platform: 'darwin',
    execFile(_cmd, args, _opts, cb) {
      attempted.push(args);
      const child = {
        killed: false,
        kill() {
          this.killed = true;
          cb(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }));
        },
        on() {},
      };
      releaseFirst = () => cb(null);
      return child;
    },
  });

  const firstPromise = focuser.focusWindow();
  const concurrent = await focuser.focusWindow();
  assert.deepEqual(concurrent, { focused: false, reason: 'in-flight' });
  assert.equal(attempted.length, 1);

  // Dispose mid-strategy-1: must kill active child and NEVER spawn fallback 1 or 2!
  focuser.dispose();
  const firstResult = await firstPromise;
  assert.deepEqual(firstResult, { focused: false, reason: 'disposed' });
  assert.deepEqual(attempted, [['dsh://open']], 'disposal must not cascade to fallbacks');

  // Subsequent calls after dispose return disposed immediately.
  assert.deepEqual(await focuser.focusWindow(), { focused: false, reason: 'disposed' });
  assert.equal(typeof releaseFirst, 'function');
});

test('createWindowFocuser gracefully no-ops on non-macOS platforms', async () => {
  let called = false;
  const focuser = createWindowFocuser({
    platform: 'linux',
    execFile() {
      called = true;
      return null;
    },
  });
  assert.deepEqual(await focuser.focusWindow(), { focused: false, reason: 'unsupported-platform' });
  assert.equal(called, false);
  focuser.dispose();
});
