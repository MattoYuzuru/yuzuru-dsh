import { randomUUID } from 'node:crypto';
import { isConversationTurn } from '../execution/chat-progress.js';
import { applyFleetLimits } from '../execution/model-router.js';
import { normalizeChatPrompt } from '../shared/chat-reply.js';
import { createRunId } from '../shared/ids.js';
import { LocalFailure, prepareMedia } from './local-media.js';

const EFFORTS = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

function scoped(message, botId, channelId) {
  return message?.botId === botId && message.metadata?.channelId === channelId &&
    message.metadata?.source === 'telegram' && !message.metadata.error && !message.dryRun &&
    ['user', 'assistant'].includes(message.role) && isConversationTurn(message) && Boolean(message.text);
}

function checkChannel(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) throw new LocalFailure('unavailable');
}

function checkRun(result, photo) {
  const run = result?.run;
  if (result?.preflightReason || result?.invalidated || run?.status === 'aborted') throw new LocalFailure('paused');
  if (result?.cashGuard || run?.status === 'budget_capped') throw new LocalFailure('budget');
  if (result?.cashGuardBlocked) throw new LocalFailure(photo ? 'vision' : 'budget');
  if (run?.status === 'awaiting_approval') throw new LocalFailure('paused');
  if (run?.status !== 'completed' || run.dryRun || result?.error) {
    if (/timeout|max_wall_clock_ms_exceeded/iu.test(run?.error || '')) throw new LocalFailure('timeout');
    throw new LocalFailure(photo ? 'vision' : 'unavailable');
  }
}

// Avoid waiting for a provider that ignores cancellation. The same signal also
// reaches the decoder, STT and BotRunner, which fence their own late results.
async function interruptible(signal, start) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers();
  const stop = () => stopped.reject(new LocalFailure('timeout'));
  signal.addEventListener('abort', stop, { once: true });
  try { return await Promise.race([start(), stopped.promise]); }
  finally { signal.removeEventListener('abort', stop); }
}

export function createLocalAdapter(services, overrides = {}) {
  const { repository, modelRouter, killSwitch, redactor } = services;
  const active = new Map();
  const instanceId = randomUUID();
  const clean = text => redactor.scrubString(text).trim();

  async function selection({ botId, modelId, effort, media }, strict = false) {
    const [all, settings] = await Promise.all([repository.listBots(), repository.getSettings()]);
    const bots = all.filter(b => b.status !== 'archived').map(b => ({
      id: b.id, title: clean(b.name || b.slug || b.id),
      paused: Boolean(b.status !== 'active' || settings.globalPaused || killSwitch.isGlobalPaused() || killSwitch.isBotPaused(b.id)),
    }));
    const current = botId ? bots.find(b => b.id === botId) : bots[0];
    if (!current) {
      if (strict) throw new LocalFailure('unavailable');
      return { state: {
        bots, botId: '', models: [], modelId: '', effort: 'auto', paused: false,
        detail: bots.length ? 'Бот недоступен. Выбери другого.' : 'Сначала создай бота в Dots.',
      } };
    }
    if (strict && current.paused) throw new LocalFailure('paused');
    const bot = all.find(b => b.id === current.id);
    const policy = applyFleetLimits(bot.modelRouting, settings);
    const routes = new Map();
    const models = [{ id: 'auto', title: 'Авто', efforts: ['auto'] }];
    // The catalog is authoritative. Never split user text into provider/model
    // arguments, invoke routing_switch_model or save a modified manifest.
    for (const route of modelRouter.listRouteOptions()) {
      if (routes.has(route.id) || clean(route.id) !== route.id) continue;
      const { provider, model } = route;
      const candidate = modelRouter.resolveRoute({ policy: { ...policy, pinnedRoute: { provider, model } } });
      if (!candidate.selected) continue;
      const levels = modelRouter.findModel(provider, model)?.efforts ?? [];
      const supported = levels.map(x => typeof x === 'string' ? x : x?.id).filter(x => EFFORTS.has(x));
      routes.set(route.id, route);
      models.push({ id: route.id, title: clean(route.label || route.id), efforts: ['auto', ...new Set(supported)] });
    }
    const selected = models.find(m => m.id === (modelId || 'auto'));
    if (!selected) {
      if (strict) throw new LocalFailure('unavailable');
      return { state: {
        bots, botId: current.id, models, modelId: '', effort: 'auto', paused: current.paused,
        detail: 'Модель недоступна. Выбери другую или включи Авто.',
      } };
    }
    const level = selected.efforts.includes(effort) ? effort : 'auto';
    const route = routes.get(selected.id);
    const pinnedRoute = route ? { provider: route.provider, model: route.model, reasoningEffort: level } : null;
    // Prime's architecture tier can exclude the only available vision model.
    // Probe eligible tiers without pinning a cash route or changing the manifest.
    let tier = policy.tier;
    if (strict && !route && media?.kind === 'photo') {
      tier = [tier, 'T1_WORKER', 'T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'].find(target =>
        modelRouter.resolveRoute({
          policy: { ...policy, pinnedRoute: null }, tier: target, requiresImage: true, preferDirectApi: true,
        }).selected);
      if (!tier) throw new LocalFailure('vision');
    }
    return {
      state: { bots, botId: current.id, models, modelId: selected.id, effort: level, paused: current.paused },
      bot: { ...bot, modelRouting: { ...policy, tier, pinnedRoute } },
      route,
    };
  }

  async function describe(options = {}) {
    try { return (await selection(options)).state; }
    catch { throw new LocalFailure('unavailable'); }
  }

  async function history({ botId, channelId = instanceId } = {}) {
    checkChannel(channelId);
    try {
      const { bot } = await selection({ botId }, true);
      const rows = await repository.listChatMessages(bot.id, { limit: 400 });
      killSwitch.assertCanRun(bot.id);
      return rows.filter(m => scoped(m, bot.id, channelId) &&
        !services.memoryIngestor?.isHistorySuppressed?.(bot.id, m.runId))
        .slice(-10).map(m => ({ role: m.role, text: clean(m.text) }));
    } catch (error) {
      throw error instanceof LocalFailure ? error : new LocalFailure('unavailable');
    }
  }

  async function ask(options = {}) {
    const { requestId = randomUUID(), channelId = instanceId, text = '', media, onProgress } = options;
    checkChannel(channelId);
    if (active.has(requestId) || typeof text !== 'string' || text.length > 16000 || (!text.trim() && !media)) {
      throw new LocalFailure('unavailable');
    }
    const controller = new AbortController();
    const runId = createRunId();
    const job = { botId: options.botId, controller };
    active.set(requestId, job);
    const signal = AbortSignal.any([
      controller.signal, AbortSignal.timeout(overrides.timeoutMs ?? 240_000), ...(options.signal ? [options.signal] : []),
    ]);
    const progress = async message => {
      if (signal.aborted || typeof onProgress !== 'function') return;
      try { await onProgress(message); } catch { /* a lost status update must not repeat a turn */ }
    };
    let unregister;
    try {
      return await interruptible(signal, async () => {
        let { bot, route } = await selection(options, true);
        signal.throwIfAborted();
        job.botId = bot.id;
        // Cover media preparation too. The runner owns a separate run controller.
        unregister = killSwitch.registerRunController('telegram_' + runId, bot.id, controller);
        const photo = media?.kind === 'photo';
        let attachments = [], transcript;
        if (media) {
          if (photo && route?.inputModalities && !route.inputModalities.includes('image')) throw new LocalFailure('vision');
          await progress(photo ? 'Подготавливаю фото…' : 'Распознаю речь…');
          const prepared = await prepareMedia(services, media, bot.id, signal);
          signal.throwIfAborted();
          attachments = prepared.attachments ?? [];
          transcript = prepared.transcript && clean(prepared.transcript);
          // Reload after an asynchronous decoder/provider: the bot may have been
          // paused, removed or assigned a stricter policy in the meantime.
          ({ bot } = await selection({ ...options, botId: bot.id }, true));
        }
        const promptOverride = normalizeChatPrompt({
          promptOverride: [clean(text), transcript].filter(Boolean).join('\n'), attachments,
        }, attachments);
        await progress('Готовлю ответ…');
        signal.throwIfAborted();
        killSwitch.assertCanRun(bot.id);
        const result = await services.botRunner.executeTick({
          bot, runId, triggerKind: 'user_chat', source: 'telegram', channelId,
          directUserRequest: true, trustedUserText: false, tainted: true, readOnly: true, noTools: true,
          promptOverride, attachments, signal,
        });
        signal.throwIfAborted();
        killSwitch.assertCanRun(bot.id);
        checkRun(result, photo);
        const reply = result.chatMessage;
        if (!scoped(reply, bot.id, channelId) || reply.role !== 'assistant' || reply.runId !== runId) {
          throw new LocalFailure('unavailable');
        }
        return { text: clean(reply.text), ...(transcript ? { transcript } : {}) };
      });
    } catch (error) {
      if (killSwitch?.isBotPaused?.(job.botId) || error?.code === 'proactive_bots/kill_switch') throw new LocalFailure('paused');
      if (signal.aborted) throw new LocalFailure('timeout');
      throw error instanceof LocalFailure ? error : new LocalFailure('unavailable');
    } finally {
      unregister?.();
      active.delete(requestId);
    }
  }

  async function cancel({ requestId, botId }) {
    const job = active.get(requestId);
    if (job && (!botId || job.botId === botId)) job.controller.abort();
  }

  return { describe, ask, cancel, history };
}
