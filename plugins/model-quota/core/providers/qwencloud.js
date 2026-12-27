/**
 * Qwen Cloud Individual Token Plan quota adapter (`home.qwencloud.com`).
 *
 * Qwen Cloud's inference gateway (`token-plan.maas.qwencloudapi.com`) does not
 * expose quota/usage endpoints or rate-limit headers for `sk-sp-...` API keys.
 * Instead, live Token Plan credit usage lives on Qwen Cloud's OneConsole gateway:
 *  - `GET https://home.qwencloud.com/tool/user/info.json` (resolves `sec_token`, cached 20m)
 *  - `POST https://ap-southeast-1-cs-data.qwencloud.com/data/api.json` for:
 *      * `zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage` (live per-refresh)
 *      * `zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/subscription` (cached 60m)
 *      * `zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/quota-config` (cached 60m)
 *
 * Authentication uses a Host-only console session cookie configured in DSH's
 * credential store (`refs.QWEN_CLOUD_COOKIE`, `model-quota/qwencloud` record,
 * or `process.env.QWEN_CLOUD_COOKIE`). Secrets never leave the Host and are
 * strictly restricted to allowlisted Qwen/Alibaba Cloud console origins.
 */

import { createHash, randomUUID } from 'node:crypto'
import { createNoAuthError, handleHttpError, isTimeoutError } from '../http.js'
import {
  formatPlanLabel,
  makeSnapshot,
  makeWindow,
  parseNonNegNumber,
  parseResetTimestamp,
  roundPercent,
  sortWindows,
} from '../schema.js'

export const ADAPTER_ID = 'qwencloud'
export const DEFAULT_COOKIE_ENV = 'QWEN_CLOUD_COOKIE'
export const DEFAULT_CONSOLE_ORIGIN = 'https://home.qwencloud.com'
export const DEFAULT_REGION = 'ap-southeast-1'
export const CONSOLE_PRODUCT = 'sfm_bailian'
export const CONSOLE_ACTION = 'IntlBroadScopeAspnGateway'
export const PRODUCT_CODE = 'sfm_tokenplansolo_public_intl'

export const USAGE_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage'
export const SUBSCRIPTION_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/subscription'
export const QUOTA_CONFIG_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/quota-config'

const SEC_TOKEN_TTL_MS = 20 * 60_000
const META_TTL_MS = 60 * 60_000
const MAX_REDIRECT_HOPS = 2

const REGION_RE = /^[a-z]{2}(?:-[a-z0-9]+)+$/
const REGIONAL_DATA_HOST_RE = /^[a-z]{2}(?:-[a-z0-9]+)+-cs-data\.qwencloud\.com$/i

export const ALLOWED_QWEN_EXACT_HOSTS = new Set([
  'home.qwencloud.com',
  'cs-data.qwencloud.com',
  'bailian.console.aliyun.com',
  'modelstudio.console.alibabacloud.com',
])

const LOGIN_HOSTS = new Set([
  'passport.alibabacloud.com',
  'signin.aliyun.com',
  'account.alibabacloud.com',
  'login.qwencloud.com',
  'account.qwencloud.com',
])

const LOGIN_PATH_RE = /\/(?:login|signin|sign-in)(?:\/|$)/i

const AUTH_ERROR_CODES = new Set([
  'notlogin',
  'consoleneedlogin',
  'needlogin',
  'loginrequired',
  'invalidsectoken',
  'sectokeninvalid',
  'unauthorized',
  'forbidden',
  'accessdenied',
])

const fallbackMetaCache = new Map()

function getMetaCache(providerState) {
  return providerState instanceof Map ? providerState : fallbackMetaCache
}

/** Evict cached Qwen Cloud `secToken` & plan metadata (per cacheKey or all Qwen entries). */
export function clearQwenCloudCache(cacheKey = null, providerState = null) {
  const map = getMetaCache(providerState)
  if (cacheKey) {
    map.delete(`qwen-meta:${cacheKey}`)
    return
  }
  for (const key of [...map.keys()]) {
    if (key.startsWith('qwen-meta:')) map.delete(key)
  }
}

/** Check whether a hostname is an explicitly allowlisted Qwen/Alibaba Cloud console/data host. */
export function isAllowedQwenHost(hostname) {
  if (typeof hostname !== 'string') return false
  const host = hostname.trim().toLowerCase()
  if (host === '' || host.length > 64) return false
  if (LOGIN_HOSTS.has(host)) return false
  if (ALLOWED_QWEN_EXACT_HOSTS.has(host)) return true
  return REGIONAL_DATA_HOST_RE.test(host)
}

/** Validate a Qwen Cloud region slug (e.g. `ap-southeast-1`, `us-west-1`). */
export function validateQwenRegion(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().toLowerCase()
  if (clean === '' || clean.length > 32 || !REGION_RE.test(clean)) return null
  return clean
}

/** Normalize a raw Cookie header string (strip quotes, optional `Cookie:` prefix, CR/LF). */
export function normalizeCookieHeader(raw) {
  if (typeof raw !== 'string') return ''
  let text = raw.trim()
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim()
  }
  text = text.replace(/^cookie:\s*/i, '').replace(/[\r\n]+/g, ' ').trim()
  if (!text.includes('=')) return ''
  return text
}

/** Parse a `Cookie` header into `[name, value]` pairs. */
export function parseCookiePairs(cookieHeader) {
  const pairs = []
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (name && value !== '') pairs.push([name, value])
  }
  return pairs
}

function getCookieValue(cookieHeader, name) {
  const target = String(name).toLowerCase()
  for (const [k, v] of parseCookiePairs(cookieHeader)) {
    if (k.toLowerCase() === target) return v
  }
  return null
}

/**
 * Validate and normalize an allowlisted Qwen Cloud HTTPS origin override.
 * Rejects non-HTTPS, credentials/ports/paths/queries/fragments, login hosts,
 * and arbitrary third-party hosts to prevent Cookie SSRF.
 */
export function resolveQwenCloudOrigin(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const trimmed = raw.trim()
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'https:') return null
    if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null
    if ((parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search !== '' || parsed.hash !== '') return null
    if (!isAllowedQwenHost(parsed.hostname)) return null
    return `https://${parsed.hostname.toLowerCase()}`
  } catch {
    return null
  }
}

/** Backwards-compatible export alias for strict Qwen Cloud origin validation. */
export const normalizeHttpsOrigin = resolveQwenCloudOrigin

/**
 * Validate a redirect `Location` target against login hosts FIRST (`quota/no-auth`),
 * then against allowlisted Qwen console/data hosts (permitting locale paths/queries).
 */
export function resolveAllowedRedirect(location, currentUrl) {
  if (typeof location !== 'string' || location.trim() === '') {
    throw new Error('Qwen Cloud returned an empty redirect Location.')
  }
  let next
  try {
    next = new URL(location.trim(), currentUrl)
  } catch {
    throw new Error('Qwen Cloud returned an invalid redirect URL.')
  }
  const host = next.hostname.toLowerCase()
  if (LOGIN_HOSTS.has(host) || LOGIN_PATH_RE.test(next.pathname)) {
    throw createNoAuthError('Qwen Cloud session expired. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.')
  }
  if (
    next.protocol !== 'https:'
    || next.username !== ''
    || next.password !== ''
    || next.port !== ''
    || !isAllowedQwenHost(host)
  ) {
    throw new Error('Qwen Cloud redirected to a disallowed host.')
  }
  return next.toString()
}

/** Recursively expand embedded stringified JSON blobs (e.g. OneConsole `DataV2.data`). */
export function expandEmbeddedJson(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return expandEmbeddedJson(JSON.parse(trimmed), depth + 1)
      } catch {
        return value
      }
    }
    return value
  }
  if (Array.isArray(value)) {
    return value.map(item => expandEmbeddedJson(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = expandEmbeddedJson(v, depth + 1)
    }
    return out
  }
  return value
}

/** Depth-first search for the first object containing any of `keys`. */
function findObjectWithAnyKey(node, keys) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findObjectWithAnyKey(item, keys)
      if (hit) return hit
    }
    return null
  }
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(node, key) && node[key] !== undefined && node[key] !== null) {
      return node
    }
  }
  for (const value of Object.values(node)) {
    const hit = findObjectWithAnyKey(value, keys)
    if (hit) return hit
  }
  return null
}

/** Depth-first search for the first non-empty string under any of `keys`. */
function findFirstString(node, keys) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findFirstString(item, keys)
      if (hit) return hit
    }
    return null
  }
  for (const key of keys) {
    const v = node[key]
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
  }
  for (const value of Object.values(node)) {
    const hit = findFirstString(value, keys)
    if (hit) return hit
  }
  return null
}

/** Depth-first search for a value matching `targetKey` (case-insensitive). */
function findFirstValueByKey(node, targetKey) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findFirstValueByKey(item, targetKey)
      if (hit !== null) return hit
    }
    return null
  }
  const needle = String(targetKey).toLowerCase()
  for (const [k, v] of Object.entries(node)) {
    if (k.toLowerCase() === needle && v !== undefined && v !== null) return v
  }
  for (const value of Object.values(node)) {
    const hit = findFirstValueByKey(value, targetKey)
    if (hit !== null) return hit
  }
  return null
}

/**
 * Normalize a Qwen Cloud usage ratio (`used / cap`, e.g. `0.25`, `1.0`, or over-quota `1.02`)
 * or explicit percentage string (`"1%"`, `"120%"`) into a clamped ratio in `[0, 1]`.
 */
export function toRatio(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null
    return Math.min(1, raw)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return null
    if (trimmed.endsWith('%')) {
      const prefix = trimmed.slice(0, -1).trim()
      if (prefix === '') return null
      const pct = Number(prefix)
      if (!Number.isFinite(pct) || pct < 0) return null
      return Math.min(1, pct / 100)
    }
    const n = Number(trimmed)
    if (!Number.isFinite(n) || n < 0) return null
    return Math.min(1, n)
  }
  return null
}

function looksLikeLoginHtml(text) {
  const lower = String(text || '').toLowerCase()
  return lower.includes('passport.alibabacloud.com')
    || lower.includes('signin.aliyun.com')
    || lower.includes('account.alibabacloud.com/login')
    || lower.includes('login.qwencloud.com')
    || lower.includes('account.qwencloud.com/login')
    || (lower.includes('<html') && lower.includes('login') && lower.includes('password'))
}

function detectAuthErrorPayload(expanded) {
  if (!expanded || typeof expanded !== 'object') return false
  const codes = []
  const collect = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 5) return
    if (Array.isArray(node)) {
      for (const item of node) collect(item, depth + 1)
      return
    }
    for (const key of ['code', 'errorCode', 'Code', 'ErrorCode', 'message', 'errorMsg', 'Message']) {
      if (typeof node[key] === 'string' && node[key].trim() !== '') {
        codes.push(node[key].trim().toLowerCase())
      }
    }
    if (node.httpStatusCode === 401 || node.httpStatusCode === 403 || node.httpStatus === 401 || node.httpStatus === 403) {
      codes.push('unauthorized')
    }
    for (const v of Object.values(node)) {
      if (v && typeof v === 'object') collect(v, depth + 1)
    }
  }
  collect(expanded)
  return codes.some(c => AUTH_ERROR_CODES.has(c.replace(/[^a-z]/g, '')) || c.includes('not login') || c.includes('need login') || c.includes('login required'))
}

function extractPlanCode(subscriptionBody) {
  if (!subscriptionBody) return null
  const expanded = expandEmbeddedJson(subscriptionBody)
  const obj = findObjectWithAnyKey(expanded, ['specCode', 'spec_code', 'planName', 'plan_name', 'commoditySpec'])
  if (!obj) return null
  for (const key of ['specCode', 'spec_code', 'planName', 'plan_name', 'commoditySpec']) {
    if (typeof obj[key] === 'string' && obj[key].trim() !== '') {
      return obj[key].trim().toLowerCase()
    }
  }
  return null
}

function extractQuotaCaps(quotaConfigBody, planCode) {
  if (!quotaConfigBody || !planCode) return null
  const expanded = expandEmbeddedJson(quotaConfigBody)
  const entry = findFirstValueByKey(expanded, planCode)
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const fiveHour = parseNonNegNumber(entry.five_hour ?? entry.fiveHour ?? entry.per5Hour)
  const weekly = parseNonNegNumber(entry.weekly ?? entry.per1Week)
  const monthly = parseNonNegNumber(entry.monthly ?? entry.per1Month)
  if (fiveHour === null && weekly === null && monthly === null) return null
  return { fiveHour, weekly, monthly }
}

function roundCredits(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.round(value * 100) / 100
}

function buildTokenPlanWindow({ id, window, durationSeconds, ratio, resetRaw, cap }) {
  if (ratio === null) return null
  const usedPercent = roundPercent(ratio * 100)
  const remainingPercent = roundPercent((1 - ratio) * 100)
  const used = cap !== null ? roundCredits(cap * ratio) : null
  const remaining = cap !== null && used !== null ? roundCredits(Math.max(0, cap - used)) : null
  return makeWindow({
    id,
    window,
    durationSeconds,
    usedPercent,
    remainingPercent,
    cap,
    used,
    remaining,
    unitKind: cap !== null ? 'credits' : 'percent',
    nextResetTime: parseResetTimestamp(resetRaw),
  })
}

/**
 * Normalize Qwen Cloud Individual Token Plan API responses into the universal quota snapshot.
 * Accepts either already-parsed JSON objects or raw response strings.
 */
export function normalizeQwenCloudQuota(
  usageBody,
  {
    subscriptionBody = null,
    quotaConfigBody = null,
    providerId = 'qwen-token-plan-individual',
    providerName = 'Qwen Token Plan',
    origin = DEFAULT_CONSOLE_ORIGIN,
  } = {},
) {
  if (typeof usageBody === 'string') {
    if (looksLikeLoginHtml(usageBody)) {
      throw createNoAuthError('Qwen Cloud session expired. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.')
    }
    usageBody = JSON.parse(usageBody)
  }
  if (!usageBody || typeof usageBody !== 'object') {
    throw new TypeError('Expected Qwen Cloud usage JSON object')
  }

  const expanded = expandEmbeddedJson(usageBody)
  if (detectAuthErrorPayload(expanded)) {
    throw createNoAuthError('Qwen Cloud session expired. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.')
  }

  const planCode = extractPlanCode(subscriptionBody)
  const caps = extractQuotaCaps(quotaConfigBody, planCode)
  const plan = planCode ? formatPlanLabel(planCode) : 'Token Plan'

  // 1. Primary path: `/tokenplan/personal/api/v2/usage` ratios (5h / weekly / monthly).
  const usageObj = findObjectWithAnyKey(expanded, ['per5HourPercentage', 'per1WeekPercentage', 'per1MonthPercentage'])
  if (usageObj) {
    const windows = [
      buildTokenPlanWindow({
        id: 'qwencloud-5h',
        window: 'fiveHour',
        durationSeconds: 5 * 3600,
        ratio: toRatio(usageObj.per5HourPercentage),
        resetRaw: usageObj.per5HourResetTime,
        cap: caps?.fiveHour ?? null,
      }),
      buildTokenPlanWindow({
        id: 'qwencloud-weekly',
        window: 'weekly',
        durationSeconds: 7 * 86_400,
        ratio: toRatio(usageObj.per1WeekPercentage),
        resetRaw: usageObj.per1WeekResetTime,
        cap: caps?.weekly ?? null,
      }),
      buildTokenPlanWindow({
        id: 'qwencloud-monthly',
        window: 'monthly',
        durationSeconds: 30 * 86_400,
        ratio: toRatio(usageObj.per1MonthPercentage),
        resetRaw: usageObj.per1MonthResetTime,
        cap: caps?.monthly ?? null,
      }),
    ].filter(Boolean)

    if (windows.length > 0) {
      return makeSnapshot({
        providerId,
        adapter: ADAPTER_ID,
        providerName,
        kind: 'windows',
        plan,
        windows: sortWindows(windows),
        origin,
      })
    }
  }

  // 2. Fallback path: direct credit totals (`totalQuota`/`usedQuota`/`remainingQuota`).
  const direct = findObjectWithAnyKey(expanded, ['totalQuota', 'TotalQuota', 'total_quota', 'TotalCount'])
  if (direct) {
    const totalCount = parseNonNegNumber(direct.TotalCount ?? direct.totalCount)
    const total = parseNonNegNumber(direct.totalQuota ?? direct.TotalQuota ?? direct.total_quota)
    const used = parseNonNegNumber(direct.usedQuota ?? direct.UsedQuota ?? direct.used_quota)
    const remaining = parseNonNegNumber(direct.remainingQuota ?? direct.RemainingQuota ?? direct.remaining_quota)
    if (total !== null && total > 0 && (used !== null || remaining !== null)) {
      const effectiveUsed = used ?? Math.max(0, total - remaining)
      const effectiveRem = remaining ?? Math.max(0, total - effectiveUsed)
      const resetAt = parseResetTimestamp(
        direct.nextCycleFlushTime ?? direct.NextCycleFlushTime ?? direct.resetsAt ?? direct.resetTime ?? direct.expireTime,
      )
      return makeSnapshot({
        providerId,
        adapter: ADAPTER_ID,
        providerName,
        kind: 'windows',
        plan,
        windows: [
          makeWindow({
            id: 'qwencloud-monthly',
            window: 'monthly',
            durationSeconds: 30 * 86_400,
            cap: roundCredits(total),
            used: roundCredits(effectiveUsed),
            remaining: roundCredits(effectiveRem),
            unitKind: 'credits',
            nextResetTime: resetAt,
          }),
        ],
        origin,
      })
    }
    if (totalCount === 0 || total === 0) {
      return makeSnapshot({
        providerId,
        adapter: ADAPTER_ID,
        providerName,
        kind: 'windows',
        plan,
        windows: [],
        origin,
      })
    }
  }

  throw new Error('Could not parse Qwen Cloud Token Plan usage payload.')
}

/** Read Qwen Cloud console session cookie strictly inside the Host. */
export async function readQwenCloudCookie(credentials, target = {}) {
  const cookieEnv = typeof target.cookieEnv === 'string' && target.cookieEnv.trim() !== ''
    ? target.cookieEnv.trim()
    : DEFAULT_COOKIE_ENV

  if (credentials && typeof credentials.resolve === 'function') {
    try {
      const hit = await credentials.resolve(cookieEnv)
      const normalized = normalizeCookieHeader(hit?.value)
      if (normalized) return { cookieHeader: normalized, cookieEnv, source: 'dsh-ref' }
    } catch {
      // ignore
    }
  }

  if (credentials && typeof credentials.readRecord === 'function') {
    const keys = ['model-quota/qwencloud']
    if (target.providerId && target.providerId !== 'qwencloud') {
      keys.push(`model-quota/${target.providerId}`)
    }
    for (const recordKey of keys) {
      try {
        const record = await credentials.readRecord(recordKey)
        const raw = record?.payload?.cookie ?? record?.payload?.cookieHeader ?? record?.payload?.value
        const normalized = normalizeCookieHeader(raw)
        if (normalized) return { cookieHeader: normalized, cookieEnv, source: 'dsh-record' }
      } catch {
        // ignore
      }
    }
  }

  const envVal = normalizeCookieHeader(process.env[cookieEnv] ?? process.env.QWEN_CLOUD_COOKIE)
  if (envVal) return { cookieHeader: envVal, cookieEnv, source: 'env' }

  return null
}

function extractSecTokenFromHtml(html) {
  const patterns = [
    /"secToken"\s*:\s*"([^"]+)"/,
    /"sec_token"\s*:\s*"([^"]+)"/,
    /secToken['"]?\s*[:=]\s*['"]([^'"]+)['"]/,
    /sec_token['"]?\s*[:=]\s*['"]([^'"]+)['"]/,
    /csrfToken['"]?\s*[:=]\s*['"]([^'"]+)['"]/,
  ]
  for (const re of patterns) {
    const m = re.exec(html)
    if (m?.[1] && m[1].trim() !== '') return m[1].trim()
  }
  return null
}

async function fetchAllowlistedWithRedirects(initialUrl, headers, signal) {
  let currentUrl = initialUrl
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const res = await fetch(currentUrl, {
      headers,
      redirect: 'manual',
      signal,
    })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location')
      await res.body?.cancel?.().catch?.(() => {})
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error('Qwen Cloud exceeded maximum redirect hops.')
      }
      currentUrl = resolveAllowedRedirect(location, currentUrl)
      continue
    }
    return res
  }
  throw new Error('Qwen Cloud exceeded maximum redirect hops.')
}

async function resolveSecToken({ consoleOrigin, dashboardUrl, cookieHeader, signal, externalSignal }) {
  let lastTransientError = null
  let sawAuthFailure = false

  // 1. Fast path: `/tool/user/info.json`
  try {
    const res = await fetchAllowlistedWithRedirects(
      `${consoleOrigin}/tool/user/info.json`,
      {
        Accept: 'application/json, text/plain, */*',
        Cookie: cookieHeader,
        Referer: dashboardUrl,
      },
      signal,
    )
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel?.().catch?.(() => {})
      throw createNoAuthError('Qwen Cloud session expired. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.')
    }
    if (res.ok) {
      const text = await res.text()
      if (looksLikeLoginHtml(text)) {
        throw createNoAuthError('Qwen Cloud session expired. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.')
      }
      const json = JSON.parse(text)
      const expanded = expandEmbeddedJson(json)
      if (detectAuthErrorPayload(expanded)) {
        throw createNoAuthError('Qwen Cloud session expired. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.')
      }
      const token = findFirstString(expanded, ['secToken', 'sec_token', 'csrfToken'])
      if (token) return token
    } else {
      await handleHttpError(res, {
        providerLabel: 'Qwen Cloud console endpoint',
        treatAuthAsUpstream: true,
      })
    }
  } catch (err) {
    if (externalSignal?.aborted) throw err
    if (err?.quotaCode === 'quota/no-auth') throw err
    if (err?.httpStatus === 429) throw err
    if (isTimeoutError(err)) throw new Error('Qwen Cloud quota request timed out.')
    lastTransientError = err
  }

  // 2. `sec_token` cookie directly in the Cookie header (only when Step 1 did not confirm auth failure)
  if (!signal?.aborted) {
    const cookieToken = getCookieValue(cookieHeader, 'sec_token')
    if (cookieToken) return cookieToken
  }

  // 3. Dashboard HTML inline constant fallback
  if (!signal?.aborted) {
    try {
      const res = await fetchAllowlistedWithRedirects(
        dashboardUrl,
        {
          Accept: 'text/html,application/xhtml+xml',
          Cookie: cookieHeader,
        },
        signal,
      )
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel?.().catch?.(() => {})
        sawAuthFailure = true
        throw createNoAuthError('Qwen Cloud session expired. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.')
      }
      if (res.ok) {
        const html = await res.text()
        if (looksLikeLoginHtml(html)) {
          sawAuthFailure = true
          throw createNoAuthError('Qwen Cloud session expired. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.')
        }
        const token = extractSecTokenFromHtml(html)
        if (token) return token
        if (!lastTransientError) sawAuthFailure = true
      } else {
        await handleHttpError(res, {
          providerLabel: 'Qwen Cloud console endpoint',
          treatAuthAsUpstream: true,
        })
      }
    } catch (err) {
      if (externalSignal?.aborted) throw err
      if (err?.quotaCode === 'quota/no-auth') throw err
      lastTransientError = isTimeoutError(err) ? new Error('Qwen Cloud quota request timed out.') : err
    }
  }

  if (lastTransientError && !sawAuthFailure) {
    throw lastTransientError
  }

  throw createNoAuthError('Qwen Cloud session expired or invalid. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.')
}

async function callOneConsoleApi({ dataOrigin, consoleOrigin, dashboardUrl, region, api, dataParameters, secToken, cookieHeader, signal }) {
  const url = `${dataOrigin}/data/api.json?product=${encodeURIComponent(CONSOLE_PRODUCT)}&action=${encodeURIComponent(CONSOLE_ACTION)}&api=${encodeURIComponent(api)}`
  const consoleHost = new URL(consoleOrigin).host
  const cna = getCookieValue(cookieHeader, 'cna')
  const cornerstoneParam = {
    feTraceId: randomUUID(),
    feURL: dashboardUrl,
    protocol: 'V2',
    console: 'ONE_CONSOLE',
    productCode: 'p_efm',
    domain: consoleHost,
    consoleSite: 'QWENCLOUD',
    userNickName: '',
    userPrincipalName: '',
    xsp_lang: 'en-US',
    ...(cna ? { 'X-Anonymous-Id': cna } : {}),
  }
  const paramsJson = JSON.stringify({
    Api: api,
    V: '1.0',
    Data: {
      ...(dataParameters || {}),
      cornerstoneParam,
    },
  })

  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json, text/plain, */*',
    Cookie: cookieHeader,
    Origin: consoleOrigin,
    Referer: dashboardUrl,
    'X-Requested-With': 'XMLHttpRequest',
  }
  const csrf = getCookieValue(cookieHeader, 'login_aliyunid_csrf') || getCookieValue(cookieHeader, 'csrf')
  if (csrf) {
    headers['x-xsrf-token'] = csrf
    headers['x-csrf-token'] = csrf
  }

  const body = new URLSearchParams({
    product: CONSOLE_PRODUCT,
    action: CONSOLE_ACTION,
    sec_token: secToken,
    region,
    language: 'en-US',
    params: paramsJson,
  }).toString()

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body,
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    await handleHttpError(response, {
      providerLabel: 'Qwen Cloud quota endpoint',
      noAuthMessage: 'Qwen Cloud session expired. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.',
    })
  }
  const text = await response.text()
  if (looksLikeLoginHtml(text)) {
    throw createNoAuthError('Qwen Cloud session expired. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.')
  }
  return JSON.parse(text)
}

function isValidMetadataBody(body) {
  if (!body || typeof body !== 'object') return false
  return !detectAuthErrorPayload(expandEmbeddedJson(body))
}

export async function fetchQwenCloudQuota(target, runtime) {
  const providerName = target.providerName || 'Qwen Token Plan'

  // Strict region validation — reject explicit invalid region before any network call.
  const hasExplicitRegion = target.region !== undefined && target.region !== null && String(target.region).trim() !== ''
  const region = hasExplicitRegion ? validateQwenRegion(String(target.region)) : DEFAULT_REGION
  if (!region) {
    throw new Error('Qwen Cloud region must be a lowercase region identifier (e.g. ap-southeast-1).')
  }

  // Strict origin allowlist — reject explicit disallowed host before any network call.
  const rawHostOverride = target.quotaHost !== undefined && target.quotaHost !== null && String(target.quotaHost).trim() !== ''
    ? String(target.quotaHost)
    : (typeof process.env.QWEN_CLOUD_HOST === 'string' && process.env.QWEN_CLOUD_HOST.trim() !== '' ? process.env.QWEN_CLOUD_HOST : null)
  let hostOverride = null
  if (rawHostOverride !== null) {
    hostOverride = resolveQwenCloudOrigin(rawHostOverride)
    if (!hostOverride) {
      throw new Error('Qwen Cloud quotaHost must be an allowlisted HTTPS Qwen/Alibaba Cloud console origin.')
    }
  }

  const consoleOrigin = hostOverride || DEFAULT_CONSOLE_ORIGIN
  const dataOrigins = hostOverride
    ? [hostOverride]
    : [`https://${region}-cs-data.qwencloud.com`, 'https://cs-data.qwencloud.com']
  const dashboardUrl = `${consoleOrigin}/analytics/token-plan/individual?region=${encodeURIComponent(region)}`

  const cred = await readQwenCloudCookie(runtime.credentials, target)
  if (!cred) {
    const cookieEnv = target.cookieEnv || DEFAULT_COOKIE_ENV
    throw createNoAuthError(`Set ${cookieEnv} in ~/.dsh/.credentials.yaml (refs) using the Cookie header from home.qwencloud.com.`)
  }

  const timeout = AbortSignal.timeout(runtime.timeoutMs)
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout

  const metaMap = getMetaCache(runtime.providerState)
  const cacheKey = target.cacheKey || `qwencloud:${target.cookieEnv || DEFAULT_COOKIE_ENV}`
  const metaKey = `qwen-meta:${cacheKey}`
  const fingerprint = createHash('sha256').update(`${cred.cookieHeader}\0${consoleOrigin}\0${region}`).digest('hex')
  const now = Date.now()

  let cached = metaMap.get(metaKey)
  if (cached && cached.fingerprint !== fingerprint) {
    metaMap.delete(metaKey)
    cached = null
  }

  let usedCachedSecToken = false
  let secToken = null
  if (cached && cached.secToken && cached.secTokenExpiresAt > now) {
    secToken = cached.secToken
    usedCachedSecToken = true
  } else {
    secToken = await resolveSecToken({
      consoleOrigin,
      dashboardUrl,
      cookieHeader: cred.cookieHeader,
      signal,
      externalSignal: runtime.signal,
    })
  }

  const preferredOrigins = cached?.activeDataOrigin && dataOrigins.includes(cached.activeDataOrigin)
    ? [cached.activeDataOrigin, ...dataOrigins.filter(o => o !== cached.activeDataOrigin)]
    : dataOrigins

  async function fetchUsageOnce(token) {
    let body = null
    let chosenOrigin = preferredOrigins[0]
    let lastErr = null
    for (const dataOrigin of preferredOrigins) {
      try {
        body = await callOneConsoleApi({
          dataOrigin,
          consoleOrigin,
          dashboardUrl,
          region,
          api: USAGE_API,
          dataParameters: {},
          secToken: token,
          cookieHeader: cred.cookieHeader,
          signal,
        })
        chosenOrigin = dataOrigin
        lastErr = null
        break
      } catch (error) {
        if (error?.quotaCode === 'quota/no-auth') throw error
        if (error?.httpStatus === 429) throw error
        if (runtime.signal?.aborted || isTimeoutError(error)) throw error
        if (!lastErr || (!lastErr.retryAfterMs && error?.retryAfterMs)) {
          lastErr = error
        } else if (!lastErr.retryAfterMs) {
          lastErr = error
        }
      }
    }
    if (lastErr || !body) {
      throw lastErr || new Error('Could not reach Qwen Cloud quota gateway.')
    }
    // Check auth error payload immediately BEFORE triggering `/subscription` & `/quota-config`!
    if (detectAuthErrorPayload(expandEmbeddedJson(body))) {
      throw createNoAuthError('Qwen Cloud session expired. Sign in at home.qwencloud.com and refresh QWEN_CLOUD_COOKIE.')
    }
    return { usageBody: body, activeDataOrigin: chosenOrigin }
  }

  let usageBody
  let activeDataOrigin
  try {
    ;({ usageBody, activeDataOrigin } = await fetchUsageOnce(secToken))
  } catch (err) {
    if (err?.quotaCode === 'quota/no-auth' && usedCachedSecToken) {
      // Cached secToken may have rotated — evict and retry ONCE with a freshly resolved token.
      metaMap.delete(metaKey)
      cached = null
      secToken = await resolveSecToken({
        consoleOrigin,
        dashboardUrl,
        cookieHeader: cred.cookieHeader,
        signal,
        externalSignal: runtime.signal,
      })
      try {
        ;({ usageBody, activeDataOrigin } = await fetchUsageOnce(secToken))
      } catch (retryErr) {
        if (retryErr?.quotaCode === 'quota/no-auth') metaMap.delete(metaKey)
        throw retryErr
      }
    } else {
      if (err?.quotaCode === 'quota/no-auth') metaMap.delete(metaKey)
      throw err
    }
  }

  const nowAfterUsage = Date.now()
  let subscriptionBody = cached && cached.metaExpiresAt > nowAfterUsage ? cached.subscriptionBody : null
  let quotaConfigBody = cached && cached.metaExpiresAt > nowAfterUsage ? cached.quotaConfigBody : null

  if (!subscriptionBody || !quotaConfigBody) {
    const [subResult, cfgResult] = await Promise.allSettled([
      subscriptionBody
        ? Promise.resolve(subscriptionBody)
        : callOneConsoleApi({
            dataOrigin: activeDataOrigin,
            consoleOrigin,
            dashboardUrl,
            region,
            api: SUBSCRIPTION_API,
            dataParameters: { commodityCode: PRODUCT_CODE },
            secToken,
            cookieHeader: cred.cookieHeader,
            signal,
          }),
      quotaConfigBody
        ? Promise.resolve(quotaConfigBody)
        : callOneConsoleApi({
            dataOrigin: activeDataOrigin,
            consoleOrigin,
            dashboardUrl,
            region,
            api: QUOTA_CONFIG_API,
            dataParameters: {},
            secToken,
            cookieHeader: cred.cookieHeader,
            signal,
          }),
    ])
    if (!subscriptionBody && subResult.status === 'fulfilled' && isValidMetadataBody(subResult.value)) {
      subscriptionBody = subResult.value
    }
    if (!quotaConfigBody && cfgResult.status === 'fulfilled' && isValidMetadataBody(cfgResult.value)) {
      quotaConfigBody = cfgResult.value
    }
  }

  // Persist fresh metadata in instance-scoped cache.
  metaMap.set(metaKey, {
    fingerprint,
    secToken,
    secTokenExpiresAt: usedCachedSecToken && cached ? cached.secTokenExpiresAt : nowAfterUsage + SEC_TOKEN_TTL_MS,
    activeDataOrigin,
    subscriptionBody: subscriptionBody || null,
    quotaConfigBody: quotaConfigBody || null,
    metaExpiresAt: (subscriptionBody && quotaConfigBody)
      ? (cached && cached.metaExpiresAt > nowAfterUsage ? cached.metaExpiresAt : nowAfterUsage + META_TTL_MS)
      : 0,
  })

  const snapshot = normalizeQwenCloudQuota(usageBody, {
    subscriptionBody,
    quotaConfigBody,
    providerId: target.providerId,
    providerName,
    origin: consoleOrigin,
  })

  return {
    raw: { usage: usageBody, subscription: subscriptionBody, quotaConfig: quotaConfigBody },
    project: () => snapshot,
  }
}
