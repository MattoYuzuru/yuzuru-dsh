/**
 * Host entry point for `@local/dsh-swarm` (Mode 4: Swarm).
 *
 * Composes:
 *  - Durable `local_swarm` storage via `@deepseek-ai/dsh-storage-domain`
 *  - Cordis service `dshSwarm` (`createSwarm`, `postMessage`, `readBoard`, `getSwarm`, `stopSwarm`)
 *  - Scoped agent tools (`swarm`, `post_message`, `read_board`, `swarm_wait`) via `SwarmToolAccessRegistry`
 *  - Conditional PTC + native `systemPrompt.section` (`local-swarm:guidance`, order `2595`)
 *  - `/swarm` zero-token slash command
 *  - `workspace/session-stop` & crash recovery cleanup hooks
 *  - Authenticated Host HTTP (`/api/dsh-swarm/*`) + `localDshSwarm/follow` Typert stream
 */

import { DomainSwarmRepository } from './core/storage/domain-repository.js'
import { DEFAULT_SWARM_SETTINGS, InMemorySwarmRepository, normalizeSettings } from './core/storage/repository.js'
import { SwarmService } from './core/service/swarm-service.js'
import { SwarmHttpController } from './core/transport/http-controller.js'
import { SwarmToolAccessRegistry, registerSwarmTools } from './core/agent/tools.js'
import { registerPromptSection } from './core/agent/prompt-section.js'
import { registerSlashCommands } from './core/agent/commands.js'
import { bindOptionalService, getOptionalService } from './core/shared/cordis-utils.js'

let CordisService = null
try {
  const mod = await import('@deepseek-ai/cordis')
  if (typeof mod?.Service === 'function') CordisService = mod.Service
} catch {
  // Standalone/test runtime without @deepseek-ai/cordis installed.
}

let Schema = null
try {
  const mod = await import('@deepseek-ai/schemastery')
  if (typeof mod?.default?.object === 'function') Schema = mod.default
} catch {}

export const name = 'swarm'
export const inject = []
export const provide = ['dshSwarm']

export const Config = Schema
  ? Schema.object({
      monitorEnabled: Schema.boolean().default(DEFAULT_SWARM_SETTINGS.monitorEnabled),
      monitorIntervalMs: Schema.number().step(1).min(1000).max(600_000).default(DEFAULT_SWARM_SETTINGS.monitorIntervalMs),
      defaultWorkspace: Schema.union(['inherit', 'share', 'branch']).default(DEFAULT_SWARM_SETTINGS.defaultWorkspace),
      maxWorkers: Schema.number().step(1).min(1).max(64).default(DEFAULT_SWARM_SETTINGS.maxWorkers),
      autoDisposeWaiting: Schema.boolean().default(DEFAULT_SWARM_SETTINGS.autoDisposeWaiting),
      autoDetectPlanFiles: Schema.boolean().default(DEFAULT_SWARM_SETTINGS.autoDetectPlanFiles),
      allowCuaInWorkers: Schema.boolean().default(DEFAULT_SWARM_SETTINGS.allowCuaInWorkers),
    })
  : undefined

function createPublicServiceApi(service) {
  return {
    createSwarm: opts => service.createSwarm(opts),
    postMessage: opts => service.postMessage(opts),
    readBoard: opts => service.readBoard(opts),
    getSwarm: idOrSession => service.getSwarm(idOrSession),
    stopSwarm: (idOrSession, opts) => service.stopSwarm(idOrSession, opts),
    listSwarms: () => service.listSwarms(),
    addMembers: opts => service.addMembers(opts),
    switchMemberModel: opts => service.switchMemberModel(opts),
    killMember: opts => service.killMember(opts),
    manageChannel: opts => service.manageChannel(opts),
    waitForBoard: opts => service.waitForBoard(opts),
    listModels: opts => service.listModels(opts),
    getSnapshot: id => service.getSnapshot(id),
    get eventBus() { return service.eventBus },
  }
}

function registerDshSwarmService(ctx, serviceApi) {
  if (CordisService && typeof ctx?.provide === 'function') {
    class DshSwarm extends CordisService {
      constructor(targetCtx) {
        super(targetCtx, 'dshSwarm', true)
      }
      createSwarm(opts) { return serviceApi.createSwarm(opts) }
      postMessage(opts) { return serviceApi.postMessage(opts) }
      readBoard(opts) { return serviceApi.readBoard(opts) }
      getSwarm(idOrSession) { return serviceApi.getSwarm(idOrSession) }
      stopSwarm(idOrSession, opts) { return serviceApi.stopSwarm(idOrSession, opts) }
      listSwarms() { return serviceApi.listSwarms() }
      addMembers(opts) { return serviceApi.addMembers(opts) }
      switchMemberModel(opts) { return serviceApi.switchMemberModel(opts) }
      killMember(opts) { return serviceApi.killMember(opts) }
      manageChannel(opts) { return serviceApi.manageChannel(opts) }
      waitForBoard(opts) { return serviceApi.waitForBoard(opts) }
      listModels(opts) { return serviceApi.listModels(opts) }
      getSnapshot(id) { return serviceApi.getSnapshot(id) }
      get eventBus() { return serviceApi.eventBus }
    }
    new DshSwarm(ctx)
  } else if (ctx && typeof ctx === 'object') {
    if (typeof ctx.provide === 'function') {
      try { ctx.provide('dshSwarm', serviceApi) } catch {}
    }
    if (typeof ctx.set === 'function') {
      try { ctx.set('dshSwarm', serviceApi) } catch {}
    }
    if (ctx.fiber === undefined) {
      ctx.dshSwarm = serviceApi
    }
  }
}

export async function createSwarmRuntime(ctx, rawConfig = {}, overrides = {}) {
  const defaults = normalizeSettings(rawConfig)
  const storageDomain = getOptionalService(ctx, 'storageDomain')
  const repository = overrides.repository
    ?? (storageDomain
      ? await DomainSwarmRepository.open(storageDomain, defaults)
      : new InMemorySwarmRepository({ initialSettings: defaults }))

  if (overrides.isDisposed?.()) {
    await repository.close().catch(() => {})
    return null
  }

  const toolRegistry = overrides.toolRegistry ?? new SwarmToolAccessRegistry()
  const service = new SwarmService(ctx, repository, {
    toolRegistry,
    agentDriver: overrides.agentDriver,
    worktrees: overrides.worktrees,
    monitor: overrides.monitor,
  })
  const http = new SwarmHttpController(service)

  const disposers = []
  let disposed = false

  const dispose = async () => {
    if (disposed) return
    disposed = true
    const errors = []
    const pending = []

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

    try {
      await service.dispose()
    } catch (error) {
      errors.push(error)
    }

    try {
      await repository.close()
    } catch (error) {
      errors.push(error)
    }

    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'swarm cleanup failed')
  }

  try {
    registerDshSwarmService(ctx, createPublicServiceApi(service))

    bindOptionalService(ctx, 'connection', disposers, targetCtx => http.register(targetCtx))
    bindOptionalService(ctx, 'tools', disposers, targetCtx => registerSwarmTools(targetCtx, service, toolRegistry))
    bindOptionalService(ctx, 'systemPrompt', disposers, targetCtx => registerPromptSection(targetCtx))
    bindOptionalService(ctx, 'commands', disposers, targetCtx => registerSlashCommands(targetCtx, service))

    // Hook `workspace/session-stop` for clean worker/worktree teardown when sessions stop
    if (typeof ctx.on === 'function') {
      try {
        const offSessionStop = ctx.on('workspace/session-stop', async ({ sessionIds } = {}) => {
          await service.handleSessionStop(sessionIds)
        })
        if (typeof offSessionStop === 'function') disposers.push(offSessionStop)
      } catch {}
    }

    await service.recoverFromCrash()
  } catch (error) {
    await dispose().catch(() => {})
    throw error
  }

  return {
    repository,
    service,
    http,
    toolRegistry,
    dispose,
  }
}

export async function apply(ctx, config = {}) {
  let disposed = false
  let runtime
  const ready = Promise.withResolvers()

  ctx.effect(() => async () => {
    disposed = true
    await ready.promise
    return runtime?.dispose()
  }, 'swarm: lifecycle')

  try {
    runtime = await createSwarmRuntime(ctx, config, { isDisposed: () => disposed })
  } finally {
    ready.resolve()
  }
  if (disposed || !runtime) {
    await runtime?.dispose()
    return
  }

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
      install(ctx, runtime.service, 'localDshSwarm', domain => domain.getSnapshot(), TypertRemoteService)
    }
  }
}
