import { canonicalJson, sha256Hex } from '../shared/hash.js';
import { PolicyDeniedError, ValidationError } from '../shared/errors.js';

const hashRecord = rec => rec.fromEntityId
  ? sha256Hex(`${rec.fromEntityId}|${rec.relation}|${rec.toEntityId}|${rec.summaryText}`)
  : rec.botId
    ? sha256Hex(`${rec.botId}|${rec.title}|${rec.content}`)
    : sha256Hex(`${rec.canonicalName}|${rec.summary}`);

function ownerOf(rec) {
  return rec.botId || rec.provenance?.botId || rec.provenance?.at?.(-1)?.botId;
}

function autoTarget(entity, edge) {
  // v2 generated an unlabelled target with a fixed prefix and duplicated the
  // exact edge summary. Never infer ownership from a name alone.
  return entity?.attributes?.autoFact === true || (entity?.summary === edge.summaryText
    && edge.fromEntityId === 'ent_user_self' && edge.provenance?.sourceKind === 'user_chat'
    && /^(?:Note|UserName|University|Person|Preference|Dislike|Project|Academic|Commitment): /u.test(entity.canonicalName));
}

// Pre-v3 graph entries have run IDs but no episode FK. Recover only exact run
// matches within the originating bot. New evidence is written with the edge.
export function recordEvidence(store, edge, { botId, runId, episodicId }) {
  if (!episodicId) return;
  store.db.prepare('INSERT OR IGNORE INTO memory_evidence VALUES (?,?,?,?)')
    .run(edge.id, botId, episodicId, runId ?? null);
}

// Automatic prompts and recent chat must not revive a former value. An
// explicit history read can still use the original, unexpired conversation.
export function pastTurn(store, botId, runId) {
  return Boolean(botId && runId && store?.db?.prepare(
    "SELECT 1 FROM memory_suppressions WHERE kind='past_run' AND target_id=?",
  ).get(sha256Hex([botId, runId])));
}

// All calls run in the same transaction as the owner's observation.
export function retractEdges(store, edges, at, replacement = null, past = []) {
  const revokedBy = replacement?.id ?? null;
  for (const edge of edges) {
    store.upsertEdge({
      ...edge, revokedBy, validTo: at, expiredAt: at, status: 'retracted',
      revision: edge.revision + 1, updatedAt: at,
    });
    if (typeof store.deleteWarmVector === 'function') store.deleteWarmVector(edge.id);
    else store.db.prepare('DELETE FROM warm_vectors WHERE record_id = ?').run(edge.id);
  }
  retireMemory(store, { edges, past });
  for (const old of edges) {
    if (old.toEntityId === replacement?.toEntityId) continue;
    const target = store.getEntityRaw(old.toEntityId);
    if (!target?.attributes?.autoFact || store.listEdgesRaw({ toEntityId: target.id }).length) continue;
    store.upsertEntity({ ...target, status: 'retracted', revokedBy, validTo: at });
  }
}

// Corrections quarantine derivatives but preserve the old, dated graph edge for
// explicit historical inspection. Forget removes the same lineage from snapshots too.
export function retireMemory(store, {
  edges = [], entities = [], memories = [], forget = false, reason = 'user_forget', clearScope = null, past = [],
} = {}) {
  const sources = new Set([...edges, ...entities, ...memories].map(r => r.id));
  const memoryIds = new Set(memories.map(m => m.id));
  const byRun = new Set();
  const affectedBots = new Set();
  const pastRuns = new Set(past.map(p => JSON.stringify([p.bot_id, p.run_id])));
  function markRun(botId, runId) {
    if (!botId || !runId) return;
    const key = JSON.stringify([botId, runId]);
    if (pastRuns.has(key)) {
      store.db.prepare("INSERT OR IGNORE INTO memory_suppressions VALUES ('past_run',?)").run(sha256Hex([botId, runId]));
    } else store.suppressHistory(botId, runId);
    byRun.add(key);
    affectedBots.add(botId);
  }
  for (const mem of memories) markRun(mem.botId, mem.sourceRunId);
  const links = store.db.prepare('SELECT * FROM memory_evidence WHERE edge_id=?');
  for (const edge of edges) {
    for (const link of links.all(edge.id)) {
      memoryIds.add(link.episode_id);
      affectedBots.add(link.bot_id);
      markRun(link.bot_id, link.run_id);
    }
    const p = edge.provenance;
    if (p?.sourceKind === 'user_chat' && edge.trustTier === 'T0_USER_EXPLICIT') {
      markRun(p.botId, p.runId);
    }
  }

  // Include already compacted episodes (which may only remain in a snapshot).
  const snapshots = forget ? store.db.prepare('SELECT snapshot_id, snapshot_json FROM memory_snapshots').all()
    .map(row => ({ id: row.snapshot_id, state: JSON.parse(row.snapshot_json) })) : [];
  const records = store.listBotMemoriesRaw(null, { includeSuppressed: true });
  const archived = snapshots.flatMap(s => s.state.botMemories ?? []);
  const all = [...records, ...archived];
  for (const rec of all) {
    if (clearScope?.(rec)) {
      memoryIds.add(rec.id);
      markRun(rec.botId, rec.sourceRunId);
    }
    if (rec.sourceRunId && byRun.has(JSON.stringify([rec.botId, rec.sourceRunId]))) memoryIds.add(rec.id);
    // v2 rolling digests have no per-line provenance. Never trust one again
    // after its source was removed. v3 digests declare their last eight sources.
    if (!rec.lineageEventIds?.length && affectedBots.has(rec.botId) && rec.tags?.includes('auto_digest')) {
      memoryIds.add(rec.id);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const rec of all) {
      if (memoryIds.has(rec.id)) continue;
      if (rec.lineageEventIds?.some(id => sources.has(id) || memoryIds.has(id))) {
        memoryIds.add(rec.id);
        changed = true;
      }
    }
  }
  for (const mem of all) {
    if (memoryIds.has(mem.id)) markRun(mem.botId, mem.sourceRunId);
  }
  for (const id of memoryIds) sources.add(id);
  if (!forget) {
    // Keep only the verified original turns, never answers or summaries
    // derived from them. Ordinary suppression and forget still take precedence.
    for (const source of past) {
      memoryIds.delete(source.episode_id);
      store.db.prepare('DELETE FROM dream_inputs WHERE record_id=?').run(source.episode_id);
    }
    const suppress = store.db.prepare("INSERT OR IGNORE INTO memory_suppressions VALUES ('record',?)");
    for (const id of memoryIds) suppress.run(id);
    for (const edge of edges) store.db.prepare("INSERT OR IGNORE INTO memory_suppressions VALUES ('edge',?)").run(edge.id);
    return;
  }

  const removeTrigger = store.db.prepare('DELETE FROM prospective_triggers WHERE id=?');
  for (const row of store.db.prepare('SELECT id,linked_edge_ids_json FROM prospective_triggers').all()) {
    if (JSON.parse(row.linked_edge_ids_json).some(id => sources.has(id))) removeTrigger.run(row.id);
  }
  const removeEvidence = store.db.prepare('DELETE FROM memory_evidence WHERE edge_id=?');
  for (const edge of edges) {
    store.addTombstone(edge.id, { contentHash: hashRecord(edge), reason });
    store.deleteEdgeRaw(edge.id);
    removeEvidence.run(edge.id);
  }
  for (const entity of entities) {
    store.addTombstone(entity.id, { contentHash: hashRecord(entity), reason });
    store.deleteEntityRaw(entity.id);
  }
  const liveIds = new Set(records.map(m => m.id));
  for (const id of memoryIds) {
    const mem = store.getBotMemoryRaw(id);
    // Mutable digests are replaceable; never tombstone their stable ID.
    if (mem && !mem.tags.includes('auto_digest') && !clearScope) {
      store.addTombstone(id, { contentHash: hashRecord(mem), reason });
    }
    if (liveIds.has(id)) store.deleteBotMemoryRaw(id);
  }
  const rewrite = store.db.prepare('UPDATE memory_snapshots SET snapshot_json=?, state_hash=? WHERE snapshot_id=?');
  for (const { id, state } of snapshots) {
    for (const key of ['entities', 'edges', 'botMemories']) {
      state[key] = (state[key] ?? []).filter(rec => !sources.has(rec.id)
        && !sources.has(rec.fromEntityId) && !sources.has(rec.toEntityId));
    }
    const json = canonicalJson(state);
    rewrite.run(json, sha256Hex(json), id);
  }
}

export function forgetGraphRecords(store, { edges = [], entities = [], memories = [], reason, botId }) {
  const entityIds = new Set(entities.map(rec => rec.id));
  const related = new Map(edges.map(edge => [edge.id, edge]));
  for (const id of entityIds) {
    for (const key of ['fromEntityId', 'toEntityId']) {
      for (const edge of store.listEdgesRaw({ [key]: id, includeRevoked: true })) related.set(edge.id, edge);
    }
  }
  for (const edge of related.values()) {
    if (entityIds.has(edge.toEntityId)) continue;
    const entity = store.getEntityRaw(edge.toEntityId);
    if (!autoTarget(entity, edge)) continue;
    const retained = ['fromEntityId', 'toEntityId'].some(key =>
      store.listEdgesRaw({ [key]: entity.id, includeRevoked: true }).some(e => !related.has(e.id)));
    if (!retained) {
      entities.push(ownerOf(entity) ? entity : { ...entity, provenance: [edge.provenance] });
      entityIds.add(entity.id);
    }
  }
  if (botId && [...entities, ...related.values(), ...memories].some(rec => ownerOf(rec) !== botId)) {
    throw new PolicyDeniedError('Memory record is outside the selected bot scope');
  }
  retireMemory(store, { edges: [...related.values()], entities, memories, reason, forget: true });
}

export function hardForget(store, targetId, { reason = 'user_forget', actor = 'user', botId = null } = {}) {
  if (typeof targetId !== 'string' || !targetId.trim()) throw new ValidationError('A memory target ID is required');
  return store._runInTransaction(() => {
    const edge = store.getEdgeRaw(targetId);
    const entity = store.getEntityRaw(targetId);
    const mem = store.getBotMemoryRaw(targetId);
    const records = [edge, entity, mem].filter(Boolean);
    if (records.length > 1) throw new ValidationError('Ambiguous memory target');
    if (!records.length) return { forgotten: store.isTombstoned(targetId), targetId, contentHash: null };
    const contentHash = hashRecord(records[0]);
    const edges = edge ? [edge] : [];
    if (mem) {
      // Forgetting a source must remove facts supported only by that episode.
      // Independently observed facts keep their other, still valid source.
      const evidence = store.db.prepare('SELECT * FROM memory_evidence WHERE episode_id=? AND bot_id=?');
      const alternate = store.db.prepare('SELECT * FROM memory_evidence WHERE edge_id=? AND episode_id!=? LIMIT 1');
      for (const proof of evidence.all(mem.id, mem.botId)) {
        const inferred = store.getEdgeRaw(proof.edge_id);
        if (!inferred || ownerOf(inferred) !== mem.botId) continue;
        const remaining = alternate.get(inferred.id, mem.id);
        if (!remaining) {
          edges.push(inferred);
        } else {
          const retained = store.getBotMemoryRaw(remaining.episode_id);
          store.upsertEdge({
            ...inferred, proofCount: Math.max(1, inferred.proofCount - 1), revision: inferred.revision + 1,
            provenance: {
              ...inferred.provenance, runId: remaining.run_id, episodicId: remaining.episode_id,
              observedAt: retained?.createdAt ?? inferred.provenance.observedAt,
            },
          });
        }
      }
      store.db.prepare('DELETE FROM memory_evidence WHERE episode_id=? AND bot_id=?').run(mem.id, mem.botId);
    }
    forgetGraphRecords(store, {
      edges, entities: entity ? [entity] : [], memories: mem ? [mem] : [], reason, botId,
    });
    store.appendForensicEvent({
      actor, botId: ownerOf(records[0]) ?? 'system', eventType: 'memory.hard_forget',
      compartment: 'INTERNAL', trustTier: 'T0_USER_EXPLICIT', tainted: false, payload: { targetId, contentHash },
    });
    return { forgotten: true, targetId, contentHash };
  });
}
