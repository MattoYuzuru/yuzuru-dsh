/**
 * Root-session `run_workflow` tool registration (`ctx.tools.include`).
 *
 * Host-plane scoping:
 *  - Visible ONLY to root agents outside restricted presets (`chat`, `minimal`).
 *  - Output schema strictly obeys `dsh-tools` `assertSupportedJsonSchema` (`ptc`-compatible).
 *  - Explicitly omits `timeoutMs` so `dsh-tool-call-timeout-policy` never aborts long workflows.
 */

import { getOptionalService } from '../shared/cordis-utils.js'

export const WORKFLOW_TOOL_NAMES = Object.freeze(['run_workflow'])

const RESTRICTED_PRESETS = new Set(['chat', 'minimal'])

export function isRootAgent(ctx, agent) {
  if (!agent?.id) return false
  const subagents = getOptionalService(ctx, 'subagents')
  if (subagents && typeof subagents.rootOf === 'function') {
    try {
      return subagents.rootOf(agent) === agent
    } catch {
      return false
    }
  }
  const header = agent?.session?.header
  if (header?.origin === 'subagent' || header?.parentSession) return false
  return true
}

export function isRestrictedPreset(ctx, agent) {
  if (!agent) return false
  const headerPreset = agent?.session?.header?.agentPreset
  if (typeof headerPreset === 'string' && RESTRICTED_PRESETS.has(headerPreset.toLowerCase())) {
    return true
  }
  const agentPresets = getOptionalService(ctx, 'agentPresets') ?? getOptionalService(agent.ctx, 'agentPresets')
  if (!agentPresets) return false
  try {
    const composed = typeof agentPresets.composedPreset === 'function' && agent.ctx
      ? agentPresets.composedPreset(agent.ctx)
      : undefined
    if (typeof composed === 'string' && RESTRICTED_PRESETS.has(composed.toLowerCase())) return true
    const forSession = typeof agentPresets.presetForSession === 'function' && agent.session
      ? agentPresets.presetForSession(agent.session)
      : undefined
    if (typeof forSession === 'string' && RESTRICTED_PRESETS.has(forSession.toLowerCase())) return true
  } catch {
    return false
  }
  return false
}

export const RUN_WORKFLOW_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    id: { type: 'string' },
    status: { type: 'string', enum: ['pending_approval', 'running', 'completed', 'failed', 'stopped'] },
    title: { type: 'string' },
    currentPhase: { type: 'string' },
    phases: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          startedAt: { type: 'string' },
        },
        additionalProperties: true,
      },
    },
    logs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seq: { type: 'integer' },
          level: { type: 'string' },
          text: { type: 'string' },
        },
        additionalProperties: true,
      },
    },
    agents: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
      },
    },
    tokens: {
      type: 'object',
      properties: {
        inputTokens: { type: 'integer' },
        outputTokens: { type: 'integer' },
        cacheReadTokens: { type: 'integer' },
        cacheWriteTokens: { type: 'integer' },
        totalTokens: { type: 'integer' },
      },
      additionalProperties: true,
    },
    returnValue: {},
    error: { type: 'string' },
    traceback: { type: 'string' },
    async: { type: 'boolean' },
  },
  required: ['id', 'status'],
  additionalProperties: true,
})

function renderWorkflowOutput(_args, value) {
  if (!value || typeof value !== 'object') {
    return [{ type: 'text', text: String(value ?? '') }]
  }
  const lines = [
    `Workflow ${value.id || ''} [${value.status || 'unknown'}] — ${value.title || 'Dynamic Workflow'}`,
  ]
  if (Array.isArray(value.phases) && value.phases.length > 0) {
    lines.push(`Phases: ${value.phases.map(p => p.name).join(' -> ')}`)
  }
  if (Array.isArray(value.agents) && value.agents.length > 0) {
    lines.push(`Agents: ${value.agents.length} (${value.tokens?.totalTokens ?? 0} tokens)`)
  }
  if (Array.isArray(value.logs) && value.logs.length > 0) {
    lines.push('Logs:')
    for (const entry of value.logs.slice(-40)) {
      lines.push(`  ${entry.text}`)
    }
  }
  if (value.returnValue !== null && value.returnValue !== undefined) {
    lines.push(`Return: ${typeof value.returnValue === 'string' ? value.returnValue : JSON.stringify(value.returnValue)}`)
  }
  if (value.error) {
    lines.push(`Error: ${value.error}`)
    if (value.traceback) lines.push(value.traceback)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

export function createWorkflowToolDefinition(ctx, service) {
  return {
    name: 'run_workflow',
    description:
      'Execute an approved Python 3 orchestration script using the Dynamic Workflows DSL '
      + '(top-level await, agent(), parallel(), pipeline(), phase(), log(), with_budget(), '
      + 'tokens_used(), trajectory(), call_tool()). Runs saved .agents/workflows/*.py scripts '
      + 'or inline Python scripts after user approval.',
    parameters: {
      type: 'object',
      properties: {
        Script: {
          type: 'string',
          description: 'Inline Python 3 workflow script (top-level await supported). Requires Script or ScriptPath.',
        },
        ScriptPath: {
          type: 'string',
          description: 'Path or saved workflow name (from .agents/workflows/ or ~/.dsh/workflows/) to a .py script.',
        },
        Description: {
          type: 'string',
          description: 'Concise human-readable description of what the workflow does.',
        },
        Args: {
          type: 'object',
          additionalProperties: true,
          description: 'Arguments dictionary passed into the script as global `args`.',
        },
        Cwd: {
          type: 'string',
          description: 'Optional working directory override.',
        },
        WaitMsBeforeAsync: {
          type: 'integer',
          description: 'Optional milliseconds to wait before returning running handle asynchronously.',
        },
      },
      required: ['Description'],
      additionalProperties: false,
    },
    output: {
      schema: RUN_WORKFLOW_OUTPUT_SCHEMA,
      render: renderWorkflowOutput,
      presentationMeta: (_args, value) => ({
        runId: value?.id ?? null,
        status: value?.status ?? null,
        phaseCount: Array.isArray(value?.phases) ? value.phases.length : 0,
        agentCount: Array.isArray(value?.agents) ? value.agents.length : 0,
      }),
    },
    presentCall: (args = {}) => ({
      card: 'generic',
      title: `Workflow: ${String(args.Description || args.ScriptPath || 'Python script').slice(0, 60)}`,
      kind: 'run',
      rawInput: args,
    }),
    isConcurrencySafe: () => false,
    async execute(args = {}, exec) {
      const parent = exec?.agent
      if (!isRootAgent(ctx, parent) || isRestrictedPreset(ctx, parent)) {
        throw new Error('run_workflow can only be invoked from an unrestricted root session')
      }
      // Security: never allow model tool arguments to inject programmaticApproved.
      return service.runWorkflow({
        Script: args.Script,
        ScriptPath: args.ScriptPath,
        Description: args.Description,
        Args: args.Args,
        cwd: args.Cwd,
        WaitMsBeforeAsync: args.WaitMsBeforeAsync,
        parent,
        sessionId: parent?.id ?? null,
      }, exec?.signal)
    },
  }
}

export function registerWorkflowTools(ctx, service) {
  const tools = getOptionalService(ctx, 'tools')
  if (!tools || typeof tools.include !== 'function') {
    if (tools && typeof tools.register === 'function') {
      return tools.register(createWorkflowToolDefinition(ctx, service))
    }
    return () => {}
  }

  const def = createWorkflowToolDefinition(ctx, service)
  const visible = scope => scope === undefined || (isRootAgent(ctx, scope) && !isRestrictedPreset(ctx, scope))

  return tools.include({
    get: (name, scope) => (name === def.name && visible(scope) ? def : undefined),
    getAll: scope => (visible(scope) ? [def] : []),
  })
}
