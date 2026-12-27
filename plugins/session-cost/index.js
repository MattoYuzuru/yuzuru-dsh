import { initialState, foldUsage, viewUsage, priceUsage, separateReasoningTokens } from './accounting.js';
import { createPricing, TariffSchema, Config as PricingConfig } from './pricing.js';

let z = null;
try {
  const mod = await import('zod');
  if (typeof mod?.z?.object === 'function') z = mod.z;
} catch {
  // Standalone runtime without zod installed
}

let S = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  if (typeof mod?.default?.object === 'function') S = mod.default;
} catch {
  // Standalone runtime without @deepseek-ai/schemastery installed
}

let CordisService = null;
try {
  const mod = await import('@deepseek-ai/cordis');
  if (typeof mod?.Service === 'function') CordisService = mod.Service;
} catch {
  // Standalone runtime without @deepseek-ai/cordis installed
}

let Config;
if (S) {
  // Native Config enables the built-in configuration inspector/editor. Strict
  // semantic validation remains in createPricing, including duplicate thresholds.
  const finiteRate = () => S.number().min(0).max(Number.MAX_VALUE);
  const rateFields = () => ({ input: finiteRate(), output: finiteRate(), cacheRead: finiteRate(), cacheWrite: finiteRate(), reasoning: finiteRate() });
  const tier = S.object({ inputTokensAbove: S.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).required(), ...rateFields() });
  Config = S.object({
    useCatalog: S.boolean().default(true).description('Use the bundled reference tariff snapshot.'),
    prices: S.array(S.object({
      provider: S.string().min(1).required(), model: S.string().min(1).required(),
      enabled: S.boolean().default(true), ...rateFields(), tiers: S.array(tier),
    })).default([]).description('Exact-route tariff overrides, USD per million tokens. Each override replaces the whole tariff.'),
  });
} else {
  Config = Object.freeze({
    toJSON() {
      return {
        type: 'object',
        properties: {
          useCatalog: { type: 'boolean', default: true },
          prices: { type: 'array', default: [] },
        },
      };
    },
    '~standard': Object.freeze({
      version: 1,
      vendor: 'session-cost',
      validate(input) {
        const res = PricingConfig.safeParse(input);
        if (res.success) return { value: res.data };
        return { issues: [{ message: res.error?.message || 'Invalid session-cost config' }] };
      },
    }),
  });
}

export { Config };
export const inject = ['sessionProjections'];
export const provide = ['modelPricing'];
export const PROJECTION_KEY = 'yuzuruSessionCost';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonNegInt = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);

let IssuesSchema;
let UsageViewSchema;
let StateSchema;
let CostViewSchema;

if (z) {
  const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
  const routeId = { provider: z.string().nullable(), model: z.string().nullable() };
  const buckets = {
    uncachedInputTokens: count,
    outputTokens: count,
    cacheReadTokens: count,
    cacheWriteTokens: count,
    reasoningTokens: count,
  };
  const threshold = z.union([z.literal(-1), count, z.null()]);
  const route = z.object({ ...routeId, ...buckets, bands: z.array(z.object({ threshold, ...buckets }).strict()) }).strict();
  const issueKind = z.enum(['erroredAttempt', 'abortedWithoutUsage', 'completedWithoutUsage', 'invalidUsageEvents']).nullable();

  IssuesSchema = z.object({
    retriedErrorAttempts: count,
    erroredAttemptsWithoutUsage: count,
    abortedWithoutUsage: count,
    completedWithoutUsage: count,
    invalidUsageEvents: count,
  }).strict();

  UsageViewSchema = z.object({
    routes: z.array(route),
    incomplete: z.boolean(),
    issues: IssuesSchema,
    scope: z.literal('session-history'),
    inheritedEventCount: count,
  }).strict();

  const SessionStateSchema = z.object({
    route: z.object(routeId).strict(),
    last: z.object({
      turn: count,
      step: count,
      route: z.object(routeId).strict(),
      buckets: z.object(buckets).strict().nullable(),
      threshold,
      incomplete: z.boolean(),
      issueKind,
    }).strict().nullable(),
    pendingRetry: z.object({ turn: count, step: count }).strict().nullable(),
    incomplete: z.boolean(),
    issues: IssuesSchema,
    view: UsageViewSchema,
  }).strict();

  StateSchema = SessionStateSchema.extend({ own: SessionStateSchema.optional() });

  const usd = z.number().finite().nonnegative();
  const ratio = z.number().min(0).max(1).nullable();

  const pricedRoute = route.extend({
    knownUsd: usd,
    totalUsd: usd.nullable(),
    unpriced: z.boolean(),
    reasons: z.array(z.string()),
    missingRates: z.array(z.string()),
    cacheSavingsUsd: usd,
    cacheHitRatio: ratio,
    name: z.string(),
    pricingSource: z.string().nullable(),
    referenceTarget: z.string().nullable(),
    rates: TariffSchema.nullable(),
  });

  const PricedUsageSchema = UsageViewSchema.extend({
    knownUsd: usd,
    totalUsd: usd.nullable(),
    cacheSavingsUsd: usd,
    cacheHitRatio: ratio,
    unpriced: z.array(pricedRoute),
    perRoute: z.array(pricedRoute),
    catalog: z.object({ source: z.string(), asOf: z.string(), useCatalog: z.boolean() }).strict(),
  });

  CostViewSchema = PricedUsageSchema.extend({ own: PricedUsageSchema.optional() });
} else {
  const makeFallbackValidator = (label, check) => Object.freeze({
    parse(value) {
      if (!check(value)) throw new Error(`Invalid ${label}`);
      return value;
    },
    safeParse(value) {
      try {
        if (!check(value)) return { success: false, error: new Error(`Invalid ${label}`) };
        return { success: true, data: value };
      } catch (error) {
        return { success: false, error };
      }
    },
  });
  const checkIssues = (v) => isPlainObject(v)
    && ['retriedErrorAttempts', 'erroredAttemptsWithoutUsage', 'abortedWithoutUsage', 'completedWithoutUsage', 'invalidUsageEvents']
      .every(k => isNonNegInt(v[k]));
  const checkUsageView = (v) => isPlainObject(v) && Array.isArray(v.routes) && typeof v.incomplete === 'boolean' && checkIssues(v.issues);
  IssuesSchema = makeFallbackValidator('IssuesSchema', checkIssues);
  UsageViewSchema = makeFallbackValidator('UsageViewSchema', checkUsageView);
  StateSchema = makeFallbackValidator('StateSchema', (v) => isPlainObject(v) && checkUsageView(v.view));
  CostViewSchema = makeFallbackValidator('CostViewSchema', (v) => checkUsageView(v) && Array.isArray(v.perRoute) && typeof v.knownUsd === 'number');
}

export { IssuesSchema, UsageViewSchema, StateSchema, CostViewSchema };

function formatPricingDescriptor(entry) {
  if (!entry || !entry.rates) return null;
  const r = entry.rates;
  const tiers = Array.isArray(r.tiers) && r.tiers.length > 0
    ? Object.freeze(r.tiers.map(t => Object.freeze({
        inputTokensAbove: t.inputTokensAbove,
        inputPerM: t.input ?? r.input ?? 0,
        outputPerM: t.output ?? r.output ?? 0,
        ...(t.cacheRead !== undefined ? { cachedInputPerM: t.cacheRead } : {}),
        ...(t.cacheWrite !== undefined ? { cacheWritePerM: t.cacheWrite } : {}),
        ...(t.reasoning !== undefined ? { reasoningPerM: t.reasoning } : {}),
      })))
    : undefined;
  return Object.freeze({
    matched: true,
    key: `${entry.provider}/${entry.model}`,
    inputPerM: r.input ?? 0,
    outputPerM: r.output ?? 0,
    ...(r.cacheRead !== undefined ? { cachedInputPerM: r.cacheRead } : {}),
    ...(r.cacheWrite !== undefined ? { cacheWritePerM: r.cacheWrite } : {}),
    ...(r.reasoning !== undefined ? { reasoningPerM: r.reasoning } : {}),
    ...(tiers ? { tiers } : {}),
    currency: 'USD',
    source: entry.source,
  });
}

function nonNegFiniteTokenCount(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0;
}

export function createModelPricingService(pricing) {
  function resolveEntry(modelId, providerId) {
    if (typeof modelId !== 'string') return null;
    const cleanModel = modelId.trim();
    if (cleanModel === '') return null;
    const cleanProvider = typeof providerId === 'string' && providerId.trim() !== '' ? providerId.trim() : null;

    if (cleanProvider) {
      const exact = pricing.describe(cleanProvider, cleanModel);
      if (exact) return exact;
      if (cleanModel.startsWith(`${cleanProvider}/`)) {
        const stripped = cleanModel.slice(cleanProvider.length + 1);
        const strippedHit = pricing.describe(cleanProvider, stripped);
        if (strippedHit) return strippedHit;
      }
      return null;
    }

    const slash = cleanModel.indexOf('/');
    if (slash > 0) {
      const p = cleanModel.slice(0, slash);
      const m = cleanModel.slice(slash + 1);
      const splitHit = pricing.describe(p, m);
      if (splitHit) return splitHit;
    }
    return pricing.findByModel?.(cleanModel) ?? null;
  }

  return Object.freeze({
    resolve(modelId, providerId) {
      try {
        return formatPricingDescriptor(resolveEntry(modelId, providerId));
      } catch {
        return null;
      }
    },
    priceUsage(usage) {
      try {
        if (!isPlainObject(usage)) return null;
        const resolved = formatPricingDescriptor(resolveEntry(usage.model, usage.provider));
        if (!resolved) return null;

        const inputTokens = nonNegFiniteTokenCount(usage.inputTokens);
        const outputTokens = nonNegFiniteTokenCount(usage.outputTokens);
        const cacheReadTokens = nonNegFiniteTokenCount(
          usage.cacheReadTokens !== undefined ? usage.cacheReadTokens : usage.cachedInputTokens,
        );
        const cacheWriteTokens = nonNegFiniteTokenCount(usage.cacheWriteTokens);
        const rawReasoning = nonNegFiniteTokenCount(usage.reasoningTokens);
        const reasoningTokens = rawReasoning > 0
          ? separateReasoningTokens(
              {
                inputTokens: Math.floor(inputTokens),
                outputTokens: Math.floor(outputTokens),
                cacheReadTokens: Math.floor(cacheReadTokens),
                cacheWriteTokens: Math.floor(cacheWriteTokens),
                reasoningTokens: Math.floor(rawReasoning),
                ...(usage.totalTokens !== undefined ? { totalTokens: Math.floor(nonNegFiniteTokenCount(usage.totalTokens)) } : {}),
              },
              { provider: typeof usage.provider === 'string' ? usage.provider : null, model: typeof usage.model === 'string' ? usage.model : null },
            )
          : 0;

        const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
        let active = resolved;
        if (Array.isArray(resolved.tiers)) {
          for (const tier of resolved.tiers) {
            if (promptTokens > tier.inputTokensAbove && (active === resolved || tier.inputTokensAbove > active.inputTokensAbove)) {
              active = tier;
            }
          }
        }

        const inputRate = active.inputPerM ?? resolved.inputPerM ?? 0;
        const outputRate = active.outputPerM ?? resolved.outputPerM ?? 0;
        const cachedRate = active.cachedInputPerM ?? resolved.cachedInputPerM;
        const cacheWriteRate = active.cacheWritePerM ?? resolved.cacheWritePerM;
        const reasoningRate = active.reasoningPerM ?? resolved.reasoningPerM ?? outputRate;

        const inputUsd = (inputTokens * inputRate) / 1_000_000;
        const outputUsd = (outputTokens * outputRate) / 1_000_000;
        const cachedUsd = cachedRate !== undefined ? (cacheReadTokens * cachedRate) / 1_000_000 : 0;
        const cacheWriteUsd = cacheWriteRate !== undefined ? (cacheWriteTokens * cacheWriteRate) / 1_000_000 : 0;
        const reasoningUsd = (reasoningTokens * reasoningRate) / 1_000_000;
        const cacheSavingsUsd = cachedRate !== undefined && inputRate > cachedRate
          ? (cacheReadTokens * (inputRate - cachedRate)) / 1_000_000
          : 0;
        const totalUsd = inputUsd + outputUsd + cachedUsd + cacheWriteUsd + reasoningUsd;
        if (!Number.isFinite(totalUsd)) return null;

        return Object.freeze({
          matched: true,
          matchedModel: resolved.key,
          totalUsd,
          inputUsd,
          outputUsd,
          cachedUsd,
          cacheWriteUsd,
          reasoningUsd,
          cacheSavingsUsd,
        });
      } catch {
        return null;
      }
    },
  });
}

export function createDefinition(config = {}, pricingInstance = undefined) {
  const pricing = pricingInstance ?? createPricing(config);
  const views = new WeakMap();
  function pricedView(state) {
    const raw = viewUsage(state);
    if (views.has(raw)) return views.get(raw);
    const priced = priceUsage(raw, pricing.resolve);
    const perRoute = priced.perRoute.map((item) => {
      const entry = pricing.describe(item.provider, item.model);
      return {
        ...item,
        name: entry?.name ?? item.model ?? '',
        pricingSource: entry?.source ?? null,
        referenceTarget: entry?.referenceTarget ?? null,
        rates: entry?.rates ?? null,
      };
    });
    const result = {
      ...raw,
      ...priced,
      perRoute,
      unpriced: perRoute.filter((item) => item.unpriced),
      catalog: pricing.info,
    };
    views.set(raw, result);
    return result;
  }
  function init(header, inheritedEventCount) {
    const state = initialState(header, inheritedEventCount);
    if (state.view.inheritedEventCount > 0) state.own = initialState(header);
    return state;
  }
  function apply(state, event) {
    const history = foldUsage(state, event, pricing.resolve);
    if (!state.own) return history;
    // Historical usage stays available for inspection. Only replay model
    // selection up to the fork boundary when building independently billed usage.
    const ownEvent = event?.type === 'request/header'
      || (Number.isSafeInteger(event?.seq) && event.seq >= state.view.inheritedEventCount);
    if (!ownEvent) return history;
    const own = foldUsage(state.own, event, pricing.resolve);
    return own === state.own ? history : { ...history, own };
  }
  const forkViews = new WeakMap();
  function view(state) {
    const history = pricedView(state);
    if (!state.own) return history;
    const own = pricedView(state.own);
    const cached = forkViews.get(history);
    if (cached?.own === own) return cached;
    const combined = { ...history, own };
    forkViews.set(history, combined);
    return combined;
  }
  return {
    key: PROJECTION_KEY,
    stateVersion: pricing.stateVersion,
    stateSchema: StateSchema,
    init,
    apply,
    wire: { viewSchema: CostViewSchema, view },
  };
}

export function apply(ctx, config = {}) {
  const pricing = createPricing(config);
  const modelPricingApi = createModelPricingService(pricing);

  if (CordisService && typeof ctx?.provide === 'function') {
    class ModelPricing extends CordisService {
      constructor(targetCtx) {
        super(targetCtx, 'modelPricing', true);
      }
      resolve(modelId, providerId) { return modelPricingApi.resolve(modelId, providerId); }
      priceUsage(usage) { return modelPricingApi.priceUsage(usage); }
    }
    new ModelPricing(ctx);
  } else if (ctx && typeof ctx === 'object') {
    let provided = false;
    if (typeof ctx.provide === 'function') {
      try {
        ctx.provide('modelPricing', modelPricingApi);
        provided = true;
      } catch {}
    }
    if (!provided && typeof ctx.set === 'function') {
      try {
        ctx.set('modelPricing', modelPricingApi);
        provided = true;
      } catch {}
    }
    if (!provided) {
      ctx.modelPricing = modelPricingApi;
      ctx.effect?.(() => () => {
        if (ctx.modelPricing === modelPricingApi) delete ctx.modelPricing;
      }, 'session-cost: modelPricing');
    }
  }

  // register owns its disposer on this plugin's calling fiber. No timers, log writes, or model calls.
  ctx?.sessionProjections?.register?.(createDefinition(config, pricing));
}
