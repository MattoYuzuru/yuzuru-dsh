/**
 * Finite Authenticated Host HTTP Controller for Voice Call Mode (`/api/proactive-bots/call/*`).
 *
 * Registers strictly finite GET/POST routes over `ctx.connection.fetch.register`
 * (zero indefinite SSE routes so DSH Desktop update drain never blocks!).
 * All real-time streaming frames flow over `eventBus` -> `TypertRemoteService` WebSocket mux.
 */

import { speechExample, speechExamples } from './tts/examples.js';
import { getOptionalService } from '../shared/cordis-utils.js';
import { ProactiveBotsError, ValidationError } from '../shared/errors.js';

export const CALL_API_ROUTES = Object.freeze({
  START: '/api/proactive-bots/call/start',
  AUDIO_CHUNK: '/api/proactive-bots/call/audio-chunk',
  CONTROL: '/api/proactive-bots/call/control',
  ENGINES: '/api/proactive-bots/call/engines',
  STATE: '/api/proactive-bots/call/state',
});

const NO_STORE = { 'cache-control': 'no-store' };

function jsonOk(payload, status = 200) {
  return Response.json({ ok: true, ...payload }, { status, headers: NO_STORE });
}

function jsonError(error, redactor = null) {
  if (error instanceof ProactiveBotsError) {
    const payload = error.toJSON();
    if (redactor) payload.message = redactor.scrubString(payload.message);
    return Response.json({ ok: false, error: payload }, { status: error.status, headers: NO_STORE });
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  const safeMessage = redactor ? redactor.scrubString(rawMessage) : rawMessage;
  return Response.json(
    {
      ok: false,
      error: {
        code: 'proactive_bots/call_internal',
        message: safeMessage,
        details: {},
      },
    },
    { status: 500, headers: NO_STORE },
  );
}

const MAX_CALL_BODY_BYTES = 8 * 1024 * 1024;

async function readJsonBody(request) {
  const declaredLength = Number(request.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_CALL_BODY_BYTES) {
    throw new ProactiveBotsError(`Request body exceeds ${MAX_CALL_BODY_BYTES} bytes`, {
      code: 'proactive_bots/body_too_large',
      status: 413,
    });
  }
  let raw;
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.byteLength;
        if (total > MAX_CALL_BODY_BYTES) {
          try { await reader.cancel(); } catch {}
          throw new ProactiveBotsError(`Request body exceeds ${MAX_CALL_BODY_BYTES} bytes`, {
            code: 'proactive_bots/body_too_large',
            status: 413,
          });
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    raw = Buffer.concat(chunks).toString('utf8');
  } else {
    raw = await request.text();
    if (Buffer.byteLength(raw, 'utf8') > MAX_CALL_BODY_BYTES) {
      throw new ProactiveBotsError(`Request body exceeds ${MAX_CALL_BODY_BYTES} bytes`, {
        code: 'proactive_bots/body_too_large',
        status: 413,
      });
    }
  }
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ValidationError('Request body must be a JSON object');
    }
    return parsed;
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new ValidationError('Request body must be valid JSON');
  }
}

export class CallHttpController {
  /**
   * @param {import('./call-session-manager.js').CallSessionManager} callManager
   * @param {{ redactor?: object | null }} [options]
   */
  constructor(callManager, { redactor = null } = {}) {
    this.callManager = callManager;
    this.redactor = redactor ?? callManager?.redactor ?? null;
  }

  register(ctx) {
    const fetchRegistry = getOptionalService(ctx, 'connection')?.fetch;
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') {
      return () => {};
    }

    const routes = [
      { path: CALL_API_ROUTES.START, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handleStart(req) },
      { path: CALL_API_ROUTES.AUDIO_CHUNK, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handleAudioChunk(req) },
      { path: CALL_API_ROUTES.CONTROL, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handleControl(req) },
      { path: CALL_API_ROUTES.ENGINES, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleEngines(req) },
      { path: CALL_API_ROUTES.STATE, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleState(req) },
    ];

    const disposers = [];
    const release = () => {
      while (disposers.length) {
        try { disposers.pop()?.(); } catch {}
      }
    };
    try {
      for (const route of routes) disposers.push(fetchRegistry.register(route));
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  async handleStart(request) {
    try {
      const body = await readJsonBody(request);
      const call = await this.callManager.startCall({
        botId: body.botId,
        sessionId: body.sessionId,
        requestId: typeof body.requestId === 'string' ? body.requestId.slice(0, 100) : null,
        clientLease: body.clientLease,
        projectId: body.projectId,
        language: body.language,
        ttsEngineId: body.ttsEngineId,
        voice: body.voice,
        style: body.style,
        speed: body.speed,
        fastBrain: body.fastBrain,
        deepBrain: body.deepBrain,
        autoDeep: body.autoDeep,
        sttModelId: body.sttModelId,
      });
      return jsonOk({ call }, 201);
    } catch (error) {
      return jsonError(error, this.redactor);
    }
  }

  async handleAudioChunk(request) {
    try {
      const body = await readJsonBody(request);
      if (!body.callId || typeof body.callId !== 'string') {
        throw new ValidationError('callId is required');
      }
      if ('reviewedExcerpt' in body || 'shareId' in body) {
        throw new ValidationError('Use share_context for a reviewed window excerpt');
      }
      const result = await this.callManager.handleAudioChunk({
        callId: body.callId,
        turnId: body.turnId,
        seq: body.seq,
        isPartial: Boolean(body.isPartial),
        pushToTalk: body.pushToTalk === true,
        audioBase64: body.audioBase64 ?? body.audio,
        text: body.text,
        language: body.language,
        previousText: body.previousText,
        modelId: body.modelId,
        silentMs: body.silentMs,
      });
      // Strip non-serializable internal promise before JSON response
      const { deepPromise: _omit, ...serializable } = result;
      return jsonOk(serializable);
    } catch (error) {
      return jsonError(error, this.redactor);
    }
  }

  async handleControl(request) {
    try {
      const body = await readJsonBody(request);
      if (!body.callId || typeof body.callId !== 'string') {
        throw new ValidationError('callId is required');
      }
      if (!body.action || typeof body.action !== 'string') {
        throw new ValidationError('control action is required');
      }
      const result = await this.callManager.handleControl(body);
      return jsonOk(result);
    } catch (error) {
      return jsonError(error, this.redactor);
    }
  }

  async handleEngines(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      if (url.searchParams.has('sample')) return jsonOk(await speechExample(url.searchParams.get('sample')));
      if (url.searchParams.get('list') === 'samples') return jsonOk({ examples: await speechExamples() });
      const sttModelId = url.searchParams.get('sttModelId') || '';
      const catalog = await this.callManager.getEngines({ sttModelId });
      return jsonOk(catalog);
    } catch (error) {
      return jsonError(error, this.redactor);
    }
  }

  async handleState(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      const callId = url.searchParams.get('callId');
      const state = this.callManager.getState(callId || null);
      return jsonOk(callId ? { call: state } : state);
    } catch (error) {
      return jsonError(error, this.redactor);
    }
  }
}
