/**
 * Generate local Today candidates from the owner's structured assignments.
 * A style controls what to anticipate. It never grants a capability, starts
 * work, modifies the assignment, or raises an I0–I4 delivery level.
 */
import { computeStateHash } from '../shared/hash.js';

export const LOOKAHEAD_HOURS = Object.freeze({ off: 0, reserved: 24, balanced: 72, assertive: 168, prepare: 168 });
const OPEN = new Set(['active', 'waiting_external', 'waiting_approval', 'waiting_local_bridge', 'stalled']);
const PRIORITY = ['cadence', 'approval', 'bridge', 'blocked', 'review', 'tight', 'overlap', 'deadline', 'plan'];
const HOUR = 3_600_000;

function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(value.slice(0, 10)).toISOString().slice(0, 10) === value.slice(0, 10) ? ms : NaN;
}

function validAssignment(mission) {
  return mission?.assignment?.version === 1 && Number.isFinite(instant(mission.assignment.activatedAt))
    && !mission.assignment.pauseUntil && OPEN.has(mission.status)
    && Array.isArray(mission.steps) && mission.steps.length > 0 && mission.steps.length <= 20
    && mission.steps.every(step => ['pending', 'in_progress', 'done', 'blocked', 'waiting_local_bridge'].includes(step?.status))
    && Number.isInteger(mission.assignment.cadenceMinutes)
    && mission.assignment.cadenceMinutes >= 15 && mission.assignment.cadenceMinutes <= 43200;
}

// Reversible local preparation. No title, instruction, links or free text in
// the draft. The client joins ordinal positions against the matching revision.
export function prepareAssignment(mission) {
  if (!validAssignment(mission)) return null;
  const { steps, assignment } = mission;
  const due = instant(mission.deadlineAt);
  const remaining = [];
  const review = [];
  for (const [index, step] of steps.entries()) {
    if (step.status === 'done') {
      review.push({ index, references: Array.isArray(step.artifactRefs) ? step.artifactRefs.length : 0 });
    } else remaining.push(index);
  }
  const plan = remaining.map((index, i) => {
    const gaps = remaining.length - 1 - i;
    const before = due - gaps * assignment.cadenceMinutes * 60_000;
    return { index, beforeAt: Number.isFinite(before) ? new Date(before).toISOString() : null };
  });
  return { plan, review };
}

function assess(mission, style, nowMs) {
  const { assignment, status, steps, id, botId } = mission;
  if (!id || !botId || !validAssignment(mission) || instant(assignment.activatedAt) > nowMs) return null;
  const deadline = instant(mission.deadlineAt);
  // Expiry belongs to the assignment lifecycle. Avoid predicting from malformed dates.
  if (mission.deadlineAt != null && !(deadline > nowMs)) return null;
  const pending = steps.filter(s => s.status !== 'done');
  const remaining = pending.length;
  const first = pending[0];
  const inFlight = Boolean(assignment.inFlight?.runId);
  const next = instant(mission.nextCheckAt);
  const cadence = assignment.cadenceMinutes;
  const automatic = status === 'active' && remaining > 0 && (inFlight || Number.isFinite(next))
    && (remaining > 1 || !inFlight);
  // Optimistic lower bound, even if each step takes zero time. A manual run
  // or a cadence change can accelerate this, so this is not a predicted ETA.
  const earliest = automatic
    ? (inFlight ? nowMs : Math.max(nowMs, next)) + (remaining - 1) * cadence * 60_000
    : NaN;
  const slack = deadline - earliest;
  let reason;
  if (!remaining) {
    if (status !== 'waiting_external') return null;
    reason = 'review';
  } else if (status === 'waiting_approval') reason = 'approval';
  else if (status === 'waiting_local_bridge' || first.status === 'waiting_local_bridge') reason = 'bridge';
  else if (status === 'stalled' || (status === 'waiting_external' && first.status === 'blocked')) reason = 'blocked';
  else if (slack <= 0) reason = 'cadence';
  else if (style !== 'reserved' && slack < cadence * 60_000 && remaining > 1) reason = 'tight';
  else if (deadline - nowMs <= LOOKAHEAD_HOURS[style] * HOUR) reason = 'deadline';
  else if (style === 'prepare' && remaining > 1 && (inFlight || next - nowMs <= LOOKAHEAD_HOURS.prepare * HOUR)) reason = 'plan';
  else return null;

  return {
    missionId: id, botId, revision: mission.revision, reason, remaining,
    deadlineAt: Number.isFinite(deadline) ? new Date(deadline).toISOString() : null,
    ...(reason === 'cadence' || reason === 'tight' ? {
      cadenceMinutes: cadence,
      earliestLastStepAt: new Date(earliest).toISOString(),
      nextCheckAt: inFlight ? null : new Date(next).toISOString(),
    } : {}),
  };
}

export function assignmentLookahead(missions, { botId, style, now = new Date() }) {
  if (!botId || !Object.hasOwn(LOOKAHEAD_HOURS, style) || !LOOKAHEAD_HOURS[style] || !Number.isFinite(now.getTime())) return [];
  const cards = [];
  const groups = new Map();
  for (const mission of missions) {
    if (mission?.botId !== botId) continue;
    const card = assess(mission, style, now.getTime());
    if (!card) continue;
    if ((style === 'assertive' || style === 'prepare') && card.deadlineAt && card.remaining) {
      // Only group exact coincidences. This reports scheduling pressure,
      // not an assumption that overlapping work is impossible.
      groups.set(card.deadlineAt, (groups.get(card.deadlineAt) ?? 0) + 1);
    }
    cards.push(card);
  }
  for (const card of cards) {
    if (card.reason === 'deadline' && groups.get(card.deadlineAt) > 1) {
      card.reason = 'overlap';
      card.concurrent = groups.get(card.deadlineAt);
    }
    // A routine refresh or revised note must not resurrect a dismissed hint.
    // A new risk, deadline, step count or cadence can merit a new decision.
    card.key = computeStateHash([botId, card.missionId, card.reason, card.deadlineAt,
      card.remaining, card.cadenceMinutes, card.concurrent]);
  }
  return cards.sort(compareSuggestions);
}

export function compareSuggestions(a, b) {
  return PRIORITY.indexOf(a.reason) - PRIORITY.indexOf(b.reason)
    || (a.deadlineAt ?? '~').localeCompare(b.deadlineAt ?? '~') || a.key.localeCompare(b.key);
}
