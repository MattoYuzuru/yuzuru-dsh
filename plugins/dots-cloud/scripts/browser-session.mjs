#!/usr/bin/env node
/** Operator-only launcher. No input from a Dot or the daemon selects an executable, profile path or flags. */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { isIPv4 } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveSafePublicUrl } from '../src/ssrf-guard.js'
import { containsBankCardPan, containsPrivateKeyMaterial, RedactionEngine } from '../src/vault.js'

const profileName = /^[a-z][a-z0-9-]{0,30}$/
const redactor = new RedactionEngine()
const missing = 'Check the private sessions file, its parent directory and the selected profile.'
const invalid = 'Invalid session. Check the exact HTTPS URL, Dot ID, profile, port and account marker.'
const busy = 'Profile busy. Fully close the other browser or check the launcher lock.'
const failed = 'Browser failed to start or exited unexpectedly. Check the desktop, sandbox and profile.'
class SetupError extends Error {}
function requireSetup(ok, message = invalid) {
  if (!ok) throw new SetupError(message)
}

// Match the authenticated reader: canonical public DNS hostname, no credentials,
// tokens, query, fragments, nonstandard ports or indirect login endpoints.
function exactUrl(raw) {
  requireSetup(typeof raw === 'string' && raw.length <= 1024 && !/[?#\\\s\p{Cc}]/u.test(raw))
  let target, decoded
  try { target = new URL(raw); decoded = decodeURIComponent(raw) } catch { throw new SetupError(invalid) }
  requireSetup(target.href === raw && target.protocol === 'https:' && !target.port && !target.username && !target.password
    && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(target.hostname)
    && !/[\p{Cc}\p{Cf}\\?#]|%[a-f0-9]{2}/iu.test(decoded)
    && !/[a-z0-9_-]{32,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i.test(decodeURIComponent(target.pathname))
    && !/\/(?:auth|session|token|password|credential|secret|api[_-]?key|oauth|login)(?:[\/=;]|$)/i.test(decoded)
    && redactor.redactString(raw) === raw && redactor.redactString(decoded) === decoded
    && !containsPrivateKeyMaterial(decoded) && !containsBankCardPan(decoded))
  return target
}

function selectSession(rows, name) {
  requireSetup(Array.isArray(rows) && rows.length > 0 && rows.length <= 64)
  const profiles = new Map(), ports = new Map(), routes = new Set()
  for (const row of rows) {
    requireSetup(row && Object.keys(row).every(k => ['botId', 'url', 'profile', 'port', 'accountMarker', 'controls'].includes(k)))
    const { botId, profile, port, accountMarker, controls = [] } = row
    requireSetup(Array.isArray(controls) && controls.length <= 8)
    const seen = new Set()
    for (const control of controls) {
      requireSetup(control && Object.keys(control).length === 2 && ['click', 'fill'].includes(control.action)
        && typeof control.label === 'string' && control.label.length > 0 && control.label.length <= 120
        && control.label.trim() === control.label && !/[\p{Cc}\p{Cf}]/u.test(control.label))
      const key = JSON.stringify([control.action, control.label])
      requireSetup(!seen.has(key))
      seen.add(key)
    }
    requireSetup(typeof botId === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(botId)
      && typeof profile === 'string' && profileName.test(profile)
      && Number.isInteger(port) && port >= 1024 && port <= 65535
      && typeof accountMarker === 'string' && accountMarker.length >= 3 && accountMarker.length <= 120
      && accountMarker.trim() === accountMarker && !/[\p{Cc}\p{Cf}]/u.test(accountMarker))
    const target = exactUrl(row.url)
    const previous = profiles.get(profile)
    const route = JSON.stringify([botId, row.url])
    requireSetup(!routes.has(route) && (!ports.has(port) || ports.get(port) === profile)
      && (!previous || (previous.botId === botId && previous.port === port
        && previous.accountMarker === accountMarker && previous.origin === target.origin)))
    routes.add(route)
    ports.set(port, profile)
    if (!previous) profiles.set(profile, { ...row, origin: target.origin })
  }
  requireSetup(profiles.has(name), missing)
  return profiles.get(name)
}

function privateDirectory(io, dir, uid) {
  const stat = io.lstatSync(dir)
  requireSetup(stat.isDirectory() && stat.uid === uid && (stat.mode & 0o7777) === 0o700 && io.realpathSync(dir) === dir, missing)
}

function configuration(io, file, name, uid) {
  requireSetup(typeof file === 'string' && path.isAbsolute(file) && path.resolve(file) === file, missing)
  const base = io.realpathSync(path.dirname(file))
  privateDirectory(io, base, uid)
  const fd = io.openSync(path.join(base, path.basename(file)), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = io.fstatSync(fd)
    requireSetup(stat.isFile() && stat.nlink === 1 && stat.uid === uid && (stat.mode & 0o7777) === 0o600 && stat.size <= 65536, missing)
    const doc = JSON.parse(io.readFileSync(fd, 'utf8'))
    const session = selectSession(doc?.sessions, name)
    return { session, directory: path.join(base, 'dots-browser-' + session.profile) }
  } finally { io.closeSync(fd) }
}

// Launch the packaged ELF directly. Shell wrappers can append options from
// operator-managed environment files, invalidating the daemon's exact checks.
function installedBrowser(io) {
  for (const executable of ['/opt/google/chrome/chrome', '/usr/lib/chromium/chromium']) {
    try {
      let candidate = executable
      for (;;) {
        const stat = io.lstatSync(candidate)
        requireSetup(stat.uid === 0 && !(stat.mode & 0o022)
          && (candidate === executable ? stat.isFile() : stat.isDirectory()))
        if (candidate === '/') break
        candidate = path.dirname(candidate)
      }
      io.accessSync(executable, fs.constants.X_OK)
      return executable
    } catch { /* try the next system installation */ }
  }
  throw new SetupError('Install system-wide Google Chrome or Chromium on this Linux host.')
}

function launchOptions(mode, policy, host, ip, env, uid) {
  const { directory, session } = policy
  const isolated = { HOME: directory, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }
  const args = [
    '--user-data-dir=' + directory, '--no-first-run', '--no-default-browser-check',
    '--disable-sync', '--disable-background-networking', '--disable-background-mode',
    '--disable-extensions', '--no-proxy-server', '--disable-quic',
  ]
  if (mode === 'serve') {
    args.push('--headless=new', '--enable-automation', '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=' + session.port, '--host-resolver-rules=MAP ' + host + ' ' + ip + ', MAP * ~NOTFOUND',
      'about:blank')
  } else {
    if (/^wayland-\d{1,5}$/.test(env.WAYLAND_DISPLAY || '')) {
      isolated.XDG_RUNTIME_DIR = '/run/user/' + uid
      isolated.WAYLAND_DISPLAY = env.WAYLAND_DISPLAY
      args.push('--ozone-platform=wayland')
    } else {
      requireSetup(/^:\d{1,5}(?:\.\d{1,2})?$/.test(env.DISPLAY || ''),
        'Use a private local Wayland or X11 desktop for sign-in.')
      isolated.DISPLAY = env.DISPLAY
      args.push('--ozone-platform=x11')
    }
    // Interactive sign-in may need a separate identity provider. No debug endpoint.
    args.push('--host-resolver-rules=MAP ' + host + ' ' + ip, session.url)
  }
  return { args, options: { shell: false, detached: false, stdio: 'ignore', cwd: directory, env: isolated } }
}

async function supervise(spawnImpl, signals, executable, { args, options }) {
  const child = spawnImpl(executable, args, options)
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    try { child.kill('SIGTERM') } catch { /* the close event owns cleanup */ }
  }
  const watched = ['SIGHUP', 'SIGINT', 'SIGTERM']
  for (const signal of watched) signals.on(signal, stop)
  try {
    await new Promise((resolve, reject) => {
      child.once('error', () => reject(new SetupError(failed)))
      child.once('close', code => (code === 0 || stopping) ? resolve() : reject(new SetupError(failed)))
    })
  } finally {
    for (const signal of watched) signals.off(signal, stop)
  }
}

async function start(argv, { env, uid, platform, io, spawnImpl, signals, dnsLookup }) {
  const [mode, name] = argv
  requireSetup(argv.length === 2 && ['signin', 'serve'].includes(mode) && profileName.test(name),
    'Usage: node scripts/browser-session.mjs signin|serve PROFILE')
  requireSetup(platform === 'linux' && Number.isInteger(uid) && uid > 0, 'Use a dedicated non-root Linux account.')
  const file = env.DSH_DOTS_BROWSER_SESSIONS_FILE
  const original = configuration(io, file, name, uid)
  const executable = installedBrowser(io)
  let resolved
  try { resolved = await resolveSafePublicUrl(original.session.url, { dnsLookup }) } catch {}
  const ip = resolved?.addresses.find(record => record.family === 4 && isIPv4(record.address))?.address
  requireSetup(ip && resolved.isHttps, 'Check public DNS. A public IPv4 address and no private answers are required.')

  // DNS is asynchronous. Do not start a browser for a revoked or replaced registration.
  const current = configuration(io, file, name, uid)
  requireSetup(JSON.stringify(current) === JSON.stringify(original), 'Session policy changed. Retry with the new file.')
  const plan = launchOptions(mode, current, resolved.hostname, ip, env, uid)
  const { directory } = current
  if (mode === 'signin' && !io.lstatSync(directory, { throwIfNoEntry: false })) io.mkdirSync(directory, { mode: 0o700 })
  if (mode === 'serve') requireSetup(io.lstatSync(directory, { throwIfNoEntry: false }), 'Run signin first.')
  privateDirectory(io, directory, uid)
  const lock = path.join(directory, '.dots-launcher-lock')
  requireSetup(!io.lstatSync(path.join(directory, 'SingletonLock'), { throwIfNoEntry: false }), busy)
  try { io.mkdirSync(lock, { mode: 0o700 }) } catch { throw new SetupError(busy) }
  try {
    await supervise(spawnImpl, signals, executable, plan)
  } catch {
    throw new SetupError(failed)
  } finally {
    // Remove only our empty lock, never Chromium's own locks or profile.
    io.rmdirSync(lock)
  }
}

export async function runBrowserSession(argv, {
  env = process.env, uid = process.getuid?.(), platform = process.platform, io = fs,
  spawnImpl = spawn, signals = process, dnsLookup,
} = {}) {
  try {
    await start(argv, { env, uid, platform, io, spawnImpl, signals, dnsLookup })
  } catch (error) {
    // Filesystem errors, JSON diagnostics and subprocess failures can contain personal data.
    throw new SetupError(error instanceof SetupError ? error.message : missing)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBrowserSession(process.argv.slice(2)).catch(error => {
    process.stderr.write(error.message + '\n')
    process.exitCode = 1
  })
}
