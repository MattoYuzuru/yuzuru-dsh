import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, createAgentFactoryRuntime } from '../index.js';
import { ARMED_SECTION_NAME, BASELINE_SECTION_NAME } from '../core/agent/prompt-section.js';
import { DomainFactoryRepository } from '../core/storage/domain-repository.js';
import { API_ROUTES } from '../core/transport/http-controller.js';

// A domain name stays reserved until close. Reads are synchronous; close
// rejects new writes but drains already admitted writes before freeing it.
function storageFixture() {
  const tables = { preferences: new Map(), runs: new Map(), blueprints: new Map() };
  const state = { tables, closes: 0, reads: 0, late: [], beforePut: null, beforeClose: null, readError: null };
  let reserved = false;
  state.open = async ({ name }) => {
    if (reserved) throw Error(`domain '${name}' is already open`);
    reserved = true;
    let closing = false, closed = false, chain = Promise.resolve();
    function check(op) {
      if (closed || (closing && op === 'put')) {
        state.late.push(op);
        throw Error(`domain '${name}' is closed`);
      }
    }
    return {
      table(key) {
        const table = tables[key];
        return {
          keys() { check('keys'); return table.keys(); },
          get(id) {
            check('get');
            state.reads++;
            if (state.readError) throw state.readError;
            return table.get(id);
          },
          async put(id, value) {
            check('put');
            const write = chain.then(async () => {
              await state.beforePut?.(key, id, value);
              table.set(id, structuredClone(value));
            });
            chain = write.catch(() => {});
            return write;
          },
        };
      },
      async close() {
        state.closes++;
        closing = true;
        await chain;
        await state.beforeClose?.();
        reserved = false;
        closed = true;
      },
    };
  };
  return state;
}

async function mount(storage = storageFixture(), agent = { id: 'existing-root' }, overrides = {}) {
  const prompts = new Map(), routes = new Map(), tools = new Map(), commands = new Map();
  const register = (map, key, value) => { map.set(key, value); return () => map.delete(key); };
  const ctx = {
    get(key) { return this[key]; },
    storageDomain: storage,
    subagents: { rootOf: () => agent },
    systemPrompt: { section: def => register(prompts, def.name, def.text) },
    commands: { register: def => register(commands, def.name, def.handler) },
    connection: { fetch: { register: route => register(routes, route.path, route.fetch) } },
    tools: { include(source) {
      const off = source.getAll(agent).map(def => register(tools, def.name, def.execute));
      return () => off.forEach(fn => fn());
    } },
  };
  const runtime = await createAgentFactoryRuntime(ctx, {}, {
    catalogService: { listCatalog: async () => ({}) },
    orchestrator: { synthesizePlan: async () => { throw Error('unexpected planner'); } },
    executor: {}, intakeEngine: {}, ...overrides,
  });
  runtime.service.inspectWorkspaceContext = async () => { throw Error('unexpected workspace inspection'); };
  return { runtime, agent, storage, prompts, routes, tools, commands };
}

test('root prompt reads only the live session mode, not durable storage, across remounts', async () => {
  const storage = storageFixture(), agent = { id: 'live' };
  const assembly = { toolStep: { agent, declarations: [{ name: 'factory_orchestrate' }] } };
  for (const armed of [true, false]) {
    const { runtime, prompts } = await mount(storage, agent);
    const render = prompts.get(ARMED_SECTION_NAME);
    try {
      const initialReads = storage.reads;
      assert.equal(render(assembly), '');
      assert.equal(storage.reads, initialReads);
      runtime.service.setSessionMode(null, { armed: true, qualityPreset: 'max' });
      assert.match(render(assembly), /qualityPreset="max"/);
      runtime.service.setSessionMode(agent.id, { armed, approvalMode: 'auto' });
      storage.readError = Error('storage failure');
      const before = storage.reads;
      const text = render(assembly);
      assert.equal(storage.reads, before);
      if (armed) assert.match(text, /approvalMode="auto"/);
      else assert.equal(text, '');
      assert.throws(() => runtime.service.getSettings(), /storage failure/);
    } finally {
      storage.readError = null;
      await runtime.dispose();
    }
  }
});

test('callbacks retained across unload cannot reach the old domain or emit old prompt text', async () => {
  const { runtime, agent, storage, prompts, routes, tools, commands } = await mount();
  const render = prompts.get(ARMED_SECTION_NAME), baseline = prompts.get(BASELINE_SECTION_NAME);
  const state = routes.get(API_ROUTES.STATE), command = commands.get('factory');
  const inspect = tools.get('factory_inspect');
  runtime.service.setSessionMode(agent.id, { armed: true });
  const assembly = { toolStep: { agent, declarations: [{ name: 'factory_orchestrate' }] } };
  assert.match(render(assembly), /ARMED/);
  await runtime.dispose();
  assert.deepEqual([prompts.size, routes.size, tools.size, commands.size], [0, 0, 0, 0]);
  assert.equal(render(assembly), '');
  assert.deepEqual(storage.late, []);
  assert.equal(baseline(assembly), '');
  assert.equal((await state(new Request('http://dsh.internal' + API_ROUTES.STATE))).status, 503);
  assert.match((await command({ agent, rawInput: 'status' })).text, /shutting down/);
  await assert.rejects(inspect({ target: 'runs' }, { agent }), /shutting down/);
  assert.deepEqual(storage.late, []);
});

test('teardown waits for admitted state reads, even when dispose is called twice', async () => {
  const catalog = Promise.withResolvers(), entered = Promise.withResolvers();
  const { runtime, storage, routes } = await mount(undefined, undefined, {
    catalogService: { listCatalog() { entered.resolve(); return catalog.promise; } },
  });
  const response = routes.get(API_ROUTES.STATE)(new Request('http://dsh.internal' + API_ROUTES.STATE));
  await entered.promise;
  const first = runtime.dispose(), second = runtime.dispose();
  let released = false;
  second.then(() => { released = true; });
  await new Promise(resolve => setImmediate(resolve));
  const early = { closed: storage.closes, released };
  catalog.resolve({});
  const result = await response;
  await Promise.all([first, second]);
  assert.deepEqual(storage.late, []);
  assert.deepEqual(early, { closed: 0, released: false });
  assert.equal(result.status, 200);
  assert.equal(storage.closes, 1);
});

test('a stalled request cannot hold unload forever or overwrite the next generation', async () => {
  const { runtime, storage, routes } = await mount();
  const body = Promise.withResolvers(), entered = Promise.withResolvers();
  const response = routes.get(API_ROUTES.SETTINGS)({
    method: 'POST',
    text() { entered.resolve(); return body.promise; },
  });
  await entered.promise;
  let timer;
  try {
    await Promise.race([
      runtime.dispose(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('unbounded drain')), 5000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  const next = await mount(storage);
  try {
    await next.runtime.service.updateSettings({ defaultQualityPreset: 'max' });
    body.resolve(JSON.stringify({ defaultQualityPreset: 'fast' }));
    const result = await response;
    assert.equal(result.status, 503);
    assert.equal((await result.json()).error.code, 'agent_factory/unavailable');
    assert.equal(next.runtime.service.getSettings().defaultQualityPreset, 'max');
    assert.deepEqual(storage.late, []);
  } finally {
    await next.runtime.dispose();
  }
});

for (const entry of ['tool', 'service']) test(`unload during initial foreground ${entry} write persists cancellation before close, without starting work`, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'af-lifecycle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { runtime, agent, tools, storage } = await mount();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const writes = [];
  let inspected = false;
  runtime.service.inspectWorkspaceContext = async () => { inspected = true; throw Error('unexpected inspection'); };
  storage.beforePut = async (key, id, value) => {
    if (key !== 'runs') return;
    writes.push(value.payload.status);
    entered.resolve();
    await release.promise;
  };
  const args = { objective: 'test', cwd: dir };
  const run = entry === 'tool'
    ? tools.get('factory_orchestrate')(args, { agent })
    : runtime.service.startOrchestratedRun({ ...args, sessionId: agent.id });
  const result = run.then(() => null, error => error);
  await entered.promise;
  const disposing = runtime.dispose();
  // One save outlives the ordinary two-second Host request drain.
  if (entry === 'tool') await new Promise(resolve => setTimeout(resolve, 2100));
  else await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  const error = await result;
  await disposing;
  assert.deepEqual(storage.late, []);
  assert.equal(inspected, false);
  assert.match(error.message, /shutting down/);
  assert.deepEqual(writes, ['planning', 'stopped']);
  assert.equal(storage.tables.runs.values().next().value.payload.status, 'stopped');
  assert.equal(storage.closes, 1);
});

test('a refused shutdown checkpoint reaches the foreground caller', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'af-lifecycle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { runtime, storage } = await mount();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  storage.beforePut = async (key, id, value) => {
    if (value.payload.status === 'stopped') throw Error('checkpoint refused');
    entered.resolve();
    await release.promise;
  };
  const run = runtime.service.startOrchestratedRun({ objective: 'test', cwd: dir });
  await entered.promise;
  const closing = runtime.dispose();
  release.resolve();
  await Promise.all([closing, assert.rejects(run, /checkpoint refused/)]);
  assert.equal(storage.closes, 1);
});

for (const fails of [false, true]) test(`apply disposer joins ${fails ? 'failed' : 'successful'} migration and close before remount`, async () => {
  const storage = storageFixture();
  storage.tables.preferences.set('settings', { schemaVersion: 1, payload: { defaultQualityPreset: 'max' } });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const closing = Promise.withResolvers(), releaseClose = Promise.withResolvers();
  storage.beforePut = async () => {
    entered.resolve();
    await release.promise;
    if (fails) throw Error('migration refused');
  };
  storage.beforeClose = async () => { closing.resolve(); await releaseClose.promise; };
  let off, registrations = 0;
  const starting = apply({
    storageDomain: storage,
    effect(setup) { off = setup(); },
    tools: { include() { registrations++; return () => {}; } },
  });
  await entered.promise;
  let released = false;
  const remount = Promise.resolve(off()).then(() => {
    released = true;
    return DomainFactoryRepository.open(storage);
  }).catch(error => error);
  await new Promise(resolve => setImmediate(resolve));
  const early = released;
  storage.beforePut = null;
  release.resolve();
  await closing.promise;
  await new Promise(resolve => setImmediate(resolve));
  const beforeClosed = released;
  releaseClose.resolve();
  if (fails) await assert.rejects(starting, /migration refused/);
  else await starting;
  const next = await remount;
  if (next instanceof Error) throw next;
  try {
    assert.equal(early, false);
    assert.equal(beforeClosed, false);
    assert.equal(registrations, 0);
    assert.equal(storage.closes, 1);
    assert.equal(next.getSettings().defaultQualityPreset, 'max');
  } finally {
    await next.close();
  }
});

test('failed settings migration releases the name and leaves the previous record retryable', async () => {
  const storage = storageFixture();
  const record = { schemaVersion: 1, payload: { defaultQualityPreset: 'max' } };
  storage.tables.preferences.set('settings', structuredClone(record));
  storage.beforePut = () => { throw Error('migration refused'); };
  await assert.rejects(DomainFactoryRepository.open(storage), /migration refused/);
  assert.equal(storage.closes, 1);
  assert.deepEqual(storage.tables.preferences.get('settings'), record);
  storage.beforePut = null;
  const reopened = await DomainFactoryRepository.open(storage);
  assert.equal(reopened.getSettings().defaultQualityPreset, 'max');
  await reopened.close();
});
