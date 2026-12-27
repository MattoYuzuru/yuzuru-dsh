import { aboutOwner, ownerObservations } from '../memory/recall-policy.js';
import { exactClaim } from '../memory/recall-updates.js';
import { shouldBypassMemory } from '../memory/fact-extractor.js';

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

export const factInstruction = kind => kind === 'statement'
  ? 'The user is sharing a fact. Acknowledge it briefly in their language. Do not promise durable storage, call a tool or take action.'
  : kind === 'question'
    ? 'Answer from the supplied conversation and memory alone. Match the exact subject. A corrected or withdrawn value is not current. If the current value is unknown, say so. No tools or other sources are needed.'
    : '';
