/**
 * Minimal newline-delimited JSON-RPC 2.0 client over a DSH subprocess handle.
 * Shared by the ACP driver (`agy acp`, `gemini --experimental-acp`, `opencode acp`, ...)
 * and the Codex app-server driver (`codex app-server --stdio`).
 */

import {
  EXIT_DRAIN_MS,
  MAX_STDOUT_BYTES,
  closeSubprocessHandle,
  pumpBoundedStdio,
  readCollectedStderr,
} from './stdio-transport.js'

export const MAX_LINE_BUFFER_BYTES = MAX_STDOUT_BYTES

export class JsonRpcExitError extends Error {
  constructor(prefix, outcome, stderr = '', causeError = undefined, pendingMethod = undefined) {
    const tail = String(stderr || '').trim().slice(-600)
    const detail = causeError?.message ? ` — ${causeError.message}` : ''
    const stage = pendingMethod ? ` while awaiting ${pendingMethod}` : ''
    super(
      `${prefix}: process exited (exit code ${outcome?.exitCode ?? 'none'}, signal ${outcome?.signal ?? 'none'})${stage}${detail}${tail ? ` — ${tail}` : ''}`,
      causeError ? { cause: causeError } : undefined,
    )
    this.name = 'JsonRpcExitError'
    this.code = 'TRANSPORT'
    this.outcome = outcome
    this.stderr = tail
  }
}

export class JsonRpcClosedError extends Error {
  constructor(prefix, reason = 'closed') {
    super(`${prefix}: connection closed (${reason})`)
    this.name = 'JsonRpcClosedError'
    this.code = 'TRANSPORT'
    this.reason = reason
  }
}

export class JsonRpcProtocolError extends Error {
  constructor(prefix, method, error) {
    const baseMessage = String(error?.message ?? 'JSON-RPC error')
    const detail = formatRpcDetails(error?.data)
    const suffix = detail && !baseMessage.toLowerCase().includes(detail.toLowerCase()) ? ` — ${detail}` : ''
    super(`${prefix}: ${method} failed: ${baseMessage}${error?.code !== undefined ? ` (code ${error.code})` : ''}${suffix}`)
    this.name = 'JsonRpcProtocolError'
    this.code = 'TRANSPORT'
    this.method = method
    this.rpcCode = error?.code
    this.details = error?.data
  }
}

function formatRpcDetails(data) {
  if (data === undefined || data === null) return ''
  let text = ''
  if (typeof data === 'string') {
    text = data
  } else if (typeof data === 'object') {
    const picked = data.details ?? data.message ?? data.reason ?? data.error
    if (typeof picked === 'string' && picked.trim() !== '') {
      text = picked
    } else {
      try { text = JSON.stringify(data) } catch { text = String(data) }
    }
  } else {
    text = String(data)
  }
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > 320 ? `${compact.slice(0, 319)}…` : compact
}

export class JsonRpcStdioConnection {
  constructor(handle, options = {}) {
    this.handle = handle
    this.prefix = options.prefix ?? 'agent-hub'
    this.hooks = options
    this.maxLineBufferBytes = Number.isSafeInteger(options.maxLineBufferBytes) && options.maxLineBufferBytes > 0
      ? options.maxLineBufferBytes
      : MAX_LINE_BUFFER_BYTES
    this.nextId = 1
    this.pending = new Map()
    this.closed = false
    this.closeReason = undefined

    handle.stdin?.on?.('error', () => {})
    this.pump = pumpBoundedStdio(handle, {
      maxBytes: this.maxLineBufferBytes,
      drainMs: EXIT_DRAIN_MS,
      mode: 'lines',
      trimLines: true,
      onLine: line => this.onLine(line),
      onOverflow: () => {
        if (this.closed) return
        const err = new JsonRpcProtocolError(this.prefix, 'stream', {
          message: `line buffer exceeded ${this.maxLineBufferBytes} byte limit without newline`,
        })
        this.closed = true
        this.closeReason = 'buffer-overflow'
        this.rejectAll(err)
        this.hooks.onExit?.(undefined, err)
      },
      onExit: (outcome, causeError) => this.onExit(outcome, causeError),
    })
  }

  get draining() {
    return this.pump.isDraining()
  }

  request(method, params, signal) {
    if (this.closed || this.draining) {
      return Promise.reject(new JsonRpcClosedError(this.prefix, this.closeReason ?? 'exited'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id)
        const error = new Error(`${this.prefix}: ${method} was cancelled`)
        error.name = 'AbortError'
        reject(error)
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      this.pending.set(id, { resolve, reject, signal, onAbort, method })
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        signal.removeEventListener('abort', onAbort)
        onAbort()
        return
      }
      const payload = params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params }
      this.write(payload)
    })
  }

  notify(method, params) {
    const payload = params === undefined
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', method, params }
    this.write(payload)
  }

  async close(options = {}) {
    const reason = typeof options === 'string' ? options : (options?.reason ?? 'closed')
    if (this.closed) return
    this.closed = true
    this.closeReason = reason
    this.pump.stop({ destroyStdout: true })
    this.rejectAll(new JsonRpcClosedError(this.prefix, reason))
    await closeSubprocessHandle(this.handle, 8_000)
  }

  write(message) {
    if (this.closed || this.draining) return
    try {
      this.handle.stdin?.write?.(`${JSON.stringify(message)}\n`)
    } catch {
      // Pipe may already be closed; exit handler will settle pending requests.
    }
  }

  onLine(line) {
    if (this.closed) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message.id !== undefined && message.method !== undefined) {
      if (!this.draining) void this.answer(message)
      return
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id)
      if (pending === undefined) return
      this.pending.delete(message.id)
      pending.signal?.removeEventListener('abort', pending.onAbort)
      if (message.error !== undefined) {
        pending.reject(new JsonRpcProtocolError(this.prefix, pending.method ?? 'request', message.error))
      } else {
        pending.resolve(message.result)
      }
      return
    }
    if (message.method !== undefined) {
      this.hooks.onNotification?.(message.method, message.params ?? {})
    }
  }

  async answer(message) {
    let result
    try {
      result = await this.hooks.onServerRequest?.(message.method, message.params ?? {})
    } catch (error) {
      this.write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error?.message ?? error) } })
      return
    }
    this.write({ jsonrpc: '2.0', id: message.id, result: result ?? {} })
  }

  onExit(outcome, causeError) {
    if (this.closed) return
    this.closed = true
    this.closeReason = 'exited'
    this.pump.stop()
    const stderr = readCollectedStderr(this.handle, outcome)
    const pendingMethod = this.pending.values().next().value?.method
    const exitError = new JsonRpcExitError(this.prefix, outcome, stderr, causeError, pendingMethod)
    this.rejectAll(exitError)
    this.hooks.onExit?.(outcome, exitError)
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      pending.signal?.removeEventListener('abort', pending.onAbort)
      pending.reject(error)
    }
    this.pending.clear()
  }
}
