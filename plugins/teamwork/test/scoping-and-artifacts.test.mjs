import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveProjectDir } from '../core/domain/types.js'
import { readScopingArtifacts } from '../core/domain/artifacts.js'
import { InMemoryTeamworkRepository } from '../core/storage/repository.js'
import { TeamworkService } from '../core/service/teamwork-service.js'

function makeTempDir(prefix = 'tw-scoping-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('resolveProjectDir defaults under os.homedir()/teamwork_projects without hardcoded user paths', () => {
  const dir = resolveProjectDir({ projectName: 'Alpha Service', goal: 'Build service' })
  assert.equal(dir, join(homedir(), 'teamwork_projects', 'alpha-service'))
})

test('Phase 1 interactive interview via ctx.userQuestions locks down 7 specs and holds until explicit approval', async () => {
  const tmp = makeTempDir()
  const projectDir = join(tmp, 'my-proj')
  try {
    const askedCalls = []
    const ctx = {
      get(name) {
        if (name === 'userQuestions') {
          return {
            async ask(req) {
              askedCalls.push(req)
              if (askedCalls.length === 1) {
                return {
                  answers: [
                    { id: 'scope', selected: ['Use goal as stated'] },
                    { id: 'requirements', selected: [], custom: '1. Build API\n2. Add tests' },
                    { id: 'verifications', selected: [], custom: 'npm test passes with real assertions' },
                    { id: 'acceptance', selected: [], custom: 'All 4 gates pass' },
                    { id: 'integrity_mode', selected: ['development (Recommended)'] },
                    { id: 'execution_path', selected: ['iterative'] },
                    { id: 'project_dir', selected: [], custom: projectDir },
                  ],
                }
              }
              // Second call is Phase 1 Plan Approval — user declines to launch immediately
              return {
                answers: [{ id: 'approve_teamwork_plan', selected: ['Hold for manual edits'] }],
              }
            },
          }
        }
        return undefined
      },
    }

    const repo = new InMemoryTeamworkRepository()
    let phase2Called = false
    const service = new TeamworkService(ctx, repo, {
      runner: async () => {
        phase2Called = true
        return { text: '{}' }
      },
    })

    const res = await service.startTeamwork({
      goal: 'Build multi-service billing engine',
      projectName: 'billing-engine',
    })

    assert.equal(askedCalls.length, 2)
    assert.equal(askedCalls[1].questions[0].intent.kind, 'plan-review')
    assert.equal(res.awaitingApproval, true)
    assert.equal(res.project.status, 'awaiting_approval')
    assert.equal(res.project.approved, false)
    assert.equal(res.project.integrityMode, 'development')
    assert.equal(res.project.executionPath, 'iterative')
    assert.equal(res.project.projectDir, projectDir)
    assert.equal(phase2Called, false)

    const artifacts = readScopingArtifacts(projectDir)
    assert.ok(artifacts.originalRequest.includes('Build multi-service billing engine'))
    assert.ok(artifacts.spec.includes('1. Build API'))
    assert.ok(artifacts.spec.includes('npm test passes with real assertions'))
    assert.ok(artifacts.spec.includes('`iterative`'))
    assert.ok(existsSync(join(projectDir, '.teamwork', 'PROJECT_PLAN.md')))
    assert.ok(existsSync(join(projectDir, '.teamwork', 'STATE.json')))

    await service.dispose()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Phase 1 degrades gracefully on NO_PROVIDER and proceeds to Phase 2 only after approveProject', async () => {
  const tmp = makeTempDir()
  const projectDir = join(tmp, 'headless-proj')
  try {
    const ctx = {
      get(name) {
        if (name === 'userQuestions') {
          return {
            async ask() {
              const err = new Error('no user-questions answerer accepted the request')
              err.code = 'NO_PROVIDER'
              throw err
            },
          }
        }
        return undefined
      },
    }

    const repo = new InMemoryTeamworkRepository()
    const runnerCalls = []
    const service = new TeamworkService(ctx, repo, {
      runner: async ({ role, gateName }) => {
        runnerCalls.push({ role, gateName })
        if (role === 'orchestrator' && !gateName) {
          return {
            structured: {
              milestones: [{
                id: 'M1',
                title: 'Core build',
                objective: 'Build module',
                verificationChecks: ['node -v'],
                workers: [{ id: 'w1', ownedPaths: ['src'] }],
              }],
            },
          }
        }
        if (role === 'worker') {
          return {
            structured: {
              summary: 'Implemented module',
              touchedFiles: ['src/index.js'],
              checks: [{ command: 'node --test', exitCode: 0, stdout: 'pass 1\nfail 0' }],
            },
          }
        }
        if (['critic', 'challenger', 'auditor', 'success_auditor'].includes(role)) {
          return { structured: { verdict: 'pass', summary: `${role} ok`, findings: [] } }
        }
        return { structured: { ok: true } }
      },
    })

    const initial = await service.startTeamwork({
      goal: 'Headless automation CLI',
      projectDir,
    })
    assert.equal(initial.awaitingApproval, true)
    assert.equal(initial.project.status, 'awaiting_approval')
    assert.equal(runnerCalls.length, 0)

    const approved = await service.approveProject(initial.project.id, { waitForCompletion: true })
    assert.equal(approved.project.status, 'completed')
    assert.equal(approved.project.approved, true)
    assert.ok(runnerCalls.some(c => c.role === 'success_auditor'))
    assert.ok(readScopingArtifacts(projectDir).finalReport.includes('completed'))

    await service.dispose()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
