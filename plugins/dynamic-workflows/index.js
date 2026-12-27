/**
 * Host entry point for `@local/dsh-workflows` (Mode 3: Dynamic Workflows).
 *
 * Composes:
 *  - Per-record durable storage via `@deepseek-ai/dsh-storage-domain` (`local_workflows`)
 *  - Authenticated Python 3 IPC DSL (`agent`, `parallel`, `pipeline`, `phase`, `log`,
 *    `tokens_used`, `with_budget`, `trajectory`, `call_tool`, top-level `await`)
 *  - Headless-safe approval gate (`ctx.userQuestions` / `danger-full-access` / `.dsh/workflows/approved.json` / `programmaticApproved`)
 *  - Saved workflows discovery in `.agents/workflows/` and `~/.dsh/workflows/`
 *  - Root-session `run_workflow` tool, `/run-workflow` slash command, `localDshWorkflows/follow` Typert stream,
 *    and `/api/dsh-workflows/*` HTTP endpoints.
 */

import { DomainWorkflowRepository } from './core/storage/domain-repository.js'
import { InMemoryWorkflowRepository, normalizeSettings } from './core/storage/repository.js'
import { WorkflowService } from './core/service/workflow-service.js'
import { WorkflowsHttpController } from './core/transport/http-controller.js'
import { registerWorkflowTools } from './core/agent/tools.js'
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

export const name = 'dynamic-workflows'
export const inject = ['tools']
export const provide = ['dshWorkflows']

function registerWorkflowsService(ctx, service) {
  const api = {
    runWorkflow: (opts, signal) => service.runWorkflow(opts, signal),
    listSavedWorkflows: cwd => service.listSavedWorkflows(cwd),
    listRuns: opts => service.listRuns(opts),
    getRun: runId => service.getRun(runId),
    getActiveRunForSession: sessionId => service.getActiveRunForSession(sessionId),
    stopRun: (runId, reason) => service.stopRun(runId, reason),
    getSettings: () => service.getSettings(),
    updateSettings: patch => service.updateSettings(patch),
    approveScriptHash: (sha256, cwd, meta) => service.approveScriptHash(sha256, cwd, meta),
    get eventBus() { return service.eventBus },
  }

  if (CordisService && typeof ctx?.provide === 'function') {
    class DshWorkflowsService extends CordisService {
      constructor(targetCtx) {
        super(targetCtx, 'dshWorkflows', true)
      }
      runWorkflow(opts, signal) { return api.runWorkflow(opts, signal) }
      listSavedWorkflows(cwd) { return api.listSavedWorkflows(cwd) }
      listRuns(opts) { return api.listRuns(opts) }
      getRun(runId) { return api.getRun(runId) }
      getActiveRunForSession(sessionId) { return api.getActiveRunForSession(sessionId) }
      stopRun(runId, reason) { return api.stopRun(runId, reason) }
      getSettings() { return api.getSettings() }
      updateSettings(patch) { return api.updateSettings(patch) }
      approveScriptHash(sha256, cwd, meta) { return api.approveScriptHash(sha256, cwd, meta) }
      get eventBus() { return api.eventBus }
    }
    new DshWorkflowsService(ctx)
  } else if (ctx && typeof ctx === 'object') {
    if (typeof ctx.provide === 'function') {
      try { ctx.provide('dshWorkflows', api) } catch {}
    }
    if (typeof ctx.set === 'function') {
      try { ctx.set('dshWorkflows', api) } catch {}
    }
    if (ctx.fiber === undefined) {
      ctx.dshWorkflows = api
    }
  }
  return api
}

export async function createDynamicWorkflowsRuntime(ctx, rawConfig = {}, overrides = {}) {
  const defaults = normalizeSettings(rawConfig)
  const storageDomain = getOptionalService(ctx, 'storageDomain')
  const repository = overrides.repository
    ?? (storageDomain
      ? await DomainWorkflowRepository.open(storageDomain, defaults)
      : new InMemoryWorkflowRepository({ initialSettings: defaults }))

  if (overrides.isDisposed?.()) {
    await repository.close?.()
    return null
  }

  const service = new WorkflowService(ctx, {
    repository,
    dshHome: overrides.dshHome ?? null,
    customAgentRunner: overrides.customAgentRunner ?? null,
  })
  const http = new WorkflowsHttpController(service)
  const publicApi = registerWorkflowsService(ctx, service)

  const disposers = []
  let disposal = null

  const dispose = () => (disposal ??= cleanup())
  const cleanup = async () => {
    const errors = []
    const pending = []
    for (const fn of [...disposers].reverse()) {
      try {
        const ret = fn?.()
        if (ret && typeof ret.then === 'function') pending.push(ret)
      } catch (err) {
        errors.push(err)
      }
    }
    if (pending.length > 0) {
      const settled = await Promise.allSettled(pending)
      for (const item of settled) {
        if (item.status === 'rejected') errors.push(item.reason)
      }
    }
    try { await service.dispose() } catch (err) { errors.push(err) }
    try { await repository.close() } catch (err) { errors.push(err) }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'dynamic-workflows cleanup failed')
  }

  try {
    disposers.push(registerWorkflowTools(ctx, service))
    bindOptionalService(ctx, 'connection', disposers, targetCtx => http.register(targetCtx))
    bindOptionalService(ctx, 'systemPrompt', disposers, targetCtx => registerPromptSection(targetCtx, service))
    bindOptionalService(ctx, 'commands', disposers, targetCtx => registerSlashCommands(targetCtx, service))
  } catch (error) {
    await dispose().catch(() => {})
    throw error
  }

  return {
    repository,
    service,
    http,
    publicApi,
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
  }, 'dynamic-workflows: lifecycle')

  try {
    runtime = await createDynamicWorkflowsRuntime(ctx, config, { isDisposed: () => disposed })
  } finally {
    ready.resolve()
  }
  if (disposed || !runtime) return runtime?.dispose()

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
      install(
        ctx,
        runtime.service,
        'localDshWorkflows',
        domain => domain.getSnapshotState(),
        TypertRemoteService,
      )
    }
  }
}
