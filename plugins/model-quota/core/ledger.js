/**
 * Persistent non-secret usage ledger & user budget store (`~/.dsh/cache/model-quota/ledger.json`).
 *
 * Security & durability invariants:
 *  - Stores ONLY aggregate token counts, USD spend rollups, and user-declared budget caps.
 *  - NEVER stores prompts, completions, API keys, cookies, OAuth tokens, or headers.
 *  - Uses `0o700` parent directory and atomic `flag: 'wx', mode: 0o600` temp-file + `renameSync`.
 *  - Debounces normal writes (300ms) and exposes synchronous `flushSync()` for `dispose()`.
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SCHEMA_VERSION = 1
const MAX_READ_BYTES = 1024 * 1024 // 1 MiB
const MAX_DAILY_RETENTION_DAYS = 90
const WRITE_DEBOUNCE_MS = 300
const MAX_BUDGET_USD = 1_000_000

export const VALID_BUDGET_PERIODS = new Set(['prepaid', 'monthly', 'weekly', 'daily'])

function nonNeg(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function roundUsd(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.round(value * 1_000_000) / 1_000_000
}

export function utcDayKey(ts = Date.now()) {
  const d = new Date(ts)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function monthPrefix(ts = Date.now()) {
  return utcDayKey(ts).slice(0, 7) // YYYY-MM
}

function sanitizeBucket(raw) {
  if (!raw || typeof raw !== 'object') return null
  return {
    requests: Math.floor(nonNeg(raw.requests)),
    inputTokens: Math.floor(nonNeg(raw.inputTokens)),
    outputTokens: Math.floor(nonNeg(raw.outputTokens)),
    cacheReadTokens: Math.floor(nonNeg(raw.cacheReadTokens)),
    cacheWriteTokens: Math.floor(nonNeg(raw.cacheWriteTokens)),
    reasoningTokens: Math.floor(nonNeg(raw.reasoningTokens)),
    spendUsd: roundUsd(nonNeg(raw.spendUsd)),
    unpricedRequests: Math.floor(nonNeg(raw.unpricedRequests)),
  }
}

export function normalizeBudgetSpec(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0 || raw > MAX_BUDGET_USD) {
      throw new Error(`Budget amountUsd must be a positive number up to ${MAX_BUDGET_USD}.`)
    }
    return {
      amountUsd: Math.round(raw * 100) / 100,
      period: 'prepaid',
      baselineSpendUsd: 0,
      updatedAt: Date.now(),
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Budget must be an object with amountUsd and period.')
  }
  const amount = typeof raw.amountUsd === 'number' ? raw.amountUsd : Number(raw.amountUsd)
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_BUDGET_USD) {
    throw new Error(`Budget amountUsd must be a positive number up to ${MAX_BUDGET_USD}.`)
  }
  const rawPeriod = typeof raw.period === 'string' && raw.period.trim() !== ''
    ? raw.period.trim().toLowerCase()
    : 'prepaid'
  if (!VALID_BUDGET_PERIODS.has(rawPeriod)) {
    throw new Error(`Budget period must be one of: ${[...VALID_BUDGET_PERIODS].join(', ')}.`)
  }
  return {
    amountUsd: Math.round(amount * 100) / 100,
    period: rawPeriod,
    baselineSpendUsd: roundUsd(nonNeg(raw.baselineSpendUsd)),
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  }
}

function emptyBucket() {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    spendUsd: 0,
    unpricedRequests: 0,
  }
}

function sanitizeAccountRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  const total = sanitizeBucket(raw.total) ?? emptyBucket()
  const since = typeof raw.since === 'number' && Number.isFinite(raw.since) && raw.since > 0 ? raw.since : Date.now()
  const daily = {}
  if (raw.daily && typeof raw.daily === 'object') {
    for (const [day, b] of Object.entries(raw.daily)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
      const clean = sanitizeBucket(b)
      if (clean) daily[day] = clean
    }
  }
  let budget = null
  if (raw.budget && typeof raw.budget === 'object') {
    try { budget = normalizeBudgetSpec(raw.budget) } catch { budget = null }
  }
  return { since, total, daily, budget }
}

/**
 * Compute next reset timestamp (UTC boundary) for periodic budgets (`daily`, `weekly`, `monthly`).
 * Returns `null` for `'prepaid'` (credit pools do not auto-reset).
 */
export function nextBudgetResetTime(period, now = Date.now()) {
  const d = new Date(now)
  if (period === 'daily') {
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
  }
  if (period === 'weekly') {
    // Next Monday 00:00 UTC
    const dayOfWeek = d.getUTCDay() // 0 = Sun, 1 = Mon, ...
    const daysUntilMon = dayOfWeek === 0 ? 1 : (8 - dayOfWeek)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + daysUntilMon)
  }
  if (period === 'monthly') {
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
  }
  return null
}

export class UsageLedger {
  constructor({ cacheDir = null } = {}) {
    this.cacheDir = typeof cacheDir === 'string' && cacheDir.trim() !== '' ? cacheDir.trim() : null
    this.filePath = this.cacheDir ? join(this.cacheDir, 'ledger.json') : null
    /** @type {Map<string, { since: number, total: object, daily: Record<string, object>, budget: object | null }>} */
    this.accounts = new Map()
    this.dirty = false
    this.writeTimer = null
  }

  loadSync() {
    if (!this.filePath) return
    try {
      const st = statSync(this.filePath)
      if (!st.isFile() || st.size <= 0 || st.size > MAX_READ_BYTES) return
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (!parsed || parsed.v !== SCHEMA_VERSION || !parsed.accounts || typeof parsed.accounts !== 'object') return
      for (const [key, raw] of Object.entries(parsed.accounts)) {
        if (typeof key !== 'string' || key.trim() === '') continue
        const clean = sanitizeAccountRecord(raw)
        if (clean) this.accounts.set(key, clean)
      }
    } catch {
      // Fail-safe on missing/corrupt ledger file.
    }
  }

  ensureAccount(cacheKey, now = Date.now()) {
    let rec = this.accounts.get(cacheKey)
    if (!rec) {
      rec = { since: now, total: emptyBucket(), daily: {}, budget: null }
      this.accounts.set(cacheKey, rec)
    }
    return rec
  }

  pruneOldDays(rec, now = Date.now()) {
    const cutoffKey = utcDayKey(now - MAX_DAILY_RETENTION_DAYS * 86_400_000)
    for (const day of Object.keys(rec.daily)) {
      if (day < cutoffKey) delete rec.daily[day]
    }
  }

  recordUsage(cacheKey, { usage, spendUsd = null, priced = false, timestamp = Date.now() } = {}) {
    if (!cacheKey || typeof cacheKey !== 'string') return
    const rec = this.ensureAccount(cacheKey, timestamp)
    const day = utcDayKey(timestamp)
    const bucket = rec.daily[day] ?? (rec.daily[day] = emptyBucket())

    const addIn = Math.floor(nonNeg(usage?.inputTokens))
    const addOut = Math.floor(nonNeg(usage?.outputTokens))
    const addCr = Math.floor(nonNeg(usage?.cacheReadTokens))
    const addCw = Math.floor(nonNeg(usage?.cacheWriteTokens))
    const addReas = Math.floor(nonNeg(usage?.reasoningTokens))
    const addUsd = priced && typeof spendUsd === 'number' && Number.isFinite(spendUsd) && spendUsd >= 0 ? spendUsd : 0
    const addUnpriced = priced ? 0 : 1

    for (const target of [rec.total, bucket]) {
      target.requests += 1
      target.inputTokens += addIn
      target.outputTokens += addOut
      target.cacheReadTokens += addCr
      target.cacheWriteTokens += addCw
      target.reasoningTokens += addReas
      target.spendUsd = roundUsd(target.spendUsd + addUsd)
      target.unpricedRequests += addUnpriced
    }

    this.pruneOldDays(rec, timestamp)
    this.scheduleFlush()
  }

  /**
   * Set or clear a user budget / prepaid credit balance for an account.
   * For `'prepaid'`, snapshots `baselineSpendUsd = currentTotalSpendUsd` so the
   * entered amount represents the user's CURRENT remaining prepaid balance (e.g. $200).
   */
  setBudget(cacheKey, spec, now = Date.now()) {
    if (!cacheKey || typeof cacheKey !== 'string') throw new Error('cacheKey is required')
    if (spec === null || spec === undefined) {
      const existing = this.accounts.get(cacheKey)
      if (existing) {
        existing.budget = null
        this.scheduleFlush()
      }
      return null
    }
    const normalized = normalizeBudgetSpec(spec)
    const rec = this.ensureAccount(cacheKey, now)
    const budget = {
      amountUsd: normalized.amountUsd,
      period: normalized.period,
      baselineSpendUsd: normalized.period === 'prepaid'
        ? (typeof spec === 'object' && spec.baselineSpendUsd !== undefined
            ? normalized.baselineSpendUsd
            : rec.total.spendUsd)
        : 0,
      updatedAt: now,
    }
    rec.budget = budget
    this.scheduleFlush()
    return { ...budget }
  }

  /**
   * Resolve effective budget for an account: runtime user-set budget takes priority,
   * falling back to static config (`target.budget` or `target.budgetUsd`).
   */
  getBudget(cacheKey, targetConfig = null) {
    const stored = this.accounts.get(cacheKey)?.budget ?? null
    if (stored) return { ...stored, source: 'user' }
    if (targetConfig && typeof targetConfig === 'object') {
      const raw = targetConfig.budget ?? (targetConfig.budgetUsd !== undefined ? { amountUsd: targetConfig.budgetUsd, period: targetConfig.budgetPeriod || 'prepaid' } : null)
      if (raw !== null && raw !== undefined) {
        try {
          return { ...normalizeBudgetSpec(raw), source: 'config' }
        } catch {
          return null
        }
      }
    }
    return null
  }

  getStats(cacheKey, now = Date.now()) {
    const rec = this.accounts.get(cacheKey)
    if (!rec) {
      return {
        hasActivity: false,
        since: null,
        requests: 0,
        totalTokens: 0,
        reasoningTokens: 0,
        totalUsd: 0,
        todayUsd: 0,
        weekUsd: 0,
        monthUsd: 0,
        unpricedRequests: 0,
      }
    }
    const todayKey = utcDayKey(now)
    const weekCutoff = utcDayKey(now - 6 * 86_400_000)
    const curMonth = monthPrefix(now)
    let todayUsd = 0
    let weekUsd = 0
    let monthUsd = 0

    for (const [day, b] of Object.entries(rec.daily)) {
      if (day === todayKey) todayUsd = roundUsd(todayUsd + b.spendUsd)
      if (day >= weekCutoff && day <= todayKey) weekUsd = roundUsd(weekUsd + b.spendUsd)
      if (day.startsWith(curMonth)) monthUsd = roundUsd(monthUsd + b.spendUsd)
    }

    const totalTokens = rec.total.inputTokens
      + rec.total.outputTokens
      + rec.total.cacheReadTokens
      + rec.total.cacheWriteTokens
      + rec.total.reasoningTokens
    return {
      hasActivity: rec.total.requests > 0,
      since: rec.since,
      requests: rec.total.requests,
      totalTokens,
      reasoningTokens: rec.total.reasoningTokens,
      totalUsd: rec.total.spendUsd,
      todayUsd,
      weekUsd,
      monthUsd,
      unpricedRequests: rec.total.unpricedRequests,
    }
  }

  hasAccountData(cacheKey) {
    const rec = this.accounts.get(cacheKey)
    return Boolean(rec && (rec.total.requests > 0 || rec.budget !== null))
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
      accounts: Object.fromEntries(this.accounts.entries()),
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
