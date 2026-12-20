/**
 * Russian + English Prosodic Clause Chunker & Spoken-Text Sanitizer (`clause-chunker.js`).
 *
 * Features:
 *  - Strips fenced blocks (`dsh-visual`, `mermaid`, `dsh-chart`, `a2ui`, code fences) and
 *    Markdown formatting while preserving natural RU + EN technical prose.
 *  - Streaming fence tracking across arbitrary token deltas (zero JSON/code leaks into TTS).
 *  - Protects RU/EN abbreviations & decimals (`т.д.`, `т.е.`, `г.`, `др.`, `e.g.`, `i.e.`,
 *    `Node.js`, `v0.7.1`, `3.8`, `1.5x`) from premature clause splits.
 *  - 2-tier prosodic policy:
 *      * First clause (TTFA-optimized): eager flush at >= 28 chars on natural punctuation.
 *      * Subsequent clauses (prosody-optimized): sentence boundaries at 60-180 chars
 *        (soft-break at `,` / `—` / `;` if > 180 chars).
 *  - Exact `charStart` / `charEnd` offsets into the spoken turn text for barge-in alignment.
 */

const RU_EN_ABBREV_RE = /(?:^|[\s(«"'\u2014-])(?:т\.д|т\.е|т\.п|т\.к|т\.н|и\s+т\.д|и\s+т\.п|г|гг|др|пр|см|стр|рис|табл|ул|д|кв|руб|коп|тыс|млн|млрд|мин|сек|ч|вв|н\.э|e\.g|i\.e|etc|vs|dr|mr|mrs|ms|prof|inc|ltd|jr|sr|fig|no|vol|approx|st|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\.$/iu;
const SINGLE_INITIAL_RE = /(?:^|[\s(«"'])[A-ZА-ЯЁ]\.$/u;
const WORD_CHAR_RE = /[A-Za-zА-Яа-яЁё0-9_]/u;
const UPPER_CHAR_RE = /^[A-ZА-ЯЁ]/u;
const STRONG_PUNCT = new Set(['.', '!', '?', '…']);
const SOFT_PUNCT = new Set([';', ':', '—', '–', ',']);

/**
 * Remove non-spoken blocks (fenced code/visuals/charts/a2ui, URLs, Markdown syntax)
 * while keeping clean natural Russian + English prose.
 */
export function stripNonSpokenContent(rawText) {
  let text = String(rawText ?? '');
  if (!text) return '';

  // 1. Remove complete fenced blocks (```dsh-visual, ```mermaid, ```dsh-chart, ```a2ui, ```code, ~~~)
  text = text.replace(/(^|\n)[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*(?:```|~~~)[ \t]*(?=\n|$)|$)/g, '$1 ');
  // Also catch inline/unclosed triple-backtick fences anywhere
  text = text.replace(/```[\s\S]*?(?:```|$)/g, ' ');

  // 2. Remove Markdown table separator rows and collapse pipe-heavy table delimiters
  text = text.replace(/^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-{2,}:?[ \t]*\|?[ \t]*$/gm, '');

  // 3. Markdown images & links -> keep human-readable label only
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');

  // 4. Strip bare URLs (http/https/www)
  text = text.replace(/\b(?:https?:\/\/|www\.)[^\s<>()[\]"']+/gi, '');

  // 5. Strip Markdown headings, blockquotes, horizontal rules, list markers
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');
  text = text.replace(/^[ \t]*>[ \t]?/gm, '');
  text = text.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '');
  text = text.replace(/^[ \t]*[-*•][ \t]+/gm, '');

  // 6. Unwrap inline code backticks and emphasis markers without mangling snake_case
  text = text.replace(/`([^`\n]+)`/g, '$1');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  text = text.replace(/__([^_\n]+)__/g, '$1');
  text = text.replace(/~~([^~\n]+)~~/g, '$1');
  text = text.replace(/(^|[\s(«"'])\*([^*\n]+)\*(?=[\s.,!?;:)"'»]|$)/g, '$1$2');
  text = text.replace(/(^|[\s(«"'])_([^_\n]+)_(?=[\s.,!?;:)"'»]|$)/g, '$1$2');

  // 7. Normalize spacing while preserving paragraph newlines
  text = text.replace(/\r\n?/g, '\n');
  text = text.replace(/[ \t]{2,}/g, ' ');
  text = text.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n');
  text = text.replace(/\n{3,}/g, '\n');

  return text.trim();
}

/**
 * Sanitize non-spoken Markdown/code fences and truncate ONLY on a clean sentence/clause boundary
 * (`<= maxChars`, never slicing mid-word or inside broken Markdown syntax).
 */
export function truncateAtSentenceBoundary(rawText, maxChars = 460) {
  const clean = stripNonSpokenContent(rawText).replace(/\s+/g, ' ').trim();
  if (!clean || clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  // 1. Prefer last complete sentence terminator (. ! ? …) >= 40% of budget
  const minPos = Math.floor(maxChars * 0.4);
  for (let i = slice.length - 1; i >= minPos; i--) {
    const ch = slice[i];
    if ((ch === '.' || ch === '!' || ch === '?' || ch === '…') && !isProtectedPeriod(clean, i)) {
      const next = clean[i + 1];
      if (!next || /\s/.test(next)) {
        return slice.slice(0, i + 1).trim();
      }
    }
  }
  // 2. Fall back to clause boundary (; : — ,) >= 50% of budget
  const minClause = Math.floor(maxChars * 0.5);
  for (let i = slice.length - 1; i >= minClause; i--) {
    const ch = slice[i];
    if ((ch === ';' || ch === ':' || ch === '—' || ch === '–' || ch === ',') && (!clean[i + 1] || /\s/.test(clean[i + 1]))) {
      return `${slice.slice(0, i).trim()}.`;
    }
  }
  // 3. Fall back to last whitespace boundary
  const lastSpace = slice.lastIndexOf(' ');
  return lastSpace > 20 ? `${slice.slice(0, lastSpace).trim()}…` : slice.trim();
}

function cleanInlineDelta(segment) {
  let s = String(segment ?? '');
  if (!s) return '';
  // Remove Markdown images/links & bare URLs & emphasis & inline backticks
  s = s.replace(/^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-{2,}:?[ \t]*\|?[ \t]*$/gm, '');
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/\b(?:https?:\/\/|www\.)[^\s<>()[\]"']+/gi, '');
  s = s.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');
  s = s.replace(/^[ \t]*>[ \t]?/gm, '');
  s = s.replace(/^[ \t]*[-*•][ \t]+/gm, '');
  s = s.replace(/`([^`\n]+)`/g, '$1');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  s = s.replace(/__([^_\n]+)__/g, '$1');
  s = s.replace(/~~([^~\n]+)~~/g, '$1');
  s = s.replace(/(^|[\s(«"'])\*([^*\n]+)\*(?=[\s.,!?;:)"'»]|$)/g, '$1$2');
  s = s.replace(/(^|[\s(«"'])_([^_\n]+)_(?=[\s.,!?;:)"'»]|$)/g, '$1$2');
  return s;
}

/**
 * Determine whether index `idx` in `buf` is a protected non-boundary period
 * (abbreviation, decimal, version string, dotted identifier, or non-final ellipsis dot).
 */
export function isProtectedPeriod(buf, idx) {
  if (buf[idx] !== '.') return false;

  // Inside ellipsis `...` -> only the final dot can act as a boundary
  if (buf[idx + 1] === '.') return true;

  // Followed directly by letter/digit/underscore (Node.js, v0.7.1, 3.8, 1.5x, api.cartesia.ai)
  const nextChar = buf[idx + 1] ?? '';
  if (nextChar && WORD_CHAR_RE.test(nextChar)) return true;

  // Preceded by single digit AND followed by nothing yet -> handled by streaming lookahead
  // Check RU/EN abbreviations lookbehind (up to 16 chars)
  const lookbehind = buf.slice(Math.max(0, idx - 16), idx + 1);
  if (RU_EN_ABBREV_RE.test(lookbehind)) return true;

  // Protect initials like "А. Семкин" or "J. Smith"
  if (SINGLE_INITIAL_RE.test(lookbehind)) {
    const rest = buf.slice(idx + 1).replace(/^[ \t]+/, '');
    if (rest && UPPER_CHAR_RE.test(rest)) return true;
  }

  return false;
}

export class ProsodicClauseChunker {
  /**
   * @param {{ firstClauseMinChars?: number, minClauseChars?: number, maxClauseChars?: number }} [options]
   */
  constructor({
    firstClauseMinChars = 28,
    minClauseChars = 60,
    maxClauseChars = 180,
  } = {}) {
    this.firstClauseMinChars = Math.max(8, Number(firstClauseMinChars) || 28);
    this.minClauseChars = Math.max(20, Number(minClauseChars) || 60);
    this.maxClauseChars = Math.max(this.minClauseChars + 20, Number(maxClauseChars) || 180);

    this.reset();
  }

  reset() {
    this._inFence = false;
    this._fenceLineCarry = '';
    this._pendingRaw = '';
    this._buffer = '';
    this._clauseIndex = 0;
    this._spokenText = '';
    this._emitted = [];
  }

  getSpokenText() {
    return this._spokenText;
  }

  getEmittedClauses() {
    return this._emitted.map(c => ({ ...c }));
  }

  /**
   * Feed streaming raw text through the fenced-block state machine.
   * Holds back partial trailing fence prefixes (`\``, `\`\``, or unfinished Markdown link/URL)
   * until resolved or flushed.
   */
  _ingestRaw(delta, isFinal = false) {
    const combined = this._fenceLineCarry + String(delta ?? '').replace(/\r\n?/g, '\n');
    this._fenceLineCarry = '';
    if (!combined) return '';

    let out = '';
    let i = 0;
    while (i < combined.length) {
      if (this._inFence) {
        const closeIdx = combined.indexOf('```', i);
        if (closeIdx === -1) {
          // Keep last 2 chars in case ``` is split across chunks
          this._fenceLineCarry = isFinal ? '' : combined.slice(Math.max(i, combined.length - 2));
          break;
        }
        // Skip closing fence and any trailing spaces up to newline
        let after = closeIdx + 3;
        while (after < combined.length && (combined[after] === ' ' || combined[after] === '\t')) after++;
        if (combined[after] === '\n') after++;
        this._inFence = false;
        out += ' ';
        i = after;
        continue;
      }

      const openIdx = combined.indexOf('```', i);
      if (openIdx === -1) {
        if (!isFinal && combined.endsWith('``')) {
          out += combined.slice(i, -2);
          this._fenceLineCarry = '``';
        } else if (!isFinal && combined.endsWith('`')) {
          out += combined.slice(i, -1);
          this._fenceLineCarry = '`';
        } else {
          out += combined.slice(i);
        }
        break;
      }

      out += combined.slice(i, openIdx);
      // Enter fenced block; advance past optional info-string line
      const nl = combined.indexOf('\n', openIdx + 3);
      this._inFence = true;
      if (nl === -1) {
        // Info string hasn't ended yet; remain inFence and drop remainder
        break;
      }
      i = nl + 1;
    }

    return out;
  }

  _appendToBuffer(cleaned) {
    if (!cleaned) return;
    // Collapse multiple spaces cleanly at join seam
    const joined = this._buffer + cleaned;
    this._buffer = joined.replace(/[ \t]{2,}/g, ' ');
  }

  _emitSlice(rawSlice, isFinal = false) {
    const text = stripNonSpokenContent(rawSlice).replace(/\s+/g, ' ').trim();
    if (!text) return null;

    const charStart = this._spokenText.length === 0 ? 0 : this._spokenText.length + 1;
    this._spokenText = this._spokenText.length === 0 ? text : `${this._spokenText} ${text}`;
    const charEnd = this._spokenText.length;

    const clause = {
      clauseIndex: this._clauseIndex,
      text,
      charStart,
      charEnd,
      isFirst: this._clauseIndex === 0,
      isFinal,
    };
    this._clauseIndex += 1;
    this._emitted.push(clause);
    return clause;
  }

  /**
   * Find the next safe prosodic split index in `this._buffer` (exclusive end index)
   * or `-1` if we should wait for more streamed characters.
   */
  _findSplitIndex(isFlush = false) {
    const buf = this._buffer;
    if (!buf.trim()) return -1;

    const isFirst = this._clauseIndex === 0;
    const minLen = isFirst ? this.firstClauseMinChars : this.minClauseChars;
    const maxLen = this.maxClauseChars;

    // Helper: check if `i` is a confirmed boundary (with 1-char lookahead when not flushing)
    const isConfirmedStrong = (i) => {
      const ch = buf[i];
      if (ch === '\n') return true;
      if (!STRONG_PUNCT.has(ch)) return false;
      if (ch === '.') {
        // When streaming, hold a period at the very end of the buffer in case next token is `.js`, `8`, `д.`
        if (!isFlush && i === buf.length - 1) return false;
        if (isProtectedPeriod(buf, i)) return false;
      }
      // Require whitespace, closing quote/paren, newline, or end-of-flush after strong punct
      const next = buf[i + 1];
      if (next === undefined) return isFlush;
      if (/\s/.test(next)) return true;
      if (/[)"'»\]]/.test(next)) {
        const afterQuote = buf[i + 2];
        if (afterQuote === undefined) return isFlush;
        return /\s/.test(afterQuote);
      }
      return false;
    };

    const isConfirmedSoft = (i) => {
      const ch = buf[i];
      if (!SOFT_PUNCT.has(ch)) return false;
      const next = buf[i + 1];
      if (next === undefined) return isFlush;
      // `, ` or `; ` or `: ` or `— ` (avoid splitting inside `1,5` or `12:30`!)
      if (ch === ',' || ch === ':') {
        if (/\d/.test(buf[i - 1] ?? '') && /\d/.test(next)) return false;
      }
      return /\s/.test(next);
    };

    const advancePastClosingQuote = (i) => {
      let end = i + 1;
      while (end < buf.length && /[)"'»\]]/.test(buf[end])) end++;
      return end;
    };

    // 1. First clause TTFA-optimized: flush eagerly at first strong OR soft prosodic boundary >= firstClauseMinChars
    if (isFirst) {
      const searchCap = Math.min(buf.length, maxLen);
      for (let i = 0; i < searchCap; i++) {
        if (isConfirmedStrong(i) || isConfirmedSoft(i)) {
          const end = advancePastClosingQuote(i);
          if (buf.slice(0, end).trim().length >= minLen) {
            return end;
          }
        }
      }
      if (buf.length > maxLen) {
        return this._findHardBreak(buf, minLen, maxLen);
      }
      return -1;
    }

    // 2. Subsequent clauses: prefer sentence boundary in [minClauseChars, maxClauseChars]
    const searchCap = Math.min(buf.length, maxLen);
    let lastStrongBeforeMax = -1;
    for (let i = 0; i < searchCap; i++) {
      if (isConfirmedStrong(i)) {
        const end = advancePastClosingQuote(i);
        const trimmedLen = buf.slice(0, end).trim().length;
        if (trimmedLen >= minLen) {
          return end;
        }
        lastStrongBeforeMax = end;
      }
    }

    // 3. Buffer exceeded maxClauseChars without sentence boundary in [minLen, maxLen]:
    //    prefer an earlier sentence boundary if substantial, otherwise soft-break at `,`/`—`/`;`/`:`, else whitespace
    if (buf.length > maxLen) {
      if (lastStrongBeforeMax > 0 && buf.slice(0, lastStrongBeforeMax).trim().length >= Math.floor(minLen * 0.5)) {
        return lastStrongBeforeMax;
      }
      let lastSoft = -1;
      for (let i = 0; i < maxLen; i++) {
        if (isConfirmedSoft(i)) {
          const end = i + 1;
          if (buf.slice(0, end).trim().length >= minLen) {
            lastSoft = end;
          }
        }
      }
      if (lastSoft !== -1) return lastSoft;
      return this._findHardBreak(buf, minLen, maxLen);
    }

    return -1;
  }

  _findHardBreak(buf, minLen, maxLen) {
    // Prefer soft punctuation anywhere <= maxLen
    for (let i = Math.min(buf.length - 1, maxLen); i >= Math.min(minLen, 16); i--) {
      if (SOFT_PUNCT.has(buf[i]) && (i + 1 >= buf.length || /\s/.test(buf[i + 1]))) {
        return i + 1;
      }
    }
    // Otherwise break on last whitespace <= maxLen
    for (let i = Math.min(buf.length - 1, maxLen); i >= 1; i--) {
      if (/\s/.test(buf[i])) return i;
    }
    return Math.min(buf.length, maxLen);
  }

  /**
   * Push a streaming text delta; returns any newly ready prosodic clauses.
   */
  push(delta) {
    if (!delta) return [];
    const visible = this._ingestRaw(delta, false);
    if (!visible) return [];

    // Wait on incomplete markdown link `[text](url` or bold `**` only minimally; clean inline safely
    this._appendToBuffer(cleanInlineDelta(visible));

    const ready = [];
    while (true) {
      const splitIdx = this._findSplitIndex(false);
      if (splitIdx <= 0) break;
      const piece = this._buffer.slice(0, splitIdx);
      this._buffer = this._buffer.slice(splitIdx).replace(/^[ \t]+/, '');
      const clause = this._emitSlice(piece, false);
      if (clause) ready.push(clause);
    }
    return ready;
  }

  /**
   * Flush remaining buffered prose at end-of-turn (marks final clause `isFinal: true`).
   */
  flush() {
    const tailVisible = this._ingestRaw('', true);
    if (tailVisible) {
      this._appendToBuffer(cleanInlineDelta(tailVisible));
    }

    const ready = [];
    // Split oversized final tail cleanly if longer than maxClauseChars
    while (this._buffer.trim().length > this.maxClauseChars) {
      const splitIdx = this._findSplitIndex(true);
      if (splitIdx <= 0 || splitIdx >= this._buffer.length) break;
      const piece = this._buffer.slice(0, splitIdx);
      this._buffer = this._buffer.slice(splitIdx).replace(/^[ \t]+/, '');
      const clause = this._emitSlice(piece, false);
      if (clause) ready.push(clause);
    }

    if (this._buffer.trim()) {
      const clause = this._emitSlice(this._buffer, true);
      this._buffer = '';
      if (clause) ready.push(clause);
    } else if (ready.length > 0) {
      ready[ready.length - 1].isFinal = true;
    }

    return ready;
  }
}
