#!/usr/bin/env node
/**
 * Preflight audit for local DSH profile bundles and the yuzuru-dsh plugin repository.
 *
 * Profile mode intentionally uses the semver copy shipped with the installed DSH app and
 * mirrors DSH's prerelease-permissive compatibility check. Repo mode audits all non-DOTS
 * plugins under plugins/ for manifest, permission, boundary, order, and portability hygiene.
 * No files are changed.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const MAC_EXECUTABLE = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
const MAC_ASAR = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'
const MAC_DSH_ROOT = `${MAC_ASAR}/dsh/node_modules/@deepseek-ai`
const __dirname = dirname(fileURLToPath(import.meta.url))

const DOTS_EXCLUDED_PLUGINS = new Set(['proactive-bots', 'dots-cloud'])

const DOTS_ORDER_ANCHORS = [
  { plugin: 'proactive-bots', surface: 'systemPrompt.section', id: 'local-proactive-bots:prime-guidance', order: 2560 },
  { plugin: 'proactive-bots', surface: 'shell.overlay', id: 'proactive-bots-call-overlay', order: 60 },
  { plugin: 'proactive-bots', surface: 'shell.overlay', id: 'proactive-bots-toast', order: 94 },
  { plugin: 'proactive-bots', surface: 'sidebar.panellist', id: 'proactive-bots', order: 13 },
  { plugin: 'proactive-bots', surface: 'settings.section', id: 'proactive-bots', order: 45 },
]

const DIRTY_FILES_RE = /^(?:tools|test|tests|cinema|gallery|dev)(?:\/|$)|^scripts\/.*\.py$/i

const PERSONAL_PATH_RE = /\/Users\/yuzuru\b/
const PERSONAL_MARKERS = [
  { label: 'siyuan', re: /\bsiyuan\b/i },
  { label: 'ktalk', re: /\bktalk\b/i },
  { label: 'tinvest-prod', re: /\btinvest-prod\b/i },
  { label: 'unidraw', re: /\bunidraw\b/i },
  { label: 'video-evidence', re: /\bvideo-evidence\b/i },
  { label: 'superwhisper', re: /\bsuperwhisper\b/i },
  { label: 'M5 Pro', re: /\bM5 Pro\b/i },
  { label: 'Орбита', re: /Орбита/ },
  { label: 'demo-monthly', re: /\bdemo-monthly\b/i },
]

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function asarRootFromInstallDir(installDir) {
  if (!installDir) return undefined
  const marker = '/app.asar/'
  const index = installDir.indexOf(marker)
  return index === -1 ? undefined : installDir.slice(0, index + '/app.asar'.length)
}

export function loadSemver() {
  try {
    return require('semver')
  } catch {}
  const candidates = [
    process.env.DSH_APP_ASAR && join(process.env.DSH_APP_ASAR, 'node_modules', 'semver'),
    fromRoot(asarRootFromInstallDir(process.env.DSH_INSTALL_DIR)),
    fromRoot(MAC_ASAR),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (existsSync(join(candidate, 'package.json'))) return require(candidate)
    } catch {}
  }
  return undefined
}

function fromRoot(root) {
  return root ? join(root, 'node_modules', 'semver') : undefined
}

function defaultProfileDir() {
  return process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh', 'profiles', 'desktop')
}

function defaultRepoRoot() {
  return resolve(__dirname, '..')
}

function defaultInstallationRoot() {
  if (process.env.DSH_INSTALL_DIR) return dirname(process.env.DSH_INSTALL_DIR)
  return MAC_DSH_ROOT
}

function defaultTargetVersion(installationRoot) {
  const candidates = [
    process.env.DSH_INSTALL_DIR && join(process.env.DSH_INSTALL_DIR, 'package.json'),
    resolve(installationRoot, '..', '..', 'package.json'),
    `${MAC_ASAR}/dsh/package.json`,
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return readJson(candidate).version
    } catch {}
  }
  return undefined
}

export function isExactVersionRange(range, semver) {
  if (typeof range !== 'string') return false
  const normalized = semver.validRange(range)
  return normalized !== null && semver.valid(normalized) !== null
}

function isHostOnlyPeer(depName) {
  return depName.startsWith('@deepseek-ai/') || depName === 'zod' || depName === 'undici'
}

function isPathInside(parentDir, childPath) {
  const rel = relative(parentDir, childPath)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`))
}

function walkFiles(dir, { skipDirs = new Set(), exts = null } = {}, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue
      walkFiles(full, { skipDirs, exts }, out)
    } else if (!exts || exts.has(extname(entry.name))) {
      out.push(full)
    }
  }
  return out
}

function extractBalancedBlock(source, openBraceIndex) {
  let depth = 0
  let quote = null
  let escaped = false
  for (let i = openBraceIndex; i < source.length; i++) {
    const ch = source[i]
    if (quote) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return source.slice(openBraceIndex, i + 1)
    }
  }
  return null
}

function extractSlotOrders(pluginName, filePath, source) {
  const found = []
  const constants = new Map()
  for (const m of source.matchAll(/\b(?:const|let)\s+([A-Z][A-Z0-9_]*)\s*=\s*(-?\d+)\b/g)) {
    constants.set(m[1], Number(m[2]))
  }

  const resolveOrderValue = (block) => {
    const numMatch = block.match(/\border\s*:\s*(-?\d+)\b/)
    if (numMatch) return Number(numMatch[1])
    const constMatch = block.match(/\border\s*:\s*([A-Z][A-Z0-9_]*)\b/)
    if (constMatch && constants.has(constMatch[1])) return constants.get(constMatch[1])
    return null
  }

  for (const m of source.matchAll(/\bslots\.register\(\s*\{/g)) {
    const braceIdx = m.index + m[0].length - 1
    const block = extractBalancedBlock(source, braceIdx)
    if (!block) continue
    const nameMatch = block.match(/\bname\s*:\s*['"](shell\.overlay|sidebar\.panellist|settings\.section)['"]/)
    if (!nameMatch) continue
    const order = resolveOrderValue(block)
    if (order === null) continue
    const idMatch = block.match(/\b(?:id|key)\s*:\s*['"]([^'"]+)['"]/) || block.match(/\b(?:id|key)\s*:\s*([A-Za-z0-9_]+)/)
    found.push({
      plugin: pluginName,
      surface: nameMatch[1],
      id: idMatch ? idMatch[1] : relative(pluginName, filePath),
      order,
      file: filePath,
    })
  }

  for (const m of source.matchAll(/(?:systemPrompt|sp)\.section\(\s*\{/g)) {
    const braceIdx = m.index + m[0].length - 1
    const block = extractBalancedBlock(source, braceIdx)
    if (!block) continue
    const order = resolveOrderValue(block)
    if (order === null) continue
    const nameMatch = block.match(/\bname\s*:\s*['"]([^'"]+)['"]/) || block.match(/\bname\s*:\s*([A-Za-z0-9_]+)/)
    found.push({
      plugin: pluginName,
      surface: 'systemPrompt.section',
      id: nameMatch ? nameMatch[1] : filePath,
      order,
      file: filePath,
    })
  }

  return found
}

export function auditRepo(repoRoot = defaultRepoRoot(), { semver, targetVersion } = {}) {
  const pluginsDir = join(repoRoot, 'plugins')
  const errors = []
  const warnings = []
  const plugins = []
  const orderEntries = [...DOTS_ORDER_ANCHORS]

  const issue = (severity, code, name, message, extra = {}) => {
    const entry = { severity, code, name, message, ...extra }
    if (severity === 'error') errors.push(entry)
    else warnings.push(entry)
  }

  if (!existsSync(pluginsDir)) {
    issue('error', 'missing-plugins-dir', 'repo', `plugins directory not found at ${pluginsDir}`)
    return { repoRoot, pluginsDir, plugins, orderEntries, errors, warnings, ok: false }
  }

  const pluginDirs = readdirSync(pluginsDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !DOTS_EXCLUDED_PLUGINS.has(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'))

  for (const pluginName of pluginDirs) {
    const pluginDir = join(pluginsDir, pluginName)
    const manifestPath = join(pluginDir, 'package.json')
    if (!existsSync(manifestPath)) {
      issue('error', 'missing-manifest', pluginName, `missing package.json at ${manifestPath}`)
      continue
    }

    let manifest
    try {
      manifest = readJson(manifestPath)
    } catch (error) {
      issue('error', 'invalid-manifest', pluginName, `cannot parse package.json: ${error.message}`)
      continue
    }

    // 1. Valid engines.dsh (^0.3.0-rc.1)
    const engine = manifest.engines?.dsh
    if (typeof engine !== 'string' || engine.trim() === '') {
      issue('error', 'missing-engines', pluginName, 'missing engines.dsh (expected ^0.3.0-rc.1)')
    } else if (semver) {
      const validRange = semver.validRange(engine)
      if (validRange === null) {
        issue('error', 'invalid-range', pluginName, `engines.dsh is not a valid SemVer range: ${engine}`, { range: engine })
      } else if (isExactVersionRange(engine, semver)) {
        issue('error', 'exact-pin', pluginName, `engines.dsh pins a single DSH release (${engine}); use ^0.3.0-rc.1`, { range: engine })
      } else if (targetVersion && semver.valid(targetVersion) && !semver.satisfies(targetVersion, engine, { includePrerelease: true })) {
        issue('error', 'incompatible-version', pluginName, `engines.dsh "${engine}" rejects DSH ${targetVersion}`, { range: engine })
      }
    } else if (/^[=~v]?\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(engine.trim()) || !engine.includes('0.3.0')) {
      issue('error', 'invalid-engines', pluginName, `engines.dsh "${engine}" is not a compatible ^0.3.0-rc.1 range`, { range: engine })
    }

    // 2. Zero Host-only peers in dependencies
    for (const depName of Object.keys(manifest.dependencies ?? {}).sort()) {
      if (isHostOnlyPeer(depName)) {
        issue('error', 'host-peer-in-dependencies', pluginName,
          `Host-only peer "${depName}" must be in optional peerDependencies, not dependencies`,
          { dependency: depName })
      }
    }

    // 3. Executable mode on all declared package.json:bin scripts
    if (manifest.bin) {
      const binEntries = typeof manifest.bin === 'string'
        ? [['default', manifest.bin]]
        : Object.entries(manifest.bin)
      for (const [binName, relPath] of binEntries) {
        const binPath = resolve(pluginDir, String(relPath))
        if (!existsSync(binPath)) {
          issue('error', 'missing-bin', pluginName, `declared bin "${binName}" does not exist at ${relPath}`, { bin: relPath })
        } else {
          const mode = statSync(binPath).mode
          if ((mode & 0o111) === 0) {
            issue('error', 'non-executable-bin', pluginName,
              `declared bin "${binName}" (${relPath}) is not executable (expected mode & 0o111 !== 0)`,
              { bin: relPath, mode: mode.toString(8) })
          }
        }
      }
    }

    // 4. Clean package.json:files
    for (const rawEntry of Array.isArray(manifest.files) ? manifest.files : []) {
      const normalized = String(rawEntry).replace(/^\.\//, '').replace(/\/+$/, '')
      if (DIRTY_FILES_RE.test(normalized)) {
        issue('error', 'dirty-files-entry', pluginName,
          `package.json:files includes non-runtime entry "${rawEntry}"`,
          { entry: rawEntry })
      }
    }

    // 5. Zero cross-plugin runtime imports (../<other-plugin>/)
    const jsFiles = walkFiles(pluginDir, {
      skipDirs: new Set(['node_modules', 'assets', 'vendor']),
      exts: new Set(['.js', '.mjs']),
    })
    const seenOrders = new Map()
    for (const filePath of jsFiles) {
      const relFile = relative(pluginDir, filePath)
      const content = readFileSync(filePath, 'utf8')
      const importRe = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g
      for (const match of content.matchAll(importRe)) {
        const specifier = match[1]
        const resolved = resolve(dirname(filePath), specifier)
        if (!isPathInside(pluginDir, resolved) && isPathInside(pluginsDir, resolved)) {
          issue('error', 'cross-plugin-import', pluginName,
            `${relFile} imports sibling plugin path "${specifier}"`,
            { file: relFile, specifier })
        }
      }

      // 6. Collect slot & systemPrompt order registrations (excluding test/dev/tools)
      const topSegment = relFile.split(sep)[0]
      if (!new Set(['test', 'tests', 'tools', 'dev', 'scripts']).has(topSegment)) {
        for (const item of extractSlotOrders(pluginName, relFile, content)) {
          const dedupeKey = `${item.surface}::${item.id}`
          const prev = seenOrders.get(dedupeKey)
          if (prev && prev.order !== item.order) {
            issue('error', 'inconsistent-slot-order', pluginName,
              `${item.surface} "${item.id}" declares conflicting orders ${prev.order} (${prev.file}) and ${item.order} (${item.file})`)
          } else if (!prev) {
            seenOrders.set(dedupeKey, item)
            orderEntries.push(item)
          }
        }
      }
    }

    // 7. Zero hardcoded owner-specific personal paths/markers in runtime/config/UI/locale files
    const runtimeFiles = walkFiles(pluginDir, {
      skipDirs: new Set(['node_modules', 'assets', 'vendor', 'tools', 'test', 'tests']),
      exts: new Set(['.js', '.mjs', '.json', '.yml', '.yaml']),
    })
    for (const filePath of runtimeFiles) {
      const relFile = relative(pluginDir, filePath)
      if (relFile === 'prices.json') continue
      const content = readFileSync(filePath, 'utf8')
      if (PERSONAL_PATH_RE.test(content)) {
        issue('error', 'personal-path', pluginName, `${relFile} contains hardcoded /Users/yuzuru path`, { file: relFile })
      }
      for (const marker of PERSONAL_MARKERS) {
        if (marker.re.test(content)) {
          issue('error', 'personal-marker', pluginName,
            `${relFile} contains owner-specific marker "${marker.label}"`,
            { file: relFile, marker: marker.label })
        }
      }
    }

    // Also ensure even test files do not embed hardcoded /Users/yuzuru paths.
    for (const testDirName of ['test', 'tests']) {
      const testDir = join(pluginDir, testDirName)
      for (const filePath of walkFiles(testDir, { skipDirs: new Set(['node_modules']) })) {
        const relFile = relative(pluginDir, filePath)
        const content = readFileSync(filePath, 'utf8')
        if (PERSONAL_PATH_RE.test(content)) {
          issue('error', 'personal-path', pluginName, `${relFile} contains hardcoded /Users/yuzuru path`, { file: relFile })
        }
      }
    }

    plugins.push({
      name: pluginName,
      packageName: manifest.name,
      version: manifest.version,
      engine: engine ?? null,
    })
  }

  // 8. Verify collision-free order values across all 12 non-DOTS plugins + DOTS anchors
  const bySurfaceOrder = new Map()
  for (const entry of orderEntries) {
    const key = `${entry.surface}::${entry.order}`
    if (!bySurfaceOrder.has(key)) bySurfaceOrder.set(key, [])
    bySurfaceOrder.get(key).push(entry)
  }
  for (const entries of bySurfaceOrder.values()) {
    if (entries.length <= 1) continue
    const summary = entries.map(e => `${e.plugin}/${e.id}`).join(', ')
    issue('error', 'order-collision', entries[0].surface,
      `duplicate ${entries[0].surface} order=${entries[0].order} across [${summary}]`,
      { surface: entries[0].surface, order: entries[0].order, entries })
  }

  return {
    repoRoot,
    pluginsDir,
    plugins,
    orderEntries,
    errors,
    warnings,
    ok: errors.length === 0,
  }
}

export function auditProfile({
  profileDir = defaultProfileDir(),
  targetVersion,
  installationRoot = defaultInstallationRoot(),
  semver,
} = {}) {
  if (!semver) throw new Error('auditProfile requires the semver module')
  if (!semver.valid(targetVersion)) throw new Error(`invalid target DSH version: ${targetVersion}`)
  const manifestPath = join(profileDir, 'package.json')
  const profile = readJson(manifestPath)
  const bundles = profile?.dsh?.profile?.bundles ?? []
  const dependencies = profile?.dependencies ?? {}
  const errors = []
  const warnings = []
  const records = []
  const issue = (severity, code, name, message, extra = {}) => {
    const entry = { severity, code, name, message, ...extra }
    if (severity === 'error') errors.push(entry)
    else warnings.push(entry)
  }

  for (const name of Object.keys(dependencies).sort()) {
    const manifestFile = join(profileDir, 'node_modules', ...name.split('/'), 'package.json')
    if (!existsSync(manifestFile)) {
      issue('error', 'missing-package', name, `package manifest is unreadable at ${manifestFile}`)
      continue
    }
    let manifest
    try {
      manifest = readJson(manifestFile)
    } catch (error) {
      issue('error', 'invalid-manifest', name, `cannot parse package.json: ${error.message}`)
      continue
    }
    if (manifest.name !== name) {
      issue('error', 'name-mismatch', name, `installed package declares ${manifest.name}`)
    }
    const engine = manifest.engines?.dsh
    let accepted = null
    if (typeof engine !== 'string' || engine.trim() === '') {
      issue('warning', 'missing-engines', name, 'no engines.dsh declared; DSH applies no version restriction')
    } else {
      const validRange = semver.validRange(engine)
      if (validRange === null) {
        issue('error', 'invalid-range', name, `engines.dsh is not a valid SemVer range: ${engine}`, { range: engine })
      } else {
        const pinned = isExactVersionRange(engine, semver)
        accepted = semver.satisfies(targetVersion, engine, { includePrerelease: true })
        const acceptedByDefault = semver.satisfies(targetVersion, engine)
        if (!accepted && !pinned) {
          issue('error', 'incompatible-version', name,
            `engines.dsh "${engine}" rejects DSH ${targetVersion}`, { range: engine })
        }
        if (pinned) {
          issue('error', 'exact-pin', name,
            `engines.dsh pins one DSH release (${engine}); use a compatible range`, { range: engine })
        }
        if (accepted && !acceptedByDefault) {
          issue('warning', 'prerelease-mismatch', name,
            `engines.dsh "${engine}" accepts ${targetVersion} only because DSH matches prereleases permissively; make the upper bound explicit`,
            { range: engine })
        }
      }
    }
    if (manifest.engines?.dsh === undefined) {
      const dshPeers = Object.entries(manifest.peerDependencies ?? {})
        .filter(([peer]) => peer === '@deepseek-ai/dsh' || peer.startsWith('@deepseek-ai/dsh-'))
      for (const [peer, range] of dshPeers) {
        if (!semver.validRange(range) || !semver.satisfies(targetVersion, range, { includePrerelease: true })) {
          issue('error', 'incompatible-peer', name,
            `${peer} "${range}" rejects DSH ${targetVersion}`, { peer, range })
        }
      }
    }
    records.push({
      name,
      version: manifest.version,
      engine: engine ?? null,
      target: targetVersion,
      accepted,
      selected: bundles.includes(name),
    })
  }

  for (const name of bundles) {
    if (!name.startsWith('@deepseek-ai/') || Object.hasOwn(dependencies, name)) continue
    const packageDir = join(installationRoot, name.slice('@deepseek-ai/'.length))
    if (!existsSync(join(packageDir, 'package.json'))) {
      issue('error', 'retired-official-bundle', name,
        `selected bundle is not supplied by the target DSH installation at ${packageDir}`)
    }
  }

  return {
    profileDir,
    targetVersion,
    installationRoot,
    bundles,
    records,
    errors,
    warnings,
    ok: errors.length === 0,
  }
}

function usage() {
  return `Usage: dsh-upgrade-audit [options]

Options:
  --profile <dir>          DSH profile directory (default: $DSH_PROFILE_DIR)
  --repo [dir]             audit yuzuru-dsh repository plugins (default: repo root)
  --all                    audit both the repository and the target profile
  --target <version>       target DSH version (default: installed DSH version)
  --installation-root <d>  directory containing @deepseek-ai package folders
  --json                   print the full result as JSON
  -h, --help               show this help

Run directly with Node: when semver is not resolvable, the script re-executes
itself with the installed Electron runtime in Node mode. No files are changed.`
}

function parseCli(argv) {
  const options = { json: false, all: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--all') options.all = true
    else if (arg === '--repo') {
      const next = argv[index + 1]
      if (next && !next.startsWith('-')) options.repo = argv[++index]
      else options.repo = defaultRepoRoot()
    } else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--profile' || arg === '--target' || arg === '--installation-root') {
      if (index + 1 >= argv.length) throw new Error(`${arg} requires a value`)
      options[arg.slice(2).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = argv[++index]
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return options
}

function printProfileReport(result) {
  console.log(`DSH upgrade audit: target ${result.targetVersion}`)
  console.log(`profile: ${result.profileDir}`)
  console.log(`installation: ${result.installationRoot}`)
  for (const record of result.records) {
    const state = record.accepted === true ? 'ok' : record.accepted === false ? 'FAIL' : 'advisory'
    console.log(`  ${state.padEnd(8)} ${record.name}@${record.version ?? '?'} engines.dsh=${record.engine ?? '—'}`)
  }
  for (const warning of result.warnings) console.log(`[WARN] ${warning.name}: ${warning.code}: ${warning.message}`)
  for (const error of result.errors) console.log(`[ERROR] ${error.name}: ${error.code}: ${error.message}`)
  console.log(`${result.ok ? 'PASS' : 'FAIL'}: ${result.errors.length} error(s), ${result.warnings.length} warning(s)`)
}

function printRepoReport(result) {
  console.log(`DSH repo audit: ${result.repoRoot}`)
  console.log(`plugins audited: ${result.plugins.length} (DOTS excluded: proactive-bots, dots-cloud)`)
  for (const plugin of result.plugins) {
    console.log(`  ok       ${plugin.packageName}@${plugin.version ?? '?'} engines.dsh=${plugin.engine ?? '—'}`)
  }
  for (const warning of result.warnings) console.log(`[WARN] ${warning.name}: ${warning.code}: ${warning.message}`)
  for (const error of result.errors) console.log(`[ERROR] ${error.name}: ${error.code}: ${error.message}`)
  console.log(`${result.ok ? 'PASS' : 'FAIL'}: ${result.errors.length} error(s), ${result.warnings.length} warning(s)`)
}

async function main() {
  let options
  try {
    options = parseCli(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    console.error(usage())
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(usage())
    return
  }

  const runRepo = Boolean(options.repo || options.all)
  const runProfile = Boolean(options.profile || options.all || !options.repo)

  let semver = loadSemver()
  if (!semver && process.versions.electron === undefined) {
    const executable = process.env.DSH_NODE_EXECUTABLE || MAC_EXECUTABLE
    if (existsSync(executable)) {
      const child = spawnSync(executable, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
        stdio: 'inherit',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      })
      if (child.error) throw child.error
      process.exitCode = child.status ?? 1
      return
    }
  }

  if (runProfile && !semver) {
    console.error('Cannot resolve semver. Run this script with the installed Electron runtime (ELECTRON_RUN_AS_NODE=1) or set DSH_APP_ASAR.')
    process.exitCode = 2
    return
  }

  const installationRoot = options.installationRoot ? resolve(options.installationRoot) : defaultInstallationRoot()
  const targetVersion = options.target || defaultTargetVersion(installationRoot)
  if (runProfile && !targetVersion) {
    console.error('Cannot determine target DSH version; pass --target <version>.')
    process.exitCode = 2
    return
  }

  const repoResult = runRepo
    ? auditRepo(resolve(options.repo || defaultRepoRoot()), { semver, targetVersion })
    : null
  const profileResult = runProfile
    ? auditProfile({
        profileDir: options.profile ? resolve(options.profile) : defaultProfileDir(),
        targetVersion,
        installationRoot,
        semver,
      })
    : null

  const ok = (repoResult ? repoResult.ok : true) && (profileResult ? profileResult.ok : true)
  if (options.json) {
    if (repoResult && profileResult) {
      console.log(JSON.stringify({ repo: repoResult, profile: profileResult, ok }, null, 2))
    } else {
      console.log(JSON.stringify(repoResult || profileResult, null, 2))
    }
  } else {
    if (repoResult) printRepoReport(repoResult)
    if (profileResult) printProfileReport(profileResult)
  }
  process.exitCode = ok ? 0 : 1
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invoked) {
  main().catch((error) => {
    console.error(error.stack || error.message)
    process.exitCode = 2
  })
}
