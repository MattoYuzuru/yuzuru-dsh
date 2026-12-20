/**
 * Polite Turn Arbiter (`turn-arbiter.js`) for asynchronous System 2 (Deep Brain) results.
 *
 * Enforces anti-collision rules:
 *  - Always publishes `visualCard` (`dsh-visual`) immediately to the live transcript (`call.deep.card`).
 *  - Speaks `spokenAmendment` immediately with a soft chime ONLY when the call is IDLE/LISTENING
 *    and the user has been silent >= `minSilentMs` (900 ms) AND the topic has not drifted.
 *  - NEVER talks over `USER_SPEAKING` or `FAST_SPEAKING`: queues into `pendingAmendments` with
 *    a non-intrusive badge and delivers at the next natural turn boundary.
 *  - Suppresses auto-speech when topic drifted (`staleTurns >= 2`) or user dismissed, while
 *    preserving the visual card + manual 1-click "Озвучить" (`markSpeakNow`).
 */

import { createPrefixedId } from '../shared/ids.js';
import { extractEntitiesAndKeywords } from './speculative-prewarmer.js';

const DISMISS_RE = /\b(?:skip|dismiss|cancel|never\s*mind|don't\s+read)\b|(?:не\s+надо|отмена|пропусти|не\s+озвучивай|забей|хватит)/iu;

function buildBadgeText(pending) {
  const count = pending.length;
  if (count <= 0) return '';
  if (count === 1) {
    const label = pending[0].lanesSummary ? ` · ${pending[0].lanesSummary}` : '';
    return `Deep analysis ready${label}`;
  }
  return `Deep analysis ready · ${count} findings`;
}

function hasTopicOverlap(utterance, topicKeywords = []) {
  if (!utterance || !topicKeywords.length) return false;
  const utterKw = new Set(extractEntitiesAndKeywords(utterance).map(k => k.toLowerCase()));
  if (utterKw.size === 0) return false;
  for (const kw of topicKeywords) {
    if (utterKw.has(String(kw).toLowerCase())) return true;
  }
  return false;
}

export class TurnArbiter {
  /**
   * @param {{ minSilentMs?: number, maxStaleTurns?: number, clock?: () => number }} [options]
   */
  constructor({
    minSilentMs = 900,
    maxStaleTurns = 2,
    clock = () => Date.now(),
  } = {}) {
    this.minSilentMs = Math.max(0, Number(minSilentMs) || 900);
    this.maxStaleTurns = Math.max(1, Number(maxStaleTurns) || 2);
    this.clock = clock;
    this._calls = new Map(); // callId -> { pending: [], history: [], currentTurnIndex: 0 }
  }

  _ensureCall(callId = 'default') {
    const cid = callId || 'default';
    let state = this._calls.get(cid);
    if (!state) {
      state = { pending: [], history: [], currentTurnIndex: 0 };
      this._calls.set(cid, state);
    }
    return state;
  }

  /**
   * Register a completed System 2 Deep Brain result and decide immediate vs queued vs suppressed speech.
   */
  submitDeepResult({
    callId = 'default',
    turnId,
    turnIndex = 0,
    spokenAmendment = '',
    visualCard = null,
    lanesSummary = '',
    topicKeywords = null,
    callState = 'IDLE',
    silentMs = 0,
    currentTurnIndex = null,
    dismissed = false,
  }) {
    const state = this._ensureCall(callId);
    const activeTurnIndex = Number.isSafeInteger(currentTurnIndex)
      ? currentTurnIndex
      : Math.max(state.currentTurnIndex, Number(turnIndex) || 0);
    state.currentTurnIndex = activeTurnIndex;

    const cleanAmendment = String(spokenAmendment ?? '').trim();
    const keywords = Array.isArray(topicKeywords) && topicKeywords.length > 0
      ? topicKeywords
      : extractEntitiesAndKeywords(`${cleanAmendment} ${visualCard?.title ?? ''}`);

    const amendment = {
      amendmentId: createPrefixedId('amd', { nowMs: this.clock() }),
      callId: callId || 'default',
      turnId,
      turnIndex: Number(turnIndex) || 0,
      spokenAmendment: cleanAmendment,
      visualCard: visualCard ? structuredClone(visualCard) : null,
      lanesSummary: String(lanesSummary ?? '').trim(),
      topicKeywords: keywords,
      createdAtMs: this.clock(),
      status: 'pending',
    };

    const publishCard = Boolean(amendment.visualCard);
    const staleTurns = Math.max(0, activeTurnIndex - amendment.turnIndex);

    if (!cleanAmendment) {
      amendment.status = 'card_only';
      state.history.push(amendment);
      return {
        action: 'suppress_speech_keep_card',
        publishCard,
        amendment: structuredClone(amendment),
        reason: 'empty_amendment',
      };
    }

    if (dismissed || staleTurns >= this.maxStaleTurns) {
      amendment.status = 'suppressed';
      state.history.push(amendment);
      return {
        action: 'suppress_speech_keep_card',
        publishCard,
        amendment: structuredClone(amendment),
        staleTurns,
        speakButtonAvailable: true,
        reason: dismissed ? 'dismissed' : 'topic_drifted',
      };
    }

    const canSpeakNow = (callState === 'IDLE' || callState === 'LISTENING')
      && Number(silentMs) >= this.minSilentMs;

    if (canSpeakNow) {
      amendment.status = 'spoken';
      state.history.push(amendment);
      return {
        action: 'speak_now',
        chime: true,
        publishCard,
        amendment: structuredClone(amendment),
      };
    }

    state.pending.push(amendment);
    return {
      action: 'queued',
      publishCard,
      amendment: structuredClone(amendment),
      badgeText: buildBadgeText(state.pending),
      pendingCount: state.pending.length,
    };
  }

  /**
   * Evaluate queued amendments at a natural turn boundary (after silence or new user turn).
   */
  onTurnBoundary({
    callId = 'default',
    callState = 'LISTENING',
    silentMs = 0,
    userUtterance = '',
    currentTurnIndex = null,
  } = {}) {
    const state = this._ensureCall(callId);
    if (Number.isSafeInteger(currentTurnIndex)) {
      state.currentTurnIndex = Math.max(state.currentTurnIndex, currentTurnIndex);
    }

    if (state.pending.length === 0) {
      return { action: 'none', suppressed: [], pendingCount: 0 };
    }

    const utter = String(userUtterance ?? '').trim();
    const userDismissed = Boolean(utter) && DISMISS_RE.test(utter);
    const suppressed = [];
    const stillPending = [];
    const matchingTopic = [];

    for (const item of state.pending) {
      const staleTurns = Math.max(0, state.currentTurnIndex - item.turnIndex);
      if (userDismissed || staleTurns >= this.maxStaleTurns) {
        item.status = 'suppressed';
        state.history.push(item);
        suppressed.push(structuredClone(item));
      } else if (utter && hasTopicOverlap(utter, item.topicKeywords)) {
        item.status = 'injected';
        state.history.push(item);
        matchingTopic.push(structuredClone(item));
      } else {
        stillPending.push(item);
      }
    }

    state.pending = stillPending;

    // If user asked a follow-up on the SAME topic, weave Deep findings directly into next System 1 turn!
    if (matchingTopic.length > 0) {
      return {
        action: 'inject_into_fast_context',
        amendments: matchingTopic,
        suppressed,
        pendingCount: state.pending.length,
      };
    }

    // If user paused silently, speak next eligible queued amendment with gentle chime
    const canSpeakNow = !utter
      && (callState === 'IDLE' || callState === 'LISTENING')
      && Number(silentMs) >= this.minSilentMs;

    if (canSpeakNow && state.pending.length > 0) {
      const next = state.pending.shift();
      next.status = 'spoken';
      state.history.push(next);
      return {
        action: 'speak_now',
        chime: true,
        amendment: structuredClone(next),
        suppressed,
        pendingCount: state.pending.length,
      };
    }

    if (suppressed.length > 0 && state.pending.length === 0) {
      return {
        action: 'suppress_speech_keep_card',
        suppressed,
        pendingCount: 0,
      };
    }

    return {
      action: 'queued',
      suppressed,
      pendingCount: state.pending.length,
      badgeText: buildBadgeText(state.pending),
    };
  }

  /**
   * Manual 1-click "Озвучить" (Speak) trigger for either a queued OR suppressed amendment.
   */
  markSpeakNow(callId = 'default', amendmentId) {
    const state = this._ensureCall(callId);
    const pendingIdx = state.pending.findIndex(item => item.amendmentId === amendmentId);
    if (pendingIdx !== -1) {
      const [item] = state.pending.splice(pendingIdx, 1);
      item.status = 'spoken';
      state.history.push(item);
      return {
        action: 'speak_now',
        chime: false,
        manual: true,
        amendment: structuredClone(item),
        pendingCount: state.pending.length,
      };
    }

    const hist = state.history.find(item => item.amendmentId === amendmentId);
    if (hist) {
      hist.status = 'spoken';
      return {
        action: 'speak_now',
        chime: false,
        manual: true,
        amendment: structuredClone(hist),
        pendingCount: state.pending.length,
      };
    }

    return null;
  }

  dismissAmendment(callId = 'default', amendmentId) {
    const state = this._ensureCall(callId);
    const idx = state.pending.findIndex(item => item.amendmentId === amendmentId);
    if (idx === -1) return false;
    const [item] = state.pending.splice(idx, 1);
    item.status = 'suppressed';
    state.history.push(item);
    return true;
  }

  getPending(callId = 'default') {
    return this._ensureCall(callId).pending.map(a => structuredClone(a));
  }

  getHistory(callId = 'default') {
    return this._ensureCall(callId).history.map(a => structuredClone(a));
  }

  clearCall(callId = 'default') {
    this._calls.delete(callId || 'default');
  }
}
