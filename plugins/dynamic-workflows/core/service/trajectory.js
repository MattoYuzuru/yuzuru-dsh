/**
 * Trajectory reader for Dynamic Workflows (`trajectory(last=None, types=None, tools=None, min_index=None, max_index=None)`).
 *
 * Captures a frozen snapshot of the parent DSH session's events BEFORE the workflow
 * step started, so workflow scripts observe deterministic pre-step history.
 */

import { getOptionalService } from '../shared/cordis-utils.js'

const TYPE_ALIASES = Object.freeze({
  user: 'user/message',
  assistant: 'assistant/message',
  system: 'system/message',
  developer: 'developer/message',
  tool_call: 'tool/call',
  tool_result: 'tool/result',
})

function extractToolName(ev) {
  if (!ev || typeof ev !== 'object') return null
  if (ev.type === 'tool/call') return ev.data?.name ?? ev.name ?? null
  if (ev.type === 'tool/result') {
    return ev.data?.message?.name ?? ev.data?.name ?? ev.name ?? null
  }
  return null
}

function summarizeEvent(ev, index) {
  const type = String(ev?.type ?? 'unknown')
  const seq = Number.isInteger(ev?.seq) ? ev.seq : index
  const toolName = extractToolName(ev)
  const out = {
    index: seq,
    type,
    ...(ev?.timestamp !== undefined ? { timestamp: ev.timestamp } : {}),
    ...(toolName ? { tool: toolName } : {}),
  }
  if (type === 'user/message' || type === 'assistant/message' || type === 'system/message' || type === 'developer/message') {
    out.data = ev.data ?? null
  } else if (type === 'tool/call') {
    out.callId = ev.data?.callId ?? null
    out.arguments = ev.data?.arguments ?? null
  } else if (type === 'tool/result') {
    out.message = ev.data?.message ?? null
    if (ev.data?.error) out.error = ev.data.error
  } else {
    out.data = ev.data ?? null
  }
  return structuredClone(out)
}

export async function capturePreWorkflowTrajectory(ctx, { parent = null, sessionId = null } = {}) {
  let rawEvents = []
  let cutoffSeq = Infinity

  const session = parent?.session
  if (session && Array.isArray(session.events)) {
    rawEvents = [...session.events]
  } else if (sessionId) {
    const sessionQuery = getOptionalService(ctx, 'sessionQuery')
    if (sessionQuery && typeof sessionQuery.readSession === 'function') {
      try {
        const snap = await sessionQuery.readSession(sessionId)
        if (Array.isArray(snap?.events)) rawEvents = snap.events
      } catch {
        // Best-effort read
      }
    }
  }

  // Exclude events from the currently active open step if present
  const agents = getOptionalService(ctx, 'agents')
  if (session && agents && typeof agents.turnBoundaryOf === 'function') {
    try {
      const boundary = agents.turnBoundaryOf(session)
      if (boundary?.openTurnStartSeq !== null
        && boundary?.lastStepBoundary?.kind === 'start'
        && boundary.lastStepBoundary.seq > boundary.openTurnStartSeq) {
        cutoffSeq = boundary.lastStepBoundary.seq
      }
    } catch {
      // Ignore boundary lookup failure
    }
  }

  const filtered = []
  for (let i = 0; i < rawEvents.length; i += 1) {
    const ev = rawEvents[i]
    const seq = Number.isInteger(ev?.seq) ? ev.seq : i
    if (seq >= cutoffSeq) continue
    filtered.push(summarizeEvent(ev, i))
  }
  return filtered
}

export function queryTrajectorySnapshot(snapshot = [], { last = null, types = null, tools = null, minIndex = null, maxIndex = null } = {}) {
  let items = Array.isArray(snapshot) ? snapshot : []

  if (minIndex !== null && minIndex !== undefined && Number.isFinite(Number(minIndex))) {
    const min = Number(minIndex)
    items = items.filter(ev => ev.index >= min)
  }
  if (maxIndex !== null && maxIndex !== undefined && Number.isFinite(Number(maxIndex))) {
    const max = Number(maxIndex)
    items = items.filter(ev => ev.index <= max)
  }

  if (Array.isArray(types) && types.length > 0) {
    const normalizedSet = new Set()
    for (const t of types) {
      const raw = String(t).trim()
      if (!raw) continue
      normalizedSet.add(raw)
      if (TYPE_ALIASES[raw]) normalizedSet.add(TYPE_ALIASES[raw])
    }
    items = items.filter(ev => normalizedSet.has(ev.type))
  }

  if (Array.isArray(tools) && tools.length > 0) {
    const toolSet = new Set(tools.map(t => String(t).trim()).filter(Boolean))
    items = items.filter(ev => ev.tool && toolSet.has(ev.tool))
  }

  if (last !== null && last !== undefined && Number.isInteger(Number(last)) && Number(last) >= 0) {
    const n = Number(last)
    items = n === 0 ? [] : items.slice(-n)
  }

  return items
}
