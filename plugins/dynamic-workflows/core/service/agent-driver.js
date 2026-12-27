/**
 * Child agent driver for Dynamic Workflows (`agent(...)` and multi-turn `a = agent(...); await a(...)`).
 *
 * Uses `ctx.agents.create` for full multi-turn DSH native sessions with scoped
 * `submit_result` JSON schema enforcement, and cleanly supports `ctx.subagents.startActivation`
 * for `agent-hub` external providers (`agent-hub:antigravity`, `agent-hub:codex`,
 * `agent-hub:claude-code`) and headless/mocked environments.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { getOptionalService } from '../shared/cordis-utils.js'
import { WorkflowExecutionError } from '../shared/errors.js'
import { parseFencedJsonResult, validateJsonSchema } from '../shared/json-schema.js'
import { resolveWorkerRoute } from '../model-router.js'
import { createEphemeralWorktree } from './worktree-helper.js'
import { resolveDshHomeDir } from './discovery.js'

const READ_ONLY_ALLOW_NAMES = new Set([
  'read', 'glob', 'grep', 'search', 'list_dir', 'find_files',
  'web_search', 'web_fetch', 'fetch_url', 'view_file',
])

const FORBIDDEN_CHILD_TOOLS = new Set([
  'run_workflow', 'boost_run', 'swarm', 'post_message', 'read_board', 'swarm_wait',
  'teamwork', 'factory_orchestrate', 'factory_control', 'factory_inspect',
  'invoke_subagent', 'define_subagent', 'subagent', 'team_task_create',
  'team_task_update', 'team_task_list', 'send_message', 'wait_agent',
  'list_agents', 'interrupt_agent',
])

function readCustomAgentInstructions(typeName, cwd) {
  const raw = String(typeName ?? '').trim()
  if (!raw || raw === 'self' || raw === 'research') return null
  if (raw.startsWith('.') || raw.includes('..') || raw.includes('/') || raw.includes('\\')) return null
  const safeName = raw.replace(/[^A-Za-z0-9_.-]/g, '')
  if (!safeName || safeName.startsWith('.') || safeName.includes('..')) return null
  const candidates = [
    cwd ? resolve(cwd, '.agents', 'agents', `${safeName}.md`) : null,
    cwd ? resolve(cwd, '.agents', 'agents', safeName, 'agent.md') : null,
    join(resolveDshHomeDir(), 'agents', `${safeName}.md`),
    join(homedir(), '.dsh', 'agents', `${safeName}.md`),
  ].filter(Boolean)
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return readFileSync(p, 'utf8').trim()
      } catch {
        // ignore unreadable custom agent file
      }
    }
  }
  return null
}

function extractTextFromContentBlocks(blocks) {
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const b of blocks) {
    if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('')
}

function extractAssistantTextFromEvents(events, startIndex = 0) {
  let lastMessageText = ''
  const streamChunks = []
  for (let i = startIndex; i < events.length; i += 1) {
    const ev = events[i]
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'assistant/message') {
      const text = extractTextFromContentBlocks(ev.data?.message?.content)
      if (text.trim()) {
        lastMessageText = text
        streamChunks.length = 0
      }
    } else if (ev.type === 'assistant/attempt' && Array.isArray(ev.data?.stream)) {
      for (const rec of ev.data.stream) {
        if (typeof rec?.delta === 'string') streamChunks.push(rec.delta)
        else if (typeof rec?.text === 'string') streamChunks.push(rec.text)
      }
    }
  }
  return lastMessageText || streamChunks.join('')
}

export function sumSessionTokenUsage(session) {
  const events = Array.isArray(session?.events) ? session.events : []
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  for (const ev of events) {
    if (ev?.type !== 'assistant/message') continue
    const u = ev.data?.usage
    if (!u || typeof u !== 'object') continue
    if (Number.isFinite(Number(u.inputTokens))) inputTokens += Number(u.inputTokens)
    if (Number.isFinite(Number(u.outputTokens))) outputTokens += Number(u.outputTokens)
    if (Number.isFinite(Number(u.cacheReadTokens))) cacheReadTokens += Number(u.cacheReadTokens)
    if (Number.isFinite(Number(u.cacheWriteTokens))) cacheWriteTokens += Number(u.cacheWriteTokens)
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  }
}

function formatSchemaPromptSuffix(schema, hasSubmitTool) {
  if (!schema) return ''
  const schemaText = JSON.stringify(schema, null, 2)
  if (hasSubmitTool) {
    return [
      '',
      '=== MANDATORY STRUCTURED OUTPUT ===',
      'When finished, you MUST call `submit_result` with a JSON object matching this exact JSON schema (or return a single ```json fenced block matching it):',
      '```json',
      schemaText,
      '```',
    ].join('\n')
  }
  return [
    '',
    '=== MANDATORY FINAL OUTPUT FORMAT ===',
    'At the very end of your final response, output a single fenced ```json block containing ONLY valid JSON conforming strictly to this schema:',
    '```json',
    schemaText,
    '```',
  ].join('\n')
}

function collectRestrictableNames(tools, scope) {
  if (typeof tools?.names === 'function') {
    try {
      const info = tools.names(scope)
      if (info?.restrictable) return new Set(info.restrictable)
      if (info?.known) return new Set(info.known)
    } catch {}
  }
  const names = new Set()
  if (typeof tools?.getAll === 'function') {
    try {
      for (const t of tools.getAll(scope) ?? []) {
        if (t?.name) names.add(t.name)
      }
    } catch {}
    try {
      for (const t of tools.getAll() ?? []) {
        if (t?.name) names.add(t.name)
      }
    } catch {}
  }
  return names
}

function applyWorkerToolPolicy(agentCtx, agent, typeName) {
  const tools = getOptionalService(agentCtx, 'tools')
  if (!tools) return

  const known = collectRestrictableNames(tools, agent)
  if (typeName === 'research' && typeof tools.restrict === 'function') {
    const allow = [...known].filter(name => READ_ONLY_ALLOW_NAMES.has(name))
    if (allow.length > 0) {
      try { tools.restrict({ allow }) } catch {}
    } else {
      const deny = [...known].filter(name => name !== 'run_code')
      if (deny.length > 0) {
        try { tools.restrict({ deny }) } catch {}
      }
    }
  } else if (typeof tools.restrict === 'function') {
    const deny = [...known].filter(name => FORBIDDEN_CHILD_TOOLS.has(name))
    if (deny.length > 0) {
      try { tools.restrict({ deny }) } catch {}
    }
  }

  if (typeof tools.guard === 'function') {
    try {
      tools.guard((exec) => {
        const name = String(exec?.name ?? '')
        if (name === 'cua' || name === 'cua_run_code' || name.startsWith('cua_')) {
          return `Tool "${name}" is blocked inside Dynamic Workflow child agents`
        }
        if (FORBIDDEN_CHILD_TOOLS.has(name)) {
          return `Tool "${name}" is blocked inside Dynamic Workflow child agents`
        }
        if (typeName === 'research' && ['write', 'edit', 'apply_patch', 'str_replace_editor', 'bash', 'pwsh', 'terminal'].includes(name)) {
          return `Tool "${name}" is blocked inside read-only "research" workflow agents`
        }
        return undefined
      })
    } catch {}
  }
}

export class WorkflowAgentDriver {
  constructor(ctx, { customAgentRunner = null } = {}) {
    this.ctx = ctx
    this.customAgentRunner = customAgentRunner
    this.agents = new Map()
  }

  async createAgent({
    agentId = null,
    parent = null,
    cwd = process.cwd(),
    role = null,
    typeName = 'self',
    workspace = 'inherit',
    model = null,
    defaultSchema = null,
    signal = undefined,
    onUpdate = null,
  } = {}) {
    const id = agentId || `wf-agent-${randomUUID().slice(0, 12)}`
    const cleanType = String(typeName || 'self').trim() || 'self'
    const cleanWorkspace = ['inherit', 'branch', 'share'].includes(workspace) ? workspace : 'inherit'

    const worktree = await createEphemeralWorktree({
      cwd,
      mode: cleanWorkspace,
      label: role || cleanType,
    })

    const route = await resolveWorkerRoute(this.ctx, {
      parent,
      model,
      requireNative: cleanType === 'research',
      signal,
    })

    const customInstructions = readCustomAgentInstructions(cleanType, worktree.cwd)
    const entry = {
      id,
      conversationId: id,
      role: role || null,
      typeName: cleanType,
      workspace: cleanWorkspace,
      workspacePath: worktree.cwd,
      worktree,
      route,
      defaultSchema,
      customInstructions,
      parent,
      handle: null,
      status: 'ready',
      turns: 0,
      tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
      history: [],
      pendingStructured: null,
      activeSchemaRef: { current: defaultSchema },
      disposed: false,
      abortController: new AbortController(),
      onUpdate,
    }

    this.agents.set(id, entry)
    onUpdate?.(this.summarizeAgent(entry))
    return this.summarizeAgent(entry)
  }

  summarizeAgent(entry) {
    return {
      agentId: entry.id,
      conversationId: entry.conversationId,
      role: entry.role,
      typeName: entry.typeName,
      workspace: entry.workspace,
      workspacePath: entry.workspacePath,
      model: entry.route ? `${entry.route.provider}/${entry.route.model}` : 'default',
      status: entry.status,
      turns: entry.turns,
      tokens: { ...entry.tokens },
    }
  }

  getTokens(agentId) {
    const entry = this.agents.get(agentId)
    if (!entry) return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 }
    if (entry.handle?.agent?.session) {
      entry.tokens = sumSessionTokenUsage(entry.handle.agent.session)
    }
    return { ...entry.tokens }
  }

  getAllTokens() {
    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    for (const id of this.agents.keys()) {
      const t = this.getTokens(id)
      inputTokens += t.inputTokens
      outputTokens += t.outputTokens
      cacheReadTokens += t.cacheReadTokens
      cacheWriteTokens += t.cacheWriteTokens
    }
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    }
  }

  async _ensureNativeHandle(entry, signal) {
    if (entry.handle) return entry.handle
    const agentsSvc = getOptionalService(this.ctx, 'agents')
    if (!agentsSvc || typeof agentsSvc.create !== 'function') return null
    if (entry.route?.transport === 'external-subagent' || entry.route?.transport === 'external-cli') return null

    const combinedSignal = signal
      ? AbortSignal.any([signal, entry.abortController.signal])
      : entry.abortController.signal

    const sessionId = randomUUID()
    const parentDepth = Number(entry.parent?.session?.header?.delegationDepth ?? 0)
    const hasPresets = Boolean(getOptionalService(this.ctx, 'agentPresets'))
    const handle = await agentsSvc.create({
      sessionId,
      meta: {
        cwd: entry.workspacePath,
        ...(entry.parent?.id ? { parentSession: entry.parent.id } : {}),
        origin: 'subagent',
        delegationDepth: parentDepth + 1,
        ...(hasPresets && entry.parent?.session?.header?.agentPreset
          ? { agentPreset: entry.parent.session.header.agentPreset }
          : {}),
      },
      agentOptions: entry.route
        ? {
            provider: entry.route.provider,
            model: entry.route.model,
            ...(entry.route.reasoningEffort ? { reasoningEffort: entry.route.reasoningEffort } : {}),
            ...(entry.route.maxTokens ? { maxTokens: entry.route.maxTokens } : {}),
          }
        : undefined,
      signal: combinedSignal,
      setup: (agentCtx, childAgent) => {
        applyWorkerToolPolicy(agentCtx, childAgent, entry.typeName)

        const tools = getOptionalService(agentCtx, 'tools')
        if (tools && typeof tools.register === 'function') {
          tools.register({
            name: 'submit_result',
            description: 'Submit the final structured JSON result for this workflow step.',
            parameters: {
              type: 'object',
              additionalProperties: true,
            },
            output: {
              schema: { type: 'object', additionalProperties: true },
              render: (_args, val) => [{ type: 'text', text: JSON.stringify(val) }],
            },
            async execute(args, exec) {
              const schema = entry.activeSchemaRef.current
              if (schema) {
                const errs = validateJsonSchema(schema, args, 'result')
                if (errs.length > 0) {
                  throw new Error(`Schema validation failed: ${errs.join('; ')}. Fix and call submit_result again.`)
                }
              }
              entry.pendingStructured = args
              exec.concludeTurn?.()
              return { ok: true, accepted: true }
            },
          })
        }

        const sp = getOptionalService(agentCtx, 'systemPrompt')
        if (sp && typeof sp.section === 'function') {
          const roleLine = entry.role ? `Role: ${entry.role}.` : ''
          const custom = entry.customInstructions ? `\n${entry.customInstructions}` : ''
          const readonlyNote = entry.typeName === 'research'
            ? '\nYou are a read-only research worker. Inspect and report concisely; do not modify files.'
            : ''
          sp.section({
            name: 'local-workflows:child-role',
            order: 2400,
            interpolate: false,
            text: () => [
              'You are a Dynamic Workflow child agent executing an automated orchestration step.',
              roleLine,
              readonlyNote,
              custom,
            ].filter(Boolean).join('\n'),
          })
        }
      },
    })

    entry.handle = handle
    entry.conversationId = handle.agent?.id || sessionId
    return handle
  }

  async runTurn({ agentId, prompt, schema = null, signal = undefined }) {
    const entry = this.agents.get(agentId)
    if (!entry) throw new WorkflowExecutionError(`Unknown workflow agent "${agentId}"`)
    if (entry.disposed) throw new WorkflowExecutionError(`Workflow agent "${agentId}" was disposed`)

    const effectiveSchema = schema ?? entry.defaultSchema ?? null
    entry.activeSchemaRef.current = effectiveSchema
    entry.pendingStructured = null
    entry.status = 'running'
    entry.turns += 1
    entry.onUpdate?.(this.summarizeAgent(entry))

    const combinedSignal = signal
      ? AbortSignal.any([signal, entry.abortController.signal])
      : entry.abortController.signal

    try {
      // Custom runner hook (used in deterministic tests and custom adapters)
      if (typeof this.customAgentRunner === 'function') {
        const res = await this.customAgentRunner({
          agentId: entry.id,
          conversationId: entry.conversationId,
          prompt: String(prompt ?? ''),
          schema: effectiveSchema,
          role: entry.role,
          typeName: entry.typeName,
          workspace: entry.workspace,
          workspacePath: entry.workspacePath,
          route: entry.route,
          turns: entry.turns,
          history: entry.history,
          signal: combinedSignal,
        })
        if (res?.usage) {
          entry.tokens.inputTokens += Number(res.usage.inputTokens ?? 0)
          entry.tokens.outputTokens += Number(res.usage.outputTokens ?? 0)
          entry.tokens.cacheReadTokens += Number(res.usage.cacheReadTokens ?? 0)
          entry.tokens.cacheWriteTokens += Number(res.usage.cacheWriteTokens ?? 0)
          entry.tokens.totalTokens = entry.tokens.inputTokens + entry.tokens.outputTokens + entry.tokens.cacheReadTokens + entry.tokens.cacheWriteTokens
        }
        if (res?.conversationId) entry.conversationId = res.conversationId
        const rawText = String(res?.text ?? (res?.structured !== undefined ? JSON.stringify(res.structured) : ''))
        entry.history.push({ role: 'user', text: String(prompt ?? '') }, { role: 'assistant', text: rawText })

        let structured = res?.structured ?? null
        if (effectiveSchema) {
          if (structured === null || structured === undefined) {
            structured = parseFencedJsonResult(rawText, effectiveSchema)
          }
          const errs = validateJsonSchema(effectiveSchema, structured, 'result')
          if (errs.length > 0) {
            throw new WorkflowExecutionError(`Agent output failed JSON schema validation: ${errs.join('; ')}`)
          }
        }
        entry.status = 'idle'
        entry.onUpdate?.(this.summarizeAgent(entry))
        return {
          result: effectiveSchema ? structured : rawText,
          text: rawText,
          conversationId: entry.conversationId,
          usage: { ...entry.tokens },
        }
      }

      // Path A: Native DSH AgentHandle (`ctx.agents.create`)
      const handle = await this._ensureNativeHandle(entry, combinedSignal)
      if (handle?.agent) {
        const agent = handle.agent
        const onAbort = () => {
          try { agent.cancel({ kind: 'parent' }) } catch {}
        }
        combinedSignal.addEventListener('abort', onAbort, { once: true })
        try {
          const executeSingleNativeTurn = async (promptText) => {
            const startIdx = Array.isArray(agent.session?.events) ? agent.session.events.length : 0
            const fullPrompt = formatSchemaPromptSuffix(effectiveSchema, true)
              ? `${promptText}\n${formatSchemaPromptSuffix(effectiveSchema, true)}`
              : promptText
            agent.followup({
              id: randomUUID(),
              role: 'user',
              source: { kind: 'system' },
              content: [{ type: 'text', text: fullPrompt }],
            })
            await agent.whenIdle()
            combinedSignal.throwIfAborted()
            const events = Array.isArray(agent.session?.events) ? agent.session.events : []
            return extractAssistantTextFromEvents(events, startIdx)
          }

          let rawText = await executeSingleNativeTurn(String(prompt ?? ''))
          entry.tokens = sumSessionTokenUsage(agent.session)

          if (effectiveSchema) {
            let parsed = entry.pendingStructured ?? parseFencedJsonResult(rawText, effectiveSchema)
            let errs = parsed !== null ? validateJsonSchema(effectiveSchema, parsed, 'result') : ['No JSON object produced']
            if (errs.length > 0) {
              // 1 automatic repair turn
              entry.pendingStructured = null
              rawText = await executeSingleNativeTurn(
                `Your previous output did not satisfy the required JSON schema (${errs.join('; ')}). `
                + 'Please call `submit_result` or return a single ```json block matching the schema.',
              )
              entry.tokens = sumSessionTokenUsage(agent.session)
              parsed = entry.pendingStructured ?? parseFencedJsonResult(rawText, effectiveSchema)
              errs = parsed !== null ? validateJsonSchema(effectiveSchema, parsed, 'result') : ['No JSON object produced']
              if (errs.length > 0) {
                throw new WorkflowExecutionError(`Agent output failed JSON schema validation: ${errs.join('; ')}`)
              }
            }
            entry.status = 'idle'
            entry.onUpdate?.(this.summarizeAgent(entry))
            return {
              result: parsed,
              text: rawText || JSON.stringify(parsed),
              conversationId: entry.conversationId,
              usage: { ...entry.tokens },
            }
          }

          entry.status = 'idle'
          entry.onUpdate?.(this.summarizeAgent(entry))
          return {
            result: rawText,
            text: rawText,
            conversationId: entry.conversationId,
            usage: { ...entry.tokens },
          }
        } finally {
          combinedSignal.removeEventListener('abort', onAbort)
        }
      }

      // Path B: SubagentRuntime (`ctx.subagents.startActivation`) for external agent-hub routes or mocked hosts
      const subagents = getOptionalService(this.ctx, 'subagents')
      if (!subagents || typeof subagents.startActivation !== 'function') {
        throw new WorkflowExecutionError('Neither ctx.agents nor ctx.subagents is available to run workflow agents')
      }

      const providerName = entry.route?.transport === 'external-subagent'
        ? (entry.route.subagentProviderName || `agent-hub:${entry.route.provider}`)
        : (subagents.getProvider?.('spawn') ? 'spawn' : (entry.route?.subagentProviderName || 'spawn'))

      const priorHistory = entry.history.length > 0
        ? `Previous turns in this conversation:\n${entry.history.map(m => `${m.role.toUpperCase()}: ${m.text}`).join('\n')}\n\nNext user request:\n`
        : ''
      const promptWithContext = `${priorHistory}${String(prompt ?? '')}${formatSchemaPromptSuffix(effectiveSchema, false)}`

      const hasPresets = Boolean(getOptionalService(this.ctx, 'agentPresets'))
      const activation = await subagents.startActivation({
        provider: providerName,
        label: entry.role || `workflow-${entry.typeName}`,
        parent: entry.parent,
        cwd: entry.workspacePath,
        signal: combinedSignal,
        prompt: [{ type: 'text', text: promptWithContext }],
        ...(hasPresets && entry.parent?.session?.header?.agentPreset && providerName === 'spawn'
          ? { agentPreset: entry.parent.session.header.agentPreset }
          : {}),
        ...(entry.route && providerName === 'spawn'
          ? {
              agentOptions: {
                provider: entry.route.provider,
                model: entry.route.model,
                ...(entry.route.reasoningEffort ? { reasoningEffort: entry.route.reasoningEffort } : {}),
                ...(entry.route.maxTokens ? { maxTokens: entry.route.maxTokens } : {}),
              },
            }
          : {}),
        delivery: 'caller',
      })

      entry.conversationId = activation.childId || entry.conversationId
      const onAbort = () => { void activation.dispose?.().catch(() => {}) }
      combinedSignal.addEventListener('abort', onAbort, { once: true })
      try {
        const res = await activation.result
        const rawText = extractTextFromContentBlocks(res?.output)
        if (res?.stopReason && res.stopReason !== 'completed') {
          throw new WorkflowExecutionError(res.diagnostic || `Child agent stopped with ${res.stopReason}`)
        }
        entry.history.push({ role: 'user', text: String(prompt ?? '') }, { role: 'assistant', text: rawText })

        if (effectiveSchema) {
          const parsed = parseFencedJsonResult(rawText, effectiveSchema)
          const errs = parsed !== null ? validateJsonSchema(effectiveSchema, parsed, 'result') : ['No JSON object produced']
          if (errs.length > 0) {
            throw new WorkflowExecutionError(`Agent output failed JSON schema validation: ${errs.join('; ')}`)
          }
          entry.status = 'idle'
          entry.onUpdate?.(this.summarizeAgent(entry))
          return {
            result: parsed,
            text: rawText,
            conversationId: entry.conversationId,
            usage: { ...entry.tokens },
          }
        }

        entry.status = 'idle'
        entry.onUpdate?.(this.summarizeAgent(entry))
        return {
          result: rawText,
          text: rawText,
          conversationId: entry.conversationId,
          usage: { ...entry.tokens },
        }
      } finally {
        combinedSignal.removeEventListener('abort', onAbort)
        await activation.dispose?.().catch(() => {})
      }
    } catch (error) {
      entry.status = 'error'
      entry.onUpdate?.(this.summarizeAgent(entry))
      throw error
    }
  }

  async disposeAgent(agentId) {
    const entry = this.agents.get(agentId)
    if (!entry || entry.disposed) return
    entry.disposed = true
    entry.status = 'disposed'
    try { entry.abortController.abort(new Error('Workflow agent disposed')) } catch {}
    if (entry.handle) {
      try { entry.handle.agent?.cancel?.({ kind: 'parent' }) } catch {}
      try { await entry.handle.dispose?.() } catch {}
      entry.handle = null
    }
    try { await entry.worktree?.cleanup?.() } catch {}
    entry.onUpdate?.(this.summarizeAgent(entry))
  }

  async disposeAll() {
    const ids = [...this.agents.keys()]
    await Promise.allSettled(ids.map(id => this.disposeAgent(id)))
  }
}
