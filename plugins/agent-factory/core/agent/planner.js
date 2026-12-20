import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = fileURLToPath(new URL('./skills/agent-factory/SKILL.md', import.meta.url));
const [front, content] = readFileSync(path, 'utf8').slice(4).split('\n---\n');
export const factorySkill = {
  name: 'agent-factory', source: 'plugin', path,
  description: front.match(/^description: (.+)$/m)[1],
  content: content.trim(),
  invocation: { modelInvocable: true, userInvocable: true },
};

// Host-local discovery only. No imports from companion plugins, no renderer-supplied URLs.
export function registerPlanner(ctx, service) {
  const descriptor = Object.freeze({
    id: 'agent-factory', label: 'Agent Factory', version: 1, skill: factorySkill.name,
    async plan({ objective, criteria }) {
      if (service.shutdown?.signal.aborted) throw new Error('Planner stopped');
      const run = await service.startOrchestratedRun({
        objective, criteria, approvalMode: 'review', qualityPreset: 'balanced',
        autoFailoverPolicy: 'off', awaitCompletion: false,
      });
      return { runId: run.id };
    },
    inspect(runId) {
      const run = service.getRun(runId);
      return run && { status: run.status };
    },
  });
  return ctx.on?.('workflow/resolve-planner', id => {
    if ((!id || id === descriptor.id) && !service.shutdown?.signal.aborted) return descriptor;
  }) ?? (() => {});
}
