/**
 * Domain constants, enums, defaults, and normalization helpers for `@local/dsh-teamwork`.
 */

import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

export const INTEGRITY_MODES = Object.freeze(['development', 'demo', 'benchmark'])
export const EXECUTION_PATHS = Object.freeze([
  'general',
  'iterative',
  'document-review',
  'math-proof',
  'math-proof-large',
])
export const GATE_NAMES = Object.freeze(['critic', 'challenger', 'auditor', 'success_auditor'])
export const MILESTONE_GATES = Object.freeze(['critic', 'challenger', 'auditor'])
export const PROJECT_STATUSES = Object.freeze([
  'scoping',
  'awaiting_approval',
  'running',
  'paused',
  'completed',
  'failed',
  'stopped',
])

export const DEFAULT_MAX_REPAIR_ITERATIONS = 3
export const DEFAULT_MAX_MILESTONES = 12
export const DEFAULT_MAX_WORKERS_PER_MILESTONE = 4

export const DEFAULT_SETTINGS = Object.freeze({
  defaultIntegrityMode: 'development',
  defaultExecutionPath: 'general',
  defaultProjectsRoot: '',
  maxRepairIterations: DEFAULT_MAX_REPAIR_ITERATIONS,
  crossModelGates: true,
  useWorktreeIsolation: true,
  autoCleanupWorktrees: true,
})

export function normalizeSettings(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    defaultIntegrityMode: INTEGRITY_MODES.includes(src.defaultIntegrityMode)
      ? src.defaultIntegrityMode
      : DEFAULT_SETTINGS.defaultIntegrityMode,
    defaultExecutionPath: EXECUTION_PATHS.includes(src.defaultExecutionPath)
      ? src.defaultExecutionPath
      : DEFAULT_SETTINGS.defaultExecutionPath,
    defaultProjectsRoot: typeof src.defaultProjectsRoot === 'string' ? src.defaultProjectsRoot.trim() : '',
    maxRepairIterations: Number.isSafeInteger(src.maxRepairIterations) && src.maxRepairIterations >= 0 && src.maxRepairIterations <= 10
      ? src.maxRepairIterations
      : DEFAULT_SETTINGS.maxRepairIterations,
    crossModelGates: src.crossModelGates !== false,
    useWorktreeIsolation: src.useWorktreeIsolation !== false,
    autoCleanupWorktrees: src.autoCleanupWorktrees !== false,
  }
}

export function sanitizeProjectSlug(raw, fallback = 'project') {
  const cleaned = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return cleaned || fallback
}

export function defaultProjectsRoot(settings = DEFAULT_SETTINGS, baseHome = homedir()) {
  if (settings?.defaultProjectsRoot) {
    const raw = settings.defaultProjectsRoot
    if (raw.startsWith('~/')) return join(baseHome, raw.slice(2))
    return isAbsolute(raw) ? resolve(raw) : resolve(baseHome, raw)
  }
  return join(baseHome, 'teamwork_projects')
}

export function resolveProjectDir({ projectDir = null, projectName = null, goal = '', settings = DEFAULT_SETTINGS, baseHome = homedir() } = {}) {
  if (typeof projectDir === 'string' && projectDir.trim()) {
    const raw = projectDir.trim()
    if (raw === '~') return baseHome
    if (raw.startsWith('~/')) return join(baseHome, raw.slice(2))
    return isAbsolute(raw) ? resolve(raw) : resolve(baseHome, raw)
  }
  const slug = sanitizeProjectSlug(projectName || goal.split(/\s+/).slice(0, 4).join('-'), `teamwork-${Date.now().toString(36)}`)
  return join(defaultProjectsRoot(settings, baseHome), slug)
}

export function normalizeIntegrityMode(value, fallback = 'development') {
  const raw = String(value ?? '').trim().toLowerCase()
  if (INTEGRITY_MODES.includes(raw)) return raw
  return INTEGRITY_MODES.includes(fallback) ? fallback : 'development'
}

export function normalizeExecutionPath(value, fallback = 'general') {
  const raw = String(value ?? '').trim().toLowerCase()
  if (EXECUTION_PATHS.includes(raw)) return raw
  return EXECUTION_PATHS.includes(fallback) ? fallback : 'general'
}

export function normalizeStringList(value) {
  if (Array.isArray(value)) {
    return value.map(v => String(v ?? '').trim()).filter(Boolean)
  }
  if (typeof value === 'string') {
    return value
      .split(/\r?\n|;/)
      .map(s => s.replace(/^[-*•\d.)\s]+/, '').trim())
      .filter(Boolean)
  }
  return []
}
