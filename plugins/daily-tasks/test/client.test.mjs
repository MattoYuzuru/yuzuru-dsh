import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function loadClientModule(source, extraSandbox = {}) {
  let loaded = null
  const ReactShim = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: init => ({ current: init }),
  }

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    URL,
    URLSearchParams,
    Map,
    Set,
    Promise,
    Error,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Intl,
    AbortController,
    structuredClone,
    setTimeout: () => 1,
    clearTimeout: () => {},
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener: () => {},
      removeEventListener: () => {},
      __ModuleLoader__: {
        load(entry) {
          loaded = entry
        },
      },
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        day: {
          dateKey: '2026-12-06',
          today: '2026-12-06',
          revision: 0,
          counts: { total: 0, open: 0, done: 0, highPriorityOpen: 0 },
          items: [],
          rolloverCandidate: null,
        },
        days: [],
        tags: [],
        settings: {},
      }),
    }),
    ...extraSandbox,
  }
  sandbox.globalThis = sandbox

  sandbox.testFollow ??= sinks => {
    sinks.baseline({ type: 'baseline', payload: { today: '2026-12-06' } })
    return () => {}
  }
  vm.runInNewContext(source.replace('sinks => followEvents(ctx, sinks)', 'testFollow'), sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'client.js must call window.__ModuleLoader__.load')
  assert.equal(loaded.id, '@local/dsh-daily-tasks')

  const plugin = loaded.factory((spec) => {
    if (spec === 'react') return ReactShim
    throw new Error(`Unexpected require(${spec})`)
  })
  return { plugin, ReactShim, sandbox }
}

const renderDeep = (node, depth = 0) => {
  assert.ok(depth < 25, 'Component tree recursion limit exceeded')
  if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return node
  }
  if (Array.isArray(node)) return node.map(child => renderDeep(child, depth + 1))
  if (typeof node.type === 'function') {
    return renderDeep(node.type(node.props), depth + 1)
  }
  return {
    ...node,
    children: (node.children || []).map(child => renderDeep(child, depth + 1)),
  }
}

const findAll = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  for (const child of node.children || []) findAll(child, pred, out)
  return out
}

test('client.js uses zero hardcoded colors, honors Right Dock compact mode + hover overlay + touch safety, and registers all Hybrid Option A slots', async () => {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')

  // Verify CSS block contains zero hardcoded hex/rgb/hsl color literals
  const cssMatch = /const CSS = `([\s\S]*?)`/.exec(source)
  assert.ok(cssMatch, 'CSS template literal should exist')
  const cssText = cssMatch[1]
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(cssText), false, 'CSS must not contain hardcoded hex colors')
  assert.equal(/\brgba?\s*\(/.test(cssText), false, 'CSS must not contain hardcoded rgb/rgba colors')
  assert.equal(/\bhsla?\s*\(/.test(cssText), false, 'CSS must not contain hardcoded hsl/hsla colors')
  assert.match(cssText, /--dsw-alias-bg-base/)
  assert.match(cssText, /--dsw-alias-label-primary/)
  assert.match(cssText, /color-scheme:\s*inherit/)
  assert.match(cssText, /\.dt-item\s*\{[^}]*position:\s*relative/)
  assert.match(cssText, /\.dt-item-actions\s*\{[^}]*position:\s*absolute[\s\S]*pointer-events:\s*none/)
  assert.match(cssText, /@media\s*\(hover:\s*none\)\s*\{[\s\S]*\.dt-item-actions\s*\{[^}]*position:\s*static[\s\S]*pointer-events:\s*auto/)
  assert.match(cssText, /\.dt-item-compact/)
  assert.equal(/\.dt-root\s+button\b[^{]*\{[^}]*color\s*:/m.test(cssText), false)
  assert.equal(/--dsw-alias-state-done-primary/.test(cssText), false)
  assert.equal(/\.dt-export-box\b/.test(cssText), false)

  const patchYml = await readFile(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(patchYml, /defaultCopyStyle:\s*unicode/)

  const fetchedUrls = []
  const { plugin } = loadClientModule(source, {
    fetch: async (url) => {
      fetchedUrls.push(String(url))
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          day: {
            dateKey: '2026-12-06',
            today: '2026-12-06',
            revision: 0,
            counts: { total: 0, open: 0, done: 0, highPriorityOpen: 0 },
            items: [],
            rolloverCandidate: null,
          },
          days: [],
          tags: [],
          settings: {},
        }),
      }
    },
  })
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'remote'])

  const locales = new Map()
  const registeredSlots = []
  const registeredTabs = []
  const registeredShortcuts = []
  const effects = []
  const selectedPanels = []
  const openedRightTabs = []

  const ctx = {
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effects.push(cleanup)
      return cleanup
    },
    locale: {
      register(ns, dicts) { locales.set(ns, dicts); return () => locales.delete(ns) },
      bind(ns) {
        return (key, params = {}) => {
          const dict = locales.get(ns)?.en || {}
          let text = dict[key] ?? key
          for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
          return text
        }
      },
    },
    slots: {
      inject(_name, factory) { return factory() },
      register(meta, component) { registeredSlots.push({ meta, component }); return () => {} },
    },
    layout: { selectPanel(id) { selectedPanels.push(id) } },
    sidebarRightTabs: { register(def) { registeredTabs.push(def); return () => {} } },
    sidebarRight: {
      openTab(kind) { openedRightTabs.push({ kind }) },
      openTabIn(sessionId, kind) { openedRightTabs.push({ sessionId, kind }) },
      commandTarget: () => undefined,
      openTabFromTarget(kind, target) { openedRightTabs.push({ kind, target }) },
    },
    shortcuts: { register(cmd) { registeredShortcuts.push(cmd); return () => {} } },
    uiWorkspace: { startSession: () => {} },
    get(name) { return ctx[name] },
  }

  plugin.apply(ctx)

  // Lazy boot: store.start() fetches ONLY today's day, NOT /api/daily-tasks/days!
  assert.equal(fetchedUrls.some(u => u.includes('/api/daily-tasks/days')), false, 'Boot must NOT eagerly fetch /days before history opens')
  assert.equal(fetchedUrls.some(u => u.startsWith('/api/daily-tasks?date=')), true)

  // Bilingual locale parity (EN & RU keys match 1:1)
  const dailyDicts = locales.get('dailyTasks')
  assert.deepEqual(Object.keys(dailyDicts.en).sort(), Object.keys(dailyDicts.ru).sort())

  // Populate tasks and render all surfaces
  const mainSlot = registeredSlots.find(s => s.meta.name === 'main')
  const { store } = mainSlot.meta.inject('sess-test')
  store.setState(prev => ({
    ...prev,
    today: '2026-12-06',
    selectedDate: '2026-12-06',
    monthKey: '2026-12',
    dayByDate: {
      '2026-12-06': {
        dateKey: '2026-12-06',
        today: '2026-12-06',
        revision: 3,
        counts: { total: 2, open: 1, done: 1, highPriorityOpen: 1 },
        rolloverCandidate: { fromDate: '2026-12-05', fromDates: ['2026-12-04', '2026-12-05'], count: 3, titles: ['Carry me'], fingerprint: 'abc' },
        items: [
          {
            id: 't1', index: 1, order: 0, title: 'Review PR', notes: 'Check edge cases',
            status: 'open', priority: 'high', tags: ['work'],
            schedule: { startTime: '11:00', durationMin: 45, allDay: false },
            source: 'agent', linkedSessionId: 'sess-1', linkedWorkspace: 'deepseek-harness',
          },
          {
            id: 't2', index: 2, order: 1, title: 'Ship docs', notes: '',
            status: 'done', priority: 'normal', tags: ['docs'], schedule: null,
            source: 'user', linkedSessionId: null, linkedWorkspace: null,
          },
        ],
      },
    },
    daysByMonth: { '2026-12': [{ dateKey: '2026-12-06', total: 2, open: 1, done: 1 }] },
    historyMeta: { totalDays: 14, oldestDateKey: '2026-10-01', newestDateKey: '2026-12-06', tags: [{ tag: 'work', count: 7 }] },
    popover: { open: true, rect: { right: 900, bottom: 48 }, sessionId: 'sess-test' },
    toast: { id: 1, kind: 'undo', message: 'Deleted "X"', undoPayload: { dateKey: '2026-12-06', record: { id: 'x', title: 'X' }, order: 0 } },
  }))

  const t = ctx.locale.bind('dailyTasks')
  const renderedTrees = new Map()
  for (const { meta, component } of registeredSlots) {
    const injected = typeof meta.inject === 'function' ? meta.inject('sess-test') : {}
    const tree = renderDeep(component({ ...injected, t, size: 16, active: true, sessionId: 'sess-test' }))
    renderedTrees.set(`${meta.name}:${meta.key || meta.id}`, tree)
  }

  // Right Dock Tab honors `compact: true`: uses `.dt-item-compact`, keeps Delegate & Notes & Edit, hides inline +Google/+Outlook!
  const rightTree = renderedTrees.get('sidebar.right.pane.tab:@local/dsh-daily-tasks/tab')
  const rightCompactItems = findAll(rightTree, n => n.type === 'li' && String(n.props?.className || '').includes('dt-item-compact'))
  assert.equal(rightCompactItems.length, 2, 'Right Dock Tab must render compact task rows')
  assert.equal(findAll(rightTree, n => n.type === 'a' && String(n.props?.href || '').includes('calendar.google.com')).length, 0, 'Compact Right Dock hides heavy inline calendar links')
  assert.equal(findAll(rightTree, n => n.props?.className === 'dt-item-notes').length, 1, 'Right Dock keeps task notes visible')
  assert.equal(findAll(rightTree, n => n.type === 'button' && String(n.props?.className || '').includes('dt-chip-link')).length, 1, 'Right Dock keeps Delegate button on open task')
  // Every task row has onDragEnd to prevent stuck drag highlights
  assert.equal(rightCompactItems.every(li => typeof li.props.onDragEnd === 'function'), true, 'TaskRow must attach onDragEnd')

  // Full Main Page has full rows + Google Calendar ctz link + multi-day rollover banner with Dismiss button
  const mainTree = renderedTrees.get('main:daily-tasks')
  const googleLinks = findAll(mainTree, n => n.type === 'a' && String(n.props?.href || '').includes('calendar.google.com'))
  assert.equal(googleLinks.length, 2)
  assert.match(googleLinks[0].props.href, /ctz=/, 'Timed Google Calendar link in UI must include ctz timezone')
  const rolloverBanner = findAll(mainTree, n => n.props?.className === 'dt-rollover')
  assert.equal(rolloverBanner.length, 1)
  const rolloverButtons = findAll(rolloverBanner[0], n => n.type === 'button')
  assert.equal(rolloverButtons.length, 3, 'Rollover banner must render Carry over, Keep copy, and Dismiss buttons')

  // When completedPlacement === 'bottom', draggable is disabled on task rows
  store.setState(prev => ({ ...prev, settings: { ...prev.settings, completedPlacement: 'bottom' } }))
  const sortedMainTree = renderDeep(mainSlot.component({ ...mainSlot.meta.inject('sess-test'), t }))
  const sortedLis = findAll(sortedMainTree, n => n.type === 'li' && String(n.props?.className || '').includes('dt-item'))
  assert.equal(sortedLis.every(li => li.props.draggable === false), true, 'Drag-and-drop must be disabled when completedPlacement=bottom')

  // Shortcut fallback & rightbar open
  const resolution = registeredShortcuts[0].resolve({ target: null })
  resolution.run()
  assert.deepEqual(selectedPanels, ['daily-tasks'])

  for (const dispose of effects) dispose()
})

test('Strict Cordis 4.2 Proxy client context: zero crashes on uninjected services + zero streaming re-renders on sessions.list/workspaces.list ticks', async () => {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const { plugin } = loadClientModule(source)

  const active = {}
  const registeredSlots = []
  const locales = new Map()
  const effects = []
  const injectedSet = new Set(['slots', 'locale', 'remote'])
  const deferredForks = new Map()

  const makeStrictClientCtx = (allowed) => {
    const base = {
      fiber: { id: 'client-fiber' },
      get: name => active[name],
      effect(fn) {
        const clean = fn()
        if (typeof clean === 'function') effects.push(clean)
        return clean
      },
      inject(deps, cb) {
        const dep = deps[0]
        const nextAllowed = new Set([...allowed, ...deps])
        deferredForks.set(dep, () => cb(makeStrictClientCtx(nextAllowed)))
      },
    }
    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop in target || typeof prop === 'symbol') return Reflect.get(target, prop, receiver)
        if (!allowed.has(String(prop))) {
          throw new Error(`cannot get property ${String(prop)} without inject`)
        }
        return active[String(prop)]
      },
    })
  }

  active.locale = {
    register(ns, dicts) { locales.set(ns, dicts); return () => locales.delete(ns) },
    bind(ns) {
      return (key, params = {}) => {
        let text = locales.get(ns)?.en?.[key] ?? key
        for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
        return text
      }
    },
  }
  active.slots = {
    inject: (_n, f) => f(),
    register(meta, component) { registeredSlots.push({ meta, component }); return () => {} },
  }

  const strictCtx = makeStrictClientCtx(injectedSet)
  // Must NOT throw even though layout, sidebarRight, uiWorkspace, sessions, workspaces, sidebarRightTabs, shortcuts are ALL uninjected & absent!
  assert.doesNotThrow(() => plugin.apply(strictCtx))

  const mainSlot = registeredSlots.find(s => s.meta.name === 'main')
  const { store } = mainSlot.meta.inject()

  // Mount sessions + workspaces feeds and verify 100 streaming token updates produce ZERO store emissions!
  let sessListener = null
  let wsListener = null
  let currentSessionsSnap = {
    byId: {
      'sess-live': { id: 'sess-live', cwd: '/tmp/projects/deepseek-harness', status: 'running', displayTitle: 'Streaming...', updatedAt: 1 },
    },
  }
  let currentWorkspacesSnap = {
    items: [
      { workspaceId: 'ws-1', title: 'deepseek-harness', path: '/tmp/projects/deepseek-harness', sessionIds: ['sess-live'], activity: { active: true } },
    ],
  }

  active.uiWorkspace = { startSession: () => {} }
  active.sessions = { list: { getSnapshot: () => currentSessionsSnap, subscribe: fn => { sessListener = fn; return () => {} } } }
  active.workspaces = { list: { getSnapshot: () => currentWorkspacesSnap, subscribe: fn => { wsListener = fn; return () => {} } } }

  deferredForks.get('uiWorkspace')?.()
  deferredForks.get('sessions')?.()
  deferredForks.get('workspaces')?.()

  let storeEmissions = 0
  store.subscribe(() => { storeEmissions += 1 })

  // Simulate 100 streaming deltas changing status, displayTitle, updatedAt, activity (NOT cwd or workspace metadata)
  for (let i = 0; i < 100; i += 1) {
    currentSessionsSnap = {
      byId: {
        'sess-live': {
          id: 'sess-live',
          cwd: '/tmp/projects/deepseek-harness',
          status: i % 2 === 0 ? 'streaming' : 'thinking',
          displayTitle: `Streaming chunk ${i}`,
          updatedAt: i + 10,
        },
      },
    }
    currentWorkspacesSnap = {
      items: [
        { workspaceId: 'ws-1', title: 'deepseek-harness', path: '/tmp/projects/deepseek-harness', sessionIds: ['sess-live'], activity: { tick: i } },
      ],
    }
    sessListener?.()
    wsListener?.()
  }
  assert.equal(storeEmissions, 0, 'Streaming deltas on sessions.list / workspaces.list must trigger ZERO store re-renders!')

  // Changing actual `cwd` DOES trigger a single update!
  currentSessionsSnap = {
    byId: { 'sess-live': { id: 'sess-live', cwd: '/tmp/projects/other-repo' } },
  }
  sessListener?.()
  assert.equal(storeEmissions, 1, 'Actual session cwd change should emit exactly once')

  for (const dispose of effects) dispose()
})

test('Delegate action: localizes pre-prompt in BOTH EN and RU referencing daily_tasks_update and resolves workspace cleanly', async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-workspace'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-api-session-controller'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-api-workspace-controller'))

  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const { plugin } = loadClientModule(source)

  let activeLang = 'en'
  const deferredInjects = new Map()
  const registeredSlots = []
  const startedSessions = []
  const locales = new Map()
  const effects = []

  const ctx = {
    effect(fn) { const c = fn(); if (typeof c === 'function') effects.push(c); return c },
    locale: {
      register(ns, dicts) { locales.set(ns, dicts); return () => locales.delete(ns) },
      bind(ns) {
        return (key, params = {}) => {
          let text = locales.get(ns)?.[activeLang]?.[key] ?? key
          for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
          return text
        }
      },
    },
    slots: { inject: (_n, f) => f(), register(meta, component) { registeredSlots.push({ meta, component }); return () => {} } },
    inject(deps, cb) { for (const dep of deps) deferredInjects.set(dep, cb) },
    get(name) { return ctx[name] },
  }

  plugin.apply(ctx)
  const mainSlot = registeredSlots.find(s => s.meta.name === 'main')
  const { store, onDelegateTask } = mainSlot.meta.inject()
  assert.equal(store.getSnapshot().sessionNav.canStartSession, false)

  ctx.uiWorkspace = { startSession(workspaceId, options) { startedSessions.push({ workspaceId, options }) } }
  ctx.sessions = {
    list: {
      getSnapshot: () => ({
        byId: { 'sess-other': { id: 'sess-other', cwd: '/tmp/projects/docs-site' } },
      }),
      subscribe: () => () => {},
    },
  }
  ctx.workspaces = {
    list: {
      getSnapshot: () => ({
        items: [
          { workspaceId: 'ws-dsh', title: 'deepseek-harness', path: '/tmp/projects/deepseek-harness', sessionIds: ['sess-dsh'] },
          { workspaceId: 'ws-docs', title: 'Docs Site', path: '/tmp/projects/docs-site', sessionIds: [] },
        ],
      }),
      subscribe: () => () => {},
    },
  }
  deferredInjects.get('uiWorkspace')?.(ctx)
  deferredInjects.get('sessions')?.(ctx)
  deferredInjects.get('workspaces')?.(ctx)
  assert.equal(store.getSnapshot().sessionNav.canStartSession, true)

  const sampleTask = {
    id: 'task-1', index: 1, order: 0, title: 'Fix ICS timezone', notes: 'Check VTIMEZONE',
    status: 'open', priority: 'high', tags: ['calendar'], schedule: { startTime: '14:00', durationMin: 45, allDay: false },
    source: 'user', linkedSessionId: null, linkedWorkspace: 'deepseek-harness',
  }

  // English locale prompt
  activeLang = 'en'
  await onDelegateTask('2026-12-06', sampleTask)
  assert.equal(startedSessions[0].workspaceId, 'ws-dsh')
  assert.match(startedSessions[0].options.prompt, /Complete the task from my Daily Plan: "Fix ICS timezone"/)
  assert.match(startedSessions[0].options.prompt, /Notes: Check VTIMEZONE/)
  assert.match(startedSessions[0].options.prompt, /daily_tasks_update.*action: "done".*targets: \["task-1"\]/)

  // Russian locale prompt
  activeLang = 'ru'
  await onDelegateTask('2026-12-06', sampleTask)
  assert.match(startedSessions[1].options.prompt, /Выполни задачу из моего плана дня: «Fix ICS timezone»/)
  assert.match(startedSessions[1].options.prompt, /Описание: Check VTIMEZONE/)
  assert.match(startedSessions[1].options.prompt, /приоритет: высокий/)
  assert.match(startedSessions[1].options.prompt, /daily_tasks_update.*action: "done".*targets: \["task-1"\]/)

  for (const dispose of effects) dispose()
})

test('ExportFlyout defaults Obsidian writeMode to safe append and preserves activeTag across all export formats', async () => {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  let loaded = null
  const stateValues = new Map()
  let stateCursor = 0
  const ReactShim = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(init) {
      const idx = stateCursor++
      if (!stateValues.has(idx)) stateValues.set(idx, typeof init === 'function' ? init() : init)
      return [stateValues.get(idx), (next) => {
        stateValues.set(idx, typeof next === 'function' ? next(stateValues.get(idx)) : next)
      }]
    },
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: init => ({ current: init }),
  }
  const exportCalls = []
  const sandbox = {
    console, Date, Math, JSON, URL, URLSearchParams, Map, Set, Promise, Error, Number, String, Array, Object, RegExp, Intl, AbortController, structuredClone,
    setTimeout: () => 1, clearTimeout: () => {},
    window: { innerWidth: 1280, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {}, __ModuleLoader__: { load(entry) { loaded = entry } } },
    fetch: async (url, init) => {
      if (String(url).includes('/api/daily-tasks/export')) {
        exportCalls.push(JSON.parse(init.body))
        return { ok: true, status: 200, json: async () => ({ ok: true, export: { format: 'obsidian', filename: '2026-12-06.md', content: '# x', plain: '# x', itemCount: 1, obsidianSave: { filename: '2026-12-06.md' } } }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, day: { dateKey: '2026-12-06', today: '2026-12-06', revision: 0, counts: { total: 1, open: 1, done: 0 }, items: [{ id: '1', index: 1, order: 0, title: 'Tagged', status: 'open', priority: 'normal', tags: ['work'] }] }, days: [], tags: [], settings: {} }) }
    },
  }
  sandbox.globalThis = sandbox
  sandbox.testFollow ??= sinks => {
    sinks.baseline({ type: 'baseline', payload: { today: '2026-12-06' } })
    return () => {}
  }
  vm.runInNewContext(source.replace('sinks => followEvents(ctx, sinks)', 'testFollow'), sandbox, { filename: 'client.js' })
  const plugin = loaded.factory(() => ReactShim)
  const registeredSlots = []
  const locales = new Map()
  const effects = []
  const ctx = {
    effect(fn) { const c = fn(); if (typeof c === 'function') effects.push(c); return c },
    locale: { register(ns, d) { locales.set(ns, d); return () => {} }, bind(ns) { return k => locales.get(ns)?.en?.[k] ?? k } },
    slots: { inject: (_n, f) => f(), register(meta, component) { registeredSlots.push({ meta, component }); return () => {} } },
    get: () => undefined,
  }
  plugin.apply(ctx)
  const mainSlot = registeredSlots.find(s => s.meta.name === 'main')
  const injected = mainSlot.meta.inject()
  injected.store.setState(prev => ({
    ...prev,
    today: '2026-12-06',
    selectedDate: '2026-12-06',
    settings: { ...prev.settings, obsidianVaultPath: '/tmp/vault' },
    dayByDate: {
      '2026-12-06': {
        dateKey: '2026-12-06', today: '2026-12-06', revision: 1,
        counts: { total: 1, open: 1, done: 0 },
        items: [{ id: '1', index: 1, order: 0, title: 'Tagged', status: 'open', priority: 'normal', tags: ['work'] }],
      },
    },
  }))
  const t = ctx.locale.bind('dailyTasks')

  // Render 1: select `#work` tag filter AND open ExportFlyout
  stateCursor = 0
  const tree1 = renderDeep(mainSlot.component({ ...injected, t }))
  const tagBtn = findAll(tree1, n => n.type === 'button' && n.children.includes('#work'))[0]
  tagBtn.props.onClick()
  const dlBtn = findAll(tree1, n => n.type === 'button' && n.props?.['aria-haspopup'] === 'dialog')[0]
  dlBtn.props.onClick()

  // Render 2: verify 5 selects (format, style, filter, obsidianWriteMode=append, icsMode)
  stateCursor = 0
  const tree2 = renderDeep(mainSlot.component({ ...injected, t }))
  const dialog = findAll(tree2, n => n.props?.className === 'dt-root dt-export-popover')[0]
  assert.ok(dialog)
  const selects = findAll(dialog, n => n.type === 'select')
  assert.equal(selects.length, 5, 'ExportFlyout should include Obsidian writeMode select alongside format/style/filter/icsMode')
  assert.equal(selects[3].props.value, 'append', 'Obsidian writeMode must default safely to append')

  // Click Download .md, Save to Obsidian, and Download .ics -> ALL must preserve tag: 'work' & safe writeMode: 'append'!
  const mdBtn = findAll(dialog, n => n.type === 'button' && n.children.includes('Download .md'))[0]
  const obsBtn = findAll(dialog, n => n.type === 'button' && n.children.includes('Save to Obsidian'))[0]
  const icsBtn = findAll(dialog, n => n.type === 'button' && n.children.includes('Download .ics'))[0]
  mdBtn.props.onClick()
  obsBtn.props.onClick()
  icsBtn.props.onClick()
  await new Promise(r => setTimeout(r, 15))

  assert.equal(exportCalls.length, 3)
  assert.equal(exportCalls[0].tag, 'work', 'Download .md must preserve activeTag')
  assert.equal(exportCalls[1].tag, 'work', 'Save to Obsidian must preserve activeTag')
  assert.equal(exportCalls[1].writeMode, 'append', 'Save to Obsidian must default to safe append')
  assert.equal(exportCalls[2].tag, 'work', 'Download .ics must preserve activeTag')

  for (const dispose of effects) dispose()
})

test('DailyTasksStore midnight rollover timer advances today/selectedDate and SettingsPage form submission preserves dismissedRollover', async () => {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const scheduledTimers = []
  const settingsPosts = []
  let fakeNow = new Date(2026, 11, 10, 23, 59, 55) // 5 seconds before midnight on 2026-12-10

  const { plugin } = loadClientModule(source, {
    setTimeout: (fn, delay) => {
      const handle = { fn, delay, cleared: false }
      scheduledTimers.push(handle)
      return handle
    },
    clearTimeout: (handle) => {
      if (handle && typeof handle === 'object') handle.cleared = true
    },
    fetch: async (url, init) => {
      if (String(url).includes('/api/daily-tasks/settings') && init?.method === 'POST') {
        const body = JSON.parse(init.body)
        settingsPosts.push(body)
        return { ok: true, status: 200, json: async () => ({ ok: true, settings: { ...body.settings, dismissedRollover: '2026-12-10|keepme' } }) }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          day: {
            dateKey: '2026-12-11',
            today: '2026-12-11',
            revision: 0,
            counts: { total: 0, open: 0, done: 0, highPriorityOpen: 0 },
            items: [],
            rolloverCandidate: null,
          },
          settings: {},
        }),
      }
    },
  })

  const registeredSlots = []
  const effects = []
  const locales = new Map()
  const ctx = {
    effect(fn) { const c = fn(); if (typeof c === 'function') effects.push(c); return c },
    locale: { register(ns, d) { locales.set(ns, d); return () => {} }, bind(ns) { return k => locales.get(ns)?.en?.[k] ?? k } },
    slots: { inject: (_n, f) => f(), register(meta, component) { registeredSlots.push({ meta, component }); return () => {} } },
    get: () => undefined,
  }
  plugin.apply(ctx)

  const settingsSlot = registeredSlots.find(s => s.meta.name === 'plugins.bundle.config')
  const { store } = settingsSlot.meta.inject()

  // 1. Midnight rollover timer test
  store.nowImpl = () => fakeNow
  store.setState(prev => ({
    ...prev,
    today: '2026-12-10',
    selectedDate: '2026-12-10',
    monthKey: '2026-12',
    settings: { ...prev.settings, dismissedRollover: '2026-12-10|keepme' },
  }))
  scheduledTimers.length = 0
  store.scheduleMidnightRollover()
  assert.equal(scheduledTimers.length, 1)
  assert.ok(scheduledTimers[0].delay >= 5000 && scheduledTimers[0].delay <= 7000, `Expected ~6s until 00:00:01, got ${scheduledTimers[0].delay}ms`)

  // Advance clock past midnight and fire the scheduled timer
  fakeNow = new Date(2026, 11, 11, 0, 0, 2)
  scheduledTimers[0].fn()
  assert.equal(store.getSnapshot().today, '2026-12-11')
  assert.equal(store.getSnapshot().selectedDate, '2026-12-11')

  // 2. Rendered DailyTasksSettingsPage form submit must NOT send `dismissedRollover` in patch!
  const t = ctx.locale.bind('dailyTasks')
  const settingsTree = renderDeep(settingsSlot.component({ store, t, view: 'full' }))
  const form = findAll(settingsTree, n => n.type === 'form')[0]
  assert.ok(form)
  await form.props.onSubmit({ preventDefault() {} })
  assert.equal(settingsPosts.length, 1)
  assert.equal('dismissedRollover' in settingsPosts[0].settings, false, 'Settings form submit must omit internal dismissedRollover field')

  for (const dispose of effects) dispose()
})

test('plugin locale metadata conforms to DeepSeek Harness meta.title / meta.description / meta.detail contract', async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.version, '0.3.0')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-api-gateway'))
  assert.equal(pkg.files.includes('docs'), false, 'package.json:files must omit docs')
  assert.ok(pkg.scripts.check.includes('core/transport/follow.js'))
  assert.ok(pkg.scripts.check.includes('core/transport/typert.js'))

  for (const lang of ['en', 'ru']) {
    const raw = JSON.parse(await readFile(join(ROOT, 'locale', `${lang}.json`), 'utf8'))
    assert.ok(raw.meta && typeof raw.meta === 'object')
    assert.ok(typeof raw.meta.title === 'string' && raw.meta.title.trim().length > 0)
    assert.ok(!raw.meta.title.startsWith('@'))
    assert.ok(typeof raw.meta.description === 'string' && raw.meta.description.trim().length > 0)
    assert.ok(typeof raw.meta.detail === 'string' && raw.meta.detail.trim().length > 0)
    const detailText = await readFile(join(ROOT, raw.meta.detail), 'utf8')
    assert.ok(detailText.trim().length > 0)
  }

  const iconSvg = await readFile(join(ROOT, 'icon.svg'), 'utf8')
  assert.match(iconSvg, /<svg\b/)
  assert.equal(/currentColor/i.test(iconSvg), false)
})

test('Remote baseline, pending edits, stale generations, month coalescing and teardown', async () => {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const pending = []
  const effects = []
  const registeredSlots = []
  let sinks
  let disposed = 0
  const { plugin } = loadClientModule(source, {
    testFollow(handlers) {
      sinks = handlers
      return async () => { await Promise.resolve(); disposed++ }
    },
    fetch: (url, init) => new Promise(resolve => {
      pending.push({ url, init, reply: data => resolve({ ok: true, json: async () => ({ ok: true, ...data }) }) })
    }),
  })
  plugin.apply({
    effect(fn) { const result = fn(); if (typeof result === 'function') effects.push(result) },
    locale: { register: () => () => {}, bind: () => key => key },
    slots: { inject: (_name, cb) => cb(), register(meta) { registeredSlots.push(meta); return () => {} } },
    get: () => undefined,
  })
  const { store } = registeredSlots.find(meta => meta.name === 'main').inject()
  const date = '2026-12-10'
  const baseline = () => sinks.baseline({ type: 'baseline', payload: { today: date } })
  const change = revision => sinks.update({
    type: 'day.updated',
    payload: { dateKey: date, revision, counts: { total: 1, done: 0, open: 1 } },
  })
  const snapshot = revision => ({
    day: { dateKey: date, today: date, revision, items: [{ id: 'a', title: 'A', status: 'open' }], counts: { total: 1 } },
    settings: { defaultCopyFormat: 'bullets' },
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))

  assert.equal(pending.length, 0)
  baseline()
  assert.equal(pending.length, 1)
  const old = pending.shift()
  baseline()
  const current = pending.shift()
  for (let revision = 2; revision <= 100; revision++) change(revision)
  assert.equal(pending.length, 0)
  current.reply(snapshot(1))
  await settle()
  assert.equal(store.getSnapshot().dayByDate[date], undefined, 'do not publish an obsolete snapshot')
  assert.equal(pending.length, 1, 'a burst during the initial read should need only one follow-up')
  sinks.update({ type: 'settings.updated', payload: { settings: { defaultCopyFormat: 'numbered' } } })
  pending.shift().reply(snapshot(100))
  await settle()
  old.reply(snapshot(0))
  await settle()
  assert.equal(store.getSnapshot().dayByDate[date].revision, 100)
  assert.equal(store.getSnapshot().settings.defaultCopyFormat, 'numbered')
  assert.equal(store.getSnapshot().loading, false)

  store.setHistoryVisible(true)
  void store.loadMonth()
  assert.equal(pending.length, 1)
  assert.match(pending[0].url, /days\?month=2026-12/)
  change(100)
  pending.shift().reply({ days: [{ dateKey: date, total: 12 }] })
  await settle()
  assert.equal(pending.length, 1)
  assert.equal(store.getSnapshot().daysByMonth['2026-12'], undefined)
  pending.shift().reply({ days: [{ dateKey: date, total: 1 }] })
  await settle()
  assert.equal(store.getSnapshot().daysByMonth['2026-12'][0].total, 1)

  const read = store.loadDay(date)
  const write = store.toggleTask(date, store.getSnapshot().dayByDate[date].items[0])
  pending.shift().reply(snapshot(100))
  await read
  assert.equal(store.getSnapshot().dayByDate[date].items[0].status, 'done', 'GET cannot undo optimistic toggle')
  assert.equal(pending.length, 1)
  const result = snapshot(101)
  result.day.items[0].status = 'done'
  pending.shift().reply(result)
  await write
  assert.equal(store.getSnapshot().dayByDate[date].revision, 101)

  store.setHistoryVisible(false)
  const src = '2026-12-09'
  const sourceDay = { ...snapshot(4).day, dateKey: src }
  const copying = store.copyOrMoveToDate(src, date, { id: 'a', title: 'A' })
  await settle()
  change(102)
  change(103)
  pending.shift().reply({ sourceDay, targetDay: snapshot(102).day })
  await copying
  assert.equal(store.getSnapshot().dayByDate[date].revision, 101, 'obsolete copy reply must not publish')
  assert.equal(store.getSnapshot().dayByDate[src], undefined, 'copy leaves the source alone')
  assert.equal(pending.length, 1)
  pending.shift().reply(snapshot(103))
  await settle()
  assert.equal(store.getSnapshot().dayByDate[date].revision, 103)

  const moving = store.copyOrMoveToDate(src, date, { id: 'a', title: 'A' }, false)
  await settle()
  baseline()
  assert.equal(pending.length, 1, 'baseline awaits both reserved dates')
  pending.shift().reply({ sourceDay, targetDay: snapshot(104).day })
  await moving
  assert.equal(store.getSnapshot().dayByDate[date].revision, 103, 'pre-reconnect POST must not publish')
  assert.equal(pending.length, 2)
  for (const read of pending.splice(0)) {
    read.reply(read.url.includes(src) ? { day: { ...sourceDay, revision: 6 } } : snapshot(105))
  }
  await settle()
  assert.equal(store.getSnapshot().dayByDate[date].revision, 105)
  assert.equal(store.getSnapshot().dayByDate[src].revision, 6)

  sinks.failed(new Error('stream ended'))
  assert.equal(store.getSnapshot().streamConnected, false)
  assert.equal(store.getSnapshot().toast.kind, 'error')
  for (const dispose of effects) await dispose()
  await store.dispose()
  assert.equal(disposed, 1)
  change(102)
  baseline()
  assert.equal(pending.length, 0)
})

test('rollover.move and rollover.copy i18n keys match semantics in EN/RU and UI buttons', async () => {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const { plugin } = loadClientModule(source)
  const locales = new Map()
  const registeredSlots = []
  const effects = []
  const ctx = {
    effect(fn) { const c = fn(); if (typeof c === 'function') effects.push(c); return c },
    locale: {
      register(ns, d) { locales.set(ns, d); return () => {} },
      bind(ns) { return k => locales.get(ns)?.en?.[k] ?? k },
    },
    slots: { inject: (_n, f) => f(), register(meta, component) { registeredSlots.push({ meta, component }); return () => {} } },
    get: () => undefined,
  }
  plugin.apply(ctx)
  const { en, ru } = locales.get('dailyTasks')
  assert.equal(en['rollover.move'], 'Carry over to today')
  assert.equal(en['rollover.copy'], 'Keep copy')
  assert.equal(ru['rollover.move'], 'Перенести на сегодня')
  assert.equal(ru['rollover.copy'], 'Оставить копии')

  const mainSlot = registeredSlots.find(s => s.meta.name === 'main')
  const injected = mainSlot.meta.inject()
  const rolloverModes = []
  injected.store.rollover = async (_from, _to, mode) => { rolloverModes.push(mode); return null }
  injected.store.setState(prev => ({
    ...prev,
    today: '2026-12-06',
    selectedDate: '2026-12-06',
    dayByDate: {
      '2026-12-06': {
        dateKey: '2026-12-06', today: '2026-12-06', revision: 1,
        counts: { total: 0, open: 0, done: 0 }, items: [],
        rolloverCandidate: { fromDate: '2026-12-05', fromDates: ['2026-12-05'], count: 1, titles: ['Carry'] },
      },
    },
  }))
  const tree = renderDeep(mainSlot.component({ ...injected, t: ctx.locale.bind('dailyTasks') }))
  const banner = findAll(tree, n => n.props?.className === 'dt-rollover')[0]
  const buttons = findAll(banner, n => n.type === 'button')
  assert.equal(buttons[0].children.includes('Carry over to today'), true)
  assert.equal(buttons[1].children.includes('Keep copy'), true)
  buttons[0].props.onClick()
  buttons[1].props.onClick()
  assert.deepEqual(rolloverModes, ['move', 'copy'])
  for (const dispose of effects) dispose()
})

test('remote Web prefers navigator.clipboard before Host Mac JXA fallback and cleans up deduplicated style tag on dispose', async () => {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const stylesById = new Map()
  const appendedStyles = []
  const exportPayloads = []
  let browserWrites = 0
  let browserShouldFail = false

  const doc = {
    getElementById: id => stylesById.get(id) ?? null,
    createElement: (tag) => {
      const attrs = new Map()
      return {
        tagName: String(tag).toUpperCase(),
        id: '',
        textContent: '',
        setAttribute(k, v) { attrs.set(k, v) },
        getAttribute(k) { return attrs.get(k) ?? null },
        remove() { if (stylesById.get(this.id) === this) stylesById.delete(this.id) },
      }
    },
    head: { appendChild(el) { stylesById.set(el.id, el); appendedStyles.push(el) } },
  }

  const { plugin } = loadClientModule(source, {
    document: doc,
    location: { protocol: 'https:', hostname: 'remote.example' },
    navigator: {
      clipboard: {
        writeText: async () => {
          if (browserShouldFail) throw new Error('denied')
          browserWrites += 1
        },
      },
    },
    fetch: async (url, init) => {
      if (String(url).includes('/api/daily-tasks/export')) {
        const body = JSON.parse(init.body)
        exportPayloads.push(body)
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            export: {
              itemCount: 1,
              format: 'bullets',
              strikeStyle: 'unicode',
              plain: '- Task 1',
              html: null,
              clipboard: body.copyToClipboard ? { copied: true, backend: 'macos-pbcopy' } : null,
            },
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          day: { dateKey: '2026-12-06', today: '2026-12-06', revision: 0, counts: { total: 0, open: 0, done: 0 }, items: [] },
          settings: {},
        }),
      }
    },
  })

  const registeredSlots = []
  const effects = []
  const ctx = {
    effect(fn) { const c = fn(); if (typeof c === 'function') effects.push(c); return c },
    locale: { register: () => () => {}, bind: () => k => k },
    slots: { inject: (_n, f) => f(), register(meta, component) { registeredSlots.push({ meta, component }); return () => {} } },
    get: () => undefined,
  }
  plugin.apply(ctx)
  assert.equal(appendedStyles.length, 1)
  assert.equal(appendedStyles[0].id, 'dsh-daily-tasks-styles')

  const { store } = registeredSlots.find(s => s.meta.name === 'main').meta.inject()
  await store.copyListToClipboard({ date: '2026-12-06', format: 'bullets', strikeStyle: 'unicode' })
  assert.equal(browserWrites, 1, 'remote Web must write via navigator.clipboard first')
  assert.equal(exportPayloads.length, 1)
  assert.equal(exportPayloads[0].copyToClipboard, false, 'remote Web must not invoke Host JXA when browser clipboard succeeds')

  browserShouldFail = true
  await store.copyListToClipboard({ date: '2026-12-06', format: 'bullets', strikeStyle: 'unicode' })
  assert.equal(exportPayloads.length, 3)
  assert.equal(exportPayloads[1].copyToClipboard, false)
  assert.equal(exportPayloads[2].copyToClipboard, true, 'must fall back to Host clipboard only when browser clipboard fails')

  for (const dispose of [...effects].reverse()) await dispose?.()
  assert.equal(stylesById.has('dsh-daily-tasks-styles'), false, 'dispose must remove <style id="dsh-daily-tasks-styles">')
})
