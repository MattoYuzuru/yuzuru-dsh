import { validateRunRecord } from '../domain/schemas.js';
import { disownedRevision, hasBorrowedSpeech } from '../memory/attribution.js';
import { shouldBypassMemory, shouldSkipMemory } from '../memory/fact-extractor.js';
import { memoryRequester } from '../memory/route-policy.js';
import { listTopicReminders } from '../governor/reminder-command.js';

function permitted(bot, memory, reading) {
  return bot?.status === 'active' && bot.governance?.defaultMode !== 'dry_run'
    && (reading || bot.memoryScope?.lifeGraphWritePolicy !== 'disabled')
    && memory?.dendrem?.canRead(memoryRequester(bot), {
      compartment: 'PERSONAL_PRIVATE', domainSlice: 'personal',
    });
}

function ownerRow(row, botId, runId, prompt) {
  return row?.id && row.botId === botId && row.runId === runId && row.role === 'user' && row.text === prompt
    && !row.dryRun && !row.partial && !row.streaming && !row.tainted && !row.attachments?.length && !row.metadata?.attachments?.length
    && !row.metadata?.source && !row.metadata?.tainted && !row.metadata?.channelId
    && !row.metadata?.replyTo && !row.metadata?.beat;
}

// Only for a standalone owner command after policy approval. Never fall back
// to a remote worker on a storage error or treat an unverified write as saved.
export async function answerLocalMemory(runner, {
  bot, runId, trigger, now, startMs, prompt, userMessage, live, decision, command,
}) {
  const { repository, eventBus } = runner;
  const memory = runner.servicesRef?.memoryIngestor;
  const stale = { run: null, skipped: true, invalidated: true, envelope: null };
  const botId = bot.id;
  const ru = /[а-яё]/iu.test(prompt);
  // Only this built-in reader may operate without write access. No caller
  // flag or user text can exempt a different command from the write check.
  const reading = command === listTopicReminders;
  const unavailable = { error: 'memory_unavailable', text: ru
    ? 'Не удалось проверить напоминания по теме. Откройте раздел «Память».'
    : 'I could not check topic reminders. Please check Memory.' };
  const allowed = current => {
    const policy = current && runner.policyGate?.evaluate?.(current, { riskTier: 'L1', actionType: 'bot.tick', tainted: false, dryRun: false });
    return current?.id === botId && current.createdAt === bot.createdAt
      && (!policy || (policy.allowed && !policy.requiresApproval && !policy.simulated && !policy.lifeGraphWriteForcedProposed))
      && permitted(bot, memory, reading) && permitted(current, memory, reading) && !memory.isHistorySuppressed(botId, runId);
  };
  const execute = current => {
    const resolvedRoute = current?.modelRouting?.pinnedRoute
      ?? runner.modelRouter?.resolveRoute?.({ policy: current?.modelRouting, tier: 'T0_REFLEX', userPinned: false })?.selected
      ?? current?.modelRouting?.primary
      ?? null;
    const result = command({
      memory,
      bot: current,
      runId,
      userText: prompt,
      now: memory.clock(),
      route: resolvedRoute,
      modelRouter: runner.modelRouter ?? null,
    });
    if (!result?.text?.trim() || result.text !== memory._scrub(result.text)
      || (reading && shouldSkipMemory(result.text)) || !live()) {
      throw new Error('Memory confirmation unavailable');
    }
    return result;
  };
  let reply, sourceVerified = false;
  try {
    // The async HTTP handler has already written the user row. The sync
    // handler hands it to us directly. Neither path writes a second copy.
    const source = userMessage ?? (await repository.listChatMessages(botId, { limit: 400 }))
      .find(row => row.runId === runId && row.role === 'user');
    const current = await repository.getBot(botId);
    if (!live()) return stale;
    sourceVerified = ownerRow(source, botId, runId, prompt);
    if (!sourceVerified || !allowed(current)
      || shouldBypassMemory(prompt) || shouldSkipMemory(prompt) || memory._scrub(prompt) !== prompt
      || disownedRevision(prompt) || hasBorrowedSpeech(prompt)) {
      reply = reading ? unavailable : { error: 'memory_unavailable', text: ru
        ? 'Для этого сообщения запись в память недоступна.'
        : 'Memory updates are unavailable for this message.' };
    } else {
      reply = reading ? execute(current) : memory.sqliteStore._runInTransaction(() => execute(current));
    }
  } catch {
    if (!live()) return stale;
    reply = reading ? unavailable : { error: 'memory_write_failed', text: ru
      ? 'Не удалось подтвердить изменение. Проверьте раздел «Память».'
      : 'I could not confirm the change. Please check Memory.' };
  }
  if (!live()) return stale;
  // A declined amendment is still visible to its sender but must not be
  // interpreted as an accepted personal fact by the next model turn. Do
  // not suppress a valid stored turn on a replay or an ID mismatch.
  const store = memory?.sqliteStore ?? runner.servicesRef?.sqliteStore;
  if (!reading && !reply.changed && sourceVerified && store && !store.findTurn(botId, runId)) {
    store.suppressHistory(botId, runId);
  }
  if (reply.changed) eventBus?.publish?.('memory/updated', { botId });
  const durationMs = Date.now() - startMs;
  const save = () => repository.saveRun(validateRunRecord({
    id: runId, botId, triggerId: trigger?.id, triggerKind: 'user_chat',
    status: reply.error ? 'failed' : 'completed', error: reply.error,
    summary: reply.error ? 'Memory request unavailable' : 'Local memory request',
    metrics: { totalTokensIn: 0, totalTokensOut: 0, totalUsd: 0, toolCallCount: 0, durationMs },
    startedAt: now.toISOString(), finishedAt: runner.clock().toISOString(),
  }, { now }));
  let run = await save();
  // Saving the run can yield to a cancellation or a change in permissions.
  // Only repeat the read. A write command must never be attempted twice.
  if (reading && !reply.error && live()) {
    try {
      const current = await repository.getBot(botId);
      if (!live()) return stale;
      reply = allowed(current) ? execute(current) : unavailable;
    } catch { reply = unavailable; }
    if (reply.error && live()) run = await save();
  }
  if (!live()) return stale;
  const chatMessage = await repository.appendChatMessage({
    botId, runId, role: 'assistant', text: reply.text,
    metadata: { beat: 'direct', route: 'local', localOnly: true, durationMs, ...(reply.error && { error: true }) },
    createdAt: new Date(Math.max(now.getTime(), runner.clock().getTime())).toISOString(),
  });
  if (!live()) return stale;
  if (!chatMessage?.id || chatMessage.botId !== botId || chatMessage.runId !== runId
    || chatMessage.role !== 'assistant' || chatMessage.text !== reply.text) throw new Error('Unable to persist the local reply');
  eventBus?.publish?.('chat/message', chatMessage);
  if (live()) eventBus?.publish?.('bot/activity', { botId, runId, phase: 'idle' });
  if (live()) eventBus?.publish?.('run/completed', { run });
  return { run, skipped: false, decision, envelope: null, userMessage, chatMessage,
    ...(reply.error && { error: reply.error }) };
}
