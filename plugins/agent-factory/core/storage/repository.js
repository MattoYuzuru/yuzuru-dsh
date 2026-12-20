import { BUILTIN_BLUEPRINTS } from '../domain/blueprints.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../domain/schemas.js';

export class FactoryRepository {
  getRun(_runId) { throw new Error('Not implemented'); }
  listRuns(_filter) { throw new Error('Not implemented'); }
  async saveRun(_run) { throw new Error('Not implemented'); }
  async deleteRun(_runId) { throw new Error('Not implemented'); }

  getBlueprint(_id) { throw new Error('Not implemented'); }
  listBlueprints() { throw new Error('Not implemented'); }
  async saveBlueprint(_bp) { throw new Error('Not implemented'); }
  async deleteBlueprint(_id) { throw new Error('Not implemented'); }

  getSettings() { throw new Error('Not implemented'); }
  async saveSettings(_settings) { throw new Error('Not implemented'); }

  getPreference(_key) { return null; }
  async savePreference(_key, _payload) {}

  async close() {}
}

export class InMemoryFactoryRepository extends FactoryRepository {
  constructor({ initialSettings = DEFAULT_SETTINGS } = {}) {
    super();
    this.runs = new Map();
    this.blueprints = new Map();
    this.preferences = new Map();
    this.settings = normalizeSettings(initialSettings);
  }

  getRun(runId) {
    const item = this.runs.get(runId);
    return item ? structuredClone(item) : null;
  }

  listRuns({ sessionId, status, limit = 50 } = {}) {
    let items = [...this.runs.values()];
    if (sessionId) items = items.filter(r => r.sessionId === sessionId);
    if (status) items = items.filter(r => r.status === status);
    items.sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
    return items.slice(0, limit).map(r => structuredClone(r));
  }

  async saveRun(run) {
    const copy = structuredClone(run);
    this.runs.set(copy.id, copy);
    return structuredClone(copy);
  }

  async deleteRun(runId) {
    return this.runs.delete(runId);
  }

  getBlueprint(id) {
    const custom = this.blueprints.get(id);
    if (custom) return structuredClone(custom);
    const builtin = BUILTIN_BLUEPRINTS.find(b => b.id === id);
    return builtin ? structuredClone(builtin) : null;
  }

  listBlueprints() {
    const builtins = BUILTIN_BLUEPRINTS.map(b => structuredClone(b));
    const customs = [...this.blueprints.values()]
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
      .map(b => structuredClone(b));
    return [...builtins, ...customs];
  }

  async saveBlueprint(bp) {
    const copy = structuredClone(bp);
    this.blueprints.set(copy.id, copy);
    return structuredClone(copy);
  }

  async deleteBlueprint(id) {
    return this.blueprints.delete(id);
  }

  getSettings() {
    return structuredClone(this.settings);
  }

  async saveSettings(next) {
    this.settings = normalizeSettings(next, this.settings);
    return structuredClone(this.settings);
  }

  getPreference(key) {
    const val = this.preferences.get(String(key ?? ''));
    return val === undefined ? null : structuredClone(val);
  }

  async savePreference(key, payload) {
    this.preferences.set(String(key ?? ''), structuredClone(payload));
  }
}
