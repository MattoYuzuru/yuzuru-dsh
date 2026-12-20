import test from 'node:test';
import assert from 'node:assert/strict';
import { NodeExecutor, parseFencedJsonResult, presetForToolProfile } from '../core/execution/node-executor.js';
import { RunCostTracker, estimateRunProgressAndEta } from '../core/execution/cost-tracker.js';
import { ModelCatalogService, isQuotaHealthy } from '../core/catalog/model-catalog.js';
import {
  BENCHMARK_DIMENSIONS,
  TASK_DOMAINS,
  classifyTaskDomain,
  detectModelFamily,
  getModelBenchmarkProfile,
  scoreModelForRole,
} from '../core/catalog/model-benchmarks.js';
import {
  AMBITION_MODES,
  DEFAULT_SESSION_MODE,
  DEFAULT_SETTINGS,
  LIMIT_MODES,
  NODE_ROLES,
  NODE_TIERS,
  QUALITY_PRESETS,
  SETTINGS_SCHEMA_VERSION,
  defaultToolProfileForRole,
  migrateSettingsPayload,
  normalizeBenchmarkOverrides,
  normalizeModelRoute,
  normalizeNodeSpec,
  normalizeProviderQuotaLimits,
  normalizeSessionMode,
  normalizeSettings,
} from '../core/domain/schemas.js';
import { DomainFactoryRepository } from '../core/storage/domain-repository.js';

test('parseFencedJsonResult extracts factory-result and json fenced blocks cleanly', () => {
  const sample = [
    'Implemented changes cleanly.',
    '```factory-result',
    '{"status":"complete","summary":"Done","keyOutputs":["src/a.js"],"blockerReason":""}',
    '```',
  ].join('\n');
  const parsed = parseFencedJsonResult(sample);
  assert.equal(parsed.status, 'complete');
  assert.deepEqual(parsed.keyOutputs, ['src/a.js']);

  const bare = 'All set: {"verdict":"pass","digest":"abc","summary":"ok","findings":[]}';
  assert.equal(parseFencedJsonResult(bare).verdict, 'pass');
  assert.equal(parseFencedJsonResult('no json here'), null);
});

test('NodeExecutor dispatches native-spawn, external-cli (Codex/Claude/ACP), and external-subagent seamlessly', async () => {
  const activations = [];
  const mockCtx = {
    llm: {
      async prepareCall(cfg, _signal, selector) {
        const next = selector(cfg, {
          maxTokens: 65_536,
          reasoning: { defaultEffort: 'medium', efforts: [{ id: 'low' }, { id: 'high' }, { id: 'xhigh' }] },
        });
        return { config: next };
      },
    },
    subagents: {
      getProvider: name => ({ name, inheritsParentContext: false, capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true } }),
      resolveMaxDepth: () => 4,
      async startActivation(req) {
        activations.push(req);
        const childId = `child-${activations.length}`;
        if (req.provider === 'spawn' && req.outputSchema) {
          return {
            childId,
            result: Promise.resolve({ stopReason: 'completed', structured: { status: 'complete', summary: 'Native done' } }),
            dispose: async () => {},
          };
        }
        return {
          childId,
          result: Promise.resolve({
            stopReason: 'completed',
            output: 'Executed external CLI edits.\n```factory-result\n{"status":"complete","summary":"External CLI done","keyOutputs":["app.js"],"blockerReason":""}\n```',
          }),
          dispose: async () => {},
        };
      },
    },
    sessionQuery: {
      async observeSession() {
        return {
          projections: {
            values: {
              tokenUsage: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, cacheWriteTokens: 0 },
              yuzuruSessionCost: { knownUsd: 0.0125, totalUsd: 0.0125, perRoute: [] },
            },
          },
          [Symbol.dispose]() {},
        };
      },
    },
  };

  const executor = new NodeExecutor(mockCtx);
  const schema = { type: 'object', properties: { status: { type: 'string' } } };

  // 1. Native spawn route (uses outputSchema + factory-builder preset + dynamic maxTokens for xhigh)
  const nativeRes = await executor.invoke({
    parent: { id: 'root' },
    cwd: '/tmp',
    label: 'Native Builder',
    role: 'builder',
    toolProfile: 'workspace-write',
    route: { provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'xhigh', maxTokens: 'auto', transport: 'native-spawn' },
    prompt: 'Build feature',
    outputSchema: schema,
  });
  assert.equal(nativeRes.ok, true);
  assert.equal(nativeRes.structured.summary, 'Native done');
  assert.equal(nativeRes.costUsd, 0.0125);
  assert.equal(activations[0].agentPreset, 'factory-builder');
  assert.equal(activations[0].agentOptions.reasoningEffort, 'xhigh');
  assert.equal(activations[0].agentOptions.maxTokens, 65_536);
  assert.ok(activations[0].outputSchema);

  // 2. External CLI route (uses factory-external preset, NO outputSchema, parses fenced factory-result!)
  const extCliRes = await executor.invoke({
    parent: { id: 'root' },
    cwd: '/tmp',
    label: 'Codex Builder',
    role: 'builder',
    toolProfile: 'workspace-write',
    route: { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh', maxTokens: 'auto', transport: 'external-cli' },
    prompt: 'Build via Codex',
    outputSchema: schema,
  });
  assert.equal(extCliRes.ok, true);
  assert.equal(extCliRes.structured.summary, 'External CLI done');
  assert.equal(activations[1].agentPreset, 'factory-external');
  assert.equal(activations[1].outputSchema, undefined);
  assert.equal(activations[1].agentOptions.provider, 'codex');
  assert.equal(activations[1].agentOptions.reasoningEffort, 'xhigh');

  // 3. External subagent-only route
  const extSubRes = await executor.invoke({
    parent: { id: 'root' },
    cwd: '/tmp',
    label: 'Antigravity Researcher',
    role: 'researcher',
    toolProfile: 'research',
    route: { provider: 'hub-antigravity', model: 'gemini-4', transport: 'external-subagent' },
    prompt: 'Research topic',
    outputSchema: schema,
  });
  assert.equal(extSubRes.ok, true);
  assert.equal(activations[2].provider, 'hub-antigravity');
  assert.equal(presetForToolProfile('read-only'), 'factory-readonly');
});

test('RunCostTracker aggregates USD, tokens, cache hit ratio, role/route breakdowns, and budget thresholds', () => {
  const tracker = new RunCostTracker({ limitMode: 'api-usd', budgetUsd: 1.0, maxTokens: 100_000 });
  tracker.record({
    nodeId: 'b1',
    role: 'builder',
    route: { provider: 'codex', model: 'gpt-6.2', reasoningEffort: 'xhigh' },
    childSessionId: 'c1',
    usage: { uncachedInputTokens: 2000, cacheReadTokens: 8000, cacheWriteTokens: 0, outputTokens: 1000 },
    costUsd: 0.4,
    costComplete: true,
    durationMs: 4200,
  });
  let snap = tracker.record({
    nodeId: 'b1',
    role: 'critic',
    route: { provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'high' },
    childSessionId: 'c2',
    usage: { uncachedInputTokens: 1000, cacheReadTokens: 4000, cacheWriteTokens: 0, outputTokens: 500 },
    costUsd: 0.4,
    costComplete: true,
    durationMs: 2100,
    rejected: true,
  });
  assert.equal(snap.totalUsd, 0.8);
  assert.equal(snap.cacheHitRatio, 0.8); // 12000 / 15000
  assert.equal(snap.budgetStatus.state, 'warning'); // 80% >= 75%
  assert.equal(snap.byNode.b1.rejects, 1);

  snap = tracker.record({
    nodeId: 'b2',
    role: 'integrator',
    route: { provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'high' },
    childSessionId: 'c3',
    usage: { uncachedInputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500 },
    costUsd: 0.25,
    costComplete: true,
    durationMs: 1000,
  });
  assert.equal(snap.budgetStatus.state, 'exceeded');
  assert.equal(snap.budgetStatus.reason, 'usd-budget');
});

test('ModelCatalogService reads live localModelQuota, annotates prompt catalog, avoids low-quota providers in Auto, and respects explicit pins', async () => {
  const mockCtx = {
    llm: {
      listProviders: () => [
        { id: 'codex', name: 'OpenAI Codex' },
        { id: 'antigravity', name: 'Google Antigravity' },
        { id: 'zai-54', name: 'Z.AI GLM-5.4' },
      ],
      listModels: async (provId) => {
        if (provId === 'codex') return [{ id: 'gpt-6.2', name: 'GPT-6.2', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] }];
        if (provId === 'antigravity') return [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoningEfforts: ['low', 'high', 'xhigh'] }];
        return [{ id: 'glm-5.4', name: 'GLM-5.4', reasoningEfforts: ['low', 'high', 'max'] }];
      },
      resolveModelInfo: async () => null,
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'codex', model: 'gpt-6.2' }),
    },
    localModelQuota: {
      getOverview: () => ({
        available: true,
        providers: [
          { id: 'codex', name: 'OpenAI Codex', status: 'ok', remainingPercent: 6, tone: 'critical' },
          { id: 'antigravity', name: 'Google Antigravity', status: 'ok', remainingPercent: 84, tone: 'ok' },
          { id: 'zai-54', name: 'Z.AI GLM-5.4', status: 'ok', remainingPercent: 52, tone: 'ok' },
        ],
      }),
      getProviderQuota: (provId) => {
        if (provId === 'codex') return { id: 'codex', name: 'OpenAI Codex', status: 'ok', remainingPercent: 6, tone: 'critical' };
        if (provId === 'antigravity') return { id: 'antigravity', name: 'Google Antigravity', status: 'ok', remainingPercent: 84, tone: 'ok' };
        if (provId === 'zai-54') return { id: 'zai-54', name: 'Z.AI GLM-5.4', status: 'ok', remainingPercent: 52, tone: 'ok' };
        return null;
      },
    },
    get(k) { return this[k]; },
  };

  const catalogSvc = new ModelCatalogService(mockCtx);
  const catalog = await catalogSvc.listCatalog();
  assert.equal(catalog.quotaConnected, true);
  assert.equal(catalog.quotaProviders.length, 3);

  const summary = catalogSvc.summarizeForPrompt(catalog, { quotaAware: true, quotaGuardPercent: 15 });
  assert.match(summary, /quota=6% left — LOW QUOTA/);
  assert.match(summary, /quota=84% left/);

  // Auto routing skips depleted default (`codex` at 6% < 15%) and selects healthiest provider (`antigravity` at 84%)
  const autoBuilder = catalogSvc.resolveRouteForRole({
    role: 'builder',
    catalog,
    qualityPreset: 'balanced',
    quotaAware: true,
    quotaGuardPercent: 15,
  });
  assert.equal(autoBuilder.provider, 'antigravity');
  assert.equal(autoBuilder.model, 'gemini-4-neon');

  // Cross-model blind critic skips BOTH worker (`antigravity`) AND low-quota (`codex`) -> picks `zai-54` (52%)
  const autoCritic = catalogSvc.resolveRouteForRole({
    role: 'critic',
    catalog,
    qualityPreset: 'balanced',
    excludeRoute: autoBuilder,
    quotaAware: true,
    quotaGuardPercent: 15,
  });
  assert.equal(autoCritic.provider, 'zai-54');
  assert.equal(autoCritic.model, 'glm-5.4');

  // Explicit user pin STILL wins even when quota is low
  const pinned = catalogSvc.resolveRouteForRole({
    role: 'builder',
    catalog,
    explicitRoute: { provider: 'codex', model: 'gpt-6.2', reasoningEffort: 'xhigh' },
    qualityPreset: 'balanced',
    quotaAware: true,
    quotaGuardPercent: 15,
  });
  assert.equal(pinned.provider, 'codex');
  assert.equal(pinned.model, 'gpt-6.2');
  assert.equal(pinned.reasoningEffort, 'xhigh');
  assert.equal(pinned.selectionReason, 'Pinned by user');
});

test('classifyTaskDomain handles Russian & English prompts across coding, research, analysis, writing, and hybrid with normalized weights', () => {
  const sumWeights = (w) => Object.values(w).reduce((a, b) => a + b, 0);

  assert.deepEqual([...TASK_DOMAINS], ['coding', 'research', 'analysis', 'writing', 'hybrid']);
  assert.deepEqual([...BENCHMARK_DIMENSIONS], ['coding', 'research', 'reasoning', 'review', 'writing', 'speed']);

  const ruResearch = classifyTaskDomain(
    'Проведи исследование и факт-чек 50 постов из Telegram канала, сравни методологию и собери бенчмарки с источниками',
    { isGitRepo: false },
  );
  assert.equal(ruResearch.primary, 'research');
  assert.equal(ruResearch.isHybrid, false);
  assert.ok(ruResearch.weights.research >= 0.25);
  assert.ok(Math.abs(sumWeights(ruResearch.weights) - 1) < 1e-6);

  const enCoding = classifyTaskDomain(
    'Refactor authentication service API, fix race condition bug in database migration, and add unit tests',
    { isGitRepo: true },
  );
  assert.equal(enCoding.primary, 'coding');
  assert.equal(enCoding.isHybrid, false);
  assert.ok(enCoding.weights.coding >= 0.30);
  assert.ok(Math.abs(sumWeights(enCoding.weights) - 1) < 1e-6);

  const hybridTask = classifyTaskDomain(
    'Создай плагин и CLI-скилл с юнит-тестами, а также проведи исследование и бенчмарк моделей по источникам и метрикам',
    { isGitRepo: true },
  );
  assert.equal(hybridTask.primary, 'hybrid');
  assert.equal(hybridTask.isHybrid, true);
  assert.ok(Math.abs(sumWeights(hybridTask.weights) - 1) < 1e-6);

  const writingTask = classifyTaskDomain(
    'Write an editorial specification, product proposal, and executive whitepaper report',
    { isGitRepo: false },
  );
  assert.equal(writingTask.primary, 'writing');
  assert.ok(writingTask.weights.writing >= 0.30);
  assert.ok(Math.abs(sumWeights(writingTask.weights) - 1) < 1e-6);

  const analysisTask = classifyTaskDomain(
    'Проанализируй статистику, паттерны и метрики скоринга, сделай диагностику и оценку гипотез',
    { isGitRepo: false },
  );
  assert.equal(analysisTask.primary, 'analysis');
  assert.ok(analysisTask.weights.reasoning >= 0.25);
  assert.ok(Math.abs(sumWeights(analysisTask.weights) - 1) < 1e-6);
});

test('detectModelFamily & getModelBenchmarkProfile resolve canonical vendor lineages, Neon/Argon/Carbon tiers, fallback inference, and user overrides', () => {
  // Canonical vendor lineages prevent same-vendor cross-family bonuses
  assert.equal(detectModelFamily('antigravity', 'gemini-pro-orchestrator-neon'), 'gemini');
  assert.equal(detectModelFamily('antigravity', 'gemini-pro-orchestrator'), 'gemini');
  assert.equal(detectModelFamily('antigravity', 'gemini-4-neon'), 'gemini');
  assert.equal(detectModelFamily('antigravity', 'claude-opus-5-5'), 'claude');
  assert.equal(detectModelFamily('codex', 'gpt-6.2-sol'), 'gpt');
  assert.equal(detectModelFamily('codex', 'gpt-5.4-codex'), 'gpt');
  assert.equal(detectModelFamily('openai', 'o3'), 'gpt');
  assert.equal(detectModelFamily('zai-54', 'glm-5.4'), 'glm');
  assert.equal(detectModelFamily('qwen', 'qwen4-max'), 'qwen');
  assert.equal(detectModelFamily('qwen', 'qwen3.8-flash'), 'qwen');
  assert.equal(detectModelFamily('deepseek', 'deepseek-reasoner'), 'deepseek');

  // Split curated profiles: Neon (flagship) > Argon (strong) > bare Carbon (fast-strong)
  const orchNeon = getModelBenchmarkProfile({ provider: 'antigravity', id: 'gemini-pro-orchestrator-neon' });
  const orchArgon = getModelBenchmarkProfile({ provider: 'antigravity', id: 'gemini-pro-orchestrator-argon' });
  const orchCarbon = getModelBenchmarkProfile({ provider: 'antigravity', id: 'gemini-pro-orchestrator' });
  const gemNeon = getModelBenchmarkProfile({ provider: 'antigravity', id: 'gemini-4-neon' });

  assert.equal(orchNeon.tier, 'flagship');
  assert.equal(orchNeon.reasoning, 98);
  assert.equal(orchNeon.research, 96);
  assert.equal(orchNeon.coding, 93);
  assert.equal(orchNeon.source, 'curated');

  assert.equal(orchArgon.tier, 'strong');
  assert.equal(orchArgon.reasoning, 91);

  assert.equal(orchCarbon.tier, 'strong');
  assert.equal(orchCarbon.reasoning, 84);
  assert.ok(orchCarbon.overall < gemNeon.overall);
  assert.ok(orchCarbon.overall < orchNeon.overall);

  const flash = getModelBenchmarkProfile({ provider: 'qwen', id: 'qwen3.8-flash' });
  assert.equal(flash.tier, 'fast');
  assert.equal(flash.speed, 96);

  // Unknown Gemini model must NOT falsely match `*mini*` (substring inside "gemini")!
  const unknownGem = getModelBenchmarkProfile({
    provider: 'custom',
    id: 'gemini-next-pro',
    contextWindow: 1_000_000,
    efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }],
  });
  assert.equal(unknownGem.source, 'inferred');
  assert.notEqual(unknownGem.tier, 'fast');
  assert.ok(unknownGem.reasoning >= 85);

  // Overrides: composite `provider/model` overrides bare `model`
  const overridden = getModelBenchmarkProfile(
    { provider: 'zai-54', id: 'glm-5.4' },
    {
      'glm-5.4': { coding: 94 },
      'zai-54/glm-5.4': { coding: 99, tier: 'flagship' },
    },
  );
  assert.equal(overridden.source, 'override');
  assert.equal(overridden.coding, 99);
  assert.equal(overridden.tier, 'flagship');
});

test('Quality-first scoring ensures flagship at 55% beats fast at 100%, enforces true cross-family critic, and handles quota windows & balance depletion', async () => {
  const mockCtx = {
    loader: {
      entries: () => [
        {
          options: {
            id: 'agent-hub',
            name: '@local/dsh-agent-hub',
            config: {
              providers: [
                { id: 'hidden-cli', displayName: 'Hidden CLI', driver: 'cli-exec', enabled: true, roles: { orchestrator: false, subagent: true }, defaultModel: 'custom-agent' },
              ],
            },
          },
        },
      ],
    },
    subagents: {
      getProvider: name => (name === 'agent-hub:hidden-cli' ? { name } : null),
    },
    llm: {
      listProviders: () => [
        { id: 'antigravity', name: 'Google Antigravity' },
        { id: 'qwen', name: 'Qwen Token Plan' },
        { id: 'deepseek', name: 'DeepSeek API' },
      ],
      listModels: async (provId) => {
        if (provId === 'antigravity') {
          return [
            { id: 'gemini-pro-orchestrator-neon', name: 'Gemini Pro Orchestrator' },
            { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ];
        }
        if (provId === 'qwen') {
          return [{ id: 'qwen3.8-flash', name: 'Qwen 3.8 Flash' }];
        }
        return [{ id: 'deepseek-reasoner', name: 'DeepSeek R1' }];
      },
      resolveModelInfo: async (_prov, modelId) => ({
        contextWindow: 200_000,
        maxTokens: 65_536,
        reasoning: { defaultEffort: 'high', efforts: [{ id: 'low' }, { id: 'high' }, { id: 'xhigh' }] },
        id: modelId,
      }),
    },
    localModelQuota: {
      getOverview: () => ({ available: true, providers: [] }),
      getProviderQuota: (provId, modelId) => {
        if (provId === 'antigravity') {
          const isClaude = String(modelId ?? '').includes('claude');
          return {
            id: 'antigravity',
            status: 'ok',
            kind: 'windows',
            remainingPercent: isClaude ? 70 : 55,
            tone: 'ok',
            windows: [
              { id: '5h', window: 'fiveHour', remainingPercent: isClaude ? 70 : 55, usedPercent: isClaude ? 30 : 45, nextResetTime: null, unitKind: 'percent' },
              { id: 'wk', window: 'weekly', remainingPercent: isClaude ? 90 : 88, usedPercent: isClaude ? 10 : 12, nextResetTime: null, unitKind: 'percent' },
            ],
          };
        }
        if (provId === 'qwen') {
          return {
            id: 'qwen',
            status: 'ok',
            kind: 'windows',
            remainingPercent: 100,
            tone: 'ok',
            windows: [{ id: 'm', window: 'monthly', remainingPercent: 100, usedPercent: 0, nextResetTime: null, unitKind: 'percent' }],
          };
        }
        if (provId === 'deepseek') {
          return {
            id: 'deepseek',
            status: 'ok',
            kind: 'balance',
            remainingPercent: null,
            tone: 'critical',
            balanceText: '$0.00',
            balance: { available: false, currency: 'USD', total: 0, formatted: '$0.00' },
          };
        }
        return null;
      },
    },
    get(k) { return this[k]; },
  };

  const svc = new ModelCatalogService(mockCtx);
  const catalog = await svc.listCatalog();

  // Subagent-only provider uses fixed `agent-hub:<id>` naming
  assert.ok(catalog.providers.some(p => p.id === 'agent-hub:hidden-cli'));

  // Every model enriched with benchmarks & canonical vendor lineage
  const neon = catalog.models.find(m => m.id === 'gemini-4-neon');
  assert.equal(neon.family, 'gemini');
  assert.equal(neon.benchmarks.research, 96);

  // Depleted balance provider fails isQuotaHealthy
  const ds = catalog.models.find(m => m.id === 'deepseek-reasoner');
  assert.equal(isQuotaHealthy(ds, 15), false);

  // Window-specific custom quota limit respected by isQuotaHealthy
  assert.equal(isQuotaHealthy(neon, 15, { antigravity: { maxDeltaPercent: 50, window: 'fiveHour', minRemainingPercent: 60 } }), false);
  assert.equal(isQuotaHealthy(neon, 15, { antigravity: { maxDeltaPercent: 50, window: 'weekly', minRemainingPercent: 60 } }), true);
  assert.equal(isQuotaHealthy(neon, 15, { antigravity: { maxDeltaPercent: 0, window: 'weekly', minRemainingPercent: 10 } }), false);

  // Flagship at 55% beats fast `qwen3.8-flash` at 100% for researcher role!
  const researchRoute = svc.resolveRouteForRole({
    role: 'researcher',
    catalog,
    objective: 'Research Telegram analytics and verify claims with citations',
    qualityPreset: 'balanced',
    quotaAware: true,
  });
  assert.equal(researchRoute.model, 'gemini-4-neon');
  assert.match(researchRoute.selectionReason, /Research 96/);

  // Orchestrator specialist wins orchestrator role
  const orchRoute = svc.resolveRouteForRole({
    role: 'orchestrator',
    catalog,
    qualityPreset: 'balanced',
  });
  assert.equal(orchRoute.model, 'gemini-pro-orchestrator-neon');

  // Critic with worker=`gemini-4-neon` picks cross-family `claude-opus-5-5` (NOT same-family `gemini-4-hydrogen`, NOT weak `qwen3.8-flash`, NOT depleted `deepseek-reasoner`)!
  const criticRoute = svc.resolveRouteForRole({
    role: 'critic',
    catalog,
    excludeRoute: { provider: 'antigravity', model: 'gemini-4-neon' },
    qualityPreset: 'balanced',
    quotaAware: true,
  });
  assert.equal(criticRoute.model, 'claude-opus-5-5');
  assert.match(criticRoute.selectionReason, /cross-family/);

  // Even when ONLY `gemini-4-neon` and `qwen3.8-flash` are candidates, weak fast model NEVER beats flagship as critic in balanced/max!
  const twoModelCatalog = {
    ...catalog,
    models: catalog.models.filter(m => m.id === 'gemini-4-neon' || m.id === 'qwen3.8-flash'),
  };
  const criticNoDowngrade = svc.resolveRouteForRole({
    role: 'critic',
    catalog: twoModelCatalog,
    excludeRoute: { provider: 'antigravity', model: 'gemini-4-neon' },
    qualityPreset: 'balanced',
  });
  assert.equal(criticNoDowngrade.model, 'gemini-4-neon');

  // Unknown/idle quota receives neutral +0 (no fake 75% boost over healthy 60% model)
  const knownScore = scoreModelForRole({
    modelEntry: { provider: 'a', id: 'gemini-4-neon', quota: { status: 'ok', remainingPercent: 60 } },
    role: 'builder',
  });
  const unknownScore = scoreModelForRole({
    modelEntry: { provider: 'b', id: 'gemini-4-neon', quota: { status: 'idle', remainingPercent: null } },
    role: 'builder',
  });
  assert.ok(knownScore.score > unknownScore.score);

  // Prompt summary contains benchmark scores and live windows
  const promptSummary = svc.summarizeForPrompt(catalog, { quotaAware: true, quotaGuardPercent: 15 });
  assert.match(promptSummary, /code=96\/research=96\/reason=97\/review=95/);
  assert.match(promptSummary, /5h:55%, weekly:88%/);
  assert.match(promptSummary, /balance=\$0\.00 — DEPLETED/);
});

test('schemas V2: LIMIT_MODES, providerQuotaLimits, benchmarkOverrides, and session zero-value preservation', () => {
  assert.deepEqual([...LIMIT_MODES], ['none', 'quota', 'api-usd']);
  assert.equal(DEFAULT_SETTINGS.defaultLimitMode, 'none');
  assert.equal(DEFAULT_SETTINGS.defaultMaxTokens, 0);
  assert.equal(DEFAULT_SESSION_MODE.limitMode, null);

  const limits = normalizeProviderQuotaLimits({
    antigravity: { maxDeltaPercent: 25, window: 'fiveHour', minRemainingPercent: 15 },
    codex: { maxDeltaPercent: 0, window: 'invalid-window', minRemainingPercent: 999 },
    zai: {},
  });
  assert.deepEqual(limits.antigravity, { maxDeltaPercent: 25, window: 'fiveHour', minRemainingPercent: 15 });
  assert.deepEqual(limits.codex, { maxDeltaPercent: 0, window: 'weekly', minRemainingPercent: 80 });
  assert.deepEqual(limits.zai, { maxDeltaPercent: 100, window: 'weekly', minRemainingPercent: 10 });

  const overrides = normalizeBenchmarkOverrides({
    'glm-5.4': { coding: 95, reasoning: 120, tier: 'flagship' },
    empty: {},
  });
  assert.deepEqual(overrides, { 'glm-5.4': { coding: 95, reasoning: 100, tier: 'flagship' } });

  const settings = normalizeSettings({
    defaultLimitMode: 'quota',
    defaultMaxTokens: 0,
    providerQuotaLimits: { antigravity: { maxDeltaPercent: 20 } },
    benchmarkOverrides: { 'glm-5.4': { coding: 95 } },
  });
  assert.equal(settings.defaultLimitMode, 'quota');
  assert.equal(settings.defaultMaxTokens, 0);
  assert.equal(settings.providerQuotaLimits.antigravity.maxDeltaPercent, 20);
  assert.equal(settings.benchmarkOverrides['glm-5.4'].coding, 95);

  // CRITICAL FIX: session mode preserves explicit 0 for budgetUsd and maxTokens (does NOT coerce to null!)
  const modeWithZeros = normalizeSessionMode({
    limitMode: 'quota',
    budgetUsd: 0,
    maxTokens: 0,
    providerQuotaLimits: { codex: { maxDeltaPercent: 15, window: 'weekly', minRemainingPercent: 10 } },
  });
  assert.equal(modeWithZeros.limitMode, 'quota');
  assert.strictEqual(modeWithZeros.budgetUsd, 0);
  assert.strictEqual(modeWithZeros.maxTokens, 0);
  assert.equal(modeWithZeros.providerQuotaLimits.codex.maxDeltaPercent, 15);

  const modeNulls = normalizeSessionMode({ budgetUsd: '', maxTokens: null, limitMode: 'bogus' });
  assert.strictEqual(modeNulls.budgetUsd, null);
  assert.strictEqual(modeNulls.maxTokens, null);
  assert.strictEqual(modeNulls.limitMode, null);
  assert.strictEqual(modeNulls.providerQuotaLimits, null);

  const route = normalizeModelRoute({ provider: 'codex', model: 'gpt-6.2-sol', selectionReason: 'Coding 97 · Reasoning 96' });
  assert.equal(route.selectionReason, 'Coding 97 · Reasoning 96');

  // Regression P1 #7: empty-string provider/model preserves fallback route, and `auto` transport preserves concrete fallback transport when unchanged
  const fallbackRoute = {
    provider: 'codex',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    maxTokens: 16_384,
    transport: 'external-cli',
  };
  const effortOnlyPatch = normalizeModelRoute(
    { provider: '', model: '   ', reasoningEffort: 'xhigh', transport: 'auto' },
    fallbackRoute,
  );
  assert.equal(effortOnlyPatch.provider, 'codex');
  assert.equal(effortOnlyPatch.model, 'gpt-6.2-sol');
  assert.equal(effortOnlyPatch.reasoningEffort, 'xhigh');
  assert.equal(effortOnlyPatch.transport, 'external-cli');

  // When switching to a different provider/model with transport='auto', do NOT carry stale fallback transport
  const swappedProvider = normalizeModelRoute(
    { provider: 'zai-54', model: 'glm-5.4', transport: 'auto' },
    fallbackRoute,
  );
  assert.equal(swappedProvider.provider, 'zai-54');
  assert.equal(swappedProvider.model, 'glm-5.4');
  assert.equal(swappedProvider.transport, 'auto');
});

test('RunCostTracker V2 enforces limitMode none/quota/api-usd, tracks quota deltas from baseline, and supports live updateLimits', () => {
  // 1. limitMode='none' is truly unlimited: ignores BOTH budgetUsd AND maxTokens while passively recording usage
  const noneTracker = new RunCostTracker({ limitMode: 'none', budgetUsd: 0.1, maxTokens: 5_000 });
  noneTracker.record({
    nodeId: 'n1',
    role: 'builder',
    route: { provider: 'codex', model: 'gpt-6.2-sol' },
    usage: { uncachedInputTokens: 7000, outputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    costUsd: 50.0,
  });
  assert.deepEqual(noneTracker.budgetStatus(), {
    state: 'ok',
    ratio: 0,
    reason: null,
    mode: 'none',
    exceededProviders: [],
  });
  assert.equal(noneTracker.snapshot().totalUsd, 50);
  assert.equal(noneTracker.snapshot().buckets.totalTokens, 9000);

  // 2. limitMode='quota' captures baseline and enforces maxDeltaPercent & minRemainingPercent
  const initialQuota = {
    available: true,
    providers: [
      {
        id: 'antigravity',
        name: 'Google Antigravity',
        adapter: 'antigravity',
        cacheKey: 'antigravity:local',
        aliases: ['antigravity'],
        activeGroup: 'Gemini Models',
        kind: 'windows',
        status: 'ok',
        remainingPercent: 80,
        tone: 'ok',
        windows: [
          { id: '5h', window: 'fiveHour', remainingPercent: 80, usedPercent: 20, nextResetTime: 1700000000000, unitKind: 'percent' },
          { id: 'wk', window: 'weekly', remainingPercent: 90, usedPercent: 10, nextResetTime: 1700500000000, unitKind: 'percent' },
        ],
        secondaryGroups: [],
      },
      {
        id: 'codex',
        name: 'OpenAI Codex',
        adapter: 'codex',
        cacheKey: 'codex:account-1',
        aliases: ['codex', 'openai-codex'],
        activeGroup: null,
        kind: 'windows',
        status: 'ok',
        remainingPercent: 50,
        tone: 'ok',
        windows: [{ id: 'wk', window: 'weekly', remainingPercent: 50, usedPercent: 50, nextResetTime: null, unitKind: 'percent' }],
        secondaryGroups: [],
      },
    ],
  };

  const quotaTracker = new RunCostTracker({
    limitMode: 'quota',
    providerQuotaLimits: {
      antigravity: { maxDeltaPercent: 20, window: 'weekly', minRemainingPercent: 15 },
    },
    initialQuotaOverview: initialQuota,
  });

  let snap = quotaTracker.snapshot();
  assert.equal(snap.limitMode, 'quota');
  assert.equal(snap.quotaUsage.antigravity.baselinePercent, 90);
  assert.equal(snap.quotaUsage.antigravity.deltaPercent, 0);
  assert.equal(snap.quotaUsage.antigravity.activeGroup, 'Gemini Models');
  assert.equal(snap.quotaUsage.antigravity.cacheKey, 'antigravity:local');
  assert.equal(snap.budgetStatus.state, 'ok');

  // Consume 16% weekly quota on antigravity (16 / 20 = 80% >= 75% -> warning!)
  snap = quotaTracker.updateQuotaSnapshot({
    providers: [
      {
        ...initialQuota.providers[0],
        windows: [
          { id: '5h', window: 'fiveHour', remainingPercent: 60, usedPercent: 40, nextResetTime: 1700000000000, unitKind: 'percent' },
          { id: 'wk', window: 'weekly', remainingPercent: 74, usedPercent: 26, nextResetTime: 1700500000000, unitKind: 'percent' },
        ],
      },
      initialQuota.providers[1],
    ],
  });
  assert.equal(snap.quotaUsage.antigravity.deltaPercent, 16);
  assert.equal(snap.quotaUsage.antigravity.status, 'warning');
  assert.equal(snap.budgetStatus.state, 'warning');
  assert.equal(snap.budgetStatus.reason, 'quota-limit');

  // Consume 21% weekly quota (>= 20% maxDeltaPercent -> exceeded!)
  snap = quotaTracker.updateQuotaSnapshot({
    providers: [
      {
        ...initialQuota.providers[0],
        windows: [
          { id: '5h', window: 'fiveHour', remainingPercent: 50, usedPercent: 50, nextResetTime: 1700000000000, unitKind: 'percent' },
          { id: 'wk', window: 'weekly', remainingPercent: 69, usedPercent: 31, nextResetTime: 1700500000000, unitKind: 'percent' },
        ],
      },
      initialQuota.providers[1],
    ],
  });
  assert.equal(snap.quotaUsage.antigravity.status, 'exceeded');
  assert.equal(snap.budgetStatus.state, 'exceeded');
  assert.deepEqual(snap.budgetStatus.exceededProviders, ['antigravity']);

  // Live edit limits relaxes cap -> returns to ok immediately!
  snap = quotaTracker.updateLimits({
    providerQuotaLimits: {
      antigravity: { maxDeltaPercent: 40, window: 'weekly', minRemainingPercent: 15 },
    },
  });
  assert.equal(snap.budgetStatus.state, 'ok');
  assert.deepEqual(snap.budgetStatus.exceededProviders, []);
});

test('Regression P1 #4 & P2: sibling alias limits, immediate maxDeltaPercent=0 block, multi-pool secondaryGroups tracking, and initialTelemetry hydration', () => {
  const overviewStart = {
    available: true,
    providers: [
      {
        id: 'zai',
        name: 'Z.AI GLM',
        adapter: 'zai',
        cacheKey: 'zai:https://api.z.ai:ZAI_API_KEY',
        aliases: ['zai', 'zai-54'],
        activeGroup: null,
        kind: 'windows',
        status: 'ok',
        remainingPercent: 80,
        tone: 'ok',
        windows: [{ id: 'wk', window: 'weekly', remainingPercent: 80, usedPercent: 20, nextResetTime: null, unitKind: 'percent' }],
        secondaryGroups: [],
      },
      {
        id: 'codex',
        name: 'OpenAI Codex',
        adapter: 'codex',
        cacheKey: 'codex:default',
        aliases: ['codex', 'openai-codex'],
        activeGroup: null,
        kind: 'windows',
        status: 'ok',
        remainingPercent: 95,
        tone: 'ok',
        windows: [{ id: 'wk', window: 'weekly', remainingPercent: 95, usedPercent: 5, nextResetTime: null, unitKind: 'percent' }],
        secondaryGroups: [],
      },
      {
        id: 'antigravity',
        name: 'Google Antigravity',
        adapter: 'antigravity',
        cacheKey: 'antigravity:local',
        aliases: ['antigravity'],
        activeGroup: 'Gemini Models',
        kind: 'windows',
        status: 'ok',
        remainingPercent: 90,
        tone: 'ok',
        windows: [
          { id: 'gemini-5h', window: 'fiveHour', remainingPercent: 90, usedPercent: 10, nextResetTime: null, unitKind: 'percent' },
          { id: 'gemini-wk', window: 'weekly', remainingPercent: 92, usedPercent: 8, nextResetTime: null, unitKind: 'percent' },
        ],
        secondaryGroups: [
          {
            id: 'ag-group-1',
            name: 'Claude and GPT models',
            modelsSummary: 'Claude Opus 5.5, Claude Sonnet 5.5',
            windows: [
              { id: '3p-5h', window: 'fiveHour', remainingPercent: 85, usedPercent: 15, nextResetTime: null, unitKind: 'percent' },
              { id: '3p-wk', window: 'weekly', remainingPercent: 88, usedPercent: 12, nextResetTime: null, unitKind: 'percent' },
            ],
          },
        ],
      },
    ],
  };

  // Limit configured on `zai-54` matches canonical `zai`; `codex` with maxDeltaPercent=0 is IMMEDIATELY exceeded along with alias `openai-codex`
  const tracker = new RunCostTracker({
    limitMode: 'quota',
    providerQuotaLimits: {
      'zai-54': { maxDeltaPercent: 15, window: 'weekly', minRemainingPercent: 10 },
      codex: { maxDeltaPercent: 0, window: 'weekly', minRemainingPercent: 10 },
      antigravity: { maxDeltaPercent: 20, window: 'weekly', minRemainingPercent: 15 },
    },
    initialQuotaOverview: overviewStart,
  });

  const initialSnap = tracker.snapshot();
  assert.equal(initialSnap.quotaUsage.codex.status, 'exceeded');
  assert.equal(initialSnap.budgetStatus.state, 'exceeded');
  assert.ok(initialSnap.budgetStatus.exceededProviders.includes('codex'));
  assert.ok(initialSnap.budgetStatus.exceededProviders.includes('openai-codex'));

  // Remove codex 0% block, then exhaust `zai` (configured under alias `zai-54`) AND Antigravity's secondary Claude pool!
  tracker.updateLimits({
    providerQuotaLimits: {
      'zai-54': { maxDeltaPercent: 15, window: 'weekly', minRemainingPercent: 10 },
      antigravity: { maxDeltaPercent: 20, window: 'weekly', minRemainingPercent: 15 },
    },
  });
  assert.equal(tracker.budgetStatus().state, 'ok');

  tracker.record({
    nodeId: 'b1',
    role: 'builder',
    route: { provider: 'zai-54', model: 'glm-5.4' },
    childSessionId: 'sess-1',
    usage: { uncachedInputTokens: 3000, outputTokens: 1000, cacheReadTokens: 1000, cacheWriteTokens: 0 },
    costUsd: 0.42,
    costComplete: true,
    durationMs: 4500,
  });

  const updatedSnap = tracker.updateQuotaSnapshot({
    providers: [
      {
        ...overviewStart.providers[0],
        remainingPercent: 62,
        windows: [{ id: 'wk', window: 'weekly', remainingPercent: 62, usedPercent: 38, nextResetTime: null, unitKind: 'percent' }],
      },
      overviewStart.providers[1],
      {
        ...overviewStart.providers[2],
        secondaryGroups: [
          {
            ...overviewStart.providers[2].secondaryGroups[0],
            windows: [
              { id: '3p-5h', window: 'fiveHour', remainingPercent: 60, usedPercent: 40, nextResetTime: null, unitKind: 'percent' },
              { id: '3p-wk', window: 'weekly', remainingPercent: 65, usedPercent: 35, nextResetTime: null, unitKind: 'percent' }, // delta = 23% >= 20%
            ],
          },
        ],
      },
    ],
  });

  // Alias matching: zai-54 limit caught zai drop (delta 18% >= 15%) and BOTH aliases appear in exceededProviders
  assert.equal(updatedSnap.quotaUsage.zai.deltaPercent, 18);
  assert.equal(updatedSnap.quotaUsage.zai.status, 'exceeded');
  assert.ok(updatedSnap.budgetStatus.exceededProviders.includes('zai'));
  assert.ok(updatedSnap.budgetStatus.exceededProviders.includes('zai-54'));

  // Multi-pool tracking: Antigravity's Gemini pool is still ok, while Claude secondary pool is exceeded!
  const gemPool = tracker.getQuotaForRoute('antigravity', 'gemini-4-neon');
  const claudePool = tracker.getQuotaForRoute('antigravity', 'claude-opus-5-5');
  assert.equal(gemPool.poolName, 'Gemini Models');
  assert.equal(gemPool.deltaPercent, 0);
  assert.equal(gemPool.status, 'ok');
  assert.equal(claudePool.poolName, 'Claude and GPT models');
  assert.equal(claudePool.deltaPercent, 23);
  assert.equal(claudePool.status, 'exceeded');
  assert.ok(updatedSnap.budgetStatus.exceededProviders.includes('antigravity'));

  // Multi-pool quota health in isQuotaHealthy & scoreModelForRole: depleted secondary pool blocks Claude while Gemini stays healthy
  const agyQuotaSnap = {
    id: 'antigravity',
    status: 'ok',
    kind: 'windows',
    activeGroup: 'Gemini Models',
    remainingPercent: 90,
    windows: [{ id: 'gemini-5h', window: 'fiveHour', remainingPercent: 90, usedPercent: 10, nextResetTime: null, unitKind: 'percent' }],
    secondaryGroups: [
      {
        id: 'ag-group-1',
        name: 'Claude and GPT models',
        modelsSummary: 'Claude Opus 5.5',
        windows: [{ id: '3p-5h', window: 'fiveHour', remainingPercent: 5, usedPercent: 95, nextResetTime: null, unitKind: 'percent' }],
      },
    ],
  };
  assert.equal(isQuotaHealthy({ provider: 'antigravity', id: 'gemini-4-neon', quota: agyQuotaSnap }, 15), true);
  assert.equal(isQuotaHealthy({ provider: 'antigravity', id: 'claude-opus-5-5', quota: agyQuotaSnap }, 15), false);

  // P2: Hydrating a new RunCostTracker from `initialTelemetry` preserves accumulated USD, tokens, node stats, childSessionCount, and original quota baselines!
  const hydrated = new RunCostTracker({
    limitMode: 'quota',
    providerQuotaLimits: {
      'zai-54': { maxDeltaPercent: 15, window: 'weekly', minRemainingPercent: 10 },
    },
    initialTelemetry: updatedSnap,
    initialQuotaOverview: {
      providers: [
        {
          ...overviewStart.providers[0],
          remainingPercent: 60,
          windows: [{ id: 'wk', window: 'weekly', remainingPercent: 60, usedPercent: 40, nextResetTime: null, unitKind: 'percent' }],
        },
      ],
    },
  });
  const hydratedSnap = hydrated.snapshot();
  assert.equal(hydratedSnap.totalUsd, 0.42);
  assert.equal(hydratedSnap.buckets.totalTokens, 5000);
  assert.equal(hydratedSnap.childSessionCount, 1);
  assert.equal(hydratedSnap.byNode.b1.attempts, 1);
  // Original baseline (80%) preserved -> delta is 20% (not reset to 0%!)
  assert.equal(hydratedSnap.quotaUsage.zai.baselinePercent, 80);
  assert.equal(hydratedSnap.quotaUsage.zai.deltaPercent, 20);
  assert.equal(hydratedSnap.budgetStatus.state, 'exceeded');
});

test('Regression P1 #5: Carbon never beats Neon, same-vendor siblings get no cross-family bonus, preferCrossModelCritic honored, and fast critics penalized across all presets', () => {
  const catalog = {
    models: [
      { provider: 'antigravity', id: 'gemini-4-neon', transportKind: 'external-cli', efforts: [{ id: 'high' }] },
      { provider: 'antigravity', id: 'gemini-pro-orchestrator', transportKind: 'external-cli', efforts: [{ id: 'high' }] },
      { provider: 'antigravity', id: 'gemini-pro-orchestrator-neon', transportKind: 'external-cli', efforts: [{ id: 'high' }] },
      { provider: 'antigravity', id: 'gemini-4-carbon', transportKind: 'external-cli', efforts: [{ id: 'low' }] },
      { provider: 'codex', id: 'gpt-6.2-sol', transportKind: 'external-cli', efforts: [{ id: 'high' }] },
      { provider: 'codex', id: 'gpt-5.4-codex', transportKind: 'external-cli', efforts: [{ id: 'high' }] },
      { provider: 'qwen', id: 'qwen3.8-flash', transportKind: 'native-spawn', efforts: [{ id: 'low' }] },
    ],
  };

  // 1. Carbon `gemini-pro-orchestrator` NEVER beats `gemini-4-neon` (only Neon orchestrator beats `gemini-4-neon`)
  const carbonOrch = scoreModelForRole({ modelEntry: catalog.models[1], role: 'orchestrator', qualityPreset: 'balanced' });
  const neonGeneral = scoreModelForRole({ modelEntry: catalog.models[0], role: 'orchestrator', qualityPreset: 'balanced' });
  const neonOrch = scoreModelForRole({ modelEntry: catalog.models[2], role: 'orchestrator', qualityPreset: 'balanced' });
  assert.ok(neonOrch.score > neonGeneral.score);
  assert.ok(neonGeneral.score > carbonOrch.score);

  // 2. Same-vendor siblings get NO cross-family bonus (`gemini-pro-orchestrator` vs `gemini-4-neon`, `gpt-5.4-codex` vs `gpt-6.2-sol`)
  const gemSameVendorCritic = scoreModelForRole({
    modelEntry: catalog.models[1],
    role: 'critic',
    excludeRoute: { provider: 'antigravity', model: 'gemini-4-neon' },
    qualityPreset: 'balanced',
  });
  assert.equal(gemSameVendorCritic.crossFamily, false);

  const gptSameVendorCritic = scoreModelForRole({
    modelEntry: catalog.models[5],
    role: 'critic',
    excludeRoute: { provider: 'codex', model: 'gpt-6.2-sol' },
    qualityPreset: 'balanced',
  });
  assert.equal(gptSameVendorCritic.crossFamily, false);

  // True cross-family (`gpt-6.2-sol` critiquing `gemini-4-neon`) DOES get cross-family bonus in balanced
  const crossVendorBalanced = scoreModelForRole({
    modelEntry: catalog.models[4],
    role: 'critic',
    excludeRoute: { provider: 'antigravity', model: 'gemini-4-neon' },
    qualityPreset: 'balanced',
  });
  assert.equal(crossVendorBalanced.crossFamily, true);

  // 3. `preferCrossModelCritic: false` in `fast` preset disables cross-family bonus
  const crossVendorFast = scoreModelForRole({
    modelEntry: catalog.models[4],
    role: 'critic',
    excludeRoute: { provider: 'antigravity', model: 'gemini-4-neon' },
    qualityPreset: 'fast',
  });
  assert.equal(crossVendorFast.crossFamily, false);

  // 4. Strong critic quality floor applies across ALL presets (even `fast`): flash/carbon NEVER beats flagship as critic
  const svc = new ModelCatalogService({});
  const fastCritic = svc.resolveRouteForRole({
    role: 'critic',
    catalog: {
      models: [
        catalog.models[0], // gemini-4-neon
        catalog.models[3], // gemini-4-carbon (fast)
        catalog.models[6], // qwen3.8-flash (fast)
      ],
    },
    excludeRoute: { provider: 'antigravity', model: 'gemini-4-neon' },
    qualityPreset: 'fast',
  });
  assert.equal(fastCritic.model, 'gemini-4-neon');
});

test('estimateRunProgressAndEta computes accurate worker progress, online-calibrated critical-path ETA, and terminal/planning states', () => {
  const baseNow = 1_700_000_100_000;

  // Planning state: honest calibrated range [25s..180s] extending gracefully past 120s (never hitting a fake 3s floor!)
  const planning = estimateRunProgressAndEta({ status: 'planning', createdAt: baseNow - 10_000 }, baseNow);
  assert.equal(planning.elapsedMs, 10_000);
  assert.equal(planning.confidence, 'calibrating');
  assert.equal(planning.estimatedMinMs, 25_000);
  assert.equal(planning.estimatedMaxMs, 180_000);
  assert.ok(planning.estimatedRemainingMs >= 25_000 && planning.estimatedRemainingMs <= 180_000);
  assert.equal(planning.phaseLabel, 'planning');

  const planningLong = estimateRunProgressAndEta({ status: 'planning', createdAt: baseNow - 180_000 }, baseNow);
  assert.equal(planningLong.confidence, 'calibrating');
  assert.ok(planningLong.estimatedRemainingMs > 45_000, 'Long planning must extend gracefully instead of collapsing to 3s');
  assert.ok(planningLong.estimatedMaxMs > 180_000);
  assert.ok(planningLong.estimatedMinMs <= planningLong.estimatedRemainingMs && planningLong.estimatedRemainingMs <= planningLong.estimatedMaxMs);

  // Awaiting approval / blocked / failed / stopped / partial / cancelled -> null ETA & null bounds
  for (const halted of ['awaiting-approval', 'blocked', 'failed', 'stopped', 'partial', 'cancelled']) {
    const res = estimateRunProgressAndEta({ status: halted, createdAt: baseNow - 5_000 }, baseNow);
    assert.equal(res.estimatedRemainingMs, null);
    assert.equal(res.estimatedMinMs, null);
    assert.equal(res.estimatedMaxMs, null);
    assert.equal(res.confidence, 'none');
    assert.equal(res.phaseLabel, halted);
  }

  // Running with ONLY orchestrator completed and 0/3 workers done must show 0% (NOT 25%!) and calibrating confidence
  const justStarted = estimateRunProgressAndEta({
    status: 'running',
    createdAt: baseNow - 15_000,
    startedAt: baseNow - 5_000,
    graph: {
      nodes: [
        { id: 'orchestrator', role: 'orchestrator', status: 'completed' },
        { id: 'scout', role: 'scout', status: 'pending' },
        { id: 'b1', role: 'builder', status: 'pending', ralph: { enabled: true, maxRounds: 4 } },
        { id: 'b2', role: 'builder', status: 'pending', ralph: { enabled: true, maxRounds: 4 } },
      ],
      layers: [['orchestrator'], ['scout'], ['b1', 'b2']],
    },
    timeline: [],
  }, baseNow);
  assert.equal(justStarted.completedNodes, 1);
  assert.equal(justStarted.totalNodes, 4);
  assert.equal(justStarted.completedWorkers, 0);
  assert.equal(justStarted.totalWorkers, 3);
  assert.equal(justStarted.progressPercent, 0);
  assert.equal(justStarted.confidence, 'calibrating');
  assert.ok(justStarted.estimatedRemainingMs > 0);
  assert.ok(justStarted.estimatedMinMs < justStarted.estimatedRemainingMs);
  assert.ok(justStarted.estimatedMaxMs > justStarted.estimatedRemainingMs);

  // Running mid-flight: scout completed quickly + b1 finished attempt 1 (2 samples -> medium confidence), parallel [b1, b2] not double-counted
  const midFlight = estimateRunProgressAndEta({
    status: 'running',
    createdAt: baseNow - 120_000,
    startedAt: baseNow - 110_000,
    graph: {
      nodes: [
        { id: 'orchestrator', role: 'orchestrator', status: 'completed' },
        { id: 'scout', role: 'scout', status: 'completed' },
        {
          id: 'b1',
          role: 'builder',
          status: 'running',
          ralph: { enabled: true, maxRounds: 4 },
          currentPhase: { phase: 'worker', round: 2, maxRounds: 4, updatedAt: baseNow - 10_000 },
          attempts: [
            { status: 'changes-requested', startedAt: baseNow - 90_000, endedAt: baseNow - 20_000 },
            { status: 'running', startedAt: baseNow - 10_000 },
          ],
        },
        {
          id: 'b2',
          role: 'builder',
          status: 'running',
          ralph: { enabled: true, maxRounds: 4 },
          currentPhase: { phase: 'worker', round: 1, maxRounds: 4, updatedAt: baseNow - 30_000 },
        },
        { id: 'integrator', role: 'integrator', status: 'pending', ralph: { enabled: true, maxRounds: 3 } },
      ],
      layers: [['orchestrator'], ['scout'], ['b1', 'b2'], ['integrator']],
    },
    timeline: [
      { nodeId: 'scout', role: 'scout', status: 'completed', startedAt: baseNow - 110_000, endedAt: baseNow - 80_000 }, // 30s vs 90s baseline (0.33x)
      { nodeId: 'b1', role: 'builder', status: 'running', startedAt: baseNow - 90_000, endedAt: null },
      { nodeId: 'b2', role: 'builder', status: 'running', startedAt: baseNow - 30_000, endedAt: null },
    ],
  }, baseNow);
  assert.equal(midFlight.completedWorkers, 1);
  assert.equal(midFlight.totalWorkers, 4);
  assert.equal(midFlight.activeNodes, 2);
  assert.ok(midFlight.progressPercent > 25 && midFlight.progressPercent < 99);
  assert.equal(midFlight.confidence, 'medium');
  assert.equal(midFlight.phaseLabel, 'worker');
  assert.ok(midFlight.estimatedRemainingMs > 0);
  // Parallel layer [b1, b2] should NOT double-count b1 + b2 sequentially!
  assert.ok(midFlight.estimatedRemainingMs < 800_000);

  // Completed state
  const done = estimateRunProgressAndEta({
    status: 'completed',
    startedAt: baseNow - 90_000,
    endedAt: baseNow - 10_000,
    graph: {
      nodes: [
        { id: 'orchestrator', role: 'orchestrator', status: 'completed' },
        { id: 'b1', role: 'builder', status: 'completed' },
      ],
      layers: [['orchestrator'], ['b1']],
    },
  }, baseNow);
  assert.equal(done.progressPercent, 100);
  assert.equal(done.elapsedMs, 80_000);
  assert.equal(done.estimatedRemainingMs, 0);
  assert.equal(done.estimatedMinMs, 0);
  assert.equal(done.estimatedMaxMs, 0);
  assert.equal(done.confidence, 'high');
  assert.equal(done.phaseLabel, 'completed');
});

test('schemas V3 + DomainFactoryRepository: new roles/tiers/ambition/timeouts, migrateSettingsPayload (3600000->172800000), and one-time storage migration', async () => {
  assert.deepEqual([...AMBITION_MODES], ['auto', 'standard', 'masterpiece']);
  assert.deepEqual([...NODE_TIERS], ['meta', 'recon', 'analysis', 'architecture', 'lead', 'execution', 'review', 'benchmark', 'delivery']);
  assert.equal(SETTINGS_SCHEMA_VERSION, 2);
  for (const role of ['lead', 'reviewer', 'benchmark', 'observer']) {
    assert.ok(NODE_ROLES.includes(role), `NODE_ROLES missing ${role}`);
    assert.ok(QUALITY_PRESETS.fast.defaultEffortByRole[role]);
    assert.ok(QUALITY_PRESETS.balanced.defaultEffortByRole[role]);
    assert.ok(QUALITY_PRESETS.max.defaultEffortByRole[role]);
  }

  assert.equal(defaultToolProfileForRole('lead', 'git'), 'read-only');
  assert.equal(defaultToolProfileForRole('reviewer', 'git'), 'read-only');
  assert.equal(defaultToolProfileForRole('observer', 'artifact'), 'read-only');
  assert.equal(defaultToolProfileForRole('benchmark', 'git'), 'workspace-write');
  assert.equal(defaultToolProfileForRole('benchmark', 'artifact'), 'artifact-write');

  // V3 settings defaults & clamping
  assert.equal(DEFAULT_SETTINGS.defaultRunTimeoutMs, 172_800_000);
  assert.equal(DEFAULT_SETTINGS.defaultNodeTimeoutMs, 1_800_000);
  assert.equal(DEFAULT_SETTINGS.defaultPlannerTimeoutMs, 900_000);
  assert.equal(DEFAULT_SETTINGS.defaultAmbitionMode, 'auto');
  assert.equal(DEFAULT_SETTINGS.enableNarrator, true);
  assert.equal(DEFAULT_SETTINGS.narratorRoute, null);
  assert.equal(DEFAULT_SETTINGS.enableFlowObserver, true);
  assert.equal(DEFAULT_SETTINGS.enableAutoSessionRename, true);
  assert.equal(DEFAULT_SETTINGS.enableHotFailover, true);
  assert.equal(DEFAULT_SESSION_MODE.ambitionMode, null);

  const unlimitedSettings = normalizeSettings({
    defaultRunTimeoutMs: 0,
    defaultNodeTimeoutMs: 14_400_000,
    defaultPlannerTimeoutMs: 1_200_000,
    defaultAmbitionMode: 'masterpiece',
    narratorRoute: { provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'low' },
    enableNarrator: false,
    enableFlowObserver: false,
    enableAutoSessionRename: false,
    enableHotFailover: false,
  });
  assert.strictEqual(unlimitedSettings.defaultRunTimeoutMs, 0);
  assert.equal(unlimitedSettings.defaultNodeTimeoutMs, 14_400_000);
  assert.equal(unlimitedSettings.defaultPlannerTimeoutMs, 1_200_000);
  assert.equal(unlimitedSettings.defaultAmbitionMode, 'masterpiece');
  assert.equal(unlimitedSettings.narratorRoute.provider, 'zai-54');
  assert.equal(unlimitedSettings.narratorRoute.model, 'glm-5.4');
  assert.equal(unlimitedSettings.enableNarrator, false);
  assert.equal(unlimitedSettings.enableHotFailover, false);

  // Clearing narratorRoute back to null works cleanly
  const clearedNarrator = normalizeSettings({ narratorRoute: null }, unlimitedSettings);
  assert.equal(clearedNarrator.narratorRoute, null);

  // Session ambitionMode normalization
  assert.equal(normalizeSessionMode({ ambitionMode: 'masterpiece' }).ambitionMode, 'masterpiece');
  assert.equal(normalizeSessionMode({ ambitionMode: 'bogus' }).ambitionMode, null);

  // Node V3 fields: inferred tier, explicit tier, group, parentLeadId, humanSummary, 4h timeoutMs clamp
  const node = normalizeNodeSpec({
    id: 'bench-1',
    role: 'benchmark',
    group: '  eval-lab  ',
    parentLeadId: 'lead_1',
    timeoutMs: 14_400_000,
    humanSummary: {
      headline: 'Holdout passed',
      bullets: ['AUC 0.51 (indistinguishable)'],
      deliverables: ['holdout.json'],
      criticSummary: 'Approved on round 1',
      updatedAt: 1_700_000_000_000,
    },
  });
  assert.equal(node.tier, 'benchmark');
  assert.equal(node.group, 'eval-lab');
  assert.equal(node.parentLeadId, 'lead_1');
  assert.equal(node.timeoutMs, 14_400_000);
  assert.deepEqual(node.humanSummary, {
    headline: 'Holdout passed',
    bullets: ['AUC 0.51 (indistinguishable)'],
    deliverables: ['holdout.json'],
    criticSummary: 'Approved on round 1',
    updatedAt: 1_700_000_000_000,
  });

  // migrateSettingsPayload upgrades legacy V1 timeouts while preserving user roleRoutes & limits
  const legacyV1 = {
    defaultRunTimeoutMs: 3_600_000,
    defaultNodeTimeoutMs: 600_000,
    defaultLimitMode: 'quota',
    maxParallelNodes: 10,
    roleRoutes: {
      orchestrator: { provider: 'antigravity', model: 'gemini-pro-orchestrator-neon', reasoningEffort: 'xhigh' },
    },
    providerQuotaLimits: {
      codex: { maxDeltaPercent: 25, window: 'weekly', minRemainingPercent: 15 },
    },
  };
  const migrated = migrateSettingsPayload(legacyV1, 1);
  assert.equal(migrated.defaultRunTimeoutMs, 172_800_000);
  assert.equal(migrated.defaultNodeTimeoutMs, 1_800_000);
  assert.deepEqual(migrated.roleRoutes, legacyV1.roleRoutes);
  assert.deepEqual(migrated.providerQuotaLimits, legacyV1.providerQuotaLimits);
  assert.equal(migrated.defaultLimitMode, 'quota');

  // Already-V2 settings with explicit 3_600_000 are NOT overwritten
  assert.equal(migrateSettingsPayload({ defaultRunTimeoutMs: 3_600_000 }, 2).defaultRunTimeoutMs, 3_600_000);

  // DomainFactoryRepository.open migrates V1 persisted settings ONCE and writes schemaVersion=2
  const prefMap = new Map([['settings', { schemaVersion: 1, payload: structuredClone(legacyV1) }]]);
  let putCalls = 0;
  const mockDomain = {
    table(name) {
      if (name === 'preferences') {
        return {
          get: k => prefMap.get(k),
          put: async (k, v) => { putCalls++; prefMap.set(k, structuredClone(v)); },
          delete: async k => { prefMap.delete(k); },
          keys: () => prefMap.keys(),
        };
      }
      const m = new Map();
      return { get: k => m.get(k), put: async (k, v) => m.set(k, v), delete: async k => m.delete(k), keys: () => m.keys() };
    },
    close: async () => {},
  };
  const mockStorage = { open: async () => mockDomain };

  const repo1 = await DomainFactoryRepository.open(mockStorage);
  assert.equal(putCalls, 1, 'Expected exactly 1 migration persist on initial open');
  assert.equal(prefMap.get('settings').schemaVersion, SETTINGS_SCHEMA_VERSION);
  const loaded1 = repo1.getSettings();
  assert.equal(loaded1.defaultRunTimeoutMs, 172_800_000);
  assert.equal(loaded1.defaultNodeTimeoutMs, 1_800_000);
  assert.equal(loaded1.defaultPlannerTimeoutMs, 900_000);
  assert.equal(loaded1.roleRoutes.orchestrator.model, 'gemini-pro-orchestrator-neon');
  assert.equal(loaded1.providerQuotaLimits.codex.maxDeltaPercent, 25);

  // Second open must NOT write again (already schemaVersion 2)
  await DomainFactoryRepository.open(mockStorage);
  assert.equal(putCalls, 1, 'Second open must be a clean no-op with zero extra writes');

  // saveSettings writes schemaVersion 2
  await repo1.saveSettings({ enableNarrator: false });
  assert.equal(putCalls, 2);
  assert.equal(prefMap.get('settings').schemaVersion, SETTINGS_SCHEMA_VERSION);
  assert.equal(repo1.getSettings().enableNarrator, false);
  assert.equal(repo1.getSettings().roleRoutes.orchestrator.model, 'gemini-pro-orchestrator-neon');
});

test('ETA V3 replay against 70-minute af-mxhybdx9-0b0d37 checkpoints: zero 15s tail collapse, >3x calibration, phase-awareness, and orphaned-span immunity', () => {
  const T0 = 1_796_932_051_855; // Real run start timestamp from af-mxhybdx9-0b0d37

  const makeRun = (overrides = {}) => ({
    id: 'af-mxhybdx9-replay',
    status: 'running',
    createdAt: T0 - 1_061_000,
    startedAt: T0,
    graph: {
      nodes: [
        { id: 'orchestrator', role: 'orchestrator', status: 'completed', dependsOn: [] },
        {
          id: 'research-primary',
          role: 'researcher',
          status: 'running',
          dependsOn: ['orchestrator'],
          route: { provider: 'antigravity', model: 'claude-opus-5-5', reasoningEffort: 'high', transport: 'external-cli' },
          ralph: {
            enabled: true,
            maxRounds: 3,
            criticRoute: { provider: 'antigravity', model: 'claude-opus-5-5', reasoningEffort: 'high', transport: 'external-cli' },
          },
          attempts: [],
        },
        {
          id: 'research-counter',
          role: 'researcher',
          status: 'running',
          dependsOn: ['orchestrator'],
          route: { provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'medium', transport: 'external-cli' },
          ralph: {
            enabled: true,
            maxRounds: 3,
            criticRoute: { provider: 'antigravity', model: 'claude-opus-5-5', reasoningEffort: 'high', transport: 'external-cli' },
          },
          attempts: [],
        },
        {
          id: 'synthesizer',
          role: 'synthesizer',
          status: 'pending',
          dependsOn: ['research-primary', 'research-counter'],
          route: { provider: 'qwen', model: 'qwen4-max', reasoningEffort: 'high', transport: 'native-spawn' },
          ralph: {
            enabled: true,
            maxRounds: 4,
            criticRoute: { provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high', transport: 'external-cli' },
          },
          attempts: [],
        },
      ],
      layers: [['orchestrator'], ['research-primary', 'research-counter'], ['synthesizer']],
    },
    timeline: [],
    telemetry: { byNode: {} },
    ...overrides,
  });

  // Checkpoint 1: 15-minute researcher running round 2 (overrunning single-turn worker prior) -> MUST NOT collapse to 15s!
  const cp1Now = T0 + 1_450_000; // ~24 min elapsed
  const cp1Run = makeRun();
  cp1Run.graph.nodes[1].attempts = [
    { status: 'changes-requested', startedAt: T0 + 20, endedAt: T0 + 510_000 }, // 510s
    { status: 'running', startedAt: T0 + 510_000 }, // 940s elapsed in round 2 worker!
  ];
  cp1Run.graph.nodes[1].currentPhase = { phase: 'worker', round: 2, maxRounds: 3, updatedAt: T0 + 510_000 };
  cp1Run.graph.nodes[2].status = 'completed';
  cp1Run.graph.nodes[2].attempts = [
    { status: 'changes-requested', startedAt: T0 + 24, endedAt: T0 + 274_000 },
    { status: 'passed', startedAt: T0 + 274_000, endedAt: T0 + 651_000 },
  ];
  const cp1 = estimateRunProgressAndEta(cp1Run, cp1Now);
  assert.equal(cp1.confidence, 'medium'); // 1 completed worker + 1 completed attempt on running worker = 2 samples
  assert.equal(cp1.phaseLabel, 'worker');
  // Must reflect worker overrun tail + critic + downstream synthesizer (>= 10 min, NEVER 15s!)
  assert.ok(cp1.estimatedRemainingMs >= 600_000, `Expected >=600s remaining at cp1, got ${cp1.estimatedRemainingMs}`);
  assert.equal(cp1.estimatedMinMs, Math.round(cp1.estimatedRemainingMs * 0.70));
  assert.equal(cp1.estimatedMaxMs, Math.round(cp1.estimatedRemainingMs * 1.30));

  // Checkpoint 2: Phase awareness ('worker' > 'checks' > 'critic' remaining for same round)
  const cpWorkerRun = makeRun();
  cpWorkerRun.graph.nodes[1].status = 'completed';
  cpWorkerRun.graph.nodes[2].status = 'completed';
  cpWorkerRun.graph.nodes[3].status = 'running';
  cpWorkerRun.graph.nodes[3].attempts = [{ status: 'running', startedAt: T0 + 2_734_000 }];
  cpWorkerRun.graph.nodes[3].currentPhase = { phase: 'worker', round: 2, maxRounds: 4, updatedAt: T0 + 2_734_000 };
  const phaseNow = T0 + 2_764_000; // 30s into phase
  const etaWorker = estimateRunProgressAndEta(cpWorkerRun, phaseNow);

  const cpChecksRun = structuredClone(cpWorkerRun);
  cpChecksRun.graph.nodes[3].currentPhase = { phase: 'checks', round: 2, maxRounds: 4, updatedAt: phaseNow - 5_000 };
  const etaChecks = estimateRunProgressAndEta(cpChecksRun, phaseNow);

  const cpCriticRun = structuredClone(cpWorkerRun);
  cpCriticRun.graph.nodes[3].currentPhase = { phase: 'critic', round: 2, maxRounds: 4, updatedAt: phaseNow - 30_000 };
  const etaCritic = estimateRunProgressAndEta(cpCriticRun, phaseNow);

  assert.equal(etaWorker.phaseLabel, 'worker');
  assert.equal(etaChecks.phaseLabel, 'checks');
  assert.equal(etaCritic.phaseLabel, 'critic');
  assert.ok(etaWorker.estimatedRemainingMs > etaChecks.estimatedRemainingMs);
  assert.ok(etaChecks.estimatedRemainingMs > etaCritic.estimatedRemainingMs);

  // Checkpoint 3: Orphaned `running` attempt & orphaned open timeline span on synthesizer MUST be ignored!
  const orphanNow = T0 + 3_720_000;
  const orphanRun = makeRun({
    timeline: [
      { nodeId: 'research-primary', role: 'researcher', status: 'completed', startedAt: T0, endedAt: T0 + 2_734_000 },
      { nodeId: 'research-counter', role: 'researcher', status: 'completed', startedAt: T0, endedAt: T0 + 651_000 },
      // Stale orphaned running span from 15 minutes earlier!
      { nodeId: 'synthesizer', role: 'synthesizer', status: 'running', startedAt: T0 + 2_734_000, endedAt: null },
    ],
  });
  orphanRun.graph.nodes[1].status = 'completed';
  orphanRun.graph.nodes[1].attempts = [
    { status: 'changes-requested', startedAt: T0, endedAt: T0 + 510_000 },
    { status: 'killed', startedAt: T0 + 510_000, endedAt: T0 + 1_417_000 },
    { status: 'passed', startedAt: T0 + 1_494_000, endedAt: T0 + 2_734_000 },
  ];
  orphanRun.graph.nodes[2].status = 'completed';
  orphanRun.graph.nodes[2].attempts = [
    { status: 'changes-requested', startedAt: T0, endedAt: T0 + 274_000 },
    { status: 'passed', startedAt: T0 + 274_000, endedAt: T0 + 651_000 },
  ];
  orphanRun.graph.nodes[3].status = 'running';
  orphanRun.graph.nodes[3].attempts = [
    { status: 'running', startedAt: T0 + 2_734_000 }, // Orphaned stale attempt!
    { status: 'changes-requested', startedAt: T0 + 3_133_000, endedAt: T0 + 3_597_000 }, // 464s
    { status: 'failed', startedAt: T0 + 3_597_001, endedAt: T0 + 3_600_000 }, // 3s fast error (ignored in calibration)
    { status: 'running', startedAt: T0 + 3_653_000 }, // Active round started only 67s ago!
  ];
  orphanRun.graph.nodes[3].currentPhase = { phase: 'worker', round: 2, maxRounds: 4, updatedAt: T0 + 3_653_000 };

  const cleanRun = structuredClone(orphanRun);
  cleanRun.timeline = cleanRun.timeline.filter(s => s.nodeId !== 'synthesizer');
  cleanRun.graph.nodes[3].attempts = cleanRun.graph.nodes[3].attempts.slice(1); // Remove orphaned attempt

  const orphanEta = estimateRunProgressAndEta(orphanRun, orphanNow);
  const cleanEta = estimateRunProgressAndEta(cleanRun, orphanNow);
  assert.equal(orphanEta.estimatedRemainingMs, cleanEta.estimatedRemainingMs, 'Orphaned spans & attempts must not corrupt ETA');
  assert.equal(orphanEta.progressPercent, cleanEta.progressPercent, 'Orphaned spans & attempts must not corrupt progress');

  // Checkpoint 4: Online calibration breaks cleanly past the old 3.0x ceiling (e.g. 8x slower workload with 4 samples -> high confidence ±20%)
  const slowNow = T0 + 10_000_000;
  const slowRun = {
    status: 'running',
    startedAt: T0,
    graph: {
      nodes: [
        { id: 's1', role: 'scout', status: 'completed', dependsOn: [], attempts: [{ status: 'passed', startedAt: T0, endedAt: T0 + 720_000 }] }, // 8x of 90s
        { id: 's2', role: 'scout', status: 'completed', dependsOn: [], attempts: [{ status: 'passed', startedAt: T0, endedAt: T0 + 720_000 }] }, // 8x
        { id: 's3', role: 'scout', status: 'completed', dependsOn: [], attempts: [{ status: 'passed', startedAt: T0, endedAt: T0 + 720_000 }] }, // 8x
        { id: 's4', role: 'scout', status: 'completed', dependsOn: [], attempts: [{ status: 'passed', startedAt: T0, endedAt: T0 + 720_000 }] }, // 8x
        { id: 's5', role: 'scout', status: 'pending', dependsOn: ['s1'] }, // Prior 90s -> calibrated ~7.3x (~657s), WAY above old 3.0x cap (270s)!
      ],
      layers: [['s1', 's2', 's3', 's4'], ['s5']],
    },
    timeline: [],
  };
  const slowEta = estimateRunProgressAndEta(slowRun, slowNow);
  assert.equal(slowEta.confidence, 'high');
  assert.ok(slowEta.estimatedRemainingMs > 550_000, `Expected >550s (>6x prior, not capped at 3x=270s), got ${slowEta.estimatedRemainingMs}`);
  assert.equal(slowEta.estimatedMinMs, Math.round(slowEta.estimatedRemainingMs * 0.80));
  assert.equal(slowEta.estimatedMaxMs, Math.round(slowEta.estimatedRemainingMs * 1.20));
});

test('V5.0 RunCostTracker in-flight overlays + task-scoped MCP tool isolation', async () => {
  const {
    inferRelevantMcpServers,
    withResearchToolScope,
    buildScopedResearchAllowList,
  } = await import('../core/execution/tool-scope.js');

  // 1. Live in-flight token/cost overlays stream into snapshot & budgetStatus without double counting after record()
  const tracker = new RunCostTracker({ limitMode: 'api-usd', budgetUsd: 10, maxTokens: 1_000_000 });
  tracker.record({
    nodeId: 'scout',
    role: 'scout',
    route: { provider: 'qwen', model: 'qwen4-max' },
    costUsd: 0.5,
    usage: { uncachedInputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 5_000, cacheWriteTokens: 0 },
  });
  const baseSnap = tracker.snapshot();
  assert.equal(baseSnap.buckets.totalTokens, 17_000);
  assert.ok(typeof baseSnap.updatedAt === 'number' && baseSnap.updatedAt > 0);

  tracker.setInFlightOverlay('child-live-1', {
    nodeId: 'research-1',
    role: 'researcher',
    route: { provider: 'anthropic', model: 'claude-opus-4-6' },
    costUsd: 1.25,
    usage: { uncachedInputTokens: 200_000, outputTokens: 15_000, cacheReadTokens: 100_000, cacheWriteTokens: 0 },
  });
  const liveSnap = tracker.snapshot();
  assert.equal(liveSnap.buckets.totalTokens, 17_000 + 315_000);
  assert.equal(Number(liveSnap.totalUsd.toFixed(2)), 1.75);
  assert.equal(liveSnap.byNode['research-1'].buckets.totalTokens, 315_000);
  assert.equal(tracker.budgetStatus().ratio, (17_000 + 315_000) / 1_000_000);

  // When attempt finishes, record() receives final metrics & clears overlay -> zero double-counting!
  tracker.record({
    childSessionId: 'child-live-1',
    nodeId: 'research-1',
    role: 'researcher',
    route: { provider: 'anthropic', model: 'claude-opus-4-6' },
    costUsd: 1.40,
    usage: { uncachedInputTokens: 210_000, outputTokens: 20_000, cacheReadTokens: 110_000, cacheWriteTokens: 0 },
  });
  const settledSnap = tracker.snapshot();
  assert.equal(settledSnap.buckets.totalTokens, 17_000 + 340_000);
  assert.equal(Number(settledSnap.totalUsd.toFixed(2)), 1.90);

  // 2. Explicit task-scoped MCP tool isolation gives researchers core + bash + web + ONLY granted MCP servers
  const knownNames = new Set([
    'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash',
    'web_smart', 'web_search',
    'subagent', 'factory_orchestrate', 'run_code',
    'mcp__telegram-mcp__get_messages', 'mcp__telegram-mcp__list_chats',
    'mcp__chrome-devtools__navigate_page', 'mcp__chrome-devtools__take_snapshot',
    'mcp__figma_figma__get_design_context',
    'mcp__gitlab__list_merge_requests',
    'mcp__kubernetes__kubectl_get',
  ]);
  const relevant = inferRelevantMcpServers(
    'Собери сообщения из Telegram и проверь письма через браузер Chrome DevTools.',
    knownNames,
  );
  assert.ok(relevant.includes('telegram-mcp'));
  assert.ok(relevant.includes('chrome-devtools'));
  assert.equal(relevant.includes('figma_figma'), false);
  assert.equal(relevant.includes('gitlab'), false);

  const allow = withResearchToolScope(relevant, () => buildScopedResearchAllowList({
    knownNames,
    baseAllow: ['read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash'],
    deny: ['subagent', 'factory_orchestrate', 'factory_control', 'factory_inspect', 'verified_ralph'],
  }));
  assert.ok(allow.includes('bash'), 'factory-research must include bash for Python/shell data scripts');
  assert.ok(allow.includes('web_smart'), 'factory-research must include web tools');
  assert.ok(allow.includes('mcp__telegram-mcp__get_messages'), 'matched Telegram MCP must be allowed');
  assert.ok(allow.includes('mcp__chrome-devtools__navigate_page'), 'matched Chrome DevTools MCP must be allowed');
  assert.equal(allow.includes('mcp__figma_figma__get_design_context'), false, 'unrelated Figma MCP must be excluded');
  assert.equal(allow.includes('mcp__gitlab__list_merge_requests'), false, 'unrelated T-Invest MCP must be excluded');
  assert.equal(allow.includes('mcp__kubernetes__kubectl_get'), false, 'unrelated K8s MCP must be excluded');
  assert.equal(allow.includes('subagent'), false, 'denied recursion tool subagent must be excluded');
  assert.equal(allow.includes('run_code'), false, 'run_code must never be passed to restrict');
});
