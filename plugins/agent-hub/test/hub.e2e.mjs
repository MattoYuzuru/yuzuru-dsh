/**
 * Real End-to-End Test Suite for `@local/dsh-agent-hub` v0.2.0.
 *
 * Exercises real OS subprocesses, real `process.kill(pid, 0)` zombie checks,
 * real `SIGKILL` crash recovery, real local HTTP/SSE servers, real PNG image
 * files on disk, real Cordis fiber hot-reloads & unload grace timers, and live
 * `@local/dsh-agent-factory` `ModelCatalogService` contract compatibility.
 *
 * All filesystem artifacts are strictly isolated inside `os.tmpdir()`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { apply } from '../index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixture = name => join(__dirname, 'fixtures', name)

// Valid minimal 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

async function waitUntil(pred, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await pred()
    if (res) return res
    await new Promise(r => setTimeout(r, intervalMs))
  }
  return await pred()
}

async function collectChunks(iterable) {
  const chunks = []
  for await (const c of iterable) chunks.push(c)
  return chunks
}

/**
 * Full-fidelity mock DSH 0.2.2-rc.5 host environment backed by real OS subprocesses
 * (`node:child_process.spawn`), real `ctx.inject` scopes, real `sandboxPolicy` +
 * `approval` + `workingDirectory` + `attachments` + `configEditor` hot-reload, and
 * full OS PID tracking for zero-zombie verification.
 */
function createRealE2eHost(options = {}) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agent-hub-e2e-'))
  const cacheDir = Object.hasOwn(options, 'cacheDir') ? options.cacheDir : join(tempRoot, 'cache')
  const adapters = new Map()
  const subagentProviders = new Map()
  const tools = new Map()
  const promptSections = new Map()
  const fetchRoutes = new Map()
  const creds = new Map()
  const spawnedPids = new Set()
  const Context = { root: Symbol('root') }
  const rootDisposers = []
  const credListeners = new Set()

  const root = {
    id: 'e2e-root',
    effect(fn) { rootDisposers.push(fn()) },
    emitDispose() {
      for (const dispose of rootDisposers.splice(0).reverse()) dispose()
    },
  }

  let activeCleanups = []
  let savedConfig
  let currentConfig = options.initialConfig ?? { providers: [] }
  let reloadCount = 0
  let spawnCount = 0
  let subagentRegCount = 0
  let toolRegCount = 0
  let promptSectionRegCount = 0
  let fiberGen = 0

  let sandboxPolicyValue = options.sandboxPolicy ?? 'workspace-write'
  let approvalPolicyValue = options.approvalPolicy ?? 'ask'
  let approvalOverrideValue = options.approvalOverride ?? undefined
  let approvalRequestHandler = options.approvalRequest ?? null
  let workingDirValue = Object.hasOwn(options, 'workingDir') ? options.workingDir : tempRoot
  const attachmentsMap = new Map()

  const applyOpts = {
    cacheDir,
    deferredRefreshDelayMs: options.deferredRefreshDelayMs ?? Infinity,
    reloadGraceMs: options.reloadGraceMs ?? 1500,
    drainTimeoutMs: options.drainTimeoutMs ?? 5000,
  }

  const subprocess = {
    async spawn(spec) {
      spawnCount += 1
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd || process.cwd(),
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: [spec.stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
      if (child.pid) spawnedPids.add(child.pid)
      let stderrText = ''
      child.stderr?.on('data', d => { stderrText += d.toString('utf8') })
      const done = new Promise((resolve) => {
        child.on('exit', (exitCode, signal) => resolve({ exitCode, signal }))
      })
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
                  const buf = Buffer.from(stderrText, 'utf8')
                  return {
                    text: buf.subarray(fromByte).toString('utf8'),
                    nextOffset: buf.length,
                    lossy: false,
                  }
                },
              },
            }
          : {},
        done,
        terminate() {
          try { child.kill('SIGTERM') } catch {}
        },
        async waitForExit(signal) {
          if (signal?.aborted) return false
          return await new Promise((resolve) => {
            let settled = false
            const finish = (val) => {
              if (settled) return
              settled = true
              signal?.removeEventListener?.('abort', onAbort)
              resolve(val)
            }
            const onAbort = () => finish(false)
            signal?.addEventListener?.('abort', onAbort, { once: true })
            done.then(() => finish(true))
          })
        },
      }
    },
  }

  let makeFiberCtx

  const services = {
    llm: {
      registerAdapter(providers, adapter) {
        for (const p of providers) adapters.set(p, adapter)
        return () => { for (const p of providers) adapters.delete(p) }
      },
      listProviders() {
        return [...adapters.keys()].map(id => ({ id, name: id }))
      },
      async listModels(providerId) {
        const adapter = adapters.get(providerId)
        return adapter ? await adapter.listModels(providerId) : []
      },
      async resolveModelInfo(providerId, modelId) {
        const adapter = adapters.get(providerId)
        return adapter ? await adapter.resolveModel(providerId, modelId) : null
      },
    },
    subagents: {
      registerProvider(provider) {
        subagentRegCount += 1
        subagentProviders.set(provider.name, provider)
        return () => { subagentProviders.delete(provider.name) }
      },
      getProvider(name) {
        return subagentProviders.get(name)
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
    agents: {
      get(sessionId) {
        if (!sessionId) return undefined
        return { id: sessionId, session: { id: sessionId } }
      },
    },
    sandboxPolicy: {
      resolve() { return { mode: sandboxPolicyValue } },
      overrideOf() { return sandboxPolicyValue },
    },
    approval: {
      effectivePolicy() { return approvalPolicyValue },
      overrideOf() { return approvalOverrideValue },
      request(req) {
        if (approvalRequestHandler) return approvalRequestHandler(req, fiberGen)
        return Promise.resolve('rejected')
      },
    },
    workingDirectory: {
      get() { return workingDirValue },
    },
    attachments: {
      async readImage(ref) {
        const filePath = attachmentsMap.get(ref.id) ?? ref.path
        const data = readFileSync(filePath)
        return { ref, data }
      },
    },
    loader: {
      entries() {
        return [{
          options: {
            id: 'agent-hub',
            name: '@local/dsh-agent-hub',
            disabled: false,
            config: savedConfig ?? currentConfig,
          },
        }]
      },
    },
    configEditor: {
      async edit(_entry, fn) {
        const next = fn(savedConfig ?? currentConfig, {})
        const roundTripped = JSON.parse(JSON.stringify(next))
        if (!isDeepStrictEqual(roundTripped, next)) {
          throw new Error('YAML round-trip mismatch in configEditor.edit()')
        }
        savedConfig = roundTripped
        currentConfig = roundTripped
        reloadCount += 1
        const oldCleanups = activeCleanups
        activeCleanups = []
        for (const c of oldCleanups.reverse()) await c()
        apply(makeFiberCtx(), savedConfig, applyOpts)
      },
    },
    subprocess,
  }

  makeFiberCtx = () => {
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
        if (key === 'approval') {
          return {
            effectivePolicy: () => approvalPolicyValue,
            overrideOf: () => approvalOverrideValue,
            request: req => approvalRequestHandler ? approvalRequestHandler(req, gen) : Promise.resolve('rejected'),
          }
        }
        if (key === 'sandboxPolicy') {
          return {
            resolve: () => ({ mode: sandboxPolicyValue }),
            overrideOf: () => sandboxPolicyValue,
          }
        }
        if (key === 'workingDirectory') {
          return { get: () => workingDirValue }
        }
        return services[key]
      },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') activeCleanups.push(cleanup)
      },
      inject(deps, fn) {
        if (deps.every(d => services[d] !== undefined)) fn(fiberCtx)
      },
    }
    return fiberCtx
  }

  const ctx = makeFiberCtx()

  return {
    tempRoot,
    cacheDir,
    ctx,
    root,
    applyOpts,
    adapters,
    subagentProviders,
    tools,
    promptSections,
    fetchRoutes,
    creds,
    spawnedPids,
    attachmentsMap,
    setSecurity(opts = {}) {
      if (Object.hasOwn(opts, 'sandbox')) sandboxPolicyValue = opts.sandbox
      if (Object.hasOwn(opts, 'approval')) approvalPolicyValue = opts.approval
      if (Object.hasOwn(opts, 'approvalOverride')) approvalOverrideValue = opts.approvalOverride
      if (Object.hasOwn(opts, 'onApproval')) approvalRequestHandler = opts.onApproval
    },
    setWorkingDir(dir) { workingDirValue = dir },
    async disposeFiberOnly() {
      const todo = activeCleanups
      activeCleanups = []
      for (const c of todo.reverse()) await c()
    },
    async teardown() {
      root.emitDispose()
      const todo = activeCleanups
      activeCleanups = []
      for (const c of todo.reverse()) await c()
      // Give OS a tiny moment to reap terminated processes, then verify none linger.
      await waitUntil(() => [...spawnedPids].every(pid => !isPidAlive(pid)), 2000, 20)
      for (const pid of spawnedPids) {
        if (isPidAlive(pid)) {
          try { process.kill(pid, 'SIGKILL') } catch {}
        }
      }
      rmSync(tempRoot, { recursive: true, force: true })
    },
    getReloadCount: () => reloadCount,
    getSpawnCount: () => spawnCount,
    getRegCounts: () => ({
      subagents: subagentRegCount,
      tools: toolRegCount,
      promptSections: promptSectionRegCount,
    }),
    async apiPost(payload) {
      const route = fetchRoutes.get('/api/agent-hub')
      assert.ok(route, '/api/agent-hub route must be registered')
      const res = await route.fetch(new Request('http://local/api/agent-hub', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }))
      return { status: res.status, data: await res.json() }
    },
    async apiGet() {
      const route = fetchRoutes.get('/api/agent-hub')
      assert.ok(route, '/api/agent-hub route must be registered')
      const res = await route.fetch(new Request('http://local/api/agent-hub', { method: 'GET' }))
      return { status: res.status, data: await res.json() }
    },
  }
}

// =============================================================================
// E2E 1: Cold Boot, Disk Cache Hydration, Single Mount & Invalidation
// =============================================================================
test('E2E 1: Cold boot spawns 0 CLIs, single-mounts bridges, persists & hydrates disk cache across fresh roots, and invalidates on delete/key change', async (t) => {
  const sharedCacheDir = mkdtempSync(join(tmpdir(), 'agent-hub-e2e-cache-'))
  t.after(() => rmSync(sharedCacheDir, { recursive: true, force: true }))

  const initialConfig = {
    providers: [
      {
        id: 'antigravity',
        displayName: 'Antigravity',
        driver: 'acp',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-acp.mjs')],
        roles: { orchestrator: true, subagent: true },
        toolName: 'subagent_antigravity',
        advertiseToOrchestrator: true,
      },
      {
        id: 'codex',
        presetId: 'codex',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-codex.mjs')],
        roles: { orchestrator: true, subagent: true },
        advertiseToOrchestrator: true,
      },
      {
        id: 'openai-test',
        displayName: 'OpenAI Test',
        driver: 'openai-compat',
        enabled: true,
        baseURL: 'http://127.0.0.1:1/v1',
        apiKeyEnv: 'E2E_OPENAI_KEY',
        roles: { orchestrator: true, subagent: true },
        models: [{ id: 'gpt-static', name: 'GPT Static' }],
      },
    ],
  }

  // --- Boot #1 ---
  const host1 = createRealE2eHost({ cacheDir: sharedCacheDir, initialConfig })
  t.after(() => host1.teardown())

  apply(host1.ctx, initialConfig, host1.applyOpts)

  // Zero eager spawns during apply()!
  assert.equal(host1.getSpawnCount(), 0, 'cold apply() must perform 0 eager CLI spawns')
  // Exact single mount — zero double-mount!
  assert.deepEqual(host1.getRegCounts(), { subagents: 3, tools: 3, promptSections: 1 })

  // Explicit live refresh discovers models from real ACP + Codex child processes and writes catalogs.json
  const refreshed = await host1.apiPost({ action: 'refresh-models', id: 'antigravity' })
  assert.equal(refreshed.status, 200)
  const refreshedCodex = await host1.apiPost({ action: 'refresh-models', id: 'codex' })
  assert.equal(refreshedCodex.status, 200)

  const cacheFile = join(sharedCacheDir, 'catalogs.json')
  assert.ok(existsSync(cacheFile), 'catalogs.json must be written atomically')
  const rawCache = JSON.parse(readFileSync(cacheFile, 'utf8'))
  assert.equal(rawCache.version, 1)
  assert.ok(rawCache.entries.antigravity)
  assert.ok(rawCache.entries.codex)

  // Verify every child process spawned during refresh has exited cleanly (zero zombies)
  const exitedAfterRefresh = await waitUntil(
    () => [...host1.spawnedPids].every(pid => !isPidAlive(pid)),
    3000,
  )
  assert.ok(exitedAfterRefresh, 'all refreshCatalog subprocesses must exit cleanly')

  // --- Boot #2 on completely fresh Cordis root sharing the same cacheDir ---
  const host2 = createRealE2eHost({ cacheDir: sharedCacheDir, initialConfig })
  t.after(() => host2.teardown())

  apply(host2.ctx, initialConfig, host2.applyOpts)
  assert.equal(host2.getSpawnCount(), 0, 'warm boot from disk cache must perform 0 spawns')

  // Hydrated catalogs must have live `byId instanceof Map` so resolveModel & prepareCall work immediately!
  const agyAdapter = host2.adapters.get('antigravity')
  const agyModel = await agyAdapter.resolveModel('antigravity', 'gemini-4-neon')
  assert.equal(agyModel.id, 'gemini-4-neon')
  assert.equal(agyModel.name, 'Gemini 4 Neon')
  assert.equal(agyModel.reasoning.defaultEffort, 'high')

  const codexAdapter = host2.adapters.get('codex')
  const codexModel = await codexAdapter.resolveModel('codex', 'gpt-6.2-sol')
  assert.equal(codexModel.id, 'gpt-6.2-sol')
  assert.equal(codexModel.reasoning.defaultEffort, 'low')
  const prepared = await codexAdapter.prepareCall('codex', 'gpt-6.2-sol')
  assert.equal(prepared.model.id, 'gpt-6.2-sol')
  assert.equal(typeof prepared.stream, 'function')
  assert.equal(host2.getSpawnCount(), 0, 'resolveModel and prepareCall on hydrated catalog must trigger 0 spawns')

  // Verify snapshot reports catalogSource === 'cache' from hydrated cache
  const snap2 = await host2.apiGet()
  const agySnap = snap2.data.providers.find(p => p.id === 'antigravity')
  assert.equal(agySnap.live.catalogSource, 'cache')

  // Verify delete-provider immediately invalidates disk cache entry
  const delRes = await host2.apiPost({ action: 'delete-provider', id: 'antigravity' })
  assert.equal(delRes.status, 200)
  const afterDelCache = JSON.parse(readFileSync(cacheFile, 'utf8'))
  assert.equal(afterDelCache.entries.antigravity, undefined, 'deleted provider must be removed from disk cache')
  assert.ok(afterDelCache.entries.codex, 'remaining provider must stay in disk cache')
})

// =============================================================================
// E2E 2: Real Hot-Reload Session Preservation, Config-Changed Drain & Unload Grace
// =============================================================================
test('E2E 2: Hot-reload preserves live ACP, Codex & ANSI OAuth login subprocesses across unrelated reloads, drains config-changed drivers, and cleans up on genuine unload', async (t) => {
  const authDir = mkdtempSync(join(tmpdir(), 'agent-hub-e2e-auth-'))
  t.after(() => rmSync(authDir, { recursive: true, force: true }))
  const authFile = join(authDir, 'codex-logged-in')

  const initialConfig = {
    providers: [
      {
        id: 'antigravity',
        displayName: 'Antigravity',
        driver: 'acp',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-acp.mjs')],
        permissions: 'ask',
        roles: { orchestrator: true, subagent: true },
      },
      {
        id: 'codex',
        presetId: 'codex',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-codex.mjs')],
        roles: { orchestrator: true, subagent: true },
      },
      {
        id: 'codex-login',
        presetId: 'codex',
        enabled: false,
        command: process.execPath,
        args: [fixture('fake-codex.mjs')],
        loginArgs: [fixture('fake-codex.mjs'), 'login'],
        statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
        env: {
          FAKE_CODEX_AUTH_FILE: authFile,
          FAKE_CODEX_LOGIN_DELAY_MS: '350',
          FAKE_CODEX_ANSI_URL: '1',
        },
        roles: { orchestrator: true, subagent: true },
      },
    ],
  }

  const approvalGens = []
  const host = createRealE2eHost({
    initialConfig,
    sandboxPolicy: 'workspace-write',
    approvalPolicy: 'ask',
    approvalRequest: async (req, gen) => {
      approvalGens.push({ gen, tool: req.toolName, reason: req.reason })
      return 'allowed-once'
    },
    reloadGraceMs: 1200,
  })
  t.after(() => host.teardown())

  apply(host.ctx, initialConfig, host.applyOpts)

  // Start 3 concurrent real long-running operations simultaneously:
  // (a) Slow ACP turn requesting interactive permission AFTER reload
  const agyAdapter = host.adapters.get('antigravity')
  const agyTurnPromise = collectChunks(agyAdapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: 'e2e-agy-sess',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_RELOAD_PERM_AFTER:220' }] }],
  }))

  // (b) Slow Codex turn
  const codexAdapter = host.adapters.get('codex')
  const codexTurnPromise = collectChunks(codexAdapter.stream({
    provider: 'codex',
    model: 'gpt-6.2-sol',
    sessionId: 'e2e-codex-sess',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_SLOW:reload-safe' }] }],
  }))

  // (c) Slow CLI OAuth login emitting ANSI-escaped URL + device code
  const loginStart = await host.apiPost({ action: 'start-login', id: 'codex-login' })
  assert.equal(loginStart.status, 200)

  // Wait briefly so all 3 real child processes are genuinely running mid-flight
  await new Promise(r => setTimeout(r, 70))

  // Trigger an UNRELATED config hot-reload mid-flight (updating delegation)!
  const reloadRes = await host.apiPost({
    action: 'update-delegation',
    delegation: { enabled: true, additionalAgents: ['subagent_codex'] },
  })
  assert.equal(reloadRes.status, 200)
  assert.equal(host.getReloadCount(), 1)

  // All 3 operations must complete cleanly without any crash or "exit code none, signal none"!
  const [agyChunks, codexChunks] = await Promise.all([agyTurnPromise, codexTurnPromise])
  const agyText = agyChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  const codexText = codexChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.equal(agyChunks.find(c => c.type === 'finish')?.reason?.kind, 'stop')
  assert.equal(codexChunks.find(c => c.type === 'finish')?.reason?.kind, 'stop')
  assert.match(agyText, /RELOAD_PERM:(\d+):.*"optionId":"opt_allow"/)
  assert.match(codexText, /CODEX_SLOW\(reload-safe,pid=(\d+)\)/)

  // Approval MUST have executed on the NEW fiber (gen >= 2), proving dynamic `driver.ctx` rebinding!
  assert.ok(approvalGens.length >= 1)
  assert.ok(approvalGens[0].gen >= 2, `approval ran on stale fiber gen=${approvalGens[0].gen}`)

  const agyPidBefore = Number(agyText.match(/RELOAD_PERM:(\d+):/)[1])
  const codexPidBefore = Number(codexText.match(/pid=(\d+)\)/)[1])
  assert.ok(isPidAlive(agyPidBefore), 'adopted ACP child PID must remain alive after hot-reload')
  assert.ok(isPidAlive(codexPidBefore), 'adopted Codex child PID must remain alive after hot-reload')

  // Verify second turn on the reloaded fiber reuses the EXACT SAME live ACP & Codex PIDs!
  const agyTurn2 = await collectChunks(host.adapters.get('antigravity').stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: 'e2e-agy-sess',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'TRIGGER_RELOAD_PERM_AFTER:220' }] },
      { role: 'assistant', content: [{ type: 'text', text: agyText }] },
      { role: 'user', content: [{ type: 'text', text: 'TRIGGER_PID_SLOW:20' }] },
    ],
  }))
  const agyPidAfter = Number(agyTurn2.filter(c => c.type === 'text-delta').map(c => c.text).join('').match(/PID_OK:(\d+):/)[1])
  assert.equal(agyPidAfter, agyPidBefore, 'ACP session must preserve exact same child PID across hot-reload')

  // Wait for OAuth login to finish across reload and verify ANSI-cleaned URL + device code + auto-enable!
  const loginDone = await waitUntil(async () => {
    const st = await host.apiPost({ action: 'login-status', id: 'codex-login' })
    return st.data.login?.status === 'completed' ? st.data : null
  }, 4000, 30)
  assert.ok(loginDone, 'OAuth login must survive hot-reload and complete')
  assert.equal(loginDone.login.url, 'https://auth.openai.example/authorize?state=test')
  assert.equal(loginDone.login.code, 'ABCD-1234')
  assert.equal(loginDone.state.providers.find(p => p.id === 'codex-login').enabled, true)

  // --- Now trigger a CONFIG-CHANGED reload mid-turn on Codex (`env` changed) ---
  const codexDrainTurn = collectChunks(host.adapters.get('codex').stream({
    provider: 'codex',
    model: 'gpt-6.2-sol',
    sessionId: 'e2e-codex-sess',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'TRIGGER_SLOW:reload-safe' }] },
      { role: 'assistant', content: [{ type: 'text', text: codexText }] },
      { role: 'user', content: [{ type: 'text', text: 'TRIGGER_SLOW:drain-turn' }] },
    ],
  }))
  await new Promise(r => setTimeout(r, 25))
  const curSnap = await host.apiGet()
  const updatedCodex = {
    ...curSnap.data.providers.find(p => p.id === 'codex'),
    env: { CODEX_E2E_ENV_BUMP: '2' },
  }
  const cfgChangeRes = await host.apiPost({ action: 'upsert-provider', provider: updatedCodex })
  assert.equal(cfgChangeRes.status, 200)

  // In-flight turn must drain cleanly to 'stop' on the old PID!
  const drainChunks = await codexDrainTurn
  assert.equal(drainChunks.find(c => c.type === 'finish')?.reason?.kind, 'stop')
  const drainText = drainChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(drainText, new RegExp(`CODEX_SLOW\\(drain-turn,pid=${codexPidBefore}\\)`))

  // After drain completes, the superseded old Codex PID must exit cleanly!
  const oldCodexDead = await waitUntil(() => !isPidAlive(codexPidBefore), 3000)
  assert.ok(oldCodexDead, 'superseded Codex PID must terminate once in-flight turn finishes draining')

  // Next Codex turn spawns a fresh PID with the updated config!
  const codexFresh = await collectChunks(host.adapters.get('codex').stream({
    provider: 'codex',
    model: 'gpt-6.2-sol',
    sessionId: 'e2e-codex-sess',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_SLOW:fresh-after-config' }] }],
  }))
  const codexPidNew = Number(codexFresh.filter(c => c.type === 'text-delta').map(c => c.text).join('').match(/pid=(\d+)\)/)[1])
  assert.notEqual(codexPidNew, codexPidBefore, 'config-changed Codex must spawn a fresh child PID')

  // --- Genuine plugin unload (no replacement fiber arrives within short reloadGraceMs) ---
  const hostUnload = createRealE2eHost({
    initialConfig: {
      providers: [{
        id: 'antigravity',
        displayName: 'Antigravity',
        driver: 'acp',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-acp.mjs')],
        roles: { orchestrator: true, subagent: false },
      }],
    },
    reloadGraceMs: 120,
  })
  t.after(() => hostUnload.teardown())
  apply(hostUnload.ctx, {
    providers: [{
      id: 'antigravity',
      displayName: 'Antigravity',
      driver: 'acp',
      enabled: true,
      command: process.execPath,
      args: [fixture('fake-acp.mjs')],
      roles: { orchestrator: true, subagent: false },
    }],
  }, hostUnload.applyOpts)

  const uChunks = await collectChunks(hostUnload.adapters.get('antigravity').stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: 'unload-sess',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_PID_SLOW:15' }] }],
  }))
  const unloadPid = Number(uChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('').match(/PID_OK:(\d+):/)[1])
  assert.ok(isPidAlive(unloadPid), 'ACP child PID must be alive before unload')

  // Simulate fiber disposal WITHOUT replacement fiber
  await hostUnload.disposeFiberOnly()
  // Should still be parked briefly (<120ms), then terminated cleanly once grace timer fires!
  const unloadDead = await waitUntil(() => !isPidAlive(unloadPid), 3000)
  assert.ok(unloadDead, 'parked ACP child PID must be terminated after reloadGraceMs expires on genuine unload')
})

// =============================================================================
// E2E 3: Zero-Zombie-Leak Under Handshake Failure, Hang/Abort & Pre-Spawn Dispose
// =============================================================================
test('E2E 3: Zero zombie OS processes on ACP session/new failure/hang, Codex thread/start failure/hang, and pre-spawn dispose race', async (t) => {
  const host = createRealE2eHost({
    initialConfig: {
      providers: [
        {
          id: 'acp-fail',
          displayName: 'ACP Fail',
          driver: 'acp',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-acp.mjs')],
          env: { FAKE_ACP_FAIL_SESSION_NEW: '1' },
          roles: { orchestrator: true, subagent: true },
        },
        {
          id: 'acp-hang',
          displayName: 'ACP Hang',
          driver: 'acp',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-acp.mjs')],
          env: { FAKE_ACP_HANG_SESSION_NEW: '1' },
          roles: { orchestrator: true, subagent: true },
        },
        {
          id: 'codex-fail',
          displayName: 'Codex Fail',
          driver: 'codex',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-codex.mjs')],
          env: { FAKE_CODEX_FAIL_THREAD_START: '1' },
          roles: { orchestrator: true, subagent: true },
        },
        {
          id: 'codex-hang',
          displayName: 'Codex Hang',
          driver: 'codex',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-codex.mjs')],
          env: { FAKE_CODEX_HANG_THREAD_START: '1' },
          roles: { orchestrator: true, subagent: true },
        },
      ],
    },
  })
  t.after(() => host.teardown())

  apply(host.ctx, {
    providers: [
      {
        id: 'acp-fail',
        displayName: 'ACP Fail',
        driver: 'acp',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-acp.mjs')],
        env: { FAKE_ACP_FAIL_SESSION_NEW: '1' },
        roles: { orchestrator: true, subagent: true },
      },
      {
        id: 'acp-hang',
        displayName: 'ACP Hang',
        driver: 'acp',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-acp.mjs')],
        env: { FAKE_ACP_HANG_SESSION_NEW: '1' },
        roles: { orchestrator: true, subagent: true },
      },
      {
        id: 'codex-fail',
        displayName: 'Codex Fail',
        driver: 'codex',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-codex.mjs')],
        env: { FAKE_CODEX_FAIL_THREAD_START: '1' },
        roles: { orchestrator: true, subagent: true },
      },
      {
        id: 'codex-hang',
        displayName: 'Codex Hang',
        driver: 'codex',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-codex.mjs')],
        env: { FAKE_CODEX_HANG_THREAD_START: '1' },
        roles: { orchestrator: true, subagent: true },
      },
    ],
  }, host.applyOpts)

  // 1. ACP orchestrator ensure() failure on session/new
  const acpFailChunks = await collectChunks(host.adapters.get('acp-fail').stream({
    provider: 'acp-fail',
    model: 'gemini-4-neon',
    sessionId: 's-acp-fail',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }))
  assert.equal(acpFailChunks.find(c => c.type === 'finish')?.reason?.kind, 'error')

  // 2. ACP subagent session/new failure settles cleanly (never rejects!)
  const acpSubFailRun = await host.subagentProviders.get('agent-hub:acp-fail').start({
    cwd: host.tempRoot,
    prompt: 'hello',
    signal: new AbortController().signal,
  })
  const acpSubFailRes = await acpSubFailRun.result
  assert.equal(acpSubFailRes.stopReason, 'error')
  assert.match(acpSubFailRes.diagnostic, /session\/new boom/)

  // 3. ACP subagent hang + abort
  const acpHangAc = new AbortController()
  const acpSubHangRun = await host.subagentProviders.get('agent-hub:acp-hang').start({
    cwd: host.tempRoot,
    prompt: 'hang',
    signal: acpHangAc.signal,
  })
  setTimeout(() => acpHangAc.abort(new Error('user cancelled ACP hang')), 80)
  const acpSubHangRes = await acpSubHangRun.result
  assert.equal(acpSubHangRes.stopReason, 'aborted')

  // 4. Codex orchestrator ensure() failure on thread/start
  const codexFailChunks = await collectChunks(host.adapters.get('codex-fail').stream({
    provider: 'codex-fail',
    model: 'gpt-6.2-sol',
    sessionId: 's-codex-fail',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }))
  assert.equal(codexFailChunks.find(c => c.type === 'finish')?.reason?.kind, 'error')

  // 5. Codex subagent thread/start failure settles cleanly
  const codexSubFailRun = await host.subagentProviders.get('agent-hub:codex-fail').start({
    cwd: host.tempRoot,
    prompt: 'hello',
    signal: new AbortController().signal,
  })
  const codexSubFailRes = await codexSubFailRun.result
  assert.equal(codexSubFailRes.stopReason, 'error')
  assert.match(codexSubFailRes.diagnostic, /thread\/start boom/)

  // 6. Codex subagent pre-spawn synchronous dispose() race!
  const codexHangRun = await host.subagentProviders.get('agent-hub:codex-hang').start({
    cwd: host.tempRoot,
    prompt: 'dispose immediately',
    signal: new AbortController().signal,
  })
  codexHangRun.dispose()
  const codexHangRes = await codexHangRun.result
  assert.equal(codexHangRes.stopReason, 'aborted')

  // Verify at least 5 real OS subprocesses were spawned and ZERO are still alive!
  assert.ok(host.spawnedPids.size >= 5, `expected >= 5 real spawned PIDs, got ${host.spawnedPids.size}`)
  const allDead = await waitUntil(
    () => [...host.spawnedPids].every(pid => !isPidAlive(pid)),
    3000,
    25,
  )
  const survivors = [...host.spawnedPids].filter(pid => isPidAlive(pid))
  assert.ok(allDead, `ZOMBIE SUBPROCESS LEAK DETECTED! Alive PIDs: ${survivors.join(', ')}`)
})

// =============================================================================
// E2E 4: Real Sandbox Policy Matrix Across All 3 CLI Drivers (ACP, Codex, Claude)
// =============================================================================
test('E2E 4: Sandbox policy matrix enforced fail-closed across real ACP, Codex, and Claude subprocesses', async (t) => {
  const initialConfig = {
    providers: [
      {
        id: 'antigravity',
        displayName: 'Antigravity',
        driver: 'acp',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-acp.mjs')],
        permissions: 'auto',
        roles: { orchestrator: true, subagent: true },
      },
      {
        id: 'codex',
        presetId: 'codex',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-codex.mjs')],
        permissions: 'auto',
        roles: { orchestrator: true, subagent: true },
      },
      {
        id: 'claude-code',
        presetId: 'claude-code',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-claude.mjs')],
        orchestratorPermissionMode: 'bypassPermissions',
        roles: { orchestrator: true, subagent: true },
      },
    ],
  }

  const host = createRealE2eHost({ initialConfig })
  t.after(() => host.teardown())
  apply(host.ctx, initialConfig, host.applyOpts)

  // --- Scenario A: (sandbox: read-only, approval: never) -> NEVER escalate! ---
  host.setSecurity({ sandbox: 'read-only', approval: 'never', approvalOverride: 'never' })

  // ACP rejects tool permission (must NOT allow!)
  const acpRo = await collectChunks(host.adapters.get('antigravity').stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: 'sec-ro-acp',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_PERMISSION' }] }],
  }))
  const acpRoText = acpRo.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(acpRoText, /"optionId":"opt_reject"/, 'ACP must reject permission under (read-only, never)')

  // Codex thread/start receives sandbox: read-only, approvalPolicy: never
  const codexRo = await collectChunks(host.adapters.get('codex').stream({
    provider: 'codex',
    model: 'gpt-6.2-sol',
    sessionId: 'sec-ro-codex',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_ECHO_SECURITY' }] }],
  }))
  const codexRoMeta = JSON.parse(codexRo.filter(c => c.type === 'text-delta').map(c => c.text).join('').split('SECURITY:')[1])
  assert.equal(codexRoMeta.threadStart.sandbox, 'read-only')
  assert.equal(codexRoMeta.threadStart.approvalPolicy, 'never')

  // Claude Code clamps bypassPermissions -> plan under read-only!
  const claudeRo = await collectChunks(host.adapters.get('claude-code').stream({
    provider: 'claude-code',
    model: 'claude-sonnet-5-5',
    sessionId: 'sec-ro-claude',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_ECHO_META' }] }],
  }))
  const claudeRoMeta = JSON.parse(claudeRo.filter(c => c.type === 'text-delta').map(c => c.text).join('').split('META:')[1])
  assert.equal(claudeRoMeta.permMode, 'plan', 'Claude must clamp bypassPermissions to plan under read-only')

  // --- Scenario B: (sandbox: workspace-write, approval: ask) -> interactive approval bridge ---
  const approvalPrompts = []
  host.setSecurity({
    sandbox: 'workspace-write',
    approval: 'ask',
    approvalOverride: undefined,
    onApproval: async (req) => {
      approvalPrompts.push(req)
      return 'allowed-once'
    },
  })

  const codexAsk = await collectChunks(host.adapters.get('codex').stream({
    provider: 'codex',
    model: 'gpt-6.2-sol',
    sessionId: 'sec-ask-codex',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_APPROVAL' }] }],
  }))
  const codexAskText = codexAsk.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(codexAskText, /CODEX_APPROVAL:\{"decision":"accept"\}/)
  assert.equal(approvalPrompts.length, 1)
  assert.match(approvalPrompts[0].reason, /npm run deploy/)

  // Claude Code clamps bypassPermissions -> acceptEdits under (workspace-write, ask)
  const claudeWw = await collectChunks(host.adapters.get('claude-code').stream({
    provider: 'claude-code',
    model: 'claude-sonnet-5-5',
    sessionId: 'sec-ww-claude',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_ECHO_META' }] }],
  }))
  const claudeWwMeta = JSON.parse(claudeWw.filter(c => c.type === 'text-delta').map(c => c.text).join('').split('META:')[1])
  assert.equal(claudeWwMeta.permMode, 'acceptEdits', 'Claude must clamp bypassPermissions to acceptEdits under (workspace-write, ask)')

  // Under (workspace-write, never) Claude clamps bypassPermissions -> dontAsk
  host.setSecurity({ sandbox: 'workspace-write', approval: 'never', approvalOverride: 'never' })
  const claudeWwNever = await collectChunks(host.adapters.get('claude-code').stream({
    provider: 'claude-code',
    model: 'claude-sonnet-5-5',
    sessionId: 'sec-ww-never-claude',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_ECHO_META' }] }],
  }))
  const claudeWwNeverMeta = JSON.parse(claudeWwNever.filter(c => c.type === 'text-delta').map(c => c.text).join('').split('META:')[1])
  assert.equal(claudeWwNeverMeta.permMode, 'dontAsk', 'Claude must clamp bypassPermissions to dontAsk under (workspace-write, never)')

  // --- Scenario C: (sandbox: danger-full-access, approval: never) -> explicit full bypass allowed ---
  host.setSecurity({ sandbox: 'danger-full-access', approval: 'never', approvalOverride: 'never' })

  const acpFull = await collectChunks(host.adapters.get('antigravity').stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: 'sec-full-acp',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_PERMISSION' }] }],
  }))
  assert.match(acpFull.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /"optionId":"opt_allow"/)

  const codexFull = await collectChunks(host.adapters.get('codex').stream({
    provider: 'codex',
    model: 'gpt-6.2-sol',
    sessionId: 'sec-full-codex',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_ECHO_SECURITY' }] }],
  }))
  const codexFullMeta = JSON.parse(codexFull.filter(c => c.type === 'text-delta').map(c => c.text).join('').split('SECURITY:')[1])
  assert.equal(codexFullMeta.threadStart.sandbox, 'danger-full-access')
  assert.equal(codexFullMeta.threadStart.approvalPolicy, 'never')

  const claudeFull = await collectChunks(host.adapters.get('claude-code').stream({
    provider: 'claude-code',
    model: 'claude-sonnet-5-5',
    sessionId: 'sec-full-claude',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_ECHO_META' }] }],
  }))
  const claudeFullMeta = JSON.parse(claudeFull.filter(c => c.type === 'text-delta').map(c => c.text).join('').split('META:')[1])
  assert.equal(claudeFullMeta.permMode, 'bypassPermissions')

  // Also test workspace-less session (`workingDirectory.get() === undefined`) falls back to `process.cwd()`!
  host.setWorkingDir(undefined)
  const agyNoCwd = await collectChunks(host.adapters.get('antigravity').stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: 'sec-nocwd-acp',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_PID_SLOW:10' }] }],
  }))
  const noCwdText = agyNoCwd.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.ok(noCwdText.includes(`CWD=${process.cwd()}`), 'workspace-less session must fall back to process.cwd()')
})

// =============================================================================
// E2E 5: Real Codex `SIGKILL` Crash Recovery Without Amnesia + Rich Telemetry
// =============================================================================
test('E2E 5: Real Codex SIGKILL crash recovery replays full conversation history on fresh PID without amnesia', async (t) => {
  const initialConfig = {
    providers: [{
      id: 'codex',
      presetId: 'codex',
      enabled: true,
      command: process.execPath,
      args: [fixture('fake-codex.mjs')],
      roles: { orchestrator: true, subagent: false },
    }],
  }

  const host = createRealE2eHost({ initialConfig })
  t.after(() => host.teardown())
  apply(host.ctx, initialConfig, host.applyOpts)

  const adapter = host.adapters.get('codex')
  const history = [
    { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Remember secret code: ALPHA-777.' }] },
  ]

  // Turn 1
  const t1 = await collectChunks(adapter.stream({
    provider: 'codex',
    model: 'gpt-6.2-sol',
    sessionId: 'codex-sigkill-sess',
    messages: history,
  }))
  assert.equal(t1.find(c => c.type === 'finish')?.reason?.kind, 'stop')
  const [pid1] = [...host.spawnedPids]
  assert.ok(isPidAlive(pid1), 'Codex child PID must be alive after Turn 1')

  // Send REAL OS SIGKILL to the live Codex child process between turns!
  process.kill(pid1, 'SIGKILL')
  const killed = await waitUntil(() => !isPidAlive(pid1), 2000)
  assert.ok(killed, 'SIGKILL must terminate Codex PID 1')

  // Turn 2: Codex must recover cleanly on a new PID and replay the full prior transcript!
  history.push({ id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Noted ALPHA-777.' }] })
  history.push({ id: 'u2', role: 'user', content: [{ type: 'text', text: 'What was my secret code?' }] })

  const t2 = await collectChunks(adapter.stream({
    provider: 'codex',
    model: 'gpt-6.2-sol',
    sessionId: 'codex-sigkill-sess',
    messages: history,
  }))
  assert.equal(t2.find(c => c.type === 'finish')?.reason?.kind, 'stop')
  assert.equal(host.spawnedPids.size, 2, 'must spawn a fresh Codex child PID after SIGKILL')
  const t2Text = t2.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(t2Text, /ALPHA-777/, 'recovered Codex thread must replay prior user turn')
  assert.match(t2Text, /Noted ALPHA-777/, 'recovered Codex thread must replay prior assistant turn')
  assert.match(t2Text, /What was my secret code\?/, 'recovered Codex thread must include latest turn')

  // Verify Turn 3 also reports rich commandExecution/fileChange traces + cached/reasoning token usage
  history.push({ id: 'a2', role: 'assistant', content: [{ type: 'text', text: t2Text }] })
  history.push({ id: 'u3', role: 'user', content: [{ type: 'text', text: 'TRIGGER_RICH_ITEMS' }] })
  const t3 = await collectChunks(adapter.stream({
    provider: 'codex',
    model: 'gpt-6.2-sol',
    sessionId: 'codex-sigkill-sess',
    messages: history,
  }))
  const finish3 = t3.find(c => c.type === 'finish')
  const usage3 = t3.find(c => c.type === 'usage')?.usage
  assert.equal(finish3.reason.kind, 'stop')
  assert.ok(usage3, 'Codex must emit a usage chunk from thread/tokenUsage/updated')
  assert.equal(usage3.cacheReadTokens, 40)
  assert.equal(usage3.cacheWriteTokens, 10)
  assert.equal(usage3.reasoningTokens, 8)
  const reasoning3 = t3.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  assert.match(reasoning3, /npm test/)
  assert.match(reasoning3, /index\.js/)
})

// =============================================================================
// E2E 6: Real Claude Stdin + Partial Streaming + PNG + Temp --mcp-config + EPIPE
// =============================================================================
test('E2E 6: Real Claude stdin delivery, PNG multimodal, temp --mcp-config cleanup, partial streaming dedup, EOF flush, and early-exit EPIPE safety', async (t) => {
  const initialConfig = {
    providers: [
      {
        id: 'claude-code',
        presetId: 'claude-code',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-claude.mjs')],
        mcpServers: [
          {
            name: 'local-fs',
            command: '/usr/bin/env',
            args: ['echo', 'ok'],
            env: [{ name: 'MCP_TOKEN', value: 'secret-mcp' }],
          },
          {
            name: 'remote-docs',
            type: 'http',
            url: 'https://docs.example/mcp',
            headers: [{ name: 'Authorization', value: 'Bearer xyz' }],
          },
        ],
        roles: { orchestrator: true, subagent: true },
      },
      {
        id: 'claude-epipe',
        presetId: 'claude-code',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-claude.mjs')],
        env: { FAKE_CLAUDE_EARLY_EXIT: '1' },
        roles: { orchestrator: true, subagent: false },
      },
    ],
  }

  const host = createRealE2eHost({ initialConfig })
  t.after(() => host.teardown())
  apply(host.ctx, initialConfig, host.applyOpts)

  // Write real PNG attachment into tempRoot and register in mock `attachments` service
  const pngPath = join(host.tempRoot, 'sample.png')
  writeFileSync(pngPath, TINY_PNG)
  host.attachmentsMap.set('att-png-1', pngPath)

  // 1. Prompt starting with `--help` + secret + PNG attachment + ACP->Claude mcpServers translation!
  const beforeTmpDirs = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('dsh-agent-hub-claude-')))
  const chunks = await collectChunks(host.adapters.get('claude-code').stream({
    provider: 'claude-code',
    model: 'claude-sonnet-5-5',
    sessionId: 'e2e-claude-1',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '--help SECRET_PROMPT_TOKEN TRIGGER_ECHO_META' },
        { type: 'image', attachment: { id: 'att-png-1', mediaType: 'image/png', name: 'sample.png' } },
      ],
    }],
  }))

  assert.equal(chunks.find(c => c.type === 'finish')?.reason?.kind, 'stop')
  const fullText = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  const meta = JSON.parse(fullText.split('META:')[1])

  // Prompt MUST NEVER appear in argv!
  assert.ok(!meta.argv.some(a => a.includes('SECRET_PROMPT_TOKEN') || a === '--help'), 'prompt must never leak into argv')
  assert.ok(meta.argv.includes('--include-partial-messages'))
  assert.equal(meta.images, 1, 'real PNG image must be transmitted via stream-json input')
  assert.deepEqual(meta.mcp, {
    mcpServers: {
      'local-fs': { type: 'stdio', command: '/usr/bin/env', args: ['echo', 'ok'], env: { MCP_TOKEN: 'secret-mcp' } },
      'remote-docs': { type: 'http', url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer xyz' } },
    },
  })

  // Verify the temporary --mcp-config file and its 0o700 dir were deleted cleanly after turn exit!
  const mcpIdx = meta.argv.indexOf('--mcp-config')
  assert.ok(mcpIdx >= 0)
  const mcpFilePath = meta.argv[mcpIdx + 1]
  assert.ok(!existsSync(mcpFilePath), 'temp mcp.json must be cleaned up after turn completes')
  assert.ok(!existsSync(dirname(mcpFilePath)), 'temp 0o700 mcp dir must be removed after turn completes')
  const afterTmpDirs = readdirSync(tmpdir()).filter(n => n.startsWith('dsh-agent-hub-claude-') && !beforeTmpDirs.has(n))
  assert.deepEqual(afterTmpDirs, [], 'zero leftover dsh-agent-hub-claude-* temp dirs')

  // 2. Partial streaming dedup + tool_result trace + EOF flush without trailing newline
  const partialChunks = await collectChunks(host.adapters.get('claude-code').stream({
    provider: 'claude-code',
    model: 'claude-sonnet-5-5',
    sessionId: 'e2e-claude-partial',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_PARTIAL_TOOL' }] }],
  }))
  assert.equal(partialChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Part A Part B')
  const partialReasoning = partialChunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  assert.ok(partialReasoning.includes('Checking files.'))
  assert.ok(partialReasoning.includes('Read'))
  assert.ok(partialReasoning.includes('✔ Read'))
  assert.equal(partialChunks.find(c => c.type === 'usage')?.usage?.cacheReadTokens, 5)

  // 3. Early-exit EPIPE safety — large stdin write to immediately exiting CLI must NOT throw uncaught EPIPE!
  const bigPrompt = 'X'.repeat(128 * 1024)
  const epipeChunks = await collectChunks(host.adapters.get('claude-epipe').stream({
    provider: 'claude-epipe',
    model: 'claude-sonnet-5-5',
    sessionId: 'e2e-claude-epipe',
    messages: [{ role: 'user', content: [{ type: 'text', text: bigPrompt }] }],
  }))
  const epipeFinish = epipeChunks.find(c => c.type === 'finish')
  assert.equal(epipeFinish?.reason?.kind, 'error')
  assert.match(epipeFinish?.reason?.failure?.message ?? '', /exited with code 2/)
  assert.match(epipeFinish?.reason?.failure?.message ?? '', /Simulated early CLI exit/)
})

// =============================================================================
// E2E 7: Real Local HTTP OpenAI + Gemini + Agent Factory ModelCatalogService Contract
// =============================================================================
test('E2E 7: Real local HTTP OpenAI & Gemini multimodal/thinking/parallel-tools + live @local/dsh-agent-factory ModelCatalogService contract', async (t) => {
  const receivedRequests = []
  let openaiCallCount = 0

  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const body = rawBody ? JSON.parse(rawBody) : null
    receivedRequests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    })

    // OpenAI /v1/models
    if (req.url === '/openai/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        data: [{ id: 'deepseek-reasoner', owned_by: 'deepseek' }],
      }))
      return
    }

    // OpenAI /v1/chat/completions (first call simulates 400 rejecting stream_options, retry succeeds with parallel tool calls!)
    if (req.url === '/openai/v1/chat/completions') {
      openaiCallCount += 1
      if (openaiCallCount === 1 && body?.stream_options) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Planning two tools.' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_file', arguments: '{"path":' } }] } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', function: { name: 'list_dir', arguments: '{"dir":' } }] } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.js"}' } }] } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '"src"}' } }] } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 30, completion_tokens: 15 } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    // Gemini streaming endpoint
    if (req.url.startsWith('/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({
        candidates: [{
          content: {
            parts: [
              { thought: true, text: 'Gemini deep thought.' },
              { text: 'Gemini saw the PNG!' },
            ],
          },
          finishReason: 'STOP',
        }],
        usageMetadata: {
          promptTokenCount: 50,
          candidatesTokenCount: 20,
          cachedContentTokenCount: 12,
          thoughtsTokenCount: 7,
        },
      })}\n\n`)
      res.end()
      return
    }

    res.writeHead(404)
    res.end('not found')
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port

  const initialConfig = {
    providers: [
      {
        id: 'local-deepseek',
        displayName: 'Local DeepSeek',
        driver: 'openai-compat',
        apiStyle: 'openai-completions',
        enabled: true,
        baseURL: `http://127.0.0.1:${port}/openai/v1`,
        apiKeyEnv: 'E2E_DS_KEY',
        roles: { orchestrator: true, subagent: true },
        models: [{ id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', reasoning: true, maxTokensField: 'max_completion_tokens' }],
      },
      {
        id: 'local-gemini',
        displayName: 'Local Gemini',
        driver: 'openai-compat',
        apiStyle: 'google-generative-ai',
        enabled: true,
        baseURL: `http://127.0.0.1:${port}/gemini/v1beta`,
        apiKeyEnv: 'E2E_GEM_KEY',
        roles: { orchestrator: true, subagent: false },
        models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true, reasoningEfforts: ['low', 'medium', 'high'] }],
      },
      {
        id: 'subagent-only-cli',
        displayName: 'Subagent CLI',
        driver: 'cli-exec',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-cli.mjs')],
        outputMode: 'jsonl',
        env: { FAKE_CLI_JSONL: '1' },
        roles: { orchestrator: false, subagent: true },
        defaultModel: 'cli-v1',
        roleHint: 'Specialized JSONL CLI worker',
      },
    ],
  }

  const host = createRealE2eHost({ initialConfig })
  t.after(() => host.teardown())
  host.creds.set('E2E_DS_KEY', 'sk-ds-secret')
  host.creds.set('E2E_GEM_KEY', 'AIza-gem-secret')

  const pngPath = join(host.tempRoot, 'img.png')
  writeFileSync(pngPath, TINY_PNG)
  host.attachmentsMap.set('att-http-png', pngPath)

  apply(host.ctx, initialConfig, host.applyOpts)

  // 1. OpenAI-compat: multimodal image_url + max_completion_tokens + stream_options 400 fallback + parallel tool calls + reasoning_content round-trip!
  const dsChunks = await collectChunks(host.adapters.get('local-deepseek').stream({
    provider: 'local-deepseek',
    model: 'deepseek-reasoner',
    maxTokens: 2048,
    system: 'Use tools carefully.',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this image' },
          { type: 'image', attachment: { id: 'att-http-png', mediaType: 'image/png', name: 'img.png' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'Earlier thought preserved' },
          { type: 'tool-call', id: 'prev_tc', name: 'stat', arguments: { f: 'x' } },
        ],
      },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'prev_tc', content: [{ type: 'text', text: 'ok' }] }],
      },
      { role: 'user', content: [{ type: 'text', text: 'Run two tools in parallel' }] },
    ],
  }))

  assert.equal(openaiCallCount, 2, 'must retry once without stream_options on HTTP 400')
  const retryReq = receivedRequests.filter(r => r.url === '/openai/v1/chat/completions')[1]
  assert.equal(retryReq.body.stream_options, undefined)
  assert.equal(retryReq.body.max_completion_tokens, 2048)
  assert.equal(retryReq.body.max_tokens, undefined)
  assert.equal(retryReq.body.messages[0].role, 'system')
  assert.equal(retryReq.body.messages[0].content, 'Use tools carefully.')
  assert.equal(retryReq.body.messages[1].content[1].type, 'image_url')
  assert.ok(retryReq.body.messages[1].content[1].image_url.url.startsWith('data:image/png;base64,'))
  assert.equal(retryReq.body.messages[2].reasoning_content, 'Earlier thought preserved')

  // Verify both parallel tool calls were decoded cleanly via DSH block-start/tool-call-delta/block-end!
  const tcStarts = dsChunks.filter(c => c.type === 'block-start' && c.blockType === 'tool-call')
  const tcEnds = dsChunks.filter(c => c.type === 'block-end' && c.block?.type === 'tool-call')
  assert.equal(tcStarts.length, 2)
  assert.equal(tcEnds.length, 2)
  assert.equal(tcEnds[0].block.id, 'call_a')
  assert.equal(tcEnds[0].block.name, 'read_file')
  assert.deepEqual(JSON.parse(tcEnds[0].block.arguments), { path: 'a.js' })
  assert.equal(tcEnds[1].block.id, 'call_b')
  assert.equal(tcEnds[1].block.name, 'list_dir')
  assert.deepEqual(JSON.parse(tcEnds[1].block.arguments), { dir: 'src' })
  assert.equal(dsChunks.find(c => c.type === 'finish')?.reason?.kind, 'tool-calls')

  // 2. Gemini: x-goog-api-key header (NEVER ?key= in URL!), thinkingConfig, inlineData PNG, cached+thoughts usage!
  const gemChunks = await collectChunks(host.adapters.get('local-gemini').stream({
    provider: 'local-gemini',
    model: 'gemini-2.5-pro',
    reasoningEffort: 'high',
    system: 'Be concise.',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Describe PNG' },
        { type: 'image', attachment: { id: 'att-http-png', mediaType: 'image/png', name: 'img.png' } },
      ],
    }],
  }))

  const gemReq = receivedRequests.find(r => r.url.startsWith('/gemini/'))
  assert.ok(!gemReq.url.includes('key='), 'Gemini API key must NEVER appear in URL query string')
  assert.equal(gemReq.headers['x-goog-api-key'], 'AIza-gem-secret')
  assert.deepEqual(gemReq.body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingBudget: 24576 })
  assert.equal(gemReq.body.contents[0].parts[1].inlineData.mimeType, 'image/png')
  assert.equal(gemReq.body.contents[0].parts[1].inlineData.data, TINY_PNG.toString('base64'))

  const gemFinish = gemChunks.find(c => c.type === 'finish')
  const gemUsage = gemChunks.find(c => c.type === 'usage')?.usage
  assert.equal(gemFinish.reason.kind, 'stop')
  assert.ok(gemUsage, 'Gemini must emit a usage chunk')
  assert.equal(gemUsage.cacheReadTokens, 12)
  assert.equal(gemUsage.reasoningTokens, 7)

  // 3. Subagent-only `cli-exec` JSONL subagent execution (including EOF flush without newline)
  const cliRun = await host.subagentProviders.get('agent-hub:subagent-only-cli').start({
    cwd: host.tempRoot,
    prompt: 'check-jsonl',
    signal: new AbortController().signal,
  })
  const cliRes = await cliRun.result
  assert.equal(cliRes.stopReason, 'completed')
  assert.equal(cliRes.output?.[0]?.text, 'CLI_JSONL_1: check-jsonl')

  // 4. Live `@local/dsh-agent-factory` `ModelCatalogService` read-only contract smoke check!
  const agentFactoryCatalogPath = process.env.DSH_AGENT_FACTORY_CATALOG_PATH || ''
  if (existsSync(agentFactoryCatalogPath)) {
    const { ModelCatalogService } = await import(agentFactoryCatalogPath)
    const catalogSvc = new ModelCatalogService(host.ctx)
    const catalog = await catalogSvc.listCatalog()
    const dsProv = catalog.providers.find(p => p.id === 'local-deepseek')
    const gemProv = catalog.providers.find(p => p.id === 'local-gemini')
    const subOnlyProv = catalog.providers.find(p => p.id === 'agent-hub:subagent-only-cli')
    assert.ok(dsProv, 'agent-factory ModelCatalogService must discover local-deepseek')
    assert.equal(dsProv.source, 'agent-hub')
    assert.equal(dsProv.transportKind, 'native-spawn')
    assert.ok(gemProv, 'agent-factory ModelCatalogService must discover local-gemini')
    assert.equal(gemProv.models[0].efforts.length, 3)
    assert.ok(subOnlyProv, 'agent-factory ModelCatalogService must discover subagent-only agent-hub provider')
    assert.equal(subOnlyProv.source, 'agent-hub-subagent')
    assert.equal(subOnlyProv.transportKind, 'external-subagent')
  }
})

// =============================================================================
// E2E 8: Post-E2E Hardening Regressions (early generator break, transactional delete rollback, forced HTTP dispose)
// =============================================================================
test('E2E 8: Post-E2E regressions — early consumer break kills OS subprocess, rejected delete preserves cache/probe, forced HTTP dispose aborts hung stream', async (t) => {
  // 1. Early `break` from CliExecDriver.stream() immediately terminates the real OS child PID!
  const hostCli = createRealE2eHost({
    initialConfig: {
      providers: [{
        id: 'slow-cli',
        displayName: 'Slow CLI',
        driver: 'cli-exec',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-cli.mjs')],
        env: { FAKE_CLI_HANG_AFTER_FIRST: '1' },
        roles: { orchestrator: true, subagent: false },
      }],
    },
  })
  t.after(() => hostCli.teardown())
  apply(hostCli.ctx, {
    providers: [{
      id: 'slow-cli',
      displayName: 'Slow CLI',
      driver: 'cli-exec',
      enabled: true,
      command: process.execPath,
      args: [fixture('fake-cli.mjs')],
      env: { FAKE_CLI_HANG_AFTER_FIRST: '1' },
      roles: { orchestrator: true, subagent: false },
    }],
  }, hostCli.applyOpts)

  let spawnedCliPid = 0
  for await (const chunk of hostCli.adapters.get('slow-cli').stream({
    provider: 'slow-cli',
    model: 'default',
    sessionId: 'early-break-sess',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'start' }] }],
  })) {
    if (chunk.type === 'text-delta' && chunk.text.includes('FIRST_CHUNK:')) {
      spawnedCliPid = Number(chunk.text.split('FIRST_CHUNK:')[1].trim())
      break // Early consumer break WITHOUT aborting signal!
    }
  }
  assert.ok(spawnedCliPid > 0, 'must observe real child PID before early break')
  const cliDead = await waitUntil(() => !isPidAlive(spawnedCliPid), 2500)
  assert.ok(cliDead, 'early consumer break must terminate real CLI child process immediately')

  // 2. Transactional delete-provider rollback when configEditor.edit() rejects preserves disk cache & probe!
  const txHost = createRealE2eHost({
    initialConfig: {
      providers: [{
        id: 'antigravity',
        displayName: 'Antigravity',
        driver: 'acp',
        enabled: true,
        command: process.execPath,
        args: [fixture('fake-acp.mjs')],
        roles: { orchestrator: true, subagent: false },
      }],
    },
  })
  t.after(() => txHost.teardown())
  apply(txHost.ctx, {
    providers: [{
      id: 'antigravity',
      displayName: 'Antigravity',
      driver: 'acp',
      enabled: true,
      command: process.execPath,
      args: [fixture('fake-acp.mjs')],
      roles: { orchestrator: true, subagent: false },
    }],
  }, txHost.applyOpts)

  await txHost.apiPost({ action: 'refresh-models', id: 'antigravity' })
  await txHost.apiPost({ action: 'probe', id: 'antigravity' })
  const cacheFile = join(txHost.cacheDir, 'catalogs.json')
  assert.ok(JSON.parse(readFileSync(cacheFile, 'utf8')).entries.antigravity)

  // Inject configEditor.edit failure simulating home-patch override conflict
  txHost.ctx.configEditor.edit = async () => {
    throw new Error('Configuration for "agent-hub" is overridden by a home patch')
  }
  const failDel = await txHost.apiPost({ action: 'delete-provider', id: 'antigravity' })
  assert.equal(failDel.status, 400)
  const snapAfterFail = await txHost.apiGet()
  assert.equal(snapAfterFail.data.providers.find(p => p.id === 'antigravity').probe.ok, true, 'probe must survive rejected delete')
  assert.ok(JSON.parse(readFileSync(cacheFile, 'utf8')).entries.antigravity, 'disk cache must survive rejected delete')

  // 3. Forced OpenAiCompatDriver.dispose() immediately aborts a hung HTTP SSE stream!
  let openRes = null
  const hangServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'First' } }] })}\n\n`)
    openRes = res
    // Intentionally leave response open to simulate stalled upstream
  })
  await new Promise(resolve => hangServer.listen(0, '127.0.0.1', resolve))
  t.after(() => { try { openRes?.end() } catch {}; hangServer.close() })
  const hangPort = hangServer.address().port

  const httpHost = createRealE2eHost({
    initialConfig: {
      providers: [{
        id: 'hang-http',
        displayName: 'Hang HTTP',
        driver: 'openai-compat',
        apiStyle: 'openai-completions',
        enabled: true,
        baseURL: `http://127.0.0.1:${hangPort}/v1`,
        roles: { orchestrator: true, subagent: false },
        models: [{ id: 'm1', name: 'M1' }],
      }],
    },
  })
  t.after(() => httpHost.teardown())
  const hubHttp = apply(httpHost.ctx, {
    providers: [{
      id: 'hang-http',
      displayName: 'Hang HTTP',
      driver: 'openai-compat',
      apiStyle: 'openai-completions',
      enabled: true,
      baseURL: `http://127.0.0.1:${hangPort}/v1`,
      roles: { orchestrator: true, subagent: false },
      models: [{ id: 'm1', name: 'M1' }],
    }],
  }, httpHost.applyOpts)

  const received = []
  const streamPromise = (async () => {
    for await (const c of httpHost.adapters.get('hang-http').stream({
      provider: 'hang-http',
      model: 'm1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      received.push(c)
      if (c.type === 'text-delta') {
        void hubHttp.dispose({ force: true, reason: 'root-disposed' })
      }
    }
  })()

  await Promise.race([
    streamPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('forced dispose did not abort hung HTTP stream')), 2000)),
  ])
  const finishChunk = received.find(c => c.type === 'finish')
  assert.ok(finishChunk, 'aborted HTTP stream must emit terminal finish chunk')
  assert.equal(finishChunk.reason.kind, 'aborted')
})
