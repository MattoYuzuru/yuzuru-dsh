/**
 * Durable Disk Artifacts under `<projectDir>/.teamwork/` for `@local/dsh-teamwork`.
 *
 * Writes and reads:
 * - `ORIGINAL_REQUEST.md`
 * - `SPEC.md`
 * - `PROJECT_PLAN.md`
 * - `PEERS.md`
 * - `STATE.json`
 * - `HANDOFF_M<n>.md` (fresh-context orchestrator successor handoff)
 * - `GATE_RESULT_M<n>.json` (independent gate verdicts)
 * - `FINAL_REPORT.md`
 * - Per-agent scratch directories under `<projectDir>/.teamwork/scratch/<agentId>/`
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export function teamworkDirOf(projectDir) {
  return join(resolve(projectDir), '.teamwork')
}

export function scratchRootOf(projectDir) {
  return join(teamworkDirOf(projectDir), 'scratch')
}

export function ensureProjectScaffold(projectDir) {
  const root = resolve(projectDir)
  const twDir = teamworkDirOf(root)
  const scratchDir = scratchRootOf(root)
  mkdirSync(root, { recursive: true })
  mkdirSync(twDir, { recursive: true })
  mkdirSync(scratchDir, { recursive: true })
  return { projectDir: root, teamworkDir: twDir, scratchRoot: scratchDir }
}

export function allocateAgentScratchDir(projectDir, agentId) {
  const safeId = String(agentId ?? 'agent').replace(/[^a-zA-Z0-9._-]+/g, '-')
  const dir = join(scratchRootOf(projectDir), safeId)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function cleanupScratchDirs(projectDir) {
  const dir = scratchRootOf(projectDir)
  if (!existsSync(dir)) return
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup
  }
}

export function formatOriginalRequestMd(project) {
  const lines = [
    `# Original Request — ${project.name}`,
    '',
    `- **Project ID:** \`${project.id}\``,
    `- **Project Directory:** \`${project.projectDir}\``,
    `- **Created At:** ${project.createdAt}`,
    `- **Integrity Mode:** \`${project.integrityMode}\``,
    `- **Execution Path:** \`${project.executionPath}\``,
    '',
    '## User Goal',
    '',
    project.goal || '(none provided)',
    '',
    '## Scope & Purpose',
    '',
    project.scoping?.scopeAndPurpose || project.goal || '(unspecified)',
    '',
  ]
  return `${lines.join('\n')}\n`
}

export function formatSpecMd(project) {
  const reqs = project.scoping?.requirements ?? []
  const verifications = project.scoping?.verifications ?? []
  const criteria = project.scoping?.acceptanceCriteria ?? []

  const integrityDesc = project.integrityMode === 'development'
    ? 'Strict production engineering: zero fake mocks/stubs pretending to pass, zero skipped tests without explicit justification, zero swallowed exit codes, real command outputs required.'
    : project.integrityMode === 'demo'
      ? 'Interactive demo: clearly labelled demo data/fixtures permitted; build and smoke paths must execute cleanly with zero broken UX.'
      : 'Benchmark rigor: pinned baselines, reproducible runs, statistical variance reporting, zero test-leakage or cherry-picking.'

  const lines = [
    `# Specification — ${project.name}`,
    '',
    '> Specify **what**, not how. Approved specification governs all implementation and verification gates.',
    '',
    '## 1. Scope & Purpose',
    project.scoping?.scopeAndPurpose || project.goal,
    '',
    '## 2. Requirements',
    ...(reqs.length > 0 ? reqs.map((r, i) => `${i + 1}. ${r}`) : ['1. Deliver the requested goal cleanly and completely.']),
    '',
    '## 3. Objective Verification per Requirement',
    ...(verifications.length > 0
      ? verifications.map((v, i) => `${i + 1}. ${v}`)
      : ['1. Automated unit & integration tests pass with real command output.']),
    '',
    '## 4. Acceptance Criteria',
    ...(criteria.length > 0
      ? criteria.map((c, i) => `${i + 1}. ${c}`)
      : ['1. All verification checks exit 0 and satisfy Critic, Challenger, Auditor, and Success Auditor gates.']),
    '',
    '## 5. Integrity Mode',
    `- **Mode:** \`${project.integrityMode}\``,
    `- **Policy:** ${integrityDesc}`,
    '',
    '## 6. Execution Path',
    `- **Path:** \`${project.executionPath}\``,
    '',
    '## 7. Dedicated Project Directory',
    `- **Directory:** \`${project.projectDir}\``,
    '',
  ]
  return `${lines.join('\n')}\n`
}

export function formatProjectPlanMd(project) {
  const milestones = Array.isArray(project.milestones) ? project.milestones : []
  const lines = [
    `# Project Plan — ${project.name}`,
    '',
    `- **Execution Path:** \`${project.executionPath}\``,
    `- **Integrity Mode:** \`${project.integrityMode}\``,
    `- **Max Repair Iterations / Milestone:** ${project.maxRepairIterations}`,
    '',
    '## Milestones',
    '',
  ]
  if (milestones.length === 0) {
    lines.push('- Milestones will be decomposed by Project Orchestrator upon Phase 2 launch.')
  } else {
    for (const ms of milestones) {
      lines.push(`### ${ms.id}: ${ms.title} [${ms.status}]`)
      if (ms.objective) lines.push(`- **Objective:** ${ms.objective}`)
      if (Array.isArray(ms.verificationChecks) && ms.verificationChecks.length > 0) {
        lines.push(`- **Checks:** ${ms.verificationChecks.join('; ')}`)
      }
      if (Array.isArray(ms.workers) && ms.workers.length > 0) {
        lines.push('- **Workers & Disjoint Ownership:**')
        for (const w of ms.workers) {
          lines.push(`  - \`${w.id}\` (${w.role || 'worker'}): \`${(w.ownedPaths ?? []).join(', ') || '.'}\``)
        }
      }
      lines.push('')
    }
  }
  return `${lines.join('\n')}\n`
}

export function formatPeersMd(project, milestone) {
  const lines = [
    `# Active Peers — ${project.name} / ${milestone.id}`,
    '',
    '| Worker ID | Role | Owned Paths | Scratch Dir | Status |',
    '|---|---|---|---|---|',
  ]
  for (const w of milestone.workers ?? []) {
    lines.push(`| ${w.id} | ${w.role || 'worker'} | \`${(w.ownedPaths ?? []).join(', ') || '.'}\` | \`${w.scratchDir || ''}\` | ${w.status || 'pending'} |`)
  }
  return `${lines.join('\n')}\n`
}

export function formatHandoffMd(project, milestone, nextMilestone) {
  const lines = [
    `# Milestone Handoff: ${milestone.id} -> ${nextMilestone ? nextMilestone.id : 'COMPLETION'}`,
    '',
    `- **Completed At:** ${new Date().toISOString()}`,
    `- **Completed Milestone:** ${milestone.id} — ${milestone.title}`,
    `- **Status:** ${milestone.status}`,
    `- **Repair Iterations Used:** ${milestone.repairCount ?? 0}`,
    '',
    '## Summary',
    milestone.summary || '(completed)',
    '',
    '## Modified Files',
    ...((milestone.touchedFiles?.length ? milestone.touchedFiles : ['(none recorded)']).map(f => `- \`${f}\``)),
    '',
    '## Gate Verdicts',
    ...Object.entries(milestone.gates ?? {}).map(([gateName, gate]) => `- **${gateName}**: ${gate?.status || 'pending'} — ${gate?.summary || ''}`),
    '',
    '## Next Milestone Context (Clean-Context Successor)',
    nextMilestone
      ? `- Proceed with **${nextMilestone.id}: ${nextMilestone.title}**.\n- Objective: ${nextMilestone.objective}`
      : '- All milestones finished. Sentinel should invoke Success Auditor.',
    '',
  ]
  return `${lines.join('\n')}\n`
}

export function formatFinalReportMd(project) {
  const lines = [
    `# Final Report — ${project.name}`,
    '',
    `- **Status:** \`${project.status}\``,
    `- **Integrity Mode:** \`${project.integrityMode}\``,
    `- **Execution Path:** \`${project.executionPath}\``,
    `- **Project Directory:** \`${project.projectDir}\``,
    `- **Completed At:** ${project.completedAt || new Date().toISOString()}`,
    '',
    '## Milestones',
    ...(project.milestones ?? []).map(ms => `- **${ms.id}** (${ms.status}): ${ms.title} — ${ms.summary || ''}`),
    '',
    '## Success Auditor Verdict',
    `- **Status:** ${project.successGate?.status || 'pending'}`,
    `- **Summary:** ${project.successGate?.summary || ''}`,
    '',
  ]
  return `${lines.join('\n')}\n`
}

export function writeScopingArtifacts(project) {
  const { teamworkDir } = ensureProjectScaffold(project.projectDir)
  writeFileSync(join(teamworkDir, 'ORIGINAL_REQUEST.md'), formatOriginalRequestMd(project), 'utf8')
  writeFileSync(join(teamworkDir, 'SPEC.md'), formatSpecMd(project), 'utf8')
  writeFileSync(join(teamworkDir, 'PROJECT_PLAN.md'), formatProjectPlanMd(project), 'utf8')
  writeProjectStateArtifact(project)
  return {
    originalRequestPath: join(teamworkDir, 'ORIGINAL_REQUEST.md'),
    specPath: join(teamworkDir, 'SPEC.md'),
    projectPlanPath: join(teamworkDir, 'PROJECT_PLAN.md'),
  }
}

export function writeProjectPlanMd(project) {
  const { teamworkDir } = ensureProjectScaffold(project.projectDir)
  const filePath = join(teamworkDir, 'PROJECT_PLAN.md')
  writeFileSync(filePath, formatProjectPlanMd(project), 'utf8')
  return filePath
}

export function writeProjectStateArtifact(project) {
  const { teamworkDir } = ensureProjectScaffold(project.projectDir)
  const statePath = join(teamworkDir, 'STATE.json')
  writeFileSync(statePath, `${JSON.stringify(project, null, 2)}\n`, 'utf8')
  return statePath
}

export function writePeersArtifact(project, milestone) {
  const { teamworkDir } = ensureProjectScaffold(project.projectDir)
  const filePath = join(teamworkDir, 'PEERS.md')
  writeFileSync(filePath, formatPeersMd(project, milestone), 'utf8')
  return filePath
}

export function writeHandoffArtifact(project, milestone, nextMilestone = null) {
  const { teamworkDir } = ensureProjectScaffold(project.projectDir)
  const filePath = join(teamworkDir, `HANDOFF_${milestone.id}.md`)
  writeFileSync(filePath, formatHandoffMd(project, milestone, nextMilestone), 'utf8')
  return filePath
}

export function writeGateResultArtifact(project, milestoneId, gateResults) {
  const { teamworkDir } = ensureProjectScaffold(project.projectDir)
  const filePath = join(teamworkDir, `GATE_RESULT_${milestoneId}.json`)
  writeFileSync(filePath, `${JSON.stringify(gateResults, null, 2)}\n`, 'utf8')
  return filePath
}

export function writeFinalReportArtifact(project) {
  const { teamworkDir } = ensureProjectScaffold(project.projectDir)
  const filePath = join(teamworkDir, 'FINAL_REPORT.md')
  writeFileSync(filePath, formatFinalReportMd(project), 'utf8')
  return filePath
}

export function readScopingArtifacts(projectDir) {
  const twDir = teamworkDirOf(projectDir)
  const readOpt = (name) => {
    const p = join(twDir, name)
    return existsSync(p) ? readFileSync(p, 'utf8') : null
  }
  return {
    originalRequest: readOpt('ORIGINAL_REQUEST.md'),
    spec: readOpt('SPEC.md'),
    projectPlan: readOpt('PROJECT_PLAN.md'),
    finalReport: readOpt('FINAL_REPORT.md'),
  }
}
