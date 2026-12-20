/**
 * MiniMax Coding Plan quota adapter (`minimax` & `minimax-cn`).
 */

import { createNoKeyError, handleHttpError } from '../http.js'
import { makeSnapshot, makeWindow, nonNegNumber, parseResetTimestamp } from '../schema.js'

export const ADAPTER_ID = 'minimax'
const ORIGINS = {
  global: 'https://www.minimax.io',
  cn: 'https://www.minimaxi.com',
}
const REMAINS_PATH = '/v1/api/openplatform/coding_plan/remains'

export function normalizeMiniMaxQuota(body, { providerId = 'minimax', providerName = 'MiniMax Coding Plan', origin = ORIGINS.global } = {}) {
  const list = body?.model_remains
  if (!Array.isArray(list)) throw new TypeError('Expected MiniMax model_remains array')
  const windows = list.map((item, idx) => {
    const cap = nonNegNumber(item?.current_interval_total_count)
    const remaining = nonNegNumber(item?.current_interval_usage_count)
    const used = cap !== null && remaining !== null ? Math.max(0, cap - remaining) : null
    const resetMs = parseResetTimestamp(item?.end_time)
      ?? (typeof item?.remains_time === 'number' && item.remains_time > 0 ? Date.now() + item.remains_time : null)
    return makeWindow({
      id: `minimax-${idx}`,
      window: 'fiveHour',
      label: typeof item?.model_name === 'string' && list.length > 1 ? item.model_name : null,
      durationSeconds: 18_000,
      cap,
      used,
      remaining,
      unitKind: 'requests',
      nextResetTime: resetMs,
    })
  })
  return makeSnapshot({
    providerId,
    adapter: ADAPTER_ID,
    providerName,
    kind: 'windows',
    plan: 'Coding Plan',
    windows,
    origin,
  })
}

export async function fetchMiniMaxQuota(target, runtime) {
  const isCn = String(target.providerId ?? '').includes('-cn') || String(target.baseURL ?? '').includes('minimaxi.com')
  const origin = isCn ? ORIGINS.cn : ORIGINS.global
  const apiKeyEnv = target.apiKeyEnv || (isCn ? 'MINIMAX_CN_API_KEY' : 'MINIMAX_API_KEY')
  const hit = await runtime.credentials?.resolve?.(apiKeyEnv)
  const key = typeof hit?.value === 'string' ? hit.value.trim() : ''
  if (!key) {
    throw createNoKeyError(apiKeyEnv)
  }
  const timeout = AbortSignal.timeout(runtime.timeoutMs)
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
  const response = await fetch(`${origin}${REMAINS_PATH}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    await handleHttpError(response, {
      providerLabel: 'MiniMax quota endpoint',
      noAuthMessage: `MiniMax rejected API key "${apiKeyEnv}" (HTTP ${response.status}). Check your key in Settings → Models.`,
    })
  }
  const body = await response.json()
  const snapshot = normalizeMiniMaxQuota(body, {
    providerId: target.providerId,
    providerName: target.providerName || 'MiniMax',
    origin,
  })
  return { raw: body, project: () => snapshot }
}
