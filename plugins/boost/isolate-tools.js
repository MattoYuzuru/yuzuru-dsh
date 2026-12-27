/**
 * Host-plane scoping, dynamic per-worker isolation, and scoped `boost_submit_report` capture
 * for `@local/dsh-boost` (absorbs & upgrades `verified-ralph/isolate-tools.js`).
 */

import { optionalService } from './core/helpers.js';

let S = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  S = mod?.default ?? mod;
} catch {
  // Standalone/test runtime without @deepseek-ai/schemastery installed.
}

export const name = 'boost-isolate-tools';
export const inject = ['tools'];
export const Config = S
  ? S.object({
      allow: S.array(S.string()).required(),
      blockCua: S.boolean().default(true),
      mcpPolicy: S.any(),
    })
  : undefined;

export const RESTRICTED_PRESET_IDS = new Set(['chat', 'minimal']);

export const ORCHESTRATION_BLOCKED_TOOLS = new Set([
  'boost_run',
  'invoke_subagent',
  'define_subagent',
  'run_workflow',
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
  'teamwork',
  'subagent',
  'subagent_fork',
]);

export const ROLE_ALLOW_TOOLS = Object.freeze({
  'deep-coder': Object.freeze(['read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'boost_submit_report']),
  'deep-investigator': Object.freeze(['read', 'glob', 'grep', 'web_search', 'web_fetch', 'session_search', 'session_event_search', 'boost_submit_report']),
  challenger: Object.freeze(['read', 'glob', 'grep', 'bash', 'boost_submit_report']),
});

export function isCuaToolName(toolName) {
  return toolName === 'cua_run_code' || toolName === 'cua' || toolName.startsWith('cua_');
}

export function isRestrictedPreset(ctx, agent) {
  if (!agent) return false;
  const agentPresets = optionalService(ctx, 'agentPresets') ?? optionalService(agent.ctx, 'agentPresets');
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
    const subagents = optionalService(ctx, 'subagents');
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
      for (const tool of tools.getAll(agent) ?? []) {
        if (tool?.name) names.add(tool.name);
      }
    } catch {}
    try {
      for (const tool of tools.getAll() ?? []) {
        if (tool?.name) names.add(tool.name);
      }
    } catch {}
  }
  return { available: hadGetAll && names.size > 0, names };
}

export function applyIsolationToAgent(rootCtx, agent, policy, disposers = []) {
  const tools = agent?.ctx?.tools ?? optionalService(rootCtx, 'tools');
  if (!tools) return;

  const rawAllow = Array.isArray(policy?.allow) ? policy.allow : [];
  const blockCua = policy?.blockCua !== false;
  const readOnly = policy?.readOnly === true;
  const mcpPolicy = policy?.mcpPolicy && typeof policy.mcpPolicy === 'object' ? policy.mcpPolicy : null;

  const { available, names: restrictable } = collectRestrictableNames(tools, agent);
  const filteredAllow = available
    ? rawAllow.filter(toolName => toolName !== 'run_code' && !ORCHESTRATION_BLOCKED_TOOLS.has(toolName) && restrictable.has(toolName))
    : rawAllow.filter(toolName => !ORCHESTRATION_BLOCKED_TOOLS.has(toolName));

  if (typeof tools.restrict === 'function') {
    tools.restrict({ allow: filteredAllow });
  }

  if (typeof tools.guard === 'function') {
    const offGuard = tools.guard((exec) => {
      const toolName = String(exec?.name ?? '');
      if (blockCua && isCuaToolName(toolName)) {
        return {
          reason: `Tool "${toolName}" is blocked inside isolated Boost workers`,
          info: { code: 'BOOST_CUA_BLOCKED' },
        };
      }
      if (ORCHESTRATION_BLOCKED_TOOLS.has(toolName)) {
        return {
          reason: `Orchestration tool "${toolName}" is blocked inside Boost child workers`,
          info: { code: 'BOOST_RECURSION_BLOCKED' },
        };
      }
      if (readOnly && ['write', 'edit', 'apply_patch', 'bash', 'bash_persistent', 'pwsh', 'pwsh_persistent'].includes(toolName)) {
        return {
          reason: `Mutating tool "${toolName}" is blocked in read-only DeepInvestigator mode`,
          info: { code: 'BOOST_READONLY_BLOCKED' },
        };
      }
      return undefined;
    });
    if (typeof offGuard === 'function') disposers.push(offGuard);
  }

  const localMcpScope = optionalService(rootCtx, 'localMcpScope') ?? optionalService(agent?.ctx, 'localMcpScope');
  if (localMcpScope && mcpPolicy) {
    if (typeof localMcpScope.setAgentPolicy === 'function') {
      const ret = localMcpScope.setAgentPolicy(agent, mcpPolicy);
      const clearAgentPolicy = typeof ret === 'function'
        ? ret
        : () => localMcpScope.clearAgentPolicy?.(agent);
      disposers.push(clearAgentPolicy);
    }

    if (typeof tools.guard === 'function' && typeof localMcpScope.evaluateToolExecution === 'function') {
      const offMcpGuard = tools.guard((exec) => {
        const toolName = String(exec?.name ?? '');
        const args = exec?.arguments !== undefined ? exec.arguments : exec?.args;
        const verdict = localMcpScope.evaluateToolExecution(toolName, args, mcpPolicy);
        if (verdict?.decision === 'deny') {
          return {
            reason: verdict.reason || `Tool "${toolName}" denied by localMcpScope policy`,
            info: { code: 'BOOST_MCP_SCOPE_DENIED' },
          };
        }
        return undefined;
      });
      if (typeof offMcpGuard === 'function') disposers.push(offMcpGuard);
    }
  }
}

export function createSubmitReportTool(onSubmit) {
  return {
    name: 'boost_submit_report',
    description: 'Submit the final structured JSON report for this Boost worker or Break-It Challenger turn.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['complete', 'continue', 'blocked'], description: 'Worker status (for worker/investigator turns).' },
        summary: { type: 'string', description: 'Concise factual summary of edits or root-cause findings.' },
        digest: { type: 'string', description: 'Exact SHA-256 patch digest echoed verbatim (for challenger turns).' },
        verdict: { type: 'string', enum: ['pass', 'broken', 'changes-requested'], description: 'Challenger verdict: pass only if no bugs found and checks pass; broken otherwise.' },
        findings: {
          type: 'array',
          description: 'Itemized defect findings (required when verdict is broken).',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path', 'line', 'evidence'],
            properties: {
              path: { type: 'string' },
              line: { type: 'integer' },
              evidence: { type: 'string' },
            },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['accepted'],
        properties: {
          accepted: { type: 'boolean' },
        },
      },
      render: () => [{ type: 'text', text: 'Boost report recorded.' }],
      presentationMeta: () => ({ accepted: true }),
    },
    async execute(args, exec) {
      onSubmit(exec?.agent?.id, args);
      return { accepted: true };
    },
  };
}

export class BoostIsolationManager {
  constructor(ctx) {
    this.ctx = ctx;
    this.pendingByChildId = new Map();
    this.capturedReports = new Map();
    this.activeAgents = new WeakSet();
    this.childDisposers = new Map();
    this.disposers = [];
    this.submitTool = createSubmitReportTool((agentId, report) => {
      if (agentId) this.capturedReports.set(agentId, report);
    });
  }

  install() {
    const tools = optionalService(this.ctx, 'tools');
    if (tools && typeof tools.include === 'function') {
      const submitTool = this.submitTool;
      const activeAgents = this.activeAgents;
      this.disposers.push(tools.include({
        get(toolName, scope) {
          if (toolName !== submitTool.name) return undefined;
          if (scope === undefined) return submitTool;
          return activeAgents.has(scope) ? submitTool : undefined;
        },
        getAll(scope) {
          if (scope === undefined) return [submitTool];
          return activeAgents.has(scope) ? [submitTool] : [];
        },
      }));
    }

    if (typeof this.ctx?.on === 'function') {
      const offCreated = this.ctx.on('agent/created', ({ agent }) => {
        const id = agent?.id;
        if (!id) return;
        const policy = this.pendingByChildId.get(id);
        if (!policy) return;
        this.pendingByChildId.delete(id);
        this.activeAgents.add(agent);
        const list = [];
        applyIsolationToAgent(this.ctx, agent, policy, list);
        if (list.length > 0) this.childDisposers.set(id, list);
      });
      if (typeof offCreated === 'function') this.disposers.push(offCreated);

      const offDisposed = this.ctx.on('agent/disposed', ({ agent }) => {
        const id = agent?.id;
        if (!id) return;
        this.clearChild(id);
      });
      if (typeof offDisposed === 'function') this.disposers.push(offDisposed);
    }

    return () => this.dispose();
  }

  registerPending(childId, policy) {
    this.pendingByChildId.set(childId, policy);
  }

  takeCapturedReport(childId) {
    const report = this.capturedReports.get(childId);
    this.capturedReports.delete(childId);
    return report;
  }

  clearChild(childId) {
    this.pendingByChildId.delete(childId);
    this.capturedReports.delete(childId);
    const list = this.childDisposers.get(childId);
    if (list) {
      this.childDisposers.delete(childId);
      for (const fn of list.reverse()) {
        try { fn?.(); } catch {}
      }
    }
  }

  dispose() {
    for (const fn of this.disposers.splice(0).reverse()) {
      try { fn?.(); } catch {}
    }
    this.pendingByChildId.clear();
    this.capturedReports.clear();
    for (const list of this.childDisposers.values()) {
      for (const fn of list.reverse()) {
        try { fn?.(); } catch {}
      }
    }
    this.childDisposers.clear();
  }
}

export function apply(ctx, config = {}) {
  const disposers = [];
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      for (const off of disposers.splice(0).reverse()) {
        try { off?.(); } catch {}
      }
    }, 'boost-isolate-tools: cleanup');
  }
  const offCreated = ctx.on('agent/created', ({ agent }) => {
    applyIsolationToAgent(ctx, agent, config, disposers);
  });
  if (typeof offCreated === 'function') disposers.push(offCreated);
}
