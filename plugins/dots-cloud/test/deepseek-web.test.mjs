import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { lookup, validateWeb } from '../src/deepseek-web.js'

const apiKey = randomUUID()
const denied = { code: 'web', message: 'web' }
const search = { kind: 'search', value: 'Осенняя конференция site:example.org' }
const read = { kind: 'read', value: 'https://example.org/about?page=2&lang=ru' }
const json = data => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } })
const unsafe = [
  'http://example.org', 'ftp://example.org', 'file:///tmp/index.html', '//example.org/x',
  'https://localhost', 'https://LocalHost.localdomain', 'https://metadata.google.internal',
  'https://office.lan/', 'https://intranet', 'https://printer.local/', 'https://router.home.arpa',
  'https://a.onion', 'https://srv.invalid', 'https://loop.localtest.me/',
  'https://127.0.0.1/', 'https://127.1', 'https://0177.1', 'https://0x7f000001',
  'https://2130706433', 'https://169.254.169.254/', 'https://[::1]/', 'https://[::ffff:7f00:1]/',
  'https://8.8.8.8/', 'https://127.0.0.1.nip.io/', 'https://127-0-0-1.sslip.io',
  'https://%31%32%37.0.0.1/', 'https://example.org:8080/', 'https://user@example.com/',
  'https://user:pass@example.com/', 'https://example.org\\@localhost', 'https://example.org/#private',
  'https://example.org/secret', 'https://example.org/%6cogin', 'https://example.org/s%65ssion/a',
  'https://example.org/%252Ftoken', 'https://example.org/bad%0a', 'https://example.org/\u202eabc',
  'https://example.org/%E2%80%AEabc', 'https://example.org/../docs', 'https://example.org/%2e%2e/docs',
  'https://example.org/?token=test', 'https://example.org/?%74oken=test',
  'https://example.org/?next=https://example.com', 'https://example.org/?q=https%3A%2F%2Fexample.com',
  'https://example.org/?q=hello%26password%3Dtest', 'https://example.org/?q=one&q=two',
  'https://example.org/?id=' + 'x'.repeat(60), 'https://example.org/?q=token', 'https://example.org/%zz',
  'https://example.org/?q=127.0.0.1', 'https://example.org/?q=office.local',
  'https://t.me/+abcde', 'https://telegram.me/joinchat/invite-code', 'https://example.org/data=x',
  'https://example.org/?X-Amz-Signature=x', 'https://example.org/' + 'a'.repeat(2050),
]

function fixture(data) {
  const calls = []
  let guards = 0
  const options = {
    apiKey, signal: new AbortController().signal,
    authorize: () => { guards++ },
    fetchFn: async (target, init) => {
      calls.push({
        target, method: init.method, redirect: init.redirect, credentials: init.credentials,
        authenticated: init.headers.authorization === 'Bearer ' + apiKey,
        type: init.headers['content-type'], body: JSON.parse(init.body),
      })
      return json(data)
    },
  }
  return { options, calls, guards: () => guards }
}

test('Search sends one text-only request to the fixed API and returns bounded distinct HTTPS evidence', async () => {
  const results = [
    null, { url: 'https://evil.local/', snippet: 'private' },
    { title: '<i>Пример</i>\u202e', url: 'https://example.org/a',
      summary: 'Кратко\n\u0000о проекте. https://localhost/a', snippet: 'short', content: 'not requested' },
    { url: 'https://EXAMPLE.ORG/a', snippet: 'duplicate' },
    { url: 'https://example.org/b', title: '', snippet: 'Аннотация' },
    ...Array.from({ length: 10 }, (_, n) => ({
      url: 'https://example.org/page/' + n, title: 'X'.repeat(500), summary: '💡'.repeat(5000),
    })),
  ]
  const { options, calls, guards } = fixture({ type: 'text', results })
  const sources = await lookup({ ...options, web: { ...search, url: 'https://ignored.invalid', count: 100 } })
  assert.equal(guards(), 2)
  assert.deepEqual(calls, [{
    target: 'https://api.deepseek.com/v1/tools/search', method: 'POST', redirect: 'error',
    credentials: 'omit', authenticated: true, type: 'application/json',
    body: { type: 'text', query: search.value, count: 5, need_content: false },
  }])
  assert.equal(sources.length, 5)
  assert.deepEqual(sources[0], { title: 'Пример', url: 'https://example.org/a', excerpt: 'Кратко о проекте.' })
  assert.deepEqual(sources[1], { title: 'example.org', url: 'https://example.org/b', excerpt: 'Аннотация' })
  assert.ok(sources.every(s => s.title.length <= 180 && s.excerpt.isWellFormed()))
  assert.ok(sources.reduce((sum, s) => sum + s.excerpt.length, 0) <= 8000)
})

test('Read sends the normalized owner URL only, never follows Markdown, and ignores provider-supplied target URLs', async () => {
  const { options, calls } = fixture({
    title: 'Article ' + apiKey, url: 'https://other.invalid/', content: [
      'First line', '<script src="https://unsafe.local/"></script>', '[link](http://127.0.0.1/)',
      'javascript:doSomething()', 'file:///etc/data', 'test ' + apiKey, 'a'.repeat(9000),
    ].join('\n'),
  })
  const [page] = await lookup({ ...options, web: read })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].target, 'https://api.deepseek.com/v1/tools/fetch')
  assert.deepEqual(calls[0].body, { url: read.value })
  assert.equal(page.url, read.value)
  assert.equal(page.excerpt.length, 8000)
  assert.ok(page.excerpt.startsWith('First line'))
  assert.ok(!JSON.stringify(page).includes(apiKey))
  assert.doesNotMatch(page.excerpt, /(?:127\.0|script|unsafe|file:|<|>|\p{Cc})/u)
  assert.equal(validateWeb({ kind: 'read', value: 'https://пример.рф/новости' }).value,
    'https://xn--e1afmkfd.xn--p1ai/%D0%BD%D0%BE%D0%B2%D0%BE%D1%81%D1%82%D0%B8')
})

test('Malformed or private destinations are refused before I/O and excluded from search results', async () => {
  const { options, calls } = fixture({ type: 'text', results: unsafe.filter(url => !url.includes('#')).map(url => ({ url, summary: 'unsafe' })) })
  for (const value of unsafe) {
    await assert.rejects(lookup({ ...options, web: { kind: 'read', value } }), denied)
  }
  for (const web of [
    null, {}, { kind: 'model', value: read.value }, { kind: 'search', value: '  ' },
    { kind: 'search', value: 'https://127.0.0.1' }, { kind: 'search', value: 'api_key=sensitive' },
    { kind: 'search', value: apiKey }, { kind: 'search', value: 'a'.repeat(2049) },
  ]) await assert.rejects(lookup({ ...options, web }), denied)
  assert.deepEqual(calls, [])
  assert.deepEqual(await lookup({ ...options, web: search }), [])
  assert.equal(calls.length, 1)
})

test('No requests after abort, missing authority or denied scope. Revoked results are suppressed.', async () => {
  const { options, calls } = fixture({ title: 'page', content: 'hello' })
  const signal = AbortSignal.abort(new Error('private'))
  for (const override of [{ signal }, { apiKey: '' }, { authorize: undefined }, { authorize: async () => false }]) {
    await assert.rejects(lookup({ ...options, ...override, web: read }), denied)
  }
  assert.equal(calls.length, 0)
  let allowed = true
  const authorize = async () => {
    if (!allowed) throw new Error('private')
    allowed = false
  }
  await assert.rejects(lookup({ ...options, authorize, web: read }), denied)
  assert.equal(calls.length, 1)
  const controller = new AbortController()
  await assert.rejects(lookup({ ...options, web: read, signal: controller.signal, fetchFn: async () => {
    controller.abort()
    return json({ content: 'must not escape' })
  } }), denied)
})

test('Oversize, redirected, malformed and provider errors stay generic, bounded and never retry', async () => {
  const { options } = fixture({})
  const tooBig = 1024 * 1024 + 1
  for (const failure of [
    () => new Response('private', { status: 429 }),
    () => new Response('private', { status: 302, headers: { location: 'https://example.org' } }),
    () => { throw new Error('private ' + apiKey) },
    () => new Response('{not json}'),
    () => new Response('{"content":"tiny"}', { headers: { 'content-length': String(tooBig) } }),
    () => json({ content: 'a'.repeat(tooBig) }), () => json({ title: 'empty', content: '' }),
  ]) {
    let count = 0
    await assert.rejects(lookup({ ...options, web: read, fetchFn: async () => { count++; return failure() } }), denied)
    assert.equal(count, 1)
  }
  await assert.rejects(lookup({ ...options, web: search, fetchFn: async () => json({ type: 'image', results: [] }) }), denied)
})

test('Provider fragments are stripped before validation and deduplication but owner fragments are rejected', async () => {
  const urls = Array.from({ length: 5 }, (_, i) => 'https://example.org/news/' + (i + 1))
  const { options, calls } = fixture({ type: 'text', results: [
    { url: 'https://localhost/#1', snippet: 'blocked' },
    { url: 'https://example.org/news?token=bad#ok', snippet: 'blocked' },
    ...urls.map((url, i) => ({ url: url + '#' + (i + 1), summary: 'Result' })),
    { url: urls[0] + '#other', summary: 'Duplicate' },
  ] })
  await assert.rejects(lookup({ ...options, web: { kind: 'read', value: urls[0] + '#1' } }), denied)
  assert.equal(calls.length, 0)
  assert.deepEqual((await lookup({ ...options, web: search })).map(row => row.url), urls)
})

test('Documentation with credential examples keeps useful extracts without passing any sample credentials on', async () => {
  const value = 'https://api-docs.deepseek.com/guides/search/'
  const { options, calls } = fixture({ title: 'Web Search', content: [
    '# Web Search', 'Supports full-text queries.',
    'curl https://api.deepseek.com/v1/tools/search',
    '-H "Authorization: Bearer <DeepSeek API Key>"',
    'Authorization: Bearer SAMPLE-HEADER', 'api_key = "SAMPLE-KEY"',
    'token:', 'SAMPLE-SECRET', '-----BEGIN PRIVATE KEY-----', 'SAMPLE-PEM', '-----END PRIVATE KEY-----',
    'The response includes a summary for each result.',
  ].join('\n') })
  const [page] = await lookup({ ...options, web: { kind: 'read', value } })
  assert.equal(calls.length, 1)
  assert.match(page.excerpt, /full-text queries/)
  assert.match(page.excerpt, /includes a summary/)
  assert.doesNotMatch(JSON.stringify(page), /Bearer|authorization|SAMPLE-|PRIVATE KEY|API Key/i)
})
