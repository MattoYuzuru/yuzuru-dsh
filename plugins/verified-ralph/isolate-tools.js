import { optionalService } from './helpers.js';

let S = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  S = mod?.default ?? mod;
} catch {
  // Standalone/test runtime without @deepseek-ai/schemastery installed.
}

export const name = 'verified-ralph-isolate-tools';
export const inject = ['tools'];
export const Config = S
  ? S.object({
      allow: S.array(S.string()).required(),
      blockCua: S.boolean().default(true),
      mcpPolicy: S.any(),
    })
  : undefined;

function collectRestrictableNames(tools, agent) {
  if (typeof tools?.names === 'function') {
    try {
      const info = tools.names(agent);
      if (info?.restrictable) return { available: true, names: new Set(info.restrictable) };
      if (info?.known) return { available: true, names: new Set(info.known) };
    } catch {
      // Fall back to getAll() for older/mock runtimes.
    }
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

function isCuaToolName(toolName) {
  return toolName === 'cua_run_code' || toolName === 'cua' || toolName.startsWith('cua_');
}

export function apply(ctx, config = {}) {
  const rawAllow = Array.isArray(config?.allow) ? config.allow : [];
  const blockCua = config?.blockCua !== false;
  const mcpPolicy = config?.mcpPolicy && typeof config.mcpPolicy === 'object' ? config.mcpPolicy : null;
  const disposers = [];

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      for (const off of disposers.splice(0).reverse()) {
        try { off?.(); } catch {}
      }
    }, 'verified-ralph-isolate-tools: cleanup');
  }

  // Preset registrations live one scope above the Agent. Apply the mask
  // after composition, from the Agent, to admit the preset's tools as well
  // as the structured-output tool registered directly on that Agent.
  const offCreated = ctx.on('agent/created', ({ agent }) => {
    const tools = agent?.ctx?.tools;
    if (!tools) return;

    const { available, names: restrictable } = collectRestrictableNames(tools, agent);
    const filteredAllow = available
      ? rawAllow.filter(toolName => toolName !== 'run_code' && restrictable.has(toolName))
      : [...rawAllow];

    if (typeof tools.restrict === 'function') {
      tools.restrict({ allow: filteredAllow });
    }

    // Block `dsh-cua` (`cua_run_code` / `cua_*`) from executing inside isolated Ralph presets,
    // since CUA attaches directly onto the agent's own layer and bypasses `restrict()`.
    if (blockCua && typeof tools.guard === 'function') {
      const offCuaGuard = tools.guard((exec) => {
        const toolName = String(exec?.name ?? '');
        if (isCuaToolName(toolName)) {
          return {
            reason: `Tool "${toolName}" is blocked inside isolated Verified Ralph presets`,
            info: { code: 'RALPH_CUA_BLOCKED' },
          };
        }
        return undefined;
      });
      if (typeof offCuaGuard === 'function') disposers.push(offCuaGuard);
    }

    // Optional `ctx.localMcpScope` integration when `@local/dsh-mcp-router` is installed.
    const localMcpScope = optionalService(ctx, 'localMcpScope') ?? optionalService(agent?.ctx, 'localMcpScope');
    if (localMcpScope && mcpPolicy) {
      let clearAgentPolicy = null;
      if (typeof localMcpScope.setAgentPolicy === 'function') {
        const ret = localMcpScope.setAgentPolicy(agent, mcpPolicy);
        clearAgentPolicy = typeof ret === 'function'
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
              info: { code: 'RALPH_MCP_SCOPE_DENIED' },
            };
          }
          return undefined;
        });
        if (typeof offMcpGuard === 'function') disposers.push(offMcpGuard);
      }
    }
  });
  if (typeof offCreated === 'function') disposers.push(offCreated);
}
