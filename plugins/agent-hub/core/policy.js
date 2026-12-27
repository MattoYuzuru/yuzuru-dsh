/**
 * Shared Cordis service access, session security policy, working directory,
 * abort error normalization, and subagent diagnostic bounds for `@local/dsh-agent-hub`.
 *
 * Pure JS with zero host imports so unit tests run directly with `node --test`.
 */

import { workingDirectoryFrom } from './prompt.js'

/** Maximum UTF-8 byte size of `SubagentResult.diagnostic` (matches `@deepseek-ai/dsh-subagent/out-of-process`). */
export const MAX_SUBAGENT_DIAGNOSTIC_BYTES = 4_096
const DIAGNOSTIC_TRUNCATION_SUFFIX = '\n[diagnostic truncated]'
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

/**
 * Cordis 4.1.0-safe optional service getter.
 * Never touches uninjected `ctx[name]` when `ctx.get` is available.
 */
export function getService(ctx, name) {
  if (!ctx || typeof ctx !== 'object') return undefined
  return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
}

export const getOptionalService = getService

/**
 * Bind an optional Cordis service reactively (via `ctx.inject` when present)
 * or synchronously via `getService`, collecting disposers for clean teardown.
 */
export function bindOptionalService(ctx, name, disposers, bindFn) {
  if (!ctx || typeof ctx !== 'object' || typeof bindFn !== 'function') return
  if (typeof ctx.inject === 'function') {
    ctx.inject([name], (scope) => {
      const svc = getService(scope, name)
      if (svc === undefined) return
      const cleanup = bindFn(svc, scope)
      if (typeof cleanup === 'function') {
        if (typeof scope?.effect === 'function') {
          scope.effect(() => cleanup, `agent-hub: optional ${name}`)
        } else {
          disposers?.push(cleanup)
        }
      }
    })
    return
  }
  const svc = getService(ctx, name)
  if (svc !== undefined) {
    const cleanup = bindFn(svc, ctx)
    if (typeof cleanup === 'function') disposers?.push(cleanup)
  }
}

/**
 * Resolve effective session approval & sandbox policy from DSH `0.2.2-rc.5`
 * `ctx.approval` and `ctx.sandboxPolicy`.
 *
 * Fails closed on any missing service or exception: `isFullAccess` is true ONLY
 * when BOTH `sandboxMode === 'danger-full-access'` AND `approvalPolicy === 'never'`.
 */
export function resolveSessionPolicy(ctx, sessionId) {
  let agent
  if (sessionId !== undefined) {
    try {
      agent = getService(ctx, 'agents')?.get?.(sessionId)
    } catch {
      agent = undefined
    }
  }
  const session = agent?.session

  let approvalPolicy = 'ask'
  if (session !== undefined) {
    try {
      const approval = getService(ctx, 'approval')
      if (approval) {
        let resolved
        if (typeof approval.overrideOf === 'function') {
          try {
            resolved = approval.overrideOf(session)
          } catch {
            resolved = undefined
          }
        }
        if (resolved !== 'never' && resolved !== 'ask' && typeof approval.effectivePolicy === 'function') {
          try {
            resolved = approval.effectivePolicy(session)
          } catch {
            resolved = undefined
          }
        }
        if (resolved === 'never' || resolved === 'ask') {
          approvalPolicy = resolved
        }
      }
    } catch {
      approvalPolicy = 'ask'
    }
  }

  let sandboxMode
  if (session !== undefined) {
    try {
      const sandboxPolicy = getService(ctx, 'sandboxPolicy')
      if (sandboxPolicy) {
        let raw
        if (typeof sandboxPolicy.resolve === 'function') {
          raw = sandboxPolicy.resolve({ session })?.mode
        } else if (typeof sandboxPolicy.overrideOf === 'function') {
          const ov = sandboxPolicy.overrideOf(session)
          raw = typeof ov === 'string' ? ov : ov?.mode
        }
        if (raw === 'read-only' || raw === 'workspace-write' || raw === 'danger-full-access') {
          sandboxMode = raw
        }
      }
    } catch {
      sandboxMode = undefined
    }
  }

  const isSubagent = session?.header?.origin === 'subagent'

  return {
    agent,
    session,
    approvalPolicy,
    sandboxMode,
    isSubagent,
    isFullAccess: sandboxMode === 'danger-full-access' && approvalPolicy === 'never',
  }
}

/**
 * Resolve session working directory cleanly across workspace and workspace-less sessions.
 * Never overwrites fallback with `undefined` when `workingDirectory.get()` returns undefined.
 */
export function resolveSessionCwd(ctx, sessionId, messages) {
  if (sessionId !== undefined) {
    let agent
    try {
      agent = getService(ctx, 'agents')?.get?.(sessionId)
    } catch {
      agent = undefined
    }
    if (agent?.session !== undefined) {
      try {
        const wd = getService(ctx, 'workingDirectory')
        if (wd && typeof wd.get === 'function') {
          const fromService = wd.get(agent.session)
          if (typeof fromService === 'string' && fromService.trim() !== '') {
            return fromService
          }
        }
      } catch {
        // Fall through to session header cwd.
      }
      const headerCwd = agent.session.header?.cwd
      if (typeof headerCwd === 'string' && headerCwd.trim() !== '') {
        return headerCwd
      }
    }
  }
  return workingDirectoryFrom(messages) ?? process.cwd()
}

/**
 * Extract a Harness session ID from an `agent/disposed` event payload
 * (supports `{ sessionId }`, `{ agent }`, `{ session }`, `{ id }`, or a bare string).
 */
export function extractDisposedSessionId(event) {
  if (typeof event === 'string') return event || undefined
  if (!event || typeof event !== 'object') return undefined
  const id = event.sessionId
    ?? event.agent?.session?.id
    ?? event.agent?.id
    ?? event.session?.id
    ?? event.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * Normalize an arbitrary `AbortSignal.reason` into a proper `Error` (`name: 'AbortError'`),
 * avoiding unhelpful `[object Object]` throws when callers abort with plain objects.
 */
export function normalizeAbortError(reason, fallbackMessage = 'Operation aborted') {
  if (reason instanceof Error) {
    if (reason.name === 'AbortError') return reason
    const err = new Error(reason.message || fallbackMessage, { cause: reason })
    err.name = 'AbortError'
    return err
  }
  let message = fallbackMessage
  if (typeof reason === 'string' && reason.trim() !== '') {
    message = reason.trim()
  } else if (reason && typeof reason === 'object') {
    const picked = reason.message ?? reason.reason ?? reason.error
    if (typeof picked === 'string' && picked.trim() !== '') {
      message = picked.trim()
    } else {
      try {
        const json = JSON.stringify(reason)
        if (json && json !== '{}') message = `${fallbackMessage}: ${json}`
      } catch {
        // Keep fallbackMessage.
      }
    }
  }
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

/**
 * Enforce the 4096-byte UTF-8 ceiling on `SubagentResult.diagnostic` without
 * splitting multi-byte UTF-8 code points.
 */
export function limitSubagentDiagnostic(diagnostic) {
  if (typeof diagnostic !== 'string' || diagnostic === '') return undefined
  const bytes = utf8Encoder.encode(diagnostic)
  if (bytes.byteLength <= MAX_SUBAGENT_DIAGNOSTIC_BYTES) return diagnostic
  const suffixBytes = utf8Encoder.encode(DIAGNOSTIC_TRUNCATION_SUFFIX).byteLength
  let prefixBytes = MAX_SUBAGENT_DIAGNOSTIC_BYTES - suffixBytes
  while (prefixBytes > 0 && (bytes[prefixBytes] & 0b1100_0000) === 0b1000_0000) {
    prefixBytes -= 1
  }
  return utf8Decoder.decode(bytes.subarray(0, prefixBytes)) + DIAGNOSTIC_TRUNCATION_SUFFIX
}

/**
 * Attach a one-shot abort listener safely even if `signal` already aborted
 * during a preceding `await`. Returns a detach callback safe to call in `finally`.
 */
export function bindAbortListener(signal, onAbort) {
  if (!signal || typeof onAbort !== 'function') return () => {}
  let fired = false
  const wrapped = () => {
    if (fired) return
    fired = true
    onAbort()
  }
  if (signal.aborted) {
    wrapped()
    return () => {}
  }
  signal.addEventListener('abort', wrapped, { once: true })
  if (signal.aborted) {
    signal.removeEventListener('abort', wrapped)
    wrapped()
    return () => {}
  }
  return () => {
    signal.removeEventListener('abort', wrapped)
  }
}

/** Combine multiple optional AbortSignals cleanly. */
export function combineSignals(...signals) {
  const active = signals.filter(Boolean)
  if (active.length === 0) return undefined
  if (active.length === 1) return active[0]
  return AbortSignal.any(active)
}

/** Await `promise` while honoring an optional `AbortSignal`. */
export function waitWithSignal(promise, signal, abortMessage = 'Operation aborted') {
  if (!signal) return promise
  if (signal.aborted) {
    const err = new Error(abortMessage)
    err.name = 'AbortError'
    return Promise.reject(err)
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const err = new Error(abortMessage)
      err.name = 'AbortError'
      reject(err)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}
