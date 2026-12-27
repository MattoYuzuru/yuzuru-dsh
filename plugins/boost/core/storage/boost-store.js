/**
 * Durable run store (`local_boost`) using `@deepseek-ai/dsh-storage-domain`,
 * with seamless in-memory fallback for standalone tests/headless environments.
 */

export const STORAGE_DOMAIN_NAME = 'local_boost';
export const STORAGE_DOMAIN_VERSION = 1;
const MAX_STORED_RUNS = 50;

function createFallbackSchema(validate) {
  return {
    parse: validate,
    safeParse(value) {
      try {
        return { success: true, data: validate(value) };
      } catch (error) {
        return { success: false, error };
      }
    },
  };
}

function normalizeRunRecord(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.runId !== 'string' || !raw.runId) {
    throw new Error('Invalid Boost run record');
  }
  return {
    runId: raw.runId,
    objective: String(raw.objective ?? ''),
    mode: String(raw.mode ?? 'deep-coder'),
    status: String(raw.status ?? 'running'),
    phase: Number.isInteger(raw.phase) ? raw.phase : 1,
    round: Number.isInteger(raw.round) ? raw.round : 0,
    meteredDelegatedTokens: Number.isSafeInteger(raw.meteredDelegatedTokens) ? raw.meteredDelegatedTokens : 0,
    maxDelegatedTokens: Number.isSafeInteger(raw.maxDelegatedTokens) ? raw.maxDelegatedTokens : 500_000,
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : Date.now(),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
    finishedAt: Number.isFinite(raw.finishedAt) ? raw.finishedAt : null,
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    detail: typeof raw.detail === 'string' ? raw.detail : '',
    rounds: Array.isArray(raw.rounds) ? raw.rounds : [],
    nonGitWorkspace: Boolean(raw.nonGitWorkspace),
  };
}

async function buildBoostDomainSpec() {
  try {
    const [{ defineDomain, domainTable }, { z }] = await Promise.all([
      import('@deepseek-ai/dsh-storage-domain'),
      import('zod'),
    ]);
    const runSchema = z.object({
      runId: z.string().min(1),
      objective: z.string(),
      mode: z.string(),
      status: z.string(),
      phase: z.number().int(),
      round: z.number().int(),
      meteredDelegatedTokens: z.number().int(),
      maxDelegatedTokens: z.number().int(),
      startedAt: z.number(),
      updatedAt: z.number(),
      finishedAt: z.number().nullable(),
      cwd: z.string(),
      detail: z.string(),
      rounds: z.array(z.any()),
      nonGitWorkspace: z.boolean(),
    });
    return defineDomain({
      name: STORAGE_DOMAIN_NAME,
      version: STORAGE_DOMAIN_VERSION,
      layout: 'per-record',
      tables: {
        runs: domainTable({ valueSchema: runSchema }),
      },
    });
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      throw error;
    }
    return {
      name: STORAGE_DOMAIN_NAME,
      version: STORAGE_DOMAIN_VERSION,
      layout: 'per-record',
      tables: {
        runs: {
          valueSchema: createFallbackSchema(normalizeRunRecord),
        },
      },
    };
  }
}

export class BoostStore {
  constructor(domain = null) {
    this.domain = domain;
    this.runsTable = domain ? domain.table('runs') : null;
    this.memory = new Map();
    this.loadExisting();
  }

  static async open(storageDomain) {
    if (!storageDomain || typeof storageDomain.open !== 'function') {
      return new BoostStore(null);
    }
    try {
      const spec = await buildBoostDomainSpec();
      const domain = await storageDomain.open(spec);
      return new BoostStore(domain);
    } catch {
      return new BoostStore(null);
    }
  }

  loadExisting() {
    if (!this.runsTable) return;
    try {
      for (const key of this.runsTable.keys()) {
        const rec = this.runsTable.get(key);
        if (rec) this.memory.set(key, normalizeRunRecord(rec));
      }
    } catch {}
  }

  async saveRun(record) {
    const normalized = normalizeRunRecord({ ...record, updatedAt: Date.now() });
    this.memory.set(normalized.runId, normalized);
    if (this.runsTable) {
      await this.runsTable.put(normalized.runId, normalized).catch(() => {});
    }
    await this.pruneOldRuns();
    return normalized;
  }

  async pruneOldRuns() {
    if (this.memory.size <= MAX_STORED_RUNS) return;
    const sorted = [...this.memory.values()]
      .filter(r => r.status !== 'running')
      .sort((a, b) => a.startedAt - b.startedAt);
    while (this.memory.size > MAX_STORED_RUNS && sorted.length > 0) {
      const oldest = sorted.shift();
      this.memory.delete(oldest.runId);
      if (this.runsTable && typeof this.runsTable.delete === 'function') {
        await this.runsTable.delete(oldest.runId).catch(() => {});
      }
    }
  }

  getRun(runId) {
    return this.memory.get(runId) ?? null;
  }

  listRuns() {
    return [...this.memory.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  async close() {
    if (this.domain && typeof this.domain.close === 'function') {
      await this.domain.close().catch(() => {});
    }
    this.domain = null;
    this.runsTable = null;
  }
}
