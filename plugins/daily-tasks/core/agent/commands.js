/**
 * Human-facing slash commands (`/today` and `/todo`) registered on `ctx.commands`.
 * Executes locally with zero LLM tokens.
 */

import { isValidDateKey } from '../domain/date-key.js'
import { CLIPBOARD_FORMATS, EXPORT_FILTERS, STRIKE_STYLES } from '../export/clipboard-formatter.js'
import { getOptionalService } from '../shared/cordis-utils.js'

const HELP_TEXT = [
  'Daily Plan commands (/today or /todo):',
  '  /today                          — show today\'s tasks',
  '  /today 2026-11-15 | yesterday   — view any date',
  '  /today + Buy coffee #life @10:00 30m !high — quick-add task',
  '  /today done 1 2                 — mark #1, #2 done',
  '  /today open 1                   — reopen #1',
  '  /today copy [bullets|numbered|checkboxes|standup] [rich|markdown|unicode] [all|done|open]',
  '  /today rollover [copy|move] [date] — carry unfinished tasks from past day(s)',
  '  /today search <query>           — search across all stored history',
].join('\n')

function formatDayText(view) {
  const lines = [`Daily Plan — ${view.dateKey} (${view.counts.done}/${view.counts.total})`]
  if (view.items.length === 0) {
    lines.push('No tasks yet. Use `/today + <task>` to add one.')
  } else {
    for (const item of view.items) {
      const box = item.status === 'done' ? '[x]' : '[ ]'
      const title = item.status === 'done' ? `~~${item.title}~~` : item.title
      const extras = []
      if (item.schedule?.startTime) extras.push(`@${item.schedule.startTime}`)
      if (item.priority === 'high') extras.push('!high')
      if (item.tags.length > 0) extras.push(item.tags.map(t => `#${t}`).join(' '))
      const suffix = extras.length > 0 ? `  ${extras.join(' ')}` : ''
      lines.push(`${item.index}. ${box} ${title}${suffix}`)
    }
  }
  if (view.rolloverCandidate) {
    const rc = view.rolloverCandidate
    const dateSpan = Array.isArray(rc.fromDates) && rc.fromDates.length > 1
      ? `${rc.fromDates.length} day(s) (${rc.fromDates[0]}..${rc.fromDates[rc.fromDates.length - 1]})`
      : rc.fromDate
    lines.push('')
    lines.push(`Tip: ${rc.count} unfinished task(s) from ${dateSpan}. Run \`/today rollover\` to carry them over.`)
  }
  return lines.join('\n')
}

/**
 * Execute one `/today` or `/todo` command invocation.
 * @param {import('../service/checklist-service.js').ChecklistService} service
 * @param {import('../export/registry.js').ExportRegistry} exporter
 * @param {{ rawInput?: string, signal?: AbortSignal, agent?: { id?: string } }} invocation
 */
export async function executeTodayCommand(service, exporter, invocation = {}) {
  const raw = String(invocation.rawInput ?? '').trim()
  if (!raw) {
    return { kind: 'success', text: formatDayText(service.getDay()) }
  }

  const lower = raw.toLowerCase()
  if (lower === 'help' || lower === '?') {
    return { kind: 'success', text: HELP_TEXT }
  }

  // Date lookup: `/today 2026-11-10`, `/today yesterday`, `/today tomorrow`
  if (
    isValidDateKey(raw)
    || ['today', 'yesterday', 'tomorrow', 'сегодня', 'вчера', 'завтра'].includes(lower)
    || /^[+-]\d{1,4}d$/i.test(raw)
  ) {
    return { kind: 'success', text: formatDayText(service.getDay(raw)) }
  }

  // Quick-add: `/today + ...` or `/today add ...`
  const addMatch = /^(?:\+|add)\s+([\s\S]+)$/i.exec(raw)
  if (addMatch) {
    const res = await service.addFromText({
      text: addMatch[1],
      source: 'user',
      linkedSessionId: invocation.agent?.id ?? null,
    })
    const added = res.created.map(c => `#${c.index} ${c.title}`).join(', ')
    return { kind: 'success', text: `Added to ${res.day.dateKey}: ${added}` }
  }

  // Status transitions: `/today done ...` or `/today open ...`
  const statusMatch = /^(done|open)\s+(.+)$/i.exec(raw)
  if (statusMatch) {
    const nextStatus = statusMatch[1].toLowerCase()
    const rest = statusMatch[2].trim()
    const tokens = rest.split(/\s+/).filter(Boolean)
    const allNumeric = tokens.every(tok => /^#?\d+$/.test(tok))
    const targets = allNumeric ? tokens : [rest]
    const res = await service.setStatus({ targets, status: nextStatus })
    const count = res.changed.length
    return {
      kind: 'success',
      text: count > 0
        ? `Marked ${count} task(s) as ${nextStatus} on ${res.day.dateKey} (${res.day.counts.done}/${res.day.counts.total}).`
        : `Already ${nextStatus}.`,
    }
  }

  // Copy: `/today copy [format] [strikeStyle] [filter]`
  const copyMatch = /^copy(?:\s+(.*))?$/i.exec(raw)
  if (copyMatch) {
    const tokens = (copyMatch[1] ?? '').trim().split(/\s+/).filter(Boolean).map(s => s.toLowerCase())
    const opts = { copyToClipboard: true }
    for (const tok of tokens) {
      if (CLIPBOARD_FORMATS.includes(tok)) opts.format = tok
      else if (STRIKE_STYLES.includes(tok)) opts.strikeStyle = tok
      else if (EXPORT_FILTERS.includes(tok)) opts.filter = tok
      else if (isValidDateKey(tok) || ['today', 'yesterday', 'tomorrow'].includes(tok)) opts.date = tok
    }
    const res = await exporter.export(opts, invocation.signal)
    if ((res.itemCount ?? 0) === 0 || !res.clipboard?.copied) {
      return { kind: 'success', text: 'Nothing to copy for this filter.' }
    }
    return {
      kind: 'success',
      text: `Copied ${res.itemCount} task(s) (${res.format}/${res.strikeStyle}) to clipboard:\n\n${res.plain}`,
    }
  }

  // Rollover: `/today rollover [copy|move] [fromDate]`
  const rolloverMatch = /^rollover(?:\s+(.*))?$/i.exec(raw)
  if (rolloverMatch) {
    const tokens = (rolloverMatch[1] ?? '').trim().split(/\s+/).filter(Boolean)
    let mode = 'move'
    let fromDate
    for (const tok of tokens) {
      const low = tok.toLowerCase()
      if (low === 'copy' || low === 'move') mode = low
      else fromDate = tok
    }
    const res = await service.rollover({ fromDate, mode })
    if (res.rolledOver.length === 0) {
      return { kind: 'success', text: 'No unfinished tasks to roll over.' }
    }
    const span = Array.isArray(res.fromDates) && res.fromDates.length > 1
      ? res.fromDates.join(', ')
      : res.fromDate
    return {
      kind: 'success',
      text: `Rolled over ${res.rolledOver.length} task(s) (${res.mode}) from ${span} to ${res.toDate}.`,
    }
  }

  // Cross-history search: `/today search <query>`
  const searchMatch = /^search\s+(.+)$/i.exec(raw)
  if (searchMatch) {
    const res = service.searchTasks({ query: searchMatch[1], limit: 20 })
    if (res.items.length === 0) {
      return { kind: 'success', text: `No tasks matching "${res.query}" in history.` }
    }
    const lines = [`Found ${res.total} task(s) matching "${res.query}":`]
    for (const hit of res.items) {
      const box = hit.item.status === 'done' ? '[x]' : '[ ]'
      lines.push(`- ${hit.dateKey} #${hit.index} ${box} ${hit.item.title}`)
    }
    return { kind: 'success', text: lines.join('\n') }
  }

  return { kind: 'error', text: `Unrecognized subcommand. ${HELP_TEXT}` }
}

/**
 * Register `/today` and `/todo` slash commands when `ctx.commands` is present.
 * @param {object} ctx
 * @param {import('../service/checklist-service.js').ChecklistService} service
 * @param {import('../export/registry.js').ExportRegistry} exporter
 * @returns {() => void}
 */
export function registerSlashCommands(ctx, service, exporter) {
  const commands = getOptionalService(ctx, 'commands')
  if (!commands || typeof commands.register !== 'function') return () => {}

  const disposers = []
  const specs = [
    {
      definitionId: '@local/dsh-daily-tasks:today',
      name: 'today',
      description: 'View, add, check off, search, or copy your persistent daily tasks',
      input: { hint: '[+ task | done 1 | copy numbered | rollover | search text | YYYY-MM-DD]' },
    },
    {
      definitionId: '@local/dsh-daily-tasks:todo',
      name: 'todo',
      description: 'Alias for /today — manage your persistent daily checklist',
      input: { hint: '[+ task | done 1 | copy numbered | rollover | search text | YYYY-MM-DD]' },
    },
  ]

  for (const spec of specs) {
    try {
      disposers.push(commands.register({
        ...spec,
        async handler(invocation) {
          try {
            return await executeTodayCommand(service, exporter, invocation)
          } catch (error) {
            return { kind: 'error', text: error?.message || String(error) }
          }
        },
      }))
    } catch {
      // If another plugin already owns an alias (e.g. /todo), keep the rest alive.
    }
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose?.() } catch {}
    }
  }
}
