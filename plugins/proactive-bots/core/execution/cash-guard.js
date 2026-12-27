/**
 * Zero-Surprise CashGuard (`CashGuard`) for `@local/dsh-proactive-bots`.
 *
 * Enforces:
 *  - Deterministic 3-tier billing classification (`free_local`, `flat_subscription`, `cash_api`)
 *  - Complete tariff table (including `qwen-token-plan-individual/glm-5.4` AND OpenAI's 2x price cliff > 272,000 tokens!)
 *  - Soft daily USD cap (`$1.00` warn), Hard daily USD cap (`$5.00` hard pause), Per-turn confirm (`$0.50`)
 *  - `blockOver272kCashCliff: true` (refuses silent 2x tier jump on OpenAI cash API above 272k tokens)
 *  - ZERO silent cash spillover under `subscription_first`!
 */

import { DEFAULT_MODEL_ROUTING_POLICY, OPENAI_272K_PRICE_CLIFF_TOKENS } from '../domain/defaults.js';

const FREE_LOCAL_PROVIDERS = new Set(['ollama', 'llama-server', 'llama.cpp', 'mlx', 'local']);
const SUBSCRIPTION_PROVIDERS = new Set([
  'zai',
  'zai-54',
  'zai-coding-cn',
  'qwen-token-plan-individual',
  'qwen-token-plan',
  'qwen-token-plan-cn',
  'codex',
  'openai-codex',
  'antigravity',
  'claude-code',
  'copilot',
]);
const CASH_API_PROVIDERS = new Set([
  'deepseek-official',
  'deepseek',
  'deepseek-account',
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'moonshot',
  'moonshotai',
]);

/**
 * Reference USD / 1M token tariffs (`input`, `output`, `cacheRead`, optional `cliff` above 272k).
 */
export const MODEL_TARIFFS = Object.freeze([
  // Local ($0)
  { matchProvider: /^(ollama|llama-server|mlx|local)$/i, matchModel: /.*/, input: 0, output: 0, cacheRead: 0, cashSubTier: 'free' },

  // OpenAI Cash API (with exact >272k 2x price cliff)
  {
    matchProvider: /^openai$/i,
    matchModel: /gpt[-_.]?6\.[23][-_.]?astra/i,
    input: 8.0, output: 40.0, cacheRead: 0.4,
    cliffTokens: OPENAI_272K_PRICE_CLIFF_TOKENS,
    cliff: { input: 16.0, output: 60.0, cacheRead: 0.8 },
    cashSubTier: 'premium',
  },
  {
    matchProvider: /^openai$/i,
    matchModel: /gpt[-_.]?6\.2[-_.]?sol/i,
    input: 2.0, output: 10.0, cacheRead: 0.1,
    cliffTokens: OPENAI_272K_PRICE_CLIFF_TOKENS,
    cliff: { input: 4.0, output: 15.0, cacheRead: 0.2 },
    cashSubTier: 'premium',
  },
  {
    matchProvider: /^openai$/i,
    matchModel: /gpt[-_.]?6\.1[-_.]?terra/i,
    input: 1.0, output: 5.0, cacheRead: 0.05,
    cliffTokens: OPENAI_272K_PRICE_CLIFF_TOKENS,
    cliff: { input: 2.0, output: 7.5, cacheRead: 0.1 },
    cashSubTier: 'mid',
  },
  {
    matchProvider: /^openai$/i,
    matchModel: /gpt[-_.]?6[-_.]?luna/i,
    input: 0.10, output: 0.50, cacheRead: 0.01,
    cliffTokens: OPENAI_272K_PRICE_CLIFF_TOKENS,
    cliff: { input: 0.20, output: 1.00, cacheRead: 0.02 },
    cashSubTier: 'budget',
  },

  // DeepSeek Official Cash API
  {
    matchProvider: /^deepseek(?:-official|-account)?$/i,
    matchModel: /deepseek[-_.]?(?:v4(?:\.\d+)?[-_.]?)?flash/i,
    input: 0.30, output: 1.20, cacheRead: 0.006,
    cashSubTier: 'budget',
  },
  {
    matchProvider: /^deepseek(?:-official|-account)?$/i,
    matchModel: /deepseek[-_.]?(?:v4(?:\.\d+)?[-_.]?pro|reasoner)/i,
    input: 1.32, output: 3.96, cacheRead: 0.044,
    cashSubTier: 'mid',
  },

  // Subscription Equivalents (marginal cash cost is $0; reference rates kept for equivalent tracking)
  { matchProvider: /^(zai|zai-54|qwen-token-plan.*)$/i, matchModel: /glm[-_.]?5\.4/i, input: 1.40, output: 4.40, cacheRead: 0.26, cashSubTier: 'subscription' },
  { matchProvider: /^(zai|zai-54|qwen-token-plan.*)$/i, matchModel: /glm[-_.]?5\.3[-_.]?flash/i, input: 0.15, output: 0.50, cacheRead: 0.03, cashSubTier: 'subscription' },
  { matchProvider: /^qwen-token-plan/i, matchModel: /qwen3\.8[-_.]?flash/i, input: 0.15, output: 0.47, cacheRead: 0.016, cashSubTier: 'subscription' },
  { matchProvider: /^qwen-token-plan/i, matchModel: /qwen4[-_.]?max/i, input: 2.00, output: 6.00, cacheRead: 0.25, cashSubTier: 'subscription' },
  { matchProvider: /^qwen-token-plan/i, matchModel: /deepseek[-_.]?v4\.1[-_.]?flash/i, input: 0.30, output: 1.20, cacheRead: 0.006, cashSubTier: 'subscription' },
  { matchProvider: /^qwen-token-plan/i, matchModel: /deepseek[-_.]?v4[-_.]?pro/i, input: 1.32, output: 3.96, cacheRead: 0.044, cashSubTier: 'subscription' },
  { matchProvider: /^(codex|openai-codex)$/i, matchModel: /gpt[-_.]?6\.3/i, input: 8.0, output: 40.0, cacheRead: 0.4, cashSubTier: 'subscription' },
  { matchProvider: /^(codex|openai-codex)$/i, matchModel: /gpt[-_.]?6\.2/i, input: 2.0, output: 10.0, cacheRead: 0.1, cashSubTier: 'subscription' },
  { matchProvider: /^(codex|openai-codex)$/i, matchModel: /gpt[-_.]?6\.1/i, input: 1.0, output: 5.0, cacheRead: 0.05, cashSubTier: 'subscription' },
  { matchProvider: /^antigravity$/i, matchModel: /claude[-_.]?opus/i, input: 4.0, output: 20.0, cacheRead: 0.20, cashSubTier: 'subscription' },
  { matchProvider: /^antigravity$/i, matchModel: /claude[-_.]?sonnet/i, input: 2.0, output: 10.0, cacheRead: 0.10, cashSubTier: 'subscription' },
  { matchProvider: /^antigravity$/i, matchModel: /gemini/i, input: 2.0, output: 10.0, cacheRead: 0.10, cashSubTier: 'subscription' },

  // Google direct Cash API
  { matchProvider: /^google$/i, matchModel: /flash/i, input: 0.30, output: 1.20, cacheRead: 0.03, cashSubTier: 'budget' },
  { matchProvider: /^google$/i, matchModel: /.*/, input: 2.00, output: 10.00, cacheRead: 0.20, cashSubTier: 'mid' },
]);

/**
 * Deterministically classify a provider/route into one of the 3 Billing Tiers:
 * `free_local` | `flat_subscription` | `cash_api`.
 */
export function classifyBillingTier(provider, { quota = null, baseUrl = '' } = {}) {
  const p = String(provider ?? '').trim().toLowerCase().replace(/^(?:agent-hub:|hub-)/, '');
  if (FREE_LOCAL_PROVIDERS.has(p) || /127\.0\.0\.1|localhost/.test(String(baseUrl ?? ''))) {
    return 'free_local';
  }
  if (quota?.kind === 'windows') {
    return 'flat_subscription';
  }
  if (SUBSCRIPTION_PROVIDERS.has(p)) {
    return 'flat_subscription';
  }
  if (quota?.kind === 'balance' || quota?.kind === 'metered-api' || CASH_API_PROVIDERS.has(p)) {
    return 'cash_api';
  }
  return 'cash_api';
}

export function lookupTariff(provider, model) {
  const p = String(provider ?? '').trim();
  const m = String(model ?? '').trim();
  for (const t of MODEL_TARIFFS) {
    if (t.matchProvider.test(p) && t.matchModel.test(m)) {
      return t;
    }
  }
  // Conservative default for unknown cash API models
  return { input: 2.0, output: 8.0, cacheRead: 0.2, cashSubTier: 'mid' };
}

export function classifyCashSubTier(provider, model) {
  const billingTier = classifyBillingTier(provider);
  if (billingTier !== 'cash_api') return billingTier;
  const tariff = lookupTariff(provider, model);
  if (tariff.cashSubTier === 'budget' || tariff.cashSubTier === 'mid' || tariff.cashSubTier === 'premium') {
    return tariff.cashSubTier;
  }
  if (tariff.input <= 0.50) return 'budget';
  if (tariff.input <= 2.00) return 'mid';
  return 'premium';
}

/**
 * Estimate marginal cash USD cost for a turn (`$0` for `free_local` and `flat_subscription`).
 */
export function estimateTurnCostUsd({
  provider,
  model,
  billingTier: explicitBillingTier = null,
  inputTokens = 0,
  cachedInputTokens = 0,
  outputTokens = 0,
  totalContextTokens = null,
}) {
  const billingTier = explicitBillingTier || classifyBillingTier(provider);
  const tariff = lookupTariff(provider, model);
  const ctxTokens = totalContextTokens ?? (inputTokens + cachedInputTokens);
  const cliffTriggered = Boolean(tariff.cliffTokens && ctxTokens > tariff.cliffTokens);
  const activeRates = cliffTriggered && tariff.cliff ? tariff.cliff : tariff;

  const equivUsd = (
    (Math.max(0, inputTokens) / 1_000_000) * activeRates.input
    + (Math.max(0, cachedInputTokens) / 1_000_000) * (activeRates.cacheRead ?? activeRates.input * 0.1)
    + (Math.max(0, outputTokens) / 1_000_000) * activeRates.output
  );

  const marginalCashUsd = billingTier === 'cash_api' ? equivUsd : 0;

  return {
    billingTier,
    cashSubTier: classifyCashSubTier(provider, model),
    cliffTriggered,
    cliffThresholdTokens: tariff.cliffTokens ?? null,
    marginalCashUsd: Number(marginalCashUsd.toFixed(6)),
    equivalentUsd: Number(equivUsd.toFixed(6)),
  };
}

export class CashGuard {
  constructor({ clock = () => new Date(), auditLedger = null, repository = null, attentionState = null } = {}) {
    this.clock = clock;
    this.auditLedger = auditLedger;
    this.repository = repository;
    this.attentionState = attentionState;
    this._dailyCashByDay = new Map(); // YYYY-MM-DD -> number
    this._dailyBotCash = new Map(); // `${day}:${botId}` -> number
    this._monthlyCashByMonth = new Map(); // YYYY-MM -> number
    this.monthlyCapUsd = null;
    this._reservations = new Map(); // reservationId -> { day, botId, provider, billingTier, reservedUsd }
    this._reservationSeq = 1;
    this._persistChain = Promise.resolve();
  }

  _dayKey(now = this.clock()) {
    return (now instanceof Date ? now : new Date(now)).toISOString().slice(0, 10);
  }

  _pruneOldDays(maxDays = 14) {
    const days = [...new Set([
      ...this._dailyCashByDay.keys(),
      ...[...this._dailyBotCash.keys()].map(k => k.slice(0, 10)),
    ])].sort((a, b) => a.localeCompare(b));
    if (days.length > maxDays) {
      const drop = new Set(days.slice(0, days.length - maxDays));
      for (const d of drop) this._dailyCashByDay.delete(d);
      for (const k of [...this._dailyBotCash.keys()]) {
        if (drop.has(k.slice(0, 10))) this._dailyBotCash.delete(k);
      }
    }
  }

  _syncAttentionStateForDay(day) {
    if (!this.attentionState) return;
    if (typeof this.attentionState.setDailySpend === 'function') {
      const botMap = {};
      const prefix = `${day}:`;
      for (const [k, v] of this._dailyBotCash.entries()) {
        if (k.startsWith(prefix)) botMap[k.slice(prefix.length)] = v;
      }
      this.attentionState.setDailySpend(day, {
        globalUsd: this._dailyCashByDay.get(day) ?? 0,
        botMap,
      }, this.clock());
    } else {
      this.attentionState.globalSpendUsd = this._dailyCashByDay.get(day) ?? 0;
    }
  }

  hydrateFromSettings(settings = {}) {
    const ledger = settings?.dailySpendLedger;
    if (ledger && typeof ledger === 'object') {
      this._dailyCashByDay.clear();
      for (const [day, val] of Object.entries(ledger)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
        const num = Number(val);
        if (Number.isFinite(num) && num >= 0) {
          this._dailyCashByDay.set(day, Number(num.toFixed(6)));
        }
      }
    }
    const botLedger = settings?.dailyBotSpendLedger;
    if (botLedger && typeof botLedger === 'object') {
      this._dailyBotCash.clear();
      for (const [day, botMap] of Object.entries(botLedger)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !botMap || typeof botMap !== 'object') continue;
        for (const [botId, val] of Object.entries(botMap)) {
          const num = Number(val);
          if (botId && Number.isFinite(num) && num >= 0) {
            this._dailyBotCash.set(`${day}:${botId}`, Number(num.toFixed(6)));
          }
        }
      }
    }
    const monthLedger = settings?.monthlySpendLedger;
    if (monthLedger && typeof monthLedger === 'object') {
      this._monthlyCashByMonth.clear();
      for (const [monthKey, val] of Object.entries(monthLedger)) {
        if (!/^\d{4}-\d{2}$/.test(monthKey)) continue;
        const num = Number(val);
        if (Number.isFinite(num) && num >= 0) this._monthlyCashByMonth.set(monthKey, Number(num.toFixed(6)));
      }
    }
    const monthlyCap = Number(settings?.globalMaxUsdPerMonth);
    this.monthlyCapUsd = settings?.globalMaxUsdPerMonth !== undefined && Number.isFinite(monthlyCap) && monthlyCap >= 0 ? monthlyCap : null;
    this._pruneOldDays(14);
    this._pruneOldMonths(12);
    this._syncAttentionStateForDay(this._dayKey());
  }

  _pruneOldMonths(maxMonths = 12) {
    const months = [...this._monthlyCashByMonth.keys()].sort((a, b) => a.localeCompare(b));
    if (months.length > maxMonths) {
      for (const m of months.slice(0, months.length - maxMonths)) this._monthlyCashByMonth.delete(m);
    }
  }

  getMonthlyCashUsd(now = this.clock()) {
    const monthKey = (now instanceof Date ? now : new Date(now)).toISOString().slice(0, 7);
    return this._monthlyCashByMonth.get(monthKey) ?? 0;
  }

  toMonthlySpendLedger() {
    this._pruneOldMonths(12);
    const entries = [...this._monthlyCashByMonth.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-12);
    const out = {};
    for (const [month, val] of entries) out[month] = val;
    return out;
  }

  toDailySpendLedger() {
    this._pruneOldDays(14);
    const entries = [...this._dailyCashByDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-14);
    const out = {};
    for (const [day, val] of entries) out[day] = val;
    return out;
  }

  toDailyBotSpendLedger() {
    this._pruneOldDays(14);
    const byDay = new Map();
    for (const [key, val] of this._dailyBotCash.entries()) {
      const day = key.slice(0, 10);
      const botId = key.slice(11);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !botId) continue;
      const bucket = byDay.get(day) ?? {};
      bucket[botId] = val;
      byDay.set(day, bucket);
    }
    const sorted = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-14);
    const out = {};
    for (const [day, bucket] of sorted) out[day] = bucket;
    return out;
  }

  _persistLedgerAsync() {
    if (!this.repository || typeof this.repository.saveSettings !== 'function') return;
    const dailySpendLedger = this.toDailySpendLedger();
    const dailyBotSpendLedger = this.toDailyBotSpendLedger();
    const monthlySpendLedger = this.toMonthlySpendLedger();
    this._persistChain = this._persistChain
      .then(() => this.repository.saveSettings({ dailySpendLedger, dailyBotSpendLedger, monthlySpendLedger }))
      .catch(() => {});
  }

  /**
   * Atomically reserve estimated budget BEFORE firing a concurrent LLM call.
   */
  reserveSpend({
    botId = 'fleet',
    provider,
    billingTier: explicitBillingTier = null,
    estimatedUsd = 0,
    hardCapDailyUsd = null,
    botHardCapDailyUsd = null,
    now = this.clock(),
  }) {
    const billingTier = explicitBillingTier || classifyBillingTier(provider);
    const day = this._dayKey(now);
    const est = billingTier === 'cash_api' ? Math.max(0, Number(estimatedUsd) || 0) : 0;

    if (billingTier === 'cash_api') {
      const curGlobal = this._dailyCashByDay.get(day) ?? 0;
      const curBot = this._dailyBotCash.get(`${day}:${botId}`) ?? 0;
      const monthKey = day.slice(0, 7);
      const curMonth = this._monthlyCashByMonth.get(monthKey) ?? 0;
      if (this.monthlyCapUsd !== null && curMonth + est > this.monthlyCapUsd) {
        return { ok: false, reason: `hard_monthly_usd_cap_exceeded:$${(curMonth + est).toFixed(2)}>$${this.monthlyCapUsd.toFixed(2)}`, reservationId: null, reservedUsd: 0, day };
      }
      if (hardCapDailyUsd !== null && curGlobal + est > hardCapDailyUsd) {
        return { ok: false, reason: 'hard_daily_usd_cap_exceeded', reservationId: null, reservedUsd: 0, day };
      }
      if (botHardCapDailyUsd !== null && curBot + est > botHardCapDailyUsd) {
        return { ok: false, reason: 'bot_daily_usd_cap_exceeded', reservationId: null, reservedUsd: 0, day };
      }
      this._dailyCashByDay.set(day, Number((curGlobal + est).toFixed(6)));
      this._dailyBotCash.set(`${day}:${botId}`, Number((curBot + est).toFixed(6)));
      this._monthlyCashByMonth.set(monthKey, Number((curMonth + est).toFixed(6)));
      this._pruneOldMonths(12);
      this._syncAttentionStateForDay(day);
    }

    const reservationId = `res_${day}_${this._reservationSeq++}`;
    this._reservations.set(reservationId, { day, botId, provider, billingTier, reservedUsd: est, hardCapDailyUsd, botHardCapDailyUsd });
    return { ok: true, reservationId, reservedUsd: est, day };
  }

  // Replace this worker's hold atomically. Observed spend is unavoidable,
  // but a further request must fit alongside every other live reservation.
  reviseSpend({ reservationId, spentUsd, nextUsd = 0 }) {
    const res = this._reservations.get(reservationId);
    if (!res || !Number.isFinite(spentUsd + nextUsd) || spentUsd < 0 || nextUsd < 0) return false;
    if (res.billingTier !== 'cash_api') return true;
    const target = Number((spentUsd + nextUsd).toFixed(6));
    const delta = target - res.reservedUsd;
    const botKey = `${res.day}:${res.botId}`;
    const monthKey = res.day.slice(0, 7);
    const revised = current => Math.max(0, Number(((current ?? 0) + delta).toFixed(6)));
    const global = revised(this._dailyCashByDay.get(res.day));
    const bot = revised(this._dailyBotCash.get(botKey));
    const month = revised(this._monthlyCashByMonth.get(monthKey));
    if (nextUsd > 0 && ((this.monthlyCapUsd != null && month > this.monthlyCapUsd)
      || (res.hardCapDailyUsd != null && global > res.hardCapDailyUsd)
      || (res.botHardCapDailyUsd != null && bot > res.botHardCapDailyUsd))) return false;
    this._dailyCashByDay.set(res.day, global);
    this._dailyBotCash.set(botKey, bot);
    this._monthlyCashByMonth.set(monthKey, month);
    res.reservedUsd = target;
    this._syncAttentionStateForDay(res.day);
    return true;
  }

  /**
   * Settle a prior `reserveSpend` reservation with actual spent USD (idempotent).
   */
  settleSpend({ reservationId, actualUsd = 0, now = this.clock() }) {
    const res = this._reservations.get(reservationId);
    if (!res) {
      return { ok: false, reservationId, reason: 'reservation_not_found', dailyCashUsd: this.getDailyCashUsd(now) };
    }
    const actual = Math.max(0, Number(actualUsd) || 0);
    this.reviseSpend({ reservationId, spentUsd: actual });
    this._reservations.delete(reservationId);
    if (res.billingTier === 'cash_api') {
      this._pruneOldDays(14);
      this._pruneOldMonths(12);
      this._persistLedgerAsync();
    }
    return { ok: true, reservationId, actualUsd: actual, dailyCashUsd: this.getDailyCashUsd(now) };
  }

  recordSpend({ provider, usd, botId = 'fleet', now = this.clock() }) {
    const billingTier = classifyBillingTier(provider);
    if (billingTier !== 'cash_api') return 0;
    const amount = Math.max(0, Number(usd) || 0);
    const day = this._dayKey(now);
    this._dailyCashByDay.set(day, Number(((this._dailyCashByDay.get(day) ?? 0) + amount).toFixed(6)));
    const botKey = `${day}:${botId}`;
    this._dailyBotCash.set(botKey, Number(((this._dailyBotCash.get(botKey) ?? 0) + amount).toFixed(6)));
    const monthKey = day.slice(0, 7);
    this._monthlyCashByMonth.set(monthKey, Number(((this._monthlyCashByMonth.get(monthKey) ?? 0) + amount).toFixed(6)));
    this._pruneOldDays(14);
    this._pruneOldMonths(12);
    this._syncAttentionStateForDay(day);
    this._persistLedgerAsync();
    return this.getDailyCashUsd(now);
  }

  getDailyCashUsd(now = this.clock()) {
    return this._dailyCashByDay.get(this._dayKey(now)) ?? 0;
  }

  getBotDailyCashUsd(botId, now = this.clock()) {
    return this._dailyBotCash.get(`${this._dayKey(now)}:${botId}`) ?? 0;
  }

  /**
   * Pre-step Zero-Surprise CashGuard enforcement (mirrors DSH `agent/pre-step`).
   */
  evaluatePreStep({
    route,
    policy = DEFAULT_MODEL_ROUTING_POLICY,
    inputTokens = 4_000,
    cachedInputTokens = 0,
    outputTokens = 2_000,
    totalContextTokens = null,
    userPinned = false,
    turnConfirmed = false,
    quotaSnapshot = null,
    botId = 'fleet',
    now = this.clock(),
  }) {
    const billingPolicy = policy?.billingPolicy ?? 'subscription_first';
    const cg = { ...DEFAULT_MODEL_ROUTING_POLICY.cashGuard, ...(policy?.cashGuard ?? {}) };
    const qg = { ...DEFAULT_MODEL_ROUTING_POLICY.quotaGuard, ...(policy?.quotaGuard ?? {}) };

    const est = estimateTurnCostUsd({
      provider: route?.provider,
      model: route?.model,
      billingTier: route?.billingTier || null,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalContextTokens,
    });

    // 1. Free local models always pass CashGuard ($0)
    if (est.billingTier === 'free_local') {
      return {
        allowed: true,
        action: 'allow',
        reason: null,
        ...est,
        todayCashUsd: this.getDailyCashUsd(now),
      };
    }

    // 2. Policy `free_only` blocks everything except free_local
    if (billingPolicy === 'free_only') {
      return {
        allowed: false,
        action: 'failover',
        reason: 'billing_policy_free_only_blocks_cloud',
        ...est,
        todayCashUsd: this.getDailyCashUsd(now),
      };
    }

    // 3. Flat subscriptions ($0 marginal cash) — check critical quota floor
    if (est.billingTier === 'flat_subscription') {
      const remPct = quotaSnapshot?.remainingPercent;
      if (typeof remPct === 'number' && Number.isFinite(remPct) && remPct < qg.criticalRemainingPercent) {
        return {
          allowed: false,
          action: 'failover',
          reason: `subscription_quota_critical:${remPct}%<${qg.criticalRemainingPercent}%`,
          ...est,
          todayCashUsd: this.getDailyCashUsd(now),
        };
      }
      return {
        allowed: true,
        action: 'allow',
        reason: null,
        ...est,
        todayCashUsd: this.getDailyCashUsd(now),
      };
    }

    // 4. Cash API Enforcement (`est.billingTier === 'cash_api'`)
    const todayCashUsd = this.getDailyCashUsd(now);

    // Zero silent cash spillover under `subscription_first`!
    if (billingPolicy === 'subscription_first' && !userPinned && !turnConfirmed) {
      return {
        allowed: false,
        action: 'pause_and_ask',
        reason: 'no_silent_cash_under_subscription_first',
        ...est,
        todayCashUsd,
      };
    }

    // Block auto-selection of premium cash APIs (openai/gpt-6.3-astra, gpt-6.2-sol) unless explicitly pinned or unrestricted
    if (est.cashSubTier === 'premium' && !cg.allowPremiumCashAuto && !userPinned && billingPolicy !== 'unrestricted') {
      return {
        allowed: false,
        action: 'pause_and_ask',
        reason: 'premium_cash_model_requires_explicit_pin',
        ...est,
        todayCashUsd,
      };
    }

    // 272k OpenAI 2x Price Cliff Gate
    if (est.cliffTriggered && cg.blockOver272kCashCliff && !turnConfirmed) {
      return {
        allowed: false,
        action: 'block',
        reason: `openai_272k_price_cliff_exceeded:${totalContextTokens ?? (inputTokens + cachedInputTokens)}>272000`,
        ...est,
        todayCashUsd,
      };
    }

    // Balance depleted check (e.g., deepseek-official balance <= $0)
    if (quotaSnapshot?.kind === 'balance' && quotaSnapshot?.tone === 'critical') {
      return {
        allowed: false,
        action: 'block',
        reason: 'cash_api_balance_depleted',
        ...est,
        todayCashUsd,
      };
    }

    // Hard Daily USD Cap
    if (todayCashUsd + est.marginalCashUsd > cg.hardCapDailyUsd) {
      return {
        allowed: false,
        action: 'block',
        reason: `hard_daily_usd_cap_exceeded:$${(todayCashUsd + est.marginalCashUsd).toFixed(2)}>$${cg.hardCapDailyUsd.toFixed(2)}`,
        ...est,
        todayCashUsd,
      };
    }

    // Hard Monthly USD Cap (across day rollovers)
    const monthCashUsd = this.getMonthlyCashUsd(now);
    if (this.monthlyCapUsd !== null && monthCashUsd + est.marginalCashUsd > this.monthlyCapUsd) {
      return {
        allowed: false,
        action: 'block',
        reason: `hard_monthly_usd_cap_exceeded:$${(monthCashUsd + est.marginalCashUsd).toFixed(2)}>$${this.monthlyCapUsd.toFixed(2)}`,
        ...est,
        todayCashUsd,
        monthCashUsd,
      };
    }

    // Per-Turn Confirmation Threshold
    if (est.marginalCashUsd > cg.perTurnConfirmUsd && !turnConfirmed) {
      return {
        allowed: false,
        action: 'pause_and_ask',
        reason: `per_turn_confirm_threshold_exceeded:$${est.marginalCashUsd.toFixed(2)}>$${cg.perTurnConfirmUsd.toFixed(2)}`,
        ...est,
        todayCashUsd,
      };
    }

    // Soft Daily USD Warning (non-blocking)
    if (todayCashUsd + est.marginalCashUsd >= cg.softCapDailyUsd * 0.75) {
      return {
        allowed: true,
        action: 'warn',
        reason: `soft_daily_usd_cap_warning:$${(todayCashUsd + est.marginalCashUsd).toFixed(2)}/$${cg.softCapDailyUsd.toFixed(2)}`,
        ...est,
        todayCashUsd,
      };
    }

    return {
      allowed: true,
      action: 'allow',
      reason: null,
      ...est,
      todayCashUsd,
    };
  }
}
