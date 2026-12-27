import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { ENDPOINTS, strictObject } from '../runtime/service.js';
import { ANALYZER_PRESET } from '../runtime/analyzer.js';
import { routeHandler } from '../runtime/transport.js';
import { fakeReact } from './helpers-ui.js';

// Source-boundary VM tests deliberately replace runtime imports. They are NOT a deployed UI/CDP test.
// Shared Connection performs auth/origin/owner admission BEFORE these Fetch routes.
// This fixture does not pretend to verify that external framework fence.
async function rootFixture({ failRouteAt, failRemoval = false, healthAt = () => true } = {}) {
  const calls = { dispatch: [], health: 0, dispose: 0, domainClose: 0, presetRemove: 0, unregister: 0, routeRemoves: 0, registrations: [] };
  const api = {
    status: async () => ({ ready: true }), engine: { health: async () => { calls.health++; return { ready: healthAt(calls.health) }; } },
    globalHints: async () => [], dispose: async () => { calls.dispose++; },
    async dispatch(endpoint, payload, signal, caller) { signal.throwIfAborted(); calls.dispatch.push({ endpoint, payload, signal, caller }); if (payload?.fixtureError) throw Error('sensitive synthetic diagnostic'); return { fixture: true }; }
  };
  const effects = [], records = new Map(), routes = []; let tool;
  const ctx = {
    storageDomain: { async open() { return { table: () => ({ get: key => records.get(key), put: (key, value) => records.set(key, value) }), close: async () => { calls.domainClose++; } }; } },
    agentPresets: { register: async value => { calls.registrations.push(value); return async () => { calls.presetRemove++; }; } },
    effect(callback) { effects.push(callback()); },
    speechToText: { register(value) { calls.registrations.push(value); return async () => { calls.unregister++; }; } },
    connection: { fetch: { register(route) { if (routes.length + 1 === failRouteAt) throw Error('synthetic route registration failure'); routes.push(route); return async () => { calls.routeRemoves++; if (failRemoval) throw Error('synthetic route cleanup failure'); }; } }, rpc: { intercept() { assert.fail('Must not compete with Gateway RPC interceptor'); } } },
    tools: { register(value) { tool = value; return () => {}; } }
  };
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain });
  class Service { constructor(ctx, name) { ctx[name] = this; } }
  const context = vm.createContext({ Service, schema: chain, z: chain, defineDomain: value => value, domainTable: value => value, homedir: () => '/synthetic/home', join: (...values) => values.join('/'), createVoiceService: async () => api, ENDPOINTS, strictObject, ANALYZER_PRESET, routeHandler, AbortController, AbortSignal });
  const source = (await readFile(new URL('../index.js', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  vm.runInContext(`${source}\nglobalThis.tested = { apply, inject };`, context, { timeout: 1000 });
  let error; try { await context.tested.apply(ctx, {}); } catch (failure) { error = failure; }
  if (!failRouteAt && error) throw error;
  return { calls, routes, tool, ctx, error, dispose: async () => { for (const effect of effects) await effect?.(); } };
}
const envelope = (method = 'localVoice/status', payload = {}) => ({ type: 'client-request', rpcId: 'fixture-correlation-id', method, payload });
const request = (body = envelope(), options = {}) => new Request('http://synthetic.invalid/api/localVoice/status', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...options });

test('Host apply registers only exact Fetch routes and restricted tool without invoking recognizer/model', async t => {
  const f = await rootFixture(); t.after(() => f.dispose());
  assert.equal(f.calls.health, 1); assert.equal(f.calls.dispatch.length, 0); assert.equal(f.routes.length, ENDPOINTS.size);
  assert.deepEqual(f.routes.map(route => route.path).sort(), [...ENDPOINTS].map(endpoint => `/api/${endpoint}`).sort());
  assert.ok(f.routes.every(route => route.methods.length === 1 && route.methods[0] === 'POST' && route.requestBody === 'buffered'));
  assert.ok(!f.routes.some(route => route.path === '/api' || route.path.includes('*')));
  assert.equal(f.tool.name, 'voice_vocabulary'); assert.equal(f.tool.isConcurrencySafe({ action: 'get' }), true);
  assert.equal(f.calls.registrations[0].id, ANALYZER_PRESET); assert.equal(f.calls.registrations[0].plugins.length, 0);
});

test('Fetch carrier produces correlated server-response and scrubs unknown internal errors', async t => {
  const f = await rootFixture(); t.after(() => f.dispose()); const handler = f.routes.find(route => route.path.endsWith('/status')).fetch;
  const response = await handler(request()); const data = await response.json();
  assert.equal(data.type, 'server-response'); assert.equal(data.rpcId, 'fixture-correlation-id'); assert.equal(data.result.ok, true);
  assert.equal(f.calls.dispatch[0].caller.kind, 'ui');
  const failure = await (await handler(request(envelope('localVoice/status', { fixtureError: true })))).json();
  assert.equal(failure.result.ok, false); assert.equal(failure.result.error.code, 'voice/operation-failed'); assert.ok(!failure.result.error.message.includes('sensitive'));
});

test('Fetch carrier rejects method/content-type/envelope mismatches and bounded bodies before dispatch', async () => {
  let calls = 0; const handler = routeHandler({ dispatch: async () => { calls++; } }, 'localVoice/status');
  assert.throws(() => routeHandler({}, 'sessions/read'), /Unknown voice route/);
  assert.equal((await handler(new Request('http://synthetic.invalid/', { method: 'GET' }))).status, 404);
  assert.equal((await handler(request(envelope(), { headers: { 'content-type': 'text/plain' } }))).status, 415);
  for (const body of [[], {}, { ...envelope(), extra: true }, { ...envelope(), type: 'server-response' }, { ...envelope(), rpcId: '' }, { ...envelope(), method: 'localVoice/transcribe' }, { type: 'client-request', rpcId: 'x', method: 'localVoice/status' }]) assert.equal((await handler(request(body))).status, 400);
  assert.equal((await handler(request(envelope(), { body: '{invalid-json' }))).status, 400);
  assert.equal((await handler(request(envelope(), { headers: { 'content-type': 'application/json', 'content-length': String(6 * 1024 * 1024 + 1) } }))).status, 413);
  assert.equal((await handler({ method: 'POST', headers: new Headers({ 'content-type': 'application/json' }), text: async () => 'x'.repeat(6 * 1024 * 1024 + 1) })).status, 413);
  assert.equal(calls, 0);
});

test('Fetch cancellation is combined and tool dispatch retains only current agent scope', async t => {
  const f = await rootFixture(); t.after(() => f.dispose()); const handler = f.routes[0].fetch;
  const result = await (await handler(request(envelope(), { signal: AbortSignal.abort() }))).json();
  assert.equal(result.result.ok, false); assert.equal(f.calls.dispatch.length, 0);
  const exec = { agent: { id: 'synthetic-agent' }, signal: new AbortController().signal };
  await f.tool.execute({ action: 'propose', expectedRevision: 0, requestId: 'fixture-proposal', candidates: [{ canonical: 'Fixture' }] }, exec);
  const dispatch = f.calls.dispatch.at(-1);
  assert.equal(dispatch.endpoint, 'localVoice/dictionary'); assert.equal(dispatch.payload.operation, 'stage');
  assert.equal(dispatch.caller.kind, 'tool'); assert.equal(dispatch.caller.sessionId, exec.agent.id);
  await assert.rejects(f.tool.execute({ action: 'propose', global: true }, exec), /Unknown request field/);
  await assert.rejects(f.tool.execute({ action: 'get' }, { agent: null, signal: exec.signal }), /current agent scope/);
});

test('partial route registration failure rolls back provider, routes, preset, API and domain', async () => {
  const f = await rootFixture({ failRouteAt: 3 });
  assert.match(f.error.message, /route registration failure/); assert.equal(f.routes.length, 2);
  assert.equal(f.calls.routeRemoves, 2); assert.equal(f.calls.unregister, 1); assert.equal(f.calls.dispose, 1); assert.equal(f.calls.presetRemove, 1); assert.equal(f.calls.domainClose, 1);
  const response = await f.routes[0].fetch(request()); assert.equal(response.status, 503);
});

test('cleanup closes admission and drains an already admitted body read before domain shutdown', async () => {
  const f = await rootFixture(); const handler = f.routes[0].fetch; let releaseBody;
  const body = new Promise(resolve => { releaseBody = resolve; });
  const pending = handler({ method: 'POST', headers: new Headers({ 'content-type': 'application/json' }), signal: new AbortController().signal, text: () => body });
  let closed = false; const closing = f.dispose().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false); assert.equal(f.calls.dispose, 0); assert.equal(f.calls.domainClose, 0);
  assert.equal((await handler(request())).status, 503);
  releaseBody(JSON.stringify(envelope())); await pending; await closing;
  assert.equal(f.calls.dispatch.length, 0); assert.equal(f.calls.dispose, 1); assert.equal(f.calls.unregister, 1); assert.equal(f.calls.domainClose, 1);
  await f.dispose(); assert.equal(f.calls.domainClose, 1);
});

test('route cleanup failures are aggregated after remaining owned resources close', async () => {
  const f = await rootFixture({ failRemoval: true }); await assert.rejects(f.dispose(), /Voice plugin cleanup failed/);
  assert.equal(f.calls.routeRemoves, ENDPOINTS.size); assert.equal(f.calls.unregister, 1); assert.equal(f.calls.dispose, 1); assert.equal(f.calls.presetRemove, 1); assert.equal(f.calls.domainClose, 1);
});

test('generated Client evaluation, factory, apply, settings and activity mounts never touch microphone/model/history', async () => {
  const calls = { mic: 0, audio: 0, requests: [] }, slots = [], effects = [], { React, mount } = fakeReact();
  let module;
  const forbid = what => () => { throw Error(`Forbidden live ${what} in cold mount`); };
  const sandbox = vm.createContext({
    window: { __ModuleLoader__: { load(value) { assert.equal(module, undefined); module = value; } } },
    navigator: { mediaDevices: { getUserMedia() { calls.mic++; throw Error('Mic must be cold'); } } },
    AudioContext: class { constructor() { calls.audio++; throw Error('Decoder must be cold'); } },
    document: new Proxy({}, { get: forbid('DOM') }), fetch: forbid('fetch'), MediaRecorder: forbid('recorder'),
    AbortController, AbortSignal, DOMException, setTimeout, clearTimeout, crypto: { randomUUID: () => 'synthetic-id' }
  });
  vm.runInContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), sandbox, { timeout: 1000 });
  assert.equal(module.id, '@local/dsh-voice-whisper'); assert.equal(calls.mic, 0);
  const plugin = module.factory(name => { assert.equal(name, 'react'); return React; });
  const status = { settings: { revision: 0, providerId: 'whisper-local', language: 'ru', preset: 'Base', budget: {} }, model: { provider: 'fixture', model: 'fixture' },
    providers: [{ id: 'whisper-local', name: 'Fixture Whisper', languages: ['ru'] }], engine: { ready: true }, audio: { maxSeconds: 120 },
    presets: { Light: {}, Base: {}, Max: {} }, projects: [{ id: 'project-a', title: 'Fixture A', path: '/synthetic/project-a' }], currentProject: { id: 'project-a' }, activeJobs: [] };
  const ctx = {
    effect(fn) { effects.push(fn()); }, locale: { register: () => () => {} },
    pluginNavigation: { openBundle: forbid('navigation') },
    connection: { rpc: { async call(route, endpoint, request, signal) { calls.requests.push({ route, endpoint, request, signal }); assert.ok(['localVoice/status', 'localVoice/dictionary'].includes(endpoint)); return { ok: true, value: endpoint.endsWith('/status') ? status : { revision: 0, entries: [], journal: [] } }; } } },
    slots: { inject(name, factory) { factory(); }, register(spec, Component) { slots.push({ spec, Component }); return () => {}; } }
  };
  plugin.apply(ctx); assert.equal(slots.length, 5); assert.ok(slots.some(item => item.spec.name === 'shell.overlay'));
  assert.ok(slots.some(slot => slot.spec.name === 'sidebar.session.row.trailing'), 'Sidebar recording mark is not registered');
  const settings = slots.find(slot => slot.spec.name === 'plugins.bundle.config');
  const activity = slots.find(slot => slot.spec.name === 'conversation.input.activity');
  const mountedSettings = await mount(settings.Component, { ...settings.spec.inject(), t: key => key });
  const mountedActivity = await mount(activity.Component, { ...activity.spec.inject(), t: key => key, sessionId: 'synthetic-session', inputActions: { captureInsertion: forbid('editor capture'), insertText: forbid('editor insert') }, onActiveChange() {} });
  mountedActivity.unmount(); mountedSettings.unmount(); for (const dispose of effects.reverse()) await dispose?.();
  assert.equal(calls.mic, 0); assert.equal(calls.audio, 0);
  assert.ok(calls.requests.some(call => call.endpoint === 'localVoice/dictionary'));
  assert.ok(calls.requests.every(call => ['localVoice/status', 'localVoice/dictionary'].includes(call.endpoint)));
});

function findElement(tree, predicate) {
  if (!tree || typeof tree !== 'object') return undefined;
  if (predicate(tree)) return tree;
  for (const child of tree.children ?? []) { const found = findElement(child, predicate); if (found) return found; }
}
async function activityFixture(inserted = true) {
  const { React, mount } = fakeReact(); const slots = [], effects = [];
  let resolveResult, signal, entered;
  const result = new Promise(resolve => { resolveResult = resolve; });
  const invoked = new Promise(resolve => { entered = resolve; });
  const calls = { captures: 0, starts: 0, disposals: 0, inserts: [], send: 0 };
  class Capture {
    constructor(options) { this.options = options; calls.captures++; }
    async start() { calls.starts++; this.options.onState('recording'); }
    async stop() { return new Uint8Array([1, 2]); }
    async dispose() { calls.disposals++; }
  }
  const listener = { addEventListener() {}, removeEventListener() {} };
  const context = vm.createContext({ document: listener, window: listener, AbortController, setTimeout, clearTimeout, crypto: { randomUUID: () => 'fixture-id' } });
  const sources = [];
  for (const rel of ['../ui/composer.js', '../ui/settings.js', '../ui/module.js']) {
    sources.push((await readFile(new URL(rel, import.meta.url), 'utf8')).replace(/^export /gm, ''));
  }
  vm.runInContext(`${sources.join('\n')}\nglobalThis.make = createClientPlugin;`, context, { timeout: 1000 });
  const plugin = context.make(() => React, { en: {} }, { VoiceCapture: Capture, toBase64: () => 'synthetic-bytes' });
  const status = { currentProject: { id: 'project-a' }, settings: { providerId: 'whisper-local', language: 'ru' }, engine: { ready: true }, audio: { maxSeconds: 120 } };
  const ctx = { effect(fn) { effects.push(fn()); }, locale: { register: () => () => {} }, pluginNavigation: { openBundle() {} },
    connection: { rpc: { async call(route, endpoint, payload, requestSignal) { if (endpoint === 'localVoice/status') return { ok: true, value: status }; assert.equal(endpoint, 'localVoice/transcribe'); signal = requestSignal; entered(); return { ok: true, value: await result }; } } },
    slots: { inject(name, fn) { fn(); }, register(spec, Component) { slots.push({ spec, Component }); return () => {}; } } };
  plugin.apply(ctx); const slot = slots.find(item => item.spec.name === 'conversation.input.activity');
  const props = { ...slot.spec.inject(), sessionId: 'session-a', t: key => key, onActiveChange() {}, inputActions: { captureInsertion: () => ({ revision: 1 }), insertText(...args) { calls.inserts.push(args); return inserted; }, send() { calls.send++; throw Error('Must never send'); } } };
  const mounted = await mount(slot.Component, props);
  const click = async label => { const button = findElement(mounted.tree, node => node.type === 'button' && node.props['aria-label'] === label); assert.ok(button, `Missing ${label} button`); return button.props.onClick(); };
  return { mounted, props, calls, click, invoked, get signal() { return signal; }, resolveResult, async dispose() { mounted.unmount(); for (const cleanup of effects.reverse()) await cleanup?.(); } };
}

test('activity delivers a transcript finished after switching sessions to the original session without aborting it', async t => {
  const f = await activityFixture(); t.after(() => f.dispose());
  assert.equal(f.calls.captures, 0); await f.click('record'); await f.mounted.update();
  const stopping = f.click('stop'); await f.invoked;
  await f.mounted.update({ ...f.props, sessionId: 'session-b', inputActions: { captureInsertion: () => ({ revision: 9 }), insertText() { throw Error('Visible session must not receive the dictation'); } } }); assert.equal(f.signal.aborted, false);
  f.resolveResult({ project: { id: 'project-a' }, text: 'synthetic late transcript', rawText: 'synthetic' }); await stopping;
  assert.equal(f.calls.inserts.length, 1); assert.equal(f.calls.inserts[0][0], 'synthetic late transcript'); assert.equal(f.calls.send, 0); assert.ok(f.calls.disposals >= 1);
});

test('activity inserts at fresh cursor when draft changes mid-dictation and never renders a review panel or auto-sends', async t => {
  const f = await activityFixture(false); t.after(() => f.dispose());
  await f.click('record'); await f.mounted.update(); const stopping = f.click('stop'); await f.invoked;
  f.resolveResult({ project: { id: 'project-a' }, text: 'review this fixture', rawText: 'review' }); await stopping; await f.mounted.update();
  assert.equal(f.calls.inserts.length, 1); assert.equal(f.calls.send, 0);
  assert.equal(findElement(f.mounted.tree, node => node.type === 'textarea'), undefined);
});

test('generated Client contains current authored browser and UI sources', async () => {
  const generated = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  for (const source of ['runtime/browser.js', 'ui/composer.js', 'ui/settings.js', 'ui/module.js']) {
    const authored = (await readFile(new URL(`../${source}`, import.meta.url), 'utf8')).replace(/^export /gm, '');
    assert.ok(generated.includes(authored), `Stale generated client.js: rebuild after changing ${source}`);
  }
});

test('DSH 0.3 speech readiness coalesces probes and invalidates the snapshot on changes only', async t => {
  const f = await rootFixture({ healthAt: count => count === 1 || count === 4 });
  t.after(() => f.dispose());
  const preparation = f.calls.registrations[1].preparation;
  const phases = [];
  const off = preparation.subscribe(() => phases.push(preparation.snapshot().phase));
  preparation.prepare();
  preparation.prepare();
  await preparation.cancel();
  assert.equal(f.calls.health, 2);
  assert.deepEqual(phases, ['failed']);
  preparation.prepare();
  await preparation.cancel();
  assert.deepEqual(phases, ['failed']);
  off();
  preparation.prepare();
  await preparation.cancel();
  assert.equal(preparation.snapshot().phase, 'ready');
  assert.deepEqual(phases, ['failed']);
});
