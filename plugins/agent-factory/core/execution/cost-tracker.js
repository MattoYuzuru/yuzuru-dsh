/**
 * Live per-node, per-role, per-route token, USD, and subscription quota-delta telemetry tracker,
 * plus critical-path run progress & ETA estimation.
 * Reads native DSH `tokenUsage`, `@yuzuru/dsh-session-cost` (`yuzuruSessionCost`),
 * and `@local/dsh-model-quota` (`localModelQuota`) projections with graceful partial accounting.
 */

import { LIMIT_MODES, normalizeProviderQuotaLimits } from '../domain/schemas.js';
import { matchQuotaPoolForModel, resolveProviderQuotaLimit } from '../catalog/model-benchmarks.js';
import { getOptionalService } from '../shared/cordis-utils.js';

export const SESSION_COST_PROJECTION_KEY = 'yuzuruSessionCost';

const BUILTIN_FALLBACK_PRICES = Object.freeze([
  [/claude[-_.]?opus/i, { inputPerM: 15.0, outputPerM: 75.0, cachedInputPerM: 1.5 }],
  [/claude[-_.]?sonnet/i, { inputPerM: 3.0, outputPerM: 15.0, cachedInputPerM: 0.3 }],
  [/claude[-_.]?haiku/i, { inputPerM: 0.8, outputPerM: 4.0, cachedInputPerM: 0.08 }],
  [/gemini[-_.]?4[-_.]?(?:carbon|flash)|flash/i, { inputPerM: 0.15, outputPerM: 0.6, cachedInputPerM: 0.0375 }],
  [/gemini/i, { inputPerM: 1.25, outputPerM: 10.0, cachedInputPerM: 0.31 }],
  [/deepseek[-_.]?v4(?:\.\d+)?[-_.]?flash/i, { inputPerM: 0.14, outputPerM: 0.28, cachedInputPerM: 0.014 }],
  [/deepseek/i, { inputPerM: 0.55, outputPerM: 2.19, cachedInputPerM: 0.14 }],
  [/qwen/i, { inputPerM: 0.4, outputPerM: 1.6, cachedInputPerM: 0.08 }],
  [/glm/i, { inputPerM: 0.5, outputPerM: 2.0, cachedInputPerM: 0.1 }],
  [/gpt/i, { inputPerM: 2.5, outputPerM: 10.0, cachedInputPerM: 0.625 }],
]);

export function resolveModelPricing(ctx, modelId, providerId = null) {
  const model = String(modelId ?? '').trim();
  if (!model) return null;
  const pricingSvc = getOptionalService(ctx, 'modelPricing');
  if (pricingSvc && typeof pricingSvc.resolve === 'function') {
    try {
      const resolved = pricingSvc.resolve(model, providerId || undefined);
      if (resolved && resolved.matched) {
        return resolved;
      }
    } catch {
      // fall back cleanly to built-in minimal estimates
    }
  }
  for (const [re, rates] of BUILTIN_FALLBACK_PRICES) {
    if (re.test(model)) {
      return {
        matched: true,
        key: model,
        inputPerM: rates.inputPerM,
        outputPerM: rates.outputPerM,
        cachedInputPerM: rates.cachedInputPerM,
        currency: 'USD',
        source: 'agent-factory-fallback',
      };
    }
  }
  return null;
}

export function estimateUsageCost(ctx, { model = '', provider = '', usage = null } = {}) {
  if (!usage || !model) {
    return { costUsd: null, costComplete: false, source: null };
  }
  const uncachedIn = Math.max(0, Number(usage.uncachedInputTokens ?? usage.inputTokens ?? 0));
  const outTok = Math.max(0, Number(usage.outputTokens ?? 0));
  const cacheRead = Math.max(0, Number(usage.cacheReadTokens ?? usage.cachedInputTokens ?? 0));
  const cacheWrite = Math.max(0, Number(usage.cacheWriteTokens ?? 0));
  const reasoningTok = Math.max(0, Number(usage.reasoningTokens ?? 0));
  if (uncachedIn + outTok + cacheRead + cacheWrite + reasoningTok <= 0) {
    return { costUsd: null, costComplete: false, source: null };
  }

  const pricingSvc = getOptionalService(ctx, 'modelPricing');
  if (pricingSvc && typeof pricingSvc.priceUsage === 'function') {
    try {
      const priced = pricingSvc.priceUsage({
        model,
        ...(provider ? { provider } : {}),
        inputTokens: uncachedIn,
        outputTokens: outTok,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoningTok,
      });
      if (priced && priced.matched && Number.isFinite(priced.totalUsd)) {
        return { costUsd: priced.totalUsd, costComplete: true, source: 'modelPricing' };
      }
    } catch {
      // fall through to resolve / fallback
    }
  }

  const resolved = resolveModelPricing(ctx, model, provider);
  if (!resolved) {
    return { costUsd: null, costComplete: false, source: null };
  }
  const inputRate = Number(resolved.inputPerM ?? 0);
  const outputRate = Number(resolved.outputPerM ?? 0);
  const cachedRate = Number(resolved.cachedInputPerM ?? inputRate);
  const cacheWriteRate = Number(resolved.cacheWritePerM ?? inputRate);
  const reasoningRate = Number(resolved.reasoningPerM ?? outputRate);
  const totalUsd = (
    uncachedIn * inputRate
    + outTok * outputRate
    + cacheRead * cachedRate
    + cacheWrite * cacheWriteRate
    + reasoningTok * reasoningRate
  ) / 1_000_000;
  return {
    costUsd: Number.isFinite(totalUsd) ? Number(totalUsd.toFixed(8)) : null,
    costComplete: resolved.source !== 'agent-factory-fallback',
    source: resolved.source ?? 'modelPricing',
  };
}

const ROLE_WORKER_TURN_MS = Object.freeze({
  orchestrator: 90_000,
  scout: 90_000,
  architect: 150_000,
  lead: 140_000,
  researcher: 240_000,
  builder: 240_000,
  benchmark: 220_000,
  validator: 35_000,
  critic: 120_000,
  reviewer: 120_000,
  integrator: 210_000,
  synthesizer: 210_000,
  observer: 45_000,
  custom: 180_000,
});

const CONFIDENCE_SPREAD = Object.freeze({
  high: 0.20,
  medium: 0.30,
  low: 0.45,
  calibrating: 0.55,
});

const STATUS_RANK = Object.freeze({
  ok: 0,
  warning: 1,
  exceeded: 2,
});

function emptyBuckets() {
  return {
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
}

function addBuckets(target, delta) {
  if (!delta) return;
  for (const key of ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    const val = Number(delta[key] ?? 0);
    if (Number.isSafeInteger(val) && val > 0) target[key] += val;
  }
  target.totalTokens =
    target.uncachedInputTokens
    + target.outputTokens
    + target.cacheReadTokens
    + target.cacheWriteTokens;
}

function parsePositiveUsd(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parsePositiveTokens(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function normalizeWindowItem(w) {
  return {
    id: w?.id ?? null,
    window: w?.window ?? 'other',
    label: w?.label ?? null,
    remainingPercent: typeof w?.remainingPercent === 'number' && Number.isFinite(w.remainingPercent) ? w.remainingPercent : null,
    usedPercent: typeof w?.usedPercent === 'number' && Number.isFinite(w.usedPercent) ? w.usedPercent : null,
    nextResetTime: w?.nextResetTime ?? null,
    unitKind: w?.unitKind ?? null,
  };
}

function normalizeGroupKey(name, id, fallback = 'primary') {
  const raw = String(name ?? id ?? fallback).trim().toLowerCase();
  return raw || fallback;
}

function resolveWindowReading(windows, fallbackRemainingPercent, targetWindow) {
  const list = Array.isArray(windows) ? windows : [];
  if (targetWindow && targetWindow !== 'any' && list.length > 0) {
    const exact = list.find(w => w?.window === targetWindow && typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent));
    if (exact) {
      return {
        window: exact.window,
        percent: exact.remainingPercent,
        nextResetTime: exact.nextResetTime ?? null,
      };
    }
  }

  let bottleneck = null;
  for (const w of list) {
    if (typeof w?.remainingPercent !== 'number' || !Number.isFinite(w.remainingPercent)) continue;
    if (!bottleneck || w.remainingPercent < bottleneck.remainingPercent) bottleneck = w;
  }

  if (typeof fallbackRemainingPercent === 'number' && Number.isFinite(fallbackRemainingPercent)) {
    return {
      window: bottleneck?.window ?? (targetWindow || 'any'),
      percent: fallbackRemainingPercent,
      nextResetTime: bottleneck?.nextResetTime ?? null,
    };
  }
  if (bottleneck) {
    return {
      window: bottleneck.window ?? (targetWindow || 'any'),
      percent: bottleneck.remainingPercent,
      nextResetTime: bottleneck.nextResetTime ?? null,
    };
  }
  return {
    window: targetWindow || 'any',
    percent: null,
    nextResetTime: null,
  };
}

function evaluateLimitStatus(limit, currentPercent, deltaPercent) {
  if (!limit) return 'ok';
  // Explicit 0% allowed delta immediately blocks the provider (even before any spend occurs!)
  if (limit.maxDeltaPercent === 0) return 'exceeded';

  const deltaExceeded = limit.maxDeltaPercent < 100
    && typeof deltaPercent === 'number'
    && deltaPercent >= limit.maxDeltaPercent;
  const floorExceeded = limit.minRemainingPercent > 0
    && typeof currentPercent === 'number'
    && currentPercent <= limit.minRemainingPercent;
  if (deltaExceeded || floorExceeded) return 'exceeded';

  const deltaWarning = limit.maxDeltaPercent < 100
    && typeof deltaPercent === 'number'
    && (deltaPercent / limit.maxDeltaPercent) >= 0.75;
  const floorWarning = limit.minRemainingPercent > 0
    && typeof currentPercent === 'number'
    && currentPercent <= limit.minRemainingPercent + 5;
  if (deltaWarning || floorWarning) return 'warning';

  return 'ok';
}

function computePoolLimitRatio(limit, baselinePercent, currentPercent, deltaPercent) {
  if (!limit) return 0;
  if (limit.maxDeltaPercent === 0) return 1;
  let ratio = 0;
  if (limit.maxDeltaPercent > 0 && limit.maxDeltaPercent < 100 && typeof deltaPercent === 'number') {
    ratio = Math.max(ratio, deltaPercent / limit.maxDeltaPercent);
  }
  if (limit.minRemainingPercent > 0 && typeof currentPercent === 'number') {
    if (currentPercent <= limit.minRemainingPercent) {
      ratio = Math.max(ratio, 1);
    } else if (currentPercent <= limit.minRemainingPercent + 5) {
      ratio = Math.max(ratio, 0.8);
    } else if (typeof baselinePercent === 'number' && baselinePercent > limit.minRemainingPercent) {
      const consumedShare = (baselinePercent - currentPercent) / (baselinePercent - limit.minRemainingPercent);
      ratio = Math.max(ratio, Math.min(0.74, Math.max(0, consumedShare)));
    }
  }
  return ratio;
}

function worstStatus(a, b) {
  return (STATUS_RANK[b] ?? 0) > (STATUS_RANK[a] ?? 0) ? b : a;
}

/** Observe a settled child session's token usage and `yuzuruSessionCost` projection (falling back to `ctx.modelPricing`). */
export async function readChildSessionMetrics(ctx, sessionId, signal, route = null) {
  const sessionQuery = getOptionalService(ctx, 'sessionQuery');
  if (!sessionQuery?.observeSession || !sessionId) {
    return { usage: null, costUsd: null, costComplete: false, perRoute: [] };
  }
  let observation;
  try {
    observation = await sessionQuery.observeSession(sessionId, { signal });
    const values = observation?.projections?.values ?? {};
    const tu = values.tokenUsage;
    let usage = null;
    if (tu) {
      const buckets = {
        uncachedInputTokens: Number(tu.uncachedInputTokens ?? 0),
        outputTokens: Number(tu.outputTokens ?? 0),
        cacheReadTokens: Number(tu.cacheReadTokens ?? 0),
        cacheWriteTokens: Number(tu.cacheWriteTokens ?? 0),
        ...(Number.isSafeInteger(Number(tu.reasoningTokens)) && Number(tu.reasoningTokens) > 0
          ? { reasoningTokens: Number(tu.reasoningTokens) }
          : {}),
      };
      const totalTokens = buckets.uncachedInputTokens + buckets.outputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens;
      if (Number.isSafeInteger(totalTokens) && totalTokens >= 0) {
        usage = { ...buckets, totalTokens };
      }
    }

    const sc = values[SESSION_COST_PROJECTION_KEY];
    const priced = sc ? (sc.inheritedEventCount > 0 && sc.own ? sc.own : sc) : null;
    let costUsd = priced && Number.isFinite(priced.knownUsd) ? priced.knownUsd : null;
    let costComplete = Boolean(priced && priced.totalUsd !== null && Number.isFinite(priced.totalUsd));
    const perRoute = Array.isArray(priced?.perRoute) ? priced.perRoute : [];

    if (costUsd === null && usage && usage.totalTokens > 0) {
      const model = route?.model || observation?.header?.model || values?.model || '';
      const provider = route?.provider || observation?.header?.provider || values?.provider || '';
      if (model) {
        const est = estimateUsageCost(ctx, { model, provider, usage });
        if (est.costUsd !== null) {
          costUsd = est.costUsd;
          costComplete = est.costComplete;
        }
      }
    }

    return { usage, costUsd, costComplete, perRoute };
  } catch {
    return { usage: null, costUsd: null, costComplete: false, perRoute: [] };
  } finally {
    try {
      observation?.[Symbol.dispose]?.();
    } catch {
      // ignore disposal errors
    }
  }
}

export class RunCostTracker {
  constructor({
    limitMode = 'none',
    budgetUsd = null,
    maxTokens = null,
    providerQuotaLimits = {},
    initialQuotaOverview = null,
    initialTelemetry = null,
    ctx = null,
  } = {}) {
    this.ctx = ctx;
    this.limitMode = LIMIT_MODES.includes(limitMode) ? limitMode : 'none';
    this.budgetUsd = parsePositiveUsd(budgetUsd);
    this.maxTokens = parsePositiveTokens(maxTokens);
    this.providerQuotaLimits = normalizeProviderQuotaLimits(providerQuotaLimits);

    this.totalUsd = 0;
    this.costIncomplete = false;
    this.buckets = emptyBuckets();
    this.byRole = {};
    this.byRoute = {};
    this.byNode = {};
    this.childSessionIds = new Set();
    this.inFlightOverlays = new Map();
    this.inheritedChildSessionCount = 0;
    this.softWarningEmitted = false;

    /** @type {Map<string, { overall: number|null, byWindow: Record<string, number>, byGroup: Record<string, { overall: number|null, byWindow: Record<string, number> }> }>} */
    this.quotaBaselines = new Map();
    /** @type {Map<string, string>} alias / cacheKey / id -> canonical providerId */
    this.quotaAliasIndex = new Map();
    this.quotaUsage = {};
    this._lastQuotaOverview = null;

    if (initialTelemetry && typeof initialTelemetry === 'object') {
      this._hydrateFromTelemetry(initialTelemetry);
    }

    if (initialQuotaOverview) {
      this.updateQuotaSnapshot(initialQuotaOverview);
    }
  }

  _hydrateFromTelemetry(tele) {
    if (typeof tele.totalUsd === 'number' && Number.isFinite(tele.totalUsd) && tele.totalUsd >= 0) {
      this.totalUsd = tele.totalUsd;
    }
    if (typeof tele.costIncomplete === 'boolean') {
      this.costIncomplete = tele.costIncomplete;
    }
    if (tele.buckets && typeof tele.buckets === 'object') {
      addBuckets(this.buckets, tele.buckets);
    }
    if (tele.byRole && typeof tele.byRole === 'object') {
      this.byRole = structuredClone(tele.byRole);
    }
    if (tele.byRoute && typeof tele.byRoute === 'object') {
      this.byRoute = structuredClone(tele.byRoute);
    }
    if (tele.byNode && typeof tele.byNode === 'object') {
      this.byNode = structuredClone(tele.byNode);
    }
    if (Number.isSafeInteger(tele.childSessionCount) && tele.childSessionCount > 0) {
      this.inheritedChildSessionCount = tele.childSessionCount;
    }

    if (tele.quotaUsage && typeof tele.quotaUsage === 'object') {
      const reconstructedProviders = [];
      for (const [id, entry] of Object.entries(tele.quotaUsage)) {
        if (!entry || typeof entry !== 'object') continue;
        const canonicalId = String(entry.id || id);
        const baselineKey = entry.cacheKey || canonicalId;
        const baseline = { overall: null, byWindow: {}, byGroup: {} };

        if (typeof entry.baselinePercent === 'number' && Number.isFinite(entry.baselinePercent)) {
          baseline.overall = entry.baselinePercent;
          if (entry.window) baseline.byWindow[entry.window] = entry.baselinePercent;
        }
        const primaryGroupKey = normalizeGroupKey(entry.activeGroup, null, 'primary');
        baseline.byGroup[primaryGroupKey] = {
          overall: typeof entry.baselinePercent === 'number' ? entry.baselinePercent : null,
          byWindow: entry.window && typeof entry.baselinePercent === 'number' ? { [entry.window]: entry.baselinePercent } : {},
        };

        if (Array.isArray(entry.secondaryGroups)) {
          for (const g of entry.secondaryGroups) {
            if (!g || typeof g !== 'object') continue;
            const gKey = normalizeGroupKey(g.name, g.id, 'group');
            baseline.byGroup[gKey] = {
              overall: typeof g.baselinePercent === 'number' && Number.isFinite(g.baselinePercent) ? g.baselinePercent : null,
              byWindow: g.window && typeof g.baselinePercent === 'number' && Number.isFinite(g.baselinePercent)
                ? { [g.window]: g.baselinePercent }
                : {},
            };
          }
        }

        this.quotaBaselines.set(baselineKey, baseline);
        this.quotaUsage[canonicalId] = structuredClone(entry);
        this._indexAliases(canonicalId, entry.aliases, entry.cacheKey);

        reconstructedProviders.push({
          id: canonicalId,
          name: entry.name ?? canonicalId,
          adapter: entry.adapter ?? null,
          cacheKey: entry.cacheKey ?? null,
          aliases: Array.isArray(entry.aliases) ? [...entry.aliases] : [canonicalId],
          activeGroup: entry.activeGroup ?? null,
          kind: entry.kind ?? null,
          remainingPercent: entry.currentPercent ?? null,
          balanceText: entry.balanceText ?? null,
          tone: entry.tone ?? 'neutral',
          windows: Array.isArray(entry.windows) ? structuredClone(entry.windows) : [],
          secondaryGroups: Array.isArray(entry.secondaryGroups) ? structuredClone(entry.secondaryGroups) : [],
        });
      }
      if (reconstructedProviders.length > 0) {
        this._lastQuotaOverview = { providers: reconstructedProviders };
        // Re-evaluate restored quota entries against the active `providerQuotaLimits`
        this.updateQuotaSnapshot(this._lastQuotaOverview);
      }
    }
  }

  _indexAliases(canonicalId, aliases = [], cacheKey = null) {
    this.quotaAliasIndex.set(canonicalId, canonicalId);
    if (Array.isArray(aliases)) {
      for (const a of aliases) {
        if (a) this.quotaAliasIndex.set(String(a), canonicalId);
      }
    }
    if (cacheKey) {
      this.quotaAliasIndex.set(String(cacheKey), canonicalId);
    }
  }

  _ensureBaseline(baselineKey) {
    let baseline = this.quotaBaselines.get(baselineKey);
    if (!baseline) {
      baseline = { overall: null, byWindow: {}, byGroup: {} };
      this.quotaBaselines.set(baselineKey, baseline);
    }
    if (!baseline.byGroup) baseline.byGroup = {};
    return baseline;
  }

  _recordGroupBaseline(baseline, groupKey, windows, fallbackRemaining) {
    let gb = baseline.byGroup[groupKey];
    if (!gb) {
      gb = { overall: null, byWindow: {} };
      baseline.byGroup[groupKey] = gb;
    }
    if (gb.overall === null && typeof fallbackRemaining === 'number' && Number.isFinite(fallbackRemaining)) {
      gb.overall = fallbackRemaining;
    }
    for (const w of windows) {
      if (w?.window && gb.byWindow[w.window] === undefined && typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent)) {
        gb.byWindow[w.window] = w.remainingPercent;
      }
    }
    if (gb.overall === null) {
      const vals = Object.values(gb.byWindow);
      if (vals.length > 0) gb.overall = Math.min(...vals);
    }
    return gb;
  }

  /**
   * Capture initial quota baseline (on first sight per provider/window AND secondary group)
   * and refresh live per-provider & per-pool delta/floor status from `@local/dsh-model-quota`.
   */
  updateQuotaSnapshot(quotaOverview) {
    if (!quotaOverview) return this.snapshot();
    const providers = Array.isArray(quotaOverview)
      ? quotaOverview
      : (Array.isArray(quotaOverview.providers) ? quotaOverview.providers : []);
    this._lastQuotaOverview = { providers: structuredClone(providers) };

    for (const p of providers) {
      if (!p || !p.id) continue;
      const id = String(p.id);
      const cacheKey = p.cacheKey ? String(p.cacheKey) : null;
      const aliases = [...new Set([id, ...(Array.isArray(p.aliases) ? p.aliases.map(String).filter(Boolean) : [])])];
      this._indexAliases(id, aliases, cacheKey);

      const windows = Array.isArray(p.windows) ? p.windows.map(normalizeWindowItem) : [];
      const rawSecondary = Array.isArray(p.secondaryGroups) ? p.secondaryGroups : [];

      const baselineKey = cacheKey || id;
      const baseline = this._ensureBaseline(baselineKey);
      if (baseline.overall === null && typeof p.remainingPercent === 'number' && Number.isFinite(p.remainingPercent)) {
        baseline.overall = p.remainingPercent;
      }
      for (const w of windows) {
        if (w?.window && baseline.byWindow[w.window] === undefined && typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent)) {
          baseline.byWindow[w.window] = w.remainingPercent;
        }
      }

      const primaryGroupKey = normalizeGroupKey(p.activeGroup, null, 'primary');
      const primaryGroupBaseline = this._recordGroupBaseline(baseline, primaryGroupKey, windows, p.remainingPercent);

      const limit = resolveProviderQuotaLimit(id, { id, aliases, cacheKey }, this.providerQuotaLimits);
      const targetWindow = limit?.window ?? 'weekly';

      // Evaluate primary pool
      const reading = resolveWindowReading(windows, p.remainingPercent, targetWindow);
      const currentPercent = reading.percent;
      // Re-anchor baseline upward if a quota window reset mid-run (e.g. 5h window jumped from 10% -> 100%)
      let baselinePercent = (reading.window && primaryGroupBaseline.byWindow[reading.window] !== undefined)
        ? primaryGroupBaseline.byWindow[reading.window]
        : (reading.window && baseline.byWindow[reading.window] !== undefined
          ? baseline.byWindow[reading.window]
          : (primaryGroupBaseline.overall ?? baseline.overall ?? currentPercent));
      if (typeof currentPercent === 'number' && typeof baselinePercent === 'number' && currentPercent > baselinePercent + 5) {
        baselinePercent = currentPercent;
        if (reading.window) {
          primaryGroupBaseline.byWindow[reading.window] = currentPercent;
          baseline.byWindow[reading.window] = currentPercent;
        }
        primaryGroupBaseline.overall = currentPercent;
      }

      const deltaPercent = (typeof baselinePercent === 'number' && typeof currentPercent === 'number')
        ? Math.max(0, Math.round((baselinePercent - currentPercent) * 100) / 100)
        : null;

      const primaryStatus = evaluateLimitStatus(limit, currentPercent, deltaPercent);

      // Evaluate every secondary group pool (e.g. Antigravity's "Claude and GPT models")
      let aggregateStatus = primaryStatus;
      const secondaryGroups = rawSecondary.map((g, idx) => {
        const gWindows = Array.isArray(g?.windows) ? g.windows.map(normalizeWindowItem) : [];
        const gKey = normalizeGroupKey(g?.name, g?.id, `group-${idx}`);
        const gBase = this._recordGroupBaseline(baseline, gKey, gWindows, null);
        const gReading = resolveWindowReading(gWindows, null, targetWindow);
        const gCurrent = gReading.percent;
        let gBaselinePercent = (gReading.window && gBase.byWindow[gReading.window] !== undefined)
          ? gBase.byWindow[gReading.window]
          : (gBase.overall ?? gCurrent);
        if (typeof gCurrent === 'number' && typeof gBaselinePercent === 'number' && gCurrent > gBaselinePercent + 5) {
          gBaselinePercent = gCurrent;
          if (gReading.window) gBase.byWindow[gReading.window] = gCurrent;
          gBase.overall = gCurrent;
        }
        const gDelta = (typeof gBaselinePercent === 'number' && typeof gCurrent === 'number')
          ? Math.max(0, Math.round((gBaselinePercent - gCurrent) * 100) / 100)
          : null;
        const gStatus = evaluateLimitStatus(limit, gCurrent, gDelta);
        aggregateStatus = worstStatus(aggregateStatus, gStatus);
        return {
          id: g?.id ?? null,
          name: g?.name ?? null,
          modelsSummary: g?.modelsSummary ?? null,
          window: gReading.window,
          baselinePercent: typeof gBaselinePercent === 'number' ? gBaselinePercent : null,
          currentPercent: typeof gCurrent === 'number' ? gCurrent : null,
          deltaPercent: gDelta,
          nextResetTime: gReading.nextResetTime,
          status: gStatus,
          windows: gWindows,
        };
      });

      this.quotaUsage[id] = {
        id,
        name: p.name ?? id,
        adapter: p.adapter ?? null,
        cacheKey,
        aliases,
        activeGroup: p.activeGroup ?? null,
        kind: p.kind ?? null,
        window: reading.window,
        baselinePercent: typeof baselinePercent === 'number' ? baselinePercent : null,
        currentPercent: typeof currentPercent === 'number' ? currentPercent : null,
        deltaPercent,
        maxDeltaPercent: limit ? limit.maxDeltaPercent : 100,
        minRemainingPercent: limit ? limit.minRemainingPercent : 0,
        nextResetTime: reading.nextResetTime,
        balanceText: p.balanceText ?? p.balance?.formatted ?? null,
        tone: p.tone ?? 'neutral',
        status: aggregateStatus,
        primaryStatus,
        windows,
        secondaryGroups,
      };
    }

    return this.snapshot();
  }

  /**
   * Look up live tracked quota for a specific `(providerId, modelId)` route,
   * resolving sibling aliases (`zai-54` -> `zai`, `openai-codex` -> `codex`) and
   * multi-pool `secondaryGroups` (e.g. Antigravity Gemini vs Claude/GPT pools).
   */
  getQuotaForRoute(providerId, modelId = null) {
    if (!providerId) return null;
    const key = String(providerId);
    const canonicalId = this.quotaAliasIndex.get(key) ?? key;
    const usage = this.quotaUsage[canonicalId];
    if (!usage) {
      // Check if directly blocked by a `maxDeltaPercent === 0` rule before any snapshot arrived
      const directLimit = this.providerQuotaLimits[key];
      if (directLimit && directLimit.maxDeltaPercent === 0) {
        return {
          id: key,
          canonicalId: key,
          name: key,
          poolName: null,
          window: directLimit.window,
          baselinePercent: null,
          currentPercent: null,
          deltaPercent: 0,
          maxDeltaPercent: 0,
          minRemainingPercent: directLimit.minRemainingPercent,
          nextResetTime: null,
          status: 'exceeded',
          windows: [],
        };
      }
      return null;
    }

    if (modelId && Array.isArray(usage.secondaryGroups) && usage.secondaryGroups.length > 0) {
      const pool = matchQuotaPoolForModel(usage, modelId);
      if (pool && !pool.isPrimary) {
        const matchedGroup = usage.secondaryGroups.find(
          g => (pool.id && g.id === pool.id) || (pool.name && g.name === pool.name),
        );
        if (matchedGroup) {
          return {
            id: key,
            canonicalId,
            name: usage.name,
            adapter: usage.adapter,
            cacheKey: usage.cacheKey,
            aliases: [...(usage.aliases ?? [canonicalId])],
            poolName: matchedGroup.name,
            window: matchedGroup.window,
            baselinePercent: matchedGroup.baselinePercent,
            currentPercent: matchedGroup.currentPercent,
            deltaPercent: matchedGroup.deltaPercent,
            maxDeltaPercent: usage.maxDeltaPercent,
            minRemainingPercent: usage.minRemainingPercent,
            nextResetTime: matchedGroup.nextResetTime,
            status: matchedGroup.status,
            windows: structuredClone(matchedGroup.windows ?? []),
          };
        }
      }
    }

    return {
      id: key,
      canonicalId,
      name: usage.name,
      adapter: usage.adapter,
      cacheKey: usage.cacheKey,
      aliases: [...(usage.aliases ?? [canonicalId])],
      poolName: usage.activeGroup,
      window: usage.window,
      baselinePercent: usage.baselinePercent,
      currentPercent: usage.currentPercent,
      deltaPercent: usage.deltaPercent,
      maxDeltaPercent: usage.maxDeltaPercent,
      minRemainingPercent: usage.minRemainingPercent,
      nextResetTime: usage.nextResetTime,
      status: usage.primaryStatus ?? usage.status,
      windows: structuredClone(usage.windows ?? []),
    };
  }

  /** Live-edit run limit mode, USD/token caps, or per-provider quota rules while running or paused. */
  updateLimits({ limitMode, budgetUsd, maxTokens, providerQuotaLimits } = {}) {
    if (limitMode !== undefined && LIMIT_MODES.includes(limitMode)) {
      this.limitMode = limitMode;
    }
    if (budgetUsd !== undefined) {
      this.budgetUsd = parsePositiveUsd(budgetUsd);
    }
    if (maxTokens !== undefined) {
      this.maxTokens = parsePositiveTokens(maxTokens);
    }
    if (providerQuotaLimits !== undefined) {
      this.providerQuotaLimits = normalizeProviderQuotaLimits(providerQuotaLimits);
      if (this._lastQuotaOverview) {
        this.updateQuotaSnapshot(this._lastQuotaOverview);
      }
    }
    if (this.budgetStatus().state === 'ok') {
      this.softWarningEmitted = false;
    }
    return this.snapshot();
  }

  setInFlightOverlay(sessionId, { nodeId, role, route, usage = null, costUsd = null, costComplete = true, durationMs = 0 } = {}) {
    if (!sessionId || this.childSessionIds.has(sessionId)) return false;
    const prev = this.inFlightOverlays.get(sessionId);
    const nextTokens = Number(usage?.totalTokens ?? 0);
    const nextUsd = (costUsd !== null && Number.isFinite(costUsd) && costUsd >= 0) ? costUsd : null;
    if (prev
      && Number(prev.usage?.totalTokens ?? 0) === nextTokens
      && prev.costUsd === nextUsd
      && Math.abs((prev.durationMs ?? 0) - Math.max(0, durationMs)) < 5000) {
      return false;
    }
    this.inFlightOverlays.set(sessionId, {
      nodeId: nodeId ?? null,
      role: role || 'custom',
      route: route ? { ...route } : {},
      usage: usage ? { ...usage } : null,
      costUsd: nextUsd,
      costComplete: Boolean(costComplete),
      durationMs: Math.max(0, Number(durationMs) || 0),
    });
    return true;
  }

  clearInFlightOverlay(sessionId) {
    if (!sessionId) return;
    this.inFlightOverlays.delete(sessionId);
  }

  /**
   * Flush all remaining in-flight live telemetry overlays into permanent run totals
   * (called on stop/cancel/dispose so active spend like $2.55 never vanishes!).
   */
  finalizeInFlight() {
    if (this.inFlightOverlays.size === 0) return this.snapshot();
    const pending = [...this.inFlightOverlays.entries()];
    for (const [sid, ov] of pending) {
      if (this.childSessionIds.has(sid)) {
        this.inFlightOverlays.delete(sid);
        continue;
      }
      this.record({
        nodeId: ov.nodeId,
        role: ov.role,
        route: ov.route,
        childSessionId: sid,
        usage: ov.usage,
        costUsd: ov.costUsd,
        costComplete: ov.costComplete,
        durationMs: ov.durationMs,
      });
    }
    return this.snapshot();
  }

  /** Increment a node's respawn counter without tainting `costIncomplete`. */
  recordRespawn(nodeId, role = 'custom') {
    if (!nodeId) return this.snapshot();
    if (!this.byNode[nodeId]) {
      this.byNode[nodeId] = { nodeId, role: role || 'custom', usd: 0, buckets: emptyBuckets(), attempts: 0, durationMs: 0, rejects: 0, respawns: 0 };
    }
    this.byNode[nodeId].respawns += 1;
    return this.snapshot();
  }

  _inFlightTotals() {
    let usd = 0;
    let totalTokens = 0;
    for (const ov of this.inFlightOverlays.values()) {
      if (ov.costUsd !== null && Number.isFinite(ov.costUsd) && ov.costUsd > 0) usd += ov.costUsd;
      if (ov.usage) {
        totalTokens
          += Math.max(0, Number(ov.usage.uncachedInputTokens ?? 0))
          + Math.max(0, Number(ov.usage.outputTokens ?? 0))
          + Math.max(0, Number(ov.usage.cacheReadTokens ?? 0))
          + Math.max(0, Number(ov.usage.cacheWriteTokens ?? 0));
      }
    }
    return { usd, totalTokens };
  }

  record({ nodeId, role, route, childSessionId = null, usage = null, costUsd = null, costComplete = true, durationMs = 0, rejected = false, respawned = false, estimatedTokens = 0 }) {
    if (childSessionId) {
      this.inFlightOverlays.delete(childSessionId);
      this.childSessionIds.add(childSessionId);
    }

    const safeRole = role || 'custom';
    const routeKey = `${route?.provider || 'default'}/${route?.model || 'default'}::${route?.reasoningEffort || 'auto'}`;

    if (!this.byRole[safeRole]) {
      this.byRole[safeRole] = { role: safeRole, usd: 0, buckets: emptyBuckets(), invocations: 0, durationMs: 0 };
    }
    if (!this.byRoute[routeKey]) {
      this.byRoute[routeKey] = {
        key: routeKey,
        provider: route?.provider || 'default',
        model: route?.model || 'default',
        reasoningEffort: route?.reasoningEffort || 'auto',
        usd: 0,
        buckets: emptyBuckets(),
        invocations: 0,
        durationMs: 0,
      };
    }
    if (nodeId && !this.byNode[nodeId]) {
      this.byNode[nodeId] = { nodeId, role: safeRole, usd: 0, buckets: emptyBuckets(), attempts: 0, durationMs: 0, rejects: 0, respawns: 0 };
    }

    const rEntry = this.byRole[safeRole];
    const rtEntry = this.byRoute[routeKey];
    const nEntry = nodeId ? this.byNode[nodeId] : null;

    rEntry.invocations += 1;
    rtEntry.invocations += 1;
    rEntry.durationMs += Math.max(0, durationMs);
    rtEntry.durationMs += Math.max(0, durationMs);
    if (nEntry) {
      nEntry.attempts += 1;
      nEntry.durationMs += Math.max(0, durationMs);
      if (rejected) nEntry.rejects += 1;
      if (respawned) nEntry.respawns += 1;
    }

    let effectiveUsage = usage;
    if ((!effectiveUsage || effectiveUsage.totalTokens === 0) && route?.transport === 'external-cli' && Number.isSafeInteger(estimatedTokens) && estimatedTokens > 0) {
      effectiveUsage = { uncachedInputTokens: 0, outputTokens: estimatedTokens, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: estimatedTokens };
    }

    if (effectiveUsage) {
      addBuckets(this.buckets, effectiveUsage);
      addBuckets(rEntry.buckets, effectiveUsage);
      addBuckets(rtEntry.buckets, effectiveUsage);
      if (nEntry) addBuckets(nEntry.buckets, effectiveUsage);
    }

    let effectiveCostUsd = costUsd;
    let effectiveCostComplete = costComplete;
    if ((effectiveCostUsd === null || effectiveCostUsd === undefined) && this.ctx && effectiveUsage && route?.model) {
      const est = estimateUsageCost(this.ctx, {
        model: route.model,
        provider: route.provider,
        usage: effectiveUsage,
      });
      if (est.costUsd !== null) {
        effectiveCostUsd = est.costUsd;
        effectiveCostComplete = est.costComplete;
      }
    }

    if (effectiveCostUsd !== null && Number.isFinite(effectiveCostUsd) && effectiveCostUsd >= 0) {
      this.totalUsd += effectiveCostUsd;
      rEntry.usd += effectiveCostUsd;
      rtEntry.usd += effectiveCostUsd;
      if (nEntry) nEntry.usd += effectiveCostUsd;
      if (!effectiveCostComplete) this.costIncomplete = true;
    } else {
      this.costIncomplete = true;
    }

    return this.snapshot();
  }

  budgetStatus() {
    const mode = this.limitMode;

    // `none` mode is strictly unlimited — passively tracks all tokens/USD/quota without ever blocking runs
    if (mode === 'none') {
      return { state: 'ok', ratio: 0, reason: null, mode: 'none', exceededProviders: [] };
    }

    const inFlight = this._inFlightTotals();
    const effectiveTokens = this.buckets.totalTokens + inFlight.totalTokens;
    const effectiveUsd = this.totalUsd + inFlight.usd;
    const tokRatio = this.maxTokens ? effectiveTokens / this.maxTokens : 0;
    const tokExceeded = Boolean(this.maxTokens && effectiveTokens >= this.maxTokens);
    const tokWarning = !tokExceeded && tokRatio >= 0.75;

    if (mode === 'quota') {
      const exceededSet = new Set();
      const warningProviders = [];
      let maxQuotaRatio = 0;

      for (const [limitKey, limit] of Object.entries(this.providerQuotaLimits)) {
        const canonicalId = this.quotaAliasIndex.get(limitKey) ?? limitKey;
        const usage = this.quotaUsage[canonicalId];

        const addWithAliases = () => {
          exceededSet.add(limitKey);
          if (usage) {
            exceededSet.add(usage.id);
            for (const alias of usage.aliases ?? []) {
              if (alias) exceededSet.add(alias);
            }
          }
        };

        // Explicit 0% quota allowance immediately marks provider & all its sibling aliases exceeded
        if (limit.maxDeltaPercent === 0) {
          addWithAliases();
          maxQuotaRatio = Math.max(maxQuotaRatio, 1);
          continue;
        }

        if (!usage) continue;

        let providerRatio = computePoolLimitRatio(limit, usage.baselinePercent, usage.currentPercent, usage.deltaPercent);
        for (const g of usage.secondaryGroups ?? []) {
          providerRatio = Math.max(
            providerRatio,
            computePoolLimitRatio(limit, g.baselinePercent, g.currentPercent, g.deltaPercent),
          );
        }

        maxQuotaRatio = Math.max(maxQuotaRatio, providerRatio);
        if (usage.status === 'exceeded') {
          addWithAliases();
        } else if (usage.status === 'warning') {
          warningProviders.push(usage.id);
        }
      }

      const exceededProviders = [...exceededSet];
      const combinedRatio = Math.max(maxQuotaRatio, tokRatio);
      if (exceededProviders.length > 0 || tokExceeded) {
        return {
          state: 'exceeded',
          ratio: Math.max(combinedRatio, 1),
          reason: exceededProviders.length > 0 ? 'quota-limit' : 'token-budget',
          mode,
          exceededProviders,
        };
      }
      if (warningProviders.length > 0 || tokWarning) {
        return {
          state: 'warning',
          ratio: Math.max(combinedRatio, 0.75),
          reason: warningProviders.length > 0 ? 'quota-limit' : 'token-budget',
          mode,
          exceededProviders: [],
        };
      }
      return { state: 'ok', ratio: combinedRatio, reason: null, mode, exceededProviders: [] };
    }

    // mode === 'api-usd'
    const usdRatio = this.budgetUsd ? effectiveUsd / this.budgetUsd : 0;
    const usdExceeded = Boolean(this.budgetUsd && effectiveUsd >= this.budgetUsd);
    const maxRatio = Math.max(usdRatio, tokRatio);
    if (usdExceeded || tokExceeded) {
      const reason = usdExceeded && (!tokExceeded || usdRatio >= tokRatio) ? 'usd-budget' : 'token-budget';
      return { state: 'exceeded', ratio: maxRatio, reason, mode, exceededProviders: [] };
    }
    if (maxRatio >= 0.75) {
      return { state: 'warning', ratio: maxRatio, reason: usdRatio >= tokRatio ? 'usd-budget' : 'token-budget', mode, exceededProviders: [] };
    }
    return { state: 'ok', ratio: maxRatio, reason: null, mode, exceededProviders: [] };
  }

  snapshot() {
    const buckets = { ...this.buckets };
    const cloneBucketMap = (src) => {
      const out = {};
      for (const [k, v] of Object.entries(src)) {
        out[k] = v && typeof v === 'object'
          ? { ...v, ...(v.buckets ? { buckets: { ...v.buckets } } : {}) }
          : v;
      }
      return out;
    };
    const byRole = cloneBucketMap(this.byRole);
    const byRoute = cloneBucketMap(this.byRoute);
    const byNode = cloneBucketMap(this.byNode);
    let totalUsd = this.totalUsd;
    let costIncomplete = this.costIncomplete;

    for (const [sid, ov] of this.inFlightOverlays.entries()) {
      if (this.childSessionIds.has(sid)) continue;
      const safeRole = ov.role || 'custom';
      const routeKey = `${ov.route?.provider || 'default'}/${ov.route?.model || 'default'}::${ov.route?.reasoningEffort || 'auto'}`;
      if (!byRole[safeRole]) {
        byRole[safeRole] = { role: safeRole, usd: 0, buckets: emptyBuckets(), invocations: 0, durationMs: 0 };
      }
      if (!byRoute[routeKey]) {
        byRoute[routeKey] = {
          key: routeKey,
          provider: ov.route?.provider || 'default',
          model: ov.route?.model || 'default',
          reasoningEffort: ov.route?.reasoningEffort || 'auto',
          usd: 0,
          buckets: emptyBuckets(),
          invocations: 0,
          durationMs: 0,
        };
      }
      if (ov.nodeId && !byNode[ov.nodeId]) {
        byNode[ov.nodeId] = { nodeId: ov.nodeId, role: safeRole, usd: 0, buckets: emptyBuckets(), attempts: 0, durationMs: 0, rejects: 0, respawns: 0 };
      }
      const rEntry = byRole[safeRole];
      const rtEntry = byRoute[routeKey];
      const nEntry = ov.nodeId ? byNode[ov.nodeId] : null;
      rEntry.durationMs += Math.max(0, ov.durationMs);
      rtEntry.durationMs += Math.max(0, ov.durationMs);
      if (nEntry) nEntry.durationMs += Math.max(0, ov.durationMs);
      if (ov.usage) {
        addBuckets(buckets, ov.usage);
        addBuckets(rEntry.buckets, ov.usage);
        addBuckets(rtEntry.buckets, ov.usage);
        if (nEntry) addBuckets(nEntry.buckets, ov.usage);
      }
      if (ov.costUsd !== null && Number.isFinite(ov.costUsd) && ov.costUsd >= 0) {
        totalUsd += ov.costUsd;
        rEntry.usd += ov.costUsd;
        rtEntry.usd += ov.costUsd;
        if (nEntry) nEntry.usd += ov.costUsd;
        if (!ov.costComplete) costIncomplete = true;
      }
    }

    const inputTotal = buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens;
    const cacheHitRatio = inputTotal > 0 ? buckets.cacheReadTokens / inputTotal : 0;
    return {
      limitMode: this.limitMode,
      providerQuotaLimits: structuredClone(this.providerQuotaLimits),
      quotaUsage: structuredClone(this.quotaUsage),
      totalUsd: Number(totalUsd.toFixed(6)),
      costIncomplete,
      budgetUsd: this.budgetUsd,
      maxTokens: this.maxTokens,
      budgetStatus: this.budgetStatus(),
      buckets,
      cacheHitRatio: Number(cacheHitRatio.toFixed(4)),
      childSessionCount: this.inheritedChildSessionCount + this.childSessionIds.size + this.inFlightOverlays.size,
      byRole,
      byRoute,
      byNode,
      updatedAt: Date.now(),
    };
  }
}

function effortMultiplier(reasoningEffort) {
  const eff = String(reasoningEffort ?? '').trim().toLowerCase();
  if (!eff || eff === 'medium' || eff === 'auto') return 1.0;
  if (eff === 'off' || eff === 'none' || eff === 'minimal' || eff === 'low') return 0.7;
  if (eff === 'high') return 1.4;
  if (eff === 'xhigh' || eff === 'max' || eff === 'ultra') return 1.85;
  return 1.0;
}

function transportMultiplier(transport) {
  const tr = String(transport ?? '').trim().toLowerCase();
  if (tr === 'external-cli' || tr === 'external-subagent') return 1.25;
  return 1.0;
}

function isDeterministicNode(node) {
  return node?.role === 'validator' || node?.toolProfile === 'deterministic';
}

function workerTurnPriorMs(node) {
  const base = ROLE_WORKER_TURN_MS[node?.role] ?? ROLE_WORKER_TURN_MS.custom;
  if (isDeterministicNode(node)) return base;
  return Math.round(base * effortMultiplier(node?.route?.reasoningEffort) * transportMultiplier(node?.route?.transport));
}

function criticTurnPriorMs(node) {
  if (!node?.ralph?.enabled || isDeterministicNode(node)) return 0;
  const criticRoute = node.ralph.criticRoute ?? node.route;
  return Math.round(
    ROLE_WORKER_TURN_MS.critic
    * effortMultiplier(criticRoute?.reasoningEffort)
    * transportMultiplier(criticRoute?.transport),
  );
}

function singleRoundPriorMs(node) {
  return workerTurnPriorMs(node) + criticTurnPriorMs(node);
}

function expectedRoundsForNode(node, calibratedRalphRounds = 2.0) {
  if (!node?.ralph?.enabled || isDeterministicNode(node)) return 1;
  const maxRounds = Math.max(1, Number(node.ralph.maxRounds ?? 3));
  return Math.max(1, Math.min(maxRounds, calibratedRalphRounds));
}

function isSubstantiveCompletedAttempt(attempt) {
  if (!attempt || typeof attempt !== 'object') return false;
  if (!attempt.status || attempt.status === 'running') return false;
  if (attempt.status === 'failed') {
    if (Number.isFinite(attempt.startedAt) && Number.isFinite(attempt.endedAt)) {
      return (attempt.endedAt - attempt.startedAt) >= 15_000;
    }
    return false;
  }
  return true;
}

function robustRatioCenter(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return 1.0;
  if (n === 1) return sorted[0];
  if (n === 2) return (sorted[0] + sorted[1]) / 2;
  if (n <= 4) {
    const mid = Math.floor(n / 2);
    return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  const trim = Math.max(1, Math.floor(n * 0.2));
  const core = sorted.slice(trim, n - trim);
  return core.reduce((a, b) => a + b, 0) / core.length;
}

/**
 * Resolve the start timestamp of the node's CURRENT active attempt, ignoring stale/orphaned
 * `running` spans or attempts left behind before retries.
 */
function resolveNodeActiveStart(node, timeline) {
  const attempts = Array.isArray(node?.attempts) ? node.attempts : [];
  if (attempts.length > 0) {
    let maxSeenStart = -Infinity;
    let latestAttempt = null;
    for (const a of attempts) {
      if (a && Number.isFinite(a.startedAt) && a.startedAt >= maxSeenStart) {
        maxSeenStart = a.startedAt;
        latestAttempt = a;
      }
    }
    if (latestAttempt) {
      // Prefer a live running attempt only if it is the newest attempt (not orphaned by later attempts)
      if (latestAttempt.status === 'running' && !Number.isFinite(latestAttempt.endedAt)) {
        return latestAttempt.startedAt;
      }
      // Latest attempt already finished (between rounds/retries) — anchor to phase update or attempt end, never an orphaned older span
      if (Number.isFinite(node?.currentPhase?.updatedAt) && node.currentPhase.updatedAt >= latestAttempt.startedAt) {
        return node.currentPhase.updatedAt;
      }
      if (Number.isFinite(latestAttempt.endedAt)) {
        return latestAttempt.endedAt;
      }
      return latestAttempt.startedAt;
    }
  }

  if (Array.isArray(timeline)) {
    let bestOpen = null;
    let latestClosedEnd = -Infinity;
    for (const span of timeline) {
      if (span?.nodeId !== node?.id || !Number.isFinite(span.startedAt)) continue;
      if (Number.isFinite(span.endedAt)) {
        if (span.endedAt > latestClosedEnd) latestClosedEnd = span.endedAt;
      } else if (bestOpen === null || span.startedAt > bestOpen) {
        bestOpen = span.startedAt;
      }
    }
    if (bestOpen !== null && bestOpen >= latestClosedEnd) {
      return bestOpen;
    }
  }

  if (Number.isFinite(node?.currentPhase?.updatedAt)) {
    return node.currentPhase.updatedAt;
  }
  return null;
}

function resolveCompletedNodeDuration(node, timeline, byNode) {
  const attempts = Array.isArray(node?.attempts) ? node.attempts : [];
  let attemptSum = 0;
  for (const a of attempts) {
    if (isSubstantiveCompletedAttempt(a) && Number.isFinite(a.startedAt) && Number.isFinite(a.endedAt) && a.endedAt > a.startedAt) {
      attemptSum += (a.endedAt - a.startedAt);
    }
  }
  if (attemptSum > 0) return attemptSum;

  if (Array.isArray(timeline)) {
    let spanSum = 0;
    for (const span of timeline) {
      if (span?.nodeId === node.id && span.status === 'completed' && Number.isFinite(span.startedAt) && Number.isFinite(span.endedAt) && span.endedAt > span.startedAt) {
        spanSum += (span.endedAt - span.startedAt);
      }
    }
    if (spanSum > 0) return spanSum;
  }
  const tele = byNode?.[node.id];
  if (tele && Number.isFinite(tele.durationMs) && tele.durationMs > 0) {
    return tele.durationMs;
  }
  return null;
}

function computeCriticalPathRemainingMs(nodes, layers, remainingById) {
  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  const hasDeps = nodes.some(n => Array.isArray(n.dependsOn) && n.dependsOn.some(d => nodeMap.has(d)));

  if (hasDeps) {
    const memo = new Map();
    const visiting = new Set();
    const longestTo = (id) => {
      if (memo.has(id)) return memo.get(id);
      if (visiting.has(id)) return remainingById.get(id) ?? 0;
      visiting.add(id);
      const node = nodeMap.get(id);
      const selfRem = remainingById.get(id) ?? 0;
      let maxDep = 0;
      if (node && Array.isArray(node.dependsOn)) {
        for (const depId of node.dependsOn) {
          if (!nodeMap.has(depId)) continue;
          const depPath = longestTo(depId);
          if (depPath > maxDep) maxDep = depPath;
        }
      }
      visiting.delete(id);
      const total = selfRem + maxDep;
      memo.set(id, total);
      return total;
    };

    let critical = 0;
    for (const node of nodes) {
      const pathMs = longestTo(node.id);
      if (pathMs > critical) critical = pathMs;
    }
    return critical;
  }

  let totalRemainingMs = 0;
  if (Array.isArray(layers) && layers.length > 0) {
    for (const layer of layers) {
      if (!Array.isArray(layer) || layer.length === 0) continue;
      let layerMax = 0;
      for (const id of layer) {
        const rem = remainingById.get(id) ?? 0;
        if (rem > layerMax) layerMax = rem;
      }
      totalRemainingMs += layerMax;
    }
    return totalRemainingMs;
  }

  for (const rem of remainingById.values()) {
    totalRemainingMs += rem;
  }
  return totalRemainingMs;
}

/**
 * Estimate live completion progress, phase- & round-aware remaining wall-clock ETA,
 * and honest confidence-banded ranges for any Factory run state.
 * Uses Role × Ralph × Effort × Transport priors, unbounded online calibration ([0.25, 20.0]),
 * orphaned-span immunity, and critical-path scheduling.
 */
export function estimateRunProgressAndEta(run, now = Date.now()) {
  const status = run?.status ?? 'planning';
  const nodes = Array.isArray(run?.graph?.nodes) ? run.graph.nodes : [];
  const totalNodes = nodes.length;
  const isDone = n => n.status === 'completed' || (n.status === 'skipped' && String(n.outputSummary ?? '').startsWith('Split by Orchestrator'));
  const completedNodes = nodes.filter(isDone).length;

  const workerNodes = nodes.filter(n => n.role !== 'orchestrator');
  const totalWorkers = workerNodes.length;
  const completedWorkers = workerNodes.filter(isDone).length;
  const activeNodes = nodes.filter(n => n.status === 'running').length;

  const startRef = Number.isFinite(run?.startedAt)
    ? run.startedAt
    : (Number.isFinite(run?.createdAt) ? run.createdAt : null);
  const elapsedMs = Number.isFinite(run?.endedAt) && startRef !== null
    ? Math.max(0, Math.round(run.endedAt - startRef))
    : (startRef !== null ? Math.max(0, Math.round(now - startRef)) : 0);

  const timeline = Array.isArray(run?.timeline) ? run.timeline : [];
  const byNode = run?.telemetry?.byNode ?? {};

  // 1. Collect online calibration ratios from BOTH completed worker nodes
  //    AND completed attempts on currently running worker nodes (clamped to [0.25, 20.0]).
  const observedRatios = [];
  const observedRalphRounds = [];
  for (const node of workerNodes) {
    const roundPrior = Math.max(10_000, singleRoundPriorMs(node));
    const attempts = Array.isArray(node.attempts) ? node.attempts : [];
    const substantiveCompleted = attempts.filter(isSubstantiveCompletedAttempt);

    if (node.status === 'completed') {
      const actualMs = resolveCompletedNodeDuration(node, timeline, byNode);
      if (actualMs && actualMs > 0) {
        const effectiveRounds = (node.ralph?.enabled && !isDeterministicNode(node))
          ? (substantiveCompleted.length > 0 ? substantiveCompleted.length : expectedRoundsForNode(node, 2.0))
          : 1;
        const expectedForActual = roundPrior * effectiveRounds;
        const ratio = actualMs / expectedForActual;
        observedRatios.push(Math.max(0.25, Math.min(20.0, ratio)));
      }
      if (node.ralph?.enabled && !isDeterministicNode(node) && substantiveCompleted.length > 0) {
        observedRalphRounds.push(substantiveCompleted.length);
      }
    } else if (node.status === 'running') {
      for (const a of substantiveCompleted) {
        if (Number.isFinite(a.startedAt) && Number.isFinite(a.endedAt) && a.endedAt > a.startedAt) {
          const dur = a.endedAt - a.startedAt;
          const ratio = dur / roundPrior;
          observedRatios.push(Math.max(0.25, Math.min(20.0, ratio)));
        }
      }
    }
  }

  let calibration = 1.0;
  let observedConfidence = 'calibrating';
  if (observedRatios.length > 0) {
    const center = robustRatioCenter(observedRatios);
    if (observedRatios.length >= 4) {
      calibration = 0.10 + 0.90 * center;
      observedConfidence = 'high';
    } else if (observedRatios.length >= 2) {
      const w = observedRatios.length === 3 ? 0.82 : 0.72;
      calibration = (1 - w) + w * center;
      observedConfidence = 'medium';
    } else {
      calibration = 0.45 + 0.55 * center;
      observedConfidence = 'low';
    }
  }

  // Calibrate expected Ralph rounds per node dynamically from completed Ralph nodes
  let calibratedRalphRounds = 2.0;
  if (observedRalphRounds.length > 0) {
    const meanRounds = observedRalphRounds.reduce((a, b) => a + b, 0) / observedRalphRounds.length;
    const roundWeight = Math.min(0.8, 0.4 + observedRalphRounds.length * 0.15);
    calibratedRalphRounds = Math.max(1.0, (1 - roundWeight) * 2.0 + roundWeight * meanRounds);
  }

  // 2. Compute progressPercent
  let progressPercent = 0;
  if (status === 'completed') {
    progressPercent = 100;
  } else if (status === 'planning') {
    const planElapsed = Number.isFinite(run?.createdAt) ? Math.max(0, now - run.createdAt) : elapsedMs;
    progressPercent = Math.min(8, Math.round((planElapsed / 120_000) * 8));
  } else if (status === 'awaiting-approval') {
    progressPercent = 0;
  } else if (totalWorkers > 0) {
    let credit = 0;
    for (const node of workerNodes) {
      if (isDone(node)) {
        credit += 1;
      } else if (node.status === 'running') {
        const expRounds = expectedRoundsForNode(node, calibratedRalphRounds);
        const attempts = Array.isArray(node.attempts) ? node.attempts : [];
        const completedRounds = attempts.filter(isSubstantiveCompletedAttempt).length;
        const workerExpected = Math.max(15_000, workerTurnPriorMs(node) * calibration);
        const criticExpected = node.ralph?.enabled ? Math.max(15_000, criticTurnPriorMs(node) * calibration) : 0;
        const activeStart = resolveNodeActiveStart(node, timeline);
        const attemptElapsed = activeStart !== null ? Math.max(0, now - activeStart) : 0;
        const phase = node.currentPhase?.phase ?? null;
        const phaseElapsed = Number.isFinite(node.currentPhase?.updatedAt)
          ? Math.max(0, now - node.currentPhase.updatedAt)
          : 0;

        let currentRoundFrac = 0.08;
        if (phase === 'critic') {
          currentRoundFrac = 0.72 + Math.min(0.20, (phaseElapsed / Math.max(15_000, criticExpected)) * 0.20);
        } else if (phase === 'checks') {
          currentRoundFrac = 0.70;
        } else if (attemptElapsed > 0) {
          currentRoundFrac = Math.min(0.65, (attemptElapsed / workerExpected) * 0.65);
        }

        const totalDenom = Math.max(expRounds, completedRounds + 1);
        const nodeCredit = Math.min(0.92, (completedRounds + currentRoundFrac) / totalDenom);
        credit += nodeCredit;
      }
    }
    progressPercent = Math.max(0, Math.min(99, Math.round((credit / totalWorkers) * 100)));
  } else if (totalNodes > 0) {
    progressPercent = Math.max(0, Math.min(99, Math.round((completedNodes / totalNodes) * 100)));
  }

  // 3. Terminal / halted / planning states
  if (status === 'completed') {
    return {
      progressPercent: 100,
      completedNodes,
      totalNodes,
      completedWorkers,
      totalWorkers,
      activeNodes,
      elapsedMs,
      estimatedRemainingMs: 0,
      estimatedMinMs: 0,
      estimatedMaxMs: 0,
      confidence: 'high',
      phaseLabel: 'completed',
    };
  }

  if (['blocked', 'failed', 'stopped', 'cancelled', 'partial', 'awaiting-approval', 'paused'].includes(status)) {
    return {
      progressPercent,
      completedNodes,
      totalNodes,
      completedWorkers,
      totalWorkers,
      activeNodes,
      elapsedMs,
      estimatedRemainingMs: null,
      estimatedMinMs: null,
      estimatedMaxMs: null,
      confidence: 'none',
      phaseLabel: status,
    };
  }

  if (status === 'planning') {
    const planElapsed = Number.isFinite(run?.createdAt) ? Math.max(0, now - run.createdAt) : elapsedMs;
    let estimatedMinMs = 25_000;
    let estimatedMaxMs = 180_000;
    let estimatedRemainingMs;
    if (planElapsed <= 120_000) {
      estimatedRemainingMs = Math.max(35_000, Math.min(140_000, Math.round(120_000 - planElapsed * 0.65)));
    } else {
      const overrun = planElapsed - 120_000;
      estimatedMinMs = Math.min(90_000, Math.round(25_000 + overrun * 0.15));
      estimatedRemainingMs = Math.min(300_000, Math.round(45_000 + overrun * 0.30));
      estimatedMaxMs = Math.max(180_000, Math.min(600_000, Math.round(180_000 + overrun * 0.65)));
    }
    return {
      progressPercent,
      completedNodes,
      totalNodes,
      completedWorkers,
      totalWorkers,
      activeNodes,
      elapsedMs,
      estimatedRemainingMs,
      estimatedMinMs,
      estimatedMaxMs,
      confidence: 'calibrating',
      phaseLabel: run?.planProgress?.stage || 'planning',
    };
  }

  // 4. Running state: phase- & round-aware per-node remaining time + critical-path aggregation
  const remainingById = new Map();
  let bottleneckActiveNode = null;
  let bottleneckActiveRem = -1;

  for (const node of nodes) {
    if (isDone(node) || node.role === 'orchestrator' || ['blocked', 'failed', 'cancelled', 'skipped'].includes(node.status)) {
      remainingById.set(node.id, 0);
      continue;
    }

    const ralphEnabled = Boolean(node.ralph?.enabled && !isDeterministicNode(node));
    const workerExpected = Math.max(15_000, Math.round(workerTurnPriorMs(node) * calibration));
    const criticExpected = ralphEnabled ? Math.max(15_000, Math.round(criticTurnPriorMs(node) * calibration)) : 0;
    const roundExpected = workerExpected + criticExpected;
    const expRounds = expectedRoundsForNode(node, calibratedRalphRounds);

    if (node.status === 'running') {
      const activeStart = resolveNodeActiveStart(node, timeline);
      const attemptElapsed = activeStart !== null ? Math.max(0, now - activeStart) : 0;
      const phase = node.currentPhase?.phase ?? null;
      const phaseElapsed = Number.isFinite(node.currentPhase?.updatedAt)
        ? Math.max(0, now - node.currentPhase.updatedAt)
        : 0;

      let remaining;
      if (isDeterministicNode(node)) {
        remaining = Math.max(5_000, workerExpected - attemptElapsed);
      } else {
        const attempts = Array.isArray(node.attempts) ? node.attempts : [];
        const completedRounds = attempts.filter(isSubstantiveCompletedAttempt).length;
        const maxRounds = ralphEnabled ? Math.max(1, Number(node.ralph.maxRounds ?? 3)) : 1;
        const phaseRound = Number.isSafeInteger(node.currentPhase?.round) && node.currentPhase.round >= 1
          ? node.currentPhase.round
          : null;
        const currentRound = Math.min(maxRounds, phaseRound ?? Math.max(1, completedRounds + 1));
        const remainingExtraRounds = ralphEnabled
          ? Math.max(0, Math.min(maxRounds, expRounds) - currentRound)
          : 0;
        const extraRoundsMs = Math.round(remainingExtraRounds * roundExpected);

        let currentRoundRem;
        if (phase === 'critic') {
          currentRoundRem = Math.max(30_000, criticExpected - phaseElapsed);
        } else if (phase === 'checks') {
          currentRoundRem = criticExpected + 15_000;
        } else {
          const workerElapsed = attemptElapsed > 0 ? attemptElapsed : phaseElapsed;
          const workerRem = workerElapsed < workerExpected
            ? (workerExpected - workerElapsed)
            : Math.max(60_000, Math.round(workerExpected * 0.35));
          currentRoundRem = workerRem + (ralphEnabled ? criticExpected : 0);
        }
        remaining = currentRoundRem + extraRoundsMs;
      }

      remainingById.set(node.id, remaining);
      if (remaining > bottleneckActiveRem) {
        bottleneckActiveRem = remaining;
        bottleneckActiveNode = node;
      }
    } else {
      remainingById.set(node.id, Math.round(roundExpected * expRounds));
    }
  }

  const layers = Array.isArray(run?.graph?.layers) ? run.graph.layers : [];
  const totalRemainingMs = computeCriticalPathRemainingMs(nodes, layers, remainingById);
  const estimatedRemainingMs = Math.max(0, Math.round(totalRemainingMs));
  const spread = CONFIDENCE_SPREAD[observedConfidence] ?? CONFIDENCE_SPREAD.calibrating;
  const estimatedMinMs = Math.max(0, Math.round(estimatedRemainingMs * (1 - spread)));
  const estimatedMaxMs = Math.max(estimatedRemainingMs, Math.round(estimatedRemainingMs * (1 + spread)));

  let phaseLabel = activeNodes > 0 ? 'running' : 'queued';
  if (bottleneckActiveNode?.currentPhase?.phase) {
    phaseLabel = bottleneckActiveNode.currentPhase.phase;
  }

  return {
    progressPercent,
    completedNodes,
    totalNodes,
    completedWorkers,
    totalWorkers,
    activeNodes,
    elapsedMs,
    estimatedRemainingMs,
    estimatedMinMs,
    estimatedMaxMs,
    confidence: observedConfidence,
    phaseLabel,
  };
}
