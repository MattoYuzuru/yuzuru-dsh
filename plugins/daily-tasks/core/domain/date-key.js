/**
 * Local-timezone calendar date key utilities (`YYYY-MM-DD`).
 *
 * Uses wall-clock local dates rather than UTC `toISOString().slice(0, 10)` so
 * tasks created after midnight in non-UTC timezones land on the user's real day.
 */

import { ValidationError } from './errors.js'

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MONTH_KEY_RE = /^(\d{4})-(\d{2})$/
const RELATIVE_DAY_RE = /^([+-]\d{1,4})d$/i

/**
 * Format a JS Date into local `YYYY-MM-DD`.
 * @param {Date} [now]
 * @returns {string}
 */
export function todayDateKey(now = new Date()) {
  const year = String(now.getFullYear()).padStart(4, '0')
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * Validate a strict calendar `YYYY-MM-DD` date key (rejecting impossible dates like Feb 30).
 * @param {unknown} value
 * @returns {string}
 */
export function assertDateKey(value) {
  if (typeof value !== 'string') {
    throw new ValidationError('Date key must be a YYYY-MM-DD string', { value })
  }
  const trimmed = value.trim()
  const match = DATE_KEY_RE.exec(trimmed)
  if (!match) {
    throw new ValidationError(`Invalid date format ${JSON.stringify(value)}; expected YYYY-MM-DD`, { value })
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new ValidationError(`Invalid calendar date ${JSON.stringify(trimmed)}`, { value: trimmed })
  }
  const probe = new Date(Date.UTC(year, month - 1, day, 12, 0, 0))
  if (
    probe.getUTCFullYear() !== year
    || probe.getUTCMonth() + 1 !== month
    || probe.getUTCDate() !== day
  ) {
    throw new ValidationError(`Non-existent calendar date ${JSON.stringify(trimmed)}`, { value: trimmed })
  }
  return trimmed
}

/**
 * Check whether a string is a valid calendar `YYYY-MM-DD`.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidDateKey(value) {
  try {
    assertDateKey(value)
    return true
  } catch {
    return false
  }
}

/**
 * Shift a date key by `deltaDays` using UTC noon arithmetic (DST-safe).
 * @param {string} dateKey
 * @param {number} deltaDays
 * @returns {string}
 */
export function shiftDateKey(dateKey, deltaDays) {
  const normalized = assertDateKey(dateKey)
  if (!Number.isInteger(deltaDays)) {
    throw new ValidationError('deltaDays must be an integer', { deltaDays })
  }
  const [year, month, day] = normalized.split('-').map(Number)
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0))
  return [
    String(dt.getUTCFullYear()).padStart(4, '0'),
    String(dt.getUTCMonth() + 1).padStart(2, '0'),
    String(dt.getUTCDate()).padStart(2, '0'),
  ].join('-')
}

/**
 * Resolve friendly date aliases (`today`, `yesterday`, `tomorrow`, Russian aliases, `+2d`, `-30d`)
 * or strict `YYYY-MM-DD` into a canonical `DateKey`.
 * @param {string | undefined | null} input
 * @param {Date} [now]
 * @returns {string}
 */
export function resolveDateInput(input, now = new Date()) {
  const base = todayDateKey(now)
  if (input === undefined || input === null || String(input).trim() === '') {
    return base
  }
  const raw = String(input).trim().toLowerCase()
  if (raw === 'today' || raw === 'сегодня') return base
  if (raw === 'yesterday' || raw === 'вчера') return shiftDateKey(base, -1)
  if (raw === 'tomorrow' || raw === 'завтра') return shiftDateKey(base, 1)
  const rel = RELATIVE_DAY_RE.exec(raw)
  if (rel) {
    return shiftDateKey(base, Number.parseInt(rel[1], 10))
  }
  return assertDateKey(String(input).trim())
}

/**
 * Compute inclusive `{ from, to }` bounds for a `YYYY-MM` month key.
 * @param {string} monthKey
 * @returns {{ from: string, to: string, monthKey: string, daysInMonth: number }}
 */
export function monthBounds(monthKey) {
  if (typeof monthKey !== 'string') {
    throw new ValidationError('Month key must be a YYYY-MM string', { monthKey })
  }
  const trimmed = monthKey.trim()
  const match = MONTH_KEY_RE.exec(trimmed)
  if (!match) {
    throw new ValidationError(`Invalid month format ${JSON.stringify(monthKey)}; expected YYYY-MM`, { monthKey })
  }
  const year = Number(match[1])
  const month = Number(match[2])
  if (month < 1 || month > 12) {
    throw new ValidationError(`Invalid calendar month ${JSON.stringify(trimmed)}`, { monthKey: trimmed })
  }
  const lastDay = new Date(Date.UTC(year, month, 0, 12, 0, 0)).getUTCDate()
  return {
    monthKey: trimmed,
    daysInMonth: lastDay,
    from: `${trimmed}-01`,
    to: `${trimmed}-${String(lastDay).padStart(2, '0')}`,
  }
}

/**
 * Compare two `YYYY-MM-DD` strings chronologically.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareDateKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Difference in whole calendar days: `b - a`.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function diffDays(a, b) {
  const [ay, am, ad] = assertDateKey(a).split('-').map(Number)
  const [by, bm, bd] = assertDateKey(b).split('-').map(Number)
  const t1 = Date.UTC(ay, am - 1, ad, 12, 0, 0)
  const t2 = Date.UTC(by, bm - 1, bd, 12, 0, 0)
  return Math.round((t2 - t1) / 86_400_000)
}
