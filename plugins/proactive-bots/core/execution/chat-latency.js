// Local targets, not provider guarantees. Measure Dots dispatch through publication.
// No prompt, user, bot, auth, or message identifiers enter the rolling window.
export const CHAT_TARGETS = Object.freeze({ feedback: 1500, direct: 4000, worker: 45000 });
const WINDOW = 128;

export function summary(samples, targetMs) {
  const values = samples.filter(Number.isFinite).sort((a, b) => a - b);
  const quantile = q => values.length ? values[Math.ceil(q * values.length) - 1] : null;
  return {
    count: values.length,
    p50Ms: quantile(.5),
    p95Ms: quantile(.95),
    withinTarget: values.filter(ms => ms <= targetMs).length,
    targetMs,
  };
}

export class ChatLatency {
  #samples = [];

  record(kind, elapsed, firstFeedback, timedOut = false) {
    if (!Number.isFinite(elapsed) || elapsed < 0) return;
    this.#samples.push({ kind, elapsed, firstFeedback: firstFeedback ?? elapsed, timedOut });
    if (this.#samples.length > WINDOW) this.#samples.shift();
  }

  reset() { this.#samples.length = 0; }

  snapshot() {
    const samples = this.#samples;
    const durations = kind => samples.filter(s => s.kind === kind).map(s => s.elapsed);
    return {
      feedback: summary(samples.map(s => s.firstFeedback), CHAT_TARGETS.feedback),
      direct: summary(durations('direct'), CHAT_TARGETS.direct),
      worker: summary(durations('worker'), CHAT_TARGETS.worker),
      failed: durations('failed').length,
      timedOut: samples.filter(s => s.timedOut).length,
    };
  }
}
