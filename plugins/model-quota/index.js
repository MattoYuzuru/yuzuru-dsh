/**
 * Host half of the universal Model Quota bundle (`@local/dsh-model-quota`).
 *
 * Provider-agnostic, event-driven quota engine for DeepSeek Harness:
 *  - Dynamically discovers all configured providers via DSH's official provider directory
 *    (`ctx.llm.listConfigurableProviders()`, `ctx.llm.listProviders()`), non-secret
 *    credential topology (`ctx.credentials.listRecords()`), read-only `ctx.localAgentHub`,
 *    DSH LLM loader entries (`llm-pi-ai`, `llm-pi-ai/provider`, `llm-deepseek`), and
 *    plugin-registered sources.
 *  - Resolves every provider through a dynamic, self-describing `QuotaRegistry`
 *    supporting native quota/balance adapters (Antigravity, Codex, Claude Code, OpenAI API,
 *    Z.AI GLM, Qwen Token Plan, DeepSeek, OpenRouter, Copilot, Kimi, Moonshot, MiniMax),
 *    an automatic `metered-api` fallback for any newly added API-key provider, and runtime
 *    `localModelQuota.registerAdapter(...)` extensions.
 *  - Observes `llm/stream` in read-only pass-through mode for automatic post-turn refresh,
 *    live token/USD spend & prepaid/periodic budget tracking (`UsageLedger`), and instant
 *    429/`QUOTA_EXCEEDED` alerts.
 *  - Pushes live updates to both sibling plugins (`localModelQuota.subscribe(cb)`) and
 *    browser clients (`GET /api/model-quota?stream=1` SSE), schedules reset-boundary wakeups,
 *    and keeps secrets strictly inside the Host.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { SnapshotDiskCache } from './core/cache.js'
import {
  discoverProviders,
  getService,
  probeCredentialTopology,
  resolveTargetForRequest,
} from './core/discovery.js'
import { isAuthErrorCode, isTimeoutError } from './core/http.js'
import { UsageLedger } from './core/ledger.js'
import { priceTokenUsage } from './core/pricing.js'
import { createDefaultRegistry } from './core/providers/registry.js'
import { ALLOWED_ZAI_ORIGINS, normalizeZaiQuota, ZAI_QUOTA_PATH } from './core/providers/zai.js'
import { fetchSession, sessionAvailable, usesSession } from './core/qwen-session.js'
import { attachStreamObserver } from './core/stream-observer.js'
import { install as installRemoteStream } from './core/transport/follow.js'

let CordisService = null
try {
  const mod = await import('@deepseek-ai/cordis')
  if (typeof mod?.Service === 'function') CordisService = mod.Service
} catch {
  // Standalone test runtime without @deepseek-ai/cordis installed
}

let DefaultTypertRemoteService = null
try {
  const mod = await import('@deepseek-ai/dsh-typert-protocol')
  if (typeof mod?.TypertRemoteService === 'function') DefaultTypertRemoteService = mod.TypertRemoteService
} catch {
  // Standalone test runtime without @deepseek-ai/dsh-typert-protocol installed
}

let Schema = null
try {
  const mod = await import('@deepseek-ai/schemastery')
  if (typeof mod?.default?.object === 'function') Schema = mod.default
} catch {
  // Standalone test runtime without @deepseek-ai/schemastery installed
}

const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const ROUTE_PATH = '/api/model-quota'
export const REMOTE_SERVICE_NAME = 'localModelQuotaStream'
const EVENT_DEBOUNCE_MS = 400
const MAX_BACKGROUND_CONCURRENCY = 3
const BACKOFF_BASE_MS = 15_000
const BACKOFF_MAX_MS = 15 * 60_000
const RESET_WAKEUP_PAD_MS = 2_500
const MIN_RESET_WAKEUP_MS = 2_000

function toJsonRecord(value) {
  return JSON.parse(JSON.stringify(value))
}

const DEFAULTS = {
  refreshMs: 3 * 60_000,
  timeoutMs: 10_000,
  minRefreshCooldownMs: 12_000,
  startupDelayMs: 300,
  postTurnRefreshDelayMs: 2_000,
  allowCodexRpc: true,
  allowKeychain: false,
  diskCache: true,
  trackMeteredApis: true,
}

export const inject = ['credentials', 'connection']

/**
 * Optional Schemastery Config schema for Harness Plugin Settings UI.
 * Legacy override fields (`apiKeyEnv`, `baseURL`) intentionally omit `.default()`
 * and `.pattern()` so saving unrelated settings never injects synthetic Z.AI overrides.
 */
export const Config = Schema
  ? Schema.object({
      refreshMs: Schema.number().step(1).min(30_000).max(2_147_483_647).default(DEFAULTS.refreshMs)
        .description('Background quota polling interval in milliseconds.'),
      timeoutMs: Schema.number().step(1).min(100).max(120_000).default(DEFAULTS.timeoutMs)
        .description('Upstream HTTP / CLI quota request timeout in milliseconds.'),
      minRefreshCooldownMs: Schema.number().step(1).min(0).max(300_000).default(DEFAULTS.minRefreshCooldownMs)
        .description('Minimum interval between automatic popover/tab/post-turn refreshes in milliseconds.'),
      startupDelayMs: Schema.number().step(1).min(0).max(60_000).default(DEFAULTS.startupDelayMs)
        .description('Delay after plugin mount before starting deferred background refresh.'),
      postTurnRefreshDelayMs: Schema.number().step(1).min(0).max(60_000).default(DEFAULTS.postTurnRefreshDelayMs)
        .description('Debounce delay after a model turn finishes before refreshing its quota automatically.'),
      trackMeteredApis: Schema.boolean().default(DEFAULTS.trackMeteredApis)
        .description('Automatically track connected API-key providers without a native balance API (spend, optional USD budget, and 429 alerts).'),
      allowCodexRpc: Schema.boolean().default(DEFAULTS.allowCodexRpc)
        .description('Allow Codex CLI `app-server --stdio` fallback when OAuth token is expired.'),
      allowKeychain: Schema.boolean().default(DEFAULTS.allowKeychain)
        .description('Opt-in macOS Keychain lookup for Claude Code credentials (disabled by default to avoid Keychain prompts).'),
      diskCache: Schema.boolean().default(DEFAULTS.diskCache)
        .description('Persist sanitized non-secret quota snapshots and usage ledger locally for instant cold startup.'),
      disabledProviders: Schema.array(Schema.string()).default([])
        .description('Provider route IDs or adapter IDs to exclude from quota polling and UI.'),
      providers: Schema.dict(Schema.any())
        .description('Optional per-route overrides (e.g. budgetUsd, budgetPeriod, adminKeyEnv, region, cookieEnv, quotaHost, command, enabled, adapter, rates).'),
      apiKeyEnv: Schema.string()
        .description('Optional legacy Z.AI API key environment variable override.'),
      baseURL: Schema.string()
        .description('Optional legacy Z.AI origin override (https://api.z.ai or https://open.bigmodel.cn).'),
    })
  : undefined

/**
 * Legacy-compatible Z.AI normalizer export.
 * @param {object} body - Raw Z.AI quota response body.
 * @param {string} [origin] - Z.AI origin URL.
 */
export function normalize(body, origin = 'https://api.z.ai') {
  return normalizeZaiQuota(body, { origin })
}

function validateConfig(config = {}) {
  const raw = config && typeof config === 'object' ? config : {}

  // Optional legacy `apiKeyEnv`: treat undefined / null / '' as unset; validate non-empty strings & reject non-strings.
  let explicitApiKeyEnv
  if (raw.apiKeyEnv !== undefined && raw.apiKeyEnv !== null) {
    if (typeof raw.apiKeyEnv !== 'string') {
      throw new Error('model-quota: apiKeyEnv must be a POSIX identifier')
    }
    const trimmed = raw.apiKeyEnv.trim()
    if (trimmed !== '') {
      if (!REF_PATTERN.test(trimmed)) {
        throw new Error('model-quota: apiKeyEnv must be a POSIX identifier')
      }
      explicitApiKeyEnv = trimmed
    }
  }

  // Optional legacy `baseURL`: treat undefined / null / '' as unset; validate non-empty strings & reject non-strings.
  let explicitBaseURL
  if (raw.baseURL !== undefined && raw.baseURL !== null) {
    if (typeof raw.baseURL !== 'string') {
      throw new Error('model-quota: baseURL must be the HTTPS origin of Z.AI or BigModel')
    }
    const trimmed = raw.baseURL.trim()
    if (trimmed !== '') {
      const origin = trimmed.replace(/\/$/, '')
      if (!ALLOWED_ZAI_ORIGINS.has(origin)) {
        throw new Error('model-quota: baseURL must be the HTTPS origin of Z.AI or BigModel')
      }
      explicitBaseURL = origin
    }
  }

  if (raw.quotaPath !== undefined && raw.quotaPath !== ZAI_QUOTA_PATH) {
    throw new Error('model-quota: quotaPath must select the Z.AI quota endpoint')
  }

  const refreshMs = raw.refreshMs ?? DEFAULTS.refreshMs
  const timeoutMs = raw.timeoutMs ?? DEFAULTS.timeoutMs
  const minRefreshCooldownMs = raw.minRefreshCooldownMs ?? DEFAULTS.minRefreshCooldownMs
  const startupDelayMs = raw.startupDelayMs ?? DEFAULTS.startupDelayMs
  const postTurnRefreshDelayMs = raw.postTurnRefreshDelayMs ?? DEFAULTS.postTurnRefreshDelayMs

  for (const [name, value, min, max] of [
    ['refreshMs', refreshMs, 30_000, 2_147_483_647],
    ['timeoutMs', timeoutMs, 100, 120_000],
    ['minRefreshCooldownMs', minRefreshCooldownMs, 0, 300_000],
    ['startupDelayMs', startupDelayMs, 0, 60_000],
    ['postTurnRefreshDelayMs', postTurnRefreshDelayMs, 0, 60_000],
  ]) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`model-quota: ${name} must be an integer from ${min} to ${max}`)
    }
  }

  const disabledProviders = Array.isArray(raw.disabledProviders)
    ? raw.disabledProviders.filter(v => typeof v === 'string' && v.trim() !== '').map(v => v.trim())
    : []

  const cacheDir = raw.cacheDir === null || raw.cacheDir === ''
    ? null
    : typeof raw.cacheDir === 'string' && raw.cacheDir.trim() !== ''
      ? raw.cacheDir.trim()
      : undefined

  return {
    ...raw,
    hasExplicitMarkers: true,
    explicitApiKeyEnv,
    explicitBaseURL,
    apiKeyEnv: explicitApiKeyEnv ?? 'ZAI_API_KEY',
    baseURL: explicitBaseURL ?? 'https://api.z.ai',
    refreshMs,
    timeoutMs,
    minRefreshCooldownMs,
    startupDelayMs,
    postTurnRefreshDelayMs,
    trackMeteredApis: raw.trackMeteredApis !== false,
    allowCodexRpc: raw.allowCodexRpc !== false,
    allowKeychain: raw.allowKeychain === true,
    diskCache: raw.diskCache !== false && cacheDir !== null,
    cacheDir,
    disabledProviders,
  }
}

/** Bound and redact error messages so no secret can ever cross the Host boundary. */
function sanitizeError(error, target, legacyMode) {
  const rawCode = error?.quotaCode
  if (rawCode === 'quota/no-key') {
    const ref = error.apiKeyEnv || target.apiKeyEnv || 'API_KEY'
    return {
      code: legacyMode ? 'model-quota/no-key' : 'quota/no-key',
      apiKeyEnv: ref,
      message: `Credential "${ref}" is not configured`,
    }
  }
  if (rawCode === 'quota/no-auth') {
    return {
      code: 'quota/no-auth',
      message: typeof error?.message === 'string' && error.message.length <= 240
        ? error.message
        : `${target.providerName || target.providerId} is not signed in.`,
    }
  }
  const msg = typeof error?.message === 'string' ? error.message : ''
  const httpMatch = /returned HTTP (\d{3})\./.exec(msg)
  const safeMessage = httpMatch
    ? `The quota endpoint returned HTTP ${httpMatch[1]}.`
    : msg.includes('rejected the quota request')
      ? 'The provider rejected the quota request.'
      : isTimeoutError(error)
        ? 'The quota request timed out.'
        : 'Could not read quota from the provider.'
  return {
    code: legacyMode ? 'model-quota/upstream' : 'quota/upstream',
    message: safeMessage,
  }
}

async function runWithConcurrency(items, concurrency, fn) {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array(items.length)
  let nextIdx = 0
  const workers = Array.from({ length: limit }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      try {
        results[idx] = { status: 'fulfilled', value: await fn(items[idx], idx) }
      } catch (reason) {
        results[idx] = { status: 'rejected', reason }
      }
    }
  })
  await Promise.all(workers)
  return results
}

export function apply(ctx, config = {}, runtimeOptions = {}) {
  const settings = validateConfig(config)
  const RemoteServiceBase = runtimeOptions?.TypertRemoteService ?? DefaultTypertRemoteService

  /** Instance-scoped dynamic adapter registry (built-ins + runtime plugin registrations). */
  const registry = createDefaultRegistry()
  /** External plugin-registered discovery source callbacks. */
  const discoverySources = new Set()
  /** Per-cacheKey entry storing raw fetch result + projection closure + backoff state. */
  const cache = new Map()
  /** Instance-scoped adapter metadata cache (Qwen secToken/subscription, Claude Keychain, gateway probes). */
  const providerState = new Map()
  /** Live stream telemetry per cacheKey (recent 429 rate-limit / quota-exhausted signals). */
  const telemetry = new Map()
  /** In-process change subscribers (`localModelQuota.subscribe`). */
  const changeListeners = new Set()
  /** Gateway Remote Stream subscribers (`localModelQuotaStream/follow`). */
  const streamListeners = new Set()
  /** Debounced post-turn refresh timers per cacheKey. */
  const postTurnTimers = new Map()

  let disposed = false
  let revision = 0
  let resetWakeupTimer = null
  let cachedDiscovery = null
  let boundAgentHub = null
  let boundModelPricing = null

  function invalidateDiscovery() {
    cachedDiscovery = null
  }

  function currentModelPricing() {
    return boundModelPricing ?? getService(ctx, 'modelPricing') ?? null
  }

  const unsubRegistry = registry.subscribe(() => {
    invalidateDiscovery()
  })

  // Resolve disk cache & usage ledger safely: activate `~/.dsh/cache/model-quota` ONLY in live Cordis Host
  // (never inside `node --test` or isolated benchmarks unless an isolated `cacheDir` is explicitly supplied!).
  const isLiveHost = CordisService !== null
    && typeof ctx.provide === 'function'
    && process.env.NODE_TEST_CONTEXT === undefined
    && settings.cacheDir === undefined
  const allowNativeQwenSession = isLiveHost
  const resolvedCacheDir = settings.diskCache
    ? (settings.cacheDir !== undefined
        ? settings.cacheDir
        : (isLiveHost ? join(homedir(), '.dsh', 'cache', 'model-quota') : null))
    : null
  const diskCache = resolvedCacheDir ? new SnapshotDiskCache({ cacheDir: resolvedCacheDir, registry }) : null
  const ledger = new UsageLedger({ cacheDir: resolvedCacheDir })
  ledger.loadSync()

  function getEntry(cacheKey) {
    let entry = cache.get(cacheKey)
    if (!entry) {
      entry = {
        status: 'idle',
        refreshing: false,
        fetchedAt: 0,
        lastAttemptAt: 0,
        hydratedFromDisk: false,
        project: null,
        error: null,
        inFlight: null,
        controller: null,
        target: null,
        adapterId: null,
        consecutiveFailures: 0,
        nextRetryAt: 0,
        retryAfterUntil: 0,
        signingIn: false,
        loginFailed: false,
      }
      cache.set(cacheKey, entry)
    }
    return entry
  }

  // Hydrate last-known non-secret snapshots synchronously (<1ms) for instant cold-boot UI.
  if (diskCache) {
    const hydrated = diskCache.loadSync()
    for (const [cacheKey, record] of hydrated.entries()) {
      const entry = getEntry(cacheKey)
      entry.status = 'ok'
      entry.fetchedAt = record.fetchedAt
      entry.project = record.project
      entry.adapterId = record.adapter
      entry.hydratedFromDisk = true
      entry.error = null
    }
  }

  // Non-secret credential topology cache (re-probed whenever credentials or adapters change —
  // completely replacing the old single-provider permanent-false `ensureAnthropicOAuthProbed`!).
  let credentialTopology = new Map()
  let topologyEpoch = 0
  let probedEpoch = -1
  let topologyInFlight = null

  function invalidateCredentialTopology() {
    topologyEpoch += 1
    invalidateDiscovery()
  }

  async function ensureCredentialTopologyProbed() {
    if (disposed) return credentialTopology
    if (probedEpoch === topologyEpoch && !topologyInFlight) return credentialTopology
    if (!topologyInFlight) {
      const targetEpoch = topologyEpoch
      topologyInFlight = (async () => {
        try {
          const prelim = currentDiscovery()
          const next = await probeCredentialTopology(ctx, prelim.targets)
          if (!disposed) {
            credentialTopology = next
            probedEpoch = targetEpoch
            invalidateDiscovery()
          }
        } catch {
          if (!disposed) probedEpoch = targetEpoch
        } finally {
          topologyInFlight = null
        }
        // If another topology change happened while probing, re-probe once.
        if (!disposed && probedEpoch !== topologyEpoch) {
          return ensureCredentialTopologyProbed()
        }
        return credentialTopology
      })()
    }
    return topologyInFlight
  }

  function discoveryConfig() {
    const anth = credentialTopology.get('anthropic')
    return anth?.hasGrant ? { ...settings, anthropicHasOAuth: true } : settings
  }

  function currentDiscovery() {
    if (cachedDiscovery) return cachedDiscovery
    cachedDiscovery = discoverProviders(ctx, discoveryConfig(), {
      registry,
      credentialTopology,
      discoverySources: [...discoverySources],
      ledger,
      telemetry,
    })
    return cachedDiscovery
  }

  function defaultSelection() {
    try {
      const dm = getService(ctx, 'agentDefaultModel')
      const sel = dm?.currentSelection?.()
      if (sel && sel.provider && sel.model) {
        return {
          provider: String(sel.provider),
          model: String(sel.model),
          ...(sel.reasoningEffort ? { reasoningEffort: String(sel.reasoningEffort) } : {}),
        }
      }
    } catch {
      // ignore
    }
    return null
  }

  function safeProject(projectFn, modelId) {
    try {
      return projectFn(modelId)
    } catch {
      return null
    }
  }

  function aliasesForTarget(target, discovered) {
    const set = new Set()
    if (target?.providerId) set.add(target.providerId)
    if (target?.cacheKey && discovered?.targets instanceof Map) {
      for (const candidate of discovered.targets.values()) {
        if (candidate?.cacheKey === target.cacheKey && candidate.providerId) {
          set.add(candidate.providerId)
        }
      }
    }
    return [...set]
  }

  function buildAvailableProviders(discovered) {
    return discovered.activeTargets.map((target) => {
      const entry = target.cacheKey ? cache.get(target.cacheKey) : null
      const snap = entry?.project ? safeProject(entry.project, null) : null
      return {
        id: target.providerId,
        name: target.providerName,
        shortLabel: target.shortLabel,
        adapter: target.adapter,
        supportsBudget: Boolean(target.supportsBudget),
        cacheKey: target.cacheKey ?? null,
        aliases: aliasesForTarget(target, discovered),
        status: entry?.status ?? 'idle',
        fetchedAt: entry?.fetchedAt ?? 0,
        summary: snap?.summary ?? null,
        plan: snap?.plan ?? null,
      }
    })
  }

  function emitChange({ type = 'snapshot', providerId = null, cacheKey = null } = {}) {
    if (disposed) return
    revision += 1
    const timestamp = Date.now()
    const event = { type, revision, providerId, cacheKey, timestamp }

    for (const listener of [...changeListeners]) {
      try { listener(event) } catch {}
    }

    if (streamListeners.size > 0) {
      const discovered = currentDiscovery()
      const payload = toJsonRecord({
        type,
        revision,
        providerId,
        cacheKey,
        timestamp,
        defaultSelection: defaultSelection(),
        availableProviders: buildAvailableProviders(discovered),
      })
      for (const listener of [...streamListeners]) {
        try { listener({ id: revision, type: 'update', payload }) } catch {}
      }
    }
  }

  /** Schedule a single `.unref()`'d wakeup right after the earliest upcoming window reset. */
  function scheduleResetBoundaryWakeup() {
    if (resetWakeupTimer) {
      clearTimeout(resetWakeupTimer)
      resetWakeupTimer = null
    }
    if (disposed) return

    const now = Date.now()
    const horizon = now + settings.refreshMs
    let earliestReset = Infinity
    let earliestTarget = null

    const discovered = currentDiscovery()
    for (const target of discovered.activeTargets) {
      if (!target.cacheKey) continue
      const entry = cache.get(target.cacheKey)
      if (!entry?.project || entry.status !== 'ok') continue
      const snap = safeProject(entry.project, null)
      if (!snap) continue
      const allWindows = [
        ...(Array.isArray(snap.windows) ? snap.windows : []),
        ...((Array.isArray(snap.secondaryGroups) ? snap.secondaryGroups : []).flatMap(g => g?.windows ?? [])),
      ]
      for (const win of allWindows) {
        const ts = win?.nextResetTime
        if (typeof ts === 'number' && Number.isFinite(ts) && ts > now && ts < horizon && ts < earliestReset) {
          earliestReset = ts
          earliestTarget = target
        }
      }
    }

    if (!earliestTarget || !Number.isFinite(earliestReset)) return
    const delayMs = Math.max(MIN_RESET_WAKEUP_MS, (earliestReset - now) + RESET_WAKEUP_PAD_MS)
    resetWakeupTimer = setTimeout(() => {
      resetWakeupTimer = null
      if (disposed) return
      const freshDiscovered = currentDiscovery()
      const currentTarget = freshDiscovered.activeTargets.find(t => t.cacheKey === earliestTarget.cacheKey)
      if (currentTarget) {
        void refreshTarget(currentTarget, { legacyMode: currentTarget.adapter === 'zai', force: false })
      }
    }, delayMs)
    resetWakeupTimer.unref?.()
  }

  /** Fetch one quota target once; concurrent callers for the same cacheKey share the request. */
  function refreshTarget(target, { legacyMode = false, force = false, login = false } = {}) {
    if (disposed || !target || !target.adapter || !target.cacheKey) return Promise.resolve()
    const adapter = registry.get(target.adapter)
    if (!adapter) return Promise.resolve()

    const entry = getEntry(target.cacheKey)
    entry.target = target
    entry.adapterId = target.adapter
    if (entry.inFlight) {
      if (login && !entry.signingIn) {
        return entry.inFlight.then(() => refreshTarget(target, { legacyMode, force, login }))
      }
      return entry.inFlight
    }
    entry.signingIn = login

    if (force) {
      entry.nextRetryAt = 0
      entry.retryAfterUntil = 0
    }

    const controller = new AbortController()
    entry.controller = controller
    entry.refreshing = true
    entry.lastAttemptAt = Date.now()

    const runtime = {
      credentials: getService(ctx, 'credentials'),
      subprocess: getService(ctx, 'subprocess'),
      timeoutMs: settings.timeoutMs,
      signal: controller.signal,
      allowCodexRpc: settings.allowCodexRpc,
      allowKeychain: settings.allowKeychain,
      providerState,
      ledger,
      telemetry,
      force,
    }

    entry.inFlight = (async () => {
      try {
        const result = (allowNativeQwenSession && (login || usesSession(target)))
          ? await fetchSession(target, runtime, login)
          : await adapter.fetch(target, runtime)
        entry.loginFailed = false
        if (controller.signal.aborted || disposed) return
        entry.project = typeof result?.project === 'function' ? result.project : null
        entry.status = 'ok'
        entry.error = null
        entry.fetchedAt = Date.now()
        entry.hydratedFromDisk = false
        entry.consecutiveFailures = 0
        entry.nextRetryAt = 0
        entry.retryAfterUntil = 0

        if (diskCache && entry.project) {
          const snap = safeProject(entry.project, null)
          diskCache.set(target.cacheKey, {
            fetchedAt: entry.fetchedAt,
            adapter: target.adapter,
            snapshot: snap,
            modelProjection: result?.modelProjection ?? null,
          })
        }
        emitChange({ type: 'snapshot', providerId: target.providerId, cacheKey: target.cacheKey })
        scheduleResetBoundaryWakeup()
      } catch (error) {
        if (controller.signal.aborted || disposed) return
        const now = Date.now()
        if (login) {
          entry.loginFailed = true
          emitChange({ type: 'snapshot', providerId: target.providerId, cacheKey: target.cacheKey })
          return // A cancelled login must leave the working account and quota intact.
        }
        const err = sanitizeError(error, target, legacyMode)
        entry.consecutiveFailures += 1
        const expBackoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * (2 ** Math.min(entry.consecutiveFailures - 1, 6)))
        const retryAfterMs = typeof error?.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
          ? error.retryAfterMs
          : 0
        const backoffMs = Math.max(expBackoff, retryAfterMs)
        entry.nextRetryAt = now + backoffMs
        if (retryAfterMs > 0) entry.retryAfterUntil = now + retryAfterMs

        if (isAuthErrorCode(err.code)) {
          entry.status = 'error'
          entry.project = null
          entry.fetchedAt = 0
          entry.hydratedFromDisk = false
          entry.error = err
          diskCache?.delete(target.cacheKey)
        } else {
          entry.status = entry.project ? 'ok' : 'error'
          entry.error = err
        }
        emitChange({ type: 'snapshot', providerId: target.providerId, cacheKey: target.cacheKey })
      } finally {
        entry.inFlight = null
        entry.signingIn = false
        entry.controller = null
        entry.refreshing = false
      }
    })()

    return entry.inFlight
  }

  /** Remove stale in-memory cache entries for providers that were disabled or removed from topology. */
  function pruneRemovedTargets(discovered) {
    const activeKeys = new Set(discovered.activeTargets.map(t => t.cacheKey).filter(Boolean))
    let removed = false
    for (const [key, entry] of [...cache.entries()]) {
      if (activeKeys.has(key)) continue
      // Only prune entries that had already bound to a target (keep cold disk entries until first full sync settles).
      if (entry.target) {
        entry.controller?.abort()
        cache.delete(key)
        telemetry.delete(key)
        const timer = postTurnTimers.get(key)
        if (timer) {
          clearTimeout(timer)
          postTurnTimers.delete(key)
        }
        removed = true
      }
    }
    return removed
  }

  async function refreshAllActive({ background = false, force = false, respectRetryAfter = false, prune = false } = {}) {
    if (disposed) return []
    if (force) invalidateDiscovery()
    await ensureCredentialTopologyProbed()
    if (disposed) return []

    const discovered = currentDiscovery()
    if (prune && pruneRemovedTargets(discovered)) {
      emitChange({ type: 'providers' })
    }

    const now = Date.now()
    const eligible = discovered.activeTargets.filter((target) => {
      if (!target || !target.adapter || !target.cacheKey) return false
      const entry = cache.get(target.cacheKey)
      if (!entry) return true
      if (force) return true
      if (respectRetryAfter && entry.retryAfterUntil > now) return false
      if (background) {
        if (entry.nextRetryAt > now) return false
        if (!entry.hydratedFromDisk && entry.status === 'ok' && entry.fetchedAt > 0 && (now - entry.fetchedAt) < settings.minRefreshCooldownMs) {
          return false
        }
      }
      return true
    })

    // Run fast HTTP/passive adapters before heavier CLI/hybrid subprocess adapters, with bounded concurrency.
    const ordered = [
      ...eligible.filter(t => !registry.isHeavyTransport(t.adapter)),
      ...eligible.filter(t => registry.isHeavyTransport(t.adapter)),
    ]

    return runWithConcurrency(ordered, MAX_BACKGROUND_CONCURRENCY, (target) => {
      if (disposed) return Promise.resolve()
      return refreshTarget(target, { legacyMode: target.adapter === 'zai', force })
    })
  }

  function buildResponse(target, modelId, discovered) {
    const availableProviders = buildAvailableProviders(discovered)
    const defSel = defaultSelection()

    if (!target || !target.adapter) {
      return {
        status: 'unsupported',
        refreshing: false,
        fetchedAt: 0,
        revision,
        snapshot: null,
        error: null,
        provider: target ? { id: target.providerId, name: target.providerName, shortLabel: target.shortLabel, adapter: null } : null,
        model: modelId || null,
        defaultSelection: defSel,
        availableProviders,
        apiKeyEnv: settings.apiKeyEnv,
        refreshMs: settings.refreshMs,
      }
    }

    const entry = cache.get(target.cacheKey)
    const snapshot = entry?.project ? safeProject(entry.project, modelId) : null
    const budget = target.supportsBudget ? ledger.getBudget(target.cacheKey, target) : null
    return {
      ...(allowNativeQwenSession && sessionAvailable(target) ? { qwenSession: { enabled: usesSession(target), pending: Boolean(entry?.signingIn), failed: Boolean(entry?.loginFailed) } } : {}),
      status: entry?.status ?? 'idle',
      refreshing: Boolean(entry?.refreshing),
      fetchedAt: entry?.fetchedAt ?? 0,
      revision,
      snapshot,
      error: entry?.error ?? null,
      provider: {
        id: target.providerId,
        name: target.providerName,
        shortLabel: target.shortLabel,
        adapter: target.adapter,
        supportsBudget: Boolean(target.supportsBudget),
        cacheKey: target.cacheKey ?? null,
        aliases: aliasesForTarget(target, discovered),
      },
      ...(budget ? { budget: { amountUsd: budget.amountUsd, period: budget.period, source: budget.source } } : {}),
      model: modelId || null,
      defaultSelection: defSel,
      availableProviders,
      apiKeyEnv: target.apiKeyEnv || settings.apiKeyEnv,
      refreshMs: settings.refreshMs,
    }
  }

  /**
   * Invalidate matching cached entries AND also discover/refresh newly credentialed active targets
   * that were not yet in `cache` (or had `entry.target === null` after cold disk hydration!).
   */
  function invalidateMatching(matchTargetOrEntry) {
    const discovered = currentDiscovery()
    const targetByKey = new Map()
    for (const t of discovered.activeTargets) {
      if (t.cacheKey) targetByKey.set(t.cacheKey, t)
    }

    const toRefresh = new Map()
    for (const [key, entry] of cache.entries()) {
      const target = targetByKey.get(key) ?? entry.target
      const adapterId = target?.adapter ?? entry.adapterId
      if (!matchTargetOrEntry(key, entry, target, adapterId)) continue

      entry.status = 'idle'
      entry.project = null
      entry.error = null
      entry.fetchedAt = 0
      entry.lastAttemptAt = 0
      entry.hydratedFromDisk = false
      entry.consecutiveFailures = 0
      entry.nextRetryAt = 0
      entry.retryAfterUntil = 0
      diskCache?.delete(key)
      if (adapterId) registry.clearState(adapterId, key, providerState)
      const active = entry.inFlight
      entry.controller?.abort()
      if (target) {
        toRefresh.set(key, { target, active })
      }
    }

    // Also pick up active targets matching this credential that weren't in `cache` yet!
    for (const target of discovered.activeTargets) {
      if (!target.cacheKey || toRefresh.has(target.cacheKey)) continue
      if (matchTargetOrEntry(target.cacheKey, null, target, target.adapter)) {
        toRefresh.set(target.cacheKey, { target, active: null })
      }
    }

    for (const { target, active } of toRefresh.values()) {
      const legacyMode = target.adapter === 'zai'
      if (active) {
        void active.then(() => { if (!disposed) void refreshTarget(target, { legacyMode, force: true }) })
      } else {
        void refreshTarget(target, { legacyMode, force: true })
      }
    }
  }

  function schedulePostTurnRefresh(providerId) {
    if (disposed || !providerId) return
    const discovered = currentDiscovery()
    const target = resolveTargetForRequest(discovered, providerId, discoveryConfig(), { registry })
    if (!target || !target.adapter || !target.cacheKey) return
    const adapter = registry.get(target.adapter)
    if (!adapter) return

    // Passive adapters (like `metered-api`) re-project cheaply right away without remote HTTP polling!
    if (adapter.transport === 'passive') {
      void refreshTarget(target, { legacyMode: false, force: false })
      return
    }

    const key = target.cacheKey
    const existingTimer = postTurnTimers.get(key)
    if (existingTimer) clearTimeout(existingTimer)

    const delay = settings.postTurnRefreshDelayMs
    const run = () => {
      postTurnTimers.delete(key)
      if (disposed) return
      const now = Date.now()
      const entry = cache.get(key)
      if (entry) {
        if (entry.retryAfterUntil > now || entry.nextRetryAt > now) return
        if (!entry.hydratedFromDisk && entry.status === 'ok' && entry.fetchedAt > 0 && (now - entry.fetchedAt) < settings.minRefreshCooldownMs) {
          return
        }
      }
      const fresh = currentDiscovery()
      const nextTarget = fresh.activeTargets.find(t => t.cacheKey === key) ?? target
      void refreshTarget(nextTarget, { legacyMode: nextTarget.adapter === 'zai', force: false })
    }

    if (delay === 0) {
      run()
    } else {
      const timer = setTimeout(run, delay)
      timer.unref?.()
      postTurnTimers.set(key, timer)
    }
  }

  function summarizeWindow(w) {
    return {
      id: w?.id ?? null,
      window: w?.window ?? 'other',
      label: w?.label ?? null,
      remainingPercent: typeof w?.remainingPercent === 'number' && Number.isFinite(w.remainingPercent)
        ? w.remainingPercent
        : null,
      usedPercent: typeof w?.usedPercent === 'number' && Number.isFinite(w.usedPercent)
        ? w.usedPercent
        : null,
      nextResetTime: w?.nextResetTime ?? null,
      unitKind: w?.unitKind ?? null,
    }
  }

  function summarizeQuotaSnapshot(target, entry, snap, discovered = null) {
    const summary = snap?.summary ?? null
    const remainingPercent = typeof summary?.remainingPercent === 'number' && Number.isFinite(summary.remainingPercent)
      ? summary.remainingPercent
      : null
    const windows = Array.isArray(snap?.windows) ? snap.windows.map(summarizeWindow) : []
    const secondaryGroups = Array.isArray(snap?.secondaryGroups)
      ? snap.secondaryGroups.map(g => ({
          id: g?.id ?? null,
          name: g?.name ?? null,
          modelsSummary: g?.modelsSummary ?? null,
          windows: Array.isArray(g?.windows) ? g.windows.map(summarizeWindow) : [],
        }))
      : []
    const balance = snap?.balance
      ? {
          available: snap.balance.available ?? null,
          currency: snap.balance.currency ?? null,
          total: snap.balance.total ?? null,
          formatted: snap.balance.formatted ?? null,
          ...(snap.balance.mode ? { mode: snap.balance.mode } : {}),
          ...(snap.balance.spent !== undefined ? { spent: snap.balance.spent } : {}),
        }
      : null
    return {
      id: target.providerId,
      name: target.providerName,
      shortLabel: target.shortLabel,
      adapter: target.adapter,
      cacheKey: target.cacheKey ?? null,
      aliases: aliasesForTarget(target, discovered),
      status: entry?.status ?? 'idle',
      fetchedAt: entry?.fetchedAt ?? 0,
      plan: snap?.plan ?? null,
      kind: snap?.kind ?? null,
      remainingPercent,
      tone: summary?.tone ?? 'neutral',
      balanceText: summary?.balanceText ?? snap?.balance?.formatted ?? null,
      activeGroup: snap?.activeGroup ?? null,
      windows,
      secondaryGroups,
      balance,
    }
  }

  /** Handle live telemetry push (from `llm/stream` OR external plugins calling `reportTelemetry`). */
  function applyTelemetryReport(providerId, payload = {}) {
    if (disposed || !providerId || !payload || typeof payload !== 'object') return false
    const cleanId = String(providerId).trim()
    const discovered = currentDiscovery()
    let target = resolveTargetForRequest(discovered, cleanId, discoveryConfig(), { registry })

    if ((!target || !target.adapter) && (payload.usage || payload.rateLimit || payload.exhausted || payload.snapshot || payload.project)) {
      const fallbackAdapter = registry.get('metered-api')
      if (fallbackAdapter && settings.trackMeteredApis !== false) {
        target = {
          providerId: cleanId,
          providerName: cleanId,
          shortLabel: cleanId.length > 14 ? `${cleanId.slice(0, 13)}…` : cleanId,
          supportsBudget: true,
          adapter: 'metered-api',
          cacheKey: fallbackAdapter.cacheKey({ providerId: cleanId }),
        }
      }
    }
    if (!target || !target.adapter || !target.cacheKey) return false

    const key = target.cacheKey
    const now = typeof payload.timestamp === 'number' ? payload.timestamp : Date.now()
    let mutated = false

    // 1. Direct snapshot / projection push from an external driver
    if (typeof payload.project === 'function' || (payload.snapshot && typeof payload.snapshot === 'object')) {
      const entry = getEntry(key)
      entry.target = target
      entry.adapterId = target.adapter
      entry.project = typeof payload.project === 'function' ? payload.project : () => payload.snapshot
      entry.status = 'ok'
      entry.error = null
      entry.fetchedAt = now
      entry.hydratedFromDisk = false
      entry.consecutiveFailures = 0
      entry.nextRetryAt = 0
      entry.retryAfterUntil = 0
      if (diskCache) {
        const snap = safeProject(entry.project, null)
        diskCache.set(key, {
          fetchedAt: entry.fetchedAt,
          adapter: target.adapter,
          snapshot: snap,
          modelProjection: payload.modelProjection ?? null,
        })
      }
      emitChange({ type: 'telemetry', providerId: target.providerId, cacheKey: key })
      scheduleResetBoundaryWakeup()
      return true
    }

    // 2. Token usage delta -> record into persistent ledger
    if (payload.usage && typeof payload.usage === 'object') {
      const hadDataBefore = ledger.hasAccountData(key)
      const priced = priceTokenUsage(payload.model || '', payload.usage, target.rates, {
        modelPricing: currentModelPricing(),
        providerId: target.providerId,
      })
      ledger.recordUsage(key, {
        usage: payload.usage,
        spendUsd: priced.usd,
        priced: priced.priced,
        timestamp: now,
      })
      if (!hadDataBefore) invalidateDiscovery()
      // Clear stale exhausted mark once a new successful turn produces usage!
      const prevTel = telemetry.get(key)
      if (prevTel?.exhausted) {
        const nextTel = { ...prevTel }
        delete nextTel.exhausted
        if (Object.keys(nextTel).length > 0) telemetry.set(key, nextTel)
        else telemetry.delete(key)
      }
      mutated = true
    }

    // 3. Rate-limit (429) or quota-exhausted signal
    if (payload.rateLimit && typeof payload.rateLimit === 'object') {
      const prev = telemetry.get(key) ?? {}
      const retryAfterMs = typeof payload.rateLimit.retryAfterMs === 'number' && payload.rateLimit.retryAfterMs > 0
        ? payload.rateLimit.retryAfterMs
        : 60_000
      const resetAt = typeof payload.rateLimit.resetAt === 'number' && payload.rateLimit.resetAt > now
        ? payload.rateLimit.resetAt
        : now + retryAfterMs
      telemetry.set(key, { ...prev, rateLimit: { retryAfterMs, resetAt, observedAt: now } })
      mutated = true
    }
    if (payload.exhausted) {
      const prev = telemetry.get(key) ?? {}
      telemetry.set(key, { ...prev, exhausted: { observedAt: now } })
      mutated = true
    }

    if (mutated) {
      const entry = cache.get(key)
      if (entry?.project && entry.status === 'ok') {
        entry.fetchedAt = now
        if (diskCache) {
          const snap = safeProject(entry.project, null)
          if (snap) {
            diskCache.set(key, { fetchedAt: entry.fetchedAt, adapter: target.adapter, snapshot: snap })
          }
        }
        emitChange({ type: 'telemetry', providerId: target.providerId, cacheKey: key })
        scheduleResetBoundaryWakeup()
      } else if (target.adapter === 'metered-api' || target.adapter === 'openai') {
        void refreshTarget(target, { legacyMode: false, force: false })
      } else {
        emitChange({ type: 'telemetry', providerId: target.providerId, cacheKey: key })
      }
    }
    return mutated
  }

  /** Set or clear a user budget / prepaid credit balance for a provider route. */
  async function setProviderBudget(providerId, spec) {
    if (disposed) return null
    await ensureCredentialTopologyProbed()
    const cleanId = typeof providerId === 'string' ? providerId.trim() : ''
    if (!cleanId) throw new Error('providerId is required')
    const discovered = currentDiscovery()
    const target = resolveTargetForRequest(discovered, cleanId, discoveryConfig(), { registry })
    if (!target || !target.adapter || !target.cacheKey) {
      throw new Error(`Provider "${cleanId}" is not active or does not support quota tracking.`)
    }
    const saved = ledger.setBudget(target.cacheKey, spec)
    invalidateDiscovery()
    const entry = cache.get(target.cacheKey)
    if (entry?.project && entry.status === 'ok' && (target.adapter === 'openai' || target.adapter === 'metered-api')) {
      entry.fetchedAt = Date.now()
      if (diskCache) {
        const snap = safeProject(entry.project, null)
        if (snap) {
          diskCache.set(target.cacheKey, { fetchedAt: entry.fetchedAt, adapter: target.adapter, snapshot: snap })
        }
      }
    } else {
      await refreshTarget(target, { legacyMode: target.adapter === 'zai', force: true })
    }
    emitChange({ type: 'budget', providerId: target.providerId, cacheKey: target.cacheKey })
    return saved
  }

  /** Host API consumed by sibling plugins (e.g. `@local/dsh-agent-factory`) and third-party extensions. */
  const quotaServiceApi = Object.freeze({
    getOverview() {
      const discovered = currentDiscovery()
      return {
        available: true,
        revision,
        providers: discovered.activeTargets.map((target) => {
          const entry = target.cacheKey ? cache.get(target.cacheKey) : null
          const snap = entry?.project ? safeProject(entry.project, null) : null
          return summarizeQuotaSnapshot(target, entry, snap, discovered)
        }),
      }
    },
    getProviderQuota(providerId, modelId = null) {
      if (!providerId) return null
      const discovered = currentDiscovery()
      const target = resolveTargetForRequest(discovered, String(providerId), discoveryConfig(), { registry })
      if (!target || !target.adapter) return null
      const entry = target.cacheKey ? cache.get(target.cacheKey) : null
      const snap = entry?.project ? safeProject(entry.project, modelId || null) : null
      return summarizeQuotaSnapshot(target, entry, snap, discovered)
    },
    async refreshProvider(providerId = null, opts = {}) {
      const cleanId = providerId !== null && providerId !== undefined ? String(providerId).trim() : ''
      if (disposed) {
        return cleanId ? null : { available: false, providers: [] }
      }
      await ensureCredentialTopologyProbed()
      if (disposed) {
        return cleanId ? null : { available: false, providers: [] }
      }
      const discovered = currentDiscovery()
      if (cleanId) {
        const target = resolveTargetForRequest(discovered, cleanId, discoveryConfig(), { registry })
        if (!target || !target.adapter) return null
        await refreshTarget(target, { legacyMode: target.adapter === 'zai', force: true })
        return quotaServiceApi.getProviderQuota(cleanId)
      }
      await refreshAllActive({
        background: false,
        force: Boolean(opts?.force),
        respectRetryAfter: !opts?.force,
      })
      return quotaServiceApi.getOverview()
    },
    refresh(providerId = null, opts = {}) {
      return quotaServiceApi.refreshProvider(providerId, opts)
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      changeListeners.add(listener)
      return () => { changeListeners.delete(listener) }
    },
    registerAdapter(adapter) {
      const unregister = registry.register(adapter)
      emitChange({ type: 'providers' })
      void refreshAllActive({ background: true, prune: true })
      return () => {
        unregister()
        if (!disposed) {
          emitChange({ type: 'providers' })
          void refreshAllActive({ background: true, prune: true })
        }
      }
    },
    registerDiscoverySource(sourceFn) {
      if (typeof sourceFn !== 'function') throw new TypeError('model-quota: discovery source must be a function')
      discoverySources.add(sourceFn)
      invalidateDiscovery()
      emitChange({ type: 'providers' })
      void refreshAllActive({ background: true, prune: true })
      return () => {
        if (discoverySources.delete(sourceFn) && !disposed) {
          invalidateDiscovery()
          emitChange({ type: 'providers' })
          void refreshAllActive({ background: true, prune: true })
        }
      }
    },
    reportTelemetry(providerId, payload) {
      return applyTelemetryReport(providerId, payload)
    },
    setBudget(providerId, spec) {
      return setProviderBudget(providerId, spec)
    },
    listAdapters() {
      return registry.listMetadata()
    },
  })

  if (CordisService && typeof ctx.provide === 'function') {
    class LocalModelQuota extends CordisService {
      constructor(targetCtx) {
        super(targetCtx, 'localModelQuota', true)
      }
      getOverview() { return quotaServiceApi.getOverview() }
      getProviderQuota(providerId, modelId = null) { return quotaServiceApi.getProviderQuota(providerId, modelId) }
      refreshProvider(providerId = null, opts = {}) { return quotaServiceApi.refreshProvider(providerId, opts) }
      refresh(providerId = null, opts = {}) { return quotaServiceApi.refresh(providerId, opts) }
      subscribe(listener) { return quotaServiceApi.subscribe(listener) }
      registerAdapter(adapter) { return quotaServiceApi.registerAdapter(adapter) }
      registerDiscoverySource(sourceFn) { return quotaServiceApi.registerDiscoverySource(sourceFn) }
      reportTelemetry(providerId, payload) { return quotaServiceApi.reportTelemetry(providerId, payload) }
      setBudget(providerId, spec) { return quotaServiceApi.setBudget(providerId, spec) }
      listAdapters() { return quotaServiceApi.listAdapters() }
    }
    new LocalModelQuota(ctx)
  } else {
    ctx.localModelQuota = quotaServiceApi
  }

  /** Gateway Remote Stream (`localModelQuotaStream/follow`) over the multiplexed WebSocket. */
  const remoteDomain = {
    eventBus: {
      subscribe(listener) {
        streamListeners.add(listener)
        return () => { streamListeners.delete(listener) }
      },
    },
    baseline() {
      const discovered = currentDiscovery()
      return toJsonRecord({
        type: 'hello',
        revision,
        defaultSelection: defaultSelection(),
        availableProviders: buildAvailableProviders(discovered),
      })
    },
  }
  if (typeof RemoteServiceBase === 'function') {
    installRemoteStream(ctx, remoteDomain, REMOTE_SERVICE_NAME, (domain) => domain.baseline(), RemoteServiceBase)
  }

  const connection = getService(ctx, 'connection')
  const unregisterRoute = connection.fetch.register({
    path: ROUTE_PATH,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      await ensureCredentialTopologyProbed()
      const url = new URL(request.url, 'http://localhost')

      // 1. Prepaid credit / USD budget configuration (`POST /api/model-quota?budget=1`)
      if (request.method === 'POST' && url.searchParams.get('budget') === '1') {
        if (request.headers.get('x-model-quota') !== 'budget') {
          return new Response(null, { status: 400 })
        }
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({ error: 'Invalid JSON body' }, { status: 400, headers: { 'cache-control': 'no-store' } })
        }
        const reqProv = typeof body?.provider === 'string' && body.provider.trim() !== ''
          ? body.provider.trim()
          : (url.searchParams.get('provider') || '').trim()
        if (!reqProv) {
          return Response.json({ error: 'provider is required' }, { status: 400, headers: { 'cache-control': 'no-store' } })
        }
        try {
          const spec = body?.clear === true || body?.amountUsd === null || body?.amountUsd === ''
            ? null
            : { amountUsd: body?.amountUsd, period: body?.period || 'prepaid' }
          await setProviderBudget(reqProv, spec)
          const discoveredAfter = currentDiscovery()
          const updatedTarget = resolveTargetForRequest(discoveredAfter, reqProv, discoveryConfig(), {
            registry,
            defaultSelection: defaultSelection(),
          })
          return Response.json(buildResponse(updatedTarget, url.searchParams.get('model') || null, discoveredAfter), {
            headers: { 'cache-control': 'no-store' },
          })
        } catch (err) {
          return Response.json(
            { error: typeof err?.message === 'string' ? err.message : 'Invalid budget' },
            { status: 400, headers: { 'cache-control': 'no-store' } },
          )
        }
      }

      const requestedProvider = url.searchParams.get('provider')
      const requestedModel = url.searchParams.get('model') || null
      const isAuto = url.searchParams.get('auto') === '1' || url.searchParams.get('auto') === 'true'
      const isForce = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true'
      if (isForce) invalidateDiscovery()
      const discovered = currentDiscovery()
      const target = resolveTargetForRequest(discovered, requestedProvider, discoveryConfig(), {
        registry,
        defaultSelection: defaultSelection(),
      })
      const legacyMode = requestedProvider === null && (!target || target.adapter === 'zai')

      if (target && target.adapter) {
        const entry = getEntry(target.cacheKey)
        const now = Date.now()
        if (request.method === 'POST' && url.searchParams.get('login') === '1') {
          if (!allowNativeQwenSession || !sessionAvailable(target) || request.headers.get('x-model-quota') !== 'login') {
            return new Response(null, { status: 400 })
          }
          void refreshTarget(target, { force: true, login: true })
          return Response.json({ started: true }, { headers: { 'cache-control': 'no-store' } })
        }
        if (request.method === 'POST') {
          if (isForce || !isAuto) {
            await refreshTarget(target, { legacyMode, force: true })
          } else {
            // Automatic popover open / tab switch: enforce cooldown & non-auth backoff,
            // while allowing `quota/no-auth` to re-check after cooldown (not 15m backoff)
            // and always revalidating disk-hydrated snapshots once!
            const isFreshLive = entry.status === 'ok'
              && Boolean(entry.project)
              && !entry.hydratedFromDisk
              && (now - entry.fetchedAt) < settings.minRefreshCooldownMs
            const authInCooldown = isAuthErrorCode(entry.error?.code)
              && (now - entry.lastAttemptAt) < settings.minRefreshCooldownMs
            const transientInBackoff = !isAuthErrorCode(entry.error?.code)
              && entry.nextRetryAt > now
            if (!isFreshLive && !authInCooldown && !transientInBackoff) {
              await refreshTarget(target, { legacyMode, force: false })
            }
          }
        } else {
          // GET: populate idle targets OR retry transient startup errors once backoff elapses.
          const shouldLoadIdle = entry.status === 'idle' && !entry.project && entry.nextRetryAt <= now
          const shouldRetryStartupErr = entry.status === 'error'
            && !entry.project
            && !isAuthErrorCode(entry.error?.code)
            && entry.nextRetryAt <= now
          if (shouldLoadIdle || shouldRetryStartupErr) {
            await refreshTarget(target, { legacyMode, force: false })
          }
        }
      }

      return Response.json(buildResponse(target, requestedModel, discovered), {
        headers: { 'cache-control': 'no-store' },
      })
    },
  })

  ctx.effect(() => {
    // Defer initial background refresh so `apply()` completes in <2ms without blocking DSH window paint!
    let startupTimer = null
    if (settings.startupDelayMs === 0) {
      void refreshAllActive({ background: true, prune: true })
    } else {
      startupTimer = setTimeout(() => {
        startupTimer = null
        if (!disposed) void refreshAllActive({ background: true, prune: true })
      }, settings.startupDelayMs)
      startupTimer.unref?.()
    }

    const timer = setInterval(() => {
      void refreshAllActive({ background: true, prune: true })
    }, settings.refreshMs)
    timer.unref?.()

    let debounceTimer = null
    const scheduleDebouncedDiscoveryRefresh = () => {
      if (disposed) return
      invalidateCredentialTopology()
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        if (disposed) return
        void (async () => {
          await ensureCredentialTopologyProbed()
          if (disposed) return
          emitChange({ type: 'providers' })
          await refreshAllActive({ background: true, prune: true })
        })()
      }, EVENT_DEBOUNCE_MS)
      debounceTimer.unref?.()
    }

    const offs = [unsubRegistry]
    const bindOptionalService = (serviceName, bindFn) => {
      const available = getService(ctx, serviceName)
      if (available) {
        const off = bindFn(available, false)
        if (typeof off === 'function') offs.push(off)
        return
      }
      try {
        if (typeof ctx?.inject === 'function') {
          const fork = ctx.inject([serviceName], (childCtx) => {
            const svc = getService(childCtx, serviceName)
            if (!svc) return
            const off = bindFn(svc, true)
            if (typeof off === 'function') {
              childCtx.effect?.(() => off, `model-quota:${serviceName}`)
            }
          })
          if (typeof fork?.dispose === 'function') {
            offs.push(() => fork.dispose())
          }
        }
      } catch {
        // Optional service or ctx.inject unavailable in strict mock context
      }
    }

    bindOptionalService('localAgentHub', (agentHub, isLate) => {
      boundAgentHub = agentHub
      invalidateDiscovery()
      const offHub = typeof agentHub.onChange === 'function'
        ? agentHub.onChange(() => { scheduleDebouncedDiscoveryRefresh() })
        : null
      if (isLate && !disposed) {
        scheduleDebouncedDiscoveryRefresh()
      }
      return () => {
        if (boundAgentHub === agentHub) boundAgentHub = null
        try { offHub?.() } catch {}
        if (!disposed) invalidateDiscovery()
      }
    })

    bindOptionalService('modelPricing', (pricingSvc) => {
      boundModelPricing = pricingSvc
      return () => {
        if (boundModelPricing === pricingSvc) boundModelPricing = null
      }
    })

    const listen = (eventName, handler) => {
      if (typeof ctx.on !== 'function') return
      try {
        const off = ctx.on(eventName, handler)
        if (typeof off === 'function') offs.push(off)
      } catch {
        // Test mocks may only accept specific event names.
      }
    }

    // Transparent `llm/stream` observer: live spend/budget accounting, 429/exhausted alerts & post-turn refresh!
    const offStream = attachStreamObserver(ctx, {
      onUsage: ({ provider, model, usage, timestamp }) => {
        applyTelemetryReport(provider, { model, usage, timestamp })
      },
      onRateLimit: ({ provider, retryAfterMs, resetAt, timestamp }) => {
        applyTelemetryReport(provider, { rateLimit: { retryAfterMs, resetAt }, timestamp })
      },
      onQuotaExhausted: ({ provider, timestamp }) => {
        applyTelemetryReport(provider, { exhausted: true, timestamp })
      },
      onAuthError: ({ provider }) => {
        const discovered = currentDiscovery()
        const target = resolveTargetForRequest(discovered, provider, discoveryConfig(), { registry })
        if (target?.adapter && target.cacheKey) {
          void refreshTarget(target, { legacyMode: target.adapter === 'zai', force: true })
        }
      },
      onTurnComplete: ({ provider }) => {
        schedulePostTurnRefresh(provider)
      },
    })
    offs.push(offStream)

    listen('credentials/reference-updated', (ref) => {
      const refName = String(ref)
      invalidateDiscovery()
      invalidateMatching((key, _entry, target, adapterId) => (
        registry.matchesCredentialRef(adapterId, refName, target, key)
      ))
    })

    listen('credentials/record-updated', (recordKey) => {
      const keyStr = String(recordKey)
      invalidateCredentialTopology()
      void (async () => {
        await ensureCredentialTopologyProbed()
        if (disposed) return
        emitChange({ type: 'providers' })
        invalidateMatching((key, _entry, target, adapterId) => (
          registry.matchesCredentialRecord(adapterId, keyStr, target, key)
        ))
      })()
    })

    listen('llm/adapters-updated', scheduleDebouncedDiscoveryRefresh)
    listen('llm/models-updated', scheduleDebouncedDiscoveryRefresh)
    listen('loader/config-update', scheduleDebouncedDiscoveryRefresh)
    listen('app-boot/config-reload', scheduleDebouncedDiscoveryRefresh)

    return () => {
      disposed = true
      if (startupTimer) { clearTimeout(startupTimer); startupTimer = null }
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null }
      if (resetWakeupTimer) { clearTimeout(resetWakeupTimer); resetWakeupTimer = null }
      clearInterval(timer)
      for (const t of postTurnTimers.values()) clearTimeout(t)
      postTurnTimers.clear()
      streamListeners.clear()
      changeListeners.clear()
      if (typeof unregisterRoute === 'function') {
        try { unregisterRoute() } catch {}
      }
      if (!CordisService && ctx.localModelQuota === quotaServiceApi) {
        delete ctx.localModelQuota
      }
      for (const entry of cache.values()) {
        entry.controller?.abort()
      }
      providerState.clear()
      telemetry.clear()
      diskCache?.dispose()
      ledger.dispose()
      for (const off of offs) {
        try { off() } catch {}
      }
    }
  }, 'model-quota: poll')
}
