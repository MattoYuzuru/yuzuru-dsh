// A scripted stand-in for `agy acp`: newline JSON-RPC over stdio with the
// shapes Antigravity CLI 1.5.25 produces. Every prompt it receives and every
// permission decision it gets back is appended to $FAKE_AGY_LOG for the test.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const MODELS = [
  { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
  { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
  { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
]
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const log = entry => appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(entry)}\n`)
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
let nextId = 100
const pending = new Map()

async function request(method, params) {
  const id = nextId++
  send({ jsonrpc: '2.0', id, method, params })
  return new Promise((resolve) => pending.set(id, resolve))
}

const lines = createInterface({ input: process.stdin })
let sessionId

for await (const line of lines) {
  if (line.trim() === '') continue
  const message = JSON.parse(line)
  if (message.id !== undefined && message.method === undefined) {
    // The client answered our permission request.
    pending.get(message.id)?.(message.result ?? message.error)
    pending.delete(message.id)
    continue
  }
  const { id, method, params = {} } = message
  switch (method) {
    case 'initialize':
      send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-agy', version: '0' } } })
      break
    case 'session/new':
      sessionId = `fake-${nextId++}`
      send({ jsonrpc: '2.0', id, result: { sessionId, models: { availableModels: MODELS, currentModelId: MODELS[0].modelId } } })
      break
    case 'session/set_model':
      log({ method, params })
      if (params.modelId === 'gemini-unknown') send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown model ID: ${params.modelId}` } })
      else send({ jsonrpc: '2.0', id, result: {} })
      break
    case 'session/close':
      send({ jsonrpc: '2.0', id, result: {} })
      break
    case 'session/prompt':
      // Runs beside the line loop: the loop must stay free to read our permission answer.
      void runPrompt(id, params)
      break
    default:
      if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
}

async function runPrompt(id, params) {
  {
    {
      log({ method: 'session/prompt', prompt: params.prompt })
      const update = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update } })
      update({ sessionUpdate: 'usage_update', used: 0, size: 1048576 })
      await sleep(5)
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking about it. ' } })
      update({ sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'run_command', args: { CommandLine: 'ls -la' }, status: 'in_progress', kind: 'execute', title: 'ls -la' })
      const answer = await request('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'call_1', name: 'run_command', args: { CommandLine: 'ls -la' }, status: 'pending', kind: 'execute', title: 'ls -la' },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
      })
      log({ permission: answer })
      const allowed = answer?.outcome?.optionId === 'allow'
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', name: 'run_command', status: allowed ? 'completed' : 'failed', kind: 'execute', title: 'ls -la' })
      if (params.prompt[0]?.text?.startsWith('[Context from DeepSeek Harness]')) {
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Noted the earlier conversation. ' } })
      }
      if (params.prompt.some(block => block.type === 'image')) {
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Image received. ' } })
      }
      const silent = params.prompt.some(block => block.type === 'text' && block.text.includes('SILENT'))
      await sleep(5)
      if (silent) {
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } })
        return
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? 'Done, ' : 'Denied, ' } })
      await sleep(5)
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `listing ${params.prompt.length} block(s).` } })
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 40, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 195 } },
      })
  }
  }
}
process.exit(0)
