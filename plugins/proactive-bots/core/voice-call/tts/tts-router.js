/**
 * Unified Streaming TTS Router (`tts-router.js`).
 *
 * Features:
 *  - Per-call voice lock at first output, reset by explicit user selection
 *  - Pre-warm hook (`prewarm()`) on call start
 *  - Live calls fall back only to local engines before first output
 *  - Yandex SpeechKit v3 >=200-char clause coalescer awareness
 *  - Stat-only `listEngines()` with `configured` booleans & live `RamGuard` status (ZERO key leakage!)
 *  - Clean `AbortSignal` cancellation & `dispose()`
 */

import { OPENAI_SPEECH_ENGINE } from './openai-speech.js';
import { RamGuard } from '../ram-guard.js';
import { getTtsEngineMeta, listTtsCatalog, TTS_CATALOG } from './tts-catalog.js';
import { isCloudEngineConfigured } from './credential-resolver.js';
import { GeminiTtsProvider } from './providers/gemini-tts.js';
import { CloudTtsProvider, YandexClauseCoalescer } from './providers/cloud-tts-providers.js';
import { LocalMlxTtsProvider } from './providers/local-mlx-tts.js';

const FALLBACK_CHAIN = Object.freeze([
  'local-qwen3-tts-voicedesign',
  'local-voxcpm2',
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts',
  'fish-s3-pro',
  'inworld-tts-2-flash',
  'cartesia-sonic-3.6',
  'local-silero-v5',
  'browser-webspeech',
]);

// Use fixed-speaker or reference-based models for live fallback. A generative
// VoiceDesign prompt can produce different speakers for two adjacent clauses.
const CALL_FALLBACKS = Object.freeze([
  'local-qwen3-tts-0.6b', 'local-voxcpm2', 'local-qwen3-tts-1.7b', 'browser-webspeech',
]);

function isAudioChunk(chunk, meta) {
  if (meta.location === 'browser') return chunk?.format === 'webspeech_directive' && Boolean(chunk.text);
  const pcm = chunk?.audioBase64 || chunk?.pcm16Base64;
  if (typeof pcm !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(pcm)) return false;
  const bytes = Buffer.byteLength(pcm, 'base64');
  return bytes >= 2 && bytes % 2 === 0;
}

// Bound time to *playable* audio, not just HTTP headers. Abort the provider
// and stop waiting even when a stalled adapter ignores its cancellation signal.
async function* liveAudio(start, signal, firstAudioMs) {
  const deadline = new AbortController();
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  combined.throwIfAborted();
  const stream = start(combined);
  const cancelled = Promise.withResolvers();
  const onAbort = () => cancelled.reject(combined.reason);
  combined.addEventListener('abort', onAbort, { once: true });
  let timeoutMs = firstAudioMs;
  let finished = false;
  let timer;
  try {
    while (true) {
      combined.throwIfAborted();
      timer = setTimeout(() => deadline.abort(Object.assign(new Error('Voice stream timed out'), {
        code: 'TTS_TIMEOUT',
      })), timeoutMs);
      const { done, value } = await Promise.race([stream.next(), cancelled.promise]);
      clearTimeout(timer);
      if (done) {
        finished = true;
        return;
      }
      yield value;
      timeoutMs = 10_000;
    }
  } finally {
    clearTimeout(timer);
    combined.removeEventListener('abort', onAbort);
    if (!finished) {
      deadline.abort();
      void stream.return().catch(() => {});
    }
  }
}

const MALE_VOICES = new Set([
  'prime_warm_male', 'calm_analyst', 'studio_male',
  'charon', 'fenrir', 'orus', 'puck',
  'echo', 'ash', 'verse', 'cedar',
  'filipp', 'ermil', 'zahar', 'alexander',
  'ryan', 'aiden', 'aidar', 'eugene',
  'dennis', 'alex', 'yuri', 'daniel', 'pninz6obpgdqgcfmajgb',
]);

const FEMALE_VOICES = new Set([
  'akira_crisp_female', 'studio_female',
  'kore', 'aoede', 'leda', 'zephyr',
  'coral', 'sage', 'shimmer', 'alloy', 'marin',
  'alena', 'jane', 'omazh', 'marina',
  'vivian', 'serena', 'ono_anna', 'sohee',
  'xenia', 'baya', 'kseniya',
  'ashley', 'elena', 'milena', 'samantha', '21m00tcm4tlvdq8ikwam', 'exavitqu4vr4xnsdxmal',
]);

const CUSTOM_ID_ENGINES = new Set(['fish-s3-pro', 'cartesia-sonic-3.6', 'elevenlabs-v4-turbo']);

const ALL_CATALOG_PRESET_VOICES = new Set(
  TTS_CATALOG.flatMap(entry => (entry.voices ?? []).map(v => String(v).toLowerCase())),
);

const ENGINE_GENDER_VOICE = Object.freeze({
  'gemini-3.8-flash-tts': { male: 'Charon', female: 'Kore' },
  'gemini-3.8-flash-lite-tts': { male: 'Charon', female: 'Kore' },
  'openai-gpt-realtime-2.1-mini': { male: 'cedar', female: 'marin' },
  'openai-gpt-4o-mini-tts': { male: 'echo', female: 'coral' },
  'yandex-speechkit-v3': { male: 'filipp', female: 'alena' },
  'inworld-tts-2-flash': { male: 'Alex', female: 'Elena' },
  'elevenlabs-v4-turbo': { male: 'pNInz6obpgDQGcFmaJgB', female: '21m00Tcm4TlvDq8ikWAM' },
  'local-qwen3-tts-voicedesign': { male: 'prime_warm_male', female: 'akira_crisp_female' },
  'local-voxcpm2': { male: 'studio_male', female: 'studio_female' },
  'local-qwen3-tts-1.7b': { male: 'Ryan', female: 'Serena' },
  'local-qwen3-tts-0.6b': { male: 'Ryan', female: 'Serena' },
  'local-silero-v5': { male: 'aidar', female: 'xenia' },
  'browser-webspeech': { male: 'Yuri', female: 'Milena', enMale: 'Daniel', enFemale: 'Samantha' },
});

function detectVoiceGender(voice) {
  const v = String(voice ?? '').trim().toLowerCase();
  if (!v) return null;
  if (MALE_VOICES.has(v) || /\bmale\b|baritone|yuri|aidar|filipp|ryan/i.test(v)) return 'male';
  if (FEMALE_VOICES.has(v) || /\bfemale\b|milena|xenia|alena|kore|coral|serena|samantha/i.test(v)) return 'female';
  return null;
}

/**
 * Resolve/validate a voice ID for `targetEngineId`, preserving gender/persona affinity
 * across fallbacks and preventing incompatible cross-engine voice IDs from silently causing
 * HTTP 400 or random wrong voices.
 */
export function resolveVoiceForEngine(requestedVoice, targetEngineId, { language = 'ru' } = {}) {
  const meta = getTtsEngineMeta(targetEngineId);
  if (!meta) return { voice: requestedVoice || 'default', mappedFrom: null };

  const clean = typeof requestedVoice === 'string' ? requestedVoice.trim() : '';
  if (!clean) {
    return { voice: meta.defaultVoice, mappedFrom: null };
  }

  if (meta.location === 'browser' && !ALL_CATALOG_PRESET_VOICES.has(clean.toLowerCase())) {
    return { voice: clean.slice(0,120), mappedFrom: null };
  }

  // Exact (case-insensitive) match in target engine catalog voices
  const exact = (meta.voices ?? []).find(v => v.toLowerCase() === clean.toLowerCase());
  if (exact) {
    return { voice: exact, mappedFrom: null };
  }

  // Preserve custom voice IDs (UUIDs / reference_ids) on engines supporting custom IDs,
  // unless the ID clearly belongs to a different catalog engine's preset!
  if (CUSTOM_ID_ENGINES.has(meta.id) && !ALL_CATALOG_PRESET_VOICES.has(clean.toLowerCase())) {
    return { voice: clean, mappedFrom: null };
  }

  // Map by gender/persona affinity to avoid silent wrong-gender voice switch on fallback
  const gender = detectVoiceGender(clean);
  const map = ENGINE_GENDER_VOICE[meta.id];
  if (map && gender) {
    const isEn = String(language ?? '').toLowerCase().startsWith('en');
    const picked = (isEn && map[gender === 'male' ? 'enMale' : 'enFemale']) || map[gender];
    if (picked) {
      return { voice: picked, mappedFrom: clean };
    }
  }

  return { voice: meta.defaultVoice, mappedFrom: clean !== meta.defaultVoice ? clean : null };
}

export class TtsRouter {
  /**
   * @param {{
   *   ctx?: object,
   *   credentials?: object,
   *   vaultBroker?: object,
   *   redactor?: object,
   *   env?: object,
   *   fetchImpl?: Function,
   *   webSocketImpl?: typeof WebSocket,
   *   ramGuard?: RamGuard,
   *   geminiProvider?: GeminiTtsProvider,
   *   cloudProvider?: CloudTtsProvider,
   *   localProvider?: LocalMlxTtsProvider,
   *   firstAudioTimeoutMs?: number,
   *   defaultEngineId?: string,
   *   defaultVoice?: string | null,
   *   defaultStyle?: string | null,
   *   defaultSpeed?: number
   * }} [options]
   */
  constructor({
    ctx = null,
    credentials = null,
    vaultBroker = null,
    redactor = null,
    env = process.env,
    fetchImpl = null,
    webSocketImpl,
    onRealtimeTiming, onRealtimeReady,
    ramGuard = null,
    geminiProvider = null,
    cloudProvider = null,
    localProvider = null,
    defaultEngineId = 'browser-webspeech',
    defaultVoice = null,
    defaultStyle = null,
    defaultSpeed = 1.0,
    firstAudioTimeoutMs = 6_000,
    ttsPythonPath = null,
  } = {}) {
    this.ctx = ctx;
    this.credentials = credentials;
    this.vaultBroker = vaultBroker;
    this.redactor = redactor;
    this.env = env;
    this.firstAudioTimeoutMs = firstAudioTimeoutMs;
    // Optional in-process, numeric diagnostics for the owner's QA.
    this.onRealtimeTiming = onRealtimeTiming;
    this.onRealtimeReady = onRealtimeReady;
    this.ramGuard = ramGuard ?? new RamGuard({ fetchImpl });

    const credDeps = { ctx, credentials, vaultBroker, redactor, env, fetchImpl };
    this.geminiProvider = geminiProvider ?? new GeminiTtsProvider(credDeps);
    this.cloudProvider = cloudProvider ?? new CloudTtsProvider({ ...credDeps, webSocketImpl });
    this.localProvider = localProvider ?? new LocalMlxTtsProvider({
      ramGuard: this.ramGuard,
      fetchImpl,
      ...(ttsPythonPath ? { pythonPath: ttsPythonPath } : {}),
    });

    this.activeEngineId = getTtsEngineMeta(defaultEngineId) ? defaultEngineId : 'browser-webspeech';
    const initMeta = getTtsEngineMeta(this.activeEngineId);
    const initVoice = resolveVoiceForEngine(defaultVoice, this.activeEngineId);
    this.activeVoice = defaultVoice ? initVoice.voice : (initMeta?.defaultVoice ?? null);
    this.activeStyle = defaultStyle;
    this.activeSpeed = Math.max(0.5, Math.min(initMeta.maxSpeed ?? 2, Number.isFinite(defaultSpeed) ? defaultSpeed : 1.0));

    // Separate user-preferred engine/voice from transient runtime fallbacks so Call #2 restores preference cleanly!
    this._preferredEngineId = this.activeEngineId;
    this._preferredVoice = this.activeVoice;
    this._preferredStyle = this.activeStyle;
    this._preferredSpeed = this.activeSpeed;

    this._yandexCoalescers = new Map(); // turnKey -> YandexClauseCoalescer
    this._callSpeech = new Map(); // callId -> { language, selected }, replaced on explicit switch
    this._cooldownUntilByEngine = new Map(); // engineId -> epochMs (e.g. 5m cooldown after HTTP 429)
    this._callStickyFallback = new Map(); // callId -> { requestedEngineId, fallbackEngineId, fallbackVoice, fallbackReason, voiceMappedFrom }
    this._lastRuntimeMeta = {
      configuredEngineId: this.activeEngineId,
      preferredEngineId: this._preferredEngineId,
      actualEngineId: this.activeEngineId,
      voice: this.activeVoice,
      voiceMappedFrom: null,
      fallbackFrom: null,
      fallbackReason: null,
      updatedAt: null,
    };
  }

  /** Apply live integration changes (local TTS python path requires runtime reload). */
  configure({ pythonPath } = {}) {
    if (pythonPath !== undefined && this.localProvider?.runtimeManager) {
      const next = String(pythonPath || '').trim() || null;
      const rm = this.localProvider.runtimeManager;
      if (rm.configuredPythonPath !== next) {
        rm.configuredPythonPath = next;
        rm.unload?.().catch?.(() => {});
      }
    }
  }

  // Per-call mutable configuration. Providers manage expensive shared resources.
  forCall() {
    const scoped = new TtsRouter({
      ctx: this.ctx, credentials: this.credentials, vaultBroker: this.vaultBroker,
      redactor: this.redactor, env: this.env, ramGuard: this.ramGuard,
      geminiProvider: this.geminiProvider, localProvider: this.localProvider,
      cloudProvider: this.cloudProvider, defaultEngineId: this._preferredEngineId,
      defaultVoice: this._preferredVoice, defaultStyle: this._preferredStyle,
      defaultSpeed: this._preferredSpeed,
      firstAudioTimeoutMs: this.firstAudioTimeoutMs,
      onRealtimeTiming: this.onRealtimeTiming, onRealtimeReady: this.onRealtimeReady,
    });
    // No implicit transfer to another cloud account. Only on-device alternatives.
    scoped.callFallbacks = CALL_FALLBACKS;
    scoped.localOnly = this.localOnly;
    scoped.failedEngines = new Set();
    scoped._cooldownUntilByEngine = this._cooldownUntilByEngine;
    return scoped;
  }

  getPreferredConfig() {
    const meta = getTtsEngineMeta(this._preferredEngineId);
    return {
      engineId: this._preferredEngineId,
      label: meta?.label ?? this._preferredEngineId,
      location: meta?.location ?? 'browser',
      voice: this._preferredVoice ?? meta?.defaultVoice ?? 'default',
      style: this._preferredStyle,
      speed: this._preferredSpeed,
      ramMb: meta?.ramMb ?? 0,
    };
  }

  restorePreferredEngine() {
    const meta = getTtsEngineMeta(this._preferredEngineId);
    if (!meta) return this.getActiveConfig();
    this.activeEngineId = this._preferredEngineId;
    this.activeVoice = this._preferredVoice ?? meta.defaultVoice;
    this.activeStyle = this._preferredStyle;
    this.activeSpeed = this._preferredSpeed;
    return this.getActiveConfig();
  }

  setCallFallback(callId, { requestedEngineId, fallbackEngineId, voice = null, fallbackReason = null, language = 'ru' } = {}) {
    if (!callId || !fallbackEngineId || this.hasVoiceOutput(callId)) return null;
    const meta = getTtsEngineMeta(fallbackEngineId);
    if (!meta || ((this.localOnly || this.callFallbacks) && meta.location === 'cloud')) return null;
    const resolved = resolveVoiceForEngine(voice ?? this.activeVoice, meta.id, { language });
    const entry = {
      requestedEngineId: requestedEngineId || this.activeEngineId,
      fallbackEngineId: meta.id,
      fallbackVoice: resolved.voice,
      fallbackReason: fallbackReason || 'runtime_fallback',
      voiceMappedFrom: resolved.mappedFrom,
      updatedAt: new Date().toISOString(),
    };
    this._callStickyFallback.set(callId, entry);
    this._lastRuntimeMeta = {
      configuredEngineId: entry.requestedEngineId,
      requestedEngineId: entry.requestedEngineId,
      preferredEngineId: this._preferredEngineId,
      actualEngineId: meta.id,
      voice: resolved.voice,
      voiceMappedFrom: resolved.mappedFrom,
      fallbackFrom: entry.requestedEngineId !== meta.id ? entry.requestedEngineId : null,
      fallbackReason: entry.fallbackReason,
      updatedAt: entry.updatedAt,
    };
    return entry;
  }

  getCallFallback(callId) {
    if (!callId) return null;
    const entry = this._callStickyFallback.get(callId);
    return entry ? { ...entry } : null;
  }

  getLastRuntimeMeta() {
    return { ...this._lastRuntimeMeta };
  }

  hasVoiceOutput(callId) {
    return Boolean(this._callSpeech.get(callId)?.selected);
  }

  get localOnly() {
    return this._localOnly ?? false;
  }

  set localOnly(value) {
    this._localOnly = Boolean(value);
    if (this._localOnly) {
      this._cloudRequests?.abort(new Error('Cloud speech disabled'));
      this._cloudRequests = null;
    }
  }

  async resolveBestAvailableEngine(preferredEngineId = null, { sttModelId = 'gigaam-dev', activeSttRamMb = null, language } = {}) {
    const ordered = [];
    // Only the optional, explicitly installed Russian pack participates in
    // automatic selection. Never download weights or change voice mid-call.
    if (preferredEngineId === 'auto' && language === 'ru') {
      try {
        const status = await this.localProvider.runtimeManager?.health?.('local-silero-v5');
        if (status?.ready && status.offlineRussianPack) ordered.push('local-silero-v5');
      } catch { /* use the existing on-device candidates */ }
    }
    if (preferredEngineId && preferredEngineId !== 'auto' && getTtsEngineMeta(preferredEngineId)) {
      ordered.push(preferredEngineId);
    }
    const candidates = preferredEngineId === 'auto' ? CALL_FALLBACKS : (this.callFallbacks ?? FALLBACK_CHAIN);
    for (const id of candidates) {
      if (!ordered.includes(id)) ordered.push(id);
    }
    const nowMs = Date.now();
    for (const candidateId of ordered) {
      const cooldownUntil = this._cooldownUntilByEngine.get(candidateId) ?? 0;
      if (cooldownUntil > nowMs) continue;
      const meta = getTtsEngineMeta(candidateId);
      if (!meta || (this.localOnly && meta.location === 'cloud')) continue;
      if (meta.location === 'browser') return meta.id;
      if (meta.location === 'local') {
        const avail = await this.localProvider.isAvailable(meta.id).catch(() => false);
        if (!avail) continue;
        const ram = await this.ramGuard.check({ ttsEngineId: meta.id, sttModelId, activeSttRamMb });
        if (ram.allowed) return meta.id;
      } else if (meta.location === 'cloud') {
        const ok = meta.provider === 'gemini'
          ? await this.geminiProvider.isAvailable(meta.id)
          : await this.cloudProvider.isAvailable(meta.id);
        if (ok) return meta.id;
      }
    }
    return 'browser-webspeech';
  }

  /**
   * Mid-call hot-swap: updates active TTS engine/voice/style immediately; next clause switches seamlessly.
   * Preserves existing valid voice on same-engine updates and NEVER corrupts `_preferredEngineId` on fallback!
   */
  setEngine(engineId, {
    voice = undefined,
    style = undefined,
    speed = undefined,
    fallbackFrom = null,
    fallbackReason = null,
    callId = null,
    language = 'ru',
  } = {}) {
    const meta = getTtsEngineMeta(engineId);
    if (!meta) {
      throw Object.assign(new Error(`Unknown TTS engine: ${engineId}`), { code: 'TTS_UNKNOWN_ENGINE' });
    }
    const prevEngineId = this.activeEngineId;
    const prevVoice = this.activeVoice;
    if (fallbackFrom && this.hasVoiceOutput(callId)) return this.getActiveConfig();
    this.activeEngineId = meta.id;

    let voiceMappedFrom = null;
    if (voice !== undefined && voice !== null) {
      const resolved = resolveVoiceForEngine(voice, meta.id, { language });
      this.activeVoice = resolved.voice;
      voiceMappedFrom = resolved.mappedFrom;
    } else if (prevEngineId === meta.id && prevVoice) {
      // Preserve existing valid voice when only updating speed/style on the same engine!
      const resolved = resolveVoiceForEngine(prevVoice, meta.id, { language });
      this.activeVoice = resolved.voice;
      voiceMappedFrom = resolved.mappedFrom;
    } else if (fallbackFrom && prevVoice) {
      // Map previous voice's persona/gender onto the fallback engine (no silent wrong gender!)
      const resolved = resolveVoiceForEngine(prevVoice, meta.id, { language });
      this.activeVoice = resolved.voice;
      voiceMappedFrom = resolved.mappedFrom;
    } else {
      this.activeVoice = meta.defaultVoice;
    }

    if (style !== undefined) this.activeStyle = style;
    else if (prevEngineId !== meta.id) this.activeStyle = null;
    this.activeSpeed = Math.max(0.5, Math.min(meta.maxSpeed ?? 2, Number.isFinite(speed) ? speed : this.activeSpeed));

    if (!fallbackFrom) {
      // Explicit user/caller selection updates preferred config and clears sticky fallbacks
      this._preferredEngineId = meta.id;
      this._preferredVoice = this.activeVoice;
      this._preferredStyle = this.activeStyle;
      this._preferredSpeed = this.activeSpeed;
      this.failedEngines?.clear();
      if (callId) {
        this.clearCallCoalescers(callId);
        this._callSpeech.set(callId, { language, selected: null, mappedVoice: Boolean(voiceMappedFrom) });
      } else {
        this._clearSpeech();
        this._callStickyFallback.clear();
        this._yandexCoalescers.clear();
      }
    } else if (callId) {
      this._callStickyFallback.set(callId, {
        requestedEngineId: fallbackFrom,
        fallbackEngineId: meta.id,
        fallbackVoice: this.activeVoice,
        fallbackReason: fallbackReason || 'runtime_fallback',
        voiceMappedFrom,
        updatedAt: new Date().toISOString(),
      });
    }

    this._lastRuntimeMeta = {
      configuredEngineId: fallbackFrom || meta.id,
      requestedEngineId: fallbackFrom || meta.id,
      preferredEngineId: this._preferredEngineId,
      actualEngineId: meta.id,
      voice: this.activeVoice,
      voiceMappedFrom,
      fallbackFrom: fallbackFrom || null,
      fallbackReason: fallbackReason || null,
      updatedAt: new Date().toISOString(),
    };
    return this.getActiveConfig();
  }

  // Only forCall() scopes with an active, configured call can prepare.
  // prewarm(), engine listing, microphone partials and background work never
  // open a Realtime socket. At most one one-shot session per scoped call.
  async prepareRealtime({ callId, turnId = null, signal, authorize } = {}) {
    const state = this._callSpeech.get(callId);
    if (!this.callFallbacks || !state || !signal || signal.aborted ||
        this.activeEngineId !== OPENAI_SPEECH_ENGINE || this.localOnly || this._callStickyFallback.has(callId) ||
        this.failedEngines.has(this.activeEngineId) || !this.cloudProvider.prepareRealtime ||
        typeof authorize !== 'function' || (this._cooldownUntilByEngine.get(this.activeEngineId) ?? 0) > Date.now() ||
        (state.selected && state.selected.engineId !== this.activeEngineId)) return false;
    // A turn may arrive during the call-start handshake. Adopt that single
    // reservation rather than racing a second WebSocket or credential lookup.
    const existing = state.preparation;
    if (existing && !existing.controller.signal.aborted && existing.warm?.active !== false &&
        (turnId === null || existing.turnId === null || existing.turnId === turnId)) {
      if (existing.turnId === null && turnId) {
        existing.turnId = turnId;
        const revoke = () => existing.controller.abort();
        signal.addEventListener('abort', revoke, { once: true });
        existing.detach = () => signal.removeEventListener('abort', revoke);
      }
      return existing.result.promise;
    }
    this.discardPreparation(callId);
    state.lifetime ??= new AbortController();
    this._cloudRequests ??= new AbortController();
    const pending = { turnId, authorize, controller: new AbortController(), result: Promise.withResolvers() };
    state.preparation = pending;
    const release = () => {
      pending.detach?.();
      if (state.preparation === pending) state.preparation = null;
      pending.result.resolve(false);
    };
    let ready = false;
    const lifetime = AbortSignal.any([signal, pending.controller.signal, state.lifetime.signal, this._cloudRequests.signal]);
    // Bound a stalled credential service separately from the socket's idle TTL.
    const timer = setTimeout(() => pending.controller.abort(), this.firstAudioTimeoutMs);
    try {
      const warm = await this.cloudProvider.prepareRealtime({
        callId, voice: state.selected?.voice ?? this.activeVoice, speed: this.activeSpeed, signal: lifetime, authorize,
      });
      if (!warm || lifetime.aborted || state.preparation !== pending) {
        warm?.close();
        return false;
      }
      clearTimeout(timer);
      pending.warm = warm;
      warm.done.then(release);
      ready = await warm.ready;
      return ready;
    } catch {
      // A preparatory failure must not change the selected voice or submit
      // any text. The normal clause request still has its own deadline.
      return false;
    } finally {
      clearTimeout(timer);
      pending.result.resolve(ready);
      if (!pending.warm?.active) release();
      try { this.onRealtimeReady?.(ready); } catch { /* diagnostics only */ }
    }
  }

  discardPreparation(callId, turnId) {
    const state = this._callSpeech.get(callId);
    const pending = state?.preparation;
    if (!pending || (turnId && pending.turnId !== turnId)) return;
    state.preparation = null;
    pending.controller.abort();
  }

  _takePreparation(callId, turnId) {
    const state = this._callSpeech.get(callId);
    const pending = state?.preparation;
    if (!pending || pending.turnId !== turnId) return;
    state.preparation = null;
    if (pending.warm?.active) return { warm: pending.warm, prepareAuthorization: pending.authorize };
    // The first clause won a race with setup. Never open a second socket later.
    pending.controller.abort();
  }

  discardTurn(callId, turnId) {
    this.discardPreparation(callId, turnId);
    this._yandexCoalescers.delete(JSON.stringify([callId, turnId]));
  }

  _clearSpeech() {
    for (const state of this._callSpeech.values()) state.lifetime?.abort();
    this._callSpeech.clear();
  }

  clearCallCoalescers(callId) {
    if (!callId) return;
    this._callStickyFallback.delete(callId);
    this._callSpeech.get(callId)?.lifetime?.abort();
    this._callSpeech.delete(callId);
    for (const [key, entry] of this._yandexCoalescers) {
      if (entry.callId === callId) this._yandexCoalescers.delete(key);
    }
    if (this._callSpeech.size === 0 && this._cloudRequests) {
      this._cloudRequests.abort(new Error('Call ended'));
      this._cloudRequests = null;
    }
  }

  getActiveConfig() {
    const meta = getTtsEngineMeta(this.activeEngineId);
    return {
      engineId: this.activeEngineId,
      label: meta?.label ?? this.activeEngineId,
      location: meta?.location ?? 'browser',
      voice: this.activeVoice ?? meta?.defaultVoice ?? 'default',
      style: this.activeStyle,
      speed: this.activeSpeed,
      ramMb: meta?.ramMb ?? 0,
    };
  }

  /**
   * Stat-only catalog enriched with `configured` booleans and `ramCheck` (NEVER leaks API keys!).
   */
  async listEngines({ sttModelId = 'gigaam-dev', activeSttRamMb = null } = {}) {
    const credDeps = {
      ctx: this.ctx,
      credentials: this.credentials,
      vaultBroker: this.vaultBroker,
      redactor: this.redactor,
      env: this.env,
    };

    const items = await Promise.all(
      TTS_CATALOG.map(async (entry) => {
        let configured = true;
        let ramCheck = null;

        if (entry.location === 'cloud') {
          configured = !this.localOnly && await isCloudEngineConfigured(entry, credDeps);
        } else if (entry.location === 'local') {
          const [avail, ram] = await Promise.all([
            this.localProvider.isAvailable(entry.id).catch(() => false),
            this.ramGuard.check({ ttsEngineId: entry.id, sttModelId, activeSttRamMb }),
          ]);
          configured = avail;
          ramCheck = {
            allowed: ram.allowed,
            projectedMb: ram.projectedMb,
            budgetMb: ram.budgetMb,
            recommendation: ram.recommendation,
            fallbackEngineId: ram.fallbackEngineId,
          };
        }

        return {
          id: entry.id,
          provider: entry.provider,
          model: entry.model ?? entry.hfRepo ?? entry.id,
          label: entry.label,
          location: entry.location,
          languages: [...entry.languages],
          ruSupport: entry.ruSupport,
          enSupport: entry.enSupport,
          codeSwitching: entry.codeSwitching,
          ttfaMs: entry.ttfaMs,
          ramMb: entry.ramMb,
          sampleRate: entry.sampleRate,
          format: entry.format,
          pricingNote: entry.pricingNote,
          voices: [...entry.voices],
          defaultVoice: entry.defaultVoice,
          ...(entry.legacy ? { legacy: true, shutdown: entry.shutdown } : {}),
          ...(entry.maxSpeed ? { maxSpeed: entry.maxSpeed } : {}),
          recommendedFor: entry.recommendedFor,
          configured: Boolean(configured),
          available: Boolean(configured && (ramCheck ? ramCheck.allowed : true)),
          ...(ramCheck ? { ramCheck } : {}),
        };
      }),
    );

    return {
      active: this.getActiveConfig(),
      localRuntime: this.localProvider.status(),
      engines: items,
    };
  }

  /**
   * Pre-warm selected engine on call start (warms local sidecar under RamGuard or checks cloud creds).
   */
  async prewarm(engineId = this.activeEngineId, { signal, sttModelId = 'gigaam-dev', activeSttRamMb = null } = {}) {
    signal?.throwIfAborted?.();
    const meta = getTtsEngineMeta(engineId);
    if (!meta) return { ready: false, engineId, reason: 'unknown_engine' };

    if (meta.location === 'browser') {
      return { ready: true, engineId: meta.id, location: 'browser' };
    }
    if (this.localOnly && meta.location === 'cloud') {
      return { ready: false, engineId: meta.id, reason: 'cloud_disabled',
        fallbackEngineId: await this._pickBestAvailableFallback(meta.id, { sttModelId, activeSttRamMb }) };
    }

    const cooldownUntil = this._cooldownUntilByEngine.get(meta.id) ?? 0;
    if (cooldownUntil > Date.now()) {
      return {
        ready: false,
        engineId: meta.id,
        location: meta.location,
        cooldownActive: true,
        error: `${meta.id} rate-limited (cooldown active)`,
        fallbackEngineId: await this._pickBestAvailableFallback(meta.id, { sttModelId, activeSttRamMb }),
      };
    }

    if (meta.location === 'cloud') {
      const configured = meta.provider === 'gemini'
        ? await this.geminiProvider.isAvailable(meta.id, { signal })
        : await this.cloudProvider.isAvailable(meta.id, { signal });
      signal?.throwIfAborted();
      return {
        ready: configured,
        engineId: meta.id,
        location: 'cloud',
        ...(configured ? {} : { fallbackEngineId: await this._pickBestAvailableFallback(meta.id, { sttModelId, activeSttRamMb }) }),
      };
    }

    // Local MLX / Silero sidecar warm-up under RamGuard
    try {
      if (this.localProvider.isAvailable && !await this.localProvider.isAvailable(meta.id)) {
        throw new Error('Local voice unavailable');
      }
      const res = await this.localProvider.prepare(meta.id, signal, {
        sttModelId, activeSttRamMb, ...(this.localOnly ? { localFilesOnly: true } : {}),
      });
      return { ready: true, engineId: meta.id, location: 'local', ...res };
    } catch (error) {
      signal?.throwIfAborted?.();
      const fallbackEngineId = error?.ramCheck?.fallbackEngineId
        ?? await this._pickBestAvailableFallback(meta.id, { sttModelId, activeSttRamMb });
      return {
        ready: false,
        engineId: meta.id,
        location: 'local',
        error: String(error?.message ?? error).slice(0, 180),
        ramCheck: error?.ramCheck ?? null,
        fallbackEngineId,
      };
    }
  }

  async _pickBestAvailableFallback(excludeId, { sttModelId = 'gigaam-dev', activeSttRamMb = null } = {}) {
    const nowMs = Date.now();
    for (const candidateId of this.callFallbacks ?? FALLBACK_CHAIN) {
      if (candidateId === excludeId) continue;
      const cooldownUntil = this._cooldownUntilByEngine.get(candidateId) ?? 0;
      if (cooldownUntil > nowMs) continue;
      const meta = getTtsEngineMeta(candidateId);
      if (!meta || (this.localOnly && meta.location === 'cloud')) continue;
      if (meta.location === 'browser') return meta.id;
      if (meta.location === 'cloud') {
        const ok = meta.provider === 'gemini'
          ? await this.geminiProvider.isAvailable(meta.id)
          : await this.cloudProvider.isAvailable(meta.id);
        if (ok) return meta.id;
      } else if (meta.location === 'local') {
        const avail = await this.localProvider.isAvailable(meta.id).catch(() => false);
        if (!avail) continue;
        const ram = await this.ramGuard.check({ ttsEngineId: meta.id, sttModelId, activeSttRamMb });
        if (ram.allowed) return meta.id;
      }
    }
    return 'browser-webspeech';
  }

  async *_synthesizeWithEngine(engineId, {
    callId, turnId, authorizeRealtime,
    text,
    voice,
    language,
    style,
    speed,
    sttModelId,
    activeSttRamMb,
    signal,
  }) {
    const meta = getTtsEngineMeta(engineId);
    if (!meta) {
      throw Object.assign(new Error(`Unknown TTS engine: ${engineId}`), { code: 'TTS_UNKNOWN_ENGINE' });
    }

    if (meta.location === 'browser') {
      yield {
        audioBase64: null,
        format: 'webspeech_directive',
        text,
        lang: language === 'en' ? 'en-US' : 'ru-RU',
        voice: voice || meta.defaultVoice,
        rate: speed,
        sampleRate: meta.sampleRate,
        channels: 1,
        chunkIndex: 0,
        durationMs: Math.max(250, Math.round(text.length * 55)),
        engineId: meta.id,
      };
      return;
    }

    if (meta.provider === 'gemini') {
      // The router owns fallback. Hidden per-clause retries would change the
      // billed model on a later sentence while reporting the original engine.
      yield* this.geminiProvider.synthesizeStream({
        text, engineId: meta.id, voice, style, signal, allowModelFallback: false,
      });
      return;
    }

    if (meta.location === 'cloud') {
      yield* this.cloudProvider.synthesizeStream({
        ...(engineId === OPENAI_SPEECH_ENGINE && this.callFallbacks ? {
          callId, ...this._takePreparation(callId, turnId), authorizeRealtime, onRealtimeTiming: this.onRealtimeTiming,
        } : {}),
        text,
        engineId: meta.id,
        voice,
        language,
        style,
        speed,
        signal,
      });
      return;
    }

    if (meta.location === 'local') {
      yield* this.localProvider.synthesizeStream({
        text,
        engineId: meta.id,
        voice,
        language,
        style,
        speed,
        sttModelId,
        activeSttRamMb,
        ...(this.localOnly ? { localFilesOnly: true } : {}),
        signal,
      });
      return;
    }
  }

  async *synthesizeClause({
    text, engineId = null, voice = null, language = 'ru', style = null, speed = null,
    callId = 'default', turnId = 'turn_0', clauseIndex = 0, charStart = 0, charEnd = 0,
    isFinal = false, sttModelId = 'gigaam-dev', activeSttRamMb = null, signal, authorizeRealtime,
  }) {
    signal?.throwIfAborted?.();
    const cleanText = String(text ?? '').trim();
    if (!cleanText) {
      if (isFinal) yield* this.finalizeTurn({ callId, turnId, signal });
      return;
    }

    const state = this._callSpeech.get(callId) ?? { language, selected: null };
    this._callSpeech.set(callId, state);
    const requestedId = state.selected?.requestedEngineId || engineId || this.activeEngineId;
    const requestedMeta = getTtsEngineMeta(requestedId) ?? getTtsEngineMeta('browser-webspeech');
    const request = {
      callId, turnId, requestedMeta, state, language, sttModelId, activeSttRamMb, authorizeRealtime,
      voice: voice ?? (requestedId === this.activeEngineId ? this.activeVoice : requestedMeta.defaultVoice),
      style: style ?? this.activeStyle,
      speed: Number.isFinite(speed) ? speed : this.activeSpeed,
      clauseIndex, charStart, charEnd,
    };

    // Dispatch the first live phrase immediately. Keep billing-aware batches
    // for the rest, only while SpeechKit is actually speaking this call.
    const actualId = state.selected?.engineId ?? this.getCallFallback(callId)?.fallbackEngineId ?? requestedMeta.id;
    const key = JSON.stringify([callId, turnId]);
    let entry = this._yandexCoalescers.get(key);
    const coalesce = actualId === 'yandex-speechkit-v3' && !this.localOnly &&
      !this.failedEngines?.has(actualId) && (!this.callFallbacks || state.lastSpokenTurn === turnId);
    if (entry || coalesce) {
      entry ??= {
        callId, request,
        coalescer: new YandexClauseCoalescer({ minChars: requestedMeta.coalesceMinChars ?? 200 }),
      };
      entry.request.charEnd = Math.max(entry.request.charEnd, charEnd);
      entry.request.clauseIndex = clauseIndex;
      const batch = entry.coalescer.push(cleanText, { isFinal: isFinal || !coalesce });
      if (!batch) {
        this._yandexCoalescers.set(key, entry);
        return;
      }
      this.discardTurn(callId, turnId);
      yield* this._streamWithFallback({ ...entry.request, text: batch, isFinal, signal });
      return;
    }
    yield* this._streamWithFallback({ ...request, text: cleanText, isFinal, signal });
  }

  async *finalizeTurn({ callId = 'default', turnId = 'turn_0', signal } = {}) {
    const entry = this._yandexCoalescers.get(JSON.stringify([callId, turnId]));
    if (!entry) return;
    this.discardTurn(callId, turnId);
    signal?.throwIfAborted?.();
    const text = entry.coalescer.flush();
    if (text) yield* this._streamWithFallback({ ...entry.request, text, isFinal: true, signal });
  }

  async *_playableAudio(meta, isFallback, request) {
    const { sttModelId, activeSttRamMb, signal } = request;
    if (isFallback && meta.location === 'cloud') {
      const provider = meta.provider === 'gemini' ? this.geminiProvider : this.cloudProvider;
      if (!await provider.isAvailable(meta.id, { signal })) throw new Error('Cloud voice unavailable');
    }
    if ((isFallback || this.callFallbacks) && meta.location === 'local') {
      if (!await this.localProvider.isAvailable(meta.id)) throw new Error('Local voice unavailable');
      signal?.throwIfAborted?.();
      // The built-in runtime checks RAM immediately before load, including
      // warm calls. Avoid a second Ollama probe on every spoken phrase.
      if (this.localProvider.runtimeManager?.ramGuard !== this.ramGuard) {
        const ram = await this.ramGuard.check({ ttsEngineId: meta.id, sttModelId, activeSttRamMb });
        if (!ram?.allowed) throw new Error('Memory budget exceeded');
      }
    }
    signal?.throwIfAborted?.();
    for await (const chunk of this._synthesizeWithEngine(meta.id, request)) {
      signal?.throwIfAborted?.();
      if (isAudioChunk(chunk, meta)) yield chunk;
    }
  }

  async *_streamWithFallback({
    state, callId, requestedMeta, text, voice, style, speed, language,
    turnId, clauseIndex, charStart, charEnd, isFinal, sttModelId, activeSttRamMb, signal, authorizeRealtime,
  }) {
    const selected = state.selected;
    const sticky = this._callStickyFallback.get(callId);
    const fallback = sticky?.requestedEngineId === requestedMeta.id ? sticky : null;
    const first = selected?.engineId ?? fallback?.fallbackEngineId ?? requestedMeta.id;
    const candidates = new Set([first]);
    if (!selected) {
      // A direct Realtime narration request never retries through another API.
      // Live calls retain the device-only policy until their first audio frame.
      const fallbacks = this.callFallbacks ?? (requestedMeta.id === 'openai-gpt-realtime-2.1-mini' ? [] : FALLBACK_CHAIN);
      for (const id of fallbacks) {
        if (fallback && id === requestedMeta.id) continue;
        candidates.add(id);
      }
    }

    const callLanguage = String(state.language).toLowerCase().startsWith('en') ? 'en' : 'ru';
    const current = () => this._callSpeech.get(callId) === state;
    let deadline = performance.now() + this.firstAudioTimeoutMs;
    let lastError;
    for (const candidateId of candidates) {
      signal?.throwIfAborted?.();
      if (!current()) return;
      if (state.selected && state.selected.engineId !== candidateId) break;
      const meta = getTtsEngineMeta(candidateId);
      if (!meta || this.failedEngines?.has(candidateId)) continue;
      const remaining = deadline - performance.now();
      if (this.callFallbacks && meta.location !== 'browser' && remaining <= 0) continue;
      const isFallback = candidateId !== requestedMeta.id;
      if (meta.location === 'cloud' &&
          (this.localOnly || (isFallback && (this.callFallbacks || requestedMeta.location !== 'cloud')))) {
        lastError ??= new Error('Cloud speech disabled');
        continue;
      }
      if ((this._cooldownUntilByEngine.get(candidateId) ?? 0) > Date.now()) {
        lastError ??= new Error('Speech provider rate-limited');
        continue;
      }

      try {
        let resolved = resolveVoiceForEngine(voice, candidateId, { language: callLanguage });
        if (selected) {
          resolved = selected;
        } else if (fallback?.fallbackEngineId === candidateId) {
          resolved = { voice: fallback.fallbackVoice, mappedFrom: fallback.voiceMappedFrom };
        } else if (isFallback && meta.location === 'browser' && !ALL_CATALOG_PRESET_VOICES.has(String(voice).toLowerCase())) {
          // A provider-private reference ID isn't an OS voice name.
          resolved = { voice: meta.defaultVoice, mappedFrom: null };
        }
        const voiceExplicit = selected?.voiceExplicit ?? Boolean(meta.location === 'browser' &&
          !isFallback && !state.mappedVoice && !resolved.mappedFrom && resolved.voice !== meta.defaultVoice);
        const start = providerSignal => this._playableAudio(meta, isFallback, {
          callId, turnId, authorizeRealtime,
          text, voice: resolved.voice, language: meta.location === 'browser' ? callLanguage : language,
          style, speed, sttModelId, activeSttRamMb, signal: providerSignal,
        });
        state.lifetime ??= new AbortController();
        const signals = [state.lifetime.signal];
        if (signal) signals.push(signal);
        if (meta.location === 'cloud') {
          this._cloudRequests ??= new AbortController();
          signals.push(this._cloudRequests.signal);
        }
        const requestSignal = AbortSignal.any(signals);
        const stream = this.callFallbacks && meta.location !== 'browser'
          ? liveAudio(start, requestSignal, Math.ceil(remaining)) : start(requestSignal);
        let emitted = false;
        for await (const chunk of stream) {
          signal?.throwIfAborted?.();
          if (!current()) return;
          const outputVoice = chunk.voice || resolved.voice;
          if ((chunk.engineId && chunk.engineId !== candidateId) ||
              (state.selected && (candidateId !== state.selected.engineId || outputVoice !== state.selected.voice))) {
            throw new Error('Speech provider changed voice during call');
          }
          // Commit before yielding. Barge-in, a broken stream or early generator
          // return must not allow the next clause to use a different speaker.
          if (!state.selected) {
            const rateLimited = (this._cooldownUntilByEngine.get(requestedMeta.id) ?? 0) > Date.now();
            const fallbackReason = !isFallback ? null : fallback?.fallbackReason ??
              (rateLimited ? 'rate_limited' : 'voice_unavailable');
            state.selected = {
              requestedEngineId: requestedMeta.id, engineId: candidateId, voice: outputVoice,
              mappedFrom: resolved.mappedFrom, voiceExplicit, fallbackReason,
            };
            if (isFallback) this._callStickyFallback.set(callId, {
              requestedEngineId: requestedMeta.id, fallbackEngineId: candidateId, fallbackVoice: outputVoice,
              fallbackReason, voiceMappedFrom: resolved.mappedFrom, updatedAt: new Date().toISOString(),
            });
          }
          emitted = true;
          state.lastSpokenTurn = turnId;
          this._lastRuntimeMeta = {
            configuredEngineId: requestedMeta.id, preferredEngineId: this._preferredEngineId,
            actualEngineId: candidateId, voice: outputVoice, voiceMappedFrom: resolved.mappedFrom,
            fallbackFrom: isFallback ? requestedMeta.id : null, fallbackReason: state.selected.fallbackReason,
            updatedAt: new Date().toISOString(),
          };
          yield {
            ...chunk, engineId: candidateId, voice: outputVoice,
            ...(resolved.mappedFrom ? { voiceMappedFrom: resolved.mappedFrom } : {}),
            ...(meta.location === 'browser' ? {
              callLanguage, voiceExplicit, localOnly: Boolean(this.localOnly || isFallback),
            } : {}),
            turnId, clauseIndex, charStart, charEnd, text, isFinal,
            ...(isFallback ? { fallbackFrom: requestedMeta.id, fallbackReason: state.selected.fallbackReason } : {}),
          };
        }
        if (emitted) return;
        throw new Error(`${candidateId} returned empty audio stream`);
      } catch (error) {
        signal?.throwIfAborted?.();
        if (!current()) return;
        if (error?.status === 429 || /429|rate limit/i.test(String(error?.message ?? ''))) {
          this._cooldownUntilByEngine.set(candidateId, Date.now() + 5 * 60_000);
        }
        if (state.selected) throw error;
        if (error?.code === 'TTS_TIMEOUT') deadline = 0;
        this.failedEngines?.add(candidateId);
        lastError = error;
      }
    }
    throw lastError ?? new Error('Voice unavailable for this call');
  }

  onCallEnded() {
    this._clearSpeech();
    this._yandexCoalescers.clear();
    this._callStickyFallback.clear();
    if (this._cloudRequests) {
      this._cloudRequests.abort(new Error('Call ended'));
      this._cloudRequests = null;
    }
    this.restorePreferredEngine();
    this.localProvider?.scheduleIdleUnload?.();
  }

  async dispose() {
    this._clearSpeech();
    this._yandexCoalescers.clear();
    this._callStickyFallback.clear();
    if (this._cloudRequests) {
      this._cloudRequests.abort(new Error('TTS router disposed'));
      this._cloudRequests = null;
    }
    await this.localProvider?.dispose?.();
  }
}

export { listTtsCatalog, getTtsEngineMeta, TTS_CATALOG };
