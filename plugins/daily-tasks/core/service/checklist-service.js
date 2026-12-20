/**
 * Application service orchestrating all daily checklist use-cases,
 * long-term history queries, search, multi-day rollover, tombstone cleanup,
 * settings, and live events.
 */

import { createHash } from 'node:crypto'
import { ChecklistDay } from '../domain/checklist-day.js'
import {
  assertDateKey,
  compareDateKeys,
  monthBounds,
  resolveDateInput,
  shiftDateKey,
  todayDateKey,
} from '../domain/date-key.js'
import {
  AmbiguousTargetError,
  TaskNotFoundError,
  ValidationError,
} from '../domain/errors.js'
import { normalizeStatus } from '../domain/task-item.js'
import { ChecklistEventBus } from './event-bus.js'

const ROLLOVER_LOOKBACK_DAYS = 30
const DEFAULT_SEARCH_LIMIT = 50
const MAX_SEARCH_LIMIT = 200
const DEFAULT_DAYS_LIMIT = 120
const MAX_DAYS_LIMIT = 400
const HASH_INDEX_RE = /^#?\d+$/
const ZERO_COUNTS = Object.freeze({ total: 0, open: 0, done: 0, highPriorityOpen: 0 })

function computeRolloverFingerprint(entries) {
  const sig = entries
    .map(e => `${e.fromDate}:${e.item.id}`)
    .sort()
    .join(',')
  return createHash('sha256').update(sig).digest('hex').slice(0, 16)
}

export class ChecklistService {
  /**
   * @param {import('../storage/repository.js').ChecklistRepository} repository
   * @param {{ eventBus?: ChecklistEventBus, clock?: () => Date }} [options]
   */
  constructor(repository, options = {}) {
    this.repository = repository
    this.eventBus = options.eventBus ?? new ChecklistEventBus()
    this.clock = options.clock ?? (() => new Date())
    this.writeQueue = Promise.resolve()
  }

  /**
   * Serialize all state mutations to prevent interleaved read-modify-write races.
   * @template T
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  #enqueue(operation) {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => {}, () => {})
    return next
  }

  /**
   * Persist a day or delete its storage record when it becomes empty (no tombstones).
   * @param {ChecklistDay} day
   */
  async #persistOrDeleteDay(day) {
    if (day.isEmpty) {
      await this.repository.deleteDay(day.dateKey)
      return { saved: ChecklistDay.empty(day.dateKey, day.updatedAt), deleted: true }
    }
    const saved = await this.repository.saveDay(day)
    return { saved, deleted: false }
  }

  #emitDayUpdated(dateKey, saved, deleted, reason) {
    if (deleted) {
      this.eventBus.emit('day.updated', {
        dateKey,
        revision: 0,
        deleted: true,
        reason,
        counts: { ...ZERO_COUNTS },
      })
      return
    }
    this.eventBus.emit('day.updated', {
      dateKey: saved.dateKey,
      revision: saved.revision,
      deleted: false,
      reason,
      counts: saved.counts(),
    })
  }

  now() {
    return this.clock()
  }

  nowIso() {
    return this.clock().toISOString()
  }

  today() {
    return todayDateKey(this.clock())
  }

  resolveDate(input) {
    return resolveDateInput(input, this.clock())
  }

  /**
   * Collect all genuinely unfinished tasks across the 30-day lookback window before
   * `targetDateKey`, using a two-phase per-day scan so:
   *  - Older copies of tasks already completed or duplicated on a strictly newer day
   *    (or on `targetDay`) are suppressed (preventing legacy copy-mode ghost resurrection).
   *  - Same-day recurring tasks (one done, one open with the same title on the same day)
   *    do NOT suppress each other.
   *  - Tasks already stamped with `carriedToDate <= targetDateKey` are excluded.
   *
   * Returned entries are sorted chronologically (oldest date first, preserving day order).
   * @param {string} targetDateKey
   * @param {ChecklistDay} targetDay
   */
  #collectRolloverEntries(targetDateKey, targetDay) {
    const lookbackStart = shiftDateKey(targetDateKey, -ROLLOVER_LOOKBACK_DAYS)
    const lookbackEnd = shiftDateKey(targetDateKey, -1)
    const pastSummaries = this.repository.listDaySummaries({
      from: lookbackStart,
      to: lookbackEnd,
      order: 'desc',
      includeEmpty: false,
    })

    const seenTitles = new Set()
    const seenIds = new Set()
    for (const item of targetDay.items) {
      seenTitles.add(item.title.toLowerCase())
      seenIds.add(item.id)
      if (item.originTaskId) seenIds.add(item.originTaskId)
    }

    const collectedByDayDesc = []

    for (const summary of pastSummaries) {
      const pastDay = this.repository.getDay(summary.dateKey)
      if (pastDay.isEmpty) continue

      // Phase 1: evaluate this day's open items strictly against newer days + targetDay.
      const dayEligible = []
      for (const item of pastDay.items) {
        if (item.isDone) continue
        if (item.carriedToDate && compareDateKeys(item.carriedToDate, targetDateKey) <= 0) continue
        if (seenIds.has(item.id)) continue
        if (item.originTaskId && seenIds.has(item.originTaskId)) continue
        if (seenTitles.has(item.title.toLowerCase())) continue
        dayEligible.push({ fromDate: pastDay.dateKey, item })
      }
      if (dayEligible.length > 0) {
        collectedByDayDesc.push(dayEligible)
      }

      // Phase 2: merge ALL items (open and done) from this day before stepping to older days.
      for (const item of pastDay.items) {
        seenTitles.add(item.title.toLowerCase())
        seenIds.add(item.id)
        if (item.originTaskId) seenIds.add(item.originTaskId)
      }
    }

    // Reverse day groups so entries are ordered oldest-date -> newest-date, preserving intra-day order.
    const chronological = []
    for (let i = collectedByDayDesc.length - 1; i >= 0; i -= 1) {
      chronological.push(...collectedByDayDesc[i])
    }
    return chronological
  }

  /**
   * Find unfinished tasks across the 30-day lookback window eligible to roll over onto `targetDateKey`.
   * Returns `null` if none exist or if the user dismissed this exact candidate set.
   * @param {string} targetDateKey
   * @param {ChecklistDay} [targetDay]
   * @param {{ ignoreDismissed?: boolean }} [options]
   */
  findRolloverCandidate(targetDateKey, targetDay = this.repository.getDay(targetDateKey), options = {}) {
    const entries = this.#collectRolloverEntries(targetDateKey, targetDay)
    if (entries.length === 0) return null

    const fingerprint = computeRolloverFingerprint(entries)
    if (!options.ignoreDismissed) {
      const dismissToken = `${targetDateKey}|${fingerprint}`
      if (this.repository.getSettings().dismissedRollover === dismissToken) {
        return null
      }
    }

    const countsByDate = new Map()
    for (const entry of entries) {
      countsByDate.set(entry.fromDate, (countsByDate.get(entry.fromDate) ?? 0) + 1)
    }
    const fromDates = [...countsByDate.keys()].sort(compareDateKeys)
    const byDate = fromDates.map(dateKey => ({ dateKey, count: countsByDate.get(dateKey) }))
    const newestSourceDate = fromDates[fromDates.length - 1]

    return {
      fromDate: newestSourceDate,
      fromDates,
      byDate,
      count: entries.length,
      titles: entries.slice(0, 5).map(e => e.item.title),
      fingerprint,
    }
  }

  /**
   * Dismiss the current rollover banner candidate for `date` (persisted until
   * a new unfinished task changes the candidate set or the day advances).
   * @param {{ date?: string }} [options]
   */
  async dismissRollover({ date } = {}) {
    return this.#enqueue(async () => {
      const dateKey = this.resolveDate(date)
      const day = this.repository.getDay(dateKey)
      const candidate = this.findRolloverCandidate(dateKey, day, { ignoreDismissed: true })
      if (!candidate) {
        return { dismissed: false, dateKey, day: this.getDay(dateKey) }
      }
      const token = `${dateKey}|${candidate.fingerprint}`
      const current = this.repository.getSettings()
      const savedSettings = await this.repository.saveSettings({
        ...current,
        dismissedRollover: token,
      })
      this.eventBus.emit('settings.updated', { settings: savedSettings })
      this.#emitDayUpdated(dateKey, day, false, 'rollover-dismiss')
      return {
        dismissed: true,
        dateKey,
        fingerprint: candidate.fingerprint,
        day: this.getDay(dateKey),
      }
    })
  }

  /**
   * Safely delete persisted empty-day tombstone records (`items: []`) inside the
   * serialized write queue. Re-verifies emptiness before each deletion and honors
   * early disposal between deletions.
   * @param {{ isDisposed?: () => boolean }} [options]
   */
  async pruneEmptyDays({ isDisposed } = {}) {
    return this.#enqueue(async () => {
      const candidates = this.repository.listEmptyDayKeys()
      const pruned = []
      for (const dateKey of candidates) {
        if (isDisposed?.()) break
        if (!this.repository.hasDay(dateKey)) continue
        const day = this.repository.getDay(dateKey)
        if (!day.isEmpty) continue
        const deleted = await this.repository.deleteDay(dateKey)
        if (deleted) pruned.push(dateKey)
      }
      return { pruned }
    })
  }

  /**
   * Get a single day's checklist view (plus optional rollover candidate when viewing today).
   * @param {string | undefined} [dateInput]
   * @param {{ includeRollover?: boolean, status?: 'all' | 'open' | 'done', tag?: string, workspace?: string }} [options]
   */
  getDay(dateInput, options = {}) {
    const dateKey = this.resolveDate(dateInput)
    const today = this.today()
    const day = this.repository.getDay(dateKey)
    const view = day.toView()

    let items = view.items
    if (options.status && options.status !== 'all') {
      const want = normalizeStatus(options.status)
      items = items.filter(item => item.status === want)
    }
    if (options.tag) {
      const wantedTag = String(options.tag).trim().replace(/^#+/, '').toLowerCase()
      if (wantedTag) items = items.filter(item => item.tags.includes(wantedTag))
    }
    if (options.workspace) {
      const wantedWs = String(options.workspace).trim().toLowerCase()
      if (wantedWs) {
        items = items.filter(item => (item.linkedWorkspace ?? '').toLowerCase().includes(wantedWs))
      }
    }

    const includeRollover = options.includeRollover ?? (dateKey === today)
    return {
      ...view,
      items,
      today,
      rolloverCandidate: includeRollover ? this.findRolloverCandidate(dateKey, day) : null,
    }
  }

  /**
   * List historical day summaries across arbitrary date ranges, months, or paginated history.
   * Backed by the incremental O(1)/O(log N + K) `HistoryIndex` (zero `getDay()` deserializations).
   * @param {{ from?: string, to?: string, month?: string, order?: 'asc' | 'desc', limit?: number, cursor?: string, includeEmpty?: boolean }} [options]
   */
  listDays(options = {}) {
    let from = options.from ? assertDateKey(options.from) : undefined
    let to = options.to ? assertDateKey(options.to) : undefined
    if (options.month) {
      const bounds = monthBounds(options.month)
      from = bounds.from
      to = bounds.to
    }
    if (from && to && compareDateKeys(from, to) > 0) {
      throw new ValidationError(`Invalid date range: from (${from}) is after to (${to})`)
    }

    const order = options.order === 'asc' ? 'asc' : 'desc'
    const stats = this.repository.getHistoryStats()

    let summaries = this.repository.listDaySummaries({
      from,
      to,
      order,
      includeEmpty: options.includeEmpty === true,
    })

    if (options.cursor) {
      const cursorKey = assertDateKey(options.cursor)
      summaries = summaries.filter(entry => (
        order === 'desc'
          ? compareDateKeys(entry.dateKey, cursorKey) < 0
          : compareDateKeys(entry.dateKey, cursorKey) > 0
      ))
    }

    const rawLimit = options.limit !== undefined ? Number(options.limit) : DEFAULT_DAYS_LIMIT
    const limit = Number.isInteger(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, MAX_DAYS_LIMIT)
      : DEFAULT_DAYS_LIMIT

    const hasMore = summaries.length > limit
    const page = hasMore ? summaries.slice(0, limit) : summaries
    const nextCursor = hasMore && page.length > 0 ? page[page.length - 1].dateKey : null

    return {
      today: this.today(),
      from: from ?? null,
      to: to ?? null,
      order,
      days: page,
      totalDays: stats.totalDays,
      oldestDateKey: stats.oldestDateKey,
      newestDateKey: stats.newestDateKey,
      nextCursor,
    }
  }

  /**
   * Read full checklists across an inclusive date range (e.g. a week or month).
   * @param {{ from: string, to: string, status?: 'all' | 'open' | 'done', tag?: string, workspace?: string }} options
   */
  listRange(options) {
    const from = this.resolveDate(options.from)
    const to = this.resolveDate(options.to)
    if (compareDateKeys(from, to) > 0) {
      throw new ValidationError(`Invalid date range: from (${from}) is after to (${to})`)
    }
    const summaries = this.repository.listDaySummaries({ from, to, order: 'asc' })
    const days = []
    for (const summary of summaries) {
      const view = this.getDay(summary.dateKey, {
        includeRollover: false,
        status: options.status,
        tag: options.tag,
        workspace: options.workspace,
      })
      if (view.items.length > 0) days.push(view)
    }
    return { from, to, today: this.today(), days }
  }

  /**
   * Full-text search and filtering across ALL stored days (months/years of history).
   * Excludes already-carried open tasks when `status === 'open'` unless `includeCarried === true`.
   * @param {{ query?: string, from?: string, to?: string, status?: 'all' | 'open' | 'done', tag?: string, workspace?: string, includeCarried?: boolean, limit?: number, offset?: number }} [options]
   */
  searchTasks(options = {}) {
    const query = String(options.query ?? '').trim()
    const from = options.from ? assertDateKey(options.from) : undefined
    const to = options.to ? assertDateKey(options.to) : undefined
    if (from && to && compareDateKeys(from, to) > 0) {
      throw new ValidationError(`Invalid search range: from (${from}) is after to (${to})`)
    }
    const statusFilter = options.status && options.status !== 'all'
      ? normalizeStatus(options.status)
      : null
    const tagFilter = options.tag
      ? String(options.tag).trim().replace(/^#+/, '').toLowerCase()
      : ''
    const workspaceFilter = options.workspace
      ? String(options.workspace).trim().toLowerCase()
      : ''
    const includeCarried = options.includeCarried === true

    const rawLimit = options.limit !== undefined ? Number(options.limit) : DEFAULT_SEARCH_LIMIT
    const limit = Number.isInteger(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, MAX_SEARCH_LIMIT)
      : DEFAULT_SEARCH_LIMIT
    const rawOffset = options.offset !== undefined ? Number(options.offset) : 0
    const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0

    // Scan only non-empty days via index in descending order.
    const summaries = this.repository.listDaySummaries({ from, to, order: 'desc', includeEmpty: false })
    const matches = []

    for (const summary of summaries) {
      if (statusFilter === 'open' && summary.open === 0) continue
      if (statusFilter === 'done' && summary.done === 0) continue
      const day = this.repository.getDay(summary.dateKey)
      for (let i = 0; i < day.items.length; i += 1) {
        const item = day.items[i]
        if (statusFilter && item.status !== statusFilter) continue
        if (statusFilter === 'open' && !includeCarried && item.carriedToDate) continue
        if (tagFilter && !item.tags.includes(tagFilter)) continue
        if (workspaceFilter && !(item.linkedWorkspace ?? '').toLowerCase().includes(workspaceFilter)) continue
        if (query && !item.matchesQuery(query)) continue
        matches.push({
          dateKey: summary.dateKey,
          index: i + 1,
          item: item.toRecord(),
        })
      }
    }

    return {
      query,
      from: from ?? null,
      to: to ?? null,
      status: statusFilter ?? 'all',
      tag: tagFilter || null,
      workspace: workspaceFilter || null,
      total: matches.length,
      limit,
      offset,
      items: matches.slice(offset, offset + limit),
    }
  }

  /**
   * Aggregate all tags used across stored history sorted by frequency (O(1) indexed).
   */
  listTags() {
    return this.repository.listTags()
  }

  /**
   * Add 1..N tasks onto a date.
   */
  async addTasks({
    date,
    items,
    expectedRevision,
    source = 'user',
    linkedSessionId = null,
    linkedWorkspace = null,
    parseQuick = false,
  }) {
    return this.#enqueue(async () => {
      const dateKey = this.resolveDate(date)
      const day = this.repository.getDay(dateKey)
      day.assertRevision(expectedRevision)

      const nowIso = this.nowIso()
      const created = day.addItems(items, {
        nowIso,
        defaultSource: source,
        linkedSessionId,
        linkedWorkspace,
        parseQuick,
      })

      const saved = await this.repository.saveDay(day)
      const view = this.getDay(saved.dateKey)
      this.#emitDayUpdated(saved.dateKey, saved, false, 'add')
      return {
        day: view,
        created: created.map((item) => {
          const idx = saved.items.findIndex(candidate => candidate.id === item.id) + 1
          return { index: idx, ...item.toRecord() }
        }),
      }
    })
  }

  /**
   * Split multiline text (e.g. clipboard paste in UI) and create one task per non-empty line.
   */
  async addFromText({
    date,
    text,
    expectedRevision,
    source = 'user',
    linkedSessionId = null,
    linkedWorkspace = null,
  }) {
    if (typeof text !== 'string') {
      throw new ValidationError('text must be a string')
    }
    const lines = text
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
    if (lines.length === 0) {
      throw new ValidationError('No non-empty task lines provided')
    }
    return this.addTasks({
      date,
      items: lines.map(title => ({ title })),
      expectedRevision,
      source,
      linkedSessionId,
      linkedWorkspace,
      parseQuick: true,
    })
  }

  /**
   * Batch mark tasks `open` or `done`.
   */
  async setStatus({ date, targets, status, expectedRevision }) {
    return this.#enqueue(async () => {
      const dateKey = this.resolveDate(date)
      const day = this.repository.getDay(dateKey)
      day.assertRevision(expectedRevision)

      const nowIso = this.nowIso()
      const { changed, unchanged } = day.setStatuses(targets, status, nowIso)
      const saved = changed.length > 0 ? await this.repository.saveDay(day) : day
      const view = this.getDay(saved.dateKey)

      if (changed.length > 0) {
        this.#emitDayUpdated(saved.dateKey, saved, false, 'status')
      }

      return {
        day: view,
        changed: changed.map(item => item.toRecord()),
        unchanged: unchanged.map(item => item.toRecord()),
      }
    })
  }

  /**
   * Toggle a single task between `open` and `done`.
   */
  async toggleTask({ date, target, expectedRevision }) {
    return this.#enqueue(async () => {
      const dateKey = this.resolveDate(date)
      const day = this.repository.getDay(dateKey)
      day.assertRevision(expectedRevision)

      const toggled = day.toggleItem(target, this.nowIso())
      const saved = await this.repository.saveDay(day)
      const view = this.getDay(saved.dateKey)

      this.#emitDayUpdated(saved.dateKey, saved, false, 'toggle')

      return { day: view, item: toggled.toRecord() }
    })
  }

  /**
   * Edit fields on a single task.
   */
  async editTask({ date, target, patch, expectedRevision }) {
    return this.#enqueue(async () => {
      const dateKey = this.resolveDate(date)
      const day = this.repository.getDay(dateKey)
      day.assertRevision(expectedRevision)

      const updated = day.editItem(target, patch, this.nowIso())
      const saved = await this.repository.saveDay(day)
      const view = this.getDay(saved.dateKey)

      this.#emitDayUpdated(saved.dateKey, saved, false, 'edit')

      return { day: view, item: updated.toRecord() }
    })
  }

  /**
   * Delete 1..N tasks, returning deleted snapshots for Undo.
   * Deletes the persisted day file cleanly when the last task is removed.
   */
  async deleteTasks({ date, targets, expectedRevision }) {
    return this.#enqueue(async () => {
      const dateKey = this.resolveDate(date)
      const day = this.repository.getDay(dateKey)
      day.assertRevision(expectedRevision)

      const removed = day.removeItems(targets, this.nowIso())
      const { saved, deleted } = await this.#persistOrDeleteDay(day)
      const view = this.getDay(dateKey)

      this.#emitDayUpdated(dateKey, saved, deleted, 'delete')

      return {
        day: view,
        deleted: removed.map(item => item.toRecord()),
      }
    })
  }

  /**
   * Restore a deleted task (Undo).
   */
  async restoreTask({ date, record, order = null }) {
    return this.#enqueue(async () => {
      const dateKey = this.resolveDate(date)
      const day = this.repository.getDay(dateKey)
      const restored = day.restoreItem(record, order, this.nowIso())
      const saved = await this.repository.saveDay(day)
      const view = this.getDay(saved.dateKey)

      this.#emitDayUpdated(saved.dateKey, saved, false, 'restore')

      return { day: view, restored: restored.toRecord() }
    })
  }

  /**
   * Reorder tasks on a date.
   */
  async reorderTasks({ date, orderedTargets, expectedRevision }) {
    return this.#enqueue(async () => {
      const dateKey = this.resolveDate(date)
      const day = this.repository.getDay(dateKey)
      day.assertRevision(expectedRevision)

      day.reorder(orderedTargets, this.nowIso())
      const saved = await this.repository.saveDay(day)
      const view = this.getDay(saved.dateKey)

      this.#emitDayUpdated(saved.dateKey, saved, false, 'reorder')

      return { day: view }
    })
  }

  /**
   * Move or copy tasks from one date to another (crash-safe: destination persisted
   * BEFORE mutating or deleting source; single revision bump per modified day).
   */
  async moveTasks({ fromDate, toDate, targets, expectedRevision, copyOnly = false }) {
    return this.#enqueue(async () => {
      if (toDate === undefined || toDate === null || String(toDate).trim() === '') {
        throw new ValidationError('Destination date (`toDate` / `targetDate`) is required when moving or copying tasks')
      }
      const srcKey = this.resolveDate(fromDate)
      const dstKey = this.resolveDate(toDate)
      if (srcKey === dstKey && !copyOnly) {
        throw new ValidationError('Source and destination dates must differ when moving tasks')
      }

      const srcDay = this.repository.getDay(srcKey)
      srcDay.assertRevision(expectedRevision)

      if (!Array.isArray(targets) || targets.length === 0) {
        throw new ValidationError('At least one target is required to move tasks')
      }

      const nowIso = this.nowIso()
      const resolved = []
      const seen = new Set()
      for (const target of targets) {
        const { item } = srcDay.resolveTarget(target)
        if (!seen.has(item.id)) {
          seen.add(item.id)
          resolved.push(item)
        }
      }

      const sameDayCopy = srcKey === dstKey
      const dstDay = sameDayCopy ? srcDay : this.repository.getDay(dstKey)
      const keepId = !copyOnly && !sameDayCopy
      const transferred = []
      for (const item of resolved) {
        const cloned = item.cloneForRollover({
          order: dstDay.items.length + transferred.length,
          nowIso,
          keepId,
          originDateKey: item.originDateKey ?? srcKey,
          originTaskId: keepId ? item.originTaskId : (item.originTaskId ?? item.id),
        })
        if (!copyOnly && item.isDone) {
          cloned.setStatus('done', item.completedAt ?? nowIso)
        }
        transferred.push(cloned)
      }

      // 1. Persist destination FIRST (crash-safe: tasks are never lost if dst write fails).
      dstDay.appendItems(transferred, nowIso)
      const savedDst = await this.repository.saveDay(dstDay)

      // 2. THEN remove from source day (or delete source file if now empty).
      if (!copyOnly && !sameDayCopy) {
        srcDay.removeItems(resolved.map(i => i.id), nowIso)
        const { saved: savedSrc, deleted: srcDeleted } = await this.#persistOrDeleteDay(srcDay)
        this.#emitDayUpdated(srcKey, savedSrc, srcDeleted, 'move-out')
      }

      this.#emitDayUpdated(dstKey, savedDst, false, copyOnly ? 'copy-in' : 'move-in')

      return {
        fromDate: srcKey,
        toDate: dstKey,
        moved: transferred.map(item => item.toRecord()),
        sourceDay: this.getDay(srcKey),
        targetDay: this.getDay(dstKey),
      }
    })
  }

  /**
   * Resolve multi-day selective targets against eligible rollover entries
   * (UUID or unambiguous case-insensitive title/substring match).
   */
  #resolveMultiDayRolloverTargets(entries, targets, dstKey) {
    const selected = []
    const seenIds = new Set()

    for (const target of targets) {
      if (target === undefined || target === null) {
        throw new ValidationError('Task target is required')
      }
      const rawStr = String(target).trim()
      if (!rawStr) {
        throw new ValidationError('Task target must not be empty')
      }
      if (typeof target === 'number' || HASH_INDEX_RE.test(rawStr)) {
        throw new ValidationError(
          'Specify `fromDate` when targeting rollover tasks by numeric index across multiple days',
          { target },
        )
      }

      // 1. Exact ID match
      const byId = entries.find(e => e.item.id === rawStr)
      if (byId) {
        if (!seenIds.has(byId.item.id)) {
          seenIds.add(byId.item.id)
          selected.push(byId)
        }
        continue
      }

      // 2. Exact title, then substring match
      const needle = rawStr.toLowerCase()
      const exact = entries.filter(e => e.item.title.toLowerCase() === needle)
      const partial = exact.length > 0 ? exact : entries.filter(e => e.item.title.toLowerCase().includes(needle))

      if (partial.length === 1) {
        if (!seenIds.has(partial[0].item.id)) {
          seenIds.add(partial[0].item.id)
          selected.push(partial[0])
        }
        continue
      }
      if (partial.length > 1) {
        throw new AmbiguousTargetError(
          target,
          dstKey,
          partial.map((e, i) => ({ id: e.item.id, index: i + 1, title: `${e.fromDate}: ${e.item.title}` })),
        )
      }
      throw new TaskNotFoundError(target, dstKey)
    }

    return selected
  }

  /**
   * Carry over unfinished tasks from past day(s) onto `toDate` (default: today).
   * - Defaults to `mode: 'move'` (cleanly moves unfinished tasks without leaving open ghosts).
   * - When `mode: 'copy'` is explicitly requested, stamps `carriedToDate` on source tasks so they
   *   never resurface in rollover banners or open-task searches.
   * - When `fromDate` is omitted, rolls over eligible unfinished tasks across all days in the
   *   30-day lookback window in chronological order.
   * - Crash-safe: destination day is persisted FIRST with a single revision bump before updating/deleting source day(s).
   */
  async rollover({ fromDate, toDate, mode = 'move', targets } = {}) {
    return this.#enqueue(async () => {
      if (mode !== 'move' && mode !== 'copy') {
        throw new ValidationError(`Invalid rollover mode ${JSON.stringify(mode)}; expected "move" or "copy"`)
      }

      const dstKey = this.resolveDate(toDate)
      const dstDay = this.repository.getDay(dstKey)

      let candidateEntries = []
      let primaryFromDate = null

      if (fromDate !== undefined && fromDate !== null && String(fromDate).trim() !== '') {
        const srcKey = this.resolveDate(fromDate)
        if (srcKey === dstKey) {
          throw new ValidationError('Rollover source and target dates must differ')
        }
        primaryFromDate = srcKey
        const srcDay = this.repository.getDay(srcKey)
        if (Array.isArray(targets) && targets.length > 0) {
          const seen = new Set()
          for (const t of targets) {
            const { item } = srcDay.resolveTarget(t)
            if (!seen.has(item.id)) {
              seen.add(item.id)
              candidateEntries.push({ fromDate: srcKey, item })
            }
          }
        } else {
          for (const item of srcDay.items) {
            if (item.isDone) continue
            if (item.carriedToDate && compareDateKeys(item.carriedToDate, dstKey) <= 0) continue
            candidateEntries.push({ fromDate: srcKey, item })
          }
        }
      } else {
        const allEligible = this.#collectRolloverEntries(dstKey, dstDay)
        if (allEligible.length === 0) {
          return {
            fromDate: null,
            fromDates: [],
            toDate: dstKey,
            mode,
            rolledOver: [],
            skippedDuplicates: 0,
            day: this.getDay(dstKey),
          }
        }
        const uniqueDates = [...new Set(allEligible.map(e => e.fromDate))].sort(compareDateKeys)
        primaryFromDate = uniqueDates[uniqueDates.length - 1]

        if (Array.isArray(targets) && targets.length > 0) {
          if (uniqueDates.length === 1) {
            const onlyDate = uniqueDates[0]
            const srcDay = this.repository.getDay(onlyDate)
            const seen = new Set()
            for (const t of targets) {
              const { item } = srcDay.resolveTarget(t)
              if (!seen.has(item.id)) {
                seen.add(item.id)
                candidateEntries.push({ fromDate: onlyDate, item })
              }
            }
          } else {
            candidateEntries = this.#resolveMultiDayRolloverTargets(allEligible, targets, dstKey)
          }
        } else {
          candidateEntries = allEligible
        }
      }

      const existingTitles = new Set(dstDay.items.map(item => item.title.toLowerCase()))
      const existingIds = new Set(dstDay.items.map(item => item.id))
      const toCarry = []
      let skippedDuplicates = 0

      for (const entry of candidateEntries) {
        const lowerTitle = entry.item.title.toLowerCase()
        if (existingIds.has(entry.item.id) || existingTitles.has(lowerTitle)) {
          skippedDuplicates += 1
          continue
        }
        existingIds.add(entry.item.id)
        existingTitles.add(lowerTitle)
        toCarry.push(entry)
      }

      const nowIso = this.nowIso()
      const created = []
      const affectedFromDates = [...new Set(toCarry.map(e => e.fromDate))].sort(compareDateKeys)

      if (toCarry.length > 0) {
        const keepId = mode === 'move'
        const clonedItems = toCarry.map((entry, idx) => entry.item.cloneForRollover({
          order: dstDay.items.length + idx,
          nowIso,
          keepId,
          originDateKey: entry.item.originDateKey ?? entry.fromDate,
          originTaskId: keepId ? entry.item.originTaskId : (entry.item.originTaskId ?? entry.item.id),
        }))

        // 1. Persist destination FIRST with a single revision bump (crash-safe!).
        const appended = dstDay.appendItems(clonedItems, nowIso)
        const savedDst = await this.repository.saveDay(dstDay)
        for (const item of appended) {
          created.push(item.toRecord())
        }

        // 2. THEN update/delete each affected source day.
        const idsBySourceDate = new Map()
        for (const entry of toCarry) {
          if (!idsBySourceDate.has(entry.fromDate)) idsBySourceDate.set(entry.fromDate, [])
          idsBySourceDate.get(entry.fromDate).push(entry.item.id)
        }

        for (const srcDate of affectedFromDates) {
          const srcDay = this.repository.getDay(srcDate)
          const srcIds = idsBySourceDate.get(srcDate)
          if (mode === 'move') {
            srcDay.removeItems(srcIds, nowIso)
            const { saved: savedSrc, deleted: srcDeleted } = await this.#persistOrDeleteDay(srcDay)
            this.#emitDayUpdated(srcDate, savedSrc, srcDeleted, 'rollover-out')
          } else {
            const marked = srcDay.markCarriedTo(srcIds, dstKey, nowIso)
            if (marked.length > 0) {
              const savedSrc = await this.repository.saveDay(srcDay)
              this.#emitDayUpdated(srcDate, savedSrc, false, 'rollover-copy')
            }
          }
        }

        this.#emitDayUpdated(dstKey, savedDst, false, 'rollover-in')
      }

      return {
        fromDate: affectedFromDates.length > 0 ? affectedFromDates[affectedFromDates.length - 1] : primaryFromDate,
        fromDates: affectedFromDates,
        toDate: dstKey,
        mode,
        rolledOver: created,
        skippedDuplicates,
        day: this.getDay(dstKey),
      }
    })
  }

  getSettings() {
    return this.repository.getSettings()
  }

  async updateSettings(patch) {
    return this.#enqueue(async () => {
      const current = this.repository.getSettings()
      const saved = await this.repository.saveSettings({ ...current, ...(patch ?? {}) })
      this.eventBus.emit('settings.updated', { settings: saved })
      return saved
    })
  }

  notifyClipboardCopied(meta) {
    this.eventBus.emit('clipboard.copied', meta)
  }
}
