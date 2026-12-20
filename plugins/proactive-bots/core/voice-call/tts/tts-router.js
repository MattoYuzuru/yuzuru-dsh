/**
 * Unified Streaming TTS Router (`tts-router.js`).
 *
 * Features:
 *  - Mid-call engine hot-swap (next clause switches seamlessly without dropping the call!)
 *  - Pre-warm hook (`prewarm()`) on call start
 *  - Automatic Cloud -> Local -> `browser-webspeech` fallback when credentials or sidecar are absent
 *  - Yandex SpeechKit v3 >=200-char clause coalescer awareness
 *  - Stat-only `listEngines()` with `configured` booleans & live `RamGuard` status (ZERO key leakage!)
 *  - Clean `AbortSignal` cancellation & `dispose()`
 */

import { RamGuard } from '../ram-guard.js';
import { getTtsEngineMeta, listTtsCatalog, TTS_CATALOG } from './tts-catalog.js';
import { isCloudEngineConfigured } from './credential-resolver.js';
import { GeminiTtsProvider } from './providers/gemini-tts.js';
import { CloudTtsProvider, YandexClauseCoalescer } from './providers/cloud-tts-providers.js';
import { LocalMlxTtsProvider } from './providers/local-mlx-tts.js';

const FALLBACK_CHAIN = Object.freeze([
  'local-qwen3-tts-voicedesign',
  'local-voxcpm2',
  'openai-gpt-4o-mini-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts',
  'fish-s3-pro',
  'inworld-tts-2-flash',
  'cartesia-sonic-3.6',
  'local-silero-v5',
  'browser-webspeech',
]);

const MALE_VOICES = new Set([
  'prime_warm_male', 'calm_analyst', 'studio_male',
  'charon', 'fenrir', 'orus', 'puck',
  'echo', 'ash', 'verse',
  'filipp', 'ermil', 'zahar', 'alexander',
  'ryan', 'aiden', 'aidar', 'eugene',
  'dennis', 'alex', 'yuri', 'daniel', 'pninz6obpgdqgcfmajgb',
]);

const FEMALE_VOICES = new Set([
  'akira_crisp_female', 'studio_female',
  'kore', 'aoede', 'leda', 'zephyr',
  'coral', 'sage', 'shimmer', 'alloy',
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

  if (meta.location === 'browser' && !ALL_CATALOG_PRESET_VOICES.has(clean.toLowerCase()) && !detectVoiceGender(clean)) {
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
   *   ramGuard?: RamGuard,
   *   geminiProvider?: GeminiTtsProvider,
   *   cloudProvider?: CloudTtsProvider,
   *   localProvider?: LocalMlxTtsProvider,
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
    ramGuard = null,
    geminiProvider = null,
    cloudProvider = null,
    localProvider = null,
    defaultEngineId = 'browser-webspeech',
    defaultVoice = null,
    defaultStyle = null,
    defaultSpeed = 1.0,
    ttsPythonPath = null,
  } = {}) {
    this.ctx = ctx;
    this.credentials = credentials;
    this.vaultBroker = vaultBroker;
    this.redactor = redactor;
    this.env = env;
    this.ramGuard = ramGuard ?? new RamGuard({ fetchImpl });

    const credDeps = { ctx, credentials, vaultBroker, redactor, env, fetchImpl };
    this.geminiProvider = geminiProvider ?? new GeminiTtsProvider(credDeps);
    this.cloudProvider = cloudProvider ?? new CloudTtsProvider(credDeps);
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
    this.activeSpeed = Number.isFinite(defaultSpeed) ? defaultSpeed : 1.0;

    // Separate user-preferred engine/voice from transient runtime fallbacks so Call #2 restores preference cleanly!
    this._preferredEngineId = this.activeEngineId;
    this._preferredVoice = this.activeVoice;
    this._preferredStyle = this.activeStyle;
    this._preferredSpeed = this.activeSpeed;

    this._yandexCoalescers = new Map(); // turnKey -> YandexClauseCoalescer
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
    });
    // No implicit transfer to another cloud account. Only on-device alternatives.
    scoped.callFallbacks = ['local-qwen3-tts-0.6b', 'local-voxcpm2', 'browser-webspeech'];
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
    if (!callId || !fallbackEngineId) return null;
    const meta = getTtsEngineMeta(fallbackEngineId);
    if (!meta) return null;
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

  async resolveBestAvailableEngine(preferredEngineId = null, { sttModelId = 'gigaam-dev', activeSttRamMb = null } = {}) {
    const ordered = [];
    if (preferredEngineId && preferredEngineId !== 'auto' && getTtsEngineMeta(preferredEngineId)) {
      ordered.push(preferredEngineId);
    }
    for (const id of FALLBACK_CHAIN) {
      if (!ordered.includes(id)) ordered.push(id);
    }
    const nowMs = Date.now();
    for (const candidateId of ordered) {
      const cooldownUntil = this._cooldownUntilByEngine.get(candidateId) ?? 0;
      if (cooldownUntil > nowMs) continue;
      const meta = getTtsEngineMeta(candidateId);
      if (!meta) continue;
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
    if (speed !== undefined && Number.isFinite(speed)) {
      this.activeSpeed = Math.max(0.5, Math.min(2.0, Number(speed)));
    }

    if (!fallbackFrom) {
      // Explicit user/caller selection updates preferred config and clears sticky fallbacks
      this._preferredEngineId = meta.id;
      this._preferredVoice = this.activeVoice;
      this._preferredStyle = this.activeStyle;
      this._preferredSpeed = this.activeSpeed;
      this.failedEngines?.clear();
      if (callId) this._callStickyFallback.delete(callId);
      else this._callStickyFallback.clear();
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

  clearCallCoalescers(callId) {
    if (!callId) return;
    this._callStickyFallback.delete(callId);
    const prefix = `${callId}:`;
    for (const key of [...this._yandexCoalescers.keys()]) {
      if (key === callId || key.startsWith(prefix)) {
        this._yandexCoalescers.delete(key);
      }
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
          configured = await isCloudEngineConfigured(entry, credDeps);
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
    const meta = getTtsEngineMeta(engineId);
    if (!meta) return { ready: false, engineId, reason: 'unknown_engine' };

    if (meta.location === 'browser') {
      return { ready: true, engineId: meta.id, location: 'browser' };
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
        ? await this.geminiProvider.isAvailable(meta.id)
        : await this.cloudProvider.isAvailable(meta.id);
      return {
        ready: configured,
        engineId: meta.id,
        location: 'cloud',
        ...(configured ? {} : { fallbackEngineId: await this._pickBestAvailableFallback(meta.id, { sttModelId, activeSttRamMb }) }),
      };
    }

    // Local MLX / Silero sidecar warm-up under RamGuard
    try {
      const res = await this.localProvider.prepare(meta.id, signal, { sttModelId, activeSttRamMb });
      return { ready: true, engineId: meta.id, location: 'local', ...res };
    } catch (error) {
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
    for (const candidateId of FALLBACK_CHAIN) {
      if (candidateId === excludeId) continue;
      const cooldownUntil = this._cooldownUntilByEngine.get(candidateId) ?? 0;
      if (cooldownUntil > nowMs) continue;
      const meta = getTtsEngineMeta(candidateId);
      if (!meta) continue;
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
      yield* this.geminiProvider.synthesizeStream({ text, engineId: meta.id, voice, style, signal });
      return;
    }

    if (meta.location === 'cloud') {
      yield* this.cloudProvider.synthesizeStream({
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
        signal,
      });
      return;
    }
  }

  /**
   * Stream audio chunks for a prosodic clause with seamless fallback (Cloud -> Local -> browser-webspeech)
   * and Yandex >=200-char block coalescing keyed strictly by `${callId}:${turnId}`.
   */
  async *synthesizeClause({
    text,
    engineId = null,
    voice = null,
    language = 'ru',
    style = null,
    speed = null,
    callId = 'default',
    turnId = 'turn_0',
    clauseIndex = 0,
    charStart = 0,
    charEnd = 0,
    isFinal = false,
    sttModelId = 'gigaam-dev',
    activeSttRamMb = null,
    signal = undefined,
  }) {
    signal?.throwIfAborted?.();
    const cleanText = String(text ?? '').trim();
    if (!cleanText) return;

    const requestedId = engineId || this.activeEngineId;
    const requestedMeta = getTtsEngineMeta(requestedId) ?? getTtsEngineMeta('browser-webspeech');

    // Yandex SpeechKit v3 billing guard: coalesce short non-final clauses up to >= 200 chars
    // M3: Strictly key coalescer by `${callId}:${turnId}` and track exact charStart/charEnd/clauseIndex span!
    const coalescerKey = `${callId || 'default'}:${turnId}`;
    let effectiveText = cleanText;
    let effectiveCharStart = charStart;
    let effectiveCharEnd = charEnd;
    let effectiveClauseIndex = clauseIndex;
    if (requestedMeta.id === 'yandex-speechkit-v3') {
      let entry = this._yandexCoalescers.get(coalescerKey);
      if (!entry) {
        entry = {
          coalescer: new YandexClauseCoalescer({ minChars: requestedMeta.coalesceMinChars ?? 200 }),
          firstCharStart: charStart,
          lastCharEnd: charEnd,
          lastClauseIndex: clauseIndex,
        };
        this._yandexCoalescers.set(coalescerKey, entry);
      } else {
        entry.lastCharEnd = Math.max(entry.lastCharEnd, charEnd);
        entry.lastClauseIndex = clauseIndex;
      }
      const batch = entry.coalescer.push(cleanText, { isFinal });
      if (!batch) {
        if (isFinal) this._yandexCoalescers.delete(coalescerKey);
        return; // Held until >= 200 chars or final clause
      }
      effectiveText = batch;
      effectiveCharStart = entry.firstCharStart;
      effectiveCharEnd = entry.lastCharEnd;
      effectiveClauseIndex = entry.lastClauseIndex;
      if (isFinal) {
        this._yandexCoalescers.delete(coalescerKey);
      } else {
        // Reset span start for next buffered segment
        entry.firstCharStart = charEnd;
      }
    }

    const effectiveVoice = voice ?? (requestedId === this.activeEngineId ? this.activeVoice : requestedMeta.defaultVoice);
    const effectiveStyle = style ?? this.activeStyle;
    const effectiveSpeed = Number.isFinite(speed) ? speed : this.activeSpeed;

    yield* this._streamWithFallback({
      callId,
      requestedMeta,
      effectiveText,
      effectiveVoice,
      effectiveStyle,
      effectiveSpeed,
      language,
      turnId,
      clauseIndex: effectiveClauseIndex,
      charStart: effectiveCharStart,
      charEnd: effectiveCharEnd,
      isFinal,
      sttModelId,
      activeSttRamMb,
      signal,
    });
  }

  /**
   * Shared fallback-protected clause synthesis helper used by both `synthesizeClause` and `finalizeTurn`.
   * Locks per-call sticky fallback so clauses NEVER flip-flop voices mid-turn or mid-call,
   * maps voice persona/gender across fallback engines, and treats empty 0-chunk streams as failures.
   */
  async *_streamWithFallback({
    callId = 'default',
    requestedMeta,
    effectiveText,
    effectiveVoice,
    effectiveStyle,
    effectiveSpeed,
    language,
    turnId,
    clauseIndex,
    charStart,
    charEnd,
    isFinal,
    sttModelId,
    activeSttRamMb,
    signal,
  }) {
    const sticky = callId ? this._callStickyFallback.get(callId) : null;
    const stickyMatchesRequest = Boolean(sticky && sticky.requestedEngineId === requestedMeta.id);

    // Build ordered candidate list: if this call already locked a sticky fallback for requestedMeta,
    // stay strictly on that fallback voice for the remainder of the call (zero mid-turn flip-flopping!).
    const candidates = [];
    if (stickyMatchesRequest) {
      candidates.push(sticky.fallbackEngineId);
    } else {
      candidates.push(requestedMeta.id);
    }
    for (const fb of this.callFallbacks ?? (stickyMatchesRequest ? [] : FALLBACK_CHAIN)) {
      if (stickyMatchesRequest && fb === requestedMeta.id) continue;
      if (!candidates.includes(fb)) candidates.push(fb);
    }

    let lastError = stickyMatchesRequest ? new Error(sticky.fallbackReason || 'Sticky fallback active') : null;
    const nowMs = Date.now();
    for (let i = 0; i < candidates.length; i++) {
      const candidateId = candidates[i];
      if (this.failedEngines?.has(candidateId)) {
        lastError ??= new Error('Voice unavailable for this call');
        continue;
      }
      const meta = getTtsEngineMeta(candidateId);
      if (!meta) continue;
      signal?.throwIfAborted?.();

      const isFallback = candidateId !== requestedMeta.id;
      if (this.localOnly && meta.location === 'cloud') {
        lastError = new Error('Cloud speech disabled');
        continue;
      }

      // Skip rate-limited (HTTP 429) engines while in cooldown unless browser fallback
      const cooldownUntil = this._cooldownUntilByEngine.get(candidateId) ?? 0;
      if (cooldownUntil > nowMs && meta.location !== 'browser') {
        lastError = new Error(`${candidateId} rate-limited (cooldown active)`);
        continue;
      }

      // Quick skip unconfigured cloud providers or unavailable local providers on fallback steps
      if (isFallback && meta.location === 'cloud') {
        const ok = meta.provider === 'gemini'
          ? await this.geminiProvider.isAvailable(meta.id)
          : await this.cloudProvider.isAvailable(meta.id);
        if (!ok) continue;
      }
      if ((isFallback || this.callFallbacks) && meta.location === 'local') {
        const avail = await this.localProvider.isAvailable(meta.id).catch(() => false);
        if (!avail) { lastError ??= new Error('Local voice unavailable'); continue; }
        const ram = await this.ramGuard.check({ ttsEngineId: meta.id, sttModelId, activeSttRamMb }).catch(()=>null);
        if (!ram?.allowed) { lastError ??= new Error('Memory budget exceeded'); continue; }
      }

      const resolvedVoice = (stickyMatchesRequest && candidateId === sticky.fallbackEngineId && sticky.fallbackVoice)
        ? { voice: sticky.fallbackVoice, mappedFrom: sticky.voiceMappedFrom ?? null }
        : resolveVoiceForEngine(effectiveVoice, candidateId, { language });

      let emittedAny = false;
      try {
        for await (const chunk of this._synthesizeWithEngine(candidateId, {
          text: effectiveText,
          voice: resolvedVoice.voice,
          language,
          style: effectiveStyle,
          speed: effectiveSpeed,
          sttModelId,
          activeSttRamMb,
          signal,
        })) {
          signal?.throwIfAborted?.();
          if (this.callFallbacks && chunk.format !== 'webspeech_directive' && !chunk.audioBase64 && !chunk.pcm16Base64) continue;
          emittedAny = true;
          const fallbackReason = isFallback
            ? (this.callFallbacks ? 'voice_unavailable' : String(lastError?.message ?? sticky?.fallbackReason ?? 'Engine unavailable').slice(0, 160))
            : null;
          this._lastRuntimeMeta = {
            configuredEngineId: requestedMeta.id,
            preferredEngineId: this._preferredEngineId,
            actualEngineId: candidateId,
            voice: chunk.voice ?? resolvedVoice.voice,
            voiceMappedFrom: resolvedVoice.mappedFrom,
            fallbackFrom: isFallback ? requestedMeta.id : null,
            fallbackReason,
            updatedAt: new Date().toISOString(),
          };
          yield {
            ...chunk,
            voice: chunk.voice ?? resolvedVoice.voice,
            ...(resolvedVoice.mappedFrom ? { voiceMappedFrom: resolvedVoice.mappedFrom } : {}),
            turnId,
            clauseIndex,
            charStart,
            charEnd,
            text: effectiveText,
            isFinal,
            ...(isFallback ? {
              fallbackFrom: requestedMeta.id,
              fallbackReason,
            } : {}),
          };
        }
        if (emittedAny) {
          if (isFallback && callId && (!this.callFallbacks || this.activeEngineId === requestedMeta.id)) {
            this._callStickyFallback.set(callId, {
              requestedEngineId: requestedMeta.id, fallbackEngineId: candidateId,
              fallbackVoice: resolvedVoice.voice, fallbackReason: this._lastRuntimeMeta.fallbackReason,
              voiceMappedFrom: resolvedVoice.mappedFrom, updatedAt: new Date().toISOString(),
            });
          }
          return;
        }
        this.failedEngines?.add(candidateId);
        // Empty 0-chunk synthesis MUST fall back instead of producing silent audio!
        lastError = new Error(`${candidateId} returned empty audio stream`);
      } catch (error) {
        if (signal?.aborted) throw error;
        this.failedEngines?.add(candidateId);
        if (emittedAny) throw error; // Never replay the start of an interrupted clause.
        if (error?.status === 429 || /429|rate limit/i.test(String(error?.message ?? ''))) {
          this._cooldownUntilByEngine.set(candidateId, Date.now() + 5 * 60_000);
        }
        lastError = error;
      }
    }

    if (lastError) throw lastError;
  }

  /**
   * Flush any trailing buffered Yandex SpeechKit v3 clause text for a finished turn (`M3`),
   * preserving exact `{ charStart, charEnd, clauseIndex }` and reusing `_streamWithFallback`.
   */
  async *finalizeTurn({
    callId = 'default',
    turnId = 'turn_0',
    engineId = null,
    voice = null,
    language = 'ru',
    style = null,
    speed = null,
    sttModelId = 'gigaam-dev',
    activeSttRamMb = null,
    signal = undefined,
  } = {}) {
    const coalescerKey = `${callId || 'default'}:${turnId}`;
    const entry = this._yandexCoalescers.get(coalescerKey);
    if (!entry) return;
    this._yandexCoalescers.delete(coalescerKey);
    const coalescer = entry.coalescer ?? entry;
    const trailing = coalescer.push('', { isFinal: true });
    if (!trailing || !String(trailing).trim()) return;
    const requestedId = engineId || this.activeEngineId;
    const requestedMeta = getTtsEngineMeta(requestedId) ?? getTtsEngineMeta('browser-webspeech');
    const effectiveVoice = voice ?? (requestedId === this.activeEngineId ? this.activeVoice : requestedMeta.defaultVoice);
    const effectiveStyle = style ?? this.activeStyle;
    const effectiveSpeed = Number.isFinite(speed) ? speed : this.activeSpeed;

    yield* this._streamWithFallback({
      callId,
      requestedMeta,
      effectiveText: String(trailing).trim(),
      effectiveVoice,
      effectiveStyle,
      effectiveSpeed,
      language,
      turnId,
      clauseIndex: entry.lastClauseIndex ?? 0,
      charStart: entry.firstCharStart ?? 0,
      charEnd: entry.lastCharEnd ?? String(trailing).trim().length,
      isFinal: true,
      sttModelId,
      activeSttRamMb,
      signal,
    });
  }

  onCallEnded() {
    this._yandexCoalescers.clear();
    this._callStickyFallback.clear();
    this.restorePreferredEngine();
    this.localProvider.scheduleIdleUnload();
  }

  async dispose() {
    this._yandexCoalescers.clear();
    this._callStickyFallback.clear();
    await this.localProvider.dispose();
  }
}

export { listTtsCatalog, getTtsEngineMeta, TTS_CATALOG };
