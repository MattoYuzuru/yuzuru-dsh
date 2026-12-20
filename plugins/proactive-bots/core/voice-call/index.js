/**
 * Dual-Brain Voice Call Mode & Streaming TTS Subsystem Entrypoint (`core/voice-call/index.js`).
 *
 * Provides clean named exports and a 1-call `createVoiceCallSubsystem()` factory
 * ready to wire into `proactive-bots/index.js`.
 */

import { CallHttpController, CALL_API_ROUTES } from './call-http-controller.js';
import { CallSessionManager, CALL_STATES, isLikelyCallPhantomTranscript, parseVoiceBrainCommand } from './call-session-manager.js';
import { BargeInLedger, formatBargeInHistoryBlock, snapToWordBoundary } from './barge-in-ledger.js';
import { ProsodicClauseChunker, isProtectedPeriod, stripNonSpokenContent, truncateAtSentenceBoundary } from './clause-chunker.js';
import {
  ControlHeaderStreamParser,
  DualBrainOrchestrator,
  extractSupportedEffortIds,
  isExplicitCancelIntent,
  resolveReasoningEffortForCall,
} from './dual-brain-orchestrator.js';
import { DEFAULT_SAFE_AI_BUDGET_MB, LOCAL_TTS_RAM_MB, RamGuard, STT_RAM_MB } from './ram-guard.js';
import { SpeculativePrewarmer, extractEntitiesAndKeywords } from './speculative-prewarmer.js';
import { TurnArbiter } from './turn-arbiter.js';
import { TTS_CATALOG, getTtsEngineMeta, listTtsCatalog } from './tts/tts-catalog.js';
import { TtsRouter, resolveVoiceForEngine } from './tts/tts-router.js';
import { TtsRuntimeManager } from './tts/tts-runtime-manager.js';
import { GeminiTtsProvider } from './tts/providers/gemini-tts.js';
import { CloudTtsProvider, YandexClauseCoalescer } from './tts/providers/cloud-tts-providers.js';
import { LocalMlxTtsProvider } from './tts/providers/local-mlx-tts.js';

/**
 * Convenience factory to compose the full Voice Call subsystem inside `createProactiveBotsRuntime()`.
 */
export function createVoiceCallSubsystem({
  ctx = null,
  eventBus,
  modelRouter,
  dendrem = null,
  botMemory = null,
  repository = null,
  vaultBroker = null,
  redactor = null,
  localVoice = null,
  overrides = {},
  integrations = null,
  defaultTtsEngineId = null,
  clock = () => new Date(),
}) {
  const ramGuard = overrides.ramGuard ?? new RamGuard({
    fetchImpl: overrides.fetchImpl ?? null,
    ...(integrations?.models?.ollamaBaseUrl ? { ollamaBaseUrl: integrations.models.ollamaBaseUrl } : {}),
  });
  const ttsRouter = overrides.ttsRouter ?? new TtsRouter({
    ctx,
    credentials: overrides.credentials ?? null,
    vaultBroker,
    redactor,
    env: overrides.env ?? process.env,
    fetchImpl: overrides.fetchImpl ?? null,
    ramGuard,
    defaultEngineId: defaultTtsEngineId ?? overrides.defaultTtsEngineId ?? 'browser-webspeech',
    ttsPythonPath: integrations?.tts?.pythonPath || null,
  });
  const callManager = overrides.callManager ?? new CallSessionManager({
    ctx,
    eventBus,
    modelRouter,
    dendrem,
    botMemory,
    repository,
    vaultBroker,
    redactor,
    localVoice,
    ramGuard,
    ttsRouter,
    orchestrator: overrides.orchestrator ?? null,
    clock,
  });
  const callHttp = new CallHttpController(callManager, { redactor });

  return {
    ramGuard,
    ttsRouter,
    callManager,
    callHttp,
    register(targetCtx) {
      return callHttp.register(targetCtx);
    },
    async dispose() {
      await callManager.dispose();
    },
  };
}

export {
  BargeInLedger,
  CALL_API_ROUTES,
  CALL_STATES,
  CallHttpController,
  CallSessionManager,
  CloudTtsProvider,
  ControlHeaderStreamParser,
  DEFAULT_SAFE_AI_BUDGET_MB,
  DualBrainOrchestrator,
  GeminiTtsProvider,
  LOCAL_TTS_RAM_MB,
  LocalMlxTtsProvider,
  ProsodicClauseChunker,
  RamGuard,
  STT_RAM_MB,
  SpeculativePrewarmer,
  TTS_CATALOG,
  TtsRouter,
  TtsRuntimeManager,
  TurnArbiter,
  YandexClauseCoalescer,
  extractEntitiesAndKeywords,
  extractSupportedEffortIds,
  formatBargeInHistoryBlock,
  getTtsEngineMeta,
  isExplicitCancelIntent,
  isLikelyCallPhantomTranscript,
  isProtectedPeriod,
  listTtsCatalog,
  parseVoiceBrainCommand,
  resolveReasoningEffortForCall,
  resolveVoiceForEngine,
  snapToWordBoundary,
  stripNonSpokenContent,
  truncateAtSentenceBoundary,
};
