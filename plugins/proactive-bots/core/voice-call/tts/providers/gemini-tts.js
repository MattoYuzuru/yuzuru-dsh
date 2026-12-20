/**
 * Google Gemini Streaming TTS Adapter (`gemini-tts.js`).
 *
 * Streams raw 24 kHz mono PCM16 (`audio/l16`) base64 chunks from Google Gemini API
 * `/v1beta/interactions` (`gemini-3.8-flash-tts` & `gemini-3.8-flash-lite-tts`),
 * reusing the user's Host `GEMINI_API_KEY` / `ctx.credentials` with automatic
 * fallback between `gemini-3.8-flash-tts` and `gemini-3.8-flash-lite-tts`.
 */

import { getTtsEngineMeta } from '../tts-catalog.js';
import { resolveTtsApiKey } from '../credential-resolver.js';

const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const SAMPLE_RATE = 24000;
const BYTES_PER_SAMPLE = 2; // PCM16 mono

function estimatePcm16DurationMs(base64Chunk) {
  const bytes = Buffer.byteLength(base64Chunk, 'base64');
  return Math.max(1, Math.round((bytes / (SAMPLE_RATE * BYTES_PER_SAMPLE)) * 1000));
}

function scrubGeminiError(raw, redactor = null) {
  let s = String(raw ?? '');
  if (redactor && typeof redactor.scrubString === 'function') s = redactor.scrubString(s);
  return s
    .replace(/\b(?:Bearer|Api-Key|Token)\s+[-_A-Za-z0-9.=+/:]{8,}/gi, '[REDACTED]')
    .replace(/\b(?:AIza|sk)[-_A-Za-z0-9.]{12,}/g, '[REDACTED]')
    .slice(0, 180);
}

function throwIfGeminiSseError(evt, redactor = null) {
  if (!evt || typeof evt !== 'object') return;
  const errObj = evt.error ?? (evt.type === 'error' ? evt : null);
  if (errObj) {
    const msg = errObj?.message || (typeof errObj === 'string' ? errObj : 'Gemini TTS stream error');
    const err = new Error(`Gemini TTS stream error: ${scrubGeminiError(msg, redactor)}`);
    err.status = errObj?.code ?? errObj?.status ?? null;
    throw err;
  }
}

/**
 * Parse an SSE stream from Gemini Interactions API and yield base64 PCM16 audio payloads.
 */
async function* parseGeminiSseAudio(response, signal, redactor = null) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    // Support mocked non-streaming text/json responses in tests
    const text = await response.text();
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      const evt = JSON.parse(payload);
      throwIfGeminiSseError(evt, redactor);
      const audio = extractGeminiAudioData(evt);
      if (audio) yield audio;
    }
    return;
  }

  const decoder = new TextDecoder('utf-8');
  let carry = '';
  const onAbort = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      signal?.throwIfAborted?.();
      const { value, done } = await reader.read();
      if (done) break;
      carry += decoder.decode(value, { stream: true });
      const lines = carry.split(/\r?\n/);
      carry = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr || jsonStr === '[DONE]') continue;
        let evt;
        try {
          evt = JSON.parse(jsonStr);
        } catch {
          continue;
        }
        throwIfGeminiSseError(evt, redactor);
        const audio = extractGeminiAudioData(evt);
        if (audio) yield audio;
      }
    }

    const tail = (carry + decoder.decode()).trim();
    if (tail.startsWith('data:')) {
      const jsonStr = tail.slice(5).trim();
      if (jsonStr && jsonStr !== '[DONE]') {
        try {
          const evt = JSON.parse(jsonStr);
          throwIfGeminiSseError(evt, redactor);
          const audio = extractGeminiAudioData(evt);
          if (audio) yield audio;
        } catch (err) {
          if (err?.message?.startsWith('Gemini TTS stream error:')) throw err;
          // ignore trailing partial frame
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock?.();
  }
}

function extractGeminiAudioData(evt) {
  if (!evt || typeof evt !== 'object') return null;
  // Standard Interactions API streaming schema: event_type = "step.delta" | "content.delta"
  const delta = evt.delta ?? evt.step?.delta ?? null;
  if (delta && delta.type === 'audio' && typeof delta.data === 'string' && delta.data.length > 0) {
    return delta.data;
  }
  // Unary/completed fallback payload shape
  const outputs = evt.outputs ?? evt.interaction?.outputs ?? [];
  if (Array.isArray(outputs)) {
    for (const out of outputs) {
      if (out?.type === 'audio' && typeof out.data === 'string' && out.data.length > 0) {
        return out.data;
      }
    }
  }
  return null;
}

export class GeminiTtsProvider {
  constructor({
    ctx = null,
    credentials = null,
    vaultBroker = null,
    redactor = null,
    env = process.env,
    fetchImpl = null,
    endpoint = GEMINI_INTERACTIONS_URL,
  } = {}) {
    this.ctx = ctx;
    this.credentials = credentials;
    this.vaultBroker = vaultBroker;
    this.redactor = redactor;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.endpoint = endpoint;
  }

  async isAvailable(engineId = 'gemini-3.8-flash-tts') {
    const meta = getTtsEngineMeta(engineId) ?? getTtsEngineMeta('gemini-3.8-flash-tts');
    const key = await resolveTtsApiKey(meta, {
      ctx: this.ctx,
      credentials: this.credentials,
      vaultBroker: this.vaultBroker,
      redactor: this.redactor,
      env: this.env,
    });
    return Boolean(key);
  }

  /**
   * Stream 24 kHz mono PCM16 base64 chunks from Gemini TTS Interactions API.
   * Automatically retries once on the paired fallback model if the primary fails before emitting audio.
   */
  async *synthesizeStream({
    text,
    engineId = 'gemini-3.8-flash-tts',
    voice = null,
    style = 'natural, crisp, conversational',
    signal = undefined,
  }) {
    signal?.throwIfAborted?.();
    const cleanText = String(text ?? '').trim();
    if (!cleanText) return;

    const meta = getTtsEngineMeta(engineId) ?? getTtsEngineMeta('gemini-3.8-flash-tts');
    const apiKey = await resolveTtsApiKey(meta, {
      ctx: this.ctx,
      credentials: this.credentials,
      vaultBroker: this.vaultBroker,
      redactor: this.redactor,
      env: this.env,
    });
    if (!apiKey) {
      const err = new Error(`Gemini TTS API key is not configured for ${meta.id}`);
      err.code = 'TTS_NOT_CONFIGURED';
      throw err;
    }

    const fetcher = this.fetchImpl ?? globalThis.fetch;
    const modelsToTry = [meta.model, meta.fallbackModel].filter(Boolean);
    const chosenVoice = voice && meta.voices.includes(voice) ? voice : meta.defaultVoice;

    let lastError = null;
    for (let attempt = 0; attempt < modelsToTry.length; attempt++) {
      const model = modelsToTry[attempt];
      signal?.throwIfAborted?.();

      const body = {
        model,
        input: [{
          type: 'user_input',
          content: [{
            type: 'text',
            text: cleanText,
            ...(style ? { annotations: [{ type: 'speech_metadata', style }] } : {}),
          }],
        }],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [{ voice: chosenVoice }],
        },
        stream: true,
      };

      let emittedAny = false;
      try {
        const res = await fetcher(this.endpoint, {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal,
        });

        if (!res.ok) {
          const rawErr = await res.text().catch(() => '');
          const safeErr = scrubGeminiError(rawErr, this.redactor);
          const err = new Error(`Gemini TTS HTTP ${res.status} (${model}): ${safeErr}`);
          err.status = res.status;
          throw err;
        }

        let chunkIndex = 0;
        for await (const audioBase64 of parseGeminiSseAudio(res, signal, this.redactor)) {
          signal?.throwIfAborted?.();
          emittedAny = true;
          yield {
            audioBase64,
            format: 'pcm16',
            sampleRate: SAMPLE_RATE,
            channels: 1,
            chunkIndex: chunkIndex++,
            durationMs: estimatePcm16DurationMs(audioBase64),
            engineId: meta.id,
            model,
            voice: chosenVoice,
            fallbackUsed: attempt > 0,
          };
        }
        if (emittedAny) return;
        throw new Error(`Gemini TTS returned empty audio stream (${model})`);
      } catch (error) {
        if (signal?.aborted || emittedAny || attempt === modelsToTry.length - 1) {
          throw error;
        }
        lastError = error;
      }
    }

    if (lastError) throw lastError;
  }
}
