/**
 * Dynamic, self-describing Quota Adapter Registry (`QuotaRegistry`).
 *
 * Replaces scattered `if/else` chains across discovery, cache, host events,
 * and UI labels with one open/closed contract:
 *   - Built-in adapters and third-party plugins register `QuotaAdapter` objects.
 *   - Matching uses numeric confidence scores (explicit `descriptor.adapter` wins,
 *     then highest `adapter.match(descriptor, options)` score, tie-broken by
 *     `priority` ascending).
 *   - Projection disk serialization, cache keys, credential invalidation, and
 *     display metadata all live on the adapter itself.
 */

function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new TypeError('model-quota: adapter must be an object')
  }
  const id = typeof adapter.id === 'string' ? adapter.id.trim() : ''
  if (id === '') throw new TypeError('model-quota: adapter.id must be a non-empty string')
  if (typeof adapter.fetch !== 'function') {
    throw new TypeError(`model-quota: adapter "${id}" must provide a fetch(target, runtime) function`)
  }
  const label = typeof adapter.label === 'string' && adapter.label.trim() !== '' ? adapter.label.trim() : id
  const shortLabel = typeof adapter.shortLabel === 'string' && adapter.shortLabel.trim() !== ''
    ? adapter.shortLabel.trim()
    : (label.length > 14 ? `${label.slice(0, 13)}…` : label)
  const priority = typeof adapter.priority === 'number' && Number.isFinite(adapter.priority) ? adapter.priority : 50
  const transport = adapter.transport === 'cli'
    || adapter.transport === 'hybrid'
    || adapter.transport === 'passive'
    || adapter.transport === 'native-helper'
    ? adapter.transport
    : 'http'
  const match = typeof adapter.match === 'function' ? adapter.match : () => 0
  const cacheKey = typeof adapter.cacheKey === 'function'
    ? adapter.cacheKey
    : (target) => `${id}:${target.providerId}`

  return Object.freeze({
    ...adapter,
    id,
    label,
    shortLabel,
    priority,
    transport,
    supportsBudget: Boolean(adapter.supportsBudget),
    match,
    cacheKey,
  })
}

export class QuotaRegistry {
  constructor(initialAdapters = []) {
    /** @type {Map<string, Readonly<object>>} */
    this.adapters = new Map()
    /** @type {Set<() => void>} */
    this.listeners = new Set()
    for (const adapter of initialAdapters) {
      this.register(adapter, { silent: true })
    }
  }

  /** Register (or replace) a quota adapter. Returns an idempotent disposer. */
  register(rawAdapter, { silent = false } = {}) {
    const adapter = validateAdapter(rawAdapter)
    const previous = this.adapters.get(adapter.id)
    this.adapters.set(adapter.id, adapter)
    if (!silent) this.notify()

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.adapters.get(adapter.id) === adapter) {
        if (previous) this.adapters.set(adapter.id, previous)
        else this.adapters.delete(adapter.id)
        this.notify()
      }
    }
  }

  get(id) {
    if (typeof id !== 'string') return null
    return this.adapters.get(id) ?? null
  }

  has(id) {
    return typeof id === 'string' && this.adapters.has(id)
  }

  list() {
    return [...this.adapters.values()].sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority
      return a.id.localeCompare(b.id)
    })
  }

  listMetadata() {
    return this.list().map(a => ({
      id: a.id,
      label: a.label,
      shortLabel: a.shortLabel,
      priority: a.priority,
      transport: a.transport,
      supportsBudget: a.supportsBudget,
    }))
  }

  /**
   * Resolve the best matching adapter for a provider descriptor.
   * Returns the `QuotaAdapter` object or `null` when no adapter claims it.
   */
  resolve(descriptor, options = {}) {
    if (!descriptor || typeof descriptor !== 'object') return null

    if (typeof descriptor.adapter === 'string') {
      const explicit = this.adapters.get(descriptor.adapter)
      if (explicit) return explicit
    }

    let best = null
    let bestScore = 0
    for (const adapter of this.adapters.values()) {
      let score = 0
      try {
        const raw = adapter.match(descriptor, options)
        score = typeof raw === 'number' && Number.isFinite(raw) ? raw : (raw ? 50 : 0)
      } catch {
        score = 0
      }
      if (score <= 0) continue
      if (
        best === null
        || score > bestScore
        || (score === bestScore && adapter.priority < best.priority)
        || (score === bestScore && adapter.priority === best.priority && adapter.id.localeCompare(best.id) < 0)
      ) {
        best = adapter
        bestScore = score
      }
    }
    return best
  }

  resolveId(descriptor, options = {}) {
    return this.resolve(descriptor, options)?.id ?? null
  }

  cacheKeyFor(target) {
    if (!target?.adapter) return null
    const adapter = this.adapters.get(target.adapter)
    if (!adapter) return `${target.adapter}:${target.providerId}`
    try {
      return adapter.cacheKey(target)
    } catch {
      return `${target.adapter}:${target.providerId}`
    }
  }

  isHeavyTransport(adapterId) {
    const adapter = this.adapters.get(adapterId)
    return adapter ? (adapter.transport === 'cli' || adapter.transport === 'hybrid' || adapter.transport === 'native-helper') : false
  }

  serializeProjection(adapterId, rawProjection) {
    const adapter = this.adapters.get(adapterId)
    if (!adapter || typeof adapter.serializeProjection !== 'function') return null
    try {
      return adapter.serializeProjection(rawProjection)
    } catch {
      return null
    }
  }

  deserializeProjection(adapterId, data) {
    const adapter = this.adapters.get(adapterId)
    if (!adapter || typeof adapter.deserializeProjection !== 'function') return null
    try {
      return adapter.deserializeProjection(data)
    } catch {
      return null
    }
  }

  matchesCredentialRef(adapterId, refName, target, cacheKey) {
    if (!refName) return false
    const adapter = this.adapters.get(adapterId)
    if (adapter && typeof adapter.matchesCredentialRef === 'function') {
      try {
        if (adapter.matchesCredentialRef(refName, target, cacheKey)) return true
      } catch {
        // fall through to generic check
      }
    }
    if (target?.apiKeyEnv === refName || target?.cookieEnv === refName || target?.adminKeyEnv === refName) {
      return true
    }
    return typeof cacheKey === 'string' && cacheKey.endsWith(`:${refName}`)
  }

  matchesCredentialRecord(adapterId, recordKey, target, cacheKey) {
    if (!recordKey) return false
    const adapter = this.adapters.get(adapterId)
    if (adapter && typeof adapter.matchesCredentialRecord === 'function') {
      try {
        if (adapter.matchesCredentialRecord(recordKey, target, cacheKey)) return true
      } catch {
        // fall through to generic check
      }
    }
    const keyStr = String(recordKey)
    if (target?.providerId && (keyStr.endsWith(`/${target.providerId}`) || keyStr === `model-quota/${target.providerId}`)) {
      return true
    }
    return false
  }

  clearState(adapterId, cacheKey, providerState) {
    const adapter = this.adapters.get(adapterId)
    if (adapter && typeof adapter.clearState === 'function') {
      try { adapter.clearState(cacheKey, providerState) } catch {}
    }
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  notify() {
    for (const listener of [...this.listeners]) {
      try { listener() } catch {}
    }
  }
}
