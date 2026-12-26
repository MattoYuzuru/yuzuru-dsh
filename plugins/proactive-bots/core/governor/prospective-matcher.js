/** Deterministic SQLite event matching with a cancellation check before delivery. */
import { validateProspectiveTrigger } from '../domain/schemas.js';

const CANCELLATION_RE = /(?:^| )(?:cancel(?:led|ed)?|aborted|revoked|called off|rescheduled|no longer|postponed|done|completed|отмен(?:и|ил[аи]?|ен[аоы]?)|перенесен[аоы]?|больше не|завершен[аоы]?|выполнен[аоы]?)(?: |$)/u;
const NON_CANCELLATION_RE = /(?:^| )(?:not|never|don t|didn t|isn t|wasn t|не)(?: yet| еще)? (?:cancel|abort|revok|call|reschedul|postpon|done|complet|отмен|перенес|заверш|выполн)/u;

function words(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replaceAll('ё', 'е')
    .match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function containsPhrase(haystack, value) {
  const phrase = words(value).join(' ');
  return phrase.length > 0 && haystack.includes(' ' + phrase + ' ');
}

function isCancellationEvidence(trigger, edge, nowMs) {
  // FTS is a prefix OR search over several columns. Its hits alone are never
  // evidence that this particular event was cancelled.
  if (edge.status !== 'confirmed' || edge.tainted || edge.expiredAt || edge.revokedBy
    || edge.trustTier === 'T2_PROPOSED' || edge.trustTier === 'T3_EXTERNAL_UNTRUSTED'
    || edge.compartment === 'SECRET_NO_MEMORY' || Date.parse(edge.validFrom) > nowMs
    || Date.parse(edge.createdAt) < Date.parse(trigger.createdAt)) return false;
  const owner = edge.provenance?.botId;
  if (trigger.botId && owner && owner !== 'system' && owner !== trigger.botId) return false;
  if (trigger.compartment && trigger.compartment !== edge.compartment && edge.compartment !== 'PUBLIC') return false;
  const tokens = words(edge.summaryText);
  const query = words(trigger.cancellationCheckQuery);
  if (!query.length || !query.every(q => tokens.includes(q))) return false;
  const text = tokens.join(' ');
  return !NON_CANCELLATION_RE.test(text) && !edge.summaryText.includes('?')
    && (edge.polarity === 'negative' || CANCELLATION_RE.test(text));
}

function numeric(value) {
  return (typeof value === 'string' || typeof value === 'number')
    && String(value).trim() !== '' && Number.isFinite(Number(value));
}

function matchesPredicate(predicate, event) {
  return Object.entries(predicate ?? {}).every(([key, expected]) => {
    const actual = Object.hasOwn(event, key) ? event[key]
      : Object.hasOwn(event.metadata ?? {}, key) ? event.metadata[key] : undefined;
    if (actual === undefined) return false;
    if (typeof expected !== 'object' || expected === null) return actual === expected;
    const entries = Object.entries(expected);
    return entries.length > 0 && entries.every(([op, operand]) => {
      if (op === 'eq') return actual === operand;
      if (op === 'in') return Array.isArray(operand) && operand.includes(actual);
      if (!numeric(actual) || !numeric(operand)) return false;
      switch (op) {
        case 'lt': return Number(actual) < Number(operand);
        case 'lte': return Number(actual) <= Number(operand);
        case 'gt': return Number(actual) > Number(operand);
        case 'gte': return Number(actual) >= Number(operand);
        default: return false;
      }
    });
  });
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

  checkCancellation(trigger, event = {}, now = this.clock()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    // A matched snapshot may have been cancelled manually before delivery.
    // Mission handoffs use this check without a persisted prospective trigger.
    const persisted = Boolean(trigger.botId && trigger.cueSignature && trigger.id);
    const current = persisted && this.store.getProspectiveTrigger?.(trigger.id);
    if (persisted && !current && typeof this.store.getProspectiveTrigger === 'function') {
      return { cancelled: true, status: 'cancelled', reason: 'trigger_missing' };
    }
    if (current && current.botId !== trigger.botId) {
      return { cancelled: true, status: 'cancelled', reason: 'trigger_owner_mismatch' };
    }
    if (current) trigger = current;
    if (trigger.status === 'cancelled' || trigger.status === 'expired') {
      return { cancelled: true, status: trigger.status, reason: 'trigger_' + trigger.status };
    }

    const suppress = (reason, status = 'cancelled') => {
      if (persisted) this.store.updateProspectiveTriggerStatus(trigger.id, status);
      return { cancelled: true, status, reason };
    };

    if (trigger.expiresAt && Date.parse(trigger.expiresAt) <= nowMs) {
      return suppress('trigger_expired', 'expired');
    }

    for (const edgeId of trigger.linkedEdgeIds ?? []) {
      const edge = this.store.getEdgeRaw(edgeId);
      if (!edge) return suppress('linked_edge_missing:' + edgeId);
      const owner = edge.provenance?.botId;
      if (owner && owner !== 'system' && owner !== trigger.botId && edge.compartment !== 'PUBLIC') {
        return suppress('linked_edge_out_of_scope');
      }
      if (edge.revokedBy || edge.expiredAt || Date.parse(edge.validTo) <= nowMs
        || edge.status === 'retracted' || edge.compartment === 'SECRET_NO_MEMORY') {
        return suppress('linked_edge_revoked:' + edgeId + '->' + (edge.revokedBy ?? edge.status));
      }
      if (edge.tainted || edge.status !== 'confirmed' || Date.parse(edge.validFrom) > nowMs) {
        return { cancelled: true, status: 'armed', reason: 'linked_edge_not_ready:' + edgeId };
      }
    }

    if (trigger.cancellationCheckQuery) {
      const hits = this.store.searchEdgesFts(trigger.cancellationCheckQuery, { limit: 64, includeRevoked: false });
      for (const { edge } of hits) {
        if (isCancellationEvidence(trigger, edge, nowMs)) {
          return suppress('cancellation_query_matched_edge:' + edge.id);
        }
      }
    }

    if (typeof this.cancellationChecker === 'function') {
      const res = this.cancellationChecker(trigger, event);
      if (res === true || res?.cancelled) return suppress(res?.reason || 'custom_cancellation_checker');
    }

    return { cancelled: false, status: 'armed', reason: null };
  }

  matchEvent(event = {}, { botId = null, markFired = false, now = this.clock() } = {}) {
    const startNs = process.hrtime.bigint();
    const eventBotId = event.botId ?? event.metadata?.botId;
    const armed = this.store.listArmedProspectiveTriggers({ botId: botId ?? eventBotId });
    const eventText = ' ' + [event.topic, event.cueSignature, event.text, event.summary]
      .map(value => words(value).join(' ')).join('  ') + ' ';
    const matched = [];
    const cancelled = [];

    for (const trig of armed) {
      // Inline reminders are only matched through the ACL-checked prompt path.
      if (trig.payload?.kind === 'contextual_reminder' || (eventBotId != null && trig.botId !== eventBotId)) continue;
      const sigMatch = event.cueSignature && event.cueSignature === trig.cueSignature;
      const kwMatch = trig.cueKeywords.length > 0
        && trig.cueKeywords.every(kw => containsPhrase(eventText, kw));
      const textSigMatch = !sigMatch && trig.cueKeywords.length === 0 && containsPhrase(eventText, trig.cueSignature);
      if (!sigMatch && !kwMatch && !textSigMatch) continue;
      if (!matchesPredicate(trig.triggerPredicate, event)) continue;

      const cancelCheck = this.checkCancellation(trig, event, now);
      if (cancelCheck.cancelled) {
        cancelled.push({ trigger: trig, reason: cancelCheck.reason });
        continue;
      }

      if (markFired) this.store.updateProspectiveTriggerStatus(trig.id, 'fired', new Date(now).toISOString());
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
