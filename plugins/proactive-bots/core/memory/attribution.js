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
