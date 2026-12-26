import test from 'node:test';
import assert from 'node:assert/strict';
import { CashGuard } from '../core/execution/cash-guard.js';
import {
  DEFAULT_CONNECTED_MODELS,
  ModelRouter,
  isExternalCliProvider,
  isRoutePermittedByBillingPolicy,
  matchSupportedEffort,
  resolveEffectiveQuotaPercent,
  reserveCashGuard,
  settleCashGuard,
  selectDynamicEffort,
} from '../core/execution/model-router.js';

const glm = { provider: 'zai-54', model: 'glm-5.4' };
const codex = { provider: 'codex', model: 'gpt-6.3-astra' };
const claude = { provider: 'antigravity', model: 'claude-opus-5-5' };
const gpt = { provider: 'openai', model: 'gpt-6.3-astra' };
const t0 = { tier: 'T0_REFLEX', voiceFastTrack: true };
const t2 = { tier: 'T2_DEEP_REASONER' };

test('automatic effort stays bounded for ordinary lookups, long context and deep tasks', () => {
  for (const [prompt, expected] of [
    ['Привет!', 'low'],
    ['Какая завтра погода?', 'medium'],
    ['Check my LMS deadlines', 'medium'],
    ['Проверь последние сообщения в Telegram', 'medium'],
    ['Кратко перескажи. ' + 'текст '.repeat(130), 'medium'],
    ['Проведи глубокий аудит архитектуры', 'high'],
    ['Debug a multi-step migration', 'high'],
    ['Сравни цены в таблице', 'high'],
  ]) assert.equal(selectDynamicEffort(prompt), expected);
  assert.equal(selectDynamicEffort('Debug the root cause', glm), 'high');
  assert.equal(selectDynamicEffort('Deep research', codex), 'high');
  assert.equal(selectDynamicEffort('Deep research', glm, { isDirectQuick: true }), 'low');
  assert.equal(selectDynamicEffort('Deep research', null, { supportedEfforts: ['low', 'max'] }), 'low');
  assert.equal(matchSupportedEffort('medium', [{ id: 'low' }, { id: 'high' }]), 'low');
  assert.equal(matchSupportedEffort('xhigh', ['high', 'max']), 'high');
  assert.equal(matchSupportedEffort('max', ['low', 'high', 'max']), 'max');
});

test('pin is preserved across handoff; automatic effort is chosen per request', () => {
  const router = new ModelRouter();
  for (const reasoningEffort of [undefined, 'auto']) {
    const policy = { pinnedRoute: { ...glm, reasoningEffort } };
    const quick = router.resolveRoute({ policy, prompt: 'Привет!' }).selected;
    const deep = router.resolveRoute({ policy, prompt: 'Аудит архитектуры', ...t2 }).selected;
    assert.equal(quick.reasoningEffort, 'low');
    assert.equal(deep.reasoningEffort, 'high');
    assert.equal(deep.provider, glm.provider);
    assert.equal(policy.pinnedRoute.reasoningEffort, reasoningEffort);
  }
  for (const effort of ['off', 'max']) {
    const policy = { pinnedRoute: { ...glm, reasoningEffort: effort } };
    assert.equal(router.resolveRoute({ policy, prompt: 'Audit' }).selected.reasoningEffort, effort);
  }
});

test('fast answer skips CLI and empty Ollama, then a strong tier can use another provider', () => {
  const router = new ModelRouter();
  const fast = router.resolveRoute({ ...t0, prompt: 'Hi!' }).selected;
  assert.equal(fast.billingTier, 'flat_subscription');
  assert.equal(isExternalCliProvider(fast.provider), false);
  // Some fast adapters (e.g. Z.AI GLM 5.3) have no off mode.
  assert.equal(fast.reasoningEffort, router.findModel(fast.provider, fast.model).efforts.includes('off') ? 'off' : 'low');
  const deep = router.resolveRoute({ ...t2, prompt: 'Debug the root cause', taskDomain: 'coding', requireExactTier: true }).selected;
  assert.ok(router.findModel(deep.provider, deep.model).capabilityTiers.includes(t2.tier));
  assert.equal(deep.reasoningEffort, 'high');
  assert.notEqual(deep.model, fast.model);
  const api = router.resolveRoute({ tier: 'T1_WORKER', preferDirectApi: true }).selected;
  assert.equal(isExternalCliProvider(api.provider), false);
  assert.equal(api.billingTier, 'flat_subscription');
  const cliOnly = new ModelRouter({ models: DEFAULT_CONNECTED_MODELS.filter(m => m.provider === 'codex') });
  assert.equal(cliOnly.resolveRoute({ preferDirectApi: true }).selected.provider, 'codex');
  for (const provider of ['codex', 'hub-codex', 'agent-hub:antigravity']) {
    assert.equal(router.resolveRoute({ ...t0, policy: { pinnedRoute: { ...codex, provider } } }).selected, null);
  }
});

test('explicit tier cannot silently fall back to a model below that tier', () => {
  const router = new ModelRouter({ models: DEFAULT_CONNECTED_MODELS.filter(m => m.id === 'deepseek-v4.1-flash') });
  assert.ok(router.resolveRoute(t2).selected);
  assert.equal(router.resolveRoute({ ...t2, requireExactTier: true }).selected, null);
  assert.equal(router.resolveRoute({ ...t2, requireExactTier: true, policy: { pinnedRoute: { provider: 'qwen-token-plan-individual', model: 'deepseek-v4.1-flash' } } }).selected, null);
});

test('primary quota uses the tightest window; secondary quota stays independent', () => {
  const quota = {
    status: 'ok', remainingPercent: 90, activeGroup: 'Gemini',
    windows: [{ remainingPercent: 0 }, { remainingPercent: 90 }],
    secondaryGroups: [{ id: '3p', remainingPercent: 17, windows: [{ remainingPercent: 65 }] }],
  };
  assert.equal(resolveEffectiveQuotaPercent(quota, 'gemini-4-neon'), 0);
  assert.equal(resolveEffectiveQuotaPercent(quota, claude.model), 17);
  const router = new ModelRouter({ quotaService: { getProviderQuota: () => quota } });
  assert.equal(router.resolveRoute({ policy: { pinnedRoute: claude } }).selected, null);
  quota.secondaryGroups[0].remainingPercent = 20;
  assert.equal(router.resolveRoute({ policy: { pinnedRoute: claude } }).selected.remainingPercent, 20);
  quota.secondaryGroups[0].windows[0].remainingPercent = 0;
  assert.equal(router.resolveRoute({ policy: { pinnedRoute: claude } }).selected, null);
});

test('pin passes the same quota, availability, context and billing gates as an automatic route', () => {
  const router = new ModelRouter({ quotaService: { getProviderQuota: p => p === glm.provider ? { status: 'ok', remainingPercent: 1 } : null } });
  assert.equal(router.resolveRoute({ policy: { pinnedRoute: glm } }).selected, null);
  assert.equal(router.switchModel({ intentOrParams: { action: 'pin', target: glm } }).ok, false);
  assert.equal(router.resolveRoute({ policy: { pinnedRoute: codex }, estimatedContextTokens: 300_000 }).selected, null);
  assert.equal(router.resolveRoute({ policy: { pinnedRoute: gpt }, estimatedContextTokens: 272_001 }).selected, null);
  assert.equal(router.resolveRoute({ policy: { pinnedRoute: gpt }, userPinned: false }).selected, null);
  assert.equal(router.resolveRoute({ policy: { pinnedRoute: gpt } }).selected.userPinned, true);
  assert.equal(router.resolveRoute({ policy: { pinnedRoute: gpt, billingPolicy: 'free_only' } }).selected, null);
  const local = { billingPolicy: 'free_only', pinnedRoute: { provider: 'ollama', model: 'qwen3.5:2b' } };
  assert.equal(router.resolveRoute({ policy: local, ollamaInstalledModels: [] }).selected, null);
  assert.equal(router.resolveRoute({ policy: local, ...t0, ollamaInstalledModels: ['qwen3.5:2b'] }).selected, null);
  assert.equal(router.resolveRoute({ policy: local, ...t0, ollamaWarmModels: ['qwen3.5:2b'] }).selected.provider, 'ollama');
  assert.equal(isRoutePermittedByBillingPolicy(gpt, 'budget_cash_allowed'), false);
  assert.equal(isRoutePermittedByBillingPolicy(gpt, { billingPolicy: 'unrestricted' }, { billingPolicy: 'free_only', userPinned: true }), false);
});

test('an explicit failover ladder never grows a cash fallback, even in fast mode', () => {
  const router = new ModelRouter({ models: DEFAULT_CONNECTED_MODELS.filter(m => m.provider === 'openai') });
  const policy = { billingPolicy: 'budget_cash_allowed', failoverLadder: ['same_tier_subscription'] };
  for (const opts of [{}, t0]) {
    assert.equal(router.resolveRoute({ ...opts, policy }).selected, null);
    assert.equal(router.resolveRoute({ ...opts, policy: { ...policy, failoverLadder: ['pause_and_ask', 'budget_cash'] } }).selected, null);
    assert.equal(router.resolveRoute({ ...opts, policy: { ...policy, failoverLadder: ['budget_cash'] } }).selected.billingTier, 'cash_api');
  }
});

test('host effort objects use their IDs and preserve manual higher effort', () => {
  const efforts = ['off', 'low', 'high', 'max'].map(id => ({ id, name: id.toUpperCase(), description: 'host effort' }));
  assert.equal(matchSupportedEffort('off', efforts), 'off');
  assert.equal(matchSupportedEffort('max', efforts), 'max');
  assert.equal(matchSupportedEffort('xhigh', efforts), 'high');
  assert.equal(selectDynamicEffort('Audit this', glm, { supportedEfforts: efforts }), 'high');
});

test('CashGuard checks the run cap before reserving, while allowing exact cap and zero-cost routes', () => {
  const guard = new CashGuard();
  const params = {
    route: { ...gpt, provider: 'agent-hub:openai' }, policy: { billingPolicy: 'unrestricted' },
    inputTokens: 10_000, outputTokens: 0, botId: 'test',
  };
  const denied = reserveCashGuard(guard, { ...params, maxUsdPerRun: 0.079 });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'run_usd_cap_exceeded');
  assert.equal(denied.reservationId, null);
  assert.equal(guard.getDailyCashUsd(), 0);
  assert.equal(guard.getBotDailyCashUsd('test'), 0);
  const approved = reserveCashGuard(guard, { ...params, maxUsdPerRun: 0.08 });
  assert.equal(approved.allowed, true);
  assert.equal(guard.getDailyCashUsd(), 0.08);
  const botCap = reserveCashGuard(guard, { ...params, botHardCapDailyUsd: 0.15 });
  assert.equal(botCap.allowed, false);
  assert.equal(guard.getDailyCashUsd(), 0.08);
  settleCashGuard(guard, { reservationId: approved.reservationId, releaseOnly: true });
  assert.equal(guard.getDailyCashUsd(), 0);
  const free = reserveCashGuard(guard, { ...params, route: glm, maxUsdPerRun: 0 });
  assert.equal(free.allowed, true);
  settleCashGuard(guard, { reservationId: free.reservationId, releaseOnly: true });
  assert.equal(reserveCashGuard(null, params).allowed, false);
  assert.equal(reserveCashGuard(null, { route: glm }).allowed, true);
});

test('known empty Ollama inventory on the epoch clock is not mistaken for an unprobed service', async () => {
  let probes = 0;
  const router = new ModelRouter({
    clock: () => new Date(0),
    fetchImpl: async () => { probes++; return { ok: true, json: async () => ({ models: [] }) }; },
  });
  assert.equal((await router.probeOllama()).cached, false);
  assert.equal((await router.probeOllama()).cached, true);
  assert.equal(probes, 2);
  assert.equal(router.resolveRoute({ policy: { billingPolicy: 'free_only' } }).selected, null);
});

test('quota snapshots are consistent per decision and refresh on the next request', () => {
  let reads = 0;
  const models = DEFAULT_CONNECTED_MODELS.filter(m => m.provider === glm.provider);
  const router = new ModelRouter({
    models,
    quotaService: { getProviderQuota: () => (++reads === 1 ? { status: 'ok', remainingPercent: 0 } : null) },
  });
  assert.equal(router.resolveRoute().selected, null);
  assert.equal(reads, 1);
  assert.equal(router.resolveRoute().selected.provider, glm.provider);
  assert.equal(reads, 2);
  const governorOnly = new ModelRouter({
    models,
    quotaService: { getEffectiveRemainingPercent: route => route.model === glm.model ? 3 : 100 },
  });
  assert.equal(governorOnly.resolveRoute().selected, null);
  assert.equal(governorOnly.resolveRoute({ policy: { pinnedRoute: glm } }).selected, null);
});
