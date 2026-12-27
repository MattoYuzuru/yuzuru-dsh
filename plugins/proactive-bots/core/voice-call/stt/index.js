import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pins from './gigaam-v4.json' with { type: 'json' };
import { createAdapter } from './adapter.js';

const script = fileURLToPath(new URL('./worker.py', import.meta.url));
const PYTHON_SHA256 = '2fb4683f9ab944ee39c46ff4184c985cd00b3431610440cf60b9fb8e2d1c8528';

function owned(info) {
  return info.uid === process.getuid() && !(info.mode & 0o022);
}

// This fallback uses exactly the owner's existing venv and HF snapshot. No
// configuration, environment overrides, PATH search, installs or HF discovery.
function available(home, python) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || userInfo().homedir !== home) return false;
  const venv = realpathSync(join(home, '.dsh/speech-to-text/venvs/gigaam'));
  for (const dir of ['', 'bin', 'lib', 'lib/python3.13', 'lib/python3.13/site-packages']) {
    const path = join(venv, dir);
    const info = statSync(path);
    if (realpathSync(path) !== path || !info.isDirectory() || !owned(info)) return false;
  }
  const config = statSync(join(venv, 'pyvenv.cfg'));
  if (!config.isFile() || !owned(config)) return false;
  const executable = statSync(realpathSync(python));
  if (!executable.isFile() || executable.size !== 17_441_776 || !owned(executable)) return false;
  accessSync(python, constants.X_OK);
  accessSync(script, constants.R_OK);
  const repo = join(home, '.cache/huggingface/hub/models--ai-sage--GigaAM-v4');
  const snapshot = join(repo, 'snapshots', pins.revision);
  if (realpathSync(snapshot) !== snapshot) return false;
  return Object.entries(pins.files).every(([name, pin]) => {
    const blob = realpathSync(join(snapshot, name));
    if (blob !== join(repo, 'blobs', pin.oid ?? pin.sha256)) return false;
    accessSync(blob, constants.R_OK);
    const info = statSync(blob);
    return info.isFile() && info.size === pin.size;
  });
}

export function createLocalStt() {
  const home = homedir();
  const python = join(home, '.dsh/speech-to-text/venvs/gigaam/bin/python');
  try {
    if (!available(home, python)) return null;
  } catch { return null; }

  return createAdapter(() => {
    if (!available(home, python) || createHash('sha256').update(readFileSync(python)).digest('hex') !== PYTHON_SHA256) {
      throw new Error('Local STT unavailable');
    }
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
}
