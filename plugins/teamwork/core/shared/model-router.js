/**
 * Self-contained Cross-Model & Cross-Provider Execution Router for `@local/dsh-teamwork`.
 *
 * Supports all configured DSH providers and models (`zai-54`, `qwen-token-plan-individual`,
 * `openai`, `google`, `venice`, `deepseek-official`, `deepseek-account`, plus external
 * `agent-hub` orchestrators & subagents like `agent-hub:antigravity`, `agent-hub:codex`,
 * `agent-hub:claude-code`), effort/token negotiation, and cross-model gate selection.
 */

import { getOptionalService } from './cordis-utils.js'

const EXTERNAL_CLI_DRIVERS = new Set(['acp', 'codex', 'claude-code', 'cli-exec', 'cli'])

const EFFORT_LADDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

const EFFORT_OUTPUT_DEFAULTS = Object.freeze({
  off: 16_384,
  none: 16_384,
  minimal: 16_384,
  low: 16_384,
  medium: 32_768,
  high: 65_536,
  xhigh: 65_536,
  max: 98_304,
  ultra: 131_072,
})

const TIER_EFFORT_MAP = Object.freeze({
  inherit: undefined,
  flash_lite: 'low',
  flash: 'medium',
  pro: 'high',
})

const PROVIDER_TIER_PREFERENCES = Object.freeze({
  google: {
    flash_lite: ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon'],
    flash: ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon'],
    pro: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen'],
  },
  openai: {
    flash_lite: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol'],
    flash: ['gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6-luna'],
    pro: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra'],
  },
  'qwen-token-plan-individual': {
    flash_lite: ['qwen3.6-flash', 'qwen3.8-flash', 'deepseek-v4.1-flash'],
    flash: ['qwen3.8-flash', 'qwen3.7-plus', 'qwen3.8-max'],
    pro: ['qwen4-max', 'qwen3.8-max', 'qwen3.7-max'],
  },
  'zai-54': {
    flash_lite: ['glm-5.4'],
    flash: ['glm-5.4'],
    pro: ['glm-5.4'],
  },
  zai: {
    flash_lite: ['glm-5.3', 'glm-5.2', 'glm-5.4'],
    flash: ['glm-5.4', 'glm-5.3'],
    pro: ['glm-5.4', 'glm-5.3'],
  },
  venice: {
    flash_lite: ['deepseek-v4-1-flash-1214-unrestricted:include_venice_system_prompt=false'],
    flash: ['deepseek-v4-1-flash-1214-unrestricted:include_venice_system_prompt=false'],
    pro: ['deepseek-v4-1-flash-1214-unrestricted:include_venice_system_prompt=false'],
  },
  'deepseek-official': {
    flash_lite: ['deepseek-flash', 'deepseek-chat'],
    flash: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat'],
    pro: ['deepseek-v4-pro', 'deepseek-reasoner', 'deepseek-flash'],
  },
  'deepseek-account': {
    flash_lite: ['deepseek-flash', 'deepseek-chat'],
    flash: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat'],
    pro: ['deepseek-v4-pro', 'deepseek-reasoner', 'deepseek-flash'],
  },
})

/**
 * Clamp and negotiate output budget safely without exceeding model capability.
 */
export function resolveOutputBudget(effort, requestedMaxTokens, modelInfo) {
  const modelCap = Number.isSafeInteger(modelInfo?.maxTokens) && modelInfo.maxTokens >= 512
    ? modelInfo.maxTokens
    : null
  if (Number.isSafeInteger(requestedMaxTokens) && requestedMaxTokens >= 256) {
    return modelCap ? Math.min(requestedMaxTokens, modelCap) : requestedMaxTokens
  }
  const key = typeof effort === 'string' && effort !== 'auto' ? effort.toLowerCase() : 'medium'
  const desired = EFFORT_OUTPUT_DEFAULTS[key] ?? 32_768
  return modelCap ? Math.min(desired, modelCap) : desired
}

/**
 * Match desired reasoningEffort against advertised supported efforts; returns undefined
 * when unsupported or omitted so adapters never reject unknown effort tokens like `xhigh`.
 */
export function matchSupportedEffort(desiredEffort, efforts = [], defaultEffort = null) {
  if (!desiredEffort || desiredEffort === 'auto') {
    if (!Array.isArray(efforts) || efforts.length === 0) return undefined
    const ids = efforts.map(e => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
    if (defaultEffort && ids.includes(defaultEffort)) return defaultEffort
    return undefined
  }
  if (!Array.isArray(efforts) || efforts.length === 0) {
    return desiredEffort === 'xhigh' ? 'high' : desiredEffort
  }
  const ids = efforts.map(e => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
  if (ids.length === 0) return undefined
  const lower = String(desiredEffort).toLowerCase()
  const exact = ids.find(id => id.toLowerCase() === lower)
  if (exact) return exact

  const idx = EFFORT_LADDER.indexOf(lower)
  if (idx >= 0) {
    for (let dist = 1; dist < EFFORT_LADDER.length; dist++) {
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
  return defaultEffort && ids.includes(defaultEffort) ? defaultEffort : ids[0]
}

/**
 * Detect whether a provider/route is an external CLI/ACP orchestrator (e.g. antigravity, codex, claude-code).
 */
export function isExternalRoute(providerId, hubMetaById = new Map()) {
  if (!providerId) return false
  const id = String(providerId)
  if (id.startsWith('agent-hub:')) return true
  const meta = hubMetaById.get(id)
  if (meta && (meta.isExternalCli || EXTERNAL_CLI_DRIVERS.has(meta.driver))) return true
  return /^(?:antigravity|codex|claude-code|acp)$/i.test(id)
}

/**
 * Discover all available routes from `ctx.llm`, `agentDefaultModel`, `parent.model.current()`,
 * and optional `ctx.localAgentHub`.
 */
export async function discoverRoutes(ctx, { parent = null, signal = null } = {}) {
  const routes = []
  const hubMetaById = new Map()
  const hub = getOptionalService(ctx, 'localAgentHub')
  if (hub) {
    try {
      const hubProviders = typeof hub.listProviders === 'function' ? (hub.listProviders() ?? []) : []
      const hubCatalog = typeof hub.getCatalog === 'function' ? hub.getCatalog() : null
      const catalogProviders = hubCatalog?.providers && typeof hubCatalog.providers === 'object' ? hubCatalog.providers : {}
      for (const p of hubProviders) {
        if (!p || !p.id || p.enabled === false) continue
        const driver = String(p.kind ?? p.driver ?? 'openai-compat')
        const isExternalCli = EXTERNAL_CLI_DRIVERS.has(driver)
        const models = Array.isArray(catalogProviders[p.id]?.models) ? catalogProviders[p.id].models : []
        const meta = {
          id: p.id,
          displayName: p.displayName || p.id,
          driver,
          isExternalCli,
          supportsSubagent: Boolean(p.supportsSubagent ?? p.roles?.subagent),
          subagentProviderName: p.subagentProviderName || `agent-hub:${p.id}`,
          defaultModel: p.defaultModel || models[0]?.id || '',
          models,
        }
        hubMetaById.set(p.id, meta)
        if (meta.supportsSubagent) {
          routes.push({
            provider: meta.subagentProviderName,
            model: meta.defaultModel || p.id,
            source: 'agent-hub-subagent',
            external: true,
            nativeToolsSupported: false,
            efforts: [],
          })
        }
      }
    } catch {
      // Ignore transient hub metadata errors.
    }
  }

  let parentSelection = null
  try {
    const sel = parent?.model?.current?.()
    if (sel?.provider && sel?.model) {
      parentSelection = {
        provider: String(sel.provider),
        model: String(sel.model),
        ...(sel.reasoningEffort ? { reasoningEffort: String(sel.reasoningEffort) } : {}),
      }
    }
  } catch {
    parentSelection = null
  }

  let defaultSelection = null
  try {
    const dm = getOptionalService(ctx, 'agentDefaultModel')
    const sel = dm?.currentSelection?.()
    if (sel?.provider && sel?.model) {
      defaultSelection = {
        provider: String(sel.provider),
        model: String(sel.model),
        ...(sel.reasoningEffort ? { reasoningEffort: String(sel.reasoningEffort) } : {}),
      }
    }
  } catch {
    defaultSelection = null
  }

  const llm = getOptionalService(ctx, 'llm')
  if (llm) {
    let providerEntries = []
    try {
      if (typeof llm.listConfigurableProviders === 'function') {
        providerEntries = (await llm.listConfigurableProviders()) ?? []
      } else if (typeof llm.listProviders === 'function') {
        providerEntries = llm.listProviders() ?? []
      }
    } catch {
      providerEntries = typeof llm.listProviders === 'function' ? (llm.listProviders() ?? []) : []
    }

    for (const prov of providerEntries) {
      if (!prov?.id) continue
      const meta = hubMetaById.get(prov.id)
      const external = isExternalRoute(prov.id, hubMetaById)
      let models = []
      try {
        if (typeof llm.listModels === 'function') {
          models = (await llm.listModels(prov.id)) ?? []
        }
      } catch {
        models = meta?.models ?? []
      }
      for (const m of models) {
        if (!m?.id) continue
        let info = null
        try {
          if (typeof llm.resolveModel === 'function') {
            info = await llm.resolveModel(prov.id, m.id, signal ?? undefined)
          } else if (typeof llm.resolveModelInfo === 'function') {
            info = await llm.resolveModelInfo(prov.id, m.id)
          }
        } catch {
          info = null
        }
        const efforts = info?.reasoning?.efforts ?? m?.reasoning?.efforts ?? []
        const defaultEffort = info?.reasoning?.defaultEffort ?? m?.reasoning?.defaultEffort ?? null
        routes.push({
          provider: String(prov.id),
          model: String(m.id),
          source: meta ? 'agent-hub' : 'llm',
          external,
          nativeToolsSupported: !external,
          efforts,
          defaultEffort,
          maxTokens: info?.maxTokens ?? m?.maxTokens ?? null,
        })
      }
    }
  }

  return {
    parentSelection,
    defaultSelection,
    routes,
    hubMetaById,
  }
}

/**
 * Parse `<provider>/<model>` or `{ provider, model, reasoningEffort }` route spec.
 */
export function parseRouteSpec(spec) {
  if (!spec) return null
  if (typeof spec === 'string') {
    const trimmed = spec.trim()
    if (!trimmed || ['inherit', 'flash_lite', 'flash', 'pro'].includes(trimmed)) return null
    const slash = trimmed.indexOf('/')
    if (slash > 0 && slash < trimmed.length - 1) {
      return {
        provider: trimmed.slice(0, slash),
        model: trimmed.slice(slash + 1),
      }
    }
    if (trimmed.startsWith('agent-hub:')) {
      return {
        provider: trimmed,
      }
    }
    return { model: trimmed }
  }
  if (typeof spec === 'object' && (spec.provider || spec.model)) {
    return {
      ...(spec.provider ? { provider: String(spec.provider) } : {}),
      ...(spec.model ? { model: String(spec.model) } : {}),
      ...(spec.reasoningEffort ? { reasoningEffort: String(spec.reasoningEffort) } : {}),
    }
  }
  return null
}

function modelFamilyKey(provider, model) {
  const m = String(model ?? '').toLowerCase()
  if (m.includes('gemini')) return 'google-gemini'
  if (m.includes('gpt-')) return 'openai-gpt'
  if (m.includes('qwen')) return 'qwen'
  if (m.includes('glm')) return 'glm'
  if (m.includes('deepseek')) return 'deepseek'
  if (m.includes('claude')) return 'anthropic-claude'
  return `${provider}:${m}`
}

/**
 * Resolve concrete `{ provider, model, reasoningEffort?, maxTokens?, external, nativeToolsSupported }`
 * for a Teamwork role (`orchestrator`, `explorer`, `worker`, `critic`, `challenger`, `auditor`, `success_auditor`).
 *
 * Guarantees:
 * - Honors explicit `<provider>/<model>` or `{ provider, model }` selections.
 * - Maps abstract tiers (`inherit`, `flash_lite`, `flash`, `pro`) to the active provider.
 * - When `requireNativeIsolation` is true and parent is an external CLI/ACP orchestrator,
 *   prefers a healthy native `ctx.llm` route; if none exists, allows external fallback cleanly
 *   (`useFencedJsonFallback: true`) so execution never aborts.
 * - For independent gates (`critic`, `challenger`, `auditor`, `success_auditor`), prefers a
 *   cross-family native route distinct from `avoidRoute` when available.
 */
export async function resolveRoleRoute(ctx, {
  parent = null,
  role = 'worker',
  requestedModel = 'inherit',
  avoidRoute = null,
  requireNativeIsolation = true,
  signal = null,
} = {}) {
  const catalog = await discoverRoutes(ctx, { parent, signal })
  const explicit = parseRouteSpec(requestedModel)
  const tier = typeof requestedModel === 'string' && ['inherit', 'flash_lite', 'flash', 'pro'].includes(requestedModel.trim())
    ? requestedModel.trim()
    : (role === 'explorer' ? 'flash' : role === 'orchestrator' || role.includes('auditor') || role === 'critic' || role === 'challenger' ? 'pro' : 'inherit')

  const isGateRole = ['critic', 'challenger', 'auditor', 'success_auditor'].includes(role)
  const baseSelection = catalog.parentSelection ?? catalog.defaultSelection

  // 1. Explicit route specification
  if (explicit) {
    // Handle bare provider names (e.g. "agent-hub:antigravity" or a known provider id)
    const bareProviderMatch = !explicit.provider && explicit.model
      ? catalog.routes.find(r => r.provider === explicit.model)
      : null
    const provider = explicit.provider
      ?? bareProviderMatch?.provider
      ?? baseSelection?.provider
      ?? catalog.routes[0]?.provider
    const matchedByProvider = provider ? catalog.routes.find(r => r.provider === provider) : null
    const model = bareProviderMatch
      ? (bareProviderMatch.model || bareProviderMatch.provider)
      : (explicit.model ?? matchedByProvider?.model ?? (provider?.startsWith('agent-hub:') ? provider : undefined) ?? baseSelection?.model ?? catalog.routes[0]?.model)
    if (provider && model) {
      const matched = catalog.routes.find(r => r.provider === provider && r.model === model) ?? matchedByProvider
      const external = matched?.external ?? isExternalRoute(provider, catalog.hubMetaById)
      const desiredEffort = explicit.reasoningEffort ?? TIER_EFFORT_MAP[tier]
      const reasoningEffort = matchSupportedEffort(desiredEffort, matched?.efforts, matched?.defaultEffort)
      return {
        provider,
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        maxTokens: resolveOutputBudget(reasoningEffort, null, matched),
        external,
        nativeToolsSupported: !external,
        useFencedJsonFallback: external,
      }
    }
  }

  // 2. Cross-model selection for independent verification gates
  if (isGateRole && avoidRoute?.model) {
    const avoidFamily = modelFamilyKey(avoidRoute.provider, avoidRoute.model)
    const crossFamily = catalog.routes.find(r =>
      r.nativeToolsSupported && modelFamilyKey(r.provider, r.model) !== avoidFamily,
    )
    if (crossFamily) {
      const reasoningEffort = matchSupportedEffort(TIER_EFFORT_MAP.pro, crossFamily.efforts, crossFamily.defaultEffort)
      return {
        provider: crossFamily.provider,
        model: crossFamily.model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        maxTokens: resolveOutputBudget(reasoningEffort, null, crossFamily),
        external: false,
        nativeToolsSupported: true,
        useFencedJsonFallback: false,
      }
    }
  }

  // 3. Parent or default selection (with external orchestrator native fallback when isolating tools)
  const baseExternal = baseSelection ? isExternalRoute(baseSelection.provider, catalog.hubMetaById) : false
  if (requireNativeIsolation && baseExternal) {
    const healthyNative = (catalog.defaultSelection && !isExternalRoute(catalog.defaultSelection.provider, catalog.hubMetaById))
      ? catalog.defaultSelection
      : catalog.routes.find(r => r.nativeToolsSupported)
    if (healthyNative) {
      const matched = catalog.routes.find(r => r.provider === healthyNative.provider && r.model === healthyNative.model) ?? healthyNative
      const reasoningEffort = matchSupportedEffort(TIER_EFFORT_MAP[tier], matched?.efforts, matched?.defaultEffort)
      return {
        provider: healthyNative.provider,
        model: healthyNative.model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        maxTokens: resolveOutputBudget(reasoningEffort, null, matched),
        external: false,
        nativeToolsSupported: true,
        useFencedJsonFallback: false,
      }
    }
  }

  // 4. Map abstract tier onto the active provider's available models
  if (baseSelection) {
    const provRoutes = catalog.routes.filter(r => r.provider === baseSelection.provider)
    const prefs = PROVIDER_TIER_PREFERENCES[baseSelection.provider]?.[tier] ?? []
    let chosenModel = baseSelection.model
    if (tier !== 'inherit' && prefs.length > 0 && provRoutes.length > 0) {
      const hit = prefs.find(candidate => provRoutes.some(r => r.model === candidate))
      if (hit) chosenModel = hit
    }
    const matched = provRoutes.find(r => r.model === chosenModel)
    const desiredEffort = tier === 'inherit' ? baseSelection.reasoningEffort : TIER_EFFORT_MAP[tier]
    const reasoningEffort = matchSupportedEffort(desiredEffort, matched?.efforts, matched?.defaultEffort)
    return {
      provider: baseSelection.provider,
      model: chosenModel,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      maxTokens: resolveOutputBudget(reasoningEffort, null, matched),
      external: baseExternal,
      nativeToolsSupported: !baseExternal,
      useFencedJsonFallback: baseExternal,
    }
  }

  // 5. Fallback to first discovered route
  const fallback = catalog.routes[0]
  if (fallback) {
    const reasoningEffort = matchSupportedEffort(TIER_EFFORT_MAP[tier], fallback.efforts, fallback.defaultEffort)
    return {
      provider: fallback.provider,
      model: fallback.model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      maxTokens: resolveOutputBudget(reasoningEffort, null, fallback),
      external: fallback.external,
      nativeToolsSupported: fallback.nativeToolsSupported,
      useFencedJsonFallback: fallback.external,
    }
  }

  return null
}

/**
 * Safely negotiate `ctx.llm.prepareCall()` when available, validating route configuration.
 */
export async function validateRouteWithLlm(ctx, route, signal) {
  const llm = getOptionalService(ctx, 'llm')
  if (!llm || !route?.provider || !route?.model) return route
  try {
    if (typeof llm.prepareCall === 'function') {
      const prepared = await llm.prepareCall(route.provider, route.model, signal)
      const efforts = prepared?.model?.reasoning?.efforts ?? []
      const defaultEffort = prepared?.model?.reasoning?.defaultEffort ?? null
      const negotiatedEffort = route.reasoningEffort
        ? matchSupportedEffort(route.reasoningEffort, efforts, defaultEffort)
        : undefined
      return {
        ...route,
        ...(negotiatedEffort ? { reasoningEffort: negotiatedEffort } : {}),
        maxTokens: resolveOutputBudget(negotiatedEffort, route.maxTokens, prepared?.model),
      }
    }
  } catch {
    // Keep resolved route as best-effort if prepareCall is unavailable or fails on external provider.
  }
  return route
}
