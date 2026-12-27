/**
 * Host-plane root-scoped `teamwork` tool registration for `@local/dsh-teamwork`.
 *
 * - Registered via `tools.include(...)` (with `register()` fallback on minimal mocks)
 *   gated on `scope === undefined || (isRootAgent(ctx, scope) && !isRestrictedPreset(ctx, scope))`.
 * - Declares strict `output: { schema, render, presentationMeta }` compatible with
 *   `assertSupportedJsonSchema` and PTC TypeScript SDK generation.
 * - Explicitly OMITS `timeoutMs` so long Teamwork orchestrations are never aborted by
 *   `dsh-tool-call-timeout-policy`.
 */

import { getOptionalService } from '../shared/cordis-utils.js'
import { EXECUTION_PATHS, INTEGRITY_MODES } from '../domain/types.js'

const RESTRICTED_PRESETS = new Set(['chat', 'minimal'])

export function isRootAgent(ctx, scope) {
  if (scope === undefined) return true
  if (!scope || typeof scope !== 'object') return false
  try {
    const runtimeDepth = scope?.options?.subagentDepth
    if (typeof runtimeDepth === 'number' && runtimeDepth > 0) return false
    const header = scope?.session?.header
    if (header) {
      if (header.origin === 'subagent') return false
      if (Number(header.delegationDepth ?? 0) > 0) return false
      if (header.parentSession) return false
    } else if (scope?.origin === 'subagent' || Number(scope?.delegationDepth) > 0) {
      return false
    }
    const subagents = getOptionalService(ctx, 'subagents')
    if (subagents && typeof subagents.rootOf === 'function' && scope?.session) {
      return subagents.rootOf(scope) === scope
    }
    const agents = getOptionalService(ctx, 'agents')
    if (agents && typeof agents.get === 'function' && scope.id) {
      const live = agents.get(scope.id)
      if (live && live !== scope) return false
    }
    return true
  } catch {
    return false
  }
}

export function isRestrictedPreset(ctx, scope) {
  if (!scope || typeof scope !== 'object') return false
  const agentPresets = getOptionalService(ctx, 'agentPresets') ?? getOptionalService(scope?.ctx, 'agentPresets')
  if (agentPresets) {
    try {
      const composed = typeof agentPresets.composedPreset === 'function' && scope.ctx
        ? agentPresets.composedPreset(scope.ctx)
        : undefined
      if (composed && RESTRICTED_PRESETS.has(String(composed).trim().toLowerCase())) {
        return true
      }
      const forSession = typeof agentPresets.presetForSession === 'function' && scope.session
        ? agentPresets.presetForSession(scope.session)
        : undefined
      if (forSession && RESTRICTED_PRESETS.has(String(forSession).trim().toLowerCase())) {
        return true
      }
    } catch {
      return false
    }
  }
  const presetId = scope?.session?.header?.agentPreset ?? scope?.agentPreset
  if (typeof presetId === 'string' && RESTRICTED_PRESETS.has(presetId.trim().toLowerCase())) {
    return true
  }
  return false
}

export const TEAMWORK_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'action'],
  properties: {
    ok: { type: 'boolean' },
    action: {
      type: 'string',
      enum: ['interview', 'launch', 'approve', 'status', 'control'],
    },
    awaitingApproval: { type: 'boolean' },
    project: {
      type: 'object',
      additionalProperties: true,
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        status: { type: 'string' },
        approved: { type: 'boolean' },
        integrityMode: { type: 'string' },
        executionPath: { type: 'string' },
        projectDir: { type: 'string' },
        milestoneCount: { type: 'integer' },
        completedMilestones: { type: 'integer' },
        error: { type: 'string' },
      },
    },
    projects: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          status: { type: 'string' },
          projectDir: { type: 'string' },
        },
      },
    },
    artifacts: {
      type: 'object',
      additionalProperties: true,
      properties: {
        originalRequestPath: { type: 'string' },
        specPath: { type: 'string' },
        projectPlanPath: { type: 'string' },
      },
    },
    message: { type: 'string' },
  },
}

function summarizeProject(project) {
  if (!project) return undefined
  const milestones = Array.isArray(project.milestones) ? project.milestones : []
  return {
    id: project.id,
    name: project.name,
    status: project.status,
    approved: Boolean(project.approved),
    integrityMode: project.integrityMode,
    executionPath: project.executionPath,
    projectDir: project.projectDir,
    milestoneCount: milestones.length,
    completedMilestones: milestones.filter(m => m.status === 'passed').length,
    ...(project.error ? { error: project.error } : {}),
  }
}

export function createTeamworkToolDefinition(service) {
  return {
    name: 'teamwork',
    host: 'independent',
    description: 'Run Phase 1 scoping interview -> dedicated project folder & approved SPEC.md, or control Phase 2 multi-milestone Teamwork orchestration with 4 independent verification gates (Critic, Challenger, Auditor, Success Auditor).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['interview', 'launch', 'approve', 'status', 'control'],
          description: 'Teamwork lifecycle action.',
        },
        goal: {
          type: 'string',
          description: 'High-level project goal (required for interview/launch).',
        },
        project_id: {
          type: 'string',
          description: 'Target Teamwork project id (for approve/status/control).',
        },
        project_name: {
          type: 'string',
          description: 'Short slug for ~/teamwork_projects/<project_name>.',
        },
        project_dir: {
          type: 'string',
          description: 'Dedicated project directory override.',
        },
        scope_and_purpose: {
          type: 'string',
          description: 'Explicit scope & purpose summary (Phase 1).',
        },
        requirements: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit requirement list (Phase 1).',
        },
        verifications: {
          type: 'array',
          items: { type: 'string' },
          description: 'Objective verification method per requirement.',
        },
        acceptance_criteria: {
          type: 'array',
          items: { type: 'string' },
          description: 'Acceptance criteria defining completion.',
        },
        integrity_mode: {
          type: 'string',
          enum: [...INTEGRITY_MODES],
          description: 'Verification rigor: development (default), demo, or benchmark.',
        },
        execution_path: {
          type: 'string',
          enum: [...EXECUTION_PATHS],
          description: 'Orchestration path: general, iterative, document-review, math-proof, or math-proof-large.',
        },
        control_action: {
          type: 'string',
          enum: ['pause', 'resume', 'stop'],
          description: 'Control action when action="control".',
        },
      },
    },
    // IMPORTANT: omit timeoutMs so dsh-tool-call-timeout-policy never aborts long projects
    output: {
      schema: TEAMWORK_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      presentationMeta: (_args, value) => ({
        title: value?.project?.name ? `Teamwork: ${value.project.name}` : 'Teamwork',
        status: value?.project?.status || (value?.ok ? 'ok' : 'error'),
      }),
    },
    async execute(args, exec = {}) {
      const action = String(args?.action ?? 'status')
      const agent = exec?.agent
      const signal = exec?.signal

      if (action === 'status') {
        if (args?.project_id) {
          const proj = service.getProject(args.project_id)
          if (!proj) {
            return { ok: false, action: 'status', message: `Project "${args.project_id}" not found.` }
          }
          return {
            ok: true,
            action: 'status',
            project: summarizeProject(proj),
            message: `Project ${proj.name} is ${proj.status}.`,
          }
        }
        const list = service.listProjects()
        return {
          ok: true,
          action: 'status',
          ...(list[0] ? { project: summarizeProject(list[0]) } : {}),
          projects: list.map(p => ({ id: p.id, name: p.name, status: p.status, projectDir: p.projectDir })),
          message: list.length === 0 ? 'No Teamwork projects recorded yet.' : `${list.length} Teamwork project(s).`,
        }
      }

      if (action === 'approve') {
        const res = await service.approveProject(args?.project_id ?? null, {
          launch: true,
          agent,
          signal,
          waitForCompletion: true,
        })
        return {
          ok: res.project?.status !== 'failed',
          action: 'approve',
          awaitingApproval: false,
          project: summarizeProject(res.project),
          message: `Project ${res.project?.name} ${res.project?.status}.`,
        }
      }

      if (action === 'control') {
        const ctrl = args?.control_action || 'pause'
        const res = await service.controlProject(args?.project_id ?? null, ctrl, { agent, signal })
        return {
          ok: true,
          action: 'control',
          project: summarizeProject(res.project),
          message: `Applied "${ctrl}" to ${res.project?.name}.`,
        }
      }

      // 'interview' or 'launch'
      const goal = String(args?.goal ?? '').trim()
      if (!goal) {
        return { ok: false, action, message: `action="${action}" requires a non-empty goal.` }
      }
      const res = await service.startTeamwork({
        goal,
        projectId: args?.project_id,
        projectName: args?.project_name,
        projectDir: args?.project_dir,
        scopeAndPurpose: args?.scope_and_purpose,
        requirements: args?.requirements,
        verifications: args?.verifications,
        acceptanceCriteria: args?.acceptance_criteria,
        integrityMode: args?.integrity_mode,
        executionPath: args?.execution_path,
        // Never allow model-authored tool calls to bypass Phase 1 human approval
        programmaticApproved: false,
        launchPhase2: action !== 'interview',
        waitForCompletion: true,
      }, { agent, signal })

      return {
        ok: res.project?.status !== 'failed',
        action,
        awaitingApproval: Boolean(res.awaitingApproval),
        project: summarizeProject(res.project),
        ...(res.artifacts ? { artifacts: res.artifacts } : {}),
        message: res.awaitingApproval
          ? `Phase 1 specs written to ${res.project?.projectDir}/.teamwork/. Approve via /teamwork approve or teamwork({ action: "approve", project_id: "${res.project?.id}" }).`
          : `Project ${res.project?.name} ${res.project?.status}.`,
      }
    },
  }
}

export function registerTeamworkTool(ctx, service) {
  const tools = getOptionalService(ctx, 'tools')
  if (!tools) return () => {}

  const definition = createTeamworkToolDefinition(service)

  // Prefer scoped `tools.include` so only root, non-restricted agents see `teamwork`.
  if (typeof tools.include === 'function') {
    const scopedSource = {
      get(name, scope) {
        if (name !== definition.name) return undefined
        if (scope !== undefined && (!isRootAgent(ctx, scope) || isRestrictedPreset(ctx, scope))) {
          return undefined
        }
        return definition
      },
      getAll(scope) {
        if (scope !== undefined && (!isRootAgent(ctx, scope) || isRestrictedPreset(ctx, scope))) {
          return []
        }
        return [definition]
      },
    }
    return tools.include(scopedSource)
  }

  if (typeof tools.register === 'function') {
    return tools.register(definition)
  }

  return () => {}
}
