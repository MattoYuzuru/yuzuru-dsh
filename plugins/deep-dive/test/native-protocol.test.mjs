import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { build, defaultAppPath, executable } from '../native/macos/build.mjs';
import { NativeBridge } from '../core/native-bridge.js';

const run = promisify(execFile);

test('NativeBridge reports darwin full capabilities and clean Pass-2 stubs for win32/linux', () => {
  const mac = new NativeBridge({ platform: 'darwin', autoBuild: false });
  assert.equal(mac.capabilities().supported, true);
  assert.equal(mac.capabilities().features.fullDisplayCapture, true);
  assert.equal(mac.capabilities().features.hardwareTakeover, true);

  for (const os of ['win32', 'linux']) {
    const stub = new NativeBridge({ platform: os, autoBuild: false });
    assert.equal(stub.capabilities().supported, false);
    assert.equal(stub.capabilities().backend, 'pass2_pending');
  }
});

test('DeepDiveAgent.app builds and passes native --self-test on macOS', { skip: process.platform !== 'darwin' }, async () => {
  const binPath = join(defaultAppPath, executable);
  if (!existsSync(binPath)) {
    await build(defaultAppPath);
  }
  const { stdout } = await run(binPath, ['--self-test'], { timeout: 10_000 });
  const parsed = JSON.parse(stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.protocol, 2);
  assert.equal(parsed.platform, 'darwin');
  assert.deepEqual(parsed.checks, {
    coordMultiMonitor: true,
    privacyBlocklist: true,
    syntheticTag: true,
    overlayPrimitive: true,
    capsuleClamp: true,
  });
});
