import net from 'node:net'
import { isMacOnlyCompartment } from './sync-engine.js'
import { containsBankCardPan, containsPrivateKeyMaterial } from './vault.js'

const MAX_TEXT_BYTES = 16 * 1024
const PUBLIC_QUERY = new Set(['q', 'query', 'search', 'page', 'lang', 'limit', 'offset', 'sort', 'order', 'category', 'id', 'filter', 'view'])
const SENSITIVE_VALUE = /(?:token|secret|password|passwd|passcode|credential|cookie|session|signature|api[_-]?key|authorization|access[_-]?key|oauth|csrf|xsrf|bearer\s|[a-z0-9_-]{32,}|[a-z][a-z0-9+.-]*:|\/\/|www\.)/i
const deny = () => { throw Object.assign(new Error('Browser scope denied'), { code: 'BROWSER_DENIED' }) }
const reject = (status, error) => ({ status, body: { ok: false, error } })

export function scopedUrl(candidate, domains, redactor) {
  if (typeof candidate !== 'string' || candidate.length > 2048 || !/^https:\/\//i.test(candidate)
    || /[\s\\#\p{Cc}]/u.test(candidate)) deny()
  let url, decoded
  try {
    url = new URL(candidate)
    decoded = decodeURIComponent(candidate)
  } catch { deny() }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href.length > 2048
    || url.searchParams.size > 8 || !url.hostname.includes('.') || !/^[a-z0-9.-]+$/.test(url.hostname)
    || url.hostname.endsWith('.') || net.isIP(url.hostname.replace(/^\[|\]$/g, ''))
    || !domains.some(d => typeof d === 'string' && d.toLowerCase() === url.hostname)
    || /[\p{Cc}\\]|%[a-f0-9]{2}/iu.test(decoded)
    || /(?:^|[\/;])(?:auth|session|token|password|credential|secret|api[_-]?key|oauth|login)(?:[\/=;]|$)/i.test(decodeURIComponent(url.pathname))
    || /\beyJ[\w-]+\.[\w-]+\.[\w-]+/.test(decoded)
    || redactor.redactString(candidate) !== candidate || redactor.redactString(decoded) !== decoded
    || containsPrivateKeyMaterial(decoded) || containsBankCardPan(decoded)) deny()
  const seen = new Set()
  for (const [key, val] of url.searchParams) {
    if (!PUBLIC_QUERY.has(key) || seen.has(key) || val.length > 180 || SENSITIVE_VALUE.test(val)
      || redactor.redactString(val) !== val) deny()
    seen.add(key)
  }
  return url
}

export function sanitizeText(raw, redactor) {
  if (typeof raw !== 'string' || raw.length > 65536) throw new Error('Invalid browser response')
  const clean = raw.toWellFormed().replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim()
  if (!clean || containsPrivateKeyMaterial(clean) || containsBankCardPan(clean)) throw new Error('Unsafe browser response')
  const text = redactor.redactString(clean)
    .replace(/\b(?:authorization|(?:set-)?cookie|password|passwd|api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|secret|signature|session[_-]?id)\s*["']?\s*[:=][^\n]*/gi, '[REDACTED]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+|https?:\/\/[^\s/]+@/gi, '[REDACTED]')
    .replace(/[<>]/g, c => c === '<' ? '&lt;' : '&gt;')
  const bytes = Buffer.from(text)
  if (bytes.length <= MAX_TEXT_BYTES) return { text }
  let end = MAX_TEXT_BYTES
  while ((bytes[end] & 0xc0) === 0x80) end--
  return { text: bytes.toString('utf8', 0, end), truncated: true }
}

// A missing record differs from a disabled record. Only a separate, trusted
// Telegram grant may authorize a standalone bot without a synced record.
export function syncedBrowserGrant(store, runner, botId) {
  if (runner.atc.isStopped() || store.isTombstoned(botId)) deny()
  const bot = store.getBot(botId)
  if (!bot) return null
  const config = bot.config
  const caps = config?.capabilities?.browser
  if (!bot.enabled || !['CloudAutonomous', 'HybridPreferLocal'].includes(bot.locality)
    || (config?.status !== undefined && config.status !== 'active')
    || isMacOnlyCompartment(config?.compartment, config)
    || !['cloud_browser', 'hybrid'].includes(caps?.mode)
    || !Array.isArray(caps.allowedDomains)
    || (caps.maxConcurrentTabs !== undefined && (!Number.isInteger(caps.maxConcurrentTabs) || caps.maxConcurrentTabs < 1))) deny()
  return caps
}

/** Both readers share the same per-bot slots. An HTTP body cannot supply a grant. */
export function createBrowserReader({ store, runner, steelClient, redactor }) {
  const active = new Map()
  return async (rawBody, signal, telegramScope) => {
    let input
    try { input = JSON.parse(rawBody) } catch { return reject(400, 'invalid_browser_request') }
    const { botId, url } = input || {}
    if (typeof botId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(botId)
      || typeof url !== 'string' || Object.keys(input).length !== 2) return reject(400, 'invalid_browser_request')
    if (!steelClient?.readPublicText) return reject(503, 'browser_disabled')

    const authorize = candidate => {
      const caps = telegramScope ? telegramScope(candidate) : syncedBrowserGrant(store, runner, botId)
      if (!caps) deny()
      const target = scopedUrl(candidate, caps.allowedDomains, redactor)
      return { origin: target.origin, maxTabs: caps.maxConcurrentTabs === 1 ? 1 : 2 }
    }
    let reserved = false
    try {
      const { origin, maxTabs } = authorize(url)
      const count = active.get(botId) || 0
      if (count >= maxTabs) return reject(429, 'browser_busy')
      active.set(botId, count + 1)
      reserved = true
      const result = await steelClient.readPublicText(url, { assertUrl: authorize, signal })
      authorize(url) // Stop, deletion or a revoked grant while rendering must suppress the response.
      if (result?.origin !== origin) deny()
      return { status: 200, body: { ok: true, origin, ...sanitizeText(result.text, redactor), trustTier: 'T3_EXTERNAL_UNTRUSTED' } }
    } catch (error) {
      if (error?.code === 'STEEL_MAX_SESSIONS') return reject(429, 'browser_busy')
      if (error?.code === 'BROWSER_DENIED' || error?.code?.startsWith?.('SSRF_BLOCKED_')) return reject(403, 'browser_denied')
      if (error?.name === 'TimeoutError') return reject(504, 'browser_timeout')
      return reject(502, 'browser_read_failed')
    } finally {
      if (reserved) {
        const left = active.get(botId) - 1
        if (left) active.set(botId, left)
        else active.delete(botId)
      }
    }
  }
}
