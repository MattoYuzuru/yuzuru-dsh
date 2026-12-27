import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { build, executable, verify, version } from '../../../native/deepdive/build.mjs';

export function createDarwinAdapter(overrides = {}) {
  const releaseStr = overrides.release ?? os.release();
  const arch = overrides.arch ?? os.arch();
  const [major, minor] = String(releaseStr).split('.').map(Number);
  const darwinSupported = (overrides.platform ?? process.platform) === 'darwin'
    && (major > 24 || (major === 24 && minor >= 2));

  function capabilities() {
    const supported = overrides.supported !== undefined ? Boolean(overrides.supported) : darwinSupported;
    return {
      supported,
      platform: 'darwin',
      arch,
      backend: supported ? 'screencapturekit_vision' : 'unsupported_macos',
      features: {
        capture: supported,
        ocr: supported,
        overlay: supported,
        drawing: supported,
        clickThrough: supported,
        autonomous: supported,
        activeWindow: supported,
        onDeviceLlm: supported && major >= 25,
      },
    };
  }

  async function resolveExecutable(dataDir, signal) {
    if (!capabilities().supported || !dataDir || dataDir === ':memory:') {
      throw new Error('dive_platform');
    }
    const hash = await version();
    const packaged = fileURLToPath(new URL('../../../native/deepdive/DeepDive.app', import.meta.url));
    const cached = join(dataDir, 'deepdive-runtime', hash, 'DeepDive.app');
    async function check(app) {
      if (!(await lstat(app)).isDirectory() || !(await lstat(join(app, executable))).isFile() ||
        (await readFile(join(app, 'Contents/Resources/Build-ID'), 'utf8')) !== hash) {
        throw new Error('dive_runtime');
      }
      await access(join(app, executable), constants.X_OK);
      await verify(app, signal);
      return join(app, executable);
    }
    for (const app of [packaged, cached]) {
      const path = await check(app).catch(() => null);
      if (path) return path;
    }
    signal?.throwIfAborted();
    try {
      await build(cached, signal);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
    return check(cached);
  }

  async function launch({ dataDir, signal, onMessage, onClose, redactor = null, exclusions = [], privateText = null }) {
    const scrubbedOnMessage = (msg) => {
      const clean = overrides.scrubBridgeMessage
        ? overrides.scrubBridgeMessage(msg, { redactor, exclusions, privateText })
        : msg;
      if (clean) onMessage?.(clean);
    };
    if (overrides.spawnHelper) {
      const child = await overrides.spawnHelper({ dataDir, signal });
      return overrides.connectNative(child, { signal, onMessage: scrubbedOnMessage, onClose });
    }
    const binary = await resolveExecutable(dataDir, signal);
    signal?.throwIfAborted();
    const child = spawn(binary, ['--bridge'], {
      shell: false,
      env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), TMPDIR: os.tmpdir(), LANG: 'en_US.UTF-8' },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return overrides.connectNative(child, { signal, onMessage: scrubbedOnMessage, onClose });
  }

  return {
    platform: 'darwin',
    capabilities,
    available: () => capabilities().supported,
    launch,
  };
}
