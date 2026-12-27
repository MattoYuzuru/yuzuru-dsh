// Treat a request to consult the transcript as an instruction only at the
// beginning of the user's message. Quotation, code fences, role labels and
// reported speech retain their leading characters. They may contain the same
// words but must not fall through to broad cues such as "our" or "мы".
const start = String.raw`(?:^|[^\p{L}\p{N}_])`;
const end = String.raw`(?![\p{L}\p{N}_])`;
const ruModifier = '(?:(?:наш|мо)(?:ем|им|ей|их|и|ю|у|й)|(?:стар|предыдущ|прошл|ранн|последн)(?:ом|ем|ой|ей|их|ых|им|ым|ие|ые|ую|юю)) ';
const ruPlace = '(?:переписк[еуи]|истори[ию] (?:чата|переписки|сообщений))';
const ruMessages = '(?:чате?|сообщени(?:ях|ям|я))';
// A bare "проверь сообщения" could refer to a compiler's error messages.
const ruTarget = `(?:(?:в |по |на )?(?:${ruModifier}){0,2}${ruPlace}|(?:(?:в |по )(?:${ruModifier}){0,2}|(?:на )?(?:${ruModifier}){1,2})${ruMessages})`;
const ruVerb = '(?:ищи|поищи|посмотри|найди|проверь|загляни|подними|просмотри)(?:те)?';
const ruInfinitive = '(?:искать|поискать|посмотреть|найти|проверить|заглянуть|поднять|просмотреть)';
const ruLink = `(?:,? пожалуйста,?)? ${ruTarget}`;
const ruRequest = `(?:пожалуйста,? )?(?:${ruVerb}|(?:можешь|можете) (?:пожалуйста,? )?${ruInfinitive})${ruLink}`;

const enEarlier = '(?:previous|past|earlier|old|prior|recent)';
const enChat = `(?:(?:our|my|the|this) (?:${enEarlier} )?(?:chat(?![ -]bot)|conversation)(?:s| history)?|(?:chat|conversation) history)`;
const enMessages = `(?:(?:our|my) (?:${enEarlier} )?|(?:the )?${enEarlier} )messages`;
const enTarget = `(?:${enChat}|${enMessages})`;
const enVerb = '(?:search(?: in| through)?|look (?:back )?(?:in|at|through|up)|check|find in|review|recall|go through)';
const enRequest = `(?:(?:can|could|would) you )?(?:please )?${enVerb} ${enTarget}`;

const direct = new RegExp(`^(?:${ruRequest}|${enRequest})${end}`, 'iu');
// A past-tense verb alone may be the owner's own description of a previous
// conversation. Require a third-person subject for this form of reported speech.
const ruReported = '(?:он|она|они|друг|подруга|коллега) (?:искал|поискал|посмотрел|проверил|заглянул|поднял|просмотрел)[аи]?';
const enReported = '(?:he|she|they|friend|colleague)(?: was| were| has| have)? (?:(?:searched|searching)(?: in| through)?|(?:looked|looking) (?:back )?(?:in|at|through|up)|checked|reviewed)';
const embedded = new RegExp(`${start}(?:(?:${ruVerb}|${ruInfinitive}|${ruReported})${ruLink}|(?:${enVerb}|${enReported}) ${enTarget})${end}`, 'iu');

// A refusal anywhere in the complete turn, including after a pasted document,
// takes precedence over a direct request. A bare "history" is ambiguous except
// in a standalone refusal. "Don't search the web" is not a memory preference.
const ruNegative = `(?:не (?:${ruVerb}|(?:поднимай|проверяй|смотри|заглядывай|используй|читай|учитывай|просматривай)(?:те)?|обращай(?:ся|тесь) к)|не (?:надо|нужно|стоит) (?:${ruInfinitive}|смотреть|поднимать|использовать|читать|обращаться к))`;
const enNegative = `(?:(?:do not|don['’]t|never|no need to) (?:${enVerb}|bring up|refer to|use|read|access|consult)|without (?:searching(?: in| through)?|looking (?:back )?(?:in|at|through|up)|checking|reviewing|consulting|using|reading|referring to))`;
const decline = new RegExp(`${start}(?:(?:${ruNegative}|без(?: обращения к| использования)?) (?:${ruTarget}|(?:в |по )?истори[ию](?=$|[,!.?…]))|(?:${enNegative}|without) ${enTarget})${end}`, 'iu');

export function historyIntent(value) {
  const text = String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
  // "I don't recall" is a statement about the speaker's own recollection,
  // not a request to withhold evidence. Leave the actual topic intact.
  const instructions = text.replace(/\b(?:i|we) (?:(?:do not|don['’]t|cannot|can['’]t|can|never) )?recall\b/giu, ' ');
  if (decline.test(instructions)) return { kind: 'decline' };
  const prefix = direct.exec(text);
  if (prefix) {
    // Preserve the actual topic, even when quoted or in another language.
    return { kind: 'search', topic: text.slice(prefix[0].length).replace(/^[\s.,:!?—–-]+/u, '') };
  }
  return { kind: embedded.test(instructions) ? 'mention' : 'none' };
}
