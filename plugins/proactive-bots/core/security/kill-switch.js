/**
 * `<100ms` Global & Per-Bot Kill Switch (`KillSwitch`).
 *
 * On `triggerGlobal()`:
 *  1. Synchronously sets in-memory `globalPaused = true` and queues its settings write.
 *  2. Synchronously aborts EVERY registered `AbortController` across all active runs/swarms.
 *  3. Invokes EVERY actuator release hook (closes bot-owned Chrome tabs, disconnects Cloud CDP,
 *     releases macOS Computer Use Input Mutex + hides HUD).
 *  4. Pauses pending approval requests fail-closed (never auto-approving).
 *  5. Awaits persistence and appends `kill.global` to `AuditLedger`.
 */

import { KillSwitchError } from '../shared/errors.js';

export class KillSwitch {
  /**
   * @param {{ repository?: any, auditLedger?: any, policyGate?: any, eventBus?: any, clock?: () => Date }} options
   */
  constructor({ repository = null, auditLedger = null, policyGate = null, eventBus = null, clock = () => new Date() } = {}) {
    this.repository = repository;
    this.auditLedger = auditLedger;
    this.policyGate = policyGate;
    this.eventBus = eventBus;
    this.clock = clock;

    this.globalPaused = false;
    this.pausedBots = new Set();
    this._controllers = new Map(); // runId -> { botId, controller }
    this._actuatorReleases = new Map(); // id -> { botId, releaseFn }
  }

  isGlobalPaused() {
    return this.globalPaused;
  }

  isBotPaused(botId) {
    return this.globalPaused || this.pausedBots.has(botId);
  }

  assertCanRun(botId) {
    if (this.globalPaused) {
      throw new KillSwitchError('Global kill switch is active — all proactive bots are paused', { scope: 'global' });
    }
    if (botId && this.pausedBots.has(botId)) {
      throw new KillSwitchError(`Bot "${botId}" is paused by kill switch`, { scope: 'bot', botId });
    }
  }

  registerRunController(runId, botId, controller = new AbortController()) {
    if (this.isBotPaused(botId)) {
      controller.abort(new KillSwitchError('Kill switch active'));
    }
    this._controllers.set(runId, { botId, controller });
    return () => {
      this._controllers.delete(runId);
    };
  }

  registerActuatorRelease(id, releaseFn, { botId = null } = {}) {
    this._actuatorReleases.set(id, { botId, releaseFn });
    return () => {
      this._actuatorReleases.delete(id);
    };
  }

  async hydrateFromStorage() {
    if (!this.repository) {
      return { globalPaused: this.globalPaused, pausedBots: [...this.pausedBots] };
    }
    const settings = await this.repository.getSettings?.();
    this.globalPaused = Boolean(settings?.globalPaused);
    this.pausedBots.clear();
    const bots = await this.repository.listBots?.({ includeArchived: true });
    if (Array.isArray(bots)) {
      for (const bot of bots) {
        if (bot?.status === 'paused' && bot.id) {
          this.pausedBots.add(bot.id);
        }
      }
    }
    return { globalPaused: this.globalPaused, pausedBots: [...this.pausedBots] };
  }

  /**
   * Abort all active run controllers immediately without toggling globalPaused.
   */
  abortAllRuns({ reason = 'All active runs aborted' } = {}) {
    const aborted = [];
    for (const [runId, entry] of this._controllers.entries()) {
      try {
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(new KillSwitchError(reason));
        }
        aborted.push(runId);
      } catch {
        // never stop abort fan-out
      }
    }
    this._controllers.clear();
    return { ok: true, abortedRuns: aborted };
  }

  /**
   * Abort active run(s) for a bot (or a specific runId) WITHOUT pausing the bot itself.
   */
  abortBotRuns(botId, { runId = null, reason = 'Cancelled by user' } = {}) {
    const aborted = [];
    for (const [id, entry] of [...this._controllers.entries()]) {
      if (entry.botId === botId && (runId == null || id === runId)) {
        try {
          if (!entry.controller.signal.aborted) {
            entry.controller.abort(new Error(reason));
          }
          aborted.push(id);
        } catch {}
        this._controllers.delete(id);
      }
    }
    return { ok: true, abortedRuns: aborted };
  }

  async _persistGlobal(globalPaused) {
    // Both repositories enqueue synchronously. A failed storage call must
    // never interrupt the synchronous controller and actuator fan-out.
    try { await this.repository?.saveSettings({ globalPaused }); } catch {}
  }

  async triggerGlobal({ reason = 'User activated global kill switch', actor = 'user' } = {}) {
    const startNs = process.hrtime.bigint();

    // 1. Queue in command order, before a release hook or await can let
    // resumeGlobal() overtake this pause.
    this.globalPaused = true;
    const persisted = this._persistGlobal(true);

    // 2. Abort all active controllers synchronously
    const abortedRuns = [];
    for (const [runId, entry] of this._controllers.entries()) {
      try {
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(new KillSwitchError(reason));
        }
        abortedRuns.push(runId);
      } catch {
        // never stop abort fan-out
      }
    }
    this._controllers.clear();

    // 3. Release all actuators concurrently
    const releasePromises = [];
    const releasedActuators = [];
    for (const [id, entry] of this._actuatorReleases.entries()) {
      releasedActuators.push(id);
      try {
        const res = entry.releaseFn?.(reason);
        if (res && typeof res.then === 'function') releasePromises.push(res);
      } catch {
        // ignore individual release errors
      }
    }
    await Promise.allSettled(releasePromises);

    // 4. Pause pending approvals fail-closed
    const pausedApprovals = this.policyGate
      ? await this.policyGate.pausePendingApprovals({ reason }).catch(() => 0)
      : 0;

    // 5. Await the original write and append the audit event
    await persisted;
    if (this.auditLedger) {
      await this.auditLedger.append({
        actor: 'kill_switch',
        botId: 'fleet',
        actionType: 'kill.global',
        riskTier: 'L4',
        tainted: false,
        policyDecision: 'aborted',
        redactedSummary: `Global Kill Switch triggered by ${actor}: ${reason} (abortedRuns=${abortedRuns.length}, releasedActuators=${releasedActuators.length})`,
      });
    }

    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    const payload = {
      globalPaused: true,
      elapsedMs: Number(elapsedMs.toFixed(3)),
      abortedRuns,
      releasedActuators,
      pausedApprovals,
      reason,
      timestamp: this.clock().toISOString(),
    };
    this.eventBus?.publish?.('kill_switch/global', payload);
    return payload;
  }

  async triggerBot(botId, { reason = 'User paused bot', actor = 'user' } = {}) {
    const startNs = process.hrtime.bigint();
    this.pausedBots.add(botId);

    const abortedRuns = [];
    for (const [runId, entry] of [...this._controllers.entries()]) {
      if (entry.botId === botId) {
        try {
          if (!entry.controller.signal.aborted) {
            entry.controller.abort(new KillSwitchError(reason));
          }
          abortedRuns.push(runId);
        } catch {}
        this._controllers.delete(runId);
      }
    }

    const releasePromises = [];
    const releasedActuators = [];
    for (const [id, entry] of this._actuatorReleases.entries()) {
      if (entry.botId === botId) {
        releasedActuators.push(id);
        try {
          const res = entry.releaseFn?.(reason);
          if (res && typeof res.then === 'function') releasePromises.push(res);
        } catch {}
      }
    }
    await Promise.allSettled(releasePromises);

    if (this.repository) {
      if (typeof this.repository.patchBot === 'function') {
        await this.repository.patchBot(botId, (b) => (b.status === 'active' ? { ...b, status: 'paused' } : null)).catch(() => {});
      } else {
        const bot = await this.repository.getBot(botId);
        if (bot && bot.status === 'active') {
          await this.repository.saveBot({ ...bot, status: 'paused' }).catch(() => {});
        }
      }
    }
    if (this.auditLedger) {
      await this.auditLedger.append({
        actor: 'kill_switch',
        botId,
        actionType: 'kill.bot',
        riskTier: 'L2',
        tainted: false,
        policyDecision: 'aborted',
        redactedSummary: `Bot Kill Switch triggered for ${botId} by ${actor}: ${reason}`,
      });
    }

    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    const payload = {
      botId,
      paused: true,
      elapsedMs: Number(elapsedMs.toFixed(3)),
      abortedRuns,
      releasedActuators,
      reason,
    };
    this.eventBus?.publish?.('kill_switch/bot', payload);
    return payload;
  }

  async resumeGlobal({ actor = 'user' } = {}) {
    this.globalPaused = false;
    await this._persistGlobal(false);
    if (this.auditLedger) {
      await this.auditLedger.append({
        actor: 'user',
        botId: 'fleet',
        actionType: 'kill.global_resume',
        riskTier: 'L2',
        tainted: false,
        policyDecision: 'approved_by_user',
        redactedSummary: `Global Kill Switch resumed by ${actor}`,
      });
    }
    this.eventBus?.publish?.('kill_switch/resumed', { globalPaused: false });
    return { globalPaused: false };
  }

  async resumeBot(botId, { actor = 'user' } = {}) {
    this.pausedBots.delete(botId);
    if (this.repository) {
      if (typeof this.repository.patchBot === 'function') {
        await this.repository.patchBot(botId, (b) => (b.status === 'paused' ? { ...b, status: 'active' } : null)).catch(() => {});
      } else {
        const bot = await this.repository.getBot(botId);
        if (bot && bot.status === 'paused') {
          await this.repository.saveBot({ ...bot, status: 'active' }).catch(() => {});
        }
      }
    }
    if (this.auditLedger) {
      await this.auditLedger.append({
        actor: 'user',
        botId,
        actionType: 'kill.bot_resume',
        riskTier: 'L1',
        tainted: false,
        policyDecision: 'approved_by_user',
        redactedSummary: `Bot ${botId} resumed by ${actor}`,
      });
    }
    return { botId, paused: false };
  }
}
