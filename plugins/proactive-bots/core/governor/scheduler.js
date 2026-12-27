/**
 * Timezone-Aware `AdaptiveScheduler` for `@local/dsh-proactive-bots`.
 *
 * Features:
 *  - Full 5-field Cron parser (`min hour dom month dow`) with IANA Timezone resolution
 *  - Anti-Herd Non-`:00/:30` Minute Anchoring (deterministically hashes botId off peak minutes)
 *  - Cache-Aware `4m45s` (`285_000 ms`) Jitter / Heartbeat Alignment (stays within 5m BP2 TTL!)
 *  - Adaptive `/loop` Slowdown after `4` consecutive `NO_ACTION` ticks (`min(max, cur * 1.5)`)
 *  - Error Backoff Ladder (`1m -> 5m -> 15m -> 60m -> pause + I3 health notice`)
 *  - Misfire Coalescing (`skip` | `run_once_coalesced` | `catch_up_bounded`)
 *  - Inactivity Watchdog detecting stalled runs exceeding `maxWallClockMs`
 */

import { sha256Hex } from '../shared/hash.js';
import { ValidationError } from '../shared/errors.js';

export const CACHE_AWARE_INTERVAL_MS = 285_000; // 4m 45s (safely inside 5m BP2 KV-cache TTL)
export const ERROR_BACKOFF_LADDER_MS = Object.freeze([
  60_000,    // 1m
  300_000,   // 5m
  900_000,   // 15m
  3_600_000, // 60m
]);

function parseStrictInt(raw, field) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) {
    throw new ValidationError(`Invalid cron numeric token "${raw}" in "${field}"`);
  }
  return Number.parseInt(s, 10);
}

function parseCronField(field, min, max, { mapSevenToZero = false } = {}) {
  const values = new Set();
  const trimmed = String(field ?? '').trim();
  if (!trimmed) {
    throw new ValidationError(`Empty cron field`);
  }
  const parts = trimmed.split(',');
  for (const part of parts) {
    if (!part) throw new ValidationError(`Invalid empty list entry in cron field "${field}"`);
    const pieces = part.split('/');
    if (pieces.length > 2) {
      throw new ValidationError(`Invalid cron step syntax "${part}" in "${field}"`);
    }
    const [rangePart, stepStr] = pieces;
    const step = stepStr !== undefined ? parseStrictInt(stepStr, field) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new ValidationError(`Invalid cron step in "${field}"`);
    }
    let start;
    let end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2) {
        throw new ValidationError(`Invalid cron range "${rangePart}" in "${field}"`);
      }
      const a = parseStrictInt(bounds[0], field);
      const b = parseStrictInt(bounds[1], field);
      if (a < min || b > max || a > b) {
        throw new ValidationError(`Invalid cron range "${rangePart}" in "${field}"`);
      }
      start = a;
      end = b;
    } else {
      const v = parseStrictInt(rangePart, field);
      if (v < min || v > max) {
        throw new ValidationError(`Invalid cron value "${rangePart}" in "${field}"`);
      }
      start = v;
      end = v;
    }
    for (let v = start; v <= end; v += step) {
      values.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }
  return values;
}

export function validateCronAndTimezone(expression, timezone = 'UTC') {
  const parsed = parseCronExpression(expression);
  const tz = String(timezone ?? '').trim();
  if (!tz) {
    throw new ValidationError('Cron timezone must be a non-empty IANA timezone string');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new ValidationError(`Invalid IANA timezone: ${JSON.stringify(tz)}`);
  }
  return {
    expression: String(expression).trim().split(/\s+/).join(' '),
    timezone: tz,
    parsed,
  };
}

export function parseCronExpression(expression) {
  const fields = String(expression ?? '').trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new ValidationError(`Cron expression must have 5 fields, got: "${expression}"`);
  }
  return {
    minutes: parseCronField(fields[0], 0, 59),
    hours: parseCronField(fields[1], 0, 23),
    daysOfMonth: parseCronField(fields[2], 1, 31),
    months: parseCronField(fields[3], 1, 12),
    daysOfWeek: parseCronField(fields[4], 0, 7, { mapSevenToZero: true }),
    domWildcard: fields[2] === '*',
    dowWildcard: fields[4] === '*',
  };
}

function getZonedDateParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(date);
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    dow: dowMap[map.weekday] ?? 0,
    hour: Number(map.hour) % 24,
    minute: Number(map.minute) % 60,
  };
}

/**
 * Compute next firing timestamp strictly after `afterDate` for a 5-field cron in `timezone`.
 */
export function computeNextCronFire(expression, timezone = 'UTC', afterDate = new Date()) {
  const parsed = parseCronExpression(expression);
  // Start at the next whole minute
  let cursorMs = Math.floor(afterDate.getTime() / 60_000) * 60_000 + 60_000;
  // Cap scan at 366 days (~527,040 minutes, fast-forwarding non-matching days/hours)
  const maxCursorMs = cursorMs + 366 * 86_400_000;

  while (cursorMs <= maxCursorMs) {
    const d = new Date(cursorMs);
    const p = getZonedDateParts(d, timezone);

    if (!parsed.months.has(p.month)) {
      cursorMs += 86_400_000;
      continue;
    }

    const domMatch = parsed.daysOfMonth.has(p.day);
    const dowMatch = parsed.daysOfWeek.has(p.dow);
    const dayMatches = (parsed.domWildcard && parsed.dowWildcard)
      ? true
      : (parsed.domWildcard ? dowMatch : (parsed.dowWildcard ? domMatch : (domMatch || dowMatch)));

    if (!dayMatches) {
      cursorMs += 60 * 60_000; // advance by hour to cleanly cross TZ day boundaries
      continue;
    }

    if (!parsed.hours.has(p.hour)) {
      cursorMs += (60 - p.minute) * 60_000;
      continue;
    }

    if (parsed.minutes.has(p.minute)) {
      return new Date(cursorMs);
    }

    cursorMs += 60_000;
  }

  throw new ValidationError(`No next cron fire found within 366 days for "${expression}" (${timezone})`);
}

/**
 * Anti-Herd Minute Anchoring: shifts exact `:00` or `:30` minute cron fields to a deterministic
 * hash-anchored off-peak minute (`1..28` or `31..58`) keyed by `botId`.
 */
export function anchorAntiHerdCron(botId, expression) {
  const fields = String(expression ?? '').trim().split(/\s+/);
  if (fields.length !== 5) return expression;
  const minField = fields[0];
  if (minField !== '0' && minField !== '00' && minField !== '30') {
    return fields.join(' ');
  }
  const digest = sha256Hex(`${botId}:${expression}`);
  const bucket = Number.parseInt(digest.slice(0, 4), 16) % 28; // 0..27
  const anchoredMinute = minField === '30' ? 31 + bucket : 1 + bucket; // 31..58 or 1..28
  fields[0] = String(anchoredMinute);
  return fields.join(' ');
}

/**
 * Compute deterministic cache-aware jitter keeping periodic loops inside the `4m45s` (`285s`)
 * BP2 KV-cache window when `cacheWarm === true`.
 */
export function computeCacheAwareIntervalMs(baseMs, { seed = 'bot', maxJitterMs = 15_000, cacheWarm = false } = {}) {
  const hashNum = Number.parseInt(sha256Hex(String(seed)).slice(0, 6), 16);
  const jitter = maxJitterMs > 0 ? (hashNum % maxJitterMs) : 0;
  if (cacheWarm) {
    // Stay strictly <= 4m45s (285,000 ms) so 5m prompt cache breakpoint remains warm!
    return Math.max(60_000, Math.min(CACHE_AWARE_INTERVAL_MS, CACHE_AWARE_INTERVAL_MS - jitter));
  }
  return Math.max(5_000, baseMs + jitter);
}

/**
 * Adaptive `/loop` heartbeat interval calculator:
 *  - After `adaptiveSlowdownAfterNoAction` (default 4) consecutive `NO_ACTION` ticks,
 *    multiplies interval by `1.5` up to `maxIntervalMs`.
 *  - Resets immediately back to `baseIntervalMs` whenever a real signal fires!
 */
export function computeAdaptiveInterval(trigger, hadSignal) {
  if (!trigger || trigger.kind !== 'heartbeat' || !trigger.heartbeat) {
    return trigger?.interval?.everyMs ?? trigger?.conditionPoll?.everyMs ?? undefined;
  }
  const hb = trigger.heartbeat;
  const base = hb.baseIntervalMs ?? 900_000;
  const max = hb.maxIntervalMs ?? 7_200_000;
  const threshold = hb.adaptiveSlowdownAfterNoAction ?? 4;
  const current = trigger.runtimeState?.currentIntervalMs ?? base;

  if (hadSignal) {
    return base;
  }
  const nextNoAction = (trigger.runtimeState?.consecutiveNoAction ?? 0) + 1;
  if (nextNoAction >= threshold) {
    return Math.min(max, Math.round(current * 1.5));
  }
  return current;
}

/**
 * Compute next error backoff step (`1m -> 5m -> 15m -> 60m -> pause + I3 alert`).
 */
export function computeErrorBackoff(consecutiveErrors, now = new Date()) {
  const errs = Math.max(1, Math.floor(consecutiveErrors));
  if (errs > ERROR_BACKOFF_LADDER_MS.length) {
    return {
      shouldPause: true,
      emitHealthAlertLevel: 'I3',
      delayMs: null,
      backoffUntil: null,
    };
  }
  const delayMs = ERROR_BACKOFF_LADDER_MS[errs - 1];
  return {
    shouldPause: false,
    emitHealthAlertLevel: null,
    delayMs,
    backoffUntil: new Date(now.getTime() + delayMs).toISOString(),
  };
}

/**
 * Resolve missed trigger executions after sleep/downtime according to `misfirePolicy`.
 */
export function resolveMisfires(trigger, { scheduledFireAt, now = new Date(), maxCatchUp = 3 } = {}) {
  const scheduledMs = typeof scheduledFireAt === 'string' ? Date.parse(scheduledFireAt) : scheduledFireAt.getTime();
  const nowMs = now.getTime();
  if (scheduledMs > nowMs) return { fireCount: 0, policy: trigger.misfirePolicy };

  const policy = trigger.misfirePolicy ?? 'run_once_coalesced';
  if (policy === 'skip') {
    return { fireCount: 0, policy };
  }
  if (policy === 'run_once_coalesced') {
    return { fireCount: 1, policy };
  }
  // catch_up_bounded
  const stepMs = trigger.interval?.everyMs ?? trigger.heartbeat?.baseIntervalMs ?? 3_600_000;
  const missed = Math.max(1, Math.floor((nowMs - scheduledMs) / Math.max(60_000, stepMs)) + 1);
  return { fireCount: Math.min(maxCatchUp, missed), policy };
}

export class AdaptiveScheduler {
  constructor({ clock = () => new Date() } = {}) {
    this.clock = clock;
    this._activeRuns = new Map(); // runId -> { botId, startedAtMs, maxWallClockMs, onTimeout }
  }

  computeNextFire(trigger, { now = this.clock(), applyAntiHerd = true, cacheWarm = false } = {}) {
    if (!trigger || trigger.enabled === false) return null;
    if (trigger.kind === 'cron' && trigger.cron) {
      const expr = applyAntiHerd && !trigger.cron.exactTime
        ? anchorAntiHerdCron(trigger.botId, trigger.cron.expression)
        : trigger.cron.expression;
      return computeNextCronFire(expr, trigger.cron.timezone || 'UTC', now).toISOString();
    }
    if (trigger.kind === 'interval' && trigger.interval) {
      const ms = computeCacheAwareIntervalMs(trigger.interval.everyMs, {
        seed: `${trigger.botId}:${trigger.id}`,
        maxJitterMs: trigger.interval.jitterMs ?? 0,
        cacheWarm,
      });
      return new Date(now.getTime() + ms).toISOString();
    }
    if (trigger.kind === 'heartbeat' && trigger.heartbeat) {
      const base = trigger.runtimeState?.currentIntervalMs ?? trigger.heartbeat.baseIntervalMs;
      const ms = computeCacheAwareIntervalMs(base, {
        seed: `${trigger.botId}:${trigger.id}`,
        maxJitterMs: 15_000,
        cacheWarm,
      });
      return new Date(now.getTime() + ms).toISOString();
    }
    if (trigger.kind === 'one_shot' && trigger.oneShot) {
      return Date.parse(trigger.oneShot.fireAt) > now.getTime() ? trigger.oneShot.fireAt : null;
    }
    if (trigger.kind === 'condition_poll' && trigger.conditionPoll) {
      return new Date(now.getTime() + trigger.conditionPoll.everyMs).toISOString();
    }
    return null;
  }

  recordTickOutcome(trigger, { outcome, now = this.clock() }) {
    const next = structuredClone(trigger);
    next.runtimeState.lastFiredAt = now.toISOString();
    next.runtimeState.lastOutcome = outcome;

    if (outcome === 'no_action') {
      const nextInterval = computeAdaptiveInterval(next, false);
      next.runtimeState.consecutiveNoAction = (next.runtimeState.consecutiveNoAction ?? 0) + 1;
      next.runtimeState.consecutiveErrors = 0;
      next.runtimeState.backoffUntil = null;
      if (nextInterval) next.runtimeState.currentIntervalMs = nextInterval;
    } else if (outcome === 'acted' || outcome === 'delivered') {
      next.runtimeState.consecutiveNoAction = 0;
      next.runtimeState.consecutiveErrors = 0;
      next.runtimeState.backoffUntil = null;
      if (next.kind === 'heartbeat' && next.heartbeat) {
        next.runtimeState.currentIntervalMs = next.heartbeat.baseIntervalMs;
      }
      if (next.kind === 'one_shot' && next.oneShot?.autoDisableAfterFire !== false) {
        next.enabled = false;
      }
    } else if (outcome === 'error') {
      next.runtimeState.consecutiveErrors = (next.runtimeState.consecutiveErrors ?? 0) + 1;
      const backoff = computeErrorBackoff(next.runtimeState.consecutiveErrors, now);
      next.runtimeState.backoffUntil = backoff.backoffUntil;
      if (backoff.shouldPause) {
        next.enabled = false;
      }
    }

    next.runtimeState.nextFireAt = this.computeNextFire(next, { now });
    return next;
  }

  /**
   * Register an active run with the Inactivity Watchdog.
   */
  trackRun(runId, { botId, maxWallClockMs = 180_000, onTimeout = null, startedAtMs = this.clock().getTime() }) {
    this._activeRuns.set(runId, { botId, startedAtMs, maxWallClockMs, onTimeout });
    return () => {
      this._activeRuns.delete(runId);
    };
  }

  /**
   * Sweep active runs and flag any exceeding `maxWallClockMs`.
   */
  sweepInactivityWatchdog(now = this.clock()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    const timedOut = [];
    for (const [runId, entry] of [...this._activeRuns.entries()]) {
      if (nowMs - entry.startedAtMs >= entry.maxWallClockMs) {
        timedOut.push({ runId, botId: entry.botId, elapsedMs: nowMs - entry.startedAtMs });
        this._activeRuns.delete(runId);
        try { entry.onTimeout?.(runId); } catch {}
      }
    }
    return timedOut;
  }
}
