import { aboutOwner, ownerObservations } from '../memory/recall-policy.js';
import { exactClaim } from '../memory/recall-updates.js';
import { shouldBypassMemory } from '../memory/fact-extractor.js';
import { savedStatementCommand } from '../memory/saved-command.js';
import { canReuseChatMessage } from '../shared/chat-reply.js';
import { recentReminderCommands } from '../governor/reminder-command.js';
import { reminderPhrase } from '../governor/contextual-reminders.js';
import { chatIntent } from './chat-intent.js';
import { memoryRequester } from '../memory/route-policy.js';

// A short personal statement is not a request to invoke an integration.
// Keep live status, administrative questions and compound tasks on the
// ordinary execution path. A claim here is neither stored nor authorized
// by this classifier. Normal recall and ingestion policies still apply.
const question = /^(?:(?:какой|какая|какое|какие)(?: сейчас| теперь)? (?:мой|моя|моё|мое|мои)|what(?: is| are|['’]s) my(?: current)?) [\p{L}\d'-]+(?: [\p{L}\d'-]+){0,6}\??$/iu;
const statement = /^(?:мой|моя|мо[её]|мои|my) [\p{L}\d '-]+ (?:—|-|is|are) [\p{L}\d '-]+[.!]?$/iu;
const outside = /(?:^|[^\p{L}])(?:и|затем|ещё|мне|сегодня|завтра|накануне|следующ\p{L}*|ближайш\p{L}*|расписани\p{L}*|встреч\p{L}*|календар\p{L}*|баланс\p{L}*|плат[её]ж\p{L}*|сч[её]т\p{L}*|заказ\p{L}*|письм\p{L}*|модел\p{L}*|лимит\p{L}*|подписк\p{L}*|устройств\p{L}*|аккаунт\p{L}*|тариф\p{L}*|статус\p{L}*|онлайн|курс\p{L}*|ищи|открой|прочитай|узнай|покажи|сделай|запусти|запиши|обнови|поменяй|and|then|also|next|upcoming|today|tomorrow|online|schedules?|calendar|meetings?|balance|payments?|orders?|mails?|messages?|models?|limits?|devices?|subscriptions?|accounts?|status|open|read|fetch|lookup|run|update|change|show|send|save|mcp|api|dsh|harness)(?!\p{L})/iu;

export function conversationFact(text) {
  if (typeof text !== 'string' || text.length > 180 || shouldBypassMemory(text)) return null;
  const clean = text.trim().normalize('NFKC').toLowerCase();
  if (outside.test(clean) || !aboutOwner(clean)) return null;
  if (question.test(clean)) return 'question';
  if (!statement.test(clean) || ownerObservations(clean) !== clean) return null;
  const claim = exactClaim(clean);
  return claim?.slot && !claim.amended ? 'statement' : null;
}

// An elliptical question can refer to an assignment, calendar or account.
// Narrow it only when the most recent exchange is a verified local command
// and its own user message can still be reused in the active scope.
const followUp = /^(?:(?:а |и )?(?:что (?:у меня |там )?(?:сейчас|теперь)(?: у меня)?|како(?:й|е)(?: у меня)? (?:сейчас|теперь))|(?:and )?what(?: do I have| is it|['’]s mine)? now)\??$/iu;

// Only a standalone invitation to continue a conversation. Match the entire
// topic, including its qualifiers, against a recent local owner request.
const conversation = /^(?:(?:what|how) about|(?:(?:can|could|shall) we|let['’]s) (?:discuss|talk about|revisit)|(?:а )?(?:что (?:там )?(?:с|по)|как насч[её]т)|(?:давай )?(?:обсудим|поговорим о|верн[её]мся к)) ([\p{L}-]+(?: [\p{L}-]+){0,7})[.?!]?$/iu;
const topicKey = text => reminderPhrase(text).replace(/^(?:the|a|an) /u, '');

export async function previousFactQuestion(text, repository, memory, botId, runId) {
  if (typeof text !== 'string' || text.length > 96 || !memory || !repository?.listChatMessages) return null;
  const prompt = text.trim();
  const topic = conversation.exec(prompt)?.[1];
  if (!topic && (text.length > 56 || !followUp.test(prompt))) return null;
  if (topic && (outside.test(prompt) || chatIntent(prompt) || shouldBypassMemory(prompt))) return null;
  try {
    // Receipts are localOnly, so the model's ordinary history omits them.
    // Classify locally. Never pass the receipt or the request to the model.
    if (topic) {
      const key = topicKey(topic);
      const bot = await repository.getBot(botId);
      if (bot?.id !== botId || bot.status !== 'active' || bot.governance?.defaultMode === 'dry_run' ||
        !memory.dendrem?.canRead(memoryRequester(bot), { compartment: 'PERSONAL_PRIVATE', domainSlice: 'personal' })) return null;
      const topics = await recentReminderCommands(repository, memory, botId, runId);
      for (const saved of topics.values()) {
        if (key && key === topicKey(saved)) return 'conversation';
      }
      return null;
    }
    const rows = await repository.listChatMessages(botId, { limit: 12 });
    const answer = rows.findLast(row => row.runId !== runId && ['user','assistant','call_summary'].includes(row.role));
    if (answer?.role !== 'assistant' || !answer.runId || answer.botId !== botId || answer.dryRun || answer.tainted
        || answer.partial || answer.streaming || answer.metadata?.source || answer.metadata?.channelId
        || answer.metadata?.route !== 'local' || !answer.metadata.localOnly || answer.metadata.error) return null;
    const source = rows.find(row => row.runId === answer.runId && row.role === 'user');
    if (!source || source.dryRun || source.tainted || source.metadata?.source || source.metadata?.channelId
        || !canReuseChatMessage(source, botId, memory) || !savedStatementCommand(source.text)) return null;
    return 'question';
  } catch { return null; }
}

export const factInstruction = kind => kind === 'statement'
  ? 'The user is sharing a fact. Acknowledge it briefly in their language. Do not promise durable storage, call a tool or take action.'
  : kind === 'conversation'
    ? 'Continue the conversation about the requested topic using the supplied context. If needed, ask which part to discuss. No tools or other sources are needed.'
  : kind === 'question'
    ? 'Answer from the supplied conversation and memory alone. Match the exact subject. A corrected or withdrawn value is not current. If the current value is unknown, briefly say so. Do not offer to look it up, request account numbers, credentials or other identifying details, or claim to have checked an external system. No tools or other sources are needed. Match the language of the current question unless the owner has selected a different language.'
    : '';
