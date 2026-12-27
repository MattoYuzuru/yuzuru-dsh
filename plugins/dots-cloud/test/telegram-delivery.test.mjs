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

test('Cooldown survives a cold start, including rate limits during media download', async () => {
  let now = 55, until = 0
  const monitor = deliveryMonitor(null, { clock: () => now, onLimit: date => { until = date } })
  monitor.limit(failure('rate', 76))
  assert.equal(until, 76055)
  now += 10_000
  const delays = []
  const restarted = deliveryMonitor(null, {
    clock: () => now, limitedUntil: until,
    delay: async ms => { now += ms; delays.push(ms) },
  })
  const signal = new AbortController().signal
  await assert.rejects(restarted.send(() => assert.fail('avoid progress during cooldown'), {
    signal, messageId: 7, mode: 'pulse',
  }), { code: 'rate' })
  await restarted.send(() => ({ message_id: 7 }), { signal, messageId: 7, mode: 'finish' })
  assert.deepEqual(delays, [66_000])
  assert.equal(deliveryMonitor(null, { limitedUntil: Number.MAX_SAFE_INTEGER }).wait(), 0)
})

test('Heartbeats require successful polling and completion timings separate the last stage', () => {
  let now = 0
  const events = []
  const monitor = deliveryMonitor(row => events.push(row), { clock: () => now })
  const beat = () => events.filter(e => e.outcome === 'heartbeat')
  monitor.poll('waiting')
  now += 24000
  monitor.poll('received')
  assert.deepEqual(beat(), [{ stage: 'poll', outcome: 'heartbeat', ms: 24000, attempt: 1 }])
  for (let i = 0; i < 2; i++) {
    monitor.poll('waiting')
    now += 24000
    monitor.poll('received')
  }
  assert.equal(beat().length, 1)
  monitor.poll('waiting')
  now += 34000
  monitor.poll('retry', failure('timeout'))
  assert.equal(beat().length, 1)
  now += 5000
  monitor.poll('waiting')
  now += 150
  monitor.poll('received')
  assert.equal(beat().length, 2)
  assert.equal(beat().at(-1).ms, 150)
  assert.ok(events.some(e => e.outcome === 'resumed'))
  const advance = monitor.begin()
  now += 123
  advance('speech')
  now += 13100
  advance('model')
  now += 1500
  advance('delivery')
  now += 76123
  advance('delivered')
  assert.deepEqual(events.at(-1), {
    stage: 'delivery', outcome: 'delivered', ms: 90846, stageMs: 76123, attempt: 1,
  })
})
