import { DREAM_RULES } from '../memory/dream-patterns.js';
import { PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { applyFleetLimits, estimateStepUsd, estimateTokensFromText, isExternalCliProvider,
  isLocalFreeProvider, isRoutePermittedByBillingPolicy, reserveCashGuard, settleCashGuard } from './model-router.js';

// Reconstruct the model input from a closed vocabulary. Neither source text
// nor another reviewer's conclusion may enter the second deliberation.
function aggregate(evidence) {
  const valid = Array.isArray(evidence) && evidence.length > 0 && evidence.length <= Object.keys(DREAM_RULES).length;
  if (!valid) throw new ValidationError('Invalid review batch');
  const seen = new Set();
  return evidence.map(({ code, distinctRequests, days }) => {
    if (typeof code !== 'string' || seen.has(code) || !Object.hasOwn(DREAM_RULES, code)
        || !Number.isSafeInteger(days) || days < 1 || days > 31
        || !Number.isSafeInteger(distinctRequests) || distinctRequests < days || distinctRequests > 10000) {
      throw new ValidationError('Invalid review signal');
    }
    const spec = DREAM_RULES[code];
    seen.add(code);
    return { code, kind: spec.kind, distinctRequests, days, effect: spec.note };
  });
}
function exclusions(keys) {
  return keys.map(key => {
    const at = key.indexOf('/');
    return at > 0 ? { provider: key.slice(0, at), model: key.slice(at + 1) } : null;
  }).filter(Boolean);
}
const keyOf = route => route.provider + '/' + route.model;
const deny = () => { throw new PolicyDeniedError('Review unavailable under current permissions'); };

export function createEvidenceReviewer(services, { timeoutMs = 30000 } = {}) {
  return async function reviewEvidence({ botId, role, task, evidence, signal, localOnly = false,
    preferOtherModels = [], excludeModels = [] }) {
    if (!['analyst', 'skeptic'].includes(role) || typeof task !== 'string' || !task || task.length > 1800) deny();
    // Keep the definitions, which come only from the fixed rule catalogue,
    // separate from the ballot. An echoed input has two empty strings and
    // must still fail validation. No default reason may count as consent.
    const candidates = aggregate(evidence);
    const definitions = candidates.map(({ code, kind, effect }) => code + ' (' + kind + '): ' + effect);
    const system = ['You are an isolated evidence reviewer. Return only the requested JSON.',
      'Candidate definitions. Assess each one independently.', ...definitions, task].join('\n');
    const userText = JSON.stringify(candidates.map(({ code, distinctRequests, days }) =>
      ({ code, distinctRequests, days, reason: '', limitation: '' })));
    const deadline = AbortSignal.timeout(timeoutMs);
    const stop = AbortSignal.any([deadline, signal, services.lifecycleSignal].filter(Boolean));
    const epoch = services.resetEpoch;
    const check = () => {
      stop.throwIfAborted();
      services.fence?.assertAlive?.('Dream review');
      if (epoch !== services.resetEpoch) deny();
      services.killSwitch?.assertCanRun?.(botId);
    };
    check();
    const { repository, modelRouter, cashGuard, botRunner } = services;
    const [bot, settings] = await Promise.all([repository.getBot(botId), repository.getSettings()]);
    check();
    if (bot?.status !== 'active' || bot.governance?.defaultMode === 'dry_run' || settings?.globalPaused || settings?.dotsEnabled === false) deny();
    const policy = { ...applyFleetLimits(bot.modelRouting, settings) };
    const locked = Boolean(localOnly || bot.locality === 'LocalBound' || policy.billingPolicy === 'free_only');
    if (locked) {
      policy.billingPolicy = 'free_only';
      if (policy.pinnedRoute && !isLocalFreeProvider(policy.pinnedRoute.provider)) policy.pinnedRoute = null;
    }
    const inputTokens = estimateTokensFromText(system + '\n' + userText) + 32;
    const maxTokens = Math.min(1152, 680 + evidence.length * 100);
    if (inputTokens + maxTokens > (bot.governance?.budgets?.maxTokensPerRun ?? Infinity)) deny();
    const resolve = skip => modelRouter.resolveRoute({
      policy, tier: 'T1_WORKER', taskDomain: 'research', preferDirectApi: true,
      estimatedContextTokens: inputTokens + maxTokens, excludeRoutes: exclusions(skip),
    })?.selected;
    const valid = route => route?.provider && route.model && !isExternalCliProvider(route.provider)
      && !excludeModels.includes(keyOf(route)) && (!locked || isLocalFreeProvider(route.provider))
      && isRoutePermittedByBillingPolicy(route, policy, { userPinned: Boolean(route.userPinned) });
    let selected = !policy.pinnedRoute && preferOtherModels.length ? resolve([...excludeModels, ...preferOtherModels]) : null;
    if (!valid(selected)) selected = resolve(excludeModels);
    if (!valid(selected)) deny();
    const route = { ...selected, reasoningEffort: policy.pinnedRoute?.reasoningEffort && policy.pinnedRoute.reasoningEffort !== 'auto'
      ? policy.pinnedRoute.reasoningEffort : 'off' };
    const reservation = reserveCashGuard(cashGuard, {
      botId, route, policy, inputTokens, outputTokens: maxTokens, userPinned: Boolean(route.userPinned),
      botHardCapDailyUsd: bot.governance?.budgets?.maxUsdPerDay, maxUsdPerRun: bot.governance?.budgets?.maxUsdPerRun,
    });
    if (!reservation.allowed) deny();
    let result, onAbort;
    try {
      check();
      const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(stop.reason);
        stop.addEventListener('abort', onAbort, { once: true });
      });
      result = await Promise.race([
        botRunner._streamDirectLlm({ route, system, userText, signal: stop, maxTokens, purpose: 'review' }),
        cancelled,
      ]);
      check();
      if (!result?.text?.trim() || result.text.length > 5000) deny();
      return { text: result.text.trim(), modelKey: keyOf(route), provider: route.provider, model: route.model };
    } finally {
      if (onAbort) stop.removeEventListener('abort', onAbort);
      // A timed-out remote call can still be billed. Keep the reservation as
      // an upper bound until actual usage is known rather than silently refunding it.
      const usd = result ? estimateStepUsd(route, result.tokensIn || inputTokens,
        result.tokensOut || estimateTokensFromText(result.text || '')) : reservation.reservedUsd ?? reservation.marginalCashUsd ?? 0;
      settleCashGuard(cashGuard, { reservationId: reservation.reservationId, provider: route.provider, botId, usd });
    }
  };
}
