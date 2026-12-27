/**
 * Human-facing `/teamwork` slash command registered on `ctx.commands`.
 */

import { getOptionalService } from '../shared/cordis-utils.js'

const HELP_TEXT = [
  'Teamwork commands (/teamwork):',
  '  /teamwork <goal>         — run Phase 1 scoping interview & create project artifacts',
  '  /teamwork status [id]    — inspect active or all Teamwork projects & gate verdicts',
  '  /teamwork approve [id]   — approve Phase 1 SPEC.md / PROJECT_PLAN.md and launch Phase 2',
  '  /teamwork resume [id]    — resume a paused or interrupted project',
  '  /teamwork stop [id]      — stop execution and clean up child agents/worktrees',
].join('\n')

function formatProjectStatus(project) {
  if (!project) return 'No Teamwork projects found. Run `/teamwork <goal>` to start one.'
  const lines = [
    `Teamwork — ${project.name} (${project.id})`,
    `Status: ${project.status} | Approved: ${project.approved ? 'yes' : 'no'} | Integrity: ${project.integrityMode} | Path: ${project.executionPath}`,
    `Directory: ${project.projectDir}`,
  ]
  const milestones = Array.isArray(project.milestones) ? project.milestones : []
  if (milestones.length > 0) {
    lines.push('Milestones:')
    for (const ms of milestones) {
      const gates = Object.entries(ms.gates ?? {})
        .map(([g, v]) => `${g}:${v?.status ?? 'pending'}`)
        .join(', ')
      lines.push(`- ${ms.id} [${ms.status}] ${ms.title}${gates ? ` (${gates})` : ''}${ms.repairCount ? ` [repairs: ${ms.repairCount}]` : ''}`)
    }
  }
  if (project.successGate) {
    lines.push(`Success Auditor: ${project.successGate.status} — ${project.successGate.summary || ''}`)
  }
  if (project.error) {
    lines.push(`Error: ${project.error}`)
  }
  return lines.join('\n')
}

export async function executeTeamworkCommand(service, invocation = {}) {
  const raw = String(invocation.rawInput ?? '').trim()
  if (!raw || raw.toLowerCase() === 'help' || raw === '?') {
    return { kind: 'success', text: raw ? HELP_TEXT : formatProjectStatus(service.getProject()) }
  }

  const [head, ...restTokens] = raw.split(/\s+/)
  const sub = head.toLowerCase()
  const rest = restTokens.join(' ').trim()

  if (sub === 'status') {
    if (rest) {
      return { kind: 'success', text: formatProjectStatus(service.getProject(rest)) }
    }
    const all = service.listProjects()
    if (all.length <= 1) {
      return { kind: 'success', text: formatProjectStatus(all[0] ?? null) }
    }
    return {
      kind: 'success',
      text: [
        `Teamwork Projects (${all.length}):`,
        ...all.map(p => `- ${p.id} | ${p.name} | ${p.status} | ${p.integrityMode} | ${p.projectDir}`),
      ].join('\n'),
    }
  }

  if (sub === 'approve') {
    const res = await service.approveProject(rest || null, {
      launch: true,
      agent: invocation.agent,
      signal: invocation.signal,
      waitForCompletion: false,
    })
    return {
      kind: 'success',
      text: `Approved ${res.project.name} (${res.project.id}). Phase 2 launched.\n${formatProjectStatus(res.project)}`,
    }
  }

  if (sub === 'resume') {
    const res = await service.controlProject(rest || null, 'resume', {
      agent: invocation.agent,
      signal: invocation.signal,
      waitForCompletion: false,
    })
    return {
      kind: 'success',
      text: `Resumed ${res.project.name} (${res.project.id}).`,
    }
  }

  if (sub === 'stop' || sub === 'cancel') {
    const res = await service.controlProject(rest || null, 'stop', {
      agent: invocation.agent,
      signal: invocation.signal,
    })
    return {
      kind: 'success',
      text: `Stopped ${res.project.name} (${res.project.id}) and cleaned up child resources.`,
    }
  }

  // Otherwise `/teamwork <goal>`
  const res = await service.startTeamwork({
    goal: raw,
    waitForCompletion: false,
  }, {
    agent: invocation.agent,
    signal: invocation.signal,
  })
  if (res.awaitingApproval) {
    return {
      kind: 'success',
      text: [
        `Phase 1 Scoping complete for "${res.project.name}" (${res.project.id}).`,
        `Artifacts written to: ${res.project.projectDir}/.teamwork/`,
        `Run \`/teamwork approve ${res.project.id}\` or click Approve in the Teamwork Inspector to launch Phase 2.`,
      ].join('\n'),
    }
  }
  return {
    kind: 'success',
    text: `Teamwork "${res.project.name}" (${res.project.id}) started.\n${formatProjectStatus(res.project)}`,
  }
}

export function registerSlashCommands(ctx, service) {
  const commands = getOptionalService(ctx, 'commands')
  if (!commands || typeof commands.register !== 'function') return () => {}

  try {
    return commands.register({
      definitionId: '@local/dsh-teamwork:teamwork',
      name: 'teamwork',
      description: 'Start or control a 2-phase Teamwork project (scoping interview + 4 adversarial gates)',
      input: { hint: '[<goal> | status | approve | resume | stop | help]' },
      async handler(invocation) {
        try {
          return await executeTeamworkCommand(service, invocation)
        } catch (error) {
          return { kind: 'error', text: error?.message || String(error) }
        }
      },
    })
  } catch {
    return () => {}
  }
}
