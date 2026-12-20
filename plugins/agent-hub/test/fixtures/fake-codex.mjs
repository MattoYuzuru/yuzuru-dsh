#!/usr/bin/env node
/** Deterministic fake Codex CLI (`login`, `login status`, `app-server --stdio`) for unit/integration/E2E testing. */
import { existsSync, writeFileSync } from 'node:fs'
import readline from 'node:readline'

const args = process.argv.slice(2)
const authFile = process.env.FAKE_CODEX_AUTH_FILE

if (args[0] === 'login' && args[1] === 'status') {
  const delayMs = Number(process.env.FAKE_CODEX_STATUS_DELAY_MS ?? 0)
  const finish = () => {
    const loggedIn = !authFile || existsSync(authFile)
    const useStderr = process.env.FAKE_CODEX_STATUS_STDERR === '1'
    const out = useStderr ? process.stderr : process.stdout
    if (loggedIn) {
      out.write('Logged in using ChatGPT\n')
      process.exit(0)
    } else {
      out.write('Not logged in\n')
      process.exit(1)
    }
  }
  if (delayMs > 0) setTimeout(finish, delayMs)
  else finish()
} else if (args[0] === 'login') {
  const delayMs = Number(process.env.FAKE_CODEX_LOGIN_DELAY_MS ?? 120)
  const skipWrite = process.env.FAKE_CODEX_LOGIN_NO_AUTH === '1'
  const urlLine = process.env.FAKE_CODEX_ANSI_URL === '1'
    ? 'Opening browser: \x1B[36mhttps://auth.openai.example/authorize?state=test\x1B[0m.\nCode: \x1B[1mABCD-1234\x1B[0m\n'
    : 'Opening browser: https://auth.openai.example/authorize?state=test\n'
  process.stdout.write(urlLine)
  const timer = setTimeout(() => {
    if (authFile && !skipWrite) writeFileSync(authFile, 'ok\n', 'utf8')
    process.stdout.write('Successfully logged in!\n')
    process.exit(0)
  }, delayMs)
  process.on('SIGTERM', () => {
    clearTimeout(timer)
    process.exit(143)
  })
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  let activeModel = 'gpt-6.2-sol'
  let lastThreadStart = null
  let reqIdCounter = 2000
  // Real Codex turn ids are unique (UUIDv7); never reuse one across turns.
  let turnSeq = 0
  const pendingReqs = new Map()

  const PAGE_1 = [
    {
      id: 'gpt-6.2-sol',
      model: 'gpt-6.2-sol',
      displayName: 'GPT-6.2-Sol',
      description: 'Fast, go-to model for coding and everyday work.',
      hidden: false,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low' },
        { reasoningEffort: 'medium' },
        { reasoningEffort: 'high' },
        { reasoningEffort: 'xhigh' },
        { reasoningEffort: 'max' },
        { reasoningEffort: 'ultra' },
      ],
      inputModalities: ['text', 'image'],
    },
    {
      id: 'gpt-5.6-sol',
      model: 'gpt-5.6-sol',
      displayName: 'GPT-5.6-Sol',
      hidden: true,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
      inputModalities: ['text', 'image'],
    },
  ]

  const PAGE_2 = [
    {
      id: 'gpt-6.2-astra',
      model: 'gpt-6.2-astra',
      displayName: 'GPT-6.2-Astra',
      description: 'Compact coding specialist.',
      hidden: false,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low' },
        { reasoningEffort: 'medium' },
        { reasoningEffort: 'high' },
        { reasoningEffort: 'xhigh' },
        { reasoningEffort: 'max' },
        { reasoningEffort: 'ultra' },
      ],
      inputModalities: ['text', 'image'],
    },
  ]

  function send(obj) {
    process.stdout.write(`${JSON.stringify(obj)}\n`)
  }

  function sendServerRequest(method, params) {
    const id = reqIdCounter++
    return new Promise((resolve) => {
      pendingReqs.set(id, resolve)
      send({ jsonrpc: '2.0', id, method, params })
    })
  }

  rl.on('line', (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line)

    if (msg.id !== undefined && msg.method === undefined) {
      const resolver = pendingReqs.get(msg.id)
      if (resolver) {
        pendingReqs.delete(msg.id)
        resolver(msg.result ?? msg.error)
      }
      return
    }

    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake-codex', pid: process.pid } } })
      return
    }
    if (msg.method === 'model/list') {
      if (process.env.FAKE_CODEX_PAGINATE === '1') {
        if (!msg.params?.cursor) {
          send({ jsonrpc: '2.0', id: msg.id, result: { data: PAGE_1, nextCursor: 'page-2' } })
        } else {
          send({ jsonrpc: '2.0', id: msg.id, result: { data: PAGE_2, nextCursor: null } })
        }
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: { data: [...PAGE_1, ...PAGE_2], nextCursor: null } })
      }
      return
    }
    if (msg.method === 'thread/start') {
      if (process.env.FAKE_CODEX_FAIL_THREAD_START === '1') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'thread/start boom' } })
        return
      }
      if (process.env.FAKE_CODEX_HANG_THREAD_START === '1') {
        return
      }
      lastThreadStart = msg.params ?? {}
      activeModel = msg.params?.model || activeModel
      send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: `thr-${process.pid}`, ephemeral: Boolean(msg.params?.ephemeral) } } })
      return
    }
    if (msg.method === 'turn/start') {
      const model = msg.params?.model || activeModel
      const effort = msg.params?.effort
      const inputArr = Array.isArray(msg.params?.input) ? msg.params.input : []
      const text = inputArr.filter(i => i.type === 'text').map(i => i.text).join('\n')
      const images = inputArr.filter(i => i.type === 'image' || i.type === 'localImage')
      const thinkTag = effort ? `${model}|effort=${effort}` : model
      const turnId = `turn-${++turnSeq}-p${process.pid}`

      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })

      if (text.includes('TRIGGER_CRASH_NOW')) {
        process.stderr.write('FATAL: codex worker segfault\n')
        setTimeout(() => process.exit(139), 10)
        return
      }

      if (text.includes('TRIGGER_ECHO_SECURITY')) {
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { delta: `SECURITY:${JSON.stringify({ pid: process.pid, threadStart: lastThreadStart, images })}` },
        })
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
        return
      }

      if (text.includes('TRIGGER_APPROVAL')) {
        void sendServerRequest('item/commandExecution/requestApproval', {
          command: 'npm run deploy',
          cwd: lastThreadStart?.cwd,
          reason: 'Execute command outside sandbox',
          availableDecisions: ['accept', 'decline', 'cancel'],
        }).then((resp) => {
          send({
            jsonrpc: '2.0',
            method: 'item/agentMessage/delta',
            params: { delta: `CODEX_APPROVAL:${JSON.stringify(resp)}` },
          })
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
        })
        return
      }

      if (text.includes('TRIGGER_SLOW:')) {
        const label = text.split('TRIGGER_SLOW:').pop().trim()
        send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { delta: `slow(${label},pid=${process.pid})` } })
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: `CODEX_SLOW(${label},pid=${process.pid})` } })
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
        }, 80)
        return
      }

      if (text.includes('TRIGGER_RICH_ITEMS')) {
        send({
          jsonrpc: '2.0',
          method: 'item/started',
          params: { item: { id: 'cmd_1', type: 'commandExecution', command: 'npm test' } },
        })
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: { item: { id: 'cmd_1', type: 'commandExecution', command: 'npm test', exitCode: 0, durationMs: 2500 } },
        })
        send({
          jsonrpc: '2.0',
          method: 'item/started',
          params: { item: { id: 'fc_1', type: 'fileChange', changes: [{ path: 'index.js' }, { path: 'core/policy.js' }] } },
        })
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: { item: { id: 'fc_1', type: 'fileChange', status: 'completed', changes: [{ path: 'index.js' }, { path: 'core/policy.js' }] } },
        })
        send({
          jsonrpc: '2.0',
          method: 'thread/tokenUsage/updated',
          params: {
            tokenUsage: {
              last: { inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 10, outputTokens: 25, reasoningOutputTokens: 8, totalTokens: 125 },
            },
          },
        })
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'RICH_OK' } })
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
        return
      }

      if (text.includes('TRIGGER_ITEMIZED')) {
        send({ jsonrpc: '2.0', method: 'item/started', params: { turnId, item: { id: 'msg_a', type: 'agentMessage' } } })
        send({ jsonrpc: '2.0', method: 'item/started', params: { turnId, item: { id: 'msg_b', type: 'agentMessage' } } })
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_a', delta: 'Alpha ' } })
        send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { turnId, delta: 'itemized-think' } })
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_b', delta: 'Beta ' } })
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_a', delta: 'one.' } })
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_b', delta: 'two.' } })
        // B completes first while A is still streaming; a late A delta follows completion.
        send({ jsonrpc: '2.0', method: 'item/completed', params: { turnId, item: { id: 'msg_b', type: 'agentMessage', text: 'Beta two.' } } })
        send({
          jsonrpc: '2.0',
          method: 'thread/tokenUsage/updated',
          params: {
            turnId,
            tokenUsage: {
              total: { inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 5, outputTokens: 30, reasoningOutputTokens: 10, totalTokens: 130 },
              last: { inputTokens: 60, cachedInputTokens: 20, outputTokens: 12, reasoningOutputTokens: 4, totalTokens: 72 },
            },
          },
        })
        send({ jsonrpc: '2.0', method: 'item/completed', params: { turnId, item: { id: 'msg_a', type: 'agentMessage', text: 'Alpha one.' } } })
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_a', delta: 'LATE' } })
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
        return
      }

      send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { delta: `codex-think(${thinkTag})` } })
      if (text.includes('TRIGGER_WEB_AND_MCP')) {
        send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { type: 'webSearch', query: 'node 22 release notes' } } })
        send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { type: 'mcpToolCall', server: 'dsh-web-smart', tool: 'smart_web_extract' } } })
      }
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: `CODEX[${model}]: ${text}` } })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed', usage: { inputTokens: 11, outputTokens: 7 } } } })
    }
  })
}
