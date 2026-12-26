import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { build, executable, verify, version } from '../../native/deepdive/build.mjs';

export function available() {
  const [major, minor] = os.release().split('.').map(Number);
  return process.platform === 'darwin' && (major > 24 || (major === 24 && minor >= 2));
}

async function resolveExecutable(dataDir, signal) {
  if (!available() || !dataDir || dataDir === ':memory:') throw new Error('dive_platform');
  const hash = await version();
  const packaged = fileURLToPath(new URL('../../native/deepdive/DeepDive.app', import.meta.url));
  const cached = join(dataDir, 'deepdive-runtime', hash, 'DeepDive.app');
  async function check(app) {
    if (!(await lstat(app)).isDirectory() || !(await lstat(join(app, executable))).isFile() ||
      (await readFile(join(app, 'Contents/Resources/Build-ID'), 'utf8')) !== hash) throw new Error('dive_runtime');
    await access(join(app, executable), constants.X_OK);
    await verify(app, signal);
    return join(app, executable);
  }
  for (const app of [packaged, cached]) {
    const path = await check(app).catch(() => null);
    if (path) return path;
  }
  signal.throwIfAborted();
  try { await build(cached, signal); }
  catch (error) {
    // Two owners can open a fresh install at the same time. Never overwrite
    // an existing or unverifiable application directory.
    if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
  }
  return check(cached);
}

// Only inherited pipes. No capture service on localhost, no shell, and no
// model credentials or untrusted strings in process arguments/environment.
export async function launchNative({ dataDir, signal, onMessage, onClose }) {
  const binary = await resolveExecutable(dataDir, signal);
  signal.throwIfAborted();
  const child = spawn(binary, ['--bridge'], {
    env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), TMPDIR: os.tmpdir(), LANG: 'en_US.UTF-8' },
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  return connectNative(child, { signal, onMessage, onClose });
}

export function connectNative(child, { signal, onMessage, onClose }) {
  return new Promise((resolve, reject) => {
    let ready = false, closed = false, carry = '';
    const timeout = setTimeout(() => close(true), 12000);
    function close(failed = false) {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', abort);
      clearTimeout(timeout);
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.exitCode == null && child.signalCode == null) child.kill('SIGTERM');
      if (!ready) reject(new Error('dive_start'));
      else onClose(failed);
    }
    function abort() { close(); }
    const bridge = {
      close: abort,
      send(msg) {
        if (closed || !child.stdin.writable) throw new Error('dive_closed');
        if (!child.stdin.write(JSON.stringify(msg) + '\n')) close(true);
      },
    };
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', () => close(true));
    child.on('exit', code => close(code !== 0));
    child.stdin.on('error', () => close(true));
    child.stdout.on('error', () => close(true));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      if (closed) return;
      carry += data;
      if (carry.length > 900000) return close(true);
      try {
        let at;
        while (!closed && (at = carry.indexOf('\n')) >= 0) {
          const message = JSON.parse(carry.slice(0, at));
          carry = carry.slice(at + 1);
          if (!ready) {
            if (message?.kind !== 'ready' || message.protocol !== 1) return close(true);
            clearTimeout(timeout);
            ready = true;
            resolve(bridge);
          } else onMessage(message);
        }
      } catch { close(true); }
    });
    if (signal.aborted) close();
  });
}
