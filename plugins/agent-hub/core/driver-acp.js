/**
 * Universal Agent Client Protocol (ACP) driver for Agent Hub.
 *
 * Powers Google Antigravity (`agy acp --sandbox`), Gemini CLI, OpenCode (`opencode acp`),
 * and any other stdio JSON-RPC 2.0 ACP agent in BOTH roles:
 *   1. Main Orchestrator (persistent per-session ACP process in `cwd`, model & effort selection,
 *      reasoning + tool traces, sandbox-aware Harness `ctx.approval` permission bridging).
 *   2. Subagent (one-shot isolated ACP process per activation, visible in Trajectory,
 *      guaranteed zero-leak teardown and never-rejecting result settlement).
 */

import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { JsonRpcClosedError, JsonRpcExitError, JsonRpcProtocolError, JsonRpcStdioConnection } from './protocol-acp.js'
import { StreamBlockWriter } from './stream-blocks.js'
import {
  bindAbortListener,
  combineSignals,
  extractDisposedSessionId,
  getService,
  limitSubagentDiagnostic,
  resolveSessionCwd,
  resolveSessionPolicy,
  waitWithSignal,
} from './policy.js'
import {
  ANTIGRAVITY_FALLBACK_LISTING,
  GEMINI_CLI_FALLBACK_LISTING,
  buildAcpCatalog,
  catalogSignature,
  resolveAcpVariant,
  toModelInfo,
  toResolvedModelInfo,
} from './catalog.js'
import {
  continuationContext,
  followUpText,
  humanMessages,
  oneShotText,
  promptBlocks,
  routeUiGuidance,
  subagentPromptText,
  summarizeArgs,
  transcript,
  workingDirectoryFrom,
} from './prompt.js'

const REAP_INTERVAL_MS = 60_000
const CATALOG_REFRESH_MS = 10 * 60_000
const CATALOG_TIMEOUT_MS = 15_000
const FAILURE_BACKOFF_MS = 30_000
const STDERR_TAIL_BYTES = 16 * 1024

class RouteError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RouteError'
    this.code = code
  }
}

export class AcpDriver {
  constructor(ctx, config, options = {}) {
    this.ctx = ctx
    this.config = config
    this.onCatalogUpdate = options.onCatalogUpdate
    this.sessions = new Map()
    this.activeSubagents = new Set()
    this.disposeAbort = new AbortController()
    this.disposed = false
    this.refreshing = undefined
    this.lastRefresh = options.initialCatalogUpdatedAt ?? 0
    this.lastAttempt = 0
    this.catalogSource = options.initialCatalog ? 'cache' : 'fallback'

    const initialListing = config.models.length > 0
      ? config.models.map(m => ({ modelId: m.id, name: m.name }))
      : (config.presetId === 'antigravity' || config.id === 'antigravity'
          ? ANTIGRAVITY_FALLBACK_LISTING
          : (config.presetId === 'gemini-cli' || config.id === 'gemini-cli' ? GEMINI_CLI_FALLBACK_LISTING : []))
    this.listing = initialListing
    this.catalog = options.initialCatalog ?? buildAcpCatalog(config.id, initialListing, {
      includeClaude: config.includeClaude,
      presetId: config.presetId,
      displayName: config.displayName,
    })

    this.reaper = setInterval(() => this.reapIdle(), REAP_INTERVAL_MS)
    this.reaper.unref?.()
    this.offAgentDisposed = undefined
    this.bindAgentDisposed()
  }

  bindAgentDisposed() {
    this.offAgentDisposed?.()
    this.offAgentDisposed = undefined
    if (typeof this.ctx?.on === 'function') {
      const off = this.ctx.on('agent/disposed', event => this.onAgentDisposed(event))
      if (typeof off === 'function') this.offAgentDisposed = off
    }
  }

  onAgentDisposed(event) {
    if (this.disposed) return
    const sessionId = extractDisposedSessionId(event)
    if (!sessionId) return
    const live = this.sessions.get(sessionId)
    if (!live) return
    this.sessions.delete(sessionId)
    if (live.sessionId !== undefined) {
      live.conn?.notify('session/cancel', { sessionId: live.sessionId })
    }
    void live.close({ reason: 'agent-disposed' })
  }

  /** Rebind Cordis context & non-runtime metadata seamlessly across hot-reloads. */
  rebindContext(ctx, config, options = {}) {
    this.offAgentDisposed?.()
    this.offAgentDisposed = undefined
    this.ctx = ctx
    this.config = config
    if (Object.hasOwn(options, 'onCatalogUpdate')) {
      this.onCatalogUpdate = options.onCatalogUpdate
    }
    this.bindAgentDisposed()
  }

  hasActiveWork() {
    if (this.activeSubagents.size > 0) return true
    for (const live of this.sessions.values()) {
      if (live.run !== undefined) return true
    }
    return false
  }

  hasLiveSessions() {
    return this.sessions.size > 0
  }

  async listModels() {
    void this.refreshCatalog()
    return this.catalog.models.map(toModelInfo)
  }

  async resolveModel(modelId) {
    const entry = this.catalog.byId.get(modelId)
    return toResolvedModelInfo(this.config.id, entry, modelId)
  }

  refreshCatalog({ force = false, signal } = {}) {
    if (this.disposed || !this.config.command) return Promise.resolve(false)
    if (!force && !this.config.enabled) return Promise.resolve(false)
    if (this.refreshing !== undefined) return this.refreshing
    const now = Date.now()
    if (!force && now - this.lastRefresh < CATALOG_REFRESH_MS) return Promise.resolve(false)
    if (!force && this.lastAttempt > 0 && now - this.lastAttempt < FAILURE_BACKOFF_MS) return Promise.resolve(false)

    this.lastAttempt = now
    this.refreshing = (async () => {
      const live = new LiveAcpSession(this, `catalog:${randomUUID()}`, tmpdir(), { persistent: false })
      const reqSignal = combineSignals(signal, this.disposeAbort.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS))
      try {
        await live.ensure(tmpdir(), reqSignal, { includeMcpServers: false })
        if (Array.isArray(live.models) && live.models.length > 0) {
          this.applyListing(live.models)
          this.lastRefresh = Date.now()
          return true
        }
        return false
      } catch (error) {
        if (!this.disposed) {
          this.ctx.logger?.warn?.(`agent-hub[${this.config.id}]: catalog refresh failed: ${error.message}`)
        }
        return false
      } finally {
        await live.close({ reason: 'catalog-done' })
      }
    })().finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  applyListing(listing) {
    if (!Array.isArray(listing) || listing.length === 0) return false
    this.listing = listing
    const next = buildAcpCatalog(this.config.id, listing, {
      includeClaude: this.config.includeClaude,
      presetId: this.config.presetId,
      displayName: this.config.displayName,
    })
    if (next.models.length === 0) return false
    const changed = catalogSignature(next) !== catalogSignature(this.catalog)
    this.catalog = next
    this.catalogSource = 'live'
    this.onCatalogUpdate?.(next)
    if (changed) {
      this.ctx.emit?.('llm/models-updated', this.config.id)
    }
    return changed
  }

  async probe(signal) {
    const started = Date.now()
    if (!this.config.command) {
      return { ok: false, status: 'invalid-config', message: 'No ACP command configured', latencyMs: 0 }
    }
    const live = new LiveAcpSession(this, `probe:${randomUUID()}`, tmpdir(), { persistent: false })
    const reqSignal = combineSignals(signal, this.disposeAbort.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS))
    try {
      await live.ensure(tmpdir(), reqSignal, { includeMcpServers: false })
      if (Array.isArray(live.models) && live.models.length > 0) {
        this.applyListing(live.models)
        this.lastRefresh = Date.now()
      }
      return {
        ok: true,
        status: 'connected',
        message: `ACP handshake succeeded (${this.catalog.models.length} models)`,
        models: this.catalog.models.map(m => m.id),
        latencyMs: Date.now() - started,
      }
    } catch (error) {
      const failure = this.failureOf(error)
      return {
        ok: false,
        status: failure.code === 'ACCOUNT_SIGN_IN_REQUIRED' ? 'auth-required' : 'error',
        message: failure.message,
        latencyMs: Date.now() - started,
      }
    } finally {
      await live.close({ reason: 'probe-done' })
    }
  }

  getOrCreateSession(key, cwd, options = {}) {
    let live = this.sessions.get(key)
    if (live === undefined) {
      live = new LiveAcpSession(this, key, cwd, options)
      this.sessions.set(key, live)
    }
    return live
  }

  async acquire(key, cwd, signal, options = {}) {
    const live = this.getOrCreateSession(key, cwd, options)
    await live.ensure(cwd, signal, options)
    return live
  }

  async spawn(cwd) {
    try {
      const env = await this.resolveChildEnv()
      return await this.ctx.subprocess.spawn({
        argv: [this.config.command, ...this.config.args],
        cwd,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: STDERR_TAIL_BYTES } },
        graceMs: this.config.graceMs,
      })
    } catch (error) {
      const missing = error?.code === 'SUBPROCESS_SPAWN_NOT_FOUND' || error?.code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND'
      throw new RouteError(
        'INVALID_CONFIG',
        missing
          ? `CLI "${this.config.command}" not found; install it or set the command path in Settings → Agent Hub`
          : `could not start "${this.config.command}": ${error.message}`,
      )
    }
  }

  async resolveChildEnv() {
    const env = { ...this.config.env }
    const creds = getService(this.ctx, 'credentials')
    if (this.config.apiKeyEnv && creds) {
      const hit = await creds.resolve(this.config.apiKeyEnv).catch(() => undefined)
      if (hit?.value) env[this.config.apiKeyEnv] = hit.value
    }
    return env
  }

  stream(options, delegationPreamble = '') {
    const run = new AcpStreamRun(this, options, delegationPreamble)
    return run.chunks()
  }

  /**
   * One-shot subagent run for `ctx.subagents.registerProvider`.
   * Matches `@deepseek-ai/dsh-subagent/out-of-process` contracts:
   * - Never spawns if `request.signal?.aborted` is already true.
   * - Never rejects `result` on child startup/runtime errors (settles `{ stopReason: 'error', diagnostic }`).
   * - Always cleans up subprocesses and abort listeners via `try/finally` and idempotent `dispose()`.
   */
  async runSubagent(request) {
    const runId = `hub-acp-${this.config.id}-${randomUUID()}`
    if (request.signal?.aborted) {
      return {
        id: runId,
        result: Promise.resolve({ output: [], stopReason: 'aborted' }),
        async dispose() {},
      }
    }

    const cwd = request.cwd || process.cwd()
    const promptText = subagentPromptText(request.prompt)
    const runAc = new AbortController()
    const live = new LiveAcpSession(this, `subagent:${runId}`, cwd, {
      persistent: false,
      includeMcpServers: this.config.subagentMcpServers !== false,
    })

    let cancelled = false
    let settled = false
    const textChunks = []
    const thoughtChunks = []
    const toolErrors = []
    const trackedTools = new Map()
    let diagnostic

    const triggerCancel = () => {
      cancelled = true
      if (!runAc.signal.aborted) runAc.abort(new Error('subagent cancelled'))
      if (live.sessionId !== undefined) {
        live.conn?.notify('session/cancel', { sessionId: live.sessionId })
      }
    }

    const detachSignal = bindAbortListener(request.signal, triggerCancel)

    live.run = {
      onUpdate: (update) => {
        if (!update || typeof update !== 'object') return
        if (update.sessionUpdate === 'agent_message_chunk') {
          const text = extractUpdateText(update.content)
          if (text) textChunks.push(text)
        } else if (update.sessionUpdate === 'agent_thought_chunk') {
          const text = extractUpdateText(update.content)
          if (text) thoughtChunks.push(text)
        } else if (update.sessionUpdate === 'tool_call') {
          const id = update.toolCallId ?? update.id
          const title = update.title ?? update.name ?? 'tool'
          if (id !== undefined) trackedTools.set(id, title)
        } else if (update.sessionUpdate === 'tool_call_update') {
          const id = update.toolCallId ?? update.id
          const title = update.title ?? update.name ?? (id !== undefined ? trackedTools.get(id) : undefined) ?? 'tool'
          if (update.status === 'failed' || update.status === 'error' || update.status === 'cancelled') {
            const detail = extractToolError(update)
            toolErrors.push(detail ? `${title}: ${detail}` : `${title} (${update.status})`)
          }
        }
      },
      decidePermission: (params) => {
        const choices = Array.isArray(params?.options) ? params.options : []
        const pick = kinds => choices.find(o => kinds.includes(o.kind))?.optionId
        const optionId = this.config.subagentPermission === 'allow'
          ? pick(['allow_once', 'allow_always'])
          : pick(['reject_once', 'reject_always'])
        if (optionId === undefined) return { outcome: { outcome: 'cancelled' } }
        return { outcome: { outcome: 'selected', optionId } }
      },
      fail: (err) => {
        if (!diagnostic) diagnostic = err?.message ?? String(err)
      },
    }

    let disposalPromise
    const entry = {
      id: runId,
      result: undefined,
      dispose: () => {
        if (disposalPromise !== undefined) return disposalPromise
        detachSignal()
        if (!settled) triggerCancel()
        disposalPromise = live.close({ reason: 'subagent-disposed' }).catch(() => {})
        return disposalPromise
      },
    }
    this.activeSubagents.add(entry)

    const resultPromise = (async () => {
      try {
        if (cancelled || runAc.signal.aborted) {
          return { output: [], stopReason: 'aborted' }
        }
        await live.ensure(cwd, runAc.signal, {
          includeMcpServers: this.config.subagentMcpServers !== false,
        })
        if (cancelled || runAc.signal.aborted) {
          return { output: [], stopReason: 'aborted' }
        }
        if (this.config.defaultModel) {
          const variant = resolveAcpVariant(this.catalog, this.config.defaultModel, undefined)
          await live.setModel(variant, runAc.signal).catch(() => {})
        }
        const res = await live.conn.request('session/prompt', {
          sessionId: live.sessionId,
          prompt: [{ type: 'text', text: promptText }],
        }, runAc.signal)
        const text = textChunks.join('').trim()
        const output = text ? [{ type: 'text', text }] : []
        if (cancelled || runAc.signal.aborted || res?.stopReason === 'cancelled') {
          return { output, stopReason: 'aborted' }
        }
        if (res?.stopReason === 'max_tokens' || res?.stopReason === 'max_turn_requests') {
          return { output, stopReason: 'max-tokens' }
        }
        if (output.length === 0 && toolErrors.length > 0 && res?.stopReason !== 'end_turn') {
          return {
            output,
            stopReason: 'error',
            diagnostic: limitSubagentDiagnostic(toolErrors.join('; ')),
          }
        }
        return { output, stopReason: 'completed' }
      } catch (error) {
        const text = textChunks.join('').trim()
        const output = text ? [{ type: 'text', text }] : []
        if (cancelled || request.signal?.aborted || runAc.signal.aborted) {
          return { output, stopReason: 'aborted' }
        }
        const failure = this.failureOf(error)
        const rawDiag = diagnostic
          ?? (toolErrors.length > 0 ? `${failure.message} (${toolErrors.join('; ')})` : failure.message)
          ?? thoughtChunks.join('').trim().slice(-400)
        return {
          output,
          stopReason: 'error',
          diagnostic: limitSubagentDiagnostic(rawDiag),
        }
      } finally {
        settled = true
        detachSignal()
        this.activeSubagents.delete(entry)
        await live.close({ reason: 'subagent-done' }).catch(() => {})
      }
    })()

    entry.result = resultPromise
    return {
      id: runId,
      result: resultPromise,
      dispose: entry.dispose,
    }
  }

  reapIdle() {
    for (const [key, live] of this.sessions) {
      if (live.run === undefined && Date.now() - live.lastActivity > this.config.idleTimeoutMs) {
        this.sessions.delete(key)
        void live.close({ reason: 'idle-reaped' })
      }
    }
  }

  /**
   * Gracefully drain active turns & subagents before closing connections (used when
   * a config change supersedes this driver or when the plugin is unloaded).
   */
  async drainAndDispose({ reason = 'reload', drainTimeoutMs = 30_000 } = {}) {
    this.disposed = true
    clearInterval(this.reaper)
    this.offAgentDisposed?.()
    this.offAgentDisposed = undefined
    if (!this.disposeAbort.signal.aborted) this.disposeAbort.abort(new Error(reason))

    // Close completely idle sessions immediately.
    const activeWaits = []
    for (const [key, live] of [...this.sessions.entries()]) {
      if (live.run === undefined) {
        this.sessions.delete(key)
        void live.close({ reason })
      } else if (live.turnSettled) {
        activeWaits.push(live.turnSettled.catch(() => {}))
      }
    }
    for (const sub of this.activeSubagents) {
      if (sub.result) activeWaits.push(sub.result.catch(() => {}))
    }

    if (activeWaits.length > 0 && drainTimeoutMs > 0) {
      let timer
      try {
        await Promise.race([
          Promise.allSettled(activeWaits),
          new Promise((resolve) => {
            timer = setTimeout(resolve, drainTimeoutMs)
            timer.unref?.()
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }

    await this.dispose({ reason })
  }

  async dispose({ reason = 'dispose' } = {}) {
    this.disposed = true
    clearInterval(this.reaper)
    this.offAgentDisposed?.()
    this.offAgentDisposed = undefined
    if (!this.disposeAbort.signal.aborted) this.disposeAbort.abort(new Error(reason))
    const lives = [...this.sessions.values()]
    this.sessions.clear()
    const subs = [...this.activeSubagents]
    this.activeSubagents.clear()
    await Promise.allSettled([
      ...lives.map(l => l.close({ reason })),
      ...subs.map(s => s.dispose()),
    ])
  }

  failureOf(error) {
    const id = this.config.id
    if (error instanceof RouteError) return { code: error.code, message: `${id}: ${error.message}` }
    if (error?.name === 'AbortError') return { code: 'ABORTED', message: `${id}: ${error.message}` }
    if (error instanceof JsonRpcClosedError) return { code: 'TRANSPORT', message: error.message }
    if (error instanceof JsonRpcProtocolError) {
      const text = `${error.message} ${JSON.stringify(error.details ?? '')}`.toLowerCase()
      if (error.rpcCode === -32602 || /unknown model/.test(text)) return { code: 'UNKNOWN_MODEL', message: error.message }
      if (/-32000|sign in|login|auth|credential|unauthenticated/.test(text)) {
        const loginHint = this.config.loginArgs.length > 0
          ? ` Sign in from Settings → Agent Hub or run \`${this.config.command} ${this.config.loginArgs.join(' ')}\`.`
          : ''
        return { code: 'ACCOUNT_SIGN_IN_REQUIRED', message: `${error.message}${loginHint}` }
      }
      if (/quota|exhausted/.test(text)) return { code: 'QUOTA', message: error.message }
      if (/rate|too many requests/.test(text)) return { code: 'RATE_LIMIT', message: error.message }
      return { code: 'TRANSPORT', message: error.message }
    }
    if (error instanceof JsonRpcExitError) return { code: 'TRANSPORT', message: error.message }
    return { code: 'TRANSPORT', message: `${id}: ${error?.message ?? String(error)}` }
  }
}

class LiveAcpSession {
  constructor(driver, key, cwd, options = {}) {
    this.driver = driver
    this.key = key
    this.cwd = cwd
    this.persistent = options.persistent !== false
    this.includeMcpServers = options.includeMcpServers !== false
    this.conn = undefined
    this.sessionId = undefined
    this.models = undefined
    this.modelConfigId = undefined
    this.usesConfigOption = false
    this.processedTurns = 0
    this.lastPromptMessageId = undefined
    this.lastActivity = Date.now()
    this.run = undefined
    this.dirty = false
    this.turnSettled = undefined
    this.resolveTurn = undefined
  }

  /**
   * Serialize turns on the same persistent ACP session so a rapid follow-up or
   * post-cancel retry never clobbers `this.run` or drops notifications.
   */
  async acquireTurn(run, signal) {
    while (this.run !== undefined && this.turnSettled !== undefined) {
      if (this.driver.disposed) {
        throw new JsonRpcClosedError(this.driver.config.id, 'driver-disposed')
      }
      if (signal?.aborted) {
        const err = new Error(`${this.driver.config.id}: request aborted while waiting for prior turn`)
        err.name = 'AbortError'
        throw err
      }
      await waitWithSignal(this.turnSettled, signal, `${this.driver.config.id}: request aborted while waiting for prior turn`)
    }
    if (this.driver.disposed) {
      throw new JsonRpcClosedError(this.driver.config.id, 'driver-disposed')
    }
    this.run = run
    this.lastActivity = Date.now()
    let releaseResolve
    this.turnSettled = new Promise((resolve) => { releaseResolve = resolve })
    this.resolveTurn = releaseResolve
    let released = false
    return () => {
      if (released) return
      released = true
      if (this.run === run) {
        this.run = undefined
        this.turnSettled = undefined
        const done = this.resolveTurn
        this.resolveTurn = undefined
        done?.()
      }
      this.lastActivity = Date.now()
    }
  }

  async ensure(cwd = this.cwd, signal, options = {}) {
    if (signal?.aborted) {
      const err = new Error(`${this.driver.config.id}: cancelled before startup`)
      err.name = 'AbortError'
      throw err
    }
    if (typeof options?.includeMcpServers === 'boolean') {
      this.includeMcpServers = options.includeMcpServers
    }
    if (this.dirty || this.conn?.draining) {
      this.dirty = false
      const oldConn = this.conn
      this.conn = undefined
      this.sessionId = undefined
      this.processedTurns = 0
      this.lastPromptMessageId = undefined
      if (oldConn !== undefined) {
        oldConn.notify('session/close', {})
        await oldConn.close({ reason: 'dirty-reset' })
      }
    }

    let newlySpawnedConn
    try {
      if (this.conn === undefined) {
        const handle = await this.driver.spawn(cwd)
        if (signal?.aborted) {
          try { handle.stdin?.end?.() } catch {}
          try { handle.terminate?.() } catch {}
          await handle.waitForExit?.(AbortSignal.timeout(3_000)).catch(() => false)
          const err = new Error(`${this.driver.config.id}: cancelled during spawn`)
          err.name = 'AbortError'
          throw err
        }
        const conn = new JsonRpcStdioConnection(handle, {
          prefix: this.driver.config.id,
          onNotification: (method, params) => {
            if (this.conn === conn && method === 'session/update') this.run?.onUpdate(params?.update ?? {})
          },
          onServerRequest: (method, params) => {
            if (this.conn === conn && method === 'session/request_permission') {
              return this.run?.decidePermission(params ?? {}) ?? { outcome: { outcome: 'cancelled' } }
            }
            return undefined
          },
          onExit: (_outcome, exitError) => {
            if (this.conn !== conn) return
            this.conn = undefined
            this.sessionId = undefined
            this.processedTurns = 0
            this.lastPromptMessageId = undefined
            this.dirty = false
            if (this.run !== undefined) {
              this.run.fail(exitError ?? new RouteError('TRANSPORT', 'the ACP process exited during the turn'))
            } else if (this.driver.sessions.get(this.key) === this) {
              this.driver.sessions.delete(this.key)
            }
          },
        })
        this.conn = conn
        newlySpawnedConn = conn
        await this.conn.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        }, signal)
        this.sessionId = undefined
      }

      if (this.sessionId === undefined || cwd !== this.cwd) {
        this.cwd = cwd
        const mcpServers = this.includeMcpServers && Array.isArray(this.driver.config.mcpServers)
          ? this.driver.config.mcpServers
          : []
        const created = await this.conn.request('session/new', { cwd, mcpServers }, signal)
        if (typeof created?.sessionId !== 'string') {
          throw new RouteError('TRANSPORT', 'session/new returned no session id')
        }
        this.sessionId = created.sessionId
        this.processedTurns = 0
        this.lastPromptMessageId = undefined
        const extracted = extractAcpModels(created)
        this.modelConfigId = extracted.modelConfigId
        this.usesConfigOption = extracted.usesConfigOption
        if (extracted.models.length > 0) {
          this.models = extracted.models
          this.driver.applyListing(this.models)
        }
      }
      return this
    } catch (error) {
      // Guarantee zero zombie subprocess leaks if `initialize` or `session/new` fails/aborts/times out.
      const connToClose = newlySpawnedConn ?? (this.sessionId === undefined ? this.conn : undefined)
      if (connToClose !== undefined) {
        if (this.conn === connToClose) {
          this.conn = undefined
          this.sessionId = undefined
          this.processedTurns = 0
          this.lastPromptMessageId = undefined
        }
        await connToClose.close({ reason: 'handshake-failed' }).catch(() => {})
      }
      if (!this.run && this.conn === undefined) {
        this.driver.sessions.delete(this.key)
      }
      throw error
    }
  }

  async setModel(variant, signal) {
    if (this.usesConfigOption && this.modelConfigId) {
      return this.conn.request('session/set_config_option', {
        sessionId: this.sessionId,
        configId: this.modelConfigId,
        value: variant,
      }, signal)
    }
    try {
      return await this.conn.request('session/set_model', { sessionId: this.sessionId, modelId: variant }, signal)
    } catch (error) {
      if (error instanceof JsonRpcProtocolError && error.rpcCode === -32601 && this.modelConfigId) {
        this.usesConfigOption = true
        return this.conn.request('session/set_config_option', {
          sessionId: this.sessionId,
          configId: this.modelConfigId,
          value: variant,
        }, signal)
      }
      throw error
    }
  }

  async restart(signal) {
    const conn = this.conn
    this.conn = undefined
    this.sessionId = undefined
    this.processedTurns = 0
    this.lastPromptMessageId = undefined
    if (conn !== undefined) {
      conn.notify('session/close', {})
      await conn.close({ reason: 'restart' })
    }
    await this.ensure(this.cwd, signal, { includeMcpServers: this.includeMcpServers })
  }

  async close(options = {}) {
    this.driver.sessions.delete(this.key)
    const conn = this.conn
    this.conn = undefined
    this.sessionId = undefined
    this.processedTurns = 0
    this.lastPromptMessageId = undefined
    if (conn === undefined) return
    conn.notify('session/close', {})
    await conn.close(options)
  }
}

class AcpStreamRun {
  constructor(driver, options, delegationPreamble) {
    this.driver = driver
    this.options = options
    this.delegationPreamble = delegationPreamble
    this.live = undefined
    this.releaseTurn = undefined
    this.detachSignal = undefined
    this.queue = []
    this.waiter = undefined
    this.ended = false
    this.drivePromise = undefined
    this.streamAbort = new AbortController()
    this.signal = combineSignals(options.signal, this.streamAbort.signal)
    this.overrides = {}
    this.toolCalls = new Map()
    this.lastUsage = undefined
    this.writer = new StreamBlockWriter(chunk => this.push({ type: 'chunk', chunk }))
  }

  /** Always resolve the live Cordis context dynamically so adopted drivers never touch a disposed fiber. */
  get ctx() {
    return this.driver.ctx
  }

  push(item) {
    if (this.waiter !== undefined) {
      const w = this.waiter
      this.waiter = undefined
      w.resolve(item)
    } else {
      this.queue.push(item)
    }
  }

  end(outcome) {
    if (this.ended) return
    this.ended = true
    this.push({ type: 'end', outcome })
  }

  next() {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift())
    return new Promise(resolve => { this.waiter = { resolve } })
  }

  async *chunks() {
    let turnSettled = false
    try {
      let outcome
      try {
        outcome = await this.start()
      } catch (error) {
        const failure = this.driver.failureOf(error)
        outcome = {
          kind: 'settled',
          reason: this.signal?.aborted
            ? { kind: 'aborted', failure }
            : { kind: 'error', failure },
        }
      }
      if (outcome.kind !== 'chunks') {
        turnSettled = true
      }
      while (outcome.kind === 'chunks') {
        const item = await this.next()
        if (item.type === 'end') {
          outcome = item.outcome
          turnSettled = true
          break
        }
        yield item.chunk
      }
      if (this.options.purpose === undefined && outcome.reason?.kind === 'stop' && !this.writer.hasText) {
        const notice = `${this.driver.config.displayName} finished this turn without a final answer; see the reasoning trace above.`
        this.writer.text(notice)
      }
      this.writer.closeAll()
      while (this.queue.length > 0) {
        const item = this.queue.shift()
        if (item.type === 'chunk') yield item.chunk
      }
      if (outcome.usage !== undefined) yield { type: 'usage', usage: outcome.usage }
      yield { type: 'finish', reason: outcome.reason }
    } finally {
      if (!turnSettled) {
        this.ended = true
        if (!this.streamAbort.signal.aborted) {
          this.streamAbort.abort(new Error('stream closed early'))
        }
        if (this.live) {
          this.live.dirty = true
        }
        if (this.drivePromise) {
          await this.drivePromise.catch(() => {})
        }
      }
    }
  }

  async start() {
    const options = this.options
    if (this.signal?.aborted) {
      const err = new Error(`${this.driver.config.id}: request aborted`)
      err.name = 'AbortError'
      throw err
    }

    let variant
    try {
      variant = resolveAcpVariant(this.driver.catalog, options.model, options.reasoningEffort)
    } catch (error) {
      throw new RouteError('UNSUPPORTED_REASONING_EFFORT', error.message)
    }

    try {
      if (options.purpose !== undefined) return await this.startOneShot(variant)
      const humans = humanMessages(options.messages)
      const latest = humans[humans.length - 1]
      if (latest === undefined) throw new RouteError('INVALID_REQUEST', 'the request carries no user message')

      const cwd = resolveSessionCwd(this.ctx, options.sessionId, options.messages)

      const live = this.driver.getOrCreateSession(options.sessionId ?? `adhoc:${latest.id ?? randomUUID()}`, cwd)
      this.live = live
      this.releaseTurn = await live.acquireTurn(this, this.signal)
      const previousInputId = live.lastPromptMessageId
      await live.ensure(cwd, this.signal)

      const priorTurns = humans.length - 1
      // Compaction can shrink history without changing the current DSH input.
      const isSameMessageReentry = latest.id !== undefined && live.lastPromptMessageId === latest.id

      let blocks
      let uiKey
      if (isSameMessageReentry) {
        blocks = [{ type: 'text', text: followUpText(options.messages, latest.id) }]
      } else if (latest.id !== undefined && previousInputId === latest.id) {
        const { text, images } = continuationContext(latest)
        blocks = await promptBlocks({ content: [
          { type: 'text', text }, ...images.content, { type: 'text', text: followUpText(options.messages, latest.id) },
        ] }, ref => this.readImage(ref))
      } else {
        blocks = await promptBlocks(latest, ref => this.readImage(ref))
        // Send Intelligent UI guidance once per ACP session (and again if it changes or
        // the agent process/session is recreated). It sits right before the user prompt.
        const uiGuidance = routeUiGuidance(this.driver.config, this.ctx)
        if (uiGuidance) {
          uiKey = `${live.sessionId ?? ''}\n${uiGuidance}`
          if (live.uiGuidanceKey !== uiKey) blocks.unshift({ type: 'text', text: uiGuidance })
        }
        if (live.processedTurns !== priorTurns) {
          const earlier = transcript(options.messages, latest.id)
          if (earlier !== '') blocks.unshift({ type: 'text', text: earlier })
        }
        if (priorTurns === 0 && this.delegationPreamble) {
          blocks.unshift({ type: 'text', text: this.delegationPreamble })
        }
      }

      this.connectSignal(live)
      this.drivePromise = this.drive(live, variant, blocks, () => {
        live.lastPromptMessageId = latest.id
        live.processedTurns = priorTurns + 1
        if (uiKey !== undefined) live.uiGuidanceKey = uiKey
      })
      return { kind: 'chunks' }
    } catch (error) {
      this.detachSignal?.()
      this.detachSignal = undefined
      this.releaseTurn?.()
      this.releaseTurn = undefined
      throw error
    }
  }

  async startOneShot(variant) {
    const cwd = workingDirectoryFrom(this.options.messages) ?? process.cwd()
    const live = this.driver.getOrCreateSession(`oneshot:${randomUUID()}`, cwd, { persistent: false })
    this.live = live
    this.releaseTurn = await live.acquireTurn(this, this.signal)
    try {
      await live.ensure(cwd, this.signal, { includeMcpServers: false })
      this.connectSignal(live)
      this.drivePromise = this.drive(live, variant, [{ type: 'text', text: oneShotText(this.options) }], undefined, {
        permissions: 'reject',
        closeAfter: true,
      })
      return { kind: 'chunks' }
    } catch (error) {
      await live.close({ reason: 'oneshot-failed' }).catch(() => {})
      throw error
    }
  }

  connectSignal(live) {
    this.detachSignal?.()
    this.detachSignal = bindAbortListener(this.signal, () => {
      if (live.sessionId !== undefined) live.conn?.notify('session/cancel', { sessionId: live.sessionId })
    })
  }

  async drive(live, variant, blocks, commit, overrides = {}) {
    this.overrides = overrides
    let promptInFlight = false
    try {
      await this.selectModel(live, variant)
      promptInFlight = true
      const result = await live.conn.request('session/prompt', { sessionId: live.sessionId, prompt: blocks }, this.signal)
      promptInFlight = false
      if (result?.stopReason === 'max_turn_requests') {
        this.writer.traceLine('[reached remote turn step limit]')
      }
      const outcome = settleAcp(this.driver.config.id, result, { hasText: this.writer.hasText, fallbackUsage: this.lastUsage })
      if (outcome.reason.kind === 'stop' || outcome.reason.kind === 'max-tokens') {
        commit?.()
        live.dirty = false
      } else {
        live.dirty = true
      }
      this.end(outcome)
    } catch (error) {
      if (promptInFlight || this.signal?.aborted) {
        live.dirty = true
      }
      const failure = this.driver.failureOf(error)
      this.end(
        this.signal?.aborted === true
          ? { kind: 'settled', reason: { kind: 'aborted', failure }, ...(this.lastUsage ? { usage: this.lastUsage } : {}) }
          : { kind: 'settled', reason: { kind: 'error', failure }, ...(this.lastUsage ? { usage: this.lastUsage } : {}) },
      )
    } finally {
      this.detachSignal?.()
      this.detachSignal = undefined
      this.releaseTurn?.()
      this.releaseTurn = undefined
      if (overrides.closeAfter === true) void live.close({ reason: 'oneshot-done' })
    }
  }

  async selectModel(live, variant) {
    if (!variant || variant === 'default') return
    const set = () => live.setModel(variant, this.signal)
    try {
      await set()
      return
    } catch (error) {
      if (!/unknown model|invalid.*option|unsupported model/i.test(error?.message ?? '')) {
        if (error instanceof JsonRpcProtocolError && error.rpcCode === -32601) return
        throw error
      }
    }
    this.writer.traceLine(`[model "${variant}" not offered by this session; restarting ACP session]`)
    await live.restart(this.signal)
    try {
      await set()
    } catch {
      const offered = (live.models ?? []).map(m => m.modelId ?? m.value ?? m.id).filter(Boolean).join(', ')
      throw new RouteError('UNKNOWN_MODEL', `model "${variant}" is not offered right now${offered ? `; offered: ${offered}` : ''}`)
    }
  }

  async readImage(ref) {
    const attachments = getService(this.ctx, 'attachments')
    if (!attachments) return undefined
    return attachments.readImage(ref, this.signal)
  }

  onUpdate(update) {
    if (this.ended || !update || typeof update !== 'object') return
    if (this.live) this.live.lastActivity = Date.now()
    const partialUsage = toUsage(update.usage ?? update.tokenUsage)
    if (partialUsage) this.lastUsage = partialUsage
    switch (update.sessionUpdate) {
      case 'agent_thought_chunk': {
        const text = extractUpdateText(update.content)
        if (text) this.writer.thought(text)
        break
      }
      case 'agent_message_chunk': {
        const text = extractUpdateText(update.content)
        if (text) this.writer.text(text)
        break
      }
      case 'tool_call': {
        const entry = this.trackToolCall(update)
        entry.announced = true
        this.writer.traceLine(`▶ ${toolLabel(entry, true)}`)
        break
      }
      case 'tool_call_update': {
        const entry = this.trackToolCall(update)
        if (update.status === 'in_progress' && !entry.announced) {
          entry.announced = true
          this.writer.traceLine(`▶ ${toolLabel(entry, true)}`)
        } else if (update.status === 'completed') {
          const dur = formatElapsed(Date.now() - entry.startedAt)
          this.writer.traceLine(`✔ ${toolLabel(entry, false)}${dur}`)
          if (entry.id !== undefined) this.toolCalls.delete(entry.id)
        } else if (update.status === 'failed' || update.status === 'error' || update.status === 'cancelled') {
          const dur = formatElapsed(Date.now() - entry.startedAt)
          const errDetail = extractToolError(update)
          this.writer.traceLine(`✘ ${toolLabel(entry, false)}${dur}${errDetail ? `: ${errDetail}` : ''}`)
          if (entry.id !== undefined) this.toolCalls.delete(entry.id)
        }
        break
      }
      case 'plan': {
        const text = planText(update.entries ?? update.content)
        if (text) this.writer.traceLine(text)
        break
      }
      default:
        break
    }
  }

  trackToolCall(update) {
    const id = update.toolCallId ?? update.id
    let entry = id !== undefined ? this.toolCalls.get(id) : undefined
    if (entry === undefined) {
      entry = {
        id,
        title: undefined,
        name: undefined,
        kind: undefined,
        args: undefined,
        announced: false,
        startedAt: Date.now(),
      }
      if (id !== undefined) this.toolCalls.set(id, entry)
    }
    if (typeof update.title === 'string' && update.title.trim() !== '') entry.title = update.title.trim()
    if (typeof update.name === 'string' && update.name.trim() !== '') entry.name = update.name.trim()
    if (typeof update.kind === 'string' && update.kind.trim() !== '') entry.kind = update.kind.trim()
    const rawArgs = update.rawInput ?? update.args
    if (rawArgs !== undefined) entry.args = rawArgs
    return entry
  }

  async decidePermission(params) {
    if (this.ended) return { outcome: { outcome: 'cancelled' } }
    const call = params.toolCall ?? {}
    const choices = Array.isArray(params.options) ? params.options : []
    const pick = kinds => choices.find(option => kinds.includes(option.kind))?.optionId
    const tracked = call.toolCallId !== undefined ? this.toolCalls.get(call.toolCallId) : undefined
    const label = call.title ?? call.name ?? tracked?.title ?? tracked?.name ?? 'tool'
    const rawMode = this.overrides?.permissions ?? this.driver.config.permissions
    let mode = rawMode
    const policy = (rawMode === 'auto' || rawMode === 'ask')
      ? resolveSessionPolicy(this.ctx, this.options.sessionId)
      : undefined

    if (mode === 'auto') {
      if (policy.isFullAccess) {
        mode = 'allow'
      } else if (policy.approvalPolicy === 'never') {
        if (policy.isSubagent && policy.sandboxMode !== 'read-only') {
          mode = this.driver.config.subagentPermission === 'allow' ? 'allow' : 'reject'
        } else {
          mode = 'reject'
        }
      } else {
        mode = 'ask'
      }
    }

    if (mode === 'ask' && policy?.sandboxMode === 'read-only' && isMutatingAcpToolCall(call, label)) {
      mode = 'reject'
    }

    let optionId
    let decision
    if (mode === 'allow') {
      optionId = pick(['allow_once', 'allow_always'])
      decision = optionId === undefined ? 'no allow option offered' : 'allowed by policy'
    } else if (mode === 'reject') {
      optionId = pick(['reject_once', 'reject_always'])
      decision = optionId === undefined ? 'no reject option offered' : 'rejected by policy'
    } else {
      decision = await this.askHuman(call, label)
      if (decision === 'cancelled') {
        this.writer.traceLine(`[permission] ${label}: cancelled`)
        return { outcome: { outcome: 'cancelled' } }
      }
      optionId = (decision === 'allowed-once' || decision === 'allowed-always')
        ? pick(['allow_once', 'allow_always'])
        : pick(['reject_once', 'reject_always'])
    }
    this.writer.traceLine(`[permission] ${label}: ${decision}`)
    if (optionId === undefined) return { outcome: { outcome: 'cancelled' } }
    return { outcome: { outcome: 'selected', optionId } }
  }

  async askHuman(call, label) {
    const approval = getService(this.ctx, 'approval')
    const agent = this.agent()
    if (!approval || !agent) return 'unavailable: no approval service or live agent'
    const args = call.rawInput ?? call.args
    const question = `${label}${call.kind ? ` (${call.kind})` : ''}${args === undefined ? '' : `: ${summarizeArgs(args)}`}`
    try {
      return await approval.request({
        agent,
        toolName: `${this.driver.config.id}:${call.name ?? call.kind ?? 'tool'}`,
        reason: question,
        displayReason: question,
        signal: this.signal,
      })
    } catch (error) {
      return `unavailable: ${error.message}`
    }
  }

  agent() {
    const id = this.options.sessionId
    return id !== undefined ? getService(this.ctx, 'agents')?.get?.(id) : undefined
  }

  fail(error) {
    if (this.ended) return
    if (this.live) this.live.dirty = true
    this.end({ kind: 'settled', reason: { kind: 'error', failure: this.driver.failureOf(error) } })
  }
}

function extractAcpModels(created) {
  const configOptions = Array.isArray(created?.configOptions) ? created.configOptions : []
  const modelOpt = configOptions.find(opt =>
    opt && typeof opt === 'object' && (opt.category === 'model' || opt.id === 'model'),
  )
  const modelConfigId = typeof modelOpt?.id === 'string' && modelOpt.id !== '' ? modelOpt.id : undefined

  if (Array.isArray(created?.models?.availableModels) && created.models.availableModels.length > 0) {
    return { models: created.models.availableModels, modelConfigId, usesConfigOption: false }
  }

  if (modelOpt && Array.isArray(modelOpt.options)) {
    const flat = []
    for (const item of modelOpt.options) {
      if (!item || typeof item !== 'object') continue
      if (Array.isArray(item.options)) {
        for (const sub of item.options) {
          if (sub && typeof sub === 'object' && (sub.value || sub.modelId || sub.id)) {
            flat.push({
              modelId: sub.value ?? sub.modelId ?? sub.id,
              name: sub.name ?? sub.value ?? sub.id,
              description: sub.description,
            })
          }
        }
      } else if (item.value || item.modelId || item.id) {
        flat.push({
          modelId: item.value ?? item.modelId ?? item.id,
          name: item.name ?? item.value ?? item.id,
          description: item.description,
        })
      }
    }
    if (flat.length > 0) {
      return { models: flat, modelConfigId, usesConfigOption: true }
    }
  }

  return { models: [], modelConfigId, usesConfigOption: false }
}

function extractUpdateText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(item => (typeof item === 'string' ? item : (typeof item?.text === 'string' ? item.text : '')))
      .join('')
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

function extractToolError(update) {
  const candidates = []
  if (typeof update.error === 'string') candidates.push(update.error)
  else if (typeof update.error?.message === 'string') candidates.push(update.error.message)
  if (typeof update.rawOutput === 'string') candidates.push(update.rawOutput)
  else if (typeof update.rawOutput?.error === 'string') candidates.push(update.rawOutput.error)
  else if (typeof update.rawOutput?.message === 'string') candidates.push(update.rawOutput.message)
  const contentText = extractUpdateText(update.content)
  if (contentText) candidates.push(contentText)
  for (const raw of candidates) {
    const clean = String(raw).replace(/\s+/g, ' ').trim()
    if (clean !== '') return clean.length > 180 ? `${clean.slice(0, 179)}…` : clean
  }
  return ''
}

function formatElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 2_000) return ''
  return ` (${(ms / 1000).toFixed(1)}s)`
}

function toolLabel(entry, withArgs) {
  const title = entry.title ?? entry.name ?? 'tool'
  const args = entry.rawInput ?? entry.args
  return withArgs && args !== undefined ? `${title} ${summarizeArgs(args)}` : title
}

function planText(content) {
  if (!Array.isArray(content)) return ''
  const lines = content
    .filter(entry => entry && typeof entry === 'object')
    .map(entry => `  - [${entry.status ?? 'pending'}] ${entry.priority ? `(${entry.priority}) ` : ''}${entry.content ?? ''}`)
  return lines.length === 0 ? '' : `[plan]\n${lines.join('\n')}`
}

function settleAcp(providerId, result, { hasText = false, fallbackUsage = undefined } = {}) {
  const usage = toUsage(result?.usage) ?? fallbackUsage
  switch (result?.stopReason) {
    case 'end_turn':
    case 'refusal':
    case 'stop_sequence':
      return { kind: 'settled', reason: { kind: 'stop' }, usage }
    case 'max_tokens':
    case 'max_turn_requests':
      return { kind: 'settled', reason: { kind: 'max-tokens' }, usage }
    case 'cancelled':
      return { kind: 'settled', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: `${providerId}: turn cancelled` } }, usage }
    default:
      if (result?.stopReason === undefined && hasText) {
        return { kind: 'settled', reason: { kind: 'stop' }, usage }
      }
      return {
        kind: 'settled',
        reason: { kind: 'error', failure: { code: 'UNKNOWN', message: `${providerId}: unexpected stopReason "${result?.stopReason ?? 'none'}"` } },
        usage,
      }
  }
}

const READ_ONLY_ACP_KINDS = new Set(['read', 'search', 'think', 'fetch'])

function isMutatingAcpToolCall(call, label) {
  const kind = String(call?.kind ?? '').trim().toLowerCase()
  if (kind) return !READ_ONLY_ACP_KINDS.has(kind)
  const name = String(call?.name ?? label ?? '').trim().toLowerCase()
  return !/^(?:read|view|get|list|search|find|grep|glob|ls|stat|inspect|think)\b/.test(name)
}

function toUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const num = v => (Number.isFinite(v) && v >= 0 ? v : undefined)
  const mapped = {
    inputTokens: num(usage.inputTokens) ?? 0,
    outputTokens: num(usage.outputTokens) ?? 0,
    cacheReadTokens: num(usage.cachedReadTokens),
    cacheWriteTokens: num(usage.cachedWriteTokens),
    reasoningTokens: num(usage.thoughtTokens),
    totalTokens: num(usage.totalTokens),
  }
  return Object.fromEntries(Object.entries(mapped).filter(([, v]) => v !== undefined))
}
