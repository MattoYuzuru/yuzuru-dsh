import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { AcpDriver } from '../core/driver-acp.js'
import { ClaudeCodeDriver, buildClaudeMcpConfig, sanitizeHeadlessPermissionMode } from '../core/driver-claude-code.js'
import { CodexDriver } from '../core/driver-codex.js'
import { OpenAiCompatDriver, buildGeminiThinkingConfig } from '../core/driver-openai-compat.js'
import { CliExecDriver } from '../core/driver-cli-exec.js'
import { JsonRpcClosedError, JsonRpcExitError, JsonRpcProtocolError, JsonRpcStdioConnection } from '../core/protocol-acp.js'
import { normalizeProvider } from '../core/schema.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixture = name => join(__dirname, 'fixtures', name)

/** Minimal DSH subprocess seam backed by Node `child_process.spawn`. */
function createSubprocessSeam() {
  return {
    async spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd || process.cwd(),
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: [
          spec.stdio?.stdin === 'pipe' ? 'pipe' : 'ignore',
          'pipe',
          'pipe',
        ],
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
      const collectStderr = spec.stdio?.stderr && typeof spec.stdio.stderr === 'object'
      return {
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

function createFakeCtx(credsMap = {}) {
  const subprocess = createSubprocessSeam()
  const events = []
  const credentials = {
    async resolve(ref) { return credsMap[ref] ? { value: credsMap[ref] } : undefined },
    async describe(ref) { return { configured: Boolean(credsMap[ref]), writable: true, masked: credsMap[ref] ? 'sk-***' : undefined } },
  }
  const services = { subprocess, credentials }
  return {
    subprocess,
    credentials,
    events,
    logger: { warn() {}, info() {} },
    emit(name, ...args) { events.push([name, ...args]) },
    get(k) { return services[k] },
  }
}

async function collectChunks(iterable) {
  const chunks = []
  for await (const c of iterable) chunks.push(c)
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  const reasoning = chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  const toolCalls = chunks.filter(c => c.type === 'block-end' && c.block?.type === 'tool-call').map(c => c.block)
  const finish = chunks.find(c => c.type === 'finish')
  const usage = chunks.find(c => c.type === 'usage')?.usage
  return { chunks, text, reasoning, toolCalls, finish, usage }
}

test('AcpDriver works in both orchestrator stream mode and subagent mode', async () => {
  const ctx = createFakeCtx()
  const cfg = normalizeProvider({
    id: 'test-acp',
    displayName: 'Test ACP',
    driver: 'acp',
    command: process.execPath,
    args: [fixture('fake-acp.mjs')],
  })
  const driver = new AcpDriver(ctx, cfg)
  try {
    const probe = await driver.probe()
    assert.equal(probe.ok, true)
    assert.equal(probe.status, 'connected')

    const res = await collectChunks(driver.stream({
      provider: 'test-acp',
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
      sessionId: 'sess-1',
      messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello acp' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    assert.match(res.reasoning, /thinking\(gemini-4-neon-low\)/)
    assert.equal(res.text, 'ACP[gemini-4-neon-low]: hello acp')
    assert.equal(res.usage.inputTokens, 12)

    const sub = await driver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'subtask acp' }],
      signal: new AbortController().signal,
    })
    const subRes = await sub.result
    assert.equal(subRes.stopReason, 'completed')
    assert.match(subRes.output[0].text, /subtask acp/)
  } finally {
    await driver.dispose()
  }
})

test('AcpDriver discovers models from modern ACP configOptions and switches via session/set_config_option', async () => {
  const ctx = createFakeCtx()
  const cfg = normalizeProvider({
    id: 'opencode',
    presetId: 'opencode',
    displayName: 'OpenCode',
    driver: 'acp',
    command: process.execPath,
    args: [fixture('fake-acp.mjs')],
    env: { FAKE_ACP_CONFIG_OPTIONS: '1' },
  })
  const driver = new AcpDriver(ctx, cfg)
  try {
    const probe = await driver.probe()
    assert.equal(probe.ok, true)
    assert.deepEqual(probe.models, ['opencode/big-pickle', 'opencode/deepseek-v4.1-flash-free'])
    assert.ok(ctx.events.some(([ev, id]) => ev === 'llm/models-updated' && id === 'opencode'))

    const res = await collectChunks(driver.stream({
      provider: 'opencode',
      model: 'opencode/deepseek-v4.1-flash-free',
      sessionId: 'sess-oc-1',
      messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello opencode' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    assert.equal(res.text, 'ACP[opencode/deepseek-v4.1-flash-free]: hello opencode')
  } finally {
    await driver.dispose()
  }
})

test('AcpDriver interleaves reasoning/text blocks chronologically, tracks toolCallId names/errors, and handles plan entries', async () => {
  const ctx = createFakeCtx()
  const cfg = normalizeProvider({
    id: 'antigravity',
    presetId: 'antigravity',
    displayName: 'Google Antigravity',
    driver: 'acp',
    command: process.execPath,
    args: [fixture('fake-acp.mjs')],
  })
  const driver = new AcpDriver(ctx, cfg)
  try {
    const res = await collectChunks(driver.stream({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 'sess-interleave',
      messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_INTERLEAVED' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')

    const ended = res.chunks.filter(c => c.type === 'block-end').map(c => ({ index: c.index, ...c.block }))
    assert.deepEqual(ended.map(b => [b.index, b.type]), [
      [0, 'reasoning'],
      [1, 'text'],
      [2, 'reasoning'],
      [3, 'text'],
    ])
    // Ensure block 0 was closed before block 1 started (chronological non-overlapping blocks).
    const end0Pos = res.chunks.findIndex(c => c.type === 'block-end' && c.index === 0)
    const start1Pos = res.chunks.findIndex(c => c.type === 'block-start' && c.index === 1)
    assert.ok(end0Pos >= 0 && start1Pos > end0Pos)

    // Tool names resolved via toolCallId and cleanly separated from thought prose.
    assert.match(ended[0].text, /Step one thought\.\n\n▶ Read index\.js \{"Path":"\/repo\/index\.js"\}\n✔ Read index\.js\n/)
    assert.equal(ended[1].text, 'Checked index.js. ')
    assert.match(ended[2].text, /Step two thought\.\n\n▶ npm test \{"CommandLine":"npm test"\}\n✘ npm test: sandbox blocked loopback\n\[plan\]\n  - \[completed\] Inspect index\.js\n  - \[in_progress\] Fix issue\n/)
    assert.equal(ended[3].text, 'Done with analysis.')
  } finally {
    await driver.dispose()
  }
})

test('AcpDriver preserves stderr on crash, surfaces JSON-RPC error.data, recovers cleanly after failure, and serializes concurrent turns', async () => {
  const ctx = createFakeCtx()
  const cfg = normalizeProvider({
    id: 'antigravity',
    presetId: 'antigravity',
    displayName: 'Google Antigravity',
    driver: 'acp',
    command: process.execPath,
    args: [fixture('fake-acp.mjs')],
  })
  const driver = new AcpDriver(ctx, cfg)
  try {
    // 1. Crash preserves exitCode and stderr instead of generic 'exited during the turn'.
    const crashed = await collectChunks(driver.stream({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 'sess-crash',
      messages: [{ id: 'c1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_CRASH' }] }],
    }))
    assert.equal(crashed.finish.reason.kind, 'error')
    assert.match(crashed.finish.reason.failure.message, /exit code 42/)
    assert.match(crashed.finish.reason.failure.message, /DEADLINE_EXCEEDED/)

    // 2. JSON-RPC -32603 error surfaces error.data details, marks session dirty, and next turn cleanly recovers with transcript.
    const rpcErr = await collectChunks(driver.stream({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 'sess-recover',
      messages: [{ id: 'r1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_RPC_ERROR' }] }],
    }))
    assert.equal(rpcErr.finish.reason.kind, 'error')
    assert.match(rpcErr.finish.reason.failure.message, /DEADLINE_EXCEEDED: backend stream timed out/)

    const recovered = await collectChunks(driver.stream({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 'sess-recover',
      messages: [
        { id: 'r1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first question' }] },
        { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
        { id: 'r2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'after error' }] },
      ],
    }))
    assert.equal(recovered.finish.reason.kind, 'stop')
    assert.match(recovered.text, /Previous conversation context/)
    assert.match(recovered.text, /after error/)

    // 3. max_turn_requests settles as max-tokens instead of crashing with UNKNOWN error.
    const maxSteps = await collectChunks(driver.stream({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 'sess-steps',
      messages: [{ id: 's1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_MAX_TURN_REQUESTS' }] }],
    }))
    assert.equal(maxSteps.finish.reason.kind, 'max-tokens')
    assert.match(maxSteps.reasoning, /reached remote turn step limit/)
    assert.equal(maxSteps.text, 'Partial answer before step limit.')

    // 4. Overlapping turns on the same sessionId serialize cleanly without dropping updates.
    const [first, second] = await Promise.all([
      collectChunks(driver.stream({
        provider: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        sessionId: 'sess-serial',
        messages: [{ id: 'p1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_SLOW:one' }] }],
      })),
      collectChunks(driver.stream({
        provider: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        sessionId: 'sess-serial',
        messages: [
          { id: 'p1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_SLOW:one' }] },
          { id: 'p2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_SLOW:two' }] },
        ],
      })),
    ])
    assert.equal(first.finish.reason.kind, 'stop')
    assert.equal(first.text, 'SLOW_OK(one)')
    assert.equal(second.finish.reason.kind, 'stop')
    assert.equal(second.text, 'SLOW_OK(two)')
  } finally {
    await driver.dispose()
  }
})

test('ClaudeCodeDriver supports stream-json, live initialize catalog, JSON auth status, session resume, and subagent runs', async () => {
  const ctx = createFakeCtx()
  const cfg = normalizeProvider({
    id: 'claude-code',
    presetId: 'claude-code',
    command: process.execPath,
    args: [fixture('fake-claude.mjs')],
    statusArgs: [fixture('fake-claude.mjs'), 'auth', 'status'],
    env: { FAKE_CLAUDE_AUTH_JSON: '1' },
  })
  const driver = new ClaudeCodeDriver(ctx, cfg)
  try {
    // JSON auth status includes `analyticsDisabled: false` alongside `loggedIn: true` — must succeed!
    const probe = await driver.probe()
    assert.equal(probe.ok, true)
    assert.match(probe.message, /Logged in/)
    assert.deepEqual(probe.models, ['opus', 'claude-fable-5-2[1m]', 'sonnet', 'haiku'])
    assert.ok(ctx.events.some(([ev, id]) => ev === 'llm/models-updated' && id === 'claude-code'))

    const turn1 = await collectChunks(driver.stream({
      provider: 'claude-code',
      model: 'opus',
      reasoningEffort: 'max',
      sessionId: 'sess-c1',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }],
    }))
    assert.equal(turn1.finish.reason.kind, 'stop')
    assert.match(turn1.reasoning, /claude-thinking\(opus\|effort=max\)/)
    assert.equal(turn1.text, 'CLAUDE[opus|new]: first')

    const turn2 = await collectChunks(driver.stream({
      provider: 'claude-code',
      model: 'opus',
      sessionId: 'sess-c1',
      messages: [
        { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
        { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
      ],
    }))
    assert.equal(turn2.text, 'CLAUDE[opus|resumed]: second')

    const sub = await driver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'sub claude' }],
      signal: new AbortController().signal,
    })
    const subRes = await sub.result
    assert.equal(subRes.stopReason, 'completed')
    assert.match(subRes.output[0].text, /sub claude/)
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver speaks app-server JSON-RPC 2.0, refreshes live model/list, and forwards reasoning effort', async () => {
  const ctx = createFakeCtx()
  const cfg = normalizeProvider({
    id: 'codex',
    presetId: 'codex',
    command: process.execPath,
    args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
    statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
    env: { FAKE_CODEX_PAGINATE: '1' },
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const probe = await driver.probe()
    assert.equal(probe.ok, true)
    // Paginated model/list discovered gpt-6.2-sol + gpt-6.2-astra and filtered hidden gpt-5.6-sol.
    assert.deepEqual(probe.models, ['gpt-6.2-sol', 'gpt-6.2-astra'])
    assert.equal(driver.catalogSource, 'live')
    assert.ok(ctx.events.some(([ev, id]) => ev === 'llm/models-updated' && id === 'codex'))

    const listed = await driver.listModels()
    const sol = listed.find(m => m.id === 'gpt-6.2-sol')
    assert.ok(sol)
    assert.equal(sol.reasoning.defaultEffort, 'low')
    assert.ok(sol.reasoning.efforts.some(e => e.id === 'ultra'))

    // Also verify DSH SubprocessHandle `collected.stderr.readFrom(0)` contract (no `outcome.stderr`).
    const stderrCfg = normalizeProvider({
      id: 'codex-stderr',
      presetId: 'codex',
      command: process.execPath,
      args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
      statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
      env: { FAKE_CODEX_STATUS_STDERR: '1' },
    })
    const stderrDriver = new CodexDriver(ctx, stderrCfg)
    try {
      const stderrProbe = await stderrDriver.probe()
      assert.equal(stderrProbe.ok, true)
      assert.match(stderrProbe.message, /Logged in using ChatGPT/)
    } finally {
      await stderrDriver.dispose()
    }

    const res = await collectChunks(driver.stream({
      provider: 'codex',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'ultra',
      sessionId: 'sess-x1',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello codex' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    assert.match(res.reasoning, /codex-think\(gpt-6\.2-sol\|effort=ultra\)/)
    assert.equal(res.text, 'CODEX[gpt-6.2-sol]: hello codex')

    const sub = await driver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'sub codex' }],
      signal: new AbortController().signal,
    })
    const subRes = await sub.result
    assert.equal(subRes.stopReason, 'completed')
    assert.match(subRes.output[0].text, /sub codex/)
  } finally {
    await driver.dispose()
  }
})

test('OpenAiCompatDriver streams reasoning, text, native tool calls, and subagent runs', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'glm-5.4' }, { id: 'glm-6.0-preview', name: 'GLM-6.0 Preview' }] }))
      return
    }
    if (req.url?.startsWith('/gemini/models')) {
      const u = new URL(req.url, 'http://127.0.0.1')
      res.writeHead(200, { 'content-type': 'application/json' })
      if (!u.searchParams.get('pageToken')) {
        res.end(JSON.stringify({
          models: [
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1_048_576, outputTokenLimit: 65_536 },
          ],
          nextPageToken: 'p2',
        }))
      } else {
        res.end(JSON.stringify({
          models: [
            { name: 'models/gemini-3.5-pro', displayName: 'Gemini 3.5 Pro', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 2_000_000, outputTokenLimit: 65_536 },
          ],
        }))
      }
      return
    }
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (parsed.tools?.length) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'deciding tool' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'subagent_antigravity', arguments: '{"description":"check",' } }] } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"prompt":"hi"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`)
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking...' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'HUB_API_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`)
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  try {
    const ctx = createFakeCtx({ TEST_API_KEY: 'secret-token' })
    const cfg = normalizeProvider({
      id: 'hub-glm',
      displayName: 'Test GLM',
      driver: 'openai-compat',
      baseURL: `http://127.0.0.1:${port}`,
      apiKeyEnv: 'TEST_API_KEY',
      models: [{ id: 'glm-5.4', name: 'GLM-5.4', thinkingFormat: 'zai' }],
    })
    const driver = new OpenAiCompatDriver(ctx, cfg)
    const probe = await driver.probe()
    assert.equal(probe.ok, true)
    assert.deepEqual(probe.models, ['glm-5.4', 'glm-6.0-preview'])
    assert.equal(driver.catalogSource, 'live')

    // Also verify Google Generative AI paginated `/models` discovery.
    const geminiCfg = normalizeProvider({
      id: 'hub-gemini',
      presetId: 'gemini-api',
      displayName: 'Test Gemini',
      driver: 'openai-compat',
      apiStyle: 'google-generative-ai',
      baseURL: `http://127.0.0.1:${port}/gemini`,
      apiKeyEnv: 'TEST_API_KEY',
    })
    const geminiDriver = new OpenAiCompatDriver(ctx, geminiCfg)
    const geminiProbe = await geminiDriver.probe()
    assert.equal(geminiProbe.ok, true)
    assert.deepEqual(geminiProbe.models, ['gemini-2.5-pro', 'gemini-3.5-pro'])
    assert.equal((await geminiDriver.resolveModel('gemini-3.5-pro')).context.contextWindow, 2_000_000)

    const textTurn = await collectChunks(driver.stream({
      provider: 'hub-glm',
      model: 'glm-5.4',
      reasoningEffort: 'high',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.equal(textTurn.text, 'HUB_API_OK')
    assert.equal(textTurn.reasoning, 'thinking...')
    assert.equal(textTurn.usage.inputTokens, 10)

    const toolTurn = await collectChunks(driver.stream({
      provider: 'hub-glm',
      model: 'glm-5.4',
      tools: [{ name: 'subagent_antigravity', description: 'delegate', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'delegate' }] }],
    }))
    assert.equal(toolTurn.finish.reason.kind, 'tool-calls')
    assert.equal(toolTurn.toolCalls.length, 1)
    assert.equal(toolTurn.toolCalls[0].name, 'subagent_antigravity')
    assert.equal(toolTurn.toolCalls[0].arguments, '{"description":"check","prompt":"hi"}')

    const sub = await driver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'sub api' }],
      signal: new AbortController().signal,
    })
    const subRes = await sub.result
    assert.equal(subRes.stopReason, 'completed')
    assert.equal(subRes.output[0].text, 'HUB_API_OK')
  } finally {
    server.close()
  }
})

test('CliExecDriver works as agnostic generic CLI orchestrator and subagent', async () => {
  const ctx = createFakeCtx()
  const cfg = normalizeProvider({
    id: 'custom-cli',
    displayName: 'Custom CLI',
    driver: 'cli-exec',
    command: process.execPath,
    args: [fixture('fake-cli.mjs')],
    statusArgs: [fixture('fake-cli.mjs'), '--version'],
    promptMode: 'stdin',
    outputMode: 'text',
  })
  const driver = new CliExecDriver(ctx, cfg)
  try {
    const probe = await driver.probe()
    assert.equal(probe.ok, true)

    const res = await collectChunks(driver.stream({
      provider: 'custom-cli',
      model: 'default',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ping cli' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    assert.equal(res.text.trim(), 'CLI_OUT: ping cli')

    const sub = await driver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'sub cli' }],
      signal: new AbortController().signal,
    })
    const subRes = await sub.result
    assert.equal(subRes.stopReason, 'completed')
    assert.equal(subRes.output[0].text, 'CLI_OUT: sub cli')
  } finally {
    await driver.dispose()
  }
})

test('Agent Hub web-smart fixes: Codex webSearch/mcpToolCall tracing, ACP mcpServers forwarding, and Gemini function calling', async () => {
  const ctx = createFakeCtx({ TEST_API_KEY: 'gem-key' })

  // 1. Codex traces webSearch and mcpToolCall on item/completed
  const codexCfg = normalizeProvider({
    id: 'codex-trace',
    presetId: 'codex',
    command: process.execPath,
    args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
    statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
  })
  const codexDriver = new CodexDriver(ctx, codexCfg)
  try {
    const res = await collectChunks(codexDriver.stream({
      provider: 'codex-trace',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-web-trace',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_WEB_AND_MCP' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    assert.match(res.reasoning, /✔ webSearch: node 22 release notes/)
    assert.match(res.reasoning, /✔ mcpToolCall: dsh-web-smart\/smart_web_extract/)
  } finally {
    await codexDriver.dispose()
  }

  // 2. ACP forwards configured mcpServers into session/new
  const acpCfg = normalizeProvider({
    id: 'acp-mcp',
    displayName: 'ACP With MCP',
    driver: 'acp',
    command: process.execPath,
    args: [fixture('fake-acp.mjs')],
    mcpServers: [
      { name: 'web-smart', command: 'node', args: ['/tmp/mcp-server.js'], env: { FOO: 'bar' } },
    ],
  })
  assert.equal(acpCfg.mcpServers.length, 1)
  const acpDriver = new AcpDriver(ctx, acpCfg)
  try {
    const res = await collectChunks(acpDriver.stream({
      provider: 'acp-mcp',
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
      sessionId: 'sess-mcp-1',
      messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_MCP_ECHO' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    assert.match(res.text, /MCP_SERVERS:/)
    const parsed = JSON.parse(res.text.slice(res.text.indexOf('MCP_SERVERS:') + 'MCP_SERVERS:'.length))
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0].name, 'web-smart')
    assert.equal(parsed[0].command, 'node')
    assert.deepEqual(parsed[0].args, ['/tmp/mcp-server.js'])
  } finally {
    await acpDriver.dispose()
  }

  // 3. Gemini streamGemini supports functionDeclarations, functionCall output, and functionResponse round-trip
  const seenRequests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body)
      seenRequests.push(parsed)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const hasToolResp = (parsed.contents ?? []).some(c => (c.parts ?? []).some(p => p.functionResponse))
      if (!hasToolResp) {
        res.write(`data: ${JSON.stringify({
          candidates: [{
            content: {
              role: 'model',
              parts: [{ functionCall: { name: 'web_extract', args: { url: 'https://example.com', focus: 'pricing' } } }],
            },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 12, totalTokenCount: 37 },
        })}\n\n`)
      } else {
        res.write(`data: ${JSON.stringify({
          candidates: [{
            content: {
              role: 'model',
              parts: [{ text: 'Extracted price: $10/mo.' }],
            },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8, totalTokenCount: 48 },
        })}\n\n`)
      }
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  try {
    const geminiCfg = normalizeProvider({
      id: 'hub-gemini-tools',
      presetId: 'gemini-api',
      displayName: 'Gemini Tools',
      driver: 'openai-compat',
      apiStyle: 'google-generative-ai',
      baseURL: `http://127.0.0.1:${port}`,
      apiKeyEnv: 'TEST_API_KEY',
      models: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }],
    })
    const geminiDriver = new OpenAiCompatDriver(ctx, geminiCfg)

    const tools = [{
      name: 'web_extract',
      description: 'Extract facts from a page',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string' }, focus: { type: 'string' } },
        required: ['url', 'focus'],
        additionalProperties: false,
      },
    }]

    const turn1 = await collectChunks(geminiDriver.stream({
      provider: 'hub-gemini-tools',
      model: 'gemini-2.5-flash',
      systemPrompt: 'Use tools carefully.',
      tools,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Check pricing on example.com' }] }],
    }))
    assert.equal(turn1.finish.reason.kind, 'tool-calls')
    assert.equal(turn1.toolCalls.length, 1)
    assert.equal(turn1.toolCalls[0].name, 'web_extract')
    assert.deepEqual(JSON.parse(turn1.toolCalls[0].arguments), { url: 'https://example.com', focus: 'pricing' })
    assert.equal(seenRequests[0].tools?.[0]?.functionDeclarations?.[0]?.name, 'web_extract')
    assert.equal(seenRequests[0].tools?.[0]?.functionDeclarations?.[0]?.parameters, undefined)
    assert.equal(seenRequests[0].tools?.[0]?.functionDeclarations?.[0]?.parametersJsonSchema?.additionalProperties, false)

    const turn2 = await collectChunks(geminiDriver.stream({
      provider: 'hub-gemini-tools',
      model: 'gemini-2.5-flash',
      systemPrompt: 'Use tools carefully.',
      tools,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Check pricing on example.com' }] },
        { role: 'assistant', content: [turn1.toolCalls[0]] },
        { role: 'tool', toolCallId: turn1.toolCalls[0].id, content: [{ type: 'text', text: 'Pro plan is $10/mo' }] },
      ],
    }))
    assert.equal(turn2.finish.reason.kind, 'stop')
    assert.equal(turn2.text, 'Extracted price: $10/mo.')
    const req2Contents = seenRequests[1].contents
    assert.equal(req2Contents[1].role, 'model')
    assert.equal(req2Contents[1].parts[0].functionCall.name, 'web_extract')
    assert.equal(req2Contents[2].role, 'user')
    assert.equal(req2Contents[2].parts[0].functionResponse.name, 'web_extract')
    assert.equal(req2Contents[2].parts[0].functionResponse.id, turn1.toolCalls[0].id)
    assert.equal(req2Contents[2].parts[0].functionResponse.response.content, 'Pro plan is $10/mo')
  } finally {
    server.close()
  }
})

test('AcpDriver sends mcpServers: [] during probe/refreshCatalog/one-shot and forwards configured mcpServers on real turns', async () => {
  const baseSubprocess = createSubprocessSeam()
  const sessionNewCalls = []
  const spyingSubprocess = {
    async spawn(spec) {
      const handle = await baseSubprocess.spawn(spec)
      if (handle.stdin) {
        const origWrite = handle.stdin.write.bind(handle.stdin)
        let buf = ''
        handle.stdin.write = (chunk, encoding, cb) => {
          buf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          let idx
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim()
            buf = buf.slice(idx + 1)
            if (!line) continue
            try {
              const msg = JSON.parse(line)
              if (msg.method === 'session/new') {
                sessionNewCalls.push(msg.params?.mcpServers)
              }
            } catch {}
          }
          return origWrite(chunk, encoding, cb)
        }
      }
      return handle
    },
  }
  const ctx = {
    subprocess: spyingSubprocess,
    credentials: { async resolve() { return undefined } },
    events: [],
    logger: { warn() {}, info() {} },
    emit(name, ...args) { this.events.push([name, ...args]) },
    get(k) { return k === 'subprocess' ? spyingSubprocess : (k === 'credentials' ? this.credentials : undefined) },
  }

  const cfg = normalizeProvider({
    id: 'acp-mcp-gate',
    displayName: 'ACP MCP Gate',
    driver: 'acp',
    command: process.execPath,
    args: [fixture('fake-acp.mjs')],
    mcpServers: [
      { type: 'stdio', name: 'web-smart', command: 'node', args: ['/tmp/mcp.js'], env: { FOO: 'bar' } },
    ],
  })
  const driver = new AcpDriver(ctx, cfg)
  try {
    // 1. probe() sends mcpServers: []
    const probe = await driver.probe()
    assert.equal(probe.ok, true)
    assert.deepEqual(sessionNewCalls[0], [])

    // 2. refreshCatalog({ force: true }) sends mcpServers: []
    const refreshed = await driver.refreshCatalog({ force: true })
    assert.equal(refreshed, true)
    assert.deepEqual(sessionNewCalls[1], [])

    // 3. Internal one-shot (purpose !== undefined) sends mcpServers: []
    const oneShot = await collectChunks(driver.stream({
      provider: 'acp-mcp-gate',
      model: 'gemini-4-neon',
      purpose: 'agent-hub-test',
      messages: [{ id: 'o1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_MCP_ECHO' }] }],
    }))
    assert.equal(oneShot.finish.reason.kind, 'stop')
    assert.deepEqual(sessionNewCalls[2], [])
    assert.equal(oneShot.text, 'MCP_SERVERS:[]')

    // 4. Real orchestrator turn forwards normalized untagged mcpServers
    const realTurn = await collectChunks(driver.stream({
      provider: 'acp-mcp-gate',
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
      sessionId: 'sess-real-mcp',
      messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_MCP_ECHO' }] }],
    }))
    assert.equal(realTurn.finish.reason.kind, 'stop')
    assert.deepEqual(sessionNewCalls[3], [
      { name: 'web-smart', command: 'node', args: ['/tmp/mcp.js'], env: [{ name: 'FOO', value: 'bar' }] },
    ])
    assert.equal('type' in sessionNewCalls[3][0], false)

    // 5. Real subagent turn also forwards configured mcpServers
    const sub = await driver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'TRIGGER_MCP_ECHO' }],
      signal: new AbortController().signal,
    })
    const subRes = await sub.result
    assert.equal(subRes.stopReason, 'completed')
    assert.deepEqual(sessionNewCalls[4], [
      { name: 'web-smart', command: 'node', args: ['/tmp/mcp.js'], env: [{ name: 'FOO', value: 'bar' }] },
    ])
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver renders ✘ on failed mcpToolCall/commandExecution, collapses multiline webSearch queries, and traces item/started', async () => {
  const subprocess = {
    async spawn() {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      let resolveDone
      const done = new Promise(resolve => { resolveDone = resolve })
      const send = obj => stdout.write(`${JSON.stringify(obj)}\n`)
      const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity })
      rl.on('line', (line) => {
        if (!line.trim()) return
        const msg = JSON.parse(line)
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'inmem-codex' } } })
        } else if (msg.method === 'thread/start') {
          send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-inmem' } } })
        } else if (msg.method === 'turn/start') {
          send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-inmem' } } })
          send({
            jsonrpc: '2.0',
            method: 'item/started',
            params: { item: { type: 'webSearch', query: 'node 22\n  release\tnotes' } },
          })
          send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: { item: { type: 'webSearch', query: 'node 22\n  release\tnotes' } },
          })
          send({
            jsonrpc: '2.0',
            method: 'item/started',
            params: { item: { type: 'mcpToolCall', server: 'dsh-web-smart', tool: 'smart_web_extract' } },
          })
          send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              item: {
                type: 'mcpToolCall',
                server: 'dsh-web-smart',
                tool: 'smart_web_extract',
                status: 'failed',
                error: { message: 'upstream\n  timeout' },
              },
            },
          })
          send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              item: {
                type: 'commandExecution',
                status: 'failed',
                exitCode: 127,
                stderr: 'zsh: command not found: foo\n',
              },
            },
          })
          send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              item: {
                type: 'webSearch',
                query: 'broken\nquery',
                status: 'failed',
                error: 'rate limited',
              },
            },
          })
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'Done checking.' } })
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'turn-inmem', status: 'completed' } } })
        }
      })
      return {
        stdin,
        stdout,
        collected: { stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } },
        done,
        terminate() {
          rl.close()
          stdout.end()
          resolveDone({ exitCode: 0, signal: null })
        },
        async waitForExit() { await done; return true },
      }
    },
  }
  const ctx = {
    subprocess,
    credentials: { async resolve() { return undefined } },
    logger: { warn() {}, info() {} },
    emit() {},
    get(k) { return k === 'subprocess' ? subprocess : undefined },
  }
  const cfg = normalizeProvider({
    id: 'codex-inmem',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const res = await collectChunks(driver.stream({
      provider: 'codex-inmem',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-codex-err',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'check tools' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    assert.equal(res.text, 'Done checking.')
    assert.match(res.reasoning, /▶ webSearch: node 22 release notes/)
    assert.match(res.reasoning, /✔ webSearch: node 22 release notes/)
    assert.match(res.reasoning, /▶ mcpToolCall: dsh-web-smart\/smart_web_extract/)
    assert.match(res.reasoning, /✘ mcpToolCall: dsh-web-smart\/smart_web_extract: upstream timeout/)
    assert.match(res.reasoning, /✘ commandExecution: zsh: command not found: foo/)
    assert.match(res.reasoning, /✘ webSearch: broken query: rate limited/)
    assert.doesNotMatch(res.reasoning, /webSearch: node 22\n/)
  } finally {
    await driver.dispose()
  }
})

/** In-memory Codex app-server seam: `script(send, msg, state)` answers one JSON-RPC line. */
function createInmemCodexSubprocess(script) {
  const state = {}
  return {
    state,
    async spawn() {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      let resolveDone
      const done = new Promise(resolve => { resolveDone = resolve })
      const send = obj => stdout.write(`${JSON.stringify(obj)}\n`)
      const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity })
      rl.on('line', (line) => {
        if (!line.trim()) return
        const msg = JSON.parse(line)
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'inmem-codex' } } })
        } else if (msg.method === 'thread/start') {
          send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-inmem' } } })
        } else {
          script(send, msg, state)
        }
      })
      const handle = {
        stdin,
        stdout,
        collected: { stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } },
        done,
        terminate() {
          rl.close()
          stdout.end()
          resolveDone({ exitCode: 0, signal: null })
        },
        async waitForExit() { await done; return true },
      }
      state.handle = handle
      return handle
    },
  }
}

function createInmemCodexCtx(subprocess) {
  return {
    subprocess,
    credentials: { async resolve() { return undefined } },
    logger: { warn() {}, info() {} },
    emit() {},
    get(k) { return k === 'subprocess' ? subprocess : undefined },
  }
}

test('CodexDriver buffers agentMessage deltas by itemId: one text block per item in start order, no interleaving, late deltas ignored, per-turn usage diffed from thread totals', async () => {
  let turnCount = 0
  const subprocess = createInmemCodexSubprocess((send, msg) => {
    if (msg.method !== 'turn/start') return
    turnCount += 1
    const turnId = `turn-${turnCount}`
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })
    if (turnCount === 1) {
      // Two concurrent agentMessage items with interleaved deltas and reasoning between them.
      send({ jsonrpc: '2.0', method: 'item/started', params: { turnId, item: { id: 'msg_a', type: 'agentMessage' } } })
      send({ jsonrpc: '2.0', method: 'item/started', params: { turnId, item: { id: 'msg_b', type: 'agentMessage' } } })
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_a', delta: 'Alpha ' } })
      send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { turnId, delta: 'thinking...' } })
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_b', delta: 'Beta ' } })
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_a', delta: 'one.' } })
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_b', delta: 'two.' } })
      // B completes first; A is still streaming. Emission must stay in start order (A, then B).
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
      // Late delta after completion must be ignored (authoritative item.text already captured).
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_a', delta: 'LATE' } })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
    } else {
      // Second turn on the same thread: no item/completed, totals grow; usage must be the diff.
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_c', delta: 'Second turn.' } })
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          turnId,
          tokenUsage: {
            total: { inputTokens: 250, cachedInputTokens: 120, cacheWriteInputTokens: 5, outputTokens: 55, reasoningOutputTokens: 18, totalTokens: 305 },
            last: { inputTokens: 90, cachedInputTokens: 60, outputTokens: 9, reasoningOutputTokens: 2, totalTokens: 99 },
          },
        },
      })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
    }
  })
  const ctx = createInmemCodexCtx(subprocess)
  const cfg = normalizeProvider({
    id: 'codex-items',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const res1 = await collectChunks(driver.stream({
      provider: 'codex-items',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-items',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }],
    }))
    assert.equal(res1.finish.reason.kind, 'stop')
    const textBlocks = res1.chunks.filter(c => c.type === 'block-end' && c.block?.type === 'text').map(c => c.block.text)
    assert.deepEqual(textBlocks, ['Alpha one.', 'Beta two.'], 'one complete text block per item, in start order')
    assert.equal(res1.text, 'Alpha one.Beta two.')
    assert.doesNotMatch(res1.text, /LATE/)
    assert.doesNotMatch(res1.text, /Alpha Beta|Beta Alpha/)
    assert.match(res1.reasoning, /thinking\.\.\./)
    // First turn on a fresh thread: usage equals the full cumulative total.
    assert.deepEqual(res1.usage, {
      inputTokens: 60,
      outputTokens: 30,
      cacheReadTokens: 40,
      cacheWriteTokens: 5,
      reasoningTokens: 10,
      totalTokens: 130,
    })

    const res2 = await collectChunks(driver.stream({
      provider: 'codex-items',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-items',
      messages: [
        { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
        { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
      ],
    }))
    assert.equal(res2.finish.reason.kind, 'stop')
    assert.equal(res2.text, 'Second turn.')
    // Diff vs turn-1 baseline: raw input 150 - cached 80 = 70 uncached; output 25; reasoning 8; total 175.
    assert.deepEqual(res2.usage, {
      inputTokens: 70,
      outputTokens: 25,
      cacheReadTokens: 80,
      reasoningTokens: 8,
      totalTokens: 175,
    })
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver flushes buffered agentMessage text on abort', async () => {
  const subprocess = createInmemCodexSubprocess((send, msg, state) => {
    if (msg.method !== 'turn/start') return
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-abort' } } })
    send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'msg_p', type: 'agentMessage' } } })
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'msg_p', delta: 'Partial ' } })
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'msg_p', delta: 'answer' } })
    state.deltasSent = true
    // No completion: the turn stays open until the caller aborts.
  })
  const ctx = createInmemCodexCtx(subprocess)
  const cfg = normalizeProvider({
    id: 'codex-abort',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const ac = new AbortController()
    const chunks = []
    const consumed = (async () => {
      for await (const c of driver.stream({
        provider: 'codex-abort',
        model: 'gpt-6.2-sol',
        sessionId: 'sess-abort',
        signal: ac.signal,
        messages: [{ id: 'ua1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'abort me' }] }],
      })) chunks.push(c)
    })()
    const deadline = Date.now() + 3000
    while (!subprocess.state.deltasSent && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10))
    }
    assert.ok(subprocess.state.deltasSent, 'fake server must have sent deltas before abort')
    ac.abort()
    await consumed
    const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(text, 'Partial answer', 'buffered partial text must survive abort')
    const finish = chunks.find(c => c.type === 'finish')
    assert.equal(finish.reason.kind, 'aborted')
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver itemized agentMessage buffering and thread-total usage work over real stdio (fake-codex TRIGGER_ITEMIZED)', async () => {
  const ctx = createFakeCtx()
  const cfg = normalizeProvider({
    id: 'codex-itemized',
    presetId: 'codex',
    command: process.execPath,
    args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
    statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const res = await collectChunks(driver.stream({
      provider: 'codex-itemized',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-itemized',
      messages: [{ id: 'it1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_ITEMIZED' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    const textBlocks = res.chunks.filter(c => c.type === 'block-end' && c.block?.type === 'text').map(c => c.block.text)
    assert.deepEqual(textBlocks, ['Alpha one.', 'Beta two.'])
    assert.doesNotMatch(res.text, /LATE/)
    assert.match(res.reasoning, /itemized-think/)
    assert.deepEqual(res.usage, {
      inputTokens: 60,
      outputTokens: 30,
      cacheReadTokens: 40,
      cacheWriteTokens: 5,
      reasoningTokens: 10,
      totalTokens: 130,
    })
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver keeps id-less (legacy) agentMessage compatibility: two anonymous items survive, id-less completion attaches without duplication', async () => {
  let turnCount = 0
  const subprocess = createInmemCodexSubprocess((send, msg) => {
    if (msg.method !== 'turn/start') return
    turnCount += 1
    const turnId = `turn-${turnCount}`
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })
    if (turnCount === 1) {
      // Two consecutive anonymous messages: no itemId on deltas, no id on completions.
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, delta: 'First anon.' } })
      send({ jsonrpc: '2.0', method: 'item/completed', params: { turnId, item: { type: 'agentMessage', text: 'First anon.' } } })
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, delta: 'Second anon.' } })
      send({ jsonrpc: '2.0', method: 'item/completed', params: { turnId, item: { type: 'agentMessage', text: 'Second anon.' } } })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
    } else {
      // Itemized deltas + id-less completion: must attach to the itemized buffer, not duplicate.
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_x', delta: 'Itemized.' } })
      send({ jsonrpc: '2.0', method: 'item/completed', params: { turnId, item: { type: 'agentMessage', text: 'Itemized.' } } })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
    }
  })
  const ctx = createInmemCodexCtx(subprocess)
  const cfg = normalizeProvider({
    id: 'codex-anon',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const res1 = await collectChunks(driver.stream({
      provider: 'codex-anon',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-anon',
      messages: [{ id: 'a1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'legacy one' }] }],
    }))
    assert.equal(res1.finish.reason.kind, 'stop')
    const blocks1 = res1.chunks.filter(c => c.type === 'block-end' && c.block?.type === 'text').map(c => c.block.text)
    assert.deepEqual(blocks1, ['First anon.', 'Second anon.'], 'second anonymous message must not be lost')

    const res2 = await collectChunks(driver.stream({
      provider: 'codex-anon',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-anon',
      messages: [
        { id: 'a1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'legacy one' }] },
        { id: 'a2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'legacy two' }] },
      ],
    }))
    assert.equal(res2.finish.reason.kind, 'stop')
    const blocks2 = res2.chunks.filter(c => c.type === 'block-end' && c.block?.type === 'text').map(c => c.block.text)
    assert.deepEqual(blocks2, ['Itemized.'], 'id-less completion must attach, not duplicate')
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver ignores late turn/completed and stale item events from an interrupted turn', async () => {
  let turnCount = 0
  const subprocess = createInmemCodexSubprocess((send, msg, state) => {
    if (msg.method === 'turn/interrupt') { state.interrupted = true; return }
    if (msg.method !== 'turn/start') return
    turnCount += 1
    const turnId = `turn-${turnCount}`
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })
    if (turnCount === 1) {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'm1', delta: 'Partial' } })
      state.turn1Ready = true
      // Stay open until the caller aborts.
    } else {
      // Late completion and stale delta from interrupted turn-1 arrive during turn-2.
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'interrupted' } } })
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'm1', delta: 'STALE' } })
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'm2', delta: 'Fresh answer.' } })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
    }
  })
  const ctx = createInmemCodexCtx(subprocess)
  const cfg = normalizeProvider({
    id: 'codex-stale',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const ac = new AbortController()
    const chunks1 = []
    const consumed1 = (async () => {
      for await (const c of driver.stream({
        provider: 'codex-stale',
        model: 'gpt-6.2-sol',
        sessionId: 'sess-stale',
        signal: ac.signal,
        messages: [{ id: 's1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }],
      })) chunks1.push(c)
    })()
    const deadline = Date.now() + 3000
    while (!subprocess.state.turn1Ready && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10))
    }
    assert.ok(subprocess.state.turn1Ready)
    ac.abort()
    await consumed1
    assert.equal(chunks1.find(c => c.type === 'finish').reason.kind, 'aborted')

    const res2 = await collectChunks(driver.stream({
      provider: 'codex-stale',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-stale',
      messages: [
        { id: 's1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
        { id: 's2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
      ],
    }))
    assert.equal(res2.finish.reason.kind, 'stop', 'late interrupted completion must not settle the new turn')
    assert.equal(res2.text, 'Fresh answer.')
    assert.doesNotMatch(res2.text, /STALE/)
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver usage falls back to legacy turn usage when no thread total update arrives, and resets baseline on thread restart', async () => {
  let turnCount = 0
  const subprocess = createInmemCodexSubprocess((send, msg) => {
    if (msg.method !== 'turn/start') return
    turnCount += 1
    const turnId = `turn-${turnCount}`
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })
    if (turnCount === 1) {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'u1', delta: 'One.' } })
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: { turnId, tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 30, reasoningOutputTokens: 10, totalTokens: 130 } } },
      })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
    } else if (turnCount === 2) {
      // No tokenUsage update this turn: diff is zero-growth and must NOT mask the legacy usage.
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'u2', delta: 'Two.' } })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed', usage: { inputTokens: 5, outputTokens: 3 } } } })
    } else {
      // Model change restarted the thread: fresh baseline, smaller totals are the whole usage.
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'u3', delta: 'Three.' } })
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: { turnId, tokenUsage: { total: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 25 } } },
      })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
    }
  })
  const ctx = createInmemCodexCtx(subprocess)
  const cfg = normalizeProvider({
    id: 'codex-usage-fallback',
    presetId: 'codex',
    command: 'codex',
    models: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' },
      { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
    ],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const msg = id => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id }] })
    const res1 = await collectChunks(driver.stream({
      provider: 'codex-usage-fallback', model: 'gpt-6.2-sol', sessionId: 'sess-usage', messages: [msg('m1')],
    }))
    assert.equal(res1.usage.totalTokens, 130)

    const res2 = await collectChunks(driver.stream({
      provider: 'codex-usage-fallback', model: 'gpt-6.2-sol', sessionId: 'sess-usage', messages: [msg('m1'), msg('m2')],
    }))
    assert.deepEqual(res2.usage, { inputTokens: 5, outputTokens: 3 }, 'zero-growth diff must fall back to turn usage, not emit fake zeros')

    const res3 = await collectChunks(driver.stream({
      provider: 'codex-usage-fallback', model: 'gpt-6.2-astra', sessionId: 'sess-usage', messages: [msg('m1'), msg('m2'), msg('m3')],
    }))
    assert.deepEqual(res3.usage, { inputTokens: 20, outputTokens: 5, totalTokens: 25 }, 'thread restart must reset the usage baseline')
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver flushes buffered text when the app-server process crashes mid-turn', async () => {
  const subprocess = createInmemCodexSubprocess((send, msg, state) => {
    if (msg.method !== 'turn/start') return
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-crash' } } })
    send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'mc', type: 'agentMessage' } } })
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'mc', delta: 'Crash partial' } })
    state.crashReady = true
    // No completion: the process "crashes" when the test terminates the handle.
  })
  const ctx = createInmemCodexCtx(subprocess)
  const cfg = normalizeProvider({
    id: 'codex-crash-flush',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const chunks = []
    const consumed = (async () => {
      for await (const c of driver.stream({
        provider: 'codex-crash-flush',
        model: 'gpt-6.2-sol',
        sessionId: 'sess-crash-flush',
        messages: [{ id: 'c1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'crash me' }] }],
      })) chunks.push(c)
    })()
    const deadline = Date.now() + 3000
    while (!subprocess.state.crashReady && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10))
    }
    assert.ok(subprocess.state.crashReady)
    subprocess.state.handle.terminate()
    await consumed
    const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(text, 'Crash partial', 'buffered text must survive a mid-turn crash')
    assert.equal(chunks.find(c => c.type === 'finish').reason.kind, 'error')
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver id-less completion attach leaves no phantom anonymous slot: mixed legacy turn keeps emission order', async () => {
  const subprocess = createInmemCodexSubprocess((send, msg) => {
    if (msg.method !== 'turn/start') return
    const turnId = 'turn-mixed'
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })
    // Id-less item/started creates an empty anonymous placeholder...
    send({ jsonrpc: '2.0', method: 'item/started', params: { turnId, item: { type: 'agentMessage' } } })
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_x', delta: 'Itemized one.' } })
    // ...which must be dropped when the id-less completion attaches to msg_x.
    send({ jsonrpc: '2.0', method: 'item/completed', params: { turnId, item: { type: 'agentMessage', text: 'Itemized one.' } } })
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'msg_y', delta: 'Itemized two.' } })
    send({ jsonrpc: '2.0', method: 'item/completed', params: { turnId, item: { id: 'msg_y', type: 'agentMessage', text: 'Itemized two.' } } })
    // A later real anonymous message must come last, not jump ahead via the phantom slot.
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, delta: 'Anon tail.' } })
    send({ jsonrpc: '2.0', method: 'item/completed', params: { turnId, item: { type: 'agentMessage', text: 'Anon tail.' } } })
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
  })
  const ctx = createInmemCodexCtx(subprocess)
  const cfg = normalizeProvider({
    id: 'codex-mixed-legacy',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const res = await collectChunks(driver.stream({
      provider: 'codex-mixed-legacy',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-mixed-legacy',
      messages: [{ id: 'mx1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'mixed legacy' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    const blocks = res.chunks.filter(c => c.type === 'block-end' && c.block?.type === 'text').map(c => c.block.text)
    assert.deepEqual(blocks, ['Itemized one.', 'Itemized two.', 'Anon tail.'])
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver runSubagent separates multiple agentMessage items with blank lines', async () => {
  const ctx = createFakeCtx()
  const cfg = normalizeProvider({
    id: 'codex-sub-items',
    presetId: 'codex',
    command: process.execPath,
    args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
    statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const sub = await driver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'TRIGGER_ITEMIZED' }],
      signal: new AbortController().signal,
    })
    const subRes = await sub.result
    assert.equal(subRes.stopReason, 'completed')
    assert.equal(subRes.output[0].text, 'Alpha one.\n\nBeta two.')
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver ignores thread/tokenUsage/updated from a foreign thread', async () => {
  let turnCount = 0
  const subprocess = createInmemCodexSubprocess((send, msg) => {
    if (msg.method !== 'turn/start') return
    turnCount += 1
    const turnId = `turn-foreign-${turnCount}`
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })
    if (turnCount === 1) {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'f1', delta: 'Own usage.' } })
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: { threadId: 'thr-inmem', turnId, tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 6, totalTokens: 16 } } },
      })
      // Foreign-thread totals arrive LAST: without the guard they would overwrite the total.
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: { threadId: 'thr-OTHER', turnId, tokenUsage: { total: { inputTokens: 99999, outputTokens: 99999, totalTokens: 199998 } } },
      })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
    } else {
      // Between turns a foreign update must not poison the next turn's baseline.
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: { threadId: 'thr-OTHER', tokenUsage: { total: { inputTokens: 99999, outputTokens: 99999, totalTokens: 199998 } } },
      })
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'f2', delta: 'Second.' } })
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: { threadId: 'thr-inmem', turnId, tokenUsage: { total: { inputTokens: 30, cachedInputTokens: 10, outputTokens: 11, totalTokens: 41 } } },
      })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
    }
  })
  const ctx = createInmemCodexCtx(subprocess)
  const cfg = normalizeProvider({
    id: 'codex-foreign-usage',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const res = await collectChunks(driver.stream({
      provider: 'codex-foreign-usage',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-foreign-usage',
      messages: [{ id: 'fu1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'foreign usage' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    assert.deepEqual(res.usage, { inputTokens: 6, outputTokens: 6, cacheReadTokens: 4, totalTokens: 16 })
    const res2 = await collectChunks(driver.stream({
      provider: 'codex-foreign-usage',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-foreign-usage',
      messages: [
        { id: 'fu1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'foreign usage' }] },
        { id: 'fu2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
      ],
    }))
    assert.equal(res2.finish.reason.kind, 'stop')
    // Diff vs turn-1 baseline: raw input 20 - cached 6 = 14; output 5; total 25.
    assert.deepEqual(res2.usage, { inputTokens: 14, outputTokens: 5, cacheReadTokens: 6, totalTokens: 25 })
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver runSubagent cancellation sends exactly one turn/interrupt and keeps partial text', async () => {
  const subprocess = createInmemCodexSubprocess((send, msg, state) => {
    if (msg.method === 'turn/interrupt') {
      state.interrupts = (state.interrupts ?? 0) + 1
      return
    }
    if (msg.method !== 'turn/start') return
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-sub-cancel' } } })
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'sc1', delta: 'Partial sub' } })
    state.ready = true
  })
  const ctx = createInmemCodexCtx(subprocess)
  const cfg = normalizeProvider({
    id: 'codex-sub-cancel',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const ac = new AbortController()
    const sub = await driver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'cancel me' }],
      signal: ac.signal,
    })
    const deadline = Date.now() + 3000
    while (!subprocess.state.ready && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10))
    }
    assert.ok(subprocess.state.ready)
    ac.abort()
    const res = await sub.result
    assert.equal(res.stopReason, 'aborted')
    assert.equal(res.output[0].text, 'Partial sub')
    await new Promise(r => setTimeout(r, 30))
    assert.equal(subprocess.state.interrupts, 1, 'exactly one turn/interrupt, no duplicate')
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver ignores last-only usage updates tagged with a settled turn id', async () => {
  let turnCount = 0
  const subprocess = createInmemCodexSubprocess((send, msg) => {
    if (msg.method !== 'turn/start') return
    turnCount += 1
    const turnId = `turn-settled-${turnCount}`
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })
    if (turnCount === 1) {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'st1', delta: 'One.' } })
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: { turnId, tokenUsage: { last: { inputTokens: 50, outputTokens: 20, totalTokens: 70 } } },
      })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
    } else {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId, itemId: 'st2', delta: 'Two.' } })
      // Late last-only usage from the settled turn-1 must not become turn-2's fallback usage.
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: { turnId: 'turn-settled-1', tokenUsage: { last: { inputTokens: 999, outputTokens: 999, totalTokens: 1998 } } },
      })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } })
    }
  })
  const ctx = createInmemCodexCtx(subprocess)
  const cfg = normalizeProvider({
    id: 'codex-settled-usage',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const msg = id => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id }] })
    const res1 = await collectChunks(driver.stream({
      provider: 'codex-settled-usage', model: 'gpt-6.2-sol', sessionId: 'sess-settled-usage', messages: [msg('sm1')],
    }))
    assert.deepEqual(res1.usage, { inputTokens: 50, outputTokens: 20, totalTokens: 70 })
    const res2 = await collectChunks(driver.stream({
      provider: 'codex-settled-usage', model: 'gpt-6.2-sol', sessionId: 'sess-settled-usage', messages: [msg('sm1'), msg('sm2')],
    }))
    assert.equal(res2.finish.reason.kind, 'stop')
    assert.equal(res2.usage, undefined, 'settled-turn usage must not leak into the new turn')
  } finally {
    await driver.dispose()
  }
})

test('CodexDriver abort before turn/start ack settles cleanly without unhandled rejection', async () => {
  const subprocess = createInmemCodexSubprocess((send, msg, state) => {
    if (msg.method !== 'turn/start') return
    // Never answer turn/start: the abort must reject the pending request cleanly.
    state.heldTurnStart = true
  })
  const ctx = createInmemCodexCtx(subprocess)
  const cfg = normalizeProvider({
    id: 'codex-preack-abort',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
  })
  const driver = new CodexDriver(ctx, cfg)
  try {
    const ac = new AbortController()
    const chunks = []
    const consumed = (async () => {
      for await (const c of driver.stream({
        provider: 'codex-preack-abort',
        model: 'gpt-6.2-sol',
        sessionId: 'sess-preack',
        signal: ac.signal,
        messages: [{ id: 'pa1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'preack abort' }] }],
      })) chunks.push(c)
    })()
    const deadline = Date.now() + 3000
    while (!subprocess.state.heldTurnStart && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10))
    }
    assert.ok(subprocess.state.heldTurnStart)
    ac.abort()
    await consumed
    assert.equal(chunks.find(c => c.type === 'finish').reason.kind, 'aborted')
    // Give any stray promise rejection a tick to surface as an unhandled rejection.
    await new Promise(r => setTimeout(r, 50))
  } finally {
    await driver.dispose()
  }
})

test('OpenAiCompatDriver Gemini uses parametersJsonSchema, round-trips thoughtSignature/id, merges consecutive user/tool turns, wires timeout signal, and handles subagent tool-calls', async () => {
  const originalFetch = globalThis.fetch
  const captured = []

  const sseResponse = (events) => {
    const encoder = new TextEncoder()
    const payload = events.map(ev => `data: ${JSON.stringify(ev)}\n\n`).join('')
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload))
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  let callIndex = 0
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null
    captured.push({ url, signal: init?.signal, body })
    callIndex += 1
    if (callIndex === 1) {
      return sseResponse([{
        candidates: [{
          content: {
            role: 'model',
            parts: [{
              thoughtSignature: 'sig-abc-123',
              functionCall: {
                id: 'gem_call_42',
                name: 'complex_tool',
                args: { target: 'docs' },
              },
            }],
          },
          finishReason: 'STOP',
        }],
      }])
    }
    if (callIndex === 2) {
      return sseResponse([{
        candidates: [{
          content: {
            role: 'model',
            parts: [{ text: 'Round-trip succeeded.' }],
          },
          finishReason: 'STOP',
        }],
      }])
    }
    // Call 3: subagent unexpectedly emits tool call without text
    return sseResponse([{
      candidates: [{
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'unexpected_tool', args: {} } }],
        },
        finishReason: 'STOP',
      }],
    }])
  }

  try {
    const ctx = createFakeCtx({ TEST_GEM_KEY: 'gem-secret' })
    const cfg = normalizeProvider({
      id: 'hub-gemini-unit',
      presetId: 'gemini-api',
      displayName: 'Gemini Unit',
      driver: 'openai-compat',
      apiStyle: 'google-generative-ai',
      baseURL: 'https://gemini.invalid/v1beta',
      apiKeyEnv: 'TEST_GEM_KEY',
      timeoutMs: 12_345,
      models: [{ id: 'gemini-3-flash', name: 'Gemini 3 Flash' }],
    })
    const driver = new OpenAiCompatDriver(ctx, cfg)

    const tools = [{
      name: 'complex_tool',
      description: 'Tool with full JSON Schema constructs',
      parameters: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        $defs: { Node: { type: 'object', additionalProperties: false } },
        properties: {
          target: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          mode: { oneOf: [{ const: 'fast' }, { const: 'deep' }] },
          tag: { type: ['string', 'null'] },
        },
        additionalProperties: false,
      },
    }]

    // Turn 1: verify parametersJsonSchema, timeout AbortSignal wiring, thoughtSignature & id capture
    const turn1 = await collectChunks(driver.stream({
      provider: 'hub-gemini-unit',
      model: 'gemini-3-flash',
      tools,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'first part' }] },
        { role: 'user', content: [{ type: 'text', text: 'second consecutive user part' }] },
      ],
    }))
    assert.equal(turn1.finish.reason.kind, 'tool-calls')
    assert.equal(turn1.toolCalls.length, 1)
    assert.equal(turn1.toolCalls[0].id, 'gem_call_42')
    assert.equal(turn1.toolCalls[0].thoughtSignature, 'sig-abc-123')

    const req1 = captured[0]
    assert.ok(req1.signal instanceof AbortSignal, 'fetch must receive a timeout AbortSignal')
    const decl = req1.body.tools[0].functionDeclarations[0]
    assert.equal(decl.parameters, undefined)
    assert.equal(decl.parametersJsonSchema.$schema, undefined)
    assert.deepEqual(decl.parametersJsonSchema.$defs, { Node: { type: 'object', additionalProperties: false } })
    assert.deepEqual(decl.parametersJsonSchema.properties.target.anyOf, [{ type: 'string' }, { type: 'null' }])
    assert.deepEqual(decl.parametersJsonSchema.properties.mode.oneOf, [{ const: 'fast' }, { const: 'deep' }])
    assert.deepEqual(decl.parametersJsonSchema.properties.tag.type, ['string', 'null'])
    assert.equal(decl.parametersJsonSchema.additionalProperties, false)
    // Consecutive user messages merged into a single user turn
    assert.equal(req1.body.contents.length, 1)
    assert.equal(req1.body.contents[0].role, 'user')
    assert.deepEqual(req1.body.contents[0].parts, [{ text: 'first part' }, { text: 'second consecutive user part' }])

    // Turn 2: simulate host stripping thoughtSignature from tool-call block + consecutive tool + user messages
    const strippedToolCall = {
      type: 'tool-call',
      id: turn1.toolCalls[0].id,
      name: turn1.toolCalls[0].name,
      arguments: turn1.toolCalls[0].arguments,
    }
    const callerAc = new AbortController()
    const turn2 = await collectChunks(driver.stream({
      provider: 'hub-gemini-unit',
      model: 'gemini-3-flash',
      tools,
      signal: callerAc.signal,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'start' }] },
        { role: 'assistant', content: [strippedToolCall] },
        { role: 'tool', toolCallId: 'gem_call_42', content: [{ type: 'text', text: 'tool output' }] },
        { role: 'user', content: [{ type: 'text', text: 'follow-up user note right after tool' }] },
      ],
    }))
    assert.equal(turn2.finish.reason.kind, 'stop')
    assert.equal(turn2.text, 'Round-trip succeeded.')

    const req2 = captured[1]
    assert.ok(req2.signal instanceof AbortSignal)
    assert.notEqual(req2.signal, callerAc.signal, 'signal should combine caller signal with timeout signal')
    assert.equal(req2.body.contents.length, 3)
    assert.deepEqual(req2.body.contents.map(c => c.role), ['user', 'model', 'user'])
    // Model turn echoed both thoughtSignature (via driver map) and functionCall.id
    assert.equal(req2.body.contents[1].parts[0].thoughtSignature, 'sig-abc-123')
    assert.equal(req2.body.contents[1].parts[0].functionCall.id, 'gem_call_42')
    // tool + user merged into single user turn with functionResponse.id preserved
    assert.equal(req2.body.contents[2].parts.length, 2)
    assert.equal(req2.body.contents[2].parts[0].functionResponse.id, 'gem_call_42')
    assert.equal(req2.body.contents[2].parts[0].functionResponse.name, 'complex_tool')
    assert.equal(req2.body.contents[2].parts[1].text, 'follow-up user note right after tool')

    // Turn 3: runSubagent cleanly reports error when model stops with tool-calls and no text
    const sub = await driver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'do work' }],
      signal: new AbortController().signal,
    })
    const subRes = await sub.result
    assert.equal(subRes.stopReason, 'error')
    assert.match(subRes.diagnostic, /unexpected_tool/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('JsonRpcStdioConnection uses JsonRpcClosedError on close, preserves done rejection reason, and enforces line buffer cap', async () => {
  // 1. Deliberate close produces JsonRpcClosedError (never 'exit code none, signal none')
  const stdin1 = new PassThrough()
  const stdout1 = new PassThrough()
  let resolveDone1
  const done1 = new Promise(r => { resolveDone1 = r })
  const conn1 = new JsonRpcStdioConnection({
    stdin: stdin1,
    stdout: stdout1,
    done: done1,
    terminate() { resolveDone1({ exitCode: 0, signal: null }) },
    waitForExit: async () => true,
  }, { prefix: 'antigravity' })

  const req1 = conn1.request('session/prompt', {})
  await conn1.close({ reason: 'config-changed' })
  await assert.rejects(
    () => req1,
    err => err instanceof JsonRpcClosedError && err.reason === 'config-changed' && /connection closed \(config-changed\)/.test(err.message),
  )

  // 2. Rejected handle.done preserves actual error message
  const stdin2 = new PassThrough()
  const stdout2 = new PassThrough()
  let rejectDone2
  const done2 = new Promise((_r, rej) => { rejectDone2 = rej })
  let exitErr2
  const conn2 = new JsonRpcStdioConnection({
    stdin: stdin2,
    stdout: stdout2,
    done: done2,
    terminate() {},
    waitForExit: async () => true,
  }, { prefix: 'codex', onExit: (_o, e) => { exitErr2 = e } })

  const req2 = conn2.request('turn/start', {})
  rejectDone2(new Error('runner IPC broken'))
  await assert.rejects(
    () => req2,
    err => err instanceof JsonRpcExitError && err.message.includes('runner IPC broken'),
  )
  assert.ok(exitErr2?.message.includes('runner IPC broken'))

  // 3. Line buffer overflow rejects pending requests and terminates handle
  const stdin3 = new PassThrough()
  const stdout3 = new PassThrough()
  let terminated3 = false
  const conn3 = new JsonRpcStdioConnection({
    stdin: stdin3,
    stdout: stdout3,
    done: new Promise(() => {}),
    terminate() { terminated3 = true },
    waitForExit: async () => true,
  }, { prefix: 'acp', maxLineBufferBytes: 64 })
  const req3 = conn3.request('ping', {})
  stdout3.write('x'.repeat(100))
  await assert.rejects(
    () => req3,
    err => err instanceof JsonRpcProtocolError && /line buffer exceeded/.test(err.message),
  )
  assert.equal(terminated3, true)
})

test('ACP & Codex drivers leak zero zombie processes on handshake failure/abort and settle runSubagent cleanly', async () => {
  const spawnedPids = []
  const base = createSubprocessSeam()
  const trackingSubprocess = {
    async spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd || process.cwd(),
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: [spec.stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
      if (child.pid) spawnedPids.push(child.pid)
      let stderrText = ''
      child.stderr?.on('data', d => { stderrText += d.toString('utf8') })
      const done = new Promise(resolve => child.on('exit', (exitCode, signal) => resolve({ exitCode, signal })))
      return {
        pid: child.pid,
        stdin: child.stdin,
        stdout: child.stdout,
        collected: { stderr: { readFrom: () => ({ text: stderrText, nextOffset: stderrText.length, lossy: false }) } },
        done,
        terminate() { try { child.kill('SIGTERM') } catch {} },
        async waitForExit() { await done; return true },
      }
    },
  }
  const makeCtx = () => ({
    subprocess: trackingSubprocess,
    logger: { warn() {}, info() {} },
    emit() {},
    get(k) { return k === 'subprocess' ? trackingSubprocess : undefined },
  })

  // 1. ACP runSubagent with session/new failure settles { stopReason: 'error' } (never rejects!) and kills child
  const acpDriver = new AcpDriver(makeCtx(), normalizeProvider({
    id: 'acp-fail',
    driver: 'acp',
    command: process.execPath,
    args: [fixture('fake-acp.mjs')],
    env: { FAKE_ACP_FAIL_SESSION_NEW: '1' },
  }))
  const acpSub = await acpDriver.runSubagent({
    cwd: process.cwd(),
    prompt: [{ type: 'text', text: 'hi' }],
    signal: new AbortController().signal,
  })
  const acpRes = await acpSub.result
  assert.equal(acpRes.stopReason, 'error')
  assert.match(acpRes.diagnostic, /session\/new boom/)
  assert.equal(acpDriver.activeSubagents.size, 0)

  // 2. Upfront aborted signal spawns ZERO processes
  const countBeforeAbort = spawnedPids.length
  const preAborted = new AbortController()
  preAborted.abort()
  const abortedSub = await acpDriver.runSubagent({
    cwd: process.cwd(),
    prompt: [{ type: 'text', text: 'never' }],
    signal: preAborted.signal,
  })
  assert.equal((await abortedSub.result).stopReason, 'aborted')
  assert.equal(spawnedPids.length, countBeforeAbort)
  await acpDriver.dispose()

  // 3. Codex runSubagent with thread/start failure settles { stopReason: 'error' } and kills child
  const codexDriver = new CodexDriver(makeCtx(), normalizeProvider({
    id: 'codex-fail',
    presetId: 'codex',
    command: process.execPath,
    args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
    env: { FAKE_CODEX_FAIL_THREAD_START: '1' },
  }))
  const codexSub = await codexDriver.runSubagent({
    cwd: process.cwd(),
    prompt: [{ type: 'text', text: 'hi' }],
    signal: new AbortController().signal,
  })
  const codexRes = await codexSub.result
  assert.equal(codexRes.stopReason, 'error')
  assert.match(codexRes.diagnostic, /thread\/start boom/)
  assert.equal(codexDriver.activeSubagents.size, 0)
  await codexDriver.dispose()

  // Confirm every spawned child actually exited (no zombies!)
  await new Promise(r => setTimeout(r, 80))
  for (const pid of spawnedPids) {
    let alive = true
    try { process.kill(pid, 0) } catch { alive = false }
    assert.equal(alive, false, `Zombie child PID ${pid} still alive after handshake failure!`)
  }
  void base
})

test('CRITICAL SECURITY: Sandbox policy enforcement prevents escalation on approval=never across ACP, Codex, and Claude Code', async () => {
  const makePolicyCtx = ({ sandboxMode, approvalPolicy, approvalAnswer = 'rejected' }) => {
    const subprocess = createSubprocessSeam()
    const approvalCalls = []
    const services = {
      subprocess,
      agents: { get: id => ({ id, session: { id } }) },
      approval: {
        effectivePolicy: () => approvalPolicy,
        overrideOf: () => approvalPolicy,
        request: async (req) => {
          approvalCalls.push(req)
          return approvalAnswer
        },
      },
      ...(sandboxMode !== undefined ? { sandboxPolicy: { resolve: () => ({ mode: sandboxMode }) } } : {}),
    }
    return {
      subprocess,
      approvalCalls,
      logger: { warn() {}, info() {} },
      emit() {},
      get(k) { return services[k] },
    }
  }

  // --- 1. ACP permission matrix ---
  for (const tc of [
    { sandboxMode: 'read-only', approvalPolicy: 'never', expected: 'opt_reject' },
    { sandboxMode: 'workspace-write', approvalPolicy: 'never', expected: 'opt_reject' },
    { sandboxMode: undefined, approvalPolicy: 'never', expected: 'opt_reject' },
    { sandboxMode: 'danger-full-access', approvalPolicy: 'never', expected: 'opt_allow' },
    { sandboxMode: 'workspace-write', approvalPolicy: 'ask', approvalAnswer: 'cancelled', expected: '"outcome":"cancelled"' },
  ]) {
    const ctx = makePolicyCtx(tc)
    const driver = new AcpDriver(ctx, normalizeProvider({
      id: 'acp-sec',
      driver: 'acp',
      command: process.execPath,
      args: [fixture('fake-acp.mjs')],
      permissions: 'auto',
    }))
    try {
      const res = await collectChunks(driver.stream({
        provider: 'acp-sec',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        sessionId: 's-sec',
        messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_PERMISSION' }] }],
      }))
      assert.equal(res.finish.reason.kind, 'stop')
      assert.ok(res.text.includes(tc.expected), `ACP (${tc.sandboxMode}, ${tc.approvalPolicy}): expected ${tc.expected}, got ${res.text}`)
    } finally {
      await driver.dispose()
    }
  }

  // --- 2. Codex thread security & interactive approval matrix ---
  for (const tc of [
    { sandboxMode: 'read-only', approvalPolicy: 'never', expSandbox: 'read-only', expApproval: 'never' },
    { sandboxMode: 'workspace-write', approvalPolicy: 'never', expSandbox: 'workspace-write', expApproval: 'never' },
    { sandboxMode: 'workspace-write', approvalPolicy: 'ask', expSandbox: 'workspace-write', expApproval: 'on-request' },
    { sandboxMode: 'danger-full-access', approvalPolicy: 'ask', expSandbox: 'danger-full-access', expApproval: 'on-request' },
    { sandboxMode: 'danger-full-access', approvalPolicy: 'never', expSandbox: 'danger-full-access', expApproval: 'never' },
  ]) {
    const ctx = makePolicyCtx(tc)
    const driver = new CodexDriver(ctx, normalizeProvider({
      id: 'codex-sec',
      presetId: 'codex',
      command: process.execPath,
      args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
      permissions: 'auto',
    }))
    try {
      const res = await collectChunks(driver.stream({
        provider: 'codex-sec',
        model: 'gpt-6.2-sol',
        sessionId: 's-csec',
        messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_ECHO_SECURITY' }] }],
      }))
      const payload = JSON.parse(res.text.slice(res.text.indexOf('SECURITY:') + 'SECURITY:'.length))
      assert.equal(payload.threadStart.sandbox, tc.expSandbox)
      assert.equal(payload.threadStart.approvalPolicy, tc.expApproval)
      assert.equal(payload.threadStart.ephemeral, true)
    } finally {
      await driver.dispose()
    }
  }

  // Codex permissions='reject' explicitly locks sandbox='read-only' and subagent default locks 'read-only'
  const codexReject = new CodexDriver(makePolicyCtx({ sandboxMode: 'danger-full-access', approvalPolicy: 'never' }), normalizeProvider({
    id: 'codex-rej',
    presetId: 'codex',
    command: process.execPath,
    args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
    permissions: 'reject',
  }))
  assert.equal(codexReject.resolveThreadSecurity({ sessionId: 's' }, false).sandbox, 'read-only')
  assert.equal(codexReject.resolveSubagentSecurity().sandbox, 'read-only')
  await codexReject.dispose()

  // --- 3. Claude Code permission mode clamping & headless sanitization ---
  assert.equal(sanitizeHeadlessPermissionMode('default', 'dontAsk', false), 'dontAsk')
  assert.equal(sanitizeHeadlessPermissionMode('manual', 'acceptEdits', false), 'acceptEdits')
  assert.equal(sanitizeHeadlessPermissionMode('bypassPermissions', 'acceptEdits', false), 'acceptEdits')
  assert.equal(sanitizeHeadlessPermissionMode('bypassPermissions', 'acceptEdits', true), 'bypassPermissions')

  for (const tc of [
    { sandboxMode: 'read-only', approvalPolicy: 'never', expected: 'plan' },
    { sandboxMode: 'read-only', approvalPolicy: 'ask', expected: 'plan' },
    { sandboxMode: 'workspace-write', approvalPolicy: 'never', expected: 'dontAsk' },
    { sandboxMode: 'workspace-write', approvalPolicy: 'ask', configured: 'bypassPermissions', expected: 'acceptEdits' },
    { sandboxMode: 'danger-full-access', approvalPolicy: 'ask', configured: 'bypassPermissions', expected: 'acceptEdits' },
    { sandboxMode: 'danger-full-access', approvalPolicy: 'never', expected: 'bypassPermissions' },
    { sandboxMode: undefined, approvalPolicy: 'never', configured: 'default', expected: 'dontAsk' },
  ]) {
    const ctx = makePolicyCtx(tc)
    const driver = new ClaudeCodeDriver(ctx, normalizeProvider({
      id: 'claude-sec',
      presetId: 'claude-code',
      command: process.execPath,
      args: [fixture('fake-claude.mjs')],
      permissions: 'auto',
      orchestratorPermissionMode: tc.configured ?? 'default',
    }))
    assert.equal(driver.resolvePermissionMode({ sessionId: 's' }, false), tc.expected)
    await driver.dispose()
  }
})

test('Workspace-less workingDirectory.get() returning undefined falls back to process.cwd() and ACP avoids duplicate re-entry prompts', async () => {
  const subprocess = createSubprocessSeam()
  const services = {
    subprocess,
    agents: { get: id => ({ id, session: { id } }) },
    workingDirectory: { get: () => undefined },
  }
  const ctx = { subprocess, logger: { warn() {}, info() {} }, emit() {}, get: k => services[k] }

  const acpDriver = new AcpDriver(ctx, normalizeProvider({
    id: 'acp-cwd',
    driver: 'acp',
    command: process.execPath,
    args: [fixture('fake-acp.mjs')],
    subagentMcpServers: false,
    mcpServers: [{ name: 'web-smart', command: 'node', args: ['/tmp/mcp.js'] }],
  }))
  try {
    // 1. Workspace-less cwd fallback works cleanly
    const t1 = await collectChunks(acpDriver.stream({
      provider: 'acp-cwd',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 'sess-reentry',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'INITIAL_PROMPT' }] }],
    }, 'PREAMBLE_ONCE'))
    assert.equal(t1.finish.reason.kind, 'stop')
    assert.match(t1.text, /PREAMBLE_ONCE/)
    assert.match(t1.text, /INITIAL_PROMPT/)

    // 2. Re-entry on SAME user message u1 sends ONLY followUpText (NO duplicate INITIAL_PROMPT or PREAMBLE_ONCE!)
    const t1Reentry = await collectChunks(acpDriver.stream({
      provider: 'acp-cwd',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      sessionId: 'sess-reentry',
      messages: [
        { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'INITIAL_PROMPT' }] },
        { id: 'tool1', role: 'tool', content: [{ type: 'text', text: 'TOOL_FOLLOWUP_DATA' }] },
      ],
    }, 'PREAMBLE_ONCE'))
    assert.equal(t1Reentry.finish.reason.kind, 'stop')
    assert.match(t1Reentry.text, /TOOL_FOLLOWUP_DATA/)
    assert.doesNotMatch(t1Reentry.text, /INITIAL_PROMPT/)
    assert.doesNotMatch(t1Reentry.text, /PREAMBLE_ONCE/)

    // 3. subagentMcpServers: false gates MCP servers off on subagent runs
    const subMcp = await acpDriver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'TRIGGER_MCP_ECHO' }],
      signal: new AbortController().signal,
    })
    assert.equal((await subMcp.result).output[0].text, 'MCP_SERVERS:[]')

    // 4. Structured array content chunks in subagent onUpdate
    const subArr = await acpDriver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'TRIGGER_SUBAGENT_STRUCTURED' }],
      signal: new AbortController().signal,
    })
    assert.equal((await subArr.result).output[0].text, 'Array chunk.')
  } finally {
    await acpDriver.dispose()
  }
})

test('CodexDriver recovers from process crash without amnesia, serializes concurrent turns, supports images, interactive approvals, rich traces, cached/reasoning usage, and probe abort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-codex-img-'))
  const imgFile = join(dir, 'sample.png')
  writeFileSync(imgFile, Buffer.from([137, 80, 78, 71]))

  const subprocess = createSubprocessSeam()
  const approvalCalls = []
  const services = {
    subprocess,
    agents: { get: id => ({ id, session: { id } }) },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    approval: {
      effectivePolicy: () => 'ask',
      request: async (req) => {
        approvalCalls.push(req)
        return 'allowed-once'
      },
    },
    attachments: {
      imageHostPath: ref => (ref.attachmentId === 'img-local' ? imgFile : undefined),
      readImage: async ref => ({
        ref,
        mediaType: 'image/png',
        data: Buffer.from([1, 2, 3, 4]),
      }),
    },
  }
  const ctx = { subprocess, logger: { warn() {}, info() {} }, emit() {}, get: k => services[k] }

  const driver = new CodexDriver(ctx, normalizeProvider({
    id: 'codex-full',
    presetId: 'codex',
    command: process.execPath,
    args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
    statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
    permissions: 'auto',
  }))

  try {
    // 1. Crash recovery WITHOUT amnesia
    const t1 = await collectChunks(driver.stream({
      provider: 'codex-full',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-crash-rec',
      messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember secret=42' }] }],
    }))
    assert.equal(t1.finish.reason.kind, 'stop')

    const tCrash = await collectChunks(driver.stream({
      provider: 'codex-full',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-crash-rec',
      messages: [
        { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember secret=42' }] },
        { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Got it, secret=42.' }] },
        { id: 'm2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_CRASH_NOW' }] },
      ],
    }))
    assert.equal(tCrash.finish.reason.kind, 'error')

    // Next turn MUST reconstruct prior transcript into the fresh Codex thread!
    const tRecover = await collectChunks(driver.stream({
      provider: 'codex-full',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-crash-rec',
      messages: [
        { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember secret=42' }] },
        { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Got it, secret=42.' }] },
        { id: 'm3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'What was the secret?' }] },
      ],
    }))
    assert.equal(tRecover.finish.reason.kind, 'stop')
    assert.match(tRecover.text, /Previous conversation context/)
    assert.match(tRecover.text, /Remember secret=42/)

    // 2. Concurrent turns serialize cleanly even if turn 2 switches model!
    const [s1, s2] = await Promise.all([
      collectChunks(driver.stream({
        provider: 'codex-full',
        model: 'gpt-6.2-sol',
        sessionId: 'sess-serial-codex',
        messages: [{ id: 'x1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_SLOW:one' }] }],
      })),
      collectChunks(driver.stream({
        provider: 'codex-full',
        model: 'gpt-6.2-astra',
        sessionId: 'sess-serial-codex',
        messages: [
          { id: 'x1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_SLOW:one' }] },
          { id: 'x2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_SLOW:two' }] },
        ],
      })),
    ])
    assert.equal(s1.finish.reason.kind, 'stop')
    assert.match(s1.text, /CODEX_SLOW\(one/)
    assert.equal(s2.finish.reason.kind, 'stop')
    assert.match(s2.text, /CODEX_SLOW\(two/)

    // 3. Multimodal localImage & data-URI image attachments
    const imgTurn = await collectChunks(driver.stream({
      provider: 'codex-full',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-img-codex',
      messages: [{
        id: 'im1',
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'TRIGGER_ECHO_SECURITY' },
          { type: 'image', attachment: { attachmentId: 'img-local', mediaType: 'image/png', name: 'local.png' } },
          { type: 'image', attachment: { attachmentId: 'img-bytes', mediaType: 'image/png', name: 'bytes.png' } },
        ],
      }],
    }))
    const secPayload = JSON.parse(imgTurn.text.slice(imgTurn.text.indexOf('SECURITY:') + 'SECURITY:'.length))
    assert.deepEqual(secPayload.images, [
      { type: 'localImage', path: imgFile },
      { type: 'image', url: 'data:image/png;base64,AQIDBA==' },
    ])

    // 4. Interactive approval bridging via ctx.approval.request()
    const appTurn = await collectChunks(driver.stream({
      provider: 'codex-full',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-app-codex',
      messages: [{ id: 'ap1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_APPROVAL' }] }],
    }))
    assert.equal(appTurn.finish.reason.kind, 'stop')
    assert.equal(approvalCalls.length, 1)
    assert.match(appTurn.text, /"decision":"accept"/)
    assert.match(appTurn.reasoning, /\[permission\].*npm run deploy.*allowed-once/)

    // 5. Enriched commandExecution & fileChange traces + cached/reasoning token usage
    const richTurn = await collectChunks(driver.stream({
      provider: 'codex-full',
      model: 'gpt-6.2-sol',
      sessionId: 'sess-rich-codex',
      messages: [{ id: 'rc1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_RICH_ITEMS' }] }],
    }))
    assert.equal(richTurn.finish.reason.kind, 'stop')
    assert.match(richTurn.reasoning, /▶ commandExecution: npm test/)
    assert.match(richTurn.reasoning, /✔ commandExecution: npm test \(2\.5s\)/)
    assert.match(richTurn.reasoning, /▶ fileChange: index\.js, core\/policy\.js/)
    assert.match(richTurn.reasoning, /✔ fileChange: index\.js, core\/policy\.js/)
    assert.deepEqual(richTurn.usage, {
      inputTokens: 60,
      outputTokens: 25,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
      reasoningTokens: 8,
      totalTokens: 125,
    })

    // 6. probe(signal) honors cancellation cleanly
    const slowProbeDriver = new CodexDriver(ctx, normalizeProvider({
      id: 'codex-slow-probe',
      presetId: 'codex',
      command: process.execPath,
      args: [fixture('fake-codex.mjs'), 'app-server', '--stdio'],
      statusArgs: [fixture('fake-codex.mjs'), 'login', 'status'],
      env: { FAKE_CODEX_STATUS_DELAY_MS: '5000' },
    }))
    try {
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 50)
      const p = await slowProbeDriver.probe(ac.signal)
      assert.equal(p.ok, false)
      assert.ok(p.latencyMs < 1000)
    } finally {
      await slowProbeDriver.dispose()
    }
  } finally {
    await driver.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ClaudeCodeDriver passes prompts via stdin, streams partial messages without duplication, traces tool_result, supports images & --mcp-config, retries stale --resume, and catches crashes/EPIPE', async () => {
  // 1. ACP -> Claude --mcp-config translation
  const mcpObj = buildClaudeMcpConfig([
    { name: 'web-smart', command: 'node', args: ['/tmp/s.js'], env: [{ name: 'FOO', value: 'bar' }] },
    { type: 'http', name: 'remote', url: 'https://mcp.test/rpc', headers: [{ name: 'Authorization', value: 'Bearer x' }] },
  ])
  assert.deepEqual(mcpObj, {
    mcpServers: {
      'web-smart': { type: 'stdio', command: 'node', args: ['/tmp/s.js'], env: { FOO: 'bar' } },
      remote: { type: 'http', url: 'https://mcp.test/rpc', headers: { Authorization: 'Bearer x' } },
    },
  })

  const subprocess = createSubprocessSeam()
  const services = {
    subprocess,
    attachments: {
      readImage: async ref => ({ ref, mediaType: 'image/png', data: Buffer.from([9, 8, 7]) }),
    },
  }
  const ctx = { subprocess, logger: { warn() {}, info() {} }, emit() {}, get: k => services[k] }

  const driver = new ClaudeCodeDriver(ctx, normalizeProvider({
    id: 'claude-v2',
    presetId: 'claude-code',
    command: process.execPath,
    args: [fixture('fake-claude.mjs')],
    statusArgs: [fixture('fake-claude.mjs'), 'auth', 'status'],
    mcpServers: [{ name: 'web-smart', command: 'node', args: ['/tmp/s.js'], env: { K: 'V' } }],
  }))

  try {
    // 2. Stdin prompt starting with `--help` + secret + image + --mcp-config (prompt MUST NOT appear in argv!)
    const metaTurn = await collectChunks(driver.stream({
      provider: 'claude-v2',
      model: 'opus',
      sessionId: 'sess-cl-meta',
      messages: [{
        id: 'm1',
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '--help SECRET_PROMPT_TOKEN TRIGGER_ECHO_META' },
          { type: 'image', attachment: { attachmentId: 'img1', mediaType: 'image/png', name: 'pic.png' } },
        ],
      }],
    }))
    assert.equal(metaTurn.finish.reason.kind, 'stop')
    const meta = JSON.parse(metaTurn.text.slice(metaTurn.text.indexOf('META:') + 'META:'.length))
    assert.equal(meta.argv.some(a => a.includes('SECRET_PROMPT_TOKEN')), false, 'prompt must NEVER appear in argv')
    assert.ok(meta.argv.includes('--include-partial-messages'))
    assert.ok(meta.argv.includes('--input-format'))
    assert.equal(meta.images, 1)
    assert.equal(meta.mcp.mcpServers['web-smart'].env.K, 'V')

    // 3. Partial streaming across multi-step tool turn: ZERO duplication + tool_result trace + EOF flush!
    const partialTurn = await collectChunks(driver.stream({
      provider: 'claude-v2',
      model: 'opus',
      sessionId: 'sess-cl-partial',
      messages: [{ id: 'p1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_PARTIAL_TOOL' }] }],
    }))
    assert.equal(partialTurn.finish.reason.kind, 'stop')
    assert.equal(partialTurn.text, 'Part A Part B')
    assert.match(partialTurn.reasoning, /Checking files\./)
    assert.equal(partialTurn.reasoning.split('Checking files.').length - 1, 1, 'thinking must not duplicate')
    assert.match(partialTurn.reasoning, /▶ Read/)
    assert.match(partialTurn.reasoning, /✔ Read/)
    assert.equal(partialTurn.usage.cacheReadTokens, 5)

    // 4. Non-zero exit AFTER partial text surfaces error (not silent stop!)
    const crashTurn = await collectChunks(driver.stream({
      provider: 'claude-v2',
      model: 'opus',
      sessionId: 'sess-cl-crash',
      messages: [{ id: 'c1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_CRASH_AFTER_PARTIAL' }] }],
    }))
    assert.equal(crashTurn.text, 'Halfway answer...')
    assert.equal(crashTurn.finish.reason.kind, 'error')
    assert.match(crashTurn.finish.reason.failure.message, /upstream stream terminated/)

    // 5. Stale --resume automatically evicts session ID and retries fresh with transcript!
    const retryDriver = new ClaudeCodeDriver(ctx, normalizeProvider({
      id: 'claude-retry',
      presetId: 'claude-code',
      command: process.execPath,
      args: [fixture('fake-claude.mjs')],
      env: { FAKE_CLAUDE_FAIL_RESUME: '1' },
    }))
    try {
      retryDriver.setRemoteSession('sess-stale', 'expired-remote-id')
      const retried = await collectChunks(retryDriver.stream({
        provider: 'claude-retry',
        model: 'opus',
        sessionId: 'sess-stale',
        messages: [
          { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'prior q' }] },
          { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'prior a' }] },
          { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'new q' }] },
        ],
      }))
      assert.equal(retried.finish.reason.kind, 'stop')
      assert.match(retried.text, /CLAUDE\[opus\|new\]/)
      assert.match(retried.text, /Previous conversation context/)
      assert.notEqual(retryDriver.getRemoteSession('sess-stale'), 'expired-remote-id')
    } finally {
      await retryDriver.dispose()
    }

    // 6. Early CLI exit does not crash host with unhandled EPIPE
    const epipeDriver = new ClaudeCodeDriver(ctx, normalizeProvider({
      id: 'claude-epipe',
      presetId: 'claude-code',
      command: process.execPath,
      args: [fixture('fake-claude.mjs')],
      env: { FAKE_CLAUDE_EARLY_EXIT: '1' },
    }))
    try {
      const ep = await collectChunks(epipeDriver.stream({
        provider: 'claude-epipe',
        model: 'opus',
        messages: [{ id: 'e1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(200_000) }] }],
      }))
      assert.equal(ep.finish.reason.kind, 'error')
    } finally {
      await epipeDriver.dispose()
    }
  } finally {
    await driver.dispose()
  }
})

test('OpenAiCompatDriver supports multimodal images, Gemini x-goog-api-key header + thinkingConfig + cached/thoughts usage, max_completion_tokens, stream_options fallback, and reasoning_content preservation', async () => {
  // 1. Gemini thinkingConfig unit checks
  assert.deepEqual(buildGeminiThinkingConfig('gemini-2.5-flash', 'off'), { thinkingBudget: 0 })
  assert.equal(buildGeminiThinkingConfig('gemini-2.5-pro', 'off'), undefined)
  assert.deepEqual(buildGeminiThinkingConfig('gemini-2.5-pro', 'high'), { includeThoughts: true, thinkingBudget: 24576 })
  assert.deepEqual(buildGeminiThinkingConfig('gemini-3-flash', 'ultra'), { includeThoughts: true, thinkingLevel: 'HIGH' })
  assert.equal(buildGeminiThinkingConfig('gemini-2.0-flash', 'high'), undefined)

  const captured = []
  let oaiCalls = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      captured.push({ url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null })
      if (req.url?.startsWith('/gemini/')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({
          candidates: [{
            content: {
              role: 'model',
              parts: [
                { thought: true, text: 'Gemini thought.' },
                { text: 'Gemini saw image.' },
              ],
            },
            finishReason: 'STOP',
          }],
          usageMetadata: {
            promptTokenCount: 100,
            cachedContentTokenCount: 30,
            candidatesTokenCount: 20,
            thoughtsTokenCount: 12,
            totalTokenCount: 120,
          },
        })}\n\n`)
        res.end()
        return
      }

      // OpenAI route: first call rejects stream_options with 400 to test automatic retry fallback!
      oaiCalls += 1
      if (oaiCalls === 1) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Unrecognized request argument: stream_options' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // Emit interleaved parallel tool calls!
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Plan tools.' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc0', function: { name: 'a', arguments: '{"k":' } }] } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'tc1', function: { name: 'b', arguments: '{"m":' } }] } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '2}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  const baseCtx = createFakeCtx({ TEST_KEY: 'top-secret-key' })
  const ctx = {
    ...baseCtx,
    get(k) {
      if (k === 'attachments') {
        return { readImage: async ref => ({ ref, mediaType: 'image/png', data: Buffer.from([5, 6, 7]) }) }
      }
      return baseCtx.get(k)
    },
  }

  try {
    // 2. Gemini: x-goog-api-key header (ZERO ?key= in URL!), image-only user message, thinkingConfig, cached+thoughts usage, options.system
    const gemDriver = new OpenAiCompatDriver(ctx, normalizeProvider({
      id: 'gem-v2',
      presetId: 'gemini-api',
      driver: 'openai-compat',
      apiStyle: 'google-generative-ai',
      baseURL: `http://127.0.0.1:${port}/gemini`,
      apiKeyEnv: 'TEST_KEY',
      models: [{ id: 'gemini-3-flash', name: 'Gemini 3 Flash' }],
    }))
    const gemRes = await collectChunks(gemDriver.stream({
      provider: 'gem-v2',
      model: 'gemini-3-flash',
      system: 'System via options.system',
      reasoningEffort: 'high',
      messages: [{
        role: 'user',
        content: [{ type: 'image', attachment: { attachmentId: 'g1', mediaType: 'image/png', name: 'only.png' } }],
      }],
    }))
    assert.equal(gemRes.finish.reason.kind, 'stop')
    assert.equal(gemRes.text, 'Gemini saw image.')
    assert.equal(gemRes.reasoning, 'Gemini thought.')
    assert.deepEqual(gemRes.usage, {
      inputTokens: 70,
      outputTokens: 20,
      cacheReadTokens: 30,
      reasoningTokens: 12,
      totalTokens: 120,
    })
    const gemReq = captured[0]
    assert.equal(gemReq.url.includes('key='), false, 'Gemini API key must NEVER appear in URL query string!')
    assert.equal(gemReq.headers['x-goog-api-key'], 'top-secret-key')
    assert.equal(gemReq.body.systemInstruction.parts[0].text, 'System via options.system')
    assert.deepEqual(gemReq.body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: 'HIGH' })
    assert.deepEqual(gemReq.body.contents[0].parts, [{ inlineData: { mimeType: 'image/png', data: 'BQYH' } }])

    // 3. OpenAI-compat: multimodal image_url, reasoning_content on tool turn, max_completion_tokens, stream_options retry, parallel tool calls!
    const oaiDriver = new OpenAiCompatDriver(ctx, normalizeProvider({
      id: 'ds-v2',
      presetId: 'deepseek',
      driver: 'openai-compat',
      baseURL: `http://127.0.0.1:${port}/oai`,
      apiKeyEnv: 'TEST_KEY',
      models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
    }))
    const oaiRes = await collectChunks(oaiDriver.stream({
      provider: 'ds-v2',
      model: 'gpt-5.4',
      maxTokens: 4096,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look at this' },
            { type: 'image', attachment: { attachmentId: 'o1', mediaType: 'image/png', name: 'shot.png' } },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Interleaved reasoning.' },
            { type: 'tool-call', id: 'prev_1', name: 'ls', arguments: '{}' },
          ],
        },
        { role: 'tool', toolCallId: 'prev_1', content: [{ type: 'text', text: 'file.js' }] },
      ],
    }))
    assert.equal(oaiRes.finish.reason.kind, 'tool-calls')
    assert.equal(oaiRes.toolCalls.length, 2)
    assert.deepEqual(oaiRes.toolCalls.map(t => [t.name, t.arguments]), [['a', '{"k":1}'], ['b', '{"m":2}']])
    assert.equal(oaiDriver.omitStreamOptions, true)

    const retriedReq = captured[2]
    assert.equal(retriedReq.body.stream_options, undefined)
    assert.equal(retriedReq.body.max_completion_tokens, 4096)
    assert.equal(retriedReq.body.max_tokens, undefined)
    assert.equal(retriedReq.body.messages[0].content[1].type, 'image_url')
    assert.equal(retriedReq.body.messages[0].content[1].image_url.url, 'data:image/png;base64,BQYH')
    assert.equal(retriedReq.body.messages[1].reasoning_content, 'Interleaved reasoning.')
  } finally {
    server.close()
  }
})

test('CliExecDriver passes env/timeout in probe, supports JSONL + EOF flush in stream and runSubagent, and reports non-zero exit after partial text', async () => {
  const ctx = createFakeCtx()
  const driver = new CliExecDriver(ctx, normalizeProvider({
    id: 'cli-jsonl',
    driver: 'cli-exec',
    command: process.execPath,
    args: [fixture('fake-cli.mjs')],
    statusArgs: [fixture('fake-cli.mjs'), '--version'],
    outputMode: 'jsonl',
    env: { FAKE_CLI_ENV_TAG: 'secret-ok', FAKE_CLI_JSONL: '1' },
  }))
  try {
    const p = await driver.probe()
    assert.equal(p.ok, true)
    assert.match(p.message, /env=secret-ok/)

    const res = await collectChunks(driver.stream({
      provider: 'cli-jsonl',
      model: 'default',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello jsonl' }] }],
    }))
    assert.equal(res.finish.reason.kind, 'stop')
    assert.equal(res.reasoning, 'cli-think ')
    assert.equal(res.text, 'CLI_JSONL_1: hello jsonl')

    const sub = await driver.runSubagent({
      cwd: process.cwd(),
      prompt: [{ type: 'text', text: 'sub jsonl' }],
      signal: new AbortController().signal,
    })
    const subRes = await sub.result
    assert.equal(subRes.stopReason, 'completed')
    assert.equal(subRes.output[0].text, 'CLI_JSONL_1: sub jsonl')

    // Non-zero exit after partial text MUST surface error (not swallow crash!)
    const failDriver = new CliExecDriver(ctx, normalizeProvider({
      id: 'cli-fail',
      driver: 'cli-exec',
      command: process.execPath,
      args: [fixture('fake-cli.mjs')],
      env: { FAKE_CLI_FAIL_AFTER_PARTIAL: '1' },
    }))
    try {
      const failStream = await collectChunks(failDriver.stream({
        provider: 'cli-fail',
        model: 'default',
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'boom' }] }],
      }))
      assert.equal(failStream.text, 'PARTIAL: boom')
      assert.equal(failStream.finish.reason.kind, 'error')
      assert.match(failStream.finish.reason.failure.message, /cli boom after partial text/)

      const failSub = await failDriver.runSubagent({
        cwd: process.cwd(),
        prompt: [{ type: 'text', text: 'boom' }],
        signal: new AbortController().signal,
      })
      const failSubRes = await failSub.result
      assert.equal(failSubRes.stopReason, 'error')
      assert.equal(failSubRes.output[0].text, 'PARTIAL: boom')
      assert.match(failSubRes.diagnostic, /cli boom after partial text/)
    } finally {
      await failDriver.dispose()
    }
  } finally {
    await driver.dispose()
  }
})
