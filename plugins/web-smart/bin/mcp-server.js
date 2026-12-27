#!/usr/bin/env node
/**
 * Standalone stdio MCP server entrypoint for `@local/dsh-web-smart`.
 *
 * Boots the smart web stack with the shared disk cache (`~/.dsh/cache/web-smart`),
 * live-reloads the Host-synchronized `<persistDir>/runtime-config.json` mirror on
 * inode/mtime/size changes, honors `mcp.enabled`, wires proxy-aware DeepSeek Search/Fetch
 * fallback providers when `DEEPSEEK_API_KEY` is present, and exports debounced
 * `mcp-telemetry.json` snapshots for observability.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RuntimeConfigReloader,
  buildConfigFromEnv,
  normalizeConfig,
  sanitizeConfigObject,
} from '../core/config.js'
import { SmartWebCache } from '../core/cache.js'
import { SmartWebError } from '../core/errors.js'
import { resolveDefaultFetch } from '../core/http-transport.js'
import { TelemetryStore, mergeTelemetrySnapshots } from '../core/telemetry.js'
import { GeminiWebClient } from '../core/gemini-client.js'
import { SmartSearchProvider } from '../core/search-provider.js'
import { SmartFetchProvider } from '../core/fetch-provider.js'
import { WebExtractService } from '../core/extract-service.js'
import { MCP_SERVER_INFO, startStdioMcpServer } from '../core/mcp-server.js'

const DEEPSEEK_TOOLS_BASE = 'https://api.deepseek.com/v1/tools'
const DEFAULT_RELOAD_THROTTLE_MS = 500
const MAX_FALLBACK_RESPONSE_BYTES = 4 * 1024 * 1024

async function readResponseJsonCapped(response, maxBytes = MAX_FALLBACK_RESPONSE_BYTES) {
  const declared = response?.headers?.get?.('content-length')
  if (typeof declared === 'string' && declared.trim()) {
    const len = Number(declared)
    if (Number.isFinite(len) && len > maxBytes) {
      await response?.body?.cancel?.().catch(() => {})
      throw new SmartWebError(`DeepSeek API response exceeds maximum size of ${maxBytes} bytes`, 'WEB_FETCH_TOO_LARGE')
    }
  }
  let text = ''
  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new SmartWebError(`DeepSeek API response exceeds maximum size of ${maxBytes} bytes`, 'WEB_FETCH_TOO_LARGE')
        }
        text += decoder.decode(value, { stream: true })
      }
      text += decoder.decode()
    } finally {
      await reader.cancel().catch(() => {})
    }
  } else {
    text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new SmartWebError(`DeepSeek API response exceeds maximum size of ${maxBytes} bytes`, 'WEB_FETCH_TOO_LARGE')
    }
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new SmartWebError('DeepSeek API returned invalid JSON', 'WEB_PROVIDER_ERROR', { cause: error })
  }
}

export { RuntimeConfigReloader, buildConfigFromEnv }

const TELEMETRY_SHARD_RE = /^mcp-telemetry\.([^.]+)\.json$/
const DEFAULT_SHARD_MAX_AGE_MS = 24 * 60 * 60 * 1000
let nextTelemetryExporterSeq = 0

async function atomicWriteJsonFile(dir, targetPath, payload) {
  const tmpPath = join(dir, `.tmp-mcp-tel-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
  try {
    await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    await fs.promises.rename(tmpPath, targetPath)
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {})
    throw err
  }
}

async function withTelemetryLock(persistDir, fn, { timeoutMs = 1500, staleLockMs = 5000 } = {}) {
  const lockPath = join(persistDir, '.mcp-telemetry.json.lock')
  const deadline = Date.now() + timeoutMs
  let handle = null

  while (!handle) {
    try {
      handle = await fs.promises.open(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600,
      )
      await handle.writeFile(`${process.pid}\n`, 'utf8').catch(() => {})
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err
      }
      try {
        const st = await fs.promises.stat(lockPath)
        if (Date.now() - st.mtimeMs > staleLockMs) {
          await fs.promises.unlink(lockPath).catch(() => {})
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) {
        // Proceed without lock on contention timeout rather than hanging MCP shutdown.
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.floor(Math.random() * 15)))
    }
  }

  try {
    return await fn()
  } finally {
    if (handle) {
      await handle.close().catch(() => {})
      await fs.promises.unlink(lockPath).catch(() => {})
    }
  }
}

/**
 * Create a debounced non-blocking async exporter writing standalone MCP telemetry
 * shards (`<persistDir>/mcp-telemetry.<shard>.json`) and merging active shards into
 * `<persistDir>/mcp-telemetry.json` under an advisory file lock with `0o600` permissions.
 */
export function createMcpTelemetryExporter(
  persistDir,
  telemetry,
  { debounceMs = 1500, shardId = null, maxShardAgeMs = DEFAULT_SHARD_MAX_AGE_MS } = {},
) {
  if (!persistDir || !telemetry || typeof telemetry.snapshot !== 'function') {
    return {
      schedule() {},
      async flushAndClose() {},
    }
  }

  const rawShardId = shardId != null && String(shardId).trim()
    ? String(shardId).trim()
    : `${process.pid}-${++nextTelemetryExporterSeq}`
  const safeShardId = rawShardId.replace(/[^A-Za-z0-9_-]/g, '_')
  const shardPath = join(persistDir, `mcp-telemetry.${safeShardId}.json`)
  const targetPath = join(persistDir, 'mcp-telemetry.json')
  let timer = null
  let writeChain = Promise.resolve()
  let dirty = false

  const writeSnapshotNow = () => {
    dirty = false
    const ownSnapshot = {
      pid: process.pid,
      shardId: safeShardId,
      version: MCP_SERVER_INFO.version,
      updatedAt: new Date().toISOString(),
      ...telemetry.snapshot(),
    }
    const shardPayload = JSON.stringify(ownSnapshot)

    writeChain = writeChain
      .catch(() => {})
      .then(async () => {
        try {
          await fs.promises.mkdir(persistDir, { recursive: true, mode: 0o700 })
          await atomicWriteJsonFile(persistDir, shardPath, shardPayload)
          await withTelemetryLock(persistDir, async () => {
            const now = Date.now()
            const entries = await fs.promises.readdir(persistDir).catch(() => [])
            const shards = []
            for (const name of entries) {
              if (!TELEMETRY_SHARD_RE.test(name)) continue
              const fullPath = join(persistDir, name)
              try {
                const st = await fs.promises.stat(fullPath)
                if (name !== `mcp-telemetry.${safeShardId}.json` && now - st.mtimeMs > maxShardAgeMs) {
                  await fs.promises.unlink(fullPath).catch(() => {})
                  continue
                }
                const parsed = JSON.parse(await fs.promises.readFile(fullPath, 'utf8'))
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  shards.push(parsed)
                }
              } catch {
                // Skip unreadable or concurrently deleted shard.
              }
            }
            const merged = mergeTelemetrySnapshots(shards.length > 0 ? shards : [ownSnapshot])
            if (merged) {
              await atomicWriteJsonFile(persistDir, targetPath, JSON.stringify(merged))
            }
          })
        } catch {
          // Best-effort telemetry export must never crash MCP server.
        }
      })
    return writeChain
  }

  return {
    schedule() {
      dirty = true
      if (timer !== null) return
      timer = setTimeout(() => {
        timer = null
        if (dirty) void writeSnapshotNow()
      }, debounceMs)
      timer.unref?.()
    },
    async flushAndClose() {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (dirty) {
        await writeSnapshotNow()
      } else {
        await writeChain.catch(() => {})
      }
    },
  }
}

/**
 * Create optional standalone DeepSeek Search/Fetch fallback providers synchronously when
 * `DEEPSEEK_API_KEY` is present in `env`. When `fetchImpl` is omitted, lazily resolves
 * `resolveDefaultFetch()` (honoring undici proxy dispatchers when installed).
 */
export function createStandaloneDeepSeekFallbacks(env = process.env, fetchImpl = undefined) {
  const apiKey = typeof env?.DEEPSEEK_API_KEY === 'string' ? env.DEEPSEEK_API_KEY.trim() : ''
  if (!apiKey) return null
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') return null

  const getFetch = async () => {
    const fn = typeof fetchImpl === 'function' ? fetchImpl : await resolveDefaultFetch()
    if (typeof fn !== 'function') {
      throw new SmartWebError('Fetch implementation is unavailable', 'WEB_PROVIDER_ERROR')
    }
    return fn
  }

  const base = (typeof env?.DSH_WEB_SMART_DEEPSEEK_TOOLS_BASE === 'string' && env.DSH_WEB_SMART_DEEPSEEK_TOOLS_BASE.trim())
    ? env.DSH_WEB_SMART_DEEPSEEK_TOOLS_BASE.trim().replace(/\/+$/, '')
    : DEEPSEEK_TOOLS_BASE

  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Bearer ${apiKey}`,
    'user-agent': `dsh-web-smart-mcp/${MCP_SERVER_INFO.version}`,
  }

  const searchProvider = {
    id: 'deepseek-search-api',
    available: () => true,
    ready: async () => true,
    async search(request, signal) {
      const fn = await getFetch()
      const res = await fn(`${base}/search`, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify({
          query: request.query,
          count: Math.min(Math.max(1, Number(request.maxResults) || 8), 10),
          need_content: false,
        }),
        ...(signal ? { signal } : {}),
      })
      if (!res.ok) {
        throw new SmartWebError(`DeepSeek Search API error (HTTP ${res.status})`, 'WEB_PROVIDER_ERROR')
      }
      const payload = await readResponseJsonCapped(res)
      const results = Array.isArray(payload?.results) ? payload.results : []
      return {
        sources: results
          .filter(item => item && typeof item.url === 'string' && item.url.trim())
          .map(item => ({
            url: item.url.trim(),
            ...(typeof item.title === 'string' && item.title.trim() ? { title: item.title.trim() } : {}),
            ...(typeof item.snippet === 'string' && item.snippet.trim() ? { snippet: item.snippet.trim() } : {}),
            ...(typeof item.summary === 'string' && item.summary.trim() ? { summary: item.summary.trim() } : {}),
            ...(typeof item.date === 'string' && item.date.trim() ? { publishedAt: item.date.trim() } : {}),
          })),
        truncated: false,
      }
    },
  }

  const fetchProvider = {
    id: 'deepseek-fetch-api',
    available: () => true,
    ready: async () => true,
    async fetch(request, signal) {
      const fn = await getFetch()
      const res = await fn(`${base}/fetch`, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify({ url: request.url }),
        ...(signal ? { signal } : {}),
      })
      if (!res.ok) {
        throw new SmartWebError(`DeepSeek Fetch API error (HTTP ${res.status})`, 'WEB_PROVIDER_ERROR')
      }
      const payload = await readResponseJsonCapped(res)
      if (!payload || typeof payload.content !== 'string') {
        throw new SmartWebError('DeepSeek Fetch API returned an invalid response', 'WEB_PROVIDER_ERROR')
      }
      return {
        url: request.url,
        statusCode: 200,
        body: { kind: 'text', content: payload.content },
        truncated: false,
      }
    },
  }

  return {
    searchProviders: new Map([[searchProvider.id, searchProvider]]),
    fetchProviders: new Map([[fetchProvider.id, fetchProvider]]),
  }
}

async function main() {
  const initialConfig = buildConfigFromEnv(process.env)
  const cache = new SmartWebCache(initialConfig.cache)
  const telemetry = new TelemetryStore()
  const webService = createStandaloneDeepSeekFallbacks(process.env)
  const geminiClient = new GeminiWebClient(initialConfig)
  const searchProvider = new SmartSearchProvider({
    config: initialConfig,
    cache,
    telemetry,
    geminiClient,
    webService,
  })
  const fetchProvider = new SmartFetchProvider({
    config: initialConfig,
    cache,
    telemetry,
    webService,
  })
  const extractService = new WebExtractService({
    config: initialConfig,
    fetchProvider,
    geminiClient,
    cache,
    telemetry,
  })

  const reloadThrottleMs = process.env.DSH_WEB_SMART_RELOAD_MS !== undefined
    ? Math.max(0, Number.parseInt(process.env.DSH_WEB_SMART_RELOAD_MS, 10) || 0)
    : DEFAULT_RELOAD_THROTTLE_MS

  const reloader = new RuntimeConfigReloader({
    env: process.env,
    initialConfig,
    minCheckIntervalMs: reloadThrottleMs,
    onUpdate(nextCfg) {
      cache.enabled = nextCfg.cache.enabled
      cache.maxMemoryEntries = nextCfg.cache.maxMemoryEntries
      cache.maxDiskEntries = nextCfg.cache.maxDiskEntries
      geminiClient.updateConfig(nextCfg)
      searchProvider.updateConfig(nextCfg)
      fetchProvider.updateConfig(nextCfg)
      extractService.updateConfig(nextCfg)
    },
  })

  if (initialConfig.mcp.enabled === false) {
    process.stderr.write('[dsh-web-smart-mcp] notice: mcp.enabled is false in config; tool calls will be rejected until re-enabled.\n')
  }

  const telemetryExporter = createMcpTelemetryExporter(initialConfig.cache.persistDir, telemetry)

  const server = startStdioMcpServer({
    searchProvider,
    fetchProvider,
    extractService,
    telemetry,
    getConfig: () => reloader.getConfig(),
    onBeforeRequest: () => reloader.checkAndReload(),
    onAfterToolCall: () => telemetryExporter.schedule(),
  })

  const cleanup = async () => {
    await telemetryExporter.flushAndClose().catch(() => {})
    await fetchProvider.dispose?.().catch(() => {})
    await cache.close?.()
  }

  const shutdown = () => {
    void server.close().finally(cleanup).finally(() => process.exit(0))
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)

  await server.done
  await cleanup()
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false
  const modulePath = fileURLToPath(import.meta.url)
  try {
    return fs.realpathSync(modulePath) === fs.realpathSync(process.argv[1])
  } catch {
    return modulePath === process.argv[1]
  }
})()
if (isEntrypoint) {
  main().catch((error) => {
    process.stderr.write(`[dsh-web-smart-mcp] fatal: ${error instanceof Error ? error.stack || error.message : String(error)}\n`)
    process.exit(1)
  })
}
