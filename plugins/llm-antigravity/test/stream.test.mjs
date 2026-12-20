// End-to-end: the plugin's adapter against a scripted ACP agent, through a
// harness-shaped ctx (llm, subprocess, agents, workingDirectory, approval).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'

const FAKE = new URL('./fake-agy.mjs', import.meta.url).pathname

function harness(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'llm-antigravity-'))
  const log = join(dir, 'agy.log')
  let adapter
  let disposed
  const approval = options.approval
  const ctx = {
    logger: { warn: (...args) => ctx.warnings.push(args.join(' ')), info() {}, error() {} },
    warnings: [],
    emitted: [],
    emit(event, payload) { ctx.emitted.push([event, payload]) },
    effect(setup) { disposed = setup() },
    get(name) { return name === 'approval' ? approval : undefined },
    llm: { registerAdapter(providers, value) { assert.deepEqual(providers, ['antigravity']); adapter = value } },
    subprocess: {
      async spawn(spec) {
        const child = spawn(process.execPath, [FAKE, ...spec.argv.slice(1)], { cwd: spec.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, FAKE_AGY_LOG: log } })
        let settle
        const done = new Promise((resolve) => { settle = resolve })
        child.on('close', (code, signal) => settle({ exitCode: code, signal }))
        return {
          stdin: child.stdin,
          stdout: child.stdout,
          stderr: child.stderr,
          collected: {},
          done,
          terminate: () => child.kill('SIGTERM'),
          waitForExit: async () => { await done; return true },
        }
      },
    },
    agents: { get: () => options.agent },
    workingDirectory: { get: () => dir },
  }
  return {
    ctx, dir, log,
    apply: (config) => apply(ctx, { command: process.execPath, ...config }),
    adapter: () => adapter,
    dispose: () => disposed?.(),
    entries: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse),
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const user = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const assistant = (id, text) => ({ id, role: 'assistant', source: { kind: 'model', provider: 'antigravity', model: 'm' }, content: [{ type: 'text', text }] })
const system = { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'You are the harness.' }] }

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

test('a turn streams thoughts, tool activity, the answer, usage, and a stop finish', async () => {
  const h = harness()
  h.apply()
  try {
    const adapter = h.adapter()
    assert.equal(adapter.providerInfo('antigravity').name, 'Google Antigravity')
    assert.equal(adapter.providerRetryPolicy().maxRetries, 0)
    const models = await adapter.listModels()
    assert.equal(models[0].id, 'gemini-pro-orchestrator')
    const resolved = await adapter.resolveModel('antigravity', 'gemini-4-hydrogen')
    assert.equal(resolved.reasoning.defaultEffort, 'high')
    assert.equal(resolved.context.contextWindow, 1_048_576)

    const chunks = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-4-hydrogen',
      reasoningEffort: 'low',
      sessionId: 'session-1',
      messages: [system, user('u1', 'first question')],
    }))
    const kinds = chunks.map(chunk => chunk.type)
    assert.deepEqual(kinds, [
      'block-start', 'reasoning-delta', 'reasoning-delta', 'reasoning-delta', 'reasoning-delta',
      'block-start', 'text-delta', 'text-delta', 'block-end', 'block-end', 'usage', 'finish',
    ])
    const reasoning = chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')
    assert.match(reasoning, /Thinking about it\./)
    assert.match(reasoning, /▶ ls -la \{"CommandLine":"ls -la"\}/)
    assert.match(reasoning, /\[permission\] ls -la: unavailable: no approval service or live agent/)
    assert.match(reasoning, /✘ ls -la/)
    const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
    assert.equal(text, 'Denied, listing 1 block(s).')
    assert.deepEqual(chunks.at(-2).usage, { inputTokens: 120, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 0, reasoningTokens: 5, totalTokens: 195 })
    assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
    assert.deepEqual(chunks.at(-4).block, { type: 'reasoning', text: reasoning })
    assert.deepEqual(chunks.at(-3).block, { type: 'text', text })
    await sleep(20)
    const [setModel, prompt] = h.entries()
    assert.deepEqual(setModel, { method: 'session/set_model', params: { sessionId: setModel.params.sessionId, modelId: 'gemini-4-hydrogen-low' } })
    assert.equal(typeof setModel.params.sessionId, 'string')
    assert.deepEqual(prompt.prompt, [{ type: 'text', text: 'first question' }])
  } finally {
    await h.dispose()
    await sleep(50)
    rmSync(h.dir, { recursive: true, force: true })
  }
})

test('a resumed conversation sends a transcript first; the next turn sends only the new message', async () => {
  const h = harness()
  h.apply()
  try {
    const adapter = h.adapter()
    const history = [system, user('u1', 'earlier question'), assistant('a1', 'earlier answer')]
    const first = await collect(adapter.stream({
      provider: 'antigravity', model: 'gemini-pro-orchestrator', sessionId: 'session-2', messages: [...history, user('u2', 'new question')],
    }))
    assert.deepEqual(first.at(-1).reason, { kind: 'stop' })
    const second = await collect(adapter.stream({
      provider: 'antigravity', model: 'gemini-pro-orchestrator', sessionId: 'session-2', messages: [...history, user('u2', 'new question'), assistant('a2', 'answer two'), user('u3', 'third question')],
    }))
    assert.deepEqual(second.at(-1).reason, { kind: 'stop' })
    await sleep(20)
    const prompts = h.entries().filter(entry => entry.method === 'session/prompt').map(entry => entry.prompt)
    assert.equal(prompts.length, 2)
    assert.match(prompts[0][0].text, /User: earlier question\nAssistant: earlier answer$/)
    assert.equal(prompts[0][1].text, 'new question')
    assert.deepEqual(prompts[1], [{ type: 'text', text: 'third question' }])
    assert.equal(h.entries()[0].params.modelId, 'gemini-pro-orchestrator')
  } finally {
    await h.dispose()
    await sleep(50)
    rmSync(h.dir, { recursive: true, force: true })
  }
})

test('an unknown effort and an unknown model fail before any process starts', async () => {
  const h = harness()
  h.apply()
  try {
    const adapter = h.adapter()
    const effort = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'ultra', sessionId: 's', messages: [user('u1', 'x')] }))
    assert.deepEqual(effort, [{ type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: effort[0].reason.failure.message } } }])
    assert.match(effort[0].reason.failure.message, /no reasoning level "ultra"/)
    const model = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-unknown', sessionId: 's', messages: [user('u1', 'x')] }))
    assert.equal(model.at(-1).reason.kind, 'error')
    assert.equal(model.at(-1).reason.failure.code, 'UNKNOWN_MODEL')
  } finally {
    await h.dispose()
    await sleep(50)
    rmSync(h.dir, { recursive: true, force: true })
  }
})

test('ask mode bridges permission requests to the harness approval seam', async () => {
  const asked = []
  const agent = { session: {} }
  const h = harness({
    agent,
    approval: {
      overrideOf: () => 'ask',
      async request(req) { asked.push(req); return 'allowed-once' },
    },
  })
  h.apply({ permissions: 'auto' })
  try {
    const chunks = await collect(h.adapter().stream({ provider: 'antigravity', model: 'claude-opus-5-5', sessionId: 's', messages: [user('u1', 'x')] }))
    const reasoning = chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')
    assert.match(reasoning, /\[permission\] ls -la: allowed-once/)
    assert.match(reasoning, /✔ ls -la/)
    assert.equal(asked.length, 1)
    assert.equal(asked[0].agent, agent)
    assert.equal(asked[0].toolName, 'antigravity:run_command')
    assert.equal(asked[0].reason, 'ls -la (execute): {"CommandLine":"ls -la"}')
    await sleep(20)
    assert.equal(h.entries().find(entry => entry.permission)?.permission?.outcome?.optionId, 'allow')
  } finally {
    await h.dispose()
    await sleep(50)
    rmSync(h.dir, { recursive: true, force: true })
  }
})

test('auto mode allows everything under a never approval policy; allow mode never asks', async () => {
  const never = { overrideOf: () => 'never', async request() { assert.fail('must not ask') } }
  const h = harness({ agent: { session: {} }, approval: never })
  h.apply()
  try {
    const chunks = await collect(h.adapter().stream({ provider: 'antigravity', model: 'claude-opus-5-5', sessionId: 's', messages: [user('u1', 'x')] }))
    const reasoning = chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')
    assert.match(reasoning, /\[permission\] ls -la: allowed by policy/)
    assert.match(reasoning, /✔ ls -la/)
    assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'Done, listing 1 block(s).')
  } finally {
    await h.dispose()
    await sleep(50)
    rmSync(h.dir, { recursive: true, force: true })
  }
})

test('a one-shot purpose runs in a throwaway session with text only', async () => {
  const h = harness()
  h.apply()
  try {
    const chunks = await collect(h.adapter().stream({
      provider: 'antigravity', model: 'gemini-4-neon', purpose: 'compaction', sessionId: 's',
      system: 'Summarize.', messages: [user('u1', 'long conversation')],
    }))
    const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
    assert.equal(text, 'Denied, listing 1 block(s).')
    assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
    await sleep(20)
    const prompt = h.entries().find(entry => entry.method === 'session/prompt')
    assert.equal(prompt.prompt.length, 1)
    assert.match(prompt.prompt[0].text, /^\[System instructions\]\nSummarize\./)
    assert.match(prompt.prompt[0].text, /do not use tools or modify files\.$/)
    assert.match(h.entries().find(entry => entry.permission)?.permission?.outcome?.optionId, /deny/)
  } finally {
    await h.dispose()
    await sleep(50)
    rmSync(h.dir, { recursive: true, force: true })
  }
})

test('a model the session does not offer gets one fresh session, then a clear failure', async () => {
  const h = harness()
  h.apply()
  try {
    const chunks = await collect(h.adapter().stream({ provider: 'antigravity', model: 'gemini-unknown', sessionId: 's', messages: [user('u1', 'x')] }))
    const reasoning = chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')
    assert.match(reasoning, /starting a new one/)
    const failure = chunks.at(-1).reason.failure
    assert.equal(failure.code, 'UNKNOWN_MODEL')
    assert.match(failure.message, /not offered by Antigravity right now; offered: gemini-4-neon-high, gemini-4-neon-low/)
    await sleep(20)
    assert.equal(h.entries().filter(entry => entry.method === 'session/set_model').length, 2)
  } finally {
    await h.dispose()
    await sleep(50)
    rmSync(h.dir, { recursive: true, force: true })
  }
})

test('a turn that ends without an answer still shows a visible notice', async () => {
  const h = harness()
  h.apply()
  try {
    const chunks = await collect(h.adapter().stream({ provider: 'antigravity', model: 'gemini-4-neon', sessionId: 's', messages: [user('u1', 'SILENT please')] }))
    const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
    assert.match(text, /finished this turn without a final answer/)
    assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
    const ends = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block.type)
    assert.deepEqual(ends, ['reasoning', 'text'])
  } finally {
    await h.dispose()
    await sleep(50)
    rmSync(h.dir, { recursive: true, force: true })
  }
})

test('a shorter live listing never shrinks the catalog', async () => {
  const h = harness()
  h.apply()
  try {
    const before = (await h.adapter().listModels()).map(model => model.id)
    const hub = h.adapter().hub
    hub.applyListing([{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }])
    assert.equal(hub.listing.length, 20)
    assert.deepEqual((await h.adapter().listModels()).map(model => model.id), before)
  } finally {
    await h.dispose()
    await sleep(50)
    rmSync(h.dir, { recursive: true, force: true })
  }
})
