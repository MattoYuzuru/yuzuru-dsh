/**
 * Shared System 1 / System 2 `HotBeliefState` (`Talker-Reasoner` architecture).
 *
 * Maintains a bounded, ACL/taint-preserving per-bot working belief cache updated
 * asynchronously when System 2 lanes commit and read with zero-DB-latency by System 1
 * (`SpeculativePrewarmer` / `DualBrainOrchestrator`).
 */

import { COMPARTMENT_RANK } from '../domain/defaults.js';

export class HotBeliefState {
  /**
   * @param {{ maxBots?: number, maxItemsPerBot?: number, ttlMs?: number, clock?: () => number }} [options]
   */
  constructor({
    maxBots = 64,
    maxItemsPerBot = 24,
    ttlMs = 30 * 60_000,
    clock = () => Date.now(),
  } = {}) {
    this.maxBots = Math.max(1, Number(maxBots) || 64);
    this.maxItemsPerBot = Math.max(1, Number(maxItemsPerBot) || 24);
    this.ttlMs = Math.max(1000, Number(ttlMs) || 30 * 60_000);
    this.clock = clock;
    this._byBot = new Map();
  }

  _evictIfNeeded() {
    while (this._byBot.size > this.maxBots) {
      const oldest = this._byBot.keys().next().value;
      this._byBot.delete(oldest);
    }
  }

  _isExpired(entry, nowMs) {
    return !entry || (nowMs - entry.updatedAtMs) > this.ttlMs;
  }

  get(botId) {
    if (!botId) return null;
    const entry = this._byBot.get(botId);
    const nowMs = this.clock();
    if (!entry || this._isExpired(entry, nowMs)) {
      if (entry) this._byBot.delete(botId);
      return null;
    }
    return {
      botId: entry.botId,
      revision: entry.revision,
      summary: entry.summary,
      activeGoal: entry.activeGoal,
      beliefs: entry.beliefs.map(b => ({ ...b })),
      tainted: entry.tainted,
      localOnly: entry.localOnly,
      compartment: entry.compartment,
      syncPolicy: entry.syncPolicy,
      updatedAt: new Date(entry.updatedAtMs).toISOString(),
      updatedAtMs: entry.updatedAtMs,
    };
  }

  update(botId, patch = {}) {
    if (!botId || typeof botId !== 'string') return null;
    const nowMs = this.clock();
    const prev = this._byBot.get(botId);
    const activePrev = prev && !this._isExpired(prev, nowMs) ? prev : null;

    const incomingBeliefs = Array.isArray(patch.beliefs)
      ? patch.beliefs
      : (Array.isArray(patch.facts) ? patch.facts : []);

    const baseCompartment = patch.compartment ?? activePrev?.compartment ?? 'INTERNAL';
    const baseSyncPolicy = (patch.syncPolicy === 'mac_only'
      || baseCompartment === 'CONFIDENTIAL_NDA'
      || baseCompartment === 'SECRET_NO_MEMORY'
      || activePrev?.syncPolicy === 'mac_only')
      ? 'mac_only'
      : 'cloud_mirror';

    const byKey = new Map();
    for (const b of activePrev?.beliefs ?? []) {
      if (b?.key) byKey.set(b.key, b);
    }
    for (const raw of incomingBeliefs) {
      if (!raw || typeof raw !== 'object') continue;
      const text = String(raw.text ?? raw.summary ?? raw.content ?? '').trim();
      if (!text) continue;
      const comp = raw.compartment ?? baseCompartment;
      if (comp === 'SECRET_NO_MEMORY') continue;
      const syncPolicy = (raw.syncPolicy === 'mac_only' || comp === 'CONFIDENTIAL_NDA') ? 'mac_only' : (raw.syncPolicy ?? baseSyncPolicy);
      const trustTier = raw.trustTier ?? patch.trustTier ?? 'T1_VERIFIED_LOCAL';
      const tainted = Boolean(raw.tainted || patch.tainted || trustTier === 'T3_EXTERNAL_UNTRUSTED');
      const key = String(raw.key ?? raw.id ?? `${raw.relation ?? 'belief'}:${text.slice(0, 64)}`);
      byKey.delete(key);
      byKey.set(key, {
        key,
        text: text.slice(0, 400),
        relation: raw.relation ?? null,
        compartment: comp,
        syncPolicy,
        trustTier,
        tainted,
        sourceRunId: raw.sourceRunId ?? patch.sourceRunId ?? null,
        updatedAtMs: nowMs,
      });
    }

    const beliefs = [...byKey.values()].slice(-this.maxItemsPerBot);
    const anyTainted = Boolean(patch.tainted || activePrev?.tainted || beliefs.some(b => b.tainted));
    const highestComp = beliefs.reduce((maxComp, b) => {
      const r1 = COMPARTMENT_RANK[b.compartment] ?? 1;
      const r2 = COMPARTMENT_RANK[maxComp] ?? 1;
      return r1 > r2 ? b.compartment : maxComp;
    }, baseCompartment);
    const localOnly = baseSyncPolicy === 'mac_only'
      || highestComp === 'CONFIDENTIAL_NDA'
      || beliefs.some(b => b.syncPolicy === 'mac_only' || b.compartment === 'CONFIDENTIAL_NDA');

    const next = {
      botId,
      revision: (activePrev?.revision ?? 0) + 1,
      summary: patch.summary !== undefined ? String(patch.summary ?? '').slice(0, 1200) : (activePrev?.summary ?? ''),
      activeGoal: patch.activeGoal !== undefined ? (patch.activeGoal ? String(patch.activeGoal).slice(0, 400) : null) : (activePrev?.activeGoal ?? null),
      beliefs,
      tainted: anyTainted,
      localOnly,
      compartment: highestComp,
      syncPolicy: localOnly ? 'mac_only' : 'cloud_mirror',
      updatedAtMs: nowMs,
    };

    // Refresh insertion order for LRU eviction
    this._byBot.delete(botId);
    this._byBot.set(botId, next);
    this._evictIfNeeded();
    return this.get(botId);
  }

  commitSystem2Lane(botId, laneOutcome = {}) {
    return this.update(botId, {
      summary: laneOutcome.summary ?? laneOutcome.spokenAmendment ?? undefined,
      activeGoal: laneOutcome.activeGoal ?? undefined,
      beliefs: laneOutcome.beliefs ?? laneOutcome.facts ?? (
        laneOutcome.summary
          ? [{
              key: laneOutcome.laneId ?? laneOutcome.sourceRunId ?? `lane_${this.clock()}`,
              text: laneOutcome.summary,
              compartment: laneOutcome.compartment ?? 'INTERNAL',
              syncPolicy: laneOutcome.syncPolicy ?? 'cloud_mirror',
              trustTier: laneOutcome.trustTier ?? 'T1_VERIFIED_LOCAL',
              tainted: Boolean(laneOutcome.tainted),
              sourceRunId: laneOutcome.sourceRunId ?? null,
            }]
          : []
      ),
      compartment: laneOutcome.compartment,
      syncPolicy: laneOutcome.syncPolicy,
      trustTier: laneOutcome.trustTier,
      tainted: Boolean(laneOutcome.tainted),
      sourceRunId: laneOutcome.sourceRunId ?? null,
    });
  }

  getForRoute(botId, {
    isLocalRoute = false,
    allowedCompartments = ['PUBLIC', 'INTERNAL'],
    includeTainted = false,
  } = {}) {
    const state = this.get(botId);
    if (!state) return null;
    const compSet = new Set((allowedCompartments ?? []).filter(c => c !== 'SECRET_NO_MEMORY'));
    const beliefs = state.beliefs.filter((b) => {
      if (!includeTainted && (b.tainted || b.trustTier === 'T3_EXTERNAL_UNTRUSTED')) return false;
      if (!compSet.has(b.compartment)) return false;
      if (!isLocalRoute && (b.syncPolicy === 'mac_only' || b.compartment === 'CONFIDENTIAL_NDA')) return false;
      return true;
    });
    const summaryAllowed = (isLocalRoute || !state.localOnly)
      && (includeTainted || !state.tainted)
      && compSet.has(state.compartment);
    return {
      botId: state.botId,
      revision: state.revision,
      summary: summaryAllowed ? state.summary : '',
      activeGoal: summaryAllowed ? state.activeGoal : null,
      beliefs,
      updatedAt: state.updatedAt,
    };
  }

  clear(botId) {
    return this._byBot.delete(botId);
  }

  clearAll() {
    this._byBot.clear();
  }
}
