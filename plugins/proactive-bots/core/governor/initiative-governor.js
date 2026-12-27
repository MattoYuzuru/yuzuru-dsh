/**
 * Centralized ATC Initiative Governor for `@local/dsh-proactive-bots`.
 *
 * Implements:
 *  - Stage-0 zero-LLM preflight (`blocked_config`, kill switch, bot status, backoff,
 *    USD caps, delta fingerprint, quota reserve < 10%)
 *  - Composite `NetScore = Value - λ·COI` + calibrated `S = clamp01((w_u*U + w_i*I + w_n*N) * C * E_mult * D_fatigue)`
 *  - Centralized ATC Attention Token Bucket (12 pts/24h global, 3–4/bot, hourly caps, min spacing)
 *  - Timezone-aware Quiet Hours (`23:00–08:00`, I4 break-glass only)
 *  - State-Change-Aware Deduplication (6h exact `state_hash` suppresses; mutated `state_hash` bypasses!)
 *  - Dismiss Exponential Backoff (`24h * 2^(k-1)`) + auto-demote
 *  - 2-Speed EMA Feedback Loop (`fastEma` + `slowEma` + daily passive mean-reversion)
 *  - Pre-Delivery Re-Check right before pushing to any channel
 */

import { DEFAULT_FLEET_SETTINGS, DEFAULT_INITIATIVE_POLICY } from '../domain/defaults.js';
import { computeStateHash } from '../shared/hash.js';
import { computeAdaptiveInterval } from './scheduler.js';

function clamp(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function clamp01(v) {
  return clamp(v, 0, 1);
}

function parseHHMMToMinutes(hhmm, fallbackMinutes) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm ?? '').trim());
  if (!m) return fallbackMinutes;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * Determine whether `now` falls inside configured Quiet Hours in the target IANA timezone.
 */
export function isWithinQuietHours(quietHours, now = new Date()) {
  if (!quietHours || quietHours.enabled === false) return false;
  const tz = quietHours.timezone || 'UTC';
  let hour = now.getUTCHours();
  let minute = now.getUTCMinutes();
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const hPart = parts.find(p => p.type === 'hour')?.value;
    const mPart = parts.find(p => p.type === 'minute')?.value;
    if (hPart !== undefined && mPart !== undefined) {
      hour = Number(hPart) % 24;
      minute = Number(mPart) % 60;
    }
  } catch {
    // Fallback to UTC if timezone string is unsupported
  }

  const currentMin = hour * 60 + minute;
  const startMin = parseHHMMToMinutes(quietHours.startLocal, 23 * 60);
  const endMin = parseHHMMToMinutes(quietHours.endLocal, 8 * 60);

  if (startMin === endMin) return false;
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  // Overnight wrap (e.g. 23:00 -> 08:00)
  return currentMin >= startMin || currentMin < endMin;
}

/**
 * 2-Speed EMA Feedback Update (fast reacts quickly to user dismiss/act; slow stabilizes baseline).
 */
export function applyTwoSpeedEmaFeedback(engagementState = {}, reaction, { alphaFast = 0.35, alphaSlow = 0.08 } = {}) {
  const currentFast = clamp(engagementState.fastEma ?? engagementState.multiplier ?? 1.0, 0.40, 1.35);
  const currentSlow = clamp(engagementState.slowEma ?? engagementState.multiplier ?? 1.0, 0.40, 1.35);

  const targets = {
    acted: 1.35,
    opened: 1.15,
    snoozed: 0.78,
    dismissed: 0.45,
    less_like_this: 0.40,
    muted: 0.40,
    passive_daily_reversion: 1.0,
  };
  const target = targets[reaction];
  if (target === undefined) {
    return { ...engagementState };
  }

  let nextFast;
  let nextSlow;
  if (reaction === 'passive_daily_reversion') {
    nextFast = currentFast + (1.0 - currentFast) * 0.05;
    nextSlow = currentSlow + (1.0 - currentSlow) * 0.05;
  } else {
    nextFast = currentFast + alphaFast * (target - currentFast);
    nextSlow = currentSlow + alphaSlow * (target - currentSlow);
  }

  nextFast = Number(clamp(nextFast, 0.40, 1.35).toFixed(4));
  nextSlow = Number(clamp(nextSlow, 0.40, 1.35).toFixed(4));
  // Blend 65% fast + 35% slow so immediate signals adjust quickly without erasing history
  const multiplier = Number(clamp(0.65 * nextFast + 0.35 * nextSlow, 0.40, 1.35).toFixed(4));

  return {
    multiplier,
    fastEma: nextFast,
    slowEma: nextSlow,
    actedCount: (engagementState.actedCount ?? 0) + (reaction === 'acted' ? 1 : 0),
    dismissedCount: (engagementState.dismissedCount ?? 0) + (reaction === 'dismissed' || reaction === 'less_like_this' ? 1 : 0),
    snoozedCount: (engagementState.snoozedCount ?? 0) + (reaction === 'snoozed' ? 1 : 0),
    lastInteractionAt: new Date().toISOString(),
  };
}

/**
 * Compute exponential dismiss backoff duration: `baseCooldownMs * 2^(k - 1)` capped at 14 days.
 */
export function computeDismissBackoffMs(dismissCount, baseCooldownMs = 86_400_000) {
  const k = Math.max(1, Math.floor(Number(dismissCount) || 1));
  const maxMs = 14 * 86_400_000;
  return Math.min(maxMs, baseCooldownMs * (2 ** (k - 1)));
}

/**
 * Centralized ATC Attention Token Bucket & Signal State Tracker.
 */
export class FleetAttentionState {
  constructor({ settings = DEFAULT_FLEET_SETTINGS, clock = () => new Date() } = {}) {
    this.settings = { ...DEFAULT_FLEET_SETTINGS, ...settings };
    this.clock = clock;
    this.globalPaused = Boolean(this.settings.globalPaused);
    this.pingLog = []; // { botId, timestampMs, costPts, level }
    this.dedupeCache = new Map(); // `${botId}:${dedupeKey}` -> { stateHash, timestampMs }
    this.dismissedTopics = new Map(); // `${botId}:${topicKey}` -> { count, lastDismissedMs, cooldownUntilMs }
    this.recentTopics = new Map(); // `${botId}:${topicKey}` -> timestampMs[]
    this.botSpendUsd = new Map(); // botId -> usd today (kept synced to _activeDayKey)
    this.globalSpendUsd = 0; // usd today (kept synced to _activeDayKey)
    this._globalSpendByDay = new Map(); // YYYY-MM-DD -> usd
    this._botSpendByDay = new Map(); // `${YYYY-MM-DD}:${botId}` -> usd
    this._activeDayKey = this._dayKey(this.clock());
  }

  _dayKey(now = this.clock()) {
    const d = now instanceof Date ? now : (typeof now === 'number' ? new Date(now) : new Date(now));
    return (Number.isFinite(d.getTime()) ? d : new Date()).toISOString().slice(0, 10);
  }

  _syncCurrentDaySpend(dayKey) {
    if (this._activeDayKey !== dayKey) {
      this._activeDayKey = dayKey;
    }
    this.globalSpendUsd = this._globalSpendByDay.get(dayKey) ?? 0;
    this.botSpendUsd.clear();
    const prefix = `${dayKey}:`;
    for (const [k, v] of this._botSpendByDay.entries()) {
      if (k.startsWith(prefix)) {
        this.botSpendUsd.set(k.slice(prefix.length), v);
      }
    }
  }

  _pruneSpendDays(maxDays = 14) {
    const allDays = new Set([
      ...this._globalSpendByDay.keys(),
      ...[...this._botSpendByDay.keys()].map(k => k.slice(0, 10)),
    ]);
    const sorted = [...allDays].sort((a, b) => a.localeCompare(b));
    if (sorted.length <= maxDays) return;
    const drop = new Set(sorted.slice(0, sorted.length - maxDays));
    for (const d of drop) this._globalSpendByDay.delete(d);
    for (const k of [...this._botSpendByDay.keys()]) {
      if (drop.has(k.slice(0, 10))) this._botSpendByDay.delete(k);
    }
  }

  getGlobalSpendUsd(now = this.clock()) {
    const day = this._dayKey(now);
    if (day !== this._activeDayKey) this._syncCurrentDaySpend(day);
    return Math.max(this._globalSpendByDay.get(day) ?? 0, Number(this.globalSpendUsd) || 0);
  }

  getBotSpendUsd(botId, now = this.clock()) {
    const day = this._dayKey(now);
    if (day !== this._activeDayKey) this._syncCurrentDaySpend(day);
    return Math.max(this._botSpendByDay.get(`${day}:${botId}`) ?? 0, Number(this.botSpendUsd.get(botId)) || 0);
  }

  setDailySpend(dayKey, { globalUsd = undefined, botMap = undefined } = {}, now = this.clock()) {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(dayKey ?? '')) ? String(dayKey) : this._dayKey(now);
    if (globalUsd !== undefined) {
      this._globalSpendByDay.set(day, Math.max(0, Number(Number(globalUsd).toFixed(6)) || 0));
    }
    if (botMap && typeof botMap === 'object') {
      const entries = botMap instanceof Map ? botMap.entries() : Object.entries(botMap);
      for (const [botId, usd] of entries) {
        this._botSpendByDay.set(`${day}:${botId}`, Math.max(0, Number(Number(usd).toFixed(6)) || 0));
      }
    }
    this._pruneSpendDays(14);
    this._syncCurrentDaySpend(this._dayKey(now));
  }

  _pruneOld(nowMs) {
    const cutoff24h = nowMs - 86_400_000;
    this.pingLog = this.pingLog.filter(p => p.timestampMs >= cutoff24h);
  }

  /**
   * Prune expired dedupe keys, expired dismiss cooldowns, stale topic histories,
   * and roll over day-keyed spend counters so long-running daemons stay bounded.
   */
  prune(now = this.clock()) {
    const nowMs = now instanceof Date ? now.getTime() : (typeof now === 'number' ? now : Date.parse(now));
    if (!Number.isFinite(nowMs)) return;
    this._pruneOld(nowMs);
    this._pruneSpendDays(14);
    const day = this._dayKey(nowMs);
    if (day !== this._activeDayKey) {
      this._syncCurrentDaySpend(day);
    }

    const dedupeCutoff = nowMs - 604_800_000; // 7 days max
    for (const [k, entry] of this.dedupeCache.entries()) {
      if (!entry || entry.timestampMs < dedupeCutoff) {
        this.dedupeCache.delete(k);
      }
    }
    for (const [k, entry] of this.dismissedTopics.entries()) {
      if (!entry || nowMs >= entry.cooldownUntilMs) {
        this.dismissedTopics.delete(k);
      }
    }
    const topicCutoff = nowMs - 86_400_000;
    for (const [k, list] of this.recentTopics.entries()) {
      const next = Array.isArray(list) ? list.filter(t => t >= topicCutoff) : [];
      if (next.length === 0) this.recentTopics.delete(k);
      else if (next.length !== list.length) this.recentTopics.set(k, next);
    }
  }

  recordSpend(botId, usd, now = this.clock()) {
    const delta = Number(usd) || 0;
    if (!delta) return;
    const day = this._dayKey(now);
    const nextGlobal = Math.max(0, Number(((this._globalSpendByDay.get(day) ?? 0) + delta).toFixed(6)));
    this._globalSpendByDay.set(day, nextGlobal);
    if (botId) {
      const key = `${day}:${botId}`;
      const nextBot = Math.max(0, Number(((this._botSpendByDay.get(key) ?? 0) + delta).toFixed(6)));
      this._botSpendByDay.set(key, nextBot);
    }
    this._pruneSpendDays(14);
    this._syncCurrentDaySpend(day);
  }

  recordPing(botId, { level = 'I3', costPts = 1, now = this.clock(), receipt = null } = {}) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    this.prune(nowMs);
    this.pingLog.push({ botId, level, costPts, timestampMs: nowMs, ...(receipt ? { receipt } : {}) });
  }

  // Replay only recent attention costs. Calling recordPing with a historical
  // clock would roll the active spend day backwards across midnight.
  restoreReceipts(rows, now = this.clock()) {
    this.prune(now);
    for (const { botId, timestampMs, receipt, topic } of rows) {
      if (!receipt || this.pingLog.some(p => p.receipt === receipt)) continue;
      this.pingLog.push({ botId, timestampMs, receipt, level: 'I3', costPts: 1 });
      const key = `${botId}:${topic}`;
      this.recentTopics.set(key, [...(this.recentTopics.get(key) ?? []), timestampMs]);
    }
    this.pingLog.sort((a, b) => a.timestampMs - b.timestampMs);
  }

  forgetReceipts(rows) {
    const receipts = new Set(rows.map(r => r.receipt));
    const topics = new Set(rows.map(r => r.topic));
    this.pingLog = this.pingLog.filter(p => !receipts.has(p.receipt));
    for (const map of [this.dedupeCache, this.dismissedTopics, this.recentTopics]) {
      for (const key of map.keys()) if (topics.has(key.slice(key.lastIndexOf(':') + 1))) map.delete(key);
    }
  }

  recordDeliveryState(botId, dedupeKey, stateHash, topicKey = null, now = this.clock()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    this.prune(nowMs);
    if (dedupeKey) {
      this.dedupeCache.set(`${botId}:${dedupeKey}`, { stateHash: String(stateHash ?? ''), timestampMs: nowMs });
    }
    if (topicKey) {
      const key = `${botId}:${topicKey}`;
      const list = (this.recentTopics.get(key) ?? []).filter(t => t >= nowMs - 86_400_000);
      list.push(nowMs);
      this.recentTopics.set(key, list);
    }
  }

  recordDismissal(botId, topicKey, { baseCooldownMs = 86_400_000, now = this.clock() } = {}) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    const key = `${botId}:${topicKey}`;
    const prev = this.dismissedTopics.get(key);
    const count = (prev?.count ?? 0) + 1;
    const backoffMs = computeDismissBackoffMs(count, baseCooldownMs);
    const entry = { count, lastDismissedMs: nowMs, cooldownUntilMs: nowMs + backoffMs, backoffMs };
    this.dismissedTopics.set(key, entry);
    return entry;
  }

  getGlobalPointsUsed24h(now = this.clock()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    this._pruneOld(nowMs);
    return this.pingLog.reduce((sum, p) => sum + p.costPts, 0);
  }

  getGlobalPingsLastHour(now = this.clock()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    const cutoff = nowMs - 3_600_000;
    return this.pingLog.filter(p => p.timestampMs >= cutoff).length;
  }

  getBotPingsToday(botId, now = this.clock()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    this._pruneOld(nowMs);
    return this.pingLog.filter(p => p.botId === botId).reduce((sum, p) => sum + p.costPts, 0);
  }

  getBotPingsLastHour(botId, now = this.clock()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    const cutoff = nowMs - 3_600_000;
    return this.pingLog.filter(p => p.botId === botId && p.timestampMs >= cutoff).length;
  }

  msSinceLastGlobalPing(now = this.clock()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    if (this.pingLog.length === 0) return Number.POSITIVE_INFINITY;
    return Math.max(0, nowMs - this.pingLog[this.pingLog.length - 1].timestampMs);
  }

  msSinceLastBotPing(botId, now = this.clock()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    for (let i = this.pingLog.length - 1; i >= 0; i--) {
      if (this.pingLog[i].botId === botId) {
        return Math.max(0, nowMs - this.pingLog[i].timestampMs);
      }
    }
    return Number.POSITIVE_INFINITY;
  }

  /**
   * State-Change-Aware Deduplication Check:
   *  - Returns `true` (suppress) ONLY if the same `(botId, dedupeKey)` was delivered within `windowMs`
   *    AND the `stateHash` is identical!
   *  - If `stateHash` mutated (state changed!), returns `false` (bypass suppression!).
   */
  isDuplicateUnchangedState(botId, dedupeKey, stateHash, windowMs = 21_600_000, now = this.clock()) {
    if (!dedupeKey) return false;
    const hit = this.dedupeCache.get(`${botId}:${dedupeKey}`);
    if (!hit) return false;
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    if (nowMs - hit.timestampMs > windowMs) return false;
    const nextHash = String(stateHash ?? '');
    // Mutated state_hash bypasses exact-key suppression!
    if (nextHash && hit.stateHash && nextHash !== hit.stateHash) {
      return false;
    }
    return true;
  }

  getDismissedTopicState(botId, topicKey, now = this.clock()) {
    if (!topicKey) return null;
    const hit = this.dismissedTopics.get(`${botId}:${topicKey}`);
    if (!hit) return null;
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    if (nowMs >= hit.cooldownUntilMs) return null;
    return hit;
  }

  recentSignalSimilarity(botId, topicKey, now = this.clock()) {
    if (!topicKey) return 0;
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    const list = (this.recentTopics.get(`${botId}:${topicKey}`) ?? []).filter(t => t >= nowMs - 86_400_000);
    if (list.length === 0) return 0;
    return Math.min(1, list.length * 0.45);
  }
}

export class InitiativeGovernor {
  /**
   * @param {{ attentionState?: FleetAttentionState, killSwitch?: any, quotaService?: any, probeEngine?: any, prospectiveMatcher?: any, clock?: () => Date }} [options]
   */
  constructor({
    attentionState = null,
    killSwitch = null,
    quotaService = null,
    probeEngine = null,
    prospectiveMatcher = null,
    clock = () => new Date(),
  } = {}) {
    this.attentionState = attentionState ?? new FleetAttentionState({ clock });
    this.killSwitch = killSwitch;
    this.quotaService = quotaService;
    this.probeEngine = probeEngine;
    this.prospectiveMatcher = prospectiveMatcher;
    this.clock = clock;
  }

  /**
   * Stage-0 Zero-LLM Preflight Gate ($0 tokens).
   * Checks `blocked_config`, kill switch, bot status, backoff, USD caps, delta fingerprint, and quota reserve.
   */
  async runStage0Preflight(bot, trigger, { now = this.clock(), probeFingerprint = undefined } = {}) {
    this.attentionState.prune?.(now);
    // 0. blocked_config check (malformed bot or missing trigger essentials)
    if (!bot || !bot.id || !bot.modelRouting || typeof bot.modelRouting !== 'object') {
      return { ok: false, reason: 'blocked_config', tokensUsed: 0 };
    }
    if (trigger && (!trigger.kind || !trigger.promptTemplate)) {
      return { ok: false, reason: 'blocked_config', tokensUsed: 0 };
    }
    if (trigger && trigger.enabled === false) {
      return { ok: false, reason: 'trigger_disabled', tokensUsed: 0 };
    }

    // 1. Kill switch & bot status
    if (this.killSwitch?.isGlobalPaused?.() || this.attentionState.globalPaused) {
      return { ok: false, reason: 'global_kill_switch_active', tokensUsed: 0 };
    }
    if (this.killSwitch?.isBotPaused?.(bot.id)) {
      return { ok: false, reason: 'bot_kill_switch_active', tokensUsed: 0 };
    }
    if (bot.status !== 'active') {
      return { ok: false, reason: `bot_status_${bot.status}`, tokensUsed: 0 };
    }

    // 2. Trigger error backoff
    if (trigger?.runtimeState?.backoffUntil && Date.parse(trigger.runtimeState.backoffUntil) > now.getTime()) {
      return { ok: false, reason: 'trigger_in_error_backoff', tokensUsed: 0 };
    }

    // 3. Per-bot and global USD budget caps (day-keyed with automatic rollover reset!)
    const botSpent = typeof this.attentionState.getBotSpendUsd === 'function'
      ? this.attentionState.getBotSpendUsd(bot.id, now)
      : (this.attentionState.botSpendUsd.get(bot.id) ?? 0);
    const globalSpent = typeof this.attentionState.getGlobalSpendUsd === 'function'
      ? this.attentionState.getGlobalSpendUsd(now)
      : this.attentionState.globalSpendUsd;
    const botCap = bot.governance?.budgets?.maxUsdPerDay ?? 4.0;
    if (botSpent >= botCap) {
      return { ok: false, reason: 'bot_daily_usd_cap_reached', tokensUsed: 0 };
    }
    if (globalSpent >= this.attentionState.settings.globalMaxUsdPerDay) {
      return { ok: false, reason: 'global_daily_usd_cap_reached', tokensUsed: 0 };
    }

    // 4. Zero-LLM Delta Fingerprint check for condition_poll triggers
    if (trigger?.kind === 'condition_poll' && trigger.conditionPoll) {
      const fp = probeFingerprint !== undefined
        ? probeFingerprint
        : (this.probeEngine ? await this.probeEngine.computeFingerprint(trigger.conditionPoll) : undefined);
      if (fp !== undefined && trigger.conditionPoll.lastFingerprint !== undefined && fp === trigger.conditionPoll.lastFingerprint) {
        return { ok: false, reason: 'stage0_no_delta', fingerprint: fp, tokensUsed: 0 };
      }
    }

    // 5. Provider quota headroom check (< 10% reserve for non-break-glass ticks)
    if (this.quotaService && typeof this.quotaService.getEffectiveRemainingPercent === 'function'
      && bot.modelRouting.primary?.provider && bot.modelRouting.primary?.model) {
      const primaryPct = this.quotaService.getEffectiveRemainingPercent(bot.modelRouting.primary) ?? 100;
      const fallbackPct = bot.modelRouting.primary.fallback
        ? (this.quotaService.getEffectiveRemainingPercent(bot.modelRouting.primary.fallback) ?? 100)
        : 0;
      if (Math.max(primaryPct, fallbackPct) < 10 && !trigger?.breakGlassEligible) {
        return { ok: false, reason: 'provider_quota_below_reserve_10pct', tokensUsed: 0 };
      }
    }

    return { ok: true, reason: null, tokensUsed: 0 };
  }

  /**
   * Evaluate candidate signal with composite `NetScore = Value - λ·COI`, ATC Attention Token Bucket,
   * Quiet Hours, State-Change-Aware Dedup, Dismiss Exponential Backoff, and Cross-Family Verifier trigger.
   */
  evaluateDecision(bot, trigger, signal, { now = this.clock(), userCognitiveLoad = 0.25 } = {}) {
    const pol = bot?.initiative ?? DEFAULT_INITIATIVE_POLICY;

    if (!signal || signal.actionNeeded === false) {
      return {
        admitLlm: true,
        level: 'I0',
        finalScore: 0,
        valueScore: 0,
        coi: 0,
        netScore: 0,
        downgradeReason: 'no_action_reported',
        requiresVerifier: false,
        nextIntervalMs: trigger ? computeAdaptiveInterval(trigger, false) : undefined,
      };
    }

    // 1. Deadline-adjusted Urgency, Importance, Novelty, Confidence
    let U = clamp01(signal.urgency);
    if (signal.deadlineAt) {
      const hoursLeft = Math.max(0, (Date.parse(signal.deadlineAt) - now.getTime()) / 3_600_000);
      U = Math.max(U, Math.exp(-hoursLeft / 12));
    }
    const I = clamp01(signal.importance);
    const sim = this.attentionState.recentSignalSimilarity(bot.id, signal.topicKey, now);
    const N = clamp01((signal.novelty ?? 0.5) * (1 - 0.7 * sim));
    let C = clamp01(signal.confidence ?? 0.7);
    if (signal.tainted && !signal.verifiedBySecondModel) C = Math.min(C, 0.65);
    if (signal.verifiedBySecondModel) C = Math.min(1.0, C + 0.10);

    const rawWeighted = pol.weights.urgency * U + pol.weights.importance * I + pol.weights.novelty * N;
    const eMult = clamp(pol.engagementState?.multiplier ?? 1.0, 0.40, 1.35);
    const globalUsed = this.attentionState.getGlobalPointsUsed24h(now);
    const globalCap = Math.max(1, this.attentionState.settings.globalMaxPingsPerDay ?? 12);
    const globalRatio = Math.min(1, globalUsed / globalCap);
    const dFatigue = 1.0 - 0.45 * globalRatio * globalRatio;

    const valueScore = clamp01(rawWeighted * C * eMult * dFatigue);
    const quiet = isWithinQuietHours(pol.quietHours, now);
    const coi = clamp01(userCognitiveLoad * (quiet ? 1.5 : 1.0) * (0.5 + 0.5 * globalRatio));
    const lambda = pol.coiLambda ?? 0.35;
    const netScore = Number((valueScore - lambda * coi).toFixed(4));
    const S = valueScore;

    // 2. Raw tier assignment
    let level = 'I0';
    if (
      S >= pol.thresholds.urgentMinScore
      && U >= pol.thresholds.urgentMinUrgency
      && C >= pol.thresholds.urgentMinConfidence
    ) {
      level = 'I4';
    } else if (S >= pol.thresholds.activePingMinScore) {
      level = 'I3';
    } else if (S >= pol.thresholds.digestMinScore) {
      level = 'I2';
    } else if (S >= pol.thresholds.ambientMinScore) {
      level = 'I1';
    }

    let downgradeReason = null;

    // 3. State-Change-Aware Deduplication (6h exact state_hash suppresses; mutated state_hash bypasses!)
    const stateHash = signal.stateHash ?? (signal.stateSnapshot !== undefined ? computeStateHash(signal.stateSnapshot) : '');
    if (level !== 'I0' && signal.dedupeKey) {
      if (this.attentionState.isDuplicateUnchangedState(bot.id, signal.dedupeKey, stateHash, pol.deduplication.exactKeyWindowMs, now)) {
        return {
          admitLlm: true,
          level: 'I0',
          finalScore: Number(S.toFixed(4)),
          valueScore: Number(valueScore.toFixed(4)),
          coi: Number(coi.toFixed(4)),
          netScore,
          downgradeReason: 'dedupe_exact_state_suppressed',
          requiresVerifier: false,
        };
      }
    }

    // 4. Dismiss Exponential Backoff Check
    if (level !== 'I0' && level !== 'I4' && signal.topicKey) {
      const dismissed = this.attentionState.getDismissedTopicState(bot.id, signal.topicKey, now);
      if (dismissed) {
        return {
          admitLlm: true,
          level: 'I1',
          finalScore: Number(S.toFixed(4)),
          valueScore: Number(valueScore.toFixed(4)),
          coi: Number(coi.toFixed(4)),
          netScore,
          downgradeReason: `topic_dismissed_backoff_${dismissed.count}x`,
          requiresVerifier: false,
        };
      }
    }

    // 5. Quiet Hours & Centralized ATC Attention Token Bucket (for I3/I4)
    if (level === 'I3' || level === 'I4') {
      const canBreakQuiet = level === 'I4'
        && trigger?.breakGlassEligible === true
        && pol.quietHours?.allowUrgentBreakthrough === true
        && this.attentionState.settings.allowUrgentBreakthrough === true;

      if (quiet && !canBreakQuiet) {
        level = 'I2';
        downgradeReason = 'quiet_hours_deferred_to_digest';
      } else if (level === 'I3') {
        const botHour = this.attentionState.getBotPingsLastHour(bot.id, now);
        const botDay = this.attentionState.getBotPingsToday(bot.id, now);
        const sinceBot = this.attentionState.msSinceLastBotPing(bot.id, now);
        const globHour = this.attentionState.getGlobalPingsLastHour(now);
        const globDay = this.attentionState.getGlobalPointsUsed24h(now);
        const sinceGlob = this.attentionState.msSinceLastGlobalPing(now);

        if (
          botHour >= pol.attentionBudget.maxActivePingsPerHour
          || botDay >= pol.attentionBudget.maxActivePingsPerDay
          || sinceBot < pol.attentionBudget.minCooldownBetweenPingsMs
          || globHour >= this.attentionState.settings.globalMaxPingsPerHour
          || globDay >= this.attentionState.settings.globalMaxPingsPerDay
          || sinceGlob < this.attentionState.settings.globalMinPingSpacingMs
        ) {
          level = 'I2';
          downgradeReason = 'attention_budget_deferred_to_digest';
        } else if (netScore < 0.25) {
          level = 'I2';
          downgradeReason = 'negative_net_score_coi_deferred';
        }
      }
    }

    const requiresVerifier = !signal.verifiedBySecondModel
      && (level === 'I4' || (level === 'I3' && Boolean(signal.tainted)));

    return {
      admitLlm: true,
      level,
      finalScore: Number(S.toFixed(4)),
      valueScore: Number(valueScore.toFixed(4)),
      coi: Number(coi.toFixed(4)),
      netScore,
      stateHash,
      downgradeReason,
      requiresVerifier,
      nextIntervalMs: trigger ? computeAdaptiveInterval(trigger, true) : undefined,
    };
  }

  /**
   * Pre-Delivery Re-Check immediately prior to pushing any `DeliveryEnvelope` to channels.
   * Guards against stale decisions where kill switch, quiet hours, budget, or cancellation changed
   * between Stage-1 scoring and delivery!
   */
  preDeliveryReCheck({ bot, trigger = null, envelope, prospectiveTrigger = null, now = this.clock() }) {
    if (this.killSwitch?.isGlobalPaused?.() || this.attentionState.globalPaused) {
      return { allow: false, action: 'drop', reason: 'global_kill_switch_active' };
    }
    if (this.killSwitch?.isBotPaused?.(bot.id) || bot.status !== 'active') {
      return { allow: false, action: 'drop', reason: 'bot_not_active' };
    }
    if (prospectiveTrigger && this.prospectiveMatcher) {
      const cancel = this.prospectiveMatcher.checkCancellation(prospectiveTrigger, {}, now);
      if (cancel.cancelled) {
        return { allow: false, action: 'drop', reason: `cancelled_before_delivery:${cancel.reason}` };
      }
    }
    if (envelope.level === 'I3' || envelope.level === 'I4') {
      const quiet = isWithinQuietHours(bot.initiative?.quietHours, now);
      const canBreak = envelope.level === 'I4'
        && trigger?.breakGlassEligible === true
        && bot.initiative?.quietHours?.allowUrgentBreakthrough === true
        && this.attentionState.settings.allowUrgentBreakthrough === true;
      if (quiet && !canBreak) {
        return { allow: false, action: 'downgrade_to_I2', reason: 'quiet_hours_started_before_delivery' };
      }
      if (envelope.level === 'I3') {
        const globDay = this.attentionState.getGlobalPointsUsed24h(now);
        const botDay = this.attentionState.getBotPingsToday(bot.id, now);
        if (globDay >= this.attentionState.settings.globalMaxPingsPerDay || botDay >= (bot.initiative?.attentionBudget?.maxActivePingsPerDay ?? 4)) {
          return { allow: false, action: 'downgrade_to_I2', reason: 'attention_budget_exhausted_before_delivery' };
        }
      }
    }
    return { allow: true, action: 'deliver', reason: null };
  }
}
