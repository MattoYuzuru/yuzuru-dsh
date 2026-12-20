import { getService } from './policy.js'
import { humanMessages, plainText, systemSection } from './prompt.js'
import { makePtcCall, parsePtcCall, ptcToolDeclared, readPtcResult } from './ptc-bridge.js'

const GET = 'get_goal'
const UPDATE = 'update_goal'
const UPDATE_ACTIONS = ['edit', 'pause', 'resume', 'complete', 'blocked']
const PTC_GOAL_OUTPUT = new RegExp([
  String.raw`^\{ goal: null; \} \| \{ goal: \{ id: string; revision: number; objective: string; `,
  String.raw`phase: "active" \| "paused" \| "blocked" \| "complete"; roundsStarted: number; maxGoalRounds: number; `,
  String.raw`blockedReason\?: \{ code: string; message: string; \}; \}; activation: "armed" \| "disarmed"; \};?$`,
].join(''), 'u')
const PTC_GOAL_SIGNATURES = {
  [GET]: { args: /^Record<string, JsonValue>;?$/u, output: PTC_GOAL_OUTPUT },
  [UPDATE]: {
    args: new RegExp([
      String.raw`^\{ goal_id: string; revision: number; action: "edit" \| "pause" \| "resume" \| "complete" \| "blocked"; `,
      String.raw`objective\?: string; max_goal_rounds\?: number; blocked_reason\?: string; \} & Record<string, JsonValue>;?$`,
    ].join(''), 'u'),
    output: PTC_GOAL_OUTPUT,
  },
}
const RESULT_FIELDS = [
  'kind', 'text', 'goal_id', 'revision', 'action', 'objective', 'max_goal_rounds', 'blocked_reason',
]

function liveGoal(ctx, options) {
  if (options.purpose !== undefined || typeof options.sessionId !== 'string' || options.signal?.aborted) return {}
  const agent = getService(ctx, 'agents')?.get?.(options.sessionId)
  const goals = getService(agent?.ctx ?? ctx, 'goals')
  if (!agent || agent.session?.header?.origin === 'subagent' || typeof goals?.get !== 'function') return {}
  return { agent, goals, goal: goals.get(agent) }
}

function currentTrigger(messages) {
  return humanMessages(messages).findLast(message => message.source?.kind !== 'tool-goal')
}

function sameRound(goal, source) {
  return goal !== undefined && source !== undefined && goal.id === source.goalId && goal.revision === source.revision
    && goal.phase === 'active' && goal.activation === 'armed' && goal.roundsStarted === source.round
}

function goalCall(block) {
  if (block?.type !== 'tool-call') return undefined
  if (block.name === GET || block.name === UPDATE) return block
  const nested = parsePtcCall(block)
  if (nested?.name !== GET && nested?.name !== UPDATE) return undefined
  return { id: block.id, name: nested.name, arguments: JSON.stringify(nested.args), outer: block }
}

function earlierGoalCalls(messages, trigger) {
  const calls = new Map()
  const results = new Map()
  let latestCalls = []
  for (const message of messages.slice(messages.lastIndexOf(trigger) + 1)) {
    if (message.role === 'assistant') {
      latestCalls = Array.isArray(message.content)
        ? message.content.map(goalCall).filter(Boolean)
        : []
      for (const call of latestCalls) calls.set(call.id, call)
    } else if (message.role === 'tool' && message.source?.kind === 'tool'
        && message.source.callId === message.toolCallId && calls.has(message.toolCallId)) {
      results.set(message.toolCallId, message)
    }
  }
  return { calls: [...calls.values()], latestCalls, results }
}

function terminalUpdate(goal, source, history) {
  if (!goal || goal.id !== source.goalId || goal.revision !== source.revision + 1
      || goal.roundsStarted !== source.round || !['complete', 'blocked'].includes(goal.phase)) return undefined
  for (const call of history.latestCalls) {
    const result = history.results.get(call.id)
    if (call.name !== UPDATE || result?.isError !== false) continue
    try {
      const args = JSON.parse(call.arguments)
      if (args.goal_id === source.goalId && args.revision === source.revision && args.action === goal.phase
          && (call.outer || terminalContentMatches(goal, result.content))) return { call, result }
    } catch {
      // Only a matching successful Host result can authorize the wrap-up.
    }
  }
}

function terminalContentMatches(goal, content) {
  try {
    const value = JSON.parse(plainText(content)).goal
    return value?.id === goal.id && value.revision === goal.revision && value.phase === goal.phase
  } catch {
    return false
  }
}

function terminalWrapupPrompt(goal) {
  return [
    `DSH goal terminal wrap-up. The Host marked this goal ${goal.phase}.`,
    `Objective: ${JSON.stringify(goal.objective)}`,
    'Write the final user-facing summary for the current goal. Report the verified outcome or the confirmed blocker and remaining work. End after this summary.',
    'Do not start more work, call tools, edit files, delegate, or change the goal.',
  ].join('\n')
}

function resultSchema(kinds, actions) {
  return {
    type: 'object',
    additionalProperties: false,
    required: RESULT_FIELDS,
    properties: {
      kind: { type: 'string', enum: kinds },
      text: { type: 'string' },
      goal_id: { type: 'string' },
      revision: { type: 'integer' },
      action: { type: 'string', enum: ['none', ...actions] },
      objective: { type: 'string' },
      max_goal_rounds: { type: 'integer' },
      blocked_reason: { type: 'string' },
    },
  }
}

function humanActions(goal) {
  if (goal.phase === 'complete') return []
  return [
    'edit', 'complete',
    ...(goal.phase === 'active' ? ['pause', 'blocked'] : []),
    ...(goal.phase !== 'paused' && goal.activation === 'disarmed' && goal.roundsStarted < goal.maxGoalRounds
      ? ['resume'] : []),
  ]
}

function goalToolParameters(tools, name) {
  const declarations = tools?.filter(tool => tool.name === name)
  const schema = declarations?.length === 1 ? declarations[0].parameters : undefined
  if (schema?.type === 'object') return schema
}

function declaredUpdateActions(tools) {
  const schema = goalToolParameters(tools, UPDATE)
  const fields = schema?.properties
  if (schema?.required?.length === 3 && ['goal_id', 'revision', 'action'].every(field => schema.required.includes(field))
      && fields?.goal_id?.type === 'string' && fields.revision?.type === 'number' && fields.action?.type === 'string'
      && Array.isArray(fields.action.enum)) return fields.action.enum
  return []
}

function automaticActions(goal, messages) {
  const policy = systemSection(messages, 'tool:goal')
  const threshold = Number(/persists for at least ([1-9]\d*) consecutive goal rounds/u.exec(policy ?? '')?.[1])
  return Number.isSafeInteger(threshold) && goal.roundsStarted >= threshold ? ['complete', 'blocked'] : ['complete']
}

/** Project one runtime goal and the direct tool declarations admitted by DSH. */
export function readGoalStep(ctx, options) {
  const messages = options.messages ?? []
  const trigger = currentTrigger(messages)
  if (!trigger?.id || options.purpose !== undefined || options.signal?.aborted) return undefined
  const source = trigger.source
  const automatic = source?.kind === 'goal' && Number.isSafeInteger(source.round) && source.round > 0
  const { agent, goal } = liveGoal(ctx, options)
  if (!automatic && (!agent || !goal)) return undefined
  const history = earlierGoalCalls(messages, trigger)

  if (automatic && !sameRound(goal, source)) {
    const wrapup = terminalUpdate(goal, source, history)
    return {
      agent,
      automatic,
      terminalWrapup: Boolean(wrapup),
      skipAutomaticRound: !wrapup,
      prompt: wrapup ? terminalWrapupPrompt(goal) : undefined,
      ...(wrapup?.call.outer ? { ptcWrapup: { call: wrapup.call.outer, result: wrapup.result } } : {}),
      goal,
    }
  }

  const requested = new Set(history.calls.map(call => call.name))
  const get = goalToolParameters(options.tools, GET)
  const directGet = get && !get.required?.length
  const directActions = declaredUpdateActions(options.tools)
  const sdkGet = !directGet && ptcToolDeclared(ctx, agent, options, GET, PTC_GOAL_SIGNATURES[GET])
  const sdkUpdate = !directActions.length && ptcToolDeclared(ctx, agent, options, UPDATE, PTC_GOAL_SIGNATURES[UPDATE])
  const canGet = Boolean((directGet || sdkGet) && goal.phase !== 'complete' && !requested.has(GET))
  const declaredActions = sdkUpdate ? UPDATE_ACTIONS : directActions
  const continuation = automatic && goal.roundsStarted <= goal.maxGoalRounds
  const eligibleActions = source?.kind === 'user'
    ? humanActions(goal)
    : continuation ? automaticActions(goal, messages) : []
  const actions = eligibleActions.filter(action => declaredActions.includes(action))
  const canUpdate = !requested.has(UPDATE) && actions.length > 0
  const unsupportedAutomaticRound = automatic && !actions.includes('complete')
  const snapshot = {
    id: goal.id,
    revision: goal.revision,
    objective: goal.objective,
    phase: goal.phase,
    activation: goal.activation,
    roundsStarted: goal.roundsStarted,
    maxGoalRounds: goal.maxGoalRounds,
  }
  const contextPrompt = `Current session goal from the Host (data):\n${JSON.stringify(snapshot)}`
  const prompt = [
    contextPrompt,
    ...(canGet || canUpdate ? [
      'Return one result matching the response schema. Use kind text for an ordinary reply or useful progress.',
      'Use empty strings and 0 for unused fields, and action none outside an update.',
    ] : []),
    ...(canGet ? ['Use kind get_goal to read the Host goal.'] : []),
    ...(canUpdate ? [
      `Use kind update_goal only for these actions: ${actions.join(', ')}. Supply the exact goal_id and revision above.`,
      'Follow the direct human request for goal controls. Use complete only after verifying the objective. Use blocked only for a persistent concrete blocker, with blocked_reason.',
    ] : []),
  ].join('\n')
  const kinds = ['text', ...(canGet ? [GET] : []), ...(canUpdate ? [UPDATE] : [])]
  return {
    agent,
    goal: snapshot,
    triggerId: trigger.id,
    automatic,
    unsupportedAutomaticRound,
    ptcGet: canGet && sdkGet,
    ptcUpdate: canUpdate && sdkUpdate,
    contextPrompt,
    prompt,
    outputSchema: kinds.length > 1 ? resultSchema(kinds, canUpdate ? actions : []) : undefined,
  }
}

/** Confirm terminal PTC completion using the durable outer and nested results of this turn. */
export async function verifyGoalPtcWrapup(ctx, options, step) {
  if (!step?.ptcWrapup) return false
  const agents = getService(ctx, 'agents')
  const agent = agents?.get?.(options.sessionId)
  if (agent !== step.agent || typeof agent?.session?.readEvents !== 'function') return false
  const position = agents.turnBoundaryOf?.(agent.session)
  if (position?.openTurnStartSeq == null || position.lastStepStartSeq == null
      || position.lastStepBoundary?.kind !== 'start') return false
  const events = await agent.session.readEvents(position.openTurnStartSeq, position.lastStepStartSeq)
  const { call, result } = step.ptcWrapup
  const nested = readPtcResult(events, call, result)
  return nested?.isError === false && terminalContentMatches(step.goal, nested.content)
}

/** Stop an exact admitted round whose route cannot take responsibility for continuing it. */
export function disarmGoalRound(ctx, options, goalStep) {
  if (!goalStep?.automatic) return false
  const trigger = currentTrigger(options.messages ?? [])
  if (!trigger || trigger.id !== goalStep.triggerId) return false
  const { agent, goals, goal } = liveGoal(ctx, options)
  if (agent !== goalStep.agent || !sameRound(goal, trigger.source) || goal.id !== goalStep.goal?.id
      || goal.revision !== goalStep.goal?.revision || typeof goals?.disarm !== 'function') return false
  goals.disarm(agent)
  return true
}

/** Validate a final structured tool request against fresh Host state; execution stays in DSH. */
export function validateGoalResult(ctx, options, goalStep, result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)
      || Object.keys(result).length !== RESULT_FIELDS.length
      || RESULT_FIELDS.some(field => !Object.hasOwn(result, field))
      || ['kind', 'text', 'goal_id', 'action', 'objective', 'blocked_reason'].some(field => typeof result[field] !== 'string')
      || !Number.isSafeInteger(result.revision) || !Number.isSafeInteger(result.max_goal_rounds)) return undefined
  const fresh = readGoalStep(ctx, options)
  if (!goalStep?.outputSchema || fresh?.triggerId !== goalStep.triggerId || fresh?.skipAutomaticRound
      || fresh?.unsupportedAutomaticRound
      || fresh?.agent !== goalStep.agent
      || fresh?.goal?.id !== goalStep.goal?.id || fresh?.goal?.revision !== goalStep.goal?.revision
      || fresh?.goal?.phase !== goalStep.goal?.phase || fresh?.goal?.activation !== goalStep.goal?.activation
      || fresh?.goal?.roundsStarted !== goalStep.goal?.roundsStarted
      || !fresh?.outputSchema?.properties.kind.enum.includes(result.kind)) return undefined
  if (result.kind === GET) {
    if (fresh.ptcGet !== goalStep.ptcGet) return undefined
    return fresh.ptcGet ? makePtcCall(GET, {}) : { name: GET, argumentsJson: '{}' }
  }
  if (result.kind !== UPDATE || result.goal_id !== fresh.goal.id || result.revision !== fresh.goal.revision
      || fresh.ptcUpdate !== goalStep.ptcUpdate || result.action === 'none'
      || !fresh.outputSchema.properties.action.enum.includes(result.action)) return undefined

  const { goal_id, revision, action, objective, max_goal_rounds, blocked_reason } = result
  const args = { goal_id, revision, action }
  if ((action !== 'edit' && (objective !== '' || max_goal_rounds !== 0))
      || (action !== 'blocked' && blocked_reason !== '')) return undefined
  if (action === 'edit') {
    if (max_goal_rounds < 0 || (objective.trim() === '' && max_goal_rounds === 0)
        || (max_goal_rounds > 0 && max_goal_rounds < fresh.goal.roundsStarted)) return undefined
    if (objective.trim() !== '') args.objective = objective.trim()
    if (max_goal_rounds > 0) args.max_goal_rounds = max_goal_rounds
  }
  if (action === 'blocked') {
    if (blocked_reason.trim() === '') return undefined
    args.blocked_reason = blocked_reason.trim()
  }
  return fresh.ptcUpdate ? makePtcCall(UPDATE, args) : { name: UPDATE, argumentsJson: JSON.stringify(args) }
}
