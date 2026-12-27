/**
 * Self-contained cross-model & cross-provider router for `@local/dsh-workflows`.
 *
 * Supports all DSH native providers (`zai-54`, `qwen-token-plan-individual`, `openai`,
 * `google`, `venice`, `deepseek-official`, `deepseek-account`, etc.) as well as
 * `agent-hub` orchestrators and subagent routes (`agent-hub:antigravity`,
 * `agent-hub:codex`, `agent-hub:claude-code`).
 */

import { getOptionalService } from './shared/cordis-utils.js'

const EXTERNAL_CLI_DRIVERS = new Set(['acp', 'codex', 'claude-code', 'cli-exec', 'cli'])
const ABSTRACT_TIERS = new Set(['inherit', 'flash_lite', 'flash', 'pro'])

const EFFORT_LADDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

const TIER_PREFERENCES = Object.freeze({
  flash_lite: {
    effort: 'low',
    modelPatterns: [/carbon/i, /luna/i, /3\.6[-_.]?flash/i, /flash[-_.]?lite/i, /haiku/i, /flash/i, /mini/i, /nano/i],
  },
  flash: {
    effort: 'medium',
    modelPatterns: [/hydrogen/i, /3\.8[-_.]?flash/i, /flash/i, /terra/i, /sol/i, /sonnet/i, /5\.4/i, /mini/i],
  },
  pro: {
    effort: 'high',
    modelPatterns: [/neon/i, /astra/i, /4[-_.]?max/i, /v4[-_.]?pro/i, /opus/i, /5\.4/i, /max/i, /pro/i],
  },
})

function safeCall(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

export function normalizeEffort(desired, supported = [], fallbackEffort = undefined) {
  if (!Array.isArray(supported) || supported.length === 0) {
    return desired && desired !== 'auto' ? desired : fallbackEffort
  }
  const ids = supported.map(e => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
  if (ids.length === 0) return fallbackEffort
  if (!desired || desired === 'auto') {
    return fallbackEffort && ids.includes(fallbackEffort) ? fallbackEffort : ids[Math.floor((ids.length - 1) / 2)]
  }
  const lower = String(desired).toLowerCase()
  const exact = ids.find(id => id.toLowerCase() === lower)
  if (exact) return exact

  const idx = EFFORT_LADDER.indexOf(lower)
  if (idx >= 0) {
    for (let dist = 1; dist < EFFORT_LADDER.length; dist += 1) {
      const up = EFFORT_LADDER[idx + dist]
      if (up) {
        const hit = ids.find(id => id.toLowerCase() === up)
        if (hit) return hit
      }
      const down = EFFORT_LADDER[idx - dist]
      if (down) {
        const hit = ids.find(id => id.toLowerCase() === down)
        if (hit) return hit
      }
    }
  }
  return fallbackEffort && ids.includes(fallbackEffort) ? fallbackEffort : ids[0]
}

export function resolveOutputBudget(requestedMaxTokens, effort, modelInfo = null) {
  const modelCap = Number.isSafeInteger(modelInfo?.maxTokens) && modelInfo.maxTokens >= 512
    ? modelInfo.maxTokens
    : null
  if (Number.isSafeInteger(requestedMaxTokens) && requestedMaxTokens >= 256) {
    return modelCap ? Math.min(requestedMaxTokens, modelCap) : requestedMaxTokens
  }
  const tierMap = {
    off: 16_384,
    none: 16_384,
    minimal: 16_384,
    low: 16_384,
    medium: 32_768,
    high: 65_536,
    xhigh: 65_536,
    max: 65_536,
    ultra: 98_304,
  }
  const desired = tierMap[String(effort ?? 'medium').toLowerCase()] ?? 32_768
  return modelCap ? Math.min(desired, modelCap) : desired
}

export function discoverRoutes(ctx) {
  const llm = getOptionalService(ctx, 'llm')
  const hub = getOptionalService(ctx, 'localAgentHub')
  const quota = getOptionalService(ctx, 'localModelQuota')

  const nativeProviders = []
  const hubProviders = new Map()

  if (hub) {
    const rawHubProviders = safeCall(() => (typeof hub.listProviders === 'function' ? hub.listProviders() : [])) ?? []
    for (const p of Array.isArray(rawHubProviders) ? rawHubProviders : []) {
      if (!p?.id) continue
      const driver = String(p.kind ?? p.driver ?? 'openai-compat')
      const isExternalCli = EXTERNAL_CLI_DRIVERS.has(driver)
      hubProviders.set(p.id, {
        id: p.id,
        driver,
        isExternalCli,
        enabled: p.enabled !== false,
        ready: p.ready !== false,
        supportsSubagent: Boolean(p.supportsSubagent ?? p.roles?.subagent),
        subagentProviderName: p.subagentProviderName || `agent-hub:${p.id}`,
        defaultModel: p.defaultModel || '',
        models: Array.isArray(p.models) ? p.models : [],
      })
    }
  }

  const rawProviders = safeCall(() => {
    if (typeof llm?.listConfigurableProviders === 'function') return llm.listConfigurableProviders()
    if (typeof llm?.listProviders === 'function') return llm.listProviders()
    return []
  }) ?? []

  for (const p of Array.isArray(rawProviders) ? rawProviders : []) {
    if (!p?.id) continue
    const hubMeta = hubProviders.get(p.id)
    const models = Array.isArray(p.models) ? p.models : []
    nativeProviders.push({
      id: p.id,
      models,
      isExternalCli: Boolean(hubMeta?.isExternalCli),
      transport: hubMeta?.isExternalCli ? 'external-cli' : 'native-spawn',
      supportsSubagent: Boolean(hubMeta?.supportsSubagent),
      subagentProviderName: hubMeta?.subagentProviderName ?? null,
    })
  }

  let quotaProviders = new Map()
  if (quota) {
    const overview = safeCall(() => (typeof quota.getOverview === 'function' ? quota.getOverview() : quota.overview))
    for (const entry of Array.isArray(overview?.providers) ? overview.providers : []) {
      if (entry?.id) quotaProviders.set(String(entry.id), entry)
    }
  }

  return { nativeProviders, hubProviders, quotaProviders }
}

function isProviderHealthy(providerId, quotaProviders) {
  const entry = quotaProviders.get(providerId)
  if (!entry || entry.status !== 'ok') return true
  if (entry.kind === 'balance' && entry.tone === 'critical') return false
  if (typeof entry.remainingPercent === 'number' && entry.remainingPercent <= 5) return false
  return true
}

export function resolveParentRoute(ctx, parent = null) {
  const current = safeCall(() => parent?.model?.current?.())
  if (current?.provider && current?.model) {
    return {
      provider: current.provider,
      model: current.model,
      ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
    }
  }
  if (parent?.options?.provider && parent?.options?.model) {
    return {
      provider: parent.options.provider,
      model: parent.options.model,
      ...(parent.options.reasoningEffort ? { reasoningEffort: parent.options.reasoningEffort } : {}),
    }
  }

  const defaultModelSvc = getOptionalService(ctx, 'agentDefaultModel')
  const def = safeCall(() => (typeof defaultModelSvc?.get === 'function' ? defaultModelSvc.get() : defaultModelSvc?.current?.()))
  if (def?.provider && def?.model) {
    return {
      provider: def.provider,
      model: def.model,
      ...(def.reasoningEffort ? { reasoningEffort: def.reasoningEffort } : {}),
    }
  }

  const { nativeProviders, quotaProviders } = discoverRoutes(ctx)
  for (const p of nativeProviders) {
    if (!p.isExternalCli && p.models.length > 0 && isProviderHealthy(p.id, quotaProviders)) {
      const firstModel = typeof p.models[0] === 'string' ? p.models[0] : p.models[0]?.id
      if (firstModel) return { provider: p.id, model: firstModel }
    }
  }
  for (const p of nativeProviders) {
    if (p.models.length > 0) {
      const firstModel = typeof p.models[0] === 'string' ? p.models[0] : p.models[0]?.id
      if (firstModel) return { provider: p.id, model: firstModel }
    }
  }
  return null
}

function findModelMetadata(providerEntry, modelId) {
  if (!providerEntry || !Array.isArray(providerEntry.models)) return null
  return providerEntry.models.find(m => (typeof m === 'string' ? m === modelId : m?.id === modelId)) ?? null
}

function pickModelForTier(providerEntry, tier) {
  const models = (providerEntry?.models ?? []).map(m => (typeof m === 'string' ? { id: m } : m)).filter(m => m?.id)
  if (models.length === 0) return null
  const pref = TIER_PREFERENCES[tier]
  if (pref) {
    for (const pat of pref.modelPatterns) {
      const hit = models.find(m => pat.test(m.id))
      if (hit) return hit
    }
  }
  return models[0]
}

export async function negotiateRouteCapabilities(ctx, route, parent = null, signal = undefined) {
  if (!route) return route
  const llm = getOptionalService(ctx, 'llm')
  const { nativeProviders, hubProviders } = discoverRoutes(ctx)
  const providerEntry = nativeProviders.find(p => p.id === route.provider)
  const hubEntry = hubProviders.get(route.provider)
  const modelMeta = findModelMetadata(providerEntry, route.model)

  let transport = route.transport
  if (!transport) {
    if (hubEntry?.isExternalCli) transport = 'external-cli'
    else if (hubEntry?.supportsSubagent && !providerEntry) transport = 'external-subagent'
    else transport = 'native-spawn'
  }

  let reasoningEffort = route.reasoningEffort
  let maxTokens = route.maxTokens

  const supportedEfforts = modelMeta?.reasoning?.efforts ?? modelMeta?.efforts ?? []
  if (Array.isArray(supportedEfforts) && supportedEfforts.length > 0) {
    reasoningEffort = normalizeEffort(reasoningEffort, supportedEfforts, modelMeta?.reasoning?.defaultEffort)
  }

  if (typeof llm?.prepareCall === 'function' && transport === 'native-spawn') {
    try {
      const prepared = await llm.prepareCall({
        provider: route.provider,
        model: route.model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(maxTokens ? { maxTokens } : {}),
        signal,
      })
      const cap = prepared?.capabilities ?? prepared?.metadata ?? null
      if (cap?.supportedReasoningEfforts) {
        reasoningEffort = normalizeEffort(reasoningEffort, cap.supportedReasoningEfforts, cap.defaultReasoningEffort)
      }
      if (cap?.maxOutputTokens && (!maxTokens || maxTokens > cap.maxOutputTokens)) {
        maxTokens = cap.maxOutputTokens
      }
    } catch {
      // Keep negotiated values if prepareCall rejects or is mocked.
    }
  }

  if (!maxTokens) {
    maxTokens = resolveOutputBudget(parent?.options?.maxTokens, reasoningEffort, modelMeta)
  }

  return {
    provider: route.provider,
    model: route.model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    maxTokens,
    transport,
    ...(hubEntry?.subagentProviderName ? { subagentProviderName: hubEntry.subagentProviderName } : {}),
  }
}

/**
 * Resolve a workflow agent's route from `model` (`inherit` | `flash_lite` | `flash` | `pro` |
 * `<provider>/<model>` | `{ provider, model, reasoningEffort }`), handling external `agent-hub`
 * parent orchestrators gracefully.
 */
export async function resolveWorkerRoute(ctx, { parent = null, model = null, requireNative = false, signal = undefined } = {}) {
  const { nativeProviders, hubProviders, quotaProviders } = discoverRoutes(ctx)
  const parentRoute = resolveParentRoute(ctx, parent)

  // Handle explicit object { provider, model, reasoningEffort }
  if (model && typeof model === 'object') {
    const chosen = {
      provider: model.provider || parentRoute?.provider || 'default',
      model: model.model || parentRoute?.model || 'default',
      ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
    }
    return negotiateRouteCapabilities(ctx, chosen, parent, signal)
  }

  const rawModel = typeof model === 'string' ? model.trim() : ''

  // Handle explicit "agent-hub:<id>" or "<provider>/<model>"
  if (rawModel && !ABSTRACT_TIERS.has(rawModel)) {
    if (rawModel.startsWith('agent-hub:')) {
      const hubId = rawModel.slice('agent-hub:'.length)
      const [idPart, explicitModel] = hubId.split('/', 2)
      const hubMeta = hubProviders.get(idPart)
      return negotiateRouteCapabilities(ctx, {
        provider: idPart,
        model: explicitModel || hubMeta?.defaultModel || 'default',
        transport: hubMeta?.supportsSubagent ? 'external-subagent' : (hubMeta?.isExternalCli ? 'external-cli' : 'native-spawn'),
        subagentProviderName: hubMeta?.subagentProviderName || `agent-hub:${idPart}`,
      }, parent, signal)
    }

    if (rawModel.includes('/')) {
      const slashIdx = rawModel.indexOf('/')
      const prov = rawModel.slice(0, slashIdx)
      const mod = rawModel.slice(slashIdx + 1)
      return negotiateRouteCapabilities(ctx, { provider: prov, model: mod }, parent, signal)
    }

    // Bare model ID: look up in parent provider first, then any native provider
    const parentProv = nativeProviders.find(p => p.id === parentRoute?.provider)
    if (parentProv && findModelMetadata(parentProv, rawModel)) {
      return negotiateRouteCapabilities(ctx, { provider: parentProv.id, model: rawModel }, parent, signal)
    }
    for (const p of nativeProviders) {
      if (findModelMetadata(p, rawModel)) {
        return negotiateRouteCapabilities(ctx, { provider: p.id, model: rawModel }, parent, signal)
      }
    }
    return negotiateRouteCapabilities(ctx, {
      provider: parentRoute?.provider || 'default',
      model: rawModel,
    }, parent, signal)
  }

  const tier = rawModel || 'inherit'

  // Determine candidate provider when parent is external CLI and strict native isolation is requested
  let baseRoute = parentRoute
  if (requireNative && baseRoute && hubProviders.get(baseRoute.provider)?.isExternalCli) {
    const nativeFallback = nativeProviders.find(p => !p.isExternalCli && p.models.length > 0 && isProviderHealthy(p.id, quotaProviders))
      ?? nativeProviders.find(p => !p.isExternalCli && p.models.length > 0)
    if (nativeFallback) {
      const firstModel = typeof nativeFallback.models[0] === 'string' ? nativeFallback.models[0] : nativeFallback.models[0]?.id
      if (firstModel) baseRoute = { provider: nativeFallback.id, model: firstModel }
    }
  }

  if (!baseRoute) return null

  if (tier === 'inherit') {
    return negotiateRouteCapabilities(ctx, baseRoute, parent, signal)
  }

  const providerEntry = nativeProviders.find(p => p.id === baseRoute.provider)
  const tierModel = pickModelForTier(providerEntry, tier)
  const desiredEffort = TIER_PREFERENCES[tier]?.effort
  return negotiateRouteCapabilities(ctx, {
    provider: baseRoute.provider,
    model: tierModel?.id || baseRoute.model,
    ...(desiredEffort ? { reasoningEffort: desiredEffort } : {}),
  }, parent, signal)
}
