/**
 * Zero-token `/agents` slash command registered on `ctx.commands`.
 * Lists active/idle/completed subagents plus discovered `.agents/agents/*.md`,
 * `~/.dsh/agents/*.md`, and transient `define_subagent` definitions.
 */

import { getOptionalService } from '../shared/cordis-utils.js';

export async function executeAgentsCommand(service, invocation = {}) {
  const parent = invocation.agent;
  const cwd = parent
    ? await service.resolveParentCwd(parent, invocation.signal).catch(() => process.cwd())
    : process.cwd();
  const sessionId = parent?.session?.id;

  const [types, runs] = await Promise.all([
    service.listTypes({ cwd, sessionId }),
    Promise.resolve(service.listRuns()),
  ]);

  const lines = ['### Subagents (`/agents`)', ''];
  lines.push(`**Available Types (${types.length}):**`);
  for (const t of types) {
    const meta = [t.source];
    if (t.model && t.model !== 'inherit') meta.push(`model=${t.model}`);
    if (t.workspace && t.workspace !== 'inherit') meta.push(`workspace=${t.workspace}`);
    lines.push(`- \`${t.name}\` (${meta.join(', ')}) — ${t.description}`);
  }

  lines.push('');
  if (runs.length === 0) {
    lines.push('**Recent / Active Subagent Runs:** none yet.');
  } else {
    const active = runs.filter(r => r.status === 'running').length;
    lines.push(`**Subagent Runs (${runs.length} total, ${active} active):**`);
    for (const r of runs.slice(0, 15)) {
      const ws = r.workspace !== 'inherit' ? ` · ws:${r.workspace}` : '';
      lines.push(`- \`${r.conversationId}\` [${r.status}] \`${r.typeName}\` (${r.role}) · ${r.provider}/${r.model}${ws}`);
    }
  }

  return { kind: 'success', text: lines.join('\n') };
}

export function registerAgentsCommand(ctx, service) {
  const commands = getOptionalService(ctx, 'commands');
  if (!commands || typeof commands.register !== 'function') return () => {};
  try {
    return commands.register({
      definitionId: '@local/dsh-mode-subagents:agents',
      name: 'agents',
      description: 'List active/completed subagents and discovered custom agent types',
      async handler(invocation) {
        try {
          return await executeAgentsCommand(service, invocation);
        } catch (error) {
          return { kind: 'error', text: error?.message || String(error) };
        }
      },
    });
  } catch {
    return () => {};
  }
}
