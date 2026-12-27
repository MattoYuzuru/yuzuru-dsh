import test from 'node:test'
import assert from 'node:assert/strict'
import { CloudLlmClient } from '../src/llm-client.js'

const frame = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="bot_sessions_query">\n' +
  '<｜｜DSML｜｜ parameter name="query" string="true">fixture</｜｜DSML｜｜ parameter>\n' +
  '</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'
const messages = [{ role: 'user', content: 'Поговорим' }]
const route = { id: 'sample', tier: 'cash', protocol: 'openai', model: 'sample',
  baseUrl: 'https://fixture.invalid', vaultKey: 'example_api_key', costPer1kIn: 0.01, costPer1kOut: 0.1 }

function fixture(content, paid = true) {
  const calls = [], persisted = []
  const client = new CloudLlmClient({
    routes: [{ ...route, tier: paid ? 'cash' : 'subscription' }, { ...route, id: 'next' }],
    allowCashFallback: true, vault: { get: () => 'synthetic' },
    persistSpent: (_, amount) => persisted.push(amount),
    fetchFn: async (_, req) => {
      calls.push(JSON.parse(req.body))
      return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 20 } })
    },
  })
  return { client, calls, persisted }
}

for (const kind of ['remote', 'mission', 'subscription']) test(kind + ' refuses raw tool text after settlement and never falls through', async () => {
  const { client, calls, persisted } = fixture(frame, kind !== 'subscription')
  const result = kind === 'remote'
    ? client.completeRemote({ routeId: route.id, messages, signal: new AbortController().signal, authorize() {} })
    : client.complete({ messages })
  await assert.rejects(result, error => {
    assert.equal(error.code, kind === 'remote' ? 'incomplete' : 'LLM_UNEXPECTED_TOOL_REQUEST')
    assert.doesNotMatch(JSON.stringify(error) + error.message, /DSML|bot_sessions_query|fixture/)
    return true
  })
  assert.equal(calls.length, 1)
  assert.equal(client.spentCashTodayUsd, kind === 'subscription' ? 0 : 0.003)
  if (kind !== 'subscription') assert.equal(persisted.at(-1), 0.003)
})

test('literal cloud text, Markdown examples and strict JSON are not tool calls', async () => {
  for (const text of ['DSML, <invoke name="ok">, <calls>', 'Example\n~~~xml\n' + frame + '\n~~~',
    JSON.stringify({ tool_calls: [], sample: frame })]) {
    const { client } = fixture(text)
    assert.equal((await client.complete({ messages })).text, text)
  }
})
