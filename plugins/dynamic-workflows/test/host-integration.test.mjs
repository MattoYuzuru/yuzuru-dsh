import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDynamicWorkflowsRuntime, name, inject, provide } from '../index.js'
import { createWorkflowToolDefinition, isRestrictedPreset } from '../core/agent/tools.js'
import { WorkflowToolExecutor } from '../core/service/tool-executor.js'
import { BASELINE_PROMPT_TEXT, PROMPT_SECTION_ORDER, registerPromptSection } from '../core/agent/prompt-section.js'
import { executeRunWorkflowCommand } from '../core/agent/commands.js'
import { resolveWorkerRoute } from '../core/model-router.js'
import { DomainWorkflowRepository, createWorkflowsDomainSpec } from '../core/storage/domain-repository.js'
import { WorkflowAgentDriver } from '../core/service/agent-driver.js'
import { runPythonWorkflowOverIpc } from '../core/ipc/bridge.js'

test('plugin exports, tool schema contract (omit timeoutMs, valid output.schema), and root/preset scoping', async () => {
  assert.equal(name, 'dynamic-workflows')
  assert.deepEqual(inject, ['tools'])
  assert.deepEqual(provide, ['dshWorkflows'])

  let includedSource = null
  const rootAgent = { id: 'root-1', session: { id: 'root-1', header: { agentPreset: 'standard' } } }
  const chatAgent = { id: 'root-chat', session: { id: 'root-chat', header: { agentPreset: 'chat' } } }
  const minimalAgent = { id: 'root-min', session: { id: 'root-min', header: { agentPreset: 'minimal' } } }
  const childAgent = { id: 'child-1', session: { id: 'child-1', header: { origin: 'subagent', parentSession: 'root-1' } } }

  const ctx = {
    // Notice: NO agentPresets service (headless simulation!)
    tools: {
      include: (src) => {
        includedSource = src
        return () => {}
      },
    },
    subagents: {
      rootOf: (a) => (a === childAgent ? rootAgent : a),
    },
  }

  const rt = await createDynamicWorkflowsRuntime(ctx)
  try {
    assert.ok(ctx.dshWorkflows && typeof ctx.dshWorkflows.runWorkflow === 'function')
    assert.ok(includedSource)

    // Unscoped & root standard see run_workflow; chat, minimal, and child do NOT
    assert.equal(includedSource.getAll(undefined).length, 1)
    assert.equal(includedSource.get('run_workflow', rootAgent)?.name, 'run_workflow')
    assert.equal(includedSource.get('run_workflow', chatAgent), undefined)
    assert.equal(includedSource.getAll(chatAgent).length, 0)
    assert.equal(includedSource.get('run_workflow', minimalAgent), undefined)
    assert.equal(includedSource.get('run_workflow', childAgent), undefined)

    // Verify DSH 0.4.0 AgentPresetRegistry composedPreset() & presetForSession() methods
    const presetCtx = {
      agentPresets: {
        composedPreset: (agentCtx) => agentCtx?.presetName,
        presetForSession: (session) => session?.presetName,
      },
    }
    assert.equal(isRestrictedPreset(presetCtx, { ctx: { presetName: 'chat' }, session: {} }), true)
    assert.equal(isRestrictedPreset(presetCtx, { ctx: { presetName: 'standard' }, session: { presetName: 'minimal' } }), true)
    assert.equal(isRestrictedPreset(presetCtx, { ctx: { presetName: 'standard' }, session: { presetName: 'standard' } }), false)

    const def = createWorkflowToolDefinition(ctx, rt.service)
    assert.equal(def.timeoutMs, undefined, 'run_workflow MUST omit timeoutMs')
    assert.ok(def.output && typeof def.output.render === 'function')
    assert.equal(typeof def.output.presentationMeta, 'function')
    assert.equal(def.output.schema.type, 'object')

    const rendered = def.output.render({}, { id: 'wf-1', status: 'completed', title: 'T', phases: [{ name: 'P1' }], logs: [{ text: 'hi' }], returnValue: { x: 1 } })
    assert.match(rendered[0].text, /wf-1 \[completed\]/)
  } finally {
    await rt.dispose()
  }
})

test('systemPrompt.section order 2590, <= 120 tokens baseline, native + PTC run_code admission', async () => {
  const approxTokens = BASELINE_PROMPT_TEXT.split(/\s+/).length * 1.3
  assert.ok(approxTokens <= 120, `Baseline prompt too long: ~${approxTokens} tokens`)
  assert.equal(PROMPT_SECTION_ORDER, 2590)

  let registeredSection = null
  const rootAgent = { id: 'root-ptc', session: { id: 'root-ptc', header: { agentPreset: 'ptc' } } }
  const chatAgent = { id: 'root-chat', session: { id: 'root-chat', header: { agentPreset: 'chat' } } }
  const childAgent = { id: 'child-1', session: { id: 'child-1', header: { origin: 'subagent', parentSession: 'root-ptc' } } }

  const ctx = {
    systemPrompt: {
      section: (s) => { registeredSection = s; return () => {} },
    },
    tools: {
      include: () => () => {},
      names: (agent) => ({
        known: agent === rootAgent ? new Set(['run_workflow', 'read']) : new Set(['read']),
        restrictable: new Set(['read']),
      }),
    },
    subagents: {
      rootOf: (a) => (a === childAgent ? rootAgent : a),
    },
  }

  const rt = await createDynamicWorkflowsRuntime(ctx)
  try {
    assert.ok(registeredSection)
    assert.equal(registeredSection.order, 2590)
    assert.equal(registeredSection.name, 'local-workflows:guidance')

    // 1. Native declaration
    assert.ok(registeredSection.text({ toolStep: { agent: rootAgent, declarations: [{ name: 'run_workflow' }] } }).includes('run_workflow'))
    // 2. PTC run_code declaration
    assert.ok(registeredSection.text({ toolStep: { agent: rootAgent, declarations: [{ name: 'run_code' }] } }).includes('run_workflow'))
    // 3. Restricted chat / child denied
    assert.equal(registeredSection.text({ toolStep: { agent: chatAgent, declarations: [{ name: 'run_code' }] } }), '')
    assert.equal(registeredSection.text({ toolStep: { agent: childAgent, declarations: [{ name: 'run_code' }] } }), '')

    // 4. Armed mode injects directive for that root session
    rt.service.setSessionMode(rootAgent.id, { armed: true, task: 'audit files' })
    const armedText = registeredSection.text({ toolStep: { agent: rootAgent, declarations: [{ name: 'run_code' }] } })
    assert.match(armedText, /\/run-workflow.*Armed/)
    assert.match(armedText, /audit files/)
  } finally {
    await rt.dispose()
  }
})

test('slash commands (/run-workflow list, status, stop, script.py, armed task) & HTTP routes', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dw-cmd-'))
  const wsDir = join(tmp, 'ws')
  mkdirSync(join(wsDir, '.agents', 'workflows'), { recursive: true })
  writeFileSync(join(wsDir, '.agents', 'workflows', 'hello.py'), 'log("cmd-hi")\nreturn "ok"\n')

  const registeredRoutes = new Map()
  const ctx = {
    tools: { include: () => () => {} },
    connection: {
      fetch: {
        register: (route) => {
          registeredRoutes.set(route.path, route)
          return () => registeredRoutes.delete(route.path)
        },
      },
    },
    shell: { sandboxMode: 'danger-full-access' },
  }
  const rt = await createDynamicWorkflowsRuntime(ctx, {}, { dshHome: join(tmp, 'dsh') })
  const agent = { id: 'sess-cmd', session: { id: 'sess-cmd', header: { cwd: wsDir } } }

  try {
    const listRes = await executeRunWorkflowCommand(ctx, rt.service, { rawInput: 'list', agent })
    assert.match(listRes.text, /hello/)

    const execRes = await executeRunWorkflowCommand(ctx, rt.service, { rawInput: 'hello.py', agent })
    assert.equal(execRes.kind, 'success')
    assert.match(execRes.text, /cmd-hi/)

    const statusRes = await executeRunWorkflowCommand(ctx, rt.service, { rawInput: 'status', agent })
    assert.match(statusRes.text, /completed/)

    const armRes = await executeRunWorkflowCommand(ctx, rt.service, { rawInput: 'analyze repo', agent })
    assert.match(armRes.text, /armed/i)
    assert.equal(rt.service.getSessionMode('sess-cmd')?.task, 'analyze repo')

    // HTTP endpoints
    const stateResp = await registeredRoutes.get('/api/dsh-workflows').fetch(new Request(`http://dsh.internal/api/dsh-workflows?cwd=${encodeURIComponent(wsDir)}`))
    const stateData = await stateResp.json()
    assert.equal(stateData.ok, true)
    assert.equal(stateData.runs.length, 1)
    assert.equal(stateData.savedWorkflows.length, 1)

    const settingsResp = await registeredRoutes.get('/api/dsh-workflows/settings').fetch(new Request('http://dsh.internal/api/dsh-workflows/settings', {
      method: 'POST',
      body: JSON.stringify({ maxConcurrentAgents: 4 }),
    }))
    const settingsData = await settingsResp.json()
    assert.equal(settingsData.settings.maxConcurrentAgents, 4)
  } finally {
    await rt.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('model-router resolves all DSH providers and agent-hub external orchestrator fallback', async () => {
  const ctx = {
    llm: {
      listConfigurableProviders: () => [
        { id: 'google', models: [{ id: 'gemini-4-carbon', reasoning: { efforts: ['low', 'medium'] } }, { id: 'gemini-4-neon', reasoning: { efforts: ['low', 'medium', 'high', 'max'] } }] },
        { id: 'openai', models: [{ id: 'gpt-6-luna' }, { id: 'gpt-6.3-astra', reasoning: { efforts: ['low', 'medium', 'high', 'xhigh'] } }] },
        { id: 'qwen-token-plan-individual', models: [{ id: 'qwen3.8-flash' }, { id: 'qwen4-max' }] },
        { id: 'zai-54', models: [{ id: 'glm-5.4', reasoning: { efforts: ['off', 'low', 'medium', 'max'] } }] },
      ],
    },
    localAgentHub: {
      listProviders: () => [
        { id: 'antigravity', kind: 'acp', enabled: true, supportsSubagent: true, subagentProviderName: 'agent-hub:antigravity', defaultModel: 'gemini-4-neon' },
        { id: 'codex', kind: 'codex', enabled: true, supportsSubagent: true, subagentProviderName: 'agent-hub:codex', defaultModel: 'gpt-6.2-sol' },
      ],
    },
  }

  const acpParent = { model: { current: () => ({ provider: 'antigravity', model: 'gemini-4-neon' }) } }

  // External parent + requireNative -> automatically picks healthy native route!
  const rNative = await resolveWorkerRoute(ctx, { parent: acpParent, model: 'flash_lite', requireNative: true })
  assert.equal(rNative.provider, 'google')
  assert.equal(rNative.model, 'gemini-4-carbon')
  assert.equal(rNative.transport, 'native-spawn')

  // Explicit agent-hub subagent route
  const rHub = await resolveWorkerRoute(ctx, { parent: acpParent, model: 'agent-hub:codex' })
  assert.equal(rHub.provider, 'codex')
  assert.equal(rHub.transport, 'external-subagent')

  // Explicit zai-54 route drops unsupported xhigh cleanly
  const rZai = await resolveWorkerRoute(ctx, { parent: acpParent, model: { provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'xhigh' } })
  assert.equal(rZai.provider, 'zai-54')
  assert.ok(['high', 'max', 'medium'].includes(rZai.reasoningEffort))
})

test('DomainWorkflowRepository persists runs and settings via storageDomain mock', async () => {
  const tables = new Map([['runs', new Map()], ['settings', new Map()]])
  const mockStorage = {
    open: async (spec) => {
      assert.equal(spec.name, 'local_workflows')
      assert.equal(spec.layout, 'per-record')
      return {
        table: (n) => {
          const m = tables.get(n)
          return {
            get: k => m.get(k),
            put: async (k, v) => { m.set(k, v) },
            delete: async k => m.delete(k),
            keys: () => m.keys(),
          }
        },
        close: async () => {},
      }
    },
  }

  await createWorkflowsDomainSpec()
  const repo = await DomainWorkflowRepository.open(mockStorage)
  await repo.saveSettings({ maxConcurrentAgents: 6 })
  assert.equal(repo.getSettings().maxConcurrentAgents, 6)

  await repo.saveRun({
    schemaVersion: 1,
    id: 'wf-dom-1',
    sessionId: 's1',
    title: 'Test',
    description: 'Desc',
    scriptHash: 'abc',
    scriptPath: null,
    cwd: '/tmp',
    status: 'completed',
    currentPhase: null,
    phases: [],
    logs: [],
    agents: [],
    tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
    createdAt: 1,
    updatedAt: 2,
    completedAt: 3,
  })
  assert.equal(repo.getRun('wf-dom-1')?.title, 'Test')
  await repo.close()
})

test('WorkflowAgentDriver drives ctx.agents.create with submit_result, schema repair, research restriction, and CUA guard', async () => {
  const registeredTools = new Map()
  const restrictions = []
  const guards = []
  let turnCounter = 0

  const mockAgents = {
    create: async ({ sessionId, meta, agentOptions, setup }) => {
      const events = []
      const childAgent = {
        id: sessionId,
        session: { id: sessionId, header: meta, events },
        followup: (msg) => {
          turnCounter += 1
          const text = msg.content[0].text
          if (turnCounter === 1 && text.includes('repair-me')) {
            // First turn omits valid JSON to test repair turn!
            events.push({
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: 'oops not json' }] }, usage: { inputTokens: 10, outputTokens: 5 } },
            })
            return
          }
          const submitTool = registeredTools.get('submit_result')
          if (submitTool && text.includes('MANDATORY STRUCTURED OUTPUT')) {
            void submitTool.execute({ answer: 'fixed', turn: turnCounter }, { concludeTurn: () => {} })
          }
          events.push({
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: `{"answer":"ok","turn":${turnCounter}}` }] }, usage: { inputTokens: 25, outputTokens: 15 } },
          })
        },
        whenIdle: async () => {},
        cancel: () => {},
      }
      const agentCtx = {
        tools: {
          register: (def) => { registeredTools.set(def.name, def); return () => {} },
          names: () => ({ restrictable: new Set(['read', 'write', 'bash', 'run_workflow']), known: new Set(['read', 'write', 'bash', 'run_workflow']) }),
          restrict: (r) => { restrictions.push(r); return () => {} },
          guard: (g) => { guards.push(g); return () => {} },
        },
        systemPrompt: { section: () => () => {} },
      }
      await setup(agentCtx, childAgent)
      return { agent: childAgent, dispose: async () => {} }
    },
  }

  const ctx = {
    agents: mockAgents,
    llm: { listConfigurableProviders: () => [{ id: 'google', models: [{ id: 'gemini-4-neon' }] }] },
  }
  const parent = { id: 'root-native', model: { current: () => ({ provider: 'google', model: 'gemini-4-neon' }) }, session: { id: 'root-native', header: { cwd: process.cwd() } } }

  const driver = new WorkflowAgentDriver(ctx)
  const created = await driver.createAgent({
    parent,
    role: 'auditor',
    typeName: 'research',
    defaultSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
  })
  const res1 = await driver.runTurn({ agentId: created.agentId, prompt: 'repair-me' })
  assert.ok(restrictions.some(r => Array.isArray(r.allow) && r.allow.includes('read') && !r.allow.includes('write')))
  assert.ok(guards.some(g => g({ name: 'cua_run_code' })?.includes('blocked')))
  assert.ok(guards.some(g => g({ name: 'write' })?.includes('blocked')))
  assert.equal(res1.result.answer, 'fixed')
  assert.equal(res1.usage.totalTokens, 55) // 15 from turn 1 + 40 from repair turn 2

  // Verify submit_result throws an Error on invalid schema (never returns { isError: true })
  const submitTool = registeredTools.get('submit_result')
  await assert.rejects(
    () => submitTool.execute({ wrongField: 123 }, { concludeTurn: () => {} }),
    /Schema validation failed/i,
  )

  // Verify readCustomAgentInstructions rejects dot/traversal type_name safely
  const traversalDir = mkdtempSync(join(tmpdir(), 'dw-trav-'))
  try {
    mkdirSync(join(traversalDir, '.agents', 'agents'), { recursive: true })
    writeFileSync(join(traversalDir, '.agents', 'secret.md'), 'SECRET')
    const badAgent = await driver.createAgent({ parent, cwd: traversalDir, typeName: '../secret' })
    const badEntry = driver.agents.get(badAgent.agentId)
    assert.equal(badEntry.customInstructions, null)
    const dotAgent = await driver.createAgent({ parent, cwd: traversalDir, typeName: '.hidden' })
    assert.equal(driver.agents.get(dotAgent.agentId).customInstructions, null)
  } finally {
    rmSync(traversalDir, { recursive: true, force: true })
  }

  await driver.disposeAll()
})

test('WorkflowToolExecutor blocks invoke_subagent, define_subagent, factory_inspect, cua*, and persistent shells in read-only', async () => {
  const mockTools = {
    get: name => ({ name, execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }) }),
  }
  const te = new WorkflowToolExecutor({ tools: mockTools })
  for (const blocked of ['invoke_subagent', 'define_subagent', 'factory_inspect', 'cua', 'cua_run_code', 'cua_click']) {
    await assert.rejects(() => te.callTool({ name: blocked, args: {} }), /cannot be invoked|blocked/i)
  }
  const ro = new WorkflowToolExecutor({ tools: mockTools, shell: { sandboxMode: 'read-only' } })
  for (const shellTool of ['bash_persistent', 'pwsh_persistent']) {
    await assert.rejects(() => ro.callTool({ name: shellTool, args: {} }), /read-only|denied/i)
  }
})

test('IPC bridge rejects unauthenticated requests with 401 and honors AbortSignal', async () => {
  const ctx = { tools: { include: () => () => {} }, shell: { sandboxMode: 'danger-full-access' } }
  const rt = await createDynamicWorkflowsRuntime(ctx)
  const ac = new AbortController()
  setTimeout(() => ac.abort(new Error('user aborted')), 80)

  try {
    const run = await rt.service.runWorkflow({
      script: 'import asyncio\nawait asyncio.sleep(5)\nreturn "never"',
      description: 'Abort test',
      sessionId: 's-abort',
    }, ac.signal)
    assert.equal(run.status, 'stopped')
  } finally {
    await rt.dispose()
  }

  // Direct IPC check: verify 401 when bearer token is missing
  const fakeAgentDriver = {
    agents: new Map(),
    getAllTokens: () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 }),
    disposeAll: async () => {},
  }
  let capturedUrl = null
  // Run a tiny script that inspects DSH_WORKFLOW_IPC_URL and tries an unauthenticated POST
  const res = await runPythonWorkflowOverIpc({
    script: [
      'import os, urllib.request, urllib.error',
      'url = os.environ["DSH_WORKFLOW_IPC_URL"] + "/log"',
      'req = urllib.request.Request(url, data=b"{}", method="POST", headers={"Content-Type": "application/json"})',
      'try:',
      '    urllib.request.urlopen(req)',
      '    return "unexpected-200"',
      'except urllib.error.HTTPError as e:',
      '    return e.code',
    ].join('\n'),
    agentDriver: fakeAgentDriver,
    toolExecutor: {},
  })
  assert.equal(res.ok, true)
  assert.equal(res.returnValue, 401)
  void capturedUrl
})
