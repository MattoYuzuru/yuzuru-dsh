/**
 * Storage repository abstraction and default settings contract.
 *
 * Follows the Repository pattern so domain and application services remain
 * completely decoupled from `@deepseek-ai/dsh-storage-domain` (and trivially
 * testable with `InMemoryChecklistRepository`).
 */

import { ChecklistDay } from '../domain/checklist-day.js'
import { compareDateKeys } from '../domain/date-key.js'
import { ValidationError } from '../domain/errors.js'
import { HistoryIndex } from './history-index.js'

export const COPY_FORMATS = Object.freeze(['bullets', 'numbered', 'checkboxes', 'standup'])
export const COPY_STYLES = Object.freeze(['rich', 'markdown', 'unicode'])
export const COMPLETED_PLACEMENTS = Object.freeze(['keep', 'bottom'])

export const DEFAULT_SETTINGS = Object.freeze({
  defaultCopyFormat: 'bullets',
  defaultCopyStyle: 'unicode',
  completedPlacement: 'keep',
  obsidianVaultPath: '',
  obsidianFolder: 'Daily Tasks',
  obsidianFilenameTemplate: '{date}.md',
  defaultSlotDurationMin: 45,
  defaultDayStartTime: '10:00',
  dismissedRollover: null,
})

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

/**
 * Validate and merge partial settings with defaults.
 * @param {object} [raw]
 * @param {object} [base]
 */
export function normalizeSettings(raw = {}, base = DEFAULT_SETTINGS) {
  const merged = { ...DEFAULT_SETTINGS, ...base, ...(raw ?? {}) }

  if (!COPY_FORMATS.includes(merged.defaultCopyFormat)) {
    throw new ValidationError(`defaultCopyFormat must be one of: ${COPY_FORMATS.join(', ')}`)
  }
  if (!COPY_STYLES.includes(merged.defaultCopyStyle)) {
    throw new ValidationError(`defaultCopyStyle must be one of: ${COPY_STYLES.join(', ')}`)
  }
  if (!COMPLETED_PLACEMENTS.includes(merged.completedPlacement)) {
    throw new ValidationError(`completedPlacement must be one of: ${COMPLETED_PLACEMENTS.join(', ')}`)
  }

  const slotMin = Number(merged.defaultSlotDurationMin)
  if (!Number.isInteger(slotMin) || slotMin < 5 || slotMin > 480) {
    throw new ValidationError('defaultSlotDurationMin must be an integer between 5 and 480')
  }

  const dayStart = String(merged.defaultDayStartTime ?? '10:00').trim()
  if (!TIME_RE.test(dayStart)) {
    throw new ValidationError('defaultDayStartTime must be in 24h HH:MM format')
  }

  const obsidianVaultPath = typeof merged.obsidianVaultPath === 'string'
    ? merged.obsidianVaultPath.trim().slice(0, 500)
    : ''
  const obsidianFolder = typeof merged.obsidianFolder === 'string'
    ? merged.obsidianFolder.trim().replace(/^[/\\]+|[/\\]+$/g, '').slice(0, 200)
    : 'Daily Tasks'
  const obsidianFilenameTemplate = typeof merged.obsidianFilenameTemplate === 'string' && merged.obsidianFilenameTemplate.trim()
    ? merged.obsidianFilenameTemplate.trim().slice(0, 120)
    : '{date}.md'
  if (obsidianFilenameTemplate.includes('..') || obsidianFilenameTemplate.includes('/') || obsidianFilenameTemplate.includes('\\')) {
    throw new ValidationError('obsidianFilenameTemplate must be a filename without directory separators or ".."')
  }

  const dismissedRollover = typeof merged.dismissedRollover === 'string' && merged.dismissedRollover.trim()
    ? merged.dismissedRollover.trim().slice(0, 260)
    : null

  return {
    defaultCopyFormat: merged.defaultCopyFormat,
    defaultCopyStyle: merged.defaultCopyStyle,
    completedPlacement: merged.completedPlacement,
    obsidianVaultPath,
    obsidianFolder,
    obsidianFilenameTemplate,
    defaultSlotDurationMin: slotMin,
    defaultDayStartTime: dayStart,
    dismissedRollover,
  }
}

/**
 * Abstract base repository defining the persistence contract.
 */
export class ChecklistRepository {
  /** @param {string} _dateKey @returns {ChecklistDay} */
  getDay(_dateKey) {
    throw new Error('ChecklistRepository.getDay() must be implemented by subclass')
  }

  /** @param {string} _dateKey @returns {boolean} */
  hasDay(_dateKey) {
    throw new Error('ChecklistRepository.hasDay() must be implemented by subclass')
  }

  /** @param {ChecklistDay} _day @returns {Promise<ChecklistDay>} */
  async saveDay(_day) {
    throw new Error('ChecklistRepository.saveDay() must be implemented by subclass')
  }

  /** @param {string} _dateKey @returns {Promise<boolean>} */
  async deleteDay(_dateKey) {
    throw new Error('ChecklistRepository.deleteDay() must be implemented by subclass')
  }

  /** @param {{ from?: string, to?: string }} [_range] @returns {string[]} */
  listDayKeys(_range) {
    throw new Error('ChecklistRepository.listDayKeys() must be implemented by subclass')
  }

  /** @param {{ from?: string, to?: string, order?: 'asc' | 'desc', includeEmpty?: boolean }} [_options] */
  listDaySummaries(_options) {
    throw new Error('ChecklistRepository.listDaySummaries() must be implemented by subclass')
  }

  /** @returns {{ totalDays: number, oldestDateKey: string | null, newestDateKey: string | null }} */
  getHistoryStats() {
    const summaries = this.listDaySummaries({ order: 'asc', includeEmpty: false })
    return {
      totalDays: summaries.length,
      oldestDateKey: summaries.length > 0 ? summaries[0].dateKey : null,
      newestDateKey: summaries.length > 0 ? summaries[summaries.length - 1].dateKey : null,
    }
  }

  /** @returns {Array<{ tag: string, count: number }>} */
  listTags() {
    const counts = new Map()
    for (const key of this.listDayKeys()) {
      const day = this.getDay(key)
      for (const item of day.items) {
        for (const tag of item.tags) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1)
        }
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([tag, count]) => ({ tag, count }))
  }

  /** @returns {string[]} */
  listEmptyDayKeys() {
    return this.listDayKeys().filter(key => this.getDay(key).isEmpty)
  }

  /** @returns {object} */
  getSettings() {
    throw new Error('ChecklistRepository.getSettings() must be implemented by subclass')
  }

  /** @param {object} _settings @returns {Promise<object>} */
  async saveSettings(_settings) {
    throw new Error('ChecklistRepository.saveSettings() must be implemented by subclass')
  }

  async close() {}
}

/**
 * In-memory repository implementation for unit tests and isolated execution.
 */
export class InMemoryChecklistRepository extends ChecklistRepository {
  /**
   * @param {{ initialDays?: Record<string, object>, initialSettings?: object }} [options]
   */
  constructor(options = {}) {
    super()
    this.days = new Map()
    this.settings = normalizeSettings(options.initialSettings ?? {})
    for (const [dateKey, record] of Object.entries(options.initialDays ?? {})) {
      const day = ChecklistDay.fromRecord({ ...record, dateKey })
      this.days.set(day.dateKey, day.toRecord())
    }
    this.index = new HistoryIndex(() => this.days.entries())
  }

  hasDay(dateKey) {
    return this.days.has(dateKey)
  }

  getDay(dateKey) {
    const rec = this.days.get(dateKey)
    return rec ? ChecklistDay.fromRecord(structuredClone(rec)) : ChecklistDay.empty(dateKey)
  }

  async saveDay(day) {
    const record = day.toRecord()
    const stored = structuredClone(record)
    this.days.set(day.dateKey, stored)
    this.index.upsert(day.dateKey, stored)
    return ChecklistDay.fromRecord(structuredClone(stored))
  }

  async deleteDay(dateKey) {
    const existed = this.days.delete(dateKey)
    this.index.remove(dateKey)
    return existed
  }

  listDayKeys(range = {}) {
    const keys = [...this.days.keys()].filter((key) => {
      if (range.from && compareDateKeys(key, range.from) < 0) return false
      if (range.to && compareDateKeys(key, range.to) > 0) return false
      return true
    })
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
    return { ...this.settings }
  }

  async saveSettings(settings) {
    this.settings = normalizeSettings(settings)
    return { ...this.settings }
  }
}
