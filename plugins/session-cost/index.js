import { z } from 'zod';
import S from '@deepseek-ai/schemastery';
import { initialState, foldUsage, viewUsage, priceUsage } from './accounting.js';
import { createPricing, TariffSchema } from './pricing.js';

// Native Config enables the built-in configuration inspector/editor. Strict
// semantic validation remains in createPricing, including duplicate thresholds.
const finiteRate = () => S.number().min(0).max(Number.MAX_VALUE);
const rateFields = () => ({ input: finiteRate(), output: finiteRate(), cacheRead: finiteRate(), cacheWrite: finiteRate() });
const tier = S.object({ inputTokensAbove: S.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).required(), ...rateFields() });
export const Config = S.object({
  useCatalog: S.boolean().default(true).description('Use the bundled reference tariff snapshot.'),
  prices: S.array(S.object({
    provider: S.string().min(1).required(), model: S.string().min(1).required(),
    enabled: S.boolean().default(true), ...rateFields(), tiers: S.array(tier),
  })).default([]).description('Exact-route tariff overrides, USD per million tokens. Each override replaces the whole tariff.'),
});

export const inject = ['sessionProjections'];
export const PROJECTION_KEY = 'yuzuruSessionCost';

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const routeId = { provider: z.string().nullable(), model: z.string().nullable() };
const buckets = { uncachedInputTokens: count, outputTokens: count, cacheReadTokens: count, cacheWriteTokens: count };
const threshold = z.union([z.literal(-1), count, z.null()]);
const route = z.object({ ...routeId, ...buckets, bands: z.array(z.object({ threshold, ...buckets }).strict()) }).strict();
const issueKind = z.enum(['erroredAttempt', 'abortedWithoutUsage', 'completedWithoutUsage', 'invalidUsageEvents']).nullable();

export const IssuesSchema = z.object({
  retriedErrorAttempts: count,
  erroredAttemptsWithoutUsage: count,
  abortedWithoutUsage: count,
  completedWithoutUsage: count,
  invalidUsageEvents: count,
}).strict();

export const UsageViewSchema = z.object({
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

export const StateSchema = SessionStateSchema.extend({ own: SessionStateSchema.optional() });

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

export const CostViewSchema = PricedUsageSchema.extend({ own: PricedUsageSchema.optional() });

export function createDefinition(config = {}) {
  const pricing = createPricing(config);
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

export function apply(ctx, config) {
  // register owns its disposer on this plugin's calling fiber. No timers, log writes, or model calls.
  ctx.sessionProjections.register(createDefinition(config));
}
