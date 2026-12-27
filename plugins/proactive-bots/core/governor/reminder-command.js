import { listContextualReminders, parseReminder, reminderPhrase } from './contextual-reminders.js';

// Accept one standalone request. Leave dates, recipient/format qualifiers,
// quoted examples, follow-up actions and compound tasks to ordinary chat.
const EXTRA = /(?:^|[\s,])(?:и|или|но|а|ещё|еще|затем|сейчас|также|только|телеграм\p{L}*|and|or|but|then|also|now|only|telegram)(?=[\s,]|$)/iu;
const TIME = /(?:^|[\s,])(?:сегодня|завтра|послезавтра|утром|вечером|полдень|полночь|через|кажд\p{L}+|понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье|недел\p{L}*|минут\p{L}*|час\p{L}*|таймер|ежедневно|today|tonight|tomorrow|noon|midnight|every|daily|weekly|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hours?|minutes?|weeks?|days?)(?=[\s,]|$)/iu;
const CANCEL_RU = /^(?:(?:больше )?не напоминай(?: мне)?(?: больше)?|(?:отмени|сними) напоминание) (?:(?:про|об?) |(?=[а-яё]+(?:ть|ться|ти|чь) ))(.+)$/iu;
const CANCEL_EN = /^(?:cancel (?:the |my )?(.+) reminder|(?:cancel (?:the |my )?reminder|stop reminding me|do not remind me)(?: about| to) (.+))$/iu;
const OPT_OUT = /^(?:без памяти|не сохраняй|не запоминай|without memory|do not save|off the record)[.,! ]+|[.,! ]+(?:без памяти|не сохраняй|не запоминай|without memory|do not save|off the record)[.!]?$/iu;

function active({ memory, bot, now }) {
  return listContextualReminders({ store: memory.sqliteStore, dendrem: memory.dendrem, bot, now });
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
