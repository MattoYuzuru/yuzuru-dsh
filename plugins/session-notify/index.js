/**
 * Host half of `@local/dsh-session-notify`.
 *
 * Owns volatile Config, durable turn/end capture from `session/event`, the
 * authenticated Gateway Remote completion stream (`localSessionNotify/follow`),
 * the built-in sound catalog/playback + `.mp3` asset serving, and native macOS
 * window activation. The Client owns presentation and settings.
 *
 * Live push intentionally uses a DSH Gateway Remote Stream (WebSocket mux)
 * rather than an indefinite `/api/*` SSE request so Desktop update admission
 * locking (`connection/request` drain) never blocks on open notification streams.
 */
import { readFile } from 'node:fs/promises';
import { createWindowFocuser } from './core/focus.js';
import { Config, DEFAULTS, PACKAGE_NAME, ENTRY_ID, readConfig } from './core/config.js';
import { NotificationHub } from './core/event-hub.js';
import { isQuietSession, TurnTracker } from './core/turn-tracker.js';
import {
  BUILTIN_SOUNDS,
  createSoundPlayer,
  resolveBuiltinSoundEntry,
  soundCatalog,
  soundFilePath,
} from './core/sounds.js';
import { install as installRemoteStream } from './core/transport/follow.js';

let DefaultTypertRemoteService = null;
try {
  const mod = await import('@deepseek-ai/dsh-typert-protocol');
  if (typeof mod?.TypertRemoteService === 'function') {
    DefaultTypertRemoteService = mod.TypertRemoteService;
  }
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
    throw error;
  }
  // Standalone test runtime without @deepseek-ai/dsh-typert-protocol installed.
}

export { Config, DEFAULTS, PACKAGE_NAME, ENTRY_ID };
export const name = 'session-notify';
export const inject = ['connection'];
export const REMOTE_SERVICE_NAME = 'localSessionNotify';

export const ROUTES = Object.freeze({
  sounds: '/api/session-notify/sounds',
  play: '/api/session-notify/play',
  focus: '/api/session-notify/focus',
});

export const SOUND_ASSET_ROUTES = Object.freeze(
  BUILTIN_SOUNDS.flatMap((sound) => {
    const slug = sound.id.replace(/^builtin:/, '');
    return [
      Object.freeze({ soundId: sound.id, path: `/api/session-notify/sounds/${sound.file}` }),
      Object.freeze({ soundId: sound.id, path: `/api/session-notify/sounds/${slug}` }),
    ];
  }),
);

const NO_STORE = { 'cache-control': 'no-store' };

function toJsonRecord(value) {
  return JSON.parse(JSON.stringify(value));
}

export function createRemoteEventDomain(hub) {
  return {
    eventBus: {
      subscribe(listener) {
        return hub.subscribe({
          push(event) {
            listener({
              id: typeof event.seq === 'number' && Number.isInteger(event.seq) && event.seq >= 0 ? event.seq : 0,
              type: typeof event.type === 'string' && event.type ? event.type : 'turn-end',
              payload: toJsonRecord(event),
            });
          },
          close() {},
        });
      },
    },
    baseline() {
      return toJsonRecord({
        cursor: hub.lastSeq,
        oldestSeq: hub.oldestSeq,
        epoch: hub.epoch,
        events: hub.recentEvents(),
      });
    },
  };
}

export function handleSoundsRequest() {
  return Response.json({ ...soundCatalog(), defaults: DEFAULTS }, { headers: NO_STORE });
}

function extractRequestedSoundId(requestOrId) {
  if (typeof requestOrId === 'string') return requestOrId;
  try {
    const url = new URL(requestOrId?.url ?? '', 'http://127.0.0.1');
    const queryId = url.searchParams.get('id');
    if (queryId) return queryId;
    const prefix = `${ROUTES.sounds}/`;
    if (url.pathname.startsWith(prefix)) {
      return decodeURIComponent(url.pathname.slice(prefix.length));
    }
  } catch {
    return '';
  }
  return '';
}

export async function handleSoundAssetRequest(requestOrId, soundOptions = {}) {
  const rawId = extractRequestedSoundId(requestOrId);
  const entry = resolveBuiltinSoundEntry(rawId);
  const filePath = entry ? soundFilePath(entry.id, soundOptions) : null;
  if (!filePath) {
    return Response.json({ error: 'not-found' }, { status: 404, headers: NO_STORE });
  }
  try {
    const bytes = await readFile(filePath);
    return new Response(bytes, {
      status: 200,
      headers: {
        'content-type': 'audio/mpeg',
        'content-length': String(bytes.byteLength),
        'cache-control': 'no-store',
      },
    });
  } catch {
    return Response.json({ error: 'not-found' }, { status: 404, headers: NO_STORE });
  }
}

export async function handlePlayRequest(request, player, soundOptions = {}) {
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ played: false, reason: 'invalid-json' }, { status: 400, headers: NO_STORE });
  }
  const soundId = typeof body?.soundId === 'string' ? body.soundId.trim() : '';
  const filePath = soundId ? soundFilePath(soundId, soundOptions) : null;
  if (!filePath) {
    return Response.json({ played: false, soundId, reason: 'not-found' }, { status: 404, headers: NO_STORE });
  }
  const volume = Number.isFinite(body?.volume) ? body.volume : DEFAULTS.volume;
  const result = await player.playFile(filePath, { volume, waitForExit: body?.waitForExit === true });
  return Response.json({ ...result, soundId }, { headers: NO_STORE });
}

export async function handleFocusRequest(focuser) {
  return Response.json(await focuser.focusWindow(), { headers: NO_STORE });
}

function invokeDisposerSync(disposer) {
  if (typeof disposer !== 'function') return;
  try {
    const out = disposer();
    if (out !== null && (typeof out === 'object' || typeof out === 'function') && typeof out.catch === 'function') {
      out.catch(() => {});
    }
  } catch {
    // Already disposed.
  }
}

export function apply(ctx, config = {}, runtimeOptions = {}) {
  const soundOptions = runtimeOptions.soundOptions ?? {};
  const player = runtimeOptions.player ?? createSoundPlayer(soundOptions);
  const focuser = runtimeOptions.focuser ?? createWindowFocuser(runtimeOptions.focusOptions);
  const hub = runtimeOptions.hub ?? new NotificationHub();
  const tracker = runtimeOptions.tracker ?? new TurnTracker();
  const RemoteServiceBase = runtimeOptions.TypertRemoteService ?? DefaultTypertRemoteService;

  ctx.effect(() => {
    const disposers = [];
    const offEvent = ctx.on('session/event', (session, event) => {
      if (isQuietSession(session)) return;
      const completion = tracker.ingest(session, event);
      if (completion === null) return;
      const cfg = readConfig(config);
      if (!cfg.showPreview) {
        completion.response = '';
        completion.errorMessage = '';
      }
      hub.publish({ type: 'turn-end', ...completion });
    });
    if (typeof offEvent === 'function') disposers.push(offEvent);
    const offDisposed = ctx.on('session/disposed', (session) => {
      if (typeof session?.id === 'string') tracker.drop(session.id);
    });
    if (typeof offDisposed === 'function') disposers.push(offDisposed);

    disposers.push(ctx.connection.fetch.register({
      path: ROUTES.sounds,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: () => Promise.resolve(handleSoundsRequest()),
    }));
    for (const assetRoute of SOUND_ASSET_ROUTES) {
      disposers.push(ctx.connection.fetch.register({
        path: assetRoute.path,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => handleSoundAssetRequest(assetRoute.soundId, soundOptions),
      }));
    }
    disposers.push(ctx.connection.fetch.register({
      path: ROUTES.play,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (request) => handlePlayRequest(request, player, soundOptions),
    }));
    disposers.push(ctx.connection.fetch.register({
      path: ROUTES.focus,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: () => handleFocusRequest(focuser),
    }));

    return () => {
      hub.close();
      tracker.clear();
      player.dispose?.();
      focuser.dispose?.();
      for (const dispose of disposers) invokeDisposerSync(dispose);
    };
  }, 'session-notify: host runtime');

  if (typeof RemoteServiceBase === 'function') {
    const remoteDomain = createRemoteEventDomain(hub);
    installRemoteStream(ctx, remoteDomain, REMOTE_SERVICE_NAME, (domain) => domain.baseline(), RemoteServiceBase);
  }
}
