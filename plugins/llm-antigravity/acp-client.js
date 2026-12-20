/**
 * Minimal Agent Client Protocol client over a harness subprocess handle.
 *
 * Framing is newline-delimited JSON-RPC 2.0 on the child's stdio. Server
 * requests (`session/request_permission`) are answered through
 * `hooks.onServerRequest`; notifications (`session/update`) through
 * `hooks.onNotification`. Nothing here knows what a prompt means.
 */

/** The child process ended before it answered a pending request. */
export class AcpExitError extends Error {
  constructor(outcome) {
    super(`antigravity: the ACP process exited (exit code ${outcome?.exitCode ?? 'none'}, signal ${outcome?.signal ?? 'none'})`)
    this.name = 'AcpExitError'
    this.code = 'TRANSPORT'
    this.outcome = outcome
  }
}

/** The server answered a request with a JSON-RPC error. */
export class AcpRpcError extends Error {
  constructor(method, error) {
    super(`antigravity: ${method} failed: ${error?.message ?? 'JSON-RPC error'}${error?.code !== undefined ? ` (code ${error.code})` : ''}`)
    this.name = 'AcpRpcError'
    this.code = 'TRANSPORT'
    this.method = method
    this.rpcCode = error?.code
    this.details = error?.data
  }
}

export class AcpConnection {
  /**
   * @param {object} handle - result of `ctx.subprocess.spawn` with `stdin: 'pipe'` and `stdout: 'pipe'`.
   * @param {{ onNotification?: Function, onServerRequest?: Function, onExit?: Function }} [hooks]
   */
  constructor(handle, hooks = {}) {
    this.handle = handle
    this.hooks = hooks
    this.nextId = 1
    this.pending = new Map()
    this.buffer = ''
    this.decoder = new TextDecoder()
    this.closed = false
    handle.stdout.on('data', (chunk) => this.onData(chunk))
    handle.done.then(
      (outcome) => this.onExit(outcome),
      () => this.onExit(undefined),
    )
  }

  /** Send a request and await its response; an aborted signal rejects immediately. */
  request(method, params, signal) {
    if (this.closed) return Promise.reject(new AcpExitError(undefined))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id)
        const error = new Error(`antigravity: ${method} was cancelled`)
        error.name = 'AbortError'
        reject(error)
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      this.pending.set(id, { resolve, reject, signal, onAbort, method })
      signal?.addEventListener('abort', onAbort, { once: true })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** Send a notification; no response is expected. */
  notify(method, params) {
    this.write({ jsonrpc: '2.0', method, params })
  }

  /** End stdin and terminate the managed process range. */
  async close() {
    if (this.closed) return
    this.closed = true
    this.rejectAll(new AcpExitError(undefined))
    this.handle.stdin?.end()
    this.handle.terminate()
    await this.handle.waitForExit(AbortSignal.timeout(8000)).catch(() => false)
  }

  write(message) {
    if (this.closed) return
    this.handle.stdin?.write(`${JSON.stringify(message)}\n`)
  }

  onData(chunk) {
    this.buffer += this.decoder.decode(chunk, { stream: true })
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      if (line.trim() !== '') this.onLine(line)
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
      void this.answer(message)
      return
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id)
      if (pending === undefined) return
      this.pending.delete(message.id)
      pending.signal?.removeEventListener('abort', pending.onAbort)
      if (message.error !== undefined) pending.reject(new AcpRpcError(pending.method ?? 'request', message.error))
      else pending.resolve(message.result)
      return
    }
    if (message.method !== undefined) this.hooks.onNotification?.(message.method, message.params ?? {})
  }

  /** Answer one server request; a throwing hook becomes a JSON-RPC internal error. */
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

  onExit(outcome) {
    if (this.closed) return
    this.closed = true
    this.rejectAll(new AcpExitError(outcome))
    this.hooks.onExit?.(outcome)
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      pending.signal?.removeEventListener('abort', pending.onAbort)
      pending.reject(error)
    }
    this.pending.clear()
  }
}
