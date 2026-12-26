/**
 * Bounded HTTP response readers shared by outbound clients.
 * Prevents a compromised or misbehaving upstream from forcing unbounded memory growth.
 */

export class ResponseTooLargeError extends Error {
  constructor(maxBytes) {
    super(`Response body exceeds limit of ${maxBytes} bytes`)
    this.name = 'ResponseTooLargeError'
    this.code = 'RESPONSE_TOO_LARGE'
    this.statusCode = 502
  }
}

export async function readResponseTextBounded(res, maxBytes = 4 * 1024 * 1024) {
  if (!res) throw new Error('Missing HTTP response')
  const limit = Math.max(1024, Number(maxBytes) || 4 * 1024 * 1024)

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        const len = value.byteLength ?? value.length ?? 0
        total += len
        if (total > limit) {
          try { await reader.cancel() } catch {}
          throw new ResponseTooLargeError(limit)
        }
        chunks.push(Buffer.from(value))
      }
    } finally {
      try { reader.releaseLock?.() } catch {}
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  const declaredLength = Number(res.headers?.get?.('content-length') ?? NaN)
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    throw new ResponseTooLargeError(limit)
  }

  if (typeof res.text === 'function') {
    const text = await res.text()
    if (Buffer.byteLength(String(text ?? ''), 'utf8') > limit) throw new ResponseTooLargeError(limit)
    return String(text ?? '')
  }
  if (typeof res.json === 'function') {
    const data = await res.json()
    const text = JSON.stringify(data ?? null)
    if (Buffer.byteLength(text, 'utf8') > limit) throw new ResponseTooLargeError(limit)
    return text
  }
  throw new Error('HTTP response body is unavailable')
}

export async function readResponseJsonBounded(res, maxBytes = 4 * 1024 * 1024) {
  const text = await readResponseTextBounded(res, maxBytes)
  if (!text.trim()) return null
  return JSON.parse(text)
}

// A custom fetch or a response stream can ignore cancellation. End the turn
// and release the budget queue even then. Late results must have no side effects.
export async function beforeAbort(signal, work) {
  signal.throwIfAborted()
  const stop = Promise.withResolvers()
  const abort = () => stop.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    const result = await Promise.race([stop.promise, Promise.resolve().then(() => {
      signal.throwIfAborted()
      return work()
    })])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
