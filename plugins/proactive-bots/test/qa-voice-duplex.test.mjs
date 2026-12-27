import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { CallSessionManager, CALL_STATES } from '../core/voice-call/call-session-manager.js';
import { DualBrainOrchestrator } from '../core/voice-call/dual-brain-orchestrator.js';
import { SpeculativePrewarmer } from '../core/voice-call/speculative-prewarmer.js';
import { BargeInLedger } from '../core/voice-call/barge-in-ledger.js';
import { TtsRouter } from '../core/voice-call/tts/tts-router.js';
import { createAdapter } from '../core/voice-call/stt/adapter.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { CashGuard } from '../core/execution/cash-guard.js';
import { HotBeliefState } from '../core/memory/hot-belief-state.js';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { validateBotManifest } from '../core/domain/schemas.js';

function synthesizeSinePcm16(sampleRate = 16000, durationMs = 200, freqHz = 440, amplitude = 8000) {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const pcm = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), i * 2);
  }
  return pcm;
}

function wrapPcm16AsWav(pcm, sampleRate = 16000, channels = 1) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function createMockSttWorker(transcripts) {
  let idx = 0;
  const worker = new EventEmitter();
  worker.stdin = new PassThrough();
  worker.stdout = new PassThrough();
  worker.stdin.ref = () => {};
  worker.stdin.unref = () => {};
  worker.stdout.ref = () => {};
  worker.stdout.unref = () => {};
  worker.kill = () => {};
  worker.ref = () => {};
  worker.unref = () => {};
  worker.stdin.on('data', (chunk) => {
    if (chunk.length > 0) {
      const text = transcripts[Math.min(idx, transcripts.length - 1)] ?? '';
      idx += 1;
      queueMicrotask(() => {
        worker.stdout.write(JSON.stringify({ text, language: 'ru' }) + '\n');
      });
    }
  });
  return createAdapter(async () => {
    queueMicrotask(() => worker.stdout.write(JSON.stringify({ ready: true }) + '\n'));
    return worker;
  });
}

test('QA Voice Duplex: synthesized PCM16/WAV -> STT -> ttsChain pipelining -> streaming barge-in offset & deep lane survival', async (t) => {
  const bus = new ProactiveEventBus();
  const emitted = [];
  bus.subscribe(evt => emitted.push(evt));

  const pcm = synthesizeSinePcm16(16000, 160, 520, 9000);
  const wav = wrapPcm16AsWav(pcm, 16000, 1);
  assert.equal(wav.subarray(0, 4).toString('latin1'), 'RIFF');
  assert.equal(wav.length, 44 + pcm.length);

  const stt = createMockSttWorker(['Расскажи про архитектуру модуля памяти.']);
  t.after(() => stt.dispose());

  // Track synthesis start vs emission order to verify pipelining & sequential emission
  const synthStarts = [];
  const emittedClauses = [];
  const clause1Release = Promise.withResolvers();
  const clause2Started = Promise.withResolvers();
  const ttsRouter = new TtsRouter({
    defaultEngineId: 'local-silero-v5',
    ramGuard: { check: async () => ({ allowed: true }) },
    localProvider: {
      isAvailable: async () => true,
      runtimeManager: { health: async () => ({ ready: true, offlineRussianPack: true }) },
      async *synthesizeStream({ text }) {
        const clauseIndex = text.includes('Первая') ? 0 : (text.includes('Вторая') ? 1 : (text.includes('Третья') ? 2 : 99));
        synthStarts.push({ clauseIndex, text });
        if (clauseIndex === 2) clause2Started.resolve();
        if (clauseIndex === 1) {
          // Clause 0 already unlocked firstClauseGate; hold clause 1 briefly so clause 2 prefetches ahead of clause 1 emission
          await clause1Release.promise;
        }
        yield { audioBase64: synthesizeSinePcm16(16000, 40, 440 + clauseIndex * 110).toString('base64'), format: 'pcm16', sampleRate: 16000 };
      },
    },
  });

  bus.subscribeTopic('call.tts.chunk', evt => {
    emittedClauses.push(evt.payload.clauseIndex);
  });

  const router = new ModelRouter({
    models: [
      { provider: 'zai', id: 'glm-5.3-flash', tier: 'T0_REFLEX', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], isSubscription: true },
      { provider: 'deepseek-official', id: 'deepseek-reasoner', tier: 'T3_ARCHITECT_PLANNER', capabilityTiers: ['T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'], isSubscription: false, isFree: false, costPer1MInUsd: 0.5, costPer1MOutUsd: 2.0 },
    ],
  });

  const deepGate = Promise.withResolvers();
  const deepStarted = Promise.withResolvers();
  let callNum = 0;
  const ctx = {
    llm: {
      prepareCall: (config) => ({
        config,
        async *stream() {
          callNum += 1;
          if (callNum === 1) {
            yield { type: 'text-delta', text: '{"track":"spawn_deep","deep_brief":"Analyze DendrEM","lanes":["memory_audit"]}\n' };
            yield { type: 'text-delta', text: 'Первая фраза ответа содержит подробное описание архитектуры памяти и маршрутизации вызовов. ' };
            yield { type: 'text-delta', text: 'Вторая фраза тоже достаточно длинная, чтобы выделиться в отдельный просодический фрагмент. ' };
            yield { type: 'text-delta', text: 'Третья фраза завершает объяснение и должна предзагружаться заранее до окончания второй.' };
            return;
          }
          deepStarted.resolve();
          await deepGate.promise;
          yield { type: 'text-delta', text: 'Глубокий анализ завершён.' };
        },
      }),
    },
  };

  const orchestrator = new DualBrainOrchestrator({ ctx, modelRouter: router });
  const ledger = new BargeInLedger();
  const manager = new CallSessionManager({
    ctx,
    orchestrator,
    modelRouter: router,
    ttsRouter,
    localVoice: stt,
    bargeInLedger: ledger,
    eventBus: bus,
    autoSummaryOnEnd: false,
  });
  t.after(() => manager.dispose());

  const { callId } = await manager.startCall({ botId: 'bot_qa_voice', autoDeep: true });
  const session = manager._sessions.get(callId);

  // Run audio turn through STT adapter -> DualBrainOrchestrator -> TtsRouter
  const turnPromise = manager.handleAudioChunk({
    callId,
    turnId: 'turn_pipe',
    audioBase64: `data:audio/wav;base64,${wav.toString('base64')}`,
  });

  // Clause 2 must begin prefetching BEFORE clause 1 finishes streaming!
  await clause2Started.promise;
  assert.ok(synthStarts.some(s => s.clauseIndex === 2), 'Expected clause 2 TTS prefetch while clause 1 still active');
  clause1Release.resolve();

  const turnRes = await turnPromise;
  assert.equal(Boolean(turnRes.aborted), false);
  assert.equal(emittedClauses.indexOf(0) < emittedClauses.indexOf(1), true, 'Ordered clause emission must be preserved');
  assert.equal(emittedClauses.indexOf(1) < emittedClauses.indexOf(2), true, 'Ordered clause emission 1 -> 2 must be preserved');

  // Now simulate mid-sentence barge-in on a new streaming turn while spokenText is accumulating
  const turn2Started = Promise.withResolvers();
  const turn2Hold = Promise.withResolvers();
  ctx.llm.prepareCall = (config) => ({
    config,
    async *stream() {
      yield { type: 'text-delta', text: 'Система памяти состоит из пяти слоёв и графа связей.' };
      turn2Started.resolve();
      await turn2Hold.promise;
    },
  });

  await deepStarted.promise;
  const p2 = manager.handleAudioChunk({ callId, turnId: 'turn_barge', text: 'Опиши слои памяти подробнее' });
  await turn2Started.promise;
  await new Promise(r => setTimeout(r, 25));

  // Interrupt right inside the word "состоит" (offset 17) -> BargeInLedger must snap cleanly to word boundary!
  const bargeRes = await manager.handleControl({
    callId,
    action: 'barge_in',
    turnId: 'turn_barge',
    spokenCharOffset: 17,
  });
  turn2Hold.resolve();
  await p2;

  assert.equal(bargeRes.ok, true);
  assert.equal(bargeRes.deepKeptRunning, true, 'Normal barge-in must NOT cancel System 2 deep lanes');
  assert.match(bargeRes.record.spokenText, /^Система памяти/);
  assert.doesNotMatch(bargeRes.record.spokenText, /сост$/);
  assert.match(bargeRes.record.historyBlock, /Interrupted unspoken remainder/);
  assert.equal(session.conversationHistory.some(m => m.turnId === 'turn_barge' && m.interrupted === true), true);

  deepGate.resolve();
  await manager.endCall(callId, { reason: 'qa_done' });
});

test('QA Voice Duplex: implicit handleAudioChunk barge-in, auto-turnId collision guard, HotBeliefState + CashGuard + cross-model switch_brain history', async (t) => {
  const bus = new ProactiveEventBus();
  const events = [];
  bus.subscribe(e => events.push(e));

  const cashGuard = new CashGuard({ maxDailyCashUsd: 10.0 });
  const preStepCalls = [];
  const origEval = cashGuard.evaluatePreStep.bind(cashGuard);
  cashGuard.evaluatePreStep = (opts) => {
    preStepCalls.push(opts);
    return origEval(opts);
  };

  const hotBeliefState = new HotBeliefState();
  const prewarmer = new SpeculativePrewarmer({
    debounceMs: 20,
    minNewWords: 2,
    hotBeliefState,
    botMemory: {
      listRecentForPrewarm: () => ([
        { id: 'wc_1', layer: 'working_core', title: 'Locale', content: 'Always speak concisely', trustTier: 'T1_VERIFIED_LOCAL', compartment: 'INTERNAL', syncPolicy: 'cloud_mirror' },
      ]),
    },
  });

  const router = new ModelRouter({
    models: [
      { provider: 'zai', id: 'glm-5.3-flash', tier: 'T0_REFLEX', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], isSubscription: true },
      { provider: 'openai', id: 'gpt-5-mini', tier: 'T0_REFLEX', capabilityTiers: ['T0_REFLEX', 'T1_WORKER'], isSubscription: false, isFree: false, costPer1MInUsd: 0.25, costPer1MOutUsd: 2.0 },
    ],
  });

  const seenHistoryByCall = [];
  const firstHold = Promise.withResolvers();
  const firstDelta = Promise.withResolvers();
  let streamCount = 0;

  const ctx = {
    llm: {
      prepareCall: (config) => ({
        config,
        async *stream(req) {
          streamCount += 1;
          seenHistoryByCall.push({
            provider: config.provider,
            model: config.model,
            messages: structuredClone(req.messages),
          });
          if (streamCount === 1) {
            yield { type: 'text-delta', text: 'Начинаю длинный ответ первой модели без остановки.' };
            firstDelta.resolve();
            await firstHold.promise;
            yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } };
          } else {
            yield { type: 'text-delta', text: 'Вторая модель приняла контекст и отвечает кратко.' };
            yield { type: 'usage', usage: { inputTokens: 180, outputTokens: 25, cachedTokens: 80 } };
          }
        },
      }),
    },
  };

  const quotaSnapshot = { remainingPercent: 85 };
  const orchestrator = new DualBrainOrchestrator({ ctx, modelRouter: router, cashGuard, hotBeliefState });
  const ttsRouter = new TtsRouter({
    defaultEngineId: 'local-silero-v5',
    ramGuard: { check: async () => ({ allowed: true }) },
    localProvider: {
      isAvailable: async () => true,
      runtimeManager: { health: async () => ({ ready: true, offlineRussianPack: true }) },
      async *synthesizeStream() {
        yield { audioBase64: synthesizeSinePcm16(16000, 40).toString('base64'), format: 'pcm16', sampleRate: 16000 };
      },
    },
  });

  const manager = new CallSessionManager({
    ctx,
    repository: { getBot: async (id) => (id === bot.id ? bot : null) },
    orchestrator,
    modelRouter: router,
    ttsRouter,
    prewarmer,
    hotBeliefState,
    eventBus: bus,
    autoSummaryOnEnd: false,
    localModelQuota: { getQuotaSnapshot: () => quotaSnapshot },
  });
  t.after(() => manager.dispose());

  const bot = validateBotManifest({
    id: 'bot_qa_switch',
    name: 'SwitchBot',
    status: 'active',
    governance: { budgets: { maxUsdPerDay: 2.25, maxUsdPerRun: 0.35 } },
    modelRouting: {
      billingPolicy: 'budget_cash_allowed',
      failoverLadder: ['same_tier_subscription', 'budget_cash'],
      cashGuard: { allowCashFallback: true, maxCashPerRunUsd: 0.35 },
      primary: { provider: 'zai', model: 'glm-5.3-flash' },
    },
  });

  // Commit a mac_only hot belief + a cloud_mirror hot belief
  hotBeliefState.commitSystem2Lane(bot.id, {
    laneId: 'l_local',
    summary: 'Mac-only personal salary detail',
    compartment: 'CONFIDENTIAL_NDA',
    syncPolicy: 'mac_only',
  });

  const { callId } = await manager.startCall({ botId: bot.id, bot, autoDeep: false });
  const session = manager._sessions.get(callId);

  // Turn 1 WITHOUT explicit turnId -> tracked via unique token in inFlightFinalTurns
  const t1 = manager.handleAudioChunk({ callId, text: 'Первый вопрос к первой модели' });
  await Promise.race([
    firstDelta.promise,
    t1.then(r => { throw new Error(`t1 finished early without stream: ${JSON.stringify(r)}`); }),
  ]);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(session.state, CALL_STATES.FAST_SPEAKING);
  assert.equal(session.inFlightFinalTurns.size, 1);

  // Switch brain mid-call to openai/gpt-5-mini BEFORE superseding turn!
  const sw = await manager.handleControl({
    callId,
    action: 'switch_brain',
    fastBrain: { provider: 'openai', model: 'gpt-5-mini' },
  });
  assert.equal(sw.ok, true);
  assert.equal(sw.fastBrain.provider, 'openai');
  assert.equal(sw.fastBrain.model, 'gpt-5-mini');

  // Superseding Turn 2 WITHOUT turnId -> synthesizes implicit barge_in & does NOT collide in inFlightFinalTurns
  const t2 = manager.handleAudioChunk({ callId, text: 'Перебиваю и спрашиваю второй моделью' });
  firstHold.resolve();
  await Promise.all([t1, t2]);

  assert.equal(session.inFlightFinalTurns.size, 0);
  assert.ok(events.some(e => e.type === 'call.barge_in_ack'), 'Expected implicit barge_in_ack on superseding chunk');

  // Verify cross-model history preservation: Turn 2 request saw Turn 1 assistant entry tagged with zai/glm-5.3-flash
  const secondReq = seenHistoryByCall[1];
  assert.equal(secondReq.provider, 'openai');
  assert.equal(secondReq.model, 'gpt-5-mini');
  assert.equal(
    secondReq.messages.some(m => m.role === 'assistant' && m.source?.provider === 'zai' && m.source?.model === 'glm-5.3-flash'),
    true,
    `Cross-model switch must preserve per-turn provider/model attribution in conversationHistory; got: ${JSON.stringify(secondReq.messages)}`,
  );

  // Verify CashGuard caps forwarded and mac_only hot belief did NOT leak into cloud openai/gpt-5-mini prompt
  assert.equal(preStepCalls.some(c => c.botHardCapDailyUsd === 2.25 && c.maxUsdPerRun === 0.35), true);
  const allPromptText = JSON.stringify(secondReq.messages);
  assert.doesNotMatch(allPromptText, /Mac-only personal salary detail/);

  await manager.endCall(callId, { reason: 'qa_switch_done' });
});
