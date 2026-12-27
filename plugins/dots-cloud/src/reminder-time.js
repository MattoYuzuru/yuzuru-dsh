// Wall-clock rules retain the original IANA zone across host timezone changes.
// A daily reminder uses the first occurrence of an overlap and skips a missing
// local time. An explicitly dated missing local time is never guessed.
const minute = 60_000
const day = 86400_000
const formatters = new Map()

function formatter(zone) {
  if (typeof zone !== 'string' || zone.length > 80 || !/^(?:UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(zone)) {
    throw new RangeError('timezone')
  }
  if (!formatters.has(zone)) {
    const format = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
    formatters.set(zone, format)
  }
  return formatters.get(zone)
}

function civil(zone, ms) {
  const values = Object.fromEntries(formatter(zone).formatToParts(ms).map(p => [p.type, Number(p.value)]))
  return Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute)
}

export function wallLabel(zone, ms) {
  const iso = new Date(civil(zone, ms)).toISOString()
  return iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.' + iso.slice(0, 4) + ' · ' + iso.slice(11, 16)
}

function resolve(zone, wall) {
  const offsets = new Set([wall - day, wall, wall + day].map(time => civil(zone, time) - time))
  const candidates = [...offsets].map(offset => wall - offset).filter(time => civil(zone, time) === wall)
  return candidates.length ? Math.min(...candidates) : null
}

export function nextDaily(zone, minutes, now) {
  const start = Math.floor(civil(zone, now) / day) * day
  for (let d = 0; d < 4; d++) {
    const due = resolve(zone, start + d * day + minutes * minute)
    if (due && due > now) return due
  }
  throw new RangeError('timezone')
}

export function parseReminder(input, zone, now) {
  const when = /^(?:через\s+)?([1-9]\d{0,4})\s*(минут(?:у|ы)?|мин|м|m|час(?:а|ов)?|ч|h|день|дня|дней|д|d)\s+(.+)$/iu.exec(input)
  if (when) {
    const delay = Number(when[1]) * (/^[чh]/iu.test(when[2]) ? 60 * minute : /^[дd]/iu.test(when[2]) ? day : minute)
    if (delay > 365 * day) return null
    return { kind: 'once', text: when[3].trim(), due: now + delay, delay, zone }
  }
  const exact = /^(?:(сегодня|завтра|ежедневно|каждый день|daily|\d{4}-\d\d-\d\d)\s+)?(?:в\s+)?([01]?\d|2[0-3]):([0-5]\d)\s+(.+)$/iu.exec(input)
  if (!exact) return null
  const date = exact[1]?.toLowerCase()
  const at = Number(exact[2]) * 60 + Number(exact[3])
  const text = exact[4].trim()
  if (date && ['ежедневно', 'каждый день', 'daily'].includes(date)) {
    return { kind: 'daily', at, text, due: nextDaily(zone, at, now), zone }
  }
  let midnight = Math.floor(civil(zone, now) / day) * day
  if (date === 'завтра') midnight += day
  if (date?.includes('-')) {
    midnight = Date.parse(date + 'T00:00:00Z')
    if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return null
  }
  let due = resolve(zone, midnight + at * minute)
  if (!date && due && due <= now) due = resolve(zone, midnight + day + at * minute)
  return due && due > now && due - now <= 366 * day ? { kind: 'once', due, text, zone } : null
}
