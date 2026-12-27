import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createModeSubagentsRuntime } from '../index.js';
import { PROMPT_SECTION_ORDER, PROMPT_SECTION_TEXT } from '../core/agent/prompt-section.js';
import { resolveModelRoute } from '../core/model-router.js';
import { executeAgentsCommand } from '../core/agent/commands.js';

function createTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'mode-subagents-test-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

function createMockHarness({ cwd, preset = 'standard', headless = false, providers = {}, subagentProviders = {} } = {}) {
  const listeners = new Map();
  const includedRegistries = [];
  const promptSections = [];
  const registeredCommands = new Map();
  const createdAgents = [];

  const emit = (event, payload) => {
    for (const fn of listeners.get(event) ?? []) fn(payload);
  };

  const rootAgent = {
    id: 'root-agent-1',
    session: { id: 'root-session-1', header: { id: 'root-session-1', cwd, delegationDepth: 0 } },
    options: { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
    model: { current: () => ({ provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'medium' }) },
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
      return { known, restrictable: new Set([...known, 'read', 'write', 'edit', 'glob', 'grep', 'bash', 'cua_run_code', 'web_search', 'web_fetch']) };
    },
  };

  const llmService = {
    async listConfigurableProviders() {
      return Object.keys(providers);
    },
    async listModels(provider) {
      return (providers[provider] ?? []).map(m => (typeof m === 'string' ? { id: m } : m));
    },
    async resolveModelInfo(provider, model) {
      const found = (providers[provider] ?? []).find(m => (typeof m === 'string' ? m === model : m.id === model));
      return typeof found === 'object' ? found : { id: model, maxOutputTokens: 32_768, reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }], defaultEffort: 'medium' } };
    },
  };

  const activations = [];
  const subagentsService = {
    resolveMaxDepth: () => 2,
    rootOf: (agent) => (agent?.session?.header?.origin === 'subagent' ? rootAgent : agent),
    getProvider: (name) => subagentProviders[name] ?? (name === 'spawn'
      ? { name: 'spawn', continuable: true, inheritsParentContext: false, capabilities: { agentOptions: true, agentPreset: true, depthLimit: true } }
      : undefined),
    async startActivation(spec) {
      activations.push(spec);
      const childId = spec.childId || `child-${activations.length}`;
      const childRestrictions = [];
      const childGuards = [];
      const childCtx = {
        tools: {
          names: () => ({
            restrictable: new Set(['read', 'write', 'edit', 'glob', 'grep', 'bash', 'cua_run_code', 'web_search', 'web_fetch', 'invoke_subagent']),
            known: new Set(['read', 'write', 'edit', 'glob', 'grep', 'bash', 'cua_run_code', 'web_search', 'web_fetch', 'invoke_subagent']),
          }),
          restrict: (r) => childRestrictions.push(r),
          guard: (g) => {
            childGuards.push(g);
            return () => {};
          },
        },
      };
      const childAgent = {
        id: childId,
        session: { id: childId, header: { id: childId, cwd: spec.cwd, origin: 'subagent', delegationDepth: 1 } },
        options: { ...spec.agentOptions, subagentDepth: 1 },
        ctx: childCtx,
      };
      createdAgents.push({ childAgent, childRestrictions, childGuards, spec });
      if (spec.provider === 'spawn') {
        emit('agent/created', { agent: childAgent });
      }
      return {
        childId,
        name: spec.label,
        result: (async () => {
          if (spec.onRun) return spec.onRun({ childAgent, spec });
          if (spec.cwd && existsSync(spec.cwd) && spec.label.includes('writer')) {
            await writeFile(join(spec.cwd, 'worker-note.txt'), 'branch change\n');
          }
          return {
            stopReason: 'completed',
            output: [{ type: 'text', text: `OK from ${spec.label} in ${spec.cwd}` }],
          };
        })(),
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
    ['workingDirectory', { get: (s) => s?.header?.cwd ?? cwd, ensure: async (a) => a?.session?.header?.cwd ?? cwd }],
    ['systemPrompt', {
      section(def) {
        promptSections.push(def);
        return () => {
          const i = promptSections.indexOf(def);
          if (i !== -1) promptSections.splice(i, 1);
        };
      },
    }],
    ['commands', {
      register(def) {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
    }],
  ]);

  if (!headless) {
    services.set('agentPresets', {
      composedPreset: () => preset,
      presetForSession: (s) => s?.header?.preset ?? preset,
    });
  }

  const ctx = {
    get: (key) => services.get(key),
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
  };

  return { ctx, rootAgent, services, promptSections, registeredCommands, activations, createdAgents, emit };
}

test('tools declare valid 0.4.0 output schemas, omit timeoutMs, and enforce host-plane scoping', async () => {
  const cwd = createTempRepo();
  try {
    const harness = createMockHarness({ cwd, preset: 'standard' });
    const runtime = createModeSubagentsRuntime(harness.ctx);
    const toolsSvc = harness.services.get('tools');

    const rootTools = toolsSvc.getAll(harness.rootAgent);
    assert.deepEqual(rootTools.map(t => t.name).sort(), ['define_subagent', 'invoke_subagent']);
    for (const tool of rootTools) {
      assert.equal(tool.timeoutMs, undefined, `${tool.name} must omit timeoutMs`);
      assert.ok(tool.output && typeof tool.output.render === 'function');
      assert.equal(tool.output.schema.type, 'object');
      assert.equal(typeof tool.output.presentationMeta, 'function');
    }

    // Hidden from child workers
    const childAgent = {
      id: 'child-1',
      session: { id: 'child-1', header: { origin: 'subagent', delegationDepth: 1, cwd } },
      options: { subagentDepth: 1 },
    };
    assert.equal(toolsSvc.getAll(childAgent).length, 0);

    // Hidden from chat and minimal presets
    for (const restricted of ['chat', 'minimal']) {
      const restrictedAgent = {
        id: `root-${restricted}`,
        session: { id: `root-${restricted}`, header: { preset: restricted, delegationDepth: 0, cwd } },
        options: {},
      };
      assert.equal(toolsSvc.getAll(restrictedAgent).length, 0, `must hide tools from ${restricted}`);
    }

    runtime.dispose();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('systemPrompt.section order 2580 is <= 120 tokens and admits both native and PTC presets', async () => {
  const cwd = createTempRepo();
  try {
    const harness = createMockHarness({ cwd, preset: 'ptc' });
    const runtime = createModeSubagentsRuntime(harness.ctx);

    assert.equal(harness.promptSections.length, 1);
    const section = harness.promptSections[0];
    assert.equal(section.order, 2580);
    assert.equal(PROMPT_SECTION_ORDER, 2580);

    const words = PROMPT_SECTION_TEXT.trim().split(/\s+/).length;
    assert.ok(words <= 90, `baseline prompt too large (${words} words)`);

    // Native toolStep declarations
    const nativeRendered = section.text({ toolStep: { declarations: [{ name: 'invoke_subagent' }] }, scope: harness.rootAgent });
    assert.ok(nativeRendered.includes('invoke_subagent'));

    // PTC mode: declarations only has run_code, tools.names(agent).known has invoke_subagent
    const ptcRendered = section.text({
      toolStep: { declarations: [{ name: 'run_code' }] },
      agent: harness.rootAgent,
      scope: harness.rootAgent,
    });
    assert.ok(ptcRendered.includes('invoke_subagent'));

    // Restricted preset gets empty string
    const restrictedAgent = {
      id: 'chat-agent',
      session: { id: 'chat-agent', header: { preset: 'chat', delegationDepth: 0, cwd } },
      options: {},
    };
    assert.equal(section.text({ toolStep: { declarations: [] }, agent: restrictedAgent, scope: restrictedAgent }), '');

    runtime.dispose();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('discovers .agents/agents/*.md, define_subagent, and enforces read-only research & browser CUA guards', async () => {
  const cwd = createTempRepo();
  const fakeHome = await mkdtemp(join(tmpdir(), 'mode-subagents-home-'));
  try {
    await mkdir(join(cwd, '.agents', 'agents'), { recursive: true });
    await writeFile(join(cwd, '.agents', 'agents', 'security-auditor.md'), [
      '---',
      'name: security-auditor',
      'description: Audit code for security defects',
      'tools: [read, glob, grep]',
      'model: flash',
      'readOnly: true',
      '---',
      'Inspect auth boundaries carefully.',
    ].join('\n'));

    await mkdir(join(fakeHome, 'agents'), { recursive: true });
    await writeFile(join(fakeHome, 'agents', 'global-helper.md'), '# Global helper\nAssist cleanly.');

    const harness = createMockHarness({
      cwd,
      headless: true, // agentPresets absent!
      providers: {
        openai: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
        google: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen'],
      },
    });
    const runtime = createModeSubagentsRuntime(harness.ctx, {}, { homeDir: fakeHome });

    // Define transient agent
    const defRes = await runtime.service.defineSubagent({
      Name: 'perf-profiler',
      Description: 'Profile hot paths',
      SystemPrompt: 'Benchmark carefully.',
      Tools: ['read', 'bash'],
      Model: 'pro',
    }, { agent: harness.rootAgent });
    assert.equal(defRes.ok, true);
    assert.equal(defRes.name, 'perf-profiler');

    // Invoke research (read-only, CUA blocked, headless safe without agentPreset)
    const researchRes = await runtime.service.invokeSubagent({
      Prompt: 'Find auth handlers',
      Role: 'Researcher',
      TypeName: 'research',
    }, { agent: harness.rootAgent });
    assert.equal(researchRes.status, 'completed');
    assert.equal(harness.activations.at(-1).agentPreset, undefined);

    const researchCreated = harness.createdAgents.at(-1);
    assert.ok(researchCreated.childRestrictions[0].allow.includes('read'));
    assert.ok(!researchCreated.childRestrictions[0].allow.includes('write'));
    assert.ok(researchCreated.childGuards.some(g => g({ name: 'cua_run_code' })?.info?.code === 'SUBAGENT_CUA_BLOCKED'));
    assert.ok(researchCreated.childGuards.some(g => g({ name: 'write' })?.info?.code === 'SUBAGENT_READONLY_BLOCKED'));
    assert.ok(researchCreated.childGuards.some(g => g({ name: 'invoke_subagent' })?.info?.code === 'SUBAGENT_RECURSION_BLOCKED'));

    // Invoke browser (CUA allowed)
    await runtime.service.invokeSubagent({
      Prompt: 'Check docs page',
      TypeName: 'browser',
    }, { agent: harness.rootAgent });
    const browserCreated = harness.createdAgents.at(-1);
    assert.equal(browserCreated.childGuards.some(g => g({ name: 'cua_run_code' })?.info?.code === 'SUBAGENT_CUA_BLOCKED'), false);

    // Invoke custom .md agent
    const secRes = await runtime.service.invokeSubagent({
      Prompt: 'Audit tokens',
      TypeName: 'security-auditor',
    }, { agent: harness.rootAgent });
    assert.equal(secRes.typeName, 'security-auditor');
    assert.equal(secRes.model, 'gpt-6.1-terra');

    // /agents command returns zero-token listing with custom + transient + runs
    const cmdOut = await executeAgentsCommand(runtime.service, { agent: harness.rootAgent });
    assert.equal(cmdOut.kind, 'success');
    assert.ok(cmdOut.text.includes('security-auditor'));
    assert.ok(cmdOut.text.includes('global-helper'));
    assert.ok(cmdOut.text.includes('perf-profiler'));
    assert.ok(cmdOut.text.includes('Subagent Runs'));

    runtime.dispose();
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test('Workspace branch and share isolate Git edits, capture diffSummary, and clean up worktrees', async () => {
  const cwd = createTempRepo();
  try {
    const harness = createMockHarness({ cwd });
    const runtime = createModeSubagentsRuntime(harness.ctx);

    const branchRes = await runtime.service.invokeSubagent({
      Prompt: 'Write note in isolated branch',
      Role: 'writer',
      TypeName: 'self',
      Workspace: 'branch',
    }, { agent: harness.rootAgent });

    assert.equal(branchRes.workspace, 'branch');
    assert.ok(branchRes.branch.startsWith('dsh-subagent/'));
    assert.equal(branchRes.diffSummary.changedFiles, 1);
    assert.ok(branchRes.diffSummary.status[0].includes('worker-note.txt'));
    assert.equal(existsSync(join(cwd, 'worker-note.txt')), false, 'parent repo must remain clean');

    // Ensure git worktree list has only main checkout
    const wtList = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd }).toString('utf8');
    assert.equal(wtList.match(/^worktree /gm)?.length, 1);

    const shareRes = await runtime.service.invokeSubagent({
      Prompt: 'Read in shared worktree',
      Role: 'reader',
      TypeName: 'research',
      Workspace: 'share',
    }, { agent: harness.rootAgent });
    assert.equal(shareRes.workspace, 'share');

    runtime.dispose();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('model-router supports tiers across Google, OpenAI, Qwen, ZAI, DeepSeek, and Agent Hub', async () => {
  const providers = {
    google: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen'],
    openai: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
    'qwen-token-plan-individual': ['qwen4-max', 'qwen3.8-flash', 'qwen3.6-flash'],
    'zai-54': [{ id: 'glm-5.4', reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'max' }], defaultEffort: 'low' } }],
  };
  const harness = createMockHarness({
    cwd: process.cwd(),
    providers,
    subagentProviders: {
      subagent_codex: { name: 'subagent_codex', continuable: false, inheritsParentContext: false, capabilities: { agentOptions: true, agentPreset: false, depthLimit: false } },
    },
  });

  const parentGoogle = { model: { current: () => ({ provider: 'google', model: 'gemini-4-neon' }) } };
  const flashLite = await resolveModelRoute(harness.ctx, parentGoogle, 'flash_lite');
  assert.equal(flashLite.model, 'gemini-4-hydrogen');

  const explicitZai = await resolveModelRoute(harness.ctx, parentGoogle, { provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'xhigh' });
  assert.equal(explicitZai.provider, 'zai-54');
  assert.ok(['low', 'max'].includes(explicitZai.agentOptions.reasoningEffort));

  const hubRoute = await resolveModelRoute(harness.ctx, parentGoogle, 'agent-hub:codex');
  assert.equal(hubRoute.subagentProvider, 'subagent_codex');
  assert.equal(hubRoute.isExternalAgentHub, true);
});

test('model-router handles synchronous DSH 0.4.0 listConfigurableProviders and listProviders', async () => {
  const syncCtx = {
    get(key) {
      if (key === 'llm') {
        return {
          listConfigurableProviders: () => [],
          listProviders: () => [{ id: 'google' }],
          listModels: () => Promise.resolve([{ id: 'gemini-4-neon' }, { id: 'gemini-4-hydrogen' }]),
          resolveModelInfo: async (_p, model) => ({ id: model, maxOutputTokens: 32_768 }),
        };
      }
      return undefined;
    },
  };
  const res = await resolveModelRoute(syncCtx, null, 'flash_lite');
  assert.equal(res.provider, 'google');
  assert.equal(res.model, 'gemini-4-hydrogen');
});

test('apply() returns undefined (Cordis safeCollect), registers localSubagentModes service, and disposes cleanly', async () => {
  const { apply: applySubagents } = await import('../index.js');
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

  const ret = applySubagents(ctx, {});
  assert.equal(ret, undefined, 'Cordis apply() must return undefined/disposer, never a service object');
  const svc = ctx.get('localSubagentModes');
  assert.ok(svc && typeof svc.invokeSubagent === 'function', 'localSubagentModes service must be registered');
  assert.equal(typeof svc.defineSubagent, 'function');
  assert.equal(typeof svc.listTypes, 'function');
  assert.equal(typeof svc.listRuns, 'function');

  for (const cleanup of effects.reverse()) {
    await cleanup();
  }
});

test('model-router resolves agent-hub:<id> without slash using localAgentHub.listProviders and never inherits parent native model', async () => {
  const mockCtx = {
    get(name) {
      if (name === 'llm') {
        return {
          listProviders: () => [{ id: 'zai-54' }],
          listConfigurableProviders: () => [{ id: 'zai-54' }],
          listModels: async pid => (pid === 'zai-54' ? [{ id: 'glm-5.4' }] : []),
        };
      }
      if (name === 'localAgentHub') {
        return {
          listProviders: () => [
            { id: 'antigravity', enabled: true, driver: 'acp', roles: { subagent: true }, subagentProviderName: 'agent-hub:antigravity' },
          ],
        };
      }
      return undefined;
    },
  };
  const parent = { model: { current: () => ({ provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'max' }) } };
  const route = await resolveModelRoute(mockCtx, parent, 'agent-hub:antigravity');
  assert.equal(route.provider, 'agent-hub:antigravity');
  assert.notEqual(route.model, 'glm-5.4');
  assert.notEqual(route.model, 'agent-hub:antigravity');
});
