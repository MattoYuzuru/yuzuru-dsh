/**
 * Host entry point for `@local/dsh-daily-tasks`.
 *
 * Composes:
 *  - Per-record durable storage via `@deepseek-ai/dsh-storage-domain` (`local_daily_tasks`)
 *  - Incremental lazy O(1) day-summary & tag index (`HistoryIndex`)
 *  - Domain & application service (`ChecklistService`) with long-term date history, search,
 *    multi-day rollover, and serialized empty-tombstone pruning
 *  - Strategy-based exporters (UTF-8 dual-MIME/Unicode clipboard, Obsidian Markdown, RFC 5545 `.ics`, calendar links)
 *  - Authenticated Host HTTP + DSH Remote transport (`/api/daily-tasks*`)
 *  - 3 consolidated model-agnostic agent tools (`daily_tasks_list`, `daily_tasks_update`, `daily_tasks_export`)
 *    + conditional `toolStep.declarations`-gated KV-cache-safe system prompt section
 *  - Zero-token slash commands (`/today`, `/todo`)
 */

import { DomainChecklistRepository } from './core/storage/domain-repository.js'
import { InMemoryChecklistRepository, normalizeSettings } from './core/storage/repository.js'
import { ChecklistService } from './core/service/checklist-service.js'
import { ExportRegistry } from './core/export/registry.js'
import { HostClipboardBridge } from './core/export/macos-bridge.js'
import { DailyTasksHttpController } from './core/transport/http-controller.js'
import { registerDailyTaskTools } from './core/agent/tools.js'
import { registerPromptSection } from './core/agent/prompt-section.js'
import { registerSlashCommands } from './core/agent/commands.js'
import { bindOptionalService, getOptionalService } from './core/shared/cordis-utils.js'

export const name = 'daily-tasks'
export const inject = ['storageDomain', 'connection', 'tools']

const DEFAULT_PRUNE_DELAY_MS = 1500

/**
 * Create a self-contained runtime instance (used by `apply` and directly in integration tests).
 * @param {object} ctx
 * @param {object} [rawConfig]
 * @param {{ repository?: import('./core/storage/repository.js').ChecklistRepository, clipboardBridge?: HostClipboardBridge, clock?: () => Date, pruneDelayMs?: number | null }} [overrides]
 */
export async function createDailyTasksRuntime(ctx, rawConfig = {}, overrides = {}) {
  const defaults = normalizeSettings(rawConfig)
  const storageDomain = getOptionalService(ctx, 'storageDomain')
  const repository = overrides.repository
    ?? (storageDomain
      ? await DomainChecklistRepository.open(storageDomain, defaults)
      : new InMemoryChecklistRepository({ initialSettings: defaults }))

  const service = new ChecklistService(repository, {
    clock: overrides.clock,
  })
  const exporter = new ExportRegistry(service, {
    clipboardBridge: overrides.clipboardBridge ?? new HostClipboardBridge(),
  })
  const http = new DailyTasksHttpController(service, exporter)

  const disposers = []
  let disposed = false
  let pruneTimer = null
  let activePrunePromise = null

  const dispose = async () => {
    if (disposed) return
    disposed = true

    if (pruneTimer) {
      clearTimeout(pruneTimer)
      pruneTimer = null
    }

    const errors = []
    const pending = []

    // Run all synchronous disposers on the current tick (before any await) so Cordis
    // hot-reloads unregister routes, tools, prompt sections, and commands immediately
    // without colliding with re-registration.
    for (const fn of [...disposers].reverse()) {
      try {
        const ret = fn?.()
        if (ret && typeof ret.then === 'function') pending.push(ret)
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

    if (activePrunePromise) {
      await activePrunePromise.catch(() => {})
      activePrunePromise = null
    }

    try {
      await repository.close()
    } catch (error) {
      errors.push(error)
    }
    service.eventBus.clear()
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'daily-tasks cleanup failed')
  }

  try {
    disposers.push(http.register(ctx))
    disposers.push(registerDailyTaskTools(ctx, service, exporter))

    // Optional Host services: bind via Cordis-safe helper (zero bare `ctx[prop]` access).
    bindOptionalService(ctx, 'systemPrompt', disposers, targetCtx => registerPromptSection(targetCtx))
    bindOptionalService(ctx, 'commands', disposers, targetCtx => registerSlashCommands(targetCtx, service, exporter))

    // Non-blocking background cleanup of legacy empty day tombstones (0ms impact on `apply()`).
    const pruneDelayMs = overrides.pruneDelayMs === undefined ? DEFAULT_PRUNE_DELAY_MS : overrides.pruneDelayMs
    if (typeof pruneDelayMs === 'number' && pruneDelayMs >= 0) {
      pruneTimer = setTimeout(() => {
        pruneTimer = null
        if (disposed) return
        activePrunePromise = service.pruneEmptyDays({ isDisposed: () => disposed }).catch(() => {})
      }, pruneDelayMs)
      pruneTimer.unref?.()
    }
  } catch (error) {
    await dispose().catch(() => {})
    throw error
  }

  return {
    repository,
    service,
    exporter,
    http,
    dispose,
  }
}

export async function apply(ctx, config = {}) {
  let disposed = false
  let runtime
  ctx.effect(() => () => {
    disposed = true
    return runtime?.dispose()
  }, 'daily-tasks: lifecycle')
  runtime = await createDailyTasksRuntime(ctx, config)
  if (disposed) return runtime.dispose()

  let TypertRemoteService = null
  try {
    const mod = await import('@deepseek-ai/dsh-typert-protocol')
    if (typeof mod?.TypertRemoteService === 'function') {
      TypertRemoteService = mod.TypertRemoteService
    }
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      throw error
    }
  }

  if (!disposed && typeof TypertRemoteService === 'function') {
    const { install } = await import('./core/transport/follow.js')
    if (!disposed) {
      install(ctx, runtime.service, 'localDailyTasks', domain => ({ today: domain.today() }), TypertRemoteService)
    }
  }
}
