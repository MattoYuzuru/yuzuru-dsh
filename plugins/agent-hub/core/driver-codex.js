/**
 * OpenAI Codex CLI driver (`codex app-server --stdio`) for Agent Hub.
 *
 * Uses the official Codex app-server JSON-RPC 2.0 protocol (`initialize` ->
 * `initialized` -> `thread/start` -> `turn/start` -> `turn/completed`):
 *   - Main Orchestrator: in-memory ephemeral app-server thread per Harness session in `cwd`
 *     (never persisted to `~/.codex` so DSH chats do not leak into Codex / ChatGPT apps),
 *     per-session turn serialization lock, crash recovery without conversation amnesia,
 *     multimodal image attachments (`localImage` / `image` data URI), sandbox-aware
 *     security mapping, interactive `ctx.approval.request()` bridging, rich
 *     `commandExecution`/`fileChange`/`webSearch`/`mcpToolCall` traces, and
 *     item-aware `agentMessage` buffering (one text block per Codex item, no
 *     interleaving of concurrent items) and per-turn token accounting via
 *     thread-total usage diffs (cached/reasoning included).
 *   - Subagent: ephemeral one-shot thread per activation with zero-leak teardown
 *     and never-rejecting settlement.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonRpcClosedError, JsonRpcExitError, JsonRpcStdioConnection } from './protocol-acp.js'
import { readCollectedStderr } from './stdio-transport.js'
import { StreamBlockWriter } from './stream-blocks.js'
import { disarmGoalRound, readGoalStep, validateGoalResult, verifyGoalPtcWrapup } from './goal-bridge.js'
import {
  EXIT_PLAN, PLAN_OUTPUT_SCHEMA, activeStepKey, codexStructuredOutput, externalFollowUp,
  planAvailability, planPrompt, planReviewResult, planTransport, readModeStep, readPlanResult,
  readStructuredResult, reviewContinuation, routeCapabilities, unsupportedPlanRoute,
} from './mode-bridge.js'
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
import { makePtcCall, ptcSessionReady } from './ptc-bridge.js'
import { resolveCodexBinary } from './schema.js'
import { buildCodexCatalog, buildStaticCatalog, catalogSignature, toModelInfo, toResolvedModelInfo } from './catalog.js'
import {
  continuationContext,
  humanMessages,
  routeUiGuidance,
  loadImageAttachment,
  oneShotText,
  plainText,
  subagentPromptText,
  transcript,
  workingDirectoryFrom,
} from './prompt.js'

const STDERR_TAIL_BYTES = 16 * 1024
const REAP_INTERVAL_MS = 60_000
const CATALOG_REFRESH_MS = 10 * 60_000
const CATALOG_TIMEOUT_MS = 10_000
const FAILURE_BACKOFF_MS = 30_000
const MAX_MODEL_PAGES = 10
/** Buffer key for `item/agentMessage/delta` notifications without an itemId (older Codex builds). */
const ANON_TEXT_ITEM = ''

function makeSecuritySpec({ approvalPolicy, sandbox, approvalsReviewer, bypass = false }) {
  const params = { approvalPolicy, sandbox }
  if (approvalsReviewer) params.approvalsReviewer = approvalsReviewer
  return {
    ...params,
    bypass,
    key: `${approvalPolicy}|${sandbox}|${approvalsReviewer ?? ''}|${bypass ? '1' : '0'}`,
  }
}

function sameGoalAdmission(before, after) {
  return before?.agent === after?.agent && before?.automatic === after?.automatic && before?.triggerId === after?.triggerId
    && before?.skipAutomaticRound === after?.skipAutomaticRound && before?.terminalWrapup === after?.terminalWrapup
    && before?.goal?.id === after?.goal?.id
    && before?.goal?.revision === after?.goal?.revision && before?.goal?.phase === after?.goal?.phase
    && before?.goal?.activation === after?.goal?.activation && before?.goal?.roundsStarted === after?.goal?.roundsStarted
}

export class CodexDriver {
  constructor(ctx, config, options = {}) {
    this.ctx = ctx
    this.config = config
    this.onCatalogUpdate = options.onCatalogUpdate
    this.catalog = options.initialCatalog ?? buildStaticCatalog(config)
    this.sessions = new Map()
    this.activeSubagents = new Set()
    this.activeHandles = new Set()
    this.disposeAbort = new AbortController()
    this.disposed = false
    this.refreshing = undefined
    this.lastRefresh = options.initialCatalogUpdatedAt ?? 0
    this.lastAttempt = 0
    this.catalogSource = options.initialCatalog ? 'cache' : 'fallback'
    this.heartbeatThresholdMs = Number.isFinite(options.heartbeatThresholdMs) && options.heartbeatThresholdMs > 0
      ? options.heartbeatThresholdMs
      : 15_000
    this.heartbeatIntervalMs = Number.isFinite(options.heartbeatIntervalMs) && options.heartbeatIntervalMs > 0
      ? options.heartbeatIntervalMs
      : 5_000
    this.rolloutRecoveryTimeoutMs = Number.isFinite(options.rolloutRecoveryTimeoutMs) && options.rolloutRecoveryTimeoutMs >= 0
      ? options.rolloutRecoveryTimeoutMs
      : 200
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
    live.interruptActiveTurn()
    void live.close({ reason: 'agent-disposed' })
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
    if (this.activeSubagents.size > 0) return true
    for (const live of this.sessions.values()) {
      if (live.busy) return true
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

  capabilities() {
    return routeCapabilities('codex', this.appServerStructuredOutput === true)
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

    if (this.config.commandMode === 'auto' && !this.hasActiveWork()) {
      this.config.command = resolveCodexBinary()
    }
    this.lastAttempt = now
    this.refreshing = (async () => {
      let conn
      const reqSignal = combineSignals(signal, this.disposeAbort.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS))
      try {
        if (reqSignal?.aborted) return false
        const env = await this.resolveChildEnv()
        if (reqSignal?.aborted) return false
        const handle = await this.spawnServer(tmpdir(), env)
        if (reqSignal?.aborted) {
          try { handle.terminate?.() } catch {}
          await handle.waitForExit?.(AbortSignal.timeout(2_000)).catch(() => false)
          return false
        }
        conn = new JsonRpcStdioConnection(handle, {
          prefix: this.config.id,
          onNotification: () => {},
          onServerRequest: () => ({}),
        })
        const handshake = await conn.request('initialize', {
          clientInfo: { name: 'deepseek-harness-agent-hub', title: 'DeepSeek Harness Agent Hub', version: '0.3.3' },
          capabilities: { experimentalApi: false, requestAttestation: false },
        }, reqSignal)
        this.appServerStructuredOutput = codexStructuredOutput(handshake?.userAgent)
        conn.notify('initialized')

        const collected = []
        let cursor
        for (let page = 0; page < MAX_MODEL_PAGES; page++) {
          const params = cursor ? { cursor } : {}
          const resp = await conn.request('model/list', params, reqSignal)
          if (Array.isArray(resp?.data)) collected.push(...resp.data)
          cursor = typeof resp?.nextCursor === 'string' && resp.nextCursor !== '' ? resp.nextCursor : undefined
          if (!cursor) break
        }

        if (collected.length > 0) {
          const contextMap = readCodexContextWindows(env)
          const next = buildCodexCatalog(this.config, collected, contextMap)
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
        if (conn) await conn.close({ reason: 'catalog-done' }).catch(() => {})
      }
    })().finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  async probe(signal) {
    const started = Date.now()
    if (!this.config.command) {
      return { ok: false, status: 'invalid-config', message: 'No Codex binary configured', latencyMs: 0 }
    }
    const statusArgs = this.config.statusArgs.length > 0 ? this.config.statusArgs : ['login', 'status']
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
        collectStream(handle.stdout),
        handle.done,
      ])
      if (reqSignal?.aborted) {
        return { ok: false, status: 'error', message: 'Probe cancelled or timed out', latencyMs: Date.now() - started }
      }
      const stderr = readCollectedStderr(handle, outcome)
      const combined = `${stdout}\n${stderr}`.trim()
      if (outcome?.exitCode === 0 && !/not logged in|logged out/i.test(combined)) {
        await this.refreshCatalog({ force: true, signal }).catch(() => {})
        return {
          ok: true,
          status: 'connected',
          message: combined.slice(0, 180) || 'Codex CLI authenticated',
          models: this.catalog.models.map(m => m.id),
          latencyMs: Date.now() - started,
        }
      }
      return {
        ok: false,
        status: 'auth-required',
        message: combined.slice(0, 220) || 'Codex CLI is not signed in. Click Sign in or run `codex login`.',
        latencyMs: Date.now() - started,
      }
    } catch (error) {
      const missing = error?.code === 'SUBPROCESS_SPAWN_NOT_FOUND' || error?.code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND'
      return {
        ok: false,
        status: missing ? 'cli-missing' : 'error',
        message: missing ? `Codex CLI not found at "${this.config.command}"` : String(error?.message ?? error),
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

  async spawnServer(cwd, resolvedEnv) {
    const args = this.config.args.length > 0 ? this.config.args : ['app-server', '--stdio']
    const env = resolvedEnv ?? await this.resolveChildEnv()
    return this.ctx.subprocess.spawn({
      argv: [this.config.command, ...args],
      cwd,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: STDERR_TAIL_BYTES } },
      graceMs: this.config.graceMs,
    })
  }

  getOrCreateSession(key, cwd, model, security, isOneShot = false) {
    if (isOneShot) {
      return new LiveCodexThread(this, key, cwd, model, security)
    }
    let live = this.sessions.get(key)
    if (!live) {
      live = new LiveCodexThread(this, key, cwd, model, security)
      this.sessions.set(key, live)
    }
    return live
  }

  async buildCodexTurnInput(prefixParts, latestMessage, signal) {
    const input = []
    const prefix = prefixParts.filter(Boolean).join('\n\n')
    const content = latestMessage?.content
    if (typeof content === 'string') {
      const combined = prefix ? `${prefix}\n\n${content}` : content
      input.push({ type: 'text', text: combined, text_elements: [] })
      return input
    }

    const textParts = []
    if (prefix) textParts.push(prefix)
    const imageItems = []

    for (const part of Array.isArray(content) ? content : []) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') {
        textParts.push(part.text)
      } else if (part?.type === 'image') {
        const img = await loadImageAttachment(this.ctx, part, signal)
        if (!img) {
          textParts.push(`[attached image: ${part.attachment?.name ?? 'image'}]`)
        } else if (img.offloaded) {
          textParts.push(`[image omitted: ${img.name}]`)
        } else if (img.hostPath && existsSync(img.hostPath)) {
          imageItems.push({ type: 'localImage', path: img.hostPath })
        } else if (img.base64) {
          imageItems.push({ type: 'image', url: `data:${img.mediaType};base64,${img.base64}` })
        } else {
          textParts.push(`[attached image: ${img.name}]`)
        }
      }
    }

    const combinedText = textParts.join('\n\n')
    if (combinedText !== '' || imageItems.length === 0) {
      input.push({ type: 'text', text: combinedText, text_elements: [] })
    }
    for (const item of imageItems) input.push(item)
    return input
  }

  async *stream(options, delegationPreamble = '') {
    const queue = []
    let waiter
    const streamAbort = new AbortController()
    const turnSignal = combineSignals(options.signal, streamAbort.signal)
    let streamCompleted = false
    let streamEnded = false

    const push = (item) => {
      if (waiter) { const w = waiter; waiter = undefined; w.resolve(item) }
      else queue.push(item)
    }
    const next = () => queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = { resolve: r } })

    const writer = new StreamBlockWriter(chunk => push({ type: 'chunk', chunk }))
    const emitEnd = (outcome) => {
      if (streamEnded) return
      streamEnded = true
      writer.closeAll()
      push({ type: 'end', outcome })
    }

    const drivePromise = (async () => {
      let live
      let releaseTurn
      let outputSchema
      let goal
      const isOneShot = options.purpose !== undefined
      try {
        if (turnSignal?.aborted) {
          const err = new Error('cancelled')
          err.name = 'AbortError'
          throw err
        }

        const cwd = isOneShot
          ? (workingDirectoryFrom(options.messages) ?? process.cwd())
          : resolveSessionCwd(this.ctx, options.sessionId, options.messages)

        const mode = readModeStep(this.ctx, options)
        goal = readGoalStep(this.ctx, options)
        const reviews = isOneShot ? undefined : await planReviewResult(mode, options.messages)
        const review = reviewContinuation(mode, reviews)
        const stop = (text, usage) => {
          if (text && !streamEnded) writer.text(text)
          emitEnd({ reason: { kind: 'stop' }, usage })
        }
        if (goal?.skipAutomaticRound || (goal?.ptcWrapup && !await verifyGoalPtcWrapup(this.ctx, options, goal))) return stop()
        const unsupportedGoal = () => {
          disarmGoalRound(this.ctx, options, goal)
          return stop('Автоматическое продолжение цели приостановлено. Для этого шага нужен маршрут с доступом к инструментам цели DSH.')
        }
        if (goal?.automatic && goal.triggerId && (mode.planning || goal.unsupportedAutomaticRound)) return unsupportedGoal()
        if (review.stop) return stop(review.stop)
        const transport = mode.planning ? planTransport(this.ctx, mode, options) : undefined
        if (mode.planning) {
          const unavailable = planAvailability(mode, options, transport)
          if (unavailable) return stop(unavailable)
          if (transport === 'ptc' && !await ptcSessionReady(this.ctx, mode.agent)) {
            return stop('DSH не может безопасно открыть ревью из текущего состояния run_code. Откройте новую сессию или используйте `/plan off`.')
          }
        }

        const goalWrapup = goal?.terminalWrapup === true
        const security = this.resolveThreadSecurity(options, isOneShot || mode.planning || goalWrapup)
        if (mode.planning) security.key += '|plan'
        if (goalWrapup) security.key += '|goal-wrapup'
        const sessionKey = isOneShot ? `oneshot:${randomUUID()}` : (options.sessionId ?? `adhoc:${randomUUID()}`)
        const chosenModel = options.model && options.model !== 'default'
          ? options.model
          : (this.config.defaultModel || this.catalog.models[0]?.id)
        const effort = options.reasoningEffort !== undefined && String(options.reasoningEffort).toLowerCase() !== 'off'
          ? String(options.reasoningEffort).toLowerCase()
          : undefined
        const checkpoint = isOneShot ? undefined : options.messages?.findLast(message => message.source?.kind === 'compact-checkpoint')
        const uiGuidance = !isOneShot && !mode.planning ? routeUiGuidance(this.config, this.ctx) : undefined
        const liveStepKey = activeStepKey(mode)
        live = this.getOrCreateSession(sessionKey, cwd, chosenModel, security, isOneShot)
        releaseTurn = await live.acquireTurn(turnSignal)
        // A checkpoint rebuilds the remote thread, not the DSH input. Remember
        // its committed identity under the turn lock, before ensure resets it.
        const previousInputId = live.lastPromptMessageId
        await live.ensure({ cwd, model: chosenModel, security, signal: turnSignal, contextKey: JSON.stringify([checkpoint?.id, uiGuidance]) })
        const freshMode = readModeStep(this.ctx, options)
        if (mode.active !== freshMode.active || mode.pending !== freshMode.pending || mode.planning !== freshMode.planning
          || liveStepKey !== activeStepKey(freshMode)) {
          return stop('Состояние режима DSH изменилось. Отправьте новый запрос, чтобы продолжить.')
        }
        const freshGoal = readGoalStep(this.ctx, options)
        if (!sameGoalAdmission(goal, freshGoal)) return stop(goal?.automatic ? undefined : 'Состояние цели DSH изменилось. Отправьте новый запрос, чтобы продолжить.')
        goal = freshGoal
        if (mode.planning && !live.structuredOutput) return stop(unsupportedPlanRoute())
        if (goal?.automatic && goal.triggerId && !live.structuredOutput) return unsupportedGoal()
        const goalUsesPtc = Boolean(goal?.outputSchema && (goal.ptcGet || goal.ptcUpdate))
        const goalPtcUnavailable = goalUsesPtc && !await ptcSessionReady(this.ctx, goal.agent)
        if (goalPtcUnavailable && goal.automatic) return unsupportedGoal()
        const repeatStep = liveStepKey !== undefined && liveStepKey === live.lastBridgedStep
        if (repeatStep && (mode.planning || reviews || goal)) return stop()
        outputSchema = mode.planning ? PLAN_OUTPUT_SCHEMA : live.structuredOutput && !goalPtcUnavailable ? goal?.outputSchema : undefined

        let turnInput
        let commitTurn
        if (isOneShot) {
          turnInput = [{ type: 'text', text: oneShotText(options), text_elements: [] }]
        } else {
          const humans = humanMessages(options.messages)
          const latest = humans.at(-1)
          if (!latest && !checkpoint) throw Object.assign(new Error('no user message to forward'), { code: 'INVALID_REQUEST' })
          const priorTurns = Math.max(0, humans.length - 1)
          const priorInputRetained = humans.findIndex(message => message.id === live.lastPromptMessageId)
          const isSameMessageReentry = latest?.id !== undefined && latest.id === live.lastPromptMessageId
          const reviewAssistantIndex = review.prompt ? options.messages.findLastIndex(message => message.role === 'assistant') : -1
          const reviewingEarlierPrompt = latest && reviewAssistantIndex > options.messages.indexOf(latest)
          const freshThread = live.processedTurns === 0 || (live.lastPromptMessageId !== undefined && priorInputRetained < 0)
          const restored = freshThread && latest?.id !== undefined && latest.id === previousInputId && !reviewingEarlierPrompt && !goalWrapup
            ? continuationContext(latest) : undefined
          const prefixParts = []
          if (restored) {
            if (checkpoint) prefixParts.push(`Conversation checkpoint:\n${plainText(checkpoint.content).slice(0, 12_000)}`)
            prefixParts.push(restored.text)
          } else if (freshThread) {
            const earlier = transcript(options.messages, latest?.id)
            if (earlier) prefixParts.push(earlier)
            // Compaction can preserve an older prompt before its new checkpoint.
            if (checkpoint && latest && options.messages.indexOf(checkpoint) > options.messages.indexOf(latest)) {
              prefixParts.push(`Conversation checkpoint:\n${plainText(checkpoint.content).slice(0, 12_000)}`)
            }
          } else if (priorInputRetained >= 0) {
            const priorMessageIndex = options.messages.indexOf(humans[priorInputRetained])
            const between = options.messages.slice(priorMessageIndex + 1, options.messages.indexOf(latest))
            const otherRoute = between.some(message => message.role === 'assistant' && message.source?.provider
              && message.source.provider !== this.config.id)
            if (otherRoute || priorInputRetained < priorTurns - 1) {
              const missed = transcript(between.filter(message => message.role !== 'assistant' || message.source?.provider !== this.config.id))
              if (missed) prefixParts.push(missed)
            }
          }
          if (reviewingEarlierPrompt && !isSameMessageReentry) {
            const original = plainText(latest.content).slice(0, 8_000).trim()
            if (original) prefixParts.push(`Original user request before review (context):\n${original}`)
          }
          if (priorTurns === 0 && freshThread && !mode.planning && !goalWrapup && delegationPreamble) prefixParts.push(delegationPreamble)
          if (mode.planning) prefixParts.push(planPrompt(options))
          else if (mode.hasPlanStatus && mode.active === false && !review.prompt) prefixParts.push('DSH plan mode is inactive.')
          if (review.prompt) prefixParts.push(review.prompt)
          if (!mode.planning && goal && !goalWrapup) {
            if (live.structuredOutput && !goalPtcUnavailable && goal.prompt) prefixParts.push(goal.prompt)
            else if (goal.contextPrompt) prefixParts.push(goal.contextPrompt)
          }
          if (uiGuidance) prefixParts.push(uiGuidance)
          const followUp = await externalFollowUp(mode, options.messages, latest, reviews?.resultId, live.lastInputContextId)
          if (followUp.text) prefixParts.push(followUp.text)
          if (goalWrapup) prefixParts.push(goal.prompt)
          else if (isSameMessageReentry || restored || reviewingEarlierPrompt || !latest) prefixParts.push('Continue the current DSH request.')
          const messageToSend = isSameMessageReentry || goalWrapup ? undefined : reviewingEarlierPrompt
            ? { content: Array.isArray(latest.content) ? latest.content.filter(block => block.type === 'image') : [] }
            : restored?.images ?? latest
          turnInput = await this.buildCodexTurnInput(prefixParts, messageToSend, turnSignal)
          commitTurn = () => {
            live.lastPromptMessageId = latest?.id
            live.lastInputContextId = followUp.lastId
            live.processedTurns = humans.length || 1
          }
        }

        const askApproval = !isOneShot && security.approvalPolicy === 'on-request' && !security.bypass
          ? (summary, toolKind) => this.askHumanApproval(options.sessionId, toolKind, summary, turnSignal)
          : undefined

        const currentMode = readModeStep(this.ctx, options)
        if (currentMode.active !== mode.active || currentMode.pending !== mode.pending
          || currentMode.planning !== mode.planning || activeStepKey(currentMode) !== liveStepKey) {
          return stop('Состояние режима DSH изменилось. Отправьте новый запрос, чтобы продолжить.')
        }
        if (!sameGoalAdmission(goal, readGoalStep(this.ctx, options))) return stop()
        turnSignal?.throwIfAborted()
        let activeTextItemKey
        const outcome = await live.runTurn(turnInput, {
          signal: turnSignal,
          model: chosenModel,
          effort,
          askApproval,
          outputSchema,
          onReasoning: text => { if (!streamEnded) writer.thought(text) },
          onTrace: line => { if (!streamEnded) writer.traceLine(line) },
          onText: outputSchema ? undefined : (delta, itemKey) => {
            if (streamEnded || !delta) return
            if (activeTextItemKey !== undefined && activeTextItemKey !== itemKey) {
              writer.closeActive()
            }
            activeTextItemKey = itemKey
            writer.text(delta)
          },
        })

        if (outcome.status === 'completed' && !turnSignal?.aborted) {
          commitTurn?.()
          if (liveStepKey !== undefined && (outputSchema || reviews || goal)) live.lastBridgedStep = liveStepKey
          if (!outputSchema) {
            if (outcome.finalText && !writer.hasText) writer.text(outcome.finalText)
            return stop(undefined, outcome.usage)
          }
          const value = readStructuredResult(outcome.structuredText)
          let call
          if (mode.planning) {
            const result = readPlanResult(value)
            if (result?.text) return stop(result.text, outcome.usage)
            if (result?.plan) {
              if (transport === 'ptc' && !await ptcSessionReady(this.ctx, mode.agent)) return stop('Состояние run_code изменилось до ревью плана.')
              const current = readModeStep(this.ctx, options)
              const currentTransport = planTransport(this.ctx, current, options)
              const unavailable = planAvailability(current, options, currentTransport)
              if (unavailable || transport !== currentTransport || liveStepKey !== activeStepKey(current) || current.agent !== mode.agent) {
                return stop(unavailable || 'Шаг DSH изменился до отправки плана на ревью.', outcome.usage)
              }
              const args = { plan: result.plan }
              call = transport === 'ptc' ? makePtcCall(EXIT_PLAN, args) : { name: EXIT_PLAN, argumentsJson: JSON.stringify(args) }
            }
          } else {
            if (value?.kind === 'text' && typeof value.text === 'string' && value.text.trim()) return stop(value.text.trim(), outcome.usage)
            if (goalUsesPtc && !await ptcSessionReady(this.ctx, goal.agent)) {
              return goal.automatic ? unsupportedGoal() : stop('Состояние run_code изменилось до вызова инструмента цели.')
            }
            call = validateGoalResult(this.ctx, options, goal, value)
          }
          if (call) {
            turnSignal?.throwIfAborted()
            writer.emitToolCall({ id: `agent-hub-${randomUUID()}`, ...call })
            return emitEnd({ reason: { kind: 'tool-calls' }, usage: outcome.usage })
          }
          if (goal?.automatic && goal.triggerId) disarmGoalRound(this.ctx, options, goal)
          return stop(mode.planning
            ? 'Codex не вернул корректный план или уточнение. Запросите новую версию или используйте `/plan off`.'
            : 'Codex не вернул корректный результат для цели DSH.', outcome.usage)
        } else if (turnSignal?.aborted || outcome.status === 'interrupted') {
          emitEnd({ reason: { kind: 'aborted', failure: { code: 'ABORTED', message: `${this.config.id}: cancelled` } }, usage: outcome.usage })
        } else {
          emitEnd({ reason: { kind: 'error', failure: classifyCodexError(this.config.id, outcome.errorMessage || `status: ${outcome.status}`) }, usage: outcome.usage })
        }
      } catch (error) {
        if (outputSchema && error?.method === 'turn/start' && error.rpcCode === -32602 && !turnSignal?.aborted) {
          if (goal?.automatic && goal.triggerId) disarmGoalRound(this.ctx, options, goal)
          if (!streamEnded) {
            writer.text(outputSchema === PLAN_OUTPUT_SCHEMA
              ? 'Codex отклонил структурированный формат. Для планирования выберите совместимый маршрут или используйте `/plan off`.'
              : 'Codex отклонил структурированный формат для цели. Выберите совместимый маршрут с инструментами целей DSH.')
          }
          emitEnd({ reason: { kind: 'stop' } })
          return
        }
        const failure = classifyCodexError(this.config.id, error?.message ?? String(error), error?.code)
        emitEnd({
          reason: (turnSignal?.aborted || error?.name === 'AbortError')
            ? { kind: 'aborted', failure: { code: 'ABORTED', message: failure.message } }
            : { kind: 'error', failure },
          usage: error?.partialUsage,
        })
      } finally {
        releaseTurn?.()
        if (live) {
          live.lastActivity = Date.now()
          if (isOneShot) await live.close({ reason: 'oneshot-done' })
        }
      }
    })()

    try {
      let finalOutcome
      while (true) {
        const item = await next()
        if (item.type === 'end') { finalOutcome = item.outcome; break }
        yield item.chunk
      }
      await drivePromise
      streamCompleted = true

      while (queue.length > 0) {
        const item = queue.shift()
        if (item.type === 'chunk') yield item.chunk
      }
      if (finalOutcome.usage) yield { type: 'usage', usage: finalOutcome.usage }
      yield { type: 'finish', reason: finalOutcome.reason }
    } finally {
      if (!streamCompleted) {
        if (!streamAbort.signal.aborted) {
          streamAbort.abort(new Error('stream closed early'))
        }
        await drivePromise.catch(() => {})
      }
    }
  }

  async askHumanApproval(sessionId, toolKind, reason, signal) {
    const approval = getService(this.ctx, 'approval')
    const agent = sessionId !== undefined ? getService(this.ctx, 'agents')?.get?.(sessionId) : undefined
    if (!approval || !agent) return 'unavailable'
    try {
      return await approval.request({
        agent,
        toolName: `${this.config.id}:${toolKind}`,
        reason,
        displayReason: reason,
        signal,
      })
    } catch {
      return 'unavailable'
    }
  }

  async runSubagent(request) {
    const runId = `hub-codex-${this.config.id}-${randomUUID()}`
    if (request.signal?.aborted) {
      return {
        id: runId,
        result: Promise.resolve({ output: [], stopReason: 'aborted' }),
        async dispose() {},
      }
    }

    const cwd = request.cwd || process.cwd()
    const promptText = subagentPromptText(request.prompt)
    const security = this.resolveSubagentSecurity()
    const runAc = new AbortController()
    const live = new LiveCodexThread(
      this,
      `subagent:${runId}`,
      cwd,
      this.config.defaultModel,
      security,
    )

    let cancelled = false
    let settled = false
    const itemOrder = []
    const itemTexts = new Map()
    const appendSubText = (delta, itemKey = '') => {
      if (!delta) return
      if (!itemTexts.has(itemKey)) {
        itemOrder.push(itemKey)
        itemTexts.set(itemKey, '')
      }
      itemTexts.set(itemKey, itemTexts.get(itemKey) + delta)
    }
    const joinSubText = () => itemOrder.map(k => itemTexts.get(k)).filter(Boolean).join('\n\n')

    const triggerCancel = () => {
      cancelled = true
      if (!runAc.signal.aborted) runAc.abort(new Error('subagent cancelled'))
      live.interruptActiveTurn()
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
        disposalPromise = live.close({ reason: 'subagent-disposed' }).catch(() => {})
        return disposalPromise
      },
    }
    this.activeSubagents.add(entry)

    const resultPromise = (async () => {
      let releaseTurn
      try {
        if (cancelled || runAc.signal.aborted) {
          return { output: [], stopReason: 'aborted' }
        }
        releaseTurn = await live.acquireTurn(runAc.signal)
        await live.ensure({ cwd, model: this.config.defaultModel, security, signal: runAc.signal })
        if (cancelled || runAc.signal.aborted) {
          return { output: [], stopReason: 'aborted' }
        }
        const outcome = await live.runTurn([{ type: 'text', text: promptText, text_elements: [] }], {
          signal: runAc.signal,
          onText: appendSubText,
        })
        const finalText = (joinSubText() || outcome.finalText || '').trim()
        const output = finalText ? [{ type: 'text', text: finalText }] : []
        if (cancelled || request.signal?.aborted || runAc.signal.aborted || outcome.status === 'interrupted') {
          return { output, stopReason: 'aborted' }
        }
        if (outcome.status !== 'completed') {
          return {
            output,
            stopReason: 'error',
            diagnostic: limitSubagentDiagnostic(outcome.errorMessage || `Codex turn ${outcome.status}`),
          }
        }
        return { output, stopReason: 'completed' }
      } catch (error) {
        const finalText = joinSubText().trim()
        const output = finalText ? [{ type: 'text', text: finalText }] : []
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
        releaseTurn?.()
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

  /**
   * Resolve fail-closed Codex `thread/start` `{ approvalPolicy, sandbox, approvalsReviewer?, bypass }`
   * from provider `permissions` + live DSH `(sandboxPolicy, approval)` session policy.
   */
  resolveThreadSecurity(options, isOneShot) {
    if (isOneShot) {
      return makeSecuritySpec({ approvalPolicy: 'never', sandbox: 'read-only', bypass: false })
    }
    const mode = this.config.permissions
    if (mode === 'allow') {
      return makeSecuritySpec({ approvalPolicy: 'never', sandbox: 'danger-full-access', bypass: true })
    }
    if (mode === 'reject') {
      return makeSecuritySpec({ approvalPolicy: 'never', sandbox: 'read-only', bypass: false })
    }

    const policy = resolveSessionPolicy(this.ctx, options.sessionId)
    if (mode === 'ask') {
      return makeSecuritySpec({
        approvalPolicy: 'on-request',
        sandbox: policy.sandboxMode ?? 'workspace-write',
        bypass: false,
      })
    }

    // `permissions === 'auto'`
    if (policy.isFullAccess) {
      return makeSecuritySpec({ approvalPolicy: 'never', sandbox: 'danger-full-access', bypass: true })
    }
    if (policy.sandboxMode === 'read-only') {
      return makeSecuritySpec({
        approvalPolicy: policy.approvalPolicy === 'never' ? 'never' : 'on-request',
        sandbox: 'read-only',
        bypass: false,
      })
    }
    if (policy.sandboxMode === 'workspace-write') {
      return makeSecuritySpec({
        approvalPolicy: policy.approvalPolicy === 'never' ? 'never' : 'on-request',
        sandbox: 'workspace-write',
        bypass: false,
      })
    }
    if (policy.sandboxMode === 'danger-full-access') {
      // `approvalPolicy === 'ask'` (since `never` was handled by `isFullAccess`).
      return makeSecuritySpec({
        approvalPolicy: 'on-request',
        sandbox: 'danger-full-access',
        bypass: false,
      })
    }

    // Fallback when `sandboxPolicy` service is not mounted: honor explicit `permissionMode` safely.
    if (this.config.permissionMode === 'dangerously-bypass-approvals-and-sandbox') {
      return makeSecuritySpec({ approvalPolicy: 'never', sandbox: 'danger-full-access', bypass: true })
    }
    if (this.config.permissionMode === 'approve-for-me') {
      return makeSecuritySpec({
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandbox: 'workspace-write',
        bypass: false,
      })
    }
    return makeSecuritySpec({ approvalPolicy: 'never', sandbox: 'workspace-write', bypass: false })
  }

  resolveSubagentSecurity() {
    if (this.config.subagentPermission === 'allow') {
      if (this.config.permissionMode === 'dangerously-bypass-approvals-and-sandbox') {
        return makeSecuritySpec({ approvalPolicy: 'never', sandbox: 'danger-full-access', bypass: true })
      }
      return makeSecuritySpec({ approvalPolicy: 'never', sandbox: 'workspace-write', bypass: false })
    }
    return makeSecuritySpec({ approvalPolicy: 'never', sandbox: 'read-only', bypass: false })
  }

  reapIdle() {
    for (const [key, live] of this.sessions) {
      if (!live.busy && Date.now() - live.lastActivity > this.config.idleTimeoutMs) {
        this.sessions.delete(key)
        void live.close({ reason: 'idle-reaped' })
      }
    }
  }

  async drainAndDispose({ reason = 'reload', drainTimeoutMs = 30_000 } = {}) {
    this.disposed = true
    clearInterval(this.reaper)
    this.offAgentDisposed?.()
    this.offAgentDisposed = undefined
    if (!this.disposeAbort.signal.aborted) this.disposeAbort.abort(new Error(reason))

    const activeWaits = []
    for (const [key, live] of [...this.sessions.entries()]) {
      if (!live.busy) {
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
    const handles = [...this.activeHandles]
    this.activeHandles.clear()
    for (const h of handles) {
      try { h.terminate?.() } catch {}
    }
    await Promise.allSettled([
      ...lives.map(l => l.close({ reason })),
      ...subs.map(s => s.dispose()),
    ])
  }
}

class LiveCodexThread {
  constructor(driver, key, cwd, model, security) {
    this.driver = driver
    this.key = key
    this.cwd = cwd
    this.model = model
    this.security = security
    this.conn = undefined
    this.threadId = undefined
    this.processedTurns = 0
    this.lastPromptMessageId = undefined
    this.lastInputContextId = undefined
    this.lastBridgedStep = undefined
    this.structuredOutput = false
    this.contextKey = undefined
    this.lastActivity = Date.now()
    this.busy = false
    this.turnSettled = undefined
    this.resolveTurnLock = undefined
    this.activeTurn = undefined
    this.startedItems = new Map()
    /** Latest cumulative `thread/tokenUsage/updated` total for this Codex thread. */
    this.threadUsageTotal = undefined
    /** Turn ids already completed/interrupted/aborted: their late events must not leak into a newer turn. */
    this.settledTurnIds = new Set()
  }

  markTurnSettled(turnId) {
    if (typeof turnId !== 'string' || turnId === '') return
    this.settledTurnIds.add(turnId)
    if (this.settledTurnIds.size > 16) {
      const oldest = this.settledTurnIds.values().next().value
      this.settledTurnIds.delete(oldest)
    }
  }

  /** Serialize turns on the same Codex session so concurrent requests never clobber `activeTurn` or kill an in-flight turn. */
  async acquireTurn(signal) {
    while (this.busy && this.turnSettled !== undefined) {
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
    this.busy = true
    this.lastActivity = Date.now()
    let releaseResolve
    this.turnSettled = new Promise((resolve) => { releaseResolve = resolve })
    this.resolveTurnLock = releaseResolve
    let released = false
    return () => {
      if (released) return
      released = true
      this.busy = false
      const done = this.resolveTurnLock
      this.resolveTurnLock = undefined
      this.turnSettled = undefined
      this.lastActivity = Date.now()
      done?.()
    }
  }

  async ensure({ cwd = this.cwd, model = this.model, security = this.security, signal, contextKey } = {}) {
    if (signal?.aborted) {
      const err = new Error(`${this.driver.config.id}: cancelled before startup`)
      err.name = 'AbortError'
      throw err
    }

    const needsRestart = this.conn !== undefined && (
      this.conn.draining
      || cwd !== this.cwd
      || model !== this.model
      || security?.key !== this.security?.key
      || contextKey !== this.contextKey
    )
    if (needsRestart) {
      const oldConn = this.conn
      this.conn = undefined
      this.threadId = undefined
      this.threadUsageTotal = undefined
      this.settledTurnIds.clear()
      this.processedTurns = 0
      this.lastPromptMessageId = undefined
      await oldConn.close({ reason: 'session-params-changed' }).catch(() => {})
    }

    this.cwd = cwd
    this.model = model
    this.security = security
    this.contextKey = contextKey

    if (this.conn && this.threadId) return

    let newlySpawnedConn
    try {
      const handle = await this.driver.spawnServer(this.cwd)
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
        onNotification: (method, params) => { if (this.conn === conn) this.onNotification(method, params) },
        onServerRequest: (method, params) => this.conn === conn ? this.onServerRequest(method, params) : undefined,
        onExit: (_outcome, exitError) => {
          if (this.conn !== conn) return
          const rolloutPath = this.rolloutPath
          this.conn = undefined
          this.threadId = undefined
          this.rolloutPath = undefined
          this.settledTurnIds.clear()
          // Reset turn counters so the next turn replays prior conversation transcript (no amnesia!).
          this.processedTurns = 0
          this.lastPromptMessageId = undefined
          if (this.activeTurn) {
            const turn = this.activeTurn
            this.activeTurn = undefined
            if (rolloutPath && !turn.hooks?.outputSchema) {
              applyRolloutRecovery(turn, readRolloutFileFallback(rolloutPath, turn.turnId))
            }
            flushTextItems(turn, { includeIncomplete: true })
            const partialUsage = diffThreadUsage(this.threadUsageTotal, turn.usageBaseline) ?? turn.latestUsage
            this.threadUsageTotal = undefined
            const err = exitError ?? new JsonRpcExitError(this.driver.config.id, undefined)
            if (partialUsage) err.partialUsage = partialUsage
            turn.reject(err)
          } else {
            this.threadUsageTotal = undefined
            if (!this.busy && this.driver.sessions.get(this.key) === this) {
              this.driver.sessions.delete(this.key)
            }
          }
        },
      })
      this.conn = conn
      newlySpawnedConn = conn

      const handshake = await this.conn.request('initialize', {
        clientInfo: { name: 'deepseek-harness-agent-hub', title: 'DeepSeek Harness Agent Hub', version: '0.3.3' },
        capabilities: { experimentalApi: false, requestAttestation: false },
      }, signal)
      this.structuredOutput = codexStructuredOutput(handshake?.userAgent)
      this.driver.appServerStructuredOutput = this.structuredOutput
      this.conn.notify('initialized')

      const startParams = {
        cwd: this.cwd,
        // Configurable non-ephemeral rollout recovery (defaults to false so partial
        // turns/subagents can be recovered via `thread/read` or rollout file).
        ephemeral: this.driver.config.ephemeralRollout ?? false,
        approvalPolicy: this.security.approvalPolicy,
        sandbox: this.security.sandbox,
        ...(this.security.approvalsReviewer ? { approvalsReviewer: this.security.approvalsReviewer } : {}),
        ...(this.model ? { model: this.model } : {}),
      }
      const threadResp = await this.conn.request('thread/start', startParams, signal)
      const threadId = threadResp?.thread?.id
      if (typeof threadId !== 'string' || threadId === '') {
        throw new Error(`${this.driver.config.id}: thread/start returned no thread id`)
      }
      this.threadId = threadId
      this.rolloutPath = typeof threadResp?.thread?.path === 'string' ? threadResp.thread.path : undefined
      this.threadUsageTotal = undefined
      this.settledTurnIds.clear()
      this.processedTurns = 0
      this.lastPromptMessageId = undefined
    } catch (error) {
      // Guarantee zero zombie subprocess leaks if `initialize` or `thread/start` fails/aborts/times out.
      const connToClose = newlySpawnedConn ?? (this.threadId === undefined ? this.conn : undefined)
      if (connToClose !== undefined) {
        if (this.conn === connToClose) {
          this.conn = undefined
          this.threadId = undefined
          this.threadUsageTotal = undefined
          this.settledTurnIds.clear()
          this.processedTurns = 0
          this.lastPromptMessageId = undefined
        }
        await connToClose.close({ reason: 'handshake-failed' }).catch(() => {})
      }
      if (!this.busy && this.conn === undefined) {
        this.driver.sessions.delete(this.key)
      }
      throw error
    }
  }

  interruptActiveTurn() {
    const turn = this.activeTurn
    if (this.threadId && turn?.turnId) {
      this.markTurnSettled(turn.turnId)
      this.conn?.notify('turn/interrupt', { threadId: this.threadId, turnId: turn.turnId })
    }
  }

  async runTurn(inputItems, hooks = {}) {
    let resolveTurn, rejectTurn
    const completedPromise = new Promise((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject })
    // Keep the rejection handled even if `turn/start` itself throws/aborts first.
    completedPromise.catch(() => {})
    const now = Date.now()
    const state = {
      turnId: undefined,
      finalText: '',
      latestUsage: undefined,
      // Cumulative thread usage at turn start; the turn's own consumption is the
      // diff against the total observed at turn end.
      usageBaseline: this.threadUsageTotal,
      // itemId -> { itemKey, text, emittedLen, completed, anonymous }
      textItems: new Map(),
      textOrder: [],
      structuredOpenItems: new Set(),
      pendingStructuredEvents: [],
      // Generation counter for anonymous (id-less) agentMessage items.
      anonSeq: 0,
      lastEventAt: now,
      lastHeartbeatAt: now,
      streamedReasoning: false,
      contextWarned: false,
      hooks,
      resolve: resolveTurn,
      reject: rejectTurn,
    }
    this.activeTurn = state
    this.startedItems.clear()

    const thresholdMs = this.driver.heartbeatThresholdMs
    const intervalMs = Math.min(this.driver.heartbeatIntervalMs, thresholdMs)
    const heartbeatTimer = hooks.onTrace
      ? setInterval(() => {
          if (this.activeTurn !== state || hooks.signal?.aborted) return
          const t = Date.now()
          if (t - state.lastEventAt >= thresholdMs && t - state.lastHeartbeatAt >= intervalMs) {
            state.lastHeartbeatAt = t
            const waitSec = Math.max(1, Math.round((t - state.lastEventAt) / 1000))
            hooks.onTrace?.(`[codex: waiting for model response (${waitSec}s)]`)
          }
        }, intervalMs)
      : null
    heartbeatTimer?.unref?.()

    const detachAbort = bindAbortListener(hooks.signal, () => {
      const abortThreadId = this.threadId
      const abortTurnId = state.turnId
      const abortConn = this.conn
      const abortRolloutPath = this.rolloutPath
      this.markTurnSettled(abortTurnId)
      this.interruptActiveTurn()
      // Detach activeTurn synchronously so follow-up notifications in the same tick
      // cannot leak into the aborted turn.
      if (this.activeTurn === state) this.activeTurn = undefined
      const finishAbort = () => {
        flushTextItems(state, { includeIncomplete: true })
        const partialUsage = diffThreadUsage(this.threadUsageTotal, state.usageBaseline) ?? state.latestUsage
        const err = Object.assign(new Error('cancelled'), { name: 'AbortError' })
        if (partialUsage) err.partialUsage = partialUsage
        rejectTurn(err)
      }
      const needsRolloutRecovery = Boolean(
        !hooks.outputSchema
        && abortTurnId
        && (state.textItems.size === 0 || (abortRolloutPath && existsSync(abortRolloutPath))),
      )
      if (!needsRolloutRecovery) {
        finishAbort()
        return
      }
      void (async () => {
        try {
          if (abortConn && !abortConn.closed && abortThreadId && state.textItems.size === 0 && this.driver.rolloutRecoveryTimeoutMs > 0) {
            const resp = await abortConn.request(
              'thread/read',
              { threadId: abortThreadId, includeTurns: true },
              AbortSignal.timeout(this.driver.rolloutRecoveryTimeoutMs),
            ).catch(() => null)
            if (resp) applyThreadReadRecovery(state, resp, abortTurnId)
          }
          if (abortRolloutPath && state.textItems.size === 0) {
            applyRolloutRecovery(state, readRolloutFileFallback(abortRolloutPath, abortTurnId))
          }
        } catch {}
        finishAbort()
      })()
    })

    try {
      const normalizedInput = typeof inputItems === 'string'
        ? [{ type: 'text', text: inputItems, text_elements: [] }]
        : inputItems
      const turnParams = {
        threadId: this.threadId,
        input: normalizedInput,
      }
      if (hooks.model) turnParams.model = hooks.model
      if (hooks.effort) turnParams.effort = hooks.effort
      if (hooks.outputSchema) turnParams.outputSchema = hooks.outputSchema
      const resp = await this.conn.request('turn/start', turnParams, hooks.signal)
      state.turnId = resp?.turn?.id
      state.lastEventAt = Date.now()
      if (hooks.outputSchema) {
        if (typeof state.turnId !== 'string' || state.turnId === '' || this.settledTurnIds.has(state.turnId)) {
          throw new Error('Codex did not acknowledge a new structured turn')
        }
        if (state.structuredEventOverflow) {
          this.interruptActiveTurn()
          throw new Error('Codex sent too many notifications before acknowledging the structured turn')
        }
        for (const [method, params] of state.pendingStructuredEvents) this.onNotification(method, params)
        state.pendingStructuredEvents.length = 0
      }
      return await completedPromise
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      detachAbort()
      this.activeTurn = undefined
      this.startedItems.clear()
      this.lastActivity = Date.now()
    }
  }

  onNotification(method, params) {
    // Thread usage is cumulative across turns: keep the running total even when
    // no turn is active so the next turn's baseline is correct.
    if (method === 'thread/tokenUsage/updated') {
      if (params?.threadId !== undefined && this.threadId !== undefined && params.threadId !== this.threadId) return
      const tokenUsage = params?.tokenUsage
      if (tokenUsage?.total && typeof tokenUsage.total === 'object') {
        this.threadUsageTotal = tokenUsage.total
      }
      const active = this.activeTurn
      if (active) {
        active.lastEventAt = Date.now()
        const usageTurnId = params?.turnId
        if (typeof usageTurnId !== 'string' || usageTurnId === ''
          || (!this.settledTurnIds.has(usageTurnId) && (active.turnId === undefined || usageTurnId === active.turnId))) {
          const usageSource = tokenUsage?.last ?? tokenUsage?.total
          const mapped = mapCodexUsage(usageSource)
          if (mapped) active.latestUsage = mapped
          const modelId = active.hooks?.model || this.model
          const contextWindow = Number(tokenUsage?.modelContextWindow)
            || this.driver.catalog?.byId?.get(modelId)?.contextWindow
            || 0
          const lastRaw = tokenUsage?.last ?? tokenUsage?.total
          const used = totalRawTokens(lastRaw)
          if (contextWindow > 0 && used > 0 && !active.contextWarned) {
            const pct = Math.round((used / contextWindow) * 100)
            if (pct >= 80) {
              active.contextWarned = true
              active.hooks?.onTrace?.(`⚠ Context window ${pct}% full (${used}/${contextWindow} tokens)`)
            }
          }
        }
      }
      return
    }
    const turn = this.activeTurn
    if (!turn || (params?.threadId !== undefined && params.threadId !== this.threadId)) return
    // Ignore stale events from settled/foreign turns. `turn/completed` carries the
    // id in `params.turn.id`, item events in `params.turnId`; check both, and also
    // reject settled ids while the new turn's `turn/start` response is pending.
    const eventTurnId = params?.turnId ?? params?.turn?.id
    if (turn.hooks.outputSchema) {
      if (typeof eventTurnId !== 'string' || eventTurnId === '' || this.settledTurnIds.has(eventTurnId)) return
      if (turn.turnId === undefined) {
        // JSON-RPC can deliver the ack and item events in one transport chunk.
        // Correlate buffered events only after the ack identifies the new turn.
        if (turn.pendingStructuredEvents.length < 128) turn.pendingStructuredEvents.push([method, params])
        else turn.structuredEventOverflow = true
        return
      }
      if (turn.turnId !== eventTurnId) return
    }
    if (typeof eventTurnId === 'string' && eventTurnId !== '') {
      if (this.settledTurnIds.has(eventTurnId)) return
      if (turn.turnId !== undefined && eventTurnId !== turn.turnId) return
    }
    turn.lastEventAt = Date.now()
    if (method === 'item/agentMessage/delta' && typeof params?.delta === 'string') {
      if (turn.hooks.outputSchema) {
        turn.structuredOpenItems.add(textItemKey(params.itemId))
        return
      }
      // Stream deltas immediately per itemId without head-of-line blocking.
      const key = textItemKey(params?.itemId)
      const item = key === ANON_TEXT_ITEM ? currentAnonymousItem(turn) : registerTextItem(turn, key)
      if (!item.completed && params.delta !== '') {
        item.text += params.delta
        item.emittedLen = item.text.length
        turn.hooks.onText?.(params.delta, item.itemKey)
      }
    } else if ((method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') && typeof params?.delta === 'string') {
      turn.streamedReasoning = true
      turn.hooks.onReasoning?.(params.delta)
    } else if (method === 'item/started') {
      const item = params?.item
      if (!item || typeof item !== 'object') return
      if (item.id) this.startedItems.set(item.id, Date.now())
      if (item.type === 'agentMessage') {
        if (turn.hooks.outputSchema) {
          turn.structuredOpenItems.add(textItemKey(item.id))
          return
        }
        if (item.id) registerTextItem(turn, item.id)
        else currentAnonymousItem(turn)
      } else if (item.type === 'reasoning') {
        const initial = extractCodexReasoningText(item)
        if (initial && !turn.streamedReasoning) {
          turn.startedReasoningText = `${turn.startedReasoningText ?? ''}${initial}`
          turn.hooks.onReasoning?.(initial)
        }
      } else if (item.type === 'webSearch') {
        turn.hooks.onTrace?.(`▶ ${codexWebSearchLabel(item)}`)
      } else if (item.type === 'mcpToolCall') {
        turn.hooks.onTrace?.(`▶ ${codexMcpToolLabel(item)}`)
      } else if (item.type === 'commandExecution') {
        turn.hooks.onTrace?.(`▶ ${codexCommandLabel(item)}`)
      } else if (item.type === 'fileChange') {
        turn.hooks.onTrace?.(`▶ ${codexFileChangeLabel(item)}`)
      } else if (item.type === 'collabAgentToolCall') {
        turn.hooks.onTrace?.(`▶ ${codexCollabLabel(item)}`)
      } else if (item.type === 'dynamicToolCall') {
        turn.hooks.onTrace?.(`▶ ${codexDynamicToolLabel(item)}`)
      } else if (item.type === 'contextCompaction') {
        turn.hooks.onTrace?.('▶ contextCompaction')
      }
    } else if (method === 'item/completed') {
      const item = params?.item
      if (!item || typeof item !== 'object') return
      const startedAt = item.id ? this.startedItems.get(item.id) : undefined
      if (item.id) this.startedItems.delete(item.id)
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        if (turn.hooks.outputSchema) {
          turn.structuredOpenItems.delete(textItemKey(item.id))
          if (item.phase === 'commentary' || item.phase === 'partial_answer') return
          if (item.phase === 'final_answer' || !turn.explicitFinal) {
            if (turn.explicitFinal && turn.structuredItemId !== item.id) turn.conflictingFinal = true
            turn.explicitFinal ||= item.phase === 'final_answer'
            turn.structuredItemId = item.id
            turn.structuredText = item.text.length <= 200_000 ? item.text : undefined
          }
          return
        }
        turn.finalText = item.text
        let entry
        if (item.id) {
          entry = registerTextItem(turn, item.id)
        } else {
          // Id-less completion (legacy servers): attach to the sole open itemized
          // buffer when unambiguous, otherwise finalize the anonymous slot and
          // rotate so a second anonymous message is not lost. Read the anonymous
          // slot without allocating: a phantom empty slot would block ordered flush.
          const anonKey = `anon#${turn.anonSeq}`
          const existingAnon = turn.textItems.get(anonKey)
          const openItemized = [...turn.textItems.values()].filter(e => !e.anonymous && !e.completed)
          if ((!existingAnon || existingAnon.text === '') && openItemized.length === 1) {
            entry = openItemized[0]
            if (existingAnon && existingAnon.emittedLen === 0) {
              turn.textItems.delete(anonKey)
              const idx = turn.textOrder.indexOf(anonKey)
              if (idx >= 0) turn.textOrder.splice(idx, 1)
            }
          } else {
            entry = currentAnonymousItem(turn)
          }
        }
        // The completed item carries the authoritative full text; emit only un-emitted suffix.
        entry.text = item.text
        entry.completed = true
        if (entry.anonymous) turn.anonSeq += 1
        emitUnemittedSuffix(turn, entry)
      } else if (item.type === 'reasoning') {
        if (!turn.streamedReasoning) {
          const text = extractCodexReasoningText(item)
          const startedText = turn.startedReasoningText ?? ''
          const remaining = startedText && text.startsWith(startedText)
            ? text.slice(startedText.length)
            : (text === startedText ? '' : text)
          if (remaining) turn.hooks.onReasoning?.(remaining)
        }
        turn.streamedReasoning = false
        turn.startedReasoningText = undefined
      } else if (item.type === 'contextCompaction') {
        turn.contextWarned = false
        const durMs = Number.isFinite(item.durationMs)
          ? item.durationMs
          : (startedAt !== undefined ? Date.now() - startedAt : undefined)
        const durText = formatElapsed(durMs)
        if (isCodexItemFailed(item)) {
          const errSummary = extractCodexItemError(item)
          turn.hooks.onTrace?.(`✘ contextCompaction${durText}${errSummary ? `: ${errSummary}` : ''}`)
        } else {
          turn.hooks.onTrace?.(`✔ contextCompaction${durText}`)
        }
      } else if (
        item.type === 'webSearch'
        || item.type === 'mcpToolCall'
        || item.type === 'commandExecution'
        || item.type === 'fileChange'
        || item.type === 'collabAgentToolCall'
        || item.type === 'dynamicToolCall'
      ) {
        const label = item.type === 'webSearch'
          ? codexWebSearchLabel(item)
          : item.type === 'mcpToolCall'
            ? codexMcpToolLabel(item)
            : item.type === 'commandExecution'
              ? codexCommandLabel(item)
              : item.type === 'fileChange'
                ? codexFileChangeLabel(item)
                : item.type === 'collabAgentToolCall'
                  ? codexCollabLabel(item)
                  : codexDynamicToolLabel(item)
        const durMs = Number.isFinite(item.durationMs)
          ? item.durationMs
          : (startedAt !== undefined ? Date.now() - startedAt : undefined)
        const durText = formatElapsed(durMs)
        if (isCodexItemFailed(item)) {
          const errSummary = extractCodexItemError(item)
          turn.hooks.onTrace?.(`✘ ${label}${durText}${errSummary ? `: ${errSummary}` : ''}`)
        } else {
          turn.hooks.onTrace?.(`✔ ${label}${durText}`)
        }
      }
    } else if (method === 'turn/completed') {
      const t = params?.turn ?? {}
      this.markTurnSettled(t.id ?? eventTurnId ?? turn.turnId)
      // Settle synchronously so trailing events in the same chunk cannot leak in.
      this.activeTurn = undefined
      // Flush every buffered item (including incomplete ones) in start order.
      flushTextItems(turn, { includeIncomplete: true })
      // Per-turn usage = cumulative thread total diff; fall back to legacy
      // turn/last usage for older servers that do not report totals.
      const usage = diffThreadUsage(this.threadUsageTotal, turn.usageBaseline)
        ?? mapCodexUsage(t.usage)
        ?? turn.latestUsage
      const errMsg = typeof t.error?.message === 'string'
        ? t.error.message
        : (typeof t.error === 'string' ? t.error : undefined)
      turn.resolve({
        status: t.status ?? (turn.hooks.outputSchema ? 'invalid' : 'completed'),
        finalText: turn.finalText,
        structuredText: !turn.conflictingFinal && turn.structuredOpenItems.size === 0 ? turn.structuredText : undefined,
        errorMessage: errMsg,
        usage,
      })
    }
  }

  async onServerRequest(method, params) {
    const lower = String(method ?? '').toLowerCase()
    if (lower.includes('approval') || lower.includes('permission')) {
      const available = Array.isArray(params?.availableDecisions) ? params.availableDecisions : []
      const pickAccept = () => {
        if (available.includes('accept')) return 'accept'
        if (available.includes('approve')) return 'approve'
        return 'accept'
      }
      const pickDecline = () => {
        if (available.includes('decline')) return 'decline'
        if (available.includes('cancel')) return 'cancel'
        return 'decline'
      }
      const pickCancel = () => (available.includes('cancel') ? 'cancel' : pickDecline())

      if (this.security?.bypass) {
        return { decision: pickAccept() }
      }

      const askApproval = this.activeTurn?.hooks?.askApproval
      if (typeof askApproval === 'function') {
        const summary = summarizeCodexApprovalRequest(method, params)
        const toolKind = lower.includes('file') || lower.includes('patch') ? 'fileChange' : 'commandExecution'
        const decision = await askApproval(summary, toolKind)
        this.activeTurn?.hooks?.onTrace?.(`[permission] ${summary}: ${decision}`)
        if (decision === 'allowed-once' || decision === 'allowed-always') {
          return { decision: pickAccept() }
        }
        if (decision === 'cancelled') {
          return { decision: pickCancel() }
        }
        return { decision: pickDecline() }
      }

      return { decision: pickDecline() }
    }
    return {}
  }

  async close(options = {}) {
    this.driver.sessions.delete(this.key)
    const conn = this.conn
    this.conn = undefined
    this.threadId = undefined
    this.rolloutPath = undefined
    this.threadUsageTotal = undefined
    this.settledTurnIds.clear()
    this.processedTurns = 0
    this.lastPromptMessageId = undefined
    if (conn) await conn.close(options)
  }
}

function summarizeCodexApprovalRequest(method, params) {
  const parts = []
  if (typeof params?.command === 'string' && params.command.trim() !== '') {
    parts.push(`command: ${collapseWhitespace(params.command).slice(0, 140)}`)
  }
  if (typeof params?.grantRoot === 'string' && params.grantRoot.trim() !== '') {
    parts.push(`write root: ${params.grantRoot.trim()}`)
  }
  if (typeof params?.cwd === 'string' && params.cwd.trim() !== '') {
    parts.push(`cwd: ${params.cwd.trim()}`)
  }
  if (typeof params?.reason === 'string' && params.reason.trim() !== '') {
    parts.push(collapseWhitespace(params.reason).slice(0, 140))
  }
  return parts.length > 0 ? parts.join(' — ') : String(method)
}

function mapCodexUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const num = v => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined)
  const rawInput = num(raw.inputTokens ?? raw.input_tokens)
  const rawOutput = num(raw.outputTokens ?? raw.output_tokens)
  if (rawInput === undefined && rawOutput === undefined) return undefined
  const cached = num(raw.cachedInputTokens ?? raw.cached_input_tokens) ?? 0
  const cacheWrite = num(raw.cacheWriteInputTokens ?? raw.cache_write_input_tokens) ?? 0
  const reasoning = num(raw.reasoningOutputTokens ?? raw.reasoning_output_tokens) ?? 0
  const total = num(raw.totalTokens ?? raw.total_tokens)
  const out = {
    inputTokens: Math.max(0, (rawInput ?? 0) - cached),
    outputTokens: rawOutput ?? 0,
  }
  if (cached > 0) out.cacheReadTokens = cached
  if (cacheWrite > 0) out.cacheWriteTokens = cacheWrite
  if (reasoning > 0) out.reasoningTokens = reasoning
  if (total !== undefined) out.totalTokens = total
  return out
}

function textItemKey(itemId) {
  return typeof itemId === 'string' && itemId !== '' ? itemId : ANON_TEXT_ITEM
}

function registerTextItem(turn, itemId) {
  let item = turn.textItems.get(itemId)
  if (!item) {
    item = { itemKey: itemId, text: '', emittedLen: 0, completed: false, anonymous: false }
    turn.textItems.set(itemId, item)
    turn.textOrder.push(itemId)
  }
  return item
}

/** Current-generation slot for id-less (legacy) agentMessage deltas/completions. */
function currentAnonymousItem(turn) {
  const key = `anon#${turn.anonSeq}`
  let item = turn.textItems.get(key)
  if (!item) {
    item = { itemKey: key, text: '', emittedLen: 0, completed: false, anonymous: true }
    turn.textItems.set(key, item)
    turn.textOrder.push(key)
  }
  return item
}

function emitUnemittedSuffix(turn, item) {
  if (!item || item.text === '') return
  if (item.emittedLen === 0) {
    item.emittedLen = item.text.length
    turn.hooks.onText?.(item.text, item.itemKey)
  } else if (item.text.length > item.emittedLen) {
    const suffix = item.text.slice(item.emittedLen)
    item.emittedLen = item.text.length
    if (suffix !== '') turn.hooks.onText?.(suffix, item.itemKey)
  }
}

/**
 * Flush any un-emitted text across buffered items (e.g. on item completion, turn end, or abort).
 */
function flushTextItems(turn, { includeIncomplete = false } = {}) {
  for (const itemId of turn.textOrder) {
    const item = turn.textItems.get(itemId)
    if (!item) continue
    if (!item.completed && !includeIncomplete) continue
    emitUnemittedSuffix(turn, item)
  }
}

function totalRawTokens(raw) {
  if (!raw || typeof raw !== 'object') return 0
  const num = v => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0)
  const total = num(raw.totalTokens ?? raw.total_tokens)
  if (total > 0) return total
  return num(raw.inputTokens ?? raw.input_tokens)
    + num(raw.cachedInputTokens ?? raw.cached_input_tokens)
    + num(raw.outputTokens ?? raw.output_tokens)
    + num(raw.reasoningOutputTokens ?? raw.reasoning_output_tokens)
}

function extractCodexReasoningText(item) {
  if (!item || typeof item !== 'object') return ''
  if (typeof item.text === 'string' && item.text.trim()) return item.text
  if (Array.isArray(item.summary)) {
    return item.summary
      .map(s => (typeof s === 'string' ? s : (typeof s?.text === 'string' ? s.text : '')))
      .filter(Boolean)
      .join('\n')
  }
  if (typeof item.summary === 'string' && item.summary.trim()) return item.summary
  if (Array.isArray(item.content)) {
    return item.content
      .map(s => (typeof s === 'string' ? s : (typeof s?.text === 'string' ? s.text : '')))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function codexCollabLabel(item) {
  const tool = collapseWhitespace(item?.tool ?? item?.name ?? 'collab')
  const receivers = Array.isArray(item?.receiverThreadIds)
    ? item.receiverThreadIds.map(id => String(id).slice(0, 8)).filter(Boolean)
    : []
  const target = receivers.length > 0 ? ` [${receivers.join(', ')}]` : ''
  const prompt = typeof item?.prompt === 'string' && item.prompt.trim()
    ? ` — ${collapseWhitespace(item.prompt).slice(0, 80)}`
    : ''
  return `collabAgent: ${tool}${target}${prompt}`
}

function codexDynamicToolLabel(item) {
  const tool = collapseWhitespace(item?.tool ?? item?.name ?? 'tool')
  const args = item?.arguments !== undefined ? ` ${collapseWhitespace(typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments)).slice(0, 80)}` : ''
  return `dynamicToolCall: ${tool}${args}`
}

function applyThreadReadRecovery(turn, resp, turnId) {
  const turns = Array.isArray(resp?.thread?.turns) ? resp.thread.turns : []
  const target = (turnId ? turns.find(t => t?.id === turnId) : undefined) ?? turns.at(-1)
  if (!target) return
  const items = Array.isArray(target.items) ? target.items : []
  const recoveredItems = []
  for (const it of items) {
    if (it?.type === 'agentMessage' && typeof it.text === 'string' && it.text !== '') {
      recoveredItems.push({ id: it.id, text: it.text })
    }
  }
  const usage = mapCodexUsage(target.tokenUsage?.last ?? target.tokenUsage?.total ?? target.usage)
  applyRolloutRecovery(turn, { items: recoveredItems, usage })
}

export function readRolloutFileFallback(rolloutPath, turnId) {
  const items = []
  let usage
  try {
    if (!rolloutPath || !existsSync(rolloutPath)) return { items, usage }
    const raw = readFileSync(rolloutPath, 'utf8')
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let rec
      try { rec = JSON.parse(line) } catch { continue }
      const p = rec?.payload ?? rec
      const recTurnId = rec?.turnId ?? p?.turnId ?? p?.turn_id
      if (turnId && recTurnId && recTurnId !== turnId) continue
      if (rec?.type === 'event_msg' && p?.type === 'agent_message' && typeof p.message === 'string' && p.message !== '') {
        items.push({ id: p.itemId ?? p.id, text: p.message })
      } else if (rec?.type === 'response_item' && p?.type === 'message' && p?.role === 'assistant' && Array.isArray(p.content)) {
        const text = p.content.filter(c => c?.type === 'output_text' && typeof c.text === 'string').map(c => c.text).join('')
        if (text) items.push({ id: p.id, text })
      } else if (p?.type === 'agentMessage' && typeof p.text === 'string' && p.text !== '') {
        items.push({ id: p.id, text: p.text })
      } else if (rec?.item?.type === 'agentMessage' && typeof rec.item.text === 'string' && rec.item.text !== '') {
        items.push({ id: rec.item.id, text: rec.item.text })
      } else if (rec?.type === 'event_msg' && p?.type === 'token_count') {
        const mapped = mapCodexUsage(p.info?.last_token_usage ?? p.info?.total_token_usage)
        if (mapped) usage = mapped
      } else if (p?.tokenUsage || rec?.tokenUsage) {
        const tu = p?.tokenUsage ?? rec?.tokenUsage
        const mapped = mapCodexUsage(tu?.last ?? tu?.total ?? tu)
        if (mapped) usage = mapped
      }
    }
  } catch {}
  return { items, usage }
}

function applyRolloutRecovery(turn, recovered) {
  if (!recovered) return
  if (Array.isArray(recovered.items)) {
    for (let i = 0; i < recovered.items.length; i++) {
      const it = recovered.items[i]
      if (!it || typeof it.text !== 'string' || it.text === '') continue
      const entry = it.id ? registerTextItem(turn, it.id) : registerTextItem(turn, `recovered#${i}`)
      if (it.text.length > entry.text.length) {
        entry.text = it.text
        entry.completed = true
      }
    }
  }
  if (recovered.usage && !turn.latestUsage) {
    turn.latestUsage = recovered.usage
  }
}

/**
 * Per-turn usage from the cumulative thread totals: diff the total observed at
 * turn end against the baseline captured at turn start. Immune to duplicate
 * notifications and to multi-call turns (Codex runs many API calls per turn).
 */
function diffThreadUsage(current, baseline) {
  if (!current || typeof current !== 'object') return undefined
  const num = v => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0)
  const read = (obj, camel, snake) => num(obj?.[camel] ?? obj?.[snake])
  const base = baseline && typeof baseline === 'object' ? baseline : {}
  const pairs = [
    ['inputTokens', 'input_tokens'],
    ['cachedInputTokens', 'cached_input_tokens'],
    ['cacheWriteInputTokens', 'cache_write_input_tokens'],
    ['outputTokens', 'output_tokens'],
    ['reasoningOutputTokens', 'reasoning_output_tokens'],
    ['totalTokens', 'total_tokens'],
  ]
  const diff = {}
  let grew = false
  for (const [camel, snake] of pairs) {
    const cur = read(current, camel, snake)
    const prev = read(base, camel, snake)
    if (cur === 0 && prev === 0) continue
    const delta = Math.max(0, cur - prev)
    if (delta > 0) grew = true
    diff[camel] = delta
  }
  // No positive growth (e.g. no usage update arrived during this turn): return
  // undefined so the legacy turn/last fallbacks still apply instead of a fake zero.
  if (!grew) return undefined
  return mapCodexUsage(diff)
}

function collapseWhitespace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function codexWebSearchLabel(item) {
  const rawQuery = typeof item?.query === 'string' && item.query.trim()
    ? item.query
    : (typeof item?.action?.query === 'string' && item.action.query.trim() ? item.action.query : '')
  const query = collapseWhitespace(rawQuery)
  return query ? `webSearch: ${query.slice(0, 120)}` : 'webSearch'
}

function codexMcpToolLabel(item) {
  const server = typeof item?.server === 'string' ? collapseWhitespace(item.server) : ''
  const tool = typeof item?.tool === 'string' && item.tool.trim()
    ? collapseWhitespace(item.tool)
    : (typeof item?.name === 'string' ? collapseWhitespace(item.name) : '')
  const label = server && tool ? `${server}/${tool}` : (tool || server)
  return label ? `mcpToolCall: ${label}` : 'mcpToolCall'
}

function codexCommandLabel(item) {
  const cmd = typeof item?.command === 'string' ? collapseWhitespace(item.command) : ''
  return cmd ? `commandExecution: ${cmd.slice(0, 120)}` : 'commandExecution'
}

function codexFileChangeLabel(item) {
  const changes = Array.isArray(item?.changes) ? item.changes : []
  const paths = changes
    .map(c => (typeof c === 'string' ? c : (c?.path ?? c?.filePath ?? c?.file)))
    .filter(p => typeof p === 'string' && p.trim() !== '')
    .map(p => p.trim())
  if (paths.length === 0) return 'fileChange'
  const preview = paths.slice(0, 3).join(', ')
  const extra = paths.length > 3 ? ` (+${paths.length - 3} more)` : ''
  return `fileChange: ${preview}${extra}`
}

function formatElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 2_000) return ''
  return ` (${(ms / 1000).toFixed(1)}s)`
}

function isCodexItemFailed(item) {
  if (!item || typeof item !== 'object') return false
  if (item.status === 'failed' || item.status === 'error' || item.status === 'declined' || item.status === 'cancelled' || item.success === false) {
    return true
  }
  if (typeof item.error === 'string' && item.error.trim() !== '') return true
  if (item.error && typeof item.error === 'object' && Object.keys(item.error).length > 0) return true
  if (item.type === 'commandExecution' && typeof item.exitCode === 'number' && item.exitCode !== 0) return true
  return false
}

function extractCodexItemError(item) {
  if (!item || typeof item !== 'object') return ''
  const candidates = []
  if (typeof item.error === 'string') candidates.push(item.error)
  else if (typeof item.error?.message === 'string') candidates.push(item.error.message)
  else if (typeof item.error?.details === 'string') candidates.push(item.error.details)
  if (typeof item.stderr === 'string') candidates.push(item.stderr)
  if (typeof item.aggregatedOutput === 'string' && (item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0))) {
    candidates.push(item.aggregatedOutput)
  }
  for (const raw of candidates) {
    const clean = collapseWhitespace(raw)
    if (clean !== '') return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean
  }
  if (typeof item.exitCode === 'number' && item.exitCode !== 0) {
    return `exit code ${item.exitCode}`
  }
  return ''
}

export function classifyCodexError(providerId, message, code) {
  if (code === 'SUBPROCESS_SPAWN_NOT_FOUND' || code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND') {
    return { code: 'INVALID_CONFIG', message: `${providerId}: Codex CLI not found; install it or update the path in Settings → Agent Hub` }
  }
  if (code === 'INVALID_REQUEST') {
    return { code: 'INVALID_REQUEST', message: `${providerId}: ${message}` }
  }
  const lower = String(message).toLowerCase()
  if (/not logged in|auth|login|unauthorized|token|credential/.test(lower)) {
    return { code: 'ACCOUNT_SIGN_IN_REQUIRED', message: `${providerId}: ${message}. Sign in via Settings → Agent Hub or \`codex login\`.` }
  }
  if (/rate|limit|429/.test(lower)) return { code: 'RATE_LIMIT', message: `${providerId}: ${message}` }
  if (/quota|billing|plan/.test(lower)) return { code: 'QUOTA', message: `${providerId}: ${message}` }
  return { code: 'TRANSPORT', message: `${providerId}: ${message}` }
}

function readCodexContextWindows(env = {}) {
  const out = {}
  const codexHome = env.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), '.codex')
  try {
    const raw = JSON.parse(readFileSync(join(codexHome, 'models_cache.json'), 'utf8'))
    const models = Array.isArray(raw?.models) ? raw.models : []
    for (const m of models) {
      if (typeof m?.slug === 'string' && Number.isSafeInteger(m.context_window) && m.context_window > 0) {
        out[m.slug] = m.context_window
      }
    }
  } catch {}
  return out
}

export function collectStream(stream) {
  return new Promise((resolve) => {
    let out = ''
    const dec = new TextDecoder()
    stream.on('data', c => { out += dec.decode(c, { stream: true }) })
    stream.on('end', () => { out += dec.decode(); resolve(out) })
    stream.on('error', () => resolve(out))
  })
}
