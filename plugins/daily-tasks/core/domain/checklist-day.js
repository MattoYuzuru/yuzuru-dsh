/**
 * ChecklistDay aggregate root.
 *
 * Owns one calendar day's ordered list of TaskItems, monotonic revision counter,
 * 1-based `#1..#N` indexing, and smart target resolution (UUID, `#N`, or substring).
 */

import { assertDateKey } from './date-key.js'
import {
  AmbiguousTargetError,
  RevisionConflictError,
  TaskNotFoundError,
  ValidationError,
} from './errors.js'
import { TaskItem, normalizeStatus } from './task-item.js'

const HASH_INDEX_RE = /^#?(\d+)$/

export class ChecklistDay {
  /**
   * @param {{ dateKey: string, revision: number, updatedAt: string, items: TaskItem[] }} props
   */
  constructor({ dateKey, revision, updatedAt, items }) {
    this.dateKey = assertDateKey(dateKey)
    this.revision = Number.isInteger(revision) && revision >= 0 ? revision : 0
    this.updatedAt = typeof updatedAt === 'string' ? updatedAt : new Date().toISOString()
    this.items = [...items].sort((a, b) => a.order - b.order)
    this.#reindex()
  }

  static empty(dateKey, nowIso = new Date().toISOString()) {
    return new ChecklistDay({
      dateKey,
      revision: 0,
      updatedAt: nowIso,
      items: [],
    })
  }

  static fromRecord(record) {
    if (!record || typeof record !== 'object') {
      throw new ValidationError('Invalid ChecklistDay record')
    }
    const items = Array.isArray(record.items) ? record.items.map(item => TaskItem.fromRecord(item)) : []
    return new ChecklistDay({
      dateKey: record.dateKey,
      revision: record.revision ?? 0,
      updatedAt: record.updatedAt ?? new Date().toISOString(),
      items,
    })
  }

  #reindex() {
    for (let i = 0; i < this.items.length; i += 1) {
      this.items[i].order = i
    }
  }

  #touch(nowIso) {
    this.revision += 1
    this.updatedAt = nowIso
  }

  /**
   * Enforce optimistic concurrency check when caller supplies `expectedRevision`.
   * @param {number | undefined | null} expectedRevision
   */
  assertRevision(expectedRevision) {
    if (expectedRevision === undefined || expectedRevision === null) return
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw new ValidationError('expectedRevision must be a non-negative integer', { expectedRevision })
    }
    if (expectedRevision !== this.revision) {
      throw new RevisionConflictError(this.dateKey, expectedRevision, this.revision)
    }
  }

  get isEmpty() {
    return this.items.length === 0
  }

  counts() {
    let done = 0
    let highPriorityOpen = 0
    for (const item of this.items) {
      if (item.isDone) done += 1
      else if (item.priority === 'high') highPriorityOpen += 1
    }
    return {
      total: this.items.length,
      open: this.items.length - done,
      done,
      highPriorityOpen,
    }
  }

  summary() {
    const c = this.counts()
    return {
      dateKey: this.dateKey,
      revision: this.revision,
      updatedAt: this.updatedAt,
      total: c.total,
      open: c.open,
      done: c.done,
      highPriorityOpen: c.highPriorityOpen,
    }
  }

  /**
   * Resolve a task by UUID, 1-based `#N` index, or unambiguous case-insensitive title substring.
   * @param {string | number} target
   * @returns {{ item: TaskItem, index: number }}
   */
  resolveTarget(target) {
    if (target === undefined || target === null) {
      throw new ValidationError('Task target is required')
    }

    // 1. Exact ID match first (always authoritative)
    const rawStr = String(target).trim()
    if (!rawStr) {
      throw new ValidationError('Task target must not be empty')
    }
    for (let i = 0; i < this.items.length; i += 1) {
      if (this.items[i].id === rawStr) {
        return { item: this.items[i], index: i + 1 }
      }
    }

    // 2. Numeric 1-based index (e.g. 2, "2", "#2").
    // If a string numeric token (like "404" or "2026") is out of index bounds,
    // fall through to exact/substring title matching so numeric task titles work.
    const numMatch = HASH_INDEX_RE.exec(rawStr)
    if (numMatch) {
      const idx = Number.parseInt(numMatch[1], 10)
      if (idx >= 1 && idx <= this.items.length) {
        return { item: this.items[idx - 1], index: idx }
      }
      if (typeof target === 'number') {
        throw new TaskNotFoundError(target, this.dateKey)
      }
    }

    // 3. Exact case-insensitive title match, then substring match
    const needle = rawStr.toLowerCase()
    const exactMatches = []
    const partialMatches = []
    for (let i = 0; i < this.items.length; i += 1) {
      const lowered = this.items[i].title.toLowerCase()
      if (lowered === needle) exactMatches.push({ item: this.items[i], index: i + 1 })
      else if (lowered.includes(needle)) partialMatches.push({ item: this.items[i], index: i + 1 })
    }

    if (exactMatches.length === 1) return exactMatches[0]
    if (exactMatches.length > 1) {
      throw new AmbiguousTargetError(target, this.dateKey, exactMatches.map(m => ({
        id: m.item.id,
        index: m.index,
        title: m.item.title,
      })))
    }
    if (partialMatches.length === 1) return partialMatches[0]
    if (partialMatches.length > 1) {
      throw new AmbiguousTargetError(target, this.dateKey, partialMatches.map(m => ({
        id: m.item.id,
        index: m.index,
        title: m.item.title,
      })))
    }

    throw new TaskNotFoundError(target, this.dateKey)
  }

  /**
   * Add 1..N tasks atomically.
   * @param {Array<object | string>} inputs
   * @param {{ nowIso?: string, defaultSource?: 'user' | 'agent', linkedSessionId?: string | null, linkedWorkspace?: string | null, parseQuick?: boolean }} [options]
   * @returns {TaskItem[]}
   */
  addItems(inputs, options = {}) {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new ValidationError('At least one task item is required')
    }
    if (inputs.length > 100) {
      throw new ValidationError('Cannot add more than 100 tasks in a single batch')
    }
    const nowIso = options.nowIso ?? new Date().toISOString()
    const created = []
    for (const raw of inputs) {
      const item = TaskItem.create(raw, {
        ...options,
        order: this.items.length + created.length,
        nowIso,
      })
      created.push(item)
    }
    this.items.push(...created)
    this.#reindex()
    this.#touch(nowIso)
    return created
  }

  /**
   * Append pre-constructed TaskItems atomically with a single revision bump.
   * Skips any duplicate IDs already present on the day.
   * @param {TaskItem[]} taskItems
   * @param {string} [nowIso]
   * @returns {TaskItem[]}
   */
  appendItems(taskItems, nowIso = new Date().toISOString()) {
    if (!Array.isArray(taskItems) || taskItems.length === 0) return []
    const existingIds = new Set(this.items.map(item => item.id))
    const appended = []
    for (const item of taskItems) {
      if (existingIds.has(item.id)) continue
      existingIds.add(item.id)
      this.items.push(item)
      appended.push(item)
    }
    if (appended.length > 0) {
      this.#reindex()
      this.#touch(nowIso)
    }
    return appended
  }

  /**
   * Mark specified source items as carried over to `targetDateKey` (used for explicit `copy` rollover).
   * Bumps revision once if any item changed.
   * @param {string[]} itemIds
   * @param {string} targetDateKey
   * @param {string} [nowIso]
   * @returns {TaskItem[]}
   */
  markCarriedTo(itemIds, targetDateKey, nowIso = new Date().toISOString()) {
    const dest = assertDateKey(targetDateKey)
    const idSet = new Set(itemIds)
    const marked = []
    for (const item of this.items) {
      if (!idSet.has(item.id)) continue
      if (item.carriedToDate !== dest) {
        item.carriedToDate = dest
        item.updatedAt = nowIso
        marked.push(item)
      }
    }
    if (marked.length > 0) {
      this.#touch(nowIso)
    }
    return marked
  }

  /**
   * Restore a previously deleted task (e.g. Undo).
   * @param {object} record
   * @param {number | null} [insertOrder]
   * @param {string} [nowIso]
   * @returns {TaskItem}
   */
  restoreItem(record, insertOrder = null, nowIso = new Date().toISOString()) {
    const restored = TaskItem.fromRecord({ ...record, updatedAt: nowIso })
    if (this.items.some(existing => existing.id === restored.id)) {
      return this.items.find(existing => existing.id === restored.id)
    }
    const idx = Number.isInteger(insertOrder) && insertOrder >= 0 && insertOrder <= this.items.length
      ? insertOrder
      : Math.min(restored.order, this.items.length)
    this.items.splice(idx, 0, restored)
    this.#reindex()
    this.#touch(nowIso)
    return restored
  }

  /**
   * Set status on 1..N resolved targets.
   * @param {Array<string | number>} targets
   * @param {'open' | 'done'} status
   * @param {string} [nowIso]
   * @returns {{ changed: TaskItem[], unchanged: TaskItem[] }}
   */
  setStatuses(targets, status, nowIso = new Date().toISOString()) {
    if (!Array.isArray(targets) || targets.length === 0) {
      throw new ValidationError('At least one target is required')
    }
    const normalizedStatus = normalizeStatus(status)
    // Resolve all targets first so partial mutations never occur on invalid/ambiguous targets.
    const resolved = []
    const seenIds = new Set()
    for (const target of targets) {
      const { item } = this.resolveTarget(target)
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id)
        resolved.push(item)
      }
    }
    const changed = []
    const unchanged = []
    for (const item of resolved) {
      if (item.setStatus(normalizedStatus, nowIso)) changed.push(item)
      else unchanged.push(item)
    }
    if (changed.length > 0) {
      this.#touch(nowIso)
    }
    return { changed, unchanged }
  }

  /**
   * Toggle status of a single target.
   * @param {string | number} target
   * @param {string} [nowIso]
   * @returns {TaskItem}
   */
  toggleItem(target, nowIso = new Date().toISOString()) {
    const { item } = this.resolveTarget(target)
    item.toggle(nowIso)
    this.#touch(nowIso)
    return item
  }

  /**
   * Edit fields on a single target.
   * @param {string | number} target
   * @param {object} patch
   * @param {string} [nowIso]
   * @returns {TaskItem}
   */
  editItem(target, patch, nowIso = new Date().toISOString()) {
    const { item } = this.resolveTarget(target)
    item.update(patch, nowIso)
    this.#touch(nowIso)
    return item
  }

  /**
   * Remove 1..N targets atomically and return removed items (for Undo).
   * @param {Array<string | number>} targets
   * @param {string} [nowIso]
   * @returns {TaskItem[]}
   */
  removeItems(targets, nowIso = new Date().toISOString()) {
    if (!Array.isArray(targets) || targets.length === 0) {
      throw new ValidationError('At least one target is required to delete')
    }
    const toRemoveIds = new Set()
    for (const target of targets) {
      const { item } = this.resolveTarget(target)
      toRemoveIds.add(item.id)
    }
    const removed = []
    const kept = []
    for (const item of this.items) {
      if (toRemoveIds.has(item.id)) removed.push(item)
      else kept.push(item)
    }
    this.items = kept
    this.#reindex()
    this.#touch(nowIso)
    return removed
  }

  /**
   * Reorder tasks by ordered target list (any unlisted items stay at the end in relative order).
   * @param {Array<string | number>} orderedTargets
   * @param {string} [nowIso]
   * @returns {TaskItem[]}
   */
  reorder(orderedTargets, nowIso = new Date().toISOString()) {
    if (!Array.isArray(orderedTargets) || orderedTargets.length === 0) {
      throw new ValidationError('orderedTargets must be a non-empty array')
    }
    const nextOrder = []
    const seen = new Set()
    for (const target of orderedTargets) {
      const { item } = this.resolveTarget(target)
      if (!seen.has(item.id)) {
        seen.add(item.id)
        nextOrder.push(item)
      }
    }
    for (const item of this.items) {
      if (!seen.has(item.id)) nextOrder.push(item)
    }
    this.items = nextOrder
    this.#reindex()
    this.#touch(nowIso)
    return [...this.items]
  }

  /**
   * Pure storage record representation.
   */
  toRecord() {
    return {
      schemaVersion: 1,
      dateKey: this.dateKey,
      revision: this.revision,
      updatedAt: this.updatedAt,
      items: this.items.map(item => item.toRecord()),
    }
  }

  /**
   * View DTO with 1-based `#1..#N` indices and summary counts.
   */
  toView() {
    return {
      dateKey: this.dateKey,
      revision: this.revision,
      updatedAt: this.updatedAt,
      counts: this.counts(),
      items: this.items.map((item, idx) => ({
        index: idx + 1,
        ...item.toRecord(),
      })),
    }
  }
}
