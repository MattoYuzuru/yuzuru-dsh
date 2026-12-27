import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Config, DEFAULTS, ROUTES, SOUND_ASSET_ROUTES, apply, handleFocusRequest, handlePlayRequest, handleSoundAssetRequest, handleSoundsRequest,
} from '../index.js';
import { readConfig } from '../core/config.js';
import { NotificationHub } from '../core/event-hub.js';

function mountHost({ config = {}, runtimeOptions = {} } = {}) {
  const routes = new Map();
  const handlers = new Map();
  const effects = [];
  const ctx = {
    connection: { fetch: { register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate ${route.path}`);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    } } },
    on(name, fn) {
      handlers.set(name, fn);
      return () => { if (handlers.get(name) === fn) handlers.delete(name); };
    },
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return dispose;
    },
  };
  apply(ctx, config, runtimeOptions);
  return {
    routes, handlers,
    emit(name, ...args) { handlers.get(name)?.(...args); },
    dispose() { for (const fn of effects.reverse()) fn?.(); effects.length = 0; },
  };
}

const session = (id, origin) => ({ id, header: origin ? { origin } : {} });
const ev = (type, data, time) => ({ type, data, time });

function completedEvents(sessionId) {
  const s = session(sessionId);
  return [
    [s, ev('turn/start', { turn: 1 }, 1000)],
    [s, ev('step/start', { turn: 1, step: 1 }, 1100)],
    [s, ev('assistant/message', { turn: 1, step: 2, message: { content: '**Done** cleanly.' } }, 2000)],
    [s, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2100)],
  ];
}

test('Config exposes volatile settings with the new default sound and no accent-dot field', () => {
  const cfg = Config({});
  assert.equal(typeof cfg.notify.get, 'function');
  assert.equal(readConfig(cfg).sound, 'builtin:neon-bell');
  assert.equal(readConfig(cfg).volume, 0.5);
  assert.equal('accentDot' in cfg, false);
  assert.deepEqual(DEFAULTS.sound, 'builtin:neon-bell');
  assert.throws(() => Config({ volume: 2 }), /volume/);
});

test('sound catalog is served from the single Host source', async () => {
  const res = handleSoundsRequest();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.defaultSound, 'builtin:neon-bell');
  assert.deepEqual(body.defaults, { ...DEFAULTS });
  assert.equal(body.sounds.length, 8);
  assert.ok(body.sounds.some((s) => s.id === 'builtin:neon-bell' && s.labelRu === 'Неоновый колокол' && s.url === '/api/session-notify/sounds/neon-bell.mp3'));
});

test('sound asset handler serves built-in MP3 bytes and rejects invalid/traversal IDs', async () => {
  const byFile = await handleSoundAssetRequest(new Request('http://x/api/session-notify/sounds/neon-bell.mp3'));
  assert.equal(byFile.status, 200);
  assert.equal(byFile.headers.get('content-type'), 'audio/mpeg');
  const buf = Buffer.from(await byFile.arrayBuffer());
  assert.ok(buf.byteLength > 100);

  const bySlug = await handleSoundAssetRequest(new Request('http://x/api/session-notify/sounds/neon-bell'));
  assert.equal(bySlug.status, 200);
  assert.equal(bySlug.headers.get('content-type'), 'audio/mpeg');

  const invalid = await handleSoundAssetRequest(new Request('http://x/api/session-notify/sounds/..%2Fsecret.mp3'));
  assert.equal(invalid.status, 404);
  const missing = await handleSoundAssetRequest(new Request('http://x/api/session-notify/sounds/nonexistent'));
  assert.equal(missing.status, 404);
});

test('play handler validates the id and forwards a built-in asset path and volume', async () => {
  const calls = [];
  const player = { playFile: async (path, opts) => { calls.push({ path, opts }); return { played: true }; } };
  const invalidJson = await handlePlayRequest(new Request('http://x/play', { method: 'POST', body: 'no' }), player);
  assert.equal(invalidJson.status, 400);
  const badId = await handlePlayRequest(new Request('http://x/play', { method: 'POST', body: JSON.stringify({ soundId: 'builtin:../x' }) }), player);
  assert.equal(badId.status, 404);
  const body = await handlePlayRequest(new Request('http://x/play', {
    method: 'POST', body: JSON.stringify({ soundId: 'builtin:neon-bell', volume: 0.4, waitForExit: true }),
  }), player);
  assert.equal(body.status, 200);
  assert.deepEqual(await body.json(), { played: true, soundId: 'builtin:neon-bell' });
  assert.match(calls[0].path, /assets\/sounds\/neon-bell\.mp3$/);
  assert.equal(calls[0].opts.volume, 0.4);
  assert.equal(calls[0].opts.waitForExit, true);
});

test('focus handler returns the focuser result as JSON', async () => {
  const res = await handleFocusRequest({ focusWindow: async () => ({ focused: true, strategy: 'url' }) });
  assert.deepEqual(await res.json(), { focused: true, strategy: 'url' });
});

test('apply publishes only durable completed/error turns and strips previews live', () => {
  const hub = new NotificationHub();
  const config = { showPreview: true };
  const host = mountHost({
    config,
    runtimeOptions: {
      hub,
      player: { playFile() {}, dispose() {} },
      focuser: { focusWindow() {}, dispose() {} },
    },
  });
  const received = [];
  hub.subscribe({ push: (event) => received.push(event), close() {} });

  for (const [s, event] of completedEvents('a')) host.emit('session/event', s, event);
  assert.equal(received.length, 1);
  assert.equal(received[0].type, 'turn-end');
  assert.equal(received[0].kind, 'done');
  assert.equal(received[0].durationMs, 1100);
  assert.equal(received[0].steps, 2);
  assert.equal(received[0].response, 'Done cleanly.');

  for (const [s, event] of completedEvents('sub')) host.emit('session/event', session('sub', 'subagent'), event);
  assert.equal(received.length, 1, 'subagent completes silently');

  config.showPreview = false;
  for (const [s, event] of completedEvents('b')) host.emit('session/event', s, event);
  assert.equal(received.length, 2);
  assert.equal(received[1].response, '', 'host omits preview when the live setting is off');
  assert.equal(received[1].errorMessage, '');

  host.emit('session/event', session('c'), ev('turn/end', { turn: 1, reason: { kind: 'aborted' } }, 5));
  assert.equal(received.length, 2);
  host.dispose();
  assert.equal(host.routes.size, 0);
  assert.equal(host.handlers.size, 0);
});

test('apply registers short-lived JSON + sound asset routes and supports synchronous hot reload', async () => {
  const runtimeOptions = {
    hub: new NotificationHub(),
    player: { playFile() {}, dispose() {} },
    focuser: { focusWindow() {}, dispose() {} },
  };
  const host = mountHost({ runtimeOptions });
  const expectedRoutes = [
    ...Object.values(ROUTES),
    ...SOUND_ASSET_ROUTES.map((r) => r.path),
  ].sort();
  assert.deepEqual([...host.routes.keys()].sort(), expectedRoutes);
  assert.equal(host.routes.has('/api/session-notify/events'), false, 'must never register long-lived /api SSE route');
  const assetRoute = host.routes.get('/api/session-notify/sounds/neon-bell.mp3');
  assert.ok(assetRoute);
  assert.deepEqual(assetRoute.methods, ['GET']);
  const assetRes = await assetRoute.fetch(new Request('http://x/api/session-notify/sounds/neon-bell.mp3'));
  assert.equal(assetRes.status, 200);
  assert.equal(assetRes.headers.get('content-type'), 'audio/mpeg');
  host.dispose();
  assert.equal(host.routes.size, 0);
  const again = mountHost({ runtimeOptions });
  assert.equal(again.routes.size, expectedRoutes.length);
  again.dispose();
});

test('apply mounts owner-only Gateway Remote Stream (localSessionNotify/follow) with baseline, live turn-end, and clean teardown', async () => {
  const hub = new NotificationHub();
  let installedService = null;
  class FakeTypertRemoteService {
    constructor(ctx, serviceName) {
      this.ctx = ctx;
      this.serviceName = serviceName;
      installedService = this;
    }
  }
  const host = mountHost({
    config: { showPreview: true },
    runtimeOptions: {
      hub,
      player: { playFile() {}, dispose() {} },
      focuser: { focusWindow() {}, dispose() {} },
      TypertRemoteService: FakeTypertRemoteService,
    },
  });
  assert.ok(installedService, 'must install TypertRemoteService');
  assert.equal(installedService.serviceName, 'localSessionNotify');

  const abort = new AbortController();
  assert.throws(() => installedService.follow(abort.signal), /Owner/);
  installedService.ctx.invocation = { peer: { principal: { kind: 'guest' } } };
  assert.throws(() => installedService.follow(abort.signal), /Owner/);

  installedService.ctx.invocation = { peer: { principal: { kind: 'owner' } } };
  const stream = installedService.follow(abort.signal);
  const baseline = (await stream.next()).value;
  assert.equal(baseline.type, 'baseline');
  assert.equal(baseline.payload.cursor, 0);
  assert.equal(baseline.payload.epoch, hub.epoch);
  assert.deepEqual(baseline.payload.events, []);

  for (const [s, event] of completedEvents('remote-1')) host.emit('session/event', s, event);
  const frame = (await stream.next()).value;
  assert.equal(frame.type, 'turn-end');
  assert.equal(frame.id, 1);
  assert.equal(frame.payload.sessionId, 'remote-1');
  assert.equal(frame.payload.response, 'Done cleanly.');

  const pending = stream.next();
  host.dispose();
  assert.equal((await pending).done, true, 'disposing host must terminate active remote streams');
});
