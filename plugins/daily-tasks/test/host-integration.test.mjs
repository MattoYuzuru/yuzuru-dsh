import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, createDailyTasksRuntime, inject as hostInject } from '../index.js'
import { frames } from '../core/transport/follow.js'
import { API_ROUTES } from '../core/transport/http-controller.js'
import { HostClipboardBridge } from '../core/export/macos-bridge.js'
import { ValidationError } from '../core/domain/errors.js'

const SUPPORTED_SCHEMA_KEYS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties',
  'items', 'enum', 'const', 'description', 'title', 'default', 'examples',
])
const VALID_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null'])

/**
 * Mirrors `@deepseek-ai/dsh-tools/src/json-schema.ts` `assertSupportedJsonSchema` 1:1.
 */
function assertStrictDshSchema(node, path = 'root') {
  assert.equal(typeof node, 'object', `${path} must be object`)
  assert.ok(node !== null && !Array.isArray(node), `${path} must be plain object`)
  for (const key of Object.keys(node)) {
    assert.ok(SUPPORTED_SCHEMA_KEYS.has(key), `Unsupported DSH JSON Schema keyword "${key}" at ${path}`)
  }
  if (node.type !== undefined) {
    assert.ok(VALID_TYPES.has(node.type), `Invalid type "${node.type}" at ${path}`)
    assert.equal(node.oneOf, undefined, `${path} must not combine type and oneOf`)
  }
  if (node.additionalProperties !== undefined) {
    assert.equal(typeof node.additionalProperties, 'boolean', `${path}.additionalProperties must be boolean`)
    assert.equal(node.type, 'object', `${path}.additionalProperties only valid on object`)
  }
  if (node.properties !== undefined) {
    assert.equal(node.type, 'object', `${path}.properties only valid on object`)
    for (const [prop, child] of Object.entries(node.properties)) {
      assertStrictDshSchema(child, `${path}.properties.${prop}`)
    }
  }
  if (node.required !== undefined) {
    assert.equal(node.type, 'object', `${path}.required only valid on object`)
    assert.ok(Array.isArray(node.required), `${path}.required must be array`)
    for (const reqKey of node.required) {
      assert.ok(node.properties && Object.hasOwn(node.properties, reqKey), `${path}.required "${reqKey}" missing from properties`)
    }
  }
  if (node.items !== undefined) {
    assert.equal(node.type, 'array', `${path}.items only valid on array`)
    assertStrictDshSchema(node.items, `${path}.items`)
  }
  if (node.enum !== undefined) {
    assert.ok(SCALAR_TYPES.has(node.type), `${path}.enum only valid on scalar type`)
    assert.ok(Array.isArray(node.enum) && node.enum.length > 0, `${path}.enum must be non-empty array`)
  }
  if (node.const !== undefined) {
    assert.ok(SCALAR_TYPES.has(node.type), `${path}.const only valid on scalar type`)
  }
  if (node.oneOf !== undefined) {
    assert.ok(Array.isArray(node.oneOf) && node.oneOf.length >= 2, `${path}.oneOf needs >=2 branches`)
    node.oneOf.forEach((branch, idx) => assertStrictDshSchema(branch, `${path}.oneOf[${idx}]`))
  }
}

function createMockHostCtx() {
  const routes = new Map()
  const tools = new Map()
  const sections = []
  const commands = new Map()

  const ctx = {
    connection: {
      fetch: {
        register(route) {
          assert.ok(route.path.startsWith('/api/'), `Route must start with /api/: ${route.path}`)
          for (const method of route.methods) {
            assert.ok(['GET', 'POST'].includes(method), `DSH fetch routes only allow GET/POST, got ${method}`)
          }
          assert.equal(routes.has(route.path), false, `Duplicate route registration: ${route.path}`)
          routes.set(route.path, route)
          return () => { routes.delete(route.path) }
        },
      },
    },
    tools: {
      register(def) {
        assert.equal(tools.has(def.name), false, `Duplicate tool registration: ${def.name}`)
        tools.set(def.name, def)
        return () => { tools.delete(def.name) }
      },
      get(name, _scope, toolSet) {
        if (toolSet !== undefined) return toolSet.has(name) ? tools.get(name) : undefined
        return tools.get(name)
      },
    },
    systemPrompt: {
      section(def) {
        assert.equal(sections.some(s => s.name === def.name), false, `Duplicate prompt section: ${def.name}`)
        sections.push(def)
        return () => {
          const idx = sections.indexOf(def)
          if (idx >= 0) sections.splice(idx, 1)
        }
      },
    },
    commands: {
      register(def) {
        assert.equal(commands.has(def.name), false, `Duplicate command registration: ${def.name}`)
        commands.set(def.name, def)
        return () => { commands.delete(def.name) }
      },
    },
    workingDirectory: {
      get: () => '/tmp/projects/deepseek-harness',
    },
    get(serviceName) {
      return ctx[serviceName]
    },
  }

  async function request(pathWithQuery, { method = 'GET', body, signal } = {}) {
    const url = new URL(pathWithQuery, 'http://dsh.internal')
    const route = routes.get(url.pathname)
    assert.ok(route, `No route registered for ${url.pathname}`)
    assert.ok(route.methods.includes(method), `Method ${method} not allowed on ${url.pathname}`)
    const req = new Request(url, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    })
    return route.fetch(req)
  }

  return { ctx, routes, tools, sections, commands, request }
}

/**
 * Strict Cordis 4.2 Proxy context that THROWS `cannot get property <name> without inject`
 * whenever code accesses an uninjected property directly instead of using `ctx.get(name)`.
 */
function createStrictCordisHostCtx({ activeServices = {}, injected = new Set(hostInject) } = {}) {
  const effects = []
  const childForks = []

  const makeCtx = (allowedSet) => {
    const base = {
      fiber: { id: 'test-fiber' },
      get(name) {
        return activeServices[name]
      },
      effect(fn) {
        const clean = fn()
        if (typeof clean === 'function') effects.push(clean)
        return clean
      },
      inject(deps, cb) {
        const depList = Array.isArray(deps) ? deps : Object.keys(deps)
        const childAllowed = new Set([...allowedSet, ...depList])
        let disposed = false
        let childCleanups = []
        const fork = {
          deps: depList,
          activate() {
            if (disposed) return
            if (depList.every(d => activeServices[d])) {
              const childCtx = makeCtx(childAllowed)
              const prevEffect = childCtx.effect
              childCtx.effect = (fn) => {
                const c = fn()
                if (typeof c === 'function') childCleanups.push(c)
                return c
              }
              cb(childCtx)
              childCtx.effect = prevEffect
            }
          },
          dispose() {
            if (disposed) return
            disposed = true
            for (const c of [...childCleanups].reverse()) c()
            childCleanups = []
          },
        }
        childForks.push(fork)
        fork.activate()
        return fork
      },
    }

    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop in target || typeof prop === 'symbol') {
          return Reflect.get(target, prop, receiver)
        }
        if (!allowedSet.has(String(prop))) {
          throw new Error(`cannot get property ${String(prop)} without inject`)
        }
        return activeServices[String(prop)]
      },
    })
  }

  const rootCtx = makeCtx(injected)
  return {
    ctx: rootCtx,
    activateService(name, impl) {
      activeServices[name] = impl
      for (const fork of childForks) {
        if (fork.deps.includes(name)) fork.activate()
      }
    },
    disposeAll() {
      for (const clean of [...effects].reverse()) clean()
    },
  }
}

test('Host runtime registers 3 strict DSH tools within <=3600 char budget, toolStep-gated prompt, slash commands, HTTP routes, and live domain updates', async () => {
  const { ctx, routes, tools, sections, commands, request } = createMockHostCtx()
  const copiedPayloads = []
  const clipboardBridge = new HostClipboardBridge({
    platform: 'darwin',
    runner: async (cmd, _args, stdin) => {
      copiedPayloads.push({ cmd, stdin })
      return { code: 0 }
    },
  })

  const fixedNow = new Date(2026, 11, 6, 10, 0, 0)
  const runtime = await createDailyTasksRuntime(ctx, {}, {
    clipboardBridge,
    clock: () => fixedNow,
    pruneDelayMs: null,
  })

  try {
    // 1. All 6 exact HTTP routes registered
    for (const path of Object.values(API_ROUTES)) {
      assert.ok(routes.has(path), `Missing route ${path}`)
    }

    // 2. 3 consolidated tools strictly obey DSH JsonSchemaNode subset + compact token budget
    assert.deepEqual([...tools.keys()].sort(), [
      'daily_tasks_export',
      'daily_tasks_list',
      'daily_tasks_update',
    ])
    let schemaChars = 0
    for (const def of tools.values()) {
      assertStrictDshSchema(def.parameters, `${def.name}.parameters`)
      assertStrictDshSchema(def.output.schema, `${def.name}.output.schema`)
      assert.equal(typeof def.output.render, 'function')
      assert.equal(typeof def.presentCall, 'function')
      const callView = def.presentCall({})
      assert.equal(callView.card, 'generic')
      assert.ok(typeof callView.title === 'string' && callView.title.length > 0)
      schemaChars += JSON.stringify({ name: def.name, description: def.description, parameters: def.parameters }).length
    }

    // 3. Static KV-cache-safe prompt section gated on assemblyCtx.toolStep
    assert.equal(sections.length, 1)
    assert.equal(sections[0].interpolate, false)
    assert.equal(typeof sections[0].text, 'function')

    const fullPromptText = sections[0].text({ scope: null, toolStep: { declarations: ['daily_tasks_list', 'daily_tasks_update', 'daily_tasks_export'].map(name => ({ name })) } })
    assert.match(fullPromptText, /daily_tasks_list/)
    assert.match(fullPromptText, /daily_tasks_update/)
    assert.match(fullPromptText, /daily_tasks_export/)
    assert.doesNotMatch(fullPromptText, /2026-12-06/)
    assert.equal(sections[0].text({ scope: null, toolSet: new Set() }), '', 'Subagents without daily_tasks_* must receive 0 prompt chars')
    const readOnlyPrompt = sections[0].text({ scope: null, toolStep: { declarations: ['daily_tasks_list'].map(name => ({ name })) } })
    assert.match(readOnlyPrompt, /daily_tasks_list/)
    assert.doesNotMatch(readOnlyPrompt, /daily_tasks_export/)

    const totalBudgetChars = schemaChars + fullPromptText.length
    assert.ok(totalBudgetChars <= 3600, `Schema + prompt budget (${totalBudgetChars} chars) must stay <= 3600 chars`)

    // 4. Remote updates are fed by the domain bus, never by a long-lived HTTP response.
    assert.equal(routes.size, 6)
    assert.equal(routes.has('/api/daily-tasks/events'), false)
    const abort = new AbortController()
    const stream = frames(runtime.service.eventBus, () => ({ today: runtime.service.today() }), abort.signal)
    const { value: first } = await stream.next()
    assert.equal(first.type, 'baseline')
    assert.equal(first.payload.today, '2026-12-06')

    // Agent adds 2 tasks via consolidated `daily_tasks_update(action: 'add')` preserving exec workspace/session
    const updateTool = tools.get('daily_tasks_update')
    const addResult = await updateTool.execute(
      {
        action: 'add',
        items: [
          { title: 'Build client UI', notes: 'Check compact Right Dock', priority: 'high', tags: ['ui'], startTime: '11:00', durationMin: 60 },
          { title: 'Write test suite', tags: ['test'] },
        ],
      },
      { agent: { id: 'sess-42' } },
    )
    assert.equal(addResult.created.length, 2)
    assert.equal(addResult.created[0].linkedWorkspace, 'deepseek-harness')
    assert.equal(addResult.created[0].linkedSessionId, 'sess-42')
    const addRendered = updateTool.output.render({ action: 'add' }, addResult)[0].text
    assert.ok(addRendered.length < 250, `Compact add output should be <250 chars, got ${addRendered.length}`)

    const { value: update } = await stream.next()
    assert.equal(update.type, 'day.updated')
    assert.equal(update.payload.reason, 'add')
    const waiting = stream.next()
    abort.abort()
    assert.equal((await waiting).done, true)
    assert.equal(runtime.service.eventBus.subscriberCount, 0)

    // List tool compact output includes notes & workspace
    const listTool = tools.get('daily_tasks_list')
    const listRes = await listTool.execute({})
    const listRendered = listTool.output.render({}, listRes)[0].text
    assert.match(listRendered, /note: Check compact Right Dock/)
    assert.match(listRendered, /\[deepseek-harness\]/)

    // Edit clears startTime="", workspace="", durationMin=0 cleanly
    const editRes = await updateTool.execute({
      action: 'edit',
      targets: ['#1'],
      patch: { startTime: '', durationMin: 0, workspace: '' },
    })
    assert.equal(editRes.item.schedule, null)
    assert.equal(editRes.item.linkedWorkspace, null)

    // Move & copy require explicit targetDate (never silently defaulting to today!)
    await assert.rejects(
      () => updateTool.execute({ action: 'move', targets: ['#1'] }),
      ValidationError,
    )
    await assert.rejects(
      () => updateTool.execute({ action: 'copy', targets: ['#1'] }),
      ValidationError,
    )

    // Mark #1 done via daily_tasks_update(action: 'done')
    const doneRes = await updateTool.execute({ action: 'done', targets: ['#1'] })
    assert.equal(doneRes.changed.length, 1)
    assert.equal(doneRes.day.counts.done, 1)

    // Export tool returns full content when not copying/saving, and compact confirmation when copying
    const exportTool = tools.get('daily_tasks_export')
    const previewExp = await exportTool.execute({ format: 'numbered', strikeStyle: 'markdown' })
    const previewText = exportTool.output.render({ format: 'numbered' }, previewExp)[0].text
    assert.match(previewText, /1\. ~~Build client UI~~/)

    const clipExp = await exportTool.execute({ format: 'numbered', strikeStyle: 'unicode', copyToClipboard: true })
    assert.equal(clipExp.clipboard.copied, true)
    assert.equal(copiedPayloads.length, 1)
    const clipText = exportTool.output.render({ copyToClipboard: true }, clipExp)[0].text
    assert.match(clipText, /Copied 2 task\(s\)/)

    // HTTP rollover dismiss route works cleanly
    await request(API_ROUTES.TASKS, {
      method: 'POST',
      body: { action: 'addText', date: '2026-12-05', text: 'Yesterday unfinished task' },
    })
    const dismissRes = await request(API_ROUTES.ROLLOVER, {
      method: 'POST',
      body: { action: 'dismiss', date: '2026-12-06' },
    })
    assert.equal(dismissRes.status, 200)
    const dismissJson = await dismissRes.json()
    assert.equal(dismissJson.dismissed, true)
    assert.equal(dismissJson.day.rolloverCandidate, null)

    // Slash commands `/today` and `/todo`
    assert.ok(commands.has('today'))
    assert.ok(commands.has('todo'))
    const slashView = await commands.get('today').handler({ rawInput: '' })
    assert.equal(slashView.kind, 'success')
    assert.match(slashView.text, /1\. \[x\] ~~Build client UI~~/)

    const slashCopyEmpty = await commands.get('today').handler({ rawInput: 'copy 2026-12-01' })
    assert.equal(slashCopyEmpty.kind, 'success')
    assert.match(slashCopyEmpty.text, /Nothing to copy/)
  } finally {
    await runtime.dispose()
  }

  assert.equal(routes.size, 0)
  assert.equal(tools.size, 0)
  assert.equal(sections.length, 0)
  assert.equal(commands.size, 0)
})

test('Strict Cordis 4.2 Proxy host context: zero crashes on uninjected services, late activation, sync hot-reload, and early-dispose guard', async () => {
  const routes = new Map()
  const tools = new Map()
  const sections = []
  const commands = new Map()

  const connection = {
    fetch: {
      register(r) {
        assert.equal(routes.has(r.path), false, `Hot-reload duplicate route: ${r.path}`)
        routes.set(r.path, r)
        return () => { routes.delete(r.path) }
      },
    },
  }
  const toolsSvc = {
    register(d) {
      assert.equal(tools.has(d.name), false, `Hot-reload duplicate tool: ${d.name}`)
      tools.set(d.name, d)
      return () => { tools.delete(d.name) }
    },
    get: name => tools.get(name),
  }
  const systemPromptSvc = {
    section(s) {
      assert.equal(sections.some(x => x.name === s.name), false, `Hot-reload duplicate prompt: ${s.name}`)
      sections.push(s)
      return () => {
        const idx = sections.indexOf(s)
        if (idx >= 0) sections.splice(idx, 1)
      }
    },
  }
  const commandsSvc = {
    register(c) {
      assert.equal(commands.has(c.name), false, `Hot-reload duplicate cmd: ${c.name}`)
      commands.set(c.name, c)
      return () => { commands.delete(c.name) }
    },
  }

  // Boot WITHOUT systemPrompt, commands, or workingDirectory active!
  const host = createStrictCordisHostCtx({
    activeServices: { connection, tools: toolsSvc },
  })

  const rt1 = await createDailyTasksRuntime(host.ctx, {}, { pruneDelayMs: null })
  assert.equal(routes.size, 6)
  assert.equal(tools.size, 3)
  assert.equal(sections.length, 0)
  assert.equal(commands.size, 0)

  // Calling tool execute without `workingDirectory` injected must NOT crash!
  await tools.get('daily_tasks_update').execute({ action: 'add', items: [{ title: 'No WD task' }] }, {})

  // Activate optional services AFTER boot -> child inject forks bind cleanly
  host.activateService('systemPrompt', systemPromptSvc)
  host.activateService('commands', commandsSvc)
  assert.equal(sections.length, 1)
  assert.equal(commands.size, 2)

  // Synchronous hot-reload: dispose() unregisters on the SAME tick before awaiting close(),
  // allowing an immediate second runtime on the same host with zero duplicate collisions!
  const disposePromise = rt1.dispose()
  assert.equal(routes.size, 0, 'Routes must be unregistered synchronously on dispose()')
  assert.equal(tools.size, 0, 'Tools must be unregistered synchronously on dispose()')
  assert.equal(sections.length, 0, 'Prompt sections must be unregistered synchronously on dispose()')
  assert.equal(commands.size, 0, 'Commands must be unregistered synchronously on dispose()')

  const rt2 = await createDailyTasksRuntime(host.ctx, {}, { pruneDelayMs: null })
  assert.equal(routes.size, 6)
  await disposePromise
  await rt2.dispose()

  // Early-disposal guard in `apply(ctx)`:
  // (a) Fiber disposed BEFORE `storageDomain.open()` even resolves (mid-await)
  let resolveOpen
  let openInvokedResolve
  const openInvoked = new Promise((r) => { openInvokedResolve = r })
  let closed = false
  const pendingStorage = {
    open() {
      openInvokedResolve()
      return new Promise((resolve) => {
        resolveOpen = () => resolve({
          table: () => ({ get: () => undefined, keys: () => [].values(), entries: () => [].values(), put: async () => {}, delete: async () => false }),
          close: async () => { closed = true },
        })
      })
    },
  }
  const earlyHost = createStrictCordisHostCtx({
    activeServices: { connection, tools: toolsSvc, storageDomain: pendingStorage },
  })
  const applyPromise = apply(earlyHost.ctx, {})
  await openInvoked
  earlyHost.disposeAll()
  resolveOpen()
  await applyPromise
  assert.equal(closed, true, 'Early-disposed apply() must immediately close the opened storage domain')
  assert.equal(routes.size, 0, 'Early-disposed apply() must leave zero leaked routes')

  // (b) Fiber disposed synchronously on the SAME tick before storageDomain.open() even starts
  let closedSync = false
  const fastStorage = {
    async open() {
      return {
        table: () => ({ get: () => undefined, keys: () => [].values(), entries: () => [].values(), put: async () => {}, delete: async () => false }),
        close: async () => { closedSync = true },
      }
    },
  }
  const syncEarlyHost = createStrictCordisHostCtx({
    activeServices: { connection, tools: toolsSvc, storageDomain: fastStorage },
  })
  const applySyncPromise = apply(syncEarlyHost.ctx, {})
  syncEarlyHost.disposeAll()
  await applySyncPromise
  assert.equal(closedSync, true, 'Synchronously early-disposed apply() must still close opened domain')
  assert.equal(routes.size, 0)
})

test('apply() degrades cleanly when optional @deepseek-ai/dsh-typert-protocol peer is absent', async () => {
  const { ctx, routes, tools } = createMockHostCtx()
  const effects = []
  ctx.effect = (fn) => {
    const clean = fn()
    if (typeof clean === 'function') effects.push(clean)
    return clean
  }
  await apply(ctx, {})
  assert.equal(routes.size, 6)
  assert.equal(tools.size, 3)
  for (const clean of [...effects].reverse()) await clean?.()
  assert.equal(routes.size, 0)
  assert.equal(tools.size, 0)
})
