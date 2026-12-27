/**
 * Isolated cloud-side sign-in. Nothing in a sync envelope, chat, bot manifest or
 * signed request can select the debugger, profile, account check or allowed path.
 */
import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { scopedUrl, sanitizeText } from './browser-read.js'
import { isMacOnlyCompartment } from './sync-engine.js'
import { resolveSafePublicUrl } from './ssrf-guard.js'
import { allowedControls, exactControl } from './session-controls.js'
import { readDedicatedPage } from './session-cdp.js'

const reject = (status, error) => ({ status, body: { ok: false, error } })
const denied = () => { throw Object.assign(new Error('Scope changed'), { code: 'BROWSER_DENIED' }) }
const requirePrivate = (stat, folder = false) => {
  if ((folder ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
      || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== (folder ? 0o700 : 0o600)) denied()
}

// Read only a bounded owner file. Re-read after navigation, so replacing or
// deleting the policy immediately prevents a response from reaching the Dot.
function sessionRows(file) {
  if (!file || !isAbsolute(file)) denied()
  let fd, rows
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    requirePrivate(stat)
    if (stat.size > 64 * 1024) denied()
    rows = JSON.parse(readFileSync(fd, 'utf8')).sessions
  } catch { denied() } finally { if (fd !== undefined) closeSync(fd) }
  if (!Array.isArray(rows) || rows.length > 64) denied()
  requirePrivate(lstatSync(realpathSync(dirname(file))), true)
  return rows
}

function readPolicy(file, botId, url, rows = sessionRows(file)) {
  const matching = rows.filter(r => r?.botId === botId && r.url === url.href)
  if (matching.length !== 1) denied()
  const row = matching[0]
  const { profile, port, accountMarker, controls = [] } = row
  if (Object.keys(row).some(key => !['botId','url','profile','port','accountMarker','controls'].includes(key))
    || !allowedControls(controls) || typeof profile !== 'string' || !/^[a-z][a-z0-9-]{0,30}$/.test(profile)
    || !Number.isInteger(port) || port < 1024 || port > 65535
    || typeof accountMarker !== 'string' || accountMarker.length < 3 || accountMarker.length > 120
    || accountMarker.trim() !== accountMarker || /[\p{Cc}\p{Cf}]/u.test(accountMarker)) denied()
  for (const other of rows) {
    if (other !== row && (other?.profile === profile || other?.port === port)) {
      if (other.botId !== botId || other.profile !== profile || other.port !== port ||
          other.accountMarker !== accountMarker || URL.parse(other.url)?.origin !== url.origin) denied()
    }
  }
  const base = realpathSync(dirname(file))
  const directory = join(base, 'dots-browser-' + profile)
  const stat = lstatSync(directory)
  requirePrivate(stat, true)
  const binding = createHash('sha256')
    .update(JSON.stringify([botId, url.href, directory, stat.dev, stat.ino, port, accountMarker, controls])).digest('hex')
  return { directory, port, accountMarker, controls, binding }
}

export function createBrowserSessions({ store, runner, redactor, env, dnsLookup, read = readDedicatedPage }) {
  const active = new Map()
  let disposed = false
  async function handler({ rawBody, signal }) {
    let input
    try { input = JSON.parse(rawBody) } catch { return reject(400, 'invalid_browser_request') }
    const { action, botId, url, binding } = input || {}
    const discover = action === 'discover'
    const probe = action === 'probe'
    const interact = action === 'control'
    if (interact && (!/^apr_[a-z0-9]{26}$/.test(input.approvalId) || typeof input.approvalId !== 'string'
      || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= Date.now() || input.expiresAt > Date.now() + 180_000
      || !input.control)) return reject(400, 'invalid_browser_request')
    if (typeof botId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(botId)
      || (!discover && (typeof url !== 'string' || url.length > 1024 || /[?#]/.test(url)))
      || (!discover && !probe && (action !== 'read' && !interact || typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding)))
      || Object.keys(input).length !== (discover ? 2 : probe ? 3 : interact ? 7 : 4)) return reject(400, 'invalid_browser_request')
    if (!env?.DSH_DOTS_BROWSER_SESSIONS_FILE) return reject(503, 'browser_session_disabled')
    const controller = new AbortController()
    const bounded = AbortSignal.any([controller.signal, signal, AbortSignal.timeout(25_000)].filter(Boolean))
    const authorizedDomains = () => {
      bounded.throwIfAborted()
      const bot = store.getBot(botId)
      const config = bot?.config
      const caps = config?.capabilities?.browser
      if (disposed || runner.atc.isStopped() || !bot?.enabled || store.isTombstoned(botId)
        || !['CloudAutonomous', 'HybridPreferLocal'].includes(bot.locality)
        || (config?.status !== undefined && config.status !== 'active')
        || config?.governance?.defaultMode === 'dry_run' || config?.governance?.riskOverrides?.L4 === 'dry_run'
        || isMacOnlyCompartment(config?.compartment, config)
        || !['cloud_browser', 'hybrid'].includes(caps?.mode) || !Array.isArray(caps.allowedDomains)
        || (caps.maxConcurrentTabs !== undefined && (!Number.isInteger(caps.maxConcurrentTabs) || caps.maxConcurrentTabs < 1))) denied()
      if (!caps.allowedDomains.length) denied()
      return caps.allowedDomains
    }
    const exactPage = (value, domains) => {
      const target = scopedUrl(value, domains, redactor)
      if (value !== target.href || value.length > 1024 || /[?#]/.test(value)
        || /[a-z0-9_-]{32,}/i.test(decodeURIComponent(target.pathname))) denied()
      return target
    }
    const authorize = () => {
      const target = exactPage(url, authorizedDomains())
      const policy = readPolicy(env.DSH_DOTS_BROWSER_SESSIONS_FILE, botId, target)
      if (!probe && policy.binding !== binding) denied()
      if (interact && (input.expiresAt <= Date.now() || !exactControl(input.control, policy.controls, redactor))) denied()
      return { target, policy }
    }
    try {
      if (discover) {
        // Owner-only configuration discovery. Do not query Chrome, DNS or the target site.
        const domains = authorizedDomains()
        const file = env.DSH_DOTS_BROWSER_SESSIONS_FILE
        const rows = sessionRows(file)
        const pages = []
        for (const row of rows) {
          if (row?.botId !== botId) continue
          try {
            const target = exactPage(row.url, domains)
            const policy = readPolicy(file, botId, target, rows)
            if (!decodeURIComponent(target.href).includes(policy.accountMarker)) pages.push(target.href)
          } catch { /* Skip unconfigured or unscoped pages without disclosing metadata. */ }
        }
        return { status: 200, body: { ok: true, pages: pages.sort() } }
      }
      const { target, policy } = authorize()
      if (active.has(botId) || active.size >= 2) return reject(429, 'browser_busy')
      active.set(botId, controller)
      // Never retain an active slot while waiting on an uncancellable OS DNS lookup.
      let abort
      const { addresses } = await Promise.race([
        resolveSafePublicUrl(url, { dnsLookup }),
        new Promise((_, reject) => {
          abort = () => reject(bounded.reason)
          if (bounded.aborted) abort()
          else bounded.addEventListener('abort', abort, { once: true })
        }),
      ]).finally(() => bounded.removeEventListener('abort', abort))
      const check = () => { if (authorize().policy.binding !== policy.binding) denied() }
      check()
      if (interact) {
        // Persist the claim before any interaction. Never re-run an ambiguous network failure.
        if (!store.db) denied()
        store.db.exec('CREATE TABLE IF NOT EXISTS browser_claims (approval TEXT PRIMARY KEY, expires INTEGER NOT NULL)')
        store.db.prepare('DELETE FROM browser_claims WHERE expires < ?').run(Date.now() - 300_000)
        const claim = store.db.prepare('INSERT OR IGNORE INTO browser_claims VALUES (?,?)').run(input.approvalId, input.expiresAt)
        if (claim.changes !== 1) denied()
      }
      const result = await read({ target, policy, addresses, probe, control: interact ? input.control : null, signal: bounded, check })
      check()
      if (result?.authenticated !== true || result?.origin !== target.origin) return reject(409, 'browser_sign_in_required')
      const body = { ok: true, origin: target.origin, binding: policy.binding }
      if (!probe) {
        if (typeof result.text !== 'string') denied()
        if (interact) {
          if (result.acted !== true) denied()
          body.actionsTaken = 1
        } else if (policy.controls.length) {
          body.controls = policy.controls.filter(c => redactor.redactString(c.label) === c.label)
        }
        const text = result.text.split(policy.accountMarker).join('[ACCOUNT]')
          .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[EMAIL]')
          .replace(/https?:\/\/\S+|[A-Za-z0-9+/=_-]{28,}/gi, '[REDACTED]')
        Object.assign(body, sanitizeText(text, redactor), { trustTier: 'T3_EXTERNAL_UNTRUSTED' })
      }
      return { status: 200, body }
    } catch (error) {
      if (error?.code === 'BROWSER_DENIED' || error?.code?.startsWith?.('SSRF_BLOCKED_')) return reject(403, 'browser_denied')
      if (error?.code === 'AUTH_REQUIRED') return reject(409, 'browser_sign_in_required')
      if (bounded.aborted) return reject(504, 'browser_session_interrupted')
      return reject(502, 'browser_session_failed')
    } finally { if (active.get(botId) === controller) active.delete(botId) }
  }
  handler.dispose = () => {
    disposed = true
    for (const controller of active.values()) controller.abort()
  }
  return handler
}
