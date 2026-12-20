/**
 * Google Antigravity as a DeepSeek Harness model provider.
 *
 * The `antigravity` route advertises the agents `agy` offers (Orchestrator,
 * Gemini 4, Claude) in the model picker. A session that selects one works with
 * that agent directly: every human turn is forwarded over the Agent Client
 * Protocol to a persistent `agy acp` session in the session's working
 * directory. The agent plans and works with its own tools there; its thoughts
 * and tool activity stream back as reasoning, its final answer as the
 * assistant message. Harness tools are not offered to the remote agent.
 *
 * Row config (all optional): command, args, permissions, idleTimeoutMs,
 * includeClaude, graceMs.
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { AcpConnection, AcpExitError, AcpRpcError } from './acp-client.js'
import {
  CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  EFFORTS,
  FALLBACK_LISTING,
  PROVIDER,
  PROVIDER_NAME,
  buildCatalog,
  findModel,
  toModelInfo,
  variantId,
} from './catalog.js'
import {
  followUpText,
  humanMessages,
  oneShotText,
  promptBlocks,
  summarizeArgs,
  transcript,
  workingDirectoryFrom,
} from './prompt.js'

export const inject = ['llm', 'subprocess', 'agents', 'workingDirectory']

const PERMISSIONS = ['auto', 'ask', 'allow', 'reject']
const REAP_INTERVAL_MS = 60_000
const CATALOG_REFRESH_MS = 10 * 60_000
const STDERR_TAIL_BYTES = 16 * 1024
const DEFAULTS = {
  args: ['acp', '--sandbox'],
  permissions: 'auto',
  idleTimeoutMs: 30 * 60_000,
  includeClaude: true,
  graceMs: 5000,
}

/** A failure the route reports with a stable code; `code` is an LLM failure code. */
class RouteError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RouteError'
    this.code = code
  }
}

export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config)
  const command = settings.command ?? defaultCommand()
  const hub = new AntigravityHub(ctx, settings, command)
  const adapter = new AntigravityAdapter(hub)

  ctx.llm.registerAdapter([PROVIDER], adapter)
  ctx.effect(() => {
    const reaper = setInterval(() => hub.reapIdle(), REAP_INTERVAL_MS)
    void hub.refreshCatalog()
    return () => {
      clearInterval(reaper)
      void hub.dispose()
    }
  }, 'llm-antigravity: sessions')
}

class AntigravityAdapter {
  constructor(hub) {
    this.hub = hub
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME }
  }

  /** Never retry a turn here: the remote agent may already have acted before the failure. */
  providerRetryPolicy() {
    return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 }
  }

  async listModels() {
    void this.hub.refreshCatalog()
    return this.hub.catalog.models.map(toModelInfo)
  }

  async resolveModel(provider, model) {
    const entry = findModel(this.hub.catalog, model) ?? unknownModel(model)
    const { variants, efforts, ...info } = entry
    return { ...info, context: { contextWindow: CONTEXT_WINDOW }, defaultMaxTokens: DEFAULT_MAX_TOKENS }
  }

  stream(options) {
    return this.hub.stream(options)
  }
}

/**
 * Owns one `agy acp` process per harness session and the catalog read from
 * the live handshake.
 */
class AntigravityHub {
  constructor(ctx, settings, command) {
    this.ctx = ctx
    this.settings = settings
    this.command = command
    this.listing = FALLBACK_LISTING
    this.catalog = buildCatalog(FALLBACK_LISTING, settings)
    this.sessions = new Map()
    this.refreshing = undefined
    this.lastRefresh = 0
    this.disposed = false
  }

  /** Read the model list from a short-lived handshake; the fallback listing serves until then. */
  refreshCatalog() {
    if (this.disposed) return Promise.resolve()
    if (this.refreshing !== undefined) return this.refreshing
    if (Date.now() - this.lastRefresh < CATALOG_REFRESH_MS) return Promise.resolve()
    this.refreshing = (async () => {
      const live = new LiveSession(this, 'catalog', tmpdir())
      try {
        await live.ensure()
        if (Array.isArray(live.models) && live.models.length > 0) this.applyListing(live.models)
        this.lastRefresh = Date.now()
      } catch (error) {
        this.warn(`could not read the Antigravity model list: ${error.message}`)
      } finally {
        await live.close()
      }
    })().finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  /** Adopt a listing read from a live session; a shorter one is a partial fetch and is ignored. */
  applyListing(listing) {
    if (!Array.isArray(listing) || listing.length === 0) return
    if (listing.length < this.listing.length) return
    this.listing = listing
    const next = buildCatalog(listing, this.settings)
    const signature = models => JSON.stringify(models.map(model => [model.id, model.name, model.variants]))
    if (signature(next.models) === signature(this.catalog.models)) return
    this.catalog = next
    this.ctx.emit('llm/models-updated', PROVIDER)
  }

  async acquire(key, cwd) {
    let live = this.sessions.get(key)
    if (live === undefined) {
      live = new LiveSession(this, key, cwd)
      this.sessions.set(key, live)
    }
    await live.ensure(cwd)
    return live
  }

  /** Close sessions that have been idle longer than `idleTimeoutMs`. */
  reapIdle() {
    for (const [key, live] of this.sessions) {
      if (live.run === undefined && Date.now() - live.lastActivity > this.settings.idleTimeoutMs) {
        this.sessions.delete(key)
        void live.close()
      }
    }
  }

  async dispose() {
    this.disposed = true
    const lives = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.allSettled(lives.map(live => live.close()))
  }

  async spawn(cwd) {
    try {
      return await this.ctx.subprocess.spawn({
        argv: [this.command, ...this.settings.args],
        cwd,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: STDERR_TAIL_BYTES } },
        graceMs: this.settings.graceMs,
      })
    } catch (error) {
      const missing = error?.code === 'SUBPROCESS_SPAWN_NOT_FOUND' || error?.code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND'
      throw new RouteError(
        'INVALID_CONFIG',
        missing
          ? `Antigravity CLI not found at "${this.command}"; install Antigravity, or set the plugin's command or the AGY_BIN environment variable`
          : `antigravity: could not start "${this.command}": ${error.message}`,
      )
    }
  }

  /**
   * One model request: forward the newest human message, or run an auxiliary
   * purpose as a one-shot prompt.
   */
  stream(options) {
    const run = new StreamRun(this, options)
    return run.chunks()
  }

  warn(message) {
    this.ctx.logger?.warn(`llm-antigravity: ${message}`)
  }
}

/** One `agy acp` process and its remote session, serving one harness session. */
class LiveSession {
  constructor(hub, key, cwd) {
    this.hub = hub
    this.key = key
    this.cwd = cwd
    this.conn = undefined
    this.sessionId = undefined
    this.models = undefined
    this.processedTurns = 0
    this.lastPromptMessageId = undefined
    this.lastActivity = Date.now()
    this.run = undefined
  }

  /** Start the process and the remote session when needed; a changed directory restarts the session. */
  async ensure(cwd = this.cwd) {
    if (this.conn === undefined) {
      const handle = await this.hub.spawn(cwd)
      this.conn = new AcpConnection(handle, {
        onNotification: (method, params) => this.onNotification(method, params),
        onServerRequest: (method, params) => this.onServerRequest(method, params),
        onExit: () => this.onExit(),
      })
      await this.conn.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      })
      this.sessionId = undefined
    }
    if (this.sessionId === undefined || cwd !== this.cwd) {
      this.cwd = cwd
      const created = await this.conn.request('session/new', { cwd, mcpServers: [] })
      if (typeof created?.sessionId !== 'string') throw new RouteError('TRANSPORT', 'antigravity: session/new returned no session id')
      this.sessionId = created.sessionId
      this.processedTurns = 0
      this.lastPromptMessageId = undefined
      if (Array.isArray(created.models?.availableModels) && created.models.availableModels.length > 0) {
        this.models = created.models.availableModels
        this.hub.applyListing(this.models)
      }
    }
    return this
  }

  onNotification(method, params) {
    if (method === 'session/update') this.run?.onUpdate(params?.update ?? {})
  }

  async onServerRequest(method, params) {
    if (method === 'session/request_permission') {
      return this.run?.decidePermission(params ?? {}) ?? { outcome: { outcome: 'cancelled' } }
    }
    return undefined
  }

  /** Replace the remote session and its process, keeping the harness-side bookkeeping. */
  async restart() {
    const conn = this.conn
    this.conn = undefined
    this.sessionId = undefined
    if (conn !== undefined) {
      conn.notify('session/close', {})
      await conn.close()
    }
    await this.ensure(this.cwd)
  }

  onExit() {
    this.conn = undefined
    this.sessionId = undefined
    if (this.run !== undefined) {
      this.run.fail(new RouteError('TRANSPORT', 'antigravity: the ACP process exited during the turn'))
    } else {
      this.hub.sessions.delete(this.key)
    }
  }

  async close() {
    this.hub.sessions.delete(this.key)
    const conn = this.conn
    this.conn = undefined
    this.sessionId = undefined
    if (conn === undefined) return
    conn.notify('session/close', {})
    await conn.close()
  }
}

/** One request: routes protocol traffic into harness stream chunks. */
class StreamRun {
  constructor(hub, options) {
    this.hub = hub
    this.ctx = hub.ctx
    this.options = options
    this.live = undefined
    this.queue = []
    this.waiter = undefined
    this.blocks = []
    this.open = new Map()
    this.signal = options.signal
    this.promptStarted = false
  }

  push(item) {
    if (this.waiter !== undefined) {
      const waiter = this.waiter
      this.waiter = undefined
      waiter.resolve(item)
    } else {
      this.queue.push(item)
    }
  }

  next() {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift())
    return new Promise((resolve) => {
      this.waiter = { resolve }
    })
  }

  async *chunks() {
    let outcome
    try {
      outcome = await this.start()
    } catch (error) {
      outcome = { kind: 'settled', reason: { kind: 'error', failure: failureOf(error) } }
    }
    while (outcome.kind === 'chunks') {
      const item = await this.next()
      if (item.type === 'end') {
        outcome = item.outcome
        break
      }
      yield item.chunk
    }
    if (this.options.purpose === undefined && outcome.reason?.kind === 'stop' && !this.open.has('text')) {
      const notice = 'Antigravity finished this turn without a final answer; its reasoning trace above records what it did.'
      const index = this.blocks.length
      this.blocks.push({ kind: 'text', index, text: notice, closed: false })
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text: notice }
    }
    // Close every opened block before the terminal pair, in the order they opened.
    for (const block of this.blocks) {
      if (block.closed) continue
      block.closed = true
      yield { type: 'block-end', index: block.index, block: { type: block.kind, text: block.text } }
    }
    if (outcome.usage !== undefined) yield { type: 'usage', usage: outcome.usage }
    yield { type: 'finish', reason: outcome.reason }
  }

  /** Prepare the request; resolves to 'chunks' once streaming may begin. */
  async start() {
    const options = this.options
    const variant = resolveVariant(this.hub.catalog, options.model, options.reasoningEffort)
    try {
      if (options.purpose !== undefined) return await this.startOneShot(variant)
      const humans = humanMessages(options.messages)
      const latest = humans[humans.length - 1]
      if (latest === undefined) throw new RouteError('INVALID_REQUEST', 'the request carries no user message to forward')
      const agent = options.sessionId !== undefined ? this.ctx.agents.get(options.sessionId) : undefined
      const cwd = agent !== undefined
        ? this.ctx.workingDirectory.get(agent.session)
        : workingDirectoryFrom(options.messages) ?? process.cwd()
      const live = await this.hub.acquire(options.sessionId ?? `adhoc:${latest.id}`, cwd)
      this.live = live
      live.run = this
      live.lastActivity = Date.now()
      const blocks = await promptBlocks(latest, ref => this.readImage(ref, options.signal))
      const priorTurns = humans.length - 1
      if (live.processedTurns !== priorTurns) {
        const earlier = transcript(options.messages, latest.id)
        if (earlier !== '') blocks.unshift({ type: 'text', text: earlier })
        live.processedTurns = priorTurns
      } else if (live.lastPromptMessageId === latest.id) {
        blocks.unshift({ type: 'text', text: followUpText(options.messages, latest.id) })
        this.reasoning('[follow-up step for a message the agent already answered]\n')
      }
      live.lastPromptMessageId = latest.id
      this.connectSignal(live)
      void this.drive(live, variant, blocks, () => { live.processedTurns = priorTurns + 1 })
      return { kind: 'chunks' }
    } catch (error) {
      if (this.live !== undefined) this.live.run = undefined
      throw error
    }
  }

  /** Auxiliary purposes (compaction and the like) run as one text prompt in a throwaway session. */
  async startOneShot(variant) {
    const live = await this.hub.acquire(`oneshot:${randomUUID()}`, workingDirectoryFrom(this.options.messages) ?? process.cwd())
    this.live = live
    live.run = this
    this.reasoning(`[one-shot request: ${this.options.purpose}]\n`)
    this.connectSignal(live)
    void this.drive(live, variant, [{ type: 'text', text: oneShotText(this.options) }], undefined, { permissions: 'reject', closeAfter: true })
    return { kind: 'chunks' }
  }

  connectSignal(live) {
    if (this.signal === undefined) return
    this.signal.addEventListener('abort', () => {
      if (live.sessionId !== undefined) live.conn?.notify('session/cancel', { sessionId: live.sessionId })
    }, { once: true })
  }

  /** Select the model, send the prompt, and settle the queue when the remote turn ends. */
  async drive(live, variant, blocks, commit, overrides = {}) {
    this.overrides = overrides
    try {
      await this.selectModel(live, variant)
      const result = await live.conn.request('session/prompt', { sessionId: live.sessionId, prompt: blocks }, this.signal)
      if (result?.stopReason === 'end_turn' || result?.stopReason === 'max_tokens' || result?.stopReason === 'refusal') commit?.()
      this.push({ type: 'end', outcome: settle(result) })
    } catch (error) {
      const failure = failureOf(error)
      this.push({
        type: 'end',
        outcome: this.signal?.aborted === true
          ? { kind: 'settled', reason: { kind: 'aborted', failure } }
          : { kind: 'settled', reason: { kind: 'error', failure } },
      })
    } finally {
      live.run = undefined
      live.lastActivity = Date.now()
      if (overrides.closeAfter === true) void live.close()
    }
  }

  /**
   * Select the model. The list a session advertises varies between process
   * starts, so an unknown model gets one fresh session before the turn fails.
   */
  async selectModel(live, variant) {
    const set = () => live.conn.request('session/set_model', { sessionId: live.sessionId, modelId: variant }, this.signal)
    try {
      await set()
      return
    } catch (error) {
      if (!/unknown model/i.test(error?.message ?? '')) throw error
    }
    this.reasoning(`[model "${variant}" was not offered by this Antigravity session; starting a new one]\n`)
    await live.restart()
    try {
      await set()
    } catch {
      const offered = (live.models ?? []).map(model => model.modelId).join(', ')
      throw new RouteError('UNKNOWN_MODEL', `model "${variant}" is not offered by Antigravity right now${offered !== '' ? `; offered: ${offered}` : ''}`)
    }
  }

  async readImage(ref, signal) {
    const attachments = this.ctx.get('attachments')
    if (attachments === undefined) return undefined
    return attachments.readImage(ref, signal)
  }

  async onUpdate(update) {
    switch (update.sessionUpdate) {
      case 'agent_thought_chunk':
        this.reasoning(update.content?.text ?? '')
        break
      case 'agent_message_chunk':
        this.text(update.content?.text ?? '')
        break
      case 'tool_call':
        this.reasoning(`▶ ${toolLabel(update, true)}\n`)
        break
      case 'tool_call_update':
        if (update.status === 'completed') this.reasoning(`✔ ${toolLabel(update, false)}\n`)
        else if (update.status === 'failed') this.reasoning(`✘ ${toolLabel(update, false)}\n`)
        break
      case 'plan':
        this.reasoning(planText(update.content))
        break
      default:
        break
    }
  }

  /** Answer `session/request_permission` under the configured policy. */
  async decidePermission(params) {
    const call = params.toolCall ?? {}
    const choices = Array.isArray(params.options) ? params.options : []
    const pick = kinds => choices.find(option => kinds.includes(option.kind))?.optionId
    const label = call.title ?? call.name ?? 'tool'
    let mode = this.overrides?.permissions ?? this.hub.settings.permissions
    if (mode === 'auto') {
      const approval = this.ctx.get('approval')
      const agent = this.agent()
      const policy = approval !== undefined && agent !== undefined ? approval.overrideOf(agent.session) ?? 'ask' : 'ask'
      mode = policy === 'never' ? 'allow' : 'ask'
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
      optionId = decision === 'allowed-once' ? pick(['allow_once', 'allow_always']) : pick(['reject_once', 'reject_always'])
    }
    this.reasoning(`[permission] ${label}: ${decision}\n`)
    if (optionId === undefined) return { outcome: { outcome: 'cancelled' } }
    return { outcome: { outcome: 'selected', optionId } }
  }

  /** One-shot approval question through the harness approval seam; fail closed without an answerer. */
  async askHuman(call, label) {
    const approval = this.ctx.get('approval')
    const agent = this.agent()
    if (approval === undefined || agent === undefined) return 'unavailable: no approval service or live agent'
    const args = call.rawInput ?? call.args
    const question = `${label}${call.kind !== undefined ? ` (${call.kind})` : ''}${args === undefined ? '' : `: ${summarizeArgs(args)}`}`
    try {
      return await approval.request({
        agent,
        toolName: `antigravity:${call.name ?? call.kind ?? 'tool'}`,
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
    return id !== undefined ? this.ctx.agents.get(id) : undefined
  }

  fail(error) {
    this.push({ type: 'end', outcome: { kind: 'settled', reason: { kind: 'error', failure: failureOf(error) } } })
  }

  delta(kind, text) {
    if (text === '') return
    let block = this.open.get(kind)
    if (block === undefined) {
      block = { kind, index: this.blocks.length, text: '', closed: false }
      this.blocks.push(block)
      this.open.set(kind, block)
      this.push({ type: 'chunk', chunk: { type: 'block-start', index: block.index, blockType: kind } })
    }
    block.text += text
    this.push({ type: 'chunk', chunk: { type: `${kind === 'reasoning' ? 'reasoning' : 'text'}-delta`, index: block.index, text } })
  }

  reasoning(text) {
    this.delta('reasoning', text)
  }

  text(text) {
    this.delta('text', text)
  }
}

/** One trace line for a remote tool call; arguments ride only on the opening line. */
function toolLabel(update, withArgs) {
  const title = update.title ?? update.name ?? 'tool'
  const args = update.rawInput ?? update.args
  return withArgs && args !== undefined ? `${title} ${summarizeArgs(args)}` : title
}

/** Plan entries as an indented checklist, when the agent publishes a plan. */
function planText(content) {
  if (!Array.isArray(content)) return ''
  const lines = content
    .filter(entry => entry !== null && typeof entry === 'object')
    .map(entry => `  - [${entry.status ?? 'pending'}] ${entry.priority !== undefined ? `(${entry.priority}) ` : ''}${entry.content ?? ''}`)
  return lines.length === 0 ? '' : `[plan]\n${lines.join('\n')}\n`
}

/** Map the remote stop reason and usage into the queue's terminal outcome. */
function settle(result) {
  const usage = toUsage(result?.usage)
  switch (result?.stopReason) {
    case 'end_turn':
    case 'refusal':
      return { kind: 'settled', reason: { kind: 'stop' }, usage }
    case 'max_tokens':
      return { kind: 'settled', reason: { kind: 'max-tokens' }, usage }
    case 'cancelled':
      return { kind: 'settled', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'antigravity: the turn was cancelled' } }, usage }
    default:
      return {
        kind: 'settled',
        reason: { kind: 'error', failure: { code: 'UNKNOWN', message: `antigravity: the turn ended with stop reason "${result?.stopReason ?? 'none'}"` } },
        usage,
      }
  }
}

function toUsage(usage) {
  if (usage === null || typeof usage !== 'object') return undefined
  const count = value => (Number.isFinite(value) && value >= 0 ? value : undefined)
  const mapped = {
    inputTokens: count(usage.inputTokens) ?? 0,
    outputTokens: count(usage.outputTokens) ?? 0,
    cacheReadTokens: count(usage.cachedReadTokens),
    cacheWriteTokens: count(usage.cachedWriteTokens),
    reasoningTokens: count(usage.thoughtTokens),
    totalTokens: count(usage.totalTokens),
  }
  return Object.fromEntries(Object.entries(mapped).filter(([, value]) => value !== undefined))
}

/** The exact Antigravity id for a harness model id and effort. */
function resolveVariant(catalog, model, effort) {
  const entry = findModel(catalog, model)
  if (entry === undefined) {
    // Unlisted id: pass it through, applying a known effort level as the Antigravity suffix.
    return effort !== undefined && EFFORTS.includes(String(effort)) ? `${model}-${effort}` : model
  }
  try {
    return variantId(entry, effort)
  } catch (error) {
    throw new RouteError('UNSUPPORTED_REASONING_EFFORT', error.message)
  }
}

/** Turn any thrown value into an `LlmFailure`. */
function failureOf(error) {
  if (error instanceof RouteError) return { code: error.code, message: `antigravity: ${error.message}` }
  if (error?.name === 'AbortError') return { code: 'ABORTED', message: `antigravity: ${error.message}` }
  if (error instanceof AcpRpcError) return classifyRpc(error)
  if (error instanceof AcpExitError) return { code: 'TRANSPORT', message: error.message }
  return { code: 'TRANSPORT', message: `antigravity: ${error?.message ?? String(error)}` }
}

/** Stable codes for JSON-RPC failures, read from the message because ACP carries no typed details. */
function classifyRpc(error) {
  const text = `${error.message} ${JSON.stringify(error.details ?? '')}`.toLowerCase()
  const message = `antigravity: ${error.message}`
  if (error.rpcCode === -32602 || /unknown model/.test(text)) return { code: 'UNKNOWN_MODEL', message }
  if (/-32000|sign in|login|auth|credential|unauthenticated/.test(text)) {
    return { code: 'ACCOUNT_SIGN_IN_REQUIRED', message: `${message} Sign in with \`agy acp --login\` or open Antigravity.` }
  }
  if (/quota|exhausted/.test(text)) return { code: 'QUOTA', message }
  if (/rate|too many requests/.test(text)) return { code: 'RATE_LIMIT', message }
  return { code: 'TRANSPORT', message }
}

function normalizeConfig(config) {
  const settings = { ...DEFAULTS }
  if (config.args !== undefined) {
    if (!Array.isArray(config.args) || !config.args.every(arg => typeof arg === 'string')) {
      throw new Error('llm-antigravity: args must be an array of strings')
    }
    settings.args = [...config.args]
  }
  if (config.permissions !== undefined) {
    if (!PERMISSIONS.includes(config.permissions)) {
      throw new Error(`llm-antigravity: permissions must be one of ${PERMISSIONS.join(', ')}`)
    }
    settings.permissions = config.permissions
  }
  if (config.idleTimeoutMs !== undefined) {
    if (!Number.isSafeInteger(config.idleTimeoutMs) || config.idleTimeoutMs < REAP_INTERVAL_MS) {
      throw new Error(`llm-antigravity: idleTimeoutMs must be an integer of at least ${REAP_INTERVAL_MS}`)
    }
    settings.idleTimeoutMs = config.idleTimeoutMs
  }
  if (config.includeClaude !== undefined) {
    if (typeof config.includeClaude !== 'boolean') throw new Error('llm-antigravity: includeClaude must be a boolean')
    settings.includeClaude = config.includeClaude
  }
  if (config.graceMs !== undefined) {
    if (!Number.isSafeInteger(config.graceMs) || config.graceMs < 100 || config.graceMs > 60_000) {
      throw new Error('llm-antigravity: graceMs must be an integer from 100 to 60000')
    }
    settings.graceMs = config.graceMs
  }
  if (config.command !== undefined) {
    if (typeof config.command !== 'string' || config.command.trim() === '') {
      throw new Error('llm-antigravity: command must be a non-empty path')
    }
    settings.command = config.command
  }
  return settings
}

/** `AGY_BIN`, then the standard Antigravity CLI location, then `PATH`. */
function defaultCommand() {
  if (typeof process.env.AGY_BIN === 'string' && process.env.AGY_BIN !== '') return process.env.AGY_BIN
  if (process.platform !== 'win32' && process.env.HOME) {
    const standard = `${process.env.HOME}/.local/bin/agy`
    if (existsSync(standard)) return standard
  }
  return 'agy'
}
