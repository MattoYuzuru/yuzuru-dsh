import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import vm from 'node:vm'

import { AuthManager } from '../core/auth.js'
import { AcpDriver } from '../core/driver-acp.js'
import { ClaudeCodeDriver } from '../core/driver-claude-code.js'
import { CodexDriver } from '../core/driver-codex.js'
import { OpenAiCompatDriver } from '../core/driver-openai-compat.js'
import { codexStructuredOutput } from '../core/mode-bridge.js'
import { normalizeProvider } from '../core/schema.js'
import { collectBoundedStream, EXIT_DRAIN_MS, MAX_STDOUT_BYTES } from '../core/stdio-transport.js'
import { SubagentBridge } from '../core/subagent-bridge.js'
import { apply } from '../index.js'

const ROOT = new URL('..', import.meta.url).pathname
const fixture = name => join(ROOT, 'test', 'fixtures', name)

function createCodexInmemSubprocess(onMessage) {
  const state = { messages: [], closed: false }
  const subprocess = {
    state,
    async spawn() {
      const stdout = new PassThrough()
      let settled = false
      let resolveDone
      const done = new Promise(resolve => { resolveDone = resolve })
      const send = (obj) => {
        if (!settled) stdout.write(`${JSON.stringify(obj)}\n`)
      }
      let buf = ''
      const stdin = {
        write(chunk) {
          buf += String(chunk)
          let idx
          while ((idx = buf.indexOf('\n')) !== -1) {
            const raw = buf.slice(0, idx).trim()
            buf = buf.slice(idx + 1)
            if (!raw) continue
            const msg = JSON.parse(raw)
            state.messages.push(msg)
            if (msg.method === 'initialize') {
              send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-cli/0.178.0' } })
            } else if (msg.method === 'thread/start') {
              state.lastThreadStart = msg.params
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: { thread: { id: 'thr_m2', ...(state.rolloutPath ? { path: state.rolloutPath } : {}) } },
              })
            } else {
              onMessage(send, msg, state, finish)
            }
          }
        },
        end() { finish(0) },
      }
      const finish = (exitCode = 0, signal = null) => {
        if (settled) return
        settled = true
        state.closed = true
        stdout.end()
        resolveDone({ exitCode, signal })
      }
      return {
        stdin,
        stdout,
        stderr: new PassThrough(),
        collected: { stderr: { readFrom: () => ({ text: '' }) } },
        done,
        terminate() { finish(0, 'SIGTERM') },
        async waitForExit() { await done; return true },
      }
    },
  }
  return subprocess
}

function makeCtx(subprocess, extra = {}) {
  const services = {
    subprocess,
    agents: { get: id => ({ id, session: { id } }) },
    workingDirectory: { get: () => process.cwd() },
    ...extra,
  }
  return {
    subprocess,
    logger: { warn() {}, info() {} },
    emit() {},
    get: k => services[k],
    effect() {},
  }
}

test('Codex streams deltas incrementally without head-of-line blocking and preserves partial usage on abort', async () => {
  let sendRef
  const subprocess = createCodexInmemSubprocess((send, msg) => {
    sendRef = send
    if (msg.method !== 'turn/start') return
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't_hol' } } })
    send({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr_m2',
        turnId: 't_hol',
        tokenUsage: {
          modelContextWindow: 1000,
          total: { inputTokens: 600, cachedInputTokens: 250, outputTokens: 50, totalTokens: 850 },
        },
      },
    })
    send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'msg_1', type: 'agentMessage' } } })
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'msg_1', delta: 'First chunk' } })
  })
  const ctx = makeCtx(subprocess)
  const driver = new CodexDriver(ctx, normalizeProvider({
    id: 'codex-hol',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
  }))
  const ac = new AbortController()
  const chunks = []
  try {
    for await (const chunk of driver.stream({
      provider: 'codex-hol',
      model: 'gpt-5.4',
      sessionId: 'sess-hol',
      signal: ac.signal,
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }],
    })) {
      chunks.push(chunk)
      // Abort IMMEDIATELY upon receiving the first incremental delta before item/completed ever arrives
      if (chunk.type === 'text-delta' && chunk.text === 'First chunk') {
        ac.abort()
      }
    }
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'First chunk'), 'delta must arrive before item/completed')
    const usage = chunks.find(c => c.type === 'usage')
    assert.ok(usage, 'partial usage must be preserved on abort')
    assert.equal(usage.usage.outputTokens, 50)
    assert.equal(subprocess.state.lastThreadStart.ephemeral, false, 'default ephemeralRollout must be false')
    const warnTrace = chunks.find(c =>
      (c.type === 'reasoning-delta' && /Context window 85%/.test(c.text))
      || (c.type === 'block-end' && c.block?.type === 'reasoning' && /Context window 85%/.test(c.block.text)),
    )
    assert.ok(warnTrace, '>=80% context-fill warning must be emitted')
    assert.ok(sendRef)
  } finally {
    await driver.dispose()
  }
})

test('Codex handles reasoning, collabAgentToolCall, dynamicToolCall, contextCompaction, and >15s heartbeat', async () => {
  const subprocess = createCodexInmemSubprocess((send, msg) => {
    if (msg.method !== 'turn/start') return
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't_items' } } })
    send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'rs_1', type: 'reasoning', summary: ['Evaluating'] } } })
    send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'rs_1', type: 'reasoning', content: ['step'] } } })
    send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'col_1', type: 'collabAgentToolCall', tool: 'spawn_agent', prompt: 'Inspect logs' } } })
    send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'col_1', type: 'collabAgentToolCall', tool: 'spawn_agent', status: 'completed' } } })
    send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'dyn_1', type: 'dynamicToolCall', tool: 'read_file' } } })
    send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'dyn_1', type: 'dynamicToolCall', tool: 'read_file', success: false } } })
    send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'cmp_1', type: 'contextCompaction' } } })
    send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'cmp_1', type: 'contextCompaction' } } })
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't_items', status: 'completed' } } })
    }, 60)
  })
  const driver = new CodexDriver(makeCtx(subprocess), normalizeProvider({
    id: 'codex-tr',
    presetId: 'codex',
    command: 'codex',
    models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
  }), { heartbeatThresholdMs: 20, heartbeatIntervalMs: 10 })
  try {
    const traces = []
    const thoughts = []
    for await (const c of driver.stream({
      provider: 'codex-tr',
      model: 'gpt-5.4',
      sessionId: 'sess-tr',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'trace' }] }],
    })) {
      if (c.type === 'reasoning-delta') {
        thoughts.push(c.text)
        traces.push(c.text)
      }
      if (c.type === 'block-end' && c.block?.type === 'reasoning') traces.push(c.block.text)
    }
    const thoughtsJoined = thoughts.join('')
    assert.match(thoughtsJoined, /Evaluating/)
    assert.match(thoughtsJoined, /step/)
    const joined = traces.join('\n')
    assert.match(joined, /collabAgent: spawn_agent/)
    assert.match(joined, /✘ dynamicToolCall: read_file/)
    assert.match(joined, /contextCompaction/)
    assert.match(joined, /waiting for model response/)
  } finally {
    await driver.dispose()
  }
})

test('Codex recovers lost assistant text from thread/read or rollout JSONL file on abort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-rollout-'))
  try {
    const rolloutPath = join(dir, 'rollout.jsonl')
    writeFileSync(rolloutPath, [
      JSON.stringify({ type: 'turn', turnId: 't_rec', item: { type: 'agentMessage', text: 'Recovered from disk rollout' } }),
    ].join('\n'))
    const subprocess = createCodexInmemSubprocess((send, msg, state) => {
      state.rolloutPath = rolloutPath
      if (msg.method === 'turn/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't_rec' } } })
        state.turnStarted = true
      } else if (msg.method === 'thread/read') {
        // Trigger file fallback by returning empty turns from thread/read
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_m2', turns: [] } } })
      }
    })
    subprocess.state.rolloutPath = rolloutPath
    const driver = new CodexDriver(makeCtx(subprocess), normalizeProvider({
      id: 'codex-rec',
      presetId: 'codex',
      command: 'codex',
      models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
    }), { rolloutRecoveryTimeoutMs: 250 })
    const ac = new AbortController()
    const chunks = []
    try {
      const done = (async () => {
        for await (const c of driver.stream({
          provider: 'codex-rec',
          model: 'gpt-5.4',
          sessionId: 'sess-rec',
          signal: ac.signal,
          messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'recover' }] }],
        })) chunks.push(c)
      })()
      while (!subprocess.state.turnStarted) await new Promise(r => setTimeout(r, 5))
      ac.abort()
      await done
      const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      assert.equal(text, 'Recovered from disk rollout')
    } finally {
      await driver.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('codexStructuredOutput accepts generic semver >= 0.177.4 (0.178+, 1.x)', () => {
  assert.equal(codexStructuredOutput('codex/0.177.3'), false)
  assert.equal(codexStructuredOutput('codex/0.177.4'), true)
  assert.equal(codexStructuredOutput('codex/0.178.0'), true)
  assert.equal(codexStructuredOutput('codex/0.199.12'), true)
  assert.equal(codexStructuredOutput('codex/1.0.0'), true)
})

test('ClaudeCodeDriver subagentPermission reject fails closed and per-session turn lock serializes overlapping turns', async () => {
  let concurrent = 0
  let maxConcurrent = 0
  let spawnedArgv = []
  const subprocess = {
    async spawn(spec) {
      spawnedArgv.push(spec.argv)
      concurrent++
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      const stdout = new PassThrough()
      const done = new Promise(resolve => {
        setTimeout(() => {
          stdout.write(JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'ok',
            session_id: 'cc-1',
          }) + '\n')
          stdout.end()
          concurrent--
          resolve({ exitCode: 0, signal: null })
        }, 30)
      })
      return {
        stdin: { write() {}, end() {} },
        stdout,
        stderr: new PassThrough(),
        collected: {},
        done,
        terminate() {},
        async waitForExit() { await done; return true },
      }
    },
  }
  const driver = new ClaudeCodeDriver(makeCtx(subprocess), normalizeProvider({
    id: 'cc-sec',
    presetId: 'claude-code',
    command: 'claude',
    subagentPermission: 'reject',
    permissions: 'allow',
  }))
  try {
    const run = await driver.runSubagent({ prompt: 'inspect' }, {})
    const res = await run.result
    assert.equal(res.stopReason, 'completed')
    const modeIdx = spawnedArgv[0].indexOf('--permission-mode')
    assert.ok(modeIdx !== -1)
    assert.notEqual(spawnedArgv[0][modeIdx + 1], 'acceptEdits')
    assert.notEqual(spawnedArgv[0][modeIdx + 1], 'bypassPermissions')
    assert.equal(spawnedArgv[0][modeIdx + 1], 'dontAsk')

    const drain = (sessionId) => (async () => {
      for await (const _ of driver.stream({
        provider: 'cc-sec',
        model: 'claude-sonnet-4-6',
        sessionId,
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      })) { /* drain */ }
    })()
    await Promise.all([drain('shared-sess'), drain('shared-sess')])
    assert.equal(maxConcurrent, 1, 'per-session turn lock must serialize concurrent turns on same sessionId')
  } finally {
    await driver.dispose()
  }
})

test('stdio-transport enforces 16 MiB MAX_STDOUT_BYTES bound', async () => {
  assert.equal(MAX_STDOUT_BYTES, 16 * 1024 * 1024)
  assert.equal(EXIT_DRAIN_MS, 150)
  const ee = new EventEmitter()
  let terminated = false
  const p = collectBoundedStream(ee, {
    maxBytes: 10,
    handle: { done: new Promise(() => {}), terminate() { terminated = true } },
  })
  ee.emit('data', Buffer.from('123456'))
  ee.emit('data', Buffer.from('78901'))
  const collected = await p
  assert.equal(collected, '123456')
  assert.equal(terminated, true)
})

test('AcpDriver auto-denies mutating permissions in read-only mode even under ask and preserves usage on abort', async () => {
  const notifications = []
  let cancelCalled = false
  let respondPermission
  const subprocess = {
    async spawn() {
      const stdout = new PassThrough()
      let resolveDone
      const done = new Promise(r => { resolveDone = r })
      const send = obj => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`)
      let buf = ''
      const stdin = {
        write(chunk) {
          buf += String(chunk)
          let idx
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).trim()
            buf = buf.slice(idx + 1)
            if (!line) continue
            const msg = JSON.parse(line)
            if (msg.method === 'initialize') {
              send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
            } else if (msg.method === 'session/new') {
              send({ id: msg.id, result: { sessionId: 'acp_s1', models: { availableModels: [] } } })
            } else if (msg.method === 'session/prompt') {
              send({ method: 'session/update', params: { sessionId: 'acp_s1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'part' }, usage: { inputTokens: 12, outputTokens: 7 } } } })
              respondPermission = Promise.withResolvers()
              notifications.push(respondPermission)
              send({
                id: 99,
                method: 'session/request_permission',
                params: {
                  sessionId: 'acp_s1',
                  toolCall: { toolCallId: 'tc_write', kind: 'edit', title: 'Write file' },
                  options: [
                    { optionId: 'allow_once', kind: 'allow_once' },
                    { optionId: 'reject_once', kind: 'reject_once' },
                  ],
                },
              })
            } else if (msg.method === 'session/cancel') {
              cancelCalled = true
            } else if (msg.id === 99) {
              respondPermission.resolve(msg.result)
            }
          }
        },
        end() { stdout.end(); resolveDone({ exitCode: 0, signal: null }) },
      }
      return {
        stdin,
        stdout,
        stderr: new PassThrough(),
        collected: {},
        done,
        terminate() { stdout.end(); resolveDone({ exitCode: 0, signal: 'SIGTERM' }) },
        async waitForExit() { await done; return true },
      }
    },
  }
  const approvalAsked = []
  const ctx = makeCtx(subprocess, {
    sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
    approval: { request: async () => { approvalAsked.push(true); return { decision: 'approve' } } },
  })
  const driver = new AcpDriver(ctx, normalizeProvider({
    id: 'acp-ro',
    driver: 'acp',
    command: 'acp',
    permissions: 'ask',
  }))
  const ac = new AbortController()
  const chunks = []
  try {
    const consume = (async () => {
      for await (const c of driver.stream({
        provider: 'acp-ro',
        model: 'default',
        sessionId: 's-ro',
        signal: ac.signal,
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'edit' }] }],
      })) chunks.push(c)
    })()
    while (notifications.length === 0) await new Promise(r => setTimeout(r, 5))
    const permResult = await notifications[0].promise
    assert.equal(permResult.outcome.optionId, 'reject_once', 'mutating tool call must be auto-denied in read-only mode')
    assert.equal(approvalAsked.length, 0)
    ac.abort()
    await consume
    assert.equal(cancelCalled, true)
    const usage = chunks.find(c => c.type === 'usage')
    assert.deepEqual(usage?.usage, { inputTokens: 12, outputTokens: 7 })
  } finally {
    await driver.dispose()
  }
})

test('OpenAiCompatDriver enforces redirect error and preserves partial usage on abort', async t => {
  const seenRedirects = []
  const ac = new AbortController()
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    seenRedirects.push(init.redirect)
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13}}\n\n'))
        setTimeout(() => {
          ac.abort()
          controller.error(new DOMException('Aborted', 'AbortError'))
        }, 15)
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  })
  const driver = new OpenAiCompatDriver(makeCtx(undefined), normalizeProvider({
    id: 'oai-m2',
    driver: 'openai-compat',
    baseURL: 'https://api.example.test/v1',
    models: [{ id: 'm1', name: 'M1' }],
  }))
  const chunks = []
  for await (const c of driver.stream({
    provider: 'oai-m2',
    model: 'm1',
    signal: ac.signal,
    messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  })) chunks.push(c)
  assert.deepEqual(seenRedirects, ['error'])
  const usage = chunks.find(c => c.type === 'usage')
  assert.equal(usage?.usage.inputTokens, 10)
  assert.equal(usage?.usage.outputTokens, 3)
  await driver.dispose()
})

test('AuthManager uses separate TextDecoders for stdout and stderr without cross-corrupting UTF-8', async () => {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let resolveDone
  const done = new Promise(r => { resolveDone = r })
  const auth = new AuthManager({
    subprocess: {
      async spawn() {
        return {
          stdin: { write() {}, end() {} },
          stdout,
          stderr,
          collected: {},
          done,
          terminate() {},
          async waitForExit() { await done; return true },
        }
      },
    },
  }, new Map())
  const cfg = normalizeProvider({ id: 'a1', presetId: 'codex', command: 'codex', loginArgs: ['login'] })
  const p = auth.startCliLogin(cfg)
  // Split 4-byte emoji U+1F600 (F0 9F 98 80) across stdout & stderr interleaving
  await new Promise(r => setTimeout(r, 10))
  stdout.write(Buffer.from([0xF0, 0x9F]))
  stderr.write(Buffer.from([0xD0, 0x9F])) // П byte 1-2
  stdout.write(Buffer.from([0x98, 0x80]))
  stdout.end()
  stderr.end()
  resolveDone({ exitCode: 0, signal: null })
  await p
  const status = await auth.waitForSettled?.('a1') ?? await new Promise(r => setTimeout(() => r(auth.getLoginStatus('a1')), 30))
  assert.match(status.output, /😀/)
  assert.match(status.output, /П/)
  assert.doesNotMatch(status.output, /\uFFFD/)
})

test('ctx.localAgentHub exposes zero-secret catalog/providers, and GET /api/agent-hub does not probe while POST /refresh does', async () => {
  let spawns = 0
  const services = {
    llm: { registerAdapter: () => () => {} },
    subprocess: {
      async spawn() {
        spawns++
        throw new Error('should not spawn on GET')
      },
    },
    connection: { fetch: { register: () => () => {} } },
    credentials: { resolve: async () => ({ value: 'SUPER_SECRET' }) },
  }
  const registeredRoutes = new Map()
  services.connection.fetch.register = (route) => {
    registeredRoutes.set(route.path, route)
    return () => registeredRoutes.delete(route.path)
  }
  const provided = {}
  const ctx = {
    ...services,
    fiber: { entry: { id: 'agent-hub' } },
    logger: { warn() {}, info() {} },
    emit() {},
    on() { return () => {} },
    get: k => provided[k] ?? services[k],
    set(k, v) { provided[k] = v },
    provide() {},
    effect() {},
  }
  const hub = apply(ctx, {
    providers: [{
      id: 'openai-hub',
      driver: 'openai-compat',
      baseURL: 'https://api.example.test/v1',
      apiKeyRef: 'CRED_REF_SECRET',
      env: { API_TOKEN: 'secret-env' },
      enabled: true,
      models: [{ id: 'm-cached', name: 'Cached Model' }],
    }],
  }, { cacheDir: null, deferredRefreshDelayMs: Infinity })
  try {
    assert.ok(provided.localAgentHub)
    const providers = provided.localAgentHub.listProviders()
    assert.equal(providers.length, 1)
    assert.equal(providers[0].id, 'openai-hub')
    assert.equal('apiKeyRef' in providers[0], false)
    assert.equal('env' in providers[0], false)
    assert.equal(JSON.stringify(providers).includes('SUPER_SECRET'), false)
    assert.equal(JSON.stringify(providers).includes('secret-env'), false)

    const cat = provided.localAgentHub.getCatalog()
    assert.equal(cat.providers['openai-hub'].models[0].id, 'm-cached')

    let changeEvents = 0
    const off = provided.localAgentHub.onChange(() => { changeEvents++ })
    off()
    assert.equal(changeEvents, 0)

    const getRoute = registeredRoutes.get('/api/agent-hub')
    const refreshRoute = registeredRoutes.get('/api/agent-hub/refresh')
    assert.ok(getRoute)
    assert.ok(refreshRoute)
    const resp = await getRoute.fetch(new Request('http://localhost/api/agent-hub'))
    assert.equal(resp.status, 200)
    assert.equal(spawns, 0, 'GET /api/agent-hub must never spawn probes')

    const refResp = await refreshRoute.fetch(new Request('http://localhost/api/agent-hub/refresh', { method: 'POST', body: '{}' }))
    assert.equal(refResp.status, 200)
  } finally {
    await hub.dispose()
  }
})

test('agent-hub:delegation system prompt section gates on declared subagent_* tools', () => {
  const sections = []
  const ctx = {
    get(k) {
      if (k === 'systemPrompt') return { section(def) { sections.push(def); return () => {} } }
      if (k === 'subagents') return { registerProvider: () => () => {} }
      if (k === 'tools') return { register: () => () => {} }
      return undefined
    },
  }
  const bridge = new SubagentBridge(ctx)
  bridge.mount(
    [{
      config: normalizeProvider({ id: 'codex', presetId: 'codex', enabled: true, advertiseToOrchestrator: true, roles: { subagent: true } }),
      driver: { async runSubagent() { return { status: 'completed', text: '' } } },
    }],
    { enabled: true, additionalAgents: ['subagent_codex'] },
  )
  const section = sections.find(s => s.name === 'agent-hub:delegation')
  assert.ok(section)
  assert.equal(section.text({ toolStep: { declarations: [{ name: 'bash' }] } }), '')
  assert.match(section.text({ toolStep: { declarations: [{ name: 'subagent_codex' }] } }), /subagent_codex/)
  bridge.clear()
})

test('client.js maintains strict EN/RU locale parity and removes legacy native catalog keys', () => {
  const source = readFileSync(join(ROOT, 'client.js'), 'utf8')
  let loadedDef
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load(def) { loadedDef = def } } } })
  const locales = {}
  loadedDef.factory(() => ({})).apply({
    effect(fn) { fn() },
    locale: { register(_ns, map) { Object.assign(locales, map) }, bind: () => k => k },
    slots: { inject() {}, register() { return () => {} } },
  })
  const enKeys = Object.keys(locales.en).sort()
  const ruKeys = Object.keys(locales.ru).sort()
  assert.deepEqual(enKeys, ruKeys)
  for (const retired of ['nativeTitle', 'connectApi', 'syncOn', 'syncOff']) {
    assert.equal(retired in locales.en, false, `retired locale key ${retired} must be absent`)
  }
})
