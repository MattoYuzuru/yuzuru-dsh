/**
 * Direct HTTPS Cloud LLM Client with `subscription_first` routing, Cash API gating,
 * KV-Cache-Safe 4-Tier `InjectPlan` prompt builder, and VaultBroker secret redaction.
 *
 * Route preference order:
 *  1. Subscription routes first (`qwen-token-plan-individual`, `zai-54/glm-5.4`)
 *  2. Metered cash routes (`deepseek-official`, `gemini-official`, `openai`) ONLY when
 *     explicitly permitted by `allowCashFallback` / daily cash budget gate!
 */

import { readResponseJsonBounded, readResponseTextBounded } from './http-utils.js'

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
    const direct = this.vault.get(route.vaultKey)
    if (direct) return direct
    if (Array.isArray(route.fallbackVaultKeys)) {
      for (const fallbackKey of route.fallbackVaultKeys) {
        const hit = this.vault.get(fallbackKey)
        if (hit) return hit
      }
    }
    return null
  }

  /**
   * Select ordered eligible routes honoring `subscription_first` and the cash API gate.
   */
  selectRoutes({ preferredRouteId = null, allowCash = this.allowCashFallback } = {}) {
    this._rolloverCashBudget()
    const available = this.routes.filter((r) => {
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

  async complete(args) {
    // Serialize completions per client so concurrent calls cannot all pass the cash budget
    // check before the first metered response is accounted for.
    const run = () => this._completeInner(args)
    const next = this._completionChain.then(run, run)
    this._completionChain = next.then(() => {}, () => {})
    return next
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
      try {
        const baseUrl = this._validateRouteEndpoint(route)
        const safeMessages = this._redactMessages(messages)
        const res = route.protocol === 'gemini'
          ? await this._callGemini({ ...route, baseUrl }, apiKey, safeMessages, { temperature, maxTokens })
          : await this._callOpenAiCompatible({ ...route, baseUrl }, apiKey, safeMessages, { temperature, maxTokens })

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
        // Any paid-route error (HTTP 5xx, timeout/abort, malformed 2xx body, stream/parse error)
        // may have consumed unknown usage; fail closed and stop further cash candidates.
        if (route.tier === 'cash') cashUsageAborted = true
        const safeErr = this.vault?.redactor ? this.vault.redactor.redactError(err) : err
        errors.push(`${route.id}: ${safeErr.message}`)
      }
    }

    const agg = new Error(`All LLM routes failed: ${errors.join('; ')}`)
    agg.code = 'LLM_ALL_ROUTES_FAILED'
    throw agg
  }

  async _callOpenAiCompatible(route, apiKey, messages, { temperature, maxTokens }) {
    const endpoint = `${route.baseUrl.replace(/\/+$/, '')}/chat/completions`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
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
          temperature,
          max_tokens: maxTokens,
        }),
        signal: controller.signal,
      })

      if (!res.ok) {
        const body = await readResponseTextBounded(res, 4096).catch(() => '')
        throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`)
      }

      const data = await readResponseJsonBounded(res, 2 * 1024 * 1024)
      const text = data?.choices?.[0]?.message?.content ?? ''
      const rawIn = data?.usage?.prompt_tokens
      const rawOut = data?.usage?.completion_tokens
      const tokensIn = Number(rawIn)
      const tokensOut = Number(rawOut)
      const usagePresent = rawIn !== undefined && rawIn !== null && rawOut !== undefined && rawOut !== null
        && Number.isFinite(tokensIn) && Number.isFinite(tokensOut) && tokensIn >= 0 && tokensOut >= 0
      return { text, tokensIn: usagePresent ? tokensIn : 0, tokensOut: usagePresent ? tokensOut : 0, usagePresent }
    } finally {
      clearTimeout(timer)
    }
  }

  async _callGemini(route, apiKey, messages, { temperature, maxTokens }) {
    const endpoint = `${route.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(route.model)}:generateContent`
    const systemParts = messages.filter(m => m.role === 'system').map(m => ({ text: String(m.content) }))
    const contents = messages
      .filter(m => m.role !== 'system')
      .map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(m.content) }],
      }))

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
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
        signal: controller.signal,
      })

      if (!res.ok) {
        const body = await readResponseTextBounded(res, 4096).catch(() => '')
        throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`)
      }

      const data = await readResponseJsonBounded(res, 2 * 1024 * 1024)
      const text = (data?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('')
      const rawIn = data?.usageMetadata?.promptTokenCount
      const rawOut = data?.usageMetadata?.candidatesTokenCount
      const tokensIn = Number(rawIn)
      const tokensOut = Number(rawOut)
      const usagePresent = rawIn !== undefined && rawIn !== null && rawOut !== undefined && rawOut !== null
        && Number.isFinite(tokensIn) && Number.isFinite(tokensOut) && tokensIn >= 0 && tokensOut >= 0
      return { text, tokensIn: usagePresent ? tokensIn : 0, tokensOut: usagePresent ? tokensOut : 0, usagePresent }
    } finally {
      clearTimeout(timer)
    }
  }
}
