/**
 * Bifurcated Nightly Dreamer (`NREM` + `REM`) for `@local/dsh-proactive-bots`.
 *
 *  - Takes an immutable `memory_snapshots` checkpoint BEFORE any mutation,
 *    supporting 1-click `rollbackSnapshot(snapshotId)`.
 *  - Phase A (NREM):
 *      • Working Core compaction enforcing `No Taint Laundering`.
 *      • Idiosyncrasy Residual Preservation (scores rare high-specificity user
 *        axioms/exceptions so they are never smoothed into generic "ChatGPTese").
 *      • Two-Part MDL Reconstructability Guard: generates atomic QA control probes
 *        from rare exceptions in raw episodes and verifies reconstructability against
 *        the compacted core; AUTOMATICALLY ROLLS BACK to the pre-NREM snapshot if
 *        rare critical exceptions were dropped!
 *      • Prunes expired episodic logs and applies Elastic-Net GC weight decay.
 *  - Phase B (Lightweight REM):
 *      • Generates <= 1–3 entity-scrubbed cross-branch `Morning Dream Postcards`
 *        (strictly excluding `CONFIDENTIAL_NDA` & `SECRET_NO_MEMORY`).
 *      • Disconfirming-Evidence Audit (anti-sycophancy): checks recurring patterns
 *        against past negative/failure outcomes in Layer A/B.
 */

import { NotFoundError } from '../shared/errors.js';
import { estimateTokens, sha256Hex } from '../shared/hash.js';
import { computeActrRetrieval, propagateTaint } from './dendrem-service.js';

const ENTITY_SCRUB_PATTERNS = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[ENTITY_EMAIL]'],
  [/\+?\d[\d\s()-]{8,}\d/g, '[ENTITY_PHONE]'],
  [/\b(?:https?:\/\/)[^\s]+/gi, '[ENTITY_URL]'],
  [/@[A-Za-z0-9_]{3,}/g, '[ENTITY_HANDLE]'],
  [/\b(?:sk-|ghp_|gho_|glpat-)[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_SECRET]'],
  // Capitalized multi-word proper names (e.g. "Alice Smith", "Acme Corp")
  [/\b[A-ZА-ЯЁ][a-zа-яё]{2,}\s+[A-ZА-ЯЁ][a-zа-яё]{2,}\b/g, '[ENTITY_NAME]'],
];

const EXCEPTION_CUE_RE = /\b(except|unless|never|always|allergic|strictly|must not|only on|edge case|rare|critical|do not)\b|(?:кроме|никогда|всегда|аллерги|строго|нельзя|только по|исключение)/i;

/**
 * Deterministic entity & PII scrubber for REM cross-branch bridges.
 */
export function scrubEntitiesForBridge(text, knownEntityNames = []) {
  let out = String(text ?? '');
  for (const name of knownEntityNames) {
    const clean = String(name ?? '').trim();
    if (clean.length >= 3) {
      const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(escaped, 'gi'), '[ENTITY_REDACTED]');
    }
  }
  for (const [re, replacement] of ENTITY_SCRUB_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/**
 * Extract rare exception / idiosyncratic user-specific control QA probes for Two-Part MDL check.
 */
export function extractControlProbes(records = []) {
  const probes = [];
  for (const rec of records) {
    const text = String(rec?.content ?? rec?.summaryText ?? '');
    const sentences = text.split(/(?<=[.!?;\n])\s+/).map(s => s.trim()).filter(Boolean);
    for (const sentence of sentences) {
      const isIdiosyncratic = rec?.pinned === true
        || rec?.trustTier === 'T0_USER_EXPLICIT'
        || EXCEPTION_CUE_RE.test(sentence);
      if (!isIdiosyncratic) continue;
      // Extract salient keywords (>= 4 chars) to verify factual preservation
      const keywords = [...new Set(
        sentence
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
          .split(/\s+/)
          .filter(w => w.length >= 4 && !['that', 'this', 'with', 'from', 'have', 'when', 'only', 'always', 'never'].includes(w)),
      )];
      if (keywords.length > 0) {
        probes.push({
          sourceId: rec.id,
          sentence,
          keywords: keywords.slice(0, 6),
        });
      }
    }
  }
  return probes;
}

/**
 * Evaluate Two-Part MDL reconstructability of atomic control QA probes against compacted text.
 */
export function evaluateMdlReconstructability(probes, compactedText) {
  if (!Array.isArray(probes) || probes.length === 0) {
    return { score: 1.0, passed: 0, total: 0, droppedProbes: [] };
  }
  const haystack = String(compactedText ?? '').toLowerCase();
  let passed = 0;
  const droppedProbes = [];

  for (const probe of probes) {
    const hits = probe.keywords.filter(kw => haystack.includes(kw)).length;
    const coverage = hits / Math.max(1, probe.keywords.length);
    if (coverage >= 0.6) {
      passed += 1;
    } else {
      droppedProbes.push({ ...probe, coverage: Number(coverage.toFixed(2)) });
    }
  }

  return {
    score: Number((passed / probes.length).toFixed(4)),
    passed,
    total: probes.length,
    droppedProbes,
  };
}

const MAX_COMPACTED_CHARS = 30_000;
const MAX_CHUNK_EPISODES = 25;
const MAX_CHUNK_CHARS = 24_000;
const VALID_BOT_MEMORY_TRUST_TIERS = new Set([
  'T0_USER_EXPLICIT',
  'T1_VERIFIED_LOCAL',
  'T2_PROPOSED',
  'T2_CONFIRMED',
  'T3_EXTERNAL_UNTRUSTED',
]);
const COMPARTMENT_SEVERITY = Object.freeze({
  PUBLIC: 0,
  INTERNAL: 1,
  PERSONAL_PRIVATE: 2,
  CONFIDENTIAL_NDA: 3,
  SECRET_NO_MEMORY: 4,
});

function mostRestrictiveCompartment(compA, compB) {
  const rankA = COMPARTMENT_SEVERITY[compA] ?? 1;
  const rankB = COMPARTMENT_SEVERITY[compB] ?? 1;
  return rankA >= rankB ? (compA || 'INTERNAL') : (compB || 'INTERNAL');
}

function splitRecordsIntoChunks(records = [], maxItems = MAX_CHUNK_EPISODES, maxChars = MAX_CHUNK_CHARS) {
  if (records.length === 0) return [];
  const chunks = [];
  let cur = [];
  let curChars = 0;
  for (const rec of records) {
    const estLineChars = String(rec?.content ?? '').length + String(rec?.title ?? '').length + 20;
    if (cur.length > 0 && (cur.length >= maxItems || curChars + estLineChars > maxChars)) {
      chunks.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(rec);
    curChars += estLineChars;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

function normalizeValidTrustTier(tier, fallback = 'T1_VERIFIED_LOCAL') {
  return VALID_BOT_MEMORY_TRUST_TIERS.has(tier) ? tier : fallback;
}

function boundCompactedText(text, residualSnippets = [], maxChars = MAX_COMPACTED_CHARS) {
  const raw = String(text ?? '');
  if (raw.length <= maxChars) return raw;
  const residualHeader = residualSnippets
    .map(s => `- [RESIDUAL] ${s}`)
    .join('\n');
  if (residualHeader.length >= maxChars) {
    return residualHeader.slice(0, maxChars);
  }
  const remaining = Math.max(0, maxChars - residualHeader.length - 1);
  return remaining > 0
    ? `${residualHeader}\n${raw.slice(0, remaining)}`
    : residualHeader;
}

function isEligibleForVerifiedCompaction(rec) {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.compartment === 'SECRET_NO_MEMORY') return false;
  if (rec.trustTier === 'T2_PROPOSED' || rec.trustTier === 'T3_EXTERNAL_UNTRUSTED') return false;
  if (rec.tainted === true) return false;
  return true;
}

function lowerTrustTier(tierA, tierB) {
  const rank = {
    T0_USER_EXPLICIT: 0,
    T1_VERIFIED_LOCAL: 1,
    T2_CONFIRMED: 2,
    T2_PROPOSED: 3,
    T3_EXTERNAL_UNTRUSTED: 4,
  };
  return (rank[tierA] ?? 1) >= (rank[tierB] ?? 1) ? tierA : tierB;
}

export class NightlyDreamer {
  /**
   * @param {import('../storage/sqlite-dendrem-store.js').SqliteDendremStore} store
   * @param {import('./bot-memory-service.js').BotMemoryService} botMemory
   * @param {{ clock?: () => Date, compactorFn?: (records: any[], residuals: any[]) => Promise<string> | string }} [options]
   */
  constructor(store, botMemory, { clock = () => new Date(), compactorFn = null } = {}) {
    this.store = store;
    this.botMemory = botMemory;
    this.clock = clock;
    this.compactorFn = compactorFn;
  }

  listSnapshots(limit = 16) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 16));
    return this.store.db
      .prepare('SELECT snapshot_id, label, created_at, state_hash FROM memory_snapshots ORDER BY created_at DESC LIMIT ?')
      .all(cap)
      .map(r => ({
        snapshotId: r.snapshot_id,
        label: r.label,
        createdAt: r.created_at,
        stateHash: r.state_hash,
      }));
  }

  listPostcards(limit = 16) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 16));
    const persisted = [];
    try {
      const rows = this.store.db
        .prepare(`SELECT * FROM bot_memory_records m WHERE tags_json LIKE '%"rem_postcard"%'
          AND NOT EXISTS (SELECT 1 FROM memory_suppressions s WHERE s.kind='record' AND s.target_id=m.id)
          ORDER BY created_at DESC LIMIT ?`)
        .all(cap);
      for (const row of rows) {
        let tags = [];
        try { tags = JSON.parse(row.tags_json || '[]'); } catch {}
        persisted.push({
          id: row.id,
          botId: row.bot_id,
          level: 'I1',
          title: row.title,
          abstractBridge: row.content,
          branches: tags.filter(t => t !== 'rem_postcard'),
          entityScrubbed: true,
          createdAt: row.created_at,
        });
      }
    } catch {
      // Never retain an in-memory copy past a correction or forget.
    }

    return persisted;
  }

  /**
   * Execute one full NREM + REM nightly dream cycle with snapshot safety and automatic MDL rollback.
   */
  async runCycle({
    botId,
    minReconstructability = 0.85,
    maxPostcards = 3,
    compactorFn = this.compactorFn,
    label = `dream-${botId}`,
  } = {}) {
    // 1. Capture immutable bot-scoped pre-dream snapshot BEFORE any mutation
    if (!botId || botId === '*' || botId === 'global') throw new NotFoundError('A single bot is required for compaction');
    const snapshot = this.store.createSnapshot(label, { botId, preserveTurns: true });

    const episodics = this.botMemory.list(botId, { layer: 'episodic_run' });
    // Chat turns remain individually searchable for their configured retention
    // period. Never recursively compact pinned summaries, rolling digests or
    // expiring sources into an immortal record.
    const eligibleInputs = episodics.filter(rec => isEligibleForVerifiedCompaction(rec)
      && !rec.expiresAt && !rec.tags.includes('conversation_turn') && !rec.tags.includes('user_chat')
      && !rec.tags.includes('voice_call') && rec.content.length <= MAX_CHUNK_CHARS);

    // 2. Phase A — NREM: Partition strictly by botId + compartment + syncPolicy + trustTier
    // so CONFIDENTIAL_NDA, PERSONAL_PRIVATE, mac_only, and valid trust tiers are ALWAYS preserved!
    const groups = new Map();
    for (const rec of eligibleInputs) {
      const comp = rec.compartment || 'INTERNAL';
      const syncPol = (comp === 'CONFIDENTIAL_NDA' || comp === 'SECRET_NO_MEMORY' || rec.syncPolicy === 'mac_only')
        ? 'mac_only'
        : (rec.syncPolicy || 'cloud_mirror');
      const tier = normalizeValidTrustTier(rec.trustTier, 'T1_VERIFIED_LOCAL');
      const key = `${botId}::${comp}::${syncPol}::${tier}`;
      const list = groups.get(key) ?? [];
      list.push(rec);
      groups.set(key, list);
    }

    let totalResiduals = 0;
    let combinedPassed = 0;
    let combinedTotal = 0;
    const allDropped = [];
    let rolledBack = false;
    let lastMdl = { score: 1.0, passed: 0, total: 0, droppedProbes: [] };
    const dayKey = this.clock().toISOString().slice(0, 10);

    const runTx = (fn) => (typeof this.store._runInTransaction === 'function' ? this.store._runInTransaction(fn) : fn());

    const pending = [];
    for (const [groupKey, groupInputs] of groups.entries()) {
      const [, compartment, groupSyncPolicy, groupTrustTier] = groupKey.split('::');
      // H14: Split large groups into bounded chunks (<= 25 episodes / <= 24,000 chars each)
      // so 100% of episodes are represented in persisted summaries — ZERO silent drops!
      const chunks = splitRecordsIntoChunks(groupInputs, MAX_CHUNK_EPISODES, MAX_CHUNK_CHARS);

      for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
        const chunkInputs = chunks[chunkIdx];
        const controlProbes = extractControlProbes(chunkInputs);
        const residualSnippets = controlProbes.map(p => p.sentence);
        totalResiduals += residualSnippets.length;

        let rawCompacted = '';
        if (typeof compactorFn === 'function') {
          rawCompacted = String(await compactorFn(chunkInputs, residualSnippets) ?? '');
        } else {
          const uniqueLines = [];
          const seen = new Set();
          for (const rec of chunkInputs) {
            const line = `- [${rec.createdAt.slice(0, 10)}] ${rec.title}: ${rec.content}`.replace(/\s+/gu, ' ');
            if (!seen.has(line)) {
              seen.add(line);
              uniqueLines.push(line);
            }
          }
          rawCompacted = uniqueLines.join('\n');
        }

        // Bound strictly <= 30,000 chars BEFORE MDL check so schema validation never truncates verified text
        const compactedText = boundCompactedText(rawCompacted, residualSnippets, MAX_COMPACTED_CHARS);
        const mdl = evaluateMdlReconstructability(controlProbes, compactedText);
        combinedPassed += mdl.passed;
        combinedTotal += mdl.total;
        allDropped.push(...mdl.droppedProbes);

        if (controlProbes.length > 0 && mdl.score < minReconstructability) {
          lastMdl = {
            score: Number((combinedPassed / Math.max(1, combinedTotal)).toFixed(4)),
            passed: combinedPassed,
            total: combinedTotal,
            droppedProbes: allDropped,
          };
          rolledBack = true;
          break;
        }

        const tainted = propagateTaint(chunkInputs);
        const effectiveTrust = tainted
          ? 'T3_EXTERNAL_UNTRUSTED'
          : normalizeValidTrustTier(groupTrustTier, 'T1_VERIFIED_LOCAL');
        const effectiveSyncPolicy = (
          compartment === 'CONFIDENTIAL_NDA'
          || compartment === 'SECRET_NO_MEMORY'
          || groupSyncPolicy === 'mac_only'
          || chunkInputs.some(r => r.syncPolicy === 'mac_only')
        ) ? 'mac_only' : groupSyncPolicy;
        const chunkEpisodics = chunkInputs.filter(r => r.layer === 'episodic_run');
        const chunkLabel = chunks.length > 1 ? ` (${chunkIdx + 1}/${chunks.length})` : '';
        const chunkLineageIds = chunkInputs.map(r => r.id);
        const summaryId = `mem_nrem_${botId}_${dayKey}_${sha256Hex(chunkLineageIds).slice(0, 16)}`;

        pending.push(() => {
          // A compactor may have yielded while the user edited or forgot an input.
          for (const input of chunkInputs) {
            const current = this.store.getBotMemoryRaw(input.id, { botId });
            if (!current || sha256Hex(current) !== sha256Hex(input)
              || this.store.isHistorySuppressed(botId, input.sourceRunId)) return;
          }
          const callerForTier = effectiveTrust === 'T2_CONFIRMED' ? 'user' : 'agent';
          const upserted = this.botMemory.upsert({
            id: summaryId,
            botId,
            layer: 'working_core',
            title: `Nightly NREM Core (${dayKey}) [${compartment}]${chunkLabel}`,
            content: compactedText,
            tags: ['nrem_summary'],
            pinned: true,
            compartment,
            syncPolicy: effectiveSyncPolicy,
            trustTier: effectiveTrust,
            tainted,
            lineageEventIds: chunkLineageIds,
            tokenEstimate: estimateTokens(compactedText),
          }, { caller: callerForTier });

          // H14: Verify summary chunk row is persisted BEFORE deleting source episodes!
          const persisted = this.store.getBotMemoryRaw(upserted.id);
          if (persisted && persisted.botId === botId) {
            const coveredSet = new Set(chunkLineageIds);
            for (const ep of chunkEpisodics) {
              if (coveredSet.has(ep.id)) {
                this.store.deleteBotMemoryRaw(ep.id, { botId });
              }
            }
          }
        });
      }
      if (rolledBack) break;
    }

    const finalMdl = rolledBack
      ? lastMdl
      : {
          score: combinedTotal > 0 ? Number((combinedPassed / combinedTotal).toFixed(4)) : 1.0,
          passed: combinedPassed,
          total: combinedTotal,
          droppedProbes: allDropped,
        };

    // 3. Automatic Rollback if rare exceptions dropped!
    if (rolledBack) {
      // Nothing has been written. Replaying a snapshot here could overwrite
      // unrelated turns which arrived while an async compactor was running.
      this.store.appendForensicEvent({
        actor: 'sleep_worker',
        botId,
        eventType: 'dreamer.nrem.mdl_rollback',
        compartment: 'INTERNAL',
        trustTier: 'T1_VERIFIED_LOCAL',
        tainted: false,
        payload: {
          snapshotId: snapshot.snapshotId,
          mdlScore: finalMdl.score,
          minReconstructability,
          droppedCount: finalMdl.droppedProbes.length,
        },
      });
      return {
        status: 'rolled_back_mdl',
        snapshotId: snapshot.snapshotId,
        nrem: {
          rolledBack: true,
          mdl: finalMdl,
          residualsPreserved: 0,
          prunedExpired: 0,
        },
        rem: {
          postcards: [],
          disconfirmingAudit: [],
        },
      };
    }

    runTx(() => { for (const write of pending) write(); });
    const prunedExpired = this.botMemory.pruneExpired(botId);

    // Apply Elastic-Net weight downscaling on inactive non-pinned edges
    const nowMs = this.clock().getTime();
    let decayedEdges = 0;
    for (const edge of this.store.listEdgesRaw({ includeRevoked: false })) {
      if (edge.decayClass === 'PinnedHard' || edge.provenance?.botId !== botId) continue;
      const elapsedSec = Math.max(0, (nowMs - Date.parse(edge.lastAccessedAt)) / 1000);
      const actr = computeActrRetrieval({
        decayClass: edge.decayClass,
        accessCount: edge.accessCount,
        elapsedSeconds: elapsedSec,
      });
      if (actr.retrievalProb < 0.25 && edge.weight > 0.1) {
        const nextWeight = Number(Math.max(0, edge.weight * 0.92 - 0.02).toFixed(4));
        this.store.upsertEdge({ ...edge, weight: nextWeight, revision: edge.revision + 1 });
        this.store.updateWarmVectorSalience?.(edge.id, nextWeight);
        decayedEdges += 1;
      }
    }

    // 4. Phase B — Lightweight REM: Entity-Scrubbed Cross-Branch Postcards + Disconfirming Audit
    const postcards = this._generateRemPostcards(maxPostcards, { botId });
    const disconfirmingAudit = this._runDisconfirmingAudit(botId);

    this.store.appendForensicEvent({
      actor: 'sleep_worker',
      botId,
      eventType: 'dreamer.cycle.completed',
      compartment: 'INTERNAL',
      trustTier: 'T1_VERIFIED_LOCAL',
      tainted: false,
      payload: {
        snapshotId: snapshot.snapshotId,
        mdlScore: finalMdl.score,
        postcardCount: postcards.length,
        disconfirmingCount: disconfirmingAudit.length,
      },
    });

    return {
      status: 'completed',
      snapshotId: snapshot.snapshotId,
      nrem: {
        rolledBack: false,
        mdl: finalMdl,
        residualsPreserved: totalResiduals,
        prunedExpired,
        decayedEdges,
      },
      rem: {
        postcards,
        disconfirmingAudit,
      },
    };
  }

  _generateRemPostcards(maxPostcards = 3, { botId = 'system' } = {}) {
    const entities = this.store.listEntitiesRaw({ includeRevoked: false });
    const knownNames = entities.flatMap(e => [e.canonicalName, ...(e.aliases ?? [])]);
    // Strictly exclude CONFIDENTIAL_NDA, SECRET_NO_MEMORY, T2_PROPOSED, T3_EXTERNAL_UNTRUSTED, and tainted edges!
    const eligibleEdges = this.store.listEdgesRaw({ includeRevoked: false })
      .filter(e =>
        ['PUBLIC', 'INTERNAL'].includes(e.compartment)
        && ['system', botId].includes(e.provenance?.botId)
        && e.status === 'confirmed' && !e.expiredAt && e.syncPolicy !== 'mac_only'
        && e.trustTier !== 'T2_PROPOSED'
        && e.trustTier !== 'T3_EXTERNAL_UNTRUSTED'
        && e.tainted !== true,
      );

    // Group edges by domainSlice to discover cross-branch structural bridges
    const bySlice = new Map();
    for (const edge of eligibleEdges) {
      const list = bySlice.get(edge.domainSlice) ?? [];
      list.push(edge);
      bySlice.set(edge.domainSlice, list);
    }

    const slices = [...bySlice.keys()];
    const postcards = [];
    const createdAt = this.clock().toISOString();
    const dayTag = createdAt.slice(0, 10);
    for (let i = 0; i < slices.length && postcards.length < maxPostcards; i++) {
      for (let j = i + 1; j < slices.length && postcards.length < maxPostcards; j++) {
        const edgeA = bySlice.get(slices[i])[0];
        const edgeB = bySlice.get(slices[j])[0];
        if (!edgeA || !edgeB) continue;
        const postcardId = `postcard_${dayTag}_${botId}_${i}_${j}`;
        const abstractBridge = `Cross-branch pattern (${slices[i]} ↔ ${slices[j]}): `
          + `"${scrubEntitiesForBridge(edgeA.summaryText, knownNames)}" relates structurally to `
          + `"${scrubEntitiesForBridge(edgeB.summaryText, knownNames)}".`;
        const postcard = {
          id: postcardId,
          botId,
          level: 'I1',
          branches: [slices[i], slices[j]],
          abstractBridge,
          entityScrubbed: true,
          createdAt,
        };
        postcards.push(postcard);
        const derivedCompartment = mostRestrictiveCompartment(
          edgeA.compartment || 'INTERNAL',
          edgeB.compartment || 'INTERNAL',
        );
        const derivedSyncPolicy = (
          edgeA.syncPolicy === 'mac_only'
          || edgeB.syncPolicy === 'mac_only'
          || derivedCompartment === 'CONFIDENTIAL_NDA'
          || derivedCompartment === 'SECRET_NO_MEMORY'
        ) ? 'mac_only' : 'cloud_mirror';
        try {
          this.botMemory.upsert({
            id: postcardId,
            botId: botId || 'system',
            layer: 'semantic_note',
            title: `REM Postcard: ${slices[i]} ↔ ${slices[j]}`,
            content: abstractBridge,
            tags: ['rem_postcard', slices[i], slices[j]],
            lineageEventIds: [edgeA.id, edgeB.id],
            compartment: derivedCompartment,
            syncPolicy: derivedSyncPolicy,
            trustTier: 'T1_VERIFIED_LOCAL',
            tainted: false,
            decayClass: 'Semantic',
            importance: 0.4,
          });
        } catch {
          // Non-fatal if persistence rejected
        }
      }
    }
    return postcards;
  }

  /**
   * Anti-Sycophancy Disconfirming-Evidence Audit: finds active positive plans/commitments
   * that have historical negative-polarity or retracted counter-evidence scoped by
   * `(subject, exclusivityKey/relation)` (`O(E)` map grouping).
   */
  _runDisconfirmingAudit(botId) {
    const allEdges = this.store.listEdgesRaw({ includeRevoked: true })
      .filter(e => ['PUBLIC', 'INTERNAL'].includes(e.compartment) && !e.tainted && e.syncPolicy !== 'mac_only'
        && e.trustTier !== 'T2_PROPOSED' && ['system', botId].includes(e.provenance?.botId));
    const activePositive = allEdges.filter(e => !e.revokedBy && e.polarity === 'positive' && e.status !== 'retracted');
    const counterEvidence = allEdges.filter(e =>
      e.polarity === 'negative'
      || /failed|delayed|bottleneck|risk|broke|overrun|ошибк|задерж|риск|провал/i.test(e.summaryText),
    );

    const bySubjectExclusivity = new Map();
    const bySubjectRelation = new Map();
    const byTarget = new Map();
    const bySubjectPostmortemSlice = new Map();

    for (const neg of counterEvidence) {
      if (neg.exclusivityKey) {
        const ekKey = `${neg.fromEntityId}::ek::${neg.exclusivityKey}`;
        if (!bySubjectExclusivity.has(ekKey)) bySubjectExclusivity.set(ekKey, neg);
      } else {
        const relKey = `${neg.fromEntityId}::rel::${neg.relation}`;
        if (!bySubjectRelation.has(relKey)) bySubjectRelation.set(relKey, neg);
      }
      if (neg.toEntityId && !byTarget.has(neg.toEntityId)) {
        byTarget.set(neg.toEntityId, neg);
      }
      if (neg.relation === 'postmortem' && neg.domainSlice) {
        const pmKey = `${neg.fromEntityId}::pm::${neg.domainSlice}`;
        if (!bySubjectPostmortemSlice.has(pmKey)) bySubjectPostmortemSlice.set(pmKey, neg);
      }
    }

    const findings = [];
    for (const pos of activePositive) {
      if (findings.length >= 10) break;
      let neg = null;
      if (pos.exclusivityKey) {
        neg = bySubjectExclusivity.get(`${pos.fromEntityId}::ek::${pos.exclusivityKey}`) ?? null;
      } else {
        neg = bySubjectRelation.get(`${pos.fromEntityId}::rel::${pos.relation}`) ?? null;
      }
      if (!neg || neg.id === pos.id) {
        const targetNeg = byTarget.get(pos.toEntityId);
        if (targetNeg && targetNeg.id !== pos.id) neg = targetNeg;
      }
      if ((!neg || neg.id === pos.id) && pos.domainSlice && !pos.exclusivityKey) {
        const pmNeg = bySubjectPostmortemSlice.get(`${pos.fromEntityId}::pm::${pos.domainSlice}`);
        if (pmNeg && pmNeg.id !== pos.id) neg = pmNeg;
      }
      if (neg && neg.id !== pos.id) {
        findings.push({
          claimEdgeId: pos.id,
          claimSummary: pos.summaryText,
          disconfirmingEdgeId: neg.id,
          disconfirmingSummary: neg.summaryText,
          domainSlice: pos.domainSlice,
        });
      }
    }
    return findings;
  }

  /**
   * 1-Click Snapshot Rollback restoring all entities, edges, FTS5, warm vectors, and bot memories.
   */
  rollbackSnapshot(snapshotId) {
    const restored = this.store.restoreSnapshot(snapshotId);
    if (!restored) {
      throw new NotFoundError(`Memory snapshot not found: ${snapshotId}`, { snapshotId });
    }
    this.store.appendForensicEvent({
      actor: 'user',
      botId: 'system',
      eventType: 'dreamer.snapshot.rollback',
      compartment: 'INTERNAL',
      trustTier: 'T0_USER_EXPLICIT',
      tainted: false,
      payload: { snapshotId, stateHash: restored.stateHash },
    });
    return restored;
  }
}
