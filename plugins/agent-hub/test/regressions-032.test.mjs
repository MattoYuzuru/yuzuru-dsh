import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  AMBIENT_KINDS,
  TURN_INPUT_KINDS,
  followUpText,
  humanMessages,
  isTurnInputMessage,
  transcript,
  workingDirectoryFrom,
} from '../core/prompt.js'
import {
  extractDisposedSessionId,
  resolveSessionCwd,
  resolveSessionPolicy,
} from '../core/policy.js'
import { HubLlmAdapter } from '../core/adapter.js'
import { JsonRpcClosedError, JsonRpcExitError, JsonRpcStdioConnection } from '../core/protocol-acp.js'
import { AcpDriver } from '../core/driver-acp.js'
import { CodexDriver, classifyCodexError, collectStream } from '../core/driver-codex.js'
import { ClaudeCodeDriver } from '../core/driver-claude-code.js'
import { CliExecDriver } from '../core/driver-cli-exec.js'
import { OpenAiCompatDriver, toOpenAiMessages } from '../core/driver-openai-compat.js'
import { normalizeProvider } from '../core/schema.js'
import { apply } from '../index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixture = name => join(__dirname, 'fixtures', name)

function createSubprocessSeam(onWrite) {
  return {
    async spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd || process.cwd(),
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: [spec.stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
      let stderrText = ''
      child.stderr?.on('data', d => { stderrText += d.toString('utf8') })
      const done = new Promise((resolve) => {
        child.on('exit', (exitCode, signal) => resolve({ exitCode, signal }))
        child.on('error', err => {
          stderrText += err.message
          resolve({ exitCode: 1, signal: null })
        })
      })
      if (onWrite && child.stdin) {
        const origWrite = child.stdin.write.bind(child.stdin)
        child.stdin.write = (chunk, encoding, cb) => {
          onWrite(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
          return origWrite(chunk, encoding, cb)
        }
      }
      const collectStderr = spec.stdio?.stderr && typeof spec.stdio.stderr === 'object'
      return {
        pid: child.pid,
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: collectStderr ? undefined : child.stderr,
        collected: collectStderr
          ? {
              stderr: {
                readFrom(fromByte = 0) {
                  const text = Buffer.from(stderrText, 'utf8').subarray(fromByte).toString('utf8')
                  return { text, nextOffset: Buffer.byteLength(stderrText, 'utf8'), lossy: false }
                },
              },
            }
          : {},
        done,
        terminate() { try { child.kill('SIGTERM') } catch {} },
        async waitForExit() { await done; return true },
      }
    },
  }
}

function createEventCtx(extraServices = {}, { onWrite } = {}) {
  const subprocess = createSubprocessSeam(onWrite)
  const listeners = new Map()
  const services = { subprocess, ...extraServices }
  return {
    subprocess,
    listeners,
    logger: { warn() {}, info() {} },
    emit(event, payload) {
      const set = listeners.get(event)
      if (!set) return
      for (const fn of [...set]) fn(payload)
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
    get(key) { return services[key] },
  }
}

async function collectChunks(iterable) {
  const chunks = []
  for await (const c of iterable) chunks.push(c)
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  const reasoning = chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  const finish = chunks.find(c => c.type === 'finish')
  return { chunks, text, reasoning, finish }
}

test('H-01: isTurnInputMessage, humanMessages, and transcript accept all DSH 0.3.0-rc.1 turn-driving kinds and filter ambient kinds', () => {
  // 1. Every turn-driving kind is accepted (both array and string content).
  const expectedTurnKinds = [
    'user',
    'agent-message',
    'team-message',
    'subagent-settled',
    'user-question-reply',
    'retry',
    'schedule',
    'session-auto-resume',
    'skill-invocation',
    'goal',
  ]
  for (const kind of expectedTurnKinds) {
    assert.equal(TURN_INPUT_KINDS.has(kind), true, `missing turn kind ${kind}`)
    assert.equal(isTurnInputMessage({ role: 'user', source: { kind }, content: [{ type: 'text', text: `msg:${kind}` }] }), true)
    assert.equal(isTurnInputMessage({ role: 'user', source: { kind }, content: `str:${kind}` }), true)
    assert.equal(isTurnInputMessage({ role: 'user', source: { kind }, content: '' }), false)
    assert.equal(isTurnInputMessage({ role: 'user', source: { kind }, content: [] }), false)
  }

  // 2. Every known ambient kind is excluded — even if source.form is 'relay' or 'notice'.
  const expectedAmbientKinds = [
    'runtime-context',
    'time-context',
    'working-directory',
    'agent-instructions',
    'plan-mode',
    'todo-reminder',
    'repeat-tool-reminder',
    'tool-registry',
    'ptc-mode',
    'skill-catalog',
    'model-selection',
    'user-approval',
    'tool-jobs',
    'timeline-priority',
    'latest-reminder',
    'action-cards',
    'compact-checkpoint',
    'cua-activity',
    'cua-held-inputs',
    'cua-inputs-released',
    'dsh-session-title-llm',
    'session-reference',
    'plugin-reference',
  ]
  for (const kind of expectedAmbientKinds) {
    assert.equal(AMBIENT_KINDS.has(kind), true, `missing ambient kind ${kind}`)
    assert.equal(isTurnInputMessage({ role: 'user', source: { kind }, content: 'ambient' }), false)
    assert.equal(isTurnInputMessage({ role: 'user', source: { kind, form: 'notice' }, content: 'ambient notice' }), false)
    assert.equal(isTurnInputMessage({ role: 'user', source: { kind, form: 'relay' }, content: 'ambient relay' }), false)
  }

  // 3. Unknown future kind: allowed only for form === 'relay' || form === 'notice'.
  assert.equal(isTurnInputMessage({ role: 'user', source: { kind: 'future-channel', form: 'relay' }, content: 'hi' }), true)
  assert.equal(isTurnInputMessage({ role: 'user', source: { kind: 'future-event', form: 'notice' }, content: 'done' }), true)
  assert.equal(isTurnInputMessage({ role: 'user', source: { kind: 'future-ambient', form: 'reminder' }, content: 'ctx' }), false)
  assert.equal(isTurnInputMessage({ role: 'user', source: { kind: 'future-unknown' }, content: 'ctx' }), false)

  // 4. Legacy undefined kind: supports both non-empty string and array, excludes legacy reminders.
  assert.equal(isTurnInputMessage({ role: 'user', content: 'plain string user msg' }), true)
  assert.equal(isTurnInputMessage({ role: 'user', content: [{ type: 'image', data: 'abc' }] }), true)
  assert.equal(isTurnInputMessage({ role: 'user', content: '<system-reminder>ctx</system-reminder>' }), false)
  assert.equal(isTurnInputMessage({ role: 'user', content: 'Time sampled while preparing turn: 12:00' }), false)
  assert.equal(isTurnInputMessage({ role: 'assistant', content: 'not user' }), false)

  // 5. humanMessages() and transcript() both include agent-message / team-message / subagent-settled and skip ambient.
  const messages = [
    { id: 'amb1', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'RUNTIME_ONLY' }] },
    { id: 'm1', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'From parent agent' }] },
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Ack parent' }] },
    { id: 'amb2', role: 'user', source: { kind: 'todo-reminder' }, content: [{ type: 'text', text: 'TODO_AMBIENT' }] },
    { id: 'm2', role: 'user', source: { kind: 'team-message' }, content: [{ type: 'text', text: 'From teammate' }] },
    { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'Ack teammate' }] },
    { id: 'm3', role: 'user', source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: 'Child finished' }] },
  ]
  assert.deepEqual(humanMessages(messages).map(m => m.id), ['m1', 'm2', 'm3'])

  const tx = transcript(messages, 'm3')
  assert.match(tx, /From parent agent/)
  assert.match(tx, /Ack parent/)
  assert.match(tx, /From teammate/)
  assert.match(tx, /Ack teammate/)
  assert.doesNotMatch(tx, /RUNTIME_ONLY/)
  assert.doesNotMatch(tx, /TODO_AMBIENT/)
  assert.doesNotMatch(tx, /Child finished/)
})

const relay = { id: 'relay', role: 'user', source: { kind: 'agent-message', form: 'relay' }, content: [{ type: 'text', text: 'Agent lead sent a message: CHILD_TASK' }] }
const retained = { ...relay, content: [...relay.content, { type: 'image', mediaType: 'image/png', data: 'aW1hZ2U=' }] }
const runtime = { id: 'runtime', role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [] }, content: [{ type: 'text', text: 'HOST_RUNTIME' }] }
const response = { id: 'reply', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'PAST_RESPONSE' }] }
const followUp = [
  { ...response, content: [...response.content, { type: 'tool-call', id: 'c', name: 'get_goal', argumentsJson: '{}' }] },
  { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'HOST_SYSTEM' }] },
  { id: 'dev', role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'HOST_TOOLS' }] },
  { id: 'unknown', role: 'user', source: { kind: 'other-plugin', form: 'instructions' }, content: [{ type: 'text', text: 'HOST_INSTRUCTIONS' }] },
  { id: 'tool', role: 'tool', source: { kind: 'tool', callId: 'c' }, toolCallId: 'c', content: [{ type: 'text', text: 'FRESH_RESULT' }] },
]

function assertContinuation(text, fresh) {
  assert.doesNotMatch(text, /PREVIOUS_TASK|HOST_|PAST_RESPONSE/)
  assert.match(text, /FRESH_RESULT/)
  if (fresh) {
    assert.match(text, /Original request \(context only[^\n]*\n[^\n]*CHILD_TASK[\s\S]*FRESH_RESULT/)
    assert.equal(text.match(/CHILD_TASK/g)?.length, 1)
  } else {
    assert.doesNotMatch(text, /CHILD_TASK/)
  }
}

for (const [Driver, driver, model, args] of [
  [AcpDriver, 'acp', 'gemini-4-neon', [fixture('fake-acp.mjs')]],
  [CodexDriver, 'codex', 'gpt-6.2-sol', [fixture('fake-codex.mjs'), 'app-server', '--stdio']],
  [ClaudeCodeDriver, 'claude-code', 'opus', [fixture('fake-claude.mjs')]],
  [CliExecDriver, 'cli-exec', 'default', [fixture('fake-cli.mjs')]],
]) {
  const setup = async (t, onWrite) => {
    const ctx = createEventCtx({ agents: { get: id => ({ id, session: { id, header: { origin: 'subagent', cwd: process.cwd() } } }) } }, { onWrite })
    const cfg = normalizeProvider({ id: `relay-${driver}`, driver, command: process.execPath, args })
    const route = new Driver(ctx, cfg)
    t.after(() => route.dispose())
    const adapter = new HubLlmAdapter(cfg, route)
    assert.equal(adapter.imageRequestPricing(cfg.id, model), undefined)
    const prepared = await adapter.prepareCall(cfg.id, model)
    assert.equal(prepared.model.provider, cfg.id)
    return (messages, chosen = model) => collectChunks(prepared.stream({ provider: cfg.id, model: chosen, sessionId: 'child', messages }))
  }

  test(`child relay: ${driver} accepts agent-message without a human and ignores runtime-context`, async t => {
    const send = await setup(t)
    const empty = await send([runtime])
    assert.equal(empty.finish.reason.failure?.code, 'INVALID_REQUEST')
    const first = await send([relay, runtime])
    assert.equal(first.finish.reason.kind, 'stop')
    assert.equal(first.text.match(/CHILD_TASK/g)?.length, 1)
    assert.doesNotMatch(first.text, /HOST_/)
  })

  test(`child re-entry: ${driver} sends no host instructions or old replies`, async t => {
    const send = await setup(t)
    assert.equal((await send([relay, runtime])).finish.reason.kind, 'stop')
    const next = await send([relay, runtime, ...followUp])
    assert.equal(next.finish.reason.kind, 'stop')
    assertContinuation(next.text, driver === 'cli-exec' || driver === 'claude-code')
  })

  test(`child compaction: ${driver} does not resubmit a retained relay as a new task`, async t => {
    const writes = []
    const send = await setup(t, chunk => writes.push(chunk))
    const previous = { id: 'prev', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'PREVIOUS_TASK' }] }
    const checkpoint = { id: 'cp', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'Summary' }] }
    const first = await send([previous, { ...response, id: 'previous-reply' }, retained, runtime])
    assert.equal(first.finish.reason.kind, 'stop')
    assert.match(first.text, /CHILD_TASK/)
    writes.length = 0
    const next = await send([checkpoint, retained, runtime, ...followUp])
    assert.equal(next.finish.reason.kind, 'stop')
    assertContinuation(next.text, driver !== 'acp')
    if (driver === 'codex' || driver === 'claude-code') assert.match(writes.join(''), /aW1hZ2U=/)
  })

  if (driver === 'codex') test('child model switch: Codex restores only the retained input and its images as context', async t => {
    const writes = []
    const send = await setup(t, chunk => writes.push(chunk))
    const prior = [{ ...response, id: 'prev' }, retained, runtime]
    assert.equal((await send(prior)).finish.reason.kind, 'stop')
    writes.length = 0
    const next = await send([...prior, ...followUp], 'other-model')
    assert.equal(next.finish.reason.kind, 'stop')
    assertContinuation(next.text, true)
    assert.match(writes.join(''), /aW1hZ2U=/)
  })
}

// DSH's done reports process status, not EOF on a caller-owned stdout pipe.
for (const hasReply of [true, false]) {
  test(`ACP exit without status: ${hasReply ? 'a trailing prompt response wins' : 'a partial response stays an error'} without replay`, async t => {
    let prompts = 0
    const ctx = createEventCtx()
    ctx.subprocess.spawn = () => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      let exit
      const done = new Promise(resolve => { exit = () => resolve({ exitCode: null, signal: null }) })
      const send = message => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
      stdin.on('data', chunk => {
        const { id, method } = JSON.parse(chunk.toString())
        if (method !== 'session/prompt') {
          if (id !== undefined) send({ id, result: method === 'session/new' ? { sessionId: 'test-acp' } : {} })
          return
        }
        prompts++
        send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARTIAL' } } } })
        exit()
        setImmediate(() => {
          if (hasReply) send({ id, result: { stopReason: 'end_turn' } })
          stdout.end()
        })
      })
      return { stdin, stdout, done, terminate: exit, waitForExit: async () => true }
    }
    const cfg = normalizeProvider({ id: 'mock-acp', driver: 'acp', command: 'mock-acp' })
    const driver = new AcpDriver(ctx, cfg)
    t.after(() => driver.dispose())
    const result = await collectChunks(driver.stream({ sessionId: 'child', model: 'gemini-4-neon', messages: [relay, runtime] }))
    assert.equal(prompts, 1)
    assert.equal(result.text, 'PARTIAL')
    assert.equal(result.chunks.filter(chunk => chunk.type === 'finish').length, 1)
    assert.equal(result.finish.reason.kind, hasReply ? 'stop' : 'error')
    if (!hasReply) {
      assert.equal(result.finish.reason.failure.code, 'TRANSPORT')
      assert.match(result.finish.reason.failure.message, /session\/prompt/)
      assert.doesNotMatch(result.finish.reason.failure.message, /CHILD_TASK|HOST_/)
    }
  })
}

test('RPC exit bounds a held-open pipe and admits no new work while draining', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const writes = []
  stdin.on('data', chunk => writes.push(JSON.parse(chunk.toString()).method))
  let requests = 0
  const conn = new JsonRpcStdioConnection({ stdin, stdout, done: Promise.resolve({ exitCode: 17, signal: null }) }, {
    onServerRequest: () => { requests++ },
  })
  const pending = assert.rejects(conn.request('session/prompt', {}), err => err instanceof JsonRpcExitError && err.outcome.exitCode === 17)
  await Promise.resolve()
  stdout.write('{"id":77,"method":"session/request_permission"}\n')
  conn.notify('session/cancel')
  await assert.rejects(conn.request('session/new'), JsonRpcClosedError)
  await pending
  assert.equal(requests, 0)
  assert.deepEqual(writes, ['session/prompt'])
  assert.equal(conn.pending.size, 0)
  for (const event of ['data', 'end', 'close', 'error']) assert.equal(stdout.listenerCount(event), 0, event)
})

for (const [Driver, driver] of [[AcpDriver, 'acp'], [CodexDriver, 'codex']]) {
  test(`RPC generation: ${driver} immediately replaces a draining pipe and ignores its late exit`, async t => {
    const ctx = createEventCtx()
    const outputs = []
    const prompts = []
    let restored
    let oldExit
    ctx.subprocess.spawn = () => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const generation = outputs.push(stdout)
      let exit
      const done = new Promise(resolve => { exit = () => resolve({ exitCode: 0, signal: null }) })
      const send = message => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
      stdin.on('data', chunk => {
        const { id, method, params } = JSON.parse(chunk.toString())
        if (id === undefined) return
        if (method !== 'session/prompt' && method !== 'turn/start') {
          send({ id, result: { sessionId: 'acp', thread: { id: 'thread' } } })
          return
        }
        prompts.push(generation)
        if (generation === 2) restored = params.prompt ?? params.input
        if (driver === 'codex') send({ id, result: { turn: { id: 'turn' } } })
        if (generation === 1) exit()
        setImmediate(() => {
          if (generation === 2) {
            outputs[0].end()
            // Also simulate a callback already queued before listener removal.
            oldExit({ exitCode: 0, signal: null }, new Error('stale exit'))
          }
          if (driver === 'acp') send({ id, result: { stopReason: 'end_turn' } })
          else send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } })
        })
      })
      return { stdin, stdout, done, terminate: exit, waitForExit: async () => true }
    }
    const route = new Driver(ctx, normalizeProvider({ id: `mock-${driver}`, driver, command: 'mock' }))
    t.after(() => route.dispose())
    const send = messages => collectChunks(route.stream({ sessionId: 'child', model: 'default', messages }))
    assert.equal((await send([retained])).finish.reason.kind, 'stop')
    oldExit = route.sessions.get('child').conn.hooks.onExit
    const next = await send([retained, runtime, ...followUp])
    assert.equal(next.finish.reason.kind, 'stop', next.finish.reason.failure?.message)
    assert.deepEqual(prompts, [1, 2])
    assert.equal(outputs[0].listenerCount('data'), 0)
    assertContinuation(restored.map(block => block.text).join('\n'), true)
    assert.match(JSON.stringify(restored), /aW1hZ2U=/)
  })
}

test('H-05 & H-06: followUpText filters ambient reminders and recovers after compaction; workingDirectoryFrom returns latest JSON-escaped path', () => {
  // 1. followUpText filters ambient reminders after afterMessageId.
  const normalFollowUp = followUpText([
    { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Initial task' }] },
    { id: 'amb1', role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'TIME_AMBIENT' }] },
    { id: 'amb2', role: 'user', content: [{ type: 'text', text: '<system-reminder>LEGACY_AMBIENT</system-reminder>' }] },
    { id: 't1', role: 'tool', content: [{ type: 'text', text: 'TOOL_OUTPUT_OK' }] },
    { id: 's1', role: 'user', source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: 'SUBAGENT_DONE' }] },
  ], 'u1')
  assert.match(normalFollowUp, /\[tool\]: TOOL_OUTPUT_OK/)
  assert.match(normalFollowUp, /\[user\]: SUBAGENT_DONE/)
  assert.doesNotMatch(normalFollowUp, /TIME_AMBIENT/)
  assert.doesNotMatch(normalFollowUp, /LEGACY_AMBIENT/)

  // 2. followUpText post-compaction fallback when afterMessageId was compacted away.
  const postCompact = followUpText([
    { id: 'c0', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'CHECKPOINT_AMBIENT' }] },
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Compacted summary' }] },
    { id: 'amb3', role: 'user', source: { kind: 'todo-reminder' }, content: [{ type: 'text', text: 'REMINDER_AMBIENT' }] },
    { id: 't2', role: 'tool', content: [{ type: 'text', text: 'FRESH_TOOL_RESULT' }] },
    { id: 'r1', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'FRESH_AGENT_NOTE' }] },
  ], 'compacted-away-id')
  assert.match(postCompact, /\[tool\]: FRESH_TOOL_RESULT/)
  assert.match(postCompact, /\[user\]: FRESH_AGENT_NOTE/)
  assert.doesNotMatch(postCompact, /CHECKPOINT_AMBIENT/)
  assert.doesNotMatch(postCompact, /REMINDER_AMBIENT/)
  assert.doesNotMatch(postCompact, /Compacted summary/)

  // When only ambient messages exist after last assistant, falls back to 'Continue.'.
  const emptyPostCompact = followUpText([
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
    { id: 'amb4', role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Now 12:01' }] },
  ], 'missing-id')
  assert.equal(emptyPostCompact, 'Continue.')

  // 3. workingDirectoryFrom iterates in reverse and decodes JSON-escaped quoted paths.
  const quotedPath = '/Users/alice/my "special" \\ repo'
  const latestCwd = workingDirectoryFrom([
    { role: 'user', source: { kind: 'working-directory' }, content: [{ type: 'text', text: 'Current working directory: "/old/dir"' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', source: { kind: 'working-directory' }, content: [{ type: 'text', text: `Current working directory: ${JSON.stringify(quotedPath)}` }] },
  ])
  assert.equal(latestCwd, quotedPath)
})

test('H-04 & H-06: resolveSessionPolicy detects isSubagent and prefers approval.overrideOf; resolveSessionCwd falls back to session.header.cwd', () => {
  // 1. Subagent origin detection + preference for public overrideOf over effectivePolicy.
  const ctx1 = createEventCtx({
    agents: {
      get: id => ({
        id,
        session: {
          id,
          header: { origin: 'subagent', cwd: '/repo/subagent-worktree' },
        },
      }),
    },
    approval: {
      overrideOf: () => 'ask',
      effectivePolicy: () => 'never',
    },
    sandboxPolicy: {
      resolve: () => ({ mode: 'workspace-write' }),
    },
    workingDirectory: {
      get: () => undefined,
    },
  })

  const policy1 = resolveSessionPolicy(ctx1, 'sub-1')
  assert.equal(policy1.isSubagent, true)
  assert.equal(policy1.approvalPolicy, 'ask', 'overrideOf must take precedence over effectivePolicy')
  assert.equal(policy1.sandboxMode, 'workspace-write')
  assert.equal(policy1.isFullAccess, false)

  // resolveSessionCwd falls back to agent.session.header.cwd before message reminders!
  const cwd1 = resolveSessionCwd(ctx1, 'sub-1', [
    { role: 'user', content: [{ type: 'text', text: 'Current working directory: "/from/message"' }] },
  ])
  assert.equal(cwd1, '/repo/subagent-worktree')

  // 2. When overrideOf returns undefined, guarded fallback to effectivePolicy works; throws fail closed.
  const ctx2 = createEventCtx({
    agents: { get: id => ({ id, session: { id, header: { origin: 'main' } } }) },
    approval: {
      overrideOf: () => undefined,
      effectivePolicy: () => 'never',
    },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
  })
  const policy2 = resolveSessionPolicy(ctx2, 'main-1')
  assert.equal(policy2.isSubagent, false)
  assert.equal(policy2.approvalPolicy, 'never')
  assert.equal(policy2.isFullAccess, true)

  const ctxThrow = createEventCtx({
    agents: { get: id => ({ id, session: { id } }) },
    approval: {
      overrideOf: () => { throw new Error('boom') },
      effectivePolicy: () => { throw new Error('private removed') },
    },
  })
  assert.equal(resolveSessionPolicy(ctxThrow, 'err-1').approvalPolicy, 'ask')

  // 3. extractDisposedSessionId handles all payload shapes.
  assert.equal(extractDisposedSessionId('s-str'), 's-str')
  assert.equal(extractDisposedSessionId({ sessionId: 's-1' }), 's-1')
  assert.equal(extractDisposedSessionId({ agent: { id: 'a-1', session: { id: 's-2' } } }), 's-2')
  assert.equal(extractDisposedSessionId({ agent: { id: 'a-3' } }), 'a-3')
  assert.equal(extractDisposedSessionId({}), undefined)
})

test('H-04, H-07, H-08: AcpDriver allows workspace-write subagent permissions when configured, cleans up on agent/disposed, and aborts RPC on early break', async () => {
  // --- 1. Subagent permission matrix in stream() ---
  const runPermCase = async ({ origin, sandboxMode, subagentPermission }) => {
    const ctx = createEventCtx({
      agents: { get: id => ({ id, session: { id, header: { origin } } }) },
      approval: { overrideOf: () => 'never' },
      sandboxPolicy: { resolve: () => ({ mode: sandboxMode }) },
    })
    const driver = new AcpDriver(ctx, normalizeProvider({
      id: 'acp-sub-perm',
      driver: 'acp',
      command: process.execPath,
      args: [fixture('fake-acp.mjs')],
      permissions: 'auto',
      subagentPermission,
    }))
    try {
      const res = await collectChunks(driver.stream({
        provider: 'acp-sub-perm',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        sessionId: 'sess-perm',
        messages: [{ id: 'm1', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'TRIGGER_PERMISSION' }] }],
      }))
      assert.equal(res.finish.reason.kind, 'stop')
      return res.text
    } finally {
      await driver.dispose()
    }
  }

  assert.match(await runPermCase({ origin: 'subagent', sandboxMode: 'workspace-write', subagentPermission: 'allow' }), /opt_allow/)
  assert.match(await runPermCase({ origin: 'subagent', sandboxMode: 'workspace-write', subagentPermission: 'reject' }), /opt_reject/)
  // Fail-closed preserved for read-only subagent AND non-subagent workspace-write!
  assert.match(await runPermCase({ origin: 'subagent', sandboxMode: 'read-only', subagentPermission: 'allow' }), /opt_reject/)
  assert.match(await runPermCase({ origin: 'main', sandboxMode: 'workspace-write', subagentPermission: 'allow' }), /opt_reject/)

  // --- 2. agent/disposed immediately closes ACP session & rebinds across hot-reload ---
  const sentMethods = []
  const ctx1 = createEventCtx({}, {
    onWrite: chunk => {
      for (const line of chunk.split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line)
          if (parsed.method) sentMethods.push(parsed.method)
        } catch {}
      }
    },
  })
  const cfg = normalizeProvider({
    id: 'acp-lifecycle',
    driver: 'acp',
    command: process.execPath,
    args: [fixture('fake-acp.mjs')],
  })
  const driver = new AcpDriver(ctx1, cfg)
  try {
    const t1 = await collectChunks(driver.stream({
      provider: 'acp-lifecycle',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 'ephemeral-sub-1',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'hello' }] }],
    }))
    assert.equal(t1.finish.reason.kind, 'stop')
    assert.equal(driver.sessions.has('ephemeral-sub-1'), true)

    ctx1.emit('agent/disposed', { agent: { session: { id: 'ephemeral-sub-1' } } })
    assert.equal(driver.sessions.has('ephemeral-sub-1'), false, 'session must be evicted immediately on agent/disposed')

    // Rebind to ctx2 -> old ctx1 listener detached, new ctx2 listener active!
    const ctx2 = createEventCtx({}, {
      onWrite: chunk => {
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue
          try {
            const parsed = JSON.parse(line)
            if (parsed.method) sentMethods.push(parsed.method)
          } catch {}
        }
      },
    })
    driver.rebindContext(ctx2, cfg)
    assert.equal(ctx1.listeners.get('agent/disposed')?.size ?? 0, 0)
    assert.equal(ctx2.listeners.get('agent/disposed')?.size ?? 0, 1)

    // --- 3. Early for-await break sends session/cancel, releases turn lock, and next turn succeeds ---
    sentMethods.length = 0
    for await (const chunk of driver.stream({
      provider: 'acp-lifecycle',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 'sess-early-break',
      messages: [{ id: 'b1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_SLOW:early' }] }],
    })) {
      if (chunk.type === 'reasoning-delta' || chunk.type === 'block-start') break
    }
    assert.ok(sentMethods.includes('session/cancel'), `expected session/cancel on early break, got ${JSON.stringify(sentMethods)}`)
    const live = driver.sessions.get('sess-early-break')
    assert.equal(live?.run, undefined, 'turn lock must be released on early break')
    assert.equal(live?.dirty, true, 'session must be marked dirty after aborted turn')

    const nextTurn = await collectChunks(driver.stream({
      provider: 'acp-lifecycle',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 'sess-early-break',
      messages: [
        { id: 'b1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
        { id: 'b2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'recovered after break' }] },
      ],
    }))
    assert.equal(nextTurn.finish.reason.kind, 'stop')
    assert.match(nextTurn.text, /recovered after break/)

    // Disposing on ctx2 closes the session cleanly.
    ctx2.emit('agent/disposed', { sessionId: 'sess-early-break' })
    assert.equal(driver.sessions.has('sess-early-break'), false)
    await driver.dispose()
    assert.equal(ctx2.listeners.get('agent/disposed')?.size ?? 0, 0)
  } finally {
    await driver.dispose()
  }
})

test('H-02, H-07, H-08, H-11: CodexDriver preserves INVALID_REQUEST, cleans up on agent/disposed, cancels on early break, and flushes UTF-8 in collectStream', async () => {
  // --- 1. H-02: classifyCodexError preserves INVALID_REQUEST before regex fallbacks ---
  assert.deepEqual(
    classifyCodexError('codex', 'token limit plan auth invalid request', 'INVALID_REQUEST'),
    { code: 'INVALID_REQUEST', message: 'codex: token limit plan auth invalid request' },
  )

  // --- 2. H-11: collectStream flushes UTF-8 decoder on end ---
  const pt = new PassThrough()
  const collectedPromise = collectStream(pt)
  // Split multi-byte UTF-8 sequence (🎉 = F0 9F 8E 89) + incomplete trailing UTF-8 lead byte.
  pt.write(Buffer.from([0x68, 0x69, 0x20, 0xF0, 0x9F]))
  pt.write(Buffer.from([0x8E, 0x89, 0xE2, 0x82])) // incomplete € at EOF -> flushed as U+FFFD by dec.decode()
  pt.end()
  const decoded = await collectedPromise
  assert.equal(decoded, 'hi 🎉\uFFFD')

  // --- 3. Driver stream INVALID_REQUEST, agent/disposed cleanup, and early break ---
  const sentMethods = []
  const ctx1 = createEventCtx({}, {
    onWrite: chunk => {
      for (const line of chunk.split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line)
          if (parsed.method) sentMethods.push(parsed.method)
        } catch {}
      }
    },
  })
  const cfg = normalizeProvider({
    id: 'codex-032',
    presetId: 'codex',
    command: process.execPath,
    args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
    statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
  })
  const driver = new CodexDriver(ctx1, cfg)
  try {
    // Only ambient messages -> INVALID_REQUEST (never TRANSPORT!)
    const noUser = await collectChunks(driver.stream({
      provider: 'codex-032',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-no-user',
      messages: [{ id: 'amb1', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'ambient only' }] }],
    }))
    assert.equal(noUser.finish.reason.kind, 'error')
    assert.equal(noUser.finish.reason.failure.code, 'INVALID_REQUEST')

    // Early for-await break cancels active turn cleanly via turn/interrupt and unlocks session!
    sentMethods.length = 0
    for await (const chunk of driver.stream({
      provider: 'codex-032',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-codex-break',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_SLOW:early-codex' }] }],
    })) {
      if (chunk.type === 'reasoning-delta' || chunk.type === 'block-start') break
    }
    assert.ok(sentMethods.includes('turn/interrupt'), `expected turn/interrupt on early break, got ${JSON.stringify(sentMethods)}`)
    assert.equal(driver.sessions.get('sess-codex-break')?.busy, false, 'Codex turn lock must be released on early break')

    // Follow-up turn on the same session succeeds cleanly.
    const nextRes = await collectChunks(driver.stream({
      provider: 'codex-032',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-codex-break',
      messages: [
        { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
        { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'after break' }] },
      ],
    }))
    assert.equal(nextRes.finish.reason.kind, 'stop')
    assert.match(nextRes.text, /after break/)

    // agent/disposed immediately closes and evicts session, and rebindContext moves listener!
    ctx1.emit('agent/disposed', { sessionId: 'sess-codex-break' })
    assert.equal(driver.sessions.has('sess-codex-break'), false)

    const ctx2 = createEventCtx()
    driver.rebindContext(ctx2, cfg)
    assert.equal(ctx1.listeners.get('agent/disposed')?.size ?? 0, 0)
    assert.equal(ctx2.listeners.get('agent/disposed')?.size ?? 0, 1)

    await driver.dispose()
    assert.equal(ctx2.listeners.get('agent/disposed')?.size ?? 0, 0)
  } finally {
    await driver.dispose()
  }
})

test('H-04, H-05, H-07: ClaudeCodeDriver maps workspace-write subagents to acceptEdits with --no-session-persistence, cleans up on agent/disposed, and uses followUpText on re-entry', async () => {
  // --- 1. Subagent ephemeral behavior: acceptEdits + --no-session-persistence + no remoteSessions entry ---
  const subCtx = createEventCtx({
    agents: { get: id => ({ id, session: { id, header: { origin: 'subagent' } } }) },
    approval: { overrideOf: () => 'never' },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
  })
  const subDriver = new ClaudeCodeDriver(subCtx, normalizeProvider({
    id: 'claude-sub',
    presetId: 'claude-code',
    command: process.execPath,
    args: [fixture('fake-claude.mjs')],
    permissions: 'auto',
  }))
  try {
    assert.equal(subDriver.resolvePermissionMode({ sessionId: 'sub-ww' }, false), 'acceptEdits')

    const subTurn = await collectChunks(subDriver.stream({
      provider: 'claude-sub',
      model: 'opus',
      sessionId: 'sub-ww',
      messages: [{ id: 'm1', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'TRIGGER_ECHO_META' }] }],
    }))
    assert.equal(subTurn.finish.reason.kind, 'stop')
    const meta = JSON.parse(subTurn.text.slice(subTurn.text.indexOf('META:') + 'META:'.length))
    assert.equal(meta.permMode, 'acceptEdits')
    assert.equal(meta.argv.includes('--no-session-persistence'), true, 'ephemeral subagent must pass --no-session-persistence')
    assert.equal(subDriver.getRemoteSession('sub-ww'), undefined, 'ephemeral subagent session must NOT be stored in remoteSessions LRU')

    // Read-only subagent still clamps to plan (fail-closed!).
    const roCtx = createEventCtx({
      agents: { get: id => ({ id, session: { id, header: { origin: 'subagent' } } }) },
      approval: { overrideOf: () => 'never' },
      sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
    })
    subDriver.rebindContext(roCtx, subDriver.config)
    assert.equal(subDriver.resolvePermissionMode({ sessionId: 'sub-ro' }, false), 'plan')
  } finally {
    await subDriver.dispose()
  }

  // --- 2. Persistent session re-entry via followUpText + agent/disposed cleanup ---
  const mainCtx = createEventCtx({
    agents: { get: id => ({ id, session: { id, header: { origin: 'main' } } }) },
    approval: { overrideOf: () => 'never' },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
  })
  const mainDriver = new ClaudeCodeDriver(mainCtx, normalizeProvider({
    id: 'claude-main',
    presetId: 'claude-code',
    command: process.execPath,
    args: [fixture('fake-claude.mjs')],
    permissions: 'auto',
  }))
  try {
    assert.equal(mainDriver.resolvePermissionMode({ sessionId: 'main-1' }, false), 'dontAsk')

    const t1 = await collectChunks(mainDriver.stream({
      provider: 'claude-main',
      model: 'opus',
      sessionId: 'main-1',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'INITIAL_CLAUDE_PROMPT' }] }],
    }, 'CLAUDE_PREAMBLE'))
    assert.equal(t1.finish.reason.kind, 'stop')
    assert.match(t1.text, /CLAUDE_PREAMBLE/)
    assert.match(t1.text, /INITIAL_CLAUDE_PROMPT/)
    assert.ok(mainDriver.getRemoteSession('main-1'))

    // Same-message re-entry sends ONLY followUpText (filters ambient reminder, omits old prompt & preamble).
    const t1Reentry = await collectChunks(mainDriver.stream({
      provider: 'claude-main',
      model: 'opus',
      sessionId: 'main-1',
      messages: [
        { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'INITIAL_CLAUDE_PROMPT' }] },
        { id: 'amb', role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'AMBIENT_SKIP' }] },
        { id: 'tool1', role: 'tool', content: [{ type: 'text', text: 'CLAUDE_TOOL_FOLLOWUP' }] },
      ],
    }, 'CLAUDE_PREAMBLE'))
    assert.equal(t1Reentry.finish.reason.kind, 'stop')
    assert.match(t1Reentry.text, /CLAUDE\[opus\|resumed\]/)
    assert.match(t1Reentry.text, /CLAUDE_TOOL_FOLLOWUP/)
    assert.doesNotMatch(t1Reentry.text, /INITIAL_CLAUDE_PROMPT/)
    assert.doesNotMatch(t1Reentry.text, /CLAUDE_PREAMBLE/)
    assert.doesNotMatch(t1Reentry.text, /AMBIENT_SKIP/)

    // agent/disposed evicts remoteSessions and sessionTurns.
    mainCtx.emit('agent/disposed', { sessionId: 'main-1' })
    assert.equal(mainDriver.getRemoteSession('main-1'), undefined)
    assert.equal(mainDriver.getSessionTurn('main-1'), undefined)
  } finally {
    await mainDriver.dispose()
  }
})

test('H-05: CliExecDriver includes old prompt only as context on stateless re-entry and cleans up on agent/disposed', async () => {
  const ctx = createEventCtx()
  const driver = new CliExecDriver(ctx, normalizeProvider({
    id: 'cli-reentry',
    driver: 'cli-exec',
    command: process.execPath,
    args: [fixture('fake-cli.mjs')],
    promptMode: 'stdin',
    outputMode: 'text',
  }))
  try {
    const t1 = await collectChunks(driver.stream({
      provider: 'cli-reentry',
      model: 'default',
      sessionId: 'cli-s1',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'INITIAL_CLI_PROMPT' }] }],
    }, 'CLI_PREAMBLE'))
    assert.equal(t1.finish.reason.kind, 'stop')
    assert.match(t1.text, /CLI_PREAMBLE/)
    assert.match(t1.text, /INITIAL_CLI_PROMPT/)

    const t1Reentry = await collectChunks(driver.stream({
      provider: 'cli-reentry',
      model: 'default',
      sessionId: 'cli-s1',
      messages: [
        { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'INITIAL_CLI_PROMPT' }] },
        { id: 'amb', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'CLI_AMBIENT' }] },
        { id: 't1', role: 'tool', content: [{ type: 'text', text: 'CLI_TOOL_FOLLOWUP' }] },
      ],
    }, 'CLI_PREAMBLE'))
    assert.equal(t1Reentry.finish.reason.kind, 'stop')
    assert.match(t1Reentry.text, /CLI_TOOL_FOLLOWUP/)
    assert.match(t1Reentry.text, /Original request \(context only[^\n]*\nINITIAL_CLI_PROMPT/)
    assert.equal(t1Reentry.text.match(/INITIAL_CLI_PROMPT/g)?.length, 1)
    assert.doesNotMatch(t1Reentry.text, /CLI_PREAMBLE/)
    assert.doesNotMatch(t1Reentry.text, /CLI_AMBIENT/)

    ctx.emit('agent/disposed', { sessionId: 'cli-s1' })
    assert.equal(driver.getSessionTurn('cli-s1'), undefined)
  } finally {
    await driver.dispose()
  }
})

test('H-10: OpenAiCompatDriver merges mid-conversation system/developer messages into single leading system message', async () => {
  const ctx = createEventCtx()
  const wire = await toOpenAiMessages(ctx, {
    system: 'Base system instructions',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'First question' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"a.js"}' }],
      },
      { role: 'system', content: [{ type: 'text', text: 'Mid-conversation system delta' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'file contents' }] },
      { role: 'developer', content: [{ type: 'text', text: 'Late developer directive' }] },
      { role: 'user', content: [{ type: 'text', text: 'Next question' }] },
    ],
  })

  // Only index 0 has role 'system'; zero mid-conversation system messages; assistant->tool adjacency intact!
  assert.equal(wire[0].role, 'system')
  assert.equal(
    wire[0].content,
    'Base system instructions\n\nMid-conversation system delta\n\nLate developer directive',
  )
  assert.deepEqual(
    wire.map(m => m.role),
    ['system', 'user', 'assistant', 'tool', 'user'],
  )

  // Also verify via live HTTP streamOpenAi payload.
  let seenBody
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      seenBody = JSON.parse(raw)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const driver = new OpenAiCompatDriver(
      createEventCtx({ credentials: { resolve: async () => ({ value: 'sk-test' }) } }),
      normalizeProvider({
        id: 'oai-sys',
        driver: 'openai-compat',
        baseURL: `http://127.0.0.1:${port}`,
        apiKeyEnv: 'TEST_KEY',
        models: [{ id: 'test-model', name: 'Test' }],
      }),
    )
    const res = await collectChunks(driver.stream({
      provider: 'oai-sys',
      model: 'test-model',
      system: 'Lead system',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
        { role: 'system', content: [{ type: 'text', text: 'Delta system' }] },
        { role: 'user', content: [{ type: 'text', text: 'bye' }] },
      ],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    assert.equal(seenBody.messages.filter(m => m.role === 'system').length, 1)
    assert.equal(seenBody.messages[0].role, 'system')
    assert.equal(seenBody.messages[0].content, 'Lead system\n\nDelta system')
  } finally {
    server.close()
  }
})

test('H-09: HubLlmAdapter.providerRetryPolicy returns frozen policy with non-empty retryableCodes for non-openai-compat drivers', () => {
  for (const driverType of ['acp', 'codex', 'claude-code', 'cli-exec']) {
    const adapter = new HubLlmAdapter({ id: driverType, displayName: driverType, driver: driverType }, {}, () => '')
    const policy = adapter.providerRetryPolicy()
    assert.equal(Object.isFrozen(policy), true)
    assert.equal(Object.isFrozen(policy.retryableCodes), true)
    assert.deepEqual(policy, {
      mode: 'normal',
      maxRetries: 0,
      retryableCodes: ['TRANSPORT'],
      initialDelayMs: 500,
      maxDelayMs: 10_000,
      jitterRatio: 0.1,
    })
  }

  const oaiAdapter = new HubLlmAdapter({ id: 'oai', displayName: 'OAI', driver: 'openai-compat' }, {}, () => '')
  const oaiPolicy = oaiAdapter.providerRetryPolicy()
  assert.equal(Object.isFrozen(oaiPolicy), true)
  assert.equal(oaiPolicy.maxRetries, 2)
  assert.deepEqual(oaiPolicy.retryableCodes, ['RATE_LIMIT', 'SERVER', 'TRANSPORT'])
})

test('H-03: delete-provider preserves config.catalogs without wiping native catalog pins', async () => {
  const fetchRoutes = new Map()
  let savedConfig
  const services = {
    llm: { registerAdapter: () => () => {} },
    subprocess: createSubprocessSeam(),
    connection: {
      fetch: {
        register(route) {
          fetchRoutes.set(route.path, route)
          return () => fetchRoutes.delete(route.path)
        },
      },
    },
    configEditor: {
      async edit(_entry, fn) {
        savedConfig = JSON.parse(JSON.stringify(fn(savedConfig ?? {}, {})))
      },
    },
  }
  const ctx = {
    ...services,
    fiber: { entry: { id: 'agent-hub' } },
    logger: { warn() {}, info() {} },
    emit() {},
    on() { return () => {} },
    get(k) { return services[k] },
    effect() {},
  }

  const hub = apply(ctx, {
    catalogs: {
      openai: ['gpt-5.4', 'o3'],
      'qwen-token-plan-individual': ['qwen3-coder-plus'],
      'kimi-coding': ['kimi-k2.5'],
    },
    providers: [
      {
        id: 'keep-me',
        driver: 'cli-exec',
        command: process.execPath,
        args: [fixture('fake-cli.mjs')],
        enabled: true,
      },
      {
        id: 'delete-me',
        driver: 'cli-exec',
        command: process.execPath,
        args: [fixture('fake-cli.mjs')],
        enabled: true,
      },
    ],
    delegation: {
      enabled: true,
      additionalAgents: ['subagent_keep_me', 'subagent_delete_me'],
    },
  }, { cacheDir: null, deferredRefreshDelayMs: Infinity })

  try {
    const route = fetchRoutes.get('/api/agent-hub')
    const resp = await route.fetch(new Request('http://localhost/api/agent-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'delete-provider', id: 'delete-me' }),
    }))
    assert.equal(resp.status, 200)
    assert.deepEqual(savedConfig.providers.map(p => p.id), ['keep-me'])
    assert.deepEqual(savedConfig.delegation.additionalAgents, ['subagent_keep_me'])
    assert.deepEqual(savedConfig.catalogs, {
      openai: ['gpt-5.4', 'o3'],
      'qwen-token-plan-individual': ['qwen3-coder-plus'],
      'kimi-coding': ['kimi-k2.5'],
    }, 'delete-provider must NEVER wipe config.catalogs')
  } finally {
    await hub.dispose()
  }
})
