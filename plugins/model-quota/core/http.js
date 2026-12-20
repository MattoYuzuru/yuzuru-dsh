/**
 * Shared HTTP & error classification utilities for quota adapters.
 *
 * Centralizes `Retry-After` parsing, 401/403 -> `quota/no-auth` mapping,
 * 429/5xx retry metadata, and timeout/abort detection so every adapter
 * handles transient vs auth errors consistently.
 */

const MIN_RETRY_AFTER_MS = 1_000
const MAX_RETRY_AFTER_MS = 15 * 60_000

/**
 * Parse an HTTP `Retry-After` header (integer seconds or HTTP-date) into ms,
 * clamped to `[1s, 15m]`, or `null` when absent/invalid.
 */
export function parseRetryAfterMs(headerValue, now = Date.now()) {
  if (typeof headerValue !== 'string') return null
  const trimmed = headerValue.trim()
  if (trimmed === '') return null
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed)
    if (!Number.isFinite(secs)) return null
    return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, secs * 1000))
  }
  const ts = Date.parse(trimmed)
  if (!Number.isFinite(ts)) return null
  const diff = ts - now
  if (diff <= 0) return MIN_RETRY_AFTER_MS
  return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, diff))
}

/** Detect timeout errors including Node `AbortSignal.timeout()` (`TimeoutError`). */
export function isTimeoutError(error) {
  if (!error) return false
  if (error.name === 'TimeoutError' || error.code === 'ETIMEDOUT') return true
  const msg = typeof error.message === 'string' ? error.message : ''
  return /timed out|timeout/i.test(msg)
}

/** True for auth/key error codes that invalidate cached account state. */
export function isAuthErrorCode(code) {
  return code === 'model-quota/no-key' || code === 'quota/no-key' || code === 'quota/no-auth'
}

/** Build a structured `quota/no-auth` error with a safe, redacted message. */
export function createNoAuthError(message) {
  const err = new Error(message)
  err.quotaCode = 'quota/no-auth'
  return err
}

/** Build a structured `quota/no-key` error. */
export function createNoKeyError(apiKeyEnv) {
  const err = new Error(`Credential "${apiKeyEnv}" is not configured`)
  err.quotaCode = 'quota/no-key'
  err.apiKeyEnv = apiKeyEnv
  return err
}

/**
 * Cancel an unsuccessful HTTP response body and throw a properly classified Error:
 *  - `401` / `403` -> `quota/no-auth` (unless `treatAuthAsUpstream: true`)
 *  - `429` / `5xx` -> upstream error annotated with `httpStatus`, `retryAfterMs`, `retryable: true`
 *  - Other `4xx` -> upstream error annotated with `httpStatus`
 */
export async function handleHttpError(response, {
  providerLabel = 'The quota endpoint',
  noAuthMessage = null,
  treatAuthAsUpstream = false,
} = {}) {
  const status = response.status
  const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'))
  await response.body?.cancel?.().catch?.(() => {})

  if (!treatAuthAsUpstream && (status === 401 || status === 403)) {
    throw createNoAuthError(
      noAuthMessage || `${providerLabel} rejected credentials (HTTP ${status}). Check your account in Settings → Models.`,
    )
  }

  const err = new Error(`${providerLabel} returned HTTP ${status}.`)
  err.httpStatus = status
  if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs
  if (status === 429 || status >= 500) err.retryable = true
  throw err
}
