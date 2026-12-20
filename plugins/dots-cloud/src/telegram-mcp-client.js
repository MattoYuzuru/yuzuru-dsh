/**
 * Zero-dependency Streamable-HTTP MCP Client for `telegram-mcp` (NO BotFather token needed!).
 *
 * Supports BOTH clean deployment modes:
 *  - Mode 1 (`cloud_mcp`): Direct Streamable-HTTP JSON-RPC 2.0 to the user's 24/7 `telegram-mcp`
 *    container (configured URL, e.g. `http://telegram-mcp:8765/mcp` inside compose).
 *  - Mode 2 (`mac_bridge`): Reverse-RPC via `bridgeHub.invokeLocalTool({ capability: 'local.telegram', ... })`
 *    when `telegram-mcp` stays on the user's Mac (`127.0.0.1:8765/mcp`).
 *  - Mode `auto`: Prefers direct `cloud_mcp` when configured/reachable, automatically falls back to `mac_bridge`!
 *
 * Implements MCP Streamable-HTTP handshake (`initialize` -> `Mcp-Session-Id` -> `notifications/initialized`),
 * both JSON and `text/event-stream` (SSE) responses, exact `telegram-mcp` tool names
 * (`send_message`, `reply_to_message`, `get_messages_after`, `list_messages`, `get_messages`, `get_me`),
 * and incoming command parsing (`/stopall`, `/resume`, `/approve`, `/reject`, `/snooze`, `/sync`, `/status`, `/dot ...`).
 */

import crypto from 'node:crypto'
import { readResponseTextBounded } from './http-utils.js'

export function parseTelegramCommand(text) {
  const raw = String(text || '').trim()
  if (!raw) return null

  const cmdMatch = raw.match(/^\/([a-zA-Z0-9_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/)
  if (!cmdMatch) {
    return { type: 'reply', text: raw }
  }

  const cmd = cmdMatch[1].toLowerCase()
  const rest = (cmdMatch[2] || '').trim()
  const tokens = rest ? rest.split(/\s+/) : []

  switch (cmd) {
    case 'stopall':
    case 'kill':
      return { type: 'stopall', reason: rest || 'telegram_stopall' }
    case 'resume':
    case 'startall':
      return { type: 'resume' }
    case 'approve':
      return { type: 'approve', approvalId: tokens[0] || null, note: tokens.slice(1).join(' ') || '' }
    case 'reject':
    case 'deny':
      return { type: 'reject', approvalId: tokens[0] || null, note: tokens.slice(1).join(' ') || '' }
    case 'snooze':
      return { type: 'snooze', approvalId: tokens[0] || null, duration: tokens[1] || '1h' }
    case 'sync':
      return { type: 'sync' }
    case 'status':
      return { type: 'status' }
    case 'dot':
      return { type: 'dot', botId: tokens[0] || null, prompt: tokens.slice(1).join(' ') }
    default:
      return { type: 'unknown_command', command: cmd, args: rest }
  }
}

export function parseDurationMs(spec = '1h') {
  const m = String(spec || '').trim().match(/^(\d+)\s*(s|m|h|d)?$/i)
  if (!m) return 60 * 60 * 1000
  const n = Number(m[1])
  const unit = (m[2] || 'm').toLowerCase()
  if (unit === 's') return n * 1000
  if (unit === 'm') return n * 60 * 1000
  if (unit === 'h') return n * 60 * 60 * 1000
  if (unit === 'd') return n * 24 * 60 * 60 * 1000
  return n * 60 * 1000
}

/**
 * Extract the last JSON-RPC message from either `application/json` or `text/event-stream` (SSE).
 */
export function parseMcpHttpBody(contentType, bodyText) {
  const ct = String(contentType || '').toLowerCase()
  const trimmed = String(bodyText || '').trim()
  if (!trimmed) return null

  if (ct.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const messages = []
    for (const block of trimmed.split(/\r?\n\r?\n/)) {
      const dataLines = []
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim())
        }
      }
      if (dataLines.length > 0) {
        const joined = dataLines.join('\n')
        try {
          messages.push(JSON.parse(joined))
        } catch {
          // Ignore non-JSON heartbeat comments
        }
      }
    }
    return messages.length > 0 ? messages[messages.length - 1] : null
  }

  return JSON.parse(trimmed)
}

/**
 * Unwrap MCP `tools/call` `content[]` text payload into structured data or plain text.
 */
export function unwrapMcpToolResult(result) {
  if (!result) return null
  if (result.structuredContent !== undefined) return result.structuredContent
  if (Array.isArray(result.content)) {
    const texts = result.content
      .filter(c => c && c.type === 'text' && typeof c.text === 'string')
      .map(c => c.text)
    const combined = texts.join('\n').trim()
    if (!combined) return result
    try {
      return JSON.parse(combined)
    } catch {
      return combined
    }
  }
  return result
}

/** Extract `message_id=<id>` or JSON `{ message_id }` from `telegram-mcp` `send_message` output. */
export function extractSentMessageId(unwrapped) {
  if (!unwrapped) return null
  if (typeof unwrapped === 'object' && unwrapped.message_id != null) {
    return String(unwrapped.message_id)
  }
  const str = String(unwrapped)
  const m = str.match(/message_id=(\d+)/)
  return m ? m[1] : null
}

/** Normalize messages returned from `get_messages_after`, `list_messages`, or `get_messages`. */
export function normalizeTelegramMessages(unwrapped) {
  if (!unwrapped) return []
  if (Array.isArray(unwrapped)) return unwrapped
  if (typeof unwrapped === 'object') {
    if (Array.isArray(unwrapped.messages)) return unwrapped.messages
    if (Array.isArray(unwrapped.items)) return unwrapped.items
  }
  if (typeof unwrapped === 'string') {
    // Parse text lines like "[123] sender: text" or "ID: 123 | ..."
    const out = []
    for (const line of unwrapped.split(/\r?\n/)) {
      const m = line.match(/^(?:\[?(\d+)\]?|ID:\s*(\d+))\s*[-|:]?\s*(?:([^:]+):\s*)?(.*)$/)
      if (m) {
        const id = Number(m[1] || m[2])
        if (Number.isFinite(id)) {
          out.push({ id, sender: (m[3] || '').trim(), text: (m[4] || '').trim() })
        }
      }
    }
    return out
  }
  return []
}

export class TelegramMcpClient {
  /**
   * @param {{
   *   mode?: 'cloud_mcp' | 'mac_bridge' | 'auto',
   *   mcpUrl?: string,
   *   targetChatId?: string | number,
   *   account?: string | null,
   *   authToken?: string | null,
   *   bridgeHub?: import('./bridge-hub.js').BridgeHub | null,
   *   fetchFn?: typeof fetch,
   *   timeoutMs?: number,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.mode = opts.mode || 'auto'
    this.mcpUrl = opts.mcpUrl || null
    this.targetChatId = opts.targetChatId ?? 'me'
    this.account = opts.account ?? null
    this.authToken = opts.authToken ?? null
    this.bridgeHub = opts.bridgeHub ?? null
    this.fetchFn = opts.fetchFn || globalThis.fetch
    this.timeoutMs = opts.timeoutMs ?? 15_000

    this.sessionId = null
    this.initialized = false
    this._reqSeq = 1
  }

  _nextId() {
    this._reqSeq += 1
    return `tgmcp_${this._reqSeq}_${crypto.randomUUID().slice(0, 6)}`
  }

  _headers() {
    const h = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (this.sessionId) h['mcp-session-id'] = this.sessionId
    if (this.authToken) h.authorization = `Bearer ${this.authToken}`
    return h
  }

  async _httpRpc(method, params = {}, { isNotification = false } = {}) {
    if (!this.mcpUrl) {
      const err = new Error('telegram-mcp mcpUrl is not configured')
      err.code = 'TELEGRAM_MCP_NO_URL'
      throw err
    }

    const body = isNotification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id: this._nextId(), method, params }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await this.fetchFn(this.mcpUrl, {
        method: 'POST',
        redirect: 'error',
        headers: this._headers(),
        body: JSON.stringify(body),
        signal: controller.signal,
      })

      const sid = res.headers?.get?.('mcp-session-id')
      if (sid) this.sessionId = sid

      if (!res.ok) {
        const text = await readResponseTextBounded(res, 4096).catch(() => '')
        const err = new Error(`telegram-mcp HTTP ${res.status}: ${text.slice(0, 200)}`)
        err.statusCode = res.status
        throw err
      }

      if (isNotification || res.status === 202 || res.status === 204) {
        return null
      }

      const rawText = await readResponseTextBounded(res, 8 * 1024 * 1024)
      const msg = parseMcpHttpBody(res.headers?.get?.('content-type') || 'application/json', rawText)
      if (msg?.error) {
        const err = new Error(msg.error.message || 'MCP JSON-RPC error')
        err.code = msg.error.code
        throw err
      }
      return msg?.result ?? msg
    } finally {
      clearTimeout(timer)
    }
  }

  async initialize() {
    if (this.initialized && this.sessionId) return true
    await this._httpRpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'dsh-dots-cloud', version: '1.0.0' },
    })
    await this._httpRpc('notifications/initialized', {}, { isNotification: true }).catch(() => {})
    this.initialized = true
    return true
  }

  /**
   * Call any `telegram-mcp` tool using Mode 1 (`cloud_mcp`) or Mode 2 (`mac_bridge`).
   */
  async callTool(toolName, args = {}) {
    const cleanArgs = { ...args }
    if (this.account && cleanArgs.account === undefined) {
      cleanArgs.account = this.account
    }

    const canDirect = (this.mode === 'cloud_mcp' || this.mode === 'auto') && Boolean(this.mcpUrl)
    const canBridge = (this.mode === 'mac_bridge' || this.mode === 'auto') && Boolean(this.bridgeHub?.hasOnlineCapability('local.telegram'))

    if (canDirect) {
      try {
        if (!this.initialized) {
          await this.initialize()
        }
        const raw = await this._httpRpc('tools/call', { name: toolName, arguments: cleanArgs })
        if (raw?.isError) {
          throw new Error(String(unwrapMcpToolResult(raw) || `telegram-mcp tool ${toolName} returned isError`))
        }
        return { via: 'cloud_mcp', raw, data: unwrapMcpToolResult(raw) }
      } catch (err) {
        // Reset session on 404/session-expired and retry once before falling back to Mac bridge
        if (err?.statusCode === 404 || /session/i.test(err?.message || '')) {
          this.sessionId = null
          this.initialized = false
          try {
            await this.initialize()
            const retryRaw = await this._httpRpc('tools/call', { name: toolName, arguments: cleanArgs })
            if (retryRaw?.isError) {
              throw new Error(String(unwrapMcpToolResult(retryRaw) || `telegram-mcp tool ${toolName} returned isError`))
            }
            return { via: 'cloud_mcp', raw: retryRaw, data: unwrapMcpToolResult(retryRaw) }
          } catch (retryErr) {
            if (!canBridge) throw retryErr
          }
        } else if (!canBridge) {
          throw err
        }
      }
    }

    if (canBridge) {
      const res = await this.bridgeHub.invokeLocalTool({
        capability: 'local.telegram',
        action: toolName,
        args: cleanArgs,
      })
      return { via: 'mac_bridge', raw: res, data: unwrapMcpToolResult(res) }
    }

    const err = new Error(`No telegram-mcp transport available (mode=${this.mode})`)
    err.code = 'TELEGRAM_UNAVAILABLE'
    throw err
  }

  async getMe() {
    const res = await this.callTool('get_me', {})
    return res.data
  }

  async sendMessage(message, { chatId = this.targetChatId, parseMode = null, replyTo = null, silent = false } = {}) {
    const args = {
      chat_id: chatId,
      message: String(message),
      silent: Boolean(silent),
    }
    if (parseMode) args.parse_mode = parseMode
    if (replyTo != null) args.reply_to = Number(replyTo)

    const res = await this.callTool('send_message', args)
    return {
      via: res.via,
      messageId: extractSentMessageId(res.data),
      raw: res.data,
    }
  }

  async replyToMessage(messageId, text, { chatId = this.targetChatId, parseMode = null, silent = false } = {}) {
    const args = {
      chat_id: chatId,
      message_id: Number(messageId),
      text: String(text),
      silent: Boolean(silent),
    }
    if (parseMode) args.parse_mode = parseMode

    const res = await this.callTool('reply_to_message', args)
    return {
      via: res.via,
      messageId: extractSentMessageId(res.data),
      raw: res.data,
    }
  }

  /**
   * Poll incoming messages newer than `afterId` using `get_messages_after` (falling back to `list_messages` / `get_messages`).
   */
  async pollMessages({ chatId = this.targetChatId, afterId = null, limit = 50 } = {}) {
    const args = { chat_id: chatId, limit }
    if (afterId != null && Number(afterId) >= 0) {
      args.after_id = Number(afterId)
    }

    try {
      const res = await this.callTool('get_messages_after', args)
      const messages = normalizeTelegramMessages(res.data)
      const nextAfterId = (res.data && typeof res.data === 'object' && res.data.next_after_id != null)
        ? Number(res.data.next_after_id)
        : (messages.length > 0 ? Math.max(...messages.map(m => Number(m.id || 0))) : afterId)
      return { via: res.via, messages, nextAfterId }
    } catch {
      const res = await this.callTool('list_messages', { chat_id: chatId, limit })
      const all = normalizeTelegramMessages(res.data)
      const filtered = afterId != null
        ? all.filter(m => Number(m.id || 0) > Number(afterId))
        : all
      filtered.sort((a, b) => Number(a.id || 0) - Number(b.id || 0))
      const nextAfterId = filtered.length > 0 ? Number(filtered[filtered.length - 1].id) : afterId
      return { via: res.via, messages: filtered, nextAfterId }
    }
  }
}
