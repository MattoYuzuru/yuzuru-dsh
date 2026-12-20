/**
 * Stale-while-revalidate disk cache for `@local/dsh-model-quota`.
 *
 * Security & durability invariants:
 *  - Persists ONLY strictly allowlisted, sanitized, non-secret normalized snapshots
 *    plus adapter-sanitized model-projection structures delegated through `QuotaRegistry`.
 *  - NEVER stores API keys, OAuth tokens, cookies, `secToken`, or raw upstream bodies.
 *  - Creates parent directory with mode `0o700`, writes atomically via a unique temp
 *    file (`flag: 'wx', mode: 0o600`) + `renameSync`, and caps readable file size at 1 MiB.
 *  - Debounces normal writes (250ms) and exposes synchronous `flushSync()` for `dispose()`.
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defaultRegistry } from './providers/registry.js'

const SCHEMA_VERSION = 1
const MAX_READ_BYTES = 1024 * 1024 // 1 MiB
const DEFAULT_MAX_AGE_MS = 24 * 3600_000
const WRITE_DEBOUNCE_MS = 250

function sanitizeWindow(w) {
  if (!w || typeof w !== 'object') return null
  return {
    id: typeof w.id === 'string' ? w.id : String(w.id ?? ''),
    window: typeof w.window === 'string' ? w.window : 'other',
    label: typeof w.label === 'string' ? w.label : null,
    durationSeconds: typeof w.durationSeconds === 'number' && Number.isFinite(w.durationSeconds) ? w.durationSeconds : null,
    unit: typeof w.unit === 'number' && Number.isFinite(w.unit) ? w.unit : null,
    number: typeof w.number === 'number' && Number.isFinite(w.number) ? w.number : null,
    type: typeof w.type === 'string' ? w.type : null,
    usedPercent: typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent) ? w.usedPercent : null,
    remainingPercent: typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent) ? w.remainingPercent : null,
    used: typeof w.used === 'number' && Number.isFinite(w.used) ? w.used : null,
    cap: typeof w.cap === 'number' && Number.isFinite(w.cap) ? w.cap : null,
    remaining: typeof w.remaining === 'number' && Number.isFinite(w.remaining) ? w.remaining : null,
    unitKind: typeof w.unitKind === 'string' ? w.unitKind : null,
    nextResetTime: typeof w.nextResetTime === 'number' && Number.isFinite(w.nextResetTime) ? w.nextResetTime : null,
    resetNote: typeof w.resetNote === 'string' ? w.resetNote : null,
  }
}

function sanitizeSecondaryGroup(g) {
  if (!g || typeof g !== 'object') return null
  return {
    id: typeof g.id === 'string' ? g.id : null,
    name: typeof g.name === 'string' ? g.name : null,
    modelsSummary: typeof g.modelsSummary === 'string' ? g.modelsSummary : null,
    windows: Array.isArray(g.windows) ? g.windows.map(sanitizeWindow).filter(Boolean) : [],
  }
}

function sanitizeBalance(b) {
  if (!b || typeof b !== 'object') return null
  const out = {
    available: typeof b.available === 'boolean' ? b.available : true,
    currency: typeof b.currency === 'string' ? b.currency : 'USD',
    total: typeof b.total === 'number' && Number.isFinite(b.total) ? b.total : null,
    formatted: typeof b.formatted === 'string' ? b.formatted : null,
    breakdown: Array.isArray(b.breakdown)
      ? b.breakdown
        .filter(item => item && typeof item === 'object')
        .map(item => ({
          key: typeof item.key === 'string' ? item.key : '',
          label: typeof item.label === 'string' ? item.label : '',
          value: typeof item.value === 'string' ? item.value : null,
        }))
      : [],
  }
  if (typeof b.toppedUp === 'number' && Number.isFinite(b.toppedUp)) out.toppedUp = b.toppedUp
  if (typeof b.granted === 'number' && Number.isFinite(b.granted)) out.granted = b.granted
  if (typeof b.mode === 'string') out.mode = b.mode
  if (typeof b.spent === 'number' && Number.isFinite(b.spent)) out.spent = b.spent
  return out
}

function sanitizeExtra(e) {
  if (!e || typeof e !== 'object') return null
  return {
    kind: typeof e.kind === 'string' ? e.kind : 'info',
    label: typeof e.label === 'string' ? e.label : '',
    value: typeof e.value === 'string' ? e.value : '',
  }
}

/** Strictly allowlist normalized snapshot fields so no secret can ever reach disk. */
export function sanitizeSnapshotForDisk(snap) {
  if (!snap || typeof snap !== 'object') return null
  const windows = Array.isArray(snap.windows) ? snap.windows.map(sanitizeWindow).filter(Boolean) : []
  return {
    providerId: typeof snap.providerId === 'string' ? snap.providerId : null,
    adapter: typeof snap.adapter === 'string' ? snap.adapter : null,
    providerName: typeof snap.providerName === 'string' ? snap.providerName : null,
    kind: typeof snap.kind === 'string' ? snap.kind : 'windows',
    plan: typeof snap.plan === 'string' ? snap.plan : null,
    account: typeof snap.account === 'string' ? snap.account : null,
    activeGroup: typeof snap.activeGroup === 'string' ? snap.activeGroup : null,
    windows,
    secondaryGroups: Array.isArray(snap.secondaryGroups)
      ? snap.secondaryGroups.map(sanitizeSecondaryGroup).filter(Boolean)
      : [],
    balance: sanitizeBalance(snap.balance),
    extras: Array.isArray(snap.extras) ? snap.extras.map(sanitizeExtra).filter(Boolean) : [],
    origin: typeof snap.origin === 'string' ? snap.origin : null,
    summary: snap.summary && typeof snap.summary === 'object'
      ? {
          mode: typeof snap.summary.mode === 'string' ? snap.summary.mode : 'none',
          remainingPercent: typeof snap.summary.remainingPercent === 'number' && Number.isFinite(snap.summary.remainingPercent)
            ? snap.summary.remainingPercent
            : null,
          primaryWindow: typeof snap.summary.primaryWindow === 'string' ? snap.summary.primaryWindow : null,
          balanceText: typeof snap.summary.balanceText === 'string' ? snap.summary.balanceText : null,
          tone: typeof snap.summary.tone === 'string' ? snap.summary.tone : 'neutral',
        }
      : { mode: 'none', remainingPercent: null, primaryWindow: null, balanceText: null, tone: 'neutral' },
    level: typeof snap.level === 'string' ? snap.level : null,
    limits: windows,
  }
}

/** Delegate model-projection sanitization cleanly to the owning adapter in `registry`. */
export function sanitizeModelProjectionForDisk(adapter, rawProjection, registry = defaultRegistry) {
  if (!adapter || !rawProjection || typeof rawProjection !== 'object') return null
  return registry.serializeProjection(adapter, rawProjection)
}

/** Reconstruct a live `project(modelId)` closure via the owning adapter or snapshot fallback. */
export function rehydrateProject(record, registry = defaultRegistry) {
  if (!record || typeof record !== 'object') return null
  const adapterId = typeof record.adapter === 'string'
    ? record.adapter
    : (typeof record.modelProjection?.kind === 'string' ? record.modelProjection.kind : null)
  if (adapterId && record.modelProjection) {
    const fn = registry.deserializeProjection(adapterId, record.modelProjection)
    if (typeof fn === 'function') return fn
  }
  const snap = sanitizeSnapshotForDisk(record.snapshot)
  if (!snap) return null
  return () => snap
}

export class SnapshotDiskCache {
  constructor({ cacheDir, maxAgeMs = DEFAULT_MAX_AGE_MS, registry = defaultRegistry } = {}) {
    this.cacheDir = typeof cacheDir === 'string' && cacheDir.trim() !== '' ? cacheDir.trim() : null
    this.filePath = this.cacheDir ? join(this.cacheDir, 'snapshots.json') : null
    this.maxAgeMs = maxAgeMs
    this.registry = registry
    /** @type {Map<string, { fetchedAt: number, adapter: string | null, snapshot: object | null, modelProjection: object | null }>} */
    this.records = new Map()
    this.dirty = false
    this.writeTimer = null
  }

  /** Synchronously read and validate persisted snapshots (fail-safe on missing/corrupt/oversized files). */
  loadSync(now = Date.now()) {
    if (!this.filePath) return new Map()
    try {
      const st = statSync(this.filePath)
      if (!st.isFile() || st.size <= 0 || st.size > MAX_READ_BYTES) return new Map()
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (!parsed || parsed.v !== SCHEMA_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
        return new Map()
      }
      const hydrated = new Map()
      for (const [cacheKey, raw] of Object.entries(parsed.entries)) {
        if (typeof cacheKey !== 'string' || !raw || typeof raw !== 'object') continue
        const fetchedAt = typeof raw.fetchedAt === 'number' && Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : 0
        if (fetchedAt <= 0 || (now - fetchedAt) > this.maxAgeMs) continue
        const project = rehydrateProject(raw, this.registry)
        if (!project) continue
        const sanitizedRecord = {
          fetchedAt,
          adapter: typeof raw.adapter === 'string' ? raw.adapter : null,
          snapshot: sanitizeSnapshotForDisk(raw.snapshot),
          modelProjection: sanitizeModelProjectionForDisk(raw.adapter, raw.modelProjection, this.registry),
        }
        this.records.set(cacheKey, sanitizedRecord)
        hydrated.set(cacheKey, { fetchedAt, project, adapter: sanitizedRecord.adapter })
      }
      return hydrated
    } catch {
      return new Map()
    }
  }

  set(cacheKey, { fetchedAt, adapter, snapshot, modelProjection = null }) {
    if (!this.filePath || !cacheKey) return
    const cleanSnap = sanitizeSnapshotForDisk(snapshot)
    const cleanProj = sanitizeModelProjectionForDisk(adapter, modelProjection, this.registry)
    if (!cleanSnap && !cleanProj) return
    this.records.set(cacheKey, {
      fetchedAt: typeof fetchedAt === 'number' && Number.isFinite(fetchedAt) ? fetchedAt : Date.now(),
      adapter: typeof adapter === 'string' ? adapter : null,
      snapshot: cleanSnap,
      modelProjection: cleanProj,
    })
    this.scheduleFlush()
  }

  delete(cacheKey) {
    if (!this.filePath || !cacheKey) return
    if (this.records.delete(cacheKey)) {
      this.scheduleFlush()
    }
  }

  scheduleFlush() {
    if (!this.filePath) return
    this.dirty = true
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null
      this.flushSync()
    }, WRITE_DEBOUNCE_MS)
    this.writeTimer.unref?.()
  }

  flushSync() {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer)
      this.writeTimer = null
    }
    if (!this.filePath || !this.dirty) return
    this.dirty = false
    const payload = JSON.stringify({
      v: SCHEMA_VERSION,
      updatedAt: Date.now(),
      entries: Object.fromEntries(this.records.entries()),
    })
    let tmpPath = null
    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
      tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
      writeFileSync(tmpPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      renameSync(tmpPath, this.filePath)
      tmpPath = null
    } catch {
      if (tmpPath) {
        try { unlinkSync(tmpPath) } catch {}
      }
    }
  }

  dispose() {
    this.flushSync()
  }
}
