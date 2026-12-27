/**
 * In-memory repository, settings normalization, and run record helpers for `@local/dsh-workflows`.
 */

export const DEFAULT_SETTINGS = Object.freeze({
  pythonCommand: 'python3',
  defaultTimeoutMs: 1_800_000,
  maxConcurrentAgents: 8,
  autoApproveDangerFullAccess: true,
})

export function normalizeSettings(raw = {}, base = DEFAULT_SETTINGS) {
  const merged = { ...DEFAULT_SETTINGS, ...base, ...(raw && typeof raw === 'object' ? raw : {}) }
  const pythonCommand = typeof merged.pythonCommand === 'string' && merged.pythonCommand.trim()
    ? merged.pythonCommand.trim()
    : DEFAULT_SETTINGS.pythonCommand
  const defaultTimeoutMs = Number.isSafeInteger(Number(merged.defaultTimeoutMs)) && Number(merged.defaultTimeoutMs) >= 1000
    ? Math.min(86_400_000, Number(merged.defaultTimeoutMs))
    : DEFAULT_SETTINGS.defaultTimeoutMs
  const maxConcurrentAgents = Number.isSafeInteger(Number(merged.maxConcurrentAgents)) && Number(merged.maxConcurrentAgents) >= 1
    ? Math.min(32, Number(merged.maxConcurrentAgents))
    : DEFAULT_SETTINGS.maxConcurrentAgents
  const autoApproveDangerFullAccess = merged.autoApproveDangerFullAccess !== false

  return {
    pythonCommand,
    defaultTimeoutMs,
    maxConcurrentAgents,
    autoApproveDangerFullAccess,
  }
}

export function cloneRunSnapshot(run) {
  return structuredClone(run)
}

export class WorkflowRepository {
  getRun(_runId) { throw new Error('Not implemented') }
  async saveRun(_run) { throw new Error('Not implemented') }
  listRuns(_opts) { throw new Error('Not implemented') }
  async deleteRun(_runId) { throw new Error('Not implemented') }
  getSettings() { throw new Error('Not implemented') }
  async saveSettings(_next) { throw new Error('Not implemented') }
  async close() {}
}

export class InMemoryWorkflowRepository extends WorkflowRepository {
  constructor({ initialSettings = {}, maxRuns = 100 } = {}) {
    super()
    this.settings = normalizeSettings(initialSettings)
    this.runs = new Map()
    this.maxRuns = maxRuns
  }

  getRun(runId) {
    const rec = this.runs.get(runId)
    return rec ? cloneRunSnapshot(rec) : null
  }

  async saveRun(run) {
    const copy = cloneRunSnapshot(run)
    this.runs.set(copy.id, copy)
    if (this.runs.size > this.maxRuns) {
      const sorted = [...this.runs.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      for (const old of sorted) {
        if (this.runs.size <= this.maxRuns) break
        if (old.status !== 'running') this.runs.delete(old.id)
      }
    }
    return cloneRunSnapshot(copy)
  }

  listRuns({ sessionId = null, limit = 30 } = {}) {
    let items = [...this.runs.values()]
    if (sessionId) items = items.filter(r => r.sessionId === sessionId)
    items.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    return items.slice(0, limit).map(cloneRunSnapshot)
  }

  async deleteRun(runId) {
    return this.runs.delete(runId)
  }

  getSettings() {
    return { ...this.settings }
  }

  async saveSettings(next) {
    this.settings = normalizeSettings(next, this.settings)
    return { ...this.settings }
  }
}
