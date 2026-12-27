/**
 * Per-Bot Isolated Memory Service (`working_core`, `episodic_run`, `procedural_skill`, `semantic_note`).
 *
 * Enforces:
 *  - Strict bot isolation (a bot may only read its own records here; cross-bot reads go through `CrossBotMemoryProtocol`)
 *  - `workingCoreTokenBudget` ceiling
 *  - `visibleInPrompt()` quarantine for `T2_PROPOSED`
 *  - `No Taint Laundering` across working-core compaction
 *  - `No Untrusted Procedural Promotion` blocking tainted/T3 promotion to `procedural_skill`
 */

import { COMPARTMENT_RANK } from '../domain/defaults.js';
import { validateBotMemoryRecord } from '../domain/schemas.js';
import { NotFoundError, SecurityInvariantError } from '../shared/errors.js';
import { estimateTokens } from '../shared/hash.js';
import { assertPromotionAllowed, propagateTaint, visibleInPrompt } from './dendrem-service.js';
import { pastTurn, retireMemory } from './memory-lineage.js';
export { HotBeliefState } from './hot-belief-state.js';

export class BotMemoryService {
  /**
   * @param {import('../storage/sqlite-dendrem-store.js').SqliteDendremStore} store
   * @param {{ clock?: () => Date }} [options]
   */
  constructor(store, { clock = () => new Date() } = {}) {
    this.store = store;
    this.clock = clock;
  }

  upsert(rawRecord, { workingCoreTokenBudget = 4000, caller = 'agent' } = {}) {
    const now = this.clock();
    if (caller === 'agent' && rawRecord?.trustTier === 'T2_CONFIRMED') {
      throw new SecurityInvariantError(
        'Epistemic Quarantine violation: agents cannot write T2_CONFIRMED directly into bot memory',
      );
    }
    const record = validateBotMemoryRecord(rawRecord, { now });
    if (rawRecord?.metadata && typeof rawRecord.metadata === 'object' && !Array.isArray(rawRecord.metadata)) {
      record.metadata = structuredClone(rawRecord.metadata);
    }

    const existing = this.store.getBotMemoryRaw(record.id);
    if (existing && caller === 'agent' && ['T0_USER_EXPLICIT', 'T2_CONFIRMED'].includes(existing.trustTier)) {
      throw new SecurityInvariantError('Agent cannot overwrite a confirmed user memory');
    }
    return this.store._runInTransaction(() => {
      this.store.upsertBotMemory(record);
      this.store.appendForensicEvent({
        actor: caller === 'user' ? 'user' : 'bot_worker',
        botId: record.botId,
        eventType: 'bot_memory.upsert',
        compartment: record.compartment,
        trustTier: record.trustTier,
        tainted: record.tainted,
        payload: { id: record.id, layer: record.layer, tokenEstimate: record.tokenEstimate },
      });

      if (record.layer === 'working_core') {
        this.enforceWorkingCoreBudget(record.botId, workingCoreTokenBudget);
      }

      return record;
    });
  }

  list(botId, {
    layer = null,
    layers = null,
    promptOnly = false,
    includeExpired = false,
    allowedCompartments = null,
    isLocalRoute = true,
    limit = null,
    pinnedOnly = false,
    recallTerms = null,
    includeSuppressed = false,
    excludePastRuns = false,
    excludeTainted = false,
  } = {}) {
    return this.store.listBotMemoriesRaw(botId, {
      layer,
      layers,
      recallTerms,
      limit,
      allowedCompartments,
      isLocalRoute,
      promptOnly,
      pinnedOnly,
      includeSuppressed,
      excludeExpired: !includeExpired,
      excludePastRuns,
      excludeTainted,
    });
  }

  /**
   * SQL-filtered prewarm query (`U3`, `MEM-6`, `OPT-3`):
   * Pushes compartment, route, expiry, taint, and `memory_suppressions(kind='past_run')`
   * filtering directly into SQL with bounded `limit`.
   */
  listRecentForPrewarm(botId, {
    limit = 16,
    allowedCompartments = ['PUBLIC', 'INTERNAL'],
    isLocalRoute = false,
    layers = null,
    recallTerms = null,
    promptOnly = true,
  } = {}) {
    return this.store.listBotMemoriesRaw(botId, {
      layers,
      recallTerms,
      limit,
      allowedCompartments,
      isLocalRoute,
      promptOnly,
      includeSuppressed: false,
      excludeExpired: true,
      excludePastRuns: true,
      excludeTainted: true,
    });
  }

  /**
   * `M1↔M3` DeepDive skill storage helpers (`U5`, `layer: 'procedural_skill'`).
   */
  upsertSkillRecord(rec = {}, { caller = null, workingCoreTokenBudget = 4000 } = {}) {
    const skillId = String(rec.skillId || rec.metadata?.skillId || rec.id || '').trim();
    if (!skillId) {
      throw new SecurityInvariantError('Skill record requires non-empty skillId');
    }
    const botId = String(rec.botId ?? '').trim();
    const recordId = String(rec.id || `skill_${botId}_${skillId}`).trim();
    const approved = rec.approved !== undefined ? Boolean(rec.approved) : Boolean(rec.metadata?.approved);
    const cloud = rec.cloud !== undefined ? Boolean(rec.cloud) : Boolean(rec.metadata?.cloud);
    const tainted = Boolean(rec.tainted || rec.trustTier === 'T3_EXTERNAL_UNTRUSTED');
    const trustTier = rec.trustTier ?? (approved ? 'T2_CONFIRMED' : 'T2_PROPOSED');

    if (tainted && trustTier !== 'T0_USER_EXPLICIT') {
      assertPromotionAllowed({ id: recordId, tainted, trustTier }, 'procedural_skill');
    }

    const effectiveCaller = caller ?? (!tainted && ['T2_CONFIRMED', 'T0_USER_EXPLICIT'].includes(trustTier) ? 'user' : 'agent');
    const tags = [...new Set(['deepdive_skill', 'procedural_skill', `skill:${skillId}`, ...(Array.isArray(rec.tags) ? rec.tags : [])])];
    const metadata = {
      ...(rec.metadata && typeof rec.metadata === 'object' ? rec.metadata : {}),
      skillId,
    };

    return this.upsert({
      id: recordId,
      botId,
      layer: 'procedural_skill',
      title: String(rec.title ?? skillId).trim().slice(0, 240),
      content: String(rec.content ?? rec.title ?? skillId).trim().slice(0, 32_000),
      tags,
      pinned: false,
      compartment: rec.compartment ?? (cloud ? 'INTERNAL' : 'PERSONAL_PRIVATE'),
      syncPolicy: rec.syncPolicy ?? (cloud ? 'cloud_mirror' : 'mac_only'),
      trustTier,
      tainted,
      decayClass: 'Procedural',
      importance: rec.importance ?? (approved ? 0.85 : 0.55),
      metadata,
      ...(rec.createdAt ? { createdAt: rec.createdAt } : {}),
      ...(rec.updatedAt ? { updatedAt: rec.updatedAt } : {}),
    }, { workingCoreTokenBudget, caller: effectiveCaller });
  }

  listSkillRecords(botId, { promptOnly = false, allowedCompartments = null, isLocalRoute = true } = {}) {
    return this.list(botId, {
      layer: 'procedural_skill',
      promptOnly,
      allowedCompartments,
      isLocalRoute,
      includeExpired: false,
    });
  }

  getSkillRecord(botId, skillId) {
    if (!botId || !skillId) return null;
    const direct = this.store.getBotMemoryRaw(skillId, { botId })
      ?? this.store.getBotMemoryRaw(`skill_${botId}_${skillId}`, { botId });
    if (direct && direct.layer === 'procedural_skill') return direct;
    return this.listSkillRecords(botId).find(r => r.metadata?.skillId === skillId || r.id === skillId) ?? null;
  }

  deleteSkillRecord(botId, skillId, { forget = false, reason = 'user_forget' } = {}) {
    const rec = this.getSkillRecord(botId, skillId);
    if (!rec) return false;
    if (forget) {
      retireMemory(this.store, { memories: [rec], forget: true, reason });
      return true;
    }
    const res = this.store.deleteBotMemoryRaw(rec.id, { botId });
    return Number(res?.changes ?? 0) > 0;
  }

  confirmT2(memId) {
    const rec = this.store.getBotMemoryRaw(memId);
    if (!rec) throw new NotFoundError(`Bot memory record not found: ${memId}`);
    const updated = {
      ...rec,
      trustTier: 'T2_CONFIRMED',
      revision: rec.revision + 1,
      updatedAt: this.clock().toISOString(),
    };
    return this.store.upsertBotMemory(updated);
  }

  /**
   * Promote a bot memory record to `procedural_skill`.
   * Enforces `No Untrusted Procedural Promotion`!
   */
  promoteToProcedural(memId, { humanExplicitOverride = false } = {}) {
    const rec = this.store.getBotMemoryRaw(memId);
    if (!rec) throw new NotFoundError(`Bot memory record not found: ${memId}`);
    assertPromotionAllowed(rec, 'procedural_skill', { humanExplicitOverride });

    const promoted = validateBotMemoryRecord({
      ...rec,
      layer: 'procedural_skill',
      decayClass: 'Procedural',
      trustTier: humanExplicitOverride ? 'T0_USER_EXPLICIT' : rec.trustTier,
      tainted: humanExplicitOverride ? false : rec.tainted,
      revision: rec.revision + 1,
      updatedAt: this.clock().toISOString(),
    }, { now: this.clock() });

    return this.store.upsertBotMemory(promoted);
  }

  /**
   * Compact a set of episodic records into a concise working_core or semantic summary
   * while strictly enforcing `No Taint Laundering`.
   */
  compactRecords(botId, recordIds, { title, summaryContent, targetLayer = 'working_core' }) {
    const sources = recordIds.map(id => this.store.getBotMemoryRaw(id, { botId })).filter(Boolean);
    if (!botId || !sources.length || sources.length !== recordIds.length) {
      throw new NotFoundError('No source memory records found for compaction');
    }
    if (sources.some(rec => !visibleInPrompt(rec) || (rec.expiresAt && Date.parse(rec.expiresAt) <= this.clock().getTime())
        || this.store.isHistorySuppressed(botId, rec.sourceRunId) || pastTurn(this.store, botId, rec.sourceRunId))) {
      throw new SecurityInvariantError('Cannot compact expired or quarantined sources');
    }
    const compartment = sources.reduce((level, rec) =>
      COMPARTMENT_RANK[rec.compartment] > COMPARTMENT_RANK[level] ? rec.compartment : level, 'PUBLIC');
    const syncPolicy = sources.some(rec => rec.syncPolicy === 'mac_only') ? 'mac_only' : 'cloud_mirror';
    const expiresAt = sources.map(rec => rec.expiresAt).filter(Boolean).sort()[0];
    const tainted = propagateTaint(sources);
    if (targetLayer === 'procedural_skill') {
      assertPromotionAllowed({ id: recordIds.join(','), tainted, trustTier: tainted ? 'T3_EXTERNAL_UNTRUSTED' : 'T1_VERIFIED_LOCAL' }, 'procedural_skill');
    }
    const record = validateBotMemoryRecord({
      botId,
      layer: targetLayer, compartment, syncPolicy, expiresAt,
      title: title || `Compacted (${sources.length} entries)`,
      content: summaryContent,
      tags: [...new Set(sources.flatMap(s => s.tags ?? []))],
      pinned: targetLayer === 'working_core',
      trustTier: tainted ? 'T3_EXTERNAL_UNTRUSTED' : 'T1_VERIFIED_LOCAL',
      tainted,
      lineageEventIds: sources.map(s => s.id),
      tokenEstimate: estimateTokens(summaryContent),
    }, { now: this.clock() });

    return this.store.upsertBotMemory(record);
  }

  enforceWorkingCoreBudget(botId, budgetTokens = 4000) {
    const records = this.list(botId, { layer: 'working_core' });
    let total = records.reduce((sum, r) => sum + (r.tokenEstimate || estimateTokens(r.content)), 0);
    if (total <= budgetTokens) return { evicted: 0, totalTokens: total };

    // Evict unpinned, lowest-importance oldest entries first
    const evictable = records
      .filter(r => !r.pinned)
      .sort((a, b) => (a.importance - b.importance) || a.updatedAt.localeCompare(b.updatedAt));

    let evicted = 0;
    for (const rec of evictable) {
      if (total <= budgetTokens) break;
      this.store.deleteBotMemoryRaw(rec.id);
      total -= (rec.tokenEstimate || estimateTokens(rec.content));
      evicted += 1;
    }
    return { evicted, totalTokens: total };
  }

  pruneExpired(botId = null) {
    const nowMs = this.clock().getTime();
    const all = this.store.listBotMemoriesRaw(botId, { includeSuppressed: true });
    let pruned = 0;
    for (const rec of all) {
      if (rec.expiresAt && Date.parse(rec.expiresAt) <= nowMs) {
        this.store.deleteBotMemoryRaw(rec.id);
        pruned += 1;
      }
    }
    return pruned;
  }
}
