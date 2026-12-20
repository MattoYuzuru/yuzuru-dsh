#!/usr/bin/env node
/** Deterministic fake ACP agent for unit/integration/E2E testing. */
import readline from 'node:readline'

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const useConfigOptions = process.env.FAKE_ACP_CONFIG_OPTIONS === '1'
let currentModel = useConfigOptions ? 'opencode/big-pickle' : 'gemini-4-neon-high'
let sessionCounter = 0
let lastMcpServers = []
let reqIdCounter = 1000
const pendingServerReqs = new Map()

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

function sendServerRequest(method, params) {
  const id = reqIdCounter++
  return new Promise((resolve) => {
    pendingServerReqs.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}

rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)

  // Handle responses to our server requests (e.g. session/request_permission)
  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingServerReqs.get(msg.id)
    if (resolver) {
      pendingServerReqs.delete(msg.id)
      resolver(msg.result ?? msg.error)
    }
    return
  }

  if (msg.method === 'initialize') {
    if (process.env.FAKE_ACP_FAIL_INIT === '1') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'init failed' } })
      return
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, pid: process.pid } })
    return
  }
  if (msg.method === 'session/new') {
    if (process.env.FAKE_ACP_FAIL_SESSION_NEW === '1') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'session/new boom' } })
      return
    }
    if (process.env.FAKE_ACP_HANG_SESSION_NEW === '1') {
      // Intentionally hang until aborted/killed to test zero-zombie teardown.
      return
    }
    const sid = `fake-acp-${++sessionCounter}`
    lastMcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : []
    if (useConfigOptions) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: sid,
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'opencode/big-pickle',
              options: [
                { value: 'opencode/big-pickle', name: 'opencode/Big Pickle', description: 'Flagship OpenCode model' },
                { value: 'opencode/deepseek-v4.1-flash-free', name: 'opencode/DeepSeek V4.1 Flash Free' },
              ],
            },
          ],
        },
      })
      return
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        models: {
          availableModels: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
          ],
        },
      },
    })
    return
  }
  if (msg.method === 'session/set_model') {
    if (useConfigOptions) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
      return
    }
    currentModel = msg.params?.modelId ?? currentModel
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model' && msg.params?.value) {
      currentModel = msg.params.value
    }
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (msg.method === 'session/prompt') {
    const promptArr = Array.isArray(msg.params?.prompt) ? msg.params.prompt : []
    const text = promptArr.filter(b => b.type === 'text').map(b => b.text).join('\n')
    const sendUpdate = update => send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: msg.params?.sessionId, update },
    })

    if (text.includes('TRIGGER_CRASH')) {
      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'Deep thinking before crash...' } })
      process.stderr.write('FATAL: upstream gRPC stream reset (DEADLINE_EXCEEDED)\n')
      setTimeout(() => process.exit(42), 15)
      return
    }

    if (text.includes('TRIGGER_RPC_ERROR')) {
      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'Thinking before RPC error...' } })
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: 'Internal error', data: { details: 'DEADLINE_EXCEEDED: backend stream timed out' } },
      })
      return
    }

    if (text.includes('TRIGGER_MAX_TURN_REQUESTS')) {
      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'Ran many steps.' } })
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Partial answer before step limit.' } })
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'max_turn_requests', usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } },
      })
      return
    }

    if (text.includes('TRIGGER_PERMISSION')) {
      void sendServerRequest('session/request_permission', {
        sessionId: msg.params?.sessionId,
        toolCall: { toolCallId: 'perm_1', name: 'bash', title: 'Run rm -rf /tmp/test', kind: 'execute', rawInput: { cmd: 'echo hi' } },
        options: [
          { optionId: 'opt_allow', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'opt_reject', kind: 'reject_once', name: 'Reject' },
        ],
      }).then((permRes) => {
        sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: `PERM_RESULT:${JSON.stringify(permRes?.outcome ?? permRes)}` } })
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } },
        })
      })
      return
    }

    if (text.includes('TRIGGER_SUBAGENT_STRUCTURED')) {
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: [{ text: 'Array ' }, { text: 'chunk.' }] })
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } },
      })
      return
    }

    if (text.includes('TRIGGER_PID_SLOW:')) {
      const delayMs = Number(text.split('TRIGGER_PID_SLOW:')[1].trim()) || 180
      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: `pid=${process.pid}` } })
      setTimeout(() => {
        sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: `PID_OK:${process.pid}:CWD=${process.cwd()}` } })
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 6, outputTokens: 6, totalTokens: 12 } },
        })
      }, delayMs)
      return
    }

    if (text.includes('TRIGGER_RELOAD_PERM_AFTER:')) {
      const delayMs = Number(text.split('TRIGGER_RELOAD_PERM_AFTER:')[1].trim()) || 120
      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: `pid=${process.pid}` } })
      setTimeout(() => {
        void sendServerRequest('session/request_permission', {
          sessionId: msg.params?.sessionId,
          toolCall: { toolCallId: 'perm_reload', name: 'write_file', title: 'Write file', kind: 'edit' },
          options: [
            { optionId: 'opt_allow', kind: 'allow_once', name: 'Allow' },
            { optionId: 'opt_reject', kind: 'reject_once', name: 'Reject' },
          ],
        }).then((permRes) => {
          sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: `RELOAD_PERM:${process.pid}:${JSON.stringify(permRes?.outcome ?? permRes)}` } })
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } },
          })
        })
      }, delayMs)
      return
    }

    if (text.includes('TRIGGER_INTERLEAVED')) {
      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'Step one thought.' } })
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_1',
        name: 'read_file',
        title: 'Read index.js',
        rawInput: { Path: '/repo/index.js' },
        status: 'in_progress',
      })
      sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_1',
        status: 'completed',
      })
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Checked index.js. ' } })
      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'Step two thought.' } })
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_2',
        name: 'run_command',
        title: 'npm test',
        rawInput: { CommandLine: 'npm test' },
        status: 'in_progress',
      })
      sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_2',
        status: 'failed',
        rawOutput: { error: 'sandbox blocked loopback' },
      })
      sendUpdate({
        sessionUpdate: 'plan',
        entries: [{ status: 'completed', content: 'Inspect index.js' }, { status: 'in_progress', content: 'Fix issue' }],
      })
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Done with analysis.' } })
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 } },
      })
      return
    }

    if (text.includes('TRIGGER_SLOW:')) {
      const label = text.split('TRIGGER_SLOW:')[1].trim()
      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: `slow-think(${label})` } })
      setTimeout(() => {
        sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: `SLOW_OK(${label})` } })
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } },
        })
      }, 60)
      return
    }

    if (text.includes('TRIGGER_MCP_ECHO')) {
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: `MCP_SERVERS:${JSON.stringify(lastMcpServers)}` } })
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 4, totalTokens: 8 } },
      })
      return
    }

    sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: `thinking(${currentModel})` } })
    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: `ACP[${currentModel}]: ${text}` } })
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } },
    })
    return
  }
  if (msg.method === 'session/close') {
    process.exit(0)
  }
})
