import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, open, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { ensureSafeDirectoryChain } from './safe-paths.js';

const execute = promisify(execFile);
const DEV_NULL = process.platform === 'win32' ? 'NUL' : '/dev/null';
const SAFE_DRIVER_NAME_RE = /^[A-Za-z0-9._-]{1,80}$/;

export const SNAPSHOT_DEFAULTS = Object.freeze({
  maxTotalBytes: 48 * 1024 * 1024,
  maxFiles: 8000,
  reviewExcerptBytes: 131_072,
  gitMaxBuffer: 48 * 1024 * 1024,
});

const IGNORED_ARTIFACT_DIRS = new Set([
  '.git',
  'node_modules',
  '.dsh-factory',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  '.next',
  '.cache',
  'coverage',
  '.turbo',
]);

const IGNORED_FILE_SUFFIXES = ['.pyc', '.pyo', '.tsbuildinfo'];
const IGNORED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

function isIgnoredArtifactPath(relPath) {
  const parts = String(relPath ?? '').split(/[\\/]+/);
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) continue;
    if (i < parts.length - 1 && IGNORED_ARTIFACT_DIRS.has(seg)) return true;
    if (i === parts.length - 1) {
      if (IGNORED_ARTIFACT_DIRS.has(seg) || IGNORED_FILE_NAMES.has(seg)) return true;
      for (const sfx of IGNORED_FILE_SUFFIXES) {
        if (seg.endsWith(sfx)) return true;
      }
    }
  }
  return false;
}

async function hasGitMetadata(cwd) {
  const dotGit = join(cwd, '.git');
  try {
    const st = await stat(dotGit);
    if (st.isDirectory()) return true;
    if (st.isFile()) {
      const content = (await readFile(dotGit, 'utf8')).slice(0, 4096);
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (!match) return false;
      await access(resolve(cwd, match[1].trim()));
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Enumerate effective local + worktree config keys using Git's own parser (supports
 * dotted/legacy section headers, comments, quoted subsections, include/includeIf files,
 * and extensions.worktreeConfig/config.worktree). Global/system config is disabled in env,
 * `git config` only reads files and never executes hooks/drivers; malformed config fails closed.
 */
async function listLocalConfigKeys(cwd, signal) {
  if (!(await hasGitMetadata(cwd))) return [];
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    GIT_CONFIG_GLOBAL: DEV_NULL,
    GIT_CONFIG_SYSTEM: DEV_NULL,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
  try {
    const { stdout } = await execute('git', ['config', '--list', '--name-only', '--null', '--includes'], {
      cwd,
      env,
      signal,
      encoding: 'utf8',
      timeout: 4000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return stdout.split('\0').filter(Boolean);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error?.code === 1 || error?.status === 1) return [];
    const detail = String(error?.stderr ?? error?.message ?? error).trim().slice(0, 200);
    throw new Error(`Refusing Git operation: unable to inspect local Git config (${detail})`);
  }
}

function parseDriverKey(name, section, allowedKeys) {
  const prefix = `${section}.`;
  if (!name.toLowerCase().startsWith(prefix)) return null;
  const lastDot = name.lastIndexOf('.');
  if (lastDot <= prefix.length - 1) return null;
  const key = name.slice(lastDot + 1).toLowerCase();
  if (!allowedKeys.includes(key)) return null;
  const subsection = name.slice(prefix.length, lastDot);
  if (!subsection) return null;
  return { subsection, key };
}

async function gitSafetyConfig(cwd, signal) {
  const configs = [
    ['core.hooksPath', DEV_NULL],
    ['core.bare', 'false'],
    ['core.fsmonitor', 'false'],
    ['core.pager', 'cat'],
    ['core.editor', 'true'],
    ['sequence.editor', 'true'],
    ['core.sshCommand', 'false'],
    ['core.askPass', ''],
    ['credential.helper', ''],
    ['commit.gpgsign', 'false'],
    ['tag.gpgsign', 'false'],
    ['merge.gpgSign', 'false'],
    ['gc.auto', '0'],
    ['maintenance.auto', 'false'],
    ['submodule.recurse', 'false'],
    ['protocol.ext.allow', 'never'],
    ['protocol.file.allow', 'never'],
    ['core.attributesFile', DEV_NULL],
  ];
  const effectiveKeys = await listLocalConfigKeys(cwd, signal);
  if (effectiveKeys.some(keyName => keyName.toLowerCase() === 'core.worktree')) {
    throw new Error('Refusing Git operation: repository or worktree config sets core.worktree (worktree redirection is not allowed)');
  }
  const filters = new Set();
  const mergeDrivers = new Set();
  const diffDrivers = new Set();
  for (const keyName of effectiveKeys) {
    const filter = parseDriverKey(keyName, 'filter', ['clean', 'smudge', 'process', 'required']);
    if (filter) { filters.add(filter.subsection); continue; }
    const merge = parseDriverKey(keyName, 'merge', ['driver']);
    if (merge) { mergeDrivers.add(merge.subsection); continue; }
    const diff = parseDriverKey(keyName, 'diff', ['command', 'textconv']);
    if (diff) diffDrivers.add(diff.subsection);
  }
  for (const name of filters) {
    if (!SAFE_DRIVER_NAME_RE.test(name)) {
      throw new Error('Refusing Git operation: unsupported filter driver name in local config');
    }
    configs.push([`filter.${name}.clean`, 'cat']);
    configs.push([`filter.${name}.smudge`, 'cat']);
    configs.push([`filter.${name}.process`, '']);
    configs.push([`filter.${name}.required`, 'false']);
  }
  for (const name of mergeDrivers) {
    if (!SAFE_DRIVER_NAME_RE.test(name)) {
      throw new Error('Refusing Git operation: unsupported merge driver name in local config');
    }
    configs.push([`merge.${name}.driver`, 'git merge-file %A %O %B']);
  }
  for (const name of diffDrivers) {
    if (!SAFE_DRIVER_NAME_RE.test(name)) {
      throw new Error('Refusing Git operation: unsupported diff driver name in local config');
    }
    configs.push([`diff.${name}.textconv`, '']);
    configs.push([`diff.${name}.command`, '']);
  }
  const args = [];
  for (const [key, value] of configs) {
    args.push('-c', `${key}=${value}`);
  }
  return args;
}

export async function runGit(cwd, args, { signal, maxBuffer = SNAPSHOT_DEFAULTS.gitMaxBuffer, timeout = 30_000 } = {}) {
  const safetyArgs = await gitSafetyConfig(cwd, signal);
  const { stdout } = await execute('git', [...safetyArgs, ...args], {
    cwd,
    signal,
    encoding: 'buffer',
    maxBuffer,
    timeout,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_CONFIG_GLOBAL: DEV_NULL,
      GIT_CONFIG_SYSTEM: DEV_NULL,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
      GIT_EDITOR: 'true',
    },
  });
  return stdout;
}

export async function detectGitRoot(cwd, signal) {
  if (!cwd) return null;
  try {
    const out = await runGit(cwd, ['rev-parse', '--show-toplevel'], { signal, maxBuffer: 1024 * 1024, timeout: 10_000 });
    const root = out.toString('utf8').trimEnd();
    return root ? await realpath(root) : null;
  } catch {
    return null;
  }
}

export async function hasGitCommits(cwd, signal) {
  if (!cwd) return false;
  try {
    const out = await runGit(cwd, ['rev-parse', '--verify', 'HEAD'], { signal, maxBuffer: 65_536, timeout: 10_000 });
    return Boolean(out.toString('utf8').trim());
  } catch {
    return false;
  }
}

function sliceUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

function parseNameStatus(buffer) {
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

function isContainedPath(realRoot, realTarget) {
  if (realTarget === realRoot) return true;
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const lr = realRoot.toLowerCase();
    const lt = realTarget.toLowerCase();
    return lt === lr || lt.startsWith(lr + sep);
  }
  return realTarget.startsWith(realRoot + sep);
}

async function readSafeFile(realRoot, relPath, limit, signal) {
  const target = resolve(realRoot, relPath);
  const pos = relative(realRoot, target);
  if (!pos || pos === '..' || pos.startsWith('..' + sep) || isAbsolute(pos)) {
    throw new Error(`Snapshot path escapes root: ${relPath}`);
  }
  const info = await lstat(target);
  if (info.isSymbolicLink()) {
    return { path: relPath, mode: 'link', bytes: info.size, data: await readlink(target, { encoding: 'buffer' }) };
  }
  if (!info.isFile()) return null;
  const realTarget = await realpath(target);
  if (!isContainedPath(realRoot, realTarget)) {
    throw new Error(`Path "${relPath}" traverses a symlink outside root`);
  }
  if (info.size > limit) {
    return {
      path: relPath,
      mode: info.mode & 0o111 ? 'executable' : 'file',
      bytes: info.size,
      mtimeMs: Math.round(info.mtimeMs),
      skipped: 'budget',
      data: null,
    };
  }
  signal?.throwIfAborted?.();
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) return null;
    const toRead = Math.min(info.size + 1, limit + 1);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset > limit) {
      return {
        path: relPath,
        mode: info.mode & 0o111 ? 'executable' : 'file',
        bytes: offset,
        mtimeMs: Math.round(info.mtimeMs),
        skipped: 'budget',
        data: null,
      };
    }
    return {
      path: relPath,
      mode: info.mode & 0o111 ? 'executable' : 'file',
      bytes: offset,
      data: buf.subarray(0, offset),
    };
  } finally {
    await handle.close();
  }
}

/**
 * Full-fidelity Git workspace snapshot with unlimited streaming SHA-256 across tracked,
 * staged, and untracked files, plus structured fileManifest and bounded inline review excerpt.
 */
async function assertNoFactorySymlinkAncestors(root) {
  const parts = resolve(root).split(sep).filter(Boolean);
  let markerIndex = -1;
  for (let i = 0; i < parts.length - 1; i++) {
    if ((parts[i] === '.dsh-factory' || parts[i] === 'dsh-factory') && (parts[i + 1] === 'runs' || parts[i + 1] === 'worktrees')) {
      markerIndex = i;
      break;
    }
  }
  if (markerIndex < 0) return;
  const segments = parts.slice(markerIndex);
  const base = resolve(sep, ...parts.slice(0, markerIndex));
  await ensureSafeDirectoryChain(base, segments, { create: false });
}

async function assertRegularDirectoryRoot(root, label = 'snapshot root') {
  let info;
  try {
    info = await lstat(root);
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Refusing ${label}: root must be a regular directory, not a symlink or file`);
  }
  return true;
}

export async function snapshotGitWorkspace(root, signal, options = {}) {
  if (!(await assertRegularDirectoryRoot(root, 'Git snapshot'))) {
    throw new Error(`Git snapshot root does not exist: ${root}`);
  }
  await assertNoFactorySymlinkAncestors(root);
  const realRoot = await realpath(root).catch(() => root);
  const maxTotalBytes = options.maxTotalBytes ?? SNAPSHOT_DEFAULTS.maxTotalBytes;
  const maxFiles = options.maxFiles ?? SNAPSHOT_DEFAULTS.maxFiles;
  const reviewExcerptBytes = options.reviewExcerptBytes ?? SNAPSHOT_DEFAULTS.reviewExcerptBytes;
  const gitMaxBuffer = options.gitMaxBuffer ?? SNAPSHOT_DEFAULTS.gitMaxBuffer;

  let revision = null;
  try {
    revision = (await runGit(realRoot, ['rev-parse', '--verify', 'HEAD'], { signal, maxBuffer: 1024 * 1024 })).toString('utf8').trim();
  } catch (error) {
    if (/^Refusing Git operation:/.test(error?.message ?? '')) throw error;
    // Unborn Git repository (0 commits): fall back gracefully to artifact workspace snapshot
    const artSnap = await snapshotArtifactWorkspace(realRoot, signal, options);
    return {
      ...artSnap,
      kind: 'git',
      revision: 'unborn',
      dirty: artSnap.changed,
    };
  }

  const diffBase = typeof options.diffBaseRevision === 'string' && options.diffBaseRevision.trim()
    ? options.diffBaseRevision.trim()
    : 'HEAD';

  const staged = await runGit(realRoot, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--binary', diffBase, '--'], { signal, maxBuffer: gitMaxBuffer });
  const patch = await runGit(realRoot, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--submodule=short', '--binary', diffBase, '--'], { signal, maxBuffer: gitMaxBuffer });
  const nameStatusRaw = await runGit(realRoot, ['diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', diffBase, '--'], { signal, maxBuffer: gitMaxBuffer });
  const untrackedAll = (await runGit(realRoot, ['ls-files', '--others', '--exclude-standard', '-z'], { signal, maxBuffer: gitMaxBuffer }))
    .toString('utf8').split('\0').filter(Boolean)
    .filter(p => !isIgnoredArtifactPath(p))
    .sort();

  const untrackedTruncated = untrackedAll.length > maxFiles;
  const untrackedList = untrackedTruncated ? untrackedAll.slice(0, maxFiles) : untrackedAll;

  const hash = createHash('sha256');
  hash.update(JSON.stringify(['git', revision, diffBase, patch.length, staged.length, untrackedAll.length])).update(patch).update(staged);

  const fileManifest = parseNameStatus(nameStatusRaw)
    .filter(item => !isIgnoredArtifactPath(item.path))
    .map(item => ({
      path: item.path,
      kind: 'tracked',
      status: item.status,
      ...(item.from ? { from: item.from } : {}),
    }));

  // `patch` (`git diff <base>`) already includes staged changes against <base>; do not double-count `staged.length`.
  let totalBytes = Math.max(patch.length, staged.length);
  let excerptRemaining = reviewExcerptBytes;
  let truncated = untrackedTruncated;
  let omittedFiles = untrackedTruncated ? (untrackedAll.length - untrackedList.length) : 0;

  const patchStr = patch.toString('utf8');
  let patchExcerpt = patchStr;
  if (Buffer.byteLength(patchStr, 'utf8') > excerptRemaining) {
    patchExcerpt = sliceUtf8Bytes(patchStr, excerptRemaining);
    excerptRemaining = 0;
    truncated = true;
  } else {
    excerptRemaining -= Buffer.byteLength(patchStr, 'utf8');
  }

  const additions = [];
  for (const relPath of untrackedList) {
    const file = await readSafeFile(realRoot, relPath, Math.max(0, maxTotalBytes - totalBytes), signal);
    if (!file) continue;
    if (file.skipped === 'budget') {
      hash.update(JSON.stringify([file.path, file.mode, file.bytes, file.mtimeMs, 'budget']));
      fileManifest.push({
        path: file.path,
        kind: 'untracked',
        mode: file.mode,
        bytes: file.bytes,
        mtimeMs: file.mtimeMs,
        skipped: 'budget',
      });
      truncated = true;
      omittedFiles++;
      continue;
    }
    const isBinary = file.data.includes(0);
    const textContent = isBinary ? '' : file.data.toString('utf8');
    hash.update(JSON.stringify([file.path, file.mode, file.data.length])).update(file.data);
    totalBytes += file.data.length;
    fileManifest.push({
      path: file.path,
      kind: 'untracked',
      mode: file.mode,
      bytes: file.bytes,
      ...(isBinary ? { binary: true } : {}),
    });

    const entryText = isBinary
      ? `\nNew binary ${file.mode} ${JSON.stringify(relPath)} (${file.bytes} bytes)`
      : `\nNew ${file.mode} ${JSON.stringify(relPath)}\n${textContent}`;
    const entryBytes = Buffer.byteLength(entryText, 'utf8');
    if (entryBytes <= excerptRemaining) {
      additions.push(entryText);
      excerptRemaining -= entryBytes;
    } else if (!isBinary && excerptRemaining > 256) {
      additions.push(sliceUtf8Bytes(entryText, excerptRemaining) + `\n... [truncated ${JSON.stringify(relPath)}; inspect via read/grep]`);
      excerptRemaining = 0;
      truncated = true;
    } else {
      truncated = true;
      omittedFiles++;
    }
  }

  let reviewText = patchExcerpt + additions.join('');
  if (truncated) {
    reviewText += `\n\n[Inline diff excerpt truncated at ~${reviewExcerptBytes} bytes (${fileManifest.length} changed/new files${omittedFiles ? `, ${omittedFiles} omitted from inline excerpt` : ''}). Full SHA-256 digest covers ALL files.]`;
  }

  const changed = patch.length > 0 || staged.length > 0 || untrackedAll.length > 0;
  return {
    kind: 'git',
    revision,
    diffBaseRevision: diffBase,
    digest: hash.digest('hex'),
    dirty: changed,
    changed,
    totalBytes,
    truncated,
    fileManifest,
    reviewText,
  };
}

async function walkFiles(dir, baseDir, out, maxFiles, signal, depth = 0, maxDepth = 16, state = null) {
  signal?.throwIfAborted?.();
  if (depth > maxDepth) {
    if (state) state.truncated = true;
    return;
  }
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_ARTIFACT_DIRS.has(entry.name) || IGNORED_FILE_NAMES.has(entry.name)) continue;
    if (IGNORED_FILE_SUFFIXES.some(sfx => entry.name.endsWith(sfx))) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, baseDir, out, maxFiles, signal, depth + 1, maxDepth, state);
      if (out.length >= maxFiles) return;
    } else if (entry.isFile()) {
      if (out.length >= maxFiles) {
        if (state) state.truncated = true;
        return;
      }
      out.push(relative(baseDir, full));
    }
  }
}

/**
 * Domain-agnostic Artifact Workspace snapshot for non-code workflows (research, data, reports, JSON).
 * Computes deterministic SHA-256 over all files inside the artifact directory + full manifest & excerpt.
 */
export async function snapshotArtifactWorkspace(artifactRoot, signal, options = {}) {
  // Missing artifact roots snapshot as an empty tree (callers may snapshot before first write);
  // a symlink root is never followed because that could ingest files outside the workspace.
  const rootExists = await assertRegularDirectoryRoot(artifactRoot, 'artifact snapshot');
  if (rootExists) await assertNoFactorySymlinkAncestors(artifactRoot);
  const maxTotalBytes = options.maxTotalBytes ?? SNAPSHOT_DEFAULTS.maxTotalBytes;
  const maxFiles = options.maxFiles ?? SNAPSHOT_DEFAULTS.maxFiles;
  const maxDepth = options.maxDepth ?? 16;
  const reviewExcerptBytes = options.reviewExcerptBytes ?? SNAPSHOT_DEFAULTS.reviewExcerptBytes;

  if (!rootExists) {
    const emptyHash = createHash('sha256');
    emptyHash.update(JSON.stringify(['artifact', 0, false]));
    return {
      kind: 'artifact',
      revision: 'artifact-tree',
      digest: emptyHash.digest('hex'),
      dirty: false,
      changed: false,
      totalBytes: 0,
      truncated: false,
      fileManifest: [],
      reviewText: '',
    };
  }
  const realRoot = await realpath(artifactRoot).catch(() => artifactRoot);
  const relPaths = [];
  const walkState = { truncated: false };
  await walkFiles(realRoot, realRoot, relPaths, maxFiles, signal, 0, maxDepth, walkState);
  relPaths.sort();

  const hash = createHash('sha256');
  hash.update(JSON.stringify(['artifact', relPaths.length, walkState.truncated]));

  const fileManifest = [];
  const excerpts = [];
  let totalBytes = 0;
  let excerptRemaining = reviewExcerptBytes;
  let truncated = walkState.truncated;
  let omittedFiles = 0;

  for (const relPath of relPaths) {
    const file = await readSafeFile(realRoot, relPath, Math.max(0, maxTotalBytes - totalBytes), signal);
    if (!file) continue;
    if (file.skipped === 'budget') {
      hash.update(JSON.stringify([file.path, file.bytes, file.mtimeMs, 'budget']));
      fileManifest.push({
        path: file.path,
        kind: 'artifact',
        bytes: file.bytes,
        mtimeMs: file.mtimeMs,
        skipped: 'budget',
      });
      truncated = true;
      omittedFiles++;
      continue;
    }
    const isBinary = file.data.includes(0);
    const textContent = isBinary ? '' : file.data.toString('utf8');
    hash.update(JSON.stringify([file.path, file.data.length])).update(file.data);
    totalBytes += file.data.length;
    fileManifest.push({
      path: file.path,
      kind: 'artifact',
      bytes: file.bytes,
      ...(isBinary ? { binary: true } : {}),
    });

    const entryText = isBinary
      ? `\nArtifact binary ${JSON.stringify(relPath)} (${file.bytes} bytes)`
      : `\n--- Artifact: ${relPath} (${file.bytes} bytes) ---\n${textContent}`;
    const entryBytes = Buffer.byteLength(entryText, 'utf8');
    if (entryBytes <= excerptRemaining) {
      excerpts.push(entryText);
      excerptRemaining -= entryBytes;
    } else if (!isBinary && excerptRemaining > 256) {
      excerpts.push(sliceUtf8Bytes(entryText, excerptRemaining) + `\n... [truncated ${JSON.stringify(relPath)}; inspect via read]`);
      excerptRemaining = 0;
      truncated = true;
    } else {
      truncated = true;
      omittedFiles++;
    }
  }

  let reviewText = excerpts.join('\n');
  if (truncated) {
    reviewText += `\n\n[Artifact preview truncated at ~${reviewExcerptBytes} bytes (${fileManifest.length} total files${omittedFiles ? `, ${omittedFiles} omitted` : ''}). Full SHA-256 covers ALL artifacts.]`;
  }

  return {
    kind: 'artifact',
    revision: 'artifact-tree',
    digest: hash.digest('hex'),
    dirty: false,
    changed: fileManifest.length > 0,
    totalBytes,
    truncated,
    fileManifest,
    reviewText,
  };
}

async function fileExists(p) {
  try {
    const info = await lstat(p);
    return info.isFile() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

async function readRegularUtf8File(filePath, maxBytes) {
  let info;
  try {
    info = await lstat(filePath);
  } catch {
    return null;
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) return null;
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  } catch {
    return null;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) return null;
    const toRead = Math.min(st.size + 1, maxBytes + 1);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) return null;
    return buf.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Auto-detect repository acceptance checks (test, typecheck, lint) without requiring manual YAML config. */
export async function detectRepoChecks(root) {
  const checks = [];
  const pkgPath = join(root, 'package.json');
  const pkgRaw = await readRegularUtf8File(pkgPath, MAX_PACKAGE_JSON_BYTES);
  if (pkgRaw !== null) {
    try {
      const pkg = JSON.parse(pkgRaw);
      const scripts = pkg?.scripts ?? {};
      if (typeof scripts.test === 'string' && scripts.test.trim() && !/no test specified/i.test(scripts.test)) {
        checks.push({ kind: 'shell', name: 'npm test', command: 'npm test', timeoutMs: 180_000 });
      }
      if (typeof scripts.typecheck === 'string' && scripts.typecheck.trim()) {
        checks.push({ kind: 'shell', name: 'npm run typecheck', command: 'npm run typecheck', timeoutMs: 120_000 });
      }
      if (typeof scripts.lint === 'string' && scripts.lint.trim()) {
        checks.push({ kind: 'shell', name: 'npm run lint', command: 'npm run lint', timeoutMs: 120_000 });
      }
    } catch {
      // ignore invalid package.json
    }
  }
  if (checks.length === 0 && (await fileExists(join(root, 'pyproject.toml')) || await fileExists(join(root, 'pytest.ini')))) {
    checks.push({ kind: 'shell', name: 'pytest', command: 'pytest', timeoutMs: 180_000 });
  }
  if (checks.length === 0 && await fileExists(join(root, 'Cargo.toml'))) {
    checks.push({ kind: 'shell', name: 'cargo test', command: 'cargo test', timeoutMs: 240_000 });
  }
  if (checks.length === 0 && await fileExists(join(root, 'go.mod'))) {
    checks.push({ kind: 'shell', name: 'go test', command: 'go test ./...', timeoutMs: 180_000 });
  }
  return checks;
}
