const WORD = /[\p{L}\p{N}\p{M}_]/u;
const NEGATION = /(?:^|[^\p{L}\p{N}_])(?:не|нет|ни|без|no|not|never|without)(?=$|[^\p{L}\p{N}_])/iu;
const UNSAFE_TERM = /[\\/`$=<>\n\r]|(?:https?:|www\.)/iu;
const PURE_NUMBER = /^[\d.,:%+-]+$/;

const DOT_TOKEN_RE = /^[\p{L}\p{N}_.-]+\.[a-z]{1,8}(?:[:;,.)]|$)/iu;
const TRAILING_PUNCT_RE = /[:;,.)]+$/;

function splitProtectedRanges(text) {
  const hard = [];
  const soft = [];
  for (const match of text.matchAll(/```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)/g)) hard.push([match.index, match.index + match[0].length]);
  for (const match of text.matchAll(/[^\n]*(?:\n|$)/g)) {
    if (!match[0]) continue;
    if (/^\s*(?:[$>]|\/\S|(?:sudo|git|npm|pnpm|yarn|node|python\d*|bash|sh|curl|wget|rm|cp|mv|cd|ls|cat|echo|docker|kubectl)\b)/iu.test(match[0])) {
      hard.push([match.index, match.index + match[0].length]);
    }
  }
  for (const match of text.matchAll(/\S+/gu)) {
    const token = match[0];
    if (PURE_NUMBER.test(token) || /[\\/]|https?:|www\.|^--/iu.test(token)) {
      hard.push([match.index, match.index + token.length]);
    } else if (DOT_TOKEN_RE.test(token)) {
      const trimmedLen = token.replace(TRAILING_PUNCT_RE, '').length;
      soft.push([match.index, match.index + Math.max(1, trimmedLen)]);
    }
  }
  return { hard, soft };
}

function mergeSpans(spans) {
  const merged = [];
  for (const span of spans.sort((a, b) => a[0] - b[0])) {
    const previous = merged.at(-1);
    if (previous && span[0] <= previous[1]) previous[1] = Math.max(previous[1], span[1]);
    else merged.push([...span]);
  }
  return merged;
}

export function protectedRanges(text) {
  const { hard, soft } = splitProtectedRanges(text);
  return [...hard, ...soft];
}

export function safeTerm(value) {
  return value.length >= 2 && /\p{L}/u.test(value) && !UNSAFE_TERM.test(value) && !NEGATION.test(value)
    && !/^(?:--|(?:sudo|git|npm|pnpm|yarn|node|python|bash|sh|curl|wget|rm|cp|mv|cd|docker|kubectl)\s+\S)/iu.test(value);
}

/** Case-insensitive per code point; a fold that changes length keeps the original character. */
export function foldChar(char) { const lower = char.toLocaleLowerCase('und'); return lower.length === char.length ? lower : char; }
export function foldText(text) { let result = ''; for (const char of text) result += foldChar(char); return result; }

/** Case-insensitive whole-word occurrence count of a literal term (no regex built from data). */
export function countTerm(text, term) {
  if (typeof text !== 'string' || typeof term !== 'string' || !term) return 0;
  const haystack = foldText(text), needle = foldText(term);
  let count = 0, index = -1;
  while ((index = haystack.indexOf(needle, index + 1)) !== -1) {
    const before = index > 0 ? Array.from(haystack.slice(Math.max(0, index - 2), index)).at(-1) : '';
    const after = Array.from(haystack.slice(index + needle.length, index + needle.length + 2))[0] ?? '';
    if (!(WORD.test(before) && WORD.test(Array.from(needle)[0])) && !(WORD.test(after) && WORD.test(Array.from(needle).at(-1)))) count++;
  }
  return count;
}

/** Case-insensitive literal, Unicode-aware boundaries, longest match, no regex supplied by users. */
export function normalizeWithEntries(text, entries, { projectId } = {}) {
  if (typeof text !== 'string' || text.length > 1000000) throw new TypeError('Expected bounded text');
  const visible = entries.filter(entry => entry.status === 'confirmed' && (entry.scope.global || (projectId && entry.scope.projectId === projectId)));
  const byAlias = new Map();
  for (const entry of visible) {
    if (!safeTerm(entry.canonical) || entry.kind === 'code_symbol') continue;
    for (const alias of entry.aliases) {
      if (!safeTerm(alias)) continue;
      const key = foldText(alias);
      const old = byAlias.get(key);
      if (old && old.to !== entry.canonical) byAlias.set(key, { ambiguous: true });
      else if (!old) byAlias.set(key, { from: key, to: entry.canonical, entryId: entry.id });
    }
  }
  // A literal trie bounds matching work by text length * longest alias rather
  // than text length * the entire vocabulary. No user value becomes a regex.
  const root = { children: new Map() };
  for (const alias of byAlias.values()) {
    if (alias.ambiguous) continue;
    let node = root;
    for (const char of alias.from) {
      if (!node.children.has(char)) node.children.set(char, { children: new Map() });
      node = node.children.get(char);
    }
    node.alias = alias;
  }
  const { hard, soft } = splitProtectedRanges(text);
  const hardSpans = mergeSpans(hard);
  const softSpans = mergeSpans(soft);
  // Check whether [start, end) overlaps any soft dot-token span; allowed ONLY when the
  // matched alias explicitly contains '.' AND covers every overlapped soft span in full
  // (so "Gemini 4.Neon" / "6.2.Sol" / "chat.jpg" normalize, while "дипсик.js" and "foo.chat.jpg" stay protected).
  const allowedOverSoft = (start, end, aliasFrom) => {
    for (const [sStart, sEnd] of softSpans) {
      if (sEnd <= start) continue;
      if (sStart >= end) break;
      if (!aliasFrom.includes('.') || start > sStart || end < sEnd) return false;
    }
    return true;
  };
  const replacements = [];
  const chunks = [];
  let cursor = 0;
  let last = 0;
  let hardIndex = 0;
  while (cursor < text.length) {
    while (hardSpans[hardIndex]?.[1] <= cursor) hardIndex++;
    const range = hardSpans[hardIndex];
    if (range && range[0] <= cursor) { cursor = range[1]; continue; }
    const before = cursor ? String.fromCodePoint(text.codePointAt(cursor - (/[\uDC00-\uDFFF]/.test(text[cursor - 1]) ? 2 : 1))) : '';
    let node = root;
    let end = cursor;
    let match, matchEnd;
    while (end < text.length) {
      const char = String.fromCodePoint(text.codePointAt(end));
      node = node.children.get(foldChar(char));
      if (!node) break;
      end += char.length;
      if (range && end > range[0]) break;
      if (node.alias && !(WORD.test(before) && WORD.test(Array.from(node.alias.from)[0]))
        && !(WORD.test(String.fromCodePoint(text.codePointAt(end) ?? 32)) && WORD.test(char))
        && allowedOverSoft(cursor, end, node.alias.from)) { match = node.alias; matchEnd = end; }
    }
    if (match) {
      const from = text.slice(cursor, matchEnd);
      // Already the right spelling: nothing to replace and nothing to count as a fix.
      if (from !== match.to) {
        chunks.push(text.slice(last, cursor), match.to);
        replacements.push({ from, to: match.to, entryId: match.entryId, start: cursor, end: matchEnd });
        last = matchEnd;
      }
      cursor = matchEnd;
    } else {
      cursor += text.codePointAt(cursor) > 0xffff ? 2 : 1;
    }
  }
  chunks.push(text.slice(last));
  return { text: chunks.join(''), replacements };
}
