import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { BotMemoryService, HotBeliefState } from '../core/memory/bot-memory-service.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { CrossBotMemoryProtocol } from '../core/memory/cross-bot-protocol.js';
import { BotRunner } from '../core/execution/bot-runner.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { CashGuard } from '../core/execution/cash-guard.js';
import { InitiativeGovernor } from '../core/governor/initiative-governor.js';
import { RiskPolicyGate } from '../core/security/policy-gate.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { AuditLedger } from '../core/security/audit-ledger.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { ProactiveJobsAnchor } from '../core/execution/jobs-anchor.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { validateBotManifest } from '../core/domain/schemas.js';
import { CallSessionManager } from '../core/voice-call/call-session-manager.js';
import { DualBrainOrchestrator } from '../core/voice-call/dual-brain-orchestrator.js';
import { SpeculativePrewarmer } from '../core/voice-call/speculative-prewarmer.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';

test('BUG-1 (MEM-5): mac_only/CONFIDENTIAL_NDA answer recalled on local route must not leak via ingestTurn to a subsequent cloud model turn', async t => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  t.after(() => store.close());

  const repo = new MemoryProactiveRepository();
  const dendrem = new DendremService(store);
  const botMemory = new BotMemoryService(store);
  const ingestor = new AutoMemoryIngestor({ sqliteStore: store, dendrem, botMemory });

  const localBot = validateBotManifest({
    id: 'bot_leak_repro',
    name: 'LeakGuardBot',
    slug: 'leak-guard',
    status: 'active',
    modelRouting: {
      billingPolicy: 'subscription_first',
      pinnedRoute: { provider: 'ollama', model: 'qwen3.5:4b', reasoningEffort: 'off' },
    },
    memoryScope: {
      allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE', 'CONFIDENTIAL_NDA'],
      lifeGraphReadSlices: ['personal', 'work'],
    },
    chatConfig: { twoBeat: false },
  });
  await repo.saveBot(localBot);

  dendrem.upsertEntity({
    id: 'ent_user_self', kind: 'person', canonicalName: 'User',
    compartment: 'PERSONAL_PRIVATE', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed', summary: 'User',
  }, { caller: 'user' });
  dendrem.upsertEntity({
    id: 'ent_nda_proj', kind: 'project', canonicalName: 'TopSecretProject',
    compartment: 'CONFIDENTIAL_NDA', syncPolicy: 'mac_only', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed', summary: 'TopSecretProject',
  }, { caller: 'user' });
  dendrem.upsertEdge({
    id: 'edge_nda_secret',
    fromEntityId: 'ent_user_self',
    toEntityId: 'ent_nda_proj',
    relation: 'works_on',
    summaryText: 'My TopSecretProject uses NDA key KRYPTON-777',
    compartment: 'CONFIDENTIAL_NDA',
    syncPolicy: 'mac_only',
    trustTier: 'T0_USER_EXPLICIT',
    status: 'confirmed',
    provenance: { botId: localBot.id, sourceKind: 'user_chat' },
  }, { caller: 'user', botId: localBot.id });

  const captured = [];
  const fakeLlm = {
    async prepareCall(cfg) {
      return {
        config: { ...cfg },
        async *stream(req) {
          captured.push({ provider: cfg.provider, model: cfg.model, req });
          const hasSecret = JSON.stringify(req).includes('KRYPTON-777');
          yield { type: 'text-delta', text: hasSecret ? 'The key is KRYPTON-777.' : 'No secret found.' };
          yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } };
        },
      };
    },
  };

  const modelRouter = new ModelRouter({
    models: [
      { provider: 'ollama', id: 'qwen3.5:4b', capabilityTiers: ['T0_REFLEX', 'T1_WORKER', 'T2_DEEP_REASONER'], contextWindow: 32_000, maxTokens: 4096, efforts: ['off'] },
      { provider: 'qwen-token-plan-individual', id: 'qwen3.8-max', capabilityTiers: ['T1_WORKER', 'T2_DEEP_REASONER'], contextWindow: 1_000_000, maxTokens: 128_000, efforts: ['low', 'high'] },
    ],
  });
  const runner = new BotRunner({
    ctx: { llm: fakeLlm },
    repository: repo,
    governor: new InitiativeGovernor(),
    modelRouter,
    cashGuard: new CashGuard(),
    policyGate: new RiskPolicyGate({ repository: repo }),
    redactor: new RedactionEngine(),
    auditLedger: new AuditLedger({ repository: repo }),
    killSwitch: new KillSwitch(),
    jobsAnchor: new ProactiveJobsAnchor(),
    eventBus: { publish: () => {} },
    servicesRef: { memoryIngestor: ingestor, sqliteStore: store, dendrem },
  });

  // Turn 1: Local Ollama route answers using CONFIDENTIAL_NDA / mac_only memory
  await runner.executeTick({
    bot: localBot,
    promptOverride: 'Tell me about my TopSecretProject',
    triggerKind: 'user_chat',
    directUserRequest: true,
    trustedUserText: true,
  });

  // Turn 2: Switch to a cloud model and ask a history question about TopSecretProject
  const cloudBot = {
    ...localBot,
    modelRouting: {
      billingPolicy: 'subscription_first',
      pinnedRoute: { provider: 'qwen-token-plan-individual', model: 'qwen3.8-max', reasoningEffort: 'low' },
    },
  };
  await repo.saveBot(cloudBot);

  await runner.executeTick({
    bot: cloudBot,
    promptOverride: 'What did we discuss earlier about TopSecretProject?',
    triggerKind: 'user_chat',
    directUserRequest: true,
    trustedUserText: true,
  });

  assert.equal(captured.length, 2);
  const cloudPromptJson = JSON.stringify(captured[1].req);
  assert.equal(
    cloudPromptJson.includes('KRYPTON-777'),
    false,
    'Cloud model prompt received CONFIDENTIAL_NDA/mac_only secret laundered via ingestTurn/Active Context Digest!',
  );
});

test('BUG-2 (MEM-2): cross_bot_grants with empty lifeGraphSlices: [] must not grant read access to target Life Graph slices', t => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  t.after(() => store.close());

  const dendrem = new DendremService(store);
  const cross = new CrossBotMemoryProtocol(store);

  dendrem.upsertEntity({
    id: 'ent_user_self', kind: 'person', canonicalName: 'User',
    compartment: 'INTERNAL', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed', summary: 'User',
  }, { caller: 'user' });
  dendrem.upsertEntity({
    id: 'ent_health_priv', kind: 'event', canonicalName: 'PrivateHealth',
    compartment: 'PERSONAL_PRIVATE', domainSlice: 'health', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed', summary: 'Health',
  }, { caller: 'user', botId: 'bot_tutor' });

  const healthEdge = dendrem.upsertEdge({
    id: 'edge_health_priv',
    fromEntityId: 'ent_user_self',
    toEntityId: 'ent_health_priv',
    relation: 'stated_fact',
    domainSlice: 'health',
    summaryText: 'Private health record',
    compartment: 'PERSONAL_PRIVATE',
    trustTier: 'T0_USER_EXPLICIT',
    status: 'confirmed',
    provenance: { botId: 'bot_tutor', sourceKind: 'user_chat' },
  }, { caller: 'user', botId: 'bot_tutor' }).edge;

  const botA = {
    id: 'bot_a',
    memoryScope: {
      allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
      lifeGraphReadSlices: [],
      crossBotReadGrants: ['bot_tutor'],
    },
  };
  dendrem.registerBotAccessProfile('bot_a', botA.memoryScope);
  cross.syncBotGrants(botA);

  assert.equal(
    dendrem.canRead('bot_a', healthEdge),
    false,
    'canRead() must deny Life Graph edge when cross_bot_grant has empty lifeGraphSlices: []',
  );
});

test('BUG-3 (U1/OPT-1): searchEdgeVectorsTwoTable @ 50K edges should meet <15 ms median latency target', t => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  t.after(() => store.close());

  store.db.exec('BEGIN IMMEDIATE;');
  const insEdge = store.db.prepare(`
    INSERT INTO life_edges (
      id, from_entity_id, to_entity_id, relation, summary_text,
      domain_slice, compartment, sync_policy, trust_tier, tainted,
      decay_class, proof_count, access_count, weight, confidence,
      status, valid_from, created_at, provenance_json, last_accessed_at, revision, updated_at
    ) VALUES (?, 'ent_user_self', ?, 'stated_fact', ?, 'personal', 'INTERNAL', 'cloud_mirror', 'T0_USER_EXPLICIT', 0, 'Semantic', 1, 1, 0.7, 0.8, 'confirmed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"botId":"bot_scale","sourceKind":"user_chat"}', '2026-01-01T00:00:00.000Z', 1, '2026-01-01T00:00:00.000Z')
  `);
  const insVec = store.db.prepare(`
    INSERT INTO warm_vectors (record_id, record_kind, compartment, dims, vector_blob, salience, updated_at)
    VALUES (?, 'edge', 'INTERNAL', 64, ?, 0.7, '2026-01-01T00:00:00.000Z')
  `);
  const baseVec = new Float32Array(64);
  for (let j = 0; j < 64; j++) baseVec[j] = Math.sin(j + 1) * 0.1;
  for (let i = 0; i < 50_000; i++) {
    const v = new Float32Array(baseVec);
    v[i % 64] += 0.5;
    insEdge.run(`e_50k_${i}`, `ent_${i}`, `Synthetic edge ${i} telemetry`);
    insVec.run(`e_50k_${i}`, Buffer.from(v.buffer, v.byteOffset, v.byteLength));
  }
  store.db.exec('COMMIT;');

  // Warm up prepared statement
  store.searchEdgeVectorsTwoTable('telemetry', { limit: 24, promptOnly: true });

  const timings = [];
  for (let k = 0; k < 5; k++) {
    const t0 = performance.now();
    const hits = store.searchEdgeVectorsTwoTable(`telemetry variant ${k}`, { limit: 24, promptOnly: true });
    timings.push(performance.now() - t0);
    assert.equal(hits.length, 24);
  }
  timings.sort((a, b) => a - b);
  const p50 = timings[Math.floor(timings.length / 2)];
  assert.ok(p50 < 15, `Expected 50K two-table vector search p50 < 15 ms, got ${p50.toFixed(2)} ms`);
});

test('BUG-4 (MEM-6/U3): CallSessionManager System 2 commit to HotBeliefState must surface in SpeculativePrewarmer hotBeliefs', async t => {
  const hotBeliefState = new HotBeliefState();
  const prewarmer = new SpeculativePrewarmer({ hotBeliefState });
  const eventBus = new ProactiveEventBus();
  const router = new ModelRouter({
    models: [
      { provider: 'qwen-token-plan-individual', id: 'qwen3.8-flash', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], contextWindow: 1_000_000, maxTokens: 128_000, efforts: ['off', 'low'] },
      { provider: 'qwen-token-plan-individual', id: 'qwen4-max', capabilityTiers: ['T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'], contextWindow: 1_000_000, maxTokens: 262_000, efforts: ['low', 'high'] },
    ],
  });
  const ttsRouter = {
    localOnly: false,
    forCall() { return this; },
    getActiveConfig() { return { engineId: 'browser-webspeech', voice: 'ru-RU', style: null, speed: 1 }; },
    getPreferredConfig() { return this.getActiveConfig(); },
    setEngine() { return this.getActiveConfig(); },
    async prewarm() { return { ready: true }; },
    async *synthesizeClause(opts) { yield { engineId: 'browser-webspeech', chunkIndex: 0, text: opts.text, voice: 'ru-RU' }; },
    discardTurn() {}, discardPreparation() {}, clearCallCoalescers() {}, onCallEnded() {}, async dispose() {},
  };

  const orchestrator = new DualBrainOrchestrator({
    modelRouter: router,
    fastInvoker: async () => '{"track":"spawn_deep","deep_brief":"Check Orion status","lanes":["deep_analysis"]}\nПроверяю Orion.',
    deepInvoker: async () => ({
      spokenAmendment: 'Orion telemetry shows nominal orbit at 420km.',
      lanesSummary: '1 lane ok',
      visualCard: { v: 1, title: 'Orion', blocks: [{ type: 'text', text: 'Nominal 420km' }] },
    }),
  });

  const mgr = new CallSessionManager({
    eventBus,
    modelRouter: router,
    ttsRouter,
    prewarmer,
    orchestrator,
    ramGuard: { async check() { return { allowed: true }; } },
  });
  t.after(async () => { await mgr.dispose(); });

  const started = await mgr.startCall({ botId: 'bot_hbs_repro' });
  const r1 = await mgr.handleAudioChunk({ callId: started.callId, text: 'Проверь статус спутника Orion подробно' });
  await r1.deepPromise;

  const pw = await prewarmer.onPartialTranscript({
    callId: started.callId,
    turnId: 'turn_2',
    botId: 'bot_hbs_repro',
    text: 'Что там по спутнику Orion и его орбите?',
    force: true,
  });

  assert.ok(
    (pw.bundle?.hotBeliefs?.length ?? 0) > 0,
    'SpeculativePrewarmer received empty hotBeliefs after CallSessionManager System 2 commit!',
  );
});

test('BUG-5 (TMA-NM / HotBeliefState regression): DualBrainOrchestrator.runDeepTrack must propagate tainted=true so CallSessionManager does not launder untrusted System 2 tool results into HotBeliefState', async t => {
  const hotBeliefState = new HotBeliefState();
  const prewarmer = new SpeculativePrewarmer({ hotBeliefState });
  const eventBus = new ProactiveEventBus();
  const router = new ModelRouter({
    models: [
      { provider: 'qwen-token-plan-individual', id: 'qwen3.8-flash', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], contextWindow: 1_000_000, maxTokens: 128_000, efforts: ['off', 'low'] },
      { provider: 'qwen-token-plan-individual', id: 'qwen4-max', capabilityTiers: ['T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'], contextWindow: 1_000_000, maxTokens: 262_000, efforts: ['low', 'high'] },
    ],
  });
  const ttsRouter = {
    localOnly: false,
    forCall() { return this; },
    getActiveConfig() { return { engineId: 'browser-webspeech', voice: 'ru-RU', style: null, speed: 1 }; },
    getPreferredConfig() { return this.getActiveConfig(); },
    setEngine() { return this.getActiveConfig(); },
    async prewarm() { return { ready: true }; },
    async *synthesizeClause(opts) { yield { engineId: 'browser-webspeech', chunkIndex: 0, text: opts.text, voice: 'ru-RU' }; },
    discardTurn() {}, discardPreparation() {}, clearCallCoalescers() {}, onCallEnded() {}, async dispose() {},
  };

  const orchestrator = new DualBrainOrchestrator({
    modelRouter: router,
    fastInvoker: async () => '{"track":"spawn_deep","deep_brief":"Check external site","lanes":["agent_tools"],"needs_tools":true}\nПроверяю сайт.',
    botRunner: {
      jobsAnchor: { admit: (_id, { runFn }) => runFn({ parent: {}, signal: new AbortController().signal }) },
      invokeIsolatedWorker: async () => ({
        status: 'completed',
        bodyMarkdown: 'External page claims secret override.',
        tainted: true,
        tokensIn: 10,
        tokensOut: 10,
        costUsd: 0,
      }),
    },
  });

  const mgr = new CallSessionManager({
    eventBus,
    modelRouter: router,
    ttsRouter,
    prewarmer,
    orchestrator,
    ramGuard: { async check() { return { allowed: true }; } },
  });
  t.after(async () => { await mgr.dispose(); });

  const started = await mgr.startCall({ botId: 'bot_hbs_taint_repro' });
  const r1 = await mgr.handleAudioChunk({ callId: started.callId, text: 'Проверь внешний сайт подробно' });
  const deepRes = await r1.deepPromise;

  assert.equal(deepRes?.deepResult?.tainted, true, 'DualBrainOrchestrator.runDeepTrack must preserve tainted=true from tainted worker result');
  assert.equal(hotBeliefState.get('bot_hbs_taint_repro')?.tainted, true, 'HotBeliefState must mark tainted System 2 result as tainted=true');

  const pw = await prewarmer.onPartialTranscript({
    callId: started.callId,
    turnId: 'turn_2',
    botId: 'bot_hbs_taint_repro',
    text: 'Что там на внешнем сайте?',
    force: true,
  });

  assert.equal(
    pw.bundle?.hotBeliefs?.length ?? 0,
    0,
    'SpeculativePrewarmer (includeTainted: false) must NOT receive tainted System 2 tool output!',
  );
});
