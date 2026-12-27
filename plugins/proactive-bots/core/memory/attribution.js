// A signed-in author can paste somebody else's conversation. Establish
// boundaries before wrapping, clipping or splitting the message into facts.
const TRANSCRIPT = /(?:^|[\s>])(?:\[?(?:assistant|system|user|dot|бот|ассистент|пользователь|система)\]?\s*[:：]|\[(?:assistant|system|user|бот|ассистент|пользователь|система)\])/iu;
const BLOCK = /(?:^|[\r\n])[\t ]*(?:>|~~~|\x60{3})/u;
// A sentence boundary inside a quotation could otherwise turn its middle
// sentence into a first-person fact. A single quoted product name is fine.
const CLOSE = new Map([['«', '»'], ['“', '”'], ['„', '“'], ['"', '"']]);

export function hasBorrowedSpeech(text) {
  const raw = String(text ?? '').normalize('NFKC');
  if (TRANSCRIPT.test(raw) || BLOCK.test(raw)) return true;
  const ends = [];
  for (const match of raw.matchAll(/[«»“”"„\r\n]|[.!?;]\s/gu)) {
    const token = match[0];
    if (token === ends.at(-1)) ends.pop();
    else if (CLOSE.has(token)) ends.push(CLOSE.get(token));
    else if (ends.length) return true;
  }
  return false;
}

// Keep the full turn for explicit history. Splitting off only its middle
// sentence would present a hypothetical or withdrawn edit as authoritative.
const EDIT = /(?:^|[\s:])(?:correction|update|поправка|уточнение|исправление|обновление)(?:\s|[.:,—!-])/iu;
const EXAMPLE = /(?:^|[.!?]\s+)(?:suppose|imagine|pretend|for example|what if|например|представь|допустим|что если)(?!\p{L})/iu;
const DISOWNED = /(?:^|[.!?]\s+)(?:ignore that|disregard that|i take (?:that|it) back|это ошибка|не учитывай это|отзываю поправку|беру (?:слова|это) обратно)(?:[,!.?]|$)/iu;

export function disownedRevision(text) {
  return EDIT.test(text) && (EXAMPLE.test(text) || DISOWNED.test(text));
}
