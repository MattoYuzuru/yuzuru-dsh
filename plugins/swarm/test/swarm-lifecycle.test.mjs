import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { InMemorySwarmRepository } from '../core/storage/repository.js'
import { SwarmService } from '../core/service/swarm-service.js'
import { SwarmToolAccessRegistry, createSwarmTools } from '../core/agent/tools.js'

const execFileAsync = promisify(execFile)

function createMockAgentsDriver() {
  const createdCalls = []
  const resumedCalls = []
  const disposedCalls = []
  const liveAgents = new Map()
  const persistedSessions = new Map()

  const makeHandle = (sessionId, agentOptions, setup) => {
    const restrictions = []
    const guards = []
    const promptContexts = []
    let currentModel = {
      provider: agentOptions?.provider ?? 'openai',
      model: agentOptions?.model ?? 'gpt-6.3-astra',
      ...(agentOptions?.reasoningEffort ? { reasoningEffort: agentOptions.reasoningEffort } : {}),
    }
    let idleResolver = null
    let status = 'idle'
    const inbox = []

    const agent = {
      id: sessionId,
      session: { id: sessionId, header: { id: sessionId, origin: 'subagent' } },
      get status() { return status },
      model: {
        current: () => ({ ...currentModel }),
        select: sel => { currentModel = { ...sel } },
      },
      followup(msg) {
        inbox.push(msg)
        status = 'running'
        // Auto-settle next microtask/tick unless kept running explicitly
        queueMicrotask(() => {
          status = 'idle'
          idleResolver?.()
          idleResolver = null
        })
      },
      send(msg) { this.followup(msg) },
      whenIdle() {
        if (status === 'idle') return Promise.resolve()
        return new Promise(resolve => { idleResolver = resolve })
      },
      cancel() {
        status = 'idle'
        idleResolver?.()
        idleResolver = null
      },
    }

    const agentCtx = {
      tools: {
        restrict: r => restrictions.push(r),
        guard: g => guards.push(g),
      },
      systemPrompt: {
        context: c => promptContexts.push(c),
        getContextOrder: () => 100,
      },
    }

    return {
      agent,
      agentCtx,
      restrictions,
      guards,
      promptContexts,
      inbox,
      setupPromise: Promise.resolve(setup?.(agentCtx, agent)),
      dispose: async () => {
        disposedCalls.push(sessionId)
        liveAgents.delete(sessionId)
      },
    }
  }

  return {
    createdCalls,
    resumedCalls,
    disposedCalls,
    liveAgents,
    persistedSessions,
    get: id => liveAgents.get(id)?.agent,
    async create({ sessionId, agentOptions, setup }) {
      const h = makeHandle(sessionId, agentOptions, setup)
      await h.setupPromise
      createdCalls.push(sessionId)
      persistedSessions.set(sessionId, { history: h.inbox, model: h.agent.model.current() })
      liveAgents.set(sessionId, h)
      return { agent: h.agent, dispose: h.dispose }
    },
    async resume({ resumeSessionId, agentOptions, setup }) {
      const h = makeHandle(resumeSessionId, agentOptions, setup)
      await h.setupPromise
      resumedCalls.push(resumeSessionId)
      liveAgents.set(resumeSessionId, h)
      return { agent: h.agent, dispose: h.dispose }
    },
  }
}

test('worker lifecycle uses ctx.agents (not subagents), restricts tools, parks at 0 tokens, and resumes on @mention', async () => {
  const driver = createMockAgentsDriver()
  let subagentUsed = false
  const ctx = {
    get(name) {
      if (name === 'agents') return driver
      if (name === 'subagents') {
        return {
          spawn() {
            subagentUsed = true
            throw new Error('Must NOT call ctx.subagents')
          },
        }
      }
      return undefined
    },
  }

  const toolRegistry = new SwarmToolAccessRegistry()
  const repo = new InMemorySwarmRepository({ initialSettings: { monitorEnabled: false, autoDisposeWaiting: true } })
  const service = new SwarmService(ctx, repo, { toolRegistry, agentDriver: driver })
  for (const def of createSwarmTools(service)) toolRegistry.registerDefinition(def)

  const swarm = await service.createSwarm({ rootSessionId: 'root-session', title: 'Lifecycle Test', monitorEnabled: false })
  await service.addMembers({
    swarmId: swarm.id,
    name: 'worker-1',
    brief: 'Initial job',
    model: 'openai/gpt-6.3-astra',
  })

  // Wait briefly for microtask turn settlement & automatic 0-token disposal
  await new Promise(r => setTimeout(r, 30))

  assert.equal(subagentUsed, false)
  assert.equal(driver.createdCalls.length, 1)
  assert.equal(driver.disposedCalls.length, 1, 'Idle waiting worker handle must be disposed for 0-token parking')
  const memberAfterTurn = repo.getMember(swarm.id, 'worker-1')
  assert.equal(memberAfterTurn.status, 'waiting')

  // Verify worker setup restricted & guarded forbidden tools
  const workerSessionId = memberAfterTurn.sessionId
  const createdHandle = driver.createdCalls[0]
  assert.equal(createdHandle, workerSessionId)

  // Hot-switch waiting worker model while preserving history
  const switched = await service.switchMemberModel({
    swarmId: swarm.id,
    target: 'worker-1',
    model: 'google/gemini-4-neon',
  })
  assert.equal(switched.historyPreserved, true)
  assert.equal(switched.modelSelection.provider, 'google')
  assert.equal(switched.modelSelection.model, 'gemini-4-neon')

  // Wake worker via @mention -> must call ctx.agents.resume (NOT create again) with updated model
  await service.postMessage({
    swarmId: swarm.id,
    author: 'coordinator',
    text: '@worker-1 second task',
  })
  await new Promise(r => setTimeout(r, 30))

  assert.equal(driver.resumedCalls.length, 1)
  assert.equal(driver.resumedCalls[0], workerSessionId)
  assert.equal(driver.disposedCalls.length, 2)

  // Verify worker setup blocks team_task_*, send_message, swarm, cua_*
  const fakeAgentCtx = {
    restrictions: [],
    guards: [],
    tools: {
      restrict: r => fakeAgentCtx.restrictions.push(r),
      guard: g => fakeAgentCtx.guards.push(g),
    },
  }
  const fakeAgent = { id: 'probe' }
  service.workers.applyWorkerSetup(fakeAgentCtx, fakeAgent, {
    swarm,
    member: { name: 'probe', role: 'worker', channels: ['general'], groups: [], allowCua: false },
    brief: 'test',
  })
  assert.ok(fakeAgentCtx.restrictions[0].deny.includes('team_task_create'))
  assert.ok(fakeAgentCtx.restrictions[0].deny.includes('send_message'))
  assert.ok(fakeAgentCtx.restrictions[0].deny.includes('swarm'))
  assert.ok(fakeAgentCtx.restrictions[0].deny.includes('cua_run_code'))
  assert.ok(fakeAgentCtx.guards[0]({ name: 'send_message' }).includes('blocked'))
  assert.ok(fakeAgentCtx.guards[0]({ name: 'team_task_update' }).includes('blocked'))
  assert.ok(fakeAgentCtx.guards[0]({ name: 'cua_run_code' }).includes('blocked'))
  assert.equal(fakeAgentCtx.guards[0]({ name: 'post_message' }), undefined)

  await service.dispose()
})

test('swarm_wait parks asynchronously at 0 tokens and wakes selectively on matching post or aborts cleanly', async () => {
  const repo = new InMemorySwarmRepository({ initialSettings: { monitorEnabled: false } })
  const service = new SwarmService({}, repo)
  const swarm = await service.createSwarm({ rootSessionId: 'coord-1', title: 'Wait Test', monitorEnabled: false })
  await service.addMembers({ swarmId: swarm.id, name: 'dev', brief: 'build' })

  const ac = new AbortController()
  let resolved = null
  const waitPromise = service.waitForBoard({
    swarmId: swarm.id,
    since: 1,
    mentions_only: true,
    sessionId: 'coord-1',
    signal: ac.signal,
  }).then((r) => { resolved = r; return r })

  // Unrelated post to another member should NOT wake coordinator
  await service.postMessage({ swarmId: swarm.id, author: 'dev', text: 'Working on @dev internal note' })
  await new Promise(r => setTimeout(r, 15))
  assert.equal(resolved, null)

  // Mentioning @coordinator wakes coordinator immediately
  await service.postMessage({ swarmId: swarm.id, author: 'dev', text: '@coordinator finished #1' })
  const res = await waitPromise
  assert.ok(resolved)
  assert.equal(res.wokenBySeq, 3)

  // AbortSignal test
  const ac2 = new AbortController()
  const waitAbort = service.waitForBoard({
    swarmId: swarm.id,
    since: 3,
    mentions_only: true,
    sessionId: 'coord-1',
    signal: ac2.signal,
  })
  ac2.abort()
  await assert.rejects(() => waitAbort, /aborted/i)

  await service.dispose()
})

test('@monitor uses std:timer (never ctx.schedule), alerts @coordinator [stall] #seq, and goes dormant on [done]', async () => {
  let timerCallback = null
  let timerDisposed = false
  let scheduleCalled = false
  const ctx = {
    get(name) {
      if (name === 'std:timer') {
        return {
          interval(cb) {
            timerCallback = cb
            return () => { timerDisposed = true }
          },
        }
      }
      if (name === 'schedule') {
        return {
          create() {
            scheduleCalled = true
            throw new Error('Must NEVER call ctx.schedule')
          },
        }
      }
      return undefined
    },
  }

  const repo = new InMemorySwarmRepository({ initialSettings: { monitorEnabled: true, monitorIntervalMs: 5000 } })
  const service = new SwarmService(ctx, repo)
  const swarm = await service.createSwarm({ rootSessionId: 'coord-1', title: 'Monitor Test' })
  await service.addMembers({ swarmId: swarm.id, name: 'worker-a', brief: 'do task' })

  assert.equal(scheduleCalled, false)
  assert.equal(typeof timerCallback, 'function')

  // Simulate worker-a finishing into `waiting`, while coordinator is also `waiting`
  // with an unaddressed blocker post #2
  await repo.putMember({ ...repo.getMember(swarm.id, 'worker-a'), status: 'waiting' })
  await repo.putMember({ ...repo.getMember(swarm.id, 'coordinator'), status: 'waiting', lastActiveSeq: 1 })
  await service.postMessage({ swarmId: swarm.id, author: 'worker-a', text: '[block] need API decision' })
  await repo.putMember({ ...repo.getMember(swarm.id, 'worker-a'), status: 'waiting' })

  // Trigger @monitor tick
  await service._runMonitorCheck(swarm.id)
  const board = service.readBoard({ swarmId: swarm.id })
  const stallPost = board.posts.find(p => p.author === 'monitor' && p.flags.stall)
  assert.ok(stallPost, 'Expected @monitor [stall] alert post')
  assert.ok(stallPost.targets.includes('coordinator'))
  assert.ok(stallPost.text.includes('[stall] #'))

  // Coordinator posts [done] -> @monitor goes dormant & disposes std:timer
  await service.postMessage({ swarmId: swarm.id, author: 'coordinator', text: '@all [done] complete' })
  assert.equal(timerDisposed, true)
  assert.equal(repo.getSwarm(swarm.id).monitor.dormant, true)

  await service.dispose()
})

test('branch/share worktrees isolate workers and clean up on kill, session-stop, crash recovery, and dispose', async () => {
  const tempRepo = await mkdtemp(join(tmpdir(), 'dsh-swarm-git-'))
  try {
    await execFileAsync('git', ['init'], { cwd: tempRepo })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: tempRepo })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: tempRepo })
    await writeFile(join(tempRepo, 'README.md'), '# temp\n', 'utf8')
    await execFileAsync('git', ['add', 'README.md'], { cwd: tempRepo })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: tempRepo })

    const repo = new InMemorySwarmRepository({ initialSettings: { monitorEnabled: false } })
    const service = new SwarmService({}, repo)

    const swarm = await service.createSwarm({ rootSessionId: 'root-git', title: 'Git WT', cwd: tempRepo, monitorEnabled: false })
    const addedBranch = await service.addMembers({
      swarmId: swarm.id,
      name: 'wt-branch',
      brief: 'edit in branch',
      workspace: 'branch',
    })
    const branchPath = addedBranch.added[0].worktreePath
    assert.ok(branchPath && existsSync(branchPath), 'branch worktree directory should exist')

    const addedShare = await service.addMembers({
      swarmId: swarm.id,
      name: 'wt-share',
      brief: 'edit in shared',
      workspace: 'share',
    })
    const sharePath = addedShare.added[0].worktreePath
    assert.ok(sharePath && existsSync(sharePath), 'share worktree directory should exist')

    // Kill single branch member -> removes branch worktree, preserves shared worktree
    await service.killMember({ swarmId: swarm.id, target: 'wt-branch' })
    assert.equal(existsSync(branchPath), false)
    assert.equal(existsSync(sharePath), true)

    // workspace/session-stop stops remaining swarm & cleans share worktree
    await service.handleSessionStop(['root-git'])
    assert.equal(existsSync(sharePath), false)
    assert.equal(repo.getSwarm(swarm.id).status, 'stopped')

    // Crash recovery reconciles stale `working` members back to `waiting`
    const s2 = await service.createSwarm({ rootSessionId: 'root-crash', title: 'Crash', cwd: tempRepo, monitorEnabled: false })
    await repo.putMember({
      swarmId: s2.id,
      name: 'stale-worker',
      role: 'worker',
      status: 'working',
      sessionId: 'stale-sess',
    })
    await service.recoverFromCrash()
    assert.equal(repo.getMember(s2.id, 'stale-worker').status, 'waiting')

    await service.dispose()
  } finally {
    await rm(tempRepo, { recursive: true, force: true })
  }
})
