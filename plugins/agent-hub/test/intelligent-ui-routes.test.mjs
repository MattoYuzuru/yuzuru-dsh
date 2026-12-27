// 0.3.4+: Intelligent UI guidance is forwarded to external routes via optional `ctx.chatUi`
// (ACP / Claude Code / CLI / Codex), including routes added later. A route can opt out
// with `intelligentUi: false`; nothing is forwarded while `ctx.chatUi` is absent/inactive.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { AcpDriver } from '../core/driver-acp.js'
import { ClaudeCodeDriver } from '../core/driver-claude-code.js'
import { CliExecDriver } from '../core/driver-cli-exec.js'
import { HubLlmAdapter } from '../core/adapter.js'
import { intelligentUiEnabled, routeUiGuidance } from '../core/prompt.js'
import { normalizeConfig, normalizeProvider } from '../core/schema.js'

const fixture = name => join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name)
const UI = '[Intelligent UI · DSH]\nUSE_INLINE_CHART_MARKER\n[/Intelligent UI · DSH]'
const UI2 = '[Intelligent UI · DSH]\nUSE_INLINE_CHART_V2\n[/Intelligent UI · DSH]'
const user = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const count = (text, re) => (text.match(new RegExp(re, 'g')) ?? []).length

function seam() {
  return {
    async spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd || process.cwd(),
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: [spec.stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
      const done = new Promise(resolve => {
        child.on('exit', (exitCode, signal) => resolve({ exitCode, signal }))
        child.on('error', () => resolve({ exitCode: 1, signal: null }))
      })
      return {
        stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, collected: {}, done,
        terminate() { try { child.kill('SIGTERM') } catch {} },
        async waitForExit() { await done; return true },
      }
    },
  }
}

function ctx(initialGuidance = UI) {
  let guidance = initialGuidance
  const subprocess = seam()
  const chatUi = {
    version: '0.3.3',
    getGuidance: ({ surface } = {}) => (surface === 'external' || !surface ? guidance : undefined),
  }
  const services = {
    subprocess,
    agents: { get: id => ({ id, session: { id } }) },
    workingDirectory: { get: () => process.cwd() },
    chatUi,
  }
  return {
    subprocess,
    logger: { warn() {}, info() {} },
    emit() {},
    get: k => (k === 'chatUi' ? (guidance === undefined ? undefined : chatUi) : services[k]),
    setGuidance(next) { guidance = next },
  }
}

async function text(iterable) {
  let out = ''
  let finish
  for await (const c of iterable) {
    if (c.type === 'text-delta') out += c.text
    if (c.type === 'finish') finish = c.reason?.kind
  }
  return { out, finish }
}

test('schema: guidance defaults on for every external driver, persists only the opt-out', () => {
  for (const driver of ['acp', 'claude-code', 'cli-exec', 'codex']) {
    const on = normalizeProvider({ id: `r-${driver}`, driver, command: '/bin/true' })
    assert.equal('intelligentUi' in on, false, driver)
    assert.equal(intelligentUiEnabled(on), true, driver)
    const legacyTrue = normalizeProvider({ id: `t-${driver}`, driver, command: '/bin/true', intelligentUi: true })
    assert.equal(intelligentUiEnabled(legacyTrue), true, driver)
    const off = normalizeProvider({ id: `o-${driver}`, driver, command: '/bin/true', intelligentUi: false })
    assert.equal(off.intelligentUi, false, driver)
    assert.equal(intelligentUiEnabled(off), false, driver)
  }
  const compat = normalizeProvider({ id: 'compat', driver: 'openai-compat', baseURL: 'http://127.0.0.1:1/v1', intelligentUi: false })
  assert.equal('intelligentUi' in compat, false)
  assert.equal(intelligentUiEnabled(compat), false, 'openai-compat already receives the DSH system prompt')
  for (const p of normalizeConfig({}).providers.filter(p => p.driver !== 'openai-compat')) assert.equal(intelligentUiEnabled(p), true, p.id)

  const activeCtx = ctx(UI)
  assert.equal(routeUiGuidance({ driver: 'acp' }, activeCtx), UI)
  activeCtx.setGuidance(undefined)
  assert.equal(routeUiGuidance({ driver: 'acp' }, activeCtx), undefined)
  assert.equal(routeUiGuidance({ driver: 'acp' }, ctx(null)), undefined)
  assert.equal(routeUiGuidance({ driver: 'acp', intelligentUi: false }, ctx(UI)), undefined)
})

test('adapter passes optional chatUi flag when determining native UI guidance', async () => {
  const calls = []
  const c = ctx(UI)
  const driver = { ctx: c, async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } } }
  const preamble = (id, hasUi) => { calls.push([id, hasUi]); return '' }
  const input = { messages: [user('u1', 'hi')] }
  for (const [cfg, expected] of [
    [{ id: 'a', driver: 'acp' }, true],
    [{ id: 'c', driver: 'claude-code' }, true],
    [{ id: 'x', driver: 'cli-exec' }, true],
    [{ id: 'o', driver: 'acp', intelligentUi: false }, false],
  ]) {
    calls.length = 0
    for await (const _ of new HubLlmAdapter(cfg, driver, preamble).stream(input)) { /* drain */ }
    assert.deepEqual(calls, [[cfg.id, expected]], cfg.id)
  }
})

test('ACP sends guidance once per session, again when it changes, never on re-entry or opt-out', async () => {
  const c = ctx(UI)
  const make = extra => new AcpDriver(c, normalizeProvider({
    id: 'acp-ui', driver: 'acp', command: process.execPath, args: [fixture('fake-acp.mjs')], subagentMcpServers: false, ...extra,
  }))
  const acp = make({})
  try {
    const base = { provider: 'acp-ui', model: 'gemini-4-neon', sessionId: 'sess-ui' }
    const t1 = await text(acp.stream({ ...base, messages: [user('u1', 'FIRST_PROMPT')] }, 'PREAMBLE_X'))
    assert.equal(t1.finish, 'stop')
    assert.match(t1.out, /USE_INLINE_CHART_MARKER/)
    assert.ok(t1.out.indexOf('PREAMBLE_X') < t1.out.indexOf('USE_INLINE_CHART_MARKER'))
    assert.ok(t1.out.indexOf('USE_INLINE_CHART_MARKER') < t1.out.indexOf('FIRST_PROMPT'))

    const reentry = await text(acp.stream({ ...base, messages: [user('u1', 'FIRST_PROMPT'), { id: 't', role: 'tool', content: [{ type: 'text', text: 'TOOL_DATA' }] }] }))
    assert.doesNotMatch(reentry.out, /USE_INLINE_CHART/)

    const t2 = await text(acp.stream({ ...base, messages: [user('u1', 'FIRST_PROMPT'), user('u2', 'SECOND_PROMPT')] }))
    assert.match(t2.out, /SECOND_PROMPT/)
    assert.doesNotMatch(t2.out, /USE_INLINE_CHART/, 'same session already has the guidance')

    c.setGuidance(UI2)
    const t3 = await text(acp.stream({ ...base, messages: [user('u1', 'FIRST_PROMPT'), user('u2', 'SECOND_PROMPT'), user('u3', 'THIRD_PROMPT')] }))
    assert.match(t3.out, /USE_INLINE_CHART_V2/, 'updated guidance is re-sent')
    assert.equal(count(t3.out, 'USE_INLINE_CHART'), 1)

    c.setGuidance(undefined)
    const t4 = await text(acp.stream({ ...base, sessionId: 'sess-ui-2', messages: [user('v1', 'NO_PLUGIN')] }))
    assert.doesNotMatch(t4.out, /USE_INLINE_CHART/, 'absent chatUi service -> nothing forwarded')
  } finally {
    await acp.dispose()
  }
  const off = new AcpDriver(ctx(UI), normalizeProvider({
    id: 'acp-ui', driver: 'acp', command: process.execPath, args: [fixture('fake-acp.mjs')], subagentMcpServers: false, intelligentUi: false,
  }))
  try {
    const r = await text(off.stream({ provider: 'acp-ui', model: 'gemini-4-neon', sessionId: 'sess-off', messages: [user('u1', 'OPTED_OUT')] }))
    assert.match(r.out, /OPTED_OUT/)
    assert.doesNotMatch(r.out, /USE_INLINE_CHART/)
  } finally {
    await off.dispose()
  }
})

test('Claude Code sends guidance on a fresh session, skips it on resume, honours opt-out', async () => {
  const c = ctx(UI)
  const cc = new ClaudeCodeDriver(c, normalizeProvider({
    id: 'claude-ui', presetId: 'claude-code', command: process.execPath, args: [fixture('fake-claude.mjs')],
  }))
  try {
    const t1 = await text(cc.stream({ provider: 'claude-ui', model: 'opus', sessionId: 'c-ui', messages: [user('u1', 'first')] }))
    assert.equal(t1.finish, 'stop')
    assert.match(t1.out, /CLAUDE\[opus\|new\]/)
    assert.match(t1.out, /USE_INLINE_CHART_MARKER/)
    const t2 = await text(cc.stream({ provider: 'claude-ui', model: 'opus', sessionId: 'c-ui', messages: [user('u1', 'first'), user('u2', 'second')] }))
    assert.match(t2.out, /CLAUDE\[opus\|resumed\]: second/)
    assert.doesNotMatch(t2.out, /USE_INLINE_CHART/)
    c.setGuidance(UI2)
    const t3 = await text(cc.stream({ provider: 'claude-ui', model: 'opus', sessionId: 'c-ui', messages: [user('u1', 'first'), user('u2', 'second'), user('u3', 'third')] }))
    assert.match(t3.out, /resumed/)
    assert.match(t3.out, /USE_INLINE_CHART_V2/, 'changed guidance reaches a resumed session')
  } finally {
    await cc.dispose()
  }
  const off = new ClaudeCodeDriver(ctx(UI), normalizeProvider({
    id: 'claude-ui', presetId: 'claude-code', command: process.execPath, args: [fixture('fake-claude.mjs')], intelligentUi: false,
  }))
  try {
    const r = await text(off.stream({ provider: 'claude-ui', model: 'opus', sessionId: 'c-off', messages: [user('u1', 'first')] }))
    assert.doesNotMatch(r.out, /USE_INLINE_CHART/)
  } finally {
    await off.dispose()
  }
})

test('generic CLI routes (Gemini CLI, OpenCode, custom) get guidance on every stateless turn', async () => {
  const cli = new CliExecDriver(ctx(UI), normalizeProvider({
    id: 'cli-ui', driver: 'cli-exec', command: process.execPath, args: [fixture('fake-cli.mjs')], promptMode: 'stdin', outputMode: 'text',
  }))
  try {
    const t1 = await text(cli.stream({ provider: 'cli-ui', model: 'default', sessionId: 'x', messages: [user('u1', 'ping')] }))
    assert.match(t1.out, /USE_INLINE_CHART_MARKER[\s\S]*ping/)
    const t2 = await text(cli.stream({ provider: 'cli-ui', model: 'default', sessionId: 'x', messages: [user('u1', 'ping'), user('u2', 'pong')] }))
    assert.equal(count(t2.out, 'USE_INLINE_CHART_MARKER'), 1)
    const oneShot = await text(cli.stream({ provider: 'cli-ui', model: 'default', purpose: 'title', messages: [user('u1', 'title me')] }))
    assert.doesNotMatch(oneShot.out, /USE_INLINE_CHART/)
  } finally {
    await cli.dispose()
  }
  const off = new CliExecDriver(ctx(UI), normalizeProvider({
    id: 'cli-ui', driver: 'cli-exec', command: process.execPath, args: [fixture('fake-cli.mjs')], promptMode: 'stdin', outputMode: 'text', intelligentUi: false,
  }))
  try {
    const r = await text(off.stream({ provider: 'cli-ui', model: 'default', messages: [user('u1', 'ping')] }))
    assert.equal(r.out.trim(), 'CLI_OUT: ping')
  } finally {
    await off.dispose()
  }
})
