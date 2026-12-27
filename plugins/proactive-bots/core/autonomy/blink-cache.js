import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { BLINK_FILES, BLINK_REVISION } from '../memory/blink-assets.js';

const PACKAGE = 'minishlab/blink-multilingual-64M-int8';
const CDN = new Set(['us.aws.cdn.hf.co', 'cas-bridge.xethub.hf.co', 'cdn-lfs.hf.co',
  'cdn-lfs-us-1.hf.co', 'cdn-lfs-eu-1.hf.co']);

export class BlinkError extends Error {}

async function stat(path) {
  try { return await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Never follow a symlink through an existing cache component. Do not repair
// permissions or change unrelated files in a pre-existing directory.
async function cacheRoot(create) {
  let path = homedir();
  if (!isAbsolute(path)) throw new BlinkError('storage');
  const leaf = 'blink-64m-' + BLINK_REVISION.slice(0, 8);
  for (const part of ['.local', 'share', 'dsh-proactive-bots', leaf]) {
    path = join(path, part);
    if (create) {
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const info = await stat(path);
    if (!info) return null;
    if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid()
        || (info.mode & (part === leaf ? 0o077 : 0o022))))) throw new BlinkError('storage');
  }
  return path;
}

async function snapshot(root) {
  const dir = join(root, 'verified');
  const folder = await stat(dir);
  if (!folder) return null;
  if (!folder.isDirectory() || (process.getuid && (folder.uid !== process.getuid() || (folder.mode & 0o077)))) {
    throw new BlinkError('storage');
  }
  let complete = true;
  for (const file of BLINK_FILES) {
    const info = await stat(join(dir, file.name));
    if (info && !info.isFile()) throw new BlinkError('storage');
    if (!info || info.size !== file.size) complete = false;
  }
  return { dir, complete };
}

// This is only an availability hint. The worker always verifies both hashes.
export async function cachedBlink() {
  const root = await cacheRoot(false);
  const local = root && await snapshot(root);
  return local?.complete ? local.dir : null;
}

async function responseFor(fetchImpl, name, signal) {
  const path = '/' + PACKAGE + '/resolve/' + BLINK_REVISION + '/' + name;
  let url = new URL(path, 'https://huggingface.co');
  for (let hop = 0; hop < 4; hop++) {
    signal.throwIfAborted();
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
        || !(CDN.has(url.hostname) || (url.hostname === 'huggingface.co' && url.pathname === path))) {
      throw new BlinkError('redirect');
    }
    const response = await fetchImpl(url.href, { method: 'GET', signal,
      redirect: 'manual', referrerPolicy: 'no-referrer', credentials: 'omit', cache: 'no-store' });
    if (!response.redirected && response.status === 200 && response.body) return response;
    await response.body?.cancel().catch(() => {});
    if (response.redirected || ![301, 302, 303, 307, 308].includes(response.status)) throw new BlinkError('network');
    const location = response.headers.get('location');
    if (!location) throw new BlinkError('redirect');
    try { url = new URL(location, url); }
    catch { throw new BlinkError('redirect'); }
  }
  throw new BlinkError('redirect');
}

async function download(file, stage, { fetchImpl, signal, progress }) {
  const output = await open(join(stage, file.name), 'wx', 0o600);
  try {
    const response = await responseFor(fetchImpl, file.name, signal);
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) !== file.size) {
      await response.body.cancel().catch(() => {});
      throw new BlinkError('integrity');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      bytes += chunk.length;
      if (bytes > file.size) throw new BlinkError('integrity');
      hash.update(chunk);
      for (let offset = 0; offset < chunk.length;) {
        const { bytesWritten } = await output.write(chunk, offset, chunk.length - offset);
        if (!bytesWritten) throw new BlinkError('storage');
        offset += bytesWritten;
      }
      progress(chunk.length);
    }
    if (bytes !== file.size || hash.digest('hex') !== file.sha) throw new BlinkError('integrity');
    await output.sync();
  } finally { await output.close(); }
}

export async function installBlink(options) {
  const { signal } = options;
  signal.throwIfAborted();
  const root = await cacheRoot(true);
  await snapshot(root);
  const stage = await mkdtemp(join(root, '.pending-'));
  let published = false;
  try {
    for (const file of BLINK_FILES) await download(file, stage, options);
    const existing = await snapshot(root);
    const target = join(root, 'verified');
    signal.throwIfAborted();
    if (!existing) {
      await rename(stage, target);
      published = true;
    } else {
      // Repair only the two known files, with identical version and digests.
      // No partly written file can be observed. Loading rechecks the full pair.
      for (const { name } of BLINK_FILES) {
        signal.throwIfAborted();
        await rename(join(stage, name), join(target, name));
      }
    }
    return target;
  } finally {
    if (!published) await rm(stage, { recursive: true, force: true });
  }
}
