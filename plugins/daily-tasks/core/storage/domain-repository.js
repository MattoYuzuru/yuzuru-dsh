/**
 * Official `@deepseek-ai/dsh-storage-domain` repository implementation.
 *
 * Uses `layout: 'per-record'` so each calendar day (`YYYY-MM-DD`) is persisted
 * as its own durable document on disk — returning to tasks from months or years
 * ago is instant (in-memory reads) and daily edits never rewrite historical days.
 */

import { ChecklistDay } from '../domain/checklist-day.js'
import { compareDateKeys } from '../domain/date-key.js'
import { HistoryIndex } from './history-index.js'
import { ChecklistRepository, normalizeSettings } from './repository.js'

export const STORAGE_DOMAIN_NAME = 'local_daily_tasks'
export const STORAGE_DOMAIN_VERSION = 1

/**
 * Minimal Zod-compatible schema shim used only when running isolated unit tests
 * outside DeepSeek Harness without `zod` installed in local node_modules.
 */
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

/**
 * Build (and cache) the `dsh-storage-domain` spec using real `defineDomain`,
 * `domainTable`, and `zod` when running inside DeepSeek Harness.
 */
export async function createDailyTasksDomainSpec() {
  if (!cachedDomainSpecPromise) {
    cachedDomainSpecPromise = buildDailyTasksDomainSpec()
  }
  return cachedDomainSpecPromise
}

async function buildDailyTasksDomainSpec() {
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
        days: {
          valueSchema: createFallbackSchema((raw) => ChecklistDay.fromRecord(raw).toRecord()),
        },
        settings: {
          valueSchema: createFallbackSchema((raw) => {
            if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1) {
              throw new Error('Invalid settings record')
            }
            return { schemaVersion: 1, payload: normalizeSettings(raw.payload) }
          }),
        },
      },
    }
  }

  const scheduleSchema = z.object({
    startTime: z.string().nullable(),
    durationMin: z.number().int().nullable(),
    allDay: z.boolean(),
  }).nullable()

  const taskItemSchema = z.object({
    id: z.string().min(1),
    title: z.string().min(1),
    notes: z.string(),
    status: z.enum(['open', 'done']),
    priority: z.enum(['low', 'normal', 'high']),
    tags: z.array(z.string()),
    schedule: scheduleSchema,
    source: z.enum(['user', 'agent']),
    linkedSessionId: z.string().nullable(),
    linkedWorkspace: z.string().nullable(),
    order: z.number().int().nonnegative(),
    createdAt: z.string(),
    completedAt: z.string().nullable(),
    updatedAt: z.string(),
    originTaskId: z.string().nullable().optional(),
    originDateKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    carriedToDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  })

  const dayRecordSchema = z.object({
    schemaVersion: z.literal(1),
    dateKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    revision: z.number().int().nonnegative(),
    updatedAt: z.string(),
    items: z.array(taskItemSchema),
  })

  const settingsRecordSchema = z.object({
    schemaVersion: z.literal(1),
    payload: z.object({
      defaultCopyFormat: z.enum(['bullets', 'numbered', 'checkboxes', 'standup']),
      defaultCopyStyle: z.enum(['rich', 'markdown', 'unicode']),
      completedPlacement: z.enum(['keep', 'bottom']),
      obsidianVaultPath: z.string(),
      obsidianFolder: z.string(),
      obsidianFilenameTemplate: z.string(),
      defaultSlotDurationMin: z.number().int(),
      defaultDayStartTime: z.string(),
      dismissedRollover: z.string().nullable().optional(),
    }),
  })

  return defineDomain({
    name: STORAGE_DOMAIN_NAME,
    version: STORAGE_DOMAIN_VERSION,
    layout: 'per-record',
    tables: {
      days: domainTable(dayRecordSchema),
      settings: domainTable(settingsRecordSchema),
    },
  })
}

export class DomainChecklistRepository extends ChecklistRepository {
  /**
   * @param {object} domain - Open `@deepseek-ai/dsh-storage-domain` handle.
   * @param {object} [configDefaults] - Initial defaults from `cordis.patch.yml`.
   */
  constructor(domain, configDefaults = {}) {
    super()
    this.domain = domain
    this.daysTable = domain.table('days')
    this.settingsTable = domain.table('settings')
    this.configDefaults = normalizeSettings(configDefaults)
    this.index = new HistoryIndex(() => {
      if (typeof this.daysTable.entries === 'function') {
        return this.daysTable.entries()
      }
      const pairs = []
      for (const key of this.daysTable.keys()) {
        const rec = this.daysTable.get(key)
        if (rec !== undefined) pairs.push([key, rec])
      }
      return pairs
    })
  }

  /**
   * Open the storage domain through `ctx.storageDomain` and wrap it.
   * @param {object} storageDomain
   * @param {object} [configDefaults]
   * @returns {Promise<DomainChecklistRepository>}
   */
  static async open(storageDomain, configDefaults = {}) {
    const spec = await createDailyTasksDomainSpec()
    const domain = await storageDomain.open(spec)
    return new DomainChecklistRepository(domain, configDefaults)
  }

  hasDay(dateKey) {
    return this.daysTable.get(dateKey) !== undefined
  }

  getDay(dateKey) {
    const stored = this.daysTable.get(dateKey)
    if (!stored) return ChecklistDay.empty(dateKey)
    return ChecklistDay.fromRecord(stored)
  }

  async saveDay(day) {
    const record = day.toRecord()
    await this.daysTable.put(day.dateKey, record)
    this.index.upsert(day.dateKey, record)
    return ChecklistDay.fromRecord(record)
  }

  async deleteDay(dateKey) {
    if (typeof this.daysTable.delete === 'function') {
      const removed = await this.daysTable.delete(dateKey)
      this.index.remove(dateKey)
      return Boolean(removed)
    }
    return false
  }

  listDayKeys(range = {}) {
    const keys = []
    for (const key of this.daysTable.keys()) {
      if (range.from && compareDateKeys(key, range.from) < 0) continue
      if (range.to && compareDateKeys(key, range.to) > 0) continue
      keys.push(key)
    }
    return keys.sort(compareDateKeys)
  }

  listDaySummaries(options = {}) {
    return this.index.listDaySummaries(options)
  }

  getHistoryStats() {
    return this.index.getHistoryStats()
  }

  listTags() {
    return this.index.listTags()
  }

  listEmptyDayKeys() {
    return this.index.listEmptyDayKeys()
  }

  getSettings() {
    const stored = this.settingsTable.get('preferences')
    if (!stored?.payload) return { ...this.configDefaults }
    return normalizeSettings(stored.payload, this.configDefaults)
  }

  async saveSettings(nextSettings) {
    const normalized = normalizeSettings(nextSettings, this.configDefaults)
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
