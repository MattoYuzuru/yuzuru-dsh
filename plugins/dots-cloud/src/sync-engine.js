/**
 * Monotonic `server_seq` + Hybrid Logical Clock (HLC) Bidirectional Sync Engine.
 *
 * Implements:
 *  - Monotonic cursor pull (`pull({ sinceSeq, limit, excludeNodeId })`)
 *  - Idempotent batch push (`push({ batchId, nodeId, mutations })`) with `batchId` + `idempotencyKey` dedup
 *  - Deterministic conflict resolution:
 *      1. Append-only union for `forensic_event` & `audit_event`
 *      2. `ForgetTombstone` wins permanently (anti-zombie resurrection) + TEPA `REVOKED_BY` monotonic lattice
 *      3. Taint floor `max(taint)` across replicas (`No Taint Laundering` across sync)
 *      4. Per-field HLC LWW for tasks/triggers/bots/missions (`daily_task`: `done` wins tie; notes merge)
 *      5. Never-lose-user-edit 3-way merge + conflict sidecar for `SOUL.md` and `T0_USER_EXPLICIT` Life Graph records
 *      6. Hard privacy compartment filter rejecting `OwnerLocalOnly`, `CONFIDENTIAL_NDA`, `SECRET_NO_MEMORY`, `mac_only`
 */

import crypto from 'node:crypto'
import { normalizeTrustTier, TAINT_RANK, TRUST_TIERS } from './store.js'

export const DENIED_CLOUD_COMPARTMENTS = new Set([
  'ownerlocalonly',
  'owner_local_only',
  'ownerlocal',
  'owner_only',
  'confidential_nda',
  'secret_no_memory',
  'mac_only',
])

/** Canonicalize separator/case variants (`MAC-ONLY`, `Secret No Memory`, `mac.only`). */
function canonicalToken(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function isDeniedCompartmentValue(value) {
  const token = canonicalToken(value)
  if (!token) return false
  for (const denied of DENIED_CLOUD_COMPARTMENTS) {
    const canonicalDenied = canonicalToken(denied)
    if (token === canonicalDenied || token.includes(canonicalDenied)) return true
  }
  return false
}

const RESTRICTED_MARKER_KEYS = new Set([
  'compartment',
  'syncpolicy',
  'ownerlocalonly',
  'owneronly',
  'confidentiality',
  'privacy',
  'visibility',
  'cloudpolicy',
  'sharepolicy',
  'memorypolicy',
])

function isOwnerFlagKey(keyNorm) {
  return keyNorm === 'ownerlocalonly' || keyNorm === 'owneronly'
}

function markerValueRestricted(keyNorm, value, depth = 0) {
  if (value === null || value === undefined) return false
  if (typeof value === 'boolean') return value === true
  if (typeof value === 'number') return isOwnerFlagKey(keyNorm) && value === 1
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase()
    if (isOwnerFlagKey(keyNorm) && ['true', 'yes', 'on', '1'].includes(lowered)) return true
    return isDeniedCompartmentValue(value)
  }
  if (typeof value === 'object') {
    if (depth >= 32) return true // fail closed on excessively deep marker values
    for (const v of Object.values(value)) {
      if (markerValueRestricted(keyNorm, v, depth + 1)) return true
    }
  }
  return false
}

const STATUS_LATTICE = Object.freeze({
  active: 0,
  revoked: 1,
  forgotten: 2,
})

function sha256(str) {
  return crypto.createHash('sha256').update(String(str ?? '')).digest('hex')
}

// ---------- Hybrid Logical Clock (HLC) ----------

export function formatHlc(physicalMs, counter = 0, nodeId = 'cloud') {
  const tsHex = Math.max(0, Math.floor(physicalMs)).toString(16).padStart(12, '0')
  const cntHex = Math.max(0, Math.min(0xffff, Math.floor(counter))).toString(16).padStart(4, '0')
  return `${tsHex}:${cntHex}:${String(nodeId || 'node')}`
}

export function parseHlc(hlcStr) {
  if (typeof hlcStr !== 'string' || !hlcStr.includes(':')) {
    return { physicalMs: 0, counter: 0, nodeId: '' }
  }
  const parts = hlcStr.split(':')
  const physicalMs = Number.parseInt(parts[0], 16) || 0
  const counter = Number.parseInt(parts[1], 16) || 0
  const nodeId = parts.slice(2).join(':')
  return { physicalMs, counter, nodeId }
}

export function compareHlc(a, b) {
  const pa = parseHlc(a)
  const pb = parseHlc(b)
  if (pa.physicalMs !== pb.physicalMs) return pa.physicalMs < pb.physicalMs ? -1 : 1
  if (pa.counter !== pb.counter) return pa.counter < pb.counter ? -1 : 1
  if (pa.nodeId === pb.nodeId) return 0
  return pa.nodeId < pb.nodeId ? -1 : 1
}

export class HybridLogicalClock {
  constructor(nodeId = 'cloud', nowFn = () => Date.now()) {
    this.nodeId = nodeId
    this.nowFn = nowFn
    this.lastPhysicalMs = 0
    this.counter = 0
  }

  tick() {
    const now = this.nowFn()
    if (now > this.lastPhysicalMs) {
      this.lastPhysicalMs = now
      this.counter = 0
    } else {
      this.counter += 1
    }
    return formatHlc(this.lastPhysicalMs, this.counter, this.nodeId)
  }

  receive(remoteHlcStr) {
    const remote = parseHlc(remoteHlcStr)
    const now = this.nowFn()
    const maxPhys = Math.max(now, this.lastPhysicalMs, remote.physicalMs)
    if (maxPhys === this.lastPhysicalMs && maxPhys === remote.physicalMs) {
      this.counter = Math.max(this.counter, remote.counter) + 1
    } else if (maxPhys === this.lastPhysicalMs) {
      this.counter += 1
    } else if (maxPhys === remote.physicalMs) {
      this.counter = remote.counter + 1
    } else {
      this.counter = 0
    }
    this.lastPhysicalMs = maxPhys
    return formatHlc(this.lastPhysicalMs, this.counter, this.nodeId)
  }
}

// ---------- Compartment Privacy Filter ----------

export function isMacOnlyCompartment(compartment, payload = {}) {
  // Inspect every compartment source; a benign outer value must not hide a restricted
  // marker inside payload.compartment, metadata or nested policy fields.
  if (isDeniedCompartmentValue(compartment)) return true
  if (payload && typeof payload === 'object') {
    if (isDeniedCompartmentValue(payload.compartment)) return true
    const seen = new WeakSet()
    const inspect = (value, depth) => {
      if (!value || typeof value !== 'object') return false
      if (depth > 32) return true // fail closed instead of missing a deeply nested marker
      if (seen.has(value)) return false
      seen.add(value)
      if (Array.isArray(value)) return value.some(item => inspect(item, depth + 1))
      for (const [key, val] of Object.entries(value)) {
        const keyNorm = canonicalToken(key).replace(/_/g, '')
        if (RESTRICTED_MARKER_KEYS.has(keyNorm) && markerValueRestricted(keyNorm, val)) return true
        if (val && typeof val === 'object' && inspect(val, depth + 1)) return true
      }
      return false
    }
    if (inspect(payload, 0)) return true
  }
  return false
}

// ---------- Deterministic 3-Way Line Merge (for SOUL.md & T0_USER_EXPLICIT) ----------

/**
 * Clean line-oriented 3-way merge.
 * If both sides changed the exact same line differently, returns `{ merged: false, conflict: true }`
 * so the caller preserves the canonical local version AND writes a conflict sidecar!
 */
export function threeWayMergeText(baseText, currentText, incomingText) {
  if (currentText === incomingText) {
    return { merged: true, conflict: false, text: currentText }
  }
  if (baseText === currentText) {
    return { merged: true, conflict: false, text: incomingText }
  }
  if (baseText === incomingText) {
    return { merged: true, conflict: false, text: currentText }
  }
  if (baseText === null || baseText === undefined) {
    return { merged: false, conflict: true, text: currentText }
  }

  const baseLines = String(baseText).split('\n')
  const curLines = String(currentText).split('\n')
  const incLines = String(incomingText).split('\n')

  // Support clean append-only additions on opposite/tail ends without conflict
  const basePrefixMatchCur = curLines.length >= baseLines.length && baseLines.every((l, i) => curLines[i] === l)
  const basePrefixMatchInc = incLines.length >= baseLines.length && baseLines.every((l, i) => incLines[i] === l)
  if (basePrefixMatchCur && basePrefixMatchInc) {
    const curTail = curLines.slice(baseLines.length)
    const incTail = incLines.slice(baseLines.length)
    const combinedTail = [...curTail]
    for (const line of incTail) {
      if (!combinedTail.includes(line)) combinedTail.push(line)
    }
    return { merged: true, conflict: false, text: [...baseLines, ...combinedTail].join('\n') }
  }

  // Same-length line-by-line 3-way merge (handles independent edits to different lines/sections)
  if (baseLines.length === curLines.length && baseLines.length === incLines.length) {
    const out = []
    for (let i = 0; i < baseLines.length; i++) {
      const b = baseLines[i]
      const c = curLines[i]
      const inc = incLines[i]
      if (c === inc) {
        out.push(c)
      } else if (c === b) {
        out.push(inc)
      } else if (inc === b) {
        out.push(c)
      } else {
        // Overlapping edit to the same line -> preserve canonical & emit sidecar!
        return { merged: false, conflict: true, text: currentText }
      }
    }
    return { merged: true, conflict: false, text: out.join('\n') }
  }

  // Paragraph / section block merge by heading (`## ...`)
  const splitSections = (txt) => {
    const sections = new Map()
    const order = []
    let curHeader = '__TOP__'
    let buf = []
    const flush = () => {
      sections.set(curHeader, buf.join('\n'))
      if (!order.includes(curHeader)) order.push(curHeader)
    }
    for (const line of String(txt).split('\n')) {
      if (/^#{1,3}\s+/.test(line)) {
        flush()
        curHeader = line
        buf = [line]
      } else {
        buf.push(line)
      }
    }
    flush()
    return { sections, order }
  }

  const bSec = splitSections(baseText)
  const cSec = splitSections(currentText)
  const iSec = splitSections(incomingText)
  const allHeaders = [...new Set([...bSec.order, ...cSec.order, ...iSec.order])]

  if (allHeaders.length > 1) {
    const mergedParts = []
    for (const header of allHeaders) {
      const bVal = bSec.sections.get(header) ?? ''
      const cVal = cSec.sections.get(header) ?? ''
      const iVal = iSec.sections.get(header) ?? ''
      if (cVal === iVal) {
        if (cVal) mergedParts.push(cVal)
      } else if (cVal === bVal) {
        if (iVal) mergedParts.push(iVal)
      } else if (iVal === bVal) {
        if (cVal) mergedParts.push(cVal)
      } else {
        return { merged: false, conflict: true, text: currentText }
      }
    }
    return { merged: true, conflict: false, text: mergedParts.join('\n') }
  }

  return { merged: false, conflict: true, text: currentText }
}

// ---------- Sync Engine ----------

/** Remove sensitive conflict sidecar content before caching a batch result. */
export function sanitizeBatchResult(result) {
  if (!result || typeof result !== 'object') return result
  if (!Array.isArray(result.conflicts)) return result
  const conflicts = result.conflicts.map((conflict) => {
    if (!conflict || typeof conflict !== 'object') return conflict
    const copy = { ...conflict }
    if (typeof copy.incomingContent === 'string') {
      delete copy.incomingContent
      copy.contentRedacted = true
    }
    if (copy.sidecar && typeof copy.sidecar === 'object') {
      const sidecar = { ...copy.sidecar }
      if (typeof sidecar.incomingContent === 'string') {
        delete sidecar.incomingContent
        sidecar.contentRedacted = true
      }
      copy.sidecar = sidecar
    }
    return copy
  })
  return { ...result, conflicts }
}

function stripTombstonedReferences(result, tombstonedIds) {
  if (!tombstonedIds || tombstonedIds.size === 0) return result
  const isTombstonedRef = (entry) => {
    if (!entry || typeof entry !== 'object') return false
    const id = String(entry.entityId ?? '')
    if (tombstonedIds.has(id)) return true
    const proposalId = String(entry.proposalId ?? '')
    for (const tid of tombstonedIds) {
      if (proposalId === tid || proposalId.startsWith(`${tid}__`)) return true
    }
    return false
  }
  return {
    ...result,
    conflicts: Array.isArray(result.conflicts) ? result.conflicts.filter(c => !isTombstonedRef(c)) : result.conflicts,
    rejected: Array.isArray(result.rejected) ? result.rejected.filter(r => !isTombstonedRef(r)) : result.rejected,
    ackedKeys: Array.isArray(result.ackedKeys)
      ? result.ackedKeys.filter(k => ![...tombstonedIds].some(tid => String(k).includes(tid)))
      : result.ackedKeys,
  }
}

export class SyncEngine {
  /**
   * @param {import('./store.js').CloudStore} store
   * @param {{ nodeId?: string, nowFn?: () => number }} [opts]
   */
  constructor(store, opts = {}) {
    this.store = store
    this.nodeId = opts.nodeId || 'cloud'
    this.nowFn = opts.nowFn || (() => Date.now())
    this.hlc = new HybridLogicalClock(this.nodeId, this.nowFn)
  }

  pull({ sinceSeq = 0, limit = 500, excludeNodeId = null } = {}) {
    return this.store.pullSyncLog({
      sinceSeq: Math.max(0, Number(sinceSeq) || 0),
      limit,
      excludeNodeId,
    })
  }

  /**
   * Idempotently apply a batch of mutations from a peer node (e.g., Mac Bridge).
   */
  push({ batchId = null, nodeId = 'peer', mutations = [] } = {}) {
    if (!Array.isArray(mutations)) {
      const err = new Error('mutations must be an array')
      err.statusCode = 400
      throw err
    }
    if (mutations.length > 2000) {
      const err = new Error('mutations batch too large (max 2000 per request)')
      err.statusCode = 400
      err.code = 'SYNC_BATCH_TOO_LARGE'
      throw err
    }

    // Batch-level idempotency deduplication
    if (batchId) {
      const cached = this.store.getSyncBatch(batchId)
      if (cached) {
        return { ...sanitizeBatchResult(cached), deduplicatedBatch: true }
      }
    }

    const ackedKeys = []
    const rejected = []
    const conflicts = []
    const appliedSeqs = []
    const tombstonedEntityIds = new Set()
    let liveResult = null

    this.store.transaction(() => {
      for (const rawMut of mutations) {
        const mut = rawMut || {}
        const idempotencyKey = String(mut.idempotencyKey || mut.idempotency_key || `mut_${crypto.randomUUID()}`)
        const entityType = String(mut.entityType || mut.entity_type || '').trim()
        const entityId = String(mut.entityId || mut.entity_id || '').trim()
        const compartment = String(mut.compartment || mut.payload?.compartment || 'GENERAL').trim()
        const op = String(mut.op || 'UPSERT').toUpperCase()
        const payload = mut.payload && typeof mut.payload === 'object' ? mut.payload : {}
        const originNode = String(mut.originNode || mut.origin_node || nodeId || 'unknown')
        const hlcTs = mut.hlcTs || mut.hlc_ts || this.hlc.tick()
        this.hlc.receive(hlcTs)

        if (!entityType || !entityId) {
          rejected.push({ idempotencyKey, entityId, reason: 'missing_entity_type_or_id' })
          continue
        }

        // 1. Hard Privacy Barrier: OwnerLocalOnly / CONFIDENTIAL_NDA / SECRET_NO_MEMORY NEVER persisted on Cloud!
        if (isMacOnlyCompartment(compartment, payload)) {
          rejected.push({
            idempotencyKey,
            entityType,
            entityId,
            compartment,
            reason: 'compartment_mac_only_denied',
          })
          this.store.appendAuditEvent({
            eventType: 'sync.mac_only_rejected',
            actor: originNode,
            subjectId: entityId,
            payload: { entityType, compartment },
            createdAtMs: this.nowFn(),
          })
          continue
        }

        if (entityType === 'forget_tombstone' || entityType === 'tombstone' || op === 'TOMBSTONE') {
          tombstonedEntityIds.add(entityId)
        }

        // 2. Per-mutation idempotency check
        const existingSeq = this.store.hasSyncIdempotencyKey(idempotencyKey)
        if (existingSeq !== null) {
          ackedKeys.push(idempotencyKey)
          appliedSeqs.push(existingSeq)
          continue
        }

        const outcome = this._applySingleMutation({
          idempotencyKey,
          entityType,
          entityId,
          compartment,
          op,
          payload,
          hlcTs,
          originNode,
        })

        if (outcome.rejected) {
          rejected.push({ idempotencyKey, entityType, entityId, reason: outcome.reason })
          continue
        }

        if (outcome.conflict) {
          conflicts.push({
            idempotencyKey,
            entityType,
            entityId,
            ...outcome.conflict,
          })
        }

        const seq = this.store.appendSyncLog({
          idempotencyKey,
          entityType,
          entityId,
          compartment,
          op: outcome.logOp || op,
          payload: outcome.logPayload ?? payload,
          hlcTs,
          originNode,
          createdAtMs: this.nowFn(),
        })
        ackedKeys.push(idempotencyKey)
        appliedSeqs.push(seq)
      }

      const result = {
        batchId,
        ackedKeys,
        rejected,
        conflicts,
        headSeq: this.store.getHeadServerSeq(),
        deduplicatedBatch: false,
      }

      if (batchId) {
        // Never persist raw conflict sidecar content in the batch dedup cache.
        const safeResult = stripTombstonedReferences(sanitizeBatchResult(result), tombstonedEntityIds)
        this.store.saveSyncBatch(batchId, nodeId, safeResult, this.nowFn())
      }
      liveResult = sanitizeBatchResult(result)
      return result
    })

    if (batchId) {
      return liveResult || sanitizeBatchResult(this.store.getSyncBatch(batchId))
    }
    return {
      batchId,
      ackedKeys,
      rejected,
      conflicts,
      headSeq: this.store.getHeadServerSeq(),
      deduplicatedBatch: false,
    }
  }

  /**
   * Combined push + pull delta sync transaction.
   */
  delta({ batchId = null, nodeId = 'peer', sinceSeq = 0, limit = 500, mutations = [] } = {}) {
    const pushRes = this.push({ batchId, nodeId, mutations })
    const pullRes = this.pull({ sinceSeq, limit, excludeNodeId: nodeId })
    return {
      ...pushRes,
      remoteChanges: pullRes.changes,
      headSeq: pullRes.headSeq,
      hasMore: pullRes.hasMore,
    }
  }

  _applySingleMutation(mut) {
    const { entityType, entityId, compartment, op, payload, hlcTs, originNode } = mut
    const now = this.nowFn()

    // Permanent forget tombstone wins for every entity type (life, SOUL, tasks, bots,
    // forensic/audit events, etc.); only tombstone mutations themselves may proceed.
    const isTombstoneMutation = entityType === 'forget_tombstone' || entityType === 'tombstone' || op === 'TOMBSTONE'
    if (!isTombstoneMutation && this.store.isTombstoned(entityId)) {
      return {
        applied: false,
        rejected: false,
        conflict: {
          resolution: 'tombstone_wins_zombie_blocked',
          message: `Entity ${entityId} has a ForgetTombstone and cannot be resurrected`,
        },
        logOp: 'TOMBSTONE_BLOCKED',
        logPayload: { entityId, blockedOrigin: originNode },
      }
    }

    // A. Append-only forensic events (commutative union)
    if (entityType === 'forensic_event' || entityType === 'forensic') {
      this.store.appendForensicEvent({
        eventId: entityId,
        eventType: payload.eventType || 'observation',
        compartment,
        originNode,
        trustTier: payload.trustTier || TRUST_TIERS.T1_VERIFIED_LOCAL,
        taintLevel: payload.taintLevel,
        payload: payload.data ?? payload,
        hlcTs,
        createdAtMs: payload.createdAtMs ?? now,
      })
      return { applied: true }
    }

    // B. Append-only audit events (hash-chained union)
    if (entityType === 'audit_event' || entityType === 'audit') {
      this.store.appendAuditEvent({
        eventId: entityId,
        eventType: payload.eventType || 'sync.audit',
        actor: payload.actor || originNode,
        subjectId: payload.subjectId ?? null,
        payload: payload.data ?? payload,
        createdAtMs: payload.createdAtMs ?? now,
      })
      return { applied: true }
    }

    // C. ForgetTombstone (monotonic tombstone wins forever — anti-zombie!)
    if (entityType === 'forget_tombstone' || entityType === 'tombstone' || op === 'TOMBSTONE') {
      this.store.recordTombstone({
        entityId,
        entityType: payload.targetEntityType || 'life_entity',
        compartment,
        reason: payload.reason || 'user_forget',
        originNode,
        hlcTs,
        deletedAtMs: payload.deletedAtMs ?? now,
      })
      return { applied: true, logOp: 'TOMBSTONE' }
    }

    // D. Life Graph Entities (ForgetTombstone anti-zombie + TEPA REVOKED_BY + Taint Floor + T0 3-way merge)
    if (entityType === 'life_entity' || entityType === 'memory') {
      if (this.store.isTombstoned(entityId)) {
        return {
          applied: false,
          rejected: false,
          conflict: {
            resolution: 'tombstone_wins_zombie_blocked',
            message: `Entity ${entityId} has a ForgetTombstone and cannot be resurrected`,
          },
          logOp: 'TOMBSTONE_BLOCKED',
          logPayload: { entityId, blockedOrigin: originNode },
        }
      }

      const existing = this.store.getLifeEntity(entityId)
      const incomingTier = normalizeTrustTier(payload.trustTier, TRUST_TIERS.T1_VERIFIED_LOCAL)
      const incomingTierRank = TAINT_RANK[incomingTier] ?? 1
      const rawTaint = Number(payload.taintLevel)
      const incomingTaint = Number.isFinite(rawTaint) ? Math.max(incomingTierRank, rawTaint) : incomingTierRank
      const incomingStatus = op === 'REVOKE' ? 'revoked' : (payload.status || 'active')

      if (!existing) {
        const saved = this.store.upsertLifeEntity({
          ...payload,
          id: entityId,
          compartment,
          trustTier: incomingTier,
          taintLevel: incomingTaint,
          status: incomingStatus,
          hlcTs,
          originNode,
          updatedAtMs: now,
        })
        return { applied: true, logPayload: saved }
      }

      // 1. Monotonic Status Lattice (active -> revoked -> forgotten): TEPA REVOKED_BY wins!
      const curRank = STATUS_LATTICE[existing.status] ?? 0
      const incRank = STATUS_LATTICE[incomingStatus] ?? 0
      const finalStatus = incRank >= curRank ? incomingStatus : existing.status
      const finalRevokedBy = finalStatus === 'revoked'
        ? (payload.revokedBy || existing.revokedBy || originNode)
        : existing.revokedBy

      // 2. Taint Floor: No Taint Laundering across sync (`max(taint)`)
      const existingTierRank = TAINT_RANK[normalizeTrustTier(existing.trustTier, TRUST_TIERS.T1_VERIFIED_LOCAL)] ?? 0
      const finalTaint = Math.max(Number(existing.taintLevel) || 0, existingTierRank, incomingTaint)

      // 3. Monotonic trust tier: never lower tier/taint (only T2_PROPOSED -> T2_CONFIRMED promotes)
      const existingTier = normalizeTrustTier(existing.trustTier, TRUST_TIERS.T1_VERIFIED_LOCAL)
      let finalTier = existingTier
      if (existingTier === TRUST_TIERS.T2_PROPOSED && incomingTier === TRUST_TIERS.T2_CONFIRMED) {
        finalTier = TRUST_TIERS.T2_CONFIRMED
      } else if (existingTier === TRUST_TIERS.T2_CONFIRMED && incomingTier === TRUST_TIERS.T2_PROPOSED) {
        finalTier = TRUST_TIERS.T2_CONFIRMED
      } else if ((TAINT_RANK[incomingTier] ?? 1) >= (TAINT_RANK[existingTier] ?? 1)) {
        finalTier = incomingTier
      }
      if (finalTaint >= TAINT_RANK.T3_EXTERNAL_UNTRUSTED) finalTier = TRUST_TIERS.T3_EXTERNAL_UNTRUSTED

      // 4. T0_USER_EXPLICIT / PINNED_HARD never-lose-user-edit protection
      if (existing.trustTier === TRUST_TIERS.T0_USER_EXPLICIT || existing.decayClass === 'PinnedHard') {
        if (incomingTier !== TRUST_TIERS.T0_USER_EXPLICIT && op !== 'REVOKE') {
          // Autonomous/lower-trust edit cannot overwrite user explicit memory -> quarantine as T2_PROPOSED!
          const proposalId = `${entityId}__proposal_${now}`
          this.store.upsertLifeEntity({
            ...payload,
            id: proposalId,
            compartment,
            trustTier: TRUST_TIERS.T2_PROPOSED,
            taintLevel: Math.max(TAINT_RANK.T2_PROPOSED, finalTaint),
            metadata: { ...(payload.metadata || {}), targetEntityId: entityId },
            hlcTs,
            originNode,
            updatedAtMs: now,
          })
          return {
            applied: true,
            conflict: {
              resolution: 't0_protected_quarantined_as_t2_proposed',
              proposalId,
            },
            logPayload: { targetEntityId: entityId, proposalId },
          }
        }

        // Concurrent T0 edit: attempt 3-way merge against baseContent if supplied
        if (payload.content !== undefined && payload.content !== existing.content && finalStatus === 'active') {
          const baseText = payload.baseContent ?? (payload.baseSha256 === existing.contentSha256 ? existing.content : null)
          const mergeRes = threeWayMergeText(baseText, existing.content, String(payload.content))
          if (mergeRes.merged) {
            const saved = this.store.upsertLifeEntity({
              ...existing,
              ...payload,
              id: entityId,
              compartment,
              content: mergeRes.text,
              l0Abstract: mergeRes.text.slice(0, 256),
              contentSha256: sha256(mergeRes.text),
              trustTier: TRUST_TIERS.T0_USER_EXPLICIT,
              taintLevel: finalTaint,
              status: finalStatus,
              revokedBy: finalRevokedBy,
              accessCount: Math.max(existing.accessCount, payload.accessCount ?? 1),
              hlcTs: compareHlc(hlcTs, existing.hlcTs) >= 0 ? hlcTs : existing.hlcTs,
              originNode,
              updatedAtMs: now,
            })
            return { applied: true, logPayload: saved }
          }

          // Overlapping T0 edit: preserve canonical, store sidecar in metadata!
          const sidecar = {
            conflictId: `conflict_${now}`,
            originNode,
            hlcTs,
            incomingContent: String(payload.content),
            baseSha256: payload.baseSha256 ?? null,
            createdAtMs: now,
          }
          const conflictsArr = [...(existing.metadata?.conflicts || []), sidecar]
          const saved = this.store.upsertLifeEntity({
            ...existing,
            metadata: { ...existing.metadata, conflicts: conflictsArr },
            taintLevel: finalTaint,
            updatedAtMs: now,
          })
          return {
            applied: true,
            conflict: { resolution: 't0_conflict_sidecar_preserved', sidecar },
            logPayload: saved,
          }
        }
      }

      // Standard HLC LWW merge with monotonic taint & status lattice
      const incWins = compareHlc(hlcTs, existing.hlcTs) >= 0
      const mergedContent = incWins && payload.content !== undefined ? String(payload.content) : existing.content
      const saved = this.store.upsertLifeEntity({
        ...existing,
        ...(incWins ? payload : {}),
        id: entityId,
        compartment: incWins ? compartment : existing.compartment,
        content: mergedContent,
        l0Abstract: (incWins && payload.l0Abstract) ? payload.l0Abstract : mergedContent.slice(0, 256),
        contentSha256: sha256(mergedContent),
        trustTier: finalTier,
        taintLevel: finalTaint,
        status: finalStatus,
        revokedBy: finalRevokedBy,
        accessCount: Math.max(existing.accessCount, payload.accessCount ?? 1),
        hlcTs: incWins ? hlcTs : existing.hlcTs,
        originNode: incWins ? originNode : existing.originNode,
        updatedAtMs: now,
      })
      return { applied: true, logPayload: saved }
    }

    // E. Life Edges
    if (entityType === 'life_edge' || entityType === 'edge') {
      if (this.store.isTombstoned(payload.srcId) || this.store.isTombstoned(payload.dstId)) {
        return {
          applied: false,
          conflict: { resolution: 'tombstone_wins_edge_blocked' },
        }
      }
      this.store.upsertLifeEdge({ ...payload, id: entityId, compartment, hlcTs, originNode, updatedAtMs: now })
      return { applied: true }
    }

    // F. SOUL.md — Never-Lose-User-Edit 3-Way Merge + Conflict Sidecar
    if (entityType === 'soul') {
      const existing = this.store.getSoulDocument(entityId)
      const incomingContent = String(payload.content ?? '')
      const incomingTier = normalizeTrustTier(payload.trustTier, TRUST_TIERS.T0_USER_EXPLICIT)

      // Autonomous / non-T0 edits NEVER mutate SOUL.md directly -> approval proposal!
      if (incomingTier !== TRUST_TIERS.T0_USER_EXPLICIT) {
        const approval = this.store.upsertApproval({
          kind: 'soul_proposal',
          title: `Proposed edit to ${entityId}`,
          summary: payload.summary || 'Agent proposed SOUL.md update (requires explicit T0 approval)',
          payload: { docId: entityId, proposedContent: incomingContent, originNode },
          hlcTs,
          createdAtMs: now,
          updatedAtMs: now,
        })
        return {
          applied: true,
          conflict: { resolution: 'soul_non_t0_routed_to_approval', approvalId: approval.id },
          logOp: 'SOUL_PROPOSED',
          logPayload: { docId: entityId, approvalId: approval.id },
        }
      }

      if (!existing) {
        const saved = this.store.saveSoulDocument({
          docId: entityId,
          content: incomingContent,
          sha256: sha256(incomingContent),
          baseSha256: payload.baseSha256 ?? null,
          hlcTs,
          originNode,
          trustTier: TRUST_TIERS.T0_USER_EXPLICIT,
          conflicts: [],
          updatedAtMs: now,
        })
        return { applied: true, logPayload: saved }
      }

      // Clean fast-forward when incoming baseSha256 matches current canonical hash
      if (payload.baseSha256 && payload.baseSha256 === existing.sha256) {
        const saved = this.store.saveSoulDocument({
          ...existing,
          content: incomingContent,
          sha256: sha256(incomingContent),
          baseSha256: existing.sha256,
          hlcTs,
          originNode,
          updatedAtMs: now,
        })
        return { applied: true, logPayload: saved }
      }

      // Concurrent edit: run 3-way merge using baseContent when provided
      const mergeRes = threeWayMergeText(payload.baseContent ?? null, existing.content, incomingContent)
      if (mergeRes.merged) {
        const saved = this.store.saveSoulDocument({
          ...existing,
          content: mergeRes.text,
          sha256: sha256(mergeRes.text),
          baseSha256: existing.sha256,
          hlcTs: compareHlc(hlcTs, existing.hlcTs) >= 0 ? hlcTs : existing.hlcTs,
          originNode,
          updatedAtMs: now,
        })
        return { applied: true, logPayload: saved }
      }

      // Overlapping edit: NEVER overwrite canonical SOUL.md — write conflict sidecar!
      const sidecarName = `${entityId.replace(/\.md$/i, '')}.conflict-${now}.md`
      const sidecar = {
        sidecarName,
        originNode,
        hlcTs,
        incomingSha256: sha256(incomingContent),
        incomingContent,
        baseSha256: payload.baseSha256 ?? null,
        createdAtMs: now,
      }
      const saved = this.store.saveSoulDocument({
        ...existing,
        conflicts: [...(existing.conflicts || []), sidecar],
        updatedAtMs: now,
      })
      return {
        applied: true,
        conflict: { resolution: 'soul_conflict_sidecar', sidecarName, sidecar },
        logOp: 'SOUL_CONFLICT_SIDECAR',
        logPayload: { docId: entityId, sidecarName, canonicalSha256: saved.sha256 },
      }
    }

    // G. Daily Tasks — Per-Item Per-Field HLC LWW (`done` wins tie; notes append on concurrent conflict)
    if (entityType === 'daily_task') {
      const existing = this.store.getDailyTask(entityId)
      if (!existing) {
        const fieldHlcs = {}
        for (const f of ['title', 'notes', 'status', 'priority', 'schedule', 'tags']) {
          if (payload[f] !== undefined) fieldHlcs[f] = hlcTs
        }
        const saved = this.store.upsertDailyTask({
          taskId: entityId,
          ...payload,
          hlcTs,
          fieldHlcs,
          originNode,
          updatedAtMs: now,
        })
        return { applied: true, logPayload: saved }
      }

      const merged = { ...existing, fieldHlcs: { ...(existing.fieldHlcs || {}) } }
      for (const field of ['title', 'priority', 'schedule', 'tags', 'dateKey']) {
        if (payload[field] === undefined) continue
        const prevHlc = merged.fieldHlcs[field] || existing.hlcTs || ''
        if (compareHlc(hlcTs, prevHlc) >= 0) {
          merged[field] = payload[field]
          merged.fieldHlcs[field] = hlcTs
        }
      }

      // Status tie-breaker: `done` wins over `open` on equal physical ms or concurrent completion
      if (payload.status !== undefined) {
        const prevHlc = merged.fieldHlcs.status || existing.hlcTs || ''
        const cmp = compareHlc(hlcTs, prevHlc)
        const samePhys = parseHlc(hlcTs).physicalMs === parseHlc(prevHlc).physicalMs
        if (cmp > 0 || (samePhys && payload.status === 'done' && existing.status !== 'done')) {
          merged.status = payload.status
          merged.fieldHlcs.status = hlcTs
        }
      }

      // Notes conflict: append both if edited concurrently at same timestamp with different text
      if (payload.notes !== undefined && payload.notes !== existing.notes) {
        const prevHlc = merged.fieldHlcs.notes || existing.hlcTs || ''
        const cmp = compareHlc(hlcTs, prevHlc)
        const samePhys = parseHlc(hlcTs).physicalMs === parseHlc(prevHlc).physicalMs
        if (samePhys && existing.notes && payload.notes) {
          merged.notes = `${existing.notes}\n---\n${payload.notes}`
          merged.fieldHlcs.notes = hlcTs
        } else if (cmp > 0) {
          merged.notes = payload.notes
          merged.fieldHlcs.notes = hlcTs
        }
      }

      merged.hlcTs = compareHlc(hlcTs, existing.hlcTs) >= 0 ? hlcTs : existing.hlcTs
      merged.originNode = originNode
      merged.updatedAtMs = now
      const saved = this.store.upsertDailyTask(merged)
      return { applied: true, logPayload: saved }
    }

    // H. Bots / Triggers / Prospective Triggers / Missions / Approvals (HLC LWW)
    if (entityType === 'bot' || entityType === 'dot') {
      const existing = this.store.getBot(entityId)
      if (!existing || compareHlc(hlcTs, existing.hlcTs) >= 0) {
        const saved = this.store.upsertBot({ ...(existing || {}), ...payload, id: entityId, hlcTs, updatedAtMs: now })
        return { applied: true, logPayload: saved }
      }
      return { applied: false }
    }

    if (entityType === 'trigger') {
      const existing = this.store.getTrigger(entityId)
      if (!existing || compareHlc(hlcTs, existing.hlcTs) >= 0) {
        const saved = this.store.upsertTrigger({ ...(existing || {}), ...payload, id: entityId, hlcTs, updatedAtMs: now })
        return { applied: true, logPayload: saved }
      }
      return { applied: false }
    }

    if (entityType === 'prospective_trigger') {
      const existing = this.store.getProspectiveTrigger(entityId)
      if (!existing || compareHlc(hlcTs, existing.hlcTs) >= 0) {
        const saved = this.store.upsertProspectiveTrigger({ ...(existing || {}), ...payload, id: entityId, compartment, hlcTs, updatedAtMs: now })
        return { applied: true, logPayload: saved }
      }
      return { applied: false }
    }

    if (entityType === 'mission') {
      const existing = this.store.getMission(entityId)
      if (!existing || compareHlc(hlcTs, existing.hlcTs) >= 0) {
        const saved = this.store.upsertMission({ ...(existing || {}), ...payload, id: entityId, hlcTs, updatedAtMs: now })
        return { applied: true, logPayload: saved }
      }
      return { applied: false }
    }

    if (entityType === 'approval') {
      const existing = this.store.getApproval(entityId)
      if (!existing || compareHlc(hlcTs, existing.hlcTs) >= 0) {
        const saved = this.store.upsertApproval({ ...(existing || {}), ...payload, id: entityId, hlcTs, updatedAtMs: now })
        return { applied: true, logPayload: saved }
      }
      return { applied: false }
    }

    return { rejected: true, reason: `unsupported_entity_type:${entityType}` }
  }
}
