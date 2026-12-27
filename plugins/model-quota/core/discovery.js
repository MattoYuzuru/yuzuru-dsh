/**
 * Provider-agnostic discovery pipeline across ALL DeepSeek Harness plugins.
 *
 * Strictly obeys Cordis `ctx.get(...)` inject discipline and NEVER touches secret values:
 *  1. Official DSH Provider Directory (`ctx.get('llm').listConfigurableProviders()`)
 *     + live registered adapters (`ctx.get('llm').listProviders()`), resolving each
 *     active provider's profile generically via `settingsNs` + `settingsPath` from `loader`
 *     and inheriting `defaultBaseURL` / `nativeAuth`.
 *  2. Read-only `ctx.get('localAgentHub').listProviders()` (from `agent-hub`) and
 *     DSH core LLM loader entries (`@deepseek-ai/dsh-llm-pi-ai`,
 *     `@deepseek-ai/dsh-llm-pi-ai/provider` rows, `@deepseek-ai/dsh-llm-deepseek-api-key`).
 *  3. Credential topology (`ctx.get('credentials').listRecords()`) — non-secret `<scope>/<id>`
 *     enumeration detecting EVERY stored OAuth grant and API-key record dynamically!
 *  4. Plugin-registered external discovery sources (`localModelQuota.registerDiscoverySource`).
 *  5. Optional explicit per-route overrides (`config.providers`), budgets, and legacy Z.AI config.
 */

import { defaultRegistry } from './providers/registry.js'

/** Cordis-safe optional service getter (never falls back to uninjected `ctx[name]`). */
export function getService(ctx, name) {
  if (!ctx) return undefined
  return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
}

function buildDisabledSet(pluginConfig) {
  const set = new Set()
  const list = pluginConfig?.disabledProviders
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item === 'string' && item.trim() !== '') {
        set.add(item.trim().toLowerCase())
      }
    }
  }
  return set
}

function explicitOverridesFrom(pluginConfig = {}) {
  const hasMarkers = Boolean(pluginConfig?.hasExplicitMarkers)
  const rawApiKeyEnv = hasMarkers ? pluginConfig.explicitApiKeyEnv : pluginConfig.apiKeyEnv
  const rawBaseURL = hasMarkers ? pluginConfig.explicitBaseURL : pluginConfig.baseURL
  return {
    apiKeyEnv: typeof rawApiKeyEnv === 'string' && rawApiKeyEnv.trim() !== '' ? rawApiKeyEnv.trim() : undefined,
    baseURL: typeof rawBaseURL === 'string' && rawBaseURL.trim() !== '' ? rawBaseURL.trim() : undefined,
  }
}

/** Walk a loader entry tree (flat or nested) safely. */
function collectLoaderEntries(loader) {
  const out = []
  if (!loader || typeof loader.entries !== 'function') return out
  const visited = new Set()
  const walk = (iterable) => {
    if (!iterable || typeof iterable[Symbol.iterator] !== 'function') return
    for (const entry of iterable) {
      if (!entry || typeof entry !== 'object' || visited.has(entry)) continue
      visited.add(entry)
      out.push(entry)
      if (typeof entry.entries === 'function') {
        try { walk(entry.entries()) } catch {}
      } else if (Array.isArray(entry.children)) {
        walk(entry.children)
      }
    }
  }
  try {
    walk(loader.entries())
  } catch {
    // Defensive: loader tree may be mocked or mid-reload in tests.
  }
  return out
}

function readAtPath(obj, pathSegments) {
  if (!obj || typeof obj !== 'object') return undefined
  if (!Array.isArray(pathSegments) || pathSegments.length === 0) return obj
  let cur = obj
  for (const seg of pathSegments) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = cur[seg]
  }
  return cur && typeof cur === 'object' ? cur : undefined
}

/**
 * Inspect non-secret credential record metadata via `ctx.credentials.listRecords()`
 * (with fallback to `readRecord('llm-pi-ai/anthropic')` for minimal test mocks).
 * Returns `Map<providerId, { hasGrant: boolean, hasApiKey: boolean, scopes: string[] }>`.
 */
export async function probeCredentialTopology(ctx, preliminaryRoutes = null) {
  /** @type {Map<string, { hasGrant: boolean, hasApiKey: boolean, scopes: string[] }>} */
  const topology = new Map()
  const credentials = getService(ctx, 'credentials')
  if (!credentials) return topology

  const recordHit = (providerId, kind, scope) => {
    const id = String(providerId ?? '').trim()
    if (!id) return
    const cur = topology.get(id) ?? { hasGrant: false, hasApiKey: false, scopes: [] }
    if (kind === 'grant') cur.hasGrant = true
    if (kind === 'api-key') cur.hasApiKey = true
    if (scope && !cur.scopes.includes(scope)) cur.scopes.push(scope)
    topology.set(id, cur)
  }

  if (typeof credentials.listRecords === 'function') {
    try {
      const entries = await credentials.listRecords()
      if (Array.isArray(entries)) {
        for (const item of entries) {
          const key = String(item?.key ?? '')
          const slash = key.indexOf('/')
          if (slash <= 0) continue
          const scope = key.slice(0, slash)
          const id = key.slice(slash + 1)
          if (item?.kind === 'grant' || item?.kind === 'api-key') {
            recordHit(id, item.kind, scope)
          }
        }
        return topology
      }
    } catch {
      // Fall through to targeted probe
    }
  }

  // Fallback for minimal mock `credentials` objects without `listRecords()`
  if (typeof credentials.readRecord === 'function') {
    const candidateIds = new Set(['anthropic'])
    if (preliminaryRoutes instanceof Map) {
      for (const [id, entry] of preliminaryRoutes.entries()) {
        if (!entry.apiKeyEnv && !entry.disabled) candidateIds.add(id)
      }
    }
    for (const id of candidateIds) {
      if (!/^[a-z][a-z0-9-]*$/.test(id)) continue
      try {
        const rec = await credentials.readRecord(`llm-pi-ai/${id}`)
        if (rec?.kind === 'grant' && rec.payload) recordHit(id, 'grant', 'llm-pi-ai')
        else if (rec?.kind === 'api-key') recordHit(id, 'api-key', 'llm-pi-ai')
      } catch {
        // ignore
      }
    }
  }

  return topology
}

/**
 * Discover all configured/active provider descriptors in the running Harness profile.
 * Returns `{ targets: Map<providerId, ProviderTarget>, activeTargets: ProviderTarget[] }`.
 */
export function discoverProviders(ctx, pluginConfig = {}, {
  registry = defaultRegistry,
  credentialTopology = null,
  discoverySources = [],
  ledger = null,
  telemetry = null,
} = {}) {
  /** @type {Map<string, any>} */
  const byRoute = new Map()
  const disabledSet = buildDisabledSet(pluginConfig)
  const trackMeteredApis = pluginConfig?.trackMeteredApis !== false

  const upsert = (routeId, patch) => {
    const id = String(routeId ?? '').trim()
    if (id === '') return
    const existing = byRoute.get(id) ?? { providerId: id }
    const merged = { ...existing }
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined && v !== null && v !== '') merged[k] = v
      else if ((k === 'enabled' || k === 'oauth' || k === 'hasApiKeyRecord' || k === 'hasObservedUsage' || k === 'registered') && typeof v === 'boolean') {
        merged[k] = v
      }
    }
    byRoute.set(id, merged)
  }

  // 0. Index DSH's official configurable-provider directory (for metadata enrichment, NEVER blindly activating dormant catalog entries!)
  const llm = getService(ctx, 'llm')
  const configurableById = new Map()
  if (llm && typeof llm.listConfigurableProviders === 'function') {
    try {
      for (const item of llm.listConfigurableProviders() ?? []) {
        if (item?.provider) configurableById.set(String(item.provider), item)
      }
    } catch {
      // ignore
    }
  }

  // 1. Read-only `ctx.localAgentHub` providers + DSH core LLM loader entries (`llm-pi-ai`, `llm-pi-ai/provider`, `llm-deepseek`, and generic settingsNs index).
  const agentHub = getService(ctx, 'localAgentHub')
  if (agentHub && typeof agentHub.listProviders === 'function') {
    try {
      for (const p of agentHub.listProviders() ?? []) {
        if (!p || typeof p !== 'object' || !p.id) continue
        upsert(p.id, {
          providerName: p.displayName || p.id,
          driver: p.driver ?? p.kind,
          enabled: p.enabled !== false,
          ...(p.presetId ? { presetId: p.presetId } : {}),
          ...(p.command ? { command: p.command } : {}),
          ...(p.baseURL ? { baseURL: p.baseURL } : {}),
          ...(p.apiKeyEnv ? { apiKeyEnv: p.apiKeyEnv } : {}),
          source: 'agent-hub',
        })
      }
    } catch {
      // Isolate broken localAgentHub provider list
    }
  }

  const loader = getService(ctx, 'loader')
  const loaderConfigById = new Map()
  const loaderEntries = collectLoaderEntries(loader)
  for (const entry of loaderEntries) {
    const opts = entry?.options
    if (!opts || opts.disabled) continue
    const pkgName = String(opts.name ?? '')
    const entryId = String(opts.id ?? '')
    const cfg = opts.config
    if (entryId && cfg && typeof cfg === 'object') {
      loaderConfigById.set(entryId, cfg)
    }
    if (!cfg || typeof cfg !== 'object') continue

    // `@deepseek-ai/dsh-llm-pi-ai` dict
    if (pkgName === '@deepseek-ai/dsh-llm-pi-ai' || entryId === 'llm-pi-ai') {
      const providers = cfg.providers
      if (providers && typeof providers === 'object') {
        for (const [routeId, spec] of Object.entries(providers)) {
          if (!spec || typeof spec !== 'object') continue
          upsert(routeId, {
            providerName: spec.displayName || undefined,
            baseURL: spec.baseURL,
            apiKeyEnv: spec.apiKeyEnv,
            api: spec.api,
            enabled: true,
            source: 'llm-pi-ai',
          })
        }
      }
    }

    // `@deepseek-ai/dsh-llm-pi-ai/provider` single-row provider (DSH 0.3+)
    if (pkgName === '@deepseek-ai/dsh-llm-pi-ai/provider' && typeof cfg.provider === 'string' && cfg.provider.trim() !== '') {
      upsert(cfg.provider, {
        providerName: cfg.displayName || undefined,
        baseURL: cfg.baseURL,
        apiKeyEnv: cfg.apiKeyEnv,
        api: cfg.api,
        enabled: true,
        source: 'llm-pi-ai-row',
      })
    }

    // `@deepseek-ai/dsh-llm-deepseek-api-key`
    if (pkgName === '@deepseek-ai/dsh-llm-deepseek-api-key' || entryId === 'llm-deepseek') {
      upsert('deepseek-official', {
        providerName: 'DeepSeek API',
        baseURL: cfg.baseURL || 'https://api.deepseek.com',
        apiKeyEnv: cfg.apiKeyEnv || 'DEEPSEEK_API_KEY',
        enabled: true,
        source: 'llm-deepseek',
      })
    }
  }

  // 2. Inspect live registered LLM adapters (`ctx.get('llm').listProviders()`).
  //    For EVERY live route (including future/third-party adapter plugins!), enrich generically
  //    from `configurableById` + `loaderConfigById[settingsNs][...settingsPath]`.
  if (llm && typeof llm.listProviders === 'function') {
    try {
      for (const info of llm.listProviders() ?? []) {
        if (!info?.id) continue
        const routeId = String(info.id)
        const cfgMeta = configurableById.get(routeId)
        let profilePatch = {}
        if (cfgMeta?.settingsNs) {
          const nsCfg = loaderConfigById.get(cfgMeta.settingsNs)
          const profile = readAtPath(nsCfg, cfgMeta.settingsPath)
          if (profile) {
            profilePatch = {
              baseURL: typeof profile.baseURL === 'string' ? profile.baseURL : undefined,
              apiKeyEnv: typeof profile.apiKeyEnv === 'string' ? profile.apiKeyEnv : undefined,
              api: typeof profile.api === 'string' ? profile.api : undefined,
              providerName: typeof profile.displayName === 'string' ? profile.displayName : undefined,
            }
          }
        }
        upsert(routeId, {
          ...profilePatch,
          providerName: profilePatch.providerName || info.name || cfgMeta?.displayName || routeId,
          registered: true,
          enabled: true,
        })
      }
    } catch {
      // ignore
    }
  }

  // 3. External plugin-registered discovery sources (`localModelQuota.registerDiscoverySource`).
  for (const sourceFn of discoverySources) {
    if (typeof sourceFn !== 'function') continue
    try {
      const contributed = sourceFn(ctx, pluginConfig)
      if (!Array.isArray(contributed)) continue
      for (const item of contributed) {
        if (!item || typeof item !== 'object') continue
        const id = item.providerId ?? item.id
        if (!id) continue
        upsert(id, { ...item, source: item.source || 'external' })
      }
    } catch {
      // Isolate broken external discovery sources.
    }
  }

  // 4. Enrich discovered routes with DSH configurable-provider defaults & non-secret credential topology!
  for (const [id, entry] of [...byRoute.entries()]) {
    const cfgMeta = configurableById.get(id)
    const topo = credentialTopology instanceof Map ? credentialTopology.get(id) : null
    const patch = {}

    if (cfgMeta) {
      if (!entry.baseURL && typeof cfgMeta.defaultBaseURL === 'string' && cfgMeta.defaultBaseURL.trim() !== '') {
        patch.baseURL = cfgMeta.defaultBaseURL
      }
      if (!entry.providerName && typeof cfgMeta.displayName === 'string' && cfgMeta.displayName.trim() !== '') {
        patch.providerName = cfgMeta.displayName
      }
      if (!entry.apiKeyEnv && Array.isArray(cfgMeta.nativeAuth?.env) && cfgMeta.nativeAuth.env.length > 0) {
        // Never overwrite an OAuth route's keyless state with an ambient env name!
        const isOAuthRoute = Boolean(topo?.hasGrant || cfgMeta.nativeAuth.oauth === true)
        if (!isOAuthRoute) {
          patch.apiKeyEnv = cfgMeta.nativeAuth.env[0]
        }
      }
    }

    if (topo?.hasGrant && !entry.apiKeyEnv && entry.oauth !== false) {
      patch.oauth = true
    }
    if (topo?.hasApiKey && !entry.apiKeyEnv && !topo.hasGrant) {
      patch.hasApiKeyRecord = true
    }
    if (pluginConfig.anthropicHasOAuth === true && id === 'anthropic' && !entry.apiKeyEnv && entry.oauth !== false) {
      patch.oauth = true
    }

    if (Object.keys(patch).length > 0) upsert(id, patch)
  }

  // 5. Apply explicit legacy top-level `model-quota` config (`apiKeyEnv`, `baseURL`) to Z.AI routes
  //    ONLY when explicitly supplied by the user, or synthesize default `zai` in standalone legacy mode
  //    when no discovery sources (`loader`/`llm`) exist.
  const explicit = explicitOverridesFrom(pluginConfig)
  const legacyZaiPatch = {
    ...(explicit.apiKeyEnv ? { apiKeyEnv: explicit.apiKeyEnv } : {}),
    ...(explicit.baseURL ? { baseURL: explicit.baseURL } : {}),
  }
  const hasExplicitLegacy = Object.keys(legacyZaiPatch).length > 0
  const hasDiscoverySources = Boolean(loader || llm || agentHub || discoverySources.length > 0)

  if (hasExplicitLegacy || (byRoute.size === 0 && !hasDiscoverySources)) {
    let touchedZai = false
    for (const [id, entry] of byRoute.entries()) {
      if (registry.resolveId(entry, { trackMeteredApis }) === 'zai') {
        if (hasExplicitLegacy) upsert(id, legacyZaiPatch)
        touchedZai = true
      }
    }
    if (!touchedZai) {
      upsert('zai', {
        providerName: 'Z.AI GLM Coding Plan',
        baseURL: explicit.baseURL || 'https://api.z.ai',
        apiKeyEnv: explicit.apiKeyEnv || 'ZAI_API_KEY',
        enabled: true,
        source: 'default',
      })
    }
  }

  // 6. Optional explicit per-route overrides in `model-quota` config (`config.providers`).
  if (pluginConfig.providers && typeof pluginConfig.providers === 'object') {
    for (const [routeId, override] of Object.entries(pluginConfig.providers)) {
      if (!override || typeof override !== 'object') continue
      upsert(routeId, { ...override, source: 'config' })
    }
  }

  // 7. Finalize adapter resolution, disabledProviders suppression, cache keys & adapter metadata.
  const targets = new Map()
  for (const [id, rawEntry] of byRoute.entries()) {
    let entry = rawEntry
    // Check if ledger or live telemetry already has data for this route (enables passive tracking!)
    let adapterObj = registry.resolve(entry, { trackMeteredApis })
    if (!adapterObj && (ledger || telemetry)) {
      const probeKey = registry.cacheKeyFor({ ...entry, providerId: id, adapter: 'metered-api' })
      const hasData = Boolean(
        (probeKey && ledger?.hasAccountData?.(probeKey))
        || (probeKey && telemetry?.has?.(probeKey)),
      )
      if (hasData) {
        entry = { ...entry, hasObservedUsage: true }
        adapterObj = registry.resolve(entry, { trackMeteredApis })
      }
    }

    const resolvedAdapterId = adapterObj?.id ?? null
    const isDisabled = disabledSet.has(id.toLowerCase())
      || (resolvedAdapterId !== null && disabledSet.has(resolvedAdapterId.toLowerCase()))
      || entry.enabled === false
    const activeAdapterObj = isDisabled ? null : adapterObj
    const adapter = activeAdapterObj?.id ?? null
    const providerName = normalizeDisplayName(entry.providerName, id, activeAdapterObj ?? adapterObj)
    const target = {
      ...entry,
      providerId: id,
      providerName,
      shortLabel: resolveShortLabel(providerName, id, activeAdapterObj),
      supportsBudget: Boolean(activeAdapterObj?.supportsBudget),
      adapterPriority: activeAdapterObj?.priority ?? 99,
      enabled: isDisabled ? false : (entry.enabled !== false),
      disabled: isDisabled,
      adapter,
      cacheKey: adapter ? registry.cacheKeyFor({ ...entry, providerId: id, adapter }) : null,
    }
    targets.set(id, target)
  }

  // Deduplicate enabled quota-capable targets by cacheKey for background polling & UI switcher.
  const seenKeys = new Map()
  for (const target of targets.values()) {
    if (!target.adapter || target.enabled === false) continue
    const prev = seenKeys.get(target.cacheKey)
    if (!prev || (!prev.registered && target.registered)) {
      seenKeys.set(target.cacheKey, target)
    }
  }

  const activeTargets = [...seenKeys.values()].sort((a, b) => {
    if (a.adapterPriority !== b.adapterPriority) return a.adapterPriority - b.adapterPriority
    return a.providerId.localeCompare(b.providerId)
  })

  return { targets, activeTargets }
}

/** Build or resolve a target when the client asks for a specific (or default) route. */
export function resolveTargetForRequest(discovered, providerId, pluginConfig = {}, {
  registry = defaultRegistry,
  defaultSelection = null,
} = {}) {
  const cleanId = typeof providerId === 'string' ? providerId.trim() : ''
  const disabledSet = buildDisabledSet(pluginConfig)
  const trackMeteredApis = pluginConfig?.trackMeteredApis !== false

  if (cleanId && discovered.targets.has(cleanId)) {
    const hit = discovered.targets.get(cleanId)
    if (hit.disabled || hit.enabled === false) {
      return { ...hit, adapter: null, cacheKey: null }
    }
    return hit
  }

  if (cleanId) {
    const lowerId = cleanId.toLowerCase()
    const base = {
      providerId: cleanId,
      ...(lowerId === 'anthropic' && pluginConfig.anthropicHasOAuth === true ? { oauth: true } : {}),
    }
    const resolvedObj = registry.resolve(base, { trackMeteredApis })
    const resolvedAdapter = resolvedObj?.id ?? null
    if (disabledSet.has(lowerId) || (resolvedAdapter && disabledSet.has(resolvedAdapter.toLowerCase()))) {
      return {
        providerId: cleanId,
        providerName: friendlyName(cleanId, resolvedObj),
        shortLabel: resolveShortLabel(friendlyName(cleanId, resolvedObj), cleanId, resolvedObj),
        supportsBudget: false,
        adapter: null,
        cacheKey: null,
        disabled: true,
      }
    }
    const explicit = explicitOverridesFrom(pluginConfig)
    let baseURL
    let apiKeyEnv
    if (resolvedAdapter === 'zai') {
      const isCn = lowerId.includes('-cn') || lowerId.includes('bigmodel')
      baseURL = explicit.baseURL || (isCn ? 'https://open.bigmodel.cn' : 'https://api.z.ai')
      apiKeyEnv = explicit.apiKeyEnv || (baseURL === 'https://open.bigmodel.cn' ? 'ZAI_CODING_CN_API_KEY' : 'ZAI_API_KEY')
    }
    const providerName = friendlyName(cleanId, resolvedObj)
    const target = {
      providerId: cleanId,
      providerName,
      shortLabel: resolveShortLabel(providerName, cleanId, resolvedObj),
      supportsBudget: Boolean(resolvedObj?.supportsBudget),
      adapter: resolvedAdapter,
      ...(baseURL !== undefined ? { baseURL } : {}),
      ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
    }
    target.cacheKey = resolvedAdapter ? registry.cacheKeyFor(target) : null
    return target
  }

  // No provider specified (default `/api/model-quota` call):
  // 1. Prefer the user's configured default model provider if it is quota-capable (prevents Hero-screen Z.AI flash!).
  if (defaultSelection?.provider) {
    const defHit = discovered.targets.get(defaultSelection.provider)
    if (defHit && defHit.adapter && !defHit.disabled && defHit.enabled !== false) {
      return defHit
    }
  }
  // 2. Otherwise prefer Z.AI (preserves legacy standalone behavior) or first active target.
  const zai = discovered.activeTargets.find(t => t.adapter === 'zai')
  return zai ?? discovered.activeTargets[0] ?? null
}

function normalizeDisplayName(rawName, providerId, adapterObj) {
  const clean = typeof rawName === 'string' ? rawName.trim() : ''
  // Replace raw slug-like names (e.g. "zai", "openai-codex", "deepseek-official") with human titles.
  if (clean === '' || clean.toLowerCase() === String(providerId).toLowerCase()) {
    return friendlyName(providerId, adapterObj)
  }
  if (adapterObj?.id === 'codex' && /^openai codex/i.test(clean)) return 'OpenAI Codex'
  return clean
}

function friendlyName(providerId, adapterObj) {
  if (adapterObj && adapterObj.id !== 'metered-api' && adapterObj.label) {
    return adapterObj.label
  }
  const slug = String(providerId || '')
  return slug
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, ch => ch.toUpperCase())
}

function resolveShortLabel(providerName, providerId, adapterObj) {
  if (adapterObj && adapterObj.id !== 'metered-api' && adapterObj.shortLabel) {
    return adapterObj.shortLabel
  }
  const label = String(providerName || providerId || '').replace(/\s+API$/i, '').trim()
  return label.length > 14 ? `${label.slice(0, 13)}…` : (label || String(providerId || ''))
}
