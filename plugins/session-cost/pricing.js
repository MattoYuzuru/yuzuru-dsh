import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';

const RATE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const TARIFF_KEYS = new Set([...RATE_KEYS, 'tiers']);
const TIER_KEYS = new Set(['inputTokensAbove', ...RATE_KEYS]);

const rate = z.number().finite().nonnegative();
const fields = { input: rate.optional(), output: rate.optional(), cacheRead: rate.optional(), cacheWrite: rate.optional() };

const TierSchema = z.object({
  inputTokensAbove: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  ...fields,
}).strict();

export const TariffSchema = z.object({
  ...fields,
  tiers: z.array(TierSchema).optional(),
}).strict().superRefine((value, ctx) => {
  const thresholds = value.tiers?.map((tier) => tier.inputTokensAbove) ?? [];
  if (new Set(thresholds).size !== thresholds.length) {
    ctx.addIssue({ code: 'custom', message: 'Pricing tier thresholds must be unique' });
  }
});

// Non-strict Config strips benign metadata fields persisted by native config editors
// while strictly validating rate numbers, required route ids, and unique thresholds.
const ConfigTierSchema = z.object({
  inputTokensAbove: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  ...fields,
});

const ConfigPriceEntrySchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  enabled: z.boolean().default(true),
  ...fields,
  tiers: z.array(ConfigTierSchema).optional(),
}).superRefine((value, ctx) => {
  const thresholds = value.tiers?.map((tier) => tier.inputTokensAbove) ?? [];
  if (new Set(thresholds).size !== thresholds.length) {
    ctx.addIssue({ code: 'custom', message: 'Pricing tier thresholds must be unique' });
  }
});

export const Config = z.object({
  useCatalog: z.boolean().default(true),
  prices: z.array(ConfigPriceEntrySchema).default([]),
});

const keyOf = (provider, model) => (
  provider.indexOf('\0') === -1 && model.indexOf('\0') === -1
    ? `${provider}\0${model}`
    : `\x01${JSON.stringify([provider, model])}`
);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isValidRate = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isValidThreshold = (value) => Number.isSafeInteger(value) && value >= 0;

function freezeTariff(rates) {
  if (Array.isArray(rates.tiers)) {
    for (let i = 0; i < rates.tiers.length; i++) Object.freeze(rates.tiers[i]);
    Object.freeze(rates.tiers);
  }
  return Object.freeze(rates);
}

/**
 * Pure-JS tariff validator matching TariffSchema invariants without Zod or temporary-array overhead.
 * Rejects unknown keys, negative/NaN/non-finite rates, invalid thresholds, and duplicate tiers.
 */
function validateTariffFast(raw, label = 'tariff') {
  if (!isPlainObject(raw)) throw new Error(`Invalid ${label}: expected object`);
  for (const key in raw) {
    if (Object.hasOwn(raw, key) && !TARIFF_KEYS.has(key)) {
      throw new Error(`Invalid ${label}: unexpected key ${JSON.stringify(key)}`);
    }
  }
  const out = {};
  for (let k = 0; k < RATE_KEYS.length; k++) {
    const key = RATE_KEYS[k];
    const val = raw[key];
    if (val !== undefined) {
      if (!isValidRate(val)) throw new Error(`Invalid ${label}.${key}: expected finite nonnegative number`);
      out[key] = val;
    }
  }
  if (raw.tiers !== undefined) {
    if (!Array.isArray(raw.tiers)) throw new Error(`Invalid ${label}.tiers: expected array`);
    const seen = new Set();
    const tiers = new Array(raw.tiers.length);
    for (let i = 0; i < raw.tiers.length; i++) {
      const tier = raw.tiers[i];
      if (!isPlainObject(tier)) throw new Error(`Invalid ${label}.tiers[${i}]: expected object`);
      for (const key in tier) {
        if (Object.hasOwn(tier, key) && !TIER_KEYS.has(key)) {
          throw new Error(`Invalid ${label}.tiers[${i}]: unexpected key ${JSON.stringify(key)}`);
        }
      }
      if (!isValidThreshold(tier.inputTokensAbove)) {
        throw new Error(`Invalid ${label}.tiers[${i}].inputTokensAbove: expected nonnegative safe integer`);
      }
      if (seen.has(tier.inputTokensAbove)) {
        throw new Error(`Pricing tier thresholds must be unique (${label})`);
      }
      seen.add(tier.inputTokensAbove);
      const normTier = { inputTokensAbove: tier.inputTokensAbove };
      for (let k = 0; k < RATE_KEYS.length; k++) {
        const key = RATE_KEYS[k];
        const val = tier[key];
        if (val !== undefined) {
          if (!isValidRate(val)) throw new Error(`Invalid ${label}.tiers[${i}].${key}: expected finite nonnegative number`);
          normTier[key] = val;
        }
      }
      tiers[i] = normTier;
    }
    out.tiers = tiers;
  }
  return out;
}

function tierThresholdsOf(rates) {
  if (!Array.isArray(rates?.tiers) || rates.tiers.length === 0) return null;
  return rates.tiers.map((tier) => tier.inputTokensAbove).sort((a, b) => a - b);
}

function sameThresholds(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Hash ONLY fold-affecting tiered threshold boundaries + algorithm generation.
// Uses locale-independent UTF-16 code-unit sort (50x faster than ICU localeCompare on cold boot).
// Flat-rate edits and in-tier dollar edits apply live at wire.view() with zero checkpoint invalidation.
function computeStateVersion(tierMap) {
  const fingerprint = [...tierMap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return 1 + Number.parseInt(
    createHash('sha256').update(JSON.stringify(['accounting-v3', fingerprint])).digest('hex').slice(0, 12),
    16,
  );
}

// Curated Layer-3 model-level fallbacks grounded strictly in bundled catalog entries.
// Every tuple: [targetProviders[], targetModel, refProvider, refModel, source, displayName]
const CURATED_FALLBACKS = [
  // First-party DeepSeek API endpoints
  [['deepseek', 'deepseek-official', 'deepseek-account'], 'deepseek-chat', 'deepseek', 'deepseek-flash', 'catalog-reference', 'DeepSeek Chat'],
  [['deepseek', 'deepseek-official', 'deepseek-account'], 'deepseek-reasoner', 'deepseek', 'deepseek-v4-pro', 'catalog-reference', 'DeepSeek Reasoner'],

  // Z.AI GLM-5.4 reference rate (same Z.AI flagship pay-as-you-go tier as GLM-5.3; user overrides still win)
  [['zai', 'zai-54'], 'glm-5.4', 'zai', 'glm-5.3', 'catalog-reference', 'GLM-5.4'],

  // OpenAI Codex / Agent Hub Codex subscription equivalents
  [['codex', 'openai-codex'], 'gpt-6.2-astra', 'openai-codex', 'gpt-6-astra', 'subscription-equivalent', 'GPT-6.2 Astra'],
  [['codex', 'openai-codex'], 'gpt-6.2-sol', 'openai-codex', 'gpt-6.1-sol', 'subscription-equivalent', 'GPT-6.2 Sol'],
  [['codex', 'openai-codex'], 'gpt-6.1-terra', 'openai-codex', 'gpt-5.6-terra', 'subscription-equivalent', 'GPT-6.1 Terra'],

  // Google Antigravity ACP subscription equivalents (Gemini 4 & Orchestrator)
  [['antigravity'], 'gemini-4-neon', 'google', 'gemini-4-argon', 'subscription-equivalent', 'Gemini 4 Neon'],
  [['antigravity'], 'gemini-4-hydrogen', 'google', 'gemini-4-argon', 'subscription-equivalent', 'Gemini 4 Hydrogen'],
  [['antigravity'], 'gemini-4-carbon', 'google', 'gemini-4-argon', 'subscription-equivalent', 'Gemini 4 Carbon'],
  [['antigravity'], 'gemini-pro-orchestrator-neon', 'google', 'gemini-4-argon', 'subscription-equivalent', 'Orchestrator (Neon)'],
  [['antigravity'], 'gemini-pro-orchestrator-argon', 'google', 'gemini-4-argon', 'subscription-equivalent', 'Orchestrator (Argon)'],
  [['antigravity'], 'gemini-pro-orchestrator', 'google', 'gemini-4-argon', 'subscription-equivalent', 'Orchestrator (Carbon)'],

  // Alibaba Qwen Token Plan subscription equivalents (sourced directly from pi-ai catalog Alibaba API rates)
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'qwen4-max', 'opencode', 'qwen3.8-max', 'subscription-equivalent', 'Qwen4 Max'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'qwen3.8-max', 'opencode', 'qwen3.8-max', 'subscription-equivalent', 'Qwen3.8 Max'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'qwen3.8-flash', 'opencode', 'qwen3.8-flash', 'subscription-equivalent', 'Qwen3.8 Flash'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'qwen3.7-plus', 'opencode-go', 'qwen3.7-plus', 'subscription-equivalent', 'Qwen3.7 Plus'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'qwen3.7-max', 'vercel-ai-gateway', 'alibaba/qwen3.7-max', 'subscription-equivalent', 'Qwen3.7 Max'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'qwen3.6-plus', 'vercel-ai-gateway', 'alibaba/qwen3.6-plus', 'subscription-equivalent', 'Qwen3.6 Plus'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'qwen3.6-flash', 'openrouter', 'qwen/qwen3.6-flash', 'subscription-equivalent', 'Qwen3.6 Flash'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'deepseek-v4-pro', 'deepseek', 'deepseek-v4-pro', 'subscription-equivalent', 'DeepSeek V4 Pro'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'deepseek-v4-flash', 'deepseek', 'deepseek-flash', 'subscription-equivalent', 'DeepSeek V4 Flash'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'deepseek-v4.1-flash', 'deepseek', 'deepseek-flash', 'subscription-equivalent', 'DeepSeek V4.1 Flash'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'deepseek-v4-flash-0731', 'deepseek', 'deepseek-flash', 'subscription-equivalent', 'DeepSeek V4 Flash 0731'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'glm-5.4', 'zai', 'glm-5.3', 'subscription-equivalent', 'GLM-5.4'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'glm-5.3', 'zai', 'glm-5.3', 'subscription-equivalent', 'GLM-5.3'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'glm-5.2', 'zai', 'glm-5.2', 'subscription-equivalent', 'GLM-5.2'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'glm-5.1', 'opencode', 'glm-5.1', 'subscription-equivalent', 'GLM-5.1'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'glm-5', 'opencode', 'glm-5', 'subscription-equivalent', 'GLM-5'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'kimi-k2.6', 'moonshotai', 'kimi-k2.6', 'subscription-equivalent', 'Kimi K2.6'],
  [['qwen-token-plan-individual', 'qwen-token-plan', 'qwen-token-plan-cn'], 'kimi-k2.5', 'moonshotai', 'kimi-k2.5', 'subscription-equivalent', 'Kimi K2.5'],

  // Claude Code CLI subscription shorthands
  [['claude-code'], 'opus', 'anthropic', 'claude-opus-5-5', 'subscription-equivalent', 'Claude Opus 5.5'],
  [['claude-code'], 'sonnet', 'anthropic', 'claude-sonnet-5-5', 'subscription-equivalent', 'Claude Sonnet 5.5'],
  [['claude-code'], 'haiku', 'anthropic', 'claude-haiku-5-5', 'subscription-equivalent', 'Claude Haiku 5.5'],
];

// Official OpenAI standard API prices (USD / 1M tokens, checked 2026-12-16).
// These newer GPT-6 variants are absent from the bundled pi-ai 1.3.0 snapshot.
const CURATED_MODELS = [
  ['openai', 'gpt-6.3-astra', 'GPT-6.3 Astra', {
    input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
    tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  }],
  ['openai-codex', 'gpt-6.3-astra', 'GPT-6.3 Astra', {
    input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
    tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  }],
  ['openai', 'gpt-6.2-astra', 'GPT-6.2 Astra', {
    input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
    tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  }],
  ['openai-codex', 'gpt-6.2-astra', 'GPT-6.2 Astra', {
    input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
    tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  }],
  ['openai', 'gpt-6.2-sol', 'GPT-6.2 Sol', {
    input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5,
    tiers: [{ inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  }],
  ['openai-codex', 'gpt-6.2-sol', 'GPT-6.2 Sol', {
    input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5,
    tiers: [{ inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  }],
  ['openai', 'gpt-6.1-terra', 'GPT-6.1 Terra', {
    input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25,
    tiers: [{ inputTokensAbove: 272000, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }],
  }],
  ['openai-codex', 'gpt-6.1-terra', 'GPT-6.1 Terra', {
    input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25,
    tiers: [{ inputTokensAbove: 272000, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }],
  }],
];

function buildCatalogIndex(catalog) {
  if (!isPlainObject(catalog) || !Array.isArray(catalog.entries)) {
    throw new Error('Invalid tariff catalog: expected object with entries array');
  }
  const exactEntries = new Map();
  const entries = new Map();
  const tierMap = new Map();

  const register = (key, record) => {
    entries.set(key, record);
    const thresholds = tierThresholdsOf(record.rates);
    if (thresholds !== null) tierMap.set(key, thresholds);
  };

  // Layer 1: Exact bundled catalog entries.
  for (const rawEntry of catalog.entries) {
    if (!isPlainObject(rawEntry) || typeof rawEntry.provider !== 'string' || typeof rawEntry.model !== 'string') {
      throw new Error('Invalid catalog entry: provider and model strings are required');
    }
    const rates = freezeTariff(validateTariffFast(rawEntry.rates, `${rawEntry.provider}/${rawEntry.model}`));
    const record = Object.freeze({
      provider: rawEntry.provider,
      model: rawEntry.model,
      name: typeof rawEntry.name === 'string' && rawEntry.name !== '' ? rawEntry.name : rawEntry.model,
      rates,
      source: 'catalog',
      referenceTarget: null,
    });
    const key = keyOf(rawEntry.provider, rawEntry.model);
    exactEntries.set(key, record);
    register(key, record);
  }

  // Layer 1b: Official provider prices for models absent from the snapshot.
  for (const [provider, model, name, rates] of CURATED_MODELS) {
    const key = keyOf(provider, model);
    if (exactEntries.has(key)) continue;
    const record = Object.freeze({
      provider,
      model,
      name,
      rates: freezeTariff(validateTariffFast(rates, `${provider}/${model}`)),
      source: 'curated-pricing',
      referenceTarget: null,
    });
    exactEntries.set(key, record);
    register(key, record);
  }

  const mirrorIfAbsent = (provider, model, ref, source) => {
    const key = keyOf(provider, model);
    if (entries.has(key)) return;
    register(key, Object.freeze({
      provider,
      model,
      name: ref.name,
      rates: ref.rates,
      source,
      referenceTarget: `${ref.provider}/${ref.model}`,
    }));
  };

  // Layer 2: Exact-model provider mirrors (deterministic order: openai-codex before openai for codex).
  const byProvider = new Map();
  for (const ref of exactEntries.values()) {
    let list = byProvider.get(ref.provider);
    if (!list) { list = []; byProvider.set(ref.provider, list); }
    list.push(ref);
  }
  for (const ref of byProvider.get('deepseek') ?? []) {
    mirrorIfAbsent('deepseek-official', ref.model, ref, 'catalog-reference');
    mirrorIfAbsent('deepseek-account', ref.model, ref, 'catalog-reference');
  }
  for (const ref of byProvider.get('zai') ?? []) {
    mirrorIfAbsent('zai-54', ref.model, ref, 'catalog-reference');
  }
  for (const ref of byProvider.get('openai-codex') ?? []) {
    mirrorIfAbsent('codex', ref.model, ref, 'subscription-equivalent');
  }
  for (const ref of byProvider.get('openai') ?? []) {
    mirrorIfAbsent('codex', ref.model, ref, 'subscription-equivalent');
  }
  for (const ref of byProvider.get('anthropic') ?? []) {
    if (ref.model.startsWith('claude-')) {
      mirrorIfAbsent('antigravity', ref.model, ref, 'subscription-equivalent');
      mirrorIfAbsent('claude-code', ref.model, ref, 'subscription-equivalent');
    }
  }
  for (const ref of byProvider.get('google') ?? []) {
    if (ref.model.startsWith('gemini-')) {
      mirrorIfAbsent('antigravity', ref.model, ref, 'subscription-equivalent');
    }
  }

  // Layer 3: Curated model-level fallbacks (never overwrite Layer 1/2 entries).
  for (const [providers, model, refProvider, refModel, source, displayName] of CURATED_FALLBACKS) {
    const ref = exactEntries.get(keyOf(refProvider, refModel));
    if (!ref) continue;
    for (const provider of providers) {
      const key = keyOf(provider, model);
      if (entries.has(key)) continue;
      register(key, Object.freeze({
        provider,
        model,
        name: displayName ?? ref.name,
        rates: ref.rates,
        source,
        referenceTarget: `${ref.provider}/${ref.model}`,
      }));
    }
  }

  const stateVersion = computeStateVersion(tierMap);
  const meta = Object.freeze({
    source: typeof catalog.source === 'string' ? catalog.source : 'unknown',
    asOf: typeof catalog.asOf === 'string' ? catalog.asOf : 'unknown',
  });
  return { entries, tierMap, stateVersion, meta };
}

let cachedDefaultIndex = null;
const emptyStateVersion = computeStateVersion(new Map());

function getDefaultCatalogIndex() {
  if (cachedDefaultIndex === null) {
    const rawCatalog = JSON.parse(readFileSync(new URL('./prices.json', import.meta.url), 'utf8'));
    cachedDefaultIndex = buildCatalogIndex(rawCatalog);
  }
  return cachedDefaultIndex;
}

/**
 * Freeze an exact-route catalog at activation.
 * Checkpoint `stateVersion` depends ONLY on tiered threshold boundaries and the accounting generation.
 */
export function createPricing(rawConfig = {}, catalog = undefined) {
  const config = Config.parse(rawConfig);
  const base = catalog === undefined ? getDefaultCatalogIndex() : buildCatalogIndex(catalog);
  const info = Object.freeze({ source: base.meta.source, asOf: base.meta.asOf, useCatalog: config.useCatalog });

  // Fast path: default catalog with zero overrides avoids cloning the Map or recomputing SHA-256.
  if (config.useCatalog && config.prices.length === 0) {
    return Object.freeze({
      resolve: (provider, model) => base.entries.get(keyOf(provider, model))?.rates,
      describe: (provider, model) => base.entries.get(keyOf(provider, model)),
      stateVersion: base.stateVersion,
      info,
    });
  }

  const entries = config.useCatalog ? new Map(base.entries) : new Map();
  const tierMap = config.useCatalog ? new Map(base.tierMap) : new Map();
  let tiersChanged = false;

  // Layer 4: Explicit user overrides (always highest precedence; enabled:false removes without fallback).
  const overridden = new Set();
  for (const entry of config.prices) {
    const key = keyOf(entry.provider, entry.model);
    if (overridden.has(key)) throw new Error(`Duplicate tariff override for ${entry.provider}/${entry.model}`);
    overridden.add(key);

    if (!entry.enabled) {
      entries.delete(key);
      if (tierMap.delete(key)) tiersChanged = true;
      continue;
    }

    const rawRates = {};
    for (const k of RATE_KEYS) {
      if (entry[k] !== undefined) rawRates[k] = entry[k];
    }
    if (entry.tiers !== undefined) rawRates.tiers = entry.tiers;
    const rates = freezeTariff(validateTariffFast(rawRates, `${entry.provider}/${entry.model}`));
    const existing = entries.get(key);
    entries.set(key, Object.freeze({
      provider: entry.provider,
      model: entry.model,
      name: existing?.name ?? entry.model,
      rates,
      source: 'override',
      referenceTarget: null,
    }));

    const nextThresholds = tierThresholdsOf(rates);
    const prevThresholds = tierMap.get(key) ?? null;
    if (!sameThresholds(prevThresholds, nextThresholds)) {
      tiersChanged = true;
      if (nextThresholds === null) tierMap.delete(key);
      else tierMap.set(key, nextThresholds);
    }
  }

  const stateVersion = tiersChanged
    ? computeStateVersion(tierMap)
    : (config.useCatalog ? base.stateVersion : emptyStateVersion);

  return Object.freeze({
    resolve: (provider, model) => entries.get(keyOf(provider, model))?.rates,
    describe: (provider, model) => entries.get(keyOf(provider, model)),
    stateVersion,
    info,
  });
}
