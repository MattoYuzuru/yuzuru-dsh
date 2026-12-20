/**
 * Authenticated Mac Laptop Bridge Hub (`/api/bridge/ws`).
 *
 * Responsibilities:
 *  - Accepts authenticated RFC 6455 WebSocket connections from the Mac Laptop Bridge.
 *  - Tracks live Mac node presence (`online | draining | offline`), registered capabilities
 *    (`local.fs`, `local.siyuan`, `local.agent_chrome`, `local.cua`, `local.voice`, `local.cli_agents`, `local.telegram`),
 *    `screen_unlocked`, `battery_pct`, `ac_power`.
 *  - Dispatches Reverse-RPC tool calls to Mac with `(missionId, stepIndex, fencingEpoch, idempotencyKey)`
 *    and supports timeout + AbortSignal propagation (`rpc.cancel`).
 *  - Automatically parks `LocalBound` missions into `waiting_local_bridge` with a durable `HandoffEnvelope`
 *    when Mac is offline/draining (or CUA when screen is locked).
 *  - Runs Cancellation-First flush on Mac reconnect (dropping expired/cancelled/revoked missions first!).
 */

import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import { acceptWebSocketUpgrade } from './ws.js'

export class BridgeHub extends EventEmitter {
  /**
   * @param {{
   *   store: import('./store.js').CloudStore,
   *   maxConcurrentLocalRpcs?: number,
   *   defaultRpcTimeoutMs?: number,
   *   nowFn?: () => number,
   *   cancellationEvaluator?: (mission: any) => Promise<boolean> | boolean,
   *   nodeId?: string,
   *   peerNodeId?: string,
   * }} opts
   */
  constructor(opts) {
    super()
    this.store = opts.store
    this.maxConcurrentLocalRpcs = opts.maxConcurrentLocalRpcs ?? 2
    this.defaultRpcTimeoutMs = opts.defaultRpcTimeoutMs ?? 30_000
    this.nowFn = opts.nowFn || (() => Date.now())
    this.cancellationEvaluator = opts.cancellationEvaluator || null
    this.telegramMode = opts.telegramMode || 'auto'
    this.nodeId = opts.nodeId || 'cloud'
    this.peerNodeId = opts.peerNodeId || 'peer'
    this.activeMissionIds = opts.activeMissionIds || new Set()
    this.redactor = opts.redactor || null

    /** @type {Map<string, { ws: import('./ws.js').WebSocketConnection, nodeId: string, state: 'online'|'draining'|'offline', capabilities: Map<string, any>, screenUnlocked: boolean, batteryPct: number|null, acPower: boolean|null, bridgeVersion: string, connectedAtMs: number, lastHeartbeatMs: number, activeRpcs: number }>} */
    this.nodes = new Map()
    /** @type {Map<string, { resolve: Function, reject: Function, timer: any, nodeId: string, node: any, missionId: string|null, abortCleanup?: Function }>} */
    this.pendingRpcs = new Map()
    this._fencingEpoch = Number(this.store?.getKv('bridge_fencing_epoch', 1) || 1)
    this._flushing = false
    this._closed = false
  }

  getWaitingLocalBridgeCount() {
    if (this._closed || !this.store || this.store.closed) return 0
    try {
      return this.store.listMissions({ status: 'waiting_local_bridge', limit: 500 }).length
    } catch {
      return 0
    }
  }

  _broadcastStatusUpdate() {
    const waitingCount = this.getWaitingLocalBridgeCount()
    const headSeq = this.store?.getHeadServerSeq() ?? 0
    for (const node of this.nodes.values()) {
      if (node.ws?.isOpen) {
        this._safeSend(node.ws, {
          type: 'bridge.status_update',
          head_seq: headSeq,
          waiting_local_bridge_count: waitingCount,
          telegram_mode: this.telegramMode,
          server_time_ms: this.nowFn(),
        })
      }
    }
  }

  _safeSend(ws, payload) {
    if (!ws?.isOpen) return false
    try {
      ws.sendJson(payload)
      return true
    } catch {
      return false
    }
  }

  _redactText(input) {
    const text = String(input ?? '')
    return this.redactor ? this.redactor.redactString(text) : text
  }

  _safeAudit(event) {
    if (this._closed || !this.store || this.store.closed) return
    try {
      this.store.appendAuditEvent(event)
    } catch {
      // Ignore late socket teardown audit writes during shutdown
    }
  }

  nextFencingEpoch() {
    this._fencingEpoch += 1
    this.store?.setKv('bridge_fencing_epoch', this._fencingEpoch, this.nowFn())
    return this._fencingEpoch
  }

  getCurrentFencingEpoch() {
    return this._fencingEpoch
  }

  /**
   * Handle an authenticated HTTP Upgrade to `/api/bridge/ws`.
   */
  handleUpgrade(req, socket, head) {
    const ws = acceptWebSocketUpgrade(req, socket, head)
    if (!ws) return null

    const url = new URL(req.url || '/api/bridge/ws', 'http://localhost')
    const requestedNodeId = url.searchParams.get('nodeId') || ''
    let nodeId = /^[A-Za-z0-9._-]{1,64}$/.test(requestedNodeId)
      ? requestedNodeId
      : `peer_${crypto.randomUUID().slice(0, 8)}`
    const now = this.nowFn()

    const node = {
      ws,
      nodeId,
      state: 'online',
      capabilities: new Map(),
      screenUnlocked: true,
      batteryPct: null,
      acPower: null,
      bridgeVersion: '1.0.0',
      connectedAtMs: now,
      lastHeartbeatMs: now,
      activeRpcs: 0,
    }
    this._registerNode(node)

    ws.on('message', (raw) => {
      let msg
      try {
        msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
      } catch {
        this._safeSend(ws, { type: 'bridge.error', error: 'invalid_json' })
        return
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        this._safeSend(ws, { type: 'bridge.error', error: 'invalid_message' })
        return
      }
      this._handleMessage(node, msg)
    })

    ws.on('close', () => {
      this._handleDisconnect(node)
    })

    ws.on('error', () => {
      this._handleDisconnect(node)
    })

    return ws
  }

  _registerNode(node) {
    const prev = this.nodes.get(node.nodeId)
    if (prev && prev.ws !== node.ws && prev.ws?.isOpen) {
      prev.ws.close(1012, 'replaced by newer bridge connection')
    }
    this.nodes.set(node.nodeId, node)
  }

  _handleMessage(node, msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return
    const now = this.nowFn()
    node.lastHeartbeatMs = now

    if (msg.type === 'bridge.hello' || msg.type === 'bridge.heartbeat') {
      if (msg.node_id && msg.node_id !== node.nodeId) {
        const requested = String(msg.node_id)
        if (/^[A-Za-z0-9._-]{1,64}$/.test(requested)) {
          this.nodes.delete(node.nodeId)
          node.nodeId = requested
          this._registerNode(node)
        }
      }
      if (msg.state === 'draining') {
        node.state = 'draining'
      } else {
        node.state = 'online'
      }
      if (typeof msg.screen_unlocked === 'boolean') node.screenUnlocked = msg.screen_unlocked
      if (typeof msg.battery_pct === 'number') node.batteryPct = msg.battery_pct
      if (typeof msg.ac_power === 'boolean') node.acPower = msg.ac_power
      if (msg.bridge_version) node.bridgeVersion = String(msg.bridge_version)

      if (Array.isArray(msg.capabilities)) {
        node.capabilities.clear()
        for (const cap of msg.capabilities) {
          if (typeof cap === 'string') {
            node.capabilities.set(cap, { id: cap, healthy: true })
          } else if (cap && typeof cap === 'object' && cap.id) {
            node.capabilities.set(String(cap.id), cap)
          }
        }
      }

      if (msg.type === 'bridge.hello') {
        const epoch = this.nextFencingEpoch()
        this._safeSend(node.ws, {
          type: 'bridge.welcome',
          node_id: node.nodeId,
          fencing_epoch: epoch,
          head_seq: this.store?.getHeadServerSeq() ?? 0,
          waiting_local_bridge_count: this.getWaitingLocalBridgeCount(),
          telegram_mode: this.telegramMode,
          server_time_ms: now,
        })
        this._safeAudit({
          eventType: 'bridge.connected',
          actor: node.nodeId,
          payload: {
            fencingEpoch: epoch,
            capabilities: [...node.capabilities.keys()],
            screenUnlocked: node.screenUnlocked,
          },
          createdAtMs: now,
        })
        this.emit('node:online', this.getNodeSnapshot(node.nodeId))
        // Trigger Cancellation-First flush asynchronously after delta-sync window or immediately if requested
        if (msg.flush_parked !== false) {
          setImmediate(() => {
            if (!this._closed) {
              this.flushParkedMissions({ nodeId: node.nodeId }).catch(() => {})
            }
          })
        }
      } else {
        this._safeSend(node.ws, {
          type: 'bridge.heartbeat_ack',
          head_seq: this.store?.getHeadServerSeq() ?? 0,
          waiting_local_bridge_count: this.getWaitingLocalBridgeCount(),
          telegram_mode: this.telegramMode,
          server_time_ms: now,
        })
      }
      return
    }

    if (msg.type === 'bridge.draining') {
      node.state = 'draining'
      this._safeAudit({
        eventType: 'bridge.draining',
        actor: node.nodeId,
        payload: { deadlineMs: msg.deadline_ms ?? 8000, reason: msg.reason || 'sleep_or_shutdown' },
        createdAtMs: now,
      })
      this._safeSend(node.ws, { type: 'bridge.draining_ack', server_time_ms: now })
      this.emit('node:draining', this.getNodeSnapshot(node.nodeId))
      return
    }

    if (msg.type === 'rpc.result') {
      const callId = String(msg.call_id || msg.callId || '')
      const pending = this.pendingRpcs.get(callId)
      if (!pending) return
      // Only the bridge connection that owns the pending RPC may resolve it.
      if (pending.node !== node) return
      this.pendingRpcs.delete(callId)
      clearTimeout(pending.timer)
      pending.abortCleanup?.()
      node.activeRpcs = Math.max(0, node.activeRpcs - 1)
      if (msg.ok) {
        pending.resolve(msg.result)
      } else {
        const err = new Error(this._redactText(msg.error || 'Reverse-RPC failed on Mac bridge'))
        err.code = msg.code || 'BRIDGE_RPC_ERROR'
        pending.reject(err)
      }
      return
    }

    if (msg.type === 'bridge.sync_completed') {
      this.emit('node:synced', { nodeId: node.nodeId, headSeq: msg.head_seq ?? null })
      this.flushParkedMissions({ nodeId: node.nodeId }).catch(() => {})
    }
  }

  _handleDisconnect(node) {
    if (this.nodes.get(node.nodeId) === node) {
      node.state = 'offline'
      this.nodes.delete(node.nodeId)
    }

    // Fail any in-flight RPCs targeting this node and park their missions cleanly
    for (const [callId, pending] of [...this.pendingRpcs.entries()]) {
      if (pending.node === node) {
        this.pendingRpcs.delete(callId)
        clearTimeout(pending.timer)
        pending.abortCleanup?.()
        const err = new Error(`Bridge node ${node.nodeId} disconnected mid-RPC`)
        err.code = 'BRIDGE_DISCONNECTED'
        pending.reject(err)
      }
    }

    this._safeAudit({
      eventType: 'bridge.disconnected',
      actor: node.nodeId,
      createdAtMs: this.nowFn(),
    })
    this.emit('node:offline', { nodeId: node.nodeId })
  }

  getNodeSnapshot(nodeId = null) {
    if (nodeId) {
      const n = this.nodes.get(nodeId)
      if (!n) return { nodeId, state: 'offline', capabilities: [] }
      return {
        nodeId: n.nodeId,
        state: n.state,
        screenUnlocked: n.screenUnlocked,
        batteryPct: n.batteryPct,
        acPower: n.acPower,
        bridgeVersion: n.bridgeVersion,
        connectedAtMs: n.connectedAtMs,
        lastHeartbeatMs: n.lastHeartbeatMs,
        activeRpcs: n.activeRpcs,
        capabilities: [...n.capabilities.values()],
      }
    }
    return [...this.nodes.values()].map(n => this.getNodeSnapshot(n.nodeId))
  }

  /**
   * Find an online node capable of serving `capability` (respecting `screen_unlocked` for CUA and draining state).
   */
  findEligibleNode(capability, { preferredNodeId = null } = {}) {
    const candidates = preferredNodeId && this.nodes.has(preferredNodeId)
      ? [this.nodes.get(preferredNodeId)]
      : [...this.nodes.values()]

    for (const node of candidates) {
      if (!node || node.state !== 'online' || !node.ws.isOpen) continue
      if (capability) {
        const capInfo = node.capabilities.get(capability)
        if (!capInfo || capInfo.healthy === false) continue
        if ((capability === 'local.cua' || capInfo.requires_unlocked_screen) && !node.screenUnlocked) {
          continue
        }
      }
      return node
    }
    return null
  }

  hasOnlineCapability(capability) {
    return Boolean(this.findEligibleNode(capability))
  }

  /**
   * Park a LocalBound mission into `waiting_local_bridge` with a durable `HandoffEnvelope`.
   */
  parkMissionForLocalBridge(mission, { reason = 'mac_bridge_offline', confirmedProgress = [], openRequirements = [] } = {}) {
    if (mission?.id && this.store?.isTombstoned?.(mission.id)) {
      return { mission: null, handoffId: null, parked: false, forgotten: true }
    }
    const now = this.nowFn()
    const epoch = this.getCurrentFencingEpoch()
    const updated = this.store.upsertMission({
      ...mission,
      status: 'waiting_local_bridge',
      fencingEpoch: epoch,
      updatedAtMs: now,
    })
    const handoffId = this.store.upsertHandoffEnvelope({
      missionId: updated.id,
      fromNode: this.nodeId,
      toNode: this.peerNodeId,
      fencingEpoch: epoch,
      stepIndex: updated.stepIndex ?? 0,
      requiredCapability: updated.requiredCapability,
      confirmedProgress,
      openRequirements: openRequirements.length > 0
        ? openRequirements
        : [`Execute ${updated.requiredCapability || 'local_step'} (${reason})`],
      status: 'parked',
      createdAtMs: now,
      updatedAtMs: now,
    })
    this.store.appendAuditEvent({
      eventType: 'mission.parked_waiting_local_bridge',
      actor: this.nodeId,
      subjectId: updated.id,
      payload: { reason, requiredCapability: updated.requiredCapability, handoffId, fencingEpoch: epoch },
      createdAtMs: now,
    })
    return { mission: updated, handoffId, parked: true }
  }

  /**
   * Dispatch a Reverse-RPC tool call to an online Mac Laptop Bridge node.
   */
  async invokeLocalTool({
    capability,
    action,
    args = {},
    missionId = null,
    stepIndex = 0,
    fencingEpoch = null,
    idempotencyKey = null,
    timeoutMs = this.defaultRpcTimeoutMs,
    signal = null,
    preferredNodeId = null,
  }) {
    const node = this.findEligibleNode(capability, { preferredNodeId })
    if (!node) {
      const err = new Error(`No online Mac bridge with capability '${capability}'`)
      err.code = 'BRIDGE_UNAVAILABLE'
      throw err
    }

    if (signal?.aborted) {
      const err = new Error('Reverse-RPC aborted before dispatch')
      err.code = 'RPC_ABORTED'
      throw err
    }

    if (node.activeRpcs >= this.maxConcurrentLocalRpcs) {
      const err = new Error(`Bridge node ${node.nodeId} reached maxConcurrentLocalRpcs (${this.maxConcurrentLocalRpcs})`)
      err.code = 'BRIDGE_RPC_LIMIT'
      throw err
    }

    const callId = `rpc_${crypto.randomUUID()}`
    const effectiveEpoch = fencingEpoch ?? this.getCurrentFencingEpoch()
    const effectiveIdem = idempotencyKey || `${missionId || callId}:step_${stepIndex}:epoch_${effectiveEpoch}`

    node.activeRpcs += 1

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingRpcs.has(callId)) return
        this.pendingRpcs.delete(callId)
        abortCleanup?.()
        node.activeRpcs = Math.max(0, node.activeRpcs - 1)
        if (node.ws.isOpen) {
          try {
            node.ws.sendJson({ type: 'rpc.cancel', call_id: callId, reason: 'timeout' })
          } catch {}
        }
        const err = new Error(`Reverse-RPC timeout after ${timeoutMs}ms (${capability}.${action})`)
        err.code = 'RPC_TIMEOUT'
        reject(err)
      }, timeoutMs)

      let abortCleanup = null
      if (signal) {
        const onAbort = () => {
          if (!this.pendingRpcs.has(callId)) return
          this.pendingRpcs.delete(callId)
          clearTimeout(timer)
          node.activeRpcs = Math.max(0, node.activeRpcs - 1)
          if (node.ws.isOpen) {
            try {
              node.ws.sendJson({ type: 'rpc.cancel', call_id: callId, reason: 'aborted' })
            } catch {}
          }
          const err = new Error(`Reverse-RPC aborted (${capability}.${action})`)
          err.code = 'RPC_ABORTED'
          reject(err)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        abortCleanup = () => signal.removeEventListener('abort', onAbort)
      }

      this.pendingRpcs.set(callId, {
        resolve,
        reject,
        timer,
        nodeId: node.nodeId,
        node,
        missionId,
        abortCleanup,
      })

      try {
        node.ws.sendJson({
          type: 'rpc.call',
          call_id: callId,
          capability,
          action,
          args,
          mission_id: missionId,
          step_index: stepIndex,
          fencing_epoch: effectiveEpoch,
          idempotency_key: effectiveIdem,
          timeout_ms: timeoutMs,
        })
      } catch (err) {
        this.pendingRpcs.delete(callId)
        clearTimeout(timer)
        abortCleanup?.()
        node.activeRpcs = Math.max(0, node.activeRpcs - 1)
        reject(err)
      }
    })
  }

  /**
   * Cancellation-First Protocol: check if a parked mission was cancelled, expired, or revoked
   * before dispatching it to a newly reconnected Mac Bridge.
   */
  async shouldCancelParkedMission(mission) {
    const now = this.nowFn()
    if (mission.status === 'cancelled' || mission.status === 'completed') {
      return { cancel: true, reason: `status_${mission.status}` }
    }
    if (mission.expiresAtMs && mission.expiresAtMs <= now) {
      return { cancel: true, reason: 'expired_before_wake' }
    }
    if (this.store.getKv('emergency_stop_all', false) === true) {
      return { cancel: true, reason: 'emergency_stop_all_active' }
    }
    if (this.store.isTombstoned(mission.id)) {
      return { cancel: true, reason: 'tombstoned' }
    }
    // Check explicit cancellation_check_query against revoked/cancelled memory or forensic events
    if (mission.cancellationCheckQuery) {
      const q = String(mission.cancellationCheckQuery).trim()
      if (q.startsWith('entity:')) {
        const entityId = q.slice('entity:'.length)
        const ent = this.store.getLifeEntity(entityId)
        if (!ent || ent.status === 'revoked' || ent.status === 'forgotten' || this.store.isTombstoned(entityId)) {
          return { cancel: true, reason: `cancellation_entity_revoked:${entityId}` }
        }
      } else if (q.startsWith('approval:')) {
        const aprId = q.slice('approval:'.length)
        const apr = this.store.getApproval(aprId)
        if (apr && (apr.status === 'rejected' || apr.status === 'cancelled')) {
          return { cancel: true, reason: `cancellation_approval_${apr.status}:${aprId}` }
        }
      } else {
        // Check if any forensic event or revoked entity matches the cancellation cue
        const events = this.store.listForensicEvents(50)
        for (const ev of events) {
          if (ev.eventType === 'cancellation' && JSON.stringify(ev.payload).toLowerCase().includes(q.toLowerCase())) {
            return { cancel: true, reason: `cancellation_forensic_match:${q}` }
          }
        }
      }
    }
    if (typeof this.cancellationEvaluator === 'function') {
      const cancelled = await this.cancellationEvaluator(mission)
      if (cancelled) return { cancel: true, reason: 'evaluator_cancelled' }
    }
    return { cancel: false }
  }

  /**
   * Flush all parked `waiting_local_bridge` missions via Cancellation-First Gate upon Mac reconnect.
   */
  async flushParkedMissions({ nodeId = null } = {}) {
    if (this._flushing) return { skipped: true }
    this._flushing = true
    const summary = { checked: 0, cancelled: 0, dispatched: 0, deferred: 0, failed: 0, details: [] }

    try {
      const parked = this.store.listMissions({ status: 'waiting_local_bridge', limit: 100 })
      const epoch = this.getCurrentFencingEpoch()
      let inFlight = 0

      for (const mission of parked) {
        summary.checked += 1
        // 1. Cancellation-First Protocol!
        const cancelCheck = await this.shouldCancelParkedMission(mission)
        if (cancelCheck.cancel) {
          if (this.store.isTombstoned(mission.id)) {
            summary.cancelled += 1
            summary.details.push({ missionId: mission.id, outcome: 'cancelled', reason: cancelCheck.reason })
            continue
          }
          this.store.upsertMission({
            ...mission,
            status: 'cancelled',
            errorText: cancelCheck.reason,
            updatedAtMs: this.nowFn(),
          })
          this.store.appendAuditEvent({
            eventType: 'mission.cancelled_on_wake_flush',
            actor: this.nodeId,
            subjectId: mission.id,
            payload: { reason: cancelCheck.reason },
            createdAtMs: this.nowFn(),
          })
          summary.cancelled += 1
          summary.details.push({ missionId: mission.id, outcome: 'cancelled', reason: cancelCheck.reason })
          continue
        }

        // 2. Check node eligibility & concurrency cap
        const cap = mission.requiredCapability || mission.payload?.capability
        const node = this.findEligibleNode(cap, { preferredNodeId: nodeId })
        if (!node || inFlight >= this.maxConcurrentLocalRpcs) {
          summary.deferred += 1
          summary.details.push({ missionId: mission.id, outcome: 'deferred', reason: !node ? 'capability_not_ready' : 'concurrency_cap' })
          continue
        }
        if (this.activeMissionIds.has(mission.id)) {
          summary.deferred += 1
          summary.details.push({ missionId: mission.id, outcome: 'deferred', reason: 'mission_already_active' })
          continue
        }

        inFlight += 1
        this.activeMissionIds.add(mission.id)
        this.store.upsertMission({
          ...mission,
          status: 'running',
          fencingEpoch: epoch,
          updatedAtMs: this.nowFn(),
        })
        const runId = this.store.createRun({
          missionId: mission.id,
          botId: mission.botId,
          status: 'running',
          modelRoute: `bridge:${node.nodeId}`,
          startedAtMs: this.nowFn(),
        })

        try {
          const result = await this.invokeLocalTool({
            capability: cap,
            action: mission.payload?.action || 'execute',
            args: mission.payload?.args || mission.payload || {},
            missionId: mission.id,
            stepIndex: mission.stepIndex ?? 0,
            fencingEpoch: epoch,
            idempotencyKey: mission.payload?.idempotencyKey || `${mission.id}:step_${mission.stepIndex ?? 0}`,
            preferredNodeId: node.nodeId,
          })
          if (this.store.isTombstoned(mission.id)) {
            summary.cancelled += 1
            summary.details.push({ missionId: mission.id, outcome: 'cancelled', reason: 'tombstoned_during_rpc' })
            continue
          }
          this.store.upsertMission({
            ...mission,
            status: 'completed',
            fencingEpoch: epoch,
            stepIndex: (mission.stepIndex ?? 0) + 1,
            result,
            errorText: null,
            updatedAtMs: this.nowFn(),
          })
          this.store.finishRun(runId, {
            status: 'completed',
            summary: `Executed via Mac bridge (${node.nodeId})`,
            output: result,
            finishedAtMs: this.nowFn(),
          })
          summary.dispatched += 1
          summary.details.push({ missionId: mission.id, outcome: 'completed', result })
        } catch (err) {
          if (err?.code === 'ENTITY_FORGOTTEN' || this.store.isTombstoned(mission.id)) {
            summary.cancelled += 1
            summary.details.push({ missionId: mission.id, outcome: 'cancelled', reason: 'tombstoned_during_rpc' })
            continue
          }
          if (err?.code === 'BRIDGE_DISCONNECTED' || err?.code === 'BRIDGE_UNAVAILABLE') {
            this.parkMissionForLocalBridge(mission, { reason: err.code })
            summary.deferred += 1
            summary.details.push({ missionId: mission.id, outcome: 're_parked', reason: err.code })
          } else {
            const safeMessage = this._redactText(err?.message || String(err))
            this.store.upsertMission({
              ...mission,
              status: 'failed',
              errorText: safeMessage,
              updatedAtMs: this.nowFn(),
            })
            this.store.finishRun(runId, {
              status: 'failed',
              summary: safeMessage,
              finishedAtMs: this.nowFn(),
            })
            summary.failed += 1
            summary.details.push({ missionId: mission.id, outcome: 'failed', error: safeMessage })
          }
        } finally {
          inFlight -= 1
          this.activeMissionIds.delete(mission.id)
        }
      }
    } finally {
      this._flushing = false
    }

    this._broadcastStatusUpdate()
    this.emit('flush:completed', summary)
    return summary
  }

  /** Gracefully notify & close all connected Mac bridge sockets on SIGTERM. */
  closeAll(reason = 'server_shutdown') {
    this._closed = true
    for (const [callId, pending] of [...this.pendingRpcs.entries()]) {
      clearTimeout(pending.timer)
      pending.abortCleanup?.()
      pending.reject(new Error(reason))
      this.pendingRpcs.delete(callId)
    }
    for (const node of this.nodes.values()) {
      try {
        if (node.ws.isOpen) {
          this._safeSend(node.ws, { type: 'bridge.server_shutdown', reason })
          node.ws.close(1001, reason)
        }
      } catch {}
    }
    this.nodes.clear()
  }
}
