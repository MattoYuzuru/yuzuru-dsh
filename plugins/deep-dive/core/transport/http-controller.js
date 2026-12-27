import { getOptionalService } from '../shared/cordis-utils.js';
import { LAYERS, MODES, SPEEDS } from '../world-state.js';

export const API_ROUTES = Object.freeze({
  STATUS: '/api/deep-dive/status',
  SESSION: '/api/deep-dive/session',
  COMMAND: '/api/deep-dive/command',
  OVERLAY: '/api/deep-dive/overlay',
  APPROVAL: '/api/deep-dive/approval',
  SETTINGS: '/api/deep-dive/settings',
  PERMISSIONS: '/api/deep-dive/permissions',
  MODELS: '/api/deep-dive/models',
  DISPLAYS: '/api/deep-dive/displays',
});

const NO_STORE = { 'cache-control': 'no-store' };

async function readJson(req) {
  try {
    const text = await req.text();
    if (!text.trim()) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export class DeepDiveHttpController {
  constructor(runtime) {
    this.runtime = runtime;
  }

  register(ctx) {
    const fetchRegistry = getOptionalService(ctx, 'connection')?.fetch;
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') {
      return () => {};
    }

    const routes = [
      {
        path: API_ROUTES.STATUS,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => Response.json({
          ok: true,
          capabilities: this.runtime.bridge.capabilities(),
          state: this.runtime.worldState.snapshot(),
        }, { headers: NO_STORE }),
      },
      {
        path: API_ROUTES.SESSION,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (req) => {
          const body = await readJson(req);
          if (body.action === 'stop') {
            await this.runtime.stopSession();
            return Response.json({ ok: true, state: this.runtime.worldState.snapshot() }, { headers: NO_STORE });
          }
          const res = await this.runtime.startSession(body);
          return Response.json({ ...res, state: this.runtime.worldState.snapshot() }, { headers: NO_STORE });
        },
      },
      {
        path: API_ROUTES.COMMAND,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (req) => {
          const body = await readJson(req);
          if (body.action === 'stop') {
            this.runtime.visionAgent.stopActive('user_stop');
            return Response.json({ ok: true, state: this.runtime.worldState.snapshot() }, { headers: NO_STORE });
          }
          if (!this.runtime.worldState.state.sessionActive) {
            await this.runtime.startSession();
          }
          const res = await this.runtime.visionAgent.handleCommand(body.text || body.goal || '', {
            source: body.source || 'text',
            speakReply: Boolean(body.speak),
          });
          return Response.json({ ...res, state: this.runtime.worldState.snapshot() }, { headers: NO_STORE });
        },
      },
      {
        path: API_ROUTES.OVERLAY,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (req) => {
          const body = await readJson(req);
          const res = await this.runtime.handleOverlayRequest(body);
          return Response.json({ ...res, state: this.runtime.worldState.snapshot() }, { headers: NO_STORE });
        },
      },
      {
        path: API_ROUTES.APPROVAL,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (req) => {
          const body = await readJson(req);
          const resolved = this.runtime.visionAgent.resolveApproval(body.id, body.decision);
          return Response.json({ ok: resolved, state: this.runtime.worldState.snapshot() }, { headers: NO_STORE });
        },
      },
      {
        path: API_ROUTES.SETTINGS,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (req) => {
          const body = await readJson(req);
          const patch = {};
          if (MODES.includes(body.mode)) patch.mode = body.mode;
          if (SPEEDS.includes(body.actionSpeed)) patch.actionSpeed = body.actionSpeed;
          if (LAYERS.includes(body.defaultLayer)) patch.defaultLayer = body.defaultLayer;
          if (typeof body.displayMode === 'string') patch.displayMode = body.displayMode;
          if (body.selectedDisplayId !== undefined) patch.selectedDisplayId = body.selectedDisplayId;
          if (typeof body.modelRoute === 'string') patch.modelRoute = body.modelRoute;
          if (typeof body.hotkey === 'string') patch.hotkey = body.hotkey;
          if (typeof body.accentColor === 'string') patch.accentColor = body.accentColor;
          if (typeof body.language === 'string') patch.language = body.language === 'en' ? 'en' : 'ru';
          if (Array.isArray(body.exclusions)) {
            patch.exclusions = body.exclusions.map(s => String(s).trim()).filter(Boolean).slice(0, 24);
            this.runtime.policyDaemon.setExclusions(patch.exclusions);
          }
          if (typeof body.micActive === 'boolean') {
            patch.micActive = body.micActive;
            if (this.runtime.worldState.state.sessionActive) {
              await this.runtime.bridge.call('audio.listen', { active: body.micActive }).catch(() => {});
            }
          }
          this.runtime.worldState.patch(patch);
          if (this.runtime.worldState.state.sessionActive) {
            await this.runtime.bridge.call('capsule.update', {
              execMode: this.runtime.worldState.state.mode,
              accentColor: this.runtime.worldState.state.accentColor,
            }).catch(() => {});
          }
          return Response.json({ ok: true, state: this.runtime.worldState.snapshot() }, { headers: NO_STORE });
        },
      },
      {
        path: API_ROUTES.PERMISSIONS,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (req) => {
          if (req.method === 'POST') {
            const body = await readJson(req);
            if (body.open) {
              await this.runtime.bridge.call('open_permission', { target: body.open }).catch(() => {});
            }
          }
          const perms = await this.runtime.refreshPermissions();
          return Response.json({ ok: true, permissions: perms }, { headers: NO_STORE });
        },
      },
      {
        path: API_ROUTES.MODELS,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          const models = await this.runtime.visionAgent.listVisionModels();
          return Response.json({ ok: true, models }, { headers: NO_STORE });
        },
      },
      {
        path: API_ROUTES.DISPLAYS,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          const displays = await this.runtime.refreshDisplays();
          return Response.json({ ok: true, displays }, { headers: NO_STORE });
        },
      },
    ];

    const disposers = routes.map(r => fetchRegistry.register(r));
    return () => {
      for (const d of [...disposers].reverse()) {
        try { d?.(); } catch {}
      }
    };
  }
}
