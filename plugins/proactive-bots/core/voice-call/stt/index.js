import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pins from './gigaam-v4.json' with { type: 'json' };
import { createAdapter } from './adapter.js';

const script = fileURLToPath(new URL('./worker.py', import.meta.url));
export const PYTHON_SHA256 = '2fb4683f9ab944ee39c46ff4184c985cd00b3431610440cf60b9fb8e2d1c8528';
export const PYTHON_BIN_SIZE = 17_441_776;

function owned(info) {
  return info.uid === process.getuid() && !(info.mode & 0o022);
}

/**
 * Inspect whether the local GigaAM-v4 venv and HF snapshot are present and match pinned Python metadata.
 */
export function probeLocalStt({
  home = homedir(),
  python = join(home, '.dsh/speech-to-text/venvs/gigaam/bin/python'),
  platform = process.platform,
  arch = process.arch,
  expectedHome = userInfo().homedir,
} = {}) {
  if (platform !== 'darwin' || arch !== 'arm64' || expectedHome !== home) {
    return { ok: false, reason: 'unavailable' };
  }
  let venv;
  try {
    venv = realpathSync(join(home, '.dsh/speech-to-text/venvs/gigaam'));
    const config = statSync(join(venv, 'pyvenv.cfg'));
    if (!config.isFile() || !owned(config)) return { ok: false, reason: 'unavailable' };
    accessSync(script, constants.R_OK);
    const repo = join(home, '.cache/huggingface/hub/models--ai-sage--GigaAM-v4');
    const snapshot = join(repo, 'snapshots', pins.revision);
    if (realpathSync(snapshot) !== snapshot) return { ok: false, reason: 'unavailable' };
    const snapshotOk = Object.entries(pins.files).every(([name, pin]) => {
      const blob = realpathSync(join(snapshot, name));
      if (blob !== join(repo, 'blobs', pin.oid ?? pin.sha256)) return false;
      accessSync(blob, constants.R_OK);
      const info = statSync(blob);
      return info.isFile() && info.size === pin.size;
    });
    if (!snapshotOk) return { ok: false, reason: 'unavailable' };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }

  try {
    for (const dir of ['', 'bin', 'lib', 'lib/python3.13', 'lib/python3.13/site-packages']) {
      const path = join(venv, dir);
      const info = statSync(path);
      if (realpathSync(path) !== path || !info.isDirectory() || !owned(info)) {
        return { ok: false, reason: dir.includes('python3.13') ? 'python_pin_mismatch' : 'unavailable' };
      }
    }
    const executable = statSync(realpathSync(python));
    if (!executable.isFile() || !owned(executable)) return { ok: false, reason: 'unavailable' };
    accessSync(python, constants.X_OK);
    if (executable.size !== PYTHON_BIN_SIZE) {
      return { ok: false, reason: 'python_pin_mismatch' };
    }
  } catch {
    return { ok: false, reason: 'python_pin_mismatch' };
  }

  return { ok: true, reason: 'ok' };
}

function diagnosticMismatchStatus() {
  const status = () => ({
    provider: 'dots-local-gigaam',
    settings: { sttModelId: 'gigaam-v4', language: 'auto' },
    engine: { modelId: 'gigaam-v4', device: 'mps', ready: false, error: 'python_pin_mismatch' },
    error: 'python_pin_mismatch',
  });
  return {
    provider: 'dots-local-gigaam',
    diagnostic: 'python_pin_mismatch',
    status,
    composerStatus: status,
    dispose() {},
  };
}

export function createLocalStt({
  home = homedir(),
  python = join(home, '.dsh/speech-to-text/venvs/gigaam/bin/python'),
  expectedHome = userInfo().homedir,
} = {}) {
  const probe = probeLocalStt({ home, python, expectedHome });
  if (!probe.ok) {
    return probe.reason === 'python_pin_mismatch' ? diagnosticMismatchStatus() : null;
  }

  let pinMismatch = false;
  const adapter = createAdapter(async () => {
    const currentProbe = probeLocalStt({ home, python, expectedHome });
    if (!currentProbe.ok) {
      if (currentProbe.reason === 'python_pin_mismatch') pinMismatch = true;
      throw new Error(`Local STT unavailable (${currentProbe.reason})`);
    }
    const bytes = await readFile(python);
    if (createHash('sha256').update(bytes).digest('hex') !== PYTHON_SHA256) {
      pinMismatch = true;
      throw new Error('Local STT unavailable (python_pin_mismatch)');
    }
    pinMismatch = false;
    return spawn(python, ['-I', '-S', '-B', '-u', script], {
      cwd: '/', stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        HOME: home, PATH: '/usr/bin:/bin',
        HF_HOME: '/dev/null', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
        HF_HUB_DISABLE_TELEMETRY: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
        OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '1', VECLIB_MAXIMUM_THREADS: '2',
      },
    });
  });

  const baseStatus = adapter.status;
  adapter.status = () => {
    const st = baseStatus();
    if (pinMismatch) {
      return {
        ...st,
        error: 'python_pin_mismatch',
        engine: { ...st.engine, error: 'python_pin_mismatch' },
      };
    }
    return st;
  };
  adapter.composerStatus = adapter.status;
  return adapter;
}
