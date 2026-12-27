import { readUsage } from '../features/performance.js';
import { NativeBudgetExceededError } from './native-budget.js';
import { classifyBillingTier } from './cash-guard.js';
import { estimateStepUsd } from './model-router.js';

const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9;
const positive = n => Number.isFinite(n) && n > 0 ? n : 0;

function lastUsage(data) {
  if (!Array.isArray(data?.stream)) return;
  return data.stream.findLast(record => record?.type === 'chunk' && record.chunk?.type === 'usage')?.chunk.usage;
}

// DSH's spawn receipt contains output and stopReason, not the cost of the
// requests that led to that output. Subscribe before admission and keep only
// numbers for this exact child. The parent and siblings share a Cordis scope.
export function observeNativeUsage(ctx, childId, route, attempt, budget) {
  const paid = (route.billingTier || classifyBillingTier(route.provider)) === 'cash_api';
  const reserved = paid ? positive(attempt?.reservedUsd) : 0;
  const disposers = [];
  let closed = false, blocked = false, lastSeq = -1;
  let input = 0, output = 0, read = null, write = 0, usd = 0;
  let incomplete = false, pending, reported = false;
  let receipt, usage;

  function sample(raw) {
    const { input, output, cached, write } = readUsage(raw);
    const valid = count(raw?.inputTokens ?? raw?.input) && count(raw?.outputTokens ?? raw?.output)
      && input + output > 0 && (raw.totalTokens === undefined || raw.totalTokens === input + output)
      && (raw.cacheReadTokens === undefined || count(raw.cacheReadTokens))
      && (raw.cacheWriteTokens === undefined || count(raw.cacheWriteTokens));
    // Price each request separately. Summing context sizes first can cross
    // a tariff threshold that no individual request reached.
    const usd = paid ? positive(raw?.costUsd) || estimateStepUsd(route, input, output, null, cached) : 0;
    return { input, output, cached, write, usd, incomplete: !valid };
  }

  function publish() {
    const tokensIn = input + (pending?.input ?? 0);
    const tokensOut = output + (pending?.output ?? 0);
    const usageIncomplete = incomplete || pending?.incomplete === true;
    const current = pending?.incomplete ? Math.max(pending.usd, budget?.pendingUsd ?? 0) : pending?.usd ?? 0;
    const costUsd = Math.max(usageIncomplete ? reserved : 0, usd + current);
    const cached = pending?.cached == null ? read : (read ?? 0) + pending.cached;
    const cache = { ...(cached != null && { cacheReadTokens: cached }), cacheWriteTokens: write + (pending?.write ?? 0) };
    receipt = { tokensIn, tokensOut, costUsd, ...cache, ...(usageIncomplete && { usageIncomplete }) };
    if (attempt) Object.assign(attempt, receipt, { usageIncomplete, cacheReadTokens: cached });
    // readUsage accepts inclusive input when guarded by totalTokens.
    usage = tokensIn + tokensOut ? {
      inputTokens: tokensIn, outputTokens: tokensOut, totalTokens: tokensIn + tokensOut, ...cache,
    } : undefined;
  }

  function settle(part, seq) {
    if (Number.isSafeInteger(seq)) {
      if (seq <= lastSeq) return;
      lastSeq = seq;
    }
    input += part.input;
    output += part.output;
    if (part.cached != null) read = (read ?? 0) + part.cached;
    write += part.write;
    reported ||= Boolean(part.input || part.output || part.usd);
    usd += budget?.settle(part) ?? part.usd;
    incomplete ||= part.incomplete;
    pending = undefined;
    publish();
    budget?.sync(receipt);
  }

  function listen(name, handler) {
    try {
      const off = ctx?.on?.(name, handler);
      if (off) disposers.push(off);
    } catch { /* Older hosts can still provide result.usage. */ }
  }

  // The synchronous Cordis waterfall runs even on retries within one step.
  // Never call next() for an over-budget request, or touch another child.
  if (budget) listen('llm/stream', (request, next) => {
    if (closed || request?.sessionId !== childId) return next();
    try {
      budget.admit(request);
    } catch (error) {
      if (!(error instanceof NativeBudgetExceededError)) throw error;
      // An earlier middleware can defer next() until the stream's start
      // marker. Drop this provisional attempt, including its empty abort
      // settlement, without losing any already committed model receipts.
      blocked = true;
      if (error.details.reason !== 'missing_settlement') pending = undefined;
      publish();
      throw error;
    }
    pending ??= sample();
    publish();
    return next();
  });

  listen('session/event', (session, event) => {
    if (closed || blocked || session?.id !== childId) return;
    if (event?.type !== 'assistant/message' && event?.type !== 'assistant/attempt') return;
    const raw = (event.type === 'assistant/message' ? event.data?.usage : undefined) ?? lastUsage(event.data);
    settle(raw == null && pending ? pending : sample(raw), event.seq);
  });

  // Cancellation can release the job before the durable event is appended.
  // The latest live sample replaces the previous one until settlement. In
  // 0.4 the committed event is synchronous and precedes the stream's end.
  listen('agent/assistant-stream', ({ agent, frame } = {}) => {
    if (closed || blocked || agent?.id !== childId) return;
    if (frame?.type === 'start') pending = sample();
    else if (frame?.type === 'chunk' && frame.chunk?.type === 'usage') {
      pending = sample(frame.chunk.usage);
      budget?.observe(pending);
    } else if (frame?.type === 'end' && pending) return settle(pending, frame.outcome?.seq);
    else return;
    publish();
  });

  return {
    bind(id) {
      // Hosts ignoring the requested id may return their own child handle.
      if (receipt) return;
      if (id) childId = id;
      // Keep the reservation if an admitted worker disappears before it
      // reports a sample. Rejection before admission has no such charge.
      pending = sample();
      publish();
    },
    finish(fallback) {
      // A legacy aggregate must never be added on top of step receipts.
      if (fallback && !blocked && !reported && !pending?.input && !pending?.output && !pending?.usd) {
        usd = 0;
        incomplete = false;
        pending = sample(fallback);
        publish();
      }
      return receipt;
    },
    dispose() {
      closed = true;
      for (const off of disposers) {
        try { typeof off === 'function' ? off() : off.dispose?.(); } catch {}
      }
      return usage;
    },
  };
}
