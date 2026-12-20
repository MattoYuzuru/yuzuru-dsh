/**
 * Persistent disk catalog cache for `@local/dsh-agent-hub`.
 *
 * Hydrates previously discovered live provider catalogs immediately on cold boot
 * so `apply()` never needs to spawn live CLIs before the DSH window opens.
 *
 * Disk schema (`<cacheDir>/catalogs.json`):
 *   { "version": 1, "entries": { "<providerId>": { "signature": "...", "updatedAt": 123, "models": [...] } } }
 *
 * Reconstructs `{ models, byId: new Map(models.map(m => [m.id, m])) }` on load so
 * `catalog.byId.get(...)` always works identically to live-built catalogs.
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const CACHE_VERSION = 1
const CACHE_FILENAME = 'catalogs.json'

/**
 * Resolve disk cache directory.
 * - Explicit `options.cacheDir === null` or `''` disables disk persistence.
 * - `process.env.DSH_AGENT_HUB_CACHE_DIR` overrides default path (empty string / `'none'` disables).
 * - Default: `~/.dsh/cache/agent-hub`.
 */
export function resolveCacheDir(options = {}) {
  if (Object.hasOwn(options, 'cacheDir')) {
    if (!options.cacheDir || typeof options.cacheDir !== 'string') return null
    const trimmed = options.cacheDir.trim()
    return trimmed === '' ? null : trimmed
  }
  const envDir = process.env.DSH_AGENT_HUB_CACHE_DIR
  if (typeof envDir === 'string') {
    const trimmed = envDir.trim()
    if (trimmed === '' || trimmed.toLowerCase() === 'none' || trimmed === '0') return null
    return trimmed
  }
  const home = homedir()
  return home ? join(home, '.dsh', 'cache', 'agent-hub') : null
}

/** Rebuild a hydrated `{ models, byId: Map }` catalog from serialized JSON models. */
export function hydrateCatalog(models) {
  if (!Array.isArray(models) || models.length === 0) return null
  const valid = models.filter(m => m && typeof m === 'object' && typeof m.id === 'string' && m.id.trim() !== '')
  if (valid.length === 0) return null
  return {
    models: valid,
    byId: new Map(valid.map(m => [m.id, m])),
  }
}

/** Synchronously load valid cached entries (fast, <1ms, never throws). */
export function loadCatalogCacheSync(cacheDir) {
  const out = new Map()
  if (!cacheDir) return out
  try {
    const raw = readFileSync(join(cacheDir, CACHE_FILENAME), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || parsed.version !== CACHE_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
      return out
    }
    for (const [id, entry] of Object.entries(parsed.entries)) {
      if (!entry || typeof entry !== 'object') continue
      if (typeof entry.signature !== 'string') continue
      const catalog = hydrateCatalog(entry.models)
      if (!catalog) continue
      const updatedAt = Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0 ? entry.updatedAt : 0
      out.set(id, { signature: entry.signature, updatedAt, catalog })
    }
  } catch {
    // Missing, unreadable, or corrupted cache file: start cleanly without throwing.
  }
  return out
}

/** Serialize an in-memory `Map<id, { signature, updatedAt, catalog }>` into the disk JSON format. */
export function serializeCatalogCache(catalogMap) {
  const entries = {}
  for (const [id, entry] of catalogMap.entries()) {
    if (!entry || typeof entry.signature !== 'string' || !Array.isArray(entry.catalog?.models) || entry.catalog.models.length === 0) {
      continue
    }
    entries[id] = {
      signature: entry.signature,
      updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now(),
      models: entry.catalog.models,
    }
  }
  return { version: CACHE_VERSION, entries }
}

/** Atomically write `catalogs.json` via unique temp file + rename (`mode: 0o600`). */
export async function saveCatalogCacheAtomic(cacheDir, catalogMap) {
  if (!cacheDir) return false
  const payload = `${JSON.stringify(serializeCatalogCache(catalogMap), null, 2)}\n`
  const finalPath = join(cacheDir, CACHE_FILENAME)
  const tmpPath = join(cacheDir, `${CACHE_FILENAME}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
  try {
    await mkdir(cacheDir, { recursive: true, mode: 0o700 })
    await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    await rename(tmpPath, finalPath)
    return true
  } catch {
    await rm(tmpPath, { force: true }).catch(() => {})
    return false
  }
}

/**
 * Debounced async writer wrapping `saveCatalogCacheAtomic` so rapid catalog updates
 * or invalidations never race or block the event loop.
 */
export class DiskCatalogCache {
  constructor(cacheDir, debounceMs = 150) {
    this.cacheDir = cacheDir
    this.debounceMs = debounceMs
    this.timer = null
    this.pendingWrite = Promise.resolve()
    this.latestMap = null
  }

  load() {
    return loadCatalogCacheSync(this.cacheDir)
  }

  scheduleSave(catalogMap) {
    if (!this.cacheDir) return
    this.latestMap = new Map(catalogMap)
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      const snapshot = this.latestMap
      this.latestMap = null
      if (!snapshot) return
      this.pendingWrite = this.pendingWrite
        .then(() => saveCatalogCacheAtomic(this.cacheDir, snapshot))
        .catch(() => false)
    }, this.debounceMs)
    this.timer.unref?.()
  }

  async flush(catalogMap) {
    if (!this.cacheDir) return false
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const snapshot = catalogMap ? new Map(catalogMap) : this.latestMap
    this.latestMap = null
    if (!snapshot) {
      await this.pendingWrite.catch(() => {})
      return false
    }
    this.pendingWrite = this.pendingWrite
      .then(() => saveCatalogCacheAtomic(this.cacheDir, snapshot))
      .catch(() => false)
    return this.pendingWrite
  }

  cancelPending() {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.latestMap = null
  }
}
