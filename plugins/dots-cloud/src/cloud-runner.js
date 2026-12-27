/**
 * 24/7 Cloud Runner:
 *  - Lightweight interval/cron scheduler
 *  - Zero-token `ProspectiveMatcher` (<2ms SQLite match + Cancellation-First gate)
 *  - ATC Initiative Governor (Horvitz EU, Attention Token Bucket, Exponential Dismiss Backoff, `/stopall` killswitch)
 *  - Nightly 03:00 Dreamer (NREM MDL/Idiosyncrasy + REM entity-scrubbed bridges + No Taint Laundering + T2_PROPOSED quarantine)
 *  - Telegram MCP command loop (`/stopall`, `/resume`, `/approve`, `/reject`, `/snooze`, `/sync`, `/status`, `/dot ...`)
 *  - Hybrid Mission Dispatcher (`CloudAutonomous` 24/7 vs `LocalBound` Mac Bridge / `waiting_local_bridge`)
 */

import crypto from 'node:crypto'
import { buildKvCacheSafeInjectPlan } from './llm-client.js'
import { normalizeTrustTier, TAINT_RANK, TRUST_TIERS } from './store.js'
import { isMacOnlyCompartment } from './sync-engine.js'
import { parseDurationMs, parseTelegramCommand } from './telegram-mcp-client.js'

/** Escape untrusted scraped text so it cannot close the prompt delimiter block. */
export function sanitizeUntrustedPromptContent(content) {
  return String(content ?? '')
    .replace(/<\/?\s*external_untrusted_web_content[^>]*>/gi, '[untrusted-content-delimiter-removed]')
}

export function escapePromptAttribute(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export class AtcGovernor {
  /**
   * @param {{
   *   store: import('./store.js').CloudStore,
   *   maxL2PerHour?: number,
   *   maxL1SerendipityPerDay?: number,
   *   baseDismissBackoffMs?: number,
   *   deepFocusBlockNonP0?: boolean,
   *   euThresholdL1?: number,
   *   euThresholdL2?: number,
   *   nowFn?: () => number,
   * }} opts
   */
  constructor(opts) {
    this.store = opts.store
    this._stopController = new AbortController()
    this.maxL2PerHour = opts.maxL2PerHour ?? 2
    this.maxL1SerendipityPerDay = opts.maxL1SerendipityPerDay ?? 1
    this.baseDismissBackoffMs = opts.baseDismissBackoffMs ?? 15 * 60 * 1000
    this.deepFocusBlockNonP0 = opts.deepFocusBlockNonP0 !== false
    this.euThresholdL1 = opts.euThresholdL1 ?? 0.15
    this.euThresholdL2 = opts.euThresholdL2 ?? 0.45
    this.nowFn = opts.nowFn || (() => Date.now())
  }

  get stopSignal() { return this._stopController.signal }

  isStopped() {
    return this.store.getKv('emergency_stop_all', false) === true
  }

  stopAll(reason = 'manual', actor = 'user') {
    const now = this.nowFn()
    this.store.setKv('emergency_stop_all', true, now)
    this._stopController.abort()
    this.store.appendAuditEvent({
      eventType: 'atc.stopall_activated',
      actor,
      payload: { reason },
      createdAtMs: now,
    })
  }

  resumeAll(actor = 'user') {
    const now = this.nowFn()
    this.store.setKv('emergency_stop_all', false, now)
    if (this.stopSignal.aborted) this._stopController = new AbortController()
    this.store.appendAuditEvent({
      eventType: 'atc.stopall_cleared',
      actor,
      createdAtMs: now,
    })
  }

  setDeepFocus(enabled) {
    this.store.setKv('atc_deep_focus', Boolean(enabled), this.nowFn())
  }

  isDeepFocus() {
    return this.store.getKv('atc_deep_focus', false) === true
  }

  recordDismiss(botId) {
    const now = this.nowFn()
    const stats = this.store.getKv(`atc_dismiss:${botId}`, { consecutive: 0, backoffUntilMs: 0, demotedUntilMs: 0 })
    const consecutive = (stats.consecutive || 0) + 1
    const backoffMs = this.baseDismissBackoffMs * (2 ** Math.min(6, consecutive - 1))
    const demotedUntilMs = consecutive >= 2 ? now + 7 * 24 * 60 * 60 * 1000 : (stats.demotedUntilMs || 0)
    const next = { consecutive, backoffUntilMs: now + backoffMs, demotedUntilMs }
    this.store.setKv(`atc_dismiss:${botId}`, next, now)
    return next
  }

  recordAccept(botId) {
    this.store.setKv(`atc_dismiss:${botId}`, { consecutive: 0, backoffUntilMs: 0, demotedUntilMs: 0 }, this.nowFn())
  }

  /**
   * Evaluate Horvitz Expected Utility + Token Bucket + Deep Focus + Exponential Dismiss Backoff.
   */
  evaluateInitiative({
    botId = 'default',
    priority = 'P2',
    requestedLevel = 'L2',
    pAccept = 0.8,
    voi = 0.8,
    coi = 0.15,
    risk = 0.1,
    pCorrect = 0.9,
    isSerendipity = false,
  }) {
    const now = this.nowFn()
    if (this.isStopped()) {
      return { allow: false, level: 'L0', reason: 'emergency_stop_all' }
    }

    const isP0 = String(priority).toUpperCase() === 'P0'
    if (this.deepFocusBlockNonP0 && this.isDeepFocus() && !isP0) {
      return { allow: false, level: 'L0', reason: 'deep_focus_blocked' }
    }

    // Check dismiss backoff & auto-demote L2 -> L1 for 7d after >=2 consecutive dismissals
    const dismiss = this.store.getKv(`atc_dismiss:${botId}`, null)
    if (dismiss && !isP0 && dismiss.backoffUntilMs > now) {
      return { allow: false, level: 'L0', reason: 'dismiss_backoff_active', backoffUntilMs: dismiss.backoffUntilMs }
    }

    const eu = (pAccept * voi) - coi - (risk * (1 - pCorrect))
    let effectiveLevel = requestedLevel
    if (dismiss && !isP0 && dismiss.demotedUntilMs > now && effectiveLevel === 'L2') {
      effectiveLevel = 'L1'
    }

    if (!isP0) {
      if (effectiveLevel === 'L2' && eu < this.euThresholdL2) {
        effectiveLevel = eu >= this.euThresholdL1 ? 'L1' : 'L0'
      } else if (effectiveLevel === 'L1' && eu < this.euThresholdL1) {
        effectiveLevel = 'L0'
      }
    }

    if (effectiveLevel === 'L0') {
      return { allow: false, level: 'L0', eu, reason: 'silent_ok_low_eu' }
    }

    // Attention Token Bucket
    if (effectiveLevel === 'L2' && !isP0) {
      const hourAgo = now - 60 * 60 * 1000
      const recentL2 = (this.store.getKv('atc_l2_timestamps', []) || []).filter(ts => ts > hourAgo)
      if (recentL2.length >= this.maxL2PerHour) {
        return { allow: false, level: 'L1', eu, reason: 'l2_hourly_bucket_exhausted' }
      }
      recentL2.push(now)
      this.store.setKv('atc_l2_timestamps', recentL2, now)
    }

    if (isSerendipity) {
      const dayAgo = now - 24 * 60 * 60 * 1000
      const recentSer = (this.store.getKv('atc_serendipity_timestamps', []) || []).filter(ts => ts > dayAgo)
      if (recentSer.length >= this.maxL1SerendipityPerDay) {
        return { allow: false, level: 'L0', eu, reason: 'l1_serendipity_daily_cap' }
      }
      recentSer.push(now)
      this.store.setKv('atc_serendipity_timestamps', recentSer, now)
    }

    return { allow: true, level: effectiveLevel, eu }
  }
}

/**
 * Zero-Token Prospective Matcher (`< 2ms` SQLite scan with Cancellation-First check).
 */
export class ProspectiveMatcher {
  constructor(store, { nowFn = () => Date.now() } = {}) {
    this.store = store
    this.nowFn = nowFn
  }

  /**
   * Match an incoming observation event against armed `prospective_triggers` at $0 LLM cost.
   */
  match(observation) {
    const startNs = process.hrtime.bigint()
    const now = this.nowFn()
    const armed = this.store.listArmedProspectiveTriggers(now)
    const obsText = String(observation?.text || observation?.summary || JSON.stringify(observation || '')).toLowerCase()
    const obsComp = String(observation?.compartment || 'GENERAL')
    const matched = []
    const cancelled = []

    for (const trig of armed) {
      if (trig.compartment && trig.compartment !== 'GENERAL' && trig.compartment !== obsComp) {
        continue
      }
      const cue = String(trig.cueSignature || '').toLowerCase()
      const keywords = Array.isArray(trig.predicate?.keywords) ? trig.predicate.keywords : []
      const cueHit = cue && obsText.includes(cue)
      const kwHit = keywords.length > 0 && keywords.some(k => obsText.includes(String(k).toLowerCase()))
      if (!cueHit && !kwHit) continue

      // Cancellation-First check before firing!
      if (this._isCancelled(trig)) {
        this.store.upsertProspectiveTrigger({ ...trig, status: 'cancelled', updatedAtMs: now })
        cancelled.push(trig)
        continue
      }

      this.store.upsertProspectiveTrigger({
        ...trig,
        firedCount: (trig.firedCount || 0) + 1,
        status: trig.predicate?.oneShot ? 'fired' : 'armed',
        updatedAtMs: now,
      })
      matched.push(trig)
    }

    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6
    return { matched, cancelled, elapsedMs }
  }

  _isCancelled(trig) {
    const q = trig.cancellationCheckQuery
    if (!q) return false
    if (q.startsWith('entity:')) {
      const entityId = q.slice('entity:'.length)
      const ent = this.store.getLifeEntity(entityId)
      return !ent || ent.status === 'revoked' || ent.status === 'forgotten' || this.store.isTombstoned(entityId)
    }
    const events = this.store.listForensicEvents(30)
    return events.some(ev => ev.eventType === 'cancellation' && JSON.stringify(ev.payload).toLowerCase().includes(q.toLowerCase()))
  }
}

export class CloudRunner {
  /**
   * @param {{
   *   store: import('./store.js').CloudStore,
   *   bridgeHub: import('./bridge-hub.js').BridgeHub,
   *   llmClient?: import('./llm-client.js').CloudLlmClient | null,
   *   steelClient?: import('./steel-client.js').SteelBrowserClient | null,
   *   telegramClient?: import('./telegram-mcp-client.js').TelegramMcpClient | null,
   *   atc?: AtcGovernor,
   *   config?: any,
   *   nowFn?: () => number,
   * }} opts
   */
  constructor(opts) {
    this.store = opts.store
    this.bridgeHub = opts.bridgeHub
    this.llmClient = opts.llmClient ?? null
    this.steelClient = opts.steelClient ?? null
    this.telegramClient = opts.telegramClient ?? null
    this.nowFn = opts.nowFn || (() => Date.now())
    this.config = opts.config || {}
    this.nodeId = opts.nodeId || this.config?.server?.nodeId || 'cloud'
    this.redactor = opts.redactor || null
    this.atc = opts.atc || new AtcGovernor({ store: this.store, ...(this.config.atc || {}), nowFn: this.nowFn })
    this.prospective = new ProspectiveMatcher(this.store, { nowFn: this.nowFn })

    this._schedTimer = null
    this._tgTimer = null
    this._dreamerTimer = null
    this._started = false
    this._pollingTg = false
    this._ticking = false
    this._activeMissionIds = opts.activeMissionIds || new Set()
  }

  start({ schedulerIntervalMs = 10_000, telegramPollIntervalMs = null, dreamerCheckIntervalMs = 60_000 } = {}) {
    if (this._started) return
    this._started = true

    if (schedulerIntervalMs > 0) {
      this._schedTimer = setInterval(() => {
        this.tickScheduler().catch(() => {})
      }, schedulerIntervalMs)
      this._schedTimer.unref?.()
    }

    const tgInterval = telegramPollIntervalMs ?? this.config?.telegram?.pollIntervalMs ?? 0
    if (this.telegramClient && tgInterval > 0) {
      this._tgTimer = setInterval(() => {
        this.pollTelegramCommands().catch(() => {})
      }, tgInterval)
      this._tgTimer.unref?.()
    }

    if (dreamerCheckIntervalMs > 0 && this.config?.dreamer?.enabled !== false) {
      this._dreamerTimer = setInterval(() => {
        this._maybeRunScheduledDreamer().catch(() => {})
      }, dreamerCheckIntervalMs)
      this._dreamerTimer.unref?.()
    }
  }

  stop() {
    this._started = false
    if (this._schedTimer) clearInterval(this._schedTimer)
    if (this._tgTimer) clearInterval(this._tgTimer)
    if (this._dreamerTimer) clearInterval(this._dreamerTimer)
    this._schedTimer = null
    this._tgTimer = null
    this._dreamerTimer = null
  }

  async tickScheduler() {
    if (this.atc.isStopped()) return { skipped: true, reason: 'emergency_stop_all' }
    if (this._ticking) return { skipped: true, reason: 'already_ticking' }
    this._ticking = true
    try {
      return await this._tickSchedulerInner()
    } finally {
      this._ticking = false
    }
  }

  async _tickSchedulerInner() {
    const now = this.nowFn()
    this.store.resumeDueSnoozedApprovals(now)
    const triggers = this.store.listTriggers(true)
    const fired = []

    for (const trig of triggers) {
      if (trig.nextFireAtMs && trig.nextFireAtMs > now) continue
      const bot = this.store.getBot(trig.botId)
      if (!bot || !bot.enabled) continue

      const spec = trig.spec || {}
      const intervalMs = Number(spec.intervalMs ?? bot.intervalMs ?? 0)
      const isOneShot = spec.oneShot === true || spec.once === true || trig.kind === 'once' || trig.kind === 'one-shot'
      // Never fire a trigger that has no real interval/one-shot schedule (e.g. a cron-like
      // trigger whose cron expression is not evaluated); firing every tick would be a storm.
      if (!(intervalMs > 0) && !isOneShot) continue
      if (isOneShot && trig.lastFiredAtMs != null) continue
      if (spec.oneShot === false && trig.kind === 'once') continue

      this.store.upsertTrigger({
        ...trig,
        enabled: isOneShot ? false : trig.enabled,
        lastFiredAtMs: now,
        nextFireAtMs: intervalMs > 0 ? now + intervalMs : null,
        updatedAtMs: now,
      })

      const mission = this.store.upsertMission({
        botId: bot.id,
        title: trig.spec?.title || `${bot.name} scheduled run`,
        locality: bot.locality || 'CloudAutonomous',
        requiredCapability: trig.spec?.requiredCapability || bot.config?.requiredCapability || null,
        priority: trig.spec?.priority || 'P2',
        status: 'queued',
        payload: trig.spec?.payload || bot.config?.defaultPayload || {},
        createdAtMs: now,
        updatedAtMs: now,
      })
      fired.push(mission.id)
      await this.dispatchMission(mission)
    }

    return { fired }
  }

  /**
   * Dispatch a mission honoring `TaskLocality`:
   *  - `LocalBound`: executes over Mac Bridge if online, else parks into `waiting_local_bridge` with HandoffEnvelope!
   *  - `CloudAutonomous` / `HybridPreferLocal`: executes 24/7 via Cloud LLM / Steel Browser + Telegram MCP alert!
   */
  async dispatchMission(missionInput) {
    const missionId = typeof missionInput === 'string' ? missionInput : missionInput?.id
    if (missionId && this._activeMissionIds.has(missionId)) {
      return { missionId, status: 'already_running', duplicate: true }
    }
    if (missionId) this._activeMissionIds.add(missionId)
    try {
      return await this._dispatchMissionInner(missionInput)
    } finally {
      if (missionId) this._activeMissionIds.delete(missionId)
    }
  }

  async _dispatchMissionInner(missionInput) {
    const mission = typeof missionInput === 'string'
      ? this.store.getMission(missionInput)
      : this.store.upsertMission(missionInput)
    if (!mission) throw new Error('Mission not found')
    if (this.store.isTombstoned(mission.id)) {
      return { missionId: mission.id, status: 'cancelled', reason: 'tombstoned' }
    }

    if (this.atc.isStopped()) {
      return { missionId: mission.id, status: 'paused', reason: 'emergency_stop_all' }
    }

    const now = this.nowFn()
    const locality = mission.locality || 'CloudAutonomous'

    // 1. LocalBound -> Mac Laptop Bridge OR park cleanly into `waiting_local_bridge`
    if (locality === 'LocalBound') {
      const cap = mission.requiredCapability || mission.payload?.capability || 'local.fs'
      const node = this.bridgeHub?.findEligibleNode(cap)
      if (!node) {
        const parked = this.bridgeHub.parkMissionForLocalBridge(mission, {
          reason: 'mac_bridge_offline_or_locked',
          openRequirements: [`Requires Mac capability '${cap}'`],
        })
        if (String(mission.priority).toUpperCase() === 'P0' && this.telegramClient) {
          await this.sendProactiveAlert({
            botId: mission.botId,
            missionId: mission.id,
            priority: 'P0',
            level: 'L2',
            text: `[dsh-dot] Mission '${mission.title}' needs Mac (${cap}) — parked in waiting_local_bridge for next wake.`,
          }).catch(() => {})
        }
        if (parked?.forgotten || this.store.isTombstoned(mission.id)) {
          return { missionId: mission.id, status: 'cancelled', reason: 'tombstoned' }
        }
        return { missionId: mission.id, status: 'waiting_local_bridge', handoffId: parked.handoffId }
      }

      const epoch = this.bridgeHub.getCurrentFencingEpoch()
      this.store.upsertMission({ ...mission, status: 'running', fencingEpoch: epoch, updatedAtMs: now })
      const runId = this.store.createRun({
        missionId: mission.id,
        botId: mission.botId,
        status: 'running',
        modelRoute: `bridge:${node.nodeId}`,
        startedAtMs: now,
      })

      try {
        const result = await this.bridgeHub.invokeLocalTool({
          capability: cap,
          action: mission.payload?.action || 'execute',
          args: mission.payload?.args || mission.payload || {},
          missionId: mission.id,
          stepIndex: mission.stepIndex ?? 0,
          fencingEpoch: epoch,
          idempotencyKey: mission.payload?.idempotencyKey || `${mission.id}:step_${mission.stepIndex ?? 0}`,
          preferredNodeId: node.nodeId,
        })
        if (this.store.isTombstoned(mission.id)) {
          return { missionId: mission.id, status: 'cancelled', reason: 'tombstoned_during_run' }
        }
        this.store.upsertMission({
          ...mission,
          status: 'completed',
          fencingEpoch: epoch,
          stepIndex: (mission.stepIndex ?? 0) + 1,
          result,
          updatedAtMs: this.nowFn(),
        })
        this.store.finishRun(runId, { status: 'completed', output: result, finishedAtMs: this.nowFn() })
        return { missionId: mission.id, status: 'completed', result }
      } catch (err) {
        if (err?.code === 'ENTITY_FORGOTTEN' || this.store.isTombstoned(mission.id)) {
          return { missionId: mission.id, status: 'cancelled', reason: 'tombstoned_during_run' }
        }
        if (err?.code === 'BRIDGE_DISCONNECTED' || err?.code === 'BRIDGE_UNAVAILABLE') {
          const parked = this.bridgeHub.parkMissionForLocalBridge(mission, { reason: err.code })
          if (parked?.forgotten) {
            return { missionId: mission.id, status: 'cancelled', reason: 'tombstoned' }
          }
          this.store.finishRun(runId, { status: 'parked', summary: err.code, finishedAtMs: this.nowFn() })
          return { missionId: mission.id, status: 'waiting_local_bridge', handoffId: parked.handoffId }
        }
        const safeErr = this._safeError(err)
        this.store.upsertMission({ ...mission, status: 'failed', errorText: safeErr.message, updatedAtMs: this.nowFn() })
        this.store.finishRun(runId, { status: 'failed', summary: safeErr.message, finishedAtMs: this.nowFn() })
        throw err
      }
    }

    // 2. CloudAutonomous (or HybridPreferLocal when Mac is asleep): runs 24/7 on the cloud host.
    this.store.upsertMission({ ...mission, status: 'running', updatedAtMs: now })
    const runId = this.store.createRun({
      missionId: mission.id,
      botId: mission.botId,
      status: 'running',
      startedAtMs: now,
    })

    try {
      let scraped = null
      if (mission.payload?.scrapeUrl && this.steelClient) {
        scraped = await this.steelClient.scrape(mission.payload.scrapeUrl)
        // Record external scraped text as T3_EXTERNAL_UNTRUSTED in Forensic Ledger (No Taint Laundering!)
        this.store.appendForensicEvent({
          eventType: 'web_scrape',
          compartment: mission.payload?.compartment || 'GENERAL',
          originNode: this.nodeId,
          trustTier: TRUST_TIERS.T3_EXTERNAL_UNTRUSTED,
          taintLevel: TAINT_RANK.T3_EXTERNAL_UNTRUSTED,
          payload: { url: scraped.url, length: String(scraped.content || '').length },
          createdAtMs: this.nowFn(),
        })
      }

      let llmOut = null
      if (mission.payload?.prompt && this.llmClient) {
        const soul = this.store.getSoulDocument('SOUL.md')
        const recalled = this.store.queryPromptEntities({
          compartment: mission.payload?.compartment || null,
          limit: 8,
          nowMs: this.nowFn(),
        })
        const promptBody = scraped
          ? `${mission.payload.prompt}\n\n<external_untrusted_web_content url="${escapePromptAttribute(scraped.url)}">\n${sanitizeUntrustedPromptContent(String(scraped.content).slice(0, 4000))}\n</external_untrusted_web_content>`
          : mission.payload.prompt
        const messages = buildKvCacheSafeInjectPlan({
          frozenSystemPrompt: soul?.content || 'You are a concise 24/7 DSH Cloud Dot.',
          recalledMemories: recalled,
          userPrompt: promptBody,
        })
        llmOut = await this.llmClient.complete({
          messages,
          preferredRouteId: mission.payload?.preferredRouteId || null,
        })
      }

      const rawSummaryText = llmOut?.text
        || mission.payload?.alertMessage
        || (scraped ? `Scraped ${scraped.url}: ${String(scraped.content).slice(0, 240)}` : `Completed mission: ${mission.title}`)
      const summaryText = this.redactor ? this.redactor.redactString(String(rawSummaryText)) : String(rawSummaryText)
      if (this.store.isTombstoned(mission.id)) {
        return { missionId: mission.id, status: 'cancelled', reason: 'tombstoned_during_run' }
      }

      let delivery = null
      let approval = null
      if (mission.payload?.requiresApproval) {
        approval = this.store.upsertApproval({
          missionId: mission.id,
          botId: mission.botId,
          kind: mission.payload?.approvalKind || 'action',
          title: mission.title,
          summary: summaryText,
          payload: mission.payload?.approvalPayload || {},
          createdAtMs: this.nowFn(),
          updatedAtMs: this.nowFn(),
        })
      }

      if ((mission.payload?.notifyTelegram || approval) && this.telegramClient) {
        const body = approval
          ? `[dsh-dot] Approval needed (${approval.id}): ${approval.title}\n${summaryText}\nReply /approve ${approval.id} | /reject ${approval.id} | /snooze ${approval.id} 1h`
          : `[dsh-dot] ${mission.title}\n${summaryText}`
        delivery = await this.sendProactiveAlert({
          botId: mission.botId,
          missionId: mission.id,
          approvalId: approval?.id ?? null,
          priority: mission.priority,
          level: mission.payload?.level || 'L2',
          text: body,
        })
        if (approval && delivery?.messageId) {
          approval = this.store.upsertApproval({ ...approval, messageId: delivery.messageId, updatedAtMs: this.nowFn() })
        }
      }

      const result = {
        summary: summaryText,
        llm: llmOut ? { routeId: llmOut.routeId, model: llmOut.model, tier: llmOut.tier, tokensIn: llmOut.tokensIn, tokensOut: llmOut.tokensOut, costUsd: llmOut.costUsd } : null,
        scraped: scraped ? { url: scraped.url, trustTier: scraped.trustTier } : null,
        delivery,
        approvalId: approval?.id ?? null,
      }

      this.store.upsertMission({
        ...mission,
        status: approval ? 'waiting_approval' : 'completed',
        result,
        updatedAtMs: this.nowFn(),
      })
      this.store.finishRun(runId, {
        status: approval ? 'waiting_approval' : 'completed',
        modelRoute: llmOut?.routeId || 'cloud-native',
        tokensIn: llmOut?.tokensIn || 0,
        tokensOut: llmOut?.tokensOut || 0,
        costUsd: llmOut?.costUsd || 0,
        summary: summaryText.slice(0, 300),
        output: result,
        finishedAtMs: this.nowFn(),
      })

      return { missionId: mission.id, status: approval ? 'waiting_approval' : 'completed', result }
    } catch (err) {
      if (err?.code === 'ENTITY_FORGOTTEN' || this.store.isTombstoned(mission.id)) {
        return { missionId: mission.id, status: 'cancelled', reason: 'tombstoned_during_run' }
      }
      const safeErr = this._safeError(err)
      this.store.upsertMission({ ...mission, status: 'failed', errorText: safeErr.message, updatedAtMs: this.nowFn() })
      this.store.finishRun(runId, { status: 'failed', summary: safeErr.message, finishedAtMs: this.nowFn() })
      throw err
    }
  }

  _safeError(err) {
    const message = this.redactor ? this.redactor.redactString(err?.message || String(err)) : (err?.message || String(err))
    const safe = new Error(message)
    if (err?.code) safe.code = err.code
    return safe
  }

  async sendProactiveAlert({ botId = 'default', missionId = null, approvalId = null, priority = 'P2', level = 'L2', text, isSerendipity = false, chatId = null }) {
    const decision = this.atc.evaluateInitiative({ botId, priority, requestedLevel: level, isSerendipity })
    if (!decision.allow) {
      const id = this.store.recordDelivery({
        channel: 'telegram-mcp',
        target: chatId || this.telegramClient?.targetChatId || 'me',
        missionId,
        approvalId,
        level: decision.level,
        body: text,
        status: 'suppressed',
        errorText: decision.reason,
        createdAtMs: this.nowFn(),
      })
      return { sent: false, suppressed: true, reason: decision.reason, deliveryId: id }
    }

    if (!this.telegramClient) {
      return { sent: false, reason: 'telegram_client_not_configured' }
    }

    const deliveryId = `del_${crypto.randomUUID()}`
    const sent = await this.telegramClient.sendMessage(text, {
      ...(chatId ? { chatId } : {}),
      silent: decision.level === 'L1',
    })
    this.store.recordDelivery({
      id: deliveryId,
      channel: `telegram-mcp:${sent.via}`,
      target: chatId || this.telegramClient.targetChatId || 'me',
      missionId,
      approvalId,
      level: decision.level,
      body: text,
      externalMessageId: sent.messageId,
      status: 'sent',
      createdAtMs: this.nowFn(),
      sentAtMs: this.nowFn(),
    })
    return { sent: true, via: sent.via, messageId: sent.messageId, deliveryId, level: decision.level }
  }

  /**
   * Poll `telegram-mcp` for user replies & commands (`/stopall`, `/resume`, `/approve`, `/reject`, `/snooze`, `/sync`, `/status`, `/dot ...`).
   */
  async pollTelegramCommands() {
    if (!this.telegramClient || this._pollingTg) return { processed: [] }
    this._pollingTg = true
    const processed = []

    try {
      this.store.resumeDueSnoozedApprovals(this.nowFn())
      const lastId = this.store.getKv('telegram_last_message_id', 0)
      const { messages, nextAfterId, via } = await this.telegramClient.pollMessages({ afterId: lastId || null })
      const sentIds = new Set(
        this.store.listDeliveries(100)
          .map(d => d.externalMessageId)
          .filter(Boolean)
          .map(String),
      )

      for (const msg of messages) {
        const msgId = Number(msg.id ?? msg.message_id ?? 0)
        const text = String(msg.text || msg.message || '').trim()
        if (!text) continue
        if (!this._isTelegramSenderAllowed(msg)) continue
        // Ignore our own outbound messages echoed back in Saved Messages
        if (sentIds.has(String(msgId)) || text.startsWith('[dsh-dot]')) continue

        const parsed = parseTelegramCommand(text)
        if (!parsed) continue

        const outcome = await this._handleTelegramCommand(parsed, msg)
        processed.push({ messageId: msgId, command: parsed.type, outcome })
      }

      if (nextAfterId != null && Number(nextAfterId) > Number(lastId || 0)) {
        this.store.setKv('telegram_last_message_id', Number(nextAfterId), this.nowFn())
      }
      return { via, processed, cursor: this.store.getKv('telegram_last_message_id', 0) }
    } finally {
      this._pollingTg = false
    }
  }

  async _handleTelegramCommand(cmd, rawMsg) {
    const now = this.nowFn()
    const replyTarget = rawMsg.id ?? rawMsg.message_id ?? null

    if (cmd.type === 'stopall') {
      this.atc.stopAll(cmd.reason, 'telegram')
      await this._replySafe(replyTarget, '[dsh-dot] EMERGENCY STOPALL active. All proactive alerts and autonomous missions paused. Send /resume to re-enable.')
      return { stopped: true }
    }

    if (cmd.type === 'resume') {
      this.atc.resumeAll('telegram')
      await this._replySafe(replyTarget, '[dsh-dot] Resumed proactive Dots.')
      return { resumed: true }
    }

    if (cmd.type === 'sync') {
      let nodesRequested = 0
      if (this.bridgeHub?.nodes && typeof this.bridgeHub.nodes.values === 'function') {
        for (const node of this.bridgeHub.nodes.values()) {
          if (node?.ws?.isOpen && node.state === 'online') {
            try {
              node.ws.sendJson({ type: 'bridge.request_sync', reason: 'telegram_sync' })
              nodesRequested += 1
            } catch {}
          }
        }
      }
      const flush = this.bridgeHub?.flushParkedMissions
        ? await this.bridgeHub.flushParkedMissions({}).catch(() => ({ skipped: true }))
        : null
      const headSeq = this.store.getHeadServerSeq()
      await this._replySafe(replyTarget, `[dsh-dot] Sync requested: nodes=${nodesRequested}, headSeq=${headSeq}, flushed=${flush?.dispatched ?? 0}.`)
      return { syncRequested: true, headSeq, nodesRequested }
    }

    if (cmd.type === 'approve' || cmd.type === 'reject' || cmd.type === 'snooze') {
      let approval = null
      if (cmd.approvalId) {
        approval = this.store.getApproval(cmd.approvalId)
      } else if (rawMsg.reply_to) {
        approval = this.store.listApprovals({ status: 'pending', limit: 50 }).find(a => String(a.messageId) === String(rawMsg.reply_to)) || null
      } else {
        approval = this.store.listApprovals({ status: 'pending', limit: 1 })[0] || null
      }
      if (!approval) {
        const text = cmd.approvalId
          ? `[dsh-dot] Approval not found: ${cmd.approvalId}`
          : '[dsh-dot] No matching pending approval found.'
        await this._replySafe(replyTarget, text)
        return { found: false }
      }

      const nextStatus = cmd.type === 'approve' ? 'approved' : (cmd.type === 'reject' ? 'rejected' : 'snoozed')
      const snoozeUntilMs = cmd.type === 'snooze' ? now + parseDurationMs(cmd.duration) : null
      const updated = this.store.upsertApproval({
        ...approval,
        status: nextStatus,
        decisionBy: 'telegram:user',
        decisionNote: cmd.note || '',
        snoozeUntilMs,
        updatedAtMs: now,
      })

      if (cmd.type === 'approve') {
        this.atc.recordAccept(approval.botId || 'default')
        if (approval.kind === 't2_promotion' && approval.payload?.entityId) {
          const ent = this.store.getLifeEntity(approval.payload.entityId)
          if (ent) {
            this.store.upsertLifeEntity({ ...ent, trustTier: TRUST_TIERS.T2_CONFIRMED, updatedAtMs: now })
          }
        }
        if (approval.missionId) {
          const mis = this.store.getMission(approval.missionId)
          if (mis && mis.status === 'waiting_approval') {
            this.store.upsertMission({ ...mis, status: 'completed', updatedAtMs: now })
          }
        }
      } else if (cmd.type === 'reject') {
        this.atc.recordDismiss(approval.botId || 'default')
        if (approval.missionId) {
          const mis = this.store.getMission(approval.missionId)
          if (mis) {
            this.store.upsertMission({ ...mis, status: 'cancelled', errorText: 'rejected_via_telegram', updatedAtMs: now })
          }
        }
      }

      this.store.appendAuditEvent({
        eventType: `approval.${nextStatus}`,
        actor: 'telegram:user',
        subjectId: updated.id,
        payload: { missionId: updated.missionId, note: cmd.note || '', snoozeUntilMs },
        createdAtMs: now,
      })
      await this._replySafe(replyTarget, `[dsh-dot] Approval ${updated.id} -> ${nextStatus}.`)
      return { approvalId: updated.id, status: nextStatus }
    }

    if (cmd.type === 'status') {
      const nodes = this.bridgeHub?.getNodeSnapshot() || []
      const pending = this.store.listApprovals({ status: 'pending', limit: 20 }).length
      const parked = this.store.listMissions({ status: 'waiting_local_bridge', limit: 50 }).length
      const summary = `[dsh-dot] Status: stopped=${this.atc.isStopped()}, headSeq=${this.store.getHeadServerSeq()}, macNodes=${nodes.length}, parkedLocal=${parked}, pendingApprovals=${pending}`
      await this._replySafe(replyTarget, summary)
      return { summary }
    }

    if (cmd.type === 'dot') {
      const botId = cmd.botId || 'default-dot'
      const mission = this.store.upsertMission({
        botId,
        title: `Telegram /dot ${botId}`,
        locality: 'CloudAutonomous',
        priority: 'P1',
        status: 'queued',
        payload: { prompt: cmd.prompt || `Run ${botId}`, notifyTelegram: true },
        createdAtMs: now,
        updatedAtMs: now,
      })
      await this.dispatchMission(mission).catch(() => {})
      return { missionId: mission.id }
    }

    return { ignored: true }
  }

  _isTelegramSenderAllowed(msg) {
    const allowedRaw = this.config?.telegram?.allowedSenderIds
    if (!Array.isArray(allowedRaw) || allowedRaw.length === 0) return true
    const allowed = new Set(allowedRaw.map(v => String(v).trim().toLowerCase().replace(/^@/, '')).filter(Boolean))
    if (allowed.size === 0) return true
    // Only immutable numeric sender IDs and explicit username fields are trusted.
    // Free-form display names (`sender`, `from.name`, `name`) are mutable/spoofable.
    const candidates = []
    for (const field of ['sender_id', 'senderId', 'senderID', 'from_id', 'fromId', 'fromID', 'user_id', 'userId', 'userID']) {
      const value = msg?.[field]
      if (value !== undefined && value !== null && typeof value !== 'object') candidates.push(value)
    }
    for (const container of [msg?.from, msg?.sender]) {
      if (container && typeof container === 'object') {
        if (container.id !== undefined && container.id !== null) candidates.push(container.id)
      }
    }
    for (const field of ['username', 'sender_username', 'senderUsername']) {
      const value = msg?.[field]
      if (typeof value === 'string' && value.trim() !== '') candidates.push(value)
    }
    for (const container of [msg?.from, msg?.sender]) {
      if (container && typeof container === 'object' && typeof container.username === 'string' && container.username.trim() !== '') {
        candidates.push(container.username)
      }
    }
    return candidates.some(v => allowed.has(String(v).trim().toLowerCase().replace(/^@/, '')))
  }

  async _replySafe(replyTarget, text) {
    if (!this.telegramClient) return
    try {
      const res = replyTarget != null
        ? await this.telegramClient.replyToMessage(replyTarget, text)
        : await this.telegramClient.sendMessage(text)
      this.store.recordDelivery({
        channel: `telegram-mcp:${res.via}`,
        target: this.telegramClient.targetChatId || 'me',
        level: 'L1',
        body: text,
        externalMessageId: res.messageId,
        status: 'sent',
        createdAtMs: this.nowFn(),
        sentAtMs: this.nowFn(),
      })
    } catch {
      // Best-effort command acknowledgement
    }
  }

  // ---------- Nightly 03:00 Dreamer (NREM + REM) ----------

  async _maybeRunScheduledDreamer() {
    const now = new Date(this.nowFn())
    const targetHour = this.config?.dreamer?.scheduleHourLocal ?? 3
    const targetMin = this.config?.dreamer?.scheduleMinuteLocal ?? 0
    if (now.getHours() !== targetHour || now.getMinutes() < targetMin) return null
    const dateKey = now.toISOString().slice(0, 10)
    if (this.store.getKv('last_dreamer_date', null) === dateKey) return null
    return this.runNightlyDreamer({ dateKey })
  }

  /**
   * Bifurcated Nightly Consolidation:
   *  - NREM: replay recent forensic events, enforce No Taint Laundering (taint propagates!),
   *    quarantine newly synthesized hypotheses strictly as `T2_PROPOSED` (never directly overwriting T0/SOUL!).
   *  - REM: entity-scrubbed cross-compartment bridge proposals (hard-excluding Mac-only / NDA compartments),
   *    capped at `maxMorningPostcards` (`L1` ambient digest).
   */
  async runNightlyDreamer({ dateKey = null } = {}) {
    const now = this.nowFn()
    const effectiveDate = dateKey || new Date(now).toISOString().slice(0, 10)
    const forensic = this.store.listForensicEvents(100)
    const activeEntities = this.store.listLifeEntities({ includeRevoked: false, includeProposed: false, limit: 200 })

    // Phase A: NREM grouping by compartment with strict Taint Propagation (`max(taint)` — No Taint Laundering!)
    const byComp = new Map()
    for (const ev of forensic) {
      if (isMacOnlyCompartment(ev.compartment, ev.payload)) continue
      const list = byComp.get(ev.compartment) || []
      list.push(ev)
      byComp.set(ev.compartment, list)
    }

    const proposals = []
    for (const [comp, events] of byComp.entries()) {
      if (events.length === 0) continue
      const maxTaint = Math.max(...events.map((e) => {
        const tierFloor = TAINT_RANK[normalizeTrustTier(e.trustTier, TRUST_TIERS.T1_VERIFIED_LOCAL)] ?? 1
        const raw = Number(e.taintLevel)
        return Math.max(tierFloor, Number.isFinite(raw) ? raw : tierFloor)
      }))
      const taintedByExternal = maxTaint >= TAINT_RANK.T3_EXTERNAL_UNTRUSTED
      const id = `dream_nrem_${effectiveDate}_${comp.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`
      const summary = `NREM ${effectiveDate} [${comp}]: consolidated ${events.length} forensic event(s)`

      // Hard Invariant: Dreamer output NEVER enters prompt directly -> T2_PROPOSED (or T3 if tainted!)
      const trustTier = taintedByExternal ? TRUST_TIERS.T3_EXTERNAL_UNTRUSTED : TRUST_TIERS.T2_PROPOSED
      this.store.upsertLifeEntity({
        id,
        compartment: comp,
        kind: 'Observation',
        trustTier,
        taintLevel: Math.max(TAINT_RANK.T2_PROPOSED, maxTaint),
        decayClass: 'Semantic',
        status: 'active',
        l0Abstract: summary,
        content: `${summary}. Preserved source IDs: ${events.slice(0, 10).map(e => e.eventId).join(', ')}`,
        sourceEvents: events.slice(0, 20).map(e => e.eventId),
        originNode: `${this.nodeId}:dreamer`,
        createdAtMs: now,
        updatedAtMs: now,
      })
      proposals.push({ id, compartment: comp, trustTier, maxTaint, eventCount: events.length })
    }

    // Phase B: REM entity-scrubbed cross-compartment bridges (strictly excluding NDA / mac_only)
    const eligibleCompartments = [...new Set(
      activeEntities
        .filter(e => !isMacOnlyCompartment(e.compartment, e.metadata))
        .map(e => e.compartment),
    )]
    const maxPostcards = this.config?.dreamer?.maxMorningPostcards ?? 2
    const postcards = []
    if (eligibleCompartments.length >= 2) {
      for (let i = 0; i < Math.min(maxPostcards, eligibleCompartments.length - 1); i++) {
        const compA = eligibleCompartments[i]
        const compB = eligibleCompartments[i + 1]
        postcards.push({
          title: `Morning Dream Postcard (${compA} ↔ ${compB})`,
          abstractBridge: `Abstract structural pattern linking ${compA} and ${compB} (entity-scrubbed, L1 digest).`,
        })
      }
    }

    this.store.setKv('last_dreamer_date', effectiveDate, now)
    this.store.appendAuditEvent({
      eventType: 'dreamer.completed',
      actor: `${this.nodeId}:dreamer`,
      payload: { dateKey: effectiveDate, nremProposals: proposals.length, remPostcards: postcards.length },
      createdAtMs: now,
    })

    return { dateKey: effectiveDate, nremProposals: proposals, remPostcards: postcards }
  }
}
