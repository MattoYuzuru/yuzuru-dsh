/**
 * Anthropic Claude Code / Claude Pro & Max subscription quota adapter.
 *
 * Reads the OAuth token from (in priority order):
 *  1. DSH credential store (`llm-pi-ai/anthropic` OAuth grant)
 *  2. `~/.claude/.credentials.json` (`claudeAiOauth`)
 *  3. macOS Keychain (`Claude Code-credentials`) — strictly opt-in (`allowKeychain: true`),
 *     probed non-interactively first and cached with positive TTL + 30-min negative backoff
 *     so it never spams macOS Keychain dialogs.
 *
 * Queries `GET https://api.anthropic.com/api/oauth/usage` with the required
 * `anthropic-beta: oauth-2025-04-20` header and normalizes 5-hour session,
 * 7-day all-models, model-specific (Opus / Sonnet) weekly buckets, and extra usage.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { createNoAuthError, handleHttpError } from '../http.js'
import {
  formatCurrency,
  makeSnapshot,
  makeWindow,
  parseResetTimestamp,
  roundPercent,
  sortWindows,
} from '../schema.js'

export const ADAPTER_ID = 'claude-code'
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const KEYCHAIN_CACHE_KEY = 'claude-code:keychain'
const KEYCHAIN_POSITIVE_TTL_MS = 10 * 60_000
const KEYCHAIN_NEGATIVE_BACKOFF_MS = 30 * 60_000

const fallbackKeychainState = new Map()

function getKeychainState(providerState) {
  return providerState instanceof Map ? providerState : fallbackKeychainState
}

export function clearClaudeKeychainCache(providerState = null) {
  getKeychainState(providerState).delete(KEYCHAIN_CACHE_KEY)
}

function execSecurity(args, { timeout = 2500, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return }
    execFile('/usr/bin/security', args, { timeout, signal }, (err, out) => {
      if (err) reject(err)
      else resolve(String(out ?? '').trim())
    })
  })
}

function parseClaudeCredentialsBlob(parsed) {
  const oauth = parsed?.claudeAiOauth ?? parsed
  const access = typeof oauth?.accessToken === 'string' ? oauth.accessToken.trim()
    : typeof oauth?.access === 'string' ? oauth.access.trim()
      : ''
  if (access === '') return null
  return {
    access,
    expires: typeof oauth.expiresAt === 'number' ? oauth.expiresAt
      : typeof oauth.expires === 'number' ? oauth.expires
        : null,
    plan: oauth.rateLimitTier || oauth.subscriptionType || null,
  }
}

export async function readClaudeOAuth(
  credentials,
  {
    credentialsFile = join(homedir(), '.claude', '.credentials.json'),
    allowKeychain = false,
    signal = undefined,
    providerState = null,
    force = false,
  } = {},
) {
  // 1. DSH credential record (`llm-pi-ai/anthropic` OAuth grant)
  if (credentials && typeof credentials.readRecord === 'function') {
    try {
      const record = await credentials.readRecord('llm-pi-ai/anthropic')
      if (record?.kind === 'grant' && record.payload) {
        const hit = parseClaudeCredentialsBlob(record.payload)
        if (hit) return { ...hit, source: 'dsh-oauth' }
      }
    } catch {
      // ignore
    }
  }

  // 2. ~/.claude/.credentials.json
  try {
    if (existsSync(credentialsFile)) {
      const hit = parseClaudeCredentialsBlob(JSON.parse(readFileSync(credentialsFile, 'utf8')))
      if (hit) return { ...hit, source: 'claude-file' }
    }
  } catch {
    // ignore
  }

  // 3. macOS Keychain ("Claude Code-credentials") — strictly opt-in!
  if (allowKeychain === true && process.platform === 'darwin') {
    const stateMap = getKeychainState(providerState)
    const now = Date.now()
    const cached = !force ? stateMap.get(KEYCHAIN_CACHE_KEY) : null
    if (cached) {
      if (cached.kind === 'hit' && cached.expiresAt > now) {
        if (!cached.value.expires || cached.value.expires > now + 30_000) {
          return cached.value
        }
      } else if (cached.kind === 'miss' && cached.expiresAt > now) {
        return null
      }
    }

    try {
      // Step 3a: Non-interactive metadata check (without `-w`, never prompts the user).
      await execSecurity(['find-generic-password', '-s', 'Claude Code-credentials'], { timeout: 2500, signal })
      // Step 3b: Item exists; read credential value.
      const raw = await execSecurity(['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 2500, signal })
      if (raw) {
        const hit = parseClaudeCredentialsBlob(JSON.parse(raw))
        if (hit) {
          const entry = { ...hit, source: 'macos-keychain' }
          stateMap.set(KEYCHAIN_CACHE_KEY, { kind: 'hit', value: entry, expiresAt: now + KEYCHAIN_POSITIVE_TTL_MS })
          return entry
        }
      }
      stateMap.set(KEYCHAIN_CACHE_KEY, { kind: 'miss', expiresAt: now + KEYCHAIN_NEGATIVE_BACKOFF_MS })
    } catch {
      if (!signal?.aborted) {
        stateMap.set(KEYCHAIN_CACHE_KEY, { kind: 'miss', expiresAt: now + KEYCHAIN_NEGATIVE_BACKOFF_MS })
      }
    }
  }

  return null
}

function normalizeClaudeBucket(bucket, id, window, label = null, durationSeconds = null) {
  if (!bucket || typeof bucket !== 'object') return null
  if (typeof bucket.utilization !== 'number' || !Number.isFinite(bucket.utilization)) return null
  const usedPercent = roundPercent(bucket.utilization)
  const remainingPercent = roundPercent(100 - usedPercent)
  const nextResetTime = parseResetTimestamp(bucket.resets_at)
  return makeWindow({
    id,
    window,
    label,
    durationSeconds,
    usedPercent,
    remainingPercent,
    unitKind: 'percent',
    nextResetTime,
    resetNote: nextResetTime === null && remainingPercent >= 99.9 ? 'idle' : null,
  })
}

export function normalizeClaudeUsage(body, { providerId = 'claude-code', providerName = 'Claude Code', plan = null, modelId = null } = {}) {
  if (!body || typeof body !== 'object') throw new TypeError('Expected Claude usage JSON object')
  const windows = []
  const fiveHour = normalizeClaudeBucket(body.five_hour, 'claude-5h', 'fiveHour', null, 18_000)
  const sevenDay = normalizeClaudeBucket(body.seven_day, 'claude-7d', 'weekly', null, 604_800)
  if (fiveHour) windows.push(fiveHour)
  if (sevenDay) windows.push(sevenDay)

  const needle = String(modelId ?? '').toLowerCase()
  const modelSpecific = [
    { key: 'seven_day_opus', id: 'claude-7d-opus', name: 'Opus weekly', match: needle.includes('opus') },
    { key: 'seven_day_sonnet', id: 'claude-7d-sonnet', name: 'Sonnet weekly', match: needle.includes('sonnet') },
  ]
  const secondaryGroups = []
  for (const spec of modelSpecific) {
    const win = normalizeClaudeBucket(body[spec.key], spec.id, 'weekly', spec.name, 604_800)
    if (!win) continue
    if (spec.match) windows.push(win)
    else secondaryGroups.push({ id: spec.id, name: spec.name, modelsSummary: null, windows: [win] })
  }

  const extras = []
  if (body.extra_usage?.is_enabled) {
    const used = typeof body.extra_usage.used_credits === 'number' ? body.extra_usage.used_credits / 100 : null
    const limit = typeof body.extra_usage.monthly_limit === 'number' ? body.extra_usage.monthly_limit / 100 : null
    if (used !== null && limit !== null) {
      extras.push({ kind: 'extra', label: 'Extra usage', value: `${formatCurrency(used)} / ${formatCurrency(limit)}` })
    } else if (typeof body.extra_usage.utilization === 'number') {
      extras.push({ kind: 'extra', label: 'Extra usage', value: `${Math.round(body.extra_usage.utilization)}% used` })
    }
  }

  return makeSnapshot({
    providerId,
    adapter: ADAPTER_ID,
    providerName,
    kind: 'windows',
    plan: plan || 'Claude Subscription',
    windows: sortWindows(windows),
    secondaryGroups,
    extras,
    origin: 'https://api.anthropic.com',
  })
}

export function serializeClaudeProjection(rawProjection) {
  if (!rawProjection || typeof rawProjection !== 'object' || !rawProjection.body || typeof rawProjection.body !== 'object') return null
  const pickBucket = (b) => b && typeof b === 'object'
    ? {
        utilization: typeof b.utilization === 'number' && Number.isFinite(b.utilization) ? b.utilization : null,
        resets_at: typeof b.resets_at === 'string' || typeof b.resets_at === 'number' ? b.resets_at : null,
      }
    : null
  const extra = rawProjection.body.extra_usage && typeof rawProjection.body.extra_usage === 'object'
    ? {
        is_enabled: Boolean(rawProjection.body.extra_usage.is_enabled),
        used_credits: typeof rawProjection.body.extra_usage.used_credits === 'number' ? rawProjection.body.extra_usage.used_credits : null,
        monthly_limit: typeof rawProjection.body.extra_usage.monthly_limit === 'number' ? rawProjection.body.extra_usage.monthly_limit : null,
        utilization: typeof rawProjection.body.extra_usage.utilization === 'number' ? rawProjection.body.extra_usage.utilization : null,
      }
    : null
  return {
    kind: ADAPTER_ID,
    providerId: typeof rawProjection.providerId === 'string' ? rawProjection.providerId : 'claude-code',
    providerName: typeof rawProjection.providerName === 'string' ? rawProjection.providerName : 'Claude Code',
    plan: typeof rawProjection.plan === 'string' ? rawProjection.plan : null,
    body: {
      five_hour: pickBucket(rawProjection.body.five_hour),
      seven_day: pickBucket(rawProjection.body.seven_day),
      seven_day_opus: pickBucket(rawProjection.body.seven_day_opus),
      seven_day_sonnet: pickBucket(rawProjection.body.seven_day_sonnet),
      extra_usage: extra,
    },
  }
}

export function deserializeClaudeProjection(mp) {
  if (!mp || mp.kind !== ADAPTER_ID || !mp.body || typeof mp.body !== 'object') return null
  return (modelId) => normalizeClaudeUsage(mp.body, {
    providerId: mp.providerId || 'claude-code',
    providerName: mp.providerName || 'Claude Code',
    plan: mp.plan || null,
    modelId,
  })
}

export async function fetchClaudeCodeQuota(target, runtime) {
  const providerName = target.providerName || 'Claude Code'
  const cred = await readClaudeOAuth(runtime.credentials, {
    credentialsFile: target.credentialsFile,
    allowKeychain: runtime.allowKeychain === true,
    signal: runtime.signal,
    providerState: runtime.providerState,
    force: Boolean(runtime.force),
  })
  if (!cred) {
    throw createNoAuthError('Claude subscription is not signed in. Run `claude auth login` or sign in under Settings → Models.')
  }
  const timeout = AbortSignal.timeout(runtime.timeoutMs)
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
  const response = await fetch(CLAUDE_USAGE_URL, {
    headers: {
      Authorization: `Bearer ${cred.access}`,
      'anthropic-beta': 'oauth-2025-04-20',
      Accept: 'application/json',
    },
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      clearClaudeKeychainCache(runtime.providerState)
    }
    await handleHttpError(response, {
      providerLabel: 'Claude usage endpoint',
      noAuthMessage: 'Claude OAuth token expired. Run `claude auth login` to reconnect.',
    })
  }
  const body = await response.json()
  return {
    raw: body,
    modelProjection: {
      providerId: target.providerId,
      providerName,
      plan: cred.plan,
      body,
    },
    project: (modelId) => normalizeClaudeUsage(body, {
      providerId: target.providerId,
      providerName,
      plan: cred.plan,
      modelId,
    }),
  }
}
