import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { AcpConnection, AcpExitError, AcpRpcError } from '../acp-client.js'

/** A harness-shaped subprocess handle whose child is two in-memory streams. */
function fakeHandle() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let exit
  const done = new Promise((resolve) => { exit = resolve })
  return {
    stdin,
    stdout,
    done,
    terminate: () => exit({ exitCode: null, signal: 'SIGTERM' }),
    waitForExit: async () => true,
    exit,
  }
}

const line = message => `${JSON.stringify(message)}\n`

test('requests resolve with responses and notifications reach the hook', async () => {
  const handle = fakeHandle()
  const seen = []
  const conn = new AcpConnection(handle, { onNotification: (method, params) => seen.push([method, params]) })
  const response = conn.request('session/prompt', { sessionId: 's', prompt: [] })
  const notification = line({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's' } })
  handle.stdout.write(notification.slice(0, 20))
  handle.stdout.write(notification.slice(20))
  handle.stdout.write(line({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }))
  assert.deepEqual(await response, { stopReason: 'end_turn' })
  assert.deepEqual(seen, [['session/update', { sessionId: 's' }]])
})

test('a JSON-RPC error rejects with AcpRpcError carrying the code', async () => {
  const handle = fakeHandle()
  const conn = new AcpConnection(handle)
  const request = conn.request('session/set_model', {})
  handle.stdout.write(line({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Unknown model ID: x' } }))
  await assert.rejects(request, (error) => error instanceof AcpRpcError && error.rpcCode === -32602 && /session\/set_model failed/.test(error.message))
})

test('server requests are answered through the hook and client failures become JSON-RPC errors', async () => {
  const handle = fakeHandle()
  const written = []
  handle.stdin.on('data', chunk => written.push(...chunk.toString().split('\n').filter(Boolean).map(JSON.parse)))
  const conn = new AcpConnection(handle, {
    onServerRequest: async (method, params) => {
      if (params.toolCall?.title === 'explode') throw new Error('nope')
      if (params.toolCall === undefined) return undefined
      return { outcome: { outcome: 'selected', optionId: params.options[0].optionId } }
    },
  })
  handle.stdout.write(line({ jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { toolCall: { title: 'ls' }, options: [{ optionId: 'allow' }] } }))
  handle.stdout.write(line({ jsonrpc: '2.0', id: 8, method: 'session/request_permission', params: { toolCall: { title: 'explode' }, options: [] } }))
  handle.stdout.write(line({ jsonrpc: '2.0', id: 9, method: 'session/request_permission', params: {} }))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(written, [
    { jsonrpc: '2.0', id: 7, result: { outcome: { outcome: 'selected', optionId: 'allow' } } },
    { jsonrpc: '2.0', id: 8, error: { code: -32603, message: 'nope' } },
    { jsonrpc: '2.0', id: 9, result: {} },
  ])
})

test('process exit rejects pending requests and notifies the hook once', async () => {
  const handle = fakeHandle()
  let exited = 0
  const conn = new AcpConnection(handle, { onExit: () => { exited += 1 } })
  const request = conn.request('session/prompt', {})
  handle.exit({ exitCode: 1, signal: null })
  await assert.rejects(request, (error) => error instanceof AcpExitError && error.code === 'TRANSPORT')
  assert.equal(exited, 1)
  await assert.rejects(conn.request('initialize', {}), AcpExitError)
})

test('an aborted signal rejects the request immediately', async () => {
  const handle = fakeHandle()
  const conn = new AcpConnection(handle)
  const controller = new AbortController()
  const request = conn.request('session/prompt', {}, controller.signal)
  controller.abort()
  await assert.rejects(request, (error) => error.name === 'AbortError')
  assert.equal(conn.pending.size, 0)
})
