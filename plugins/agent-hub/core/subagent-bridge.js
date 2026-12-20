/**
 * Subagent provider & delegation tool bridge for Agent Hub.
 *
 * Manages two independent Cordis lifecycles cleanly so out-of-order injection
 * (`subagents`+`tools` vs `systemPrompt`) and read-only config updates never
 * double-mount or silently drop registrations:
 *  1. `mountSubagents(entries)` / `clearSubagents()` — registers each enabled
 *     `roles.subagent` provider with `ctx.subagents.registerProvider(...)` and
 *     model-facing tool `subagent_<id>` with `ctx.tools.register(...)`.
 *  2. `syncSystemPrompt(delegation)` / `clearSystemPrompt()` — registers the
 *     dynamic `agent-hub:delegation` system prompt section on `ctx.systemPrompt`.
 */

import { createHash } from 'node:crypto'
import { getService, normalizeAbortError } from './policy.js'

const NO_START_CAPABILITIES = Object.freeze({
  agentOptions: false,
  agentPreset: false,
  outputSchema: false,
  depthLimit: false,
})

export class SubagentBridge {
  constructor(ctx) {
    this.ctx = ctx
    this.subagentDisposers = []
    this.promptDisposers = []
    this.registered = []
  }

  /**
   * Convenience wrapper mounting both subagents/tools and system-prompt guidance.
   * Used by callers without `ctx.inject` or on read-only in-place reloads.
   */
  mount(entries, delegation) {
    this.mountSubagents(entries)
    this.syncSystemPrompt(delegation)
  }

  /** Mount `ctx.subagents` providers and `ctx.tools` delegation tools. */
  mountSubagents(entries) {
    this.clearSubagents()
    const subagents = getService(this.ctx, 'subagents')
    const tools = getService(this.ctx, 'tools')

    for (const { config, driver } of entries) {
      if (!config.enabled || !config.roles?.subagent) continue
      const providerName = config.subagentProviderName
      const toolName = config.toolName

      if (subagents) {
        try {
          const provider = {
            name: providerName,
            capabilities: NO_START_CAPABILITIES,
            inheritsParentContext: false,
            start: request => driver.runSubagent(request),
          }
          const disposeProvider = subagents.registerProvider(provider)
          if (typeof disposeProvider === 'function') this.subagentDisposers.push(disposeProvider)
        } catch (error) {
          this.ctx.logger?.warn?.(`agent-hub: could not register subagent provider "${providerName}": ${error.message}`)
          continue
        }
      }

      if (tools && subagents) {
        try {
          const definition = buildSubagentToolDefinition(subagents, config, providerName, toolName)
          const disposeTool = tools.register(definition)
          if (typeof disposeTool === 'function') this.subagentDisposers.push(disposeTool)
          this.registered.push({ id: config.id, providerName, toolName, config })
        } catch (error) {
          this.ctx.logger?.warn?.(`agent-hub: could not register tool "${toolName}": ${error.message}`)
        }
      }
    }
  }

  /** Mount or refresh the `agent-hub:delegation` section on `ctx.systemPrompt`. */
  syncSystemPrompt(delegation) {
    this.clearSystemPrompt()
    const systemPrompt = getService(this.ctx, 'systemPrompt')
    if (!systemPrompt || !delegation?.enabled) return

    const promptText = buildDelegationPromptText(this.registered, delegation)
    if (!promptText) return

    const order = typeof systemPrompt.getSectionOrder === 'function'
      ? systemPrompt.getSectionOrder('TOOL_SUBAGENT') + 1
      : 450
    const disposeSection = systemPrompt.section({
      name: 'agent-hub:delegation',
      order,
      text: () => buildDelegationPromptText(this.registered, delegation),
    })
    if (typeof disposeSection === 'function') this.promptDisposers.push(disposeSection)
  }

  /**
   * Build optional workspace context note for external orchestrators (ACP / Claude Code / Codex).
   * Intentionally avoids advertising uncallable DSH `subagent_*` tool names as direct tools,
   * while preserving the user's explicit `delegation.instructions`.
   */
  externalOrchestratorPreamble(currentProviderId, delegation, hasUi = false) {
    if (!delegation?.enabled || !delegation.shareWithExternalOrchestrators) return ''
    const others = this.registered.filter(item => item.id !== currentProviderId)
    const preferred = new Set(delegation.additionalAgents ?? [])
    const selected = others.filter(item => preferred.has(item.toolName) || preferred.has(item.id) || item.config.advertiseToOrchestrator)
    const customInstructions = hasUi ? nativeInstructions(delegation.instructions) : typeof delegation.instructions === 'string' ? delegation.instructions.trim() : ''
    if (selected.length === 0 && !customInstructions) return ''

    const lines = ['[DeepSeek Harness Agent Hub — workspace context]']
    if (selected.length > 0) {
      lines.push('Companion agents also configured in the user\'s DeepSeek Harness profile (managed externally by DeepSeek Harness; do not attempt to invoke DSH subagent_* tool names directly unless an MCP tool explicitly exposes them):')
      for (const item of selected) {
        lines.push(`- ${item.config.displayName} (${item.config.driver})${item.config.roleHint ? `: ${item.config.roleHint}` : ''}`)
      }
    }
    if (customInstructions) {
      lines.push(`User delegation guidance: ${customInstructions}`)
    }
    return `${lines.join('\n')}\n`
  }

  clearSubagents() {
    const prev = this.subagentDisposers
    this.subagentDisposers = []
    this.registered = []
    for (let i = prev.length - 1; i >= 0; i--) {
      try { prev[i]() } catch {}
    }
  }

  clearSystemPrompt() {
    const prev = this.promptDisposers
    this.promptDisposers = []
    for (let i = prev.length - 1; i >= 0; i--) {
      try { prev[i]() } catch {}
    }
  }

  clear() {
    this.clearSystemPrompt()
    this.clearSubagents()
  }
}

// Intelligent UI already owns its native Host section. Strip only the exact
// opt-in external suffix from this second, native copy. Never edit stored policy.
function nativeInstructions(instructions) {
  if (typeof instructions !== 'string') return ''
  const text = instructions.trim()
  const at = text.lastIndexOf('[Intelligent UI · DSH]')
  if (at < 0 || (at && !text.slice(0, at).endsWith('\n\n'))) return text
  const hash = createHash('sha256').update(text.slice(at)).digest('hex')
  return ['a1d8738a65d8ae46d23597da95c1f07484d5d8216f73e0404bcd90d23d1a326f',
    'd3b6d82faea104d1913e048f394c9bdb98503cddcc9a4241bd233bb35c531843',
    '3f156d821bbef7313a7d56a883cd1c766e8a05ead40360806857cbb09f511e38',
    '0428d0915c6dd1eef924b953aace0c79f0605f1a15b373784dfea0b7bd26181b'].includes(hash)
    ? text.slice(0, at).trim() : text
}

export function buildDelegationPromptText(registered, delegation) {
  if (!delegation?.enabled) return ''
  const preferred = new Set(delegation.additionalAgents ?? [])
  const advertised = registered.filter(item =>
    preferred.has(item.toolName)
    || preferred.has(item.id)
    || item.config.advertiseToOrchestrator,
  )
  const customInstructions = nativeInstructions(delegation.instructions)
  if (advertised.length === 0 && !customInstructions) return ''

  const lines = [
    '## Additional Subagents (Agent Hub)',
    'The user configured the following additional specialist agents via Agent Hub. Start independent delegations together in one assistant turn and wait for their completion notices:',
  ]
  for (const item of advertised) {
    const hint = item.config.roleHint ? ` — ${item.config.roleHint}` : ''
    const isPriority = preferred.has(item.toolName) || preferred.has(item.id)
    const modeNote = item.config.driver === 'openai-compat' ? ', stateless text/analysis API' : ''
    lines.push(`- \`${item.toolName}\` (${item.config.displayName}, ${item.config.driver}${modeNote}${isPriority ? ', recommended' : ''})${hint}`)
  }
  if (customInstructions) {
    lines.push('', `User delegation policy: ${customInstructions}`)
  }
  return lines.join('\n')
}

function buildSubagentToolDefinition(subagents, config, providerName, toolName) {
  const hint = config.roleHint ? ` Specialty: ${config.roleHint}` : ''
  const statelessNote = config.driver === 'openai-compat'
    ? ' Note: This HTTP API subagent runs a single stateless text/analysis completion with no local file or shell tools; include all needed code/context directly in the prompt.'
    : ''
  return {
    name: toolName,
    description:
      `Delegate a self-contained task to ${config.displayName} (${config.driver} via Agent Hub).`
      + `${hint}${statelessNote} This tool starts an independently managed subagent in its own context and immediately returns its name.`
      + ' When it finishes, the runtime automatically delivers its completion notice with the final answer.'
      + ' This backend does not accept follow-up messages.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['description', 'prompt'],
      properties: {
        cwd: {
          type: 'string',
          description: 'Initial child working directory. Omitted inherits the current workspace directory.',
        },
        description: {
          type: 'string',
          description: 'A short (3-5 word) description of the delegated task, for display in Trajectory.',
        },
        name: {
          type: 'string',
          description: 'Optional short name for the subagent (lower-case letters, digits, hyphens; lead is reserved).',
        },
        prompt: {
          type: 'string',
          description: 'The complete, self-contained task for the subagent. Include all relevant context.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'name'],
        properties: {
          kind: { type: 'string', const: 'activation' },
          name: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
      presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec?.agent
      if (!parent) {
        throw new Error(`${toolName}: requires a calling agent (exec.agent was undefined)`)
      }
      if (exec.signal?.aborted) {
        throw normalizeAbortError(exec.signal.reason, `${toolName}: aborted`)
      }
      const started = await subagents.startActivation({
        provider: providerName,
        label: args.description,
        ...(args.name === undefined ? {} : { name: args.name }),
        ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
        prompt: [{ type: 'text', text: args.prompt }],
        parent,
        signal: exec.signal,
        delivery: 'parent',
      })
      return { kind: 'activation', name: started.name }
    },
  }
}
