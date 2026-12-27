/**
 * Compact, zero-dependency reference model pricing calculator (USD per 1M tokens).
 *
 * Used by the live `llm/stream` ledger to estimate USD spend for metered API-key
 * providers that do not expose a live credit-balance endpoint (e.g. OpenAI API,
 * Anthropic API, Gemini API, xAI, Mistral, custom gateways).
 *
 * Never fabricates prices for unknown models: returns `{ priced: false, usd: null }`
 * when no tariff matches, while still preserving exact token totals.
 */

const MILLION = 1_000_000

/**
 * Pattern-ordered reference tariffs (USD per 1M tokens).
 * Specific sub-models appear before broader family fallbacks.
 */
const REFERENCE_TARIFFS = [
  // OpenAI GPT-6 family (OpenAI standard pricing, checked 2026-12-16)
  { match: /(?:^|[/:])gpt-6\.(?:2|3)-astra\b/i, input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }] },
  { match: /(?:^|[/:])gpt-6-astra\b/i, input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, tiers: [{ inputTokensAbove: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }] },
  { match: /(?:^|[/:])gpt-6\.(?:1|2)-sol\b/i, input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] },
  { match: /(?:^|[/:])gpt-6-sol\b/i, input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 }] },
  { match: /(?:^|[/:])gpt-6\.1-terra\b/i, input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25, tiers: [{ inputTokensAbove: 272_000, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }] },
  { match: /(?:^|[/:])gpt-6(?:\.\d+)?-luna\b/i, input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, tiers: [{ inputTokensAbove: 272_000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }] },
  // OpenAI GPT-5 / GPT-4o / o-series
  { match: /(?:^|[/:])gpt-5(?:\.\d+)?-pro\b/i, input: 15, output: 120, cacheRead: 1.5, cacheWrite: 0 },
  { match: /(?:^|[/:])gpt-5(?:\.\d+)?-mini\b/i, input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
  { match: /(?:^|[/:])gpt-5(?:\.\d+)?-nano\b/i, input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0 },
  { match: /(?:^|[/:])gpt-5(?:\.\d+)?\b/i, input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  { match: /(?:^|[/:])gpt-4o-mini\b/i, input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
  { match: /(?:^|[/:])gpt-4o\b/i, input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 },
  { match: /(?:^|[/:])gpt-4\.1-mini\b/i, input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
  { match: /(?:^|[/:])gpt-4\.1-nano\b/i, input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  { match: /(?:^|[/:])gpt-4\.1\b/i, input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  { match: /(?:^|[/:])o3-mini\b|(?:^|[/:])o4-mini\b/i, input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
  { match: /(?:^|[/:])o3-pro\b/i, input: 20, output: 80, cacheRead: 5, cacheWrite: 0 },
  { match: /(?:^|[/:])o3\b/i, input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  { match: /(?:^|[/:])o1\b/i, input: 15, output: 60, cacheRead: 7.5, cacheWrite: 0 },
  // Anthropic Claude
  { match: /claude-opus-5/i, input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  { match: /claude-opus-4/i, input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { match: /claude-sonnet-5/i, input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  { match: /claude-sonnet-4|claude-3-7-sonnet|claude-3-5-sonnet/i, input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { match: /claude-haiku-5/i, input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  { match: /claude-haiku-4|claude-3-5-haiku/i, input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  // Google Gemini
  { match: /gemini-4/i, input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
  { match: /gemini-2\.5-pro/i, input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0, tiers: [{ inputTokensAbove: 200_000, input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 }] },
  { match: /gemini-2\.5-flash-lite/i, input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  { match: /gemini-2\.5-flash/i, input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0 },
  // DeepSeek
  { match: /deepseek-v4-pro/i, input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 },
  { match: /deepseek-(?:chat|reasoner|v3|r1)/i, input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  // xAI Grok
  { match: /grok-4\.[5-9]/i, input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
  { match: /grok-4/i, input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 0 },
  { match: /grok-3-mini/i, input: 0.3, output: 0.5, cacheRead: 0.075, cacheWrite: 0 },
  { match: /grok-3/i, input: 3, output: 15, cacheRead: 0.75, cacheWrite: 0 },
  // Moonshot / Kimi
  { match: /kimi-k/i, input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  // Mistral
  { match: /mistral-large/i, input: 2, output: 6, cacheRead: 0, cacheWrite: 0 },
  { match: /mistral-medium/i, input: 0.4, output: 2, cacheRead: 0, cacheWrite: 0 },
  { match: /mistral-small/i, input: 0.1, output: 0.3, cacheRead: 0, cacheWrite: 0 },
  // Z.AI GLM
  { match: /glm-5/i, input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
]

function finiteNonNeg(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function normalizeCustomRate(spec) {
  if (!spec || typeof spec !== 'object') return null
  const input = finiteNonNeg(spec.input)
  const output = finiteNonNeg(spec.output)
  if (input === null || output === null) return null
  const cacheRead = finiteNonNeg(spec.cacheRead) ?? input
  const cacheWrite = finiteNonNeg(spec.cacheWrite) ?? input
  const tiers = Array.isArray(spec.tiers)
    ? spec.tiers
      .filter(t => t && typeof t === 'object' && finiteNonNeg(t.inputTokensAbove) !== null)
      .map(t => ({
        inputTokensAbove: t.inputTokensAbove,
        input: finiteNonNeg(t.input) ?? input,
        output: finiteNonNeg(t.output) ?? output,
        cacheRead: finiteNonNeg(t.cacheRead) ?? cacheRead,
        cacheWrite: finiteNonNeg(t.cacheWrite) ?? cacheWrite,
      }))
      .sort((a, b) => a.inputTokensAbove - b.inputTokensAbove)
    : undefined
  return { input, output, cacheRead, cacheWrite, ...(tiers?.length ? { tiers } : {}) }
}

/** Resolve tariff rates (USD / 1M tokens) for a model, consulting custom overrides first. */
export function resolveTariff(modelId, customRates = null) {
  const cleanModel = typeof modelId === 'string' ? modelId.trim() : ''
  if (cleanModel === '') return null

  if (customRates && typeof customRates === 'object') {
    const direct = normalizeCustomRate(customRates[cleanModel] ?? customRates[cleanModel.toLowerCase()])
    if (direct) return direct
    const defaultRate = normalizeCustomRate(customRates['*'] ?? customRates.default)
    if (defaultRate) return defaultRate
    // Also support flat `{ input, output, cacheRead, cacheWrite }` directly on `target.rates`
    const flat = normalizeCustomRate(customRates)
    if (flat) return flat
  }

  for (const entry of REFERENCE_TARIFFS) {
    if (entry.match.test(cleanModel)) return entry
  }
  return null
}

/**
 * Price one `TokenUsage` measurement in USD.
 * Queries `ctx.modelPricing` first when available, falling back cleanly to the
 * bundled zero-dependency reference tariffs for standalone runs.
 * Follows DSH's disjoint token accounting (`inputTokens` is uncached input;
 * `cacheReadTokens` and `cacheWriteTokens` are reported separately).
 */
export function priceTokenUsage(modelId, usage, customRates = null, options = null) {
  const input = finiteNonNeg(usage?.inputTokens) ?? 0
  const output = finiteNonNeg(usage?.outputTokens) ?? 0
  const cacheRead = finiteNonNeg(usage?.cacheReadTokens ?? usage?.cachedInputTokens) ?? 0
  const cacheWrite = finiteNonNeg(usage?.cacheWriteTokens) ?? 0
  const reasoning = finiteNonNeg(usage?.reasoningTokens) ?? 0
  const totalTokens = finiteNonNeg(usage?.totalTokens) ?? (input + output + cacheRead + cacheWrite + reasoning)

  const cleanModel = typeof modelId === 'string' ? modelId.trim() : ''
  const modelPricing = options?.modelPricing ?? (typeof options?.priceUsage === 'function' || typeof options?.resolve === 'function' ? options : null)
  const providerId = typeof options?.providerId === 'string' && options.providerId.trim() !== '' ? options.providerId.trim() : undefined

  // Explicit per-route overrides in `model-quota` config take precedence over global catalog pricing.
  if (customRates && typeof customRates === 'object') {
    const customTariff = resolveTariff(cleanModel, customRates)
    if (customTariff) {
      return priceWithTariff(customTariff, input, output, cacheRead, cacheWrite, totalTokens)
    }
  }

  // Prefer shared Cordis `ctx.modelPricing` service from `session-cost` when available.
  if (modelPricing && cleanModel !== '') {
    try {
      if (typeof modelPricing.priceUsage === 'function') {
        const usageArg = {
          model: cleanModel,
          inputTokens: input,
          outputTokens: output,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
          ...(finiteNonNeg(usage?.totalTokens) !== null ? { totalTokens: usage.totalTokens } : {}),
        }
        let priced = providerId ? modelPricing.priceUsage({ ...usageArg, provider: providerId }) : null
        if (!priced) priced = modelPricing.priceUsage(usageArg)
        if (priced && priced.matched === true && typeof priced.totalUsd === 'number' && Number.isFinite(priced.totalUsd) && priced.totalUsd >= 0) {
          return {
            priced: true,
            usd: Math.round(priced.totalUsd * 1_000_000) / 1_000_000,
            tokens: totalTokens,
          }
        }
      } else if (typeof modelPricing.resolve === 'function') {
        const resolved = (providerId ? modelPricing.resolve(cleanModel, providerId) : null) ?? modelPricing.resolve(cleanModel)
        if (resolved && resolved.matched !== false && typeof resolved.inputPerM === 'number' && typeof resolved.outputPerM === 'number') {
          const adapted = {
            input: resolved.inputPerM,
            output: resolved.outputPerM,
            cacheRead: resolved.cachedInputPerM ?? resolved.inputPerM,
            cacheWrite: resolved.cacheWritePerM ?? resolved.inputPerM,
            ...(Array.isArray(resolved.tiers) && resolved.tiers.length > 0
              ? {
                  tiers: resolved.tiers.map(t => ({
                    inputTokensAbove: t.inputTokensAbove,
                    input: t.inputPerM ?? resolved.inputPerM,
                    output: t.outputPerM ?? resolved.outputPerM,
                    cacheRead: t.cachedInputPerM ?? resolved.cachedInputPerM ?? resolved.inputPerM,
                    cacheWrite: t.cacheWritePerM ?? resolved.cacheWritePerM ?? resolved.inputPerM,
                  })),
                }
              : {}),
          }
          return priceWithTariff(adapted, input, output, cacheRead, cacheWrite, totalTokens)
        }
      }
    } catch {
      // Fall back to local reference tariffs cleanly if service call fails
    }
  }

  const base = resolveTariff(cleanModel, null)
  if (!base) {
    return { priced: false, usd: null, tokens: totalTokens }
  }
  return priceWithTariff(base, input, output, cacheRead, cacheWrite, totalTokens)
}

function priceWithTariff(base, input, output, cacheRead, cacheWrite, totalTokens) {
  const promptTokens = input + cacheRead + cacheWrite
  let effective = base
  if (Array.isArray(base.tiers)) {
    for (const tier of base.tiers) {
      if (promptTokens > tier.inputTokensAbove) effective = tier
    }
  }

  const usd = (
    input * effective.input
    + output * effective.output
    + cacheRead * (effective.cacheRead ?? effective.input)
    + cacheWrite * (effective.cacheWrite ?? effective.input)
  ) / MILLION

  return {
    priced: true,
    usd: Number.isFinite(usd) && usd >= 0 ? Math.round(usd * 1_000_000) / 1_000_000 : 0,
    tokens: totalTokens,
  }
}
