/**
 * Claude Code CLI driver for Agent Hub.
 *
 * Uses the user's installed `claude` CLI (authenticated via Anthropic Claude Pro/Max
 * subscription OAuth or `ANTHROPIC_API_KEY`) under `ctx.subprocess.spawn`:
 *   - Main Orchestrator: `claude -p --output-format stream-json --include-partial-messages --verbose`
 *     with prompts passed safely over `stdin` (plain text or `stream-json` for images),
 *     true live token streaming without duplicate final blocks, `tool_use` + `tool_result`
 *     traces, sandbox-aware permission clamping, `--mcp-config` temp-file forwarding,
 *     and bounded LRU `--resume` with automatic fresh retry on stale remote sessions.
 *   - Subagent: isolated one-shot `claude -p` with zero-leak teardown and never-rejecting settlement.
 */

import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildClaudeCodeCatalog, buildStaticCatalog, catalogSignature, toModelInfo, toResolvedModelInfo } from './catalog.js'
import { StreamBlockWriter } from './stream-blocks.js'
import {
  EXIT_DRAIN_MS,
  MAX_STDOUT_BYTES,
  closeSubprocessHandle,
  collectBoundedStream,
  pumpBoundedStdio,
  readCollectedStderr,
  writeStdinAndEnd,
} from './stdio-transport.js'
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
  continuationContext,
  followUpText,
  humanMessages,
  loadImageAttachment,
  oneShotText,
  plainText,
  routeUiGuidance,
  subagentPromptText,
  summarizeArgs,
  transcript,
  workingDirectoryFrom,
} from './prompt.js'

const STDERR_TAIL_BYTES = 16 * 1024
const CATALOG_REFRESH_MS = 10 * 60_000
const CATALOG_TIMEOUT_MS = 10_000
const FAILURE_BACKOFF_MS = 30_000
const MAX_REMOTE_SESSIONS = 200
const VALID_HEADLESS_MODES = new Set(['acceptEdits', 'auto', 'bypassPermissions', 'dontAsk', 'plan'])

/**
 * Clamp Claude CLI `--permission-mode` for non-interactive `-p` execution:
 * - Maps legacy `'default'` / interactive `'manual'` / invalid modes to `fallback`.
 * - Clamps `'bypassPermissions'` to `fallback` whenever `!allowBypass`.
 */
export function sanitizeHeadlessPermissionMode(mode, fallback = 'dontAsk', allowBypass = false) {
  const raw = typeof mode === 'string' ? mode.trim() : ''
  if (!raw || raw === 'default' || raw === 'manual' || !VALID_HEADLESS_MODES.has(raw)) {
    return fallback
  }
  if (raw === 'bypassPermissions' && !allowBypass) {
    return fallback
  }
  return raw
}

/**
 * Translate normalized ACP-format `mcpServers[]` into Claude Code's `--mcp-config` JSON schema:
 * `{ mcpServers: { [name]: { type, command, args, env } | { type, url, headers } } }`.
 */
export function buildClaudeMcpConfig(mcpServers) {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) return null
  const out = {}
  for (const srv of mcpServers) {
    if (!srv || typeof srv !== 'object' || typeof srv.name !== 'string' || srv.name.trim() === '') continue
    const name = srv.name.trim()
    if (srv.type === 'http' || srv.type === 'sse') {
      if (typeof srv.url !== 'string' || srv.url.trim() === '') continue
      const entry = { type: srv.type, url: srv.url.trim() }
      const headers = pairsToObject(srv.headers)
      if (Object.keys(headers).length > 0) entry.headers = headers
      out[name] = entry
    } else if (typeof srv.command === 'string' && srv.command.trim() !== '') {
      const entry = {
        type: 'stdio',
        command: srv.command.trim(),
        args: Array.isArray(srv.args) ? srv.args.map(String) : [],
      }
      const env = pairsToObject(srv.env)
      if (Object.keys(env).length > 0) entry.env = env
      out[name] = entry
    }
  }
  return Object.keys(out).length > 0 ? { mcpServers: out } : null
}

function pairsToObject(raw) {
  const out = {}
  if (Array.isArray(raw)) {
    for (const pair of raw) {
      if (pair && typeof pair.name === 'string' && pair.name.trim() !== '' && pair.value !== undefined) {
        out[pair.name.trim()] = String(pair.value)
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof k === 'string' && k.trim() !== '' && v !== undefined && v !== null) {
        out[k.trim()] = String(v)
      }
    }
  }
  return out
}

function writeTempMcpConfig(mcpObj) {
  if (!mcpObj) return null
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-hub-mcp-'))
  const filePath = join(dir, 'mcp.json')
  writeFileSync(filePath, JSON.stringify(mcpObj), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  return {
    filePath,
    cleanup() {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    },
  }
}

export class ClaudeCodeDriver {
  constructor(ctx, config, options = {}) {
    this.ctx = ctx
    this.config = config
    this.onCatalogUpdate = options.onCatalogUpdate
    this.catalog = options.initialCatalog ?? buildStaticCatalog(config)
    /** Bounded LRU map: Harness sessionId -> remote Claude Code session_id for `--resume`. */
    this.remoteSessions = new Map()
    /** Bounded LRU map: Harness sessionId -> last committed input ID and UI guidance. */
    this.sessionTurns = new Map()
    /** Per-session turn serialization queues (`sessionId -> Promise`). */
    this.sessionTurnQueues = new Map()
    this.activeHandles = new Set()
    this.activeStreams = new Set()
    this.activeSubagents = new Set()
    this.disposeAbort = new AbortController()
    this.disposed = false
    this.refreshing = undefined
    this.lastRefresh = options.initialCatalogUpdatedAt ?? 0
    this.lastAttempt = 0
    this.catalogSource = options.initialCatalog ? 'cache' : 'fallback'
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
    this.remoteSessions.delete(sessionId)
    this.sessionTurns.delete(sessionId)
  }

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
    return this.activeStreams.size > 0 || this.activeSubagents.size > 0
  }

  /** Serialize concurrent turns on the same `sessionId`. */
  async acquireTurn(sessionId, signal) {
    if (!sessionId) return () => {}
    while (this.sessionTurnQueues.has(sessionId)) {
      if (this.disposed) {
        throw Object.assign(new Error(`${this.config.id}: driver disposed`), { code: 'TRANSPORT' })
      }
      if (signal?.aborted) {
        const err = new Error(`${this.config.id}: request aborted while waiting for prior turn`)
        err.name = 'AbortError'
        throw err
      }
      await waitWithSignal(
        this.sessionTurnQueues.get(sessionId),
        signal,
        `${this.config.id}: request aborted while waiting for prior turn`,
      )
    }
    if (this.disposed) {
      throw Object.assign(new Error(`${this.config.id}: driver disposed`), { code: 'TRANSPORT' })
    }
    let releaseResolve
    const current = new Promise((resolve) => { releaseResolve = resolve })
    this.sessionTurnQueues.set(sessionId, current)
    let released = false
    return () => {
      if (released) return
      released = true
      if (this.sessionTurnQueues.get(sessionId) === current) {
        this.sessionTurnQueues.delete(sessionId)
      }
      releaseResolve?.()
    }
  }

  hasLiveSessions() {
    return this.activeHandles.size > 0 || this.remoteSessions.size > 0
  }

  getRemoteSession(sessionId) {
    if (!sessionId || !this.remoteSessions.has(sessionId)) return undefined
    const val = this.remoteSessions.get(sessionId)
    // Refresh LRU order.
    this.remoteSessions.delete(sessionId)
    this.remoteSessions.set(sessionId, val)
    return val
  }

  setRemoteSession(sessionId, remoteId) {
    if (!sessionId || !remoteId) return
    if (this.remoteSessions.has(sessionId)) {
      this.remoteSessions.delete(sessionId)
    } else if (this.remoteSessions.size >= MAX_REMOTE_SESSIONS) {
      const oldest = this.remoteSessions.keys().next().value
      if (oldest !== undefined) this.remoteSessions.delete(oldest)
    }
    this.remoteSessions.set(sessionId, remoteId)
  }

  getSessionTurn(sessionId) {
    if (!sessionId || !this.sessionTurns.has(sessionId)) return undefined
    const val = this.sessionTurns.get(sessionId)
    this.sessionTurns.delete(sessionId)
    this.sessionTurns.set(sessionId, val)
    return val
  }

  setSessionTurn(sessionId, state) {
    if (!sessionId || !state) return
    if (this.sessionTurns.has(sessionId)) {
      this.sessionTurns.delete(sessionId)
    } else if (this.sessionTurns.size >= MAX_REMOTE_SESSIONS) {
      const oldest = this.sessionTurns.keys().next().value
      if (oldest !== undefined) this.sessionTurns.delete(oldest)
    }
    this.sessionTurns.set(sessionId, state)
  }

  async listModels() {
    void this.refreshCatalog()
    return this.catalog.models.map(toModelInfo)
  }

  async resolveModel(modelId) {
    const entry = this.catalog.byId.get(modelId)
    return toResolvedModelInfo(this.config.id, entry, modelId)
  }

  applyCatalog(next) {
    if (!next || !Array.isArray(next.models) || next.models.length === 0) return false
    const changed = catalogSignature(next) !== catalogSignature(this.catalog)
    this.catalog = next
    this.catalogSource = 'live'
    this.onCatalogUpdate?.(next)
    if (changed) {
      this.ctx.emit?.('llm/models-updated', this.config.id)
    }
    return changed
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
      let handle
      let timer
      let detach = () => {}
      const reqSignal = combineSignals(signal, this.disposeAbort.signal)
      try {
        if (reqSignal?.aborted) return false
        const env = await this.resolveChildEnv()
        if (reqSignal?.aborted) return false
        handle = await this.ctx.subprocess.spawn({
          argv: [
            this.config.command,
            ...this.config.args,
            '-p',
            '--input-format', 'stream-json',
            '--output-format', 'stream-json',
            '--verbose',
            '--no-session-persistence',
          ],
          cwd: tmpdir(),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: STDERR_TAIL_BYTES } },
          graceMs: this.config.graceMs,
        })
        handle.stdin?.on?.('error', () => {})
        this.activeHandles.add(handle)
        detach = bindAbortListener(reqSignal, () => {
          try { handle?.terminate?.() } catch {}
        })

        const rawModels = await new Promise((resolve) => {
          let settled = false
          let pump
          const finish = (models) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            pump?.stop()
            resolve(models)
          }

          timer = setTimeout(() => {
            try { handle.terminate() } catch {}
            finish(null)
          }, CATALOG_TIMEOUT_MS)
          timer.unref?.()

          const processLine = (line) => {
            const parsed = parseJsonLine(line)
            if (parsed?.type === 'control_response' && parsed.response?.request_id === 'hub-init') {
              const models = parsed.response?.response?.models
              finish(Array.isArray(models) ? models : null)
              return true
            }
            return false
          }

          pump = pumpBoundedStdio(handle, {
            maxBytes: MAX_STDOUT_BYTES,
            drainMs: EXIT_DRAIN_MS,
            mode: 'lines',
            trimLines: true,
            onLine: (line) => {
              if (!settled) processLine(line)
            },
            onOverflow: () => finish(null),
            onExit: () => finish(null),
          })

          try {
            handle.stdin?.write?.(`${JSON.stringify({
              type: 'control_request',
              request_id: 'hub-init',
              request: { subtype: 'initialize' },
            })}\n`)
          } catch {}
        })

        if (Array.isArray(rawModels) && rawModels.length > 0) {
          const next = buildClaudeCodeCatalog(this.config, rawModels)
          if (next) {
            this.applyCatalog(next)
            this.lastRefresh = Date.now()
            return true
          }
        }
        return false
      } catch (error) {
        if (!this.disposed) {
          this.ctx.logger?.warn?.(`agent-hub[${this.config.id}]: catalog refresh failed: ${error?.message ?? error}`)
        }
        return false
      } finally {
        clearTimeout(timer)
        detach()
        if (handle) {
          this.activeHandles.delete(handle)
          await closeSubprocessHandle(handle, 1_500)
        }
      }
    })().finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  async probe(signal) {
    const started = Date.now()
    if (!this.config.command) {
      return { ok: false, status: 'invalid-config', message: 'No Claude Code binary configured', latencyMs: 0 }
    }
    const statusArgs = this.config.statusArgs.length > 0 ? this.config.statusArgs : ['auth', 'status']
    const reqSignal = combineSignals(signal, this.disposeAbort.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS))
    let handle
    let detach = () => {}
    try {
      if (reqSignal?.aborted) {
        return { ok: false, status: 'error', message: 'Probe cancelled or timed out', latencyMs: Date.now() - started }
      }
      const env = await this.resolveChildEnv()
      if (reqSignal?.aborted) {
        return { ok: false, status: 'error', message: 'Probe cancelled or timed out', latencyMs: Date.now() - started }
      }
      handle = await this.ctx.subprocess.spawn({
        argv: [this.config.command, ...statusArgs],
        cwd: process.cwd(),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: STDERR_TAIL_BYTES } },
        graceMs: this.config.graceMs,
      })
      this.activeHandles.add(handle)
      detach = bindAbortListener(reqSignal, () => {
        try { handle?.terminate?.() } catch {}
      })
      const [stdout, outcome] = await Promise.all([
        collectBoundedStream(handle.stdout, { handle }),
        handle.done,
      ])
      if (reqSignal?.aborted) {
        return { ok: false, status: 'error', message: 'Probe cancelled or timed out', latencyMs: Date.now() - started }
      }
      const stderr = readCollectedStderr(handle, outcome)
      const auth = parseClaudeAuthStatus(stdout, stderr, outcome?.exitCode)
      if (auth.loggedIn) {
        await this.refreshCatalog({ force: true, signal }).catch(() => {})
        return {
          ok: true,
          status: 'connected',
          message: auth.message.slice(0, 180) || 'Claude Code CLI authenticated',
          models: this.catalog.models.map(m => m.id),
          latencyMs: Date.now() - started,
        }
      }
      return {
        ok: false,
        status: 'auth-required',
        message: auth.message.slice(0, 220) || 'Claude Code CLI is not signed in. Click Sign in or run `claude auth login`.',
        latencyMs: Date.now() - started,
      }
    } catch (error) {
      const missing = error?.code === 'SUBPROCESS_SPAWN_NOT_FOUND' || error?.code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND'
      return {
        ok: false,
        status: missing ? 'cli-missing' : 'error',
        message: missing ? `Claude Code CLI not found at "${this.config.command}"` : String(error?.message ?? error),
        latencyMs: Date.now() - started,
      }
    } finally {
      detach()
      if (handle) this.activeHandles.delete(handle)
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

  async buildClaudeStdinPayload(prefixParts, latestMessage, signal) {
    const prefix = prefixParts.filter(Boolean).join('\n\n')
    const content = latestMessage?.content
    if (!Array.isArray(content)) {
      const text = [prefix, typeof content === 'string' ? content : ''].filter(Boolean).join('\n\n')
      return { useStreamJsonInput: false, payload: text }
    }

    const blocks = []
    if (prefix) blocks.push({ type: 'text', text: prefix })
    let hasImage = false
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') {
        blocks.push({ type: 'text', text: part.text })
      } else if (part?.type === 'image') {
        const img = await loadImageAttachment(this.ctx, part, signal)
        if (!img) {
          blocks.push({ type: 'text', text: `[attached image: ${part.attachment?.name ?? 'image'}]` })
        } else if (img.offloaded) {
          blocks.push({ type: 'text', text: `[image omitted: ${img.name}]` })
        } else if (img.base64) {
          hasImage = true
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: img.mediaType,
              data: img.base64,
            },
          })
        } else {
          blocks.push({ type: 'text', text: `[attached image: ${img.name}]` })
        }
      }
    }

    if (!hasImage) {
      const text = blocks.map(b => b.text).filter(Boolean).join('\n\n')
      return { useStreamJsonInput: false, payload: text }
    }

    const envelope = {
      type: 'user',
      message: {
        role: 'user',
        content: blocks,
      },
    }
    return { useStreamJsonInput: true, payload: `${JSON.stringify(envelope)}\n` }
  }

  async *stream(options, delegationPreamble = '') {
    const chunks = []
    let waiter
    const streamAbort = new AbortController()
    const turnSignal = combineSignals(options.signal, streamAbort.signal)
    let streamCompleted = false

    const push = (item) => {
      if (waiter) { const w = waiter; waiter = undefined; w.resolve(item) }
      else chunks.push(item)
    }
    const next = () => chunks.length > 0 ? Promise.resolve(chunks.shift()) : new Promise(r => { waiter = { resolve: r } })

    const writer = new StreamBlockWriter(chunk => push({ type: 'chunk', chunk }))

    const executeAttempt = async ({ isEphemeral, cwd, permMode, resumeId, stdinInput, mcpTemp }) => {
      const argv = [
        this.config.command,
        ...this.config.args,
        '-p',
        '--output-format', 'stream-json',
        '--include-partial-messages',
        '--verbose',
      ]
      if (stdinInput.useStreamJsonInput) argv.push('--input-format', 'stream-json')
      if (options.model && options.model !== 'default') argv.push('--model', options.model)
      if (options.reasoningEffort !== undefined && String(options.reasoningEffort).toLowerCase() !== 'off') {
        argv.push('--effort', String(options.reasoningEffort).toLowerCase())
      }
      if (permMode) argv.push('--permission-mode', permMode)
      if (resumeId) argv.push('--resume', resumeId)
      if (isEphemeral) argv.push('--no-session-persistence')
      if (mcpTemp) argv.push('--mcp-config', mcpTemp.filePath)

      const env = await this.resolveChildEnv()
      if (turnSignal?.aborted) {
        const err = new Error('cancelled')
        err.name = 'AbortError'
        throw err
      }

      const handle = await this.ctx.subprocess.spawn({
        argv,
        cwd,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: STDERR_TAIL_BYTES } },
        graceMs: this.config.graceMs,
      })
      handle.stdin?.on?.('error', () => {})
      this.activeHandles.add(handle)

      const detachAbort = bindAbortListener(turnSignal, () => {
        try { handle.terminate?.() } catch {}
      })

      // Write prompt over stdin (never argv -> eliminates ps aux leak, E2BIG, and flag injection).
      writeStdinAndEnd(handle, stdinInput.payload)

      let finalResult
      let usage
      let overflowError
      const parserState = createClaudeStreamState()

      const handleLine = (line) => {
        if (!line) return
        const parsed = parseJsonLine(line)
        if (!parsed) return
        if (typeof parsed.session_id === 'string' && options.sessionId && !isEphemeral) {
          this.setRemoteSession(options.sessionId, parsed.session_id)
        }
        const ev = interpretClaudeEvent(parsed, parserState)
        if (ev.thoughts) {
          for (const t of ev.thoughts) writer.thought(t)
        }
        if (ev.traces) {
          for (const tr of ev.traces) writer.traceLine(tr)
        }
        if (ev.reasoning) writer.thought(ev.reasoning)
        if (ev.text) writer.text(ev.text)
        if (ev.usage) usage = ev.usage
        if (ev.result) finalResult = ev.result
      }

      const pump = pumpBoundedStdio(handle, {
        maxBytes: MAX_STDOUT_BYTES,
        drainMs: EXIT_DRAIN_MS,
        mode: 'lines',
        trimLines: true,
        onLine: handleLine,
        onOverflow: (err) => { overflowError = err },
      })

      try {
        const res = await pump.done
        if (overflowError || res.overflowError) throw (overflowError || res.overflowError)
        if (res.causeError) throw res.causeError
        return { handle, outcome: res.outcome, finalResult, usage }
      } finally {
        pump.stop()
        detachAbort()
        this.activeHandles.delete(handle)
      }
    }

    const runPromise = (async () => {
      let mcpTemp = null
      let releaseTurn
      try {
        if (turnSignal?.aborted) {
          push({ type: 'end', outcome: { reason: { kind: 'aborted', failure: { code: 'ABORTED', message: `${this.config.id}: cancelled` } } } })
          return
        }

        const isOneShot = options.purpose !== undefined
        if (!isOneShot && options.sessionId) {
          releaseTurn = await this.acquireTurn(options.sessionId, turnSignal)
        }
        const policy = isOneShot ? { isSubagent: false } : resolveSessionPolicy(this.ctx, options.sessionId)
        const isEphemeral = isOneShot || Boolean(policy.isSubagent)
        const cwd = isOneShot
          ? (workingDirectoryFrom(options.messages) ?? process.cwd())
          : resolveSessionCwd(this.ctx, options.sessionId, options.messages)

        const permMode = this.resolvePermissionMode(options, isOneShot, policy)
        if (!isOneShot) {
          const mcpObj = buildClaudeMcpConfig(this.config.mcpServers)
          if (mcpObj) mcpTemp = writeTempMcpConfig(mcpObj)
        }

        let humans = []
        let latest
        let resumeId
        let stdinInput
        let isSameMessageReentry = false
        let commitTurn
        let uiGuidance
        const freshContinuation = () => {
          const { text, images } = continuationContext(latest)
          return this.buildClaudeStdinPayload([delegationPreamble, uiGuidance, text, followUpText(options.messages, latest.id)], images, turnSignal)
        }

        if (isOneShot) {
          stdinInput = { useStreamJsonInput: false, payload: oneShotText(options) }
        } else {
          humans = humanMessages(options.messages)
          latest = humans[humans.length - 1]
          if (!latest) throw Object.assign(new Error('no user message to forward'), { code: 'INVALID_REQUEST' })

          const turnState = options.sessionId ? this.getSessionTurn(options.sessionId) : undefined
          isSameMessageReentry = latest.id !== undefined && turnState?.lastUserMessageId === latest.id

          resumeId = !isEphemeral && options.sessionId ? this.getRemoteSession(options.sessionId) : undefined
          // Intelligent UI guidance: once per fresh Claude session, or again when it changed.
          uiGuidance = routeUiGuidance(this.config, this.ctx)

          if (isSameMessageReentry) {
            stdinInput = resumeId
              ? { useStreamJsonInput: false, payload: followUpText(options.messages, latest.id) }
              : await freshContinuation()
          } else {
            const prefixParts = []
            if (!resumeId && humans.length > 1) {
              const earlier = transcript(options.messages, latest.id)
              if (earlier) prefixParts.push(earlier)
            }
            if (!resumeId && delegationPreamble) prefixParts.push(delegationPreamble)
            if (uiGuidance && (!resumeId || turnState?.uiGuidance !== uiGuidance)) prefixParts.push(uiGuidance)
            stdinInput = await this.buildClaudeStdinPayload(prefixParts, latest, turnSignal)
          }

          if (options.sessionId && latest.id !== undefined) {
            commitTurn = () => {
              this.setSessionTurn(options.sessionId, {
                lastUserMessageId: latest.id,
                ...(uiGuidance ? { uiGuidance } : {}),
              })
            }
          }
        }

        let attempt = await executeAttempt({ isEphemeral, cwd, permMode, resumeId, stdinInput, mcpTemp })

        // If `--resume` failed before producing any assistant output, evict stale session ID and retry once fresh.
        const attemptFailed = Boolean(
          attempt.finalResult?.is_error
          || (attempt.outcome?.exitCode !== 0 && attempt.outcome?.exitCode !== null && attempt.outcome?.exitCode !== undefined)
          || attempt.outcome?.signal,
        )
        if (
          resumeId
          && attemptFailed
          && !writer.hasText
          && !writer.hasReasoning
          && !turnSignal?.aborted
        ) {
          if (options.sessionId) this.remoteSessions.delete(options.sessionId)
          let freshInput
          if (isSameMessageReentry) {
            freshInput = await freshContinuation()
          } else {
            const freshPrefixes = []
            if (humans.length > 1) {
              const earlier = transcript(options.messages, latest.id)
              if (earlier) freshPrefixes.push(earlier)
            }
            if (delegationPreamble) freshPrefixes.push(delegationPreamble)
            if (uiGuidance) freshPrefixes.push(uiGuidance)
            freshInput = await this.buildClaudeStdinPayload(freshPrefixes, latest, turnSignal)
          }
          attempt = await executeAttempt({ isEphemeral, cwd, permMode, resumeId: undefined, stdinInput: freshInput, mcpTemp })
        }

        const { handle, outcome, finalResult, usage } = attempt

        if (turnSignal?.aborted) {
          push({ type: 'end', outcome: { reason: { kind: 'aborted', failure: { code: 'ABORTED', message: `${this.config.id}: cancelled` } }, usage } })
          return
        }
        if (finalResult?.is_error) {
          const msg = finalResult.result || 'Claude Code returned an error'
          push({ type: 'end', outcome: { reason: { kind: 'error', failure: classifyClaudeError(this.config.id, msg) }, usage } })
          return
        }
        const nonZeroExit = (outcome?.exitCode !== 0 && outcome?.exitCode !== null && outcome?.exitCode !== undefined) || Boolean(outcome?.signal)
        if (nonZeroExit) {
          const stderr = readCollectedStderr(handle, outcome).trim()
          const exitDesc = outcome?.signal ? `exited with signal ${outcome.signal}` : `exited with code ${outcome?.exitCode}`
          const detail = stderr ? `${exitDesc}: ${stderr}` : exitDesc
          push({
            type: 'end',
            outcome: {
              reason: { kind: 'error', failure: classifyClaudeError(this.config.id, detail) },
              usage,
            },
          })
          return
        }
        commitTurn?.()
        if (finalResult?.result && !writer.hasText) {
          writer.text(finalResult.result)
        }
        push({ type: 'end', outcome: { reason: { kind: 'stop' }, usage } })
      } catch (error) {
        const failure = classifyClaudeError(this.config.id, error?.message ?? String(error), error?.code)
        push({
          type: 'end',
          outcome: {
            reason: (turnSignal?.aborted || error?.name === 'AbortError')
              ? { kind: 'aborted', failure: { code: 'ABORTED', message: failure.message } }
              : { kind: 'error', failure },
          },
        })
      } finally {
        releaseTurn?.()
        mcpTemp?.cleanup()
      }
    })()

    this.activeStreams.add(runPromise)
    try {
      let finalOutcome
      while (true) {
        const item = await next()
        if (item.type === 'end') { finalOutcome = item.outcome; break }
        yield item.chunk
      }
      await runPromise
      streamCompleted = true

      writer.closeAll()
      while (chunks.length > 0) {
        const item = chunks.shift()
        if (item.type === 'chunk') yield item.chunk
      }
      if (finalOutcome.usage) yield { type: 'usage', usage: finalOutcome.usage }
      yield { type: 'finish', reason: finalOutcome.reason }
    } finally {
      if (!streamCompleted && !streamAbort.signal.aborted) {
        streamAbort.abort(new Error('stream closed early'))
      }
      this.activeStreams.delete(runPromise)
    }
  }

  async runSubagent(request) {
    const runId = `hub-claude-${this.config.id}-${randomUUID()}`
    if (request.signal?.aborted) {
      return {
        id: runId,
        result: Promise.resolve({ output: [], stopReason: 'aborted' }),
        async dispose() {},
      }
    }

    const cwd = request.cwd || process.cwd()
    const promptText = subagentPromptText(request.prompt)
    const permMode = this.resolveSubagentPermissionMode()
    const runAc = new AbortController()

    let cancelled = false
    let settled = false
    let activeHandle = null

    const triggerCancel = () => {
      cancelled = true
      if (!runAc.signal.aborted) runAc.abort(new Error('subagent cancelled'))
      if (activeHandle) {
        try { activeHandle.terminate?.() } catch {}
      }
    }
    const detachSignal = bindAbortListener(request.signal, triggerCancel)

    let disposalPromise
    const entry = {
      id: runId,
      result: undefined,
      dispose: () => {
        if (disposalPromise !== undefined) return disposalPromise
        detachSignal()
        if (!settled) triggerCancel()
        disposalPromise = (async () => {
          if (activeHandle) {
            try { activeHandle.terminate?.() } catch {}
            await activeHandle.waitForExit?.(AbortSignal.timeout(5_000)).catch(() => false)
          }
        })()
        return disposalPromise
      },
    }
    this.activeSubagents.add(entry)

    const resultPromise = (async () => {
      const textParts = []
      let finalResult
      let mcpTemp = null
      try {
        if (cancelled || runAc.signal.aborted) {
          return { output: [], stopReason: 'aborted' }
        }
        const argv = [
          this.config.command,
          ...this.config.args,
          '-p',
          '--output-format', 'stream-json',
          '--verbose',
          '--no-session-persistence',
          '--permission-mode', permMode,
        ]
        if (this.config.defaultModel) argv.push('--model', this.config.defaultModel)
        if (this.config.subagentMcpServers !== false) {
          const mcpObj = buildClaudeMcpConfig(this.config.mcpServers)
          if (mcpObj) {
            mcpTemp = writeTempMcpConfig(mcpObj)
            argv.push('--mcp-config', mcpTemp.filePath)
          }
        }

        const env = await this.resolveChildEnv()
        if (cancelled || runAc.signal.aborted) {
          return { output: [], stopReason: 'aborted' }
        }

        const handle = await this.ctx.subprocess.spawn({
          argv,
          cwd,
          ...(Object.keys(env).length > 0 ? { env } : {}),
          stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: STDERR_TAIL_BYTES } },
          graceMs: this.config.graceMs,
        })
        handle.stdin?.on?.('error', () => {})
        activeHandle = handle
        this.activeHandles.add(handle)

        if (cancelled || runAc.signal.aborted) {
          try { handle.terminate?.() } catch {}
          await handle.waitForExit?.(AbortSignal.timeout(3_000)).catch(() => false)
          return { output: [], stopReason: 'aborted' }
        }

        writeStdinAndEnd(handle, promptText)

        let overflowError
        const parserState = createClaudeStreamState()
        const handleLine = (line) => {
          if (!line) return
          const parsed = parseJsonLine(line)
          if (!parsed) return
          const ev = interpretClaudeEvent(parsed, parserState)
          if (ev.text) textParts.push(ev.text)
          if (ev.result) finalResult = ev.result
        }

        const pump = pumpBoundedStdio(handle, {
          maxBytes: MAX_STDOUT_BYTES,
          drainMs: EXIT_DRAIN_MS,
          mode: 'lines',
          trimLines: true,
          onLine: handleLine,
          onOverflow: (err) => { overflowError = err },
        })

        const res = await pump.done
        pump.stop()
        if (overflowError || res.overflowError) throw (overflowError || res.overflowError)
        if (res.causeError) throw res.causeError
        const outcome = res.outcome
        const combinedText = (textParts.join('') || finalResult?.result || '').trim()
        const output = combinedText ? [{ type: 'text', text: combinedText }] : []
        if (cancelled || request.signal?.aborted || runAc.signal.aborted) {
          return { output, stopReason: 'aborted' }
        }
        if (finalResult?.is_error) {
          return {
            output,
            stopReason: 'error',
            diagnostic: limitSubagentDiagnostic(String(finalResult.result || 'Claude Code error')),
          }
        }
        const nonZeroExit = (outcome?.exitCode !== 0 && outcome?.exitCode !== null && outcome?.exitCode !== undefined) || Boolean(outcome?.signal)
        if (nonZeroExit) {
          const exitDesc = outcome?.signal ? `signal ${outcome.signal}` : `exit code ${outcome?.exitCode}`
          return {
            output,
            stopReason: 'error',
            diagnostic: limitSubagentDiagnostic((readCollectedStderr(handle, outcome) || exitDesc).trim()),
          }
        }
        return { output, stopReason: 'completed' }
      } catch (error) {
        const combinedText = textParts.join('').trim()
        const output = combinedText ? [{ type: 'text', text: combinedText }] : []
        if (cancelled || request.signal?.aborted || runAc.signal.aborted) {
          return { output, stopReason: 'aborted' }
        }
        return {
          output,
          stopReason: 'error',
          diagnostic: limitSubagentDiagnostic(String(error?.message ?? error)),
        }
      } finally {
        settled = true
        detachSignal()
        mcpTemp?.cleanup()
        if (activeHandle) {
          this.activeHandles.delete(activeHandle)
          activeHandle = null
        }
        this.activeSubagents.delete(entry)
      }
    })()

    entry.result = resultPromise
    return {
      id: runId,
      result: resultPromise,
      dispose: entry.dispose,
    }
  }

  resolvePermissionMode(options, isOneShot, resolvedPolicy = undefined) {
    if (isOneShot) return 'dontAsk'
    const configured = this.config.orchestratorPermissionMode || this.config.permissionMode
    const mode = this.config.permissions
    if (mode === 'allow') return 'bypassPermissions'
    if (mode === 'reject') return 'plan'
    if (mode === 'ask') return sanitizeHeadlessPermissionMode(configured, 'dontAsk', false)

    // `permissions === 'auto'`
    const policy = resolvedPolicy ?? resolveSessionPolicy(this.ctx, options.sessionId)
    if (policy.isFullAccess) return 'bypassPermissions'
    if (policy.sandboxMode === 'read-only') return 'plan'
    if (policy.sandboxMode === 'workspace-write') {
      if (policy.approvalPolicy === 'never') {
        return policy.isSubagent ? 'acceptEdits' : 'dontAsk'
      }
      return sanitizeHeadlessPermissionMode(configured, 'acceptEdits', false)
    }
    if (policy.sandboxMode === 'danger-full-access') {
      // `approvalPolicy === 'ask'` (since `never` hit `isFullAccess`).
      return sanitizeHeadlessPermissionMode(configured, 'acceptEdits', false)
    }
    return sanitizeHeadlessPermissionMode(configured, 'dontAsk', false)
  }

  resolveSubagentPermissionMode() {
    if (this.config.subagentPermission === 'allow') {
      return sanitizeHeadlessPermissionMode(
        this.config.permissionMode,
        'acceptEdits',
        this.config.permissionMode === 'bypassPermissions',
      )
    }
    return this.config.permissionMode === 'plan' ? 'plan' : 'dontAsk'
  }

  async drainAndDispose({ reason = 'reload', drainTimeoutMs = 30_000 } = {}) {
    this.disposed = true
    this.offAgentDisposed?.()
    this.offAgentDisposed = undefined
    if (!this.disposeAbort.signal.aborted) this.disposeAbort.abort(new Error(reason))

    const waits = [
      ...this.activeStreams,
      ...[...this.activeSubagents].map(s => s.result).filter(Boolean),
    ]
    if (waits.length > 0 && drainTimeoutMs > 0) {
      let timer
      try {
        await Promise.race([
          Promise.allSettled(waits),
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
    this.offAgentDisposed?.()
    this.offAgentDisposed = undefined
    if (!this.disposeAbort.signal.aborted) this.disposeAbort.abort(new Error(reason))
    const handles = [...this.activeHandles]
    this.activeHandles.clear()
    const subs = [...this.activeSubagents]
    this.activeSubagents.clear()
    await Promise.allSettled([
      ...handles.map(h => closeSubprocessHandle(h, 5_000)),
      ...subs.map(s => s.dispose()),
    ])
    this.remoteSessions.clear()
    this.sessionTurns.clear()
  }
}

function createClaudeStreamState() {
  return {
    currentMsgId: null,
    streamedTextMsgIds: new Set(),
    streamedThinkingMsgIds: new Set(),
    streamedTextAnon: false,
    streamedThinkingAnon: false,
    seenToolUseIds: new Set(),
    toolUseNames: new Map(),
  }
}

function parseClaudeAuthStatus(stdout, stderr, exitCode) {
  const trimmed = String(stdout ?? '').trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && typeof parsed.loggedIn === 'boolean') {
        if (parsed.loggedIn) {
          const method = parsed.authMethod ? ` (${parsed.authMethod})` : ''
          const detail = parsed.email ? ` as ${parsed.email}` : ''
          return { loggedIn: true, message: `Logged in${detail}${method}` }
        }
        return {
          loggedIn: false,
          message: 'Claude Code CLI is not signed in. Click Sign in or run `claude auth login`.',
        }
      }
    } catch {
      // Fall through to plain-text parsing below.
    }
  }
  const combined = `${stdout}\n${stderr}`.trim()
  const loggedIn = exitCode === 0 && !/not logged in|unauthenticated|"loggedIn"\s*:\s*false/i.test(combined)
  return { loggedIn, message: combined }
}

function parseJsonLine(line) {
  if (!line || line[0] !== '{') return undefined
  try { return JSON.parse(line) } catch { return undefined }
}

function interpretClaudeEvent(ev, state = createClaudeStreamState()) {
  const out = {}
  if (ev.type === 'stream_event') {
    const inner = ev.event
    if (inner?.type === 'message_start') {
      state.currentMsgId = typeof inner.message?.id === 'string' && inner.message.id !== '' ? inner.message.id : null
      state.streamedTextAnon = false
      state.streamedThinkingAnon = false
    } else if (inner?.type === 'content_block_start' && inner.content_block?.type === 'tool_use') {
      const cb = inner.content_block
      if (cb.id && cb.name) state.toolUseNames.set(cb.id, cb.name)
    } else if (inner?.type === 'content_block_delta') {
      const delta = inner.delta
      if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        if (state.currentMsgId) state.streamedThinkingMsgIds.add(state.currentMsgId)
        else state.streamedThinkingAnon = true
        out.reasoning = delta.thinking
      } else if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        if (state.currentMsgId) state.streamedTextMsgIds.add(state.currentMsgId)
        else state.streamedTextAnon = true
        out.text = delta.text
      }
    }
  } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
    const msgId = typeof ev.message?.id === 'string' && ev.message.id !== '' ? ev.message.id : state.currentMsgId
    const skipThinking = msgId ? state.streamedThinkingMsgIds.has(msgId) : state.streamedThinkingAnon
    const skipText = msgId ? state.streamedTextMsgIds.has(msgId) : state.streamedTextAnon
    const texts = []
    const thoughts = []
    const traces = []
    for (const part of ev.message.content) {
      if (part?.type === 'thinking' && typeof part.thinking === 'string') {
        if (!skipThinking) thoughts.push(`${part.thinking}\n`)
      } else if (part?.type === 'tool_use') {
        const id = part.id
        const name = part.name ?? 'tool'
        if (id) state.toolUseNames.set(id, name)
        if (!id || !state.seenToolUseIds.has(id)) {
          if (id) state.seenToolUseIds.add(id)
          traces.push(`▶ ${name} ${summarizeArgs(part.input)}`.trim())
        }
      } else if (part?.type === 'text' && typeof part.text === 'string') {
        if (!skipText) texts.push(part.text)
      }
    }
    state.streamedTextAnon = false
    state.streamedThinkingAnon = false
    state.currentMsgId = null
    if (thoughts.length) out.thoughts = thoughts
    if (traces.length) out.traces = traces
    if (texts.length) out.text = texts.join('')
  } else if (ev.type === 'user' || ev.type === 'tool_result') {
    const parts = Array.isArray(ev.message?.content)
      ? ev.message.content
      : (Array.isArray(ev.content) ? ev.content : (ev.type === 'tool_result' ? [ev] : []))
    const traces = []
    for (const part of parts) {
      if (part?.type !== 'tool_result') continue
      const name = (part.tool_use_id ? state.toolUseNames.get(part.tool_use_id) : undefined) ?? part.name ?? 'tool'
      if (part.is_error === true) {
        const errSnippet = extractClaudeToolResultText(part.content)
        traces.push(`✘ ${name}${errSnippet ? `: ${errSnippet}` : ''}`)
      } else {
        traces.push(`✔ ${name}`)
      }
    }
    if (traces.length) out.traces = traces
  } else if (ev.type === 'result') {
    out.result = ev
    if (ev.usage && typeof ev.usage === 'object') {
      out.usage = {
        inputTokens: Number(ev.usage.input_tokens) || 0,
        outputTokens: Number(ev.usage.output_tokens) || 0,
        ...(Number.isFinite(ev.usage.cache_read_input_tokens) && ev.usage.cache_read_input_tokens > 0
          ? { cacheReadTokens: ev.usage.cache_read_input_tokens }
          : {}),
        ...(Number.isFinite(ev.usage.cache_creation_input_tokens) && ev.usage.cache_creation_input_tokens > 0
          ? { cacheWriteTokens: ev.usage.cache_creation_input_tokens }
          : {}),
      }
    }
  }
  return out
}

function extractClaudeToolResultText(content) {
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    text = content
      .map(c => (typeof c === 'string' ? c : (typeof c?.text === 'string' ? c.text : '')))
      .filter(Boolean)
      .join(' ')
  } else if (content && typeof content === 'object' && typeof content.text === 'string') {
    text = content.text
  }
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean
}

function classifyClaudeError(providerId, message, code) {
  if (code === 'SUBPROCESS_SPAWN_NOT_FOUND' || code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND') {
    return { code: 'INVALID_CONFIG', message: `${providerId}: Claude Code CLI not found; install it or update the path in Settings → Agent Hub` }
  }
  if (code === 'INVALID_REQUEST') {
    return { code: 'INVALID_REQUEST', message: `${providerId}: ${message}` }
  }
  const lower = String(message).toLowerCase()
  if (/not logged in|auth|login|unauthorized|api key|credential/.test(lower)) {
    return { code: 'ACCOUNT_SIGN_IN_REQUIRED', message: `${providerId}: ${message}. Sign in via Settings → Agent Hub or \`claude auth login\`.` }
  }
  if (/rate|limit|429/.test(lower)) return { code: 'RATE_LIMIT', message: `${providerId}: ${message}` }
  if (/quota|credit|billing/.test(lower)) return { code: 'QUOTA', message: `${providerId}: ${message}` }
  return { code: 'TRANSPORT', message: `${providerId}: ${message}` }
}
