import { summary } from '../execution/chat-latency.js';
import { TTS_CATALOG } from './tts/tts-catalog.js';
import { STT_RAM_MB } from './ram-guard.js';

// Local UX budgets, in ms. Backend measurements use its monotonic clock.
// Client measurements *include* the pause detector. Do not add these columns.
export const VOICE_TARGETS = Object.freeze({
  recognition: 600, preparation: 1200, reply: 1800, synthesis: 700, audio: 2500,
  endpoint: 900, received: 3400, started: 3600, output: 200,
});
const WINDOW = 128;
const engines = new Set(TTS_CATALOG.map(e => e.id));
const tts = id => engines.has(id) ? id : 'other';
const stt = id => typeof id === 'string' && Object.hasOwn(STT_RAM_MB, id) ? id : 'other';
const append = (rows, entry) => {
  rows.push(entry);
  if (rows.length > WINDOW) rows.shift();
};
const timeline = (rows, key) => {
  const values = rows.map(r => r[key]).filter(Number.isFinite);
  const stats = summary(values, VOICE_TARGETS[key]);
  // One slow turn should never masquerade as an informative tail percentile.
  if (values.length < 20) stats.p95Ms = null;
  return stats;
};
const tally = (rows, key) => rows.filter(r => r[key]).length;
const duration = n => Number.isSafeInteger(n) && n >= 0 && n <= 180_000;

// The session keeps a handle for its active turn. The rolling windows keep
// ONLY numeric durations, booleans and categories from fixed allowlists.
// No call/turn ids, timestamps, voice names, messages, errors, or audio.
export class VoicePerformance {
  #turns = [];
  #changes = [];
  #epoch = 0;
  #now;
  constructor(now = () => performance.now()) { this.#now = now; }

  reset() {
    this.#epoch++;
    this.#turns.length = 0;
    this.#changes.length = 0;
  }

  decision() {
    const epoch = this.#epoch;
    return (reason, from, to) => {
      if (epoch === this.#epoch) this.changed(reason, from, to);
    };
  }

  changed(reason, from, to) {
    if (!['manual','retry','memory','policy','rate','unavailable','local','blocked'].includes(reason)) return;
    append(this.#changes, { reason, from: tts(from), to: tts(to) });
  }

  begin(modelId) {
    const row = { stt: stt(modelId) };
    const epoch = this.#epoch, start = this.#now();
    const current = () => epoch === this.#epoch;
    const elapsed = () => Math.max(0, Math.round(this.#now() - start));
    let committed = false, delivered = false;
    const commit = () => {
      if (!current() || committed) return;
      committed = true;
      append(this.#turns, row);
    };
    return {
      // Only a successful final recognition or a genuine recognition error
      // enters the window. Superseded, cancelled and speculative work does not.
      recognized: id => {
        row.stt = stt(id ?? row.stt);
        row.recognition ??= elapsed();
      },
      filtered: () => { row.filtered = true; commit(); },
      accepted: engine => { row.requested = tts(engine); commit(); },
      clause: () => {
        row.reply ??= elapsed();
        if (row.recognition != null) row.preparation = row.reply - row.recognition;
      },
      emitted: (engine, isPcm, mapped) => {
        if (!current() || !committed || row.tts || row.interrupted) return false;
        row.tts = tts(engine);
        row.mapped = mapped === true;
        if (isPcm) {
          row.audio = elapsed();
          if (row.reply != null) row.synthesis = row.audio - row.reply;
        }
        return true;
      },
      // Validate and copy only elapsed times. Clients never supply engine ids,
      // outcomes for another turn, or an absolute timestamp.
      playback: (endpoint, received, started, failed) => {
        if (!current() || !row.tts || delivered || row.interrupted || !duration(endpoint) ||
            endpoint > 5000 || !duration(received) || received < endpoint ||
            (failed !== true && (!duration(started) || started < received))) return false;
        delivered = true;
        row.endpoint = endpoint;
        if (row.audio != null) row.received = received;
        if (failed === true) row.playbackError = true;
        else {
          row.started = started;
          row.output = started - received;
        }
        return true;
      },
      mapped: () => { row.mapped = true; },
      interrupted: () => { row.interrupted = true; },
      failed: stage => {
        if (row.interrupted || !['recognition','answer','synthesis','playback'].includes(stage)) return;
        row[stage + 'Error'] = true;
        commit();
      },
      fallback: (from, to, reason) => {
        if (!current() || row.changed) return;
        row.changed = true;
        this.changed(reason === 'rate_limited' ? 'rate' : reason === 'memory' ? 'memory' :
          reason === 'local' ? 'local' : 'unavailable', from, to);
      },
    };
  }

  snapshot() {
    const rows = this.#turns;
    const timing = Object.fromEntries(Object.keys(VOICE_TARGETS).map(key => [key, timeline(rows, key)]));
    const byEngine = [];
    for (const kind of ['stt', 'tts']) {
      const pick = r => kind === 'stt' ? r.stt : r.tts ?? (r.synthesisError ? r.requested : null);
      for (const id of new Set(rows.map(pick).filter(Boolean))) {
        const group = rows.filter(r => pick(r) === id);
        byEngine.push({
          kind, id, count: group.length,
          failed: group.filter(r => kind === 'stt' ? r.recognitionError : r.synthesisError || r.playbackError).length,
          typical: timeline(group, kind === 'stt' ? 'recognition' : 'started'),
          ...(kind === 'tts' ? { synthesis: timeline(group, 'synthesis') } : {}),
        });
      }
    }
    const changes = [];
    for (const { reason, from, to } of this.#changes) {
      const prior = changes.find(c => c.reason === reason && c.from === from && c.to === to);
      if (prior) prior.count++;
      else changes.push({ reason, from, to, count: 1 });
    }
    return {
      window: WINDOW, turns: rows.length, timing, byEngine, changes,
      recognitionErrors: tally(rows, 'recognitionError'), filtered: tally(rows, 'filtered'),
      answerErrors: tally(rows, 'answerError'), synthesisErrors: tally(rows, 'synthesisError'),
      playbackErrors: tally(rows, 'playbackError'), interruptions: tally(rows, 'interrupted'),
      mapped: tally(rows, 'mapped'), sent: tally(rows, 'tts'),
      unconfirmed: rows.filter(r => r.tts && r.started == null && !r.interrupted && !r.playbackError).length,
    };
  }
}
