import { getService } from './policy.js'
import { parsePtcCall, ptcToolDeclared, readPtcResult } from './ptc-bridge.js'
import { isTurnInputMessage, plainText, systemSection } from './prompt.js'

export const EXIT_PLAN = 'exit_plan_mode'
const PTC_PLAN_SIGNATURE = { args: /^\{ plan: string; \} & Record<string, JsonValue>;$/, output: /^\{ approved: boolean; \};$/ }
const MAX_PLAN = 32_000
const MAX_REVIEW_FEEDBACK = 8_000
const APPROVED = 'Plan approved — plan mode exited; carry out the plan starting with your next step.'
const DISMISSED = 'The user dismissed the plan review to reply in their own words; plan mode remains active.'
const APPROVAL_PENDING = 'План утверждён, но DSH ещё не записал выход из режима планирования. Используйте `/plan off`, затем возобновите работу, если режим не выключится на следующем шаге.'
const MANUAL_EXIT = 'Выберите маршрут с ревью плана или используйте `/plan off`, чтобы выйти вручную.'

export const PLAN_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['plan_ready', 'clarification', 'blocked'] },
    text: { type: 'string', description: 'Complete Markdown plan starting with # for plan_ready, otherwise a user-facing question or explanation.' },
  },
  required: ['kind', 'text'],
  additionalProperties: false,
}

// Verified for Codex app-server >= 0.177.4 (including 0.178+ and 1.x+).
export function codexStructuredOutput(userAgent) {
  if (typeof userAgent !== 'string') return false
  const match = /\/(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\s|$)/.exec(userAgent)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (major > 0) return true
  if (minor > 177) return true
  if (minor === 177) return patch >= 4
  return false
}

export function routeCapabilities(driver, structuredFinal = false) {
  const nativeTools = driver === 'openai-compat'
  return {
    markdown: true,
    structuredFinal: driver === 'codex' && structuredFinal,
    nativeDshTools: nativeTools,
    planReview: nativeTools ? 'native' : driver === 'codex' && structuredFinal ? 'direct-or-ptc' : 'unavailable',
    toolResultContinuation: nativeTools ? 'native' : driver === 'codex' && structuredFinal ? 'plan-and-goal' : 'unavailable',
  }
}

export function readModeStep(ctx, options) {
  if (options.purpose !== undefined || typeof options.sessionId !== 'string') return {}
  const status = systemSection(options.messages, 'plan:status')
  try {
    const agents = getService(ctx, 'agents')
    const agent = agents?.get?.(options.sessionId)
    const scoped = agent?.ctx ?? ctx
    let mode
    try {
      mode = agent && getService(scoped, 'planMode')?.get?.(agent)
      if (agent && !mode) {
        // Built-in presets isolate planMode in a planner child. Its public
        // projection still exposes the durable mode to the adapter's scope.
        const projections = getService(scoped, 'sessionProjections') ?? getService(ctx, 'sessionProjections')
        const snapshot = projections?.getProjections?.(agent.session, ['plan'])
        const committed = snapshot?.values?.plan
        if (!snapshot?.meta?.plan?.error && typeof committed?.active === 'boolean' && typeof committed.pending === 'boolean') {
          mode = { active: committed.active, pending: committed.pending ? !committed.active : undefined }
        }
      }
    } catch {
      // Keep the durable turn coordinates available to correlate reviews.
    }
    // The policy/status is assembled from pending intents before the Host's
    // pre-step append. A mismatch may only stop generation, never approve it.
    const requested = status?.startsWith('Plan mode is active.') ? true
      : status?.startsWith('Plan mode is inactive.') ? false : undefined
    if (mode && mode.pending === undefined && requested !== undefined && requested !== mode.active) {
      mode = { active: mode.active, pending: requested }
    }
    const position = agent && agents.turnBoundaryOf?.(agent.session)
    return {
      agent,
      position,
      active: mode?.active,
      hasPlanStatus: Boolean(status),
      pending: mode?.pending,
      planning: mode?.active === true || mode?.pending !== undefined || (!mode && status?.startsWith('Plan mode is active.')),
      reviewAvailable: typeof (getService(scoped, 'userQuestions') ?? getService(ctx, 'userQuestions'))?.ask === 'function',
    }
  } catch {
    // A degraded Host can still pass a named status, which may only block execution.
    return { planning: status?.startsWith('Plan mode is active.') }
  }
}

export function activeStepKey(mode) {
  const { position } = mode
  if (position?.openTurnStartSeq == null || position.lastStepBoundary?.kind !== 'start') return undefined
  return position.lastStepStartSeq
}

function planTool(tools) {
  const matches = tools?.filter(tool => tool.name === EXIT_PLAN) ?? []
  if (matches.length !== 1) return undefined
  const parameters = matches[0].parameters
  if (parameters?.type === 'object' && parameters.required?.length === 1
    && parameters.required[0] === 'plan' && parameters.properties?.plan?.type === 'string') return matches[0]
}

export function planTransport(ctx, mode, options) {
  if (planTool(options.tools)) return 'direct'
  if (ptcToolDeclared(ctx, mode.agent, options, EXIT_PLAN, PTC_PLAN_SIGNATURE)) return 'ptc'
}

export function planAvailability(mode, options, transport) {
  if (mode.active === true && mode.pending === false) {
    return 'DSH ещё не записал выход из режима планирования. Если режим останется активным, используйте `/plan off`.'
  }
  if (mode.active !== true || mode.pending !== undefined) {
    return `DSH не подтвердил режим планирования для этого шага. ${MANUAL_EXIT}`
  }
  if (!mode.reviewAvailable || activeStepKey(mode) === undefined) {
    return `Штатное ревью плана недоступно в этой сессии. ${MANUAL_EXIT}`
  }
  if (!transport) {
    return options.tools?.some(tool => tool.name === 'run_code')
      ? `Текущая конфигурация run_code не подтверждает доступ к ревью плана. ${MANUAL_EXIT}`
      : `Инструмент штатного ревью плана отсутствует в текущем шаге. ${MANUAL_EXIT}`
  }
}

export function unsupportedPlanRoute() {
  return `Этот маршрут Agent Hub не поддерживает штатное ревью плана. ${MANUAL_EXIT}`
}

export function planPrompt(options) {
  const policy = systemSection(options.messages, 'plan:policy')
  return [
    'DSH plan mode is active for this step. Investigate and plan using read-only operations. Do not edit files, delegate, call external MCP tools, or start implementation. Only a native DSH Plan review can approve implementation.',
    policy,
    'Return the required final JSON with kind plan_ready and the full plan in text, starting with a # heading, when it is ready for DSH review. Use clarification for a question and blocked if unable to continue. Keep the answer in the user’s language.',
  ].filter(Boolean).join('\n\n')
}

function validPlan(text) {
  return typeof text === 'string' && text.length <= MAX_PLAN && /^#[ \t]+\S/.test(text.trim())
}

export function readStructuredResult(raw) {
  if (typeof raw !== 'string' || raw.length > 200_000) return undefined
  try {
    const value = JSON.parse(raw)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

export function readPlanResult(value) {
  if (!value || Object.keys(value).length !== 2 || typeof value.text !== 'string' || value.text.length > MAX_PLAN) return undefined
  const text = value.text.trim()
  if (value.kind === 'plan_ready') return validPlan(text) ? { plan: text } : undefined
  if ((value.kind === 'clarification' || value.kind === 'blocked') && text) return { text }
}

/** Pair the newest assistant's eligible review with its durable tool result in the current turn. */
export async function planReviewResult(mode, messages) {
  const lastAssistant = messages.findLastIndex(message => message.role === 'assistant')
  if (lastAssistant < 0) return undefined
  const calls = messages[lastAssistant].content?.filter(block => block.type === 'tool-call'
    && (block.name === EXIT_PLAN || parsePtcCall(block)?.name === EXIT_PLAN))
  if (!calls?.length) return undefined
  const tail = messages.slice(lastAssistant + 1)
  const unresolved = () => tail.some(isTurnInputMessage) ? undefined : { kind: 'failed' }
  if (calls.length !== 1 || typeof calls[0].id !== 'string') return unresolved()
  const call = calls[0]
  const candidates = tail.filter(message => message.role === 'tool' && message.toolCallId === call.id && message.source?.callId === call.id)
  const currentStep = activeStepKey(mode)
  if (candidates.length !== 1 || currentStep === undefined || !mode.agent.session.readEvents) return unresolved()
  const result = candidates[0]
  let events
  try {
    events = await mode.agent.session.readEvents(mode.position.openTurnStartSeq, currentStep)
  } catch {
    return unresolved()
  }
  const outer = parsePtcCall(call)
  const durable = events.filter(event => event.type === 'tool/result' && event.data.message.toolCallId === call.id)
  if (durable.length !== 1 || durable[0].data.message.id !== result.id) return unresolved()
  const resultEvent = durable[0]
  let outcome
  if (outer) {
    outcome = readPtcResult(events, call, result)
  } else {
    const loggedCalls = events.filter(event => event.type === 'tool/call' && event.data.callId === call.id)
    const actual = loggedCalls[0]
    if (loggedCalls.length === 1 && actual.data.name === EXIT_PLAN && actual.data.arguments === call.arguments
      && actual.seq < resultEvent.seq && (!resultEvent.sourceEventSeqs
        || (resultEvent.sourceEventSeqs.length === 1 && resultEvent.sourceEventSeqs[0] === actual.seq))) {
      outcome = { ...resultEvent.data.message, error: resultEvent.data.error }
    }
  }
  if (!outcome) return unresolved()
  const text = plainText(outcome.content).trim()
  const plan = outer?.args.plan ?? readStructuredResult(call.arguments)?.plan
  if (outcome.isError === false && text === APPROVED) {
    if (!validPlan(plan)) return { kind: 'failed', resultId: result.id }
    const committed = events.findLast(event => event.type === 'plan/mode' && event.seq > resultEvent.seq)
    return { kind: 'approved', resultId: result.id, plan, committedExit: committed?.data.active === false }
  }
  if (outcome.isError === false && text === DISMISSED) return { kind: 'dismissed', resultId: result.id }
  if (outcome.error?.code === 'PLAN_REVISION_REQUESTED') {
    return { kind: 'revision', resultId: result.id, feedback: text.slice(0, MAX_REVIEW_FEEDBACK), plan: validPlan(plan) ? plan : undefined }
  }
  return { kind: 'failed', resultId: result.id }
}

export function reviewContinuation(mode, review) {
  if (review?.kind === 'approved') {
    if (mode.active !== false || mode.pending !== undefined || !review.committedExit) return { stop: APPROVAL_PENDING }
    return { prompt: ['DSH recorded user approval and confirmed that plan mode is inactive. Carry out this approved plan.', review.plan].filter(Boolean).join('\n\n') }
  }
  if (review?.kind === 'revision') {
    if (mode.active !== true || mode.pending !== undefined) return { stop: 'DSH изменил режим после ревью. Отправьте новый запрос, чтобы продолжить.' }
    return { prompt: ['DSH review returned requested revisions. Keep planning and submit an updated plan for review.', review.plan, review.feedback].filter(Boolean).join('\n\n') }
  }
  if (review?.kind === 'dismissed') return { stop: 'Ревью закрыто. Режим планирования остаётся активным.' }
  if (review?.kind === 'failed') return { stop: 'DSH не завершил ревью. Запросите новую версию плана или используйте `/plan off`.' }
  return {}
}

/** Forward only supported Host results and current context notices past the last response. */
export async function externalFollowUp(mode, messages, latest, reviewResultId, lastContextId) {
  const assistantIndex = messages.findLastIndex(message => message.role === 'assistant')
  const deliveredIndex = lastContextId === undefined ? -1 : messages.findIndex(message => message.id === lastContextId)
  const goalCalls = new Map((messages[assistantIndex]?.content ?? [])
    .filter(block => block.type === 'tool-call' && ['get_goal', 'update_goal'].includes(parsePtcCall(block)?.name ?? block.name))
    .map(block => [block.id, block]))
  const current = messages.slice(Math.max(assistantIndex, deliveredIndex) + 1)
    .filter(message => message !== latest && message.id !== reviewResultId)
    .filter(message => (message.role === 'tool' && goalCalls.has(message.toolCallId) && message.source?.callId === message.toolCallId)
      || (message.role === 'user' && ['action-cards', 'tool-goal'].includes(message.source?.kind)))
  const fragments = []
  let events
  let lastId = lastContextId
  for (const message of current.slice(-8)) {
    const call = goalCalls.get(message.toolCallId)
    let content = message.content
    if (call && parsePtcCall(call)) {
      const step = activeStepKey(mode)
      if (step === undefined || !mode.agent.session.readEvents) continue
      events ??= await mode.agent.session.readEvents(mode.position.openTurnStartSeq, step).catch(() => [])
      const nested = readPtcResult(events, call, message)
      if (!nested) continue
      content = nested.content
    }
    const text = plainText(content).slice(0, 4_000)
    if (text) fragments.push(`[DSH context data] ${text}`)
    lastId = message.id
  }
  return { text: fragments.join('\n\n'), lastId }
}
