/**
 * Companion Cordis plugin (`@local/dsh-mcp-scope`) bundled with `@local/dsh-mcp-router`.
 *
 * Exposes `ctx.localMcpScope` and enforces per-agent / per-Dot / per-subagent
 * MCP capability scopes and write-approval gates using 100% public Cordis 4.2
 * and DSH `0.3.0-rc.4` APIs:
 *  - `tools.guard()` monotonic denial on `mcp__<router>__call` (and explicit server filters)
 *  - `tools/pre-execute` waterfall for deny & `ask-writes` interactive approval (`ctx.approval`)
 *  - `tools/post-execute` waterfall filtering forbidden servers/tools out of `search_tools` / `catalog`
 *  - `agent/pre-step` Turn-1 `<1ms` bilingual intent detection -> async fire-and-forget `POST /prewarm`
 *    (ZERO mutation of `messages`, `tools`, or `systemPrompt` — 100% KV-cache safe!)
 *
 * Zero external runtime dependencies; safe when optional DSH services are absent.
 */

import fs from 'node:fs'
import { DEFAULT_CONTROL_PATH, expandHome } from './core/config.js'
import {
  classifyToolRisk,
  detectPrewarmServers,
  evaluateCall,
  isServerAllowedByPolicy,
  normalizePolicy,
} from './core/scope-policy.js'

let CordisService = null
try {
  const mod = await import('@deepseek-ai/cordis')
  if (typeof mod?.Service === 'function') CordisService = mod.Service
} catch {
  // Standalone/test runtime without @deepseek-ai/cordis installed.
}

export const name = 'local-mcp-scope'
export const inject = []

export {
  classifyToolRisk,
  detectPrewarmServers,
  evaluateCall,
  isServerAllowedByPolicy,
  normalizePolicy,
}

function getOptionalService(ctx, serviceName) {
  if (!ctx || typeof ctx !== 'object') return undefined
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(serviceName)
    } catch {
      return undefined
    }
  }
  try {
    return ctx[serviceName]
  } catch {
    return undefined
  }
}

function bindOptionalService(ctx, serviceName, disposers, bindFn) {
  const available = getOptionalService(ctx, serviceName)
  if (available) {
    const off = bindFn(ctx, available)
    if (typeof off === 'function') disposers.push(off)
    return
  }
  if (typeof ctx?.inject === 'function') {
    try {
      const fork = ctx.inject([serviceName], (childCtx) => {
        const svc = getOptionalService(childCtx, serviceName)
        if (!svc) return
        const off = bindFn(childCtx, svc)
        if (typeof off === 'function') {
          childCtx.effect?.(() => off, `local-mcp-scope:${serviceName}`)
        }
      })
      if (typeof fork?.dispose === 'function') {
        disposers.push(() => fork.dispose())
      }
    } catch {
      // Optional service not present in this composition.
    }
  }
}

function extractPolicyKeys(agentOrId) {
  const keys = []
  if (typeof agentOrId === 'string') {
    const trimmed = agentOrId.trim()
    if (trimmed) keys.push(trimmed)
    return keys
  }
  if (agentOrId && typeof agentOrId === 'object') {
    if (typeof agentOrId.id === 'string' && agentOrId.id.trim()) keys.push(agentOrId.id.trim())
    if (typeof agentOrId.sessionId === 'string' && agentOrId.sessionId.trim()) {
      keys.push(agentOrId.sessionId.trim())
    }
    if (typeof agentOrId.session?.id === 'string' && agentOrId.session.id.trim()) {
      keys.push(agentOrId.session.id.trim())
    }
  }
  return [...new Set(keys)]
}

function extractExecArgs(exec) {
  const raw = exec?.arguments !== undefined ? exec.arguments : exec?.args
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

function extractPlainTextFromMessages(messages) {
  if (!Array.isArray(messages)) return ''
  const parts = []
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    if (msg.role && msg.role !== 'user') continue
    if (typeof msg.content === 'string') {
      parts.push(msg.content)
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text)
        }
      }
    } else if (typeof msg.text === 'string') {
      parts.push(msg.text)
    }
  }
  return parts.join('\n')
}

function isRestrictivePolicy(policy) {
  if (!policy) return false
  return (
    Array.isArray(policy.allowServers) ||
    (Array.isArray(policy.denyServers) && policy.denyServers.length > 0) ||
    (Array.isArray(policy.denyToolPatterns) && policy.denyToolPatterns.length > 0) ||
    policy.mode === 'read-only'
  )
}

function filterDiscoveryResultContent(toolKind, contentBlocks, policy) {
  if (!Array.isArray(contentBlocks) || contentBlocks.length === 0) return null
  let modified = false
  const nextBlocks = contentBlocks.map((block) => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return block
    let parsed
    try {
      parsed = JSON.parse(block.text)
    } catch {
      return block
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return block

    if (toolKind === 'search_tools' && Array.isArray(parsed.results)) {
      const filteredResults = parsed.results.filter((entry) => {
        if (!entry || typeof entry !== 'object') return false
        const res = evaluateCall(
          { server: entry.server, tool: entry.tool, args: {} },
          policy,
        )
        return res.decision !== 'deny'
      })
      let nextInstructions = parsed.serverInstructions
      if (nextInstructions && typeof nextInstructions === 'object') {
        const filteredInstr = {}
        for (const [srv, txt] of Object.entries(nextInstructions)) {
          if (isServerAllowedByPolicy(srv, policy)) filteredInstr[srv] = txt
        }
        nextInstructions = Object.keys(filteredInstr).length > 0 ? filteredInstr : undefined
      }
      if (
        filteredResults.length !== parsed.results.length ||
        nextInstructions !== parsed.serverInstructions
      ) {
        modified = true
        const updated = {
          ...parsed,
          returned: filteredResults.length,
          results: filteredResults,
        }
        if (nextInstructions) updated.serverInstructions = nextInstructions
        else delete updated.serverInstructions
        return { ...block, text: JSON.stringify(updated, null, 2) }
      }
      return block
    }

    if (toolKind === 'catalog') {
      if (Array.isArray(parsed.servers)) {
        const filteredServers = parsed.servers.filter((s) => isServerAllowedByPolicy(s?.server, policy))
        if (filteredServers.length !== parsed.servers.length) {
          modified = true
          return {
            ...block,
            text: JSON.stringify(
              {
                ...parsed,
                serverCount: filteredServers.length,
                totalCachedTools: filteredServers.reduce((acc, s) => acc + (Number(s?.toolCount) || 0), 0),
                servers: filteredServers,
              },
              null,
              2,
            ),
          }
        }
      } else if (parsed.found === true && typeof parsed.server === 'string') {
        if (!isServerAllowedByPolicy(parsed.server, policy)) {
          modified = true
          return {
            ...block,
            text: JSON.stringify({
              found: false,
              server: parsed.server,
              error: `MCP server "${parsed.server}" is not permitted by this agent's scope policy.`,
            }),
          }
        }
        if (parsed.groups && typeof parsed.groups === 'object') {
          const nextGroups = {}
          let count = 0
          let dropped = 0
          for (const [verb, items] of Object.entries(parsed.groups)) {
            if (!Array.isArray(items)) continue
            const kept = items.filter((item) => {
              const res = evaluateCall(
                { server: parsed.server, tool: item?.tool, args: {} },
                policy,
              )
              if (res.decision === 'deny') {
                dropped++
                return false
              }
              return true
            })
            if (kept.length > 0) {
              nextGroups[verb] = kept
              count += kept.length
            }
          }
          if (dropped > 0) {
            modified = true
            return {
              ...block,
              text: JSON.stringify({ ...parsed, toolCount: count, groups: nextGroups }, null, 2),
            }
          }
        }
      }
    }

    return block
  })

  return modified ? nextBlocks : null
}

/**
 * Create and mount the `@local/dsh-mcp-scope` runtime onto `ctx`.
 */
export function createMcpScopeRuntime(ctx, rawConfig = {}, overrides = {}) {
  const routerServerName =
    typeof rawConfig.routerServerName === 'string' && rawConfig.routerServerName.trim()
      ? rawConfig.routerServerName.trim()
      : 'mcp'
  const enablePrewarm = rawConfig.enablePrewarm !== false
  const controlFile = expandHome(rawConfig.controlFile || DEFAULT_CONTROL_PATH)
  const fetchImpl = overrides.fetchImpl ?? globalThis.fetch

  const callToolName = `mcp__${routerServerName}__call`
  const searchToolName = `mcp__${routerServerName}__search_tools`
  const catalogToolName = `mcp__${routerServerName}__catalog`

  let defaultPolicy = normalizePolicy({
    mode:
      rawConfig.askOnMutatingCalls === true
        ? 'ask-writes'
        : rawConfig.defaultMode ?? 'read-write',
    allowServers: rawConfig.allowServers ?? null,
    denyServers: rawConfig.denyServers ?? [],
    denyToolPatterns: rawConfig.denyToolPatterns ?? [],
    allowToolPatterns: rawConfig.allowToolPatterns ?? [],
  })

  /** @type {Map<string, ReturnType<typeof normalizePolicy>>} */
  const policiesById = new Map()
  /** @type {WeakMap<object, ReturnType<typeof normalizePolicy>>} */
  const policiesByObj = new WeakMap()
  /** @type {Set<string>} */
  const prewarmedSessions = new Set()
  const disposers = []
  let disposed = false

  function resolvePolicyFor(agentOrId) {
    if (agentOrId && typeof agentOrId === 'object') {
      const direct = policiesByObj.get(agentOrId)
      if (direct) return direct
    }
    for (const key of extractPolicyKeys(agentOrId)) {
      const found = policiesById.get(key)
      if (found) return found
    }
    return defaultPolicy
  }

  function setAgentPolicy(agentOrSessionId, policy) {
    const normalized = normalizePolicy(policy)
    if (agentOrSessionId === 'default' || agentOrSessionId === null || agentOrSessionId === undefined) {
      defaultPolicy = normalized
      return () => {}
    }
    const keys = extractPolicyKeys(agentOrSessionId)
    if (agentOrSessionId && typeof agentOrSessionId === 'object') {
      policiesByObj.set(agentOrSessionId, normalized)
    }
    for (const key of keys) {
      policiesById.set(key, normalized)
    }
    return () => {
      if (agentOrSessionId && typeof agentOrSessionId === 'object') {
        if (policiesByObj.get(agentOrSessionId) === normalized) {
          policiesByObj.delete(agentOrSessionId)
        }
      }
      for (const key of keys) {
        if (policiesById.get(key) === normalized) {
          policiesById.delete(key)
        }
      }
    }
  }

  function clearAgentPolicy(agentOrSessionId) {
    if (agentOrSessionId && typeof agentOrSessionId === 'object') {
      policiesByObj.delete(agentOrSessionId)
    }
    for (const key of extractPolicyKeys(agentOrSessionId)) {
      policiesById.delete(key)
    }
  }

  function readControlMetadata() {
    if (overrides.controlEndpoint && typeof overrides.controlEndpoint === 'object') {
      return overrides.controlEndpoint
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(controlFile, 'utf8'))
      if (parsed && typeof parsed.url === 'string' && typeof parsed.token === 'string') {
        return parsed
      }
    } catch {}
    return null
  }

  async function triggerPrewarm(servers, options = {}) {
    const list = [...new Set((servers ?? []).map((s) => String(s ?? '').trim()).filter(Boolean))]
    if (list.length === 0 || typeof fetchImpl !== 'function') {
      return { sent: false, servers: [] }
    }
    const control = options.control ?? readControlMetadata()
    if (!control?.url || !control?.token) {
      return { sent: false, servers: list, reason: 'control-unavailable' }
    }
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 1500
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    timer.unref?.()
    try {
      const res = await fetchImpl(`${control.url.replace(/\/+$/, '')}/prewarm`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${control.token}`,
        },
        body: JSON.stringify({ servers: list }),
        signal: ac.signal,
      })
      return { sent: res.ok, status: res.status, servers: list }
    } catch {
      return { sent: false, servers: list, reason: 'network-error' }
    } finally {
      clearTimeout(timer)
    }
  }

  function evaluateToolExecution(exec) {
    const toolName = String(exec?.name ?? '')
    const policy = resolvePolicyFor(exec?.agent)
    const args = extractExecArgs(exec)

    if (toolName === callToolName) {
      return {
        kind: 'call',
        policy,
        server: String(args.server ?? ''),
        tool: String(args.tool ?? ''),
        evaluation: evaluateCall(
          {
            server: args.server,
            tool: args.tool,
            args: args.arguments && typeof args.arguments === 'object' ? args.arguments : {},
          },
          policy,
        ),
      }
    }

    if (toolName === searchToolName || toolName === catalogToolName) {
      const explicitServer = typeof args.server === 'string' ? args.server.trim() : ''
      if (explicitServer && !isServerAllowedByPolicy(explicitServer, policy)) {
        return {
          kind: toolName === searchToolName ? 'search_tools' : 'catalog',
          policy,
          server: explicitServer,
          tool: '',
          evaluation: {
            decision: 'deny',
            code: 'MCP_SCOPE_SERVER_DENIED',
            reason: `MCP server "${explicitServer}" is not permitted by this agent's scope policy.`,
            risk: { risk: 'read', mutating: false, reason: 'discovery denied by server scope' },
          },
        }
      }
      return {
        kind: toolName === searchToolName ? 'search_tools' : 'catalog',
        policy,
        server: explicitServer,
        tool: '',
        evaluation: { decision: 'allow', risk: { risk: 'read', mutating: false, reason: 'discovery' } },
      }
    }

    return null
  }

  // 1. Register monotonic `tools.guard` (cannot be bypassed by listener ordering)
  bindOptionalService(ctx, 'tools', disposers, (_targetCtx, toolsService) => {
    if (typeof toolsService?.guard !== 'function') return null
    return toolsService.guard((exec) => {
      const verdict = evaluateToolExecution(exec)
      if (!verdict || verdict.evaluation.decision !== 'deny') return undefined
      return {
        reason: verdict.evaluation.reason,
        info: { code: verdict.evaluation.code ?? 'MCP_SCOPE_DENIED' },
      }
    })
  })

  // 2. Register `tools/pre-execute` waterfall for deny & `ask-writes` approval
  if (typeof ctx?.on === 'function') {
    const offPre = ctx.on('tools/pre-execute', async (exec, next) => {
      const verdict = evaluateToolExecution(exec)
      if (!verdict) return next()

      const { evaluation, server, tool } = verdict
      if (evaluation.decision === 'deny') {
        return {
          kind: 'deny',
          reason: evaluation.reason,
          info: { code: evaluation.code ?? 'MCP_SCOPE_DENIED' },
        }
      }

      if (evaluation.decision === 'ask') {
        const displayReason = {
          en: `Allow mutating MCP call ${server}:${tool}? (${evaluation.risk.reason})`,
          ru: `Разрешить изменяющий MCP-вызов ${server}:${tool}? (${evaluation.risk.reason})`,
        }
        const approval = getOptionalService(ctx, 'approval')
        if (approval && typeof approval.request === 'function' && exec?.agent) {
          const outcome = await approval.request({
            agent: exec.agent,
            toolName: exec.name,
            ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
            reason: evaluation.reason,
            displayReason,
            signal: exec.signal,
          })
          if (outcome === 'allowed-once' || outcome === 'allowed') {
            return next()
          }
          if (outcome === 'cancelled') {
            return { kind: 'cancel' }
          }
          return {
            kind: 'deny',
            reason:
              outcome === 'rejected'
                ? `User rejected mutating MCP call ${server}:${tool}.`
                : `Approval unavailable for mutating MCP call ${server}:${tool} (fail-closed).`,
            info: { code: outcome === 'rejected' ? 'APPROVAL_REJECTED' : 'APPROVAL_UNAVAILABLE' },
          }
        }

        // Delegate to DSH's native ToolExecutionPipeline.serviceAsk() when approval isn't directly bound.
        return {
          kind: 'ask',
          reason: evaluation.reason,
          displayReason,
        }
      }

      return next()
    })
    if (typeof offPre === 'function') disposers.push(offPre)

    // 3. Filter discovery results (`search_tools` / `catalog`) for restricted scopes
    const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
      const toolName = String(exec?.name ?? '')
      if (toolName !== searchToolName && toolName !== catalogToolName) return next()
      if (!result || result.isError) return next()

      const policy = resolvePolicyFor(exec?.agent)
      if (!isRestrictivePolicy(policy)) return next()

      const toolKind = toolName === searchToolName ? 'search_tools' : 'catalog'
      const filtered = filterDiscoveryResultContent(toolKind, result.content, policy)
      if (filtered) {
        return { kind: 'accept', content: filtered }
      }
      return next()
    })
    if (typeof offPost === 'function') disposers.push(offPost)

    // 4. Turn-1 deterministic <1ms bilingual pre-warm hook (ZERO prompt/tool mutation!)
    if (enablePrewarm) {
      const offPreStep = ctx.on('agent/pre-step', async (payload, next) => {
        try {
          const isTurnOne =
            payload &&
            (payload.turn === 1 || payload.turn === undefined) &&
            (payload.step === 1 || payload.step === undefined)
          if (isTurnOne) {
            const sessionKey = extractPolicyKeys(payload.agent)[0] ?? null
            const alreadyWarmed = sessionKey ? prewarmedSessions.has(sessionKey) : false
            if (!alreadyWarmed) {
              if (sessionKey) {
                if (prewarmedSessions.size > 512) prewarmedSessions.clear()
                prewarmedSessions.add(sessionKey)
              }
              const userText = extractPlainTextFromMessages(payload.messages)
              const policy = resolvePolicyFor(payload.agent)
              const servers = detectPrewarmServers(userText, policy)
              if (servers.length > 0) {
                // Async fire-and-forget — NEVER await or delay Turn 1, NEVER mutate payload!
                void triggerPrewarm(servers).catch(() => {})
              }
            }
          }
        } catch {
          // Never interfere with agent/pre-step.
        }
        return next()
      })
      if (typeof offPreStep === 'function') disposers.push(offPreStep)
    }
  }

  const serviceApi = Object.freeze({
    routerServerName,
    callToolName,
    searchToolName,
    catalogToolName,
    setAgentPolicy,
    getAgentPolicy: (agentOrSessionId) => resolvePolicyFor(agentOrSessionId),
    clearAgentPolicy,
    setDefaultPolicy: (policy) => {
      defaultPolicy = normalizePolicy(policy)
      return defaultPolicy
    },
    evaluateCall: (call, policy) => evaluateCall(call, policy ?? defaultPolicy),
    classifyToolRisk,
    detectPrewarmServers: (text, agentOrId = null) =>
      detectPrewarmServers(text, agentOrId ? resolvePolicyFor(agentOrId) : null),
    triggerPrewarm,
    listPolicies: () => ({
      default: defaultPolicy,
      agents: Object.fromEntries(policiesById.entries()),
    }),
  })

  // Expose `ctx.localMcpScope` via native Cordis 4.2 Service when available
  if (CordisService && typeof ctx?.provide === 'function') {
    class LocalMcpScope extends CordisService {
      constructor(targetCtx) {
        super(targetCtx, 'localMcpScope', true)
      }
      get routerServerName() { return serviceApi.routerServerName }
      get callToolName() { return serviceApi.callToolName }
      get searchToolName() { return serviceApi.searchToolName }
      get catalogToolName() { return serviceApi.catalogToolName }
      setAgentPolicy(agentOrSessionId, policy) { return serviceApi.setAgentPolicy(agentOrSessionId, policy) }
      getAgentPolicy(agentOrSessionId) { return serviceApi.getAgentPolicy(agentOrSessionId) }
      clearAgentPolicy(agentOrSessionId) { return serviceApi.clearAgentPolicy(agentOrSessionId) }
      setDefaultPolicy(policy) { return serviceApi.setDefaultPolicy(policy) }
      evaluateCall(call, policy) { return serviceApi.evaluateCall(call, policy) }
      classifyToolRisk(server, tool, args) { return serviceApi.classifyToolRisk(server, tool, args) }
      detectPrewarmServers(text, agentOrId) { return serviceApi.detectPrewarmServers(text, agentOrId) }
      triggerPrewarm(servers, options) { return serviceApi.triggerPrewarm(servers, options) }
      listPolicies() { return serviceApi.listPolicies() }
    }
    new LocalMcpScope(ctx)
  } else if (ctx && typeof ctx === 'object') {
    if (typeof ctx.provide === 'function') {
      try {
        ctx.provide('localMcpScope', serviceApi)
      } catch {}
    }
    ctx.localMcpScope = serviceApi
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const off of [...disposers].reverse()) {
      try {
        off?.()
      } catch {}
    }
    disposers.length = 0
    policiesById.clear()
    prewarmedSessions.clear()
  }

  return {
    service: serviceApi,
    dispose,
  }
}

/**
 * Cordis plugin entrypoint for `@local/dsh-mcp-router` (scope guard).
 */
export function apply(ctx, config = {}) {
  const runtime = createMcpScopeRuntime(ctx, config)
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => runtime.dispose(), 'local-mcp-scope: lifecycle')
  }
  return runtime
}
