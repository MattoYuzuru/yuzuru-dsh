import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  detectModelFamily,
  getModelBenchmarkProfile,
  matchQuotaPoolForModel,
  scoreModelForRole,
} from '../catalog/model-benchmarks.js';
import { matchSupportedEffort, resolveDynamicMaxTokens } from '../catalog/model-catalog.js';
import { redactSecrets, redactSecretsDeep } from '../domain/redaction.js';
import { ensureSafeFactoryPath } from '../workspace/safe-paths.js';

const DEFAULT_COOLDOWN_MS = 30 * 60_000;
const MIN_PARSED_COOLDOWN_MS = 60_000;
const MAX_PARSED_COOLDOWN_MS = 24 * 3_600_000;
const PROVIDER_ERROR_COOLDOWN_MS = 3 * 60_000;
const RATE_LIMIT_BACKOFF_MS = Object.freeze([30_000, 120_000, 300_000]);
const EFFORT_LADDER = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const HIGH_RIGOR_ROLES = new Set(['architect', 'lead', 'builder', 'integrator', 'critic', 'reviewer']);

export const DEFAULT_MAX_QUALITY_GAP = 12;
export const MAX_HOT_FAILOVERS_PER_NODE = 4;
export const MAX_CRITIC_FAILOVERS_PER_ROUND = 3;

const TRANSPORT_PREFERENCE = Object.freeze({
  'native-spawn': 2,
  'external-cli': 1,
  'external-subagent': -2,
});

const TIER_RANK = Object.freeze({
  flagship: 4,
  strong: 3,
  standard: 2,
  fast: 1,
});

export function canonicalModelId(modelId) {
  const raw = String(modelId ?? '').trim().toLowerCase();
  if (!raw) return '';
  const bare = raw.includes('/') ? raw.split('/').pop() : raw;
  return bare
    .replace(/:(?:free|beta|thinking|latest|preview)$/i, '')
    .replace(/[-_.\s]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function routeKeyOf(route) {
  const p = String(route?.provider ?? '').trim();
  const m = String(route?.model ?? route?.id ?? '').trim();
  return `${p}/${m}`;
}

export function isFailoverEligibleFailure(failureKind) {
  return [
    'quota-exhausted',
    'rate-limit',
    'auth-error',
    'provider-error',
    'transport-dead',
    'context-overflow',
    'max-tokens',
    'timeout',
  ].includes(failureKind);
}

function parseResetInToMs(resetIn) {
  if (!resetIn || typeof resetIn !== 'string') return null;
  let totalMs = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)/gi;
  let m;
  while ((m = re.exec(resetIn)) !== null) {
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0) continue;
    const unit = m[2].toLowerCase();
    matched = true;
    if (unit.startsWith('d')) totalMs += val * 86_400_000;
    else if (unit.startsWith('h')) totalMs += val * 3_600_000;
    else if (unit.startsWith('m')) totalMs += val * 60_000;
    else if (unit.startsWith('s')) totalMs += val * 1000;
  }
  if (!matched || totalMs <= 0) return null;
  return Math.max(MIN_PARSED_COOLDOWN_MS, Math.min(MAX_PARSED_COOLDOWN_MS, Math.round(totalMs)));
}

function findCatalogModel(catalog, provider, model) {
  if (!catalog?.models?.length) return null;
  if (provider && model) {
    const exact = catalog.models.find(m => m.provider === provider && m.id === model);
    if (exact) return exact;
  }
  if (model) {
    const byModel = catalog.models.find(m => m.id === model);
    if (byModel) return byModel;
  }
  return null;
}

function stepEffortOnLadder(baseEffort, steps, supportedEfforts, defaultEffort, floorEffort = null) {
  const normalizedBase = String(baseEffort && baseEffort !== 'auto' ? baseEffort : (defaultEffort || 'high')).toLowerCase();
  const baseIdx = Math.max(0, EFFORT_LADDER.indexOf(normalizedBase) >= 0 ? EFFORT_LADDER.indexOf(normalizedBase) : 2);
  const targetIdx = Math.max(0, Math.min(EFFORT_LADDER.length - 1, baseIdx + steps));
  let targetEffort = EFFORT_LADDER[targetIdx];
  if (floorEffort) {
    const floorIdx = EFFORT_LADDER.indexOf(floorEffort);
    if (floorIdx > targetIdx) targetEffort = EFFORT_LADDER[floorIdx];
  }
  const resolved = matchSupportedEffort(targetEffort, supportedEfforts, defaultEffort) ?? targetEffort;
  return { from: normalizedBase, desired: targetEffort, to: resolved, steps };
}

function formatMemorySection(memory) {
  if (!memory || typeof memory !== 'object') return '';
  const parts = [];
  if (Array.isArray(memory.verifiedFacts) && memory.verifiedFacts.length > 0) {
    parts.push(`Verified facts:\n${memory.verifiedFacts.slice(-10).map(x => `- ${x}`).join('\n')}`);
  }
  if (Array.isArray(memory.decisions) && memory.decisions.length > 0) {
    parts.push(`Key decisions:\n${memory.decisions.slice(-8).map(x => `- ${x}`).join('\n')}`);
  }
  if (Array.isArray(memory.constraintsAndAccess) && memory.constraintsAndAccess.length > 0) {
    parts.push(`Constraints & access notes:\n${memory.constraintsAndAccess.slice(-8).map(x => `- ${x}`).join('\n')}`);
  }
  if (Array.isArray(memory.producedArtifacts) && memory.producedArtifacts.length > 0) {
    parts.push(`Produced artifacts so far: ${memory.producedArtifacts.slice(-20).join(', ')}`);
  }
  if (Array.isArray(memory.openRisks) && memory.openRisks.length > 0) {
    parts.push(`Open risks:\n${memory.openRisks.slice(-6).map(x => `- ${x}`).join('\n')}`);
  }
  return parts.join('\n\n');
}

function sanitizeCheckpointPart(val, fallback = 'node') {
  return String(val ?? fallback).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || fallback;
}

/**
 * Zero-Loss Autonomous Continuity & Adaptive-Effort Equivalent-Peer Failover Manager.
 *
 * - Differentiates short per-model 429 rate-limit backoff (30s -> 2m -> 5m) and 3m 5xx/transport
 *   cooldowns from pool-level quota/auth cooldowns (preserving multi-pool providers like Antigravity).
 * - Selects same-model-on-alt-provider first, then closest equivalent peer within `qualityGap <= 12`
 *   (preserving cross-family `excludeRoute` and guarding against cycles via `attemptedRoutes`).
 * - Adaptively scales `reasoningEffort` (+1/+2 steps) and `maxTokens` when a replacement is slightly
 *   weaker or recovering from truncation, and pauses with HITL under `equivalent-only` when no peer exists.
 * - Persists atomic disk `ContinuationCheckpoint` manifests so zero artifacts or progress are lost.
 */
export class FailoverManager {
  constructor({ defaultCooldownMs = DEFAULT_COOLDOWN_MS, repository = null, persistenceKey = 'failover_pools' } = {}) {
    this.defaultCooldownMs = Number.isFinite(defaultCooldownMs) && defaultCooldownMs > 0
      ? defaultCooldownMs
      : DEFAULT_COOLDOWN_MS;
    this.repository = repository;
    this.persistenceKey = persistenceKey;
    /** @type {Map<string, { exhaustedAt: number, cooldownMs: number, reason: string, resetIn: string | null, provider: string, poolGroup: string, failureKind: string }>} */
    this.exhaustedPools = new Map();
    /** @type {Map<string, { exhaustedAt: number, cooldownMs: number, strikes: number, reason: string, resetIn: string | null, provider: string, model: string, failureKind: string }>} */
    this.modelCooldowns = new Map();
    this._hydrateFromRepository();
  }

  _hydrateFromRepository() {
    if (!this.repository || typeof this.repository.getPreference !== 'function') return;
    try {
      const saved = this.repository.getPreference(this.persistenceKey);
      if (!saved || typeof saved !== 'object') return;
      const now = Date.now();
      if (Array.isArray(saved.exhaustedPools)) {
        for (const [key, rec] of saved.exhaustedPools) {
          if (key && rec && now - Number(rec.exhaustedAt ?? 0) < Number(rec.cooldownMs ?? 0)) {
            this.exhaustedPools.set(key, rec);
          }
        }
      }
      if (Array.isArray(saved.modelCooldowns)) {
        for (const [key, rec] of saved.modelCooldowns) {
          if (key && rec && now - Number(rec.exhaustedAt ?? 0) < Number(rec.cooldownMs ?? 0)) {
            this.modelCooldowns.set(key, rec);
          }
        }
      }
    } catch {
      // Best-effort hydration
    }
  }

  _persistToRepository() {
    if (!this.repository || typeof this.repository.savePreference !== 'function') return;
    const now = Date.now();
    const pools = [];
    for (const [k, rec] of this.exhaustedPools.entries()) {
      if (now - rec.exhaustedAt < rec.cooldownMs) pools.push([k, rec]);
    }
    const models = [];
    for (const [k, rec] of this.modelCooldowns.entries()) {
      if (now - rec.exhaustedAt < rec.cooldownMs) models.push([k, rec]);
    }
    Promise.resolve(this.repository.savePreference(this.persistenceKey, {
      updatedAt: now,
      exhaustedPools: pools,
      modelCooldowns: models,
    })).catch(() => {});
  }

  modelKeyFor(route) {
    const provider = String(route?.provider ?? '').trim() || 'unknown';
    const modelId = String(route?.model ?? route?.id ?? '').trim() || 'unknown';
    return `${provider}::model::${modelId}`;
  }

  /**
   * Compute a pool-scoped key `${provider}::${poolGroup}`.
   * Multi-pool providers (e.g. `antigravity`) separate `Claude and GPT models`
   * from `Gemini Models` so exhausting one third-party pool never falsely
   * exhausts the healthy peer pool on the same provider.
   */
  poolKeyFor(route, catalog = null) {
    const provider = String(route?.provider ?? '').trim() || 'unknown';
    const providerLower = provider.toLowerCase();
    const modelId = String(route?.model ?? route?.id ?? '').trim();

    const modelEntry = findCatalogModel(catalog, provider, modelId);
    const providerEntry = Array.isArray(catalog?.providers)
      ? catalog.providers.find(p => p?.id === provider)
      : null;
    const quota = modelEntry?.quota ?? providerEntry?.quota ?? null;

    const isAntigravity = providerLower.includes('antigravity');
    const family = isAntigravity ? detectModelFamily(provider, modelId) : null;

    let poolGroup = '';
    if (quota && typeof quota === 'object') {
      const matchedPool = matchQuotaPoolForModel(quota, modelId);
      const hasSecondary = Array.isArray(quota.secondaryGroups) && quota.secondaryGroups.length > 0;
      const rawCandidate = (matchedPool?.name && String(matchedPool.name).trim())
        || (matchedPool?.id && String(matchedPool.id).trim())
        || (quota.activeGroup && String(quota.activeGroup).trim())
        || '';

      if (rawCandidate) {
        if (!isAntigravity || hasSecondary) {
          poolGroup = rawCandidate;
        } else {
          // When Antigravity reports only activeGroup with empty secondaryGroups, only trust it if it matches the model's vendor family
          const lowerCand = rawCandidate.toLowerCase();
          const familyMatches =
            ((family === 'claude' || family === 'gpt') && (lowerCand.includes('claude') || lowerCand.includes('gpt') || lowerCand.includes('third')))
            || (family === 'gemini' && lowerCand.includes('gemini'));
          if (familyMatches) {
            poolGroup = rawCandidate;
          }
        }
      }
    }

    if (!poolGroup && isAntigravity) {
      if (family === 'claude' || family === 'gpt') {
        poolGroup = 'Claude and GPT models';
      } else if (family === 'gemini') {
        poolGroup = 'Gemini Models';
      } else if (family && family !== 'unknown') {
        poolGroup = family;
      }
    }

    return `${provider}::${poolGroup || 'default'}`;
  }

  /**
   * Record a route failure with differentiated scope and cooldown duration:
   *  - `rate-limit` (429): short exponential per-model backoff (30s -> 2m -> 5m)
   *  - `provider-error` / `transport-dead`: 3m per-model cooldown
   *  - `quota-exhausted` / `auth-error`: pool-level cooldown (parsed resetIn or 30m)
   */
  markFailure(route, catalog = null, { failureKind = 'quota-exhausted', reason = '', resetIn = null, cooldownMs = null } = {}) {
    const kind = String(failureKind || 'quota-exhausted');
    const now = Date.now();
    const provider = String(route?.provider ?? '').trim() || 'unknown';
    const model = String(route?.model ?? route?.id ?? '').trim() || 'unknown';

    if (kind === 'rate-limit' || kind === 'provider-error' || kind === 'transport-dead') {
      const mKey = this.modelKeyFor(route);
      const prev = this.modelCooldowns.get(mKey);
      const strikes = prev && (now - prev.exhaustedAt < 15 * 60_000) ? (prev.strikes + 1) : 1;
      const parsedResetMs = parseResetInToMs(resetIn);
      let effectiveMs = Number.isFinite(cooldownMs) && cooldownMs > 0
        ? cooldownMs
        : parsedResetMs;
      if (!effectiveMs) {
        if (kind === 'rate-limit') {
          effectiveMs = RATE_LIMIT_BACKOFF_MS[Math.min(RATE_LIMIT_BACKOFF_MS.length - 1, strikes - 1)];
        } else {
          effectiveMs = PROVIDER_ERROR_COOLDOWN_MS;
        }
      }
      this.modelCooldowns.set(mKey, {
        exhaustedAt: now,
        cooldownMs: effectiveMs,
        strikes,
        reason: String(reason ?? '').trim().slice(0, 300),
        resetIn: resetIn ? String(resetIn).trim().slice(0, 80) : null,
        provider,
        model,
        failureKind: kind,
      });
      this._persistToRepository();
      return mKey;
    }

    // Pool-level cooldown (`quota-exhausted` / `auth-error` / explicit markExhausted)
    return this.markExhausted(route, catalog, { reason, resetIn, cooldownMs, failureKind: kind });
  }

  markExhausted(route, catalog = null, { reason = '', resetIn = null, cooldownMs = null, failureKind = 'quota-exhausted' } = {}) {
    const key = this.poolKeyFor(route, catalog);
    const parsedResetMs = parseResetInToMs(resetIn);
    const effectiveCooldownMs = Number.isFinite(cooldownMs) && cooldownMs > 0
      ? cooldownMs
      : (parsedResetMs ?? this.defaultCooldownMs);
    const sepIdx = key.indexOf('::');
    const provider = sepIdx >= 0 ? key.slice(0, sepIdx) : key;
    const poolGroup = sepIdx >= 0 ? key.slice(sepIdx + 2) : 'default';

    this.exhaustedPools.set(key, {
      exhaustedAt: Date.now(),
      cooldownMs: effectiveCooldownMs,
      reason: String(reason ?? '').trim().slice(0, 300),
      resetIn: resetIn ? String(resetIn).trim().slice(0, 80) : null,
      provider,
      poolGroup,
      failureKind,
    });
    this._persistToRepository();
    return key;
  }

  isExhausted(route, catalog = null, now = Date.now()) {
    const poolKey = this.poolKeyFor(route, catalog);
    const poolRec = this.exhaustedPools.get(poolKey);
    if (poolRec) {
      if (now - poolRec.exhaustedAt >= poolRec.cooldownMs) {
        this.exhaustedPools.delete(poolKey);
      } else {
        return true;
      }
    }
    const modelKey = this.modelKeyFor(route);
    const modelRec = this.modelCooldowns.get(modelKey);
    if (modelRec) {
      if (now - modelRec.exhaustedAt >= modelRec.cooldownMs) {
        this.modelCooldowns.delete(modelKey);
      } else {
        return true;
      }
    }
    return false;
  }

  listExhausted(now = Date.now()) {
    const out = [];
    for (const [key, rec] of this.exhaustedPools.entries()) {
      if (now - rec.exhaustedAt >= rec.cooldownMs) {
        this.exhaustedPools.delete(key);
        continue;
      }
      out.push({ key, scope: 'pool', ...rec, remainingMs: Math.max(0, rec.cooldownMs - (now - rec.exhaustedAt)) });
    }
    for (const [key, rec] of this.modelCooldowns.entries()) {
      if (now - rec.exhaustedAt >= rec.cooldownMs) {
        this.modelCooldowns.delete(key);
        continue;
      }
      out.push({ key, scope: 'model', ...rec, remainingMs: Math.max(0, rec.cooldownMs - (now - rec.exhaustedAt)) });
    }
    return out;
  }

  /**
   * Evaluate eligible replacement routes with 3-stage equivalence matching, adaptive effort/maxTokens
   * compensation, cross-family preservation, cycle protection, and policy enforcement (`equivalent-only`).
   */
  evaluatePeerReplacement({
    failedRoute,
    role = 'builder',
    taskDomain = null,
    catalog = null,
    qualityPreset = 'balanced',
    costTracker = null,
    providerQuotaLimits = {},
    benchmarkOverrides = {},
    excludeRoute = null,
    quotaGuardPercent = 15,
    failureKind = 'quota-exhausted',
    attemptedRoutes = null,
    autoFailoverPolicy = 'equivalent-only',
    ambitionMode = 'auto',
    maxQualityGap = DEFAULT_MAX_QUALITY_GAP,
  } = {}) {
    if (autoFailoverPolicy === 'off') {
      return { replacement: null, reason: 'policy-off', bestDowngradeCandidate: null, qualityGap: null, effortCompensation: null };
    }
    const models = Array.isArray(catalog?.models) ? catalog.models : [];
    if (models.length === 0) {
      return { replacement: null, reason: 'empty-catalog', bestDowngradeCandidate: null, qualityGap: null, effortCompensation: null };
    }

    const failedProvider = String(failedRoute?.provider ?? '').trim();
    const failedModel = String(failedRoute?.model ?? '').trim();
    const failedCanonical = canonicalModelId(failedModel);
    const failedPoolKey = this.poolKeyFor(failedRoute, catalog);
    const failedEntry = findCatalogModel(catalog, failedProvider, failedModel);
    const failedScored = scoreModelForRole({
      modelEntry: failedEntry ?? { provider: failedProvider, id: failedModel },
      role,
      taskDomain,
      qualityPreset,
      quotaAware: false,
      benchmarkOverrides,
    });
    const failedBaseScore = failedScored.baseQualityScore;
    const failedProfile = failedEntry?.benchmarks
      ?? getModelBenchmarkProfile(
        failedEntry ?? { provider: failedProvider, id: failedModel },
        benchmarkOverrides,
      );
    const failedTierRank = TIER_RANK[failedProfile?.tier] ?? 3;
    const failedContextWindow = Number(failedEntry?.contextWindow ?? 0) || 0;
    const failedMaxTokens = Number(failedEntry?.maxTokens ?? (Number.isSafeInteger(failedRoute?.maxTokens) ? failedRoute.maxTokens : 0)) || 0;

    const attemptedSet = new Set(
      attemptedRoutes instanceof Set
        ? [...attemptedRoutes]
        : (Array.isArray(attemptedRoutes) ? attemptedRoutes : []),
    );
    if (failedProvider && failedModel) attemptedSet.add(`${failedProvider}/${failedModel}`);

    const excludeList = Array.isArray(excludeRoute)
      ? excludeRoute.filter(r => r && (r.provider || r.model))
      : (excludeRoute && (excludeRoute.provider || excludeRoute.model) ? [excludeRoute] : []);

    const now = Date.now();
    const equivalentCandidates = [];
    const downgradeCandidates = [];

    for (const m of models) {
      if (!m?.provider || !m?.id) continue;
      const candKey = `${m.provider}/${m.id}`;
      // 1. Exclude exact failed route and any route already attempted in this node/round (no cycles)
      if (attemptedSet.has(candKey)) continue;
      // 2. Exclude any model in an exhausted pool or active per-model cooldown
      if (this.isExhausted({ provider: m.provider, model: m.id }, catalog, now)) continue;
      // 3. Exclude any model whose tracked quota is exceeded
      if (costTracker?.getQuotaForRoute?.(m.provider, m.id)?.status === 'exceeded') continue;
      // 4. Preserve cross-family independence: never replace a worker with its exact critic (or critic with its exact worker)
      if (excludeList.some(ex => ex.provider === m.provider && ex.id === m.id)) continue;
      // 5. Hard capability constraints for overflow / truncation failures
      if (failureKind === 'context-overflow' && failedContextWindow > 0) {
        if (Number(m.contextWindow ?? 0) > 0 && Number(m.contextWindow) <= failedContextWindow) continue;
      }
      if (failureKind === 'max-tokens' && failedMaxTokens > 0) {
        const candMax = Number(m.maxTokens ?? 0);
        if (candMax > 0 && candMax < Math.min(65_536, failedMaxTokens)) continue;
      }

      const scored = scoreModelForRole({
        modelEntry: m,
        role,
        taskDomain,
        qualityPreset,
        quotaAware: true,
        quotaGuardPercent,
        providerQuotaLimits,
        excludeRoute: (role === 'critic' || role === 'reviewer') ? excludeRoute : null,
        benchmarkOverrides,
      });

      if (!scored.eligible) continue;

      const candPoolKey = this.poolKeyFor({ provider: m.provider, model: m.id }, catalog);
      const candTierRank = TIER_RANK[scored.tier] ?? 2;
      const qualityGap = Number((failedBaseScore - scored.baseQualityScore).toFixed(2));
      const sameModelAltProvider = Boolean(
        failedCanonical
        && canonicalModelId(m.id) === failedCanonical
        && m.provider !== failedProvider,
      );

      let composite = scored.score;

      // Stage 1: Exact same canonical model on another healthy provider gets top priority
      if (sameModelAltProvider) {
        composite += 20;
      }

      // Strongly preserve intelligence proximity (peer flagship/strong replaces flagship/strong)
      if (failedTierRank >= 3) {
        if (candTierRank >= failedTierRank) {
          composite += 6;
        } else if (candTierRank === failedTierRank - 1) {
          composite += 2;
        } else if (candTierRank === 1 && role !== 'scout') {
          composite -= 14;
        }
      }

      // Bonus for larger context/output headroom on overflow/truncation failures
      if (failureKind === 'context-overflow' && Number(m.contextWindow ?? 0) > failedContextWindow) {
        composite += 6;
      }
      if (failureKind === 'max-tokens' && Number(m.maxTokens ?? 0) > failedMaxTokens) {
        composite += 6;
      }

      // Prefer different provider first, then different quota pool on same provider
      if (m.provider !== failedProvider) {
        composite += 4;
      } else if (candPoolKey !== failedPoolKey) {
        composite += 2;
      }

      // Mild transport preference (native-spawn > external-cli > external-subagent)
      composite += TRANSPORT_PREFERENCE[m.transportKind] ?? 0;

      const entry = {
        modelEntry: m,
        scored,
        candTierRank,
        qualityGap,
        sameModelAltProvider,
        composite: Number(composite.toFixed(2)),
      };

      const isFastDowngrade = candTierRank === 1 && role !== 'scout' && failedTierRank >= 3;
      const isEquivalent = sameModelAltProvider || (!isFastDowngrade && qualityGap <= maxQualityGap && (failedTierRank <= 2 || candTierRank >= 2));

      if (isEquivalent) {
        equivalentCandidates.push(entry);
      } else {
        downgradeCandidates.push(entry);
      }
    }

    const sortCandidates = (list) => list.sort((a, b) => {
      if (b.composite !== a.composite) return b.composite - a.composite;
      if (b.scored.baseQualityScore !== a.scored.baseQualityScore) {
        return b.scored.baseQualityScore - a.scored.baseQualityScore;
      }
      return `${a.modelEntry.provider}/${a.modelEntry.id}`.localeCompare(`${b.modelEntry.provider}/${b.modelEntry.id}`);
    });

    sortCandidates(equivalentCandidates);
    sortCandidates(downgradeCandidates);

    const buildRouteFromCandidate = (winner, isDowngrade = false) => {
      const baseEffort = failedRoute?.reasoningEffort && failedRoute.reasoningEffort !== 'auto'
        ? failedRoute.reasoningEffort
        : (winner.modelEntry.defaultEffort || 'high');

      // Stage 3: Deterministic adaptive effort compensation
      let effortSteps = 0;
      let floorEffort = null;
      if (failureKind === 'timeout' && winner.qualityGap <= 0 && (baseEffort === 'max' || baseEffort === 'xhigh')) {
        effortSteps = -1;
      } else if (winner.qualityGap >= 9 || winner.candTierRank < failedTierRank) {
        effortSteps = 2;
        floorEffort = 'high';
      } else if (winner.qualityGap >= 4 || (ambitionMode === 'masterpiece' && HIGH_RIGOR_ROLES.has(role))) {
        effortSteps = 1;
        floorEffort = 'high';
      }

      const effortCompensation = stepEffortOnLadder(
        baseEffort,
        effortSteps,
        winner.modelEntry.efforts,
        winner.modelEntry.defaultEffort,
        floorEffort,
      );

      // Never blindly copy failedRoute.maxTokens — recompute dynamically for replacement model + effort!
      let requestedMaxTokens = 'auto';
      if (failureKind === 'max-tokens') {
        const prevTokens = Number.isSafeInteger(Number(failedRoute?.maxTokens)) ? Number(failedRoute.maxTokens) : 32_768;
        requestedMaxTokens = Math.max(65_536, Math.round(prevTokens * 1.5));
      }
      const resolvedMaxTokens = resolveDynamicMaxTokens(effortCompensation.to, requestedMaxTokens, winner.modelEntry);

      const matchType = winner.sameModelAltProvider
        ? 'same-model-alt-provider'
        : (isDowngrade ? 'downgrade-peer' : 'equivalent-peer');
      const effortNote = effortCompensation.steps > 0
        ? `, effort ${effortCompensation.from}→${effortCompensation.to} (+${effortCompensation.steps})`
        : (effortCompensation.steps < 0 ? `, effort ${effortCompensation.from}→${effortCompensation.to}` : '');

      return {
        provider: winner.modelEntry.provider,
        model: winner.modelEntry.id,
        reasoningEffort: effortCompensation.to || 'auto',
        maxTokens: resolvedMaxTokens,
        transport: winner.modelEntry.transportKind || 'native-spawn',
        selectionReason: `Auto-continued from ${failedProvider}/${failedModel} [${matchType}${effortNote}] (${winner.scored.reason})`,
        matchType,
        qualityGap: winner.qualityGap,
        effortCompensation,
        failoverFrom: {
          provider: failedProvider,
          model: failedModel,
          poolKey: failedPoolKey,
          failureKind,
        },
      };
    };

    if (equivalentCandidates.length > 0) {
      const winner = equivalentCandidates[0];
      const replacement = buildRouteFromCandidate(winner, false);
      return {
        replacement,
        reason: winner.sameModelAltProvider ? 'same-model-alt-provider' : 'equivalent-peer',
        qualityGap: winner.qualityGap,
        effortCompensation: replacement.effortCompensation,
        bestDowngradeCandidate: downgradeCandidates[0] ? buildRouteFromCandidate(downgradeCandidates[0], true) : null,
      };
    }

    const bestDowngrade = downgradeCandidates[0] ? buildRouteFromCandidate(downgradeCandidates[0], true) : null;
    if (autoFailoverPolicy === 'allow-downgrade' && bestDowngrade) {
      return {
        replacement: bestDowngrade,
        reason: 'downgrade-allowed',
        qualityGap: bestDowngrade.qualityGap,
        effortCompensation: bestDowngrade.effortCompensation,
        bestDowngradeCandidate: bestDowngrade,
      };
    }

    return {
      replacement: null,
      reason: bestDowngrade ? 'no-equivalent-peer' : 'no-candidates',
      qualityGap: bestDowngrade?.qualityGap ?? null,
      effortCompensation: bestDowngrade?.effortCompensation ?? null,
      bestDowngradeCandidate: bestDowngrade,
    };
  }

  /**
   * Backward-compatible selector returning the chosen peer route or `null`.
   */
  selectPeerReplacement(options = {}) {
    const evaluated = this.evaluatePeerReplacement(options);
    return evaluated.replacement;
  }

  /**
   * Persist an atomic on-disk `ContinuationCheckpoint` JSON so artifacts, digests, partial output,
   * and failover lineage survive crashes, pauses, and seamless handoffs without losing work.
   */
  async writeContinuationCheckpoint(runDir, checkpoint = {}) {
    if (!runDir) return null;
    const nodePart = sanitizeCheckpointPart(checkpoint.nodeId, 'node');
    const attPart = Number.isSafeInteger(Number(checkpoint.attempt)) ? Number(checkpoint.attempt) : 1;
    const targetPart = checkpoint.target === 'critic' ? '-critic' : '';
    const checkpointsDir = join(runDir, 'checkpoints');
    await ensureSafeFactoryPath(checkpointsDir, { create: true });
    const targetPath = join(checkpointsDir, `${nodePart}-att${attPart}${targetPart}.json`);
    const payload = redactSecretsDeep({
      schemaVersion: 1,
      savedAt: Date.now(),
      ...checkpoint,
      checkpointPath: targetPath,
    });
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    try {
      await rename(tmpPath, targetPath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
    return { path: targetPath, payload };
  }

  async readContinuationCheckpoint(checkpointPath) {
    if (!checkpointPath) return null;
    try {
      const raw = await readFile(checkpointPath, 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  /**
   * Build a crisp continuation handoff brief instructing the replacement model
   * to preserve and build on all existing files and partial progress.
   */
  buildSeamlessContinuationBrief({
    failedRoute,
    replacementRoute,
    failureKind = 'quota-exhausted',
    reason = '',
    partialOutput = null,
    memory = null,
    priorFeedback = '',
    checkpointPath = null,
  } = {}) {
    const failedLabel = `${failedRoute?.provider || 'unknown'}/${failedRoute?.model || 'unknown'}`;
    const replacementLabel = `${replacementRoute?.provider || 'unknown'}/${replacementRoute?.model || 'unknown'}`;
    const writtenFiles = Array.isArray(partialOutput?.writtenFiles) ? partialOutput.writtenFiles : [];
    const partialText = typeof partialOutput?.partialText === 'string' ? redactSecrets(partialOutput.partialText.trim()) : '';
    const snapshotExcerpt = typeof partialOutput?.snapshotExcerpt === 'string' ? redactSecrets(partialOutput.snapshotExcerpt.trim()) : '';
    const memoryText = redactSecrets(formatMemorySection(memory));
    const effComp = replacementRoute?.effortCompensation;
    const effNote = effComp && effComp.steps > 0
      ? `Reasoning effort was automatically elevated (${effComp.from} → ${effComp.to}) to match or exceed the previous model's depth.`
      : '';

    const sections = [
      '=== ZERO-LOSS HOT MODEL FAILOVER CONTINUATION HANDOFF ===',
      `Previous route "${failedLabel}" failed (${failureKind}) and was automatically swapped mid-task to "${replacementLabel}".`,
      effNote,
      reason ? `Failure diagnostic: ${redactSecrets(reason)}` : '',
      checkpointPath ? `Saved continuation checkpoint: ${checkpointPath}` : '',
      'MANDATORY CONTINUATION RULES:',
      '1. Inspect existing files in the workspace BEFORE writing or editing anything.',
      '2. Preserve and build on valid completed work — DO NOT redo completed extraction/code from scratch or duplicate appends!',
      '3. Complete only the remaining objective and acceptance criteria, then submit your structured report.',
      writtenFiles.length > 0
        ? `Existing files already on disk in this workspace (${writtenFiles.length}):\n${writtenFiles.slice(0, 60).map(f => `- ${f}`).join('\n')}`
        : 'Existing files on disk: none detected yet (check workspace directly before writing).',
      priorFeedback
        ? `Prior review / verification feedback that STILL MUST be addressed:\n${redactSecrets(String(priorFeedback)).slice(0, 2500)}`
        : '',
      partialText
        ? `Partial progress & findings captured from "${failedLabel}" (bounded tail):\n${partialText.slice(0, 4000)}`
        : '',
      snapshotExcerpt
        ? `Current workspace diff / artifact excerpt:\n${snapshotExcerpt.slice(0, 2500)}`
        : '',
      memoryText ? `Rolling Factory Memory:\n${memoryText.slice(0, 2400)}` : '',
    ];

    return sections.filter(Boolean).join('\n\n');
  }
}
