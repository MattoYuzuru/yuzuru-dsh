import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentFactoryRuntime } from '../index.js';
import { API_ROUTES } from '../core/transport/http-controller.js';
import { executeFactoryCommand } from '../core/agent/commands.js';
import { buildArmedDirective } from '../core/agent/prompt-section.js';

function createMockHostContext() {
  const routes = new Map();
  const registeredTools = new Map();
  const promptSections = [];
  const registeredCommands = [];
  const listeners = new Map();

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

  return {
    routes,
    registeredTools,
    promptSections,
    registeredCommands,
    storageDomain: { open: async () => mockDomain },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      },
    },
    tools: {
      include(source) {
        for (const def of source.getAll()) registeredTools.set(def.name, { def });
        return () => {
          for (const def of source.getAll()) registeredTools.delete(def.name);
        };
      },
    },
    systemPrompt: {
      section(sec) {
        promptSections.push(sec);
        return () => {};
      },
    },
    commands: {
      register(cmd) {
        registeredCommands.push(cmd);
        return () => {};
      },
    },
    llm: {
      listProviders: () => [
        { id: 'zai-54', name: 'Z.AI GLM' },
        { id: 'codex', name: 'OpenAI Codex' },
      ],
      listModels: async id => (id === 'codex'
        ? [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', maxTokens: 65_536 }]
        : [{ id: 'glm-5.4', name: 'GLM-5.4', maxTokens: 131_072 }]),
      resolveModelInfo: async () => ({ maxTokens: 65_536, reasoning: { defaultEffort: 'medium', efforts: [{ id: 'low' }, { id: 'high' }, { id: 'xhigh' }] } }),
    },
    subagents: {
      rootOf: agent => agent,
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
      return () => {};
    },
    emit(event, payload) {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    get(key) { return this[key]; },
  };
}

async function reqJson(route, method, path, body = null) {
  const request = new Request(`http://dsh.internal${path}`, {
    method,
    ...(body !== null ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  });
  const res = await route.fetch(request);
  return { status: res.status, data: await res.json() };
}

test('Host runtime: HTTP API, Remote event subscription, Composer arming, /factory commands, Review -> Edit -> Approve -> Save Blueprint', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-host-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const ctx = createMockHostContext();

  const runtime = await createAgentFactoryRuntime(ctx, {}, {
    customInvoke: async ({ role, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'orchestrator') {
        return {
          ok: true,
          structured: {
            title: 'Research Brief Factory',
            summary: 'Two-stage verified brief',
            workspaceKind: 'artifact',
            rationale: 'Clean non-code artifact pipeline',
            nodes: [
              { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Plan', acceptanceCriteria: [], dependsOn: [], isolation: 'none', ralphEnabled: false },
              { id: 'synth', title: 'Brief Author', role: 'synthesizer', objective: 'Write brief.md', acceptanceCriteria: ['brief.md written'], dependsOn: ['orchestrator'], isolation: 'artifact-subdir', ralphEnabled: true, ralphMaxRounds: 2, criticRoleLabel: 'Fact Judge' },
            ],
          },
        };
      }
      if (role === 'synthesizer') {
        await writeFile(join(cwd, 'brief.md'), '# Verified Brief\nAll checks ok.\n');
        return { ok: true, structured: { status: 'complete', summary: 'Wrote brief.md', keyOutputs: ['brief.md'], blockerReason: '' }, costUsd: 0.01 };
      }
      if (role === 'critic') {
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Verified', findings: [] }, costUsd: 0.005 };
      }
      throw new Error(`Unexpected role ${role}`);
    },
  });
  t.after(() => runtime.dispose());

  // 1. All 8 HTTP routes + 3 tools + /factory command registered
  assert.equal(ctx.routes.size, 8);
  assert.ok(ctx.routes.has(API_ROUTES.INTAKE));
  assert.ok(ctx.routes.has(API_ROUTES.ARTIFACTS));
  assert.ok(ctx.routes.has(API_ROUTES.ARTIFACT_CONTENT));
  assert.ok(ctx.registeredTools.has('factory_orchestrate'));
  assert.ok(ctx.registeredTools.has('factory_inspect'));
  assert.ok(ctx.registeredTools.has('factory_control'));
  assert.equal(ctx.registeredCommands.length, 1);

  // 2. Arm session via HTTP POST /api/agent-factory/session-mode
  const modeRes = await reqJson(ctx.routes.get(API_ROUTES.SESSION_MODE), 'POST', API_ROUTES.SESSION_MODE, {
    sessionId: 'chat-1',
    armed: true,
    qualityPreset: 'max',
    approvalMode: 'review',
    roleOverrides: { synthesizer: { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' } },
  });
  assert.equal(modeRes.status, 200);
  assert.equal(modeRes.data.mode.armed, true);
  assert.match(buildArmedDirective(modeRes.data.mode), /factory_orchestrate/);
  assert.match(buildArmedDirective(modeRes.data.mode), /gpt-6\.2-sol/);

  // Events are delivered through the shared DSH carrier, not a forever-open Fetch.
  assert.equal(ctx.routes.has('/api/agent-factory/events'), false);
  const observed = [];
  const off = runtime.service.eventBus.subscribe(event => observed.push(event.type));
  t.after(off);

  // 4. Create run via HTTP (review mode -> pauses at awaiting-approval)
  const createRes = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'create',
    sessionId: 'chat-1',
    cwd: dir,
    objective: 'Write a concise verified research brief',
    approvalMode: 'review',
  });
  assert.equal(createRes.status, 201);
  const runId = createRes.data.run.id;
  await new Promise(r => setTimeout(r, 30));

  const getRunRes = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'GET', `${API_ROUTES.RUNS}?runId=${runId}`);
  assert.equal(getRunRes.data.run.status, 'awaiting-approval');

  // 5. Approve run via HTTP and wait for completion
  const approveRes = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'approve',
    runId,
  });
  assert.equal(approveRes.status, 200);

  let finalRun;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 25));
    const check = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'GET', `${API_ROUTES.RUNS}?runId=${runId}`);
    if (check.data.run.status === 'completed') { finalRun = check.data.run; break; }
  }
  assert.ok(finalRun, 'Expected run to complete after approval');
  assert.equal(finalRun.status, 'completed');

  // 6. Save completed run as persistent Blueprint via HTTP
  const bpRes = await reqJson(ctx.routes.get(API_ROUTES.BLUEPRINTS), 'POST', API_ROUTES.BLUEPRINTS, {
    action: 'save_from_run',
    runId,
    name: 'My Research Brief Factory',
  });
  assert.equal(bpRes.status, 201);
  assert.equal(bpRes.data.blueprint.name, 'My Research Brief Factory');

  // 7. Verify Plan-like /factory slash command (bare toggle OFF<->ON, /factory off, /factory models, /factory <task>)
  const cmdModels = await executeFactoryCommand(runtime.service, { rawInput: 'models', agent: { id: 'chat-1' } });
  assert.equal(cmdModels.kind, 'success');
  assert.match(cmdModels.text, /gpt-6\.2-sol/);

  const cmdOff = await executeFactoryCommand(runtime.service, { rawInput: 'off', agent: { id: 'chat-1' } });
  assert.equal(cmdOff.kind, 'success');
  assert.equal(runtime.service.isSessionArmed('chat-1'), false);

  // Bare /factory toggles OFF -> ON -> OFF cleanly like /plan
  const toggleOn = await executeFactoryCommand(runtime.service, { rawInput: '', agent: { id: 'chat-1' } });
  assert.equal(toggleOn.kind, 'success');
  assert.match(toggleOn.text, /Factory mode ON/i);
  assert.equal(runtime.service.isSessionArmed('chat-1'), true);

  const toggleOff = await executeFactoryCommand(runtime.service, { rawInput: '', agent: { id: 'chat-1' } });
  assert.equal(toggleOff.kind, 'success');
  assert.match(toggleOff.text, /Factory mode OFF/i);
  assert.equal(runtime.service.isSessionArmed('chat-1'), false);

  // Direct `/factory <task>` arms Factory mode and launches Plan Synthesis immediately!
  const directTask = await executeFactoryCommand(runtime.service, {
    rawInput: 'Write a concise verified research brief directly via slash command',
    agent: { id: 'chat-1' },
  }, ctx);
  assert.equal(directTask.kind, 'success');
  assert.match(directTask.text, /Factory started/i);
  assert.equal(runtime.service.isSessionArmed('chat-1'), true);

  // Verify V2 defaults are active when not overridden
  const defaults = runtime.service.getSettings();
  assert.equal(defaults.defaultBudgetUsd, 25);
  assert.equal(defaults.defaultMaxTokens, 0);
  assert.equal(defaults.defaultLimitMode, 'none');
  assert.equal(defaults.defaultMaxRounds, 6);
  assert.equal(defaults.maxParallelNodes, 6);
  assert.equal(defaults.quotaAwareAutoRouting, true);

  assert.ok(observed.includes('run:created'));
  assert.ok(observed.includes('run:planned'));
});

test('RunParentAnchor & resolveWorkspaceCwd prevent null parent crashes under strict DSH agents.get(parent.id) === parent check', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-parent-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const explicitDir = join(dir, 'explicit');
  const headerDir = join(dir, 'header');
  const svcDir = join(dir, 'svc');
  const obsDir = join(dir, 'obs');
  const defaultDir = join(dir, 'default');
  const deletedDir = join(dir, 'does-not-exist');
  const notADirFile = join(dir, 'plain-file.txt');
  await Promise.all([
    mkdir(explicitDir, { recursive: true }),
    mkdir(headerDir, { recursive: true }),
    mkdir(svcDir, { recursive: true }),
    mkdir(obsDir, { recursive: true }),
    mkdir(defaultDir, { recursive: true }),
    writeFile(notADirFile, 'not a dir'),
  ]);

  const { RunParentAnchor, resolveWorkspaceCwd, extractParentModelSelection } = await import('../core/service/parent-resolver.js');
  const { NodeExecutor } = await import('../core/execution/node-executor.js');

  // 1. resolveWorkspaceCwd priority order + existing-dir validation + guaranteed Symbol.dispose on observeSession
  let observedDisposed = false;
  const wdCtx = {
    workingDirectory: {
      defaultDirectory: defaultDir,
      get: session => session?.wdFromSvc ?? null,
    },
    sessionQuery: {
      async observeSession(sid) {
        return {
          header: { cwd: sid === 'sess-obs' ? obsDir : null },
          projections: { values: { workingDirectory: defaultDir } },
          [Symbol.dispose]() { observedDisposed = true; },
        };
      },
    },
    get(k) { return this[k]; },
  };

  assert.equal(await resolveWorkspaceCwd(wdCtx, { explicitCwd: explicitDir }), explicitDir);
  assert.equal(await resolveWorkspaceCwd(wdCtx, { parent: { session: { header: { cwd: headerDir } } } }), headerDir);
  assert.equal(await resolveWorkspaceCwd(wdCtx, { parent: { session: { wdFromSvc: svcDir } } }), svcDir);
  assert.equal(await resolveWorkspaceCwd(wdCtx, { sessionId: 'sess-obs' }), obsDir);
  assert.equal(observedDisposed, true, 'observeSession handle must always be disposed');
  assert.equal(await resolveWorkspaceCwd(wdCtx, {}), defaultDir);
  // Deleted path or plain file must fall back cleanly to defaultDirectory -> process.cwd()
  assert.equal(await resolveWorkspaceCwd(wdCtx, { explicitCwd: deletedDir }), defaultDir);
  assert.equal(await resolveWorkspaceCwd(wdCtx, { explicitCwd: notADirFile }), defaultDir);
  assert.equal(await resolveWorkspaceCwd({}, { explicitCwd: deletedDir }), process.cwd());

  // 1b. extractParentModelSelection supports ReactLoopAgent `.model.current()` and `.options`
  assert.deepEqual(
    extractParentModelSelection({ model: { current: () => ({ provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' }) } }),
    { provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' },
  );
  assert.deepEqual(
    extractParentModelSelection({ options: { provider: 'zai-54', model: 'glm-5.4' } }),
    { provider: 'zai-54', model: 'glm-5.4' },
  );

  // 2. RunParentAnchor against strict DSH-style ctx.agents + ctx.subagents.startActivation + collision retries + sessionController.resolveAgent priority
  const liveAgents = new Map();
  const seenCreateIds = [];
  let createdAnchorCount = 0;
  let disposedAnchorCount = 0;
  let failCollisionsRemaining = 2; // First 2 create calls simulate SessionAlreadyExistsError & SessionAlreadyOwnedError!
  const resolverCalls = [];
  const strictCtx = {
    agents: {
      get: id => liveAgents.get(id),
      async create({ sessionId, agentOptions, meta }) {
        seenCreateIds.push(sessionId);
        if (failCollisionsRemaining === 2) {
          failCollisionsRemaining--;
          const err = new Error('Session already exists');
          err.name = 'SessionAlreadyExistsError';
          throw err;
        }
        if (failCollisionsRemaining === 1) {
          failCollisionsRemaining--;
          const err = new Error('Session already owned');
          err.name = 'SessionAlreadyOwnedError';
          throw err;
        }
        createdAnchorCount++;
        await new Promise(r => setTimeout(r, 10));
        const agent = { id: sessionId, agentOptions, session: { id: sessionId, header: { cwd: meta?.cwd } } };
        liveAgents.set(sessionId, agent);
        return {
          agent,
          async dispose() {
            disposedAnchorCount++;
            liveAgents.delete(sessionId);
          },
        };
      },
    },
    sessionController: {
      async resolveAgent(sid) {
        resolverCalls.push(`top:${sid}`);
        if (sid === 'sess-top') {
          const ag = { id: 'sess-top', session: { id: 'sess-top', header: { cwd: dir } } };
          liveAgents.set('sess-top', ag);
          return ag;
        }
        return null;
      },
      agents: {
        async resolveAgent(sid) {
          resolverCalls.push(`nested:${sid}`);
          if (sid === 'sess-lazy') {
            const ag = { id: 'sess-lazy', session: { id: 'sess-lazy', header: { cwd: dir } } };
            liveAgents.set('sess-lazy', ag);
            return { agent: ag };
          }
          return null;
        },
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'high' }),
    },
    subagents: {
      getProvider: () => ({ name: 'spawn', inheritsParentContext: false }),
      async startActivation(spec) {
        // Exact DSH dsh-subagent check!
        if (strictCtx.agents.get(spec.parent.id) !== spec.parent) {
          throw new Error('Parent agent is not registered');
        }
        return {
          childId: `child-${spec.parent.id}`,
          result: Promise.resolve({ stopReason: 'completed', structured: { status: 'complete', summary: 'ok', deliverable: 'ok', artifacts: [], blockerReason: '' } }),
          dispose: async () => {},
        };
      },
    },
    get(k) { return this[k]; },
  };

  // Studio launch: initialParent = null, sessionId = null -> retries collisions with fresh random nonces and shares ONE creation across parallel callers!
  const anchor = new RunParentAnchor({ ctx: strictCtx, runId: 'run-anchor-1', sessionId: null, initialParent: null, cwd: dir });
  const [p1, p2, p3] = await Promise.all([anchor.resolveParent(), anchor.resolveParent(), anchor.resolveParent()]);
  assert.equal(createdAnchorCount, 1, 'Concurrent resolveParent calls must share a single anchor creation');
  assert.equal(seenCreateIds.length, 3, 'Should retry twice after SessionAlreadyExistsError/SessionAlreadyOwnedError');
  assert.equal(new Set(seenCreateIds).size, 3, 'Every retry must use a fresh random nonce');
  assert.match(p1.id, /^factory-anchor-run-anchor-1-[0-9a-f]{8}$/);
  assert.equal(p1, p2);
  assert.equal(p2, p3);
  assert.equal(p1.agentOptions.provider, 'codex');

  // Invoke real NodeExecutor path with parent=null + resolveParent -> succeeds without null crash!
  const executor = new NodeExecutor(strictCtx);
  const okRes = await executor.invoke({
    parent: null,
    resolveParent: () => anchor.resolveParent(),
    cwd: dir,
    label: 'Anchor-backed node',
    role: 'scout',
    toolProfile: 'read-only',
    route: { provider: 'codex', model: 'gpt-6.2-sol', transport: 'native-spawn' },
    prompt: 'Inspect',
    outputSchema: { type: 'object', properties: { status: { type: 'string' } } },
  });
  assert.equal(okRes.ok, true);

  // Evict anchor mid-run -> next resolveParent transparently creates a fresh live anchor!
  liveAgents.delete(p1.id);
  const pRefreshed = await anchor.resolveParent();
  assert.notEqual(pRefreshed.id, p1.id);
  assert.equal(strictCtx.agents.get(pRefreshed.id), pRefreshed);

  await anchor.dispose();
  assert.ok(disposedAnchorCount >= 1);

  // Top-level sessionController.resolveAgent MUST be checked before sessionController.agents.resolveAgent!
  const topAnchor = new RunParentAnchor({ ctx: strictCtx, runId: 'run-top', sessionId: 'sess-top', initialParent: null, cwd: dir });
  const topParent = await topAnchor.resolveParent();
  assert.equal(topParent.id, 'sess-top');
  assert.deepEqual(resolverCalls, ['top:sess-top']);
  await topAnchor.dispose();

  // Falls through to sessionController.agents.resolveAgent when top-level returns null
  const lazyAnchor = new RunParentAnchor({ ctx: strictCtx, runId: 'run-lazy', sessionId: 'sess-lazy', initialParent: null, cwd: dir });
  const lazyParent = await lazyAnchor.resolveParent();
  assert.equal(lazyParent.id, 'sess-lazy');
  assert.deepEqual(resolverCalls, ['top:sess-top', 'top:sess-lazy', 'nested:sess-lazy']);
  await lazyAnchor.dispose();

  // Direct NodeExecutor call with parent=null and no resolveParent returns crisp error (never TypeError!)
  const badRes = await executor.invoke({
    parent: null,
    cwd: dir,
    label: 'Orphan node',
    role: 'scout',
    toolProfile: 'read-only',
    route: { provider: 'codex', model: 'gpt-6.2-sol', transport: 'native-spawn' },
    prompt: 'Inspect',
    outputSchema: { type: 'object', properties: { status: { type: 'string' } } },
  });
  assert.equal(badRes.ok, false);
  assert.match(badRes.error, /No active parent session available to run subagent/);
});

test('Async non-blocking planning streams plan:progress, decouples from HTTP abort, supports stop during planning, and records fallback metadata', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-async-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const ctx = createMockHostContext();

  let quotaRefreshCalls = 0;
  ctx.localModelQuota = {
    getOverview: () => ({
      available: true,
      providers: [{ id: 'codex', status: quotaRefreshCalls > 0 ? 'ok' : 'idle', remainingPercent: quotaRefreshCalls > 0 ? 80 : null }],
    }),
    getProviderQuota: () => ({ id: 'codex', status: quotaRefreshCalls > 0 ? 'ok' : 'idle', remainingPercent: quotaRefreshCalls > 0 ? 80 : null }),
    async refreshProvider() {
      quotaRefreshCalls++;
    },
  };

  let failPlanner = false;
  let plannerDelayMs = 80;
  let plannerInvocations = 0;

  const runtime = await createAgentFactoryRuntime(ctx, {}, {
    customInvoke: async ({ role, signal }) => {
      if (role === 'orchestrator') {
        plannerInvocations++;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, plannerDelayMs);
          signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')); }, { once: true });
        });
        if (failPlanner) {
          return { ok: false, error: 'Upstream planner 503', failureKind: 'provider-error' };
        }
        return {
          ok: true,
          structured: {
            title: 'Async Planned Factory',
            summary: 'Streamed plan',
            workspaceKind: 'artifact',
            rationale: 'Planned cleanly asynchronously',
            nodes: [
              { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Plan', acceptanceCriteria: [], dependsOn: [], isolation: 'none', ralphEnabled: false },
              { id: 'scout', title: 'Scout', role: 'scout', objective: 'Read', acceptanceCriteria: ['done'], dependsOn: ['orchestrator'], isolation: 'none', ralphEnabled: false },
            ],
          },
        };
      }
      return { ok: true, structured: { status: 'complete', summary: 'Scout ok', deliverable: 'data', artifacts: [], blockerReason: '' } };
    },
  });
  t.after(() => runtime.dispose());

  const seenEvents = [];
  runtime.service.eventBus.subscribe(ev => seenEvents.push(ev));

  // 1. HTTP create returns IMMEDIATELY (<50ms) with status === 'planning' even when planner takes 80ms!
  // Also simulate HTTP client closing request right after 201 — background run MUST NOT abort!
  const httpReqAc = new AbortController();
  const t0 = Date.now();
  const createReq = new Request(`http://dsh.internal${API_ROUTES.RUNS}`, {
    method: 'POST',
    signal: httpReqAc.signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'create',
      sessionId: 'chat-async',
      cwd: dir,
      objective: 'Research distributed consensus protocols',
      approvalMode: 'review',
      budgetUsd: 0,
      maxTokens: 0,
      limitMode: 'none',
    }),
  });
  const createResp = await ctx.routes.get(API_ROUTES.RUNS).fetch(createReq);
  const elapsed = Date.now() - t0;
  const createBody = await createResp.json();
  httpReqAc.abort(new Error('HTTP connection closed after 201'));

  assert.equal(createResp.status, 201);
  assert.ok(elapsed < 60, `Expected immediate non-blocking HTTP 201, took ${elapsed}ms`);
  assert.equal(createBody.run.status, 'planning');
  assert.equal(createBody.run.budgetUsd, 0, 'Explicit budgetUsd: 0 must override default 25');
  assert.equal(createBody.run.maxTokens, 0, 'Explicit maxTokens: 0 must override default');
  assert.equal(createBody.run.limitMode, 'none');

  const runId = createBody.run.id;
  // Wait for background plan synthesis to reach awaiting-approval
  let plannedRun = null;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 20));
    const current = runtime.service.getRun(runId);
    if (current?.status === 'awaiting-approval') { plannedRun = current; break; }
  }
  assert.ok(plannedRun, 'Background planning should finish even after HTTP request signal aborts');
  assert.equal(quotaRefreshCalls, 1, 'Idle quota providers should trigger best-effort refreshProvider');
  assert.equal(plannedRun.planMeta.usedFallback, false);
  assert.equal(plannedRun.planMeta.plannerError, null);
  assert.ok(plannedRun.planMeta.taskDomain?.primary);
  const progressStages = seenEvents.filter(e => e.type === 'plan:progress' && e.payload.runId === runId).map(e => e.payload.stage);
  assert.ok(progressStages.includes('inspecting_workspace'));
  assert.ok(progressStages.includes('loading_catalog'));
  assert.ok(progressStages.includes('synthesizing_plan'));
  assert.ok(progressStages.includes('hydrating_graph'));
  assert.ok(progressStages.includes('ready'));

  // 2. Stop during `planning` immediately cancels synthesis and marks run `stopped`!
  plannerDelayMs = 400;
  const slowCreate = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'create',
    sessionId: 'chat-stop-plan',
    cwd: dir,
    objective: 'Long planning run to cancel',
    approvalMode: 'auto',
  });
  assert.equal(slowCreate.status, 201);
  assert.equal(slowCreate.data.run.status, 'planning');
  await new Promise(r => setTimeout(r, 20));

  const stopRes = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'stop',
    runId: slowCreate.data.run.id,
    reason: 'User cancelled during planning',
  });
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.data.run.status, 'stopped');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(runtime.service.getRun(slowCreate.data.run.id).status, 'stopped');
  assert.equal(runtime.service.activeControllers.has(slowCreate.data.run.id), false);

  // 3. Planner failure records honest `planMeta.usedFallback = true` and `plannerError`!
  plannerDelayMs = 10;
  failPlanner = true;
  const fbCreate = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'create',
    sessionId: 'chat-fallback',
    cwd: dir,
    objective: 'Fallback metadata test',
    approvalMode: 'review',
  });
  let fbRun = null;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 20));
    const current = runtime.service.getRun(fbCreate.data.run.id);
    if (current?.status === 'awaiting-approval') { fbRun = current; break; }
  }
  assert.ok(fbRun);
  assert.equal(fbRun.planMeta.usedFallback, true);
  assert.match(fbRun.planMeta.plannerError, /Upstream planner 503/);
  assert.ok(plannerInvocations >= 3);
});

test('Restart run (retry_failed & from_scratch), kill_respawn on blocked runs, live update_limits, and Host-reload persisted hydration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-recover-'));
  const ctx = createMockHostContext();
  let runtime = null;
  let runtime2 = null;
  t.after(async () => {
    await runtime2?.dispose?.();
    await runtime?.dispose?.();
    await rm(dir, { recursive: true, force: true });
  });

  let workerCalls = 0;
  let shouldFailWorker = true;
  const customInvoke = async ({ role, label, cwd, prompt }) => {
    const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
    if (role === 'orchestrator' && label.includes('Intervene')) {
      return {
        ok: true,
        structured: {
          action: 'graceful_stop',
          rationale: 'Stop for manual retry test',
          lesson: 'Fix worker configuration',
          targetNodeIds: ['worker'],
        },
      };
    }
    if (role === 'orchestrator') {
      return {
        ok: true,
        structured: {
          title: 'Recovery Test Factory',
          summary: 'Scout -> Worker -> Finalizer',
          workspaceKind: 'artifact',
          rationale: 'Three stage recovery test',
          nodes: [
            { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Plan', acceptanceCriteria: [], dependsOn: [], isolation: 'none', ralphEnabled: false },
            { id: 'scout', title: 'Scout', role: 'scout', objective: 'Scout', acceptanceCriteria: ['ok'], dependsOn: ['orchestrator'], isolation: 'none', ralphEnabled: false },
            { id: 'worker', title: 'Worker', role: 'synthesizer', objective: 'Produce artifact', acceptanceCriteria: ['ok'], dependsOn: ['scout'], isolation: 'artifact-subdir', ralphEnabled: true, ralphMaxRounds: 2 },
          ],
        },
      };
    }
    if (role === 'scout') {
      return { ok: true, structured: { status: 'complete', summary: 'Scout finished', deliverable: 'context', artifacts: [], blockerReason: '' } };
    }
    if (role === 'synthesizer') {
      workerCalls++;
      if (shouldFailWorker) {
        return { ok: true, structured: { status: 'blocked', summary: 'Transient failure', keyOutputs: [], blockerReason: 'Missing API key' } };
      }
      await writeFile(join(cwd, 'out.md'), `Recovered on attempt ${workerCalls}\n`);
      return { ok: true, structured: { status: 'complete', summary: 'Worker recovered cleanly', keyOutputs: ['out.md'], blockerReason: '' } };
    }
    if (role === 'critic') {
      return { ok: true, structured: { digest, verdict: 'pass', summary: 'Looks great', findings: [] } };
    }
    throw new Error(`Unexpected role ${role}`);
  };

  runtime = await createAgentFactoryRuntime(ctx, {}, { customInvoke });

  // 1. Run until `worker` becomes `blocked` (scout is `completed`, worker is `blocked`)
  const created = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'create',
    sessionId: 'sess-rec',
    cwd: dir,
    objective: 'Test blocked recovery',
    approvalMode: 'auto',
  });
  const runId = created.data.run.id;
  let blockedRun = null;
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 25));
    const cur = runtime.service.getRun(runId);
    if (cur?.status === 'blocked') { blockedRun = cur; break; }
  }
  assert.ok(blockedRun, 'Run should reach blocked state');
  assert.equal(blockedRun.graph.nodes.find(n => n.id === 'scout').status, 'completed');
  assert.equal(blockedRun.graph.nodes.find(n => n.id === 'worker').status, 'blocked');
  assert.equal(runtime.service.activeControllers.has(runId), false, 'Controller should be cleaned up once blocked');

  // 2. Live update_limits on persisted run
  const limRes = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'update_limits',
    runId,
    limitMode: 'quota',
    budgetUsd: 0,
    providerQuotaLimits: { codex: { maxDeltaPercent: 20, window: 'weekly', minRemainingPercent: 10 } },
  });
  assert.equal(limRes.status, 200);
  assert.equal(limRes.data.run.limitMode, 'quota');
  assert.equal(limRes.data.run.providerQuotaLimits.codex.maxDeltaPercent, 20);

  // 3. kill_respawn_node on a BLOCKED persisted run (no active controller!) resumes via restartRun!
  shouldFailWorker = false;
  const krRes = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'kill_respawn_node',
    runId,
    nodeId: 'worker',
    hint: 'API key is now configured',
    route: { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
  });
  assert.equal(krRes.status, 200);

  let recoveredRun = null;
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 25));
    const cur = runtime.service.getRun(runId);
    if (cur?.status === 'completed') { recoveredRun = cur; break; }
  }
  assert.ok(recoveredRun, 'Blocked run should complete after kill_respawn_node');
  assert.equal(recoveredRun.graph.nodes.find(n => n.id === 'worker').route.model, 'gpt-6.2-sol');
  assert.equal(recoveredRun.graph.nodes.find(n => n.id === 'scout').attempts.length, 1, 'Already-completed scout must not be re-run in retry_failed mode');

  // 4. restart_run with mode="from_scratch" + approvalMode="review" resets all nodes cleanly
  const scratchRes = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'restart_run',
    runId,
    mode: 'from_scratch',
    approvalMode: 'review',
  });
  assert.equal(scratchRes.status, 200);
  await new Promise(r => setTimeout(r, 30));
  const reviewRun = runtime.service.getRun(runId);
  assert.equal(reviewRun.status, 'awaiting-approval');
  assert.equal(reviewRun.incidents.length, 0);
  assert.equal(reviewRun.graph.nodes.find(n => n.id === 'worker').attempts.length, 0);

  // 5. Host-reload hydration: simulate a fresh FactoryService reading the persisted awaiting-approval run from storageDomain
  // (clear activeControllers to simulate a hard Host restart without cancelling the persisted awaiting-approval record!)
  const persistedSnapshot = runtime.service.getRun(runId);
  runtime2 = await createAgentFactoryRuntime(ctx, {}, { customInvoke });
  await runtime2.repository.saveRun(persistedSnapshot);
  assert.equal(runtime2.service.activeControllers.has(runId), false);

  // swap_node_route, send_hint, edit_plan, replan, and approve MUST ALL work on the persisted run!
  const swapped = await runtime2.service.swapNodeRoute(runId, 'worker', { provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'high' });
  assert.equal(swapped.graph.nodes.find(n => n.id === 'worker').route.model, 'glm-5.4');

  const hinted = await runtime2.service.sendNodeHint(runId, 'worker', 'Keep summary crisp');
  assert.ok(hinted.graph.nodes.find(n => n.id === 'worker').learnings.some(l => l.includes('Keep summary crisp')));

  const replanned = await runtime2.service.replanRun(runId, 'Add concise verification criteria');
  assert.equal(replanned.status, 'awaiting-approval');
  assert.ok(replanned.graph.version >= 2);

  await runtime2.service.approveRun(runId);
  let hydratedFinal = null;
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 25));
    const cur = runtime2.service.getRun(runId);
    if (cur?.status === 'completed') { hydratedFinal = cur; break; }
  }
  assert.ok(hydratedFinal, 'Persisted awaiting-approval run must hydrate and complete after Host restart');

  // 6. Verify `factory_control` tool supports `restart_run` and completes cleanly
  const controlTool = ctx.registeredTools.get('factory_control')?.def;
  assert.ok(controlTool.parameters.properties.action.enum.includes('restart_run'));
  const toolRestarted = await controlTool.execute({ action: 'restart_run', runId, mode: 'from_scratch', approvalMode: 'auto' }, { agent: { id: 'sess-rec' } });
  assert.equal(toolRestarted.runId, runId);
  let toolFinal = null;
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 25));
    const cur = runtime2.service.getRun(runId);
    if (cur?.status === 'completed') { toolFinal = cur; break; }
  }
  assert.ok(toolFinal, 'factory_control restart_run should run to completion');
});

test('P0/P1/P2 regressions: DomainFactoryRepository partial saveSettings, early approval race, swapNodeRoute effort & transport, updateLimits validation, planner cost + retry telemetry, routeOverride, state fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-p012-'));
  const ctx = createMockHostContext();
  // Configure localAgentHub so `codex` is discovered as external-cli while `zai-54` is native-spawn!
  ctx.localAgentHub = {
    listProviders: () => [
      { id: 'codex', displayName: 'OpenAI Codex', kind: 'codex', enabled: true, ready: true, modelCount: 1, supportsSubagent: false },
    ],
    getCatalog: () => ({ updatedAt: Date.now(), providers: { codex: { models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }] } } }),
    onChange: () => () => {},
  };

  let runtime = null;
  t.after(async () => {
    await runtime?.dispose?.();
    await rm(dir, { recursive: true, force: true });
  });

  let scoutShouldBlock = false;
  runtime = await createAgentFactoryRuntime(ctx, {}, {
    customInvoke: async ({ role, label }) => {
      if (role === 'orchestrator' && label.includes('Intervene')) {
        return {
          ok: true,
          structured: { action: 'graceful_stop', rationale: 'Wait for retry', lesson: 'retry', targetNodeIds: ['scout'] },
          costUsd: 0.005,
        };
      }
      if (role === 'orchestrator') {
        return {
          ok: true,
          structured: {
            title: 'P0/P1/P2 Regression Factory',
            summary: 'Single scout node',
            workspaceKind: 'artifact',
            rationale: 'Clean test graph',
            nodes: [
              { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Plan', acceptanceCriteria: [], dependsOn: [], isolation: 'none', ralphEnabled: false },
              { id: 'scout', title: 'Scout', role: 'scout', objective: 'Read', acceptanceCriteria: ['done'], dependsOn: ['orchestrator'], isolation: 'none', ralphEnabled: false, preferredProvider: 'zai-54', preferredModel: 'glm-5.4' },
            ],
          },
          usage: { uncachedInputTokens: 500, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.012,
        };
      }
      if (scoutShouldBlock) {
        return {
          ok: true,
          structured: { status: 'blocked', summary: 'Blocked first', deliverable: '', artifacts: [], blockerReason: 'Blocked once' },
          usage: { uncachedInputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.02,
        };
      }
      return {
        ok: true,
        structured: { status: 'complete', summary: 'Scout ok', deliverable: 'done', artifacts: [], blockerReason: '' },
        usage: { uncachedInputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
        costUsd: 0.015,
      };
    },
  });

  // 1. P1 #9: DomainFactoryRepository.saveSettings preserves previously saved fields on partial update!
  await runtime.service.updateSettings({ defaultBudgetUsd: 42, defaultMaxRounds: 9 });
  const afterPartial = await runtime.service.updateSettings({ autoOpenRightbar: false });
  assert.equal(afterPartial.defaultBudgetUsd, 42, 'Partial saveSettings must preserve defaultBudgetUsd');
  assert.equal(afterPartial.defaultMaxRounds, 9, 'Partial saveSettings must preserve defaultMaxRounds');
  assert.equal(afterPartial.autoOpenRightbar, false);

  // 2. P0 #2: Early approval race — approve immediately inside `run:planned` event listener before waitForApproval awaits persist!
  let earlyApprovePromise = null;
  const unsub = runtime.service.eventBus.subscribe((ev) => {
    if (ev.type === 'run:planned' && !earlyApprovePromise) {
      assert.equal(ev.payload.run.status, 'awaiting-approval', 'run:planned must already be awaiting-approval in review mode');
      earlyApprovePromise = runtime.service.approveRun(ev.payload.run.id);
    }
  });
  const earlyRes = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'create',
    sessionId: 'sess-early',
    cwd: dir,
    objective: 'Test early approval race',
    approvalMode: 'review',
  });
  const earlyRunId = earlyRes.data.run.id;
  let earlyFinal = null;
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 20));
    const cur = runtime.service.getRun(earlyRunId);
    if (cur?.status === 'completed') { earlyFinal = cur; break; }
  }
  unsub();
  await earlyApprovePromise;
  assert.ok(earlyFinal, 'Early approval right on run:planned must never deadlock waitForApproval');
  // Planner cost ($0.012) + scout cost ($0.015) MUST BOTH be reflected in telemetry!
  assert.ok(earlyFinal.telemetry.totalUsd >= 0.026, `Expected planner + worker cost >= 0.026, got ${earlyFinal.telemetry.totalUsd}`);

  // Approving an already-completed run MUST return HTTP 400 (ValidationError)
  const dupApprove = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'approve',
    runId: earlyRunId,
  });
  assert.equal(dupApprove.status, 400);

  // 3. P1 #6: swapNodeRoute preserves provider/model on partial effort patch AND updates transport on provider/model swap!
  const effortOnly = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'swap_node_route',
    runId: earlyRunId,
    nodeId: 'scout',
    route: { reasoningEffort: 'xhigh' },
  });
  assert.equal(effortOnly.status, 200);
  const scoutAfterEffort = effortOnly.data.run.graph.nodes.find(n => n.id === 'scout');
  assert.equal(scoutAfterEffort.route.provider, 'zai-54', 'Partial effort swap must preserve provider');
  assert.equal(scoutAfterEffort.route.model, 'glm-5.4', 'Partial effort swap must preserve model');
  assert.equal(scoutAfterEffort.route.reasoningEffort, 'xhigh');

  const swapToExternal = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'swap_node_route',
    runId: earlyRunId,
    nodeId: 'scout',
    route: { provider: 'codex', model: 'gpt-6.2-sol' },
  });
  assert.equal(swapToExternal.status, 200);
  const scoutAfterSwap = swapToExternal.data.run.graph.nodes.find(n => n.id === 'scout');
  assert.equal(scoutAfterSwap.route.provider, 'codex');
  assert.equal(scoutAfterSwap.route.transport, 'external-cli', 'Provider swap must update transportKind from catalog');

  // 4. P2: update_limits rejects negative/NaN/invalid values with HTTP 400 (ValidationError) and syncs persisted telemetry!
  const badBudget = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'update_limits',
    runId: earlyRunId,
    budgetUsd: -5,
  });
  assert.equal(badBudget.status, 400);
  const badTokens = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'update_limits',
    runId: earlyRunId,
    maxTokens: -10,
  });
  assert.equal(badTokens.status, 400);
  const badMode = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'update_limits',
    runId: earlyRunId,
    limitMode: 'bogus',
  });
  assert.equal(badMode.status, 400);

  const okLimits = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'update_limits',
    runId: earlyRunId,
    limitMode: 'api-usd',
    budgetUsd: 10,
  });
  assert.equal(okLimits.status, 200);
  assert.equal(okLimits.data.run.telemetry.limitMode, 'api-usd');
  assert.equal(okLimits.data.run.telemetry.budgetUsd, 10);

  // 5. P2: retry_failed preserves cumulative telemetry AND HTTP restart_run forwards routeOverride!
  scoutShouldBlock = true;
  const blockedCreate = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'create',
    sessionId: 'sess-tele',
    cwd: dir,
    objective: 'Cumulative telemetry test',
    approvalMode: 'auto',
  });
  const teleRunId = blockedCreate.data.run.id;
  let teleBlocked = null;
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 20));
    const cur = runtime.service.getRun(teleRunId);
    if (cur?.status === 'blocked') { teleBlocked = cur; break; }
  }
  assert.ok(teleBlocked);
  const priorUsd = teleBlocked.telemetry.totalUsd;
  assert.ok(priorUsd >= 0.036, `Expected planner + blocked scout + intervene cost >= 0.036, got ${priorUsd}`);

  scoutShouldBlock = false;
  const retryRes = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'restart_run',
    runId: teleRunId,
    mode: 'retry_failed',
    routeOverride: { scout: { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'high' } },
  });
  assert.equal(retryRes.status, 200);
  let teleFinal = null;
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 20));
    const cur = runtime.service.getRun(teleRunId);
    if (cur?.status === 'completed') { teleFinal = cur; break; }
  }
  assert.ok(teleFinal);
  assert.equal(teleFinal.graph.nodes.find(n => n.id === 'scout').route.model, 'gpt-6.2-sol', 'HTTP restart_run must forward routeOverride');
  assert.ok(teleFinal.telemetry.totalUsd > priorUsd + 0.01, `retry_failed must preserve cumulative telemetry (before=${priorUsd}, after=${teleFinal.telemetry.totalUsd})`);

  // 6. P2: getStateSnapshot catalog fallback includes quotaConnected & quotaProviders
  const origListCatalog = runtime.catalogService.listCatalog.bind(runtime.catalogService);
  runtime.catalogService.listCatalog = async () => { throw new Error('boom'); };
  const snap = await runtime.service.getStateSnapshot('sess-tele');
  runtime.catalogService.listCatalog = origListCatalog;
  assert.equal(snap.catalog.quotaConnected, false);
  assert.deepEqual(snap.catalog.quotaProviders, []);
});

test('V3 IntakeEngine HTTP flow (start -> reply -> finalize), environment probe, ambitionMode, and /factory ambition', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-intake-v3-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const ctx = createMockHostContext();
  ctx.tools.getAll = () => ['telegram_get_messages', 'web_smart', 'bash', 'read_file', 'write_file'].map(name => ({ name }));

  const runtime = await createAgentFactoryRuntime(ctx, {}, {
    customInvoke: async ({ role, prompt }) => {
      if (role === 'orchestrator') {
        assert.match(prompt, /Ambition Mode: masterpiece/);
        assert.match(prompt, /Pre-Flight User Intake Contract/);
        assert.match(prompt, /Must cover holdout eval/);
        return {
          ok: true,
          structured: {
            title: 'Masterpiece Skill Factory',
            summary: 'Intake-backed plan',
            workspaceKind: 'artifact',
            rationale: 'Honored user intake contract',
            nodes: [
              { id: 'orchestrator', title: 'Orchestrator', shortTitle: 'Orch', role: 'orchestrator', tier: 'meta', objective: 'Plan', acceptanceCriteria: [], dependsOn: [], isolation: 'none', ralphEnabled: false },
              { id: 'scout', title: 'Recon Scout', shortTitle: 'Recon', role: 'scout', tier: 'recon', group: 'discovery', objective: 'Probe', acceptanceCriteria: ['done'], dependsOn: ['orchestrator'], isolation: 'none', ralphEnabled: false },
            ],
          },
        };
      }
      return { ok: true, structured: { status: 'complete', summary: 'Recon complete', deliverable: 'env ok', artifacts: [], blockerReason: '' } };
    },
  });
  t.after(() => runtime.dispose());

  // 1. Start intake via HTTP
  const startRes = await reqJson(ctx.routes.get(API_ROUTES.INTAKE), 'POST', API_ROUTES.INTAKE, {
    action: 'start',
    sessionId: 'chat-intake',
    cwd: dir,
    objective: 'Создать рабочий AI-скилл для анализа Telegram-каналов с holdout бенчмарками и установкой',
    ambitionMode: 'auto',
    lang: 'ru',
  });
  assert.equal(startRes.status, 201);
  const intake = startRes.data.intake;
  assert.ok(intake.intakeId);
  assert.equal(intake.recommendedAmbition, 'masterpiece');
  assert.equal(intake.detectedCapabilities.telegram, true);
  assert.equal(intake.detectedCapabilities.webSearch, true);
  assert.equal(intake.detectedCapabilities.shell, true);
  assert.equal(intake.detectedCapabilities.filesystem, true);
  assert.ok(intake.controls.some(c => c.id === 'deliverables' && c.kind === 'multi-select'));
  assert.ok(intake.controls.some(c => c.id === 'permissions' && c.kind === 'toggles'));
  assert.ok(intake.controls.some(c => c.id === 'reviewRigor' && c.kind === 'segmented'));
  assert.ok(intake.controls.some(c => c.id === 'parallelism' && c.kind === 'slider'));

  // 2. Reply to intake updating controls & clarification note
  const replyRes = await reqJson(ctx.routes.get(API_ROUTES.INTAKE), 'POST', API_ROUTES.INTAKE, {
    action: 'reply',
    intakeId: intake.intakeId,
    userMessage: 'Must cover holdout eval and stay drafts-only',
    controlValues: {
      deliverables: ['research', 'implementation', 'benchmarks', 'e2e'],
      permissions: { allowLocalInstall: true, allowRunServers: true, draftsOnly: true },
      parallelism: 10,
    },
  });
  assert.equal(replyRes.status, 200);
  assert.equal(replyRes.data.intake.controlValues.parallelism, 10);
  assert.ok(replyRes.data.intake.messages.some(m => m.role === 'user' && m.text.includes('holdout eval')));

  // 3. Finalize intake contract
  const finRes = await reqJson(ctx.routes.get(API_ROUTES.INTAKE), 'POST', API_ROUTES.INTAKE, {
    action: 'finalize',
    intakeId: intake.intakeId,
    ambitionMode: 'masterpiece',
  });
  assert.equal(finRes.status, 200);
  assert.equal(finRes.data.contract.ambitionMode, 'masterpiece');
  assert.equal(finRes.data.contract.parallelism, 10);
  assert.equal(finRes.data.contract.permissions.draftsOnly, true);
  assert.ok(finRes.data.contract.deliverables.includes('benchmarks'));

  // GET intake returns finalized state
  const getIntake = await reqJson(ctx.routes.get(API_ROUTES.INTAKE), 'GET', `${API_ROUTES.INTAKE}?intakeId=${intake.intakeId}`);
  assert.equal(getIntake.status, 200);
  assert.equal(getIntake.data.intake.finalized, true);

  // 4. Launch run using intakeId -> feeds intakeContract + ambitionMode into Orchestrator!
  const createRes = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'create',
    sessionId: 'chat-intake',
    cwd: dir,
    objective: intake.objective,
    intakeId: intake.intakeId,
    approvalMode: 'auto',
  });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.data.run.ambitionMode, 'masterpiece');
  assert.equal(createRes.data.run.intakeId, intake.intakeId);

  let doneRun = null;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 20));
    const cur = runtime.service.getRun(createRes.data.run.id);
    if (cur?.status === 'completed') { doneRun = cur; break; }
  }
  assert.ok(doneRun, 'Intake-backed run should plan and complete cleanly');
  assert.equal(doneRun.graph.nodes.find(n => n.id === 'scout').shortTitle, 'Recon');

  // 5. /factory ambition command & factory_orchestrate tool schema
  const ambRes = await executeFactoryCommand(runtime.service, { rawInput: 'ambition masterpiece', agent: { id: 'chat-amb' } });
  assert.equal(ambRes.kind, 'success');
  assert.equal(runtime.service.getSessionMode('chat-amb').ambitionMode, 'masterpiece');
  const orchTool = ctx.registeredTools.get('factory_orchestrate')?.def;
  assert.deepEqual(orchTool.parameters.properties.ambitionMode.enum, ['auto', 'standard', 'masterpiece']);
});

test('V3 Artifacts HTTP endpoints (/artifacts & /artifact-content), traversal rejection, enriched recentRuns, NarratorService direct LLM + MEMORY.md + UTF-8 rename, and Planner native retry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-v3-narrator-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const ctx = createMockHostContext();

  // Wire DSH-exact direct LLM prepareCall -> stream + live sessionTitle & cold sessionController rename!
  let directLlmCalls = 0;
  const renamedSessions = [];
  const liveSessions = new Map();
  const rootSession = { id: 'chat-v3' };
  const childSession = { id: 'child-stage-1' };
  liveSessions.set('chat-v3', rootSession);
  liveSessions.set('child-stage-1', childSession);

  ctx.sessions = { get: id => liveSessions.get(id) };
  ctx.sessionTitle = {
    rename(sess, title) {
      assert.ok(Buffer.byteLength(title, 'utf8') <= 76, `Title exceeded 76 UTF-8 bytes: "${title}"`);
      renamedSessions.push({ mode: 'live', id: sess.id, title });
      return { title };
    },
  };
  ctx.sessionController = {
    async rename({ sessionId, title }) {
      renamedSessions.push({ mode: 'cold', id: sessionId, title });
      return { title };
    },
  };

  // Multi-provider catalog including native flagship qwen4-max + qwen3.8-flash narrator + external-cli codex
  ctx.localAgentHub = {
    listProviders: () => [
      { id: 'codex', displayName: 'Codex CLI', kind: 'codex', enabled: true, ready: true, modelCount: 1, supportsSubagent: false },
    ],
    getCatalog: () => ({ updatedAt: Date.now(), providers: { codex: { models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }] } } }),
    onChange: () => () => {},
  };
  ctx.llm = {
    listProviders: () => [
      { id: 'codex', name: 'OpenAI Codex' },
      { id: 'qwen-token-plan', name: 'Qwen Token Plan' },
      { id: 'deepseek-official', name: 'DeepSeek' },
    ],
    listModels: async (id) => {
      if (id === 'codex') return [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }];
      if (id === 'qwen-token-plan') {
        return [
          { id: 'qwen4-max', name: 'Qwen 4 Max' },
          { id: 'qwen3.8-flash', name: 'Qwen 3.8 Flash' },
        ];
      }
      return [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }];
    },
    resolveModelInfo: async (_p, m) => ({
      maxTokens: 65_536,
      reasoning: { defaultEffort: 'medium', efforts: [{ id: 'low' }, { id: 'high' }] },
      id: m,
    }),
    async prepareCall(config, _signal, adjust) {
      const adjusted = adjust ? adjust(config, { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }) : config;
      return {
        config: adjusted,
        async *stream(options) {
          directLlmCalls++;
          const sys = String(options.system ?? '');
          let payload = 'Фабрика анализа данных';
          if (sys.includes('Agent Factory Narrator')) {
            payload = JSON.stringify({
              headline: 'Собран отчёт и скрипт проверки',
              bullets: ['Создан final-report.md', 'Написан скрипт bench.py'],
              deliverables: ['final-report.md', 'bench.py'],
              criticSummary: 'Независимый критик подтвердил качество',
            });
          } else if (sys.includes('Executive Digest')) {
            payload = JSON.stringify({
              digest: {
                headline: 'Пайплайн завершён с артефактами',
                summaryBullets: ['Все этапы прошли проверку'],
                primaryDeliverables: ['final-report.md', 'bench.py'],
                statusNarrative: '1/1 stage completed',
              },
              memory: {
                verifiedFacts: ['Создан рабочий скрипт bench.py'],
                decisions: ['Использован нативный retry оркестратора'],
                constraintsAndAccess: [],
                producedArtifacts: ['final-report.md', 'bench.py'],
                openRisks: [],
              },
            });
          }
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text: payload };
          yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };

  // Verify truncateUtf8Bytes never splits Cyrillic/emoji code points and strips ANSI/OSC
  const { truncateUtf8Bytes } = await import('../core/execution/narrator-service.js');
  const dirtyTitle = '\u001B]0;evil\u0007\u001B[31mПривет мир🚀 — Очень длинный заголовок на кириллице для проверки жёсткой обрезки по UTF-8 байтам\u001B[0m';
  const truncated = truncateUtf8Bytes(dirtyTitle, 40);
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= 40);
  assert.equal(truncated.includes('\u001B'), false);
  assert.equal(truncated.includes('evil'), false);
  assert.equal(Buffer.from(truncated, 'utf8').toString('utf8'), truncated);

  // Verify Planner native retry: primary planner times out once -> retries automatically on native flagship qwen4-max!
  const plannerAttempts = [];
  const runtime = await createAgentFactoryRuntime(ctx, {}, {
    customInvoke: async ({ role, route, cwd, prompt }) => {
      const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
      if (role === 'orchestrator') {
        plannerAttempts.push(`${route.provider}/${route.model}`);
        if (plannerAttempts.length === 1) {
          return { ok: false, failureKind: 'timeout', error: 'Primary external CLI planner timed out' };
        }
        return {
          ok: true,
          childId: 'child-stage-1',
          structured: {
            title: 'Agent Factory Plan',
            summary: 'Verified delivery plan',
            workspaceKind: 'artifact',
            rationale: 'Planned cleanly on native retry',
            nodes: [
              { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Plan', acceptanceCriteria: [], dependsOn: [], isolation: 'none', ralphEnabled: false },
              { id: 'synth', title: 'Delivery Builder', role: 'synthesizer', objective: 'Create report & script', acceptanceCriteria: ['artifacts created'], dependsOn: ['orchestrator'], isolation: 'artifact-subdir', ralphEnabled: true, ralphMaxRounds: 2 },
            ],
          },
        };
      }
      if (role === 'synthesizer') {
        await writeFile(join(cwd, 'final-report.md'), '# Final Report\nVerified findings.\n');
        await writeFile(join(cwd, 'bench.py'), 'print("ok")\n');
        return {
          ok: true,
          childId: 'child-stage-1',
          structured: { status: 'complete', summary: 'Built report & benchmark script', keyOutputs: ['final-report.md', 'bench.py'], blockerReason: '' },
          usage: { uncachedInputTokens: 200, outputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0 },
          costUsd: 0.01,
        };
      }
      if (role === 'critic') {
        return { ok: true, structured: { digest, verdict: 'pass', summary: 'Approved', findings: [] }, costUsd: 0.005 };
      }
      throw new Error(`Unexpected role ${role}`);
    },
  });
  t.after(() => runtime.dispose());

  // Check narrator route auto-selection prefers qwen-token-plan/qwen3.8-flash!
  const catalog = await runtime.catalogService.listCatalog();
  const narratorRoute = runtime.narratorService.resolveNarratorRoute(catalog, {});
  assert.deepEqual(narratorRoute, { provider: 'qwen-token-plan', model: 'qwen3.8-flash' });

  // Also test cold-session fallback when session is not live in ctx.sessions
  const coldRename = await runtime.narratorService.renameSessionForRun({
    sessionId: 'cold-sess-99',
    preferredTitle: 'Короткий тест',
    objective: 'Test cold rename',
    catalog,
    settings: { enableAutoSessionRename: true },
  });
  assert.equal(coldRename.renamed, true);
  assert.ok(renamedSessions.some(r => r.mode === 'cold' && r.id === 'cold-sess-99'));

  // Run full lifecycle end-to-end
  const finished = await runtime.service.startOrchestratedRun({
    sessionId: 'chat-v3',
    cwd: dir,
    objective: 'Собрать аналитический отчёт и benchmark скрипт для проверки качества',
    approvalMode: 'auto',
    awaitCompletion: true,
  });

  assert.equal(finished.status, 'completed');
  assert.equal(plannerAttempts.length, 2, 'Planner should automatically retry ONCE on native flagship before fallback');
  assert.equal(finished.planMeta.usedFallback, false, 'Native retry should avoid blueprint fallback');
  assert.equal(finished.planMeta.plannerRoute.model, 'qwen4-max');

  // Verify direct LLM narrator produced node.humanSummary, run.digest, run.memory, and MEMORY.md on disk!
  assert.ok(directLlmCalls >= 2, 'NarratorService must call ctx.llm directly');
  const synthNode = finished.graph.nodes.find(n => n.id === 'synth');
  assert.equal(synthNode.humanSummary.headline, 'Собран отчёт и скрипт проверки');
  assert.equal(finished.digest.headline, 'Пайплайн завершён с артефактами');
  assert.ok(finished.memory.verifiedFacts.includes('Создан рабочий скрипт bench.py'));

  // Verify live session & child session were renamed cleanly!
  assert.ok(renamedSessions.some(r => r.mode === 'live' && r.id === 'chat-v3'));
  assert.ok(renamedSessions.some(r => r.mode === 'live' && r.id === 'child-stage-1'));

  // Verify /api/agent-factory/artifacts lists final-report.md, bench.py, and MEMORY.md!
  const listRes = await reqJson(ctx.routes.get(API_ROUTES.ARTIFACTS), 'GET', `${API_ROUTES.ARTIFACTS}?runId=${finished.id}`);
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.exists, true);
  assert.ok(listRes.data.totalFiles >= 3);
  assert.ok(listRes.data.files.some(f => f.name === 'MEMORY.md'));
  assert.ok(listRes.data.files.some(f => f.name === 'final-report.md'));
  assert.ok(listRes.data.primaryEntryPath.endsWith('final-report.md'));

  // Verify /api/agent-factory/artifact-content reads MEMORY.md & final-report.md cleanly
  const memRes = await reqJson(
    ctx.routes.get(API_ROUTES.ARTIFACT_CONTENT),
    'GET',
    `${API_ROUTES.ARTIFACT_CONTENT}?runId=${finished.id}&path=MEMORY.md`,
  );
  assert.equal(memRes.status, 200);
  assert.match(memRes.data.content, /Factory Run Memory/);
  assert.match(memRes.data.content, /Создан рабочий скрипт bench\.py/);

  // Security check: path traversal MUST be rejected with HTTP 400!
  const trav1 = await reqJson(
    ctx.routes.get(API_ROUTES.ARTIFACT_CONTENT),
    'GET',
    `${API_ROUTES.ARTIFACT_CONTENT}?runId=${finished.id}&path=../secret.txt`,
  );
  assert.equal(trav1.status, 400);
  const trav2 = await reqJson(
    ctx.routes.get(API_ROUTES.ARTIFACT_CONTENT),
    'GET',
    `${API_ROUTES.ARTIFACT_CONTENT}?runId=${finished.id}&path=/etc/passwd`,
  );
  assert.equal(trav2.status, 400);

  // Verify enriched summarizeRunForList in /state
  const stateRes = await reqJson(ctx.routes.get(API_ROUTES.STATE), 'GET', `${API_ROUTES.STATE}?sessionId=chat-v3`);
  assert.equal(stateRes.status, 200);
  const summary = stateRes.data.recentRuns.find(r => r.id === finished.id);
  assert.ok(summary);
  assert.ok(summary.shortTitle);
  assert.equal(summary.ambitionMode, 'auto');
  assert.equal(summary.digestHeadline, 'Пайплайн завершён с артефактами');
  assert.ok(summary.artifactCount >= 2);
  assert.ok(summary.reusableAssetCount >= 1);
  assert.ok(summary.modelsUsed.length >= 1);
  assert.ok(summary.artifactsDir);
});

test('V5.0 Adaptive Pre-Flight (full prompt, mcp__* probe, ready fast-track), Narrator artifact truth, and refresh_quotas HTTP endpoint', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-v5-http-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const ctx = createMockHostContext();

  // Register double-underscore DSH MCP tools + shell + read/write
  ctx.tools.getAll = () => [
    { name: 'read' },
    { name: 'write' },
    { name: 'bash' },
    { name: 'web_smart' },
    { name: 'mcp__telegram-mcp__get_messages' },
    { name: 'mcp__chrome-devtools__navigate_page' },
  ];

  let quotaRefreshes = 0;
  ctx.localModelQuota = {
    getOverview: () => ({
      updatedAt: Date.now(),
      providers: [{ id: 'anthropic', name: 'Anthropic', status: 'ok', remainingPercent: 72 + quotaRefreshes, windows: [] }],
    }),
    refreshProvider: async () => {
      quotaRefreshes += 1;
      return {
        updatedAt: Date.now(),
        providers: [{ id: 'anthropic', name: 'Anthropic', status: 'ok', remainingPercent: 72 + quotaRefreshes, windows: [] }],
      };
    },
  };

  let capturedIntakePrompt = '';
  ctx.llm.prepareCall = async (config) => ({
    config,
    stream: async function* (req) {
      capturedIntakePrompt = JSON.stringify(req?.messages ?? []);
      yield {
        type: 'text-delta',
        text: JSON.stringify({
          readiness: 'ready',
          assistantMessage: 'Все ключевые требования уже есть в промпте — можно сразу собирать граф.',
          extractedFacts: ['Среда: Telegram MCP + Chrome DevTools', 'Ограничение: только черновики (drafts only)', 'Артефакт: рабочий MCP-тул + SKILL.md'],
          clarificationCards: [],
          followUpQuestions: [],
        }),
      };
    },
  });

  const runtime = await createAgentFactoryRuntime(ctx, { workspaceRoot: dir });
  t.after(async () => runtime.dispose());

  // 1. Long detailed objective (>2000 chars) must NOT be truncated at 1200 chars, and mcp__* probe must detect telegram + chrome-devtools!
  const tailMarker = 'CRITICAL_TAIL_REQUIREMENT_ZERO_CONTEXT_ROT_V5';
  const detailedPrompt = `${'Build a personal style-mimicry MCP engine with local privacy scrubber and benchmarks. '.repeat(25)}\n${tailMarker}`;
  assert.ok(detailedPrompt.length > 2000);

  const startRes = await reqJson(ctx.routes.get(API_ROUTES.INTAKE), 'POST', API_ROUTES.INTAKE, {
    action: 'start',
    objective: detailedPrompt,
    cwd: dir,
    ambitionMode: 'masterpiece',
  });
  assert.equal(startRes.status, 201);
  const intake = startRes.data.intake;
  assert.ok(capturedIntakePrompt.includes(tailMarker), 'Intake prompt must include full objective beyond 1200 chars!');
  assert.equal(intake.readiness, 'ready');
  assert.equal((intake.followUpQuestions ?? []).length, 0, 'Detailed ready brief must NOT inject useless generic fallback questions');
  assert.ok(Array.isArray(intake.extractedFacts) && intake.extractedFacts.length >= 2);
  assert.equal(intake.detectedCapabilities.telegram, true, 'Must detect mcp__telegram-mcp__*');
  assert.equal(intake.detectedCapabilities.filesystem, true, 'Must detect filesystem availability');
  assert.ok(Array.isArray(intake.detectedCapabilities.mcpServers) && intake.detectedCapabilities.mcpServers.includes('chrome-devtools'));

  // 2. NarratorService refreshRunDigestAndMemory must exclude pending nodes' handoffArtifacts from producedArtifacts!
  const { NarratorService } = await import('../core/execution/narrator-service.js');
  const narrator = new NarratorService({ catalogService: runtime.catalogService });
  const fakeRun = {
    id: 'run-truth-check',
    title: 'Truth Test',
    objective: 'Verify artifact truth',
    status: 'running',
    graph: {
      nodes: [
        { id: 'scout', title: 'Scout', role: 'scout', status: 'completed', outputSummary: 'Done', outputData: { actualArtifacts: ['artifacts/scout/deliverable.md'] } },
        { id: 'pending-builder', title: 'Builder', role: 'builder', status: 'pending', handoffArtifacts: ['ghost/uncreated-file.py'] },
      ],
    },
    memory: { verifiedFacts: [], decisions: [], constraintsAndAccess: [], producedArtifacts: [], openRisks: [] },
    incidents: [],
  };
  await narrator.refreshRunDigestAndMemory(fakeRun, {
    runDir: join(dir, '.dsh-factory', 'runs', 'run-truth-check'),
    artifactList: [{ relPath: 'artifacts/scout/deliverable.md' }],
    settings: { enableNarrator: false },
  });
  assert.ok(fakeRun.memory.producedArtifacts.includes('artifacts/scout/deliverable.md'));
  assert.equal(fakeRun.memory.producedArtifacts.includes('ghost/uncreated-file.py'), false, 'Pending handoffArtifacts must NEVER pollute producedArtifacts');

  // 3. POST /runs action='refresh_quotas' & GET /state?refreshQuotas=1 trigger live provider quota refresh!
  const beforeRefreshes = quotaRefreshes;
  const qRes = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, { action: 'refresh_quotas' });
  assert.equal(qRes.status, 200);
  assert.ok(quotaRefreshes > beforeRefreshes, 'refresh_quotas action must call localModelQuota.refresh()');
  assert.ok(Array.isArray(qRes.data.quotaProviders) && qRes.data.quotaProviders.length === 1);

  const stRes = await reqJson(ctx.routes.get(API_ROUTES.STATE), 'GET', `${API_ROUTES.STATE}?refreshQuotas=1`);
  assert.equal(stRes.status, 200);
  assert.ok(quotaRefreshes >= beforeRefreshes + 2, 'GET /state?refreshQuotas=1 must trigger live refresh');
});

test('Factory event transport detaches JSON fields and invalidates malformed frames without stopping work', async () => {
  const { FactoryEventBus } = await import('../core/service/event-bus.js');
  const bus = new FactoryEventBus();
  const frames = [];
  const off = bus.subscribe(frame => frames.push(frame));
  const run = { id: 'a', graph: { nodes: [{ id: 'a', optional: undefined }] } };
  bus.publish('run:updated', { run });
  assert.deepEqual(frames[0].payload.run.graph.nodes[0], { id: 'a' });
  const cyclic = {};
  cyclic.loop = cyclic;
  bus.publish('run:updated', cyclic);
  assert.equal(frames[1].type, 'state:invalidated');
  bus.publish('run:updated', { run });
  assert.ok(frames[2].payload.run.graph, 'the next update must include the complete graph');
  off();
});

test('activeControllers is retired synchronously on terminal transition before background drain finishes, and kill_respawn_node waits cleanly on draining run', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'af-term-race-'));
  const ctx = createMockHostContext();
  ctx.agents = { get: id => (id === 'sess-term-race' ? { id } : undefined) };
  const activeJobs = new Set();
  ctx.jobs = {
    start(spec) {
      const id = `job-${spec.owner}-${activeJobs.size}`;
      const handle = spec.run({});
      activeJobs.add(id);
      void Promise.resolve(handle.done).finally(() => activeJobs.delete(id));
      return id;
    },
    async wait() {},
  };

  let runtime = null;
  t.after(async () => {
    await runtime?.dispose?.();
    await rm(dir, { recursive: true, force: true });
  });

  let shouldBlockWorker = true;
  let workerAttempts = 0;
  const customInvoke = async ({ role, label, cwd, prompt }) => {
    const digest = /Snapshot digest to echo EXACTLY in your verdict: ([a-f0-9]{64})/.exec(prompt)?.[1] ?? 'none';
    if (role === 'orchestrator' && label.includes('Intervene')) {
      return {
        ok: true,
        structured: { action: 'graceful_stop', rationale: 'Blocked', lesson: 'Fix', targetNodeIds: ['worker'] },
      };
    }
    if (role === 'orchestrator') {
      return {
        ok: true,
        structured: {
          title: 'Terminal Race Factory',
          summary: 'Scout -> Worker',
          workspaceKind: 'artifact',
          rationale: 'Verify terminal activeControllers retirement',
          nodes: [
            { id: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', objective: 'Plan', acceptanceCriteria: [], dependsOn: [], isolation: 'none', ralphEnabled: false },
            { id: 'scout', title: 'Scout', role: 'scout', objective: 'Scout', acceptanceCriteria: ['ok'], dependsOn: ['orchestrator'], isolation: 'none', ralphEnabled: false },
            { id: 'worker', title: 'Worker', role: 'synthesizer', objective: 'Produce artifact', acceptanceCriteria: ['ok'], dependsOn: ['scout'], isolation: 'artifact-subdir', ralphEnabled: true, ralphMaxRounds: 2 },
          ],
        },
      };
    }
    if (role === 'scout') {
      return { ok: true, structured: { status: 'complete', summary: 'Scout ok', deliverable: 'ok', artifacts: [], blockerReason: '' } };
    }
    if (role === 'synthesizer') {
      workerAttempts++;
      if (shouldBlockWorker) {
        return { ok: true, structured: { status: 'blocked', summary: 'Needs fix', keyOutputs: [], blockerReason: 'Blocked once' } };
      }
      await writeFile(join(cwd, 'out.md'), `ok-${workerAttempts}\n`);
      return { ok: true, structured: { status: 'complete', summary: 'Done', keyOutputs: ['out.md'], blockerReason: '' } };
    }
    if (role === 'critic') {
      return { ok: true, structured: { digest, verdict: 'pass', summary: 'Pass', findings: [] } };
    }
    throw new Error(`Unexpected role ${role}`);
  };

  runtime = await createAgentFactoryRuntime(ctx, {}, { customInvoke });
  const narrationStarted = Promise.withResolvers();
  const releaseNarration = Promise.withResolvers();
  let heldFirst = false;
  const origSummarize = runtime.narratorService.summarizeNode.bind(runtime.narratorService);
  runtime.narratorService.summarizeNode = async (...args) => {
    if (!heldFirst) {
      heldFirst = true;
      narrationStarted.resolve();
      await releaseNarration.promise;
    }
    return await origSummarize(...args);
  };

  const created = await reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'create',
    sessionId: 'sess-term-race',
    cwd: dir,
    objective: 'Verify activeControllers cleanup during drain',
    approvalMode: 'auto',
  });
  const runId = created.data.run.id;
  await narrationStarted.promise;

  // Wait until getRun(runId) first reports 'blocked' while background narration is still held open.
  let blockedSnapshot = null;
  for (let i = 0; i < 80; i++) {
    const cur = runtime.service.getRun(runId);
    if (cur?.status === 'blocked') {
      blockedSnapshot = cur;
      break;
    }
    await new Promise(r => setTimeout(r, 15));
  }
  assert.ok(blockedSnapshot, 'Run should reach blocked status while background drain is still pending');
  assert.equal(runtime.service.activeControllers.has(runId), false, 'activeControllers must already be cleared the instant blocked is observed');
  assert.equal(runtime.service.activePromises.has(runId), true, 'activePromises must remain tracked while background tasks drain');

  // Calling kill_respawn_node while the terminal controller is still draining must wait cleanly and recover.
  shouldBlockWorker = false;
  const respawnReq = reqJson(ctx.routes.get(API_ROUTES.RUNS), 'POST', API_ROUTES.RUNS, {
    action: 'kill_respawn_node',
    runId,
    nodeId: 'worker',
    hint: 'Fixed now',
  });
  await new Promise(r => setTimeout(r, 30));
  releaseNarration.resolve();

  const krRes = await respawnReq;
  assert.equal(krRes.status, 200, `kill_respawn_node should succeed cleanly while draining: ${JSON.stringify(krRes.data)}`);

  let completedSnapshot = null;
  for (let i = 0; i < 80; i++) {
    const cur = runtime.service.getRun(runId);
    if (cur?.status === 'completed') {
      completedSnapshot = cur;
      break;
    }
    await new Promise(r => setTimeout(r, 20));
  }
  assert.ok(completedSnapshot, 'Run should complete after kill_respawn_node recovery');
  assert.equal(workerAttempts, 2);
});
