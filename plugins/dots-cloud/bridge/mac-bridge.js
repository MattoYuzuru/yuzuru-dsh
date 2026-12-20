#!/usr/bin/env node
/**
 * Mac Laptop Bridge Daemon (`bridge/mac-bridge.js`)
 *
 * Implements:
 *  - Transport Failover: probes a user-configured primary cloud URL (800ms timeout) and
 *    automatically falls back to a persistent SSH local forward (`127.0.0.1:<localPort>`) when
 *    configured, re-probing the primary transport periodically to switch back seamlessly.
 *  - Outbound Authenticated RFC 6455 WS to `/api/bridge/ws` (zero inbound ports on Mac).
 *  - `FencingEpoch` Guard + Idempotency Ring Buffer preventing split-brain duplicate executions.
 *  - Pluggable Local Reverse-RPC Handlers (`local.fs`, `local.siyuan`, `local.agent_chrome`,
 *    `local.cua`, `local.voice`, `local.cli_agents`, `local.telegram` for Mode 2).
 *  - Clean `bridge.draining` handshake on `SIGTERM` / macOS sleep.
 *  - Persistent SQLite Offline `sync_outbox` + Automatic Bidirectional Sync Scheduler:
 *      startup / wake + every 5 min + daily at 00:00 local time + on-demand local HTTP trigger
 *      with jittered exponential backoff retry (`min(300s, 1s * 2^attempts) * rand(0.5, 1.0)`).
 *  - Optional Mode 1 local TCP forwarder (`127.0.0.1:8765 -> configured remote host:8765`) so Mac MCP clients
 *    share ONE single 24/7 Cloud `telegram-mcp` MTProto session (zero `AUTH_KEY_DUPLICATED`).
 */

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { DEFAULT_BRIDGE_AUTH_FILE, loadBridgeAuthFile, signEd25519Request, signHmacRequest } from '../src/auth.js'
import { HybridLogicalClock, isMacOnlyCompartment } from '../src/sync-engine.js'
import { TelegramMcpClient } from '../src/telegram-mcp-client.js'
import { connectWebSocket } from '../src/ws.js'

const MAX_LOCAL_FS_READ_BYTES = 1024 * 1024

export function defaultNodeId() {
  const raw = String(os.hostname() || 'mac-bridge').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  return raw || 'mac-bridge'
}

function parsePortOption(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback
  const num = Number(value)
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid ${name}: ${value}`)
  }
  return num
}

function jsonReferencesId(rawJson, entityId) {
  const id = String(entityId ?? '')
  if (!id) return false
  let parsed
  try {
    parsed = JSON.parse(String(rawJson ?? ''))
  } catch {
    return String(rawJson ?? '').includes(id)
  }
  const seen = new WeakSet()
  const stack = [parsed]
  while (stack.length > 0) {
    const value = stack.pop()
    if (typeof value === 'string') {
      if (value === id) return true
      continue
    }
    if (!value || typeof value !== 'object' || seen.has(value)) continue
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) stack.push(item)
    } else {
      for (const item of Object.values(value)) stack.push(item)
    }
  }
  return false
}

/** Bounded LRU/Ring idempotency cache with FencingEpoch monotonicity check. */
export class FencingIdempotencyRing {
  constructor(maxEntries = 512) {
    this.maxEntries = maxEntries
    this.highestEpoch = 0
    /** @type {Map<string, { epoch: number, result: any, ok: boolean, error?: string, storedAtMs: number }>} */
    this._cache = new Map()
    /** @type {Set<string>} */
    this._inFlight = new Set()
  }

  checkAndBegin({ fencingEpoch = 1, idempotencyKey }) {
    const epoch = Number(fencingEpoch) || 0
    if (epoch < this.highestEpoch) {
      return { status: 'stale_epoch', highestEpoch: this.highestEpoch }
    }
    if (epoch > this.highestEpoch) {
      this.highestEpoch = epoch
    }
    if (idempotencyKey && this._cache.has(idempotencyKey)) {
      return { status: 'duplicate_cached', entry: this._cache.get(idempotencyKey) }
    }
    if (idempotencyKey && this._inFlight.has(idempotencyKey)) {
      return { status: 'in_flight' }
    }
    if (idempotencyKey) this._inFlight.add(idempotencyKey)
    return { status: 'execute', epoch }
  }

  recordResult(idempotencyKey, { epoch, ok, result, error }) {
    if (!idempotencyKey) return
    this._inFlight.delete(idempotencyKey)
    if (this._cache.size >= this.maxEntries) {
      const oldestKey = this._cache.keys().next().value
      this._cache.delete(oldestKey)
    }
    this._cache.set(idempotencyKey, {
      epoch,
      ok,
      result,
      error,
      storedAtMs: Date.now(),
    })
  }

  releaseInFlight(idempotencyKey) {
    if (idempotencyKey) this._inFlight.delete(idempotencyKey)
  }
}

/** Persistent SQLite offline outbox & local cursor store for Mac Bridge. */
export class BridgeOutboxStore {
  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
      try { fs.chmodSync(path.dirname(dbPath), 0o700) } catch {}
    }
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') {
      try { fs.chmodSync(dbPath, 0o600) } catch {}
    }
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_outbox (
        outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT NOT NULL UNIQUE,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        compartment TEXT NOT NULL DEFAULT 'GENERAL',
        op TEXT NOT NULL DEFAULT 'UPSERT',
        payload_json TEXT NOT NULL,
        base_sha256 TEXT,
        hlc_ts TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_ms INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS bridge_meta (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pulled_changes (
        server_seq INTEGER PRIMARY KEY,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        compartment TEXT NOT NULL,
        op TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        hlc_ts TEXT NOT NULL,
        origin_node TEXT NOT NULL,
        received_at_ms INTEGER NOT NULL
      );
    `)
  }

  getMeta(key, fallback = null) {
    const r = this.db.prepare('SELECT value_json FROM bridge_meta WHERE key = ?').get(key)
    if (!r) return fallback
    try { return JSON.parse(r.value_json) } catch { return fallback }
  }

  setMeta(key, value) {
    this.db.prepare(`
      INSERT INTO bridge_meta (key, value_json) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
    `).run(key, JSON.stringify(value))
  }

  enqueue(mut) {
    if (isMacOnlyCompartment(mut.compartment, mut.payload)) {
      return { enqueued: false, reason: 'mac_only_blocked_on_client' }
    }
    const idempotencyKey = mut.idempotencyKey || `mac_${crypto.randomUUID()}`
    this.db.prepare(`
      INSERT OR IGNORE INTO sync_outbox (
        idempotency_key, entity_type, entity_id, compartment, op, payload_json, base_sha256, hlc_ts, attempts, next_retry_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)
    `).run(
      idempotencyKey,
      mut.entityType,
      mut.entityId,
      mut.compartment || 'GENERAL',
      mut.op || 'UPSERT',
      JSON.stringify(mut.payload || {}),
      mut.baseSha256 ?? null,
      mut.hlcTs || '',
    )
    if (mut.entityType === 'forget_tombstone' || mut.entityType === 'tombstone' || mut.op === 'TOMBSTONE') {
      this.scrubPulledChanges(mut.entityId)
      this.scrubOutboxReferences(mut.entityId, idempotencyKey)
    }
    return { enqueued: true, idempotencyKey }
  }

  getReady(limit = 200, nowMs = Date.now()) {
    return this.db.prepare(`
      SELECT * FROM sync_outbox
      WHERE next_retry_ms <= ?
      ORDER BY outbox_id ASC LIMIT ?
    `).all(nowMs, limit).map(r => ({
      outboxId: r.outbox_id,
      idempotencyKey: r.idempotency_key,
      entityType: r.entity_type,
      entityId: r.entity_id,
      compartment: r.compartment,
      op: r.op,
      payload: JSON.parse(r.payload_json),
      baseSha256: r.base_sha256,
      hlcTs: r.hlc_ts,
      attempts: r.attempts,
      nextRetryMs: r.next_retry_ms,
      lastError: r.last_error,
    }))
  }

  pendingCount() {
    const r = this.db.prepare('SELECT COUNT(*) AS cnt FROM sync_outbox').get()
    return Number(r?.cnt || 0)
  }

  ackKeys(keys) {
    const stmt = this.db.prepare('DELETE FROM sync_outbox WHERE idempotency_key = ?')
    for (const k of keys) stmt.run(k)
  }

  recordFailure(keys, errorMsg, nowMs = Date.now(), randFn = Math.random) {
    const sel = this.db.prepare('SELECT attempts FROM sync_outbox WHERE idempotency_key = ?')
    const upd = this.db.prepare('UPDATE sync_outbox SET attempts = ?, next_retry_ms = ?, last_error = ? WHERE idempotency_key = ?')
    for (const k of keys) {
      const row = sel.get(k)
      const attempts = (row?.attempts || 0) + 1
      const base = Math.min(300_000, 1000 * (2 ** Math.min(10, attempts - 1)))
      const jitter = 0.5 + (randFn() * 0.5)
      const nextRetry = nowMs + Math.round(base * jitter)
      upd.run(attempts, nextRetry, String(errorMsg || 'sync_error').slice(0, 300), k)
    }
  }

  resetRetries() {
    this.db.prepare('UPDATE sync_outbox SET attempts = 0, next_retry_ms = 0').run()
  }

  recordPulledChanges(changes, nowMs = Date.now()) {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO pulled_changes (server_seq, entity_type, entity_id, compartment, op, payload_json, hlc_ts, origin_node, received_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const c of changes) {
      stmt.run(
        c.serverSeq,
        c.entityType,
        c.entityId,
        c.compartment || 'GENERAL',
        c.op || 'UPSERT',
        JSON.stringify(c.payload || {}),
        c.hlcTs || '',
        c.originNode || 'cloud',
        nowMs,
      )
    }
  }

  listPulledChanges() {
    return this.db.prepare('SELECT * FROM pulled_changes ORDER BY server_seq ASC').all().map(r => ({
      serverSeq: r.server_seq,
      entityType: r.entity_type,
      entityId: r.entity_id,
      compartment: r.compartment,
      op: r.op,
      payload: JSON.parse(r.payload_json),
      hlcTs: r.hlc_ts,
      originNode: r.origin_node,
    }))
  }

  /** Drop locally cached rows for a forgotten entity so stale copies are not retained. */
  scrubPulledChanges(entityId) {
    const id = String(entityId ?? '')
    if (!id) return
    const rows = this.db.prepare('SELECT server_seq, entity_id, payload_json FROM pulled_changes').all()
    const del = this.db.prepare('DELETE FROM pulled_changes WHERE server_seq = ?')
    for (const row of rows) {
      if (String(row.entity_id) === id || jsonReferencesId(row.payload_json, id)) del.run(row.server_seq)
    }
  }

  scrubOutboxReferences(entityId, keepIdempotencyKey = null) {
    const id = String(entityId ?? '')
    if (!id) return
    const rows = this.db.prepare('SELECT idempotency_key, entity_id, payload_json FROM sync_outbox').all()
    const del = this.db.prepare('DELETE FROM sync_outbox WHERE idempotency_key = ?')
    for (const row of rows) {
      if (keepIdempotencyKey && row.idempotency_key === keepIdempotencyKey) continue
      if (String(row.entity_id) === id || jsonReferencesId(row.payload_json, id)) del.run(row.idempotency_key)
    }
  }

  scrubEntity(entityId) {
    const id = String(entityId ?? '')
    if (!id) return
    this.scrubPulledChanges(id)
    this.scrubOutboxReferences(id)
  }

  close() {
    try {
      if (this.dbPath !== ':memory:') this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } catch {}
    this.db.close()
  }
}

export function msUntilNextLocalMidnight(nowMs = Date.now()) {
  const now = new Date(nowMs)
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1, 0)
  return Math.max(1000, next.getTime() - nowMs)
}

/**
 * Optional Mode 1 loopback TCP forwarder: binds `127.0.0.1:8765` on Mac and relays to
 * the configured cloud `telegram-mcp` (direct host or SSH fallback) so one single MTProto session
 * serves both 24/7 Cloud Dots and Mac CLI/IDE agents without `AUTH_KEY_DUPLICATED`.
 */
export function createTelegramLoopbackForwarder({
  listenHost = '127.0.0.1',
  listenPort = 8765,
  getUpstream = () => null,
} = {}) {
  const sockets = new Set()
  const server = net.createServer((clientSock) => {
    sockets.add(clientSock)
    let target
    try {
      target = getUpstream()
    } catch {
      target = null
    }
    if (!target || !target.host || !Number.isInteger(Number(target.port))) {
      try { clientSock.destroy() } catch {}
      sockets.delete(clientSock)
      return
    }
    const actualListenPort = server.address()?.port
    if (Number(target.port) === actualListenPort && ['127.0.0.1', 'localhost', '::1'].includes(String(target.host).replace(/^\[|\]$/g, ''))) {
      try { clientSock.destroy() } catch {}
      sockets.delete(clientSock)
      return
    }
    const upstream = net.connect({ host: target.host, port: Number(target.port) })
    sockets.add(upstream)
    clientSock.pipe(upstream)
    upstream.pipe(clientSock)
    const cleanup = () => {
      sockets.delete(clientSock)
      sockets.delete(upstream)
      try { clientSock.destroy() } catch {}
      try { upstream.destroy() } catch {}
    }
    clientSock.on('error', cleanup)
    upstream.on('error', cleanup)
    clientSock.on('close', cleanup)
    upstream.on('close', cleanup)
  })

  return {
    server,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(listenPort, listenHost, () => {
          server.off('error', reject)
          resolve()
        })
      })
      return server.address()
    },
    async close() {
      for (const s of sockets) {
        try { s.destroy() } catch {}
      }
      await new Promise(resolve => server.close(() => resolve()))
    },
  }
}

export class MacLaptopBridge extends EventEmitter {
  /**
   * @param {{
   *   nodeId?: string,
   *   primaryUrl?: string,
   *   sshHost?: string,
   *   sshLocalPort?: number,
   *   sshRemotePort?: number,
   *   enableSshFallback?: boolean,
   *   probeTimeoutMs?: number,
   *   primaryReprobeIntervalMs?: number,
   *   heartbeatIntervalMs?: number,
   *   syncIntervalMs?: number,
   *   authToken?: string | null,
   *   hmacSecret?: string | null,
   *   ed25519PrivateKeyPem?: string | null,
   *   authFile?: string | false | null,
   *   dbPath?: string,
   *   capabilities?: Array<any>,
   *   handlers?: Record<string, (action: string, args: any, ctx: any) => Promise<any> | any>,
   *   allowedFsRoots?: string[],
   *   localTelegramMcpUrl?: string,
   *   telegramMode?: 'cloud_mcp' | 'mac_bridge' | 'auto',
   *   controlPort?: number | false | null,
   *   fetchFn?: typeof fetch,
   *   nowFn?: () => number,
   *   onRemoteChange?: (change: any) => Promise<void> | void,
   * }} [opts]
   */
  constructor(opts = {}) {
    super()
    this.nodeId = opts.nodeId || process.env.DSH_DOTS_NODE_ID || defaultNodeId()
    this.primaryUrl = (opts.primaryUrl || process.env.DSH_DOTS_CLOUD_URL || 'http://127.0.0.1:3840').replace(/\/+$/, '')
    const envSshHost = process.env.DSH_DOTS_SSH_HOST && process.env.DSH_DOTS_SSH_HOST.trim()
    this.sshHost = opts.sshHost !== undefined
      ? (opts.sshHost && String(opts.sshHost).trim() ? String(opts.sshHost).trim() : null)
      : (envSshHost || null)
    if (this.sshHost && this.sshHost.startsWith('-')) {
      throw new Error('Invalid sshHost: must not start with "-"')
    }
    this.sshLocalPort = parsePortOption(opts.sshLocalPort, 13840, 'sshLocalPort')
    this.sshRemotePort = parsePortOption(opts.sshRemotePort, 3840, 'sshRemotePort')
    this.enableSshFallback = opts.enableSshFallback !== false
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 800
    this.primaryReprobeIntervalMs = opts.primaryReprobeIntervalMs ?? 60_000
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 30_000
    this.syncIntervalMs = opts.syncIntervalMs ?? 5 * 60 * 1000

    const hasInlineCreds = opts.authToken !== undefined
      || opts.hmacSecret !== undefined
      || opts.ed25519PrivateKeyPem !== undefined
    const hasEnvCreds = Boolean(process.env.DSH_DOTS_AUTH_TOKEN || process.env.DSH_DOTS_HMAC_SECRET)
    const explicitAuthFile = typeof opts.authFile === 'string' && opts.authFile.trim() !== ''
      ? opts.authFile.trim()
      : null
    const defaultAuthFile = process.env.DSH_DOTS_AUTH_FILE || DEFAULT_BRIDGE_AUTH_FILE
    this.authFile = explicitAuthFile || defaultAuthFile

    let loadedFileAuth = null
    if (explicitAuthFile) {
      loadedFileAuth = loadBridgeAuthFile(explicitAuthFile, { ignoreMissing: true, ignorePermissionError: false })
    } else if (opts.authFile !== false && !hasInlineCreds && !hasEnvCreds) {
      loadedFileAuth = loadBridgeAuthFile(defaultAuthFile, {
        ignoreMissing: true,
        ignorePermissionError: !process.env.DSH_DOTS_AUTH_FILE,
      })
    }

    this.authToken = opts.authToken ?? process.env.DSH_DOTS_AUTH_TOKEN ?? loadedFileAuth?.dsh_dots_auth_token ?? null
    this.hmacSecret = opts.hmacSecret ?? process.env.DSH_DOTS_HMAC_SECRET ?? loadedFileAuth?.dsh_dots_hmac_secret ?? null
    this.ed25519PrivateKeyPem = opts.ed25519PrivateKeyPem ?? null
    this.fetchFn = opts.fetchFn || globalThis.fetch
    this.nowFn = opts.nowFn || (() => Date.now())
    this.onRemoteChange = opts.onRemoteChange || null

    this.screenUnlocked = true
    this.batteryPct = 100
    this.acPower = true
    const envFsRoots = process.env.DSH_DOTS_FS_ROOTS
      ? process.env.DSH_DOTS_FS_ROOTS.split(path.delimiter).map(s => s.trim()).filter(Boolean)
      : []
    this.allowedFsRoots = (opts.allowedFsRoots !== undefined ? opts.allowedFsRoots : envFsRoots).map(r => path.resolve(r))
    this.localTelegramMcpUrl = opts.localTelegramMcpUrl || process.env.DSH_DOTS_LOCAL_TELEGRAM_MCP_URL || 'http://127.0.0.1:8765/mcp'
    this.telegramMode = opts.telegramMode
      || process.env.DSH_DOTS_TELEGRAM_MODE
      || (process.env.DSH_DOTS_TELEGRAM_FORWARD === 'true' ? 'cloud_mcp' : 'auto')
    this.controlPort = opts.controlPort ?? null

    this.capabilities = opts.capabilities || [
      { id: 'local.fs', roots: this.allowedFsRoots, healthy: this.allowedFsRoots.length > 0 },
      // Placeholder capabilities are advertised unhealthy until a real handler is supplied
      // via opts.handlers/opts.capabilities; prevents false "completed" missions.
      { id: 'local.siyuan', endpoint: 'http://127.0.0.1:6806', healthy: false },
      { id: 'local.agent_chrome', cdp: 'http://127.0.0.1:9223', healthy: false },
      { id: 'local.cua', provider: 'peekaboo', requires_unlocked_screen: true, healthy: false },
      { id: 'local.voice', stt: 'voice-whisper', tts: 'apple-silicon', healthy: false },
      { id: 'local.cli_agents', agents: ['codex', 'antigravity', 'claude-code', 'ollama'], healthy: false },
      { id: 'local.telegram', endpoint: this.localTelegramMcpUrl, healthy: true },
    ]

    this.handlers = { ...this._defaultHandlers(), ...(opts.handlers || {}) }
    this.outbox = new BridgeOutboxStore(opts.dbPath || ':memory:')
    this.hlc = new HybridLogicalClock(this.nodeId, this.nowFn)
    this.fencingRing = new FencingIdempotencyRing(512)

    this.activeTransport = 'offline' // 'direct' | 'ssh_fallback' | 'offline'
    this.activeBaseUrl = this.primaryUrl
    this.ws = null
    this.draining = false
    this._started = false
    this._startedAtMs = null
    this._waitingLocalBridgeCount = 0
    this._lastSyncResult = this.outbox.getMeta('last_sync_result', null)
    this._sshProc = null
    this._heartbeatTimer = null
    this._reprobeTimer = null
    this._syncTimer = null
    this._midnightTimer = null
    this._reconnectTimer = null
    this._controlServer = null
    this._controlSockets = new Set()
    this._activeRpcControllers = new Map()
    this._syncing = false
  }

  _redactMessage(input) {
    let out = String(input || '')
    for (const secret of [this.authToken, this.hmacSecret]) {
      if (typeof secret === 'string' && secret.length >= 6 && out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]')
      }
    }
    return out
  }

  _defaultHandlers() {
    return {
      'local.fs': async (action, args) => {
        if (!args || typeof args.path !== 'string' || !args.path.trim()) {
          throw new Error('local.fs requires an explicit path')
        }
        if (this.allowedFsRoots.length === 0) {
          throw new Error('local.fs is not configured: set DSH_DOTS_FS_ROOTS to allowed directories')
        }
        const target = path.resolve(args.path)
        let realTarget
        try {
          realTarget = fs.realpathSync(target)
        } catch {
          throw new Error(`local.fs path does not exist: ${target}`)
        }
        const allowed = this.allowedFsRoots.some((root) => {
          let realRoot = path.resolve(root)
          try { realRoot = fs.realpathSync(root) } catch {}
          return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep)
        })
        if (!allowed) {
          throw new Error(`local.fs path outside allowed roots: ${target}`)
        }
        if (action === 'read' || action === 'read_file') {
          const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
          const fd = fs.openSync(realTarget, flags)
          try {
            const stat = fs.fstatSync(fd)
            if (!stat.isFile()) throw new Error('local.fs read target is not a regular file')
            if (stat.size > MAX_LOCAL_FS_READ_BYTES) {
              throw new Error(`local.fs read target exceeds ${MAX_LOCAL_FS_READ_BYTES} bytes`)
            }
            return { path: realTarget, content: fs.readFileSync(fd).toString('utf8') }
          } finally {
            try { fs.closeSync(fd) } catch {}
          }
        }
        if (action === 'list' || action === 'ls') {
          return { path: realTarget, entries: fs.readdirSync(realTarget) }
        }
        throw new Error(`Unsupported local.fs action: ${action}`)
      },
      'local.telegram': async (action, args) => {
        const client = new TelegramMcpClient({
          mode: 'cloud_mcp',
          mcpUrl: this.localTelegramMcpUrl,
          fetchFn: this.fetchFn,
        })
        const res = await client.callTool(action, args || {})
        return res.raw
      },
      'local.siyuan': async () => { throw new Error('local.siyuan handler is not implemented in the default bridge; provide a custom handler') },
      'local.agent_chrome': async () => { throw new Error('local.agent_chrome handler is not implemented in the default bridge; provide a custom handler') },
      'local.cua': async (action, args) => {
        if (!this.screenUnlocked) throw new Error('Screen is locked; CUA blocked')
        throw new Error('local.cua handler is not implemented in the default bridge; provide a custom handler')
      },
      'local.voice': async () => { throw new Error('local.voice handler is not implemented in the default bridge; provide a custom handler') },
      'local.cli_agents': async () => { throw new Error('local.cli_agents handler is not implemented in the default bridge; provide a custom handler') },
    }
  }

  _authHeaders(method, reqPath, rawBody = '') {
    const headers = {}
    if (this.ed25519PrivateKeyPem) {
      Object.assign(headers, signEd25519Request({
        privateKeyPem: this.ed25519PrivateKeyPem,
        method,
        path: reqPath,
        body: rawBody,
        timestamp: String(this.nowFn()),
      }))
    } else if (this.hmacSecret) {
      Object.assign(headers, signHmacRequest({
        secret: this.hmacSecret,
        method,
        path: reqPath,
        body: rawBody,
        timestamp: String(this.nowFn()),
      }))
    }
    if (this.authToken) {
      headers.authorization = `Bearer ${this.authToken}`
    }
    return headers
  }

  /** Probe primary cloud URL (800ms timeout) -> auto-fallback to SSH local forward if unreachable. */
  async probeEndpoint(baseUrl, timeoutMs = this.probeTimeoutMs) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await this.fetchFn(`${baseUrl.replace(/\/+$/, '')}/healthz`, {
        method: 'GET',
        signal: controller.signal,
      })
      return res.ok
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  async resolveTransport() {
    // 1. Primary cloud URL probe (800ms)
    if (await this.probeEndpoint(this.primaryUrl, this.probeTimeoutMs)) {
      this._stopSshTunnel()
      this.activeTransport = 'direct'
      this.activeBaseUrl = this.primaryUrl
      return { transport: 'direct', baseUrl: this.primaryUrl }
    }

    // 2. Auto-fallback to persistent SSH local forward (`127.0.0.1:<localPort> -> sshHost:127.0.0.1:<remotePort>`)
    if (this.enableSshFallback) {
      const fallbackUrl = `http://127.0.0.1:${this.sshLocalPort}`
      if (!(await this.probeEndpoint(fallbackUrl, 500))) {
        if (this.sshHost) {
          try { await this._ensureSshTunnel() } catch {}
        }
      }
      if (await this.probeEndpoint(fallbackUrl, 1500)) {
        this.activeTransport = 'ssh_fallback'
        this.activeBaseUrl = fallbackUrl
        return { transport: 'ssh_fallback', baseUrl: fallbackUrl }
      }
    }

    this.activeTransport = 'offline'
    throw new Error(`Unable to reach dsh-dots-cloud on primary (${this.primaryUrl}) or SSH fallback`)
  }

  async _ensureSshTunnel() {
    if (!this.sshHost) throw new Error('SSH fallback is not configured (set DSH_DOTS_SSH_HOST)')
    if (this._sshProc && !this._sshProc.killed && this._sshProc.exitCode === null) return
    const proc = spawn('ssh', [
      '-N',
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-L', `127.0.0.1:${this.sshLocalPort}:127.0.0.1:${this.sshRemotePort}`,
      '--',
      this.sshHost,
    ], { stdio: 'ignore' })
    this._sshProc = proc
    proc.on('exit', () => {
      if (this._sshProc === proc) this._sshProc = null
    })
    await new Promise(r => setTimeout(r, 600))
  }

  _stopSshTunnel() {
    if (this._sshProc) {
      try { this._sshProc.kill('SIGTERM') } catch {}
      this._sshProc = null
    }
  }

  async connectWs() {
    const { baseUrl } = await this.resolveTransport()
    const wsPath = `/api/bridge/ws?nodeId=${encodeURIComponent(this.nodeId)}`
    const wsUrl = baseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:') + wsPath
    const headers = this._authHeaders('GET', wsPath, '')

    const ws = await connectWebSocket(wsUrl, { headers, timeoutMs: 5000 })
    this.ws = ws

    const welcomePromise = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('bridge.welcome timeout')), 5000)
      const onMsg = (raw) => {
        try {
          const msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
          if (msg.type === 'bridge.welcome') {
            clearTimeout(t)
            ws.off('message', onMsg)
            if (Number.isInteger(msg.fencing_epoch) && msg.fencing_epoch > this.fencingRing.highestEpoch) {
              this.fencingRing.highestEpoch = msg.fencing_epoch
            }
            if (typeof msg.waiting_local_bridge_count === 'number') {
              this._waitingLocalBridgeCount = msg.waiting_local_bridge_count
            }
            if (typeof msg.telegram_mode === 'string' && msg.telegram_mode) {
              this.telegramMode = msg.telegram_mode
            }
            resolve(msg)
          }
        } catch {}
      }
      ws.on('message', onMsg)
    })

    ws.on('message', (raw) => {
      let msg
      try {
        msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
      } catch {
        return
      }
      this._handleServerMessage(msg)
    })

    ws.on('close', (ev) => {
      if (this.ws === ws) {
        this.ws = null
        this.activeTransport = 'offline'
      }
      this.emit('disconnected', ev)
      if (this._started && !this.draining) {
        this._scheduleReconnect()
      }
    })

    ws.on('error', (err) => {
      this.emit('ws_error', err)
    })

    // Send bridge.hello with live capability inventory
    ws.sendJson({
      type: 'bridge.hello',
      node_id: this.nodeId,
      bridge_version: '1.0.0',
      screen_unlocked: this.screenUnlocked,
      battery_pct: this.batteryPct,
      ac_power: this.acPower,
      capabilities: this.capabilities,
      flush_parked: false, // We run delta sync first, then notify bridge.sync_completed!
    })

    const welcome = await welcomePromise
    this.emit('connected', { transport: this.activeTransport, baseUrl, welcome })
    return welcome
  }

  _scheduleReconnect(delayMs = 2000) {
    if (this._reconnectTimer || !this._started || this.draining) return
    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null
      try {
        await this.connectWs()
        this._startBackgroundTimers()
        await this.syncNow({ reason: 'reconnect' })
      } catch {
        this._scheduleReconnect(Math.min(30_000, delayMs * 2))
      }
    }, delayMs)
    this._reconnectTimer.unref?.()
  }

  async _handleServerMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return
    if (msg.type === 'bridge.request_sync') {
      if (this._started && !this.draining) this.syncNow({ reason: 'server_request_sync' }).catch(() => {})
      return
    }
    if (msg.type === 'bridge.heartbeat_ack' || msg.type === 'bridge.status_update') {
      if (typeof msg.waiting_local_bridge_count === 'number') {
        this._waitingLocalBridgeCount = msg.waiting_local_bridge_count
      }
      if (typeof msg.telegram_mode === 'string' && msg.telegram_mode) {
        this.telegramMode = msg.telegram_mode
      }
      return
    }

    if (msg.type === 'rpc.cancel') {
      const ctrl = this._activeRpcControllers.get(msg.call_id)
      if (ctrl) ctrl.abort()
      return
    }

    if (msg.type === 'rpc.call') {
      const callId = msg.call_id
      const capability = msg.capability
      const action = msg.action || 'execute'
      const args = msg.args || {}
      const fencingEpoch = msg.fencing_epoch ?? 1
      const idempotencyKey = msg.idempotency_key || null

      if (this.draining) {
        this.ws?.sendJson({ type: 'rpc.result', call_id: callId, ok: false, code: 'BRIDGE_DRAINING', error: 'Mac bridge is draining' })
        return
      }

      const gate = this.fencingRing.checkAndBegin({ fencingEpoch, idempotencyKey })
      if (gate.status === 'stale_epoch') {
        this.ws?.sendJson({
          type: 'rpc.result',
          call_id: callId,
          ok: false,
          code: 'STALE_FENCING_EPOCH',
          error: `Rejected stale fencing_epoch ${fencingEpoch} < ${gate.highestEpoch}`,
        })
        return
      }
      if (gate.status === 'duplicate_cached') {
        this.ws?.sendJson({
          type: 'rpc.result',
          call_id: callId,
          ok: gate.entry.ok,
          result: gate.entry.result,
          error: gate.entry.error,
          deduplicated: true,
        })
        return
      }
      if (gate.status === 'in_flight') {
        this.ws?.sendJson({
          type: 'rpc.result',
          call_id: callId,
          ok: false,
          code: 'DUPLICATE_IN_FLIGHT',
          error: `RPC with idempotency_key ${idempotencyKey} already in flight`,
        })
        return
      }

      const handler = typeof capability === 'string' && Object.prototype.hasOwnProperty.call(this.handlers, capability)
        ? this.handlers[capability]
        : null
      if (typeof handler !== 'function') {
        this.fencingRing.releaseInFlight(idempotencyKey)
        this.ws?.sendJson({
          type: 'rpc.result',
          call_id: callId,
          ok: false,
          code: 'CAPABILITY_NOT_FOUND',
          error: `No handler registered for capability '${capability}'`,
        })
        return
      }

      const abortController = new AbortController()
      this._activeRpcControllers.set(callId, abortController)
      try {
        const result = await handler(action, args, {
          callId,
          missionId: msg.mission_id,
          stepIndex: msg.step_index,
          fencingEpoch,
          idempotencyKey,
          signal: abortController.signal,
        })
        this.fencingRing.recordResult(idempotencyKey, { epoch: fencingEpoch, ok: true, result })
        if (this.ws?.isOpen) {
          this.ws.sendJson({ type: 'rpc.result', call_id: callId, ok: true, result })
        }
      } catch (err) {
        const errMsg = err?.message || String(err)
        this.fencingRing.recordResult(idempotencyKey, { epoch: fencingEpoch, ok: false, error: errMsg })
        if (this.ws?.isOpen) {
          this.ws.sendJson({ type: 'rpc.result', call_id: callId, ok: false, error: errMsg })
        }
      } finally {
        this._activeRpcControllers.delete(callId)
      }
    }
  }

  /** Enqueue a local mutation into the persistent offline-first `sync_outbox`. */
  enqueueMutation({ entityType, entityId, compartment = 'GENERAL', op = 'UPSERT', payload = {}, baseSha256 = null, idempotencyKey = null }) {
    return this.outbox.enqueue({
      idempotencyKey: idempotencyKey || `${this.nodeId}:${entityType}:${entityId}:${crypto.randomUUID().slice(0, 8)}`,
      entityType,
      entityId,
      compartment,
      op,
      payload,
      baseSha256,
      hlcTs: this.hlc.tick(),
    })
  }

  /**
   * Bidirectional Delta Sync: drains local `sync_outbox` -> pushes to Cloud -> pulls remote changes
   * -> advances cursor -> signals `bridge.sync_completed` so Cloud runs Cancellation-First wake flush!
   */
  async syncNow({ reason = 'manual', notifyBridgeFlush = true } = {}) {
    if (this._syncing) return { skipped: true, reason: 'already_syncing' }
    this._syncing = true
    const now = this.nowFn()
    let keys = []

    try {
      const ready = this.outbox.getReady(200, now)
      keys = ready.map(m => m.idempotencyKey)
      if (this.activeTransport === 'offline' || this.activeTransport === 'disconnected') {
        await this.resolveTransport()
      }
      const sinceSeq = Number(this.outbox.getMeta('cursor_seq', 0) || 0)
      const batchId = `batch_${this.nodeId}_${now}_${crypto.randomUUID().slice(0, 6)}`
      const reqPath = '/sync/v1/delta'
      const bodyObj = {
        batchId,
        nodeId: this.nodeId,
        sinceSeq,
        limit: 500,
        mutations: ready.map(m => ({
          idempotencyKey: m.idempotencyKey,
          entityType: m.entityType,
          entityId: m.entityId,
          compartment: m.compartment,
          op: m.op,
          payload: m.payload,
          baseSha256: m.baseSha256,
          hlcTs: m.hlcTs,
          originNode: this.nodeId,
        })),
      }
      const rawBody = JSON.stringify(bodyObj)
      const headers = {
        'content-type': 'application/json',
        ...this._authHeaders('POST', reqPath, rawBody),
      }

      const res = await this.fetchFn(`${this.activeBaseUrl}${reqPath}`, {
        method: 'POST',
        headers,
        body: rawBody,
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`Delta sync HTTP ${res.status}: ${text.slice(0, 200)}`)
      }
      const data = await res.json()

      const toDelete = [
        ...(data.ackedKeys || []),
        ...(data.rejected || []).map(r => r.idempotencyKey).filter(Boolean),
      ]
      if (toDelete.length > 0) this.outbox.ackKeys(toDelete)

      const remoteChanges = data.remoteChanges || []
      let nextCursor = sinceSeq
      if (remoteChanges.length > 0) {
        this.outbox.recordPulledChanges(remoteChanges, this.nowFn())
        for (const ch of remoteChanges) {
          if (ch.hlcTs) this.hlc.receive(ch.hlcTs)
          if ((ch.entityType === 'forget_tombstone' || ch.entityType === 'tombstone' || ch.op === 'TOMBSTONE') && ch.entityId) {
            this.outbox.scrubEntity(ch.entityId)
          }
          const seq = Number(ch.serverSeq)
          if (Number.isFinite(seq) && seq > nextCursor) nextCursor = seq
          if (typeof this.onRemoteChange === 'function') {
            await this.onRemoteChange(ch)
          }
        }
      }

      const completedAtMs = this.nowFn()
      if (Number.isFinite(nextCursor) && nextCursor >= sinceSeq) {
        // Advance only to the last change actually delivered. Advancing to the global
        // headSeq here would skip unread pages when the server reports `hasMore`.
        this.outbox.setMeta('cursor_seq', nextCursor)
      }
      if (Number.isFinite(Number(data.headSeq))) {
        this.outbox.setMeta('last_head_seq', Number(data.headSeq))
      }
      this.outbox.setMeta('last_sync_ms', completedAtMs)
      this.outbox.setMeta('last_sync_reason', reason)

      if (notifyBridgeFlush && this.ws?.isOpen) {
        this.ws.sendJson({ type: 'bridge.sync_completed', head_seq: data.headSeq ?? sinceSeq })
      }
      if (data.hasMore && remoteChanges.length > 0) {
        setImmediate(() => {
          if (this._started && !this.draining) {
            this.syncNow({ reason: 'drain_pages' }).catch(() => {})
          }
        })
      }

      const receipt = {
        ok: true,
        reason,
        pushed: (data.ackedKeys || []).length,
        rejected: (data.rejected || []).length,
        conflicts: (data.conflicts || []).length,
        pulled: remoteChanges.length,
        headSeq: data.headSeq ?? sinceSeq,
        cursorSeq: nextCursor,
        pendingOutbox: this.outbox.pendingCount(),
        syncedAt: new Date(completedAtMs).toISOString(),
      }
      this._lastSyncResult = receipt
      this.outbox.setMeta('last_sync_result', receipt)
      this.emit('sync:completed', receipt)
      return receipt
    } catch (err) {
      const safeErrMsg = this._redactMessage(err?.message || String(err))
      if (keys.length > 0) {
        this.outbox.recordFailure(keys, safeErrMsg, this.nowFn())
      }
      const failSummary = {
        ok: false,
        reason,
        error: safeErrMsg,
        at: new Date(this.nowFn()).toISOString(),
      }
      this._lastSyncResult = failSummary
      this.outbox.setMeta('last_sync_result', failSummary)
      this.emit('sync:error', err)
      throw err
    } finally {
      this._syncing = false
    }
  }

  /** Triggered on macOS `didWakeNotification` or network restore: resets retry backoff, reconnects, syncs! */
  async onWake() {
    this.draining = false
    this.outbox.resetRetries()
    if (!this.ws?.isOpen) {
      await this.connectWs()
    }
    return this.syncNow({ reason: 'wake' })
  }

  /** Send `bridge.draining` on SIGTERM / macOS `willSleepNotification` and wait cleanly for active RPCs. */
  async beginDrain({ deadlineMs = 1200, reason = 'sleep_or_sigterm' } = {}) {
    const wasDraining = this.draining
    this.draining = true
    if (!wasDraining && this.ws?.isOpen) {
      try {
        this.ws.sendJson({ type: 'bridge.draining', deadline_ms: deadlineMs, reason })
      } catch {}
    }
    const start = Date.now()
    while (this._activeRpcControllers.size > 0 && (Date.now() - start) < deadlineMs) {
      await new Promise(r => setTimeout(r, 25))
    }
  }

  _scheduleMidnightSync() {
    if (this._midnightTimer) clearTimeout(this._midnightTimer)
    const delay = msUntilNextLocalMidnight(this.nowFn())
    this._midnightTimer = setTimeout(async () => {
      if (!this._started) return
      try {
        await this.syncNow({ reason: 'midnight_00_00' })
      } catch {}
      this._scheduleMidnightSync()
    }, delay)
    this._midnightTimer.unref?.()
  }

  getStatus() {
    const connected = Boolean(this.ws?.isOpen)
    const activeTransport = connected && (this.activeTransport === 'direct' || this.activeTransport === 'ssh_fallback')
      ? this.activeTransport
      : 'offline'
    const lastSyncMs = this.outbox.getMeta('last_sync_ms', null)
    const cursorSeq = Number(this.outbox.getMeta('cursor_seq', 0) || 0)
    const serverSeq = Math.max(cursorSeq, Number(this.outbox.getMeta('last_head_seq', 0) || 0))
    const outboxPending = this.outbox.pendingCount()
    const uptimeSec = this._startedAtMs ? Math.max(0, Math.floor((this.nowFn() - this._startedAtMs) / 1000)) : 0
    return {
      ok: true,
      connected,
      activeTransport,
      transport: activeTransport,
      cloudUrl: this.activeBaseUrl || this.primaryUrl,
      nodeId: this.nodeId,
      lastSyncAt: lastSyncMs ? new Date(lastSyncMs).toISOString() : null,
      lastSyncMs,
      lastSyncResult: this._lastSyncResult ?? this.outbox.getMeta('last_sync_result', null),
      outboxPending,
      pendingOutbox: outboxPending,
      serverSeq,
      cursorSeq,
      capabilities: this.capabilities.map(c => (typeof c === 'string' ? { id: c, healthy: true } : { ...c })),
      waitingLocalBridgeCount: this._waitingLocalBridgeCount,
      telegramMode: this.telegramMode,
      uptimeSec,
      wsOpen: connected,
      draining: this.draining,
    }
  }

  async _startControlServer() {
    if (this.controlPort === null || this.controlPort === undefined || this.controlPort === false || this.controlPort < 0) return
    if (this._controlServer) return
    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const reply = (code, data) => {
        const body = JSON.stringify(data)
        res.writeHead(code, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
          'content-length': Buffer.byteLength(body),
        })
        res.end(body)
      }
      try {
        // Loopback-only control API: reject DNS-rebinding Host headers and cross-origin
        // browser requests (a malicious web page must not trigger /sync, /wake or /drain).
        const hostHeader = String(req.headers.host || '').trim().toLowerCase()
        const hostIsLoopback = hostHeader === 'localhost'
          || hostHeader.startsWith('localhost:')
          || hostHeader === '[::1]'
          || hostHeader.startsWith('[::1]:')
          || /^127(?:\.\d{1,3}){3}(?::\d+)?$/.test(hostHeader)
        if (!hostIsLoopback) {
          return reply(403, { ok: false, error: 'forbidden_host' })
        }
        const originHeader = req.headers.origin
        if (originHeader) {
          let originUrl
          try { originUrl = new URL(String(originHeader)) } catch { return reply(403, { ok: false, error: 'forbidden_origin' }) }
          const controlPort = this._controlServer?.address()?.port
          const originHost = originUrl.hostname.replace(/^\[|\]$/g, '')
          const originPort = Number(originUrl.port || (originUrl.protocol === 'https:' ? 443 : 80))
          const originLoopback = originHost === 'localhost' || originHost === '::1' || /^127(?:\.\d{1,3}){3}$/.test(originHost)
          if (!(originUrl.protocol === 'http:' || originUrl.protocol === 'https:') || !originLoopback || (controlPort && originPort !== Number(controlPort))) {
            return reply(403, { ok: false, error: 'forbidden_origin' })
          }
        }
        if (req.method === 'GET' && url.pathname === '/healthz') {
          return reply(200, { ok: true })
        }
        if (req.method === 'GET' && url.pathname === '/status') {
          return reply(200, this.getStatus())
        }
        if (req.method === 'POST' && url.pathname === '/sync') {
          const receipt = await this.syncNow({ reason: 'on_demand_http' })
          return reply(200, receipt)
        }
        if (req.method === 'POST' && url.pathname === '/wake') {
          const receipt = await this.onWake()
          return reply(200, receipt)
        }
        if (req.method === 'POST' && url.pathname === '/drain') {
          await this.beginDrain({ reason: 'http_drain' })
          return reply(200, { ok: true, draining: true })
        }
        return reply(404, { ok: false, error: 'not_found' })
      } catch (err) {
        return reply(500, { ok: false, error: this._redactMessage(err?.message || 'internal_error') })
      }
    })
    srv.on('connection', (sock) => {
      this._controlSockets.add(sock)
      sock.on('close', () => this._controlSockets.delete(sock))
    })
    await new Promise((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(this.controlPort, '127.0.0.1', () => {
        srv.off('error', reject)
        resolve()
      })
    })
    this._controlServer = srv
  }

  _startBackgroundTimers() {
    // Periodic heartbeat (30s)
    if (this.heartbeatIntervalMs > 0 && !this._heartbeatTimer) {
      this._heartbeatTimer = setInterval(() => {
        if (this.ws?.isOpen && !this.draining) {
          this.ws.sendJson({
            type: 'bridge.heartbeat',
            node_id: this.nodeId,
            screen_unlocked: this.screenUnlocked,
            battery_pct: this.batteryPct,
            ac_power: this.acPower,
          })
        }
      }, this.heartbeatIntervalMs)
      this._heartbeatTimer.unref?.()
    }

    // Re-probe primary transport every 60s when running on SSH fallback to restore direct access
    if (this.primaryReprobeIntervalMs > 0 && !this._reprobeTimer) {
      this._reprobeTimer = setInterval(async () => {
        if (this.activeTransport === 'ssh_fallback' && !this.draining) {
          if (await this.probeEndpoint(this.primaryUrl, this.probeTimeoutMs)) {
            this.ws?.close(1000, 'switching back to primary transport')
            await this.connectWs().catch(() => {})
          }
        }
      }, this.primaryReprobeIntervalMs)
      this._reprobeTimer.unref?.()
    }

    // Periodic 5-min safety sync + daily 00:00 local sync
    if (this.syncIntervalMs > 0 && !this._syncTimer) {
      this._syncTimer = setInterval(() => {
        if (!this.draining) this.syncNow({ reason: 'interval_5m' }).catch(() => {})
      }, this.syncIntervalMs)
      this._syncTimer.unref?.()
    }
    if (!this._midnightTimer) {
      this._scheduleMidnightSync()
    }
  }

  async start() {
    if (this._started) return
    this._started = true
    this._startedAtMs = this.nowFn()
    this.draining = false

    await this._startControlServer()
    await this.connectWs()
    await this.syncNow({ reason: 'startup' })
    this._startBackgroundTimers()
  }

  async stop() {
    this._started = false
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer)
    if (this._reprobeTimer) clearInterval(this._reprobeTimer)
    if (this._syncTimer) clearInterval(this._syncTimer)
    if (this._midnightTimer) clearTimeout(this._midnightTimer)
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer)
    this._heartbeatTimer = null
    this._reprobeTimer = null
    this._syncTimer = null
    this._midnightTimer = null
    this._reconnectTimer = null

    await this.beginDrain({ deadlineMs: 800, reason: 'bridge_stop' })
    if (this.ws?.isOpen) {
      this.ws.close(1000, 'bridge_stop')
    }
    this.ws = null
    this.activeTransport = 'offline'
    this._stopSshTunnel()
    if (this._controlServer) {
      const srv = this._controlServer
      this._controlServer = null
      for (const sock of this._controlSockets) {
        try { sock.end() } catch {}
      }
      await new Promise((resolve) => {
        const force = setTimeout(() => {
          for (const sock of this._controlSockets) {
            try { sock.destroy() } catch {}
          }
          resolve()
        }, 400)
        force.unref?.()
        srv.close(() => {
          clearTimeout(force)
          resolve()
        })
        srv.closeAllConnections?.()
      })
      this._controlSockets.clear()
    }
    this.outbox.close()
  }
}

function parseControlPortEnv(rawValue, fallback = 3849) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') return fallback
  const s = String(rawValue).trim().toLowerCase()
  if (s === 'false' || s === 'off' || s === 'none' || s === 'disabled') return null
  const num = Number(s)
  if (!Number.isInteger(num) || num < 0) return fallback
  return num
}

// Direct CLI execution when run as daemon (`node bridge/mac-bridge.js`)
const __filename = fileURLToPath(import.meta.url)
function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename)
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename)
  }
}
if (isMainModule()) {
  const dataDir = process.env.DSH_DOTS_BRIDGE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'dsh-dots-bridge')
  const rawHttpPort = process.env.DSH_DOTS_BRIDGE_HTTP_PORT ?? process.env.DSH_DOTS_BRIDGE_CONTROL_PORT
  const cloudUrl = process.env.DSH_DOTS_CLOUD_URL || 'http://127.0.0.1:3840'
  const rawControlPort = parseControlPortEnv(rawHttpPort, 3849)
  if (rawControlPort !== null && !Number.isInteger(rawControlPort)) {
    console.error('Invalid DSH_DOTS_BRIDGE_HTTP_PORT; expected 1-65535 or false')
    process.exit(1)
  }
  const bridge = new MacLaptopBridge({
    nodeId: process.env.DSH_DOTS_NODE_ID || defaultNodeId(),
    primaryUrl: cloudUrl,
    sshHost: process.env.DSH_DOTS_SSH_HOST || undefined,
    sshLocalPort: process.env.DSH_DOTS_SSH_LOCAL_PORT || 13840,
    sshRemotePort: process.env.DSH_DOTS_SSH_REMOTE_PORT || 3840,
    controlPort: rawControlPort,
    authFile: process.env.DSH_DOTS_AUTH_FILE || undefined,
    dbPath: path.join(dataDir, 'bridge-outbox.sqlite'),
  })

  let tgForwarder = null
  if (process.env.DSH_DOTS_TELEGRAM_FORWARD === 'true') {
    const listenPort = Number(process.env.DSH_DOTS_TELEGRAM_LOCAL_PORT || 8765)
    const remotePort = Number(process.env.DSH_DOTS_TELEGRAM_REMOTE_PORT || 8765)
    const sshPort = Number(process.env.DSH_DOTS_TELEGRAM_SSH_PORT || 18765)
    let cloudHost = null
    try { cloudHost = new URL(cloudUrl).hostname.replace(/^\[|\]$/g, '') } catch {}
    const remoteHost = process.env.DSH_DOTS_TELEGRAM_REMOTE_HOST || cloudHost
    if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535
      || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535
      || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
      console.error('Invalid Telegram forwarder port configuration')
      process.exit(1)
    }
    tgForwarder = createTelegramLoopbackForwarder({
      listenHost: '127.0.0.1',
      listenPort,
      getUpstream: () => {
        if (bridge.activeTransport === 'direct') {
          if (!remoteHost) return null
          const isLoop = remoteHost === '127.0.0.1' || remoteHost === 'localhost' || remoteHost === '::1'
          if (isLoop && remotePort === listenPort) return null
          return { host: remoteHost, port: remotePort }
        }
        if (sshPort === listenPort) return null
        return { host: '127.0.0.1', port: sshPort }
      },
    })
    await tgForwarder.listen()
  }

  bridge.start().then(() => {
    const ctrlAddr = bridge._controlServer?.address()
    console.log(JSON.stringify({
      event: 'mac_bridge.started',
      nodeId: bridge.nodeId,
      activeTransport: bridge.activeTransport,
      cloudUrl: bridge.activeBaseUrl,
      controlApi: ctrlAddr ? `http://127.0.0.1:${ctrlAddr.port}` : null,
      authConfigured: Boolean(bridge.authToken || bridge.hmacSecret || bridge.ed25519PrivateKeyPem),
    }))
  }).catch((err) => {
    console.error('mac-bridge initial connect failed (will retry):', bridge._redactMessage(err?.message || err))
    bridge._started = true
    bridge._scheduleReconnect(3000)
  })

  const onShutdown = async (sig) => {
    console.log(JSON.stringify({ event: 'mac_bridge.shutting_down', signal: sig }))
    await bridge.stop()
    if (tgForwarder) await tgForwarder.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => onShutdown('SIGTERM'))
  process.on('SIGINT', () => onShutdown('SIGINT'))
}
