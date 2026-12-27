/**
 * Hardened Tool Isolation & File-Ownership Enforcement for `@local/dsh-teamwork`.
 *
 * Enforces:
 * - Role-appropriate tool allowlists (`explorer` read-only, `worker` scoped write+exec, `gate` verification)
 * - Explicit denial of cross-mode / peer coordination tools (`team_task_*`, `send_message`,
 *   `wait_agent`, `list_agents`, `interrupt_agent`, `teamwork`, `swarm`, `boost_run`, `run_workflow`)
 * - Monotonic CUA guard (`cua_run_code`, `cua_*`)
 * - Disjoint `ownedPaths` write guard for Teamwork workers (so workers cannot mutate peer files)
 * - Optional `ctx.localMcpScope` policy binding
 */

import { isAbsolute, relative, resolve, sep } from 'node:path'
import { getOptionalService } from './cordis-utils.js'

export const FORBIDDEN_WORKER_TOOLS = Object.freeze([
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'send_message',
  'wait_agent',
  'list_agents',
  'interrupt_agent',
  'teamwork',
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
  'boost_run',
  'run_workflow',
  'invoke_subagent',
  'define_subagent',
  'factory_orchestrate',
])

export const EXPLORER_ALLOW = Object.freeze([
  'read_file',
  'list_dir',
  'find_by_name',
  'grep_search',
  'glob',
  'grep',
  'read',
  'web_search',
  'search_web',
])

export const WORKER_ALLOW = Object.freeze([
  'read_file',
  'write_file',
  'edit_file',
  'str_replace_editor',
  'apply_patch',
  'list_dir',
  'find_by_name',
  'grep_search',
  'bash',
  'pwsh',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
])

export const GATE_ALLOW = Object.freeze([
  'read_file',
  'list_dir',
  'find_by_name',
  'grep_search',
  'bash',
  'pwsh',
  'read',
  'glob',
  'grep',
])

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'str_replace_editor',
  'apply_patch',
  'write',
  'edit',
])

export function isCuaToolName(toolName) {
  const name = String(toolName ?? '')
  return name === 'cua_run_code' || name === 'cua' || name.startsWith('cua_')
}

export function isForbiddenWorkerTool(toolName) {
  const name = String(toolName ?? '')
  if (name.startsWith('team_task_')) return true
  return FORBIDDEN_WORKER_TOOLS.includes(name)
}

function isPathInsideDir(parentDir, candidatePath) {
  if (!parentDir || !candidatePath) return false
  const rel = relative(resolve(parentDir), resolve(candidatePath))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`))
}

/**
 * Match a candidate path against ownedPaths globs/prefixes relative to `projectDir`.
 */
export function isPathAllowedByOwnership(candidatePath, { projectDir, scratchDir = null, ownedPaths = [] } = {}) {
  if (!candidatePath || !projectDir) return false
  const absCandidate = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(projectDir, candidatePath)

  if (scratchDir && isPathInsideDir(scratchDir, absCandidate)) return true
  if (!Array.isArray(ownedPaths) || ownedPaths.length === 0) {
    return isPathInsideDir(projectDir, absCandidate)
  }

  const rel = relative(resolve(projectDir), absCandidate).split(sep).join('/')
  if (rel.startsWith('../') || rel === '..') return false

  for (const pattern of ownedPaths) {
    const clean = String(pattern ?? '').trim().replace(/^\.\//, '').replace(/\/\*\*$/, '').replace(/\/\*$/, '').replace(/\/+$/, '')
    if (!clean || clean === '.' || clean === '**' || clean === '*') return true
    if (rel === clean || rel.startsWith(`${clean}/`)) return true
  }
  return false
}

export function collectRestrictableNames(tools, agent) {
  if (typeof tools?.names === 'function') {
    try {
      const info = tools.names(agent)
      if (info?.restrictable) return { available: true, names: new Set(info.restrictable) }
      if (info?.known) return { available: true, names: new Set(info.known) }
    } catch {
      // Fall back to getAll()
    }
  }
  const names = new Set()
  let hadGetAll = false
  if (typeof tools?.getAll === 'function') {
    hadGetAll = true
    try {
      for (const tool of tools.getAll(agent) ?? []) {
        if (tool?.name) names.add(tool.name)
      }
    } catch {}
    try {
      for (const tool of tools.getAll() ?? []) {
        if (tool?.name) names.add(tool.name)
      }
    } catch {}
  }
  return { available: hadGetAll && names.size > 0, names }
}

/**
 * Apply role-based tool restrictions and guards onto a child agent context (`agentCtx`).
 * Returns a disposer function.
 */
export function applyRoleToolIsolation(ctx, agentCtx, agent, {
  role = 'worker',
  projectDir = null,
  scratchDir = null,
  ownedPaths = null,
  extraAllow = [],
  blockCua = true,
  mcpPolicy = null,
} = {}) {
  const tools = agentCtx?.tools ?? agent?.ctx?.tools
  if (!tools) return () => {}

  const disposers = []
  const baseAllow = role === 'explorer'
    ? EXPLORER_ALLOW
    : role === 'gate'
      ? GATE_ALLOW
      : WORKER_ALLOW
  const desiredAllow = [...new Set([...baseAllow, ...extraAllow])]
    .filter(name => name !== 'run_code' && !isForbiddenWorkerTool(name) && !isCuaToolName(name))

  const { available, names: restrictable } = collectRestrictableNames(tools, agent)
  const filteredAllow = available
    ? desiredAllow.filter(name => restrictable.has(name))
    : desiredAllow

  if (typeof tools.restrict === 'function') {
    tools.restrict({ allow: filteredAllow })
  }

  if (typeof tools.guard === 'function') {
    const offGuard = tools.guard((exec) => {
      const toolName = String(exec?.name ?? '')
      if (isForbiddenWorkerTool(toolName)) {
        return {
          reason: `Tool "${toolName}" is disabled inside Teamwork ${role} agents`,
          info: { code: 'TEAMWORK_TOOL_FORBIDDEN' },
        }
      }
      if (blockCua && isCuaToolName(toolName)) {
        return {
          reason: `CUA tool "${toolName}" is blocked inside Teamwork ${role} agents`,
          info: { code: 'TEAMWORK_CUA_BLOCKED' },
        }
      }
      if (role === 'worker' && projectDir && Array.isArray(ownedPaths) && WRITE_TOOL_NAMES.has(toolName)) {
        const args = exec?.arguments ?? exec?.args ?? {}
        const targetPath = args.Path ?? args.path ?? args.TargetFile ?? args.file_path ?? args.filePath
        if (typeof targetPath === 'string' && targetPath.trim()) {
          if (!isPathAllowedByOwnership(targetPath, { projectDir, scratchDir, ownedPaths })) {
            return {
              reason: `Write to "${targetPath}" denied: outside worker's exclusive ownedPaths (${ownedPaths.join(', ')})`,
              info: { code: 'TEAMWORK_OWNERSHIP_VIOLATION' },
            }
          }
        }
      }
      return undefined
    })
    if (typeof offGuard === 'function') disposers.push(offGuard)
  }

  const localMcpScope = getOptionalService(ctx, 'localMcpScope') ?? getOptionalService(agentCtx, 'localMcpScope')
  if (localMcpScope && mcpPolicy) {
    if (typeof localMcpScope.setAgentPolicy === 'function') {
      const ret = localMcpScope.setAgentPolicy(agent ?? agentCtx, mcpPolicy)
      disposers.push(typeof ret === 'function' ? ret : () => localMcpScope.clearAgentPolicy?.(agent ?? agentCtx))
    }
    if (typeof tools.guard === 'function' && typeof localMcpScope.evaluateToolExecution === 'function') {
      const offMcp = tools.guard((exec) => {
        const toolName = String(exec?.name ?? '')
        const args = exec?.arguments !== undefined ? exec.arguments : exec?.args
        const verdict = localMcpScope.evaluateToolExecution(toolName, args, mcpPolicy)
        if (verdict?.decision === 'deny') {
          return {
            reason: verdict.reason || `Tool "${toolName}" denied by localMcpScope policy`,
            info: { code: 'TEAMWORK_MCP_SCOPE_DENIED' },
          }
        }
        return undefined
      })
      if (typeof offMcp === 'function') disposers.push(offMcp)
    }
  }

  return () => {
    for (const off of disposers.splice(0).reverse()) {
      try { off?.() } catch {}
    }
  }
}
