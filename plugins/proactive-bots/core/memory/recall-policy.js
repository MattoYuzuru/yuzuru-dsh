// Use only the authorized candidates returned by the existing indexes. Never
// compute corpus frequencies over a broader set of bots, slices or routes.
const OTHER_SUBJECT = /^(?:(?:he|she|they|он|она|они)\s|(?:my|мой|моя|наш|наша)\s+(?:friend|sister|brother|colleague|coworker|partner|manager|друг|подруга|брат|сестра|коллега|партнер)(?!\p{L})|[\p{L}-]+(?:['’]s|\s+(?:has|uses|owns|bought|wears|chose|prefers|любит|использует|купил[аи]?|носит|выбрал[аи]?|предпочитает))(?!\p{L}))/iu;
const SELF_SUBJECT = /^(?:i|we|я|мы)(?!\p{L})/iu;
const OWNS = /(?:^|[^\p{L}])(?:my|mine|мо(?:й|я|е|и|его|ему|ей|ю|их|им|ем|ими))(?!\p{L})/u;
const THIRD = /(?:['’]s|\b(?:friend|sister|brother|colleague|coworker|partner|manager|his|her|their)\b|(?:друг|подруг|брат|сестр|коллег|партнер)[а-я]*)/u;
const UNCERTAIN = /[\d"'«»“”<>\x60]|(?:^|[^\p{L}])(?:not|instead|maybe|perhaps|or|if|actually|не|вместо|или|может|если|ли)(?!\p{L})/iu;
const DESCRIPTORS = new Set(('size price cost amount many much times number name color colour kind type ' +
  'размер цен цена стоимость номер сколько цвет тип марка сорт').split(' '));

export function aboutOwner(query) {
  return OWNS.test(query) && !THIRD.test(query.replace(/^(?:what|where|when|who|how)['’]s\s/u, ''));
}

export function ownerObservations(text) {
  return text.split(/(?<=[.!?])\s+/u)
    .filter(sentence => SELF_SUBJECT.test(sentence) || !OTHER_SUBJECT.test(sentence)).join(' ');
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
    // Smooth inverse document frequency so an unusual topic outweighs
    // generic shared words. Ties still use the observation time and ID.
    for (const term of row.matches) {
      row.score += 6 * Math.log((rows.length + 1) / (count.get(term) + 1));
    }
  }
  return candidates.sort((a, b) => b.score - a.score
    || String(b.at).localeCompare(String(a.at)) || a.id.localeCompare(b.id));
}
