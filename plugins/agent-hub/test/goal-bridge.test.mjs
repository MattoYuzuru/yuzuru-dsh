import assert from 'node:assert/strict'
import test from 'node:test'
import { mountGoalAlias } from '../core/goal-alias.js'
import { disarmGoalRound, readGoalStep, validateGoalResult, verifyGoalPtcWrapup } from '../core/goal-bridge.js'
import { CodexDriver } from '../core/driver-codex.js'
import { parsePtcCall } from '../core/ptc-bridge.js'
import { normalizeConfig, normalizeProvider } from '../core/schema.js'
import { serializeConfigForPatch } from '../index.js'

const initial = {
  id: 'goal-42', revision: 3, objective: 'Verify the requested outcome',
  phase: 'active', activation: 'armed', roundsStarted: 2, maxGoalRounds: 4,
}
const roundSource = { kind: 'goal', goalId: initial.id, revision: initial.revision, round: initial.roundsStarted }
const input = (source = roundSource) => ({
  id: 'input', role: 'user', source, content: [{ type: 'text', text: 'Continue the goal' }],
})
const tools = [
  { name: 'get_goal', parameters: { type: 'object', properties: {} } },
  { name: 'update_goal', parameters: {
    type: 'object',
    required: ['goal_id', 'revision', 'action'],
    properties: {
      goal_id: { type: 'string' },
      revision: { type: 'number' },
      action: { type: 'string', enum: ['edit', 'pause', 'resume', 'complete', 'blocked'] },
      objective: { type: 'string' },
      max_goal_rounds: { type: 'number' },
      blocked_reason: { type: 'string' },
    },
  } },
]
const goalPolicy = threshold => ({
  role: 'system', source: { kind: 'system-prompt', sections: [{ name: 'tool:goal', state: 'active', contentIndex: 0 }] },
  content: [{ type: 'text', text: `Mark blocked only after the same blocking condition persists for at least ${threshold} consecutive goal rounds.` }],
})
const makeResult = (overrides = {}) => ({
  kind: 'update_goal', text: '', goal_id: initial.id, revision: initial.revision, action: 'complete',
  objective: '', max_goal_rounds: 0, blocked_reason: '', ...overrides,
})

const ptcOutput = '{ goal: null; } | { goal: { id: string; revision: number; objective: string; phase: "active" | "paused" | "blocked" | "complete"; roundsStarted: number; maxGoalRounds: number; blockedReason?: { code: string; message: string; }; }; activation: "armed" | "disarmed"; }'

function installPtcFixture(options, services) {
  const tool = {
    name: 'run_code',
    description: 'Execute a TypeScript program against the available tools.',
    parameters: { type: 'object', required: ['code', 'description'], properties: {
      code: { type: 'string', description: 'The TypeScript program to execute, following this tool\'s execution instructions.' },
      description: { type: 'string' },
    } },
  }
  services.tools = { get: name => name === 'run_code' ? tool : undefined }
  services.ptcRuntime = { language: 'typescript', programFormat: 'scoped-repl', isolation: 'process', retainsState: false }
  options.tools = [tool]
  options.messages.unshift({
    role: 'system',
    source: { kind: 'system-prompt', sections: [
      { name: 'tools:ptc-only', state: 'active', contentIndex: 0 },
      { name: 'tools:sdk', state: 'active', contentIndex: 1 },
    ] },
    content: [
      { type: 'text', text: '`run_code` is the only tool you can call directly — a tool call naming any other tool fails. Reach every tool the SDK declares below from inside the program.' },
      { type: 'text', text: [
        'interface ToolArgsMap {',
        '  get_goal: Record<string, JsonValue>;',
        '  update_goal: {',
        '    /** Exact id returned by get_goal. */',
        '    goal_id: string;',
        '    revision: number;',
        '    action: "edit" | "pause" | "resume" | "complete" | "blocked";',
        '    objective?: string;',
        '    max_goal_rounds?: number;',
        '    blocked_reason?: string;',
        '  } & Record<string, JsonValue>;',
        '}',
        'interface ToolOutputMap {',
        `  get_goal: ${ptcOutput};`,
        `  update_goal: ${ptcOutput};`,
        '}',
        'declare const tools: {',
        '  [K in ToolName]: (args: ToolArgsMap[K]) => Promise<ToolOutputMap[K]>;',
        '};',
      ].join('\n') },
    ],
  })
}

function harness(initialGoal = initial) {
  let goal = initialGoal
  const agent = { session: { id: 'session', header: { origin: 'user' } } }
  const disarmed = []
  const services = {
    agents: { get: id => id === agent.session.id ? agent : undefined },
    goals: {
      get: owner => {
        assert.equal(owner, agent)
        return goal
      },
      disarm: owner => {
        assert.equal(owner, agent)
        disarmed.push(goal.revision)
        goal = { ...goal, activation: 'disarmed' }
        return goal
      },
    },
  }
  const ctx = { get: name => services[name] }
  const options = { sessionId: 'session', tools, messages: [input()] }
  return { ctx, options, agent, services, disarmed, put: value => { goal = value } }
}

function called(name, args, value, isError = false) {
  return [
    { role: 'assistant', content: [{ type: 'tool-call', id: name, name, arguments: JSON.stringify(args) }] },
    { role: 'tool', toolCallId: name, source: { kind: 'tool', callId: name }, isError,
      content: [{ type: 'text', text: JSON.stringify(value) }] },
  ]
}

function codexFixture(ctx, hooks) {
  const driver = new CodexDriver(ctx, normalizeProvider({
    id: 'codex-goal-test', driver: 'codex', command: process.execPath,
  }))
  const live = {
    structuredOutput: true,
    processedTurns: 0,
    async acquireTurn() { return () => {} },
    async ensure() {},
    ...hooks,
  }
  driver.getOrCreateSession = () => live
  return {
    driver,
    async collect(request) {
      const chunks = []
      for await (const chunk of driver.stream(request)) chunks.push(chunk)
      return chunks
    },
  }
}

test('projects exact live goal data and dispatches only declared and eligible tools', () => {
  const { ctx, options } = harness()
  const step = readGoalStep(ctx, options)
  assert.deepEqual(step.goal, initial)
  assert.match(step.prompt, /"roundsStarted":2,"maxGoalRounds":4/)
  assert.deepEqual(step.outputSchema.properties.kind.enum, ['text', 'get_goal', 'update_goal'])
  assert.deepEqual(step.outputSchema.properties.action.enum, ['none', 'complete'])
  assert.deepEqual(validateGoalResult(ctx, options, step, makeResult({ kind: 'get_goal', action: 'none' })), {
    name: 'get_goal', argumentsJson: '{}',
  })
  assert.deepEqual(validateGoalResult(ctx, options, step, makeResult()), {
    name: 'update_goal', argumentsJson: '{"goal_id":"goal-42","revision":3,"action":"complete"}',
  })
  assert.equal(validateGoalResult(ctx, options, step, makeResult({ action: 'pause' })), undefined)
  assert.equal(validateGoalResult(ctx, options, step, makeResult({ action: 'blocked' })), undefined)
  assert.equal(validateGoalResult(ctx, options, step, makeResult({ revision: 4 })), undefined)
  assert.equal(validateGoalResult(ctx, options, step, makeResult({ arbitraryTool: 'run_code' })), undefined)
  assert.equal(validateGoalResult(ctx, { ...options, tools: [{ name: 'run_code' }] }, step, makeResult()), undefined)
  assert.equal(validateGoalResult(ctx, { ...options, tools: [{ name: 'update_goal' }] }, step, makeResult()), undefined)
})

test('only offers model-reported blockers at the configured Host round threshold', () => {
  const { ctx, options } = harness()
  options.messages.unshift(goalPolicy(3))
  const blocked = makeResult({ action: 'blocked', blocked_reason: 'Persistent blocker' })
  assert.equal(validateGoalResult(ctx, options, readGoalStep(ctx, options), blocked), undefined)
  options.messages[0] = goalPolicy(2)
  assert.deepEqual(validateGoalResult(ctx, options, readGoalStep(ctx, options), blocked), {
    name: 'update_goal',
    argumentsJson: '{"goal_id":"goal-42","revision":3,"action":"blocked","blocked_reason":"Persistent blocker"}',
  })
})

test('declining a PTC-only goal round disarms the exact revision without changing durable goal fields', () => {
  const { ctx, options, disarmed } = harness()
  options.tools = [{ name: 'run_code' }]
  const step = readGoalStep(ctx, options)
  assert.equal(step.unsupportedAutomaticRound, true)
  assert.equal(step.outputSchema, undefined)
  assert.equal(disarmGoalRound(ctx, options, step), true)
  assert.deepEqual(disarmed, [3])
  assert.deepEqual(ctx.get('goals').get(ctx.get('agents').get(options.sessionId)), {
    ...initial, activation: 'disarmed',
  })
  assert.equal(disarmGoalRound(ctx, options, step), false)
  assert.equal(readGoalStep(ctx, options).skipAutomaticRound, true)
})

test('native SDK goal bindings emit one fixed PTC call with a checked data argument', () => {
  const { ctx, options, services } = harness()
  installPtcFixture(options, services)
  const step = readGoalStep(ctx, options)
  assert.equal(step.unsupportedAutomaticRound, false)
  const read = validateGoalResult(ctx, options, step, makeResult({ kind: 'get_goal', action: 'none' }))
  assert.deepEqual(parsePtcCall({ name: read.name, arguments: read.argumentsJson }), { name: 'get_goal', args: {} })
  const write = validateGoalResult(ctx, options, step, makeResult())
  assert.deepEqual(parsePtcCall({ name: write.name, arguments: write.argumentsJson }), {
    name: 'update_goal', args: { goal_id: initial.id, revision: initial.revision, action: 'complete' },
  })
  assert.equal(validateGoalResult(ctx, options, step, makeResult({ action: 'pause' })), undefined)

  const sdk = options.messages[0].content[1]
  const nativeGet = services.tools.get
  services.tools.get = () => ({ ...nativeGet('run_code'), description: 'Different registry entry' })
  assert.equal(validateGoalResult(ctx, options, step, makeResult()), undefined)
  services.tools.get = nativeGet
  sdk.text = sdk.text.replace('revision: number;', 'revision: string;')
  assert.equal(readGoalStep(ctx, options).unsupportedAutomaticRound, true)
  assert.equal(validateGoalResult(ctx, options, step, makeResult()), undefined)
})

test('PTC goal edits preserve punctuation and newlines as literal data', () => {
  const { ctx, options, services } = harness()
  options.messages = [input({ kind: 'user' })]
  installPtcFixture(options, services)
  const objective = 'Verify "); tools.other(); /* quoted text */\nCharacter handling'
  const result = validateGoalResult(ctx, options, readGoalStep(ctx, options), makeResult({ action: 'edit', objective }))
  assert.deepEqual(parsePtcCall({ name: result.name, arguments: result.argumentsJson }), {
    name: 'update_goal', args: { goal_id: initial.id, revision: initial.revision, action: 'edit', objective },
  })
})

test('PTC terminal wrap-up reads the exact durable nested result inside the successful outer call', async () => {
  const { ctx, options, agent, services, put } = harness()
  installPtcFixture(options, services)
  const write = validateGoalResult(ctx, options, readGoalStep(ctx, options), makeResult())
  const call = { type: 'tool-call', id: 'root-call', name: write.name, arguments: write.argumentsJson }
  const result = {
    id: 'outer-result', role: 'tool', source: { kind: 'tool', callId: call.id }, toolCallId: call.id, isError: false,
    content: [{ type: 'text', text: 'Outer output is not the nested authorization.' }],
  }
  options.messages.push({ role: 'assistant', content: [call] }, result)
  const completed = { ...initial, activation: 'disarmed', phase: 'complete', revision: 4 }
  put(completed)
  const wrapup = readGoalStep(ctx, options)
  assert.ok(wrapup.ptcWrapup)

  const inner = {
    rootCallId: call.id, parentCallId: call.id, subCallId: `${call.id}:ptc:1`, name: 'update_goal',
    arguments: { goal_id: initial.id, revision: initial.revision, action: 'complete' },
  }
  const events = [
    { type: 'tool/call', seq: 2, data: { callId: call.id, name: call.name, arguments: call.arguments } },
    { type: 'tool/ptc-dispatch-start', seq: 3, data: inner },
    { type: 'tool/ptc-dispatch', seq: 4, data: { ...inner, isError: false,
      content: [{ type: 'text', text: JSON.stringify({ goal: completed }) }] } },
    { type: 'tool/result', seq: 5, data: { message: result } },
  ]
  services.agents.turnBoundaryOf = () => ({
    openTurnStartSeq: 1, lastStepStartSeq: 6, lastStepBoundary: { kind: 'start' },
  })
  agent.session.readEvents = async (from, to) => events.filter(event => event.seq >= from && event.seq < to)
  assert.equal(await verifyGoalPtcWrapup(ctx, options, wrapup), true)
  events[2].data.subCallId = 'different-call:ptc:1'
  assert.equal(await verifyGoalPtcWrapup(ctx, options, wrapup), false)
})

test('late replies and route guards neither write nor disarm a replacement, pause, or aborted request', () => {
  const { ctx, options, put, disarmed } = harness()
  const step = readGoalStep(ctx, options)
  for (const goal of [
    { ...initial, revision: 4 },
    { ...initial, id: 'different-goal' },
    { ...initial, phase: 'paused', activation: 'disarmed' },
    undefined,
  ]) {
    put(goal)
    assert.equal(validateGoalResult(ctx, options, step, makeResult()), undefined)
    assert.equal(disarmGoalRound(ctx, options, step), false)
    assert.equal(readGoalStep(ctx, options).skipAutomaticRound, true)
  }
  put(initial)
  const aborted = { ...options, signal: AbortSignal.abort() }
  assert.equal(validateGoalResult(ctx, aborted, step, makeResult()), undefined)
  assert.equal(disarmGoalRound(ctx, aborted, step), false)
  assert.deepEqual(disarmed, [])
})

test('get and update are bounded per round, while the final admitted round can complete', () => {
  const atLimit = { ...initial, maxGoalRounds: initial.roundsStarted }
  const { ctx, options } = harness(atLimit)
  options.messages.push(...called('get_goal', {}, { goal: atLimit, activation: 'armed' }))
  const step = readGoalStep(ctx, options)
  assert.deepEqual(step.outputSchema.properties.kind.enum, ['text', 'update_goal'])
  assert.equal(validateGoalResult(ctx, options, step, makeResult({ kind: 'get_goal' })), undefined)
  assert.equal(validateGoalResult(ctx, options, step, makeResult())?.name, 'update_goal')
  options.messages.push(...called('update_goal', {}, {}, true))
  const afterFailure = readGoalStep(ctx, options)
  assert.equal(afterFailure.outputSchema, undefined)
  assert.equal(afterFailure.unsupportedAutomaticRound, false)
  assert.equal(validateGoalResult(ctx, options, step, makeResult()), undefined)
})

test('after terminal update only the correlated Host result permits the same-turn wrap-up', () => {
  const { ctx, options, put, disarmed } = harness()
  const step = readGoalStep(ctx, options)
  const args = JSON.parse(validateGoalResult(ctx, options, step, makeResult()).argumentsJson)
  const completed = { ...initial, phase: 'complete', activation: 'disarmed', revision: 4 }
  put(completed)
  assert.equal(readGoalStep(ctx, options).skipAutomaticRound, true)
  options.messages.push(...called('update_goal', args, { goal: completed }))
  options.messages.push({
    id: 'wrap-up', role: 'user', source: { kind: 'tool-goal', form: 'notice' }, content: 'Summarize completion',
  })
  const wrapUp = readGoalStep(ctx, options)
  assert.equal(wrapUp.skipAutomaticRound, false)
  assert.equal(wrapUp.terminalWrapup, true)
  assert.equal(wrapUp.outputSchema, undefined)
  assert.match(wrapUp.prompt, /DSH goal terminal wrap-up\. The Host marked this goal complete\./)
  assert.match(wrapUp.prompt, /Objective: "Verify the requested outcome"/)
  assert.equal(disarmGoalRound(ctx, options, step), false)
  assert.deepEqual(disarmed, [])
  assert.equal(readGoalStep(ctx, {
    ...options,
    messages: [...options.messages, { ...input({ ...roundSource, revision: 4, round: 3 }), id: 'unexpected-round' }],
  }).skipAutomaticRound, true)
})

test('only fresh direct human authority exposes edits and eligible controls', () => {
  const { ctx, options, put, agent } = harness()
  options.messages = [input({ kind: 'user' })]
  put({ ...initial, activation: 'disarmed' })
  const result = makeResult({ action: 'resume' })
  assert.equal(validateGoalResult(ctx, options, readGoalStep(ctx, options), result)?.name, 'update_goal')
  put({ ...initial, phase: 'paused', activation: 'disarmed' })
  assert.equal(validateGoalResult(ctx, options, readGoalStep(ctx, options), result), undefined)
  assert.equal(validateGoalResult(ctx, options, readGoalStep(ctx, options), makeResult({
    action: 'edit', objective: 'Revised objective', max_goal_rounds: 1,
  })), undefined)
  options.messages = [input({ kind: 'agent-message' })]
  assert.deepEqual(readGoalStep(ctx, options).outputSchema.properties.kind.enum, ['text', 'get_goal'])
  assert.equal(readGoalStep(ctx, { ...options, purpose: 'session-title' }), undefined)
  agent.session.header.origin = 'subagent'
  assert.equal(readGoalStep(ctx, options), undefined)
})

test('Codex emits the Host call, accepts one terminal wrap-up, and skips obsolete rounds locally', async () => {
  const { ctx, options, services, put, disarmed } = harness()
  let step = 1
  services.agents.turnBoundaryOf = () => ({
    openTurnStartSeq: 0, lastStepStartSeq: step, lastStepBoundary: { kind: 'start' },
  })
  const turns = []
  const permissions = []
  const { driver, collect } = codexFixture(ctx, {
    async ensure({ security }) { permissions.push(security) },
    async runTurn(items, hooks) {
      turns.push({ prompt: items.map(item => item.text ?? '').join('\n'), schema: hooks.outputSchema })
      if (hooks.outputSchema) return { status: 'completed', structuredText: JSON.stringify(makeResult()) }
      return { status: 'completed', finalText: 'Goal verified.' }
    },
  })
  try {
    const first = await collect(options)
    const call = first.find(chunk => chunk.type === 'block-end' && chunk.block?.type === 'tool-call')?.block
    assert.equal(first.at(-1).reason.kind, 'tool-calls')
    assert.equal(call?.name, 'update_goal')
    assert.match(turns[0].prompt, /goal-42/)

    // Apply the native Host transition before asking Codex for its one wrap-up step.
    const completed = { ...initial, phase: 'complete', activation: 'disarmed', revision: 4 }
    put(completed)
    options.messages.push(
      { role: 'assistant', content: [call] },
      { id: 'tool-result', role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id },
        isError: false, content: [{ type: 'text', text: JSON.stringify({ goal: completed }) }] },
      { id: 'wrap-up', role: 'user', source: { kind: 'tool-goal', form: 'notice' },
        content: [{ type: 'text', text: 'Summarize completion' }] },
    )
    step++
    const wrapUp = await collect(options)
    assert.equal(wrapUp.at(-1).reason.kind, 'stop')
    assert.equal(turns[1].schema, undefined)
    assert.match(turns[1].prompt, /Summarize completion/)
    assert.match(turns[1].prompt, /Do not start more work, call tools, edit files, delegate, or change the goal\./)
    assert.doesNotMatch(turns[1].prompt, /Continue the current DSH request\./)
    assert.equal(permissions[1].sandbox, 'read-only')
    assert.equal(permissions[1].approvalPolicy, 'never')
    assert.notEqual(permissions[1].key, permissions[0].key)
    assert.equal(await collect(options).then(chunks => chunks.at(-1).reason.kind), 'stop')
    step++
    options.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'Goal verified.' }] })
    assert.equal(await collect(options).then(chunks => chunks.at(-1).reason.kind), 'stop')
    step++
    const obsolete = await collect({
      ...options,
      messages: [...options.messages, { ...input({ ...roundSource, revision: 4, round: 3 }), id: 'unexpected-round' }],
    })
    assert.equal(obsolete.at(-1).reason.kind, 'stop')
    assert.equal(turns.length, 2)
    assert.deepEqual(disarmed, [])
  } finally {
    await driver.dispose()
  }
})

test('a human goal command cannot be retargeted while Codex opens its thread', async () => {
  for (const original of [initial, undefined]) {
    const { ctx, options, put, disarmed } = harness()
    put(original)
    options.messages = [{
      ...input({ kind: 'user' }),
      content: [{ type: 'text', text: 'Pause this goal' }],
    }]
    let turns = 0
    const { driver, collect } = codexFixture(ctx, {
      async ensure() { put({ ...initial, id: 'replacement', revision: 1 }) },
      async runTurn() { turns++; return { status: 'completed', structuredText: JSON.stringify(makeResult()) } },
    })
    try {
      const chunks = await collect(options)
      assert.equal(chunks.at(-1).reason.kind, 'stop')
      assert.equal(turns, 0)
      assert.deepEqual(disarmed, [])
    } finally {
      await driver.dispose()
    }
  }
})

test('ordinary human chat continues with no goal tool schema when retained PTC is unavailable', async () => {
  for (const goal of [initial, { ...initial, phase: 'complete', activation: 'disarmed' }]) {
    const { ctx, options, agent, services, disarmed } = harness(goal)
    options.messages = [{
      ...input({ kind: 'user' }),
      content: [{ type: 'text', text: 'Explain what happened in one sentence' }],
    }]
    installPtcFixture(options, services)
    services.ptcRuntime.retainsState = true
    agent.session.firstLifecycleSeq = 0
    agent.session.seq = 2
    agent.session.readEvents = async () => [
      { type: 'tool/call', seq: 1, data: { name: 'run_code', arguments: '{"code":"inspect(1)"}' } },
    ]
    let turns = 0
    const { driver, collect } = codexFixture(ctx, {
      async runTurn(items, hooks) {
        turns++
        assert.equal(hooks.outputSchema, undefined)
        const prompt = items.map(item => item.text ?? '').join('\n')
        assert.match(prompt, /Explain what happened in one sentence/)
        assert.doesNotMatch(prompt, /Return one result matching the response schema/)
        return { status: 'completed', finalText: 'Ordinary reply.' }
      },
    })
    try {
      const chunks = await collect(options)
      assert.equal(chunks.at(-1).reason.kind, 'stop')
      assert.equal(turns, 1)
      assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'Ordinary reply.'))
      assert.deepEqual(disarmed, [])
    } finally {
      await driver.dispose()
    }
  }
})

test('Codex does not start a remote turn when the goal is cleared while opening the thread', async () => {
  const { ctx, options, put, disarmed } = harness()
  const { driver, collect } = codexFixture(ctx, {
    async ensure() { put(undefined) },
    async runTurn() { assert.fail('obsolete round reached Codex') },
  })
  try {
    const chunks = await collect(options)
    assert.deepEqual(chunks, [{ type: 'finish', reason: { kind: 'stop' } }])
    assert.deepEqual(disarmed, [])
  } finally {
    await driver.dispose()
  }
})

test('a Codex structured-format rejection stops the exact automatic round from repeating', async () => {
  const { ctx, options, disarmed } = harness()
  let attempts = 0
  const { driver, collect } = codexFixture(ctx, {
    async runTurn() {
      attempts++
      throw Object.assign(new Error('Invalid params'), { method: 'turn/start', rpcCode: -32602 })
    },
  })
  try {
    const first = await collect(options)
    assert.equal(first.at(-1).reason.kind, 'stop')
    assert.match(first.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), /для цели/)
    assert.equal((await collect(options)).at(-1).reason.kind, 'stop')
    assert.equal(attempts, 1)
    assert.deepEqual(disarmed, [3])
  } finally {
    await driver.dispose()
  }
})

test('/go is optional, uses the scoped built-in /goal, and does not interpret empty input or goal controls', () => {
  assert.equal(normalizeConfig({ providers: [] }).goalAlias, undefined)
  assert.equal(serializeConfigForPatch(normalizeConfig({ providers: [], goalAlias: true })).goalAlias, true)
  let alias
  let target
  const forwarded = []
  const invocation = {
    commandId: 'command', agent: {}, rawInput: '  Verify it  ',
    attachments: [{ type: 'file' }], signal: new AbortController().signal,
  }
  mountGoalAlias({
    commands: {
      register: definition => { alias = definition },
      find: (agent, name) => {
        assert.equal(agent, invocation.agent)
        assert.equal(name, 'goal')
        return target
      },
    },
  })
  assert.equal(alias.name, 'go')
  assert.equal(alias.handler(invocation).kind, 'error')
  target = {
    definitionId: '@deepseek-ai/dsh-command-goal',
    handler: value => { forwarded.push(value); return { kind: 'success' } },
  }
  for (const rawInput of ['', ' \n ', 'RESUME', 'edit different', 'pause', 'clear']) {
    assert.equal(alias.handler({ ...invocation, rawInput }).kind, 'error')
  }
  assert.throws(() => alias.handler({ ...invocation, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(alias.handler(invocation).kind, 'success')
  assert.deepEqual(forwarded, [invocation])
})

test('/go registration leaves an existing command in place', () => {
  const warnings = []
  mountGoalAlias({
    commands: {
      register: () => { throw new Error('command "go" is already registered in this scope') },
      find: () => undefined,
    },
    logger: { warn: value => warnings.push(value) },
  })
  assert.deepEqual(warnings, ['agent-hub: /go is already registered'])
})
