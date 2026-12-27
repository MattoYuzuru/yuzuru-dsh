/**
 * `@monitor` timer manager for `@local/dsh-swarm`.
 *
 * Uses `ctx.std.timer` (`ctx.get('std:timer')` / `ctx.interval`) — NEVER `ctx.schedule`
 * so the user's Scheduled Tasks store/UI stays clean.
 *
 * Behavior:
 *  - Wakes ONLY when ALL active members are `waiting` AND there is unaddressed work.
 *  - Alerts `@coordinator [stall] #seq ...` citing the relevant post.
 *  - Goes dormant automatically when `[done]` is posted or the swarm is stopped.
 */

import { ACTIVE_MEMBER_STATUSES } from '../domain/board.js'
import { getOptionalService } from '../shared/cordis-utils.js'

/**
 * Evaluate whether a swarm is currently stalled with unaddressed work.
 * Pure helper (also directly unit-testable).
 */
export function detectSwarmStall(swarm, members, posts) {
  if (!swarm || swarm.status !== 'active') return null
  if (swarm.monitor?.enabled === false || swarm.monitor?.dormant) return null

  const active = members.filter(m => ACTIVE_MEMBER_STATUSES.has(m.status))
  if (active.length === 0) return null

  // If ANY member is actively working, there is no stall.
  if (active.some(m => m.status === 'working')) return null

  // If `[done]` has been posted, swarm is complete — monitor goes dormant.
  if (posts.some(p => p.flags?.done)) {
    return { dormant: true }
  }

  if (posts.length === 0) return null
  const lastPost = posts[posts.length - 1]
  const lastAlertSeq = swarm.monitor?.lastAlertSeq ?? 0
  if (lastPost.seq <= lastAlertSeq) return null

  // 1. Check if any waiting member has an unaddressed direct `@mention` / target wake
  const unaddressedTargets = []
  for (const member of active) {
    if (member.name === 'monitor') continue
    const lastActive = member.lastActiveSeq ?? 0
    const pendingMention = posts.find(p =>
      p.seq > lastActive
      && p.author !== member.name
      && (p.targets.includes(member.name) || (member.mentionsOnly === false && p.channel === 'general')))
    if (pendingMention) {
      unaddressedTargets.push({ member: member.name, seq: pendingMention.seq })
    }
  }

  if (unaddressedTargets.length > 0) {
    const first = unaddressedTargets[0]
    return {
      stalled: true,
      seq: first.seq,
      reason: `Member @${first.member} has unaddressed post #${first.seq} while all members are waiting.`,
    }
  }

  // 2. Check if a `[block]`/`[blocked]`/`[bug]` post landed after coordinator's last activity
  const coordinator = active.find(m => m.name === swarm.coordinatorName || m.role === 'coordinator')
  const coordLastSeq = coordinator?.lastActiveSeq ?? 0
  const unaddressedBlocker = posts.find(p => p.seq > coordLastSeq && p.flags?.blocked && p.author !== coordinator?.name)
  if (unaddressedBlocker) {
    return {
      stalled: true,
      seq: unaddressedBlocker.seq,
      reason: `Blocker reported in #${unaddressedBlocker.seq} by @${unaddressedBlocker.author} while all members are waiting.`,
    }
  }

  // 3. Check if `plan.json` has open/in-progress threads/tasks with non-monitor activity
  const openPlanItems = [
    ...(swarm.plan?.threads ?? []).filter(t => t.status !== 'done' && t.status !== 'completed'),
    ...(swarm.plan?.tasks ?? []).filter(t => t.status !== 'done' && t.status !== 'completed'),
  ]
  if (openPlanItems.length > 0 && lastPost.author !== 'monitor') {
    return {
      stalled: true,
      seq: lastPost.seq,
      reason: `${openPlanItems.length} open plan item(s) remain after #${lastPost.seq} while all members are waiting.`,
    }
  }

  return null
}

export class SwarmMonitorManager {
  constructor(ctx, { onStallCheck } = {}) {
    this.ctx = ctx
    this.onStallCheck = onStallCheck
    this.timers = new Map()
    this.disposed = false
  }

  /**
   * Bind interval using `std:timer` (`ctx.get('std:timer')?.interval` or `ctx.interval`),
   * falling back to `setInterval().unref?.()` in headless/unit tests. Never `ctx.schedule`.
   */
  _startInterval(callback, intervalMs) {
    const stdTimer = getOptionalService(this.ctx, 'std:timer')
    if (stdTimer && typeof stdTimer.interval === 'function') {
      return stdTimer.interval(callback, intervalMs)
    }
    if (typeof this.ctx?.interval === 'function') {
      return this.ctx.interval(callback, intervalMs)
    }
    const handle = setInterval(callback, intervalMs)
    handle.unref?.()
    return () => clearInterval(handle)
  }

  ensureStarted(swarmId, intervalMs = 30_000) {
    if (this.disposed) return
    if (this.timers.has(swarmId)) return
    const ms = Math.max(250, Number.isFinite(intervalMs) ? intervalMs : 30_000)
    let running = false
    const stop = this._startInterval(() => {
      if (this.disposed || running) return
      running = true
      Promise.resolve(this.onStallCheck?.(swarmId))
        .catch(() => {})
        .finally(() => { running = false })
    }, ms)
    this.timers.set(swarmId, stop)
  }

  stop(swarmId) {
    const stop = this.timers.get(swarmId)
    if (!stop) return
    this.timers.delete(swarmId)
    try { stop() } catch {}
  }

  stopAll() {
    for (const id of [...this.timers.keys()]) {
      this.stop(id)
    }
  }

  dispose() {
    this.disposed = true
    this.stopAll()
  }
}
