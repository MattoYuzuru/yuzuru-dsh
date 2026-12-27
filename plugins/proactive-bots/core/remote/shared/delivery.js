// Deliberately separate from chat state. No payloads, actor identifiers,
// route names, URLs, Telegram descriptions or arbitrary error messages.
import { setTimeout as sleep } from 'node:timers/promises';
import { failure } from './bot-api.js';

const codes = new Set([
  'rate', 'timeout', 'network', 'request', 'blocked', 'conflict', 'token', 'menu', 'webhook', 'storage',
  'cancelled', 'expired', 'paused', 'speech_timeout', 'media', 'transcription', 'vision', 'budget', 'incomplete',
]);
const codeOf = error => codes.has(error?.code) ? error.code : 'unavailable';
const elapsed = start => Math.max(0, Date.now() - start);
const blocked = error => error?.code === 'rate' && error.retrySeconds > 0;
const transient = error => error?.code === 'network' || error?.code === 'timeout';

export function deliveryMonitor(notify, { clock = Date.now, delay = sleep, limitedUntil, onLimit } = {}) {
  let active, last, issue, lastPoll = 0, stopped = false, missed = 0;
  let cooldown = Number.isSafeInteger(limitedUntil) && limitedUntil <= clock() + 3600_000 ? limitedUntil : 0;
  let polling = 'starting';
  const totals = { started: 0, delivered: 0, failed: 0, retries: 0, limited: 0, pollErrors: 0, recovered: 0 };
  const wait = () => Math.max(0, cooldown - clock());
  function limit(error) {
    if (!blocked(error)) return false;
    totals.limited++;
    const until = clock() + Math.ceil(error.retrySeconds * 1000);
    if (until > cooldown) {
      cooldown = until;
      onLimit?.(until);
    }
    return true;
  }
  function event(stage, outcome, error, ms = 0, attempt = 1) {
    const row = { stage, outcome, ms, attempt };
    if (error) {
      row.code = codeOf(error);
      if (blocked(error)) row.retryMs = Math.ceil(error.retrySeconds * 1000);
      issue = { ...row };
    }
    try { notify?.({ ...row }); } catch { /* telemetry cannot block delivery */ }
  }
  function begin() {
    totals.started++;
    const start = Date.now();
    const turn = { stage: 'prepare', start, since: start };
    active = turn;
    return (stage, error) => {
      const ms = elapsed(turn.since);
      if (stage === 'delivered' || stage === 'failed') {
        totals[stage]++;
        last = { stage: turn.stage, outcome: stage, ms: elapsed(start), ...(error && { code: codeOf(error) }) };
        if (active === turn) active = null;
        event(turn.stage, stage, error, last.ms);
      } else if (stage !== turn.stage) {
        event(turn.stage, 'complete', null, ms);
        turn.stage = stage;
        turn.since = Date.now();
      }
    };
  }
  function poll(stage, error) {
    polling = stage;
    if (error) {
      missed++;
      totals.pollErrors++;
      stopped = stage === 'stopped';
      event('poll', stage, error, lastPoll ? elapsed(lastPoll) : 0, missed);
    } else if (stage === 'received') {
      if (missed) event('poll', 'resumed', null, lastPoll ? elapsed(lastPoll) : 0, missed);
      missed = 0;
      lastPoll = Date.now();
    }
  }
  function status() {
    return {
      totals: { ...totals }, waitMs: wait(), poll: { stage: polling, missed, stopped,
        ageMs: lastPoll ? elapsed(lastPoll) : null },
      ...(active && { active: { stage: active.stage, ms: elapsed(active.start), stageMs: elapsed(active.since) } }),
      ...(last && { last: { ...last } }), ...(issue && { issue: { ...issue } }),
    };
  }
  async function send(operation, { signal, messageId, mode, check }) {
    const terminal = mode === 'answer' || mode === 'finish' || mode === 'ack';
    const attempts = terminal ? 4 : mode === 'strict' || mode === 'pulse' ? 1 : 2;
    const start = Date.now();
    let uncertain = false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      signal.throwIfAborted();
      while (wait() > 0) {
        if (mode === 'strict' || mode === 'pulse' || (!terminal && wait() > 10_000)) throw failure('rate', wait() / 1000);
        await delay(wait(), undefined, { signal });
      }
      await check?.();
      signal.throwIfAborted();
      try {
        const response = await operation();
        if (!Number.isSafeInteger(response?.message_id) || response.message_id <= 0 ||
            (messageId && messageId !== response.message_id)) throw failure('network');
        if (attempt > 1) event(mode, 'recovered', null, elapsed(start), attempt);
        return response;
      } catch (error) {
        signal.throwIfAborted();
        // Telegram already holds this exact text + markup. Restore the same
        // controls even if the first edit succeeded but its HTTP reply died.
        if (messageId && error.code === 'unchanged' && mode !== 'strict') {
          if (attempt > 1) event(mode, 'recovered', null, elapsed(start), attempt);
          return { message_id: messageId };
        }
        limit(error);
        if (transient(error)) uncertain = true;
        // Never repeat sendMessage on an ambiguous response. Only exact
        // edits of a known message, or explicit rate rejections, may retry.
        const retry = attempt < attempts && ((blocked(error) && (terminal || wait() <= 10_000)) ||
          (terminal && messageId && transient(error)));
        event(mode, retry ? 'retry' : 'error', error, elapsed(start), attempt);
        if (!retry) {
          if (uncertain) throw failure('network');
          throw error;
        }
        totals.retries++;
        if (!blocked(error)) await delay([500, 1400, 3600][attempt - 1], undefined, { signal });
      }
    }
  }
  function restored(answer) {
    totals.recovered++;
    if (answer && last?.stage === 'delivery' && last.outcome === 'failed') {
      last = { stage: 'delivery', outcome: 'recovered', ms: last.ms };
    }
    event('restart', 'recovered');
  }
  return { begin, poll, status, event, wait, send, limit, restored };
}
