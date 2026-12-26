import { extractReminderFacts } from '../governor/contextual-reminders.js';
import { sha256Hex } from '../shared/hash.js';

// Conservative local extraction. Questions, quoted material, examples and code are
// observations, never assertions by the user. No model or remote service is needed.
const RULES = [
  ['name_is', 'person', /^(?:меня (?:теперь )?зовут|мо[её] имя(?: —|:)?|my name is|call me)\s+([\p{L}][\p{L}' -]{0,48})$/iu],
  ['lives_in', 'place', /^(?:я (?:теперь )?(?:живу|переехал[аи]?) в|i (?:now )?(?:live in|moved to))\s+(.+)$/iu],
  ['works_at', 'organization', /^(?:я (?:теперь )?работаю (?:в|на)|i (?:now )?work (?:at|for))\s+(.+)$/iu],
  ['studies_at', 'organization', /^(?:я (?:теперь )?учусь(?: в| на)?|мой вуз(?: —|-|:)?|мой университет(?: —|-|:)?|i study at|my university is)\s+(.+)$/iu, 'study'],
  ['timezone_is', 'place', /^(?:мой часовой пояс|my time ?zone)(?: is| —|:)?\s+(.+)$/iu],
  ['relationship', 'person', /^(?:моя девушка|мой парень|моя жена|мой муж|мой друг|моя подруга|my girlfriend|my boyfriend|my wife|my husband)\s+(.+)$/iu],
  ['prefers', 'preference', /^(?:(?:я )?(?:теперь )?(?:предпочитаю|люблю)|мне нравится|i (?:now )?(?:prefer|like|love))\s+(.+)$/iu],
  ['dislikes', 'preference', /^(?:(?:я )?(?:(?:больше )?не (?:люблю|ем|предпочитаю)|ненавижу)|мне (?:больше )?не нравится|i (?:dislike|hate|(?:don't|do not|no longer) (?:like|prefer|eat)))\s+(.+)$/iu],
  ['works_on', 'project', /^(?:(?:я )?работаю над|мой проект(?: —|-|:)?|i am working on|i'm working on|my project is)\s+(.+)$/iu, 'project'],
  ['academic_event', 'commitment', /^(?:у меня |мой |my |i have (?:an? )?)?((?:экзамен|зач[её]т|дедлайн|exam|deadline)\s+.+)$/iu, 'study'],
];
const PINNED = new Set(['name_is', 'lives_in', 'timezone_is', 'stated_fact', 'studies_at']);
const NO_MEMORY = /(?:не (?:запоминай|сохраняй|записывай)|без сохранения|don['’]t (?:store|save|remember)|do not (?:store|save|remember)|off the record|\[REDACTED|(?:пароль|токен|секретный ключ|пин[- ]?код|код (?:подтверждения|из смс)|password|passphrase|api[ _-]?key|access[ _-]?token|secret[ _-]?key|one[- ]time code|seed phrase)(?:\s+(?:это|is))?[\s:=—-]+\S+)/iu;
// A one-turn opt-out must win even if it follows a long pasted document.
// "Don't store" alone prevents capture but may still ask about older records.
const BYPASS = /(?:^|[^\p{L}\p{N}])(?:off[ -]the[ -]record|(?:without (?:using )?|(?:do not|don['’]t|never) (?:use|read|access|consult) )(?:any |the |my |your |saved |stored |long[- ]term )*(?:memory|memories|chat history)|без (?:использования )?(?:(?:моей|твоей|долговременной|сохран[её]нной) )?памяти|не (?:используй(?:те)?|читай(?:те)?|учитывай(?:те)?) (?:(?:мою|свою|долговременную|сохран[её]нную) )?(?:память|историю (?:чата|переписки))|не обращай(?:ся|тесь) к памяти)(?![\p{L}\p{N}])/iu;

export function shouldBypassMemory(text) {
  return BYPASS.test(String(text ?? '').normalize('NFKC').replace(/\s+/gu, ' '));
}

export function shouldSkipMemory(text) {
  return shouldBypassMemory(text) || NO_MEMORY.test(String(text ?? '').normalize('NFKC').replace(/\s+/gu, ' '));
}

function normalized(text) {
  return text.toLowerCase().normalize('NFKC').replaceAll('ё', 'е').replace(/\s+/g, ' ').trim();
}

// Only an explicitly named deadline with a separated date/time can close the
// previous slot. Exams, unrelated events and prose retain independent records.
function deadlineSlot(value) {
  const match = /^(?:дедлайн|deadline)\s+(?:(?:по|для|for)\s+)?([\p{L}\p{N}][\p{L}\p{N} _.-]{0,80}?)(?:\s*:\s+|\s+[—–-]\s+)(.+)$/u.exec(normalized(value));
  if (!match || !/\d/u.test(match[2])) return null;
  return deadlineKey(match[1]);
}

function deadlineKey(name) {
  return name && /\p{L}/u.test(name) ? 'deadline:' + sha256Hex(name.trim()) : null;
}

export function requestedDeadline(query) {
  const match = /^(?:(?:when is|what is|what['’]s|remind me(?: of)?) (?:my |the )?deadline for|(?:когда|какой|напомни) (?:у меня |мне |мой )?дедлайн (?:по|для)) ([\p{L}\p{N}][\p{L}\p{N} _.-]{0,80}?)\s*[?.!]*$/u.exec(normalized(query));
  return deadlineKey(match?.[1]);
}

function fact(relation, kind, value, summaryText, domainSlice = 'personal') {
  const polarity = relation === 'dislikes' ? 'negative' : 'positive';
  const exclusivityKey = kind === 'preference' ? 'preference:' + sha256Hex(normalized(value))
    : relation === 'academic_event' ? deadlineSlot(value) : null;
  return {
    relation, kind, value, domainSlice, polarity, exclusivityKey, summaryText,
    canonicalName: value.slice(0, 120), decayClass: PINNED.has(relation) ? 'PinnedHard' : 'Semantic',
  };
}

export function extractUserFacts(text) {
  if (shouldSkipMemory(text) || /[\x60<>]|(?:^|\n)\s*>/u.test(text)) return [];
  const facts = new Map();
  function add(record) {
    // Repeating the first value after a correction is still the latest
    // statement. Map.set alone retains the first insertion position.
    const key = record.relation + ':' + normalized(record.value ?? record.summaryText);
    facts.delete(key);
    facts.set(key, record);
  }
  for (const raw of String(text ?? '').slice(0, 8000).split(/(?<=[.!?])\s+|[\n;]+/u)) {
    if (facts.size >= 12) break;
    let sentence = raw.trim().replace(/[.!]+$/u, '').trim();
    if (!sentence || sentence.length > 300 || sentence.includes('?')) continue;
    const prefix = /^(?:запомни(?:,? что)?|remember(?: that)?|исправление|поправка|correction)[,:\s]+/iu;
    const explicit = prefix.test(sentence);
    sentence = sentence.replace(prefix, '').trim();
    if (/^(?:что|как|где|почему|who|where|why|what|how|if|если|например|допустим|suppose|pretend|imagine)(?:\s|$)/iu.test(sentence)
      && !/(?:remind me|напомни)/iu.test(sentence)) continue;
    const reminders = extractReminderFacts(sentence);
    if (reminders.length) {
      for (const entry of reminders) add(entry);
      continue;
    }
    if (/[«»"“”]/u.test(sentence)) continue;
    const parts = sentence.split(/(?:,\s*(?:а |но )?|\s+(?:и|and)\s+)(?=(?:я |мне |меня |мо[йяеё] |i |my |(?:не )?люблю |предпочитаю ))/iu);
    for (const part of parts) {
      if (facts.size >= 12) break;
      let found = false;
      for (const [relation, kind, pattern, slice] of RULES) {
        const match = pattern.exec(part);
        if (!match) continue;
        const value = match[1].trim();
        if (value && value.length <= 180) add(fact(relation, kind, value, part, slice));
        found = true;
        break;
      }
      if (!found && explicit && part.length >= 3 && part.length <= 240) add(fact('stated_fact', 'observation', part, part));
    }
  }
  return [...facts.values()];
}

export function autoEntityId(botId, entry, trustTier) {
  return 'ent_auto_' + sha256Hex([
    botId, trustTier, entry.relation, normalized(entry.value ?? entry.summaryText),
  ]).slice(0, 32);
}
