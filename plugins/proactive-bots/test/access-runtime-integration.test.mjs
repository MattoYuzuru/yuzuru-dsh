import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProactiveBotsRuntime } from '../index.js';

const botId = 'bot_prime';
const app = 'org.example.TestNotes';
const device = { action: 'computer', bundleId: app };
const grant = { computerUse: { enabled: true, allowedBundleIds: [app] } };

async function setup(t, overrides = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-runtime-access-'));
  const routes = new Map(), tools = new Map();
  let time = Date.now();
  function register(registry, key) {
    return item => {
      const id = item[key];
      assert.equal(registry.has(id), false);
      registry.set(id, item);
      return () => registry.delete(id);
    };
  }
  const ctx = {
    connection: { fetch: { register: register(routes, 'path') } },
    tools: { register: register(tools, 'name') },
  };
  const ops = [];
  let active;
  t.after(async () => {
    await active?.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function open() {
    active = await createProactiveBotsRuntime(ctx, { dataDir }, {
      env: {}, dbPath: ':memory:', forensicJsonlPath: null, clock: () => new Date(time),
      computer: { async invoke({ operation }) {
        ops.push(operation);
        return { ok: true, apps: [app], buttons: ['Search'], accessibility: true };
      } }, ...overrides,
    });
    active.agentBotRegistry.set('worker', botId);
    return active;
  }
  const route = id => routes.get('/api/proactive-bots/' + id);
  const post = async (id, body, signal) => {
    const req = new Request('http://dsh.internal/api/proactive-bots/' + id,
      { method: 'POST', body: JSON.stringify(body), signal });
    const res = await route(id).fetch(req);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.json();
  };
  const pending = async () => post('trust', {
    action: 'permissions', botId, revision: (await active.repository.getBot(botId)).revision, patch: grant,
  });
  async function decide({ approvalId }) {
    const { stepUp } = await post('approvals', { action: 'request_step_up', approvalId });
    return post('approvals', { decision: 'approved', approvalId, stepUpToken: stepUp.stepUpToken });
  }
  const invoke = (args, exec = {}) => tools.get('bot_access').execute(args, { agentId: 'worker', ...exec });
  return { runtime: await open(), open, routes, route, post, tools, pending, decide, invoke, ops,
    advance(ms) { time += ms; } };
}

test('host startup rolls back all previously registered routes if a call route conflicts', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-runtime-registration-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const registered = new Map(), attempted = [];
  const ctx = { connection: { fetch: { register(route) {
    attempted.push(route.path);
    if (route.path.endsWith('/call/control')) throw new Error('registration conflict');
    registered.set(route.path, route);
    return () => registered.delete(route.path);
  } } } };
  await assert.rejects(createProactiveBotsRuntime(ctx, { dataDir }, {
    dbPath: ':memory:', forensicJsonlPath: null, env: {}, available: false,
  }), /registration conflict/);
  assert.ok(attempted.some(path => path.endsWith('/call/start')));
  assert.deepEqual([...registered.keys()], []);
});

test('permission step-up in the owner route controls the registered agent tool and a separate one-shot action', async t => {
  const f = await setup(t);
  const press = { ...device, operation: 'press', label: 'Search' };
  const status = () => f.invoke({ action: 'status' }, { readOnly: true });
  await assert.rejects(f.invoke({ action: 'status' }, { agentId: 'unbound' }));
  await assert.rejects(f.invoke(press));
  const pending = await f.pending();
  assert.equal(pending.executed, false);
  assert.equal((await f.pending()).approvalId, pending.approvalId);
  assert.equal((await f.post('approvals', { approvalId: pending.approvalId, decision: 'approved' })).ok, false);
  assert.deepEqual((await status()).access.computer.apps, []);
  const result = await f.decide(pending);
  assert.equal(result.applied, true);
  assert.equal(result.approval.applicationStatus, 'applied');
  assert.deepEqual((await status()).access.computer.apps, [app]);
  await assert.rejects(f.invoke(press, { readOnly: true }));
  await assert.rejects(f.invoke(press), /APP_READ_CONTROLS_FIRST/);
  assert.deepEqual(f.ops, []);
  const { buttons } = await f.invoke({ ...device, operation: 'controls' });
  assert.deepEqual(buttons, ['Search']);
  const action = await f.invoke(press);
  assert.equal(action.executed, false);
  assert.deepEqual(f.ops, ['controls']);
  assert.equal((await f.decide(action)).result.executed, true);
  assert.equal((await f.post('approvals', { decision: 'approved', approvalId: action.approvalId })).ok, false);
  await assert.rejects(f.invoke(press), /APP_READ_CONTROLS_FIRST/);
  assert.deepEqual(f.ops, ['controls', 'press']);
  assert.ok((await f.runtime.auditLedger.verifyChain()).valid);
});

test('expired or stale commands do not execute after revocation or a delayed owner decision', async t => {
  const f = await setup(t);
  const focus = { ...device, operation: 'focus' };
  assert.ok((await f.decide(await f.pending())).applied);
  const first = await f.invoke(focus);
  f.advance(121000);
  const expired = await f.post('approvals', { approvalId: first.approvalId, decision: 'approved' });
  assert.equal(expired.approval.status, 'expired');
  const second = await f.invoke(focus);
  const revision = (await f.runtime.repository.getBot(botId)).revision;
  assert.ok((await f.post('trust', { action: 'revoke', botId, revision, scope: 'computerUse' })).revoked);
  assert.equal((await f.decide(second)).ok, false);
  assert.equal((await f.runtime.repository.getApproval(second.approvalId)).applicationStatus, 'apply_failed');
  await assert.rejects(f.invoke(focus));
  assert.deepEqual(f.ops, []);
});

test('per-bot pause cancels a held controls read, releases input ownership and still permits revocation', { timeout: 3000 }, async t => {
  const started = Promise.withResolvers();
  const f = await setup(t, { computer: { async invoke(_item, signal) {
    started.resolve(signal);
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { ok: true, buttons: ['Stale button'] };
  } } });
  assert.ok((await f.decide(await f.pending())).applied);
  const read = assert.rejects(f.invoke({ ...device, operation: 'controls' }));
  const signal = await started.promise;
  assert.ok((await f.post('kill-switch', { action: 'pause_bot', botId })).paused);
  await read;
  assert.ok(signal.aborted);
  assert.equal(f.runtime.actuationGateway.computerUse.activeHolder, null);
  const revision = (await f.runtime.repository.getBot(botId)).revision;
  assert.ok((await f.post('trust', { action: 'revoke', botId, revision, scope: 'computerUse' })).revoked);
  assert.equal((await f.post('kill-switch', { action: 'resume_bot', botId })).paused, false);
  await assert.rejects(f.invoke({ ...device, operation: 'focus' }));
});

test('reset and hot shutdown cancel active feature handlers, discard late values and replace the old routes', { timeout: 3000 }, async t => {
  const entries = [];
  const f = await setup(t, { featureFactories: { performance: () => ({
    async handle({ body, signal }) {
      if (body.read) return { status: 'ready' };
      if (body.fail) throw new Error('test-private-provider-detail');
      const entered = entries.shift();
      entered.resolve(signal);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return { status: 'stale' };
    },
  }) } });
  const old = f.route('performance');
  const fail = await f.post('performance', { fail: true });
  assert.equal(fail.ok, false);
  assert.doesNotMatch(JSON.stringify(fail), /test-private-provider-detail/);
  for (const action of ['cancel', 'reset', 'dispose']) {
    const controller = new AbortController();
    const entered = Promise.withResolvers();
    entries.push(entered);
    const pending = f.post('performance', {}, controller.signal);
    const signal = await entered.promise;
    if (action === 'cancel') controller.abort();
    if (action === 'reset') assert.ok((await f.post('onboarding', { action })).reset);
    if (action === 'dispose') await f.runtime.dispose();
    const result = await pending;
    assert.equal(signal.aborted, true);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /stale/);
    if (action !== 'dispose') assert.equal((await f.post('performance', { read: true })).status, 'ready');
  }
  assert.equal(f.routes.size, 0);
  assert.equal(f.tools.size, 0);
  await f.open();
  assert.notEqual(f.route('performance'), old);
  assert.equal((await f.post('performance', { read: true })).status, 'ready');
  assert.equal((await old.fetch(new Request('http://dsh.internal/'))).ok, false);
});
