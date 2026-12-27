export const TELEMETRY_KEY = 'dsh.intelligent-ui.heal.v1'
const MAX_ENTRIES = 200
const TTL_MS = 30 * 24 * 3600_000

const seenSessionDigests = new Set()

function readEntries(store, now = Date.now()) {
  if (!store) return []
  try {
    const raw = store.getItem(TELEMETRY_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(e =>
      e && typeof e === 'object'
      && Number.isFinite(e.t)
      && now - e.t <= TTL_MS
      && typeof e.kind === 'string'
      && typeof e.status === 'string',
    )
  } catch {
    return []
  }
}

export function recordTelemetry({ scope, digest, kind, status, codes }, store, now = Date.now) {
  if (!store || !kind || !status) return false
  const dedupKey = `${scope ?? ''}:${digest ?? ''}:${status}`
  if (scope && digest) {
    if (seenSessionDigests.has(dedupKey)) return false
    seenSessionDigests.add(dedupKey)
    if (seenSessionDigests.size > 500) seenSessionDigests.clear()
  }
  const timestamp = now()
  const entries = readEntries(store, timestamp)
  entries.push({
    t: timestamp,
    kind,
    status,
    codes: Array.isArray(codes) ? [...new Set(codes)].slice(0, 24) : [],
  })
  const trimmed = entries.slice(-MAX_ENTRIES)
  try {
    store.setItem(TELEMETRY_KEY, JSON.stringify(trimmed))
    return true
  } catch {
    return false
  }
}

export function summarizeTelemetry(store, now = Date.now) {
  const entries = readEntries(store, now())
  const counts = { clean: 0, repaired: 0, partial: 0, degraded: 0, total: entries.length }
  const codeCounts = {}
  for (const e of entries) {
    if (Object.hasOwn(counts, e.status)) counts[e.status]++
    for (const c of e.codes ?? []) {
      codeCounts[c] = (codeCounts[c] ?? 0) + 1
    }
  }
  const summaryText = `За 30 дней: clean ${counts.clean} · repaired ${counts.repaired} · partial ${counts.partial} · degraded ${counts.degraded} (всего ${counts.total})`
  return { counts, codeCounts, summaryText }
}
