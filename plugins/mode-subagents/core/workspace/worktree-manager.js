/**
 * Ephemeral Git worktree lifecycle manager for `mode-subagents`.
 *
 * Supports `Workspace`:
 * - `'inherit'` (default): runs directly in parent cwd
 * - `'branch'`: creates an isolated Git worktree + temporary branch (`dsh-subagent/<id>`)
 * - `'share'`: creates a lightweight shared-object worktree (`--detach` or shared pool)
 *
 * Uses `ctx.worktrees` (`@deepseek-ai/dsh-experimental-worktree`) when mounted or
 * falls back cleanly to hardened `git worktree` commands with automatic diff capture & cleanup.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { getOptionalService } from '../shared/cordis-utils.js';

const execFileAsync = promisify(execFile);

export const GIT_SAFE_ARGS = Object.freeze([
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'diff.external=',
  '-c', 'core.pager=cat',
  '-c', 'credential.helper=',
]);

function baseGitEnv() {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

async function runGit(cwd, args, signal, timeoutMs = 30_000) {
  const { stdout } = await execFileAsync('git', [...GIT_SAFE_ARGS, ...args], {
    cwd,
    signal,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: timeoutMs,
    env: baseGitEnv(),
  });
  return String(stdout ?? '');
}

async function gitRepoRoot(dir, signal) {
  try {
    const out = await runGit(dir, ['rev-parse', '--show-toplevel'], signal, 10_000);
    return await realpath(out.trim());
  } catch {
    return null;
  }
}

async function summarizeWorktreeDelta(worktreePath, baseCommit, signal) {
  try {
    const [statusOut, diffStat, diffPatch] = await Promise.all([
      runGit(worktreePath, ['status', '--short'], signal, 10_000).catch(() => ''),
      baseCommit
        ? runGit(worktreePath, ['diff', '--stat', baseCommit], signal, 10_000).catch(() => '')
        : runGit(worktreePath, ['diff', '--stat'], signal, 10_000).catch(() => ''),
      baseCommit
        ? runGit(worktreePath, ['diff', '--no-ext-diff', '--no-textconv', baseCommit], signal, 10_000).catch(() => '')
        : runGit(worktreePath, ['diff', '--no-ext-diff', '--no-textconv'], signal, 10_000).catch(() => ''),
    ]);

    const statusLines = statusOut.trim() ? statusOut.trim().split('\n') : [];
    const trimmedPatch = diffPatch.length > 16_384 ? `${diffPatch.slice(0, 16_384)}\n...[truncated]` : diffPatch;
    return {
      changedFiles: statusLines.length,
      status: statusLines.slice(0, 50),
      diffStat: diffStat.trim(),
      patch: trimmedPatch.trim(),
    };
  } catch {
    return { changedFiles: 0, status: [], diffStat: '', patch: '' };
  }
}

/**
 * Prepare an isolated workspace (`inherit` | `branch` | `share`) for a subagent.
 * Returns `{ cwd, workspace, branch?, baseCommit?, collectAndCleanup() }`.
 */
export async function prepareSubagentWorkspace(ctx, parent, parentCwd, mode = 'inherit', options = {}) {
  const signal = options.signal;
  const normalized = String(mode ?? 'inherit').trim().toLowerCase() || 'inherit';
  if (!['inherit', 'branch', 'share'].includes(normalized)) {
    throw new Error(`Unsupported Workspace "${mode}". Expected "inherit", "branch", or "share".`);
  }

  if (normalized === 'inherit') {
    return {
      mode: 'inherit',
      cwd: parentCwd,
      branch: null,
      baseCommit: null,
      async collectAndCleanup() {
        return null;
      },
    };
  }

  const repoRoot = await gitRepoRoot(parentCwd, signal);
  if (!repoRoot) {
    throw new Error(`Workspace="${normalized}" requires a Git repository (current directory is not inside Git)`);
  }

  // Try DSH native worktree service when available and mode is 'branch' (without breaking if absent or mocked).
  const worktrees = getOptionalService(ctx, 'worktrees');
  if (normalized === 'branch' && worktrees && typeof worktrees.create === 'function' && parent?.session) {
    try {
      const slug = `subagent-${randomUUID().slice(0, 8)}`;
      const created = await worktrees.create(parent, { name: slug }, signal);
      if (created?.path && existsSync(created.path)) {
        let cleaned = false;
        return {
          mode: 'branch',
          cwd: created.path,
          branch: created.branch ?? slug,
          baseCommit: created.baseCommit ?? null,
          repoRoot: created.repositoryRoot ?? repoRoot,
          async collectAndCleanup(cleanupSignal) {
            const summary = await summarizeWorktreeDelta(created.path, created.baseCommit ?? null, cleanupSignal);
            if (!cleaned) {
              cleaned = true;
              try {
                await worktrees.exit?.(parent, cleanupSignal);
              } catch {}
              await runGit(repoRoot, ['worktree', 'remove', '--force', created.path], cleanupSignal, 15_000).catch(() => {});
              await rm(created.path, { recursive: true, force: true }).catch(() => {});
              if (created.branch) {
                await runGit(repoRoot, ['branch', '-D', created.branch], cleanupSignal, 10_000).catch(() => {});
              }
            }
            return summary;
          },
        };
      }
    } catch {
      // Fall back cleanly to direct hardened git worktree management below.
    }
  }

  // Hardened direct Git worktree in os.tmpdir() (keeps parent repo clean).
  const baseCommit = (await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], signal, 10_000).catch(() => '')).trim();
  if (!baseCommit) {
    throw new Error(`Workspace="${normalized}" requires at least one commit (HEAD) in the Git repository`);
  }

  const worktreeBase = await mkdtemp(join(tmpdir(), `dsh-subagent-${normalized}-`));
  const worktreeDir = resolve(worktreeBase, 'checkout');
  const branchName = normalized === 'branch' ? `dsh-subagent/${randomUUID().slice(0, 8)}` : null;

  try {
    await mkdir(worktreeBase, { recursive: true, mode: 0o700 });
    const wtArgs = normalized === 'branch'
      ? ['worktree', 'add', '-b', branchName, worktreeDir, baseCommit]
      : ['worktree', 'add', '--detach', worktreeDir, baseCommit];
    await runGit(repoRoot, wtArgs, signal, 30_000);
  } catch (error) {
    await rm(worktreeBase, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  let cleaned = false;
  return {
    mode: normalized,
    cwd: worktreeDir,
    branch: branchName,
    baseCommit,
    repoRoot,
    async collectAndCleanup(cleanupSignal) {
      let summary = null;
      try {
        summary = await summarizeWorktreeDelta(worktreeDir, baseCommit, cleanupSignal);
      } finally {
        if (!cleaned) {
          cleaned = true;
          await runGit(repoRoot, ['worktree', 'remove', '--force', worktreeDir], cleanupSignal, 15_000).catch(() => {});
          await runGit(repoRoot, ['worktree', 'prune'], cleanupSignal, 10_000).catch(() => {});
          if (branchName) {
            await runGit(repoRoot, ['branch', '-D', branchName], cleanupSignal, 10_000).catch(() => {});
          }
          await rm(worktreeBase, { recursive: true, force: true }).catch(() => {});
        }
      }
      return summary;
    },
  };
}
