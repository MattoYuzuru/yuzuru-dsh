/**
 * Model-agnostic agent tools registered via `ctx.tools.register`.
 *
 * Consolidated into 3 flat, strict-schema tools (`daily_tasks_list`,
 * `daily_tasks_update`, `daily_tasks_export`) with compact high-signal text
 * rendering (`output.render`) to cut per-turn schema + tool-result tokens by
 * ~64–85% while keeping every operation crisp for both compact and frontier models.
 */

import { basename } from 'node:path'
import { ValidationError } from '../domain/errors.js'
import { getOptionalService } from '../shared/cordis-utils.js'

export const DAILY_TASK_TOOL_NAMES = Object.freeze([
  'daily_tasks_list',
  'daily_tasks_update',
  'daily_tasks_export',
])

const MAX_RENDER_NOTE_LEN = 160

function resolveWorkspaceLabel(ctx, exec) {
  try {
    const wd = getOptionalService(ctx, 'workingDirectory')
    if (wd) {
      const cwd = typeof wd.get === 'function'
        ? wd.get(exec?.agent?.id)
        : typeof wd.current === 'function'
          ? wd.current()
          : wd.path
      if (typeof cwd === 'string' && cwd.trim()) {
        return basename(cwd.trim()) || cwd.trim()
      }
    }
  } catch {
    // Workspace context is strictly optional.
  }
  return null
}

function formatTaskLine(item, indexLabel) {
  const box = item.status === 'done' ? '[x]' : '[ ]'
  const parts = [`${indexLabel} ${box} ${item.title}`]
  if (item.schedule?.startTime) {
    parts.push(item.schedule.durationMin
      ? `@${item.schedule.startTime}(${item.schedule.durationMin}m)`
      : `@${item.schedule.startTime}`)
  }
  if (item.priority === 'high') parts.push('!high')
  else if (item.priority === 'low') parts.push('!low')
  if (Array.isArray(item.tags) && item.tags.length > 0) {
    parts.push(item.tags.map(t => `#${t}`).join(' '))
  }
  if (item.linkedWorkspace) {
    parts.push(`[${item.linkedWorkspace}]`)
  }
  if (item.carriedToDate) {
    parts.push(`->${item.carriedToDate}`)
  }
  return parts.join(' ')
}

function formatNoteSnippet(notes) {
  const clean = String(notes ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return null
  return clean.length > MAX_RENDER_NOTE_LEN
    ? `${clean.slice(0, MAX_RENDER_NOTE_LEN - 1)}…`
    : clean
}

function formatDayBlock(day) {
  const counts = day.counts ?? { done: 0, total: day.items?.length ?? 0 }
  const lines = [`${day.dateKey} (${counts.done}/${counts.total} done, rev ${day.revision ?? 0})`]
  const items = Array.isArray(day.items) ? day.items : []
  if (items.length === 0) {
    lines.push('(no tasks)')
  } else {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      const idx = item.index ?? (i + 1)
      lines.push(formatTaskLine(item, `#${idx}`))
      const snippet = formatNoteSnippet(item.notes)
      if (snippet) lines.push(`  note: ${snippet}`)
    }
  }
  if (day.rolloverCandidate) {
    const rc = day.rolloverCandidate
    const span = Array.isArray(rc.fromDates) && rc.fromDates.length > 1
      ? `${rc.fromDates[0]}..${rc.fromDates[rc.fromDates.length - 1]}`
      : rc.fromDate
    lines.push(`Rollover available: ${rc.count} open task(s) from ${span}`)
  }
  return lines.join('\n')
}

function renderListOutput(_args, value) {
  if (!value || typeof value !== 'object') {
    return [{ type: 'text', text: String(value ?? '') }]
  }
  if (value.mode === 'search') {
    const items = Array.isArray(value.items) ? value.items : []
    const lines = [`Search "${value.query || ''}" (${value.total ?? items.length} match(es)):`]
    if (items.length === 0) {
      lines.push('(none)')
    } else {
      for (const hit of items) {
        lines.push(`- ${hit.dateKey} ${formatTaskLine(hit.item, `#${hit.index}`)}`)
        const snippet = formatNoteSnippet(hit.item?.notes)
        if (snippet) lines.push(`  note: ${snippet}`)
      }
    }
    return [{ type: 'text', text: lines.join('\n') }]
  }
  if (value.mode === 'days') {
    const days = Array.isArray(value.days) ? value.days : []
    const range = value.oldestDateKey
      ? ` (${value.oldestDateKey}..${value.newestDateKey || value.today})`
      : ''
    const lines = [`History: ${value.totalDays ?? days.length} day(s)${range}`]
    for (const d of days) {
      lines.push(`- ${d.dateKey}: ${d.done}/${d.total} done (${d.open} open)`)
    }
    if (Array.isArray(value.tags) && value.tags.length > 0) {
      lines.push(`Tags: ${value.tags.slice(0, 15).map(t => `#${t.tag}(${t.count})`).join(', ')}`)
    }
    return [{ type: 'text', text: lines.join('\n') }]
  }
  if (value.mode === 'range') {
    const days = Array.isArray(value.days) ? value.days : []
    if (days.length === 0) {
      return [{ type: 'text', text: `${value.from}..${value.to}: (no tasks)` }]
    }
    return [{ type: 'text', text: days.map(formatDayBlock).join('\n\n') }]
  }
  return [{ type: 'text', text: formatDayBlock(value) }]
}

function renderUpdateOutput(args, value) {
  if (!value || typeof value !== 'object') {
    return [{ type: 'text', text: String(value ?? '') }]
  }
  const action = value.action ?? args?.action
  switch (action) {
    case 'add': {
      const created = Array.isArray(value.created) ? value.created : []
      const c = value.day?.counts ?? { done: 0, total: created.length }
      const preview = created.map(t => `#${t.index} ${t.title}`).join('; ')
      return [{ type: 'text', text: `Added ${created.length} task(s) to ${value.day?.dateKey} (${c.done}/${c.total}): ${preview}` }]
    }
    case 'done':
    case 'open': {
      const changed = Array.isArray(value.changed) ? value.changed : []
      const unchanged = Array.isArray(value.unchanged) ? value.unchanged : []
      const c = value.day?.counts ?? { done: 0, total: 0 }
      const names = changed.map(t => t.title).join('; ')
      const msg = changed.length > 0
        ? `Marked ${changed.length} ${action} on ${value.day?.dateKey} (${c.done}/${c.total}): ${names}`
        : `No status change on ${value.day?.dateKey} (${unchanged.length} already ${action}; ${c.done}/${c.total}).`
      return [{ type: 'text', text: msg }]
    }
    case 'edit': {
      const item = value.item
      const c = value.day?.counts ?? { done: 0, total: 0 }
      return [{ type: 'text', text: `Updated on ${value.day?.dateKey} (${c.done}/${c.total}): ${item?.title ?? ''}` }]
    }
    case 'move':
    case 'copy': {
      const moved = Array.isArray(value.moved) ? value.moved : []
      const verb = action === 'copy' ? 'Copied' : 'Moved'
      const names = moved.map(t => t.title).join('; ')
      return [{ type: 'text', text: `${verb} ${moved.length} task(s) ${value.fromDate} -> ${value.toDate}: ${names}` }]
    }
    case 'reorder': {
      const items = Array.isArray(value.day?.items) ? value.day.items : []
      const orderStr = items.map(i => `#${i.index} ${i.title}`).join(' | ')
      return [{ type: 'text', text: `Reordered ${value.day?.dateKey} (${items.length}): ${orderStr}` }]
    }
    case 'delete': {
      const deleted = Array.isArray(value.deleted) ? value.deleted : []
      const c = value.day?.counts ?? { done: 0, total: 0 }
      const names = deleted.map(t => t.title).join('; ')
      return [{ type: 'text', text: `Deleted ${deleted.length} task(s) from ${value.day?.dateKey} (${c.done}/${c.total}): ${names}` }]
    }
    case 'rollover': {
      const rolled = Array.isArray(value.rolledOver) ? value.rolledOver : []
      if (rolled.length === 0) {
        return [{ type: 'text', text: `No unfinished tasks rolled over to ${value.toDate} (skipped duplicates: ${value.skippedDuplicates ?? 0}).` }]
      }
      const span = Array.isArray(value.fromDates) && value.fromDates.length > 1
        ? value.fromDates.join(', ')
        : (value.fromDate || 'past')
      const c = value.day?.counts ?? { done: 0, total: rolled.length }
      return [{
        type: 'text',
        text: `Rolled over ${rolled.length} task(s) (${value.mode}) from ${span} -> ${value.toDate} (${c.done}/${c.total}): ${rolled.map(t => t.title).join('; ')}`,
      }]
    }
    default:
      return [{ type: 'text', text: JSON.stringify(value) }]
  }
}

function renderExportOutput(args, value) {
  if (!value || typeof value !== 'object') {
    return [{ type: 'text', text: String(value ?? '') }]
  }
  const hasSideEffect = Boolean(args?.copyToClipboard || args?.saveToObsidian)
  if (hasSideEffect) {
    const lines = []
    if (args?.saveToObsidian && value.obsidianSave) {
      lines.push(`Saved Obsidian note (${value.obsidianSave.writeMode}, ${value.itemCount ?? 0} task(s)): ${value.obsidianSave.savedPath}`)
    }
    if (args?.copyToClipboard) {
      if (value.clipboard?.copied) {
        lines.push(`Copied ${value.itemCount ?? 0} task(s) to clipboard (${value.format}/${value.strikeStyle || value.clipboard.mode}).`)
      } else {
        lines.push(`Nothing copied (${value.clipboard?.reason || 'empty'}).`)
      }
    }
    if (lines.length > 0) return [{ type: 'text', text: lines.join('\n') }]
  }

  // When neither copying nor saving, return the full rendered content / calendar links.
  const body = typeof value.plain === 'string' && value.plain.length > 0
    ? value.plain
    : (typeof value.content === 'string' ? value.content : '')
  if (!body) {
    return [{ type: 'text', text: `(no tasks matching export filter; format=${value.format})` }]
  }
  return [{ type: 'text', text: body }]
}

function normalizeToolEditPatch(rawPatch) {
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) return {}
  const out = { ...rawPatch }
  if (out.startTime === '') out.startTime = null
  if (out.workspace === '') out.workspace = null
  if (out.durationMin === 0) out.durationMin = null
  return out
}

/**
 * Create the 3 consolidated, strict-schema `daily_tasks_*` tool definitions.
 * Registered directly on `ctx.tools.register` matching DSH `0.3.0-rc.1`
 * `JsonSchemaNode` validation (`dsh-tools/src/json-schema.ts`).
 *
 * @param {import('../service/checklist-service.js').ChecklistService} service
 * @param {import('../export/registry.js').ExportRegistry} exporter
 * @param {object} [ctx]
 */
export function createDailyTaskTools(service, exporter, ctx = {}) {
  const listTool = {
    name: 'daily_tasks_list',
    description: 'Read/search persistent user daily tasks (date, from/to range, month summary, or query).',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'today|yesterday|tomorrow|±Nd|YYYY-MM-DD' },
        from: { type: 'string' },
        to: { type: 'string' },
        month: { type: 'string', description: 'YYYY-MM summary' },
        daysSummaryOnly: { type: 'boolean' },
        query: { type: 'string' },
        status: { type: 'string', enum: ['all', 'open', 'done'] },
        tag: { type: 'string' },
        workspace: { type: 'string' },
        limit: { type: 'integer' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderListOutput,
    },
    presentCall: (args = {}) => ({
      card: 'generic',
      title: args.query
        ? `Search daily tasks: "${String(args.query).slice(0, 40)}"`
        : args.month
          ? `List daily tasks (${args.month})`
          : args.daysSummaryOnly
            ? 'List daily tasks history'
            : `Read daily tasks (${args.date || 'today'})`,
      kind: args.query ? 'search' : 'read',
      rawInput: args,
    }),
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      if (args.query && String(args.query).trim()) {
        return {
          mode: 'search',
          ...service.searchTasks({
            query: args.query,
            from: args.from,
            to: args.to,
            status: args.status,
            tag: args.tag,
            workspace: args.workspace,
            limit: args.limit,
          }),
        }
      }
      if (args.daysSummaryOnly === true || args.month) {
        return {
          mode: 'days',
          ...service.listDays({
            from: args.from,
            to: args.to,
            month: args.month,
            limit: args.limit,
          }),
          tags: service.listTags(),
        }
      }
      if (args.from || args.to) {
        const from = args.from ?? args.to
        const to = args.to ?? args.from
        return {
          mode: 'range',
          ...service.listRange({
            from,
            to,
            status: args.status,
            tag: args.tag,
            workspace: args.workspace,
          }),
        }
      }
      return {
        mode: 'day',
        ...service.getDay(args.date, {
          status: args.status,
          tag: args.tag,
          workspace: args.workspace,
        }),
      }
    },
  }

  const updateTool = {
    name: 'daily_tasks_update',
    description: 'Mutate daily tasks: add(items), done/open/delete(targets), edit(targets[0]+patch), move/copy(targets+targetDate), reorder(targets), rollover(fromDate?,rolloverMode?).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'done', 'open', 'edit', 'move', 'copy', 'reorder', 'delete', 'rollover'],
        },
        date: { type: 'string' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              notes: { type: 'string' },
              status: { type: 'string', enum: ['open', 'done'] },
              priority: { type: 'string', enum: ['low', 'normal', 'high'] },
              tags: { type: 'array', items: { type: 'string' } },
              startTime: { type: 'string' },
              durationMin: { type: 'integer' },
              workspace: { type: 'string' },
            },
            required: ['title'],
            additionalProperties: false,
          },
        },
        targets: {
          type: 'array',
          description: 'UUID, #N, or title substring',
          items: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
        },
        targetDate: { type: 'string' },
        fromDate: { type: 'string' },
        rolloverMode: { type: 'string', enum: ['move', 'copy'] },
        patch: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            notes: { type: 'string' },
            status: { type: 'string', enum: ['open', 'done'] },
            priority: { type: 'string', enum: ['low', 'normal', 'high'] },
            tags: { type: 'array', items: { type: 'string' } },
            startTime: { type: 'string' },
            durationMin: { type: 'integer' },
            workspace: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderUpdateOutput,
    },
    presentCall: (args = {}) => {
      const action = args.action || 'update'
      const count = action === 'add'
        ? (Array.isArray(args.items) ? args.items.length : 0)
        : (Array.isArray(args.targets) ? args.targets.length : 0)
      const title = action === 'add'
        ? `Add ${count} daily task${count === 1 ? '' : 's'} (${args.date || 'today'})`
        : action === 'done' || action === 'open'
          ? `Mark ${count} task${count === 1 ? '' : 's'} ${action}`
          : `Daily tasks: ${action}`
      return {
        card: 'generic',
        title,
        kind: action === 'delete' ? 'delete' : action === 'move' ? 'move' : 'edit',
        rawInput: args,
      }
    },
    isConcurrencySafe: () => false,
    async execute(args = {}, exec) {
      switch (args.action) {
        case 'add': {
          const workspace = resolveWorkspaceLabel(ctx, exec)
          const res = await service.addTasks({
            date: args.date,
            items: args.items,
            source: 'agent',
            linkedSessionId: exec?.agent?.id ?? null,
            linkedWorkspace: workspace,
          })
          return { action: 'add', ...res }
        }
        case 'done':
        case 'open': {
          const res = await service.setStatus({
            date: args.date,
            targets: args.targets ?? [],
            status: args.action,
          })
          return { action: args.action, ...res }
        }
        case 'edit': {
          const target = Array.isArray(args.targets) ? args.targets[0] : undefined
          if (target === undefined) {
            throw new ValidationError('Provide `targets: [<target>]` for edit action')
          }
          const res = await service.editTask({
            date: args.date,
            target,
            patch: normalizeToolEditPatch(args.patch),
          })
          return { action: 'edit', ...res }
        }
        case 'move':
        case 'copy': {
          if (args.targetDate === undefined || args.targetDate === null || String(args.targetDate).trim() === '') {
            throw new ValidationError(`\`targetDate\` is required for action "${args.action}"`)
          }
          const res = await service.moveTasks({
            fromDate: args.date,
            toDate: args.targetDate,
            targets: args.targets ?? [],
            copyOnly: args.action === 'copy',
          })
          return { action: args.action, ...res }
        }
        case 'reorder': {
          const res = await service.reorderTasks({
            date: args.date,
            orderedTargets: args.targets ?? [],
          })
          return { action: 'reorder', ...res }
        }
        case 'delete': {
          const res = await service.deleteTasks({
            date: args.date,
            targets: args.targets ?? [],
          })
          return { action: 'delete', ...res }
        }
        case 'rollover': {
          const res = await service.rollover({
            fromDate: args.fromDate,
            toDate: args.date,
            mode: args.rolloverMode ?? 'move',
            targets: args.targets,
          })
          return { action: 'rollover', ...res }
        }
        default:
          throw new ValidationError(`Unknown daily_tasks_update action: ${String(args.action)}`)
      }
    },
  }

  const exportTool = {
    name: 'daily_tasks_export',
    description: 'Export daily tasks to clipboard (copyToClipboard), Obsidian (saveToObsidian, default writeMode=append), .ics, or calendar_links.',
    parameters: {
      type: 'object',
      properties: {
        format: {
          type: 'string',
          enum: ['bullets', 'numbered', 'checkboxes', 'standup', 'markdown', 'obsidian', 'ics', 'calendar_links'],
        },
        strikeStyle: { type: 'string', enum: ['rich', 'markdown', 'unicode'] },
        filter: { type: 'string', enum: ['all', 'open', 'done'] },
        date: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        tag: { type: 'string' },
        workspace: { type: 'string' },
        includeHeader: { type: 'boolean' },
        includeTime: { type: 'boolean' },
        includeTags: { type: 'boolean' },
        copyToClipboard: { type: 'boolean' },
        saveToObsidian: { type: 'boolean' },
        writeMode: { type: 'string', enum: ['append', 'overwrite'] },
        icsMode: { type: 'string', enum: ['vevent', 'vtodo'] },
        autoSchedule: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderExportOutput,
    },
    presentCall: (args = {}) => ({
      card: 'generic',
      title: args.copyToClipboard
        ? `Copy daily tasks (${args.format || 'bullets'})`
        : args.saveToObsidian
          ? 'Save daily tasks to Obsidian'
          : `Export daily tasks (${args.format || 'bullets'})`,
      kind: 'read',
      rawInput: args,
    }),
    isConcurrencySafe: args => !(args?.copyToClipboard || args?.saveToObsidian),
    async execute(args = {}, exec) {
      return exporter.export(args, exec?.signal)
    },
  }

  return [listTool, updateTool, exportTool]
}

/**
 * Register all 3 daily task tools with `ctx.tools`.
 * @param {object} ctx
 * @param {import('../service/checklist-service.js').ChecklistService} service
 * @param {import('../export/registry.js').ExportRegistry} exporter
 * @returns {() => void}
 */
export function registerDailyTaskTools(ctx, service, exporter) {
  const toolsRegistry = getOptionalService(ctx, 'tools')
  if (!toolsRegistry || typeof toolsRegistry.register !== 'function') return () => {}
  const defs = createDailyTaskTools(service, exporter, ctx)
  const disposers = defs.map(def => toolsRegistry.register(def))
  return () => {
    for (const dispose of [...disposers].reverse()) {
      try { dispose?.() } catch {}
    }
  }
}
