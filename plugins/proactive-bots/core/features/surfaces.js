import { createRunId } from '../shared/ids.js';
import { ConflictError, DisposedError, PolicyDeniedError, ValidationError } from '../shared/errors.js';
import { localSurfaceOrigin, resolveSurfaceAction } from '../surfaces/protocol.js';

// Owner HTTP only. The client can choose values, never supply the original
// prompt, catalog, action name, labels, binding paths, tool or destination.
export function createFeature(services) {
  const { repository, eventBus, botRunner, killSwitch, redactor } = services;
  const pending = new Map();
  let disposed = false;
  function active(signal) {
    if (disposed || signal.aborted) throw new DisposedError();
  }
  async function submit(body, signal) {
    const started = Date.now();
    const { botId, messageId, surfaceId, answers } = body;
    const bot = await repository.getBot(botId);
    if (!bot || bot.id !== botId || bot.status !== 'active') throw new PolicyDeniedError('This conversation is unavailable');
    const history = await repository.listChatMessages(botId, { limit: 400 });
    const target = history.find(m => m.id === messageId && m.botId === botId);
    const surface = target?.metadata?.surface;
    if (!surface || surface.surfaceId !== surfaceId || target.role !== 'assistant' || target.dryRun ||
        !localSurfaceOrigin(target.metadata) || target.streaming || target.partial ||
        typeof target.text !== 'string' || (target.metadata.localSurface !== true && typeof botRunner?.executeTick !== 'function')) {
      throw new ValidationError('The original card is unavailable');
    }
    const now = services.clock?.() ?? new Date();
    const resolved = resolveSurfaceAction(surface, answers, now.toISOString());
    const encoded = JSON.stringify(resolved.answers);
    if ([encoded, resolved.text].some(s => redactor?.scrubString && redactor.scrubString(s) !== s)) {
      throw new PolicyDeniedError('Do not enter secrets in a chat form');
    }
    active(signal);
    // The durable reply is also the receipt. A lost HTTP response may be
    // retried after reconnect without issuing a second inference.
    const previous = history.find(m => m.botId === botId && m.role === 'user' &&
      m.metadata?.source === 'surface' && m.metadata.replyTo?.messageId === messageId &&
      m.metadata.surfaceReply?.surfaceId === surfaceId);
    if (previous) {
      if (JSON.stringify(previous.metadata.surfaceReply.answers) !== encoded) {
        throw new ConflictError('This form was already answered');
      }
      return { userMessage: previous, replay: true };
    }
    killSwitch?.assertCanRun?.(botId);
    if (killSwitch?.isGlobalPaused?.() || killSwitch?.isGlobalKilled?.() ||
        killSwitch?.isBotPaused?.(botId) || killSwitch?.isPaused?.(botId)) throw new PolicyDeniedError('Paused');
    const replyTo = { role: 'assistant', messageId, quote: target.text.slice(0, 240).toWellFormed() };
    const runId = createRunId();
    const userMessage = await repository.appendChatMessage({
      botId, runId, role: 'user', text: resolved.text, createdAt: now.toISOString(),
      metadata: {
        source: 'surface', tainted: true, replyTo,
        surfaceReply: { surfaceId, answers: resolved.answers },
      },
    });
    active(signal);
    if (!userMessage?.id) throw new ConflictError('The answer could not be saved');
    eventBus?.publish?.('chat/message', userMessage);
    // Server-created examples and literal choices have no pending model
    // question. The validated, durable user turn is their entire answer.
    // The browser cannot supply this flag. No typing indicator, paid turn,
    // agent job or memory update is needed to repeat a selection.
    if (target.metadata.localSurface === true) {
      services.features?.performance?.elapsed?.('localReceipt', Date.now() - started, true);
      return { userMessage, event: resolved.event, chatMessage: null, interrupted: false };
    }
    eventBus?.publish?.('bot/activity', { botId, runId, phase: 'typing', startedAtMs: now.getTime() });
    try {
      // Only visible text enters the model. The action envelope stays at the
      // protocol boundary and is returned to the owner, never executed.
      const result = await botRunner.executeTick({
        bot, runId, now, triggerKind: 'user_chat', directUserRequest: true, tainted: true,
        source: 'surface', readOnly: true, noTools: true, trustedUserText: false,
        promptOverride: resolved.text, replyTo, skipUserMessagePersist: true, signal,
      });
      active(signal);
      return { userMessage, event: resolved.event, chatMessage: result?.chatMessage ?? null,
        interrupted: Boolean(result?.skipped || result?.invalidated || result?.run?.status === 'failed') };
    } catch {
      active(signal);
      // The submitted answer remains in the transcript. A provider failure
      // cannot roll it back or turn a retry into a second run.
      return { userMessage, interrupted: true };
    } finally {
      if (!disposed && !signal.aborted) eventBus?.publish?.('bot/activity', { botId, runId, phase: 'idle' });
    }
  }
  async function reset() {
    const active = [...pending.values()];
    for (const { controller } of active) controller.abort();
    await Promise.allSettled(active.map(item => item.task));
  }
  return {
    async handle({ method, body, signal }) {
      if (disposed) throw new DisposedError();
      if (method === 'GET') return { versions: ['1.0', 'v0.9.1', 'v0.9'], action: 'submit' };
      if (method !== 'POST' || body?.action !== 'submit' ||
          Object.keys(body).some(k => !['action', 'botId', 'messageId', 'surfaceId', 'answers'].includes(k)) ||
          ![body.botId, body.messageId, body.surfaceId].every(v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v))) {
        throw new ValidationError('Invalid card response');
      }
      signal?.throwIfAborted?.();
      const key = body.botId + '/' + body.messageId;
      if (pending.has(key)) throw new ConflictError('An answer is already being sent');
      const controller = new AbortController();
      // Once persisted the conversation owns the run, like an async chat.
      // Closing a tab should not lose the reply. Reset/dispose still cancel.
      const task = submit(body, controller.signal);
      pending.set(key, { task, controller });
      try { return await task; } finally { pending.delete(key); }
    },
    reset,
    async dispose() { disposed = true; await reset(); },
  };
}
