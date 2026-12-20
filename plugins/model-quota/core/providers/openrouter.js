/**
 * OpenRouter quota & credit balance adapter (`GET https://openrouter.ai/api/v1/key`
 * and optional `GET https://openrouter.ai/api/v1/credits`).
 */

import { createNoKeyError, handleHttpError } from '../http.js'
import { formatCurrency, makeSnapshot, makeWindow, nonNegNumber } from '../schema.js'

export const ADAPTER_ID = 'openrouter'
const KEY_URL = 'https://openrouter.ai/api/v1/key'
const CREDITS_URL = 'https://openrouter.ai/api/v1/credits'

function resetWindowKind(reset) {
  const r = String(reset ?? '').toLowerCase()
  if (r === 'daily') return 'daily'
  if (r === 'weekly') return 'weekly'
  if (r === 'monthly') return 'monthly'
  return 'other'
}

export function normalizeOpenRouter(keyBody, creditsBody, { providerId = 'openrouter', providerName = 'OpenRouter' } = {}) {
  const data = keyBody?.data
  if (!data || typeof data !== 'object') throw new TypeError('Expected OpenRouter key data object')
  const limit = nonNegNumber(data.limit)
  const remaining = nonNegNumber(data.limit_remaining)
  const usage = nonNegNumber(data.usage)
  const usageDaily = nonNegNumber(data.usage_daily)
  const usageWeekly = nonNegNumber(data.usage_weekly)
  const usageMonthly = nonNegNumber(data.usage_monthly)

  const extras = []
  if (usageDaily !== null) extras.push({ kind: 'spend', label: 'Today', value: formatCurrency(usageDaily, 'USD') })
  if (usageWeekly !== null) extras.push({ kind: 'spend', label: 'This week', value: formatCurrency(usageWeekly, 'USD') })
  if (usageMonthly !== null) extras.push({ kind: 'spend', label: 'This month', value: formatCurrency(usageMonthly, 'USD') })

  if (limit !== null && limit > 0) {
    const used = remaining !== null ? Math.max(0, limit - remaining) : usage
    const win = makeWindow({
      id: 'openrouter-key-limit',
      window: resetWindowKind(data.limit_reset),
      label: data.limit_reset ? `${String(data.limit_reset)} limit` : 'Key limit',
      cap: limit,
      used,
      remaining: remaining ?? (used !== null ? Math.max(0, limit - used) : null),
      unitKind: 'usd',
    })
    return makeSnapshot({
      providerId,
      adapter: ADAPTER_ID,
      providerName,
      kind: 'windows',
      plan: data.is_free_tier ? 'Free Tier' : 'API Key Limit',
      windows: [win],
      extras,
      origin: 'https://openrouter.ai',
    })
  }

  const totalCredits = nonNegNumber(creditsBody?.data?.total_credits)
  const totalUsage = nonNegNumber(creditsBody?.data?.total_usage) ?? usage
  const availCredits = totalCredits !== null && totalUsage !== null ? Math.max(0, totalCredits - totalUsage) : null
  const breakdown = []
  if (totalCredits !== null) breakdown.push({ key: 'purchased', label: 'Total credits', value: formatCurrency(totalCredits, 'USD') })
  if (totalUsage !== null) breakdown.push({ key: 'used', label: 'Total used', value: formatCurrency(totalUsage, 'USD') })

  if (availCredits !== null) {
    return makeSnapshot({
      providerId,
      adapter: ADAPTER_ID,
      providerName,
      kind: 'balance',
      plan: data.is_free_tier ? 'Free Tier' : 'Credits',
      balance: {
        available: availCredits > 0,
        currency: 'USD',
        total: availCredits,
        formatted: formatCurrency(availCredits, 'USD'),
        breakdown,
      },
      extras,
      origin: 'https://openrouter.ai',
    })
  }

  // `/api/v1/credits` unavailable (e.g. non-management key): never relabel lifetime spend as available balance!
  return makeSnapshot({
    providerId,
    adapter: ADAPTER_ID,
    providerName,
    kind: 'balance',
    plan: data.is_free_tier ? 'Free Tier' : 'API Key Usage',
    balance: {
      available: true,
      currency: 'USD',
      total: null,
      spent: totalUsage,
      mode: 'spend',
      formatted: formatCurrency(totalUsage, 'USD'),
      breakdown,
    },
    extras,
    origin: 'https://openrouter.ai',
  })
}

export async function fetchOpenRouterQuota(target, runtime) {
  const apiKeyEnv = target.apiKeyEnv || 'OPENROUTER_API_KEY'
  const hit = await runtime.credentials?.resolve?.(apiKeyEnv)
  const key = typeof hit?.value === 'string' ? hit.value.trim() : ''
  if (key === '') {
    throw createNoKeyError(apiKeyEnv)
  }
  const timeout = AbortSignal.timeout(runtime.timeoutMs)
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
  const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' }
  const keyRes = await fetch(KEY_URL, { headers, redirect: 'error', signal })
  if (!keyRes.ok) {
    await handleHttpError(keyRes, {
      providerLabel: 'OpenRouter key endpoint',
      noAuthMessage: `OpenRouter rejected API key "${apiKeyEnv}" (HTTP ${keyRes.status}). Check your key in Settings → Models.`,
    })
  }
  const keyBody = await keyRes.json()
  let creditsBody = null
  try {
    // `/credits` may legitimately return 403 for non-management keys; do NOT treat 403 here as auth failure.
    const crRes = await fetch(CREDITS_URL, { headers, redirect: 'error', signal })
    if (crRes.ok) creditsBody = await crRes.json()
    else await crRes.body?.cancel?.()
  } catch {
    // Key endpoint alone is still valid.
  }
  const snapshot = normalizeOpenRouter(keyBody, creditsBody, {
    providerId: target.providerId,
    providerName: target.providerName || 'OpenRouter',
  })
  // If OpenRouter returned spend-only (no key limit and `/credits` unavailable) and the user
  // configured a local prepaid/periodic budget, project remaining credit from the live spend!
  if (snapshot.kind === 'balance' && snapshot.balance?.mode === 'spend') {
    const cacheKey = target.cacheKey || `openrouter:${apiKeyEnv}`
    const budget = runtime.ledger?.getBudget?.(cacheKey, target) ?? null
    if (budget && budget.amountUsd > 0) {
      const data = keyBody?.data ?? {}
      const localStats = runtime.ledger?.getStats?.(cacheKey) ?? null
      const spent = budget.period === 'daily'
        ? (nonNegNumber(data.usage_daily) ?? localStats?.todayUsd ?? 0)
        : budget.period === 'weekly'
          ? (nonNegNumber(data.usage_weekly) ?? localStats?.weekUsd ?? 0)
          : budget.period === 'monthly'
            ? (nonNegNumber(data.usage_monthly) ?? localStats?.monthUsd ?? 0)
            : Math.max(0, (localStats?.totalUsd ?? 0) - (budget.baselineSpendUsd ?? 0))
      const cap = budget.amountUsd
      const used = Math.round(Math.min(cap, Math.max(0, spent)) * 100) / 100
      const remaining = Math.round(Math.max(0, cap - spent) * 100) / 100
      const win = makeWindow({
        id: `openrouter-budget-${budget.period}`,
        window: budget.period === 'prepaid' ? 'other' : budget.period,
        label: budget.period === 'prepaid' ? 'Prepaid credit' : `${budget.period[0].toUpperCase()}${budget.period.slice(1)} budget`,
        cap,
        used,
        remaining,
        unitKind: 'usd',
      })
      const budgeted = makeSnapshot({
        providerId: target.providerId,
        adapter: ADAPTER_ID,
        providerName: target.providerName || 'OpenRouter',
        kind: 'windows',
        plan: budget.period === 'prepaid' ? 'Prepaid Credit' : `${budget.period[0].toUpperCase()}${budget.period.slice(1)} Budget`,
        windows: [win],
        extras: snapshot.extras,
        origin: 'https://openrouter.ai',
      })
      return { raw: { keyBody, creditsBody }, project: () => budgeted }
    }
  }
  return { raw: { keyBody, creditsBody }, project: () => snapshot }
}
