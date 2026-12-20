/**
 * GitHub Copilot subscription quota adapter (`GET https://api.github.com/copilot_internal/user`).
 */

import { createNoAuthError, handleHttpError } from '../http.js'
import { makeSnapshot, makeWindow, nonNegNumber, parseResetTimestamp, roundPercent } from '../schema.js'

export const ADAPTER_ID = 'copilot'
const COPILOT_USER_URL = 'https://api.github.com/copilot_internal/user'

function normalizeCopilotSnapshot(snap, id, label, resetTime) {
  if (!snap || typeof snap !== 'object' || snap.unlimited === true) return null
  const cap = nonNegNumber(snap.entitlement)
  const remaining = nonNegNumber(snap.remaining)
  const used = cap !== null && remaining !== null ? Math.max(0, cap - remaining) : null
  const remainingPercent = roundPercent(snap.percent_remaining)
    ?? (cap && remaining !== null ? roundPercent((remaining / cap) * 100) : null)
  if (remainingPercent === null && cap === null) return null
  return makeWindow({
    id,
    window: 'monthly',
    label,
    cap,
    used,
    remaining,
    remainingPercent,
    unitKind: 'requests',
    nextResetTime: resetTime,
  })
}

export function normalizeCopilotQuota(body, { providerId = 'github-copilot', providerName = 'GitHub Copilot' } = {}) {
  if (!body || typeof body !== 'object') throw new TypeError('Expected GitHub Copilot user object')
  const resetTime = parseResetTimestamp(body.quota_reset_date_utc ?? body.quota_reset_date)
  const snaps = body.quota_snapshots ?? {}
  const windows = [
    normalizeCopilotSnapshot(snaps.premium_interactions, 'copilot-premium', 'Premium requests', resetTime),
    normalizeCopilotSnapshot(snaps.chat, 'copilot-chat', 'Chat', resetTime),
  ].filter(Boolean)

  return makeSnapshot({
    providerId,
    adapter: ADAPTER_ID,
    providerName,
    kind: 'windows',
    plan: body.copilot_plan ?? 'Copilot',
    windows,
    origin: 'https://api.github.com',
  })
}

export async function fetchCopilotQuota(target, runtime) {
  let token = ''
  if (runtime.credentials?.readRecord) {
    try {
      const record = await runtime.credentials.readRecord(`llm-pi-ai/${target.providerId || 'github-copilot'}`)
      if (record?.kind === 'grant' && record.payload) {
        token = String(record.payload.refresh || record.payload.access || '').trim()
      }
    } catch {
      // ignore
    }
  }
  if (!token) {
    const ref = target.apiKeyEnv || 'COPILOT_GITHUB_TOKEN'
    const hit = await runtime.credentials?.resolve?.(ref)
    token = typeof hit?.value === 'string' ? hit.value.trim() : ''
  }
  if (!token) {
    throw createNoAuthError('GitHub Copilot is not signed in.')
  }
  const timeout = AbortSignal.timeout(runtime.timeoutMs)
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
  const response = await fetch(COPILOT_USER_URL, {
    headers: {
      Authorization: `token ${token}`,
      Accept: 'application/json',
      'User-Agent': 'DeepSeek-Harness-Quota/0.3.0',
    },
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    await handleHttpError(response, {
      providerLabel: 'GitHub Copilot quota endpoint',
      noAuthMessage: `GitHub Copilot rejected credentials (HTTP ${response.status}). Sign in again in Settings → Models.`,
    })
  }
  const body = await response.json()
  const snapshot = normalizeCopilotQuota(body, {
    providerId: target.providerId,
    providerName: target.providerName || 'GitHub Copilot',
  })
  return { raw: body, project: () => snapshot }
}
