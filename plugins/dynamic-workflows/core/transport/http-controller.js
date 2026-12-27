/**
 * Owner-only Host HTTP controller over `ctx.connection.fetch.register`.
 */

import { getOptionalService } from '../shared/cordis-utils.js'
import { WorkflowError, WorkflowValidationError } from '../shared/errors.js'

export const API_ROUTES = Object.freeze({
  STATE: '/api/dsh-workflows',
  RUN: '/api/dsh-workflows/run',
  STOP: '/api/dsh-workflows/stop',
  APPROVE: '/api/dsh-workflows/approve',
  SETTINGS: '/api/dsh-workflows/settings',
})

const NO_STORE_HEADERS = { 'cache-control': 'no-store' }

function jsonOk(payload, status = 200) {
  return Response.json({ ok: true, ...payload }, { status, headers: NO_STORE_HEADERS })
}

function jsonError(error) {
  if (error instanceof WorkflowError) {
    return Response.json({ ok: false, error: error.toJSON() }, { status: error.status, headers: NO_STORE_HEADERS })
  }
  return Response.json(
    {
      ok: false,
      error: {
        code: 'WORKFLOW_INTERNAL',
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
      throw new WorkflowValidationError('Request body must be a JSON object')
    }
    return parsed
  } catch (error) {
    if (error instanceof WorkflowValidationError) throw error
    throw new WorkflowValidationError('Request body must be valid JSON')
  }
}

export class WorkflowsHttpController {
  constructor(service) {
    this.service = service
  }

  register(ctx) {
    const fetchRegistry = getOptionalService(ctx, 'connection')?.fetch
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') {
      return () => {}
    }

    const routes = [
      { path: API_ROUTES.STATE, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleState(req) },
      { path: API_ROUTES.RUN, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handleRun(req) },
      { path: API_ROUTES.STOP, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handleStop(req) },
      { path: API_ROUTES.APPROVE, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handleApprove(req) },
      { path: API_ROUTES.SETTINGS, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleSettings(req) },
    ]

    const disposers = routes.map(r => fetchRegistry.register(r))
    return () => {
      const pending = []
      for (const d of [...disposers].reverse()) {
        try {
          const ret = d?.()
          if (ret && typeof ret.then === 'function') pending.push(ret)
        } catch {}
      }
      if (pending.length > 0) return Promise.allSettled(pending).then(() => {})
      return undefined
    }
  }

  async handleState(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal')
      const cwd = url.searchParams.get('cwd') || undefined
      const sessionId = url.searchParams.get('sessionId') || null
      const runs = this.service.listRuns({ sessionId, limit: 30 })
      const savedWorkflows = this.service.listSavedWorkflows(cwd)
      const settings = this.service.getSettings()
      return jsonOk({ runs, savedWorkflows, settings })
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleRun(request) {
    try {
      const body = await readJsonBody(request)
      const run = await this.service.runWorkflow({
        script: body.script,
        scriptPath: body.scriptPath,
        description: body.description || 'Workflow run',
        args: body.args,
        cwd: body.cwd,
        sessionId: body.sessionId ?? null,
        waitMsBeforeAsync: body.waitMsBeforeAsync ?? 250,
      }, request.signal)
      return jsonOk({ run }, 201)
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleStop(request) {
    try {
      const body = await readJsonBody(request)
      if (!body.runId) throw new WorkflowValidationError('`runId` is required')
      const run = await this.service.stopRun(body.runId, body.reason || 'Stopped from UI')
      return jsonOk({ run })
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleApprove(request) {
    try {
      const body = await readJsonBody(request)
      if (!body.sha256) throw new WorkflowValidationError('`sha256` is required')
      const result = this.service.approveScriptHash(body.sha256, body.cwd || undefined, {
        description: body.description || '',
      })
      return jsonOk({ approved: result })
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
