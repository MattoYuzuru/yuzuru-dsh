/**
 * Core Swarm application service (`dshSwarm`).
 *
 * Coordinates:
 *  - Durable `local_swarm` storage (`DomainSwarmRepository` / `InMemorySwarmRepository`)
 *  - Numbered `#seq` message board & `@name` / `@group` / `@all` / `@#channel` wakeup routing
 *  - 0-token worker lifecycle (`SwarmWorkerManager` via `ctx.agents.create`/`resume`)
 *  - Hardened Git worktrees (`SwarmWorktreeManager`)
 *  - `@monitor` stall detection (`SwarmMonitorManager` via `ctx.std.timer`)
 *  - Optional `plan.json` / `view.json` Overview sync
 *  - Live `SwarmEventBus` updates for `/api/dsh-swarm/*` & `localDshSwarm/follow`
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ACTIVE_MEMBER_STATUSES,
  buildMentionGraph,
  normalizeChannelName,
  normalizeMemberName,
  normalizePlanDocument,
  normalizeViewDocument,
  parsePostMentions,
  shouldWakeMember,
} from '../domain/board.js'
import { SwarmNotFoundError, SwarmStateError, SwarmValidationError } from '../domain/errors.js'
import { listAvailableModels, resolveParentSelection, resolveWorkerModelSelection } from '../model-router.js'
import { SwarmMonitorManager, detectSwarmStall } from '../runtime/monitor.js'
import { SwarmWorkerManager } from '../runtime/worker-manager.js'
import { SwarmWorktreeManager } from '../runtime/worktree-manager.js'
import { getOptionalService } from '../shared/cordis-utils.js'
import { SwarmEventBus } from './event-bus.js'

export class SwarmService {
  /**
   * @param {object} ctx
   * @param {import('../storage/repository.js').SwarmRepository} repository
   * @param {object} [opts]
   */
  constructor(ctx, repository, opts = {}) {
    this.ctx = ctx
    this.repository = repository
    this.eventBus = new SwarmEventBus()
    this.worktrees = opts.worktrees ?? new SwarmWorktreeManager()
    this.workers = opts.workers ?? new SwarmWorkerManager(ctx, {
      toolRegistry: opts.toolRegistry,
      agentDriver: opts.agentDriver,
      onWorkerTurnFinished: (swarmId, memberName) => this._handleWorkerTurnFinished(swarmId, memberName),
      onWorkerError: (swarmId, memberName, err) => this._handleWorkerError(swarmId, memberName, err),
    })
    this.monitor = opts.monitor ?? new SwarmMonitorManager(ctx, {
      onStallCheck: swarmId => this._runMonitorCheck(swarmId),
    })
    this.swarmQueues = new Map()
    this.sessionToSwarm = new Map() // sessionId -> { swarmId, memberName }
    this.disposed = false
    this._rebuildSessionIndex()
  }

  _rebuildSessionIndex() {
    this.sessionToSwarm.clear()
    for (const swarm of this.repository.listSwarms()) {
      if (swarm.rootSessionId) {
        this.sessionToSwarm.set(swarm.rootSessionId, { swarmId: swarm.id, memberName: swarm.coordinatorName })
      }
      for (const m of this.repository.listMembers(swarm.id)) {
        if (m.sessionId) {
          this.sessionToSwarm.set(m.sessionId, { swarmId: swarm.id, memberName: m.name })
        }
      }
    }
  }

  async withSwarmLock(swarmId, fn) {
    const prev = this.swarmQueues.get(swarmId) ?? Promise.resolve()
    let release
    const next = new Promise(resolve => { release = resolve })
    const chained = prev.then(() => next, () => next)
    this.swarmQueues.set(swarmId, chained)
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.swarmQueues.get(swarmId) === chained) {
        this.swarmQueues.delete(swarmId)
      }
    }
  }

  /**
   * Reconcile any stale `working` members left over from an unexpected host crash.
   */
  async recoverFromCrash() {
    for (const swarm of this.repository.listSwarms()) {
      const members = this.repository.listMembers(swarm.id)
      let changed = false
      for (const m of members) {
        if (m.status === 'working' && !this.workers.hasLiveHandle(swarm.id, m.name)) {
          await this.repository.putMember({
            ...m,
            status: 'waiting',
            updatedAt: new Date().toISOString(),
          })
          changed = true
        }
      }
      if (swarm.status === 'active' && swarm.monitor?.enabled !== false && !swarm.monitor?.dormant) {
        const settings = this.repository.getSettings()
        if (settings.monitorEnabled) {
          this.monitor.ensureStarted(swarm.id, settings.monitorIntervalMs)
        }
      }
      if (changed) {
        this._emit('swarm.recovered', { swarmId: swarm.id })
      }
    }
  }

  _emit(type, payload) {
    this.eventBus.emit(type, payload)
  }

  _resolveWorkingDirectory(agent) {
    try {
      const wd = getOptionalService(this.ctx, 'workingDirectory')
      if (wd) {
        const dir = typeof wd.get === 'function'
          ? (agent ? wd.get(agent.session ?? agent) : wd.get())
          : typeof wd.current === 'function'
            ? wd.current()
            : wd.path
        if (typeof dir === 'string' && dir.trim()) return dir.trim()
      }
    } catch {}
    return agent?.session?.header?.cwd ?? process.cwd()
  }

  resolveSwarmContext({ swarmId, agent, sessionId } = {}) {
    if (swarmId) {
      const swarm = this.repository.getSwarm(swarmId)
      if (!swarm) throw new SwarmNotFoundError(`Swarm "${swarmId}" not found`)
      return { swarm, memberName: this._memberNameForAgent(swarm, agent, sessionId) }
    }

    const sid = sessionId ?? agent?.id ?? agent?.session?.id
    if (sid && this.sessionToSwarm.has(sid)) {
      const hit = this.sessionToSwarm.get(sid)
      const swarm = this.repository.getSwarm(hit.swarmId)
      if (swarm) return { swarm, memberName: hit.memberName }
    }

    const swarms = this.repository.listSwarms()
    if (swarms.length > 0) {
      const active = swarms.find(s => s.status === 'active') ?? swarms[0]
      return { swarm: active, memberName: this._memberNameForAgent(active, agent, sid) }
    }
    return { swarm: null, memberName: 'coordinator' }
  }

  _memberNameForAgent(swarm, agent, sessionId) {
    const sid = sessionId ?? agent?.id ?? agent?.session?.id
    if (!sid) return swarm.coordinatorName
    if (sid === swarm.rootSessionId) return swarm.coordinatorName
    const hit = this.sessionToSwarm.get(sid)
    if (hit && hit.swarmId === swarm.id) return hit.memberName
    const members = this.repository.listMembers(swarm.id)
    const found = members.find(m => m.sessionId === sid)
    return found ? found.name : swarm.coordinatorName
  }

  /**
   * Create (or retrieve existing active) Swarm for a root session.
   */
  async createSwarm({
    swarmId,
    rootSessionId = null,
    title = 'Swarm Session',
    objective = '',
    cwd = null,
    coordinatorName = 'coordinator',
    agent = null,
    monitorEnabled = undefined,
  } = {}) {
    const id = swarmId || `swarm-${randomUUID().slice(0, 8)}`
    if (rootSessionId && this.sessionToSwarm.has(rootSessionId)) {
      const existingHit = this.sessionToSwarm.get(rootSessionId)
      const existing = this.repository.getSwarm(existingHit.swarmId)
      if (existing && existing.status === 'active') {
        return existing
      }
    }

    const now = new Date().toISOString()
    const resolvedCwd = cwd || this._resolveWorkingDirectory(agent)
    const settings = this.repository.getSettings()
    const useMonitor = monitorEnabled !== undefined ? Boolean(monitorEnabled) : settings.monitorEnabled
    const parentSelection = resolveParentSelection(this.ctx, agent)

    const swarm = await this.repository.putSwarm({
      id,
      title: String(title || 'Swarm Session').trim().slice(0, 140),
      objective: String(objective || ''),
      rootSessionId,
      coordinatorName: normalizeMemberName(coordinatorName),
      cwd: resolvedCwd,
      status: 'active',
      nextSeq: 1,
      channels: {
        general: {
          name: 'general',
          description: 'Default swarm board channel',
          archived: false,
          members: [normalizeMemberName(coordinatorName)],
          createdAt: now,
          updatedAt: now,
        },
      },
      monitor: {
        enabled: useMonitor,
        dormant: false,
        lastAlertSeq: 0,
        lastCheckAt: null,
      },
      createdAt: now,
      updatedAt: now,
    })

    await this.repository.putMember({
      swarmId: swarm.id,
      name: swarm.coordinatorName,
      role: 'coordinator',
      status: 'working',
      sessionId: rootSessionId,
      brief: objective || title,
      modelSelection: parentSelection,
      workspaceMode: 'inherit',
      channels: ['general'],
      groups: ['coordinators'],
      lastReadSeq: 0,
      lastActiveSeq: 0,
      mentionsOnly: true,
      createdAt: now,
      updatedAt: now,
    })

    if (rootSessionId) {
      this.sessionToSwarm.set(rootSessionId, { swarmId: swarm.id, memberName: swarm.coordinatorName })
    }

    if (settings.autoDetectPlanFiles) {
      await this.syncPlanFiles(swarm.id).catch(() => {})
    }

    if (useMonitor) {
      this.monitor.ensureStarted(swarm.id, settings.monitorIntervalMs)
    }

    this._emit('swarm.created', { swarmId: swarm.id, swarm: this.getSwarmView(swarm.id) })
    return this.repository.getSwarm(swarm.id)
  }

  async ensureSwarmForContext({ swarmId, agent, sessionId, title, objective } = {}) {
    const resolved = this.resolveSwarmContext({ swarmId, agent, sessionId })
    if (resolved.swarm) return resolved
    const sid = sessionId ?? agent?.id ?? agent?.session?.id ?? null
    const swarm = await this.createSwarm({
      swarmId,
      rootSessionId: sid,
      title: title || 'Swarm Session',
      objective: objective || '',
      agent,
    })
    return { swarm, memberName: swarm.coordinatorName }
  }

  getSwarm(swarmIdOrSessionId = null) {
    if (!swarmIdOrSessionId) {
      const all = this.repository.listSwarms()
      return all.length > 0 ? this.getSwarmView(all[0].id) : null
    }
    const direct = this.repository.getSwarm(swarmIdOrSessionId)
    if (direct) return this.getSwarmView(direct.id)
    const hit = this.sessionToSwarm.get(swarmIdOrSessionId)
    if (hit) return this.getSwarmView(hit.swarmId)
    return null
  }

  getSwarmView(swarmId) {
    const swarm = this.repository.getSwarm(swarmId)
    if (!swarm) return null
    const members = this.repository.listMembers(swarmId)
    const posts = this.repository.listPosts(swarmId)
    return {
      ...swarm,
      members,
      postCount: posts.length,
      latestSeq: posts.length > 0 ? posts[posts.length - 1].seq : 0,
    }
  }

  listSwarms() {
    return this.repository.listSwarms().map(s => this.getSwarmView(s.id))
  }

  /**
   * Append a numbered `#seq` post to the board and selectively wake mentioned/waiting members.
   */
  async postMessage({ swarmId, author, text, channel = 'general', agent = null, sessionId = null } = {}) {
    const body = String(text ?? '').trim()
    if (!body) {
      throw new SwarmValidationError('post_message requires non-empty `text`')
    }

    const ensured = await this.ensureSwarmForContext({ swarmId, agent, sessionId })
    const targetSwarmId = ensured.swarm.id
    const senderName = author ? normalizeMemberName(author) : ensured.memberName

    return this.withSwarmLock(targetSwarmId, async () => {
      const swarm = this.repository.getSwarm(targetSwarmId)
      if (!swarm) throw new SwarmNotFoundError(`Swarm "${targetSwarmId}" not found`)

      const cleanChannel = normalizeChannelName(channel || 'general')
      if (!swarm.channels[cleanChannel]) {
        const nowCh = new Date().toISOString()
        swarm.channels[cleanChannel] = {
          name: cleanChannel,
          description: '',
          archived: false,
          members: [],
          createdAt: nowCh,
          updatedAt: nowCh,
        }
      }
      if (swarm.channels[cleanChannel].archived) {
        throw new SwarmStateError(`Channel #${cleanChannel} is archived`)
      }

      const members = this.repository.listMembers(swarm.id)
      const parsed = parsePostMentions(body, members, swarm.channels, cleanChannel, senderName)
      const seq = swarm.nextSeq
      const now = new Date().toISOString()

      const post = await this.repository.putPost({
        swarmId: swarm.id,
        seq,
        author: senderName,
        channel: cleanChannel,
        text: body,
        mentions: parsed.mentions,
        targets: parsed.targets,
        flags: parsed.flags,
        citedSeqs: parsed.citedSeqs,
        timestamp: now,
      })

      // Update sender activity
      const membersByName = new Map(members.map(m => [m.name, m]))
      const senderRecord = membersByName.get(senderName)
      if (senderRecord) {
        const updatedSender = await this.repository.putMember({
          ...senderRecord,
          lastReadSeq: Math.max(senderRecord.lastReadSeq, seq),
          lastActiveSeq: Math.max(senderRecord.lastActiveSeq, seq),
          updatedAt: now,
        })
        membersByName.set(senderName, updatedSender)
      }

      // If `[done]` posted by coordinator or swarm finishes, mark monitor dormant
      let nextStatus = swarm.status
      let nextMonitor = { ...swarm.monitor }
      if (post.flags.done && senderName === swarm.coordinatorName) {
        nextStatus = 'done'
        nextMonitor.dormant = true
        this.monitor.stop(swarm.id)
      } else if (post.flags.done) {
        // Check if all workers are done/waiting
        const activeWorkers = members.filter(m => m.role !== 'coordinator' && ACTIVE_MEMBER_STATUSES.has(m.status))
        if (activeWorkers.every(w => w.status === 'waiting' || w.name === senderName)) {
          nextMonitor.dormant = true
        }
      } else {
        // New activity wakes monitor out of temporary dormancy if swarm is still active
        if (swarm.status === 'active' && nextMonitor.enabled && nextMonitor.dormant) {
          nextMonitor.dormant = false
          const settings = this.repository.getSettings()
          this.monitor.ensureStarted(swarm.id, settings.monitorIntervalMs)
        }
      }

      const updatedSwarm = await this.repository.putSwarm({
        ...swarm,
        status: nextStatus,
        nextSeq: seq + 1,
        monitor: nextMonitor,
        updatedAt: now,
      })

      // Selective wakeup: ONLY mentioned or waiting-on-anything members
      const wokenInWait = this.workers.notifyWaiters(post, membersByName)
      const wokenNames = [...wokenInWait]
      const settings = this.repository.getSettings()

      for (const mName of wokenInWait) {
        const m = membersByName.get(mName)
        if (m) {
          const updated = await this.repository.putMember({
            ...m,
            status: 'working',
            waitingSinceSeq: null,
            lastReadSeq: Math.max(m.lastReadSeq, seq),
            lastActiveSeq: Math.max(m.lastActiveSeq, seq),
            updatedAt: now,
          })
          membersByName.set(mName, updated)
        }
      }

      // Wake parked/disposed workers whose status is `waiting` (or queue for `working` workers)
      for (const m of membersByName.values()) {
        if (wokenInWait.has(m.name)) continue
        if (!shouldWakeMember(m, post)) continue
        wokenNames.push(m.name)

        if (m.role === 'coordinator') {
          await this._wakeCoordinatorIfIdle(updatedSwarm, m, post)
          continue
        }

        const updatedWorker = await this.repository.putMember({
          ...m,
          status: 'working',
          waitingSinceSeq: null,
          lastActiveSeq: Math.max(m.lastActiveSeq, seq),
          updatedAt: now,
        })
        membersByName.set(m.name, updatedWorker)

        void this.workers.wakeWorker({
          swarm: updatedSwarm,
          member: updatedWorker,
          posts: [post],
          autoDisposeWaiting: settings.autoDisposeWaiting,
          onDisposedToWaiting: (sId, memName) => this._handleWorkerTurnFinished(sId, memName),
        }).catch(err => this._handleWorkerError(updatedSwarm.id, m.name, err))
      }

      this._emit('board.post', {
        swarmId: updatedSwarm.id,
        post,
        woken: wokenNames,
        members: [...membersByName.values()],
      })

      return {
        swarmId: updatedSwarm.id,
        post,
        woken: wokenNames,
      }
    })
  }

  async _wakeCoordinatorIfIdle(swarm, coordinator, post) {
    const agents = this.workers._getAgentsService()
    if (!agents?.get || !coordinator.sessionId) return
    const coordAgent = agents.get(coordinator.sessionId)
    if (!coordAgent || coordAgent.status !== 'idle') return
    const text = `[Swarm #${post.seq} @${post.author} -> @${coordinator.name}] ${post.text}`
    try {
      if (typeof coordAgent.followup === 'function') {
        coordAgent.followup({
          role: 'user',
          source: { kind: 'system' },
          content: [{ type: 'text', text }],
        })
      }
    } catch {}
  }

  async _handleWorkerTurnFinished(swarmId, memberName) {
    await this.withSwarmLock(swarmId, async () => {
      const m = this.repository.getMember(swarmId, memberName)
      if (!m || m.status === 'killed' || m.status === 'stopped') return
      if (this.workers.hasActiveWaiter(swarmId, memberName)) return
      const swarm = this.repository.getSwarm(swarmId)
      const updated = await this.repository.putMember({
        ...m,
        status: 'waiting',
        waitingSinceSeq: swarm ? Math.max(0, swarm.nextSeq - 1) : m.waitingSinceSeq,
        turnsCompleted: (m.turnsCompleted ?? 0) + 1,
        updatedAt: new Date().toISOString(),
      })
      this._emit('member.updated', { swarmId, member: updated })
    }).catch(() => {})
  }

  async _handleWorkerError(swarmId, memberName, error) {
    const msg = error instanceof Error ? error.message : String(error)
    await this.withSwarmLock(swarmId, async () => {
      const m = this.repository.getMember(swarmId, memberName)
      if (!m || m.status === 'killed') return
      const updated = await this.repository.putMember({
        ...m,
        status: 'waiting',
        lastError: msg,
        updatedAt: new Date().toISOString(),
      })
      this._emit('member.error', { swarmId, member: updated, error: msg })
    }).catch(() => {})
  }

  /**
   * Read board posts from `since` + live member status table.
   */
  readBoard({ swarmId, since = 0, limit = 100, channel = null, status = null, agent = null, sessionId = null } = {}) {
    const resolved = this.resolveSwarmContext({ swarmId, agent, sessionId })
    if (!resolved.swarm) {
      return {
        swarmId: null,
        title: null,
        status: 'none',
        latestSeq: 0,
        posts: [],
        members: [],
        channels: [],
      }
    }
    const swarm = resolved.swarm
    const sinceNum = Number.isSafeInteger(since) && since >= 0 ? since : 0
    const limitNum = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 500) : 100
    const cleanChannel = channel ? normalizeChannelName(channel) : null

    let posts = this.repository.listPosts(swarm.id).filter(p => p.seq > sinceNum)
    if (cleanChannel) {
      posts = posts.filter(p => p.channel === cleanChannel)
    }
    if (posts.length > limitNum) {
      posts = posts.slice(posts.length - limitNum)
    }

    let members = this.repository.listMembers(swarm.id)
    if (status && status !== 'all') {
      members = members.filter(m => m.status === status)
    }

    return {
      swarmId: swarm.id,
      title: swarm.title,
      status: swarm.status,
      latestSeq: Math.max(0, swarm.nextSeq - 1),
      posts,
      members,
      channels: Object.values(swarm.channels),
      plan: swarm.plan,
      view: swarm.view,
    }
  }

  /**
   * Park calling agent asynchronously at 0 LLM tokens until a matching board post arrives.
   */
  async waitForBoard({ swarmId, since = 0, mentions_only = true, agent = null, sessionId = null, signal = null } = {}) {
    const resolved = this.resolveSwarmContext({ swarmId, agent, sessionId })
    if (!resolved.swarm) {
      throw new SwarmNotFoundError('No active swarm found to wait on')
    }
    const swarm = resolved.swarm
    const memberName = resolved.memberName
    const sinceNum = Number.isSafeInteger(since) && since >= 0 ? since : 0
    const existingPosts = this.repository.listPosts(swarm.id)

    await this.withSwarmLock(swarm.id, async () => {
      const m = this.repository.getMember(swarm.id, memberName)
      if (m) {
        const updated = await this.repository.putMember({
          ...m,
          status: 'waiting',
          waitingSinceSeq: sinceNum,
          mentionsOnly: mentions_only !== false,
          updatedAt: new Date().toISOString(),
        })
        this._emit('member.updated', { swarmId: swarm.id, member: updated })
      }
    })

    const result = await this.workers.waitForBoard({
      swarmId: swarm.id,
      memberName,
      since: sinceNum,
      mentionsOnly: mentions_only !== false,
      existingPosts,
      signal,
    })

    await this.withSwarmLock(swarm.id, async () => {
      const m = this.repository.getMember(swarm.id, memberName)
      if (m && m.status !== 'killed' && m.status !== 'stopped') {
        const updated = await this.repository.putMember({
          ...m,
          status: 'working',
          waitingSinceSeq: null,
          lastReadSeq: Math.max(m.lastReadSeq, result.wokenBySeq ?? sinceNum),
          lastActiveSeq: Math.max(m.lastActiveSeq, result.wokenBySeq ?? sinceNum),
          updatedAt: new Date().toISOString(),
        })
        this._emit('member.updated', { swarmId: swarm.id, member: updated })
      }
    })

    return {
      swarmId: swarm.id,
      member: memberName,
      wokenBySeq: result.wokenBySeq,
      posts: result.posts,
      members: this.repository.listMembers(swarm.id),
    }
  }

  /**
   * `swarm add`: spawn 1 or `n` workers, post `@<name> <brief>` to the board, and dispatch.
   */
  async addMembers({
    swarmId,
    name,
    brief,
    model = null,
    workspace = undefined,
    fork = false,
    tasks = [],
    n = 1,
    channels = ['general'],
    groups = [],
    role = null,
    allowCua = undefined,
    agent = null,
    sessionId = null,
  } = {}) {
    if (!name || !String(name).trim()) {
      throw new SwarmValidationError('swarm add requires `name`')
    }
    if (!brief || !String(brief).trim()) {
      throw new SwarmValidationError('swarm add requires `brief`')
    }

    const count = Number.isSafeInteger(n) && n >= 1 ? Math.min(n, 32) : 1
    const baseName = normalizeMemberName(name)
    const ensured = await this.ensureSwarmForContext({ swarmId, agent, sessionId, objective: brief })
    const swarm = ensured.swarm
    const settings = this.repository.getSettings()
    const workspaceMode = workspace && ['inherit', 'share', 'branch'].includes(workspace)
      ? workspace
      : settings.defaultWorkspace

    const existingMembers = this.repository.listMembers(swarm.id)
    if (existingMembers.length + count > settings.maxWorkers + 1) {
      throw new SwarmValidationError(`Adding ${count} member(s) exceeds maxWorkers limit (${settings.maxWorkers})`)
    }

    const resolvedSelection = await resolveWorkerModelSelection(this.ctx, {
      parent: agent,
      requestedModel: model,
    })

    const cleanChannels = [...new Set(['general', ...(Array.isArray(channels) ? channels : []).map(normalizeChannelName)])]
    const cleanGroups = [...new Set((Array.isArray(groups) ? groups : []).map(g => normalizeChannelName(g)))]
    const memberRole = role ? String(role) : (baseName === 'verifier' ? 'verifier' : 'worker')
    const createdMembers = []
    const posts = []

    for (let i = 0; i < count; i++) {
      const memberName = count === 1 ? baseName : normalizeMemberName(`${baseName}-${i + 1}`)
      if (this.repository.getMember(swarm.id, memberName)) {
        throw new SwarmStateError(`Member "@${memberName}" already exists in swarm "${swarm.id}"`)
      }

      const wsInfo = await this.worktrees.prepareMemberWorkspace({
        swarmId: swarm.id,
        memberName,
        workspaceMode,
        baseCwd: swarm.cwd,
      })

      const workerSessionId = randomUUID()
      const now = new Date().toISOString()

      const memberRecord = await this.withSwarmLock(swarm.id, async () => {
        const currentSwarm = this.repository.getSwarm(swarm.id)
        for (const ch of cleanChannels) {
          if (!currentSwarm.channels[ch]) {
            currentSwarm.channels[ch] = {
              name: ch,
              description: '',
              archived: false,
              members: [memberName],
              createdAt: now,
              updatedAt: now,
            }
          } else if (!currentSwarm.channels[ch].members.includes(memberName)) {
            currentSwarm.channels[ch].members.push(memberName)
            currentSwarm.channels[ch].updatedAt = now
          }
        }
        await this.repository.putSwarm({ ...currentSwarm, updatedAt: now })

        return this.repository.putMember({
          swarmId: swarm.id,
          name: memberName,
          role: memberRole,
          status: 'working',
          sessionId: workerSessionId,
          brief: String(brief),
          modelSelection: resolvedSelection,
          workspaceMode: wsInfo.workspaceMode,
          worktreePath: wsInfo.worktreePath,
          branchName: wsInfo.branchName,
          sourceRepoRoot: wsInfo.sourceRepoRoot,
          channels: cleanChannels,
          groups: cleanGroups.length > 0 ? cleanGroups : [memberRole === 'verifier' ? 'verifiers' : 'workers'],
          tasks: Array.isArray(tasks) ? tasks : [],
          lastReadSeq: Math.max(0, currentSwarm.nextSeq - 1),
          lastActiveSeq: Math.max(0, currentSwarm.nextSeq - 1),
          mentionsOnly: true,
          allowCua: allowCua !== undefined ? Boolean(allowCua) : settings.allowCuaInWorkers,
          createdAt: now,
          updatedAt: now,
        })
      })

      this.sessionToSwarm.set(workerSessionId, { swarmId: swarm.id, memberName })
      createdMembers.push(memberRecord)

      // Post `@<name> <brief>` to the board (records #seq and broadcasts UI event)
      const taskNote = Array.isArray(tasks) && tasks.length > 0 ? ` [tasks: ${tasks.join(', ')}]` : ''
      const postRes = await this.withSwarmLock(swarm.id, async () => {
        const s = this.repository.getSwarm(swarm.id)
        const seq = s.nextSeq
        const postTime = new Date().toISOString()
        const postText = `@${memberName} ${String(brief).trim()}${taskNote}`
        const parsed = parsePostMentions(postText, [memberRecord], s.channels, 'general', s.coordinatorName)
        const post = await this.repository.putPost({
          swarmId: s.id,
          seq,
          author: s.coordinatorName,
          channel: 'general',
          text: postText,
          mentions: parsed.mentions,
          targets: [memberName],
          flags: parsed.flags,
          citedSeqs: parsed.citedSeqs,
          timestamp: postTime,
        })
        await this.repository.putSwarm({ ...s, nextSeq: seq + 1, updatedAt: postTime })
        return post
      })
      posts.push(postRes)

      // Dispatch worker via `ctx.agents.create` (0-token idle parking on turn completion)
      void this.workers.wakeWorker({
        swarm: this.repository.getSwarm(swarm.id),
        member: memberRecord,
        posts: [postRes],
        brief: String(brief),
        forkFromParent: Boolean(fork),
        autoDisposeWaiting: settings.autoDisposeWaiting,
        onDisposedToWaiting: (sId, memName) => this._handleWorkerTurnFinished(sId, memName),
      }).catch(err => this._handleWorkerError(swarm.id, memberName, err))
    }

    this._emit('member.added', {
      swarmId: swarm.id,
      members: createdMembers,
      posts,
    })

    return {
      swarmId: swarm.id,
      added: createdMembers,
      posts,
    }
  }

  /**
   * `swarm model`: hot-switch a `waiting` member (or `coordinator`) to another configured
   * provider/model while preserving full conversation history.
   */
  async switchMemberModel({ swarmId, target, model, reasoningEffort = undefined, agent = null, sessionId = null } = {}) {
    if (!target || !String(target).trim()) {
      throw new SwarmValidationError('swarm model requires `target` member name')
    }
    if (!model) {
      throw new SwarmValidationError('swarm model requires `model`')
    }
    const resolved = this.resolveSwarmContext({ swarmId, agent, sessionId })
    if (!resolved.swarm) throw new SwarmNotFoundError('No active swarm found')

    const targetName = normalizeMemberName(target)
    const nextSelection = await resolveWorkerModelSelection(this.ctx, {
      parent: agent,
      requestedModel: model,
      reasoningEffort,
    })

    return this.withSwarmLock(resolved.swarm.id, async () => {
      const member = this.repository.getMember(resolved.swarm.id, targetName)
      if (!member) {
        throw new SwarmNotFoundError(`Member "@${targetName}" not found in swarm "${resolved.swarm.id}"`)
      }
      if (member.status === 'killed' || member.status === 'stopped') {
        throw new SwarmStateError(`Cannot switch model for ${member.status} member "@${targetName}"`)
      }
      if (member.role !== 'coordinator' && member.status === 'working' && !this.workers.hasActiveWaiter(resolved.swarm.id, targetName)) {
        throw new SwarmStateError(`Member "@${targetName}" is currently working; wait until it is waiting before hot-switching model.`)
      }

      const liveRes = await this.workers.applyHotModelSwitch(
        resolved.swarm.id,
        targetName,
        member.sessionId,
        nextSelection,
      )

      const updated = await this.repository.putMember({
        ...member,
        modelSelection: nextSelection,
        updatedAt: new Date().toISOString(),
      })

      this._emit('member.model_switched', {
        swarmId: resolved.swarm.id,
        member: updated,
        appliedLive: liveRes.appliedLive,
      })

      return {
        swarmId: resolved.swarm.id,
        target: targetName,
        previousModel: member.modelSelection,
        modelSelection: nextSelection,
        historyPreserved: true,
        appliedLive: liveRes.appliedLive,
      }
    })
  }

  /**
   * `swarm kill`: terminate a single member or the entire swarm (`target: 'all'` / omitted).
   */
  async killMember({ swarmId, target = 'all', agent = null, sessionId = null } = {}) {
    const resolved = this.resolveSwarmContext({ swarmId, agent, sessionId })
    if (!resolved.swarm) return { swarmId: null, killed: [], stoppedSwarm: false }
    const swarm = resolved.swarm

    const cleanTarget = String(target || 'all').trim().replace(/^@/, '')
    if (cleanTarget === 'all' || cleanTarget === 'swarm') {
      return this.stopSwarm(swarm.id)
    }

    const memberName = normalizeMemberName(cleanTarget)
    return this.withSwarmLock(swarm.id, async () => {
      const member = this.repository.getMember(swarm.id, memberName)
      if (!member) {
        throw new SwarmNotFoundError(`Member "@${memberName}" not found in swarm "${swarm.id}"`)
      }
      await this.workers.killWorker(swarm.id, memberName)
      const allMembers = this.repository.listMembers(swarm.id)
      const worktreeCleaned = await this.worktrees.cleanupMemberWorkspace(member, allMembers)
      const updated = await this.repository.putMember({
        ...member,
        status: 'killed',
        waitingSinceSeq: null,
        updatedAt: new Date().toISOString(),
      })
      this._emit('member.killed', { swarmId: swarm.id, member: updated, worktreeCleaned })
      return {
        swarmId: swarm.id,
        killed: [memberName],
        worktreeCleaned,
        stoppedSwarm: false,
      }
    })
  }

  async stopSwarm(swarmIdOrSessionId = null) {
    const resolved = this.resolveSwarmContext({
      swarmId: this.repository.getSwarm(swarmIdOrSessionId) ? swarmIdOrSessionId : undefined,
      sessionId: this.repository.getSwarm(swarmIdOrSessionId) ? undefined : swarmIdOrSessionId,
    })
    if (!resolved.swarm) return { swarmId: null, killed: [], stoppedSwarm: false }
    const swarm = resolved.swarm

    return this.withSwarmLock(swarm.id, async () => {
      this.monitor.stop(swarm.id)
      await this.workers.killSwarm(swarm.id)
      const members = this.repository.listMembers(swarm.id)
      const killed = []
      const now = new Date().toISOString()
      for (const m of members) {
        if (m.role !== 'coordinator' && ACTIVE_MEMBER_STATUSES.has(m.status)) {
          await this.worktrees.cleanupMemberWorkspace(m, [])
          await this.repository.putMember({
            ...m,
            status: 'stopped',
            waitingSinceSeq: null,
            updatedAt: now,
          })
          killed.push(m.name)
        } else if (m.role === 'coordinator' && m.status !== 'stopped') {
          await this.repository.putMember({
            ...m,
            status: 'stopped',
            waitingSinceSeq: null,
            updatedAt: now,
          })
        }
      }

      const updatedSwarm = await this.repository.putSwarm({
        ...swarm,
        status: 'stopped',
        monitor: { ...swarm.monitor, dormant: true },
        updatedAt: now,
      })

      this._emit('swarm.stopped', { swarmId: swarm.id, killed, swarm: this.getSwarmView(swarm.id) })
      return {
        swarmId: updatedSwarm.id,
        killed,
        stoppedSwarm: true,
      }
    })
  }

  async setTitle({ swarmId, title, agent = null, sessionId = null } = {}) {
    const clean = String(title ?? '').trim()
    if (!clean) throw new SwarmValidationError('swarm title requires non-empty `title`')
    const resolved = this.resolveSwarmContext({ swarmId, agent, sessionId })
    if (!resolved.swarm) throw new SwarmNotFoundError('No active swarm found')

    return this.withSwarmLock(resolved.swarm.id, async () => {
      const swarm = this.repository.getSwarm(resolved.swarm.id)
      const updated = await this.repository.putSwarm({
        ...swarm,
        title: clean.slice(0, 140),
        updatedAt: new Date().toISOString(),
      })
      this._emit('swarm.title', { swarmId: updated.id, title: updated.title })
      return { swarmId: updated.id, title: updated.title }
    })
  }

  async manageChannel({
    swarmId,
    channelAction = 'list',
    channel,
    members = [],
    description = '',
    agent = null,
    sessionId = null,
  } = {}) {
    const resolved = this.resolveSwarmContext({ swarmId, agent, sessionId })
    if (!resolved.swarm) {
      return { swarmId: null, action: channelAction, channels: [] }
    }
    const swarm = resolved.swarm

    if (channelAction === 'list') {
      return {
        swarmId: swarm.id,
        action: 'list',
        channels: Object.values(swarm.channels),
      }
    }

    const chName = normalizeChannelName(channel)
    return this.withSwarmLock(swarm.id, async () => {
      const current = this.repository.getSwarm(swarm.id)
      const now = new Date().toISOString()
      const targetMembers = (Array.isArray(members) && members.length > 0 ? members : [resolved.memberName])
        .map(normalizeMemberName)

      if (channelAction === 'create') {
        if (current.channels[chName]) {
          throw new SwarmStateError(`Channel #${chName} already exists`)
        }
        current.channels[chName] = {
          name: chName,
          description: String(description ?? ''),
          archived: false,
          members: [...new Set(targetMembers)],
          createdAt: now,
          updatedAt: now,
        }
        for (const mName of targetMembers) {
          const m = this.repository.getMember(swarm.id, mName)
          if (m && !m.channels.includes(chName)) {
            await this.repository.putMember({ ...m, channels: [...m.channels, chName], updatedAt: now })
          }
        }
      } else if (channelAction === 'subscribe') {
        const ch = current.channels[chName] ?? {
          name: chName,
          description: String(description ?? ''),
          archived: false,
          members: [],
          createdAt: now,
          updatedAt: now,
        }
        if (ch.archived) throw new SwarmStateError(`Channel #${chName} is archived`)
        ch.members = [...new Set([...ch.members, ...targetMembers])]
        ch.updatedAt = now
        current.channels[chName] = ch
        for (const mName of targetMembers) {
          const m = this.repository.getMember(swarm.id, mName)
          if (m && !m.channels.includes(chName)) {
            await this.repository.putMember({ ...m, channels: [...m.channels, chName], updatedAt: now })
          }
        }
      } else if (channelAction === 'unsubscribe') {
        const ch = current.channels[chName]
        if (!ch) throw new SwarmNotFoundError(`Channel #${chName} not found`)
        const removeSet = new Set(targetMembers)
        ch.members = ch.members.filter(m => !removeSet.has(m))
        ch.updatedAt = now
        for (const mName of targetMembers) {
          const m = this.repository.getMember(swarm.id, mName)
          if (m && m.channels.includes(chName)) {
            await this.repository.putMember({ ...m, channels: m.channels.filter(c => c !== chName), updatedAt: now })
          }
        }
      } else if (channelAction === 'archive') {
        const ch = current.channels[chName]
        if (!ch) throw new SwarmNotFoundError(`Channel #${chName} not found`)
        if (chName === 'general') throw new SwarmValidationError('Cannot archive #general channel')
        ch.archived = true
        ch.updatedAt = now
      } else {
        throw new SwarmValidationError(`Unknown channelAction: ${channelAction}`)
      }

      const updatedSwarm = await this.repository.putSwarm({ ...current, updatedAt: now })
      this._emit('channel.updated', {
        swarmId: updatedSwarm.id,
        action: channelAction,
        channel: updatedSwarm.channels[chName],
        channels: Object.values(updatedSwarm.channels),
      })

      return {
        swarmId: updatedSwarm.id,
        action: channelAction,
        channel: updatedSwarm.channels[chName],
        channels: Object.values(updatedSwarm.channels),
      }
    })
  }

  async listModels({ agent = null } = {}) {
    return listAvailableModels(this.ctx, { parent: agent })
  }

  async updatePlan({ swarmId, plan, view = undefined } = {}) {
    const resolved = this.resolveSwarmContext({ swarmId })
    if (!resolved.swarm) throw new SwarmNotFoundError('Swarm not found')
    return this.withSwarmLock(resolved.swarm.id, async () => {
      const s = this.repository.getSwarm(resolved.swarm.id)
      const nextPlan = plan !== undefined ? normalizePlanDocument(plan) : s.plan
      const nextView = view !== undefined ? normalizeViewDocument(view) : s.view
      const updated = await this.repository.putSwarm({
        ...s,
        plan: nextPlan,
        view: nextView,
        updatedAt: new Date().toISOString(),
      })
      this._emit('overview.updated', { swarmId: updated.id, plan: updated.plan, view: updated.view })
      return { swarmId: updated.id, plan: updated.plan, view: updated.view }
    })
  }

  async syncPlanFiles(swarmId) {
    const swarm = this.repository.getSwarm(swarmId)
    if (!swarm?.cwd) return null
    const candidates = [
      join(swarm.cwd, '.dsh', 'swarm', swarm.id),
      join(swarm.cwd, '.agents', 'swarm', swarm.id),
      join(swarm.cwd, '.dsh', 'swarm'),
      join(swarm.cwd, '.agents', 'swarm'),
    ]
    let plan = null
    let view = null
    for (const dir of candidates) {
      const pFile = join(dir, 'plan.json')
      if (!plan && existsSync(pFile)) {
        try { plan = normalizePlanDocument(JSON.parse(await readFile(pFile, 'utf8'))) } catch {}
      }
      const vFile = join(dir, 'view.json')
      if (!view && existsSync(vFile)) {
        try { view = normalizeViewDocument(JSON.parse(await readFile(vFile, 'utf8'))) } catch {}
      }
    }
    if (!plan && !view) return null
    return this.updatePlan({
      swarmId: swarm.id,
      ...(plan ? { plan } : {}),
      ...(view ? { view } : {}),
    })
  }

  async _runMonitorCheck(swarmId) {
    const swarm = this.repository.getSwarm(swarmId)
    if (!swarm || swarm.status !== 'active') {
      this.monitor.stop(swarmId)
      return { checked: false }
    }
    const members = this.repository.listMembers(swarmId)
    const posts = this.repository.listPosts(swarmId)
    const verdict = detectSwarmStall(swarm, members, posts)

    if (!verdict) return { checked: true, stalled: false }

    if (verdict.dormant) {
      await this.withSwarmLock(swarmId, async () => {
        const s = this.repository.getSwarm(swarmId)
        if (!s) return
        await this.repository.putSwarm({
          ...s,
          monitor: { ...s.monitor, dormant: true, lastCheckAt: new Date().toISOString() },
        })
      })
      this.monitor.stop(swarmId)
      this._emit('monitor.dormant', { swarmId })
      return { checked: true, dormant: true }
    }

    if (verdict.stalled) {
      await this.withSwarmLock(swarmId, async () => {
        const s = this.repository.getSwarm(swarmId)
        if (!s) return
        await this.repository.putSwarm({
          ...s,
          monitor: { ...s.monitor, lastAlertSeq: verdict.seq, lastCheckAt: new Date().toISOString() },
        })
      })
      const alertText = `@${swarm.coordinatorName} [stall] #${verdict.seq} ${verdict.reason}`
      await this.postMessage({
        swarmId,
        author: 'monitor',
        channel: 'general',
        text: alertText,
      })
      return { checked: true, stalled: true, seq: verdict.seq }
    }
    return { checked: true, stalled: false }
  }

  getMentionGraph(swarmId, uptoSeq = Infinity) {
    const swarm = this.repository.getSwarm(swarmId)
    if (!swarm) return { uptoSeq: 0, maxSeq: 0, nodes: [], edges: [] }
    const members = this.repository.listMembers(swarmId)
    const posts = this.repository.listPosts(swarmId)
    return buildMentionGraph(posts, members, uptoSeq)
  }

  getSnapshot(swarmId = null) {
    const swarms = this.listSwarms()
    const selected = swarmId
      ? swarms.find(s => s.id === swarmId) ?? swarms[0] ?? null
      : swarms.find(s => s.status === 'active') ?? swarms[0] ?? null
    const posts = selected ? this.repository.listPosts(selected.id) : []
    const graph = selected ? buildMentionGraph(posts, selected.members) : { uptoSeq: 0, maxSeq: 0, nodes: [], edges: [] }
    return {
      swarms,
      activeSwarmId: selected?.id ?? null,
      activeSwarm: selected,
      posts,
      graph,
      settings: this.repository.getSettings(),
    }
  }

  getSettings() {
    return this.repository.getSettings()
  }

  async updateSettings(patch) {
    const next = await this.repository.saveSettings({
      ...this.repository.getSettings(),
      ...(patch && typeof patch === 'object' ? patch : {}),
    })
    for (const s of this.repository.listSwarms()) {
      if (s.status === 'active') {
        if (next.monitorEnabled && !s.monitor?.dormant) {
          this.monitor.stop(s.id)
          this.monitor.ensureStarted(s.id, next.monitorIntervalMs)
        } else if (!next.monitorEnabled) {
          this.monitor.stop(s.id)
        }
      }
    }
    this._emit('settings.updated', { settings: next })
    return next
  }

  /**
   * Handle `workspace/session-stop` (`{ sessionIds }`): clean up any swarm owned by
   * or containing the stopped session IDs.
   */
  async handleSessionStop(sessionIds = []) {
    const stopped = new Set((Array.isArray(sessionIds) ? sessionIds : []).map(String))
    if (stopped.size === 0) return

    for (const swarm of this.repository.listSwarms()) {
      if (swarm.status === 'stopped') continue
      if (swarm.rootSessionId && stopped.has(swarm.rootSessionId)) {
        await this.stopSwarm(swarm.id).catch(() => {})
        continue
      }
      const members = this.repository.listMembers(swarm.id)
      for (const m of members) {
        if (m.sessionId && stopped.has(m.sessionId) && ACTIVE_MEMBER_STATUSES.has(m.status)) {
          await this.killMember({ swarmId: swarm.id, target: m.name }).catch(() => {})
        }
      }
    }
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this.monitor.dispose()
    await this.workers.dispose()
    for (const swarm of this.repository.listSwarms()) {
      if (swarm.status === 'active') {
        const members = this.repository.listMembers(swarm.id)
        for (const m of members) {
          if (m.worktreePath) {
            await this.worktrees.cleanupMemberWorkspace(m, []).catch(() => {})
          }
        }
      }
    }
    this.eventBus.clear()
  }
}
