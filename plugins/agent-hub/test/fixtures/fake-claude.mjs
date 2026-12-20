#!/usr/bin/env node
/**
 * Deterministic fake Claude Code CLI fixture supporting:
 *  - `auth status` (plain text & JSON)
 *  - `--input-format stream-json` control_request (`initialize`) AND multimodal user messages
 *  - stdin plain-text prompts (with argv fallback for legacy invocations)
 *  - `--include-partial-messages` (`stream_event` deltas + `assistant` + `user`/`tool_result` + `result`)
 *  - `--resume` failure simulation, early-exit EPIPE simulation, non-zero exit after partial text, and `--mcp-config` echo
 */
import { readFileSync } from 'node:fs'
import readline from 'node:readline'

const args = process.argv.slice(2)

if (args[0] === 'auth' && args[1] === 'status') {
  const delayMs = Number(process.env.FAKE_CLAUDE_AUTH_DELAY_MS ?? 0)
  const reply = () => {
    if (process.env.FAKE_CLAUDE_AUTH_JSON === '1') {
      const loggedIn = process.env.FAKE_CLAUDE_LOGGED_OUT !== '1'
      console.log(JSON.stringify({
        loggedIn,
        authMethod: loggedIn ? 'claude.ai' : 'none',
        apiProvider: 'firstParty',
        analyticsDisabled: false,
      }))
      process.exit(loggedIn ? 0 : 1)
    }
    console.log('Logged in as test@example.com (Claude Max)')
    process.exit(0)
  }
  if (delayMs > 0) setTimeout(reply, delayMs)
  else reply()
} else if (process.env.FAKE_CLAUDE_EARLY_EXIT === '1') {
  process.stderr.write('Simulated early CLI exit before reading stdin\n')
  process.exit(2)
} else {
  const inputFmtIdx = args.indexOf('--input-format')
  const isStreamJsonIn = inputFmtIdx >= 0 && args[inputFmtIdx + 1] === 'stream-json'
  const includePartial = args.includes('--include-partial-messages')
  const modelIdx = args.indexOf('--model')
  const model = modelIdx >= 0 ? args[modelIdx + 1] : 'claude-sonnet-5-5'
  const effortIdx = args.indexOf('--effort')
  const effort = effortIdx >= 0 ? args[effortIdx + 1] : null
  const resumeIdx = args.indexOf('--resume')
  const resumed = resumeIdx >= 0 ? args[resumeIdx + 1] : null
  const permIdx = args.indexOf('--permission-mode')
  const permMode = permIdx >= 0 ? args[permIdx + 1] : null
  const mcpIdx = args.indexOf('--mcp-config')
  const mcpPath = mcpIdx >= 0 ? args[mcpIdx + 1] : null

  const emitResponse = (prompt, images = []) => {
    if (resumed && process.env.FAKE_CLAUDE_FAIL_RESUME === '1') {
      process.stderr.write(`Session ${resumed} not found\n`)
      console.log(JSON.stringify({
        type: 'result',
        is_error: true,
        result: `No conversation found with session ID: ${resumed}`,
      }))
      process.exit(1)
    }

    const sid = resumed || process.env.FAKE_CLAUDE_SESSION_ID || 'claude-sess-42'
    const thinkLabel = effort ? `${model}|effort=${effort}` : model
    let extra = ''
    if (prompt.includes('TRIGGER_ECHO_META')) {
      const mcpContent = mcpPath ? JSON.parse(readFileSync(mcpPath, 'utf8')) : null
      extra = ` META:${JSON.stringify({ argv: args, permMode, images: images.length, mcp: mcpContent })}`
    }

    const answer = `CLAUDE[${model}|${resumed ? 'resumed' : 'new'}]: ${prompt}${extra}`

    if (prompt.includes('TRIGGER_CRASH_AFTER_PARTIAL')) {
      console.log(JSON.stringify({
        type: 'stream_event',
        session_id: sid,
        event: { type: 'message_start', message: { id: 'msg_partial' } },
      }))
      console.log(JSON.stringify({
        type: 'stream_event',
        session_id: sid,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Halfway answer...' } },
      }))
      process.stderr.write('FATAL: upstream stream terminated unexpectedly\n')
      process.exit(17)
    }

    if (includePartial && prompt.includes('TRIGGER_PARTIAL_TOOL')) {
      // Step 1: thinking delta + tool_use
      console.log(JSON.stringify({
        type: 'stream_event',
        session_id: sid,
        event: { type: 'message_start', message: { id: 'msg_1' } },
      }))
      console.log(JSON.stringify({
        type: 'stream_event',
        session_id: sid,
        event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Checking ' } },
      }))
      console.log(JSON.stringify({
        type: 'stream_event',
        session_id: sid,
        event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'files.' } },
      }))
      console.log(JSON.stringify({
        type: 'assistant',
        session_id: sid,
        message: {
          id: 'msg_1',
          content: [
            { type: 'thinking', thinking: 'Checking files.' },
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'index.js' } },
          ],
        },
      }))
      console.log(JSON.stringify({
        type: 'user',
        session_id: sid,
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu_1', is_error: false, content: 'ok' },
          ],
        },
      }))
      // Step 2: text delta + finalized assistant (must NOT duplicate!)
      console.log(JSON.stringify({
        type: 'stream_event',
        session_id: sid,
        event: { type: 'message_start', message: { id: 'msg_2' } },
      }))
      console.log(JSON.stringify({
        type: 'stream_event',
        session_id: sid,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Part A ' } },
      }))
      console.log(JSON.stringify({
        type: 'stream_event',
        session_id: sid,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Part B' } },
      }))
      console.log(JSON.stringify({
        type: 'assistant',
        session_id: sid,
        message: {
          id: 'msg_2',
          content: [
            { type: 'text', text: 'Part A Part B' },
          ],
        },
      }))
      // Emit final result WITHOUT trailing newline to verify EOF flush!
      process.stdout.write(JSON.stringify({
        type: 'result',
        session_id: sid,
        is_error: false,
        result: 'Part A Part B',
        usage: { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 5 },
      }))
      process.exit(0)
    }

    console.log(JSON.stringify({
      type: 'assistant',
      session_id: sid,
      message: {
        id: 'msg_single',
        content: [
          { type: 'thinking', thinking: `claude-thinking(${thinkLabel})` },
          { type: 'text', text: answer },
        ],
      },
    }))
    console.log(JSON.stringify({
      type: 'result',
      session_id: sid,
      is_error: false,
      result: answer,
      usage: { input_tokens: 15, output_tokens: 9 },
    }))
    process.exit(0)
  }

  if (isStreamJsonIn) {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
    rl.on('line', (line) => {
      if (!line.trim()) return
      const msg = JSON.parse(line)
      if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
        process.stdout.write(`${JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: msg.request_id,
            response: {
              models: [
                {
                  value: 'default',
                  resolvedModel: 'claude-opus-5-5',
                  displayName: 'Default (recommended)',
                  description: 'Use the default model (currently Opus 5.5)',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                },
                {
                  value: 'opus',
                  resolvedModel: 'claude-opus-5-5',
                  displayName: 'Opus',
                  description: 'Opus 5.5 · Best for everyday, complex tasks',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                },
                {
                  value: 'claude-fable-5-2[1m]',
                  resolvedModel: 'claude-fable-5-2[1m]',
                  displayName: 'Fable',
                  description: 'Fable 5.2 · Most capable for longest-running tasks',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                },
                {
                  value: 'sonnet',
                  resolvedModel: 'claude-sonnet-5-5',
                  displayName: 'Sonnet',
                  description: 'Sonnet 5.5 · Efficient for routine tasks',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                },
                {
                  value: 'haiku',
                  resolvedModel: 'claude-haiku-4-5-20251001',
                  displayName: 'Haiku',
                  description: 'Haiku 4.5 · Fastest for quick answers',
                },
              ],
            },
          },
        })}\n`)
      } else if (msg.type === 'user') {
        const blocks = Array.isArray(msg.message?.content) ? msg.message.content : []
        const prompt = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
        const images = blocks.filter(b => b.type === 'image')
        rl.close()
        emitResponse(prompt, images)
      }
    })
  } else {
    let stdinText = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { stdinText += chunk })
    process.stdin.on('end', () => {
      emitResponse(stdinText)
    })
  }
}
