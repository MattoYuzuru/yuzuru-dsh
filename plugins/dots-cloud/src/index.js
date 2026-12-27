#!/usr/bin/env node
/**
 * Main entrypoint for the self-hosted DSH Dots cloud daemon (`dsh-dots-cloud`).
 *
 * Standalone companion service (not a cordis.patch.yml DSH plugin). Defaults to a
 * loopback bind (`127.0.0.1:3840`); non-loopback binds require explicit
 * `DSH_DOTS_ALLOW_REMOTE_BIND=true` or a configured `DSH_DOTS_BIND` opt-in.
 */

import fs from 'node:fs'
import path from 'node:path'
import { assertBindAllowed, loadRuntimeConfig, resolveListenTarget } from './config.js'
import { createDotsCloudServer } from './server.js'
import { VaultBroker } from './vault.js'

function ensureDataDirs(dataDir) {
  fs.mkdirSync(path.join(dataDir, 'db'), { recursive: true, mode: 0o700 })
  fs.mkdirSync(path.join(dataDir, 'forensic'), { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dataDir, 0o700) } catch {}
}

async function main() {
  const env = process.env
  const config = loadRuntimeConfig({ env })
  const dataDir = env.DSH_DOTS_DATA_DIR
    ? path.resolve(env.DSH_DOTS_DATA_DIR)
    : path.resolve(process.cwd(), '.data')
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  ensureDataDirs(dataDir)
  const dbPath = path.join(dataDir, 'db', 'brain.sqlite')

  const vault = new VaultBroker()
  const vaultSummary = vault.load({
    allowEnvFallback: env.DSH_DOTS_ALLOW_ENV_FALLBACK !== 'false',
  })

  const bind = resolveListenTarget(config, env)
  assertBindAllowed(bind.host, env)

  const app = createDotsCloudServer({
    config,
    vault,
    dbPath,
    telegramRemoteOverrides: {
      onDelivery(event) {
        const level = config.telegramRemote?.diagnostics
        if (level === 'off') return
        if (level === 'timings' || event.code || ['recovered', 'resumed'].includes(event.outcome)) {
          console.log(JSON.stringify({ event: 'dsh_dots_cloud.telegram', ...event }))
        }
      },
    },
  })

  const addr = await app.listen(bind)
  app.runner.start({
    schedulerIntervalMs: Number(env.DSH_DOTS_SCHEDULER_MS || 10_000),
    telegramPollIntervalMs: config?.telegram?.pollIntervalMs ?? 5000,
  })

  console.log(JSON.stringify({
    event: 'dsh_dots_cloud.started',
    host: addr.host,
    port: addr.port,
    dbPath,
    nodeId: config?.server?.nodeId,
    vaultLoadedFrom: vaultSummary.loadedFrom,
    vaultActiveKeys: vaultSummary.activeCount,
    vaultRejectedKeys: vaultSummary.rejectedCount,
    telegramMode: config?.telegram?.mode,
    steelEnabled: Boolean(config?.steel?.enabled),
  }))

  let shuttingDown = false
  const shutdown = async (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(JSON.stringify({ event: 'dsh_dots_cloud.shutting_down', signal }))
    await app.close({ timeoutMs: 1500 })
    console.log(JSON.stringify({ event: 'dsh_dots_cloud.stopped', signal }))
    process.exit(0)
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

main().catch((err) => {
  console.error('dsh-dots-cloud fatal startup error:', err?.message || err)
  process.exit(1)
})
