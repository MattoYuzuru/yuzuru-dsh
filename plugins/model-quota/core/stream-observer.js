/**
 * Transparent, read-only `llm/stream` waterfall observer.
 *
 * Strictly obeys DeepSeek Harness's reconstructability invariant:
 *  - NEVER mutates `options` (which arrive deep-frozen from `dsh-agent-loop`).
 *  - Yields every `StreamChunk` synchronously in order without buffering.
 *  - Propagates errors and aborts untouched.
 *
 * Extracts real-time signals across EVERY mounted provider:
 *  - `usage` chunks -> feeds persistent `UsageLedger` (priced via `core/pricing.js`)
 *  - `finish` errors (`RATE_LIMIT`, `QUOTA_EXCEEDED`, `ACCOUNT_QUOTA_EXCEEDED`, `AUTH`)
 *    -> records immediate live rate-limit / exhaustion telemetry
 *  - normal turn completion -> notifies Host to schedule a debounced post-turn quota refresh
 */

const RATE_LIMIT_CODES = new Set(['RATE_LIMIT'])
const QUOTA_EXHAUSTED_CODES = new Set(['QUOTA_EXCEEDED', 'ACCOUNT_QUOTA_EXCEEDED'])

function isQuotaExhaustedMessage(message) {
  if (typeof message !== 'string') return false
  return /insufficient_quota|credit_balance_exhausted|exceeded your current quota|out of credits|balance is insufficient/i.test(message)
}

/**
 * Attach a read-only `llm/stream` waterfall listener on `ctx`.
 * Returns a disposer function (or no-op if `ctx.on` is unavailable).
 */
export function attachStreamObserver(ctx, {
  onUsage,
  onRateLimit,
  onQuotaExhausted,
  onAuthError,
  onTurnComplete,
} = {}) {
  if (!ctx || typeof ctx.on !== 'function') return () => {}

  const handler = function observeLlmStream(options, next) {
    const provider = typeof options?.provider === 'string' ? options.provider : ''
    const model = typeof options?.model === 'string' ? options.model : ''
    const iterable = next()
    if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') {
      return iterable
    }

    return (async function* () {
      let lastUsage = null
      let finishReason = null
      try {
        for await (const chunk of iterable) {
          if (chunk && typeof chunk === 'object') {
            if (chunk.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
              lastUsage = chunk.usage
            } else if (chunk.type === 'finish' && chunk.reason && typeof chunk.reason === 'object') {
              finishReason = chunk.reason
            }
          }
          yield chunk
        }
      } finally {
        if (provider) {
          const now = Date.now()
          if (lastUsage) {
            try { onUsage?.({ provider, model, usage: lastUsage, timestamp: now }) } catch {}
          }
          if (finishReason?.kind === 'error' && finishReason.failure) {
            const failure = finishReason.failure
            const code = String(failure.code ?? '')
            const msg = String(failure.message ?? '')
            if (QUOTA_EXHAUSTED_CODES.has(code) || isQuotaExhaustedMessage(msg)) {
              try {
                onQuotaExhausted?.({ provider, model, code, status: failure.status, timestamp: now })
              } catch {}
            } else if (RATE_LIMIT_CODES.has(code) || failure.status === 429) {
              const retryAfterMs = typeof failure.providerRetryAfterMs === 'number' && Number.isFinite(failure.providerRetryAfterMs) && failure.providerRetryAfterMs > 0
                ? failure.providerRetryAfterMs
                : 60_000
              try {
                onRateLimit?.({
                  provider,
                  model,
                  retryAfterMs,
                  resetAt: now + retryAfterMs,
                  status: failure.status ?? 429,
                  timestamp: now,
                })
              } catch {}
            } else if (code === 'AUTH' || failure.status === 401 || failure.status === 403) {
              try {
                onAuthError?.({ provider, model, status: failure.status, timestamp: now })
              } catch {}
            }
          } else if (finishReason && finishReason.kind !== 'aborted') {
            try {
              onTurnComplete?.({ provider, model, kind: finishReason.kind, hadUsage: Boolean(lastUsage), timestamp: now })
            } catch {}
          }
        }
      }
    })()
  }

  try {
    const off = ctx.on('llm/stream', handler)
    return typeof off === 'function' ? off : () => {}
  } catch {
    return () => {}
  }
}
