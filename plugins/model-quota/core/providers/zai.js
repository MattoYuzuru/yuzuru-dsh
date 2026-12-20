/**
 * Z.AI / BigModel GLM Coding Plan quota adapter.
 *
 * Supports both `https://api.z.ai` (international) and `https://open.bigmodel.cn` (CN),
 * handles BOTH `CREDIT_LIMIT` (current Z.AI schema) and `TOKENS_LIMIT` (legacy schema),
 * and keeps the API key strictly inside the Host.
 */

import { createNoKeyError, handleHttpError } from '../http.js'
import { makeSnapshot, makeWindow, nonNegNumber, parseResetTimestamp } from '../schema.js'

export const ADAPTER_ID = 'zai'
export const ZAI_QUOTA_PATH = '/api/monitor/usage/quota/limit'
export const ALLOWED_ZAI_ORIGINS = new Set(['https://api.z.ai', 'https://open.bigmodel.cn'])

export function resolveZaiOrigin(baseURL) {
  if (typeof baseURL !== 'string' || baseURL.trim() === '') return null
  try {
    const parsed = new URL(baseURL.trim())
    const origin = `${parsed.protocol}//${parsed.host}`
    if (ALLOWED_ZAI_ORIGINS.has(origin)) return origin
  } catch {
    // fall through
  }
  return null
}

function describeZaiLimit(limit, index) {
  if (limit === null || typeof limit !== 'object' || Array.isArray(limit)) return null
  const cap = nonNegNumber(limit.usage)
  const used = nonNegNumber(limit.currentValue)
  const remaining = nonNegNumber(limit.remaining) ?? (cap !== null && used !== null ? Math.max(0, cap - used) : null)
  const nextResetTime = parseResetTimestamp(limit.nextResetTime)
  const numberRaw = nonNegNumber(limit.number)
  const unit = nonNegNumber(limit.unit)
  const type = typeof limit.type === 'string' ? limit.type : null

  let window = 'other'
  let durationSeconds = null
  const isQuotaWindow = type === 'TOKENS_LIMIT' || type === 'CREDIT_LIMIT' || type === null
  if (isQuotaWindow) {
    if (unit === 3 && numberRaw === 5) {
      window = 'fiveHour'
      durationSeconds = 5 * 3600
    } else if (unit === 6) {
      window = 'weekly'
      durationSeconds = (numberRaw ?? 1) * 7 * 86_400
    } else if (unit === 4 && numberRaw === 1) {
      window = 'daily'
      durationSeconds = 86_400
    } else if (unit === 5 && numberRaw === 1) {
      window = 'monthly'
      durationSeconds = 30 * 86_400
    }
  }

  const supplied = nonNegNumber(limit.percentage)
  const estimated = cap !== null && cap > 0 && used !== null ? nonNegNumber((used / cap) * 100) : null
  const usedPercent = supplied ?? estimated

  return makeWindow({
    id: `${window}-${index}`,
    window,
    durationSeconds,
    unit,
    number: numberRaw,
    type,
    cap,
    used,
    remaining,
    usedPercent,
    unitKind: type === 'TOKENS_LIMIT' ? 'tokens' : 'credits',
    nextResetTime,
  })
}

export function normalizeZaiQuota(body, { providerId = 'zai', providerName = 'Z.AI GLM Coding Plan', origin = 'https://api.z.ai' } = {}) {
  const data = body?.data
  if (!Array.isArray(data?.limits)) throw new TypeError('Expected data.limits')
  const windows = data.limits.map(describeZaiLimit).filter(Boolean)
  return makeSnapshot({
    providerId,
    adapter: ADAPTER_ID,
    providerName,
    kind: 'windows',
    plan: typeof data.level === 'string' ? data.level : null,
    windows,
    origin,
  })
}

export async function fetchZaiQuota(target, runtime) {
  const origin = resolveZaiOrigin(target.baseURL || 'https://api.z.ai')
  if (!origin) {
    throw new Error('Z.AI baseURL must be https://api.z.ai or https://open.bigmodel.cn')
  }
  const apiKeyEnv = target.apiKeyEnv || (origin === 'https://open.bigmodel.cn' ? 'ZAI_CODING_CN_API_KEY' : 'ZAI_API_KEY')
  const hit = await runtime.credentials?.resolve?.(apiKeyEnv)
  const key = typeof hit?.value === 'string' ? hit.value.trim() : ''
  if (key === '') {
    throw createNoKeyError(apiKeyEnv)
  }

  const timeout = AbortSignal.timeout(runtime.timeoutMs)
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
  const response = await fetch(`${origin}${ZAI_QUOTA_PATH}`, {
    headers: { Authorization: key, Accept: 'application/json' },
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    await handleHttpError(response, {
      providerLabel: 'The quota endpoint',
      noAuthMessage: `Z.AI rejected credentials for "${apiKeyEnv}" (HTTP ${response.status}). Check your API key in Settings → Models.`,
    })
  }
  const body = await response.json()
  if (body?.success === false || (body?.code !== undefined && body.code !== 200)) {
    throw new Error('Z.AI rejected the quota request.')
  }
  const snapshot = normalizeZaiQuota(body, {
    providerId: target.providerId,
    providerName: target.providerName || 'Z.AI GLM Coding Plan',
    origin,
  })
  return { raw: body, project: () => snapshot }
}
