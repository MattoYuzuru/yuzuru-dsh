import { randomUUID } from 'node:crypto';
import { localCarry } from './carry-local.js';
import { shouldSkipMemory } from '../memory/fact-extractor.js';
import { isConversationTurn } from '../execution/chat-progress.js';
import { applyFleetLimits } from '../execution/model-router.js';
import { canReuseChatMessage, normalizeChatPrompt } from '../shared/chat-reply.js';
import { getOptionalService } from '../shared/cordis-utils.js';
import { createRunId } from '../shared/ids.js';
import { withoutGeneratedLinks } from './local-links.js';
import { collectWebEvidence, evidencePrompt, webAccess } from './local-web.js';
import { LocalFailure, prepareMedia, videoAttachments } from './local-media.js';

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

  async function selectBot(botId) {
    const [all, settings] = await Promise.all([repository.listBots(), repository.getSettings()]);
    const bots = all.filter(b => b.status !== 'archived').map(b => ({
      id: b.id, title: clean(b.name || b.slug || b.id),
      paused: Boolean(b.status !== 'active' || b.governance?.defaultMode === 'dry_run' ||
        settings.dotsEnabled === false || settings.globalPaused || killSwitch.isGlobalPaused() || killSwitch.isBotPaused(b.id)),
    }));
    const current = botId ? bots.find(b => b.id === botId) : bots[0];
    const bot = current && all.find(b => b.id === current.id);
    return {
      bot, settings,
      state: { bots, botId: current?.id ?? '', models: [], modelId: '', effort: 'auto', paused: current?.paused ?? false },
    };
  }

  async function selection({ botId, modelId, effort, media }, strict = false) {
    const { bot, settings, state } = await selectBot(botId);
    const unavailable = (detail, code = 'unavailable') => {
      if (strict) throw new LocalFailure(code);
      return { state: { ...state, detail } };
    };
    if (!bot) return unavailable(state.bots.length ? 'Бот недоступен. Выбери другого.' : 'Сначала создай бота в Dots.');
    state.revision = bot.revision;
    if (strict && state.paused) throw new LocalFailure('paused');
    if (typeof getOptionalService(services.ctx, 'llm')?.prepareCall !== 'function') {
      return unavailable('Подключи модель в настройках Harness.');
    }
    const policy = applyFleetLimits(bot.modelRouting, settings);
    const pin = policy.pinnedRoute;
    const routes = new Map();
    const { models } = state;
    // A Telegram button is not approval for new metered spending. Only a
    // previously pinned route can claim the normal Dots userPinned exception.
    let pinned;
    for (const route of modelRouter.listRouteOptions()) {
      if (routes.has(route.id) || clean(route.id) !== route.id) continue;
      const { provider, model } = route;
      const designated = pin?.provider === provider && pin.model === model;
      const { selected } = modelRouter.resolveRoute({
        policy: { ...policy, pinnedRoute: { provider, model } }, userPinned: designated,
      });
      if (!selected || selected.provider !== provider || selected.model !== model) continue;
      const levels = modelRouter.findModel(provider, model)?.efforts ?? [];
      const supported = levels.map(x => typeof x === 'string' ? x : x?.id).filter(x => EFFORTS.has(x));
      const title = (selected.billingTier === 'cash_api' ? 'Платно · ' : '') + clean(route.label || route.id);
      if (designated) pinned = route;
      routes.set(route.id, route);
      models.push({ id: route.id, title, efforts: ['auto', ...new Set(supported)] });
    }
    if (!models.length) return unavailable('Нет доступных моделей. Проверь настройки и лимиты Dots.', modelId && modelId !== 'auto' ? 'unavailable' : 'budget');
    if (pinned || !pin) {
      const title = pinned ? 'Авто · ' + models.find(m => m.id === pinned.id).title : 'Авто';
      models.unshift({ id: 'auto', title, efforts: ['auto'] });
    }
    const current = models.find(m => m.id === (modelId || 'auto'));
    if (!current) return unavailable('Модель недоступна. Выбери другую в /model.');
    state.modelId = current.id;
    state.effort = current.efforts.includes(effort) ? effort : 'auto';
    const route = current.id === 'auto' ? pinned : routes.get(current.id);
    const pinnedRoute = current.id === 'auto' ? pin : {
      provider: route.provider, model: route.model, reasoningEffort: state.effort,
    };
    // Prime's architecture tier can exclude the only available vision model.
    // Probe eligible tiers without pinning a cash route or changing the manifest.
    let tier = policy.tier;
    if (strict && media?.kind === 'photo') {
      if (route?.inputModalities && !route.inputModalities.includes('image')) throw new LocalFailure('vision');
      if (!route) {
        tier = [tier, 'T1_WORKER', 'T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'].find(target =>
          modelRouter.resolveRoute({ policy, tier: target, requiresImage: true, preferDirectApi: true }).selected);
        if (!tier) throw new LocalFailure('vision');
      }
    }
    return { state, bot: { ...bot, modelRouting: { ...policy, tier, pinnedRoute } } };
  }

  // Frame extraction requires positive image capability. Freeze the eligible
  // route for this one call so a quota change cannot redirect the images to a
  // different provider. Never turn an automatic cash candidate into a user pin.
  function frameRoute(bot) {
    const policy = bot.modelRouting;
    const pin = policy.pinnedRoute;
    const tiers = pin ? [policy.tier] : [policy.tier, 'T1_WORKER', 'T2_DEEP_REASONER', 'T3_ARCHITECT_PLANNER'];
    for (const tier of tiers) {
      const { selected } = modelRouter.resolveRoute({ policy, tier, requiresImage: true, preferDirectApi: true });
      if (!selected || (!pin && selected.billingTier === 'cash_api')) continue;
      const { provider, model } = selected;
      if (!modelRouter.findModel(provider, model)?.inputModalities?.includes('image')) continue;
      return pin ?? { provider, model };
    }
    return null;
  }

  async function describe(options = {}) {
    try {
      const { state, bot } = await selection(options);
      return { ...state, web: webAccess(services, state.paused ? null : bot) };
    } catch { throw new LocalFailure('unavailable'); }
  }

  async function history({ botId, channelId = instanceId } = {}) {
    checkChannel(channelId);
    try {
      const { bot, state } = await selectBot(botId);
      if (!bot) throw new LocalFailure('unavailable');
      if (state.paused) throw new LocalFailure('paused');
      const rows = await repository.listChatMessages(bot.id, { limit: 400, contextChannel: channelId });
      killSwitch.assertCanRun(bot.id);
      const visible = rows.filter(m => scoped(m, bot.id, channelId) &&
        canReuseChatMessage(m, bot.id, services.memoryIngestor, channelId));
      const webRuns = new Set(visible.filter(m => m.role === 'user' && /^\/(?:search|read) /.test(m.text)).map(m => m.runId));
      return visible.slice(-10).map(m => ({
        role: m.role, text: m.role === 'assistant' && webRuns.has(m.runId)
          ? withoutGeneratedLinks(clean(m.text)) : clean(m.text),
      }));
    } catch (error) {
      throw error instanceof LocalFailure ? error : new LocalFailure('unavailable');
    }
  }

  async function ask(options = {}) {
    const { requestId = randomUUID(), channelId = instanceId, text = '', media, web, onProgress } = options;
    checkChannel(channelId);
    if (web && media) throw new LocalFailure('web');
    if (active.has(requestId) || typeof text !== 'string' || text.length > 16000 || (!text.trim() && !media)) {
      throw new LocalFailure('unavailable');
    }
    const controller = new AbortController();
    const runId = createRunId();
    const job = { botId: options.botId, controller };
    const signal = AbortSignal.any([
      controller.signal, AbortSignal.timeout(overrides.timeoutMs ?? 240_000), ...(options.signal ? [options.signal] : []),
    ]);
    active.set(requestId, job);
    const progress = async message => {
      if (signal.aborted || typeof onProgress !== 'function') return;
      try { await onProgress(message); } catch { /* a lost status update must not repeat a turn */ }
    };
    let unregister;
    try {
      return await interruptible(signal, async () => {
        let { bot } = await selection(options, true);
        if (options.revision !== undefined && options.revision !== bot.revision) throw new LocalFailure('choice');
        signal.throwIfAborted();
        job.botId = bot.id;
        // Cover media preparation too. The runner owns a separate run controller.
        unregister = killSwitch.registerRunController('telegram_' + runId, bot.id, controller);
        const photo = media?.kind === 'photo';
        let attachments = [], transcript, mediaNote, framePin;
        if (media) {
          await progress(photo ? 'Подготавливаю фото…' : 'Распознаю речь…');
          const prepared = await prepareMedia(services, media, bot.id, signal);
          signal.throwIfAborted();
          attachments = prepared.attachments ?? [];
          transcript = prepared.transcript && clean(prepared.transcript);
          if (media.kind === 'video_note') {
            const enabled = options.videoFrames ?? (services.env?.DSH_DOTS_TELEGRAM_VIDEO_FRAMES === '1');
            framePin = enabled === true && frameRoute(bot);
            if (!enabled) mediaNote = 'Только звук. Анализ кадров выключен.';
            else if (!framePin) mediaNote = 'Кадры пропущены. Выберите модель с поддержкой изображений в /model.';
            else {
              options.onStage?.('frames');
              await progress('Подготавливаю кадры…');
              try {
                attachments = await videoAttachments(services, media, bot.id, signal, prepared.duration);
              } catch {
                signal.throwIfAborted();
                mediaNote = 'Кадры пропущены. Не удалось обработать видео.';
              }
            }
          }
        }
        let collected;
        if (web) {
          await progress(web.kind === 'search' ? 'Проверяю результаты поиска…' : 'Читаю открытую страницу…');
          signal.throwIfAborted();
          const current = await selection({ ...options, botId: bot.id }, true);
          if (current.bot.revision !== bot.revision) throw new LocalFailure('choice');
          const deadline = AbortSignal.timeout(overrides.webTimeoutMs ?? 20_000);
          const revoked = new AbortController();
          const stop = services.eventBus?.subscribe?.(({ type, payload }) => {
            if (['bot/updated', 'bot/archived'].includes(type) && (payload.bot?.id ?? payload.botId) === bot.id) {
              revoked.abort();
            }
          });
          const webSignal = AbortSignal.any([signal, deadline, revoked.signal]);
          try {
            collected = await interruptible(webSignal, () =>
              collectWebEvidence(services, bot, web, text, webSignal));
          } catch (error) {
            if (revoked.signal.aborted) throw new LocalFailure('choice');
            if (deadline.aborted) throw new LocalFailure('web');
            throw error;
          } finally { stop?.(); }
        }
        if (web || media) options.onStage?.('prepared');
        await progress('Готовлю ответ…');
        signal.throwIfAborted();
        // Progress and STT may both wait on I/O. Recheck the bot before invoking
        // a provider, including a pin changed while a note was being decoded.
        const refreshed = await selection({ ...options, botId: bot.id }, true);
        if (refreshed.bot.revision !== bot.revision) throw new LocalFailure('unavailable');
        bot = refreshed.bot;
        signal.throwIfAborted();
        if (framePin && attachments.length) {
          const confirmed = frameRoute(bot);
          if (confirmed?.provider === framePin.provider && confirmed.model === framePin.model) {
            bot.modelRouting.pinnedRoute = framePin;
            mediaNote = attachments.length === 2 ? 'Переданы расшифровка и два кадра.' : 'Переданы расшифровка и один кадр.';
          } else {
            attachments = [];
            mediaNote = 'Кадры пропущены. Модель стала недоступна.';
          }
        }
        const visualContext = media?.kind === 'video_note' && attachments.length
          ? '[Видеокружок. Приложены отдельные кадры. Расшифровка речи ниже.]' : '';
        killSwitch.assertCanRun(bot.id);
        if (collected && !collected.evidence.length) {
          return { text: 'Поиск вернул только ссылки без фрагментов.', sources: collected.sources };
        }
        const promptOverride = collected ? '/' + web.kind + ' ' + clean(text) : normalizeChatPrompt({
          promptOverride: [clean(text), visualContext, transcript].filter(Boolean).join('\n'), attachments,
        }, attachments);
        const result = await services.botRunner.executeTick({
          bot, runId, triggerKind: 'user_chat', source: 'telegram', channelId,
          directUserRequest: true, trustedUserText: false, tainted: true, readOnly: true, noTools: true,
          promptOverride, attachments, signal, telegramMedia: Boolean(media),
          ...(collected ? { remoteWeb: true, remoteEvidence: evidencePrompt(web, collected.evidence) } : {}),
        });
        signal.throwIfAborted();
        killSwitch.assertCanRun(bot.id);
        checkRun(result, attachments.length > 0);
        const reply = result.chatMessage;
        if (!scoped(reply, bot.id, channelId) || reply.role !== 'assistant' || reply.runId !== runId) {
          throw new LocalFailure('unavailable');
        }
        if (collected) {
          const answer = withoutGeneratedLinks(clean(reply.text));
          if (!answer) throw new LocalFailure('web');
          return { text: answer, sources: collected.sources };
        }
        const noRestore = shouldSkipMemory(text) || shouldSkipMemory(transcript) ||
          shouldSkipMemory(transcript?.replaceAll('\u0301', '').replace(/[.,!?…:;—–]+/gu, ' '));
        return { text: clean(reply.text), ...(transcript ? { transcript } : {}), ...(mediaNote ? { mediaNote } : {}),
          ...(noRestore && { noRestore: true }) };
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

  return { describe, ask, cancel, history, ...localCarry(services, selection, selectBot) };
}
