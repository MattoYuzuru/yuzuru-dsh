/**
 * Pure Node 24+ upstream MCP client pool for `@local/dsh-mcp-router`.
 *
 * Supports BOTH:
 *  - `stdio`: newline-delimited JSON-RPC 2.0 over spawned child processes (no shell)
 *  - `streamable-http`: HTTP POST JSON-RPC with `Accept: application/json, text/event-stream`,
 *    parsing both JSON and streaming SSE bodies, tracking `Mcp-Session-Id`, resolving safe
 *    `headersCommand` via async `execFile`, and auto-reinitializing on HTTP 404 / session-expired.
 *
 * Includes single-flight connection deduplication, background `prewarm()`,
 * 10-minute idle reaper for stdio children (never reaping in-flight calls),
 * and `<1s` deterministic `dispose()`.
 */

import { spawn } from 'node:child_process'
import { buildChildEnv, DEFAULT_CALL_TIMEOUT_MS, DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_IDLE_TTL_MS, resolveHeadersCommand } from './config.js'

const CLIENT_INFO = Object.freeze({ name: 'dsh-mcp-router', version: '0.1.0' })
const SUPPORTED_PROTOCOL_VERSION = '2025-06-18'
const STDERR_RING_LIMIT = 4096
const MAX_STDOUT_BYTES = 16 * 1024 * 1024
const SESSION_EXPIRED_RE = /(?:session\s+(?:not\s+found|expired|invalid|terminated|closed)|invalid\s+session|unknown\s+session|missing\s+mcp-session-id)/i

function makeAbortError(message = 'Operation aborted') {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function killChildProcessGroup(child, sig) {
  if (!child) return
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, sig)
      return
    } catch {
      // Fallback to direct child signal if process group already exited or differs.
    }
  }
  try {
    child.kill(sig)
  } catch {}
}

function awaitWithCallerSignal(entry, callerSignal) {
  if (callerSignal?.aborted) {
    return Promise.reject(callerSignal.reason ?? makeAbortError())
  }
  entry.waiters++
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (fn, val) => {
      if (done) return
      done = true
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort)
      entry.waiters = Math.max(0, entry.waiters - 1)
      if (entry.waiters === 0 && !entry.settled) {
        entry.ac.abort(makeAbortError('All callers cancelled'))
      }
      fn(val)
    }
    const onCallerAbort = () => {
      finish(reject, callerSignal.reason ?? makeAbortError())
    }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    entry.promise.then(
      (val) => finish(resolve, val),
      (err) => finish(reject, err),
    )
  })
}

function combineSignals(timeoutMs, callerSignal) {
  const controller = new AbortController()
  let timer = null
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? makeAbortError('Cancelled by caller'))
  }

  if (callerSignal?.aborted) {
    onCallerAbort()
  } else if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true })
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new Error(`MCP upstream request timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()
  }

  return {
    signal: controller.signal,
    cleanup() {
      if (timer !== null) clearTimeout(timer)
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort)
    },
  }
}

/**
 * Parse a streaming `text/event-stream` HTTP response body until a JSON-RPC
 * response matching `expectedId` is received, then cancel the reader immediately.
 */
async function readSseJsonRpcResponse(response, expectedId, signal) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const rawText = await response.text()
    return parseSseBufferForId(rawText, expectedId)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let dataLines = []
  let matched = null
  let fallbackMsg = null

  const processEventBlock = () => {
    if (dataLines.length === 0) return false
    const payload = dataLines.join('\n').trim()
    dataLines = []
    if (!payload || payload === '[DONE]') return false
    let parsed
    try {
      parsed = JSON.parse(payload)
    } catch {
      return false
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed]
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue
      if (expectedId !== null && msg.id === expectedId) {
        matched = msg
        return true
      }
      if (fallbackMsg === null && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
        fallbackMsg = msg
      }
    }
    return false
  }

  const onAbort = () => {
    void reader.cancel().catch(() => {})
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    while (true) {
      if (signal?.aborted) throw signal.reason ?? makeAbortError()
      const { done, value } = await reader.read()
      if (value) {
        buffer += decoder.decode(value, { stream: !done })
      } else if (done) {
        buffer += decoder.decode()
      }

      let nlIdx
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx).replace(/\r$/, '')
        buffer = buffer.slice(nlIdx + 1)

        if (line === '') {
          if (processEventBlock()) {
            await reader.cancel().catch(() => {})
            return matched
          }
          continue
        }
        if (line.startsWith(':')) continue
        if (line.startsWith('data:')) {
          const content = line.slice(5)
          dataLines.push(content.startsWith(' ') ? content.slice(1) : content)
        }
      }

      if (done) {
        if (buffer.length > 0) {
          const tail = buffer.replace(/\r$/, '')
          if (tail.startsWith('data:')) {
            const content = tail.slice(5)
            dataLines.push(content.startsWith(' ') ? content.slice(1) : content)
          }
        }
        processEventBlock()
        break
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    try {
      reader.releaseLock()
    } catch {}
  }

  return matched ?? fallbackMsg
}

function parseSseBufferForId(rawText, expectedId) {
  const blocks = String(rawText ?? '').replace(/\r\n/g, '\n').split('\n\n')
  let fallback = null
  for (const block of blocks) {
    const dataLines = []
    for (const line of block.split('\n')) {
      if (line.startsWith('data:')) {
        const content = line.slice(5)
        dataLines.push(content.startsWith(' ') ? content.slice(1) : content)
      }
    }
    if (dataLines.length === 0) continue
    try {
      const parsed = JSON.parse(dataLines.join('\n').trim())
      const messages = Array.isArray(parsed) ? parsed : [parsed]
      for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue
        if (expectedId !== null && msg.id === expectedId) return msg
        if (!fallback && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
          fallback = msg
        }
      }
    } catch {}
  }
  return fallback
}

// ---------------------------------------------------------------------------
// Stdio Upstream Client
// ---------------------------------------------------------------------------

class StdioMcpConnection {
  constructor(serverConfig, { onExit, logger }) {
    this.config = serverConfig
    this.transport = 'stdio'
    this.onExit = onExit
    this.logger = logger
    this.child = null
    this.nextId = 1
    this.pending = new Map()
    this.stdoutBuf = ''
    this.stderrRing = ''
    this.inFlight = 0
    this.lastUsedAt = Date.now()
    this.closed = false
    this.protocolVersion = SUPPORTED_PROTOCOL_VERSION
    this.serverInfo = null
    this.capabilities = {}
    this.instructions = ''
  }

  async connect(signal) {
    if (this.closed) throw new Error(`Connection to "${this.config.name}" is closed`)
    const child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd || undefined,
      env: buildChildEnv(this.config.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: process.platform !== 'win32',
    })
    this.child = child

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      this.stderrRing = (this.stderrRing + chunk).slice(-STDERR_RING_LIMIT)
    })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      this._onStdoutChunk(chunk)
    })

    const earlyExit = new Promise((_, reject) => {
      child.once('error', (err) => {
        this._handleDisconnect(new Error(`Failed to spawn stdio MCP "${this.config.name}": ${err.message}`))
        reject(err)
      })
      child.once('exit', (code, sig) => {
        const tail = this.stderrRing.trim()
        const detail = tail ? ` | stderr: ${tail.slice(-400)}` : ''
        const msg = `Stdio MCP "${this.config.name}" exited (code=${code}, signal=${sig})${detail}`
        this._handleDisconnect(new Error(msg))
        reject(new Error(msg))
      })
    })
    // Prevent unhandled rejection once initialize completes
    earlyExit.catch(() => {})

    const initResult = await Promise.race([
      this.request(
        'initialize',
        {
          protocolVersion: SUPPORTED_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
        { timeoutMs: this.config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS, signal },
      ),
      earlyExit,
    ])

    this.protocolVersion =
      typeof initResult?.protocolVersion === 'string' && initResult.protocolVersion.trim()
        ? initResult.protocolVersion.trim()
        : SUPPORTED_PROTOCOL_VERSION
    this.serverInfo = initResult?.serverInfo ?? null
    this.capabilities = initResult?.capabilities ?? {}
    this.instructions = typeof initResult?.instructions === 'string' ? initResult.instructions : ''

    this.notify('notifications/initialized')
    this.lastUsedAt = Date.now()
    return this
  }

  _onStdoutChunk(chunk) {
    if (this.closed) return
    const nextBytes = Buffer.byteLength(this.stdoutBuf, 'utf8') + Buffer.byteLength(chunk, 'utf8')
    if (nextBytes > MAX_STDOUT_BYTES) {
      this.stdoutBuf = ''
      const err = new Error(`Stdio MCP "${this.config.name}" stdout frame exceeded ${MAX_STDOUT_BYTES} bytes`)
      this.logger?.(`[mcp-router:${this.config.name}] ${err.message}; terminating child\n`)
      void this.close(200, err).catch(() => {})
      return
    }
    this.stdoutBuf += chunk
    let nlIdx
    while ((nlIdx = this.stdoutBuf.indexOf('\n')) !== -1) {
      const line = this.stdoutBuf.slice(0, nlIdx).trim()
      this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        this.logger?.(`[mcp-router:${this.config.name}] ignored non-JSON stdout line\n`)
        continue
      }
      this._dispatchMessage(msg)
    }
  }

  _dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object') return
    if (msg.id === undefined || msg.id === null) return
    const waiter = this.pending.get(msg.id)
    if (!waiter) return
    this.pending.delete(msg.id)
    waiter.cleanup()
    if (msg.error) {
      const err = new Error(
        typeof msg.error.message === 'string'
          ? msg.error.message
          : `MCP JSON-RPC error (${msg.error.code ?? 'unknown'})`,
      )
      err.code = msg.error.code
      err.data = msg.error.data
      waiter.reject(err)
    } else {
      waiter.resolve(msg.result)
    }
  }

  _handleDisconnect(error) {
    if (this.closed) return
    this.closed = true
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id)
      waiter.cleanup()
      waiter.reject(error)
    }
    this.onExit?.(this)
  }

  notify(method, params) {
    if (this.closed || !this.child?.stdin || this.child.stdin.destroyed) return
    const payload = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params }
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`)
    } catch {}
  }

  request(method, params, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal } = {}) {
    if (this.closed || !this.child?.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error(`Stdio MCP "${this.config.name}" is not connected`))
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? makeAbortError())
    }

    const id = this.nextId++
    const { signal: combinedSignal, cleanup } = combineSignals(timeoutMs, signal)

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        cleanup()
        this.notify('notifications/cancelled', {
          requestId: id,
          reason: combinedSignal.reason instanceof Error ? combinedSignal.reason.message : 'Cancelled',
        })
        reject(combinedSignal.reason ?? makeAbortError())
      }
      combinedSignal.addEventListener('abort', onAbort, { once: true })

      this.pending.set(id, {
        resolve,
        reject,
        cleanup: () => {
          combinedSignal.removeEventListener('abort', onAbort)
          cleanup()
        },
      })

      const payload =
        params === undefined
          ? { jsonrpc: '2.0', id, method }
          : { jsonrpc: '2.0', id, method, params }

      try {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch (writeErr) {
        const entry = this.pending.get(id)
        if (entry) {
          this.pending.delete(id)
          entry.cleanup()
        }
        reject(writeErr)
      }
    })
  }

  async close(graceMs = 350, disconnectError = null) {
    if (this.closed && !this.child) return
    const child = this.child
    this._handleDisconnect(disconnectError ?? new Error(`Stdio MCP "${this.config.name}" closed`))
    if (!child) return

    try {
      child.stdin?.end()
    } catch {}

    if (child.exitCode !== null || child.signalCode !== null) {
      return
    }

    await new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        clearTimeout(finalTimer)
        resolve()
      }
      child.once('exit', done)
      child.once('close', done)

      killChildProcessGroup(child, 'SIGTERM')

      const killTimer = setTimeout(() => {
        if (!settled && child.exitCode === null && child.signalCode === null) {
          killChildProcessGroup(child, 'SIGKILL')
        }
      }, graceMs)
      killTimer.unref?.()

      const finalTimer = setTimeout(done, graceMs + 250)
      finalTimer.unref?.()
    })
  }
}

// ---------------------------------------------------------------------------
// Streamable-HTTP Upstream Client
// ---------------------------------------------------------------------------

class StreamableHttpMcpConnection {
  constructor(serverConfig, { fetchImpl = globalThis.fetch, logger }) {
    this.config = serverConfig
    this.transport = 'streamable-http'
    this.fetchImpl = fetchImpl
    this.logger = logger
    this.nextId = 1
    this.sessionId = null
    this.protocolVersion = null
    this.serverInfo = null
    this.capabilities = {}
    this.instructions = ''
    this.dynamicHeaders = null
    this.inFlight = 0
    this.lastUsedAt = Date.now()
    this.closed = false
    this._reinitEntry = null
  }

  async _buildHeaders({ forceRefreshHeaders = false, includeProtocol = true, signal } = {}) {
    const merged = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (this.config.headers) {
      for (const [k, v] of Object.entries(this.config.headers)) {
        merged[k] = v
      }
    }
    if (this.config.headersCommand) {
      if (forceRefreshHeaders || this.dynamicHeaders === null) {
        this.dynamicHeaders = await resolveHeadersCommand(this.config.headersCommand, {
          timeoutMs: this.config.headersCommandTimeoutMs,
          signal,
        })
      }
      for (const [k, v] of Object.entries(this.dynamicHeaders)) {
        merged[k] = v
      }
    }
    if (this.sessionId) {
      merged['mcp-session-id'] = this.sessionId
    }
    if (includeProtocol && this.protocolVersion) {
      merged['mcp-protocol-version'] = this.protocolVersion
    }
    return merged
  }

  async _sendRpc(payload, { timeoutMs, signal, forceRefreshHeaders = false, includeProtocol = true } = {}) {
    const { signal: combinedSignal, cleanup } = combineSignals(timeoutMs, signal)
    try {
      const headers = await this._buildHeaders({ forceRefreshHeaders, includeProtocol, signal: combinedSignal })
      const res = await this.fetchImpl(this.config.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: combinedSignal,
      })

      const nextSessionId = res.headers?.get?.('mcp-session-id')
      if (nextSessionId && nextSessionId.trim()) {
        this.sessionId = nextSessionId.trim()
      }

      if (res.status === 202 || res.status === 204) {
        await res.body?.cancel?.().catch(() => {})
        return { status: res.status, message: null }
      }

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '')
        const err = new Error(
          `Streamable-HTTP MCP "${this.config.name}" HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ''}`,
        )
        err.httpStatus = res.status
        err.bodyText = bodyText
        throw err
      }

      const contentType = String(res.headers?.get?.('content-type') ?? '').toLowerCase()
      const expectedId = payload.id ?? null

      if (contentType.includes('text/event-stream')) {
        const message = await readSseJsonRpcResponse(res, expectedId, combinedSignal)
        return { status: res.status, message }
      }

      const rawText = await res.text()
      if (!rawText.trim()) {
        return { status: res.status, message: null }
      }
      const parsed = JSON.parse(rawText)
      let message = parsed
      if (Array.isArray(parsed)) {
        message =
          (expectedId !== null ? parsed.find((m) => m && m.id === expectedId) : null) ??
          parsed[0] ??
          null
      }
      return { status: res.status, message }
    } finally {
      cleanup()
    }
  }

  async connect(signal, { forceRefreshHeaders = false } = {}) {
    if (this.closed) throw new Error(`Connection to "${this.config.name}" is closed`)
    this.sessionId = null
    this.protocolVersion = null

    const id = this.nextId++
    const { message } = await this._sendRpc(
      {
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: SUPPORTED_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
      },
      {
        timeoutMs: this.config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
        signal,
        forceRefreshHeaders,
        includeProtocol: false,
      },
    )

    if (message?.error) {
      const err = new Error(message.error.message || 'MCP initialize failed')
      err.code = message.error.code
      throw err
    }

    const initResult = message?.result ?? {}
    this.protocolVersion =
      typeof initResult.protocolVersion === 'string' && initResult.protocolVersion.trim()
        ? initResult.protocolVersion.trim()
        : SUPPORTED_PROTOCOL_VERSION
    this.serverInfo = initResult.serverInfo ?? null
    this.capabilities = initResult.capabilities ?? {}
    this.instructions = typeof initResult.instructions === 'string' ? initResult.instructions : ''

    // Send `notifications/initialized` (best-effort; ignore 202/204)
    try {
      await this._sendRpc(
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { timeoutMs: 5000, signal, includeProtocol: true },
      )
    } catch (err) {
      this.logger?.(`[mcp-router:${this.config.name}] notifications/initialized warning: ${err.message}\n`)
    }

    this.lastUsedAt = Date.now()
    return this
  }

  async _reinitializeSingleFlight(signal, forceRefreshHeaders = false) {
    if (signal?.aborted) throw signal.reason ?? makeAbortError()

    while (this._reinitEntry) {
      const existing = this._reinitEntry
      if (forceRefreshHeaders && !existing.forceRefreshHeaders) {
        await awaitWithCallerSignal(existing, signal).catch(() => {})
        continue
      }
      return await awaitWithCallerSignal(existing, signal)
    }

    const ac = new AbortController()
    const entry = {
      ac,
      waiters: 0,
      settled: false,
      forceRefreshHeaders,
      promise: null,
    }
    entry.promise = this.connect(ac.signal, { forceRefreshHeaders }).finally(() => {
      entry.settled = true
      if (this._reinitEntry === entry) {
        this._reinitEntry = null
      }
    })
    entry.promise.catch(() => {})
    this._reinitEntry = entry
    return await awaitWithCallerSignal(entry, signal)
  }

  _shouldRetrySession(err) {
    if (!err) return false
    if (err.httpStatus === 404) return true
    if (err.httpStatus === 401 && this.config.headersCommand) return true
    const msg = `${err.message ?? ''} ${err.bodyText ?? ''}`
    return SESSION_EXPIRED_RE.test(msg)
  }

  async request(method, params, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal } = {}) {
    if (this.closed) {
      throw new Error(`Streamable-HTTP MCP "${this.config.name}" is closed`)
    }

    const attempt = async () => {
      const id = this.nextId++
      const payload =
        params === undefined
          ? { jsonrpc: '2.0', id, method }
          : { jsonrpc: '2.0', id, method, params }
      const { message } = await this._sendRpc(payload, { timeoutMs, signal })
      if (!message) {
        throw new Error(`Streamable-HTTP MCP "${this.config.name}" returned empty response for ${method}`)
      }
      if (message.error) {
        const err = new Error(
          typeof message.error.message === 'string'
            ? message.error.message
            : `MCP JSON-RPC error (${message.error.code ?? 'unknown'})`,
        )
        err.code = message.error.code
        err.data = message.error.data
        throw err
      }
      return message.result
    }

    try {
      return await attempt()
    } catch (err) {
      if (!this.closed && !signal?.aborted && this._shouldRetrySession(err)) {
        const forceRefreshHeaders = err.httpStatus === 401
        this.logger?.(`[mcp-router:${this.config.name}] session expired (status=${err.httpStatus ?? 'rpc'}); reinitializing...\n`)
        await this._reinitializeSingleFlight(signal, forceRefreshHeaders)
        return await attempt()
      }
      throw err
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    if (this._reinitEntry && !this._reinitEntry.settled) {
      this._reinitEntry.ac.abort(makeAbortError('Connection closed'))
    }
    if (this.sessionId && typeof this.fetchImpl === 'function') {
      const { signal, cleanup } = combineSignals(500)
      try {
        const headers = await this._buildHeaders({ includeProtocol: true, signal })
        await this.fetchImpl(this.config.url, {
          method: 'DELETE',
          headers,
          signal,
        })
      } catch {
        // Best-effort session teardown.
      } finally {
        cleanup()
      }
    }
    this.sessionId = null
  }
}

// ---------------------------------------------------------------------------
// Upstream Pool Manager
// ---------------------------------------------------------------------------

export class UpstreamPool {
  /**
   * @param {object} config - normalized router config
   * @param {{ fetchImpl?: typeof fetch, logger?: (msg: string) => void, reaperIntervalMs?: number }} [options]
   */
  constructor(config, options = {}) {
    this.config = config
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.logger = options.logger ?? ((msg) => process.stderr.write(msg))
    /** @type {Map<string, StdioMcpConnection | StreamableHttpMcpConnection>} */
    this.connections = new Map()
    /** @type {Map<string, Promise<StdioMcpConnection | StreamableHttpMcpConnection>>} */
    this.connecting = new Map()
    /** @type {Map<string, string>} */
    this.lastErrors = new Map()
    this.disposed = false
    this._reaperTimer = null
    this._reaperIntervalMs = options.reaperIntervalMs ?? null

    this._startIdleReaper()
  }

  listEnabledServerNames() {
    return Object.values(this.config.servers ?? {})
      .filter((s) => !s.disabled)
      .map((s) => s.name)
      .sort()
  }

  getServerConfig(serverName) {
    return this.config.servers?.[serverName] ?? null
  }

  getServerStates(cachedServerNames = new Set()) {
    const states = {}
    for (const [name, cfg] of Object.entries(this.config.servers ?? {})) {
      if (cfg.disabled) {
        states[name] = 'disabled'
      } else if (this.connections.has(name)) {
        states[name] = 'connected'
      } else if (this.connecting.has(name)) {
        states[name] = 'connecting'
      } else if (this.lastErrors.has(name) && !cachedServerNames.has(name)) {
        states[name] = 'error'
      } else if (cachedServerNames.has(name)) {
        states[name] = 'cached'
      } else {
        states[name] = 'cold'
      }
    }
    return states
  }

  getHealthDetails() {
    const out = {}
    for (const [name, cfg] of Object.entries(this.config.servers ?? {})) {
      const conn = this.connections.get(name)
      out[name] = {
        transport: cfg.transport,
        disabled: cfg.disabled,
        state: cfg.disabled
          ? 'disabled'
          : conn
            ? 'connected'
            : this.connecting.has(name)
              ? 'connecting'
              : 'idle',
        inFlight: conn?.inFlight ?? 0,
        lastUsedAt: conn?.lastUsedAt ?? null,
        pid: conn?.child?.pid ?? null,
        lastError: this.lastErrors.get(name) ?? null,
      }
    }
    return out
  }

  /**
   * Single-flight connect to an upstream MCP server with ref-counted caller abort isolation.
   */
  async connect(serverName, { signal } = {}) {
    if (this.disposed) throw new Error('UpstreamPool has been disposed')
    if (signal?.aborted) throw signal.reason ?? makeAbortError()
    const cfg = this.getServerConfig(serverName)
    if (!cfg) {
      throw new Error(`Unknown MCP server "${serverName}"`)
    }
    if (cfg.disabled) {
      throw new Error(`MCP server "${serverName}" is disabled in configuration`)
    }

    const existing = this.connections.get(serverName)
    if (existing && !existing.closed) {
      existing.lastUsedAt = Date.now()
      return existing
    }

    let entry = this.connecting.get(serverName)
    if (!entry) {
      const ac = new AbortController()
      const conn =
        cfg.transport === 'streamable-http'
          ? new StreamableHttpMcpConnection(cfg, {
              fetchImpl: this.fetchImpl,
              logger: this.logger,
            })
          : new StdioMcpConnection(cfg, {
              logger: this.logger,
              onExit: (deadConn) => {
                if (this.connections.get(serverName) === deadConn) {
                  this.connections.delete(serverName)
                }
              },
            })

      entry = {
        ac,
        conn,
        waiters: 0,
        settled: false,
        promise: null,
      }
      entry.promise = conn
        .connect(ac.signal)
        .then((readyConn) => {
          if (this.disposed) {
            void readyConn.close().catch(() => {})
            throw new Error('UpstreamPool disposed during connect')
          }
          this.connections.set(serverName, readyConn)
          this.lastErrors.delete(serverName)
          return readyConn
        })
        .catch((err) => {
          this.lastErrors.set(serverName, err instanceof Error ? err.message : String(err))
          void conn.close().catch(() => {})
          throw err
        })
        .finally(() => {
          entry.settled = true
          if (this.connecting.get(serverName) === entry) {
            this.connecting.delete(serverName)
          }
        })
      entry.promise.catch(() => {})
      this.connecting.set(serverName, entry)
    }

    return await awaitWithCallerSignal(entry, signal)
  }

  /**
   * Pre-warm a list of servers in the background (single-flight, never throws).
   */
  async prewarm(serverNames = []) {
    const names = [...new Set(serverNames.map((s) => String(s ?? '').trim()).filter(Boolean))]
    const results = {}
    await Promise.all(
      names.map(async (name) => {
        const cfg = this.getServerConfig(name)
        if (!cfg || cfg.disabled) {
          results[name] = { ok: false, state: cfg?.disabled ? 'disabled' : 'unknown' }
          return
        }
        try {
          await this.connect(name)
          results[name] = { ok: true, state: 'connected' }
        } catch (err) {
          results[name] = {
            ok: false,
            state: 'error',
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }),
    )
    return results
  }

  async _withConnection(serverName, signal, fn) {
    const conn = await this.connect(serverName, { signal })
    conn.inFlight++
    conn.lastUsedAt = Date.now()
    try {
      return await fn(conn)
    } finally {
      conn.inFlight = Math.max(0, conn.inFlight - 1)
      conn.lastUsedAt = Date.now()
    }
  }

  /**
   * Inspect an upstream server: connects, fetches paginated `tools/list` and
   * optional `resources/list`, and captures server `instructions`.
   */
  async inspectServer(serverName, { signal } = {}) {
    return this._withConnection(serverName, signal, async (conn) => {
      const tools = []
      if (conn.capabilities?.tools !== undefined || Object.keys(conn.capabilities ?? {}).length === 0) {
        let cursor = undefined
        for (let page = 0; page < 50; page++) {
          const res = await conn.request('tools/list', cursor ? { cursor } : {}, {
            timeoutMs: conn.config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
            signal,
          })
          if (Array.isArray(res?.tools)) tools.push(...res.tools)
          if (typeof res?.nextCursor === 'string' && res.nextCursor) {
            cursor = res.nextCursor
          } else {
            break
          }
        }
      }

      const resources = []
      if (conn.capabilities?.resources !== undefined) {
        try {
          let cursor = undefined
          for (let page = 0; page < 20; page++) {
            const res = await conn.request('resources/list', cursor ? { cursor } : {}, {
              timeoutMs: 15_000,
              signal,
            })
            if (Array.isArray(res?.resources)) resources.push(...res.resources)
            if (typeof res?.nextCursor === 'string' && res.nextCursor) {
              cursor = res.nextCursor
            } else {
              break
            }
          }
        } catch {
          // Optional capability; ignore if server does not implement resources/list.
        }
      }

      return {
        server: serverName,
        fetchedAt: new Date().toISOString(),
        protocolVersion: conn.protocolVersion,
        serverInfo: conn.serverInfo,
        instructions: conn.instructions || '',
        tools,
        resources,
      }
    })
  }

  /**
   * Execute `tools/call` on an upstream server and return `CallToolResult` verbatim.
   */
  async callTool(serverName, toolName, args = {}, { signal } = {}) {
    const cfg = this.getServerConfig(serverName)
    const timeoutMs = cfg?.callTimeoutMs ?? this.config.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    return this._withConnection(serverName, signal, async (conn) => {
      const result = await conn.request(
        'tools/call',
        { name: toolName, arguments: args && typeof args === 'object' ? args : {} },
        { timeoutMs, signal },
      )
      return result
    })
  }

  /**
   * Execute `resources/read` on an upstream server and return result verbatim.
   */
  async readResource(serverName, uri, { signal } = {}) {
    const cfg = this.getServerConfig(serverName)
    const timeoutMs = cfg?.callTimeoutMs ?? this.config.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    return this._withConnection(serverName, signal, async (conn) => {
      return await conn.request('resources/read', { uri }, { timeoutMs, signal })
    })
  }

  /**
   * Reap idle stdio child processes whose idle duration exceeds `idleTtlMs`
   * and have zero in-flight requests.
   */
  async reapIdleNow(now = Date.now()) {
    const reaped = []
    for (const [name, conn] of [...this.connections.entries()]) {
      if (conn.transport !== 'stdio') continue
      if (conn.inFlight > 0) continue
      const ttl = conn.config.idleTtlMs ?? this.config.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
      if (now - conn.lastUsedAt >= ttl) {
        this.connections.delete(name)
        reaped.push(name)
        await conn.close(300).catch(() => {})
      }
    }
    return reaped
  }

  _startIdleReaper() {
    const ttls = [
      this.config.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
      ...Object.values(this.config.servers ?? {}).map((s) => s.idleTtlMs ?? DEFAULT_IDLE_TTL_MS),
    ].filter((v) => Number.isFinite(v) && v > 0)

    const minTtl = ttls.length > 0 ? Math.min(...ttls) : DEFAULT_IDLE_TTL_MS
    const intervalMs =
      this._reaperIntervalMs !== null
        ? Math.max(20, this._reaperIntervalMs)
        : Math.min(30_000, Math.max(50, Math.floor(minTtl / 4)))

    this._reaperTimer = setInterval(() => {
      if (this.disposed) return
      void this.reapIdleNow().catch(() => {})
    }, intervalMs)
    this._reaperTimer.unref?.()
  }

  /**
   * Apply a live configuration reload, closing connections that were removed,
   * disabled, or changed in transport/endpoint/command settings.
   */
  async updateConfig(nextConfig) {
    const prevServers = this.config?.servers ?? {}
    const nextServers = nextConfig?.servers ?? {}
    this.config = nextConfig

    const toClose = []
    for (const [name, conn] of [...this.connections.entries()]) {
      const prev = prevServers[name]
      const next = nextServers[name]
      const changed =
        !next ||
        next.disabled ||
        JSON.stringify({
          transport: prev?.transport,
          command: prev?.command,
          args: prev?.args,
          cwd: prev?.cwd,
          env: prev?.env,
          url: prev?.url,
          headers: prev?.headers,
          headersCommand: prev?.headersCommand,
        }) !==
          JSON.stringify({
            transport: next.transport,
            command: next.command,
            args: next.args,
            cwd: next.cwd,
            env: next.env,
            url: next.url,
            headers: next.headers,
            headersCommand: next.headersCommand,
          })
      if (changed) {
        this.connections.delete(name)
        toClose.push(conn.close(300).catch(() => {}))
      }
    }

    for (const name of [...this.lastErrors.keys()]) {
      if (!nextServers[name] || nextServers[name].disabled) {
        this.lastErrors.delete(name)
      }
    }

    if (toClose.length > 0) {
      await Promise.allSettled(toClose)
    }
  }

  /**
   * Deterministically close all connections and terminate stdio children in <1s.
   */
  async dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this._reaperTimer !== null) {
      clearInterval(this._reaperTimer)
      this._reaperTimer = null
    }
    const conns = [...this.connections.values()]
    for (const entry of this.connecting.values()) {
      try {
        entry.ac.abort(new Error('UpstreamPool disposed'))
      } catch {}
      if (entry.conn && !conns.includes(entry.conn)) {
        conns.push(entry.conn)
      }
    }
    this.connections.clear()
    this.connecting.clear()
    await Promise.allSettled(conns.map((c) => c.close(300)))
  }
}
