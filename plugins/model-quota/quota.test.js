import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, normalize } from './index.js'

const fakeKey = 'test-fixture.not-a-credential'
const limits = [
  { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 10, usage: 100, currentValue: 20 },
  { type: 'TOKENS_LIMIT', unit: 6, percentage: 125 },
  { type: 'TIME_LIMIT', unit: 5, number: 1, nextResetTime: Date.now() + 2000, percentage: 35 },
]
const ok = () => Response.json({ code: 200, success: true, data: { level: 'fixture', limits } })

function harness(t, opts = {}) {
  let route
  let cleanup
  let onKey
  let key = opts.initialKey
  const ctx = {
    credentials: {
      async resolve(ref) {
        assert.equal(ref, 'ZAI_API_KEY')
        return key === undefined ? undefined : { value: key }
      },
    },
    connection: {
      fetch: { register(entry) { route = entry } },
    },
    effect(callback) { cleanup = callback() },
    on(name, callback) {
      if (name === 'credentials/reference-updated') {
        onKey = callback
        return () => { onKey = undefined }
      }
      return () => {}
    },
  }
  t.after(() => cleanup?.())
  apply(ctx, opts.config)
  assert.equal(route.path, '/api/model-quota')
  assert.deepEqual(route.methods, ['GET', 'POST'])
  return {
    request: async (method = 'GET') => {
      const res = await route.fetch(new Request('https://localhost/api/model-quota', { method }))
      assert.equal(res.headers.get('cache-control'), 'no-store')
      return res.json()
    },
    changeKey(value) {
      key = value
      onKey('ZAI_API_KEY')
    },
    stop: () => cleanup(),
  }
}

test('quota windows use Z.AI codes and percentages from the response', () => {
  const view = normalize({ data: { limits } }, 'https://api.z.ai')
  assert.deepEqual(view.limits.map(l => [l.window, l.remainingPercent]), [
    ['fiveHour', 90],
    ['weekly', 0],
    ['other', 65],
  ])
  assert.equal(normalize({ data: { limits: [] } }, 'https://api.z.ai').limits.length, 0)
  assert.throws(() => normalize({ data: {} }, 'https://api.z.ai'))
})

test('refuses arbitrary origins, path overrides and unsafe timer values before mounting', () => {
  for (const config of [
    { baseURL: 'http://api.z.ai' },
    { baseURL: 'https://api.z.ai.evil.invalid' },
    { baseURL: 'https://api.z.ai@evil.invalid' },
    { baseURL: 'https://api.z.ai/proxy' },
    { quotaPath: '/anything-else' },
    { timeoutMs: Infinity },
    { refreshMs: 1 },
  ]) {
    assert.throws(() => apply({}, config), /model-quota:/)
  }
})

test('sends a raw credential to the fixed endpoint and coalesces startup and manual refresh', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.z.ai/api/monitor/usage/quota/limit')
    assert.equal(options.headers.Authorization, fakeKey)
    assert.equal(options.redirect, 'error')
    assert.equal(options.signal.aborted, false)
    return ok()
  })
  const fixture = harness(t, { initialKey: fakeKey })
  const views = await Promise.all([fixture.request('POST'), fixture.request('POST')])
  assert.equal(fetch.mock.callCount(), 1)
  assert.deepEqual(views[0], views[1])
  assert.equal(views[0].snapshot.limits[0].remainingPercent, 90)
  assert.equal(JSON.stringify(views[0]).includes(fakeKey), false)
})

test('keeps the previous snapshot on failure and redacts upstream and local error details', async t => {
  let result = ok()
  t.mock.method(globalThis, 'fetch', async () => {
    if (result instanceof Error) throw result
    return result
  })
  const fixture = harness(t, { initialKey: fakeKey })
  const first = await fixture.request('POST')
  for (const failure of [
    Response.json({ success: false, code: 401, msg: fakeKey }),
    Response.json({ data: {} }),
    new Error(fakeKey),
  ]) {
    result = failure
    const view = await fixture.request('POST')
    assert.deepEqual(view.snapshot, first.snapshot)
    assert.equal(view.fetchedAt, first.fetchedAt)
    assert.equal(view.error.code, 'model-quota/upstream')
    assert.equal(JSON.stringify(view).includes(fakeKey), false)
  }
})

test('rotating or removing a key clears the former account data', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { headers }) => {
    assert.equal(headers.Authorization, fakeKey)
    return ok()
  })
  const fixture = harness(t, { initialKey: fakeKey })
  assert.ok((await fixture.request('POST')).snapshot)
  fixture.changeKey(undefined)
  const after = await fixture.request('POST')
  assert.equal(after.snapshot, null)
  assert.equal(after.fetchedAt, 0)
  assert.equal(after.error.code, 'model-quota/no-key')
  assert.equal(fetch.mock.callCount(), 1)
})

test('stopping the plugin cancels an active request and prevents another poll', async t => {
  const started = Promise.withResolvers()
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      started.resolve()
    })
  })
  const fixture = harness(t, { initialKey: fakeKey })
  const result = fixture.request('POST')
  await started.promise
  assert.equal(fetch.mock.callCount(), 1)
  fixture.stop()
  assert.equal((await result).snapshot, null)
  await fixture.request('POST')
  assert.equal(fetch.mock.callCount(), 1)
})
