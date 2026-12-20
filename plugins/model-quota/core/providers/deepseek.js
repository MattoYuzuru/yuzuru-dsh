/**
 * DeepSeek API account balance adapter (`GET https://api.deepseek.com/user/balance`).
 */

import { createNoKeyError, handleHttpError } from '../http.js'
import { formatCurrency, makeSnapshot, parseFiniteNumber } from '../schema.js'

export const ADAPTER_ID = 'deepseek'
const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance'

export function normalizeDeepSeekBalance(body, { providerId = 'deepseek', providerName = 'DeepSeek API' } = {}) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.balance_infos)) {
    throw new TypeError('Expected DeepSeek balance_infos array')
  }
  // Prefer USD entry if present, else the first available currency.
  const primary = body.balance_infos.find(b => String(b?.currency).toUpperCase() === 'USD')
    ?? body.balance_infos[0]
    ?? null
  const currency = primary?.currency ? String(primary.currency).toUpperCase() : 'USD'
  const total = parseFiniteNumber(primary?.total_balance)
  const toppedUp = parseFiniteNumber(primary?.topped_up_balance)
  const granted = parseFiniteNumber(primary?.granted_balance)
  const available = body.is_available !== false

  const breakdown = []
  if (toppedUp !== null) breakdown.push({ key: 'toppedUp', label: 'Topped up', value: formatCurrency(toppedUp, currency) })
  if (granted !== null) breakdown.push({ key: 'granted', label: 'Granted', value: formatCurrency(granted, currency) })

  const extras = []
  for (const info of body.balance_infos) {
    if (info === primary) continue
    const otherTotal = parseFiniteNumber(info?.total_balance)
    if (otherTotal !== null) {
      extras.push({
        kind: 'currency',
        label: String(info.currency || 'Balance').toUpperCase(),
        value: formatCurrency(otherTotal, info.currency),
      })
    }
  }

  return makeSnapshot({
    providerId,
    adapter: ADAPTER_ID,
    providerName,
    kind: 'balance',
    plan: available ? 'API Balance' : 'Unavailable',
    balance: {
      available,
      currency,
      total,
      toppedUp,
      granted,
      formatted: formatCurrency(total, currency),
      breakdown,
    },
    extras,
    origin: 'https://api.deepseek.com',
  })
}

export async function fetchDeepSeekQuota(target, runtime) {
  const apiKeyEnv = target.apiKeyEnv || 'DEEPSEEK_API_KEY'
  const hit = await runtime.credentials?.resolve?.(apiKeyEnv)
  const key = typeof hit?.value === 'string' ? hit.value.trim() : ''
  if (key === '') {
    throw createNoKeyError(apiKeyEnv)
  }
  const timeout = AbortSignal.timeout(runtime.timeoutMs)
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
  const response = await fetch(DEEPSEEK_BALANCE_URL, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    await handleHttpError(response, {
      providerLabel: 'DeepSeek balance endpoint',
      noAuthMessage: `DeepSeek rejected API key "${apiKeyEnv}" (HTTP ${response.status}). Check your key in Settings → Models.`,
    })
  }
  const body = await response.json()
  const snapshot = normalizeDeepSeekBalance(body, {
    providerId: target.providerId,
    providerName: target.providerName || 'DeepSeek API',
  })
  return { raw: body, project: () => snapshot }
}
