/** Durable per-turn accumulation from the Session log's `session/event` feed. */
import { cleanPreview, extractMessageText } from './text.js';

const MAX_RAW_TEXT = 2000;
const MAX_TRACKED = 512;

/** Subagents and side conversations must not raise desktop notifications. */
export function isQuietSession(session) {
  const origin = session?.header?.origin;
  return origin === 'subagent' || origin === 'side';
}

/**
 * Map a durable `turn/end` reason to the only notification outcome that is true.
 * User cancellation and interrupted/forked turns are intentionally silent.
 */
export function outcomeForReason(reason) {
  const kind = reason && typeof reason === 'object' ? reason.kind : undefined;
  if (kind === 'completed') return { kind: 'done', reasonKind: 'completed', errorMessage: '' };
  if (kind === 'error') {
    const message = reason?.error && typeof reason.error.message === 'string' ? reason.error.message.trim() : '';
    return { kind: 'error', reasonKind: 'error', errorMessage: message };
  }
  if (kind === 'max-tokens') return { kind: 'error', reasonKind: 'max-tokens', errorMessage: '' };
  if (kind === 'blocked') return { kind: 'error', reasonKind: 'blocked', errorMessage: '' };
  return null;
}

export class TurnTracker {
  #states = new Map();
  #maxPreview;
  #maxRaw;

  constructor({ maxPreview = 180, maxRaw = MAX_RAW_TEXT } = {}) {
    this.#maxPreview = maxPreview;
    this.#maxRaw = maxRaw;
  }

  /** Ingest one committed event. Returns a completion only for notifiable `turn/end`. */
  ingest(session, event) {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || !event || typeof event !== 'object') return null;
    const type = event.type;
    const data = event.data && typeof event.data === 'object' ? event.data : {};

    if (type === 'turn/start') {
      this.#set(sessionId, { turn: data.turn ?? null, startTime: event.time ?? null, steps: 0, rawText: '' });
      return null;
    }

    if (type === 'turn/end') {
      const state = this.#states.get(sessionId) ?? null;
      this.#states.delete(sessionId);
      const outcome = outcomeForReason(data.reason);
      if (outcome === null) return null;
      const aligned = state !== null && (state.turn === data.turn || state.turn === null || data.turn === undefined);
      const startTime = aligned && typeof state.startTime === 'number' ? state.startTime : null;
      const endTime = typeof event.time === 'number' ? event.time : null;
      const durationMs = startTime !== null && endTime !== null && endTime >= startTime ? endTime - startTime : null;
      const steps = aligned && state.steps > 0 ? state.steps : null;
      const response = aligned ? cleanPreview(state.rawText, this.#maxPreview) : '';
      return {
        sessionId,
        turn: typeof data.turn === 'number' ? data.turn : (state?.turn ?? null),
        ...outcome,
        durationMs,
        steps,
        response,
      };
    }

    if (type === 'step/start' || type === 'step/end' || type === 'assistant/message') {
      let state = this.#states.get(sessionId);
      if (state === undefined || (typeof data.turn === 'number' && state.turn !== null && state.turn !== data.turn)) {
        state = { turn: typeof data.turn === 'number' ? data.turn : null, startTime: null, steps: 0, rawText: '' };
        this.#set(sessionId, state);
      }
      if (typeof data.step === 'number' && Number.isInteger(data.step) && data.step > 0) {
        state.steps = Math.max(state.steps, data.step);
      }
      if (type === 'assistant/message') {
        const text = extractMessageText(data.message?.content);
        if (text) state.rawText = text.slice(0, this.#maxRaw);
      }
    }
    return null;
  }

  drop(sessionId) {
    this.#states.delete(sessionId);
  }

  clear() {
    this.#states.clear();
  }

  #set(sessionId, state) {
    if (!this.#states.has(sessionId) && this.#states.size >= MAX_TRACKED) {
      const oldest = this.#states.keys().next().value;
      if (oldest !== undefined) this.#states.delete(oldest);
    }
    this.#states.set(sessionId, state);
  }
}
