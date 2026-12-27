import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { apply } from '../index.js'
import { AuthManager, extractAuthUrl, extractDeviceCode } from '../core/auth.js'
import { SubagentBridge } from '../core/subagent-bridge.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixture = name => join(__dirname, 'fixtures', name)

function createMockHarnessContext(options = {}) {
  const adapters = new Map()
  const subagentProviders = new Map()
  const tools = new Map()
  const promptSections = new Map()
  const fetchRoutes = new Map()
  const creds = new Map()
  const Context = { root: Symbol('root') }
  const rootDisposers = []
  const root = {
    id: 'mock-root',
    effect(fn) { rootDisposers.push(fn()) },
    emitDispose() {
      for (const dispose of rootDisposers.splice(0).reverse()) dispose()
    },
  }
  const cacheDir = Object.hasOwn(options, 'cacheDir') ? options.cacheDir : null
  const applyOpts = {
    cacheDir,
    deferredRefreshDelayMs: options.deferredRefreshDelayMs ?? Infinity,
    reloadGraceMs: options.reloadGraceMs ?? 1500,
  }
  let activeCleanups = []
  let savedConfig
  let reloadCount = 0
  let spawnCount = 0
  let subagentRegCount = 0
  let toolRegCount = 0
  let promptSectionRegCount = 0
  let currentApprovalHandler = options.approvalRequest ?? null

  const subprocess = {
    async spawn(spec) {
      spawnCount += 1
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd || process.cwd(),
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: [spec.stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
      let stderrText = ''
      child.stderr?.on('data', d => { stderrText += d.toString('utf8') })
      const done = new Promise(resolve => child.on('exit', (exitCode, signal) => resolve({ exitCode, signal })))
      const collectStderr = spec.stdio?.stderr && typeof spec.stdio.stderr === 'object'
      return {
        pid: child.pid,
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: collectStderr ? undefined : child.stderr,
        collected: collectStderr
          ? {
              stderr: {
                readFrom(fromByte = 0) {
                  const text = Buffer.from(stderrText, 'utf8').subarray(fromByte).toString('utf8')
                  return { text, nextOffset: Buffer.byteLength(stderrText, 'utf8'), lossy: false }
                },
              },
            }
          : {},
        done,
        terminate() { try { child.kill('SIGTERM') } catch {} },
        async waitForExit() { await done; return true },
      }
    },
  }

  let makeChildCtx
  let fiberGen = 0
  const credListeners = new Set()
  const services = {
    llm: {
      registerAdapter(providers, adapter) {
        for (const p of providers) adapters.set(p, adapter)
        return () => { for (const p of providers) adapters.delete(p) }
      },
    },
    subagents: {
      registerProvider(provider) {
        subagentRegCount += 1
        subagentProviders.set(provider.name, provider)
        return () => { subagentProviders.delete(provider.name) }
      },
      async startActivation(spec) {
        const prov = subagentProviders.get(spec.provider)
        assert.ok(prov, `missing subagent provider ${spec.provider}`)
        const run = await prov.start({
          cwd: spec.cwd || process.cwd(),
          prompt: spec.prompt,
          signal: spec.signal || new AbortController().signal,
        })
        const result = await run.result
        return { name: spec.name || 'agent-1', childId: run.id, result }
      },
    },
    tools: {
      register(def) {
        toolRegCount += 1
        tools.set(def.name, def)
        return () => { tools.delete(def.name) }
      },
    },
    systemPrompt: {
      getSectionOrder() { return 400 },
      section(sec) {
        promptSectionRegCount += 1
        promptSections.set(sec.name, sec)
        return () => { promptSections.delete(sec.name) }
      },
    },
    credentials: {
      async resolve(ref) { return creds.has(ref) ? { value: creds.get(ref) } : undefined },
      async describe(ref) { return { configured: creds.has(ref), writable: true, masked: creds.has(ref) ? '••••' : undefined } },
      async set(ref, val) { creds.set(ref, val) },
      async unset(ref) { creds.delete(ref) },
    },
    connection: {
      fetch: {
        register(route) {
          fetchRoutes.set(route.path, route)
          return () => { fetchRoutes.delete(route.path) }
        },
      },
    },
    ...(options.readOnly ? {} : {
      configEditor: {
        async edit(_entry, fn) {
          const next = fn(savedConfig ?? {}, {})
          const roundTripped = JSON.parse(JSON.stringify(next))
          if (!isDeepStrictEqual(roundTripped, next)) {
            throw new Error('Configuration for "agent-hub" is overridden by a home patch or command-line overlay')
          }
          savedConfig = roundTripped
          if (options.simulateReload) {
            reloadCount += 1
            const oldCleanups = activeCleanups
            activeCleanups = []
            for (const c of oldCleanups.reverse()) await c()
            apply(makeChildCtx(), savedConfig, applyOpts)
          }
        },
      },
    }),
    ...(options.agents ? { agents: options.agents } : {}),
    ...(options.sandboxPolicy ? { sandboxPolicy: options.sandboxPolicy } : {}),
    ...(options.approval ? { approval: options.approval } : {}),
    subprocess,
  }

  makeChildCtx = () => {
    const gen = ++fiberGen
    const fiberCtx = {
      ...services,
      constructor: Context,
      [Context.root]: root,
      gen,
      fiber: { entry: { id: 'agent-hub' } },
      logger: { warn() {}, info() {} },
      emit() {},
      on(ev, fn) {
        if (ev === 'credentials/reference-updated') {
          credListeners.add(fn)
          return () => credListeners.delete(fn)
        }
        return () => {}
      },
      get(key) {
        if (key === 'approval' && currentApprovalHandler) {
          return {
            effectivePolicy: () => 'ask',
            request: req => currentApprovalHandler(req, gen),
          }
        }
        return services[key]
      },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') activeCleanups.push(cleanup)
      },
      async disposeAll() {
        root.emitDispose()
        const todo = activeCleanups
        activeCleanups = []
        for (const c of todo.reverse()) await c()
      },
    }
    if (options.withInject) {
      fiberCtx.inject = (deps, fn) => {
        if (deps.every(d => services[d] !== undefined)) fn(fiberCtx)
      }
    }
    return fiberCtx
  }

  const ctx = makeChildCtx()
  return {
    ctx,
    root,
    applyOpts,
    adapters,
    subagentProviders,
    tools,
    promptSections,
    fetchRoutes,
    creds,
    setApprovalHandler: fn => { currentApprovalHandler = fn },
    emitCredentialUpdated: () => { for (const fn of credListeners) fn() },
    getSavedConfig: () => savedConfig,
    getReloadCount: () => reloadCount,
    getSpawnCount: () => spawnCount,
    getRegCounts: () => ({ subagents: subagentRegCount, tools: toolRegCount, promptSections: promptSectionRegCount }),
  }
}

test('Host plugin registers full LlmAdapter with prepareCall, SubagentProvider, subagent_<id> tool, delegation prompt, and HTTP API', async () => {
  const env = createMockHarnessContext()
  const hub = apply(env.ctx, {
    providers: [
      {
        id: 'antigravity',
        displayName: 'Google Antigravity',
        driver: 'acp',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-acp.mjs')],
        roles: { orchestrator: true, subagent: true },
        toolName: 'subagent_antigravity',
        roleHint: 'Gemini 4 architectural review',
        advertiseToOrchestrator: true,
      },
      {
        id: 'claude-code',
        presetId: 'claude-code',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-claude.mjs')],
        statusArgs: [fixture('fake-claude.mjs'), 'auth', 'status'],
        roles: { orchestrator: true, subagent: true },
        toolName: 'subagent_claude_code',
      },
    ],
    delegation: {
      enabled: true,
      additionalAgents: ['subagent_antigravity', 'subagent_claude_code'],
      instructions: 'Call subagent_antigravity for plan reviews.',
      shareWithExternalOrchestrators: true,
    },
  }, env.applyOpts)

  try {
    // 1. Both adapters registered and implement full prepareCall contract
    const agAdapter = env.adapters.get('antigravity')
    assert.ok(agAdapter)
    assert.equal(typeof agAdapter.prepareCall, 'function')
    assert.equal(typeof agAdapter.imageRequestPricing, 'function')
    assert.deepEqual(
      agAdapter.imageRequestTarget('antigravity', 'gemini-4-neon', { width: 1280, height: 800, bytes: 83924 }),
      { width: 1280, height: 800, maxImageBytes: 83924, imageTargetBytes: 83924 },
    )

    const prepared = await agAdapter.prepareCall('antigravity', 'gemini-4-neon')
    assert.equal(prepared.model.provider, 'antigravity')
    assert.equal(prepared.model.id, 'gemini-4-neon')

    const chunks = []
    for await (const ch of prepared.stream({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 's-1',
      messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    })) {
      chunks.push(ch)
    }
    const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.match(text, /ACP\[gemini-4-neon-high\]:/)
    assert.match(text, /Call subagent_antigravity for plan reviews/)

    // 2. Subagent tools registered and executable
    const agTool = env.tools.get('subagent_antigravity')
    const claudeTool = env.tools.get('subagent_claude_code')
    assert.ok(agTool)
    assert.ok(claudeTool)
    const execOut = await agTool.execute(
      { description: 'quick check', prompt: 'verify me', name: 'reviewer' },
      { agent: { session: {} }, signal: new AbortController().signal },
    )
    assert.deepEqual(execOut, { kind: 'activation', name: 'reviewer' })

    // 3. System prompt advertises additional subagents + instructions
    const promptSection = env.promptSections.get('agent-hub:delegation')
    assert.ok(promptSection)
    const promptText = promptSection.text()
    assert.match(promptText, /subagent_antigravity/)
    assert.match(promptText, /subagent_claude_code/)
    assert.match(promptText, /Call subagent_antigravity for plan reviews/)

    // 4. Authenticated HTTP API serves state, key storage, and test-prompt
    const route = env.fetchRoutes.get('/api/agent-hub')
    assert.ok(route)
    const getResp = await route.fetch(new Request('http://localhost/api/agent-hub', { method: 'GET' }))
    const state = await getResp.json()
    assert.equal(state.providers.length, 2)
    assert.equal(state.activeRoutes.includes('antigravity'), true)
    assert.equal(state.activeTools.length, 2)

    const keyResp = await route.fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'save-key', ref: 'OPENROUTER_API_KEY', value: 'sk-test-123' }),
    }))
    const keyJson = await keyResp.json()
    assert.equal(keyJson.ok, true)
    assert.equal(env.creds.get('OPENROUTER_API_KEY'), 'sk-test-123')

    const testResp = await route.fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'test-prompt', id: 'claude-code', prompt: 'HUB_TEST_OK' }),
    }))
    const testJson = await testResp.json()
    assert.equal(testJson.ok, true)
    assert.match(testJson.text, /HUB_TEST_OK/)

    // 5. Updating delegation persists through ctx.configEditor (never touching YAML directly)
    const delResp = await route.fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'update-delegation', delegation: { instructions: 'Always verify with claude' } }),
    }))
    assert.equal(delResp.status, 200)
    assert.equal(env.getSavedConfig().delegation.instructions, 'Always verify with claude')
  } finally {
    await hub.dispose()
    await env.ctx.disposeAll()
  }
})

async function waitFor(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await new Promise(r => setTimeout(r, 40))
  }
  throw new Error('Timed out waiting for condition')
}

test('toggle-provider passes strict ConfigEditor round-trip and returns live snapshot across fiber reload', async () => {
  const env = createMockHarnessContext({ simulateReload: true })
  apply(env.ctx, {
    providers: [
      {
        id: 'codex',
        presetId: 'codex',
        enabled: false,
        command: process.execPath,
        args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
        statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
      },
    ],
  }, env.applyOpts)

  try {
    assert.equal(env.adapters.has('codex'), false)
    assert.equal(env.tools.has('subagent_codex'), false)

    const route = env.fetchRoutes.get('/api/agent-hub')
    const toggleResp = await route.fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'toggle-provider', id: 'codex', enabled: true }),
    }))
    assert.equal(toggleResp.status, 200)
    const state = await toggleResp.json()

    // Fiber reloaded cleanly AND HTTP response reflects the newly mounted runtime (not the disposed one!)
    assert.equal(env.getReloadCount(), 1)
    assert.equal(env.adapters.has('codex'), true)
    assert.equal(env.tools.has('subagent_codex'), true)
    const codex = state.providers.find(p => p.id === 'codex')
    assert.equal(codex.enabled, true)
    assert.equal(codex.live.orchestratorActive, true)
    assert.equal(codex.live.subagentActive, true)
    assert.ok(codex.live.modelCount >= 2)
    assert.deepEqual(env.getSavedConfig().providers[0].models, [])
  } finally {
    await env.ctx.disposeAll()
  }
})

test('refresh-models populates live Codex catalog and preserves it across subsequent ConfigEditor reloads', async () => {
  const env = createMockHarnessContext({ simulateReload: true })
  apply(env.ctx, {
    providers: [
      {
        id: 'codex',
        presetId: 'codex',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
        statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
      },
    ],
  }, env.applyOpts)

  try {
    const refreshResp = await env.fetchRoutes.get('/api/agent-hub').fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'refresh-models', id: 'codex' }),
    }))
    assert.equal(refreshResp.status, 200)
    const refreshed = await refreshResp.json()
    const codex = refreshed.providers.find(p => p.id === 'codex')
    assert.equal(codex.live.catalogSource, 'live')
    assert.deepEqual(codex.live.models.map(m => m.id), ['gpt-6.2-sol', 'gpt-6.2-astra'])

    // Triggering a fiber reload via delegation update retains cached live models immediately.
    const reloadResp = await env.fetchRoutes.get('/api/agent-hub').fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'update-delegation', delegation: { instructions: 'Use codex for tests' } }),
    }))
    assert.equal(reloadResp.status, 200)
    const afterReload = await reloadResp.json()
    assert.equal(env.getReloadCount(), 1)
    assert.deepEqual(afterReload.providers[0].live.models.map(m => m.id), ['gpt-6.2-sol', 'gpt-6.2-astra'])
    assert.equal(afterReload.providers[0].live.catalogSource, 'cache')
  } finally {
    await env.ctx.disposeAll()
  }
})

test('start-login verifies credentials via probe and auto-enables disabled Codex provider after OAuth completes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-codex-login-'))
  const authFile = join(dir, 'auth.ok')
  const env = createMockHarnessContext({ simulateReload: true })
  apply(env.ctx, {
    providers: [
      {
        id: 'codex',
        presetId: 'codex',
        enabled: false,
        command: process.execPath,
        args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
        loginArgs: [fixture('fake-codex.mjs'), 'login'],
        statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
        env: {
          FAKE_CODEX_AUTH_FILE: authFile,
          FAKE_CODEX_STATUS_STDERR: '1',
          FAKE_CODEX_LOGIN_DELAY_MS: '120',
        },
      },
    ],
  }, env.applyOpts)

  try {
    const startResp = await env.fetchRoutes.get('/api/agent-hub').fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'start-login', id: 'codex' }),
    }))
    assert.equal(startResp.status, 200)
    const startJson = await startResp.json()
    assert.equal(startJson.ok, true)
    assert.ok(startJson.state?.providers, 'start-login should return updated snapshot state')
    assert.match(startJson.login.url ?? '', /^https:\/\/auth\.openai\.example\//)

    // Wait for background login completion -> probe -> auto-enable -> fiber reload.
    const settledState = await waitFor(async () => {
      const resp = await env.fetchRoutes.get('/api/agent-hub').fetch(new Request('http://localhost/api/agent-hub'))
      const snap = await resp.json()
      const codex = snap.providers.find(p => p.id === 'codex')
      return codex?.login?.status === 'completed' ? snap : null
    })

    const codex = settledState.providers.find(p => p.id === 'codex')
    assert.equal(codex.enabled, true)
    assert.equal(codex.live.orchestratorActive, true)
    assert.equal(codex.live.subagentActive, true)
    assert.equal(codex.probe?.ok, true)
    assert.equal(codex.probe?.status, 'connected')
    assert.match(codex.probe?.message ?? '', /Logged in using ChatGPT/)
    assert.deepEqual(codex.live.models.map(m => m.id), ['gpt-6.2-sol', 'gpt-6.2-astra'])
    assert.equal(env.adapters.has('codex'), true)
    assert.equal(env.tools.has('subagent_codex'), true)
  } finally {
    await env.ctx.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('start-login marks login failed and keeps provider disabled when CLI exits 0 without authenticating', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-codex-noauth-'))
  const authFile = join(dir, 'missing-auth')
  const env = createMockHarnessContext({ simulateReload: true })
  apply(env.ctx, {
    providers: [
      {
        id: 'codex',
        presetId: 'codex',
        enabled: false,
        command: process.execPath,
        args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
        loginArgs: [fixture('fake-codex.mjs'), 'login'],
        statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
        env: {
          FAKE_CODEX_AUTH_FILE: authFile,
          FAKE_CODEX_STATUS_STDERR: '1',
          FAKE_CODEX_LOGIN_DELAY_MS: '80',
          FAKE_CODEX_LOGIN_NO_AUTH: '1',
        },
      },
    ],
  }, env.applyOpts)

  try {
    await env.fetchRoutes.get('/api/agent-hub').fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'start-login', id: 'codex' }),
    }))

    const settledState = await waitFor(async () => {
      const resp = await env.fetchRoutes.get('/api/agent-hub').fetch(new Request('http://localhost/api/agent-hub'))
      const snap = await resp.json()
      const codex = snap.providers.find(p => p.id === 'codex')
      return codex?.login?.status === 'failed' ? snap : null
    })

    const codex = settledState.providers.find(p => p.id === 'codex')
    assert.equal(codex.enabled, false)
    assert.equal(codex.probe?.ok, false)
    assert.equal(codex.probe?.status, 'auth-required')
    assert.match(codex.login.error ?? '', /Not logged in/i)
    assert.equal(env.getReloadCount(), 0)
  } finally {
    await env.ctx.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cancel-login terminates running CLI sign-in subprocess cleanly', async () => {
  const env = createMockHarnessContext()
  apply(env.ctx, {
    providers: [
      {
        id: 'codex',
        presetId: 'codex',
        enabled: false,
        command: process.execPath,
        args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
        loginArgs: [fixture('fake-codex.mjs'), 'login'],
        statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
        env: { FAKE_CODEX_LOGIN_DELAY_MS: '10000' },
      },
    ],
  }, env.applyOpts)

  try {
    const route = env.fetchRoutes.get('/api/agent-hub')
    const startResp = await route.fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'start-login', id: 'codex' }),
    }))
    const startJson = await startResp.json()
    assert.equal(startJson.login.status, 'running')

    const cancelResp = await route.fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'cancel-login', id: 'codex' }),
    }))
    const cancelJson = await cancelResp.json()
    assert.equal(cancelJson.cancelled, true)
    assert.equal(cancelJson.login.status, 'cancelled')
    assert.equal(cancelJson.state.providers[0].login.status, 'cancelled')
  } finally {
    await env.ctx.disposeAll()
  }
})

test('Hot-reload preserves active ACP turn (same PID, rebound ctx.approval), drains config-changed turn, and preserves running CLI login', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-reload-'))
  const authFile = join(dir, 'codex.ok')
  const approvalGens = []
  const env = createMockHarnessContext({
    simulateReload: true,
    agents: { get: id => ({ id, session: { id } }) },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    approvalRequest: (_req, gen) => {
      approvalGens.push(gen)
      return 'allowed-once'
    },
  })

  apply(env.ctx, {
    providers: [
      {
        id: 'antigravity',
        displayName: 'Google Antigravity',
        driver: 'acp',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-acp.mjs')],
        permissions: 'auto',
      },
      {
        id: 'codex',
        presetId: 'codex',
        enabled: false,
        command: process.execPath,
        args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
        loginArgs: [fixture('fake-codex.mjs'), 'login'],
        statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
        env: { FAKE_CODEX_AUTH_FILE: authFile, FAKE_CODEX_LOGIN_DELAY_MS: '280' },
      },
    ],
    delegation: { enabled: true, additionalAgents: [], instructions: '' },
  }, env.applyOpts)

  try {
    // 1. Start a running CLI OAuth login for codex AND an in-flight ACP turn that will ask for permission AFTER reload.
    const route = env.fetchRoutes.get('/api/agent-hub')
    const loginStart = await (await route.fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'start-login', id: 'codex' }),
    }))).json()
    assert.equal(loginStart.login.status, 'running')

    const agAdapter = env.adapters.get('antigravity')
    const turnPromise = (async () => {
      const chunks = []
      for await (const c of agAdapter.stream({
        provider: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        sessionId: 'sess-hot',
        messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_RELOAD_PERM_AFTER:140' }] }],
      })) chunks.push(c)
      return chunks
    })()

    // Wait briefly so ACP starts, then trigger an unrelated configEditor hot-reload mid-turn!
    await new Promise(r => setTimeout(r, 40))
    const reloadResp = await route.fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'update-delegation', delegation: { instructions: 'Updated mid-turn!' } }),
    }))
    assert.equal(reloadResp.status, 200)
    assert.equal(env.getReloadCount(), 1)

    const chunks = await turnPromise
    const finish = chunks.find(c => c.type === 'finish')
    const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(finish.reason.kind, 'stop', `expected stop, got ${JSON.stringify(finish.reason)}`)
    assert.match(text, /RELOAD_PERM:\d+:/)
    assert.match(text, /opt_allow/)
    // Approval MUST have executed on the NEW fiber (gen 2), NOT the disposed fiber (gen 1)!
    assert.deepEqual(approvalGens, [2])
    const pid1 = text.match(/RELOAD_PERM:(\d+):/)[1]

    // Follow-up turn on the newly mounted adapter still reuses the EXACT SAME ACP child PID!
    const agAdapter2 = env.adapters.get('antigravity')
    const turn2Chunks = []
    for await (const c of agAdapter2.stream({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 'sess-hot',
      messages: [
        { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
        { id: 'm2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_PID_SLOW:20' }] },
      ],
    })) turn2Chunks.push(c)
    const text2 = turn2Chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(text2.match(/PID_OK:(\d+):/)[1], pid1)

    // Meanwhile, the Codex OAuth login that was running across the unrelated reload completes & auto-enables!
    const settled = await waitFor(async () => {
      const snap = await (await env.fetchRoutes.get('/api/agent-hub').fetch(new Request('http://localhost/api/agent-hub'))).json()
      return snap.providers.find(p => p.id === 'codex')?.login?.status === 'completed' ? snap : null
    })
    assert.equal(settled.providers.find(p => p.id === 'codex').enabled, true)

    // 2. Now change antigravity's runtime env mid-turn: old turn MUST drain cleanly instead of crashing!
    const drainTurnPromise = (async () => {
      const chunks3 = []
      for await (const c of env.adapters.get('antigravity').stream({
        provider: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        sessionId: 'sess-hot',
        messages: [
          { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
          { id: 'm2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
          { id: 'm3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_PID_SLOW:140' }] },
        ],
      })) chunks3.push(c)
      return chunks3
    })()

    await new Promise(r => setTimeout(r, 30))
    const currentSnap = await (await env.fetchRoutes.get('/api/agent-hub').fetch(new Request('http://localhost/api/agent-hub'))).json()
    const agProv = currentSnap.providers.find(p => p.id === 'antigravity')
    const { live: _l, credential: _c, probe: _p, login: _lo, ...cleanAg } = agProv
    await env.fetchRoutes.get('/api/agent-hub').fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'upsert-provider', provider: { ...cleanAg, env: { CHANGED_SIG: '1' } } }),
    }))
    const drainedChunks = await drainTurnPromise
    assert.equal(drainedChunks.find(c => c.type === 'finish').reason.kind, 'stop')
  } finally {
    await env.ctx.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply() performs 0 eager CLI spawns, mounts subagentBridge once, hydrates disk catalog cache with Map, and runs probeAll in parallel', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'agent-hub-cache-'))
  try {
    // First boot: populate live catalog via refresh-models, verify 0 eager spawns & single mount!
    const env1 = createMockHarnessContext({ withInject: true, cacheDir })
    const hub1 = apply(env1.ctx, {
      providers: [
        {
          id: 'codex',
          presetId: 'codex',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
          statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
          env: { FAKE_CODEX_STATUS_DELAY_MS: '300' },
        },
        {
          id: 'cli-a',
          driver: 'cli-exec',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-cli.mjs')],
          statusArgs: [fixture('fake-cli.mjs'), '--version'],
          env: { FAKE_CLI_VERSION_DELAY_MS: '300' },
        },
        {
          id: 'cli-b',
          driver: 'cli-exec',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-cli.mjs')],
          statusArgs: [fixture('fake-cli.mjs'), '--version'],
          env: { FAKE_CLI_VERSION_DELAY_MS: '300' },
        },
      ],
    }, env1.applyOpts)

    try {
      assert.equal(env1.getSpawnCount(), 0, 'apply() must trigger 0 eager CLI spawns')
      assert.deepEqual(env1.getRegCounts(), { subagents: 3, tools: 3, promptSections: 1 })

      // Refresh codex catalog -> persists to temp disk cache
      await hub1.refreshModels('codex')
      const cachePath = join(cacheDir, 'catalogs.json')
      assert.equal(existsSync(cachePath), true)
      const rawCache = JSON.parse(readFileSync(cachePath, 'utf8'))
      assert.equal(rawCache.version, 1)
      assert.ok(Array.isArray(rawCache.entries.codex.models))

      // Parallel probeAll across 3 providers (~300ms each) completes well under sequential ~900ms
      const t0 = Date.now()
      const probeRes = await (await env1.fetchRoutes.get('/api/agent-hub').fetch(new Request('http://localhost/api/agent-hub', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'probe' }),
      }))).json()
      const elapsed = Date.now() - t0
      assert.equal(probeRes.ok, true)
      assert.equal(probeRes.results.codex.ok, true)
      assert.equal(probeRes.results['cli-a'].ok, true)
      assert.equal(probeRes.results['cli-b'].ok, true)
      assert.ok(elapsed < 800, `expected parallel probeAll < 800ms, took ${elapsed}ms`)
    } finally {
      await hub1.dispose()
      await env1.ctx.disposeAll()
    }

    // Second cold boot on fresh root hydrates live Codex catalog from disk with 0 spawns and working byId Map!
    const env2 = createMockHarnessContext({ withInject: true, cacheDir })
    const hub2 = apply(env2.ctx, {
      providers: [
        {
          id: 'codex',
          presetId: 'codex',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
          statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
          env: { FAKE_CODEX_STATUS_DELAY_MS: '300' },
        },
      ],
    }, env2.applyOpts)

    try {
      assert.equal(env2.getSpawnCount(), 0)
      const codexDriver = hub2.drivers.get('codex')
      assert.equal(codexDriver.catalogSource, 'cache')
      assert.ok(codexDriver.catalog.byId instanceof Map)
      const resolved = await codexDriver.resolveModel('gpt-6.2-sol')
      assert.equal(resolved.id, 'gpt-6.2-sol')
      assert.equal(env2.getSpawnCount(), 0, 'fresh disk-hydrated catalog must not re-spawn on resolveModel')

      // Deleting provider invalidates disk cache entry
      await env2.fetchRoutes.get('/api/agent-hub').fetch(new Request('http://localhost/api/agent-hub', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'delete-provider', id: 'codex' }),
      }))
      const afterDel = JSON.parse(readFileSync(join(cacheDir, 'catalogs.json'), 'utf8'))
      assert.equal(afterDel.entries.codex, undefined)
    } finally {
      await hub2.dispose()
      await env2.ctx.disposeAll()
    }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('Read-only saveConfig() remounts subagentBridge cleanly, SubagentBridge normalizes non-Error aborts & preamble, and AuthManager strips ANSI/punctuation & guards modifyRecord', async () => {
  // 1. Read-only saveConfig() (no configEditor) with ctx.inject still keeps subagents/tools mounted!
  const env = createMockHarnessContext({ withInject: true, readOnly: true })
  const hub = apply(env.ctx, {
    providers: [
      {
        id: 'cli-ro',
        driver: 'cli-exec',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-cli.mjs')],
      },
    ],
  }, env.applyOpts)
  try {
    assert.equal(env.tools.has('subagent_cli_ro'), true)
    await hub.saveConfig({
      providers: [
        {
          id: 'cli-ro',
          driver: 'cli-exec',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-cli.mjs')],
          roleHint: 'updated',
        },
      ],
    })
    assert.equal(env.tools.has('subagent_cli_ro'), true, 'subagent tool must stay mounted after read-only saveConfig()')

    // 2. Non-Error AbortSignal reason is normalized instead of throwing [object Object]
    const ac = new AbortController()
    ac.abort({ reason: 'user pressed stop' })
    await assert.rejects(
      () => env.tools.get('subagent_cli_ro').execute({ description: 'x', prompt: 'y' }, { agent: { session: {} }, signal: ac.signal }),
      err => err instanceof Error && err.name === 'AbortError' && err.message.includes('user pressed stop') && !err.message.includes('[object Object]'),
    )
  } finally {
    await hub.dispose()
    await env.ctx.disposeAll()
  }

  // 3. External orchestrator preamble does NOT advertise uncallable `subagent_*` tool names
  const bridge = new SubagentBridge({ get: () => undefined })
  bridge.registered = [
    { id: 'antigravity', toolName: 'subagent_antigravity', config: { displayName: 'Antigravity', driver: 'acp', advertiseToOrchestrator: true, roleHint: 'Planning' } },
    { id: 'codex', toolName: 'subagent_codex', config: { displayName: 'Codex', driver: 'codex', advertiseToOrchestrator: true, roleHint: 'Tests' } },
  ]
  const preamble = bridge.externalOrchestratorPreamble('antigravity', {
    enabled: true,
    shareWithExternalOrchestrators: true,
    additionalAgents: ['subagent_codex'],
    instructions: 'Verify all edits.',
  })
  assert.match(preamble, /Codex \(codex\): Tests/)
  assert.doesNotMatch(preamble, /\(subagent_codex,/)
  assert.match(preamble, /do not attempt to invoke DSH subagent_\* tool names directly/i)
  assert.match(preamble, /Verify all edits/)

  // 4. AuthManager strips ANSI codes & trailing punctuation from OAuth URLs and guards missing creds.modifyRecord
  assert.equal(
    extractAuthUrl('Visit \x1B[36mhttps://auth.example.com/login?a=1(ok)\x1B[0m).'),
    'https://auth.example.com/login?a=1(ok)',
  )
  assert.equal(
    extractAuthUrl('Link: \x1B]8;;https://a\x07https://auth.example.com/ok,'),
    'https://auth.example.com/ok',
  )
  assert.equal(extractDeviceCode('Code: \x1B[1mWXYZ-9876\x1B[0m'), 'WXYZ-9876')

  const flows = []
  const savedKeys = new Map()
  const auth = new AuthManager({
    get(k) {
      if (k === 'authorization') return { registerFlow: f => { flows.push(f); return () => {} } }
      // Intentionally omit `modifyRecord` to verify guard!
      if (k === 'credentials') return { set: async (ref, v) => savedKeys.set(ref, v) }
      return undefined
    },
  })
  auth.syncAuthorizationFlows([{ id: 'hub-test', displayName: 'Test', apiKeyEnv: 'TEST_KEY' }])
  assert.equal(flows.length, 1)
  await flows[0].run({ prompt: async () => '  sk-abc  ' })
  assert.equal(savedKeys.get('TEST_KEY'), 'sk-abc')
})
