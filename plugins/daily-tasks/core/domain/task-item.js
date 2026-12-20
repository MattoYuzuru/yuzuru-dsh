/**
 * TaskItem domain entity.
 *
 * Encapsulates task invariants, status transitions (`open` <-> `done`),
 * schedule validation, tag normalization, and optional quick-add line parsing.
 */

import { randomUUID } from 'node:crypto'
import { isValidDateKey } from './date-key.js'
import { ValidationError } from './errors.js'

export const TASK_STATUSES = Object.freeze(['open', 'done'])
export const TASK_PRIORITIES = Object.freeze(['low', 'normal', 'high'])
export const TASK_SOURCES = Object.freeze(['user', 'agent'])

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const MAX_TITLE_LEN = 300
const MAX_NOTES_LEN = 4000
const MAX_TAGS = 16
const MAX_TAG_LEN = 40

/**
 * Normalize and validate a time-of-day string (`HH:MM`).
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeStartTime(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') {
    throw new ValidationError('startTime must be a string in HH:MM format', { value })
  }
  const trimmed = value.trim()
  if (trimmed === '') return null
  const match = TIME_RE.exec(trimmed)
  if (!match) {
    throw new ValidationError(`Invalid startTime ${JSON.stringify(value)}; expected 24h HH:MM`, { value })
  }
  return `${match[1]}:${match[2]}`
}

/**
 * Normalize and validate duration in minutes (5..1440).
 * @param {unknown} value
 * @returns {number | null}
 */
export function normalizeDurationMin(value) {
  if (value === undefined || value === null || value === '') return null
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 5 || num > 1440) {
    throw new ValidationError('durationMin must be an integer between 5 and 1440 minutes', { value })
  }
  return num
}

/**
 * Normalize optional schedule object.
 * @param {unknown} input
 * @returns {{ startTime: string | null, durationMin: number | null, allDay: boolean } | null}
 */
export function normalizeSchedule(input) {
  if (input === undefined || input === null) return null
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('schedule must be an object or null')
  }
  const startTime = normalizeStartTime(input.startTime)
  const durationMin = normalizeDurationMin(input.durationMin)
  const allDay = input.allDay === true && startTime === null
  if (startTime === null && durationMin === null && !allDay) {
    return null
  }
  return { startTime, durationMin, allDay }
}

/**
 * Normalize task tags: strip leading `#`, lowercase, deduplicate, cap length/count.
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeTags(raw) {
  if (raw === undefined || raw === null) return []
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,\s]+/)
      : null
  if (!list) {
    throw new ValidationError('tags must be an array of strings')
  }
  const out = []
  const seen = new Set()
  for (const entry of list) {
    if (typeof entry !== 'string') continue
    const clean = entry.trim().replace(/^#+/, '').replace(/[^\p{L}\p{N}_/-]+/gu, '').toLowerCase()
    if (!clean) continue
    const bounded = clean.slice(0, MAX_TAG_LEN)
    if (seen.has(bounded)) continue
    seen.add(bounded)
    out.push(bounded)
    if (out.length >= MAX_TAGS) break
  }
  return out
}

/**
 * Normalize title string.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeTitle(raw) {
  if (typeof raw !== 'string') {
    throw new ValidationError('Task title must be a non-empty string')
  }
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (clean.length === 0) {
    throw new ValidationError('Task title must not be empty')
  }
  if (clean.length > MAX_TITLE_LEN) {
    throw new ValidationError(`Task title exceeds ${MAX_TITLE_LEN} characters`, { maxLength: MAX_TITLE_LEN })
  }
  return clean
}

/**
 * Normalize optional notes string.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeNotes(raw) {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') {
    throw new ValidationError('Task notes must be a string')
  }
  const clean = raw.replace(/\r\n/g, '\n').trim()
  if (clean.length > MAX_NOTES_LEN) {
    throw new ValidationError(`Task notes exceed ${MAX_NOTES_LEN} characters`, { maxLength: MAX_NOTES_LEN })
  }
  return clean
}

/**
 * Normalize priority enum.
 * @param {unknown} raw
 * @returns {'low' | 'normal' | 'high'}
 */
export function normalizePriority(raw) {
  if (raw === undefined || raw === null || raw === '') return 'normal'
  const val = String(raw).trim().toLowerCase()
  if (TASK_PRIORITIES.includes(val)) return val
  throw new ValidationError(`Invalid priority ${JSON.stringify(raw)}; expected one of ${TASK_PRIORITIES.join(', ')}`)
}

/**
 * Normalize status enum.
 * @param {unknown} raw
 * @returns {'open' | 'done'}
 */
export function normalizeStatus(raw) {
  if (raw === undefined || raw === null || raw === '') return 'open'
  const val = String(raw).trim().toLowerCase()
  if (TASK_STATUSES.includes(val)) return val
  throw new ValidationError(`Invalid status ${JSON.stringify(raw)}; expected one of ${TASK_STATUSES.join(', ')}`)
}

/**
 * Parse a quick-add single line with optional inline markers:
 *   - `#tag` (tags)
 *   - `@14:30` or `@9:00` (start time)
 *   - `45m` / `1h` / `1.5h` immediately after `@HH:MM` (duration)
 *   - `!high` / `!low` / `!normal` (priority)
 *   - leading markdown bullet/checkbox (`- [ ] `, `- [x] `, `* `, `1. `)
 *
 * Keeps URLs and emails intact because markers only match standalone whitespace-separated tokens.
 * @param {string} line
 * @returns {{ title: string, status: 'open' | 'done', priority: 'low' | 'normal' | 'high', tags: string[], schedule: { startTime: string | null, durationMin: number | null, allDay: boolean } | null }}
 */
export function parseQuickAddLine(line) {
  let text = String(line ?? '').trim()
  let status = 'open'

  // Strip leading markdown checkbox or list prefix
  const checkboxMatch = /^(?:[-*+]\s+|\d+[.)]\s+)?\[([ xX✓✔])\]\s+/.exec(text)
  if (checkboxMatch) {
    status = checkboxMatch[1].trim() !== '' ? 'done' : 'open'
    text = text.slice(checkboxMatch[0].length)
  } else {
    text = text.replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/, '')
  }

  // Detect markdown strikethrough wrapping the whole line: ~~done task~~
  const strikeMatch = /^~~(.+)~~$/.exec(text.trim())
  if (strikeMatch) {
    status = 'done'
    text = strikeMatch[1].trim()
  }

  const tags = []
  let priority = 'normal'
  let startTime = null
  let durationMin = null

  const tokens = text.split(/\s+/).filter(Boolean)
  const kept = []

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    // Tag token: #word (never bare # or numeric #123 issue refs unless alphabetic)
    if (/^#[\p{L}][\p{L}\p{N}_/-]{0,39}$/u.test(tok)) {
      tags.push(tok.slice(1))
      continue
    }
    // Priority token: !high | !low | !normal
    if (/^!(high|low|normal)$/i.test(tok)) {
      priority = tok.slice(1).toLowerCase()
      continue
    }
    // Schedule time token: @9:30 or @14:00 (optionally followed by duration 30m / 1h / 90m)
    const timeMatch = /^@(\d{1,2}):([0-5]\d)$/.exec(tok)
    if (timeMatch) {
      const hh = Number(timeMatch[1])
      if (hh >= 0 && hh <= 23) {
        startTime = `${String(hh).padStart(2, '0')}:${timeMatch[2]}`
        const next = tokens[i + 1]
        if (next) {
          const minMatch = /^(\d{1,3})m$/i.exec(next)
          const hrMatch = /^(\d(?:\.\d)?)h$/i.exec(next)
          if (minMatch) {
            const mins = Number(minMatch[1])
            if (mins >= 5 && mins <= 1440) {
              durationMin = mins
              i += 1
            }
          } else if (hrMatch) {
            const mins = Math.round(Number(hrMatch[1]) * 60)
            if (mins >= 5 && mins <= 1440) {
              durationMin = mins
              i += 1
            }
          }
        }
        continue
      }
    }
    kept.push(tok)
  }

  const keptStr = kept.join(' ').trim()
  const trailingStrike = /^~~(.+)~~$/.exec(keptStr)
  let title
  if (trailingStrike) {
    status = 'done'
    title = trailingStrike[1].trim()
  } else {
    title = keptStr || text.trim()
  }
  return {
    title,
    status,
    priority,
    tags: normalizeTags(tags),
    schedule: startTime ? { startTime, durationMin, allDay: false } : null,
  }
}

export class TaskItem {
  /**
   * @param {object} props
   */
  constructor(props) {
    this.id = props.id
    this.title = props.title
    this.notes = props.notes
    this.status = props.status
    this.priority = props.priority
    this.tags = props.tags
    this.schedule = props.schedule
    this.source = props.source
    this.linkedSessionId = props.linkedSessionId
    this.linkedWorkspace = props.linkedWorkspace
    this.order = props.order
    this.createdAt = props.createdAt
    this.completedAt = props.completedAt
    this.updatedAt = props.updatedAt
    this.originTaskId = props.originTaskId ?? null
    this.originDateKey = props.originDateKey ?? null
    this.carriedToDate = props.carriedToDate ?? null
  }

  /**
   * Factory creating a validated new TaskItem.
   * @param {object} input
   * @param {{ order?: number, nowIso?: string, defaultSource?: 'user' | 'agent', linkedSessionId?: string | null, linkedWorkspace?: string | null, parseQuick?: boolean }} [options]
   * @returns {TaskItem}
   */
  static create(input, options = {}) {
    const nowIso = options.nowIso ?? new Date().toISOString()
    const rawObj = typeof input === 'string' ? { title: input } : (input ?? {})
    if (typeof rawObj !== 'object' || Array.isArray(rawObj)) {
      throw new ValidationError('Task input must be an object or title string')
    }

    let parsed = null
    if (options.parseQuick && typeof rawObj.title === 'string') {
      parsed = parseQuickAddLine(rawObj.title)
    }

    const title = normalizeTitle(parsed ? parsed.title : rawObj.title)
    const notes = normalizeNotes(rawObj.notes)
    const status = normalizeStatus(rawObj.status ?? parsed?.status ?? 'open')
    const priority = normalizePriority(rawObj.priority ?? parsed?.priority ?? 'normal')
    const mergedTags = normalizeTags([
      ...(parsed?.tags ?? []),
      ...(Array.isArray(rawObj.tags) ? rawObj.tags : []),
    ])

    let rawSchedule = rawObj.schedule
    if (rawSchedule === undefined && (rawObj.startTime !== undefined || rawObj.durationMin !== undefined || rawObj.allDay !== undefined)) {
      rawSchedule = {
        startTime: rawObj.startTime,
        durationMin: rawObj.durationMin,
        allDay: rawObj.allDay,
      }
    }
    const schedule = normalizeSchedule(rawSchedule !== undefined ? rawSchedule : parsed?.schedule ?? null)

    const sourceCandidate = rawObj.source ?? options.defaultSource ?? 'user'
    const source = TASK_SOURCES.includes(sourceCandidate) ? sourceCandidate : 'user'

    const linkedSessionId = typeof (rawObj.linkedSessionId ?? options.linkedSessionId) === 'string' && (rawObj.linkedSessionId ?? options.linkedSessionId).trim()
      ? String(rawObj.linkedSessionId ?? options.linkedSessionId).trim()
      : null
    const workspaceRaw = rawObj.linkedWorkspace ?? rawObj.workspace ?? options.linkedWorkspace ?? null
    const linkedWorkspace = typeof workspaceRaw === 'string' && workspaceRaw.trim()
      ? workspaceRaw.trim().slice(0, 260)
      : null

    const id = typeof rawObj.id === 'string' && rawObj.id.trim() ? rawObj.id.trim() : randomUUID()
    const order = Number.isInteger(options.order) && options.order >= 0
      ? options.order
      : (Number.isInteger(rawObj.order) && rawObj.order >= 0 ? rawObj.order : 0)

    const originTaskId = typeof rawObj.originTaskId === 'string' && rawObj.originTaskId.trim()
      ? rawObj.originTaskId.trim()
      : null
    const originDateKey = typeof rawObj.originDateKey === 'string' && isValidDateKey(rawObj.originDateKey)
      ? rawObj.originDateKey.trim()
      : null
    const carriedToDate = typeof rawObj.carriedToDate === 'string' && isValidDateKey(rawObj.carriedToDate)
      ? rawObj.carriedToDate.trim()
      : null

    return new TaskItem({
      id,
      title,
      notes,
      status,
      priority,
      tags: mergedTags,
      schedule,
      source,
      linkedSessionId,
      linkedWorkspace,
      order,
      createdAt: typeof rawObj.createdAt === 'string' ? rawObj.createdAt : nowIso,
      completedAt: status === 'done' ? (typeof rawObj.completedAt === 'string' ? rawObj.completedAt : nowIso) : null,
      updatedAt: typeof rawObj.updatedAt === 'string' ? rawObj.updatedAt : nowIso,
      originTaskId,
      originDateKey,
      carriedToDate,
    })
  }

  /**
   * Reconstruct a TaskItem from a persisted plain record.
   * @param {object} record
   * @returns {TaskItem}
   */
  static fromRecord(record) {
    if (!record || typeof record !== 'object') {
      throw new ValidationError('Invalid persisted task record')
    }
    return new TaskItem({
      id: String(record.id),
      title: normalizeTitle(record.title),
      notes: normalizeNotes(record.notes ?? ''),
      status: normalizeStatus(record.status ?? 'open'),
      priority: normalizePriority(record.priority ?? 'normal'),
      tags: normalizeTags(record.tags ?? []),
      schedule: normalizeSchedule(record.schedule ?? null),
      source: TASK_SOURCES.includes(record.source) ? record.source : 'user',
      linkedSessionId: typeof record.linkedSessionId === 'string' ? record.linkedSessionId : null,
      linkedWorkspace: typeof record.linkedWorkspace === 'string' ? record.linkedWorkspace : null,
      order: Number.isInteger(record.order) && record.order >= 0 ? record.order : 0,
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date().toISOString(),
      completedAt: record.status === 'done' && typeof record.completedAt === 'string' ? record.completedAt : null,
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : new Date().toISOString(),
      originTaskId: typeof record.originTaskId === 'string' && record.originTaskId.trim() ? record.originTaskId.trim() : null,
      originDateKey: typeof record.originDateKey === 'string' && isValidDateKey(record.originDateKey) ? record.originDateKey.trim() : null,
      carriedToDate: typeof record.carriedToDate === 'string' && isValidDateKey(record.carriedToDate) ? record.carriedToDate.trim() : null,
    })
  }

  get isDone() {
    return this.status === 'done'
  }

  /**
   * Transition status while preserving completedAt invariant.
   * @param {'open' | 'done'} nextStatus
   * @param {string} [nowIso]
   * @returns {boolean} true if status actually changed
   */
  setStatus(nextStatus, nowIso = new Date().toISOString()) {
    const normalized = normalizeStatus(nextStatus)
    if (this.status === normalized) return false
    this.status = normalized
    this.completedAt = normalized === 'done' ? nowIso : null
    this.updatedAt = nowIso
    return true
  }

  markDone(nowIso) {
    return this.setStatus('done', nowIso)
  }

  markOpen(nowIso) {
    return this.setStatus('open', nowIso)
  }

  toggle(nowIso) {
    return this.setStatus(this.status === 'done' ? 'open' : 'done', nowIso)
  }

  /**
   * Apply validated partial field updates.
   * @param {object} patch
   * @param {string} [nowIso]
   */
  update(patch, nowIso = new Date().toISOString()) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ValidationError('Update patch must be an object')
    }
    if (patch.title !== undefined) this.title = normalizeTitle(patch.title)
    if (patch.notes !== undefined) this.notes = normalizeNotes(patch.notes)
    if (patch.priority !== undefined) this.priority = normalizePriority(patch.priority)
    if (patch.tags !== undefined) this.tags = normalizeTags(patch.tags)
    if (patch.status !== undefined) this.setStatus(patch.status, nowIso)
    if (patch.schedule !== undefined) {
      this.schedule = normalizeSchedule(patch.schedule)
    } else if (patch.startTime !== undefined || patch.durationMin !== undefined || patch.allDay !== undefined) {
      this.schedule = normalizeSchedule({
        startTime: patch.startTime !== undefined ? patch.startTime : this.schedule?.startTime ?? null,
        durationMin: patch.durationMin !== undefined ? patch.durationMin : this.schedule?.durationMin ?? null,
        allDay: patch.allDay !== undefined ? patch.allDay : this.schedule?.allDay ?? false,
      })
    }
    if (patch.linkedWorkspace !== undefined || patch.workspace !== undefined) {
      const ws = patch.linkedWorkspace !== undefined ? patch.linkedWorkspace : patch.workspace
      this.linkedWorkspace = typeof ws === 'string' && ws.trim() ? ws.trim().slice(0, 260) : null
    }
    if (patch.linkedSessionId !== undefined) {
      this.linkedSessionId = typeof patch.linkedSessionId === 'string' && patch.linkedSessionId.trim()
        ? patch.linkedSessionId.trim()
        : null
    }
    this.updatedAt = nowIso
  }

  /**
   * Clone task as a fresh open task for rollover/move to another day.
   * @param {{ order?: number, nowIso?: string, keepId?: boolean, originDateKey?: string | null, originTaskId?: string | null }} [options]
   * @returns {TaskItem}
   */
  cloneForRollover(options = {}) {
    const nowIso = options.nowIso ?? new Date().toISOString()
    const keepId = options.keepId === true
    return new TaskItem({
      id: keepId ? this.id : randomUUID(),
      title: this.title,
      notes: this.notes,
      status: 'open',
      priority: this.priority,
      tags: [...this.tags],
      schedule: this.schedule ? { ...this.schedule } : null,
      source: this.source,
      linkedSessionId: this.linkedSessionId,
      linkedWorkspace: this.linkedWorkspace,
      order: options.order ?? 0,
      createdAt: keepId ? this.createdAt : nowIso,
      completedAt: null,
      updatedAt: nowIso,
      originTaskId: options.originTaskId !== undefined
        ? options.originTaskId
        : (keepId ? this.originTaskId : (this.originTaskId ?? this.id)),
      originDateKey: options.originDateKey !== undefined
        ? options.originDateKey
        : this.originDateKey,
      carriedToDate: null,
    })
  }

  /**
   * Case-insensitive substring search across title, notes, tags, and workspace.
   * @param {string} query
   * @returns {boolean}
   */
  matchesQuery(query) {
    const needle = String(query ?? '').trim().toLowerCase()
    if (!needle) return true
    if (this.title.toLowerCase().includes(needle)) return true
    if (this.notes.toLowerCase().includes(needle)) return true
    if (this.tags.some(tag => tag.toLowerCase().includes(needle))) return true
    if (this.linkedWorkspace && this.linkedWorkspace.toLowerCase().includes(needle)) return true
    return false
  }

  /**
   * Pure JSON-serializable snapshot (safe against external mutation).
   * Omits unset optional lineage fields so v1 records remain minimal and compatible.
   */
  toRecord() {
    const rec = {
      id: this.id,
      title: this.title,
      notes: this.notes,
      status: this.status,
      priority: this.priority,
      tags: [...this.tags],
      schedule: this.schedule ? { ...this.schedule } : null,
      source: this.source,
      linkedSessionId: this.linkedSessionId,
      linkedWorkspace: this.linkedWorkspace,
      order: this.order,
      createdAt: this.createdAt,
      completedAt: this.completedAt,
      updatedAt: this.updatedAt,
    }
    if (this.originTaskId) rec.originTaskId = this.originTaskId
    if (this.originDateKey) rec.originDateKey = this.originDateKey
    if (this.carriedToDate) rec.carriedToDate = this.carriedToDate
    return rec
  }
}
