/**
 * Moonshot AI balance adapter (`GET https://api.moonshot.ai/v1/users/me/balance`
 * and CN `https://api.moonshot.cn/v1/users/me/balance`).
 */

import { createNoKeyError, handleHttpError } from '../http.js'
import { formatCurrency, makeSnapshot, parseFiniteNumber } from '../schema.js'

export const ADAPTER_ID = 'moonshot'
const ORIGINS = {
  global: 'https://api.moonshot.ai',
  cn: 'https://api.moonshot.cn',
}
const BALANCE_PATH = '/v1/users/me/balance'

function isMoonshotCn(target) {
  return String(target?.providerId ?? '').toLowerCase().includes('-cn')
    || String(target?.baseURL ?? '').toLowerCase().includes('moonshot.cn')
}

export function normalizeMoonshotBalance(body, {
  providerId = 'moonshotai',
  providerName = 'Moonshot AI',
  origin = ORIGINS.global,
} = {}) {
  const data = body?.data
  if (!data || typeof data !== 'object') {
    throw new TypeError('Expected Moonshot balance data object')
  }
  const currency = origin === ORIGINS.cn ? 'CNY' : 'USD'
  const total = parseFiniteNumber(data.available_balance)
  const cash = parseFiniteNumber(data.cash_balance)
  const voucher = parseFiniteNumber(data.voucher_balance)
  const available = body.status !== false && (total === null || total > 0)

  const breakdown = []
  if (cash !== null) breakdown.push({ key: 'toppedUp', label: 'Topped up', value: formatCurrency(cash, currency) })
  if (voucher !== null) breakdown.push({ key: 'granted', label: 'Granted', value: formatCurrency(voucher, currency) })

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
      ...(cash !== null ? { toppedUp: cash } : {}),
      ...(voucher !== null ? { granted: voucher } : {}),
      formatted: formatCurrency(total, currency),
      breakdown,
    },
    origin,
  })
}

export async function fetchMoonshotQuota(target, runtime) {
  const isCn = isMoonshotCn(target)
  const origin = isCn ? ORIGINS.cn : ORIGINS.global
  const apiKeyEnv = target.apiKeyEnv || 'MOONSHOT_API_KEY'
  const hit = await runtime.credentials?.resolve?.(apiKeyEnv)
  const key = typeof hit?.value === 'string' ? hit.value.trim() : ''
  if (key === '') {
    throw createNoKeyError(apiKeyEnv)
  }

  const timeout = AbortSignal.timeout(runtime.timeoutMs)
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
  const response = await fetch(`${origin}${BALANCE_PATH}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    await handleHttpError(response, {
      providerLabel: 'Moonshot balance endpoint',
      noAuthMessage: `Moonshot rejected API key "${apiKeyEnv}" (HTTP ${response.status}). Check your key in Settings → Models.`,
    })
  }
  const body = await response.json()
  const snapshot = normalizeMoonshotBalance(body, {
    providerId: target.providerId,
    providerName: target.providerName || 'Moonshot AI',
    origin,
  })
  return { raw: body, project: () => snapshot }
}

export const moonshotAdapter = {
  id: ADAPTER_ID,
  label: 'Moonshot AI',
  shortLabel: 'Moonshot',
  priority: 10,
  transport: 'http',
  supportsBudget: false,
  match(descriptor) {
    const id = String(descriptor.providerId ?? descriptor.id ?? '').toLowerCase()
    const baseURL = String(descriptor.baseURL ?? '').toLowerCase()
    const apiKeyEnv = String(descriptor.apiKeyEnv ?? '').trim().toUpperCase()
    if (id === 'moonshotai' || id === 'moonshotai-cn' || id === 'moonshot' || id.startsWith('moonshot-')) return 85
    if (baseURL.includes('api.moonshot.ai') || baseURL.includes('api.moonshot.cn')) return 85
    if (apiKeyEnv === 'MOONSHOT_API_KEY') return 80
    return 0
  },
  cacheKey(target) {
    const isCn = isMoonshotCn(target)
    return `moonshot:${isCn ? 'cn' : 'global'}:${target.apiKeyEnv || 'MOONSHOT_API_KEY'}`
  },
  fetch: fetchMoonshotQuota,
}
