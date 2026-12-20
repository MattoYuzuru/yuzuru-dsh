/**
 * Kimi For Coding subscription quota adapter (`GET https://api.kimi.com/coding/v1/usages`).
 */

import { createNoAuthError, handleHttpError } from '../http.js'
import { classifyDurationSeconds, makeSnapshot, makeWindow, parseNonNegNumber, parseResetTimestamp } from '../schema.js'

export const ADAPTER_ID = 'kimi'
const KIMI_USAGES_URL = 'https://api.kimi.com/coding/v1/usages'

function durationFromWindow(win) {
  const dur = parseNonNegNumber(win?.duration)
  if (dur === null) return null
  const unit = String(win?.timeUnit ?? '').toUpperCase()
  if (unit.includes('MINUTE')) return dur * 60
  if (unit.includes('HOUR')) return dur * 3600
  if (unit.includes('DAY')) return dur * 86_400
  if (unit.includes('WEEK')) return dur * 7 * 86_400
  return dur
}

export function normalizeKimiQuota(body, { providerId = 'kimi-coding', providerName = 'Kimi For Coding' } = {}) {
  if (!body || typeof body !== 'object') throw new TypeError('Expected Kimi usage JSON object')
  const windows = []
  if (body.usage && typeof body.usage === 'object') {
    const cap = parseNonNegNumber(body.usage.limit)
    const remaining = parseNonNegNumber(body.usage.remaining)
    const used = parseNonNegNumber(body.usage.used) ?? (cap !== null && remaining !== null ? Math.max(0, cap - remaining) : null)
    windows.push(makeWindow({
      id: 'kimi-weekly',
      window: 'weekly',
      cap,
      used,
      remaining,
      unitKind: 'credits',
      nextResetTime: parseResetTimestamp(body.usage.resetTime),
    }))
  }
  if (Array.isArray(body.limits)) {
    for (let i = 0; i < body.limits.length; i++) {
      const entry = body.limits[i]
      const detail = entry?.detail ?? entry
      if (!detail || typeof detail !== 'object') continue
      const durationSeconds = durationFromWindow(entry?.window)
      const cap = parseNonNegNumber(detail.limit)
      const remaining = parseNonNegNumber(detail.remaining)
      const used = parseNonNegNumber(detail.used) ?? (cap !== null && remaining !== null ? Math.max(0, cap - remaining) : null)
      windows.push(makeWindow({
        id: `kimi-limit-${i}`,
        window: classifyDurationSeconds(durationSeconds),
        durationSeconds,
        cap,
        used,
        remaining,
        unitKind: 'credits',
        nextResetTime: parseResetTimestamp(detail.resetTime),
      }))
    }
  }
  return makeSnapshot({
    providerId,
    adapter: ADAPTER_ID,
    providerName,
    kind: 'windows',
    plan: body.plan ?? 'Kimi Coding',
    windows,
    origin: 'https://api.kimi.com',
  })
}

export async function fetchKimiQuota(target, runtime) {
  let token = ''
  if (runtime.credentials?.readRecord) {
    try {
      const record = await runtime.credentials.readRecord(`llm-pi-ai/${target.providerId || 'kimi-coding'}`)
      if (record?.kind === 'grant' && record.payload?.access) {
        token = String(record.payload.access).trim()
      }
    } catch {
      // ignore
    }
  }
  if (!token) {
    const ref = target.apiKeyEnv || 'KIMI_API_KEY'
    const hit = await runtime.credentials?.resolve?.(ref)
    token = typeof hit?.value === 'string' ? hit.value.trim() : ''
  }
  if (!token) {
    throw createNoAuthError('Kimi For Coding credential is not configured.')
  }
  const timeout = AbortSignal.timeout(runtime.timeoutMs)
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
  const response = await fetch(KIMI_USAGES_URL, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    await handleHttpError(response, {
      providerLabel: 'Kimi usage endpoint',
      noAuthMessage: `Kimi For Coding rejected credentials (HTTP ${response.status}). Reconnect in Settings → Models.`,
    })
  }
  const body = await response.json()
  const snapshot = normalizeKimiQuota(body, {
    providerId: target.providerId,
    providerName: target.providerName || 'Kimi For Coding',
  })
  return { raw: body, project: () => snapshot }
}
