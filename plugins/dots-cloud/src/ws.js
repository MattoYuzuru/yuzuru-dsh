/**
 * Zero-dependency RFC 6455 WebSocket Server & Client for Node 24+/26.
 *
 * Implements:
 *  - HTTP/1.1 Upgrade handshake with Sec-WebSocket-Key / Sec-WebSocket-Accept
 *  - Frame encoding/decoding (text, binary, continuation/fragmentation, ping, pong, close)
 *  - Mandatory client->server masking & unmasked server->client frames per RFC 6455
 *  - Max payload size enforcement & graceful close handshake
 *  - EventEmitter interface (`message`, `close`, `error`, `ping`, `pong`, `open`)
 */

import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export const OPCODE = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
})

export function computeAcceptKey(secWebSocketKey) {
  return crypto
    .createHash('sha1')
    .update(String(secWebSocketKey).trim() + WS_GUID)
    .digest('base64')
}

export function encodeFrame(opcode, payloadBuf, { mask = false, fin = true } = {}) {
  const payload = Buffer.isBuffer(payloadBuf)
    ? payloadBuf
    : Buffer.from(payloadBuf ?? '')
  const len = payload.length
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
  const maskBit = mask ? 0x80 : 0x00

  let headerLen = 2
  if (len >= 126 && len < 65536) headerLen += 2
  else if (len >= 65536) headerLen += 8

  const maskLen = mask ? 4 : 0
  const frame = Buffer.allocUnsafe(headerLen + maskLen + len)
  frame[0] = firstByte

  let offset = 2
  if (len < 126) {
    frame[1] = maskBit | len
  } else if (len < 65536) {
    frame[1] = maskBit | 126
    frame.writeUInt16BE(len, 2)
    offset = 4
  } else {
    frame[1] = maskBit | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
    offset = 10
  }

  if (mask) {
    const maskKey = crypto.randomBytes(4)
    maskKey.copy(frame, offset)
    offset += 4
    for (let i = 0; i < len; i++) {
      frame[offset + i] = payload[i] ^ maskKey[i & 3]
    }
  } else {
    payload.copy(frame, offset)
  }

  return frame
}

export class WebSocketConnection extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket
   * @param {{ isServer: boolean, maxPayloadBytes?: number }} opts
   */
  constructor(socket, { isServer, maxPayloadBytes = 4 * 1024 * 1024 } = {}) {
    super()
    this.socket = socket
    this.isServer = Boolean(isServer)
    this.maxPayloadBytes = maxPayloadBytes
    this.readyState = 1 // OPEN
    this._buffer = Buffer.alloc(0)
    this._fragments = []
    this._fragmentOpcode = null
    this._fragmentBytes = 0
    this._closed = false

    socket.setNoDelay?.(true)

    this._onData = (chunk) => this._handleData(chunk)
    this._onClose = () => this._finalizeClose(1006, '')
    this._onError = (err) => {
      if (this.listenerCount('error') > 0) this.emit('error', err)
      this._finalizeClose(1006, err?.message || 'socket error')
    }

    socket.on('data', this._onData)
    socket.on('close', this._onClose)
    socket.on('error', this._onError)
  }

  get isOpen() {
    return this.readyState === 1 && !this._closed && !this.socket.destroyed
  }

  send(data) {
    if (!this.isOpen) {
      throw new Error('WebSocket is not open')
    }
    const isBuf = Buffer.isBuffer(data)
    const opcode = isBuf ? OPCODE.BINARY : OPCODE.TEXT
    const buf = isBuf ? data : Buffer.from(String(data), 'utf8')
    const frame = encodeFrame(opcode, buf, { mask: !this.isServer })
    this.socket.write(frame)
  }

  sendJson(obj) {
    this.send(JSON.stringify(obj))
  }

  ping(payload = '') {
    if (!this.isOpen) return
    const frame = encodeFrame(OPCODE.PING, Buffer.from(payload), { mask: !this.isServer })
    this.socket.write(frame)
  }

  pong(payload = '') {
    if (!this.isOpen) return
    const frame = encodeFrame(OPCODE.PONG, Buffer.from(payload), { mask: !this.isServer })
    this.socket.write(frame)
  }

  close(code = 1000, reason = '') {
    if (this._closed || this.readyState >= 2) return
    this.readyState = 2 // CLOSING
    try {
      const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123)
      const body = Buffer.allocUnsafe(2 + reasonBuf.length)
      body.writeUInt16BE(code, 0)
      reasonBuf.copy(body, 2)
      const frame = encodeFrame(OPCODE.CLOSE, body, { mask: !this.isServer })
      if (!this.socket.destroyed) {
        this.socket.write(frame, () => {
          this.socket.end()
        })
      }
    } catch {
      // Ignore write-after-end during shutdown
    }
    setTimeout(() => {
      if (!this._closed) {
        try { this.socket.destroy() } catch {}
        this._finalizeClose(code, reason)
      }
    }, 300).unref?.()
  }

  terminate() {
    if (!this.socket.destroyed) {
      try { this.socket.destroy() } catch {}
    }
    this._finalizeClose(1006, 'terminated')
  }

  _finalizeClose(code, reason) {
    if (this._closed) return
    this._closed = true
    this.readyState = 3 // CLOSED
    this.socket.off('data', this._onData)
    this.socket.off('close', this._onClose)
    this.socket.off('error', this._onError)
    this.emit('close', { code, reason })
  }

  _protocolError(code, reason) {
    this.close(code, reason)
  }

  _handleData(chunk) {
    if (this._closed) return
    this._buffer = this._buffer.length === 0
      ? chunk
      : Buffer.concat([this._buffer, chunk])

    while (this._buffer.length >= 2 && !this._closed) {
      const b0 = this._buffer[0]
      const b1 = this._buffer[1]
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (rsv !== 0) {
        return this._protocolError(1002, 'non-zero RSV bits')
      }
      if (this.isServer && !masked) {
        return this._protocolError(1002, 'client frame must be masked')
      }
      if (!this.isServer && masked) {
        return this._protocolError(1002, 'server frame must not be masked')
      }

      if (payloadLen === 126) {
        if (this._buffer.length < offset + 2) return
        payloadLen = this._buffer.readUInt16BE(offset)
        offset += 2
      } else if (payloadLen === 127) {
        if (this._buffer.length < offset + 8) return
        const bigLen = this._buffer.readBigUInt64BE(offset)
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          return this._protocolError(1009, 'payload too large')
        }
        payloadLen = Number(bigLen)
        offset += 8
      }

      if (payloadLen > this.maxPayloadBytes) {
        return this._protocolError(1009, 'payload too large')
      }

      const maskLen = masked ? 4 : 0
      const totalLen = offset + maskLen + payloadLen
      if (this._buffer.length < totalLen) return

      let payload
      if (masked) {
        const maskKey = this._buffer.subarray(offset, offset + 4)
        offset += 4
        payload = Buffer.allocUnsafe(payloadLen)
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = this._buffer[offset + i] ^ maskKey[i & 3]
        }
      } else {
        payload = Buffer.from(this._buffer.subarray(offset, offset + payloadLen))
      }

      this._buffer = this._buffer.subarray(totalLen)
      this._dispatchFrame(fin, opcode, payload)
    }
  }

  _dispatchFrame(fin, opcode, payload) {
    // Control frames
    if ((opcode & 0x08) !== 0) {
      if (!fin || payload.length > 125) {
        return this._protocolError(1002, 'invalid control frame')
      }
      if (opcode === OPCODE.CLOSE) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
        if (this.readyState === 1) {
          this.close(code, reason)
        }
        this._finalizeClose(code, reason)
        return
      }
      if (opcode === OPCODE.PING) {
        this.pong(payload)
        this.emit('ping', payload)
        return
      }
      if (opcode === OPCODE.PONG) {
        this.emit('pong', payload)
        return
      }
      return this._protocolError(1002, 'unknown control opcode')
    }

    // Data frames
    if (opcode === OPCODE.TEXT || opcode === OPCODE.BINARY) {
      if (this._fragmentOpcode !== null) {
        return this._protocolError(1002, 'nested fragmented message')
      }
      if (fin) {
        this.emit('message', opcode === OPCODE.TEXT ? payload.toString('utf8') : payload, opcode === OPCODE.BINARY)
        return
      }
      this._fragmentOpcode = opcode
      this._fragments = [payload]
      this._fragmentBytes = payload.length
      return
    }

    if (opcode === OPCODE.CONTINUATION) {
      if (this._fragmentOpcode === null) {
        return this._protocolError(1002, 'unexpected continuation frame')
      }
      this._fragmentBytes += payload.length
      if (this._fragmentBytes > this.maxPayloadBytes) {
        return this._protocolError(1009, 'fragmented payload too large')
      }
      this._fragments.push(payload)
      if (fin) {
        const full = Buffer.concat(this._fragments)
        const op = this._fragmentOpcode
        this._fragmentOpcode = null
        this._fragments = []
        this._fragmentBytes = 0
        this.emit('message', op === OPCODE.TEXT ? full.toString('utf8') : full, op === OPCODE.BINARY)
      }
      return
    }

    return this._protocolError(1002, 'unknown data opcode')
  }
}

/**
 * Complete an HTTP Upgrade request on the server side and return a WebSocketConnection.
 */
export function acceptWebSocketUpgrade(req, socket, head, { maxPayloadBytes = 4 * 1024 * 1024 } = {}) {
  const upgrade = String(req.headers.upgrade || '').toLowerCase()
  const key = req.headers['sec-websocket-key']
  const version = String(req.headers['sec-websocket-version'] || '')
  if (upgrade !== 'websocket' || !key || version !== '13') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return null
  }
  const accept = computeAcceptKey(key)
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n')
  socket.write(headers)

  const ws = new WebSocketConnection(socket, { isServer: true, maxPayloadBytes })
  if (head && head.length > 0) {
    ws._handleData(head)
  }
  return ws
}

/**
 * Connect an outbound RFC 6455 WebSocket client.
 *
 * @param {string} urlStr ws:// or wss:// URL
 * @param {{ headers?: Record<string, string>, timeoutMs?: number, maxPayloadBytes?: number, rejectUnauthorized?: boolean }} [opts]
 * @returns {Promise<WebSocketConnection>}
 */
export function connectWebSocket(urlStr, opts = {}) {
  const {
    headers = {},
    timeoutMs = 5000,
    maxPayloadBytes = 4 * 1024 * 1024,
    rejectUnauthorized = true,
  } = opts

  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr)
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(parsed.protocol)) {
      reject(new Error(`Unsupported WebSocket URL scheme: ${parsed.protocol}`))
      return
    }
    if (parsed.username || parsed.password) {
      reject(new Error('WebSocket URL must not contain userinfo credentials'))
      return
    }
    const isSecure = parsed.protocol === 'wss:' || parsed.protocol === 'https:'
    const clientMod = isSecure ? https : http
    const key = crypto.randomBytes(16).toString('base64')
    const expectedAccept = computeAcceptKey(key)

    let settled = false
    const finishErr = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    }

    const req = clientMod.request({
      hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      rejectUnauthorized,
      headers: {
        ...headers,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    })

    const timer = setTimeout(() => {
      req.destroy(new Error(`WebSocket connect timeout (${timeoutMs}ms)`))
    }, timeoutMs)

    req.on('upgrade', (res, socket, head) => {
      if (settled) {
        socket.destroy()
        return
      }
      const accept = String(res.headers['sec-websocket-accept'] || '')
      if (accept !== expectedAccept) {
        socket.destroy()
        return finishErr(new Error('Invalid Sec-WebSocket-Accept from server'))
      }
      settled = true
      clearTimeout(timer)
      const ws = new WebSocketConnection(socket, { isServer: false, maxPayloadBytes })
      if (head && head.length > 0) {
        ws._handleData(head)
      }
      resolve(ws)
    })

    req.on('response', (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8').slice(0, 300)
        finishErr(new Error(`WebSocket upgrade rejected with HTTP ${res.statusCode}: ${body}`))
      })
    })

    req.on('error', (err) => finishErr(err))
    req.end()
  })
}
