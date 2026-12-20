import S from '@deepseek-ai/schemastery';
import { buildScopedResearchAllowList } from './core/execution/tool-scope.js';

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

    if (mode === 'scoped-research') {
      tools.restrict({ allow: buildScopedResearchAllowList({
        knownNames: known,
        baseAllow: rawAllow,
        deny: rawDeny,
      }) });
    } else if (mode === 'allow') {
      tools.restrict({ allow: filterKnown(rawAllow) });
    } else if (mode === 'deny') {
      const deny = filterKnown(rawDeny);
      if (deny.length > 0) tools.restrict({ deny });
    } else if (rawAllow.length > 0) {
      tools.restrict({ allow: filterKnown(rawAllow) });
    } else if (rawDeny.length > 0) {
      const deny = filterKnown(rawDeny);
      if (deny.length > 0) tools.restrict({ deny });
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
  });
}
