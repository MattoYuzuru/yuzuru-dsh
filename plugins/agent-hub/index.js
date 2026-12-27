/**
 * `@local/dsh-agent-hub` — Host entry point.
 *
 * Agnostic subscription & multi-agent orchestrator / subagent hub for
 * DeepSeek Harness 0.3.0-rc.1:
 *   - Unified provider registry supporting ACP (`agy`, `gemini`, `opencode`, ...),
 *     Claude Code CLI, OpenAI Codex CLI (`app-server --stdio`), OpenAI-compatible &
 *     Gemini HTTP APIs, and arbitrary generic CLI agents (`cli-exec`).
 *   - Hot-reload session preservation: live drivers, active turns, persistent sessions,
 *     and running CLI OAuth logins survive unrelated `configEditor.edit()` / `cordis.patch.yml`
 *     reloads seamlessly via `sharedStateByRoot`, while config-changed drivers drain
 *     in-flight turns gracefully before closing.
 *   - Instant non-blocking boot: hydrates live catalogs from persistent disk cache
 *     (`~/.dsh/cache/agent-hub/catalogs.json`) with zero eager CLI spawns in `apply()`,
 *     single-mounted `subagentBridge`, and deferred staggered background refresh.
 *   - Authenticated Host HTTP API (`/api/agent-hub`) powering the native
 *     **Plugins → Agent Hub** and **Settings → Models** UI (`./client`).
 */

import { AcpDriver } from './core/driver-acp.js'
import { ClaudeCodeDriver } from './core/driver-claude-code.js'
import { CodexDriver } from './core/driver-codex.js'
import { OpenAiCompatDriver } from './core/driver-openai-compat.js'
import { CliExecDriver } from './core/driver-cli-exec.js'
import { HubLlmAdapter } from './core/adapter.js'
import { SubagentBridge } from './core/subagent-bridge.js'
import { AuthManager } from './core/auth.js'
import { DiskCatalogCache, resolveCacheDir } from './core/catalog-cache.js'
import { bindOptionalService, getService } from './core/policy.js'
import { routeCapabilities } from './core/mode-bridge.js'
import { mountGoalAlias } from './core/goal-alias.js'
import { detectBinaryVersion, findPreset, listPresets, normalizeConfig } from './core/schema.js'

let CordisService = null
try {
  const mod = await import('@deepseek-ai/cordis')
  if (typeof mod?.Service === 'function') CordisService = mod.Service
} catch {
  // Standalone/test runtime without @deepseek-ai/cordis installed.
}

export const name = 'agent-hub'
export const inject = ['llm', 'subprocess']
export const provide = ['localAgentHub']

const API_ROUTE = '/api/agent-hub'
const API_REFRESH_ROUTE = '/api/agent-hub/refresh'
const CATALOG_REFRESH_MS = 10 * 60_000
const DEFAULT_RELOAD_GRACE_MS = 1_500
const DEFAULT_DEFERRED_REFRESH_DELAY_MS = 3_000
const DEFAULT_DRAIN_TIMEOUT_MS = 30_000

const sharedStateByRoot = new WeakMap()

function getSharedState(ctx, options = {}) {
  // In Cordis 4.2 the root lives at ctx[Context.root]. Reading ctx.root
  // would resolve a non-injected service named "root".
  const rootSymbol = ctx?.constructor?.root
  const root = rootSymbol ? ctx[rootSymbol] : undefined
  const key = root ?? ctx
  const cacheDir = resolveCacheDir(options)
  if (!key) {
    return {
      activeRuntime: null,
      probes: new Map(),
      completedLogins: new Map(),
      activeLogins: new Map(),
      authUnloadTimer: null,
      catalogs: new Map(),
      catalogCacheLoaded: false,
      diskCache: new DiskCatalogCache(cacheDir),
      parkedDrivers: new Map(),
      changeListeners: new Set(),
      reloading: false,
      rootDisposeHooked: false,
      rootDisposed: false,
    }
  }
  let state = sharedStateByRoot.get(key)
  if (!state) {
    state = {
      activeRuntime: null,
      probes: new Map(),
      completedLogins: new Map(),
      activeLogins: new Map(),
      authUnloadTimer: null,
      catalogs: new Map(),
      catalogCacheLoaded: false,
      diskCache: new DiskCatalogCache(cacheDir),
      parkedDrivers: new Map(),
      changeListeners: new Set(),
      reloading: false,
      rootDisposeHooked: false,
      rootDisposed: false,
    }
    sharedStateByRoot.set(key, state)
  } else if (Object.hasOwn(options, 'cacheDir') && state.diskCache?.cacheDir !== cacheDir) {
    state.diskCache?.cancelPending()
    state.diskCache = new DiskCatalogCache(cacheDir)
    state.catalogCacheLoaded = false
  }

  if (!state.rootDisposeHooked && root) {
    state.rootDisposeHooked = true
    const onRootDispose = () => {
      state.rootDisposed = true
      sharedStateByRoot.delete(root)
      state.changeListeners.clear()
      if (state.authUnloadTimer !== null) {
        clearTimeout(state.authUnloadTimer)
        state.authUnloadTimer = null
      }
      state.diskCache?.cancelPending()
      for (const [, parked] of [...state.parkedDrivers.entries()]) {
        clearTimeout(parked.timer)
        void parked.driver.dispose?.({ reason: 'root-disposed' })
      }
      state.parkedDrivers.clear()
      for (const [, login] of [...state.activeLogins.entries()]) {
        try { login.handle?.terminate?.() } catch {}
      }
      state.activeLogins.clear()
    }
    root.effect(() => onRootDispose, 'agent-hub: root shutdown')
  }

  return state
}

function probeSignature(p) {
  return JSON.stringify([
    p.driver,
    p.command ?? '',
    p.args ?? [],
    p.statusArgs ?? [],
    p.baseURL ?? '',
    p.apiStyle ?? '',
    p.apiKeyEnv ?? '',
    p.env ?? {},
    p.headers ?? {},
  ])
}

function catalogCacheSignature(p) {
  return JSON.stringify([
    probeSignature(p),
    p.driver === 'codex' ? detectBinaryVersion(p.command) : null,
    p.presetId ?? '',
    p.includeClaude ?? true,
    p.intelligentUi !== false,
    p.models ?? [],
  ])
}

/**
 * Runtime/process signature used to decide whether a parked driver can be seamlessly
 * adopted across a Cordis fiber hot-reload without draining or restarting sessions.
 */
export function driverSessionSignature(p) {
  return JSON.stringify([
    p.driver,
    p.presetId ?? '',
    p.command ?? '',
    p.args ?? [],
    p.statusArgs ?? [],
    p.env ?? {},
    p.apiKeyEnv ?? '',
    p.baseURL ?? '',
    p.apiStyle ?? '',
    p.headers ?? {},
    p.mcpServers ?? [],
    p.subagentMcpServers ?? true,
    p.permissions ?? 'auto',
    p.subagentPermission ?? 'reject',
    p.permissionMode ?? '',
    p.orchestratorPermissionMode ?? '',
    p.includeClaude ?? true,
    p.intelligentUi !== false,
    p.promptMode ?? 'stdin',
    p.outputMode ?? 'text',
    p.promptFlag ?? '',
    p.defaultModel ?? '',
    p.models ?? [],
    p.timeoutMs ?? 180_000,
    p.graceMs ?? 5_000,
    p.idleTimeoutMs ?? 1_800_000,
    p.ephemeralRollout === true,
  ])
}

export function createDriver(ctx, providerConfig, options = {}) {
  switch (providerConfig.driver) {
    case 'acp':
      return new AcpDriver(ctx, providerConfig, options)
    case 'claude-code':
      return new ClaudeCodeDriver(ctx, providerConfig, options)
    case 'codex':
      return new CodexDriver(ctx, providerConfig, options)
    case 'openai-compat':
      return new OpenAiCompatDriver(ctx, providerConfig, options)
    case 'cli-exec':
      return new CliExecDriver(ctx, providerConfig, options)
    default:
      throw new Error(`agent-hub: unsupported driver "${providerConfig.driver}"`)
  }
}

export class AgentHubRuntime {
  constructor(ctx, rawConfig, options = {}) {
    this.ctx = ctx
    this.options = options
    this.shared = getSharedState(ctx, options)
    this.config = normalizeConfig(rawConfig)
    this.drivers = new Map()
    this.driverSignatures = new Map()
    this.adapterDisposers = new Map()
    this.subagentBridge = new SubagentBridge(ctx)
    this.auth = new AuthManager(ctx, {
      activeLogins: this.shared.activeLogins,
      sharedLogins: this.shared.completedLogins,
    })
    this.probes = this.shared.probes
    this.disposed = false
    this.subagentsReady = false
    this.systemPromptReady = false
    this.deferredRefreshTimer = null
    this.reloadGraceMs = Number.isFinite(options.reloadGraceMs) && options.reloadGraceMs >= 0
      ? options.reloadGraceMs
      : DEFAULT_RELOAD_GRACE_MS
    this.deferredRefreshDelayMs = Number.isFinite(options.deferredRefreshDelayMs) && options.deferredRefreshDelayMs >= 0
      ? options.deferredRefreshDelayMs
      : DEFAULT_DEFERRED_REFRESH_DELAY_MS
    this.drainTimeoutMs = Number.isFinite(options.drainTimeoutMs) && options.drainTimeoutMs >= 0
      ? options.drainTimeoutMs
      : DEFAULT_DRAIN_TIMEOUT_MS
    this.shared.activeRuntime = this
  }

  /** Hydrate `shared.catalogs` once from disk cache so cold boot has live models with 0 spawns. */
  hydrateCatalogCacheOnce() {
    if (this.shared.catalogCacheLoaded) return
    this.shared.catalogCacheLoaded = true
    const diskEntries = this.shared.diskCache?.load()
    if (!diskEntries) return
    for (const [id, entry] of diskEntries.entries()) {
      if (!this.shared.catalogs.has(id)) {
        this.shared.catalogs.set(id, entry)
      }
    }
  }

  cancelDeferredRefresh() {
    if (this.deferredRefreshTimer !== null) {
      clearTimeout(this.deferredRefreshTimer)
      this.deferredRefreshTimer = null
    }
  }

  /** Schedule a non-blocking deferred background refresh ONLY for stale/missing enabled providers. */
  scheduleDeferredRefresh() {
    this.cancelDeferredRefresh()
    if (this.disposed || this.deferredRefreshDelayMs === Infinity) return
    const now = Date.now()
    const staleIds = []
    for (const cfg of this.config.providers) {
      if (!cfg.enabled) continue
      const driver = this.drivers.get(cfg.id)
      if (!driver || typeof driver.refreshCatalog !== 'function') continue
      const cached = this.shared.catalogs.get(cfg.id)
      const isFresh = cached
        && cached.signature === catalogCacheSignature(cfg)
        && (now - (cached.updatedAt ?? 0)) < CATALOG_REFRESH_MS
      if (!isFresh) staleIds.push(cfg.id)
    }
    if (staleIds.length === 0) return

    this.deferredRefreshTimer = setTimeout(() => {
      this.deferredRefreshTimer = null
      if (this.disposed) return
      void (async () => {
        for (const id of staleIds) {
          if (this.disposed) return
          const driver = this.drivers.get(id)
          if (driver && typeof driver.refreshCatalog === 'function') {
            await driver.refreshCatalog().catch(() => false)
          }
        }
      })()
    }, this.deferredRefreshDelayMs)
    this.deferredRefreshTimer.unref?.()
  }

  /** Build or adopt drivers and mount all enabled LLM routes, bridges, and auth flows. */
  mountAll({ deferInjectedBridges = false } = {}) {
    // Cancel any unload login timer because a live runtime is mounting on this root.
    if (this.shared.authUnloadTimer !== null) {
      clearTimeout(this.shared.authUnloadTimer)
      this.shared.authUnloadTimer = null
    }

    this.hydrateCatalogCacheOnce()
    this.unmountRuntime({ preserveLiveForRemount: true })

    for (const providerConfig of this.config.providers) {
      const catSig = catalogCacheSignature(providerConfig)
      const drvSig = driverSessionSignature(providerConfig)
      const cached = this.shared.catalogs.get(providerConfig.id)
      const validCached = cached && cached.signature === catSig ? cached : undefined
      const onCatalogUpdate = (catalog) => {
        this.shared.catalogs.set(providerConfig.id, {
          signature: catalogCacheSignature(providerConfig),
          catalog,
          updatedAt: Date.now(),
        })
        this.shared.diskCache?.scheduleSave(this.shared.catalogs)
        this.notifyLocalAgentHubChange()
      }

      let driver
      const parked = this.shared.parkedDrivers.get(providerConfig.id)
      if (parked) {
        clearTimeout(parked.timer)
        this.shared.parkedDrivers.delete(providerConfig.id)
        if (providerConfig.enabled && parked.signature === drvSig && !parked.driver.disposed) {
          driver = parked.driver
          driver.rebindContext?.(this.ctx, providerConfig, { onCatalogUpdate })
        } else {
          const reason = !providerConfig.enabled ? 'provider-disabled' : 'config-changed'
          void parked.driver.drainAndDispose?.({ reason, drainTimeoutMs: this.drainTimeoutMs })
        }
      }

      if (!driver) {
        driver = createDriver(this.ctx, providerConfig, {
          initialCatalog: validCached?.catalog,
          initialCatalogUpdatedAt: validCached?.updatedAt ?? 0,
          onCatalogUpdate,
        })
      }

      this.drivers.set(providerConfig.id, driver)
      this.driverSignatures.set(providerConfig.id, drvSig)

      if (providerConfig.enabled && providerConfig.roles.orchestrator) {
        const adapter = new HubLlmAdapter(
          providerConfig,
          driver,
          id => this.subagentBridge.externalOrchestratorPreamble(id, this.config.delegation),
        )
        try {
          const dispose = this.ctx.llm.registerAdapter([providerConfig.id], adapter)
          this.adapterDisposers.set(providerConfig.id, dispose)
        } catch (error) {
          this.ctx.logger?.warn?.(
            `agent-hub: could not register LLM route "${providerConfig.id}" (already owned by another plugin?): ${error.message}`,
          )
        }
      }
    }

    // Drain any remaining parked drivers whose providers were deleted in the new config.
    for (const [id, parked] of [...this.shared.parkedDrivers.entries()]) {
      clearTimeout(parked.timer)
      this.shared.parkedDrivers.delete(id)
      void parked.driver.drainAndDispose?.({ reason: 'provider-removed', drainTimeoutMs: this.drainTimeoutMs })
    }

    if (!deferInjectedBridges) {
      const hasInject = typeof this.ctx.inject === 'function'
      if (!hasInject || this.subagentsReady) {
        this.mountSubagents()
      }
      if (!hasInject || this.systemPromptReady) {
        this.syncSystemPrompt()
      }
    }

    this.auth.syncAuthorizationFlows(this.config.providers)
    this.scheduleDeferredRefresh()
    this.notifyLocalAgentHubChange()
  }

  /** Build defensive read-only provider metadata for `ctx.localAgentHub.listProviders()`. */
  listPublicProviders() {
    return this.config.providers.map((p) => {
      const driver = this.drivers.get(p.id)
      const models = Array.isArray(driver?.catalog?.models) ? driver.catalog.models : []
      const cachedProbe = this.probes.get(p.id)
      const probe = cachedProbe && cachedProbe.signature === probeSignature(p) ? cachedProbe.entry : null
      const ready = Boolean(
        p.enabled
        && driver
        && !driver.disposed
        && models.length > 0
        && (!probe || probe.ok),
      )
      return Object.freeze({
        id: p.id,
        kind: p.driver === 'cli-exec' ? 'cli' : p.driver,
        displayName: p.displayName,
        enabled: Boolean(p.enabled),
        ready,
        modelCount: models.length,
        supportsSubagent: Boolean(p.enabled && p.roles?.subagent),
      })
    })
  }

  /** Build defensive read-only catalog snapshot for `ctx.localAgentHub.getCatalog()`. */
  getPublicCatalog() {
    let maxUpdatedAt = 0
    const providers = {}
    for (const p of this.config.providers) {
      const driver = this.drivers.get(p.id)
      const diskEntry = this.shared.catalogs.get(p.id)
      const fetchedAt = Number.isFinite(diskEntry?.updatedAt) && diskEntry.updatedAt > 0
        ? diskEntry.updatedAt
        : (Number.isFinite(driver?.lastRefresh) && driver.lastRefresh > 0 ? driver.lastRefresh : undefined)
      if (fetchedAt && fetchedAt > maxUpdatedAt) maxUpdatedAt = fetchedAt
      const rawModels = Array.isArray(driver?.catalog?.models)
        ? driver.catalog.models
        : (Array.isArray(diskEntry?.catalog?.models) ? diskEntry.catalog.models : [])
      const models = rawModels.map((m) => {
        const efforts = Array.isArray(m.reasoning?.efforts)
          ? m.reasoning.efforts.map(e => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
          : undefined
        const defaultEffort = typeof m.reasoning?.defaultEffort === 'string' ? m.reasoning.defaultEffort : undefined
        const out = {
          id: m.id,
          name: m.name ?? m.id,
        }
        if (Number.isFinite(m.contextWindow)) out.contextWindow = m.contextWindow
        if (Number.isFinite(m.maxTokens)) out.maxTokens = m.maxTokens
        if (efforts && efforts.length > 0) out.reasoningEfforts = Object.freeze(efforts)
        if (defaultEffort) out.defaultEffort = defaultEffort
        if (Array.isArray(m.inputModalities)) out.inputModalities = Object.freeze([...m.inputModalities])
        return Object.freeze(out)
      })
      providers[p.id] = Object.freeze({
        models: Object.freeze(models),
        ...(fetchedAt !== undefined ? { fetchedAt } : {}),
      })
    }
    return Object.freeze({
      updatedAt: maxUpdatedAt,
      providers: Object.freeze(providers),
    })
  }

  notifyLocalAgentHubChange() {
    if (!this.shared?.changeListeners?.size) return
    const snapshot = Object.freeze({
      providers: Object.freeze(this.listPublicProviders()),
      catalog: this.getPublicCatalog(),
    })
    for (const listener of [...this.shared.changeListeners]) {
      try {
        listener(snapshot)
      } catch {}
    }
  }

  createLocalAgentHubApi() {
    const shared = this.shared
    const current = () => (shared.activeRuntime && !shared.activeRuntime.disposed ? shared.activeRuntime : this)
    return Object.freeze({
      listProviders: () => current().listPublicProviders(),
      getCatalog: () => current().getPublicCatalog(),
      onChange: (listener) => {
        if (typeof listener !== 'function') return () => {}
        shared.changeListeners.add(listener)
        let active = true
        return () => {
          if (!active) return
          active = false
          shared.changeListeners.delete(listener)
        }
      },
    })
  }

  /** Mount `ctx.subagents` providers & `ctx.tools` delegation tools for currently mounted drivers. */
  mountSubagents() {
    const entries = this.config.providers
      .map(p => ({ config: p, driver: this.drivers.get(p.id) }))
      .filter(e => e.driver)
    this.subagentBridge.mountSubagents(entries)
  }

  /** Mount/refresh `agent-hub:delegation` system prompt section cleanly. */
  syncSystemPrompt() {
    this.subagentBridge.syncSystemPrompt(this.config.delegation)
  }

  /** Tear down currently mounted adapters, bridges, and drivers. */
  unmountRuntime({ preserveLiveForRemount = false, reason = 'dispose' } = {}) {
    this.cancelDeferredRefresh()
    this.subagentBridge.clear()
    for (const dispose of this.adapterDisposers.values()) {
      try { dispose() } catch {}
    }
    this.adapterDisposers.clear()

    for (const [id, driver] of this.drivers.entries()) {
      if (preserveLiveForRemount && (driver.hasActiveWork?.() || driver.hasLiveSessions?.())) {
        const sig = this.driverSignatures.get(id)
        const existing = this.shared.parkedDrivers.get(id)
        if (existing) clearTimeout(existing.timer)
        this.shared.parkedDrivers.set(id, { driver, signature: sig, parkedAt: Date.now(), timer: null })
      } else {
        void driver.dispose?.({ reason })
      }
    }
    this.drivers.clear()
    this.driverSignatures.clear()
  }

  /**
   * Called by Cordis `ctx.effect` teardown when this plugin fiber is disposed (either during
   * a `configEditor.edit()` / `cordis.patch.yml` hot-reload OR when the plugin is unloaded).
   * Parks drivers that have live sessions or active work for `reloadGraceMs` so an immediate
   * replacement fiber adopts them with zero interruption.
   */
  async detachOnFiberDispose() {
    if (this.disposed) return
    const rootShuttingDown = this.shared.rootDisposed
    if (rootShuttingDown) {
      await this.dispose({ force: true, reason: 'root-disposed' })
      return
    }

    this.disposed = true
    this.cancelDeferredRefresh()
    if (this.shared.activeRuntime === this) {
      this.shared.activeRuntime = null
    }

    this.subagentBridge.clear()
    for (const dispose of this.adapterDisposers.values()) {
      try { dispose() } catch {}
    }
    this.adapterDisposers.clear()
    this.auth.detach()

    const immediateDisposals = []
    for (const [id, driver] of this.drivers.entries()) {
      const shouldPark = Boolean(driver.hasActiveWork?.() || driver.hasLiveSessions?.())
      if (shouldPark && this.reloadGraceMs > 0) {
        const sig = this.driverSignatures.get(id)
        const prev = this.shared.parkedDrivers.get(id)
        if (prev) clearTimeout(prev.timer)
        const timer = setTimeout(() => {
          const current = this.shared.parkedDrivers.get(id)
          if (current?.driver === driver) {
            this.shared.parkedDrivers.delete(id)
            void driver.drainAndDispose?.({ reason: 'plugin-unloaded', drainTimeoutMs: this.drainTimeoutMs })
          }
        }, this.reloadGraceMs)
        timer.unref?.()
        this.shared.parkedDrivers.set(id, { driver, signature: sig, parkedAt: Date.now(), timer })
      } else {
        immediateDisposals.push(driver.dispose?.({ reason: 'reload' }))
      }
    }
    this.drivers.clear()
    this.driverSignatures.clear()

    if (this.auth.hasActiveLogins() && this.reloadGraceMs > 0) {
      if (this.shared.authUnloadTimer !== null) clearTimeout(this.shared.authUnloadTimer)
      this.shared.authUnloadTimer = setTimeout(() => {
        this.shared.authUnloadTimer = null
        if (!this.shared.activeRuntime) {
          this.auth.cancelAllRunningLogins()
        }
      }, this.reloadGraceMs)
      this.shared.authUnloadTimer.unref?.()
    } else if (this.auth.hasActiveLogins()) {
      this.auth.cancelAllRunningLogins()
    }

    await Promise.allSettled(immediateDisposals)
  }

  /**
   * Full disposal (defaults to `force: true` for explicit caller/test teardown and root shutdown).
   * Pass `{ force: false }` to use reload-preserving detach semantics.
   */
  async dispose({ force = true, reason = 'dispose' } = {}) {
    if (!force) {
      await this.detachOnFiberDispose()
      return
    }
    this.disposed = true
    this.cancelDeferredRefresh()
    if (this.shared.activeRuntime === this) {
      this.shared.activeRuntime = null
    }
    if (this.shared.authUnloadTimer !== null) {
      clearTimeout(this.shared.authUnloadTimer)
      this.shared.authUnloadTimer = null
    }
    this.shared.diskCache?.cancelPending()

    this.subagentBridge.clear()
    for (const dispose of this.adapterDisposers.values()) {
      try { dispose() } catch {}
    }
    this.adapterDisposers.clear()

    const disposals = []
    for (const driver of this.drivers.values()) {
      disposals.push(driver.dispose?.({ reason }))
    }
    this.drivers.clear()
    this.driverSignatures.clear()

    for (const [, parked] of [...this.shared.parkedDrivers.entries()]) {
      clearTimeout(parked.timer)
      disposals.push(parked.driver.dispose?.({ reason }))
    }
    this.shared.parkedDrivers.clear()

    disposals.push(this.auth.dispose())
    await Promise.allSettled(disposals)
  }

  /** Persist a new complete config via DSH's official `ctx.configEditor` when available. */
  async saveConfig(nextRaw) {
    const validated = normalizeConfig(nextRaw)
    const entry = this.ctx.fiber?.entry
    const editor = getService(this.ctx, 'configEditor')
    if (entry !== undefined && editor !== undefined && typeof editor.edit === 'function') {
      this.shared.reloading = true
      try {
        await editor.edit(entry, () => serializeConfigForPatch(validated))
      } finally {
        this.shared.reloading = false
      }
      if (!this.disposed) this.config = validated
      return validated
    }
    this.config = validated
    this.mountAll({ deferInjectedBridges: false })
    return validated
  }

  /** Return a snapshot from the active reloaded runtime if this fiber was replaced by `configEditor.edit`. */
  async liveSnapshot() {
    const active = this.shared.activeRuntime
    if (this.disposed && active && active !== this && !active.disposed) {
      return active.snapshot()
    }
    return this.snapshot()
  }

  async probeProvider(providerId, signal) {
    const driver = this.drivers.get(providerId)
    const cfg = this.config.providers.find(p => p.id === providerId)
    if (!driver || !cfg) throw new Error(`agent-hub: unknown provider "${providerId}"`)
    const result = await driver.probe(signal)
    const entry = { ...result, checkedAt: Date.now() }
    this.probes.set(providerId, { signature: probeSignature(cfg), entry })
    return entry
  }

  async refreshModels(providerId, signal) {
    if (providerId) {
      const driver = this.drivers.get(providerId)
      if (!driver) throw new Error(`agent-hub: unknown provider "${providerId}"`)
      if (typeof driver.refreshCatalog === 'function') {
        await driver.refreshCatalog({ force: true, signal })
      }
      await this.shared.diskCache?.flush(this.shared.catalogs)
      return
    }
    const tasks = []
    for (const cfg of this.config.providers) {
      if (!cfg.enabled) continue
      const driver = this.drivers.get(cfg.id)
      if (typeof driver?.refreshCatalog === 'function') {
        tasks.push(driver.refreshCatalog({ force: true, signal }))
      }
    }
    await Promise.allSettled(tasks)
    await this.shared.diskCache?.flush(this.shared.catalogs)
  }

  async handleLoginSuccess(providerId) {
    const runtime = (this.disposed && this.shared.activeRuntime && !this.shared.activeRuntime.disposed)
      ? this.shared.activeRuntime
      : this
    const probe = await runtime.probeProvider(providerId).catch(error => ({
      ok: false,
      status: 'error',
      message: error?.message ?? String(error),
    }))
    if (!probe.ok) {
      return {
        ok: false,
        error: probe.message || 'Sign-in finished, but provider is still not authenticated',
      }
    }
    const current = (this.shared.activeRuntime && !this.shared.activeRuntime.disposed)
      ? this.shared.activeRuntime
      : runtime
    const cfg = current.config.providers.find(p => p.id === providerId)
    if (cfg && !cfg.enabled) {
      try {
        const list = current.config.providers.map(p => (p.id === providerId ? { ...p, enabled: true } : p))
        await current.saveConfig({ ...current.config, providers: list })
      } catch (error) {
        return {
          ok: true,
          warning: `Signed in, but could not auto-enable provider: ${error?.message ?? String(error)}`,
        }
      }
    }
    return { ok: true }
  }

  async testPrompt(providerId, modelId, prompt = 'Reply with exactly HUB_TEST_OK') {
    const driver = this.drivers.get(providerId)
    const cfg = this.config.providers.find(p => p.id === providerId)
    if (!driver || !cfg) throw new Error(`agent-hub: unknown provider "${providerId}"`)

    const started = Date.now()
    const models = await driver.listModels()
    const chosenModel = modelId || cfg.defaultModel || models[0]?.id || 'default'
    const textParts = []
    const reasoningParts = []
    let finishReason

    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 45_000)
    timer.unref?.()
    try {
      for await (const chunk of driver.stream({
        provider: providerId,
        model: chosenModel,
        purpose: 'agent-hub-test',
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        signal: ac.signal,
      }, '')) {
        if (chunk.type === 'text-delta') textParts.push(chunk.text)
        else if (chunk.type === 'reasoning-delta') reasoningParts.push(chunk.text)
        else if (chunk.type === 'finish') finishReason = chunk.reason
      }
    } finally {
      clearTimeout(timer)
    }

    const ok = finishReason?.kind === 'stop' || finishReason?.kind === 'max-tokens'
    return {
      ok,
      provider: providerId,
      model: chosenModel,
      text: textParts.join('').trim(),
      reasoning: reasoningParts.join('').trim().slice(0, 600),
      finishReason,
      latencyMs: Date.now() - started,
    }
  }

  async snapshot() {
    const providers = await Promise.all(this.config.providers.map(async (p) => {
      const driver = this.drivers.get(p.id)
      // Read cached catalog synchronously without calling `driver.listModels()`
      // so `GET /api/agent-hub` never triggers background CLI/HTTP probes.
      const models = Array.isArray(driver?.catalog?.models) ? driver.catalog.models : []
      const credential = await this.auth.describeCredential(p)
      const cachedProbe = this.probes.get(p.id)
      const probe = cachedProbe && cachedProbe.signature === probeSignature(p)
        ? cachedProbe.entry
        : null
      const login = this.auth.getLoginStatus(p.id)
      return {
        ...p,
        live: {
          orchestratorActive: this.adapterDisposers.has(p.id),
          subagentActive: this.subagentBridge.registered.some(r => r.id === p.id),
          modelCount: models.length,
          models: models.map(m => ({ id: m.id, name: m.name, reasoning: m.reasoning })),
          cliVersion: p.driver === 'codex' ? detectBinaryVersion(p.command) : null,
          capabilities: driver?.capabilities?.() ?? routeCapabilities(p.driver),
          updatedAt: this.shared.catalogs.get(p.id)?.updatedAt || 0,
          failed: Boolean(driver?.catalogFailed || (driver?.lastAttempt && !driver.refreshing && driver.lastAttempt > (driver.lastRefresh || 0))),
          catalogSource: driver?.catalogSource ?? 'static',
          catalogRefreshing: Boolean(driver?.refreshing),
        },
        credential,
        probe,
        login,
      }
    }))

    return {
      writable: Boolean(this.ctx.fiber?.entry && getService(this.ctx, 'configEditor')),
      providers,
      goalAlias: this.config.goalAlias === true,
      delegation: this.config.delegation,
      presets: listPresets(),
      activeRoutes: [...this.adapterDisposers.keys()],
      activeTools: this.subagentBridge.registered.map(r => ({
        id: r.id,
        toolName: r.toolName,
        providerName: r.providerName,
        displayName: r.config.displayName,
        driver: r.config.driver,
        roleHint: r.config.roleHint,
      })),
    }
  }

  async handleApiRequest(request) {
    // Forward late HTTP calls hitting a disposed fiber directly to the active reloaded runtime.
    const active = this.shared.activeRuntime
    if (this.disposed && active && active !== this && !active.disposed) {
      return active.handleApiRequest(request)
    }

    const url = new URL(request.url, 'http://localhost')
    if (request.method === 'GET') {
      return Response.json(await this.liveSnapshot(), { headers: { 'cache-control': 'no-store' } })
    }
    if (request.method !== 'POST') {
      return Response.json({ error: 'Method not allowed' }, { status: 405 })
    }

    if (url.pathname === API_REFRESH_ROUTE || url.pathname.endsWith('/refresh')) {
      let body = {}
      try {
        const text = await request.text()
        if (text.trim()) body = JSON.parse(text)
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
      }
      try {
        const id = body?.id ? String(body.id).trim() : undefined
        await this.refreshModels(id, request.signal)
        return Response.json(await this.liveSnapshot(), { headers: { 'cache-control': 'no-store' } })
      } catch (error) {
        return Response.json({ error: error?.message ?? String(error) }, { status: 400 })
      }
    }

    let body
    try {
      body = await request.json()
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    try {
      const action = body?.action
      switch (action) {
        case 'upsert-provider': {
          const incoming = body.provider
          if (!incoming || typeof incoming !== 'object') throw new Error('provider payload is required')
          const list = [...this.config.providers]
          const existingIdx = list.findIndex(p => p.id === incoming.id)
          if (existingIdx >= 0) list[existingIdx] = incoming
          else list.push(incoming)
          await this.saveConfig({ ...this.config, providers: list })
          return Response.json(await this.liveSnapshot(), { headers: { 'cache-control': 'no-store' } })
        }

        case 'delete-provider': {
          const id = String(body.id ?? '').trim()
          const list = this.config.providers.filter(p => p.id !== id)
          const additional = this.config.delegation.additionalAgents.filter(a => a !== id && a !== `subagent_${id.replace(/[^a-z0-9]+/g, '_')}`)
          await this.saveConfig({
            ...this.config,
            providers: list,
            delegation: { ...this.config.delegation, additionalAgents: additional },
          })
          this.probes.delete(id)
          this.shared.completedLogins.delete(id)
          this.auth.cancelCliLogin(id)
          this.shared.catalogs.delete(id)
          await this.shared.diskCache?.flush(this.shared.catalogs)
          this.notifyLocalAgentHubChange()
          return Response.json(await this.liveSnapshot(), { headers: { 'cache-control': 'no-store' } })
        }

        case 'toggle-provider': {
          const id = String(body.id ?? '').trim()
          const list = this.config.providers.map((p) => {
            if (p.id !== id) return p
            const next = { ...p, roles: { ...p.roles } }
            if (typeof body.enabled === 'boolean') next.enabled = body.enabled
            if (typeof body.orchestrator === 'boolean') next.roles.orchestrator = body.orchestrator
            if (typeof body.subagent === 'boolean') next.roles.subagent = body.subagent
            return next
          })
          await this.saveConfig({ ...this.config, providers: list })
          return Response.json(await this.liveSnapshot(), { headers: { 'cache-control': 'no-store' } })
        }

        case 'add-preset': {
          const preset = findPreset(String(body.presetId ?? ''))
          if (!preset) throw new Error(`Unknown preset "${body.presetId}"`)
          const usedIds = new Set(this.config.providers.map(p => p.id))
          let id = preset.id
          let suffix = 2
          while (usedIds.has(id)) {
            id = `${preset.id}-${suffix++}`
          }
          const toolName = id === preset.id
            ? preset.toolName
            : `subagent_${id.replace(/[^a-z0-9]+/g, '_')}`
          const displayName = id === preset.id ? preset.displayName : `${preset.displayName} (${suffix - 1})`
          const nextEntry = {
            ...preset,
            ...(preset.command ? { commandMode:'auto' } : {}),
            id,
            displayName,
            toolName,
            enabled: body.enabled !== false,
          }
          await this.saveConfig({
            ...this.config,
            providers: [...this.config.providers, nextEntry],
          })
          return Response.json(await this.liveSnapshot(), { headers: { 'cache-control': 'no-store' } })
        }

        case 'update-delegation': {
          const incoming = body.delegation ?? {}
          if (body.goalAlias !== undefined && typeof body.goalAlias !== 'boolean') throw Error('Expected boolean for goalAlias')
          if (body.goalAlias !== undefined && body.goalAlias !== Boolean(this.config.goalAlias)
            && (!this.ctx.fiber?.entry || typeof getService(this.ctx, 'configEditor')?.edit !== 'function')) {
            throw Error('Editing /go requires a writable Agent Hub configuration')
          }
          await this.saveConfig({
            ...this.config,
            goalAlias: body.goalAlias ?? this.config.goalAlias,
            delegation: { ...this.config.delegation, ...incoming },
          })
          return Response.json(await this.liveSnapshot(), { headers: { 'cache-control': 'no-store' } })
        }

        case 'save-key': {
          const ref = String(body.ref ?? '').trim()
          const value = String(body.value ?? '')
          const credential = await this.auth.saveApiKey(ref, value)
          const refreshTasks = []
          let invalidated = false
          for (const p of this.config.providers) {
            if (p.apiKeyEnv === ref) {
              this.probes.delete(p.id)
              this.shared.catalogs.delete(p.id)
              invalidated = true
              const d = this.drivers.get(p.id)
              if (p.enabled && typeof d?.refreshCatalog === 'function') {
                refreshTasks.push(d.refreshCatalog({ force: true, signal: request.signal }))
              }
            }
          }
          await Promise.allSettled(refreshTasks)
          if (invalidated) await this.shared.diskCache?.flush(this.shared.catalogs)
          return Response.json({ ok: true, credential, state: await this.liveSnapshot() }, { headers: { 'cache-control': 'no-store' } })
        }

        case 'clear-key': {
          const ref = String(body.ref ?? '').trim()
          const credential = await this.auth.clearApiKey(ref)
          let invalidated = false
          for (const p of this.config.providers) {
            if (p.apiKeyEnv === ref) {
              this.probes.delete(p.id)
              this.shared.catalogs.delete(p.id)
              invalidated = true
            }
          }
          if (invalidated) await this.shared.diskCache?.flush(this.shared.catalogs)
          return Response.json({ ok: true, credential, state: await this.liveSnapshot() }, { headers: { 'cache-control': 'no-store' } })
        }

        case 'start-login': {
          const cfg = this.config.providers.find(p => p.id === body.id)
          if (!cfg) throw new Error(`Unknown provider "${body.id}"`)
          const login = await this.auth.startCliLogin(cfg, {
            onSuccess: id => this.handleLoginSuccess(id),
          })
          return Response.json({ ok: true, login, state: await this.liveSnapshot() }, { headers: { 'cache-control': 'no-store' } })
        }

        case 'cancel-login': {
          const id = String(body.id ?? '')
          const cancelled = this.auth.cancelCliLogin(id)
          return Response.json({ ok: true, cancelled, login: this.auth.getLoginStatus(id), state: await this.liveSnapshot() }, { headers: { 'cache-control': 'no-store' } })
        }

        case 'login-status': {
          const id = String(body.id ?? '')
          return Response.json({ ok: true, login: this.auth.getLoginStatus(id), state: await this.liveSnapshot() }, { headers: { 'cache-control': 'no-store' } })
        }

        case 'refresh-models': {
          const id = body.id ? String(body.id).trim() : undefined
          await this.refreshModels(id, request.signal)
          return Response.json(await this.liveSnapshot(), { headers: { 'cache-control': 'no-store' } })
        }

        case 'probe': {
          if (body.id) {
            const probe = await this.probeProvider(String(body.id), request.signal)
            return Response.json({ ok: true, probe, state: await this.liveSnapshot() }, { headers: { 'cache-control': 'no-store' } })
          }
          // Parallelize multi-provider probe checks instead of waiting sequentially.
          const pairs = await Promise.all(
            this.config.providers.map(async (p) => {
              const res = await this.probeProvider(p.id, request.signal).catch(e => ({
                ok: false,
                status: 'error',
                message: e.message,
              }))
              return [p.id, res]
            }),
          )
          const results = Object.fromEntries(pairs)
          return Response.json({ ok: true, results, state: await this.liveSnapshot() }, { headers: { 'cache-control': 'no-store' } })
        }

        case 'test-prompt': {
          const result = await this.testPrompt(
            String(body.id ?? ''),
            body.model ? String(body.model) : undefined,
            body.prompt ? String(body.prompt) : undefined,
          )
          return Response.json(result, { headers: { 'cache-control': 'no-store' } })
        }

        default:
          return Response.json({ error: `Unknown action "${action}"` }, { status: 400 })
      }
    } catch (error) {
      return Response.json({ error: error?.message ?? String(error) }, { status: 400 })
    }
  }
}

/**
 * Recursively strip `undefined` properties so `ctx.configEditor.edit()`'s
 * YAML round-trip (`document.createNode` -> `js-yaml` load -> `isDeepStrictEqual`)
 * matches `next` identically instead of raising a false home-patch override error.
 */
export function stripUndefinedDeep(value) {
  if (Array.isArray(value)) {
    return value.filter(v => v !== undefined).map(stripUndefinedDeep)
  }
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = stripUndefinedDeep(v)
    }
    return out
  }
  return value
}

export function serializeConfigForPatch(config) {
  return stripUndefinedDeep({
    goalAlias: config.goalAlias,
    providers: config.providers.map(p => {
      if (p.commandMode === 'auto') return {...p, command:''}
      if (p.commandMode === 'manual' && p.driver !== 'codex') {
        const {commandMode, ...manual} = p
        return manual
      }
      return p
    }),
    delegation: config.delegation,
  })
}

function registerLocalAgentHubService(ctx, serviceApi) {
  if (CordisService && typeof ctx?.provide === 'function') {
    class LocalAgentHub extends CordisService {
      constructor(targetCtx) {
        super(targetCtx, 'localAgentHub', true)
      }
      listProviders() { return serviceApi.listProviders() }
      getCatalog() { return serviceApi.getCatalog() }
      onChange(listener) { return serviceApi.onChange(listener) }
    }
    new LocalAgentHub(ctx)
  } else if (ctx && typeof ctx === 'object') {
    if (typeof ctx.provide === 'function') {
      try { ctx.provide('localAgentHub', serviceApi) } catch {}
    }
    if (typeof ctx.set === 'function') {
      try { ctx.set('localAgentHub', serviceApi) } catch {}
    }
    if (ctx.fiber === undefined) {
      ctx.localAgentHub = serviceApi
    }
  }
}

export function apply(ctx, config = {}, options = {}) {
  const hub = new AgentHubRuntime(ctx, config, options)
  const localAgentHub = hub.createLocalAgentHubApi()
  hub.localAgentHub = localAgentHub
  registerLocalAgentHubService(ctx, localAgentHub)
  const hasInject = typeof ctx.inject === 'function'
  hub.mountAll({ deferInjectedBridges: hasInject })

  // Optional `ctx.chatUi` lifecycle tracking (no direct cross-plugin coupling).
  const optionalDisposers = []
  bindOptionalService(ctx, 'chatUi', optionalDisposers, () => () => {})

  // Register authenticated HTTP API routes whenever `connection` is mounted.
  const registerConnectionRoute = (targetCtx) => {
    const conn = getService(targetCtx, 'connection')
    if (!conn?.fetch?.register) return
    conn.fetch.register({
      path: API_ROUTE,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: req => hub.handleApiRequest(req),
    })
    conn.fetch.register({
      path: API_REFRESH_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: req => hub.handleApiRequest(req),
    })
  }

  if (hasInject) {
    ctx.inject(['connection'], registerConnectionRoute)
    if (hub.config.goalAlias) ctx.inject(['commands'], mountGoalAlias)
    ctx.inject(['subagents', 'tools'], (scope) => {
      if (hub.disposed) return
      hub.subagentsReady = true
      hub.mountSubagents()
      if (hub.systemPromptReady) {
        hub.syncSystemPrompt()
      }
      scope?.effect?.(() => () => {
        hub.subagentsReady = false
        hub.subagentBridge.clearSubagents()
        if (!hub.disposed && hub.systemPromptReady) {
          hub.syncSystemPrompt()
        }
      }, 'agent-hub: subagent bridge cleanup')
    })
    ctx.inject(['systemPrompt'], (scope) => {
      if (hub.disposed) return
      hub.systemPromptReady = true
      hub.syncSystemPrompt()
      scope?.effect?.(() => () => {
        hub.systemPromptReady = false
        hub.subagentBridge.clearSystemPrompt()
      }, 'agent-hub: delegation prompt cleanup')
    })
    ctx.inject(['credentials'], (c) => {
      const off = c.on?.('credentials/reference-updated', () => {
        if (!hub.disposed) {
          hub.probes.clear()
          hub.shared.catalogs.clear()
          hub.shared.diskCache?.scheduleSave(hub.shared.catalogs)
          hub.notifyLocalAgentHubChange()
        }
      })
      if (typeof off === 'function') c.effect?.(() => off, 'agent-hub: cred invalidation')
    })
  } else {
    registerConnectionRoute(ctx)
    if (hub.config.goalAlias) mountGoalAlias(ctx)
  }

  ctx.effect(() => {
    const timer = setInterval(async () => {
      if (hub.disposed) return
      for (const p of hub.config.providers) {
        if (hub.disposed) return
        if (!p.enabled) continue
        await hub.drivers.get(p.id)?.refreshCatalog?.().catch(() => false)
      }
    }, CATALOG_REFRESH_MS)
    timer.unref?.()
    return () => {
      clearInterval(timer)
      for (const d of optionalDisposers.splice(0)) {
        try { d() } catch {}
      }
      return hub.detachOnFiberDispose()
    }
  }, 'agent-hub: lifecycle')

  return hub
}
