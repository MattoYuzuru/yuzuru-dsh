/**
 * DendrEM Bi-Temporal Cognitive Memory Engine for `@local/dsh-proactive-bots`.
 *
 * Implements:
 *  - Frozen Sigmoid ACT-R retrieval decay (Episodic d=0.65, Semantic d=0.35, Procedural d=0.20, PinnedHard d=0.0, tau_0=3600s)
 *  - 4-Tier Epistemic Quarantine (`T0_USER_EXPLICIT | T1_VERIFIED_LOCAL | T2_PROPOSED | T2_CONFIRMED`) + `T3_EXTERNAL_UNTRUSTED` taint bit
 *  - `visibleInPrompt(record)` physical quarantine for `T2_PROPOSED` until explicit `confirmT2()`
 *  - `No Taint Laundering` invariant across compaction/summarization
 *  - `No Untrusted Procedural Promotion` invariant blocking T3/tainted promotion to procedural skills, SOUL.md, or L3 triggers
 *  - TEPA `REVOKED_BY` Contradiction-Before-Dedup Pipeline (detects & revokes contradictions BEFORE near-duplicate NOOP suppression)
 *  - Compartment ACLs (`PUBLIC < INTERNAL < PERSONAL_PRIVATE < CONFIDENTIAL_NDA < SECRET_NO_MEMORY`) + `OwnerLocalOnly` (`mac_only`)
 *  - Unified `canRead(requester, record)` DAO guard across search, 2-hop graph traversal, and direct ID fetches
 *  - Cascade `hardForget()` with anti-zombie `forget_tombstones`
 */

import {
  ACTR_DECAY_PARAMS,
  ACTR_TAU_0_SECONDS,
  COMPARTMENT_RANK,
} from '../domain/defaults.js';
import {
  validateLifeGraphEdge,
  validateLifeGraphEntity,
} from '../domain/schemas.js';
import {
  NotFoundError,
  PolicyDeniedError,
  SecurityInvariantError,
} from '../shared/errors.js';
import {
  sha256Hex,
} from '../shared/hash.js';

import { forgetGraphRecords, hardForget, retireMemory } from './memory-lineage.js';
import { deadlineSlot } from './named-deadline.js';

const FUNCTIONAL_EXCLUSIVE_RELATIONS = new Set([
  'name_is',
  'studies_at',
  'lives_in',
  'works_at',
  'timezone_is',
  'primary_model',
  'diet_is',
  'status_of',
  'assigned_to',
  'current_goal',
  'favorite',
]);

const NEGATION_RE = /\b(no longer|not anymore|stopped|quit|switched to|changed to|instead of|never|don't|doesn't|hate|avoids?|dislikes?|cancelled|canceled)\b|(?:больше не|перестал\w*|отменил\w*|вместо|переш[её]л на|не люблю|не ем)/i;

/**
 * Compute Frozen Sigmoid ACT-R base-level activation and retrieval probability.
 * `PinnedHard` (d=0) never decays and always returns retrievalProb = 1.0.
 */
export function computeActrRetrieval({
  decayClass = 'Semantic',
  accessCount = 1,
  elapsedSeconds = 0,
  tau0 = ACTR_TAU_0_SECONDS,
} = {}) {
  const params = ACTR_DECAY_PARAMS[decayClass] ?? ACTR_DECAY_PARAMS.Semantic;
  if (decayClass === 'PinnedHard' || params.d === 0) {
    return {
      decayClass: 'PinnedHard',
      d: 0,
      activation: Number.POSITIVE_INFINITY,
      retrievalProb: 1.0,
    };
  }
  const n = Math.max(1, Number(accessCount) || 1);
  const ageUnits = Math.max(1e-6, Math.max(0, Number(elapsedSeconds) || 0) / Math.max(1, tau0));
  // Standard ACT-R base-level approximation B = ln(n) - d * ln(1 + t/tau_0)
  const activation = Math.log(n) - params.d * Math.log(1 + ageUnits);
  const z = (activation - params.mu) / Math.max(1e-6, params.s);
  const retrievalProb = 1 / (1 + Math.exp(-z));
  return {
    decayClass,
    d: params.d,
    activation: Number(activation.toFixed(6)),
    retrievalProb: Number(retrievalProb.toFixed(6)),
  };
}

/**
 * Physical Prompt Visibility Gate (DendrEM `MemoryTier::visible_in_prompt()`).
 * Strips `T2_PROPOSED`, revoked, expired, retracted, and `SECRET_NO_MEMORY` records.
 */
export function visibleInPrompt(record) {
  if (!record || typeof record !== 'object') return false;
  if (record.trustTier === 'T2_PROPOSED') return false;
  if (record.status === 'proposed' || record.status === 'retracted' || record.status === 'disputed' || record.expiredAt) return false;
  if (record.revokedBy) return false;
  if (record.validTo) return false;
  if (record.compartment === 'SECRET_NO_MEMORY') return false;
  return true;
}

/**
 * Enforce `No Taint Laundering`: any compaction, summary, or derivative produced from
 * one or more source records ALWAYS inherits `tainted = true` if ANY source is tainted or T3.
 */
export function propagateTaint(sourceRecords = [], explicitTainted = false) {
  if (explicitTainted === true) return true;
  for (const rec of sourceRecords) {
    if (!rec) continue;
    if (rec.tainted === true || rec.trustTier === 'T3_EXTERNAL_UNTRUSTED') {
      return true;
    }
  }
  return false;
}

/**
 * Enforce `No Untrusted Procedural Promotion`: tainted / T3 records physically cannot
 * promote to `procedural_skill`, `SOUL.md`, or `L3` proactive triggers without explicit
 * `T0_USER_EXPLICIT` human confirmation.
 */
export function assertPromotionAllowed(record, targetKind, { humanExplicitOverride = false } = {}) {
  const forbiddenTargets = new Set(['procedural_skill', 'soul', 'SOUL.md', 'L3_trigger']);
  if (!forbiddenTargets.has(targetKind)) return;
  const isUntrusted = Boolean(record?.tainted) || record?.trustTier === 'T3_EXTERNAL_UNTRUSTED';
  if (isUntrusted && !humanExplicitOverride) {
    throw new SecurityInvariantError(
      `No Untrusted Procedural Promotion: tainted/T3 record "${record?.id}" cannot promote to "${targetKind}" without T0 human approval`,
      { recordId: record?.id, targetKind, trustTier: record?.trustTier, tainted: Boolean(record?.tainted) },
    );
  }
}

export class DendremService {
  /**
   * @param {import('../storage/sqlite-dendrem-store.js').SqliteDendremStore} store
   * @param {{ clock?: () => Date, auditLedger?: object }} [options]
   */
  constructor(store, { clock = () => new Date(), auditLedger = null } = {}) {
    this.store = store;
    this.clock = clock;
    this.auditLedger = auditLedger;
    this._botPolicies = new Map(); // botId -> { allowedCompartments, lifeGraphReadSlices, isOwner }
  }

  registerBotAccessProfile(botId, { allowedCompartments = ['PUBLIC', 'INTERNAL'], lifeGraphReadSlices = null, isOwner = false } = {}) {
    this._botPolicies.set(botId, {
      allowedCompartments: new Set(allowedCompartments),
      lifeGraphReadSlices: lifeGraphReadSlices ? new Set(lifeGraphReadSlices) : null,
      isOwner: Boolean(isOwner),
    });
  }

  /**
   * Unified DAO-level `canRead(requester, record)` guard enforced across:
   *  - search (FTS5 + 2-table vector)
   *  - 2-hop graph traversal
   *  - direct ID fetches (`getEntityById`, `getEdgeById`)
   *
   * `requester` can be `'user'` (owner), a `botId` string, or `{ botId, allowedCompartments?, lifeGraphReadSlices?, isOwner?, isCloudSync? }`.
   */
  canRead(requester, record) {
    if (!record) return false;

    // Cloud sync boundary: OwnerLocalOnly (`mac_only`), CONFIDENTIAL_NDA, and SECRET_NO_MEMORY NEVER leave Mac!
    if (requester && typeof requester === 'object' && requester.isCloudSync === true) {
      if (record.syncPolicy === 'mac_only') return false;
      if (record.compartment === 'CONFIDENTIAL_NDA' || record.compartment === 'SECRET_NO_MEMORY') return false;
      return true;
    }

    // SECRET_NO_MEMORY is strictly off-limits to all bots (even Prime)
    if (record.compartment === 'SECRET_NO_MEMORY') {
      return requester === 'user' || requester?.isOwner === true;
    }

    if (requester === 'user' || requester?.isOwner === true) {
      return true;
    }

    const botId = typeof requester === 'string' ? requester : requester?.botId;
    if (!botId) return false;

    const registered = this._botPolicies.get(botId);
    const allowedCompartments = requester?.allowedCompartments
      ? new Set(requester.allowedCompartments)
      : (registered?.allowedCompartments ?? new Set(['PUBLIC', 'INTERNAL']));
    const readSlices = requester?.lifeGraphReadSlices
      ? new Set(requester.lifeGraphReadSlices)
      : (registered?.lifeGraphReadSlices ?? null);

    // Check compartment clearance (explicit membership OR max rank check if maxCompartment set)
    if (!allowedCompartments.has(record.compartment)) {
      // Also allow if requester specified a maxCompartment higher than record compartment
      if (requester?.maxCompartment) {
        const maxRank = COMPARTMENT_RANK[requester.maxCompartment] ?? -1;
        const recRank = COMPARTMENT_RANK[record.compartment] ?? 99;
        if (recRank > maxRank) return false;
      } else {
        return false;
      }
    }

    // An explicit empty list grants no non-public slices.
    if (readSlices && record.domainSlice && !readSlices.has('*')) {
      if (!readSlices.has(record.domainSlice) && record.compartment !== 'PUBLIC') {
        return false;
      }
    }

    return true;
  }

  // ---------------------------------------------------------------------------
  // Entity & Edge Writes (Epistemic Quarantine + TEPA Contradiction-Before-Dedup)
  // ---------------------------------------------------------------------------

  upsertEntity(rawInput, { caller = 'agent', actor = 'bot_worker', botId = 'system' } = {}) {
    return this.store._runInTransaction(() => this._writeEntity(rawInput, { caller, actor, botId }));
  }

  _writeEntity(rawInput, { caller, actor, botId }) {
    const now = this.clock();
    if (caller !== 'user' && rawInput?.trustTier === 'T0_USER_EXPLICIT') {
      throw new SecurityInvariantError('Only explicit user input may create T0 memory');
    }
    rawInput = { ...rawInput, id: String(rawInput?.id ?? '').trim() };
    const contentHash = sha256Hex(`${rawInput?.canonicalName ?? ''}|${rawInput?.summary ?? ''}`);

    // Anti-zombie tombstone check
    if (this.store.isTombstoned(rawInput?.id, contentHash)) {
      throw new PolicyDeniedError(
        `Cannot resurrect forgotten entity (tombstone exists)`,
        { id: rawInput?.id ?? null, contentHash },
      );
    }

    // Hard Epistemic Quarantine: agents cannot directly write T2_CONFIRMED (must enter T2_PROPOSED -> confirmT2)
    if (caller === 'agent' && rawInput?.trustTier === 'T2_CONFIRMED') {
      throw new SecurityInvariantError(
        'Epistemic Quarantine violation: agents cannot write T2_CONFIRMED directly; write T2_PROPOSED and require human confirmT2()',
        { attemptedTier: rawInput.trustTier },
      );
    }
    // Proposals must never mutate an existing trusted entity by ID.
    if (caller !== 'user' && rawInput?.id) {
      const existingEntity = this.store.getEntityRaw(String(rawInput.id));
      const trustedTiers = new Set(['T0_USER_EXPLICIT', 'T1_VERIFIED_LOCAL', 'T2_CONFIRMED']);
      if (existingEntity && (trustedTiers.has(existingEntity.trustTier) || existingEntity.status === 'confirmed')) {
        throw new PolicyDeniedError(
          'Agent proposal cannot overwrite an existing trusted entity; create a new pending proposal and require owner confirmation',
          { id: existingEntity.id, trustTier: existingEntity.trustTier },
        );
      }
    }

    const entity = validateLifeGraphEntity({
      ...rawInput,
      provenance: caller === 'user' && rawInput?.provenance?.length
        ? rawInput.provenance : [{ botId, observedAt: now.toISOString(), sourceKind: actor }],
      trustTier: rawInput?.trustTier ?? (caller === 'user' ? 'T0_USER_EXPLICIT' : 'T2_PROPOSED'),
      status: rawInput?.status ?? (caller === 'user' ? 'confirmed' : 'proposed'),
    }, { now });

    this.store.appendForensicEvent({
      actor,
      botId,
      eventType: 'life_graph.entity.upsert',
      compartment: entity.compartment,
      trustTier: entity.trustTier,
      tainted: entity.tainted,
      payload: { id: entity.id, revision: entity.revision, kind: entity.kind },
    });

    this.store.upsertEntity(entity);
    this.store.upsertWarmVector({
      recordId: entity.id,
      recordKind: 'entity',
      compartment: entity.compartment,
      text: `${entity.canonicalName} ${entity.summary}`,
      salience: entity.confidence,
      l0Abstract: `${entity.canonicalName}: ${entity.summary}`.slice(0, 200),
    });

    return entity;
  }

  /**
   * TEPA `REVOKED_BY` Contradiction-Before-Dedup Pipeline:
   *  1. Tombstone check (anti-zombie).
   *  2. Epistemic Quarantine check (agents cannot forge `T2_CONFIRMED`).
   *  3. **CONTRADICTION DETECTION FIRST** (BEFORE near-duplicate NOOP suppression!):
   *     Detects predicate/object/polarity/negation reversals against active edges on the same
   *     `(fromEntityId, relation)` or `exclusivityKey`. Stamps every contradicted edge with
   *     `revokedBy = newEdge.id`, `validTo = now`, `expiredAt = now`, `status = 'retracted'`,
   *     and sets `newEdge.supersedesId = oldEdge.id`.
   *  4. **DEDUP SECOND** (only if NO contradiction was found):
   *     Exact same fact and trust boundary merge via
   *     NOOP reinforcement (`proofCount++`, `accessCount++`), preserving `tainted` (`No Taint Laundering`).
   */
  upsertEdge(rawInput, { caller = 'agent', actor = 'bot_worker', botId = 'system', dedupThreshold = 0.85 } = {}) {
    return this.store._runInTransaction(() => this._writeEdge(rawInput, { caller, actor, botId, dedupThreshold }));
  }

  _writeEdge(rawInput, { caller, actor, botId, dedupThreshold }) {
    const now = this.clock();
    if (caller !== 'user' && rawInput?.trustTier === 'T0_USER_EXPLICIT') {
      throw new SecurityInvariantError('Only explicit user input may create T0 memory');
    }
    rawInput = { ...rawInput, id: String(rawInput?.id ?? '').trim() };
    const nowIso = now.toISOString();
    const contentHash = sha256Hex(`${rawInput?.fromEntityId ?? ''}|${rawInput?.relation ?? ''}|${rawInput?.toEntityId ?? ''}|${rawInput?.summaryText ?? ''}`);

    if (this.store.isTombstoned(rawInput?.id, contentHash)) {
      throw new PolicyDeniedError(
        'Cannot resurrect forgotten edge (tombstone exists)',
        { id: rawInput?.id ?? null, contentHash },
      );
    }

    if (caller === 'agent' && rawInput?.trustTier === 'T2_CONFIRMED') {
      throw new SecurityInvariantError(
        'Epistemic Quarantine violation: agents cannot write T2_CONFIRMED directly; write T2_PROPOSED and require human confirmT2()',
        { attemptedTier: rawInput.trustTier },
      );
    }
    const existingById = caller !== 'user' && rawInput?.id ? this.store.getEdgeRaw(String(rawInput.id)) : null;
    if (existingById && (existingById.trustTier !== 'T2_PROPOSED' || existingById.status === 'confirmed')) {
      throw new PolicyDeniedError(
        'Agent proposal cannot overwrite an existing trusted edge; create a new pending proposal and require owner confirmation',
        { id: existingById.id, trustTier: existingById.trustTier },
      );
    }

    const candidate = validateLifeGraphEdge({
      ...rawInput,
      provenance: caller === 'user' && rawInput?.provenance
        ? { ...rawInput.provenance, botId: botId === 'system' ? rawInput.provenance.botId ?? botId : botId }
        : {
          botId, observedAt: nowIso,
          sourceKind: ['voice_call_user', 'model_proposal'].includes(rawInput.provenance?.sourceKind)
            ? rawInput.provenance.sourceKind : actor,
          runId: rawInput.provenance?.runId ?? null, episodicId: rawInput.provenance?.episodicId ?? null,
        },
      trustTier: rawInput?.trustTier ?? (caller === 'user' ? 'T0_USER_EXPLICIT' : 'T2_PROPOSED'),
      status: rawInput?.status ?? (caller === 'user' ? 'confirmed' : 'proposed'),
    }, { now });

    if (this.store.isTombstoned(candidate.fromEntityId) || this.store.isTombstoned(candidate.toEntityId)) {
      throw new PolicyDeniedError('Cannot reference a forgotten entity');
    }
    // Fetch existing ACTIVE edges on the same subject + relation (or exclusivityKey)
    const activePeers = this.store.listEdgesRaw({
      fromEntityId: candidate.fromEntityId,
      relation: candidate.exclusivityKey || candidate.supersedesId ? null : candidate.relation,
      includeRevoked: false,
    }).filter(e => e.id !== candidate.id && (
      e.relation === candidate.relation || e.id === candidate.supersedesId
      || (candidate.exclusivityKey && e.exclusivityKey === candidate.exclusivityKey)
    ));

    // STEP 1: Contradiction Detection BEFORE Dedup!
    const contradicted = [];
    for (const existing of activePeers) {
      if (this._isContradiction(existing, candidate)) {
        contradicted.push(existing);
      }
    }

    if (contradicted.length > 0) {
      // A late completed run can arrive after a more recent owner correction.
      // Keep that correction and roll back the stale candidate's entity too.
      if (caller === 'user' && candidate.provenance.sourceKind === 'user_chat'
          && contradicted.some(old => old.trustTier === 'T0_USER_EXPLICIT'
            && old.provenance.sourceKind === 'user_chat'
            && [old.validFrom, old.provenance.lastSeenAt].some(at => Date.parse(at) > Date.parse(candidate.validFrom)))) {
        throw new PolicyDeniedError('A newer owner observation supersedes this turn', { staleObservation: true });
      }
      // Agent proposals must not retract trusted records; keep them pending for owner confirmation.
      if (caller !== 'user' || candidate.status === 'proposed' || candidate.trustTier === 'T2_PROPOSED' || candidate.tainted) {
        const trustedContradictions = contradicted.filter(e => e.trustTier !== 'T2_PROPOSED' || e.status === 'confirmed');
        if (trustedContradictions.length > 0) {
          const pendingEdge = validateLifeGraphEdge({
            ...candidate,
            id: existingById ? undefined : candidate.id,
            supersedesId: null,
            status: 'proposed', trustTier: 'T2_PROPOSED',
          }, { now });
          this.store.appendForensicEvent({
            actor,
            botId,
            eventType: 'life_graph.edge.propose_pending_confirmation',
            compartment: pendingEdge.compartment,
            trustTier: pendingEdge.trustTier,
            tainted: pendingEdge.tainted,
            payload: { id: pendingEdge.id, blockedContradictionIds: trustedContradictions.map(e => e.id) },
          });
          this.store.upsertEdge(pendingEdge);
          this.store.upsertWarmVector({
            recordId: pendingEdge.id,
            recordKind: 'edge',
            compartment: pendingEdge.compartment,
            text: `${pendingEdge.relation} ${pendingEdge.summaryText}`,
            salience: pendingEdge.weight,
            l0Abstract: pendingEdge.summaryText.slice(0, 200),
          });
          return { outcome: 'proposed_pending_confirmation', edge: pendingEdge, revokedIds: [], blockedContradictionIds: trustedContradictions.map(e => e.id) };
        }
      }
      const revokedIds = [];
      for (const oldEdge of contradicted) {
        const revokedOld = {
          ...oldEdge,
          revokedBy: candidate.id,
          validTo: nowIso,
          expiredAt: nowIso,
          status: 'retracted',
          revision: oldEdge.revision + 1,
          updatedAt: nowIso,
        };
        this.store.upsertEdge(revokedOld);
        this.store.db.prepare('DELETE FROM warm_vectors WHERE record_id = ?').run(oldEdge.id);
        revokedIds.push(oldEdge.id);
      }

      retireMemory(this.store, { edges: contradicted });
      for (const old of contradicted) {
        if (old.toEntityId === candidate.toEntityId) continue;
        const target = this.store.getEntityRaw(old.toEntityId);
        if (!target?.attributes?.autoFact || this.store.listEdgesRaw({ toEntityId: target.id }).length) continue;
        this.store.upsertEntity({ ...target, status: 'retracted', revokedBy: candidate.id, validTo: nowIso });
      }

      const supersedingEdge = {
        ...candidate,
        supersedesId: revokedIds[0],
      };

      this.store.appendForensicEvent({
        actor,
        botId,
        eventType: 'life_graph.edge.supersede',
        compartment: supersedingEdge.compartment,
        trustTier: supersedingEdge.trustTier,
        tainted: supersedingEdge.tainted,
        payload: { id: supersedingEdge.id, revokedIds },
      });

      this.store.upsertEdge(supersedingEdge);
      this.store.upsertWarmVector({
        recordId: supersedingEdge.id,
        recordKind: 'edge',
        compartment: supersedingEdge.compartment,
        text: `${supersedingEdge.relation} ${supersedingEdge.summaryText}`,
        salience: supersedingEdge.weight,
        l0Abstract: supersedingEdge.summaryText.slice(0, 200),
      });

      return { outcome: 'superseded', edge: supersedingEdge, revokedIds };
    }

    // STEP 2: Near-Duplicate NOOP Reinforcement (only when NOT a contradiction)
    // Exact evidence identity matters for negation, numbers and dates. A
    // high score from the small lexical hash alone cannot merge different facts.
    for (const existing of activePeers) {
      if (candidate.trustTier !== existing.trustTier || candidate.compartment !== existing.compartment
        || candidate.syncPolicy !== existing.syncPolicy || candidate.domainSlice !== existing.domainSlice
        || existing.status !== candidate.status || candidate.tainted !== existing.tainted) continue;
      if (candidate.provenance?.sourceKind === 'user_chat' && existing.toEntityId !== candidate.toEntityId) continue;
      const exactTriple = existing.toEntityId === candidate.toEntityId
        && existing.relation === candidate.relation
        && existing.polarity === candidate.polarity;
      // Agent proposals cannot reinforce/mutate trusted records either; insert a new pending proposal.
      if (caller !== 'user' && (existing.trustTier !== 'T2_PROPOSED' || existing.status === 'confirmed')) continue;
      if (exactTriple || (existing.polarity === candidate.polarity && dedupThreshold <= 1
        && candidate.summaryText.trim().toLowerCase() === existing.summaryText.trim().toLowerCase())) {
        const reinforced = {
          ...existing,
          provenance: { ...existing.provenance, lastSeenAt: candidate.provenance.sourceKind === 'user_chat'
            ? [existing.provenance.lastSeenAt, existing.validFrom, candidate.validFrom].filter(Boolean).sort().at(-1) : nowIso },
          proofCount: existing.proofCount + 1,
          accessCount: existing.accessCount + 1,
          confidence: Math.min(1, Math.max(existing.confidence, candidate.confidence) + 0.03),
          // No Taint Laundering: if either record is tainted, keep tainted = true!
          tainted: propagateTaint([existing, candidate]),
          lastAccessedAt: nowIso,
          revision: existing.revision + 1,
          updatedAt: nowIso,
        };
        this.store.upsertEdge(reinforced);
        return { outcome: 'noop_reinforced', edge: reinforced, revokedIds: [] };
      }
    }

    // STEP 3: Fresh Insert
    this.store.appendForensicEvent({
      actor,
      botId,
      eventType: 'life_graph.edge.insert',
      compartment: candidate.compartment,
      trustTier: candidate.trustTier,
      tainted: candidate.tainted,
      payload: { id: candidate.id, revision: candidate.revision },
    });

    this.store.upsertEdge(candidate);
    this.store.upsertWarmVector({
      recordId: candidate.id,
      recordKind: 'edge',
      compartment: candidate.compartment,
      text: `${candidate.relation} ${candidate.summaryText}`,
      salience: candidate.weight,
      l0Abstract: candidate.summaryText.slice(0, 200),
    });

    return { outcome: 'inserted', edge: candidate, revokedIds: [] };
  }

  _isContradiction(existing, candidate) {
    if (candidate.supersedesId === existing.id) return true;
    const sameTarget = existing.toEntityId === candidate.toEntityId;
    const legacy = !existing.exclusivityKey && existing.relation === 'academic_event'
      && candidate.relation === 'academic_event' && candidate.exclusivityKey?.startsWith('deadline:')
      && existing.provenance?.sourceKind === 'user_chat' && existing.trustTier === 'T0_USER_EXPLICIT';
    const slot = legacy ? deadlineSlot(existing.summaryText) : existing.exclusivityKey;
    const sameSlot = candidate.exclusivityKey && slot === candidate.exclusivityKey;
    if ((sameTarget || sameSlot) && existing.polarity !== candidate.polarity) return true;
    if (sameSlot && (!sameTarget || candidate.relation !== existing.relation)) return true;
    if (existing.relation !== candidate.relation) return false;
    if (!sameTarget && FUNCTIONAL_EXCLUSIVE_RELATIONS.has(candidate.relation.toLowerCase())) return true;
    // Negating one fact cannot revoke every other fact about the user.
    if (NEGATION_RE.test(candidate.summaryText) === NEGATION_RE.test(existing.summaryText)) return false;
    if (sameTarget) return true;
    if (candidate.relation !== 'prefers') return false;
    const previousObject = existing.summaryText.replace(/^.*?\bprefers?\s+/i, '').toLowerCase().trim();
    return previousObject.length > 2 && candidate.summaryText.toLowerCase().includes(previousObject);
  }

  /**
   * Explicitly promote a quarantined `T2_PROPOSED` edge or entity to `T2_CONFIRMED`.
   * Only confirmed records pass `visibleInPrompt()`.
   */
  confirmT2(recordId, { confirmedBy = 'user', kind = 'edge' } = {}) {
    const nowIso = this.clock().toISOString();
    if (kind === 'entity') {
      const entity = this.store.getEntityRaw(recordId);
      if (!entity) throw new NotFoundError(`Entity not found: ${recordId}`);
      if (entity.trustTier !== 'T2_PROPOSED' || entity.revokedBy || entity.validTo || entity.expiredAt) {
        throw new PolicyDeniedError('Only a current proposal can be confirmed');
      }
      const updated = {
        ...entity,
        trustTier: 'T2_CONFIRMED',
        status: 'confirmed',
        revision: entity.revision + 1,
        updatedAt: nowIso,
      };
      this.store.appendForensicEvent({
        actor: confirmedBy === 'user' ? 'user' : 'governor',
        botId: 'system',
        eventType: 'life_graph.entity.confirm_t2',
        compartment: updated.compartment,
        trustTier: updated.trustTier,
        tainted: updated.tainted,
        payload: { id: recordId, confirmedBy },
      });
      return this.store.upsertEntity(updated);
    }

    const edge = this.store.getEdgeRaw(recordId);
    if (!edge) throw new NotFoundError(`Edge not found: ${recordId}`);
    if (edge.trustTier !== 'T2_PROPOSED' || edge.revokedBy || edge.validTo || edge.expiredAt) {
      throw new PolicyDeniedError('Only a current proposal can be confirmed');
    }
    const updated = {
      ...edge,
      trustTier: 'T2_CONFIRMED',
      status: 'confirmed',
      revision: edge.revision + 1,
      updatedAt: nowIso,
    };
    this.store.appendForensicEvent({
      actor: confirmedBy === 'user' ? 'user' : 'governor',
      botId: 'system',
      eventType: 'life_graph.edge.confirm_t2',
      compartment: updated.compartment,
      trustTier: updated.trustTier,
      tainted: updated.tainted,
      payload: { id: recordId, confirmedBy },
    });
    return this.store.upsertEdge(updated);
  }

  /**
   * Compact/summarize multiple records while enforcing `No Taint Laundering`.
   */
  summarizeRecords(sourceRecords, summaryText, { botId = 'system', compartment = 'INTERNAL' } = {}) {
    const tainted = propagateTaint(sourceRecords);
    const highestRank = sourceRecords.reduce(
      (max, r) => Math.max(max, COMPARTMENT_RANK[r?.compartment] ?? 0),
      COMPARTMENT_RANK[compartment] ?? 0,
    );
    const effectiveCompartment = Object.entries(COMPARTMENT_RANK).find(([, rank]) => rank === highestRank)?.[0] ?? compartment;
    const anyMacOnly = sourceRecords.some(r => r?.syncPolicy === 'mac_only')
      || effectiveCompartment === 'CONFIDENTIAL_NDA'
      || effectiveCompartment === 'SECRET_NO_MEMORY';

    return {
      botId,
      summaryText: String(summaryText ?? ''),
      compartment: effectiveCompartment,
      syncPolicy: anyMacOnly ? 'mac_only' : 'cloud_mirror',
      trustTier: tainted ? 'T3_EXTERNAL_UNTRUSTED' : 'T2_PROPOSED',
      tainted,
      lineageIds: sourceRecords.map(r => r?.id).filter(Boolean),
    };
  }

  // ---------------------------------------------------------------------------
  // DAO-Guarded Reads (Search, 2-Hop Traversal, Direct ID Fetch, Cloud Sync Export)
  // ---------------------------------------------------------------------------

  getEntityById(requester, entityId, { promptOnly = false } = {}) {
    const entity = this.store.getEntityRaw(entityId);
    if (!entity) return null;
    if (!this.canRead(requester, entity)) {
      throw new PolicyDeniedError(`Compartment ACL denied reading entity "${entityId}"`, {
        entityId,
        compartment: entity.compartment,
      });
    }
    if (promptOnly && !visibleInPrompt(entity)) return null;
    return entity;
  }

  getEdgeById(requester, edgeId, { promptOnly = false, includeRevokedHistory = false } = {}) {
    const edge = this.store.getEdgeRaw(edgeId);
    if (!edge) return null;
    if (!includeRevokedHistory && (edge.revokedBy || edge.validTo || edge.status === 'retracted')) {
      return null;
    }
    if (!this.canRead(requester, edge)) {
      throw new PolicyDeniedError(`Compartment ACL denied reading edge "${edgeId}"`, {
        edgeId,
        compartment: edge.compartment,
      });
    }
    if (promptOnly && !visibleInPrompt(edge)) return null;
    return edge;
  }

  /**
   * Hybrid Retrieval (FTS5 + 2-Table SQL Vector Rescoring + Frozen Sigmoid ACT-R)
   * with unified `canRead()` DAO guard and physical `visibleInPrompt()` quarantine.
   */
  search(requester, query, {
    limit = 10,
    promptOnly = true,
    includeRevokedHistory = false,
    now = this.clock(),
    isLocalRoute = true,
    exclusivityKey = null,
  } = {}) {
    const cap = Math.max(0, Math.min(100, Math.trunc(Number(limit) || 0)));
    if (!cap) return [];
    const policy = this._botPolicies.get(typeof requester === 'string' ? requester : requester?.botId);
    const owner = requester === 'user' || requester?.isOwner === true;
    const allowed = requester?.allowedCompartments ?? policy?.allowedCompartments ?? ['PUBLIC', 'INTERNAL'];
    const slices = requester?.lifeGraphReadSlices ?? policy?.lifeGraphReadSlices;
    // Filter before LIMIT. A more highly ranked inaccessible note must not crowd out
    // relevant authorized evidence. A hash collision alone is never evidence.
    const ftsHits = this.store.searchEdgesFts(query, {
      limit: cap * 4, includeRevoked: includeRevokedHistory && !promptOnly,
      allowedCompartments: owner || requester?.maxCompartment ? null : [...allowed],
      readSlices: !owner && slices ? [...slices] : null,
      automaticBotId: requester?.automaticRecall === true ? requester.botId : null,
      isLocalRoute, promptOnly, exclusivityKey, asOf: new Date(now).toISOString(), recentIfEmpty: !String(query ?? '').trim(),
    });
    const vecHits = this.store.searchEdgeVectorsTwoTable(query, {
      limit: cap * 4, includeRevoked: includeRevokedHistory && !promptOnly,
      candidateIds: ftsHits.map(h => h.edge.id),
    });

    const byId = new Map();
    for (const h of ftsHits) {
      byId.set(h.edge.id, { edge: h.edge, ftsScore: h.ftsScore, vectorScore: 0 });
    }
    for (const h of vecHits) {
      const prev = byId.get(h.edge.id);
      if (prev) {
        prev.vectorScore = h.vectorScore;
      } else {
        byId.set(h.edge.id, { edge: h.edge, ftsScore: 0, vectorScore: h.vectorScore });
      }
    }

    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    const ranked = [];

    for (const item of byId.values()) {
      const edge = item.edge;
      if (!this.canRead(requester, edge)) continue;
      if (promptOnly && (!visibleInPrompt(edge) || Date.parse(edge.validFrom) > nowMs)) continue;

      const lastMs = Date.parse(edge.lastAccessedAt ?? edge.updatedAt ?? edge.createdAt);
      const elapsedSeconds = Math.max(0, (nowMs - (Number.isFinite(lastMs) ? lastMs : nowMs)) / 1000);
      const actr = computeActrRetrieval({
        decayClass: edge.decayClass,
        accessCount: edge.accessCount,
        elapsedSeconds,
      });

      const lexicalWeight = item.ftsScore > 0 ? 0.45 * item.ftsScore : 0;
      const vectorWeight = 0.35 * item.vectorScore;
      const actrWeight = 0.20 * actr.retrievalProb;
      const score = Number(((lexicalWeight + vectorWeight + actrWeight) * (0.5 + 0.5 * edge.confidence)).toFixed(6));

      ranked.push({
        edge,
        score,
        ftsScore: item.ftsScore,
        vectorScore: item.vectorScore,
        actr,
      });
    }

    ranked.sort((a, b) => b.score - a.score);
    return ranked.slice(0, cap);
  }

  /**
   * 2-hop graph traversal strictly enforcing `canRead()` on every visited edge and entity.
   */
  traverseGraph(requester, startEntityId, { maxHops = 2, promptOnly = true, includeRevokedHistory = false } = {}) {
    const visitedEntities = new Map();
    const collectedEdges = new Map();
    const frontier = [{ id: startEntityId, hop: 0 }];
    const seen = new Set([startEntityId]);

    const startEnt = this.store.getEntityRaw(startEntityId);
    if (startEnt && (!this.canRead(requester, startEnt) || (promptOnly && !visibleInPrompt(startEnt)))) {
      return { entities: [], edges: [] };
    }
    if (startEnt) {
      visitedEntities.set(startEnt.id, startEnt);
    }

    while (frontier.length > 0) {
      const { id, hop } = frontier.shift();
      if (hop >= maxHops) continue;

      const outgoing = this.store.listEdgesRaw({ fromEntityId: id, includeRevoked: includeRevokedHistory });
      const incoming = this.store.listEdgesRaw({ toEntityId: id, includeRevoked: includeRevokedHistory });

      for (const edge of [...outgoing, ...incoming]) {
        if (!this.canRead(requester, edge)) continue;
        if (promptOnly && !visibleInPrompt(edge)) continue;
        const nextId = edge.fromEntityId === id ? edge.toEntityId : edge.fromEntityId;
        const nextEnt = this.store.getEntityRaw(nextId);
        if (nextEnt && (!this.canRead(requester, nextEnt) || (promptOnly && !visibleInPrompt(nextEnt)))) continue;
        collectedEdges.set(edge.id, edge);
        if (!seen.has(nextId)) {
          seen.add(nextId);
          if (nextEnt) {
            visitedEntities.set(nextEnt.id, nextEnt);
          }
          frontier.push({ id: nextId, hop: hop + 1 });
        }
      }
    }

    return {
      entities: [...visitedEntities.values()],
      edges: [...collectedEdges.values()],
    };
  }

  /**
   * Export records eligible for remote bridge synchronization.
   * Strictly excludes `OwnerLocalOnly` (`syncPolicy === 'mac_only'`), `CONFIDENTIAL_NDA`,
   * and `SECRET_NO_MEMORY`.
   */
  exportCloudSyncBundle() {
    const syncRequester = { isCloudSync: true };
    const entities = this.store.listEntitiesRaw({ includeRevoked: true }).filter(e => this.canRead(syncRequester, e));
    const edges = this.store.listEdgesRaw({ includeRevoked: true }).filter(e => this.canRead(syncRequester, e));
    const tombstones = this.store.listTombstones();
    return { entities, edges, tombstones };
  }

  /**
   * Cascade Hard Forget: writes an anti-zombie tombstone and removes the record from
   * entities, edges, FTS5, warm vectors, cold archive, and bot memories.
   */
  hardForget(targetId, options = {}) {
    return hardForget(this.store, targetId, options);
  }

  clearBotGraph(botId) {
    if (!botId) throw new PolicyDeniedError('Bot identifier required for scoped graph clear');
    return this.store._runInTransaction(() => {
      const edges = this.store.listEdgesRaw({ includeRevoked: true }).filter(e => e.provenance?.botId === botId);
      const entities = this.store.listEntitiesRaw({ includeRevoked: true }).filter(entity =>
        entity.id !== 'ent_user_self' && entity.provenance?.at(-1)?.botId === botId
        && ['fromEntityId', 'toEntityId'].every(key => this.store.listEdgesRaw({
          [key]: entity.id, includeRevoked: true,
        }).every(e => e.provenance?.botId === botId)));
      forgetGraphRecords(this.store, { edges, entities, botId, reason: 'clear_bot_graph' });
      return { clearedLifeGraph: true, edgeCount: edges.length, entityCount: entities.length };
    });
  }
}
