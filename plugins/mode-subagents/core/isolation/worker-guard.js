/**
 * Host-plane scoping & dynamic per-worker isolation for `mode-subagents`.
 *
 * - Never registers extra UI `@deepseek-ai/dsh-agent-preset` entries.
 * - Headless-safe: gates any `agentPresets` reads on `Boolean(getOptionalService(ctx, 'agentPresets'))`.
 * - Hides orchestration tools from `chat` and `minimal` presets and all child workers.
 * - Applies `tools.restrict()` + monotonic `tools.guard()` on spawned workers via `agent/created`.
 */

import { getOptionalService } from '../shared/cordis-utils.js';

export const RESTRICTED_PRESET_IDS = new Set(['chat', 'minimal']);

export const ORCHESTRATION_BLOCKED_TOOLS = new Set([
  'invoke_subagent',
  'define_subagent',
  'boost_run',
  'run_workflow',
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
  'teamwork',
]);

export function isCuaToolName(toolName) {
  return toolName === 'cua_run_code' || toolName === 'cua' || toolName.startsWith('cua_');
}

export function isRestrictedPreset(ctx, agent) {
  if (!agent) return false;
  const agentPresets = getOptionalService(ctx, 'agentPresets') ?? getOptionalService(agent.ctx, 'agentPresets');
  if (!agentPresets) return false;
  try {
    const composed = typeof agentPresets.composedPreset === 'function' && agent.ctx
      ? agentPresets.composedPreset(agent.ctx)
      : undefined;
    if (composed && RESTRICTED_PRESET_IDS.has(String(composed).toLowerCase())) return true;
    const forSession = typeof agentPresets.presetForSession === 'function' && agent.session
      ? agentPresets.presetForSession(agent.session)
      : undefined;
    if (forSession && RESTRICTED_PRESET_IDS.has(String(forSession).toLowerCase())) return true;
    const headerPreset = agent.session?.header?.agentPreset;
    if (headerPreset && RESTRICTED_PRESET_IDS.has(String(headerPreset).toLowerCase())) return true;
  } catch {
    return false;
  }
  return false;
}

export function isRootAgent(ctx, agent) {
  if (!agent) return false;
  try {
    const runtimeDepth = agent.options?.subagentDepth;
    if (typeof runtimeDepth === 'number' && runtimeDepth > 0) return false;
    const headerDepth = agent.session?.header?.delegationDepth;
    if (typeof headerDepth === 'number' && headerDepth > 0) return false;
    if (agent.session?.header?.origin === 'subagent') return false;
    const subagents = getOptionalService(ctx, 'subagents');
    if (subagents && typeof subagents.rootOf === 'function') {
      return subagents.rootOf(agent) === agent;
    }
    return true;
  } catch {
    return false;
  }
}

export function isRootEligibleAgent(ctx, agent) {
  if (agent === undefined) return true;
  return isRootAgent(ctx, agent) && !isRestrictedPreset(ctx, agent);
}

function collectRestrictableNames(tools, agent) {
  if (typeof tools?.names === 'function') {
    try {
      const info = tools.names(agent);
      if (info?.restrictable) return { available: true, names: new Set(info.restrictable) };
      if (info?.known) return { available: true, names: new Set(info.known) };
    } catch {}
  }
  const names = new Set();
  let hadGetAll = false;
  if (typeof tools?.getAll === 'function') {
    hadGetAll = true;
    try {
      for (const t of tools.getAll(agent) ?? []) {
        if (t?.name) names.add(t.name);
      }
    } catch {}
    try {
      for (const t of tools.getAll() ?? []) {
        if (t?.name) names.add(t.name);
      }
    } catch {}
  }
  return { available: hadGetAll && names.size > 0, names };
}

/**
 * Apply tool restrictions, CUA guard, recursion guard, and optional MCP policy on a child agent.
 */
export function applyWorkerIsolation(rootCtx, agent, policy, disposers = []) {
  const tools = agent?.ctx?.tools ?? getOptionalService(rootCtx, 'tools');
  if (!tools) return;

  const allowCua = policy?.allowCua === true;
  const rawAllow = Array.isArray(policy?.allowTools) ? policy.allowTools : null;
  const { available, names: restrictable } = collectRestrictableNames(tools, agent);

  if (rawAllow) {
    const filteredAllow = available
      ? rawAllow.filter(name => name !== 'run_code' && !ORCHESTRATION_BLOCKED_TOOLS.has(name) && restrictable.has(name))
      : rawAllow.filter(name => !ORCHESTRATION_BLOCKED_TOOLS.has(name));
    if (typeof tools.restrict === 'function') {
      tools.restrict({ allow: filteredAllow });
    }
  } else if (available && typeof tools.restrict === 'function') {
    const allowed = [...restrictable].filter(name =>
      !ORCHESTRATION_BLOCKED_TOOLS.has(name) && (allowCua || !isCuaToolName(name)),
    );
    tools.restrict({ allow: allowed });
  }

  if (typeof tools.guard === 'function') {
    const offGuard = tools.guard((exec) => {
      const toolName = String(exec?.name ?? '');
      if (!allowCua && isCuaToolName(toolName)) {
        return {
          reason: `Tool "${toolName}" is blocked for subagent type "${policy?.typeName ?? 'self'}"`,
          info: { code: 'SUBAGENT_CUA_BLOCKED' },
        };
      }
      if (ORCHESTRATION_BLOCKED_TOOLS.has(toolName)) {
        return {
          reason: `Orchestration tool "${toolName}" cannot be invoked from inside a child subagent`,
          info: { code: 'SUBAGENT_RECURSION_BLOCKED' },
        };
      }
      if (policy?.readOnly && ['write', 'edit', 'apply_patch', 'bash', 'bash_persistent', 'pwsh', 'pwsh_persistent'].includes(toolName)) {
        return {
          reason: `Mutating tool "${toolName}" is blocked for read-only subagent type "${policy?.typeName ?? 'research'}"`,
          info: { code: 'SUBAGENT_READONLY_BLOCKED' },
        };
      }
      return undefined;
    });
    if (typeof offGuard === 'function') disposers.push(offGuard);
  }

  const localMcpScope = getOptionalService(rootCtx, 'localMcpScope') ?? getOptionalService(agent?.ctx, 'localMcpScope');
  if (localMcpScope && policy?.mcpPolicy) {
    if (typeof localMcpScope.setAgentPolicy === 'function') {
      const ret = localMcpScope.setAgentPolicy(agent, policy.mcpPolicy);
      const offMcp = typeof ret === 'function' ? ret : () => localMcpScope.clearAgentPolicy?.(agent);
      disposers.push(offMcp);
    }
    if (typeof tools.guard === 'function' && typeof localMcpScope.evaluateToolExecution === 'function') {
      const offMcpGuard = tools.guard((exec) => {
        const toolName = String(exec?.name ?? '');
        const args = exec?.arguments !== undefined ? exec.arguments : exec?.args;
        const verdict = localMcpScope.evaluateToolExecution(toolName, args, policy.mcpPolicy);
        if (verdict?.decision === 'deny') {
          return {
            reason: verdict.reason || `Tool "${toolName}" denied by localMcpScope policy`,
            info: { code: 'SUBAGENT_MCP_DENIED' },
          };
        }
        return undefined;
      });
      if (typeof offMcpGuard === 'function') disposers.push(offMcpGuard);
    }
  }
}

export class WorkerIsolationCoordinator {
  constructor(ctx) {
    this.ctx = ctx;
    this.pendingByChildId = new Map();
    this.childDisposers = new Map();
    this.offCreated = null;
    this.offDisposed = null;
  }

  install() {
    if (typeof this.ctx?.on !== 'function') return () => {};
    this.offCreated = this.ctx.on('agent/created', ({ agent }) => {
      const id = agent?.id;
      if (!id) return;
      const policy = this.pendingByChildId.get(id);
      if (!policy) return;
      this.pendingByChildId.delete(id);
      const disposers = [];
      applyWorkerIsolation(this.ctx, agent, policy, disposers);
      if (disposers.length > 0) {
        this.childDisposers.set(id, disposers);
      }
    });
    this.offDisposed = this.ctx.on('agent/disposed', ({ agent }) => {
      const id = agent?.id;
      if (!id) return;
      this.pendingByChildId.delete(id);
      const list = this.childDisposers.get(id);
      if (list) {
        this.childDisposers.delete(id);
        for (const fn of list.reverse()) {
          try { fn?.(); } catch {}
        }
      }
    });
    return () => this.dispose();
  }

  registerPending(childId, policy) {
    this.pendingByChildId.set(childId, policy);
  }

  clearChild(childId) {
    this.pendingByChildId.delete(childId);
    const list = this.childDisposers.get(childId);
    if (list) {
      this.childDisposers.delete(childId);
      for (const fn of list.reverse()) {
        try { fn?.(); } catch {}
      }
    }
  }

  dispose() {
    if (typeof this.offCreated === 'function') {
      try { this.offCreated(); } catch {}
      this.offCreated = null;
    }
    if (typeof this.offDisposed === 'function') {
      try { this.offDisposed(); } catch {}
      this.offDisposed = null;
    }
    this.pendingByChildId.clear();
    for (const list of this.childDisposers.values()) {
      for (const fn of list.reverse()) {
        try { fn?.(); } catch {}
      }
    }
    this.childDisposers.clear();
  }
}
