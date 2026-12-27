import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { CodexDriver } from '../core/driver-codex.js'
import { HubLlmAdapter } from '../core/adapter.js'
import { parsePtcCall } from '../core/ptc-bridge.js'
import { PLAN_OUTPUT_SCHEMA } from '../core/mode-bridge.js'
import { normalizeProvider } from '../core/schema.js'

const exitTool = { name: 'exit_plan_mode', parameters: { type: 'object', required: ['plan'], properties: { plan: { type: 'string' } } } }
const content = text => [{ type: 'text', text }]
const user = (id, text, source = { kind: 'user' }) => ({ id, role: 'user', source, content: content(text) })
const system = (name, text) => ({
  role: 'system', content: content(text),
  source: { kind: 'system-prompt', sections: [{ name, state: 'active', contentIndex: 0 }] },
})

function createHarness(initial = {}) {
  const state = {
    mode: { active: true }, seq: 10, turnStart: 2, turnStarts: [], threadStarts: [], events: [],
    userAgent: 'deepseek-harness-agent-hub/0.177.4 (Mac OS)',
    answer: JSON.stringify({ kind: 'plan_ready', text: '# План\n\n1. Проверить реализацию.' }),
    ...initial,
  }
  const ctx = {
    get(service) {
      if (service === 'agents') return {
        get: id => id === 'session' ? agent : undefined,
        turnBoundaryOf: () => ({ openTurnStartSeq: state.turnStart, lastStepStartSeq: state.seq, lastStepBoundary: { kind: 'start' } }),
      }
      if (service === 'sessionProjections') return { getProjections() {
        if (state.brokenProjection) throw new Error('projection unavailable')
        return { values: { plan: { active: state.mode.active, pending: state.mode.pending !== undefined } } }
      } }
      if (service === 'userQuestions') return { ask() {} }
      if (service === 'chatUi' && state.chatUi !== undefined) return state.chatUi
      if (service === 'ptcRuntime') return state.ptc?.runtime
      if (service === 'tools' && state.ptc) return { get: (name, scope) => name === 'run_code' && scope === agent ? state.ptc.tool : undefined }
      if (service === 'goals' && state.goal) return {
        get: () => state.goal,
        disarm() { state.goal = { ...state.goal, activation: 'disarmed' } },
      }
    },
    subprocess: {
      async spawn() {
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        let settle
        const done = new Promise(resolve => { settle = resolve })
        const lines = createInterface({ input: stdin })
        const send = payload => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`)
        lines.on('line', raw => {
          const request = JSON.parse(raw)
          const respond = result => send({ id: request.id, result })
          if (request.method === 'initialize') {
            assert.equal(request.params.capabilities.experimentalApi, false)
            respond({ userAgent: state.userAgent })
          } else if (request.method === 'thread/start') {
            state.threadStarts.push(request.params)
            respond({ thread: { id: 'thread' } })
          } else if (request.method === 'turn/start') {
            state.turnStarts.push(request.params)
            if (state.rejectSchema && request.params.outputSchema) {
              send({ id: request.id, error: { code: -32602, message: 'schema rejected' } })
              return
            }
            const turnId = `turn-${state.turnStarts.length}`
            if (state.staleBeforeAck) {
              send({ method: 'item/completed', params: { turnId: 'stale-unacknowledged', item: { id: 'foreign', type: 'agentMessage', phase: 'final_answer', text: '{"kind":"plan_ready","text":"# Stale plan"}' } } })
              send({ method: 'turn/completed', params: { turn: { id: 'stale-unacknowledged', status: 'completed' } } })
            }
            respond({ turn: { id: turnId } })
            const item = (id, phase, text) => send({ method: 'item/completed', params: { turnId, item: { id, type: 'agentMessage', phase, text } } })
            if (request.params.outputSchema) {
              item('draft', 'commentary', '{"kind":"plan_ready","text":"# EARLY"}')
              send({ method: 'item/agentMessage/delta', params: { turnId, itemId: 'final', delta: '{"kind":' } })
              if (state.abort) { state.abort.abort(); return }
              item('final', 'final_answer', state.answer)
            } else {
              item('final', 'final_answer', 'Продолжаю работу.')
            }
            send({ method: 'turn/completed', params: { turn: { id: turnId, status: state.missingStatus ? undefined : 'completed' } } })
          }
        })
        return {
          stdin, stdout, done,
          terminate() { lines.close(); stdout.end(); settle({ exitCode: 0 }) },
          async waitForExit() { await done; return true },
        }
      },
    },
  }
  const agent = {
    ctx,
    session: {
      firstLifecycleSeq: 0,
      get seq() { return state.seq + 1 },
      async readEvents(from, to) { return state.events.filter(event => event.seq >= from && event.seq < to) },
    },
  }
  const driver = new CodexDriver(ctx, normalizeProvider({ id: 'codex-fixture', driver: 'codex', command: '/fixture', permissions: 'allow' }))
  const input = {
    sessionId: 'session', model: 'gpt-6.2-sol', tools: [exitTool],
    messages: [system('unrelated', 'SECRET_NOT_FOR_CODEX'), system('plan:policy', 'Review the complete plan.'), user('human', 'Спланируй работу.')],
  }
  return { ctx, driver, input, state }
}

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return {
    text: chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''),
    calls: chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').map(chunk => chunk.block),
    finish: chunks.at(-1)?.reason?.kind,
  }
}

function returnedReview(input, state, call, text, code) {
  const assistant = { id: 'proposal', role: 'assistant', content: [call] }
  const result = { id: 'reviewed', role: 'tool', source: { kind: 'tool', callId: call.id }, toolCallId: call.id, isError: Boolean(code), content: content(text) }
  state.events = [
    { seq: 12, type: 'tool/call', data: { callId: call.id, name: call.name, arguments: call.arguments } },
    { seq: 13, type: 'tool/result', sourceEventSeqs: [12], data: { message: result, error: code && { code } } },
    ...(text === APPROVED ? [{ seq: 14, type: 'plan/mode', data: { active: false } }] : []),
  ]
  state.seq = 20
  return { ...input, messages: [...input.messages, assistant, result] }
}

const APPROVED = 'Plan approved — plan mode exited; carry out the plan starting with your next step.'

test('Codex opens one Host review, waits for committed exit, then supplies approval once', async t => {
  const { driver, input, state } = createHarness()
  t.after(() => driver.dispose())
  const first = await collect(driver.stream(input, 'DELEGATION_NOT_ALLOWED'))
  assert.equal(first.finish, 'tool-calls')
  assert.equal(first.text, '')
  assert.equal(first.calls.length, 1)
  assert.match(JSON.parse(first.calls[0].arguments).plan, /^# План/)
  assert.deepEqual(state.turnStarts[0].outputSchema, PLAN_OUTPUT_SCHEMA)
  assert.equal(state.threadStarts[0].sandbox, 'read-only')
  assert.equal(state.threadStarts[0].approvalPolicy, 'never')
  assert.doesNotMatch(state.turnStarts[0].input[0].text, /SECRET_NOT_FOR_CODEX|DELEGATION_NOT_ALLOWED/)
  assert.match(state.turnStarts[0].input[0].text, /Review the complete plan/)
  assert.equal((await collect(driver.stream(input))).calls.length, 0)

  const continuation = returnedReview(input, state, first.calls[0], APPROVED)
  state.mode = { active: true, pending: false }
  assert.match((await collect(driver.stream(continuation))).text, /ещё не записал.*\/plan off/)
  assert.equal(state.turnStarts.length, 1)

  state.mode = { active: false }
  const result = await collect(driver.stream(continuation))
  assert.equal(result.finish, 'stop')
  assert.equal(result.calls.length, 0)
  assert.equal(state.turnStarts[1].outputSchema, undefined)
  assert.match(state.turnStarts[1].input[0].text, /confirmed that plan mode is inactive/)
  assert.match(state.turnStarts[1].input[0].text, /# План/)
  assert.match(state.turnStarts[1].input[0].text, /Спланируй работу[\s\S]*confirmed that plan mode is inactive/)
  assert.doesNotMatch(state.turnStarts[1].input[0].text, /Plan approved —/)
  assert.equal(state.threadStarts[1].sandbox, 'danger-full-access')
  assert.equal((await collect(driver.stream(continuation))).calls.length, 0)
  assert.equal(state.turnStarts.length, 2)
})

test('Keep planning revises after matching feedback and generates a new call ID', async t => {
  const { driver, input, state } = createHarness()
  t.after(() => driver.dispose())
  const first = await collect(driver.stream(input))
  const revised = returnedReview(input, state, first.calls[0], 'Error: The user chose to keep planning; their feedback: test the failure path', 'PLAN_REVISION_REQUESTED')
  const second = await collect(driver.stream(revised))
  assert.equal(second.finish, 'tool-calls')
  assert.ok(second.calls[0].id !== first.calls[0].id)
  const sent = state.turnStarts[1].input[0].text
  assert.equal(sent.match(/test the failure path/g)?.length, 1)
  assert.doesNotMatch(sent, /Спланируй работу/)
})

test('cancelled and failed Host reviews never send continuation', async t => {
  for (const [result, code] of [
    ['The user dismissed the plan review to reply in their own words; plan mode remains active.'],
    ['Error: approval was aborted', 'TOOL_ABORTED'],
  ]) {
    const { driver, input, state } = createHarness()
    t.after(() => driver.dispose())
    const first = await collect(driver.stream(input))
    const continuation = await collect(driver.stream(returnedReview(input, state, first.calls[0], result, code)))
    assert.equal(continuation.finish, 'stop')
    assert.equal(continuation.calls.length, 0)
    assert.equal(state.turnStarts.length, 1)
  }
})

test('gates PTC, old app-server, invalid output, and abort without forwarding structured JSON', async t => {
  for (const [initial, tools, expected] of [
    [{}, [{ name: 'run_code', parameters: {} }], 'stop'],
    [{ userAgent: 'agent-hub/0.176.1' }, [exitTool], 'stop'],
    [{ answer: '{"kind":"plan_ready","revision":1}' }, [exitTool], 'stop'],
    [{ answer: '{"kind":"clarification","text":"Уточните систему."}' }, [exitTool], 'stop'],
    [{ abort: new AbortController() }, [exitTool], 'aborted'],
  ]) {
    const { driver, input, state } = createHarness(initial)
    t.after(() => driver.dispose())
    const result = await collect(driver.stream({ ...input, tools, signal: initial.abort?.signal }))
    assert.equal(result.finish, expected)
    assert.equal(result.calls.length, 0)
    assert.doesNotMatch(result.text, /\{"kind"|EARLY/)
    if (tools[0].name === 'run_code' || initial.userAgent) {
      assert.equal(state.turnStarts.length, 0)
      assert.match(result.text, /\/plan off/)
    }
    if (initial.answer?.includes('clarification')) assert.equal(result.text, 'Уточните систему.')
  }
})

test('restores a compacted request and forwards only the current Intelligent UI guidance (on by default)', async t => {
  const stateUi = { guidance: '[Intelligent UI · DSH]\nUse an inline chart.\n[/Intelligent UI · DSH]' }
  const { driver, input, state } = createHarness({
    mode: { active: false },
    chatUi: { version: '0.3.3', getGuidance: () => stateUi.guidance },
  })
  t.after(() => driver.dispose())
  const messages = [
    system('secret', 'PRIVATE_HOST_CONFIG'),
    user('compact', 'The user cares about error paths.', { kind: 'compact-checkpoint' }),
    user('latest', 'Покажи график.'),
  ]
  await collect(driver.stream({ ...input, messages }))
  const sent = state.turnStarts[0].input[0].text
  assert.match(sent, /The user cares about error paths/)
  assert.match(sent, /Use an inline chart/)
  assert.doesNotMatch(sent, /PRIVATE_HOST_CONFIG/)
  stateUi.guidance = undefined
  await collect(driver.stream({ ...input, messages: [...messages, user('next', 'Следующий запрос')] }))
  assert.doesNotMatch(state.turnStarts[1].input[0].text, /Use an inline chart/)
  assert.equal(state.threadStarts.length, 2)
})

test('ACP fails closed in plan mode, ordinary native HTTP tool request passes through unchanged', async () => {
  const { ctx, driver, input } = createHarness()
  let received
  const fixture = { ctx, async *stream(options) { received = options; yield { type: 'finish', reason: { kind: 'stop' } } } }
  try {
    const acp = new HubLlmAdapter({ driver: 'acp' }, fixture)
    assert.match((await collect(acp.stream(input))).text, /\/plan off/)
    assert.equal(received, undefined)
    await collect(new HubLlmAdapter({ driver: 'openai-compat' }, fixture).stream(input))
    assert.equal(received, input)
  } finally {
    await driver.dispose()
  }
})

test('Codex schema rejection disarms the current exact goal instead of starting another round', async t => {
  const goal = { id: 'goal-1', revision: 1, phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 3, objective: 'Check the fixture.' }
  const { driver, input, state } = createHarness({ mode: { active: false }, rejectSchema: true, goal })
  t.after(() => driver.dispose())
  const messages = [user('auto', 'Continue objective.', { kind: 'goal', goalId: goal.id, revision: goal.revision, round: 1 })]
  const result = await collect(driver.stream({ ...input, messages, tools: [{ name: 'update_goal', parameters: { type: 'object', required: ['goal_id', 'revision', 'action'], properties: { goal_id: { type: 'string' }, revision: { type: 'number' }, action: { type: 'string', enum: ['complete', 'blocked'] } } } }] }))
  assert.equal(state.goal.activation, 'disarmed')
  assert.equal(result.finish, 'stop')
  assert.match(result.text, /формат для цели/)
  assert.equal(result.calls.length, 0)
})


test('structured turns reject stale notifications before acknowledgement and require completed status', async t => {
  const { driver, input, state } = createHarness({ staleBeforeAck: true })
  t.after(() => driver.dispose())
  const result = await collect(driver.stream(input))
  assert.equal(result.finish, 'tool-calls')
  assert.match(result.calls[0].arguments, /План/)
  assert.doesNotMatch(result.calls[0].arguments, /Stale plan/)
  state.seq += 1
  state.missingStatus = true
  const ambiguous = await collect(driver.stream(input))
  assert.equal(ambiguous.finish, 'error')
  assert.equal(ambiguous.calls.length, 0)
})

test('cannot execute after an unverified current review, and a later new prompt is independent', async t => {
  const { driver, input, state } = createHarness()
  t.after(() => driver.dispose())
  const first = await collect(driver.stream(input))
  const continuation = returnedReview(input, state, first.calls[0], APPROVED)
  state.mode = { active: false }
  state.brokenProjection = true
  assert.match((await collect(driver.stream(continuation))).text, /ещё не записал/)
  assert.equal(state.turnStarts.length, 1)
  state.brokenProjection = false
  state.events = []
  assert.match((await collect(driver.stream(continuation))).text, /не завершил ревью/)
  assert.equal(state.turnStarts.length, 1)
  state.turnStart = 21
  state.seq = 22
  const newTurn = { ...input, messages: [...continuation.messages, user('later', 'Новый запрос.')] }
  assert.equal((await collect(driver.stream(newTurn))).text, 'Продолжаю работу.')
  assert.equal(state.turnStarts.length, 2)
})


test('returning to a live Codex session includes intervening answers from another route', async t => {
  const { driver, input, state } = createHarness({ mode: { active: false } })
  t.after(() => driver.dispose())
  await collect(driver.stream(input))
  const messages = [
    ...input.messages,
    { role: 'assistant', source: { provider: 'codex-fixture' }, content: content('Original Codex output.') },
    user('on-http', 'Check the other service.'),
    { role: 'assistant', source: { provider: 'http-model' }, content: content('Reply from the other service.') },
    user('back', 'Return to this route.'),
  ]
  await collect(driver.stream({ ...input, messages }))
  assert.match(state.turnStarts[1].input[0].text, /Check the other service[\s\S]*Reply from the other service/)
  assert.doesNotMatch(state.turnStarts[1].input[0].text, /Original Codex output/)
})


const ptcRuntime = { language: 'typescript', isolation: 'process', programFormat: 'scoped-repl', retainsState: true }
const ptcTool = {
  name: 'run_code', description: 'Execute a TypeScript program against the available tools.',
  parameters: {
    type: 'object', required: ['code', 'description'],
    properties: {
      code: { type: 'string', description: "The TypeScript program to execute, following this tool's execution instructions." },
      description: { type: 'string' },
    },
  },
}
const ptcOnly = system('tools:ptc-only', '`run_code` is the only tool you can call directly — a tool call naming any other tool fails. Reach every tool the SDK declares below from inside the program.')
const ptcSdk = system('tools:sdk', `interface ToolArgsMap {
  /** Full markdown. */
  exit_plan_mode: {
    plan: string;
  } & Record<string, JsonValue>;
  "exit_plan_mode-next": Record<string, JsonValue>;
}
interface ToolOutputMap {
  exit_plan_mode: {
    approved: boolean;
  };
  ExitNext: string;
}
declare const tools: {
  [K in ToolName]: (args: ToolArgsMap[K]) => Promise<ToolOutputMap[K]>;
};`)

function ptcReturnedReview(input, state, call, nestedText, code) {
  const assistant = { id: 'proposal', role: 'assistant', content: [call] }
  const result = { id: 'outer-result', role: 'tool', source: { kind: 'tool', callId: call.id }, toolCallId: call.id, isError: false, content: content('OUTER_UNTRUSTED_CONTENT') }
  const nested = { name: 'exit_plan_mode', rootCallId: call.id, parentCallId: call.id, subCallId: `${call.id}:ptc:1`, arguments: parsePtcCall(call).args }
  state.events = [
    { seq: 12, type: 'tool/call', data: { callId: call.id, name: call.name, arguments: call.arguments } },
    { seq: 13, type: 'tool/ptc-dispatch-start', data: nested },
    { seq: 14, type: 'tool/ptc-dispatch', data: { ...nested, content: content(nestedText), isError: Boolean(code), error: code && { code } } },
    { seq: 15, type: 'tool/result', sourceEventSeqs: [12], data: { message: result } },
    ...(nestedText === APPROVED ? [{ seq: 16, type: 'plan/mode', data: { active: false } }] : []),
  ]
  state.seq = 20
  return { ...input, messages: [...input.messages, assistant, result] }
}

test('PTC plan serializes Markdown as a literal and resumes only from its correlated nested success', async t => {
  const answer = { kind: 'plan_ready', text: '# План\n\nKeep the literal `"}); unexpected(); //` and a line break.' }
  const { driver, input, state } = createHarness({ ptc: { runtime: ptcRuntime, tool: ptcTool }, answer: JSON.stringify(answer) })
  t.after(() => driver.dispose())
  const request = { ...input, messages: [...input.messages, ptcOnly, ptcSdk], tools: [ptcTool] }
  const first = await collect(driver.stream(request))
  assert.equal(first.finish, 'tool-calls')
  assert.equal(first.calls.length, 1)
  assert.equal(first.calls[0].name, 'run_code')
  assert.deepEqual(parsePtcCall(first.calls[0]), { name: 'exit_plan_mode', args: { plan: answer.text } })
  assert.doesNotMatch(state.turnStarts[0].input[0].text, /ToolArgsMap|Writing code/)
  const continuation = ptcReturnedReview(request, state, first.calls[0], APPROVED)
  state.mode = { active: false }
  const original = state.events[2]
  state.events[2] = { ...original, data: { ...original.data, subCallId: 'wrong:ptc:1' } }
  assert.match((await collect(driver.stream(continuation))).text, /не завершил ревью/)
  assert.equal(state.turnStarts.length, 1)
  state.events[2] = original
  const accepted = await collect(driver.stream(continuation))
  assert.equal(accepted.text, 'Продолжаю работу.')
  assert.match(state.turnStarts[1].input[0].text, /confirmed that plan mode is inactive/)
  assert.doesNotMatch(state.turnStarts[1].input[0].text, /OUTER_UNTRUSTED_CONTENT/)
})

test('PTC revisions use only nested feedback and retained arbitrary code blocks the bridge', async t => {
  const { driver, input, state } = createHarness({ ptc: { runtime: ptcRuntime, tool: ptcTool } })
  t.after(() => driver.dispose())
  const request = { ...input, messages: [...input.messages, ptcOnly, ptcSdk], tools: [ptcTool] }
  const first = await collect(driver.stream(request))
  const feedback = ptcReturnedReview(request, state, first.calls[0], 'Please add rollback details.', 'PLAN_REVISION_REQUESTED')
  assert.equal((await collect(driver.stream(feedback))).finish, 'tool-calls')
  assert.match(state.turnStarts[1].input[0].text, /Please add rollback details/)
  assert.doesNotMatch(state.turnStarts[1].input[0].text, /OUTER_UNTRUSTED_CONTENT/)
  state.events.push({ seq: 21, type: 'tool/call', data: { name: 'run_code', arguments: '{"code":"inspect(1)","description":"prior program"}' } })
  state.seq = 22
  assert.match((await collect(driver.stream(feedback))).text, /текущего состояния run_code/)
  assert.equal(state.turnStarts.length, 2)
})


test('requires a committed plan exit after the exact approved call and rejects reused IDs', async t => {
  const { driver, input, state } = createHarness()
  t.after(() => driver.dispose())
  const first = await collect(driver.stream(input))
  const continuation = returnedReview(input, state, first.calls[0], APPROVED)
  const saved = state.events
  state.mode = { active: false }
  state.events = saved.slice(0, -1)
  assert.match((await collect(driver.stream(continuation))).text, /ещё не записал/)
  state.events = [{ ...saved[0], seq: 11 }, ...saved]
  assert.match((await collect(driver.stream(continuation))).text, /не завершил ревью/)
  state.events = [{ type: 'plan/mode', seq: 11, data: { active: false } }, ...saved.slice(0, -1)]
  assert.match((await collect(driver.stream(continuation))).text, /ещё не записал/)
  assert.equal(state.turnStarts.length, 1)
})
