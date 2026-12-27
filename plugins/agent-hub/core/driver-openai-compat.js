/**
 * OpenAI-compatible and Google Generative AI HTTP/SSE streaming driver for Agent Hub.
 *
 * Supports:
 *  - Any OpenAI-compatible subscription / gateway (Z.AI GLM Coding Plan, DeepSeek API,
 *    OpenRouter, OpenAI API, Kimi, Qwen, MiniMax, local Ollama/vLLM, etc.) with native DSH
 *    tool calling, multimodal image attachments (`image_url`), chronological block streaming
 *    via `StreamBlockWriter`, interleaved `reasoning_content` preservation, `max_completion_tokens`,
 *    and automatic `stream_options` compatibility fallback.
 *  - Google Generative AI (`apiStyle: 'google-generative-ai'`) with `x-goog-api-key` header auth
 *    (zero secrets in URLs), multimodal `inlineData` images, `generationConfig.thinkingConfig`,
 *    `parametersJsonSchema`, `thoughtSignature` round-tripping, and cached/thoughts token accounting.
 *  - Dual role: full Main Orchestrator (with DSH tools!) AND stateless one-shot HTTP Subagent
 *    (no local workspace/shell tools; include all needed context directly in the delegated prompt).
 *  - Zero plaintext secrets in config: resolves `apiKeyEnv` via `ctx.credentials` per request.
 */

import { randomUUID } from 'node:crypto'
import { buildOpenAiLiveCatalog, buildStaticCatalog, catalogSignature, toModelInfo, toResolvedModelInfo } from './catalog.js'
import { StreamBlockWriter } from './stream-blocks.js'
import {
  bindAbortListener,
  combineSignals,
  getService,
  limitSubagentDiagnostic,
} from './policy.js'
import { loadImageAttachment, plainText, subagentPromptText } from './prompt.js'

const CATALOG_REFRESH_MS = 10 * 60_000
const FAILURE_BACKOFF_MS = 30_000
const MAX_GEMINI_PAGES = 5

const GEMINI_25_THINKING_BUDGETS = Object.freeze({
  low: 2_048,
  medium: 8_192,
  high: 24_576,
  xhigh: 32_768,
  max: 32_768,
  ultra: 32_768,
})

export class OpenAiCompatDriver {
  constructor(ctx, config, options = {}) {
    this.ctx = ctx
    this.config = config
    this.onCatalogUpdate = options.onCatalogUpdate
    this.catalog = options.initialCatalog ?? buildStaticCatalog(config)
    this.disposed = false
    this.refreshing = undefined
    this.lastRefresh = options.initialCatalogUpdatedAt ?? 0
    this.lastAttempt = 0
    this.catalogSource = options.initialCatalog ? 'cache' : 'fallback'
    this.geminiThoughtSignatures = new Map()
    this.omitStreamOptions = false
    this.activeStreams = new Set()
    this.activeSubagents = new Set()
    this.disposeAbort = new AbortController()
  }

  rebindContext(ctx, config, options = {}) {
    this.ctx = ctx
    this.config = config
    if (Object.hasOwn(options, 'onCatalogUpdate')) {
      this.onCatalogUpdate = options.onCatalogUpdate
    }
  }

  hasActiveWork() {
    return this.activeStreams.size > 0 || this.activeSubagents.size > 0
  }

  hasLiveSessions() {
    return this.activeStreams.size > 0 || this.geminiThoughtSignatures.size > 0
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
    this.catalogFailed = false
    this.catalogSource = 'live'
    this.onCatalogUpdate?.(next)
    if (changed) {
      this.ctx.emit?.('llm/models-updated', this.config.id)
    }
    return changed
  }

  async fetchGeminiModels(key, signal) {
    const models = []
    let pageToken = ''
    for (let page = 0; page < MAX_GEMINI_PAGES; page++) {
      const qs = new URLSearchParams({ pageSize: '1000' })
      if (pageToken) qs.set('pageToken', pageToken)
      const url = `${this.config.baseURL}/models?${qs.toString()}`
      const headers = {
        Accept: 'application/json',
        ...(key ? { 'x-goog-api-key': key } : {}),
        ...this.config.headers,
      }
      const res = await fetch(url, { redirect: 'error', headers, signal })
      if (!res.ok) return { ok: false, status: res.status, models }
      const json = await res.json().catch(() => ({}))
      if (Array.isArray(json?.models)) models.push(...json.models)
      pageToken = typeof json?.nextPageToken === 'string' && json.nextPageToken !== '' ? json.nextPageToken : ''
      if (!pageToken) break
    }
    return { ok: true, status: 200, models }
  }

  refreshCatalog({ force = false, signal } = {}) {
    if (this.disposed || !this.config.baseURL) return Promise.resolve(false)
    if (!force && !this.config.enabled) return Promise.resolve(false)
    if (this.refreshing !== undefined) return this.refreshing
    const now = Date.now()
    if (!force && now - this.lastRefresh < CATALOG_REFRESH_MS) return Promise.resolve(false)
    if (!force && this.lastAttempt > 0 && now - this.lastAttempt < FAILURE_BACKOFF_MS) return Promise.resolve(false)

    this.lastAttempt = now
    this.catalogFailed = true
    this.refreshing = (async () => {
      const key = await this.resolveApiKey()
      if (this.config.apiKeyEnv && !key) return false
      const combinedSignal = combineSignals(signal, this.disposeAbort.signal, AbortSignal.timeout(10_000))
      try {
        if (this.config.apiStyle === 'google-generative-ai') {
          const fetched = await this.fetchGeminiModels(key, combinedSignal)
          if (fetched.ok) {
            const next = buildOpenAiLiveCatalog(this.config, fetched.models, 'google-generative-ai')
            if (next) {
              this.applyCatalog(next)
              this.lastRefresh = Date.now()
              return true
            }
            return false
          }
          if (fetched.status === 404 || fetched.status === 405) this.lastRefresh = Date.now()
          return false
        }

        const headers = {
          Accept: 'application/json',
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
          ...this.config.headers,
        }
        const res = await fetch(`${this.config.baseURL}/models`, { redirect: 'error', headers, signal: combinedSignal })
        if (res.ok) {
          const json = await res.json().catch(() => ({}))
          const raw = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : null)
          const next = buildOpenAiLiveCatalog(this.config, raw, 'openai-completions')
          if (next) {
            this.applyCatalog(next)
            this.lastRefresh = Date.now()
            return true
          }
          return false
        }
        if (res.status === 404 || res.status === 405) this.lastRefresh = Date.now()
        return false
      } catch (error) {
        if (!this.disposed) {
          this.ctx.logger?.warn?.(`agent-hub[${this.config.id}]: catalog refresh failed: ${error?.message ?? error}`)
        }
        return false
      }
    })().finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  async resolveApiKey() {
    if (!this.config.apiKeyEnv) return undefined
    const creds = getService(this.ctx, 'credentials')
    if (creds) {
      const hit = await creds.resolve(this.config.apiKeyEnv).catch(() => undefined)
      if (typeof hit?.value === 'string' && hit.value.trim() !== '') return hit.value.trim()
    }
    const envVal = process.env[this.config.apiKeyEnv]
    return typeof envVal === 'string' && envVal.trim() !== '' ? envVal.trim() : undefined
  }

  async probe(signal) {
    const started = Date.now()
    const key = await this.resolveApiKey()
    if (this.config.apiKeyEnv && !key) {
      return {
        ok: false,
        status: 'auth-required',
        message: `API key "${this.config.apiKeyEnv}" is not configured. Save it in Settings → Agent Hub.`,
        latencyMs: Date.now() - started,
      }
    }
    if (!this.config.baseURL) {
      return { ok: false, status: 'invalid-config', message: 'baseURL is required', latencyMs: Date.now() - started }
    }
    const combinedSignal = combineSignals(signal, this.disposeAbort.signal, AbortSignal.timeout(10_000))

    try {
      if (this.config.apiStyle === 'google-generative-ai') {
        const fetched = await this.fetchGeminiModels(key, combinedSignal)
        if (!fetched.ok) {
          return {
            ok: false,
            status: fetched.status === 401 || fetched.status === 403 ? 'auth-required' : 'error',
            message: `HTTP ${fetched.status} from ${this.config.baseURL}`,
            latencyMs: Date.now() - started,
          }
        }
        const next = buildOpenAiLiveCatalog(this.config, fetched.models, 'google-generative-ai')
        if (next) {
          this.applyCatalog(next)
          this.lastRefresh = Date.now()
        }
        const models = next
          ? next.models.map(m => m.id)
          : fetched.models.map(m => String(m.name ?? '').replace(/^models\//, ''))
        return {
          ok: true,
          status: 'connected',
          message: `Connected (${models.length} models)`,
          models: models.slice(0, 30),
          latencyMs: Date.now() - started,
        }
      }

      const headers = {
        Accept: 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...this.config.headers,
      }
      const res = await fetch(`${this.config.baseURL}/models`, { redirect: 'error', headers, signal: combinedSignal })
      if (res.status === 401 || res.status === 403) {
        return { ok: false, status: 'auth-required', message: `HTTP ${res.status}: check API key "${this.config.apiKeyEnv}"`, latencyMs: Date.now() - started }
      }
      if (res.ok) {
        const json = await res.json().catch(() => ({}))
        const raw = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : null)
        const next = buildOpenAiLiveCatalog(this.config, raw, 'openai-completions')
        if (next) {
          this.applyCatalog(next)
          this.lastRefresh = Date.now()
        }
        const models = next
          ? next.models.map(m => m.id)
          : (Array.isArray(json?.data) ? json.data.map(m => m.id).filter(Boolean) : this.catalog.models.map(m => m.id))
        return {
          ok: true,
          status: 'connected',
          message: `Connected (${models.length} models reported)`,
          models: models.slice(0, 30),
          latencyMs: Date.now() - started,
        }
      }
      if (res.status === 404 || res.status === 405) {
        return {
          ok: true,
          status: 'connected',
          message: `Credential "${this.config.apiKeyEnv}" present (endpoint reachable; /models not exposed)`,
          models: this.catalog.models.map(m => m.id),
          latencyMs: Date.now() - started,
        }
      }
      return { ok: false, status: 'error', message: `HTTP ${res.status} from ${this.config.baseURL}`, latencyMs: Date.now() - started }
    } catch (error) {
      return { ok: false, status: 'error', message: String(error?.message ?? error), latencyMs: Date.now() - started }
    }
  }

  async *stream(options) {
    let settleDone
    const donePromise = new Promise((resolve) => { settleDone = resolve })
    const abortCtrl = new AbortController()
    const tracker = { done: donePromise, abort: () => { if (!abortCtrl.signal.aborted) abortCtrl.abort(new Error('driver disposed')) } }
    this.activeStreams.add(tracker)
    const effectiveOptions = {
      ...options,
      signal: combineSignals(options.signal, abortCtrl.signal),
    }
    try {
      if (this.config.apiStyle === 'google-generative-ai') {
        yield* this.streamGemini(effectiveOptions)
      } else {
        yield* this.streamOpenAi(effectiveOptions)
      }
    } finally {
      this.activeStreams.delete(tracker)
      settleDone()
    }
  }

  async *streamOpenAi(options) {
    const key = await this.resolveApiKey()
    if (this.config.apiKeyEnv && !key) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'MISSING_CREDENTIAL',
            message: `${this.config.id}: credential "${this.config.apiKeyEnv}" is not configured. Save it in Settings → Agent Hub.`,
          },
        },
      }
      return
    }

    const modelId = options.model || this.config.defaultModel || this.catalog.models[0]?.id
    const entry = this.catalog.byId.get(modelId)
    const includeReasoningContent = this.config.presetId !== 'openai-api'
    const wireMessages = await toOpenAiMessages(this.ctx, options, options.signal, { includeReasoningContent })

    const useMaxCompletionTokens = entry?.maxTokensField === 'max_completion_tokens'
      || (entry?.maxTokensField !== 'max_tokens' && (
        this.config.presetId === 'openai-api'
        || /^(?:o[134](?:-|$)|gpt-[5-9])/i.test(String(modelId ?? ''))
      ))

    const buildBody = (withStreamOptions) => {
      const body = {
        model: modelId,
        messages: wireMessages,
        stream: true,
        ...(withStreamOptions ? { stream_options: { include_usage: true } } : {}),
      }
      if (Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
        if (useMaxCompletionTokens) body.max_completion_tokens = options.maxTokens
        else body.max_tokens = options.maxTokens
      }
      if (Number.isFinite(options.temperature)) body.temperature = options.temperature

      if (options.reasoningEffort !== undefined) {
        const effort = String(options.reasoningEffort).toLowerCase()
        if (entry?.thinkingFormat === 'zai') {
          body.thinking = effort === 'off' ? { type: 'disabled' } : { type: 'enabled' }
        } else if (effort !== 'off') {
          body.reasoning_effort = effort
        }
      }

      if (Array.isArray(options.tools) && options.tools.length > 0) {
        body.tools = options.tools.map(t => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description ?? '',
            parameters: t.parameters ?? { type: 'object', properties: {} },
          },
        }))
      }
      return body
    }

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...this.config.headers,
    }

    const signal = combineSignals(options.signal, AbortSignal.timeout(this.config.timeoutMs))
    const sendStreamOptions = !this.omitStreamOptions

    let response
    try {
      response = await fetch(`${this.config.baseURL}/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(buildBody(sendStreamOptions)),
        signal,
      })
    } catch (error) {
      const aborted = options.signal?.aborted === true
      yield {
        type: 'finish',
        reason: aborted
          ? { kind: 'aborted', failure: { code: 'ABORTED', message: `${this.config.id}: request aborted` } }
          : { kind: 'error', failure: { code: 'TRANSPORT', message: `${this.config.id}: ${error?.message ?? error}` } },
      }
      return
    }

    if (!response.ok) {
      let errBody = await response.text().catch(() => '')
      // Auto-retry once without `stream_options` when an OpenAI-compat proxy rejects it with HTTP 400.
      if (sendStreamOptions && response.status === 400 && /stream_options|include_usage/i.test(errBody)) {
        this.omitStreamOptions = true
        try {
          response = await fetch(`${this.config.baseURL}/chat/completions`, {
            method: 'POST',
            redirect: 'error',
            headers,
            body: JSON.stringify(buildBody(false)),
            signal,
          })
          if (!response.ok) errBody = await response.text().catch(() => '')
        } catch (error) {
          const aborted = options.signal?.aborted === true
          yield {
            type: 'finish',
            reason: aborted
              ? { kind: 'aborted', failure: { code: 'ABORTED', message: `${this.config.id}: request aborted` } }
              : { kind: 'error', failure: { code: 'TRANSPORT', message: `${this.config.id}: ${error?.message ?? error}` } },
          }
          return
        }
      }
      if (!response.ok) {
        const failure = httpFailure(this.config.id, response.status, errBody)
        yield { type: 'finish', reason: { kind: 'error', failure } }
        return
      }
    }

    const emitted = []
    const writer = new StreamBlockWriter(chunk => emitted.push(chunk))
    const slotIds = new Map()
    let finishReason = 'stop'
    let usage

    try {
      for await (const data of iterateSse(response.body)) {
        if (data === '[DONE]') break
        let parsed
        try { parsed = JSON.parse(data) } catch { continue }

        if (parsed.usage && typeof parsed.usage === 'object') {
          usage = mapOpenAiUsage(parsed.usage)
        }
        const choice = parsed.choices?.[0]
        if (!choice) continue
        if (choice.finish_reason) finishReason = choice.finish_reason

        const delta = choice.delta ?? {}
        const rText = delta.reasoning_content ?? delta.reasoning
        if (typeof rText === 'string' && rText !== '') {
          writer.delta('reasoning', rText)
        }

        if (typeof delta.content === 'string' && delta.content !== '') {
          writer.delta('text', delta.content)
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const slot = tc.index ?? 0
            let callId = tc.id || slotIds.get(slot)
            if (!callId) {
              callId = `call_${randomUUID().slice(0, 12)}`
              slotIds.set(slot, callId)
            } else if (tc.id) {
              slotIds.set(slot, tc.id)
            }
            writer.toolCallDelta(slot, {
              id: callId,
              name: tc.function?.name,
              argumentsDelta: tc.function?.arguments ?? '',
            })
          }
        }

        while (emitted.length > 0) yield emitted.shift()
      }
    } catch (error) {
      const aborted = options.signal?.aborted === true
      writer.closeAll()
      while (emitted.length > 0) yield emitted.shift()
      if (usage) yield { type: 'usage', usage }
      yield {
        type: 'finish',
        reason: aborted
          ? { kind: 'aborted', failure: { code: 'ABORTED', message: `${this.config.id}: stream aborted` } }
          : { kind: 'error', failure: { code: 'TRANSPORT', message: `${this.config.id}: ${error?.message ?? error}` } },
      }
      return
    }

    writer.closeAll()
    while (emitted.length > 0) yield emitted.shift()
    if (usage) yield { type: 'usage', usage }
    const reason = (finishReason === 'tool_calls' || writer.hasToolCalls)
      ? { kind: 'tool-calls' }
      : finishReason === 'length'
        ? { kind: 'max-tokens' }
        : { kind: 'stop' }
    yield { type: 'finish', reason }
  }

  async *streamGemini(options) {
    const key = await this.resolveApiKey()
    if (this.config.apiKeyEnv && !key) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { code: 'MISSING_CREDENTIAL', message: `${this.config.id}: credential "${this.config.apiKeyEnv}" is not configured.` },
        },
      }
      return
    }
    const modelId = options.model || this.config.defaultModel || this.catalog.models[0]?.id
    const entry = this.catalog.byId.get(modelId)
    const url = `${this.config.baseURL}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`
    const { contents, systemText } = await toGeminiMessages(this.ctx, options, this.geminiThoughtSignatures, options.signal)
    const body = {
      contents,
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    }

    const generationConfig = {}
    if (Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
      generationConfig.maxOutputTokens = options.maxTokens
    }
    if (Number.isFinite(options.temperature)) {
      generationConfig.temperature = options.temperature
    }
    const thinkingConfig = buildGeminiThinkingConfig(modelId, options.reasoningEffort, entry)
    if (thinkingConfig) {
      generationConfig.thinkingConfig = thinkingConfig
    }
    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig
    }

    if (Array.isArray(options.tools) && options.tools.length > 0) {
      body.tools = [{
        functionDeclarations: options.tools.map(t => ({
          name: t.name,
          description: t.description ?? '',
          parametersJsonSchema: normalizeGeminiJsonSchema(t.parameters),
        })),
      }]
    }

    const signal = combineSignals(options.signal, AbortSignal.timeout(this.config.timeoutMs))
    const headers = {
      'Content-Type': 'application/json',
      ...(key ? { 'x-goog-api-key': key } : {}),
      ...this.config.headers,
    }

    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      const aborted = options.signal?.aborted === true
      yield {
        type: 'finish',
        reason: aborted
          ? { kind: 'aborted', failure: { code: 'ABORTED', message: `${this.config.id}: request aborted` } }
          : { kind: 'error', failure: { code: 'TRANSPORT', message: `${this.config.id}: ${error?.message ?? error}` } },
      }
      return
    }
    if (!response.ok) {
      const errBody = await response.text().catch(() => '')
      yield { type: 'finish', reason: { kind: 'error', failure: httpFailure(this.config.id, response.status, errBody) } }
      return
    }

    const emitted = []
    const writer = new StreamBlockWriter(chunk => emitted.push(chunk))
    let finishReason
    let usage

    try {
      for await (const data of iterateSse(response.body)) {
        if (data === '[DONE]') break
        let parsed
        try { parsed = JSON.parse(data) } catch { continue }
        const candidate = parsed.candidates?.[0]
        if (candidate?.finishReason) finishReason = candidate.finishReason
        const parts = candidate?.content?.parts ?? []
        for (const p of parts) {
          if (p.thought === true && typeof p.text === 'string' && p.text !== '') {
            writer.delta('reasoning', p.text)
            continue
          }
          if (typeof p.text === 'string' && p.text !== '') {
            writer.delta('text', p.text)
          }
          if (p.functionCall && typeof p.functionCall === 'object' && typeof p.functionCall.name === 'string') {
            const callId = (typeof p.functionCall.id === 'string' && p.functionCall.id.trim() !== '')
              ? p.functionCall.id.trim()
              : `call_${randomUUID().slice(0, 12)}`
            const thoughtSignature = typeof p.thoughtSignature === 'string' && p.thoughtSignature !== ''
              ? p.thoughtSignature
              : (typeof p.thought_signature === 'string' && p.thought_signature !== '' ? p.thought_signature : undefined)
            if (thoughtSignature) {
              if (this.geminiThoughtSignatures.size >= 500) {
                const oldest = this.geminiThoughtSignatures.keys().next().value
                if (oldest !== undefined) this.geminiThoughtSignatures.delete(oldest)
              }
              this.geminiThoughtSignatures.set(callId, thoughtSignature)
            }
            const argsJson = JSON.stringify(p.functionCall.args ?? {})
            writer.emitToolCall({
              id: callId,
              name: p.functionCall.name,
              argumentsJson: argsJson,
              thoughtSignature,
            })
          }
        }
        if (parsed.usageMetadata) {
          usage = mapGeminiUsage(parsed.usageMetadata)
        }
        while (emitted.length > 0) yield emitted.shift()
      }
    } catch (error) {
      const aborted = options.signal?.aborted === true
      writer.closeAll()
      while (emitted.length > 0) yield emitted.shift()
      if (usage) yield { type: 'usage', usage }
      yield {
        type: 'finish',
        reason: aborted
          ? { kind: 'aborted', failure: { code: 'ABORTED', message: `${this.config.id}: stream aborted` } }
          : { kind: 'error', failure: { code: 'TRANSPORT', message: `${this.config.id}: ${error?.message ?? error}` } },
      }
      return
    }

    writer.closeAll()
    while (emitted.length > 0) yield emitted.shift()
    if (usage) yield { type: 'usage', usage }
    const reason = writer.hasToolCalls
      ? { kind: 'tool-calls' }
      : finishReason === 'MAX_TOKENS'
        ? { kind: 'max-tokens' }
        : { kind: 'stop' }
    yield { type: 'finish', reason }
  }

  /**
   * Stateless one-shot HTTP subagent run over this API route (no local file/shell tools).
   */
  async runSubagent(request) {
    const runId = `hub-api-${this.config.id}-${randomUUID()}`
    if (request.signal?.aborted) {
      return {
        id: runId,
        result: Promise.resolve({ output: [], stopReason: 'aborted' }),
        async dispose() {},
      }
    }

    const ac = new AbortController()
    const detachSignal = bindAbortListener(request.signal, () => ac.abort(request.signal.reason))

    const promptText = subagentPromptText(request.prompt)
    const modelId = this.config.defaultModel || this.catalog.models[0]?.id

    let disposalPromise
    const entry = {
      id: runId,
      result: undefined,
      dispose: () => {
        if (disposalPromise !== undefined) return disposalPromise
        detachSignal()
        if (!ac.signal.aborted) ac.abort(new Error('subagent disposed'))
        disposalPromise = Promise.resolve()
        return disposalPromise
      },
    }
    this.activeSubagents.add(entry)

    const resultPromise = (async () => {
      const textParts = []
      const toolCallNames = []
      let failureMessage
      let stopKind = 'stop'
      try {
        for await (const chunk of this.stream({
          provider: this.config.id,
          model: modelId,
          system: this.config.roleHint || `You are ${this.config.displayName}, answering a focused delegated task concisely and accurately.`,
          messages: [{ role: 'user', content: [{ type: 'text', text: promptText }] }],
          signal: ac.signal,
        })) {
          if (chunk.type === 'text-delta') textParts.push(chunk.text)
          else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call' && chunk.block.name) {
            toolCallNames.push(chunk.block.name)
          } else if (chunk.type === 'finish') {
            stopKind = chunk.reason?.kind ?? 'stop'
            if (chunk.reason?.failure?.message) failureMessage = chunk.reason.failure.message
          }
        }
        const text = textParts.join('').trim()
        const output = text ? [{ type: 'text', text }] : []
        if (ac.signal.aborted || stopKind === 'aborted') return { output, stopReason: 'aborted' }
        if (stopKind === 'error') {
          return {
            output,
            stopReason: 'error',
            diagnostic: limitSubagentDiagnostic(failureMessage || 'API subagent failed'),
          }
        }
        if (stopKind === 'tool-calls') {
          if (output.length > 0) return { output, stopReason: 'completed' }
          const names = toolCallNames.length > 0 ? ` (${toolCallNames.join(', ')})` : ''
          return {
            output,
            stopReason: 'error',
            diagnostic: limitSubagentDiagnostic(`${this.config.id}: subagent requested unsupported tool calls${names} without producing final text`),
          }
        }
        if (stopKind === 'max-tokens') return { output, stopReason: 'max-tokens' }
        return { output, stopReason: 'completed' }
      } catch (error) {
        const text = textParts.join('').trim()
        const output = text ? [{ type: 'text', text }] : []
        if (ac.signal.aborted) return { output, stopReason: 'aborted' }
        return {
          output,
          stopReason: 'error',
          diagnostic: limitSubagentDiagnostic(String(error?.message ?? error)),
        }
      } finally {
        detachSignal()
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

  async drainAndDispose({ reason = 'reload', drainTimeoutMs = 30_000 } = {}) {
    this.disposed = true
    if (!this.disposeAbort.signal.aborted) this.disposeAbort.abort(new Error(reason))

    const waits = [
      ...[...this.activeStreams].map(s => s.done),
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
    if (!this.disposeAbort.signal.aborted) this.disposeAbort.abort(new Error(reason))
    for (const s of [...this.activeStreams]) {
      try { s.abort?.() } catch {}
    }
    const subs = [...this.activeSubagents]
    this.activeSubagents.clear()
    await Promise.allSettled(subs.map(s => s.dispose()))
  }
}

/**
 * Build Gemini `generationConfig.thinkingConfig` safely per model family:
 *  - Only emitted for thinking-capable models (`gemini-2.5*`, `gemini-[3-9]*`, `*thinking*`, or `entry.reasoning`).
 *  - Gemini 3+/4+ uses `thinkingLevel` (`LOW` | `MEDIUM` | `HIGH`) + `includeThoughts: true`.
 *  - Gemini 2.5 Flash supports `{ thinkingBudget: 0 }` on `'off'`; Gemini 2.5 Pro omits `thinkingConfig` on `'off'` (avoids HTTP 400).
 */
export function buildGeminiThinkingConfig(modelId, reasoningEffort, entry) {
  if (reasoningEffort === undefined || reasoningEffort === null) return undefined
  const id = String(modelId ?? '').trim()
  const isThinkingModel = Boolean(entry?.reasoning) || /^gemini-(?:2\.5|[3-9])|thinking/i.test(id)
  if (!isThinkingModel) return undefined

  const effort = String(reasoningEffort).trim().toLowerCase()
  const isGemini3Plus = /^gemini-[3-9]/i.test(id)
  const isGemini25Flash = /^gemini-2\.5-flash/i.test(id)

  if (effort === 'off' || effort === 'none') {
    if (isGemini25Flash) return { thinkingBudget: 0 }
    return undefined
  }

  if (isGemini3Plus) {
    const level = effort === 'low' ? 'LOW' : (effort === 'medium' ? 'MEDIUM' : 'HIGH')
    return { includeThoughts: true, thinkingLevel: level }
  }

  const budget = GEMINI_25_THINKING_BUDGETS[effort] ?? GEMINI_25_THINKING_BUDGETS.medium
  return { includeThoughts: true, thinkingBudget: budget }
}

export async function toOpenAiMessages(ctx, options, signal, { includeReasoningContent = true } = {}) {
  const systemParts = []
  const out = []
  const sys = options.system ?? options.systemPrompt
  if (typeof sys === 'string' && sys.trim() !== '') {
    systemParts.push(sys)
  }
  for (const msg of options.messages ?? []) {
    if (!msg) continue
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = plainText(msg.content).trim()
      if (text) systemParts.push(text)
      continue
    }
    if (msg.role === 'user') {
      if (Array.isArray(msg.content) && msg.content.some(p => p?.type === 'image')) {
        const parts = []
        for (const p of msg.content) {
          if (p?.type === 'text' && typeof p.text === 'string' && p.text !== '') {
            parts.push({ type: 'text', text: p.text })
          } else if (p?.type === 'image') {
            const img = await loadImageAttachment(ctx, p, signal)
            if (!img) {
              parts.push({ type: 'text', text: `[attached image: ${p.attachment?.name ?? 'image'}]` })
            } else if (img.offloaded) {
              parts.push({ type: 'text', text: `[image omitted: ${img.name}]` })
            } else if (img.base64) {
              parts.push({
                type: 'image_url',
                image_url: { url: `data:${img.mediaType};base64,${img.base64}` },
              })
            }
          }
        }
        out.push({ role: 'user', content: parts.length > 0 ? parts : '' })
      } else {
        const text = plainText(msg.content)
        out.push({ role: 'user', content: text })
      }
      continue
    }
    if (msg.role === 'assistant') {
      const parts = Array.isArray(msg.content) ? msg.content : []
      const text = parts.filter(p => p?.type === 'text').map(p => p.text).join('')
      const reasoning = parts.filter(p => p?.type === 'reasoning' && typeof p.text === 'string').map(p => p.text).join('')
      const toolCalls = parts.filter(p => p?.type === 'tool-call').map(tc => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments ?? '{}' },
      }))
      const entry = { role: 'assistant', content: text || (toolCalls.length > 0 ? null : '') }
      if (includeReasoningContent && reasoning !== '' && toolCalls.length > 0) {
        entry.reasoning_content = reasoning
      }
      if (toolCalls.length > 0) entry.tool_calls = toolCalls
      out.push(entry)
      continue
    }
    if (msg.role === 'tool') {
      const text = plainText(msg.content)
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId ?? msg.id ?? 'call_unknown',
        content: text,
      })
    }
  }
  if (systemParts.length > 0) {
    out.unshift({ role: 'system', content: systemParts.join('\n\n') })
  }
  return out
}

function safeParseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    return { value: parsed }
  } catch {
    return {}
  }
}

function stripSchemaMeta(value) {
  if (Array.isArray(value)) return value.map(stripSchemaMeta)
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (k === '$schema' || v === undefined) continue
    out[k] = stripSchemaMeta(v)
  }
  return out
}

function normalizeGeminiJsonSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} }
  }
  const cleaned = stripSchemaMeta(schema)
  if (Object.keys(cleaned).length === 0) {
    return { type: 'object', properties: {} }
  }
  if (
    cleaned.type === undefined
    && cleaned.anyOf === undefined
    && cleaned.oneOf === undefined
    && cleaned.allOf === undefined
    && cleaned.$ref === undefined
  ) {
    cleaned.type = 'object'
  }
  return cleaned
}

async function toGeminiMessages(ctx, options, thoughtSignatures, signal) {
  const contents = []
  const systemParts = []
  const sys = options.system ?? options.systemPrompt
  if (typeof sys === 'string' && sys.trim() !== '') {
    systemParts.push(sys.trim())
  }
  const toolNameByCallId = new Map()
  const pushContent = (role, newParts) => {
    if (!Array.isArray(newParts) || newParts.length === 0) return
    const prev = contents[contents.length - 1]
    if (prev && prev.role === role) {
      prev.parts.push(...newParts)
    } else {
      contents.push({ role, parts: [...newParts] })
    }
  }

  for (const msg of options.messages ?? []) {
    if (!msg) continue
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = plainText(msg.content)
      if (text) systemParts.push(text)
      continue
    }
    if (msg.role === 'assistant') {
      const parts = []
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block) continue
          if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
            parts.push({ text: block.text })
          } else if (block.type === 'tool-call' && typeof block.name === 'string' && block.name !== '') {
            const callId = typeof block.id === 'string' && block.id.trim() !== '' ? block.id.trim() : undefined
            if (callId) toolNameByCallId.set(callId, block.name)
            const fnCall = {
              name: block.name,
              args: safeParseJsonObject(block.arguments),
            }
            if (callId) fnCall.id = callId
            const sig = (typeof block.thoughtSignature === 'string' && block.thoughtSignature !== '')
              ? block.thoughtSignature
              : (typeof block.metadata?.thoughtSignature === 'string' && block.metadata.thoughtSignature !== ''
                  ? block.metadata.thoughtSignature
                  : (callId ? thoughtSignatures?.get(callId) : undefined))
            const part = { functionCall: fnCall }
            if (sig) part.thoughtSignature = sig
            parts.push(part)
          }
        }
      } else {
        const text = plainText(msg.content)
        if (text) parts.push({ text })
      }
      pushContent('model', parts)
      continue
    }
    if (msg.role === 'tool') {
      const rawToolCallId = typeof msg.toolCallId === 'string' && msg.toolCallId.trim() !== ''
        ? msg.toolCallId.trim()
        : undefined
      const lookupId = rawToolCallId ?? (typeof msg.id === 'string' && msg.id.trim() !== '' ? msg.id.trim() : undefined)
      const toolName = (typeof msg.toolName === 'string' && msg.toolName.trim())
        || (typeof msg.name === 'string' && msg.name.trim())
        || (lookupId ? toolNameByCallId.get(lookupId) : undefined)
        || 'tool'
      const text = plainText(msg.content)
      const fnResponse = {
        name: toolName,
        response: { content: text },
      }
      if (rawToolCallId) fnResponse.id = rawToolCallId
      pushContent('user', [{ functionResponse: fnResponse }])
      continue
    }

    // User turn (preserve both text AND multimodal inlineData images; never drop image-only turns!)
    if (Array.isArray(msg.content)) {
      const parts = []
      for (const block of msg.content) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text !== '') {
          parts.push({ text: block.text })
        } else if (block?.type === 'image') {
          const img = await loadImageAttachment(ctx, block, signal)
          if (!img) {
            parts.push({ text: `[attached image: ${block.attachment?.name ?? 'image'}]` })
          } else if (img.offloaded) {
            parts.push({ text: `[image omitted: ${img.name}]` })
          } else if (img.base64) {
            parts.push({
              inlineData: {
                mimeType: img.mediaType,
                data: img.base64,
              },
            })
          }
        }
      }
      pushContent('user', parts)
    } else {
      const text = plainText(msg.content)
      if (text) pushContent('user', [{ text }])
    }
  }

  return {
    contents,
    systemText: systemParts.length > 0 ? systemParts.join('\n\n') : '',
  }
}

function mapOpenAiUsage(u) {
  const cached = Number(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens) || 0
  const promptTotal = Number(u.prompt_tokens) || 0
  const out = {
    inputTokens: Math.max(0, promptTotal - cached),
    outputTokens: Number(u.completion_tokens) || 0,
  }
  if (cached > 0) out.cacheReadTokens = cached
  if (Number.isFinite(u.completion_tokens_details?.reasoning_tokens) && u.completion_tokens_details.reasoning_tokens > 0) {
    out.reasoningTokens = u.completion_tokens_details.reasoning_tokens
  }
  if (Number.isFinite(u.total_tokens)) out.totalTokens = u.total_tokens
  return out
}

function mapGeminiUsage(u) {
  const cached = Number(u.cachedContentTokenCount) || 0
  const promptTotal = Number(u.promptTokenCount) || 0
  const thoughts = Number(u.thoughtsTokenCount) || 0
  const out = {
    inputTokens: Math.max(0, promptTotal - cached),
    outputTokens: Number(u.candidatesTokenCount) || 0,
  }
  if (cached > 0) out.cacheReadTokens = cached
  if (thoughts > 0) out.reasoningTokens = thoughts
  if (Number.isFinite(u.totalTokenCount)) out.totalTokens = u.totalTokenCount
  return out
}

function httpFailure(providerId, status, body) {
  const snippet = String(body ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)
  const msg = `${providerId}: HTTP ${status}${snippet ? ` — ${snippet}` : ''}`
  if (status === 401 || status === 403) return { code: 'AUTH', message: msg, status }
  if (status === 429) return { code: 'RATE_LIMIT', message: msg, status }
  if (status === 402) return { code: 'QUOTA', message: msg, status }
  if (status >= 500) return { code: 'SERVER', message: msg, status }
  return { code: 'INVALID_REQUEST', message: msg, status }
}

async function* iterateSse(body) {
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '')
        buffer = buffer.slice(idx + 1)
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim()
          if (payload) yield payload
        }
      }
    }
    const tail = `${buffer}${decoder.decode()}`
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trim()
      if (payload) yield payload
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
}
