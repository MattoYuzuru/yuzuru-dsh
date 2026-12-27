import { CoreError, checkAbort, fail } from './errors.js';
import { validateWav } from './audio.js';

function integer(value, fallback, min, max, name) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) fail('INVALID_CONFIG', `Invalid ${name}`);
  return result;
}

/**
 * Shared single-flight transcription queue with WAV validation, bounded queue admission,
 * cancellation of queued/active work, and clean disposal.
 */
export class TranscribeQueue {
  constructor({ maxQueue = 2, maxAudioSeconds = 120, maxHints = 64 } = {}) {
    this.maxQueue = integer(maxQueue, 2, 0, 10, 'maxQueue');
    this.maxHints = integer(maxHints, 64, 1, 1000, 'maxHints');
    if (!Number.isFinite(maxAudioSeconds) || maxAudioSeconds <= 0 || maxAudioSeconds > 600) fail('INVALID_CONFIG', 'Invalid maxAudioSeconds');
    this.maxAudioSeconds = maxAudioSeconds;
    this.queue = [];
    this.active = null;
    this.disposed = false;
  }

  enqueue(input, runner, signal) {
    try {
      checkAbort(signal);
      if (this.disposed) fail('DISPOSED', 'Speech engine is disposed');
      const { audio, language = 'ru', hints = [], prompt = '', coalesceKey: rawCoalesceKey } = input ?? {};
      const coalesceKey = typeof rawCoalesceKey === 'string' && rawCoalesceKey.trim()
        ? rawCoalesceKey.trim()
        : null;
      if (coalesceKey && (coalesceKey.length > 160 || /[\r\n\x00-\x1f\x7f]/.test(coalesceKey))) {
        fail('INVALID_HINTS', 'Invalid coalesceKey');
      }
      const existingIndex = coalesceKey
        ? this.queue.findIndex(item => item.coalesceKey === coalesceKey)
        : -1;
      if (existingIndex === -1 && this.active && this.queue.length >= this.maxQueue) {
        fail('BUSY', 'Speech transcription queue is full');
      }
      if (typeof language !== 'string' || !/^(?:auto|[a-z]{2,3}(?:-[a-z]{2})?)$/.test(language)) fail('INVALID_LANGUAGE', 'Invalid language');
      if (!Array.isArray(hints) || hints.length > this.maxHints || hints.some(term => typeof term !== 'string' || !term.trim() || term.length > 120 || /[\r\n\x00-\x1f\x7f]/.test(term))
        || hints.join(', ').length > Math.max(2048, this.maxHints * 32)) fail('INVALID_HINTS', 'Hints exceed bounded plain-text limits');
      if (typeof prompt !== 'string' || prompt.length > 2048 || /[\x00-\x1f\x7f]/.test(prompt)) fail('INVALID_HINTS', 'Prompt must be bounded single-line text');
      const validated = validateWav(audio, { maxAudioSeconds: this.maxAudioSeconds });
      return new Promise((resolve, reject) => {
        const job = {
          ...input,
          ...validated,
          ...(validated.canonicalBase64 ? { audioBase64: validated.canonicalBase64 } : {}),
          language,
          hints: [...hints],
          prompt: prompt.trim(),
          coalesceKey,
          runner,
          resolve,
          reject,
          signal
        };
        job.onAbort = () => {
          const index = this.queue.indexOf(job);
          if (index !== -1) {
            this.queue.splice(index, 1);
            signal.removeEventListener('abort', job.onAbort);
            reject(new CoreError('ABORTED', 'Queued transcription cancelled'));
          }
        };
        signal?.addEventListener('abort', job.onAbort, { once: true });
        if (existingIndex !== -1) {
          const superseded = this.queue[existingIndex];
          superseded.signal?.removeEventListener('abort', superseded.onAbort);
          this.queue[existingIndex] = job;
          superseded.reject(new CoreError('SUPERSEDED', 'Coalesced by newer audio chunk'));
        } else {
          this.queue.push(job);
        }
        this.pump();
      });
    } catch (error) { return Promise.reject(error); }
  }

  pump() {
    if (this.active || !this.queue.length || this.disposed) return;
    const job = this.queue.shift();
    job.signal?.removeEventListener('abort', job.onAbort);
    const controller = new AbortController();
    const abort = () => controller.abort();
    job.signal?.addEventListener('abort', abort, { once: true });
    if (job.signal?.aborted) controller.abort();
    this.active = { controller, done: null };
    this.active.done = Promise.resolve()
      .then(() => job.runner(job, controller.signal))
      .then(job.resolve, job.reject)
      .finally(() => {
        job.signal?.removeEventListener('abort', abort);
        this.active = null;
        this.pump();
      });
  }

  async dispose() {
    this.disposed = true;
    for (const job of this.queue.splice(0)) {
      job.signal?.removeEventListener('abort', job.onAbort);
      job.reject(new CoreError('DISPOSED', 'Speech engine is disposed'));
    }
    const active = this.active;
    active?.controller.abort();
    await active?.done;
  }
}
