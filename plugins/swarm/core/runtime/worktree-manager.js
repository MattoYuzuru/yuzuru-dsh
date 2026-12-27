/**
 * Hardened Git worktree manager for Swarm worker isolation (`inherit` | `share` | `branch`).
 *
 * Neutralizes repository hooks, fsmonitor, external diff/pager, credential helpers,
 * and global/system Git config per `yuzuru-dsh` security invariants.
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { SwarmValidationError } from '../domain/errors.js'

const execFileAsync = promisify(execFile)
const DEV_NULL = process.platform === 'win32' ? 'NUL' : '/dev/null'
const SAFE_SEGMENT_RE = /[^A-Za-z0-9._-]+/g

export function buildSafeGitEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    GIT_CONFIG_GLOBAL: DEV_NULL,
    GIT_CONFIG_SYSTEM: DEV_NULL,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    ...extra,
  }
}

export function buildSafeGitArgs(args) {
  return [
    '-c', `core.hooksPath=${DEV_NULL}`,
    '-c', 'core.fsmonitor=false',
    '-c', 'diff.external=',
    '-c', 'core.pager=cat',
    '-c', 'credential.helper=',
    '-c', 'protocol.ext.allow=never',
    ...args,
  ]
}

async function runGit(cwd, args, { timeoutMs = 15_000, signal } = {}) {
  const { stdout, stderr } = await execFileAsync('git', buildSafeGitArgs(args), {
    cwd,
    env: buildSafeGitEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    signal,
  })
  return { stdout: String(stdout ?? '').trim(), stderr: String(stderr ?? '').trim() }
}

function sanitizeSegment(raw) {
  return String(raw ?? 'item').replace(SAFE_SEGMENT_RE, '-').replace(/^-+|-+$/g, '') || 'item'
}

export class SwarmWorktreeManager {
  constructor() {
    this.locks = new Map()
  }

  async withRepoLock(key, fn) {
    const prev = this.locks.get(key) ?? Promise.resolve()
    let release
    const next = new Promise(resolveLock => { release = resolveLock })
    const chained = prev.then(() => next, () => next)
    this.locks.set(key, chained)
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.locks.get(key) === chained) {
        this.locks.delete(key)
      }
    }
  }

  async detectRepoRoot(cwd, signal) {
    try {
      const { stdout } = await runGit(cwd, ['rev-parse', '--show-toplevel'], { timeoutMs: 5000, signal })
      return stdout ? resolve(stdout) : null
    } catch {
      return null
    }
  }

  /**
   * Allocate workspace for a member according to `workspaceMode`:
   *  - `inherit`: uses `baseCwd` directly
   *  - `share`: creates/reuses one shared ephemeral worktree per swarm (isolated from main checkout)
   *  - `branch`: creates an isolated per-member branch and worktree
   */
  async prepareMemberWorkspace({ swarmId, memberName, workspaceMode = 'inherit', baseCwd, signal } = {}) {
    const resolvedBase = resolve(baseCwd || process.cwd())
    if (workspaceMode === 'inherit') {
      return {
        workspaceMode: 'inherit',
        cwd: resolvedBase,
        worktreePath: null,
        branchName: null,
        sourceRepoRoot: null,
      }
    }

    const repoRoot = await this.detectRepoRoot(resolvedBase, signal)
    if (!repoRoot) {
      if (workspaceMode === 'share') {
        return {
          workspaceMode: 'inherit',
          cwd: resolvedBase,
          worktreePath: null,
          branchName: null,
          sourceRepoRoot: null,
        }
      }
      throw new SwarmValidationError(`workspace="branch" requires a Git repository (cwd=${resolvedBase})`)
    }

    const safeSwarm = sanitizeSegment(swarmId)
    const safeMember = workspaceMode === 'share' ? 'shared' : sanitizeSegment(memberName)
    const poolDir = join(repoRoot, '.agents', 'swarm-worktrees', safeSwarm)
    const targetPath = join(poolDir, safeMember)
    const branchName = `swarm/${safeSwarm}/${safeMember}`

    return this.withRepoLock(repoRoot, async () => {
      if (workspaceMode === 'share' && existsSync(targetPath)) {
        return {
          workspaceMode: 'share',
          cwd: targetPath,
          worktreePath: targetPath,
          branchName,
          sourceRepoRoot: repoRoot,
        }
      }

      await mkdir(poolDir, { recursive: true })
      if (existsSync(targetPath)) {
        try {
          await runGit(repoRoot, ['worktree', 'remove', '--force', targetPath], { signal })
        } catch {
          await rm(targetPath, { recursive: true, force: true }).catch(() => {})
        }
      }

      // Remove stale branch if left over from an uncleaned crash
      try {
        await runGit(repoRoot, ['branch', '-D', branchName], { signal })
      } catch {}

      try {
        await runGit(repoRoot, ['worktree', 'add', '-b', branchName, targetPath, 'HEAD'], { signal })
      } catch (error) {
        // Fallback if repository has unborn HEAD
        await runGit(repoRoot, ['worktree', 'add', '--orphan', '-b', branchName, targetPath], { signal }).catch(() => {
          throw new SwarmValidationError(`Failed to create ${workspaceMode} worktree at ${targetPath}: ${error?.message || error}`)
        })
      }

      return {
        workspaceMode,
        cwd: targetPath,
        worktreePath: targetPath,
        branchName,
        sourceRepoRoot: repoRoot,
      }
    })
  }

  /**
   * Remove an ephemeral worktree & branch cleanly.
   * For `share` worktrees, only removes when no other active member still uses `worktreePath`.
   */
  async cleanupMemberWorkspace(member, allMembers = []) {
    const wtPath = member?.worktreePath
    const repoRoot = member?.sourceRepoRoot
    if (!wtPath || !repoRoot) return false

    if (member.workspaceMode === 'share') {
      const stillUsed = allMembers.some(other =>
        other.name !== member.name
        && other.worktreePath === wtPath
        && (other.status === 'working' || other.status === 'waiting'))
      if (stillUsed) return false
    }

    return this.withRepoLock(repoRoot, async () => {
      if (existsSync(wtPath)) {
        try {
          await runGit(repoRoot, ['worktree', 'remove', '--force', wtPath])
        } catch {
          await rm(wtPath, { recursive: true, force: true }).catch(() => {})
        }
      }
      try {
        await runGit(repoRoot, ['worktree', 'prune'])
      } catch {}
      if (member.branchName && member.branchName.startsWith('swarm/')) {
        try {
          await runGit(repoRoot, ['branch', '-D', member.branchName])
        } catch {}
      }
      return true
    })
  }
}
