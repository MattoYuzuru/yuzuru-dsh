import test from 'node:test';
import assert from 'node:assert/strict';
import { CashGuard } from '../core/execution/cash-guard.js';
import { ProactiveBotsHttpController } from '../core/transport/http-controller.js';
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

test('routing GET exposes only per-model effort IDs even when the host only lists model names', async () => {
  const expected = {
    'zai/glm-5.3': ['low', 'high', 'max'],
    'zai/glm-5.3-flash': ['low', 'high', 'max'],
    'zai/glm-5.3-highspeed': ['low', 'high', 'max'],
    'qwen-token-plan-individual/qwen3.8-flash': ['off', 'low', 'medium', 'high'],
    'qwen-token-plan-individual/qwen3.8-max': ['off', 'low', 'medium', 'high'],
    'deepseek-official/deepseek-flash': ['off', 'low', 'high', 'max'],
    'antigravity/gemini-helium': ['low', 'medium', 'high', 'xhigh'],
    'zai/unlisted-variant': [],
  };
  const keys = Object.keys(expected);
  const router = new ModelRouter({ ctx: { llm: {
    listProviders: () => [...new Set(keys.map(key => key.split('/')[0]))],
    listModels: p => keys.filter(key => key.startsWith(p + '/')).map(key => ({ id: key.split('/')[1] })),
  } } });
  assert.equal(router.findModel('zai', 'glm-5.3-highspeed'), null);
  assert.equal(router.findModel('antigravity', 'gemini-helium'), null);
  await router.refreshHostCatalog();
  const http = new ProactiveBotsHttpController({ modelRouter: router, cashGuard: router.cashGuard });
  const { routes } = await (await http.handleRouting({ method: 'GET' })).json();
  assert.deepEqual(Object.fromEntries(routes.map(r => [r.id, r.efforts])), expected);
  for (const { id, provider, model, efforts } of routes) {
    for (const reasoningEffort of efforts) {
      const pinnedRoute = { provider, model, reasoningEffort };
      const { selected } = router.resolveRoute({ policy: { pinnedRoute }, prompt: 'Deep research' });
      assert.equal(selected.reasoningEffort, reasoningEffort, id);
      assert.equal(selected.provider, provider);
      assert.equal(selected.model, model);
    }
  }
});

test('live effort metadata replaces stale defaults on refresh, including explicit off and empty choices', async () => {
  const pin = { provider: 'zai', model: 'glm-5.3', reasoningEffort: 'off' };
  let listed = { reasoningEfforts: ['off', 'low', 'low', 'max'] };
  const router = new ModelRouter({ ctx: { llm: {
    listProviders: () => [pin.provider],
    listModels: () => [{ id: pin.model, ...listed }, { id: 'custom', efforts: [{ id: 'high' }, { id: 'xhigh' }] }],
  } } });
  const resolve = effort => router.resolveRoute({
    policy: { pinnedRoute: effort ? { ...pin, reasoningEffort: effort } : pin }, prompt: 'Audit',
  }).selected.reasoningEffort;
  const [glmRoute, custom] = await router.refreshHostCatalog();
  assert.deepEqual(glmRoute.efforts, ['off', 'low', 'max']);
  assert.deepEqual(custom.efforts, ['high', 'xhigh']);
  assert.equal(selectDynamicEffort('Audit', glmRoute), 'low');
  glmRoute.efforts.length = 0;
  assert.equal(resolve(), 'off');
  assert.equal(resolve('auto'), 'low');
  listed = { reasoning: { efforts: [{ id: 'medium', name: 'Medium' }, { id: 'high' }] } };
  assert.deepEqual((await router.refreshHostCatalog())[0].efforts, ['medium', 'high']);
  assert.equal(resolve(), 'medium');
  assert.equal(resolve('auto'), 'high');
  assert.equal(pin.reasoningEffort, 'off');
  listed = { reasoning: { efforts: [] } };
  assert.deepEqual((await router.refreshHostCatalog())[0].efforts, []);
  assert.equal(resolve(), undefined);
  assert.equal(resolve('auto'), undefined);
});

test('prepareCall updates one listed route only and never modifies a custom catalog', () => {
  const router = new ModelRouter();
  const provider = 'zai', model = 'glm-5.3';
  const options = () => router.listRouteOptions().find(r => r.provider === provider && r.model === model).efforts;
  const choices = [{ id: 'off' }, { id: 'low' }];
  router.updateHostEfforts(provider, model, choices);
  choices[0].id = 'high';
  for (const absent of [null, undefined, 'none', [{}]]) router.updateHostEfforts(provider, model, absent);
  assert.deepEqual(options(), ['off', 'low']);
  assert.deepEqual(router.findModel(provider, 'glm-5.3-flash').efforts, ['low', 'high', 'max']);
  assert.equal(router.resolveRoute({ policy: { pinnedRoute: { provider, model, reasoningEffort: 'off' } } }).selected.reasoningEffort, 'off');
  router.updateHostEfforts(provider, 'glm-5.3-highspeed', ['off']);
  assert.equal(router.findModel(provider, 'glm-5.3-highspeed'), null);
  router.updateHostEfforts(provider, model, []);
  assert.deepEqual(options(), []);
  router.configure({ catalog: [{ provider, id: model, efforts: ['high'] }] });
  router.updateHostEfforts(provider, model, ['low']);
  assert.deepEqual(options(), ['high']);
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
