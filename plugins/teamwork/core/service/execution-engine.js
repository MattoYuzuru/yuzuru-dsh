/**
 * Phase 2 — Autonomous Milestone Orchestration & 4 Adversarial Gates for `@local/dsh-teamwork`.
 *
 * Roles:
 * - Sentinel: records request, tracks milestones, triggers Success Auditor on completion.
 * - Project Orchestrator: decomposes milestones with disjoint `ownedPaths` & per-agent scratch dirs,
 *   and hands off cleanly to a fresh successor between milestones via disk artifacts (`HANDOFF_M<n>.md`).
 * - Explorers (read-only) & Workers (disjoint file ownership + tests).
 * - 4 Independent Verification Gates (fresh clean-context sessions without worker transcripts):
 *   1. Critic
 *   2. Challenger
 *   3. Auditor (enforces `development` / `demo` / `benchmark` Integrity Mode + real check outputs)
 *   4. Success Auditor (end-to-end validation before final delivery)
 */

import { existsSync, readdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { getOptionalService } from '../shared/cordis-utils.js'
import { resolveRoleRoute, validateRouteWithLlm } from '../shared/model-router.js'
import { applyRoleToolIsolation } from '../shared/isolate-tools.js'
import {
  allocateAgentScratchDir,
  cleanupScratchDirs,
  writeFinalReportArtifact,
  writeGateResultArtifact,
  writeHandoffArtifact,
  writePeersArtifact,
  writeProjectPlanMd,
  writeProjectStateArtifact,
} from '../domain/artifacts.js'
import { MILESTONE_GATES } from '../domain/types.js'
import { auditIntegrity } from './integrity.js'

const execFileAsync = promisify(execFile)

/**
 * Git safety flags neutralizing malicious `.git/config` hooks, fsmonitor, or external filters.
 */
export function buildGitSafeArgs(args = []) {
  return [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'diff.external=',
    '-c', 'core.pager=cat',
    '-c', 'credential.helper=',
    '-c', 'protocol.ext.allow=never',
    ...args,
  ]
}

export function buildGitSafeEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
}

export function parseFencedJsonResult(text) {
  const raw = String(text ?? '')
  const fencedRe = /```(?:teamwork-result|json)?\s*\n([\s\S]*?)```/gi
  const matches = [...raw.matchAll(fencedRe)]
  for (let i = matches.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(matches[i][1].trim())
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  const first = raw.indexOf('{')
  const last = raw.lastIndexOf('}')
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(raw.slice(first, last + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  return null
}

function extractTextFromSessionEvents(events = []) {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'assistant/message' || ev.type === 'assistant/attempt') {
      const blocks = ev.data?.content ?? ev.content ?? []
      if (Array.isArray(blocks)) {
        const text = blocks
          .filter(b => b?.type === 'text' && typeof b.text === 'string')
          .map(b => b.text)
          .join('\n')
          .trim()
        if (text) return text
      }
      if (typeof ev.data?.text === 'string' && ev.data.text.trim()) return ev.data.text.trim()
    }
  }
  return ''
}

function extractTextFromSubagentResult(result) {
  if (!result || typeof result !== 'object') return ''
  const out = result.output
  if (typeof out === 'string') return out
  if (Array.isArray(out)) {
    return out
      .filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n')
      .trim()
  }
  if (typeof result.text === 'string') return result.text
  return ''
}

/**
 * Verify that workers within a milestone have disjoint `ownedPaths` (unless single worker).
 */
export function validateDisjointWorkerOwnership(workers = []) {
  if (workers.length <= 1) return { ok: true, conflicts: [] }
  const norm = (p) => String(p ?? '').trim().replace(/^\.\//, '').replace(/\/\*\*$/, '').replace(/\/+$/, '') || '.'
  const conflicts = []
  for (let i = 0; i < workers.length; i++) {
    const aPaths = (workers[i].ownedPaths ?? ['.']).map(norm)
    for (let j = i + 1; j < workers.length; j++) {
      const bPaths = (workers[j].ownedPaths ?? ['.']).map(norm)
      for (const ap of aPaths) {
        for (const bp of bPaths) {
          if (ap === '.' || bp === '.' || ap === bp || ap.startsWith(`${bp}/`) || bp.startsWith(`${ap}/`)) {
            conflicts.push({
              workerA: workers[i].id,
              workerB: workers[j].id,
              pathA: ap,
              pathB: bp,
            })
          }
        }
      }
    }
  }
  return { ok: conflicts.length === 0, conflicts }
}

/**
 * Ensure disjoint ownership across parallel workers by auto-partitioning overlapping slices if needed.
 */
export function ensureDisjointWorkers(workers = [], milestoneId = 'M1') {
  if (!Array.isArray(workers) || workers.length === 0) {
    return [{
      id: `${milestoneId}-worker-1`,
      role: 'worker',
      objective: 'Implement milestone deliverables and tests.',
      ownedPaths: ['.'],
      status: 'pending',
    }]
  }
  if (workers.length === 1) {
    return workers.map((w, idx) => ({
      id: w.id || `${milestoneId}-worker-${idx + 1}`,
      role: w.role || 'worker',
      objective: w.objective || 'Implement milestone deliverables.',
      ownedPaths: Array.isArray(w.ownedPaths) && w.ownedPaths.length > 0 ? w.ownedPaths : ['.'],
      status: 'pending',
    }))
  }
  const check = validateDisjointWorkerOwnership(workers)
  if (check.ok) {
    return workers.map((w, idx) => ({
      id: w.id || `${milestoneId}-worker-${idx + 1}`,
      role: w.role || 'worker',
      objective: w.objective || 'Implement milestone slice.',
      ownedPaths: w.ownedPaths,
      status: 'pending',
    }))
  }
  // Assign non-overlapping sub-paths if LLM decomposition produced overlapping scopes
  return workers.map((w, idx) => ({
    id: w.id || `${milestoneId}-worker-${idx + 1}`,
    role: w.role || 'worker',
    objective: w.objective || 'Implement milestone slice.',
    ownedPaths: [`slice_${idx + 1}`],
    status: 'pending',
  }))
}

export class TeamworkExecutionEngine {
  constructor(ctx, { repository, eventBus, runner = null } = {}) {
    this.ctx = ctx
    this.repository = repository
    this.eventBus = eventBus
    /**
     * Optional injectable runner override for hermetic testing or custom execution:
     * `async ({ role, milestone, worker, gateName, project, prompt, route, scratchDir, ownedPaths, signal }) => { ... }`
     */
    this.runner = runner
    this.activeRuns = new Map()
  }

  async persistAndEmit(project, eventType, payload = {}) {
    project.updatedAt = new Date().toISOString()
    await this.repository.saveProject(project)
    writeProjectStateArtifact(project)
    this.eventBus?.emit(eventType, {
      projectId: project.id,
      status: project.status,
      project,
      ...payload,
    })
  }

  trackChildHandle(projectId, entry) {
    let bucket = this.activeRuns.get(projectId)
    if (!bucket) {
      bucket = {
        controller: new AbortController(),
        handles: new Set(),
        activations: new Set(),
        worktrees: new Set(),
        paused: false,
        resumeWaiters: [],
      }
      this.activeRuns.set(projectId, bucket)
    }
    if (entry?.handle) bucket.handles.add(entry.handle)
    if (entry?.activation) bucket.activations.add(entry.activation)
    if (entry?.worktree) bucket.worktrees.add(entry.worktree)
    return bucket
  }

  async waitIfPaused(project) {
    const bucket = this.activeRuns.get(project.id)
    if (!bucket || !bucket.paused) return
    await new Promise((resolveWait) => {
      bucket.resumeWaiters.push(resolveWait)
    })
  }

  pauseProject(projectId) {
    const bucket = this.activeRuns.get(projectId)
    if (bucket) bucket.paused = true
  }

  resumeProject(projectId) {
    const bucket = this.activeRuns.get(projectId)
    if (!bucket) return
    bucket.paused = false
    const waiters = bucket.resumeWaiters.splice(0)
    for (const w of waiters) w()
  }

  /**
   * Immediately abort active runs, dispose all child handles/activations, and clean ephemeral worktrees.
   */
  async cleanupProjectResources(projectId, projectDir = null) {
    const bucket = this.activeRuns.get(projectId)
    if (bucket) {
      bucket.paused = false
      for (const w of bucket.resumeWaiters.splice(0)) w()
      try { bucket.controller.abort(new Error('Teamwork run stopped')) } catch {}

      for (const handle of [...bucket.handles]) {
        try { await handle.dispose?.() } catch {}
        bucket.handles.delete(handle)
      }
      for (const act of [...bucket.activations]) {
        try { await act.dispose?.() } catch {}
        bucket.activations.delete(act)
      }
      for (const wt of [...bucket.worktrees]) {
        await this.cleanupWorktree(wt)
        bucket.worktrees.delete(wt)
      }
      this.activeRuns.delete(projectId)
    }
    if (projectDir) {
      cleanupScratchDirs(projectDir)
    }
  }

  async cleanupAll() {
    const ids = [...this.activeRuns.keys()]
    await Promise.allSettled(ids.map(id => this.cleanupProjectResources(id)))
  }

  async createWorktreeIfEligible(project, label, signal) {
    const projectDir = resolve(project.projectDir)
    if (!project.useWorktreeIsolation || !existsSync(join(projectDir, '.git'))) {
      return null
    }

    try {
      await execFileAsync('git', buildGitSafeArgs(['rev-parse', '--verify', 'HEAD']), {
        cwd: projectDir,
        env: buildGitSafeEnv(),
        signal,
      })
      const wtDir = join(projectDir, '.teamwork', 'worktrees', `${label}-${randomUUID().slice(0, 6)}`)
      const branch = `teamwork/${label}-${randomUUID().slice(0, 6)}`
      await execFileAsync('git', buildGitSafeArgs(['worktree', 'add', '-b', branch, wtDir]), {
        cwd: projectDir,
        env: buildGitSafeEnv(),
        signal,
      })
      const wt = { kind: 'git', path: wtDir, repoDir: projectDir, branch }
      this.trackChildHandle(project.id, { worktree: wt })
      return wt
    } catch {
      return null
    }
  }

  async cleanupWorktree(wt) {
    if (!wt) return
    if (wt.kind === 'git' && wt.repoDir && wt.path) {
      try {
        await execFileAsync('git', buildGitSafeArgs(['worktree', 'remove', '--force', wt.path]), {
          cwd: wt.repoDir,
          env: buildGitSafeEnv(),
        })
      } catch {}
      if (wt.branch) {
        try {
          await execFileAsync('git', buildGitSafeArgs(['branch', '-D', wt.branch]), {
            cwd: wt.repoDir,
            env: buildGitSafeEnv(),
          })
        } catch {}
      }
    }
  }

  /**
   * Execute one isolated child agent turn using:
   *  1) injected `this.runner` (when provided in tests/custom hosts), OR
   *  2) `ctx.agents.create` (`AgentHandle` with dynamic `setup` tool isolation), OR
   *  3) `ctx.subagents.startActivation` (when `ctx.agents` is absent or route is external-subagent), OR
   *  4) `ctx.llm` direct single-shot fallback (for headless/minimal harnesses without agent-loop).
   */
  async invokeIsolatedAgent({
    project,
    role,
    label,
    prompt,
    cwd,
    scratchDir,
    ownedPaths = null,
    avoidRoute = null,
    parentAgent = null,
    signal,
    milestone = null,
    worker = null,
    gateName = null,
  }) {
    signal?.throwIfAborted?.()
    const baseRoute = await resolveRoleRoute(this.ctx, {
      parent: parentAgent,
      role,
      requestedModel: role === 'explorer' ? 'flash' : 'inherit',
      avoidRoute,
      requireNativeIsolation: true,
      signal,
    })
    const route = await validateRouteWithLlm(this.ctx, baseRoute, signal)

    if (typeof this.runner === 'function') {
      const out = await this.runner({
        role,
        label,
        prompt,
        cwd,
        scratchDir,
        ownedPaths,
        route,
        project,
        milestone,
        worker,
        gateName,
        signal,
      })
      const structured = out?.structured ?? (typeof out === 'object' ? out : null)
      return {
        sessionId: out?.sessionId || `run-${role}-${randomUUID().slice(0, 8)}`,
        route: out?.route || route,
        text: typeof out?.text === 'string' ? out.text : JSON.stringify(out ?? {}),
        structured,
        checks: Array.isArray(out?.checks)
          ? out.checks
          : (Array.isArray(structured?.checks) ? structured.checks : []),
        touchedFiles: Array.isArray(out?.touchedFiles)
          ? out.touchedFiles
          : (Array.isArray(structured?.touchedFiles) ? structured.touchedFiles : []),
      }
    }

    const agents = getOptionalService(this.ctx, 'agents')
    const hasAgentPresets = Boolean(getOptionalService(this.ctx, 'agentPresets'))
    const bucket = this.trackChildHandle(project.id)

    // Preferred Path A: `ctx.agents.create` with fresh isolated Session & dynamic `setup` restriction
    if (agents && typeof agents.create === 'function' && !route?.provider?.startsWith?.('agent-hub:')) {
      const sessionId = `tw-${role}-${randomUUID().slice(0, 10)}`
      let cleanupIsolation = () => {}
      const handle = await agents.create({
        sessionId,
        meta: {
          cwd,
          origin: 'subagent',
          delegationDepth: 1,
          ...(parentAgent?.id ? { parentSession: parentAgent.id } : {}),
          // Never pass agentPreset when `agentPresets` is absent (headless safety)
          ...(hasAgentPresets ? {} : {}),
        },
        agentOptions: route ? {
          provider: route.provider,
          model: route.model,
          ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
          ...(route.maxTokens ? { maxTokens: route.maxTokens } : {}),
        } : undefined,
        setup: (agentCtx, agent) => {
          cleanupIsolation = applyRoleToolIsolation(this.ctx, agentCtx, agent, {
            role: role === 'critic' || role === 'challenger' || role === 'auditor' || role === 'success_auditor' ? 'gate' : role,
            projectDir: project.projectDir,
            scratchDir,
            ownedPaths: role === 'worker' ? ownedPaths : null,
          })
        },
        signal,
      })

      bucket.handles.add(handle)
      try {
        const llmMod = await import('@deepseek-ai/dsh-llm').catch(() => null)
        const userMsg = llmMod?.createUserMessage
          ? llmMod.createUserMessage({
              source: { kind: 'user' },
              content: [{ type: 'text', text: prompt }],
            })
          : { role: 'user', content: [{ type: 'text', text: prompt }] }

        const onAbort = () => {
          try { handle.agent?.cancel?.('aborted') } catch {}
        }
        signal?.addEventListener?.('abort', onAbort, { once: true })
        try {
          if (typeof handle.agent?.followup === 'function') {
            handle.agent.followup(userMsg)
          } else if (typeof handle.agent?.steer === 'function') {
            handle.agent.steer(userMsg)
          }
          if (typeof handle.agent?.whenIdle === 'function') {
            await handle.agent.whenIdle()
          }
        } finally {
          signal?.removeEventListener?.('abort', onAbort)
        }

        const sessionQuery = getOptionalService(this.ctx, 'sessionQuery')
        let text = ''
        if (sessionQuery && typeof sessionQuery.observeSession === 'function') {
          let obs
          try {
            obs = await sessionQuery.observeSession(handle.agent.id, { signal })
            text = extractTextFromSessionEvents(obs?.events ?? [])
          } finally {
            try { obs?.[Symbol.dispose]?.() } catch {}
          }
        }
        if (!text && Array.isArray(handle.agent?.session?.events)) {
          text = extractTextFromSessionEvents(handle.agent.session.events)
        }
        const structured = parseFencedJsonResult(text)
        return {
          sessionId: handle.agent?.id || sessionId,
          route,
          text,
          structured,
          checks: Array.isArray(structured?.checks) ? structured.checks : [],
          touchedFiles: Array.isArray(structured?.touchedFiles) ? structured.touchedFiles : [],
        }
      } finally {
        cleanupIsolation()
        bucket.handles.delete(handle)
        try { await handle.dispose?.() } catch {}
      }
    }

    // Path B: `ctx.subagents.startActivation`
    const subagents = getOptionalService(this.ctx, 'subagents')
    if (subagents && typeof subagents.startActivation === 'function' && parentAgent) {
      const provider = route?.provider?.startsWith?.('agent-hub:')
        ? route.provider
        : 'spawn'
      const activation = await subagents.startActivation({
        provider,
        label,
        parent: parentAgent,
        cwd,
        signal,
        prompt: [{ type: 'text', text: prompt }],
        ...(provider === 'spawn' && route ? {
          agentOptions: {
            provider: route.provider,
            model: route.model,
            ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
            ...(route.maxTokens ? { maxTokens: route.maxTokens } : {}),
          },
        } : {}),
        delivery: 'caller',
      })
      bucket.activations.add(activation)
      try {
        const result = await activation.result
        const text = extractTextFromSubagentResult(result)
        const structured = parseFencedJsonResult(text)
        return {
          sessionId: activation.childId || `sub-${randomUUID().slice(0, 8)}`,
          route,
          text,
          structured,
          checks: Array.isArray(structured?.checks) ? structured.checks : [],
          touchedFiles: Array.isArray(structured?.touchedFiles) ? structured.touchedFiles : [],
        }
      } finally {
        bucket.activations.delete(activation)
        try { await activation.dispose?.() } catch {}
      }
    }

    throw new Error('Teamwork Phase 2 requires ctx.agents, ctx.subagents, or a configured execution runner.')
  }

  normalizeMilestone(ms, idx, project) {
    const id = ms?.id || `M${idx + 1}`
    return {
      ...ms,
      id,
      title: ms?.title || `Milestone ${idx + 1}`,
      objective: ms?.objective || project.goal,
      verificationChecks: Array.isArray(ms?.verificationChecks) && ms.verificationChecks.length > 0
        ? ms.verificationChecks
        : ['Verify deliverables'],
      workers: ensureDisjointWorkers(ms?.workers, id),
      status: ms?.status || 'pending',
      repairCount: Number.isInteger(ms?.repairCount) ? ms.repairCount : 0,
      orchestratorSessionId: ms?.orchestratorSessionId ?? null,
      gates: ms?.gates && typeof ms.gates === 'object' ? ms.gates : {},
      touchedFiles: Array.isArray(ms?.touchedFiles) ? ms.touchedFiles : [],
      checks: Array.isArray(ms?.checks) ? ms.checks : [],
      summary: typeof ms?.summary === 'string' ? ms.summary : '',
    }
  }

  /**
   * Ask Project Orchestrator (fresh session) to decompose the approved SPEC.md into milestones.
   */
  async decomposePlan(project, { parentAgent = null, signal } = {}) {
    if (Array.isArray(project.milestones) && project.milestones.length > 0) {
      return project.milestones.map((ms, idx) => this.normalizeMilestone(ms, idx, project))
    }

    const scratchDir = allocateAgentScratchDir(project.projectDir, 'orchestrator-plan')
    const prompt = [
      `You are the **Teamwork Project Orchestrator** for "${project.name}".`,
      `Execution Path: ${project.executionPath} | Integrity Mode: ${project.integrityMode}`,
      `Project Directory: ${project.projectDir}`,
      '',
      'Decompose the approved specification into 1..6 sequential milestones with disjoint worker `ownedPaths`.',
      'Goal:',
      project.goal,
      '',
      'Requirements:',
      ...(project.scoping?.requirements ?? []).map((r, i) => `${i + 1}. ${r}`),
      '',
      'Respond with a fenced JSON block:',
      '```teamwork-result',
      '{',
      '  "milestones": [',
      '    {',
      '      "id": "M1",',
      '      "title": "...",',
      '      "objective": "...",',
      '      "verificationChecks": ["npm test"],',
      '      "workers": [',
      '        { "id": "M1-w1", "role": "worker", "objective": "...", "ownedPaths": ["src"] }',
      '      ]',
      '    }',
      '  ]',
      '}',
      '```',
    ].join('\n')

    let parsedMilestones = null
    let orchestratorSessionId = null
    try {
      const res = await this.invokeIsolatedAgent({
        project,
        role: 'orchestrator',
        label: 'orchestrator-plan',
        prompt,
        cwd: project.projectDir,
        scratchDir,
        parentAgent,
        signal,
      })
      orchestratorSessionId = res.sessionId
      if (Array.isArray(res.structured?.milestones) && res.structured.milestones.length > 0) {
        parsedMilestones = res.structured.milestones
      }
    } catch {
      // Fallback deterministic milestone plan when no live agent driver is attached
    }

    if (!parsedMilestones) {
      parsedMilestones = [{
        id: 'M1',
        title: `Deliver ${project.name}`,
        objective: project.scoping?.scopeAndPurpose || project.goal,
        verificationChecks: project.scoping?.verifications ?? ['Run automated verification checks'],
        workers: [{
          id: 'M1-worker-1',
          role: 'worker',
          objective: project.goal,
          ownedPaths: ['.'],
        }],
      }]
    }

    return parsedMilestones.map((ms, idx) => {
      const normalized = this.normalizeMilestone(ms, idx, project)
      if (idx === 0 && orchestratorSessionId && !normalized.orchestratorSessionId) {
        normalized.orchestratorSessionId = orchestratorSessionId
      }
      return normalized
    })
  }

  /**
   * Run actual workspace check commands if provided/detectable and not already supplied by runner.
   */
  async executeWorkspaceChecks(projectDir, commands = [], signal) {
    const results = []
    for (const cmd of commands) {
      const trimmed = String(cmd ?? '').trim()
      if (!trimmed || !/^(?:npm|node|pnpm|yarn|pytest|python3?|cargo|go)\b/.test(trimmed)) continue
      try {
        const { stdout, stderr } = await execFileAsync('sh', ['-lc', trimmed], {
          cwd: projectDir,
          timeout: 120_000,
          signal,
        })
        results.push({ command: trimmed, exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
      } catch (error) {
        results.push({
          command: trimmed,
          exitCode: Number.isInteger(error?.code) ? error.code : 1,
          stdout: error?.stdout ?? '',
          stderr: error?.stderr ?? error?.message ?? 'Check failed',
        })
      }
    }
    return results
  }

  /**
   * Run one of the 4 independent fresh-context Verification Gates.
   * Receives ONLY spec, touched files, real command outputs, and integrity mode — NEVER worker transcripts!
   */
  async runVerificationGate({
    project,
    milestone = null,
    gateName,
    checks = [],
    touchedFiles = [],
    workerRoute = null,
    parentAgent = null,
    signal,
  }) {
    const scratchDir = allocateAgentScratchDir(
      project.projectDir,
      `gate-${gateName}-${milestone?.id || 'final'}`,
    )

    // Deterministic integrity audit runs unconditionally for Auditor & Success Auditor
    let integrityAudit = null
    if (gateName === 'auditor' || gateName === 'success_auditor') {
      integrityAudit = auditIntegrity({
        projectDir: project.projectDir,
        integrityMode: project.integrityMode,
        checks,
        touchedFiles,
        benchmarkReport: project.benchmarkReport ?? null,
      })
      if (!integrityAudit.ok) {
        return {
          gate: gateName,
          status: 'fail',
          sessionId: `integrity-${gateName}-${randomUUID().slice(0, 6)}`,
          route: null,
          summary: integrityAudit.summary,
          findings: integrityAudit.violations.map(v => ({
            severity: 'critical',
            code: v.code,
            file: v.file || null,
            message: v.message,
          })),
          integrityAudit,
          checkedAt: new Date().toISOString(),
        }
      }
    }

    const roleGuidance = {
      critic: 'Review correctness, edge-case robustness, interface conformance, and code cleanliness.',
      challenger: 'Act as an adversarial Challenger: probe boundary conditions, worst-case inputs, concurrency/error paths, and try to break the implementation.',
      auditor: `Enforce Integrity Mode "${project.integrityMode}": verify real command outputs match claims, reject mocked/skipped checks or fabricated results.`,
      success_auditor: 'End-to-end Success Auditor: verify the complete project satisfies ORIGINAL_REQUEST.md, SPEC.md, all acceptance criteria, and all prior milestones.',
    }[gateName]

    const sanitizedChecks = (checks ?? []).map(c => ({
      command: c.command,
      exitCode: c.exitCode,
      stdout: String(c.stdout ?? '').slice(0, 2000),
      stderr: String(c.stderr ?? '').slice(0, 1000),
    }))

    const gatePrompt = [
      `You are the independent **${gateName.toUpperCase()}** verification gate for Teamwork project "${project.name}".`,
      'You operate in a FRESH CLEAN CONTEXT with ZERO worker implementation transcripts.',
      roleGuidance,
      '',
      `Integrity Mode: ${project.integrityMode}`,
      `Execution Path: ${project.executionPath}`,
      milestone ? `Milestone: ${milestone.id} — ${milestone.title}\nObjective: ${milestone.objective}` : 'Scope: Full end-to-end project validation',
      `Touched Files: ${touchedFiles.join(', ') || '(inspect workspace)'}`,
      `Observed Check Outputs:\n${JSON.stringify(sanitizedChecks, null, 2)}`,
      '',
      'Return a fenced JSON verdict:',
      '```teamwork-result',
      '{ "verdict": "pass" | "fail", "summary": "...", "findings": [{ "severity": "critical|major|minor", "file": "...", "message": "..." }] }',
      '```',
    ].join('\n')

    const res = await this.invokeIsolatedAgent({
      project,
      role: gateName,
      label: `gate-${gateName}-${milestone?.id || 'final'}`,
      prompt: gatePrompt,
      cwd: project.projectDir,
      scratchDir,
      avoidRoute: project.crossModelGates ? workerRoute : null,
      parentAgent,
      signal,
      milestone,
      gateName,
    })

    const verdictRaw = String(res.structured?.verdict ?? res.structured?.status ?? '').toLowerCase()
    const passed = verdictRaw === 'pass' || verdictRaw === 'approved' || res.structured?.ok === true
    const findings = Array.isArray(res.structured?.findings) ? res.structured.findings : []
    const summary = res.structured?.summary || (passed ? `${gateName} approved.` : `${gateName} reported issues.`)

    return {
      gate: gateName,
      status: passed ? 'pass' : 'fail',
      sessionId: res.sessionId,
      route: res.route ? { provider: res.route.provider, model: res.route.model } : null,
      summary,
      findings,
      ...(integrityAudit ? { integrityAudit } : {}),
      checkedAt: new Date().toISOString(),
    }
  }

  /**
   * Run full Phase 2 Sentinel -> Project Orchestrator -> Milestones -> 4 Gates loop.
   */
  async runProject(project, { parentAgent = null, signal = undefined } = {}) {
    const bucket = this.trackChildHandle(project.id)
    const runSignal = signal ? AbortSignal.any([signal, bucket.controller.signal]) : bucket.controller.signal

    try {
      project.status = 'running'
      project.startedAt = project.startedAt || new Date().toISOString()
      project.handoffHistory = Array.isArray(project.handoffHistory) ? project.handoffHistory : []
      await this.persistAndEmit(project, 'project:started')

      // Sentinel records start and delegates decomposition to Project Orchestrator
      project.milestones = await this.decomposePlan(project, { parentAgent, signal: runSignal })
      writeProjectPlanMd(project)
      await this.persistAndEmit(project, 'plan:decomposed', { milestoneCount: project.milestones.length })

      for (let mIdx = 0; mIdx < project.milestones.length; mIdx++) {
        runSignal.throwIfAborted()
        await this.waitIfPaused(project)
        const milestone = project.milestones[mIdx]
        if (milestone.status === 'passed') continue

        milestone.status = 'running'
        milestone.repairCount = milestone.repairCount ?? 0

        // Fresh Successor Orchestrator session per milestone (zero context rot!)
        const handoffScratch = allocateAgentScratchDir(project.projectDir, `orchestrator-${milestone.id}`)
        const prevHandoff = mIdx > 0 ? `Previous milestone ${project.milestones[mIdx - 1].id} completed: ${project.milestones[mIdx - 1].summary}` : 'Initial milestone.'
        const orchRes = await this.invokeIsolatedAgent({
          project,
          role: 'orchestrator',
          label: `orchestrator-${milestone.id}`,
          prompt: [
            `You are the fresh-context **Project Orchestrator** taking over for milestone ${milestone.id}: ${milestone.title}.`,
            `Handoff context: ${prevHandoff}`,
            `Objective: ${milestone.objective}`,
            'Confirm worker assignments and coordinate execution.',
            '```teamwork-result',
            `{ "milestoneId": "${milestone.id}", "ready": true }`,
            '```',
          ].join('\n'),
          cwd: project.projectDir,
          scratchDir: handoffScratch,
          parentAgent,
          signal: runSignal,
          milestone,
        })
        milestone.orchestratorSessionId = orchRes.sessionId
        project.handoffHistory.push({
          milestoneId: milestone.id,
          orchestratorSessionId: orchRes.sessionId,
          handedOffAt: new Date().toISOString(),
        })

        // Optional read-only Explorer pass for context gathering
        if (project.executionPath !== 'math-proof') {
          const explorerScratch = allocateAgentScratchDir(project.projectDir, `explorer-${milestone.id}`)
          await this.invokeIsolatedAgent({
            project,
            role: 'explorer',
            label: `explorer-${milestone.id}`,
            prompt: `Read-only exploration for ${milestone.id} (${milestone.title}) in ${project.projectDir}. Inspect relevant files and return concise findings JSON.`,
            cwd: project.projectDir,
            scratchDir: explorerScratch,
            parentAgent,
            signal: runSignal,
            milestone,
          })
        }

        for (const w of milestone.workers) {
          w.scratchDir = allocateAgentScratchDir(project.projectDir, w.id)
        }
        writePeersArtifact(project, milestone)
        await this.persistAndEmit(project, 'milestone:started', { milestoneId: milestone.id })

        let milestonePassed = false
        let lastWorkerRoute = null

        while (!milestonePassed) {
          runSignal.throwIfAborted()
          await this.waitIfPaused(project)

          // Execute disjoint workers (concurrently when multiple disjoint slices exist)
          const workerRuns = milestone.workers.map(async (w) => {
            w.status = 'running'
            const wt = milestone.workers.length > 1
              ? await this.createWorktreeIfEligible(project, w.id, runSignal)
              : null
            const workerCwd = wt?.path || project.projectDir
            try {
              const repairContext = milestone.repairCount > 0 && milestone.lastGateFindings?.length
                ? `\nREPAIR ITERATION ${milestone.repairCount}. Fix these gate findings:\n${JSON.stringify(milestone.lastGateFindings, null, 2)}`
                : ''
              const res = await this.invokeIsolatedAgent({
                project,
                role: 'worker',
                label: w.id,
                prompt: [
                  `You are Teamwork Worker "${w.id}" for milestone ${milestone.id}: ${milestone.title}.`,
                  `Exclusive ownedPaths: ${(w.ownedPaths ?? ['.']).join(', ')}`,
                  `Scratch dir: ${w.scratchDir}`,
                  `Objective: ${w.objective}`,
                  repairContext,
                  'Implement cleanly within your ownedPaths, add/run real tests, and return fenced JSON:',
                  '```teamwork-result',
                  '{ "summary": "...", "touchedFiles": ["..."], "checks": [{ "command": "...", "exitCode": 0, "stdout": "..." }] }',
                  '```',
                ].join('\n'),
                cwd: workerCwd,
                scratchDir: w.scratchDir,
                ownedPaths: w.ownedPaths,
                parentAgent,
                signal: runSignal,
                milestone,
                worker: w,
              })
              w.status = 'completed'
              w.sessionId = res.sessionId
              lastWorkerRoute = res.route ?? lastWorkerRoute
              return res
            } finally {
              if (wt && project.autoCleanupWorktrees !== false) {
                await this.cleanupWorktree(wt)
              }
            }
          })

          const workerResults = await Promise.all(workerRuns)
          const touchedSet = new Set(milestone.touchedFiles ?? [])
          const checksCollected = []
          for (const wr of workerResults) {
            for (const f of wr.touchedFiles ?? []) touchedSet.add(f)
            for (const c of wr.checks ?? []) checksCollected.push(c)
          }
          if (checksCollected.length === 0 && Array.isArray(milestone.verificationChecks)) {
            const executed = await this.executeWorkspaceChecks(project.projectDir, milestone.verificationChecks, runSignal)
            checksCollected.push(...executed)
          }
          milestone.touchedFiles = [...touchedSet]
          milestone.checks = checksCollected
          milestone.summary = workerResults.map(r => r.structured?.summary || r.text?.slice(0, 200)).filter(Boolean).join(' | ')

          // Run 3 Milestone Gates: Critic, Challenger, Auditor (fresh clean-context sessions!)
          const gateFailures = []
          for (const gateName of MILESTONE_GATES) {
            runSignal.throwIfAborted()
            const gateVerdict = await this.runVerificationGate({
              project,
              milestone,
              gateName,
              checks: milestone.checks,
              touchedFiles: milestone.touchedFiles,
              workerRoute: lastWorkerRoute,
              parentAgent,
              signal: runSignal,
            })
            milestone.gates[gateName] = gateVerdict
            this.eventBus?.emit('gate:result', {
              projectId: project.id,
              milestoneId: milestone.id,
              gateName,
              gateVerdict,
            })
            if (gateVerdict.status !== 'pass') {
              gateFailures.push(gateVerdict)
            }
          }

          writeGateResultArtifact(project, milestone.id, milestone.gates)
          await this.persistAndEmit(project, 'milestone:gates-evaluated', { milestoneId: milestone.id })

          if (gateFailures.length === 0) {
            milestonePassed = true
            milestone.status = 'passed'
            milestone.lastGateFindings = []
            const nextMs = project.milestones[mIdx + 1] ?? null
            writeHandoffArtifact(project, milestone, nextMs)
            await this.persistAndEmit(project, 'milestone:completed', { milestoneId: milestone.id })
          } else {
            milestone.lastGateFindings = gateFailures.flatMap(g =>
              g.findings?.length ? g.findings : [{ severity: 'critical', message: g.summary }],
            )
            if (milestone.repairCount < (project.maxRepairIterations ?? 3)) {
              milestone.repairCount += 1
              this.eventBus?.emit('repair:started', {
                projectId: project.id,
                milestoneId: milestone.id,
                repairCount: milestone.repairCount,
                findings: milestone.lastGateFindings,
              })
              await this.persistAndEmit(project, 'milestone:repairing', {
                milestoneId: milestone.id,
                repairCount: milestone.repairCount,
              })
            } else {
              milestone.status = 'failed'
              throw new Error(
                `Milestone ${milestone.id} failed verification gates after ${milestone.repairCount} repair attempt(s): `
                + gateFailures.map(g => `${g.gate}: ${g.summary}`).join(' ; '),
              )
            }
          }
        }
      }

      // Gate 4: Sentinel invokes independent Success Auditor end-to-end before completion
      const allChecks = project.milestones.flatMap(m => m.checks ?? [])
      const allTouched = [...new Set(project.milestones.flatMap(m => m.touchedFiles ?? []))]
      const successGate = await this.runVerificationGate({
        project,
        milestone: null,
        gateName: 'success_auditor',
        checks: allChecks,
        touchedFiles: allTouched,
        parentAgent,
        signal: runSignal,
      })
      project.successGate = successGate
      writeGateResultArtifact(project, 'FINAL', { success_auditor: successGate })

      if (successGate.status !== 'pass') {
        throw new Error(`Success Auditor rejected final project delivery: ${successGate.summary}`)
      }

      project.status = 'completed'
      project.completedAt = new Date().toISOString()
      writeFinalReportArtifact(project)
      await this.persistAndEmit(project, 'project:completed')
      return project
    } catch (error) {
      if (runSignal.aborted || project.status === 'stopped') {
        project.status = 'stopped'
        project.error = project.error || 'Stopped by user or parent abort.'
        await this.persistAndEmit(project, 'project:stopped')
      } else {
        project.status = 'failed'
        project.error = error?.message || String(error)
        writeFinalReportArtifact(project)
        await this.persistAndEmit(project, 'project:failed', { error: project.error })
      }
      return project
    } finally {
      await this.cleanupProjectResources(project.id, project.status === 'completed' || project.status === 'stopped' ? project.projectDir : null)
    }
  }
}
