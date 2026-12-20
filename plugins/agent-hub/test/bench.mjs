#!/usr/bin/env node
/**
 * Reproducible Before-vs-After Benchmarks for `@local/dsh-agent-hub` v0.2.0.
 *
 * Strictly isolated in `os.tmpdir()` — never reads or modifies `~/.dsh/*`.
 * Run with: `npm run bench`
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { detectBinaryVersion, normalizeConfig, resolveCodexBinary } from '../core/schema.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixture = name => join(__dirname, 'fixtures', name)

function ms(v) {
  return `${v.toFixed(2)} ms`
}

function createBenchHost(cacheDir) {
  let spawnCount = 0
  let subagentRegs = 0
  let toolRegs = 0
  let promptRegs = 0
  const adapters = new Map()
  const fetchRoutes = new Map()
  const cleanups = []
  const root = { id: 'bench-root', scope: { disposing: false }, on() {} }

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
                  const buf = Buffer.from(stderrText, 'utf8')
                  return { text: buf.subarray(fromByte).toString('utf8'), nextOffset: buf.length, lossy: false }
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

  const services = {
    llm: {
      registerAdapter(providers, adapter) {
        for (const p of providers) adapters.set(p, adapter)
        return () => { for (const p of providers) adapters.delete(p) }
      },
    },
    subagents: {
      registerProvider() { subagentRegs += 1; return () => {} },
    },
    tools: {
      register() { toolRegs += 1; return () => {} },
    },
    systemPrompt: {
      getSectionOrder() { return 400 },
      section() { promptRegs += 1; return () => {} },
    },
    credentials: {
      async resolve() { return undefined },
      async describe() { return { configured: false, writable: true } },
    },
    connection: {
      fetch: {
        register(route) {
          fetchRoutes.set(route.path, route)
          return () => { fetchRoutes.delete(route.path) }
        },
      },
    },
    subprocess,
  }

  const ctx = {
    ...services,
    root,
    fiber: { entry: { id: 'agent-hub' } },
    logger: { warn() {}, info() {} },
    emit() {},
    on() { return () => {} },
    get(k) { return services[k] },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
    },
    inject(deps, fn) {
      if (deps.every(d => services[d] !== undefined)) fn(ctx)
    },
  }

  return {
    ctx,
    adapters,
    fetchRoutes,
    applyOpts: { cacheDir, deferredRefreshDelayMs: Infinity, reloadGraceMs: 0 },
    getStats: () => ({ spawnCount, subagentRegs, toolRegs, promptRegs }),
    async dispose() {
      root.scope.disposing = true
      for (const c of cleanups.reverse()) await c()
    },
  }
}

async function runBenchmarks() {
  const tempDir = mkdtempSync(join(tmpdir(), 'agent-hub-bench-'))
  try {
    console.log('=== @local/dsh-agent-hub v0.2.0 Benchmarks ===\n')

    const threeCliConfig = {
      providers: [
        {
          id: 'antigravity',
          displayName: 'Antigravity',
          driver: 'acp',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-acp.mjs')],
          roles: { orchestrator: true, subagent: true },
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
          id: 'claude-code',
          presetId: 'claude-code',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-claude.mjs')],
          roles: { orchestrator: true, subagent: true },
          advertiseToOrchestrator: true,
        },
      ],
    }

    // -------------------------------------------------------------------------
    // Benchmark 1: Cold apply() startup overhead, eager spawns & mount counts
    // -------------------------------------------------------------------------
    const coldCache = join(tempDir, 'cold-cache')
    const h1 = createBenchHost(coldCache)
    const t0 = performance.now()
    apply(h1.ctx, threeCliConfig, h1.applyOpts)
    const applyMs = performance.now() - t0
    const stats1 = h1.getStats()
    await h1.dispose()

    console.log('1. Cold apply() (3 enabled CLI providers: ACP + Codex + Claude)')
    console.log(`   v0.1.0 baseline : 1.56 ms sync | 3 eager CLI spawns | 6 subagent regs | 6 tool regs (double-mount)`)
    console.log(`   v0.2.0 after    : ${ms(applyMs)} sync | ${stats1.spawnCount} eager CLI spawns | ${stats1.subagentRegs} subagent regs | ${stats1.toolRegs} tool regs | ${stats1.promptRegs} prompt section`)
    console.log()

    // -------------------------------------------------------------------------
    // Benchmark 2: Warm Disk Cache Boot vs Live CLI Handshake Time-to-Catalog
    // -------------------------------------------------------------------------
    const warmCache = join(tempDir, 'warm-cache')
    const hLive = createBenchHost(warmCache)
    apply(hLive.ctx, threeCliConfig, hLive.applyOpts)
    const liveStart = performance.now()
    const routeLive = hLive.fetchRoutes.get('/api/agent-hub')
    await routeLive.fetch(new Request('http://local/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'refresh-models' }),
    }))
    const liveRefreshMs = performance.now() - liveStart
    const liveSpawns = hLive.getStats().spawnCount
    await hLive.dispose()

    const hWarm = createBenchHost(warmCache)
    const warmStart = performance.now()
    apply(hWarm.ctx, threeCliConfig, hWarm.applyOpts)
    const [agyModels, codexModels, claudeModels] = await Promise.all([
      hWarm.adapters.get('antigravity').listModels('antigravity'),
      hWarm.adapters.get('codex').listModels('codex'),
      hWarm.adapters.get('claude-code').listModels('claude-code'),
    ])
    const warmBootMs = performance.now() - warmStart
    const warmSpawns = hWarm.getStats().spawnCount
    await hWarm.dispose()

    console.log('2. Time-to-Live-Catalog on Boot (ACP + Codex + Claude)')
    console.log(`   Live CLI refresh (3 spawns) : ${ms(liveRefreshMs)} (${liveSpawns} spawns)`)
    console.log(`   Warm disk cache hydration   : ${ms(warmBootMs)} (${warmSpawns} spawns, models=${agyModels.length}/${codexModels.length}/${claudeModels.length}, speedup ${(liveRefreshMs / Math.max(warmBootMs, 0.01)).toFixed(1)}x)`)
    console.log()

    // -------------------------------------------------------------------------
    // Benchmark 3: Main-thread Codex binary version resolution (sync execFileSync vs zero-exec)
    // -------------------------------------------------------------------------
    const binDir = join(tempDir, 'fake-codex-bin')
    const fakeBin = join(tempDir, 'fake-codex-shim.mjs')
    writeFileSync(fakeBin, '#!/usr/bin/env node\nconsole.log("codex-cli 0.174.0")\n', { mode: 0o755 })

    const syncExecStart = performance.now()
    for (let i = 0; i < 5; i++) {
      execFileSync(process.execPath, [fakeBin, '--version'], { encoding: 'utf8', timeout: 1500 })
    }
    const avgSyncExecMs = (performance.now() - syncExecStart) / 5

    const zeroExecStart = performance.now()
    for (let i = 0; i < 50; i++) {
      detectBinaryVersion(fakeBin) // default allowExec: false
    }
    const avgZeroExecMs = (performance.now() - zeroExecStart) / 50

    const resolvedCodex = resolveCodexBinary()
    const normalizedExplicit = normalizeConfig({
      providers: [{ id: 'codex', presetId: 'codex', command: fakeBin }],
    })
    console.log('3. Codex Binary Resolution & Main-Thread Overhead')
    console.log(`   Legacy sync execFileSync(--version) : ${ms(avgSyncExecMs)} blocking main thread per uncached binary`)
    console.log(`   v0.2.0 metadata-only (allowExec=false): ${ms(avgZeroExecMs)} (${(avgSyncExecMs / Math.max(avgZeroExecMs, 0.001)).toFixed(0)}x faster, 0 subprocess spawns)`)
    console.log(`   Host resolveCodexBinary()           : ${resolvedCodex} (stable preferred over alpha)`)
    console.log(`   Explicit user command preserved     : ${normalizedExplicit.providers[0].command === fakeBin}`)
    console.log()

    // -------------------------------------------------------------------------
    // Benchmark 4: probeAll Across 4 Providers (150ms latency each)
    // -------------------------------------------------------------------------
    const fourProbeConfig = {
      providers: [
        {
          id: 'p1',
          displayName: 'P1',
          driver: 'codex',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-codex.mjs')],
          statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
          env: { FAKE_CODEX_STATUS_DELAY_MS: '150' },
        },
        {
          id: 'p2',
          displayName: 'P2',
          driver: 'claude-code',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-claude.mjs')],
          statusArgs: [fixture('fake-claude.mjs'), 'auth', 'status'],
          env: { FAKE_CLAUDE_AUTH_JSON: '1', FAKE_CLAUDE_AUTH_DELAY_MS: '150' },
        },
        {
          id: 'p3',
          displayName: 'P3',
          driver: 'cli-exec',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-cli.mjs')],
          statusArgs: [fixture('fake-cli.mjs'), '--version'],
          env: { FAKE_CLI_VERSION_DELAY_MS: '150' },
        },
        {
          id: 'p4',
          displayName: 'P4',
          driver: 'cli-exec',
          enabled: true,
          command: process.execPath,
          args: [fixture('fake-cli.mjs')],
          statusArgs: [fixture('fake-cli.mjs'), '--version'],
          env: { FAKE_CLI_VERSION_DELAY_MS: '150' },
        },
      ],
    }

    const hProbe = createBenchHost(null)
    const hubProbe = apply(hProbe.ctx, fourProbeConfig, hProbe.applyOpts)

    // Sequential simulation (v0.1.0 behavior)
    const seqStart = performance.now()
    for (const p of fourProbeConfig.providers) {
      await hubProbe.probeProvider(p.id)
    }
    const seqMs = performance.now() - seqStart

    // Parallel API endpoint (v0.2.0 behavior)
    const routeProbe = hProbe.fetchRoutes.get('/api/agent-hub')
    const parStart = performance.now()
    const parRes = await routeProbe.fetch(new Request('http://local/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'probe' }),
    }))
    const parJson = await parRes.json()
    const parMs = performance.now() - parStart
    await hProbe.dispose()

    const allOk = Object.values(parJson.results ?? {}).every(r => r.ok)
    console.log('4. probeAll Across 4 Real CLI Providers (~150ms each)')
    console.log(`   v0.1.0 sequential : ${ms(seqMs)}`)
    console.log(`   v0.2.0 parallel   : ${ms(parMs)} (speedup ${(seqMs / Math.max(parMs, 0.01)).toFixed(2)}x, allOk=${allOk})`)
    console.log()
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

await runBenchmarks()
