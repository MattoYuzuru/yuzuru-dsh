import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';
import { API_ROUTES, resolveTrustedAttachments, resolveTrustedAttachmentsAsync } from '../core/transport/http-controller.js';
import { frames, sanitizeFollowFramePayload } from '../core/transport/follow.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { buildPrimeManifest } from '../core/domain/prime-bootstrap.js';
import { validateBotManifest, validateTriggerSpec } from '../core/domain/schemas.js';
import { MacLaptopBridge } from '../../dots-cloud/bridge/mac-bridge.js';

function makeTempDir(prefix = 'pb-m5-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeCtx() {
  const routes = new Map();
  const services = new Map();
  const cleanups = [];
  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  const tools = {
    register() { return () => {}; },
    getAll() { return []; },
  };
  services.set('connection', connection);
  services.set('tools', tools);
  const ctx = {
    connection,
    tools,
    effect(fn) {
      cleanups.push(fn);
      return () => {};
    },
    get(name) {
      return services.get(name);
    },
  };
  return {
    ctx,
    routes,
    services,
    async callHttp(routePath, { method = 'GET', body, query = '' } = {}) {
      const route = routes.get(routePath);
      assert.ok(route, `Route not registered: ${routePath}`);
      const req = new Request(`http://dsh.internal${routePath}${query}`, {
        method,
        ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const res = await route.fetch(req);
      const data = await res.json();
      return { status: res.status, data };
    },
  };
}

test('M5 runtime wiring: repository injection, HotBeliefState sharing, startup access profiles, AutoMemoryIngestor.services & localModelQuota disposer', async (t) => {
  const { ctx, services } = createFakeCtx();
  const quotaA = { id: 'quota_a', getQuotaSnapshot: () => ({ remainingPercent: 80 }) };
  let quotaDisposer = null;
  ctx.fiber = {};
  ctx.inject = (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('localModelQuota')) {
      const childCtx = {
        ...ctx,
        localModelQuota: quotaA,
        get: k => (k === 'localModelQuota' ? quotaA : services.get(k)),
        effect: (fn) => {
          const d = fn();
          quotaDisposer = typeof d === 'function' ? d : d;
          return () => {};
        },
      };
      cb(childCtx);
      return { dispose: () => quotaDisposer?.() };
    }
    return { dispose() {} };
  };
  services.set('localModelQuota', quotaA);

  const repo = new MemoryProactiveRepository();
  const preBot = validateBotManifest({
    id: 'bot_pre',
    slug: 'pre',
    name: 'PreExisting',
    status: 'active',
    memoryScope: {
      allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
      lifeGraphReadSlices: ['personal'],
      crossBotReadGrants: ['bot_target'],
    },
  });
  await repo.saveBot(preBot);

  const runtime = await createProactiveBotsRuntime(ctx, { skipDefaultPrimeBootstrap: true }, {
    repository: repo,
    dbPath: ':memory:',
    forensicJsonlPath: null,
    disableLocalStt: true,
    env: {},
  });
  t.after(() => runtime.dispose());

  // 1. CrossBotMemoryProtocol & DendremService receive repository
  assert.equal(runtime.crossBotMemory.repository, repo);
  assert.equal(runtime.dendrem.repository, repo);

  // 2. Shared HotBeliefState across all 5 components + real commit/prewarm round-trip
  assert.ok(runtime.hotBeliefState);
  assert.equal(runtime.botRunner.hotBeliefState, runtime.hotBeliefState);
  assert.equal(runtime.laneManager.hotBeliefState, runtime.hotBeliefState);
  assert.equal(runtime.callManager.hotBeliefState, runtime.hotBeliefState);
  assert.equal(runtime.callManager.prewarmer.hotBeliefState, runtime.hotBeliefState);
  assert.equal(runtime.callManager.orchestrator.hotBeliefState, runtime.hotBeliefState);

  runtime.hotBeliefState.commitSystem2Lane(preBot.id, {
    laneId: 'lane_1',
    summary: 'User prefers dark roast coffee in the morning',
    compartment: 'INTERNAL',
    syncPolicy: 'cloud_mirror',
    tainted: false,
  });
  const prewarmed = await runtime.callManager.prewarmer.finalizeForTurn({
    callId: 'c_m5',
    turnId: 't_1',
    botId: preBot.id,
    bot: preBot,
    finalText: 'What coffee do I drink in the morning?',
  });
  assert.ok(prewarmed.bundle.hotBeliefs.length >= 1, 'Real HotBeliefState beliefs must flow into SpeculativePrewarmer');
  assert.match(prewarmed.bundle.hotBeliefs[0].text || prewarmed.bundle.hotBeliefs[0].summary, /dark roast coffee/);

  // 3. AutoMemoryIngestor receives services reference
  assert.equal(runtime.memoryIngestor.services.resetEpoch, runtime.resetEpoch);

  // 4. Startup registerBotAccessProfile registered pre-existing bot's memoryScope
  const privRecord = { compartment: 'PERSONAL_PRIVATE', domainSlice: 'personal', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed' };
  const wrongSlice = { compartment: 'PERSONAL_PRIVATE', domainSlice: 'finance', trustTier: 'T0_USER_EXPLICIT', status: 'confirmed' };
  assert.equal(runtime.dendrem.canRead(preBot.id, privRecord), true);
  assert.equal(runtime.dendrem.canRead(preBot.id, wrongSlice), false);

  // 5. CrossBotMemoryProtocol uses injected repository to resolve manifest grants without explicit requesterBot arg
  runtime.botMemory.upsert({
    botId: 'bot_target',
    layer: 'semantic_note',
    title: 'Shared note',
    content: 'Target bot insight',
    compartment: 'INTERNAL',
    trustTier: 'T1_VERIFIED_LOCAL',
  }, { caller: 'agent' });
  const crossRes = await runtime.crossBotMemory.queryCrossBotMemory({
    requesterBotId: preBot.id,
    targetBotId: 'bot_target',
  });
  assert.equal(crossRes.records.length, 1);

  // 6. localModelQuota Cordis disposer clears matching quotaService on both modelRouter and governor
  assert.equal(runtime.modelRouter.quotaService, quotaA);
  assert.equal(runtime.governor.quotaService, quotaA);
  services.delete('localModelQuota');
  quotaDisposer?.();
  assert.equal(runtime.modelRouter._quotaService, null);
  assert.equal(runtime.modelRouter.quotaService, null);
  assert.equal(runtime.governor.quotaService, null);
});

test('M5 scheduler: periodic botMemory.pruneExpired independent of legacyAutoDreamer + bounded concurrent fleet dispatcher (OPT-3)', async (t) => {
  const { ctx } = createFakeCtx();
  let fakeNowMs = Date.parse('2026-06-01T10:00:00.000Z');
  const clock = () => new Date(fakeNowMs);

  let activeConcurrency = 0;
  let maxObservedConcurrency = 0;
  const tickCounts = new Map();
  let slowHoldResolve = null;
  const slowHold = new Promise(r => { slowHoldResolve = r; });
  let slowEnteredResolve = null;
  const slowEntered = new Promise(r => { slowEnteredResolve = r; });
  const intervals = t.mock.method(globalThis, 'setInterval');

  const runtime = await createProactiveBotsRuntime(ctx, {
    skipDefaultPrimeBootstrap: true,
    enableSchedulerLoop: true,
    legacyAutoDreamer: false,
    schedulerPollMs: 3_654_999,
    schedulerConcurrency: 2,
    memoryPruneIntervalMs: 50,
  }, {
    clock,
    dbPath: ':memory:',
    forensicJsonlPath: null,
    disableLocalStt: true,
    env: {},
    botRunner: {
      drain: async () => {},
      async executeTick({ bot, trigger }) {
        const key = `${bot.id}:${trigger.id}`;
        tickCounts.set(key, (tickCounts.get(key) ?? 0) + 1);
        activeConcurrency += 1;
        if (activeConcurrency > maxObservedConcurrency) maxObservedConcurrency = activeConcurrency;
        try {
          if (bot.id === 'bot_slow') {
            slowEnteredResolve?.();
            await slowHold;
          } else {
            await new Promise(r => setTimeout(r, 35));
          }
          return { run: { status: 'completed' }, envelope: null };
        } finally {
          activeConcurrency -= 1;
        }
      },
    },
  });
  const [poll] = intervals.mock.calls.findLast(c => c.arguments[1] === 3_654_999).arguments;

  t.after(async () => {
    slowHoldResolve?.();
    await runtime.dispose();
  });

  // Insert an already-expired memory record; pruneExpired must run even with legacyAutoDreamer=false
  runtime.botMemory.upsert({
    botId: 'bot_a',
    layer: 'episodic_run',
    title: 'Expired item',
    content: 'Old temporary note',
    expiresAt: '2026-06-01T09:00:00.000Z',
  }, { caller: 'agent' });

  for (const id of ['bot_slow', 'bot_a', 'bot_b']) {
    await runtime.repository.saveBot(validateBotManifest({ id, slug: id, name: id, status: 'active' }));
    await runtime.repository.saveTriggers(id, [
      validateTriggerSpec({
        id: `trg_${id}`,
        botId: id,
        name: 'Fast interval',
        kind: 'interval',
        enabled: true,
        interval: { everyMs: 60_000, jitterMs: 0 },
        promptTemplate: 'Check',
        runtimeState: { nextFireAt: '2026-06-01T09:59:00.000Z' },
      }),
    ]);
  }

  // Start Tick 1 and wait until bot_slow is in-flight
  const poll1 = poll();
  await slowEntered;
  // Wait for bot_a & bot_b to finish in Tick 1 while bot_slow stays held in-flight
  await new Promise(r => setTimeout(r, 110));

  // Expired record was pruned without legacyAutoDreamer
  assert.equal(runtime.sqliteStore.listBotMemoriesRaw('bot_a', { includeSuppressed: true }).length, 0);

  // Add newly due bot_c + a newly expired record while bot_slow is STILL in-flight, advance clock by 100ms, and invoke overlapping Tick 2!
  fakeNowMs += 100;
  runtime.botMemory.upsert({
    botId: 'bot_a',
    layer: 'episodic_run',
    title: 'Expired item 2',
    content: 'Should be pruned on overlapping tick',
    expiresAt: '2026-06-01T09:59:59.000Z',
  }, { caller: 'agent' });
  await runtime.repository.saveBot(validateBotManifest({ id: 'bot_c', slug: 'bot_c', name: 'bot_c', status: 'active' }));
  await runtime.repository.saveTriggers('bot_c', [
    validateTriggerSpec({
      id: 'trg_bot_c',
      botId: 'bot_c',
      name: 'Newly due',
      kind: 'interval',
      enabled: true,
      interval: { everyMs: 60_000, jitterMs: 0 },
      promptTemplate: 'Check C',
      runtimeState: { nextFireAt: '2026-06-01T09:59:00.000Z' },
    }),
  ]);

  // Overlapping Tick 2 must NOT block behind bot_slow: it prunes expired memory, runs bot_c in free slot, and skips in-flight bot_slow!
  await poll();

  assert.equal(runtime.sqliteStore.listBotMemoriesRaw('bot_a', { includeSuppressed: true }).length, 0);
  assert.equal(maxObservedConcurrency, 2);
  assert.equal(tickCounts.get('bot_slow:trg_bot_slow'), 1, 'In-flight trigger must not be re-dispatched on overlapping ticks');
  assert.equal(tickCounts.get('bot_a:trg_bot_a'), 1);
  assert.equal(tickCounts.get('bot_b:trg_bot_b'), 1);
  assert.equal(tickCounts.get('bot_c:trg_bot_c'), 1, 'Overlapping tick must dispatch newly due triggers into free worker slots');

  // Completed triggers advanced nextFireAt; in-flight bot_slow stays overdue until completion (restart-safe)
  const aTrigs = await runtime.repository.getTriggers('bot_a');
  const bTrigs = await runtime.repository.getTriggers('bot_b');
  const cTrigs = await runtime.repository.getTriggers('bot_c');
  const slowTrigsBefore = await runtime.repository.getTriggers('bot_slow');
  assert.ok(Date.parse(aTrigs[0].runtimeState.nextFireAt) > fakeNowMs);
  assert.ok(Date.parse(bTrigs[0].runtimeState.nextFireAt) > fakeNowMs);
  assert.ok(Date.parse(cTrigs[0].runtimeState.nextFireAt) > fakeNowMs);
  assert.equal(slowTrigsBefore[0].runtimeState.nextFireAt, '2026-06-01T09:59:00.000Z');

  slowHoldResolve();
  await poll1;
  const slowTrigsAfter = await runtime.repository.getTriggers('bot_slow');
  assert.ok(Date.parse(slowTrigsAfter[0].runtimeState.nextFireAt) > fakeNowMs);
});

test('M5 HTTP & Prime wiring: MEM-2 cross_bot_grant sync, MEM-3 delete_bot/clear_all cleanup, OPT-2 async attachments & DeepDive/approvals', async (t) => {
  const dataDir = makeTempDir('pb-m5-http-');
  const { ctx, callHttp } = createFakeCtx();
  const runtime = await createProactiveBotsRuntime(ctx, { skipDefaultPrimeBootstrap: true, dataDir }, {
    dbPath: ':memory:',
    forensicJsonlPath: null,
    disableLocalStt: true,
    env: {},
  });
  t.after(async () => {
    await runtime.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const prime = buildPrimeManifest({ now: new Date() });
  await runtime.repository.saveBot(prime);
  const botA = validateBotManifest({ id: 'bot_alpha', slug: 'alpha', name: 'Alpha', status: 'active', capabilities: { computerUse: { enabled: true, allowedBundleIds: ['com.apple.Numbers'], deniedBundleIds: [] } } });
  const botB = validateBotManifest({ id: 'bot_beta', slug: 'beta', name: 'Beta', status: 'active' });
  await runtime.repository.saveBot(botA);
  await runtime.repository.saveBot(botB);
  runtime.dendrem.registerBotAccessProfile(botA.id, botA.memoryScope);
  runtime.dendrem.registerBotAccessProfile(botB.id, botB.memoryScope);

  // Seed botB internal memory + DeepDive skill + HotBeliefState
  runtime.botMemory.upsert({
    botId: botB.id,
    layer: 'semantic_note',
    title: 'Beta secret note',
    content: 'Beta internal memory line',
    compartment: 'INTERNAL',
    trustTier: 'T1_VERIFIED_LOCAL',
  }, { caller: 'agent' });
  runtime.botMemory.upsertSkillRecord({
    botId: botB.id,
    skillId: 'sk_beta',
    title: 'Beta Skill',
    content: 'Trigger -> Step 1',
    approved: true,
  });
  runtime.hotBeliefState.update(botB.id, { summary: 'Beta hot state' });

  // MEM-2: bot_grant_scope -> approval -> handleApprovals syncs crossBotMemory + dendrem access profile
  const grantReq = await runtime.primeHandlers.bot_grant_scope({
    botId: botA.id,
    grantKind: 'cross_bot_memory',
    spec: { botIds: [botB.id] },
    reason: 'Share beta notes with alpha',
  });
  assert.equal(grantReq.requiresApproval, true);

  const approveGrant = await callHttp(API_ROUTES.APPROVALS, {
    method: 'POST',
    body: { approvalId: grantReq.approval.id, decision: 'approved' },
  });
  assert.equal(approveGrant.status, 200);
  assert.equal(approveGrant.data.applied, true);
  assert.ok(runtime.crossBotMemory.hasReadAccess(botA.id, botB.id), 'SQLite cross_bot_grants must be synced on approval');
  const crossQuery = await runtime.crossBotMemory.queryCrossBotMemory({ requesterBotId: botA.id, targetBotId: botB.id });
  assert.equal(crossQuery.records.length, 1);

  // OPT-2: resolveTrustedAttachmentsAsync matches sync resolveTrustedAttachments & rejects symlink / cross-bot IDs
  const attDir = path.join(dataDir, 'attachments');
  fs.mkdirSync(attDir, { recursive: true });
  const pngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const uploadRes = await callHttp(API_ROUTES.ATTACHMENTS, {
    method: 'POST',
    body: { botId: botA.id, name: 'tiny.png', mediaType: 'image/png', dataBase64: pngBuf.toString('base64') },
  });
  assert.equal(uploadRes.status, 201);
  const attId = uploadRes.data.attachment.id;

  const syncAtts = resolveTrustedAttachments([{ id: attId }], { attachmentsDir: attDir, botId: botA.id });
  const asyncAtts = await resolveTrustedAttachmentsAsync([{ id: attId }], { attachmentsDir: attDir, botId: botA.id });
  assert.deepEqual(asyncAtts, syncAtts);
  await assert.rejects(
    () => resolveTrustedAttachmentsAsync([{ id: attId }], { attachmentsDir: attDir, botId: botB.id }),
    /Foreign attachment/,
  );

  // M3<->M4<->M5 DeepDive routes + error.code + dive_autonomous approval via /api/proactive-bots/approvals
  const diveGet = await callHttp('/api/proactive-bots/dive');
  assert.equal(diveGet.status, 200);
  assert.equal(typeof diveGet.data.supported, 'boolean');
  assert.ok('capabilities' in diveGet.data);
  assert.ok('session' in diveGet.data);
  assert.ok('overlay' in diveGet.data);
  assert.ok('autonomous' in diveGet.data);

  const ovCfg = await callHttp('/api/proactive-bots/dive', {
    method: 'POST',
    body: { action: 'overlay.configure', botId: botA.id, capsuleMode: 'compact', clickThrough: false },
  });
  assert.equal(ovCfg.status, 200);
  assert.equal(ovCfg.data.overlay.capsuleMode, 'compact');

  const ovDraw = await callHttp('/api/proactive-bots/dive', {
    method: 'POST',
    body: {
      action: 'overlay.draw',
      botId: botA.id,
      op: 'upsert',
      primitive: { id: 'box1', type: 'box', anchor: { mode: 'screen', x: 0.1, y: 0.2, w: 0.3, h: 0.2 } },
    },
  });
  assert.equal(ovDraw.status, 200);
  assert.equal(ovDraw.data.overlay.strokeCount, 1);

  const contentInteract = await callHttp('/api/proactive-bots/dive', {
    method: 'POST',
    body: {
      action: 'content.interact',
      botId: botA.id,
      region: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
      prompt: 'Summarize this button',
      ocrRows: [{ x: 0.2, y: 0.2, text: 'Export' }],
      mode: 'local',
    },
  });
  assert.equal(contentInteract.status, 200);
  assert.equal(contentInteract.data.localOnly, true);
  assert.equal(contentInteract.data.tainted, true);

  // Error code preservation (dive_input -> 400 proactive_bots/validation)
  const badDive = await callHttp('/api/proactive-bots/dive', {
    method: 'POST',
    body: { action: 'overlay.configure', botId: botA.id, capsuleMode: 'invalid_mode' },
  });
  assert.equal(badDive.status, 400);
  assert.equal(badDive.data.error.code, 'proactive_bots/validation');
  assert.equal(badDive.data.error.message, 'dive_input');

  // Wire mock computer into dive autonomous via feature start + approval via /api/proactive-bots/approvals
  // Use dry_run first through HTTP route, then co_pilot approval
  const dryAuto = await callHttp('/api/proactive-bots/dive', {
    method: 'POST',
    body: {
      action: 'autonomous.start',
      botId: botA.id,
      mode: 'dry_run',
      goal: 'Filter sheet',
      bundleId: 'com.apple.Numbers',
      consent: true,
      steps: [{ stepId: 's1', text: 'Observe', actionOp: 'observe' }],
    },
  });
  assert.equal(dryAuto.status, 200);
  assert.equal(dryAuto.data.autonomous.status, 'completed');

  // MEM-3: delete_bot clears botB SQLite memory + HotBeliefState
  const delArchive = await runtime.primeHandlers.bot_archive({ botId: botB.id, mode: 'delete', retainLifeGraphFacts: false });
  const delStepUp = await runtime.policyGate.issueStepUpChallenge(delArchive.approval.id);
  const delApprove = await callHttp(API_ROUTES.APPROVALS, {
    method: 'POST',
    body: { approvalId: delArchive.approval.id, decision: 'approved', stepUpToken: delStepUp.stepUpToken },
  });
  assert.equal(delApprove.status, 200);
  assert.equal(delApprove.data.applied, true);
  assert.equal(runtime.sqliteStore.listBotMemoriesRaw(botB.id, { includeSuppressed: true }).length, 0);
  assert.equal(runtime.hotBeliefState.get(botB.id), null);

  // MEM-3: clear_all wipes dendrem, HotBeliefState, and DeepDive overlay/skill caches
  runtime.hotBeliefState.update(botA.id, { summary: 'Alpha hot state' });
  const clearAll = await callHttp(API_ROUTES.MEMORY, { method: 'POST', body: { action: 'clear_all' } });
  assert.equal(clearAll.status, 200);
  assert.equal(clearAll.data.cleared.graphCleared, true);
  assert.equal(runtime.hotBeliefState.get(botA.id), null);
  const diveAfterClear = await callHttp('/api/proactive-bots/dive');
  assert.equal(diveAfterClear.data.overlay.strokeCount, 0);
});

test('M5 dive_autonomous approval resolution via POST /api/proactive-bots/approvals', async (t) => {
  const { ctx, callHttp } = createFakeCtx();
  const performed = [];
  const runtime = await createProactiveBotsRuntime(ctx, { skipDefaultPrimeBootstrap: true }, {
    dbPath: ':memory:',
    forensicJsonlPath: null,
    disableLocalStt: true,
    env: {},
    available: true,
    computer: {
      available: true,
      async perform(bot, req) {
        performed.push(req);
        if (req.operation === 'controls') return { ok: true, buttons: ['Filter'] };
        return { ok: true };
      },
    },
  });
  t.after(() => runtime.dispose());

  const bot = validateBotManifest({
    id: 'bot_auto',
    slug: 'auto',
    name: 'Auto',
    status: 'active',
    capabilities: { computerUse: { enabled: true, allowedBundleIds: ['com.apple.Numbers'], deniedBundleIds: [] } },
    governance: { riskOverrides: { L0: 'autonomous', L1: 'autonomous', L2: 'ask_first', L3: 'ask_first', L4: 'ask_first' } },
  });
  await runtime.repository.saveBot(bot);

  const started = await callHttp('/api/proactive-bots/dive', {
    method: 'POST',
    body: {
      action: 'autonomous.start',
      botId: bot.id,
      mode: 'co_pilot',
      goal: 'Click Filter',
      bundleId: 'com.apple.Numbers',
      consent: true,
      steps: [{ stepId: 's1', text: 'Click Filter', bundleId: 'com.apple.Numbers', actionOp: 'press', label: 'Filter', corroborated: true }],
    },
  });
  assert.equal(started.status, 200);
  assert.equal(started.data.autonomous.status, 'awaiting_approval');
  const approvalId = started.data.autonomous.awaitingApprovalId;
  assert.ok(approvalId);

  const approved = await callHttp(API_ROUTES.APPROVALS, {
    method: 'POST',
    body: { approvalId, decision: 'approved' },
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.applied, true);
  assert.equal(approved.data.autonomous.status, 'completed');
  assert.deepEqual(performed.map(p => p.operation), ['controls', 'press']);
});

test('M5 follow.js: sanitized metadata-only dive/state, dive/overlay & dive/autonomous frames never leak OCR/titles/screenshots', async () => {
  const bus = new ProactiveEventBus();
  const ac = new AbortController();
  const received = [];

  const iter = frames(bus, async () => ({ bots: [] }), ac.signal);
  const first = await iter.next();
  assert.equal(first.value.type, 'baseline');

  bus.publish('dive/state', {
    botId: 'b1',
    sessionId: 's1',
    phase: 'recording',
    source: 'window',
    mode: 'local',
    count: 4,
    reason: '',
    windowTitle: 'SECRET BANKING WINDOW',
    ocr: 'Balance $999,999',
    jpeg: '/9j/SECRET_IMAGE',
    labels: ['Secret Label'],
  });

  bus.publish('dive/overlay', {
    botId: 'b1',
    capsuleMode: 'compact',
    position: { x: 10, y: 20, quadrant: 'top-left', displayId: 'primary', secretField: 'DROP' },
    expandedActions: true,
    clickThrough: false,
    activeLayer: 'hud_top',
    paletteColor: '#38BDF8',
    strokeCount: 1,
    ocr: 'RAW OCR TEXT',
    primitives: [{
      id: 'p1',
      type: 'callout',
      layerDepth: 'hud_top',
      style: { color: '#38BDF8', strokeWidth: 2, opacity: 1, variant: 'solid' },
      anchor: { mode: 'screen', x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
      text: 'RAW CALLOUT OCR PROSE',
      screenshot: 'data:image/png;base64,SECRET',
    }],
  });

  bus.publish('dive/autonomous', {
    botId: 'b1',
    runId: 'run_1',
    id: 'run_1',
    mode: 'co_pilot',
    status: 'awaiting_approval',
    currentStep: 0,
    totalSteps: 2,
    awaitingApprovalId: 'appr_1',
    targetApp: 'com.apple.Numbers',
    reason: 'policy_ask_first',
    previewLabel: 'Sensitive Button Password',
    windowTitle: 'My Private Sheet - Confidential',
    ocr: 'SSN 123-45-6789',
  });

  for (let i = 0; i < 3; i += 1) {
    received.push((await iter.next()).value);
  }
  ac.abort();

  const wireJson = JSON.stringify(received);
  assert.doesNotMatch(wireJson, /SECRET BANKING WINDOW|Balance \$999,999|SECRET_IMAGE|Secret Label/);
  assert.doesNotMatch(wireJson, /RAW OCR TEXT|RAW CALLOUT OCR PROSE|DROP|base64,SECRET/);
  assert.doesNotMatch(wireJson, /Sensitive Button Password|My Private Sheet|SSN 123-45-6789/);

  assert.equal(received[0].payload.phase, 'recording');
  assert.equal(received[1].payload.primitives[0].style.color, '#38BDF8');
  assert.equal(received[1].payload.primitives[0].text, undefined);
  assert.equal(received[2].payload.awaitingApprovalId, 'appr_1');
  assert.equal(sanitizeFollowFramePayload('dive/autonomous', null).botId, undefined);
});

test('M5 dots-cloud bridge status & sync contract matches http-controller handleCloud', async (t) => {
  const { ctx, callHttp } = createFakeCtx();
  const bridge = new MacLaptopBridge({
    nodeId: 'mac-m5-test',
    primaryUrl: 'http://127.0.0.1:1',
    enableSshFallback: false,
    authFile: false,
    controlPort: 0,
    capabilities: [{ id: 'local.fs', healthy: true }, { id: 'local.telegram', healthy: true }],
  });
  await bridge._startControlServer();
  const addr = bridge._controlServer.address();
  const bridgeUrl = `http://127.0.0.1:${addr.port}`;

  // Stub syncNow on bridge to avoid needing a live remote cloud server while exercising real HTTP /status & /sync endpoints
  bridge.syncNow = async () => ({
    ok: true,
    syncedAt: '2026-06-01T12:00:00.000Z',
    pendingOutbox: 2,
    headSeq: 42,
  });

  const runtime = await createProactiveBotsRuntime(ctx, { skipDefaultPrimeBootstrap: true }, {
    dbPath: ':memory:',
    forensicJsonlPath: null,
    disableLocalStt: true,
    cloudBridgeUrl: bridgeUrl,
    env: {},
  });
  t.after(async () => {
    await runtime.dispose();
    await bridge.stop();
  });

  const statusRes = await callHttp(API_ROUTES.CLOUD, { method: 'GET' });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.configured, true);
  assert.equal(statusRes.data.bridgeOnline, true);
  assert.equal(statusRes.data.nodeId, 'mac-m5-test');
  assert.deepEqual(statusRes.data.bridgeCapabilities, ['local.fs', 'local.telegram']);

  const syncRes = await callHttp(API_ROUTES.CLOUD, { method: 'POST', body: { action: 'sync_now' } });
  assert.equal(syncRes.status, 200);
  assert.equal(syncRes.data.connected, true);
  assert.equal(syncRes.data.outboxCount, 2);
  assert.equal(syncRes.data.serverSeq, 42);
  assert.equal(syncRes.data.lastSyncAt, '2026-06-01T12:00:00.000Z');
});
