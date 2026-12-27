/**
 * Ephemeral Git worktree creation & deterministic cleanup for Dynamic Workflows
 * (`workspace='inherit' | 'branch' | 'share'`).
 *
 * Uses git-safe environment & config overrides (hook/fsmonitor/filter neutralization).
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function gitSafetyConfig() {
  return [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'diff.external=',
    '-c', 'core.pager=cat',
    '-c', 'credential.helper=',
    '-c', 'protocol.ext.allow=never',
  ]
}

function gitSafetyEnv(base = process.env) {
  return {
    ...base,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
}

async function runGit(cwd, args, timeoutMs = 15_000) {
  return execFileAsync('git', [...gitSafetyConfig(), ...args], {
    cwd,
    env: gitSafetyEnv(),
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
  })
}

export async function createEphemeralWorktree({ cwd, mode = 'inherit', label = 'wf' } = {}) {
  if (!cwd || !mode || mode === 'inherit') {
    return { cwd, cleanup: async () => {} }
  }

  try {
    const { stdout: topOut } = await runGit(cwd, ['rev-parse', '--show-toplevel'])
    const repoRoot = topOut.trim()
    if (!repoRoot) return { cwd, cleanup: async () => {} }

    const slug = `${label}-${randomUUID().slice(0, 8)}`.replace(/[^A-Za-z0-9_-]/g, '-')
    const worktreesBase = join(repoRoot, '.agents', 'worktrees', 'dynamic-workflows')
    mkdirSync(worktreesBase, { recursive: true })
    const worktreeDir = resolve(worktreesBase, slug)
    const branchName = mode === 'branch' ? `dsh-wf-${slug}` : null

    if (branchName) {
      await runGit(repoRoot, ['worktree', 'add', '-b', branchName, worktreeDir, 'HEAD'])
    } else {
      await runGit(repoRoot, ['worktree', 'add', '--detach', worktreeDir, 'HEAD'])
    }

    let cleaned = false
    const cleanup = async () => {
      if (cleaned) return
      cleaned = true
      try {
        await runGit(repoRoot, ['worktree', 'remove', '--force', worktreeDir])
      } catch {
        try {
          if (existsSync(worktreeDir)) rmSync(worktreeDir, { recursive: true, force: true })
        } catch {}
        try { await runGit(repoRoot, ['worktree', 'prune']) } catch {}
      }
      if (branchName) {
        try { await runGit(repoRoot, ['branch', '-D', branchName]) } catch {}
      }
    }

    return { cwd: worktreeDir, branch: branchName, repoRoot, cleanup }
  } catch {
    // Non-Git directory or unborn HEAD -> fall back cleanly to inherited cwd
    return { cwd, cleanup: async () => {} }
  }
}
