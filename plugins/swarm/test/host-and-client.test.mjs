import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import * as swarmPlugin from '../index.js'
import { createSwarmRuntime } from '../index.js'
import { executeSwarmCommand } from '../core/agent/commands.js'
import { frames } from '../core/transport/follow.js'
import { API_ROUTES } from '../core/transport/http-controller.js'
import { InMemorySwarmRepository } from '../core/storage/repository.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(__dirname, '..')

test('createSwarmRuntime provides dshSwarm, registers HTTP routes, slash commands, and Typert stream frames', async () => {
  const registeredRoutes = new Map()
  const registeredCommands = new Map()
  const providedServices = new Map()
  const registeredTools = []

  const ctx = {
    get(name) {
      if (name === 'connection') {
        return {
          fetch: {
            register(route) {
              registeredRoutes.set(route.path, route)
              return () => registeredRoutes.delete(route.path)
            },
          },
        }
      }
      if (name === 'tools') {
        return {
          include(reg) {
            registeredTools.push(...reg.getAll())
            return () => {}
          },
        }
      }
      if (name === 'commands') {
        return {
          register(spec) {
            registeredCommands.set(spec.name, spec)
            return () => registeredCommands.delete(spec.name)
          },
        }
      }
      return undefined
    },
    provide(name, impl) {
      providedServices.set(name, impl)
    },
    on() {
      return () => {}
    },
  }

  const runtime = await createSwarmRuntime(ctx, { monitorEnabled: false }, {
    repository: new InMemorySwarmRepository({ initialSettings: { monitorEnabled: false } }),
  })

  assert.ok(providedServices.has('dshSwarm'))
  const dshSwarm = providedServices.get('dshSwarm')
  assert.equal(typeof dshSwarm.createSwarm, 'function')
  assert.equal(typeof dshSwarm.postMessage, 'function')
  assert.equal(typeof dshSwarm.readBoard, 'function')
  assert.equal(typeof dshSwarm.getSwarm, 'function')
  assert.equal(typeof dshSwarm.stopSwarm, 'function')

  // Verify all HTTP endpoints exist
  for (const path of Object.values(API_ROUTES)) {
    assert.ok(registeredRoutes.has(path), `Missing HTTP route ${path}`)
  }

  // Test HTTP /member + /post + /board + /swarms
  const createRes = await registeredRoutes.get(API_ROUTES.MEMBER).fetch(new Request('http://dsh.internal/api/dsh-swarm/member', {
    method: 'POST',
    body: JSON.stringify({ action: 'createSwarm', title: 'HTTP Test' }),
  }))
  assert.equal(createRes.status, 201)
  const createBody = await createRes.json()
  assert.equal(createBody.ok, true)

  const postRes = await registeredRoutes.get(API_ROUTES.POST).fetch(new Request('http://dsh.internal/api/dsh-swarm/post', {
    method: 'POST',
    body: JSON.stringify({ swarmId: createBody.swarm.id, author: 'coordinator', text: 'Hello HTTP' }),
  }))
  assert.equal(postRes.status, 201)

  const boardRes = await registeredRoutes.get(API_ROUTES.BOARD).fetch(new Request(`http://dsh.internal/api/dsh-swarm/board?swarmId=${createBody.swarm.id}`))
  const boardJson = await boardRes.json()
  assert.equal(boardJson.board.posts.length, 1)

  // Test slash command handler
  assert.ok(registeredCommands.has('swarm'))
  const cmdStart = await executeSwarmCommand(runtime.service, {
    rawInput: 'Refactor modules',
    agent: { id: 'sess-cmd' },
  })
  assert.equal(cmdStart.kind, 'success')
  assert.ok(cmdStart.text.includes('Swarm'))

  const cmdBoard = await executeSwarmCommand(runtime.service, {
    rawInput: 'board',
    agent: { id: 'sess-cmd' },
  })
  assert.ok(cmdBoard.text.includes('Refactor modules'))

  const cmdStop = await executeSwarmCommand(runtime.service, {
    rawInput: 'stop',
    agent: { id: 'sess-cmd' },
  })
  assert.ok(cmdStop.text.includes('Stopped Swarm'))

  // Test Typert follow stream emits baseline + live board.post delta
  const ac = new AbortController()
  const gen = frames(runtime.service.eventBus, () => runtime.service.getSnapshot(), ac.signal)
  const first = await gen.next()
  assert.equal(first.value.type, 'baseline')
  await runtime.service.postMessage({ author: 'coordinator', text: 'stream event' })
  const second = await gen.next()
  assert.equal(second.value.type, 'board.post')
  ac.abort()
  await gen.return()

  await runtime.dispose()
})

test('client.js registers collision-free UI slots (17, 58, 98, 49) and satisfies EN/RU parity', async () => {
  const clientSrc = readFileSync(join(PLUGIN_ROOT, 'client.js'), 'utf8')
  assert.ok(/\/\* DSH_REMOTE_CLIENT \*\/[\s\S]*\/\* END_DSH_REMOTE_CLIENT \*\//.test(clientSrc))

  let registeredPlugin = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) { registeredPlugin = mod },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }
  vm.runInNewContext(clientSrc, sandbox)
  assert.ok(registeredPlugin && registeredPlugin.id === '@local/dsh-swarm')

  const pluginDef = registeredPlugin.factory((id) => {
    if (id === 'react') {
      return {
        createElement: (type, props, ...children) => ({ type, props, children }),
        Fragment: Symbol('Fragment'),
        useCallback: fn => fn,
        useEffect: () => {},
        useMemo: fn => fn(),
        useRef: val => ({ current: val }),
        useState: init => [typeof init === 'function' ? init() : init, () => {}],
      }
    }
    if (id === 'zod') {
      const chain = () => {
        const node = {
          int: () => node,
          nonnegative: () => node,
          min: () => node,
          max: () => node,
          optional: () => node,
          nonoptional: () => node,
          parse: v => v,
        }
        return node
      }
      return { z: { strictObject: chain, number: chain, string: chain, record: chain, json: chain } }
    }
    if (id === '@deepseek-ai/dsh-api-gateway/client') return {}
    return {}
  })

  const slotsRegistered = []
  const localeMap = {}
  const cleanups = []
  const clientCtx = {
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => {}
    },
    locale: {
      register(ns, dicts) { localeMap[ns] = dicts; return () => {} },
      bind: () => key => key,
    },
    slots: {
      inject(_slot, fn) { fn() },
      register(meta, component) {
        slotsRegistered.push({ meta, component })
        return () => {}
      },
    },
    remote: { $mount: async () => () => {}, $stream: () => ({}) },
    get: () => undefined,
    inject: () => {},
  }

  pluginDef.apply(clientCtx)

  const sidebar = slotsRegistered.find(s => s.meta.name === 'sidebar.panellist')
  assert.equal(sidebar?.meta?.order, 17)

  const overlays = slotsRegistered.filter(s => s.meta.name === 'shell.overlay').map(s => s.meta.order)
  assert.ok(overlays.includes(58))
  assert.ok(overlays.includes(98))

  const settingsSec = slotsRegistered.find(s => s.meta.name === 'settings.section')
  assert.equal(settingsSec?.meta?.order, 49)

  assert.ok(slotsRegistered.some(s => s.meta.name === 'sidebar.right.pane.tab'))
  assert.ok(slotsRegistered.some(s => s.meta.name === 'conversation.session.header.utilities'))

  // EN/RU locale parity inside runtime bundle
  const enKeys = Object.keys(localeMap.swarm.en).sort()
  const ruKeys = Object.keys(localeMap.swarm.ru).sort()
  assert.deepEqual(enKeys, ruKeys)

  for (const fn of cleanups) await Promise.resolve(fn()).catch(() => {})
})

test('swarm headless activation succeeds with inject=[] when storageDomain and connection are absent (including real Cordis 4.3.0)', async () => {
  assert.deepEqual(swarmPlugin.inject, [])

  // Minimal headless mock without storageDomain, connection, or tools
  const headlessRuntime = await createSwarmRuntime({
    provide() {},
    get: () => undefined,
  }, { monitorEnabled: false })
  const created = await headlessRuntime.service.createSwarm({ title: 'Headless Swarm', monitorEnabled: false })
  assert.ok(created.id)
  await headlessRuntime.dispose()

  // Real Cordis 4.3.0 headless boot test when running inside DSH runtime
  const cordisPath = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/cordis/lib/index.mjs'
  if (existsSync(cordisPath) && process.versions.electron) {
    const { Context, FiberState } = await import(cordisPath)
    const root = new Context()
    const fork = root.plugin(swarmPlugin, { monitorEnabled: false })
    await root.start()
    await fork.ready
    assert.equal(fork.state, FiberState.ACTIVE)
    const svc = root.get('dshSwarm')
    assert.ok(svc, 'ctx.get("dshSwarm") must be registered in headless Cordis without storageDomain or connection')
    const sw = await svc.createSwarm({ title: 'Cordis Headless', monitorEnabled: false })
    assert.equal(sw.title, 'Cordis Headless')
    await root.stop()
  }
})
