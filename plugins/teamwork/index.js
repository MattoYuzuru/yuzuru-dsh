/**
 * Host entry point for `@local/dsh-teamwork` (Mode 5: Teamwork).
 *
 * Provides Cordis service `dshTeamwork` (`startTeamwork`, `getProject`, `approveProject`, `controlProject`),
 * registers root-scoped `teamwork` tool, conditional PTC-aware `systemPrompt.section` (order `2600`),
 * `/teamwork` slash command, `/api/dsh-teamwork*` HTTP endpoints, and `localDshTeamwork/follow` stream.
 */

import { DomainTeamworkRepository } from './core/storage/domain-repository.js'
import { InMemoryTeamworkRepository } from './core/storage/repository.js'
import { normalizeSettings } from './core/domain/types.js'
import { TeamworkService } from './core/service/teamwork-service.js'
import { TeamworkHttpController } from './core/transport/http-controller.js'
import { registerTeamworkTool } from './core/agent/tools.js'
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

export const name = 'teamwork'
export const inject = []
export const provide = ['dshTeamwork']

function createPublicServiceApi(service) {
  return {
    startTeamwork: (opts, meta) => service.startTeamwork(opts, meta),
    getProject: id => service.getProject(id),
    listProjects: () => service.listProjects(),
    approveProject: (id, meta) => service.approveProject(id, meta),
    controlProject: (id, action, meta) => service.controlProject(id, action, meta),
    getSettings: () => service.getSettings(),
    updateSettings: patch => service.updateSettings(patch),
    get eventBus() { return service.eventBus },
  }
}

function registerDshTeamworkService(ctx, serviceApi) {
  if (CordisService && typeof ctx?.provide === 'function') {
    class DshTeamwork extends CordisService {
      constructor(targetCtx) {
        super(targetCtx, 'dshTeamwork', true)
      }
      startTeamwork(opts, meta) { return serviceApi.startTeamwork(opts, meta) }
      getProject(id) { return serviceApi.getProject(id) }
      listProjects() { return serviceApi.listProjects() }
      approveProject(id, meta) { return serviceApi.approveProject(id, meta) }
      controlProject(id, action, meta) { return serviceApi.controlProject(id, action, meta) }
      getSettings() { return serviceApi.getSettings() }
      updateSettings(patch) { return serviceApi.updateSettings(patch) }
      get eventBus() { return serviceApi.eventBus }
    }
    new DshTeamwork(ctx)
  } else if (ctx && typeof ctx === 'object') {
    if (typeof ctx.provide === 'function') {
      try { ctx.provide('dshTeamwork', serviceApi) } catch {}
    }
    if (typeof ctx.set === 'function') {
      try { ctx.set('dshTeamwork', serviceApi) } catch {}
    }
    if (ctx.fiber === undefined) {
      ctx.dshTeamwork = serviceApi
    }
  }
  return serviceApi
}

export async function createTeamworkRuntime(ctx, rawConfig = {}, overrides = {}) {
  const defaults = normalizeSettings(rawConfig)
  const storageDomain = getOptionalService(ctx, 'storageDomain')
  const repository = overrides.repository
    ?? (storageDomain
      ? await DomainTeamworkRepository.open(storageDomain, defaults)
      : new InMemoryTeamworkRepository({ initialSettings: defaults }))

  if (overrides.isDisposed?.()) {
    await repository.close().catch(() => {})
    return null
  }

  const service = new TeamworkService(ctx, repository, { runner: overrides.runner ?? null })
  const http = new TeamworkHttpController(service)
  const publicApi = registerDshTeamworkService(ctx, createPublicServiceApi(service))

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
    if (errors.length > 1) throw new AggregateError(errors, 'teamwork cleanup failed')
  }

  try {
    bindOptionalService(ctx, 'connection', disposers, targetCtx => http.register(targetCtx))
    bindOptionalService(ctx, 'tools', disposers, targetCtx => registerTeamworkTool(targetCtx, service))
    bindOptionalService(ctx, 'systemPrompt', disposers, targetCtx => registerPromptSection(targetCtx))
    bindOptionalService(ctx, 'commands', disposers, targetCtx => registerSlashCommands(targetCtx, service))

    if (typeof ctx.on === 'function') {
      const offSessionStop = ctx.on('workspace/session-stop', async ({ sessionIds } = {}) => {
        if (!Array.isArray(sessionIds) || sessionIds.length === 0) return
        const stopped = new Set(sessionIds)
        for (const p of service.listProjects()) {
          if (p.status === 'running' && p.milestones?.some(m => stopped.has(m.orchestratorSessionId) || m.workers?.some(w => stopped.has(w.sessionId)))) {
            await service.controlProject(p.id, 'stop').catch(() => {})
          }
        }
      })
      if (typeof offSessionStop === 'function') disposers.push(offSessionStop)
    }
  } catch (error) {
    await dispose().catch(() => {})
    throw error
  }

  return {
    repository,
    service,
    publicApi,
    http,
    dispose,
  }
}

export async function apply(ctx, config = {}) {
  let disposed = false
  let runtime
  const ready = Promise.withResolvers()

  ctx.effect(() => async () => {
    disposed = true
    if (!runtime) await ready.promise
    return runtime?.dispose()
  }, 'teamwork: lifecycle')

  try {
    runtime = await createTeamworkRuntime(ctx, config, { isDisposed: () => disposed })
  } finally {
    ready.resolve()
  }
  if (disposed || !runtime) {
    await runtime?.dispose()
    return
  }

  const svc = runtime.service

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
      install(ctx, svc, 'localDshTeamwork', domain => domain.getState(), TypertRemoteService)
    }
  }
}
