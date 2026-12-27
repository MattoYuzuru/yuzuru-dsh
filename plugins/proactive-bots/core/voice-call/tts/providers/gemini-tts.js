/**
 * Google Gemini Streaming TTS Adapter (`gemini-tts.js`).
 *
 * Streams raw 24 kHz mono PCM16 (`audio/l16`) base64 chunks from Google Gemini API
 * `/v1beta/interactions` (`gemini-3.8-flash-tts` & `gemini-3.8-flash-lite-tts`),
 * reusing the user's Host `GEMINI_API_KEY` / `ctx.credentials` with automatic
 * fallback between `gemini-3.8-flash-tts` and `gemini-3.8-flash-lite-tts`.
 */

import { audioEvents } from './audio-events.js';
import { getTtsEngineMeta } from '../tts-catalog.js';
import { resolveTtsApiKey } from '../credential-resolver.js';

const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const SAMPLE_RATE = 24000;
const BYTES_PER_SAMPLE = 2; // PCM16 mono

function estimatePcm16DurationMs(base64Chunk) {
  const bytes = Buffer.byteLength(base64Chunk, 'base64');
  return Math.max(1, Math.round((bytes / (SAMPLE_RATE * BYTES_PER_SAMPLE)) * 1000));
}

// Provider errors can quote spoken text. Keep only a valid numeric status.
class GeminiSpeechError extends Error {
  constructor(status) {
    const http = Number.isInteger(status) && status >= 400 && status < 600 ? status : null;
    super(http ? 'Gemini TTS HTTP ' + http : 'Gemini TTS stream failed');
    this.status = http;
    this.code = 'TTS_GEMINI_ERROR';
  }
}

function throwIfGeminiSseError(evt) {
  const err = evt?.error ?? (evt?.type === 'error' ? evt : null);
  if (err) throw new GeminiSpeechError(err.code ?? err.status);
}

/**
 * Parse an SSE stream from Gemini Interactions API and yield base64 PCM16 audio payloads.
 */
async function* parseGeminiSseAudio(response, signal) {
  let receivedDelta = false;
  for await (const event of audioEvents(response, signal)) {
    throwIfGeminiSseError(event);
    const delta = event?.delta ?? event?.step?.delta;
    if (delta?.type === 'audio' && typeof delta.data === 'string' && delta.data) {
      receivedDelta = true;
      yield delta.data;
    } else if (!receivedDelta) {
      // The completed interaction can repeat all audio already streamed.
      const outputs = event?.outputs ?? event?.interaction?.outputs;
      if (!Array.isArray(outputs)) continue;
      for (const output of outputs) {
        if (output?.type === 'audio' && typeof output.data === 'string' && output.data) yield output.data;
      }
    }
  }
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

  async isAvailable(engineId = 'gemini-3.8-flash-tts', { signal } = {}) {
    const meta = getTtsEngineMeta(engineId) ?? getTtsEngineMeta('gemini-3.8-flash-tts');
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

  /**
   * Stream 24 kHz mono PCM16 base64 chunks from Gemini TTS Interactions API.
   * Automatically retries once on the paired fallback model if the primary fails before emitting audio.
   */
  async *synthesizeStream({
    text,
    engineId = 'gemini-3.8-flash-tts',
    voice = null,
    style = undefined,
    allowModelFallback = true,
    signal = undefined,
  }) {
    signal?.throwIfAborted?.();
    const cleanText = String(text ?? '').trim();
    if (!cleanText) return;

    const meta = getTtsEngineMeta(engineId) ?? getTtsEngineMeta('gemini-3.8-flash-tts');
    const apiKey = await resolveTtsApiKey(meta, {
      signal,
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
    const modelsToTry = [meta.model, allowModelFallback && meta.fallbackModel].filter(Boolean);
    const chosenVoice = voice && meta.voices.includes(voice) ? voice : meta.defaultVoice;

    // Tested on short Russian utterances. Scope the cue to the measured
    // voice/language and let the owner override it, including with ''.
    const russianKore = chosenVoice === 'Kore' && /[а-яё]/i.test(cleanText);
    const cue = style ?? (russianKore
      ? 'One adult female speaker throughout. Native Russian, steady conversational tone and pace. Read the text exactly as given.'
      : 'natural, crisp, conversational');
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
            ...(cue ? { annotations: [{ type: 'speech_metadata', style: cue }] } : {}),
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
          redirect: 'error',
          headers: {
            'x-goog-api-key': apiKey,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal,
        });

        if (!res.ok) {
          try { await res.body?.cancel?.(); } catch {}
          throw new GeminiSpeechError(res.status);
        }

        let chunkIndex = 0;
        for await (const audioBase64 of parseGeminiSseAudio(res, signal)) {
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
        signal?.throwIfAborted?.();
        lastError = error instanceof GeminiSpeechError ? error : new GeminiSpeechError(null);
        if (emittedAny || attempt === modelsToTry.length - 1) throw lastError;
      }
    }

    if (lastError) throw lastError;
  }
}
