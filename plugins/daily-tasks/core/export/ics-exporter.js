/**
 * RFC 5545 iCalendar (`.ics`) exporter tested for compatibility with
 * Yandex Calendar, Google Calendar, Microsoft Outlook, and Apple Calendar.
 *
 * Includes explicit IANA `X-WR-TIMEZONE`, `VTIMEZONE` (before `VEVENT`/`VTODO`
 * for non-UTC timezones, or `Z` UTC timestamps for `UTC`), `TZID`-qualified
 * timed events, and 24:00 midnight clamping on `autoSchedule`.
 */

import { shiftDateKey } from '../domain/date-key.js'
import { ValidationError } from '../domain/errors.js'

const CRLF = '\r\n'
const MINUTES_PER_DAY = 1440

/**
 * Escape text according to RFC 5545 Section 3.3.11.
 * @param {string} value
 * @returns {string}
 */
export function escapeIcsText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
}

/**
 * Fold an iCalendar content line at <= 75 UTF-8 octets per RFC 5545 Section 3.1.
 * @param {string} line
 * @returns {string}
 */
export function foldIcsLine(line) {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line
  const parts = []
  let current = ''
  let maxOctets = 75
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (Buffer.byteLength(current, 'utf8') + chBytes > maxOctets) {
      parts.push(current)
      current = ch
      maxOctets = 74 // subsequent lines start with a single leading space
    } else {
      current += ch
    }
  }
  if (current) parts.push(current)
  return parts.join(`${CRLF} `)
}

function resolveTimeZone(explicitTz) {
  const candidate = typeof explicitTz === 'string' && explicitTz.trim()
    ? explicitTz.trim()
    : (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate })
    return candidate
  } catch {
    return 'UTC'
  }
}

/**
 * Compute the UTC offset in whole minutes for `timeZone` at noon UTC on `dateKey`,
 * using locale-independent `Intl.DateTimeFormat.formatToParts()` (immune to
 * `shortOffset` string variations and Unicode minus signs).
 * @param {string} dateKey
 * @param {string} timeZone
 * @returns {number}
 */
export function computeUtcOffsetMinutes(dateKey, timeZone) {
  if (!timeZone || timeZone === 'UTC' || timeZone === 'Etc/UTC') return 0
  const [y, m, d] = dateKey.split('-').map(Number)
  const probeUtc = new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(probeUtc)
  const byType = {}
  for (const p of parts) {
    if (p.type !== 'literal') byType[p.type] = Number(p.value)
  }
  const zonedAsUtcMs = Date.UTC(
    byType.year,
    byType.month - 1,
    byType.day,
    byType.hour === 24 ? 0 : byType.hour,
    byType.minute,
    byType.second,
  )
  return Math.round((zonedAsUtcMs - probeUtc.getTime()) / 60_000)
}

function formatIcsOffset(offsetMinutes) {
  const sign = offsetMinutes < 0 ? '-' : '+'
  const abs = Math.abs(offsetMinutes)
  const hh = String(Math.floor(abs / 60)).padStart(2, '0')
  const mm = String(abs % 60).padStart(2, '0')
  return `${sign}${hh}${mm}`
}

function buildVTimezoneLines(timeZone, referenceDateKey) {
  const offset = formatIcsOffset(computeUtcOffsetMinutes(referenceDateKey, timeZone))
  return [
    'BEGIN:VTIMEZONE',
    `TZID:${timeZone}`,
    `X-LIC-LOCATION:${timeZone}`,
    'BEGIN:STANDARD',
    'DTSTART:19700101T000000',
    `TZOFFSETFROM:${offset}`,
    `TZOFFSETTO:${offset}`,
    'END:STANDARD',
    'END:VTIMEZONE',
  ]
}

function formatUtcStamp(date = new Date()) {
  const iso = date.toISOString().replace(/[-:]/g, '')
  return `${iso.slice(0, 15)}Z`
}

function compactDate(dateKey) {
  return dateKey.replace(/-/g, '')
}

function parseMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

function formatLocalDateTime(dateKey, totalMinutes) {
  const extraDays = Math.floor(totalMinutes / MINUTES_PER_DAY)
  const minutesOfDay = ((totalMinutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY
  const actualDate = extraDays === 0 ? dateKey : shiftDateKey(dateKey, extraDays)
  const hh = String(Math.floor(minutesOfDay / 60)).padStart(2, '0')
  const mm = String(minutesOfDay % 60).padStart(2, '0')
  return `${compactDate(actualDate)}T${hh}${mm}00`
}

function formatTimedProp(propName, dateKey, totalMinutes, timeZone) {
  const stamp = formatLocalDateTime(dateKey, totalMinutes)
  if (!timeZone || timeZone === 'UTC' || timeZone === 'Etc/UTC') {
    return `${propName}:${stamp}Z`
  }
  return `${propName};TZID=${timeZone}:${stamp}`
}

function buildDescription(item) {
  const parts = []
  if (item.notes) parts.push(item.notes)
  if (item.linkedWorkspace) parts.push(`Workspace: ${item.linkedWorkspace}`)
  if (Array.isArray(item.tags) && item.tags.length > 0) {
    parts.push(`Tags: ${item.tags.map(t => `#${t}`).join(' ')}`)
  }
  parts.push(`Status: ${item.status}`)
  return parts.join('\n')
}

function icsPriority(priority) {
  if (priority === 'high') return 1
  if (priority === 'low') return 9
  return 5
}

function filterItems(items, filter) {
  if (filter === 'open') return items.filter(item => item.status === 'open')
  if (filter === 'done') return items.filter(item => item.status === 'done')
  return items
}

/**
 * Find the next non-overlapping slot of `durationMin` starting at or after `cursorMin`
 * that fits strictly within the same calendar day (`start + durationMin <= 1440`).
 * Returns `null` without mutating `occupied` if no slot fits before midnight (24:00).
 */
function allocateFreeSlot(occupied, cursorMin, durationMin) {
  let start = cursorMin
  const sorted = [...occupied].sort((a, b) => a[0] - b[0])
  for (const [busyStart, busyEnd] of sorted) {
    if (start + durationMin <= busyStart) break
    if (start < busyEnd) start = busyEnd
  }
  if (start + durationMin > MINUTES_PER_DAY) {
    return null
  }
  occupied.push([start, start + durationMin])
  return start
}

export class IcsCalendarExporter {
  /**
   * Generate an RFC 5545 `.ics` file for one or more days.
   * @param {Array<{ dateKey: string, items: Array<object> }>} days
   * @param {{ mode?: 'vevent' | 'vtodo', filter?: 'all' | 'open' | 'done', autoSchedule?: boolean, defaultSlotDurationMin?: number, defaultDayStartTime?: string, timeZone?: string, now?: Date, calendarName?: string }} [options]
   */
  export(days, options = {}) {
    const mode = options.mode ?? 'vevent'
    if (mode !== 'vevent' && mode !== 'vtodo') {
      throw new ValidationError(`Unsupported ICS mode ${JSON.stringify(mode)}; expected "vevent" or "vtodo"`)
    }
    const filter = options.filter ?? 'all'
    const autoSchedule = options.autoSchedule === true
    const defaultDuration = options.defaultSlotDurationMin ?? 45
    const defaultStartMin = parseMinutes(options.defaultDayStartTime ?? '10:00')
    const now = options.now ?? new Date()
    const stamp = formatUtcStamp(now)
    const calName = options.calendarName ?? 'DeepSeek Harness Daily Plan'
    const timeZone = resolveTimeZone(options.timeZone)
    const isUtc = timeZone === 'UTC' || timeZone === 'Etc/UTC'

    const headerLines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//DeepSeek Harness//Daily Plan 0.2.0//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      `X-WR-CALNAME:${escapeIcsText(calName)}`,
      `X-WR-TIMEZONE:${timeZone}`,
    ]

    const componentLines = []
    let count = 0
    let hasTimedItem = false
    let overflowAllDayCount = 0
    let firstTimedDateKey = null

    for (const day of days) {
      const items = filterItems(day.items ?? [], filter)
      if (items.length === 0) continue

      // Track explicitly timed slots so autoSchedule avoids collisions.
      const occupied = []
      for (const item of items) {
        if (item.schedule?.startTime) {
          const s = parseMinutes(item.schedule.startTime)
          const d = item.schedule.durationMin ?? defaultDuration
          occupied.push([s, s + d])
        }
      }
      let autoCursor = defaultStartMin

      for (const item of items) {
        count += 1
        const uid = `${item.id}@dsh-daily-tasks.local`
        const summaryText = item.status === 'done' && mode === 'vevent'
          ? `[✓] ${item.title}`
          : item.title
        const desc = buildDescription(item)
        const categories = Array.isArray(item.tags) && item.tags.length > 0
          ? item.tags.map(escapeIcsText).join(',')
          : null

        if (mode === 'vtodo') {
          componentLines.push('BEGIN:VTODO')
          componentLines.push(`UID:${uid}`)
          componentLines.push(`DTSTAMP:${stamp}`)
          componentLines.push(`SUMMARY:${escapeIcsText(summaryText)}`)
          componentLines.push(`PRIORITY:${icsPriority(item.priority)}`)
          componentLines.push(`STATUS:${item.status === 'done' ? 'COMPLETED' : 'NEEDS-ACTION'}`)
          if (item.status === 'done') {
            componentLines.push('PERCENT-COMPLETE:100')
            if (item.completedAt) {
              const completedDate = new Date(item.completedAt)
              if (!Number.isNaN(completedDate.getTime())) {
                componentLines.push(`COMPLETED:${formatUtcStamp(completedDate)}`)
              }
            }
          }
          if (item.schedule?.startTime) {
            const startMin = parseMinutes(item.schedule.startTime)
            hasTimedItem = true
            if (!firstTimedDateKey) firstTimedDateKey = day.dateKey
            componentLines.push(formatTimedProp('DUE', day.dateKey, startMin, timeZone))
          } else {
            componentLines.push(`DUE;VALUE=DATE:${compactDate(day.dateKey)}`)
          }
          if (desc) componentLines.push(`DESCRIPTION:${escapeIcsText(desc)}`)
          if (categories) componentLines.push(`CATEGORIES:${categories}`)
          componentLines.push('END:VTODO')
        } else {
          componentLines.push('BEGIN:VEVENT')
          componentLines.push(`UID:${uid}`)
          componentLines.push(`DTSTAMP:${stamp}`)
          componentLines.push(`SUMMARY:${escapeIcsText(summaryText)}`)
          componentLines.push(`PRIORITY:${icsPriority(item.priority)}`)
          componentLines.push('STATUS:CONFIRMED')
          if (item.schedule?.startTime) {
            const startMin = parseMinutes(item.schedule.startTime)
            const dur = item.schedule.durationMin ?? defaultDuration
            hasTimedItem = true
            if (!firstTimedDateKey) firstTimedDateKey = day.dateKey
            componentLines.push(formatTimedProp('DTSTART', day.dateKey, startMin, timeZone))
            componentLines.push(formatTimedProp('DTEND', day.dateKey, startMin + dur, timeZone))
          } else if (autoSchedule) {
            const dur = item.schedule?.durationMin ?? defaultDuration
            const startMin = allocateFreeSlot(occupied, autoCursor, dur)
            if (startMin !== null) {
              autoCursor = startMin + dur
              hasTimedItem = true
              if (!firstTimedDateKey) firstTimedDateKey = day.dateKey
              componentLines.push(formatTimedProp('DTSTART', day.dateKey, startMin, timeZone))
              componentLines.push(formatTimedProp('DTEND', day.dateKey, startMin + dur, timeZone))
            } else {
              // Clamp at 24:00: keep shorter subsequent tasks eligible by NOT advancing autoCursor,
              // and emit overflowing tasks safely as same-day all-day transparent events.
              overflowAllDayCount += 1
              const nextDate = shiftDateKey(day.dateKey, 1)
              componentLines.push(`DTSTART;VALUE=DATE:${compactDate(day.dateKey)}`)
              componentLines.push(`DTEND;VALUE=DATE:${compactDate(nextDate)}`)
              componentLines.push('TRANSP:TRANSPARENT')
            }
          } else {
            const nextDate = shiftDateKey(day.dateKey, 1)
            componentLines.push(`DTSTART;VALUE=DATE:${compactDate(day.dateKey)}`)
            componentLines.push(`DTEND;VALUE=DATE:${compactDate(nextDate)}`)
            componentLines.push('TRANSP:TRANSPARENT')
          }
          if (desc) componentLines.push(`DESCRIPTION:${escapeIcsText(desc)}`)
          if (categories) componentLines.push(`CATEGORIES:${categories}`)
          componentLines.push('END:VEVENT')
        }
      }
    }

    const lines = [
      ...headerLines,
      ...(hasTimedItem && !isUtc ? buildVTimezoneLines(timeZone, firstTimedDateKey) : []),
      ...componentLines,
      'END:VCALENDAR',
    ]

    const content = lines.map(foldIcsLine).join(CRLF) + CRLF
    const slug = days.length === 1
      ? days[0].dateKey
      : days.length > 1
        ? `${days[0].dateKey}_to_${days[days.length - 1].dateKey}`
        : 'tasks'

    return {
      format: 'ics',
      mode,
      timeZone,
      filename: `daily-tasks-${slug}.ics`,
      mimeType: 'text/calendar; charset=utf-8',
      content,
      itemCount: count,
      overflowAllDayCount,
    }
  }
}
