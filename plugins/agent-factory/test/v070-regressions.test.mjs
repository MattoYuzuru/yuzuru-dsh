import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';

import {
  buildScopedResearchAllowList,
  inferRelevantMcpServers,
  withResearchToolScope,
} from '../core/execution/tool-scope.js';
import { DomainFactoryRepository, toSafeStorageKey } from '../core/storage/domain-repository.js';
import { runChecks } from '../core/workspace/check-runner.js';
import { snapshotArtifactWorkspace, snapshotGitWorkspace } from '../core/workspace/snapshot.js';
import { WorktreeManager, safeSlug } from '../core/workspace/worktree-manager.js';
import { NodeExecutor, parseFencedJsonResult } from '../core/execution/node-executor.js';
import { FailoverManager } from '../core/execution/failover-manager.js';
import { GraphRunController, canMutateNodeRoute } from '../core/execution/graph-runtime.js';
import { OrchestratorAgent } from '../core/execution/orchestrator-agent.js';
import { ModelCatalogService } from '../core/catalog/model-catalog.js';
import { RunCostTracker } from '../core/execution/cost-tracker.js';
import { validateAndNormalizeGraph } from '../core/domain/graph-validator.js';
import { DEFAULT_SETTINGS, normalizeModelRoute } from '../core/domain/schemas.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const clientPath = join(__dirname, '..', 'client.js');

function initGitRepo(dir) {
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@local');
  return git;
}

function loadClientPlugin(code) {
  let loaded = null;
  const mockReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: init => ({ current: init }),
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  };
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { loaded = spec; } }, innerWidth: 1280, innerHeight: 800 },
    globalThis: {},
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    URL, Date, Math, JSON, Object, Array, Map, Set, Number, String, Boolean, Promise, structuredClone, encodeURIComponent,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'client.js' });
  return loaded.factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected require: ${id}`);
  });
}

test('v0.7.0 DSH 0.3.0-rc.1: isolate-tools uses restrictable set, guards cua_run_code, and tool-scope grants stay explicit', async () => {
  const { registerHooks } = await import('node:module');
  const stubUrl = 'data:text/javascript,const chain=()=>({default:()=>chain()});export default {object:chain,union:chain,array:chain,string:chain,boolean:chain};';
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/schemastery') return { url: stubUrl, shortCircuit: true };
      return next(specifier, context);
    },
  });
  let applyIsolate;
  try {
    ({ apply: applyIsolate } = await import('../isolate-tools.js'));
  } finally {
    hooks.deregister();
  }

  let restrictedAllow = null;
  const guards = [];
  let createdCb = null;
  const mockCtx = { on: (ev, cb) => { if (ev === 'agent/created') createdCb = cb; } };
  applyIsolate(mockCtx, { mode: 'allow', allow: ['read', 'glob', 'grep', 'structured_output', 'nonexistent_tool'], blockCua: true });
  assert.equal(typeof createdCb, 'function');

  createdCb({
    agent: {
      ctx: {
        tools: {
          names: () => ({
            restrictable: ['read', 'glob', 'grep', 'edit', 'write', 'shell', 'web_search', 'cua_run_code', 'telegram_messages'],
            known: ['read', 'glob', 'grep', 'edit', 'write', 'shell', 'web_search', 'cua_run_code', 'telegram_messages', 'run_code'],
          }),
          restrict(filter) {
            restrictedAllow = filter.allow;
            return () => {};
          },
          guard(fn) {
            guards.push(fn);
            return () => {};
          },
        },
      },
    },
  });

  assert.deepEqual(restrictedAllow, ['read', 'glob', 'grep'], 'Must intersect strictly with restrictable tools and drop unknown names');
  assert.ok(guards.length >= 1, 'Must attach monotonic CUA guard');
  assert.ok(guards[0]({ name: 'cua_run_code' }), 'Guard must deny cua_run_code');
  assert.ok(guards[0]({ name: 'cua_click' }), 'Guard must deny cua_* tools');
  assert.equal(guards[0]({ name: 'read' }), undefined, 'Guard must allow normal tools');

  // tool-scope: keyword hinting is preflight-only; actual grants come from explicit scope
  const allKnown = [
    'read',
    'mcp__telegram-mcp__get_messages', 'mcp__github__list_issues',
    'mcp__chrome-devtools__navigate_page', 'mcp__gmail__search',
  ];
  const chatServers = inferRelevantMcpServers('Summarize messages from Telegram and check my GitHub repos', allKnown);
  const chatPicked = withResearchToolScope(chatServers, () => buildScopedResearchAllowList({ knownNames: allKnown, baseAllow: ['read'] }));
  assert.ok(chatPicked.includes('mcp__telegram-mcp__get_messages'));
  assert.ok(chatPicked.includes('mcp__github__list_issues'));
  assert.equal(chatPicked.includes('mcp__chrome-devtools__navigate_page'), false);

  const mailServers = inferRelevantMcpServers('Check my unread mail in inbox', allKnown);
  const mailOnly = withResearchToolScope(mailServers, () => buildScopedResearchAllowList({ knownNames: allKnown, baseAllow: ['read'] }));
  assert.equal(mailOnly.includes('mcp__chrome-devtools__navigate_page'), false, 'Bare "mail" must NOT inject browser MCP tools');
  assert.equal(mailOnly.includes('mcp__gmail__search'), true);
  // No explicit scope -> no MCP tools at all.
  const noGrant = buildScopedResearchAllowList({ knownNames: allKnown, baseAllow: ['read'] });
  assert.deepEqual(noGrant, ['read']);
});

test('v0.7.0 Storage, CheckRunner (CollectedOutput.text), Snapshot & WorktreeManager shared dirty baseline', async (t) => {
  // 1. DomainFactoryRepository path-safe keys + real boolean delete
  const tables = new Map();
  const makeTable = (name) => {
    const map = new Map();
    tables.set(name, map);
    return {
      get: k => map.get(k),
      put: async (k, v) => {
        if (k.includes(':') || k.includes('..')) throw new Error(`per-record key is not path-safe: ${k}`);
        map.set(k, structuredClone(v));
      },
      delete: async k => map.delete(k),
      keys: () => [...map.keys()],
      entries: () => [...map.entries()].map(([k, v]) => [k, structuredClone(v)]),
    };
  };
  const mockDomain = { table: name => tables.get(name) ?? makeTable(name) };
  const repo = new DomainFactoryRepository(mockDomain);
  assert.ok(!toSafeStorageKey('user:my..bp:123').includes(':'));
  assert.ok(!toSafeStorageKey('user:my..bp:123').includes('..'));
  await repo.saveBlueprint({ id: 'user:colon:bp', name: 'Colon BP', graphTemplate: { nodes: [] } });
  assert.equal(repo.getBlueprint('user:colon:bp')?.name, 'Colon BP');
  assert.equal(await repo.deleteBlueprint('user:colon:bp'), true);
  assert.equal(await repo.deleteBlueprint('user:colon:bp'), false);

  // 2. CheckRunner DSH 0.3.0-rc.1 CollectedOutput.text + runnerFailed + citation traversal guard
  const workDir = await mkdtemp(join(tmpdir(), 'af-v070-chk-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  await writeFile(join(workDir, 'report.md'), 'See [secret](../../etc/passwd) and ok.txt');
  const checks = await runChecks(
    [
      { name: 'shell-rc1', kind: 'shell', command: 'echo ok' },
      { name: 'shell-runner-failed', kind: 'shell', command: 'echo sandbox-err' },
      { name: 'cite-trav', kind: 'citation-check', target: '../../outside.md' },
    ],
    {
      ctx: {
        sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
        shell: {
          sandboxMode: 'workspace-write',
          resolve: spec => spec,
          execute: async spec => ({
            result: async () => (spec.command.includes('sandbox-err')
              ? { exitCode: 0, stdout: { text: 'ok', truncated: false }, stderr: { text: 'runner failed', truncated: false }, sandbox: { mode: 'workspace-write', denied: false, enforcement: 'full', runnerFailed: true } }
              : { exitCode: 0, stdout: { text: 'hello from rc1 CollectedOutput', truncated: false }, stderr: { text: '', truncated: false }, sandbox: { mode: 'workspace-write', denied: false, enforcement: 'full' } }),
          }),
        },
      },
      parent: { session: { id: 'sess-mock' } },
      cwd: workDir,
    },
  );
  assert.equal(checks[0].passed, true);
  assert.match(checks[0].outputTail, /hello from rc1 CollectedOutput/);
  assert.equal(checks[1].passed, false, 'sandbox.runnerFailed must fail check even when exitCode is 0');
  assert.equal(checks[1].runnerFailed, true);
  assert.equal(checks[2].passed, false, 'Path traversal in citation-check target must be rejected');

  // 3. Snapshot: ignores .venv/__pycache__, counts totalBytes accurately, handles unborn Git repo
  const snapDir = await mkdtemp(join(tmpdir(), 'af-v070-snap-'));
  t.after(() => rm(snapDir, { recursive: true, force: true }));
  await mkdir(join(snapDir, '.venv', 'lib'), { recursive: true });
  await writeFile(join(snapDir, '.venv', 'lib', 'junk.py'), 'x'.repeat(2000));
  await writeFile(join(snapDir, 'main.md'), 'hello world');
  const artSnap = await snapshotArtifactWorkspace(snapDir);
  assert.equal(artSnap.fileManifest.some(f => f.path.includes('.venv')), false, '.venv must be ignored');
  assert.equal(artSnap.totalBytes, Buffer.byteLength('hello world'));

  const unbornDir = await mkdtemp(join(tmpdir(), 'af-v070-unborn-'));
  t.after(() => rm(unbornDir, { recursive: true, force: true }));
  initGitRepo(unbornDir);
  await writeFile(join(unbornDir, 'draft.txt'), 'unborn repo file');
  const unbornSnap = await snapshotGitWorkspace(unbornDir);
  assert.ok(unbornSnap.digest && unbornSnap.digest.length === 64, 'Unborn git repo must snapshot cleanly without crashing');

  // 4. WorktreeManager: dirty baseline does NOT double-apply conflict on deliverIntegration() + collision-free safeSlug
  assert.notEqual(safeSlug('node/a'), safeSlug('node_a'), 'safeSlug must avoid collisions on normalized punctuation');
  const gitRepo = await mkdtemp(join(tmpdir(), 'af-v070-wt-'));
  t.after(() => rm(gitRepo, { recursive: true, force: true }));
  const git = initGitRepo(gitRepo);
  await writeFile(join(gitRepo, 'base.txt'), 'line1\n');
  git('add', 'base.txt');
  git('commit', '-qm', 'initial');
  // Pre-existing uncommitted dirty user edit!
  await writeFile(join(gitRepo, 'base.txt'), 'line1\nuser-dirty-wip\n');

  const wm = new WorktreeManager(gitRepo, 'run-dirty-070');
  const initInfo = await wm.initialize();
  assert.equal(initInfo.hasBaselinePatch, true);
  assert.notEqual(initInfo.effectiveBaseHead, initInfo.baseHead, 'Dirty repo must create shared effectiveBaseHead commit');

  const b1 = await wm.createBranchWorktree('b1');
  assert.match(await readFile(join(b1.dir, 'base.txt'), 'utf8'), /user-dirty-wip/);
  await writeFile(join(b1.dir, 'feature.txt'), 'new feature\n');
  await wm.commitBranchWorktree('b1', 'add feature');

  const prep = await wm.prepareIntegrationWorktree(['b1']);
  assert.equal(prep.clean, true);
  const delivery = await wm.deliverIntegration({ mode: 'working-tree' });
  assert.equal(delivery.applied, true);
  assert.equal(await readFile(join(gitRepo, 'base.txt'), 'utf8'), 'line1\nuser-dirty-wip\n', 'Dirty baseline must stay intact without double-apply conflict');
  assert.equal(await readFile(join(gitRepo, 'feature.txt'), 'utf8'), 'new feature\n');
  await wm.cleanup();
});

test('v0.7.0 NodeExecutor string diagnostic + parseFencedJsonResult + normalizeModelRoute transport reset', () => {
  // String-aware JSON extractor must not choke on braces inside JSON string values
  const parsed = parseFencedJsonResult('Here is output:\n{"status":"complete","summary":"Fixed {braces} in template","keyOutputs":["a.js"]}');
  assert.equal(parsed?.status, 'complete');
  assert.equal(parsed?.summary, 'Fixed {braces} in template');

  // normalizeModelRoute must NOT inherit stale external-cli transport when provider changes
  const prev = { provider: 'codex', model: 'gpt-6.2-sol', transport: 'external-cli', reasoningEffort: 'high' };
  const swapped = normalizeModelRoute({ provider: 'zai-54', model: 'glm-5.4' }, prev);
  assert.equal(swapped.provider, 'zai-54');
  assert.equal(swapped.transport, 'auto', 'Changing provider without explicit transport must reset transport to auto');
});

test('v0.7.0 Live & Paused Route Editing: swap critic while worker runs (zero disruption), batch_swap_routes, retry_critic_only', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'af-v070-swap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Validate canMutateNodeRoute matrix
  const runningWorker = { id: 'n1', title: 'N1', status: 'running', currentPhase: { phase: 'worker' }, ralph: { enabled: true } };
  assert.equal(canMutateNodeRoute(runningWorker, 'critic', 'in-place').allowed, true);
  assert.equal(canMutateNodeRoute(runningWorker, 'critic', 'in-place').effect, 'in-place-before-critic');
  assert.equal(canMutateNodeRoute(runningWorker, 'worker', 'in-place').allowed, false);
  assert.equal(canMutateNodeRoute(runningWorker, 'worker', 'next-round').allowed, true);

  const runningCritic = { id: 'n1', title: 'N1', status: 'running', currentPhase: { phase: 'critic' }, ralph: { enabled: true } };
  assert.equal(canMutateNodeRoute(runningCritic, 'critic', 'in-place').allowed, false);
  assert.equal(canMutateNodeRoute(runningCritic, 'critic', 'retry-critic').allowed, true);

  const pendingNode = { id: 'n2', title: 'N2', status: 'pending', ralph: { enabled: true } };
  assert.equal(canMutateNodeRoute(pendingNode, 'worker', 'in-place').allowed, true);
  assert.equal(canMutateNodeRoute(pendingNode, 'critic', 'in-place').allowed, true);

  // 2. Live E2E: swap criticRoute of n1 + routes of pending n2 while n1 worker is actively running!
  let releaseWorker1;
  const worker1Started = new Promise(resolve => {
    releaseWorker1 = resolve;
  });
  let worker1Finish;
  const worker1Gate = new Promise(resolve => {
    worker1Finish = resolve;
  });

  let n1WorkerInvocations = 0;
  let n1CriticRouteSeen = null;
  let n2WorkerRouteSeen = null;
  let n2CriticRouteSeen = null;

  const exec = new NodeExecutor(null, {
    customInvoke: async ({ role, label, route, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (label.includes('Stage One') && role === 'builder') {
        n1WorkerInvocations++;
        releaseWorker1();
        await worker1Gate;
        await writeFile(join(cwd, 'one.js'), 'export const one = 1;\n');
        return { ok: true, structured: { status: 'complete', summary: 'One built', keyOutputs: ['one.js'], blockerReason: '' } };
      }
      if (label.includes('Stage One') && role === 'critic') {
        n1CriticRouteSeen = route;
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Critic approved', findings: [] } };
      }
      if (label.includes('Stage Two') && role === 'builder') {
        n2WorkerRouteSeen = route;
        await writeFile(join(cwd, 'two.js'), 'export const two = 2;\n');
        return { ok: true, structured: { status: 'complete', summary: 'Two built', keyOutputs: ['two.js'], blockerReason: '' } };
      }
      if (label.includes('Stage Two') && role === 'critic') {
        n2CriticRouteSeen = route;
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Two approved', findings: [] } };
      }
      throw new Error(`Unexpected invoke: ${role} ${label}`);
    },
  });

  const graph = validateAndNormalizeGraph({
    title: 'Live Swap Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orch', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      {
        id: 'n1', title: 'Stage One', role: 'builder', objective: 'Build one', isolation: 'artifact-subdir', dependsOn: ['orchestrator'],
        route: { provider: 'zai-54', model: 'glm-5.4' },
        ralph: { enabled: true, maxRounds: 2, criticRoute: { provider: 'antigravity', model: 'claude-opus-5-5' }, checks: [] },
      },
      {
        id: 'n2', title: 'Stage Two', role: 'builder', objective: 'Build two', isolation: 'artifact-subdir', dependsOn: ['n1'],
        route: { provider: 'zai-54', model: 'glm-5.4' },
        ralph: { enabled: true, maxRounds: 2, criticRoute: { provider: 'antigravity', model: 'claude-opus-5-5' }, checks: [] },
      },
    ],
  });

  const run = {
    id: 'run-live-swap', sessionId: 's-swap', objective: 'Live swap', criteria: [],
    status: 'planning', approvalMode: 'auto', qualityPreset: 'balanced', useWorktrees: false,
    graph, interventions: [], incidents: [], timeline: [], pendingQuestions: [],
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  const catalogService = new ModelCatalogService(null);
  const ctrl = new GraphRunController({
    run, workspaceRoot: dir, isGitRepo: false,
    catalog: { providers: [], models: [] }, catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: exec }),
    executor: exec,
    settings: { ...DEFAULT_SETTINGS },
  });

  const runPromise = ctrl.execute();
  await worker1Started;

  // Swap n1's CRITIC live while n1's WORKER is running (zero disruption!)
  ctrl.swapNodeRoute('n1', { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high' }, { target: 'critic', applyMode: 'in-place' });
  // Batch swap upcoming pending stage n2's worker & critic while n1 is still running!
  ctrl.batchSwapRoutes([
    { nodeId: 'n2', target: 'worker', route: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' } },
    { nodeId: 'n2', target: 'critic', route: { provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'xhigh' } },
  ]);

  worker1Finish();
  const done = await runPromise;
  assert.equal(done.status, 'completed');
  assert.equal(n1WorkerInvocations, 1, 'Live critic swap must NEVER interrupt or respawn the running worker!');
  assert.equal(n1CriticRouteSeen?.model, 'gpt-6.3-astra', 'Stage D must dynamically pick up live-swapped criticRoute!');
  assert.equal(n2WorkerRouteSeen?.model, 'deepseek-v4-pro', 'batchSwapRoutes must update pending worker route');
  assert.equal(n2CriticRouteSeen?.model, 'gemini-4-neon', 'batchSwapRoutes must update pending critic route');
});

test('v0.7.0 Autonomous Zero-Loss Continuity & Adaptive-Effort Equivalent-Peer Failover + Disk Checkpoints', async (t) => {
  const runDir = await mkdtemp(join(tmpdir(), 'af-v070-fm-'));
  t.after(() => rm(runDir, { recursive: true, force: true }));

  const fm = new FailoverManager();
  const catalog = {
    models: [
      {
        provider: 'p-main', id: 'flagship-a', name: 'Flagship A', transportKind: 'native-spawn',
        contextWindow: 200_000, maxTokens: 32_768,
        efforts: [{ id: 'medium' }, { id: 'high' }, { id: 'xhigh' }], defaultEffort: 'high',
        benchmarks: { coding: 97, reasoning: 97, review: 96, research: 95, writing: 94, speed: 75, overall: 96, tier: 'flagship', family: 'family-a' },
        quota: { id: 'p-main', status: 'ok', remainingPercent: 80 },
      },
      {
        // Exact same model on a second healthy provider -> must win Stage 1!
        provider: 'p-alt', id: 'flagship-a', name: 'Flagship A (Alt)', transportKind: 'native-spawn',
        contextWindow: 200_000, maxTokens: 65_536,
        efforts: [{ id: 'medium' }, { id: 'high' }, { id: 'xhigh' }], defaultEffort: 'high',
        benchmarks: { coding: 97, reasoning: 97, review: 96, research: 95, writing: 94, speed: 75, overall: 96, tier: 'flagship', family: 'family-a' },
        quota: { id: 'p-alt', status: 'ok', remainingPercent: 90 },
      },
      {
        // Equivalent peer ~8 pts weaker -> must get adaptive effort bump (+1/+2)!
        provider: 'p-peer', id: 'peer-strong', name: 'Peer Strong', transportKind: 'native-spawn',
        contextWindow: 200_000, maxTokens: 65_536,
        efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }], defaultEffort: 'medium',
        benchmarks: { coding: 89, reasoning: 89, review: 88, research: 88, writing: 88, speed: 84, overall: 88, tier: 'strong', family: 'family-b' },
        quota: { id: 'p-peer', status: 'ok', remainingPercent: 85 },
      },
      {
        // Weak fast model (>12 gap, fast tier) -> rejected under equivalent-only, allowed under allow-downgrade!
        provider: 'p-fast', id: 'tiny-fast', name: 'Tiny Fast', transportKind: 'native-spawn',
        contextWindow: 128_000, maxTokens: 16_384,
        efforts: [{ id: 'low' }, { id: 'medium' }], defaultEffort: 'low',
        benchmarks: { coding: 72, reasoning: 70, review: 68, research: 72, writing: 72, speed: 98, overall: 72, tier: 'fast', family: 'family-c' },
        quota: { id: 'p-fast', status: 'ok', remainingPercent: 100 },
      },
    ],
  };

  // Differentiated cooldown: rate-limit is per-model (does NOT exhaust sibling models in same pool!)
  fm.markFailure({ provider: 'p-main', model: 'flagship-a' }, catalog, { failureKind: 'rate-limit', reason: '429 Too Many Requests' });
  assert.equal(fm.isExhausted({ provider: 'p-main', model: 'flagship-a' }, catalog), true);
  assert.equal(fm.isExhausted({ provider: 'p-alt', model: 'flagship-a' }, catalog), false);

  // Stage 1: Same model on alt provider wins immediately
  const s1 = fm.evaluatePeerReplacement({
    failedRoute: { provider: 'p-main', model: 'flagship-a', reasoningEffort: 'medium' },
    role: 'builder', catalog, failureKind: 'rate-limit', autoFailoverPolicy: 'equivalent-only',
  });
  assert.equal(s1.replacement?.provider, 'p-alt');
  assert.equal(s1.replacement?.model, 'flagship-a');

  // Stage 2: Exclude p-alt via attemptedRoutes -> chooses equivalent peer-strong with adaptive effort bump!
  const s2 = fm.evaluatePeerReplacement({
    failedRoute: { provider: 'p-main', model: 'flagship-a', reasoningEffort: 'medium' },
    role: 'builder', catalog, failureKind: 'quota-exhausted',
    attemptedRoutes: new Set(['p-main/flagship-a', 'p-alt/flagship-a']),
    autoFailoverPolicy: 'equivalent-only',
  });
  assert.equal(s2.replacement?.provider, 'p-peer');
  assert.equal(s2.replacement?.model, 'peer-strong');
  assert.ok(s2.effortCompensation?.steps >= 1, 'Weaker peer must automatically boost reasoningEffort');
  assert.ok(['high', 'xhigh'].includes(s2.replacement?.reasoningEffort), `Expected boosted effort, got ${s2.replacement?.reasoningEffort}`);

  // Stage 3: Only tiny-fast remains -> equivalent-only pauses cleanly with bestDowngradeCandidate!
  const s3Eq = fm.evaluatePeerReplacement({
    failedRoute: { provider: 'p-main', model: 'flagship-a', reasoningEffort: 'high' },
    role: 'builder', catalog, failureKind: 'quota-exhausted',
    attemptedRoutes: new Set(['p-main/flagship-a', 'p-alt/flagship-a', 'p-peer/peer-strong']),
    autoFailoverPolicy: 'equivalent-only',
  });
  assert.equal(s3Eq.replacement, null);
  assert.equal(s3Eq.reason, 'no-equivalent-peer');
  assert.equal(s3Eq.bestDowngradeCandidate?.model, 'tiny-fast');

  // Same scenario under allow-downgrade succeeds automatically!
  const s3Down = fm.evaluatePeerReplacement({
    failedRoute: { provider: 'p-main', model: 'flagship-a', reasoningEffort: 'high' },
    role: 'builder', catalog, failureKind: 'quota-exhausted',
    attemptedRoutes: new Set(['p-main/flagship-a', 'p-alt/flagship-a', 'p-peer/peer-strong']),
    autoFailoverPolicy: 'allow-downgrade',
  });
  assert.equal(s3Down.replacement?.model, 'tiny-fast');

  // Atomic disk continuation checkpoint round-trip
  const written = await fm.writeContinuationCheckpoint(runDir, {
    runId: 'run-cp', nodeId: 'builder-1', attempt: 2, target: 'worker',
    failureKind: 'quota-exhausted', failedRoute: { provider: 'p-main', model: 'flagship-a' },
    replacementRoute: s2.replacement, writtenFiles: ['src/index.js'],
  });
  assert.ok(written?.path?.endsWith('builder-1-att2.json'));
  const readBack = await fm.readContinuationCheckpoint(written.path);
  assert.equal(readBack?.runId, 'run-cp');
  assert.deepEqual(readBack?.writtenFiles, ['src/index.js']);
});

test('v0.7.0 CostTracker finalizeInFlight + Client v0.7.0 readableZoom, error humanizer, store sync & new UI components', async () => {
  // 1. RunCostTracker finalizeInFlight preserves spend on cancel/stop & recordRespawn tracks count
  const ct = new RunCostTracker({ limitMode: 'api-usd', budgetUsd: 10 });
  ct.setInFlightOverlay('child-1', {
    nodeId: 'b1', role: 'builder', route: { provider: 'p', model: 'm' },
    usage: { uncachedInputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
    costUsd: 0.04, costComplete: true, durationMs: 5000,
  });
  ct.recordRespawn('b1');
  ct.finalizeInFlight();
  const snap = ct.snapshot();
  assert.equal(snap.buckets.totalTokens, 1500, 'finalizeInFlight must fold active in-flight tokens into durable totals');
  assert.ok(snap.totalUsd >= 0.04, 'finalizeInFlight must fold active in-flight USD into durable totals');
  assert.equal(snap.byNode.b1.respawns, 1);

  // 2. Client v0.7.0 helpers, store race guard & UI component smoke renders
  const code = await readFile(clientPath, 'utf8');
  const plugin = loadClientPlugin(code);
  const ruT = k => plugin.LOCALES.ru[k] ?? k;

  // Adaptive readableZoom on 20-node graph inside 360px Right Dock
  const zb = plugin.computeReadableZoomBounds({ x: 0, y: 0, w: 3200, h: 1400 }, { width: 360, height: 500 }, 'LR');
  assert.ok(zb.readableZoom > 4, `Expected readableZoom > 4 on 3200px graph in 360px dock, got ${zb.readableZoom}`);
  assert.ok(zb.maxZoom > zb.readableZoom, 'maxZoom must dynamically exceed readableZoom');

  // humanizeErrorMessage formats external CLI / INVALID_REQUEST / context-overflow cleanly
  assert.match(plugin.humanizeErrorMessage('INVALID_REQUEST: bad role', 'en'), /INVALID_REQUEST/);
  assert.match(plugin.humanizeErrorMessage('context_length_exceeded', 'ru'), /контекстного окна/i);
  assert.match(plugin.humanizeErrorMessage('spawn codex ENOENT', 'en'), /unavailable/i);

  // Store: RAF cost:tick does NOT drop in-flight runAction response, and swapNodeRoute/batchSwapRoutes/retryCriticOnly forward exact payloads
  const sentBodies = [];
  let resolveAction;
  const store = new plugin.FactoryClientStore({
    fetchImpl: async (_url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null;
      sentBodies.push(body);
      if (body?.action === 'pause') {
        return await new Promise(res => { resolveAction = res; });
      }
      return { ok: true, json: async () => ({ ok: true, run: { id: 'r1', status: 'running', updatedAt: 10, graph: { nodes: [] } } }) };
    },
  });
  store.upsertRun({ id: 'r1', status: 'running', updatedAt: 10, telemetry: { totalUsd: 0.1 } });
  const pausePromise = store.runAction({ action: 'pause', runId: 'r1' });
  // Simulate RAF cost:tick while pause HTTP request is in-flight!
  store.onEvent({ type: 'cost:tick', payload: { runId: 'r1', totalUsd: 0.2 } });
  resolveAction({ ok: true, json: async () => ({ ok: true, run: { id: 'r1', status: 'paused', updatedAt: 10 } }) });
  const pausedRes = await pausePromise;
  assert.equal(pausedRes.status, 'paused', 'cost:tick RAF paint must NOT drop runAction response');
  assert.equal(store.state.runsById.r1.status, 'paused');

  await store.swapNodeRoute('r1', 'n1', { provider: 'codex', model: 'gpt-6.3-astra' }, { target: 'critic', applyMode: 'in-place' });
  await store.batchSwapRoutes('r1', [{ nodeId: 'n2', target: 'worker', route: { provider: 'zai-54', model: 'glm-5.4' } }]);
  await store.retryCriticOnly('r1', 'n1');
  assert.equal(sentBodies[1].action, 'swap_node_route');
  assert.equal(sentBodies[1].target, 'critic');
  assert.equal(sentBodies[2].action, 'batch_swap_routes');
  assert.equal(Array.isArray(sentBodies[2].updates), true, 'Client must send the canonical updates array');
  assert.equal(sentBodies[2].updates.length, 1);
  assert.equal(sentBodies[3].action, 'retry_critic_only');
  store.dispose();
  assert.equal(Object.keys(store.state.runsById).length, 0, 'dispose() must release runsById cache');

  // Smoke render new v0.7.0 components without throwing
  const sampleRun = {
    id: 'r-ui', status: 'running', qualityPreset: 'balanced',
    graph: {
      nodes: [
        { id: 'n1', title: 'Builder 1', role: 'builder', status: 'running', currentPhase: { phase: 'worker' }, route: { provider: 'zai-54', model: 'glm-5.4' }, ralph: { enabled: true, criticRoute: { provider: 'codex', model: 'gpt-6.3-astra' } }, attempts: [] },
        { id: 'n2', title: 'Reviewer', role: 'reviewer', status: 'pending', route: { provider: 'antigravity', model: 'gemini-4-neon' }, ralph: { enabled: true }, attempts: [] },
      ],
    },
  };
  assert.ok(plugin.StageRouteEditor({ run: sampleRun, node: sampleRun.graph.nodes[0], catalog: { providers: [], models: [] }, t: ruT }));
  assert.ok(plugin.UpcomingLineupDrawer({ run: sampleRun, catalog: { providers: [], models: [] }, t: ruT }));
  assert.ok(plugin.HitlQueueCard({ questions: [{ id: 'q1', nodeId: 'n1', question: 'Approve?', options: ['Yes', 'No'] }], t: ruT }));
  assert.ok(plugin.ArtifactPreviewBody({ file: { name: 'a.json', language: 'json', content: '{"ok":true}' }, relPath: 'a.json', t: ruT }));
  assert.ok(plugin.CollapsibleSection({ title: 'Test', defaultOpen: true, children: 'Body' }));
});
