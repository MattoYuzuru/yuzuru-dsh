import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { available, capabilities, connectNative, launchNative } from '../core/dive/native.js';
import { createPlatformAdapter } from '../core/dive/platform-adapter.js';
import { createWin32Adapter, WIN32_HELPER_SCRIPT } from '../core/dive/adapters/win32.js';
import { createLinuxAdapter, LINUX_HELPER_SCRIPT } from '../core/dive/adapters/linux.js';
import { RedactionEngine } from '../core/security/redactor.js';

function fakeChildProcess() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = (sig) => {
    proc.signalCode = sig || 'SIGTERM';
    proc.exitCode = 0;
    proc.emit('exit', 0);
  };
  return proc;
}

test('unified capabilities schema across darwin, win32, and linux', () => {
  const darwinCaps = capabilities({ platform: 'darwin', release: '24.2.0', arch: 'arm64' });
  assert.equal(darwinCaps.supported, true);
  assert.equal(darwinCaps.platform, 'darwin');
  assert.equal(darwinCaps.backend, 'screencapturekit_vision');
  assert.equal(darwinCaps.features.capture, true);
  assert.equal(darwinCaps.features.ocr, true);
  assert.equal(darwinCaps.features.overlay, true);
  assert.equal(darwinCaps.features.drawing, true);
  assert.equal(darwinCaps.features.clickThrough, true);
  assert.equal(darwinCaps.features.autonomous, true);
  assert.equal(darwinCaps.features.activeWindow, true);

  const oldMac = capabilities({ platform: 'darwin', release: '23.6.0' });
  assert.equal(oldMac.supported, false);

  const winFull = capabilities({
    platform: 'win32',
    arch: 'x64',
    win32Probe: { powershell: true, display: true, capture: true, ocr: true, winforms: true, overlay: true, uia: true },
  });
  assert.equal(winFull.supported, true);
  assert.equal(winFull.platform, 'win32');
  assert.equal(winFull.features.overlay, true);
  assert.equal(winFull.features.autonomous, true);

  // Graceful overlay degradation when WinForms/display overlay unavailable
  const winNoOverlay = capabilities({
    platform: 'win32',
    win32Probe: { powershell: true, display: false, capture: true, ocr: true, winforms: false, overlay: false, uia: true },
  });
  assert.equal(winNoOverlay.supported, true);
  assert.equal(winNoOverlay.features.capture, true);
  assert.equal(winNoOverlay.features.ocr, true);
  assert.equal(winNoOverlay.features.overlay, false);
  assert.equal(winNoOverlay.features.drawing, false);
  assert.equal(winNoOverlay.features.clickThrough, false);

  // Missing PowerShell/OCR degrades supported cleanly
  const winMissing = capabilities({
    platform: 'win32',
    win32Probe: { powershell: false, ocr: false },
  });
  assert.equal(winMissing.supported, false);
});

test('win32 adapter enforces shell:false static File argv, sanitized env, 1MB cap, and privacy scrubbing', async () => {
  const redactor = new RedactionEngine();
  redactor.registerSecret('test', 'TopSecretWinToken123');
  let capturedSpawnOpts = null;
  const child = fakeChildProcess();
  const received = [];

  const adapter = createPlatformAdapter({
    platform: 'win32',
    env: {
      SystemRoot: 'C:\\Windows',
      OPENAI_API_KEY: 'sk-should-not-leak',
      SECRET_VAR: 'hidden',
    },
    win32Probe: { powershell: true, display: true, capture: true, ocr: true, winforms: true, overlay: true, uia: true },
    async spawnHelper(opts) {
      capturedSpawnOpts = opts;
      queueMicrotask(() => {
        child.stdout.write(JSON.stringify({ kind: 'ready', protocol: 1 }) + '\n');
      });
      return child;
    },
  });

  const ac = new AbortController();
  const bridge = await adapter.launch({
    dataDir: ':memory:',
    signal: ac.signal,
    redactor,
    exclusions: ['Payroll'],
    onMessage: m => received.push(m),
    onClose: () => {},
  });

  assert.equal(capturedSpawnOpts.shell, false);
  assert.deepEqual(capturedSpawnOpts.args, ['-NoProfile', '-NonInteractive', '-File', WIN32_HELPER_SCRIPT, '-Bridge']);
  assert.equal(capturedSpawnOpts.env.OPENAI_API_KEY, undefined);
  assert.equal(capturedSpawnOpts.env.SECRET_VAR, undefined);
  assert.equal(capturedSpawnOpts.env.SystemRoot, 'C:\\Windows');

  // Safe frame passes through scrubbed
  child.stdout.write(JSON.stringify({ kind: 'frame', app: 'Excel', labels: ['Open Sheet'], atMs: 100 }) + '\n');
  // Frame containing registered secret or exclusion is blocked inside adapter
  child.stdout.write(JSON.stringify({ kind: 'frame', app: 'Excel', labels: ['TopSecretWinToken123'], atMs: 200 }) + '\n');
  child.stdout.write(JSON.stringify({ kind: 'reading', audit: 'Payroll 2026', rows: [{ x: 0.5, y: 0.5, text: 'Payroll' }] }) + '\n');

  await new Promise(r => setTimeout(r, 20));
  assert.equal(received[0].kind, 'frame');
  assert.equal(received[1].kind, 'state');
  assert.equal(received[1].phase, 'blocked');
  assert.equal(received[1].reason, 'private');
  assert.equal(received[2].kind, 'state');
  assert.equal(received[2].reason, 'private');

  bridge.close();
});

test('linux adapter supports Wayland and X11 with graceful degradation, overlay bbox masking, and process isolation', async () => {
  // Wayland full
  const waylandCaps = capabilities({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
    linuxProbe: { sessionType: 'wayland', portal: true, grim: true, tesseract: true, gtk: true, layerShell: true, ydotool: true },
  });
  assert.equal(waylandCaps.supported, true);
  assert.equal(waylandCaps.sessionType, 'wayland');
  assert.equal(waylandCaps.features.overlay, true);
  assert.equal(waylandCaps.features.autonomous, true);

  // Wayland without GtkLayerShell degrades overlay cleanly
  const waylandNoLayer = capabilities({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
    linuxProbe: { sessionType: 'wayland', grim: true, tesseract: true, gtk: true, layerShell: false },
  });
  assert.equal(waylandNoLayer.supported, true);
  assert.equal(waylandNoLayer.features.overlay, false);

  // X11 without tesseract degrades supported cleanly
  const x11NoOcr = capabilities({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' },
    linuxProbe: { sessionType: 'x11', import: true, tesseract: false, xshape: true },
  });
  assert.equal(x11NoOcr.supported, false);

  // Launch + overlay bbox masking when block-out-from "screencast" is absent
  let spawnOpts = null;
  const child = fakeChildProcess();
  const received = [];
  const linux = createLinuxAdapter({
    platform: 'linux',
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', ANTHROPIC_API_KEY: 'secret-drop' },
    linuxProbe: { sessionType: 'x11', import: true, tesseract: true, xshape: true, xdotool: true, blockOutFromScreencast: false },
    connectNative,
    scrubBridgeMessage: (await import('../core/dive/platform-adapter.js')).scrubBridgeMessage,
    async spawnHelper(opts) {
      spawnOpts = opts;
      queueMicrotask(() => child.stdout.write(JSON.stringify({ kind: 'ready', protocol: 1 }) + '\n'));
      return child;
    },
  });

  const ac = new AbortController();
  const bridge = await linux.launch({
    dataDir: ':memory:',
    signal: ac.signal,
    onMessage: m => received.push(m),
    onClose: () => {},
  });

  assert.equal(spawnOpts.shell, false);
  assert.deepEqual(spawnOpts.args, ['-I', LINUX_HELPER_SCRIPT, '--bridge', '--session', 'x11']);
  assert.equal(spawnOpts.env.ANTHROPIC_API_KEY, undefined);

  // Render an overlay primitive covering [0.1..0.3, 0.1..0.3]
  bridge.send({
    cmd: 'overlay.render',
    primitives: [{ id: 'p1', type: 'box', anchor: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } }],
  });
  child.stdout.write(JSON.stringify({
    kind: 'reading',
    request: 'r1',
    audit: 'Filter\nOverlayText',
    rows: [
      { x: 0.2, y: 0.2, text: 'OverlayText' },
      { x: 0.8, y: 0.2, text: 'Filter' },
    ],
  }) + '\n');

  await new Promise(r => setTimeout(r, 20));
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].rows, [{ x: 0.8, y: 0.2, text: 'Filter' }]);

  bridge.close();
});

test('native.js preserves available(), launchNative(), and connectNative() and enforces 1MB stdout cap', async () => {
  assert.equal(typeof available, 'function');
  assert.equal(typeof launchNative, 'function');
  assert.equal(typeof connectNative, 'function');

  const child = fakeChildProcess();
  let closedFailed = null;
  const ac = new AbortController();
  queueMicrotask(() => child.stdout.write(JSON.stringify({ kind: 'ready', protocol: 1 }) + '\n'));
  const bridge = await connectNative(child, {
    signal: ac.signal,
    onMessage: () => {},
    onClose: failed => { closedFailed = failed; },
  });
  // Exceed 1 MB stdout cap -> bridge tears down cleanly
  child.stdout.write('x'.repeat(1_050_000));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(closedFailed, true);
  assert.throws(() => bridge.send({ cmd: 'ping' }), /dive_closed/);
});
