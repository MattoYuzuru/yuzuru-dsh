import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  listAvailableModels,
  negotiateReasoningEffort,
  normalizeModelInput,
  resolveOutputBudget,
  resolveWorkerModelSelection,
  selectNativeFallbackRoute,
} from '../core/model-router.js'
import {
  SWARM_ALL_TOOL_NAMES,
  SWARM_WORKER_TOOL_NAMES,
  SwarmToolAccessRegistry,
  createSwarmTools,
} from '../core/agent/tools.js'
import {
  COORDINATOR_PROMPT_TEXT,
  PROMPT_SECTION_ORDER,
  registerPromptSection,
} from '../core/agent/prompt-section.js'
import { InMemorySwarmRepository } from '../core/storage/repository.js'
import { SwarmService } from '../core/service/swarm-service.js'

const SUPPORTED_SCHEMA_KEYS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties',
  'items', 'enum', 'const', 'description', 'title', 'default', 'examples',
])

function assertPtcCompatibleSchema(node, path = 'schema') {
  assert.equal(typeof node, 'object', `${path} must be object`)
  assert.notEqual(node, null)
  for (const key of Object.keys(node)) {
    assert.ok(SUPPORTED_SCHEMA_KEYS.has(key), `${path}.${key} is outside DSH 0.4.0 supported JSON Schema subset`)
  }
  if (node.properties) {
    for (const [k, child] of Object.entries(node.properties)) {
      assertPtcCompatibleSchema(child, `${path}.properties.${k}`)
    }
  }
  if (node.items) {
    assertPtcCompatibleSchema(node.items, `${path}.items`)
  }
  if (node.oneOf) {
    assert.ok(Array.isArray(node.oneOf) && node.oneOf.length >= 2)
    node.oneOf.forEach((branch, i) => assertPtcCompatibleSchema(branch, `${path}.oneOf[${i}]`))
  }
}

test('model-router maps tiers across DSH providers, negotiates efforts, and reads localModelQuota cleanly', async () => {
  const ctxWithQuota = {
    get(name) {
      if (name === 'llm') {
        return {
          listProviders: () => [
            { id: 'google', name: 'Google' },
            { id: 'openai', name: 'OpenAI' },
            { id: 'zai-54', name: 'Z.AI' },
          ],
          listConfigurableProviders: () => [{ id: 'qwen-token-plan-individual', name: 'Qwen' }],
          listModels: async p => p === 'google' ? [{ id: 'gemini-4-hydrogen' }, { id: 'gemini-4-neon' }] : [],
          resolveCallConfig: async cfg => ({
            model: {
              id: cfg.model,
              supportedReasoningEfforts: cfg.provider === 'zai-54' ? ['off', 'low', 'max'] : ['low', 'medium', 'high'],
              maxOutputTokens: 16384,
            },
          }),
        }
      }
      if (name === 'localAgentHub') {
        return { listRoutes: async () => [{ provider: 'agent-hub:antigravity', name: 'Antigravity' }] }
      }
      if (name === 'localModelQuota') {
        return {
          getSnapshot: async () => ({
            providers: [{ id: 'google', remainingPercent: 84, resetAt: '2026-12-27T18:00:00Z' }],
          }),
        }
      }
      return undefined
    },
  }

  const parent = { model: { current: () => ({ provider: 'google', model: 'gemini-4-neon' }) } }

  const flashLite = await resolveWorkerModelSelection(ctxWithQuota, { parent, requestedModel: 'flash_lite' })
  assert.equal(flashLite.provider, 'google')
  assert.equal(flashLite.model, 'gemini-4-hydrogen')

  const zaiPro = await resolveWorkerModelSelection(ctxWithQuota, {
    parent,
    requestedModel: 'zai-54/glm-5.4',
    reasoningEffort: 'xhigh',
  })
  assert.equal(zaiPro.provider, 'zai-54')
  assert.equal(zaiPro.model, 'glm-5.4')
  assert.equal(zaiPro.reasoningEffort, 'max') // xhigh mapped safely to max for zai-54

  assert.equal(negotiateReasoningEffort('openai', 'gpt-6.3-astra', 'xhigh', { supportedReasoningEfforts: ['low', 'high'] }), 'high')
  assert.equal(resolveOutputBudget(64000, { maxOutputTokens: 16384 }), 16384)

  const catalog = await listAvailableModels(ctxWithQuota, { parent })
  assert.equal(catalog.quotaAvailable, true)
  const gEntry = catalog.providers.find(p => p.id === 'google')
  assert.equal(gEntry.quota.remainingPercent, 84)
  assert.ok(catalog.providers.some(p => p.id === 'agent-hub:antigravity'))

  // Clean degradation when localModelQuota is absent
  const ctxNoQuota = {
    get: name => name === 'llm' ? { listProviders: () => [{ id: 'deepseek-official' }] } : undefined,
  }
  const catalogNoQuota = await listAvailableModels(ctxNoQuota, {})
  assert.equal(catalogNoQuota.quotaAvailable, false)

  // Native fallback when parent uses external agent-hub orchestrator
  const externalParent = { model: { current: () => ({ provider: 'agent-hub:codex', model: 'gpt-6.3-astra' }) } }
  const nativeRoute = await selectNativeFallbackRoute(ctxWithQuota, { parent: externalParent })
  assert.equal(nativeRoute.provider, 'google')
})

test('model-router parses agent-hub:<id> and subagent_<id> without "/" as external agent-hub providers', async () => {
  assert.deepEqual(normalizeModelInput('agent-hub:antigravity'), { provider: 'agent-hub:antigravity', model: undefined })
  assert.deepEqual(normalizeModelInput('agent-hub:codex/gpt-6.3-astra'), { provider: 'agent-hub:codex', model: 'gpt-6.3-astra' })
  assert.deepEqual(normalizeModelInput('subagent_antigravity'), { provider: 'agent-hub:antigravity', model: undefined })
  assert.deepEqual(normalizeModelInput({ model: 'agent-hub:codex' }), {
    provider: 'agent-hub:codex',
    model: undefined,
    reasoningEffort: undefined,
    maxTokens: undefined,
  })

  const mockCtx = {
    get(name) {
      if (name === 'llm') {
        return {
          listProviders: () => [{ id: 'zai-54', models: [{ id: 'glm-5.4' }] }],
          listModels: async pid => (pid === 'zai-54' ? [{ id: 'glm-5.4' }] : []),
        }
      }
      if (name === 'localAgentHub') {
        return {
          listProviders: () => [
            { id: 'antigravity', enabled: true, driver: 'acp', subagentProviderName: 'agent-hub:antigravity' },
            { id: 'codex', enabled: true, driver: 'codex', subagentProviderName: 'agent-hub:codex' },
          ],
          getCatalog: () => ({
            providers: {
              antigravity: { models: ['gemini-4-neon'] },
            },
          }),
        }
      }
      return undefined
    },
  }
  const parent = { model: { current: () => ({ provider: 'zai-54', model: 'glm-5.4', reasoningEffort: 'max' }) } }

  const agy = await resolveWorkerModelSelection(mockCtx, { parent, requestedModel: 'agent-hub:antigravity' })
  assert.equal(agy.provider, 'agent-hub:antigravity')
  assert.equal(agy.model, 'gemini-4-neon')
  assert.equal(agy.reasoningEffort, undefined)

  const codex = await resolveWorkerModelSelection(mockCtx, { parent, requestedModel: 'agent-hub:codex' })
  assert.equal(codex.provider, 'agent-hub:codex')
  assert.notEqual(codex.model, 'glm-5.4')
  assert.notEqual(codex.model, 'agent-hub:codex')

  const subAgy = await resolveWorkerModelSelection(mockCtx, { parent, requestedModel: 'subagent_antigravity' })
  assert.equal(subAgy.provider, 'agent-hub:antigravity')
  assert.equal(subAgy.model, 'gemini-4-neon')
})

test('all 4 Swarm tools satisfy DSH 0.4.0 output schema contract and omit timeoutMs', async () => {
  const repo = new InMemorySwarmRepository()
  const service = new SwarmService({}, repo)
  const tools = createSwarmTools(service)

  assert.deepEqual(tools.map(t => t.name), SWARM_ALL_TOOL_NAMES)
  for (const def of tools) {
    assert.equal(def.timeoutMs, undefined, `${def.name} must omit timeoutMs`)
    assert.ok(def.output && typeof def.output === 'object', `${def.name} must define output`)
    assert.equal(typeof def.output.render, 'function', `${def.name} must define output.render`)
    assertPtcCompatibleSchema(def.output.schema, `${def.name}.output.schema`)
    assertPtcCompatibleSchema(def.parameters, `${def.name}.parameters`)
  }

  // Also test with real DSH 0.4.0 assertSupportedJsonSchema if app.asar is mounted
  const dshJsonSchemaPath = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/types/json-schema.js'
  if (existsSync(dshJsonSchemaPath) && process.versions.electron) {
    const { assertSupportedJsonSchema } = await import(dshJsonSchemaPath)
    for (const def of tools) {
      assertSupportedJsonSchema(def.output.schema)
      assertSupportedJsonSchema(def.parameters)
    }
  }

  await service.dispose()
})

test('SwarmToolAccessRegistry and systemPrompt.section enforce root/worker/chat/minimal and PTC admission', () => {
  const registry = new SwarmToolAccessRegistry()
  const repo = new InMemorySwarmRepository()
  const service = new SwarmService({}, repo, { toolRegistry: registry })
  for (const def of createSwarmTools(service)) registry.registerDefinition(def)

  let registeredSection = null
  const mockCtx = {
    get(name) {
      if (name === 'systemPrompt') {
        return {
          section(spec) {
            registeredSection = spec
            return () => {}
          },
        }
      }
      if (name === 'tools') {
        return {
          getAll: scope => registry.getAll(scope),
          names: scope => ({
            known: new Set(registry.getAll(scope).map(t => t.name)),
          }),
        }
      }
      return undefined
    },
  }
  registry.bindContext(mockCtx)
  registerPromptSection(mockCtx)

  assert.equal(registeredSection.order, PROMPT_SECTION_ORDER)
  assert.equal(PROMPT_SECTION_ORDER, 2595)
  // Baseline prompt stays <= 120 tokens
  const wordCount = COORDINATOR_PROMPT_TEXT.split(/\s+/).length
  assert.ok(wordCount <= 90, `Baseline prompt too long (${wordCount} words)`)

  const rootAgent = { id: 'root-1', session: { header: { id: 'root-1', agentPreset: 'standard' } } }
  const chatAgent = { id: 'chat-1', session: { header: { id: 'chat-1', agentPreset: 'chat' } } }
  const minimalAgent = { id: 'min-1', session: { header: { id: 'min-1', agentPreset: 'minimal' } } }
  const foreignSubagent = { id: 'sub-1', session: { header: { id: 'sub-1', origin: 'subagent', delegationDepth: 1 } } }
  const swarmWorker = { id: 'w-1', session: { header: { id: 'w-1', origin: 'subagent', delegationDepth: 1 } } }
  registry.registerWorkerAgent(swarmWorker, { swarmId: 's1', memberName: 'w1' })

  assert.deepEqual(registry.getAll(rootAgent).map(t => t.name), SWARM_ALL_TOOL_NAMES)
  assert.deepEqual(registry.getAll(chatAgent), [])
  assert.deepEqual(registry.getAll(minimalAgent), [])
  assert.deepEqual(registry.getAll(foreignSubagent), [])
  assert.deepEqual(registry.getAll(swarmWorker).map(t => t.name), SWARM_WORKER_TOOL_NAMES)

  // Native declaration admission
  const nativeText = registeredSection.text({
    scope: rootAgent,
    toolStep: { declarations: [{ name: 'swarm' }, { name: 'post_message' }] },
  })
  assert.ok(nativeText.includes('Swarm'))

  // PTC `run_code` + `tools.names(agent).known` admission
  const ptcRootText = registeredSection.text({
    scope: rootAgent,
    toolStep: { declarations: [{ name: 'run_code' }] },
  })
  assert.ok(ptcRootText.includes('Swarm'))

  const ptcWorkerText = registeredSection.text({
    scope: swarmWorker,
    toolStep: { declarations: [{ name: 'run_code' }] },
  })
  assert.ok(ptcWorkerText.includes('Swarm Worker'))

  const ptcChatText = registeredSection.text({
    scope: chatAgent,
    toolStep: { declarations: [{ name: 'run_code' }] },
  })
  assert.equal(ptcChatText, '')
})
