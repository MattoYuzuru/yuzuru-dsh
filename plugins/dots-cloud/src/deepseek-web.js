// One explicit owner command maps to exactly one standalone DeepSeek tool call.
// Never resolve, visit or follow links found in the returned (untrusted) content.
import { isIP } from 'node:net'
import { readResponseJsonBounded } from './http-utils.js'
import { containsBankCardPan, containsPrivateKeyMaterial } from './vault.js'

const MAX_BYTES = 1024 * 1024
const controls = /[\p{Cc}\p{Cf}\p{Cs}]/u
const privateName = /(?:^|\.)(?:localhost|localdomain|internal|local|intranet|corp|lan|home|private|metadata|instance-data)(?:\.|$)|\.(?:docker|cluster|svc|onion|i2p|arpa|invalid|example|test|alt)$/i
const loopbackAliases = /(?:^|\.)(?:nip\.io|sslip\.io|localtest\.me|lvh\.me|vcap\.me|traefik\.me|localhost\.run|local\.gd)$/i
const allowedParams = new Set(['q', 'query', 'search', 'lang', 'page', 'id', 'v', 'offset', 'limit', 'sort', 'order', 'category'])
const sensitive = /(?:^|[^a-z0-9])(?:api[_-]?key|access[_-]?key|oauth2?|auth(?:orization)?|login|logout|sign[_-]?in|sign[_-]?out|password|passwd|passcode|credential|secret|token|session(?:id)?|signature|cookie|csrf|xsrf|reset|invite|verify|unsubscribe|delete|revoke|redirect)(?:[^a-z0-9]|$)/i
const secretValue = /(?:\b(?:sk-|gh[pousr]_|AIza)[\w-]{12,}|\bbearer\s+\S+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\d{4,16}:[\w-]{25,})/i
const fail = () => { throw Object.assign(new Error('web'), { code: 'web' }) }

function confidential(text) {
  return secretValue.test(text) || containsPrivateKeyMaterial(text) || containsBankCardPan(text)
}

// Syntactic policy only: DeepSeek controls DNS and downstream navigation. Reject even
// public IP literals, credentials, nonstandard ports, encoded separators and nested URLs.
function publicUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048 || controls.test(raw) || /[\s\\#]/u.test(raw)) return null
  const authority = /^https:\/\/([^/?]+)/i.exec(raw)?.[1]
  if (!authority || /[%@:]/.test(authority)) return null
  let url, decoded
  try {
    url = new URL(raw)
    decoded = decodeURIComponent(raw)
  } catch { return null }
  const host = url.hostname
  const labels = host.split('.')
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href.length > 2048 ||
      isIP(host) || host.length > 253 || labels.length < 2 ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(labels.at(-1)) ||
      privateName.test(host) || loopbackAliases.test(host) || /(?:^|[.-])(?:\d{1,3}[.-]){4}/.test(host)) return null

  const path = decodeURIComponent(url.pathname)
  if (/[=&]/.test(path) || /^(?:t\.me|telegram\.me)$/.test(host) && /^\/(?:\+|joinchat\/)/i.test(path)) return null
  if (controls.test(decoded) || /[\\%#@<>:;]|\/\//.test(decoded.slice(8)) ||
      /%(?:2f|3a|3b|3d|3f|26)/i.test(raw) || /(?:^|\/)\.{1,2}(?:\/|\?|$)/.test(decoded) ||
      confidential(decoded) || sensitive.test(decoded) || /[a-z0-9_]{32,}/i.test(decoded)) return null
  const seen = new Set()
  for (const [key, value] of url.searchParams) {
    if (!allowedParams.has(key) || seen.has(key) || seen.size >= 6 ||
        !/^[\p{L}\p{N}\p{M} ._~+-]{1,160}$/u.test(value) ||
        /www\./i.test(value) || isIP(value) || privateName.test(value) || loopbackAliases.test(value)) return null
    seen.add(key)
  }
  return url.href
}

export function validateWeb(web) {
  const { kind, value } = web || {}
  if (typeof value !== 'string' || value.length > 2048 || controls.test(value) || !value.trim()) fail()
  if (kind === 'read') {
    const url = publicUrl(value.trim())
    if (!url) fail()
    return { kind, value: url }
  }
  if (kind !== 'search' || confidential(value) ||
      /(?:token|secret|cookie|password|api[_-]?key|authorization)\s*[:=]/i.test(value)) fail()
  // A URL embedded in a search query must not bypass the public-link checks.
  for (const address of value.match(/(?:[a-z][a-z0-9+.-]{0,20}:)?\/\/\S+/gi) || []) {
    if (!publicUrl(address)) fail()
  }
  return { kind, value: value.trim() }
}

function excerpt(raw, limit, apiKey) {
  if (typeof raw !== 'string') return ''
  // Public developer documentation often embeds example authorization headers.
  // Remove those lines before whitespace normalization, plus any multiline
  // credential block. Never propagate the example (or an accidental real key).
  const cleanLines = raw.slice(0, limit * 4).replaceAll(apiKey, '[redacted]')
    .replace(/-----BEGIN [^\n-]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [^\n-]{0,40}PRIVATE KEY-----|$)/g, ' ')
    .replace(/[\p{Cf}\p{Cs}]/gu, '')
    .replace(/(?:authorization|bearer|(?:access[_ -]?)?token|secret|cookie|password|api[_ -]?key)\b["']?[ \t]*[:=]?[ \t]*\r?\n[^\n]*/gi, '[redacted]')
    .split(/[\r\n]+/)
    .filter(line => !confidential(line) && !/\b(?:bearer|authorization|set-cookie)\b|(?:token|secret|cookie|password|api[_ -]?key)["']?\s*[:=]/i.test(line))
    .join(' ')
  // Retain citation URLs only in the separately validated URL field. Page text is
  // still untrusted data and must not be interpreted as tool instructions.
  const text = cleanLines
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
    .replace(/<[^<>]{0,512}>/g, ' ')
    .replace(/(?:\b[a-z][a-z0-9+.-]{0,20}:\/\/|\/\/|\b(?:mailto|javascript|data|file):|\bwww\.)\S*/gi, ' ')
    .replace(/[<>]/g, ' ').replace(/\s+/gu, ' ').trim()
  if (confidential(text)) return ''
  return text.slice(0, limit).toWellFormed()
}

function sources(data, request, apiKey) {
  const read = request.kind === 'read'
  if (!read && (!Array.isArray(data?.results) || (data.type != null && data.type !== 'text'))) fail()
  const accepted = []
  const seen = new Set()
  for (const row of read ? [data] : data.results.slice(0, 50)) {
    // Search result fragments are provider metadata, often "#1". Never keep
    // them as citation targets. Owner-supplied URLs still reject all fragments.
    const url = read ? request.value : publicUrl(typeof row?.url === 'string' ? row.url.split('#', 1)[0] : null)
    if (!url || seen.has(url) || url.includes(apiKey) || decodeURIComponent(url).includes(apiKey)) continue
    const text = read ? excerpt(row?.content, 8000, apiKey)
      : excerpt(row.summary, 1600, apiKey) || excerpt(row.snippet, 1600, apiKey) || excerpt(row.content, 1600, apiKey)
    if (!text) continue
    seen.add(url)
    accepted.push({ title: excerpt(row.title, 180, apiKey) || new URL(url).hostname, url, excerpt: text })
    if (accepted.length === 5) break
  }
  if (read && !accepted.length) fail()
  return accepted
}

export async function lookup({ fetchFn, apiKey, signal, web, authorize } = {}) {
  try {
    const request = validateWeb(web)
    if (typeof apiKey !== 'string' || !apiKey || /\s/.test(apiKey) || web.value.includes(apiKey) || request.value.includes(apiKey) ||
      (request.kind === 'read' && decodeURIComponent(request.value).includes(apiKey))) fail()
    const timeout = AbortSignal.timeout(20000)
    const guard = signal ? AbortSignal.any([signal, timeout]) : timeout
    const read = request.kind === 'read'
    const endpoint = read ? 'https://api.deepseek.com/v1/tools/fetch' : 'https://api.deepseek.com/v1/tools/search'
    const body = read ? { url: request.value } : { type: 'text', query: request.value, count: 5, need_content: false }
    guard.throwIfAborted()
    if (await authorize() === false) fail()
    guard.throwIfAborted()
    const response = await fetchFn(endpoint, {
      method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: guard,
      headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!response.ok || response.redirected || (response.url && response.url !== endpoint) ||
      (response.status != null && response.status !== 200) || Number(response.headers?.get?.('content-length')) > MAX_BYTES) {
      await response.body?.cancel()
      fail()
    }
    const data = await readResponseJsonBounded(response, MAX_BYTES)
    guard.throwIfAborted()
    if (await authorize() === false) fail()
    guard.throwIfAborted()
    return sources(data, request, apiKey)
  } catch { fail() }
}
