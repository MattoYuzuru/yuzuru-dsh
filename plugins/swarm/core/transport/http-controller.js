/**
 * Owner-only Host HTTP controller over `ctx.connection.fetch.register`.
 *
 * Uses exact `/api/dsh-swarm*` paths and only `GET` / `POST` methods.
 */

import { SwarmError, SwarmValidationError } from '../domain/errors.js'
import { getOptionalService } from '../shared/cordis-utils.js'

export const API_ROUTES = Object.freeze({
  SWARMS: '/api/dsh-swarm/swarms',
  BOARD: '/api/dsh-swarm/board',
  POST: '/api/dsh-swarm/post',
  MEMBER: '/api/dsh-swarm/member',
  CHANNEL: '/api/dsh-swarm/channel',
  MODELS: '/api/dsh-swarm/models',
  SETTINGS: '/api/dsh-swarm/settings',
})

const NO_STORE_HEADERS = { 'cache-control': 'no-store' }

function jsonOk(payload, status = 200) {
  return Response.json({ ok: true, ...payload }, { status, headers: NO_STORE_HEADERS })
}

function jsonError(error) {
  if (error instanceof SwarmError) {
    return Response.json(
      { ok: false, error: error.toJSON() },
      { status: error.status, headers: NO_STORE_HEADERS },
    )
  }
  return Response.json(
    {
      ok: false,
      error: {
        code: 'swarm/internal',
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
      throw new SwarmValidationError('Request body must be a JSON object')
    }
    return parsed
  } catch (error) {
    if (error instanceof SwarmValidationError) throw error
    throw new SwarmValidationError('Request body must be valid JSON')
  }
}

function parseOptionalInt(raw) {
  if (raw === null || raw === undefined || raw === '') return undefined
  const num = Number.parseInt(raw, 10)
  return Number.isNaN(num) ? undefined : num
}

export class SwarmHttpController {
  /**
   * @param {import('../service/swarm-service.js').SwarmService} service
   */
  constructor(service) {
    this.service = service
  }

  register(ctx) {
    const fetchRegistry = getOptionalService(ctx, 'connection')?.fetch
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') {
      return () => {}
    }

    const routes = [
      { path: API_ROUTES.SWARMS, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleSwarms(req) },
      { path: API_ROUTES.BOARD, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleBoard(req) },
      { path: API_ROUTES.POST, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handlePost(req) },
      { path: API_ROUTES.MEMBER, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handleMember(req) },
      { path: API_ROUTES.CHANNEL, methods: ['POST'], requestBody: 'buffered', fetch: req => this.handleChannel(req) },
      { path: API_ROUTES.MODELS, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleModels(req) },
      { path: API_ROUTES.SETTINGS, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleSettings(req) },
    ]

    const disposers = routes.map(route => fetchRegistry.register(route))
    return () => {
      const pending = []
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

  async handleSwarms(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal')
      const swarmId = url.searchParams.get('swarmId') ?? undefined
      return jsonOk(this.service.getSnapshot(swarmId))
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleBoard(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal')
      const swarmId = url.searchParams.get('swarmId') ?? undefined
      const since = parseOptionalInt(url.searchParams.get('since')) ?? 0
      const limit = parseOptionalInt(url.searchParams.get('limit')) ?? 200
      const channel = url.searchParams.get('channel') ?? undefined
      const status = url.searchParams.get('status') ?? undefined
      const uptoSeq = parseOptionalInt(url.searchParams.get('uptoSeq')) ?? Infinity
      const board = this.service.readBoard({ swarmId, since, limit, channel, status })
      const graph = board.swarmId
        ? this.service.getMentionGraph(board.swarmId, uptoSeq)
        : { uptoSeq: 0, maxSeq: 0, nodes: [], edges: [] }
      return jsonOk({ board, graph })
    } catch (error) {
      return jsonError(error)
    }
  }

  async handlePost(request) {
    try {
      const body = await readJsonBody(request)
      const res = await this.service.postMessage({
        swarmId: body.swarmId,
        author: body.author,
        text: body.text,
        channel: body.channel ?? 'general',
      })
      return jsonOk(res, 201)
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleMember(request) {
    try {
      const body = await readJsonBody(request)
      const action = body.action ?? 'add'
      switch (action) {
        case 'createSwarm': {
          const swarm = await this.service.createSwarm({
            swarmId: body.swarmId,
            rootSessionId: body.rootSessionId ?? null,
            title: body.title ?? 'Swarm Session',
            objective: body.objective ?? '',
            cwd: body.cwd ?? null,
          })
          return jsonOk({ swarm: this.service.getSwarmView(swarm.id) }, 201)
        }
        case 'add': {
          const res = await this.service.addMembers({
            swarmId: body.swarmId,
            name: body.name,
            brief: body.brief,
            model: body.model,
            workspace: body.workspace,
            fork: body.fork,
            tasks: body.tasks,
            n: body.n,
            channels: body.channels,
            groups: body.groups,
            role: body.role,
          })
          return jsonOk(res, 201)
        }
        case 'model': {
          const res = await this.service.switchMemberModel({
            swarmId: body.swarmId,
            target: body.target ?? body.name,
            model: body.model,
            reasoningEffort: body.reasoningEffort,
          })
          return jsonOk(res)
        }
        case 'kill': {
          const res = await this.service.killMember({
            swarmId: body.swarmId,
            target: body.target ?? body.name ?? 'all',
          })
          return jsonOk(res)
        }
        case 'stopSwarm': {
          const res = await this.service.stopSwarm(body.swarmId)
          return jsonOk(res)
        }
        case 'title': {
          const res = await this.service.setTitle({
            swarmId: body.swarmId,
            title: body.title,
          })
          return jsonOk(res)
        }
        case 'syncPlan': {
          const res = await this.service.syncPlanFiles(body.swarmId)
          return jsonOk({ synced: Boolean(res), ...(res || {}) })
        }
        default:
          throw new SwarmValidationError(`Unsupported member action: ${String(action)}`)
      }
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleChannel(request) {
    try {
      const body = await readJsonBody(request)
      const res = await this.service.manageChannel({
        swarmId: body.swarmId,
        channelAction: body.channelAction ?? body.action ?? 'list',
        channel: body.channel,
        members: body.members,
        description: body.description,
      })
      return jsonOk(res)
    } catch (error) {
      return jsonError(error)
    }
  }

  async handleModels() {
    try {
      const catalog = await this.service.listModels()
      return jsonOk(catalog)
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
