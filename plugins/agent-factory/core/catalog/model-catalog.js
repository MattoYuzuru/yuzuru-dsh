import { normalizeModelRoute, QUALITY_PRESETS } from '../domain/schemas.js';
import { getOptionalService } from '../shared/cordis-utils.js';
import {
  classifyTaskDomain,
  getModelBenchmarkProfile,
  matchQuotaPoolForModel,
  resolveEffectiveQuotaPercent,
  resolveProviderQuotaLimit,
  scoreModelForRole,
} from './model-benchmarks.js';

const EXTERNAL_CLI_DRIVERS = new Set(['acp', 'codex', 'claude-code', 'cli-exec', 'cli']);

const EFFORT_OUTPUT_DEFAULTS = Object.freeze({
  off: 16_384,
  none: 16_384,
  minimal: 16_384,
  low: 16_384,
  medium: 32_768,
  high: 65_536,
  xhigh: 65_536,
  max: 98_304,
  ultra: 131_072,
});

const ALWAYS_ON_REASONING_RE = /deepseek[-_.]?(?:v4(?:\.\d+)?[-_.]?pro|r1|reasoner)|qwen[-_.]?4[-_.]?max|glm[-_.]?5\.4|(?:^|[-_/])o[134](?:[-_.]|$)/i;

/** Compute dynamic maxTokens scaled with reasoningEffort and model metadata so reasoning models never truncate. */
export function resolveDynamicMaxTokens(effort, requestedMaxTokens, modelInfo) {
  const modelCap = Number.isSafeInteger(modelInfo?.maxTokens) && modelInfo.maxTokens >= 512
    ? modelInfo.maxTokens
    : null;
  if (Number.isSafeInteger(requestedMaxTokens) && requestedMaxTokens >= 256) {
    return modelCap ? Math.min(requestedMaxTokens, modelCap) : requestedMaxTokens;
  }
  const key = typeof effort === 'string' && effort !== 'auto' ? effort.toLowerCase() : 'medium';
  let desired = EFFORT_OUTPUT_DEFAULTS[key] ?? 32_768;
  // Always-on reasoning models spend output tokens on internal chain-of-thought; give them a 64k floor (within cap)
  const modelId = String(modelInfo?.id ?? modelInfo?.model ?? '');
  if ((modelInfo?.reasoning?.alwaysOn || (modelId && ALWAYS_ON_REASONING_RE.test(modelId))) && key !== 'off' && key !== 'none' && key !== 'minimal') {
    desired = Math.max(desired, 65_536);
  }
  return modelCap ? Math.min(desired, modelCap) : desired;
}

/** Pick the closest supported effort level for a model given a desired effort tier. */
export function matchSupportedEffort(desiredEffort, efforts = [], defaultEffort = null) {
  if (!Array.isArray(efforts) || efforts.length === 0) {
    return desiredEffort && desiredEffort !== 'auto' ? desiredEffort : undefined;
  }
  const ids = efforts.map(e => (typeof e === 'string' ? e : e?.id)).filter(Boolean);
  if (ids.length === 0) return undefined;
  if (!desiredEffort || desiredEffort === 'auto') {
    return defaultEffort && ids.includes(defaultEffort) ? defaultEffort : ids[Math.floor((ids.length - 1) / 2)];
  }
  const lower = desiredEffort.toLowerCase();
  const exact = ids.find(id => id.toLowerCase() === lower);
  if (exact) return exact;

  // Ordered fallback ladder across vendor naming schemes
  const ladder = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const idx = ladder.indexOf(lower);
  if (idx >= 0) {
    for (let dist = 1; dist < ladder.length; dist++) {
      const up = ladder[idx + dist];
      if (up) {
        const hit = ids.find(id => id.toLowerCase() === up);
        if (hit) return hit;
      }
      const down = ladder[idx - dist];
      if (down) {
        const hit = ids.find(id => id.toLowerCase() === down);
        if (hit) return hit;
      }
    }
  }
  return defaultEffort && ids.includes(defaultEffort) ? defaultEffort : ids[0];
}

/** Read optional `ctx.localAgentHub` service (never snooping `ctx.loader.entries()`). */
function discoverHubMetadata(ctx, hubService = null, hubSnapshot = null) {
  const byId = new Map();
  const subagentOnly = [];
  const hub = hubService ?? getOptionalService(ctx, 'localAgentHub');
  if (!hub) {
    return { byId, subagentOnly, hubCatalog: null };
  }
  try {
    const rawProviders = hubSnapshot?.providers
      ?? (typeof hub.listProviders === 'function' ? hub.listProviders() : []);
    const hubCatalog = hubSnapshot?.catalog
      ?? (typeof hub.getCatalog === 'function' ? hub.getCatalog() : null);
    const providers = Array.isArray(rawProviders) ? rawProviders : [];
    const catalogProviders = hubCatalog?.providers && typeof hubCatalog.providers === 'object'
      ? hubCatalog.providers
      : {};

    for (const p of providers) {
      if (!p || typeof p !== 'object' || !p.id) continue;
      const driver = String(p.kind ?? p.driver ?? 'openai-compat');
      const isExternalCli = EXTERNAL_CLI_DRIVERS.has(driver);
      const hubProvCat = catalogProviders[p.id];
      const hubModels = Array.isArray(hubProvCat?.models) ? hubProvCat.models : [];
      const supportsSubagent = Boolean(p.supportsSubagent ?? p.roles?.subagent);
      const meta = {
        id: p.id,
        name: p.displayName || p.id,
        driver,
        source: 'agent-hub',
        enabled: p.enabled !== false,
        ready: p.ready !== false,
        isExternalCli,
        transportKind: isExternalCli ? 'external-cli' : 'native-spawn',
        supportsSubagent,
        subagentProviderName: p.subagentProviderName || `agent-hub:${p.id}`,
        defaultModel: p.defaultModel || hubModels[0]?.id || '',
        roleHint: p.roleHint || '',
        hubModels,
      };
      byId.set(p.id, meta);
      if (meta.enabled && supportsSubagent) {
        subagentOnly.push(meta);
      }
    }
    return { byId, subagentOnly, hubCatalog };
  } catch {
    return { byId: new Map(), subagentOnly: [], hubCatalog: null };
  }
}

export function isQuotaHealthy(entry, quotaGuardPercent = 15, providerQuotaLimits = {}, modelId = null) {
  const providerLimit = resolveProviderQuotaLimit(entry?.provider, entry?.quota, providerQuotaLimits);
  if (providerLimit && providerLimit.maxDeltaPercent === 0) return false;
  if (!entry?.quota) return true;
  if (entry.quota.status !== 'ok') return true;
  if (entry.quota.kind === 'balance' && entry.quota.tone === 'critical') return false;

  const targetModelId = modelId ?? entry?.id ?? null;
  const effectiveRemaining = resolveEffectiveQuotaPercent(entry.quota, providerLimit, targetModelId);
  const floor = (providerLimit && typeof providerLimit.minRemainingPercent === 'number' && Number.isFinite(providerLimit.minRemainingPercent))
    ? providerLimit.minRemainingPercent
    : quotaGuardPercent;
  if (!Number.isFinite(floor) || floor <= 0) return true;
  if (effectiveRemaining !== null) {
    return effectiveRemaining >= floor;
  }
  return true;
}

const TRANSPORT_TIEBREAK = Object.freeze({
  'native-spawn': 2,
  'external-cli': 1,
  'external-subagent': 0,
});

const WINDOW_SHORT_LABELS = Object.freeze({
  fiveHour: '5h',
  session: 'session',
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly',
});

/**
 * Live catalog across ALL configured providers, models, reasoning efforts, external agents,
 * and (when `@local/dsh-model-quota` is active) live remaining quota/balance snapshots.
 * Never hardcodes providers or models — reflects whatever the user enabled in DSH + Agent Hub.
 */
export class ModelCatalogService {
  constructor(ctx) {
    this.ctx = ctx;
    this.quotaService = null;
    this.agentHubService = null;
    this._hubSnapshot = null;
    this._hubUnsub = null;
  }

  setQuotaService(svc) {
    this.quotaService = svc ?? null;
  }

  setAgentHubService(svc) {
    if (this._hubUnsub) {
      try { this._hubUnsub(); } catch {}
      this._hubUnsub = null;
    }
    this.agentHubService = svc ?? null;
    this._hubSnapshot = null;
    if (svc && typeof svc.onChange === 'function') {
      try {
        this._hubUnsub = svc.onChange((snapshot) => {
          this._hubSnapshot = snapshot ?? null;
        });
      } catch {
        this._hubUnsub = null;
      }
    }
  }

  getAgentHubService() {
    return this.agentHubService ?? getOptionalService(this.ctx, 'localAgentHub') ?? null;
  }

  getQuotaService() {
    return this.quotaService ?? getOptionalService(this.ctx, 'localModelQuota') ?? null;
  }

  readQuotaFor(providerId, modelId = null) {
    const svc = this.getQuotaService();
    if (!svc || typeof svc.getProviderQuota !== 'function') return null;
    try {
      return svc.getProviderQuota(providerId, modelId) ?? null;
    } catch {
      return null;
    }
  }

  currentDefaultSelection() {
    try {
      const dm = getOptionalService(this.ctx, 'agentDefaultModel');
      const sel = dm?.currentSelection?.();
      if (sel?.provider && sel?.model) {
        return {
          provider: String(sel.provider),
          model: String(sel.model),
          ...(sel.reasoningEffort ? { reasoningEffort: String(sel.reasoningEffort) } : {}),
        };
      }
    } catch {
      // ignore
    }
    return null;
  }

  /** Return complete structured catalog of all live providers, models, efforts, benchmarks, and external subagents. */
  async listCatalog({ benchmarkOverrides = {} } = {}) {
    const llm = getOptionalService(this.ctx, 'llm');
    const subagents = getOptionalService(this.ctx, 'subagents');
    const hubSvc = this.getAgentHubService();
    const { byId: hubMeta, subagentOnly } = discoverHubMetadata(this.ctx, hubSvc, this._hubSnapshot);
    const providers = [];
    const flatModels = [];

    if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
      const registered = (llm.listProviders() ?? []).filter(prov => prov?.id);
      const resolvedProviders = await Promise.all(registered.map(async (prov) => {
        const meta = hubMeta.get(prov.id);
        const transportKind = meta?.transportKind ?? 'native-spawn';
        const hubModelsById = new Map((meta?.hubModels ?? []).filter(m => m?.id).map(m => [m.id, m]));
        let rawModels = [];
        try {
          rawModels = (await llm.listModels(prov.id)) ?? [];
        } catch {
          rawModels = [];
        }
        const validItems = rawModels.filter(item => item?.id);
        const modelInfos = typeof llm.resolveModelInfo === 'function'
          ? await Promise.all(validItems.map(item => llm.resolveModelInfo(prov.id, item.id).catch(() => null)))
          : validItems.map(() => null);

        const models = validItems.map((item, idx) => {
          const info = modelInfos[idx] ?? null;
          const hubItem = hubModelsById.get(item.id) ?? null;
          const efforts = Array.isArray(info?.reasoning?.efforts) && info.reasoning.efforts.length > 0
            ? info.reasoning.efforts.map(e => ({ id: e.id, name: e.name ?? e.id }))
            : (Array.isArray(item.reasoningEfforts)
              ? item.reasoningEfforts.map(id => ({ id: String(id), name: String(id) }))
              : (Array.isArray(hubItem?.reasoningEfforts)
                ? hubItem.reasoningEfforts.map(id => ({ id: String(id), name: String(id) }))
                : []));
          const defaultEffort = info?.reasoning?.defaultEffort ?? item.defaultEffort ?? hubItem?.defaultEffort ?? null;
          const quota = this.readQuotaFor(prov.id, item.id);
          const baseEntry = {
            provider: prov.id,
            providerName: meta?.name ?? prov.name ?? prov.id,
            driver: meta?.driver ?? 'native',
            transportKind,
            id: item.id,
            name: item.name ?? hubItem?.name ?? item.id,
            contextWindow: info?.contextWindow ?? item.contextWindow ?? hubItem?.contextWindow ?? null,
            maxTokens: info?.maxTokens ?? item.maxTokens ?? hubItem?.maxTokens ?? null,
            efforts,
            defaultEffort,
            quota,
          };
          const benchmarks = getModelBenchmarkProfile(baseEntry, benchmarkOverrides);
          return {
            ...baseEntry,
            benchmarks,
            family: benchmarks.family,
          };
        });

        const providerQuota = this.readQuotaFor(prov.id, null);
        return {
          id: prov.id,
          name: meta?.name ?? prov.name ?? prov.id,
          driver: meta?.driver ?? 'native',
          source: meta?.source ?? 'dsh-llm',
          transportKind,
          roleHint: meta?.roleHint ?? '',
          quota: providerQuota,
          models,
        };
      }));

      for (const provEntry of resolvedProviders) {
        providers.push(provEntry);
        for (const m of provEntry.models) flatModels.push(m);
      }
    }

    // Include Agent Hub providers enabled ONLY as subagents (not in ctx.llm)
    for (const meta of subagentOnly) {
      if (providers.some(p => p.id === meta.id)) continue;
      const available = subagents && typeof subagents.getProvider === 'function'
        ? Boolean(subagents.getProvider(meta.subagentProviderName))
        : true;
      if (!available) continue;
      const sourceModels = meta.hubModels?.length > 0
        ? meta.hubModels
        : [{ id: meta.defaultModel || 'default', name: `${meta.name} (Subagent)` }];
      const entries = sourceModels.map((hm) => {
        const modelId = hm.id || meta.defaultModel || 'default';
        const efforts = Array.isArray(hm.reasoningEfforts)
          ? hm.reasoningEfforts.map(id => ({ id: String(id), name: String(id) }))
          : [];
        const baseEntry = {
          provider: meta.subagentProviderName,
          providerName: meta.name,
          driver: meta.driver,
          transportKind: 'external-subagent',
          id: modelId,
          name: hm.name || `${meta.name} (Subagent)`,
          contextWindow: hm.contextWindow ?? null,
          maxTokens: hm.maxTokens ?? null,
          efforts,
          defaultEffort: hm.defaultEffort ?? null,
          quota: this.readQuotaFor(meta.id, modelId),
        };
        const benchmarks = getModelBenchmarkProfile(baseEntry, benchmarkOverrides);
        return {
          ...baseEntry,
          benchmarks,
          family: benchmarks.family,
        };
      });
      for (const entry of entries) flatModels.push(entry);
      providers.push({
        id: meta.subagentProviderName,
        name: meta.name,
        driver: meta.driver,
        source: 'agent-hub-subagent',
        transportKind: 'external-subagent',
        roleHint: meta.roleHint,
        quota: this.readQuotaFor(meta.id, null),
        models: entries,
      });
    }

    let quotaOverview = null;
    const quotaSvc = this.getQuotaService();
    if (quotaSvc && typeof quotaSvc.getOverview === 'function') {
      try { quotaOverview = quotaSvc.getOverview(); } catch {}
    }

    return {
      defaultSelection: this.currentDefaultSelection(),
      quotaConnected: Boolean(quotaSvc),
      quotaProviders: quotaOverview?.providers ?? [],
      providers,
      models: flatModels,
    };
  }

  /** Lookup a model entry from a snapshot catalog (with fuzzy fallback by model ID). */
  findModel(catalog, provider, model) {
    if (!catalog?.models?.length) return null;
    if (provider && model) {
      const exact = catalog.models.find(m => m.provider === provider && m.id === model);
      if (exact) return exact;
    }
    if (model) {
      const byModel = catalog.models.find(m => m.id === model);
      if (byModel) return byModel;
    }
    if (provider) {
      const byProv = catalog.models.find(m => m.provider === provider);
      if (byProv) return byProv;
    }
    return null;
  }

  /**
   * Resolve the concrete `ModelRoute` for a given role, combining:
   *  1. Explicit node/prompt route
   *  2. Session role overrides (from composer Factory popover)
   *  3. Settings/Blueprint global role routes
   *  4. Multi-domain quality-first benchmark scoring + true cross-family critic diversity + quota awareness
   */
  resolveRouteForRole({
    role,
    catalog,
    explicitRoute = null,
    sessionOverrides = {},
    settingsRoleRoutes = {},
    qualityPreset = 'balanced',
    fallbackRoute = null,
    excludeRoute = null,
    quotaAware = true,
    quotaGuardPercent = 15,
    taskDomain = null,
    objective = '',
    workspaceContext = null,
    providerQuotaLimits = {},
    benchmarkOverrides = {},
  }) {
    const preset = QUALITY_PRESETS[qualityPreset] ?? QUALITY_PRESETS.balanced;
    const presetEffort = preset.defaultEffortByRole?.[role] ?? 'medium';

    const candidates = [
      explicitRoute,
      sessionOverrides?.[role],
      settingsRoleRoutes?.[role],
    ].filter(Boolean);

    let chosenProvider = '';
    let chosenModel = '';
    let chosenEffort = 'auto';
    let chosenMaxTokens = 'auto';
    let chosenTransport = 'auto';
    let routeOwnerLocked = false;

    for (const c of candidates) {
      const norm = normalizeModelRoute(c);
      // Never splice `{ provider }` from a higher-priority override with `{ model }` from a lower-priority override!
      if (!routeOwnerLocked && (norm.provider || norm.model)) {
        chosenProvider = norm.provider;
        chosenModel = norm.model;
        if (norm.transport && norm.transport !== 'auto') chosenTransport = norm.transport;
        routeOwnerLocked = true;
      }
      if (chosenEffort === 'auto' && norm.reasoningEffort && norm.reasoningEffort !== 'auto') {
        chosenEffort = norm.reasoningEffort;
      }
      if (chosenMaxTokens === 'auto' && norm.maxTokens !== 'auto') chosenMaxTokens = norm.maxTokens;
      if (!routeOwnerLocked && chosenTransport === 'auto' && norm.transport !== 'auto') chosenTransport = norm.transport;
    }

    const userPinnedModel = Boolean(chosenProvider || chosenModel);
    const def = fallbackRoute ?? catalog?.defaultSelection ?? null;
    const resolvedDomain = taskDomain ?? classifyTaskDomain(objective, workspaceContext);
    let selectionReason = '';

    const rankScored = (list) => [...list].sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const ta = TRANSPORT_TIEBREAK[a.modelEntry.transportKind] ?? 0;
      const tb = TRANSPORT_TIEBREAK[b.modelEntry.transportKind] ?? 0;
      if (tb !== ta) return tb - ta;
      const aIsDef = def && a.modelEntry.provider === def.provider && a.modelEntry.id === def.model ? 1 : 0;
      const bIsDef = def && b.modelEntry.provider === def.provider && b.modelEntry.id === def.model ? 1 : 0;
      if (bIsDef !== aIsDef) return bIsDef - aIsDef;
      return `${a.modelEntry.provider}/${a.modelEntry.id}`.localeCompare(`${b.modelEntry.provider}/${b.modelEntry.id}`);
    });

    if (userPinnedModel) {
      selectionReason = 'Pinned by user';
      // If only provider was pinned without a model, pick the best model inside that provider
      if (chosenProvider && !chosenModel && Array.isArray(catalog?.models)) {
        const providerPool = catalog.models.filter(m => m.provider === chosenProvider);
        if (providerPool.length > 0) {
          const scored = providerPool.map(modelEntry => ({
            modelEntry,
            ...scoreModelForRole({
              modelEntry,
              role,
              taskDomain: resolvedDomain,
              qualityPreset,
              quotaAware,
              quotaGuardPercent,
              providerQuotaLimits,
              excludeRoute,
              benchmarkOverrides,
            }),
          }));
          const best = rankScored(scored)[0];
          if (best) chosenModel = best.modelEntry.id;
        }
      }
    } else if (Array.isArray(catalog?.models) && catalog.models.length > 0) {
      const scored = catalog.models.map(modelEntry => ({
        modelEntry,
        ...scoreModelForRole({
          modelEntry,
          role,
          taskDomain: resolvedDomain,
          qualityPreset,
          quotaAware,
          quotaGuardPercent,
          providerQuotaLimits,
          excludeRoute,
          benchmarkOverrides,
        }),
      }));

      const eligibleHealthy = scored.filter(s => s.eligible && !s.quotaBlocked);
      const eligibleAny = scored.filter(s => s.eligible);
      const pool = eligibleHealthy.length > 0
        ? eligibleHealthy
        : (eligibleAny.length > 0 ? eligibleAny : scored);

      const winner = rankScored(pool)[0];
      if (winner) {
        chosenProvider = winner.modelEntry.provider;
        chosenModel = winner.modelEntry.id;
        selectionReason = winner.reason;
      }
    } else if (def?.provider || def?.model) {
      chosenProvider = def.provider || '';
      chosenModel = def.model || '';
      selectionReason = 'Default session route';
    }

    if (!chosenProvider && def?.provider) chosenProvider = def.provider;
    if (!chosenModel && def?.model) chosenModel = def.model;

    const modelEntry = this.findModel(catalog, chosenProvider, chosenModel);
    if (modelEntry) {
      chosenProvider = modelEntry.provider;
      chosenModel = modelEntry.id;
      if (chosenTransport === 'auto') chosenTransport = modelEntry.transportKind;
    }

    const desiredEffort = chosenEffort === 'auto' ? presetEffort : chosenEffort;
    const resolvedEffort = modelEntry
      ? (matchSupportedEffort(desiredEffort, modelEntry.efforts, modelEntry.defaultEffort) ?? desiredEffort)
      : desiredEffort;

    return {
      provider: chosenProvider,
      model: chosenModel,
      reasoningEffort: resolvedEffort || 'auto',
      maxTokens: chosenMaxTokens,
      transport: chosenTransport === 'auto' ? 'native-spawn' : chosenTransport,
      selectionReason: selectionReason || (userPinnedModel ? 'Pinned by user' : 'Fallback route'),
    };
  }

  /** Summarize catalog concisely (including benchmark scores and live quota windows) for the Orchestrator prompt. */
  summarizeForPrompt(catalog, { quotaAware = true, quotaGuardPercent = 15, providerQuotaLimits = {} } = {}) {
    if (!catalog?.providers?.length) return 'No external catalog metadata available; use the default session route.';

    const formatWindows = (windows) => {
      if (!Array.isArray(windows) || windows.length === 0) return '';
      const parts = [];
      for (const w of windows) {
        if (typeof w?.remainingPercent !== 'number' || !Number.isFinite(w.remainingPercent)) continue;
        const label = WINDOW_SHORT_LABELS[w.window] ?? w.label ?? w.window ?? 'win';
        parts.push(`${label}:${Math.round(w.remainingPercent)}%`);
      }
      return parts.length > 0 ? ` (${parts.join(', ')})` : '';
    };

    const formatQuota = (q, providerId, modelId = null) => {
      const limit = resolveProviderQuotaLimit(providerId, q, providerQuotaLimits);
      if (limit && limit.maxDeltaPercent === 0) {
        return 'EXCLUDED by quota policy (0%)';
      }
      if (!quotaAware || !q || q.status !== 'ok') return '';
      const pool = matchQuotaPoolForModel(q, modelId);
      const winText = formatWindows(pool?.windows ?? q.windows);
      const effectiveFloor = (limit && typeof limit.minRemainingPercent === 'number' && Number.isFinite(limit.minRemainingPercent))
        ? limit.minRemainingPercent
        : quotaGuardPercent;
      const effectivePct = resolveEffectiveQuotaPercent(q, limit, modelId);
      if (effectivePct !== null) {
        const pct = Math.round(effectivePct);
        const flag = pct < effectiveFloor ? ' — LOW QUOTA, avoid unless user requested' : (pct < 30 ? ' — warn' : '');
        return `quota=${pct}% left${winText}${flag}`;
      }
      if (q.balanceText) {
        const flag = q.tone === 'critical' ? ' — DEPLETED' : '';
        return `balance=${q.balanceText}${flag}`;
      }
      return '';
    };

    const lines = [];
    for (const p of catalog.providers) {
      const provQ = formatQuota(p.quota, p.id, null);
      // Sort models by overall quality (preferring quota-healthy models) BEFORE slicing to 12 so flagships are never dropped
      const rankedModels = [...(p.models ?? [])].sort((a, b) => {
        const aHealthy = isQuotaHealthy(a, quotaGuardPercent, providerQuotaLimits, a.id) ? 1 : 0;
        const bHealthy = isQuotaHealthy(b, quotaGuardPercent, providerQuotaLimits, b.id) ? 1 : 0;
        if (bHealthy !== aHealthy) return bHealthy - aHealthy;
        const ba = a.benchmarks ?? getModelBenchmarkProfile(a);
        const bb = b.benchmarks ?? getModelBenchmarkProfile(b);
        return (bb?.overall ?? 75) - (ba?.overall ?? 75) || String(a.id).localeCompare(String(b.id));
      });
      const modelList = rankedModels.slice(0, 12).map((m) => {
        const parts = [];
        const b = m.benchmarks ?? getModelBenchmarkProfile(m);
        if (b) {
          parts.push(`code=${b.coding}/research=${b.research}/reason=${b.reasoning}/review=${b.review}`);
        }
        if (m.efforts?.length) parts.push(`efforts: ${m.efforts.map(e => e.id).join(',')}`);
        const mq = formatQuota(m.quota, p.id, m.id);
        if (mq && mq !== provQ) parts.push(mq);
        return parts.length ? `${m.id} [${parts.join(' | ')}]` : m.id;
      }).join('; ');
      const meta = [
        p.name,
        `transport=${p.transportKind}`,
        provQ,
        p.roleHint ? `hint=${p.roleHint}` : '',
      ].filter(Boolean).join(', ');
      lines.push(`- provider="${p.id}" (${meta}): ${modelList}`);
    }
    return lines.join('\n');
  }
}
