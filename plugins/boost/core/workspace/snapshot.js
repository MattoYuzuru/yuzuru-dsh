/**
 * Hardened workspace snapshot, delta diffing, rollback, and check auto-detection for Boost.
 *
 * - Git repos: full dirty-baseline isolation via `GIT_INDEX_FILE` / `GIT_OBJECT_DIRECTORY`
 *   with `GIT_SAFE_ARGS`, `resolveRepoSafeGitArgs`, unborn repo, worktree, and symlink safety.
 * - Non-Git workspaces: deterministic file-manifest SHA-256 baseline + delta diffing + rollback.
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import {
  access,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  rmdir,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { extractOutputTail, throwIfAborted } from '../helpers.js';

const execute = promisify(execFile);
const FILE_READ_CONCURRENCY = 8;
const GIT_ANCESTOR_TTL_MS = 5_000;
const GIT_ANCESTOR_CACHE_MAX = 64;
const MAKEFILE_MAX_READ_BYTES = 64 * 1024;
const REPO_SAFE_CACHE_TTL_MS = 5_000;

export const GIT_SAFE_ARGS = Object.freeze([
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'diff.external=',
  '-c', 'core.pager=cat',
  '-c', 'credential.helper=',
]);

const UNSAFE_LOCAL_GIT_KEY_RE = /^(?:filter\..+\.(?:clean|smudge|process)|diff\..+\.(?:command|textconv)|core\.(?:sshcommand|askpass))$/i;
const repoSafeArgsCache = new Map();

export const DEFAULT_SNAPSHOT_LIMITS = Object.freeze({
  maxTotalBytes: 32 * 1024 * 1024,
  maxFiles: 5000,
  reviewExcerptBytes: 128 * 1024,
  gitMaxBuffer: 32 * 1024 * 1024,
});

export const DEFAULT_IGNORED_ARTIFACTS = Object.freeze({
  anyDepthDirs: Object.freeze([
    '.pytest_cache',
    '__pycache__',
    '.mypy_cache',
    '.ruff_cache',
    '.nyc_output',
    '.vitest',
    '.jest-cache',
  ]),
  topLevelDirs: Object.freeze([
    'coverage',
    'test-results',
  ]),
  anyDepthExactFiles: Object.freeze([
    '.DS_Store',
    '.coverage',
  ]),
  anyDepthExtensions: Object.freeze([
    '.pyc',
    '.pyo',
  ]),
});

const ANY_DEPTH_DIRS = new Set(DEFAULT_IGNORED_ARTIFACTS.anyDepthDirs);
const TOP_LEVEL_DIRS = new Set(DEFAULT_IGNORED_ARTIFACTS.topLevelDirs);
const ANY_DEPTH_EXACT_FILES = new Set(DEFAULT_IGNORED_ARTIFACTS.anyDepthExactFiles);
const NON_GIT_SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', 'dist', 'build', ...DEFAULT_IGNORED_ARTIFACTS.anyDepthDirs]);

const gitAncestorCache = new Map();

function baseGitEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra,
  };
}

function containsPath(root, target) {
  if (!root || !target) return false;
  const rel = relative(root, target);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function hasGitAncestor(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return false;
  const now = Date.now();
  const cached = gitAncestorCache.get(dir);
  if (cached && now - cached.at < GIT_ANCESTOR_TTL_MS) {
    return cached.value;
  }
  let found = false;
  try {
    let cur = resolve(dir);
    for (let depth = 0; depth < 64; depth++) {
      if (existsSync(join(cur, '.git'))) {
        found = true;
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {
    found = false;
  }
  if (gitAncestorCache.size >= GIT_ANCESTOR_CACHE_MAX) {
    const oldest = gitAncestorCache.keys().next().value;
    if (oldest !== undefined) gitAncestorCache.delete(oldest);
  }
  gitAncestorCache.set(dir, { value: found, at: now });
  return found;
}

export function isIgnoredArtifactPath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return false;

  if (parts.length > 1 && TOP_LEVEL_DIRS.has(parts[0])) return true;
  for (let i = 0; i < parts.length - 1; i++) {
    if (ANY_DEPTH_DIRS.has(parts[i])) return true;
  }
  const base = parts[parts.length - 1];
  if (ANY_DEPTH_EXACT_FILES.has(base)) return true;
  if (base.startsWith('.coverage.')) return true;
  for (const ext of DEFAULT_IGNORED_ARTIFACTS.anyDepthExtensions) {
    if (base.endsWith(ext)) return true;
  }
  return false;
}

export function shellQuote(value) {
  if (typeof value !== 'string' || /[\0\r\n]/.test(value)) {
    throw new Error('Unsafe path characters for shell command generation');
  }
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function resolveRepoSafeGitArgs(cwd, signal) {
  if (typeof cwd !== 'string' || !cwd) return GIT_SAFE_ARGS;
  const now = Date.now();
  const cached = repoSafeArgsCache.get(cwd);
  if (cached && now - cached.at < REPO_SAFE_CACHE_TTL_MS) {
    return cached.args;
  }
  const extra = [];
  try {
    const { stdout } = await execute(
      'git',
      [...GIT_SAFE_ARGS, 'config', '--local', '--name-only', '--get-regexp', '^(filter\\.|diff\\.|core\\.(sshCommand|askPass))'],
      {
        cwd,
        signal,
        encoding: 'utf8',
        maxBuffer: 256 * 1024,
        timeout: 5_000,
        env: baseGitEnv(),
      },
    );
    const seen = new Set();
    for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
      const key = rawLine.trim();
      if (!key || !UNSAFE_LOCAL_GIT_KEY_RE.test(key) || seen.has(key.toLowerCase())) continue;
      seen.add(key.toLowerCase());
      extra.push('-c', `${key}=`);
    }
  } catch {}
  const combined = extra.length > 0 ? Object.freeze([...GIT_SAFE_ARGS, ...extra]) : GIT_SAFE_ARGS;
  if (repoSafeArgsCache.size >= GIT_ANCESTOR_CACHE_MAX) {
    const oldest = repoSafeArgsCache.keys().next().value;
    if (oldest !== undefined) repoSafeArgsCache.delete(oldest);
  }
  repoSafeArgsCache.set(cwd, { args: combined, at: now });
  return combined;
}

async function git(cwd, args, signal, maxBuffer = DEFAULT_SNAPSHOT_LIMITS.gitMaxBuffer, envExtra = {}, timeout = 30_000) {
  throwIfAborted(signal);
  try {
    const safeArgs = await resolveRepoSafeGitArgs(cwd, signal);
    const { stdout } = await execute('git', [...safeArgs, ...args], {
      cwd,
      signal,
      encoding: 'buffer',
      maxBuffer,
      timeout,
      env: baseGitEnv(envExtra),
    });
    return stdout;
  } catch (error) {
    throwIfAborted(signal);
    throw error;
  }
}

async function gitWithInput(cwd, args, inputBuffer, signal, envExtra = {}, timeout = 30_000) {
  throwIfAborted(signal);
  const safeArgs = await resolveRepoSafeGitArgs(cwd, signal);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', [...safeArgs, ...args], {
      cwd,
      env: baseGitEnv(envExtra),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    let timer;

    const finish = (err, stdout) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(stdout);
    };

    const onAbort = () => {
      child.kill('SIGTERM');
      try {
        throwIfAborted(signal);
      } catch (abortErr) {
        finish(abortErr);
      }
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error(`git ${args[0] ?? ''} timed out after ${timeout}ms`));
    }, timeout);

    child.stdout.on('data', chunk => outChunks.push(chunk));
    child.stderr.on('data', chunk => errChunks.push(chunk));
    child.on('error', err => finish(err));
    child.on('close', (code) => {
      if (signal?.aborted) {
        try { throwIfAborted(signal); } catch (abortErr) { finish(abortErr); }
        return;
      }
      if (code === 0) {
        finish(null, Buffer.concat(outChunks));
      } else {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim();
        const err = new Error(stderr || `git ${args[0] ?? ''} exited with code ${code}`);
        err.code = code;
        err.stdout = Buffer.concat(outChunks);
        err.stderr = Buffer.concat(errChunks);
        finish(err);
      }
    });

    child.stdin.on('error', () => undefined);
    child.stdin.end(inputBuffer);
  });
}

export async function gitRoot(cwd, signal) {
  try {
    const root = (await git(cwd, ['rev-parse', '--show-toplevel'], signal, 1024 * 1024)).toString('utf8').trimEnd();
    return realpath(root);
  } catch (error) {
    throwIfAborted(signal);
    const stderr = Buffer.isBuffer(error?.stderr) ? error.stderr.toString('utf8') : String(error?.message ?? '');
    if (/not a git repository/i.test(stderr)) {
      return null;
    }
    throw error;
  }
}

async function resolveHeadRevision(realRoot, signal) {
  return git(realRoot, ['rev-parse', '--verify', 'HEAD'], signal, 1024 * 1024)
    .then(buf => buf.toString('utf8').trim())
    .catch(() => {
      throwIfAborted(signal);
      return null;
    });
}

async function resolveHeadAndEmptyTree(realRoot, signal) {
  const [headResult, emptyTreeBuf] = await Promise.all([
    resolveHeadRevision(realRoot, signal),
    gitWithInput(realRoot, ['hash-object', '-t', 'tree', '--stdin'], Buffer.alloc(0), signal),
  ]);
  const emptyTreeSha = emptyTreeBuf.toString('utf8').trim();
  if (!headResult) {
    return { revision: 'UNBORN', headTree: emptyTreeSha, emptyTreeSha, unborn: true };
  }
  const headTree = (await git(realRoot, ['rev-parse', '--verify', 'HEAD^{tree}'], signal, 1024 * 1024)).toString('utf8').trim();
  return { revision: headResult, headTree, emptyTreeSha, unborn: false };
}

async function validateSymlinkTarget(realRoot, target) {
  try {
    const resolved = await realpath(target);
    if (!containsPath(realRoot, resolved)) {
      throw new Error('Untracked symlink points outside the worktree');
    }
    return;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const parentReal = await realpath(dirname(target));
  if (!containsPath(realRoot, parentReal)) {
    throw new Error('Untracked symlink parent is outside the worktree');
  }
  const rawTarget = await readlink(target);
  const logicalDest = resolve(parentReal, rawTarget);
  if (!containsPath(realRoot, logicalDest)) {
    throw new Error('Dangling untracked symlink points outside the worktree');
  }
}

async function inspectUntrackedMeta(realRoot, relPath, signal) {
  throwIfAborted(signal);
  const target = resolve(realRoot, relPath);
  const position = relative(realRoot, target);
  if (!position || position === '..' || position.startsWith('..' + sep) || isAbsolute(position)) {
    throw new Error('Untracked path is outside the worktree');
  }
  const info = await lstat(target);
  if (info.isSymbolicLink()) {
    await validateSymlinkTarget(realRoot, target);
    const data = await readlink(target, { encoding: 'buffer' });
    return { path: relPath, target, mode: 'link', bytes: data.length, data };
  }
  if (!info.isFile()) {
    throw new Error('Untracked patch content is unsupported or exceeds the safety budget');
  }
  const resolved = await realpath(target);
  if (!containsPath(realRoot, resolved)) {
    throw new Error('Untracked path escapes the worktree via symlink');
  }
  return {
    path: relPath,
    target,
    mode: info.mode & 0o111 ? 'executable' : 'file',
    bytes: info.size,
    data: null,
  };
}

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function parseNameStatusZ(buffer) {
  const tokens = buffer.toString('utf8').split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (!status) continue;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const from = tokens[++i] ?? '';
      const to = tokens[++i] ?? '';
      entries.push({ path: to || from, status, from });
    } else {
      const path = tokens[++i] ?? '';
      if (path) entries.push({ path, status });
    }
  }
  return entries;
}

function parseNumstatZ(buffer) {
  const binaryPaths = new Set();
  const tokens = buffer.toString('utf8').split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    const parts = entry.split('\t');
    if (parts.length < 3) continue;
    const [added, deleted, path] = parts;
    if (added === '-' && deleted === '-') {
      if (path) {
        binaryPaths.add(path);
      } else {
        const from = tokens[++i] ?? '';
        const to = tokens[++i] ?? '';
        if (to || from) binaryPaths.add(to || from);
      }
    }
  }
  return binaryPaths;
}

function parseRawZ(buffer) {
  const tokens = buffer.toString('utf8').split('\0');
  const entries = [];
  let hasSubmodule = false;
  for (let i = 0; i < tokens.length; i++) {
    const header = tokens[i];
    if (!header || !header.startsWith(':')) continue;
    const cols = header.slice(1).split(' ');
    if (cols.length < 5) continue;
    const [oldMode, newMode, oldOid, newOid, status] = cols;
    const code = status[0];
    let path = '';
    if (code === 'R' || code === 'C') {
      i++;
      path = tokens[++i] ?? '';
    } else {
      path = tokens[++i] ?? '';
    }
    if (oldMode === '160000' || newMode === '160000') hasSubmodule = true;
    entries.push({ oldMode, newMode, oldOid, newOid, status, path });
  }
  return { entries, hasSubmodule };
}

function sliceUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

function buildReviewExcerpt(patchText, fileManifest, reviewExcerptBytes) {
  const patchBytes = Buffer.byteLength(patchText, 'utf8');
  if (patchBytes <= reviewExcerptBytes) {
    return { reviewText: patchText, truncated: false };
  }
  const sliced = sliceUtf8Bytes(patchText, reviewExcerptBytes);
  const notice = `\n\n[Review excerpt truncated at ~${reviewExcerptBytes} bytes (${fileManifest.length} total changed/new files). Full SHA-256 digest covers ALL files. Inspect remaining files directly with read/grep.]`;
  return { reviewText: sliced + notice, truncated: true };
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function isRegularFile(filePath) {
  try {
    const info = await lstat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function isExecutable(filePath) {
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function captureWorktreeTrees(ctx, signal, options = {}) {
  const maxTotalBytes = options.maxTotalBytes ?? ctx.limits.maxTotalBytes;
  const maxFiles = options.maxFiles ?? ctx.limits.maxFiles;
  const includeArtifacts = options.includeArtifacts === true;

  const [unmergedRaw, modifiedTrackedRaw, untrackedRaw] = await Promise.all([
    git(ctx.realRoot, ['ls-files', '-u', '-z'], signal, 4 * 1024 * 1024),
    git(ctx.realRoot, ['diff', '--name-only', '-z', '--'], signal, ctx.limits.gitMaxBuffer),
    git(ctx.realRoot, ['ls-files', '--others', '--exclude-standard', '-z'], signal, ctx.limits.gitMaxBuffer),
  ]);
  if (unmergedRaw.length > 0) {
    throw new Error('Resolve Git merge conflicts before running Boost');
  }

  const modifiedTrackedPaths = modifiedTrackedRaw.toString('utf8').split('\0').filter(Boolean);
  let trackedBytes = 0;
  if (modifiedTrackedPaths.length > 0) {
    const sizes = await mapWithConcurrency(modifiedTrackedPaths, FILE_READ_CONCURRENCY, async (relPath) => {
      throwIfAborted(signal);
      const target = resolve(ctx.realRoot, relPath);
      if (!containsPath(ctx.realRoot, target)) return 0;
      const info = await lstat(target).catch(() => null);
      return info?.isFile() ? info.size : 0;
    });
    for (const sz of sizes) {
      trackedBytes += sz;
      if (trackedBytes > maxTotalBytes) {
        throw new Error(`Modified tracked files exceed the snapshot safety budget (${trackedBytes} > ${maxTotalBytes} bytes)`);
      }
    }
  }

  const allUntracked = untrackedRaw.toString('utf8').split('\0').filter(Boolean).sort();
  const candidateUntracked = includeArtifacts
    ? allUntracked
    : allUntracked.filter(p => !isIgnoredArtifactPath(p));

  if (candidateUntracked.length > maxFiles) {
    throw new Error(`Too many untracked files for one snapshot (${candidateUntracked.length} > ${maxFiles})`);
  }

  const metas = await mapWithConcurrency(candidateUntracked, FILE_READ_CONCURRENCY, p => inspectUntrackedMeta(ctx.realRoot, p, signal));
  let totalCandidateBytes = trackedBytes;
  for (const meta of metas) {
    totalCandidateBytes += meta.bytes;
    if (totalCandidateBytes > maxTotalBytes) {
      throw new Error('Untracked patch content is unsupported or exceeds the safety budget');
    }
  }

  const seq = ++ctx.indexSeq;
  const tmpIndex = join(ctx.scratchDir, `index-${seq}`);
  const scratchEnv = {
    GIT_INDEX_FILE: tmpIndex,
    GIT_OBJECT_DIRECTORY: ctx.scratchObjectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: ctx.realObjectsDir,
  };

  try {
    let stagedTree = ctx.emptyTreeSha;
    const idxStat = await stat(ctx.realIndexPath).catch(() => null);
    if (idxStat) {
      await copyFile(ctx.realIndexPath, tmpIndex);
      const flooredMtimeSec = Math.floor(idxStat.mtimeMs / 1000);
      const flooredAtimeSec = Math.floor(idxStat.atimeMs / 1000);
      await utimes(tmpIndex, flooredAtimeSec, flooredMtimeSec);
      const sig = `${idxStat.ino}:${idxStat.size}:${idxStat.mtimeMs}:${idxStat.ctimeMs}`;
      if (ctx.cachedIndexSig === sig && ctx.cachedStagedTree) {
        stagedTree = ctx.cachedStagedTree;
      } else {
        stagedTree = (await git(ctx.realRoot, ['write-tree'], signal, 1024 * 1024, scratchEnv)).toString('utf8').trim();
        ctx.cachedIndexSig = sig;
        ctx.cachedStagedTree = stagedTree;
      }
    } else {
      ctx.cachedIndexSig = null;
      ctx.cachedStagedTree = ctx.emptyTreeSha;
    }

    await git(ctx.realRoot, ['add', '-u'], signal, 1024 * 1024, scratchEnv);

    if (candidateUntracked.length > 0) {
      const nulPaths = Buffer.from(candidateUntracked.join('\0') + '\0', 'utf8');
      await gitWithInput(ctx.realRoot, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], nulPaths, signal, scratchEnv);
    }

    const worktreeTree = (await git(ctx.realRoot, ['write-tree'], signal, 1024 * 1024, scratchEnv)).toString('utf8').trim();
    return {
      stagedTree,
      worktreeTree,
      untrackedCount: candidateUntracked.length,
      totalCandidateBytes,
    };
  } finally {
    await unlink(tmpIndex).catch(() => undefined);
  }
}

export async function createBaselineContext(root, signal, options = {}) {
  const realRoot = await realpath(root).catch(() => root);
  const limits = {
    ...DEFAULT_SNAPSHOT_LIMITS,
    ...(options.maxTotalBytes !== undefined ? { maxTotalBytes: options.maxTotalBytes } : {}),
    ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
    ...(options.reviewExcerptBytes !== undefined ? { reviewExcerptBytes: options.reviewExcerptBytes } : {}),
    ...(options.gitMaxBuffer !== undefined ? { gitMaxBuffer: options.gitMaxBuffer } : {}),
  };

  const scratchDir = await mkdtemp(join(tmpdir(), 'dsh-boost-git-'));
  await mkdir(join(scratchDir, 'objects'), { mode: 0o700, recursive: true });
  const scratchObjectsDir = join(scratchDir, 'objects');

  try {
    const [headInfo, objectsPathBuf, indexPathBuf] = await Promise.all([
      resolveHeadAndEmptyTree(realRoot, signal),
      git(realRoot, ['rev-parse', '--git-path', 'objects'], signal, 1024 * 1024),
      git(realRoot, ['rev-parse', '--git-path', 'index'], signal, 1024 * 1024),
    ]);

    const realObjectsDir = resolve(realRoot, objectsPathBuf.toString('utf8').trim());
    const realIndexPath = resolve(realRoot, indexPathBuf.toString('utf8').trim());

    const ctx = {
      kind: 'git',
      realRoot,
      limits,
      scratchDir,
      scratchObjectsDir,
      realObjectsDir,
      realIndexPath,
      revision: headInfo.revision,
      headTree: headInfo.headTree,
      emptyTreeSha: headInfo.emptyTreeSha,
      unborn: headInfo.unborn,
      baselineTree: '',
      baselineStagedTree: '',
      dirtyFiles: [],
      indexSeq: 0,
      disposed: false,
      async dispose() {
        if (ctx.disposed) return;
        ctx.disposed = true;
        await rm(scratchDir, { recursive: true, force: true });
      },
    };

    const captured = await captureWorktreeTrees(ctx, signal, options);
    ctx.baselineTree = captured.worktreeTree;
    ctx.baselineStagedTree = captured.stagedTree;

    const baselineDirty = (ctx.baselineTree !== ctx.headTree) || (ctx.baselineStagedTree !== ctx.headTree);
    let dirtyFiles = [];
    if (baselineDirty) {
      const ns = await git(
        realRoot,
        ['diff', '--name-status', '-z', '--no-renames', ctx.headTree, ctx.baselineTree],
        signal,
        limits.gitMaxBuffer,
        {
          GIT_OBJECT_DIRECTORY: scratchObjectsDir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: realObjectsDir,
        },
      );
      dirtyFiles = parseNameStatusZ(ns).map(item => item.path);
    }
    ctx.dirtyFiles = dirtyFiles;

    const baseDigest = createHash('sha256')
      .update(JSON.stringify([ctx.revision, ctx.baselineTree, ctx.baselineTree, ctx.baselineStagedTree, 0]))
      .digest('hex');

    ctx.baselineSnapshot = {
      revision: ctx.revision,
      digest: baseDigest,
      dirty: baselineDirty,
      changed: ctx.baselineTree !== ctx.headTree,
      baselineDirty,
      dirtyFiles,
      worktreeTree: ctx.baselineTree,
      stagedTree: ctx.baselineStagedTree,
      totalBytes: 0,
      truncated: false,
      fileManifest: [],
      reviewText: '',
    };

    return ctx;
  } catch (error) {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function snapshotWithBaseline(baselineCtx, signal, options = {}) {
  if (baselineCtx?.kind === 'non-git') {
    return snapshotNonGit(baselineCtx, signal, options);
  }

  const reviewExcerptBytes = options.reviewExcerptBytes ?? baselineCtx.limits.reviewExcerptBytes;
  const allowBinary = options.allowBinary === true;
  const gitMaxBuffer = options.gitMaxBuffer ?? baselineCtx.limits.gitMaxBuffer;

  const [headRev, captured] = await Promise.all([
    resolveHeadRevision(baselineCtx.realRoot, signal),
    captureWorktreeTrees(baselineCtx, signal, options),
  ]);
  const revision = headRev ?? 'UNBORN';
  const headTree = revision === baselineCtx.revision
    ? baselineCtx.headTree
    : revision === 'UNBORN'
      ? baselineCtx.emptyTreeSha
      : (await git(baselineCtx.realRoot, ['rev-parse', '--verify', 'HEAD^{tree}'], signal, 1024 * 1024)).toString('utf8').trim();

  const objEnv = {
    GIT_OBJECT_DIRECTORY: baselineCtx.scratchObjectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: baselineCtx.realObjectsDir,
  };

  const treeChanged = captured.worktreeTree !== baselineCtx.baselineTree;
  let patchBuf = Buffer.alloc(0);
  let numstatBuf = Buffer.alloc(0);
  let rawBuf = Buffer.alloc(0);

  if (treeChanged) {
    [patchBuf, numstatBuf, rawBuf] = await Promise.all([
      git(
        baselineCtx.realRoot,
        ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--submodule=short', '--no-renames', baselineCtx.baselineTree, captured.worktreeTree],
        signal,
        gitMaxBuffer,
        objEnv,
      ),
      git(
        baselineCtx.realRoot,
        ['diff', '--numstat', '-z', '--no-renames', baselineCtx.baselineTree, captured.worktreeTree],
        signal,
        gitMaxBuffer,
        objEnv,
      ),
      git(
        baselineCtx.realRoot,
        ['diff', '--raw', '-z', '--no-renames', baselineCtx.baselineTree, captured.worktreeTree],
        signal,
        gitMaxBuffer,
        objEnv,
      ),
    ]);
  }

  const binaryPaths = parseNumstatZ(numstatBuf);
  const { entries: rawEntries, hasSubmodule } = parseRawZ(rawBuf);
  if (!allowBinary && (binaryPaths.size > 0 || hasSubmodule)) {
    throw new Error('Binary and submodule changes require a separate check');
  }

  const fileManifest = rawEntries.map(item => ({
    path: item.path,
    kind: item.status === 'A' ? 'added' : 'tracked',
    status: item.status,
    ...(binaryPaths.has(item.path) ? { binary: true } : {}),
  }));

  let patchText = patchBuf.toString('utf8');
  if (allowBinary && binaryPaths.size > 0) {
    const markers = [];
    for (const relPath of binaryPaths) {
      const target = resolve(baselineCtx.realRoot, relPath);
      const info = containsPath(baselineCtx.realRoot, target) ? await lstat(target).catch(() => null) : null;
      const sizeNote = info?.isFile() ? `${info.size} bytes` : 'deleted/non-file';
      markers.push(`[binary ${JSON.stringify(relPath)}: ${sizeNote}]`);
    }
    patchText = `${patchText}${patchText && !patchText.endsWith('\n') ? '\n' : ''}${markers.join('\n')}\n`;
  }

  const { reviewText, truncated } = buildReviewExcerpt(patchText, fileManifest, reviewExcerptBytes);
  const digest = createHash('sha256')
    .update(JSON.stringify([revision, baselineCtx.baselineTree, captured.worktreeTree, captured.stagedTree, patchBuf.length]))
    .digest('hex');

  return {
    revision,
    digest,
    dirty: captured.stagedTree !== headTree,
    changed: treeChanged,
    baselineDirty: baselineCtx.baselineSnapshot.baselineDirty,
    dirtyFiles: baselineCtx.dirtyFiles,
    worktreeTree: captured.worktreeTree,
    stagedTree: captured.stagedTree,
    totalBytes: patchBuf.length,
    truncated,
    fileManifest,
    reviewText,
  };
}

export async function checkWhitespaceDelta(baselineCtx, currentSnap, signal, options = {}) {
  throwIfAborted(signal);
  if (baselineCtx?.kind === 'non-git') {
    return {
      name: 'Workspace hygiene',
      passed: true,
      exitCode: 0,
      timedOut: false,
      denied: false,
      durationMs: 0,
    };
  }
  const maxOutputBytes = options.checkOutputBytes ?? 16_384;
  const startedAt = Date.now();
  const targetTree = currentSnap?.worktreeTree ?? baselineCtx.baselineTree;

  if (targetTree === baselineCtx.baselineTree) {
    return {
      name: 'Git whitespace',
      passed: true,
      exitCode: 0,
      timedOut: false,
      denied: false,
      durationMs: Date.now() - startedAt,
    };
  }

  const objEnv = {
    GIT_OBJECT_DIRECTORY: baselineCtx.scratchObjectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: baselineCtx.realObjectsDir,
  };

  try {
    await git(
      baselineCtx.realRoot,
      ['diff', '--check', '--no-renames', baselineCtx.baselineTree, targetTree],
      signal,
      Math.max(maxOutputBytes * 4, 256 * 1024),
      objEnv,
      15_000,
    );
    return {
      name: 'Git whitespace',
      passed: true,
      exitCode: 0,
      timedOut: false,
      denied: false,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    throwIfAborted(signal);
    const timedOut = Boolean(error?.killed) && error?.signal === 'SIGTERM';
    const exitCode = Number.isInteger(error?.code) ? error.code : 1;
    const outputTail = extractOutputTail({ stdout: error?.stdout, stderr: error?.stderr }, maxOutputBytes);
    return {
      name: 'Git whitespace',
      passed: false,
      exitCode,
      timedOut,
      denied: false,
      durationMs: Date.now() - startedAt,
      ...(outputTail ? { outputTail } : {}),
    };
  }
}

async function assertRollbackAncestorsContained(realRoot, relPath) {
  const target = resolve(realRoot, relPath);
  if (!containsPath(realRoot, target) || target === realRoot) {
    throw new Error(`Refusing rollback path outside worktree: ${relPath}`);
  }
  let cur = dirname(target);
  while (cur !== realRoot && containsPath(realRoot, cur)) {
    const info = await lstat(cur).catch(() => null);
    if (info) {
      if (info.isSymbolicLink()) {
        throw new Error(`Refusing rollback through symlink directory: ${relPath}`);
      }
      const resolvedCur = await realpath(cur);
      if (!containsPath(realRoot, resolvedCur)) {
        throw new Error(`Refusing rollback through symlink outside worktree: ${relPath}`);
      }
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return target;
}

async function assertRollbackPathContained(realRoot, relPath, { allowUnlinkSymlink = false } = {}) {
  const target = await assertRollbackAncestorsContained(realRoot, relPath);
  const targetInfo = await lstat(target).catch(() => null);
  if (targetInfo) {
    if (targetInfo.isSymbolicLink()) {
      if (!allowUnlinkSymlink) {
        throw new Error(`Refusing rollback onto symlink target: ${relPath}`);
      }
    } else {
      const resolvedTarget = await realpath(target);
      if (!containsPath(realRoot, resolvedTarget) || resolvedTarget === realRoot) {
        throw new Error(`Refusing rollback target outside worktree: ${relPath}`);
      }
    }
  }
  return { target, isSymlink: Boolean(targetInfo?.isSymbolicLink()) };
}

async function writeFileNoFollow(target, content) {
  const targetInfo = await lstat(target).catch(() => null);
  if (targetInfo?.isSymbolicLink()) {
    await unlink(target);
  }
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(target, flags, 0o644);
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

async function pruneEmptyParents(realRoot, filePath) {
  let cur = dirname(filePath);
  while (cur !== realRoot && containsPath(realRoot, cur)) {
    const resolvedCur = await realpath(cur).catch(() => null);
    if (!resolvedCur || resolvedCur === realRoot || !containsPath(realRoot, resolvedCur)) break;
    const entries = await readdir(cur).catch(() => null);
    if (!entries || entries.length > 0) break;
    await rmdir(cur).catch(() => undefined);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

export async function rollbackToBaseline(baselineCtx, options = {}) {
  if (baselineCtx?.kind === 'non-git') {
    return rollbackNonGit(baselineCtx);
  }
  const signal = AbortSignal.timeout(options.timeoutMs ?? 15_000);
  try {
    const realRoot = await realpath(baselineCtx.realRoot);
    const currentRev = (await resolveHeadRevision(realRoot, signal)) ?? 'UNBORN';
    if (currentRev !== baselineCtx.revision) {
      return { rolledBack: false, rollbackSkipped: 'head-changed' };
    }

    const captured = await captureWorktreeTrees(baselineCtx, signal, { allowBinary: true });
    if (captured.worktreeTree === baselineCtx.baselineTree) {
      return { rolledBack: true, restoredCount: 0, removedCount: 0 };
    }

    const objEnv = {
      GIT_OBJECT_DIRECTORY: baselineCtx.scratchObjectsDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: baselineCtx.realObjectsDir,
    };
    const nsBuf = await git(
      realRoot,
      ['diff', '--name-status', '-z', '--no-renames', baselineCtx.baselineTree, captured.worktreeTree],
      signal,
      baselineCtx.limits.gitMaxBuffer,
      objEnv,
    );
    const changes = parseNameStatusZ(nsBuf);
    const removePaths = [];
    const restorePaths = [];

    for (const item of changes) {
      const code = item.status[0];
      if (code === 'A') removePaths.push(item.path);
      else if (code === 'T') {
        removePaths.push(item.path);
        restorePaths.push(item.path);
      } else if (code === 'M' || code === 'D') {
        restorePaths.push(item.path);
      }
    }

    for (const relPath of removePaths) {
      const { target } = await assertRollbackPathContained(realRoot, relPath, { allowUnlinkSymlink: true });
      await rm(target, { force: true, recursive: true });
      await pruneEmptyParents(realRoot, target);
    }

    if (restorePaths.length > 0) {
      for (const relPath of restorePaths) {
        const { target, isSymlink } = await assertRollbackPathContained(realRoot, relPath, { allowUnlinkSymlink: true });
        if (isSymlink) {
          await unlink(target);
        }
      }
      const tmpIndex = join(baselineCtx.scratchDir, `rollback-index-${++baselineCtx.indexSeq}`);
      const checkoutEnv = { ...objEnv, GIT_INDEX_FILE: tmpIndex };
      try {
        const nulPaths = Buffer.from(restorePaths.join('\0') + '\0', 'utf8');
        await gitWithInput(
          realRoot,
          ['checkout', baselineCtx.baselineTree, '--pathspec-from-file=-', '--pathspec-file-nul'],
          nulPaths,
          signal,
          checkoutEnv,
        );
      } finally {
        await unlink(tmpIndex).catch(() => undefined);
      }
    }

    return {
      rolledBack: true,
      restoredCount: restorePaths.length,
      removedCount: removePaths.length,
    };
  } catch (error) {
    return {
      rolledBack: false,
      rollbackError: error instanceof Error ? error.message : String(error),
    };
  }
}

/* --- Non-Git Workspace Baseline / Snapshot / Rollback --- */

async function scanNonGitWorkspace(realRoot, limits, signal) {
  const entries = new Map();
  let totalBytes = 0;

  async function walk(dir) {
    throwIfAborted(signal);
    const items = await readdir(dir, { withFileTypes: true }).catch(() => []);
    items.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const item of items) {
      if (item.name.startsWith('.') && NON_GIT_SKIP_DIRS.has(item.name)) continue;
      if (item.isDirectory()) {
        if (NON_GIT_SKIP_DIRS.has(item.name)) continue;
        await walk(join(dir, item.name));
      } else if (item.isFile()) {
        const full = join(dir, item.name);
        const rel = relative(realRoot, full).replace(/\\/g, '/');
        if (isIgnoredArtifactPath(rel)) continue;
        if (entries.size >= limits.maxFiles) break;
        const info = await lstat(full).catch(() => null);
        if (!info || !info.isFile()) continue;
        if (totalBytes + info.size > limits.maxTotalBytes) continue;
        const buf = await readFile(full).catch(() => null);
        if (!buf) continue;
        totalBytes += buf.length;
        const sha = createHash('sha256').update(buf).digest('hex');
        entries.set(rel, { sha, bytes: buf.length, content: buf });
      }
    }
  }

  await walk(realRoot);
  return entries;
}

export async function createNonGitBaselineContext(root, signal, options = {}) {
  const realRoot = await realpath(root).catch(() => resolve(root));
  const limits = {
    ...DEFAULT_SNAPSHOT_LIMITS,
    ...(options.maxTotalBytes !== undefined ? { maxTotalBytes: options.maxTotalBytes } : {}),
    ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
    ...(options.reviewExcerptBytes !== undefined ? { reviewExcerptBytes: options.reviewExcerptBytes } : {}),
  };

  const baselineEntries = await scanNonGitWorkspace(realRoot, limits, signal);
  const digestInput = [...baselineEntries.entries()].map(([p, v]) => [p, v.sha, v.bytes]);
  const digest = createHash('sha256').update(JSON.stringify(['NON_GIT', digestInput])).digest('hex');

  const ctx = {
    kind: 'non-git',
    realRoot,
    limits,
    revision: 'NON_GIT',
    baselineEntries,
    dirtyFiles: [],
    disposed: false,
    async dispose() {
      ctx.disposed = true;
      baselineEntries.clear();
    },
  };

  ctx.baselineSnapshot = {
    revision: 'NON_GIT',
    digest,
    dirty: false,
    changed: false,
    baselineDirty: false,
    dirtyFiles: [],
    totalBytes: 0,
    truncated: false,
    fileManifest: [],
    reviewText: '',
    nonGitWorkspace: true,
  };

  return ctx;
}

export async function snapshotNonGit(baselineCtx, signal, options = {}) {
  const reviewExcerptBytes = options.reviewExcerptBytes ?? baselineCtx.limits.reviewExcerptBytes;
  const currentEntries = await scanNonGitWorkspace(baselineCtx.realRoot, baselineCtx.limits, signal);

  const manifest = [];
  const diffParts = [];
  const digestRows = [];

  const allPaths = new Set([...baselineCtx.baselineEntries.keys(), ...currentEntries.keys()]);
  for (const rel of [...allPaths].sort()) {
    const base = baselineCtx.baselineEntries.get(rel);
    const cur = currentEntries.get(rel);
    if (!base && cur) {
      manifest.push({ path: rel, kind: 'added', status: 'A' });
      diffParts.push(`+++ ${rel} (added, ${cur.bytes} bytes)\n${cur.content.toString('utf8')}`);
      digestRows.push(['A', rel, cur.sha]);
    } else if (base && !cur) {
      manifest.push({ path: rel, kind: 'deleted', status: 'D' });
      diffParts.push(`--- ${rel} (deleted)`);
      digestRows.push(['D', rel, '']);
    } else if (base && cur && base.sha !== cur.sha) {
      manifest.push({ path: rel, kind: 'modified', status: 'M' });
      diffParts.push(`*** ${rel} (modified, ${cur.bytes} bytes)\n${cur.content.toString('utf8')}`);
      digestRows.push(['M', rel, cur.sha]);
    }
  }

  const changed = manifest.length > 0;
  const rawText = diffParts.join('\n\n');
  const { reviewText, truncated } = buildReviewExcerpt(rawText, manifest, reviewExcerptBytes);
  const digest = changed
    ? createHash('sha256').update(JSON.stringify(['NON_GIT', digestRows])).digest('hex')
    : baselineCtx.baselineSnapshot.digest;

  return {
    revision: 'NON_GIT',
    digest,
    dirty: changed,
    changed,
    baselineDirty: false,
    dirtyFiles: [],
    totalBytes: Buffer.byteLength(rawText, 'utf8'),
    truncated,
    fileManifest: manifest,
    reviewText,
    nonGitWorkspace: true,
  };
}

export async function rollbackNonGit(baselineCtx) {
  try {
    const realRoot = await realpath(baselineCtx.realRoot);
    const current = await scanNonGitWorkspace(realRoot, baselineCtx.limits, new AbortController().signal);
    let removedCount = 0;
    let restoredCount = 0;
    for (const rel of current.keys()) {
      if (!baselineCtx.baselineEntries.has(rel)) {
        const { target } = await assertRollbackPathContained(realRoot, rel, { allowUnlinkSymlink: true });
        await rm(target, { force: true });
        await pruneEmptyParents(realRoot, target);
        removedCount++;
      }
    }
    for (const [rel, base] of baselineCtx.baselineEntries.entries()) {
      const cur = current.get(rel);
      const target = await assertRollbackAncestorsContained(realRoot, rel);
      const targetInfo = await lstat(target).catch(() => null);
      if (!cur || cur.sha !== base.sha || targetInfo?.isSymbolicLink()) {
        await mkdir(dirname(target), { recursive: true });
        await writeFileNoFollow(target, base.content);
        restoredCount++;
      }
    }
    return { rolledBack: true, restoredCount, removedCount };
  } catch (error) {
    return { rolledBack: false, rollbackError: error?.message || String(error) };
  }
}

export async function createWorkspaceBaselineContext(root, signal, options = {}) {
  const realGitRoot = await gitRoot(root, signal);
  if (realGitRoot) {
    const baseCtx = await createBaselineContext(realGitRoot, signal, options);
    return { ...baseCtx, workspaceRoot: realGitRoot, isGit: true };
  }
  const realDir = await realpath(root).catch(() => resolve(root));
  const baseCtx = await createNonGitBaselineContext(realDir, signal, options);
  return { ...baseCtx, workspaceRoot: realDir, isGit: false };
}

/* --- Workspace Check Auto-Detection (ported from verified-ralph/workspace.js) --- */

function clampCheckName(label) {
  const clean = String(label).replace(/\s+/g, ' ').trim();
  return clean.length <= 90 ? clean : `${clean.slice(0, 87)}...`;
}

async function detectJsPackageManager(dir, root) {
  const dirs = dir === root ? [root] : [dir, root];
  for (const current of dirs) {
    const [hasPnpm, hasYarn, hasBunLock, hasBunLockb, hasNpm] = await Promise.all([
      exists(join(current, 'pnpm-lock.yaml')),
      exists(join(current, 'yarn.lock')),
      exists(join(current, 'bun.lock')),
      exists(join(current, 'bun.lockb')),
      exists(join(current, 'package-lock.json')),
    ]);
    if (hasPnpm) return 'pnpm';
    if (hasYarn) return 'yarn';
    if (hasBunLock || hasBunLockb) return 'bun';
    if (hasNpm) return 'npm';
  }
  return 'npm';
}

function buildSubdirCommand(relDir, command) {
  if (!relDir || relDir === '.') return command;
  return `(cd ${shellQuote(relDir)} && ${command})`;
}

async function detectChecksInDir(dir, root) {
  const checks = [];
  const relDir = relative(root, dir).replace(/\\/g, '/');
  const suffix = relDir ? ` (${relDir})` : '';
  const wrap = cmd => buildSubdirCommand(relDir, cmd);

  const pkgPath = join(dir, 'package.json');
  if (await isRegularFile(pkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
      const scripts = pkg?.scripts ?? {};
      const pm = await detectJsPackageManager(dir, root);
      const testCmd = pm === 'npm' ? 'npm test' : `${pm} test`;
      const runCmd = script => (pm === 'npm' ? `npm run ${script}` : `${pm} run ${script}`);

      if (typeof scripts.test === 'string' && scripts.test.trim() && !/no test specified/i.test(scripts.test)) {
        checks.push({ name: clampCheckName(`${testCmd}${suffix}`), command: wrap(testCmd), timeoutMs: 180_000 });
      }
      if (typeof scripts.typecheck === 'string' && scripts.typecheck.trim()) {
        checks.push({ name: clampCheckName(`${runCmd('typecheck')}${suffix}`), command: wrap(runCmd('typecheck')), timeoutMs: 120_000 });
      } else if (typeof scripts.check === 'string' && scripts.check.trim()) {
        checks.push({ name: clampCheckName(`${runCmd('check')}${suffix}`), command: wrap(runCmd('check')), timeoutMs: 120_000 });
      }
      if (typeof scripts.lint === 'string' && scripts.lint.trim()) {
        checks.push({ name: clampCheckName(`${runCmd('lint')}${suffix}`), command: wrap(runCmd('lint')), timeoutMs: 120_000 });
      }
    } catch {}
  }
  if (checks.length > 0) return checks;

  const [
    hasPyproject, hasPytestIni, hasSetupCfg, hasToxIni,
    hasCargo, hasGoMod, hasSwiftPkg,
    hasGradlew, hasGradle, hasGradleKts,
    hasMvnw, hasPom,
    hasMakefile, hasGnuMakefile,
  ] = await Promise.all([
    isRegularFile(join(dir, 'pyproject.toml')),
    isRegularFile(join(dir, 'pytest.ini')),
    isRegularFile(join(dir, 'setup.cfg')),
    isRegularFile(join(dir, 'tox.ini')),
    isRegularFile(join(dir, 'Cargo.toml')),
    isRegularFile(join(dir, 'go.mod')),
    isRegularFile(join(dir, 'Package.swift')),
    isExecutable(join(dir, 'gradlew')),
    isRegularFile(join(dir, 'build.gradle')),
    isRegularFile(join(dir, 'build.gradle.kts')),
    isExecutable(join(dir, 'mvnw')),
    isRegularFile(join(dir, 'pom.xml')),
    isRegularFile(join(dir, 'Makefile')),
    isRegularFile(join(dir, 'GNUmakefile')),
  ]);

  if (hasPyproject || hasPytestIni || hasSetupCfg || hasToxIni) {
    const [hasLocalVenv, hasRootVenv, hasUvLock, hasPoetryLock] = await Promise.all([
      isExecutable(join(dir, '.venv', 'bin', 'pytest')),
      dir !== root ? isExecutable(join(root, '.venv', 'bin', 'pytest')) : Promise.resolve(false),
      exists(join(dir, 'uv.lock')).then(ok => ok || (dir !== root ? exists(join(root, 'uv.lock')) : false)),
      exists(join(dir, 'poetry.lock')).then(ok => ok || (dir !== root ? exists(join(root, 'poetry.lock')) : false)),
    ]);
    let cmd = 'pytest';
    let label = 'pytest';
    if (hasLocalVenv) {
      cmd = './.venv/bin/pytest';
      label = '.venv pytest';
    } else if (hasRootVenv) {
      const venvCmd = `${shellQuote(join(root, '.venv', 'bin', 'pytest'))}`;
      checks.push({ name: clampCheckName(`.venv pytest${suffix}`), command: wrap(venvCmd), timeoutMs: 180_000 });
      return checks;
    } else if (hasUvLock) {
      cmd = 'uv run pytest';
      label = 'uv run pytest';
    } else if (hasPoetryLock) {
      cmd = 'poetry run pytest';
      label = 'poetry run pytest';
    }
    checks.push({ name: clampCheckName(`${label}${suffix}`), command: wrap(cmd), timeoutMs: 180_000 });
    return checks;
  }

  if (hasCargo) {
    checks.push({ name: clampCheckName(`cargo test${suffix}`), command: wrap('cargo test'), timeoutMs: 240_000 });
    return checks;
  }
  if (hasGoMod) {
    checks.push({ name: clampCheckName(`go test${suffix}`), command: wrap('go test ./...'), timeoutMs: 180_000 });
    return checks;
  }
  if (hasSwiftPkg) {
    checks.push({ name: clampCheckName(`swift test${suffix}`), command: wrap('swift test'), timeoutMs: 240_000 });
    return checks;
  }
  if (hasGradlew) {
    checks.push({ name: clampCheckName(`./gradlew test${suffix}`), command: wrap('./gradlew test'), timeoutMs: 240_000 });
    return checks;
  }
  if (hasGradle || hasGradleKts) {
    checks.push({ name: clampCheckName(`gradle test${suffix}`), command: wrap('gradle test'), timeoutMs: 240_000 });
    return checks;
  }
  if (hasMvnw) {
    checks.push({ name: clampCheckName(`./mvnw test${suffix}`), command: wrap('./mvnw test'), timeoutMs: 240_000 });
    return checks;
  }
  if (hasPom) {
    checks.push({ name: clampCheckName(`mvn test${suffix}`), command: wrap('mvn test'), timeoutMs: 240_000 });
    return checks;
  }

  const makefilePath = hasMakefile ? join(dir, 'Makefile') : hasGnuMakefile ? join(dir, 'GNUmakefile') : null;
  if (makefilePath && await isRegularFile(makefilePath)) {
    try {
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
      const handle = await open(makefilePath, flags);
      try {
        const info = await handle.stat();
        if (info.isFile()) {
          const buf = Buffer.alloc(MAKEFILE_MAX_READ_BYTES);
          const { bytesRead } = await handle.read(buf, 0, MAKEFILE_MAX_READ_BYTES, 0);
          const content = buf.subarray(0, bytesRead).toString('utf8');
          if (/^test\s*:/m.test(content)) {
            checks.push({ name: clampCheckName(`make test${suffix}`), command: wrap('make test'), timeoutMs: 180_000 });
          } else if (/^check\s*:/m.test(content)) {
            checks.push({ name: clampCheckName(`make check${suffix}`), command: wrap('make check'), timeoutMs: 180_000 });
          }
        }
      } finally {
        await handle.close();
      }
    } catch {}
  }

  return checks;
}

export async function detectWorkspaceChecks(root, options = {}) {
  const realRoot = await realpath(root).catch(() => resolve(root));
  const searchDirs = [];

  if (typeof options.startDir === 'string' && options.startDir.trim()) {
    const startReal = await realpath(options.startDir).catch(() => resolve(options.startDir));
    if (containsPath(realRoot, startReal)) {
      let cur = startReal;
      for (let depth = 0; depth < 16; depth++) {
        searchDirs.push(cur);
        if (cur === realRoot) break;
        const parent = dirname(cur);
        if (parent === cur || !containsPath(realRoot, parent)) break;
        cur = parent;
      }
    }
  }
  if (searchDirs.length === 0) searchDirs.push(realRoot);

  for (const dir of searchDirs) {
    const found = await detectChecksInDir(dir, realRoot);
    if (found.length > 0) return found;
  }

  const hasWorkspaceManifest = await isRegularFile(join(realRoot, 'pnpm-workspace.yaml'));
  let workspaceRoots = [];
  if (hasWorkspaceManifest) {
    workspaceRoots = ['packages', 'apps'];
  } else if (await isRegularFile(join(realRoot, 'package.json'))) {
    try {
      const pkg = JSON.parse(await readFile(join(realRoot, 'package.json'), 'utf8'));
      const rawWs = Array.isArray(pkg?.workspaces)
        ? pkg.workspaces
        : Array.isArray(pkg?.workspaces?.packages)
          ? pkg.workspaces.packages
          : [];
      for (const pattern of rawWs) {
        if (typeof pattern !== 'string') continue;
        const cleaned = pattern.replace(/\/?\*+$/, '').replace(/^\.\//, '');
        if (cleaned && !cleaned.includes('*') && !cleaned.includes('..') && !isAbsolute(cleaned)) {
          workspaceRoots.push(cleaned);
        }
      }
    } catch {}
  }

  if (workspaceRoots.length > 0) {
    const collected = [];
    const seen = new Set();
    for (const parentRel of [...new Set(workspaceRoots)].slice(0, 4)) {
      const parentAbs = resolve(realRoot, parentRel);
      if (!containsPath(realRoot, parentAbs)) continue;
      const entries = await readdir(parentAbs, { withFileTypes: true }).catch(() => []);
      const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort().slice(0, 4);
      for (const name of dirs) {
        const subDir = join(parentAbs, name);
        const subChecks = await detectChecksInDir(subDir, realRoot);
        for (const chk of subChecks) {
          if (seen.has(chk.name) || collected.length >= 4) continue;
          seen.add(chk.name);
          collected.push(chk);
        }
      }
      if (collected.length >= 4) break;
    }
    if (collected.length > 0) return collected;
  }

  return [];
}
