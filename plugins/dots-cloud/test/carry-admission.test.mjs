import test from 'node:test'
import assert from 'node:assert/strict'
import { createCloudAdapter } from '../src/cloud-adapter.js'
import { CloudLlmClient } from '../src/llm-client.js'
import { carryTime, temporaryThread } from '../src/remote-shared/carry.js'

const context = 'Встречаемся у школы'
const request = 'Куда идти?'

function fixture(t) {
  const stub = { now: Date.now(), sent: [], masked: false, spend: [] }
  const scrub = text => stub.masked ? text.replaceAll(context, '[redacted]') : text
  const vault = { get: () => 'fixture', redactor: { redactString: scrub } }
  const llmClient = new CloudLlmClient({
    vault, allowCashFallback: true, routes: [{
      id: 'fixture', model: 'offline-example', baseUrl: 'https://model.invalid', tier: 'cash',
      protocol: 'openai', vaultKey: 'example_api_key', costPer1kIn: 0.001, costPer1kOut: 0.002,
    }],
    persistSpent: (day, value) => stub.spend.push(value),
    fetchFn: async (_, init) => {
      stub.sent.push(JSON.parse(init.body))
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'К школе.' } }],
        usage: { prompt_tokens: 120, completion_tokens: 12 },
      })
    },
  })
  const adapter = createCloudAdapter({
    llmClient, vault, plan: null,
    config: { telegramRemote: { enabled: true, ownerId: 12345, routeIds: ['fixture'] } },
    store: { isTombstoned: () => false, getBot: () => null },
    runner: { atc: { isStopped: () => false, stopSignal: new AbortController().signal } },
  })
  const selection = { botId: 'cloud', modelId: 'fixture' }
  const route = adapter.carryRoute(selection)
  const thread = temporaryThread({ adapter, scrub, now: () => stub.now, route, context, selection })
  t.after(() => thread.clear())
  return { stub, thread, llmClient }
}

for (const stage of ['queued', 'dispatch']) {
  for (const reason of ['private', 'expired']) {
    test('A transfer blocked as ' + reason + ' at ' + stage + ' sends no text and spends nothing', async t => {
      const { thread, stub, llmClient } = fixture(t)
      const change = () => {
        if (reason === 'private') stub.masked = true
        else stub.now += carryTime
      }
      if (stage === 'queued') {
        const waiting = Promise.withResolvers()
        const first = llmClient._serialize(() => waiting.promise)
        const queued = Promise.withResolvers()
        const serialize = llmClient._serialize.bind(llmClient)
        llmClient._serialize = (...args) => { queued.resolve(); return serialize(...args) }
        const pending = assert.rejects(thread.ask(request), { code: reason })
        await queued.promise
        change()
        waiting.resolve()
        await first
        await pending
      } else {
        // Model the last queue turn between request preparation and fetch.
        const redact = llmClient._redactMessages.bind(llmClient)
        llmClient._redactMessages = messages => { queueMicrotask(change); return redact(messages) }
        await assert.rejects(thread.ask(request), { code: reason })
      }
      assert.equal(thread.version, 0)
      assert.equal(thread.live(), reason !== 'expired')
      assert.equal(llmClient.spentCashTodayUsd, 0)
      assert.deepEqual(stub.spend, [])
      assert.deepEqual(stub.sent, [])
    })
  }
}

test('Approved transfer dispatches once and settles only the measured amount', async t => {
  const { thread, stub, llmClient } = fixture(t)
  assert.deepEqual(await thread.ask(request), { text: 'К школе.', version: 1, saved: false })
  assert.equal(stub.sent.length, 1)
  assert.equal(stub.sent[0].messages.length, 2)
  assert.deepEqual(JSON.parse(stub.sent[0].messages[1].content), {
    excerpt: context, prior_turns: [], owner_question: request,
  })
  assert.equal(stub.spend.length, 2)
  assert.ok(stub.spend[0] > stub.spend[1])
  assert.equal(llmClient.spentCashTodayUsd, (120 * 0.001 + 12 * 0.002) / 1000)
})
