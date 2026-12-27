/**
 * Host entry point for `@local/dsh-web-smart`.
 *
 * Composes:
 *  - Shared L1/L2 cache (`SmartWebCache`) and reload-safe live metrics (`TelemetryStore`)
 *  - Quota-aware Gemini Search/Extract client (`GeminiWebClient`)
 *  - Free-first cascading `SmartSearchProvider` (`smart-search`) registered on `ctx.web`
 *  - Readability + PDF + domain-adapter `SmartFetchProvider` (`smart-fetch`) registered on `ctx.web`
 *  - Targeted `WebExtractService` exposed via model-facing `web_extract` tool + conditional prompt section
 *  - Authenticated Host HTTP controller (`/api/web-smart*`) with `ctx.configEditor` persistence
 *    and `<persistDir>/runtime-config.json` mirror for standalone MCP processes
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_CONFIG, normalizeConfig, sanitizeConfigObject, serializeConfigForPatch } from './core/config.js'
import { getOptionalService, getSafeLogger } from './core/errors.js'
import { SmartWebCache } from './core/cache.js'
import { TelemetryStore } from './core/telemetry.js'
import { GeminiWebClient } from './core/gemini-client.js'
import { SmartSearchProvider } from './core/search-provider.js'
import { SmartFetchProvider } from './core/fetch-provider.js'
import { WebExtractService } from './core/extract-service.js'
import { registerPromptSection, registerWebSmartTools } from './core/tools.js'
import { WebSmartHttpController } from './core/http-controller.js'

export const name = 'web-smart'
export const inject = ['web']

const sharedStateByRoot = new WeakMap()

function getSharedState(ctx) {
  // In Cordis 4.2 the root lives at ctx[Context.root]. Reading ctx.root
  // would resolve a non-injected service named "root".
  const rootSymbol = ctx?.constructor?.root
  const root = rootSymbol ? ctx[rootSymbol] : undefined
  const key = root ?? ctx
  if (!key) return null
  let state = sharedStateByRoot.get(key)
  if (!state) {
    state = { activeRuntime: null, telemetry: new TelemetryStore() }
    sharedStateByRoot.set(key, state)
  }
  return state
}

function mergeDeep(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base
  const out = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    if (v === undefined) continue
    const baseValue = Object.prototype.hasOwnProperty.call(base, k) ? base[k] : undefined
    const baseIsPlainObject = Boolean(baseValue) && typeof baseValue === 'object' && !Array.isArray(baseValue)
    const valueIsPlainObject = Boolean(v) && typeof v === 'object' && !Array.isArray(v)
    if (baseIsPlainObject) {
      // Never let an array/null/primitive patch replace an object-shaped config
      // section: that would silently reset protected/defaulted fields.
      if (valueIsPlainObject) {
        out[k] = mergeDeep(baseValue, v)
      }
    } else if (valueIsPlainObject || Array.isArray(v)) {
      out[k] = sanitizeConfigObject(v)
    } else {
      out[k] = v
    }
  }
  return out
}

function writeRuntimeConfigMirrorBestEffort(config) {
  const persistDir = config?.cache?.persistDir
  if (typeof persistDir !== 'string' || !persistDir.trim()) return
  const targetPath = path.join(persistDir, 'runtime-config.json')
  const serialized = serializeConfigForPatch(config)
  const content = JSON.stringify(serialized, null, 2)
  try {
    const existing = fs.readFileSync(targetPath, 'utf8')
    if (existing === content) return
  } catch {
    // Missing or unreadable mirror; proceed to write.
  }
  const tmpPath = path.join(persistDir, `.tmp-config-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
  try {
    fs.mkdirSync(persistDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmpPath, targetPath)
  } catch {
    try { fs.unlinkSync(tmpPath) } catch {}
  }
}

function canPersistConfig(ctx) {
  const entry = ctx?.fiber?.entry
  const editor = getOptionalService(ctx, 'configEditor')
  return Boolean(entry !== undefined && editor !== undefined && typeof editor.edit === 'function')
}

function bindOptionalService(ctx, serviceName, disposers, bindFn) {
  // Cordis semantics (cordis 4.1.0): `ctx.get(name)` is strict — it returns undefined
  // while the providing fiber is not yet active — and reading `ctx[name]` on a fiber
  // whose `inject` list lacks `name` throws "cannot get property ... without inject".
  // On a Cordis context never fall back to the property; let `ctx.inject` wait for
  // late-activating services (`connection` depends on `credentials` and activates
  // after `web`, `tools` and `systemPrompt`, so the Host fiber used to crash here).
  // Plain objects without `get` (tests, standalone callers) keep the property path.
  const isCordisContext = typeof ctx.get === 'function'
  const available = isCordisContext ? ctx.get(serviceName) : ctx[serviceName]
  if (available) {
    const off = bindFn(ctx)
    if (typeof off === 'function') disposers.push(off)
    return
  }
  if (typeof ctx.inject === 'function') {
    try {
      const fork = ctx.inject([serviceName], (childCtx) => {
        const off = bindFn(childCtx)
        if (typeof off === 'function') {
          childCtx.effect?.(() => off)
        }
      })
      if (typeof fork?.dispose === 'function') {
        disposers.push(() => fork.dispose())
      }
    } catch {
      // Optional Host service not installed in this profile.
    }
  }
}

/**
 * Synchronously build and mount a self-contained web-smart runtime instance.
 * @param {object} ctx
 * @param {object} [rawConfig]
 * @param {object} [overrides]
 */
function initWebSmartRuntime(ctx, rawConfig = {}, overrides = {}) {
  const shared = overrides.useSharedState ? getSharedState(ctx) : null
  const defaultExpandedPersistDir = normalizeConfig({}).cache.persistDir
  let hasExplicitPersistDir = Boolean(
    typeof rawConfig?.cache?.persistDir === 'string' &&
    rawConfig.cache.persistDir.trim() &&
    normalizeConfig({ cache: { persistDir: rawConfig.cache.persistDir } }).cache.persistDir !== defaultExpandedPersistDir,
  )
  let hasExplicitUserAgent = Boolean(
    typeof rawConfig?.fetch?.userAgent === 'string' &&
    rawConfig.fetch.userAgent.trim() &&
    rawConfig.fetch.userAgent.trim() !== DEFAULT_CONFIG.fetch.userAgent,
  )
  let currentConfig = normalizeConfig(rawConfig)
  const getConfig = () => currentConfig

  const webService = overrides.webService ?? getOptionalService(ctx, 'web')
  const logger = getSafeLogger(ctx, overrides.logger)
  const cache = overrides.cache ?? new SmartWebCache(currentConfig.cache)
  const telemetry = overrides.telemetry ?? shared?.telemetry ?? new TelemetryStore()
  const geminiClient = overrides.geminiClient ?? new GeminiWebClient(currentConfig, {
    fetchImpl: overrides.geminiFetchImpl,
    env: overrides.env,
    configDir: overrides.geminiConfigDir,
    quotaStatePath: overrides.quotaStatePath,
  })
  const searchProvider = overrides.searchProvider ?? new SmartSearchProvider({
    config: currentConfig,
    cache,
    telemetry,
    geminiClient,
    webService,
    logger,
  })
  const fetchProvider = overrides.fetchProvider ?? new SmartFetchProvider({
    config: currentConfig,
    cache,
    telemetry,
    webService,
    fetchImpl: overrides.fetchImpl,
    dnsLookup: overrides.dnsLookup,
    pdfExtractor: overrides.pdfExtractor,
    logger,
  })
  const extractService = overrides.extractService ?? new WebExtractService({
    config: currentConfig,
    fetchProvider,
    geminiClient,
    cache,
    telemetry,
    logger,
  })

  // Keep standalone MCP processes synchronized with Host config.
  writeRuntimeConfigMirrorBestEffort(currentConfig)

  const isWritable = () => canPersistConfig(ctx)

  const disposers = []
  let disposed = false
  let runtimeObj = null

  const updateConfig = async (patch = {}) => {
    const cleanPatch = sanitizeConfigObject(patch)
    if (
      typeof cleanPatch?.cache?.persistDir === 'string' &&
      cleanPatch.cache.persistDir.trim() &&
      normalizeConfig({ cache: { persistDir: cleanPatch.cache.persistDir } }).cache.persistDir !== defaultExpandedPersistDir
    ) {
      hasExplicitPersistDir = true
    }
    if (typeof cleanPatch?.fetch?.userAgent === 'string' && cleanPatch.fetch.userAgent.trim()) {
      hasExplicitUserAgent = cleanPatch.fetch.userAgent.trim() !== DEFAULT_CONFIG.fetch.userAgent
    }

    const merged = mergeDeep(currentConfig, cleanPatch)
    const validated = normalizeConfig(merged)

    const entry = ctx?.fiber?.entry
    const editor = getOptionalService(ctx, 'configEditor')
    if (entry !== undefined && editor !== undefined && typeof editor.edit === 'function') {
      await editor.edit(entry, () =>
        serializeConfigForPatch(validated, {
          omitMachineDefaults: true,
          keepPersistDir: hasExplicitPersistDir,
          keepUserAgent: hasExplicitUserAgent,
        }),
      )
      if (!disposed) {
        writeRuntimeConfigMirrorBestEffort(validated)
        currentConfig = validated
        applyInMemoryConfig(validated)
      }
      return validated
    }

    currentConfig = validated
    applyInMemoryConfig(validated)
    writeRuntimeConfigMirrorBestEffort(validated)
    return currentConfig
  }

  const applyInMemoryConfig = (nextCfg) => {
    if (cache) {
      cache.enabled = nextCfg.cache.enabled
      cache.persistDir = nextCfg.cache.persistDir
      cache.maxMemoryEntries = nextCfg.cache.maxMemoryEntries
      cache.maxDiskEntries = nextCfg.cache.maxDiskEntries
    }
    geminiClient.updateConfig?.(nextCfg)
    searchProvider.updateConfig?.(nextCfg)
    fetchProvider.updateConfig?.(nextCfg)
    extractService.updateConfig?.(nextCfg)
  }

  const getLiveStatusPayload = () => {
    if (disposed && shared?.activeRuntime && shared.activeRuntime !== runtimeObj && !shared.activeRuntime.isDisposed?.()) {
      return shared.activeRuntime.http.buildStatusPayload()
    }
    return http.buildStatusPayload()
  }

  const http = overrides.http ?? new WebSmartHttpController({
    getConfig,
    onConfigUpdate: updateConfig,
    isWritable,
    getLiveStatusPayload,
    telemetry,
    geminiClient,
    cache,
    searchProvider,
    fetchProvider,
    extractService,
    webService,
  })

  const dispose = async () => {
    if (disposed) return
    disposed = true
    if (shared && shared.activeRuntime === runtimeObj) {
      shared.activeRuntime = null
    }
    const errors = []
    const pending = []

    // Run all synchronous disposers immediately (before any await) so Cordis
    // fiber reloads unregister web providers, tools, and routes on the same tick
    // and never trigger WEB_DUPLICATE_PROVIDER.
    for (const fn of [...disposers].reverse()) {
      try {
        const ret = fn?.()
        if (ret && typeof ret.then === 'function') {
          pending.push(ret)
        }
      } catch (error) {
        errors.push(error)
      }
    }

    if (pending.length > 0) {
      const settled = await Promise.allSettled(pending)
      for (const item of settled) {
        if (item.status === 'rejected') errors.push(item.reason)
      }
    }

    try {
      await fetchProvider.dispose?.()
    } catch (error) {
      errors.push(error)
    }

    try {
      await cache.close?.()
    } catch (error) {
      errors.push(error)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'web-smart cleanup failed')
  }

  try {
    if (webService) {
      if (typeof webService.registerSearchProvider === 'function') {
        const offSearch = webService.registerSearchProvider(searchProvider)
        if (typeof offSearch === 'function') disposers.push(offSearch)
      }
      if (typeof webService.registerFetchProvider === 'function') {
        const offFetch = webService.registerFetchProvider(fetchProvider)
        if (typeof offFetch === 'function') disposers.push(offFetch)
      }
    }

    // Bind optional Host services dynamically so partial compositions and tests work cleanly.
    bindOptionalService(ctx, 'tools', disposers, (targetCtx) =>
      registerWebSmartTools(targetCtx, extractService, telemetry, cache, getConfig)
    )
    bindOptionalService(ctx, 'systemPrompt', disposers, (targetCtx) =>
      registerPromptSection(targetCtx, getConfig)
    )
    bindOptionalService(ctx, 'connection', disposers, (targetCtx) =>
      http.register(targetCtx)
    )
  } catch (error) {
    void dispose().catch(() => {})
    throw error
  }

  runtimeObj = {
    getConfig,
    updateConfig,
    isWritable,
    isDisposed: () => disposed,
    liveSnapshot: getLiveStatusPayload,
    cache,
    telemetry,
    geminiClient,
    searchProvider,
    fetchProvider,
    extractService,
    http,
    dispose,
  }

  if (shared) {
    shared.activeRuntime = runtimeObj
  }

  return runtimeObj
}

/**
 * Create a self-contained web-smart runtime instance (used by integration tests and callers).
 * @param {object} ctx
 * @param {object} [rawConfig]
 * @param {object} [overrides]
 */
export async function createWebSmartRuntime(ctx, rawConfig = {}, overrides = {}) {
  return initWebSmartRuntime(ctx, rawConfig, overrides)
}

export function apply(ctx, config = {}) {
  const runtime = initWebSmartRuntime(ctx, config, { useSharedState: true })
  ctx.effect(() => () => runtime.dispose(), 'web-smart: lifecycle')
  return runtime
}
