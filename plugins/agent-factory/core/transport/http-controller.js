import { FactoryError, NotFoundError, ValidationError } from '../domain/errors.js';

export const API_ROUTES = Object.freeze({
  STATE: '/api/agent-factory/state',
  SESSION_MODE: '/api/agent-factory/session-mode',
  RUNS: '/api/agent-factory/runs',
  INTAKE: '/api/agent-factory/intake',
  ARTIFACTS: '/api/agent-factory/artifacts',
  ARTIFACT_CONTENT: '/api/agent-factory/artifact-content',
  BLUEPRINTS: '/api/agent-factory/blueprints',
  SETTINGS: '/api/agent-factory/settings',
});

const NO_STORE = { 'cache-control': 'no-store' };
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

function jsonOk(payload, status = 200) {
  return Response.json({ ok: true, ...payload }, { status, headers: NO_STORE });
}

function jsonError(error) {
  if (error instanceof FactoryError) {
    return Response.json({ ok: false, error: error.toJSON() }, { status: error.status, headers: NO_STORE });
  }
  return Response.json({
    ok: false,
    error: { code: 'agent_factory/internal', message: error instanceof Error ? error.message : String(error), details: {} },
  }, { status: 500, headers: NO_STORE });
}

async function readTextBodyBounded(request, maxBytes = MAX_REQUEST_BODY_BYTES) {
  const declared = request.headers?.get?.('content-length');
  if (declared !== null && declared !== undefined && Number(declared) > maxBytes) {
    throw new ValidationError(`Request body exceeds ${maxBytes} bytes`);
  }
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength ?? value.length ?? 0;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ValidationError(`Request body exceeds ${maxBytes} bytes`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      try { reader.releaseLock?.(); } catch {}
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await request.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ValidationError(`Request body exceeds ${maxBytes} bytes`);
  }
  return text;
}

async function readJsonBody(request) {
  const text = await readTextBodyBounded(request);
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ValidationError('Request body must be a JSON object');
    }
    return parsed;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError('Invalid JSON request body');
  }
}

export class FactoryHttpController {
  constructor(service) {
    this.service = service;
  }

  register(ctx) {
    const conn = typeof ctx?.get === 'function' ? ctx.get('connection') : ctx?.connection;
    const fetchRegistry = conn?.fetch;
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') {
      return async () => {};
    }

    const routes = [
      { path: API_ROUTES.STATE, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleState(req) },
      { path: API_ROUTES.SESSION_MODE, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleSessionMode(req) },
      { path: API_ROUTES.RUNS, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleRuns(req) },
      { path: API_ROUTES.INTAKE, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleIntake(req) },
      { path: API_ROUTES.ARTIFACTS, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleArtifacts(req) },
      { path: API_ROUTES.ARTIFACT_CONTENT, methods: ['GET'], requestBody: 'buffered', fetch: req => this.handleArtifactContent(req) },
      { path: API_ROUTES.BLUEPRINTS, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleBlueprints(req) },
      { path: API_ROUTES.SETTINGS, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: req => this.handleSettings(req) },
    ];

    // DSH Connection admits only owner peers for exact Fetch routes.
    const disposers = [];
    const dispose = async () => {
      const current = disposers.splice(0).reverse();
      await Promise.allSettled(current.map(async remove => remove?.()));
    };
    try {
      for (const route of routes) {
        disposers.push(fetchRegistry.register({
          ...route,
          fetch: req => this.service.handleRequest(() => route.fetch(req)).catch(jsonError),
        }));
      }
    } catch (error) {
      void dispose();
      throw error;
    }
    return dispose;
  }

  async handleState(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      const sessionId = url.searchParams.get('sessionId') || null;
      const refreshQuotas = url.searchParams.get('refreshQuotas') === '1' || url.searchParams.get('refreshQuotas') === 'true';
      const state = await this.service.getStateSnapshot(sessionId, { refreshQuotas });
      return jsonOk(state);
    } catch (error) {
      return jsonError(error);
    }
  }

  async handleSessionMode(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      if (request.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || null;
        return jsonOk({ mode: this.service.getSessionMode(sessionId) });
      }
      const body = await readJsonBody(request);
      const mode = this.service.setSessionMode(body.sessionId || null, body.patch ?? body);
      return jsonOk({ mode });
    } catch (error) {
      return jsonError(error);
    }
  }

  async handleRuns(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      if (request.method === 'GET') {
        const runId = url.searchParams.get('runId');
        if (runId) {
          const run = this.service.getRun(runId);
          if (!run) throw new NotFoundError(`Run "${runId}" not found`);
          return jsonOk({ run });
        }
        const sessionId = url.searchParams.get('sessionId') || undefined;
        const parsedLimit = Number.parseInt(url.searchParams.get('limit') || '30', 10);
        const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(200, parsedLimit)) : 30;
        const runs = this.service.listRuns({ sessionId, limit });
        return jsonOk({ runs });
      }

      const body = await readJsonBody(request);
      const action = body.action;
      switch (action) {
        case 'create': {
          const run = await this.service.startOrchestratedRun({
            sessionId: body.sessionId ?? null,
            cwd: body.cwd ?? null,
            targetWorkspaceRoot: body.targetWorkspaceRoot ?? body.cwd ?? null,
            initGitTarget: body.initGitTarget === true,
            autoFailoverPolicy: body.autoFailoverPolicy ?? null,
            objective: body.objective,
            criteria: body.criteria ?? [],
            qualityPreset: body.qualityPreset ?? null,
            ambitionMode: body.ambitionMode ?? null,
            intakeId: body.intakeId ?? null,
            intakeContract: body.intakeContract ?? null,
            approvalMode: body.approvalMode ?? null,
            blueprintId: body.blueprintId,
            limitMode: body.limitMode ?? null,
            budgetUsd: body.budgetUsd ?? null,
            maxTokens: body.maxTokens ?? null,
            providerQuotaLimits: body.providerQuotaLimits ?? null,
            useWorktrees: body.useWorktrees,
            roleOverrides: body.roleOverrides ?? null,
            awaitCompletion: false,
          });
          return jsonOk({ run }, 201);
        }
        case 'approve':
          return jsonOk({ run: await this.service.approveRun(body.runId, body.graph ?? null) });
        case 'edit_plan':
          return jsonOk({ run: await this.service.editRunPlan(body.runId, body.graph) });
        case 'replan':
          return jsonOk({ run: await this.service.replanRun(body.runId, body.hint, request.signal) });
        case 'pause':
          return jsonOk({ run: this.service.pauseRun(body.runId) });
        case 'resume':
          return jsonOk({ run: await this.service.resumeRun(body.runId) });
        case 'stop':
          return jsonOk({ run: await this.service.stopRun(body.runId, body.reason) });
        case 'restart_run':
          return jsonOk({
            run: await this.service.restartRun(body.runId, {
              mode: body.mode ?? 'retry_failed',
              nodeIds: body.nodeIds ?? null,
              hint: body.hint ?? '',
              approvalMode: body.approvalMode ?? null,
              routeOverride: body.routeOverride ?? null,
            }),
          });
        case 'update_limits':
          return jsonOk({
            run: await this.service.updateRunLimits(body.runId, {
              limitMode: body.limitMode,
              budgetUsd: body.budgetUsd,
              maxTokens: body.maxTokens,
              providerQuotaLimits: body.providerQuotaLimits,
            }),
          });
        case 'kill_respawn_node':
          return jsonOk({ run: await this.service.killRespawnNode(body.runId, body.nodeId, { hint: body.hint, route: body.route }) });
        case 'swap_node_route':
          return jsonOk({
            run: await this.service.swapNodeRoute(body.runId, body.nodeId, body.route, {
              target: body.target ?? 'worker',
              applyMode: body.applyMode ?? 'in-place',
            }),
          });
        case 'batch_swap_routes':
          return jsonOk(await this.service.batchSwapRoutes(body.runId, body.updates ?? body.swaps ?? []));
        case 'retry_critic_only':
          return jsonOk({
            run: await this.service.retryCriticOnly(body.runId, body.nodeId, {
              criticRoute: body.criticRoute ?? body.route ?? null,
              hint: body.hint ?? '',
            }),
          });
        case 'send_hint':
          return jsonOk({ run: await this.service.sendNodeHint(body.runId, body.nodeId, body.hint) });
        case 'answer_hitl':
          return jsonOk({ run: this.service.answerHitl(body.runId, body.nodeId, body.answer) });
        case 'refresh_quotas':
          return jsonOk(await this.service.refreshQuotas(body.runId ?? null));
        default:
          throw new ValidationError(`Unsupported run action "${action}"`);
      }
    } catch (error) {
      return jsonError(error);
    }
  }

  async handleIntake(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      if (request.method === 'GET') {
        const intakeId = url.searchParams.get('intakeId');
        if (!intakeId) throw new ValidationError('Missing required query parameter "intakeId"');
        const intake = this.service.getIntake(intakeId);
        if (!intake) throw new NotFoundError(`Intake session "${intakeId}" not found`);
        return jsonOk({ intake });
      }
      const body = await readJsonBody(request);
      const action = body.action ?? 'start';
      switch (action) {
        case 'start': {
          const intake = await this.service.startIntake({
            sessionId: body.sessionId ?? null,
            cwd: body.cwd ?? null,
            objective: body.objective,
            ambitionMode: body.ambitionMode ?? 'auto',
            blueprintId: body.blueprintId ?? null,
            lang: body.lang ?? null,
            signal: request.signal,
          });
          return jsonOk({ intake }, 201);
        }
        case 'reply': {
          if (!body.intakeId) throw new ValidationError('Missing required field "intakeId"');
          const intake = await this.service.replyIntake(body.intakeId, body, request.signal);
          return jsonOk({ intake });
        }
        case 'finalize': {
          if (!body.intakeId) throw new ValidationError('Missing required field "intakeId"');
          const result = this.service.finalizeIntake(body.intakeId, body);
          return jsonOk({ intakeId: result.intakeId, contract: result.contract, intake: result.state });
        }
        default:
          throw new ValidationError(`Unsupported intake action "${action}"`);
      }
    } catch (error) {
      return jsonError(error);
    }
  }

  async handleArtifacts(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      const runId = url.searchParams.get('runId');
      if (!runId) throw new ValidationError('Missing required query parameter "runId"');
      const rawMaxEntries = url.searchParams.get('maxEntries');
      const rawMaxDepth = url.searchParams.get('maxDepth');
      const scope = url.searchParams.get('scope') === 'workspace' ? 'workspace' : 'run';
      const opts = { scope };
      if (rawMaxEntries !== null && rawMaxEntries !== '') opts.maxEntries = Number(rawMaxEntries);
      if (rawMaxDepth !== null && rawMaxDepth !== '') opts.maxDepth = Number(rawMaxDepth);
      const listing = await this.service.listRunArtifacts(runId, opts);
      return jsonOk(listing);
    } catch (error) {
      return jsonError(error);
    }
  }

  async handleArtifactContent(request) {
    try {
      const url = new URL(request.url, 'http://dsh.internal');
      const runId = url.searchParams.get('runId');
      const relPath = url.searchParams.get('path') ?? url.searchParams.get('relPath');
      if (!runId) throw new ValidationError('Missing required query parameter "runId"');
      if (!relPath) throw new ValidationError('Missing required query parameter "path"');
      const rawMaxBytes = url.searchParams.get('maxBytes');
      const scope = url.searchParams.get('scope') === 'workspace' ? 'workspace' : 'run';
      const opts = { scope };
      if (rawMaxBytes !== null && rawMaxBytes !== '') opts.maxBytes = Number(rawMaxBytes);
      const artifact = await this.service.readRunArtifact(runId, relPath, opts);
      return jsonOk({ runId, artifact, ...artifact });
    } catch (error) {
      return jsonError(error);
    }
  }

  async handleBlueprints(request) {
    try {
      if (request.method === 'GET') {
        return jsonOk({ blueprints: this.service.listBlueprints() });
      }
      const body = await readJsonBody(request);
      const action = body.action ?? 'save';
      if (action === 'save') {
        return jsonOk({ blueprint: await this.service.saveBlueprint(body.blueprint ?? body) }, 201);
      }
      if (action === 'save_from_run') {
        return jsonOk({ blueprint: await this.service.saveRunAsBlueprint(body.runId, body) }, 201);
      }
      if (action === 'delete') {
        return jsonOk({ deleted: await this.service.deleteBlueprint(body.id) });
      }
      throw new ValidationError(`Unsupported blueprint action "${action}"`);
    } catch (error) {
      return jsonError(error);
    }
  }

  async handleSettings(request) {
    try {
      if (request.method === 'GET') {
        return jsonOk({ settings: this.service.getSettings() });
      }
      const body = await readJsonBody(request);
      const settings = await this.service.updateSettings(body.settings ?? body);
      return jsonOk({ settings });
    } catch (error) {
      return jsonError(error);
    }
  }
}
