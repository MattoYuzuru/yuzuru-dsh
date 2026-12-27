/**
 * Executes `call_tool(name, **args)` from Python workflows against DSH's tool pipeline,
 * enforcing `tools.restrict`, `tools.guard`, `tools/pre-execute`, and permission presets
 * across both `native` and `ptc` registries.
 */

import { randomUUID } from 'node:crypto'
import { getOptionalService } from '../shared/cordis-utils.js'
import { resolveEffectiveSandboxMode } from './approval.js'

const BLOCKED_WORKFLOW_TOOLS = new Set([
  'run_workflow',
  'run_code',
  'boost_run',
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
  'teamwork',
  'factory_orchestrate',
  'factory_control',
  'factory_inspect',
  'invoke_subagent',
  'define_subagent',
  'cua',
  'cua_run_code',
])

function isBlockedWorkflowTool(toolName) {
  return BLOCKED_WORKFLOW_TOOLS.has(toolName) || toolName.startsWith('cua_')
}

const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor', 'delete'])
const SHELL_TOOL_NAMES = new Set(['bash', 'bash_persistent', 'pwsh', 'pwsh_persistent', 'terminal', 'exec'])

function extractResultText(result) {
  if (!result) return ''
  if (typeof result === 'string') return result
  if (Array.isArray(result.content)) {
    return result.content
      .map(block => (block?.type === 'text' ? String(block.text ?? '') : JSON.stringify(block)))
      .join('\n')
  }
  return JSON.stringify(result)
}

export class WorkflowToolExecutor {
  constructor(ctx) {
    this.ctx = ctx
    this._pipelineClassPromise = null
  }

  async _loadPipelineClass() {
    if (!this._pipelineClassPromise) {
      this._pipelineClassPromise = import('@deepseek-ai/dsh-tools/pipeline')
        .then(mod => mod?.ToolExecutionPipeline ?? null)
        .catch(() => null)
    }
    return this._pipelineClassPromise
  }

  async callTool({ name, args = {}, parent = null, signal = undefined } = {}) {
    const toolName = String(name ?? '').trim()
    if (!toolName) {
      throw Object.assign(new Error('call_tool requires a non-empty tool name'), { code: 'INVALID_TOOL_NAME' })
    }
    if (isBlockedWorkflowTool(toolName)) {
      throw Object.assign(new Error(`Tool "${toolName}" cannot be invoked recursively inside a workflow`), {
        code: 'TOOL_BLOCKED',
        toolName,
      })
    }

    const tools = getOptionalService(this.ctx, 'tools')
    if (!tools) {
      throw Object.assign(new Error('DSH tools service is unavailable'), { code: 'TOOLS_UNAVAILABLE', toolName })
    }

    const cleanArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
    const resolveDef = () => {
      if (typeof tools.getRegistration === 'function') return tools.getRegistration(toolName, parent)
      if (typeof tools.get === 'function') return tools.get(toolName, parent)
      return undefined
    }

    const def = resolveDef()
    if (!def) {
      throw Object.assign(new Error(`Tool "${toolName}" is not available in this session`), {
        code: 'UNKNOWN_TOOL',
        toolName,
      })
    }

    // Check permission preset / sandbox mode when no external pre-execute pipeline exists or as defense-in-depth
    const sandboxMode = resolveEffectiveSandboxMode(this.ctx, parent)
    if (sandboxMode === 'read-only' && (WRITE_TOOL_NAMES.has(toolName) || SHELL_TOOL_NAMES.has(toolName))) {
      throw Object.assign(new Error(`Tool "${toolName}" is denied in read-only mode`), {
        code: 'PERMISSION_DENIED',
        toolName,
      })
    }

    const callId = `wf-tool-${randomUUID().slice(0, 12)}`
    const execSignal = signal ?? AbortSignal.timeout(120_000)

    // Path A: Use DSH's real ToolExecutionPipeline (runs tools/pre-execute, approval, tools.guard, tools/execute)
    const ToolExecutionPipeline = await this._loadPipelineClass()
    if (ToolExecutionPipeline && typeof tools.checkGuards === 'function' && this.ctx?.waterfall) {
      const pipeline = new ToolExecutionPipeline(this.ctx, {
        get: (n, scope) => (typeof tools.getRegistration === 'function' ? tools.getRegistration(n, scope) : tools.get(n, scope)),
      })
      const prepared = await pipeline.prepare({
        callId,
        rootCallId: callId,
        name: toolName,
        arguments: cleanArgs,
        signal: execSignal,
        ...(parent ? { agent: parent } : {}),
      })

      let settledResult
      if (prepared.kind === 'dispatch') {
        const dispatched = await pipeline.dispatch(prepared.exec)
        settledResult = dispatched.kind === 'post-result'
          ? await pipeline.complete(prepared.exec, dispatched.result)
          : dispatched.result
      } else if (prepared.kind === 'post-result') {
        settledResult = await pipeline.complete(prepared.exec, prepared.result)
      } else {
        settledResult = prepared.result
      }

      if (settledResult?.isError) {
        const errMsg = settledResult.error?.message || extractResultText(settledResult) || `Tool "${toolName}" failed`
        throw Object.assign(new Error(errMsg), {
          code: settledResult.error?.info?.code || 'TOOL_ERROR',
          toolName,
        })
      }
      return extractResultText(settledResult)
    }

    // Path B: Standalone / mock host fallback enforcing `tools.checkGuards`
    const mockExec = {
      callId,
      rootCallId: callId,
      name: toolName,
      arguments: cleanArgs,
      signal: execSignal,
      ...(parent ? { agent: parent } : {}),
    }
    if (typeof tools.checkGuards === 'function') {
      const denial = tools.checkGuards(mockExec)
      if (denial) {
        const reason = typeof denial === 'string' ? denial : (denial.reason || `Tool "${toolName}" denied by guard`)
        throw Object.assign(new Error(reason), {
          code: denial?.info?.code || 'GUARD_DENIED',
          toolName,
        })
      }
    }

    if (typeof tools.execute === 'function' && tools.get?.(toolName, parent)) {
      const batch = await tools.execute({
        calls: [{ id: callId, name: toolName, arguments: JSON.stringify(cleanArgs) }],
        signal: execSignal,
        ...(parent ? { agent: parent } : {}),
      })
      const first = batch?.results?.[0]?.result
      if (first?.isError) {
        throw Object.assign(new Error(first.error?.message || extractResultText(first)), {
          code: first.error?.info?.code || 'TOOL_ERROR',
          toolName,
        })
      }
      return extractResultText(first)
    }

    const raw = await def.execute(cleanArgs, mockExec)
    if (raw && typeof raw === 'object' && raw.isError) {
      throw Object.assign(new Error(raw.error?.message || extractResultText(raw)), {
        code: raw.error?.info?.code || 'TOOL_ERROR',
        toolName,
      })
    }
    return typeof raw === 'string' ? raw : (raw?.content ? extractResultText(raw) : JSON.stringify(raw ?? ''))
  }
}
