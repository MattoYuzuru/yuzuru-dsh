import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { registerHooks } from 'node:module';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildScopedResearchAllowList,
  inferRelevantMcpServers,
  isMcpRouterMetaTool,
  toLocalMcpScopePolicy,
  withActivationToolPolicy,
} from '../core/execution/tool-scope.js';
import { NodeExecutor } from '../core/execution/node-executor.js';
import { IntakeEngine } from '../core/execution/intake-engine.js';
import { ModelCatalogService } from '../core/catalog/model-catalog.js';
import {
  estimateUsageCost,
  readChildSessionMetrics,
  resolveModelPricing,
  RunCostTracker,
} from '../core/execution/cost-tracker.js';
import { registerFactoryPromptSections } from '../core/agent/prompt-section.js';
import { FactoryService } from '../core/service/factory-service.js';
import { DomainFactoryRepository } from '../core/storage/domain-repository.js';
import { GraphRunController } from '../core/execution/graph-runtime.js';
import { runChecks } from '../core/workspace/check-runner.js';
import { snapshotGitWorkspace } from '../core/workspace/snapshot.js';
import { WorktreeManager } from '../core/workspace/worktree-manager.js';

const execFileAsync = promisify(execFile);

async function loadIsolateTools() {
  const stubUrl = 'data:text/javascript,const chain=()=>({default:()=>chain()});export default {object:chain,union:chain,array:chain,string:chain,boolean:chain};';
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/schemastery') return { url: stubUrl, shortCircuit: true };
      return next(specifier, context);
    },
  });
  try {
    return await import('../isolate-tools.js');
  } finally {
    hooks.deregister();
  }
}

async function initTempGitRepo(prefix = 'af-cordis-hardening-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await writeFile(join(dir, 'README.md'), '# init\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

test('ctx.localMcpScope wiring: router meta-tools, policy binding, tool guard, discovery, and clean standalone degradation', async () => {
  const { apply: applyIsolateTools } = await loadIsolateTools();

  // 1. buildScopedResearchAllowList admits mcp-router meta-tools only when localMcpScope is bound & policy.servers non-empty
  assert.equal(isMcpRouterMetaTool('mcp__mcp-router__search_tools'), true);
  assert.equal(isMcpRouterMetaTool('mcp__custom_router__call_tool', 'custom_router'), true);
  assert.equal(isMcpRouterMetaTool('mcp__github__create_issue'), false);

  const known = [
    'read_file',
    'mcp__mcp-router__catalog',
    'mcp__mcp-router__search_tools',
    'mcp__mcp-router__call',
    'mcp__github__search_code',
    'mcp__slack__post_message',
  ];
  const withoutSvc = buildScopedResearchAllowList({
    knownNames: known,
    baseAllow: ['read_file'],
    localMcpScope: null,
    policy: { servers: ['github'], blockMcp: false },
  });
  assert.deepEqual([...withoutSvc].sort(), ['mcp__github__search_code', 'read_file']);

  const withSvc = buildScopedResearchAllowList({
    knownNames: known,
    baseAllow: ['read_file'],
    localMcpScope: { listConfiguredServers: () => [] },
    policy: { servers: ['github'], blockMcp: false },
  });
  assert.ok(withSvc.includes('mcp__mcp-router__catalog'));
  assert.ok(withSvc.includes('mcp__mcp-router__search_tools'));
  assert.ok(withSvc.includes('mcp__mcp-router__call'));
  assert.ok(withSvc.includes('mcp__github__search_code'));
  assert.ok(!withSvc.includes('mcp__slack__post_message'));

  const blockedMcp = buildScopedResearchAllowList({
    knownNames: known,
    baseAllow: ['read_file'],
    localMcpScope: { listConfiguredServers: () => [] },
    policy: { servers: ['github'], blockMcp: true },
  });
  assert.deepEqual(blockedMcp, ['read_file']);

  // 2. toLocalMcpScopePolicy translates read-only vs scoped write policies
  assert.deepEqual(toLocalMcpScopePolicy({ servers: ['github'], blockMcp: false }, { toolProfile: 'read-only' }), {
    allowServers: [],
    denyServers: [],
    mode: 'read-only',
  });
  assert.deepEqual(toLocalMcpScopePolicy({ servers: ['github', 'context7'], blockMcp: false }, { toolProfile: 'workspace-write' }), {
    allowServers: ['github', 'context7'],
    denyServers: [],
    mode: 'read-write',
  });

  // 3. isolate-tools.js sets/clears agent policy on localMcpScope and delegates evaluateToolExecution in guard
  const handlers = {};
  const setCalls = [];
  const clearCalls = [];
  const evalCalls = [];
  const mockMcpScope = {
    routerServerName: 'mcp-router',
    setAgentPolicy(key, pol) { setCalls.push({ key, pol }); },
    clearAgentPolicy(key) { clearCalls.push(key); },
    evaluateToolExecution(toolName, args, pol) {
      evalCalls.push({ toolName, args, pol });
      if (toolName === 'mcp__blocked__op') {
        return { decision: 'deny', reason: 'Blocked by mock localMcpScope' };
      }
      return { decision: 'allow' };
    },
    listConfiguredServers() {
      return [
        { id: 'github', name: 'GitHub', description: 'GitHub repos and PRs', tags: ['code', 'git'], enabled: true },
        { id: 'context7', name: 'Context7', description: 'Library docs', tags: ['docs'], enabled: true },
        { id: 'disabled-srv', name: 'Disabled', enabled: false },
      ];
    },
  };
  const fakeCtx = {
    localMcpScope: mockMcpScope,
    on(event, fn) { handlers[event] = fn; return () => {}; },
  };
  applyIsolateTools(fakeCtx, { mode: 'scoped-research' });

  const guardFns = [];
  const effectDisposers = [];
  let restrictedOpts = null;
  const fakeAgent = {
    id: 'agent-1',
    sessionId: 'sess-1',
    ctx: {
      tools: {
        names: () => ({ restrictable: new Set(['read_file', 'mcp__github__search_code', 'mcp__mcp-router__call', 'mcp__blocked__op']) }),
        restrict(opts) { restrictedOpts = opts; },
        guard(fn) { guardFns.push(fn); },
      },
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') effectDisposers.push(d);
      },
    },
  };

  withActivationToolPolicy({ servers: ['github'], blockMcp: false }, () => {
    handlers['agent/created']({ agent: fakeAgent });
  });
  assert.ok(setCalls.some(c => c.key === 'agent-1' && c.pol.allowServers.includes('github')));
  assert.ok(restrictedOpts.allow.includes('mcp__mcp-router__call'));
  const denyMsgs = guardFns.map(fn => fn({ name: 'mcp__blocked__op', arguments: { raw: 1 } })).filter(Boolean);
  assert.match(denyMsgs[0], /Blocked by mock localMcpScope/);
  assert.equal(evalCalls.length, 1);
  for (const dispose of effectDisposers) dispose();
  assert.ok(clearCalls.includes('agent-1'));
  assert.ok(clearCalls.includes('sess-1'));

  // 4. NodeExecutor wraps subagent activations with runWithPolicy & setAgentPolicy/clearAgentPolicy
  const runWithPolicyCalls = [];
  const execSetCalls = [];
  const execClearCalls = [];
  const execScope = {
    ...mockMcpScope,
    setAgentPolicy(k, p) { execSetCalls.push({ k, p }); },
    clearAgentPolicy(k) { execClearCalls.push(k); },
    async runWithPolicy(pol, fn) {
      runWithPolicyCalls.push(pol);
      return await fn();
    },
  };
  const subagents = {
    async startActivation() {
      return {
        childId: 'child-ext-1',
        sessionId: 'sess-ext-1',
        agent: { id: 'agent-ext-1' },
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }),
        dispose: async () => {},
      };
    },
  };
  const exec = new NodeExecutor({
    localMcpScope: execScope,
    get: key => (key === 'subagents' ? subagents : key === 'localMcpScope' ? execScope : null),
  });
  const execTmp = await mkdtemp(join(tmpdir(), 'af-hardening-ext-'));
  let res;
  try {
    res = await exec.invoke({
      parent: { id: 'parent-1' },
      cwd: execTmp,
      label: 'n1',
      role: 'researcher',
      toolProfile: 'workspace-write',
      route: { provider: 'ext', model: 'm1', transport: 'external-subagent' },
      prompt: 'check github',
      mcpServers: ['github'],
    });
  } finally {
    await rm(execTmp, { recursive: true, force: true });
  }
  assert.equal(res.ok, true);
  assert.equal(runWithPolicyCalls.length, 1);
  assert.deepEqual(runWithPolicyCalls[0].allowServers, ['github']);
  assert.ok(execSetCalls.some(c => c.k === 'child-ext-1'));
  assert.ok(execClearCalls.includes('child-ext-1'));

  // 4b. Read-only toolProfile + non-empty mcpServers binds mode:'read-only' consistently in both isolate-tools agent/created and NodeExecutor
  const roRunWithPolicyCalls = [];
  const roSetCalls = [];
  const roGuardFns = [];
  const roEvalCalls = [];
  const roScope = {
    routerServerName: 'mcp-router',
    setAgentPolicy(k, p) { roSetCalls.push({ k, p: structuredClone(p) }); },
    clearAgentPolicy() {},
    evaluateToolExecution(toolName, args, pol) {
      roEvalCalls.push({ toolName, args, pol: structuredClone(pol) });
      return pol?.mode === 'read-only' ? { decision: 'deny', reason: 'read-only enforced' } : { decision: 'allow' };
    },
    async runWithPolicy(pol, fn) {
      roRunWithPolicyCalls.push(structuredClone(pol));
      return await fn();
    },
  };
  const roHandlers = {};
  applyIsolateTools({
    localMcpScope: roScope,
    on(event, fn) { roHandlers[event] = fn; return () => {}; },
  }, { mode: 'allow', allow: ['read', 'glob', 'grep'] });
  const roSubagents = {
    getProvider: name => (name === 'spawn' ? { inheritsParentContext: false } : null),
    async startActivation() {
      const roAgent = {
        id: 'agent-ro-1',
        sessionId: 'sess-ro-1',
        ctx: {
          tools: {
            names: () => ({ restrictable: new Set(['read', 'glob', 'grep', 'mcp__github__create_issue']) }),
            restrict() {},
            guard(fn) { roGuardFns.push(fn); },
          },
          effect() {},
        },
      };
      roHandlers['agent/created']({ agent: roAgent });
      return {
        childId: 'sess-ro-1',
        sessionId: 'sess-ro-1',
        agent: roAgent,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
        dispose: async () => {},
      };
    },
  };
  const roExec = new NodeExecutor({
    localMcpScope: roScope,
    get: key => (key === 'subagents' ? roSubagents : key === 'localMcpScope' ? roScope : null),
  });
  const roTmp = await mkdtemp(join(tmpdir(), 'af-hardening-ro-'));
  let roRes;
  try {
    roRes = await roExec.invoke({
      parent: { id: 'parent-1' },
      cwd: roTmp,
      label: 'critic-ro',
      role: 'critic',
      toolProfile: 'read-only',
      route: { provider: 'p', model: 'm', transport: 'native-spawn' },
      prompt: 'review safely',
      mcpServers: ['github'],
      toolPolicy: { servers: ['github'], blockMcp: false },
    });
  } finally {
    await rm(roTmp, { recursive: true, force: true });
  }
  assert.equal(roRes.ok, true);
  assert.equal(roRunWithPolicyCalls.length, 1);
  assert.deepEqual(roRunWithPolicyCalls[0], { allowServers: [], denyServers: [], mode: 'read-only' });
  assert.ok(roSetCalls.length >= 2, 'Both isolate-tools agent/created and NodeExecutor bind agent policy');
  for (const call of roSetCalls) {
    assert.deepEqual(call.p, { allowServers: [], denyServers: [], mode: 'read-only' }, `setAgentPolicy for ${call.k} must never bind read-write`);
  }
  const roDenied = roGuardFns.map(fn => fn({ name: 'mcp__github__create_issue', arguments: {} })).filter(Boolean);
  assert.ok(roDenied.length > 0, 'Guard must deny MCP write on read-only profile');
  assert.ok(roEvalCalls.every(c => c.pol?.mode === 'read-only'), 'Guard evaluation must capture read-only policy');

  // 5. IntakeEngine capability probe + inferRelevantMcpServers use configured servers (and degrade cleanly when absent)
  const intake = new IntakeEngine({ localMcpScope: mockMcpScope }, {});
  const caps = intake.probeEnvironmentCapabilities({ isGitRepo: true }, { providers: [] });
  assert.deepEqual(caps.mcpServers, ['github', 'context7']);
  assert.equal(caps.configuredMcpServers.length, 3);
  assert.equal(caps.configuredMcpServers.filter(s => s.enabled !== false).length, 2);

  const hints = inferRelevantMcpServers('check library docs via context7', null, caps.configuredMcpServers);
  assert.ok(hints.includes('context7'));

  const standaloneIntake = new IntakeEngine(null, {});
  const standaloneCaps = standaloneIntake.probeEnvironmentCapabilities({ isGitRepo: false }, { providers: [] });
  assert.deepEqual(standaloneCaps.mcpServers, []);
  assert.deepEqual(standaloneCaps.configuredMcpServers, []);
});

test('ctx.localAgentHub integration: discovers providers/models without loader snooping and degrades cleanly', async () => {
  let changeCallback = null;
  const hubSvc = {
    listProviders() {
      return [
        { id: 'custom-acp', kind: 'acp', displayName: 'Custom ACP', enabled: true, ready: true, modelCount: 1, supportsSubagent: false },
        { id: 'subagent-hub', kind: 'acp', displayName: 'Hub Subagent', enabled: true, ready: true, modelCount: 1, supportsSubagent: true, subagentProviderName: 'agent-hub:subagent-hub' },
      ];
    },
    getCatalog() {
      return {
        updatedAt: Date.now(),
        providers: {
          'custom-acp': {
            models: [{ id: 'custom-acp-model', name: 'Custom ACP Model', reasoningEfforts: ['medium', 'high'] }],
          },
          'subagent-hub': {
            models: [{ id: 'subagent-model', name: 'Subagent Model' }],
          },
        },
      };
    },
    onChange(cb) {
      changeCallback = cb;
      return () => {};
    },
  };

  const fakeCtx = {
    localAgentHub: hubSvc,
    llm: {
      listProviders: () => [{ id: 'custom-acp', name: 'Custom ACP' }],
      listModels: async id => (id === 'custom-acp' ? [{ id: 'custom-acp-model', name: 'Custom ACP Model' }] : []),
    },
    subagents: {
      getProvider: name => (name === 'agent-hub:subagent-hub' ? { id: name } : null),
    },
    loader: {
      entries() {
        throw new Error('loader.entries() must never be called by ModelCatalogService');
      },
    },
    get(key) {
      return this[key] ?? null;
    },
  };

  const catalogSvc = new ModelCatalogService(fakeCtx);
  catalogSvc.setAgentHubService(hubSvc);
  const catalog = await catalogSvc.listCatalog();
  const modelIds = catalog.models.map(m => `${m.provider}/${m.id}`);
  assert.ok(modelIds.includes('custom-acp/custom-acp-model'));
  assert.ok(modelIds.includes('agent-hub:subagent-hub/subagent-model'));
  const customModel = catalog.models.find(m => m.id === 'custom-acp-model');
  assert.equal(customModel.transportKind, 'external-cli');
  assert.equal(customModel.driver, 'acp');
  assert.equal(typeof changeCallback, 'function');

  // Calling changeCallback pushes fresh hub snapshot safely
  changeCallback({
    providers: [
      { id: 'custom-acp', kind: 'cli', displayName: 'Custom CLI', enabled: true, ready: true, modelCount: 1, supportsSubagent: false },
      { id: 'subagent-hub', kind: 'cli', displayName: 'Hub Subagent Updated', enabled: true, ready: true, modelCount: 1, supportsSubagent: true, subagentProviderName: 'agent-hub:subagent-hub' },
    ],
    catalog: {
      providers: {
        'custom-acp': { models: [{ id: 'custom-acp-model', name: 'Custom ACP Model' }] },
        'subagent-hub': { models: [{ id: 'subagent-cli-model', name: 'Subagent CLI Model' }] },
      },
    },
  });
  const updatedCatalog = await catalogSvc.listCatalog();
  assert.ok(updatedCatalog.models.some(m => m.id === 'subagent-cli-model'));

  // Standalone degradation with null ctx & null hub service
  catalogSvc.setAgentHubService(null);
  const standaloneCatalog = new ModelCatalogService(null);
  const emptyCat = await standaloneCatalog.listCatalog();
  assert.ok(Array.isArray(emptyCat.models));
});

test('ctx.modelPricing integration: resolveModelPricing, estimateUsageCost, readChildSessionMetrics, and standalone fallback', async () => {
  const pricingCtx = {
    modelPricing: {
      resolve(modelId) {
        if (modelId === 'custom-pro-model') {
          return { matched: true, key: 'custom-pro-model', inputPerM: 2, outputPerM: 10, cachedInputPerM: 0.5, currency: 'USD' };
        }
        return { matched: false };
      },
      priceUsage({ model, inputTokens, outputTokens }) {
        if (model === 'custom-pro-model') {
          return { matched: true, totalUsd: (inputTokens * 2 + outputTokens * 10) / 1e6, currency: 'USD' };
        }
        return { matched: false };
      },
    },
    sessionQuery: {
      async observeSession() {
        return {
          projections: {
            values: {
              tokenUsage: {
                uncachedInputTokens: 100_000,
                outputTokens: 20_000,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
              },
            },
          },
        };
      },
    },
  };

  const resolved = resolveModelPricing(pricingCtx, 'custom-pro-model');
  assert.equal(resolved.matched, true);
  assert.equal(resolved.inputPerM, 2);

  const est = estimateUsageCost(pricingCtx, {
    model: 'custom-pro-model',
    usage: { inputTokens: 500_000, outputTokens: 100_000 },
  });
  assert.equal(est.costComplete, true);
  assert.equal(est.source, 'modelPricing');
  assert.ok(Math.abs(est.costUsd - 2.0) < 1e-9);

  const metrics = await readChildSessionMetrics(pricingCtx, 'child-1', undefined, {
    provider: 'custom',
    model: 'custom-pro-model',
  });
  assert.equal(metrics.costComplete, true);
  assert.ok(Math.abs(metrics.costUsd - 0.4) < 1e-9);

  // Standalone fallback (no modelPricing service) returns estimated USD with costComplete: false
  const fallbackEst = estimateUsageCost(null, {
    model: 'claude-sonnet-4-6',
    usage: { inputTokens: 1_000_000, outputTokens: 100_000 },
  });
  assert.equal(fallbackEst.costComplete, false);
  assert.equal(fallbackEst.source, 'agent-factory-fallback');
  assert.ok(Math.abs(fallbackEst.costUsd - 4.5) < 1e-9);

  const tracker = new RunCostTracker({ limitMode: 'none', ctx: pricingCtx });
  tracker.record({
    nodeId: 'n1',
    role: 'builder',
    route: { provider: 'custom', model: 'custom-pro-model' },
    usage: { uncachedInputTokens: 500_000, outputTokens: 100_000, totalTokens: 600_000 },
    costUsd: null,
    costComplete: false,
  });
  assert.ok(Math.abs(tracker.snapshot().totalUsd - 2.0) < 1e-9);
});

test('Cordis slot & prompt section orders match DSH registry (§2.5)', async () => {
  const registeredSections = [];
  const fakeCtx = {
    get(key) {
      if (key === 'systemPrompt') {
        return {
          section(sec) {
            registeredSections.push(sec);
            return () => {};
          },
        };
      }
      return null;
    },
  };
  const fakeService = {
    ctx: fakeCtx,
    getSessionMode: () => ({ armed: false }),
    getSettings: () => ({}),
    getStateSnapshot: async () => ({}),
  };
  registerFactoryPromptSections(fakeCtx, fakeService);

  const byName = Object.fromEntries(registeredSections.map(s => [s.name, s]));
  assert.equal(byName['local-agent-factory:guidance'].order, 2570);
  assert.equal(byName['local-agent-factory:armed'].order, 2575);

  const clientSrc = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  assert.match(clientSrc, /id:\s*['"]agent-factory-popover['"][\s\S]{0,160}order:\s*54\b/);
  assert.doesNotMatch(clientSrc, /id:\s*['"]agent-factory-popover['"][\s\S]{0,160}order:\s*52\b/);
});

test('FactoryService P0/P1 fixes: retryCriticOnly persisted race, bounded maps, and telemetry heartbeat mutex', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'af-service-hardening-'));
  try {
    const tables = new Map();
    const mockDomain = {
      table(name) {
        if (!tables.has(name)) tables.set(name, new Map());
        const map = tables.get(name);
        return {
          get: k => map.get(k),
          put: async (k, v) => { map.set(k, structuredClone(v)); },
          delete: async k => { map.delete(k); },
          keys: () => map.keys(),
        };
      },
      close: async () => {},
    };
    const repo = new DomainFactoryRepository(mockDomain);
    const workerCalls = [];
    const criticCalls = [];
    const executor = {
      async invoke(opts) {
        if (opts.role === 'critic') {
          criticCalls.push(opts);
          const digestMatch = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/i.exec(String(opts.prompt ?? ''));
          return {
            ok: true,
            childId: 'c-critic',
            structured: {
              ...(digestMatch?.[1] ? { digest: digestMatch[1] } : {}),
              verdict: 'pass',
              summary: 'Looks good',
              findings: [],
            },
            rawText: '{"verdict":"pass","summary":"Looks good"}',
          };
        }
        workerCalls.push(opts);
        return {
          ok: true,
          childId: 'c-worker',
          structured: { status: 'complete', summary: 'Worker ran', keyOutputs: [], blockerReason: '' },
          rawText: '{"status":"complete","summary":"Worker ran"}',
        };
      },
    };
    const catalogService = {
      async listCatalog() {
        return {
          providers: [{ id: 'anthropic', available: true }],
          models: [
            { id: 'claude-sonnet-4-6', provider: 'anthropic', available: true, tier: 'argon', transport: 'native' },
            { id: 'claude-opus-4-6', provider: 'anthropic', available: true, tier: 'neon', transport: 'native' },
          ],
          defaultSelection: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
          quotaConnected: false,
          quotaProviders: [],
        };
      },
      getQuotaService: () => null,
      resolveRouteForRole: () => ({ provider: 'anthropic', model: 'claude-sonnet-4-6', effort: 'high' }),
    };
    const service = new FactoryService({
      repository: repo,
      catalogService,
      executor,
      orchestrator: { synthesizePlan: async () => ({}) },
      ctx: { cwd: dir },
    });

    const runId = 'run-retry-critic-1';
    const seedRun = {
      id: runId,
      sessionId: 'sess-retry',
      objective: 'Test retryCriticOnly persisted launch',
      status: 'blocked',
      workspaceRoot: dir,
      isGitRepo: false,
      useWorktrees: false,
      approvalMode: 'auto',
      qualityPreset: 'high',
      interventions: [],
      timeline: [],
      incidents: [],
      artifacts: [],
      events: [],
      createdAt: Date.now() - 5000,
      updatedAt: Date.now() - 1000,
      graph: {
        version: 1,
        workspaceKind: 'artifact',
        nodes: [
          {
            id: 'build-1',
            title: 'Build Stage',
            role: 'builder',
            status: 'blocked',
            dependsOn: [],
            objective: 'Produce deliverable',
            acceptanceCriteria: ['Valid'],
            toolProfile: 'workspace-write',
            isolation: 'none',
            route: { provider: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium' },
            ralph: {
              enabled: true,
              maxRounds: 2,
              checks: [],
              criticRoute: { provider: 'anthropic', model: 'claude-opus-4-6', effort: 'high' },
            },
            outputSummary: 'Worker deliverable ready',
            outputData: { summary: 'Worker deliverable ready' },
            checks: [],
            learnings: [],
            attempts: [],
          },
        ],
        edges: [],
      },
    };
    await repo.saveRun(seedRun);

    const snapshot = await service.retryCriticOnly(runId, 'build-1', {
      hint: 'Re-check deliverable',
    });
    assert.ok(snapshot?.id === runId);
    const finalRun = await service.activePromises.get(runId);
    assert.equal(finalRun.status, 'completed', `stopReason=${finalRun.stopReason}`);
    assert.equal(workerCalls.length, 0, 'retryCriticOnly must NOT re-run worker when persisted run resumes');
    assert.equal(criticCalls.length, 1, 'retryCriticOnly must invoke critic directly');

    for (let i = 0; i < 550; i += 1) {
      service._nextRunEpoch(`run-${i}`);
      service._rememberBoundedMap(service.activeRunBySession, `sess-${i}`, `run-${i}`, 200);
    }
    assert.ok(service.runEpochs.size <= 500, `runEpochs exceeded cap: ${service.runEpochs.size}`);
    assert.ok(service.activeRunBySession.size <= 200, `activeRunBySession exceeded cap: ${service.activeRunBySession.size}`);

    await service.dispose();
    assert.equal(service.runEpochs.size, 0);
    assert.equal(service.activeRunBySession.size, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  // Heartbeat re-entrancy mutex in GraphRunController
  let activeTicks = 0;
  let maxConcurrentTicks = 0;
  let tickCount = 0;
  const ctrl = new GraphRunController({
    run: {
      id: 'hb-run',
      objective: 'Heartbeat test',
      status: 'running',
      interventions: [],
      graph: { nodes: [], edges: [] },
    },
    workspaceRoot: tmpdir(),
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService: null,
    orchestrator: {},
    executor: {},
    ctx: {
      sessionQuery: {
        async observeSession() {
          activeTicks += 1;
          maxConcurrentTicks = Math.max(maxConcurrentTicks, activeTicks);
          tickCount += 1;
          await new Promise(r => setTimeout(r, 80));
          activeTicks -= 1;
          return {
            projections: {
              values: {
                tokenUsage: { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
              },
            },
          };
        },
      },
    },
    onPersist: async () => {},
  });
  ctrl.activeChildSessions.set('child-slow', {
    nodeId: 'n1',
    role: 'builder',
    route: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
  });
  const ac = new AbortController();
  ctrl._startLiveTelemetryHeartbeat(ac.signal, 15);
  await new Promise(r => setTimeout(r, 150));
  ac.abort();
  ctrl._stopLiveTelemetryHeartbeat();
  assert.ok(tickCount >= 1);
  assert.equal(maxConcurrentTicks, 1, 'heartbeat ticks must never overlap concurrently');
});

test('Workspace hardening: check-runner fail-closed, async snapshot, and WorktreeManager safe baselineUntracked materialization', async () => {
  const dir = await initTempGitRepo('af-ws-hardening-');
  try {
    const checkResults = await runChecks(
      [{ name: 'shell-test', kind: 'shell', command: 'echo ok' }],
      { cwd: dir, allowShell: false, allowUnsandboxedShell: true },
    );
    assert.equal(checkResults.length, 1);
    assert.equal(checkResults[0].passed, false);
    assert.equal(checkResults[0].skipped, true);
    assert.equal(checkResults[0].reason, 'shell-disabled');
    assert.equal(checkResults[0].denied, true);

    const snapSource = await readFile(new URL('../core/workspace/snapshot.js', import.meta.url), 'utf8');
    assert.equal(/\bexecFileSync\b/.test(snapSource), false);
    const snap = await snapshotGitWorkspace(dir);
    assert.equal(snap.kind, 'git');

    await writeFile(join(dir, 'unmodified-untracked.txt'), 'baseline-content\n', 'utf8');
    await writeFile(join(dir, 'modified-untracked.txt'), 'before\n', 'utf8');
    await symlink(join(dir, 'README.md'), join(dir, 'link-untracked.txt'));

    const mgr = new WorktreeManager(dir, 'run-wt-baseline');
    const initInfo = await mgr.initialize(new AbortController().signal);
    assert.equal(initInfo.hasBaselineUntracked, true);
    const materializedPaths = mgr.baselineUntrackedFiles.map(f => f.relPath);
    assert.ok(materializedPaths.includes('unmodified-untracked.txt'));
    assert.ok(materializedPaths.includes('modified-untracked.txt'));
    assert.ok(!materializedPaths.includes('link-untracked.txt'));

    const wt = await mgr.createBranchWorktree('n1', new AbortController().signal);
    const wtDir = wt.dir;
    assert.equal(await readFile(join(wtDir, 'unmodified-untracked.txt'), 'utf8'), 'baseline-content\n');
    await assert.rejects(() => readFile(join(wtDir, 'link-untracked.txt'), 'utf8'));

    await writeFile(join(wtDir, 'modified-untracked.txt'), 'after\n', 'utf8');
    await writeFile(join(wtDir, 'new-file.txt'), 'created-in-wt\n', 'utf8');

    const commitRes = await mgr.commitBranchWorktree('n1', 'n1 changes', new AbortController().signal);
    assert.ok(commitRes.changedFiles.includes('modified-untracked.txt'));
    assert.ok(commitRes.changedFiles.includes('new-file.txt'));
    assert.ok(!commitRes.changedFiles.includes('unmodified-untracked.txt'));

    await mgr.prepareIntegrationWorktree(['n1'], new AbortController().signal);
    const delivery = await mgr.deliverIntegration({ mode: 'working-tree' }, new AbortController().signal);
    assert.equal(delivery.applied, true);
    assert.equal(await readFile(join(dir, 'unmodified-untracked.txt'), 'utf8'), 'baseline-content\n');
    assert.equal(await readFile(join(dir, 'modified-untracked.txt'), 'utf8'), 'after\n');
    assert.equal(await readFile(join(dir, 'new-file.txt'), 'utf8'), 'created-in-wt\n');

    await mgr.cleanup(new AbortController().signal);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
