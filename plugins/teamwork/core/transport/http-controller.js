/**
 * Owner-only Host HTTP controller over `ctx.connection.fetch.register` for `@local/dsh-teamwork`.
 */

import { readScopingArtifacts } from '../domain/artifacts.js'
import { getOptionalService } from '../shared/cordis-utils.js'

export const API_ROUTES = Object.freeze({
  STATE: '/api/dsh-teamwork',
  PROJECTS: '/api/dsh-teamwork/projects',
  START: '/api/dsh-teamwork/start',
  APPROVE: '/api/dsh-teamwork/approve',
  CONTROL: '/api/dsh-teamwork/control',
  SETTINGS: '/api/dsh-teamwork/settings',
})

const NO_STORE_HEADERS = { 'cache-control': 'no-store' }

function jsonOk(payload, status = 200) {
  return Response.json({ ok: true, ...payload }, { status, headers: NO_STORE_HEADERS })
}

function jsonError(error, status = 400) {
  return Response.json(
    {
      ok: false,
      error: {
        code: error?.code || 'teamwork/error',
        message: error instanceof Error ? error.message : String(error),
      },
    },
    { status: error?.status || status, headers: NO_STORE_HEADERS },
  )
}

async function readJsonBody(request) {
  const raw = await request.text()
  if (!raw.trim()) return {}
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object')
  }
  return parsed
}

export class TeamworkHttpController {
  constructor(service) {
    this.service = service
  }

  register(ctx) {
    const fetchRegistry = getOptionalService(ctx, 'connection')?.fetch
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') {
      return () => {}
    }

    const routes = [
      {
        path: API_ROUTES.STATE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: req => this.handleState(req),
      },
      {
        path: API_ROUTES.PROJECTS,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: req => this.handleProjects(req),
      },
      {
        path: API_ROUTES.START,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: req => this.handleStart(req),
      },
      {
        path: API_ROUTES.APPROVE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: req => this.handleApprove(req),
      },
      {
        path: API_ROUTES.CONTROL,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: req => this.handleControl(req),
      },
      {
        path: API_ROUTES.SETTINGS,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: req => this.handleSettings(req),
      },
    ]

    const disposers = routes.map(route => fetchRegistry.register(route))
    return async () => {
      for (const off of disposers.reverse()) {
        try { await off?.() } catch {}
      }
    }
  }

  async handleState(req) {
    try {
      const url = new URL(req.url, 'http://localhost')
      const projectId = url.searchParams.get('projectId')
      const state = this.service.getState()
      const selected = projectId ? this.service.getProject(projectId) : this.service.getProject(state.activeProjectId)
      const artifacts = selected?.projectDir ? readScopingArtifacts(selected.projectDir) : null
      return jsonOk({ ...state, selectedProject: selected, artifacts })
    } catch (error) {
      return jsonError(error, 500)
    }
  }

  async handleProjects(req) {
    try {
      const url = new URL(req.url, 'http://localhost')
      const id = url.searchParams.get('id')
      if (id) {
        const project = this.service.getProject(id)
        if (!project) return jsonError(Object.assign(new Error('Project not found'), { status: 404 }), 404)
        const artifacts = project.projectDir ? readScopingArtifacts(project.projectDir) : null
        return jsonOk({ project, artifacts })
      }
      return jsonOk({ projects: this.service.listProjects() })
    } catch (error) {
      return jsonError(error, 500)
    }
  }

  async handleStart(req) {
    try {
      const body = await readJsonBody(req)
      const res = await this.service.startTeamwork({
        goal: body.goal,
        projectName: body.projectName,
        projectDir: body.projectDir,
        scopeAndPurpose: body.scopeAndPurpose,
        requirements: body.requirements,
        verifications: body.verifications,
        acceptanceCriteria: body.acceptanceCriteria,
        integrityMode: body.integrityMode,
        executionPath: body.executionPath,
        programmaticApproved: Boolean(body.programmaticApproved),
        interactive: false,
        waitForCompletion: false,
      })
      return jsonOk(res, 201)
    } catch (error) {
      return jsonError(error, 400)
    }
  }

  async handleApprove(req) {
    try {
      const body = await readJsonBody(req)
      const res = await this.service.approveProject(body.projectId ?? null, {
        launch: body.launch !== false,
        waitForCompletion: false,
      })
      return jsonOk(res)
    } catch (error) {
      return jsonError(error, 400)
    }
  }

  async handleControl(req) {
    try {
      const body = await readJsonBody(req)
      const res = await this.service.controlProject(body.projectId ?? null, body.action, {
        waitForCompletion: false,
      })
      return jsonOk(res)
    } catch (error) {
      return jsonError(error, 400)
    }
  }

  async handleSettings(req) {
    try {
      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        const settings = await this.service.updateSettings(body)
        return jsonOk({ settings })
      }
      return jsonOk({ settings: this.service.getSettings() })
    } catch (error) {
      return jsonError(error, 400)
    }
  }
}
