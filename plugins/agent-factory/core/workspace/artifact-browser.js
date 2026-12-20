/**
 * Secure, bounded artifact indexing & file preview for Agent Factory runs.
 * Enforces strict run-directory containment, symlink-escape rejection,
 * bounded file-descriptor reads, binary detection, and semantic categorization.
 */

import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { NotFoundError, ValidationError } from '../domain/errors.js';
import { ensureSafeDirectoryChain, ensureSafeDirectoryChainSync } from './safe-paths.js';

const SKIPPED_NAMES = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.venv', 'venv', '.DS_Store', '.dsh-factory']);

const SENSITIVE_RE = /(?:^|\/)\.env(?:\.|$)|\.(?:pem|key)$|secret|token|credential|cookie|raw_dump|(?:^|[/_.-])pii(?:$|[/_.-])/i;
const BENCHMARK_RE = /(?:^|[/_.-])(?:bench\w*|eval\w*|judge\w*|tests?|holdout\w*|verif\w*|lint\w*)(?:$|[/_.-])/i;
const REUSABLE_TOOL_PATH_RE = /(?:^|\/)(?:skills?|scripts?)\//i;
const REUSABLE_TOOL_EXT_RE = /\.(?:py|js|mjs|cjs|ts|tsx|jsx|sh|bash|zsh)$/i;
const SYNTH_OR_INTEGRATOR_RE = /(?:^|\/)(?:synthesizer|integrator)\//i;
const SYNTH_FINAL_RE = /(?:^|\/)(?:synthesizer|integrator)\/final[^/]*$/i;

const LANGUAGE_BY_EXT = Object.freeze({
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.json': 'json',
  '.jsonl': 'jsonl',
  '.ndjson': 'jsonl',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.py': 'python',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.sql': 'sql',
  '.xml': 'xml',
  '.svg': 'xml',
  '.toml': 'toml',
  '.txt': 'text',
  '.log': 'text',
});

function detectLanguage(name) {
  const ext = extname(String(name ?? '')).toLowerCase();
  return LANGUAGE_BY_EXT[ext] ?? 'text';
}

function emptyCategories() {
  return {
    primary: [],
    reusable_tools: [],
    benchmarks: [],
    data_evidence: [],
    meta: [],
  };
}

/**
 * Derive the expected lexical run root plus the owning base directory and the exact
 * directory chain that must contain only real directories (no symlinks below base).
 */
export function planRunRootDir(run) {
  if (!run || typeof run !== 'object') {
    throw new ValidationError('Run object is required to resolve artifact directory');
  }
  const runId = typeof run.id === 'string' ? run.id.trim() : '';
  if (!runId || runId.includes('\0') || runId.includes('/') || runId.includes('\\') || runId === '.' || runId === '..') {
    throw new ValidationError('Run has an invalid or unsafe id');
  }

  let candidate = '';
  if (typeof run.artifactsDir === 'string' && run.artifactsDir.trim()) {
    const normalizedArtifacts = resolve(run.artifactsDir.trim());
    candidate = basename(normalizedArtifacts) === 'artifacts'
      ? dirname(normalizedArtifacts)
      : normalizedArtifacts;
  } else if (typeof run.workspaceRoot === 'string' && run.workspaceRoot.trim()) {
    candidate = resolve(join(run.workspaceRoot.trim(), '.dsh-factory', 'runs', runId));
  } else {
    candidate = resolve(join(tmpdir(), 'dsh-factory', 'runs', runId));
  }
  const normalized = resolve(candidate);

  let base = null;
  let segments = null;
  const workspaceRoot = typeof run.workspaceRoot === 'string' && run.workspaceRoot.trim()
    ? resolve(run.workspaceRoot.trim())
    : null;
  if (workspaceRoot) {
    const rel = relative(workspaceRoot, normalized);
    if (rel === `.dsh-factory${sep}runs${sep}${runId}`) {
      base = workspaceRoot;
      segments = ['.dsh-factory', 'runs', runId];
    }
  }
  if (!base) {
    const tempBase = resolve(tmpdir());
    const rel = relative(tempBase, normalized);
    if (rel === `.dsh-factory${sep}runs${sep}${runId}`) {
      base = tempBase;
      segments = ['.dsh-factory', 'runs', runId];
    } else if (rel === `dsh-factory${sep}runs${sep}${runId}`) {
      base = tempBase;
      segments = ['dsh-factory', 'runs', runId];
    }
  }
  if (!base || !segments) {
    throw new ValidationError(`Refusing unsafe run artifact root directory for "${runId}"`);
  }
  return { rootDir: normalized, base, segments };
}

/**
 * Derive and safety-validate the root directory for a Factory run's persisted artifacts.
 * Rejects symlinked `.dsh-factory`/`runs`/run-id path components below the workspace/temp base.
 */
export function resolveRunRootDir(run) {
  const plan = planRunRootDir(run);
  ensureSafeDirectoryChainSync(plan.base, plan.segments, { create: false });
  return plan.rootDir;
}

/** Create and validate the safe run root directory chain (and optional subdirectories). */
export async function ensureSafeRunSubdir(run, extraSegments = []) {
  const plan = planRunRootDir(run);
  const segments = [...plan.segments, ...extraSegments];
  await ensureSafeDirectoryChain(plan.base, segments, { create: true });
  return { rootDir: plan.rootDir, path: join(plan.rootDir, ...extraSegments), segments, base: plan.base };
}

/**
 * Classify a run artifact into semantic browsing buckets and flag primary/sensitive files.
 */
export function classifyArtifactFile(relPath, name) {
  const rel = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  const fileName = String(name || basename(rel));
  const relLower = rel.toLowerCase();
  const nameLower = fileName.toLowerCase();

  const sensitive = SENSITIVE_RE.test(relLower) || SENSITIVE_RE.test(nameLower);

  // 1. Meta logs & memory files
  if (nameLower === 'learnings.md' || nameLower === 'memory.md' || nameLower.endsWith('.log')) {
    return { category: 'meta', isPrimaryCandidate: false, sensitive };
  }

  // 2. Primary deliverables (final reports, deliverables, synthesizer/integrator README, SKILL.md)
  const isPrimary =
    nameLower === 'final-report.md'
    || nameLower === 'report.md'
    || nameLower === 'summary.md'
    || /^deliverable/i.test(fileName)
    || SYNTH_FINAL_RE.test(relLower)
    || (nameLower === 'readme.md' && SYNTH_OR_INTEGRATOR_RE.test(relLower))
    || nameLower === 'skill.md';

  if (isPrimary) {
    return { category: 'primary', isPrimaryCandidate: true, sensitive };
  }

  // 3. Empirical benchmarks, evaluations, linters, verifiers, tests
  if (BENCHMARK_RE.test(relLower)) {
    return { category: 'benchmarks', isPrimaryCandidate: false, sensitive };
  }

  // 4. Reusable tools, skill companions, helper scripts
  if (REUSABLE_TOOL_PATH_RE.test(relLower) || REUSABLE_TOOL_EXT_RE.test(nameLower)) {
    return { category: 'reusable_tools', isPrimaryCandidate: false, sensitive };
  }

  // 5. Data & evidence artifacts (.json, .csv, .tsv, .jsonl, .yaml, .yml, .md evidence reports, etc.)
  return { category: 'data_evidence', isPrimaryCandidate: false, sensitive };
}

function selectPrimaryEntryPath(files, categories) {
  if (!Array.isArray(files) || files.length === 0) return null;

  // 1. Exact `artifacts/synthesizer/final-report.md`
  const exactSynthFinal = files.find(f => f.relPath.toLowerCase() === 'artifacts/synthesizer/final-report.md');
  if (exactSynthFinal) return exactSynthFinal.relPath;

  // 2. Any `final-report.md` (prefer inside synthesizer/integrator, then shortest path)
  const anyFinalReports = files
    .filter(f => f.name.toLowerCase() === 'final-report.md')
    .sort((a, b) => {
      const aSynth = SYNTH_OR_INTEGRATOR_RE.test(a.relPath) ? 0 : 1;
      const bSynth = SYNTH_OR_INTEGRATOR_RE.test(b.relPath) ? 0 : 1;
      if (aSynth !== bSynth) return aSynth - bSynth;
      return a.relPath.length - b.relPath.length || a.relPath.localeCompare(b.relPath);
    });
  if (anyFinalReports.length > 0) return anyFinalReports[0].relPath;

  // 3. `SKILL.md` (prefer inside synthesizer/integrator, then shortest path)
  const skills = files
    .filter(f => f.name.toLowerCase() === 'skill.md')
    .sort((a, b) => {
      const aSynth = SYNTH_OR_INTEGRATOR_RE.test(a.relPath) ? 0 : 1;
      const bSynth = SYNTH_OR_INTEGRATOR_RE.test(b.relPath) ? 0 : 1;
      if (aSynth !== bSynth) return aSynth - bSynth;
      return a.relPath.length - b.relPath.length || a.relPath.localeCompare(b.relPath);
    });
  if (skills.length > 0) return skills[0].relPath;

  // 4. Largest `.md` inside `synthesizer/` or `integrator/`
  const synthMarkdown = files
    .filter(f => f.ext === '.md' && SYNTH_OR_INTEGRATOR_RE.test(f.relPath))
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.relPath.localeCompare(b.relPath));
  if (synthMarkdown.length > 0) return synthMarkdown[0].relPath;

  // 5. First file in `primary` category
  if (Array.isArray(categories?.primary) && categories.primary.length > 0) {
    return categories.primary[0].relPath;
  }

  // 6. `MEMORY.md`
  const memoryMd = files.find(f => f.name.toLowerCase() === 'memory.md');
  if (memoryMd) return memoryMd.relPath;

  return null;
}

export function resolveBrowseRootDir(run, scope = 'run') {
  if (scope === 'workspace') {
    const ws = typeof run?.targetWorkspaceRoot === 'string' && run.targetWorkspaceRoot.trim()
      ? run.targetWorkspaceRoot.trim()
      : (typeof run?.workspaceRoot === 'string' && run.workspaceRoot.trim() ? run.workspaceRoot.trim() : '');
    if (!ws) {
      throw new ValidationError(`Run "${run?.id ?? ''}" has no resolvable target workspace root`);
    }
    return resolve(ws);
  }
  return resolveRunRootDir(run);
}

/**
 * Safely walk and index a Factory run's artifact tree (or target workspace when `scope === 'workspace'`) without following escaping symlinks.
 */
export async function listRunArtifacts(run, { maxEntries = 1000, maxDepth = 8, scope = 'run' } = {}) {
  const rootDir = resolveBrowseRootDir(run, scope);
  const runId = String(run.id).trim();
  const safeMaxEntries = Math.max(1, Math.min(10_000, Number.isFinite(Number(maxEntries)) ? Math.floor(Number(maxEntries)) : 1000));
  const safeMaxDepth = Math.max(0, Math.min(32, Number.isFinite(Number(maxDepth)) ? Math.floor(Number(maxDepth)) : 8));

  let rootStat;
  try {
    rootStat = await lstat(rootDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        runId,
        scope,
        rootDir,
        exists: false,
        truncated: false,
        totalFiles: 0,
        totalBytes: 0,
        primaryEntryPath: null,
        categories: emptyCategories(),
        files: [],
      };
    }
    throw err;
  }

  if (!rootStat.isDirectory()) {
    return {
      runId,
      scope,
      rootDir,
      exists: false,
      truncated: false,
      totalFiles: 0,
      totalBytes: 0,
      primaryEntryPath: null,
      categories: emptyCategories(),
      files: [],
    };
  }

  const realRoot = await realpath(rootDir);
  const visitedDirs = new Set([realRoot]);
  const files = [];
  let totalBytes = 0;
  let truncated = false;

  const isInsideRealRoot = (target) => target === realRoot || target.startsWith(realRoot + sep);

  async function walk(currentDir, relPrefix, depth) {
    if (depth > safeMaxDepth) {
      truncated = true;
      return;
    }
    if (files.length >= safeMaxEntries) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(currentDir);
    } catch {
      return;
    }
    entries.sort();

    for (const entryName of entries) {
      if (SKIPPED_NAMES.has(entryName)) continue;
      if (files.length >= safeMaxEntries) {
        truncated = true;
        break;
      }

      const fullPath = join(currentDir, entryName);
      const relPath = relPrefix ? `${relPrefix}/${entryName}` : entryName;

      let st;
      try {
        st = await lstat(fullPath);
      } catch {
        continue;
      }

      if (st.isSymbolicLink()) {
        // Never follow symlinks that escape rootDir or break
        let realTarget;
        try {
          realTarget = await realpath(fullPath);
        } catch {
          continue;
        }
        if (!isInsideRealRoot(realTarget) || realTarget === realRoot) {
          continue;
        }
        let targetStat;
        try {
          targetStat = await lstat(realTarget);
        } catch {
          continue;
        }
        if (targetStat.isDirectory()) {
          if (depth < safeMaxDepth && !visitedDirs.has(realTarget)) {
            visitedDirs.add(realTarget);
            await walk(realTarget, relPath, depth + 1);
          } else if (depth >= safeMaxDepth) {
            truncated = true;
          }
          continue;
        }
        if (!targetStat.isFile()) continue;
        st = targetStat;
      }

      if (st.isDirectory()) {
        if (depth < safeMaxDepth) {
          let realSub;
          try {
            realSub = await realpath(fullPath);
          } catch {
            continue;
          }
          if (!isInsideRealRoot(realSub) || visitedDirs.has(realSub)) continue;
          visitedDirs.add(realSub);
          await walk(fullPath, relPath, depth + 1);
        } else {
          truncated = true;
        }
        continue;
      }

      if (!st.isFile()) continue;

      const cls = classifyArtifactFile(relPath, entryName);
      const item = {
        relPath,
        name: entryName,
        sizeBytes: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        ext: extname(entryName).toLowerCase(),
        language: detectLanguage(entryName),
        category: cls.category,
        isPrimaryCandidate: cls.isPrimaryCandidate,
        sensitive: cls.sensitive,
      };
      files.push(item);
      totalBytes += st.size;
    }
  }

  await walk(rootDir, '', 0);

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const categories = emptyCategories();
  for (const item of files) {
    if (categories[item.category]) {
      categories[item.category].push(item);
    } else {
      categories.data_evidence.push(item);
    }
  }

  const primaryEntryPath = selectPrimaryEntryPath(files, categories);

  return {
    runId,
    scope,
    rootDir,
    exists: true,
    truncated,
    totalFiles: files.length,
    totalBytes,
    primaryEntryPath,
    categories,
    files,
  };
}

function validateRelativeArtifactPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new ValidationError('Artifact relPath must be a non-empty string');
  }
  const raw = relPath.trim();
  if (raw.includes('\0')) {
    throw new ValidationError('Artifact relPath cannot contain NUL bytes');
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    throw new ValidationError('Artifact relPath cannot include a URI scheme or drive prefix');
  }
  if (isAbsolute(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new ValidationError('Artifact relPath must be relative to the run directory');
  }

  const rawSegments = raw.split(/[\\/]+/);
  const cleanSegments = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw new ValidationError('Artifact relPath cannot contain parent directory traversal ("..")');
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    throw new ValidationError('Artifact relPath must target a file inside the run directory');
  }
  return cleanSegments.join('/');
}

function trimIncompleteUtf8Tail(buf) {
  const len = buf.length;
  if (len === 0) return buf;
  // Walk back at most 3 bytes to locate the lead byte of the trailing character
  let i = len - 1;
  const minIdx = Math.max(0, len - 4);
  while (i > minIdx && (buf[i] & 0xc0) === 0x80) {
    i--;
  }
  const lead = buf[i];
  let expected = 1;
  if ((lead & 0x80) === 0x00) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buf;
  return (i + expected > len) ? buf.subarray(0, i) : buf;
}

/**
 * Securely preview a run artifact with strict traversal/symlink-escape validation,
 * bounded file-descriptor reads (max 2 MiB), and NUL-byte binary detection.
 */
export async function readRunArtifact(run, relPath, { maxBytes = 262_144, scope = 'run' } = {}) {
  const rootDir = resolveBrowseRootDir(run, scope);
  const normalizedRelPath = validateRelativeArtifactPath(relPath);

  let rootStat;
  try {
    rootStat = await lstat(rootDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new NotFoundError(`Run artifacts directory does not exist for "${run.id}"`);
    }
    throw err;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new ValidationError(`Run artifact root is not a regular directory for "${run.id}"`);
  }

  let realRoot;
  try {
    realRoot = await realpath(rootDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new NotFoundError(`Run artifacts directory does not exist for "${run.id}"`);
    }
    throw err;
  }

  const candidate = join(rootDir, ...normalizedRelPath.split('/'));

  let linkStat;
  try {
    linkStat = await lstat(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new NotFoundError(`Artifact not found: ${normalizedRelPath}`);
    }
    throw err;
  }

  let realTarget;
  try {
    realTarget = await realpath(candidate);
  } catch (err) {
    if (linkStat.isSymbolicLink()) {
      throw new ValidationError(`Artifact symlink target is unreachable or escapes run directory: ${normalizedRelPath}`);
    }
    if (err?.code === 'ENOENT') {
      throw new NotFoundError(`Artifact not found: ${normalizedRelPath}`);
    }
    throw err;
  }

  if (!realTarget.startsWith(realRoot + sep)) {
    throw new ValidationError(`Artifact path escapes run directory: ${normalizedRelPath}`);
  }

  const byteCap = Math.max(
    1,
    Math.min(2_097_152, Number.isFinite(Number(maxBytes)) ? Math.floor(Number(maxBytes)) : 262_144),
  );

  let fh;
  try {
    const openFlags = fsConstants.O_RDONLY
      | (fsConstants.O_NOFOLLOW || 0)
      | (fsConstants.O_NONBLOCK || 0);
    try {
      fh = await open(realTarget, openFlags);
    } catch (err) {
      if (err?.code === 'ELOOP') {
        throw new ValidationError(`Artifact path resolved to a symlink during open: ${normalizedRelPath}`);
      }
      throw err;
    }
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new ValidationError(`Artifact path is not a regular file: ${normalizedRelPath}`);
    }

    const toRead = Math.min(st.size, byteCap);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }

    const slice = buf.subarray(0, offset);
    const truncated = st.size > offset;
    const isBinary = slice.includes(0);
    const textSlice = !isBinary && truncated ? trimIncompleteUtf8Tail(slice) : slice;
    const name = basename(normalizedRelPath);
    const cls = classifyArtifactFile(normalizedRelPath, name);

    return {
      relPath: normalizedRelPath,
      absolutePath: realTarget,
      name,
      sizeBytes: st.size,
      truncated,
      isBinary,
      language: detectLanguage(name),
      category: cls.category,
      sensitive: cls.sensitive,
      content: isBinary ? null : textSlice.toString('utf8'),
    };
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}
