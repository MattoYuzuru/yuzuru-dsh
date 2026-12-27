import test from 'node:test'
import assert from 'node:assert/strict'
import { debuggerEndpoint } from '../src/steel-render.js'

test('Steel accepts only an advertised private IPv4 resolved from the configured compose sidecar', async () => {
  const base = 'http://steel-browser:3000'
  const ip = '172.30.43.5'
  const lookups = []
  const resolve = async (name, options) => {
    lookups.push(name)
    assert.deepEqual(options, { all: true, verbatim: true })
    return [{ address: ip, family: 4 }]
  }
  for (const address of ['ws://' + ip + ':3000/session', 'ws://' + ip + ':9223/']) {
    assert.equal(await debuggerEndpoint(base, address, resolve), address)
  }
  await assert.rejects(() => debuggerEndpoint(base, 'ws://172.30.43.7:3000/', resolve))
  assert.deepEqual(lookups, ['steel-browser','steel-browser','steel-browser'])
  for (const host of ['other', 'localhost', '127.0.0.1', '0.0.0.0', '169.254.169.254', '8.8.8.8', '[::1]']) {
    await assert.rejects(() => debuggerEndpoint(base, 'ws://' + host + ':3000/', resolve))
  }
  for (const ws of ['ws://' + ip + ':9333/', 'wss://' + ip + ':3000/', 'ws://a@' + ip + ':3000/', null]) {
    await assert.rejects(() => debuggerEndpoint(base, ws, resolve))
  }
  await assert.rejects(() => debuggerEndpoint('http://alternate:3000', 'ws://' + ip + ':3000/', resolve))
  assert.equal(lookups.length, 3)
  await assert.rejects(() => debuggerEndpoint(base, 'ws://' + ip + ':3000/', async () => []))
  await assert.rejects(() => debuggerEndpoint(base, 'ws://' + ip + ':3000/', async () => { throw Error() }))
})
