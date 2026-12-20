import test from 'node:test';
import assert from 'node:assert/strict';
import { FactoryJobs } from '../core/service/jobs.js';
import { FactoryService } from '../core/service/factory-service.js';
import { InMemoryFactoryRepository } from '../core/storage/repository.js';

function setup() {
  const agent = { id: 'alice' };
  const ctx = { agents: { get: id => id === agent.id ? agent : undefined } };
  const started = [];
  const jobs = {
    start(spec) {
      const job = { id: 'factory-' + started.length, spec, ...spec.run({}) };
      started.push(job);
      return job.id;
    },
  };
  return { ctx, started, jobs, agent, bridge: new FactoryJobs(ctx, jobs) };
}

test('one session-owned job tracks planning through cleanup, cancellation is idempotent', async () => {
  const { ctx, jobs, started } = setup();
  const planning = Promise.withResolvers();
  const release = Promise.withResolvers();
  const service = new FactoryService({
    ctx, jobs, repository: new InMemoryFactoryRepository(),
    catalogService: {},
    orchestrator: {
      async synthesizePlan({ signal }) {
        planning.resolve(signal);
        await release.promise;
        signal.throwIfAborted();
      },
    },
  });
  service.inspectWorkspaceContext = async cwd => ({ gitRoot: cwd });
  const result = await service.startOrchestratedRun({ sessionId: 'alice', objective: 'private', awaitCompletion: false });
  assert.equal(result.status, 'planning');
  const signal = await planning.promise;
  assert.equal(started.length, 1);
  const [job] = started;
  assert.equal(job.spec.owner, 'alice');
  assert.equal(job.spec.kind, 'factory');
  assert.equal(job.spec.label, 'Agent Factory ' + result.id);
  let settled = false;
  job.done.then(() => { settled = true; });
  job.cancel('via DSH');
  job.cancel('second cancellation');
  assert.equal(signal.reason.message, 'via DSH');
  await Promise.resolve();
  assert.equal(settled, false);
  release.resolve();
  assert.deepEqual(await job.done, { status: 'killed' });
  assert.equal(service.getRun(result.id).status, 'stopped');
  assert.equal(service.activePromises.size, 0);
  await service.dispose();
});

test('preflight failure cannot orphan a run and a foreground agent is never double counted', async () => {
  const { ctx, jobs } = setup();
  let calls = 0;
  jobs.start = () => { calls++; throw Error('job limit'); };
  const service = new FactoryService({
    ctx, jobs, repository: new InMemoryFactoryRepository(), catalogService: {},
    orchestrator: { async synthesizePlan() { throw Error('planner failed'); } },
  });
  service.inspectWorkspaceContext = async cwd => ({ gitRoot: cwd });
  const opts = { sessionId: 'alice', objective: 'test' };
  await assert.rejects(service.startOrchestratedRun({ ...opts, awaitCompletion: false }), /job limit/);
  assert.equal(service.repository.listRuns().length, 0);
  await assert.rejects(service.startOrchestratedRun({ ...opts, awaitCompletion: true }), /planner failed/);
  assert.equal(calls, 1);
  await service.dispose();
});

test('resumes the exact owner, refuses unavailable owners, never detaches a named job', async () => {
  const { bridge, ctx, started } = setup();
  ctx.sessionController = { resolveAgent: async id => id === 'bob' ? { agent: { id } } : { error: 'unknown' } };
  await assert.rejects(bridge.launch({ id: 'x', sessionId: 'missing' }, () => assert.fail()), /owner/);
  await bridge.launch({ id: 'x', sessionId: 'bob' }, ({ parent }) => {
    assert.equal(parent.id, 'bob');
    return { finished: Promise.resolve({ status: 'completed' }) };
  });
  assert.equal(started.length, 1);
  assert.equal(started[0].spec.owner, 'bob');
  assert.deepEqual(await started[0].done, { status: 'completed' });
  await bridge.dispose();
});

test('admission collision, startup cancellation, teardown, and late producer failures', async () => {
  const { bridge, started, jobs } = setup();
  const run = { id: 'x', sessionId: 'alice' };
  const original = jobs.start;
  jobs.start = spec => {
    const id = original(spec);
    started[0].cancel();
    return id;
  };
  await assert.rejects(bridge.launch(run, () => assert.fail()), /cancelled/);
  assert.deepEqual(await started[0].done, { status: 'killed' });
  await bridge.drain('x');
  jobs.start = original;
  const failed = Promise.withResolvers();
  await bridge.launch(run, () => ({ snapshot: {}, finished: failed.promise }));
  await assert.rejects(bridge.launch(run, () => assert.fail()), /already/);
  failed.reject(Error('internal detail'));
  assert.equal((await started[1].done).status, 'failed');
  await bridge.drain('x');
  await bridge.launch(run, ({ signal }) => ({
    finished: new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 'cancelled' }))),
  }));
  await bridge.dispose();
  assert.equal((await started[2].done).status, 'killed');
  await assert.rejects(bridge.launch(run, () => assert.fail()), /shutting down/);
  assert.equal(bridge.active.size, 0);
});

test('sessionless launch uses a dedicated anchor disposed only after DSH settlement', async () => {
  const { bridge, started, ctx, jobs } = setup();
  const states = [];
  ctx.agents.create = async ({ sessionId }) => ({
    agent: { id: sessionId },
    dispose() { states.push('disposed'); },
  });
  jobs.wait = async (id, _, owner) => {
    assert.equal(id, started[0].id);
    assert.equal(owner, started[0].spec.owner);
    await started[0].done;
    states.push('settled');
  };
  await bridge.launch({ id: 'private' }, ({ parent }) => {
    assert.match(parent.id, /^factory-anchor-private-/);
    return { finished: Promise.resolve({ status: 'completed' }) };
  });
  await bridge.drain('private');
  assert.deepEqual(states, ['settled', 'disposed']);
});

test('concurrent research activations never borrow MCP grants from another invocation', async () => {
  const { buildScopedResearchAllowList, withResearchToolScope } = await import('../core/execution/tool-scope.js');
  const get = () => buildScopedResearchAllowList({
    knownNames: ['read', 'web_search', 'mcp__telegram__read', 'mcp__github__read', 'subagent', 'run_code'],
    baseAllow: ['read', 'run_code', 'subagent'],
    deny: ['subagent'],
  });
  const result = await Promise.all(['telegram', 'github'].map(server =>
    withResearchToolScope([server], async () => {
      await new Promise(resolve => setImmediate(resolve));
      return get();
    })));
  assert.deepEqual(result, [
    ['read', 'web_search', 'mcp__telegram__read'],
    ['read', 'web_search', 'mcp__github__read'],
  ]);
  assert.deepEqual(get(), ['read', 'web_search']);
});
