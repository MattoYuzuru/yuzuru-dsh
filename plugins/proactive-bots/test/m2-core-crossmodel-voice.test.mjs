import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  assertNoIsolatedToolChunk,
  isNormalizedAntigravityHelium,
  isZaiNoOffModel,
  limitedControls,
  prepareCall,
  providerId,
  resolveReasoningEffortForCall,
} from '../core/execution/llm-call.js';
import {
  ModelRouter,
  estimateStepUsd,
  estimateTokensFromText,
} from '../core/execution/model-router.js';
import { CashGuard } from '../core/execution/cash-guard.js';
import { hasToolFrame } from '../core/execution/tool-frame.js';
import { LmsConnector } from '../core/execution/lms-connector.js';
import { BrowserAuthManager } from '../core/execution/browser-auth-manager.js';
import { answerLocalMemory } from '../core/execution/local-memory-reply.js';
import { ComputerUseGuard, MacOsComputerUseGuard } from '../core/execution/actuation-gateway.js';
import { BotRunner } from '../core/execution/bot-runner.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { validateBotManifest, validateBotMemoryRecord } from '../core/domain/schemas.js';
import { SpeculativePrewarmer } from '../core/voice-call/speculative-prewarmer.js';
import { DualBrainOrchestrator } from '../core/voice-call/dual-brain-orchestrator.js';
import { CallSessionManager, CALL_STATES } from '../core/voice-call/call-session-manager.js';
import { TtsRouter } from '../core/voice-call/tts/tts-router.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { streamOpenAiSpeech } from '../core/voice-call/tts/openai-speech.js';
import { createAdapter } from '../core/voice-call/stt/adapter.js';
import { createLocalStt, probeLocalStt } from '../core/voice-call/stt/index.js';
import gigaamPins from '../core/voice-call/stt/gigaam-v4.json' with { type: 'json' };
import { createProactiveBotsRuntime } from '../index.js';

test('CM-1: shared prepareCall enforces limitedControls, route invariance, array efforts distinction, ZAI_NO_OFF_MODELS, and tool rejection', async () => {
  assert.equal(providerId('agent-hub:antigravity'), 'antigravity');
  assert.equal(providerId('hub-zai'), 'zai');
  assert.equal(isNormalizedAntigravityHelium({ provider: 'agent-hub:antigravity', model: 'gemini-helium' }), true);
  assert.equal(isZaiNoOffModel({ provider: 'hub-zai', model: 'glm-5.3-flash' }), true);

  // undefined/null efforts must preserve requested effort; explicit [] must omit it
  const preserved = resolveReasoningEffortForCall({
    route: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' },
    rawEfforts: null,
  });
  assert.deepEqual(preserved, { omit: false, value: 'high' });

  const omitted = resolveReasoningEffortForCall({
    route: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' },
    rawEfforts: [],
  });
  assert.deepEqual(omitted, { omit: true, value: undefined });

  // ZAI_NO_OFF_MODELS upgrades 'off'/'none' to 'low'
  const zaiFixed = resolveReasoningEffortForCall({
    route: { provider: 'zai', model: 'glm-5.3-flash', reasoningEffort: 'off' },
    rawEfforts: null,
  });
  assert.deepEqual(zaiFixed, { omit: false, value: 'low' });

  let seenInitial = null;
  const { prepared, streamConfig } = await prepareCall({
    llm: {
      prepareCall: (initial, _signal, transform) => {
        seenInitial = initial;
        const transformed = transform({
          ...initial,
          tools: [{ name: 'bash' }],
          cwd: '/tmp/secret',
          reasoningEffort: 'off',
        }, { reasoning: { efforts: undefined } });
        return { config: { ...transformed, workspaceRoot: '/Users/secret' }, stream: async function* () {} };
      },
    },
    route: { provider: 'hub-zai', model: 'glm-5.3-flash', reasoningEffort: 'off' },
    maxTokens: 512,
    isolated: true,
  });
  assert.equal(seenInitial.reasoningEffort, 'low');
  assert.equal(streamConfig.tools, undefined);
  assert.equal(streamConfig.cwd, undefined);
  assert.equal(streamConfig.workspaceRoot, undefined);
  assert.equal(streamConfig.reasoningEffort, 'low');
  assert.ok(prepared);

  await assert.rejects(
    prepareCall({
      llm: {
        prepareCall: () => ({ config: { provider: 'openai', model: 'gpt-4o' } }),
      },
      route: { provider: 'zai', model: 'glm-5.3-flash' },
      isolated: true,
    }),
    /prepared_llm_route_changed/,
  );

  assert.throws(
    () => assertNoIsolatedToolChunk({ type: 'tool-call' }, { isolated: true }),
    /isolated_tool_not_allowed/,
  );

  const lc = limitedControls({ reasoningEffort: 'off', tools: ['bash'] }, {
    route: { provider: 'zai', model: 'glm-5.3-flash' },
    maxTokens: 256,
  });
  assert.deepEqual(lc, { provider: 'zai', model: 'glm-5.3-flash', maxTokens: 256, reasoningEffort: 'low' });
});

test('CM-2, CM-3, CM-5, CM-7, OPT-5: ModelRouter prefix normalization, parallel catalog refresh, UTF-8 /3 estimate, cacheRead pricing, matrix flagging, tool frames', async () => {
  const router = new ModelRouter({
    models: [
      { provider: 'deepseek-official', id: 'deepseek-chat', tier: 'T2_DEEP_REASONER', isSubscription: false, isFree: false, costPer1MInUsd: 0.28, costPer1MOutUsd: 0.42 },
      { provider: 'deepseek-official', id: 'deepseek-v4.1-flash', tier: 'T0_REFLEX', isSubscription: false, isFree: false, costPer1MInUsd: 0.14, costPer1MOutUsd: 0.28 },
      { provider: 'openai', id: 'gpt-5', tier: 'T2_DEEP_REASONER', isSubscription: false, isFree: false, costPer1MInUsd: 2.0, costPer1MOutUsd: 8.0 },
      { provider: 'google', id: 'gemini-2.5-pro', tier: 'T2_DEEP_REASONER', isSubscription: false, isFree: false, costPer1MInUsd: 1.25, costPer1MOutUsd: 10.0 },
    ],
  });

  // CM-2: agent-hub:/hub- normalized lookup + dynamic deepseek-v4.1-flash-1214 fallback
  assert.ok(router.findModel('agent-hub:deepseek-official', 'deepseek-chat'));
  const dynDs = router.findModel('hub-deepseek-official', 'deepseek-v4.1-flash-1214');
  assert.equal(dynDs?.id, 'deepseek-v4.1-flash');

  // OPT-5: parallel refreshHostCatalog
  let activeCalls = 0;
  let peakConcurrent = 0;
  const hostRouter = new ModelRouter({
    ctx: {
      llm: {
        listProviders: () => ['openai', 'google', 'anthropic'],
        listModels: async (pid) => {
          activeCalls += 1;
          peakConcurrent = Math.max(peakConcurrent, activeCalls);
          await new Promise(r => setTimeout(r, 10));
          activeCalls -= 1;
          return [{ id: `${pid}-fast`, maxTokens: 4096 }];
        },
      },
    },
  });
  await hostRouter.refreshHostCatalog();
  assert.ok(peakConcurrent >= 2, `Expected concurrent listModels calls, peak=${peakConcurrent}`);

  // CM-3: UTF-8 / 3 estimation
  const ruSample = 'Привет мир';
  assert.equal(estimateTokensFromText(ruSample), Math.max(1, Math.ceil(Buffer.byteLength(ruSample, 'utf8') / 3)));

  // CM-5: cacheRead discounts across DeepSeek, OpenAI, and Google
  const fullOpenAi = estimateStepUsd({ provider: 'openai', model: 'gpt-5' }, 1_000_000, 0);
  const cachedOpenAi = estimateStepUsd({ provider: 'openai', model: 'gpt-5' }, 1_000_000, 0, null, 800_000);
  assert.ok(cachedOpenAi < fullOpenAi);

  const fullGoogle = estimateStepUsd({ provider: 'google', model: 'gemini-2.5-pro' }, 1_000_000, 0);
  const cachedGoogle = estimateStepUsd({ provider: 'google', model: 'gemini-2.5-pro' }, 1_000_000, 0, null, 800_000);
  assert.ok(cachedGoogle < fullGoogle);

  // CM-7: antigravity/gpt SUB-SCARCE flag + tool-frame detection for XML tool frames
  const matrixRouter = new ModelRouter({
    models: [
      { provider: 'antigravity', id: 'gpt-5', tier: 'T2_DEEP_REASONER', isSubscription: true },
      { provider: 'antigravity', id: 'claude-4.5', tier: 'T3_ARCHITECT_PLANNER', isSubscription: true },
    ],
  });
  const matrix = matrixRouter.buildRoutingMatrixPrompt();
  assert.match(matrix, /SUB-SCARCE.*antigravity\/gpt-5/);
  assert.match(matrix, /SUB-SCARCE.*antigravity\/claude-4\.5/);

  assert.equal(hasToolFrame('Prefix text\n<tool_call>{"name":"bash"}</tool_call>'), true);
  assert.equal(hasToolFrame('Prefix text\n<function_calls><invoke name="read"/></function_calls>'), true);
  assert.equal(hasToolFrame('Documentation sample:\n```xml\n<tool_call>{}</tool_call>\n```'), false);
});

test('CM-4, CM-6, CM-7: DualBrainOrchestrator daily/run caps, per-turn source history, non-DSML <|im_start|> passthrough', async () => {
  const cashGuard = new CashGuard({ maxDailyCashUsd: 5.0 });
  const preStepCalls = [];
  const reserveCalls = [];
  const origPreStep = cashGuard.evaluatePreStep.bind(cashGuard);
  cashGuard.evaluatePreStep = (opts) => {
    preStepCalls.push(opts);
    return origPreStep(opts);
  };
  const origReserve = cashGuard.reserveSpend.bind(cashGuard);
  cashGuard.reserveSpend = (opts) => {
    reserveCalls.push(opts);
    return origReserve(opts);
  };

  const settleCalls = [];
  const origSettle = cashGuard.settleSpend.bind(cashGuard);
  cashGuard.settleSpend = (opts) => {
    settleCalls.push(opts);
    return origSettle(opts);
  };

  const router = new ModelRouter({
    models: [
      { provider: 'openai', id: 'gpt-6.1-terra', tier: 'T0_REFLEX', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], isSubscription: false, isFree: false, costPer1MInUsd: 1.0, costPer1MOutUsd: 5.0 },
    ],
  });

  const seenRequests = [];
  const ctx = {
    llm: {
      prepareCall: (config) => ({
        config,
        async *stream(req) {
          seenRequests.push(req);
          yield { type: 'text-delta', text: '<|im_start|>assistant\nHello cleanly.' };
          yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 20, cacheReadTokens: 60 } };
        },
      }),
    },
  };

  const orchestrator = new DualBrainOrchestrator({ ctx, modelRouter: router, cashGuard });
  const bot = validateBotManifest({
    id: 'bot_voice_cm',
    name: 'VoiceBot',
    status: 'active',
    governance: { budgets: { maxUsdPerDay: 1.5, maxUsdPerRun: 0.42 } },
    modelRouting: {
      billingPolicy: 'budget_cash_allowed',
      failoverLadder: ['same_tier_subscription', 'budget_cash'],
      cashGuard: { allowCashFallback: true, maxCashPerRunUsd: 0.42 },
    },
  });

  const res = await orchestrator.runFastTurn({
    callId: 'call_cm',
    turnId: 'turn_1',
    bot,
    policy: bot.modelRouting,
    transcript: 'Test <|im_start|> passthrough',
    conversationHistory: [
      { role: 'user', turnId: 't0', content: 'Hi' },
      { role: 'assistant', turnId: 't0', content: 'Hello back', provider: 'openai', model: 'gpt-6.1-terra' },
    ],
    autoDeep: false,
  });

  assert.equal(preStepCalls[0].botHardCapDailyUsd, 1.5);
  assert.equal(preStepCalls[0].maxUsdPerRun, 0.42);
  assert.equal(reserveCalls[0].botHardCapDailyUsd, 1.5);
  assert.equal(settleCalls.length, 1);
  assert.ok(settleCalls[0].actualUsd < estimateStepUsd({ provider: 'openai', model: 'gpt-6.1-terra' }, 180, 20, null, 0));
  assert.match(res.spokenText, /<\|im_start\|>assistant/);
  assert.equal(seenRequests[0].messages.some(m => m.source?.provider === 'openai' && m.source?.model === 'gpt-6.1-terra'), true);
});

test('CORE-1..4, OPT-2, OPT-5: voice duplex spokenText ledger, implicit barge_in, inFlightFinalTurns, cleanup, TTS/STT robustness, LMS/Auth/EventBus', async () => {
  // CORE-4: TtsRouter min speed clamp
  const tts = new TtsRouter({ defaultSpeed: 0.1 });
  assert.equal(tts.getActiveConfig().speed, 0.5);

  // CORE-4: openai-speech whitespace + data-URI base64 + desiredSize <= 0 backpressure check
  class MockSpeechSocket extends EventTarget {
    constructor() { super(); this.readyState = 1; }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === 'session.update') {
        queueMicrotask(() => {
          const evt = new Event('message');
          evt.data = JSON.stringify({
            type: 'session.updated',
            session: { audio: { output: { voice: 'marin', speed: 1, format: { type: 'audio/pcm', rate: 24000 } } } },
          });
          this.dispatchEvent(evt);
        });
      } else if (msg.type === 'response.create') {
        queueMicrotask(() => {
          const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]).toString('base64');
          for (const payload of [
            { type: 'response.created', response: { id: 'resp_1', audio: { output: { voice: 'marin', format: { type: 'audio/pcm', rate: 24000 } } } } },
            { type: 'response.output_audio.delta', response_id: 'resp_1', delta: `data:audio/pcm;base64, ${pcm.slice(0, 8)}\n ${pcm.slice(8)} ` },
            { type: 'response.done', response: { id: 'resp_1', status: 'completed' } },
          ]) {
            const evt = new Event('message');
            evt.data = JSON.stringify(payload);
            this.dispatchEvent(evt);
          }
        });
      }
    }
    close() {}
  }
  const speechChunks = [];
  const wsCtor = function () {
    const s = new MockSpeechSocket();
    queueMicrotask(() => s.dispatchEvent(new Event('open')));
    return s;
  };
  for await (const ch of streamOpenAiSpeech({
    apiKey: 'sk-test-key',
    engineId: 'openai-gpt-realtime-2.1-mini',
    callId: 'c_speech',
    text: 'Привет',
    voice: 'marin',
    webSocketImpl: wsCtor,
  })) {
    speechChunks.push(ch);
  }
  assert.equal(speechChunks.length, 1);
  assert.equal(Buffer.from(speechChunks[0].audioBase64, 'base64').length, 8);

  // CORE-4 + OPT-2: stt/adapter data URI + whitespace + async launch
  const wavHdr = Buffer.alloc(44 + 3200);
  wavHdr.write('RIFF', 0, 'latin1');
  wavHdr.writeUInt32LE(wavHdr.length - 8, 4);
  wavHdr.write('WAVEfmt ', 8, 'latin1');
  wavHdr.writeUInt32LE(16, 16);
  wavHdr.writeUInt16LE(1, 20);
  wavHdr.writeUInt16LE(1, 22);
  wavHdr.writeUInt32LE(16000, 24);
  wavHdr.writeUInt32LE(32000, 28);
  wavHdr.writeUInt16LE(2, 32);
  wavHdr.writeUInt16LE(16, 34);
  wavHdr.write('data', 36, 'latin1');
  wavHdr.writeUInt32LE(3200, 40);
  for (let off = 44; off < wavHdr.length; off += 2) {
    wavHdr.writeInt16LE(off % 4 === 0 ? 4000 : -4000, off);
  }
  const fakeWorker = new EventEmitter();
  fakeWorker.stdin = new PassThrough();
  fakeWorker.stdout = new PassThrough();
  fakeWorker.stdin.ref = () => {};
  fakeWorker.stdin.unref = () => {};
  fakeWorker.stdout.ref = () => {};
  fakeWorker.stdout.unref = () => {};
  fakeWorker.kill = () => {};
  fakeWorker.ref = () => {};
  fakeWorker.unref = () => {};
  fakeWorker.stdin.on('data', (buf) => {
    if (buf.length > 0) {
      queueMicrotask(() => fakeWorker.stdout.write(JSON.stringify({ text: 'распознано' }) + '\n'));
    }
  });
  const sttAdapter = createAdapter(async () => {
    queueMicrotask(() => fakeWorker.stdout.write(JSON.stringify({ ready: true }) + '\n'));
    return fakeWorker;
  });
  const pcmB64 = wavHdr.toString('base64');
  const sttOut = await sttAdapter.transcribeCallChunk({ audio: `data:audio/wav;base64, ${pcmB64.slice(0, 20)}\n ${pcmB64.slice(20)} ` });
  assert.equal(sttOut.text, 'распознано');
  sttAdapter.dispose();

  // CORE-4 + OPT-2: probeLocalStt & createLocalStt python_pin_mismatch diagnostic
  const fakeHomeRaw = await fs.mkdtemp(path.join(os.tmpdir(), 'm2-stt-'));
  const fakeHome = await fs.realpath(fakeHomeRaw);
  const venvDir = path.join(fakeHome, '.dsh/speech-to-text/venvs/gigaam');
  await fs.mkdir(path.join(venvDir, 'bin'), { recursive: true });
  await fs.mkdir(path.join(venvDir, 'lib/python3.13/site-packages'), { recursive: true });
  await fs.writeFile(path.join(venvDir, 'pyvenv.cfg'), 'home = /usr/bin\n');
  const pythonBin = path.join(venvDir, 'bin/python');
  await fs.writeFile(pythonBin, 'wrong-python-binary', { mode: 0o755 });
  const repoDir = path.join(fakeHome, '.cache/huggingface/hub/models--ai-sage--GigaAM-v4');
  const snapDir = path.join(repoDir, 'snapshots', gigaamPins.revision);
  await fs.mkdir(snapDir, { recursive: true });
  await fs.mkdir(path.join(repoDir, 'blobs'), { recursive: true });
  for (const [name, pin] of Object.entries(gigaamPins.files)) {
    const blob = path.join(repoDir, 'blobs', pin.oid ?? pin.sha256);
    await fs.writeFile(blob, Buffer.alloc(pin.size));
    await fs.symlink(blob, path.join(snapDir, name));
  }
  const probeRes = probeLocalStt({ home: fakeHome, expectedHome: fakeHome, platform: 'darwin', arch: 'arm64' });
  assert.equal(probeRes.reason, 'python_pin_mismatch');
  const diag = createLocalStt({ home: fakeHome, expectedHome: fakeHome });
  assert.equal(diag?.diagnostic, 'python_pin_mismatch');
  assert.equal(diag?.status?.().error, 'python_pin_mismatch');
  assert.equal(diag?.transcribeCallChunk, undefined);
  await fs.rm(fakeHome, { recursive: true, force: true });

  // CORE-4: LmsConnector recomputes loginUrl when domain changes and loginUrl === undefined
  const lms = new LmsConnector();
  lms.configure({ domain: 'lms.example.org' });
  assert.equal(lms.loginUrl, 'https://lms.example.org/');
  lms.configure({ domain: 'portal.example.org' });
  assert.equal(lms.loginUrl, 'https://portal.example.org/');

  // CORE-4: BrowserAuthManager honors injected clock
  let fakeNowMs = 1_700_000_000_000;
  const cookieExpiresSec = Math.floor((fakeNowMs + 10_000) / 1000);
  const authMgr = new BrowserAuthManager({
    clock: () => new Date(fakeNowMs),
    cdpDriver: {
      withOwnedTab: async (fn) => await fn({
        send: async () => ({
          cookies: [{
            name: 'session_id',
            value: 'tok_abc',
            domain: 'example.com',
            expires: cookieExpiresSec,
          }],
        }),
      }),
    },
  });
  const s1 = await authMgr.syncHitlSession({ domain: 'example.com' });
  assert.equal(s1.cookieCount, 1);
  fakeNowMs += 20_000;
  const s2 = await authMgr.syncHitlSession({ domain: 'example.com' });
  assert.equal(s2.cookieCount, 0);

  // OPT-5: ProactiveEventBus skips structuredClone on call.tts.chunk
  const bus = new ProactiveEventBus();
  const seenPayloads = [];
  bus.subscribeTopic('call.tts.chunk', (evt) => seenPayloads.push(evt.payload));
  const sharedBuf = new Uint8Array([1, 2, 3]);
  bus.publish('call.tts.chunk', { callId: 'c1', audio: sharedBuf });
  assert.equal(seenPayloads[0].audio, sharedBuf);

  // CORE-1, CORE-2, CORE-3, CORE-4: CallSessionManager end-to-end checks
  const events = [];
  const emittedBus = { publish: (type, payload) => events.push({ type, payload }) };
  const managerRouter = new ModelRouter({
    models: [
      { provider: 'zai', id: 'glm-5.3-flash', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], isSubscription: true },
    ],
  });
  const abortSignals = [];
  const baseTts = new TtsRouter({
    defaultEngineId: 'local-silero-v5',
    ramGuard: { check: async () => ({ allowed: true }) },
    localProvider: {
      isAvailable: async () => true,
      runtimeManager: { health: async () => ({ ready: true, offlineRussianPack: true }) },
      async *synthesize({ text, signal }) {
        abortSignals.push(signal);
        yield { audioBase64: Buffer.from(text).toString('base64'), format: 'pcm16', sampleRate: 16000 };
      },
    },
  });
  const turnGate = Promise.withResolvers();
  const firstTurnStarted = Promise.withResolvers();
  let callCounter = 0;
  const voiceCtx = {
    llm: {
      prepareCall: (config) => ({
        config,
        async *stream() {
          callCounter += 1;
          if (callCounter === 1) {
            yield { type: 'text-delta', text: 'Первый абзац. Второй абзац.' };
            firstTurnStarted.resolve();
            await turnGate.promise;
          } else {
            yield { type: 'text-delta', text: 'Быстрый ответ.' };
          }
        },
      }),
    },
  };
  const orchestrator = new DualBrainOrchestrator({ ctx: voiceCtx, modelRouter: managerRouter });
  const manager = new CallSessionManager({
    ctx: voiceCtx,
    orchestrator,
    modelRouter: managerRouter,
    ttsRouter: baseTts,
    eventBus: emittedBus,
    autoSummaryOnEnd: false,
  });
  const { callId } = await manager.startCall({ botId: 'bot_prime', autoDeep: false });
  const session = manager._sessions.get(callId);

  // First turn starts speaking without explicit turnId -> inFlightFinalTurns tracks via __final_*
  const p1 = manager.handleAudioChunk({ callId, text: 'First question' });
  await Promise.race([
    firstTurnStarted.promise,
    p1.then((r) => { throw new Error(`p1 finished early without stream: ${JSON.stringify(r)}`); }),
  ]);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(session.state, CALL_STATES.FAST_SPEAKING);
  assert.ok(session.inFlightFinalTurns.size >= 1);
  assert.ok(session.activeTurnSpokenText.length > 0);

  // Superseding second turn without turnId synthesizes implicit barge_in (CORE-2)
  const p2 = manager.handleAudioChunk({ callId, text: 'Second question' });
  turnGate.resolve();
  await Promise.all([p1, p2]);
  assert.ok(events.some(e => e.type === 'call.barge_in_ack'), 'Expected synthesized call.barge_in_ack event');
  assert.equal(session.inFlightFinalTurns.size, 0);

  // CORE-4: endCall cleans up scoped ttsRouter and aborts pending cloud requests
  const cloudAc = new AbortController();
  session.ttsRouter._cloudRequests = cloudAc;
  await manager.endCall(callId, { reason: 'done' });
  assert.equal(cloudAc.signal.aborted, true);
  assert.equal(session.ttsRouter._cloudRequests, null);
  await manager.dispose();
});

test('MEM-4..7, M1<->M2, M2<->M3: Prewarmer, InjectPlan, localOnly NDA/mac_only tag, local-memory-reply route forwarding, ingestTurn noTools, ComputerUseGuard Escx2', async () => {
  // M2<->M3: ComputerUseGuard + MacOsComputerUseGuard alias + Esc x 2 <= 500ms
  assert.equal(MacOsComputerUseGuard, ComputerUseGuard);
  let nowMs = 1000;
  const guard = new ComputerUseGuard({ clock: () => new Date(nowMs) });
  guard.acquireInputMutex({ runId: 'r1', botId: 'b1' });
  const r1 = guard.reportHumanInput({ keyCode: 'Escape' });
  assert.equal(r1.yielded, false);
  nowMs += 250;
  const r2 = guard.reportHumanInput({ shortcut: 'Esc' });
  assert.equal(r2.yielded, true);
  assert.equal(guard.activeHolder.yielded, true);

  // U5: optional metadata preserved on validateBotMemoryRecord
  const memRec = validateBotMemoryRecord({
    id: 'm_1',
    botId: 'b_1',
    layer: 'episodic_run',
    title: 'Note',
    content: 'Body',
    metadata: { savedKey: 'alpha' },
  });
  assert.deepEqual(memRec.metadata, { savedKey: 'alpha' });

  // M1<->M2: answerLocalMemory passes route & modelRouter
  let receivedArgs = null;
  const localBot = validateBotManifest({
    id: 'b1',
    name: 'B1',
    status: 'active',
    memoryScope: { allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'], lifeGraphReadSlices: ['personal'] },
  });
  const fakeRepo = {
    getBot: async () => localBot,
    listChatMessages: async () => [{ id: 'u1', botId: localBot.id, runId: 'r1', role: 'user', text: 'hi' }],
    saveRun: async (r) => r,
    appendChatMessage: async (m) => ({ id: 'a1', ...m }),
  };
  const out = await answerLocalMemory(
    {
      repository: fakeRepo,
      modelRouter: { resolveRoute: () => ({ selected: { provider: 'ollama', model: 'qwen3:4b' } }) },
      servicesRef: {
        memoryIngestor: {
          clock: () => new Date(),
          _scrub: s => s,
          dendrem: { canRead: () => true },
          isHistorySuppressed: () => false,
          sqliteStore: {
            _runInTransaction: (fn) => fn(),
            findTurn: () => true,
            suppressHistory: () => {},
          },
        },
      },
      clock: () => new Date(),
    },
    {
      bot: localBot,
      runId: 'r1',
      prompt: 'hi',
      startMs: Date.now(),
      now: new Date(),
      live: () => true,
      command: (args) => {
        receivedArgs = args;
        return { changed: true, text: 'Saved note' };
      },
    },
  );
  assert.equal(out?.chatMessage?.text, 'Saved note');
  assert.equal(receivedArgs.route?.provider, 'ollama');
  assert.ok(receivedArgs.modelRouter);

  // MEM-6: SpeculativePrewarmer works when bot.modelRouting.tier is omitted & uses listRecentForPrewarm + HotBeliefState
  let usedPrewarmHelper = false;
  let searchRequester = null;
  const prewarmer = new SpeculativePrewarmer({
    debounceMs: 50,
    minNewWords: 2,
    dendrem: {
      search: (req) => {
        searchRequester = req;
        return [{ edge: { id: 'e1', trustTier: 'T1_VERIFIED_LOCAL', compartment: 'INTERNAL', summaryText: 'Prefers tea' }, score: 0.9 }];
      },
    },
    botMemory: {
      listRecentForPrewarm: () => {
        usedPrewarmHelper = true;
        return [{ id: 'rec1', layer: 'working_core', title: 'Pref', content: 'Tea preference', trustTier: 'T1_VERIFIED_LOCAL', compartment: 'INTERNAL', syncPolicy: 'mac_only' }];
      },
    },
    hotBeliefState: {
      getForRoute: () => [{ id: 'hb1', title: 'Hot', content: 'Fast state' }],
    },
  });
  const voiceBot = validateBotManifest({
    id: 'voice_b',
    name: 'Voice',
    status: 'active',
    modelRouting: { billingPolicy: 'free_only', primary: { provider: 'ollama', model: 'qwen3:4b' } },
  });
  delete voiceBot.modelRouting.tier;
  const prewarmRes = await prewarmer.finalizeForTurn({
    callId: 'c1',
    turnId: 't1',
    botId: voiceBot.id,
    bot: voiceBot,
    finalText: 'What tea do I like today',
  });
  assert.equal(usedPrewarmHelper, true);
  assert.equal(searchRequester?.botId, voiceBot.id);
  assert.equal(prewarmRes.bundle.workingCore.length, 1);
  assert.equal(prewarmRes.bundle.hotBeliefs.length, 1);
  assert.ok(prewarmRes.bundle.injectPlan?.tiers?.tier1StablePrefix, 'Expected injectPlan on prewarm bundle');
  assert.match(prewarmRes.bundle.injectPlan.systemPrefix, /Tea preference/);

  // MEM-4, MEM-5, MEM-7: BotRunner InjectPlan, metadata.localOnly for CONFIDENTIAL_NDA/mac_only, ingestTurn on noTools, Beat-1 cue cleanup
  const runtime = await createProactiveBotsRuntime({
    llm: {
      listProviders: () => ['zai'],
      listModels: () => [{ id: 'glm-5.3-flash' }],
      prepareCall: config => ({
        config,
        async *stream() {
          yield { type: 'text-delta', text: 'Calculated 42.' };
        },
      }),
    },
  }, {}, { env: {}, dbPath: ':memory:', forensicJsonlPath: null });

  try {
    let ingestedCalls = 0;
    let useNdaStats = true;
    const ing = runtime.botRunner.servicesRef.memoryIngestor;
    ing.buildPromptMemoryBlock = async (opts) => ({
      markdownBlock: useNdaStats ? '- NDA secret fact' : '- Normal fact',
      stats: useNdaStats
        ? { hasConfidentialNda: true, maxSyncPolicy: 'mac_only', compartments: ['CONFIDENTIAL_NDA'] }
        : { hasConfidentialNda: false, compartments: ['INTERNAL'] },
      injectPlan: {
        tiers: {
          tier0FrozenSink: 'Static tier0',
          tier1StablePrefix: 'Stable core',
          tier2AppendOnlyLog: '',
          tier3VolatileTail: opts?.selfAwareness ? `<runtime_state>${opts.selfAwareness}</runtime_state>` : '',
        },
      },
    });
    ing.ingestTurn = async () => { ingestedCalls += 1; };

    const bot = await runtime.repository.getBot('bot_prime');
    // MEM-4 + MEM-5: recalled CONFIDENTIAL_NDA/mac_only memory tags chatMessage.metadata.localOnly = true and skips ingestTurn
    const ndaRes = await runtime.botRunner.executeTick({
      bot,
      promptOverride: 'Recall NDA summary safely.',
      triggerKind: 'user_chat',
      trustedUserText: true,
    });
    assert.equal(ndaRes.run.status, 'completed');
    assert.equal(ndaRes.chatMessage.metadata.localOnly, true);
    assert.equal(ingestedCalls, 0, 'CONFIDENTIAL_NDA / mac_only turn must NOT call ingestTurn');

    // MEM-7: noTools=true still calls ingestTurn on non-NDA turn (no blanket !noTools suppression)
    useNdaStats = false;
    const noToolRes = await runtime.botRunner.executeTick({
      bot,
      promptOverride: 'Remember that 2 + 2 equals 4.',
      triggerKind: 'user_chat',
      trustedUserText: true,
      noTools: true,
    });
    assert.equal(noToolRes.run.status, 'completed');
    assert.equal(ingestedCalls, 1, 'Expected ingestTurn to run on non-NDA noTools=true turn');

    // Reviewer 2 #1.2: when assistant output triggers shouldSkipMemory, suppressHistory is still called
    const origSuppress = runtime.botRunner.servicesRef.sqliteStore.suppressHistory.bind(runtime.botRunner.servicesRef.sqliteStore);
    const suppressedRuns = [];
    runtime.botRunner.servicesRef.sqliteStore.suppressHistory = (bId, rId) => {
      suppressedRuns.push({ bId, rId });
      return origSuppress(bId, rId);
    };
    const skipRunner = new BotRunner({
      ctx: {
        llm: {
          prepareCall: (config) => ({
            config,
            async *stream() {
              yield { type: 'text-delta', text: 'Не сохраняй это в память.' };
            },
          }),
        },
      },
      repository: runtime.repository,
      governor: runtime.governor,
      modelRouter: runtime.modelRouter,
      cashGuard: runtime.cashGuard,
      policyGate: runtime.policyGate,
      redactor: runtime.redactor,
      auditLedger: runtime.auditLedger,
      killSwitch: runtime.killSwitch,
      jobsAnchor: runtime.jobsAnchor,
      eventBus: runtime.eventBus,
      servicesRef: runtime.botRunner.servicesRef,
    });
    const privRes = await skipRunner.executeTick({
      bot,
      promptOverride: 'Tell me 2 + 2',
      triggerKind: 'user_chat',
      trustedUserText: true,
      noTools: true,
    });
    assert.equal(privRes.run.status, 'completed');
    assert.equal(ingestedCalls, 1, 'Private reply must skip ingestTurn');
    assert.ok(suppressedRuns.some(r => r.rId === privRes.run.id), 'Expected suppressHistory on private reply');

    // Beat-1 escalation clears Beat-1 _preparedCues via real _preparedCues.delete(_cueKey(...))
    delete ing.clearPreparedCues;
    const deletedCueKeys = [];
    const origCueDelete = ing._preparedCues.delete.bind(ing._preparedCues);
    ing._preparedCues.delete = (key) => {
      deletedCueKeys.push(key);
      return origCueDelete(key);
    };
    let callStage = 0;
    const escalationRunner = new BotRunner({
      ctx: {
        llm: {
          prepareCall: (config) => ({
            config,
            async *stream() {
              callStage += 1;
              if (callStage === 1) {
                yield { type: 'text-delta', text: '{"mode":"ack_then_deep","status":"Checking"}\nChecking now.' };
              } else {
                yield { type: 'text-delta', text: 'Verified worker result.' };
              }
            },
          }),
        },
      },
      repository: runtime.repository,
      governor: runtime.governor,
      modelRouter: runtime.modelRouter,
      cashGuard: runtime.cashGuard,
      policyGate: runtime.policyGate,
      redactor: runtime.redactor,
      auditLedger: runtime.auditLedger,
      killSwitch: runtime.killSwitch,
      jobsAnchor: runtime.jobsAnchor,
      eventBus: runtime.eventBus,
      servicesRef: runtime.botRunner.servicesRef,
    });
    const escalatedRes = await escalationRunner.executeTick({
      bot,
      promptOverride: 'Привет, как дела сегодня?',
      triggerKind: 'user_chat',
      trustedUserText: true,
    });
    assert.equal(escalatedRes.run.status, 'completed');
    assert.equal(callStage, 2);
    assert.ok(deletedCueKeys.some(k => k.includes(escalatedRes.run.id)), 'Expected Beat-1 _preparedCues.delete(_cueKey(...)) cleanup on escalation');
    assert.equal(ing._preparedCues.size, 0);
  } finally {
    await runtime.dispose();
  }
});

test('CORE-4 / Voice Epoch Race: prefetchClause captures voiceEpoch, aborts stale synthesis on mid-turn switch_voice, and re-checks Yandex', async t => {
  const events = [];
  const emittedBus = { publish: (type, payload) => events.push({ type, payload }) };
  const router = new ModelRouter({
    models: [
      { provider: 'zai', id: 'glm-5.3-flash', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], isSubscription: true },
    ],
  });

  const clause0Started = Promise.withResolvers();
  const clause0Release = Promise.withResolvers();
  const clause1Started = Promise.withResolvers();
  const clause1Release = Promise.withResolvers();
  const synthCalls = [];

  const ttsRouter = new TtsRouter({
    defaultEngineId: 'local-silero-v5',
    firstAudioTimeoutMs: 5000,
    ramGuard: { check: async () => ({ allowed: true }) },
    localProvider: {
      isAvailable: async () => true,
      runtimeManager: { health: async () => ({ ready: true, offlineRussianPack: true }) },
      async *synthesizeStream({ text, engineId, signal }) {
        const isFirst = String(text ?? '').includes('Первая');
        synthCalls.push({ isFirst, engineId, signal });
        if (isFirst) {
          clause0Started.resolve();
          await clause0Release.promise;
          yield { audioBase64: Buffer.from('c0').toString('base64'), format: 'pcm16', sampleRate: 16000 };
        } else {
          clause1Started.resolve();
          await clause1Release.promise;
          yield { audioBase64: Buffer.from('c1-stale').toString('base64'), format: 'pcm16', sampleRate: 16000 };
        }
      },
    },
  });

  const voiceCtx = {
    llm: {
      prepareCall: (config) => ({
        config,
        async *stream() {
          yield { type: 'text-delta', text: 'Первая достаточно длинная фраза для проверки. Вторая независимая фраза следом.' };
        },
      }),
    },
  };
  const orchestrator = new DualBrainOrchestrator({ ctx: voiceCtx, modelRouter: router });
  const manager = new CallSessionManager({
    ctx: voiceCtx,
    orchestrator,
    modelRouter: router,
    ttsRouter,
    ramGuard: { check: async () => ({ allowed: true }) },
    eventBus: emittedBus,
    autoSummaryOnEnd: false,
  });
  t.after(() => manager.dispose());

  const { callId } = await manager.startCall({ botId: 'bot_prime', autoDeep: false });
  const session = manager._sessions.get(callId);

  const withStep = (p, name) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Stuck waiting for step: ${name} (synthCalls=${synthCalls.length}, events=${events.map(e => e.type).join(',')})`)), 1500)),
  ]);
  const turnPromise = manager.handleAudioChunk({ callId, turnId: 't_race', text: 'Скажи две фразы' });
  await withStep(clause0Started.promise, 'clause0Started');
  // Finish clause 0 so clause 1's prefetch enters startSynthesis()
  clause0Release.resolve();
  await withStep(clause1Started.promise, 'clause1Started');

  // Rotate voiceEpoch mid-prefetch via switch_voice
  const sw = await withStep(manager.handleControl({ callId, action: 'switch_voice', engineId: 'browser-webspeech' }), 'switch_voice');
  assert.equal(sw.ok, true);
  assert.ok(session.voiceEpoch > 0);

  // Release clause 1's stale synthesis generator
  clause1Release.resolve();
  await withStep(turnPromise, 'turnPromise');

  const clause1Chunks = events.filter(e => e.type === 'call.tts.chunk' && e.payload?.clauseIndex === 1);
  assert.equal(clause1Chunks.length, 0, 'Stale prefetched clause from pre-switch epoch must never be emitted');
  assert.equal(synthCalls[1].signal.aborted, true, 'Stale prefetch synthesis signal must be aborted on voiceEpoch change');
  assert.equal(session.ttsUnavailable, false, 'Mid-turn switch_voice must not flag ttsUnavailable');
});
