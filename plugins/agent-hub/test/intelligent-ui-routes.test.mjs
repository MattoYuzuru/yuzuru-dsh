// 0.3.4: Intelligent UI guidance is forwarded to every external route by default
// (ACP / Claude Code / CLI / Codex), including routes added later. A route can opt out
// with `intelligentUi: false`; nothing is forwarded while the plugin section is absent.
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
const sys = (text = UI, state = 'active') => ({
  role: 'system', content: [{ type: 'text', text }],
  source: { kind: 'system-prompt', sections: [{ name: 'intelligent-ui:format', state, contentIndex: 0 }] },
})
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

function ctx() {
  const subprocess = seam()
  const services = { subprocess, agents: { get: id => ({ id, session: { id } }) }, workingDirectory: { get: () => process.cwd() } }
  return { subprocess, logger: { warn() {}, info() {} }, emit() {}, get: k => services[k] }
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
  // Default config (fresh install) and the user's current shape: every external route opted in.
  for (const p of normalizeConfig({}).providers.filter(p => p.driver !== 'openai-compat')) assert.equal(intelligentUiEnabled(p), true, p.id)
  assert.equal(routeUiGuidance({ driver: 'acp' }, [sys()]), 'USE_INLINE_CHART_MARKER')
  assert.equal(routeUiGuidance({ driver: 'acp' }, [sys(UI, 'retired')]), undefined)
  assert.equal(routeUiGuidance({ driver: 'acp' }, [user('u', 'hi')]), undefined)
  assert.equal(routeUiGuidance({ driver: 'acp', intelligentUi: false }, [sys()]), undefined)
})

test('adapter strips a previously added shared instruction for any route that receives native guidance', async () => {
  const calls = []
  const driver = { async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } } }
  const preamble = (id, hasUi) => { calls.push([id, hasUi]); return '' }
  const input = { messages: [sys(), user('u1', 'hi')] }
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
  const make = extra => new AcpDriver(ctx(), normalizeProvider({
    id: 'acp-ui', driver: 'acp', command: process.execPath, args: [fixture('fake-acp.mjs')], subagentMcpServers: false, ...extra,
  }))
  const acp = make({})
  try {
    const base = { provider: 'acp-ui', model: 'gemini-4-neon', sessionId: 'sess-ui' }
    const t1 = await text(acp.stream({ ...base, messages: [sys(), user('u1', 'FIRST_PROMPT')] }, 'PREAMBLE_X'))
    assert.equal(t1.finish, 'stop')
    assert.match(t1.out, /USE_INLINE_CHART_MARKER/)
    assert.ok(t1.out.indexOf('PREAMBLE_X') < t1.out.indexOf('USE_INLINE_CHART_MARKER'))
    assert.ok(t1.out.indexOf('USE_INLINE_CHART_MARKER') < t1.out.indexOf('FIRST_PROMPT'))

    const reentry = await text(acp.stream({ ...base, messages: [sys(), user('u1', 'FIRST_PROMPT'), { id: 't', role: 'tool', content: [{ type: 'text', text: 'TOOL_DATA' }] }] }))
    assert.doesNotMatch(reentry.out, /USE_INLINE_CHART/)

    const t2 = await text(acp.stream({ ...base, messages: [sys(), user('u1', 'FIRST_PROMPT'), user('u2', 'SECOND_PROMPT')] }))
    assert.match(t2.out, /SECOND_PROMPT/)
    assert.doesNotMatch(t2.out, /USE_INLINE_CHART/, 'same session already has the guidance')

    const t3 = await text(acp.stream({ ...base, messages: [sys(), user('u1', 'FIRST_PROMPT'), user('u2', 'SECOND_PROMPT'), sys(UI2), user('u3', 'THIRD_PROMPT')] }))
    assert.match(t3.out, /USE_INLINE_CHART_V2/, 'updated guidance is re-sent')
    assert.equal(count(t3.out, 'USE_INLINE_CHART'), 1)

    const t4 = await text(acp.stream({ ...base, sessionId: 'sess-ui-2', messages: [user('v1', 'NO_PLUGIN')] }))
    assert.doesNotMatch(t4.out, /USE_INLINE_CHART/, 'no plugin section → nothing forwarded')
  } finally {
    await acp.dispose()
  }
  const off = make({ intelligentUi: false })
  try {
    const r = await text(off.stream({ provider: 'acp-ui', model: 'gemini-4-neon', sessionId: 'sess-off', messages: [sys(), user('u1', 'OPTED_OUT')] }))
    assert.match(r.out, /OPTED_OUT/)
    assert.doesNotMatch(r.out, /USE_INLINE_CHART/)
  } finally {
    await off.dispose()
  }
})

test('Claude Code sends guidance on a fresh session, skips it on resume, honours opt-out', async () => {
  const make = extra => new ClaudeCodeDriver(ctx(), normalizeProvider({
    id: 'claude-ui', presetId: 'claude-code', command: process.execPath, args: [fixture('fake-claude.mjs')], ...extra,
  }))
  const cc = make({})
  try {
    const t1 = await text(cc.stream({ provider: 'claude-ui', model: 'opus', sessionId: 'c-ui', messages: [sys(), user('u1', 'first')] }))
    assert.equal(t1.finish, 'stop')
    assert.match(t1.out, /CLAUDE\[opus\|new\]/)
    assert.match(t1.out, /USE_INLINE_CHART_MARKER/)
    const t2 = await text(cc.stream({ provider: 'claude-ui', model: 'opus', sessionId: 'c-ui', messages: [sys(), user('u1', 'first'), user('u2', 'second')] }))
    assert.match(t2.out, /CLAUDE\[opus\|resumed\]: second/)
    assert.doesNotMatch(t2.out, /USE_INLINE_CHART/)
    const t3 = await text(cc.stream({ provider: 'claude-ui', model: 'opus', sessionId: 'c-ui', messages: [sys(UI2), user('u1', 'first'), user('u2', 'second'), user('u3', 'third')] }))
    assert.match(t3.out, /resumed/)
    assert.match(t3.out, /USE_INLINE_CHART_V2/, 'changed guidance reaches a resumed session')
  } finally {
    await cc.dispose()
  }
  const off = make({ intelligentUi: false })
  try {
    const r = await text(off.stream({ provider: 'claude-ui', model: 'opus', sessionId: 'c-off', messages: [sys(), user('u1', 'first')] }))
    assert.doesNotMatch(r.out, /USE_INLINE_CHART/)
  } finally {
    await off.dispose()
  }
})

test('generic CLI routes (Gemini CLI, OpenCode, custom) get guidance on every stateless turn', async () => {
  const make = extra => new CliExecDriver(ctx(), normalizeProvider({
    id: 'cli-ui', driver: 'cli-exec', command: process.execPath, args: [fixture('fake-cli.mjs')], promptMode: 'stdin', outputMode: 'text', ...extra,
  }))
  const cli = make({})
  try {
    const t1 = await text(cli.stream({ provider: 'cli-ui', model: 'default', sessionId: 'x', messages: [sys(), user('u1', 'ping')] }))
    assert.match(t1.out, /USE_INLINE_CHART_MARKER[\s\S]*ping/)
    const t2 = await text(cli.stream({ provider: 'cli-ui', model: 'default', sessionId: 'x', messages: [sys(), user('u1', 'ping'), user('u2', 'pong')] }))
    assert.equal(count(t2.out, 'USE_INLINE_CHART_MARKER'), 1)
    const oneShot = await text(cli.stream({ provider: 'cli-ui', model: 'default', purpose: 'title', messages: [user('u1', 'title me')] }))
    assert.doesNotMatch(oneShot.out, /USE_INLINE_CHART/)
  } finally {
    await cli.dispose()
  }
  const off = make({ intelligentUi: false })
  try {
    const r = await text(off.stream({ provider: 'cli-ui', model: 'default', messages: [sys(), user('u1', 'ping')] }))
    assert.equal(r.out.trim(), 'CLI_OUT: ping')
  } finally {
    await off.dispose()
  }
})
