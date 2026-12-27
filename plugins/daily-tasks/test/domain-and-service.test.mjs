import test from 'node:test'
import assert from 'node:assert/strict'

import {
  assertDateKey,
  compareDateKeys,
  diffDays,
  isValidDateKey,
  monthBounds,
  resolveDateInput,
  shiftDateKey,
  todayDateKey,
} from '../core/domain/date-key.js'
import {
  AmbiguousTargetError,
  RevisionConflictError,
  TaskNotFoundError,
  ValidationError,
} from '../core/domain/errors.js'
import { TaskItem, parseQuickAddLine } from '../core/domain/task-item.js'
import { ChecklistDay } from '../core/domain/checklist-day.js'
import { InMemoryChecklistRepository } from '../core/storage/repository.js'
import { DomainChecklistRepository } from '../core/storage/domain-repository.js'
import { ChecklistService } from '../core/service/checklist-service.js'

test('date-key utilities handle local dates, leap years, shifts, aliases, and month bounds', () => {
  const fixedNow = new Date(2026, 11, 6, 10, 15, 0) // 2026-12-06 local
  assert.equal(todayDateKey(fixedNow), '2026-12-06')
  assert.equal(assertDateKey('2026-12-06'), '2026-12-06')
  assert.equal(isValidDateKey('2026-02-29'), false)
  assert.equal(isValidDateKey('2028-02-29'), true)
  assert.throws(() => assertDateKey('2026-02-30'), ValidationError)
  assert.throws(() => assertDateKey('not-a-date'), ValidationError)

  assert.equal(shiftDateKey('2026-12-06', -1), '2026-12-05')
  assert.equal(shiftDateKey('2026-12-06', 30), '2027-01-05')
  assert.equal(shiftDateKey('2026-03-01', -1), '2026-02-28')

  assert.equal(resolveDateInput(undefined, fixedNow), '2026-12-06')
  assert.equal(resolveDateInput('today', fixedNow), '2026-12-06')
  assert.equal(resolveDateInput('сегодня', fixedNow), '2026-12-06')
  assert.equal(resolveDateInput('yesterday', fixedNow), '2026-12-05')
  assert.equal(resolveDateInput('вчера', fixedNow), '2026-12-05')
  assert.equal(resolveDateInput('tomorrow', fixedNow), '2026-12-07')
  assert.equal(resolveDateInput('завтра', fixedNow), '2026-12-07')
  assert.equal(resolveDateInput('-30d', fixedNow), '2026-11-06')
  assert.equal(resolveDateInput('+10d', fixedNow), '2026-12-16')
  assert.equal(resolveDateInput('2026-10-15', fixedNow), '2026-10-15')

  assert.deepEqual(monthBounds('2026-02'), {
    monthKey: '2026-02',
    daysInMonth: 28,
    from: '2026-02-01',
    to: '2026-02-28',
  })
  assert.deepEqual(monthBounds('2028-02'), {
    monthKey: '2028-02',
    daysInMonth: 29,
    from: '2028-02-01',
    to: '2028-02-29',
  })
  assert.equal(compareDateKeys('2026-11-01', '2026-12-06'), -1)
  assert.equal(diffDays('2026-11-06', '2026-12-06'), 30)
})

test('TaskItem quick-add parser extracts status, tags, schedule, duration, and priority; minimal lineage serialization', () => {
  const parsed = parseQuickAddLine('- [ ] Prepare release notes #work #Backend @9:30 1.5h !high')
  assert.equal(parsed.title, 'Prepare release notes')
  assert.equal(parsed.status, 'open')
  assert.equal(parsed.priority, 'high')
  assert.deepEqual(parsed.tags, ['work', 'backend'])
  assert.deepEqual(parsed.schedule, { startTime: '09:30', durationMin: 90, allDay: false })

  const doneParsed = parseQuickAddLine('- [x] ~~Ship hotfix~~ #ops')
  assert.equal(doneParsed.title, 'Ship hotfix')
  assert.equal(doneParsed.status, 'done')
  assert.deepEqual(doneParsed.tags, ['ops'])

  const item = TaskItem.create('Review PR #42', { nowIso: '2026-12-06T07:00:00.000Z', parseQuick: true })
  assert.equal(item.title, 'Review PR #42')
  assert.deepEqual(item.tags, [])
  assert.equal(item.isDone, false)

  // Unset lineage fields are omitted from toRecord() for clean v1 compatibility
  const rec = item.toRecord()
  assert.equal('originTaskId' in rec, false)
  assert.equal('originDateKey' in rec, false)
  assert.equal('carriedToDate' in rec, false)

  assert.equal(item.markDone('2026-12-06T08:00:00.000Z'), true)
  assert.equal(item.completedAt, '2026-12-06T08:00:00.000Z')
  assert.equal(item.markDone('2026-12-06T09:00:00.000Z'), false) // idempotent
  assert.equal(item.markOpen('2026-12-06T10:00:00.000Z'), true)
  assert.equal(item.completedAt, null)
})

test('ChecklistDay target resolution handles UUID, #N, numeric task titles ("404", "2026"), optimistic concurrency, undo, and batch append', () => {
  const day = ChecklistDay.empty('2026-12-06', '2026-12-06T06:00:00.000Z')
  const [t1, t2, t3, t4, t5] = day.addItems(
    [
      { title: 'Review auth PR', priority: 'high' },
      { title: 'Review billing PR' },
      { title: 'Write release notes' },
      { title: 'Fix 404 landing page' },
      { title: '2026 roadmap' },
    ],
    { nowIso: '2026-12-06T06:01:00.000Z' },
  )

  assert.equal(day.revision, 1)
  assert.throws(() => day.assertRevision(0), RevisionConflictError)
  day.assertRevision(1)

  // Resolution by UUID, #N, integer, unique substring, and numeric string titles out of index bounds
  assert.equal(day.resolveTarget(t2.id).item.id, t2.id)
  assert.equal(day.resolveTarget('#1').item.id, t1.id)
  assert.equal(day.resolveTarget(3).item.id, t3.id)
  assert.equal(day.resolveTarget('release notes').item.id, t3.id)
  assert.equal(day.resolveTarget('404').item.id, t4.id)
  assert.equal(day.resolveTarget('2026').item.id, t5.id)

  // Numeric integer out of bounds and non-matching #99 still throw TaskNotFoundError
  assert.throws(() => day.resolveTarget(99), TaskNotFoundError)
  assert.throws(() => day.resolveTarget('#99'), TaskNotFoundError)
  assert.throws(() => day.resolveTarget('Review'), AmbiguousTargetError)

  // Delete + restore at original index
  const [removed] = day.removeItems(['#2'], '2026-12-06T06:02:00.000Z')
  assert.equal(removed.id, t2.id)
  assert.equal(day.items.length, 4)
  day.restoreItem(removed.toRecord(), 1, '2026-12-06T06:03:00.000Z')
  assert.deepEqual(day.items.map(i => i.id), [t1.id, t2.id, t3.id, t4.id, t5.id])

  // Reorder
  day.reorder([t3.id, t1.id], '2026-12-06T06:04:00.000Z')
  assert.deepEqual(day.items.slice(0, 2).map(i => i.id), [t3.id, t1.id])

  // Batch appendItems bumps revision exactly once
  const revBefore = day.revision
  day.appendItems([
    TaskItem.create({ title: 'Batch A' }, { nowIso: '2026-12-06T06:05:00.000Z' }),
    TaskItem.create({ title: 'Batch B' }, { nowIso: '2026-12-06T06:05:00.000Z' }),
  ], '2026-12-06T06:05:00.000Z')
  assert.equal(day.revision, revBefore + 1)
  assert.equal(day.items.length, 7)
})

test('ChecklistService supports multi-month history, O(1) index, rollover (move & copy), dismissal, and tombstone cleanup', async () => {
  const fixedNow = new Date(2026, 11, 6, 10, 0, 0) // 2026-12-06
  const repo = new InMemoryChecklistRepository()
  const service = new ChecklistService(repo, { clock: () => fixedNow })

  await service.addTasks({
    date: '2026-10-15',
    items: [
      { title: 'Audit Q4 metrics', tags: ['analytics'], workspace: 'data-platform', status: 'done' },
      { title: 'Prepare tax documents', tags: ['finance'], priority: 'high' },
    ],
  })
  await service.addTasks({
    date: '2026-11-05',
    items: [
      { title: 'Migrate auth tokens', tags: ['backend'], workspace: 'deepseek-harness' },
      { title: 'Sync with design team', tags: ['meetings'], status: 'done' },
    ],
  })
  await service.addTasks({
    date: '2026-12-05',
    items: [
      { title: 'Finish daily-tasks plugin', tags: ['harness'], priority: 'high' },
      { title: 'Buy coffee beans', status: 'done' },
    ],
  })

  // Returning to tasks from >1 month ago via listDays (month filter + pagination)
  const allDays = service.listDays({ order: 'desc', limit: 2 })
  assert.equal(allDays.totalDays, 3)
  assert.equal(allDays.oldestDateKey, '2026-10-15')
  assert.equal(allDays.newestDateKey, '2026-12-05')
  assert.deepEqual(allDays.days.map(d => d.dateKey), ['2026-12-05', '2026-11-05'])
  assert.equal(allDays.nextCursor, '2026-11-05')

  const page2 = service.listDays({ order: 'desc', cursor: allDays.nextCursor, limit: 2 })
  assert.deepEqual(page2.days.map(d => d.dateKey), ['2026-10-15'])
  assert.equal(page2.nextCursor, null)

  const octDays = service.listDays({ month: '2026-10' })
  assert.equal(octDays.days.length, 1)
  assert.equal(octDays.days[0].dateKey, '2026-10-15')
  assert.equal(octDays.days[0].open, 1)
  assert.equal(octDays.days[0].done, 1)

  // Cross-history full-text search
  const searchTax = service.searchTasks({ query: 'tax' })
  assert.equal(searchTax.total, 1)
  assert.equal(searchTax.items[0].dateKey, '2026-10-15')

  // moveTasks requires explicit toDate
  await assert.rejects(
    () => service.moveTasks({ fromDate: '2026-10-15', targets: [searchTax.items[0].item.id] }),
    ValidationError,
  )

  // Revive a 2-month-old open task onto today via copyOnly
  const revived = await service.moveTasks({
    fromDate: '2026-10-15',
    toDate: 'today',
    targets: [searchTax.items[0].item.id],
    copyOnly: true,
  })
  assert.equal(revived.toDate, '2026-12-06')
  assert.equal(revived.targetDay.items.length, 1)
  assert.equal(revived.targetDay.items[0].originDateKey, '2026-10-15')
  assert.equal(revived.sourceDay.items.length, 2)

  // Morning rollover candidate detects yesterday's open task
  const todayView = service.getDay('today')
  assert.equal(todayView.rolloverCandidate.fromDate, '2026-12-05')
  assert.deepEqual(todayView.rolloverCandidate.fromDates, ['2026-12-05'])
  assert.equal(todayView.rolloverCandidate.count, 1)
  assert.deepEqual(todayView.rolloverCandidate.titles, ['Finish daily-tasks plugin'])
  assert.ok(todayView.rolloverCandidate.fingerprint)

  // Dismissing hides the banner, adding a new open task on a past day re-shows it
  const dismissed = await service.dismissRollover({ date: 'today' })
  assert.equal(dismissed.dismissed, true)
  assert.equal(service.getDay('today').rolloverCandidate, null)

  await service.addTasks({ date: '2026-12-04', items: [{ title: 'Extra overdue task' }] })
  const reopenedCandidate = service.getDay('today').rolloverCandidate
  assert.equal(reopenedCandidate.count, 2)
  assert.deepEqual(reopenedCandidate.fromDates, ['2026-12-04', '2026-12-05'])

  // Default rollover (`mode: 'move'`) moves across BOTH days, bumps dst revision ONCE, preserves UUIDs,
  // and deletes emptied source day `2026-12-04` (no tombstone left behind!).
  const dstRevBefore = service.getDay('today').revision
  const origId = service.getDay('2026-12-04').items[0].id
  const rolled = await service.rollover()
  assert.equal(rolled.mode, 'move')
  assert.deepEqual(rolled.fromDates, ['2026-12-04', '2026-12-05'])
  assert.equal(rolled.rolledOver.length, 2)
  assert.equal(rolled.day.revision, dstRevBefore + 1)
  assert.ok(rolled.day.items.some(i => i.id === origId && i.originDateKey === '2026-12-04'))
  assert.equal(repo.hasDay('2026-12-04'), false, 'Emptied source day must be deleted, not left as tombstone')
  assert.equal(service.getDay('2026-12-05').items.length, 1, 'Completed task stays on 2026-12-05')
  assert.equal(service.getDay('today').rolloverCandidate, null)
})

test('Multi-day rollover suppresses legacy completed ghosts, preserves same-day recurring open tasks, and handles copy-mode carriedToDate', async () => {
  const fixedNow = new Date(2026, 11, 12, 10, 0, 0) // 2026-12-12
  const repo = new InMemoryChecklistRepository()
  const service = new ChecklistService(repo, { clock: () => fixedNow })

  // Day 1 (Dec 6): has a task later completed on Dec 7, plus a duplicate still open on Dec 7
  await service.addTasks({
    date: '2026-12-06',
    items: [
      { title: 'Legacy completed on Dec 7', status: 'open' },
      { title: 'Still open both days', status: 'open' },
      { title: 'Unique Dec 6 open', status: 'open' },
    ],
  })
  // Day 2 (Dec 7): completes the first task, keeps second open, AND has a same-day recurring done+open pair!
  await service.addTasks({
    date: '2026-12-07',
    items: [
      { title: 'Legacy completed on Dec 7', status: 'done' },
      { title: 'Still open both days', status: 'open' },
      { title: 'Drink water', status: 'done' },
      { title: 'Drink water', status: 'open' },
    ],
  })

  const cand = service.getDay('today').rolloverCandidate
  assert.deepEqual(cand.fromDates, ['2026-12-06', '2026-12-07'])
  assert.equal(cand.count, 3)
  assert.deepEqual(cand.titles, ['Unique Dec 6 open', 'Still open both days', 'Drink water'])

  // Multi-day selective targets: numeric index without fromDate must reject with ValidationError
  await assert.rejects(
    () => service.rollover({ targets: ['#1'] }),
    ValidationError,
  )

  // Explicit `mode: 'copy'` stamps `carriedToDate` so source items don't pollute open search or re-offer rollover
  const copied = await service.rollover({ fromDate: '2026-12-06', mode: 'copy', targets: ['Unique Dec 6 open'] })
  assert.equal(copied.mode, 'copy')
  assert.equal(copied.rolledOver.length, 1)
  const srcItem = service.getDay('2026-12-06').items.find(i => i.title === 'Unique Dec 6 open')
  assert.equal(srcItem.carriedToDate, '2026-12-12')

  const openSearch = service.searchTasks({ query: 'Unique Dec 6', status: 'open' })
  assert.equal(openSearch.total, 1, 'Carried copy on source day must not pollute open-task search')
  assert.equal(openSearch.items[0].dateKey, '2026-12-12')
})

test('Crash-safe 2-day moveTasks persists destination BEFORE deleting source and preserves source on write failure', async () => {
  const repo = new InMemoryChecklistRepository()
  const service = new ChecklistService(repo, { clock: () => new Date(2026, 11, 10, 10, 0, 0) })
  await service.addTasks({ date: '2026-12-09', items: [{ title: 'Important task' }] })

  const origSave = repo.saveDay.bind(repo)
  const writeLog = []
  repo.saveDay = async (day) => {
    writeLog.push(day.dateKey)
    if (day.dateKey === '2026-12-10') throw new Error('simulated disk full on dst')
    return origSave(day)
  }

  await assert.rejects(
    () => service.moveTasks({ fromDate: '2026-12-09', toDate: '2026-12-10', targets: ['#1'] }),
    /simulated disk full/,
  )
  assert.deepEqual(writeLog, ['2026-12-10'], 'Must attempt destination write BEFORE touching source')
  assert.equal(service.getDay('2026-12-09').items.length, 1, 'Source task must remain intact when destination save fails')
})

test('moveTasks emits day.updated for dstKey immediately after saveDay(dstDay) commits even if source cleanup fails', async () => {
  const repo = new InMemoryChecklistRepository()
  const service = new ChecklistService(repo, { clock: () => new Date(2026, 11, 10, 10, 0, 0) })
  await service.addTasks({ date: '2026-12-09', items: [{ title: 'Partial failure move' }] })

  const events = []
  const off = service.eventBus.subscribe((ev) => events.push(ev))
  repo.deleteDay = async () => {
    throw new Error('simulated deleteDay failure on src')
  }

  await assert.rejects(
    () => service.moveTasks({ fromDate: '2026-12-09', toDate: '2026-12-10', targets: ['#1'] }),
    /simulated deleteDay failure/,
  )
  off()

  const dstEvents = events.filter((e) => e.type === 'day.updated' && e.payload.dateKey === '2026-12-10')
  assert.equal(dstEvents.length, 1, 'dstKey day.updated must emit immediately after dst commit even if src cleanup throws')
  assert.equal(dstEvents[0].payload.reason, 'move-in')
  assert.equal(service.getDay('2026-12-10').items.length, 1)
})

test('domain-repository only catches ERR_MODULE_NOT_FOUND for optional peers and rethrows real errors', async () => {
  const { readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  const repoSrc = await readFile(join(root, 'core/storage/domain-repository.js'), 'utf8')
  assert.match(repoSrc, /ERR_MODULE_NOT_FOUND/)
  assert.doesNotMatch(repoSrc, /catch\s*\{\s*return\s*\{/, 'must not swallow arbitrary schema/defineDomain errors')
  const spec = await (await import('../core/storage/domain-repository.js')).createDailyTasksDomainSpec()
  assert.equal(spec.name, 'local_daily_tasks')
})

test('DomainChecklistRepository persists per-record days, deletes tombstones, prunes empty days, and maintains HistoryIndex', async () => {
  const backing = { days: new Map(), settings: new Map() }
  let openedSpec = null
  const mockStorageDomain = {
    async open(spec) {
      openedSpec = spec
      return {
        table(name) {
          const map = backing[name]
          const schema = spec.tables[name].valueSchema
          return {
            get: key => map.get(key),
            keys: () => map.keys(),
            // Deliberately omit `entries` to also verify W5 keys()+get() fallback!
            async put(key, value) {
              const parsed = schema.parse(value)
              map.set(key, structuredClone(parsed))
            },
            async delete(key) {
              return map.delete(key)
            },
          }
        },
        async close() {},
      }
    },
  }

  // Seed legacy tombstone + valid v1 record without lineage fields
  backing.days.set('1999-01-01', { schemaVersion: 1, dateKey: '1999-01-01', revision: 2, updatedAt: '2026-12-06T00:00:00.000Z', items: [] })

  const repo1 = await DomainChecklistRepository.open(mockStorageDomain, { defaultCopyStyle: 'unicode' })
  assert.equal(openedSpec.name, 'local_daily_tasks')
  assert.equal(openedSpec.layout, 'per-record')
  // Index stays lazy until first query
  assert.equal(repo1.index.built, false)

  const svc1 = new ChecklistService(repo1, { clock: () => new Date(2026, 11, 6, 10, 0, 0) })
  await svc1.addTasks({ date: '2026-11-01', items: [{ title: 'Historical task', tags: ['archive'] }] })
  assert.equal(repo1.index.built, false, 'Mutations before first query must keep index lazy')
  await svc1.updateSettings({ obsidianVaultPath: '/tmp/vault', completedPlacement: 'bottom' })

  // Serialized pruneEmptyDays removes legacy tombstone cleanly
  const pruned = await svc1.pruneEmptyDays()
  assert.deepEqual(pruned.pruned, ['1999-01-01'])
  assert.equal(backing.days.has('1999-01-01'), false)

  // Returned tag list is shallow-copied (caller mutation cannot corrupt index)
  const tags = svc1.listTags()
  assert.deepEqual(tags, [{ tag: 'archive', count: 1 }])
  tags[0].count = 999
  assert.equal(svc1.listTags()[0].count, 1)

  // Deleting last task removes record from backing store
  await svc1.deleteTasks({ date: '2026-11-01', targets: ['#1'] })
  assert.equal(backing.days.has('2026-11-01'), false)
  assert.equal(svc1.listDays().totalDays, 0)
  await repo1.close()

  // Reopen fresh repository over same durable backing store
  const repo2 = await DomainChecklistRepository.open(mockStorageDomain)
  assert.equal(repo2.getSettings().obsidianVaultPath, '/tmp/vault')
  assert.equal(repo2.getSettings().completedPlacement, 'bottom')
  assert.equal(repo2.getSettings().defaultCopyStyle, 'unicode')
})
