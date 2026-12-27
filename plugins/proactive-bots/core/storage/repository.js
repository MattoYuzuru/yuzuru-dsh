import { recentTurns } from '../shared/chat-reply.js';
import { prepareSurfaceMessage } from '../surfaces/protocol.js';
/**
 * Repository interface + fast `MemoryProactiveRepository` with FIFO write
 * serialization and strict optimistic-concurrency (CAS `revision`) checks.
 */

import { ConflictError, NotFoundError } from '../shared/errors.js';
import {
  validateApprovalRequestRecord,
  validateAuditEvent,
  validateBotManifest,
  validateBotMemoryRecord,
  validateBotSoul,
  validateCrossBotMemoryGrant,
  validateDeliveryEnvelope,
  validateFleetSettings,
  patchFleetSettings,
  validateLifeGraphEdge,
  validateLifeGraphEntity,
  validateMissionRecord,
  validateRunRecord,
  validateTriggerSpec,
} from '../domain/schemas.js';

/**
 * Simple per-key FIFO write serializer so concurrent mutations never interleave.
 */
export class FifoWriteQueue {
  constructor() {
    this._tails = new Map();
  }

  enqueue(key, fn) {
    const prev = this._tails.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const cleanup = run.then(
      () => {},
      () => {},
    ).finally(() => {
      if (this._tails.get(key) === cleanup) {
        this._tails.delete(key);
      }
    });
    this._tails.set(key, cleanup);
    return run;
  }
}

export class ProactiveRepository {
  async close() {}
}

const MAX_RUNS = 500;
const MAX_DELIVERIES = 500;
const MAX_AUDIT_EVENTS = 2000;
const MAX_CALL_RECORDS = 200;
const MAX_RESOLVED_APPROVALS = 300;

function pruneMapByTimestamp(map, maxSize, tsGetter) {
  if (map.size <= maxSize) return;
  const entries = [...map.entries()].sort((a, b) =>
    String(tsGetter(a[1]) ?? '').localeCompare(String(tsGetter(b[1]) ?? '')),
  );
  const removeCount = entries.length - maxSize;
  for (let i = 0; i < removeCount; i++) {
    map.delete(entries[i][0]);
  }
}

function pruneResolvedApprovalsMap(map, maxResolved = MAX_RESOLVED_APPROVALS) {
  const resolved = [];
  for (const [id, rec] of map.entries()) {
    if (rec.status !== 'pending' && rec.status !== 'paused_by_kill_switch') {
      resolved.push([id, rec]);
    }
  }
  if (resolved.length <= maxResolved) return;
  resolved.sort((a, b) =>
    String(a[1].decidedAt ?? a[1].createdAt ?? '').localeCompare(String(b[1].decidedAt ?? b[1].createdAt ?? '')),
  );
  const removeCount = resolved.length - maxResolved;
  for (let i = 0; i < removeCount; i++) {
    map.delete(resolved[i][0]);
  }
}

function applyTriggerRuntimePatch(existingTrigger, patch) {
  if (!patch || typeof patch !== 'object') return existingTrigger;
  const src = patch.runtimeState && typeof patch.runtimeState === 'object' ? patch.runtimeState : patch;
  const current = existingTrigger.runtimeState ?? {};
  const nextRuntime = {
    ...current,
    ...(src.nextFireAt !== undefined ? { nextFireAt: src.nextFireAt } : {}),
    ...(src.lastFiredAt !== undefined ? { lastFiredAt: src.lastFiredAt } : {}),
    ...(src.lastOutcome !== undefined ? { lastOutcome: src.lastOutcome } : {}),
    ...(src.consecutiveNoAction !== undefined
      ? { consecutiveNoAction: src.consecutiveNoAction }
      : (src.consecutiveNoActionCount !== undefined ? { consecutiveNoAction: src.consecutiveNoActionCount } : {})),
    ...(src.consecutiveErrors !== undefined ? { consecutiveErrors: src.consecutiveErrors } : {}),
    ...(src.backoffUntil !== undefined ? { backoffUntil: src.backoffUntil } : {}),
    ...(src.currentIntervalMs !== undefined ? { currentIntervalMs: src.currentIntervalMs } : {}),
  };
  return validateTriggerSpec({ ...existingTrigger, runtimeState: nextRuntime });
}

export class MemoryProactiveRepository extends ProactiveRepository {
  constructor({ initialSettings = {}, clock = () => new Date() } = {}) {
    super();
    this.clock = clock;
    this.queue = new FifoWriteQueue();
    this.settings = validateFleetSettings(initialSettings, undefined, { now: clock() });
    this.bots = new Map();
    this.souls = new Map();
    this.soulVersions = new Map(); // botId -> BotSoul[]
    this.triggers = new Map(); // botId -> TriggerSpec[]
    this.botMemories = new Map(); // memId -> BotMemoryRecord
    this.missions = new Map();
    this.runs = new Map();
    this.approvals = new Map();
    this.deliveries = new Map();
    this.auditEvents = []; // ordered by seq
    this.auditCheckpoint = null; // { seq, hash } of last pruned event
    this.entities = new Map();
    this.edges = new Map();
    this.grants = new Map();
    this.chatMessages = new Map(); // botId -> ChatMessage[]
    this.callRecords = new Map(); // callId -> CallRecord
  }

  async getSettings() {
    return structuredClone(this.settings);
  }

  async saveSettings(patch, { expectedRevision } = {}) {
    return this.queue.enqueue('meta/settings', async () => {
      if (expectedRevision !== undefined && expectedRevision !== this.settings.revision) {
        throw new ConflictError('Settings revision mismatch', {
          expectedRevision,
          actualRevision: this.settings.revision,
        });
      }
      const next = patchFleetSettings(this.settings, patch, { now: this.clock() });
      this.settings = next;
      return structuredClone(next);
    });
  }

  async getBot(botId) {
    const hit = this.bots.get(botId);
    return hit ? structuredClone(hit) : null;
  }

  async getBotBySlug(slug) {
    for (const bot of this.bots.values()) {
      if (bot.slug === slug) return structuredClone(bot);
    }
    return null;
  }

  _resolveFallbackBotId() {
    for (const bot of this.bots.values()) {
      if (bot.status !== 'archived' && bot.role === 'chief_meta') return bot.id;
    }
    for (const bot of this.bots.values()) {
      if (bot.status !== 'archived') return bot.id;
    }
    return 'bot_prime';
  }

  async listBots({ status, horizon, includeArchived = false } = {}) {
    const primaryBotId = this.settings?.primaryBotId ?? null;
    const out = [];
    for (const bot of this.bots.values()) {
      if (!includeArchived && bot.status === 'archived' && status !== 'archived') continue;
      if (status && bot.status !== status) continue;
      if (horizon && bot.horizon !== horizon) continue;
      out.push(structuredClone(bot));
    }
    return out.sort((a, b) => {
      if (primaryBotId) {
        if (a.id === primaryBotId && b.id !== primaryBotId) return -1;
        if (b.id === primaryBotId && a.id !== primaryBotId) return 1;
      }
      const aChief = a.role === 'chief_meta' ? 0 : 1;
      const bChief = b.role === 'chief_meta' ? 0 : 1;
      if (aChief !== bChief) return aChief - bChief;
      if (a.id === 'bot_prime') return -1;
      if (b.id === 'bot_prime') return 1;
      return a.name.localeCompare(b.name);
    });
  }

  async saveBot(manifest, { expectedRevision } = {}) {
    return this.queue.enqueue('bots/__slug__', () =>
      this.queue.enqueue(`bot/${manifest.id}`, async () => {
        const existing = this.bots.get(manifest.id);
        if (expectedRevision !== undefined) {
          if (!existing) {
            throw new NotFoundError(`Bot not found: ${manifest.id}`, { botId: manifest.id });
          }
          if (existing.revision !== expectedRevision) {
            throw new ConflictError(`CAS revision conflict for bot ${manifest.id}`, {
              botId: manifest.id,
              expectedRevision,
              actualRevision: existing.revision,
            });
          }
        }
        // Enforce unique slug across non-archived bots
        for (const other of this.bots.values()) {
          if (other.id !== manifest.id && other.slug === manifest.slug && other.status !== 'archived') {
            throw new ConflictError(`Bot slug already in use: ${manifest.slug}`, { slug: manifest.slug });
          }
        }
        const nextRev = existing ? existing.revision + 1 : (manifest.revision ?? 1);
        const validated = validateBotManifest({
          ...manifest,
          // Only the owner's atomic patch can change this. Ignore copies, imports and stale saves.
          ownMemoryGrant: existing?.ownMemoryGrant,
          revision: nextRev,
          createdAt: existing?.createdAt ?? manifest.createdAt,
          updatedAt: this.clock().toISOString(),
        }, { now: this.clock() });
        this.bots.set(validated.id, validated);
        return structuredClone(validated);
      }),
    );
  }

  async patchBot(botId, mutatorFn) {
    return this.queue.enqueue('bots/__slug__', () =>
      this.queue.enqueue(`bot/${botId}`, async () => {
        const existing = this.bots.get(botId);
        if (!existing) {
          throw new NotFoundError(`Bot not found: ${botId}`, { botId });
        }
        const draft = await mutatorFn(structuredClone(existing));
        if (!draft) return structuredClone(existing);
        const candidateSlug = draft.slug ?? existing.slug;
        for (const other of this.bots.values()) {
          if (other.id !== botId && other.slug === candidateSlug && other.status !== 'archived' && draft.status !== 'archived') {
            throw new ConflictError(`Bot slug already in use: ${candidateSlug}`, { slug: candidateSlug });
          }
        }
        const validated = validateBotManifest({
          ...existing,
          ...draft,
          id: botId,
          revision: existing.revision + 1,
          createdAt: existing.createdAt,
          updatedAt: this.clock().toISOString(),
        }, { now: this.clock() });
        this.bots.set(botId, validated);
        return structuredClone(validated);
      }),
    );
  }

  async deleteBot(botId) {
    return this.queue.enqueue('bots/__slug__', () =>
      this.queue.enqueue(`bot/${botId}`, async () => {
        const deleted = this.bots.delete(botId);
        this.souls.delete(botId);
        this.soulVersions.delete(botId);
        this.triggers.delete(botId);
        this.chatMessages.delete(botId);
        for (const [id, mem] of this.botMemories.entries()) {
          if (mem.botId === botId) this.botMemories.delete(id);
        }
        for (const [id, rec] of this.callRecords.entries()) {
          if (rec.botId === botId) this.callRecords.delete(id);
        }
        for (const [id, run] of this.runs.entries()) {
          if (run.botId === botId) this.runs.delete(id);
        }
        for (const [id, del] of this.deliveries.entries()) {
          if (del.botId === botId) this.deliveries.delete(id);
        }
        for (const [id, apr] of this.approvals.entries()) {
          if (apr.botId === botId) this.approvals.delete(id);
        }
        for (const [id, msn] of this.missions.entries()) {
          if (msn.botId === botId) this.missions.delete(id);
        }
        return deleted;
      }),
    );
  }

  async wipeAllData() {
    return this.queue.enqueue('bots/__slug__', async () => {
      this.bots.clear();
      this.souls.clear();
      this.soulVersions.clear();
      this.triggers.clear();
      this.botMemories.clear();
      this.missions.clear();
      this.runs.clear();
      this.approvals.clear();
      this.deliveries.clear();
      this.auditEvents = [];
      this.auditCheckpoint = null;
      this.entities.clear();
      this.edges.clear();
      this.grants.clear();
      this.chatMessages.clear();
      this.callRecords.clear();
      return true;
    });
  }

  async getSoul(botId) {
    const hit = this.souls.get(botId);
    return hit ? structuredClone(hit) : null;
  }

  async listSoulVersions(botId) {
    return structuredClone(this.soulVersions.get(botId) ?? []);
  }

  async saveSoul(soul) {
    return this.queue.enqueue(`soul/${soul.botId}`, async () => {
      const prev = this.souls.get(soul.botId);
      const nextVer = prev ? prev.version + 1 : (soul.version ?? 1);
      const validated = validateBotSoul({
        ...soul,
        version: nextVer,
        updatedAt: this.clock().toISOString(),
      }, { now: this.clock() });
      this.souls.set(validated.botId, validated);
      const ring = this.soulVersions.get(validated.botId) ?? [];
      ring.push(structuredClone(validated));
      if (ring.length > 20) ring.shift();
      this.soulVersions.set(validated.botId, ring);
      return structuredClone(validated);
    });
  }

  async getTriggers(botId) {
    return structuredClone(this.triggers.get(botId) ?? []);
  }

  async saveTriggers(botId, triggerList) {
    return this.queue.enqueue(`triggers/${botId}`, async () => {
      const validated = (Array.isArray(triggerList) ? triggerList : []).map(t => validateTriggerSpec({ ...t, botId }));
      this.triggers.set(botId, validated);
      return structuredClone(validated);
    });
  }

  async updateTriggerRuntimeStates(botId, stateUpdatesById = {}) {
    return this.queue.enqueue(`triggers/${botId}`, async () => {
      const current = this.triggers.get(botId) ?? [];
      if (current.length === 0 || !stateUpdatesById || typeof stateUpdatesById !== 'object') {
        return structuredClone(current);
      }
      const next = current.map((trg) => {
        const patch = stateUpdatesById instanceof Map ? stateUpdatesById.get(trg.id) : stateUpdatesById[trg.id];
        return patch ? applyTriggerRuntimePatch(trg, patch) : trg;
      });
      this.triggers.set(botId, next);
      return structuredClone(next);
    });
  }

  async saveBotMemory(record) {
    return this.queue.enqueue(`botmem/${record.botId}`, async () => {
      const existing = record.id ? this.botMemories.get(record.id) : null;
      const validated = validateBotMemoryRecord({
        ...record,
        revision: existing ? existing.revision + 1 : (record.revision ?? 1),
        updatedAt: this.clock().toISOString(),
      }, { now: this.clock() });
      this.botMemories.set(validated.id, validated);
      return structuredClone(validated);
    });
  }

  async listBotMemories(botId, { layer } = {}) {
    const out = [];
    for (const mem of this.botMemories.values()) {
      if (botId && mem.botId !== botId) continue;
      if (layer && mem.layer !== layer) continue;
      out.push(structuredClone(mem));
    }
    return out;
  }

  async deleteBotMemory(memId) {
    return this.botMemories.delete(memId);
  }

  async getMission(missionId) {
    const hit = this.missions.get(missionId);
    return hit ? structuredClone(hit) : null;
  }

  async listMissions({ botId, status } = {}) {
    const out = [];
    for (const m of this.missions.values()) {
      if (botId && m.botId !== botId) continue;
      if (status && m.status !== status) continue;
      out.push(structuredClone(m));
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async saveMission(mission, { expectedRevision } = {}) {
    return this.queue.enqueue(`mission/${mission.id ?? 'new'}`, async () => {
      const existing = mission.id ? this.missions.get(mission.id) : null;
      if (expectedRevision !== undefined) {
        if (!existing) throw new NotFoundError(`Mission not found: ${mission.id}`);
        if (existing.revision !== expectedRevision) {
          throw new ConflictError(`CAS revision conflict for mission ${mission.id}`, {
            missionId: mission.id,
            expectedRevision,
            actualRevision: existing.revision,
          });
        }
      }
      const validated = validateMissionRecord({
        ...mission,
        revision: existing ? existing.revision + 1 : (mission.revision ?? 1),
        createdAt: existing?.createdAt ?? mission.createdAt,
        updatedAt: this.clock().toISOString(),
      }, { now: this.clock() });
      this.missions.set(validated.id, validated);
      return structuredClone(validated);
    });
  }

  async getRun(runId) {
    const hit = this.runs.get(runId);
    return hit ? structuredClone(hit) : null;
  }

  async listRuns({ botId, missionId, limit = 50 } = {}) {
    const out = [];
    for (const r of this.runs.values()) {
      if (botId && r.botId !== botId) continue;
      if (missionId && r.missionId !== missionId) continue;
      out.push(structuredClone(r));
    }
    return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
  }

  async saveRun(run) {
    return this.queue.enqueue(`run/${run.id ?? 'new'}`, async () => {
      const validated = validateRunRecord(run, { now: this.clock() });
      this.runs.set(validated.id, validated);
      pruneMapByTimestamp(this.runs, MAX_RUNS, r => r.startedAt);
      return structuredClone(validated);
    });
  }

  async getApproval(approvalId) {
    const hit = this.approvals.get(approvalId);
    return hit ? structuredClone(hit) : null;
  }

  async listApprovals({ botId, status } = {}) {
    const out = [];
    for (const a of this.approvals.values()) {
      if (botId && a.botId !== botId) continue;
      if (status && a.status !== status) continue;
      out.push(structuredClone(a));
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async saveApproval(approval) {
    return this.queue.enqueue(`approval/${approval.id ?? 'new'}`, async () => {
      const validated = validateApprovalRequestRecord(approval, { now: this.clock() });
      this.approvals.set(validated.id, validated);
      pruneResolvedApprovalsMap(this.approvals, MAX_RESOLVED_APPROVALS);
      return structuredClone(validated);
    });
  }

  async getDelivery(envelopeId) {
    const hit = this.deliveries.get(envelopeId);
    return hit ? structuredClone(hit) : null;
  }

  async listDeliveries({ botId, level, limit = 100 } = {}) {
    const out = [];
    for (const d of this.deliveries.values()) {
      if (botId && d.botId !== botId) continue;
      if (level && d.level !== level) continue;
      out.push(structuredClone(d));
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }

  async saveDelivery(envelope) {
    return this.queue.enqueue(`delivery/${envelope.id ?? 'new'}`, async () => {
      const validated = validateDeliveryEnvelope(envelope, { now: this.clock() });
      this.deliveries.set(validated.id, validated);
      pruneMapByTimestamp(this.deliveries, MAX_DELIVERIES, d => d.createdAt);
      return structuredClone(validated);
    });
  }

  async appendAuditEvent(event) {
    return this.queue.enqueue('audit/chain', async () => {
      const validated = validateAuditEvent(event, { now: this.clock() });
      this.auditEvents.push(validated);
      if (this.auditEvents.length > MAX_AUDIT_EVENTS) {
        const dropped = this.auditEvents.splice(0, this.auditEvents.length - MAX_AUDIT_EVENTS);
        const lastPruned = dropped[dropped.length - 1];
        if (lastPruned) {
          this.auditCheckpoint = { seq: lastPruned.seq, lastPrunedSeq: lastPruned.seq, hash: lastPruned.hash };
        }
      }
      return structuredClone(validated);
    });
  }

  async getAuditCheckpoint() {
    return this.auditCheckpoint ? structuredClone(this.auditCheckpoint) : null;
  }

  async listAuditEvents({ botId, since, riskTiers, actionTypes, runId, limit = 500 } = {}) {
    let out = this.auditEvents;
    if (botId) out = out.filter(e => e.botId === botId);
    if (runId) out = out.filter(e => e.runId === runId);
    if (since) out = out.filter(e => e.timestamp >= since);
    if (Array.isArray(riskTiers) && riskTiers.length > 0) {
      const set = new Set(riskTiers);
      out = out.filter(e => set.has(e.riskTier));
    }
    if (Array.isArray(actionTypes) && actionTypes.length > 0) {
      const set = new Set(actionTypes);
      out = out.filter(e => set.has(e.actionType));
    }
    return structuredClone(out.slice(-limit));
  }

  async getLastAuditEvent() {
    if (this.auditEvents.length === 0) return null;
    return structuredClone(this.auditEvents[this.auditEvents.length - 1]);
  }

  async saveLifeGraphEntity(entity) {
    return this.queue.enqueue(`entity/${entity.id ?? 'new'}`, async () => {
      const existing = entity.id ? this.entities.get(entity.id) : null;
      const validated = validateLifeGraphEntity({
        ...entity,
        revision: existing ? existing.revision + 1 : (entity.revision ?? 1),
        updatedAt: this.clock().toISOString(),
      }, { now: this.clock() });
      this.entities.set(validated.id, validated);
      return structuredClone(validated);
    });
  }

  async getLifeGraphEntity(id) {
    const hit = this.entities.get(id);
    return hit ? structuredClone(hit) : null;
  }

  async listLifeGraphEntities() {
    return [...this.entities.values()].map(e => structuredClone(e));
  }

  async saveLifeGraphEdge(edge) {
    return this.queue.enqueue(`edge/${edge.id ?? 'new'}`, async () => {
      const existing = edge.id ? this.edges.get(edge.id) : null;
      const validated = validateLifeGraphEdge({
        ...edge,
        revision: existing ? existing.revision + 1 : (edge.revision ?? 1),
        updatedAt: this.clock().toISOString(),
      }, { now: this.clock() });
      this.edges.set(validated.id, validated);
      return structuredClone(validated);
    });
  }

  async getLifeGraphEdge(id) {
    const hit = this.edges.get(id);
    return hit ? structuredClone(hit) : null;
  }

  async listLifeGraphEdges() {
    return [...this.edges.values()].map(e => structuredClone(e));
  }

  async saveGrant(grant) {
    return this.queue.enqueue(`grant/${grant.id ?? 'new'}`, async () => {
      const validated = validateCrossBotMemoryGrant(grant, { now: this.clock() });
      this.grants.set(validated.id, validated);
      return structuredClone(validated);
    });
  }

  async listGrants({ requesterBotId, targetBotId } = {}) {
    const out = [];
    for (const g of this.grants.values()) {
      if (requesterBotId && g.requesterBotId !== requesterBotId) continue;
      if (targetBotId && g.targetBotId !== targetBotId && g.targetBotId !== '*') continue;
      out.push(structuredClone(g));
    }
    return out;
  }

  async appendChatMessage(message) {
    message = prepareSurfaceMessage(message);
    const botId = String(message?.botId || this._resolveFallbackBotId()).trim();
    return this.queue.enqueue(`chat/${botId}`, async () => {
      const nowIso = this.clock().toISOString();
      const record = {
        id: String(message?.id || `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`),
        botId,
        role: String(message?.role || 'assistant'),
        text: String(message?.text ?? ''),
        createdAt: String(message?.createdAt || nowIso),
        ...(message?.runId ? { runId: String(message.runId) } : {}),
        ...(message?.callId ? { callId: String(message.callId) } : {}),
        ...(message?.callMeta ? { callMeta: structuredClone(message.callMeta) } : {}),
        ...(message?.dryRun ? { dryRun: true } : {}),
        ...(message?.sessionId ? { sessionId: String(message.sessionId) } : {}),
        ...(message?.envelopeId ? { envelopeId: String(message.envelopeId) } : {}),
        ...(message?.attachments !== undefined ? { attachments: structuredClone(message.attachments) } : {}),
        ...(message?.lanes !== undefined ? { lanes: structuredClone(message.lanes) } : {}),
        ...(message?.visualSpec !== undefined ? { visualSpec: structuredClone(message.visualSpec) } : {}),
        ...(message?.metadata ? { metadata: structuredClone(message.metadata) } : {}),
      };
      const list = this.chatMessages.get(botId) ?? [];
      const existingIdx = list.findIndex(m => m.id === record.id);
      if (existingIdx >= 0) list[existingIdx] = record;
      else list.push(record);
      list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      if (list.length > 400) list.splice(0, list.length - 400);
      this.chatMessages.set(botId, list);
      return structuredClone(record);
    });
  }

  async listChatMessages(botId, { limit = 120, contextChannel } = {}) {
    const list = this.chatMessages.get(botId) ?? [];
    return recentTurns(list, limit, contextChannel);
  }

  async saveCallRecord(record) {
    const id = String(record?.id ?? record?.callId ?? `call_${Date.now().toString(36)}`).trim();
    return this.queue.enqueue(`call/${id}`, async () => {
      const nowIso = this.clock().toISOString();
      const existing = this.callRecords.get(id) ?? null;
      const saved = {
        ...(existing ?? {}),
        ...structuredClone(record),
        id,
        callId: id,
        botId: String(record?.botId ?? existing?.botId ?? this._resolveFallbackBotId()),
        startedAt: String(record?.startedAt ?? existing?.startedAt ?? nowIso),
        endedAt: record?.endedAt ? String(record.endedAt) : (existing?.endedAt ?? null),
        updatedAt: nowIso,
      };
      this.callRecords.set(id, saved);
      pruneMapByTimestamp(this.callRecords, MAX_CALL_RECORDS, c => c.startedAt);
      return structuredClone(saved);
    });
  }

  async getCallRecord(callId) {
    const hit = this.callRecords.get(String(callId ?? '').trim());
    return hit ? structuredClone(hit) : null;
  }

  async listCallRecords({ botId, limit = 50 } = {}) {
    const out = [];
    for (const c of this.callRecords.values()) {
      if (botId && c.botId !== botId) continue;
      out.push(structuredClone(c));
    }
    return out
      .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')))
      .slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  }
}
