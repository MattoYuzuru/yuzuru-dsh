/**
 * OpenAI Codex / ChatGPT subscription quota adapter.
 *
 * Works seamlessly for BOTH:
 *  - `@deepseek-ai/dsh-llm-pi-ai` (`openai-codex` OAuth grant in `ctx.credentials`)
 *  - `@local/dsh-agent-hub` (`codex` CLI driver authenticated via `codex login` -> `~/.codex/auth.json`)
 *
 * Strategy (fast-first, zero-secret-leak):
 *  1. Check valid (non-expired) OAuth tokens from `ctx.credentials.readRecord('llm-pi-ai/openai-codex')`
 *     and `~/.codex/auth.json`. Call `GET https://chatgpt.com/backend-api/wham/usage`.
 *  2. If the cached token is expired / rejected with 401 or missing, fall back to a
 *     short-lived `codex app-server --stdio` JSON-RPC call (`account/rateLimits/read`),
 *     which leverages Codex CLI's own OAuth token refresh.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createNoAuthError, handleHttpError } from '../http.js'
import {
  classifyDurationSeconds,
  formatCurrency,
  makeSnapshot,
  makeWindow,
  nonNegNumber,
  parseFiniteNumber,
  parseResetTimestamp,
  roundPercent,
  sortWindows,
} from '../schema.js'

export const ADAPTER_ID = 'codex'
const WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const EXPIRY_SKEW_MS = 30_000
const MAX_RPC_STDOUT_BYTES = 2 * 1024 * 1024 // 2 MiB
const MAX_RPC_STDERR_BYTES = 2048

const CODEX_NO_AUTH_RE = /not\s+(?:logged|signed)\s+in|unauthori[sz]ed|unauthenticated|login\s+required|please\s+(?:log|sign)\s*in|codex\s+login|invalid\s+token|token\s+expired|auth(?:entication)?\s+(?:required|failed|expired)/i

function looksLikeCodexNoAuth(text) {
  return typeof text === 'string' && text.trim() !== '' && CODEX_NO_AUTH_RE.test(text)
}

/** Decode JWT `exp` claim (ms) without validating signature; returns null if not a JWT. */
export function jwtExpiryMs(token) {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const json = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return typeof json?.exp === 'number' && Number.isFinite(json.exp) ? json.exp * 1000 : null
  } catch {
    return null
  }
}

export function resolveCodexBinary(preferred) {
  if (typeof preferred === 'string' && preferred.trim() !== '') return preferred.trim()
  if (typeof process.env.CODEX_BIN === 'string' && process.env.CODEX_BIN.trim() !== '') {
    return process.env.CODEX_BIN.trim()
  }
  if (process.platform !== 'win32' && process.env.HOME) {
    const localBin = `${process.env.HOME}/.local/bin/codex`
    if (existsSync(localBin)) return localBin
    const brewBin = '/opt/homebrew/bin/codex'
    if (existsSync(brewBin)) return brewBin
  }
  return 'codex'
}

/** Read `~/.codex/auth.json` safely without throwing if absent or malformed. */
export function readCodexCliAuth(authFile = join(homedir(), '.codex', 'auth.json')) {
  try {
    if (!existsSync(authFile)) return null
    const parsed = JSON.parse(readFileSync(authFile, 'utf8'))
    const access = typeof parsed?.tokens?.access_token === 'string' ? parsed.tokens.access_token.trim() : ''
    if (access === '') return null
    const accountId = typeof parsed?.tokens?.account_id === 'string' ? parsed.tokens.account_id.trim() : undefined
    const expires = jwtExpiryMs(access)
    return { access, accountId, expires, source: 'codex-cli' }
  } catch {
    return null
  }
}

/** Read stored pi-ai OAuth grant from `ctx.credentials` when present. */
export async function readPiAiCodexAuth(credentials, providerId = 'openai-codex') {
  if (!credentials || typeof credentials.readRecord !== 'function') return null
  const candidates = providerId === 'openai-codex'
    ? ['llm-pi-ai/openai-codex']
    : [`llm-pi-ai/${providerId}`, 'llm-pi-ai/openai-codex']
  for (const key of candidates) {
    try {
      const record = await credentials.readRecord(key)
      if (record?.kind !== 'grant' || !record.payload || typeof record.payload !== 'object') continue
      const access = typeof record.payload.access === 'string' ? record.payload.access.trim() : ''
      if (access === '') continue
      const expires = typeof record.payload.expires === 'number'
        ? record.payload.expires
        : jwtExpiryMs(access)
      const accountId = typeof record.payload.accountId === 'string' ? record.payload.accountId.trim() : undefined
      return { access, accountId, expires, source: 'dsh-oauth' }
    } catch {
      // Invalid key or absent record — continue to next candidate.
    }
  }
  return null
}

/** Order candidate OAuth tokens: valid non-expired tokens first (newest expiry first). */
export function pickTokenCandidates(candidates, now = Date.now()) {
  const valid = []
  const stale = []
  const seen = new Set()
  for (const item of candidates) {
    if (!item || !item.access || seen.has(item.access)) continue
    seen.add(item.access)
    if (item.expires === null || item.expires === undefined || item.expires > now + EXPIRY_SKEW_MS) {
      valid.push(item)
    } else {
      stale.push(item)
    }
  }
  valid.sort((a, b) => (b.expires ?? 0) - (a.expires ?? 0))
  return [...valid, ...stale]
}

function normalizeHttpWindow(win, id, labelPrefix = null) {
  if (!win || typeof win !== 'object') return null
  const durationSeconds = nonNegNumber(win.limit_window_seconds)
  const window = classifyDurationSeconds(durationSeconds)
  const usedPercent = roundPercent(win.used_percent)
  const remainingPercent = usedPercent === null ? null : roundPercent(100 - usedPercent)
  const resetAt = parseResetTimestamp(win.reset_at)
    ?? (typeof win.reset_after_seconds === 'number' && win.reset_after_seconds > 0
      ? Date.now() + win.reset_after_seconds * 1000
      : null)
  return makeWindow({
    id,
    window,
    label: labelPrefix,
    durationSeconds,
    usedPercent,
    remainingPercent,
    unitKind: 'percent',
    nextResetTime: resetAt,
  })
}

function normalizeRpcWindow(win, id, labelPrefix = null) {
  if (!win || typeof win !== 'object') return null
  const durationSeconds = typeof win.windowDurationMins === 'number' && win.windowDurationMins > 0
    ? win.windowDurationMins * 60
    : null
  const window = classifyDurationSeconds(durationSeconds)
  const usedPercent = roundPercent(win.usedPercent)
  const remainingPercent = usedPercent === null ? null : roundPercent(100 - usedPercent)
  const resetAt = parseResetTimestamp(win.resetsAt)
  return makeWindow({
    id,
    window,
    label: labelPrefix,
    durationSeconds,
    usedPercent,
    remainingPercent,
    unitKind: 'percent',
    nextResetTime: resetAt,
  })
}

/** Normalize a ChatGPT `/backend-api/wham/usage` response into the universal snapshot. */
export function normalizeCodexHttp(body, { providerId = 'openai-codex', providerName = 'OpenAI Codex' } = {}) {
  if (!body || typeof body !== 'object') throw new TypeError('Expected Codex usage JSON object')
  const rl = body.rate_limit
  const windows = []
  if (rl?.primary_window) windows.push(normalizeHttpWindow(rl.primary_window, 'codex-primary'))
  if (rl?.secondary_window) windows.push(normalizeHttpWindow(rl.secondary_window, 'codex-secondary'))

  const secondaryGroups = []
  if (body.code_review_rate_limit) {
    const cr = body.code_review_rate_limit
    const crWindows = [
      cr.primary_window ? normalizeHttpWindow(cr.primary_window, 'codex-review-primary') : null,
      cr.secondary_window ? normalizeHttpWindow(cr.secondary_window, 'codex-review-secondary') : null,
    ].filter(Boolean)
    if (crWindows.length > 0) {
      secondaryGroups.push({ id: 'codex-code-review', name: 'Code review', modelsSummary: null, windows: sortWindows(crWindows) })
    }
  }
  if (Array.isArray(body.additional_rate_limits)) {
    for (let i = 0; i < body.additional_rate_limits.length; i++) {
      const extra = body.additional_rate_limits[i]
      const extraRl = extra?.rate_limit
      const ew = [
        extraRl?.primary_window ? normalizeHttpWindow(extraRl.primary_window, `codex-extra-${i}-p`) : null,
        extraRl?.secondary_window ? normalizeHttpWindow(extraRl.secondary_window, `codex-extra-${i}-s`) : null,
      ].filter(Boolean)
      if (ew.length > 0) {
        secondaryGroups.push({
          id: `codex-extra-${i}`,
          name: String(extra.limit_name || extra.metered_feature || `Limit ${i + 1}`),
          modelsSummary: null,
          windows: sortWindows(ew),
        })
      }
    }
  }

  const extras = []
  const creditBalance = parseFiniteNumber(body.credits?.balance)
  if (body.credits?.unlimited) {
    extras.push({ kind: 'credits', label: 'Credits', value: 'Unlimited' })
  } else if (body.credits?.has_credits && creditBalance !== null && creditBalance > 0) {
    extras.push({ kind: 'credits', label: 'Extra credits', value: formatCurrency(creditBalance, 'USD') })
  }
  const resetCredits = body.rate_limit_reset_credits?.available_count
  if (typeof resetCredits === 'number' && resetCredits > 0) {
    extras.push({ kind: 'resetCredit', label: 'Reset credits', value: `${resetCredits} available` })
  }

  return makeSnapshot({
    providerId,
    adapter: ADAPTER_ID,
    providerName,
    kind: 'windows',
    plan: body.plan_type ?? null,
    account: body.email ?? null,
    windows: windows.filter(Boolean),
    secondaryGroups,
    extras,
    origin: 'https://chatgpt.com',
  })
}

/** Normalize a Codex `app-server` `account/rateLimits/read` RPC response. */
export function normalizeCodexRpc(rateLimitResult, accountResult, { providerId = 'codex', providerName = 'OpenAI Codex' } = {}) {
  const rl = rateLimitResult?.rateLimits
  if (!rl || typeof rl !== 'object') throw new TypeError('Expected Codex RPC rateLimits object')
  const windows = []
  if (rl.primary) windows.push(normalizeRpcWindow(rl.primary, 'codex-primary'))
  if (rl.secondary) windows.push(normalizeRpcWindow(rl.secondary, 'codex-secondary'))

  const secondaryGroups = []
  const byId = rateLimitResult?.rateLimitsByLimitId
  if (byId && typeof byId === 'object') {
    for (const [key, item] of Object.entries(byId)) {
      if (key === rl.limitId || !item || typeof item !== 'object') continue
      const ew = [
        item.primary ? normalizeRpcWindow(item.primary, `codex-${key}-p`) : null,
        item.secondary ? normalizeRpcWindow(item.secondary, `codex-${key}-s`) : null,
      ].filter(Boolean)
      if (ew.length > 0) {
        secondaryGroups.push({
          id: `codex-${key}`,
          name: String(item.limitName || key),
          modelsSummary: null,
          windows: sortWindows(ew),
        })
      }
    }
  }

  const extras = []
  const creditBalance = parseFiniteNumber(rl.credits?.balance)
  if (rl.credits?.unlimited) {
    extras.push({ kind: 'credits', label: 'Credits', value: 'Unlimited' })
  } else if (rl.credits?.hasCredits && creditBalance !== null && creditBalance > 0) {
    extras.push({ kind: 'credits', label: 'Extra credits', value: formatCurrency(creditBalance, 'USD') })
  }
  const resetCredits = rateLimitResult?.rateLimitResetCredits?.availableCount
  if (typeof resetCredits === 'number' && resetCredits > 0) {
    extras.push({ kind: 'resetCredit', label: 'Reset credits', value: `${resetCredits} available` })
  }

  return makeSnapshot({
    providerId,
    adapter: ADAPTER_ID,
    providerName,
    kind: 'windows',
    plan: rl.planType ?? accountResult?.account?.planType ?? null,
    account: accountResult?.account?.email ?? null,
    windows: windows.filter(Boolean),
    secondaryGroups,
    extras,
    origin: 'cli:codex',
  })
}

function classifyRpcError(message) {
  const text = typeof message === 'string' && message.trim() !== '' ? message.trim() : 'Codex RPC failed'
  if (looksLikeCodexNoAuth(text)) {
    return createNoAuthError('OpenAI Codex is not signed in. Sign in via Settings → Models or `codex login`.')
  }
  return new Error(text)
}

/** Query Codex CLI's official `app-server --stdio` RPC as a self-refreshing fallback. */
export async function fetchCodexViaRpc({ command, timeoutMs = 10_000, signal }) {
  if (signal?.aborted) throw new Error('aborted')
  const bin = resolveCodexBinary(command)

  return new Promise((resolve, reject) => {
    const proc = spawn(bin, ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let buffer = ''
    let totalStdoutBytes = 0
    let stderrTail = ''
    let settled = false
    let exited = false
    let killTimer = null
    let rateLimits = null
    let account = null

    const safeWrite = (payload) => {
      if (settled || exited || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) return
      try { proc.stdin.write(`${JSON.stringify(payload)}\n`) } catch {}
    }

    const terminate = () => {
      try { proc.stdin?.end() } catch {}
      if (exited) return
      try { proc.kill('SIGTERM') } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null
          if (!exited) {
            try { proc.kill('SIGKILL') } catch {}
          }
        }, 500)
        killTimer.unref?.()
      }
    }

    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      terminate()
      if (err) reject(err)
      else resolve(value)
    }

    const onAbort = () => finish(new Error('aborted'))
    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => finish(new Error('Codex app-server timed out')), timeoutMs)
    timer.unref?.()

    proc.stdin?.on('error', () => {
      // Ignore EPIPE when subprocess exits before stdin drains.
    })
    proc.stderr?.on('data', (chunk) => {
      stderrTail += chunk.toString('utf8')
      if (stderrTail.length > MAX_RPC_STDERR_BYTES) {
        stderrTail = stderrTail.slice(-MAX_RPC_STDERR_BYTES)
      }
    })

    proc.on('error', (err) => {
      exited = true
      if (killTimer) { clearTimeout(killTimer); killTimer = null }
      finish(err)
    })
    proc.on('exit', () => {
      exited = true
      if (killTimer) { clearTimeout(killTimer); killTimer = null }
      if (!settled) {
        if (looksLikeCodexNoAuth(stderrTail)) {
          finish(createNoAuthError('OpenAI Codex is not signed in. Sign in via Settings → Models or `codex login`.'))
        } else {
          finish(new Error('Codex app-server exited before returning rate limits'))
        }
      }
    })

    if (!proc.stdout) {
      finish(new Error('Codex app-server failed to attach stdout'))
      return
    }
    proc.stdout.on('data', (chunk) => {
      totalStdoutBytes += chunk.length
      if (totalStdoutBytes > MAX_RPC_STDOUT_BYTES) {
        finish(new Error('Codex app-server exceeded output limit'))
        return
      }
      buffer += chunk.toString('utf8')
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let msg
        try { msg = JSON.parse(trimmed) } catch { continue }
        if (msg.id === 1) {
          if (msg.error) {
            finish(classifyRpcError(msg.error.message || 'Codex initialize RPC failed'))
            return
          }
          safeWrite({ jsonrpc: '2.0', method: 'initialized', params: {} })
          safeWrite({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} })
          safeWrite({ jsonrpc: '2.0', id: 3, method: 'account/read', params: {} })
        } else if (msg.id === 2) {
          if (msg.error) {
            finish(classifyRpcError(msg.error.message || 'Codex rateLimits RPC failed'))
            return
          }
          rateLimits = msg.result
          if (account !== null) finish(null, { rateLimits, account })
        } else if (msg.id === 3) {
          account = msg.result ?? {}
          if (rateLimits !== null) finish(null, { rateLimits, account })
        }
      }
    })

    safeWrite({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'dsh-model-quota', version: '0.3.0' } },
    })
  })
}

export async function fetchCodexQuota(target, runtime) {
  const providerName = target.providerName || 'OpenAI Codex'
  const piAuth = await readPiAiCodexAuth(runtime.credentials, target.providerId)
  const cliAuth = readCodexCliAuth(target.authFile)
  const candidates = pickTokenCandidates([piAuth, cliAuth])

  let sawAuthError = false
  for (const cred of candidates) {
    // Skip clearly expired tokens if we have another option or RPC fallback.
    if (cred.expires && cred.expires <= Date.now() + EXPIRY_SKEW_MS) {
      sawAuthError = true
      continue
    }
    const headers = {
      Authorization: `Bearer ${cred.access}`,
      Accept: 'application/json',
    }
    if (cred.accountId) headers['ChatGPT-Account-Id'] = cred.accountId
    const timeout = AbortSignal.timeout(runtime.timeoutMs)
    const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
    const response = await fetch(WHAM_USAGE_URL, { headers, redirect: 'error', signal })
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel?.()
      sawAuthError = true
      continue
    }
    if (!response.ok) {
      await handleHttpError(response, {
        providerLabel: 'Codex usage endpoint',
        treatAuthAsUpstream: true,
      })
    }
    const body = await response.json()
    const snapshot = normalizeCodexHttp(body, { providerId: target.providerId, providerName })
    return { raw: body, project: () => snapshot }
  }

  // Fallback to Codex CLI app-server RPC (auto-refreshes expired OAuth tokens).
  if (runtime.allowCodexRpc !== false) {
    try {
      const { rateLimits, account } = await fetchCodexViaRpc({
        command: target.command,
        timeoutMs: runtime.timeoutMs,
        signal: runtime.signal,
      })
      const snapshot = normalizeCodexRpc(rateLimits, account, { providerId: target.providerId, providerName })
      return { raw: { rateLimits, account }, project: () => snapshot }
    } catch (rpcErr) {
      if (runtime.signal?.aborted) throw rpcErr
      if (rpcErr?.quotaCode === 'quota/no-auth' || looksLikeCodexNoAuth(rpcErr?.message)) {
        sawAuthError = true
      } else if (rpcErr?.code === 'ENOENT' && (candidates.length === 0 || sawAuthError)) {
        // Codex CLI binary is not installed and no valid OAuth token exists.
      } else {
        // Transient timeout / RPC / subprocess error — preserve stale cached snapshot!
        throw rpcErr
      }
    }
  }

  throw createNoAuthError(sawAuthError
    ? 'OpenAI Codex session expired. Sign in again in Settings → Models or run `codex login`.'
    : 'OpenAI Codex is not signed in. Sign in via Settings → Models or `codex login`.')
}
