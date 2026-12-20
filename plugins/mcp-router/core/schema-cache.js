/**
 * Atomic persistent schema snapshot cache for `@local/dsh-mcp-router`.
 *
 * Stores cached tool schemas, server instructions, and resources per upstream
 * server at `~/.dsh/cache/mcp-router/schemas.json` using atomic `.tmp` + rename.
 * Enables 0 cold-boot stdio spawns at startup and <5ms index hydration.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_CACHE_PATH, expandHome } from './config.js'

const CACHE_VERSION = 1

function normalizeToolEntry(tool) {
  if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.trim()) {
    return null
  }
  return {
    name: tool.name.trim(),
    description: typeof tool.description === 'string' ? tool.description : '',
    inputSchema:
      tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
        ? tool.inputSchema
        : { type: 'object', properties: {} },
  }
}

function normalizeResourceEntry(res) {
  if (!res || typeof res !== 'object' || typeof res.uri !== 'string' || !res.uri.trim()) {
    return null
  }
  return {
    uri: res.uri.trim(),
    ...(typeof res.name === 'string' ? { name: res.name } : {}),
    ...(typeof res.description === 'string' ? { description: res.description } : {}),
    ...(typeof res.mimeType === 'string' ? { mimeType: res.mimeType } : {}),
  }
}

function normalizeServerSnapshot(serverName, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const tools = Array.isArray(raw.tools) ? raw.tools.map(normalizeToolEntry).filter(Boolean) : []
  const resources = Array.isArray(raw.resources)
    ? raw.resources.map(normalizeResourceEntry).filter(Boolean)
    : []
  return {
    server: String(raw.server ?? serverName),
    fetchedAt: typeof raw.fetchedAt === 'string' ? raw.fetchedAt : new Date().toISOString(),
    ...(typeof raw.protocolVersion === 'string' ? { protocolVersion: raw.protocolVersion } : {}),
    ...(raw.serverInfo && typeof raw.serverInfo === 'object' ? { serverInfo: raw.serverInfo } : {}),
    instructions: typeof raw.instructions === 'string' ? raw.instructions : '',
    tools,
    resources,
  }
}

export class SchemaCache {
  /**
   * @param {{ cachePath?: string }} [options]
   */
  constructor(options = {}) {
    this.cachePath = expandHome(options.cachePath ?? DEFAULT_CACHE_PATH)
    /** @type {Map<string, ReturnType<typeof normalizeServerSnapshot>>} */
    this.servers = new Map()
    this.updatedAt = null
    this._saveChain = Promise.resolve()
  }

  /** Synchronously hydrate cache from disk (<5ms for 600+ tools). Never throws on missing/corrupt file. */
  loadSync() {
    this.servers.clear()
    this.updatedAt = null
    if (!this.cachePath || !fs.existsSync(this.cachePath)) {
      return { loaded: false, serverCount: 0, toolCount: 0 }
    }
    try {
      const raw = fs.readFileSync(this.cachePath, 'utf8')
      return this._hydrateFromJson(raw)
    } catch {
      return { loaded: false, serverCount: 0, toolCount: 0 }
    }
  }

  /** Async version of `loadSync()`. */
  async load() {
    this.servers.clear()
    this.updatedAt = null
    if (!this.cachePath) return { loaded: false, serverCount: 0, toolCount: 0 }
    try {
      const raw = await fs.promises.readFile(this.cachePath, 'utf8')
      return this._hydrateFromJson(raw)
    } catch {
      return { loaded: false, serverCount: 0, toolCount: 0 }
    }
  }

  _hydrateFromJson(rawText) {
    const parsed = JSON.parse(rawText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { loaded: false, serverCount: 0, toolCount: 0 }
    }
    this.updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null
    const map = parsed.servers && typeof parsed.servers === 'object' ? parsed.servers : {}
    let toolCount = 0
    for (const [name, snap] of Object.entries(map)) {
      const normalized = normalizeServerSnapshot(name, snap)
      if (normalized) {
        this.servers.set(name, normalized)
        toolCount += normalized.tools.length
      }
    }
    return { loaded: true, serverCount: this.servers.size, toolCount }
  }

  getServer(serverName) {
    return this.servers.get(serverName) ?? null
  }

  hasServer(serverName) {
    return this.servers.has(serverName)
  }

  getTool(serverName, toolName) {
    const snap = this.servers.get(serverName)
    if (!snap) return null
    return snap.tools.find((t) => t.name === toolName) ?? null
  }

  setServer(serverName, snapshot) {
    const normalized = normalizeServerSnapshot(serverName, {
      ...snapshot,
      server: serverName,
      fetchedAt: snapshot?.fetchedAt ?? new Date().toISOString(),
    })
    if (!normalized) return null
    this.servers.set(serverName, normalized)
    this.updatedAt = new Date().toISOString()
    return normalized
  }

  deleteServer(serverName) {
    const existed = this.servers.delete(serverName)
    if (existed) this.updatedAt = new Date().toISOString()
    return existed
  }

  getAllServers() {
    const out = {}
    for (const [name, snap] of this.servers.entries()) {
      out[name] = snap
    }
    return out
  }

  totalToolCount() {
    let total = 0
    for (const snap of this.servers.values()) {
      total += snap.tools.length
    }
    return total
  }

  isStale(serverName, ttlMs) {
    const snap = this.servers.get(serverName)
    if (!snap || !snap.fetchedAt) return true
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false
    const ts = Date.parse(snap.fetchedAt)
    if (!Number.isFinite(ts)) return true
    return Date.now() - ts > ttlMs
  }

  toJSON() {
    const serversObj = {}
    for (const name of [...this.servers.keys()].sort()) {
      serversObj[name] = this.servers.get(name)
    }
    return {
      version: CACHE_VERSION,
      updatedAt: this.updatedAt ?? new Date().toISOString(),
      servers: serversObj,
    }
  }

  /** Atomically write cache to disk (`.tmp` + rename, `0o600`). */
  saveSync() {
    if (!this.cachePath) return
    const dir = path.dirname(this.cachePath)
    fs.mkdirSync(dir, { recursive: true })
    const tmpPath = path.join(
      dir,
      `.tmp-schemas-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`,
    )
    const payload = JSON.stringify(this.toJSON(), null, 2)
    try {
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(tmpPath, this.cachePath)
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath)
      } catch {}
      throw err
    }
  }

  /** Serialized async atomic write to disk (`.tmp` + rename, `0o600`). */
  save() {
    if (!this.cachePath) return Promise.resolve()
    const payload = JSON.stringify(this.toJSON(), null, 2)
    const targetPath = this.cachePath
    const dir = path.dirname(targetPath)

    const writeOp = async () => {
      await fs.promises.mkdir(dir, { recursive: true })
      const tmpPath = path.join(
        dir,
        `.tmp-schemas-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`,
      )
      try {
        await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
        await fs.promises.rename(tmpPath, targetPath)
      } catch (err) {
        await fs.promises.unlink(tmpPath).catch(() => {})
        throw err
      }
    }

    this._saveChain = this._saveChain.catch(() => {}).then(writeOp)
    return this._saveChain
  }

  /**
   * Refresh cached schemas, instructions, and resources from live upstreams via `pool`.
   *
   * @param {import('./upstream-pool.js').UpstreamPool} pool
   * @param {{ servers?: string[], concurrency?: number, signal?: AbortSignal }} [options]
   */
  async refreshFromPool(pool, options = {}) {
    const targetServers =
      Array.isArray(options.servers) && options.servers.length > 0
        ? options.servers
        : pool.listEnabledServerNames()

    const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 4))
    const queue = [...targetServers]
    const results = {}

    const worker = async () => {
      while (queue.length > 0) {
        if (options.signal?.aborted) break
        const serverName = queue.shift()
        if (!serverName) break
        const startedAt = Date.now()
        try {
          const snapshot = await pool.inspectServer(serverName, { signal: options.signal })
          this.setServer(serverName, snapshot)
          results[serverName] = {
            ok: true,
            toolCount: snapshot.tools.length,
            resourceCount: snapshot.resources.length,
            hasInstructions: Boolean(snapshot.instructions),
            durationMs: Date.now() - startedAt,
          }
        } catch (err) {
          results[serverName] = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - startedAt,
          }
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length || 1) }, worker))
    await this.save()
    return results
  }
}
