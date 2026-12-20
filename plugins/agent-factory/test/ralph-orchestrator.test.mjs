import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateAndNormalizeGraph } from '../core/domain/graph-validator.js';
import { DEFAULT_SETTINGS } from '../core/domain/schemas.js';
import { ModelCatalogService } from '../core/catalog/model-catalog.js';
import { NodeExecutor } from '../core/execution/node-executor.js';
import { OrchestratorAgent } from '../core/execution/orchestrator-agent.js';
import { GraphRunController } from '../core/execution/graph-runtime.js';

// Unit tests exercise real local shell checks without a DSH Host; production flow
// never enables this explicit test-only opt-in and fails closed without the sandbox.
class TestGraphRunController extends GraphRunController {
  constructor(options = {}) {
    super({ allowUnsandboxedShell: true, ...options });
  }
}

function initGitRepo(cwd) {
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'init');
  return git;
}

test('GraphRunController E2E: Review/Edit -> Parallel Worktrees -> Ralph Loopback -> Kill & Respawn -> Conflict Integrator Delivery', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'af-e2e-git-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  await writeFile(join(repo, 'routes.js'), 'export const routes = [\n  "/health",\n];\n');
  await writeFile(join(repo, 'package.json'), JSON.stringify({
    name: 'mini-app',
    type: 'module',
    scripts: { test: 'node -e "import(\'./routes.js\').then(m => { if (!m.routes.includes(\'/health\')) process.exit(1); })"' },
  }));
  git('add', 'routes.js', 'package.json');
  git('-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'base');

  const events = [];
  const counts = { auth: 0, authCritic: 0, queue: 0, queueCritic: 0, integrator: 0, integratorCritic: 0, interventions: 0 };

  const executor = new NodeExecutor(null, {
    customInvoke: async ({ role, label, cwd, prompt }) => {
      const digestMatch = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt);
      const digest = digestMatch?.[1] ?? 'none';

      if (role === 'orchestrator' && label.includes('Intervene')) {
        counts.interventions++;
        return {
          ok: true,
          structured: {
            action: 'kill_and_respawn',
            rationale: 'Queue builder stagnated on attempt 1; respawning fresh with upgraded effort.',
            lesson: 'Write both queue.js and register /queue inside routes.js.',
            targetNodeIds: ['builder-queue'],
            newEffort: 'high',
          },
          usage: { uncachedInputTokens: 200, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.002,
        };
      }

      if (role === 'builder' && label.includes('Auth Builder')) {
        counts.auth++;
        if (counts.auth === 1) {
          await writeFile(join(cwd, 'auth.js'), 'export const auth = () => false;\n');
        } else {
          // Round 2 fixes the bug flagged by Blind Critic AND updates routes.js
          assert.match(prompt, /auth\(\) always returns false/);
          await writeFile(join(cwd, 'auth.js'), 'export const auth = () => true;\n');
          await writeFile(join(cwd, 'routes.js'), 'export const routes = [\n  "/health",\n  "/auth",\n];\n');
        }
        return {
          ok: true,
          structured: { status: 'complete', summary: `Auth round ${counts.auth}`, keyOutputs: ['auth.js', 'routes.js'], blockerReason: '' },
          usage: { uncachedInputTokens: 400, outputTokens: 150, cacheReadTokens: 200, cacheWriteTokens: 0 },
          costUsd: 0.005,
        };
      }

      if (role === 'critic' && label.includes('Auth Builder')) {
        counts.authCritic++;
        // Blind critic must NOT see builder's summary text directly!
        assert.equal(prompt.includes('Auth round 1'), false);
        if (counts.authCritic === 1) {
          return {
            ok: true,
            structured: {
              digest,
              verdict: 'changes-requested',
              summary: 'Bug found in auth.js',
              findings: [{ severity: 'blocking', path: 'auth.js', line: 1, evidence: 'auth() always returns false', suggestion: 'Return true and register /auth route' }],
            },
            usage: { uncachedInputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
            costUsd: 0.004,
          };
        }
        return {
          ok: true,
          structured: { digest, verdict: 'pass', summary: 'Auth verified', findings: [] },
          usage: { uncachedInputTokens: 300, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.003,
        };
      }

      if (role === 'builder' && label.includes('Queue Builder')) {
        counts.queue++;
        if (counts.queue === 1) {
          // Attempt 1 makes NO file changes -> triggers stagnation blocker -> Orchestrator Kill & Respawn!
          return {
            ok: true,
            structured: { status: 'complete', summary: 'Stuck attempt', keyOutputs: [], blockerReason: '' },
            usage: { uncachedInputTokens: 250, outputTokens: 90, cacheReadTokens: 0, cacheWriteTokens: 0 },
            costUsd: 0.003,
          };
        }
        // Run #2 · fresh receives the Orchestrator lesson in LEARNINGS!
        assert.match(prompt, /Write both queue\.js and register \/queue/);
        await writeFile(join(cwd, 'queue.js'), 'export const queue = [];\n');
        // Deliberately edit same lines of routes.js -> triggers REAL Git 3-way merge conflict for Integrator!
        await writeFile(join(cwd, 'routes.js'), 'export const routes = [\n  "/health",\n  "/queue",\n];\n');
        return {
          ok: true,
          structured: { status: 'complete', summary: 'Queue implemented fresh', keyOutputs: ['queue.js', 'routes.js'], blockerReason: '' },
          usage: { uncachedInputTokens: 400, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.005,
        };
      }

      if (role === 'critic' && label.includes('Queue Builder')) {
        counts.queueCritic++;
        return {
          ok: true,
          structured: { digest, verdict: 'pass', summary: 'Queue verified', findings: [] },
          usage: { uncachedInputTokens: 300, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.003,
        };
      }

      if (role === 'integrator') {
        counts.integrator++;
        // Verify Integrator received the real conflict bundle!
        assert.match(prompt, /TEXTUAL MERGE CONFLICTS DETECTED/);
        assert.match(prompt, /routes\.js/);
        await writeFile(join(cwd, 'routes.js'), 'export const routes = [\n  "/health",\n  "/auth",\n  "/queue",\n];\n');
        return {
          ok: true,
          structured: { status: 'complete', summary: 'Merged both branches cleanly', keyOutputs: ['routes.js', 'auth.js', 'queue.js'], blockerReason: '' },
          usage: { uncachedInputTokens: 500, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.007,
        };
      }

      if (role === 'critic' && label.includes('Integration Judge')) {
        counts.integratorCritic++;
        return {
          ok: true,
          structured: { digest, verdict: 'pass', summary: 'Unified merge approved', findings: [] },
          usage: { uncachedInputTokens: 350, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.004,
        };
      }

      throw new Error(`Unexpected invoke: role=${role}, label=${label}`);
    },
  });

  const graph = validateAndNormalizeGraph({
    title: 'Parallel Conflict-Resolving Service',
    workspaceKind: 'git',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coordinate', dependsOn: [] },
      {
        id: 'builder-auth',
        title: 'Auth Builder',
        role: 'builder',
        objective: 'Implement auth',
        isolation: 'git-worktree',
        dependsOn: ['orchestrator'],
        route: { provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'low' },
        ralph: { enabled: true, maxRounds: 3, criticRoute: { provider: 'codex', model: 'gpt-6.2', reasoningEffort: 'high' }, checks: [{ kind: 'shell', name: 'npm test', command: 'npm test' }] },
      },
      {
        id: 'builder-queue',
        title: 'Queue Builder',
        role: 'builder',
        objective: 'Implement queue',
        isolation: 'git-worktree',
        dependsOn: ['orchestrator'],
        route: { provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'low' },
        ralph: { enabled: true, maxRounds: 3, criticRoute: { provider: 'codex', model: 'gpt-6.2', reasoningEffort: 'high' }, checks: [{ kind: 'shell', name: 'npm test', command: 'npm test' }] },
      },
    ],
  }, { autoWireIntegrator: true });

  const catalogService = new ModelCatalogService(null);
  const orchestrator = new OrchestratorAgent({ catalogService, executor });

  const run = {
    id: 'run-e2e-1',
    sessionId: 'sess-1',
    objective: 'Build auth + queue with conflict resolution',
    criteria: ['All routes merged cleanly'],
    status: 'planning',
    approvalMode: 'review',
    qualityPreset: 'balanced',
    useWorktrees: true,
    graph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const controller = new TestGraphRunController({
    run,
    workspaceRoot: repo,
    isGitRepo: true,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator,
    executor,
    settings: { ...DEFAULT_SETTINGS, worktreeDeliveryMode: 'working-tree' },
    onEvent: (type, payload) => events.push({ type, payload }),
  });

  // Start execution in background -> pauses cleanly at awaiting-approval!
  const donePromise = controller.execute();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(run.status, 'awaiting-approval');

  // Edit plan live before approving (upgrade Auth Builder effort to medium)
  const edited = structuredClone(run.graph);
  edited.nodes.find(n => n.id === 'builder-auth').route.reasoningEffort = 'medium';
  await controller.approve(edited);

  const finalRun = await donePromise;
  assert.equal(finalRun.status, 'completed');
  assert.equal(counts.auth, 2);
  assert.equal(counts.queue, 2);
  assert.equal(counts.interventions, 1);
  assert.equal(counts.integrator, 1);

  // Verify the queue builder recorded Kill & Respawn fresh history + upgraded effort!
  const qNode = finalRun.graph.nodes.find(n => n.id === 'builder-queue');
  assert.equal(qNode.attempts.length, 2);
  assert.equal(qNode.attempts[0].status, 'killed');
  assert.equal(qNode.attempts[0].killedBy, 'orchestrator');
  assert.equal(qNode.attempts[1].status, 'passed');
  assert.equal(qNode.route.reasoningEffort, 'high');

  // Verify real delivered files in target Git repo (both branches cleanly merged!)
  const mergedRoutes = await readFile(join(repo, 'routes.js'), 'utf8');
  assert.match(mergedRoutes, /"\/auth"/);
  assert.match(mergedRoutes, /"\/queue"/);
  assert.match(await readFile(join(repo, 'auth.js'), 'utf8'), /return|=> true/);
  assert.match(await readFile(join(repo, 'queue.js'), 'utf8'), /export const queue/);

  // Verify scorecard & telemetry
  assert.equal(finalRun.scorecard.defectsCaughtByCritic, 1);
  assert.equal(finalRun.scorecard.totalRespawns, 1);
  assert.ok(finalRun.telemetry.totalUsd > 0.03);
  assert.ok(events.some(e => e.type === 'blocker:escalated'));
  assert.ok(events.some(e => e.type === 'intervention'));
  assert.ok(events.some(e => e.type === 'integration:delivered'));
});

test('GraphRunController supports live split_node, insert_scout, and HITL ask_user interventions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-int-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let mode = 'insert_scout';
  let scoutRan = false;
  let workerRuns = 0;

  const executor = new NodeExecutor(null, {
    customInvoke: async ({ role, label, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';

      if (role === 'orchestrator' && label.includes('Intervene')) {
        if (mode === 'insert_scout') {
          mode = 'ask_user';
          return {
            ok: true,
            structured: {
              action: 'insert_scout',
              rationale: 'Missing domain definitions',
              lesson: 'Wait for scout findings',
              targetNodeIds: ['worker-1'],
              scoutObjective: 'Inspect domain requirements',
            },
          };
        }
        return {
          ok: true,
          structured: {
            action: 'ask_user',
            rationale: 'Need target currency decision',
            lesson: 'Use user-selected currency',
            targetNodeIds: ['worker-1'],
            questionForUser: 'Should prices use USD or EUR?',
          },
        };
      }

      if (role === 'scout') {
        scoutRan = true;
        return { ok: true, structured: { status: 'complete', summary: 'Found schema spec', deliverable: 'Fields: id, amount', artifacts: [], blockerReason: '' } };
      }

      if (role === 'builder') {
        workerRuns++;
        if (workerRuns === 1) {
          return { ok: true, structured: { status: 'blocked', summary: 'Missing schema', keyOutputs: [], blockerReason: 'Need schema scout' } };
        }
        if (workerRuns === 2) {
          assert.equal(scoutRan, true);
          return { ok: true, structured: { status: 'blocked', summary: 'Ambiguous currency', keyOutputs: [], blockerReason: 'USD or EUR?' } };
        }
        assert.match(prompt, /Use EUR/);
        await writeFile(join(cwd, 'output.txt'), 'Currency: EUR\n');
        return { ok: true, structured: { status: 'complete', summary: 'Done with EUR', keyOutputs: ['output.txt'], blockerReason: '' } };
      }

      if (role === 'critic') {
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Approved', findings: [] } };
      }

      throw new Error(`Unexpected role ${role}`);
    },
  });

  const graph = validateAndNormalizeGraph({
    title: 'Dynamic Mutation & HITL Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'worker-1', title: 'Report Writer', role: 'builder', objective: 'Write report', isolation: 'artifact-subdir', dependsOn: ['orchestrator'], ralph: { enabled: true, maxRounds: 3, checks: [] } },
    ],
  });

  const run = {
    id: 'run-hitl-1',
    sessionId: 'sess-2',
    objective: 'Produce report',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const catalogService = new ModelCatalogService(null);
  const controller = new TestGraphRunController({
    run,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor }),
    executor,
    settings: DEFAULT_SETTINGS,
    onEvent: (type, payload) => {
      if (type === 'hitl:question') {
        setTimeout(() => controller.answerHitl(payload.nodeId, 'Use EUR'), 15);
      }
    },
  });

  const finalRun = await controller.execute();
  assert.equal(finalRun.status, 'completed');
  assert.equal(scoutRan, true);
  assert.equal(workerRuns, 3);
  assert.ok(finalRun.graph.nodes.some(n => n.role === 'scout'), 'Inserted scout node should be present on live graph');
});

test('Regression: killRespawnNode avoids double execution on blocked node, wakes scheduler immediately, deduplicates learnings, sets null gatePassRate with 0 checks, emits node phases, and clears active edges', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-killrespawn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let releaseSlow;
  const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  let flakyRuns = 0;
  let downstreamRan = false;
  const observedPhases = [];

  const executor = new NodeExecutor(null, {
    customInvoke: async ({ role, label, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';

      if (role === 'orchestrator' && label.includes('Intervene')) {
        // Return identical lesson twice then stop so we also test deduplication!
        if (flakyRuns < 3) {
          return {
            ok: true,
            structured: {
              action: 'kill_and_respawn',
              rationale: 'Retry flaky node',
              lesson: 'Ensure output file is written cleanly',
              targetNodeIds: ['flaky'],
            },
          };
        }
        return {
          ok: true,
          structured: {
            action: 'graceful_stop',
            rationale: 'Waiting for user manual respawn',
            lesson: 'Ensure output file is written cleanly',
            targetNodeIds: ['flaky'],
          },
        };
      }

      if (role === 'scout' && label.includes('Slow Sibling')) {
        await slowGate;
        return { ok: true, structured: { status: 'complete', summary: 'Slow done', deliverable: 'slow', artifacts: [], blockerReason: '' } };
      }

      if (role === 'synthesizer' && label.includes('Flaky Worker')) {
        flakyRuns++;
        if (flakyRuns <= 3) {
          return { ok: true, structured: { status: 'blocked', summary: 'Temporary failure', keyOutputs: [], blockerReason: 'Waiting on fix' } };
        }
        await writeFile(join(cwd, 'result.md'), `Fixed on run ${flakyRuns}\n`);
        return { ok: true, structured: { status: 'complete', summary: 'Flaky fixed', keyOutputs: ['result.md'], blockerReason: '' } };
      }

      if (role === 'critic') {
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Verified', findings: [] } };
      }

      if (role === 'scout' && label.includes('Downstream Finalizer')) {
        downstreamRan = true;
        return { ok: true, structured: { status: 'complete', summary: 'Finalized', deliverable: 'done', artifacts: [], blockerReason: '' } };
      }

      throw new Error(`Unexpected invoke: role=${role}, label=${label}`);
    },
  });

  const graph = validateAndNormalizeGraph({
    title: 'KillRespawn & Scorecard Regression',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'slow', title: 'Slow Sibling', role: 'scout', objective: 'Wait', dependsOn: ['orchestrator'] },
      { id: 'flaky', title: 'Flaky Worker', role: 'synthesizer', objective: 'Write result.md', isolation: 'artifact-subdir', dependsOn: ['orchestrator'], ralph: { enabled: true, maxRounds: 2, checks: [] } },
      { id: 'downstream', title: 'Downstream Finalizer', role: 'scout', objective: 'Finish after flaky', dependsOn: ['flaky'] },
    ],
  });

  const run = {
    id: 'run-kr-reg',
    sessionId: 'sess-kr',
    objective: 'Verify killRespawnNode single execution and scorecard nulls',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  let persistCalls = 0;
  const catalogService = new ModelCatalogService(null);
  const controller = new TestGraphRunController({
    run,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor }),
    executor,
    settings: DEFAULT_SETTINGS,
    onPersist: async () => { persistCalls++; },
    onEvent: (type, payload) => {
      if (type === 'node:updated' && payload.phase) {
        observedPhases.push(`${payload.nodeId}:${payload.phase}`);
      }
    },
  });

  const execPromise = controller.execute();

  // Wait until `flaky` becomes `blocked` while `slow` is still running
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 15));
    if (run.graph.nodes.find(n => n.id === 'flaky').status === 'blocked') break;
  }
  const flakyNode = run.graph.nodes.find(n => n.id === 'flaky');
  assert.equal(flakyNode.status, 'blocked');
  assert.equal(flakyRuns, 3);

  // Verify scorecard has null gatePassRate & null firstPassConvergenceRate when 0 checks & 0 ralph completions
  const midScorecard = controller.computeScorecard();
  assert.equal(midScorecard.totalChecks, 0);
  assert.equal(midScorecard.gatePassRate, null);
  assert.equal(midScorecard.firstPassConvergenceRate, null);

  // Verify identical learnings were deduplicated with (×N) instead of duplicated lines!
  const lessonMatches = flakyNode.learnings.filter(l => l.includes('Ensure output file is written cleanly'));
  assert.equal(lessonMatches.length, 2, 'Two distinct action labels (kill_and_respawn ×2, graceful_stop ×1) should collapse duplicates');
  assert.ok(lessonMatches.some(l => /\(×2\)$/.test(l)), 'Repeated identical learning must collapse to (×2)');

  // Test pause() persists immediately
  const beforePausePersists = persistCalls;
  assert.equal(controller.pause(), true);
  assert.equal(run.status, 'paused');
  assert.ok(persistCalls > beforePausePersists, 'pause() must persist immediately');
  assert.equal(controller.resume(), true);

  // Manually mark downstream `skipped` to verify killRespawnNode resets downstream skipped dependents too
  run.graph.nodes.find(n => n.id === 'downstream').status = 'skipped';

  // Trigger killRespawnNode on `flaky` (NOT in-flight!) WHILE `slow` is still blocked on slowGate!
  controller.killRespawnNode('flaky', { hint: 'Try again now' });

  // `flaky` + `downstream` MUST wake and finish BEFORE slowGate is even released!
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 15));
    if (run.graph.nodes.find(n => n.id === 'downstream').status === 'completed') break;
  }
  assert.equal(flakyNode.status, 'completed', 'killRespawnNode must wake scheduler immediately while sibling is still running');
  assert.equal(flakyRuns, 4, 'killRespawnNode on non-in-flight node MUST execute exactly ONCE (no double execution!)');
  assert.equal(downstreamRan, true, 'Downstream skipped dependent must reset and execute');

  // Release slow sibling and await run completion
  releaseSlow();
  const finalRun = await execPromise;
  assert.equal(finalRun.status, 'completed');
  assert.equal(finalRun.scorecard.gatePassRate, null, '0 deterministic checks must remain null, never 1');
  assert.ok(finalRun.progress && finalRun.progress.progressPercent === 100);

  // Verify Ralph node phases were emitted (`worker`, `checks`, `critic`)
  assert.ok(observedPhases.includes('flaky:worker'));
  assert.ok(observedPhases.includes('flaky:checks'));
  assert.ok(observedPhases.includes('flaky:critic'));

  // Verify ALL edges have active === false and ALL nodes have currentPhase === null once settled
  for (const e of finalRun.graph.edges) {
    assert.equal(e.active, false, `Edge ${e.id} must be inactive after run settles`);
  }
  for (const n of finalRun.graph.nodes) {
    assert.equal(n.currentPhase ?? null, null, `Node ${n.id} currentPhase must be cleared after run settles`);
  }
});

test('Quota limit enforcement auto-reroutes exceeded provider to next benchmark-ranked model and supports live updateLimits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-quota-enforce-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let codexRemaining = 60;
  const mockQuotaSvc = {
    getOverview: () => ({
      available: true,
      providers: [
        { id: 'codex', name: 'Codex', status: 'ok', remainingPercent: codexRemaining, windows: [{ window: 'weekly', remainingPercent: codexRemaining }] },
        { id: 'antigravity', name: 'Antigravity', status: 'ok', remainingPercent: 85, windows: [{ window: 'weekly', remainingPercent: 85 }] },
      ],
    }),
    getProviderQuota: (id) => (id === 'codex'
      ? { id: 'codex', status: 'ok', remainingPercent: codexRemaining, windows: [{ window: 'weekly', remainingPercent: codexRemaining }] }
      : { id: 'antigravity', status: 'ok', remainingPercent: 85, windows: [{ window: 'weekly', remainingPercent: 85 }] }),
  };

  const mockCtx = {
    llm: {
      listProviders: () => [
        { id: 'codex', name: 'Codex' },
        { id: 'antigravity', name: 'Antigravity' },
      ],
      listModels: async (id) => (id === 'codex'
        ? [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }]
        : [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }]),
      resolveModelInfo: async () => null,
    },
    localModelQuota: mockQuotaSvc,
    get(k) { return this[k]; },
  };

  const catalogService = new ModelCatalogService(mockCtx);
  const catalog = await catalogService.listCatalog();

  const seenRoutes = [];
  const executor = new NodeExecutor(null, {
    customInvoke: async ({ label, route }) => {
      seenRoutes.push({ label, provider: route.provider, model: route.model });
      if (label.includes('Step 1')) {
        // Simulate Step 1 consuming 15% of codex weekly quota (exceeds maxDeltaPercent: 10!)
        codexRemaining = 45;
      }
      return { ok: true, structured: { status: 'complete', summary: `${label} ok`, deliverable: 'ok', artifacts: [], blockerReason: '' } };
    },
  });

  const graph = validateAndNormalizeGraph({
    title: 'Quota Reroute Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'step-1', title: 'Step 1', role: 'scout', objective: 'First', dependsOn: ['orchestrator'], route: { provider: 'codex', model: 'gpt-6.2-sol' } },
      { id: 'step-2', title: 'Step 2', role: 'scout', objective: 'Second', dependsOn: ['step-1'], route: { provider: 'codex', model: 'gpt-6.2-sol' } },
    ],
  });

  const run = {
    id: 'run-quota-reroute',
    sessionId: 'sess-qr',
    objective: 'Build service under quota cap',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    limitMode: 'quota',
    providerQuotaLimits: { codex: { maxDeltaPercent: 10, window: 'weekly', minRemainingPercent: 10 } },
    useWorktrees: false,
    graph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const controller = new TestGraphRunController({
    run,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog,
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor }),
    executor,
    settings: DEFAULT_SETTINGS,
  });

  const finalRun = await controller.execute();
  assert.equal(finalRun.status, 'completed');
  assert.equal(seenRoutes[0].provider, 'codex');
  assert.equal(seenRoutes[1].provider, 'antigravity', 'Step 2 must auto-reroute away from quota-exceeded codex to antigravity');
  assert.ok(finalRun.incidents.some(i => i.kind === 'quota-reroute'));

  // Verify live updateLimits updates run and costTracker cleanly
  await controller.updateLimits({ limitMode: 'api-usd', budgetUsd: 12.5, maxTokens: 500_000 });
  assert.equal(finalRun.limitMode, 'api-usd');
  assert.equal(finalRun.budgetUsd, 12.5);
  assert.equal(finalRun.maxTokens, 500_000);
  assert.equal(finalRun.telemetry.limitMode, 'api-usd');
});

test('P0/P1 regressions: killRespawnNode aborts active HITL cleanly, inFlight drains on stop, replanWithHint respects stop, and critic quota limit blocks/reroutes cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-hitl-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. P1 #8: killRespawnNode during HITL ask_user clears hitlGates & pendingQuestions and respawns fresh!
  let workerAttempts = 0;
  const hitlExecutor = new NodeExecutor(null, {
    customInvoke: async ({ role, label, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'orchestrator' && label.includes('Intervene')) {
        return {
          ok: true,
          structured: {
            action: 'ask_user',
            rationale: 'Need clarification',
            lesson: 'Ask user before guessing',
            targetNodeIds: ['w1'],
            questionForUser: 'Which currency?',
          },
        };
      }
      if (role === 'synthesizer') {
        workerAttempts++;
        if (workerAttempts === 1) {
          return { ok: true, structured: { status: 'blocked', summary: 'Blocked', keyOutputs: [], blockerReason: 'Ambiguous currency' } };
        }
        assert.match(prompt, /Use JPY/);
        await writeFile(join(cwd, 'report.md'), 'Currency: JPY\n');
        return { ok: true, structured: { status: 'complete', summary: 'Wrote report with JPY', keyOutputs: ['report.md'], blockerReason: '' } };
      }
      if (role === 'critic') {
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Verified', findings: [] } };
      }
      throw new Error(`Unexpected role ${role}`);
    },
  });

  const hitlGraph = validateAndNormalizeGraph({
    title: 'HITL KillRespawn Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'w1', title: 'Writer', role: 'synthesizer', objective: 'Write report', isolation: 'artifact-subdir', dependsOn: ['orchestrator'], ralph: { enabled: true, maxRounds: 2, checks: [] } },
    ],
  });
  const hitlRun = {
    id: 'run-hitl-kr',
    sessionId: 'sess-hkr',
    objective: 'HITL respawn test',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: hitlGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const catalogService = new ModelCatalogService(null);
  const hitlCtrl = new TestGraphRunController({
    run: hitlRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: hitlExecutor }),
    executor: hitlExecutor,
    settings: DEFAULT_SETTINGS,
    onEvent: (type) => {
      if (type === 'hitl:question') {
        setTimeout(() => {
          hitlCtrl.killRespawnNode('w1', { hint: 'Use JPY' });
        }, 15);
      }
    },
  });

  const hitlFinished = await hitlCtrl.execute();
  assert.equal(hitlFinished.status, 'completed');
  assert.equal(workerAttempts, 2);
  assert.equal(hitlCtrl.hitlGates.size, 0, 'hitlGates must be cleaned up after killRespawnNode');
  assert.equal(hitlFinished.pendingQuestions.length, 0, 'pendingQuestions must be emptied after killRespawnNode');

  // 2. P0 #3: In-flight tasks MUST fully drain BEFORE controller.execute() resolves on stop()!
  let slowTaskFinishedCleanup = false;
  const drainExecutor = new NodeExecutor(null, {
    customInvoke: async ({ signal }) => {
      await new Promise((resolve) => {
        const finish = () => {
          setTimeout(() => {
            slowTaskFinishedCleanup = true;
            resolve();
          }, 35);
        };
        if (signal?.aborted) finish();
        else signal?.addEventListener('abort', finish, { once: true });
      });
      return { ok: false, failureKind: 'aborted', error: 'aborted' };
    },
  });
  const drainGraph = validateAndNormalizeGraph({
    title: 'Drain Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'slow-1', title: 'Slow 1', role: 'scout', objective: 'Wait', dependsOn: ['orchestrator'] },
    ],
  });
  const drainRun = {
    id: 'run-drain',
    sessionId: 'sess-drain',
    objective: 'Drain on abort',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: drainGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const drainCtrl = new TestGraphRunController({
    run: drainRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: drainExecutor }),
    executor: drainExecutor,
    settings: DEFAULT_SETTINGS,
  });
  const drainExec = drainCtrl.execute();
  await new Promise(r => setTimeout(r, 20));
  drainCtrl.stop('Stop and drain');
  const drainFinal = await drainExec;
  assert.equal(drainFinal.status, 'cancelled');
  assert.equal(slowTaskFinishedCleanup, true, 'execute() MUST await inFlight drain before resolving!');

  // 2b. P1 #7: replanWithHint aborted by controller.stop() must NOT overwrite cancelled status back to awaiting-approval!
  const replanExecutor = new NodeExecutor(null, {
    customInvoke: async ({ signal }) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 400);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')); }, { once: true });
      });
      return { ok: true, structured: { title: 'Never', summary: '', workspaceKind: 'artifact', rationale: '', nodes: [] } };
    },
  });
  const replanGraph = validateAndNormalizeGraph({
    title: 'Replan Abort Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 's1', title: 'Scout', role: 'scout', objective: 'Read', dependsOn: ['orchestrator'] },
    ],
  });
  const replanRun = {
    id: 'run-replan-abort',
    sessionId: 'sess-ra',
    objective: 'Replan abort guard',
    criteria: [],
    status: 'awaiting-approval',
    approvalMode: 'review',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: replanGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const replanCtrl = new TestGraphRunController({
    run: replanRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: replanExecutor }),
    executor: replanExecutor,
    settings: DEFAULT_SETTINGS,
  });
  const replanPromise = replanCtrl.replanWithHint('Add more checks');
  await new Promise(r => setTimeout(r, 15));
  replanCtrl.stop('Stop during replan');
  await assert.rejects(replanPromise);
  assert.notEqual(replanRun.status, 'awaiting-approval', 'Stopped replanWithHint must not overwrite status back to awaiting-approval');

  // 3. P1 #4: Critic quota exceeded with NO fallback model blocks node BEFORE wasting worker tokens + refreshProvider throttled
  let refreshCalls = 0;
  let workerInvoked = false;
  const criticQuotaCtx = {
    llm: {
      listProviders: () => [
        { id: 'codex', name: 'Codex' },
        { id: 'zai-54', name: 'Z.AI' },
      ],
      listModels: async id => (id === 'codex' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'glm-5.4' }]),
      resolveModelInfo: async () => null,
    },
    localModelQuota: {
      async refreshProvider() { refreshCalls++; },
      getOverview: () => ({
        available: true,
        providers: [
          { id: 'codex', status: 'ok', remainingPercent: 80, windows: [{ window: 'weekly', remainingPercent: 80 }] },
          // zai-54 is at 5% <= minRemainingPercent 10% -> exceeded!
          { id: 'zai-54', status: 'ok', remainingPercent: 5, windows: [{ window: 'weekly', remainingPercent: 5 }] },
        ],
      }),
      getProviderQuota: id => (id === 'codex'
        ? { id: 'codex', status: 'ok', remainingPercent: 80, windows: [{ window: 'weekly', remainingPercent: 80 }] }
        : { id: 'zai-54', status: 'ok', remainingPercent: 5, windows: [{ window: 'weekly', remainingPercent: 5 }] }),
    },
    get(k) { return this[k]; },
  };
  const cqCatalogSvc = new ModelCatalogService(criticQuotaCtx);
  const cqCatalog = await cqCatalogSvc.listCatalog();
  const cqExecutor = new NodeExecutor(null, {
    customInvoke: async ({ role, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'synthesizer') {
        workerInvoked = true;
        await writeFile(join(cwd, 'a.md'), 'hello\n');
        return { ok: true, structured: { status: 'complete', summary: 'done', keyOutputs: ['a.md'], blockerReason: '' } };
      }
      if (role === 'critic') {
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'ok', findings: [] } };
      }
      throw new Error(`Unexpected role ${role}`);
    },
  });
  const cqGraph = validateAndNormalizeGraph({
    title: 'Critic Quota Reroute Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      {
        id: 'n1',
        title: 'Author',
        role: 'synthesizer',
        objective: 'Write a.md',
        isolation: 'artifact-subdir',
        dependsOn: ['orchestrator'],
        route: { provider: 'codex', model: 'gpt-6.2-sol' },
        ralph: { enabled: true, maxRounds: 2, criticRoute: { provider: 'zai-54', model: 'glm-5.4' }, checks: [] },
      },
    ],
  });
  const cqRun = {
    id: 'run-critic-quota',
    sessionId: 'sess-cq',
    objective: 'Critic quota reroute',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    limitMode: 'quota',
    providerQuotaLimits: {
      zai_dummy: { maxDeltaPercent: 100, window: 'weekly', minRemainingPercent: 10 },
      'zai-54': { maxDeltaPercent: 20, window: 'weekly', minRemainingPercent: 10 },
    },
    useWorktrees: false,
    graph: cqGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const cqCtrl = new TestGraphRunController({
    run: cqRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: cqCatalog,
    catalogService: cqCatalogSvc,
    orchestrator: new OrchestratorAgent({ catalogService: cqCatalogSvc, executor: cqExecutor }),
    executor: cqExecutor,
    settings: DEFAULT_SETTINGS,
  });
  const cqFinal = await cqCtrl.execute();
  assert.equal(cqFinal.status, 'completed');
  assert.equal(workerInvoked, true);
  assert.equal(refreshCalls, 1, 'refreshProvider must be invoked and throttled within 15s window');
  assert.equal(cqFinal.graph.nodes.find(n => n.id === 'n1').ralph.criticRoute.provider, 'codex', 'Exceeded critic provider must auto-reroute to eligible provider');
});

test('P1 #5: Worktree branches are preserved on blocked run and rehydrated cleanly on retry_failed (or reset if missing)', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'af-wt-preserve-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = initGitRepo(repo);
  await writeFile(join(repo, 'index.js'), 'export const app = true;\n');
  git('add', 'index.js');
  git('-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'base');

  let failB = true;
  let builderARuns = 0;
  const executor = new NodeExecutor(null, {
    customInvoke: async ({ role, label, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'orchestrator' && label.includes('Intervene')) {
        return { ok: true, structured: { action: 'graceful_stop', rationale: 'Wait for manual retry', lesson: 'Retry B', targetNodeIds: ['builder-b'] } };
      }
      if (role === 'builder' && label.includes('Builder A')) {
        builderARuns++;
        await writeFile(join(cwd, 'a.js'), 'export const a = 1;\n');
        return { ok: true, structured: { status: 'complete', summary: 'A done', keyOutputs: ['a.js'], blockerReason: '' } };
      }
      if (role === 'builder' && label.includes('Builder B')) {
        if (failB) {
          return { ok: true, structured: { status: 'blocked', summary: 'B blocked', keyOutputs: [], blockerReason: 'Wait' } };
        }
        await writeFile(join(cwd, 'b.js'), 'export const b = 2;\n');
        return { ok: true, structured: { status: 'complete', summary: 'B done', keyOutputs: ['b.js'], blockerReason: '' } };
      }
      if (role === 'integrator') {
        return { ok: true, structured: { status: 'complete', summary: 'Integrated A + B', keyOutputs: ['a.js', 'b.js'], blockerReason: '' } };
      }
      if (role === 'critic') {
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Looks good', findings: [] } };
      }
      throw new Error(`Unexpected invoke: role=${role}, label=${label}`);
    },
  });

  const graph = validateAndNormalizeGraph({
    title: 'Worktree Preservation Factory',
    workspaceKind: 'git',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'builder-a', title: 'Builder A', role: 'builder', objective: 'Write a.js', isolation: 'git-worktree', dependsOn: ['orchestrator'], ralph: { enabled: true, maxRounds: 2, checks: [] } },
      { id: 'builder-b', title: 'Builder B', role: 'builder', objective: 'Write b.js', isolation: 'git-worktree', dependsOn: ['orchestrator'], ralph: { enabled: true, maxRounds: 2, checks: [] } },
    ],
  }, { autoWireIntegrator: true });

  const run = {
    id: 'run-wt-retry',
    sessionId: 'sess-wt',
    objective: 'Build A and B with worktree preservation',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: true,
    graph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const catalogService = new ModelCatalogService(null);
  const ctrl1 = new TestGraphRunController({
    run,
    workspaceRoot: repo,
    isGitRepo: true,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor }),
    executor,
    settings: { ...DEFAULT_SETTINGS, cleanupWorktreesOnFinish: true },
  });

  const blocked = await ctrl1.execute();
  assert.equal(blocked.status, 'blocked');
  const nodeA = blocked.graph.nodes.find(n => n.id === 'builder-a');
  assert.equal(nodeA.status, 'completed');
  assert.ok(nodeA.worktreeBranch, 'Builder A must record its worktreeBranch');
  // Branch MUST still exist in git because run did NOT complete!
  const sha = git('rev-parse', '--verify', `refs/heads/${nodeA.worktreeBranch}`).toString('utf8').trim();
  assert.ok(sha.length >= 40, 'Preserved branch must still exist on blocked run');

  // Now simulate retry_failed: reset builder-b and integrator to pending while keeping builder-a completed!
  failB = false;
  blocked.graph.nodes.find(n => n.id === 'builder-b').status = 'pending';
  blocked.graph.nodes.find(n => n.role === 'integrator').status = 'pending';
  blocked.status = 'running';

  const ctrl2 = new TestGraphRunController({
    run: blocked,
    workspaceRoot: repo,
    isGitRepo: true,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor }),
    executor,
    settings: { ...DEFAULT_SETTINGS, cleanupWorktreesOnFinish: true },
  });
  const finalRun = await ctrl2.execute();
  assert.equal(finalRun.status, 'completed');
  assert.equal(builderARuns, 1, 'Builder A must NOT re-run because its preserved branch was rehydrated!');
  // BOTH a.js AND b.js MUST be delivered cleanly to the repo working tree!
  assert.match(await readFile(join(repo, 'a.js'), 'utf8'), /export const a = 1/);
  assert.match(await readFile(join(repo, 'b.js'), 'utf8'), /export const b = 2/);
  // And after completion, ephemeral branch SHOULD be cleaned up!
  assert.throws(() => git('rev-parse', '--verify', `refs/heads/${nodeA.worktreeBranch}`));

  // Missing-branch safeguard: if a completed builder's branch is missing on retry while integrator is pending, builder is auto-reset to pending!
  const missingBranchRun = structuredClone(finalRun);
  missingBranchRun.id = 'run-wt-missing';
  missingBranchRun.status = 'running';
  missingBranchRun.graph.nodes.find(n => n.id === 'builder-a').status = 'completed';
  missingBranchRun.graph.nodes.find(n => n.id === 'builder-a').worktreeBranch = 'dsh-factory/nonexistent/builder-a';
  missingBranchRun.graph.nodes.find(n => n.id === 'builder-b').status = 'pending';
  missingBranchRun.graph.nodes.find(n => n.role === 'integrator').status = 'pending';
  const ctrl3 = new TestGraphRunController({
    run: missingBranchRun,
    workspaceRoot: repo,
    isGitRepo: true,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor }),
    executor,
    settings: { ...DEFAULT_SETTINGS, cleanupWorktreesOnFinish: true },
  });
  // Clean repo back to committed baseHead before re-delivery
  git('reset', '--hard', 'HEAD');
  git('clean', '-fd', '--exclude=.dsh-factory');
  const recoveredMissing = await ctrl3.execute();
  assert.equal(recoveredMissing.status, 'completed');
  assert.equal(builderARuns, 2, 'Missing preserved branch must automatically re-schedule Builder A before integration');
  assert.ok(recoveredMissing.incidents.some(i => i.kind === 'worktree-branch-missing'));
});

test('Surgical P0/P1 regressions: zero unhandledRejection during persist abort in waitForApproval/ask_user, worktree prune on stale restart, and multi-pool getQuotaForRoute rerouting', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-surgical-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const catalogService = new ModelCatalogService(null);

  // 1. P0: stop() firing DURING await this.persist() inside waitForApproval() must emit ZERO unhandledRejection!
  const approvalGraph = validateAndNormalizeGraph({
    title: 'Approval Persist Abort',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 's1', title: 'Scout', role: 'scout', objective: 'Read', dependsOn: ['orchestrator'] },
    ],
  });
  const approvalRun = {
    id: 'run-wait-persist-abort',
    sessionId: 'sess-wpa',
    objective: 'Wait for approval abort during persist',
    criteria: [],
    status: 'planning',
    approvalMode: 'review',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: approvalGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  let stoppedDuringApprovalPersist = false;
  const approvalCtrl = new TestGraphRunController({
    run: approvalRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: new NodeExecutor(null, { customInvoke: async () => ({ ok: true, structured: {} }) }) }),
    executor: new NodeExecutor(null, { customInvoke: async () => ({ ok: true, structured: {} }) }),
    settings: DEFAULT_SETTINGS,
    onPersist: async (r) => {
      if (r.status === 'awaiting-approval' && !stoppedDuringApprovalPersist) {
        stoppedDuringApprovalPersist = true;
        await new Promise(res => setTimeout(res, 10));
        approvalCtrl.stop('Stopped during approval persist');
        await new Promise(res => setTimeout(res, 15));
      }
    },
  });
  const approvalResult = await approvalCtrl.execute();
  assert.equal(approvalResult.status, 'cancelled');
  assert.equal(stoppedDuringApprovalPersist, true);

  // 1b. P0: killRespawnNode() firing DURING await this.persist() inside ask_user must emit ZERO unhandledRejection!
  let askWorkerCalls = 0;
  let killedDuringAskPersist = false;
  const askExec = new NodeExecutor(null, {
    customInvoke: async ({ role, label }) => {
      if (role === 'orchestrator' && label.includes('Intervene')) {
        return {
          ok: true,
          structured: { action: 'ask_user', rationale: 'Need input', lesson: 'Ask', targetNodeIds: ['s1'], questionForUser: 'Which option?' },
        };
      }
      askWorkerCalls++;
      if (askWorkerCalls === 1) {
        return { ok: true, structured: { status: 'blocked', summary: 'Blocked', deliverable: '', artifacts: [], blockerReason: 'Need user' } };
      }
      return { ok: true, structured: { status: 'complete', summary: 'Done after respawn', deliverable: 'ok', artifacts: [], blockerReason: '' } };
    },
  });
  const askGraph = validateAndNormalizeGraph({
    title: 'Ask User Persist Abort',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 's1', title: 'Scout', role: 'scout', objective: 'Read', dependsOn: ['orchestrator'] },
    ],
  });
  const askRun = {
    id: 'run-ask-persist-abort',
    sessionId: 'sess-apa',
    objective: 'Ask user abort during persist',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: askGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const askCtrl = new TestGraphRunController({
    run: askRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: askExec }),
    executor: askExec,
    settings: DEFAULT_SETTINGS,
    onPersist: async (r) => {
      if (r.graph.nodes.find(n => n.id === 's1')?.status === 'waiting-user' && !killedDuringAskPersist) {
        killedDuringAskPersist = true;
        await new Promise(res => setTimeout(res, 10));
        askCtrl.killRespawnNode('s1', { hint: 'Proceed directly' });
        await new Promise(res => setTimeout(res, 15));
      }
    },
  });
  const askResult = await askCtrl.execute();
  assert.equal(askResult.status, 'completed');
  assert.equal(killedDuringAskPersist, true);
  assert.equal(askWorkerCalls, 2);

  // Give event loop a turn to flush any rejection callbacks
  await new Promise(res => setTimeout(res, 20));
  assert.equal(unhandled.length, 0, `Expected 0 unhandledRejections, got: ${unhandled.map(String).join('; ')}`);

  // 2. P1: WorktreeManager prunes stale git worktrees before branch -D in BOTH createBranchWorktree & prepareIntegrationWorktree
  const { WorktreeManager } = await import('../core/workspace/worktree-manager.js');
  const repo = join(dir, 'git-prune-repo');
  await writeFile(join(dir, '.keep'), '');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(repo, { recursive: true });
  const git = initGitRepo(repo);
  await writeFile(join(repo, 'base.js'), 'export const x = 1;\n');
  git('add', 'base.js');
  git('-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'base');

  const wm1 = new WorktreeManager(repo, 'stale-run-1');
  await wm1.initialize();
  const b1 = await wm1.createBranchWorktree('worker-a');
  await writeFile(join(b1.dir, 'a.js'), 'export const a = 1;\n');
  await wm1.commitBranchWorktree('worker-a', 'commit a');
  await wm1.prepareIntegrationWorktree(['worker-a']);
  // Deliberately DO NOT call wm1.cleanup() — leave stale branch + integration worktrees registered in .git/worktrees!

  const wm2 = new WorktreeManager(repo, 'stale-run-1');
  await wm2.initialize();
  const b2 = await wm2.createBranchWorktree('worker-a');
  await writeFile(join(b2.dir, 'a.js'), 'export const a = 2;\n');
  await wm2.commitBranchWorktree('worker-a', 'commit a2');
  const prep2 = await wm2.prepareIntegrationWorktree(['worker-a']);
  assert.equal(prep2.clean, true);
  await wm2.cleanup();

  // 3. P1: Multi-pool getQuotaForRoute keeps healthy pool (`antigravity/claude-opus-5-5`) eligible when Gemini pool (`antigravity/gemini-4-neon`) is exceeded!
  const multiPoolQuota = {
    getOverview: () => ({
      available: true,
      providers: [
        {
          id: 'antigravity',
          name: 'Antigravity',
          status: 'ok',
          activeGroup: 'Gemini 4 Pro',
          remainingPercent: 5,
          windows: [{ window: 'weekly', remainingPercent: 5 }],
          secondaryGroups: [
            {
              id: 'claude-gpt',
              name: 'Claude and GPT models',
              modelsSummary: 'Claude Opus, Claude Sonnet, GPT',
              windows: [{ window: 'weekly', remainingPercent: 85 }],
            },
          ],
        },
      ],
    }),
    getProviderQuota: (_prov, modelId) => {
      if (modelId && /claude/i.test(modelId)) {
        return { id: 'antigravity', status: 'ok', remainingPercent: 85, windows: [{ window: 'weekly', remainingPercent: 85 }] };
      }
      return { id: 'antigravity', status: 'ok', remainingPercent: 5, windows: [{ window: 'weekly', remainingPercent: 5 }] };
    },
  };
  const mpCtx = {
    llm: {
      listProviders: () => [{ id: 'antigravity', name: 'Antigravity' }],
      listModels: async () => [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
      resolveModelInfo: async () => null,
    },
    localModelQuota: multiPoolQuota,
    get(k) { return this[k]; },
  };
  const mpCatalogSvc = new ModelCatalogService(mpCtx);
  const mpCatalog = await mpCatalogSvc.listCatalog();

  const mpRoutes = [];
  const mpExec = new NodeExecutor(null, {
    customInvoke: async ({ label, route }) => {
      mpRoutes.push({ label, provider: route.provider, model: route.model });
      return { ok: true, structured: { status: 'complete', summary: `${label} ok`, deliverable: 'ok', artifacts: [], blockerReason: '' } };
    },
  });
  const mpGraph = validateAndNormalizeGraph({
    title: 'Multi-Pool Quota Reroute',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'gemini-node', title: 'Gemini Node', role: 'scout', objective: 'Research', dependsOn: ['orchestrator'], route: { provider: 'antigravity', model: 'gemini-4-neon' } },
      { id: 'claude-node', title: 'Claude Node', role: 'scout', objective: 'Write', dependsOn: ['orchestrator'], route: { provider: 'antigravity', model: 'claude-opus-5-5' } },
    ],
  });
  const mpRun = {
    id: 'run-multi-pool',
    sessionId: 'sess-mp',
    objective: 'Verify Antigravity multi-pool quota routing',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    limitMode: 'quota',
    providerQuotaLimits: { antigravity: { maxDeltaPercent: 20, window: 'weekly', minRemainingPercent: 10 } },
    useWorktrees: false,
    graph: mpGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const mpCtrl = new TestGraphRunController({
    run: mpRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: mpCatalog,
    catalogService: mpCatalogSvc,
    orchestrator: new OrchestratorAgent({ catalogService: mpCatalogSvc, executor: mpExec }),
    executor: mpExec,
    settings: DEFAULT_SETTINGS,
  });
  const mpFinal = await mpCtrl.execute();
  assert.equal(mpFinal.status, 'completed');
  const gemRoute = mpRoutes.find(r => r.label.includes('Gemini Node'));
  const claRoute = mpRoutes.find(r => r.label.includes('Claude Node'));
  assert.equal(gemRoute.provider, 'antigravity');
  assert.equal(gemRoute.model, 'claude-opus-5-5', 'Exceeded Gemini pool must reroute to healthy Antigravity Claude/GPT pool!');
  assert.equal(claRoute.provider, 'antigravity');
  assert.equal(claRoute.model, 'claude-opus-5-5', 'Healthy Claude/GPT pool must NOT be blocked or rerouted when only Gemini pool is exceeded!');
});

test('V3 Runtime: post-approval pausable execution timer (approval & pause do not eat deadline) + zero orphaned running attempts/spans on timeout', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-v3-timer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const catalogService = new ModelCatalogService(null);

  // Part 1: Waiting 180ms in awaiting-approval + 160ms paused must NOT trigger a 120ms active run timeout!
  let step1Started = false;
  let releaseStep1;
  const step1Gate = new Promise(res => { releaseStep1 = res; });

  const exec1 = new NodeExecutor(null, {
    customInvoke: async ({ label }) => {
      if (label.includes('Step 1')) {
        step1Started = true;
        await step1Gate;
      }
      return { ok: true, structured: { status: 'complete', summary: `${label} ok`, deliverable: 'ok', artifacts: [], blockerReason: '' } };
    },
  });
  const graph1 = validateAndNormalizeGraph({
    title: 'Pausable Timer Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Plan', dependsOn: [] },
      { id: 's1', title: 'Step 1', role: 'scout', objective: 'Wait', dependsOn: ['orchestrator'] },
      { id: 's2', title: 'Step 2', role: 'scout', objective: 'Finish', dependsOn: ['s1'] },
    ],
  });
  const run1 = {
    id: 'run-pausable-1',
    sessionId: 'sess-pt1',
    objective: 'Test pausable post-approval execution clock',
    criteria: [],
    status: 'planning',
    approvalMode: 'review',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: graph1,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const ctrl1 = new TestGraphRunController({
    run: run1,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: exec1 }),
    executor: exec1,
    settings: { ...DEFAULT_SETTINGS, defaultRunTimeoutMs: 120 },
  });

  const p1 = ctrl1.execute();
  await new Promise(r => setTimeout(r, 180));
  assert.equal(run1.status, 'awaiting-approval', 'Approval wait > defaultRunTimeoutMs must NOT expire the execution timer');

  await ctrl1.approve();
  for (let i = 0; i < 40 && !step1Started; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(step1Started, true);

  assert.equal(ctrl1.pause(), true);
  await new Promise(r => setTimeout(r, 160));
  assert.equal(run1.status, 'paused', 'Paused duration > defaultRunTimeoutMs must NOT expire the execution timer');

  assert.equal(ctrl1.resume(), true);
  releaseStep1();
  const res1 = await p1;
  assert.equal(res1.status, 'completed', 'Run should complete cleanly after approval & pause waits');

  // Part 2: When active execution exceeds defaultRunTimeoutMs, ZERO attempts or timeline spans remain "running"!
  const exec2 = new NodeExecutor(null, {
    customInvoke: async ({ signal }) => {
      await new Promise((_resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error('aborted'));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
      return { ok: false, failureKind: 'aborted' };
    },
  });
  const graph2 = validateAndNormalizeGraph({
    title: 'Deadline Cleanup Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Plan', dependsOn: [] },
      { id: 'slow', title: 'Slow Worker', role: 'synthesizer', objective: 'Slow work', isolation: 'artifact-subdir', dependsOn: ['orchestrator'], ralph: { enabled: true, maxRounds: 2, checks: [] } },
    ],
  });
  const run2 = {
    id: 'run-deadline-clean',
    sessionId: 'sess-dc',
    objective: 'Verify orphan cleanup on deadline',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: graph2,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const ctrl2 = new TestGraphRunController({
    run: run2,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: exec2 }),
    executor: exec2,
    settings: { ...DEFAULT_SETTINGS, defaultRunTimeoutMs: 70 },
  });

  const res2 = await ctrl2.execute();
  assert.equal(res2.status, 'partial');
  for (const n of res2.graph.nodes) {
    assert.notEqual(n.status, 'running', `Node ${n.id} must not stay running after deadline`);
    for (const att of n.attempts ?? []) {
      assert.notEqual(att.status, 'running', `Attempt #${att.attemptNumber} on ${n.id} must be closed on deadline`);
      assert.ok(Number.isFinite(att.endedAt), `Attempt #${att.attemptNumber} must have endedAt`);
    }
  }
  for (const span of res2.timeline) {
    assert.notEqual(span.status, 'running', `Timeline span ${span.id} must not stay running`);
    assert.ok(Number.isFinite(span.endedAt), `Timeline span ${span.id} must have endedAt`);
  }
});

test('V3 Zero-Loss Hot Model Failover: 0-token quota banner detection, multi-pool isolation, partial file & text handoff without orchestrator delay', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-v3-failover-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { detectQuotaOrRateLimitBanner, capturePartialOutput } = await import('../core/execution/node-executor.js');
  const { FailoverManager } = await import('../core/execution/failover-manager.js');

  // 1. Banner detector unit checks
  const agBanner = detectQuotaOrRateLimitBanner('⚠ Third-party quota reached. Resets in 61h32m43s. Switch to Gemini models.');
  assert.equal(agBanner.matched, true);
  assert.equal(agBanner.kind, 'quota-exhausted');
  assert.equal(agBanner.resetIn, '61h32m43s');

  const rlBanner = detectQuotaOrRateLimitBanner('Error 429: Too Many Requests — rate limit exceeded. Retry after 45s.');
  assert.equal(rlBanner.matched, true);
  assert.equal(rlBanner.kind, 'rate-limit');
  assert.equal(rlBanner.resetIn, '45s');

  assert.equal(detectQuotaOrRateLimitBanner('Clean engineering report completed with 12 tests passing.').matched, false);

  // 2. Real NodeExecutor.settleActivation detects 0-token completed banner as quota-exhausted (NOT invalid-output!)
  let observedDisposed = false;
  const obsCtx = {
    sessionQuery: {
      async observeSession(sid) {
        return {
          events: [
            { type: 'assistant/message', data: { content: [{ type: 'text', text: 'Extracted 42 telegram posts into partial-data.json before quota hit.' }] } },
          ],
          projections: { values: { tokenUsage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
          [Symbol.dispose]() { observedDisposed = true; },
        };
      },
    },
    subagents: {
      getProvider: () => ({ name: 'spawn', inheritsParentContext: false }),
      async startActivation() {
        return {
          childId: 'child-3p-quota',
          result: Promise.resolve({
            stopReason: 'completed',
            structured: null,
            output: '⚠ Third-party quota reached. Resets in 61h32m43s. Switch to Gemini models.',
          }),
          dispose: async () => {},
        };
      },
    },
    get(k) { return this[k]; },
  };

  const realExec = new NodeExecutor(obsCtx);
  const bannerRes = await realExec.invoke({
    parent: { id: 'root-1' },
    cwd: dir,
    label: 'Quota Banner Probe',
    role: 'builder',
    toolProfile: 'artifact-write',
    route: { provider: 'antigravity', model: 'claude-opus-5-5', transport: 'native-spawn' },
    prompt: 'Do work',
    outputSchema: { type: 'object', properties: { status: { type: 'string' } } },
  });
  assert.equal(bannerRes.ok, false);
  assert.equal(bannerRes.failureKind, 'quota-exhausted');
  assert.equal(bannerRes.resetIn, '61h32m43s');

  // Verify capturePartialOutput extracts session text + disposes handle cleanly
  const partialCheck = await capturePartialOutput(obsCtx, { childId: 'child-3p-quota', cwd: dir, workspaceKind: 'artifact' });
  assert.equal(observedDisposed, true);
  assert.match(partialCheck.partialText, /Extracted 42 telegram posts/);

  // 3. Multi-pool isolation on FailoverManager + live hot-swap in GraphRunController
  const catalogCtx = {
    llm: {
      listProviders: () => [
        { id: 'antigravity', name: 'Antigravity' },
        { id: 'zai-54', name: 'Z.AI GLM' },
      ],
      listModels: async (id) => (id === 'antigravity'
        ? [
            { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
            { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          ]
        : [{ id: 'glm-5.4', name: 'GLM-5.4' }]),
      resolveModelInfo: async () => null,
    },
    sessionQuery: obsCtx.sessionQuery,
    get(k) { return this[k]; },
  };
  const catalogService = new ModelCatalogService(catalogCtx);
  const catalog = await catalogService.listCatalog();

  const fm = new FailoverManager();
  assert.equal(fm.poolKeyFor({ provider: 'antigravity', model: 'claude-opus-5-5' }, catalog), 'antigravity::Claude and GPT models');
  assert.equal(fm.poolKeyFor({ provider: 'antigravity', model: 'gemini-4-neon' }, catalog), 'antigravity::Gemini Models');

  let orchestratorInterventions = 0;
  let workerCalls = 0;
  let replacementPrompt = '';
  const failoverEvents = [];

  const failoverExec = new NodeExecutor(catalogCtx, {
    customInvoke: async ({ role, label, route, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'orchestrator' && label.includes('Intervene')) {
        orchestratorInterventions++;
        throw new Error('Hot failover should NOT escalate to Orchestrator when a peer flagship exists!');
      }
      if (role === 'builder') {
        workerCalls++;
        if (workerCalls === 1) {
          // Simulate worker writing a partial file before hitting 0-token third-party quota banner!
          await writeFile(join(cwd, 'partial-data.json'), JSON.stringify({ posts: 42 }));
          return {
            ok: true,
            childId: 'child-3p-quota',
            structured: null,
            rawText: '⚠ Third-party quota reached. Resets in 61h32m43s. Switch to Gemini models.',
            usage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
          };
        }
        replacementPrompt = prompt;
        // Verify partial file is STILL intact on disk (zero loss!)
        const existing = JSON.parse(await readFile(join(cwd, 'partial-data.json'), 'utf8'));
        assert.equal(existing.posts, 42);
        await writeFile(join(cwd, 'final.json'), JSON.stringify({ posts: existing.posts + 10 }));
        return {
          ok: true,
          structured: { status: 'complete', summary: `Continued cleanly on ${route.provider}/${route.model}`, keyOutputs: ['partial-data.json', 'final.json'], blockerReason: '' },
        };
      }
      if (role === 'critic') {
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Verified', findings: [] } };
      }
      throw new Error(`Unexpected role ${role}`);
    },
  });

  const graph = validateAndNormalizeGraph({
    title: 'Zero-Loss Failover Graph',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Plan', dependsOn: [] },
      {
        id: 'worker-1',
        title: 'Corpus Builder',
        role: 'builder',
        objective: 'Build corpus dataset',
        isolation: 'artifact-subdir',
        dependsOn: ['orchestrator'],
        route: { provider: 'antigravity', model: 'claude-opus-5-5' },
        ralph: { enabled: true, maxRounds: 2, criticRoute: { provider: 'zai-54', model: 'glm-5.4' }, checks: [] },
      },
    ],
  });
  const run = {
    id: 'run-hot-failover',
    sessionId: 'sess-hf',
    objective: 'Build dataset resilient to 3p quota exhaustion',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const ctrl = new TestGraphRunController({
    run,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog,
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: failoverExec }),
    executor: failoverExec,
    failoverManager: fm,
    ctx: catalogCtx,
    settings: { ...DEFAULT_SETTINGS, enableHotFailover: true },
    onEvent: (type, payload) => {
      if (type === 'route:failover') failoverEvents.push(payload);
    },
  });

  const finalRun = await ctrl.execute();
  assert.equal(finalRun.status, 'completed');
  assert.equal(orchestratorInterventions, 0, 'Hot failover must bypass slow Orchestrator intervention');
  assert.equal(workerCalls, 2);
  assert.equal(failoverEvents.length, 1);
  assert.equal(failoverEvents[0].from.model, 'claude-opus-5-5');
  assert.notEqual(failoverEvents[0].to.model, 'claude-opus-5-5');
  assert.match(replacementPrompt, /ZERO-LOSS HOT MODEL FAILOVER CONTINUATION HANDOFF/);
  assert.match(replacementPrompt, /partial-data\.json/);
  assert.match(replacementPrompt, /DO NOT redo completed extraction\/code from scratch/);
  assert.equal(fm.isExhausted({ provider: 'antigravity', model: 'claude-opus-5-5' }, catalog), true);
  assert.equal(fm.isExhausted({ provider: 'antigravity', model: 'gemini-4-neon' }, catalog), false, 'Exhausting Antigravity 3p pool must NOT exhaust Gemini pool!');
  assert.ok(finalRun.incidents.some(i => i.kind === 'route-failover'));
});

test('V3 FlowObserver: Anti-Paper-Only dynamic stage splice (insert_stage) and access-blocker guidance injection (inject_guidance)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-v3-observer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { FlowObserver } = await import('../core/execution/flow-observer.js');
  const catalogService = new ModelCatalogService(null);

  // Part 1: Anti-Paper-Only insert_stage splices concrete builder + benchmark before synthesizer!
  const executionOrder = [];
  const observerEvents = [];
  const obsExec = new NodeExecutor(null, {
    customInvoke: async ({ role, label, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'researcher') {
        executionOrder.push('research');
        await writeFile(join(cwd, 'research-notes.md'), '# Research Notes\nDesign outline.\n');
        return { ok: true, structured: { status: 'complete', summary: 'Research completed', keyOutputs: ['research-notes.md'], blockerReason: '' } };
      }
      if (role === 'builder') {
        executionOrder.push('obs-builder');
        await writeFile(join(cwd, 'skill.js'), 'export const runSkill = () => true;\n');
        return { ok: true, structured: { status: 'complete', summary: 'Implemented concrete skill.js', keyOutputs: ['skill.js'], blockerReason: '' } };
      }
      if (role === 'benchmark') {
        executionOrder.push('obs-benchmark');
        await writeFile(join(cwd, 'bench-results.json'), JSON.stringify({ passRate: 1.0 }));
        return { ok: true, structured: { status: 'complete', summary: 'Executed benchmark suite (100% pass)', keyOutputs: ['bench-results.json'], blockerReason: '' } };
      }
      if (role === 'synthesizer') {
        executionOrder.push('synthesizer');
        await writeFile(join(cwd, 'final-report.md'), '# Final Delivery\nSkill + benchmark verified.\n');
        return { ok: true, structured: { status: 'complete', summary: 'Synthesized final delivery', keyOutputs: ['final-report.md'], blockerReason: '' } };
      }
      if (role === 'critic') {
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Verified', findings: [] } };
      }
      throw new Error(`Unexpected role=${role}, label=${label}`);
    },
  });

  const paperOnlyGraph = validateAndNormalizeGraph({
    title: 'Paper-Only Graph Guard Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'research-1', title: 'Domain Researcher', role: 'researcher', objective: 'Research skill design', isolation: 'artifact-subdir', dependsOn: ['orchestrator'], ralph: { enabled: true, maxRounds: 2, checks: [] } },
      { id: 'synthesizer', title: 'Final Synthesizer', role: 'synthesizer', objective: 'Deliver final report', isolation: 'artifact-subdir', dependsOn: ['research-1'], ralph: { enabled: true, maxRounds: 2, checks: [] } },
    ],
  });

  const obsRun = {
    id: 'run-obs-splice',
    sessionId: 'sess-obs',
    objective: 'Build an empirically benchmarked AI skill package',
    ambitionMode: 'masterpiece',
    intakeContract: { deliverables: ['research', 'implementation', 'benchmarks'] },
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: paperOnlyGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    observerCheckpoints: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const flowObserver = new FlowObserver({ catalogService });
  const obsCtrl = new TestGraphRunController({
    run: obsRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: obsExec }),
    executor: obsExec,
    flowObserver,
    settings: { ...DEFAULT_SETTINGS, enableFlowObserver: true },
    onEvent: (type, payload) => {
      if (type === 'observer:checkpoint') observerEvents.push(payload.checkpoint);
    },
  });

  const obsFinal = await obsCtrl.execute();
  assert.equal(obsFinal.status, 'completed');
  assert.deepEqual(executionOrder, ['research', 'obs-builder', 'obs-benchmark', 'synthesizer'], 'FlowObserver must splice builder + benchmark BEFORE synthesizer!');
  assert.ok(obsFinal.graph.nodes.some(n => n.id === 'obs-impl-builder'));
  assert.ok(obsFinal.graph.nodes.some(n => n.id === 'obs-benchmark-lab'));
  assert.ok(observerEvents.some(c => c.action === 'insert_stage'));

  // Part 2: Access blocker triggers inject_guidance into pending downstream node + records constraint in run.memory!
  let downstreamPrompt = '';
  const accessExec = new NodeExecutor(null, {
    customInvoke: async ({ role, prompt }) => {
      if (role === 'scout') {
        return {
          ok: true,
          structured: {
            status: 'complete',
            summary: 'TiMe API returned 403 Forbidden (access denied); local Telegram export available.',
            deliverable: 'Access denied to TiMe; switch to local Telegram archive.',
            artifacts: [],
            blockerReason: '',
          },
        };
      }
      downstreamPrompt = prompt;
      return { ok: true, structured: { status: 'complete', summary: 'Adapted to local archive', deliverable: 'done', artifacts: [], blockerReason: '' } };
    },
  });

  const accessGraph = validateAndNormalizeGraph({
    title: 'Access Adaptation Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'recon', title: 'Access Recon', role: 'scout', objective: 'Check TiMe & Telegram', dependsOn: ['orchestrator'] },
      { id: 'analyst', title: 'Corpus Analyst', role: 'architect', objective: 'Analyze corpus', dependsOn: ['recon'] },
    ],
  });
  const accessRun = {
    id: 'run-obs-access',
    sessionId: 'sess-obs2',
    objective: 'Analyze private notes and channels',
    ambitionMode: 'standard',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: accessGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    observerCheckpoints: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const accessCtrl = new TestGraphRunController({
    run: accessRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: accessExec }),
    executor: accessExec,
    flowObserver,
    settings: { ...DEFAULT_SETTINGS, enableFlowObserver: true },
  });

  const accessFinal = await accessCtrl.execute();
  assert.equal(accessFinal.status, 'completed');
  assert.ok(accessFinal.observerCheckpoints.some(c => c.action === 'inject_guidance'));
  assert.match(downstreamPrompt, /Access\/Constraint adaptation/);
  assert.ok(accessFinal.memory?.constraintsAndAccess?.some(c => /403|Forbidden|Access denied/i.test(c)));
});

test('Blind Review Regressions (P0 #1, P0 #2, P1 #3, P1 #4, P1 #5, P1 #7, P2 #8-#12)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-v3-review-fix-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { FlowObserver } = await import('../core/execution/flow-observer.js');
  const { FailoverManager } = await import('../core/execution/failover-manager.js');
  const { capturePartialOutput } = await import('../core/execution/node-executor.js');
  const { NarratorService } = await import('../core/execution/narrator-service.js');
  const { IntakeEngine } = await import('../core/execution/intake-engine.js');
  const { normalizeOrphanedRunningState } = await import('../core/execution/graph-runtime.js');

  // --- P1 #7: Antigravity empty secondaryGroups must NOT collapse Claude/GPT and Gemini pools ---
  const emptySecondaryCatalog = {
    providers: [{
      id: 'antigravity',
      quota: { id: 'antigravity', status: 'ok', activeGroup: 'Gemini 4 Pro', secondaryGroups: [], windows: [{ window: 'weekly', remainingPercent: 80 }] },
    }],
    models: [
      {
        provider: 'antigravity',
        id: 'claude-opus-5-5',
        transportKind: 'native-spawn',
        quota: { id: 'antigravity', status: 'ok', activeGroup: 'Gemini 4 Pro', secondaryGroups: [], windows: [{ window: 'weekly', remainingPercent: 80 }] },
      },
      {
        provider: 'antigravity',
        id: 'gemini-4-neon',
        transportKind: 'native-spawn',
        quota: { id: 'antigravity', status: 'ok', activeGroup: 'Gemini 4 Pro', secondaryGroups: [], windows: [{ window: 'weekly', remainingPercent: 80 }] },
      },
    ],
  };
  const fm7 = new FailoverManager();
  const claudePool = fm7.poolKeyFor({ provider: 'antigravity', model: 'claude-opus-5-5' }, emptySecondaryCatalog);
  const geminiPool = fm7.poolKeyFor({ provider: 'antigravity', model: 'gemini-4-neon' }, emptySecondaryCatalog);
  assert.equal(claudePool, 'antigravity::Claude and GPT models');
  assert.notEqual(claudePool, geminiPool, 'Antigravity Claude/GPT and Gemini pools must stay distinct even when secondaryGroups is empty');
  fm7.markExhausted({ provider: 'antigravity', model: 'claude-opus-5-5' }, emptySecondaryCatalog, { reason: '3p quota' });
  assert.equal(fm7.isExhausted({ provider: 'antigravity', model: 'claude-opus-5-5' }, emptySecondaryCatalog), true);
  assert.equal(fm7.isExhausted({ provider: 'antigravity', model: 'gemini-4-neon' }, emptySecondaryCatalog), false);

  // --- P1 #4: capturePartialOutput reads real DSH tool/result data.message.content and resolves callId -> toolName ---
  let obsDisposed4 = false;
  const dshToolCtx = {
    sessionQuery: {
      async observeSession() {
        return {
          events: [
            {
              type: 'assistant/message',
              data: {
                message: {
                  role: 'assistant',
                  content: [
                    { type: 'tool-call', id: 'call-write-42', name: 'write_file', arguments: '{"path":"corpus.json"}' },
                  ],
                },
              },
            },
            {
              type: 'tool/result',
              data: {
                message: {
                  role: 'tool',
                  toolCallId: 'call-write-42',
                  content: [{ type: 'text', text: 'Saved 128 normalized records to corpus.json' }],
                },
              },
            },
          ],
          [Symbol.dispose]() { obsDisposed4 = true; },
        };
      },
    },
    get(k) { return this[k]; },
  };
  const partial4 = await capturePartialOutput(dshToolCtx, { childId: 'child-4', cwd: dir, workspaceKind: 'artifact' });
  assert.equal(obsDisposed4, true);
  assert.match(partial4.partialText, /write_file/);
  assert.match(partial4.partialText, /Saved 128 normalized records to corpus\.json/);

  // --- P2 #12: NarratorService skips external-subagent & IntakeEngine reads view.visible ---
  const narrSvc12 = new NarratorService(null);
  const route12 = narrSvc12.resolveNarratorRoute({
    models: [
      { provider: 'agent-hub:ext', id: 'ext-fast', transportKind: 'external-subagent', benchmarks: { tier: 'fast', speed: 99 } },
      { provider: 'zai-54', id: 'glm-5.4', transportKind: 'native-spawn', benchmarks: { tier: 'strong', speed: 82 } },
    ],
  });
  assert.equal(route12.provider, 'zai-54', 'Narrator must never pick an external-subagent route');

  const intake12 = new IntakeEngine({
    tools: { getAll: () => [{ name: 'telegram_list_chats' }, { name: 'web_search' }] },
    get(k) { return this[k]; },
  });
  const caps12 = intake12.probeEnvironmentCapabilities({ isGitRepo: false, detectedChecks: [] }, { providers: [], models: [] });
  assert.equal(caps12.telegram, true);
  assert.equal(caps12.webSearch, true);

  // --- P2 #10: normalizeOrphanedRunningState closes waiting-user nodes & spans ---
  const waitingRun = {
    graph: { nodes: [{ id: 'n1', status: 'waiting-user', attempts: [{ status: 'running', startedAt: 1 }] }], edges: [] },
    timeline: [{ id: 'sp1', nodeId: 'n1', status: 'waiting-user', startedAt: 1, endedAt: null }],
  };
  normalizeOrphanedRunningState(waitingRun, 'cancelled');
  assert.equal(waitingRun.graph.nodes[0].status, 'cancelled');
  assert.equal(waitingRun.timeline[0].status, 'cancelled');
  assert.ok(waitingRun.timeline[0].endedAt);

  // --- P0 #1: Chained delivery nodes (reviewer -> synthesizer) splice cleanly without DAG cycle ---
  const catalogService = new ModelCatalogService(null);
  const chainedOrder = [];
  const chainedExec = new NodeExecutor(null, {
    customInvoke: async ({ role, label, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'researcher') {
        chainedOrder.push('research');
        await writeFile(join(cwd, 'notes.md'), '# Notes\n');
        return { ok: true, structured: { status: 'complete', summary: 'Research done', keyOutputs: ['notes.md'], blockerReason: '' } };
      }
      if (role === 'builder') {
        chainedOrder.push('obs-builder');
        await writeFile(join(cwd, 'impl.js'), 'export const ok = true;\n');
        return { ok: true, structured: { status: 'complete', summary: 'Built impl.js', keyOutputs: ['impl.js'], blockerReason: '' } };
      }
      if (role === 'benchmark') {
        chainedOrder.push('obs-benchmark');
        await writeFile(join(cwd, 'bench.json'), '{"score":1}\n');
        return { ok: true, structured: { status: 'complete', summary: 'Benchmarked', keyOutputs: ['bench.json'], blockerReason: '' } };
      }
      if (role === 'reviewer') {
        chainedOrder.push('reviewer');
        return { ok: true, structured: { status: 'complete', summary: 'Reviewed', deliverable: 'clean', artifacts: [], blockerReason: '' } };
      }
      if (role === 'synthesizer') {
        chainedOrder.push('synthesizer');
        await writeFile(join(cwd, 'final-report.md'), '# Final\n');
        return { ok: true, structured: { status: 'complete', summary: 'Synthesized', keyOutputs: ['final-report.md'], blockerReason: '' } };
      }
      if (role === 'critic') {
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Pass', findings: [] } };
      }
      throw new Error(`Unexpected role=${role}, label=${label}`);
    },
  });

  const chainedGraph = validateAndNormalizeGraph({
    title: 'Chained Delivery Deep Research',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'research-1', title: 'Researcher', role: 'researcher', objective: 'Research', isolation: 'artifact-subdir', dependsOn: ['orchestrator'], ralph: { enabled: true, maxRounds: 2, checks: [] } },
      { id: 'reviewer', title: 'Fact Reviewer', role: 'reviewer', objective: 'Review evidence', toolProfile: 'read-only', isolation: 'none', dependsOn: ['research-1'] },
      { id: 'synthesizer', title: 'Final Synthesizer', role: 'synthesizer', objective: 'Deliver', isolation: 'artifact-subdir', dependsOn: ['reviewer'], ralph: { enabled: true, maxRounds: 2, checks: [] } },
    ],
  });
  const chainedRun = {
    id: 'run-p0-chained',
    sessionId: 'sess-p0c',
    objective: 'Build an empirically benchmarked AI skill package',
    ambitionMode: 'masterpiece',
    intakeContract: { deliverables: ['research', 'implementation', 'benchmarks'], parallelism: 2 },
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: chainedGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    observerCheckpoints: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const chainedCtrl = new TestGraphRunController({
    run: chainedRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: chainedExec }),
    executor: chainedExec,
    flowObserver: new FlowObserver({ catalogService }),
    settings: { ...DEFAULT_SETTINGS, enableFlowObserver: true },
  });
  const chainedFinal = await chainedCtrl.execute();
  assert.equal(chainedFinal.status, 'completed', 'Chained reviewer -> synthesizer splice must complete with zero DAG cycle crashes');
  assert.deepEqual(chainedOrder, ['research', 'obs-builder', 'obs-benchmark', 'reviewer', 'synthesizer']);

  // --- P0 #2: Concurrent sibling preserves exact JS object identity during live graph mutation (insert_scout) ---
  let releaseSibling;
  const siblingGate = new Promise(res => { releaseSibling = res; });
  let scoutTriggered = false;
  let blockerRuns = 0;
  const siblingExec = new NodeExecutor(null, {
    customInvoke: async ({ role, label }) => {
      if (role === 'orchestrator' && label.includes('Intervene')) {
        return {
          ok: true,
          structured: {
            action: 'insert_scout',
            rationale: 'Need extra scout while sibling runs',
            lesson: 'Gather facts first',
            targetNodeIds: ['track-a'],
            scoutObjective: 'Inspect missing fact',
          },
        };
      }
      if (label.includes('Track B')) {
        await siblingGate;
        return { ok: true, structured: { status: 'complete', summary: 'Track B intact', deliverable: 'B-ok', artifacts: [], blockerReason: '' } };
      }
      if (role === 'scout' && label.includes('Targeted Scout')) {
        scoutTriggered = true;
        releaseSibling();
        return { ok: true, structured: { status: 'complete', summary: 'Scout ok', deliverable: 'fact', artifacts: [], blockerReason: '' } };
      }
      if (label.includes('Track A')) {
        blockerRuns++;
        if (blockerRuns === 1) {
          return { ok: true, structured: { status: 'blocked', summary: 'Need scout', deliverable: '', artifacts: [], blockerReason: 'Missing fact' } };
        }
        return { ok: true, structured: { status: 'complete', summary: 'Track A done', deliverable: 'A-ok', artifacts: [], blockerReason: '' } };
      }
      throw new Error(`Unexpected invoke: ${role} ${label}`);
    },
  });
  const sibGraph = validateAndNormalizeGraph({
    title: 'Concurrent Identity Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'track-a', title: 'Track A', role: 'architect', objective: 'A', dependsOn: ['orchestrator'] },
      { id: 'track-b', title: 'Track B', role: 'architect', objective: 'B', dependsOn: ['orchestrator'] },
    ],
  });
  const originalTrackBRef = sibGraph.nodes.find(n => n.id === 'track-b');
  const sibRun = {
    id: 'run-p0-identity',
    sessionId: 'sess-p0id',
    objective: 'Verify live node identity preservation',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: sibGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const sibCtrl = new TestGraphRunController({
    run: sibRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: siblingExec }),
    executor: siblingExec,
    settings: DEFAULT_SETTINGS,
  });
  const sibFinal = await sibCtrl.execute();
  assert.equal(sibFinal.status, 'completed');
  assert.equal(scoutTriggered, true);
  const finalTrackBRef = sibFinal.graph.nodes.find(n => n.id === 'track-b');
  assert.equal(finalTrackBRef, originalTrackBRef, 'Concurrent running sibling must keep exact JS object identity across live graph mutations');
  assert.equal(finalTrackBRef.status, 'completed');
  assert.equal(finalTrackBRef.outputSummary, 'Track B intact');

  // --- P1 #3: Critic failover without false stagnation + Round 2 worker failover preserving Round 1 critic findings + proactive critic pre-launch swap ---
  const p13CatalogCtx = {
    llm: {
      listProviders: () => [
        { id: 'antigravity', name: 'Antigravity' },
        { id: 'zai-54', name: 'Z.AI GLM' },
        { id: 'qwen-token-plan-individual', name: 'Qwen Token Plan' },
      ],
      listModels: async id => {
        if (id === 'antigravity') {
          return [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }, { id: 'gemini-4-neon', name: 'Gemini 4 Neon' }];
        }
        if (id === 'zai-54') return [{ id: 'glm-5.4', name: 'GLM-5.4' }];
        return [{ id: 'qwen4-max', name: 'Qwen4 Max' }];
      },
      resolveModelInfo: async () => null,
    },
    get(k) { return this[k]; },
  };
  const p13CatSvc = new ModelCatalogService(p13CatalogCtx);
  const p13Catalog = await p13CatSvc.listCatalog();

  let n1WorkerCalls = 0;
  let n1CriticCalls = 0;
  let n1Round2ReplacementPrompt = '';
  let n2CriticRouteUsed = null;
  let orchInterventions13 = 0;

  const p13Exec = new NodeExecutor(p13CatalogCtx, {
    customInvoke: async ({ role, label, route, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'orchestrator' && label.includes('Intervene')) {
        orchInterventions13++;
        throw new Error('P1 #3 failovers must NOT escalate to Orchestrator or trigger false stagnation!');
      }
      if (label.includes('Stage One') && role === 'builder') {
        n1WorkerCalls++;
        if (n1WorkerCalls === 1) {
          await writeFile(join(cwd, 'app.js'), 'export const v = 1;\n');
          return { ok: true, structured: { status: 'complete', summary: 'v1 written', keyOutputs: ['app.js'], blockerReason: '' } };
        }
        if (n1WorkerCalls === 2) {
          // Round 2 (immediately after in-loop Critic #1 -> Critic #2 failover requested changes with UNIQUE_CRITIC_FINDING_42,
          // WITHOUT wasting a worker respawn!): primary worker hits 0-token quota banner!
          return {
            ok: true,
            structured: null,
            rawText: '⚠ Third-party quota reached. Resets in 12h. Switch to Gemini models.',
            usage: { totalTokens: 0 },
          };
        }
        // Replacement worker after Round 2 failover MUST still receive Round 1 critic finding + failover brief!
        n1Round2ReplacementPrompt = prompt;
        await writeFile(join(cwd, 'app.js'), 'export const v = 2;\n');
        return { ok: true, structured: { status: 'complete', summary: 'v2 fixed edge case', keyOutputs: ['app.js'], blockerReason: '' } };
      }
      if (label.includes('Stage One') && role === 'critic') {
        n1CriticCalls++;
        if (n1CriticCalls === 1) {
          // Critic #1 hits rate limit -> must hot-swap critic WITHOUT poisoning attemptedDigests with false stagnation!
          return {
            ok: true,
            structured: null,
            rawText: 'Error 429: Too Many Requests — rate limit exceeded.',
            usage: { totalTokens: 0 },
          };
        }
        if (n1CriticCalls === 2) {
          // Replacement critic reviews v1 and requests changes
          return {
            ok: true,
            structured: {
              digest,
              verdict: 'changes-requested',
              summary: 'Fix edge case',
              findings: [{ severity: 'blocking', path: 'app.js', line: 1, evidence: 'UNIQUE_CRITIC_FINDING_42', suggestion: 'Return v = 2' }],
            },
          };
        }
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'v2 approved', findings: [] } };
      }
      if (label.includes('Stage Two') && role === 'builder') {
        await writeFile(join(cwd, 'two.js'), 'export const two = true;\n');
        return { ok: true, structured: { status: 'complete', summary: 'Stage two done', keyOutputs: ['two.js'], blockerReason: '' } };
      }
      if (label.includes('Stage Two') && role === 'critic') {
        n2CriticRouteUsed = route;
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Stage two pass', findings: [] } };
      }
      throw new Error(`Unexpected invoke: ${role} ${label}`);
    },
  });

  const p13Graph = validateAndNormalizeGraph({
    title: 'P1 #3 Critic & Round-2 Failover',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      {
        id: 'n1',
        title: 'Stage One',
        role: 'builder',
        objective: 'Build app.js',
        isolation: 'artifact-subdir',
        dependsOn: ['orchestrator'],
        route: { provider: 'antigravity', model: 'claude-opus-5-5' },
        ralph: { enabled: true, maxRounds: 4, criticRoute: { provider: 'zai-54', model: 'glm-5.4' }, checks: [] },
      },
      {
        id: 'n2',
        title: 'Stage Two',
        role: 'builder',
        objective: 'Build two.js',
        isolation: 'artifact-subdir',
        dependsOn: ['n1'],
        route: { provider: 'antigravity', model: 'gemini-4-neon' },
        // Critic points to already-exhausted claude-opus-5-5 -> must proactively pre-swap before launching!
        ralph: { enabled: true, maxRounds: 2, criticRoute: { provider: 'antigravity', model: 'claude-opus-5-5' }, checks: [] },
      },
    ],
  });
  const p13Run = {
    id: 'run-p13',
    sessionId: 'sess-p13',
    objective: 'Verify critic failover & Round 2 feedback retention',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: p13Graph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const p13Ctrl = new TestGraphRunController({
    run: p13Run,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: p13Catalog,
    catalogService: p13CatSvc,
    orchestrator: new OrchestratorAgent({ catalogService: p13CatSvc, executor: p13Exec }),
    executor: p13Exec,
    ctx: p13CatalogCtx,
    settings: { ...DEFAULT_SETTINGS, enableHotFailover: true },
  });
  const p13Final = await p13Ctrl.execute();
  assert.equal(p13Final.status, 'completed');
  assert.equal(orchInterventions13, 0);
  assert.match(n1Round2ReplacementPrompt, /UNIQUE_CRITIC_FINDING_42/, 'Round 2 worker hot failover MUST preserve Round 1 critic findings!');
  assert.notEqual(n2CriticRouteUsed?.model, 'claude-opus-5-5', 'Pre-launch check must proactively hot-swap exhausted criticRoute');

  // --- P2 #8: Manual killRespawnNode on in-flight node stamps status="killed" & killedBy="user" ---
  let krInFlightCalls = 0;
  let krCtrlRef = null;
  const krExec = new NodeExecutor(null, {
    customInvoke: async ({ signal }) => {
      krInFlightCalls++;
      if (krInFlightCalls === 1) {
        setTimeout(() => krCtrlRef.killRespawnNode('n-kr', { hint: 'Restart fresh now' }), 15);
        await new Promise((_res, rej) => {
          signal?.addEventListener('abort', () => rej(signal.reason ?? new Error('aborted')), { once: true });
        });
      }
      return { ok: true, structured: { status: 'complete', summary: 'Respawned cleanly', deliverable: 'ok', artifacts: [], blockerReason: '' } };
    },
  });
  const krGraph = validateAndNormalizeGraph({
    title: 'P2 #8 Kill Status Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      { id: 'n-kr', title: 'Killable Node', role: 'scout', objective: 'Work', dependsOn: ['orchestrator'] },
    ],
  });
  const krRun = {
    id: 'run-p28',
    sessionId: 'sess-p28',
    objective: 'Verify killRespawnNode stamps killed/user',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: krGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  krCtrlRef = new TestGraphRunController({
    run: krRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: krExec }),
    executor: krExec,
    settings: DEFAULT_SETTINGS,
  });
  const krFinal = await krCtrlRef.execute();
  assert.equal(krFinal.status, 'completed');
  const krNode = krFinal.graph.nodes.find(n => n.id === 'n-kr');
  assert.equal(krNode.attempts[0].status, 'killed', 'Manual killRespawnNode must mark aborted attempt as killed (not cancelled)');
  assert.equal(krNode.attempts[0].killedBy, 'user');

  // --- P1 #5: Background narration & session rename cancel cleanly on stop() without mutating state or calling rename ---
  let renameCalledAfterAbort = false;
  let narratorLlmAborted = false;
  const cancelCtx = {
    sessions: { get: () => ({ id: 'sess-cancel' }) },
    sessionTitle: {
      rename() { renameCalledAfterAbort = true; },
    },
    llm: {
      async prepareCall(config) {
        return {
          config,
          async *stream(opts) {
            await new Promise((resolve) => {
              const t = setTimeout(resolve, 300);
              opts.signal?.addEventListener('abort', () => {
                narratorLlmAborted = true;
                clearTimeout(t);
                resolve();
              }, { once: true });
            });
            opts.signal?.throwIfAborted?.();
            yield { type: 'text', text: 'Should never arrive' };
          },
        };
      },
    },
    get(k) { return this[k]; },
  };
  const cancelNarrator = new NarratorService(cancelCtx);
  const renameAc = new AbortController();
  const renamePromise = cancelNarrator.renameSessionForRun({
    sessionId: 'sess-cancel',
    preferredTitle: 'Agent Factory Plan',
    objective: 'Long objective to trigger LLM title',
    catalog: { models: [{ provider: 'zai-54', id: 'glm-5.4', transportKind: 'native-spawn' }] },
    settings: { enableAutoSessionRename: true, enableNarrator: true },
    signal: renameAc.signal,
  });
  await new Promise(r => setTimeout(r, 20));
  renameAc.abort(new Error('stopped'));
  const renameOutcome = await renamePromise;
  assert.equal(renameOutcome.renamed, false);
  assert.equal(renameCalledAfterAbort, false, 'Aborted renameSessionForRun must never invoke sessionTitle.rename');
  assert.equal(narratorLlmAborted, true, 'Aborting rename signal must abort in-flight direct LLM call');

  // Also test GraphRunController.stop() cancels pending node narration so MEMORY.md & run.digest are NOT written post-stop
  const narrStopDir = join(dir, 'narr-stop-run');
  const stopNarrRun = {
    id: 'run-p15-stop',
    sessionId: 'sess-p15',
    objective: 'Cancel narration on stop',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: validateAndNormalizeGraph({
      title: 'Stop Narration Test',
      workspaceKind: 'artifact',
      nodes: [
        { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
        { id: 's1', title: 'Fast Stage', role: 'scout', objective: 'Done fast', dependsOn: ['orchestrator'] },
        { id: 's2', title: 'Slow Stage', role: 'scout', objective: 'Slow', dependsOn: ['s1'] },
      ],
    }),
    digest: null,
    memory: null,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  let stopCtrlRef = null;
  const stopNarrExec = new NodeExecutor(null, {
    customInvoke: async ({ label, signal }) => {
      if (label.includes('Fast Stage')) {
        return { ok: true, structured: { status: 'complete', summary: 'Fast done', deliverable: 'd', artifacts: [], blockerReason: '' } };
      }
      // Slow stage triggers stop() while s1's background narration is in-flight!
      setTimeout(() => stopCtrlRef.stop('User stopped run'), 25);
      await new Promise((_res, rej) => {
        signal?.addEventListener('abort', () => rej(signal.reason ?? new Error('aborted')), { once: true });
      });
      return { ok: false, failureKind: 'aborted' };
    },
  });
  stopCtrlRef = new TestGraphRunController({
    run: stopNarrRun,
    workspaceRoot: narrStopDir,
    isGitRepo: false,
    catalog: { models: [{ provider: 'zai-54', id: 'glm-5.4', transportKind: 'native-spawn' }] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: stopNarrExec }),
    executor: stopNarrExec,
    narratorService: cancelNarrator,
    settings: { ...DEFAULT_SETTINGS, enableNarrator: true },
  });
  const stopFinal = await stopCtrlRef.execute();
  assert.equal(stopFinal.status, 'cancelled');
  assert.equal(stopFinal.digest, null, 'Cancelled narration must not write stale digest after stop()');

  // --- P2 #9: Integrator failover preserves existing _integration worktree without wiping it ---
  const { executeIntegratorNode } = await import('../core/execution/integrator-protocol.js');
  const { RunCostTracker } = await import('../core/execution/cost-tracker.js');
  const intRepo = await mkdtemp(join(tmpdir(), 'af-p29-int-'));
  t.after(() => rm(intRepo, { recursive: true, force: true }));
  const intGit = initGitRepo(intRepo);
  await writeFile(join(intRepo, 'partial-merge.js'), 'export const preserved = true;\n');
  intGit('add', 'partial-merge.js');
  intGit('-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'base');
  await writeFile(join(intRepo, 'partial-merge.js'), 'export const preserved = "edited-in-failover";\n');

  let prepareCalled = 0;
  let intPromptSeen = '';
  const fakeWtMgr = {
    baseHead: 'HEAD',
    integration: { dir: intRepo, branchName: 'factory/int-resume' },
    async prepareIntegrationWorktree() {
      prepareCalled++;
      throw new Error('prepareIntegrationWorktree MUST NOT be called when preserveExistingIntegration=true');
    },
    async normalizeIntegrationAgainstBase() {},
    async deliverIntegration() {
      return { delivered: true, strategy: 'working-tree' };
    },
  };
  const intExec = new NodeExecutor(null, {
    customInvoke: async ({ role, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'integrator') {
        intPromptSeen = prompt;
        return { ok: true, structured: { status: 'complete', summary: 'Resumed cleanly', keyOutputs: ['partial-merge.js'], blockerReason: '' } };
      }
      return { ok: true, structured: { digest, verdict: 'pass', summary: 'Clean', findings: [] } };
    },
  });
  const intRes = await executeIntegratorNode({
    node: {
      id: 'integrator',
      title: 'Integrator',
      role: 'integrator',
      objective: 'Merge and verify',
      route: { provider: 'zai-54', model: 'glm-5.4' },
      ralph: { enabled: true, maxRounds: 2, checks: [] },
      attempts: [],
      learnings: [],
    },
    worktreeManager: fakeWtMgr,
    upstreamBranchNodes: [],
    upstreamHandoffs: [],
    executor: intExec,
    costTracker: new RunCostTracker({}),
    settings: DEFAULT_SETTINGS,
    memoryBrief: 'FACT_FROM_MEMORY_P29',
    failoverBrief: 'FAILOVER_HANDOFF_P29',
    preserveExistingIntegration: true,
    allowBaselineMatch: true,
    attemptedDigests: new Set(),
    allowUnsandboxedShell: true,
  });
  assert.equal(intRes.outcome, 'completed');
  assert.equal(prepareCalled, 0, 'Existing _integration worktree must be preserved on failover continuation');
  assert.match(intPromptSeen, /FACT_FROM_MEMORY_P29/);
  assert.match(intPromptSeen, /FAILOVER_HANDOFF_P29/);
  assert.match(intPromptSeen, /RESUMED IN PRESERVED `_integration` WORKTREE/);

  // --- P2 #11: intakeContract.parallelism caps concurrent nodes & replanWithHint forwards ambitionMode/intakeContract ---
  let activeParallel = 0;
  let peakParallel = 0;
  const parExec = new NodeExecutor(null, {
    customInvoke: async () => {
      activeParallel++;
      peakParallel = Math.max(peakParallel, activeParallel);
      await new Promise(r => setTimeout(r, 25));
      activeParallel--;
      return { ok: true, structured: { status: 'complete', summary: 'Done', deliverable: 'ok', artifacts: [], blockerReason: '' } };
    },
  });
  const parRun = {
    id: 'run-p211',
    sessionId: 'sess-p211',
    objective: 'Parallel cap test',
    ambitionMode: 'masterpiece',
    intakeContract: { parallelism: 1, deliverables: ['code'], summary: 'Single-lane cap' },
    planMeta: { detectedCapabilities: { shell: true } },
    criteria: [],
    status: 'awaiting-approval',
    approvalMode: 'auto',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: validateAndNormalizeGraph({
      title: 'Parallel Cap',
      workspaceKind: 'artifact',
      nodes: [
        { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
        { id: 'p1', title: 'P1', role: 'scout', objective: 'Work 1', dependsOn: ['orchestrator'] },
        { id: 'p2', title: 'P2', role: 'scout', objective: 'Work 2', dependsOn: ['orchestrator'] },
        { id: 'p3', title: 'P3', role: 'scout', objective: 'Work 3', dependsOn: ['orchestrator'] },
      ],
    }),
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  let capturedReplanOpts = null;
  const spyOrch = {
    async synthesizePlan(opts) {
      capturedReplanOpts = opts;
      return {
        graph: parRun.graph,
        fallbackUsed: false,
        fallbackReason: null,
        route: null,
        usage: null,
        costUsd: null,
      };
    },
  };
  const parCtrl = new TestGraphRunController({
    run: parRun,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: spyOrch,
    executor: parExec,
    settings: { ...DEFAULT_SETTINGS, maxParallelNodes: 6 },
  });
  await parCtrl.replanWithHint('Add more depth');
  assert.equal(capturedReplanOpts?.ambitionMode, 'masterpiece', 'replanWithHint must forward ambitionMode');
  assert.equal(capturedReplanOpts?.intakeContract?.parallelism, 1, 'replanWithHint must forward intakeContract');
  assert.equal(capturedReplanOpts?.detectedCapabilities?.shell, true, 'replanWithHint must forward detectedCapabilities');
  assert.equal(typeof capturedReplanOpts?.onChildStarted, 'function', 'replanWithHint must forward onChildStarted');

  const parFinal = await parCtrl.execute();
  assert.equal(parFinal.status, 'completed');
  assert.equal(peakParallel, 1, 'GraphRunController must honor intakeContract.parallelism=1 over settings.maxParallelNodes=6');

  // --- P2 #12: FlowObserver insert_stage uses isolation="none" in git repo without downstream integrator ---
  const obsGit = new FlowObserver({ catalogService });
  const gitNoIntRun = {
    id: 'run-p212-git',
    objective: 'Build a CLI tool with full implementation',
    ambitionMode: 'masterpiece',
    useWorktrees: true,
    intakeContract: { deliverables: ['research', 'implementation'] },
    graph: {
      workspaceKind: 'git',
      nodes: [
        { id: 'orchestrator', role: 'orchestrator', status: 'completed', dependsOn: [] },
        { id: 'research-1', role: 'researcher', status: 'completed', dependsOn: ['orchestrator'], outputSummary: 'Spec ready' },
        { id: 'synthesizer', role: 'synthesizer', status: 'pending', dependsOn: ['research-1'] },
      ],
    },
    observerCheckpoints: [],
  };
  const gitObsDecision = await obsGit.inspectCheckpoint({
    run: gitNoIntRun,
    trigger: 'layer-complete',
    completedNode: gitNoIntRun.graph.nodes[1],
    layerIndex: 1,
    artifactList: [],
    settings: { enableFlowObserver: true, enableNarrator: false },
  });
  assert.equal(gitObsDecision.action, 'insert_stage');
  assert.equal(gitObsDecision.newStageSpec.isolation, 'none', 'Git repo without pending integrator must not orphan inserted stage in an unmerged worktree');
});

test('V5.0 Runtime: live childSessionId binding, inline deliverable.md materialization, checkpoint resume allowBaselineMatch, and quota sync in limitMode=none', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-v5-runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { mkdir, readFile } = await import('node:fs/promises');

  let quotaRefreshCount = 0;
  const fakeQuotaPlugin = {
    getOverview: () => ({
      updatedAt: Date.now(),
      providers: [{ id: 'anthropic', name: 'Anthropic', status: 'ok', remainingPercent: 84, windows: [] }],
    }),
    refreshProvider: async () => {
      quotaRefreshCount += 1;
      return {
        updatedAt: Date.now(),
        providers: [{ id: 'anthropic', name: 'Anthropic', status: 'ok', remainingPercent: 83, windows: [] }],
      };
    },
  };
  const mockCtx = { get: (k) => (k === 'localModelQuota' ? fakeQuotaPlugin : null) };
  const catalogService = new ModelCatalogService(mockCtx);

  const attemptEvents = [];
  let sawLiveWorkerSessionDuringRun = false;
  let sawLiveCriticSessionDuringRun = false;

  const exec = new NodeExecutor(null, {
    customInvoke: async ({ role, prompt, onChildStarted }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'scout') {
        onChildStarted?.('child-scout-live-1');
        // Note: scout is read-only and returns inline deliverable without creating disk files
        return {
          ok: true,
          childId: 'child-scout-live-1',
          structured: {
            status: 'complete',
            summary: 'Environment inspected cleanly',
            deliverable: '# Capability Matrix\nAll local tools verified.',
            artifacts: [],
            blockerReason: '',
          },
          costUsd: 0.02,
          usage: { input: 5000, output: 1000, cacheRead: 2000, cacheWrite: 0 },
        };
      }
      if (role === 'critic') {
        onChildStarted?.('child-critic-live-1');
        return {
          ok: true,
          childId: 'child-critic-live-1',
          structured: { digest, verdict: 'pass', summary: 'Looks great', findings: [] },
        };
      }
      throw new Error(`Unexpected role=${role}`);
    },
  });

  const graph = validateAndNormalizeGraph({
    title: 'V5 Live Runtime Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      {
        id: 'scout-1',
        title: 'Env Recon',
        role: 'scout',
        toolProfile: 'read-only',
        isolation: 'none',
        objective: 'Inspect environment',
        handoffArtifacts: ['recon/capability-matrix.json'],
        dependsOn: ['orchestrator'],
        ralph: { enabled: true, maxRounds: 2, checks: [] },
      },
    ],
  });

  const run = {
    id: 'run-v5-live',
    sessionId: 'sess-v5',
    objective: 'Verify V5 runtime fixes',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    limitMode: 'none',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  let persistCalls = 0;
  const ctrl = new TestGraphRunController({
    run,
    workspaceRoot: dir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: exec }),
    executor: exec,
    settings: { ...DEFAULT_SETTINGS },
    onPersist: async () => { persistCalls += 1; },
    onEvent: (type, payload) => {
      if (type === 'node:attempt') {
        attemptEvents.push(payload);
        if (payload.attempt?.childSessionId === 'child-scout-live-1' && payload.attempt?.status === 'running') {
          sawLiveWorkerSessionDuringRun = true;
        }
        if (payload.attempt?.criticSessionId === 'child-critic-live-1' && payload.attempt?.status === 'running') {
          sawLiveCriticSessionDuringRun = true;
        }
      }
    },
  });

  const finished = await ctrl.execute();
  assert.equal(finished.status, 'completed');
  assert.equal(sawLiveWorkerSessionDuringRun, true, 'attempt.childSessionId must be bound & emitted live on worker start');
  assert.equal(sawLiveCriticSessionDuringRun, true, 'attempt.criticSessionId must be bound & emitted live on critic start');
  assert.ok(quotaRefreshCount >= 1, 'Quota snapshot must refresh even in limitMode="none"');
  assert.ok(finished.telemetry?.quotaUsage?.anthropic, 'Live quotaUsage must be populated in telemetry even in limitMode="none"');
  assert.ok(persistCalls >= 2, 'Debounced/immediate persistence must flush during execution');

  // Auto-materialized deliverable.md for inline read-only scout!
  const scoutNode = finished.graph.nodes.find(n => n.id === 'scout-1');
  assert.ok(scoutNode.outputData?.actualArtifacts?.includes('artifacts/scout-1/deliverable.md'));
  const delivPath = join(dir, '.dsh-factory', 'runs', 'run-v5-live', 'artifacts', 'scout-1', 'deliverable.md');
  const delivContent = await readFile(delivPath, 'utf8');
  assert.match(delivContent, /Capability Matrix/);

  // Part 2: Checkpoint resume (`_resumedFromCheckpoint`) injects `existingWorkspaceFiles` & passes `allowBaselineMatch: true`
  const resumeDir = await mkdtemp(join(tmpdir(), 'af-v5-resume-'));
  t.after(() => rm(resumeDir, { recursive: true, force: true }));
  const artDir = join(resumeDir, '.dsh-factory', 'runs', 'run-v5-res', 'artifacts', 'research-1');
  await mkdir(artDir, { recursive: true });
  await writeFile(join(artDir, 'existing-analysis.md'), '# Saved from interrupted attempt\nComplete findings.\n');

  let capturedResumePrompt = '';
  const resumeExec = new NodeExecutor(null, {
    customInvoke: async ({ role, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'researcher') {
        capturedResumePrompt = prompt;
        // Intentionally does NOT write any new file — proves `allowBaselineMatch: true` accepts existing checkpoint files!
        return {
          ok: true,
          structured: {
            status: 'complete',
            summary: 'Verified existing checkpoint artifact and finalized',
            artifacts: ['existing-analysis.md'],
            blockerReason: '',
          },
        };
      }
      if (role === 'critic') {
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Checkpoint verified', findings: [] } };
      }
      throw new Error(`Unexpected role=${role}`);
    },
  });

  const resumeGraph = validateAndNormalizeGraph({
    title: 'Checkpoint Resume Test',
    workspaceKind: 'artifact',
    nodes: [
      { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Coord', dependsOn: [] },
      {
        id: 'research-1',
        title: 'Resumed Researcher',
        role: 'researcher',
        toolProfile: 'research',
        isolation: 'artifact-subdir',
        objective: 'Finalize research',
        dependsOn: ['orchestrator'],
        ralph: { enabled: true, maxRounds: 2, checks: [] },
      },
    ],
  });
  resumeGraph.nodes[1]._resumedFromCheckpoint = true;

  const resumeRun = {
    id: 'run-v5-res',
    sessionId: 'sess-v5-res',
    objective: 'Resume from checkpoint',
    criteria: [],
    status: 'planning',
    approvalMode: 'auto',
    limitMode: 'none',
    qualityPreset: 'balanced',
    useWorktrees: false,
    graph: resumeGraph,
    interventions: [],
    incidents: [],
    timeline: [],
    pendingQuestions: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const resumeCtrl = new TestGraphRunController({
    run: resumeRun,
    workspaceRoot: resumeDir,
    isGitRepo: false,
    catalog: { providers: [], models: [] },
    catalogService,
    orchestrator: new OrchestratorAgent({ catalogService, executor: resumeExec }),
    executor: resumeExec,
    settings: { ...DEFAULT_SETTINGS },
  });
  const resumedFinal = await resumeCtrl.execute();
  assert.equal(resumedFinal.status, 'completed', 'Checkpoint-resumed node with existing files must pass without failing baseline mutation gate');
  assert.match(capturedResumePrompt, /EXISTING CHECKPOINT FILES IN WORKSPACE/);
  assert.match(capturedResumePrompt, /existing-analysis\.md/);
  assert.ok(resumedFinal.graph.nodes[1].outputData?.actualArtifacts?.includes('artifacts/research-1/existing-analysis.md'));
});
