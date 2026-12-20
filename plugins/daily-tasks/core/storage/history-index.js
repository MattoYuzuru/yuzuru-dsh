/**
 * Lazy, incrementally-maintained in-memory day-summary and tag index.
 *
 * Eliminates O(N) full-history `ChecklistDay`/`TaskItem` deserializations on
 * `GET /api/daily-tasks/days` and `listTags()`:
 *  - Startup cost: 0ms (`built` stays false until first summary/stats/tag query)
 *  - `getHistoryStats()`: O(1)
 *  - `listDaySummaries({ from, to })`: O(log N + K) binary-search range slice, 0 `getDay()` calls
 *  - `listTags()`: O(1) cached sorted array (invalidated only when tag counts change)
 *  - Mutation cost (`upsert` / `remove`): O(tasks_in_single_day), invoked ONLY after durable write settles
 */

import { compareDateKeys } from '../domain/date-key.js'

function summarizeRawRecord(dateKey, record) {
  const items = Array.isArray(record?.items) ? record.items : []
  let done = 0
  let highPriorityOpen = 0
  let tagCounts = null

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (item?.status === 'done') {
      done += 1
    } else if (item?.priority === 'high') {
      highPriorityOpen += 1
    }
    const tags = item?.tags
    if (Array.isArray(tags) && tags.length > 0) {
      if (!tagCounts) tagCounts = new Map()
      for (let j = 0; j < tags.length; j += 1) {
        const tag = tags[j]
        if (typeof tag === 'string' && tag) {
          tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
        }
      }
    }
  }

  return {
    isEmpty: items.length === 0,
    summary: {
      dateKey,
      revision: Number.isInteger(record?.revision) && record.revision >= 0 ? record.revision : 0,
      updatedAt: typeof record?.updatedAt === 'string' ? record.updatedAt : '',
      total: items.length,
      open: items.length - done,
      done,
      highPriorityOpen,
    },
    tagCounts,
  }
}

/**
 * Lower bound binary search: first index `i` where `arr[i] >= target`.
 * @param {string[]} arr
 * @param {string} target
 */
function lowerBound(arr, target) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Upper bound binary search: first index `i` where `arr[i] > target`.
 * @param {string[]} arr
 * @param {string} target
 */
function upperBound(arr, target) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] <= target) lo = mid + 1
    else hi = mid
  }
  return lo
}

export class HistoryIndex {
  /**
   * @param {() => Iterable<[string, object]>} iterRawRecords
   */
  constructor(iterRawRecords) {
    this.iterRawRecords = iterRawRecords
    this.built = false
    this.summaryByDate = new Map()
    this.emptySummaryByDate = new Map()
    this.sortedNonEmptyKeys = []
    this.nonEmptyKeysDirty = false
    this.tagCountsByDate = new Map()
    this.tagTotals = new Map()
    this.tagsCache = null
  }

  invalidate() {
    this.built = false
    this.summaryByDate.clear()
    this.emptySummaryByDate.clear()
    this.sortedNonEmptyKeys = []
    this.nonEmptyKeysDirty = false
    this.tagCountsByDate.clear()
    this.tagTotals.clear()
    this.tagsCache = null
  }

  #ensureBuilt() {
    if (this.built) return
    this.summaryByDate.clear()
    this.emptySummaryByDate.clear()
    this.tagCountsByDate.clear()
    this.tagTotals.clear()
    this.tagsCache = null

    const keys = []
    for (const [dateKey, record] of this.iterRawRecords()) {
      const { isEmpty, summary, tagCounts } = summarizeRawRecord(dateKey, record)
      if (isEmpty) {
        this.emptySummaryByDate.set(dateKey, summary)
      } else {
        this.summaryByDate.set(dateKey, summary)
        keys.push(dateKey)
      }
      if (tagCounts && tagCounts.size > 0) {
        this.tagCountsByDate.set(dateKey, tagCounts)
        for (const [tag, count] of tagCounts.entries()) {
          this.tagTotals.set(tag, (this.tagTotals.get(tag) ?? 0) + count)
        }
      }
    }

    keys.sort(compareDateKeys)
    this.sortedNonEmptyKeys = keys
    this.nonEmptyKeysDirty = false
    this.built = true
  }

  #ensureSortedKeys() {
    if (!this.nonEmptyKeysDirty) return
    this.sortedNonEmptyKeys = [...this.summaryByDate.keys()].sort(compareDateKeys)
    this.nonEmptyKeysDirty = false
  }

  #applyTagDelta(dateKey, nextTagCounts) {
    const prev = this.tagCountsByDate.get(dateKey)
    let changed = false

    if (prev) {
      for (const [tag, count] of prev.entries()) {
        const nextTotal = (this.tagTotals.get(tag) ?? 0) - count
        if (nextTotal <= 0) this.tagTotals.delete(tag)
        else this.tagTotals.set(tag, nextTotal)
        changed = true
      }
      this.tagCountsByDate.delete(dateKey)
    }

    if (nextTagCounts && nextTagCounts.size > 0) {
      this.tagCountsByDate.set(dateKey, nextTagCounts)
      for (const [tag, count] of nextTagCounts.entries()) {
        this.tagTotals.set(tag, (this.tagTotals.get(tag) ?? 0) + count)
        changed = true
      }
    }

    if (changed) {
      this.tagsCache = null
    }
  }

  /**
   * Incrementally update index after a durable `put` resolves.
   * No-op if the index has not been lazily built yet.
   * @param {string} dateKey
   * @param {object} record
   */
  upsert(dateKey, record) {
    if (!this.built) return
    const { isEmpty, summary, tagCounts } = summarizeRawRecord(dateKey, record)
    const wasNonEmpty = this.summaryByDate.has(dateKey)

    if (isEmpty) {
      if (wasNonEmpty) {
        this.summaryByDate.delete(dateKey)
        this.nonEmptyKeysDirty = true
      }
      this.emptySummaryByDate.set(dateKey, summary)
    } else {
      this.emptySummaryByDate.delete(dateKey)
      this.summaryByDate.set(dateKey, summary)
      if (!wasNonEmpty) {
        if (!this.nonEmptyKeysDirty) {
          const idx = lowerBound(this.sortedNonEmptyKeys, dateKey)
          this.sortedNonEmptyKeys.splice(idx, 0, dateKey)
        }
      }
    }

    this.#applyTagDelta(dateKey, tagCounts)
  }

  /**
   * Incrementally update index after a durable `delete` resolves.
   * No-op if the index has not been lazily built yet.
   * @param {string} dateKey
   */
  remove(dateKey) {
    if (!this.built) return
    this.emptySummaryByDate.delete(dateKey)
    if (this.summaryByDate.delete(dateKey)) {
      if (!this.nonEmptyKeysDirty) {
        const idx = lowerBound(this.sortedNonEmptyKeys, dateKey)
        if (this.sortedNonEmptyKeys[idx] === dateKey) {
          this.sortedNonEmptyKeys.splice(idx, 1)
        } else {
          this.nonEmptyKeysDirty = true
        }
      }
    }
    this.#applyTagDelta(dateKey, null)
  }

  /**
   * O(1) global history statistics across all non-empty days.
   */
  getHistoryStats() {
    this.#ensureBuilt()
    this.#ensureSortedKeys()
    const totalDays = this.sortedNonEmptyKeys.length
    return {
      totalDays,
      oldestDateKey: totalDays > 0 ? this.sortedNonEmptyKeys[0] : null,
      newestDateKey: totalDays > 0 ? this.sortedNonEmptyKeys[totalDays - 1] : null,
    }
  }

  /**
   * O(log N + K) range query for day summaries. Returns shallow copies.
   * @param {{ from?: string, to?: string, order?: 'asc' | 'desc', includeEmpty?: boolean }} [options]
   */
  listDaySummaries(options = {}) {
    this.#ensureBuilt()
    this.#ensureSortedKeys()

    const { from, to, order, includeEmpty } = options
    const out = []

    if (includeEmpty === true && this.emptySummaryByDate.size > 0) {
      const combinedKeys = [...this.sortedNonEmptyKeys, ...this.emptySummaryByDate.keys()].sort(compareDateKeys)
      const start = from ? lowerBound(combinedKeys, from) : 0
      const end = to ? upperBound(combinedKeys, to) : combinedKeys.length
      if (order === 'desc') {
        for (let i = end - 1; i >= start; i -= 1) {
          const key = combinedKeys[i]
          const entry = this.summaryByDate.get(key) ?? this.emptySummaryByDate.get(key)
          if (entry) out.push({ ...entry })
        }
      } else {
        for (let i = start; i < end; i += 1) {
          const key = combinedKeys[i]
          const entry = this.summaryByDate.get(key) ?? this.emptySummaryByDate.get(key)
          if (entry) out.push({ ...entry })
        }
      }
      return out
    }

    const keys = this.sortedNonEmptyKeys
    const start = from ? lowerBound(keys, from) : 0
    const end = to ? upperBound(keys, to) : keys.length

    if (order === 'desc') {
      for (let i = end - 1; i >= start; i -= 1) {
        const entry = this.summaryByDate.get(keys[i])
        if (entry) out.push({ ...entry })
      }
    } else {
      for (let i = start; i < end; i += 1) {
        const entry = this.summaryByDate.get(keys[i])
        if (entry) out.push({ ...entry })
      }
    }
    return out
  }

  /**
   * O(1) cached tag frequency list sorted by descending count then alphabetically.
   * Always returns shallow copies so callers cannot mutate internal state.
   */
  listTags() {
    this.#ensureBuilt()
    if (!this.tagsCache) {
      this.tagsCache = [...this.tagTotals.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .map(([tag, count]) => ({ tag, count }))
    }
    return this.tagsCache.map(entry => ({ ...entry }))
  }

  /**
   * List persisted empty-day keys (tombstones).
   * @returns {string[]}
   */
  listEmptyDayKeys() {
    this.#ensureBuilt()
    return [...this.emptySummaryByDate.keys()].sort(compareDateKeys)
  }
}
