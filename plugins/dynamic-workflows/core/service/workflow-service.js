/**
 * Core application service for `@local/dsh-workflows` (`provide = ['dshWorkflows']`).
 */

import { randomUUID } from 'node:crypto'
import { getOptionalService } from '../shared/cordis-utils.js'
import { WorkflowApprovalError, WorkflowNotFoundError, WorkflowValidationError } from '../shared/errors.js'
import { WorkflowEventBus } from './event-bus.js'
import { approveScriptHash, computeScriptHash, WorkflowApprovalGate } from './approval.js'
import { listSavedWorkflows, resolveWorkflowScript, validateWorkflowArgs } from './discovery.js'
import { capturePreWorkflowTrajectory } from './trajectory.js'
import { WorkflowToolExecutor } from './tool-executor.js'
import { WorkflowAgentDriver } from './agent-driver.js'
import { runPythonWorkflowOverIpc } from '../ipc/bridge.js'

const MAX_RUN_LOGS = 400

function resolveSessionStepIndex(parent) {
  const events = parent?.session?.events
  if (!Array.isArray(events)) return 0
  let count = 0
  for (const ev of events) {
    if (ev?.type === 'step/start') count += 1
  }
  return count
}

function resolveWorkspaces(ctx, cwd, parent) {
  const set = new Set()
  if (cwd) set.add(cwd)
  const wd = getOptionalService(ctx, 'workingDirectory')
  if (wd) {
    try {
      const p = typeof wd.get === 'function'
        ? wd.get(parent?.session ?? parent?.id)
        : (typeof wd.current === 'function' ? wd.current() : wd.path)
      if (typeof p === 'string' && p.trim()) set.add(p.trim())
    } catch {}
  }
  return [...set]
}

export class WorkflowService {
  constructor(ctx, { repository, dshHome = null, customAgentRunner = null } = {}) {
    this.ctx = ctx
    this.repository = repository
    this.dshHome = dshHome
    this.customAgentRunner = customAgentRunner
    this.eventBus = new WorkflowEventBus()
    this.approvalGate = new WorkflowApprovalGate(ctx, { dshHome })
    this.toolExecutor = new WorkflowToolExecutor(ctx)
    this.activeControllers = new Map() // runId -> { abortController, promise, driver }
    this.sessionModes = new Map() // sessionId -> { armed, task, updatedAt }
    this.disposed = false
  }

  getSettings() {
    return this.repository.getSettings()
  }

  async updateSettings(patch) {
    const next = await this.repository.saveSettings(patch)
    this.eventBus.emit('settings:updated', { settings: next })
    return next
  }

  listRuns({ sessionId = null, limit = 30 } = {}) {
    return this.repository.listRuns({ sessionId, limit })
  }

  getRun(runId) {
    return this.repository.getRun(runId)
  }

  getActiveRunForSession(sessionId) {
    if (!sessionId) return null
    const runs = this.repository.listRuns({ sessionId, limit: 20 })
    return runs.find(r => r.status === 'running' || r.status === 'pending_approval') ?? null
  }

  listSavedWorkflows(cwd = null) {
    return listSavedWorkflows(cwd || this.resolveDefaultCwd(), { dshHome: this.dshHome })
  }

  resolveDefaultCwd(parent = null) {
    const wd = getOptionalService(this.ctx, 'workingDirectory')
    if (wd) {
      try {
        const p = typeof wd.get === 'function'
          ? wd.get(parent?.session ?? parent?.id)
          : (typeof wd.current === 'function' ? wd.current() : wd.path)
        if (typeof p === 'string' && p.trim()) return p.trim()
      } catch {}
    }
    if (typeof parent?.session?.header?.cwd === 'string' && parent.session.header.cwd.trim()) {
      return parent.session.header.cwd.trim()
    }
    return process.cwd()
  }

  getSessionMode(sessionId) {
    if (!sessionId) return null
    return this.sessionModes.get(String(sessionId)) ?? null
  }

  setSessionMode(sessionId, mode) {
    if (!sessionId) return null
    const key = String(sessionId)
    if (!mode || !mode.armed) {
      this.sessionModes.delete(key)
      return null
    }
    const normalized = {
      armed: true,
      task: String(mode.task ?? '').trim(),
      updatedAt: Date.now(),
    }
    this.sessionModes.set(key, normalized)
    return normalized
  }

  clearSessionMode(sessionId) {
    if (sessionId) this.sessionModes.delete(String(sessionId))
  }

  approveScriptHash(sha256, cwd = null, meta = {}) {
    return approveScriptHash(sha256, cwd || this.resolveDefaultCwd(), {
      dshHome: this.dshHome,
      ...meta,
    })
  }

  getSnapshotState(cwd = null) {
    return {
      runs: this.listRuns({ limit: 30 }),
      savedWorkflows: this.listSavedWorkflows(cwd),
      settings: this.getSettings(),
    }
  }

  async stopRun(runId, reason = 'Stopped by user') {
    const entry = this.activeControllers.get(runId)
    if (entry) {
      entry.stoppedByUser = true
      entry.stopReason = reason
      entry.abortController.abort(new Error(reason))
      await entry.driver?.disposeAll?.().catch(() => {})
      await entry.promise?.catch(() => {})
    }
    const latest = this.repository.getRun(runId)
    if (!latest) throw new WorkflowNotFoundError(`Workflow run "${runId}" not found`)
    return latest
  }

  /**
   * Execute a Dynamic Workflow script (inline `script` or saved/path `scriptPath`).
   * Consumed by `run_workflow` tool, `/run-workflow` slash command, HTTP API, and
   * host meta-orchestrators (like `agent-factory` via `programmaticApproved: true`).
   */
  async runWorkflow(opts = {}, externalSignal = undefined) {
    if (this.disposed) {
      throw new WorkflowValidationError('Dynamic Workflows service is disposed')
    }

    const parent = opts.parent ?? null
    const sessionId = opts.sessionId ?? parent?.id ?? null
    const cwd = opts.cwd || this.resolveDefaultCwd(parent)
    const settings = this.getSettings()
    const description = String(opts.description ?? opts.Description ?? '').trim()

    let script = typeof opts.script === 'string'
      ? opts.script
      : (typeof opts.Script === 'string' ? opts.Script : '')
    const rawScriptPath = opts.scriptPath ?? opts.ScriptPath ?? null
    let resolvedScriptPath = null
    let isSavedTrusted = false
    let argsSchema = opts.argsSchema ?? null
    let title = description || 'Dynamic Workflow'

    if (rawScriptPath) {
      const resolved = resolveWorkflowScript({
        scriptPath: rawScriptPath,
        cwd,
        dshHome: this.dshHome,
      })
      script = resolved.source
      resolvedScriptPath = resolved.resolvedPath
      isSavedTrusted = resolved.isSavedTrusted
      argsSchema = argsSchema ?? resolved.argsSchema
      title = description || resolved.metadata?.name || resolved.metadata?.id || title
    }

    if (!script || !script.trim()) {
      throw new WorkflowValidationError('Provide either `Script` or `ScriptPath` to run_workflow')
    }

    const rawArgs = opts.args ?? opts.Args ?? {}
    const args = validateWorkflowArgs(rawArgs, argsSchema)
    const scriptHash = computeScriptHash(script)
    const runId = `wf-${randomUUID().slice(0, 12)}`
    const now = Date.now()

    const runRecord = {
      schemaVersion: 1,
      id: runId,
      sessionId,
      title,
      description: description || title,
      scriptHash,
      scriptPath: resolvedScriptPath,
      cwd,
      status: 'pending_approval',
      currentPhase: null,
      phases: [],
      logs: [],
      agents: [],
      tokens: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
      },
      returnValue: null,
      error: null,
      traceback: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    }

    await this.repository.saveRun(runRecord)
    this.eventBus.emit('run:created', { run: runRecord })

    const runAbort = new AbortController()
    const combinedSignal = externalSignal ? AbortSignal.any([externalSignal, runAbort.signal]) : runAbort.signal
    const driver = new WorkflowAgentDriver(this.ctx, { customAgentRunner: this.customAgentRunner })
    const activeEntry = {
      abortController: runAbort,
      driver,
      stoppedByUser: false,
      stopReason: null,
      promise: null,
    }
    this.activeControllers.set(runId, activeEntry)

    const persistAndEmit = async (eventType, extra = {}) => {
      runRecord.updatedAt = Date.now()
      await this.repository.saveRun(runRecord)
      this.eventBus.emit(eventType, { runId, run: runRecord, ...extra })
    }

    const executeFlow = async () => {
      try {
        await this.approvalGate.ensureApproved({
          script,
          scriptPath: resolvedScriptPath,
          isSavedTrusted,
          description: runRecord.description,
          cwd,
          parent,
          sessionId,
          programmaticApproved: opts.programmaticApproved === true,
          autoApproveDangerFullAccess: settings.autoApproveDangerFullAccess,
          signal: combinedSignal,
        })

        runRecord.status = 'running'
        await persistAndEmit('run:updated')

        if (sessionId) this.clearSessionMode(sessionId)

        const trajectorySnapshot = await capturePreWorkflowTrajectory(this.ctx, { parent, sessionId })
        const stepIndex = resolveSessionStepIndex(parent)
        const workspaces = resolveWorkspaces(this.ctx, cwd, parent)

        let logSeq = 0
        const agentMap = new Map()

        const outcome = await runPythonWorkflowOverIpc({
          script,
          scriptLabel: resolvedScriptPath || `<workflow:${runId}>`,
          args,
          conversationId: sessionId,
          stepIndex,
          workspaces,
          cwd,
          pythonCommand: settings.pythonCommand,
          timeoutMs: Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
            ? Number(opts.timeoutMs)
            : settings.defaultTimeoutMs,
          trajectorySnapshot,
          agentDriver: driver,
          toolExecutor: this.toolExecutor,
          parent,
          signal: combinedSignal,
          onLog: ({ text, level }) => {
            const entry = {
              seq: ++logSeq,
              timestamp: new Date().toISOString(),
              level: level || 'info',
              text: String(text ?? ''),
            }
            if (runRecord.logs.length >= MAX_RUN_LOGS) {
              runRecord.logs.shift()
            }
            runRecord.logs.push(entry)
            runRecord.updatedAt = Date.now()
            void this.repository.saveRun(runRecord).catch(() => {})
            this.eventBus.emit('run:log', { runId, entry })
          },
          onPhase: (phaseName) => {
            const ts = new Date().toISOString()
            const lastPhase = runRecord.phases[runRecord.phases.length - 1]
            if (lastPhase && !lastPhase.endedAt) lastPhase.endedAt = ts
            const nextPhase = { name: phaseName, startedAt: ts, endedAt: null }
            runRecord.phases.push(nextPhase)
            runRecord.currentPhase = phaseName
            runRecord.updatedAt = Date.now()
            void this.repository.saveRun(runRecord).catch(() => {})
            this.eventBus.emit('run:phase', { runId, phase: nextPhase, currentPhase: phaseName })
          },
          onAgentUpdate: (agentSummary) => {
            agentMap.set(agentSummary.agentId, agentSummary)
            runRecord.agents = [...agentMap.values()]
            runRecord.tokens = driver.getAllTokens()
            runRecord.updatedAt = Date.now()
            void this.repository.saveRun(runRecord).catch(() => {})
            this.eventBus.emit('run:agent', { runId, agent: agentSummary, tokens: runRecord.tokens })
          },
        })

        const doneTs = new Date().toISOString()
        const lastPhase = runRecord.phases[runRecord.phases.length - 1]
        if (lastPhase && !lastPhase.endedAt) lastPhase.endedAt = doneTs

        runRecord.tokens = outcome.tokens ?? driver.getAllTokens()
        runRecord.completedAt = Date.now()

        if (activeEntry.stoppedByUser || combinedSignal.aborted) {
          runRecord.status = 'stopped'
          runRecord.error = activeEntry.stopReason || outcome.error || 'Workflow stopped'
          runRecord.traceback = outcome.traceback ?? null
          await persistAndEmit('run:finished')
          return this.repository.getRun(runId)
        }

        if (outcome.ok) {
          runRecord.status = 'completed'
          runRecord.returnValue = outcome.returnValue ?? null
          runRecord.error = null
          runRecord.traceback = null
          await persistAndEmit('run:finished')
          return this.repository.getRun(runId)
        }

        runRecord.status = 'failed'
        runRecord.error = outcome.error || 'Workflow failed'
        runRecord.traceback = outcome.traceback ?? null
        await persistAndEmit('run:finished')
        return this.repository.getRun(runId)
      } catch (error) {
        runRecord.completedAt = Date.now()
        if (activeEntry.stoppedByUser || combinedSignal.aborted) {
          runRecord.status = 'stopped'
        } else {
          runRecord.status = 'failed'
        }
        runRecord.error = error?.message || String(error)
        await persistAndEmit('run:finished').catch(() => {})
        if (error instanceof WorkflowApprovalError) throw error
        return this.repository.getRun(runId)
      } finally {
        await driver.disposeAll().catch(() => {})
        this.activeControllers.delete(runId)
      }
    }

    const runPromise = executeFlow()
    activeEntry.promise = runPromise

    const waitMs = Number(opts.waitMsBeforeAsync ?? opts.WaitMsBeforeAsync ?? 0)
    if (Number.isFinite(waitMs) && waitMs > 0) {
      let timer
      const settled = await Promise.race([
        runPromise.then(res => ({ done: true, res })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ done: false }), waitMs)
          timer.unref?.()
        }),
      ])
      if (timer) clearTimeout(timer)
      if (settled.done) return settled.res
      return {
        ...(this.repository.getRun(runId) ?? runRecord),
        async: true,
      }
    }

    return await runPromise
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    const entries = [...this.activeControllers.values()]
    for (const entry of entries) {
      entry.stoppedByUser = true
      entry.stopReason = 'Service disposed'
      try { entry.abortController.abort(new Error('Service disposed')) } catch {}
    }
    await Promise.allSettled(entries.map(e => e.driver?.disposeAll?.()))
    await Promise.allSettled(entries.map(e => e.promise))
    this.activeControllers.clear()
    this.approvalGate.clearAll()
    this.sessionModes.clear()
    this.eventBus.clear()
  }
}
