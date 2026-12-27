import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBoostRuntime } from '../index.js';
import { runBoostLoop, classifyBoostMode } from '../core/engine/runner.js';
import { PROMPT_SECTION_ORDER, PROMPT_SECTION_TEXT } from '../core/agent/prompt-section.js';
import { executeBoostCommand } from '../core/agent/commands.js';
import {
  extractOutputTail,
  parseFencedJsonResult,
  prepareAgentOptionsDetailed,
  resolveOutputBudget,
} from '../core/helpers.js';
import {
  GIT_SAFE_ARGS,
  createBaselineContext,
  createWorkspaceBaselineContext,
  detectWorkspaceChecks,
  rollbackToBaseline,
  snapshotWithBaseline,
} from '../core/workspace/snapshot.js';
import { apply as applyIsolateTools } from '../isolate-tools.js';

function createTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'boost-test-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir });
  writeFileSync(join(dir, 'math.js'), 'export function add(a, b) { return a - b; }\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }));
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

function createMockHarness({ cwd, preset = 'standard', headless = false, parentRoute, providers = {}, onActivate } = {}) {
  const listeners = new Map();
  const includedRegistries = [];
  const promptSections = [];
  const registeredCommands = new Map();
  const httpRoutes = new Map();
  const createdAgents = [];
  const activations = [];

  const emit = (event, payload) => {
    for (const fn of listeners.get(event) ?? []) fn(payload);
  };

  const activeParentRoute = parentRoute ?? { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'medium' };
  const rootAgent = {
    id: 'root-agent-1',
    session: { id: 'root-session-1', header: { id: 'root-session-1', cwd, delegationDepth: 0 } },
    options: { ...activeParentRoute },
    model: { current: () => ({ ...activeParentRoute }) },
  };

  const toolsService = {
    include(reg) {
      includedRegistries.push(reg);
      return () => {
        const idx = includedRegistries.indexOf(reg);
        if (idx !== -1) includedRegistries.splice(idx, 1);
      };
    },
    getAll(scope) {
      return includedRegistries.flatMap(r => r.getAll(scope));
    },
    names(agent) {
      const known = new Set(this.getAll(agent).map(t => t.name));
      return { known, restrictable: new Set([...known, 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'cua_run_code', 'web_search', 'web_fetch']) };
    },
  };

  const llmService = {
    async listConfigurableProviders() {
      return Object.keys(providers);
    },
    async listModels(provider) {
      return (providers[provider] ?? []).map(m => (typeof m === 'string' ? { id: m } : m));
    },
    async resolveCallConfig({ provider, model }) {
      if (!providers[provider]) throw new Error(`Unknown provider ${provider}`);
      return { provider, model };
    },
    async resolveModelInfo(provider, model) {
      const found = (providers[provider] ?? []).find(m => (typeof m === 'string' ? m === model : m.id === model));
      return typeof found === 'object' ? found : { id: model, maxOutputTokens: 32_768, reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }], defaultEffort: 'medium' } };
    },
  };

  const subagentsService = {
    resolveMaxDepth: () => 2,
    rootOf: (agent) => (agent?.session?.header?.origin === 'subagent' ? rootAgent : agent),
    getProvider: (name) => (name === 'spawn'
      ? { name: 'spawn', continuable: true, inheritsParentContext: false, capabilities: { agentOptions: true, agentPreset: true, depthLimit: true } }
      : undefined),
    async startActivation(spec) {
      activations.push(spec);
      const childId = spec.childId || `child-${activations.length}`;
      const childRestrictions = [];
      const childGuards = [];
      const childAgent = {
        id: childId,
        session: { id: childId, header: { id: childId, cwd: spec.cwd, origin: 'subagent', delegationDepth: 1 } },
        options: { ...spec.agentOptions, subagentDepth: 1 },
        ctx: {
          tools: {
            names: () => ({
              restrictable: new Set(['read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'cua_run_code', 'web_search', 'web_fetch', 'boost_submit_report', 'boost_run']),
            }),
            restrict: r => childRestrictions.push(r),
            guard: g => { childGuards.push(g); return () => {}; },
          },
        },
      };
      createdAgents.push({ childAgent, childRestrictions, childGuards, spec });
      emit('agent/created', { agent: childAgent });
      return {
        childId,
        name: spec.label,
        result: onActivate ? onActivate({ spec, childAgent, tools: toolsService }) : { stopReason: 'completed', output: [{ type: 'text', text: '{"status":"complete","summary":"done"}' }] },
        async dispose() {
          emit('agent/disposed', { agent: childAgent });
        },
      };
    },
  };

  const services = new Map([
    ['tools', toolsService],
    ['llm', llmService],
    ['subagents', subagentsService],
    ['workingDirectory', { get: s => s?.header?.cwd ?? cwd, ensure: async a => a?.session?.header?.cwd ?? cwd }],
    ['sessionQuery', {
      async observeSession() {
        return {
          projections: { values: { tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50 } } },
          [Symbol.dispose]() {},
        };
      },
    }],
    ['sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', allowShell: true }) }],
    ['shell', {
      resolve: req => req,
      async execute(spec) {
        return {
          async result() {
            const { execSync } = await import('node:child_process');
            try {
              const out = execSync(spec.command, { cwd: spec.workdir, encoding: 'utf8', stdio: 'pipe' });
              return { exitCode: 0, timedOut: false, aborted: false, stdout: { text: out, truncated: false }, stderr: { text: '', truncated: false } };
            } catch (err) {
              return {
                exitCode: err.status ?? 1,
                timedOut: false,
                aborted: false,
                stdout: { text: String(err.stdout ?? ''), truncated: false },
                stderr: { text: String(err.stderr ?? err.message ?? ''), truncated: false },
              };
            }
          },
        };
      },
    }],
    ['systemPrompt', {
      section(def) {
        promptSections.push(def);
        return () => {
          const idx = promptSections.indexOf(def);
          if (idx !== -1) promptSections.splice(idx, 1);
        };
      },
    }],
    ['commands', {
      register(def) {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
    }],
    ['connection', {
      fetch: {
        register(route) {
          httpRoutes.set(route.path, route);
          return () => httpRoutes.delete(route.path);
        },
      },
    }],
  ]);

  if (!headless) {
    services.set('agentPresets', {
      composedPreset: () => preset,
      presetForSession: s => s?.header?.preset ?? preset,
    });
  }

  const ctx = {
    get: key => services.get(key),
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
  };

  return { ctx, rootAgent, services, promptSections, registeredCommands, httpRoutes, activations, createdAgents };
}

test('boost_run schema, omission of timeoutMs, host-plane scoping, and PTC + native prompt admission', async () => {
  const cwd = createTempRepo();
  try {
    const harness = createMockHarness({ cwd, preset: 'ptc' });
    const runtime = await createBoostRuntime(harness.ctx);
    const toolsSvc = harness.services.get('tools');

    const rootTools = toolsSvc.getAll(harness.rootAgent);
    assert.deepEqual(rootTools.map(t => t.name), ['boost_run']);
    const tool = rootTools[0];
    assert.equal(tool.timeoutMs, undefined);
    assert.equal(tool.output.schema.type, 'object');
    assert.equal(typeof tool.output.render, 'function');
    assert.equal(typeof tool.output.presentationMeta, 'function');

    // Hidden from child, chat, and minimal
    assert.equal(toolsSvc.getAll({ id: 'c1', session: { header: { origin: 'subagent', delegationDepth: 1, cwd } }, options: { subagentDepth: 1 } }).length, 0);
    for (const p of ['chat', 'minimal']) {
      assert.equal(toolsSvc.getAll({ id: p, session: { header: { preset: p, delegationDepth: 0, cwd } }, options: {} }).length, 0);
    }

    // systemPrompt.section order 2585 <= 120 tokens, native + PTC admission
    assert.equal(PROMPT_SECTION_ORDER, 2585);
    assert.equal(harness.promptSections[0].order, 2585);
    const words = PROMPT_SECTION_TEXT.trim().split(/\s+/).length;
    assert.ok(words <= 90, `baseline prompt too large (${words} words)`);
    assert.ok(harness.promptSections[0].text({ toolStep: { declarations: [{ name: 'boost_run' }] } }).includes('boost_run'));
    assert.ok(harness.promptSections[0].text({ toolStep: { declarations: [{ name: 'run_code' }] }, agent: harness.rootAgent }).includes('boost_run'));
    assert.equal(harness.promptSections[0].text({ toolStep: { declarations: [] }, agent: { id: 'x', session: { header: { preset: 'chat' } } } }), '');

    await runtime.dispose();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Phase 2 Break-It Challenger catches broken initial fix and triggers Improvement Worker -> verified-complete', async () => {
  const cwd = createTempRepo();
  try {
    let roundNum = 0;
    const harness = createMockHarness({
      cwd,
      headless: true, // No agentPresets
      providers: {
        openai: ['gpt-6.2-sol'],
        google: ['gemini-4-neon'],
      },
      async onActivate({ spec, childAgent, tools }) {
        const isChallenger = spec.label.includes('challenger');
        if (!isChallenger) {
          roundNum++;
          if (roundNum === 1) {
            // Broken initial fix: breaks negative numbers
            await writeFile(join(cwd, 'math.js'), 'export function add(a, b) { return Math.abs(a) + Math.abs(b); }\n');
            const submit = tools.getAll(childAgent).find(t => t.name === 'boost_submit_report');
            assert.ok(submit, 'child must see scoped boost_submit_report');
            await submit.execute({ status: 'complete', summary: 'Initial pass' }, { agent: childAgent });
            return { stopReason: 'completed', output: [{ type: 'text', text: 'submitted' }] };
          }
          // Improvement worker fixes it properly
          await writeFile(join(cwd, 'math.js'), 'export function add(a, b) { return a + b; }\n');
          return {
            stopReason: 'completed',
            output: [{ type: 'text', text: '```json\n{"status":"complete","summary":"Fixed add(a,b) for signed inputs"}\n```' }],
          };
        }

        // Challenger inspects prompt digest and checks whether Math.abs is still present
        const digestMatch = /Patch digest to echo exactly:\s*([a-f0-9]+)/i.exec(spec.prompt[0].text);
        const digest = digestMatch[1];
        const curCode = await readFile(join(cwd, 'math.js'), 'utf8');
        if (curCode.includes('Math.abs')) {
          return {
            stopReason: 'completed',
            output: [{
              type: 'text',
              text: JSON.stringify({
                digest,
                verdict: 'broken',
                findings: [{ path: 'math.js', line: 1, evidence: 'add(-2, 3) returns 5 instead of 1 due to Math.abs' }],
              }),
            }],
          };
        }
        return {
          stopReason: 'completed',
          output: [{ type: 'text', text: JSON.stringify({ digest, verdict: 'pass', findings: [] }) }],
        };
      },
    });

    const runtime = await createBoostRuntime(harness.ctx);
    const result = await runtime.service.runBoost({
      objective: 'Fix add(a, b) bug in math.js',
      parent: harness.rootAgent,
    });

    assert.equal(result.status, 'verified-complete');
    assert.equal(result.mode, 'deep-coder');
    assert.equal(result.phase, 3);
    assert.equal(result.rounds.length, 2);
    assert.equal(result.rounds[0].verdict, 'broken');
    assert.equal(result.rounds[1].verdict, 'pass');
    // Headless: no agentPreset passed; cross-family challenger selected google/gemini-4-neon
    assert.equal(harness.activations[0].agentPreset, undefined);
    assert.equal(harness.activations[1].agentOptions.provider, 'google');
    assert.equal(harness.activations[1].agentOptions.model, 'gemini-4-neon');

    // /boost status & HTTP /api/dsh-boost/runs
    const cmdStatus = await executeBoostCommand(runtime.service, { rawInput: 'status' });
    assert.equal(cmdStatus.kind, 'success');
    assert.ok(cmdStatus.text.includes('verified-complete'));
    const httpRes = await harness.httpRoutes.get('/api/dsh-boost/runs').fetch(new Request('http://dsh.internal/api/dsh-boost/runs'));
    const httpJson = await httpRes.json();
    assert.equal(httpJson.runs.length, 1);

    await runtime.dispose();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('DeepInvestigator read-only mode on non-Git workspace classifies accurately and blocks mutation tools', async () => {
  const nonGitDir = await mkdtemp(join(tmpdir(), 'boost-nongit-'));
  try {
    await writeFile(join(nonGitDir, 'notes.md'), '# Architecture\nBug is in module B.\n');
    const harness = createMockHarness({
      cwd: nonGitDir,
      providers: { openai: ['gpt-6.2-sol'] },
      async onActivate({ spec }) {
        if (spec.label.includes('challenger')) {
          const digest = /Digest to echo exactly:\s*([a-f0-9]+)/i.exec(spec.prompt[0].text)[1];
          return {
            stopReason: 'completed',
            output: [{ type: 'text', text: JSON.stringify({ digest, verdict: 'pass', findings: [] }) }],
          };
        }
        return {
          stopReason: 'completed',
          output: [{ type: 'text', text: '{"status":"complete","summary":"Root cause confirmed in notes.md:2"}' }],
        };
      },
    });

    assert.equal(classifyBoostMode('Analyze the root cause without modifying code'), 'deep-investigator');
    const runtime = await createBoostRuntime(harness.ctx);
    const result = await runtime.service.runBoost({
      objective: 'Root-cause analysis only without modifying files',
      parent: harness.rootAgent,
    });

    assert.equal(result.status, 'verified-complete');
    assert.equal(result.mode, 'deep-investigator');
    assert.equal(result.nonGitWorkspace, true);
    const investigatorCreated = harness.createdAgents[0];
    assert.ok(investigatorCreated.childGuards.some(g => g({ name: 'write' })?.info?.code === 'BOOST_READONLY_BLOCKED'));
    assert.ok(investigatorCreated.childGuards.some(g => g({ name: 'bash' })?.info?.code === 'BOOST_READONLY_BLOCKED'));

    await runtime.dispose();
  } finally {
    await rm(nonGitDir, { recursive: true, force: true });
  }
});

test('External agent-hub orchestrator falls back to healthy native route or fenced JSON without blocking', async () => {
  const cwd = createTempRepo();
  try {
    const harness = createMockHarness({
      cwd,
      parentRoute: { provider: 'agent-hub:codex', model: 'codex-cli' },
      providers: {
        'agent-hub:codex': [{ id: 'codex-cli', badge: { text: 'Agent' } }],
        'zai-54': [{ id: 'glm-5.4', maxOutputTokens: 32_768, reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'max' }], defaultEffort: 'low' } }],
      },
    });
    const detailed = await prepareAgentOptionsDetailed(harness.ctx, harness.rootAgent, 'worker', {}, new AbortController().signal);
    assert.equal(detailed.usedNativeFallbackForExternal, true);
    assert.equal(detailed.provider, 'zai-54');
    assert.equal(detailed.model, 'glm-5.4');

    // Even when NO native route exists, parseFencedJsonResult recovers structured output cleanly
    const parsed = parseFencedJsonResult('Here is the verdict:\n```json\n{"digest":"abc","verdict":"broken","findings":[{"path":"a.js","line":2,"evidence":"oops"}]}\n```', 'challenger');
    assert.equal(parsed.verdict, 'broken');
    assert.equal(parsed.findings[0].path, 'a.js');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Dirty-baseline Git snapshot, rollbackOnFailure, GIT_SAFE_ARGS, and isolate-tools invariants', async () => {
  const cwd = createTempRepo();
  try {
    // Dirty baseline WIP before Boost runs
    await writeFile(join(cwd, 'wip.txt'), 'user wip\n');
    const sig = new AbortController().signal;
    const baseCtx = await createBaselineContext(cwd, sig);
    assert.equal(baseCtx.baselineSnapshot.baselineDirty, true);

    // Worker adds a file and edits math.js
    await writeFile(join(cwd, 'math.js'), 'export const broken = true;\n');
    await writeFile(join(cwd, 'extra.txt'), 'temp\n');
    const snap1 = await snapshotWithBaseline(baseCtx, sig);
    assert.equal(snap1.changed, true);
    assert.ok(snap1.fileManifest.some(f => f.path === 'math.js'));
    assert.ok(snap1.fileManifest.some(f => f.path === 'extra.txt'));

    // Rollback restores worker delta while preserving user WIP!
    const rb = await rollbackToBaseline(baseCtx);
    assert.equal(rb.rolledBack, true);
    assert.equal(existsSync(join(cwd, 'extra.txt')), false);
    assert.equal(await readFile(join(cwd, 'wip.txt'), 'utf8'), 'user wip\n');
    await baseCtx.dispose();

    // GIT_SAFE_ARGS & check auto-detection
    assert.ok(GIT_SAFE_ARGS.includes('core.hooksPath=/dev/null'));
    const checks = await detectWorkspaceChecks(cwd);
    assert.equal(checks.length, 1);
    assert.equal(checks[0].name, 'npm test');

    // Non-Git workspace baseline + rollback
    const nonGit = await mkdtemp(join(tmpdir(), 'boost-nongit-rb-'));
    try {
      await writeFile(join(nonGit, 'doc.txt'), 'v1\n');
      const ngCtx = await createWorkspaceBaselineContext(nonGit, sig);
      assert.equal(ngCtx.isGit, false);
      await writeFile(join(nonGit, 'doc.txt'), 'v2\n');
      await writeFile(join(nonGit, 'added.txt'), 'new\n');
      const rbNg = await rollbackToBaseline(ngCtx);
      assert.equal(rbNg.rolledBack, true);
      assert.equal(await readFile(join(nonGit, 'doc.txt'), 'utf8'), 'v1\n');
      assert.equal(existsSync(join(nonGit, 'added.txt')), false);
      await ngCtx.dispose();
    } finally {
      await rm(nonGit, { recursive: true, force: true });
    }

    // isolate-tools CUA + localMcpScope
    const createdListeners = [];
    const guards = [];
    let restricted = null;
    const mockScope = {
      setAgentPolicy: () => () => {},
      evaluateToolExecution: (name) => (name === 'mcp__secret__x' ? { decision: 'deny', reason: 'blocked' } : { decision: 'allow' }),
    };
    applyIsolateTools({
      get: k => (k === 'localMcpScope' ? mockScope : undefined),
      on: (ev, fn) => { if (ev === 'agent/created') createdListeners.push(fn); return () => {}; },
      effect: () => {},
    }, { allow: ['read', 'run_code'], mcpPolicy: { allowServers: ['docs'] } });
    for (const fn of createdListeners) {
      fn({
        agent: {
          id: 'w1',
          ctx: {
            tools: {
              names: () => ({ restrictable: ['read', 'run_code'] }),
              restrict: p => { restricted = p; },
              guard: g => { guards.push(g); return () => {}; },
            },
          },
        },
      });
    }
    assert.deepEqual(restricted, { allow: ['read'] });
    assert.equal(guards[0]({ name: 'cua_run_code' }).info.code, 'BOOST_CUA_BLOCKED');
    assert.equal(guards[1]({ name: 'mcp__secret__x' }).info.code, 'BOOST_MCP_SCOPE_DENIED');

    // CollectedOutput & max-tokens retry runner invariants
    const tail = extractOutputTail({
      stdout: { text: 'FAIL\n', truncated: false },
      stderr: { text: 'err\n', truncated: true, spillPath: '/tmp/spill.log' },
    }, 4096);
    assert.match(tail, /spill\.log/);
    assert.equal(resolveOutputBudget('low', 100, null), 512);

    let attempts = 0;
    const retryRes = await runBoostLoop({
      snapshot: async () => ({ revision: 'r1', digest: attempts === 0 ? 'base' : 'p1', changed: attempts > 0, reviewText: 'diff' }),
      check: async () => [{ name: 'test', passed: true }],
      async activate(kind) {
        attempts++;
        if (kind === 'worker' && attempts === 1) return { id: 'w1', stopReason: 'max-tokens', tokens: 50, usedMaxTokens: 4096, modelMaxTokens: 16_384 };
        if (kind === 'worker') return { id: 'w2', stopReason: 'completed', result: { status: 'complete', summary: 'ok' }, tokens: 60 };
        return { id: 'c1', stopReason: 'completed', result: { digest: 'p1', verdict: 'pass', findings: [] }, tokens: 40 };
      },
    }, { objective: 'Fix bug' }, { maxRounds: 2, maxWallTimeMs: 5000, maxDelegatedTokens: 5000 }, new AbortController().signal);
    assert.equal(retryRes.status, 'verified-complete');
    assert.equal(retryRes.rounds[0].recoveredFromMaxTokens, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('sanitizeCheckList, unborn Git repo, symlink escape rejection, stale-digest retry, and terminal limits', async () => {
  const { sanitizeCheckList } = await import('../core/service/boost-service.js');
  assert.throws(() => sanitizeCheckList([{ name: 'Git whitespace', command: 'echo 1' }]), /reserved/);
  assert.throws(() => sanitizeCheckList([{ name: 'a', command: 'echo 1' }, { name: 'A', command: 'echo 2' }]), /duplicate/);
  assert.throws(() => sanitizeCheckList([{ name: 'a', command: 'echo 1' }], { allowShell: false }), /allowShell=false/);

  // Unborn repo (no commits yet)
  const unborn = mkdtempSync(join(tmpdir(), 'boost-unborn-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: unborn });
    const sig = new AbortController().signal;
    const baseCtx = await createBaselineContext(unborn, sig);
    assert.equal(baseCtx.unborn, true);
    await writeFile(join(unborn, 'first.js'), 'export const x = 1;\n');
    const snap = await snapshotWithBaseline(baseCtx, sig);
    assert.equal(snap.changed, true);
    assert.equal(snap.revision, 'UNBORN');

    // Symlink outside worktree must be rejected
    await symlink('/etc/hosts', join(unborn, 'escape-link'));
    await assert.rejects(snapshotWithBaseline(baseCtx, sig), /outside the worktree|escapes/);
    await baseCtx.dispose();
  } finally {
    await rm(unborn, { recursive: true, force: true });
  }

  // Stale-digest retry succeeds on 2nd challenger attempt
  let chCalls = 0;
  let staleSnapCalls = 0;
  const staleRetryRes = await runBoostLoop({
    snapshot: async () => {
      staleSnapCalls++;
      return { revision: 'r1', digest: staleSnapCalls === 1 ? 'base' : 'p1', changed: staleSnapCalls > 1, reviewText: 'diff' };
    },
    check: async () => [{ name: 'test', passed: true }],
    async activate(kind) {
      if (kind === 'worker') return { id: 'w1', stopReason: 'completed', result: { status: 'complete', summary: 'done' }, tokens: 50 };
      chCalls++;
      return {
        id: `c${chCalls}`,
        stopReason: 'completed',
        result: { digest: chCalls === 1 ? 'wrong-digest' : 'p1', verdict: 'pass', findings: [] },
        tokens: 30,
      };
    },
  }, { objective: 'Fix bug' }, { maxRounds: 2, maxWallTimeMs: 5000, maxDelegatedTokens: 5000 }, new AbortController().signal);
  assert.equal(staleRetryRes.status, 'verified-complete');
  assert.equal(chCalls, 2);

  // Round-limit & token-limit
  let rlSnapCalls = 0;
  const roundLimited = await runBoostLoop({
    snapshot: async () => {
      rlSnapCalls++;
      return { revision: 'r1', digest: rlSnapCalls === 1 ? 'base' : 'd1', changed: rlSnapCalls > 1, reviewText: 'diff' };
    },
    check: async () => [{ name: 'test', passed: true }],
    async activate(kind) {
      if (kind === 'worker') return { id: 'w', stopReason: 'completed', result: { status: 'complete', summary: 'try' }, tokens: 40 };
      return { id: 'c', stopReason: 'completed', result: { digest: 'd1', verdict: 'broken', findings: [{ path: 'a.js', line: 1, evidence: 'still broken' }] }, tokens: 40 };
    },
  }, { objective: 'Fix bug', maxRounds: 1 }, { maxRounds: 1, maxWallTimeMs: 5000, maxDelegatedTokens: 5000 }, new AbortController().signal);
  assert.equal(roundLimited.status, 'round-limit');

  let snapCount = 0;
  const fixedSnap = () => ({ revision: 'r1', digest: snapCount++ === 0 ? 'base' : 'd1', changed: snapCount > 1, reviewText: 'diff' });
  const tokenLimited = await runBoostLoop({
    snapshot: fixedSnap,
    check: async () => [{ name: 'test', passed: true }],
    async activate() { return { id: 'w1', stopReason: 'completed', result: { status: 'complete', summary: 'x' }, tokens: 200 }; },
  }, { objective: 'Fix bug', maxDelegatedTokens: 150 }, { maxRounds: 2, maxWallTimeMs: 5000, maxDelegatedTokens: 150 }, new AbortController().signal);
  assert.equal(tokenLimited.status, 'token-limit');
});

test('listHealthyNativeRoutes / prepareAgentOptionsDetailed handle synchronous DSH 0.4.0 listConfigurableProviders and listProviders', async () => {
  const syncCtx = {
    get(key) {
      if (key === 'llm') {
        return {
          // Real DSH 0.4.0-rc.1 LlmService methods return synchronous arrays, not Promises!
          listConfigurableProviders: () => [{ id: 'zai-54', name: 'ZAI' }],
          listProviders: () => [{ id: 'openai', name: 'OpenAI' }, { id: 'zai-54', name: 'ZAI' }],
          listModels: (provider) => {
            if (provider === 'zai-54') return Promise.resolve([{ id: 'glm-5.4' }]);
            if (provider === 'openai') return Promise.resolve([{ id: 'gpt-6.2-sol' }]);
            return Promise.resolve([]);
          },
          resolveCallConfig: async ({ provider, model }) => ({ provider, model }),
          resolveModelInfo: async (_p, model) => ({ id: model, maxOutputTokens: 32_768 }),
        };
      }
      return undefined;
    },
  };

  const parentExternal = { model: { current: () => ({ provider: 'agent-hub:codex', model: 'codex-cli' }) } };
  const detailedWorker = await prepareAgentOptionsDetailed(syncCtx, parentExternal, 'worker', {}, new AbortController().signal);
  assert.equal(detailedWorker.usedNativeFallbackForExternal, true);
  assert.equal(detailedWorker.provider, 'zai-54');
  assert.equal(detailedWorker.model, 'glm-5.4');

  // Also test fallback to listProviders when listConfigurableProviders returns [] synchronously
  const syncFallbackCtx = {
    get(key) {
      if (key === 'llm') {
        return {
          listConfigurableProviders: () => [],
          listProviders: () => [{ id: 'openai' }, { id: 'google' }],
          listModels: (p) => Promise.resolve(p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'gemini-4-neon' }]),
          resolveCallConfig: async ({ provider, model }) => ({ provider, model }),
          resolveModelInfo: async (_p, model) => ({ id: model, maxOutputTokens: 32_768 }),
        };
      }
      return undefined;
    },
  };
  const detailedChallenger = await prepareAgentOptionsDetailed(
    syncFallbackCtx,
    { model: { current: () => ({ provider: 'openai', model: 'gpt-6.2-sol' }) } },
    'challenger',
    { crossFamilyChallenger: true },
    new AbortController().signal,
    { workerRoute: { provider: 'openai', model: 'gpt-6.2-sol' } },
  );
  assert.equal(detailedChallenger.provider, 'google');
  assert.equal(detailedChallenger.model, 'gemini-4-neon');
});

test('apply() returns undefined (Cordis safeCollect), registers dshBoost service, and disposes cleanly', async () => {
  const { apply: applyBoost } = await import('../index.js');
  const provided = new Map();
  const effects = [];
  const ctx = {
    fiber: { state: 1 },
    get: (k) => provided.get(k),
    provide(name, val) { provided.set(name, val); },
    set(name, val) { provided.set(name, val); },
    inject() { return { dispose() {} }; },
    on() { return () => {}; },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
    },
  };

  const ret = await applyBoost(ctx, {});
  assert.equal(ret, undefined, 'Cordis apply() must return undefined/disposer, never a service object');
  const svc = ctx.get('dshBoost');
  assert.ok(svc && typeof svc.runBoost === 'function', 'dshBoost service must be registered');
  assert.equal(typeof svc.getStatus, 'function');
  assert.equal(typeof svc.listRuns, 'function');
  assert.equal(typeof svc.stopRun, 'function');

  for (const cleanup of effects.reverse()) {
    await cleanup();
  }
});

test('non-git rollback unlinks symlinks and never overwrites external symlink targets, and handles agent-hub:<id> without slash', async () => {
  const base = mkdtempSync(join(tmpdir(), 'boost-nongit-sym-'));
  const nonGitDir = join(base, 'workspace');
  const outsideDir = join(base, 'outside');
  try {
    await mkdir(nonGitDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8');
    await writeFile(join(nonGitDir, 'data.txt'), 'original\n', 'utf8');

    const ctx = await createWorkspaceBaselineContext(nonGitDir, new AbortController().signal);
    try {
      await rm(join(nonGitDir, 'data.txt'));
      await symlink(join(outsideDir, 'secret.txt'), join(nonGitDir, 'data.txt'));

      await snapshotWithBaseline(ctx, new AbortController().signal);
      const rb = await rollbackToBaseline(ctx);
      assert.equal(rb.rolledBack, true);
      assert.equal(await readFile(join(outsideDir, 'secret.txt'), 'utf8'), 'TOP_SECRET');
      assert.equal(await readFile(join(nonGitDir, 'data.txt'), 'utf8'), 'original\n');
    } finally {
      await ctx.dispose();
    }

    // agent-hub:<id> without '/' passed as workerProvider or workerModel
    const hubCtx = {
      get: k => (k === 'llm' ? {
        listModels: async p => (p === 'agent-hub:antigravity' ? [{ id: 'agy-default', badge: { text: 'Agent' } }] : []),
        resolveModelInfo: async (_p, m) => ({ id: m, badge: { text: 'Agent' } }),
      } : undefined),
    };
    const res = await prepareAgentOptionsDetailed(
      hubCtx,
      { model: { current: () => ({ provider: 'zai-54', model: 'glm-5.4' }) } },
      'worker',
      { workerProvider: 'agent-hub:antigravity', workerModel: '' },
      new AbortController().signal,
    );
    assert.equal(res.provider, 'agent-hub:antigravity');
    assert.equal(res.model, 'agy-default');
    assert.equal(res.isExternalCli, true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
