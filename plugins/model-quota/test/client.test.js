import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

function expand(el) {
  if (!el || typeof el !== 'object') return el
  if (typeof el.type === 'function') return expand(el.type({ ...(el.props ?? {}), children: el.children }))
  return el
}

function findElement(raw, predicate) {
  const el = expand(raw)
  if (!el || typeof el !== 'object') return null
  if (predicate(el)) return el
  const children = Array.isArray(el.children) ? el.children : []
  for (const child of children) {
    if (Array.isArray(child)) {
      for (const nested of child) {
        const hit = findElement(nested, predicate)
        if (hit) return hit
      }
    } else {
      const hit = findElement(child, predicate)
      if (hit) return hit
    }
  }
  return null
}

function findAllElements(raw, predicate, out = []) {
  const el = expand(raw)
  if (!el || typeof el !== 'object') return out
  if (predicate(el)) out.push(el)
  const children = Array.isArray(el.children) ? el.children : []
  for (const child of children) {
    if (Array.isArray(child)) {
      for (const nested of child) findAllElements(nested, predicate, out)
    } else {
      findAllElements(child, predicate, out)
    }
  }
  return out
}

function collectText(raw) {
  const el = expand(raw)
  if (el === null || el === undefined || typeof el === 'boolean') return ''
  if (typeof el === 'string' || typeof el === 'number') return String(el)
  if (Array.isArray(el)) return el.map(collectText).join(' ')
  if (typeof el === 'object' && Array.isArray(el.children)) return el.children.map(collectText).join(' ')
  return ''
}

function mountClient(fetchImpl, {
  directorySelection = { provider: 'antigravity', model: 'gemini-4-neon' },
  lateModelDirectories = false,
  richDom = false,
} = {}) {
  const slots = new Map()
  const cleanups = []
  let injectCallback = null
  let intervalCount = 0
  const appendedStyles = []
  const winListeners = new Map()
  let resizeCallback = null

  const fakeAnchor = {
    isConnected: true,
    parentElement: { tagName: 'DIV' },
    getBoundingClientRect: () => ({ top: 600, bottom: 628, left: 720, right: 780 }),
    focus() {},
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: Symbol('Fragment'),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: () => ({ current: fakeAnchor }),
    useEffect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
  }

  const mdService = {
    directoryFor: () => ({
      store: {
        getSnapshot: () => ({
          current: directorySelection,
          groups: [
            { id: 'antigravity', name: 'Google Antigravity', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
            { id: 'zai-54', name: 'Z.AI GLM-5.4', models: [{ id: 'glm-5.4', name: 'GLM-5.4' }] },
          ],
        }),
        subscribe: () => () => {},
      },
    }),
  }

  const context = {
    locale: { register: () => () => {} },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    ...(lateModelDirectories ? {} : { modelDirectories: mdService }),
    inject: (_deps, fn) => {
      injectCallback = fn
      if (!lateModelDirectories) {
        fn({
          get: k => (k === 'modelDirectories' ? mdService : undefined),
          effect: (cb) => {
            const d = cb()
            if (typeof d === 'function') cleanups.push(d)
          },
        })
      }
      return { dispose() {} }
    },
    slots: {
      inject: (_name, action) => action(),
      register: ({ name }, render) => slots.set(name, render),
    },
  }

  const doc = {
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    ...(richDom
      ? {
          head: {
            appendChild(el) { appendedStyles.push(el) },
          },
          getElementById(id) { return appendedStyles.find(s => s.id === id) ?? null },
          createElement(tag) {
            return {
              tagName: tag.toUpperCase(),
              id: '',
              textContent: '',
              attrs: {},
              setAttribute(k, v) { this.attrs[k] = v },
              remove() {
                const idx = appendedStyles.indexOf(this)
                if (idx >= 0) appendedStyles.splice(idx, 1)
              },
            }
          },
        }
      : {}),
  }

  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    __ModuleLoader__: { load: ({ factory }) => factory(() => react).apply(context) },
    ...(richDom
      ? {
          addEventListener(name, fn) {
            if (!winListeners.has(name)) winListeners.set(name, new Set())
            winListeners.get(name).add(fn)
          },
          removeEventListener(name, fn) {
            winListeners.get(name)?.delete(fn)
          },
        }
      : {}),
  }

  const sandbox = {
    AbortController,
    URLSearchParams,
    setInterval: () => { intervalCount++; return intervalCount },
    clearInterval: () => {},
    document: doc,
    fetch: fetchImpl,
    window: win,
    ...(richDom
      ? {
          ResizeObserver: class {
            constructor(cb) { resizeCallback = cb }
            observe() {}
            disconnect() {}
          },
        }
      : {}),
  }

  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), sandbox)
  return {
    slots,
    fakeAnchor,
    appendedStyles,
    getIntervalCount: () => intervalCount,
    winListeners,
    triggerResize: () => resizeCallback?.(),
    injectLateModelDirectories() {
      injectCallback?.({
        get: k => (k === 'modelDirectories' ? mdService : undefined),
        effect: (cb) => {
          const d = cb()
          if (typeof d === 'function') cleanups.push(d)
        },
      })
    },
    dispose() {
      for (const fn of cleanups.splice(0)) {
        try { fn() } catch {}
      }
    },
  }
}

test('mounts in conversation.input.right (not sidebar), auto-refreshes via POST auto=1 on expand, and exposes icon-only Force Refresh (force=1)', async () => {
  const requests = []
  const sampleResponse = {
    status: 'ok',
    refreshing: false,
    fetchedAt: Date.now(),
    provider: { id: 'antigravity', name: 'Google Antigravity', adapter: 'antigravity', aliases: ['antigravity'] },
    availableProviders: [
      { id: 'antigravity', name: 'Google Antigravity', adapter: 'antigravity', aliases: ['antigravity'], summary: { tone: 'ok' } },
      { id: 'zai', name: 'Z.AI GLM', adapter: 'zai', aliases: ['zai', 'zai-54'], summary: { tone: 'critical' } },
    ],
    snapshot: {
      providerId: 'antigravity',
      adapter: 'antigravity',
      providerName: 'Google Antigravity',
      kind: 'windows',
      plan: 'Antigravity',
      activeGroup: 'Gemini Models',
      windows: [
        { id: 'g-5h', window: 'fiveHour', remainingPercent: 88, usedPercent: 12, used: null, cap: null, nextResetTime: Date.now() + 7200_000 },
        { id: 'g-1w', window: 'weekly', remainingPercent: 94, usedPercent: 6, used: null, cap: null, nextResetTime: Date.now() + 500_000_000 },
      ],
      secondaryGroups: [
        { id: '3p', name: 'Claude and GPT models', windows: [{ id: '3p-5h', window: 'fiveHour', remainingPercent: 100 }] },
      ],
      extras: [],
      summary: { mode: 'percent', remainingPercent: 88, tone: 'ok' },
    },
  }

  const { slots } = mountClient(async (url, opts) => {
    requests.push({ url: String(url), method: opts.method })
    return Response.json(sampleResponse)
  })

  // Must mount in composer toolbar, NOT sidebar!
  assert.ok(slots.has('conversation.input.right'))
  assert.ok(slots.has('shell.overlay'))
  assert.equal(slots.has('sidebar.footer.action'), false)

  const translate = (key, params) => {
    if (key === 'remaining') return `${params.percent}% left`
    if (key === 'resetsIn') return `Resets in ${params.duration}`
    if (key === 'forceRefresh') return 'Refresh now'
    return key
  }

  // Initial render triggers GET for the selected model.
  slots.get('conversation.input.right')({
    sessionId: 'sess-1',
    useProjection: () => ({ next: { provider: 'antigravity', model: 'gemini-4-neon' } }),
    t: translate,
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(requests.some(r => r.method === 'GET' && r.url.includes('provider=antigravity') && r.url.includes('model=gemini-4-neon')))

  // Re-render after data landed and verify compact ring + 88% button.
  const loadedTrigger = slots.get('conversation.input.right')({
    sessionId: 'sess-1',
    useProjection: () => ({ next: { provider: 'antigravity', model: 'gemini-4-neon' } }),
    t: translate,
  })
  const btn = findElement(loadedTrigger, el => el.type === 'button')
  assert.ok(btn)
  assert.ok(collectText(btn).includes('88%'))

  // Clicking opens popover AND triggers cooldown-guarded POST auto=1!
  btn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(requests.some(r => r.method === 'POST' && r.url.includes('provider=antigravity') && r.url.includes('auto=1')))

  // Render popover: verify details, NO bulky text Refresh button, and subtle icon-only Force Refresh button (`force=1`)!
  const popoverTree = slots.get('shell.overlay')({ t: translate })
  const text = collectText(popoverTree)
  assert.ok(text.includes('Google Antigravity'))
  assert.ok(text.includes('88% left'))
  assert.ok(text.includes('94% left'))
  assert.ok(text.includes('Claude and GPT models'))
  const textRefreshBtn = findElement(popoverTree, el => el.type === 'button' && /refresh|обновить/i.test(collectText(el)))
  assert.equal(textRefreshBtn, null, 'Text refresh button must remain absent')
  const forceBtn = findElement(popoverTree, el => el.type === 'button' && 'data-mq-force-refresh' in el.props)
  assert.ok(forceBtn, 'Icon-only Force Refresh button must be present')
  forceBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(requests.some(r => r.method === 'POST' && r.url.includes('provider=antigravity') && r.url.includes('force=1')))

  // Clicking the second subscription tab (Z.AI GLM) triggers POST auto=1!
  const zaiTab = findElement(popoverTree, el => el.type === 'button' && el.props.role === 'tab' && collectText(el).includes('Z.AI'))
  assert.ok(zaiTab)
  zaiTab.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(requests.some(r => r.method === 'POST' && r.url.includes('provider=zai') && r.url.includes('auto=1')))
})

test('hides cleanly in the composer input bar when the selected model provider is unsupported/unmetered', async () => {
  const { slots } = mountClient(
    async () => Response.json({ status: 'unsupported', snapshot: null, availableProviders: [] }),
    { directorySelection: { provider: 'gemini-api', model: 'gemini-4-neon' } },
  )
  const translate = k => k
  slots.get('conversation.input.right')({
    sessionId: 'sess-2',
    useProjection: () => ({ next: { provider: 'gemini-api', model: 'gemini-4-neon' } }),
    t: translate,
  })
  await new Promise(resolve => setImmediate(resolve))
  const second = slots.get('conversation.input.right')({
    sessionId: 'sess-2',
    useProjection: () => ({ next: { provider: 'gemini-api', model: 'gemini-4-neon' } }),
    t: translate,
  })
  assert.equal(second, null)
})

test('Hero screen without sessionId/selection resolves via GET without deadlocking, and sibling zai-54 highlights canonical zai tab', async () => {
  const requests = []
  const zaiResp = {
    status: 'ok',
    refreshing: false,
    fetchedAt: Date.now(),
    defaultSelection: { provider: 'zai-54', model: 'glm-5.4' },
    provider: { id: 'zai-54', name: 'Z.AI GLM-5.4', adapter: 'zai', aliases: ['zai', 'zai-54'] },
    availableProviders: [
      { id: 'zai', name: 'Z.AI GLM', adapter: 'zai', aliases: ['zai', 'zai-54'], summary: { tone: 'ok' } },
      { id: 'deepseek-official', name: 'DeepSeek API', adapter: 'deepseek', aliases: ['deepseek-official'], summary: { tone: 'ok' } },
    ],
    snapshot: {
      providerId: 'zai-54',
      adapter: 'zai',
      providerName: 'Z.AI GLM-5.4',
      kind: 'windows',
      plan: 'Pro',
      windows: [{ id: 'z-5h', window: 'fiveHour', remainingPercent: 72, usedPercent: 28, used: 28, cap: 100, nextResetTime: null }],
      secondaryGroups: [],
      extras: [],
      summary: { mode: 'percent', remainingPercent: 72, tone: 'ok' },
    },
  }

  const { slots } = mountClient(
    async (url, opts) => {
      requests.push({ url: String(url), method: opts.method })
      return Response.json(zaiResp)
    },
    { directorySelection: null, lateModelDirectories: true },
  )

  // Hero screen: no `sessionId`, `useProjection` returns undefined -> MUST NOT deadlock!
  slots.get('conversation.input.right')({ sessionId: undefined, useProjection: () => undefined, t: k => k })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(requests.some(r => r.method === 'GET' && r.url === '/api/model-quota'), 'Hero screen must fetch /api/model-quota immediately')

  // Next render picks up `defaultSelection: { provider: 'zai-54', model: 'glm-5.4' }`
  const heroTrigger = slots.get('conversation.input.right')({ sessionId: undefined, useProjection: () => undefined, t: k => k })
  await new Promise(resolve => setImmediate(resolve))
  const btn = findElement(heroTrigger, el => el.type === 'button')
  assert.ok(btn)
  btn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))

  const popTree = slots.get('shell.overlay')({ t: k => k })
  const tabs = findAllElements(popTree, el => el.type === 'button' && el.props.role === 'tab')
  const zaiTab = tabs.find(el => collectText(el).includes('Z.AI'))
  assert.ok(zaiTab, 'Z.AI tab must be rendered')
  assert.equal(zaiTab.props['aria-selected'], true, 'Sibling route zai-54 must highlight canonical zai tab via aliases!')

  // Clicking the ALREADY active Z.AI tab must NOT fire a redundant POST!
  const beforeClicks = requests.length
  zaiTab.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, beforeClicks, 'Clicking already-active aliased tab must be a no-op')
})

test('does NOT render simultaneous error + stale banner on client network error, renders Key spend for OpenRouter spend-only, and deduplicates styles/timers', async () => {
  let shouldFail = false
  const openRouterSpendResp = {
    status: 'ok',
    refreshing: false,
    fetchedAt: Date.now(),
    provider: { id: 'openrouter', name: 'OpenRouter', adapter: 'openrouter', aliases: ['openrouter'] },
    availableProviders: [{ id: 'openrouter', name: 'OpenRouter', adapter: 'openrouter', aliases: ['openrouter'], summary: { tone: 'neutral' } }],
    snapshot: {
      providerId: 'openrouter',
      adapter: 'openrouter',
      providerName: 'OpenRouter',
      kind: 'balance',
      plan: 'API Key Usage',
      balance: { available: true, currency: 'USD', total: null, spent: 4.25, mode: 'spend', formatted: '$4.25', breakdown: [] },
      windows: [],
      secondaryGroups: [],
      extras: [],
      summary: { mode: 'balance', balanceText: '$4.25', tone: 'neutral' },
    },
  }

  const client = mountClient(
    async () => {
      if (shouldFail) throw new Error('network down')
      return Response.json(openRouterSpendResp)
    },
    { directorySelection: { provider: 'openrouter', model: 'openai/gpt-5' }, richDom: true },
  )

  // Single deduplicated `<style>` injected into `document.head` & zero inline `<style>` tags in components!
  assert.equal(client.appendedStyles.length, 1)
  assert.equal(client.appendedStyles[0].id, 'dsh-model-quota-styles')

  const t = (k) => ({
    spendTitle: 'Key spend',
    balanceTitle: 'Available balance',
    'error.title': 'Could not read quota',
    'error.stale': 'Showing cached data.',
    'error.client': 'The Host is unreachable.',
    forceRefresh: 'Refresh now',
  }[k] ?? k)

  // Mount TWO trigger instances — must share ONE coordinated poll interval!
  const intervalsBefore = client.getIntervalCount()
  client.slots.get('conversation.input.right')({ sessionId: 's1', useProjection: () => ({ next: { provider: 'openrouter', model: 'openai/gpt-5' } }), t })
  client.slots.get('conversation.input.right')({ sessionId: 's2', useProjection: () => ({ next: { provider: 'openrouter', model: 'openai/gpt-5' } }), t })
  assert.equal(client.getIntervalCount(), intervalsBefore, 'Mounting multiple triggers must not spawn extra 60s poll intervals')
  await new Promise(resolve => setImmediate(resolve))

  const loaded = client.slots.get('conversation.input.right')({ sessionId: 's1', useProjection: () => ({ next: { provider: 'openrouter', model: 'openai/gpt-5' } }), t })
  // No inline `<style>` in trigger tree
  assert.equal(findElement(loaded, el => el.type === 'style'), null)
  const btn = findElement(loaded, el => el.type === 'button')
  assert.ok(btn.props.title.includes('Key spend: $4.25'))

  // Open popover while network fails -> keeps cached snapshot, shows ONLY stale warning (NOT error.title!)
  shouldFail = true
  btn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))

  const popTree = client.slots.get('shell.overlay')({ t })
  assert.equal(findElement(popTree, el => el.type === 'style'), null)
  const popText = collectText(popTree)
  assert.ok(popText.includes('Key spend'), 'OpenRouter spend-only must display Key spend, not Available balance')
  assert.equal(popText.includes('Available balance'), false)
  assert.ok(popText.includes('Showing cached data.'))
  assert.ok(popText.includes('The Host is unreachable.'))
  assert.equal(popText.includes('Could not read quota'), false, 'Must NOT show simultaneous big error header alongside stale banner!')

  // Disposal removes the injected `<style>` tag cleanly
  client.dispose()
  assert.equal(client.appendedStyles.length, 0)
})

test('Gateway Remote Stream live push updates active routes & clears stale tabs, respects host shortLabel, and exposes inline budget toggle', async () => {
  const requests = []
  let remoteStreamInstance = null
  let eventSourceOpened = false
  const slots = new Map()
  const cleanups = []
  const stateValues = []
  let stateCursor = 0

  const fakeAnchor = {
    isConnected: true,
    parentElement: {},
    getBoundingClientRect: () => ({ top: 550, bottom: 578, left: 700, right: 760 }),
    focus() {},
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: Symbol('Fragment'),
    useState: (initial) => {
      const idx = stateCursor++
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof initial === 'function' ? initial() : initial
      }
      return [stateValues[idx], (next) => {
        stateValues[idx] = typeof next === 'function' ? next(stateValues[idx]) : next
      }]
    },
    useRef: () => ({ current: fakeAnchor }),
    useEffect: (fn) => {
      const d = fn()
      if (typeof d === 'function') cleanups.push(d)
    },
  }

  class ForbiddenEventSource {
    constructor() {
      eventSourceOpened = true
      throw new Error('Client must not open HTTP EventSource on /api/model-quota')
    }
  }

  const fakeZod = {
    number: () => ({ int: () => ({ nonnegative: () => ({ parse: v => v }) }) }),
    string: () => ({ min: () => ({ max: () => ({ parse: v => v }) }) }),
    record: () => ({ parse: v => v }),
    json: () => ({}),
    strictObject: () => ({ parse: v => v }),
  }

  const fakeGateway = {
    RemoteStreamCarrierError: class RemoteStreamCarrierError extends Error {},
    RemoteSnapshotStream: class FakeRemoteSnapshotStream {
      constructor(stream, handlers) {
        this.stream = stream
        this.handlers = handlers
        this.closed = false
        this.controller = new AbortController()
      }
      start() {
        remoteStreamInstance = this
      }
      emit(type, payload) {
        if (this.closed) return
        if (type === 'hello' || type === 'baseline') {
          this.handlers.replace({ id: 0, type: 'baseline', payload })
        } else {
          this.handlers.update({ id: 1, type: 'update', payload })
        }
      }
      dispose() {
        this.closed = true
        this.controller.abort()
      }
    },
  }

  const openaiResp = {
    status: 'ok',
    refreshing: false,
    fetchedAt: Date.now(),
    provider: { id: 'openai', name: 'OpenAI API', shortLabel: 'OpenAI', adapter: 'openai', supportsBudget: true, aliases: ['openai'] },
    availableProviders: [
      { id: 'openai', name: 'OpenAI API', shortLabel: 'OpenAI', adapter: 'openai', supportsBudget: true, cacheKey: 'openai:https://api.openai.com:OPENAI_API_KEY', aliases: ['openai'], summary: { tone: 'neutral' } },
      { id: 'acme-cloud', name: 'Acme Super Cloud Provider', shortLabel: 'Acme', adapter: 'acme', aliases: ['acme-cloud'], summary: { tone: 'ok' } },
    ],
    snapshot: {
      providerId: 'openai',
      adapter: 'openai',
      providerName: 'OpenAI API',
      kind: 'balance',
      plan: 'OpenAI API',
      balance: { available: true, currency: 'USD', total: null, spent: 2.5, mode: 'spend', formatted: '$2.50', breakdown: [] },
      windows: [],
      secondaryGroups: [],
      extras: [],
      summary: { mode: 'balance', balanceText: '$2.50', tone: 'neutral' },
    },
  }

  const remoteServices = {}
  const remote = {
    async $mount() {
      remoteServices['remote.localModelQuotaStream'] = {
        async *follow(signal) {
          await new Promise((resolve) => {
            if (signal.aborted) resolve()
            else signal.addEventListener('abort', resolve, { once: true })
          })
        },
      }
      return async () => { delete remoteServices['remote.localModelQuotaStream'] }
    },
    $stream(spec) { return spec },
  }

  const context = {
    locale: { register: () => () => {} },
    remote,
    effect: (fn) => { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
    get: (k) => (k === 'remote' ? remote : remoteServices[k]),
    slots: {
      inject: (_n, action) => action(),
      register: ({ name }, render) => slots.set(name, render),
    },
  }

  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    AbortController,
    URLSearchParams,
    EventSource: ForbiddenEventSource,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} },
    fetch: async (url, opts) => {
      requests.push({ url: String(url), method: opts.method, headers: opts.headers, body: opts.body })
      return Response.json(openaiResp)
    },
    window: {
      innerWidth: 1200,
      innerHeight: 800,
      __ModuleLoader__: {
        load: ({ factory }) => factory((id) => {
          if (id === 'react') return react
          if (id === 'zod') return { z: fakeZod }
          if (id === '@deepseek-ai/dsh-api-gateway/client') return fakeGateway
          throw new Error(`unexpected require ${id}`)
        }).apply(context),
      },
    },
  })

  await new Promise(r => setImmediate(r))
  assert.equal(eventSourceOpened, false, 'Client must never open an HTTP EventSource on /api/model-quota')
  assert.ok(remoteStreamInstance, 'Client must open Gateway Remote Stream when ctx.remote is available')

  const renderTrigger = () => {
    stateCursor = 0
    return slots.get('conversation.input.right')({
      sessionId: 's-oa',
      useProjection: () => ({ next: { provider: 'openai', model: 'gpt-6.3-astra' } }),
      t: k => k,
    })
  }
  const renderPopover = () => {
    stateCursor = 10
    return slots.get('shell.overlay')({ t: k => k })
  }

  renderTrigger()
  await new Promise(r => setImmediate(r))
  const loadedBtn = findElement(renderTrigger(), el => el.type === 'button')
  await new Promise(r => setImmediate(r))
  assert.ok(loadedBtn)

  // Push Remote Stream update event -> client immediately fetches updated snapshot for tracked route!
  const beforePushFetches = requests.length
  remoteStreamInstance.emit('update', {
    type: 'telemetry',
    providerId: 'openai',
    cacheKey: 'openai:https://api.openai.com:OPENAI_API_KEY',
    availableProviders: openaiResp.availableProviders,
  })
  await new Promise(r => setImmediate(r))
  assert.ok(requests.length > beforePushFetches, 'Remote Stream update event must trigger immediate reload for matching active route')

  // Open popover -> verify agnostic host `shortLabel` ('Acme') AND inline budget button!
  loadedBtn.props.onClick()
  await new Promise(r => setImmediate(r))
  const popTree = renderPopover()
  const tabs = findAllElements(popTree, el => el.type === 'button' && el.props.role === 'tab')
  assert.ok(tabs.some(tab => collectText(tab).includes('Acme')), 'Tab must use Host-supplied shortLabel cleanly')

  const budgetToggle = findElement(popTree, el => el.type === 'button' && 'data-mq-budget-toggle' in el.props)
  assert.ok(budgetToggle, 'Budget-capable provider must show Set credit / budget button')

  // Baseline update with empty availableProviders must clear stale tabs!
  remoteStreamInstance.emit('baseline', { availableProviders: [] })
  const clearedPop = renderPopover()
  const tabsAfterClear = findAllElements(clearedPop, el => el.type === 'button' && el.props.role === 'tab')
  assert.equal(tabsAfterClear.length, 0, 'Empty availableProviders from Host must clear stale tabs')

  for (const d of cleanups) { try { d() } catch {} }
  await new Promise(r => setImmediate(r))
  assert.equal(remoteStreamInstance.closed, true, 'Dispose must close Remote Stream cleanly')
})

test('suppresses redundant 60s HTTP polls when remote stream is active and clamps popover on narrow/short viewports', async () => {
  const requests = []
  let pollCallback = null
  let remoteStreamInstance = null
  const slots = new Map()
  const cleanups = []

  const fakeAnchor = {
    isConnected: true,
    parentElement: {},
    getBoundingClientRect: () => ({ top: 140, bottom: 168, left: 240, right: 300 }),
    focus() {},
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: Symbol('Fragment'),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: () => ({ current: fakeAnchor }),
    useEffect: (fn) => { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
  }
  const fakeZod = {
    number: () => ({ int: () => ({ nonnegative: () => ({ parse: v => v }) }) }),
    string: () => ({ min: () => ({ max: () => ({ parse: v => v }) }) }),
    record: () => ({ parse: v => v }),
    json: () => ({}),
    strictObject: () => ({ parse: v => v }),
  }
  const fakeGateway = {
    RemoteStreamCarrierError: class RemoteStreamCarrierError extends Error {},
    RemoteSnapshotStream: class FakeRemoteSnapshotStream {
      constructor(stream, handlers) { this.handlers = handlers }
      start() { remoteStreamInstance = this }
      emit(type, payload) {
        if (type === 'baseline') this.handlers.replace({ id: 0, type: 'baseline', payload })
        else this.handlers.update({ id: 1, type: 'update', payload })
      }
      fail() { this.handlers.failed(new Error('stream dropped')) }
      dispose() {}
    },
  }

  const remoteServices = {}
  const remote = {
    async $mount() {
      remoteServices['remote.localModelQuotaStream'] = { async *follow() {} }
      return async () => {}
    },
    $stream(spec) { return spec },
  }
  const context = {
    locale: { register: () => () => {} },
    remote,
    effect: (fn) => { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
    get: (k) => (k === 'remote' ? remote : remoteServices[k]),
    slots: {
      inject: (_n, action) => action(),
      register: ({ name }, render) => slots.set(name, render),
    },
  }

  const resp = {
    status: 'ok',
    fetchedAt: Date.now(),
    provider: { id: 'openai', name: 'OpenAI API', adapter: 'openai', aliases: ['openai'] },
    availableProviders: [{ id: 'openai', name: 'OpenAI API', adapter: 'openai', aliases: ['openai'] }],
    snapshot: { providerId: 'openai', adapter: 'openai', providerName: 'OpenAI API', kind: 'balance', plan: 'API', balance: { available: true, currency: 'USD', total: null, spent: 1, mode: 'spend', formatted: '$1.00', breakdown: [] }, windows: [], secondaryGroups: [], extras: [], summary: { mode: 'balance', balanceText: '$1.00', tone: 'neutral' } },
  }

  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    AbortController,
    URLSearchParams,
    setInterval: (fn, ms) => { if (ms === 60_000) pollCallback = fn; return 1 },
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} },
    fetch: async (url, opts) => { requests.push({ url: String(url), method: opts.method }); return Response.json(resp) },
    window: {
      innerWidth: 320,
      innerHeight: 260,
      __ModuleLoader__: {
        load: ({ factory }) => factory((id) => {
          if (id === 'react') return react
          if (id === 'zod') return { z: fakeZod }
          if (id === '@deepseek-ai/dsh-api-gateway/client') return fakeGateway
          throw new Error(`unexpected ${id}`)
        }).apply(context),
      },
    },
  })

  await new Promise(r => setImmediate(r))
  slots.get('conversation.input.right')({
    sessionId: 's-poll',
    useProjection: () => ({ next: { provider: 'openai', model: 'gpt-6.3-astra' } }),
    t: k => k,
  })
  await new Promise(r => setImmediate(r))

  // Remote stream becomes healthy on baseline -> 60s timer poll MUST be suppressed!
  remoteStreamInstance.emit('baseline', { availableProviders: resp.availableProviders })
  const countBeforePoll = requests.length
  assert.ok(pollCallback)
  pollCallback()
  await new Promise(r => setImmediate(r))
  assert.equal(requests.length, countBeforePoll, '60s HTTP poll must be suppressed while remote stream is active')

  // When remote stream fails -> 60s timer poll resumes cleanly!
  remoteStreamInstance.fail()
  pollCallback()
  await new Promise(r => setImmediate(r))
  assert.ok(requests.length > countBeforePoll, '60s HTTP poll must resume when remote stream fails')

  // Open popover on narrow (320px) & short (260px) viewport -> verify no horizontal or vertical overflow
  const triggerTree = slots.get('conversation.input.right')({
    sessionId: 's-poll',
    useProjection: () => ({ next: { provider: 'openai', model: 'gpt-6.3-astra' } }),
    t: k => k,
  })
  const btn = findElement(triggerTree, el => el.type === 'button')
  btn.props.onClick()
  const popTree = slots.get('shell.overlay')({ t: k => k })
  const cardEl = findElement(popTree, el => el.props?.id === 'mq-quota-popover')
  assert.ok(cardEl)
  const leftPx = Number.parseFloat(cardEl.props.style.left)
  const widthPx = Number.parseFloat(cardEl.props.style.width)
  const maxHeightPx = Number.parseFloat(cardEl.props.style.maxHeight)
  assert.ok(widthPx <= 320 - 24, `width ${widthPx} must fit within 320px viewport`)
  assert.ok(leftPx >= 12 && leftPx + widthPx <= 320 - 12, `left=${leftPx} width=${widthPx} must not overflow 320px`)
  assert.ok(maxHeightPx <= 120, `maxHeight ${maxHeightPx} must fit available vertical space (never clamp up to 180)`)

  for (const d of cleanups) { try { d() } catch {} }
})
