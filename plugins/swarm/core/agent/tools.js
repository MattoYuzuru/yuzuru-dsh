/**
 * Swarm agent tools (`swarm`, `post_message`, `read_board`, `swarm_wait`).
 *
 * Strict DSH 0.4.0 contract:
 *  - Every tool defines `output: { schema, render, presentationMeta }` passing
 *    `assertSupportedJsonSchema` (`ptc`-compatible subset).
 *  - Explicitly omits `timeoutMs` so `dsh-tool-call-timeout-policy` never aborts
 *    long-running `swarm_wait` parks.
 *  - Scoped via `SwarmToolAccessRegistry` + `ctx.tools.include(...)`:
 *      * Root non-`chat`/`minimal` agents -> all 4 tools
 *      * Swarm workers -> ONLY `post_message`, `read_board`, `swarm_wait`
 *      * `chat`/`minimal` presets & non-Swarm child subagents -> none
 */

import { SwarmValidationError } from '../domain/errors.js'
import { getOptionalService } from '../shared/cordis-utils.js'

export const SWARM_ALL_TOOL_NAMES = Object.freeze([
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
])

export const SWARM_WORKER_TOOL_NAMES = Object.freeze([
  'post_message',
  'read_board',
  'swarm_wait',
])

const RESTRICTED_PRESETS = new Set(['chat', 'minimal'])

export function isRootAgent(ctx, scope) {
  if (!scope || typeof scope !== 'object') return false
  const header = scope.session?.header
  if (header) {
    if (header.origin === 'subagent') return false
    if (header.parentSession && !header.isSeeded) return false
    if (Number.isSafeInteger(header.delegationDepth) && header.delegationDepth > 0) return false
  }
  const subagents = getOptionalService(ctx, 'subagents')
  if (subagents && typeof subagents.rootOf === 'function') {
    try {
      return subagents.rootOf(scope) === scope
    } catch {
      return false
    }
  }
  return true
}

export function isRestrictedPreset(ctx, scope) {
  if (!scope || typeof scope !== 'object') return false
  const presetFromHeader = scope.session?.header?.agentPreset
  if (typeof presetFromHeader === 'string' && RESTRICTED_PRESETS.has(presetFromHeader)) {
    return true
  }
  const presets = getOptionalService(ctx, 'agentPresets')
  if (presets && typeof presets.composedPreset === 'function' && scope.ctx) {
    try {
      const id = presets.composedPreset(scope.ctx)
      if (typeof id === 'string' && RESTRICTED_PRESETS.has(id)) return true
    } catch {}
  }
  return false
}

export class SwarmToolAccessRegistry {
  constructor() {
    this.definitions = new Map()
    this.workerAgents = new WeakMap()
    this.ctx = null
  }

  bindContext(ctx) {
    this.ctx = ctx
  }

  registerDefinition(def) {
    this.definitions.set(def.name, def)
  }

  registerWorkerAgent(agent, meta = {}) {
    if (agent && typeof agent === 'object') {
      this.workerAgents.set(agent, meta)
    }
  }

  isWorkerAgent(scope) {
    return Boolean(scope && typeof scope === 'object' && this.workerAgents.has(scope))
  }

  _visibleForScope(scope) {
    if (scope === undefined) {
      return [...this.definitions.values()]
    }
    if (this.isWorkerAgent(scope)) {
      return SWARM_WORKER_TOOL_NAMES
        .map(n => this.definitions.get(n))
        .filter(Boolean)
    }
    if (isRootAgent(this.ctx, scope) && !isRestrictedPreset(this.ctx, scope)) {
      return [...this.definitions.values()]
    }
    return []
  }

  get(name, scope) {
    const visible = this._visibleForScope(scope)
    return visible.find(t => t.name === name)
  }

  getAll(scope) {
    return this._visibleForScope(scope)
  }
}

function renderSwarmOutput(_args, value) {
  if (!value || typeof value !== 'object') return [{ type: 'text', text: String(value ?? '') }]
  const lines = []
  if (value.action === 'status') {
    if (!value.swarmId) {
      return [{ type: 'text', text: 'No active swarm for this session.' }]
    }
    lines.push(`Swarm "${value.title}" (${value.swarmId}) [${value.status}] — #${value.latestSeq} posts`)
    for (const m of value.members ?? []) {
      const modelStr = m.modelSelection ? `${m.modelSelection.provider}/${m.modelSelection.model}` : 'inherit'
      const wsStr = m.workspaceMode && m.workspaceMode !== 'inherit' ? ` ws=${m.workspaceMode}` : ''
      const chStr = Array.isArray(m.channels) && m.channels.length ? ` ch=${m.channels.map(c => `#${c}`).join(',')}` : ''
      lines.push(`- @${m.name} (${m.role}) [${m.status}] ${modelStr}${wsStr}${chStr}`)
    }
    if (Array.isArray(value.channels) && value.channels.length > 0) {
      lines.push(`Channels: ${value.channels.map(c => `#${c.name}${c.archived ? '(archived)' : ''}(${c.members?.length ?? 0})`).join(', ')}`)
    }
    return [{ type: 'text', text: lines.join('\n') }]
  }
  if (value.action === 'models') {
    const cur = value.current ? `${value.current.provider}/${value.current.model}` : 'unknown'
    lines.push(`Current route: ${cur} (quota=${value.quotaAvailable ? 'live' : 'unavailable'})`)
    for (const p of value.providers ?? []) {
      const q = p.quota?.remainingPercent != null ? ` [quota ${p.quota.remainingPercent}%]` : ''
      const mList = (p.models ?? []).slice(0, 8).map(m => m.id).join(', ')
      lines.push(`- ${p.id} (${p.kind})${q}: ${mList || '(default)'}`)
    }
    return [{ type: 'text', text: lines.join('\n') }]
  }
  if (value.action === 'add') {
    const names = (value.added ?? []).map(m => `@${m.name}`).join(', ')
    const seqs = (value.posts ?? []).map(p => `#${p.seq}`).join(', ')
    return [{ type: 'text', text: `Added ${names} to swarm ${value.swarmId} (posted ${seqs}).` }]
  }
  if (value.action === 'model') {
    return [{
      type: 'text',
      text: `Switched @${value.target} to ${value.modelSelection?.provider}/${value.modelSelection?.model} (history preserved).`,
    }]
  }
  if (value.action === 'kill') {
    return [{
      type: 'text',
      text: value.stoppedSwarm
        ? `Stopped swarm ${value.swarmId} (cleaned ${value.killed?.length ?? 0} worker(s)).`
        : `Killed ${(value.killed ?? []).map(n => `@${n}`).join(', ')} in swarm ${value.swarmId}.`,
    }]
  }
  if (value.action === 'title') {
    return [{ type: 'text', text: `Swarm ${value.swarmId} title set to "${value.title}".` }]
  }
  if (value.action === 'channel') {
    const chNames = (value.channels ?? []).map(c => `#${c.name}(${c.members?.length ?? 0}${c.archived ? ',archived' : ''})`).join(', ')
    return [{ type: 'text', text: `Channel ${value.channelAction}: ${chNames || '(none)'}` }]
  }
  return [{ type: 'text', text: JSON.stringify(value) }]
}

function renderPostOutput(_args, value) {
  if (!value || typeof value !== 'object') return [{ type: 'text', text: String(value ?? '') }]
  const p = value.post
  const woken = Array.isArray(value.woken) && value.woken.length > 0
    ? ` -> woke ${value.woken.map(n => `@${n}`).join(', ')}`
    : ''
  return [{ type: 'text', text: `Posted #${p?.seq} [#${p?.channel}] by @${p?.author}${woken}` }]
}

function renderBoardOutput(_args, value) {
  if (!value || typeof value !== 'object') return [{ type: 'text', text: String(value ?? '') }]
  if (!value.swarmId) return [{ type: 'text', text: 'No active swarm board.' }]
  const lines = [`Board "${value.title}" (${value.swarmId}) [${value.status}] latest=#${value.latestSeq}`]
  lines.push('Members: ' + (value.members ?? []).map(m => `@${m.name}[${m.status}]`).join(' | '))
  const posts = value.posts ?? []
  if (posts.length === 0) {
    lines.push('(no new posts)')
  } else {
    for (const p of posts) {
      const ch = p.channel && p.channel !== 'general' ? ` [#${p.channel}]` : ''
      lines.push(`#${p.seq}${ch} @${p.author}: ${p.text}`)
    }
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderWaitOutput(_args, value) {
  if (!value || typeof value !== 'object') return [{ type: 'text', text: String(value ?? '') }]
  const lines = [`Woken at #${value.wokenBySeq} as @${value.member}:`]
  for (const p of value.posts ?? []) {
    const ch = p.channel && p.channel !== 'general' ? ` [#${p.channel}]` : ''
    lines.push(`#${p.seq}${ch} @${p.author}: ${p.text}`)
  }
  lines.push('Members: ' + (value.members ?? []).map(m => `@${m.name}[${m.status}]`).join(' | '))
  return [{ type: 'text', text: lines.join('\n') }]
}

export function createSwarmTools(service) {
  const swarmTool = {
    name: 'swarm',
    description: 'Manage a Swarm team: status, models (live routes + quota), add (name, brief, model?, workspace?, fork?, tasks?, n?, channels?), model (hot-switch waiting member), kill, title, channel.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'models', 'add', 'model', 'kill', 'title', 'channel'],
        },
        swarmId: { type: 'string' },
        name: { type: 'string', description: 'Worker name for add (e.g. "parser", "verifier")' },
        brief: { type: 'string', description: 'Initial task brief posted as @<name> <brief>' },
        model: { type: 'string', description: 'inherit|flash_lite|flash|pro or <provider>/<model>' },
        reasoningEffort: { type: 'string', enum: ['off', 'minimal', 'low', 'medium', 'high', 'max', 'xhigh'] },
        workspace: { type: 'string', enum: ['inherit', 'share', 'branch'] },
        fork: { type: 'boolean', description: 'Fork parent conversation history on add' },
        tasks: { type: 'array', items: { type: 'string' } },
        n: { type: 'integer', description: 'Spawn N workers (<name>-1..<name>-N)' },
        channels: { type: 'array', items: { type: 'string' } },
        groups: { type: 'array', items: { type: 'string' } },
        role: { type: 'string', description: 'worker|verifier|narrator' },
        allowCua: { type: 'boolean' },
        target: { type: 'string', description: 'Member name (or "all") for model/kill' },
        title: { type: 'string', description: 'Swarm title for title action' },
        channelAction: { type: 'string', enum: ['create', 'subscribe', 'unsubscribe', 'list', 'archive'] },
        channel: { type: 'string' },
        members: { type: 'array', items: { type: 'string' } },
        description: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          swarmId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        },
        required: ['action'],
        additionalProperties: true,
      },
      render: renderSwarmOutput,
      presentationMeta: (_args, value) => ({
        action: value?.action ?? null,
        swarmId: value?.swarmId ?? null,
      }),
    },
    presentCall: (args = {}) => ({
      card: 'generic',
      title: `Swarm: ${args.action || 'status'}${args.name ? ` (@${args.name})` : args.target ? ` (@${args.target})` : ''}`,
      kind: args.action === 'status' || args.action === 'models' ? 'read' : 'edit',
      rawInput: args,
    }),
    isConcurrencySafe: args => args?.action === 'status' || args?.action === 'models',
    async execute(args = {}, exec = {}) {
      const agent = exec?.agent ?? null
      const sessionId = agent?.id ?? null
      switch (args.action) {
        case 'status': {
          const board = service.readBoard({ swarmId: args.swarmId, agent, sessionId })
          return { action: 'status', ...board }
        }
        case 'models': {
          const catalog = await service.listModels({ agent })
          return { action: 'models', ...catalog }
        }
        case 'add': {
          const res = await service.addMembers({
            swarmId: args.swarmId,
            name: args.name,
            brief: args.brief,
            model: args.model,
            workspace: args.workspace,
            fork: args.fork,
            tasks: args.tasks,
            n: args.n,
            channels: args.channels,
            groups: args.groups,
            role: args.role,
            allowCua: args.allowCua,
            agent,
            sessionId,
          })
          return { action: 'add', ...res }
        }
        case 'model': {
          const res = await service.switchMemberModel({
            swarmId: args.swarmId,
            target: args.target ?? args.name,
            model: args.model,
            reasoningEffort: args.reasoningEffort,
            agent,
            sessionId,
          })
          return { action: 'model', ...res }
        }
        case 'kill': {
          const res = await service.killMember({
            swarmId: args.swarmId,
            target: args.target ?? args.name ?? 'all',
            agent,
            sessionId,
          })
          return { action: 'kill', ...res }
        }
        case 'title': {
          const res = await service.setTitle({
            swarmId: args.swarmId,
            title: args.title,
            agent,
            sessionId,
          })
          return { action: 'title', ...res }
        }
        case 'channel': {
          const res = await service.manageChannel({
            swarmId: args.swarmId,
            channelAction: args.channelAction ?? 'list',
            channel: args.channel,
            members: args.members,
            description: args.description,
            agent,
            sessionId,
          })
          return { action: 'channel', channelAction: args.channelAction ?? 'list', ...res }
        }
        default:
          throw new SwarmValidationError(`Unknown swarm action: ${String(args.action)}`)
      }
    },
  }

  const postMessageTool = {
    name: 'post_message',
    description: 'Post a numbered #seq message to the Swarm board; parses @name, @group, @all, @#channel and wakes only matching members.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Message content with optional @mentions, #seq citations, or [done]/[stall]/[block] tags' },
        channel: { type: 'string', description: 'Optional channel name (default: general)' },
        swarmId: { type: 'string' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          swarmId: { type: 'string' },
          woken: { type: 'array', items: { type: 'string' } },
        },
        required: ['swarmId', 'woken'],
        additionalProperties: true,
      },
      render: renderPostOutput,
      presentationMeta: (_args, value) => ({
        seq: value?.post?.seq ?? null,
        channel: value?.post?.channel ?? 'general',
      }),
    },
    presentCall: (args = {}) => ({
      card: 'generic',
      title: `Post message${args.channel ? ` (#${args.channel})` : ''}`,
      kind: 'edit',
      rawInput: args,
    }),
    isConcurrencySafe: () => false,
    async execute(args = {}, exec = {}) {
      return service.postMessage({
        swarmId: args.swarmId,
        text: args.text,
        channel: args.channel ?? 'general',
        agent: exec?.agent ?? null,
        sessionId: exec?.agent?.id ?? null,
      })
    },
  }

  const readBoardTool = {
    name: 'read_board',
    description: 'Read Swarm board posts from `since` and inspect live member status table.',
    parameters: {
      type: 'object',
      properties: {
        since: { type: 'integer', description: 'Return posts with seq > since (default 0)' },
        limit: { type: 'integer', description: 'Max posts to return (default 100)' },
        channel: { type: 'string' },
        status: { type: 'string', enum: ['all', 'working', 'waiting', 'stopped', 'killed'] },
        swarmId: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          latestSeq: { type: 'integer' },
        },
        required: ['latestSeq'],
        additionalProperties: true,
      },
      render: renderBoardOutput,
    },
    presentCall: (args = {}) => ({
      card: 'generic',
      title: `Read swarm board (since #${args.since ?? 0})`,
      kind: 'read',
      rawInput: args,
    }),
    isConcurrencySafe: () => true,
    async execute(args = {}, exec = {}) {
      return service.readBoard({
        swarmId: args.swarmId,
        since: args.since,
        limit: args.limit,
        channel: args.channel,
        status: args.status,
        agent: exec?.agent ?? null,
        sessionId: exec?.agent?.id ?? null,
      })
    },
  }

  const swarmWaitTool = {
    name: 'swarm_wait',
    description: 'Park asynchronously at 0 LLM tokens until a matching board post arrives after `since`.',
    parameters: {
      type: 'object',
      properties: {
        since: { type: 'integer', description: 'Wait for posts with seq > since' },
        mentions_only: { type: 'boolean', description: 'Wake only on direct @mention/@group/@all/@#channel (default true)' },
        swarmId: { type: 'string' },
      },
      required: ['since'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          swarmId: { type: 'string' },
          wokenBySeq: { type: 'integer' },
        },
        required: ['swarmId', 'wokenBySeq'],
        additionalProperties: true,
      },
      render: renderWaitOutput,
    },
    presentCall: (args = {}) => ({
      card: 'generic',
      title: `Wait on swarm board (since #${args.since ?? 0})`,
      kind: 'read',
      rawInput: args,
    }),
    isConcurrencySafe: () => true,
    async execute(args = {}, exec = {}) {
      return service.waitForBoard({
        swarmId: args.swarmId,
        since: args.since,
        mentions_only: args.mentions_only,
        agent: exec?.agent ?? null,
        sessionId: exec?.agent?.id ?? null,
        signal: exec?.signal ?? null,
      })
    },
  }

  return [swarmTool, postMessageTool, readBoardTool, swarmWaitTool]
}

export function registerSwarmTools(ctx, service, toolRegistry = new SwarmToolAccessRegistry()) {
  toolRegistry.bindContext(ctx)
  const defs = createSwarmTools(service)
  for (const def of defs) {
    toolRegistry.registerDefinition(def)
  }

  const toolsService = getOptionalService(ctx, 'tools')
  if (!toolsService) return () => {}

  if (typeof toolsService.include === 'function') {
    const disposeInclude = toolsService.include(toolRegistry)
    return () => {
      try { disposeInclude?.() } catch {}
    }
  }

  if (typeof toolsService.register === 'function') {
    const disposers = defs.map(def => toolsService.register(def))
    return () => {
      for (const dispose of [...disposers].reverse()) {
        try { dispose?.() } catch {}
      }
    }
  }

  return () => {}
}
