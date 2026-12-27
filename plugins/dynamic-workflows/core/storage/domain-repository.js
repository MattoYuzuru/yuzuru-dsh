/**
 * Durable `@deepseek-ai/dsh-storage-domain` repository for `@local/dsh-workflows`.
 * Uses `layout: 'per-record'` under domain `local_workflows`.
 */

import { WorkflowRepository, cloneRunSnapshot, normalizeSettings } from './repository.js'

export const STORAGE_DOMAIN_NAME = 'local_workflows'
export const STORAGE_DOMAIN_VERSION = 1

function createFallbackSchema(validate) {
  return {
    parse(value) { return validate(value) },
    safeParse(value) {
      try {
        return { success: true, data: validate(value) }
      } catch (error) {
        return { success: false, error }
      }
    },
  }
}

let cachedDomainSpecPromise = null

export async function createWorkflowsDomainSpec() {
  if (!cachedDomainSpecPromise) {
    cachedDomainSpecPromise = buildWorkflowsDomainSpec()
  }
  return cachedDomainSpecPromise
}

async function buildWorkflowsDomainSpec() {
  let defineDomain
  let domainTable
  let z
  try {
    ;([{ defineDomain, domainTable }, { z }] = await Promise.all([
      import('@deepseek-ai/dsh-storage-domain'),
      import('zod'),
    ]))
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      throw error
    }
    return {
      name: STORAGE_DOMAIN_NAME,
      version: STORAGE_DOMAIN_VERSION,
      layout: 'per-record',
      tables: {
        runs: {
          valueSchema: createFallbackSchema((raw) => {
            if (!raw || typeof raw !== 'object' || !raw.id) throw new Error('Invalid workflow run record')
            return cloneRunSnapshot(raw)
          }),
        },
        settings: {
          valueSchema: createFallbackSchema((raw) => {
            if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1) throw new Error('Invalid settings record')
            return { schemaVersion: 1, payload: normalizeSettings(raw.payload) }
          }),
        },
      },
    }
  }

  const runRecordSchema = z.object({
    schemaVersion: z.literal(1),
    id: z.string().min(1),
    sessionId: z.string().nullable(),
    title: z.string(),
    description: z.string(),
    scriptHash: z.string(),
    scriptPath: z.string().nullable(),
    cwd: z.string(),
    status: z.enum(['pending_approval', 'running', 'completed', 'failed', 'stopped']),
    currentPhase: z.string().nullable(),
    phases: z.array(z.object({
      name: z.string(),
      startedAt: z.string(),
      endedAt: z.string().nullable().optional(),
    })),
    logs: z.array(z.object({
      seq: z.number().int().nonnegative(),
      timestamp: z.string(),
      level: z.string(),
      text: z.string(),
    })),
    agents: z.array(z.record(z.string(), z.unknown())),
    tokens: z.object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cacheReadTokens: z.number().int().nonnegative(),
      cacheWriteTokens: z.number().int().nonnegative(),
      totalTokens: z.number().int().nonnegative(),
    }),
    returnValue: z.unknown().optional(),
    error: z.string().nullable().optional(),
    traceback: z.string().nullable().optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
    completedAt: z.number().nullable(),
  })

  const settingsRecordSchema = z.object({
    schemaVersion: z.literal(1),
    payload: z.object({
      pythonCommand: z.string().min(1),
      defaultTimeoutMs: z.number().int().positive(),
      maxConcurrentAgents: z.number().int().positive(),
      autoApproveDangerFullAccess: z.boolean(),
    }),
  })

  return defineDomain({
    name: STORAGE_DOMAIN_NAME,
    version: STORAGE_DOMAIN_VERSION,
    layout: 'per-record',
    tables: {
      runs: domainTable(runRecordSchema),
      settings: domainTable(settingsRecordSchema),
    },
  })
}

export class DomainWorkflowRepository extends WorkflowRepository {
  constructor(domain, configDefaults = {}) {
    super()
    this.domain = domain
    this.runsTable = domain.table('runs')
    this.settingsTable = domain.table('settings')
    this.configDefaults = normalizeSettings(configDefaults)
  }

  static async open(storageDomain, configDefaults = {}) {
    const spec = await createWorkflowsDomainSpec()
    const domain = await storageDomain.open(spec)
    return new DomainWorkflowRepository(domain, configDefaults)
  }

  getRun(runId) {
    const rec = this.runsTable.get(runId)
    return rec ? cloneRunSnapshot(rec) : null
  }

  async saveRun(run) {
    const copy = cloneRunSnapshot({ schemaVersion: 1, ...run })
    await this.runsTable.put(copy.id, copy)
    return cloneRunSnapshot(copy)
  }

  listRuns({ sessionId = null, limit = 30 } = {}) {
    const items = []
    for (const key of this.runsTable.keys()) {
      const rec = this.runsTable.get(key)
      if (!rec) continue
      if (sessionId && rec.sessionId !== sessionId) continue
      items.push(rec)
    }
    items.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    return items.slice(0, limit).map(cloneRunSnapshot)
  }

  async deleteRun(runId) {
    if (typeof this.runsTable.delete === 'function') {
      return Boolean(await this.runsTable.delete(runId))
    }
    return false
  }

  getSettings() {
    const stored = this.settingsTable.get('preferences')
    if (!stored?.payload) return { ...this.configDefaults }
    return normalizeSettings(stored.payload, this.configDefaults)
  }

  async saveSettings(next) {
    const normalized = normalizeSettings(next, this.configDefaults)
    await this.settingsTable.put('preferences', {
      schemaVersion: 1,
      payload: normalized,
    })
    return { ...normalized }
  }

  async close() {
    await this.domain.close()
  }
}
