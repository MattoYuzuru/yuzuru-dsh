/**
 * OpenAI Platform API quota, costs, and budget adapter (`openai`, `OPENAI_API_KEY`).
 *
 * Clean, honest multi-capability strategy (zero hacks):
 *  1. If an OpenAI Admin API key (`sk-admin-...` or `OPENAI_ADMIN_KEY`) is configured,
 *     queries official `GET https://api.openai.com/v1/organization/costs` for authoritative
 *     daily/weekly/monthly USD spend.
 *  2. Otherwise validates standard `OPENAI_API_KEY` via zero-cost `GET <origin>/v1/models`,
 *     extracting any `x-ratelimit-*` headers and checking auth health (`401/403 -> quota/no-auth`).
 *     For third-party OpenAI-compatible gateways (non-`api.openai.com` HTTPS origins), also
 *     runs a 1-time safe same-origin billing probe (`/v1/dashboard/billing/credit_grants`, `/user/balance`).
 *  3. Combines with live `llm/stream` spend/token accounting, live 429/`insufficient_quota`
 *     telemetry, and optional prepaid/periodic USD budget (e.g. `$200`) set in config or UI!
 */

import { createNoKeyError, handleHttpError } from '../http.js'
import { formatCurrency, makeSnapshot, parseFiniteNumber } from '../schema.js'
import {
  buildMeteredSnapshot,
  extractRateLimitWindows,
  probeGatewayBilling,
  safeHttpsOrigin,
} from './metered-shared.js'

export const ADAPTER_ID = 'openai'
export const DEFAULT_ORIGIN = 'https://api.openai.com'
export const DEFAULT_API_KEY_ENV = 'OPENAI_API_KEY'
export const DEFAULT_ADMIN_KEY_ENV = 'OPENAI_ADMIN_KEY'

function resolveOpenAiOrigin(baseURL) {
  if (typeof baseURL !== 'string' || baseURL.trim() === '') return DEFAULT_ORIGIN
  return safeHttpsOrigin(baseURL) ?? DEFAULT_ORIGIN
}

export function resolveOpenAiModelsUrl(baseURL) {
  if (typeof baseURL !== 'string' || baseURL.trim() === '') {
    return `${DEFAULT_ORIGIN}/v1/models`
  }
  const origin = safeHttpsOrigin(baseURL)
  if (!origin) {
    throw new Error('OpenAI baseURL must be a public HTTPS URL without credentials.')
  }
  const parsed = new URL(baseURL.trim())
  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  const modelsPath = /(?:^|\/)v1$/i.test(normalizedPath)
    ? `${normalizedPath}/models`
    : (normalizedPath && normalizedPath !== '/' ? `${normalizedPath}/v1/models` : '/v1/models')
  return `${origin}${modelsPath}`
}

/** Parse OpenAI `GET /v1/organization/costs` buckets into today / 7d / month USD totals. */
export function parseOpenAiCosts(body, now = Date.now()) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.data)) {
    throw new TypeError('Expected OpenAI organization costs data array')
  }
  const nowDate = new Date(now)
  const todayStartSec = Math.floor(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate()) / 1000)
  const weekStartSec = todayStartSec - 6 * 86_400
  const monthStartSec = Math.floor(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1) / 1000)

  let todayUsd = 0
  let weekUsd = 0
  let monthUsd = 0

  for (const bucket of body.data) {
    if (!bucket || typeof bucket !== 'object') continue
    const startTime = parseFiniteNumber(bucket.start_time) ?? 0
    const results = Array.isArray(bucket.results) ? bucket.results : []
    let bucketSum = 0
    for (const r of results) {
      const val = parseFiniteNumber(r?.amount?.value)
      if (val !== null && val > 0) bucketSum += val
    }
    if (startTime >= monthStartSec) monthUsd += bucketSum
    if (startTime >= weekStartSec) weekUsd += bucketSum
    if (startTime >= todayStartSec) todayUsd += bucketSum
  }

  return {
    todayUsd: Math.round(todayUsd * 10_000) / 10_000,
    weekUsd: Math.round(weekUsd * 10_000) / 10_000,
    monthUsd: Math.round(monthUsd * 10_000) / 10_000,
  }
}

export function normalizeOpenAiQuota(data, {
  providerId = 'openai',
  providerName = 'OpenAI API',
  origin = DEFAULT_ORIGIN,
  now = Date.now(),
} = {}) {
  if (data?.gatewayBalance) {
    const gb = data.gatewayBalance
    return makeSnapshot({
      providerId,
      adapter: ADAPTER_ID,
      providerName,
      kind: 'balance',
      plan: 'API Balance',
      balance: {
        available: gb.available,
        currency: gb.currency,
        total: gb.total,
        formatted: formatCurrency(gb.total, gb.currency),
        breakdown: gb.breakdown ?? [],
      },
      origin,
    })
  }

  return buildMeteredSnapshot({
    providerId,
    adapter: ADAPTER_ID,
    providerName,
    origin,
    plan: data?.authoritativeSpend ? 'Organization Costs' : 'OpenAI API',
    stats: data?.stats ?? null,
    authoritativeSpend: data?.authoritativeSpend ?? null,
    budget: data?.budget ?? null,
    headerWindows: data?.headerWindows ?? [],
    telemetry: data?.telemetry ?? null,
    now,
  })
}

export async function fetchOpenAiQuota(target, runtime) {
  const modelsUrl = resolveOpenAiModelsUrl(target.baseURL)
  const origin = new URL(modelsUrl).origin
  const apiKeyEnv = target.apiKeyEnv || DEFAULT_API_KEY_ENV
  const adminKeyEnv = target.adminKeyEnv || DEFAULT_ADMIN_KEY_ENV

  const keyHit = await runtime.credentials?.resolve?.(apiKeyEnv)
  const apiKey = typeof keyHit?.value === 'string' ? keyHit.value.trim() : ''
  const adminHit = await runtime.credentials?.resolve?.(adminKeyEnv)
  const adminKey = (typeof adminHit?.value === 'string' && adminHit.value.trim() !== '')
    ? adminHit.value.trim()
    : (apiKey.startsWith('sk-admin-') ? apiKey : '')

  if (!apiKey && !adminKey) {
    throw createNoKeyError(apiKeyEnv)
  }

  const now = Date.now()
  const timeout = AbortSignal.timeout(runtime.timeoutMs)
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout

  let authoritativeSpend = null
  let headerWindows = []
  let gatewayBalance = null

  // 1. Official OpenAI Organization Costs API when an Admin key is available
  if (adminKey && origin === DEFAULT_ORIGIN) {
    const nowDate = new Date(now)
    const monthStartSec = Math.floor(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1) / 1000)
    const url = `${origin}/v1/organization/costs?start_time=${monthStartSec}&bucket_width=1d&limit=31`
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${adminKey}`, Accept: 'application/json' },
      redirect: 'error',
      signal,
    })
    if (res.ok) {
      headerWindows = extractRateLimitWindows(res.headers, now)
      authoritativeSpend = parseOpenAiCosts(await res.json(), now)
    } else if (!apiKey || apiKey === adminKey) {
      await handleHttpError(res, {
        providerLabel: 'OpenAI costs endpoint',
        noAuthMessage: `OpenAI rejected admin key "${adminKeyEnv}" (HTTP ${res.status}). Check your key in Settings → Models.`,
      })
    } else {
      await res.body?.cancel?.().catch?.(() => {})
    }
  }

  // 2. Standard OpenAI API key health check (`GET <origin><normalizedPath>/models`) + rate-limit header capture
  if (!authoritativeSpend && apiKey) {
    const res = await fetch(modelsUrl, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      redirect: 'error',
      signal,
    })
    if (res.status === 401 || res.status === 403) {
      await handleHttpError(res, {
        providerLabel: 'OpenAI API',
        noAuthMessage: `OpenAI rejected API key "${apiKeyEnv}" (HTTP ${res.status}). Check your key in Settings → Models.`,
      })
    }
    if (res.ok) {
      headerWindows = extractRateLimitWindows(res.headers, now)
      await res.body?.cancel?.().catch?.(() => {})
    } else if (res.status === 429 || res.status >= 500) {
      await handleHttpError(res, { providerLabel: 'OpenAI API' })
    } else {
      await res.body?.cancel?.().catch?.(() => {})
    }

    // 3. For third-party OpenAI-compatible proxies/gateways (non-api.openai.com), probe billing once!
    if (origin !== DEFAULT_ORIGIN && target.probeBilling !== false) {
      gatewayBalance = await probeGatewayBilling(origin, apiKey, runtime)
    }
  }

  const cacheKey = target.cacheKey || `openai:${origin}:${apiKeyEnv}`
  const providerName = target.providerName || 'OpenAI API'
  const project = () => normalizeOpenAiQuota(
    {
      authoritativeSpend,
      headerWindows,
      gatewayBalance,
      stats: runtime.ledger?.getStats?.(cacheKey) ?? null,
      budget: runtime.ledger?.getBudget?.(cacheKey, target) ?? null,
      telemetry: runtime.telemetry?.get?.(cacheKey) ?? null,
    },
    {
      providerId: target.providerId,
      providerName,
      origin,
    },
  )

  return {
    raw: { authoritativeSpend, gatewayBalance },
    project,
  }
}

export const openaiAdapter = {
  id: ADAPTER_ID,
  label: 'OpenAI API',
  shortLabel: 'OpenAI',
  priority: 3,
  transport: 'http',
  supportsBudget: true,
  match(descriptor) {
    const id = String(descriptor.providerId ?? descriptor.id ?? '').toLowerCase()
    const preset = String(descriptor.presetId ?? '').toLowerCase()
    const driver = String(descriptor.driver ?? '').toLowerCase()
    const baseURL = String(descriptor.baseURL ?? '').toLowerCase()
    const apiKeyEnv = String(descriptor.apiKeyEnv ?? '').trim().toUpperCase()

    // Never match ChatGPT/Codex OAuth routes (`codex`, `openai-codex`).
    if (driver === 'codex' || preset === 'codex' || id === 'codex' || id === 'openai-codex' || id.startsWith('codex-') || baseURL.includes('chatgpt.com/backend-api')) {
      return 0
    }
    if (preset === 'openai-api' || id === 'openai' || id === 'openai-api' || id === 'hub-openai') return 90
    if (baseURL.includes('api.openai.com')) return 90
    if (apiKeyEnv === DEFAULT_API_KEY_ENV || apiKeyEnv === DEFAULT_ADMIN_KEY_ENV) return 85
    return 0
  },
  cacheKey(target) {
    const origin = resolveOpenAiOrigin(target.baseURL)
    return `openai:${origin}:${target.apiKeyEnv || DEFAULT_API_KEY_ENV}`
  },
  matchesCredentialRef(refName, target) {
    return refName === (target?.apiKeyEnv || DEFAULT_API_KEY_ENV)
      || refName === (target?.adminKeyEnv || DEFAULT_ADMIN_KEY_ENV)
  },
  fetch: fetchOpenAiQuota,
}
