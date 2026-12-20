import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import vm from 'node:vm'

import { createDailyTasksRuntime } from '../index.js'
import { DomainChecklistRepository } from '../core/storage/domain-repository.js'
import { InMemoryChecklistRepository } from '../core/storage/repository.js'
import { ChecklistService } from '../core/service/checklist-service.js'
import { ExportRegistry } from '../core/export/registry.js'
import { ObsidianMarkdownExporter } from '../core/export/markdown-exporter.js'
import { IcsCalendarExporter } from '../core/export/ics-exporter.js'
import { CalendarLinkBuilder } from '../core/export/calendar-links.js'
import { HostClipboardBridge, runNodeCommand } from '../core/export/macos-bridge.js'
import { createDailyTaskTools } from '../core/agent/tools.js'
import { PROMPT_SECTION_TEXT } from '../core/agent/prompt-section.js'
import { shiftDateKey } from '../core/domain/date-key.js'
import { ValidationError } from '../core/domain/errors.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * Real disk-backed `dsh-storage-domain` per-record KvTable in `os.tmpdir()`.
 */
function createDiskStorageDomain(rootDir) {
  return {
    async open(spec) {
      const tables = new Map()
      for (const [tableName, tableSpec] of Object.entries(spec.tables)) {
        const tableDir = join(rootDir, tableName)
        const map = new Map()
        try {
          const files = await readdir(tableDir)
          for (const file of files) {
            if (!file.endsWith('.json')) continue
            const raw = JSON.parse(await readFile(join(tableDir, file), 'utf8'))
            const key = file.slice(0, -5)
            const validated = tableSpec.valueSchema.parse(raw.record)
            map.set(key, validated)
          }
        } catch {}

        tables.set(tableName, {
          get: key => map.get(key),
          keys: () => map.keys(),
          entries: () => map.entries(),
          async put(key, value) {
            const validated = tableSpec.valueSchema.parse(value)
            const { mkdir } = await import('node:fs/promises')
            await mkdir(tableDir, { recursive: true })
            await writeFile(join(tableDir, `${key}.json`), JSON.stringify({ version: spec.version, record: validated }, null, 2), 'utf8')
            map.set(key, structuredClone(validated))
          },
          async delete(key) {
            const existed = map.delete(key)
            await unlink(join(tableDir, `${key}.json`)).catch(() => {})
            return existed
          },
        })
      }
      return {
        table: name => tables.get(name),
        async close() {},
      }
    },
  }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

test('E2E: HTTP loopback and injected Remote prove 1-request toggle, flicker-free FIFO toggles, live agent sync, empty-day sync, and copy toast dedup', async () => {
  const routes = new Map()
  const tools = new Map()
  const httpLog = []
  let browserClipboardWrites = 0

  const hostCtx = {
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
      get: name => tools.get(name),
    },
    get(name) { return hostCtx[name] },
  }

  const fixedNow = new Date(2026, 11, 10, 10, 0, 0) // 2026-12-10
  const clipboardBridge = new HostClipboardBridge({
    platform: 'darwin',
    runner: async () => ({ code: 0 }),
  })
  const runtime = await createDailyTasksRuntime(hostCtx, {}, {
    clipboardBridge,
    clock: () => fixedNow,
    pruneDelayMs: null,
  })

  // Seed 3 tasks on today
  await runtime.service.addTasks({
    date: '2026-12-10',
    items: [
      { title: 'Task Alpha', tags: ['work'] },
      { title: 'Task Beta', tags: ['work'] },
      { title: 'Task Gamma' },
    ],
  })

  // Spin up real loopback HTTP server forwarding to DailyTasksHttpController
  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1')
    httpLog.push({ method: req.method, path: parsedUrl.pathname + parsedUrl.search })
    const route = routes.get(parsedUrl.pathname)
    if (!route) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    const chunks = []
    if (req.method === 'POST') {
      for await (const chunk of req) chunks.push(chunk)
    }
    const ac = new AbortController()
    req.on('close', () => ac.abort())

    const webReq = new Request(parsedUrl.toString(), {
      method: req.method,
      headers: req.headers,
      body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      signal: ac.signal,
    })
    const webRes = await route.fetch(webReq)
    const headers = {}
    webRes.headers.forEach((v, k) => { headers[k] = v })
    res.writeHead(webRes.status, headers)

    const buf = Buffer.from(await webRes.arrayBuffer())
    res.end(buf)
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  // Load real client.js against this loopback server!
  const clientSource = await readFile(join(ROOT, 'client.js'), 'utf8')
  let loaded = null
  const ReactShim = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: init => ({ current: init }),
  }

  let sinks
  let unsubscribe
  function newGeneration() {
    unsubscribe?.()
    unsubscribe = runtime.service.eventBus.subscribe(ev => sinks.update(structuredClone(ev)))
    sinks.baseline({ type: 'baseline', payload: { today: runtime.service.today() } })
  }
  const sandbox = {
    console, Date, Math, JSON, URL, URLSearchParams, Map, Set, Promise, Error, Number, String, Array, Object, RegExp, Intl, AbortController, structuredClone,
    setTimeout, clearTimeout,
    navigator: {
      clipboard: {
        write: async () => { browserClipboardWrites += 1 },
        writeText: async () => { browserClipboardWrites += 1 },
      },
    },
    window: {
      innerWidth: 1280, innerHeight: 800,
      addEventListener: () => {}, removeEventListener: () => {},
      __ModuleLoader__: { load(entry) { loaded = entry } },
    },
    fetch: (url, init) => fetch(String(url).startsWith('http') ? url : `${baseUrl}${url}`, init),
    testFollow(handlers) {
      sinks = handlers
      newGeneration()
      return () => unsubscribe()
    },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(clientSource.replace('sinks => followEvents(ctx, sinks)', 'testFollow'), sandbox, { filename: 'client.js' })
  const plugin = loaded.factory(() => ReactShim)

  const registeredSlots = []
  const effects = []
  const locales = new Map()
  const clientCtx = {
    effect(fn) { const c = fn(); if (typeof c === 'function') effects.push(c); return c },
    locale: {
      register(ns, d) { locales.set(ns, d); return () => {} },
      bind(ns) {
        return (k, params = {}) => {
          let txt = locales.get(ns)?.en?.[k] ?? k
          for (const [pk, pv] of Object.entries(params)) txt = txt.replaceAll(`{${pk}}`, String(pv))
          return txt
        }
      },
    },
    slots: { inject: (_n, f) => f(), register(meta, component) { registeredSlots.push({ meta, component }); return () => {} } },
    get: () => undefined,
  }

  try {
    plugin.apply(clientCtx)
    const { store } = registeredSlots.find(s => s.meta.name === 'main').meta.inject()

    // Wait for boot load + Remote ready
    await waitFor(() => store.getSnapshot().streamConnected && store.getSnapshot().dayByDate['2026-12-10']?.items?.length === 3)
    assert.equal(httpLog.length, 1, 'exactly one GET on baseline')
    assert.equal(httpLog.some(r => r.path.startsWith('/api/daily-tasks/days')), false, 'Lazy boot must NOT call /days')

    // 1. SINGLE-REQUEST CHECKBOX TOGGLE (with live Remote connected!)
    httpLog.length = 0
    const item1 = store.getSnapshot().dayByDate['2026-12-10'].items[0]
    await store.toggleTask('2026-12-10', item1)
    // Give Remote echo time to arrive and confirm it triggers ZERO extra GETs!
    await new Promise(r => setTimeout(r, 120))
    assert.equal(httpLog.length, 1, `Expected EXACTLY 1 HTTP request for checkbox toggle, got ${httpLog.length}: ${JSON.stringify(httpLog)}`)
    assert.equal(httpLog[0].method, 'POST')
    assert.equal(httpLog[0].path, '/api/daily-tasks')
    assert.equal(store.getSnapshot().dayByDate['2026-12-10'].items[0].status, 'done')

    // 2. RAPID FIFO TOGGLES WITHOUT FLICKER (items #2 and #3 clicked 0ms apart!)
    const daySnap = store.getSnapshot().dayByDate['2026-12-10']
    const item2 = daySnap.items[1]
    const item3 = daySnap.items[2]
    const p2 = store.toggleTask('2026-12-10', item2)
    const p3 = store.toggleTask('2026-12-10', item3)
    // Both optimistic updates applied synchronously; now watch every store emission while POST #2 & #3 drain!
    assert.equal(store.getSnapshot().dayByDate['2026-12-10'].items[1].status, 'done')
    assert.equal(store.getSnapshot().dayByDate['2026-12-10'].items[2].status, 'done')
    let item3EverFlickeredOpen = false
    const unsubFlicker = store.subscribe(() => {
      const it3 = store.getSnapshot().dayByDate['2026-12-10']?.items?.find(i => i.id === item3.id)
      if (it3 && it3.status === 'open') item3EverFlickeredOpen = true
    })
    await Promise.all([p2, p3])
    unsubFlicker()
    assert.equal(item3EverFlickeredOpen, false, 'Intermediate mutation completion must NOT revert subsequent queued optimistic toggle!')
    assert.equal(store.getSnapshot().dayByDate['2026-12-10'].counts.done, 3)

    // 3. EXTERNAL AGENT TOOL MUTATION SYNCS LIVE VIA Remote
    await tools.get('daily_tasks_update').execute({
      action: 'add',
      date: '2026-12-10',
      items: [{ title: 'Added by Agent Live' }],
    }, { agent: { id: 'agent-1' } })
    await waitFor(() => store.getSnapshot().dayByDate['2026-12-10']?.items?.some(i => i.title === 'Added by Agent Live'))

    // 4. COPY TO CLIPBOARD DOES NOT OVERWRITE HOST JXA WITH BROWSER CLIPBOARD & SHOWS ONLY 1 TOAST
    let toastCount = 0
    let lastToastId = null
    const unsubToast = store.subscribe(() => {
      const toast = store.getSnapshot().toast
      if (toast && toast.id !== lastToastId) {
        lastToastId = toast.id
        toastCount += 1
      }
    })
    await store.copyListToClipboard({ date: '2026-12-10', format: 'bullets', strikeStyle: 'rich' })
    await new Promise(r => setTimeout(r, 120))
    unsubToast()
    assert.equal(browserClipboardWrites, 0, 'Must NOT overwrite native Host JXA pasteboard with browser clipboard API')
    assert.equal(toastCount, 1, 'clientCopyId dedup must emit exactly ONE toast (no Remote double-toast)')

    // 5. EMPTY-DAY DELETION BY AGENT SYNCS LIVE VIA Remote (`deleted: true, revision: 0`)
    const allIds = store.getSnapshot().dayByDate['2026-12-10'].items.map(i => i.id)
    await tools.get('daily_tasks_update').execute({
      action: 'delete',
      date: '2026-12-10',
      targets: allIds,
    })
    await waitFor(() => store.getSnapshot().dayByDate['2026-12-10']?.items?.length === 0)
    assert.equal(store.getSnapshot().dayByDate['2026-12-10'].revision, 0)

    // 6. ROLLOVER DISMISSAL SYNCS LIVE VIA Remote (`reason: 'rollover-dismiss'`)
    await runtime.service.addTasks({ date: '2026-12-09', items: [{ title: 'Yesterday carryover' }] })
    await store.loadDay('2026-12-10', { silent: true, force: true })
    assert.ok(store.getSnapshot().dayByDate['2026-12-10'].rolloverCandidate, 'Rollover candidate should appear')
    await runtime.service.dismissRollover({ date: '2026-12-10' })
    await waitFor(() => store.getSnapshot().dayByDate['2026-12-10'].rolloverCandidate === null)

    // 7. `runSearch` ABORTCONTROLLER CANCELS SUPERSEDED IN-FLIGHT SEARCHES
    await runtime.service.addTasks({ date: '2026-12-10', items: [{ title: 'Alpha Search Target' }, { title: 'Beta Search Target' }] })
    const pSlow = store.runSearch({ query: 'Alpha' })
    const pFast = store.runSearch({ query: 'Beta' })
    await Promise.all([pSlow, pFast])
    assert.equal(store.getSnapshot().search.query, 'Beta')
    assert.equal(store.getSnapshot().search.items.length, 1)
    assert.equal(store.getSnapshot().search.items[0].item.title, 'Beta Search Target')

    // 8. SETTINGS SUBMIT FROM UI PRESERVES `dismissedRollover` (W5 regression)
    const beforeSettings = runtime.service.getSettings()
    assert.ok(beforeSettings.dismissedRollover, 'dismissedRollover should be persisted')
    await store.updateSettings({ defaultCopyFormat: 'numbered' })
    assert.equal(runtime.service.getSettings().defaultCopyFormat, 'numbered')
    assert.equal(runtime.service.getSettings().dismissedRollover, beforeSettings.dismissedRollover)

    // 9. POST-E2E REGRESSION: Host Remote baseline date sync already updated client today -> '2026-12-10' AND loaded it!
    assert.equal(store.getSnapshot().today, '2026-12-10')
    assert.equal(store.getSnapshot().selectedDate, '2026-12-10')

    // 10. STALE GET (`revision: 0`) SUPERSEDED BY MUTATION NEVER OVERWRITES NEWER STATE
    // Simulate a slow GET for 2026-12-11 returning revision 0 while an add commits revision 1
    let releaseStaleGet
    const origFetchImpl = store.fetchImpl
    store.fetchImpl = async (url, init) => {
      if (String(url).includes('date=2026-12-11') && (!init?.method || init.method === 'GET')) {
        await new Promise((r) => { releaseStaleGet = r })
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            day: { dateKey: '2026-12-11', today: '2026-12-10', revision: 0, counts: { total: 0, open: 0, done: 0, highPriorityOpen: 0 }, items: [], rolloverCandidate: null },
          }),
        }
      }
      return origFetchImpl(url, init)
    }
    const staleGetPromise = store.loadDay('2026-12-11', { silent: true })
    await waitFor(() => typeof releaseStaleGet === 'function')
    await store.addFromText('2026-12-11', 'Fresh task on Dec 11')
    assert.equal(store.getSnapshot().dayByDate['2026-12-11'].items.length, 1)
    releaseStaleGet()
    await staleGetPromise
    store.fetchImpl = origFetchImpl
    assert.equal(store.getSnapshot().dayByDate['2026-12-11'].items.length, 1, 'Stale revision-0 GET must NEVER wipe revision-1 state!')

    // 11. The Gateway replaces a generation after loss. Changes during the gap must be recovered.
    unsubscribe()
    assert.equal(runtime.service.eventBus.subscriberCount, 0)
    await tools.get('daily_tasks_update').execute({
      action: 'add',
      date: '2026-12-10',
      items: [{ title: 'Added while Remote offline' }],
    })
    newGeneration()
    await waitFor(() => store.getSnapshot().streamConnected === true && store.getSnapshot().dayByDate['2026-12-10']?.items?.some(i => i.title === 'Added while Remote offline'), 4000)
  } finally {
    for (const d of effects) await d()
    assert.equal(runtime.service.eventBus.subscriberCount, 0)
    await runtime.dispose()
    await new Promise(resolve => server.close(resolve))
  }
})

test('E2E: Real temp-dir file-backed storage migration on sanitized Dec 6-9 + tombstone v1 fixtures', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'dsh-daily-e2e-store-'))
  const daysDir = join(workDir, 'days')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(daysDir, { recursive: true })

  // Embedded sanitized v1 fixtures mirroring live Dec 6-9 + empty tombstones (NEVER touches ~/.dsh!)
  const fixtures = {
    '1999-01-01': { version: 1, record: { schemaVersion: 1, dateKey: '1999-01-01', revision: 3, updatedAt: '2026-12-06T08:35:02.074Z', items: [] } },
    '2026-12-06': {
      version: 1,
      record: {
        schemaVersion: 1,
        dateKey: '2026-12-06',
        revision: 62,
        updatedAt: '2026-12-07T10:09:05.385Z',
        items: [
          { id: 'd6-1', title: 'Review project board', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: 's1', linkedWorkspace: null, order: 0, createdAt: '2026-12-06T11:22:00Z', completedAt: null, updatedAt: '2026-12-06T16:19:00Z' },
          { id: 'd6-2', title: 'Update user pain table', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: 's1', linkedWorkspace: null, order: 1, createdAt: '2026-12-06T11:23:00Z', completedAt: null, updatedAt: '2026-12-06T11:23:00Z' },
          { id: 'd6-3', title: 'Campaign launch checklist', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: null, linkedWorkspace: null, order: 2, createdAt: '2026-12-06T09:50:00Z', completedAt: null, updatedAt: '2026-12-06T09:50:00Z' },
          { id: 'd6-4', title: 'Compare statusline UX', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: 's2', linkedWorkspace: null, order: 3, createdAt: '2026-12-06T11:35:00Z', completedAt: null, updatedAt: '2026-12-06T11:35:00Z' },
          { id: 'd6-5', title: 'Audit session disconnects', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: 's3', linkedWorkspace: null, order: 4, createdAt: '2026-12-06T11:36:00Z', completedAt: null, updatedAt: '2026-12-06T11:36:00Z' },
          { id: 'd6-6', title: 'Record demo video', notes: '', status: 'done', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: null, linkedWorkspace: null, order: 5, createdAt: '2026-12-06T09:04:00Z', completedAt: '2026-12-06T14:19:00Z', updatedAt: '2026-12-06T14:19:00Z' },
        ],
      },
    },
    '2026-12-07': {
      version: 1,
      record: {
        schemaVersion: 1,
        dateKey: '2026-12-07',
        revision: 24,
        updatedAt: '2026-12-07T21:59:27.267Z',
        items: [
          { id: 'd7-1', title: 'Review project board', notes: '', status: 'done', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: 's1', linkedWorkspace: null, order: 0, createdAt: '2026-12-06T21:59:31Z', completedAt: '2026-12-06T21:59:41Z', updatedAt: '2026-12-06T21:59:41Z' },
          { id: 'd7-2', title: 'Update user pain table', notes: '', status: 'done', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: 's1', linkedWorkspace: null, order: 1, createdAt: '2026-12-06T21:59:31Z', completedAt: '2026-12-06T21:59:44Z', updatedAt: '2026-12-06T21:59:44Z' },
          { id: 'd7-3', title: 'Watch mobile lectures', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: null, linkedWorkspace: null, order: 2, createdAt: '2026-12-06T21:59:31Z', completedAt: null, updatedAt: '2026-12-07T10:08:48Z' },
          { id: 'd7-4', title: 'Campaign launch checklist', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: null, linkedWorkspace: null, order: 3, createdAt: '2026-12-06T21:59:31Z', completedAt: null, updatedAt: '2026-12-06T21:59:31Z' },
          { id: 'd7-5', title: 'Compare statusline UX', notes: '', status: 'done', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: 's2', linkedWorkspace: null, order: 4, createdAt: '2026-12-06T21:59:31Z', completedAt: '2026-12-06T22:00:17Z', updatedAt: '2026-12-06T22:00:17Z' },
          { id: 'd7-6', title: 'Audit session disconnects', notes: '', status: 'done', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: 's3', linkedWorkspace: null, order: 5, createdAt: '2026-12-06T21:59:31Z', completedAt: '2026-12-06T22:00:15Z', updatedAt: '2026-12-06T22:00:15Z' },
          { id: 'd7-7', title: 'Fill own harness notes', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: null, linkedWorkspace: null, order: 6, createdAt: '2026-12-06T21:59:56Z', completedAt: null, updatedAt: '2026-12-06T22:00:11Z' },
          { id: 'd7-8', title: 'Answer 5 study tickets', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: null, linkedWorkspace: null, order: 7, createdAt: '2026-12-07T10:09:24Z', completedAt: null, updatedAt: '2026-12-07T10:09:24Z' },
          { id: 'd7-9', title: 'Answer 15 study tickets', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: null, linkedWorkspace: null, order: 8, createdAt: '2026-12-07T10:09:31Z', completedAt: null, updatedAt: '2026-12-07T10:09:31Z' },
          { id: 'd7-10', title: 'Research plugin profile transfer', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: null, linkedWorkspace: null, order: 9, createdAt: '2026-12-07T10:09:59Z', completedAt: null, updatedAt: '2026-12-07T10:09:59Z' },
        ],
      },
    },
    '2026-12-08': { version: 1, record: { schemaVersion: 1, dateKey: '2026-12-08', revision: 2, updatedAt: '2026-12-07T21:59:13.647Z', items: [] } },
    '2026-12-09': {
      version: 1,
      record: {
        schemaVersion: 1,
        dateKey: '2026-12-09',
        revision: 2,
        updatedAt: '2026-12-09T19:22:37.591Z',
        items: [
          { id: 'd9-1', title: 'Complete midterm assignment', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: 's4', linkedWorkspace: null, order: 0, createdAt: '2026-12-09T12:49:31Z', completedAt: null, updatedAt: '2026-12-09T12:49:31Z' },
          { id: 'd9-2', title: 'Notification click deep link', notes: '', status: 'open', priority: 'normal', tags: [], schedule: null, source: 'user', linkedSessionId: 's5', linkedWorkspace: null, order: 1, createdAt: '2026-12-09T19:22:37Z', completedAt: null, updatedAt: '2026-12-09T19:22:37Z' },
        ],
      },
    },
  }

  try {
    for (const [key, data] of Object.entries(fixtures)) {
      await writeFile(join(daysDir, `${key}.json`), JSON.stringify(data, null, 2), 'utf8')
    }

    const storageDomain = createDiskStorageDomain(workDir)
    const repo = await DomainChecklistRepository.open(storageDomain)
    const service = new ChecklistService(repo, { clock: () => new Date(2026, 11, 12, 10, 0, 0) }) // 2026-12-12

    // 1. Prune legacy empty tombstones from disk
    const pruned = await service.pruneEmptyDays()
    assert.deepEqual(pruned.pruned, ['1999-01-01', '2026-12-08'])
    const filesAfterPrune = (await readdir(daysDir)).sort()
    assert.deepEqual(filesAfterPrune, ['2026-12-06.json', '2026-12-07.json', '2026-12-09.json'])

    // 2. Rollover candidate on 2026-12-12 must suppress ALL 4 Dec-6 tasks completed on Dec-7 + duplicate Dec-6/7 task!
    const view12 = service.getDay('2026-12-12')
    assert.ok(view12.rolloverCandidate)
    assert.deepEqual(view12.rolloverCandidate.fromDates, ['2026-12-07', '2026-12-09'])
    assert.equal(view12.rolloverCandidate.count, 8, 'Must surface exactly 8 unique unfinished tasks (6 from Dec 7 + 2 from Dec 9) and 0 completed ghosts')

    // 3. Multi-day move rollover writes 2026-12-12.json (rev 1), deletes emptied 2026-12-09.json, keeps 4 done tasks on 2026-12-07.json
    const rolled = await service.rollover()
    assert.equal(rolled.mode, 'move')
    assert.equal(rolled.rolledOver.length, 8)
    assert.equal(rolled.day.revision, 1, 'Multi-item rollover must bump destination revision ONCE')
    const filesAfterRollover = (await readdir(daysDir)).sort()
    assert.deepEqual(filesAfterRollover, ['2026-12-06.json', '2026-12-07.json', '2026-12-12.json'])
    await repo.close()

    // 4. Reopen fresh repository from disk and confirm persistence + zero rollover ghosts!
    const repo2 = await DomainChecklistRepository.open(createDiskStorageDomain(workDir))
    const service2 = new ChecklistService(repo2, { clock: () => new Date(2026, 11, 12, 11, 0, 0) })
    const reloaded12 = service2.getDay('2026-12-12')
    assert.equal(reloaded12.items.length, 8)
    assert.equal(reloaded12.rolloverCandidate, null)
    assert.equal(service2.getDay('2026-12-07').counts.done, 4)
    assert.equal(service2.getDay('2026-12-07').counts.open, 0)
    await repo2.close()
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
})

test('E2E: Real subprocess bridge handles UTF-8 Cyrillic JSON, >128KB stdout drain, abort, and SIGKILL timeout cleanup', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'dsh-daily-subproc-'))
  const outFile = join(outDir, 'payload.json')
  try {
    // 1. Real child process verifying UTF-8 Cyrillic HTML + >128KB stdout drain without deadlock
    const bridge = new HostClipboardBridge({
      platform: 'darwin',
      runner: (cmd, _args, stdin, signal) => runNodeCommand(
        process.execPath,
        [
          '-e',
          `const fs = require('fs');
           const input = fs.readFileSync(0, 'utf8');
           process.stdout.write('X'.repeat(160 * 1024));
           fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ cmd: ${JSON.stringify(cmd)}, input }), 'utf8');`,
        ],
        stdin,
        signal,
        5000,
      ),
    })
    const res = await bridge.copy({ plain: 'Обновить релиз', html: '<ul><li><s>Обновить релиз</s></li></ul>' })
    assert.equal(res.mode, 'dual-mime')
    const captured = JSON.parse(await readFile(outFile, 'utf8'))
    const payload = JSON.parse(captured.input)
    assert.ok(payload.html.startsWith('<meta charset="utf-8">'))
    assert.match(payload.html, /Обновить релиз/)

    // 2. Real hung subprocess ignoring SIGTERM is cleanly terminated via SIGKILL fallback!
    const t0 = performance.now()
    await assert.rejects(
      () => runNodeCommand(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 10000);'],
        '',
        undefined,
        150,
        150,
      ),
      /timed out/,
    )
    const elapsed = performance.now() - t0
    assert.ok(elapsed < 1500, `Timed-out subprocess should reject promptly (took ${elapsed.toFixed(0)}ms)`)
  } finally {
    await rm(outDir, { recursive: true, force: true })
  }
})

test('E2E: Real Obsidian $& append + ICS 30-task midnight clamp + Google Calendar ctz', async () => {
  const vault = await mkdtemp(join(tmpdir(), 'dsh-daily-obsidian-e2e-'))
  try {
    const md = new ObsidianMarkdownExporter()
    const rendered = md.render([{
      dateKey: '2026-12-10',
      items: [{ id: '1', title: 'Cost $100 & regex $& $` $\'', notes: 'Body check', status: 'open', priority: 'high', tags: ['fin'], schedule: { startTime: '09:00', durationMin: 30, allDay: false } }],
    }])
    const saved = await md.saveToVault(rendered, { obsidianVaultPath: vault, obsidianFolder: 'Daily' })
    assert.equal(saved.writeMode, 'append')
    const txt = await readFile(saved.savedPath, 'utf8')
    assert.ok(txt.includes('Cost $100 & regex $& $` $\''))
    assert.equal(txt.split('<!-- dsh-daily-tasks:start -->').length, 2)

    // 30 unscheduled 45-minute tasks starting at 10:00 -> 18 fit before 24:00 (18*45=810m -> 23:30), 12 clamp cleanly to all-day!
    const ics = new IcsCalendarExporter()
    const items30 = Array.from({ length: 30 }, (_, idx) => ({
      id: `item-${idx + 1}`,
      title: `Задача #${idx + 1}`,
      status: 'open',
      priority: 'normal',
      tags: ['sprint'],
      schedule: null,
    }))
    const exported = ics.export([{ dateKey: '2026-12-10', items: items30 }], {
      mode: 'vevent',
      autoSchedule: true,
      defaultDayStartTime: '10:00',
      defaultSlotDurationMin: 45,
      timeZone: 'Europe/Moscow',
      now: new Date('2026-12-10T07:00:00.000Z'),
    })
    assert.equal(exported.itemCount, 30)
    assert.equal(exported.overflowAllDayCount, 12)
    assert.doesNotMatch(exported.content, /(?:DTSTART|DTEND)[^:\r\n]*:20261211T/, 'No timed event may spill past midnight onto next day')
    for (const line of exported.content.split('\r\n')) {
      assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `ICS line exceeded 75 octets: ${Buffer.byteLength(line, 'utf8')}`)
    }

    const links = new CalendarLinkBuilder().forTask('2026-12-10', {
      id: 't1', title: 'Sync', schedule: { startTime: '15:00', durationMin: 30, allDay: false }, tags: [],
    }, { timeZone: 'Asia/Tokyo' })
    assert.ok(links.googleCalendarUrl.includes('ctz=Asia%2FTokyo'))
  } finally {
    await rm(vault, { recursive: true, force: true })
  }
})

test('Benchmarks (Before vs After): Prompt/tool token budget, tool result compaction, and 1,000-day /days cold & warm latency', async () => {
  // 1. Schema + Prompt Token Budget
  const repo0 = new InMemoryChecklistRepository()
  const svc0 = new ChecklistService(repo0, { clock: () => new Date(2026, 11, 10, 10, 0, 0) })
  const exp0 = new ExportRegistry(svc0)
  const tools = createDailyTaskTools(svc0, exp0, {})

  let schemaChars = 0
  for (const t of tools) {
    schemaChars += JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }).length
  }
  const promptChars = PROMPT_SECTION_TEXT.length
  const totalChars = schemaChars + promptChars
  const baselineTotalChars = 9353
  const reductionPct = ((1 - totalChars / baselineTotalChars) * 100)

  assert.ok(totalChars <= 3600, `Total schema+prompt (${totalChars}) must be <= 3600 chars`)
  assert.ok(reductionPct >= 61.5, `Expected >=61.5% reduction, got ${reductionPct.toFixed(1)}%`)

  // 2. Compact Tool Output Size (3 tasks vs baseline 2,154 chars)
  const updateTool = tools.find(t => t.name === 'daily_tasks_update')
  const addRes = await updateTool.execute({
    action: 'add',
    items: [
      { title: 'Review PR', priority: 'high', tags: ['work'] },
      { title: 'Ship release', tags: ['ops'] },
      { title: 'Update docs' },
    ],
  }, { agent: { id: 's1' } })
  const addRenderedLen = updateTool.output.render({ action: 'add' }, addRes)[0].text.length
  assert.ok(addRenderedLen < 400, `Compact add output (${addRenderedLen} chars) must be < 400 chars (baseline 2154)`)

  // 3. 1,000-Day History Benchmark (10 tasks/day = 10,000 tasks): Cold Index Build + Warm Indexed Latency
  const initialDays = {}
  const baseDate = '2024-03-15'
  for (let d = 0; d < 1000; d++) {
    const dk = shiftDateKey(baseDate, d)
    const items = []
    for (let i = 0; i < 10; i++) {
      items.push({
        id: `id-${d}-${i}`,
        title: `Task ${i + 1} on ${dk}`,
        notes: i % 3 === 0 ? 'Some details' : '',
        status: i < 7 ? 'done' : 'open',
        priority: i === 0 ? 'high' : 'normal',
        tags: [`tag${i % 5}`, 'work'],
        schedule: i === 1 ? { startTime: '10:00', durationMin: 45, allDay: false } : null,
        source: 'user',
        linkedSessionId: null,
        linkedWorkspace: 'deepseek-harness',
        order: i,
        createdAt: '2026-01-01T00:00:00.000Z',
        completedAt: i < 7 ? '2026-01-01T01:00:00.000Z' : null,
        updatedAt: '2026-01-01T01:00:00.000Z',
      })
    }
    initialDays[dk] = { schemaVersion: 1, dateKey: dk, revision: 1, updatedAt: '2026-01-01T01:00:00.000Z', items }
  }
  const repo1k = new InMemoryChecklistRepository({ initialDays })
  let getDayCalls = 0
  const origGetDay = repo1k.getDay.bind(repo1k)
  repo1k.getDay = (k) => { getDayCalls += 1; return origGetDay(k) }
  const svc1k = new ChecklistService(repo1k, { clock: () => new Date(2026, 11, 10, 10, 0, 0) })

  // Cold first-query index build
  const coldStart = performance.now()
  const coldDays = svc1k.listDays({ month: '2026-11', order: 'asc', limit: 40 })
  const coldTags = svc1k.listTags()
  const coldMs = performance.now() - coldStart
  assert.equal(coldDays.totalDays, 1000)
  assert.equal(coldDays.days.length, 30)
  assert.equal(coldTags.find(t => t.tag === 'work').count, 10000)
  assert.equal(getDayCalls, 0, 'Even cold index build must execute ZERO ChecklistDay getDay() deserializations')

  // Warm indexed queries (50 iterations)
  const ITERS = 50
  getDayCalls = 0
  const warmStart = performance.now()
  for (let i = 0; i < ITERS; i++) {
    svc1k.listDays({ month: '2026-11', order: 'asc', limit: 40 })
    svc1k.listTags()
  }
  const warmMsPerCall = (performance.now() - warmStart) / ITERS
  assert.equal(getDayCalls, 0, 'Warm /days queries must execute ZERO getDay() deserializations')
  assert.ok(warmMsPerCall < 0.5, `Warm 1,000-day /days latency (${warmMsPerCall.toFixed(3)}ms) must be < 0.5ms (baseline 25.40ms)`)

  console.log(`[BENCH] Schema+Prompt: ${totalChars} chars (~${Math.ceil(totalChars / 4)} tok) vs 9353 chars (~2339 tok) -> -${reductionPct.toFixed(1)}%`)
  console.log(`[BENCH] Tool add output: ${addRenderedLen} chars vs 2154 chars -> -${((1 - addRenderedLen / 2154) * 100).toFixed(1)}%`)
  console.log(`[BENCH] 1,000-day /days: cold=${coldMs.toFixed(2)}ms, warm=${warmMsPerCall.toFixed(3)}ms/call (0 getDay calls) vs 25.40ms/call (2030 getDay calls)`)
})
