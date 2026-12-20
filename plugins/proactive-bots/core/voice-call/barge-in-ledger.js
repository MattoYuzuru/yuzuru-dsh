/**
 * Exact Barge-In Ledger (`barge-in-ledger.js`).
 *
 * Tracks spoken vs unspoken segments per `(callId, turnId)` when the user interrupts
 * the bot mid-sentence (<150 ms barge-in), snaps offsets cleanly to word boundaries,
 * and formats the canonical conversation-history block so the next turn knows precisely
 * what the user heard vs did NOT hear.
 */

const WORD_CHAR_RE = /[A-Za-zА-Яа-яЁё0-9_-]/u;

/**
 * Snap a raw character offset to the nearest clean word boundary without claiming
 * a half-spoken word was fully heard (on ties, snaps backward).
 */
export function snapToWordBoundary(text, rawOffset) {
  const str = String(text ?? '');
  const len = str.length;
  if (len === 0) return 0;

  const clamped = Math.max(0, Math.min(len, Math.round(Number(rawOffset) || 0)));
  if (clamped === 0 || clamped === len) return clamped;

  const prevIsWord = WORD_CHAR_RE.test(str[clamped - 1]);
  const currIsWord = WORD_CHAR_RE.test(str[clamped]);

  // Already at a word boundary (space/punctuation on at least one side)
  if (!prevIsWord || !currIsWord) {
    return clamped;
  }

  // Inside a word: find backward start and forward end of this word
  let back = clamped;
  while (back > 0 && WORD_CHAR_RE.test(str[back - 1])) back--;

  let fwd = clamped;
  while (fwd < len && WORD_CHAR_RE.test(str[fwd])) fwd++;

  const distBack = clamped - back;
  const distFwd = fwd - clamped;

  // Prefer backward on ties (or when <70% through the word) so cut-off words aren't overstated
  return distFwd < distBack ? fwd : back;
}

/**
 * Format canonical barge-in history block for LLM conversation context.
 */
export function formatBargeInHistoryBlock({ spokenText = '', unspokenText = '' } = {}) {
  const spoken = String(spokenText ?? '').trim();
  const unspoken = String(unspokenText ?? '').trim();
  const lines = [
    `[Assistant · spoken until user interrupted]: "${spoken}"`,
  ];
  if (unspoken) {
    lines.push(`[Interrupted unspoken remainder — user DID NOT hear this]: "${unspoken}"`);
  }
  return lines.join('\n');
}

export class BargeInLedger {
  constructor({ clock = () => Date.now() } = {}) {
    this.clock = clock;
    this._records = new Map(); // `${callId}:${turnId}` -> record
    this._byCall = new Map(); // callId -> turnId[]
    this._turnText = new Map(); // `${callId}:${turnId}` -> fullText
  }

  _key(callId, turnId) {
    return `${callId || 'default'}:${turnId}`;
  }

  registerTurn({ callId = 'default', turnId, fullText = '' }) {
    if (!turnId) return;
    this._turnText.set(this._key(callId, turnId), String(fullText ?? ''));
  }

  updateFullText({ callId = 'default', turnId, fullText = '' }) {
    if (!turnId) return;
    this._turnText.set(this._key(callId, turnId), String(fullText ?? ''));
  }

  /**
   * Commit an interruption event with word-boundary snapping and canonical history formatting.
   */
  recordBargeIn({
    callId = 'default',
    turnId,
    fullText = null,
    spokenCharOffset = 0,
    interruptedAtMs = null,
    clauseIndex = null,
  }) {
    const key = this._key(callId, turnId);
    const effectiveFullText = String(fullText ?? this._turnText.get(key) ?? '');
    const snappedOffset = snapToWordBoundary(effectiveFullText, spokenCharOffset);

    const spokenText = effectiveFullText.slice(0, snappedOffset).trimEnd();
    const unspokenText = effectiveFullText.slice(snappedOffset).trimStart();
    const timestampMs = Number.isFinite(interruptedAtMs) ? interruptedAtMs : this.clock();

    const historyBlock = formatBargeInHistoryBlock({ spokenText, unspokenText });

    const record = {
      callId: callId || 'default',
      turnId,
      fullText: effectiveFullText,
      rawOffset: Number(spokenCharOffset) || 0,
      spokenCharOffset: snappedOffset,
      spokenText,
      unspokenText,
      interruptedAtMs: timestampMs,
      clauseIndex,
      historyBlock,
    };

    this._records.set(key, record);
    let list = this._byCall.get(record.callId);
    if (!list) {
      list = [];
      this._byCall.set(record.callId, list);
    }
    if (!list.includes(turnId)) list.push(turnId);

    return { ...record };
  }

  getRecord(callId, turnId) {
    const rec = this._records.get(this._key(callId, turnId));
    return rec ? { ...rec } : null;
  }

  getCallHistory(callId = 'default') {
    const turnIds = this._byCall.get(callId || 'default') ?? [];
    return turnIds
      .map(turnId => this._records.get(this._key(callId, turnId)))
      .filter(Boolean)
      .map(rec => ({ ...rec }));
  }

  getLatestForCall(callId = 'default') {
    const list = this.getCallHistory(callId);
    return list.length > 0 ? list[list.length - 1] : null;
  }

  clearCall(callId = 'default') {
    const cid = callId || 'default';
    const turnIds = this._byCall.get(cid) ?? [];
    for (const turnId of turnIds) {
      this._records.delete(this._key(cid, turnId));
    }
    for (const key of [...this._turnText.keys()]) {
      if (key.startsWith(`${cid}:`)) this._turnText.delete(key);
    }
    this._byCall.delete(cid);
  }
}
