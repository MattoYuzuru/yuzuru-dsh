#!/usr/bin/env node
/**
 * macOS launchd installer & plist renderer for the Mac Laptop Bridge (`scripts/install-mac-bridge.mjs`).
 *
 * Security invariants:
 *  - ZERO plaintext secrets in rendered `.plist` files!
 *  - `mac-bridge.js` auto-loads auth tokens from `~/.dsh/dots-bridge-auth.json` (`0o600`, referenced by path only).
 *  - Control HTTP API binds strictly to loopback (`127.0.0.1:3849` by default).
 *  - Plists are generated dynamically from the installing user's paths and CLI/env values;
 *    no personal labels, paths, hostnames or static plist files are shipped.
 *
 * Usage:
 *   node scripts/install-mac-bridge.mjs --dry-run [--json]
 *   node scripts/install-mac-bridge.mjs --install [--no-load] [--telegram-forward]
 *   node scripts/install-mac-bridge.mjs --uninstall
 */

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_LABEL_PREFIX = 'com.dshdots'
export const BRIDGE_LABEL = `${DEFAULT_LABEL_PREFIX}.bridge`
export const MIDNIGHT_LABEL = `${DEFAULT_LABEL_PREFIX}.sync-midnight`

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_REPO_DIR = path.resolve(__dirname, '..')

const FORBIDDEN_PLIST_SECRET_PATTERNS = [
  /DSH_DOTS_AUTH_TOKEN/,
  /DSH_DOTS_HMAC_SECRET/,
  /_API_KEY/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\bsk-[A-Za-z0-9_-]{12,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]

function xmlEscape(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function defaultNodeId() {
  const raw = String(os.hostname() || 'mac-bridge').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  return raw || 'mac-bridge'
}

function defaultTimezone() {
  try {
    return process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function resolveDefaultNodePath() {
  const execReal = process.execPath && fs.existsSync(process.execPath)
    ? fs.realpathSync(process.execPath)
    : null
  for (const stable of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
    if (fs.existsSync(stable)) {
      if (!execReal) return stable
      try {
        if (fs.realpathSync(stable) === execReal) return stable
      } catch {}
    }
  }
  if (process.execPath && path.isAbsolute(process.execPath) && fs.existsSync(process.execPath)) {
    return process.execPath
  }
  return '/opt/homebrew/bin/node'
}

function buildPathEnv(nodePath) {
  const dirs = [
    path.dirname(nodePath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ]
  return [...new Set(dirs.filter(Boolean))].join(':')
}

function validatePort(value, fallback, name) {
  const num = value === undefined || value === null || value === '' ? fallback : Number(value)
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid ${name}: ${value}`)
  }
  return num
}

function normalizeLabelPrefix(raw) {
  const prefix = String(raw || DEFAULT_LABEL_PREFIX).trim()
  if (!/^[A-Za-z0-9.-]{1,80}$/.test(prefix)) {
    throw new Error('Invalid label prefix: use letters, digits, dots and hyphens')
  }
  return prefix
}

export function resolveInstallOptions(opts = {}) {
  const env = opts.env || process.env
  const homeDir = path.resolve(opts.homeDir || os.homedir())
  const repoDir = path.resolve(opts.repoDir || DEFAULT_REPO_DIR)
  const nodePath = path.resolve(opts.nodePath || resolveDefaultNodePath())
  const bridgeScriptPath = path.join(repoDir, 'bridge', 'mac-bridge.js')
  const logsDir = path.resolve(opts.logsDir || path.join(homeDir, 'Library', 'Logs'))
  const launchAgentsDir = path.resolve(opts.launchAgentsDir || path.join(homeDir, 'Library', 'LaunchAgents'))
  const authFile = path.resolve(opts.authFile || env.DSH_DOTS_AUTH_FILE || path.join(homeDir, '.dsh', 'dots-bridge-auth.json'))
  const dataDir = path.resolve(opts.dataDir || path.join(homeDir, '.local', 'share', 'dsh-dots-bridge'))
  const httpPort = validatePort(opts.httpPort, 3849, 'httpPort')
  const sshLocalPort = validatePort(opts.sshLocalPort, 13840, 'sshLocalPort')
  const sshRemotePort = validatePort(opts.sshRemotePort, 3840, 'sshRemotePort')
  const labelPrefix = normalizeLabelPrefix(opts.labelPrefix || env.DSH_DOTS_LABEL_PREFIX || DEFAULT_LABEL_PREFIX)
  const bridgeLabel = opts.bridgeLabel || `${labelPrefix}.bridge`
  const midnightLabel = opts.midnightLabel || `${labelPrefix}.sync-midnight`

  const cloudUrlRaw = String(opts.cloudUrl || env.DSH_DOTS_CLOUD_URL || 'http://127.0.0.1:3840').trim()
  let cloudUrl
  try {
    const parsed = new URL(cloudUrlRaw)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('bad scheme')
    if (parsed.username || parsed.password) throw new Error('userinfo not allowed')
    cloudUrl = parsed.toString().replace(/\/+$/, '')
  } catch {
    throw new Error(`Invalid cloudUrl: ${cloudUrlRaw}`)
  }

  const sshHostRaw = opts.sshHost !== undefined ? opts.sshHost : (env.DSH_DOTS_SSH_HOST ?? '')
  const sshHost = String(sshHostRaw || '').trim()
  if (sshHost && sshHost.startsWith('-')) {
    throw new Error('Invalid sshHost: must not start with "-"')
  }

  let fsRoots = []
  const rawRoots = opts.fsRoots !== undefined ? opts.fsRoots : (env.DSH_DOTS_FS_ROOTS || '')
  if (Array.isArray(rawRoots)) fsRoots = rawRoots.map(String).map(s => s.trim()).filter(Boolean)
  else fsRoots = String(rawRoots || '').split(path.delimiter).map(s => s.trim()).filter(Boolean)

  const nodeIdRaw = String(opts.nodeId || env.DSH_DOTS_NODE_ID || defaultNodeId()).trim()
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(nodeIdRaw)) {
    throw new Error('Invalid nodeId: use 1-64 letters, digits, dots, underscores or hyphens')
  }

  return {
    homeDir,
    repoDir,
    nodePath,
    bridgeScriptPath,
    logsDir,
    launchAgentsDir,
    bridgeLogPath: path.join(logsDir, 'dsh-dots-bridge.log'),
    midnightLogPath: path.join(logsDir, 'dsh-dots-sync-midnight.log'),
    bridgeLabel,
    midnightLabel,
    bridgePlistPath: path.join(launchAgentsDir, `${bridgeLabel}.plist`),
    midnightPlistPath: path.join(launchAgentsDir, `${midnightLabel}.plist`),
    authFile,
    dataDir,
    nodeId: nodeIdRaw,
    cloudUrl,
    sshHost,
    sshLocalPort,
    sshRemotePort,
    httpPort,
    fsRoots,
    telegramForward: Boolean(opts.telegramForward),
    timezone: String(opts.timezone || env.TZ || defaultTimezone()),
  }
}

export function assertPlistContainsNoSecrets(xmlText) {
  const s = String(xmlText || '')
  for (const pat of FORBIDDEN_PLIST_SECRET_PATTERNS) {
    if (pat.test(s)) {
      throw new Error(`Refusing to emit plist matching forbidden secret pattern: ${pat.source}`)
    }
  }
  return true
}

export function renderBridgePlist(rawOpts = {}) {
  const cfg = rawOpts.bridgeScriptPath && rawOpts.bridgeLabel && rawOpts.nodePath
    ? rawOpts
    : resolveInstallOptions(rawOpts)
  const optionalEnv = []
  if (cfg.sshHost) {
    optionalEnv.push(`    <key>DSH_DOTS_SSH_HOST</key>
    <string>${xmlEscape(cfg.sshHost)}</string>`)
  }
  if (Array.isArray(cfg.fsRoots) && cfg.fsRoots.length > 0) {
    optionalEnv.push(`    <key>DSH_DOTS_FS_ROOTS</key>
    <string>${xmlEscape(cfg.fsRoots.join(path.delimiter))}</string>`)
  }
  const optionalEnvXml = optionalEnv.length > 0 ? `${optionalEnv.join('\n')}\n` : ''
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(cfg.bridgeLabel)}</string>

  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(cfg.nodePath)}</string>
    <string>${xmlEscape(cfg.bridgeScriptPath)}</string>
  </array>

  <key>WorkingDirectory</key>
  <string>${xmlEscape(cfg.repoDir)}</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(buildPathEnv(cfg.nodePath))}</string>
    <key>HOME</key>
    <string>${xmlEscape(cfg.homeDir)}</string>
    <key>DSH_DOTS_NODE_ID</key>
    <string>${xmlEscape(cfg.nodeId)}</string>
    <key>DSH_DOTS_CLOUD_URL</key>
    <string>${xmlEscape(cfg.cloudUrl)}</string>
${optionalEnvXml}    <key>DSH_DOTS_SSH_LOCAL_PORT</key>
    <string>${xmlEscape(String(cfg.sshLocalPort))}</string>
    <key>DSH_DOTS_SSH_REMOTE_PORT</key>
    <string>${xmlEscape(String(cfg.sshRemotePort ?? 3840))}</string>
    <key>DSH_DOTS_BRIDGE_HTTP_PORT</key>
    <string>${xmlEscape(String(cfg.httpPort))}</string>
    <key>DSH_DOTS_BRIDGE_DATA_DIR</key>
    <string>${xmlEscape(cfg.dataDir)}</string>
    <key>DSH_DOTS_AUTH_FILE</key>
    <string>${xmlEscape(cfg.authFile)}</string>
    <key>DSH_DOTS_TELEGRAM_FORWARD</key>
    <string>${cfg.telegramForward ? 'true' : 'false'}</string>
    <key>TZ</key>
    <string>${xmlEscape(cfg.timezone)}</string>
  </dict>

  <key>RunAtLoad</key>
  <true/>

  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
    <key>NetworkState</key>
    <true/>
  </dict>

  <key>ThrottleInterval</key>
  <integer>10</integer>

  <key>ExitTimeOut</key>
  <integer>5</integer>

  <key>StandardOutPath</key>
  <string>${xmlEscape(cfg.bridgeLogPath)}</string>

  <key>StandardErrorPath</key>
  <string>${xmlEscape(cfg.bridgeLogPath)}</string>
</dict>
</plist>
`
  assertPlistContainsNoSecrets(xml)
  return xml
}

export function renderMidnightSyncPlist(rawOpts = {}) {
  const cfg = rawOpts.bridgeScriptPath && rawOpts.midnightLabel && rawOpts.nodePath
    ? rawOpts
    : resolveInstallOptions(rawOpts)
  const syncUrl = `http://127.0.0.1:${cfg.httpPort}/sync`
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(cfg.midnightLabel)}</string>

  <!-- Fires at 00:00 local time; if Mac is asleep at 00:00, macOS launchd runs it immediately on next wake! -->
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>0</integer>
    <key>Minute</key>
    <integer>0</integer>
  </dict>

  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/curl</string>
    <string>-fsS</string>
    <string>-X</string>
    <string>POST</string>
    <string>${xmlEscape(syncUrl)}</string>
  </array>

  <key>StandardOutPath</key>
  <string>${xmlEscape(cfg.midnightLogPath)}</string>

  <key>StandardErrorPath</key>
  <string>${xmlEscape(cfg.midnightLogPath)}</string>
</dict>
</plist>
`
  assertPlistContainsNoSecrets(xml)
  return xml
}

export function validatePlistXml(xmlText, label = 'plist') {
  if (process.platform !== 'darwin') {
    return { ok: true, skipped: true, output: 'plutil check skipped on non-macOS platform' }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dots-plutil-'))
  const tmpFile = path.join(tmpDir, `${label.replace(/[^A-Za-z0-9._-]/g, '_')}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.plist`)
  try {
    fs.writeFileSync(tmpFile, xmlText, { encoding: 'utf8', mode: 0o600 })
    const out = execFileSync('/usr/bin/plutil', ['-lint', tmpFile], { encoding: 'utf8' }).trim()
    return { ok: true, skipped: false, output: out }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }
}

function writeFileAtomic(targetPath, content, mode = 0o644) {
  const dir = path.dirname(targetPath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`)
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    fs.chmodSync(tmpPath, mode)
    fs.renameSync(tmpPath, targetPath)
  } catch (err) {
    try { fs.unlinkSync(tmpPath) } catch {}
    throw err
  }
}

function launchctlSafe(args) {
  try {
    execFileSync('/bin/launchctl', args, { stdio: 'pipe', encoding: 'utf8' })
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err?.stderr?.toString?.() || err?.message || String(err) }
  }
}

export function installMacBridge(opts = {}) {
  const cfg = resolveInstallOptions(opts)
  const dryRun = opts.dryRun !== false && !opts.install
  const load = opts.load !== false

  const bridgePlistXml = renderBridgePlist(cfg)
  const midnightPlistXml = renderMidnightSyncPlist(cfg)

  const bridgeLint = validatePlistXml(bridgePlistXml, cfg.bridgeLabel)
  const midnightLint = validatePlistXml(midnightPlistXml, cfg.midnightLabel)

  if (dryRun) {
    return {
      ok: true,
      mode: 'dry-run',
      config: cfg,
      validation: {
        bridge: bridgeLint,
        midnight: midnightLint,
      },
      plists: {
        [cfg.bridgeLabel]: bridgePlistXml,
        [cfg.midnightLabel]: midnightPlistXml,
      },
    }
  }

  fs.mkdirSync(cfg.logsDir, { recursive: true })
  fs.mkdirSync(cfg.launchAgentsDir, { recursive: true })
  fs.mkdirSync(cfg.dataDir, { recursive: true })

  writeFileAtomic(cfg.bridgePlistPath, bridgePlistXml, 0o644)
  writeFileAtomic(cfg.midnightPlistPath, midnightPlistXml, 0o644)

  const launchResults = {}
  if (load && process.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501
    const domain = `gui/${uid}`
    for (const [label, plistPath] of [
      [cfg.bridgeLabel, cfg.bridgePlistPath],
      [cfg.midnightLabel, cfg.midnightPlistPath],
    ]) {
      launchctlSafe(['bootout', `${domain}/${label}`])
      const boot = launchctlSafe(['bootstrap', domain, plistPath])
      if (!boot.ok) {
        throw new Error(`launchctl bootstrap failed for ${label}: ${boot.error}`)
      }
      launchctlSafe(['kickstart', '-k', `${domain}/${label}`])
      launchResults[label] = 'loaded'
    }
  }

  return {
    ok: true,
    mode: 'install',
    config: cfg,
    written: [cfg.bridgePlistPath, cfg.midnightPlistPath],
    validation: {
      bridge: bridgeLint,
      midnight: midnightLint,
    },
    launchResults,
  }
}

export function uninstallMacBridge(opts = {}) {
  const cfg = resolveInstallOptions(opts)
  const removed = []
  if (process.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501
    const domain = `gui/${uid}`
    launchctlSafe(['bootout', `${domain}/${cfg.bridgeLabel}`])
    launchctlSafe(['bootout', `${domain}/${cfg.midnightLabel}`])
  }
  for (const p of [cfg.bridgePlistPath, cfg.midnightPlistPath]) {
    if (fs.existsSync(p)) {
      fs.unlinkSync(p)
      removed.push(p)
    }
  }
  return { ok: true, mode: 'uninstall', removed }
}

function main() {
  const args = process.argv.slice(2)
  const getArg = (flag, fallback = undefined) => {
    const idx = args.indexOf(flag)
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
  }
  const hasFlag = flag => args.includes(flag)

  if (hasFlag('--uninstall')) {
    const res = uninstallMacBridge({
      homeDir: getArg('--home-dir'),
      launchAgentsDir: getArg('--launch-agents-dir'),
      labelPrefix: getArg('--label-prefix'),
      nodePath: getArg('--node-path'),
      repoDir: getArg('--repo-dir'),
      logsDir: getArg('--logs-dir'),
      authFile: getArg('--auth-file'),
      dataDir: getArg('--data-dir'),
    })
    console.log(JSON.stringify(res, null, 2))
    return
  }

  const doInstall = hasFlag('--install') && !hasFlag('--dry-run')
  const asJson = hasFlag('--json')
  const res = installMacBridge({
    dryRun: !doInstall,
    install: doInstall,
    load: !hasFlag('--no-load'),
    nodePath: getArg('--node-path'),
    repoDir: getArg('--repo-dir'),
    homeDir: getArg('--home-dir'),
    logsDir: getArg('--logs-dir'),
    launchAgentsDir: getArg('--launch-agents-dir'),
    authFile: getArg('--auth-file'),
    dataDir: getArg('--data-dir'),
    nodeId: getArg('--node-id'),
    cloudUrl: getArg('--cloud-url'),
    sshHost: getArg('--ssh-host'),
    sshLocalPort: getArg('--ssh-local-port'),
    sshRemotePort: getArg('--ssh-remote-port'),
    httpPort: getArg('--http-port'),
    timezone: getArg('--timezone'),
    fsRoots: getArg('--fs-roots'),
    labelPrefix: getArg('--label-prefix'),
    telegramForward: hasFlag('--telegram-forward'),
  })

  if (asJson || doInstall) {
    const output = doInstall
      ? res
      : {
          ok: res.ok,
          mode: res.mode,
          config: res.config,
          validation: res.validation,
          plists: res.plists,
        }
    console.log(JSON.stringify(output, null, 2))
    return
  }

  console.log('[install-mac-bridge] DRY RUN (zero files written, plutil validated, zero secrets in plists)')
  console.log(`  nodePath:          ${res.config.nodePath}`)
  console.log(`  repoDir:           ${res.config.repoDir}`)
  console.log(`  bridgeLogPath:     ${res.config.bridgeLogPath}`)
  console.log(`  authFile (path):   ${res.config.authFile}`)
  console.log(`  controlApi:        http://127.0.0.1:${res.config.httpPort}`)
  console.log(`  cloudUrl:          ${res.config.cloudUrl}`)
  console.log(`  bridgePlistTarget: ${res.config.bridgePlistPath} (${res.validation.bridge.output})`)
  console.log(`  syncPlistTarget:   ${res.config.midnightPlistPath} (${res.validation.midnight.output})`)
  console.log('')
  console.log(`--- ${res.config.bridgeLabel}.plist ---`)
  console.log(res.plists[res.config.bridgeLabel])
  console.log(`--- ${res.config.midnightLabel}.plist ---`)
  console.log(res.plists[res.config.midnightLabel])
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename)
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename)
  }
}
if (isMainModule()) {
  try {
    main()
  } catch (err) {
    console.error('[install-mac-bridge] FAILED:', err?.message || err)
    process.exit(1)
  }
}
