/**
 * Cross-provider & cross-model router for `@local/dsh-swarm`.
 *
 * Self-contained per SPEC §2 (zero cross-plugin imports, zero bare `ctx.<service>`):
 *  - Discovers native `ctx.llm` providers/models (`listProviders`, `listConfigurableProviders`)
 *    and external `localAgentHub` routes (`agent-hub:*`).
 *  - Enriches model catalog with live quota remaining from `ctx.get('localModelQuota')` when present.
 *  - Maps abstract tiers (`inherit`, `flash_lite`, `flash`, `pro`) or explicit `<provider>/<model>`
 *    specs cleanly across all DSH providers (`zai-54`, `zai`, `qwen-token-plan-individual`,
 *    `openai`, `google`, `venice`, `deepseek-*`, `agent-hub:*`).
 *  - Negotiates `reasoningEffort` and `maxTokens` safely without forcing unsupported efforts.
 */

import { getOptionalService } from './shared/cordis-utils.js'

const TIER_MAP = Object.freeze({
  google: {
    flash_lite: 'gemini-4-hydrogen',
    flash: 'gemini-4-neon',
    pro: 'gemini-4-carbon',
  },
  openai: {
    flash_lite: 'gpt-6-luna',
    flash: 'gpt-6.1-terra',
    pro: 'gpt-6.3-astra',
  },
  'qwen-token-plan-individual': {
    flash_lite: 'qwen3.6-flash',
    flash: 'qwen3.8-flash',
    pro: 'qwen4-max',
  },
  'zai-54': {
    flash_lite: 'glm-5.4',
    flash: 'glm-5.4',
    pro: 'glm-5.4',
  },
  zai: {
    flash_lite: 'glm-5.3',
    flash: 'glm-5.4',
    pro: 'glm-5.4',
  },
  venice: {
    flash_lite: 'deepseek-v4-1-flash-1214-unrestricted:include_venice_system_prompt=false',
    flash: 'deepseek-v4-1-flash-1214-unrestricted:include_venice_system_prompt=false',
    pro: 'deepseek-v4-1-flash-1214-unrestricted:include_venice_system_prompt=false',
  },
  'deepseek-official': {
    flash_lite: 'deepseek-flash',
    flash: 'deepseek-flash',
    pro: 'deepseek-v4-pro',
  },
  'deepseek-account': {
    flash_lite: 'deepseek-flash',
    flash: 'deepseek-flash',
    pro: 'deepseek-v4-pro',
  },
  'agent-hub:antigravity': {
    flash_lite: 'gemini-4-hydrogen',
    flash: 'gemini-4-neon',
    pro: 'gemini-4-carbon',
  },
  'agent-hub:codex': {
    flash_lite: 'gpt-6-luna',
    flash: 'gpt-6.1-terra',
    pro: 'gpt-6.3-astra',
  },
  'agent-hub:claude-code': {
    flash_lite: 'claude-haiku',
    flash: 'claude-sonnet',
    pro: 'claude-opus',
  },
})

const TIER_NAMES = new Set(['inherit', 'flash_lite', 'flash', 'pro'])

export function isExternalOrchestratorProvider(provider) {
  return typeof provider === 'string' && (provider.startsWith('agent-hub:') || provider.startsWith('subagent_'))
}

function parseModelString(trimmed) {
  if (!trimmed) return null
  if (TIER_NAMES.has(trimmed)) return { tier: trimmed }

  if (trimmed.startsWith('agent-hub:')) {
    const slash = trimmed.indexOf('/')
    if (slash > 'agent-hub:'.length && slash < trimmed.length - 1) {
      return {
        provider: trimmed.slice(0, slash).trim(),
        model: trimmed.slice(slash + 1).trim(),
      }
    }
    return { provider: trimmed, model: undefined }
  }

  if (trimmed.startsWith('subagent_')) {
    const slash = trimmed.indexOf('/')
    if (slash > 'subagent_'.length && slash < trimmed.length - 1) {
      const hubId = trimmed.slice('subagent_'.length, slash).trim()
      return {
        provider: `agent-hub:${hubId}`,
        model: trimmed.slice(slash + 1).trim(),
      }
    }
    const hubId = trimmed.slice('subagent_'.length).trim()
    if (hubId) return { provider: `agent-hub:${hubId}`, model: undefined }
  }

  const slash = trimmed.indexOf('/')
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      provider: trimmed.slice(0, slash).trim(),
      model: trimmed.slice(slash + 1).trim(),
    }
  }
  return { model: trimmed }
}

export function normalizeModelInput(raw) {
  if (!raw) return null
  if (typeof raw === 'string') {
    return parseModelString(raw.trim())
  }
  if (typeof raw === 'object') {
    let provider = typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : undefined
    let model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined
    const reasoningEffort = typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()
      ? raw.reasoningEffort.trim()
      : undefined
    const maxTokens = Number.isSafeInteger(raw.maxTokens) && raw.maxTokens > 0 ? raw.maxTokens : undefined
    if (provider && provider.startsWith('subagent_')) {
      const hubId = provider.slice('subagent_'.length).trim()
      if (hubId) provider = `agent-hub:${hubId}`
    }
    if (model && !provider) {
      const parsedStr = parseModelString(model)
      if (parsedStr?.tier) {
        return { tier: parsedStr.tier, reasoningEffort, maxTokens }
      }
      if (parsedStr?.provider) {
        return {
          provider: parsedStr.provider,
          model: parsedStr.model,
          reasoningEffort,
          maxTokens,
        }
      }
    }
    return { provider, model, reasoningEffort, maxTokens }
  }
  return null
}

/**
 * Resolve the current parent/default model selection safely.
 */
export function resolveParentSelection(ctx, parent) {
  try {
    const current = parent?.model?.current?.()
    if (current?.provider && current?.model) {
      return {
        provider: current.provider,
        model: current.model,
        ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
      }
    }
  } catch {}
  try {
    const opts = parent?.options
    if (opts?.provider && opts?.model) {
      return {
        provider: opts.provider,
        model: opts.model,
        ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
      }
    }
  } catch {}
  try {
    const dm = getOptionalService(ctx, 'agentDefaultModel')
    const def = dm?.currentSelection?.()
    if (def?.provider && def?.model) {
      return {
        provider: def.provider,
        model: def.model,
        ...(def.reasoningEffort ? { reasoningEffort: def.reasoningEffort } : {}),
      }
    }
  } catch {}
  const llm = getOptionalService(ctx, 'llm')
  const providers = typeof llm?.listProviders === 'function' ? llm.listProviders() : []
  if (Array.isArray(providers) && providers.length > 0) {
    const first = providers[0]
    const id = first?.id ?? first
    if (typeof id === 'string' && id) {
      const tier = TIER_MAP[id]
      if (tier?.flash) return { provider: id, model: tier.flash }
      return { provider: id, model: 'default' }
    }
  }
  return { provider: 'default', model: 'inherit' }
}

/**
 * Map an abstract tier (`flash_lite`, `flash`, `pro`) to a concrete model for `provider`.
 */
export function mapTierForProvider(provider, tier, fallbackModel, discoveredModels = []) {
  if (tier === 'inherit') return fallbackModel
  const known = TIER_MAP[provider]
  if (known && known[tier]) return known[tier]
  if (provider && provider.startsWith('deepseek-')) {
    return tier === 'pro' ? 'deepseek-v4-pro' : 'deepseek-flash'
  }
  if (provider && provider.startsWith('zai')) {
    return 'glm-5.4'
  }
  if (Array.isArray(discoveredModels) && discoveredModels.length > 0) {
    const ids = discoveredModels.map(m => (typeof m === 'string' ? m : m?.id ?? m?.model)).filter(Boolean)
    if (ids.length > 0) {
      if (tier === 'flash_lite') {
        return ids.find(id => /lite|mini|hydrogen|luna|flash/i.test(id)) ?? ids[0]
      }
      if (tier === 'flash') {
        return ids.find(id => /flash|neon|terra/i.test(id)) ?? ids[0]
      }
      if (tier === 'pro') {
        return ids.find(id => /pro|max|carbon|astra|opus/i.test(id)) ?? ids[0]
      }
    }
  }
  return fallbackModel
}

/**
 * Clamp `maxTokens` safely against a model's reported context / output cap.
 */
export function resolveOutputBudget(requestedMaxTokens, modelMeta) {
  if (!Number.isSafeInteger(requestedMaxTokens) || requestedMaxTokens <= 0) return undefined
  const maxOutput = modelMeta?.maxOutputTokens ?? modelMeta?.context?.maxOutputTokens
  if (Number.isSafeInteger(maxOutput) && maxOutput > 0) {
    return Math.min(requestedMaxTokens, maxOutput)
  }
  return requestedMaxTokens
}

/**
 * Negotiate reasoningEffort cleanly without forcing unsupported efforts (e.g. `xhigh`).
 */
export function negotiateReasoningEffort(provider, model, requestedEffort, modelMeta) {
  if (!requestedEffort) return undefined
  const supported = modelMeta?.reasoningEfforts ?? modelMeta?.supportedReasoningEfforts
  if (Array.isArray(supported) && supported.length > 0) {
    if (supported.includes(requestedEffort)) return requestedEffort
    if (requestedEffort === 'xhigh' && supported.includes('max')) return 'max'
    if (requestedEffort === 'xhigh' && supported.includes('high')) return 'high'
    if (requestedEffort === 'max' && supported.includes('xhigh')) return 'xhigh'
    if (requestedEffort === 'max' && supported.includes('high')) return 'high'
    return undefined
  }
  if (provider === 'zai-54' || provider === 'zai') {
    if (requestedEffort === 'xhigh' || requestedEffort === 'max') return 'max'
    if (requestedEffort === 'minimal') return 'low'
  }
  return requestedEffort
}

function resolveExternalRouteDefaultModel(ctx, provider) {
  const hub = getOptionalService(ctx, 'localAgentHub')
  const hubId = provider.startsWith('agent-hub:') ? provider.slice('agent-hub:'.length) : provider
  if (hub) {
    try {
      const catalog = typeof hub.getCatalog === 'function' ? hub.getCatalog() : null
      const catModels = catalog?.providers?.[hubId]?.models ?? catalog?.providers?.[provider]?.models
      if (Array.isArray(catModels) && catModels.length > 0) {
        const first = catModels[0]
        const id = typeof first === 'string' ? first : (first?.id ?? first?.model)
        if (id) return id
      }
      const hubProviders = typeof hub.listProviders === 'function' ? hub.listProviders() : []
      const hit = Array.isArray(hubProviders)
        ? hubProviders.find(p => p?.id === hubId || p?.subagentProviderName === provider)
        : null
      if (hit?.defaultModel) return String(hit.defaultModel)
    } catch {}
  }
  if (TIER_MAP[provider]?.flash) return TIER_MAP[provider].flash
  return 'default'
}

/**
 * Resolve a model selection for a Swarm member (`coordinator` or worker).
 */
export async function resolveWorkerModelSelection(ctx, { parent = null, requestedModel = null, reasoningEffort = undefined, maxTokens = undefined } = {}) {
  const base = resolveParentSelection(ctx, parent)
  const parsed = normalizeModelInput(requestedModel)
  const llm = getOptionalService(ctx, 'llm')

  let targetProvider = parsed?.provider ?? base.provider
  let targetModel = parsed?.model
  let targetEffort = parsed?.reasoningEffort ?? reasoningEffort
  const targetMaxTokens = parsed?.maxTokens ?? maxTokens

  if (parsed?.tier) {
    let discovered = []
    if (llm && typeof llm.listModels === 'function') {
      try { discovered = await llm.listModels(targetProvider) } catch {}
    }
    targetModel = mapTierForProvider(targetProvider, parsed.tier, base.model, discovered)
    if (parsed.tier === 'inherit' && !targetEffort) targetEffort = base.reasoningEffort
    if (targetProvider === 'zai-54' && parsed.tier === 'flash_lite') targetEffort ??= 'low'
    if (targetProvider === 'zai-54' && parsed.tier === 'pro') targetEffort ??= 'max'
  } else if (!parsed) {
    targetModel = base.model
    targetEffort ??= base.reasoningEffort
  } else if (targetModel === undefined) {
    if (isExternalOrchestratorProvider(targetProvider)) {
      let discovered = []
      if (llm && typeof llm.listModels === 'function') {
        try { discovered = await llm.listModels(targetProvider) } catch {}
      }
      const firstDiscovered = Array.isArray(discovered) && discovered.length > 0
        ? (typeof discovered[0] === 'string' ? discovered[0] : (discovered[0]?.id ?? discovered[0]?.model))
        : null
      targetModel = firstDiscovered || resolveExternalRouteDefaultModel(ctx, targetProvider)
    } else if (targetProvider === base.provider) {
      targetModel = base.model
      targetEffort ??= base.reasoningEffort
    } else {
      targetModel = TIER_MAP[targetProvider]?.flash ?? 'default'
    }
  } else if (targetProvider === base.provider && targetModel === base.model && !targetEffort) {
    targetEffort = base.reasoningEffort
  }

  let resolvedMeta = null
  if (llm && typeof llm.resolveCallConfig === 'function' && targetProvider && targetProvider !== 'default') {
    try {
      const check = await llm.resolveCallConfig({
        provider: targetProvider,
        model: targetModel,
        ...(targetEffort ? { reasoningEffort: targetEffort } : {}),
      })
      resolvedMeta = check?.model ?? check ?? null
    } catch {
      // Retry without reasoningEffort if effort validation failed on target route
      if (targetEffort) {
        try {
          const check2 = await llm.resolveCallConfig({ provider: targetProvider, model: targetModel })
          resolvedMeta = check2?.model ?? check2 ?? null
          targetEffort = undefined
        } catch {}
      }
    }
  }

  const finalEffort = negotiateReasoningEffort(targetProvider, targetModel, targetEffort, resolvedMeta)
  const finalMaxTokens = resolveOutputBudget(targetMaxTokens, resolvedMeta)

  return {
    provider: targetProvider,
    model: targetModel,
    ...(finalEffort ? { reasoningEffort: finalEffort } : {}),
    ...(finalMaxTokens ? { maxTokens: finalMaxTokens } : {}),
  }
}

/**
 * Select a healthy native `ctx.llm` route when the parent uses an external CLI orchestrator
 * and an internal worker requires strict native tool isolation.
 */
export async function selectNativeFallbackRoute(ctx, { parent = null } = {}) {
  const base = resolveParentSelection(ctx, parent)
  if (!isExternalOrchestratorProvider(base.provider)) return base

  const dm = getOptionalService(ctx, 'agentDefaultModel')
  const def = dm?.currentSelection?.()
  if (def?.provider && !isExternalOrchestratorProvider(def.provider)) return def

  const llm = getOptionalService(ctx, 'llm')
  const providers = typeof llm?.listProviders === 'function' ? llm.listProviders() : []
  for (const p of providers) {
    const id = p?.id ?? p
    if (typeof id === 'string' && id && !isExternalOrchestratorProvider(id)) {
      const tier = TIER_MAP[id]
      if (tier?.flash) return { provider: id, model: tier.flash }
      return { provider: id, model: 'default' }
    }
  }
  return base
}

function indexQuotaByProvider(quotaSnapshot) {
  const map = new Map()
  const entries = Array.isArray(quotaSnapshot?.providers)
    ? quotaSnapshot.providers
    : Array.isArray(quotaSnapshot?.entries)
      ? quotaSnapshot.entries
      : Array.isArray(quotaSnapshot)
        ? quotaSnapshot
        : []
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue
    const key = item.provider ?? item.id ?? item.routeId
    if (!key) continue
    map.set(key, {
      status: item.status ?? (item.error ? 'error' : 'ok'),
      remainingPercent: item.remainingPercent ?? item.remainingPct ?? item.windows?.[0]?.remainingPercent ?? null,
      resetAt: item.resetAt ?? item.windows?.[0]?.resetAt ?? null,
      summary: item.summary ?? item.label ?? null,
      tier: item.plan ?? item.tier ?? null,
    })
  }
  return map
}

/**
 * Live catalog of all configured providers/models + optional quota remaining.
 * Safely degrades when `ctx.llm`, `localAgentHub`, or `localModelQuota` are absent.
 */
export async function listAvailableModels(ctx, { parent = null } = {}) {
  const current = resolveParentSelection(ctx, parent)
  const llm = getOptionalService(ctx, 'llm')
  const hub = getOptionalService(ctx, 'localAgentHub')
  const quotaSvc = getOptionalService(ctx, 'localModelQuota')

  let quotaMap = new Map()
  if (quotaSvc) {
    try {
      const snap = typeof quotaSvc.getSnapshot === 'function'
        ? await quotaSvc.getSnapshot()
        : typeof quotaSvc.snapshot === 'function'
          ? await quotaSvc.snapshot()
          : typeof quotaSvc.list === 'function'
            ? await quotaSvc.list()
            : null
      if (snap) quotaMap = indexQuotaByProvider(snap)
    } catch {
      // Optional quota service must never break model listing.
    }
  }

  const seenProviders = new Set()
  const providers = []

  const addProviderEntry = async (id, info = {}) => {
    if (!id || seenProviders.has(id)) return
    seenProviders.add(id)
    let models = Array.isArray(info.models) ? [...info.models] : []
    if (models.length === 0 && llm && typeof llm.listModels === 'function') {
      try {
        const listed = await llm.listModels(id)
        if (Array.isArray(listed)) {
          models = listed.map(m => ({
            id: typeof m === 'string' ? m : m?.id ?? m?.model,
            name: typeof m === 'string' ? m : m?.name ?? m?.id ?? m?.model,
            reasoningEfforts: m?.reasoningEfforts ?? m?.supportedReasoningEfforts ?? undefined,
          })).filter(m => m.id)
        }
      } catch {}
    }
    if (models.length === 0 && TIER_MAP[id]) {
      const unique = [...new Set(Object.values(TIER_MAP[id]))]
      models = unique.map(m => ({ id: m, name: m }))
    }
    const quota = quotaMap.get(id) ?? null
    providers.push({
      id,
      name: info.name ?? id,
      kind: isExternalOrchestratorProvider(id) ? 'agent-hub' : (info.kind ?? 'llm'),
      models,
      quota,
    })
  }

  if (llm && typeof llm.listProviders === 'function') {
    try {
      for (const p of llm.listProviders() ?? []) {
        const id = typeof p === 'string' ? p : p?.id
        await addProviderEntry(id, typeof p === 'object' ? p : {})
      }
    } catch {}
  }

  if (llm && typeof llm.listConfigurableProviders === 'function') {
    try {
      for (const p of llm.listConfigurableProviders() ?? []) {
        const id = typeof p === 'string' ? p : p?.id
        await addProviderEntry(id, typeof p === 'object' ? p : {})
      }
    } catch {}
  }

  if (hub) {
    try {
      const catalog = typeof hub.getCatalog === 'function' ? hub.getCatalog() : null
      const hubProviders = typeof hub.listProviders === 'function' ? (hub.listProviders() ?? []) : []
      for (const p of hubProviders) {
        if (!p || p.enabled === false) continue
        const routeId = p.subagentProviderName || (p.id?.startsWith('agent-hub:') ? p.id : `agent-hub:${p.id}`)
        const catModels = catalog?.providers?.[p.id]?.models ?? catalog?.providers?.[routeId]?.models ?? p.models ?? []
        await addProviderEntry(routeId, {
          name: p.name ?? routeId,
          kind: 'agent-hub',
          models: catModels.map(m => (typeof m === 'string' ? { id: m, name: m } : m)),
        })
      }
      const routes = typeof hub.listRoutes === 'function'
        ? await hub.listRoutes()
        : Array.isArray(hub.routes)
          ? hub.routes
          : []
      for (const r of routes ?? []) {
        const id = typeof r === 'string' ? r : (r?.provider ?? r?.id)
        if (id) await addProviderEntry(id, typeof r === 'object' ? r : {})
      }
    } catch {}
  }

  // Always include current active provider if not listed yet (e.g. unit test / offline mode)
  if (current?.provider && current.provider !== 'default') {
    await addProviderEntry(current.provider, {
      models: current.model ? [{ id: current.model, name: current.model }] : [],
    })
  }

  return {
    current,
    providers,
    quotaAvailable: Boolean(quotaSvc),
  }
}
