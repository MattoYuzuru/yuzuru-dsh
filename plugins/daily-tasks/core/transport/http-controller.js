/**
 * Owner-only Host HTTP controller over `ctx.connection.fetch.register`.
 *
 * Uses exact `/api/daily-tasks*` paths and only `GET` / `POST` methods, matching
 * DeepSeek Harness `ConnectionFetchRoute` rules. DSH rejects non-owner peers
 * with 403 before calling any exact Fetch handler.
 */

import { DailyTasksError, ValidationError } from '../domain/errors.js'
import { getOptionalService } from '../shared/cordis-utils.js'

export const API_ROUTES = Object.freeze({
  TASKS: '/api/daily-tasks',
  DAYS: '/api/daily-tasks/days',
  SEARCH: '/api/daily-tasks/search',
  ROLLOVER: '/api/daily-tasks/rollover',
  EXPORT: '/api/daily-tasks/export',
  SETTINGS: '/api/daily-tasks/settings',
})

const NO_STORE_HEADERS = { 'cache-control': 'no-store' }

function jsonOk(payload, status = 200) {
  return Response.json({ ok: true, ...payload }, { status, headers: NO_STORE_HEADERS })
}

function jsonError(error) {
  if (error instanceof DailyTasksError) {
    return Response.json(
      { ok: false, error: error.toJSON() },
      { status: error.status, headers: NO_STORE_HEADERS },
    )
  }
  return Response.json(
    {
      ok: false,
      error: {
        code: 'daily_tasks/internal',
        message: error instanceof Error ? error.message : String(error),
        details: {},
      },
    },
    { status: 500, headers: NO_STORE_HEADERS },
  )
}

async function readJsonBody(request) {
  const raw = await request.text()
  if (!raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ValidationError('Request body must be a JSON object')
    }
    return parsed
  } catch (error) {
    if (error instanceof ValidationError) throw error
    throw new ValidationError('Request body must be valid JSON')
  }
}

function parseOptionalInt(raw) {
  if (raw === null || raw === undefined || raw === '') return undefined
  const num = Number.parseInt(raw, 10)
  return Number.isNaN(num) ? undefined : num
}

export class DailyTasksHttpController {
  /**
   * @param {import('../service/checklist-service.js').ChecklistService} service
   * @param {import('../export/registry.js').ExportRegistry} exporter
   */
  constructor(service, exporter) {
    this.service = service
    this.exporter = exporter
  }

  /**
   * Register all exact Fetch routes on `ctx.connection.fetch`.
   * @param {object} ctx
   * @returns {() => Promise<void>}
   */
  register(ctx) {
    const fetchRegistry = getOptionalService(ctx, 'connection')?.fetch
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') {
      return () => {}
    }

    const routes = [
      {
        path: API_ROUTES.TASKS,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: req => this.handleTasks(req),
      },
      {
        path: API_ROUTES.DAYS,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: req => this.handleDays(req),
      },
      {
        path: API_ROUTES.SEARCH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: req => this.handleSearch(req),
      },
      {
        path: API_ROUTES.ROLLOVER,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: req => this.handleRollover(req),
      },
      {
        path: API_ROUTES.EXPORT,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: req => this.handleExport(req),
      },
      {
        path: API_ROUTES.SETTINGS,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: req => this.handleSettings(req),
      },
    ]

    const disposers = routes.map(route => fetchRegistry.register(route))
    return () => {
      const pending = []
      // Execute all route disposers synchronously on the current tick so hot-reloads
      // never collide on duplicate route registration.
      for (const d of [...disposers].reverse()) {
        try {
          const ret = d?.()
          if (ret && typeof ret.then === 'function') pending.push(ret)
        } catch {}
      }
      if (pending.length > 0) {
        return Promise.allSettled(pending).then(() => {})
      }
      return undefined
    }
  }

  async handleTasks(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal')
      if (request.method === 'GET') {
        const from = url.searchParams.get('from')
        const to = url.searchParams.get('to')
        if (from || to) {
          const range = this.service.listRange({
            from: from ?? to,
            to: to ?? from,
            status: url.searchParams.get('status') ?? 'all',
            tag: url.searchParams.get('tag') ?? undefined,
            workspace: url.searchParams.get('workspace') ?? undefined,
          })
          return jsonOk({ range, settings: this.service.getSettings() })
        }
        const day = this.service.getDay(url.searchParams.get('date') ?? undefined, {
          status: url.searchParams.get('status') ?? 'all',
          tag: url.searchParams.get('tag') ?? undefined,
          workspace: url.searchParams.get('workspace') ?? undefined,
        })
        return jsonOk({ day, settings: this.service.getSettings() })
      }

      const body = await readJsonBody(request)
      const action = body.action ?? 'add'

      switch (action) {
        case 'add': {
          const items = Array.isArray(body.items)
            ? body.items
            : body.item
              ? [body.item]
              : body.title
                ? [{
                  title: body.title,
                  notes: body.notes,
                  priority: body.priority,
                  tags: body.tags,
                  startTime: body.startTime,
                  durationMin: body.durationMin,
                  allDay: body.allDay,
                  workspace: body.workspace,
                }]
                : null
          if (!items) throw new ValidationError('Provide `items`, `item`, or `title` for add action')
          const result = await this.service.addTasks({
            date: body.date,
            items,
            expectedRevision: body.expectedRevision,
            source: body.source === 'agent' ? 'agent' : 'user',
            linkedSessionId: body.linkedSessionId ?? null,
            linkedWorkspace: body.linkedWorkspace ?? body.workspace ?? null,
            parseQuick: body.parseQuick === true,
          })
          return jsonOk(result, 201)
        }
        case 'addText': {
          const result = await this.service.addFromText({
            date: body.date,
            text: body.text,
            expectedRevision: body.expectedRevision,
            source: 'user',
            linkedSessionId: body.linkedSessionId ?? null,
            linkedWorkspace: body.linkedWorkspace ?? null,
          })
          return jsonOk(result, 201)
        }
        case 'toggle': {
          const result = await this.service.toggleTask({
            date: body.date,
            target: body.target ?? body.id,
            expectedRevision: body.expectedRevision,
          })
          return jsonOk(result)
        }
        case 'setStatus': {
          const targets = Array.isArray(body.targets)
            ? body.targets
            : (body.target !== undefined ? [body.target] : (body.id !== undefined ? [body.id] : []))
          const result = await this.service.setStatus({
            date: body.date,
            targets,
            status: body.status,
            expectedRevision: body.expectedRevision,
          })
          return jsonOk(result)
        }
        case 'edit': {
          const result = await this.service.editTask({
            date: body.date,
            target: body.target ?? body.id,
            patch: body.patch ?? {},
            expectedRevision: body.expectedRevision,
          })
          return jsonOk(result)
        }
        case 'delete': {
          const targets = Array.isArray(body.targets)
            ? body.targets
            : (body.target !== undefined ? [body.target] : (body.id !== undefined ? [body.id] : []))
          const result = await this.service.deleteTasks({
            date: body.date,
            targets,
            expectedRevision: body.expectedRevision,
          })
          return jsonOk(result)
        }
        case 'restore': {
          const result = await this.service.restoreTask({
            date: body.date,
            record: body.record,
            order: body.order ?? null,
          })
          return jsonOk(result)
        }
        case 'reorder': {
          const result = await this.service.reorderTasks({
            date: body.date,
            orderedTargets: body.orderedTargets ?? body.order ?? [],
            expectedRevision: body.expectedRevision,
          })
          return jsonOk(result)
        }
        case 'move':
        case 'copy': {
          const targets = Array.isArray(body.targets)
            ? body.targets
            : (body.target !== undefined ? [body.target] : (body.id !== undefined ? [body.id] : []))
          const result = await this.service.moveTasks({
            fromDate: body.fromDate ?? body.date,
            toDate: body.toDate ?? body.targetDate,
            targets,
            expectedRevision: body.expectedRevision,
            copyOnly: action === 'copy' || body.copyOnly === true,
          })
          return jsonOk(result)
        }
        default:
          throw new ValidationError(`Unsupported action ${JSON.stringify(action)}`)
      }
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleDays(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal')
      const result = this.service.listDays({
        month: url.searchParams.get('month') ?? undefined,
        from: url.searchParams.get('from') ?? undefined,
        to: url.searchParams.get('to') ?? undefined,
        order: url.searchParams.get('order') ?? 'desc',
        cursor: url.searchParams.get('cursor') ?? undefined,
        limit: parseOptionalInt(url.searchParams.get('limit')),
        includeEmpty: url.searchParams.get('includeEmpty') === '1',
      })
      const tags = this.service.listTags()
      return jsonOk({ ...result, tags })
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleSearch(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal')
      const result = this.service.searchTasks({
        query: url.searchParams.get('q') ?? url.searchParams.get('query') ?? '',
        from: url.searchParams.get('from') ?? undefined,
        to: url.searchParams.get('to') ?? undefined,
        status: url.searchParams.get('status') ?? 'all',
        tag: url.searchParams.get('tag') ?? undefined,
        workspace: url.searchParams.get('workspace') ?? undefined,
        limit: parseOptionalInt(url.searchParams.get('limit')),
        offset: parseOptionalInt(url.searchParams.get('offset')),
      })
      return jsonOk(result)
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleRollover(request) {
    try {
      const body = await readJsonBody(request)
      if (body.action === 'dismiss' || body.dismiss === true) {
        const result = await this.service.dismissRollover({
          date: body.toDate ?? body.date,
        })
        return jsonOk(result)
      }
      const result = await this.service.rollover({
        fromDate: body.fromDate,
        toDate: body.toDate ?? body.date,
        mode: body.mode ?? 'move',
        targets: body.targets,
      })
      return jsonOk(result)
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleExport(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal')
      let params
      if (request.method === 'GET') {
        params = {
          format: url.searchParams.get('format') ?? undefined,
          strikeStyle: url.searchParams.get('strikeStyle') ?? undefined,
          filter: url.searchParams.get('filter') ?? 'all',
          date: url.searchParams.get('date') ?? undefined,
          from: url.searchParams.get('from') ?? undefined,
          to: url.searchParams.get('to') ?? undefined,
          tag: url.searchParams.get('tag') ?? undefined,
          workspace: url.searchParams.get('workspace') ?? undefined,
          includeHeader: url.searchParams.has('includeHeader') ? url.searchParams.get('includeHeader') === '1' : undefined,
          includeTime: url.searchParams.get('includeTime') === '1',
          includeTags: url.searchParams.get('includeTags') === '1',
          icsMode: url.searchParams.get('icsMode') ?? undefined,
          autoSchedule: url.searchParams.get('autoSchedule') === '1',
          download: url.searchParams.get('download') === '1',
        }
      } else {
        params = await readJsonBody(request)
      }

      const result = await this.exporter.export(params, request.signal)

      if (params.download === true && typeof result.content === 'string') {
        const safeFilename = (result.filename || 'daily-tasks.txt').replace(/[^A-Za-z0-9._-]/g, '_')
        return new Response(result.content, {
          status: 200,
          headers: {
            'content-type': result.mimeType || 'text/plain; charset=utf-8',
            'content-disposition': `attachment; filename="${safeFilename}"`,
            'cache-control': 'no-store',
          },
        })
      }

      return jsonOk({ export: result })
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleSettings(request) {
    try {
      if (request.method === 'GET') {
        return jsonOk({ settings: this.service.getSettings() })
      }
      const body = await readJsonBody(request)
      const patch = body.settings && typeof body.settings === 'object' ? body.settings : body
      const settings = await this.service.updateSettings(patch)
      return jsonOk({ settings })
    } catch (error) {
      return jsonError(error)
    }
  }
}
