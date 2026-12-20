/**
 * Minimal newline-delimited JSON-RPC 2.0 client over a DSH subprocess handle.
 * Shared by the ACP driver (`agy acp`, `gemini --experimental-acp`, `opencode acp`, ...)
 * and the Codex app-server driver (`codex app-server --stdio`).
 */

export const MAX_LINE_BUFFER_BYTES = 16 * 1024 * 1024
const EXIT_DRAIN_MS = 150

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
    this.buffer = ''
    this.decoder = new TextDecoder()
    this.closed = false
    this.draining = false
    this.closeReason = undefined

    let finishRead
    const stdoutDone = new Promise(resolve => { finishRead = resolve })
    const read = chunk => this.onData(chunk)
    for (const event of ['end', 'close', 'error']) handle.stdout.on(event, finishRead)
    handle.stdout.on('data', read)
    this.detachStdout = () => {
      handle.stdout.off?.('data', read)
      for (const event of ['end', 'close', 'error']) handle.stdout.off?.(event, finishRead)
      finishRead()
      // A descendant may hold the caller-owned read end open past process exit.
      if (this.draining) handle.stdout.destroy?.()
    }
    handle.stdin?.on?.('error', () => {})
    handle.done.then(
      async outcome => {
        if (this.closed) return
        // DSH reports the process outcome independently of raw stdout. Consume
        // already-written replies and notifications, but don't start more work
        // or hang forever if a descendant inherited the pipe.
        this.draining = true
        let timer
        await Promise.race([stdoutDone, new Promise(resolve => { timer = setTimeout(resolve, EXIT_DRAIN_MS) })])
        clearTimeout(timer)
        this.onExit(outcome)
      },
      error => this.onExit(undefined, error),
    )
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
    this.detachStdout()
    this.buffer = ''
    this.rejectAll(new JsonRpcClosedError(this.prefix, reason))
    try { this.handle.stdin?.end?.() } catch {}
    try { this.handle.terminate?.() } catch {}
    await this.handle.waitForExit?.(AbortSignal.timeout(8_000)).catch(() => false)
  }

  write(message) {
    if (this.closed || this.draining) return
    try {
      this.handle.stdin?.write?.(`${JSON.stringify(message)}\n`)
    } catch {
      // Pipe may already be closed; exit handler will settle pending requests.
    }
  }

  onData(chunk) {
    if (this.closed) return
    this.buffer += this.decoder.decode(chunk, { stream: true })
    let idx
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx)
      this.buffer = this.buffer.slice(idx + 1)
      if (line.trim() !== '') this.onLine(line)
      if (this.closed) return
    }
    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxLineBufferBytes) {
      const err = new JsonRpcProtocolError(this.prefix, 'stream', {
        message: `line buffer exceeded ${this.maxLineBufferBytes} byte limit without newline`,
      })
      this.buffer = ''
      this.closed = true
      this.closeReason = 'buffer-overflow'
      this.detachStdout()
      this.rejectAll(err)
      this.hooks.onExit?.(undefined, err)
      try { this.handle.stdin?.end?.() } catch {}
      try { this.handle.terminate?.() } catch {}
    }
  }

  onLine(line) {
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
    this.detachStdout()
    const stderr = this.handle?.collected?.stderr?.readFrom?.(0)?.text || outcome?.stderr || ''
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
