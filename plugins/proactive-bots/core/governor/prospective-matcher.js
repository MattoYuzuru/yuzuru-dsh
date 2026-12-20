/**
 * Zero-Token SQLite Prospective Trigger Matcher (`<2ms`) with Cancellation-First Protocol.
 *
 * Directly implements DendrEM R8's Prospective Memory substrate:
 *  - Intentions live outside LLM prompts in SQLite `prospective_triggers` -> $0 LLM spend.
 *  - Matches incoming `Observe` events deterministically in `<2ms`.
 *  - **Cancellation-First Protocol**: BEFORE firing any matched trigger, verifies:
 *      1. Trigger has not expired (`expiresAt`).
 *      2. No linked DendrEM edge has been `REVOKED_BY` / retracted!
 *      3. `cancellationCheckQuery` against DendrEM/store (or custom `cancellationChecker`)
 *         does NOT reveal a cancellation/reversal event (e.g., meeting cancelled, flight rebooked).
 *    If cancelled, marks trigger `'cancelled'` and returns 0 false fires!
 */

import { validateProspectiveTrigger } from '../domain/schemas.js';

const CANCELLATION_RE = /\b(cancel(?:led|ed)?|aborted|revoked|called off|rescheduled|no longer|postponed|done|completed)\b|(?:отмен[её]н\w*|перенес[её]н\w*|больше не|завершен\w*|выполнен\w*)/i;

function matchesPredicate(predicate, event) {
  if (!predicate || typeof predicate !== 'object') return true;
  const entries = Object.entries(predicate);
  if (entries.length === 0) return true;
  for (const [k, expected] of entries) {
    const actual = event?.[k] ?? event?.metadata?.[k];
    if (typeof expected === 'object' && expected !== null) {
      if (expected.lt !== undefined && !(Number(actual) < Number(expected.lt))) return false;
      if (expected.lte !== undefined && !(Number(actual) <= Number(expected.lte))) return false;
      if (expected.gt !== undefined && !(Number(actual) > Number(expected.gt))) return false;
      if (expected.gte !== undefined && !(Number(actual) >= Number(expected.gte))) return false;
      if (expected.eq !== undefined && actual !== expected.eq) return false;
      if (expected.in !== undefined && (!Array.isArray(expected.in) || !expected.in.includes(actual))) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

export class ProspectiveMatcher {
  /**
   * @param {import('../storage/sqlite-dendrem-store.js').SqliteDendremStore} store
   * @param {{ clock?: () => Date, cancellationChecker?: (trigger: any, event: any) => boolean | { cancelled: boolean, reason?: string } }} [options]
   */
  constructor(store, { clock = () => new Date(), cancellationChecker = null } = {}) {
    this.store = store;
    this.clock = clock;
    this.cancellationChecker = cancellationChecker;
  }

  register(rawTrigger) {
    const trigger = validateProspectiveTrigger(rawTrigger, { now: this.clock() });
    this.store.upsertProspectiveTrigger(trigger);
    return trigger;
  }

  cancel(triggerId) {
    this.store.updateProspectiveTriggerStatus(triggerId, 'cancelled');
    return true;
  }

  /**
   * Run Cancellation-First Protocol on a candidate trigger before allowing it to fire.
   */
  checkCancellation(trigger, event = {}, now = this.clock()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);

    // 1. Expiration check
    if (trigger.expiresAt && Date.parse(trigger.expiresAt) <= nowMs) {
      this.store.updateProspectiveTriggerStatus(trigger.id, 'expired');
      return { cancelled: true, status: 'expired', reason: 'trigger_expired' };
    }

    // 2. Linked DendrEM edges REVOKED_BY / retracted check
    for (const edgeId of trigger.linkedEdgeIds ?? []) {
      const edge = this.store.getEdgeRaw(edgeId);
      if (edge && (edge.revokedBy || edge.validTo || edge.status === 'retracted')) {
        this.store.updateProspectiveTriggerStatus(trigger.id, 'cancelled');
        return {
          cancelled: true,
          status: 'cancelled',
          reason: `linked_edge_revoked:${edgeId}->${edge.revokedBy ?? edge.status}`,
        };
      }
    }

    // 3. Cancellation check query against DendrEM FTS5 & edges (catches cancelled meetings/commitments)
    if (trigger.cancellationCheckQuery) {
      const hits = this.store.searchEdgesFts(trigger.cancellationCheckQuery, { limit: 10, includeRevoked: true });
      for (const { edge } of hits) {
        if (edge.revokedBy || edge.polarity === 'negative' || CANCELLATION_RE.test(edge.summaryText)) {
          this.store.updateProspectiveTriggerStatus(trigger.id, 'cancelled');
          return {
            cancelled: true,
            status: 'cancelled',
            reason: `cancellation_query_matched_edge:${edge.id}`,
          };
        }
      }
    }

    // 4. Optional custom synchronous cancellation checker
    if (typeof this.cancellationChecker === 'function') {
      const res = this.cancellationChecker(trigger, event);
      const isCancelled = typeof res === 'boolean' ? res : Boolean(res?.cancelled);
      if (isCancelled) {
        this.store.updateProspectiveTriggerStatus(trigger.id, 'cancelled');
        return {
          cancelled: true,
          status: 'cancelled',
          reason: typeof res === 'object' && res?.reason ? res.reason : 'custom_cancellation_checker',
        };
      }
    }

    return { cancelled: false, status: 'armed', reason: null };
  }

  /**
   * Zero-token matching of an incoming event against all armed prospective triggers.
   * Executes synchronously in `<2ms` with Cancellation-First enforcement.
   */
  matchEvent(event = {}, { botId = null, markFired = false, now = this.clock() } = {}) {
    const startNs = process.hrtime.bigint();
    const armed = this.store.listArmedProspectiveTriggers({ botId });
    const eventText = `${event.topic ?? ''} ${event.cueSignature ?? ''} ${event.text ?? ''} ${event.summary ?? ''}`.toLowerCase();

    const matched = [];
    const cancelled = [];

    for (const trig of armed) {
      const sigMatch = event.cueSignature && event.cueSignature === trig.cueSignature;
      const kwMatch = trig.cueKeywords.length > 0
        && trig.cueKeywords.every(kw => eventText.includes(kw));
      const textSigMatch = !sigMatch && trig.cueKeywords.length === 0 && eventText.includes(trig.cueSignature.toLowerCase());

      if (!sigMatch && !kwMatch && !textSigMatch) continue;
      if (!matchesPredicate(trig.triggerPredicate, event)) continue;

      // Mandatory Cancellation-First Gate!
      const cancelCheck = this.checkCancellation(trig, event, now);
      if (cancelCheck.cancelled) {
        cancelled.push({ trigger: trig, reason: cancelCheck.reason });
        continue;
      }

      if (markFired) {
        this.store.updateProspectiveTriggerStatus(trig.id, 'fired', now.toISOString());
      }
      matched.push({ trigger: trig, ceilingLevel: trig.ceilingLevel });
    }

    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    return {
      matched,
      cancelled,
      elapsedMs: Number(elapsedMs.toFixed(3)),
      tokensUsed: 0,
    };
  }
}
