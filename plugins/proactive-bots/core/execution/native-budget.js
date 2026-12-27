import { getOptionalService } from '../shared/cordis-utils.js';
import { BudgetExceededError } from '../shared/errors.js';
import { estimateStepUsd } from './model-router.js';

export class NativeBudgetExceededError extends BudgetExceededError {}

const positiveCount = n => Number.isSafeInteger(n) && n > 0;
const money = n => Number(n.toFixed(6));

// At llm/stream the child has already appended its header and tool results.
// Ask the host for a number only. Never copy or serialize the request.
function requestInput(ctx, childId, fallback) {
  try {
    const meter = getOptionalService(ctx, 'tokenMeter');
    const session = meter && getOptionalService(ctx, 'sessions')?.get?.(childId);
    if (session?.id === childId) {
      const measured = meter.measure(session)?.totalTokens;
      if (positiveCount(measured)) return measured;
    }
  } catch { /* Older hosts may have no live token meter. */ }
  return fallback;
}

// A Dots worker has one reservation and may issue many native requests.
// All checks and changes to holds must stay synchronous across parallel lanes.
export function nativeBudget({ ctx, bot, route, input, output, controller, cashGuard, budget }) {
  const limits = bot.governance?.budgets ?? {};
  let spentTokens = 0, spentUsd = 0, next;
  const revise = (observedUsd, nextUsd = 0) => !budget.reservationId || !cashGuard?.reviseSpend ||
    cashGuard.reviseSpend({ reservationId: budget.reservationId, spentUsd: observedUsd, nextUsd });
  function stop(reason) {
    const error = new NativeBudgetExceededError('Native worker budget exhausted', { reason });
    controller.abort(error);
    throw error;
  }
  return {
    get pendingUsd() { return next?.usd; },
    admit(request) {
      controller.signal.throwIfAborted();
      // A repeated dispatch with no settlement at all cannot safely reuse a hold.
      if (next) stop('missing_settlement');
      const tokensIn = requestInput(ctx, request.sessionId, input);
      const tokensOut = positiveCount(request.maxTokens) ? request.maxTokens : output;
      const tokens = tokensIn + tokensOut;
      const usd = estimateStepUsd(route, tokensIn, tokensOut);
      const prior = budget.prior();
      if (prior.tokens + spentTokens + tokens > (limits.maxTokensPerRun ?? Infinity)) stop('run_tokens');
      if (money(prior.usd + spentUsd + usd) > (limits.maxUsdPerRun ?? Infinity)) stop('run_usd');
      if (!revise(spentUsd, usd)) stop('cash_guard');
      next = { tokens, usd };
      budget.hold?.(spentTokens + tokens, money(spentUsd + usd));
    },
    observe(part) {
      // Another lane may dispatch between a live usage chunk and the
      // committed event. Grow this request's hold immediately, but only
      // settlement can free unused room. Chunks replace, never accumulate.
      if (!next) return;
      const tokens = part.input + part.output;
      if (tokens <= next.tokens && part.usd <= next.usd) return;
      next.tokens = Math.max(next.tokens, tokens);
      if (part.usd > next.usd) {
        next.usd = part.usd;
        revise(spentUsd + next.usd);
      }
      budget.hold?.(spentTokens + next.tokens, money(spentUsd + next.usd));
    },
    settle(part) {
      // If the host omitted a receipt, carry the admitted estimate for
      // budgeting only. Token metrics continue to report measured counts.
      const observed = part.input + part.output;
      if (observed) input = observed;
      spentTokens += part.incomplete ? Math.max(observed, next?.tokens ?? 0) : observed;
      const usd = part.incomplete ? Math.max(part.usd, next?.usd ?? 0) : part.usd;
      next = undefined;
      return usd;
    },
    sync(receipt) {
      spentUsd = receipt.costUsd;
      revise(spentUsd);
      budget.hold?.(spentTokens, spentUsd);
    },
  };
}
