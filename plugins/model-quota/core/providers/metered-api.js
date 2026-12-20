/**
 * Universal provider-agnostic Metered API fallback adapter (`metered-api`).
 *
 * Automatically picks up ANY newly connected remote API-key provider in DeepSeek Harness
 * (Anthropic API, Google Gemini API, Groq, xAI, Mistral, Together, Fireworks, Cerebras,
 * custom OpenAI-compatible gateways, etc.) without requiring hardcoded provider lists:
 *  - Verifies credential presence (`quota/no-key` if explicitly configured env var is missing).
 *  - Probes unknown third-party HTTPS gateways once (cached 6h) for standard balance APIs.
 *  - Surfaces live tracked spend & tokens from `llm/stream`, live `429`/`QUOTA_EXCEEDED`
 *    telemetry, and user-declared prepaid credit or periodic USD budgets!
 *  - Cleanly skips local loopback servers (Ollama/LM Studio) and web-session routes (`deepseek-account`).
 */

import { createNoKeyError } from '../http.js'
import { formatCurrency, makeSnapshot } from '../schema.js'
import {
  buildMeteredSnapshot,
  isLocalBaseURL,
  probeGatewayBilling,
  safeHttpsOrigin,
} from './metered-shared.js'

export const ADAPTER_ID = 'metered-api'

const EXCLUDED_IDS = new Set(['deepseek-account', 'ollama', 'lmstudio', 'lm-studio', 'local', 'vllm'])

export async function fetchMeteredApiQuota(target, runtime) {
  const origin = safeHttpsOrigin(target.baseURL)
  const apiKeyEnv = target.apiKeyEnv || null
  let apiKey = ''

  if (apiKeyEnv) {
    const hit = await runtime.credentials?.resolve?.(apiKeyEnv)
    apiKey = typeof hit?.value === 'string' ? hit.value.trim() : ''
  }

  // Also check stored `api-key` credential record (`llm-pi-ai/<providerId>`) when no env ref is set.
  if (!apiKey && runtime.credentials?.readRecord && target.providerId) {
    try {
      const rec = await runtime.credentials.readRecord(`llm-pi-ai/${target.providerId}`)
      if (rec?.kind === 'api-key' && typeof rec.key === 'string') {
        apiKey = rec.key.trim()
      }
    } catch {
      // ignore invalid record key grammar
    }
  }

  const now = Date.now()
  const cacheKey = target.cacheKey || `metered-api:${target.providerId}`
  const stats = runtime.ledger?.getStats?.(cacheKey, now) ?? null
  const budget = runtime.ledger?.getBudget?.(cacheKey, target) ?? null
  const telemetry = runtime.telemetry?.get?.(cacheKey) ?? null

  if (!apiKey && apiKeyEnv && !stats?.hasActivity && !budget && !telemetry) {
    throw createNoKeyError(apiKeyEnv)
  }

  // Optional 1-time safe same-origin HTTPS billing probe for unknown third-party gateways
  let gatewayBalance = null
  if (origin && apiKey && target.probeBilling !== false) {
    gatewayBalance = await probeGatewayBilling(origin, apiKey, runtime)
  }

  if (gatewayBalance) {
    const snapshot = makeSnapshot({
      providerId: target.providerId,
      adapter: ADAPTER_ID,
      providerName: target.providerName || target.providerId,
      kind: 'balance',
      plan: 'API Balance',
      balance: {
        available: gatewayBalance.available,
        currency: gatewayBalance.currency,
        total: gatewayBalance.total,
        formatted: formatCurrency(gatewayBalance.total, gatewayBalance.currency),
        breakdown: gatewayBalance.breakdown ?? [],
      },
      origin,
    })
    return { raw: { gatewayBalance }, project: () => snapshot }
  }

  const providerName = target.providerName || target.providerId
  const project = () => buildMeteredSnapshot({
    providerId: target.providerId,
    adapter: ADAPTER_ID,
    providerName,
    origin,
    plan: 'API Key',
    stats: runtime.ledger?.getStats?.(cacheKey) ?? null,
    budget: runtime.ledger?.getBudget?.(cacheKey, target) ?? null,
    telemetry: runtime.telemetry?.get?.(cacheKey) ?? null,
  })
  return { raw: { stats, budget }, project }
}

export const meteredApiAdapter = {
  id: ADAPTER_ID,
  label: 'API Usage',
  shortLabel: 'API',
  priority: 80,
  transport: 'passive',
  supportsBudget: true,
  match(descriptor, options = {}) {
    if (options?.trackMeteredApis === false) return 0
    if (!descriptor || descriptor.enabled === false) return 0
    const id = String(descriptor.providerId ?? descriptor.id ?? '').toLowerCase()
    if (id === '' || EXCLUDED_IDS.has(id)) return 0
    if (isLocalBaseURL(descriptor.baseURL)) return 0
    // Exclude OAuth-only or CLI-only routes (handled by specialized adapters or external registration)
    if (descriptor.oauth === true && !descriptor.apiKeyEnv) return 0
    if (descriptor.driver && descriptor.driver !== 'openai-compat' && !descriptor.apiKeyEnv && !descriptor.budget && !descriptor.budgetUsd) {
      return 0
    }

    const hasBudget = Boolean(descriptor.budget || (typeof descriptor.budgetUsd === 'number' && descriptor.budgetUsd > 0))
    const hasActivity = Boolean(descriptor.hasObservedUsage)
    const hasApiKeyEnv = typeof descriptor.apiKeyEnv === 'string' && descriptor.apiKeyEnv.trim() !== ''
    const hasApiKeyRecord = descriptor.hasApiKeyRecord === true

    if (hasBudget || hasActivity || hasApiKeyEnv || hasApiKeyRecord) {
      return 10
    }
    return 0
  },
  cacheKey(target) {
    const origin = safeHttpsOrigin(target.baseURL)
    if (origin && target.apiKeyEnv) {
      return `metered-api:${origin}:${target.apiKeyEnv}`
    }
    if (target.apiKeyEnv) {
      return `metered-api:${target.providerId}:${target.apiKeyEnv}`
    }
    return `metered-api:${target.providerId}`
  },
  fetch: fetchMeteredApiQuota,
}
