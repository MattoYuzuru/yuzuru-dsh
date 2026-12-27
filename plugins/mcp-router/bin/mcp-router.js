#!/usr/bin/env node
/**
 * Standalone Universal Meta-MCP Gateway CLI & stdio server (`dsh-mcp-router`).
 *
 * Framing hygiene:
 *  - `stdout` receives ONLY newline-delimited JSON-RPC 2.0 responses.
 *  - All logs, CLI help, and `--refresh-cache` reports go to `stderr` (or `stdout` only when `--help`/`--version`).
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadRouterConfig, watchRouterConfig } from '../core/config.js'
import {
  createRouterEngine,
  MCP_SERVER_INFO,
  startControlServer,
  startStdioRouterServer,
} from '../core/router-server.js'
import { normalizePolicy } from '../core/scope-policy.js'

const cliScopeStorage = new AsyncLocalStorage()

function parseCsvList(raw) {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function normalizeCliMode(raw) {
  const val = String(raw ?? '').trim().toLowerCase()
  if (val === 'full' || val === 'read-write') return 'read-write'
  if (val === 'read-only') return 'read-only'
  if (val === 'ask-mutating' || val === 'ask-writes') return 'ask-writes'
  throw new Error(`Invalid --mode "${raw}". Expected one of: full, read-only, ask-mutating`)
}

function parseCliArgs(argv) {
  const opts = {
    configPath: null,
    cachePath: null,
    controlPath: null,
    controlServerEnabled: undefined,
    controlPort: undefined,
    refreshCache: false,
    refreshServers: [],
    allowServers: null,
    denyServers: [],
    mode: null,
    help: false,
    version: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '-v' || arg === '--version') {
      opts.version = true
    } else if (arg === '--no-control-server') {
      opts.controlServerEnabled = false
    } else if (arg === '--config') {
      opts.configPath = argv[++i] ?? null
    } else if (arg.startsWith('--config=')) {
      opts.configPath = arg.slice('--config='.length)
    } else if (arg === '--cache') {
      opts.cachePath = argv[++i] ?? null
    } else if (arg.startsWith('--cache=')) {
      opts.cachePath = arg.slice('--cache='.length)
    } else if (arg === '--control-file') {
      opts.controlPath = argv[++i] ?? null
    } else if (arg.startsWith('--control-file=')) {
      opts.controlPath = arg.slice('--control-file='.length)
    } else if (arg === '--control-port') {
      opts.controlPort = Number(argv[++i])
    } else if (arg.startsWith('--control-port=')) {
      opts.controlPort = Number(arg.slice('--control-port='.length))
    } else if (arg === '--allow-servers') {
      const next = argv[++i]
      if (next === undefined) throw new Error('--allow-servers requires a comma-separated value')
      opts.allowServers = parseCsvList(next)
    } else if (arg.startsWith('--allow-servers=')) {
      opts.allowServers = parseCsvList(arg.slice('--allow-servers='.length))
    } else if (arg === '--deny-servers') {
      const next = argv[++i]
      if (next === undefined) throw new Error('--deny-servers requires a comma-separated value')
      opts.denyServers = [...new Set([...opts.denyServers, ...parseCsvList(next)])]
    } else if (arg.startsWith('--deny-servers=')) {
      opts.denyServers = [...new Set([...opts.denyServers, ...parseCsvList(arg.slice('--deny-servers='.length))])]
    } else if (arg === '--mode') {
      const next = argv[++i]
      if (next === undefined) throw new Error('--mode requires a value (full | read-only | ask-mutating)')
      opts.mode = normalizeCliMode(next)
    } else if (arg.startsWith('--mode=')) {
      opts.mode = normalizeCliMode(arg.slice('--mode='.length))
    } else if (arg === '--refresh-cache') {
      opts.refreshCache = true
      const next = argv[i + 1]
      if (next && !next.startsWith('-')) {
        opts.refreshServers = parseCsvList(next)
        i++
      }
    } else if (arg.startsWith('--refresh-cache=')) {
      opts.refreshCache = true
      opts.refreshServers = parseCsvList(arg.slice('--refresh-cache='.length))
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`)
    }
  }
  return opts
}

function usage() {
  return `dsh-mcp-router v${MCP_SERVER_INFO.version} — Universal Progressive Meta-MCP Gateway

Usage:
  dsh-mcp-router [options]

Options:
  --config <path>              Path to mcp-router.json or mcp-router.yml
  --cache <path>               Path to schema disk cache (default ~/.dsh/cache/mcp-router/schemas.json)
  --control-file <path>        Path to loopback control metadata (default ~/.dsh/cache/mcp-router/control.json)
  --control-port <port>        Loopback HTTP control port on 127.0.0.1 (default 0 = ephemeral)
  --no-control-server          Disable the loopback HTTP control server
  --allow-servers <csv>        Restrict exposed/callable upstream servers to comma-separated allowlist
  --deny-servers <csv>         Deny listed upstream servers (overrides --allow-servers)
  --mode <mode>                Scope mode: full | read-only | ask-mutating
  --refresh-cache [s1,s2,...]  Warm/refresh live upstream schemas into disk cache and exit
  -v, --version                Print version
  -h, --help                   Show this help
`
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv)
  if (opts.help) {
    process.stdout.write(usage())
    return
  }
  if (opts.version) {
    process.stdout.write(`${MCP_SERVER_INFO.version}\n`)
    return
  }

  const hasScopeFlags =
    opts.allowServers !== null || opts.denyServers.length > 0 || opts.mode !== null
  const scopePolicy = hasScopeFlags
    ? normalizePolicy({
        allowServers: opts.allowServers,
        denyServers: opts.denyServers,
        mode: opts.mode ?? 'read-write',
      })
    : null

  const loadOpts = {
    configPath: opts.configPath,
    cachePath: opts.cachePath ?? undefined,
    controlPath: opts.controlPath ?? undefined,
    controlServerEnabled: opts.controlServerEnabled,
    controlPort: opts.controlPort,
  }
  const { config, configPath, exists } = await loadRouterConfig(loadOpts)

  if (!exists) {
    process.stderr.write(
      `[dsh-mcp-router] notice: config file not found at ${configPath}; starting with empty server list.\n`,
    )
  }

  const engine = createRouterEngine(config, {
    logger: (msg) => process.stderr.write(msg),
    scopePolicy,
  })

  if (opts.refreshCache) {
    try {
      const allowedServers =
        opts.refreshServers.length > 0
          ? opts.refreshServers
          : undefined
      const filteredServers = scopePolicy
        ? (allowedServers ?? engine.pool.listEnabledServerNames()).filter(
            (srv) =>
              !scopePolicy.denyServers.includes(srv.toLowerCase()) &&
              (scopePolicy.allowServers === null || scopePolicy.allowServers.includes(srv.toLowerCase())),
          )
        : allowedServers
      const report =
        filteredServers && filteredServers.length === 0
          ? {}
          : await engine.cache.refreshFromPool(engine.pool, {
              servers: filteredServers,
            })
      process.stderr.write(`${JSON.stringify({ ok: true, cachePath: config.cachePath, report }, null, 2)}\n`)
    } finally {
      await engine.dispose()
    }
    return
  }

  let controlServer = null
  if (config.controlServer?.enabled !== false) {
    try {
      controlServer = await startControlServer(engine, {
        port: config.controlServer?.port ?? 0,
        controlPath: config.controlPath,
      })
    } catch (err) {
      process.stderr.write(
        `[dsh-mcp-router] warning: failed to start control server: ${err instanceof Error ? err.message : String(err)}\n`,
      )
    }
  }

  const configWatcher = watchRouterConfig(
    configPath,
    async (reloaded) => {
      await engine.reloadConfig(reloaded.config)
      process.stderr.write(`[dsh-mcp-router] reloaded config from ${reloaded.configPath}\n`)
    },
    {
      ...loadOpts,
      onError: (err) => {
        process.stderr.write(
          `[dsh-mcp-router] config reload error: ${err instanceof Error ? err.message : String(err)}\n`,
        )
      },
    },
  )

  const runGateway = async () => {
    const stdioServer = startStdioRouterServer(engine)

    let shuttingDown = false
    const cleanup = async () => {
      if (shuttingDown) return
      shuttingDown = true
      configWatcher.close()
      await controlServer?.close().catch(() => {})
      await engine.dispose().catch(() => {})
    }

    const onSignal = () => {
      void stdioServer
        .close()
        .finally(cleanup)
        .finally(() => process.exit(0))
    }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)

    await stdioServer.done
    await cleanup()
  }

  if (scopePolicy) {
    await cliScopeStorage.run(scopePolicy, runGateway)
  } else {
    await runGateway()
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])

if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(
      `[dsh-mcp-router] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
    )
    process.exit(1)
  })
}
