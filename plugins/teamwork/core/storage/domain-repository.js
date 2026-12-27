/**
 * Durable `@deepseek-ai/dsh-storage-domain` repository (`local_teamwork`) for `@local/dsh-teamwork`.
 */

import { EXECUTION_PATHS, INTEGRITY_MODES, normalizeSettings } from '../domain/types.js'
import { TeamworkRepository } from './repository.js'

export const STORAGE_DOMAIN_NAME = 'local_teamwork'
export const STORAGE_DOMAIN_VERSION = 1

function createFallbackSchema(validate) {
  return {
    parse(value) {
      return validate(value)
    },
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

export async function createTeamworkDomainSpec() {
  if (!cachedDomainSpecPromise) {
    cachedDomainSpecPromise = buildTeamworkDomainSpec()
  }
  return cachedDomainSpecPromise
}

async function buildTeamworkDomainSpec() {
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
        projects: {
          valueSchema: createFallbackSchema((raw) => {
            if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') {
              throw new Error('Invalid teamwork project record')
            }
            return raw
          }),
        },
        settings: {
          valueSchema: createFallbackSchema((raw) => {
            if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1) {
              throw new Error('Invalid teamwork settings record')
            }
            return { schemaVersion: 1, payload: normalizeSettings(raw.payload) }
          }),
        },
      },
    }
  }

  const projectRecordSchema = z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    goal: z.string(),
    status: z.string().min(1),
    integrityMode: z.enum(INTEGRITY_MODES),
    executionPath: z.enum(EXECUTION_PATHS),
    projectDir: z.string().min(1),
    createdAt: z.string(),
    updatedAt: z.string(),
  }).passthrough()

  const settingsRecordSchema = z.object({
    schemaVersion: z.literal(1),
    payload: z.object({
      defaultIntegrityMode: z.enum(INTEGRITY_MODES),
      defaultExecutionPath: z.enum(EXECUTION_PATHS),
      defaultProjectsRoot: z.string(),
      maxRepairIterations: z.number().int(),
      crossModelGates: z.boolean(),
      useWorktreeIsolation: z.boolean(),
      autoCleanupWorktrees: z.boolean(),
    }),
  })

  return defineDomain({
    name: STORAGE_DOMAIN_NAME,
    version: STORAGE_DOMAIN_VERSION,
    layout: 'per-record',
    tables: {
      projects: domainTable(projectRecordSchema),
      settings: domainTable(settingsRecordSchema),
    },
  })
}

export class DomainTeamworkRepository extends TeamworkRepository {
  constructor(domain, configDefaults = {}) {
    super()
    this.domain = domain
    this.projectsTable = domain.table('projects')
    this.settingsTable = domain.table('settings')
    this.configDefaults = normalizeSettings(configDefaults)
  }

  static async open(storageDomain, configDefaults = {}) {
    const spec = await createTeamworkDomainSpec()
    const domain = await storageDomain.open(spec)
    return new DomainTeamworkRepository(domain, configDefaults)
  }

  getProject(projectId) {
    const rec = this.projectsTable.get(projectId)
    return rec ? structuredClone(rec) : null
  }

  listProjects() {
    const out = []
    for (const key of this.projectsTable.keys()) {
      const rec = this.projectsTable.get(key)
      if (rec) out.push(structuredClone(rec))
    }
    return out.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  }

  async saveProject(project) {
    const copy = structuredClone(project)
    await this.projectsTable.put(copy.id, copy)
    return structuredClone(copy)
  }

  async deleteProject(projectId) {
    if (typeof this.projectsTable.delete === 'function') {
      return Boolean(await this.projectsTable.delete(projectId))
    }
    return false
  }

  getSettings() {
    const stored = this.settingsTable.get('preferences')
    if (!stored?.payload) return { ...this.configDefaults }
    return normalizeSettings({ ...this.configDefaults, ...stored.payload })
  }

  async saveSettings(nextSettings) {
    const normalized = normalizeSettings({ ...this.configDefaults, ...nextSettings })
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
