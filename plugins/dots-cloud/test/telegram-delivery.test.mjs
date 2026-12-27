import test from 'node:test'
import assert from 'node:assert/strict'
import { failure } from '../src/remote-shared/bot-api.js'
import { deliveryMonitor } from '../src/remote-shared/delivery.js'

test('A 76 second outbound cooldown delays only the acknowledged edit and rechecks authorization when it expires', async () => {
  const events = [], delays = []
  let now = 0, calls = 0, checks = 0
  const monitor = deliveryMonitor(row => events.push(row), {
    clock: () => now,
    delay: async ms => {
      delays.push(ms)
      assert.equal(monitor.status().waitMs, ms)
      await assert.rejects(monitor.send(() => assert.fail('avoid extra requests'), {
        mode: 'pulse', messageId: 55, signal: new AbortController().signal,
      }), { code: 'rate' })
      now += ms
    },
  })
  const edit = async () => {
    if (!calls++) throw failure('rate', 76)
    return { message_id: 55 }
  }
  const opts = { mode: 'answer', signal: new AbortController().signal, messageId: 55, check: () => { checks++ } }
  assert.equal((await monitor.send(edit, opts)).message_id, 55)
  assert.deepEqual(delays, [76000])
  assert.equal(checks, 2)
  assert.equal(calls, 2)
  assert.equal(events.at(-1).outcome, 'recovered')
  calls = checks = 0
  await assert.rejects(monitor.send(edit, { ...opts, check: () => { if (checks++) throw failure('paused') } }), { code: 'paused' })
  assert.equal(calls, 1)
})

test('No automatic replay of ambiguous sends. Repeated edits respect cancellation and limit retries', async () => {
  const abort = new AbortController()
  let calls = 0
  const lost = () => { calls++; throw failure('network') }
  const opts = { mode: 'answer', signal: abort.signal }
  const monitor = deliveryMonitor(() => { throw new Error('test observer failure') }, { delay: async () => {} })
  await assert.rejects(monitor.send(lost, opts), { code: 'network' })
  assert.equal(calls, 1)
  calls = 0
  await assert.rejects(monitor.send(lost, { ...opts, messageId: 1 }), { code: 'network' })
  assert.equal(calls, 4)
  calls = 0
  const stopping = deliveryMonitor(null, { delay: async () => abort.abort() })
  await assert.rejects(stopping.send(lost, { ...opts, messageId: 1 }), { name: 'AbortError' })
  assert.equal(calls, 1)
})
