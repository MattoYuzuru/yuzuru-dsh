/** Run with node --test, setting DSH_SDK_DIR to the unpacked DSH node_modules/@deepseek-ai path. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { registerFactoryTools } from '../core/agent/tools.js';
import { FactoryService } from '../core/service/factory-service.js';
import { InMemoryFactoryRepository } from '../core/storage/repository.js';

const sdk = name => import(pathToFileURL(join(process.env.DSH_SDK_DIR, name, 'lib/index.js')));
const { Context } = await sdk('cordis');
const { LocalJobRegistry } = await sdk('dsh-jobs-local');
const { ToolsService } = await sdk('dsh-tools');
const { NativeToolRegistry } = await import(pathToFileURL(join(process.env.DSH_SDK_DIR, 'dsh-tools/lib/pipeline.js')));

test('native DSH JobRegistry: session fence, cancellation during approval, restart and disposal', { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-factory-jobs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ctx = new Context();
  const events = [];
  const calls = [];
  const owner = { id: 'alice', ctx, session: { append(type, data) {
    events.push(type);
    if (type === 'job/registered') calls.push(data.toolCall);
  } } };
  ctx.provide('agents');
  ctx.set('agents', { get: id => id === owner.id ? owner : undefined });
  const jobs = new LocalJobRegistry(ctx, {
    maxConcurrentJobsPerOwner: 1, retainBytes: 512, settledRetainBytes: 512, pumpPollMs: 10,
  });
  const service = new FactoryService({
    ctx, jobs, repository: new InMemoryFactoryRepository(),
    catalogService: { listCatalog: async () => ({}) },
    narratorService: { renameSessionForRun: async () => ({}) },
    orchestrator: {
      synthesizePlan: async () => ({
        graph: { nodes: [{ id: 'planner', role: 'orchestrator', status: 'pending', dependsOn: [] }], edges: [] },
        rationale: 'review', catalog: {},
      }),
    },
  });
  service.inspectWorkspaceContext = async cwd => ({ gitRoot: cwd, isGitRepo: false });
  const input = {
    sessionId: 'alice', objective: 'private objective', cwd: dir, approvalMode: 'review', awaitCompletion: false,
  };
  await assert.rejects(service.startOrchestratedRun(input), err => err.code === 'JOB_CONTROLLER_UNAVAILABLE');
  assert.equal(service.repository.listRuns().length, 0);
  const off = jobs.attachController('test');
  t.after(() => off());
  const requested = Promise.withResolvers();
  service.eventBus.subscribe(event => {
    if (event.type === 'run:updated' && event.payload?.run?.status === 'awaiting-approval') requested.resolve();
  });
  const run = await service.startOrchestratedRun(input);
  await requested.promise;
  assert.equal(jobs.list().length, 0);
  assert.equal(jobs.list('bob').length, 0);
  assert.equal(jobs.list('alice').length, 1);
  const [job] = jobs.list('alice');
  assert.equal(job.status, 'running');
  assert.equal(job.kind, 'factory');
  assert.throws(() => jobs.kill(job.id, 'bob'), err => err.code === 'JOB_FOREIGN_SESSION');
  assert.equal(jobs.kill(job.id, 'alice', 'Stop review'), 'requested');
  assert.equal((await jobs.wait(job.id, 1000, 'alice')).status, 'killed');
  assert.equal(service.getRun(run.id).status, 'cancelled');
  // Register against DSH's actual scoped tools service, then drive a model restart.
  ctx.provide('systemPrompt');
  ctx.set('systemPrompt', { tools() {} });
  const tools = new ToolsService(ctx);
  tools.setRoot(new NativeToolRegistry());
  const child = { id: 'child' };
  const foreign = { id: 'bob' };
  const subagents = { rootOf: agent => agent === child ? owner : agent };
  const unmount = registerFactoryTools({ tools, subagents }, service);
  assert.equal(tools.getAll().length, 3);
  assert.equal(tools.getAll(owner).length, 3);
  assert.equal(tools.getAll(child).length, 0);
  assert.equal(tools.get('factory_control', child), undefined);
  const control = tools.get('factory_control', owner);
  const inspect = tools.get('factory_inspect', owner);
  const args = { action: 'restart_run', runId: run.id, mode: 'from_scratch', approvalMode: 'review' };
  await assert.rejects(control.execute(args, { agent: child }), /root session/);
  await assert.rejects(control.execute(args, { agent: foreign }), /not found/);
  assert.deepEqual(await inspect.execute({ target: 'runs' }, { agent: foreign }), { runs: [] });
  assert.deepEqual(await inspect.execute({ target: 'active' }, { agent: foreign }), { active: null });
  assert.match((await inspect.execute({ target: 'run', runId: run.id }, { agent: foreign })).error, /not found/);
  const toolCall = { callId: 'call-one', rootCallId: 'call-parent' };
  await control.execute(args, { agent: owner, ...toolCall });
  assert.deepEqual(calls, [undefined, toolCall]);
  await unmount();
  assert.equal(tools.getAll(owner).length, 0);
  assert.equal(jobs.list('alice').length, 2);
  assert.equal(jobs.list('alice')[1].status, 'running');
  await service.dispose();
  assert.equal(jobs.list('alice')[1].status, 'killed');
  assert.deepEqual(events, ['job/registered', 'job/settled', 'job/registered', 'job/settled']);
});

test('DSH native scopes restrict inherited tools for research, external and read-only Agents', async () => {
  const { registerHooks } = await import('node:module');
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/schemastery') {
        return next(specifier, { ...context, parentURL: pathToFileURL(join(process.env.DSH_SDK_DIR, 'dsh-tools/package.json')).href });
      }
      return next(specifier, context);
    },
  });
  const { apply } = await import('../isolate-tools.js').finally(() => hooks.deregister());
  const { withResearchToolScope } = await import('../core/execution/tool-scope.js');
  const { createScope } = await sdk('dsh-scope');
  const ctx = new Context();
  ctx.provide('systemPrompt');
  ctx.set('systemPrompt', { tools() {} });
  const tools = new ToolsService(ctx);
  tools.setRoot(new NativeToolRegistry());
  const names = ['read', 'bash', 'web_search', 'mcp__telegram__read', 'mcp__github__read', 'subagent', 'factory_control'];
  tools.include({
    get: name => names.includes(name) ? { name } : undefined,
    getAll: () => names.map(name => ({ name })),
  });
  const check = async config => {
    const agent = {};
    const scope = createScope(ctx, agent);
    agent.ctx = scope.ctx;
    let onCreated;
    apply({ on(event, fn) { assert.equal(event, 'agent/created'); onCreated = fn; } }, config);
    try {
      onCreated({ agent });
      return tools.getAll(agent).map(tool => tool.name);
    } finally {
      await scope.dispose();
    }
  };
  const research = { mode: 'scoped-research', allow: ['read'] };
  assert.deepEqual(await check({ mode: 'allow', allow: [] }), []);
  assert.deepEqual(await check({ mode: 'allow', allow: ['read', 'unknown'] }), ['read']);
  assert.deepEqual(await check(research), ['read', 'web_search']);
  assert.deepEqual(await withResearchToolScope(['github'], () => check(research)), ['read', 'web_search', 'mcp__github__read']);
  assert.deepEqual(tools.getAll().map(tool => tool.name), names);
});
