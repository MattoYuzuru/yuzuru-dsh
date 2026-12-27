// Called only by scripts/setup-silero.mjs. No runtime, HTTP or agent entry point.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as F } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { homedir, release } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { rootCertificates } from 'node:tls';

const TARGET = 'silero-ru-v5.6';
const LOCK = new URL('./silero-macos-arm64.lock', import.meta.url);
const LOCK_SHA256 = '016a8091c332417ffa661a81f8a15b37945fae2c4a87209ee126f1b804081269';
const MODEL = 'v5_6_ru.pt';
const MODEL_URL = 'https://models.silero.ai/models/tts/ru/v5_6_ru.pt';
const MODEL_BYTES = 147664410;
const MODEL_SHA256 = '04cc9b1d08ce38bcaa9d02c488d80d3e6806d17f7eaa7c95982f36a3cbf50b2e';
const UV_FLAGS = ['--no-python-downloads', '--no-config'];
const UV_PATHS = ['/opt/homebrew/bin/uv', '/usr/local/bin/uv'];

export function supportsSileroSetup(platform, arch, kernel) {
  // torch's pinned arm64 wheel requires macOS 14 (Darwin 23) or later.
  return platform === 'darwin' && arch === 'arm64' && Number(kernel.split('.')[0]) >= 23;
}

async function existing(path) {
  try { return await lstat(path, { bigint:true }); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function safeDirectory(path, create = false) {
  if (create) {
    try { await mkdir(path, { mode:0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const stat = await existing(path);
  if (!stat?.isDirectory() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o022n) ||
    await realpath(path) !== path) throw new Error('directory');
  return stat;
}

async function findUv() {
  for (const path of UV_PATHS) {
    if (!await existing(path)) continue;
    // Homebrew links bin/uv to its own Cellar. Never accept arbitrary links,
    // a binary supplied through PATH or a writable executable.
    const real = await realpath(path);
    const prefix = path.slice(0, -'/bin/uv'.length);
    if (real !== path && !/^\d[\w.+-]*\/bin\/uv$/.test(relative(join(prefix, 'Cellar/uv'), real))) continue;
    const stat = await existing(real);
    if (stat?.isFile() && [0n, BigInt(process.getuid())].includes(stat.uid) &&
      (stat.mode & 0o111n) && !(stat.mode & 0o022n)) return path;
  }
  throw new Error('uv');
}

async function pinnedLock() {
  const file = await open(LOCK, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== 1048) throw new Error('lock');
    const bytes = await file.readFile();
    if (createHash('sha256').update(bytes).digest('hex') !== LOCK_SHA256) throw new Error('lock');
    return bytes;
  } finally { await file.close(); }
}

function run(binary, args, { cwd, env, signal }, timeout) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env, signal, timeout, killSignal:'SIGKILL',
      shell:false, stdio:'ignore' });
    // Abort emits 'error' before exit. Wait until the writer has closed.
    let failed = false;
    child.once('error', () => { failed = true; });
    child.once('close', code => {
      if (failed || code !== 0 || signal?.aborted) reject(new Error('process'));
      else resolve();
    });
  });
}

async function download(pack, signal) {
  const limit = AbortSignal.timeout(10 * 60_000);
  const stop = signal ? AbortSignal.any([signal, limit]) : limit;
  stop.throwIfAborted();
  const response = await new Promise((resolve, reject) => {
    // No redirects, ambient proxy, custom CA, cookies or credentials.
    const req = https.get(MODEL_URL, { agent:false, ca:rootCertificates,
      minVersion:'TLSv1.2', rejectUnauthorized:true, signal:stop }, resolve);
    req.once('error', reject);
    req.setTimeout(45_000, () => req.destroy(new Error('timeout')));
  });
  const path = join(pack, MODEL);
  try {
    const length = response.headers['content-length'];
    if (response.statusCode !== 200 || (length != null && length !== String(MODEL_BYTES))) throw new Error('download');
    const file = await open(path, F.O_WRONLY | F.O_CREAT | F.O_EXCL | F.O_NOFOLLOW, 0o600);
    try {
      let size = 0;
      for await (const chunk of response) {
        stop.throwIfAborted();
        size += chunk.length;
        if (size > MODEL_BYTES) throw new Error('download');
        await file.writeFile(chunk);
      }
      if (size !== MODEL_BYTES) throw new Error('download');
      await file.sync();
    } finally { await file.close(); }
  } finally { response.destroy(); }
}

async function verifyModel(pack, signal) {
  const file = await open(join(pack, MODEL), F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK);
  try {
    const stat = await file.stat({ bigint:true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(MODEL_BYTES)) throw new Error('integrity');
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose:false, signal })) hash.update(chunk);
    if (hash.digest('hex') !== MODEL_SHA256) throw new Error('integrity');
    return stat;
  } finally { await file.close(); }
}

// Node rename() could replace an existing empty directory. Darwin's
// renameatx_np(RENAME_EXCL) commits exactly once, including concurrent runs.
// Use the already verified managed interpreter, without site packages.
const PUBLISH = `
import ctypes, os, sys
def checked(path, device, inode):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    st = os.fstat(fd)
    if (st.st_dev, st.st_ino) != (int(device), int(inode)):
        sys.exit(1)
    return fd
src = checked('.', *sys.argv[1:3])
dst = checked('..', *sys.argv[3:5])
pack = checked('pack', *sys.argv[5:7])
model = os.open(b'${MODEL}', os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=pack)
st = os.fstat(model)
if (st.st_dev, st.st_ino, st.st_ctime_ns) != tuple(map(int, sys.argv[7:10])):
    sys.exit(1)
rename = ctypes.CDLL(None).renameatx_np
rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
if rename(src, b'pack', dst, b'${TARGET}', 0x00000004) != 0:
    sys.exit(1)
`;

export async function setupSilero({ personal, signal, progress = () => {} } = {}) {
  if (personal !== true) throw new Error('consent');
  if (!supportsSileroSetup(process.platform, process.arch, release())) throw new Error('platform');

  let stage, identity, step;
  const enter = name => {
    step = name;
    progress(name);
    signal?.throwIfAborted();
  };
  try {
    enter('directory');
    const original = homedir();
    if (!isAbsolute(original) || !(await existing(original))?.isDirectory()) throw new Error(step);
    const home = await realpath(original);
    await safeDirectory(home);
    const share = join(home, '.local/share');
    const parent = join(share, 'dsh-proactive-bots');
    for (const dir of [join(home, '.local'), share, parent]) {
      if (await existing(dir)) await safeDirectory(dir);
    }
    if (await existing(join(parent, TARGET))) throw new Error('exists');

    enter('lock');
    const lock = await pinnedLock();
    enter('uv');
    const uv = await findUv();
    enter('python');
    const installs = join(share, 'uv/python');
    await safeDirectory(join(share, 'uv'));
    await safeDirectory(installs);

    enter('directory');
    const owner = await safeDirectory(parent, true);
    stage = await mkdtemp(join(parent, '.setup-silero-'));
    identity = await safeDirectory(stage);
    const pack = join(stage, 'pack'), tmp = join(stage, 'tmp');
    await mkdir(pack, { mode:0o700 });
    const folder = await safeDirectory(pack);
    await mkdir(tmp, { mode:0o700 });
    // Pass exactly the verified bytes, never reopen the packaged lock in uv.
    await writeFile(join(stage, 'wheels.lock'), lock, { flag:'wx', mode:0o600 });
    const env = {
      HOME:tmp, TMPDIR:tmp, LANG:'en_US.UTF-8', PATH:'/usr/bin:/bin',
      UV_PYTHON_INSTALL_DIR:installs, UV_HTTP_TIMEOUT:'45', UV_HTTP_RETRIES:'1',
    };
    const options = { cwd:stage, env, signal };
    enter('venv');
    await run(uv, [...UV_FLAGS, 'venv', '--no-project', '--python', '3.13', '--relocatable',
      '--managed-python', '--no-cache', 'pack/venv'], options, 60_000);
    const python = join(pack, 'venv/bin/python3');
    const base = await realpath(python);
    if (!/^cpython-3\.13\.\d+-macos-aarch64-none\/bin\/python3\.13$/.test(relative(installs, base))) {
      throw new Error(step);
    }
    await run(python, ['-I', '-B', '-c',
      'import sys, platform; sys.exit(0 if sys.implementation.name == "cpython" and sys.version_info[:2] == (3, 13) and platform.machine() == "arm64" and sys.prefix != sys.base_prefix else 1)'],
    options, 15_000);
    enter('wheels');
    await run(uv, [...UV_FLAGS, 'pip', 'install', '--python', 'pack/venv/bin/python3',
      '--default-index', 'https://pypi.org/simple', '--keyring-provider', 'disabled',
      '--only-binary=:all:', '--require-hashes', '--no-cache', '-r', 'wheels.lock'], options, 10 * 60_000);
    enter('imports');
    await run(python, ['-I', '-B', '-c', 'import torch, numpy'], options, 90_000);
    enter('download');
    await download(pack, signal);
    enter('integrity');
    const model = await verifyModel(pack, signal);

    enter('publish');
    await safeDirectory(stage);
    await safeDirectory(pack);
    await safeDirectory(parent);
    signal?.throwIfAborted();
    // A cancellation before this commit point is safe. Once the atomic
    // operation starts, wait for its result instead of claiming a rollback.
    const expected = [identity.dev, identity.ino, owner.dev, owner.ino, folder.dev, folder.ino,
      model.dev, model.ino, model.ctimeNs].map(String);
    await run(base, ['-I', '-B', '-S', '-c', PUBLISH, ...expected], { cwd:stage, env }, 10_000);
  } catch (error) {
    if (signal?.aborted) throw new Error('cancelled');
    if (error.message === 'exists') throw new Error('exists');
    throw new Error(step);
  } finally {
    if (identity) {
      const current = await safeDirectory(stage).catch(() => null);
      if (current?.ino === identity.ino && current.dev === identity.dev) {
        await rm(stage, { recursive:true, force:true, maxRetries:2 }).catch(() => progress('cleanup'));
      } else progress('cleanup');
    }
  }
}
