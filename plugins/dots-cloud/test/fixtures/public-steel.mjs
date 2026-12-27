// Real Steel client and renderer. Only the sidecar, DNS and HTTPS origin are synthetic.
import http from 'node:http'
import { Readable } from 'node:stream'
import { SteelBrowserClient } from '../../src/steel-client.js'
import { acceptWebSocketUpgrade } from '../../src/ws.js'

export async function syntheticSteelPeer(t, { origin, url, redirect, privateDns, wrongHost, secondNavigation }) {
  const events = []
  const lookups = []
  const reads = []
  const releases = []
  const peer = { visible: '', creates: 0 }
  let baseUrl
  const sidecar = http.createServer((req, res) => {
    req.resume()
    if (req.url === '/v1/sessions') {
      peer.creates++
      const wsBase = wrongHost ? 'ws://untrusted.invalid' : baseUrl.replace('http:', 'ws:')
      res.end(JSON.stringify({ id: 'temporary', websocketUrl: wsBase + '/debug' }))
    } else if (req.url === '/v1/sessions/temporary/release') {
      releases.push(req.url)
      res.end('{}')
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  sidecar.on('upgrade', (req, socket, head) => {
    socket.once('end', () => socket.destroy())
    const ws = acceptWebSocketUpgrade(req, socket, head)
    const event = (method, params) => ws.sendJson({ sessionId: 'tab', method, params })
    const pause = (requestId, resourceType, url, method = 'GET') => event('Fetch.requestPaused', {
      requestId, resourceType, request: { url, method, headers: { Cookie: 'synthetic-only' } },
    })
    ws.on('message', raw => {
      const msg = JSON.parse(raw)
      const { id, method, params } = msg
      events.push(msg)
      const results = {
        'Target.createBrowserContext': { browserContextId: 'isolated' },
        'Target.createTarget': { targetId: 'page' },
        'Target.attachToTarget': { sessionId: 'tab' },
        'Page.navigate': { frameId: 'frame' },
        'Page.createIsolatedWorld': { executionContextId: 7 },
        'Runtime.evaluate': { result: { value: { url: origin + '/final', text: peer.visible } } },
      }
      ws.sendJson({ id, result: results[method] || {} })
      if (method === 'Page.navigate') pause('doc', 'Document', params.url)
      if (method === 'Fetch.fulfillRequest' && params.requestId === 'doc') {
        pause('script', 'Script', origin + '/app.js')
        pause('other', 'Fetch', 'https://other.example/')
        pause('post', 'XHR', origin + '/update', 'POST')
        pause('worker', 'Worker', origin + '/worker.js')
        if (secondNavigation) pause('nav', 'Document', 'https://other.example/')
        event('Page.loadEventFired', {})
      }
    })
  })
  await new Promise(resolve => sidecar.listen(0, '127.0.0.1', resolve))
  baseUrl = 'http://127.0.0.1:' + sidecar.address().port
  t.after(() => new Promise(resolve => sidecar.close(resolve)))
  const steel = new SteelBrowserClient({
    baseUrl, requestTimeoutMs: 3000,
    dnsLookup: async host => {
      lookups.push(host)
      return [{ address: privateDns ? '127.0.0.1' : '93.184.216.34' }]
    },
    readPageRequest: async ctx => {
      reads.push(ctx)
      if (ctx.url === url) return { status: 302, location: redirect || '/final' }
      const res = Readable.from([Buffer.from('synthetic resource')])
      res.headers = { 'content-type': ctx.url.endsWith('app.js') ? 'text/javascript' : 'text/html', 'set-cookie': 'private' }
      return { status: 200, resource: await ctx.consumeResponse(res) }
    },
  })
  return Object.assign(peer, { events, lookups, reads, releases, steel })
}
