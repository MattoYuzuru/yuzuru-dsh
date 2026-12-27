/**
 * Direct HTTPS Cloud LLM Client with `subscription_first` routing, Cash API gating,
 * KV-Cache-Safe 4-Tier `InjectPlan` prompt builder, and VaultBroker secret redaction.
 *
 * Route preference order:
 *  1. Subscription routes first (`qwen-token-plan-individual`, `zai-54/glm-5.4`)
 *  2. Metered cash routes (`deepseek-official`, `gemini-official`, `openai`) ONLY when
 *     explicitly permitted by `allowCashFallback` / daily cash budget gate!
 */

import { beforeAbort, readResponseJsonBounded, readResponseTextBounded } from './http-utils.js'
import { deepSeekOptions, isDeepSeekSpeech, isOfficial, speech } from './deepseek-remote.js'
import { lookup, validateWeb } from './deepseek-web.js'
import { hasToolFrame } from './tool-frame.js'

export const DEFAULT_LLM_ROUTES = Object.freeze([
  {
    id: 'qwen-token-plan-individual',
    tier: 'subscription',
    protocol: 'openai',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3-coder-plus',
    vaultKey: 'qwen_api_key',
    fallbackVaultKeys: ['dashscope_api_key'],
    priority: 1,
    costPer1kIn: 0,
    costPer1kOut: 0,
  },
  {
    id: 'zai-54',
    tier: 'subscription',
    protocol: 'openai',
    baseUrl: 'https://api.z.ai/api/coding/paas/v4',
    model: 'glm-5.4',
    vaultKey: 'zai_api_key',
    priority: 2,
    costPer1kIn: 0,
    costPer1kOut: 0,
  },
  {
    id: 'deepseek-official',
    tier: 'cash',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    vaultKey: 'deepseek_api_key',
    priority: 3,
    costPer1kIn: 0.00027,
    costPer1kOut: 0.0011,
  },
  {
    id: 'gemini-official',
    tier: 'cash',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash',
    vaultKey: 'gemini_api_key',
    fallbackVaultKeys: ['google_api_key'],
    priority: 4,
    costPer1kIn: 0.00015,
    costPer1kOut: 0.0006,
  },
])

/**
 * KV-Cache-Safe 4-Tier InjectPlan Builder (bi-temporal memory design).
 *
 * Guarantees:
 *  - Tier 0 (Frozen Sink, system role): static SOUL + rules, ZERO dynamic timestamps/UUIDs!
 *  - Tier 1 (Stable Branch Summaries): canonical deterministic ordering.
 *  - Tier 2 (Append-Only Session Log): verbatim recent turns.
 *  - Tier 3 (Volatile Turn Tail, user role): recalled prompt-safe memories + active mission goal at the tail.
 */
export function buildKvCacheSafeInjectPlan({
  frozenSystemPrompt,
  branchSummaries = [],
  recentTurns = [],
  recalledMemories = [],
  userPrompt,
}) {
  const messages = []

  // Tier 0: Frozen system sink (immutable across turns for >=85% prefix cache hit)
  messages.push({
    role: 'system',
    content: String(frozenSystemPrompt || 'You are a concise, verifiable DSH Proactive Cloud Dot.'),
  })

  // Tier 1: Stable sorted branch summaries
  if (branchSummaries.length > 0) {
    const sorted = [...branchSummaries].sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')))
    messages.push({
      role: 'user',
      content: `<branch_summaries>\n${sorted.map(s => `[${s.id}] ${s.summary}`).join('\n')}\n</branch_summaries>`,
    })
  }

  // Tier 2: Append-only verbatim session turns
  for (const turn of recentTurns) {
    if (turn?.role && turn?.content) {
      messages.push({ role: turn.role, content: String(turn.content) })
    }
  }

  // Tier 3: Volatile tail injection (recalled T0/T1/T2_CONFIRMED memories + current task)
  const tailParts = []
  const safeMemories = recalledMemories.filter(m => m
    && m.trustTier !== 'T2_PROPOSED'
    && m.trustTier !== 'T3_EXTERNAL_UNTRUSTED'
    && Number(m.taintLevel ?? 0) < 4
    && m.status !== 'revoked'
    && m.status !== 'forgotten')
  if (safeMemories.length > 0) {
    const memLines = safeMemories.map(m => `- (${m.trustTier}|${m.compartment}) ${m.l0Abstract || m.content}`)
    tailParts.push(`<recalled_memory>\n${memLines.join('\n')}\n</recalled_memory>`)
  }
  tailParts.push(String(userPrompt || ''))

  messages.push({
    role: 'user',
    content: tailParts.join('\n\n'),
  })

  return messages
}

const remoteFailure = code => Object.assign(new Error(code), { code })

function normalizedUsage(text, tokensIn, tokensOut) {
  const valid = value => Number.isSafeInteger(value) && value >= 0
  return valid(tokensIn) && valid(tokensOut) && tokensIn + tokensOut > 0
    ? { text, tokensIn, tokensOut, usagePresent: true }
    : { text, tokensIn: 0, tokensOut: 0, usagePresent: false }
}

export class CloudLlmClient {
  /**
   * @param {{
   *   vault: import('./vault.js').VaultBroker,
   *   routes?: Array<any>,
   *   routingPolicy?: 'subscription_first' | 'priority',
   *   allowCashFallback?: boolean,
   *   dailyCashBudgetUsd?: number,
   *   fetchFn?: typeof fetch,
   *   timeoutMs?: number,
   * }} opts
   */
  constructor(opts) {
    this.vault = opts.vault
    this.routes = (opts.routes && opts.routes.length > 0 ? opts.routes : DEFAULT_LLM_ROUTES).map(r => ({ ...r }))
    this.routingPolicy = opts.routingPolicy || 'subscription_first'
    this.allowCashFallback = opts.allowCashFallback === true
    const rawBudget = opts.dailyCashBudgetUsd
    const parsedBudget = rawBudget === undefined || rawBudget === null ? 1.5 : Number(rawBudget)
    // Invalid/negative/non-finite budgets fail closed to 0 (no cash routes eligible).
    this.dailyCashBudgetUsd = Number.isFinite(parsedBudget) && parsedBudget >= 0 ? parsedBudget : 0
    this.fetchFn = opts.fetchFn || globalThis.fetch
    this.timeoutMs = opts.timeoutMs ?? 45_000
    this.nowFn = opts.nowFn || (() => Date.now())
    this.spentCashTodayUsd = 0
    this.spentCashDay = this._dayKey()
    this.getPersistedSpent = typeof opts.getPersistedSpent === 'function' ? opts.getPersistedSpent : null
    this.persistSpent = typeof opts.persistSpent === 'function' ? opts.persistSpent : null
    this._completionChain = Promise.resolve()
    this._syncPersistedSpend()
  }

  _dayKey() {
    return new Date(this.nowFn()).toISOString().slice(0, 10)
  }

  _rolloverCashBudget() {
    const today = this._dayKey()
    if (today !== this.spentCashDay) {
      this.spentCashDay = today
      this.spentCashTodayUsd = 0
    }
    this._syncPersistedSpend()
  }

  _syncPersistedSpend() {
    if (!this.getPersistedSpent) return
    const persisted = Number(this.getPersistedSpent(this.spentCashDay))
    if (Number.isFinite(persisted) && persisted > this.spentCashTodayUsd) {
      this.spentCashTodayUsd = persisted
    }
  }

  _hasValidPricing(route) {
    if (isDeepSeekSpeech(route)) return Number.isFinite(route.costPerHour) && route.costPerHour > 0
    const inCost = route?.costPer1kIn
    const outCost = route?.costPer1kOut
    return inCost !== undefined && inCost !== null && outCost !== undefined && outCost !== null
      && Number.isFinite(Number(inCost)) && Number(inCost) >= 0
      && Number.isFinite(Number(outCost)) && Number(outCost) >= 0
  }

  _redactText(text) {
    return this.vault?.redactor ? this.vault.redactor.redactString(String(text ?? '')) : String(text ?? '')
  }

  _redactMessages(messages) {
    if (!Array.isArray(messages)) return []
    return messages.map(m => ({
      ...m,
      content: this._redactText(m?.content),
    }))
  }

  _validateRouteEndpoint(route) {
    if (!route || typeof route.baseUrl !== 'string' || !route.baseUrl.trim()) {
      throw new Error(`LLM route '${route?.id || 'unknown'}' has no baseUrl configured`)
    }
    let parsed
    try {
      parsed = new URL(route.baseUrl)
    } catch {
      throw new Error(`LLM route '${route.id}' has an invalid baseUrl`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`LLM route '${route.id}' must use http or https`)
    }
    if (parsed.username || parsed.password) {
      throw new Error(`LLM route '${route.id}' must not embed credentials in baseUrl`)
    }
    return parsed.toString().replace(/\/+$/, '')
  }

  _resolveRouteKey(route) {
    if (!this.vault || !route) return null
    const keys = [route.vaultKey, ...(Array.isArray(route.fallbackVaultKeys) ? route.fallbackVaultKeys : [])]
    for (const key of keys) {
      // A new Bot API credential must never become a model key, even via a fallback alias.
      if (/^(?:vault:\/\/)?telegram_bot_token$/i.test(String(key).trim())) continue
      const value = this.vault.get(key)
      if (value) return value
    }
    return null
  }

  /**
   * Select ordered eligible routes honoring `subscription_first` and the cash API gate.
   */
  selectRoutes({ preferredRouteId = null, allowCash = this.allowCashFallback, remote = false, transcription = false } = {}) {
    this._rolloverCashBudget()
    const available = this.routes.filter((r) => {
      if ((r.task === 'transcription') !== transcription) return false
      if (!remote && r.telegramOnly === true) return false
      if (remote && !this._safeRemoteRoute(r)) return false
      const key = this._resolveRouteKey(r)
      if (!key) return false
      if (r.tier !== 'subscription' && r.tier !== 'cash') return false
      if (r.tier === 'cash') {
        if (!allowCash) return false
        // Metered routes without explicit pricing cannot be budgeted safely -> exclude.
        if (!this._hasValidPricing(r)) return false
        if (this.spentCashTodayUsd >= this.dailyCashBudgetUsd) return false
      }
      return true
    })

    available.sort((a, b) => {
      if (preferredRouteId) {
        if (a.id === preferredRouteId) return -1
        if (b.id === preferredRouteId) return 1
      }
      if (this.routingPolicy === 'subscription_first') {
        const aSub = a.tier === 'subscription' ? 0 : 1
        const bSub = b.tier === 'subscription' ? 0 : 1
        if (aSub !== bSub) return aSub - bSub
      }
      return (a.priority ?? 99) - (b.priority ?? 99)
    })

    return available
  }

  complete(args) {
    return this._serialize(() => this._completeInner(args))
  }

  _serialize(run, signal) {
    // Jobs, Telegram turns and transcriptions share the same daily budget and queue.
    const previous = this._completionChain
    const next = previous.then(run)
    this._completionChain = next.then(() => {}, () => {})
    if (!signal) return next
    // A queued cancellation should acknowledge immediately even behind a slow mission.
    // Once dequeued the request's own signal takes over and preserves cost accounting.
    const cancelled = new Promise((_, reject) => {
      const stop = () => reject(signal.reason)
      if (signal.aborted) return stop()
      signal.addEventListener('abort', stop, { once: true })
      previous.then(() => signal.removeEventListener('abort', stop))
    })
    return Promise.race([next, cancelled])
  }

  _safeRemoteRoute(route) {
    if (this.routes.filter(r => r.id === route.id).length !== 1) return false
    const keys = [route.vaultKey, ...(Array.isArray(route.fallbackVaultKeys) ? route.fallbackVaultKeys : [])]
    if (keys.some(key => typeof key !== 'string' || !/^[a-z0-9_]+_api_key$/.test(key))) return false
    if (typeof this._resolveRouteKey(route) !== 'string') return false
    // The dedicated DeepSeek credential is never a generic proxy key.
    if (keys.includes('deepseek_api_key') || isOfficial(route)) {
      if (!isOfficial(route) || route.vaultKey !== 'deepseek_api_key' || keys.length !== 1 || route.tier !== 'cash') return false
      if (isDeepSeekSpeech(route)) return this._hasValidPricing(route)
      if (route.task === 'transcription' || route.protocol !== 'openai') return false
      if (route.vision && route.model === 'deepseek-v4-pro') return false
    }
    if (!['openai', 'gemini'].includes(route.protocol) || typeof route.model !== 'string' || !route.model.trim()) return false
    if (route.task === 'transcription' && route.protocol !== 'openai') return false
    try {
      const url = new URL(this._validateRouteEndpoint(route))
      if (url.protocol !== 'https:' && !['127.0.0.1', '[::1]'].includes(url.hostname)) return false
      if (url.search || url.hash) return false
      // General API endpoints are metered even when the owner has a separate subscription.
      if (route.tier === 'subscription' && /^(?:api\.openai\.com|dashscope(?:-[a-z0-9-]+)?\.aliyuncs\.com)\.?$/i.test(url.hostname)) return false
    } catch { return false }
    if (route.tier === 'cash') {
      if (![route.costPer1kIn, route.costPer1kOut].every(v => Number.isFinite(v) && v > 0)) return false
      if (route.task === 'transcription' && !(Number.isFinite(route.reserveUsd) && route.reserveUsd > 0)) return false
    }
    return true
  }

  // One standalone tool call. Use the same serialized budget as chat and ASR.
  // Reserve before sending the request, including if delivery becomes ambiguous.
  lookupRemote({ routeId, web, signal, authorize, summarize = true, beforeSend }) {
    return this._serialize(async () => {
      signal.throwIfAborted()
      authorize()
      beforeSend?.()
      const route = this.selectRoutes({ remote: true }).find(r => r.id === routeId)
      if (!route) throw remoteFailure('budget')
      if (!isOfficial(route) || route.vaultKey !== 'deepseek_api_key' || route.tier !== 'cash') {
        throw remoteFailure('web_unsupported')
      }
      try { validateWeb(web) } catch { throw remoteFailure('web_input') }
      const apiKey = this._resolveRouteKey(route)
      if (this._redactText(web.value) !== web.value) throw remoteFailure('web_input')
      const fee = 0.00075
      const maxTokens = Number.isInteger(route.maxTokens) && route.maxTokens > 0 && route.maxTokens <= 16384
        ? route.maxTokens : 2048
      const reserve = this.spentCashTodayUsd + fee
      if (reserve + (summarize ? maxTokens * route.costPer1kOut / 1000 : 0) > this.dailyCashBudgetUsd) throw remoteFailure('budget')
      this.spentCashTodayUsd = reserve
      this.persistSpent?.(this.spentCashDay, reserve)
      const deadline = AbortSignal.timeout(Math.min(this.timeoutMs, 20_000))
      const guard = AbortSignal.any([signal, deadline])
      try {
        return await beforeAbort(guard, () => lookup({ fetchFn: this.fetchFn, apiKey, signal: guard, web, authorize }))
      } catch {
        signal.throwIfAborted()
        throw remoteFailure(deadline.aborted ? 'timeout' : 'web')
      }
    }, signal)
  }

  // A selected remote route is pinned. An error must never silently forward the same
  // private message to a different provider or downgrade to another paid model.
  completeRemote({ routeId, messages, effort, photo, frames = [], audio, signal, authorize, project, beforeSend, beforeDispatch }) {
    return this._serialize(async () => {
      signal.throwIfAborted()
      authorize()
      beforeSend?.()
      const eligible = this.selectRoutes({ remote: true, transcription: Boolean(audio) })
      const route = eligible.find(r => r.id === routeId)
      if (!route) {
        const paid = this.routes.some(r => r.id === routeId && r.tier === 'cash')
        throw remoteFailure(paid ? 'budget' : 'unavailable')
      }
      const apiKey = this._resolveRouteKey(route)
      const safe = this._redactMessages(messages)
      const configured = Number.isInteger(route.maxTokens) && route.maxTokens > 0 && route.maxTokens <= 16384
        ? route.maxTokens : 2048
      const maxTokens = project ? Math.min(configured, project.maxTokens) : configured
      const spent = this.spentCashTodayUsd
      const day = this.spentCashDay
      const persist = amount => {
        if (this.spentCashDay === day) this.spentCashTodayUsd = amount
        this.persistSpent?.(day, amount)
      }
      let pendingSpend
      if (route.tier === 'cash') {
        // Reserve before network access. Keep the reservation on cancellation,
        // ambiguous failures or a crash. Audio has no portable client-side tokenizer.
        const inputBound = Buffer.byteLength(JSON.stringify(safe)) + 32 * safe.length + ((photo ? 1 : 0) + frames.length) * 8192
        const reserve = isDeepSeekSpeech(route) ? 182 * route.costPerHour / 3600 : audio ? route.reserveUsd
          : (inputBound * route.costPer1kIn + maxTokens * route.costPer1kOut) / 1000
        if (project && (!(reserve <= project.maxUsd) || !(inputBound <= project.maxInput))) throw remoteFailure('budget')
        if (spent + reserve > this.dailyCashBudgetUsd) throw remoteFailure('budget')
        // A transfer can lose consent and ASR can fail local decoding.
        // Reserve once immediately before the first outbound request.
        if (beforeDispatch || isDeepSeekSpeech(route)) pendingSpend = spent + reserve
        else persist(spent + reserve)
      }

      const timeout = AbortSignal.timeout(this.timeoutMs)
      const options = { temperature: 0.2, maxTokens, effort, photo, frames,
        strictCompletion: Boolean(project), signal: AbortSignal.any([signal, timeout]) }
      const target = { ...route, baseUrl: this._validateRouteEndpoint(route) }
      let result, admitted = false
      const admit = () => {
        beforeDispatch?.()
        if (pendingSpend != null) persist(pendingSpend)
        admitted = true
      }
      try {
        result = await beforeAbort(options.signal, () => {
          if (isDeepSeekSpeech(route)) return speech({
            fetchFn: this.fetchFn, route: target, apiKey, audio, signal: options.signal, authorize, beforeUpload: admit,
          })
          admit()
          if (project) authorize()
          if (audio) return this._transcribe(target, apiKey, audio, options.signal)
          if (route.protocol === 'gemini') return this._callGemini(target, apiKey, safe, options)
          return this._callOpenAiCompatible(target, apiKey, safe, options)
        })
      } catch (error) {
        signal.throwIfAborted()
        if (timeout.aborted) throw remoteFailure('timeout')
        if (!admitted && isDeepSeekSpeech(route) && error?.code === 'decoder') throw remoteFailure('decoder')
        if (beforeDispatch && !admitted) throw error
        throw remoteFailure(audio ? 'transcription' : photo ? 'vision' : 'unavailable')
      }
      if (route.tier === 'cash') {
        if (!result.usagePresent) {
          persist(this.dailyCashBudgetUsd)
          throw remoteFailure('budget')
        }
        const cost = isDeepSeekSpeech(route) ? result.seconds * route.costPerHour / 3600
          : (result.tokensIn * route.costPer1kIn + result.tokensOut * route.costPer1kOut) / 1000
        persist(Number.isFinite(cost) ? spent + cost : this.dailyCashBudgetUsd)
        if (project && (!(cost <= project.maxUsd) || result.tokensIn > project.maxInput || result.tokensOut > maxTokens)) {
          throw remoteFailure('project_usage')
        }
        project?.recordEstimate?.(cost)
      }
      signal.throwIfAborted()
      authorize()
      if (timeout.aborted) throw remoteFailure('timeout')
      if (result.incomplete || (!audio && hasToolFrame(result.text, { allowJson: true }))) throw remoteFailure('incomplete')
      if (typeof result.text !== 'string' || !result.text.trim()) {
        throw remoteFailure(audio ? 'transcription' : 'unavailable')
      }
      return this._redactText(result.text.trim())
    }, signal)
  }

  async _transcribe(route, apiKey, audio, signal) {
    const body = new FormData()
    body.set('model', route.model)
    body.set('file', new Blob([audio.bytes], { type: audio.mime }), audio.kind === 'voice' ? 'voice.ogg' : 'video.mp4')
    const response = await this.fetchFn(`${route.baseUrl}/audio/transcriptions`, {
      method: 'POST', redirect: 'error', body, signal,
      headers: { authorization: `Bearer ${apiKey}` },
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw remoteFailure('transcription')
    }
    const data = await readResponseJsonBounded(response, 256 * 1024)
    return normalizedUsage(data?.text, data?.usage?.input_tokens, data?.usage?.output_tokens)
  }

  async _completeInner({
    messages,
    temperature = 0.2,
    maxTokens = 1024,
    preferredRouteId = null,
  }) {
    // Cash spending is enabled exclusively by server/config construction, never by a mission payload.
    this._rolloverCashBudget()
    const candidates = this.selectRoutes({ preferredRouteId, allowCash: this.allowCashFallback })
    if (candidates.length === 0) {
      const err = new Error('No eligible LLM route available (check subscription keys or cash gate)')
      err.code = 'LLM_NO_ELIGIBLE_ROUTE'
      throw err
    }

    const errors = []
    let cashUsageAborted = false
    for (const route of candidates) {
      if (route.tier === 'cash') {
        this._rolloverCashBudget()
        if (!this.allowCashFallback || cashUsageAborted || this.spentCashTodayUsd >= this.dailyCashBudgetUsd) continue
      }
      const apiKey = this._resolveRouteKey(route)
      if (!apiKey) continue
      let unexpectedTool = false
      try {
        const baseUrl = this._validateRouteEndpoint(route)
        const safeMessages = this._redactMessages(messages)
        const res = route.protocol === 'gemini'
          ? await this._callGemini({ ...route, baseUrl }, apiKey, safeMessages, { temperature, maxTokens })
          : await this._callOpenAiCompatible({ ...route, baseUrl }, apiKey, safeMessages, { temperature, maxTokens })

        unexpectedTool = hasToolFrame(res.text, { allowJson: true })
        if (route.tier === 'cash') {
          this._rolloverCashBudget()
          if (!res.usagePresent) {
            this.spentCashTodayUsd = Math.max(this.spentCashTodayUsd, this.dailyCashBudgetUsd)
            if (this.persistSpent) this.persistSpent(this.spentCashDay, this.spentCashTodayUsd)
            cashUsageAborted = true
            throw new Error('Cash LLM route returned no valid token usage; budget marked exhausted')
          }
        }
        const costUsd = ((res.tokensIn / 1000) * (route.costPer1kIn || 0))
          + ((res.tokensOut / 1000) * (route.costPer1kOut || 0))
        if (route.tier === 'cash') {
          this.spentCashTodayUsd += costUsd
          if (this.persistSpent) this.persistSpent(this.spentCashDay, this.spentCashTodayUsd)
        }

        // A text-only request has already run. Settle its usage above, then
        // fail the mission without trying another (possibly paid) route.
        if (unexpectedTool) {
          const ru = /[А-Яа-яЁё]/u.test(messages?.at(-1)?.content)
          const err = new Error(ru ? 'Модель вернула вызов инструмента вместо ответа. Dots не выполнил этот вызов.'
            : 'The model returned a tool request instead of an answer. Dots did not run that request.')
          err.code = 'LLM_UNEXPECTED_TOOL_REQUEST'
          throw err
        }
        return {
          routeId: route.id,
          tier: route.tier,
          model: route.model,
          text: res.text,
          tokensIn: res.tokensIn,
          tokensOut: res.tokensOut,
          costUsd,
        }
      } catch (err) {
        if (unexpectedTool && err.code === 'LLM_UNEXPECTED_TOOL_REQUEST') throw err
        // Any paid-route error (HTTP 5xx, timeout/abort, malformed 2xx body, stream/parse error)
        // may have consumed unknown usage; fail closed and stop further cash candidates.
        if (route.tier === 'cash') cashUsageAborted = true
        const safeErr = this.vault?.redactor ? this.vault.redactor.redactError(err) : err
        errors.push(`${route.id}: ${safeErr.message}`)
        if (unexpectedTool) break
      }
    }

    const agg = new Error(`All LLM routes failed: ${errors.join('; ')}`)
    agg.code = 'LLM_ALL_ROUTES_FAILED'
    throw agg
  }

  async _callOpenAiCompatible(route, apiKey, messages, { temperature, maxTokens, effort, photo, frames = [], signal, strictCompletion }) {
    const endpoint = `${route.baseUrl.replace(/\/+$/, '')}/chat/completions`
    if (photo || frames.length) {
      const last = messages.at(-1)
      last.content = [
        { type: 'text', text: last.content },
        ...(photo ? [photo] : frames).map(image => ({
          type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.bytes.toString('base64')}` },
        })),
      ]
    }
    const requestSignal = signal ?? AbortSignal.timeout(this.timeoutMs)
    const res = await this.fetchFn(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: route.model,
        messages,
        ...(isOfficial(route) ? deepSeekOptions(maxTokens, effort) : effort || route.completionTokens === true
          ? { max_completion_tokens: maxTokens, ...(effort ? { reasoning_effort: effort } : {}) }
          : { temperature, max_tokens: maxTokens }),
      }),
      signal: requestSignal,
    })

    if (!res.ok) {
      const body = await readResponseTextBounded(res, 4096).catch(() => '')
      throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`)
    }

    const data = await readResponseJsonBounded(res, 2 * 1024 * 1024)
    const choice = data?.choices?.[0]
    const text = choice?.message?.content ?? ''
    const result = normalizedUsage(text, data?.usage?.prompt_tokens, data?.usage?.completion_tokens)
    // Some compatible endpoints omit the field. An explicit non-stop value
    // (including null) is never a completed answer.
    if (choice?.message?.refusal || ((strictCompletion || choice?.finish_reason !== undefined) && choice?.finish_reason !== 'stop')) {
      result.incomplete = true
    }
    return result
  }

  async _callGemini(route, apiKey, messages, { temperature, maxTokens, photo, frames = [], signal }) {
    const endpoint = `${route.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(route.model)}:generateContent`
    const systemParts = messages.filter(m => m.role === 'system').map(m => ({ text: String(m.content) }))
    const contents = messages
      .filter(m => m.role !== 'system')
      .map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(m.content) }],
      }))

    for (const image of (photo ? [photo] : frames)) {
      contents.at(-1).parts.push({ inlineData: { mimeType: image.mime, data: image.bytes.toString('base64') } })
    }
    const requestSignal = signal ?? AbortSignal.timeout(this.timeoutMs)
    const res = await this.fetchFn(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {}),
        contents,
        generationConfig: { temperature, maxOutputTokens: maxTokens },
      }),
      signal: requestSignal,
    })

    if (!res.ok) {
      const body = await readResponseTextBounded(res, 4096).catch(() => '')
      throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`)
    }

    const data = await readResponseJsonBounded(res, 2 * 1024 * 1024)
    const candidate = data?.candidates?.[0]
    const text = (candidate?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('')
    const usage = data?.usageMetadata
    const result = normalizedUsage(text, usage?.promptTokenCount, usage?.candidatesTokenCount + (usage?.thoughtsTokenCount ?? 0))
    if (candidate?.finishReason !== undefined && candidate.finishReason !== 'STOP') result.incomplete = true
    return result
  }
}
