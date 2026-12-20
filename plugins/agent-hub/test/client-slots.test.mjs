import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

test('client.js registers native Plugins and Models slots without polluting Settings nav', () => {
  const source = readFileSync(join(ROOT, 'client.js'), 'utf8')
  let loadedDef = null

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) {
          loadedDef = def
        },
      },
    },
    KeyboardEvent: class KeyboardEvent {
      constructor(type, init) {
        this.type = type
        this.key = init?.key
      }
    },
    document: {
      dispatched: [],
      dispatchEvent(ev) {
        this.dispatched.push(ev)
      },
    },
    fetch: async () => ({ ok: true, json: async () => ({ providers: [], presets: [] }) }),
  }

  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(loadedDef, 'client.js should register via window.__ModuleLoader__.load')
  assert.equal(loadedDef.id, '@local/dsh-agent-hub')

  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useCallback: fn => fn,
    useEffect: () => {},
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }

  const plugin = loadedDef.factory((mod) => {
    if (mod === 'react') return mockReact
    throw new Error(`Unexpected require(${mod})`)
  })

  const registeredSlots = []
  const registeredLocales = []
  const openedBundles = []

  const ctx = {
    effect(fn) {
      fn()
    },
    locale: {
      register(ns, dicts) {
        registeredLocales.push({ ns, langs: Object.keys(dicts).sort() })
      },
      bind(ns) {
        return key => `${ns}:${key}`
      },
    },
    slots: {
      inject(slotName, fn) {
        fn()
      },
      register(opts, component) {
        registeredSlots.push({ opts, component })
      },
    },
    get(service) {
      if (service === 'pluginNavigation') {
        return { openBundle: name => openedBundles.push(name) }
      }
      return undefined
    },
  }

  plugin.apply(ctx)

  // Locale registered for EN and RU
  assert.equal(registeredLocales.length, 1)
  assert.deepEqual(registeredLocales[0], { ns: 'agent-hub', langs: ['en', 'ru'] })

  // Exact slot set: bundle.config + bundle.activation + models.footer (no settings.section)
  const slotNames = registeredSlots.map(s => s.opts.name)
  assert.deepEqual(slotNames, [
    'plugins.bundle.config',
    'plugins.bundle.activation',
    'settings.models.footer',
  ])

  const bundleConfig = registeredSlots.find(s => s.opts.name === 'plugins.bundle.config')
  assert.equal(bundleConfig.opts.key, '@local/dsh-agent-hub')
  assert.equal(bundleConfig.opts.locale, 'agent-hub')

  const activation = registeredSlots.find(s => s.opts.name === 'plugins.bundle.activation')
  assert.equal(activation.opts.key, '@local/dsh-agent-hub')
  assert.equal(activation.opts.locale, 'agent-hub')

  const modelsFooter = registeredSlots.find(s => s.opts.name === 'settings.models.footer')
  assert.equal(modelsFooter.opts.id, 'agent-hub')
  assert.equal(modelsFooter.opts.locale, 'agent-hub')

  // Clicking "Open in Plugins" closes Settings (Escape) and navigates directly to the bundle
  const footerInjected = modelsFooter.opts.inject()
  assert.equal(footerInjected.hasPluginNavigation(), true)
  footerInjected.openPluginConfig()
  assert.equal(sandbox.document.dispatched.length, 1)
  assert.equal(sandbox.document.dispatched[0].key, 'Escape')
  assert.deepEqual(openedBundles, ['@local/dsh-agent-hub'])
})

test('client.js store polls during running/verifying login, refreshes on window focus, and stops on completion', async () => {
  const source = readFileSync(join(ROOT, 'client.js'), 'utf8')
  let loadedDef = null

  let pollTicks = []
  let clearedTimers = 0
  const windowListeners = new Map()
  const docListeners = new Map()
  let getCount = 0
  let currentProviders = [
    { id: 'codex', displayName: 'OpenAI Codex', driver: 'codex', enabled: false, loginArgs: ['login'], login: { status: 'idle' } },
  ]

  const sandbox = {
    window: {
      __ModuleLoader__: { load(def) { loadedDef = def } },
      addEventListener(type, fn) { windowListeners.set(type, fn) },
      removeEventListener(type, fn) { if (windowListeners.get(type) === fn) windowListeners.delete(type) },
    },
    document: {
      visibilityState: 'visible',
      addEventListener(type, fn) { docListeners.set(type, fn) },
      removeEventListener(type, fn) { if (docListeners.get(type) === fn) docListeners.delete(type) },
    },
    KeyboardEvent: class {},
    setInterval(fn) {
      const id = { fn, cleared: false }
      pollTicks.push(id)
      return id
    },
    clearInterval(id) {
      if (id) id.cleared = true
      clearedTimers += 1
    },
    fetch: async (_url, init) => {
      if (init?.method === 'POST') {
        currentProviders = [
          { id: 'codex', displayName: 'OpenAI Codex', driver: 'codex', enabled: false, loginArgs: ['login'], login: { status: 'running' } },
        ]
        return { ok: true, json: async () => ({ ok: true, state: { providers: currentProviders } }) }
      }
      getCount += 1
      if (getCount === 1) {
        currentProviders = [
          { id: 'codex', displayName: 'OpenAI Codex', driver: 'codex', enabled: false, loginArgs: ['login'], login: { status: 'verifying' } },
        ]
      } else {
        currentProviders = [
          {
            id: 'codex',
            displayName: 'OpenAI Codex',
            driver: 'codex',
            enabled: true,
            loginArgs: ['login'],
            probe: { ok: true, status: 'connected', latencyMs: 42 },
            login: { status: 'completed' },
          },
        ]
      }
      return { ok: true, json: async () => ({ providers: currentProviders }) }
    },
  }

  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useCallback: fn => fn,
    useEffect: () => {},
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }
  const plugin = loadedDef.factory(() => mockReact)
  let registeredDicts = null
  const slots = []
  const cleanups = []

  plugin.apply({
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
    },
    locale: {
      register(_ns, dicts) { registeredDicts = dicts },
      bind: () => key => registeredDicts.en[key] ?? key,
    },
    slots: {
      inject(_name, fn) { fn() },
      register(opts, component) { slots.push({ opts, component }) },
    },
    get: () => undefined,
  })

  // Confirm EN collapse label is no longer the confusing "Done"
  assert.equal(registeredDicts.en.collapse, 'Hide')
  assert.equal(registeredDicts.ru.collapse, 'Свернуть')

  const { store } = slots.find(s => s.opts.name === 'settings.models.footer').opts.inject()
  const snapshots = []
  const unsub = store.subscribe(snap => snapshots.push(snap))

  // Starting login activates polling + window focus listener
  await store.act({ action: 'start-login', id: 'codex' })
  assert.equal(pollTicks.length, 1)
  assert.equal(pollTicks[0].cleared, false)
  assert.equal(windowListeners.has('focus'), true)

  // Window focus triggers immediate refresh (verifying -> still polling)
  windowListeners.get('focus')()
  await new Promise(r => setImmediate(r))
  assert.equal(getCount, 1)
  assert.equal(store.getSnapshot().data.providers[0].login.status, 'verifying')
  assert.equal(pollTicks[0].cleared, false)

  // Next poll tick receives completed + enabled -> stops polling and detaches listeners!
  pollTicks[0].fn()
  await new Promise(r => setImmediate(r))
  assert.equal(getCount, 2)
  assert.equal(store.getSnapshot().data.providers[0].login.status, 'completed')
  assert.equal(store.getSnapshot().data.providers[0].enabled, true)
  assert.equal(pollTicks[0].cleared, true)
  assert.equal(clearedTimers, 1)
  assert.equal(windowListeners.has('focus'), false)

  unsub()
  for (const c of cleanups) c()
})

test('client.js ModelsFooterSection renders accurate Sign in / Signing in / Signed in states without confusing Done button', async () => {
  const source = readFileSync(join(ROOT, 'client.js'), 'utf8')
  let loadedDef = null

  const providers = [
    { id: 'codex-idle', displayName: 'Codex Idle', driver: 'codex', enabled: false, loginArgs: ['login'], login: { status: 'idle' } },
    { id: 'codex-running', displayName: 'Codex Running', driver: 'codex', enabled: false, loginArgs: ['login'], login: { status: 'running', url: 'https://auth.example' } },
    { id: 'codex-signed', displayName: 'Codex Signed', driver: 'codex', enabled: false, loginArgs: ['login'], probe: { ok: true, status: 'connected', latencyMs: 30 }, login: { status: 'completed' } },
  ]

  const sandbox = {
    window: { __ModuleLoader__: { load(def) { loadedDef = def } } },
    document: {},
    KeyboardEvent: class {},
    fetch: async () => ({ ok: true, json: async () => ({ providers, presets: [] }) }),
  }

  vm.runInNewContext(source, sandbox, { filename: 'client.js' })

  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useCallback: fn => fn,
    useEffect: () => {},
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }

  const plugin = loadedDef.factory(() => mockReact)
  let dicts = null
  const slots = []
  plugin.apply({
    effect(fn) { fn() },
    locale: {
      register(_ns, d) { dicts = d },
      bind: () => key => dicts.en[key] ?? key,
    },
    slots: {
      inject(_n, fn) { fn() },
      register(opts, component) { slots.push({ opts, component }) },
    },
    get: () => undefined,
  })

  const footerSlot = slots.find(s => s.opts.name === 'settings.models.footer')
  const injected = footerSlot.opts.inject()
  await injected.store.load()

  const expandTree = (node) => {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expandTree)
    if (typeof node.type === 'function') {
      return expandTree(node.type({ ...(node.props || {}), children: node.children }))
    }
    return { ...node, children: (node.children || []).map(expandTree) }
  }

  const collectText = (node, out = []) => {
    if (typeof node === 'string') out.push(node)
    else if (Array.isArray(node)) node.forEach(c => collectText(c, out))
    else if (node && typeof node === 'object') collectText(node.children, out)
    return out
  }

  const collectButtons = (node, out = []) => {
    if (Array.isArray(node)) node.forEach(c => collectButtons(c, out))
    else if (node && typeof node === 'object') {
      if (node.type === 'button') out.push({ props: node.props, text: collectText(node.children).join('') })
      collectButtons(node.children, out)
    }
    return out
  }

  const tree = expandTree(footerSlot.component({
    ...injected,
    t: key => dicts.en[key] ?? key,
  }))
  const texts = collectText(tree)
  const buttons = collectButtons(tree)

  // Idle disabled provider has enabled Sign in button
  assert.ok(buttons.some(b => b.text === 'Sign in' && !b.props.disabled))
  // Running provider shows disabled Signing in… button and status chip
  assert.ok(buttons.some(b => b.text === 'Signing in…' && b.props.disabled))
  // Already-signed-in disabled provider shows "Signed in" chip and does NOT render another Sign in button
  assert.ok(texts.includes('Signed in'))
  assert.equal(buttons.filter(b => b.text === 'Sign in').length, 1)
  // No confusing "Done" button anywhere
  assert.equal(buttons.some(b => b.text === 'Done'), false)
})

test('client.js store also polls briefly while live catalogRefreshing is active and stops once live models arrive', async () => {
  const source = readFileSync(join(ROOT, 'client.js'), 'utf8')
  let loadedDef = null
  const pollTicks = []
  let clearedTimers = 0
  let getCount = 0

  const sandbox = {
    window: {
      __ModuleLoader__: { load(def) { loadedDef = def } },
      addEventListener() {},
      removeEventListener() {},
    },
    document: {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    KeyboardEvent: class {},
    setInterval(fn) {
      const id = { fn, cleared: false }
      pollTicks.push(id)
      return id
    },
    clearInterval(id) {
      if (id) id.cleared = true
      clearedTimers += 1
    },
    fetch: async (_url, init) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            providers: [{
              id: 'codex',
              displayName: 'OpenAI Codex',
              driver: 'codex',
              enabled: true,
              live: { modelCount: 4, catalogSource: 'fallback', catalogRefreshing: true },
            }],
          }),
        }
      }
      getCount += 1
      return {
        ok: true,
        json: async () => ({
          providers: [{
            id: 'codex',
            displayName: 'OpenAI Codex',
            driver: 'codex',
            enabled: true,
            live: { modelCount: 8, catalogSource: 'live', catalogRefreshing: false },
          }],
        }),
      }
    },
  }

  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useCallback: fn => fn,
    useEffect: () => {},
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }
  const plugin = loadedDef.factory(() => mockReact)
  const slots = []
  plugin.apply({
    effect(fn) { fn() },
    locale: { register() {}, bind: () => k => k },
    slots: { inject(_n, fn) { fn() }, register(opts, component) { slots.push({ opts, component }) } },
    get: () => undefined,
  })

  const { store } = slots.find(s => s.opts.name === 'settings.models.footer').opts.inject()
  const unsub = store.subscribe(() => {})

  await store.act({ action: 'toggle-provider', id: 'codex', enabled: true })
  assert.equal(pollTicks.length, 1)
  assert.equal(pollTicks[0].cleared, false)

  pollTicks[0].fn()
  await new Promise(r => setImmediate(r))
  assert.equal(getCount, 1)
  assert.equal(store.getSnapshot().data.providers[0].live.modelCount, 8)
  assert.equal(store.getSnapshot().data.providers[0].live.catalogSource, 'live')
  assert.equal(pollTicks[0].cleared, true)
  assert.equal(clearedTimers, 1)
  unsub()
})

test('client.js implements EN/RU locale parity, per-provider busy refcounting, quote-aware CLI args, env parsing with =, and delete confirmation', async () => {
  const source = readFileSync(join(ROOT, 'client.js'), 'utf8')
  let loadedDef = null
  const pendingPosts = []

  const providers = [
    {
      id: 'antigravity',
      displayName: 'Google Antigravity',
      driver: 'acp',
      enabled: true,
      roles: { orchestrator: true, subagent: true },
      command: '/usr/bin/agy',
      args: ['acp', '--sandbox'],
      permissions: 'auto',
      subagentPermission: 'allow',
      includeClaude: true,
      subagentMcpServers: true,
      apiKeyEnv: 'AGY_KEY',
      credential: { configured: true, masked: '••••' },
    },
    {
      id: 'codex',
      displayName: 'OpenAI Codex',
      driver: 'codex',
      enabled: true,
      roles: { orchestrator: true, subagent: true },
      command: '/usr/bin/codex',
      args: ['app-server', '--stdio'],
      permissions: 'auto',
      permissionMode: 'never',
    },
  ]

  const sandbox = {
    window: { __ModuleLoader__: { load(def) { loadedDef = def } } },
    document: {},
    KeyboardEvent: class {},
    fetch: async (_url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body)
        return new Promise((resolve) => {
          pendingPosts.push({
            body,
            finish: () => resolve({ ok: true, json: async () => ({ ok: true, state: { providers } }) }),
          })
        })
      }
      return { ok: true, json: async () => ({ providers, presets: [] }) }
    },
  }

  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useCallback: fn => fn,
    useEffect: () => {},
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }
  const plugin = loadedDef.factory(() => mockReact)
  let dicts = null
  const slots = []
  plugin.apply({
    effect(fn) { fn() },
    locale: {
      register(_ns, d) { dicts = d },
      bind: () => key => dicts.en[key] ?? key,
    },
    slots: {
      inject(_n, fn) { fn() },
      register(opts, component) { slots.push({ opts, component }) },
    },
    get: () => undefined,
  })

  // 1. Strict EN/RU locale key parity
  assert.deepEqual(Object.keys(dicts.en).sort(), Object.keys(dicts.ru).sort())
  assert.ok(dicts.en.confirmRemove && dicts.ru.confirmRemove)
  assert.ok(dicts.en.permissions && dicts.ru.permissions)
  assert.ok(dicts.en.mcpServersJson && dicts.ru.mcpServersJson)

  const { store } = slots.find(s => s.opts.name === 'plugins.bundle.config').opts.inject()
  await store.load()

  // 2. Quote-aware CLI arg parsing & round-trip formatting
  const parsedArgs = [...store.helpers.parseCliArgs(`--flag "hello world" 'single quoted' path\\ with\\ space --eq="a=b"`)]
  assert.deepEqual(parsedArgs, ['--flag', 'hello world', 'single quoted', 'path with space', '--eq=a=b'])
  const formatted = store.helpers.formatCliArgs(parsedArgs)
  assert.deepEqual([...store.helpers.parseCliArgs(formatted)], parsedArgs)

  // 3. Env lines parsing preserves '=' inside values (e.g. base64 tokens)
  const parsedEnv = { ...store.helpers.parseEnvLines('# comment\nTOKEN=abc=def==\nPLAIN=123\nINVALID_LINE\n') }
  assert.deepEqual(parsedEnv, { TOKEN: 'abc=def==', PLAIN: '123' })
  assert.equal(store.helpers.formatEnvLines(parsedEnv), 'TOKEN=abc=def==\nPLAIN=123')

  // 4. Per-provider busy refcounting (including save-key attributed via busyId) does NOT freeze sibling rows!
  const p1 = store.act({ action: 'probe', id: 'antigravity' })
  const p2 = store.act({ action: 'save-key', ref: 'AGY_KEY', value: 'sk-1' }, { busyId: 'antigravity' })
  assert.equal(store.isProviderBusy('antigravity'), true)
  assert.equal(store.isProviderBusy('codex'), false)
  assert.equal(store.getSnapshot().globalBusy, false)

  // Finishing only one of the two overlapping actions keeps antigravity busy until both settle!
  pendingPosts[0].finish()
  await p1
  assert.equal(store.isProviderBusy('antigravity'), true)
  assert.equal(store.isProviderBusy('codex'), false)

  pendingPosts[1].finish()
  await p2
  assert.equal(store.isProviderBusy('antigravity'), false)

  // Global action (probe all) marks all providers busy
  const pAll = store.act({ action: 'probe' })
  assert.equal(store.getSnapshot().globalBusy, true)
  assert.equal(store.isProviderBusy('antigravity'), true)
  assert.equal(store.isProviderBusy('codex'), true)
  pendingPosts[2].finish()
  await pAll
  assert.equal(store.getSnapshot().globalBusy, false)
  assert.equal(store.isProviderBusy('codex'), false)
})

test('a late poll cannot undo a saved /go toggle or detach the next refresh', async () => {
  const source = readFileSync(join(ROOT, 'client.js'), 'utf8')
  let definition, store
  const reads = []
  const reply = data => ({ok:true, json:async () => data})
  vm.runInNewContext(source, {
    window:{__ModuleLoader__:{load(def) { definition = def }}},
    fetch:(_url, init) => {
      if (init.method === 'POST') {
        const {goalAlias} = JSON.parse(init.body)
        const state = {providers:[], goalAlias}
        return Promise.resolve(reply(goalAlias ? state : {state}))
      }
      const next = Promise.withResolvers()
      reads.push(next)
      return next.promise
    },
  })
  definition.factory(() => ({})).apply({
    effect(fn) { fn() },
    locale:{register(){}, bind:() => k => k},
    slots:{
      inject(_slot, fn) { fn() },
      register(opts) { if (opts.name === 'plugins.bundle.config') store = opts.inject().store },
    },
  })
  for (const goalAlias of [true,false]) {
    const stale = store.load(goalAlias)
    const previous = reads.at(-1)
    await store.act({action:'update-delegation', goalAlias})
    assert.equal(store.getSnapshot().loading, false)
    const fresh = store.load()
    const current = reads.at(-1)
    assert.notEqual(current, previous)
    if (goalAlias) previous.resolve(reply({providers:[],goalAlias:false}))
    else previous.reject(new Error('old refresh failed'))
    assert.equal((await stale).goalAlias, goalAlias)
    assert.equal(store.getSnapshot().data.goalAlias, goalAlias)
    assert.equal(store.getSnapshot().loading, true)
    assert.equal(store.getSnapshot().error, null)
    const coalesced = store.load(true)
    assert.equal(reads.at(-1), current)
    current.resolve(reply({providers:[],goalAlias,refreshed:true}))
    await Promise.all([fresh,coalesced])
    assert.equal(store.getSnapshot().data.refreshed, true)
    assert.equal(store.getSnapshot().loading, false)
  }
})
