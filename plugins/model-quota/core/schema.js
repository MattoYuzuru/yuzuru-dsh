/**
 * Normalized multi-provider quota schema and pure formatting/ranking utilities.
 *
 * Zero Host or Node-only imports so both Host tests and pure normalizers can
 * share exact semantics.
 */

export const WINDOW_ORDER = {
  fiveHour: 0,
  session: 1,
  daily: 2,
  weekly: 3,
  monthly: 4,
  other: 5,
}

/** Finite non-negative number, or null. */
export function nonNegNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Strictly parse a finite number from a numeric value or non-empty numeric string.
 * Unlike `Number(value)`, rejects `null`, `undefined`, `""`, whitespace, booleans, and objects.
 */
export function parseFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** Strictly parse a finite non-negative number from a number or non-empty numeric string. */
export function parseNonNegNumber(value) {
  const n = parseFiniteNumber(value)
  return n !== null && n >= 0 ? n : null
}

/** Clamp a percentage into [0, 100], rounded to 0.1%. */
export function roundPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const clamped = Math.max(0, Math.min(100, value))
  return Math.round(clamped * 10) / 10
}

/** Parse ISO-8601 string or epoch seconds/ms into epoch milliseconds, rejecting epoch-0 placeholders. */
export function parseResetTimestamp(value) {
  if (value === null || value === undefined || value === '') return null
  let ms = null
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return null
    // Epoch seconds (10 digits) vs milliseconds (13 digits).
    ms = value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  } else if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return parseResetTimestamp(Number(trimmed))
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed)) ms = parsed
  }
  // Ignore Unix epoch (1970) placeholders returned by some providers for untouched buckets.
  if (ms === null || ms < 946_684_800_000) return null
  return ms
}

/** Classify a window duration (in seconds) into a canonical window kind. */
export function classifyDurationSeconds(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return 'other'
  const hours = seconds / 3600
  if (hours >= 4.5 && hours <= 5.5) return 'fiveHour'
  if (hours >= 23 && hours <= 25) return 'daily'
  if (hours >= 160 && hours <= 176) return 'weekly'
  if (hours >= 670 && hours <= 760) return 'monthly'
  return 'other'
}

/** Semantic health tone for a remaining percentage. */
export function toneOfRemainingPercent(remaining) {
  if (remaining === null || remaining === undefined || !Number.isFinite(remaining)) return 'neutral'
  if (remaining < 10) return 'critical'
  if (remaining < 30) return 'warn'
  return 'ok'
}

/** Sort windows canonically: 5-hour/session first, then daily, weekly, monthly, other. */
export function sortWindows(windows) {
  return [...windows].sort((a, b) => {
    const ra = WINDOW_ORDER[a.window] ?? 5
    const rb = WINDOW_ORDER[b.window] ?? 5
    if (ra !== rb) return ra - rb
    return String(a.id ?? '').localeCompare(String(b.id ?? ''))
  })
}

/** Format a numeric currency amount concisely (e.g. "$12.86", "¥42.50"). */
export function formatCurrency(amount, currency = 'USD') {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null
  const code = String(currency || 'USD').toUpperCase()
  const symbol = code === 'USD' ? '$' : code === 'CNY' || code === 'RMB' ? '¥' : code === 'EUR' ? '€' : `${code} `
  const abs = Math.abs(amount)
  const sign = amount < 0 ? '-' : ''
  const digits = abs > 0 && abs < 0.1 ? 4 : 2
  return `${sign}${symbol}${abs.toFixed(digits)}`
}

/** Format plan tier names nicely (e.g. "prolite" -> "Pro Lite", "pro" -> "Pro"). */
export function formatPlanLabel(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const lower = trimmed.toLowerCase()
  const known = {
    prolite: 'Pro Lite',
    pro_lite: 'Pro Lite',
    'pro-lite': 'Pro Lite',
    plus: 'Plus',
    pro: 'Pro',
    max: 'Max',
    max_5x: 'Max 5×',
    max_20x: 'Max 20×',
    team: 'Team',
    enterprise: 'Enterprise',
    free: 'Free',
    lite: 'Lite',
    individual: 'Individual',
    business: 'Business',
  }
  if (known[lower]) return known[lower]
  return trimmed
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, ch => ch.toUpperCase())
}

/** Build one normalized QuotaWindow object. */
export function makeWindow({
  id,
  window = 'other',
  label = null,
  durationSeconds = null,
  unit = null,
  number = null,
  type = null,
  usedPercent = null,
  remainingPercent = null,
  used = null,
  cap = null,
  remaining = null,
  unitKind = null,
  nextResetTime = null,
  resetNote = null,
}) {
  const cleanCap = nonNegNumber(cap)
  const cleanUsed = nonNegNumber(used)
  const cleanRemInput = nonNegNumber(remaining)
  const cleanRem = cleanRemInput ?? (cleanCap !== null && cleanUsed !== null ? Math.max(0, cleanCap - cleanUsed) : null)

  let remPct = roundPercent(remainingPercent)
  let usedPct = roundPercent(usedPercent)
  if (remPct === null && usedPct !== null) remPct = roundPercent(100 - usedPct)
  if (usedPct === null && remPct !== null) usedPct = roundPercent(100 - remPct)
  if (remPct === null && cleanCap !== null && cleanCap > 0) {
    if (cleanUsed !== null) {
      usedPct = roundPercent((cleanUsed / cleanCap) * 100)
      remPct = roundPercent(100 - usedPct)
    } else if (cleanRem !== null) {
      remPct = roundPercent((cleanRem / cleanCap) * 100)
      usedPct = roundPercent(100 - remPct)
    }
  }

  return {
    id: String(id),
    window,
    label,
    durationSeconds: nonNegNumber(durationSeconds),
    unit: nonNegNumber(unit),
    number: nonNegNumber(number),
    type: typeof type === 'string' ? type : null,
    usedPercent: usedPct,
    remainingPercent: remPct,
    used: cleanUsed,
    cap: cleanCap,
    remaining: cleanRem,
    unitKind,
    nextResetTime: parseResetTimestamp(nextResetTime),
    resetNote,
  }
}

/**
 * Compute the compact summary badge metrics from a normalized snapshot.
 * Picks the bottleneck (lowest remainingPercent) across active windows so the
 * input-bar ring always warns about whichever limit is closest to exhaustion.
 */
export function buildSummary(kind, windows, balance) {
  if (kind === 'windows') {
    let bottleneck = null
    for (const w of windows) {
      if (w.remainingPercent === null) continue
      if (bottleneck === null || w.remainingPercent < bottleneck.remainingPercent) {
        bottleneck = w
      }
    }
    return {
      mode: bottleneck ? 'percent' : 'none',
      remainingPercent: bottleneck ? bottleneck.remainingPercent : null,
      primaryWindow: bottleneck ? bottleneck.window : null,
      balanceText: null,
      tone: bottleneck ? toneOfRemainingPercent(bottleneck.remainingPercent) : 'neutral',
    }
  }
  if (kind === 'balance' && balance) {
    if (balance.mode === 'spend') {
      const spent = typeof balance.spent === 'number' && Number.isFinite(balance.spent) ? balance.spent : null
      return {
        mode: 'balance',
        remainingPercent: null,
        primaryWindow: null,
        balanceText: balance.formatted ?? formatCurrency(spent, balance.currency),
        tone: 'neutral',
      }
    }
    const amount = typeof balance.total === 'number' && Number.isFinite(balance.total) ? balance.total : null
    const tone = amount === null ? 'neutral'
      : balance.available === false || amount <= 0 ? 'critical'
        : amount < 2 ? 'warn'
          : 'ok'
    return {
      mode: 'balance',
      remainingPercent: null,
      primaryWindow: null,
      balanceText: balance.formatted ?? formatCurrency(amount, balance.currency),
      tone,
    }
  }
  return {
    mode: 'none',
    remainingPercent: null,
    primaryWindow: null,
    balanceText: null,
    tone: 'neutral',
  }
}

/** Assemble a complete normalized snapshot envelope. */
export function makeSnapshot({
  providerId,
  adapter,
  providerName,
  kind = 'windows',
  plan = null,
  account = null,
  activeGroup = null,
  windows = [],
  secondaryGroups = [],
  balance = null,
  extras = [],
  origin = null,
}) {
  const sorted = sortWindows(windows)
  return {
    providerId,
    adapter,
    providerName,
    kind,
    plan: formatPlanLabel(plan),
    account: typeof account === 'string' && account.trim() !== '' ? account.trim() : null,
    activeGroup: typeof activeGroup === 'string' && activeGroup.trim() !== '' ? activeGroup.trim() : null,
    windows: sorted,
    secondaryGroups: Array.isArray(secondaryGroups) ? secondaryGroups : [],
    balance,
    extras: Array.isArray(extras) ? extras.filter(Boolean) : [],
    origin,
    summary: buildSummary(kind, sorted, balance),
    // Legacy compatibility fields for existing consumers/tests.
    level: plan ? String(plan) : null,
    limits: sorted,
  }
}
