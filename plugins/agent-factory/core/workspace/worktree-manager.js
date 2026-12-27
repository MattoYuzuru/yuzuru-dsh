import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runGit } from './snapshot.js';
import { ensureSafeDirectoryChain, ensureSafeFactoryPath } from './safe-paths.js';

const MAX_CONFLICT_EXCERPT_BYTES = 12_000;
const MAX_CONFLICT_FILES = 40;
const MAX_CONFLICT_BUNDLE_BYTES = 128 * 1024;
const MAX_BASELINE_UNTRACKED_FILE_BYTES = 16 * 1024 * 1024;
const MAX_BASELINE_UNTRACKED_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_BASELINE_UNTRACKED_COUNT = 2000;

function isContainedPath(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

function isSafeRelativeRepoPath(relPath) {
  const raw = String(relPath ?? '');
  if (!raw || raw.includes('\0') || isAbsolute(raw)) return false;
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.includes('..') || parts.includes('.')) return false;
  if (parts[0] === '.git' || parts[0] === '.dsh-factory') return false;
  return true;
}

async function readSafeRegularUntrackedFile(realRepoRoot, relPath, maxBytes) {
  if (!isSafeRelativeRepoPath(relPath) || maxBytes <= 0) return null;
  const candidate = resolve(realRepoRoot, relPath);
  if (!isContainedPath(realRepoRoot, candidate)) return null;
  let info;
  try {
    info = await lstat(candidate);
  } catch {
    return null;
  }
  if (info.isSymbolicLink() || !info.isFile()) return null;
  let realTarget;
  try {
    realTarget = await realpath(candidate);
  } catch {
    return null;
  }
  if (!isContainedPath(realRepoRoot, realTarget)) return null;
  const limit = Math.min(MAX_BASELINE_UNTRACKED_FILE_BYTES, maxBytes);
  if (info.size > limit) return null;
  let handle;
  try {
    handle = await open(realTarget, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0));
  } catch {
    return null;
  }
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile() || fdStat.size > limit) return null;
    const toRead = Math.min(fdStat.size + 1, limit + 1);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset > limit) return null;
    return {
      relPath,
      mode: (fdStat.mode & 0o777) || 0o644,
      data: buf.subarray(0, offset),
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Read a bounded UTF-8 excerpt of a conflicted file inside an integration worktree.
 * Rejects absolute/traversing paths, symlinks, non-regular files, and canonical
 * targets that escape the worktree root.
 */
export async function readWorktreeConflictFile(dir, relPath) {
  const path = String(relPath ?? '');
  if (!path || path.includes('\0') || isAbsolute(path) || path.split(/[\\/]+/).includes('..')) return '';
  let realDir;
  try {
    realDir = await realpath(dir);
  } catch {
    return '';
  }
  const candidate = resolve(realDir, path);
  if (!isContainedPath(realDir, candidate)) return '';
  try {
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isFile()) return '';
    const realTarget = await realpath(candidate);
    if (!isContainedPath(realDir, realTarget)) return '';
    const handle = await open(realTarget, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0));
    try {
      const st = await handle.stat();
      if (!st.isFile()) return '';
      const toRead = Math.min(st.size, MAX_CONFLICT_EXCERPT_BYTES);
      const buf = Buffer.allocUnsafe(toRead);
      let offset = 0;
      while (offset < toRead) {
        const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      return buf.subarray(0, offset).toString('utf8');
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    return '';
  }
}

export function safeSlug(raw) {
  const str = String(raw ?? 'branch');
  const base = str
    .toLowerCase()
    .replace(/\.\.+/g, '-')
    .replace(/\.lock$/i, '-lock')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!base) return 'branch';
  if (base === str.toLowerCase() && base.length <= 36 && !base.includes('..') && !base.endsWith('.lock')) {
    return base;
  }
  const hash = createHash('sha256').update(str).digest('hex').slice(0, 6);
  const head = base.slice(0, 32).replace(/[.-]+$/, '') || 'branch';
  return `${head}-${hash}`;
}

const GIT_AUTHOR_ARGS = ['-c', 'user.name=Agent Factory', '-c', 'user.email=factory@local.dsh'];

/**
 * Manages isolated ephemeral Git worktrees for parallel Builder branches,
 * deterministic 3-way merge staging for the dedicated Integrator agent,
 * safe delivery back to the target workspace, and guaranteed cleanup.
 */
export class WorktreeManager {
  constructor(repoRoot, runId) {
    this.repoRoot = repoRoot;
    this.rawRunId = String(runId ?? '');
    this.runId = safeSlug(runId);
    this.baseDir = join(repoRoot, '.dsh-factory', 'worktrees', this.runId);
    this.baseHead = null;
    this.effectiveBaseHead = null;
    this.baselineBranch = null;
    this.baselinePatch = null;
    this.baselineUntracked = [];
    this.baselineUntrackedFiles = [];
    this.branches = new Map(); // nodeId -> { nodeId, branchName, dir, committedSha }
    this.integration = null; // { branchName, dir, mergedBranches, remainingBranches, conflicts, effectiveBaseHead }
    this._initPromise = null;
  }

  async _collectSafeBaselineUntracked(signal) {
    const safeFiles = [];
    let realRepoRoot;
    try {
      realRepoRoot = await realpath(this.repoRoot);
    } catch {
      return safeFiles;
    }
    let remainingBudget = MAX_BASELINE_UNTRACKED_TOTAL_BYTES;
    for (const relPath of this.baselineUntracked.slice(0, MAX_BASELINE_UNTRACKED_COUNT)) {
      signal?.throwIfAborted?.();
      const file = await readSafeRegularUntrackedFile(realRepoRoot, relPath, remainingBudget);
      if (!file) continue;
      remainingBudget -= file.data.length;
      safeFiles.push(file);
    }
    return safeFiles;
  }

  async _materializeBaselineUntracked(targetDir, signal) {
    for (const file of this.baselineUntrackedFiles) {
      signal?.throwIfAborted?.();
      const parts = file.relPath.split(/[\\/]+/).filter(Boolean);
      const fileName = parts.pop();
      if (!fileName) continue;
      const parentChain = parts.length > 0
        ? await ensureSafeDirectoryChain(targetDir, parts, { create: true }).catch(() => null)
        : { path: targetDir };
      if (!parentChain?.path) continue;
      const dest = join(parentChain.path, fileName);
      try {
        const existing = await lstat(dest);
        if (existing.isSymbolicLink() || existing.isDirectory()) continue;
      } catch (err) {
        if (err?.code !== 'ENOENT') continue;
      }
      await writeFile(dest, file.data, { mode: file.mode });
    }
  }

  /** Capture base HEAD and any pre-existing uncommitted user patch/untracked WIP into ONE shared ancestor commit so WIP trees work safely without double-apply conflicts. */
  async initialize(signal) {
    if (this.effectiveBaseHead) {
      return {
        baseHead: this.baseHead,
        effectiveBaseHead: this.effectiveBaseHead,
        hasBaselinePatch: Boolean(this.baselinePatch),
        hasBaselineUntracked: this.baselineUntrackedFiles.length > 0,
        untrackedCount: this.baselineUntracked.length,
      };
    }
    if (this._initPromise) return await this._initPromise;

    this._initPromise = (async () => {
      this.baseHead = (await runGit(this.repoRoot, ['rev-parse', '--verify', 'HEAD'], { signal })).toString('utf8').trim();
      const diff = await runGit(this.repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--'], { signal });
      this.baselinePatch = diff.length > 0 ? diff : null;
      const untracked = (await runGit(this.repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'], { signal }))
        .toString('utf8')
        .split('\0')
        .filter(Boolean)
        .filter(p => !p.startsWith('.dsh-factory/') && p !== '.dsh-factory');
      this.baselineUntracked = untracked;
      this.baselineUntrackedFiles = untracked.length > 0
        ? await this._collectSafeBaselineUntracked(signal)
        : [];
      await ensureSafeDirectoryChain(this.repoRoot, ['.dsh-factory', 'worktrees', this.runId], { create: true });

      // Materialize ONE shared baseline commit when dirty edits or safe untracked WIP files exist
      // so every parallel builder sees the same merge-base SHA and `deliverIntegration()` excludes unmodified baseline copies!
      this.effectiveBaseHead = this.baseHead;
      if (this.baselinePatch || this.baselineUntrackedFiles.length > 0) {
        const baselineDir = join(this.baseDir, '_baseline');
        const baselineBranch = `dsh-factory/${this.runId}/baseline`;
        await rm(baselineDir, { recursive: true, force: true }).catch(() => {});
        await runGit(this.repoRoot, ['worktree', 'prune'], { signal }).catch(() => {});
        await runGit(this.repoRoot, ['branch', '-D', baselineBranch], { signal }).catch(() => {});
        await runGit(this.repoRoot, ['worktree', 'add', '-b', baselineBranch, baselineDir, this.baseHead], { signal });
        const patchFile = this.baselinePatch
          ? join(this.baseDir, `.baseline-shared.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.patch`)
          : null;
        if (patchFile) {
          await writeFile(patchFile, this.baselinePatch, { flag: 'wx', mode: 0o600 });
        }
        try {
          if (patchFile) {
            await runGit(baselineDir, ['apply', '--allow-empty', '--', patchFile], { signal });
          }
          if (this.baselineUntrackedFiles.length > 0) {
            await this._materializeBaselineUntracked(baselineDir, signal);
          }
          await runGit(baselineDir, ['add', '-A', '--', '.', ':!.dsh-factory'], { signal }).catch(async () => {
            await runGit(baselineDir, ['add', '-A'], { signal });
          });
          await runGit(baselineDir, [...GIT_AUTHOR_ARGS, 'commit', '--no-verify', '-qm', 'dsh-factory: shared baseline working tree snapshot'], { signal }).catch(() => {});
          this.effectiveBaseHead = (await runGit(baselineDir, ['rev-parse', '--verify', 'HEAD'], { signal })).toString('utf8').trim() || this.baseHead;
          this.baselineBranch = baselineBranch;
        } finally {
          if (patchFile) await rm(patchFile, { force: true }).catch(() => {});
          await runGit(this.repoRoot, ['worktree', 'remove', '--force', baselineDir], { signal }).catch(() => {});
          await rm(baselineDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      return {
        baseHead: this.baseHead,
        effectiveBaseHead: this.effectiveBaseHead,
        hasBaselinePatch: Boolean(this.baselinePatch),
        hasBaselineUntracked: this.baselineUntrackedFiles.length > 0,
        untrackedCount: untracked.length,
      };
    })();

    try {
      return await this._initPromise;
    } catch (err) {
      this._initPromise = null;
      throw err;
    }
  }

  /** Create a fresh isolated Git worktree for one Builder node. */
  async createBranchWorktree(nodeId, signal) {
    if (!this.effectiveBaseHead) await this.initialize(signal);
    await ensureSafeDirectoryChain(this.repoRoot, ['.dsh-factory', 'worktrees', this.runId], { create: true });
    const slug = safeSlug(nodeId);
    const branchName = `dsh-factory/${this.runId}/${slug}`;
    const dir = join(this.baseDir, slug);

    // Clean stale worktree/branch if re-creating after respawn
    if (this.branches.has(nodeId)) {
      await this.removeBranchWorktree(nodeId, signal).catch(() => {});
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await runGit(this.repoRoot, ['worktree', 'prune'], { signal }).catch(() => {});
    await runGit(this.repoRoot, ['branch', '-D', '--', branchName], { signal }).catch(() => {});

    await runGit(this.repoRoot, ['worktree', 'add', '-b', branchName, dir, this.effectiveBaseHead], { signal });

    const entry = { nodeId, branchName, dir, committedSha: null };
    this.branches.set(nodeId, entry);
    return entry;
  }

  /** Remove one branch worktree and its ephemeral branch (used on kill/respawn or cleanup). */
  async removeBranchWorktree(nodeId, signal) {
    const entry = this.branches.get(nodeId);
    if (!entry) return;
    const chain = await ensureSafeDirectoryChain(this.repoRoot, ['.dsh-factory', 'worktrees', this.runId], { create: false });
    if (chain.exists) {
      const rel = relative(join(chain.base, ...['.dsh-factory', 'worktrees', this.runId]), entry.dir);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Refusing worktree removal outside run base');
      try {
        const st = await lstat(entry.dir);
        if (st.isSymbolicLink()) throw new Error('Refusing removal of symlinked worktree directory');
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      await runGit(this.repoRoot, ['worktree', 'remove', '--force', '--', entry.dir], { signal }).catch(() => {});
      await rm(entry.dir, { recursive: true, force: true }).catch(() => {});
    }
    await runGit(this.repoRoot, ['branch', '-D', '--', entry.branchName], { signal }).catch(() => {});
    this.branches.delete(nodeId);
  }

  /** Commit all verified changes inside a builder's worktree onto its ephemeral branch so it can be merged. */
  async commitBranchWorktree(nodeId, message, signal) {
    const entry = this.branches.get(nodeId);
    if (!entry) throw new Error(`No worktree registered for node "${nodeId}"`);
    await runGit(entry.dir, ['add', '-A', '--', '.', ':!.dsh-factory'], { signal }).catch(async () => {
      await runGit(entry.dir, ['add', '-A'], { signal });
    });
    const status = (await runGit(entry.dir, ['status', '--porcelain'], { signal })).toString('utf8').trim();
    if (status) {
      await runGit(entry.dir, [...GIT_AUTHOR_ARGS, 'commit', '--no-verify', '-qm', message || `dsh-factory(${nodeId}): verified branch output`], { signal });
    }
    const sha = (await runGit(entry.dir, ['rev-parse', '--verify', 'HEAD'], { signal })).toString('utf8').trim();
    entry.committedSha = sha;
    const compareBase = this.effectiveBaseHead || this.baseHead;
    const changedFiles = (await runGit(entry.dir, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', `${compareBase}..HEAD`], { signal }))
      .toString('utf8').split('\n').filter(Boolean);
    return { ...entry, changedFiles };
  }

  /** Return live persisted state of an active integration worktree (for failover/resume). */
  async getIntegrationState(signal) {
    if (!this.integration) return null;
    const dir = this.integration.dir;
    const mergeHead = await runGit(dir, ['rev-parse', '--verify', 'MERGE_HEAD'], { signal }).catch(() => null);
    const unmergedRaw = (await runGit(dir, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--diff-filter=U'], { signal }).catch(() => Buffer.alloc(0)))
      .toString('utf8');
    const unmergedPaths = unmergedRaw.split('\n').filter(Boolean);
    const liveConflicts = [];
    if (unmergedPaths.length > 0) {
      const fileBundles = [];
      let includedBytes = 0;
      let omittedFiles = 0;
      for (const path of unmergedPaths) {
        if (fileBundles.length >= MAX_CONFLICT_FILES || includedBytes >= MAX_CONFLICT_BUNDLE_BYTES) {
          omittedFiles++;
          continue;
        }
        const content = await readWorktreeConflictFile(dir, path);
        const contentBytes = Buffer.byteLength(content, 'utf8');
        if (fileBundles.length > 0 && includedBytes + contentBytes > MAX_CONFLICT_BUNDLE_BYTES) {
          omittedFiles++;
          continue;
        }
        fileBundles.push({ path, branch: 'in-progress', excerpt: content });
        includedBytes += contentBytes;
      }
      liveConflicts.push({
        branchNodeId: 'in-progress',
        branchName: this.integration.branchName,
        files: fileBundles,
        totalFiles: unmergedPaths.length,
        ...(omittedFiles > 0 ? { truncated: true, omittedFiles } : {}),
      });
    }
    return {
      clean: !mergeHead && unmergedPaths.length === 0 && (this.integration.remainingBranches?.length ?? 0) === 0,
      hasMergeHead: Boolean(mergeHead),
      integrationDir: dir,
      integrationBranch: this.integration.branchName,
      baseHead: this.baseHead,
      effectiveBaseHead: this.effectiveBaseHead || this.baseHead,
      mergedBranches: [...(this.integration.mergedBranches ?? [])],
      conflicts: liveConflicts.length > 0 ? liveConflicts : [...(this.integration.conflicts ?? [])],
      remainingBranches: [...(this.integration.remainingBranches ?? [])],
    };
  }

  /**
   * Prepare the staging integration worktree and deterministically merge all completed
   * builder branches. If any 3-way merge produces conflicts, leaves the conflict markers in place
   * and returns a structured `conflictBundle` for the dedicated Integrator Agent to resolve!
   */
  async prepareIntegrationWorktree(nodeIds, signal) {
    if (!this.effectiveBaseHead) await this.initialize(signal);
    await ensureSafeDirectoryChain(this.repoRoot, ['.dsh-factory', 'worktrees', this.runId], { create: true });
    const compareBase = this.effectiveBaseHead || this.baseHead;
    const branchName = `dsh-factory/${this.runId}/integration`;
    const dir = join(this.baseDir, '_integration');

    if (this.integration) {
      await runGit(this.repoRoot, ['worktree', 'remove', '--force', '--', this.integration.dir], { signal }).catch(() => {});
      await runGit(this.repoRoot, ['branch', '-D', '--', this.integration.branchName], { signal }).catch(() => {});
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await runGit(this.repoRoot, ['worktree', 'prune'], { signal }).catch(() => {});
    await runGit(this.repoRoot, ['branch', '-D', '--', branchName], { signal }).catch(() => {});

    // Start integration branch from the FIRST branch (or effectiveBaseHead if none) to keep history minimal
    const targets = nodeIds.map(id => this.branches.get(id)).filter(Boolean);
    const startRef = targets.length > 0 && targets[0].committedSha ? targets[0].branchName : compareBase;
    await runGit(this.repoRoot, ['worktree', 'add', '-b', branchName, dir, startRef], { signal });

    const mergedBranches = targets.length > 0 ? [targets[0].nodeId] : [];
    const conflicts = [];

    for (let i = 1; i < targets.length; i++) {
      const target = targets[i];
      try {
        await runGit(dir, [...GIT_AUTHOR_ARGS, 'merge', '--no-ff', '--no-verify', '-m', `dsh-factory: merge ${target.nodeId}`, target.branchName], { signal });
        mergedBranches.push(target.nodeId);
      } catch {
        // Merge conflict encountered — collect exact unmerged paths & context for the Integrator Agent
        const unmergedRaw = (await runGit(dir, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--diff-filter=U'], { signal }).catch(() => Buffer.alloc(0)))
          .toString('utf8');
        const conflictPaths = unmergedRaw.split('\n').filter(Boolean);
        const fileBundles = [];
        let includedBytes = 0;
        let omittedFiles = 0;
        for (const path of conflictPaths) {
          if (fileBundles.length >= MAX_CONFLICT_FILES || includedBytes >= MAX_CONFLICT_BUNDLE_BYTES) {
            omittedFiles++;
            continue;
          }
          const content = await readWorktreeConflictFile(dir, path);
          const contentBytes = Buffer.byteLength(content, 'utf8');
          if (fileBundles.length > 0 && includedBytes + contentBytes > MAX_CONFLICT_BUNDLE_BYTES) {
            omittedFiles++;
            continue;
          }
          fileBundles.push({
            path,
            branch: target.nodeId,
            excerpt: content,
          });
          includedBytes += contentBytes;
        }
        conflicts.push({
          branchNodeId: target.nodeId,
          branchName: target.branchName,
          files: fileBundles,
          totalFiles: conflictPaths.length,
          ...(omittedFiles > 0 ? { truncated: true, omittedFiles } : {}),
        });
        const remainingBranches = targets.slice(i + 1).map(t => ({ nodeId: t.nodeId, branchName: t.branchName }));
        this.integration = {
          branchName,
          dir,
          mergedBranches: [...mergedBranches],
          remainingBranches: [...remainingBranches],
          conflicts: [...conflicts],
          effectiveBaseHead: compareBase,
        };
        return {
          clean: false,
          integrationDir: dir,
          integrationBranch: branchName,
          baseHead: this.baseHead,
          effectiveBaseHead: compareBase,
          mergedBranches,
          conflicts,
          remainingBranches,
        };
      }
    }

    // Soft-reset integration worktree to effectiveBaseHead so the combined diff against effectiveBaseHead is ready for checks + Blind Integration Judge!
    await runGit(dir, ['reset', '--soft', compareBase], { signal });
    await runGit(dir, ['reset', 'HEAD'], { signal });

    this.integration = {
      branchName,
      dir,
      mergedBranches: [...mergedBranches],
      remainingBranches: [],
      conflicts: [],
      effectiveBaseHead: compareBase,
    };

    return {
      clean: true,
      integrationDir: dir,
      integrationBranch: branchName,
      baseHead: this.baseHead,
      effectiveBaseHead: compareBase,
      mergedBranches,
      conflicts: [],
      remainingBranches: [],
    };
  }

  /** Finalize integration worktree state after Integrator resolves conflicts / edits so diff vs effectiveBaseHead is clean. */
  async normalizeIntegrationAgainstBase(signal) {
    if (!this.integration) throw new Error('Integration worktree not initialized');
    const dir = this.integration.dir;
    const compareBase = this.effectiveBaseHead || this.baseHead;
    const stageAll = async () => {
      await runGit(dir, ['add', '-A', '--', '.', ':!.dsh-factory'], { signal }).catch(async () => {
        await runGit(dir, ['add', '-A'], { signal });
      });
    };
    // If a merge is still in progress (MERGE_HEAD exists), commit the resolved merge first
    const mergeHead = await runGit(dir, ['rev-parse', '--verify', 'MERGE_HEAD'], { signal }).catch(() => null);
    if (mergeHead) {
      await stageAll();
      await runGit(dir, [...GIT_AUTHOR_ARGS, 'commit', '--no-verify', '-qm', 'dsh-factory: resolved integration merge'], { signal });
    } else {
      const status = (await runGit(dir, ['status', '--porcelain'], { signal })).toString('utf8').trim();
      if (status) {
        await stageAll();
        await runGit(dir, [...GIT_AUTHOR_ARGS, 'commit', '--no-verify', '-qm', 'dsh-factory: integration updates'], { signal });
      }
    }
    await runGit(dir, ['reset', '--soft', compareBase], { signal });
    await runGit(dir, ['reset', 'HEAD'], { signal });
    this.integration.conflicts = [];
    this.integration.remainingBranches = [];
  }

  /**
   * Deliver the verified unified integration diff back to the user's target repository.
   * Modes:
   *  - 'working-tree' (default): applies unified diff cleanly as uncommitted edits (never silently commits/pushes)
   *  - 'branch': creates a local branch `factory/<runId>` with a single clean commit
   */
  async deliverIntegration({ mode = 'working-tree', branchSlug = null } = {}, signal) {
    if (!this.integration) throw new Error('No integration worktree to deliver');
    const dir = this.integration.dir;
    const compareBase = this.effectiveBaseHead || this.baseHead;
    await runGit(dir, ['add', '-A', '--', '.', ':!.dsh-factory'], { signal }).catch(async () => {
      await runGit(dir, ['add', '-A'], { signal });
    });

    if (mode === 'branch') {
      const targetBranch = `factory/${safeSlug(branchSlug || this.runId)}`;
      await runGit(dir, [...GIT_AUTHOR_ARGS, 'commit', '--no-verify', '-qm', `Agent Factory verified run ${this.runId}`], { signal }).catch(() => {});
      const headSha = (await runGit(dir, ['rev-parse', '--verify', 'HEAD'], { signal })).toString('utf8').trim();
      await runGit(this.repoRoot, ['branch', '-f', targetBranch, headSha], { signal });
      return { mode: 'branch', branch: targetBranch, commitSha: headSha };
    }

    // Export delta strictly from `effectiveBaseHead` (excludes pre-existing dirty baseline so it never double-applies!)
    const patch = await runGit(dir, ['diff', '--no-ext-diff', '--no-textconv', '--cached', '--binary', compareBase, '--'], { signal });
    await runGit(dir, ['reset', 'HEAD'], { signal });
    if (patch.length === 0) {
      return { mode: 'working-tree', applied: false, patchBytes: 0 };
    }
    await ensureSafeFactoryPath(this.baseDir, { create: false });
    const patchFile = join(this.baseDir, `.final-delivery.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.patch`);
    await writeFile(patchFile, patch, { flag: 'wx', mode: 0o600 });
    try {
      await runGit(this.repoRoot, ['apply', '--3way', '--', patchFile], { signal }).catch(async () => {
        await runGit(this.repoRoot, ['apply', '--', patchFile], { signal });
      });
    } finally {
      await rm(patchFile, { force: true }).catch(() => {});
    }
    return { mode: 'working-tree', applied: true, patchBytes: patch.length };
  }

  /** Clean up all ephemeral worktrees and service branches for this run. */
  async cleanup(signal) {
    const chain = await ensureSafeDirectoryChain(this.repoRoot, ['.dsh-factory', 'worktrees', this.runId], { create: false });
    if (chain.exists) {
      for (const nodeId of [...this.branches.keys()]) {
        await this.removeBranchWorktree(nodeId, signal).catch(() => {});
      }
      if (this.integration) {
        try {
          const st = await lstat(this.integration.dir);
          if (!st.isSymbolicLink()) {
            await runGit(this.repoRoot, ['worktree', 'remove', '--force', '--', this.integration.dir], { signal }).catch(() => {});
            await rm(this.integration.dir, { recursive: true, force: true }).catch(() => {});
          }
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
        await runGit(this.repoRoot, ['branch', '-D', '--', this.integration.branchName], { signal }).catch(() => {});
        this.integration = null;
      }
      if (this.baselineBranch) {
        await runGit(this.repoRoot, ['branch', '-D', '--', this.baselineBranch], { signal }).catch(() => {});
        this.baselineBranch = null;
      }
      try {
        const st = await lstat(this.baseDir);
        if (st.isSymbolicLink()) throw new Error('Refusing cleanup of symlinked worktree base');
        await rm(this.baseDir, { recursive: true, force: true }).catch(() => {});
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    } else if (this.baselineBranch) {
      await runGit(this.repoRoot, ['branch', '-D', '--', this.baselineBranch], { signal }).catch(() => {});
      this.baselineBranch = null;
    }
    await runGit(this.repoRoot, ['worktree', 'prune'], { signal }).catch(() => {});
  }

  /** Prune orphaned `.dsh-factory/worktrees/*` directories and stale `dsh-factory/*` branches left behind by crashed processes. */
  static async pruneOrphans(repoRoot, activeRunIds = new Set(), signal) {
    const activeSlugs = new Set();
    for (const id of activeRunIds) {
      activeSlugs.add(String(id));
      activeSlugs.add(safeSlug(id));
    }
    let chain;
    try {
      chain = await ensureSafeDirectoryChain(repoRoot, ['.dsh-factory', 'worktrees'], { create: false });
    } catch {
      return 0;
    }
    if (!chain.exists) return 0;
    const parent = chain.path;
    let entries = [];
    try {
      entries = await readdir(parent, { withFileTypes: true });
    } catch {
      entries = [];
    }
    let cleaned = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || activeSlugs.has(entry.name)) continue;
      const runDir = join(parent, entry.name);
      try {
        const st = await lstat(runDir);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
      } catch {
        continue;
      }
      await rm(runDir, { recursive: true, force: true }).catch(() => {});
      cleaned++;
    }
    await runGit(repoRoot, ['worktree', 'prune'], { signal }).catch(() => {});
    // Prune orphaned ephemeral `dsh-factory/<runSlug>/*` branches
    try {
      const branchesRaw = (await runGit(repoRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/dsh-factory/'], { signal })).toString('utf8');
      for (const branch of branchesRaw.split('\n').map(s => s.trim()).filter(Boolean)) {
        const parts = branch.split('/');
        const runSlug = parts[1] ?? '';
        if (runSlug && !activeSlugs.has(runSlug)) {
          await runGit(repoRoot, ['branch', '-D', '--', branch], { signal }).catch(() => {});
          cleaned++;
        }
      }
    } catch {
      // non-fatal
    }
    return cleaned;
  }
}
