/**
 * Regression: Host fiber crashed with
 *   cannot get property "connection" without inject
 *
 * In the real profile `connection` (@deepseek-ai/dsh-client-connection, inject =
 * ["credentials"]) activates AFTER `web`, `tools` and `systemPrompt`, so when this
 * plugin's apply() runs (inject = ['web']) `ctx.get('connection')` is still undefined.
 * The old guard fell through to `ctx.connection`, which the Cordis proxy refuses for a
 * service outside the fiber's inject list. The plain-object ctx mocks used elsewhere
 * cannot express that, so this suite models the Cordis 4.1.0 semantics explicitly:
 *
 *  - `ctx.get(name)` is strict: it returns the service only while the providing fiber
 *    is ACTIVE, otherwise `undefined` (cordis/lib/index.js ReflectService._getImpl).
 *  - reading `ctx[name]` for a service outside this fiber's inject list throws
 *    `cannot get property "<name>" without inject` (ReflectService.handler.get).
 *  - `ctx.inject([name], cb)` starts a child fiber whose callback runs once `name` is
 *    active (provide() notifies dependents only from an active fiber).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, inject as PLUGIN_INJECT } from '../index.js'
import { API_ROUTES } from '../core/http-controller.js'
import { PROMPT_SECTION_NAME, registerWebSmartTools } from '../core/tools.js'
import { SMART_SEARCH_PROVIDER_ID } from '../core/search-provider.js'
import { SMART_FETCH_PROVIDER_ID } from '../core/fetch-provider.js'

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

const OPTIONAL_SERVICES = ['tools', 'systemPrompt', 'connection']
const ROUTE_COUNT = Object.keys(API_ROUTES).length

function isSpecialProperty(prop) {
  return typeof prop === 'symbol'
    || prop === 'prototype'
    || prop === 'then'
    || prop.startsWith('_')
    || parseInt(prop, 10).toString() === prop
}

/**
 * Build a Host context that behaves like a Cordis 4.1.0 plugin fiber.
 * @param {{ active?: string[] }} [options] services whose providing fiber is already active
 */
function createStrictCordisHost({ active = [] } = {}) {
  const activeServices = new Set(active)
  const searchProviders = new Map()
  const fetchProviders = new Map()
  const tools = new Map()
  const routes = new Map()
  const promptSections = []
  const rootEffects = []
  const forks = []
  /** services that are not active yet -> queued inject callbacks */
  const waiting = new Map()

  const services = {
    web: {
      searchProviders,
      fetchProviders,
      registerSearchProvider(provider) {
        searchProviders.set(provider.id, provider)
        return () => searchProviders.delete(provider.id)
      },
      registerFetchProvider(provider) {
        fetchProviders.set(provider.id, provider)
        return () => fetchProviders.delete(provider.id)
      },
      listProviders: () => ({ search: [...searchProviders.keys()], fetch: [...fetchProviders.keys()] }),
      getActiveSelection: () => ({ search: SMART_SEARCH_PROVIDER_ID, fetch: SMART_FETCH_PROVIDER_ID }),
    },
    tools: {
      include(source) {
        const defs = source.getAll()
        for (const def of defs) {
          if (tools.has(def.name)) throw new Error(`Duplicate tool: ${def.name}`)
          tools.set(def.name, def)
        }
        return () => { for (const def of defs) tools.delete(def.name) }
      },
    },
    systemPrompt: {
      section(def) {
        promptSections.push(def)
        return () => {
          const idx = promptSections.indexOf(def)
          if (idx >= 0) promptSections.splice(idx, 1)
        }
      },
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    },
  }

  function makeCtx(injectList, ownEffects) {
    const base = {
      fiber: { entry: undefined },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      get(name) {
        return activeServices.has(name) ? services[name] : undefined
      },
      effect(factory) {
        const cleanup = factory()
        if (typeof cleanup === 'function') ownEffects.push(cleanup)
      },
      inject(deps, callback) {
        const list = Array.isArray(deps) ? deps : Object.keys(deps ?? {})
        const childEffects = []
        const childCtx = makeCtx(list, childEffects)
        const pendingDeps = list.filter(dep => !activeServices.has(dep))
        const fork = {
          pendingDeps,
          dispose() {
            for (const dep of fork.pendingDeps) {
              const queue = waiting.get(dep)
              if (!queue) continue
              for (let i = queue.length - 1; i >= 0; i--) {
                if (queue[i].fork === fork) queue.splice(i, 1)
              }
              if (queue.length === 0) waiting.delete(dep)
            }
            fork.pendingDeps = []
            for (const cleanup of childEffects.splice(0).reverse()) cleanup()
            return Promise.resolve()
          },
        }
        forks.push(fork)
        if (pendingDeps.length === 0) {
          callback(childCtx)
          return fork
        }
        for (const dep of pendingDeps) {
          if (!waiting.has(dep)) waiting.set(dep, [])
          waiting.get(dep).push({ ctx: childCtx, callback, fork })
        }
        return fork
      },
    }
    const ctx = new Proxy(base, {
      get(target, prop) {
        if (isSpecialProperty(prop)) return Reflect.get(target, prop)
        if (Reflect.has(target, prop)) return Reflect.get(target, prop)
        if (injectList.includes(prop)) {
          if (activeServices.has(prop)) return services[prop]
          throw new Error(`cannot get required service "${prop}" in inactive context`)
        }
        throw new Error(`cannot get property "${prop}" without inject`)
      },
    })
    base.root = ctx
    return ctx
  }

  const ctx = makeCtx(PLUGIN_INJECT, rootEffects)

  return {
    ctx,
    searchProviders,
    fetchProviders,
    tools,
    routes,
    promptSections,
    rootEffects,
    forks,
    /** the providing fiber of `name` becomes active -> queued inject callbacks run */
    activate(name) {
      activeServices.add(name)
      const queue = waiting.get(name)
      waiting.delete(name)
      for (const item of queue ?? []) {
        item.fork.pendingDeps = item.fork.pendingDeps.filter(dep => dep !== name)
        item.callback(item.ctx)
      }
    },
    isActive: name => activeServices.has(name),
  }
}

test('strict ctx models Cordis: strict get() and the inject-less property trap', () => {
  const host = createStrictCordisHost({ active: ['web'] })
  assert.deepEqual(PLUGIN_INJECT, ['web'])
  assert.equal(host.ctx.get('web'), host.ctx.web)
  assert.equal(host.ctx.get('connection'), undefined)
  assert.throws(() => host.ctx.connection, /cannot get property "connection" without inject/)

  // Even once the provider is active the plugin fiber still may not read the property:
  // only `get()` or an injected child context can reach it.
  host.activate('connection')
  assert.equal(host.ctx.get('connection')?.fetch.register.length, 1)
  assert.throws(() => host.ctx.connection, /cannot get property "connection" without inject/)
})

test('apply() survives the profile activation order: connection activates after web/tools/systemPrompt', async () => {
  const tmpDir = makeTempDir('dsh-web-smart-inject-order-')
  const host = createStrictCordisHost({ active: ['web', 'tools', 'systemPrompt'] })
  try {
    await apply(host.ctx, { cache: { persistDir: tmpDir } })

    // The fiber is live: eager bindings and providers are registered at once ...
    assert.ok(host.searchProviders.has(SMART_SEARCH_PROVIDER_ID))
    assert.ok(host.fetchProviders.has(SMART_FETCH_PROVIDER_ID))
    assert.ok(host.tools.has('web_extract'))
    assert.equal(host.promptSections.length, 1)
    assert.equal(host.promptSections[0].name, PROMPT_SECTION_NAME)
    assert.equal(host.rootEffects.length, 1)
    // ... and the HTTP routes wait for `connection` instead of crashing the fiber.
    assert.equal(host.routes.size, 0)
    assert.equal(host.forks.length, 1)

    host.activate('connection')
    assert.equal(host.routes.size, ROUTE_COUNT)
    for (const routePath of Object.values(API_ROUTES)) assert.ok(host.routes.has(routePath), routePath)

    await host.rootEffects[0]()
    assert.equal(host.routes.size, 0)
    assert.equal(host.searchProviders.size, 0)
    assert.equal(host.fetchProviders.size, 0)
    assert.equal(host.tools.size, 0)
    assert.equal(host.promptSections.length, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('apply() binds every optional service eagerly when all are already active', async () => {
  const tmpDir = makeTempDir('dsh-web-smart-inject-eager-')
  const host = createStrictCordisHost({ active: ['web', ...OPTIONAL_SERVICES] })
  try {
    await apply(host.ctx, { cache: { persistDir: tmpDir } })
    assert.equal(host.routes.size, ROUTE_COUNT)
    assert.ok(host.tools.has('web_extract'))
    assert.equal(host.promptSections.length, 1)
    assert.ok(host.searchProviders.has(SMART_SEARCH_PROVIDER_ID))
    assert.equal(host.forks.length, 0, 'no deferred inject fiber is needed')

    await host.rootEffects[0]()
    assert.equal(host.routes.size, 0)
    assert.equal(host.searchProviders.size, 0)
    assert.equal(host.tools.size, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('apply() stays live in a partial profile without connection and binds late services once active', async () => {
  const tmpDir = makeTempDir('dsh-web-smart-inject-partial-')
  const host = createStrictCordisHost({ active: ['web'] })
  try {
    await apply(host.ctx, { cache: { persistDir: tmpDir } })
    assert.ok(host.searchProviders.has(SMART_SEARCH_PROVIDER_ID))
    assert.ok(host.fetchProviders.has(SMART_FETCH_PROVIDER_ID))
    assert.equal(host.tools.size, 0)
    assert.equal(host.promptSections.length, 0)
    assert.equal(host.routes.size, 0)
    assert.equal(host.forks.length, OPTIONAL_SERVICES.length)

    host.activate('tools')
    assert.ok(host.tools.has('web_extract'))
    host.activate('systemPrompt')
    assert.equal(host.promptSections.length, 1)
    assert.equal(host.routes.size, 0)
    assert.equal(host.isActive('connection'), false)

    await host.rootEffects[0]()
    assert.equal(host.tools.size, 0)
    assert.equal(host.promptSections.length, 0)
    assert.equal(host.searchProviders.size, 0)

    // A late provider after disposal must not resurrect anything.
    host.activate('connection')
    assert.equal(host.routes.size, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('DSH 0.3 queries the live web_extract inclusion for each step and withdraws disabled entries', async () => {
  let enabled = false
  let source
  const getConfig = () => ({ extract: { enabled } })
  const ctx = { tools: { include(registry) { source = registry; return () => { source = undefined } } } }
  const dispose = registerWebSmartTools(ctx, {}, getConfig)
  const viewer = {}
  assert.deepEqual(source.getAll(viewer), [])
  assert.equal(source.get('web_extract', viewer), undefined)
  enabled = true
  const entry = source.get('web_extract', viewer)
  assert.equal(entry.name, 'web_extract')
  assert.equal(source.getAll(viewer)[0], entry)
  assert.equal(source.get('web_search', viewer), undefined)
  enabled = false
  assert.deepEqual(source.getAll(viewer), [])
  assert.equal(source.get('web_extract', viewer), undefined)
  await assert.rejects(entry.execute({ url: 'https://example.test', focus: 'fee' }),
    error => error.code === 'WEB_PROVIDER_UNAVAILABLE')
  dispose()
  assert.equal(source, undefined)
})
