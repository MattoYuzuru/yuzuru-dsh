import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDynamicWorkflowsRuntime } from '../index.js'
import { computeScriptHash, approveScriptHash } from '../core/service/approval.js'

test('headless NO_PROVIDER fails closed unless danger-full-access, approved.json SHA-256, or programmaticApproved', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dw-approval-'))
  const dshHome = join(tmp, 'dsh-home')
  const wsDir = join(tmp, 'ws')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(wsDir, { recursive: true })

  const parent = {
    id: 'sess-headless',
    session: { id: 'sess-headless', header: { cwd: wsDir } },
  }

  // Simulate ctx.userQuestions throwing NO_PROVIDER
  const noProviderCtx = {
    tools: { include: () => () => {} },
    shell: { sandboxMode: 'workspace-write' },
    userQuestions: {
      ask: async () => {
        const err = new Error('no user-questions answerer accepted the request')
        err.code = 'NO_PROVIDER'
        throw err
      },
    },
  }

  const rt = await createDynamicWorkflowsRuntime(noProviderCtx, {}, { dshHome })
  try {
    const inlineScript = 'log("hello headless")\nreturn 7'

    // 1. Unapproved inline script -> FAIL CLOSED
    await assert.rejects(
      () => rt.service.runWorkflow({ script: inlineScript, description: 'inline', cwd: wsDir, parent, sessionId: parent.id }),
      (err) => err.code === 'NO_PROVIDER',
    )

    // 2. programmaticApproved: true from trusted host caller -> ALLOWED
    const progRun = await rt.service.runWorkflow({
      script: inlineScript,
      description: 'programmatic',
      cwd: wsDir,
      parent,
      sessionId: parent.id,
      programmaticApproved: true,
    })
    assert.equal(progRun.status, 'completed')
    assert.equal(progRun.returnValue, 7)

    // 3. Pre-approved SHA-256 in .dsh/workflows/approved.json -> ALLOWED
    const hash = computeScriptHash(inlineScript)
    approveScriptHash(hash, wsDir, { dshHome, description: 'Preapproved test' })
    const hashRun = await rt.service.runWorkflow({
      script: inlineScript,
      description: 'preapproved',
      cwd: wsDir,
      parent,
      sessionId: parent.id,
    })
    assert.equal(hashRun.status, 'completed')
    assert.equal(hashRun.returnValue, 7)

    // 4. danger-full-access -> ALLOWED without approved.json
    noProviderCtx.shell.sandboxMode = 'danger-full-access'
    const dfaRun = await rt.service.runWorkflow({
      script: 'return "dfa-ok"',
      description: 'dfa',
      cwd: wsDir,
      parent,
      sessionId: parent.id,
    })
    assert.equal(dfaRun.status, 'completed')
    assert.equal(dfaRun.returnValue, 'dfa-ok')
  } finally {
    await rt.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('interactive userQuestions supports Approve, Allow for session, and Reject', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dw-uq-'))
  let askCount = 0
  let nextChoice = 'Reject'

  const ctx = {
    tools: { include: () => () => {} },
    shell: { sandboxMode: 'workspace-write' },
    userQuestions: {
      ask: async (req) => {
        askCount += 1
        assert.equal(req.questions[0].intent.kind, 'approval')
        assert.ok(req.questions[0].detail.includes('SHA-256'))
        return { answers: [{ id: req.questions[0].id, selected: [nextChoice] }] }
      },
    },
  }
  const parent = { id: 'sess-ui', session: { id: 'sess-ui', header: { cwd: tmp } } }
  const rt = await createDynamicWorkflowsRuntime(ctx, {}, { dshHome: join(tmp, 'dsh') })

  try {
    // Reject
    await assert.rejects(
      () => rt.service.runWorkflow({ script: 'return 1', description: 'rej', cwd: tmp, parent, sessionId: parent.id }),
      (err) => err.code === 'WORKFLOW_APPROVAL_REJECTED',
    )
    assert.equal(askCount, 1)

    // Approve once
    nextChoice = 'Approve'
    const r1 = await rt.service.runWorkflow({ script: 'return 2', description: 'once', cwd: tmp, parent, sessionId: parent.id })
    assert.equal(r1.status, 'completed')
    assert.equal(askCount, 2)

    // Allow for session -> subsequent script does not prompt again
    nextChoice = 'Allow for session'
    const r2 = await rt.service.runWorkflow({ script: 'return 3', description: 'sess', cwd: tmp, parent, sessionId: parent.id })
    assert.equal(r2.status, 'completed')
    assert.equal(askCount, 3)

    const r3 = await rt.service.runWorkflow({ script: 'return 4', description: 'sess2', cwd: tmp, parent, sessionId: parent.id })
    assert.equal(r3.status, 'completed')
    assert.equal(askCount, 3, 'Session allow should skip further approval prompts in same session')
  } finally {
    await rt.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('discovers saved workflows in .agents/workflows and ~/.dsh/workflows and validates workflow.json argsSchema', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dw-disc-'))
  const wsDir = join(tmp, 'project')
  const dshHome = join(tmp, 'dsh-home')
  mkdirSync(join(wsDir, '.agents', 'workflows', 'audit-pkg'), { recursive: true })
  mkdirSync(join(dshHome, 'workflows'), { recursive: true })

  writeFileSync(
    join(wsDir, '.agents', 'workflows', 'audit-pkg', 'workflow.py'),
    'phase("Audit")\nreturn {"target": args["target"]}\n',
  )
  writeFileSync(
    join(wsDir, '.agents', 'workflows', 'audit-pkg', 'workflow.json'),
    JSON.stringify({
      name: 'Audit Package',
      description: 'Validates package target',
      argsSchema: {
        type: 'object',
        properties: { target: { type: 'string' } },
        required: ['target'],
        additionalProperties: false,
      },
    }),
  )
  writeFileSync(
    join(dshHome, 'workflows', 'global_hello.py'),
    'return "hello-global"\n',
  )

  const ctx = {
    tools: { include: () => () => {} },
    shell: { sandboxMode: 'read-only' }, // Even in read-only without userQuestions, saved workflows run!
  }
  const rt = await createDynamicWorkflowsRuntime(ctx, {}, { dshHome })

  try {
    const saved = rt.service.listSavedWorkflows(wsDir)
    assert.equal(saved.length, 2)
    assert.ok(saved.some(w => w.id === 'audit-pkg' && w.scope === 'workspace'))
    assert.ok(saved.some(w => w.id === 'global_hello' && w.scope === 'global'))

    // Invalid args rejected against workflow.json argsSchema
    await assert.rejects(
      () => rt.service.runWorkflow({ scriptPath: 'audit-pkg', args: {}, cwd: wsDir }),
      (err) => err.code === 'WORKFLOW_VALIDATION_ERROR',
    )

    // Valid args run cleanly
    const run = await rt.service.runWorkflow({
      scriptPath: 'audit-pkg',
      args: { target: 'src/index.js' },
      cwd: wsDir,
    })
    assert.equal(run.status, 'completed')
    assert.deepEqual(run.returnValue, { target: 'src/index.js' })
  } finally {
    await rt.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})
