/**
 * Swarm worker lifecycle manager (`ctx.agents.create` / `ctx.agents.resume`).
 *
 * Key architectural guarantees:
 *  - Uses `ctx.agents` (`AgentHandle`), NEVER `ctx.subagents`.
 *  - Idle `waiting` workers stay disposed/parked at **0 LLM tokens** (no background
 *    polling, no open subagent slot) and re-hydrate/resume on `@mention` wakeup!
 *  - `swarm_wait` parks the calling agent asynchronously at **0 LLM tokens** until
 *    a matching board post arrives or `signal` aborts.
 *  - Inside worker `setup`, restricts tools via `agentCtx.tools.restrict()` +
 *    monotonic `agentCtx.tools.guard()` to exclude `team_task_*`, `send_message`,
 *    `wait_agent`, `list_agents`, `interrupt_agent`, `swarm`, `boost_run`,
 *    `run_workflow`, `teamwork`, `invoke_subagent`, `define_subagent`, and `cua_*`
 *    so workers coordinate ONLY via `post_message` / `read_board` / `swarm_wait`.
 */

import { getOptionalService } from '../shared/cordis-utils.js'
import { shouldWakeMember } from '../domain/board.js'
import { isExternalOrchestratorProvider, selectNativeFallbackRoute } from '../model-router.js'

export const WORKER_ALLOWED_TOOL_NAMES = Object.freeze([
  'post_message',
  'read_board',
  'swarm_wait',
])

export const WORKER_DENIED_TOOLS = Object.freeze([
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'send_message',
  'wait_agent',
  'list_agents',
  'interrupt_agent',
  'swarm',
  'boost_run',
  'run_workflow',
  'teamwork',
  'invoke_subagent',
  'define_subagent',
  'factory_orchestrate',
])

export function isBlockedWorkerTool(toolName, { allowCua = false } = {}) {
  const name = String(toolName ?? '')
  if (!name) return false
  if (WORKER_DENIED_TOOLS.includes(name)) return true
  if (name.startsWith('team_task_')) return true
  if (!allowCua && (name === 'cua_run_code' || name === 'cua' || name.startsWith('cua_'))) return true
  return false
}

function buildWorkerContextPrompt({ swarm, member, brief }) {
  const channels = (member.channels ?? ['general']).map(c => `#${c}`).join(', ')
  const groups = (member.groups ?? []).map(g => `@${g}`).join(', ')
  const lines = [
    `You are Swarm member "@${member.name}" (role: ${member.role}) in swarm "${swarm.title}".`,
    `Channels: ${channels}${groups ? ` | Groups: ${groups}` : ''}.`,
    `Coordinate EXCLUSIVELY via \`post_message\`, \`read_board\`, and \`swarm_wait\`.`,
    `Address recipients with @name, @group, @all, or @#channel, and cite message numbers as #seq.`,
    `Do NOT call team_task_*, send_message, wait_agent, list_agents, interrupt_agent, or swarm.`,
    `When your assigned work is finished, post a concise summary to @${swarm.coordinatorName} (citing #seq or [done] if complete) and stop so you park at 0 tokens.`,
  ]
  if (brief) lines.push(`Initial brief: ${brief}`)
  return lines.join('\n')
}

function buildWakeMessageText(posts = [], header = '') {
  const lines = []
  if (header) lines.push(header)
  for (const post of posts) {
    const ch = post.channel && post.channel !== 'general' ? ` [#${post.channel}]` : ''
    lines.push(`#${post.seq}${ch} @${post.author}: ${post.text}`)
  }
  lines.push('Read any needed context with `read_board` and respond on the board using `post_message`.')
  return lines.join('\n')
}

function createPlainUserMessage(text) {
  return {
    role: 'user',
    source: { kind: 'system' },
    content: [{ type: 'text', text: String(text) }],
  }
}

export class SwarmWorkerManager {
  /**
   * @param {object} ctx
   * @param {object} opts
   * @param {import('../agent/tools.js').SwarmToolAccessRegistry} [opts.toolRegistry]
   * @param {Function} [opts.onWorkerTurnFinished]
   * @param {Function} [opts.onWorkerError]
   * @param {object} [opts.agentDriver] - optional test override when `ctx.agents` is absent
   */
  constructor(ctx, opts = {}) {
    this.ctx = ctx
    this.toolRegistry = opts.toolRegistry ?? null
    this.onWorkerTurnFinished = opts.onWorkerTurnFinished ?? null
    this.onWorkerError = opts.onWorkerError ?? null
    this.agentDriver = opts.agentDriver ?? null

    this.liveHandles = new Map() // key: `${swarmId}::${memberName}` -> { handle, swarmId, name, sessionId, createdOnce, pendingWake, disposing, turnWatcher }
    this.waiters = new Set() // active `swarm_wait` promises
    this.memberLocks = new Map()
    this.disposed = false
  }

  _key(swarmId, memberName) {
    return `${swarmId}::${memberName}`
  }

  async withMemberLock(swarmId, memberName, fn) {
    const key = this._key(swarmId, memberName)
    const prev = this.memberLocks.get(key) ?? Promise.resolve()
    let release
    const next = new Promise(resolve => { release = resolve })
    const chained = prev.then(() => next, () => next)
    this.memberLocks.set(key, chained)
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.memberLocks.get(key) === chained) {
        this.memberLocks.delete(key)
      }
    }
  }

  _getAgentsService() {
    if (this.agentDriver) return this.agentDriver
    return getOptionalService(this.ctx, 'agents')
  }

  hasLiveHandle(swarmId, memberName) {
    const entry = this.liveHandles.get(this._key(swarmId, memberName))
    return Boolean(entry && !entry.disposing)
  }

  getLiveAgent(swarmId, memberName) {
    const entry = this.liveHandles.get(this._key(swarmId, memberName))
    return entry && !entry.disposing ? entry.handle?.agent : null
  }

  /**
   * Apply strict Swarm worker isolation inside `setup(agentCtx, agent)`.
   */
  applyWorkerSetup(agentCtx, agent, { swarm, member, brief }) {
    const tools = getOptionalService(agentCtx, 'tools') ?? getOptionalService(this.ctx, 'tools')
    if (tools) {
      const denyList = member.allowCua
        ? [...WORKER_DENIED_TOOLS]
        : [...WORKER_DENIED_TOOLS, 'cua_run_code', 'cua']
      if (typeof tools.restrict === 'function') {
        try {
          tools.restrict({ deny: denyList })
        } catch {
          // Scope may be mocked or already restricted
        }
      }
      if (typeof tools.guard === 'function') {
        tools.guard((exec) => {
          const toolName = String(exec?.name ?? exec?.toolName ?? '')
          if (isBlockedWorkerTool(toolName, { allowCua: member.allowCua })) {
            return `Tool "${toolName}" is blocked inside Swarm worker sessions. Coordinate solely via post_message, read_board, and swarm_wait.`
          }
          return undefined
        })
      }
    }

    if (this.toolRegistry && typeof this.toolRegistry.registerWorkerAgent === 'function') {
      this.toolRegistry.registerWorkerAgent(agent, { swarmId: swarm.id, memberName: member.name })
    }

    const sp = getOptionalService(agentCtx, 'systemPrompt')
    if (sp && typeof sp.context === 'function') {
      const order = typeof sp.getContextOrder === 'function' ? sp.getContextOrder('SUBAGENT_DELEGATION') : 100
      sp.context({
        name: `swarm:worker:${member.name}`,
        order,
        text: buildWorkerContextPrompt({ swarm, member, brief }),
      })
    }

    const wd = getOptionalService(agentCtx, 'workingDirectory') ?? getOptionalService(this.ctx, 'workingDirectory')
    const targetCwd = member.worktreePath || swarm.cwd
    if (wd && targetCwd && typeof wd.set === 'function') {
      try {
        const res = wd.set(agent, targetCwd)
        if (res && typeof res.then === 'function') return res.catch(() => {})
      } catch {}
    }
    return undefined
  }

  /**
   * Park an agent asynchronously inside `swarm_wait` at 0 LLM tokens until a
   * matching board post arrives or `signal` aborts.
   */
  waitForBoard({ swarmId, memberName, since = 0, mentionsOnly = false, existingPosts = [], signal } = {}) {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('swarm_wait aborted'), { name: 'AbortError' }))
    }
    const immediate = existingPosts.filter(p => p.seq > since && (!mentionsOnly || p.targets.includes(memberName) || p.author === 'monitor'))
    if (immediate.length > 0) {
      return Promise.resolve({
        posts: immediate,
        wokenBySeq: immediate[immediate.length - 1].seq,
      })
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        swarmId,
        memberName,
        since,
        mentionsOnly,
        resolve: (result) => {
          cleanup()
          resolve(result)
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
      }
      const onAbort = () => {
        waiter.reject(Object.assign(new Error('swarm_wait aborted'), { name: 'AbortError' }))
      }
      const cleanup = () => {
        this.waiters.delete(waiter)
        signal?.removeEventListener?.('abort', onAbort)
      }
      this.waiters.add(waiter)
      signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  }

  /**
   * Notify any parked `swarm_wait` callers that match a newly appended `#seq` post.
   * Returns the set of member names whose active `swarm_wait` resolved synchronously.
   */
  notifyWaiters(post, membersByName) {
    const wokenInWait = new Set()
    for (const waiter of [...this.waiters]) {
      if (waiter.swarmId !== post.swarmId) continue
      if (post.seq <= waiter.since) continue
      const member = membersByName.get(waiter.memberName)
      const matches = waiter.mentionsOnly
        ? (member ? shouldWakeMember({ ...member, mentionsOnly: true }, post) : post.targets.includes(waiter.memberName))
        : (post.author !== waiter.memberName)
      if (matches) {
        wokenInWait.add(waiter.memberName)
        waiter.resolve({
          posts: [post],
          wokenBySeq: post.seq,
        })
      }
    }
    return wokenInWait
  }

  hasActiveWaiter(swarmId, memberName) {
    for (const w of this.waiters) {
      if (w.swarmId === swarmId && w.memberName === memberName) return true
    }
    return false
  }

  /**
   * Start or resume a worker `AgentHandle` and deliver the wakeup prompt.
   * Automatically disposes the `AgentHandle` when the turn settles if `autoDisposeWaiting`
   * is enabled so idle workers sit at 0 LLM tokens.
   */
  async wakeWorker({
    swarm,
    member,
    posts = [],
    brief = '',
    forkFromParent = false,
    autoDisposeWaiting = true,
    onDisposedToWaiting = null,
  }) {
    if (this.disposed) return { delivered: false, reason: 'disposed' }
    const agents = this._getAgentsService()
    if (!agents) {
      return { delivered: false, reason: 'no-agents-service' }
    }

    return this.withMemberLock(swarm.id, member.name, async () => {
      if (this.disposed) return { delivered: false, reason: 'disposed' }
      const key = this._key(swarm.id, member.name)
      let entry = this.liveHandles.get(key)

      // Check if an active `swarm_wait` already received the post
      if (entry && !entry.disposing && this.hasActiveWaiter(swarm.id, member.name)) {
        return { delivered: true, mode: 'in-wait' }
      }

      // If worker is mid-turn, queue a pending wake so it runs immediately after idle without dropping messages
      if (entry && !entry.disposing && entry.handle?.agent?.status === 'running') {
        entry.pendingWake = true
        entry.pendingPosts.push(...posts)
        return { delivered: true, mode: 'queued-after-turn' }
      }

      // Resolve safe native model route if parent uses an external CLI orchestrator
      let effectiveSelection = member.modelSelection ?? { provider: 'default', model: 'inherit' }
      if (isExternalOrchestratorProvider(effectiveSelection.provider)) {
        effectiveSelection = await selectNativeFallbackRoute(this.ctx)
      }

      const agentOptions = {
        ...(effectiveSelection.provider && effectiveSelection.provider !== 'default' ? { provider: effectiveSelection.provider } : {}),
        ...(effectiveSelection.model && effectiveSelection.model !== 'inherit' ? { model: effectiveSelection.model } : {}),
        ...(effectiveSelection.reasoningEffort ? { reasoningEffort: effectiveSelection.reasoningEffort } : {}),
        ...(effectiveSelection.maxTokens ? { maxTokens: effectiveSelection.maxTokens } : {}),
      }

      const setup = (agentCtx, agent) => this.applyWorkerSetup(agentCtx, agent, { swarm, member, brief })

      if (!entry || entry.disposing) {
        let handle
        const shouldResume = Boolean(entry?.createdOnce || member.turnsCompleted > 0)
        if (shouldResume && typeof agents.resume === 'function') {
          try {
            handle = await agents.resume({
              resumeSessionId: member.sessionId,
              agentOptions,
              setup,
            })
          } catch {
            // Fall back to fresh create if persisted session does not exist yet
            handle = null
          }
        }

        if (!handle) {
          if (forkFromParent && swarm.rootSessionId && typeof agents.createFromData === 'function') {
            const parentAgent = agents.get?.(swarm.rootSessionId)
            if (parentAgent?.session?.readonlyView) {
              try {
                const boundary = agents.turnBoundaryOf?.(parentAgent.session)
                const at = boundary?.lastStepBoundary?.kind === 'start' && boundary.openTurnStartSeq !== null
                  ? Math.max(0, boundary.lastStepBoundary.seq - 1)
                  : parentAgent.session.seq
                const data = await parentAgent.session.readonlyView().fork(member.sessionId, { at })
                handle = await agents.createFromData(data, { agentOptions, setup })
              } catch {
                handle = null
              }
            }
          }
        }

        if (!handle) {
          const hasPresets = Boolean(getOptionalService(this.ctx, 'agentPresets'))
          const parentAgent = swarm.rootSessionId ? agents.get?.(swarm.rootSessionId) : null
          const inheritedPreset = hasPresets && parentAgent?.ctx
            ? getOptionalService(this.ctx, 'agentPresets')?.composedPreset?.(parentAgent.ctx)
            : undefined
          const meta = {
            ...(member.worktreePath || swarm.cwd ? { cwd: member.worktreePath || swarm.cwd } : {}),
            ...(inheritedPreset ? { agentPreset: inheritedPreset } : {}),
            ...(swarm.rootSessionId ? { parentSession: swarm.rootSessionId } : {}),
            origin: 'subagent',
            delegationDepth: 1,
          }
          handle = await agents.create({
            sessionId: member.sessionId,
            meta,
            agentOptions,
            setup,
          })
        }

        entry = {
          handle,
          swarmId: swarm.id,
          name: member.name,
          sessionId: member.sessionId,
          createdOnce: true,
          disposing: false,
          pendingWake: false,
          pendingPosts: [],
          turnWatcher: null,
        }
        this.liveHandles.set(key, entry)
      }

      // Ensure hot-switched model selection is reflected on the live agent
      if (effectiveSelection.provider && effectiveSelection.provider !== 'default' && entry.handle?.agent?.model?.select) {
        try {
          entry.handle.agent.model.select({
            provider: effectiveSelection.provider,
            model: effectiveSelection.model,
            ...(effectiveSelection.reasoningEffort ? { reasoningEffort: effectiveSelection.reasoningEffort } : {}),
          })
        } catch {}
      }

      const wakeText = brief && posts.length === 0
        ? `@${member.name} ${brief}`
        : buildWakeMessageText(posts, brief ? `Brief: ${brief}` : '')

      const agent = entry.handle.agent
      if (typeof agent.followup === 'function') {
        agent.followup(createPlainUserMessage(wakeText))
      } else if (typeof agent.send === 'function') {
        agent.send(createPlainUserMessage(wakeText), 'next-turn', true)
      }

      this._attachIdleParkingWatcher(entry, { autoDisposeWaiting, onDisposedToWaiting })
      return { delivered: true, mode: 'dispatched' }
    })
  }

  _attachIdleParkingWatcher(entry, { autoDisposeWaiting, onDisposedToWaiting }) {
    if (entry.turnWatcher) return
    const key = this._key(entry.swarmId, entry.name)
    entry.turnWatcher = (async () => {
      try {
        while (!this.disposed && !entry.disposing) {
          if (typeof entry.handle?.agent?.whenIdle === 'function') {
            await entry.handle.agent.whenIdle()
          }
          if (this.disposed || entry.disposing) return

          if (entry.pendingWake && entry.pendingPosts.length > 0) {
            const batch = entry.pendingPosts.splice(0, entry.pendingPosts.length)
            entry.pendingWake = false
            const wakeText = buildWakeMessageText(batch)
            if (typeof entry.handle.agent.followup === 'function') {
              entry.handle.agent.followup(createPlainUserMessage(wakeText))
            } else if (typeof entry.handle.agent.send === 'function') {
              entry.handle.agent.send(createPlainUserMessage(wakeText), 'next-turn', true)
            }
            continue
          }

          if (this.hasActiveWaiter(entry.swarmId, entry.name)) {
            return
          }

          // Turn settled with no pending work: park worker at 0 LLM tokens by disposing live handle
          if (autoDisposeWaiting) {
            await this.parkWorker(entry.swarmId, entry.name)
          }
          await onDisposedToWaiting?.(entry.swarmId, entry.name)
          return
        }
      } catch (error) {
        this.onWorkerError?.(entry.swarmId, entry.name, error)
      } finally {
        if (this.liveHandles.get(key) === entry) {
          entry.turnWatcher = null
        }
      }
    })()
  }

  /**
   * Dispose the live `AgentHandle` cleanly while preserving persisted session history
   * so the worker sits at 0 LLM tokens until its next `@mention`.
   */
  async parkWorker(swarmId, memberName) {
    const key = this._key(swarmId, memberName)
    const entry = this.liveHandles.get(key)
    if (!entry || entry.disposing) return false
    entry.disposing = true
    try {
      await entry.handle?.dispose?.()
    } finally {
      if (this.liveHandles.get(key) === entry) {
        this.liveHandles.delete(key)
      }
    }
    return true
  }

  /**
   * Hot-switch model on a live `waiting` worker or coordinator (or update persisted model).
   */
  async applyHotModelSwitch(swarmId, memberName, sessionId, nextSelection) {
    const agents = this._getAgentsService()
    const liveWorker = this.getLiveAgent(swarmId, memberName)
    const targetAgent = liveWorker ?? (sessionId && agents?.get ? agents.get(sessionId) : null)
    if (targetAgent?.model?.select) {
      targetAgent.model.select({
        provider: nextSelection.provider,
        model: nextSelection.model,
        ...(nextSelection.reasoningEffort ? { reasoningEffort: nextSelection.reasoningEffort } : {}),
      })
      return { appliedLive: true }
    }
    return { appliedLive: false }
  }

  /**
   * Abort active turn, reject any parked `swarm_wait`, and dispose `AgentHandle`.
   */
  async killWorker(swarmId, memberName) {
    for (const waiter of [...this.waiters]) {
      if (waiter.swarmId === swarmId && waiter.memberName === memberName) {
        waiter.reject(Object.assign(new Error(`Swarm member @${memberName} killed`), { name: 'AbortError' }))
      }
    }
    const key = this._key(swarmId, memberName)
    const entry = this.liveHandles.get(key)
    if (!entry) return false
    entry.disposing = true
    try {
      entry.handle?.agent?.cancel?.({ kind: 'parent' })
    } catch {}
    try {
      await entry.handle?.dispose?.()
    } finally {
      this.liveHandles.delete(key)
    }
    return true
  }

  async killSwarm(swarmId) {
    for (const waiter of [...this.waiters]) {
      if (waiter.swarmId === swarmId) {
        waiter.reject(Object.assign(new Error(`Swarm ${swarmId} stopped`), { name: 'AbortError' }))
      }
    }
    const entries = [...this.liveHandles.values()].filter(e => e.swarmId === swarmId)
    await Promise.allSettled(entries.map(e => this.killWorker(swarmId, e.name)))
  }

  async dispose() {
    this.disposed = true
    for (const waiter of [...this.waiters]) {
      waiter.reject(Object.assign(new Error('Swarm plugin disposed'), { name: 'AbortError' }))
    }
    this.waiters.clear()
    const entries = [...this.liveHandles.values()]
    await Promise.allSettled(entries.map(e => this.killWorker(e.swarmId, e.name)))
    this.liveHandles.clear()
  }
}
