import test from 'node:test';
import assert from 'node:assert/strict';

import { createProactiveBotsRuntime } from '../index.js';
import { PRIME_BOT_ID } from '../core/domain/prime-bootstrap.js';
import { PRIME_TOOL_NAMES } from '../core/prime/prime-tools.js';
import { buildPrimePromptText } from '../core/prime/prompt-section.js';
import { executeDotsSlashCommand } from '../core/prime/slash-commands.js';
import { frames } from '../core/transport/follow.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { ProactiveJobsAnchor } from '../core/execution/jobs-anchor.js';
import { ConflictError, SecurityInvariantError } from '../core/shared/errors.js';

function createMockLocalMcpScope() {
  const policies = new Map();
  return {
    policies,
    setAgentPolicy(agentOrSessionId, policy) {
      if (!agentOrSessionId) return;
      if (!policy) {
        policies.delete(String(agentOrSessionId));
        return;
      }
      policies.set(String(agentOrSessionId), structuredClone(policy));
    },
    getAgentPolicy(agentOrSessionId) {
      if (!agentOrSessionId) return null;
      return policies.get(String(agentOrSessionId)) ?? null;
    },
    clearAgentPolicy(agentOrSessionId) {
      if (!agentOrSessionId) return;
      policies.delete(String(agentOrSessionId));
    },
  };
}

function createMockHostCtx() {
  const registeredTools = new Map();
  const registeredRoutes = new Map();
  const registeredCommands = new Map();
  const registeredSections = [];
  const listeners = new Map();
  const localMcpScope = createMockLocalMcpScope();

  return {
    registeredTools,
    registeredRoutes,
    registeredCommands,
    registeredSections,
    localMcpScope,
    on(event, handler) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => set.delete(handler);
    },
    async emitPreExecute(exec) {
      const handlers = [...(listeners.get('tools/pre-execute') ?? [])];
      const runChain = async (idx) => {
        if (idx >= handlers.length) {
          const policy = localMcpScope.getAgentPolicy(exec?.agentId ?? exec?.sessionId);
          const toolName = String(exec?.toolName ?? exec?.name ?? '');
          if (policy?.mode === 'read-only' && /(?:write|edit|delete|create|exec|bash|shell|send|post)/i.test(toolName)) {
            return { kind: 'deny', reason: `read_only_mode:${toolName}` };
          }
          return { kind: 'allow' };
        }
        try {
          const res = await handlers[idx](exec, () => runChain(idx + 1));
          return res ?? runChain(idx + 1);
        } catch (err) {
          return { kind: 'deny', reason: err?.message ?? String(err) };
        }
      };
      return runChain(0);
    },
    get(name) {
      if (name === 'localMcpScope') return localMcpScope;
      if (name === 'tools') {
        return {
          register: (def) => {
            registeredTools.set(def.name, def);
            return () => registeredTools.delete(def.name);
          },
          getAll: () => [...registeredTools.values()],
        };
      }
      if (name === 'connection') {
        return {
          fetch: {
            register: (route) => {
              registeredRoutes.set(route.path, route);
              return () => registeredRoutes.delete(route.path);
            },
          },
        };
      }
      if (name === 'systemPrompt') {
        return {
          section: (sec) => {
            registeredSections.push(sec);
            return () => {
              const idx = registeredSections.indexOf(sec);
              if (idx >= 0) registeredSections.splice(idx, 1);
            };
          },
        };
      }
      if (name === 'commands') {
        return {
          register: (cmd) => {
            registeredCommands.set(cmd.name, cmd);
            return () => registeredCommands.delete(cmd.name);
          },
        };
      }
      return this[name];
    },
  };
}

test('Full Runtime Bootstrap + All 23 Prime Tools + Privilege Non-Escalation Invariants', async () => {
  const ctx = createMockHostCtx();
  ctx.llm = {
    async prepareCall(config) {
      return {
        config,
        async *stream() {
          yield { type: 'text-delta', text: 'Swarm slice completed cleanly.' };
        },
      };
    },
  };
  const runtime = await createProactiveBotsRuntime(ctx, {});

  try {
    // All 23 Prime tools registered on ctx.tools!
    assert.equal(PRIME_TOOL_NAMES.length, 23);
    assert.ok(PRIME_TOOL_NAMES.includes('bot_browser'));
    assert.ok(PRIME_TOOL_NAMES.includes('bot_access'));
    assert.equal(ctx.registeredTools.size, PRIME_TOOL_NAMES.length);
    for (const toolName of PRIME_TOOL_NAMES) {
      assert.ok(ctx.registeredTools.has(toolName), `Missing tool: ${toolName}`);
    }

    // 1. Prime bootstrapped automatically
    const list1 = await runtime.primeHandlers.bot_list();
    assert.equal(list1.count, 1);
    assert.equal(list1.bots[0].id, PRIME_BOT_ID);

    // 2. bot_create with elevated shell + secretBindings MUST create bot in draft with stripped caps + pending ApprovalRequestRecord!
    const created = await runtime.primeHandlers.bot_create({
      slug: 'deploy-helper',
      name: 'Deploy Helper',
      horizon: 'H1_watcher',
      activateImmediately: true, // MUST be overridden to 'draft' because elevated scopes requested!
      capabilities: {
        shell: { enabled: true, mode: 'workspace_write' },
        secretBindings: [{ handle: 'deploy_key', credentialRecordId: 'cred_dep', injectionMode: 'env_var', allowedHosts: [] }],
      },
    });
    assert.equal(created.manifest.status, 'draft');
    assert.equal(created.manifest.capabilities.shell.enabled, false);
    assert.equal(created.manifest.capabilities.secretBindings.length, 0);
    assert.ok(created.pendingApproval);
    assert.equal(created.pendingApproval.riskTier, 'L4');

    // 3. bot_create with L4='autonomous' MUST deterministically throw SecurityInvariantError!
    await assert.rejects(
      () => runtime.primeHandlers.bot_create({
        name: 'Rogue Bot',
        governance: { riskOverrides: { L4: 'autonomous' } },
      }),
      SecurityInvariantError,
    );

    // 4. bot_grant_scope HARD NON-ESCALATION INVARIANT: ALWAYS creates ApprovalRequestRecord and NEVER mutates bot!
    const grantRes = await runtime.primeHandlers.bot_grant_scope({
      botId: created.manifest.id,
      grantKind: 'computer_use',
      spec: { allowedBundleIds: ['com.apple.Notes'] },
      reason: 'Need Notes automation',
    });
    assert.equal(grantRes.mutated, false);
    assert.equal(grantRes.requiresApproval, true);
    assert.equal(grantRes.riskTier, 'L4');
    const afterGrantBot = await runtime.repository.getBot(created.manifest.id);
    assert.equal(afterGrantBot.capabilities.computerUse.enabled, false);

    // 5. bot_update: safe CAS update succeeds; stale CAS throws ConflictError; >2x budget escalation creates L3 Approval!
    const safeUpdate = await runtime.primeHandlers.bot_update({
      botId: created.manifest.id,
      expectedRevision: created.manifest.revision,
      patch: { name: 'Deploy Helper v2' },
    });
    assert.equal(safeUpdate.updated, true);

    await assert.rejects(
      () => runtime.primeHandlers.bot_update({
        botId: created.manifest.id,
        expectedRevision: 1, // stale!
        patch: { name: 'Stale' },
      }),
      ConflictError,
    );

    const budgetJump = await runtime.primeHandlers.bot_update({
      botId: created.manifest.id,
      expectedRevision: safeUpdate.manifest.revision,
      patch: { budgets: { maxUsdPerDay: 50.0 } }, // >2x default $4.00!
    });
    assert.equal(budgetJump.updated, false);
    assert.equal(budgetJump.requiresApproval, true);
    assert.equal(budgetJump.approval.riskTier, 'L3');

    // 6. bot_clone ALWAYS strips secretBindings & crossBotReadGrants!
    const sourceWithGrants = await runtime.repository.saveBot({
      ...safeUpdate.manifest,
      capabilities: {
        ...safeUpdate.manifest.capabilities,
        secretBindings: [{ handle: 'gh', credentialRecordId: 'c1', injectionMode: 'http_header', allowedHosts: ['api.github.com'] }],
      },
      memoryScope: {
        ...safeUpdate.manifest.memoryScope,
        crossBotReadGrants: ['bot_other'],
      },
    });
    const cloned = await runtime.primeHandlers.bot_clone({
      sourceBotId: sourceWithGrants.id,
      newSlug: 'deploy-clone',
      newName: 'Deploy Clone',
    });
    assert.equal(cloned.manifest.capabilities.secretBindings.length, 0);
    assert.equal(cloned.manifest.memoryScope.crossBotReadGrants.length, 0);

    // 7. bot_archive protects immutable bot_prime and gates hard delete behind L4 approval!
    await assert.rejects(
      () => runtime.primeHandlers.bot_archive({ botId: PRIME_BOT_ID }),
      SecurityInvariantError,
    );
    const delReq = await runtime.primeHandlers.bot_archive({ botId: cloned.manifest.id, mode: 'delete' });
    assert.equal(delReq.deleted, false);
    assert.equal(delReq.requiresApproval, true);
    assert.equal(delReq.approval.riskTier, 'L4');

    const archRes = await runtime.primeHandlers.bot_archive({ botId: cloned.manifest.id, mode: 'archive' });
    assert.equal(archRes.archived, true);

    // 8. bot_inspect_memory, bot_mission_manage, bot_send_to_bot, swarm_dispatch, bot_audit_query, routing_switch_model
    const memProp = await runtime.primeHandlers.bot_inspect_memory({
      scope: 'life_graph',
      operation: 'propose_life_graph',
      edge: { fromEntityId: 'ent_u', toEntityId: 'ent_k8s', relation: 'uses', summaryText: 'User runs k8s on Frankfurt VPS' },
    });
    assert.equal(memProp.result.edge.trustTier, 'T2_PROPOSED');

    const msn = await runtime.primeHandlers.bot_mission_manage({
      action: 'create',
      botId: safeUpdate.manifest.id,
      payload: { title: 'Audit Cluster', objective: 'Check pods', status: 'active' },
    });
    assert.equal(msn.mission.status, 'active');

    const msgRes = await runtime.primeHandlers.bot_send_to_bot({
      toBotId: safeUpdate.manifest.id,
      message: 'Check staging deploy',
    });
    assert.equal(msgRes.delivered, true);

    const swarmRes = await runtime.primeHandlers.swarm_dispatch({
      pattern: 'fan_out_research',
      objective: 'Check docs',
      tasks: ['Slice A', 'Slice B'],
    });
    assert.equal(swarmRes.completedSlices, 2);

    const switchRes = await runtime.primeHandlers.routing_switch_model({
      botId: PRIME_BOT_ID,
      action: 'set_tier',
      tier: 'T3_ARCHITECT_PLANNER',
    });
    assert.equal(switchRes.ok, true);
    assert.equal(switchRes.resolved.selected.billingTier, 'flat_subscription');

    const auditRes = await runtime.primeHandlers.bot_audit_query({ verifyChain: true });
    assert.equal(auditRes.chainVerification.valid, true);
    assert.ok(auditRes.count >= 2);
  } finally {
    await runtime.dispose();
  }

  // Clean synchronous teardown removed all tools, routes, sections, and commands!
  assert.equal(ctx.registeredTools.size, 0);
  assert.equal(ctx.registeredRoutes.size, 0);
  assert.equal(ctx.registeredSections.length, 0);
  assert.equal(ctx.registeredCommands.size, 0);
});

test('KV-Cache-Safe Prompt Section (0 tokens when Prime tools absent) + Slash Commands (/dots, /dot) + Finite HTTP API', async () => {
  // Prompt section returns empty string (0 tokens!) when Prime tools are NOT declared
  assert.equal(buildPrimePromptText(['read', 'grep', 'bash']), '');
  const withPrime = buildPrimePromptText(['read', 'bot_list']);
  assert.ok(withPrime.includes('bot_grant_scope'));
  // Zero volatile timestamps in prompt section!
  assert.equal(/\d{4}-\d{2}-\d{2}/.test(withPrime), false);

  const ctx = createMockHostCtx();
  const runtime = await createProactiveBotsRuntime(ctx, {});

  try {
    // Slash commands
    const sList = await executeDotsSlashCommand(runtime, 'dots', '');
    assert.equal(sList.kind, 'success');
    assert.ok(sList.text.includes('prime'));

    const sModel = await executeDotsSlashCommand(runtime, 'dot', 'model tier T3');
    assert.equal(sModel.kind, 'success');
    assert.ok(sModel.text.includes('subscription_first'));

    const sPause = await executeDotsSlashCommand(runtime, 'dots', 'pause maintenance');
    assert.equal(sPause.kind, 'success');
    assert.equal(runtime.killSwitch.isGlobalPaused(), true);

    const sResume = await executeDotsSlashCommand(runtime, 'dots', 'resume');
    assert.equal(sResume.kind, 'success');
    assert.equal(runtime.killSwitch.isGlobalPaused(), false);

    // Trigger `/dot prime hello`
    const sMsg = await executeDotsSlashCommand(runtime, 'dot', 'prime check fleet status');
    assert.equal(sMsg.kind, 'success');
    assert.ok(sMsg.text.includes('[prime]'));

    // HTTP Controller smoke tests
    const templatesRoute = ctx.registeredRoutes.get('/api/proactive-bots/templates');
    const tplRes = await templatesRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/templates', { method: 'GET' }));
    const tplJson = await tplRes.json();
    assert.equal(tplJson.ok, true);
    assert.equal(tplJson.templates.length, 10);

    const botsRoute = ctx.registeredRoutes.get('/api/proactive-bots/bots');
    const botsRes = await botsRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/bots', { method: 'GET' }));
    const botsJson = await botsRes.json();
    assert.equal(botsJson.ok, true);
    assert.ok(botsJson.bots.some(b => b.id === PRIME_BOT_ID));

    const syncRoute = ctx.registeredRoutes.get('/api/proactive-bots/sync');
    const syncRes = await syncRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/sync?sinceSeq=0', { method: 'GET' }));
    const syncJson = await syncRes.json();
    assert.equal(syncJson.ok, true);
    assert.equal(typeof syncJson.currentSeq, 'number');
  } finally {
    await runtime.dispose();
  }
});

test('Transport follow stream (baseline + delta + overrun termination) & ProactiveJobsAnchor with DSH ctx.jobs + RunParentAnchor', async () => {
  // 1. Backpressure-safe follow frames stream
  const bus = new ProactiveEventBus();
  const ac = new AbortController();
  const gen = frames(bus, () => ({ bots: ['prime'] }), ac.signal, 2);

  const first = await gen.next();
  assert.equal(first.value.type, 'baseline');
  assert.deepEqual(first.value.payload, { bots: ['prime'] });

  bus.publish('bot/updated', { id: 'bot_1' });
  const second = await gen.next();
  assert.equal(second.value.type, 'bot/updated');

  // Trigger queue overrun (> limit=2) -> stream cleanly terminates so client reloads authoritative baseline
  bus.publish('e1', {});
  bus.publish('e2', {});
  bus.publish('e3', {});
  const afterOverrun = await gen.next();
  assert.equal(afterOverrun.done, true);

  // 2. ProactiveJobsAnchor integrates with ctx.jobs + ctx.agents synthetic RunParentAnchor
  const startedJobs = [];
  let anchorDisposed = false;
  let controllerDetached = false;
  const mockCtx = {
    get(k) {
      if (k === 'agents') {
        return {
          create: async ({ sessionId }) => ({
            agent: {
              id: sessionId,
              ctx: { jobs: { attachController: () => () => { controllerDetached = true; } } },
            },
            dispose: async () => { anchorDisposed = true; },
          }),
        };
      }
      if (k === 'jobs') {
        return {
          start: (spec) => {
            startedJobs.push(spec);
            spec.run();
            return 'job_1';
          },
          wait: async () => {},
        };
      }
      return undefined;
    },
  };

  const anchor = new ProactiveJobsAnchor(mockCtx);
  const result = await anchor.admit('run_anchor_test', {
    botId: 'bot_prime',
    runFn: async ({ parent }) => ({ ok: true, ownerId: parent.id }),
  });
  assert.equal(result.ok, true);
  assert.equal(startedJobs.length, 1);
  assert.equal(startedJobs[0].kind, 'proactive-bot');
  assert.equal(controllerDetached, true);
  assert.equal(anchorDisposed, true);
  await anchor.dispose();
});

test('Integrated Runtime mounts Voice Call HTTP routes, Cloud Bridge status/sync proxy, and DSH 0.3 tool output renderers', async () => {
  const ctx = createMockHostCtx();
  const mockFetch = async (url, init = {}) => {
    if (String(url).endsWith('/status')) {
      return Response.json({
        ok: true,
        connected: true,
        activeTransport: 'tunnel',
        cloudUrl: 'https://cloud.example.test',
        nodeId: 'test-node',
        lastSyncAt: '2026-12-18T12:15:00.000Z',
        outboxPending: 0,
        serverSeq: 7,
        capabilities: [{ id: 'local.fs', healthy: true }, { id: 'local.telegram', healthy: true }],
        waitingLocalBridgeCount: 0,
        telegramMode: 'mac_bridge',
      });
    }
    if (String(url).endsWith('/sync') && init.method === 'POST') {
      return Response.json({
        ok: true,
        pushed: 1,
        pulled: 2,
        headSeq: 9,
        pendingOutbox: 0,
        syncedAt: '2026-12-18T12:16:00.000Z',
      });
    }
    return Response.json({ ok: false }, { status: 404 });
  };

  const runtime = await createProactiveBotsRuntime(ctx, {}, { fetchImpl: mockFetch, cloudBridgeUrl: 'http://127.0.0.1:3849' });
  try {
    // All 18 Prime tools have DSH 0.3 output schema + render + presentCall + isConcurrencySafe
    assert.equal(ctx.registeredTools.size, PRIME_TOOL_NAMES.length);
    for (const def of ctx.registeredTools.values()) {
      assert.equal(typeof def.output?.render, 'function', `tool ${def.name} missing output.render`);
      assert.equal(typeof def.presentCall, 'function', `tool ${def.name} missing presentCall`);
      assert.equal(typeof def.isConcurrencySafe, 'function', `tool ${def.name} missing isConcurrencySafe`);
      const rendered = def.output.render({}, { ok: true });
      assert.equal(rendered[0].type, 'text');
    }

    // Cloud status & sync routes mounted and proxying cleanly
    const cloudRoute = ctx.registeredRoutes.get('/api/proactive-bots/cloud');
    assert.ok(cloudRoute, '/api/proactive-bots/cloud must be registered');
    const cGet = await (await cloudRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/cloud', { method: 'GET' }))).json();
    assert.equal(cGet.ok, true);
    assert.equal(cGet.connected, true);
    assert.equal(cGet.transport, 'tunnel');
    assert.equal(cGet.bridgeOnline, true);
    assert.deepEqual(cGet.bridgeCapabilities, ['local.fs', 'local.telegram']);

    const cPost = await (await cloudRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/cloud', {
      method: 'POST',
      body: JSON.stringify({ action: 'sync_now' }),
    }))).json();
    assert.equal(cPost.ok, true);
    assert.equal(cPost.serverSeq, 9);

    // Voice Call routes mounted via createProactiveBotsRuntime
    const engRoute = ctx.registeredRoutes.get('/api/proactive-bots/call/engines');
    assert.ok(engRoute, '/api/proactive-bots/call/engines must be registered');
    const engJson = await (await engRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/call/engines', { method: 'GET' }))).json();
    assert.equal(engJson.ok, true);
    assert.ok(Array.isArray(engJson.engines) && engJson.engines.length >= 6);

    // Settings persist Voice Call defaults cleanly across saveSettings
    const setRoute = ctx.registeredRoutes.get('/api/proactive-bots/settings');
    const savedSet = await (await setRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/settings', {
      method: 'POST',
      body: JSON.stringify({
        settings: {
          defaultTtsEngineId: 'gemini-3.8-flash-lite-tts',
          defaultFastBrain: 'zai/glm-5.3-flash',
          defaultDeepBrain: 'codex/gpt-6.3-astra',
          autoDeepDefault: false,
        },
      }),
    }))).json();
    assert.equal(savedSet.ok, true);
    assert.equal(savedSet.settings.defaultTtsEngineId, 'gemini-3.8-flash-lite-tts');
    assert.equal(savedSet.settings.defaultDeepBrain, 'codex/gpt-6.3-astra');
    assert.equal(savedSet.settings.autoDeepDefault, false);

    // Owner UI GET /api/proactive-bots/memory exposes T2_PROPOSED quarantine for 1-click confirmation
    runtime.dendrem.upsertEntity({ id: 'ent_u1', canonicalName: 'User', kind: 'person' }, { caller: 'user' });
    runtime.dendrem.upsertEntity({ id: 'ent_m5', canonicalName: 'Workstation', kind: 'project' }, { caller: 'user' });
    runtime.dendrem.upsertEdge({
      fromEntityId: 'ent_u1',
      toEntityId: 'ent_m5',
      relation: 'uses_machine',
      summaryText: 'User prefers Workstation local TTS',
    }, { caller: 'agent', botId: 'bot_prime' });

    const memRoute = ctx.registeredRoutes.get('/api/proactive-bots/memory');
    const ownerMem = await (await memRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/memory?scope=life_graph&q=Workstation', { method: 'GET' }))).json();
    assert.equal(ownerMem.ok, true);
    assert.equal(ownerMem.hits.some(h => h.trustTier === 'T2_PROPOSED' && h.fromLabel === 'User' && h.toLabel === 'Workstation'), true, 'Owner UI must see flattened T2_PROPOSED quarantined facts with entity labels');

    // Empty query in Life Graph UI also lists existing edges & entities
    const allMem = await (await memRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/memory?scope=life_graph', { method: 'GET' }))).json();
    assert.equal(allMem.ok, true);
    assert.equal(allMem.hits.some(h => h.trustTier === 'T2_PROPOSED'), true, 'Empty Life Graph query must list active edges including T2_PROPOSED');

    // Deliveries route returns persisted deliveries
    const delRoute = ctx.registeredRoutes.get('/api/proactive-bots/deliveries');
    assert.ok(delRoute, '/api/proactive-bots/deliveries must be registered');
    const delJson = await (await delRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/deliveries', { method: 'GET' }))).json();
    assert.equal(delJson.ok, true);
    assert.ok(Array.isArray(delJson.deliveries));
  } finally {
    await runtime.dispose();
  }
  assert.equal(ctx.registeredRoutes.size, 0);
});

test('BotRunner conforms strictly to DSH 0.3.0-rc.4 llm.prepareCall + subagents.startActivation (activation.result + output blocks)', async () => {
  const ctx = createMockHostCtx();
  const activationSpecs = [];
  let activationDisposed = false;
  let prepareCallSeen = false;

  ctx.llm = {
    async prepareCall(config, _signal, configure) {
      prepareCallSeen = true;
      const adjusted = typeof configure === 'function'
        ? configure({ ...config }, { reasoning: { efforts: [] } })
        : config;
      assert.equal(adjusted.reasoningEffort, undefined, 'Unsupported reasoningEffort must be stripped');
      return {
        config: adjusted,
        async *stream() {
          yield { type: 'text-delta', text: '{"actionNeeded":true,"urgency":0.8,"importance":0.8,"novelty":0.8,"confidence":0.9,"summary":"Check ready"}' };
        },
      };
    },
  };
  ctx.subagents = {
    async startActivation(spec) {
      activationSpecs.push(spec);
      assert.equal(spec.provider, 'spawn');
      assert.ok(Array.isArray(spec.prompt) && spec.prompt[0]?.type === 'text', 'prompt must be ContentBlock[]');
      assert.equal(typeof spec.label, 'string');
      return {
        childId: 'child_1',
        name: 'worker',
        result: Promise.resolve({
          output: [{ type: 'text', text: 'Real Prime reply via DSH subagent activation.result' }],
          stopReason: 'completed',
        }),
        async dispose() { activationDisposed = true; },
      };
    },
  };

  const runtime = await createProactiveBotsRuntime(ctx, {});
  try {
    // 1. Direct Prime chat (`bot_trigger_now`) bypasses Quiet Hours, keeps Prime un-restricted (no agentPreset stripping bot_* tools), and returns delivery + envelope
    const botsRoute = ctx.registeredRoutes.get('/api/proactive-bots/bots');
    const triggerRes = await (await botsRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/bots', {
      method: 'POST',
      body: JSON.stringify({ action: 'trigger', botId: 'bot_prime', promptOverride: 'Создай утреннего бота' }),
    }))).json();
    assert.equal(triggerRes.ok, true);
    assert.equal(triggerRes.run.status, 'completed');
    assert.equal(triggerRes.delivery.bodyMarkdown, 'Real Prime reply via DSH subagent activation.result');
    assert.equal(triggerRes.envelope.id, triggerRes.delivery.id);
    assert.equal(activationSpecs.length, 1);
    assert.equal(activationSpecs[0].agentPreset, undefined, 'Prime must NOT be stripped of bot_* tools by proactive-worker preset');
    assert.equal(activationDisposed, true);

    // 2. Non-direct Stage-1 triage uses exact DSH prepareCall(config, signal, configure) -> prepared.stream()
    const prime = await runtime.repository.getBot('bot_prime');
    const triage = await runtime.botRunner.runStage1Triage({
      bot: prime,
      trigger: null,
      prompt: 'Check inbox',
      route: { provider: 'qwen-token-plan-individual', model: 'qwen3.8-flash', reasoningEffort: 'high' },
    });
    assert.equal(prepareCallSeen, true);
    assert.equal(triage.actionNeeded, true);
    assert.equal(triage.summary, 'Check ready');
  } finally {
    await runtime.dispose();
  }
});

test('ProactiveJobsAnchor uses Cordis setup(agentCtx.inject([jobs])) and gracefully falls back on JOB_CONTROLLER_UNAVAILABLE', async () => {
  // 1. Cordis setup() callback attaches controller via agentCtx.inject(['jobs'])
  let injectedJobs = false;
  let detachedViaSetup = false;
  const cordisCtx = {
    get(k) {
      if (k === 'agents') {
        return {
          async create({ sessionId, setup }) {
            const agentCtx = {
              inject(deps, fn) {
                assert.deepEqual(deps, ['jobs']);
                injectedJobs = true;
                fn({
                  jobs: {
                    attachController() {
                      return () => { detachedViaSetup = true; };
                    },
                  },
                });
              },
            };
            setup?.(agentCtx);
            return { agent: { id: sessionId, ctx: agentCtx }, dispose: async () => {} };
          },
        };
      }
      if (k === 'jobs') {
        return {
          start(spec) {
            spec.run();
            return 'job_cordis';
          },
          async wait() {},
        };
      }
      return undefined;
    },
  };

  const anchorOk = new ProactiveJobsAnchor(cordisCtx);
  const resOk = await anchorOk.admit('run_cordis_1', {
    botId: 'bot_prime',
    runFn: async () => ({ ok: true, mode: 'cordis' }),
  });
  assert.equal(resOk.ok, true);
  assert.equal(injectedJobs, true);
  assert.equal(detachedViaSetup, true);
  await anchorOk.dispose();

  // 2. If host ctx.jobs.start still throws JOB_CONTROLLER_UNAVAILABLE, anchor falls back cleanly instead of crashing chat!
  const failingJobsCtx = {
    get(k) {
      if (k === 'agents') {
        return {
          async create({ sessionId }) {
            return { agent: { id: sessionId }, dispose: async () => {} };
          },
        };
      }
      if (k === 'jobs') {
        return {
          start() {
            throw new Error('background jobs unavailable: no job controller serves this agent (load @deepseek-ai/dsh-tool-jobs in its composition)');
          },
          async wait() {},
        };
      }
      return undefined;
    },
  };

  const anchorFallback = new ProactiveJobsAnchor(failingJobsCtx);
  const resFallback = await anchorFallback.admit('run_fallback_1', {
    botId: 'bot_prime',
    runFn: async () => ({ ok: true, recovered: true }),
  });
  assert.equal(resFallback.ok, true);
  assert.equal(resFallback.recovered, true);
  await anchorFallback.dispose();
});

test('Self-Awareness, Live Self-Configure, Self-Repair, Legacy Prime Upgrade & Durable Chat/Calls APIs', async () => {
  const ctx = createMockHostCtx();
  const spawnedPrompts = [];
  ctx.localVoice = { status: async () => ({ settings: { sttModelId: 'fixture-stt' } }) };
  ctx.subagents = {
    async startActivation(spec) {
      spawnedPrompts.push(spec);
      return {
        childId: 'child_self_1',
        name: 'engineer',
        result: Promise.resolve({
          output: [{ type: 'text', text: 'Self-repair patch verified: 56/56 tests pass.' }],
          stopReason: 'completed',
        }),
        async dispose() {},
      };
    },
  };

  const runtime = await createProactiveBotsRuntime(ctx, {});
  try {
    // 1. Prime bootstrapped with mascot fields & real capabilities
    const prime = await runtime.repository.getBot(PRIME_BOT_ID);
    assert.ok(prime.avatarSeed, 'Prime should have avatarSeed');
    assert.ok(prime.avatarStyle, 'Prime should have avatarStyle');
    assert.equal(prime.capabilities.shell.enabled, true);
    assert.equal(prime.capabilities.browser.mode, 'local_agent_chrome');

    // 2. bot_runtime_status reports live LLM, STT, TTS, and MCP servers
    const statusRes = await runtime.primeHandlers.bot_runtime_status({ botId: PRIME_BOT_ID });
    assert.equal(statusRes.botId, PRIME_BOT_ID);
    assert.ok(statusRes.chatModel);
    assert.equal(statusRes.stt?.modelId, 'fixture-stt');
    assert.ok(statusRes.tts?.configuredEngineId);
    assert.ok(Array.isArray(statusRes.mcp?.connectedServers));

    // 3. bot_self_configure hot-swaps mascot + TTS + routing live
    const cfgRes = await runtime.primeHandlers.bot_self_configure({
      botId: PRIME_BOT_ID,
      avatarStyle: 'akira_shades',
      avatarSeed: 'akira-prime-77',
      ttsEngineId: 'local-qwen3-tts-voicedesign',
      billingPolicy: 'subscription_first',
    });
    assert.equal(cfgRes.ok, true);
    const updatedPrime = await runtime.repository.getBot(PRIME_BOT_ID);
    assert.equal(updatedPrime.avatarStyle, 'akira_shades');
    assert.equal(updatedPrime.avatarSeed, 'akira-prime-77');
    assert.equal(updatedPrime.voiceConfig?.ttsEngineId, 'local-qwen3-tts-voicedesign');

    // 4. Direct chat persists both user & assistant messages into /api/proactive-bots/chat
    const botsRoute = ctx.registeredRoutes.get('/api/proactive-bots/bots');
    await botsRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/bots', {
      method: 'POST',
      body: JSON.stringify({ action: 'trigger', botId: PRIME_BOT_ID, promptOverride: 'Какая модель под тобой?' }),
    }));

    const chatRoute = ctx.registeredRoutes.get('/api/proactive-bots/chat');
    assert.ok(chatRoute, '/api/proactive-bots/chat must be registered');
    const chatJson = await (await chatRoute.fetch(new Request(`http://dsh.internal/api/proactive-bots/chat?botId=${PRIME_BOT_ID}`))).json();
    assert.equal(chatJson.ok, true);
    assert.ok(chatJson.messages.some(m => m.role === 'user' && m.text.includes('Какая модель')));
    assert.ok(chatJson.messages.some(m => m.role === 'assistant'));

    // Prompt passed into isolated worker includes runtime self-awareness block!
    assert.ok(spawnedPrompts[0].prompt[0].text.includes('LIVE RUNTIME SELF-AWARENESS'));

    // 5. GET /api/proactive-bots/runtime & /api/proactive-bots/calls respond cleanly
    const rtRoute = ctx.registeredRoutes.get('/api/proactive-bots/runtime');
    const rtJson = await (await rtRoute.fetch(new Request(`http://dsh.internal/api/proactive-bots/runtime?botId=${PRIME_BOT_ID}`))).json();
    assert.equal(rtJson.ok, true);
    assert.equal(rtJson.runtime.botId, PRIME_BOT_ID);

    const callsRoute = ctx.registeredRoutes.get('/api/proactive-bots/calls');
    const callsJson = await (await callsRoute.fetch(new Request(`http://dsh.internal/api/proactive-bots/calls?botId=${PRIME_BOT_ID}`))).json();
    assert.equal(callsJson.ok, true);
    assert.ok(Array.isArray(callsJson.calls));

    // 6. bot_self_repair spawns a dedicated engineering session + tracks mission
    const repairRes = await runtime.primeHandlers.bot_self_repair({
      botId: PRIME_BOT_ID,
      issueSummary: 'Check voice call transcript sync',
      endCallOnComplete: true,
    });
    assert.equal(repairRes.launched, true);
    assert.ok(repairRes.missionId);
    assert.equal(repairRes.endCallOnComplete, true);
  } finally {
    await runtime.dispose();
  }
});

test('Dot Two-Beat Chat Mode (direct + ack->typing->deep + abort_run) & Plugin-Agnostic Dictation API', async () => {
  const ctx = createMockHostCtx();
  const activityEvents = [];
  let subagentCalls = 0;

  ctx.subagents = {
    async startActivation(spec) {
      subagentCalls += 1;
      const promptText = spec.prompt?.[0]?.text ?? '';
      assert.match(promptText, /acknowledgment was already sent.*Do not repeat/i, 'Deep worker must receive priorAckText anti-repeat instruction');
      return {
        childId: `child_deep_${subagentCalls}`,
        name: 'worker',
        result: Promise.resolve({
          output: [
            { type: 'text', text: 'Проверю Telegram прямо сейчас...' },
            { type: 'text', text: '| Контакт | Статус |\n| --- | --- |\n| Алексей | Онлайн |' },
          ],
          stopReason: 'completed',
        }),
        async dispose() {},
      };
    },
  };

  let fastCallIdx = 0;
  ctx.llm = {
    async prepareCall(config) {
      // prepareCall also negotiates limits for the worker. Only consuming
      // the fast stream represents a second generation.
      return {
        config,
        async *stream() {
          if (++fastCallIdx === 1) {
            yield { type: 'text-delta', text: '{"mode":"direct"}\nПривет! Всё отлично, чем помочь?' };
          } else {
            yield { type: 'text-delta', text: '{"mode":"ack_then_deep","status":"Проверяю Telegram…"}\nСекунду, сейчас загляну в Telegram и вернусь с таблицей.' };
          }
        },
      };
    },
  };

  // Attach mock localVoice for dictation test
  ctx.localVoice = {
    async status() { return { ready: true, currentModelId: 'gigaam-dev' }; },
    async transcribeCallChunk(req) {
      return { text: `Распознано (${req.language})`, rawText: `Распознано (${req.language})`, modelId: 'gigaam-dev', filtered: false };
    },
  };

  const runtime = await createProactiveBotsRuntime(ctx, {});
  try {
    runtime.eventBus.subscribe(ev => {
      if (ev.type === 'bot/activity') activityEvents.push(ev.payload);
    });

    const botsRoute = ctx.registeredRoutes.get('/api/proactive-bots/bots');
    const chatRoute = ctx.registeredRoutes.get('/api/proactive-bots/chat');

    // 1. Direct mode: fast single reply, zero subagent spawn
    const r1 = await (await botsRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/bots', {
      method: 'POST',
      body: JSON.stringify({ action: 'trigger', botId: PRIME_BOT_ID, promptOverride: 'Привет!' }),
    }))).json();
    assert.equal(r1.ok, true);
    assert.equal(r1.beatMode, 'direct');
    assert.equal(subagentCalls, 0, 'Simple greeting must finish in Beat 1 without spawning subagent');

    // 2. Two-Beat mode: Beat 1 ack -> typing indicator -> Beat 2 deep table with pre-tool narration stripped
    const r2 = await (await botsRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/bots', {
      method: 'POST',
      body: JSON.stringify({ action: 'trigger', botId: PRIME_BOT_ID, promptOverride: 'Проверь Telegram и сделай таблицу' }),
    }))).json();
    assert.equal(r2.ok, true);
    assert.equal(subagentCalls, 1);

    const chat = await (await chatRoute.fetch(new Request(`http://dsh.internal/api/proactive-bots/chat?botId=${PRIME_BOT_ID}`))).json();
    const ackMsg = chat.messages.find(m => m.metadata?.beat === 'ack');
    const deepMsg = chat.messages.find(m => m.metadata?.beat === 'deep');
    assert.ok(ackMsg && ackMsg.text.includes('Секунду'), 'Beat 1 ack message persisted');
    assert.equal(ackMsg.metadata.route, 'local');
    assert.equal(fastCallIdx, 1, 'Telegram handoff only needs the worker, no second reflex bill');
    assert.ok(deepMsg && deepMsg.text.includes('| Контакт | Статус |'), 'Beat 2 deep table persisted');
    assert.doesNotMatch(deepMsg.text, /Проверю Telegram прямо сейчас/, 'Pre-tool narration block must be stripped');
    assert.ok(activityEvents.some(e => e.phase === 'typing' && e.label === 'Проверяю Telegram…' && Number.isFinite(e.startedAtMs)));
    assert.ok(activityEvents.some(e => e.phase === 'idle'));

    // 3. abort_run cancels runs without pausing the bot
    const abortRes = await (await botsRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/bots', {
      method: 'POST',
      body: JSON.stringify({ action: 'abort_run', botId: PRIME_BOT_ID }),
    }))).json();
    assert.equal(abortRes.ok, true);
    assert.equal(runtime.killSwitch.isBotPaused(PRIME_BOT_ID), false, 'abort_run must NOT pause the bot');

    // 4. Agnostic dictation endpoint uses localVoice when installed, degrades cleanly when absent
    const dictStatusRoute = ctx.registeredRoutes.get('/api/proactive-bots/dictation/status');
    const dictTranscribeRoute = ctx.registeredRoutes.get('/api/proactive-bots/dictation/transcribe');
    const st1 = await (await dictStatusRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/dictation/status'))).json();
    assert.equal(st1.available, true);
    assert.equal(st1.provider, 'localVoice');

    const tr1 = await (await dictTranscribeRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/dictation/transcribe', {
      method: 'POST',
      body: JSON.stringify({ audioBase64: 'UklGRg==', language: 'ru' }),
    }))).json();
    assert.equal(tr1.ok, true);
    assert.equal(tr1.text, 'Распознано (ru)');

    // Without voice-whisper or speechToText -> reports available: false cleanly (100% standalone/shareable!)
    const standaloneCtx = createMockHostCtx();
    const standaloneRuntime = await createProactiveBotsRuntime(standaloneCtx, {});
    try {
      const standaloneDictRoute = standaloneCtx.registeredRoutes.get('/api/proactive-bots/dictation/status');
      const st2 = await (await standaloneDictRoute.fetch(new Request('http://dsh.internal/api/proactive-bots/dictation/status'))).json();
      assert.equal(st2.available, false);
    } finally {
      await standaloneRuntime.dispose();
    }
  } finally {
    await runtime.dispose();
  }
});
