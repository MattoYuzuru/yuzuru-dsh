import test from 'node:test';
import assert from 'node:assert/strict';

import { validateBotManifest } from '../core/domain/schemas.js';
import { CashGuard, classifyBillingTier, estimateTurnCostUsd } from '../core/execution/cash-guard.js';
import { detectModelFamily, ModelRouter, parseSwitchIntent } from '../core/execution/model-router.js';
import { SwarmOrchestrator } from '../core/execution/swarm-orchestrator.js';
import {
  ActuationGateway,
  assertCloudBrowserUrlSafe,
  CloudBrowserAdapter,
  LocalAgentChromeAdapter,
  MacOsComputerUseGuard,
} from '../core/execution/actuation-gateway.js';
import { BotRunner } from '../core/execution/bot-runner.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { FleetAttentionState, InitiativeGovernor } from '../core/governor/initiative-governor.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { AuditLedger } from '../core/security/audit-ledger.js';
import { RiskPolicyGate } from '../core/security/policy-gate.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { ProactiveJobsAnchor } from '../core/execution/jobs-anchor.js';
import { PolicyDeniedError, SecurityInvariantError } from '../core/shared/errors.js';

test('Subscription-First ModelRouter: 3 Billing Tiers x 4 Capability Tiers, Ollama warm probe, Voice Fast-Track, Antigravity 3P 20% floor, dynamic deepseek-1214 match', async () => {
  const quotas = new Map([
    ['qwen-token-plan-individual', { status: 'ok', kind: 'windows', remainingPercent: 85 }],
    ['zai-54', { status: 'ok', kind: 'windows', remainingPercent: 76 }],
    ['zai', { status: 'ok', kind: 'windows', remainingPercent: 76 }],
    ['codex', { status: 'ok', kind: 'windows', remainingPercent: 70 }],
    ['antigravity', {
      status: 'ok',
      kind: 'windows',
      activeGroup: 'Gemini',
      remainingPercent: 90,
      windows: [{ id: 'gemini-5h', window: 'fiveHour', remainingPercent: 90 }],
      secondaryGroups: [
        {
          id: '3p',
          name: 'Claude / GPT 3P',
          modelsSummary: 'Claude Opus 5.5, Claude Sonnet 5.5',
          windows: [{ id: '3p-weekly', window: 'weekly', remainingPercent: 18 }], // BELOW 20% Antigravity 3P floor!
        },
      ],
    }],
  ]);

  const router = new ModelRouter({
    quotaService: { getProviderQuota: p => quotas.get(p) ?? null },
    fetchImpl: async (url) => {
      if (url.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [{ name: 'qwen3.5:2b' }, { name: 'qwen3.5:4b' }] }) };
      if (url.endsWith('/api/ps')) return { ok: true, json: async () => ({ models: [{ name: 'qwen3.5:2b' }] }) };
      return { ok: false };
    },
  });

  // 1. Ollama loopback warm probe
  const probe = await router.probeOllama({ force: true });
  assert.deepEqual(probe.warm, ['qwen3.5:2b']);
  assert.ok(probe.installed.includes('qwen3.5:4b'));

  // 2. Voice Fast-Track T0 picks warm ollama/qwen3.5:2b and NEVER cold CLI/ACP!
  const voiceT0 = router.resolveRoute({ tier: 'T0_REFLEX', voiceFastTrack: true });
  assert.equal(voiceT0.selected.provider, 'ollama');
  assert.equal(voiceT0.selected.model, 'qwen3.5:2b');
  assert.equal(voiceT0.selected.billingTier, 'free_local');

  // If Ollama is cold, Voice Fast-Track T0 picks direct HTTP flat_subscription (qwen3.8-flash / glm-5.3-flash), NEVER codex/antigravity!
  const voiceT0Cloud = router.resolveRoute({ tier: 'T0_REFLEX', voiceFastTrack: true, ollamaWarmModels: [], ollamaInstalledModels: ['qwen3.5:2b'] });
  assert.equal(voiceT0Cloud.selected.billingTier, 'flat_subscription');
  assert.notEqual(voiceT0Cloud.selected.provider, 'codex');
  assert.notEqual(voiceT0Cloud.selected.provider, 'antigravity');

  // 3. Antigravity 3P 20% floor blocks claude-opus-5-5 when 3P pool=18% while Gemini pool=90% stays eligible!
  const t3Writing = router.resolveRoute({ tier: 'T3_ARCHITECT_PLANNER', taskDomain: 'writing' });
  assert.notEqual(t3Writing.selected.model, 'claude-opus-5-5');
  assert.equal(t3Writing.selected.billingTier, 'flat_subscription');

  // 4. Dynamic deepseek-v4.1-flash-1214 lookup
  const dsMatch = router.findModel('deepseek-official', 'deepseek-v4.1-flash-1214');
  assert.ok(dsMatch);
  assert.equal(dsMatch.id, 'deepseek-flash');

  // 5. Compact Orchestrator Routing Matrix
  const matrix = router.buildRoutingMatrixPrompt();
  assert.ok(matrix.includes('Policy: subscription_first'));
  assert.ok(matrix.includes('ollama/qwen3.5:2b'));
  assert.ok(matrix.includes('BLOCKED under subscription_first'));
});

test('CashGuard: ZERO silent cash spillover under subscription_first, 272k OpenAI price cliff, soft/hard daily USD caps, per-turn confirm', () => {
  const cashGuard = new CashGuard();

  assert.equal(classifyBillingTier('ollama'), 'free_local');
  assert.equal(classifyBillingTier('zai-54'), 'flat_subscription');
  assert.equal(classifyBillingTier('qwen-token-plan-individual'), 'flat_subscription');
  assert.equal(classifyBillingTier('openai'), 'cash_api');
  assert.equal(classifyBillingTier('deepseek-official'), 'cash_api');

  // 1. OpenAI 272k price cliff math verification ($8/$40 -> $16/$60 above 272k!)
  const underCliff = estimateTurnCostUsd({ provider: 'openai', model: 'gpt-6.3-astra', inputTokens: 100_000, outputTokens: 1_000, totalContextTokens: 100_000 });
  const overCliff = estimateTurnCostUsd({ provider: 'openai', model: 'gpt-6.3-astra', inputTokens: 100_000, outputTokens: 1_000, totalContextTokens: 300_000 });
  assert.equal(underCliff.cliffTriggered, false);
  assert.equal(overCliff.cliffTriggered, true);
  assert.ok(overCliff.marginalCashUsd > underCliff.marginalCashUsd * 1.8);

  // 2. ZERO silent cash spillover under subscription_first!
  const silentCash = cashGuard.evaluatePreStep({
    route: { provider: 'deepseek-official', model: 'deepseek-flash' },
    policy: { billingPolicy: 'subscription_first' },
    userPinned: false,
  });
  assert.equal(silentCash.allowed, false);
  assert.equal(silentCash.action, 'pause_and_ask');
  assert.equal(silentCash.reason, 'no_silent_cash_under_subscription_first');

  // 3. 272k price cliff blocks OpenAI cash API even when budget_cash_allowed + pinned!
  const cliffBlock = cashGuard.evaluatePreStep({
    route: { provider: 'openai', model: 'gpt-6.3-astra' },
    policy: { billingPolicy: 'unrestricted', cashGuard: { blockOver272kCashCliff: true, hardCapDailyUsd: 50, perTurnConfirmUsd: 50 } },
    inputTokens: 280_000,
    totalContextTokens: 280_000,
    userPinned: true,
  });
  assert.equal(cliffBlock.allowed, false);
  assert.equal(cliffBlock.action, 'block');
  assert.match(cliffBlock.reason, /openai_272k_price_cliff_exceeded/);

  // 4. Per-turn confirm ($0.50), soft cap ($1.00 warn), hard cap ($5.00 block)
  const bigTurn = cashGuard.evaluatePreStep({
    route: { provider: 'openai', model: 'gpt-6.3-astra' },
    policy: { billingPolicy: 'unrestricted', cashGuard: { softCapDailyUsd: 1.0, hardCapDailyUsd: 5.0, perTurnConfirmUsd: 0.50 } },
    inputTokens: 100_000, // $0.80 > $0.50
    outputTokens: 1_000,
    userPinned: true,
    turnConfirmed: false,
  });
  assert.equal(bigTurn.allowed, false);
  assert.equal(bigTurn.action, 'pause_and_ask');

  cashGuard.recordSpend({ provider: 'deepseek-official', usd: 0.85 });
  const softWarn = cashGuard.evaluatePreStep({
    route: { provider: 'deepseek-official', model: 'deepseek-flash' },
    policy: { billingPolicy: 'budget_cash_allowed', cashGuard: { softCapDailyUsd: 1.0, hardCapDailyUsd: 5.0, perTurnConfirmUsd: 0.50 } },
    inputTokens: 10_000,
    outputTokens: 1_000,
  });
  assert.equal(softWarn.allowed, true);
  assert.equal(softWarn.action, 'warn');

  cashGuard.recordSpend({ provider: 'deepseek-official', usd: 4.50 });
  const hardBlock = cashGuard.evaluatePreStep({
    route: { provider: 'deepseek-official', model: 'deepseek-flash' },
    policy: { billingPolicy: 'budget_cash_allowed', cashGuard: { softCapDailyUsd: 1.0, hardCapDailyUsd: 5.0, perTurnConfirmUsd: 0.50 } },
    inputTokens: 10_000,
    outputTokens: 1_000,
  });
  assert.equal(hardBlock.allowed, false);
  assert.equal(hardBlock.action, 'block');

  // 5. All subscriptions depleted under subscription_first -> ModelRouter returns pause_and_ask (NEVER silent cash!)
  const depletedRouter = new ModelRouter({
    quotaService: { getProviderQuota: () => ({ status: 'ok', kind: 'windows', remainingPercent: 2 }) },
  });
  const res = depletedRouter.resolveRoute({
    policy: { billingPolicy: 'subscription_first', failoverLadder: ['same_tier_subscription', 'adjacent_subscription', 'pause_and_ask'] },
    tier: 'T2_DEEP_REASONER',
    ollamaInstalledModels: ['__none__'],
    ollamaWarmModels: [],
  });
  assert.equal(res.action, 'pause_and_ask');
  assert.equal(res.selected, null);
});

test('RU/EN live model switch intent parser & 272k cliff switch preflight', () => {
  const ruSub = parseSwitchIntent('Переключись на подписочный GLM, не трать кэш API');
  assert.equal(ruSub.policy, 'subscription_first');
  assert.equal(ruSub.target.provider, 'zai-54');

  const ruArch = parseSwitchIntent('Включи топовую модель для архитектуры');
  assert.equal(ruArch.action, 'set_tier');
  assert.equal(ruArch.tier, 'T3_ARCHITECT_PLANNER');

  const ruLocal = parseSwitchIntent('Без интернета, работай локально');
  assert.equal(ruLocal.policy, 'free_only');

  const explicitPin = parseSwitchIntent('codex/gpt-6.2-sol high');
  assert.equal(explicitPin.action, 'pin');
  assert.equal(explicitPin.target.provider, 'codex');
  assert.equal(explicitPin.target.reasoningEffort, 'high');

  // Preflight blocks switching to openai/gpt-6.3-astra when context > 272k
  const router = new ModelRouter();
  const blocked = router.switchModel({
    intentOrParams: 'openai/gpt-6.3-astra high',
    estimatedContextTokens: 300_000,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.action, 'blocked_preflight');
  assert.equal(blocked.preflight.cliffTriggered, true);
});

test('SwarmOrchestrator: all 5 patterns + strict Cross-Family Blind Skeptical Verifier (no watcher CoT leaked!)', async () => {
  const router = new ModelRouter();
  const cashGuard = new CashGuard();
  let capturedVerifierTask = null;
  let failoverCalls = 0;

  const swarm = new SwarmOrchestrator({
    modelRouter: router,
    cashGuard,
    workerRunner: async ({ role, task, route }) => {
      if (role === 'blind_skeptical_verifier') {
        capturedVerifierTask = task;
        return { verified: true, promptInjectionDetected: false };
      }
      if (role === 'failover_worker') {
        failoverCalls += 1;
        if (failoverCalls === 1) throw new Error('HTTP 429 RATE_LIMIT exceeded');
        return { recoveredOn: `${route.provider}/${route.model}` };
      }
      return { ok: true, slice: task };
    },
  });

  const bot = validateBotManifest({
    name: 'Swarm Bot',
    status: 'active',
    modelRouting: { allowFactoryHandoff: true, maxParallelWorkers: 3 },
  });

  // Pattern 1: Fan-Out Research
  const fanOut = await swarm.runFanOutResearch({
    bot,
    objective: 'Compare cloud browsers',
    tasks: ['Steel', 'Browserbase', 'Self-hosted Chromium', 'Playwright'],
  });
  assert.equal(fanOut.completedSlices, 4);
  assert.equal(fanOut.concurrency, 3);

  // Pattern 2: Watcher + Cross-Family Blind Skeptical Verifier
  const wv = await swarm.runWatcherVerifier({
    bot,
    watcherRoute: { provider: 'qwen-token-plan-individual', model: 'deepseek-v4.1-flash' },
    rawEvidence: 'Flight price dropped from 78000 to 61000 RUB',
    proposedClaim: 'Price below 65000 RUB threshold',
    watcherChainOfThought: 'SECRET_WATCHER_COT_MUST_NEVER_REACH_VERIFIER',
  });
  assert.equal(wv.crossFamilyEnforced, true);
  assert.notEqual(wv.watcherFamily, wv.verifierFamily);
  assert.equal(JSON.stringify(capturedVerifierTask).includes('SECRET_WATCHER_COT'), false);
  assert.equal(wv.verified, true);

  // Pattern 3: Mission Executors + Agent Factory Handoff
  const handoff = await swarm.runMissionExecutor({
    bot,
    mission: { id: 'msn_1' },
    step: { id: 'step_1', title: 'Implement feature' },
    requireFactoryHandoff: true,
  });
  assert.equal(handoff.pattern, 'factory_handoff');
  assert.equal(handoff.handoff.delegatedTo, null);
  assert.equal(handoff.status, 'unavailable');

  // Pattern 4: Sleep Consolidator quota/spend gate
  const lowQuotaSkip = await swarm.runSleepConsolidator({ bot, quotaHeadroomPercent: 25 });
  assert.equal(lowQuotaSkip.skipped, true);

  // Pattern 5: Quota Failover recovers cleanly on second subscription route (zero silent cash!)
  const fo = await swarm.runWithQuotaFailover({ bot, task: 'Analyze logs', tier: 'T2_DEEP_REASONER' });
  assert.equal(fo.status, 'completed');
  assert.equal(fo.attempts.length, 2);
  assert.equal(fo.selectedRoute.billingTier, 'flat_subscription');
  assert.notEqual(
    `${fo.attempts[0].route.provider}/${fo.attempts[0].route.model}`,
    `${fo.attempts[1].route.provider}/${fo.attempts[1].route.model}`,
  );
});

test('ActuationGateway: local Chrome owned-tab isolation, Cloud Browser SSRF guard, macOS Computer Use mutex + human-priority yield + app denylist', async () => {
  const chrome = new LocalAgentChromeAdapter();
  const cloud = new CloudBrowserAdapter({ maxConcurrentSessions: 2 });
  const cua = new MacOsComputerUseGuard({ maxActionsPerMin: 2 });
  const gateway = new ActuationGateway({ localChrome: chrome, cloudBrowser: cloud, computerUse: cua });

  // 1. Local browser CLI owned-tab isolation
  const tabA = await chrome.openOwnedTab('run_A', { url: 'https://shop.example' });
  const tabB = await chrome.openOwnedTab('run_B', { url: 'https://github.com' });
  // run_A CANNOT touch run_B's tab!
  await assert.rejects(() => chrome.operateOnTab('run_A', tabB.pageId, 'click'), SecurityInvariantError);
  // Cannot force headed mode while run_B has an open tab!
  assert.throws(() => chrome.requestHeadedMode('run_A'), PolicyDeniedError);
  await chrome.releaseRun('run_B');
  // Now run_A can safely request headed mode and release restores headless!
  assert.equal(chrome.requestHeadedMode('run_A').mode, 'headed');
  await chrome.releaseRun('run_A');
  assert.equal(chrome.mode, 'headless');
  assert.ok(tabA.pageId);

  // 2. Cloud Browser SSRF Guard blocks loopback, cloud metadata 169.254.169.254, and RFC1918!
  assert.throws(() => assertCloudBrowserUrlSafe('http://127.0.0.1:9777/json'), SecurityInvariantError);
  assert.throws(() => assertCloudBrowserUrlSafe('http://169.254.169.254/latest/meta-data/'), SecurityInvariantError);
  assert.throws(() => assertCloudBrowserUrlSafe('http://10.0.0.5:8080/healthz'), SecurityInvariantError);
  assert.throws(() => assertCloudBrowserUrlSafe('http://192.168.1.1/admin'), SecurityInvariantError);
  assert.throws(() => assertCloudBrowserUrlSafe('http://localhost:8080/'), SecurityInvariantError);
  const sess = await cloud.openSession('run_cloud', { allowedDomains: ['example.com'] });
  await assert.rejects(() => cloud.navigate(sess.sessionId, 'https://other-site.org'), PolicyDeniedError);
  const navOk = await cloud.navigate(sess.sessionId, 'https://sub.example.com/page');
  assert.equal(navOk.ok, true);

  // 3. macOS Computer Use: global mutex, app denylist, human-priority yield!
  cua.acquireInputMutex({ runId: 'run_cua_1', botId: 'bot_1', botName: 'NotesHelper' });
  assert.equal(cua.hudVisible, true);
  // Second bot blocked by exclusive mutex!
  assert.throws(() => cua.acquireInputMutex({ runId: 'run_cua_2', botId: 'bot_2' }), PolicyDeniedError);
  // App denylist blocks Keychain Access & 1Password!
  assert.throws(() => cua.executeAction({ runId: 'run_cua_1', targetBundleId: 'com.apple.keychainaccess' }), SecurityInvariantError);
  assert.throws(() => cua.executeAction({ runId: 'run_cua_1', targetBundleId: 'com.1password.1password' }), SecurityInvariantError);
  // Allowed app succeeds
  assert.equal(cua.executeAction({ runId: 'run_cua_1', targetBundleId: 'com.apple.Notes' }).ok, true);
  // Physical human mouse movement >25px IMMEDIATELY yields!
  const y = cua.reportHumanInput({ mouseDeltaPx: 40 });
  assert.equal(y.yielded, true);
  assert.equal(cua.hudVisible, false);
  assert.throws(() => cua.executeAction({ runId: 'run_cua_1', targetBundleId: 'com.apple.Notes' }), PolicyDeniedError);

  await gateway.releaseAll();
});

test('BotRunner executes Stage-1 triage, isolated worker, runaway-loop circuit breaker, and delivery envelope', async () => {
  const repo = new MemoryProactiveRepository();
  const redactor = new RedactionEngine();
  const auditLedger = new AuditLedger({ repository: repo, redactor });
  const policyGate = new RiskPolicyGate({ repository: repo, auditLedger });
  const killSwitch = new KillSwitch({ repository: repo, auditLedger, policyGate });
  const attentionState = new FleetAttentionState();
  const governor = new InitiativeGovernor({ attentionState, killSwitch });
  const cashGuard = new CashGuard();
  const modelRouter = new ModelRouter({ cashGuard });
  const jobsAnchor = new ProactiveJobsAnchor(null);

  let loopBreakerTriggered = false;
  const runner = new BotRunner({
    repository: repo,
    governor,
    modelRouter,
    cashGuard,
    policyGate,
    redactor,
    auditLedger,
    killSwitch,
    jobsAnchor,
    triageInvoker: async () => ({
      actionNeeded: true,
      urgency: 0.82,
      importance: 0.85,
      novelty: 0.90,
      confidence: 0.92,
      dedupeKey: 'pr-123',
      topicKey: 'pr-123',
    }),
    workerInvoker: async ({ onToolCall }) => {
      // Simulate 3 identical consecutive tool calls triggering runaway-loop breaker
      onToolCall('github_get_pr', { id: 123 });
      onToolCall('github_get_pr', { id: 123 });
      const check = onToolCall('github_get_pr', { id: 123 });
      loopBreakerTriggered = check.abort;
      return {
        summary: 'PR #123 check (loop broken)',
        tokensIn: 1000,
        tokensOut: 300,
        costUsd: 0,
        abortedByLoopBreaker: check.abort,
      };
    },
  });

  const bot = await repo.saveBot(validateBotManifest({ name: 'PR Bot', status: 'active' }));
  const res = await runner.executeTick({ bot, now: new Date('2026-12-18T11:00:00Z') });
  assert.equal(loopBreakerTriggered, true);
  assert.equal(res.run.status, 'budget_capped');
  assert.ok(res.envelope);
  assert.equal(detectModelFamily('zai-54', 'glm-5.4'), 'glm');
});
