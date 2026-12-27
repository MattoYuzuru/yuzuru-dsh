/**
 * Owner-only Host HTTP endpoints (`/api/dsh-boost/*`) over `ctx.connection.fetch.register`.
 */

import { getOptionalService } from '../shared/cordis-utils.js';

export const API_ROUTES = Object.freeze({
  RUNS: '/api/dsh-boost/runs',
  STATUS: '/api/dsh-boost/status',
  STOP: '/api/dsh-boost/stop',
});

const NO_STORE = { 'cache-control': 'no-store' };

async function readJsonBody(request) {
  try {
    const text = await request.text();
    if (!text.trim()) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export class BoostHttpController {
  constructor(service) {
    this.service = service;
  }

  register(ctx) {
    const fetchRegistry = getOptionalService(ctx, 'connection')?.fetch;
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') {
      return () => {};
    }

    const routes = [
      {
        path: API_ROUTES.RUNS,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => Promise.resolve(Response.json({
          ok: true,
          runs: this.service.listRuns(),
          active: this.service.listActiveRuns(),
        }, { headers: NO_STORE })),
      },
      {
        path: API_ROUTES.STATUS,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (req) => {
          const url = new URL(req.url, 'http://dsh.internal');
          const runId = url.searchParams.get('runId') || undefined;
          return Promise.resolve(Response.json({
            ok: true,
            status: this.service.getStatus(runId),
          }, { headers: NO_STORE }));
        },
      },
      {
        path: API_ROUTES.STOP,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (req) => {
          const body = await readJsonBody(req);
          const stopped = this.service.stopRun(body.runId);
          return Response.json({ ok: true, stopped }, { headers: NO_STORE });
        },
      },
    ];

    const disposers = routes.map(route => fetchRegistry.register(route));
    return () => {
      const pending = [];
      for (const d of [...disposers].reverse()) {
        try {
          const ret = d?.();
          if (ret && typeof ret.then === 'function') pending.push(ret);
        } catch {}
      }
      if (pending.length > 0) return Promise.allSettled(pending).then(() => {});
      return undefined;
    };
  }
}
