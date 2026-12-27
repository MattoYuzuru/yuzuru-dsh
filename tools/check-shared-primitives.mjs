#!/usr/bin/env node
/**
 * Dev-only verification script checking shared primitive contracts and
 * isolation invariants across the 12 non-DOTS plugins in yuzuru-dsh.
 *
 * Zero runtime imports from any plugin; inspects source/manifest files only.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = resolve(__dirname, '..')
const DOTS_EXCLUDED = new Set(['proactive-bots', 'dots-cloud'])

function readText(filePath) {
  return readFileSync(filePath, 'utf8')
}

function readJson(filePath) {
  return JSON.parse(readText(filePath))
}

function isPathInside(parentDir, childPath) {
  const rel = relative(parentDir, childPath)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`))
}

function walkJsFiles(dir, skipDirs = new Set(['node_modules', 'assets', 'vendor']), out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue
      walkJsFiles(full, skipDirs, out)
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
      out.push(full)
    }
  }
  return out
}

export function checkSharedPrimitives(repoRoot = DEFAULT_REPO_ROOT) {
  const pluginsDir = join(repoRoot, 'plugins')
  const failures = []
  const checks = []

  const fail = (category, message) => failures.push({ category, message })
  const pass = (category, message) => checks.push({ category, message })

  if (!existsSync(pluginsDir)) {
    fail('repo', `Missing plugins directory at ${pluginsDir}`)
    return { ok: false, checks, failures }
  }

  const nonDotsPlugins = readdirSync(pluginsDir, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && !DOTS_EXCLUDED.has(e.name))
    .map(e => e.name)
    .sort((a, b) => a.localeCompare(b, 'en'))

  // 1. Zero cross-plugin ../<sibling>/ imports & zero ctx.loader.entries() snooping
  let crossImportCount = 0
  let loaderSnoopCount = 0
  for (const pluginName of nonDotsPlugins) {
    const pluginDir = join(pluginsDir, pluginName)
    for (const filePath of walkJsFiles(pluginDir)) {
      const rel = relative(pluginDir, filePath)
      const content = readText(filePath)
      const importRe = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g
      for (const match of content.matchAll(importRe)) {
        const resolved = resolve(dirname(filePath), match[1])
        if (!isPathInside(pluginDir, resolved) && isPathInside(pluginsDir, resolved)) {
          crossImportCount++
          fail('cross-plugin-import', `${pluginName}/${rel} imports sibling plugin path "${match[1]}"`)
        }
      }

      const topSeg = rel.split(sep)[0]
      if (!new Set(['test', 'tests']).has(topSeg)) {
        // Ignore comments when checking ctx.loader.entries()
        const withoutComments = content
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '')
        if (/\bctx\.loader\.entries\s*\(/.test(withoutComments)) {
          loaderSnoopCount++
          fail('cordis-snooping', `${pluginName}/${rel} accesses private ctx.loader.entries()`)
        }
      }
    }
  }
  if (crossImportCount === 0) {
    pass('cross-plugin-import', `Verified 0 cross-plugin imports across ${nonDotsPlugins.length} non-DOTS plugins`)
  }
  if (loaderSnoopCount === 0) {
    pass('cordis-snooping', `Verified 0 ctx.loader.entries() calls across ${nonDotsPlugins.length} non-DOTS plugins`)
  }

  // 2. follow.js / typert.js presence & contract parity where used
  const typertPlugins = ['agent-factory', 'daily-tasks', 'model-quota', 'session-notify', 'voice-whisper']
  const followBodies = new Map()
  for (const pluginName of typertPlugins) {
    const pluginDir = join(pluginsDir, pluginName)
    if (!existsSync(pluginDir)) {
      fail('typert', `Expected plugin directory plugins/${pluginName} does not exist`)
      continue
    }
    const followPath = join(pluginDir, 'core', 'transport', 'follow.js')
    const typertPath = join(pluginDir, 'core', 'transport', 'typert.js')
    const hasFollow = existsSync(followPath)
    const hasTypert = existsSync(typertPath)

    if (pluginName === 'voice-whisper' && !hasFollow && !hasTypert) {
      pass('typert', 'voice-whisper does not declare follow.js/typert.js (skipped cleanly)')
      continue
    }
    if (!hasFollow || !hasTypert) {
      fail('typert', `${pluginName} must ship both core/transport/follow.js and core/transport/typert.js`)
      continue
    }

    const followSrc = readText(followPath).replace(/\r\n/g, '\n')
    if (!followSrc.includes('export async function* frames(') || !followSrc.includes('export function install(')) {
      fail('typert', `${pluginName}/core/transport/follow.js missing frames()/install() exports`)
    } else {
      followBodies.set(pluginName, followSrc)
    }

    const manifest = readJson(join(pluginDir, 'package.json'))
    const typertSrc = readText(typertPath)
    if (!typertSrc.includes('createTypertRemoteInfo')
      || !typertSrc.includes('export const TYPERT')
      || !typertSrc.includes("mode: 'stream'")
      || !typertSrc.includes(manifest.name)) {
      fail('typert', `${pluginName}/core/transport/typert.js does not match expected TYPERT remote-info contract for ${manifest.name}`)
    }
    if (manifest.exports?.['./typert'] !== './core/transport/typert.js') {
      fail('typert', `${pluginName}/package.json exports["./typert"] must be "./core/transport/typert.js"`)
    }
  }
  const uniqueFollow = new Set(followBodies.values())
  if (uniqueFollow.size > 1) {
    fail('typert', `core/transport/follow.js drifted across [${[...followBodies.keys()].join(', ')}]`)
  } else if (followBodies.size > 0) {
    pass('typert', `follow.js byte-identical & typert.js contract valid across [${[...followBodies.keys()].join(', ')}]`)
  }

  // 3. cordis-utils safe ctx.get / bindOptionalService pattern
  for (const pluginName of ['agent-factory', 'daily-tasks']) {
    const cuPath = join(pluginsDir, pluginName, 'core', 'shared', 'cordis-utils.js')
    if (!existsSync(cuPath)) {
      fail('cordis-utils', `Missing ${pluginName}/core/shared/cordis-utils.js`)
      continue
    }
    const src = readText(cuPath)
    if (!src.includes('export function getOptionalService')
      || !src.includes('export function bindOptionalService')
      || !src.includes("typeof ctx.get === 'function'")
      || !src.includes('ctx.inject(')) {
      fail('cordis-utils', `${pluginName}/core/shared/cordis-utils.js missing safe ctx.get / bindOptionalService contract`)
    } else {
      pass('cordis-utils', `${pluginName}/core/shared/cordis-utils.js safe ctx.get & reactive bindOptionalService verified`)
    }
  }

  // Verify no direct ctx.<optionalService> property snooping outside safe getter helpers
  const OPTIONAL_SERVICES = [
    'localMcpScope',
    'localAgentHub',
    'modelPricing',
    'chatUi',
    'localModelQuota',
  ]
  const directAccessRe = new RegExp(`(?<!delete\\s+)\\bctx\\.(${OPTIONAL_SERVICES.join('|')})(?!\\s*(?:===|!==|==|!=|=))\\b`)
  let bareAccessErrors = 0
  for (const pluginName of nonDotsPlugins) {
    const pluginDir = join(pluginsDir, pluginName)
    for (const filePath of walkJsFiles(pluginDir)) {
      const rel = relative(pluginDir, filePath)
      if (rel.startsWith(`test${sep}`) || rel.startsWith(`tests${sep}`) || /\.test\.m?js$/.test(rel)) continue
      const content = readText(filePath)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '""')
      if (directAccessRe.test(content)) {
        bareAccessErrors++
        fail('cordis-utils', `${pluginName}/${rel} reads optional service directly via ctx.<name> instead of ctx.get(...)`)
      }
    }
  }
  if (bareAccessErrors === 0) {
    pass('cordis-utils', 'Zero bare ctx.<optionalService> reads across all 12 non-DOTS plugins')
  }

  // 4. git-safe / .git/config hook/filter neutralization invariants
  const ralphWsPath = join(pluginsDir, 'verified-ralph', 'workspace.js')
  if (!existsSync(ralphWsPath)) {
    fail('git-safe', 'Missing plugins/verified-ralph/workspace.js')
  } else {
    const src = readText(ralphWsPath)
    const required = [
      'core.hooksPath=/dev/null',
      'core.fsmonitor=false',
      'diff.external=',
      'core.pager=cat',
      'credential.helper=',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_NOSYSTEM',
      'resolveRepoSafeGitArgs',
    ]
    const missing = required.filter(tok => !src.includes(tok))
    if (missing.length > 0) {
      fail('git-safe', `verified-ralph/workspace.js missing git-safe invariants: ${missing.join(', ')}`)
    } else {
      pass('git-safe', 'verified-ralph/workspace.js hook/fsmonitor/filter neutralization verified')
    }
  }

  const factorySnapPath = join(pluginsDir, 'agent-factory', 'core', 'workspace', 'snapshot.js')
  if (!existsSync(factorySnapPath)) {
    fail('git-safe', 'Missing plugins/agent-factory/core/workspace/snapshot.js')
  } else {
    const src = readText(factorySnapPath)
    const required = [
      'core.hooksPath',
      'core.fsmonitor',
      'protocol.ext.allow',
      'protocol.file.allow',
      'core.worktree',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_SYSTEM',
      'gitSafetyConfig',
    ]
    const missing = required.filter(tok => !src.includes(tok))
    if (missing.length > 0) {
      fail('git-safe', `agent-factory/core/workspace/snapshot.js missing git-safe invariants: ${missing.join(', ')}`)
    } else {
      pass('git-safe', 'agent-factory/core/workspace/snapshot.js hook/filter/worktree neutralization verified')
    }
  }

  // 5. isolate-tools.js restrictable / tools.guard / localMcpScope invariants
  for (const pluginName of ['verified-ralph', 'agent-factory']) {
    const isoPath = join(pluginsDir, pluginName, 'isolate-tools.js')
    if (!existsSync(isoPath)) {
      fail('isolate-tools', `Missing plugins/${pluginName}/isolate-tools.js`)
      continue
    }
    const src = readText(isoPath)
    const required = [
      'tools.names',
      'restrictable',
      'tools.restrict',
      'tools.guard',
      'cua_run_code',
      'localMcpScope',
      'setAgentPolicy',
      'evaluateToolExecution',
    ]
    const missing = required.filter(tok => !src.includes(tok))
    if (missing.length > 0) {
      fail('isolate-tools', `${pluginName}/isolate-tools.js missing invariants: ${missing.join(', ')}`)
    } else {
      pass('isolate-tools', `${pluginName}/isolate-tools.js restrictable/CUA guard/localMcpScope invariants verified`)
    }
  }

  // 6. event-bus.js & build-client.mjs contract parity
  for (const pluginName of ['agent-factory', 'daily-tasks']) {
    const busPath = join(pluginsDir, pluginName, 'core', 'service', 'event-bus.js')
    if (!existsSync(busPath)) {
      fail('event-bus', `Missing ${pluginName}/core/service/event-bus.js`)
      continue
    }
    const src = readText(busPath)
    if (!src.includes('subscribe(listener)')
      || !src.includes('this.listeners.delete(')
      || !src.includes('try {')
      || !src.includes('clear()')) {
      fail('event-bus', `${pluginName}/core/service/event-bus.js missing subscribe/unsubscribe/error-isolation/clear contract`)
    } else {
      pass('event-bus', `${pluginName}/core/service/event-bus.js contract verified`)
    }
  }

  for (const pluginName of ['agent-factory', 'daily-tasks']) {
    const buildPath = join(pluginsDir, pluginName, 'scripts', 'build-client.mjs')
    if (!existsSync(buildPath)) {
      fail('build-client', `Missing ${pluginName}/scripts/build-client.mjs`)
      continue
    }
    const src = readText(buildPath)
    if (!src.includes('missingInRu')
      || !src.includes('missingInEn')
      || !src.includes('DSH_REMOTE_CLIENT')
      || !src.includes('END_DSH_REMOTE_CLIENT')) {
      fail('build-client', `${pluginName}/scripts/build-client.mjs missing locale parity or DSH_REMOTE_CLIENT marker guard`)
    } else {
      pass('build-client', `${pluginName}/scripts/build-client.mjs locale parity & marker guard verified`)
    }
  }

  // Also check voice-whisper dev/check.mjs enforces locale parity + client.js freshness
  const vwCheckPath = join(pluginsDir, 'voice-whisper', 'dev', 'check.mjs')
  if (existsSync(vwCheckPath)) {
    const src = readText(vwCheckPath)
    if (!src.includes('locale/en.json') || !src.includes('locale/ru.json') || !src.includes('Stale client.js')) {
      fail('build-client', 'voice-whisper/dev/check.mjs missing EN/RU locale parity or client.js freshness check')
    } else {
      pass('build-client', 'voice-whisper/dev/check.mjs locale parity & client.js freshness verified')
    }
  }

  return { ok: failures.length === 0, checks, failures }
}

function main() {
  const result = checkSharedPrimitives(DEFAULT_REPO_ROOT)
  for (const item of result.checks) {
    console.log(`[PASS] ${item.category}: ${item.message}`)
  }
  for (const item of result.failures) {
    console.error(`[FAIL] ${item.category}: ${item.message}`)
  }
  console.log(`${result.ok ? 'PASS' : 'FAIL'}: ${result.checks.length} check(s) passed, ${result.failures.length} failure(s)`)
  process.exitCode = result.ok ? 0 : 1
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invoked) main()
