/**
 * Authenticated HTTP + RFC 6455 WebSocket Server for `dsh-dots-cloud`.
 *
 * Security invariants:
 *  - Constant-time Bearer token OR HMAC-SHA256 / Ed25519 signature required on ALL `/api/*`,
 *    `/sync/*`, and `/api/bridge/ws` endpoints.
 *  - `/healthz` returns minimal unauthenticated liveness `{ ok: true }` (for Docker healthcheck).
 *  - `cache-control: no-store`, `x-content-type-options: nosniff`, `x-frame-options: DENY`.
 *  - Graceful SIGTERM drain `< 2s`: stops timers, notifies & closes WS bridges, reaps Steel sessions,
 *    closes HTTP server, flushes SQLite WAL cleanly, and zeroes RAM VaultBroker!
 */

import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { RequestAuthenticator } from './auth.js'
import { BridgeHub } from './bridge-hub.js'
import { createBrowserReader } from './browser-read.js'
import { createCloudAdapter } from './cloud-adapter.js'
import { CloudRunner } from './cloud-runner.js'
import { CloudLlmClient } from './llm-client.js'
import { SteelBrowserClient } from './steel-client.js'
import { CloudStore } from './store.js'
import { SyncEngine } from './sync-engine.js'
import { TelegramMcpClient } from './telegram-mcp-client.js'
import { VaultBroker } from './vault.js'

const MAX_BODY_BYTES = 4 * 1024 * 1024

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    const onData = chunk => {
      total += chunk.length
      if (total > maxBytes) {
        req.off('data', onData)
        if (maxBytes === MAX_BODY_BYTES) req.destroy()
        else req.resume()
        const err = new Error('Payload too large')
        err.statusCode = 413
        reject(err)
        return
      }
      chunks.push(chunk)
    }
    req.on('data', onData)
    req.on('end', () => { if (total <= maxBytes) resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', reject)
  })
}

function sendJson(res, statusCode, data) {
  const payload = JSON.stringify(data)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

export function createDotsCloudServer(opts = {}) {
  const config = opts.config || {}
  const nowFn = opts.nowFn || (() => Date.now())

  const vault = opts.vault || new VaultBroker()
  if (!opts.vault && opts.vaultOptions) {
    vault.load(opts.vaultOptions)
  }
  vault.redactor.registerSecret(opts.hmacSecret)
  vault.redactor.registerSecret(opts.authToken)

  const store = opts.store || new CloudStore(opts.dbPath || ':memory:')
  const nodeId = config?.server?.nodeId || 'cloud'
  const peerNodeId = config?.peerNodeId || 'peer'
  const activeMissionIds = new Set()
  const syncEngine = opts.syncEngine || new SyncEngine(store, {
    nodeId,
    nowFn,
  })
  const bridgeHub = opts.bridgeHub || new BridgeHub({
    store,
    nowFn,
    defaultRpcTimeoutMs: opts.defaultRpcTimeoutMs ?? 30_000,
    telegramMode: config?.telegram?.mode || 'auto',
    nodeId,
    peerNodeId,
    activeMissionIds,
    redactor: vault.redactor,
  })

  const remoteEnabled = config.telegramRemote?.enabled === true
  const telegramClient = opts.telegramClient !== undefined
    ? opts.telegramClient
    : (!remoteEnabled && (config?.telegram?.mcpUrl || config?.telegram?.mode === 'mac_bridge')
        ? new TelegramMcpClient({
            mode: config?.telegram?.mode || 'auto',
            mcpUrl: config?.telegram?.mcpUrl || null,
            targetChatId: config?.telegram?.targetChatId || 'me',
            authToken: vault.get('telegram_mcp_auth_token'),
            bridgeHub,
          })
        : null)

  const llmClient = opts.llmClient !== undefined
    ? opts.llmClient
    : new CloudLlmClient({
        vault,
        routes: config?.llm?.routes,
        routingPolicy: config?.llm?.routingPolicy || 'subscription_first',
        allowCashFallback: config?.llm?.allowCashFallback === true,
        dailyCashBudgetUsd: config?.llm?.dailyCashBudgetUsd ?? 1.5,
        nowFn,
        getPersistedSpent: (dayKey) => Number(store.getKv(`llm_cash_spent_usd:${dayKey}`, 0) || 0),
        persistSpent: (dayKey, spentUsd) => store.setKv(`llm_cash_spent_usd:${dayKey}`, Number(spentUsd) || 0, nowFn()),
      })

  const steelClient = opts.steelClient !== undefined
    ? opts.steelClient
    : (config?.steel?.enabled === true
        ? new SteelBrowserClient({
            baseUrl: config?.steel?.baseUrl || 'http://127.0.0.1:3000',
            maxSessions: config?.steel?.maxSessions ?? 2,
            sessionTimeoutMs: config?.steel?.sessionTimeoutMs ?? 180_000,
            requestTimeoutMs: config?.steel?.requestTimeoutMs ?? 30_000,
          })
        : null)

  const runner = opts.runner || new CloudRunner({
    store,
    bridgeHub,
    llmClient,
    steelClient,
    telegramClient,
    config,
    nodeId,
    redactor: vault.redactor,
    activeMissionIds,
    nowFn,
  })

  let telegramRemote = null
  let pollerLock = null
  const remoteStatus = { enabled: remoteEnabled, running: false }
  async function startRemote() {
    if (!remoteEnabled || closed || telegramRemote) return
    // Failures before creating TelegramRemote must also be visible on a
    // sealed deployment. Only constants declared below may enter this sink.
    const started = Date.now()
    const unavailable = code => {
      remoteStatus.error = code
      try {
        opts.telegramRemoteOverrides?.onDelivery?.({
          stage: 'start', outcome: 'stopped', code, ms: Math.max(0, Date.now() - started), attempt: 1,
        })
      } catch { /* a faulty observer cannot start another poller */ }
    }
    const owner = config.telegramRemote.ownerId
    const ownerId = typeof owner === 'string' || Number.isSafeInteger(owner) ? String(owner) : ''
    const token = vault.get('telegram_bot_token')
    if (!/^[1-9]\d{0,15}$/.test(ownerId) || !Number.isSafeInteger(Number(ownerId))) {
      return unavailable('owner_id_required')
    }
    if (typeof token !== 'string' || !/^[1-9]\d{3,15}:[A-Za-z0-9_-]{30,128}$/.test(token)) {
      return unavailable('bot_token_required')
    }
    if (!Array.isArray(config.telegramRemote.routeIds) || !config.telegramRemote.routeIds.length) {
      return unavailable('route_ids_required')
    }
    const key = `telegram_remote:${token.split(':')[0]}`
    try {
      const { TelegramRemote } = await import('./remote-shared/telegram.js')
      if (closed) return
      // Separate file, no user data. The OS releases the SQLite lock even if
      // this process dies. A rolling deployment must not create two pollers
      // against the same cloud state before Telegram can report a conflict.
      if (store.dbPath && store.dbPath !== ':memory:') {
        pollerLock = new DatabaseSync(store.dbPath + '.telegram.lock')
        try { pollerLock.exec('BEGIN EXCLUSIVE') }
        catch {
          pollerLock.close()
          pollerLock = null
          return unavailable('conflict')
        }
      }
      const adapter = createCloudAdapter({ store, runner, llmClient, vault, config,
        readBrowser: steelClient?.readPublicText ? readBrowser : undefined })
      const tasks = config.telegramRemote.tasks?.enabled === true
        ? (await import('./telegram-tasks.js')).createTelegramTasks : null
      let createReadback
      if (config.telegramRemote.readback?.enabled === true) {
        const { localReadback } = await import('./cloud-readback.js')
        const synthesize = await localReadback(config.telegramRemote.readback)
        if (synthesize) {
          const { telegramReadback } = await import('./telegram-readback.js')
          createReadback = controls => telegramReadback({ ...controls, synthesize })
        }
      }
      if (closed) return
      telegramRemote = new TelegramRemote({
        createReadback,
        nowFn,
        createTasks: tasks && (controls => tasks({ config, store, runner, llmClient, adapter, token, nowFn, ...controls })),
        speechTimeoutMs: config.telegramRemote.localSpeech?.enabled ? 125_000 : 50_000,
        taskTimeoutMs: config.telegramRemote.localSpeech?.enabled ? 220_000 : 180_000,
        ...opts.telegramRemoteOverrides,
        token, ownerId, mode: 'cloud',
        scrub: text => vault.redactor.redactString(text),
        adapter,
        state: {
          read: () => store.getKv(key),
          write: value => store.setKv(key, value, nowFn()),
        },
      })
      await telegramRemote.start()
    } catch {
      await telegramRemote?.dispose().catch(() => {})
      telegramRemote = null
      pollerLock?.close()
      pollerLock = null
      unavailable('remote_start_failed')
    }
  }

  const authenticator = opts.authenticator || new RequestAuthenticator({
    getBearerToken: () => opts.authToken ?? vault.get('dsh_dots_auth_token'),
    getHmacSecret: () => opts.hmacSecret ?? vault.get('dsh_dots_hmac_secret'),
    getEd25519PublicKey: () => opts.ed25519PublicKey ?? vault.get('dsh_dots_bridge_pubkey'),
    nowFn,
  })
  const readBrowser = createBrowserReader({ store, runner, steelClient, redactor: vault.redactor })

  let browserSessions
  async function handleBrowserSession(rawBody, signal) {
    if (closed || runner.atc.isStopped()) return { status: 403, body: { ok: false, error: 'browser_denied' } }
    try {
      browserSessions ??= import('./browser-sessions.js')
        .then(({ createBrowserSessions }) => createBrowserSessions({ store, runner, redactor: vault.redactor, env: process.env }))
      const handler = await browserSessions
      if (!closed && !signal.aborted && !runner.atc.isStopped()) {
        const result = await handler({ rawBody, signal })
        if (!closed && !signal.aborted && !runner.atc.isStopped()) return result
      }
      return { status: 403, body: { ok: false, error: 'browser_denied' } }
    } catch {
      return { status: 503, body: { ok: false, error: 'browser_session_unavailable' } }
    }
  }

  const activeSockets = new Set()
  const authFailures = new Map()
  const authRateLimit = {
    maxFailures: opts.authRateLimit?.maxFailures ?? 20,
    windowMs: opts.authRateLimit?.windowMs ?? 60_000,
  }
  const recordAuthFailure = (req) => {
    const key = String(req?.socket?.remoteAddress || 'unknown')
    const now = nowFn()
    const entry = authFailures.get(key)
    if (!entry || entry.resetAt <= now) {
      authFailures.set(key, { count: 1, resetAt: now + authRateLimit.windowMs })
    } else {
      entry.count += 1
    }
    if (authFailures.size > 1024) {
      for (const [k, v] of authFailures.entries()) {
        if (v.resetAt <= now) authFailures.delete(k)
      }
    }
  }
  const isRateLimited = (req) => {
    const key = String(req?.socket?.remoteAddress || 'unknown')
    const entry = authFailures.get(key)
    if (!entry) return false
    if (entry.resetAt <= nowFn()) {
      authFailures.delete(key)
      return false
    }
    return entry.count > authRateLimit.maxFailures
  }
  const clearAuthFailures = (req) => {
    authFailures.delete(String(req?.socket?.remoteAddress || 'unknown'))
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      const pathname = url.pathname
      const method = String(req.method || 'GET').toUpperCase()

      // Minimal unauthenticated Docker healthcheck
      if (method === 'GET' && pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, service: 'dsh-dots-cloud' })
      }

      if (isRateLimited(req)) {
        req.resume()
        return sendJson(res, 429, { ok: false, error: 'too_many_auth_failures' })
      }

      const needsBody = method === 'POST' || method === 'PUT' || method === 'PATCH'
      const browserRead = method === 'POST' && pathname === '/v1/browser/read'
      const browserSession = method === 'POST' && pathname === '/v1/browser/session'
      const bodyLimit = browserRead || browserSession ? 8192 : MAX_BODY_BYTES
      const hasSignatureHeader = Boolean(req.headers['x-dots-signature'])
      let rawBody = ''
      let bodyRead = false
      // For bearer/no-credential requests verify headers before buffering a body.
      if (needsBody && hasSignatureHeader) {
        rawBody = await readRawBody(req, bodyLimit)
        bodyRead = true
      }

      // Mandatory authentication on all non-health endpoints
      const authResult = authenticator.verify(req, rawBody)
      if (!authResult.ok) {
        recordAuthFailure(req)
        if (needsBody && !hasSignatureHeader) req.resume()
        return sendJson(res, 401, { ok: false, error: authResult.error || 'unauthorized' })
      }
      clearAuthFailures(req)
      if (needsBody && !bodyRead) {
        rawBody = await readRawBody(req, bodyLimit)
        bodyRead = true
      }

      if (browserRead || browserSession) {
        if (browserSession && authResult.method !== 'hmac-sha256') {
          return sendJson(res, 403, { ok: false, error: 'browser_signature_required' })
        }
        if (req.url !== pathname || req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 400, { ok: false, error: 'invalid_browser_request' })
        }
        const cancel = new AbortController()
        res.once('close', () => cancel.abort())
        const result = browserSession
          ? await handleBrowserSession(rawBody, cancel.signal)
          : await readBrowser(rawBody, cancel.signal)
        return sendJson(res, result.status, result.body)
      }

      const parsedBody = rawBody ? JSON.parse(rawBody) : {}
      const body = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody : {}

      // ---- Status ----
      if (method === 'GET' && pathname === '/api/status') {
        return sendJson(res, 200, {
          ok: true,
          nodeId,
          authMethod: authResult.method,
          stopped: runner.atc.isStopped(),
          headSeq: store.getHeadServerSeq(),
          fencingEpoch: bridgeHub.getCurrentFencingEpoch(),
          bridgeNodes: bridgeHub.getNodeSnapshot(),
          vault: vault.summary(),
          telegramRemote: telegramRemote?.status() ?? remoteStatus,
          steelActiveSessions: steelClient?.activeSessionCount ?? 0,
          parkedMissions: store.listMissions({ status: 'waiting_local_bridge', limit: 50 }).length,
          pendingApprovals: store.listApprovals({ status: 'pending', limit: 50 }).length,
          auditChain: store.verifyAuditChain(),
        })
      }

      // ---- Sync Engine ----
      if (method === 'GET' && pathname === '/api/sync/pull') {
        const sinceSeq = Number(url.searchParams.get('sinceSeq') ?? url.searchParams.get('since_seq') ?? 0)
        const limit = Number(url.searchParams.get('limit') ?? 500)
        const excludeNodeId = url.searchParams.get('excludeNodeId') || url.searchParams.get('nodeId') || null
        return sendJson(res, 200, { ok: true, ...syncEngine.pull({ sinceSeq, limit, excludeNodeId }) })
      }

      if (method === 'POST' && pathname === '/api/sync/push') {
        const result = syncEngine.push({
          batchId: body.batchId ?? body.batch_id ?? null,
          nodeId: body.nodeId ?? body.node_id ?? peerNodeId,
          mutations: body.mutations || [],
        })
        return sendJson(res, 200, { ok: true, ...result })
      }

      if (method === 'POST' && pathname === '/sync/v1/delta') {
        const result = syncEngine.delta({
          batchId: body.batchId ?? body.batch_id ?? null,
          nodeId: body.nodeId ?? body.node_id ?? peerNodeId,
          sinceSeq: Number(body.sinceSeq ?? body.since_seq ?? 0),
          limit: Number(body.limit ?? 500),
          mutations: body.mutations || [],
        })
        return sendJson(res, 200, { ok: true, ...result })
      }

      // ---- Bots & Triggers ----
      if (method === 'GET' && pathname === '/api/bots') {
        return sendJson(res, 200, { ok: true, bots: store.listBots() })
      }
      if (method === 'POST' && pathname === '/api/bots') {
        const bot = store.upsertBot(body)
        return sendJson(res, 200, { ok: true, bot })
      }

      if (method === 'GET' && pathname === '/api/triggers') {
        return sendJson(res, 200, { ok: true, triggers: store.listTriggers() })
      }
      if (method === 'POST' && pathname === '/api/triggers') {
        const trigger = store.upsertTrigger(body)
        return sendJson(res, 200, { ok: true, trigger })
      }

      if (method === 'GET' && pathname === '/api/prospective') {
        return sendJson(res, 200, { ok: true, triggers: store.listArmedProspectiveTriggers(nowFn()) })
      }
      if (method === 'POST' && pathname === '/api/prospective') {
        const trigger = store.upsertProspectiveTrigger(body)
        return sendJson(res, 200, { ok: true, trigger })
      }
      if (method === 'POST' && pathname === '/api/observe') {
        const match = runner.prospective.match(body)
        return sendJson(res, 200, { ok: true, ...match })
      }

      // ---- Missions ----
      if (method === 'GET' && pathname === '/api/missions') {
        const status = url.searchParams.get('status') || null
        return sendJson(res, 200, { ok: true, missions: store.listMissions({ status }) })
      }
      if (method === 'POST' && pathname === '/api/missions') {
        const mission = store.upsertMission(body)
        if (body.executeNow !== false) {
          const outcome = await runner.dispatchMission(mission)
          return sendJson(res, 200, { ok: true, mission: store.getMission(mission.id), outcome })
        }
        return sendJson(res, 200, { ok: true, mission })
      }

      // ---- Approvals ----
      if (method === 'GET' && pathname === '/api/approvals') {
        const status = url.searchParams.get('status') || null
        return sendJson(res, 200, { ok: true, approvals: store.listApprovals({ status }) })
      }
      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/decision$/)
      if (method === 'POST' && approvalMatch) {
        const approvalId = decodeURIComponent(approvalMatch[1])
        const existing = store.getApproval(approvalId)
        if (!existing) return sendJson(res, 404, { ok: false, error: 'approval_not_found' })
        const updated = store.upsertApproval({
          ...existing,
          status: body.decision || body.status || 'approved',
          decisionBy: body.actor || 'api:user',
          decisionNote: body.note || '',
          updatedAtMs: nowFn(),
        })
        store.appendAuditEvent({
          eventType: `approval.${updated.status}`,
          actor: updated.decisionBy,
          subjectId: updated.id,
          createdAtMs: nowFn(),
        })
        return sendJson(res, 200, { ok: true, approval: updated })
      }

      // ---- Memory / Life Graph & SOUL ----
      if (method === 'GET' && pathname === '/api/memory') {
        return sendJson(res, 200, { ok: true, entities: store.listLifeEntities() })
      }
      if (method === 'POST' && pathname === '/api/memory/query-prompt') {
        const entities = store.queryPromptEntities({
          compartment: body.compartment || null,
          search: body.search || null,
          limit: body.limit || 20,
          nowMs: nowFn(),
        })
        return sendJson(res, 200, { ok: true, entities })
      }
      if (method === 'POST' && pathname === '/api/memory/forget') {
        if (!body.entityId) return sendJson(res, 400, { ok: false, error: 'entityId required' })
        const resPush = syncEngine.push({
          nodeId: body.nodeId || nodeId,
          mutations: [{
            idempotencyKey: `forget_${body.entityId}_${nowFn()}`,
            entityType: 'forget_tombstone',
            entityId: body.entityId,
            compartment: body.compartment || 'GENERAL',
            op: 'TOMBSTONE',
            payload: { reason: body.reason || 'api_forget' },
          }],
        })
        return sendJson(res, 200, { ok: true, ...resPush })
      }
      const soulMatch = pathname.match(/^\/api\/soul\/([^/]+)$/)
      if (method === 'GET' && soulMatch) {
        let docId
        try { docId = decodeURIComponent(soulMatch[1]) } catch { return sendJson(res, 400, { ok: false, error: 'invalid_doc_id' }) }
        const doc = store.getSoulDocument(docId)
        if (!doc) return sendJson(res, 404, { ok: false, error: 'soul_doc_not_found' })
        return sendJson(res, 200, { ok: true, document: doc })
      }

      // ---- Audit Chain ----
      if (method === 'GET' && pathname === '/api/audit') {
        return sendJson(res, 200, { ok: true, events: store.listAuditEvents(Number(url.searchParams.get('limit') || 100)) })
      }
      if (method === 'GET' && pathname === '/api/audit/verify') {
        return sendJson(res, 200, { ok: true, ...store.verifyAuditChain() })
      }

      // ---- Mac Laptop Bridge ----
      if (method === 'GET' && pathname === '/api/bridge/nodes') {
        return sendJson(res, 200, { ok: true, nodes: bridgeHub.getNodeSnapshot() })
      }
      if (method === 'POST' && pathname === '/api/bridge/invoke') {
        const requestedTimeout = Number(body.timeoutMs ?? 30_000)
        const timeoutMs = Number.isFinite(requestedTimeout)
          ? Math.max(100, Math.min(120_000, requestedTimeout))
          : 30_000
        const result = await bridgeHub.invokeLocalTool({
          capability: body.capability,
          action: body.action || 'execute',
          args: body.args || {},
          missionId: body.missionId || null,
          stepIndex: body.stepIndex ?? 0,
          fencingEpoch: body.fencingEpoch ?? null,
          idempotencyKey: body.idempotencyKey ?? null,
          timeoutMs,
        })
        return sendJson(res, 200, { ok: true, result })
      }
      if (method === 'POST' && pathname === '/api/bridge/flush') {
        const summary = await bridgeHub.flushParkedMissions({ nodeId: body.nodeId || null })
        return sendJson(res, 200, { ok: true, ...summary })
      }

      // ---- Dreamer, Telegram, Killswitch ----
      if (method === 'POST' && pathname === '/api/dreamer/run') {
        const report = await runner.runNightlyDreamer({ dateKey: body.dateKey || null })
        return sendJson(res, 200, { ok: true, ...report })
      }
      if (method === 'POST' && pathname === '/api/telegram/poll') {
        const pollRes = await runner.pollTelegramCommands()
        return sendJson(res, 200, { ok: true, ...pollRes })
      }
      if (method === 'POST' && pathname === '/api/telegram/send') {
        const sent = await runner.sendProactiveAlert({
          botId: body.botId || 'api',
          priority: body.priority || 'P1',
          level: body.level || 'L2',
          text: String(body.message || body.text || ''),
          chatId: body.chatId || null,
        })
        return sendJson(res, 200, { ok: true, ...sent })
      }
      if (method === 'POST' && pathname === '/api/killswitch/stopall') {
        runner.atc.stopAll(body.reason || 'api_stopall', 'api')
        return sendJson(res, 200, { ok: true, stopped: true })
      }
      if (method === 'POST' && pathname === '/api/killswitch/resume') {
        runner.atc.resumeAll('api')
        return sendJson(res, 200, { ok: true, stopped: false })
      }

      return sendJson(res, 404, { ok: false, error: 'not_found' })
    } catch (err) {
      const safeErr = vault.redactor.redactError(err)
      const status = err?.statusCode || (err instanceof SyntaxError ? 400 : 500)
      if (res.headersSent || res.writableEnded) return
      return sendJson(res, status, { ok: false, error: safeErr?.message || 'internal_error', code: err?.code })
    }
  })

  server.headersTimeout = 15000
  server.requestTimeout = 60000
  server.keepAliveTimeout = 5000

  server.on('connection', (sock) => {
    activeSockets.add(sock)
    sock.on('close', () => activeSockets.delete(sock))
  })

  // Authenticated RFC 6455 WebSocket upgrade for Mac Laptop Bridge
  server.on('upgrade', (req, socket, head) => {
    if (isRateLimited(req)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    let url
    try {
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    if (url.pathname !== '/api/bridge/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const authResult = authenticator.verify(req, '')
    if (!authResult.ok) {
      recordAuthFailure(req)
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    clearAuthFailures(req)
    bridgeHub.handleUpgrade(req, socket, head)
  })

  let closed = false

  async function listen({ host = '127.0.0.1', port = 0 } = {}) {
    await new Promise((resolve, reject) => {
      const onErr = (err) => reject(err)
      server.once('error', onErr)
      server.listen(port, host, () => {
        server.off('error', onErr)
        resolve()
      })
    })
    await startRemote()
    const addr = server.address()
    return {
      host: typeof addr === 'object' && addr ? addr.address : host,
      port: typeof addr === 'object' && addr ? addr.port : port,
    }
  }

  /**
   * Graceful drain & shutdown (< 2s) closing timers, WS bridges, Steel sessions, HTTP server, SQLite WAL, and RAM Vault.
   */
  async function close({ timeoutMs = 1500, zeroizeVault = true } = {}) {
    if (closed) return
    closed = true

    runner.stop()
    await telegramRemote?.dispose().catch(() => {})
    telegramRemote = null
    pollerLock?.close()
    pollerLock = null
    bridgeHub.closeAll('server_shutdown')
    if (browserSessions) {
      await browserSessions.then(handler => handler.dispose()).catch(() => {})
    }
    if (steelClient) {
      await Promise.race([
        steelClient.reapAll('server_shutdown'),
        new Promise(r => setTimeout(r, 400)),
      ]).catch(() => {})
    }

    await new Promise((resolve) => {
      const forceTimer = setTimeout(() => {
        for (const s of activeSockets) {
          try { s.destroy() } catch {}
        }
        resolve()
      }, timeoutMs)
      forceTimer.unref?.()

      server.close(() => {
        clearTimeout(forceTimer)
        resolve()
      })
      for (const s of activeSockets) {
        try { s.end() } catch {}
      }
    })

    store.close()
    if (zeroizeVault) {
      vault.zeroize()
    }
  }

  return {
    server,
    get telegramRemote() { return telegramRemote },
    vault,
    store,
    syncEngine,
    bridgeHub,
    telegramClient,
    llmClient,
    steelClient,
    runner,
    authenticator,
    listen,
    close,
  }
}
