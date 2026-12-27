// Use only the authorized candidates returned by the existing indexes. Never
// compute corpus frequencies over a broader set of bots, slices or routes.
const OTHER_SUBJECT = /^(?:(?:he|she|they|он|она|они)\s|(?:my|мой|моя|наш|наша)\s+(?:friend|sister|brother|colleague|coworker|partner|manager|друг|подруга|брат|сестра|коллега|партнер)(?!\p{L})|[\p{L}-]+(?:['’]s|\s+(?:has|uses|owns|bought|wears|chose|prefers|любит|использует|купил[аи]?|носит|выбрал[аи]?|предпочитает))(?!\p{L}))/iu;
const SELF_SUBJECT = /^(?:i|we|я|мы)(?!\p{L})/iu;
const OWNS = /(?:^|[^\p{L}])(?:my|mine|i|we|our|ours|я|меня|мы|нас|нам|наш(?:а|е|и|у|ей|им|их|его|ему|ем|ими)?|мо(?:й|я|е|и|его|ему|ей|ю|их|им|ем|ими))(?!\p{L})/u;
const THIRD = /(?:['’]s|\b(?:friend|sister|brother|colleague|coworker|partner|manager|his|her|their)\b|(?:друг|подруг|брат|сестр|коллег|партнер)[а-я]*)/u;
const UNCERTAIN = /[\d"'«»“”<>\x60]|(?:^|[^\p{L}])(?:not|instead|maybe|perhaps|or|if|actually|не|вместо|или|может|если|ли)(?!\p{L})/iu;
const DESCRIPTORS = new Set(('size price cost amount many much times number name color colour kind type ' +
  'размер цен цена стоимость номер сколько цвет тип марка сорт').split(' '));
const IMAGINED = /^(?:if |suppose |imagine |pretend |for example|what if|maybe |perhaps |если |например|представь|допустим|возможно|наверное|может быть)/u;
const QUOTED_SOURCE = /(?:said|wrote|asked|говорил[аи]?|сказал[аи]?|написал[аи]?|спросил[аи]?)[:, ]/iu;
const ADVICE = /(?:^|[^\p{L}])(?:did you (?:previously |last )?(?:say|recommend|suggest|tell|give|advise|write|propose|mention|send|list|name)|you (?:previously |once |earlier )?(?:recommended|suggested|told me|gave me|advised|proposed|mentioned|sent me|wrote)|your (?:earlier|previous|last) (?:answer|advice|reply|recommendation|suggestion)s?|ты (?:(?:тогда|мне|раньше|уже|ранее|в прошлый раз) ){0,3}(?:(?:по)?советовал|предлагал|предложил|рекомендовал|сказал|дал|отвечал|ответил|прислал|назвал|упоминал|писал)[аи]?)(?!\p{L})/u;

// Past advice is a request for the previous response even when the question
// contains no first-person pronoun. Present-tense requests stay out.
const withoutQuotes = query => query.replace(/«[^»]*»|“[^”]*”|"[^"]*"|\x60[^\x60]*\x60/gu, ' ');

export function recallsAdvice(query) {
  return ADVICE.test(withoutQuotes(query));
}

export function explicitlySearchesHistory(query) {
  return /(?:^|[^\p{L}])(?:поищи|посмотри|найди|проверь|загляни) (?:в |по )?(?:наш(?:ем|ей|и|их) )?(?:переписк[еу]|чате?|сообщения[х]?|истори[ию] (?:чата|переписки|сообщений))(?!\p{L})/u
    .test(withoutQuotes(query));
}

// Extra room for an already requested history. This does not turn a quoted
// instruction or an ordinary personal question into a transcript search.
export function requestsHistoryDetail(query) {
  return /(?:^|[^\p{L}])(?:вспомни(?:те)?|переписк[аеуи]|recall|remember|conversation|chat history)(?!\p{L})/u
    .test(withoutQuotes(query));
}

// Querying the owner's own words must not silently turn the assistant's
// suggestion into an observation. A prior question also is not a statement.
export function priorSpeech(query) {
  const author = /(?:^|[^\p{L}])(?:я (?:(?:тебе|вам|раньше|уже|ранее|тогда|вчера) ){0,3}(спрашивал|спросил|просил|рассказывал|рассказал|говорил|сказал|писал|упоминал|сообщал|написал)а?|(?:did i |i (?:previously |earlier )?)(ask(?:ed)?|wrote|write|tell|told|mention(?:ed)?|say|said|describe(?:d)?))(?!\p{L})/u.exec(withoutQuotes(query));
  if (!author) return null;
  return /^(?:ask|спраш|спрос|проси)/u.test(author[1] ?? author[2]) ? 'question' : 'statement';
}

export function aboutOwner(query) {
  return OWNS.test(query) && !THIRD.test(query.replace(/^(?:what|where|when|who|how)['’]s\s/u, ''));
}

export function ownerObservations(text) {
  return text.split(/(?<=[.!?;])\s+/u)
    .filter(raw => {
      // Instructions to save a claim do not identify its subject. The graph
      // extractor strips this prefix but an episode retains the original.
      const sentence = raw.replace(/^(?:запомни(?:,? что)?|remember(?: that)?|исправление|поправка|correction)[,:\s]+/iu, '');
      return !IMAGINED.test(sentence.toLowerCase()) && !/^У (?!меня |нас )\p{Lu}/u.test(sentence)
        && !QUOTED_SOURCE.test(sentence) && !/^[>«"“\x60]/u.test(sentence)
        && (SELF_SUBJECT.test(sentence) || !OTHER_SUBJECT.test(sentence));
    }).join(' ');
}

// A mixed turn must first match on its assertions alone. A follow-up seeking
// advice can be shown WITH its question label but never supply a matching term.
// Reject alternatives, numeric guesses, quotations and ambiguous questions.
export function contextualQuestion(text) {
  if (/[<>\x60"«»“”]/u.test(text)) return false;
  const questions = text.split(/(?<=[.!?])\s+/u).filter(s => s.includes('?'));
  return questions.length > 0 && questions.every(s => !UNCERTAIN.test(s)
    && /^(?:can you|could you|would you|do you have|any|how can|what are|what do you|where can|how do|можешь|можете|подскажешь|есть|как мне|какие|что посоветуешь)(?!\p{L})/iu.test(s));
}

export function rankEvidence(rows, intent) {
  if (intent.advice && !rows.some(row => row.reply)) return [];
  // Repeated episode headings can identify speakers in an imported transcript.
  // Use them only with explicit names and first-person speech in this authorized
  // result set. A title never promotes the speaker to the authenticated owner.
  const repeated = new Map(), requested = new Set();
  if (intent.history && intent.names?.size) {
    for (const { speaker, firstPerson } of rows) {
      if (!speaker || !intent.names.has(speaker)) continue;
      const rec = repeated.get(speaker) ?? { count: 0, self: false };
      rec.count++;
      rec.self ||= firstPerson;
      if (rec.count >= 2 && rec.self) requested.add(speaker);
      repeated.set(speaker, rec);
    }
  }
  if (requested.size) rows = rows.filter(row => {
    if (!row.speaker || requested.has(row.speaker)) return true;
    // An attributed statement by someone else may refer to this person.
    // A competing first-person story or a question is not their statement.
    return !row.firstPerson && !row.question && row.matches.some(t => requested.has(t));
  });
  const count = new Map();
  for (const row of rows) {
    for (const term of row.matches) count.set(term, (count.get(term) ?? 0) + 1);
  }
  const specific = rows.some(row => row.matches.length >= 2);
  const namedObject = [...intent.topics].some(t => !DESCRIPTORS.has(t));
  const candidates = rows.filter(row => {
    if (row.pin || !intent.topics.size) return true;
    if (!intent.history && intent.names.size && !row.matches.some(t => intent.names.has(t))) return false;
    if (!intent.history && namedObject && row.matches.every(t => DESCRIPTORS.has(t))) return false;
    if (intent.history && row.titleOnly && intent.topics.size > 1 && row.matches.length === 1) return false;
    if (specific && row.matches.length === 1) {
      // A repeated speaker name or folder label cannot substitute for a
      // second, differentiating term. Keep rare single-topic observations.
      if (row.mixedQuestion || row.titleOnly || count.get(row.matches[0]) > rows.length / 2) return false;
    }
    return true;
  });
  for (const row of candidates) {
    if (intent.advice && row.reply) row.score += 12;
    // Smooth inverse document frequency so an unusual topic outweighs
    // generic shared words. Ties still use the observation time and ID.
    for (const term of row.matches) {
      row.score += 6 * Math.log((rows.length + 1) / (count.get(term) + 1));
    }
  }
  return candidates.sort((a, b) => b.score - a.score
    || String(b.at).localeCompare(String(a.at)) || a.id.localeCompare(b.id));
}
