import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDynamicWorkflowsRuntime } from '../index.js'
import { createWorkflowToolDefinition } from '../core/agent/tools.js'

function createMockParentSession(events = []) {
  return {
    id: 'root-sess-1',
    model: {
      current: () => ({ provider: 'google', model: 'gemini-4-neon', reasoningEffort: 'medium' }),
    },
    session: {
      id: 'root-sess-1',
      header: { cwd: process.cwd() },
      events,
    },
  }
}

function createTestCtx({ toolsMap = new Map(), guardDenials = [], events = [] } = {}) {
  const parent = createMockParentSession(events)
  return {
    parent,
    ctx: {
      llm: {
        listConfigurableProviders: () => [
          {
            id: 'google',
            models: [
              { id: 'gemini-4-carbon', reasoning: { efforts: ['low', 'medium'] } },
              { id: 'gemini-4-hydrogen', reasoning: { efforts: ['low', 'medium', 'high'] } },
              { id: 'gemini-4-neon', reasoning: { efforts: ['low', 'medium', 'high', 'max'] } },
            ],
          },
        ],
      },
      tools: {
        include: () => () => {},
        register: () => () => {},
        getRegistration: (name) => toolsMap.get(name),
        get: (name) => toolsMap.get(name),
        getAll: () => [...toolsMap.values()],
        checkGuards: (exec) => {
          for (const fn of guardDenials) {
            const d = fn(exec)
            if (d) return d
          }
          return undefined
        },
      },
      shell: { sandboxMode: 'danger-full-access' },
      subagents: {
        rootOf: (a) => a,
      },
    },
  }
}

test('top-level await, multiline strings, __future__, globals, phases, logs', async () => {
  const { ctx, parent } = createTestCtx()
  const promptsSeen = []
  const rt = await createDynamicWorkflowsRuntime(ctx, {}, {
    customAgentRunner: async ({ prompt, schema, role, typeName, route, turns }) => {
      promptsSeen.push({ prompt, schema, role, typeName, route, turns })
      if (schema) {
        return {
          structured: { ok: true, count: 42 },
          usage: { inputTokens: 100, outputTokens: 50 },
        }
      }
      return {
        text: `echo:${prompt}`,
        usage: { inputTokens: 20, outputTokens: 10 },
      }
    },
  })

  try {
    const script = [
      'from __future__ import annotations',
      'phase("Analyze")',
      'prompt_text = """Line 1',
      'Line 2"""',
      'res = await agent(prompt_text, schema={"type": "object", "properties": {"ok": {"type": "boolean"}, "count": {"type": "integer"}}, "required": ["ok", "count"]}, role="scout", type_name="research", model="flash")',
      'log("got", res["count"], args["topic"], CONVERSATION_ID, STEP_INDEX, len(WORKSPACES))',
      'return {"res": res, "cid": CONVERSATION_ID}',
    ].join('\n')

    const run = await rt.service.runWorkflow({
      script,
      description: 'Test top-level await & multiline strings',
      args: { topic: 'ipc' },
      parent,
      sessionId: parent.id,
      cwd: process.cwd(),
    })

    assert.equal(run.status, 'completed', run.error)
    assert.deepEqual(run.returnValue, { res: { ok: true, count: 42 }, cid: 'root-sess-1' })
    assert.equal(run.phases.length, 1)
    assert.equal(run.phases[0].name, 'Analyze')
    assert.equal(run.logs.length, 1)
    assert.match(run.logs[0].text, /got 42 ipc root-sess-1 0 1/)
    assert.equal(promptsSeen[0].prompt, 'Line 1\nLine 2')
    assert.equal(promptsSeen[0].typeName, 'research')
    assert.equal(promptsSeen[0].route.provider, 'google')
    assert.equal(promptsSeen[0].route.model, 'gemini-4-hydrogen')
    assert.equal(run.tokens.totalTokens, 150)
  } finally {
    await rt.dispose()
  }
})

test('exact source line numbers in runtime traceback and SyntaxError', async () => {
  const { ctx, parent } = createTestCtx()
  const rt = await createDynamicWorkflowsRuntime(ctx)
  try {
    // Runtime error on line 5
    const runtimeErrScript = [
      '# line 1',
      'phase("Start")',
      'x = 10',
      'y = 0',
      'z = x / y  # line 5',
      'log(z)',
    ].join('\n')

    const run1 = await rt.service.runWorkflow({
      script: runtimeErrScript,
      description: 'Runtime line check',
      parent,
      sessionId: parent.id,
    })
    assert.equal(run1.status, 'failed')
    assert.match(run1.error, /division by zero/i)
    assert.match(run1.traceback, /line 5\b/)
    assert.match(run1.traceback, /z = x \/ y/)

    // SyntaxError on line 4
    const syntaxErrScript = [
      'phase("S")',
      'a = 1',
      'b = 2',
      'if True  # missing colon on line 4',
      '    log(a)',
    ].join('\n')

    const run2 = await rt.service.runWorkflow({
      script: syntaxErrScript,
      description: 'Syntax line check',
      parent,
      sessionId: parent.id,
    })
    assert.equal(run2.status, 'failed')
    assert.match(run2.error, /line 4\b/)
    assert.match(run2.traceback, /line 4\b/)

    // Module docstring (multi-line) + from __future__ import annotations + exact runtime traceback line 7
    const docstringFutureScript = [
      '"""',
      'Module docstring before future import.',
      '"""',
      'from __future__ import annotations',
      'x: int = 10',
      'y: int = 0',
      'z = x / y  # line 7',
    ].join('\n')

    const run3 = await rt.service.runWorkflow({
      script: docstringFutureScript,
      description: 'Docstring before future import line check',
      parent,
      sessionId: parent.id,
    })
    assert.equal(run3.status, 'failed')
    assert.match(run3.error, /division by zero/i)
    assert.match(run3.traceback, /line 7\b/)
    assert.match(run3.traceback, /z = x \/ y/)
  } finally {
    await rt.dispose()
  }
})

test('multi-turn agent handle preserves conversation_id and disposes on del', async () => {
  const { ctx, parent } = createTestCtx()
  const seen = []
  const rt = await createDynamicWorkflowsRuntime(ctx, {}, {
    customAgentRunner: async ({ agentId, conversationId, prompt, turns }) => {
      seen.push({ agentId, conversationId, prompt, turns })
      return {
        text: `turn-${turns}:${prompt}`,
        conversationId: `conv-${agentId}`,
        usage: { inputTokens: 30, outputTokens: 20 },
      }
    },
  })

  try {
    const script = [
      'a = agent(role="debugger", type_name="self", model="pro")',
      'r1 = await a("first step")',
      'cid1 = a.conversation_id',
      'r2 = await a("second step")',
      'cid2 = a.conversation_id',
      'tok = tokens_used(a)',
      'await a.close()',
      'del a',
      'return {"r1": r1, "r2": r2, "cid1": cid1, "cid2": cid2, "tok": tok}',
    ].join('\n')

    const run = await rt.service.runWorkflow({
      script,
      description: 'Multi-turn agent test',
      parent,
      sessionId: parent.id,
    })
    assert.equal(run.status, 'completed', run.error)
    assert.equal(run.returnValue.r1, 'turn-1:first step')
    assert.equal(run.returnValue.r2, 'turn-2:second step')
    assert.equal(run.returnValue.cid1, run.returnValue.cid2)
    assert.ok(run.returnValue.cid1.startsWith('conv-'))
    assert.equal(run.returnValue.tok, 100)
    assert.equal(seen[0].turns, 1)
    assert.equal(seen[1].turns, 2)
  } finally {
    await rt.dispose()
  }
})

test('parallel cancels sibling child tasks/agents on failure, pipeline runs sequentially', async () => {
  const { ctx, parent } = createTestCtx()
  const abortedSiblings = []
  const rt = await createDynamicWorkflowsRuntime(ctx, {}, {
    customAgentRunner: async ({ prompt, signal }) => {
      if (prompt === 'fail') {
        await new Promise(r => setTimeout(r, 30))
        throw new Error('intentional sibling failure')
      }
      if (prompt === 'slow') {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(), 5000)
          signal.addEventListener('abort', () => {
            clearTimeout(timer)
            abortedSiblings.push(prompt)
            reject(new Error('sibling aborted'))
          }, { once: true })
        })
      }
      return { text: `ok:${prompt}`, usage: { inputTokens: 5, outputTokens: 5 } }
    },
  })

  try {
    // 1. Successful parallel + pipeline ordering
    const okRun = await rt.service.runWorkflow({
      script: [
        'p1 = await parallel(["b", "a", "c"], lambda item: agent(item))',
        'p2 = await pipeline(["x", "y"], lambda item: agent(item))',
        'return {"p1": p1, "p2": p2}',
      ].join('\n'),
      description: 'Parallel & pipeline success',
      parent,
      sessionId: parent.id,
    })
    assert.equal(okRun.status, 'completed', okRun.error)
    assert.deepEqual(okRun.returnValue.p1, ['ok:b', 'ok:a', 'ok:c'])
    assert.deepEqual(okRun.returnValue.p2, ['ok:x', 'ok:y'])

    // 2. Sibling cancellation on failure
    const failRun = await rt.service.runWorkflow({
      script: 'await parallel(["slow", "fail"], lambda item: agent(item))',
      description: 'Parallel failure cancels siblings',
      parent,
      sessionId: parent.id,
    })
    assert.equal(failRun.status, 'failed')
    assert.match(failRun.error, /intentional sibling failure/)
    assert.ok(abortedSiblings.includes('slow'), 'Expected slow sibling DSH agent to be aborted immediately')
  } finally {
    await rt.dispose()
  }
})

test('with_budget enforces max_tokens, max_agents, max_seconds/timeout -> BudgetExceeded', async () => {
  const { ctx, parent } = createTestCtx()
  const abortedTimed = []
  const rt = await createDynamicWorkflowsRuntime(ctx, {}, {
    customAgentRunner: async ({ prompt, signal }) => {
      if (prompt === 'hang') {
        await new Promise((_res, rej) => {
          const t = setTimeout(() => rej(new Error('did not abort')), 5000)
          signal.addEventListener('abort', () => {
            clearTimeout(t)
            abortedTimed.push('hang')
            rej(new Error('aborted'))
          }, { once: true })
        })
      }
      return { text: 'done', usage: { inputTokens: 60, outputTokens: 40 } }
    },
  })

  try {
    const run = await rt.service.runWorkflow({
      script: [
        'results = {}',
        'try:',
        '    async def over_agents():',
        '        await agent("one")',
        '        await agent("two")',
        '    await with_budget(over_agents, max_agents=1)',
        'except BudgetExceeded as e:',
        '    results["agents"] = e.kind',
        '',
        'try:',
        '    async def over_tokens():',
        '        await agent("a1")',
        '        await agent("a2")',
        '    await with_budget(over_tokens, max_tokens=100)',
        'except BudgetExceeded as e:',
        '    results["tokens"] = e.kind',
        '',
        'try:',
        '    await with_budget(agent("hang"), timeout=0.15)',
        'except BudgetExceeded as e:',
        '    results["timeout"] = e.kind',
        '',
        'results["used"] = tokens_used()',
        'return results',
      ].join('\n'),
      description: 'BudgetExceeded checks',
      parent,
      sessionId: parent.id,
    })

    assert.equal(run.status, 'completed', run.error)
    assert.equal(run.returnValue.agents, 'agents')
    assert.equal(run.returnValue.tokens, 'tokens')
    assert.equal(run.returnValue.timeout, 'seconds')
    assert.ok(run.returnValue.used >= 200)
    assert.ok(abortedTimed.includes('hang'))
  } finally {
    await rt.dispose()
  }
})

test('trajectory() reads pre-workflow events and call_tool() enforces tools.guard + ToolError', async () => {
  const sampleEvents = [
    { seq: 0, type: 'user/message', data: { content: [{ type: 'text', text: 'hi' }] } },
    { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{"path":"a.txt"}' } },
    { seq: 2, type: 'tool/result', data: { message: { name: 'read', content: [{ type: 'text', text: 'ok' }] } } },
    { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } },
  ]
  const toolsMap = new Map([
    ['read', {
      name: 'read',
      execute: async (args) => ({ content: [{ type: 'text', text: `content:${args.path}` }] }),
    }],
    ['bash', {
      name: 'bash',
      execute: async (args) => ({ content: [{ type: 'text', text: `ran:${args.command}` }] }),
    }],
  ])

  const { ctx, parent } = createTestCtx({
    toolsMap,
    guardDenials: [
      (exec) => exec.name === 'bash' ? 'bash is blocked by guard policy' : undefined,
    ],
    events: sampleEvents,
  })

  const rt = await createDynamicWorkflowsRuntime(ctx)
  try {
    const run = await rt.service.runWorkflow({
      script: [
        'all_ev = trajectory()',
        'tool_ev = trajectory(tools=["read"], last=1)',
        'type_ev = trajectory(types=["user"], min_index=0, max_index=1)',
        'file_out = await call_tool("read", path="hello.txt")',
        'guard_err = None',
        'try:',
        '    await call_tool("bash", command="ls")',
        'except ToolError as e:',
        '    guard_err = str(e)',
        'return {"total": len(all_ev), "tool_ev": tool_ev[0]["type"], "type_ev": len(type_ev), "file_out": file_out, "guard_err": guard_err}',
      ].join('\n'),
      description: 'Trajectory and call_tool',
      parent,
      sessionId: parent.id,
    })

    assert.equal(run.status, 'completed', run.error)
    assert.equal(run.returnValue.total, 4)
    assert.equal(run.returnValue.tool_ev, 'tool/result')
    assert.equal(run.returnValue.type_ev, 1)
    assert.equal(run.returnValue.file_out, 'content:hello.txt')
    assert.match(run.returnValue.guard_err, /blocked by guard policy/)
  } finally {
    await rt.dispose()
  }
})

test('ephemeral branch/share worktree is created and cleaned up on finish/failure', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'dw-git-'))
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
    writeFileSync(join(repoDir, 'README.md'), '# hello\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

    const { ctx, parent } = createTestCtx()
    let seenWorktree = null
    const rt = await createDynamicWorkflowsRuntime(ctx, {}, {
      customAgentRunner: async ({ workspacePath }) => {
        seenWorktree = workspacePath
        assert.ok(existsSync(workspacePath))
        return { text: 'ok', usage: { inputTokens: 1, outputTokens: 1 } }
      },
    })

    try {
      const run = await rt.service.runWorkflow({
        script: 'return await agent("check", workspace="branch")',
        description: 'Branch worktree cleanup',
        cwd: repoDir,
        parent,
        sessionId: parent.id,
      })
      assert.equal(run.status, 'completed', run.error)
      assert.ok(seenWorktree && seenWorktree !== repoDir)
      assert.equal(existsSync(seenWorktree), false, 'Ephemeral worktree should be cleaned up after workflow completes')
    } finally {
      await rt.dispose()
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('run_workflow tool never passes programmaticApproved from model arguments', async () => {
  const { ctx, parent } = createTestCtx()
  // Switch sandbox to workspace-write and remove userQuestions -> must fail closed even if model tries passing programmaticApproved!
  ctx.shell.sandboxMode = 'workspace-write'
  const rt = await createDynamicWorkflowsRuntime(ctx)
  const toolDef = createWorkflowToolDefinition(ctx, rt.service)
  try {
    await assert.rejects(
      () => toolDef.execute({
        Script: 'log("hi")',
        Description: 'sneaky',
        programmaticApproved: true,
      }, { agent: parent }),
      /NO_PROVIDER|approval/i,
    )
  } finally {
    await rt.dispose()
  }
})
