import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import { apply as applyPlugin, createDefinition, createModelPricingService, Config as NativeConfig, StateSchema, CostViewSchema, PROJECTION_KEY } from './index.js';
import { createPricing, Config } from './pricing.js';

const usage = (input, output, read = 0, write = 0) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write });
const header = (provider, model) => ({ type: 'request/header', data: { header: { config: { provider, model } } } });
const message = (step, value, provider = 'openai-codex', model = 'gpt-6.1-sol') => ({ type: 'assistant/message', data: {
  turn: 1, step, usage: value, stream: [], message: { source: { kind: 'model', provider, model } },
} });
function replay(def, events, inherited = 0) { return events.reduce(def.apply, def.init({}, inherited)); }
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, `${a} != ${b}`);

test('native Harness config is discoverable and its validated output passes strict pricing validation', () => {
  assert.equal(typeof NativeConfig.toJSON, 'function');
  const defaults = NativeConfig['~standard'].validate({});
  assert.equal(defaults.issues, undefined);
  assert.deepEqual(defaults.value, { useCatalog: true, prices: [] });
  const custom = NativeConfig['~standard'].validate({ useCatalog: false, prices: [
    { provider: 'local', model: 'a', input: 0, output: 0, tiers: [{ inputTokensAbove: 100, input: 2, output: 3 }] },
  ] });
  assert.equal(custom.issues, undefined);
  assert.doesNotThrow(() => createDefinition(custom.value));
});

test('host definition validates its empty state and wire result', () => {
  const def = createDefinition(); const state = def.init();
  StateSchema.parse(state); const view = def.wire.view(state);
  CostViewSchema.parse(view); assert.equal(view.totalUsd, 0);
  assert.equal(def.key, PROJECTION_KEY);
  assert.equal(def.wire.view(state), view);
});

test('real current-model catalog has per-request tiered pricing and independent cache buckets', () => {
  const def = createDefinition();
  const state = replay(def, [header('openai-codex', 'gpt-6.1-sol'),
    message(1, usage(2000, 1000, 100000)),
    // 273k cached+uncached prompt crosses the strict >272k threshold.
    message(2, usage(3000, 1000, 270000)),
  ]);
  StateSchema.parse(state); const wire = CostViewSchema.parse(def.wire.view(state));
  close(wire.totalUsd, (2000*2 + 1000*10 + 100000*0.1 + 3000*4 + 1000*15 + 270000*0.2) / 1e6);
  assert.deepEqual(wire.perRoute[0].bands.map((band) => band.threshold), [-1, 272000]);
});

test('checkpoint roundtrip and cached view reference preserve the whole result', () => {
  const def = createDefinition();
  let state = replay(def, [header('openai-codex', 'gpt-6.1-sol'), message(1, usage(10, 20))], 12);
  const original = def.wire.view(state);
  const checkpoint = StateSchema.parse(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(def.wire.view(checkpoint), original);
  state = def.apply(state, header('anthropic', 'claude-sonnet-4-6'));
  assert.equal(def.wire.view(state), original);
  assert.equal(original.inheritedEventCount, 12);
});

test('a fork prices only its own usage separately, including a retry after the seed boundary', () => {
  const def = createDefinition({ useCatalog: false, prices: [{ provider: 'p', model: 'm', input: 1 }] });
  const events = [
    header('p', 'm'), message(1, usage(1e6, 0), 'p', 'm'),
    { type: 'session/end-seed', data: { inherited: true } },
    message(2, usage(2e6, 0), 'p', 'm'),
    { type: 'llm/retry-started', data: { turn: 1, step: 2 } },
    message(2, usage(3e6, 0), 'p', 'm'),
  ].map((event, seq) => ({ ...event, seq }));
  const checkpoint = replay(def, events.slice(0, 4), 2);
  const restored = StateSchema.parse(JSON.parse(JSON.stringify(checkpoint)));
  const view = CostViewSchema.parse(def.wire.view(events.slice(4).reduce(def.apply, restored)));
  assert.equal(view.totalUsd, 6);
  assert.equal(view.own.totalUsd, 5);
  assert.equal(view.own.perRoute[0].uncachedInputTokens, 5e6);
});

test('the composer totals distinct local descendants and reports missing or external usage separately', () => {
  const source = readFileSync(new URL('client.js', import.meta.url), 'utf8');
  const collect = vm.runInNewContext(`${source}\ncollectSessionCost`, {
    window: { __ModuleLoader__: { load() {} } },
  });
  const def = createDefinition({ useCatalog: false, prices: [{ provider: 'p', model: 'm', input: 1 }] });
  const sized = amount => message(1, usage(amount * 1e6, 0), 'p', 'm');
  const root = def.wire.view(replay(def, [sized(1)]));
  const child = def.wire.view(replay(def, [{ ...sized(1), seq: 0 }, { ...sized(2), seq: 1 }], 1));
  const grandchild = def.wire.view(replay(def, [sized(3)]));
  const local = id => ({ id, mode: 'continuable' });
  const ready = (view, subagentCatalog = []) => ({ state: 'ready', values: { cost: view, subagentCatalog } });
  const projectionsBySession = {
    c: ready(child, [local('g'), local('root')]), g: ready(grandchild),
    unavailable: { state: 'migration-required', values: {} },
  };
  const complete = collect('cost', 'root', root, [local('c'), local('g')], { byId: {}, projectionsBySession });
  assert.equal(complete.children, 2);
  assert.equal(complete.localChildren, 2);
  assert.equal(complete.totalUsd, 6);
  assert.equal(complete.root.totalUsd, 1);
  assert.equal(complete.subagents.totalUsd, 5);
  assert.equal(complete.perRoute[0].uncachedInputTokens, 6e6);
  assert.equal(complete.perRoute[0].bands[0].uncachedInputTokens, 6e6);
  // External subagent alone does NOT taint accurate local totalUsd
  const withExternal = collect('cost', 'root', root,
    [local('c'), { id: 'vendor', mode: 'external' }],
    { byId: {}, projectionsBySession });
  assert.equal(withExternal.totalUsd, 6);
  assert.equal(withExternal.external, 1);
  assert.equal(withExternal.localChildren, 2);
  const partial = collect('cost', 'root', root,
    [local('c'), local('pending'), local('unavailable'), { id: 'vendor', mode: 'external' }],
    { byId: {}, projectionsBySession });
  assert.equal(partial.totalUsd, null);
  assert.equal(partial.knownUsd, 6);
  assert.equal(partial.external, 1);
  assert.equal(partial.unavailable, 1);
  assert.equal(partial.pending[0], 'pending');
});

test('mixed routes do not apply the currently selected model price to history', () => {
  const def = createDefinition({ useCatalog: false, prices: [
    { provider: 'first', model: 'a', input: 1, output: 2 },
    { provider: 'second', model: 'b', input: 10, output: 20 },
  ] });
  const state = replay(def, [header('first', 'a'), message(1, usage(1e6, 1e6), 'first', 'a'),
    header('second', 'b'), message(2, usage(1e6, 1e6), 'second', 'b')]);
  const result = CostViewSchema.parse(def.wire.view(state));
  assert.equal(result.totalUsd, 33); assert.equal(result.perRoute.length, 2);
});

test('unknown custom model is not a false zero; exact route overrides are honored', () => {
  const unknown = createDefinition();
  const events = [message(1, usage(1000, 50), 'custom', 'gpt-6.1-sol')];
  const unknownView = unknown.wire.view(replay(unknown, events));
  assert.equal(unknownView.totalUsd, null); assert.equal(unknownView.unpriced.length, 1);
  const configured = createDefinition({ prices: [{ provider: 'custom', model: 'gpt-6.1-sol', input: 2, output: 10 }] });
  const view = configured.wire.view(replay(configured, events));
  assert.equal(view.perRoute[0].pricingSource, 'override'); close(view.totalUsd, 0.0025);
});

test('explicitly free custom tariff is allowed, catalog placeholder zero is not guessed', () => {
  const def = createDefinition({ useCatalog: false, prices: [{ provider: 'local', model: 'free', input: 0, output: 0 }] });
  assert.equal(def.wire.view(replay(def, [message(1, usage(100, 50), 'local', 'free')])).totalUsd, 0);
});

test('disabled override removes a catalog price without a fallback to a different provider', () => {
  const pricing = createPricing({ prices: [{ provider: 'openai-codex', model: 'gpt-6.1-sol', enabled: false }] });
  assert.equal(pricing.resolve('openai-codex', 'gpt-6.1-sol'), undefined);
  assert.ok(pricing.resolve('openai', 'gpt-6.1-sol'));
});

test('tiered threshold changes invalidate stateVersion deterministically; flat-rate edits preserve checkpoints', () => {
  const a = createDefinition(); const b = createDefinition();
  assert.equal(a.stateVersion, b.stateVersion); assert.ok(Number.isSafeInteger(a.stateVersion) && a.stateVersion > 0);
  // Overriding a tiered route (openai-codex/gpt-6.1-sol) with a flat rate removes its 272k tier -> changes stateVersion
  const changedTier = createDefinition({ prices: [{ provider: 'openai-codex', model: 'gpt-6.1-sol', input: 99, output: 99 }] });
  assert.notEqual(a.stateVersion, changedTier.stateVersion);
  // Editing dollar rates INSIDE the same 272k tier boundary preserves stateVersion!
  const sameTierThreshold = createDefinition({
    prices: [{
      provider: 'openai-codex', model: 'gpt-6.1-sol', input: 3, output: 12, cacheRead: 0.15, cacheWrite: 3,
      tiers: [{ inputTokensAbove: 272000, input: 6, output: 18, cacheRead: 0.3, cacheWrite: 6 }],
    }],
  });
  assert.equal(a.stateVersion, sameTierThreshold.stateVersion);
  // Adding, editing, or disabling flat-rate routes preserves stateVersion (0/456 cache invalidations!)
  const flatAdded = createDefinition({ prices: [{ provider: 'zai-54', model: 'glm-5.4', input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }] });
  const flatEdited = createDefinition({ prices: [{ provider: 'zai-54', model: 'glm-5.4', input: 1.8, output: 5.0, cacheRead: 0.3, cacheWrite: 0 }] });
  const flatDisabled = createDefinition({ prices: [{ provider: 'zai-54', model: 'glm-5.4', enabled: false }] });
  const customFlat = createDefinition({ prices: [{ provider: 'my-local', model: 'llama', input: 0, output: 0 }] });
  assert.equal(a.stateVersion, flatAdded.stateVersion);
  assert.equal(a.stateVersion, flatEdited.stateVersion);
  assert.equal(a.stateVersion, flatDisabled.stateVersion);
  assert.equal(a.stateVersion, customFlat.stateVersion);
  // Adding a NEW tiered route DOES invalidate stateVersion
  const newTiered = createDefinition({
    prices: [{ provider: 'my-local', model: 'llama', input: 1, output: 2, tiers: [{ inputTokensAbove: 64000, input: 2, output: 4 }] }],
  });
  assert.notEqual(a.stateVersion, newTiered.stateVersion);
});

test('pi-ai 1.3.0 catalog updates and principled subscription-equivalent / reference aliases cover all user routes', () => {
  const pricing = createPricing();
  assert.match(pricing.info.source, /@earendil-works\/pi-ai@1\.3\.0/);
  // Updated pi-ai 1.3.0 rate: claude-sonnet-5-5 cacheRead cut 0.2 -> 0.1
  assert.equal(pricing.resolve('anthropic', 'claude-sonnet-5-5').cacheRead, 0.1);
  // Subscription-equivalent & catalog-reference coverage across all observed user routes
  const expectedRoutes = [
    ['deepseek-official', 'deepseek-flash', 'catalog-reference', 'deepseek/deepseek-flash'],
    ['deepseek-official', 'deepseek-v4-pro', 'catalog-reference', 'deepseek/deepseek-v4-pro'],
    ['deepseek-official', 'deepseek-chat', 'catalog-reference', 'deepseek/deepseek-flash'],
    ['deepseek-official', 'deepseek-reasoner', 'catalog-reference', 'deepseek/deepseek-v4-pro'],
    ['zai-54', 'glm-5.4', 'catalog-reference', 'zai/glm-5.3'],
    ['zai', 'glm-5.3-flash', 'catalog', null],
    ['antigravity', 'claude-opus-5-5', 'subscription-equivalent', 'anthropic/claude-opus-5-5'],
    ['antigravity', 'claude-sonnet-5-5', 'subscription-equivalent', 'anthropic/claude-sonnet-5-5'],
    ['antigravity', 'gemini-4-neon', 'subscription-equivalent', 'google/gemini-4-neon'],
    ['antigravity', 'gemini-pro-orchestrator-neon', 'subscription-equivalent', 'google/gemini-4-argon'],
    ['antigravity', 'gemini-pro-orchestrator', 'subscription-equivalent', 'google/gemini-4-argon'],
    ['google', 'gemini-4-carbon', 'catalog', null],
    ['google', 'gemini-4-neon', 'catalog', null],
    ['google', 'gemini-4-hydrogen', 'catalog', null],
    ['deepseek', 'deepseek-v4.1-flash', 'catalog', null],
    ['deepseek-official', 'deepseek-v4.1-flash', 'catalog-reference', 'deepseek/deepseek-v4.1-flash'],
    ['venice', 'venice-uncensored', 'catalog', null],
    ['venice', 'llama-3.3-70b', 'catalog', null],
    ['qwen-token-plan-individual', 'auto', 'subscription-equivalent', 'opencode/qwen3.8-max'],
    ['qwen-token-plan-individual', 'qwen4-max', 'subscription-equivalent', 'opencode/qwen3.8-max'],
    ['qwen-token-plan-individual', 'qwen3.8-max', 'subscription-equivalent', 'opencode/qwen3.8-max'],
    ['qwen-token-plan-individual', 'qwen3.8-flash', 'subscription-equivalent', 'opencode/qwen3.8-flash'],
    ['qwen-token-plan-individual', 'qwen3.7-plus', 'subscription-equivalent', 'opencode-go/qwen3.7-plus'],
    ['qwen-token-plan-individual', 'glm-5.4', 'subscription-equivalent', 'zai/glm-5.3'],
    ['qwen-token-plan-individual', 'glm-5.3', 'subscription-equivalent', 'zai/glm-5.3'],
    ['codex', 'gpt-6.2-astra', 'subscription-equivalent', 'openai-codex/gpt-6.2-astra'],
    ['codex', 'gpt-6.2-sol', 'subscription-equivalent', 'openai-codex/gpt-6.2-sol'],
    ['codex', 'gpt-6.1-sol', 'subscription-equivalent', 'openai-codex/gpt-6.1-sol'],
    ['codex', 'gpt-6-astra', 'subscription-equivalent', 'openai-codex/gpt-6-astra'],
    ['openai', 'gpt-6.3-astra', 'curated-pricing', null],
    ['openai', 'gpt-6.2-astra', 'curated-pricing', null],
    ['openai', 'gpt-6.2-sol', 'curated-pricing', null],
    ['openai', 'gpt-6.1-terra', 'curated-pricing', null],
    ['openai-codex', 'gpt-6.2-astra', 'curated-pricing', null],
    ['openai-codex', 'gpt-6.2-sol', 'curated-pricing', null],
    ['openai-codex', 'gpt-6.1-terra', 'curated-pricing', null],
    ['openai-codex', 'gpt-6.1-sol', 'catalog', null],
    ['openai-codex', 'gpt-6-astra', 'catalog', null],
    ['claude-code', 'opus', 'subscription-equivalent', 'anthropic/claude-opus-5-5'],
    ['claude-code', 'sonnet', 'subscription-equivalent', 'anthropic/claude-sonnet-5-5'],
  ];
  for (const [provider, model, source, refTarget] of expectedRoutes) {
    const desc = pricing.describe(provider, model);
    assert.ok(desc, `Missing tariff for ${provider}/${model}`);
    assert.equal(desc.source, source, `Unexpected source for ${provider}/${model}`);
    assert.equal(desc.referenceTarget, refTarget, `Unexpected referenceTarget for ${provider}/${model}`);
  }
  const astra = pricing.resolve('openai', 'gpt-6.3-astra');
  assert.deepEqual(astra, {
    input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
    tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  });
  assert.equal(pricing.resolve('openai', 'gpt-6.2-sol').cacheRead, 0.1);
  assert.equal(pricing.resolve('openai', 'gpt-6.1-terra').input, 1);
  // qwen4-max includes cacheWrite rate so real sessions with cacheWriteTokens price cleanly
  assert.ok(pricing.resolve('qwen-token-plan-individual', 'qwen4-max').cacheWrite > 0);
  // Explicit user override still takes highest precedence over catalog-reference/subscription-equivalent
  const overridden = createPricing({
    prices: [{ provider: 'zai-54', model: 'glm-5.4', input: 1.9, output: 5.5, cacheRead: 0.3, cacheWrite: 0 }],
  });
  const desc = overridden.describe('zai-54', 'glm-5.4');
  assert.equal(desc.source, 'override');
  assert.equal(desc.referenceTarget, null);
  assert.equal(desc.rates.input, 1.9);
  // Disabled override removes an aliased route without falling back
  const disabled = createPricing({
    prices: [{ provider: 'antigravity', model: 'claude-opus-5-5', enabled: false }],
  });
  assert.equal(disabled.resolve('antigravity', 'claude-opus-5-5'), undefined);
  assert.ok(disabled.resolve('anthropic', 'claude-opus-5-5'));
});

test('Config strips extra benign metadata fields instead of crashing plugin activation', () => {
  const parsed = Config.parse({
    $schema: 'https://example.invalid/schema',
    _editorVersion: 2,
    useCatalog: true,
    prices: [{
      provider: 'custom-p', model: 'custom-m', input: 1, output: 2,
      note: 'verified 2026-12-12',
      tiers: [{ inputTokensAbove: 100000, input: 2, output: 4, label: 'long' }],
    }],
  });
  assert.equal(parsed.prices.length, 1);
  assert.equal(parsed.prices[0].note, undefined);
  assert.doesNotThrow(() => createDefinition(parsed));
});

test('NUL-delimited route key fallback prevents collisions when provider/model contains NUL bytes', () => {
  const pricing = createPricing({
    useCatalog: false,
    prices: [
      { provider: 'a\0b', model: 'c', input: 1, output: 2 },
      { provider: 'a', model: 'b\0c', input: 10, output: 20 },
    ],
  });
  assert.equal(pricing.resolve('a\0b', 'c').input, 1);
  assert.equal(pricing.resolve('a', 'b\0c').input, 10);
});

test('malformed/duplicate tariffs are rejected before activation, no silent fallback', () => {
  assert.throws(() => Config.parse({ prices: [{ provider: 'a', model: 'b', input: -1 }] }));
  assert.throws(() => createPricing({ prices: [{ provider: 'a', model: 'b' }, { provider: 'a', model: 'b' }] }));
  assert.throws(() => createPricing({ prices: [{ provider: 'a', model: 'b', tiers: [
    { inputTokensAbove: 10, input: 1 }, { inputTokensAbove: 10, input: 2 },
  ] }] }));
});

test('all bundled rates validate and returned values are immutable', () => {
  const pricing = createPricing(); const rate = pricing.resolve('openai-codex', 'gpt-6.1-sol');
  assert.throws(() => { rate.input = 99; }); assert.throws(() => { rate.tiers[0].input = 99; });
  assert.ok(pricing.describe('deepseek-official', 'deepseek-flash'));
  assert.equal(pricing.resolve('unknown-alias', 'deepseek-flash'), undefined);
});

test('incomplete usage produces an explicitly partial schema-valid wire value', () => {
  const def = createDefinition();
  const result = CostViewSchema.parse(def.wire.view(replay(def, [message(1, usage(1000, 100)), message(2, undefined)])));
  assert.equal(result.totalUsd, null); assert.equal(result.incomplete, true); assert.ok(result.knownUsd > 0);
});

test('local bundle manifest exports real runtime/display resources', () => {
  const root = new URL('./', import.meta.url); const pkg = JSON.parse(readFileSync(new URL('package.json', root)));
  assert.equal(pkg.dsh.client.platform, 'web'); assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  for (const [key, value] of Object.entries(pkg.exports)) {
    if (key.includes('*')) continue;
    assert.ok(value.startsWith('./') && !value.includes('..'));
    assert.ok(existsSync(new URL(value, root)), `${key} missing`);
  }
  for (const lang of ['en', 'ru', 'zh']) {
    const locale = JSON.parse(readFileSync(new URL(`locale/${lang}.json`, root)));
    assert.ok(locale.meta.title && locale.meta.description);
  }
  const icon = readFileSync(new URL('icon.svg', root));
  assert.ok(icon.byteLength < 256 * 1024); assert.match(icon.toString(), /<svg[^>]+viewBox="0 0 36 36"/);
  const client = readFileSync(new URL('client.js', root), 'utf8');
  assert.ok(!client.includes("require('@deepseek-ai/"));
  assert.ok(client.includes("id: 'session-cost', order: 2"));
  assert.ok(client.includes("id: 'session-cost-popover', order: 52"));
});

test('generic qwen-token-plan* fallback respects disabled overrides and ctx.modelPricing exposes resolve/priceUsage', () => {
  const pricing = createPricing({
    prices: [{ provider: 'qwen-token-plan-custom', model: 'qwen4-max', enabled: false }],
  });
  assert.ok(pricing.resolve('qwen-token-plan-plus', 'qwen4-max'));
  assert.ok(pricing.resolve('qwen-token-plan-plus', 'auto'));
  assert.equal(pricing.resolve('qwen-token-plan-custom', 'qwen4-max'), undefined);

  const cleanups = [];
  let registeredDef = null;
  const mockCtx = {
    sessionProjections: { register(def) { registeredDef = def; } },
    effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d); },
  };
  applyPlugin(mockCtx, {});
  assert.ok(registeredDef);
  assert.ok(mockCtx.modelPricing);

  const resolvedDirect = mockCtx.modelPricing.resolve('gpt-6.3-astra', 'openai');
  assert.equal(resolvedDirect.matched, true);
  assert.equal(resolvedDirect.key, 'openai/gpt-6.3-astra');
  assert.equal(resolvedDirect.inputPerM, 8);
  assert.equal(resolvedDirect.outputPerM, 40);
  assert.equal(resolvedDirect.cachedInputPerM, 0.4);
  assert.equal(resolvedDirect.currency, 'USD');

  const resolvedByModel = mockCtx.modelPricing.resolve('gemini-4-carbon');
  assert.equal(resolvedByModel.matched, true);
  assert.equal(resolvedByModel.key, 'google/gemini-4-carbon');

  assert.equal(mockCtx.modelPricing.resolve('nonexistent-model', 'unknown-provider'), null);
  assert.equal(mockCtx.modelPricing.priceUsage(null), null);
  assert.equal(mockCtx.modelPricing.priceUsage({ model: 'nonexistent-model', inputTokens: 100 }), null);

  const gemPriced = mockCtx.modelPricing.priceUsage({
    provider: 'google',
    model: 'gemini-4-neon',
    inputTokens: 500_000,
    outputTokens: 100_000,
    cachedInputTokens: 1_000_000,
    reasoningTokens: 50_000,
  });
  assert.equal(gemPriced.matched, true);
  assert.equal(gemPriced.matchedModel, 'google/gemini-4-neon');
  close(gemPriced.inputUsd, 1.0);
  close(gemPriced.outputUsd, 1.0);
  close(gemPriced.cachedUsd, 0.1);
  close(gemPriced.reasoningUsd, 0.5);
  close(gemPriced.cacheSavingsUsd, 1.9);
  close(gemPriced.totalUsd, 2.6);

  // Tiered pricing + Codex double-count prevention via ctx.modelPricing.priceUsage
  const tieredPriced = mockCtx.modelPricing.priceUsage({
    provider: 'openai',
    model: 'gpt-6.3-astra',
    inputTokens: 300_000,
    outputTokens: 100_000,
    reasoningTokens: 40_000,
  });
  close(tieredPriced.inputUsd, 4.8);
  close(tieredPriced.outputUsd, 6.0);
  assert.equal(tieredPriced.reasoningUsd, 0);
  close(tieredPriced.totalUsd, 10.8);

  const svc = createModelPricingService(pricing);
  assert.equal(svc.resolve('venice-uncensored', 'venice').inputPerM, 0.2);

  for (const fn of cleanups) fn?.();
  assert.equal(mockCtx.modelPricing, undefined);
});
