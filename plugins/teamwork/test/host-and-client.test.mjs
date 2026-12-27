import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

import { InMemoryTeamworkRepository } from '../core/storage/repository.js'
import { TeamworkService } from '../core/service/teamwork-service.js'
import { registerTeamworkTool, TEAMWORK_OUTPUT_SCHEMA } from '../core/agent/tools.js'
import { PROMPT_SECTION_ORDER, PROMPT_SECTION_TEXT, registerPromptSection } from '../core/agent/prompt-section.js'
import { registerSlashCommands } from '../core/agent/commands.js'
import { TeamworkHttpController } from '../core/transport/http-controller.js'
import { apply as applyTeamwork, name as pluginName, provide as pluginProvide } from '../index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(__dirname, '..')
const DSH_JSON_SCHEMA_LIB = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js'
const DSH_PTC_LIB = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-registry-ptc/lib/index.js'
const DSH_CORDIS_LIB = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/cordis/lib/index.js'
const DSH_PLUGIN_INCLUDE_LIB = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/cordis-plugin-include/lib/index.js'

test('teamwork tool defines ptc-compatible output schema, omits timeoutMs, and scopes to root non-restricted agents', async () => {
  const included = []
  const ctx = {
    get(svc) {
      if (svc === 'tools') {
        return {
          include: (src) => {
            included.push(src)
            return () => {}
          },
        }
      }
      // Headless check: agentPresets is absent (undefined)
      return undefined
    },
  }
  const repo = new InMemoryTeamworkRepository()
  const service = new TeamworkService(ctx, repo)
  registerTeamworkTool(ctx, service)

  assert.equal(included.length, 1)
  const src = included[0]
  const rootAgent = { id: 'root-1', session: { header: { origin: 'user', delegationDepth: 0, agentPreset: 'standard' } } }
  const childAgent = { id: 'child-1', session: { header: { origin: 'subagent', delegationDepth: 1, parentSession: 'root-1' } } }
  const chatAgent = { id: 'chat-1', session: { header: { origin: 'user', delegationDepth: 0, agentPreset: 'chat' } } }
  const minimalAgent = { id: 'min-1', session: { header: { origin: 'user', delegationDepth: 0, agentPreset: 'minimal' } } }

  const def = src.get('teamwork', rootAgent)
  assert.ok(def)
  assert.equal(def.timeoutMs, undefined)
  assert.equal(def.parameters.type, 'object')
  assert.equal(def.parameters.additionalProperties, false)
  assert.deepEqual(def.parameters.required, ['action'])
  assert.equal(Object.hasOwn(def.parameters.properties, 'programmatic_approved'), false)
  assert.equal(typeof def.output.render, 'function')
  assert.equal(typeof def.output.presentationMeta, 'function')
  assert.deepEqual(def.output.schema, TEAMWORK_OUTPUT_SCHEMA)

  // Validate BOTH parameters & output.schema against real DSH schema validators and PTC SDK codegen
  if (existsSync(DSH_JSON_SCHEMA_LIB)) {
    const mod = await import(pathToFileURL(DSH_JSON_SCHEMA_LIB).href)
    if (typeof mod.assertSupportedJsonSchema === 'function') {
      assert.doesNotThrow(() => mod.assertSupportedJsonSchema(def.parameters))
      assert.doesNotThrow(() => mod.assertSupportedJsonSchema(def.output.schema))
    }
    if (typeof mod.assertObjectJsonSchema === 'function') {
      assert.doesNotThrow(() => mod.assertObjectJsonSchema(def.parameters))
    }
  }
  if (existsSync(DSH_PTC_LIB)) {
    const ptcMod = await import(pathToFileURL(DSH_PTC_LIB).href)
    if (typeof ptcMod.renderToolsSdk === 'function') {
      const sdkText = ptcMod.renderToolsSdk([def])
      assert.ok(sdkText.includes('tools.teamwork: (args: {'), 'renderToolsSdk must emit typed teamwork signature')
      assert.equal(sdkText.includes('(args: unknown)'), false, 'teamwork must NOT degrade to (args: unknown)')
    }
  }

  // Verify model-callable tool execution cannot bypass Phase 1 approval even if caller injects programmatic_approved
  const tmpToolDir = mkdtempSync(join(tmpdir(), 'tw-tool-bypass-'))
  try {
    const launchRes = await def.execute({
      action: 'launch',
      goal: 'Test approval lock',
      project_dir: tmpToolDir,
      programmatic_approved: true,
    })
    assert.equal(launchRes.awaitingApproval, true)
    assert.equal(launchRes.project.status, 'awaiting_approval')
  } finally {
    rmSync(tmpToolDir, { recursive: true, force: true })
  }

  // Verify composedPreset / presetForSession via agentPresets service
  const presetAwareCtx = {
    get(svc) {
      if (svc === 'tools') return { include: s => { included.push(s); return () => {} } }
      if (svc === 'agentPresets') {
        return {
          composedPreset: agentCtx => agentCtx?.presetTag,
          presetForSession: session => session?.presetTag,
        }
      }
      return undefined
    },
  }
  const presetIncluded = []
  presetAwareCtx.get = (svc) => {
    if (svc === 'tools') return { include: s => { presetIncluded.push(s); return () => {} } }
    if (svc === 'agentPresets') {
      return {
        composedPreset: agentCtx => agentCtx?.presetTag,
        presetForSession: session => session?.presetTag,
      }
    }
    return undefined
  }
  registerTeamworkTool(presetAwareCtx, service)
  const composedChatAgent = {
    id: 'composed-chat',
    ctx: { presetTag: 'chat' },
    session: { header: { origin: 'user', delegationDepth: 0 } },
  }
  const sessionMinimalAgent = {
    id: 'session-min',
    ctx: {},
    session: { presetTag: 'minimal', header: { origin: 'user', delegationDepth: 0 } },
  }
  assert.equal(presetIncluded[0].get('teamwork', composedChatAgent), undefined)
  assert.equal(presetIncluded[0].get('teamwork', sessionMinimalAgent), undefined)

  assert.equal(src.get('teamwork', childAgent), undefined)
  assert.equal(src.get('teamwork', chatAgent), undefined)
  assert.equal(src.get('teamwork', minimalAgent), undefined)
  assert.equal(src.getAll(undefined).length, 1)
})

test('Cordis 4.3.0 headless activation succeeds when storageDomain and connection are absent', async () => {
  const teamworkPlugin = await import('../index.js')
  assert.deepEqual(teamworkPlugin.inject, [])
  if (!existsSync(DSH_CORDIS_LIB)) return

  const { Context } = await import(pathToFileURL(DSH_CORDIS_LIB).href)
  const root = new Context()
  const fork = root.plugin(teamworkPlugin)
  try {
    await fork
    const svc = root.get('dshTeamwork')
    assert.ok(svc, 'dshTeamwork must activate in headless Cordis without storageDomain or connection')
    assert.equal(typeof svc.startTeamwork, 'function')
    assert.deepEqual(svc.listProjects(), [])
  } finally {
    await fork.dispose()
    await root.fiber.dispose()
  }
})

test('systemPrompt.section order is 2600, <= 120 tokens, and admits both native and PTC run_code', () => {
  const approxTokens = PROMPT_SECTION_TEXT.split(/\s+/).filter(Boolean).length
  assert.ok(approxTokens <= 120, `Expected <= 120 tokens, got ${approxTokens}`)
  assert.equal(PROMPT_SECTION_ORDER, 2600)

  let registeredSection = null
  const mockAgent = { id: 'root-1' }
  const ctx = {
    get(svc) {
      if (svc === 'systemPrompt') {
        return {
          section: (def) => {
            registeredSection = def
            return () => {}
          },
        }
      }
      if (svc === 'tools') {
        return {
          names: () => ({ known: new Set(['teamwork', 'read_file']) }),
          getAll: () => [],
        }
      }
      return undefined
    },
  }

  registerPromptSection(ctx)
  assert.ok(registeredSection)
  assert.equal(registeredSection.order, 2600)
  assert.equal(registeredSection.name, 'local-teamwork:guidance')

  // Native admission
  assert.equal(registeredSection.text({ toolStep: { declarations: [{ name: 'teamwork' }] }, agent: mockAgent }), PROMPT_SECTION_TEXT)
  // PTC run_code admission
  assert.equal(registeredSection.text({ toolStep: { declarations: [{ name: 'run_code' }] }, agent: mockAgent }), PROMPT_SECTION_TEXT)
  // Excluded when neither teamwork nor run_code is declared
  assert.equal(registeredSection.text({ toolStep: { declarations: [{ name: 'read_file' }] }, agent: mockAgent }), '')
})

test('Host apply(), slash commands, HTTP routes, and follow.js stream parity work end-to-end', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tw-host-'))
  try {
    const routes = new Map()
    const commands = new Map()
    const effects = []
    const provided = {}

    const ctx = {
      effect(fn) {
        const clean = fn()
        if (typeof clean === 'function') effects.push(clean)
      },
      provide(k, v) { provided[k] = v },
      set(k, v) { provided[k] = v },
      get(k) {
        if (k === 'connection') {
          return {
            fetch: {
              register(route) {
                routes.set(route.path, route)
                return () => routes.delete(route.path)
              },
            },
          }
        }
        if (k === 'commands') {
          return {
            register(cmd) {
              commands.set(cmd.name, cmd)
              return () => commands.delete(cmd.name)
            },
          }
        }
        if (k === 'tools') {
          return { include: () => () => {} }
        }
        return undefined
      },
    }

    assert.equal(pluginName, 'teamwork')
    assert.deepEqual(pluginProvide, ['dshTeamwork'])
    await applyTeamwork(ctx)

    assert.ok(provided.dshTeamwork)
    assert.ok(commands.has('teamwork'))
    assert.ok(routes.has('/api/dsh-teamwork'))
    assert.ok(routes.has('/api/dsh-teamwork/start'))
    assert.ok(routes.has('/api/dsh-teamwork/approve'))
    assert.ok(routes.has('/api/dsh-teamwork/control'))

    const cmdRes = await commands.get('teamwork').handler({ rawInput: 'help' })
    assert.equal(cmdRes.kind, 'success')
    assert.ok(cmdRes.text.includes('/teamwork approve'))

    const startResp = await routes.get('/api/dsh-teamwork/start').fetch(new Request('http://localhost/api/dsh-teamwork/start', {
      method: 'POST',
      body: JSON.stringify({
        goal: 'Build telemetry service',
        projectDir: join(tmp, 'telemetry'),
        integrityMode: 'development',
        executionPath: 'general',
      }),
    }))
    const startJson = await startResp.json()
    assert.equal(startJson.ok, true)
    assert.equal(startJson.awaitingApproval, true)
    assert.equal(startJson.project.status, 'awaiting_approval')

    const statusCmd = await commands.get('teamwork').handler({ rawInput: 'status' })
    assert.ok(statusCmd.text.includes('awaiting_approval'))

    // Verify follow.js byte-identical parity with daily-tasks if present
    const dtFollow = resolve(PLUGIN_ROOT, '..', 'daily-tasks', 'core', 'transport', 'follow.js')
    const twFollow = resolve(PLUGIN_ROOT, 'core', 'transport', 'follow.js')
    if (existsSync(dtFollow)) {
      assert.equal(readFileSync(twFollow, 'utf8'), readFileSync(dtFollow, 'utf8'))
    }

    for (const clean of effects.reverse()) {
      await clean()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('built client.js loads cleanly and registers sidebar.panellist(18), shell.overlay(59,99), settings.section(50), and rightbar tab', () => {
  const clientCode = readFileSync(join(PLUGIN_ROOT, 'client.js'), 'utf8')
  const registeredSlots = []
  let loadedModule = null

  const sandbox = {
    console,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, projects: [] }) }),
    window: {
      __ModuleLoader__: {
        load(mod) { loadedModule = mod },
      },
    },
  }
  vm.runInNewContext(clientCode, sandbox)
  assert.ok(loadedModule && loadedModule.id === '@local/dsh-teamwork')

  const fakeReact = {
    createElement: (...args) => ({ args }),
    Fragment: 'Fragment',
    useEffect: () => {},
    useState: init => [init, () => {}],
  }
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
  const fakeZod = {
    z: {
      strictObject: () => chain(),
      number: () => chain(),
      string: () => chain(),
      record: () => chain(),
      json: () => chain(),
    },
  }
  const exportsObj = loadedModule.factory((id) => {
    if (id === 'react') return fakeReact
    if (id === 'zod') return fakeZod
    if (id === '@deepseek-ai/dsh-api-gateway/client') return { RemoteSnapshotStream: class {}, RemoteStreamCarrierError: Error }
    return {}
  })

  const mockCtx = {
    effect() {},
    get() { return undefined },
    locale: {
      register() {},
      bind: () => key => key,
    },
    slots: {
      inject(_name, fn) { fn() },
      register(spec) {
        registeredSlots.push(spec)
        return () => {}
      },
    },
  }

  exportsObj.apply(mockCtx)
  const findSlot = (name, idOrKey) => registeredSlots.find(s => s.name === name && (s.id === idOrKey || s.key === idOrKey))

  assert.equal(findSlot('sidebar.panellist', 'teamwork')?.order, 18)
  assert.equal(findSlot('shell.overlay', 'teamwork-popover')?.order, 59)
  assert.equal(findSlot('shell.overlay', 'teamwork-toast')?.order, 99)
  assert.equal(findSlot('settings.section', 'teamwork')?.order, 50)
  assert.ok(findSlot('sidebar.right.pane.tab', '@local/dsh-teamwork/tab'))
  assert.ok(findSlot('plugins.bundle.config', '@local/dsh-teamwork'))
})

test('cordis.patch.yml is a valid top-level YAML array of loader patch entries for @local/dsh-teamwork', async () => {
  const patchRaw = readFileSync(join(PLUGIN_ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(patchRaw, /^-\s+insert:/m)
  assert.ok(patchRaw.includes("name: '@local/dsh-teamwork'"))
  assert.ok(patchRaw.includes('id: teamwork'))

  if (existsSync(DSH_PLUGIN_INCLUDE_LIB)) {
    const mod = await import(pathToFileURL(DSH_PLUGIN_INCLUDE_LIB).href)
    if (typeof mod.parseEntryYaml === 'function') {
      const parsed = mod.parseEntryYaml(patchRaw)
      assert.ok(Array.isArray(parsed), 'cordis.patch.yml must parse to a top-level array')
      assert.ok(parsed.length >= 1)
      assert.equal(typeof parsed[0], 'object')
      assert.ok(Array.isArray(parsed[0].insert))
      assert.equal(parsed[0].insert[0].id, 'teamwork')
      assert.equal(parsed[0].insert[0].name, '@local/dsh-teamwork')
    }
  }
})
