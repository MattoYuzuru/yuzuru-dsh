/**
 * Root-session agent tools for `@local/dsh-agent-factory`:
 *  - `factory_orchestrate`: Plan (with Review/Edit gate or Auto-Approve) and run a dynamic multi-agent factory graph
 *  - `factory_inspect`: Inspect active/past factory runs, telemetry, catalog models, or persistent blueprints
 *  - `factory_control`: Control an active run (approve, pause, resume, stop, kill_respawn, save_blueprint)
 */

import { resolveWorkspaceCwd } from '../service/parent-resolver.js';

function isRootAgent(ctx, agent) {
  if (!agent?.id) return false;
  const subagents = typeof ctx?.get === 'function' ? ctx.get('subagents') : ctx?.subagents;
  try {
    return subagents?.rootOf(agent) === agent;
  } catch {
    // Presets, agents under construction, and disposed agents have no live root.
    return false;
  }
}

function toLosslessJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function summarizeRunResult(run) {
  return toLosslessJson({
    runId: run.id,
    status: run.status,
    shortTitle: run.shortTitle ?? null,
    title: run.graph?.title ?? run.objective.slice(0, 80),
    ambitionMode: run.ambitionMode ?? 'auto',
    workspaceKind: run.graph?.workspaceKind ?? 'git',
    artifactsDir: run.artifactsDir ?? null,
    planRationale: run.planRationale ?? '',
    planMeta: run.planMeta ?? null,
    digest: run.digest ?? null,
    limitMode: run.limitMode ?? 'none',
    progress: run.progress ?? null,
    nodes: (run.graph?.nodes ?? []).map(n => ({
      id: n.id,
      title: n.title,
      role: n.role,
      status: n.status,
      route: `${n.route?.provider || 'default'}/${n.route?.model || 'default'} (${n.route?.reasoningEffort || 'auto'})`,
      attempts: n.attempts?.length ?? 0,
      summary: n.outputSummary ?? '',
      ...(n.outputData?.deliverable ? { deliverable: String(n.outputData.deliverable).slice(0, 4000) } : {}),
      ...(Array.isArray(n.outputData?.artifacts) ? { artifacts: n.outputData.artifacts } : {}),
      ...(n.outputData?.delivery ? { delivery: n.outputData.delivery } : {}),
    })),
    telemetry: run.telemetry ?? null,
    scorecard: run.scorecard ?? null,
    interventions: run.interventions?.length ?? 0,
    incidents: (run.incidents ?? []).slice(-10),
    stopReason: run.stopReason ?? null,
  });
}

export function registerFactoryTools(ctx, service) {
  const tools = typeof ctx?.get === 'function' ? ctx.get('tools') : ctx?.tools;
  if (!tools) return () => {};

  const definitions = [];

  definitions.push({
    name: 'factory_orchestrate',
    description:
      'Launch the DeepSeek Agentic Process Factory for complex coding OR non-coding tasks. '
      + 'Automatically synthesizes a multi-agent DAG + Ralph Loop v2 graph, supports heterogeneous provider/model/effort mixing, '
      + 'isolated Git worktrees with a dedicated Integrator/Merge Specialist, independent skeptical blind critics, '
      + 'and live visual orchestration in the right sidebar (with Review & Edit gate or Auto-Approve).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['objective'],
      properties: {
        objective: { type: 'string', description: 'Complete task objective in plain language, including any user model/role preferences.' },
        criteria: {
          type: 'array',
          items: { type: 'string' },
          description: 'Observable acceptance criteria the factory must verify before finishing.',
        },
        qualityPreset: {
          type: 'string',
          enum: ['fast', 'balanced', 'max'],
          description: 'Optional quality tier override.',
        },
        ambitionMode: {
          type: 'string',
          enum: ['auto', 'standard', 'masterpiece'],
          description: 'Optional topology scale ambition mode (auto, standard, or masterpiece multi-tier org chart).',
        },
        approvalMode: {
          type: 'string',
          enum: ['review', 'auto'],
          description: 'review = pause after graph synthesis so user can inspect/edit/launch; auto = launch immediately.',
        },
        blueprintId: {
          type: 'string',
          description: 'Optional persistent Blueprint ID to instantiate instead of free-form graph synthesis.',
        },
        useWorktrees: {
          type: 'boolean',
          description: 'Isolate parallel Git builder branches in dedicated worktrees with a Merge & Integration Specialist.',
        },
        cwd: {
          type: 'string',
          description: 'Optional target project directory path (defaults to current session working directory).',
        },
        initGitTarget: {
          type: 'boolean',
          description: 'Initialize a Git repo with an initial commit in the target directory if not already a Git repo.',
        },
        budgetUsd: {
          type: 'number',
          description: 'Optional USD budget ceiling for this run (0 = unlimited).',
        },
        maxTokens: {
          type: 'integer',
          description: 'Optional total token budget ceiling for this run (0 = unlimited).',
        },
        limitMode: {
          type: 'string',
          enum: ['none', 'quota', 'api-usd'],
          description: 'Optional run limit enforcement mode (none, quota, or api-usd).',
        },
        roleOverrides: {
          type: 'object',
          description: 'Optional per-role model/effort overrides, e.g. { "builder": { "provider": "codex", "model": "gpt-6.2-sol", "reasoningEffort": "xhigh" } }.',
          additionalProperties: {
            type: 'object',
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
              reasoningEffort: { type: 'string' },
            },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const parent = exec?.agent;
      if (!isRootAgent(ctx, parent)) {
        throw new Error('factory_orchestrate can only be invoked from the root chat session');
      }
      const cwd = await resolveWorkspaceCwd(ctx, { explicitCwd: args.cwd ?? null, parent, sessionId: parent?.id ?? null, signal: exec.signal });
      const finished = await service.startOrchestratedRun({
        sessionId: parent?.id ?? null,
        parent,
        cwd,
        targetWorkspaceRoot: args.cwd ?? null,
        initGitTarget: args.initGitTarget === true,
        objective: args.objective,
        criteria: args.criteria ?? [],
        qualityPreset: args.qualityPreset ?? null,
        ambitionMode: args.ambitionMode ?? null,
        approvalMode: args.approvalMode ?? null,
        blueprintId: args.blueprintId,
        useWorktrees: args.useWorktrees,
        limitMode: args.limitMode ?? null,
        budgetUsd: args.budgetUsd ?? null,
        maxTokens: args.maxTokens ?? null,
        roleOverrides: args.roleOverrides ?? null,
        awaitCompletion: true,
        signal: exec.signal,
      });
      return summarizeRunResult(finished);
    },
  });

  definitions.push({
    name: 'factory_inspect',
    description: 'Inspect the active Agent Factory run, past run history, available models/efforts catalog, or persistent Blueprints.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: { type: 'string', enum: ['active', 'runs', 'run', 'catalog', 'blueprints'] },
        runId: { type: 'string', description: 'Run ID when target="run".' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (!isRootAgent(ctx, exec?.agent)) throw new Error('factory_inspect requires a root session');
      const sessionId = exec.agent.id;
      const target = args?.target ?? 'active';
      if (target === 'catalog') return toLosslessJson(await service.catalogService.listCatalog());
      if (target === 'blueprints') return toLosslessJson({ blueprints: service.listBlueprints() });
      if (target === 'runs') return toLosslessJson({ runs: service.listRuns({ sessionId, limit: 20 }).map(summarizeRunResult) });
      if (target === 'run' && args.runId) {
        const run = service.getRun(args.runId);
        return run?.sessionId === sessionId ? summarizeRunResult(run) : { error: `Run "${args.runId}" not found` };
      }
      const active = service.getActiveRunForSession(sessionId);
      return active?.sessionId === sessionId ? summarizeRunResult(active) : { active: null };
    },
  });

  definitions.push({
    name: 'factory_control',
    description: 'Control an Agent Factory run (approve, pause, resume, stop, restart_run, kill_respawn, swap_node_route, batch_swap_routes, retry_critic_only, send_hint, or save_blueprint).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'runId'],
      properties: {
        action: {
          type: 'string',
          enum: ['approve', 'pause', 'resume', 'stop', 'restart_run', 'kill_respawn', 'swap_node_route', 'batch_swap_routes', 'retry_critic_only', 'send_hint', 'save_blueprint'],
        },
        runId: { type: 'string' },
        nodeId: { type: 'string' },
        nodeIds: { type: 'array', items: { type: 'string' } },
        target: { type: 'string', enum: ['worker', 'critic'] },
        applyMode: { type: 'string', enum: ['in-place', 'next-round', 'respawn', 'retry-critic'] },
        route: {
          type: 'object',
          properties: {
            provider: { type: 'string' },
            model: { type: 'string' },
            reasoningEffort: { type: 'string' },
          },
        },
        updates: { type: 'array', items: { type: 'object', additionalProperties: true } },
        mode: { type: 'string', enum: ['retry_failed', 'from_scratch'] },
        approvalMode: { type: 'string', enum: ['review', 'auto'] },
        hint: { type: 'string' },
        blueprintName: { type: 'string' },
        blueprintDescription: { type: 'string' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (!isRootAgent(ctx, exec?.agent)) throw new Error('factory_control requires a root session');
      if (service.getRun(args.runId)?.sessionId !== exec.agent.id) throw new Error('Factory run not found');
      const toolCall = exec.callId && exec.rootCallId
        ? { callId: exec.callId, rootCallId: exec.rootCallId } : undefined;
      switch (args.action) {
        case 'approve': return summarizeRunResult(await service.approveRun(args.runId, null, toolCall));
        case 'pause': return summarizeRunResult(service.pauseRun(args.runId));
        case 'resume': return summarizeRunResult(await service.resumeRun(args.runId, toolCall));
        case 'stop': return summarizeRunResult(await service.stopRun(args.runId, args.hint || 'Stopped via tool'));
        case 'restart_run': return summarizeRunResult(await service.restartRun(args.runId, {
          toolCall,
          mode: args.mode ?? 'retry_failed',
          nodeIds: args.nodeIds ?? null,
          hint: args.hint ?? '',
          approvalMode: args.approvalMode ?? null,
        }));
        case 'kill_respawn': return summarizeRunResult(await service.killRespawnNode(args.runId, args.nodeId, { hint: args.hint, toolCall }));
        case 'swap_node_route': return summarizeRunResult(await service.swapNodeRoute(args.runId, args.nodeId, args.route, { target: args.target ?? 'worker', applyMode: args.applyMode ?? 'in-place' }));
        case 'batch_swap_routes': {
          const out = await service.batchSwapRoutes(args.runId, args.updates ?? []);
          return toLosslessJson({ ...summarizeRunResult(out.run), updatedNodeIds: out.updatedNodeIds, skipped: out.skipped });
        }
        case 'retry_critic_only': return summarizeRunResult(await service.retryCriticOnly(args.runId, args.nodeId, { criticRoute: args.route ?? null, hint: args.hint ?? '', toolCall }));
        case 'send_hint': return summarizeRunResult(await service.sendNodeHint(args.runId, args.nodeId, args.hint));
        case 'save_blueprint': return toLosslessJson({ blueprint: await service.saveRunAsBlueprint(args.runId, { name: args.blueprintName, description: args.blueprintDescription }) });
        default: throw new Error(`Unsupported action "${args.action}"`);
      }
    },
  });

  for (const def of definitions) {
    const execute = def.execute;
    def.execute = (args, exec) => service.handleRequest(() => execute(args, exec));
  }

  // The unscoped catalog must list all entries for restrictions and discovery.
  // DSH queries the exact live Agent on every model step and tool dispatch.
  const visible = scope => scope === undefined || isRootAgent(ctx, scope);
  return tools.include({
    get: (name, scope) => visible(scope) ? definitions.find(tool => tool.name === name) : undefined,
    getAll: scope => visible(scope) ? definitions : [],
  });
}
