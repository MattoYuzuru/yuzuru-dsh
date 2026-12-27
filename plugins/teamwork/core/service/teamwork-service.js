/**
 * Application Service (`provide = ['dshTeamwork']`) for `@local/dsh-teamwork`.
 *
 * Coordinates Phase 1 (Scoping Interview -> dedicated project directory + artifacts + approval)
 * and Phase 2 (Autonomous Milestone Orchestration & 4 Adversarial Gates).
 */

import { randomUUID } from 'node:crypto'
import { writeScopingArtifacts } from '../domain/artifacts.js'
import { normalizeSettings } from '../domain/types.js'
import { TeamworkEventBus } from './event-bus.js'
import { runScopingInterview, requestPlanApproval } from './scoping.js'
import { TeamworkExecutionEngine } from './execution-engine.js'

export class TeamworkService {
  constructor(ctx, repository, { runner = null } = {}) {
    this.ctx = ctx
    this.repository = repository
    this.eventBus = new TeamworkEventBus()
    this.engine = new TeamworkExecutionEngine(ctx, {
      repository,
      eventBus: this.eventBus,
      runner,
    })
    this.runningPromises = new Map()
    this.disposed = false
  }

  getSettings() {
    return this.repository.getSettings()
  }

  async updateSettings(patch = {}) {
    const next = await this.repository.saveSettings(patch)
    this.eventBus.emit('settings:updated', { settings: next })
    return next
  }

  getProject(projectId) {
    if (!projectId) {
      const all = this.repository.listProjects()
      return all[0] ?? null
    }
    return this.repository.getProject(projectId)
  }

  listProjects() {
    return this.repository.listProjects()
  }

  getState() {
    const projects = this.listProjects()
    return {
      projects,
      activeProjectId: projects.find(p => ['running', 'awaiting_approval', 'paused', 'scoping'].includes(p.status))?.id
        ?? projects[0]?.id
        ?? null,
      settings: this.getSettings(),
    }
  }

  /**
   * Start a Teamwork project:
   * - Runs Phase 1 Scoping Interview (locks down 7 items & writes `.teamwork/` artifacts).
   * - Requires explicit user approval (or `programmaticApproved: true`) before Phase 2 starts.
   */
  async startTeamwork(opts = {}, { agent = undefined, signal = undefined } = {}) {
    if (this.disposed) throw new Error('Teamwork service is disposed')
    const goal = String(opts.goal ?? opts.objective ?? '').trim()
    if (!goal) throw new Error('startTeamwork requires a non-empty goal')

    const settings = this.getSettings()
    const interview = await runScopingInterview(this.ctx, {
      goal,
      projectName: opts.projectName ?? null,
      projectDir: opts.projectDir ?? null,
      scopeAndPurpose: opts.scopeAndPurpose ?? null,
      requirements: opts.requirements ?? null,
      verifications: opts.verifications ?? null,
      acceptanceCriteria: opts.acceptanceCriteria ?? null,
      integrityMode: opts.integrityMode ?? null,
      executionPath: opts.executionPath ?? null,
      settings,
      agent,
      signal,
      interactive: opts.interactive !== false,
      programmaticApproved: Boolean(opts.programmaticApproved),
    })

    const now = new Date().toISOString()
    const projectId = opts.projectId || `tw-${randomUUID().slice(0, 10)}`
    const project = {
      id: projectId,
      name: interview.name,
      goal,
      status: 'scoping',
      approved: Boolean(opts.programmaticApproved),
      integrityMode: interview.integrityMode,
      executionPath: interview.executionPath,
      projectDir: interview.projectDir,
      scoping: interview.scoping,
      milestones: Array.isArray(opts.milestones) ? opts.milestones : [],
      handoffHistory: [],
      successGate: null,
      maxRepairIterations: Number.isSafeInteger(opts.maxRepairIterations)
        ? opts.maxRepairIterations
        : settings.maxRepairIterations,
      crossModelGates: opts.crossModelGates !== undefined ? Boolean(opts.crossModelGates) : settings.crossModelGates,
      useWorktreeIsolation: opts.useWorktreeIsolation !== undefined ? Boolean(opts.useWorktreeIsolation) : settings.useWorktreeIsolation,
      autoCleanupWorktrees: settings.autoCleanupWorktrees,
      benchmarkReport: opts.benchmarkReport ?? null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      completedAt: null,
      error: null,
    }

    const artifacts = writeScopingArtifacts(project)
    project.artifacts = artifacts

    if (!project.approved) {
      project.status = 'awaiting_approval'
      await this.repository.saveProject(project)
      this.eventBus.emit('project:created', { project })

      const approval = await requestPlanApproval(this.ctx, project, {
        agent,
        signal,
        interactive: opts.interactive !== false,
      })
      if (!approval.approved) {
        return {
          project: this.repository.getProject(project.id),
          artifacts,
          awaitingApproval: true,
        }
      }
      project.approved = true
      project.approvedAt = new Date().toISOString()
    } else {
      project.approvedAt = now
    }

    await this.repository.saveProject(project)
    this.eventBus.emit('project:approved', { projectId: project.id, project })

    if (opts.launchPhase2 === false) {
      return {
        project: this.repository.getProject(project.id),
        artifacts,
        awaitingApproval: false,
      }
    }

    return await this.launchPhase2(project.id, {
      agent,
      signal,
      waitForCompletion: opts.waitForCompletion !== false,
    })
  }

  async approveProject(projectId = null, { launch = true, agent = undefined, signal = undefined, waitForCompletion = true } = {}) {
    const project = this.getProject(projectId)
    if (!project) throw new Error(`Teamwork project not found: ${projectId ?? '(latest)'}`)
    if (project.status === 'completed' || project.status === 'stopped') {
      return { project, alreadyTerminal: true }
    }
    project.approved = true
    project.approvedAt = project.approvedAt || new Date().toISOString()
    project.updatedAt = new Date().toISOString()
    await this.repository.saveProject(project)
    this.eventBus.emit('project:approved', { projectId: project.id, project })

    if (!launch) {
      return { project: this.repository.getProject(project.id), awaitingApproval: false }
    }
    return await this.launchPhase2(project.id, { agent, signal, waitForCompletion })
  }

  async launchPhase2(projectId, { agent = undefined, signal = undefined, waitForCompletion = true } = {}) {
    const project = this.getProject(projectId)
    if (!project) throw new Error(`Teamwork project not found: ${projectId}`)
    if (!project.approved) {
      throw new Error(`Teamwork project "${project.id}" requires explicit Phase 1 approval before launching Phase 2.`)
    }
    if (this.runningPromises.has(project.id)) {
      const existing = this.runningPromises.get(project.id)
      if (waitForCompletion) {
        const finished = await existing
        return { project: finished, awaitingApproval: false }
      }
      return { project, running: true, awaitingApproval: false }
    }

    const runPromise = this.engine.runProject(project, { parentAgent: agent, signal })
      .finally(() => {
        this.runningPromises.delete(project.id)
      })
    this.runningPromises.set(project.id, runPromise)

    if (waitForCompletion) {
      const finished = await runPromise
      return { project: finished, awaitingApproval: false }
    }
    return { project: this.getProject(project.id), running: true, awaitingApproval: false }
  }

  async controlProject(projectId, action, { agent = undefined, signal = undefined, waitForCompletion = false } = {}) {
    const target = this.getProject(projectId)
    if (!target) throw new Error(`Teamwork project not found: ${projectId ?? '(latest)'}`)
    const act = String(action ?? '').toLowerCase()

    if (act === 'approve') {
      return await this.approveProject(target.id, { launch: true, agent, signal, waitForCompletion })
    }
    if (act === 'pause') {
      this.engine.pauseProject(target.id)
      target.status = 'paused'
      target.updatedAt = new Date().toISOString()
      await this.repository.saveProject(target)
      this.eventBus.emit('project:paused', { projectId: target.id, project: target })
      return { project: target }
    }
    if (act === 'resume') {
      if (this.runningPromises.has(target.id)) {
        this.engine.resumeProject(target.id)
        target.status = 'running'
        target.updatedAt = new Date().toISOString()
        await this.repository.saveProject(target)
        this.eventBus.emit('project:resumed', { projectId: target.id, project: target })
        return { project: target }
      }
      if (!target.approved) {
        throw new Error(`Project "${target.id}" is still awaiting approval. Use /teamwork approve first.`)
      }
      return await this.launchPhase2(target.id, { agent, signal, waitForCompletion })
    }
    if (act === 'stop' || act === 'cancel') {
      target.status = 'stopped'
      target.error = 'Stopped by user.'
      target.updatedAt = new Date().toISOString()
      await this.repository.saveProject(target)
      await this.engine.cleanupProjectResources(target.id, target.projectDir)
      this.eventBus.emit('project:stopped', { projectId: target.id, project: target })
      return { project: this.getProject(target.id) }
    }
    throw new Error(`Unsupported control action: ${action}`)
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    await this.engine.cleanupAll()
    this.runningPromises.clear()
    this.eventBus.clear()
  }
}
