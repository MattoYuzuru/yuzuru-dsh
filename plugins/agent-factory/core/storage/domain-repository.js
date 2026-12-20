import { BUILTIN_BLUEPRINTS } from '../domain/blueprints.js';
import { FactoryUnavailableError } from '../domain/errors.js';
import {
  DEFAULT_SETTINGS,
  SETTINGS_SCHEMA_VERSION,
  migrateSettingsPayload,
  normalizeSettings,
} from '../domain/schemas.js';
import { FactoryRepository } from './repository.js';

export const STORAGE_DOMAIN_NAME = 'local_agent_factory';
export const STORAGE_DOMAIN_VERSION = 1;

const SAFE_STORAGE_KEY_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * Convert any logical ID (e.g. legacy `user:my-blueprint-123` or dotted IDs) into a
 * collision-free path-safe key accepted by `dsh-storage-json` (`^[a-zA-Z0-9_-]+$`).
 */
export function toSafeStorageKey(id) {
  const raw = String(id ?? '').trim();
  if (!raw) return 'empty';
  if (SAFE_STORAGE_KEY_RE.test(raw)) return raw;
  const encoded = Buffer.from(raw, 'utf8').toString('base64url');
  return `k_${encoded}`;
}

function createFallbackSchema(validate) {
  return {
    parse: value => validate(value),
    safeParse(value) {
      try {
        return { success: true, data: validate(value) };
      } catch (error) {
        return { success: false, error };
      }
    },
  };
}

export async function createFactoryDomainSpec() {
  try {
    const [{ defineDomain, domainTable }, { z }] = await Promise.all([
      import('@deepseek-ai/dsh-storage-domain'),
      import('zod'),
    ]);
    const envelope = z.object({
      schemaVersion: z.literal(1),
      payload: z.unknown(),
    });
    const preferencesEnvelope = z.object({
      schemaVersion: z.union([z.literal(1), z.literal(SETTINGS_SCHEMA_VERSION)]),
      payload: z.unknown(),
    });
    return defineDomain({
      name: STORAGE_DOMAIN_NAME,
      version: STORAGE_DOMAIN_VERSION,
      layout: 'per-record',
      invalidRecords: 'backup-and-skip',
      tables: {
        runs: domainTable(envelope),
        blueprints: domainTable(envelope),
        preferences: domainTable(preferencesEnvelope),
      },
    });
  } catch {
    const envelopeValidator = (raw) => {
      if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1) {
        throw new Error('Invalid agent-factory storage record');
      }
      return raw;
    };
    const preferencesValidator = (raw) => {
      if (!raw || typeof raw !== 'object' || (raw.schemaVersion !== 1 && raw.schemaVersion !== SETTINGS_SCHEMA_VERSION)) {
        throw new Error('Invalid agent-factory preferences storage record');
      }
      return raw;
    };
    return {
      name: STORAGE_DOMAIN_NAME,
      version: STORAGE_DOMAIN_VERSION,
      layout: 'per-record',
      invalidRecords: 'backup-and-skip',
      tables: {
        runs: { valueSchema: createFallbackSchema(envelopeValidator) },
        blueprints: { valueSchema: createFallbackSchema(envelopeValidator) },
        preferences: { valueSchema: createFallbackSchema(preferencesValidator) },
      },
    };
  }
}

export class DomainFactoryRepository extends FactoryRepository {
  constructor(domain, configDefaults = DEFAULT_SETTINGS) {
    super();
    this.domain = domain;
    this._tables = {
      runs: domain.table('runs'),
      blueprints: domain.table('blueprints'),
      preferences: domain.table('preferences'),
    };
    this.configDefaults = normalizeSettings(configDefaults);
  }

  // An uncooperative producer may outlive the bounded shutdown drain. Fence it
  // here rather than attempting IO on a released generation or faking a miss.
  _table(name) {
    if (!this._tables) throw new FactoryUnavailableError();
    return this._tables[name];
  }

  get runsTable() { return this._table('runs'); }
  get blueprintsTable() { return this._table('blueprints'); }
  get preferencesTable() { return this._table('preferences'); }

  static async open(storageDomain, configDefaults = DEFAULT_SETTINGS) {
    const spec = await createFactoryDomainSpec();
    const domain = await storageDomain.open(spec);
    try {
      const repo = new DomainFactoryRepository(domain, configDefaults);
      await repo._migratePersistedSettingsIfNeeded();
      return repo;
    } catch (error) {
      // No runtime owns the handle yet. Release the single-open reservation.
      try { await domain.close(); } catch (closeError) {
        throw new AggregateError([error, closeError], 'Agent Factory storage initialization and cleanup failed');
      }
      throw error;
    }
  }

  async _migratePersistedSettingsIfNeeded() {
    const record = this.preferencesTable.get('settings');
    if (!record || typeof record !== 'object' || !record.payload) return false;
    const storedVersion = Number.isSafeInteger(Number(record.schemaVersion))
      ? Number(record.schemaVersion)
      : 1;
    if (storedVersion >= SETTINGS_SCHEMA_VERSION) return false;
    const migrated = migrateSettingsPayload(record.payload, storedVersion);
    const normalized = normalizeSettings(migrated, this.configDefaults);
    await this.preferencesTable.put('settings', {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      payload: normalized,
    });
    return true;
  }

  _readByKey(table, id) {
    const safeKey = toSafeStorageKey(id);
    const direct = table.get(safeKey);
    if (direct?.payload) return direct.payload;
    if (safeKey !== id) {
      try {
        const legacy = table.get(id);
        if (legacy?.payload) return legacy.payload;
      } catch {
        // per-record storage rejects non-safe keys on lookup
      }
    }
    return null;
  }

  async _deleteByKey(table, id) {
    if (typeof table.delete !== 'function') return false;
    const safeKey = toSafeStorageKey(id);
    let existed = false;
    try { existed = Boolean(table.get(safeKey)); } catch {}
    const res = await table.delete(safeKey);
    let deleted = typeof res === 'boolean' ? res : existed;
    if (!deleted && safeKey !== id) {
      if (!this._tables) throw new FactoryUnavailableError();
      try {
        const legacyExisted = Boolean(table.get(id));
        if (legacyExisted) {
          const legacyRes = await table.delete(id);
          deleted = typeof legacyRes === 'boolean' ? legacyRes : true;
        }
      } catch {
        // ignore path-unsafe legacy key lookup errors
      }
    }
    return Boolean(deleted);
  }

  getRun(runId) {
    const payload = this._readByKey(this.runsTable, runId);
    return payload ? structuredClone(payload) : null;
  }

  listRuns({ sessionId, status, limit = 50 } = {}) {
    const items = [];
    for (const key of this.runsTable.keys()) {
      const rec = this.runsTable.get(key)?.payload;
      if (!rec) continue;
      if (sessionId && rec.sessionId !== sessionId) continue;
      if (status && rec.status !== status) continue;
      items.push(rec);
    }
    items.sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
    return items.slice(0, limit).map(r => structuredClone(r));
  }

  async saveRun(run) {
    const copy = structuredClone(run);
    await this.runsTable.put(toSafeStorageKey(copy.id), { schemaVersion: 1, payload: copy });
    return structuredClone(copy);
  }

  async deleteRun(runId) {
    return await this._deleteByKey(this.runsTable, runId);
  }

  getBlueprint(id) {
    const stored = this._readByKey(this.blueprintsTable, id);
    if (stored) return structuredClone(stored);
    const builtin = BUILTIN_BLUEPRINTS.find(b => b.id === id);
    return builtin ? structuredClone(builtin) : null;
  }

  listBlueprints() {
    const builtins = BUILTIN_BLUEPRINTS.map(b => structuredClone(b));
    const customs = [];
    for (const key of this.blueprintsTable.keys()) {
      const rec = this.blueprintsTable.get(key)?.payload;
      if (rec) customs.push(structuredClone(rec));
    }
    customs.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    return [...builtins, ...customs];
  }

  async saveBlueprint(bp) {
    const copy = structuredClone(bp);
    await this.blueprintsTable.put(toSafeStorageKey(copy.id), { schemaVersion: 1, payload: copy });
    return structuredClone(copy);
  }

  async deleteBlueprint(id) {
    return await this._deleteByKey(this.blueprintsTable, id);
  }

  getPreference(key) {
    const record = this._readByKey(this.preferencesTable, key);
    return record ? structuredClone(record) : null;
  }

  async savePreference(key, payload) {
    await this.preferencesTable.put(toSafeStorageKey(key), {
      schemaVersion: 1,
      payload: structuredClone(payload),
    });
  }

  getSettings() {
    const record = this.preferencesTable.get('settings');
    const stored = record?.payload;
    if (!stored) return structuredClone(this.configDefaults);
    const storedVersion = Number.isSafeInteger(Number(record.schemaVersion))
      ? Number(record.schemaVersion)
      : 1;
    const effective = storedVersion < SETTINGS_SCHEMA_VERSION
      ? migrateSettingsPayload(stored, storedVersion)
      : stored;
    return normalizeSettings(effective, this.configDefaults);
  }

  async saveSettings(next) {
    const normalized = normalizeSettings(next, this.getSettings());
    await this.preferencesTable.put('settings', {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      payload: normalized,
    });
    return structuredClone(normalized);
  }

  async close() {
    this._tables = null;
    await this.domain.close();
  }
}
