import { listContextualReminders, parseReminder, reminderPhrase } from './contextual-reminders.js';
import { canReuseChatMessage } from '../shared/chat-reply.js';

// Accept one standalone request. Leave dates, recipient/format qualifiers,
// quoted examples, follow-up actions and compound tasks to ordinary chat.
const EXTRA = /(?:^|[\s,])(?:и|или|но|а|ещё|еще|затем|сейчас|также|только|телеграм\p{L}*|and|or|but|then|also|now|only|telegram)(?=[\s,]|$)/iu;
const TIME = /(?:^|[\s,])(?:сегодня|завтра|послезавтра|утром|вечером|полдень|полночь|через|кажд\p{L}+|понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье|недел\p{L}*|минут\p{L}*|час\p{L}*|таймер|ежедневно|today|tonight|tomorrow|noon|midnight|every|daily|weekly|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hours?|minutes?|weeks?|days?)(?=[\s,]|$)/iu;
const CANCEL_RU = /^(?:(?:больше )?не напоминай(?: мне)?(?: больше)?|(?:отмени|сними) напоминание) (?:(?:про|об?) |(?=[а-яё]+(?:ть|ться|ти|чь) ))(.+)$/iu;
const CANCEL_EN = /^(?:cancel (?:the |my )?(.+) reminder|(?:cancel (?:the |my )?reminder|stop reminding me|do not remind me)(?: about| to) (.+))$/iu;
const LIST_RU = /^(?:(?:какие (?:есть у меня |у меня (?:(?:сейчас )?есть )?|мои |есть )?|есть ли у меня |покажи (?:мне )?(?:мои )?|перечисли (?:мои )?)(?:сейчас )?(?:активные )?напоминания(?: у меня(?: есть)?)?|(?:покажи )?список (?:моих )?(?:активных )?напоминаний)(?: по теме| по темам)?$/iu;
const LIST_EN = /^(?:(?:what are my|show(?: me)?(?: my)?|list(?: my)?|do i have any) (?:(?:active|pending) )?(?:topic )?reminders|what (?:(?:active|pending) )?(?:topic )?reminders do i have)$/iu;
const OPT_OUT = /^(?:без памяти|не сохраняй|не запоминай|without memory|do not save|off the record)[.,! ]+|[.,! ]+(?:без памяти|не сохраняй|не запоминай|without memory|do not save|off the record)[.!]?$/iu;

function active({ memory, bot, now }) {
  return listContextualReminders({ store: memory.sqliteStore, dendrem: memory.dendrem, bot, now });
}

// Older commands have no local-reminder flag. Require both the original
// owner request and its successful local receipt, never just matching words.
export async function recentReminderCommands(repository, memory, botId, runId) {
  const rows = await repository.listChatMessages(botId, { limit: 64 });
  const valid = row => row.botId === botId && row.runId && row.runId !== runId && !row.dryRun
    && !row.tainted && !row.partial && !row.streaming && !row.metadata?.error && !row.metadata?.tainted
    && !row.metadata?.source && !row.metadata?.channelId && !row.metadata?.partial && !row.metadata?.streaming;
  const receipts = new Set(rows.filter(row => row.role === 'assistant' && valid(row)
    && row.metadata?.beat === 'direct' && row.metadata.route === 'local' && row.metadata.localOnly).map(row => row.runId));
  const topics = new Map();
  for (const row of rows) {
    if (row.role !== 'user' || !receipts.has(row.runId) || !valid(row) || row.metadata?.replyTo
      || row.attachments?.length || row.metadata?.attachments?.length || !topicReminderCommand(row.text)
      || !canReuseChatMessage(row, botId, memory)) continue;
    const request = parseReminder(row.text);
    if (request?.explicit) topics.set(row.runId, request.topic);
  }
  return topics;
}

// Fetch the legacy proof only for a possible unmarked cue or history hit.
// Share one lookup across cue, graph and episode recall for this prompt.
export function reminderRunLookup(repository, memory, botId, runId) {
  if (!repository?.listChatMessages) return;
  let lookup;
  return () => lookup ??= recentReminderCommands(repository, memory, botId, runId)
    .then(topics => new Set(topics.keys()));
}

// Use the same scoped, read-only projection as the owner's Memory panel.
// The matcher can retire a trigger while checking it, so do not run it here.
export function listTopicReminders(ctx) {
  if (!ctx.memory.sqliteStore?.listArmedProspectiveTriggers) throw new Error('Reminders unavailable');
  const ru = /[а-яё]/iu.test(ctx.userText);
  const items = active(ctx);
  const lines = items.slice(0, 8).map(item => {
    const label = item.explicit ? (ru ? 'По просьбе' : 'Requested') : (ru ? 'Из беседы' : 'Inferred');
    const literal = item.text.replace(/[\\[\]_*~|\x60]/gu, '\\$&');
    return '- ' + label + ' — ' + literal;
  });
  const title = items.length
    ? (ru ? 'Активные напоминания по теме в этом чате' : 'Active topic reminders in this chat') + ' (' + items.length + ')'
    : ru ? 'В этом чате нет активных напоминаний по теме.' : 'There are no active topic reminders in this chat.';
  const more = items.length > lines.length && (ru ? 'Остальные — в разделе «Память» → «Напоминания по теме».'
    : 'See the rest under Memory → Topic reminders.');
  const schedule = ru ? 'Задачи по времени проверьте отдельно в расписании бота или календаре.'
    : 'Check the bot’s schedule or your calendar separately for timed tasks.';
  return { text: [title, lines.join('\n'), more, schedule].filter(Boolean).join('\n\n') };
}

function cancel(ctx, subject, ru) {
  const targets = active(ctx).filter(item => {
    const { task, topic } = parseReminder(item.text);
    const object = task.replace(/^\S+ (?:my |the )?/iu, '');
    return [task, topic, object].some(part => part && reminderPhrase(part) === reminderPhrase(subject));
  });
  if (targets.length !== 1 || !targets[0].explicit) return { text: ru
    ? 'Не удалось выбрать одно напоминание. Проверьте список «Память» → «Напоминания по теме».'
    : 'I could not identify a single reminder. Check Memory → Topic reminders.' };
  const { id } = targets[0];
  const store = ctx.memory.sqliteStore;
  store.updateProspectiveTriggerStatus(id, 'cancelled');
  if (store.getProspectiveTrigger(id)?.status !== 'cancelled') throw new Error('Unconfirmed cancellation');
  return { changed: true, text: ru ? 'Отменил напоминание по этой теме.' : 'I cancelled that topic reminder.' };
}

function save(ctx, request, ru) {
  const { memory, bot, runId, userText, now } = ctx;
  const exists = active(ctx).some(item => {
    if (!item.explicit) return false;
    const saved = parseReminder(item.text);
    return reminderPhrase(saved.topic) === reminderPhrase(request.topic)
      && saved.task.toLowerCase() === request.task.toLowerCase();
  });
  if (exists) return { text: ru ? 'Такое напоминание уже есть в этом чате.' : 'That reminder is already active in this chat.' };

  const turn = memory._writeTurn({ bot, runId, userText, now, source: 'user_chat', trustedUserText: true, localReminder: true });
  const saved = active(ctx).find(item => item.explicit && item.text === request.summary);
  if (turn.skipped || turn.extractedCount !== 1 || !saved
    || memory.sqliteStore.getProspectiveTrigger(saved.id)?.payload?.localOnly !== true) {
    throw new Error('Unconfirmed reminder');
  }
  return { changed: true, text: ru
    ? 'Напомню ' + request.task + ', когда мы вернёмся к этой теме в чате. Напоминание действует 30 дней.'
    : 'I’ll remind you to ' + request.task.replace(/\bmy\b/giu, 'your') + ' when this topic comes up in this chat. The reminder is active for 30 days.' };
}

export function topicReminderCommand(prompt) {
  if (typeof prompt !== 'string' || prompt.length > 240 || /[\r\n]/u.test(prompt)) return null;
  const query = prompt.trim().replace(/[.!?]$/u, '').replace(/ +/gu, ' ');
  if (LIST_RU.test(query) || LIST_EN.test(query)) return listTopicReminders;
  // Only for routing. The original, unshortened text must still pass the
  // memory gate. An opt-out gets an honest refusal instead of a promise.
  const text = prompt.trim().replace(OPT_OUT, '').replace(/[.!]$/u, '').replace(/ +/gu, ' ')
    .replace(/^don['’]t remind me /iu, 'do not remind me ');
  if (!/^[\p{L}][\p{L}, -]+$/u.test(text) || EXTRA.test(text) || TIME.test(text)) return null;
  const cancellation = CANCEL_RU.exec(text) ?? CANCEL_EN.exec(text);
  if (cancellation && !text.includes(',')) {
    const subject = cancellation[1] ?? cancellation[2];
    return ctx => cancel(ctx, subject, CANCEL_RU.test(text));
  }
  const request = parseReminder(text);
  if (!request?.explicit || request.summary !== text || !request.action.length
    || !/^[\p{L} -]+$/u.test(request.topic) || !/^[\p{L} -]+$/u.test(request.task)
    || !request.task.includes(' ') || request.task.split(' ').length > 10 || request.topic.split(' ').length > 8) return null;
  const ru = /напомни/iu.test(text);
  if (ru ? !/^[а-яё]+(?:ть|ться|ти|чь) /iu.test(request.task)
    : !/\bremind me to /iu.test(text) && !/^remind me, .+, to /iu.test(text)) return null;
  return ctx => save(ctx, request, ru);
}
