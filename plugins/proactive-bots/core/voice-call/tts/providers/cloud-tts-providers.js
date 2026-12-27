/**
 * Cloud Streaming TTS Provider Adapters (`cloud-tts-providers.js`).
 *
 * Implements real streaming PCM16 (24 kHz mono) adapters for:
 *  - Fish Audio (`fish-s3-pro` — UTF-8 byte telemetry)
 *  - Cartesia (`cartesia-sonic-3.6` — SSE streaming + optional word timestamps)
 *  - Inworld (`inworld-tts-2-flash` — streaming LINEAR16 JSON/SSE)
 *  - ElevenLabs (`elevenlabs-v4-turbo` — streaming PCM 24 kHz)
 *  - OpenAI (Realtime narration and the legacy Speech API)
 *  - Yandex SpeechKit v3 (`yandex-speechkit-v3` — with >=200-char block coalescer)
 *
 * Security Invariant: API keys are resolved strictly on Host via `credential-resolver.js`
 * and scrubbed through `RedactionEngine`; raw keys NEVER leave Host or reach the client.
 */

import { audioEvents } from './audio-events.js';
import { getTtsEngineMeta } from '../tts-catalog.js';
import { resolveTtsApiKey } from '../credential-resolver.js';
import { OPENAI_SPEECH_ENGINE, prepareOpenAiSpeech, streamOpenAiSpeech } from '../openai-speech.js';

const SAMPLE_RATE = 24000;
const BYTES_PER_SAMPLE = 2; // 16-bit signed LE mono

async function realtimeAllowed(check, signal) {
  if (typeof check !== 'function' || signal?.aborted) return false;
  const cancelled = Promise.withResolvers();
  const stop = () => cancelled.resolve(false);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([check(), cancelled.promise]) === true && !signal?.aborted;
  } catch {
    return false;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

function pcmDurationMs(byteLength, sampleRate = SAMPLE_RATE) {
  return Math.max(1, Math.round((byteLength / (sampleRate * BYTES_PER_SAMPLE)) * 1000));
}

/**
 * Stream raw binary HTTP PCM16 response body ensuring even-byte Int16 framing.
 */
async function* streamBinaryPcm16(response, { engineId, voice, sampleRate = SAMPLE_RATE, extraMeta = {}, signal } = {}) {
  if (/^(?:text\/|application\/(?:[\w.+-]+\+)?json)/i.test(response.headers?.get?.('content-type') ?? '')) {
    void response.body?.cancel?.().catch(() => {});
    throw new Error('Expected raw PCM audio');
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const ab = await response.arrayBuffer();
    const buf = Buffer.from(ab);
    const evenLen = buf.length - (buf.length % 2);
    if (evenLen > 0) {
      const slice = buf.subarray(0, evenLen);
      yield {
        audioBase64: slice.toString('base64'),
        format: 'pcm16',
        sampleRate,
        channels: 1,
        chunkIndex: 0,
        durationMs: pcmDurationMs(slice.length, sampleRate),
        engineId,
        voice,
        ...extraMeta,
      };
    }
    return;
  }

  let carry = Buffer.alloc(0);
  let chunkIndex = 0;
  const onAbort = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      signal?.throwIfAborted?.();
      const { value, done } = await reader.read();
      signal?.throwIfAborted?.();
      if (done) break;
      const incoming = Buffer.from(value);
      const combined = carry.length > 0 ? Buffer.concat([carry, incoming]) : incoming;
      const evenLen = combined.length - (combined.length % 2);
      if (evenLen > 0) {
        const frame = combined.subarray(0, evenLen);
        carry = combined.subarray(evenLen);
        yield {
          audioBase64: frame.toString('base64'),
          format: 'pcm16',
          sampleRate,
          channels: 1,
          chunkIndex: chunkIndex++,
          durationMs: pcmDurationMs(frame.length, sampleRate),
          engineId,
          voice,
          ...extraMeta,
        };
      } else {
        carry = combined;
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock?.();
  }
}

/**
 * Yandex SpeechKit v3 Clause Coalescer: batches short clauses up to >= 200 chars
 * before dispatching to avoid 250-character billing block waste.
 */
export class YandexClauseCoalescer {
  constructor({ minChars = 200 } = {}) {
    this.minChars = Math.max(50, Number(minChars) || 200);
    this._parts = [];
    this._len = 0;
  }

  push(text, { isFinal = false } = {}) {
    const clean = String(text ?? '').trim();
    if (clean) {
      this._parts.push(clean);
      this._len += (this._parts.length > 1 ? 1 : 0) + clean.length;
    }
    if (isFinal || this._len >= this.minChars) {
      return this.flush();
    }
    return null;
  }

  flush() {
    if (this._parts.length === 0) return null;
    const joined = this._parts.join(' ');
    this._parts = [];
    this._len = 0;
    return joined;
  }
}

/**
 * Base Cloud TTS adapter factory supporting all 6 non-Gemini cloud providers.
 */
export class CloudTtsProvider {
  constructor({
    ctx = null,
    credentials = null,
    vaultBroker = null,
    redactor = null,
    env = process.env,
    fetchImpl = null,
    webSocketImpl,
  } = {}) {
    this.ctx = ctx;
    this.credentials = credentials;
    this.vaultBroker = vaultBroker;
    this.redactor = redactor;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.webSocketImpl = webSocketImpl;
  }

  async _requireKey(engineId, signal) {
    const meta = getTtsEngineMeta(engineId);
    if (!meta || meta.location !== 'cloud') {
      const err = new Error(`Unknown cloud TTS engine: ${engineId}`);
      err.code = 'TTS_UNKNOWN_ENGINE';
      throw err;
    }
    const apiKey = await resolveTtsApiKey(meta, {
      signal,
      ctx: this.ctx,
      credentials: this.credentials,
      vaultBroker: this.vaultBroker,
      redactor: this.redactor,
      env: this.env,
    });
    if (!apiKey) {
      const err = new Error(`Cloud TTS API key not configured for ${engineId}`);
      err.code = 'TTS_NOT_CONFIGURED';
      throw err;
    }
    return { meta, apiKey };
  }

  async isAvailable(engineId, { signal } = {}) {
    const meta = getTtsEngineMeta(engineId);
    if (!meta || meta.location !== 'cloud') return false;
    const key = await resolveTtsApiKey(meta, {
      signal,
      ctx: this.ctx,
      credentials: this.credentials,
      vaultBroker: this.vaultBroker,
      redactor: this.redactor,
      env: this.env,
    });
    return Boolean(key);
  }

  async _fetchOrThrow(url, init, label) {
    const fetcher = this.fetchImpl ?? globalThis.fetch;
    const res = await fetcher(url, { ...init, redirect: 'error' });
    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      let safe = this.redactor ? this.redactor.scrubString(raw) : raw;
      safe = String(safe ?? '')
        .replace(/\b(?:Bearer|Api-Key|Basic|Token)\s+[-_A-Za-z0-9.=+/:]{8,}/gi, '[REDACTED]')
        .replace(/\b(?:sk|AIza|xi)[-_A-Za-z0-9.]{12,}/g, '[REDACTED]');
      const err = new Error(`${label} HTTP ${res.status}: ${safe.slice(0, 180)}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  // No request text, session history, prompts or audio enters preparation.
  // The provider is shared by routers, so it must never cache a connection.
  async prepareRealtime({ callId, voice, speed, signal, authorize }) {
    if (!signal || !await realtimeAllowed(authorize, signal)) return null;
    const { apiKey } = await this._requireKey(OPENAI_SPEECH_ENGINE, signal);
    if (!await realtimeAllowed(authorize, signal)) return null;
    signal.throwIfAborted();
    return prepareOpenAiSpeech({
      engineId: OPENAI_SPEECH_ENGINE, callId, apiKey, voice, speed, signal, webSocketImpl: this.webSocketImpl,
    });
  }

  async *synthesizeStream({
    text,
    engineId,
    voice = null,
    language = 'ru',
    style = null,
    speed = 1.0,
    signal = undefined,
    callId, warm, prepareAuthorization, authorizeRealtime, onRealtimeTiming,
  }) {
    signal?.throwIfAborted?.();
    const cleanText = String(text ?? '').trim();
    if (!cleanText) return;

    if (engineId === OPENAI_SPEECH_ENGINE) {
      const textReady = performance.now();
      const cancel = () => warm?.close();
      if (warm) signal?.addEventListener('abort', cancel, { once: true });
      try {
        const raw = typeof voice === 'string' ? voice.trim() : '';
        const meta = getTtsEngineMeta(engineId);
        const exact = raw && meta.voices.find(v => v.toLowerCase() === raw.toLowerCase());
        if (raw && !exact) throw Object.assign(new Error('Unsupported Realtime voice'), { code: 'TTS_INVALID_VOICE' });
        if (warm && !await warm.ready) throw new Error('Realtime preparation unavailable');
        signal?.throwIfAborted?.();
        const check = prepareAuthorization ?? authorizeRealtime;
        if ((warm || check) && !await realtimeAllowed(check, signal)) throw new Error('Cloud speech disabled');
        // Always resolve the key anew. The socket's private binding is checked
        // after configuration, including when a clause outruns the handshake.
        const { apiKey } = await this._requireKey(engineId, signal);
        signal?.throwIfAborted?.();
        yield* streamOpenAiSpeech({
          apiKey, engineId, text: cleanText, voice: exact || meta.defaultVoice, speed, signal,
          callId, warm, authorize: authorizeRealtime ?? check, webSocketImpl: this.webSocketImpl,
          textReady, onTiming: onRealtimeTiming, reasoningEffort: callId ? 'minimal' : undefined,
        });
      } finally {
        if (warm) signal?.removeEventListener('abort', cancel);
        cancel();
      }
      return;
    }

    const { meta, apiKey } = await this._requireKey(engineId, signal);
    signal?.throwIfAborted?.();
    const strictVoiceEngines = new Set(['openai-gpt-4o-mini-tts', 'yandex-speechkit-v3', 'inworld-tts-2-flash']);
    const rawVoice = typeof voice === 'string' ? voice.trim() : '';
    const exactMatch = rawVoice ? (meta.voices ?? []).find(v => v.toLowerCase() === rawVoice.toLowerCase()) : null;
    const chosenVoice = exactMatch
      || (!strictVoiceEngines.has(engineId) && rawVoice ? rawVoice : meta.defaultVoice);

    if (engineId === 'fish-s3-pro') {
      const utf8Bytes = Buffer.byteLength(cleanText, 'utf8');
      const res = await this._fetchOrThrow(
        'https://api.fish.audio/v1/tts',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
            model: meta.model,
          },
          body: JSON.stringify({
            text: cleanText,
            format: 'pcm',
            sample_rate: SAMPLE_RATE,
            ...(chosenVoice && chosenVoice !== 'default' ? { reference_id: chosenVoice } : {}),
            latency: 'balanced',
          }),
          signal,
        },
        'Fish Audio S3 Pro',
      );
      yield* streamBinaryPcm16(res, {
        engineId,
        voice: chosenVoice,
        extraMeta: { utf8Bytes },
        signal,
      });
      return;
    }

    if (engineId === 'cartesia-sonic-3.6') {
      const res = await this._fetchOrThrow(
        'https://api.cartesia.ai/tts/sse',
        {
          method: 'POST',
          headers: {
            'X-API-Key': apiKey,
            'Cartesia-Version': '2026-01-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model_id: meta.model,
            transcript: cleanText,
            voice: { mode: 'id', id: chosenVoice },
            language: language === 'auto' ? 'ru' : language,
            output_format: { container: 'raw', encoding: 'pcm_s16le', sample_rate: SAMPLE_RATE },
            add_timestamps: true,
          }),
          signal,
        },
        'Cartesia Sonic 3.6',
      );
      let chunkIndex = 0;
      for await (const evt of audioEvents(res, signal)) {
        signal?.throwIfAborted?.();
        if (evt?.error || evt?.type === 'error') {
          const msg = evt?.error?.message ?? evt?.message ?? 'Cartesia SSE error';
          throw new Error(`Cartesia Sonic 3.6 stream error: ${String(msg).slice(0, 180)}`);
        }
        const b64 = evt?.data ?? evt?.audio ?? null;
        if (typeof b64 === 'string' && b64.length > 0) {
          yield {
            audioBase64: b64,
            format: 'pcm16',
            sampleRate: SAMPLE_RATE,
            channels: 1,
            chunkIndex: chunkIndex++,
            durationMs: pcmDurationMs(Buffer.byteLength(b64, 'base64')),
            engineId,
            voice: chosenVoice,
            ...(evt.word_timestamps ? { wordTimings: evt.word_timestamps } : {}),
          };
        }
      }
      return;
    }

    if (engineId === 'inworld-tts-2-flash') {
      const authHeader = apiKey.startsWith('Basic ') || apiKey.startsWith('Bearer ')
        ? apiKey
        : `Basic ${apiKey}`;
      const res = await this._fetchOrThrow(
        'https://api.inworld.ai/tts/v1/voice:stream',
        {
          method: 'POST',
          headers: {
            authorization: authHeader,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            text: cleanText,
            voiceId: chosenVoice,
            modelId: meta.model,
            audioConfig: {
              audioEncoding: 'LINEAR16',
              sampleRateHertz: SAMPLE_RATE,
              speakingRate: speed,
            },
          }),
          signal,
        },
        'Inworld TTS-2 Flash',
      );
      let chunkIndex = 0;
      for await (const evt of audioEvents(res, signal)) {
        signal?.throwIfAborted?.();
        if (evt?.error || evt?.type === 'error') {
          const msg = evt?.error?.message ?? evt?.message ?? 'Inworld stream error';
          throw new Error(`Inworld TTS-2 Flash stream error: ${String(msg).slice(0, 180)}`);
        }
        const b64 = evt?.result?.audioContent ?? evt?.audioContent ?? evt?.data ?? null;
        if (typeof b64 === 'string' && b64.length > 0) {
          yield {
            audioBase64: b64,
            format: 'pcm16',
            sampleRate: SAMPLE_RATE,
            channels: 1,
            chunkIndex: chunkIndex++,
            durationMs: pcmDurationMs(Buffer.byteLength(b64, 'base64')),
            engineId,
            voice: chosenVoice,
          };
        }
      }
      return;
    }

    if (engineId === 'elevenlabs-v4-turbo') {
      const encodedVoice = encodeURIComponent(chosenVoice);
      const res = await this._fetchOrThrow(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodedVoice}/stream?output_format=pcm_24000`,
        {
          method: 'POST',
          headers: {
            'xi-api-key': apiKey,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            text: cleanText,
            model_id: meta.model,
            optimize_streaming_latency: 3,
          }),
          signal,
        },
        'ElevenLabs v4 Turbo',
      );
      yield* streamBinaryPcm16(res, { engineId, voice: chosenVoice, signal });
      return;
    }

    if (engineId === 'openai-gpt-4o-mini-tts') {
      const res = await this._fetchOrThrow(
        'https://api.openai.com/v1/audio/speech',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: meta.model,
            voice: chosenVoice,
            input: cleanText,
            response_format: 'pcm',
            speed,
            ...(style ? { instructions: style } : {}),
          }),
          signal,
        },
        'OpenAI gpt-4o-mini-tts',
      );
      yield* streamBinaryPcm16(res, { engineId, voice: chosenVoice, signal });
      return;
    }

    if (engineId === 'yandex-speechkit-v3') {
      const res = await this._fetchOrThrow(
        'https://tts.api.cloud.yandex.net/tts/v3/utteranceSynthesis',
        {
          method: 'POST',
          headers: {
            authorization: `Api-Key ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            text: cleanText,
            hints: [
              { voice: chosenVoice },
              { speed: Number.isFinite(speed) ? speed : 1.0 },
            ],
            outputAudioSpec: {
              rawAudio: {
                audioEncoding: 'LINEAR16_PCM',
                sampleRateHertz: SAMPLE_RATE,
              },
            },
            loudnessNormalizationType: 'LUFS',
          }),
          signal,
        },
        'Yandex SpeechKit v3',
      );
      let chunkIndex = 0;
      for await (const evt of audioEvents(res, signal)) {
        signal?.throwIfAborted?.();
        if (evt?.error || evt?.type === 'error') {
          const msg = evt?.error?.message ?? evt?.message ?? 'Yandex stream error';
          throw new Error(`Yandex SpeechKit v3 stream error: ${String(msg).slice(0, 180)}`);
        }
        const b64 = evt?.result?.audioChunk?.data ?? evt?.audioChunk?.data ?? null;
        if (typeof b64 === 'string' && b64.length > 0) {
          yield {
            audioBase64: b64,
            format: 'pcm16',
            sampleRate: SAMPLE_RATE,
            channels: 1,
            chunkIndex: chunkIndex++,
            durationMs: pcmDurationMs(Buffer.byteLength(b64, 'base64')),
            engineId,
            voice: chosenVoice,
            billingBlocks250: Math.ceil(cleanText.length / 250),
          };
        }
      }
      return;
    }

    const err = new Error(`Unsupported cloud TTS engine: ${engineId}`);
    err.code = 'TTS_UNSUPPORTED';
    throw err;
  }
}
