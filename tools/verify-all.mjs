#!/usr/bin/env node
/**
 * Sequential verification runner for all 17 non-DOTS plugins, E2E suites,
 * repo/profile upgrade audit, and shared-primitive invariants in yuzuru-dsh.
 *
 * Usage:
 *   node tools/verify-all.mjs         # repo-only (CI-safe, no local DSH app required)
 *   node tools/verify-all.mjs --all   # repo + local DSH desktop profile audit
 */

import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const INCLUDE_PROFILE = process.argv.includes('--all')

const PLUGINS = [
  'accent-theme',
  'agent-factory',
  'agent-hub',
  'boost', 'dynamic-workflows', 'mode-subagents', 'swarm', 'teamwork',
  'chat-ui',
  'daily-tasks',
  'mcp-router',
  'model-quota',
  'session-cost',
  'session-notify',
  'verified-ralph',
  'voice-whisper',
  'web-smart',
]

function runStep(label, cmd, args, cwd = REPO_ROOT) {
  console.log(`\n=== ${label} ===`)
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit' })
  if (res.error) throw res.error
  if ((res.status ?? 1) !== 0) {
    console.error(`FAILED (${res.status}): ${label}`)
    process.exit(res.status ?? 1)
  }
}

runStep('tools: plugin presentation', 'python3', ['tools/check-presentation.py'])

for (const name of PLUGINS) {
  const dir = join(REPO_ROOT, 'plugins', name)
  runStep(`${name}: check`, NPM, ['run', 'check'], dir)
  runStep(`${name}: test`, NPM, ['test'], dir)
}

runStep('session-cost: e2e', process.execPath, ['--test', 'e2e.test.js'], join(REPO_ROOT, 'plugins', 'session-cost'))
runStep('agent-hub: e2e', NPM, ['run', 'test:e2e'], join(REPO_ROOT, 'plugins', 'agent-hub'))
runStep('tools: dsh-upgrade-audit', process.execPath, ['tools/dsh-upgrade-audit.mjs', INCLUDE_PROFILE ? '--all' : '--repo', ...process.argv.slice(2).filter(arg => arg !== '--all')])
runStep('tools: dsh-upgrade-audit.test', process.execPath, ['--test', 'tools/dsh-upgrade-audit.test.mjs'])
runStep('tools: check-shared-primitives', process.execPath, ['tools/check-shared-primitives.mjs'])

console.log('\nALL VERIFICATION CHECKS PASSED')
