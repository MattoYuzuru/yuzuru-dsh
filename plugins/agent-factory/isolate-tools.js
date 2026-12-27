import S from '@deepseek-ai/schemastery';
import { getOptionalService } from './core/shared/cordis-utils.js';
import {
  buildScopedResearchAllowList,
  getActivationToolPolicy,
  isLocalInstallCommand,
  isMcpToolName,
  isShellToolName,
  toLocalMcpScopePolicy,
} from './core/execution/tool-scope.js';

export { buildScopedResearchAllowList };

export const name = 'agent-factory-isolate-tools';
export const inject = ['tools'];
export const Config = S.object({
  mode: S.union(['auto', 'allow', 'deny', 'scoped-research']).default('auto'),
  allow: S.array(S.string()),
  deny: S.array(S.string()),
  blockCua: S.boolean().default(true),
});

function collectRestrictableNames(tools, agent) {
  if (typeof tools?.names === 'function') {
    try {
      const info = tools.names(agent);
      if (info?.restrictable) return new Set(info.restrictable);
      if (info?.known) return new Set(info.known);
    } catch {
      // fall through to getAll fallback for older/mock runtimes
    }
  }
  const names = new Set();
  if (typeof tools?.getAll === 'function') {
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
  return names;
}

export function apply(ctx, config = {}) {
  const mode = config.mode ?? 'auto';
  const rawAllow = Array.isArray(config.allow) ? config.allow : [];
  const rawDeny = Array.isArray(config.deny) ? config.deny : [];
  const blockCua = config.blockCua !== false;

  ctx.on('agent/created', ({ agent }) => {
    const tools = agent?.ctx?.tools;
    if (!tools) return;

    // In DSH 0.3.0-rc.1 (both Desktop presets and PTC root), unscoped `tools.getAll()`
    // omits preset-scoped tools or returns only `run_code`. `tools.names(agent).restrictable`
    // returns the exact inherited tool names visible to `restrict()` across host + preset layers.
    const known = collectRestrictableNames(tools, agent);
    const filterKnown = names => names.filter(name => name !== 'run_code' && known.has(name));
    const policy = getActivationToolPolicy();
    const localMcpScope = getOptionalService(ctx, 'localMcpScope')
      ?? getOptionalService(agent?.ctx, 'localMcpScope');
    const policyAllows = name => {
      if (!policy) return true;
      if (policy.blockShell && isShellToolName(name)) return false;
      if (policy.blockMcp && isMcpToolName(name)) return false;
      return true;
    };
    const policyDenied = [...known].filter(name =>
      (policy?.blockShell && isShellToolName(name)) || (policy?.blockMcp && isMcpToolName(name)));

    if (mode === 'scoped-research') {
      tools.restrict({ allow: buildScopedResearchAllowList({
        knownNames: known,
        baseAllow: rawAllow,
        deny: rawDeny,
        localMcpScope,
        policy,
      }).filter(policyAllows) });
    } else if (mode === 'allow') {
      tools.restrict({ allow: filterKnown(rawAllow).filter(policyAllows) });
    } else if (mode === 'deny') {
      const deny = [...new Set([...filterKnown(rawDeny), ...policyDenied])];
      if (deny.length > 0) tools.restrict({ deny });
    } else if (rawAllow.length > 0) {
      tools.restrict({ allow: filterKnown(rawAllow).filter(policyAllows) });
    } else if (rawDeny.length > 0 || policyDenied.length > 0) {
      const deny = [...new Set([...filterKnown(rawDeny), ...policyDenied])];
      if (deny.length > 0) tools.restrict({ deny });
    }

    // Bind per-agent MCP policy via optional `ctx.localMcpScope` so `mcp-router`'s
    // discovery filtering, `catalog({ refresh })`, and tool execution enforce the active scope.
    const shouldEnforceMcpScope = Boolean(localMcpScope && (policy || mode === 'scoped-research'));
    const mcpPolicy = shouldEnforceMcpScope
      ? toLocalMcpScopePolicy(policy, { mode, toolProfile: policy?.toolProfile ?? null })
      : null;
    if (shouldEnforceMcpScope && typeof localMcpScope.setAgentPolicy === 'function') {
      const agentKeys = [...new Set([agent?.id, agent?.sessionId, agent?.session?.id].filter(Boolean))];
      for (const key of agentKeys) {
        try { localMcpScope.setAgentPolicy(key, mcpPolicy); } catch {}
      }
      const clearAll = () => {
        if (typeof localMcpScope.clearAgentPolicy !== 'function') return;
        for (const key of agentKeys) {
          try { localMcpScope.clearAgentPolicy(key); } catch {}
        }
      };
      if (typeof agent?.ctx?.effect === 'function') {
        agent.ctx.effect(() => clearAll);
      } else if (typeof ctx?.effect === 'function') {
        ctx.effect(() => clearAll);
      }
    }

    // Block `dsh-cua` (`cua_run_code` / `cua_*`) from executing inside isolated factory presets,
    // since CUA attaches directly onto the agent's own layer and bypasses `restrict()`.
    if (blockCua && typeof tools.guard === 'function') {
      tools.guard((exec) => {
        const toolName = String(exec?.name ?? '');
        if (toolName === 'cua_run_code' || toolName === 'cua' || toolName.startsWith('cua_')) {
          return `Tool "${toolName}" is blocked inside isolated Agent Factory presets`;
        }
        return undefined;
      });
    }

    // Enforce `localMcpScope.evaluateToolExecution` when `localMcpScope` is bound.
    if (shouldEnforceMcpScope && typeof localMcpScope.evaluateToolExecution === 'function' && typeof tools.guard === 'function') {
      tools.guard((exec) => {
        const toolName = String(exec?.name ?? exec?.toolName ?? exec?.tool?.name ?? '');
        const rawArgs = exec?.arguments ?? exec?.args ?? exec?.input ?? {};
        const verdict = localMcpScope.evaluateToolExecution(toolName, rawArgs, mcpPolicy);
        if (verdict?.decision === 'deny') {
          return verdict.reason || `MCP tool "${toolName}" is denied by Agent Factory scope policy`;
        }
        return undefined;
      });
    }

    // Defense-in-depth deterministic guards for per-run intake boundaries.
    if (policy && (policy.blockShell || policy.blockMcp || policy.denyLocalInstall) && typeof tools.guard === 'function') {
      tools.guard((exec) => {
        const toolName = String(exec?.name ?? '');
        if (policy.blockShell && isShellToolName(toolName)) {
          return `Shell tool "${toolName}" is disabled by intake permissions (allowRunServers=false)`;
        }
        if (policy.blockMcp && isMcpToolName(toolName)) {
          return `MCP tool "${toolName}" is disabled by drafts-only intake permissions`;
        }
        if (policy.denyLocalInstall && isShellToolName(toolName)) {
          const rawArgs = exec?.arguments ?? exec?.args;
          let command = '';
          if (typeof rawArgs === 'string') command = rawArgs;
          else if (Array.isArray(rawArgs)) command = rawArgs.join(' ');
          else if (rawArgs && typeof rawArgs === 'object') command = rawArgs.command ?? rawArgs.cmd ?? rawArgs.script ?? rawArgs.code ?? '';
          if (typeof command === 'string' && isLocalInstallCommand(command)) {
            return 'Local package installation commands are disabled by intake permissions (allowLocalInstall=false)';
          }
        }
        return undefined;
      });
    }
  });
}
