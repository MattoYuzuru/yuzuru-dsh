import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyRoleToolIsolation } from '../core/shared/isolate-tools.js'
import { InMemoryTeamworkRepository } from '../core/storage/repository.js'
import { TeamworkService } from '../core/service/teamwork-service.js'
import { buildGitSafeArgs, buildGitSafeEnv, validateDisjointWorkerOwnership } from '../core/service/execution-engine.js'

test('Phase 2 runs fresh-context Orchestrator handoffs across milestones, 4 independent gates without worker transcripts, and bounded repair loop', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tw-orch-'))
  try {
    const repo = new InMemoryTeamworkRepository()
    const observedCalls = []
    let criticAttemptsOnM1 = 0

    const service = new TeamworkService({}, repo, {
      runner: async ({ role, milestone, gateName, prompt, scratchDir }) => {
        observedCalls.push({ role, milestoneId: milestone?.id ?? null, gateName, prompt, scratchDir })
        if (role === 'orchestrator') {
          return {
            sessionId: `orch-${milestone?.id || 'plan'}-${observedCalls.length}`,
            structured: { ready: true },
          }
        }
        if (role === 'explorer') {
          return { structured: { notes: 'inspected cleanly' } }
        }
        if (role === 'worker') {
          return {
            sessionId: `worker-${milestone.id}-${observedCalls.length}`,
            structured: {
              summary: `WORKER_SECRET_TRANSCRIPT_TOKEN_XYZ finished ${milestone.id}`,
              touchedFiles: [`src/${milestone.id}.js`],
              checks: [{ command: 'npm test', exitCode: 0, stdout: '2 tests passed' }],
            },
          }
        }
        if (gateName === 'critic' && milestone?.id === 'M1') {
          criticAttemptsOnM1 += 1
          if (criticAttemptsOnM1 === 1) {
            return {
              structured: {
                verdict: 'fail',
                summary: 'Missing null guard in src/M1.js',
                findings: [{ severity: 'major', file: 'src/M1.js', message: 'Handle null input' }],
              },
            }
          }
        }
        if (['critic', 'challenger', 'auditor', 'success_auditor'].includes(role)) {
          return {
            sessionId: `gate-${role}-${observedCalls.length}`,
            structured: { verdict: 'pass', summary: `${role} passed`, findings: [] },
          }
        }
        return { structured: {} }
      },
    })

    const res = await service.startTeamwork({
      goal: 'Build 2-milestone service',
      projectDir: tmp,
      integrityMode: 'development',
      programmaticApproved: true,
      maxRepairIterations: 2,
      milestones: [
        {
          id: 'M1',
          title: 'Module A & B',
          objective: 'Build A and B',
          verificationChecks: ['npm test'],
          workers: [
            { id: 'w-a', ownedPaths: ['src/a'] },
            { id: 'w-b', ownedPaths: ['src/b'] },
          ],
        },
        {
          id: 'M2',
          title: 'Integration',
          objective: 'Wire A and B',
          verificationChecks: ['npm test'],
          workers: [
            { id: 'w-int', ownedPaths: ['src/int'] },
          ],
        },
      ],
    })

    assert.equal(res.project.status, 'completed')
    assert.equal(res.project.milestones[0].repairCount, 1)
    assert.equal(res.project.milestones[1].repairCount, 0)
    assert.equal(res.project.handoffHistory.length, 2)
    assert.notEqual(
      res.project.handoffHistory[0].orchestratorSessionId,
      res.project.handoffHistory[1].orchestratorSessionId,
    )
    assert.ok(existsSync(join(tmp, '.teamwork', 'HANDOFF_M1.md')))
    assert.ok(existsSync(join(tmp, '.teamwork', 'GATE_RESULT_M1.json')))
    assert.ok(existsSync(join(tmp, '.teamwork', 'FINAL_REPORT.md')))

    // Verify independent gates NEVER receive worker transcripts
    const gatePrompts = observedCalls.filter(c => ['critic', 'challenger', 'auditor', 'success_auditor'].includes(c.role))
    assert.ok(gatePrompts.length >= 7) // 2x3 for M1? (3 initial + 3 after repair) + 3 for M2 + 1 success_auditor
    for (const gp of gatePrompts) {
      assert.equal(gp.prompt.includes('WORKER_SECRET_TRANSCRIPT_TOKEN_XYZ'), false)
    }

    // Scratch dirs cleaned upon completion
    assert.equal(existsSync(join(tmp, '.teamwork', 'scratch')), false)

    await service.dispose()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('applyRoleToolIsolation blocks team_task_*, send_message, CUA, and out-of-ownership writes', () => {
  const guards = []
  let restrictedAllow = null
  const mockAgentCtx = {
    tools: {
      names: () => ({
        restrictable: new Set([
          'read_file', 'write_file', 'edit_file', 'bash',
          'team_task_create', 'send_message', 'wait_agent', 'swarm', 'teamwork', 'run_code',
        ]),
      }),
      restrict: ({ allow }) => { restrictedAllow = allow },
      guard: (fn) => {
        guards.push(fn)
        return () => {}
      },
    },
  }

  const dispose = applyRoleToolIsolation({}, mockAgentCtx, {}, {
    role: 'worker',
    projectDir: '/tmp/proj',
    scratchDir: '/tmp/proj/.teamwork/scratch/w1',
    ownedPaths: ['src/auth'],
  })

  assert.ok(restrictedAllow.includes('write_file'))
  assert.equal(restrictedAllow.includes('team_task_create'), false)
  assert.equal(restrictedAllow.includes('send_message'), false)
  assert.equal(restrictedAllow.includes('swarm'), false)
  assert.equal(restrictedAllow.includes('teamwork'), false)
  assert.equal(restrictedAllow.includes('run_code'), false)

  const checkGuard = (exec) => guards.map(g => g(exec)).find(Boolean)
  assert.equal(checkGuard({ name: 'cua_run_code' })?.info?.code, 'TEAMWORK_CUA_BLOCKED')
  assert.equal(checkGuard({ name: 'team_task_update' })?.info?.code, 'TEAMWORK_TOOL_FORBIDDEN')
  assert.equal(checkGuard({ name: 'wait_agent' })?.info?.code, 'TEAMWORK_TOOL_FORBIDDEN')
  assert.equal(
    checkGuard({ name: 'write_file', arguments: { Path: '/tmp/proj/src/billing/x.js' } })?.info?.code,
    'TEAMWORK_OWNERSHIP_VIOLATION',
  )
  assert.equal(
    checkGuard({ name: 'write_file', arguments: { Path: '/tmp/proj/src/auth/login.js' } }),
    undefined,
  )
  dispose()

  const overlap = validateDisjointWorkerOwnership([
    { id: 'w1', ownedPaths: ['src/api'] },
    { id: 'w2', ownedPaths: ['src/api/routes'] },
  ])
  assert.equal(overlap.ok, false)
})

test('stopProject aborts running workers and cleans up ephemeral git worktrees & child handles', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'tw-wt-'))
  try {
    execFileSync('git', buildGitSafeArgs(['init']), { cwd: repoDir, env: buildGitSafeEnv() })
    execFileSync('git', buildGitSafeArgs(['config', 'user.email', 'test@example.com']), { cwd: repoDir, env: buildGitSafeEnv() })
    execFileSync('git', buildGitSafeArgs(['config', 'user.name', 'Test']), { cwd: repoDir, env: buildGitSafeEnv() })
    writeFileSync(join(repoDir, 'README.md'), 'init\n', 'utf8')
    execFileSync('git', buildGitSafeArgs(['add', 'README.md']), { cwd: repoDir, env: buildGitSafeEnv() })
    execFileSync('git', buildGitSafeArgs(['commit', '-m', 'init']), { cwd: repoDir, env: buildGitSafeEnv() })

    const repo = new InMemoryTeamworkRepository()
    let workerStartedResolve
    const workerStarted = new Promise(r => { workerStartedResolve = r })

    const service = new TeamworkService({}, repo, {
      runner: async ({ role, milestone, signal }) => {
        if (role === 'orchestrator' || role === 'explorer') return { structured: { ready: true } }
        if (role === 'worker' && milestone?.id === 'M1') {
          workerStartedResolve()
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
          })
        }
        return { structured: {} }
      },
    })

    const launched = await service.startTeamwork({
      goal: 'Parallel worktree test',
      projectDir: repoDir,
      programmaticApproved: true,
      waitForCompletion: false,
      milestones: [{
        id: 'M1',
        title: 'Parallel slices',
        objective: 'Work in parallel',
        workers: [
          { id: 'w1', ownedPaths: ['a'] },
          { id: 'w2', ownedPaths: ['b'] },
        ],
      }],
    })

    await workerStarted
    // Give git worktree creation a moment to register
    await new Promise(r => setTimeout(r, 150))

    const stopped = await service.controlProject(launched.project.id, 'stop')
    assert.equal(stopped.project.status, 'stopped')

    // Confirm no lingering teamwork worktrees remain
    const wtList = execFileSync('git', buildGitSafeArgs(['worktree', 'list', '--porcelain']), {
      cwd: repoDir,
      env: buildGitSafeEnv(),
      encoding: 'utf8',
    })
    assert.equal(wtList.includes('teamwork/'), false)

    await service.dispose()
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
  }
})
