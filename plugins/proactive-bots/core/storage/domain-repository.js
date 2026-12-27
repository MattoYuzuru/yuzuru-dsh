import { recentTurns } from '../shared/chat-reply.js';
import { prepareSurfaceMessage } from '../surfaces/protocol.js';
/**
 * Official `@deepseek-ai/dsh-storage-domain` repository implementation for
 * `@local/dsh-proactive-bots` (`local_proactive_bots` + `local_proactive_life_graph`).
 *
 * Uses `layout: 'per-record'`, FIFO write serialization, and strict CAS `revision`
 * checking matching `@local/dsh-daily-tasks` and `@local/dsh-agent-factory`.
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
import { FifoWriteQueue, ProactiveRepository } from './repository.js';

export const BOTS_DOMAIN_NAME = 'local_proactive_bots';
export const LIFE_GRAPH_DOMAIN_NAME = 'local_proactive_life_graph';
export const STORAGE_DOMAIN_VERSION = 1;

const SAFE_STORAGE_KEY_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * Convert any logical record ID into a collision-free path-safe key accepted by
 * DSH `dsh-storage-json` (`^[a-zA-Z0-9_-]+$`).
 */
export function toSafeStorageKey(id) {
  const raw = String(id ?? '').trim();
  if (!raw) return 'empty';
  if (SAFE_STORAGE_KEY_RE.test(raw)) return raw;
  return `k_${Buffer.from(raw, 'utf8').toString('base64url')}`;
}

function createFallbackSchema(validate) {
  return {
    parse(value) {
      return validate(value);
    },
    safeParse(value) {
      try {
        return { success: true, data: validate(value) };
      } catch (error) {
        return { success: false, error };
      }
    },
  };
}

let cachedSpecsPromise = null;

export async function createProactiveDomainSpecs() {
  if (!cachedSpecsPromise) {
    cachedSpecsPromise = buildProactiveDomainSpecs();
  }
  return cachedSpecsPromise;
}

async function buildProactiveDomainSpecs() {
  try {
    const [{ defineDomain, domainTable }, { z }] = await Promise.all([
      import('@deepseek-ai/dsh-storage-domain'),
      import('zod'),
    ]);

    const anyRecord = z.record(z.string(), z.unknown());

    const botsSpec = defineDomain({
      name: BOTS_DOMAIN_NAME,
      version: STORAGE_DOMAIN_VERSION,
      layout: 'per-record',
      invalidRecords: 'backup-and-skip',
      tables: {
        settings: domainTable(anyRecord),
        bots: domainTable(anyRecord),
        souls: domainTable(anyRecord),
        soul_versions: domainTable(anyRecord),
        triggers: domainTable(anyRecord),
        bot_memories: domainTable(anyRecord),
        missions: domainTable(anyRecord),
        runs: domainTable(anyRecord),
        approvals: domainTable(anyRecord),
        deliveries: domainTable(anyRecord),
        audit: domainTable(anyRecord),
        graph_entities: domainTable(anyRecord),
        graph_edges: domainTable(anyRecord),
        graph_grants: domainTable(anyRecord),
        chat_messages: domainTable(anyRecord),
        call_records: domainTable(anyRecord),
      },
    });

    return { botsSpec };
  } catch {
    const passthrough = (validator) => ({
      valueSchema: createFallbackSchema(validator),
    });
    return {
      botsSpec: {
        name: BOTS_DOMAIN_NAME,
        version: STORAGE_DOMAIN_VERSION,
        layout: 'per-record',
        tables: {
          settings: passthrough(v => validateFleetSettings(v)),
          bots: passthrough(v => validateBotManifest(v)),
          souls: passthrough(v => validateBotSoul(v)),
          soul_versions: passthrough(v => v),
          triggers: passthrough(v => v),
          bot_memories: passthrough(v => validateBotMemoryRecord(v)),
          missions: passthrough(v => validateMissionRecord(v)),
          runs: passthrough(v => validateRunRecord(v)),
          approvals: passthrough(v => validateApprovalRequestRecord(v)),
          deliveries: passthrough(v => validateDeliveryEnvelope(v)),
          audit: passthrough(v => validateAuditEvent(v)),
          graph_entities: passthrough(v => validateLifeGraphEntity(v)),
          graph_edges: passthrough(v => validateLifeGraphEdge(v)),
          graph_grants: passthrough(v => validateCrossBotMemoryGrant(v)),
          chat_messages: passthrough(v => v),
          call_records: passthrough(v => v),
        },
      },
    };
  }
}

function readAllTableValues(table) {
  const values = [];
  if (typeof table.entries === 'function') {
    for (const [, val] of table.entries()) {
      if (val !== undefined) values.push(val);
    }
    return values;
  }
  for (const key of table.keys()) {
    const val = table.get(key);
    if (val !== undefined) values.push(val);
  }
  return values;
}

const MAX_RUNS = 500;
const MAX_DELIVERIES = 500;
const MAX_AUDIT_EVENTS = 2000;
const MAX_CALL_RECORDS = 200;
const MAX_RESOLVED_APPROVALS = 300;

function readAllTableEntries(table) {
  const entries = [];
  if (typeof table.entries === 'function') {
    for (const [k, val] of table.entries()) {
      if (val !== undefined) entries.push([k, val]);
    }
    return entries;
  }
  for (const key of table.keys()) {
    const val = table.get(key);
    if (val !== undefined) entries.push([key, val]);
  }
  return entries;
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

export class DomainProactiveRepository extends ProactiveRepository {
  constructor(botsDomain, graphDomain, { configDefaults = {}, clock = () => new Date() } = {}) {
    super();
    this.botsDomain = botsDomain;
    this.graphDomain = graphDomain;
    this.clock = clock;
    this.queue = new FifoWriteQueue();
    this.configDefaults = validateFleetSettings(configDefaults, undefined, { now: clock() });

    this.settingsTable = botsDomain.table('settings');
    this.botsTable = botsDomain.table('bots');
    this.soulsTable = botsDomain.table('souls');
    this.soulVersionsTable = botsDomain.table('soul_versions');
    this.triggersTable = botsDomain.table('triggers');
    this.botMemoriesTable = botsDomain.table('bot_memories');
    this.missionsTable = botsDomain.table('missions');
    this.runsTable = botsDomain.table('runs');
    this.approvalsTable = botsDomain.table('approvals');
    this.deliveriesTable = botsDomain.table('deliveries');
    this.auditTable = botsDomain.table('audit');

    this.entitiesTable = (graphDomain ?? botsDomain).table(graphDomain ? 'entities' : 'graph_entities');
    this.edgesTable = (graphDomain ?? botsDomain).table(graphDomain ? 'edges' : 'graph_edges');
    this.grantsTable = (graphDomain ?? botsDomain).table(graphDomain ? 'grants' : 'graph_grants');
    this.chatMessagesTable = botsDomain.table('chat_messages');
    this.callRecordsTable = botsDomain.table('call_records');

    // OPT-5: lightweight in-memory indices for slug lookup & table pruning
    this._slugIndex = null; // Map<slug, Set<botId>>
    this._botSlugMap = null; // Map<botId, slug>
    this._pruneIndices = new Map(); // table -> Array<{ key, sortVal }>
  }

  _ensureSlugIndex() {
    if (this._slugIndex) return;
    this._slugIndex = new Map();
    this._botSlugMap = new Map();
    for (const bot of readAllTableValues(this.botsTable)) {
      if (!bot?.id || !bot?.slug) continue;
      this._botSlugMap.set(bot.id, bot.slug);
      let set = this._slugIndex.get(bot.slug);
      if (!set) {
        set = new Set();
        this._slugIndex.set(bot.slug, set);
      }
      set.add(bot.id);
    }
  }

  _updateSlugIndex(bot) {
    if (!this._slugIndex || !bot?.id) return;
    const prevSlug = this._botSlugMap.get(bot.id);
    if (prevSlug && prevSlug !== bot.slug) {
      const prevSet = this._slugIndex.get(prevSlug);
      if (prevSet) {
        prevSet.delete(bot.id);
        if (prevSet.size === 0) this._slugIndex.delete(prevSlug);
      }
    }
    this._botSlugMap.set(bot.id, bot.slug);
    let set = this._slugIndex.get(bot.slug);
    if (!set) {
      set = new Set();
      this._slugIndex.set(bot.slug, set);
    }
    set.add(bot.id);
  }

  _removeSlugIndex(botId) {
    if (!this._slugIndex || !botId) return;
    const prevSlug = this._botSlugMap.get(botId);
    if (prevSlug) {
      const set = this._slugIndex.get(prevSlug);
      if (set) {
        set.delete(botId);
        if (set.size === 0) this._slugIndex.delete(prevSlug);
      }
      this._botSlugMap.delete(botId);
    }
  }

  async _pruneWithIndex(table, maxSize, key, sortVal, filterFn = null, onBeforeDelete = null) {
    if (typeof table.delete !== 'function') return;
    let index = this._pruneIndices.get(table);
    if (!index) {
      index = [];
      for (const [k, val] of readAllTableEntries(table)) {
        if (filterFn && !filterFn(val)) continue;
        index.push({ key: k, sortVal: sortVal(val), val });
      }
      index.sort((a, b) => (a.sortVal < b.sortVal ? -1 : (a.sortVal > b.sortVal ? 1 : 0)));
      this._pruneIndices.set(table, index);
    } else {
      const existingIdx = index.findIndex(item => item.key === key);
      const currentVal = table.get(key);
      if (existingIdx >= 0) index.splice(existingIdx, 1);
      if (!filterFn || filterFn(currentVal)) {
        const entry = { key, sortVal: sortVal(currentVal), val: currentVal };
        if (index.length === 0 || entry.sortVal >= index[index.length - 1].sortVal) {
          index.push(entry);
        } else {
          let lo = 0;
          let hi = index.length;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (index[mid].sortVal <= entry.sortVal) lo = mid + 1;
            else hi = mid;
          }
          index.splice(lo, 0, entry);
        }
      }
    }
    while (index.length > maxSize) {
      const victim = index[0];
      try {
        await table.delete(victim.key);
        index.shift();
        if (onBeforeDelete) await onBeforeDelete(victim.val);
      } catch {
        break;
      }
    }
  }

  static async open(storageDomain, options = {}) {
    const { botsSpec } = await createProactiveDomainSpecs();
    const botsDomain = await storageDomain.open(botsSpec);
    return new DomainProactiveRepository(botsDomain, null, options);
  }

  async getSettings() {
    const stored = this.settingsTable.get('meta_settings');
    if (!stored) return structuredClone(this.configDefaults);
    return validateFleetSettings(stored, this.configDefaults, { now: this.clock() });
  }

  async saveSettings(patch, { expectedRevision } = {}) {
    return this.queue.enqueue('meta_settings', async () => {
      const current = await this.getSettings();
      if (expectedRevision !== undefined && expectedRevision !== current.revision) {
        throw new ConflictError('Settings revision mismatch', {
          expectedRevision,
          actualRevision: current.revision,
        });
      }
      const next = patchFleetSettings(current, patch, { now: this.clock() });
      await this.settingsTable.put('meta_settings', next);
      return structuredClone(next);
    });
  }

  async getBot(botId) {
    const stored = this.botsTable.get(toSafeStorageKey(botId));
    return stored ? structuredClone(stored) : null;
  }

  async getBotBySlug(slug) {
    this._ensureSlugIndex();
    const ids = this._slugIndex.get(slug);
    if (ids) {
      for (const id of ids) {
        const bot = this.botsTable.get(toSafeStorageKey(id));
        if (bot && bot.slug === slug) return structuredClone(bot);
      }
    }
    for (const bot of readAllTableValues(this.botsTable)) {
      if (bot.slug === slug) return structuredClone(bot);
    }
    return null;
  }

  _resolveFallbackBotId() {
    const bots = readAllTableValues(this.botsTable);
    const chief = bots.find(b => b.status !== 'archived' && b.role === 'chief_meta');
    if (chief) return chief.id;
    const active = bots.find(b => b.status !== 'archived');
    if (active) return active.id;
    return 'bot_prime';
  }

  async listBots({ status, horizon, includeArchived = false } = {}) {
    const primaryBotId = this.settingsTable.get('meta_settings')?.primaryBotId ?? null;
    const out = [];
    for (const bot of readAllTableValues(this.botsTable)) {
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
        const safeKey = toSafeStorageKey(manifest.id);
        const existing = this.botsTable.get(safeKey);
        if (expectedRevision !== undefined) {
          if (!existing) throw new NotFoundError(`Bot not found: ${manifest.id}`, { botId: manifest.id });
          if (existing.revision !== expectedRevision) {
            throw new ConflictError(`CAS revision conflict for bot ${manifest.id}`, {
              botId: manifest.id,
              expectedRevision,
              actualRevision: existing.revision,
            });
          }
        }
        this._ensureSlugIndex();
        const slugConflicts = this._slugIndex.get(manifest.slug);
        if (slugConflicts) {
          for (const otherId of slugConflicts) {
            if (otherId === manifest.id) continue;
            const other = this.botsTable.get(toSafeStorageKey(otherId));
            if (other && other.slug === manifest.slug && other.status !== 'archived') {
              throw new ConflictError(`Bot slug already in use: ${manifest.slug}`, { slug: manifest.slug });
            }
          }
        }
        const validated = validateBotManifest({
          ...manifest,
          // Only the owner's atomic patch can change this. Ignore copies, imports and stale saves.
          ownMemoryGrant: existing?.ownMemoryGrant,
          revision: existing ? existing.revision + 1 : (manifest.revision ?? 1),
          createdAt: existing?.createdAt ?? manifest.createdAt,
          updatedAt: this.clock().toISOString(),
        }, { now: this.clock() });
        await this.botsTable.put(toSafeStorageKey(validated.id), validated);
        this._updateSlugIndex(validated);
        return structuredClone(validated);
      }),
    );
  }

  async patchBot(botId, mutatorFn) {
    return this.queue.enqueue('bots/__slug__', () =>
      this.queue.enqueue(`bot/${botId}`, async () => {
        const safeKey = toSafeStorageKey(botId);
        const existing = this.botsTable.get(safeKey);
        if (!existing) {
          throw new NotFoundError(`Bot not found: ${botId}`, { botId });
        }
        const draft = await mutatorFn(structuredClone(existing));
        if (!draft) return structuredClone(existing);
        const candidateSlug = draft.slug ?? existing.slug;
        this._ensureSlugIndex();
        const slugConflicts = this._slugIndex.get(candidateSlug);
        if (slugConflicts && draft.status !== 'archived') {
          for (const otherId of slugConflicts) {
            if (otherId === botId) continue;
            const other = this.botsTable.get(toSafeStorageKey(otherId));
            if (other && other.slug === candidateSlug && other.status !== 'archived') {
              throw new ConflictError(`Bot slug already in use: ${candidateSlug}`, { slug: candidateSlug });
            }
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
        await this.botsTable.put(safeKey, validated);
        this._updateSlugIndex(validated);
        return structuredClone(validated);
      }),
    );
  }

  async deleteBot(botId) {
    return this.queue.enqueue('bots/__slug__', () =>
      this.queue.enqueue(`bot/${botId}`, async () => {
        const safeKey = toSafeStorageKey(botId);
        const removed = await this.botsTable.delete?.(safeKey);
        await this.soulsTable.delete?.(safeKey);
        await this.soulVersionsTable.delete?.(safeKey);
        await this.triggersTable.delete?.(safeKey);
        await this.chatMessagesTable.delete?.(safeKey);
        const cleanByBot = async (table) => {
          if (typeof table.delete !== 'function') return;
          for (const [k, rec] of readAllTableEntries(table)) {
            if (rec?.botId === botId) {
              await table.delete(k);
            }
          }
        };
        await cleanByBot(this.botMemoriesTable);
        await cleanByBot(this.callRecordsTable);
        await cleanByBot(this.runsTable);
        await cleanByBot(this.deliveriesTable);
        await cleanByBot(this.approvalsTable);
        await cleanByBot(this.missionsTable);
        this._removeSlugIndex(botId);
        this._pruneIndices.clear();
        return Boolean(removed);
      }),
    );
  }

  async wipeAllData() {
    return this.queue.enqueue('bots/__slug__', async () => {
      const tables = [
        this.botsTable,
        this.soulsTable,
        this.soulVersionsTable,
        this.triggersTable,
        this.botMemoriesTable,
        this.missionsTable,
        this.runsTable,
        this.approvalsTable,
        this.deliveriesTable,
        this.auditTable,
        this.entitiesTable,
        this.edgesTable,
        this.grantsTable,
        this.chatMessagesTable,
        this.callRecordsTable,
      ];
      for (const table of tables) {
        if (!table || typeof table.delete !== 'function') continue;
        for (const [key] of readAllTableEntries(table)) {
          await table.delete(key);
        }
      }
      await this.settingsTable.delete?.('meta_audit_checkpoint');
      this._slugIndex = null;
      this._botSlugMap = null;
      this._pruneIndices.clear();
      return true;
    });
  }

  async getSoul(botId) {
    const stored = this.soulsTable.get(toSafeStorageKey(botId));
    return stored ? structuredClone(stored) : null;
  }

  async listSoulVersions(botId) {
    const rec = this.soulVersionsTable.get(toSafeStorageKey(botId));
    return structuredClone(Array.isArray(rec?.versions) ? rec.versions : []);
  }

  async saveSoul(soul) {
    return this.queue.enqueue(`soul/${soul.botId}`, async () => {
      const safeKey = toSafeStorageKey(soul.botId);
      const prev = this.soulsTable.get(safeKey);
      const validated = validateBotSoul({
        ...soul,
        version: prev ? prev.version + 1 : (soul.version ?? 1),
        updatedAt: this.clock().toISOString(),
      }, { now: this.clock() });
      const outKey = toSafeStorageKey(validated.botId);
      await this.soulsTable.put(outKey, validated);
      const ring = await this.listSoulVersions(validated.botId);
      ring.push(structuredClone(validated));
      if (ring.length > 20) ring.shift();
      await this.soulVersionsTable.put(outKey, { botId: validated.botId, versions: ring });
      return structuredClone(validated);
    });
  }

  async getTriggers(botId) {
    const stored = this.triggersTable.get(toSafeStorageKey(botId));
    return structuredClone(Array.isArray(stored?.items) ? stored.items : []);
  }

  async saveTriggers(botId, triggerList) {
    return this.queue.enqueue(`triggers/${botId}`, async () => {
      const items = (Array.isArray(triggerList) ? triggerList : []).map(t => validateTriggerSpec({ ...t, botId }));
      await this.triggersTable.put(toSafeStorageKey(botId), { botId, items });
      return structuredClone(items);
    });
  }

  async updateTriggerRuntimeStates(botId, stateUpdatesById = {}) {
    return this.queue.enqueue(`triggers/${botId}`, async () => {
      const safeKey = toSafeStorageKey(botId);
      const stored = this.triggersTable.get(safeKey);
      const current = Array.isArray(stored?.items) ? stored.items : [];
      if (current.length === 0 || !stateUpdatesById || typeof stateUpdatesById !== 'object') {
        return structuredClone(current);
      }
      const items = current.map((trg) => {
        const patch = stateUpdatesById instanceof Map ? stateUpdatesById.get(trg.id) : stateUpdatesById[trg.id];
        return patch ? applyTriggerRuntimePatch(trg, patch) : trg;
      });
      await this.triggersTable.put(safeKey, { botId, items });
      return structuredClone(items);
    });
  }

  async saveBotMemory(record) {
    return this.queue.enqueue(`botmem/${record.botId}`, async () => {
      const existing = record.id ? this.botMemoriesTable.get(toSafeStorageKey(record.id)) : null;
      const validated = validateBotMemoryRecord({
        ...record,
        revision: existing ? existing.revision + 1 : (record.revision ?? 1),
        updatedAt: this.clock().toISOString(),
      }, { now: this.clock() });
      await this.botMemoriesTable.put(toSafeStorageKey(validated.id), validated);
      return structuredClone(validated);
    });
  }

  async listBotMemories(botId, { layer } = {}) {
    return readAllTableValues(this.botMemoriesTable)
      .filter(m => (!botId || m.botId === botId) && (!layer || m.layer === layer))
      .map(m => structuredClone(m));
  }

  async deleteBotMemory(memId) {
    return Boolean(await this.botMemoriesTable.delete?.(toSafeStorageKey(memId)));
  }

  async getMission(missionId) {
    const stored = this.missionsTable.get(toSafeStorageKey(missionId));
    return stored ? structuredClone(stored) : null;
  }

  async listMissions({ botId, status } = {}) {
    return readAllTableValues(this.missionsTable)
      .filter(m => (!botId || m.botId === botId) && (!status || m.status === status))
      .map(m => structuredClone(m))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async saveMission(mission, { expectedRevision } = {}) {
    return this.queue.enqueue(`mission/${mission.id ?? 'new'}`, async () => {
      const existing = mission.id ? this.missionsTable.get(toSafeStorageKey(mission.id)) : null;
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
      await this.missionsTable.put(toSafeStorageKey(validated.id), validated);
      return structuredClone(validated);
    });
  }

  async getRun(runId) {
    const stored = this.runsTable.get(toSafeStorageKey(runId));
    return stored ? structuredClone(stored) : null;
  }

  async listRuns({ botId, missionId, limit = 50 } = {}) {
    return readAllTableValues(this.runsTable)
      .filter(r => (!botId || r.botId === botId) && (!missionId || r.missionId === missionId))
      .map(r => structuredClone(r))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit);
  }

  async saveRun(run) {
    return this.queue.enqueue(`run/${run.id ?? 'new'}`, async () => {
      const validated = validateRunRecord(run, { now: this.clock() });
      const key = toSafeStorageKey(validated.id);
      await this.runsTable.put(key, validated);
      await this._pruneWithIndex(this.runsTable, MAX_RUNS, key, r => String(r?.startedAt ?? ''));
      return structuredClone(validated);
    });
  }

  async getApproval(approvalId) {
    const stored = this.approvalsTable.get(toSafeStorageKey(approvalId));
    return stored ? structuredClone(stored) : null;
  }

  async listApprovals({ botId, status } = {}) {
    return readAllTableValues(this.approvalsTable)
      .filter(a => (!botId || a.botId === botId) && (!status || a.status === status))
      .map(a => structuredClone(a))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async saveApproval(approval) {
    return this.queue.enqueue(`approval/${approval.id ?? 'new'}`, async () => {
      const validated = validateApprovalRequestRecord(approval, { now: this.clock() });
      const key = toSafeStorageKey(validated.id);
      await this.approvalsTable.put(key, validated);
      await this._pruneWithIndex(
        this.approvalsTable,
        MAX_RESOLVED_APPROVALS,
        key,
        a => String(a?.decidedAt ?? a?.createdAt ?? ''),
        a => a?.status !== 'pending' && a?.status !== 'paused_by_kill_switch',
      );
      return structuredClone(validated);
    });
  }

  async getDelivery(envelopeId) {
    const stored = this.deliveriesTable.get(toSafeStorageKey(envelopeId));
    return stored ? structuredClone(stored) : null;
  }

  async listDeliveries({ botId, level, limit = 100 } = {}) {
    return readAllTableValues(this.deliveriesTable)
      .filter(d => (!botId || d.botId === botId) && (!level || d.level === level))
      .map(d => structuredClone(d))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  async saveDelivery(envelope) {
    return this.queue.enqueue(`delivery/${envelope.id ?? 'new'}`, async () => {
      const validated = validateDeliveryEnvelope(envelope, { now: this.clock() });
      const key = toSafeStorageKey(validated.id);
      await this.deliveriesTable.put(key, validated);
      await this._pruneWithIndex(this.deliveriesTable, MAX_DELIVERIES, key, d => String(d?.createdAt ?? ''));
      return structuredClone(validated);
    });
  }

  async appendAuditEvent(event) {
    return this.queue.enqueue('audit/chain', async () => {
      const validated = validateAuditEvent(event, { now: this.clock() });
      const key = toSafeStorageKey(`${validated.dayKey}_${String(validated.seq).padStart(12, '0')}`);
      await this.auditTable.put(key, validated);
      let lastDeleted = null;
      await this._pruneWithIndex(
        this.auditTable,
        MAX_AUDIT_EVENTS,
        key,
        e => Number(e?.seq ?? 0),
        null,
        (deletedVal) => { lastDeleted = deletedVal; },
      );
      if (lastDeleted) {
        await this.settingsTable.put('meta_audit_checkpoint', {
          seq: lastDeleted.seq,
          lastPrunedSeq: lastDeleted.seq,
          hash: lastDeleted.hash,
        });
      }
      return structuredClone(validated);
    });
  }

  async getAuditCheckpoint() {
    const cp = this.settingsTable.get('meta_audit_checkpoint');
    const seqNum = Number(cp?.lastPrunedSeq ?? cp?.seq);
    if (!cp || !Number.isFinite(seqNum) || !cp.hash) return null;
    return { seq: seqNum, lastPrunedSeq: seqNum, hash: String(cp.hash) };
  }

  async listAuditEvents({ botId, since, riskTiers, actionTypes, runId, limit = 500 } = {}) {
    let out = readAllTableValues(this.auditTable).sort((a, b) => a.seq - b.seq);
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
    const idx = this._pruneIndices.get(this.auditTable);
    if (idx && idx.length > 0) {
      const last = this.auditTable.get(idx[idx.length - 1].key);
      if (last) return structuredClone(last);
    }
    const all = readAllTableValues(this.auditTable).sort((a, b) => a.seq - b.seq);
    return all.length > 0 ? structuredClone(all[all.length - 1]) : null;
  }

  async saveLifeGraphEntity(entity) {
    return this.queue.enqueue(`entity/${entity.id ?? 'new'}`, async () => {
      const existing = entity.id ? this.entitiesTable.get(toSafeStorageKey(entity.id)) : null;
      const validated = validateLifeGraphEntity({
        ...entity,
        revision: existing ? existing.revision + 1 : (entity.revision ?? 1),
        updatedAt: this.clock().toISOString(),
      }, { now: this.clock() });
      await this.entitiesTable.put(toSafeStorageKey(validated.id), validated);
      return structuredClone(validated);
    });
  }

  async getLifeGraphEntity(id) {
    const hit = this.entitiesTable.get(toSafeStorageKey(id));
    return hit ? structuredClone(hit) : null;
  }

  async listLifeGraphEntities() {
    return readAllTableValues(this.entitiesTable).map(e => structuredClone(e));
  }

  async saveLifeGraphEdge(edge) {
    return this.queue.enqueue(`edge/${edge.id ?? 'new'}`, async () => {
      const existing = edge.id ? this.edgesTable.get(toSafeStorageKey(edge.id)) : null;
      const validated = validateLifeGraphEdge({
        ...edge,
        revision: existing ? existing.revision + 1 : (edge.revision ?? 1),
        updatedAt: this.clock().toISOString(),
      }, { now: this.clock() });
      await this.edgesTable.put(toSafeStorageKey(validated.id), validated);
      return structuredClone(validated);
    });
  }

  async getLifeGraphEdge(id) {
    const hit = this.edgesTable.get(toSafeStorageKey(id));
    return hit ? structuredClone(hit) : null;
  }

  async listLifeGraphEdges() {
    return readAllTableValues(this.edgesTable).map(e => structuredClone(e));
  }

  async saveGrant(grant) {
    return this.queue.enqueue(`grant/${grant.id ?? 'new'}`, async () => {
      const validated = validateCrossBotMemoryGrant(grant, { now: this.clock() });
      await this.grantsTable.put(toSafeStorageKey(validated.id), validated);
      return structuredClone(validated);
    });
  }

  async listGrants({ requesterBotId, targetBotId } = {}) {
    return readAllTableValues(this.grantsTable)
      .filter(g => (!requesterBotId || g.requesterBotId === requesterBotId)
        && (!targetBotId || g.targetBotId === targetBotId || g.targetBotId === '*'))
      .map(g => structuredClone(g));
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
      const key = toSafeStorageKey(botId);
      const bucket = this.chatMessagesTable.get(key);
      const list = Array.isArray(bucket?.items) ? [...bucket.items] : [];
      const existingIdx = list.findIndex(m => m.id === record.id);
      if (existingIdx >= 0) {
        const prevCreatedAt = String(list[existingIdx].createdAt ?? '');
        list[existingIdx] = record;
        if (prevCreatedAt !== record.createdAt) {
          list.splice(existingIdx, 1);
          const recTs = record.createdAt;
          if (list.length === 0 || recTs >= String(list[list.length - 1].createdAt ?? '')) {
            list.push(record);
          } else {
            let lo = 0;
            let hi = list.length;
            while (lo < hi) {
              const mid = (lo + hi) >> 1;
              if (String(list[mid].createdAt ?? '') <= recTs) lo = mid + 1;
              else hi = mid;
            }
            list.splice(lo, 0, record);
          }
        }
      } else if (list.length === 0 || record.createdAt >= String(list[list.length - 1].createdAt ?? '')) {
        list.push(record);
      } else {
        let lo = 0;
        let hi = list.length;
        const recTs = record.createdAt;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (String(list[mid].createdAt ?? '') <= recTs) lo = mid + 1;
          else hi = mid;
        }
        list.splice(lo, 0, record);
      }
      if (list.length > 400) list.splice(0, list.length - 400);
      await this.chatMessagesTable.put(key, { botId, items: list });
      return structuredClone(record);
    });
  }

  async listChatMessages(botId, { limit = 120, contextChannel } = {}) {
    const bucket = this.chatMessagesTable.get(toSafeStorageKey(botId));
    const list = Array.isArray(bucket?.items) ? bucket.items : [];
    return recentTurns(list, limit, contextChannel);
  }

  async saveCallRecord(record) {
    const id = String(record?.id ?? record?.callId ?? `call_${Date.now().toString(36)}`).trim();
    return this.queue.enqueue(`call/${id}`, async () => {
      const nowIso = this.clock().toISOString();
      const key = toSafeStorageKey(id);
      const existing = this.callRecordsTable.get(key) ?? null;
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
      await this.callRecordsTable.put(key, saved);
      await this._pruneWithIndex(this.callRecordsTable, MAX_CALL_RECORDS, key, c => String(c?.startedAt ?? ''));
      return structuredClone(saved);
    });
  }

  async getCallRecord(callId) {
    const hit = this.callRecordsTable.get(toSafeStorageKey(callId));
    return hit ? structuredClone(hit) : null;
  }

  async listCallRecords({ botId, limit = 50 } = {}) {
    return readAllTableValues(this.callRecordsTable)
      .filter(c => !botId || c.botId === botId)
      .map(c => structuredClone(c))
      .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')))
      .slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  async close() {
    await Promise.allSettled([
      this.botsDomain?.close?.(),
      this.graphDomain?.close?.(),
    ]);
  }
}
