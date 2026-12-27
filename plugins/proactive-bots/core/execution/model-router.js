/**
 * Subscription-First, Quota- & Benchmark-Aware Multi-Model Router (`ModelRouter`).
 *
 * Covers:
 *  - 3 Billing Tiers (`free_local`, `flat_subscription`, `cash_api`)
 *  - 4 Capability Tiers (`T0_REFLEX`, `T1_WORKER`, `T2_DEEP_REASONER`, `T3_ARCHITECT_PLANNER`)
 *  - All 5 $0-marginal subscription families (`ollama`, `qwen-token-plan-individual`,
 *    `zai-54`/`zai`, `codex`, `antigravity`) + `deepseek-official` (`deepseek-flash` / `1214` dynamic match)
 *    + `openai` + `google`
 *  - Ollama loopback `/api/tags` + `/api/ps` warm-model probe (15s cached, non-blocking)
 *  - Multi-pool `localModelQuota` awareness (including Antigravity 3P `20%` floor!)
 *  - Voice Fast-Track rule (never routes T0 voice acks to cold CLI/ACP drivers!)
 *  - Cross-family Blind Skeptical Verifier selection
 *  - 272k OpenAI price-cliff preflight & zero silent cash spillover under `subscription_first`
 *  - Compact Orchestrator Routing Matrix prompt generator
 *  - Live switching helper + RU/EN voice/chat intent parser
 */

import { chatIntent } from './chat-intent.js';
import { DEFAULT_MODEL_ROUTING_POLICY, OPENAI_272K_PRICE_CLIFF_TOKENS } from '../domain/defaults.js';
import { getOptionalService } from '../shared/cordis-utils.js';
import {
  CashGuard,
  classifyBillingTier,
  classifyCashSubTier,
  estimateTurnCostUsd,
  lookupTariff,
} from './cash-guard.js';

const EXTERNAL_CLI_PROVIDERS = new Set(['codex', 'openai-codex', 'antigravity', 'claude-code']);
function providerId(provider) {
  return String(provider ?? '').trim().toLowerCase().replace(/^(?:agent-hub:|hub-)/, '');
}

export const KNOWN_PROVIDERS = new Set([
  'ollama',
  'qwen-token-plan-individual',
  'zai-54',
  'zai',
  'codex',
  'antigravity',
  'deepseek-official',
  'openai',
  'google',
  'browser',
  'llama-server',
  'llama.cpp',
  'mlx',
  'local',
  'zai-coding-cn',
  'qwen-token-plan',
  'qwen-token-plan-cn',
  'openai-codex',
  'claude-code',
  'copilot',
  'deepseek',
  'deepseek-account',
  'anthropic',
  'openrouter',
  'moonshot',
  'moonshotai',
]);

export function isKnownModelProvider(provider) {
  const p = providerId(provider);
  if (!p) return false;
  if (KNOWN_PROVIDERS.has(p)) return true;
  return DEFAULT_CONNECTED_MODELS.some(m => m.provider.toLowerCase() === p);
}

export function isLocalFreeProvider(provider) {
  return classifyBillingTier(provider) === 'free_local';
}

/**
 * Strict billing-policy gate ensuring `free_only` NEVER invokes ANY cloud/subscription/cash provider.
 * Accepts either a policy object (`{ billingPolicy }`) or a raw billingPolicy string plus optional `settings`.
 */
export function isRoutePermittedByBillingPolicy(route, policyOrBilling = DEFAULT_MODEL_ROUTING_POLICY, optsOrSettings = {}) {
  if (!route?.provider) return false;
  const userPinned = optsOrSettings?.userPinned === true;
  const policy = typeof policyOrBilling === 'string' ? { billingPolicy: policyOrBilling } : policyOrBilling;
  const tier = route.billingTier || classifyBillingTier(route.provider);
  const permits = (bp, cashGuard) => {
    if (bp === 'free_only') return tier === 'free_local';
    if (bp === 'unrestricted' || tier !== 'cash_api') return true;
    if (bp === 'subscription_first') return userPinned;
    if (bp === 'budget_cash_allowed') {
      return userPinned || cashGuard?.allowPremiumCashAuto === true
        || classifyCashSubTier(providerId(route.provider), route.model) !== 'premium';
    }
    return false;
  };
  return permits(policy?.billingPolicy ?? optsOrSettings?.billingPolicy ?? 'subscription_first', policy?.cashGuard)
    && (!optsOrSettings?.billingPolicy || permits(optsOrSettings.billingPolicy, optsOrSettings.cashGuard));
}

// A bot may tighten fleet limits, never relax them. Use a copy so the manifest
// persisted by the owner remains independent of transient settings.
export function applyFleetLimits(policy, settings) {
  if (!settings) return policy;
  const levels = ['free_only', 'subscription_first', 'budget_cash_allowed', 'unrestricted'];
  const botLevel = levels.indexOf(policy?.billingPolicy ?? 'subscription_first');
  const fleetLevel = levels.indexOf(settings.billingPolicy ?? 'unrestricted');
  const cashGuard = { ...DEFAULT_MODEL_ROUTING_POLICY.cashGuard, ...policy?.cashGuard };
  for (const [field, limit] of [
    ['softCapDailyUsd', settings.globalSoftCapDailyUsd],
    ['hardCapDailyUsd', settings.globalMaxUsdPerDay],
    ['perTurnConfirmUsd', settings.perTurnConfirmUsd],
  ]) {
    if (Number.isFinite(limit)) cashGuard[field] = Math.min(cashGuard[field], limit);
  }
  return { ...policy, billingPolicy: levels[Math.min(botLevel, fleetLevel)] ?? 'free_only', cashGuard };
}

const CACHE_READ_PROVIDERS = new Set([
  'deepseek-official',
  'deepseek',
  'deepseek-account',
  'openai',
  'google',
]);

export function estimateTokensFromText(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  return Math.max(1, Math.ceil(Buffer.byteLength(s, 'utf8') / 3));
}

export function estimateStepUsd(route, tokensIn = 0, tokensOut = 0, totalContextTokens = null, cacheRead = 0) {
  if (!route?.provider) return 0;
  const input = Math.max(0, Number(tokensIn) || 0);
  // Only discount cache reads explicitly reported by a supported adapter.
  // Admission estimates deliberately assume a miss on every input token.
  const p = providerId(route.provider);
  const cached = CACHE_READ_PROVIDERS.has(p) && Number.isSafeInteger(cacheRead)
    && cacheRead > 0 && cacheRead <= input ? cacheRead : 0;
  const est = estimateTurnCostUsd({
    provider: p,
    model: route.model ?? '',
    billingTier: route.billingTier || null,
    inputTokens: input - cached, cachedInputTokens: cached,
    outputTokens: Math.max(0, Number(tokensOut) || 0),
    totalContextTokens,
  });
  return Number(est?.marginalCashUsd) || 0;
}

/**
 * Unified CashGuard reservation wrapper (supports both reserveSpend/settleSpend and evaluatePreStep/recordSpend).
 */
export function reserveCashGuard(cashGuard, params = {}) {
  // The host may wrap a provider with agent-hub:/hub-. Price against the
  // underlying tariff, while leaving the actual invocation route untouched.
  const route = params.route ? { ...params.route, provider: providerId(params.route.provider) } : null;
  const provider = route?.provider ?? params.provider ?? '';
  if (!cashGuard && (route?.billingTier || classifyBillingTier(provider)) === 'cash_api') {
    return { allowed: false, ok: false, action: 'block', reason: 'cash_guard_unavailable', reservationId: null };
  }
  const pre = typeof cashGuard?.evaluatePreStep === 'function'
    ? cashGuard.evaluatePreStep({ ...params, route })
    : { allowed: true, action: 'allow', marginalCashUsd: params.estimatedUsd ?? estimateStepUsd(route, params.inputTokens, params.outputTokens, params.totalContextTokens) };
  if (!pre.allowed) {
    return { ...pre, ok: false, reservationId: null };
  }
  const estimatedUsd = pre.marginalCashUsd ?? params.estimatedUsd ?? 0;
  if (params.maxUsdPerRun != null && estimatedUsd > params.maxUsdPerRun) {
    return { ...pre, allowed: false, ok: false, action: 'cap_stop', reason: 'run_usd_cap_exceeded', reservationId: null };
  }
  if (typeof cashGuard?.reserveSpend === 'function') {
    const cg = params.policy?.cashGuard ?? {};
    const res = cashGuard.reserveSpend({
      botId: params.botId ?? 'fleet',
      provider,
      billingTier: route?.billingTier || null,
      estimatedUsd,
      hardCapDailyUsd: cg.hardCapDailyUsd ?? params.hardCapDailyUsd ?? null,
      botHardCapDailyUsd: params.botHardCapDailyUsd ?? null,
      now: params.now,
    });
    if (!res.ok) {
      return {
        allowed: false,
        ok: false,
        action: 'cap_stop',
        reason: res.reason || 'daily_usd_cap_exceeded',
        reservationId: null,
        marginalCashUsd: pre.marginalCashUsd ?? 0,
      };
    }
    return { ...pre, allowed: true, ok: true, reservationId: res.reservationId, reservedUsd: res.reservedUsd };
  }
  return { ...pre, ok: true, reservationId: null };
}

export function settleCashGuard(cashGuard, {
  reservationId = null,
  provider = '',
  usd = 0,
  botId = 'fleet',
  releaseOnly = false,
  now = new Date(),
} = {}) {
  if (!cashGuard) return 0;
  if (typeof cashGuard.settleSpend === 'function') {
    return cashGuard.settleSpend({
      reservationId,
      provider,
      actualUsd: releaseOnly ? 0 : Math.max(0, Number(usd) || 0),
      botId,
      releaseOnly,
      now,
    });
  }
  if (!releaseOnly && Number(usd) > 0 && typeof cashGuard.recordSpend === 'function') {
    return cashGuard.recordSpend({ provider, usd: Number(usd), botId, now });
  }
  return typeof cashGuard.getDailyCashUsd === 'function' ? cashGuard.getDailyCashUsd(now) : 0;
}

export function isExternalCliProvider(provider) {
  return EXTERNAL_CLI_PROVIDERS.has(providerId(provider));
}

// Automatic routing is bounded at high whenever the model offers a lower-cost mode.
// Higher effort still works when the user explicitly selects it.
function automaticEffort(desired, efforts) {
  const ordinary = effortIds(efforts).filter(id => !/^(?:xhigh|max|ultra)$/i.test(id));
  return matchSupportedEffort(desired, ordinary.length ? ordinary : efforts);
}

// Small, matched, strict-format quantity suite (16 + 29 questions, low,
// 2026-12-26). Keep the general estimate as half the reasoning score.
// No changes to explicit pins, billing group, tools or quota checks.
const CALCULATION_SAMPLE = new Map([
  ['qwen-token-plan-individual/qwen3.8-flash', 45 / 45],
  ['zai/glm-5.3-flash', 41 / 45],
  ['deepseek-official/deepseek-flash', 45 / 45],
]);

// Known capabilities of host-only routes. Do not register these as default candidates.
const HOST_ONLY_EFFORTS = new Map([
  ['zai/glm-5.3-highspeed', ['low', 'high', 'max']],
  ['antigravity/gemini-helium', ['low', 'medium', 'high', 'xhigh']],
]);

function referenceEfforts(provider, model) {
  const p = providerId(provider);
  const id = String(model).toLowerCase();
  return HOST_ONLY_EFFORTS.get(`${p}/${id}`) ?? DEFAULT_CONNECTED_MODELS.find(
    m => providerId(m.provider) === p && (m.id.toLowerCase() === id || m.aliases?.some(a => a.toLowerCase() === id)),
  )?.efforts;
}

export function selectDynamicEffort(prompt, route = null, { isDirectQuick = false, supportedEfforts = null } = {}) {
  const text = String(prompt ?? '').trim();
  const lower = text.toLowerCase();
  const efforts = supportedEfforts ?? route?.efforts ?? (route?.model && referenceEfforts(route.provider, route.model));
  const resolveClamp = desired => automaticEffort(desired, efforts);

  if (isDirectQuick) {
    return resolveClamp('low');
  }

  const COMPLEX_EFFORT_RE = /(?:архитектур|спроектир|рефактор|дебаг|отлад|почини|исправь\s+(?:баг|ошибк|код|себя)|оптимизир|проанализируй\s+глубоко|глубок\p{L}*\s+(?:анализ|разбор|исследован|рисерч)|сравни.{0,160}таблиц|мульти[- ]?(?:агент|поток|лейн)|рисерч|исследован|бенчмарк|стратеги|аудит|инженерн|компилятор|алгоритм|миграци|architecture|architect|refactor|debug|root\s*cause|deep\s*(?:dive|analysis|research)|multi[- ]?(?:lane|source|agent|step)|benchmark|trade-?offs?|audit|migration|algorithm|synthesize|synthesis|implement\s+(?:a|the|full)|full[- ]stack)/iu;
  const TOOL_LOOKUP_RE = /(?:погод|напомн|таймер|телеграм|telegram|тг|вуз|оценк|дедлайн|lms|новост|бирж|акци|рынок|поищи|найди|проверь|посмотри|сесси|память|вчера|разговор|авториз|weather|remind|timer|grade|deadline|university|news|stock|market|search|find|check|inspect|session|memory|yesterday|auth|login)/iu;

  const intent = chatIntent(text);
  if (intent?.kind === 'analysis' || COMPLEX_EFFORT_RE.test(lower)) return resolveClamp('high');
  if (intent?.kind === 'web' || /(?:сравни|compare|latest|актуальн|обзор)/iu.test(text)) return resolveClamp('medium');
  if (TOOL_LOOKUP_RE.test(lower) || text.length > 140) return resolveClamp('medium');
  return resolveClamp('low');
}

/**
 * Curated default model fleet matching DSH Desktop 0.3.0-rc.4 connected routes.
 */
export const DEFAULT_CONNECTED_MODELS = Object.freeze([
  // free_local (Ollama)
  { provider: 'ollama', id: 'qwen3.5:2b', capabilityTiers: ['T0_REFLEX'], contextWindow: 32_000, maxTokens: 4_096, efforts: ['off'], benchmarks: { coding: 55, research: 55, reasoning: 55, review: 50, writing: 65, speed: 99 } },
  { provider: 'ollama', id: 'qwen3.5:4b', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], contextWindow: 32_000, maxTokens: 8_192, efforts: ['off'], benchmarks: { coding: 66, research: 65, reasoning: 66, review: 62, writing: 72, speed: 96 } },

  // flat_subscription: Qwen Token Plan Individual
  { provider: 'qwen-token-plan-individual', id: 'qwen3.8-flash', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], contextWindow: 1_000_000, maxTokens: 128_000, efforts: ['off', 'low', 'medium', 'high'], benchmarks: { coding: 74, research: 76, reasoning: 73, review: 72, writing: 76, speed: 96 } },
  // Off-mode smoke: missed all six required tool calls. Keep eligible for plain replies and explicit pins.
  { provider: 'qwen-token-plan-individual', id: 'qwen3.6-flash', autoTools: false, capabilityTiers: ['T0_REFLEX'], contextWindow: 1_000_000, maxTokens: 128_000, efforts: ['off'], benchmarks: { coding: 74, research: 76, reasoning: 73, review: 72, writing: 76, speed: 96 } },
  { provider: 'qwen-token-plan-individual', id: 'deepseek-v4.1-flash', capabilityTiers: ['T1_WORKER'], contextWindow: 1_000_000, maxTokens: 128_000, efforts: ['low', 'medium', 'high', 'max'], benchmarks: { coding: 86, research: 86, reasoning: 87, review: 85, writing: 85, speed: 93 } },
  { provider: 'qwen-token-plan-individual', id: 'qwen3.8-max', capabilityTiers: ['T1_WORKER', 'T2_DEEP_REASONER'], contextWindow: 1_000_000, maxTokens: 128_000, efforts: ['off', 'low', 'medium', 'high'], benchmarks: { coding: 85, research: 86, reasoning: 85, review: 84, writing: 84, speed: 86 } },
  { provider: 'qwen-token-plan-individual', id: 'glm-5.4', capabilityTiers: ['T1_WORKER', 'T2_DEEP_REASONER'], contextWindow: 1_000_000, maxTokens: 131_000, efforts: ['off', 'low', 'high', 'max'], benchmarks: { coding: 92, research: 89, reasoning: 92, review: 90, writing: 87, speed: 82 } },
  { provider: 'qwen-token-plan-individual', id: 'qwen4-max', capabilityTiers: ['T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'], contextWindow: 1_000_000, maxTokens: 262_000, efforts: ['off', 'low', 'medium', 'high'], benchmarks: { coding: 93, research: 93, reasoning: 93, review: 92, writing: 90, speed: 80 } },
  { provider: 'qwen-token-plan-individual', id: 'deepseek-v4-pro', capabilityTiers: ['T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'], contextWindow: 1_000_000, maxTokens: 128_000, efforts: ['medium', 'high', 'max'], benchmarks: { coding: 95, research: 92, reasoning: 96, review: 94, writing: 90, speed: 78 } },

  // flat_subscription: Z.AI Coding Plan
  { provider: 'zai', id: 'glm-5.3-flash', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], contextWindow: 1_000_000, maxTokens: 131_000, efforts: ['low', 'high', 'max'], benchmarks: { coding: 78, research: 78, reasoning: 78, review: 76, writing: 78, speed: 95 } },
  { provider: 'zai-54', id: 'glm-5.4', capabilityTiers: ['T1_WORKER', 'T2_DEEP_REASONER'], contextWindow: 1_000_000, maxTokens: 131_000, efforts: ['off', 'low', 'high', 'max'], benchmarks: { coding: 92, research: 89, reasoning: 92, review: 90, writing: 87, speed: 82 } },
  { provider: 'zai', id: 'glm-5.3', capabilityTiers: ['T1_WORKER', 'T2_DEEP_REASONER'], contextWindow: 1_000_000, maxTokens: 131_000, efforts: ['low', 'high', 'max'], benchmarks: { coding: 88, research: 86, reasoning: 88, review: 86, writing: 85, speed: 86 } },

  // flat_subscription: Codex
  { provider: 'codex', id: 'gpt-6.1-terra', capabilityTiers: ['T1_WORKER', 'T2_DEEP_REASONER'], contextWindow: 500_000, maxTokens: 65_536, efforts: ['low', 'medium', 'high', 'ultra'], benchmarks: { coding: 93, research: 89, reasoning: 92, review: 93, writing: 89, speed: 82 } },
  { provider: 'codex', id: 'gpt-6.2-sol', capabilityTiers: ['T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'], contextWindow: 500_000, maxTokens: 65_536, efforts: ['low', 'medium', 'high', 'xhigh', 'ultra'], benchmarks: { coding: 97, research: 92, reasoning: 96, review: 96, writing: 92, speed: 76 } },
  { provider: 'codex', id: 'gpt-6.3-astra', capabilityTiers: ['T3_ARCHITECT_PLANNER'], contextWindow: 272_000, maxTokens: 65_536, efforts: ['low', 'medium', 'high', 'xhigh', 'ultra'], benchmarks: { coding: 98, research: 94, reasoning: 97, review: 97, writing: 93, speed: 78 } },

  // flat_subscription: Antigravity (Gemini pool + 3P Claude/GPT pool)
  { provider: 'antigravity', id: 'gemini-4-carbon', capabilityTiers: ['T1_WORKER'], contextWindow: 1_000_000, maxTokens: 65_536, efforts: ['low', 'medium', 'high'], benchmarks: { coding: 80, research: 82, reasoning: 79, review: 78, writing: 82, speed: 96 } },
  { provider: 'antigravity', id: 'gemini-4-hydrogen', capabilityTiers: ['T1_WORKER', 'T2_DEEP_REASONER'], contextWindow: 1_000_000, maxTokens: 65_536, efforts: ['low', 'medium', 'high', 'xhigh'], benchmarks: { coding: 88, research: 89, reasoning: 88, review: 86, writing: 87, speed: 92 } },
  { provider: 'antigravity', id: 'gemini-4-neon', capabilityTiers: ['T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'], contextWindow: 1_000_000, maxTokens: 65_536, efforts: ['low', 'medium', 'high', 'xhigh'], benchmarks: { coding: 96, research: 96, reasoning: 97, review: 95, writing: 95, speed: 76 } },
  { provider: 'antigravity', id: 'gemini-pro-orchestrator-neon', capabilityTiers: ['T3_ARCHITECT_PLANNER'], contextWindow: 1_000_000, maxTokens: 65_536, efforts: ['high', 'xhigh'], benchmarks: { coding: 93, research: 96, reasoning: 98, review: 95, writing: 94, speed: 74 } },
  { provider: 'antigravity', id: 'claude-sonnet-5-5', capabilityTiers: ['T2_DEEP_REASONER'], contextWindow: 1_000_000, maxTokens: 65_536, efforts: ['low', 'medium', 'high'], benchmarks: { coding: 93, research: 90, reasoning: 91, review: 92, writing: 94, speed: 84 } },
  { provider: 'antigravity', id: 'claude-opus-5-5', capabilityTiers: ['T3_ARCHITECT_PLANNER'], contextWindow: 1_000_000, maxTokens: 65_536, efforts: ['low', 'medium', 'high'], benchmarks: { coding: 96, research: 94, reasoning: 95, review: 96, writing: 97, speed: 70 } },

  // cash_api: DeepSeek Official (includes dynamic deepseek-v4.1-flash-1214 match)
  { provider: 'deepseek-official', id: 'deepseek-flash', aliases: ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash'], capabilityTiers: ['T1_WORKER'], contextWindow: 1_000_000, maxTokens: 384_000, efforts: ['off', 'low', 'high', 'max'], benchmarks: { coding: 86, research: 86, reasoning: 87, review: 85, writing: 85, speed: 93 } },
  { provider: 'deepseek-official', id: 'deepseek-v4-pro', capabilityTiers: ['T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'], contextWindow: 1_000_000, maxTokens: 384_000, efforts: ['medium', 'high', 'max'], benchmarks: { coding: 95, research: 92, reasoning: 96, review: 94, writing: 90, speed: 78 } },

  // cash_api: OpenAI & Google
  { provider: 'openai', id: 'gpt-6-luna', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], contextWindow: 1_050_000, maxTokens: 128_000, efforts: ['off', 'low', 'medium'], benchmarks: { coding: 75, research: 75, reasoning: 75, review: 74, writing: 76, speed: 95 } },
  { provider: 'openai', id: 'gpt-6.1-terra', capabilityTiers: ['T2_DEEP_REASONER'], contextWindow: 1_050_000, maxTokens: 128_000, efforts: ['low', 'medium', 'high', 'max'], benchmarks: { coding: 93, research: 89, reasoning: 92, review: 93, writing: 89, speed: 82 } },
  { provider: 'openai', id: 'gpt-6.2-sol', capabilityTiers: ['T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'], contextWindow: 1_050_000, maxTokens: 128_000, efforts: ['low', 'medium', 'high', 'max'], benchmarks: { coding: 97, research: 92, reasoning: 96, review: 96, writing: 92, speed: 76 } },
  { provider: 'openai', id: 'gpt-6.3-astra', capabilityTiers: ['T3_ARCHITECT_PLANNER'], contextWindow: 1_050_000, maxTokens: 128_000, efforts: ['low', 'medium', 'high', 'max'], benchmarks: { coding: 98, research: 94, reasoning: 97, review: 97, writing: 93, speed: 78 } },
  { provider: 'google', id: 'gemini-4-argon', capabilityTiers: ['T2_DEEP_REASONER'], contextWindow: 1_000_000, maxTokens: 65_536, efforts: ['low', 'medium', 'high'], benchmarks: { coding: 88, research: 90, reasoning: 89, review: 87, writing: 88, speed: 88 } },
]);

/**
 * Canonical model vendor family detector (matches `agent-factory/core/catalog/model-benchmarks.js`).
 */
export function detectModelFamily(provider, modelId) {
  const m = String(modelId ?? '').trim().toLowerCase();
  const p = providerId(provider);
  if (m) {
    if (/gemini|pro[-_.]?orchestrator/.test(m)) return 'gemini';
    if (/^gpt|\bgpt[-_.]|(?:^|[-_/])o[134](?:[-_.]|$)/.test(m)) return 'gpt';
    if (/claude|opus|sonnet|haiku/.test(m)) return 'claude';
    if (/\bglm\b|^glm|glm[-_.\s]?\d/.test(m)) return 'glm';
    if (/qwen/.test(m)) return 'qwen';
    if (/deepseek|(?:^|[-_/])r1(?:[-_.]|$)/.test(m)) return 'deepseek';
    if (/kimi|moonshot/.test(m)) return 'kimi';
    if (/llama/.test(m)) return 'llama';
  }
  return p || 'unknown';
}

/**
 * Match a modelId against primary + `secondaryGroups` pools on multi-pool quota snapshots (e.g. Antigravity Gemini vs 3P).
 */
export function matchQuotaPoolForModel(quota, modelId = null) {
  if (!quota || typeof quota !== 'object') return null;
  const primary = {
    id: quota.activeGroup ?? 'primary',
    name: quota.activeGroup ?? null,
    modelsSummary: null,
    windows: Array.isArray(quota.windows) ? quota.windows : [],
    isPrimary: true,
    is3pPool: false,
  };
  const secondary = Array.isArray(quota.secondaryGroups)
    ? quota.secondaryGroups.map(g => {
        const name = String(g?.name ?? '');
        const summary = String(g?.modelsSummary ?? '');
        const winIds = (Array.isArray(g?.windows) ? g.windows : []).map(w => String(w?.id ?? '').toLowerCase());
        const is3p = /3p|claude|gpt/i.test(`${g?.id ?? ''} ${name} ${summary}`) || winIds.some(id => id.startsWith('3p-'));
        return {
          id: g?.id ?? name,
          name,
          modelsSummary: summary,
          remainingPercent: g?.remainingPercent,
          windows: Array.isArray(g?.windows) ? g.windows : [],
          isPrimary: false,
          is3pPool: is3p,
        };
      })
    : [];

  const needle = String(modelId ?? '').trim().toLowerCase();
  if (!needle) return primary;

  const isThirdParty = /claude|opus|sonnet|haiku|\bgpt\b/.test(needle);
  const isGemini = /gemini|orchestrator/.test(needle);

  if (secondary.length > 0) {
    for (const pool of secondary) {
      if (isThirdParty && pool.is3pPool) return pool;
      if (isGemini && /gemini/i.test(`${pool.id} ${pool.name} ${pool.modelsSummary}`)) return pool;
    }
  }

  return {
    ...primary,
    is3pPool: isThirdParty && /3p|claude|gpt/i.test(String(primary.name ?? '')),
  };
}

export function resolveEffectiveQuotaPercent(quota, modelId = null) {
  if (!quota || quota.status !== 'ok') return null;
  const pool = matchQuotaPoolForModel(quota, modelId);
  // The weekly limit can bind before the short window and vice versa.
  // Never borrow a primary group's headroom for a different group.
  const aggregate = pool.isPrimary ? quota.remainingPercent : pool.remainingPercent;
  let minPct = Number.isFinite(aggregate) ? aggregate : null;
  for (const w of pool.windows) {
    if (!Number.isFinite(w?.remainingPercent)) continue;
    if (minPct === null || w.remainingPercent < minPct) minPct = w.remainingPercent;
  }
  return minPct;
}

const EFFORT_LADDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function effortIds(efforts) {
  if (!Array.isArray(efforts)) return [];
  const ids = efforts.map(e => typeof e === 'string' ? e : e?.id)
    .map(id => typeof id === 'string' ? id.trim().toLowerCase() : '')
    .filter(id => EFFORT_LADDER.includes(id));
  return [...new Set(ids)];
}

export function matchSupportedEffort(desiredEffort, efforts) {
  const ids = effortIds(efforts);
  const desired = !desiredEffort || desiredEffort === 'auto' ? 'medium' : String(desiredEffort).toLowerCase();
  // An explicit empty list disables the control. Missing metadata can still be resolved at prepareCall.
  if (!ids.length) return Array.isArray(efforts) ? undefined : desired;
  if (ids.includes(desired)) return desired;
  const idx = EFFORT_LADDER.indexOf(desired);
  if (idx >= 0) {
    for (let d = 1; d < EFFORT_LADDER.length; d++) {
      for (const candidate of [EFFORT_LADDER[idx - d], EFFORT_LADDER[idx + d]]) {
        if (ids.includes(candidate)) return candidate;
      }
    }
  }
  return ids[0];
}

/**
 * Bilingual RU/EN natural-language & voice model switching intent parser.
 */
export function parseSwitchIntent(rawText) {
  const text = String(rawText ?? '').trim();
  const lower = text.toLowerCase();

  // Status query
  if (/^(?:status|статус|какая модель|current model)/i.test(lower)) {
    return { action: 'status' };
  }

  // Local / offline free-only shortcut (NEVER trigger on casual mentions like "локальный голос"!)
  const mentionsVoiceOrTts = /(?:голос\p{L}*|озвучк\p{L}*|\btts\b|динамик|звуч\p{L}*|тембр|микрофон)/iu.test(lower);
  const explicitLocalPolicy = /(?:без\s+интернета|free[_\s-]?only|only\s+local|на\s+ollama|используй\s+ollama|переключ\p{L}*\s+(?:на\s+)?ollama)/iu.test(lower)
    || (!mentionsVoiceOrTts && /(?:(?:переключ\p{L}*|смени\p{L}*|поставь|включи|используй|переведи|switch(?:\s+to)?|use)\s+(?:на\s+)?(?:локальн\p{L}*\s+(?:модел\p{L}*|режим|llm|мозг)|локальн\p{L}*$|\boffline\b)|локальн\p{L}*\s+(?:модел\p{L}*|режим\s+работы|llm)|\boffline\s+(?:mode|only|model)\b)/iu.test(lower));
  if (explicitLocalPolicy) {
    return {
      action: 'set_policy',
      policy: 'free_only',
      preferredTarget: { provider: 'ollama', model: 'qwen3.5:4b', reasoningEffort: 'off' },
      reason: 'User requested local/offline free_only execution',
    };
  }

  // Subscription-first no-cash shortcut
  if (/(?:подписочн\w*|не трат\w*\s*(?:кэш|кеш|деньги|api)|subscription[_\s-]?first|no cash|без\s+кэш)/i.test(lower)) {
    let family = null;
    if (/glm|з\.?аи|zai/i.test(lower)) family = 'glm';
    else if (/qwen|квен/i.test(lower)) family = 'qwen';
    else if (/deepseek|дипсик/i.test(lower)) family = 'deepseek';
    else if (/codex|кодекс|gpt/i.test(lower)) family = 'gpt';
    else if (/gemini|джемини|neon/i.test(lower)) family = 'gemini';
    const target = family ? pickBestFlatSubscriptionRoute(family) : null;
    return {
      action: target ? 'pin_and_policy' : 'set_policy',
      policy: 'subscription_first',
      ...(target ? { target } : {}),
      reason: 'User requested subscription_first (zero marginal cash)',
    };
  }

  // Budget cash allowed shortcut
  if (/(?:budget[_\s-]?cash|бюджетн\w*\s*кэш|можно\s+деш[её]вый\s+api)/i.test(lower)) {
    return { action: 'set_policy', policy: 'budget_cash_allowed', reason: 'User allowed budget cash fallback' };
  }

  // Top/architect T3 shortcut
  if (/(?:топов\w*\s+модел|для\s+архитектур|tier\s*t3|t3[_\s-]?architect|flagship|максимальн\w*\s+интеллект)/i.test(lower)) {
    return { action: 'set_tier', tier: 'T3_ARCHITECT_PLANNER', reason: 'User requested flagship T3 architecture/planning tier' };
  }

  // Explicit tier match (`tier T0|T1|T2|T3`)
  const tierMatch = /\b(?:tier|уровень)\s+(t0(?:_reflex)?|t1(?:_worker)?|t2(?:_deep_reasoner)?|t3(?:_architect_planner)?|auto)\b/i.exec(lower);
  if (tierMatch) {
    const map = {
      t0: 'T0_REFLEX', t0_reflex: 'T0_REFLEX',
      t1: 'T1_WORKER', t1_worker: 'T1_WORKER',
      t2: 'T2_DEEP_REASONER', t2_deep_reasoner: 'T2_DEEP_REASONER',
      t3: 'T3_ARCHITECT_PLANNER', t3_architect_planner: 'T3_ARCHITECT_PLANNER',
      auto: 'auto',
    };
    return { action: 'set_tier', tier: map[tierMatch[1]] ?? 'auto', reason: `Explicit tier switch (${tierMatch[1]})` };
  }

  // Explicit `provider/model [effort]` pin — validate `provider` against KNOWN_PROVIDERS so ratios like "1/2" NEVER match!
  const routeMatch = /(?:^|[\s(])([a-z0-9._-]+)\/([a-z0-9._:-]+)(?:\s+(off|none|minimal|low|medium|high|xhigh|max|ultra))?(?=$|[\s).,!?;])/i.exec(text);
  if (routeMatch && isKnownModelProvider(routeMatch[1])) {
    return {
      action: 'pin',
      target: {
        provider: routeMatch[1],
        model: routeMatch[2],
        ...(routeMatch[3] ? { reasoningEffort: routeMatch[3].toLowerCase() } : {}),
      },
      reason: `Explicit route pin ${routeMatch[1]}/${routeMatch[2]}`,
    };
  }

  return { action: 'unknown', rawText: text };
}

/** Pick the highest-benchmark flat-subscription route for a vendor family from the model catalog. */
function pickBestFlatSubscriptionRoute(family) {
  const score = (m) => {
    const b = m.benchmarks ?? {};
    return (Number(b.reasoning) || 0) + (Number(b.coding) || 0) + (Number(b.research) || 0);
  };
  const providerHints = {
    glm: /zai|glm/i, qwen: /qwen/i, deepseek: /deepseek/i, gpt: /codex|openai|gpt/i, gemini: /antigravity|google|gemini/i,
  };
  const hint = providerHints[family];
  const hit = DEFAULT_CONNECTED_MODELS
    .filter(m => (m.billingTier || classifyBillingTier(m.provider)) === 'flat_subscription'
      && detectModelFamily(m.provider, m.id) === family)
    .sort((a, b) => {
      if (hint) {
        const ah = hint.test(a.provider) ? 1 : 0;
        const bh = hint.test(b.provider) ? 1 : 0;
        if (ah !== bh) return bh - ah;
      }
      return score(b) - score(a);
    })[0];
  return hit ? { provider: hit.provider, model: hit.id, reasoningEffort: 'high' } : null;
}

/**
 * Stricter live chat/voice model-switch intent parser requiring an explicit switch phrase.
 */
export function parseLiveModelSwitchIntent(rawText) {
  const text = String(rawText ?? '').trim();
  const hasExplicitVerb = /(?:переключ\p{L}*\s+(?:модел|на)|смени\p{L}*\s+модел|включи\s+модел|поставь\s+модел|используй\s+модел|без\s+интернета|free[_\s-]?only|subscription[_\s-]?first|budget[_\s-]?cash|switch\s+(?:to\s+|model\s+)|use\s+model\s+|pin\s+model\s+)/iu.test(text);
  if (!hasExplicitVerb) return { action: 'unknown', rawText: text };
  return parseSwitchIntent(text);
}

function hostLimits(raw, fallback = {}) {
  const first = (...values) => values.map(Number).find(n => Number.isSafeInteger(n) && n > 0);
  return {
    contextWindow: first(raw.contextWindow, raw.context?.contextWindow, raw.context_window,
      fallback.contextWindow, 128_000),
    maxTokens: first(raw.maxTokens, raw.max_output_tokens, raw.defaultMaxTokens, fallback.maxTokens, 16_384),
  };
}

function buildHostModelEntry(provider, raw, efforts) {
  const id = String(raw.id ?? raw.model ?? '').trim();
  if (!id) return null;
  const name = String(raw.name ?? id);
  const lower = `${id} ${name}`.toLowerCase();
  const fastHint = /(?:flash|mini|lite|nano|small|fast|haiku|turbo|instant|edge|reflex|chat)/.test(lower);
  const deepHint = /(?:pro|max|large|opus|sonnet|neon|orchestrat|thinking|reason|deep|r1|o[134]|ultra|preview)/.test(lower);
  const tiers = new Set();
  if (fastHint) tiers.add('T0_REFLEX');
  tiers.add('T1_WORKER');
  if (deepHint) { tiers.add('T2_DEEP_REASONER'); tiers.add('T3_ARCHITECT_PLANNER'); }
  if (tiers.size === 1) {
    // Unknown naming: let the user's only route serve any tier rather than failing portability.
    tiers.add('T0_REFLEX'); tiers.add('T2_DEEP_REASONER'); tiers.add('T3_ARCHITECT_PLANNER');
  }
  return {
    provider: String(raw.provider ?? provider),
    id,
    name,
    ...(Array.isArray(raw.inputModalities) ? { inputModalities: [...raw.inputModalities] } : {}),
    capabilityTiers: [...tiers],
    ...hostLimits(raw),
    efforts,
    benchmarks: { coding: 75, research: 75, reasoning: 75, review: 75, writing: 75, speed: fastHint ? 92 : 80 },
  };
}

export class ModelRouter {
  /**
   * @param {{ ctx?: object, models?: any[], quotaService?: any, cashGuard?: CashGuard, ollamaBaseUrl?: string, fetchImpl?: Function, clock?: () => Date }} [options]
   */
  constructor({
    ctx = null,
    models = null,
    quotaService = null,
    cashGuard = null,
    ollamaBaseUrl = 'http://127.0.0.1:11434',
    fetchImpl = null,
    clock = () => new Date(),
  } = {}) {
    this.ctx = ctx;
    this._builtinModels = structuredClone(DEFAULT_CONNECTED_MODELS);
    this._modelsExplicit = models !== null && models !== undefined;
    this.models = this._modelsExplicit ? structuredClone(models) : structuredClone(DEFAULT_CONNECTED_MODELS);
    this._hostDiscoveryApplied = false;
    this._hostListsModels = false;
    this._quotaService = quotaService;
    this.cashGuard = cashGuard ?? new CashGuard({ clock });
    this.ollamaBaseUrl = ollamaBaseUrl;
    this.fetchImpl = fetchImpl;
    this.clock = clock;

    this._ollamaProbeCache = { fetchedAtMs: null, installed: new Set(), warm: new Set() };
  }

  /** Apply live integration settings (Ollama URL and custom model catalog). */
  configure({ ollamaBaseUrl, catalog } = {}) {
    if (typeof ollamaBaseUrl === 'string' && ollamaBaseUrl) this.ollamaBaseUrl = ollamaBaseUrl.replace(/\/+$/, '');
    if (Array.isArray(catalog)) {
      if (catalog.length > 0) {
        this._modelsExplicit = true;
        this.models = structuredClone(catalog);
      } else {
        this._modelsExplicit = false;
        this.models = this._hostDiscoveryApplied ? [] : structuredClone(this._builtinModels);
      }
    }
  }

  /**
   * Discover the live DSH host model catalog (`ctx.llm.listProviders()` + `listModels(provider)`).
   * When the host exposes the LLM service, automatic routing is restricted to providers/models
   * the user actually configured; maintainer-published catalog entries are only used as
   * benchmark metadata for matching routes (or as a standalone fallback when no LLM service
   * is mounted, e.g. unit tests). Empty host configuration fails closed with a clear reason.
   */
  async refreshHostCatalog() {
    const llm = getOptionalService(this.ctx, 'llm');
    if (!llm || typeof llm.listProviders !== 'function') {
      this._hostDiscoveryApplied = false;
      return this.listRouteOptions();
    }
    if (this._modelsExplicit) return this.listRouteOptions();
    this._hostDiscoveryApplied = true;
    this._hostListsModels = typeof llm.listModels === 'function';
    let providers;
    try {
      providers = await Promise.resolve(llm.listProviders());
    } catch {
      providers = [];
    }
    const list = Array.isArray(providers) ? providers : [];
    const models = [];
    const seen = new Set();
    const builtinByKey = new Map(this._builtinModels.map(m => [`${String(m.provider).toLowerCase()}/${String(m.id).toLowerCase()}`, m]));
    const pids = list
      .map(p => String(typeof p === 'string' ? p : (p?.id ?? p?.provider ?? '')).trim())
      .filter(Boolean);
    const hasListModels = typeof llm.listModels === 'function';
    const providerCatalogs = await Promise.all(
      pids.map(async (pid) => {
        if (!hasListModels) return { pid, listed: null };
        try {
          const res = await Promise.resolve(llm.listModels(pid));
          return { pid, listed: Array.isArray(res) ? res : (Array.isArray(res?.models) ? res.models : []) };
        } catch {
          return { pid, listed: [] };
        }
      }),
    );
    for (const { pid, listed } of providerCatalogs) {
      if (listed && listed.length > 0) {
        for (const raw of listed) {
          const id = String(raw?.id ?? raw?.model ?? '').trim();
          if (!id) continue;
          const provider = String(raw?.provider ?? pid);
          const key = `${provider.toLowerCase()}/${id.toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const builtin = builtinByKey.get(key);
          const listedEfforts = [raw.reasoning?.efforts, raw.reasoningEfforts, raw.efforts].find(Array.isArray);
          const efforts = listedEfforts ? effortIds(listedEfforts) : (builtin?.efforts ?? referenceEfforts(provider, id))?.slice();
          if (builtin) {
            models.push({
              ...structuredClone(builtin), provider, id,
              ...(raw.name ? { name: String(raw.name) } : {}),
              ...(Array.isArray(raw.inputModalities) ? { inputModalities: [...raw.inputModalities] } : {}),
              efforts,
              ...hostLimits(raw, builtin),
            });
          }
          else {
            const entry = buildHostModelEntry(provider, raw, efforts);
            if (entry) models.push(entry);
          }
        }
      } else if (!hasListModels) {
        // Adapter has no catalog API: fall back to any reference entries for this provider id.
        for (const m of this._builtinModels) {
          if (String(m.provider).toLowerCase() !== pid.toLowerCase()) continue;
          const key = `${String(m.provider).toLowerCase()}/${String(m.id).toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          models.push(structuredClone(m));
        }
      }
    }
    if (models.length === 1) {
      const tiers = new Set([...(models[0].capabilityTiers ?? []), 'T0_REFLEX', 'T1_WORKER', 'T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER']);
      models[0] = { ...models[0], capabilityTiers: [...tiers] };
    }
    this.models = models;
    return this.listRouteOptions();
  }

  /** Public, non-secret route list for UI model pickers (no personal defaults). */
  listRouteOptions() {
    return this.models.map((entry) => {
      const billingTier = entry.billingTier || classifyBillingTier(entry.provider);
      const billing = billingTier === 'free_local' ? 'LOCAL' : (billingTier === 'cash_api' ? 'CASH' : 'SUB');
      return {
        provider: entry.provider,
        model: entry.id,
        id: `${entry.provider}/${entry.id}`,
        label: `${entry.id} (${entry.provider})`,
        efforts: effortIds(entry.efforts),
        ...(entry.inputModalities ? { inputModalities: [...entry.inputModalities] } : {}),
        billing,
        tier: Array.isArray(entry.capabilityTiers) && entry.capabilityTiers.length ? entry.capabilityTiers[0] : 'auto',
      };
    });
  }

  /** Learn capabilities from prepareCall without probing other models or changing a custom catalog. */
  updateHostEfforts(provider, model, efforts) {
    if (this._modelsExplicit || !Array.isArray(efforts)) return;
    const entry = this.models.find(m => m.provider === provider && m.id === model);
    if (!entry) return;
    const ids = effortIds(efforts);
    if (ids.length || !efforts.length) entry.efforts = ids;
  }

  // Cordis can inject localModelQuota after the router has been constructed.
  set quotaService(value) { this._quotaService = value; }
  get quotaService() { return this.getQuotaService(); }

  getQuotaService() {
    return this._quotaService ?? getOptionalService(this.ctx, 'localModelQuota') ?? null;
  }

  readQuota(provider, modelId) {
    const svc = this.getQuotaService();
    if (!svc) return null;
    try {
      const snapshot = svc.getProviderQuota?.(provider, modelId);
      if (snapshot?.status === 'ok') return snapshot;
      // The governor also supports hosts exposing just a model-specific percentage.
      const remainingPercent = svc.getEffectiveRemainingPercent?.({ provider, model: modelId });
      return Number.isFinite(remainingPercent) ? { status: 'ok', remainingPercent } : snapshot ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Non-blocking 15s cached Ollama loopback probe (`/api/tags` + `/api/ps`).
   */
  async probeOllama({ force = false, timeoutMs = 600 } = {}) {
    const nowMs = this.clock().getTime();
    if (!force && this._ollamaProbeCache.fetchedAtMs !== null && nowMs - this._ollamaProbeCache.fetchedAtMs < 15_000) {
      return {
        installed: [...this._ollamaProbeCache.installed],
        warm: [...this._ollamaProbeCache.warm],
        cached: true,
      };
    }

    const fetcher = this.fetchImpl ?? globalThis.fetch;
    const installed = new Set();
    const warm = new Set();

    if (typeof fetcher === 'function') {
      const fetchJson = async (path) => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), timeoutMs);
        timer.unref?.();
        try {
          const res = await fetcher(`${this.ollamaBaseUrl}${path}`, { signal: ac.signal });
          if (!res?.ok) return null;
          return await res.json();
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      };

      const [tagsData, psData] = await Promise.all([
        fetchJson('/api/tags'),
        fetchJson('/api/ps'),
      ]);

      for (const m of tagsData?.models ?? []) {
        const name = String(m?.name ?? m?.model ?? '').trim();
        if (name) installed.add(name);
      }
      for (const m of psData?.models ?? []) {
        const name = String(m?.name ?? m?.model ?? '').trim();
        if (name) {
          warm.add(name);
          installed.add(name);
        }
      }
    }

    this._ollamaProbeCache = { fetchedAtMs: nowMs, installed, warm };
    return {
      installed: [...installed],
      warm: [...warm],
      cached: false,
    };
  }

  /**
   * Dynamic lookup supporting aliases such as `deepseek-v4.1-flash-1214` -> `deepseek-official/deepseek-flash`,
   * with `providerId()` normalization fallback for `agent-hub:` / `hub-` prefixes.
   */
  findModel(provider, model) {
    const p = String(provider ?? '').trim().toLowerCase();
    const np = providerId(p);
    const m = String(model ?? '').trim().toLowerCase();
    const matchesProvider = (ep, strict) => !p || (strict ? ep === p : providerId(ep) === np);

    for (const strict of [true, false]) {
      if (!strict && !p) break;
      // 1. Exact provider (or normalized providerId fallback) + model or alias match
      for (const entry of this.models) {
        const ep = String(entry?.provider ?? '').toLowerCase();
        const em = String(entry?.id ?? entry?.model ?? '').toLowerCase();
        const aliases = (entry?.aliases ?? []).map(a => String(a ?? '').toLowerCase());
        if (matchesProvider(ep, strict) && (em === m || aliases.includes(m))) {
          return entry;
        }
      }
      // 2. Dynamic DeepSeek v4.1 flash 1214 pattern matcher
      if (/^deepseek[-_.]?v4\.1[-_.]?flash[-_.]?1214$/i.test(m)) {
        const ds = this.models.find(e =>
          matchesProvider(String(e?.provider ?? '').toLowerCase(), strict)
          && /deepseek[-_.]?(?:v4\.1[-_.]?)?flash/i.test(String(e?.id ?? e?.model ?? '')),
        );
        if (ds) return ds;
      }
      // 3. Dynamic GLM 5.4 MAX matcher
      if (/^glm[-_.]?5\.4(?:[-_.]?max)?$/i.test(m)) {
        const glm = this.models.find(e =>
          matchesProvider(String(e?.provider ?? '').toLowerCase(), strict)
          && /glm[-_.]?5\.4/i.test(String(e?.id ?? e?.model ?? '')),
        );
        if (glm) return glm;
      }
    }
    return null;
  }

  /**
   * Resolve the optimal route given a `ModelRoutingPolicy`, target `tier`, `taskDomain`,
   * `voiceFastTrack`, `excludeFamilies` (for cross-family blind verifier), and live quotas.
   */
  resolveRoute({
    policy = DEFAULT_MODEL_ROUTING_POLICY,
    tier = null,
    taskDomain = 'hybrid', // 'coding' | 'research' | 'writing' | 'orchestrator' | 'hybrid' | 'calculation' | 'history'
    voiceFastTrack = false,
    preferDirectApi = false, // Soft preference inside a ladder step. CLI remains eligible.
    requireExactTier = false,
    requiresImage = false,
    requiresTools = false,
    prompt = null,
    userPinned = true, // Pass false when checking a configured candidate via pinnedRoute.
    excludeFamilies = [],
    excludeRoutes = [],
    estimatedContextTokens = 8_000,
    ollamaWarmModels = null,
    ollamaInstalledModels = null,
  } = {}) {
    const effectivePolicy = {
      ...DEFAULT_MODEL_ROUTING_POLICY,
      ...policy,
      cashGuard: { ...DEFAULT_MODEL_ROUTING_POLICY.cashGuard, ...(policy?.cashGuard ?? {}) },
      quotaGuard: { ...DEFAULT_MODEL_ROUTING_POLICY.quotaGuard, ...(policy?.quotaGuard ?? {}) },
    };
    const billingPolicy = effectivePolicy.billingPolicy;
    if (this._hostDiscoveryApplied && !this._modelsExplicit && this.models.length === 0) {
      return {
        selected: null,
        action: billingPolicy === 'free_only' ? 'free_only_unavailable' : 'pause_and_ask',
        reason: 'no_host_models_configured: configure a model provider in DeepSeek Harness or set integrations.models.catalog',
        failoverStage: 'no_host_models',
      };
    }
    const targetTier = tier && tier !== 'auto'
      ? tier
      : (effectivePolicy.tier && effectivePolicy.tier !== 'auto' ? effectivePolicy.tier : 'T1_WORKER');

    const warmSet = new Set(ollamaWarmModels ?? this._ollamaProbeCache.warm);
    const installedSet = new Set(ollamaInstalledModels ?? this._ollamaProbeCache.installed);
    const excludedFamSet = new Set(excludeFamilies.map(f => String(f).toLowerCase()));
    const routeKey = (provider, model) => `${providerId(provider)}/${String(model).toLowerCase()}`;
    const excludedRouteSet = new Set(excludeRoutes.map(r =>
      routeKey(r.provider, this.findModel(providerId(r.provider), r.model)?.id ?? r.model)));
    const hasInventory = ollamaInstalledModels != null || this._ollamaProbeCache.fetchedAtMs !== null || warmSet.size > 0;
    const pin = effectivePolicy.pinnedRoute;
    const explicitPin = Boolean(pin && userPinned === true);
    const fastReflex = voiceFastTrack && targetTier === 'T0_REFLEX';
    const ladder = effectivePolicy.failoverLadder ?? DEFAULT_MODEL_ROUTING_POLICY.failoverLadder;
    const stop = ladder.indexOf('pause_and_ask');
    const steps = stop < 0 ? ladder : ladder.slice(0, stop);

    // Re-evaluating the same route at an adjacent step must not erase a known
    // exhaustion if the optional service becomes unavailable mid-decision.
    const quotaByRoute = new Map();
    const scoreCandidate = (entry, { allowAdjacentTier = false, pinned = false } = {}) => {
      const provider = providerId(entry.provider);
      if (!provider || !entry.id) return null;
      if (!pinned && requiresTools && entry.autoTools === false) return null;
      if (requiresImage && Array.isArray(entry.inputModalities) && !entry.inputModalities.includes('image')) return null;
      const billingTier = entry.billingTier || classifyBillingTier(entry.provider);
      const cashSubTier = classifyCashSubTier(provider, entry.id);
      const family = detectModelFamily(entry.provider, entry.id);

      const key = routeKey(provider, entry.id);
      if (excludedRouteSet.has(key)) return null;
      if (excludedFamSet.has(family)) return null;

      // Voice Fast-Track rule: NEVER pick cold CLI/ACP providers for <2-5s T0 voice acks!
      if (voiceFastTrack && isExternalCliProvider(provider)) {
        return null;
      }

      // Context window check
      if (entry.contextWindow && estimatedContextTokens > entry.contextWindow * 0.92) {
        return null;
      }

      // An explicitly empty inventory differs from a host that has never been probed.
      const isWarmLocal = billingTier === 'free_local' && warmSet.has(entry.id);
      const isInstalledLocal = billingTier === 'free_local' && (installedSet.has(entry.id) || warmSet.has(entry.id));
      if (provider === 'ollama' && hasInventory && !isInstalledLocal) {
        return null;
      }
      // Voice fast-track T0 only uses Ollama if already WARM in RAM!
      if (voiceFastTrack && billingTier === 'free_local' && !isWarmLocal) {
        return null;
      }

      // Tier matching
      const inExactTier = (entry.capabilityTiers ?? []).includes(targetTier);
      const adjacentMap = {
        T0_REFLEX: ['T1_WORKER'],
        T1_WORKER: ['T0_REFLEX', 'T2_DEEP_REASONER'],
        T2_DEEP_REASONER: ['T1_WORKER', 'T3_ARCHITECT_PLANNER'],
        T3_ARCHITECT_PLANNER: ['T2_DEEP_REASONER'],
      };
      const inAdjacentTier = allowAdjacentTier && (entry.capabilityTiers ?? []).some(t => (adjacentMap[targetTier] ?? []).includes(t));
      if (!inExactTier && (requireExactTier || (!pinned && !inAdjacentTier))) return null;

      if (!isRoutePermittedByBillingPolicy({ provider, model: entry.id, ...(entry.billingTier ? { billingTier: entry.billingTier } : {}) }, effectivePolicy, { userPinned: pinned && explicitPin })) return null;

      if (pinned && !explicitPin && billingTier === 'cash_api' && !steps.includes('budget_cash')) return null;

      // OpenAI 272k price cliff guard
      const tariff = lookupTariff(provider, entry.id);
      if (billingTier === 'cash_api' && effectivePolicy.cashGuard.blockOver272kCashCliff && tariff.cliffTokens && estimatedContextTokens > tariff.cliffTokens) {
        return null;
      }

      // Live Multi-Pool Quota Guard
      if (!quotaByRoute.has(key)) quotaByRoute.set(key, this.readQuota(provider, entry.id));
      const quota = quotaByRoute.get(key);
      let remainingPct = null;
      if (quota && quota.status === 'ok') {
        if (quota.kind === 'balance' && quota.tone === 'critical') return null;
        remainingPct = resolveEffectiveQuotaPercent(quota, entry.id);
        const pool = matchQuotaPoolForModel(quota, entry.id);
        // Antigravity scarce 3P pool (Claude/GPT) enforces strict 20% floor!
        const isAntigravity3p = provider === 'antigravity' && (pool?.is3pPool || family === 'claude' || family === 'gpt');
        const effectiveFloor = Math.max(
          effectivePolicy.quotaGuard.minRemainingPercent,
          effectivePolicy.quotaGuard.criticalRemainingPercent,
          isAntigravity3p ? effectivePolicy.quotaGuard.antigravity3pFloorPercent : 0,
        );

        if (remainingPct !== null && (remainingPct <= 0 || remainingPct < effectiveFloor)) {
          return null;
        }
      }

      // Domain-weighted benchmark quality score
      const b = entry.benchmarks ?? { coding: 78, research: 78, reasoning: 78, review: 78, writing: 78, speed: 80 };
      let qualityScore;
      if (targetTier === 'T0_REFLEX') {
        qualityScore = b.speed * 0.65 + b.reasoning * 0.20 + b.writing * 0.15;
      } else if (taskDomain === 'calculation') {
        const sample = CALCULATION_SAMPLE.get(providerId(entry.provider) + '/' + entry.id);
        const reasoning = sample == null ? b.reasoning : (b.reasoning + sample * 100) / 2;
        qualityScore = reasoning * 0.65 + b.speed * 0.30 + b.review * 0.05;
      } else if (taskDomain === 'coding') {
        qualityScore = b.coding * 0.45 + b.reasoning * 0.30 + b.review * 0.20 + b.speed * 0.05;
      } else if (taskDomain === 'research') {
        qualityScore = b.research * 0.45 + b.reasoning * 0.30 + b.writing * 0.15 + b.review * 0.10;
      } else if (taskDomain === 'writing') {
        qualityScore = b.writing * 0.50 + b.reasoning * 0.25 + b.review * 0.15 + b.research * 0.10;
      } else if (taskDomain === 'orchestrator') {
        qualityScore = b.reasoning * 0.45 + b.research * 0.25 + b.coding * 0.20 + b.review * 0.10;
        if (/orchestrator/i.test(entry.id)) qualityScore += 4;
      } else {
        qualityScore = b.reasoning * 0.30 + b.coding * 0.25 + b.research * 0.20 + b.review * 0.15 + b.writing * 0.10;
      }

      // Billing-tier preference boosts
      let billingBonus = 0;
      if (billingTier === 'free_local') {
        billingBonus = targetTier === 'T0_REFLEX' ? (isWarmLocal ? 28 : 10) : -15;
      } else if (billingTier === 'flat_subscription') {
        billingBonus = 12;
      } else if (billingTier === 'cash_api') {
        billingBonus = cashSubTier === 'budget' ? -15 : -30;
      }

      // Gentle quota headroom tiebreaker (+0..+3)
      const headroomBonus = (effectivePolicy.quotaGuard.preferHigherHeadroomTiebreak && remainingPct !== null)
        ? (remainingPct / 100) * 3
        : 0;

      // Exact tier preferred over adjacent failover tier
      const tierPenalty = inExactTier ? 0 : -8;

      const visionBonus = requiresImage && entry.inputModalities?.includes('image') ? 30 : 0;
      const totalScore = Number((qualityScore + billingBonus + headroomBonus + tierPenalty + visionBonus).toFixed(4));
      return {
        entry,
        billingTier,
        cashSubTier,
        family,
        remainingPct,
        isWarmLocal,
        inExactTier,
        totalScore,
      };
    };

    // Execute failover ladder order cleanly
    const evaluatePool = (filterFn, allowAdjacentTier = false) => {
      const hits = [];
      for (const entry of this.models) {
        if (!filterFn(entry)) continue;
        const scored = scoreCandidate(entry, { allowAdjacentTier });
        if (scored) hits.push(scored);
      }
      hits.sort((a, b) => (preferDirectApi
        ? Number(isExternalCliProvider(a.entry.provider)) - Number(isExternalCliProvider(b.entry.provider))
        : 0) || b.totalScore - a.totalScore || `${a.entry.provider}/${a.entry.id}`.localeCompare(`${b.entry.provider}/${b.entry.id}`));
      return hits;
    };

    let winner = null;
    let failoverStage = 'primary';
    if (pin) {
      // A pin selects the model, never a waiver of quota, availability or price gates.
      // A host without enumeration may support private model ids. Once the
      // host lists its catalog, a stale pin must not be sent to a different route.
      const strictCatalog = this._hostDiscoveryApplied && this._hostListsModels && !this._modelsExplicit;
      const entry = this.findModel(pin.provider, pin.model) ?? (!strictCatalog && this.findModel(providerId(pin.provider), pin.model));
      winner = !entry && strictCatalog ? null : scoreCandidate({
        ...entry,
        provider: entry && entry.provider.toLowerCase() === String(pin.provider).toLowerCase() ? entry.provider : pin.provider,
        id: entry?.id ?? pin.model,
        efforts: entry ? entry.efforts : referenceEfforts(pin.provider, pin.model),
      }, { pinned: true });
      if (!winner) {
        const freeOnly = billingPolicy === 'free_only';
        return {
          selected: null,
          action: freeOnly ? 'free_only_unavailable' : 'pause_and_ask',
          reason: 'Pinned route unavailable under current routing, quota or context constraints',
          failoverStage: freeOnly ? 'free_only_blocked' : 'pinned_unavailable',
        };
      }
      failoverStage = 'pinned';
    } else {
      // T0 voice prioritizes a warm local model only if the ladder permits it.
      if (fastReflex && steps.includes('free_local')) {
        winner = evaluatePool(e => (e.billingTier || classifyBillingTier(e.provider)) === 'free_local' && warmSet.has(e.id))[0];
        if (winner) failoverStage = 'free_local_warm';
      }
      for (const step of steps) {
        if (winner) break;
        if (step === 'same_tier_subscription' || step === 'adjacent_subscription') {
          winner = evaluatePool(e => (e.billingTier || classifyBillingTier(e.provider)) === 'flat_subscription', step === 'adjacent_subscription' && !fastReflex)[0];
        } else if (step === 'free_local') {
          winner = evaluatePool(e => (e.billingTier || classifyBillingTier(e.provider)) === 'free_local', !fastReflex)[0];
        } else if (step === 'budget_cash' && (billingPolicy === 'budget_cash_allowed' || billingPolicy === 'unrestricted')) {
          winner = evaluatePool(e => (e.billingTier || classifyBillingTier(e.provider)) === 'cash_api', !fastReflex)[0];
        }
        if (winner) failoverStage = step;
      }
    }

    if (!winner) {
      return {
        selected: null,
        action: 'pause_and_ask',
        reason: 'No eligible model matched current billingPolicy and quota constraints',
        failoverStage: 'pause_and_ask',
      };
    }

    const requested = pin?.reasoningEffort;
    let reasoningEffort;
    if (requested && requested !== 'auto') {
      reasoningEffort = matchSupportedEffort(requested, winner.entry.efforts);
    } else if (targetTier === 'T0_REFLEX') {
      reasoningEffort = automaticEffort('off', winner.entry.efforts);
    } else if (taskDomain === 'calculation' || taskDomain === 'history') {
      reasoningEffort = automaticEffort('low', winner.entry.efforts);
    } else if (prompt != null) {
      reasoningEffort = selectDynamicEffort(prompt, null, { supportedEfforts: winner.entry.efforts });
    } else {
      const desired = pin || targetTier === 'T1_WORKER' ? 'medium' : 'high';
      reasoningEffort = automaticEffort(desired, winner.entry.efforts);
    }

    return {
      selected: {
        provider: winner.entry.provider,
        model: winner.entry.id,
        reasoningEffort,
        billingTier: winner.billingTier,
        family: winner.family,
        capabilityTier: targetTier,
        remainingPercent: winner.remainingPct,
        score: winner.totalScore,
        userPinned: explicitPin,
      },
      action: 'selected',
      failoverStage,
      reason: `Selected ${winner.entry.provider}/${winner.entry.id} (${winner.billingTier}, score=${winner.totalScore}, stage=${failoverStage})`,
    };
  }

  /**
   * Select a guaranteed Cross-Family Blind Skeptical Verifier (never the same vendor family as the primary worker!).
   */
  resolveCrossFamilyVerifier({ primaryRoute, policy = DEFAULT_MODEL_ROUTING_POLICY, taskDomain = 'hybrid' }) {
    const primaryFamily = detectModelFamily(primaryRoute?.provider, primaryRoute?.model);
    return this.resolveRoute({
      policy: { ...policy, pinnedRoute: null },
      tier: 'T2_DEEP_REASONER',
      taskDomain,
      excludeFamilies: [primaryFamily],
    });
  }

  /**
   * Pre-switch Context & 272k OpenAI Price Cliff Preflight Gate.
   */
  preflightSwitch({ targetRoute, estimatedContextTokens = 0, policy = DEFAULT_MODEL_ROUTING_POLICY }) {
    const entry = this.findModel(targetRoute.provider, targetRoute.model);
    const contextWindow = entry?.contextWindow ?? 272_000;
    const defaultMaxTokens = Math.min(entry?.maxTokens ?? 65_536, 65_536);
    const compactionThreshold = Math.min(Math.floor(contextWindow * 0.8), Math.max(32_000, contextWindow - defaultMaxTokens * 2));
    const occupancyPct = Number(((estimatedContextTokens / contextWindow) * 100).toFixed(1));
    const billingTier = targetRoute.billingTier || classifyBillingTier(targetRoute.provider);
    const tariff = lookupTariff(providerId(targetRoute.provider), targetRoute.model);
    const cliffTriggered = billingTier === 'cash_api'
      && Boolean(tariff.cliffTokens)
      && estimatedContextTokens > tariff.cliffTokens;

    if (cliffTriggered && policy?.cashGuard?.blockOver272kCashCliff !== false) {
      return {
        ok: false,
        needsCompaction: true,
        cliffTriggered: true,
        occupancyPct,
        compactionThreshold,
        reason: `Target cash route ${targetRoute.provider}/${targetRoute.model} crosses the ${OPENAI_272K_PRICE_CLIFF_TOKENS} 2x OpenAI price cliff (${estimatedContextTokens} tok). Compact first or switch to a 1M flat-subscription route.`,
      };
    }

    if (estimatedContextTokens >= compactionThreshold) {
      return {
        ok: true,
        needsCompaction: true,
        cliffTriggered: false,
        occupancyPct,
        compactionThreshold,
        reason: `Context (${estimatedContextTokens} tok) exceeds compaction threshold (${compactionThreshold} tok); compact proactively before switch.`,
      };
    }

    return {
      ok: true,
      needsCompaction: false,
      cliffTriggered: false,
      occupancyPct,
      compactionThreshold,
      reason: null,
    };
  }

  /**
   * Live model switch helper honoring UI / `/dot model` / `routing_switch_model` / Voice NL intents.
   */
  switchModel({ policy = DEFAULT_MODEL_ROUTING_POLICY, intentOrParams, estimatedContextTokens = 8_000 }) {
    const parsed = typeof intentOrParams === 'string'
      ? parseSwitchIntent(intentOrParams)
      : intentOrParams;

    const nextPolicy = structuredClone({
      ...DEFAULT_MODEL_ROUTING_POLICY,
      ...policy,
      cashGuard: { ...DEFAULT_MODEL_ROUTING_POLICY.cashGuard, ...(policy?.cashGuard ?? {}) },
      quotaGuard: { ...DEFAULT_MODEL_ROUTING_POLICY.quotaGuard, ...(policy?.quotaGuard ?? {}) },
    });

    if (parsed.action === 'status') {
      const resolved = this.resolveRoute({ policy: nextPolicy, estimatedContextTokens });
      return {
        ok: true,
        action: 'status',
        policy: nextPolicy,
        resolved,
        dailyCashUsd: this.cashGuard.getDailyCashUsd(),
      };
    }

    if (parsed.action === 'set_policy' || parsed.action === 'pin_and_policy') {
      nextPolicy.billingPolicy = parsed.policy;
      if (parsed.action === 'set_policy') {
        nextPolicy.pinnedRoute = null;
      }
      if (parsed.target) {
        nextPolicy.pinnedRoute = parsed.target;
      }
    } else if (parsed.action === 'set_tier') {
      nextPolicy.pinnedRoute = null;
      nextPolicy.tier = parsed.tier;
    } else if (parsed.action === 'pin' && parsed.target) {
      const preflight = this.preflightSwitch({
        targetRoute: parsed.target,
        estimatedContextTokens,
        policy: nextPolicy,
      });
      if (!preflight.ok) {
        return { ok: false, action: 'blocked_preflight', preflight, policy: nextPolicy };
      }
      nextPolicy.pinnedRoute = parsed.target;
    }

    const resolved = this.resolveRoute({ policy: nextPolicy, estimatedContextTokens });
    if (!resolved.selected && nextPolicy.pinnedRoute) {
      return { ok: false, action: 'blocked_route', policy, resolved };
    }
    if (resolved.selected) {
      const preflight = this.preflightSwitch({
        targetRoute: resolved.selected,
        estimatedContextTokens,
        policy: nextPolicy,
      });
      if (!preflight.ok) {
        return { ok: false, action: 'blocked_preflight', preflight, policy: nextPolicy, resolved };
      }
    }

    return {
      ok: true,
      action: parsed.action,
      policy: nextPolicy,
      resolved,
      dailyCashUsd: this.cashGuard.getDailyCashUsd(),
    };
  }

  /**
   * Generate the compact Orchestrator Routing Matrix (~400 tokens) for T3 Planner prompts.
   */
  buildRoutingMatrixPrompt({ policy = DEFAULT_MODEL_ROUTING_POLICY, now = this.clock() } = {}) {
    const bp = policy?.billingPolicy ?? 'subscription_first';
    const hardCap = policy?.cashGuard?.hardCapDailyUsd ?? 5.0;
    const spent = this.cashGuard.getDailyCashUsd(now);

    const lines = [
      `## Orchestrator Routing Matrix (Policy: ${bp} | Daily Cash: $${spent.toFixed(2)} / $${hardCap.toFixed(2)} cap)`,
    ];

    for (const entry of this.models) {
      const billingTier = entry.billingTier || classifyBillingTier(entry.provider);
      const cashSub = classifyCashSubTier(entry.provider, entry.id);
      const tierTag = (entry.capabilityTiers ?? []).map(t => t.slice(0, 2)).join('/');
      const quota = this.readQuota(entry.provider, entry.id);
      const remPct = resolveEffectiveQuotaPercent(quota, entry.id);
      const b = entry.benchmarks ?? { coding: 75, research: 75, reasoning: 75, review: 75, writing: 75, speed: 80 };

      let badge = 'SUB';
      let extra = '';
      if (billingTier === 'free_local') {
        badge = 'FREE';
        extra = this._ollamaProbeCache.warm.has(entry.id) ? 'warm in RAM, $0' : 'local, $0';
      } else if (billingTier === 'flat_subscription') {
        const fam = detectModelFamily(entry.provider, entry.id);
        const is3p = providerId(entry.provider) === 'antigravity' && (fam === 'claude' || fam === 'gpt');
        badge = is3p ? 'SUB-SCARCE' : 'SUB';
        extra = remPct !== null
          ? `quota=${Math.round(remPct)}%${is3p ? ` (floor ${policy?.quotaGuard?.antigravity3pFloorPercent ?? 20}%)` : ''}`
          : 'flat-plan';
      } else {
        badge = cashSub === 'premium' ? 'CASH-LOCKED' : 'CASH-GATED';
        const t = lookupTariff(entry.provider, entry.id);
        extra = `$${t.input}/$${t.output}${t.cliffTokens ? ' (2x >272k!)' : ''}${bp === 'subscription_first' ? ' | BLOCKED under subscription_first' : ''}`;
      }

      const ctxLabel = entry.contextWindow >= 1_000_000 ? '1M' : `${Math.round(entry.contextWindow / 1000)}k`;
      lines.push(
        `- [${tierTag} ${badge}] ${entry.provider}/${entry.id} [${extra} | c=${b.coding}/r=${b.research}/re=${b.reasoning}/rv=${b.review}/sp=${b.speed} | ${ctxLabel}]`,
      );
    }

    return lines.join('\n');
  }
}
