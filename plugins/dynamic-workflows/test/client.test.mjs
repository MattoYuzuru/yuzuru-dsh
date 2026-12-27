import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const __dirname = dirname(fileURLToPath(import.meta.url))
const rootDir = join(__dirname, '..')

test('client.js contains DSH_REMOTE_CLIENT markers, 100% EN/RU locale parity, and mounts slot orders 16/48/57/97', () => {
  const clientSrc = readFileSync(join(rootDir, 'client.js'), 'utf8')
  assert.match(clientSrc, /\/\* DSH_REMOTE_CLIENT \*\/[\s\S]*\/\* END_DSH_REMOTE_CLIENT \*\//)

  let loadedModule = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) {
          loadedModule = mod
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    fetch: async () => new Response(JSON.stringify({ ok: true, runs: [], savedWorkflows: [], settings: {} })),
  }
  vm.createContext(sandbox)
  vm.runInContext(clientSrc, sandbox)

  assert.equal(loadedModule.id, '@local/dsh-workflows')

  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useEffect: () => {},
    useMemo: fn => fn(),
    useRef: v => ({ current: v }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }

  const pluginDef = loadedModule.factory((id) => {
    if (id === 'react') return fakeReact
    if (id === 'zod') return { z: { strictObject: () => ({ parse: x => x }), number: () => ({ int: () => ({ nonnegative: () => ({}) }) }), string: () => ({ min: () => ({ max: () => ({}) }) }), record: () => ({}), json: () => ({}) } }
    if (id === '@deepseek-ai/dsh-api-gateway/client') {
      return {
        RemoteSnapshotStream: class { start() {} dispose() {} },
        RemoteStreamCarrierError: class extends Error {},
      }
    }
    return {}
  })

  const registeredSlots = []
  const registeredLocales = {}
  const mockClientCtx = {
    get: name => mockClientCtx[name],
    effect: fn => fn(),
    locale: {
      register: (ns, dicts) => { registeredLocales[ns] = dicts; return () => {} },
      bind: ns => key => registeredLocales[ns]?.en?.[key] ?? key,
    },
    remote: {
      $mount: async () => () => {},
      $stream: () => ({}),
    },
    slots: {
      inject: (_target, cb) => cb(),
      register: (opts, comp) => { registeredSlots.push({ ...opts, comp }); return () => {} },
    },
    sidebarRightTabs: {
      register: () => () => {},
    },
  }

  pluginDef.apply(mockClientCtx)

  const enKeys = Object.keys(registeredLocales.dshWorkflows.en).sort()
  const ruKeys = Object.keys(registeredLocales.dshWorkflows.ru).sort()
  assert.deepEqual(enKeys, ruKeys)

  const bySlot = (name, id) => registeredSlots.find(s => s.name === name && (!id || s.id === id || s.key === id))
  assert.equal(bySlot('sidebar.panellist', 'workflows')?.order, 16)
  assert.equal(bySlot('settings.section', 'dynamic-workflows')?.order, 48)
  assert.equal(bySlot('shell.overlay', 'dynamic-workflows-popover')?.order, 57)
  assert.equal(bySlot('shell.overlay', 'dynamic-workflows-toast')?.order, 97)
  assert.ok(bySlot('sidebar.right.pane.tab', '@local/dsh-workflows/tab'))
})
