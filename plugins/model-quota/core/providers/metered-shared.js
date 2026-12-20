/**
 * Shared utilities for metered API-key adapters (`openai`, `metered-api`):
 *  - Rate-limit response header parsing (`x-ratelimit-*`, `anthropic-ratelimit-*`)
 *  - Safe same-origin HTTPS billing capability probing for OpenAI-compatible gateways
 *  - Unified snapshot assembly combining budget caps, live ledger spend, and stream telemetry
 */

import { createHash } from 'node:crypto'
import { nextBudgetResetTime } from '../ledger.js'
import {
  formatCurrency,
  makeSnapshot,
  makeWindow,
  nonNegNumber,
  parseFiniteNumber,
  parseNonNegNumber,
  parseResetTimestamp,
} from '../schema.js'

const PROBE_TTL_MS = 6 * 3600_000
const RATE_LIMIT_STALE_MS = 10 * 60_000
const EXHAUSTED_STALE_MS = 60 * 60_000

const NON_BILLING_HOSTS = new Set([
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.groq.com',
  'api.x.ai',
  'api.mistral.ai',
  'api.together.xyz',
  'api.together.ai',
  'api.fireworks.ai',
  'api.cerebras.ai',
  'inference.baseten.co',
  'integrate.api.nvidia.com',
  'router.huggingface.co',
])

/** Parse an HTTP reset header duration (e.g. "6m0s", "1h2m3s", "500ms", "45", ISO timestamp) into epoch ms. */
export function parseRateLimitReset(raw, now = Date.now()) {
  if (raw === null || raw === undefined) return null
  const text = String(raw).trim()
  if (text === '') return null
  // Plain seconds or epoch timestamp
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const num = Number(text)
    if (!Number.isFinite(num) || num <= 0) return null
    if (num >= 1_000_000_000) return parseResetTimestamp(num)
    return Math.round(now + num * 1000)
  }
  // Go-style duration like "1h2m3.5s", "6m0s", "250ms", "12s"
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gi
  let match
  let totalMs = 0
  let matched = false
  let consumed = ''
  while ((match = re.exec(text)) !== null) {
    matched = true
    consumed += match[0]
    const n = Number(match[1])
    const unit = match[2].toLowerCase()
    if (!Number.isFinite(n)) continue
    if (unit === 'ms') totalMs += n
    else if (unit === 's') totalMs += n * 1000
    else if (unit === 'm') totalMs += n * 60_000
    else if (unit === 'h') totalMs += n * 3_600_000
    else if (unit === 'd') totalMs += n * 86_400_000
  }
  if (matched && consumed.length === text.length && totalMs > 0) {
    return Math.round(now + totalMs)
  }
  return parseResetTimestamp(text)
}

/** Extract standardized rate-limit windows from HTTP response headers (OpenAI, Anthropic, Groq, etc.). */
export function extractRateLimitWindows(headers, now = Date.now()) {
  if (!headers || typeof headers.get !== 'function') return []
  const get = (names) => {
    for (const name of names) {
      const val = headers.get(name)
      if (val !== null && val !== undefined && String(val).trim() !== '') return String(val).trim()
    }
    return null
  }

  const windows = []
  const reqCap = parseNonNegNumber(get(['x-ratelimit-limit-requests', 'anthropic-ratelimit-requests-limit', 'ratelimit-limit']))
  const reqRem = parseNonNegNumber(get(['x-ratelimit-remaining-requests', 'anthropic-ratelimit-requests-remaining', 'ratelimit-remaining']))
  const reqReset = parseRateLimitReset(get(['x-ratelimit-reset-requests', 'anthropic-ratelimit-requests-reset', 'ratelimit-reset']), now)
  if (reqCap !== null && reqCap > 0 && reqRem !== null) {
    windows.push(makeWindow({
      id: 'ratelimit-requests',
      window: 'other',
      label: 'Request rate limit',
      cap: reqCap,
      remaining: Math.min(reqCap, reqRem),
      used: Math.max(0, reqCap - reqRem),
      unitKind: 'requests',
      nextResetTime: reqReset,
    }))
  }

  const tokCap = parseNonNegNumber(get(['x-ratelimit-limit-tokens', 'anthropic-ratelimit-tokens-limit']))
  const tokRem = parseNonNegNumber(get(['x-ratelimit-remaining-tokens', 'anthropic-ratelimit-tokens-remaining']))
  const tokReset = parseRateLimitReset(get(['x-ratelimit-reset-tokens', 'anthropic-ratelimit-tokens-reset']), now)
  if (tokCap !== null && tokCap > 0 && tokRem !== null) {
    windows.push(makeWindow({
      id: 'ratelimit-tokens',
      window: 'other',
      label: 'Token rate limit',
      cap: tokCap,
      remaining: Math.min(tokCap, tokRem),
      used: Math.max(0, tokCap - tokRem),
      unitKind: 'tokens',
      nextResetTime: tokReset,
    }))
  }

  return windows
}

/** Validate a remote HTTPS baseURL (blocks loopback/private/non-HTTPS for safe billing probes). */
export function safeHttpsOrigin(baseURL) {
  if (typeof baseURL !== 'string' || baseURL.trim() === '') return null
  try {
    const parsed = new URL(baseURL.trim())
    if (parsed.protocol !== 'https:') return null
    if (parsed.username !== '' || parsed.password !== '') return null
    const host = parsed.hostname.toLowerCase()
    if (
      host === 'localhost'
      || host.endsWith('.localhost')
      || host === '127.0.0.1'
      || host === '::1'
      || host === '0.0.0.0'
      || /^10\./.test(host)
      || /^192\.168\./.test(host)
      || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      || /^169\.254\./.test(host)
    ) {
      return null
    }
    return parsed.origin
  } catch {
    return null
  }
}

export function isLocalBaseURL(baseURL) {
  if (typeof baseURL !== 'string' || baseURL.trim() === '') return false
  try {
    const parsed = new URL(baseURL.trim())
    const host = parsed.hostname.toLowerCase()
    return (
      host === 'localhost'
      || host.endsWith('.localhost')
      || host === '127.0.0.1'
      || host === '::1'
      || host === '[::1]'
      || host === '0.0.0.0'
    )
  } catch {
    return false
  }
}

/** Parse credit_grants / balance JSON from OpenAI-compatible gateways (One-API, New-API, DeepSeek-style proxies). */
export function parseGatewayBillingPayload(body) {
  if (!body || typeof body !== 'object') return null

  // 1. OpenAI-style credit_grants (`total_available`, `total_granted`, `total_used`)
  const totalAvailable = parseFiniteNumber(body.total_available ?? body.data?.total_available)
  const totalGranted = parseFiniteNumber(body.total_granted ?? body.data?.total_granted)
  const totalUsed = parseFiniteNumber(body.total_used ?? body.data?.total_used)
  if (totalAvailable !== null || (totalGranted !== null && totalUsed !== null)) {
    const avail = totalAvailable ?? Math.max(0, totalGranted - totalUsed)
    const breakdown = []
    if (totalGranted !== null) breakdown.push({ key: 'granted', label: 'Total credits', value: formatCurrency(totalGranted, 'USD') })
    if (totalUsed !== null) breakdown.push({ key: 'used', label: 'Total used', value: formatCurrency(totalUsed, 'USD') })
    return {
      currency: 'USD',
      total: Math.max(0, Math.round(avail * 100) / 100),
      available: avail > 0,
      breakdown,
    }
  }

  // 2. DeepSeek-style `balance_infos`
  if (Array.isArray(body.balance_infos) && body.balance_infos.length > 0) {
    const primary = body.balance_infos.find(b => String(b?.currency).toUpperCase() === 'USD') ?? body.balance_infos[0]
    const total = parseFiniteNumber(primary?.total_balance)
    if (total !== null) {
      const currency = String(primary?.currency || 'USD').toUpperCase()
      return {
        currency,
        total: Math.max(0, total),
        available: body.is_available !== false && total > 0,
        breakdown: [],
      }
    }
  }

  // 3. Generic `{ data: { available_balance } }` (Moonshot/SiliconFlow-style)
  const availBal = parseFiniteNumber(body.data?.available_balance ?? body.available_balance)
  if (availBal !== null) {
    const currency = String(body.data?.currency ?? body.currency ?? 'USD').toUpperCase()
    return {
      currency,
      total: Math.max(0, availBal),
      available: availBal > 0,
      breakdown: [],
    }
  }

  return null
}

/**
 * One-time-per-key-fingerprint billing probe for unknown third-party HTTPS gateways.
 * Never probes well-known cloud hosts that lack billing endpoints, never follows redirects,
 * and caches negative results for 6 hours so repeated refreshes make zero extra requests.
 */
export async function probeGatewayBilling(origin, apiKey, runtime) {
  if (!origin || !apiKey) return null
  let host
  try { host = new URL(origin).hostname.toLowerCase() } catch { return null }
  if (NON_BILLING_HOSTS.has(host)) return null

  const state = runtime.providerState instanceof Map ? runtime.providerState : null
  const fp = createHash('sha256').update(`${origin}\0${apiKey}`).digest('hex').slice(0, 16)
  const probeKey = `gateway-billing-probe:${origin}:${fp}`
  const now = Date.now()
  const cached = state?.get(probeKey)

  if (cached && cached.expiresAt > now) {
    if (cached.path === null) return null
    // Re-query the single discovered working endpoint directly.
    try {
      const timeout = AbortSignal.timeout(Math.min(runtime.timeoutMs ?? 8000, 8000))
      const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
      const res = await fetch(`${origin}${cached.path}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        redirect: 'error',
        signal,
      })
      if (res.ok) {
        const parsed = parseGatewayBillingPayload(await res.json())
        if (parsed) return parsed
      } else {
        await res.body?.cancel?.().catch?.(() => {})
      }
    } catch {
      // Fall through cleanly to local ledger
    }
    return null
  }

  const paths = ['/v1/dashboard/billing/credit_grants', '/dashboard/billing/credit_grants', '/user/balance']
  for (const path of paths) {
    if (runtime.signal?.aborted) return null
    try {
      const timeout = AbortSignal.timeout(Math.min(runtime.timeoutMs ?? 5000, 4000))
      const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
      const res = await fetch(`${origin}${path}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        redirect: 'error',
        signal,
      })
      if (res.ok) {
        const parsed = parseGatewayBillingPayload(await res.json())
        if (parsed) {
          state?.set(probeKey, { path, expiresAt: now + PROBE_TTL_MS })
          return parsed
        }
      } else {
        await res.body?.cancel?.().catch?.(() => {})
      }
    } catch {
      // Ignore probe error and try next candidate path.
    }
  }

  state?.set(probeKey, { path: null, expiresAt: now + PROBE_TTL_MS })
  return null
}

function budgetWindowKind(period) {
  if (period === 'daily') return 'daily'
  if (period === 'weekly') return 'weekly'
  if (period === 'monthly') return 'monthly'
  return 'other'
}

function budgetWindowLabel(period) {
  if (period === 'prepaid') return 'Prepaid credit'
  if (period === 'monthly') return 'Monthly budget'
  if (period === 'weekly') return 'Weekly budget'
  if (period === 'daily') return 'Daily budget'
  return 'Budget'
}

function formatTokenCount(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.round(n))
}

/**
 * Assemble a normalized snapshot from budget + ledger/authoritative spend + optional live telemetry.
 * Shared by `openai` and `metered-api` so UX and `agent-factory` contracts stay 100% consistent.
 */
export function buildMeteredSnapshot({
  providerId,
  adapter,
  providerName,
  origin = null,
  plan = 'API Key',
  account = null,
  stats = null,
  authoritativeSpend = null,
  budget = null,
  headerWindows = [],
  telemetry = null,
  now = Date.now(),
}) {
  const effectiveToday = authoritativeSpend?.todayUsd ?? stats?.todayUsd ?? 0
  const effectiveWeek = authoritativeSpend?.weekUsd ?? stats?.weekUsd ?? 0
  const effectiveMonth = authoritativeSpend?.monthUsd ?? stats?.monthUsd ?? 0
  const effectiveTotal = stats?.totalUsd ?? effectiveMonth

  const extras = []
  if (effectiveToday > 0 || authoritativeSpend) {
    extras.push({ kind: 'spend', label: 'Today', value: formatCurrency(effectiveToday, 'USD') })
  }
  if (effectiveWeek > 0 || authoritativeSpend) {
    extras.push({ kind: 'spend', label: 'This week', value: formatCurrency(effectiveWeek, 'USD') })
  }
  if (effectiveMonth > 0 || authoritativeSpend) {
    extras.push({ kind: 'spend', label: 'This month', value: formatCurrency(effectiveMonth, 'USD') })
  }
  if (stats?.requests > 0) {
    const tokStr = formatTokenCount(stats.totalTokens)
    extras.push({
      kind: 'info',
      label: 'Tracked usage',
      value: tokStr ? `${stats.requests} req · ${tokStr} tok` : `${stats.requests} req`,
    })
  }
  if (telemetry?.rateLimit && telemetry.rateLimit.observedAt && (now - telemetry.rateLimit.observedAt) < RATE_LIMIT_STALE_MS) {
    if (telemetry.rateLimit.resetAt && telemetry.rateLimit.resetAt > now) {
      extras.push({
        kind: 'info',
        label: 'Rate limit',
        value: `429 active`,
      })
    }
  }

  const isExhausted = Boolean(
    telemetry?.exhausted
    && telemetry.exhausted.observedAt
    && (now - telemetry.exhausted.observedAt) < EXHAUSTED_STALE_MS,
  )

  const liveRateWindow = telemetry?.rateLimit
    && telemetry.rateLimit.resetAt
    && telemetry.rateLimit.resetAt > now
    ? makeWindow({
        id: `${adapter}-live-429`,
        window: 'other',
        label: 'Rate limit cooldown',
        remainingPercent: 0,
        usedPercent: 100,
        unitKind: 'percent',
        nextResetTime: telemetry.rateLimit.resetAt,
      })
    : null

  // 1. Quota-exhausted signal observed on live stream (`insufficient_quota` / `credit_balance_exhausted`)
  if (isExhausted) {
    const exhaustedWin = makeWindow({
      id: `${adapter}-exhausted`,
      window: 'other',
      label: budget ? budgetWindowLabel(budget.period) : 'API Credit Balance',
      cap: budget?.amountUsd ?? null,
      used: budget?.amountUsd ?? null,
      remaining: budget ? 0 : null,
      remainingPercent: 0,
      usedPercent: 100,
      unitKind: budget ? 'usd' : 'percent',
    })
    return makeSnapshot({
      providerId,
      adapter,
      providerName,
      kind: 'windows',
      plan: 'Quota Exhausted',
      account,
      windows: [exhaustedWin, ...headerWindows],
      extras,
      origin,
    })
  }

  // 2. User-configured (or config-declared) prepaid credit / periodic USD budget -> progress ring + remaining %!
  if (budget && typeof budget.amountUsd === 'number' && budget.amountUsd > 0) {
    let spentInPeriod = 0
    if (budget.period === 'prepaid') {
      const localDelta = Math.max(0, effectiveTotal - (budget.baselineSpendUsd ?? 0))
      spentInPeriod = authoritativeSpend && authoritativeSpend.monthUsd > localDelta
        ? authoritativeSpend.monthUsd
        : localDelta
    } else if (budget.period === 'monthly') {
      spentInPeriod = effectiveMonth
    } else if (budget.period === 'weekly') {
      spentInPeriod = effectiveWeek
    } else if (budget.period === 'daily') {
      spentInPeriod = effectiveToday
    }

    const used = Math.round(Math.min(budget.amountUsd, Math.max(0, spentInPeriod)) * 100) / 100
    const remaining = Math.round(Math.max(0, budget.amountUsd - spentInPeriod) * 100) / 100
    const budgetWin = makeWindow({
      id: `${adapter}-budget-${budget.period}`,
      window: budgetWindowKind(budget.period),
      label: budgetWindowLabel(budget.period),
      cap: budget.amountUsd,
      used,
      remaining,
      unitKind: 'usd',
      nextResetTime: nextBudgetResetTime(budget.period, now),
    })

    const windows = [budgetWin]
    if (liveRateWindow) windows.push(liveRateWindow)
    const secondaryGroups = headerWindows.length > 0
      ? [{ id: `${adapter}-ratelimits`, name: 'Live rate limits', modelsSummary: null, windows: headerWindows }]
      : []

    return makeSnapshot({
      providerId,
      adapter,
      providerName,
      kind: 'windows',
      plan: budget.period === 'prepaid' ? 'Prepaid Credit' : `${budget.period[0].toUpperCase()}${budget.period.slice(1)} Budget`,
      account,
      windows,
      secondaryGroups,
      extras,
      origin,
    })
  }

  // 3. Active 429 cooldown or live RPM/TPM headers when no USD budget is configured
  if (liveRateWindow || headerWindows.length > 0) {
    const windows = [...(liveRateWindow ? [liveRateWindow] : []), ...headerWindows]
    return makeSnapshot({
      providerId,
      adapter,
      providerName,
      kind: 'windows',
      plan: liveRateWindow ? 'Rate Limited' : plan,
      account,
      windows,
      extras,
      origin,
    })
  }

  // 4. Default honest Spend-only view (compatible with OpenRouter spend mode & agent-factory `isQuotaHealthy`)
  const primarySpent = authoritativeSpend ? effectiveMonth : effectiveTotal
  const breakdown = []
  if (effectiveToday > 0) breakdown.push({ key: 'today', label: 'Today', value: formatCurrency(effectiveToday, 'USD') })
  if (effectiveWeek > 0) breakdown.push({ key: 'week', label: 'This week', value: formatCurrency(effectiveWeek, 'USD') })
  if (effectiveMonth > 0) breakdown.push({ key: 'month', label: 'This month', value: formatCurrency(effectiveMonth, 'USD') })

  return makeSnapshot({
    providerId,
    adapter,
    providerName,
    kind: 'balance',
    plan,
    account,
    balance: {
      available: true,
      currency: 'USD',
      total: null,
      spent: Math.round(nonNegNumber(primarySpent) * 10000) / 10000,
      mode: 'spend',
      formatted: formatCurrency(primarySpent, 'USD'),
      breakdown,
    },
    extras: breakdown.length > 0 ? extras.filter(e => e.kind !== 'spend') : extras,
    origin,
  })
}
