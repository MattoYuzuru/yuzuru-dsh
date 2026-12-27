// Temporary Dots conversations deliberately bypass BotRunner.executeTick,
// model-authored tools, attachments, chat persistence and memory ingestion.
import { createHash, randomUUID } from 'node:crypto';
import { canReuseChatMessage } from '../shared/chat-reply.js';
import { isConversationTurn } from '../execution/chat-progress.js';
import { shouldSkipMemory } from '../memory/fact-extractor.js';
import { applyFleetLimits, estimateStepUsd, isExternalCliProvider, isLocalFreeProvider,
  isRoutePermittedByBillingPolicy, reserveCashGuard, settleCashGuard } from '../execution/model-router.js';
import { carryText, carryFailure } from './shared/carry.js';

const denied = () => { throw carryFailure('unavailable'); };
const marker = /^(?:localonly|maconly|hidden|secret|draft|visual|deepdive|owneronly|ownerlocalonly|reviewedexcerpt|inputwindow)$/i;
const boundary = /^(?:source|locality|compartment|syncpolicy|confidentiality|privacy|visibility|cloudpolicy|sharepolicy|memorypolicy)$/i;
function privateScope(value, depth = 0, checking = false) {
  if (depth > 20) return true;
  if (!value || typeof value !== 'object') {
    return checking && (value === true || /(?:localbound|ownerlocal|owneronly|maconly|localonly|confidentialnda|secretnomemory|deepdive|hidden|private|draft)/i
      .test(String(value).replace(/[\W_]/g, '')));
  }
  return Object.entries(value).some(([name, child]) => {
    const key = name.replace(/[\W_]/g, '');
    return (marker.test(key) && Boolean(child)) || privateScope(child, depth + 1, checking || boundary.test(key));
  });
}
const ordinary = new Set(['beat', 'durationMs', 'route', 'reasoningEffort', 'tainted', 'source', 'channelId']);
const identity = item => createHash('sha256').update(JSON.stringify(item)).digest('base64url');

function eligible(row, botId, memory, channel) {
  const meta = row?.metadata ?? {};
  return row && !row.dryRun && !privateScope(row) && !privateScope(meta) && !row.visualSpec && !row.lanes &&
    !row.attachments?.length && isConversationTurn(row) && canReuseChatMessage(row, botId, memory, channel) &&
    ['user', 'assistant', 'call_summary'].includes(row.role) && !row.error && !row.pending &&
    (row.role === 'call_summary' || (!row.callId && !row.callMeta)) &&
    Object.keys(meta).every(key => ordinary.has(key)) &&
    (channel ? meta.source === 'telegram' && meta.channelId === channel
      : !meta.tainted && !row.tainted && !meta.channelId && !meta.source && !row.source) &&
    (!meta.beat || ['single', 'direct', 'deep'].includes(meta.beat));
}

async function ordinarySummary(row, repository, scrub) {
  if (!row.callId || row.callMeta?.callId !== row.callId || row.callMeta.summary !== row.text ||
    privateScope(row.callMeta) || row.callMeta.source) return false;
  const call = await repository.getCallRecord?.(row.callId);
  // Exclude the whole summary even if the excerpt appeared in a different
  // turn of the same call. Never expose transcript data in an owner picker.
  return call?.callId === row.callId && call.botId === row.botId && Boolean(call.endedAt) && !privateScope(call) &&
    call.summary === row.text && Array.isArray(call.transcript) && !call.source &&
    call.transcript.every(turn => turn && typeof turn.text === 'string' && !shouldSkipMemory(turn.text) &&
      carryText(turn.text, scrub, 8000) &&
      !turn.source && !turn.callCommand && !/^(?:excerpt|visual|window)[_:]/i.test(turn.turnId || ''));
}

export function localCarry(services, selection, selectBot) {
  const { repository, redactor, modelRouter, cashGuard, killSwitch, policyGate, botRunner } = services;
  const scrub = value => redactor.scrubString(value);
  async function carryAccess(botId) {
    const { bot, state } = await selectBot(botId);
    if (!bot || bot.id !== botId || state.paused || privateScope(bot)) denied();
    killSwitch.assertCanRun(botId);
    return bot;
  }
  async function carryHistory({ botId, channelId }) {
    const bot = await carryAccess(botId);
    if (channelId != null && !/^[a-zA-Z0-9_-]{1,64}$/.test(channelId)) denied();
    // Read all variants to reject the other half of a suppressed turn as
    // well, even when the ordinary prompt history already excludes one row.
    const all = await repository.listChatMessages(botId, { limit: 400 });
    const skip = new Set();
    const rows = [];
    for (const row of all) {
      if (row.botId !== botId) continue;
      const text = carryText(row.text, scrub);
      if (!text || shouldSkipMemory(text) || (channelId && row.role === 'user' && text.startsWith('/')) ||
        !eligible(row, botId, services.memoryIngestor, channelId) ||
        (row.role === 'call_summary' && (channelId || !await ordinarySummary(row, repository, scrub)))) {
        if (row.runId && !['ack', 'progress'].includes(row.metadata?.beat)) skip.add(row.runId);
        continue;
      }
      rows.push({ id: identity([botId, row.id, row.runId, row.role, text]), role: row.role, text, runId: row.runId });
    }
    if ((await carryAccess(botId)).revision !== bot.revision) denied();
    return rows.filter(r => !r.runId || !skip.has(r.runId)).slice(-30).map(({ id, role, text }) => ({ id, role, text }));
  }

  async function resolve(options) {
    const { bot, state } = await selection(options, true);
    if (privateScope(bot) || !bot || bot.id !== options.botId ||
      (options.revision != null && options.revision !== bot.revision)) denied();
    const current = await repository.getBot(bot.id);
    if (bot.revision !== current?.revision || current.status !== 'active') denied();
    const policy = applyFleetLimits(bot.modelRouting, await repository.getSettings());
    const pin = current.modelRouting?.pinnedRoute;
    const requested = policy.pinnedRoute;
    const designated = Boolean(pin && requested && requested.provider === pin.provider && requested.model === pin.model);
    const route = modelRouter.resolveRoute({
      policy, tier: policy.tier, userPinned: designated, preferDirectApi: true,
    })?.selected;
    if (!route?.provider || !route.model || isExternalCliProvider(route.provider) || /^(?:agent-hub:|hub-)/i.test(route.provider) ||
      (requested && (requested.provider !== route.provider || requested.model !== route.model)) ||
      (policy.billingPolicy === 'free_only' && !isLocalFreeProvider(route.provider)) ||
      !isRoutePermittedByBillingPolicy(route, policy, { userPinned: designated })) denied();
    const permission = policyGate?.evaluate?.(bot, { riskTier: 'L1', tainted: true, actionType: 'bot.tick' });
    if (permission && (!permission.allowed || permission.simulated || permission.requiresApproval)) denied();
    const label = scrub(route.provider + '/' + route.model);
    const paid = route.billingTier === 'cash_api';
    const rates = paid ? [estimateStepUsd(route, 1_000_000, 0, 0), estimateStepUsd(route, 0, 1_000_000, 0)] : undefined;
    const target = {
      key: identity([bot.id, state.revision, route.provider, route.model, route.billingTier, state.effort, rates]),
      label, paid, rates,
    };
    return { route: { ...route, reasoningEffort: state.effort }, policy, bot, target, designated };
  }

  async function carryAsk(options) {
    const { system, userText, signal } = options;
    const { route, policy, bot, target, designated } = await resolve(options);
    if (options.route?.key !== target.key || !botRunner?._streamDirectLlm) denied();
    signal.throwIfAborted();
    options.checkTransfer?.();
    killSwitch.assertCanRun(bot.id);
    // Keep an upper bound even without a tokenizer or provider usage trailer.
    const inputTokens = Buffer.byteLength(system + userText) + 128;
    const maxTokens = 1536;
    const budget = bot.governance?.budgets ?? {};
    if (inputTokens + maxTokens > (budget.maxTokensPerRun ?? Infinity)) throw carryFailure('budget');
    const reservation = reserveCashGuard(cashGuard, {
      route, policy, inputTokens, outputTokens: maxTokens, userPinned: designated, botId: bot.id,
      botHardCapDailyUsd: budget.maxUsdPerDay, maxUsdPerRun: budget.maxUsdPerRun,
    });
    if (!reservation.allowed) throw carryFailure('budget');
    const controller = new AbortController();
    const stop = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(Math.max(1,
      Math.min(90_000, budget.maxWallClockMs ?? 90_000)))]);
    const aborted = Promise.withResolvers();
    const onAbort = () => aborted.reject(carryFailure('cancelled'));
    let unregister, unsub, dispatched = false;
    let usd = reservation.reservedUsd ?? reservation.marginalCashUsd ?? 0;
    const revalidate = async () => {
      stop.throwIfAborted();
      if ((await resolve(options)).target.key !== target.key) denied();
      stop.throwIfAborted();
      killSwitch.assertCanRun(bot.id);
      options.checkTransfer?.();
    };
    try {
      unregister = killSwitch.registerRunController('carry_' + randomUUID(), bot.id, controller);
      unsub = services.eventBus?.subscribe?.(({ type, payload }) => {
        if (type === 'settings/updated' || (['bot/updated', 'bot/archived'].includes(type) &&
          (payload.bot?.id ?? payload.botId) === bot.id)) controller.abort();
      });
      stop.throwIfAborted();
      stop.addEventListener('abort', onAbort, { once: true });
      const result = await Promise.race([aborted.promise, botRunner._streamDirectLlm({
        route, system, userText, maxTokens, signal: stop, purpose: 'carry',
        beforeStream: revalidate,
        onDispatch() {
          options.checkTransfer?.();
          dispatched = true;
        },
      })]);
      const input = result?.tokensIn || inputTokens;
      const output = result?.tokensOut || maxTokens;
      if (result?.tokensIn || result?.tokensOut) usd = estimateStepUsd(route, input, output);
      if (input + output > (budget.maxTokensPerRun ?? Infinity) || output > maxTokens ||
        usd > (budget.maxUsdPerRun ?? Infinity)) throw carryFailure('budget');
      await revalidate();
      return result?.text;
    } finally {
      stop.removeEventListener('abort', onAbort);
      unregister?.();
      unsub?.();
      // No request was made if authorization failed while preparing the model.
      // Once dispatched, keep the reserve on ambiguous provider failures.
      settleCashGuard(cashGuard, { reservationId: reservation.reservationId, provider: route.provider,
        botId: bot.id, usd, releaseOnly: !dispatched });
    }
  }
  return { carryAccess, carryHistory, carryAsk, carryRoute: async options => (await resolve(options)).target };
}
