#!/usr/bin/env node
/**
 * Standalone Universal Meta-MCP Gateway CLI & stdio server (`dsh-mcp-router`).
 *
 * Framing hygiene:
 *  - `stdout` receives ONLY newline-delimited JSON-RPC 2.0 responses.
 *  - All logs, CLI help, and `--refresh-cache` reports go to `stderr` (or `stdout` only when `--help`/`--version`).
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadRouterConfig } from '../core/config.js'
import {
  createRouterEngine,
  MCP_SERVER_INFO,
  startControlServer,
  startStdioRouterServer,
} from '../core/router-server.js'

function parseCliArgs(argv) {
  const opts = {
    configPath: null,
    cachePath: null,
    controlPath: null,
    controlServerEnabled: undefined,
    controlPort: undefined,
    refreshCache: false,
    refreshServers: [],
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
    } else if (arg === '--cache') {
      opts.cachePath = argv[++i] ?? null
    } else if (arg === '--control-file') {
      opts.controlPath = argv[++i] ?? null
    } else if (arg === '--control-port') {
      opts.controlPort = Number(argv[++i])
    } else if (arg === '--refresh-cache') {
      opts.refreshCache = true
      const next = argv[i + 1]
      if (next && !next.startsWith('-')) {
        opts.refreshServers = next
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        i++
      }
    } else if (arg.startsWith('--refresh-cache=')) {
      opts.refreshCache = true
      opts.refreshServers = arg
        .slice('--refresh-cache='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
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

  const { config, configPath, exists } = await loadRouterConfig({
    configPath: opts.configPath,
    cachePath: opts.cachePath ?? undefined,
    controlPath: opts.controlPath ?? undefined,
    controlServerEnabled: opts.controlServerEnabled,
    controlPort: opts.controlPort,
  })

  if (!exists) {
    process.stderr.write(
      `[dsh-mcp-router] notice: config file not found at ${configPath}; starting with empty server list.\n`,
    )
  }

  const engine = createRouterEngine(config, {
    logger: (msg) => process.stderr.write(msg),
  })

  if (opts.refreshCache) {
    try {
      const report = await engine.cache.refreshFromPool(engine.pool, {
        servers: opts.refreshServers.length > 0 ? opts.refreshServers : undefined,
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

  const stdioServer = startStdioRouterServer(engine)

  let shuttingDown = false
  const cleanup = async () => {
    if (shuttingDown) return
    shuttingDown = true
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
