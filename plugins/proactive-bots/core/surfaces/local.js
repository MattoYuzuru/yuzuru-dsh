import { localSurface } from './protocol.js';

// Reserve the whole command, including malformed arguments. A typo must
// never silently send the question or its options to a remote provider.
export function isLocalSurfaceCommand(prompt) {
  return typeof prompt === 'string' && /^\/(?:poll|опрос|seats|места)(?:\s|$)/iu.test(prompt.trim());
}

function commandReply(prompt, redactor, attached) {
  const ru = /^\/(?:опрос|места)/iu.test(prompt.trim());
  if (attached) return ru
    ? 'Отправьте команду отдельным сообщением без вложений.'
    : 'Send the command separately without attachments.';
  if (redactor?.scrubString && redactor.scrubString(prompt) !== prompt) return ru
    ? 'Уберите ключи и коды доступа из команды.'
    : 'Remove credentials and access codes from the command.';
  const card = localSurface(prompt);
  if (card) return card;
  if (/^\/(?:seats|места)/iu.test(prompt.trim())) return ru
    ? 'Отправьте /места без дополнительных слов, чтобы открыть пример схемы зала.'
    : 'Send /seats by itself to open a demo seating plan.';
  return ru
    ? 'Введите вопрос и от 2 до 24 разных ответов. Разделите их знаком |. Например, /опрос Когда? | Сегодня | Завтра'
    : 'Enter a question and 2–24 different answers separated by |. Try /poll When? | Today | Tomorrow';
}

// The HTTP async path already persisted the owner message. Both paths use
// the same correlation ID for follow events, without scheduling a job.
export async function answerLocalSurface(runner, { botId, prompt, attached, userMessage, runId, dryRun, live, now, card = null }) {
  const stale = { run: null, skipped: true, invalidated: true, envelope: null };
  if (!live()) return stale;
  const text = card || commandReply(prompt, runner.redactor, attached);
  const chatMessage = await runner.repository.appendChatMessage({
    botId, runId, dryRun, role: 'assistant', text,
    metadata: { beat: 'direct', localSurface: true },
    createdAt: new Date(Math.max(now.getTime(), runner.clock().getTime())).toISOString(),
  });
  if (!live()) return stale;
  if (!chatMessage) throw new Error('Unable to persist the local reply');
  runner.eventBus?.publish?.('chat/message', chatMessage);
  if (live()) runner.eventBus?.publish?.('bot/activity', { botId, runId, phase: 'idle' });
  return { kind: 'local_surface', run: null, envelope: null, userMessage, chatMessage };
}
