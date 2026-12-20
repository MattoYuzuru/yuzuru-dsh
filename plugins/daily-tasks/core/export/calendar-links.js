/**
 * Quick-add calendar URL builder for Google Calendar and Microsoft Outlook Web,
 * plus Yandex Calendar `.ics` import metadata.
 */

import { shiftDateKey } from '../domain/date-key.js'

function compactDate(dateKey) {
  return dateKey.replace(/-/g, '')
}

function parseMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

function formatDateTimeParts(dateKey, totalMinutes) {
  const extraDays = Math.floor(totalMinutes / 1440)
  const minutesOfDay = ((totalMinutes % 1440) + 1440) % 1440
  const actualDate = extraDays === 0 ? dateKey : shiftDateKey(dateKey, extraDays)
  const hh = String(Math.floor(minutesOfDay / 60)).padStart(2, '0')
  const mm = String(minutesOfDay % 60).padStart(2, '0')
  return {
    google: `${compactDate(actualDate)}T${hh}${mm}00`,
    outlook: `${actualDate}T${hh}:${mm}:00`,
  }
}

function buildDetails(item) {
  const parts = []
  if (item.notes) parts.push(item.notes)
  if (item.linkedWorkspace) parts.push(`Workspace: ${item.linkedWorkspace}`)
  if (Array.isArray(item.tags) && item.tags.length > 0) {
    parts.push(item.tags.map(t => `#${t}`).join(' '))
  }
  return parts.join('\n')
}

export class CalendarLinkBuilder {
  /**
   * Build Google Calendar and Outlook Web quick-add URLs for a single task.
   * @param {string} dateKey
   * @param {object} item
   * @param {{ defaultSlotDurationMin?: number, timeZone?: string }} [options]
   */
  forTask(dateKey, item, options = {}) {
    const defaultDuration = options.defaultSlotDurationMin ?? 45
    const timeZone = typeof options.timeZone === 'string' && options.timeZone.trim()
      ? options.timeZone.trim()
      : (Intl.DateTimeFormat().resolvedOptions().timeZone || null)
    const details = buildDetails(item)

    const googleParams = new URLSearchParams({
      action: 'TEMPLATE',
      text: item.title,
    })
    if (details) googleParams.set('details', details)

    const outlookParams = new URLSearchParams({
      path: '/calendar/action/compose',
      rru: 'addevent',
      subject: item.title,
    })
    if (details) outlookParams.set('body', details)

    if (item.schedule?.startTime) {
      const startMin = parseMinutes(item.schedule.startTime)
      const dur = item.schedule.durationMin ?? defaultDuration
      const start = formatDateTimeParts(dateKey, startMin)
      const end = formatDateTimeParts(dateKey, startMin + dur)

      googleParams.set('dates', `${start.google}/${end.google}`)
      if (timeZone) googleParams.set('ctz', timeZone)
      outlookParams.set('startdt', start.outlook)
      outlookParams.set('enddt', end.outlook)
    } else {
      const nextDate = shiftDateKey(dateKey, 1)
      googleParams.set('dates', `${compactDate(dateKey)}/${compactDate(nextDate)}`)
      outlookParams.set('startdt', `${dateKey}T00:00:00`)
      outlookParams.set('enddt', `${nextDate}T00:00:00`)
      outlookParams.set('allday', 'true')
    }

    return {
      taskId: item.id,
      dateKey,
      title: item.title,
      googleCalendarUrl: `https://calendar.google.com/calendar/render?${googleParams.toString()}`,
      outlookWebUrl: `https://outlook.live.com/calendar/0/deeplink/compose?${outlookParams.toString()}`,
      yandexImportNote: 'Yandex Calendar imports tasks via the generated .ics file (Settings → Import .ics).',
    }
  }

  /**
   * Build quick-add links for all matching tasks across one or more days.
   * @param {Array<{ dateKey: string, items: Array<object> }>} days
   * @param {{ filter?: 'all' | 'open' | 'done', defaultSlotDurationMin?: number }} [options]
   */
  forDays(days, options = {}) {
    const filter = options.filter ?? 'all'
    const links = []
    for (const day of days) {
      for (const item of day.items ?? []) {
        if (filter === 'open' && item.status !== 'open') continue
        if (filter === 'done' && item.status !== 'done') continue
        links.push(this.forTask(day.dateKey, item, options))
      }
    }
    return {
      format: 'calendar_links',
      itemCount: links.length,
      links,
    }
  }
}
