import { isDeepStrictEqual } from 'node:util'
import { getService } from './policy.js'
import { systemSection } from './prompt.js'

const RUN_CODE = 'run_code'
const MAX_CALL_JSON = 200_000
const BRIDGED_TOOLS = new Set(['exit_plan_mode', 'get_goal', 'update_goal'])
const PTC_ONLY = '`run_code` is the only tool you can call directly — a tool call naming any other tool fails. Reach every tool the SDK declares below from inside the program.'
const SDK_SIGNATURE = '[K in ToolName]: (args: ToolArgsMap[K]) => Promise<ToolOutputMap[K]>;'
const PREFIX = 'DSH: '
const auditedSessions = new WeakMap()
const SCRIPT_DESCRIPTION = "The TypeScript program to execute, following this tool's execution instructions."
const FUNCTION_DESCRIPTION = 'The program: the body of an async TypeScript function.'

function ptcRuntime(ctx, agent) {
  return getService(agent.ctx ?? ctx, 'ptcRuntime') ?? getService(ctx, 'ptcRuntime')
}

/** A retained PTC process may contain stored code from a different route. */
export async function ptcSessionReady(ctx, agent) {
  const runtime = agent && ptcRuntime(ctx, agent)
  if (!runtime || runtime.language !== 'typescript' || runtime.isolation !== 'process') return false
  if (runtime.retainsState === false) return true
  if (runtime.retainsState !== true) return false
  const session = agent.session
  if (!Number.isSafeInteger(session.firstLifecycleSeq) || !Number.isSafeInteger(session.seq) || !session.readEvents) return false
  try {
    const previous = auditedSessions.get(session)
    const cursor = previous?.runtime === runtime ? previous : { from: session.firstLifecycleSeq, clean: true }
    if (!cursor.clean) return false
    const to = session.seq
    const events = await session.readEvents(cursor.from, to)
    const clean = events.every(event => event.type !== 'tool/call' || BRIDGED_TOOLS.has(event.data.name)
      || (event.data.name === RUN_CODE && parsePtcCall(event.data)))
    const newest = auditedSessions.get(session)
    if (!clean || newest?.runtime !== runtime || (newest.clean && newest.from <= to)) {
      auditedSessions.set(session, { runtime, from: to, clean })
    }
    return clean && auditedSessions.get(session)?.clean === true
  } catch {
    return false
  }
}

function sdkMember(sdk, declaration, name) {
  const scope = new RegExp(`^interface ${declaration} \\{\\n([\\s\\S]*?)^\\}`, 'm').exec(sdk)?.[1]
  if (!scope) return undefined
  const text = scope.replace(/\/\*\*[\s\S]*?\*\//g, '')
  const members = [...text.matchAll(/^ {2}([A-Za-z_$][A-Za-z0-9_$]*|"(?:[^"\\]|\\.)*"): /gm)]
  const matching = members.filter(match => match[1] === name)
  if (matching.length !== 1) return undefined
  const start = matching[0]
  const end = members.find(match => match.index > start.index)?.index ?? text.length
  return text.slice(start.index + start[0].length, end).trim().replace(/\s+/g, ' ')
}

/** Confirm a scoped native PTC root and its named SDK declaration in this exact request. */
export function ptcToolDeclared(ctx, agent, options, name, { args, output }) {
  if (!agent || !BRIDGED_TOOLS.has(name) || options.tools?.length !== 1 || options.tools[0].name !== RUN_CODE) return false
  const tool = options.tools[0]
  const schema = tool.parameters
  if (!tool.description?.startsWith('Execute a TypeScript program against the available tools.')
    || schema?.type !== 'object' || schema.required?.length !== 2
    || !schema.required.includes('code') || !schema.required.includes('description')
    || schema.properties?.code?.type !== 'string' || schema.properties.description?.type !== 'string') return false
  if (systemSection(options.messages, 'tools:ptc-only') !== PTC_ONLY) return false
  const sdk = systemSection(options.messages, 'tools:sdk')
  if (!sdk?.includes(SDK_SIGNATURE) || !args.test(sdkMember(sdk, 'ToolArgsMap', name) ?? '')
    || !output.test(sdkMember(sdk, 'ToolOutputMap', name) ?? '')) return false
  try {
    const runtime = ptcRuntime(ctx, agent)
    if (runtime?.language !== 'typescript' || runtime.isolation !== 'process') return false
    const format = runtime.programFormat
    const codeDescription = format === 'function-body' ? FUNCTION_DESCRIPTION : format === 'scoped-repl' ? SCRIPT_DESCRIPTION : undefined
    if (!codeDescription || schema.properties.code.description !== codeDescription) return false
    const tools = getService(agent.ctx ?? ctx, 'tools') ?? getService(ctx, 'tools')
    const registered = tools?.get?.(RUN_CODE, agent)
    return registered?.name === RUN_CODE && registered.description === tool.description
      && isDeepStrictEqual(registered.parameters, schema)
  } catch {
    return false
  }
}

function codeParts(name) {
  const key = JSON.stringify(name)
  return [
    `try { inspect(await tools[${key}](`,
    `)) } catch (error) { if (!(error instanceof ToolCallError) || error.toolName !== ${key}) throw error }`,
  ]
}

/** Synthesize an SDK call from checked arguments. No model-supplied program is accepted. */
export function makePtcCall(name, args) {
  if (!BRIDGED_TOOLS.has(name)) return undefined
  const [before, after] = codeParts(name)
  if (!args || Object.values(args).some(value => !['string', 'number', 'boolean'].includes(typeof value)) || Object.hasOwn(args, '__proto__')) return undefined
  const code = `${before}${JSON.stringify(args)}${after}`
  const argumentsJson = JSON.stringify({ code, description: `${PREFIX}${name}` })
  if (argumentsJson.length <= MAX_CALL_JSON) return { name: RUN_CODE, argumentsJson }
}

/** Recognize only the canonical program emitted by this bridge. */
export function parsePtcCall(call) {
  if (call.name !== RUN_CODE || typeof call.arguments !== 'string' || call.arguments.length > MAX_CALL_JSON) return undefined
  try {
    const { code, description } = JSON.parse(call.arguments)
    const name = typeof description === 'string' && description.startsWith(PREFIX) ? description.slice(PREFIX.length) : undefined
    if (!BRIDGED_TOOLS.has(name) || typeof code !== 'string') return undefined
    const [before, after] = codeParts(name)
    if (!code.startsWith(before) || !code.endsWith(after)) return undefined
    const args = JSON.parse(code.slice(before.length, -after.length))
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
    if (makePtcCall(name, args)?.argumentsJson === call.arguments) return { name, args }
  } catch {
    // Any differently shaped program is outside the bridge.
  }
}

/** Correlate one settled SDK call with its successful outer Host call and result. */
export function readPtcResult(events, outerCall, outerResultMessage) {
  const request = parsePtcCall(outerCall)
  if (!request) return undefined
  const run = events.filter(event => event.type === 'tool/call' && event.data.callId === outerCall.id)
  const results = events.filter(event => event.type === 'tool/result' && event.data.message.toolCallId === outerCall.id)
  const starts = events.filter(event => event.type === 'tool/ptc-dispatch-start' && event.data.rootCallId === outerCall.id)
  const settles = events.filter(event => event.type === 'tool/ptc-dispatch' && event.data.rootCallId === outerCall.id)
  if ([run, results, starts, settles].some(matches => matches.length !== 1)) return undefined
  const [call] = run
  const [result] = results
  const [start] = starts
  const [settled] = settles
  if (call.data.name !== RUN_CODE || call.data.arguments !== outerCall.arguments
    || result.data.message.id !== outerResultMessage.id || result.data.message.isError !== false
    || (result.sourceEventSeqs && (result.sourceEventSeqs.length !== 1 || result.sourceEventSeqs[0] !== call.seq))
    || !(call.seq < start.seq && start.seq < settled.seq && settled.seq < result.seq)) return undefined
  for (const { data } of [start, settled]) {
    if (data.parentCallId !== outerCall.id || data.subCallId !== `${outerCall.id}:ptc:1`
      || data.name !== request.name || !isDeepStrictEqual(data.arguments, request.args)) return undefined
  }
  return settled.data
}
