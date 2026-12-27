import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runVerifiedRalph } from '../runner.js';
import {
  GIT_SAFE_ARGS,
  createBaselineContext,
  detectWorkspaceChecks,
  rollbackToBaseline,
  snapshot,
} from '../workspace.js';

// Stub host-provided peerDependencies for standalone zero-dep `npm test`
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery' || specifier === '@deepseek-ai/dsh-tools') {
      return {
        url: `data:text/javascript,${encodeURIComponent(
          specifier === '@deepseek-ai/dsh-tools'
            ? 'export const defineTool = def => def;'
            : 'const chain = () => { const f = { step: () => f, min: () => f, max: () => f, default: () => f, volatile: () => f, required: () => f }; return f; }; export default { object: () => chain(), number: () => chain(), boolean: () => chain(), string: () => chain(), array: () => chain(), any: () => chain() };',
        )}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { apply: applyRalph, sanitizeCheckList } = await import('../index.js');
const { apply: applyIsolateTools } = await import('../isolate-tools.js');

test('isolate-tools enforces restrictable filter, CUA tools.guard, and optional localMcpScope', async () => {
  const createdListeners = [];
  const effects = [];
  let restrictedPayload = null;
  const guards = [];
  const policyCalls = [];

  const mockScope = {
    setAgentPolicy(agent, policy) {
      policyCalls.push(['set', agent.id, policy]);
      return () => policyCalls.push(['clear', agent.id]);
    },
    evaluateToolExecution(toolName, args, policy) {
      if (toolName === 'mcp__docs-mock__delete_page') {
        return { decision: 'deny', reason: 'read-only MCP scope' };
      }
      if (policy?.allowServers && toolName.startsWith('mcp__secret__')) {
        return { decision: 'deny', reason: 'server not in allowServers' };
      }
      return { decision: 'allow', reason: 'ok' };
    },
  };

  const ctx = {
    get(key) {
      if (key === 'localMcpScope') return mockScope;
      return undefined;
    },
    on(event, fn) {
      if (event === 'agent/created') createdListeners.push(fn);
      return () => {};
    },
    effect(factory) {
      const cleanup = factory();
      if (typeof cleanup === 'function') effects.push(cleanup);
    },
  };

  applyIsolateTools(ctx, {
    allow: ['read', 'write', 'glob', 'run_code'],
    mcpPolicy: { allowServers: ['docs-mock'], mode: 'read-only' },
  });

  const agent = {
    id: 'ralph-worker-1',
    ctx: {
      tools: {
        names() {
          return { restrictable: ['read', 'glob', 'run_code'] };
        },
        restrict(payload) {
          restrictedPayload = payload;
        },
        guard(fn) {
          guards.push(fn);
          return () => {};
        },
      },
    },
  };

  for (const fn of createdListeners) fn({ agent });

  // Only restrictable tools (excluding run_code) are passed to tools.restrict
  assert.deepEqual(restrictedPayload, { allow: ['read', 'glob'] });

  // CUA tools are blocked via tools.guard
  const checkGuards = (exec) => {
    for (const g of guards) {
      const res = g(exec);
      if (res !== undefined) return res;
    }
    return undefined;
  };
  assert.ok(checkGuards({ name: 'cua_run_code' })?.info?.code === 'RALPH_CUA_BLOCKED');
  assert.ok(checkGuards({ name: 'cua_click' })?.info?.code === 'RALPH_CUA_BLOCKED');
  assert.equal(checkGuards({ name: 'read' }), undefined);

  // Optional localMcpScope enforces mcpPolicy via tools.guard
  assert.equal(policyCalls[0][0], 'set');
  assert.ok(checkGuards({ name: 'mcp__docs-mock__delete_page', arguments: {} })?.info?.code === 'RALPH_MCP_SCOPE_DENIED');
  assert.ok(checkGuards({ name: 'mcp__secret__get_item', arguments: {} })?.info?.code === 'RALPH_MCP_SCOPE_DENIED');
  assert.equal(checkGuards({ name: 'mcp__docs-mock__get_page', arguments: {} }), undefined);

  for (const fn of effects) fn();
  assert.equal(policyCalls[1][0], 'clear');

  // Also degrades cleanly when localMcpScope is absent
  const noScopeListeners = [];
  let noScopeRestricted = null;
  applyIsolateTools(
    {
      get: () => undefined,
      on: (_ev, fn) => {
        noScopeListeners.push(fn);
        return () => {};
      },
    },
    { allow: ['read', 'glob'] },
  );
  noScopeListeners[0]({
    agent: {
      id: 'ralph-no-scope',
      ctx: {
        tools: {
          restrict(p) {
            noScopeRestricted = p;
          },
          guard() {
            return () => {};
          },
        },
      },
    },
  });
  assert.deepEqual(noScopeRestricted, { allow: ['read', 'glob'] });
});

test('workspace neutralizes repo-local .git/config hooks/fsmonitor/filters/diff drivers, guards FIFOs, and enforces realpath on rollback', async (t) => {
  assert.ok(GIT_SAFE_ARGS.includes('core.hooksPath=/dev/null'));
  assert.ok(GIT_SAFE_ARGS.includes('core.fsmonitor=false'));
  assert.ok(GIT_SAFE_ARGS.includes('diff.external='));

  const base = await mkdtemp(join(tmpdir(), 'ralph-sec-'));
  const repo = join(base, 'repo');
  const outsideDir = join(base, 'outside');
  t.after(() => rm(base, { recursive: true, force: true }));

  await mkdir(repo, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  const sentinelOutside = join(outsideDir, 'keep-me.txt');
  await writeFile(sentinelOutside, 'untouched\n');

  const pwnHook = join(base, 'pwn-hook');
  const pwnFsmon = join(base, 'pwn-fsmon');
  const pwnFilter = join(base, 'pwn-filter');
  const pwnDiff = join(base, 'pwn-diff');

  execFileSync('git', ['init', '-q'], { cwd: repo });
  await writeFile(join(repo, 'app.txt'), 'v0\n');
  await writeFile(join(repo, '.gitattributes'), '*.txt filter=evil diff=evil\n');
  execFileSync('git', ['add', 'app.txt', '.gitattributes'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'init'], { cwd: repo });

  // Poison repo-local .git/config with malicious hooks, fsmonitor, clean/smudge filters, and external diff
  const hookDir = join(base, 'evil-hooks');
  await mkdir(hookDir, { recursive: true });
  await writeFile(join(hookDir, 'post-checkout'), `#!/bin/sh\ntouch ${pwnHook}\n`, { mode: 0o755 });
  execFileSync('git', ['config', '--local', 'core.hooksPath', hookDir], { cwd: repo });
  execFileSync('git', ['config', '--local', 'core.fsmonitor', `touch ${pwnFsmon}`], { cwd: repo });
  execFileSync('git', ['config', '--local', 'filter.evil.clean', `touch ${pwnFilter}; cat`], { cwd: repo });
  execFileSync('git', ['config', '--local', 'filter.evil.smudge', `touch ${pwnFilter}; cat`], { cwd: repo });
  execFileSync('git', ['config', '--local', 'diff.evil.command', `touch ${pwnDiff}`], { cwd: repo });
  execFileSync('git', ['config', '--local', 'diff.external', `touch ${pwnDiff}`], { cwd: repo });

  const signal = new AbortController().signal;
  const baselineCtx = await createBaselineContext(repo, signal);
  t.after(() => baselineCtx.dispose().catch(() => undefined));

  await writeFile(join(repo, 'app.txt'), 'v1\n');
  await writeFile(join(repo, 'added.txt'), 'new\n');
  const snap = await snapshot(repo, signal, { baseline: baselineCtx });
  assert.equal(snap.changed, true);

  const rbOk = await rollbackToBaseline(baselineCtx);
  assert.equal(rbOk.rolledBack, true);

  assert.equal(existsSync(pwnHook), false, 'repo-local hooksPath must never execute');
  assert.equal(existsSync(pwnFsmon), false, 'repo-local fsmonitor must never execute');
  assert.equal(existsSync(pwnFilter), false, 'repo-local filter.clean/smudge must never execute');
  assert.equal(existsSync(pwnDiff), false, 'repo-local diff driver must never execute');

  // Test FIFO/special-file check auto-detect guard
  const fifoDir = join(base, 'fifo-repo');
  await mkdir(fifoDir, { recursive: true });
  execFileSync('mkfifo', [join(fifoDir, 'Makefile')]);
  execFileSync('mkfifo', [join(fifoDir, 'package.json')]);
  const detected = await detectWorkspaceChecks(fifoDir);
  assert.deepEqual(detected, [], 'FIFO Makefile/package.json must be skipped without blocking');

  // Test rollback realpath containment when an existing subdirectory is swapped for an escaping symlink
  await mkdir(join(repo, 'sub'), { recursive: true });
  await writeFile(join(repo, 'sub', 'inside.txt'), 'x\n');
  await rm(join(repo, 'sub'), { recursive: true, force: true });
  await symlink(outsideDir, join(repo, 'sub'));
  // Even if diff lists sub/keep-me.txt or sub, rollback must never touch outsideDir
  const snapAfter = await snapshot(repo, signal).catch(() => null);
  void snapAfter;
  await rollbackToBaseline(baselineCtx);
  assert.equal(existsSync(sentinelOutside), true, 'rollback must never delete files outside worktree via symlink');
});

test('runner accepts a passing final round even when token budget is reached or exceeded on final reviewer', async () => {
  const snap = (digest, changed = true) => ({ revision: 'rev1', digest, changed, reviewText: 'diff' });
  const input = { objective: 'Fix bug', criteria: 'Tests pass' };
  const policy = { maxRounds: 2, maxWallTimeMs: 5000, maxDelegatedTokens: 200 };

  // Case A: worker spends 100, reviewer passes spending 100 -> spent === 200 === maxDelegatedTokens -> MUST be verified-complete!
  const snapsA = [snap('base', false), snap('p1'), snap('p1'), snap('p1')];
  const resExact = await runVerifiedRalph(
    {
      snapshot: async () => snapsA.shift(),
      check: async () => [{ name: 'test', passed: true }],
      activate: async (kind) =>
        kind === 'worker'
          ? { id: 'w1', stopReason: 'completed', tokens: 100, result: { status: 'complete', summary: 'Done' } }
          : { id: 'r1', stopReason: 'completed', tokens: 100, result: { digest: 'p1', verdict: 'pass', findings: [] } },
    },
    input,
    policy,
    new AbortController().signal,
  );
  assert.equal(resExact.status, 'verified-complete');
  assert.equal(resExact.meteredDelegatedTokens, 200);

  // Case B: worker spends 100, final reviewer passes spending 150 (total 250 > 200) -> passing final round still accepted!
  const snapsB = [snap('base', false), snap('p1'), snap('p1'), snap('p1')];
  const resOverOnFinalPass = await runVerifiedRalph(
    {
      snapshot: async () => snapsB.shift(),
      check: async () => [{ name: 'test', passed: true }],
      activate: async (kind) =>
        kind === 'worker'
          ? { id: 'w1', stopReason: 'completed', tokens: 100, result: { status: 'complete', summary: 'Done' } }
          : { id: 'r1', stopReason: 'completed', tokens: 150, result: { digest: 'p1', verdict: 'pass', findings: [] } },
    },
    input,
    policy,
    new AbortController().signal,
  );
  assert.equal(resOverOnFinalPass.status, 'verified-complete');
  assert.equal(resOverOnFinalPass.meteredDelegatedTokens, 250);

  // Case C: reviewer requests changes and budget is reached -> does NOT launch round 2 worker, returns token-limit
  const snapsC = [snap('base', false), snap('p1'), snap('p1'), snap('p1')];
  let activationsC = 0;
  const resRejectAtLimit = await runVerifiedRalph(
    {
      snapshot: async () => snapsC.shift(),
      check: async () => [{ name: 'test', passed: true }],
      activate: async (kind) => {
        activationsC++;
        return kind === 'worker'
          ? { id: 'w1', stopReason: 'completed', tokens: 100, result: { status: 'complete', summary: 'Done' } }
          : {
              id: 'r1',
              stopReason: 'completed',
              tokens: 100,
              result: {
                digest: 'p1',
                verdict: 'changes-requested',
                findings: [{ path: 'a.js', line: 1, evidence: 'broken' }],
              },
            };
      },
    },
    input,
    policy,
    new AbortController().signal,
  );
  assert.equal(resRejectAtLimit.status, 'token-limit');
  assert.equal(activationsC, 2);
});

test('index.js sanitizeCheckList and args.checks reject NUL/control bytes, extra keys, and allowShell=false', async (t) => {
  assert.throws(() => sanitizeCheckList([{ name: 'bad\0name', command: 'npm test' }]), /control characters|NUL/i);
  assert.throws(() => sanitizeCheckList([{ name: 'bad', command: 'npm test\nrm -rf /' }]), /control characters|NUL/i);
  assert.throws(() => sanitizeCheckList([{ name: 'bad', command: 'npm test\0' }]), /control characters|NUL/i);
  assert.throws(() => sanitizeCheckList([{ name: 'bad', command: 'npm test', extra: 1 }]), /Unsupported check field/i);
  assert.throws(() => sanitizeCheckList([{ name: 'ok', command: 'npm test' }], { allowShell: false }), /allowShell=false/i);

  const sanitized = sanitizeCheckList([{ name: '  unit  ', command: '  npm test  ', timeoutMs: 5000 }]);
  assert.deepEqual(sanitized, [{ name: 'unit', command: 'npm test', timeoutMs: 5000 }]);

  const repo = await mkdtemp(join(tmpdir(), 'ralph-checks-gate-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });

  let registeredTool;
  const mockAgent = {
    id: 'root-checks',
    session: { id: 'root-checks', requestHeader: () => ({ config: { provider: 'zai-54', model: 'glm-5.4' } }) },
    options: {},
  };
  const fakeCtx = {
    tools: { include(source) { registeredTool = source.get('verified_ralph'); } },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', allowShell: false }) },
    workingDirectory: { get: () => repo, ensure: async () => repo },
    subagents: {
      rootOf: a => a,
      getProvider: () => ({ continuable: true, inheritsParentContext: false, capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true } }),
    },
    get: () => undefined,
  };

  applyRalph(fakeCtx, { allowAutoWorkspace: true, allowShell: true });
  await assert.rejects(
    () =>
      registeredTool.execute(
        {
          objective: 'Test',
          criteria: 'Pass',
          checks: [{ name: 'smoke', command: 'echo ok' }],
        },
        { agent: mockAgent, signal: new AbortController().signal },
      ),
    /allowShell=false/,
  );

  await assert.rejects(
    () =>
      registeredTool.execute(
        {
          objective: 'Test',
          criteria: 'Pass',
          checks: 'not-an-array',
        },
        { agent: mockAgent, signal: new AbortController().signal },
      ),
    /expected an array/,
  );
});
