import { readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { normalizeProviderQuotaLimits } from '../domain/schemas.js';

const MAX_SAFE_TIMER_MS = 2_147_483_000;

export async function writeFileAtomic(targetPath, text) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await writeFile(tmpPath, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export function createDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function formatPermissionsSummary(intakeContract) {
  const perms = intakeContract?.permissions;
  if (!perms || typeof perms !== 'object') return '';
  const granted = [];
  const denied = [];
  for (const [k, v] of Object.entries(perms)) {
    if (v === true) granted.push(k);
    else if (v === false) denied.push(k);
  }
  const parts = [];
  if (granted.length > 0) parts.push(`Allowed: ${granted.join(', ')}`);
  if (denied.length > 0) parts.push(`Forbidden: ${denied.join(', ')}`);
  return parts.join(' | ');
}

export function appendLearning(node, rawText, {
  maxEntries = 12,
  maxTotalChars = 8000,
  maxItemChars = 1200,
  normalizeRoundPrefix = false,
} = {}) {
  const text = String(rawText ?? '').trim().slice(0, maxItemChars);
  if (!text) return;
  if (!Array.isArray(node.learnings)) node.learnings = [];
  const keyOf = (s) => {
    let base = String(s ?? '').replace(/\s+\(×\d+\)$/, '');
    if (normalizeRoundPrefix) {
      base = base.replace(/^Round\s+\d+\s*(?:\([^)]*\))?:\s*/i, '').trim().toLowerCase();
    }
    return base;
  };
  const targetKey = keyOf(text);
  const idx = node.learnings.findIndex(existing => keyOf(existing) === targetKey);
  if (idx >= 0) {
    const match = /\(×(\d+)\)$/.exec(node.learnings[idx]);
    const nextCount = match ? Number(match[1]) + 1 : 2;
    node.learnings[idx] = `${text} (×${nextCount})`;
  } else {
    node.learnings.push(text);
  }
  while (node.learnings.length > maxEntries) node.learnings.shift();
  let total = node.learnings.reduce((sum, item) => sum + String(item).length, 0);
  while (total > maxTotalChars && node.learnings.length > 1) {
    total -= String(node.learnings.shift()).length;
  }
}

export function appendDedupLearning(node, rawText) {
  return appendLearning(node, rawText, {
    maxEntries: 8,
    maxTotalChars: 4096,
    maxItemChars: 600,
    normalizeRoundPrefix: true,
  });
}

export function pushNodeHint(map, nodeId, rawHint) {
  const text = String(rawHint ?? '').trim().slice(0, 2000);
  if (!text) return '';
  const list = map.get(nodeId) ?? [];
  list.push(text);
  while (list.length > 12) list.shift();
  map.set(nodeId, list);
  return text;
}

export function normalizeQuotaLimitsSafe(raw) {
  return typeof normalizeProviderQuotaLimits === 'function'
    ? normalizeProviderQuotaLimits(raw)
    : (raw && typeof raw === 'object' && !Array.isArray(raw) ? structuredClone(raw) : {});
}

export function isRouteQuotaExceeded(costTracker, route, budgetStatus) {
  if (!route?.provider) return false;
  if (typeof costTracker?.getQuotaForRoute === 'function') {
    const rq = costTracker.getQuotaForRoute(route.provider, route.model ?? null);
    if (rq) return rq.status === 'exceeded';
  }
  const exceeded = Array.isArray(budgetStatus?.exceededProviders) ? budgetStatus.exceededProviders : [];
  return exceeded.includes(route.provider);
}

/**
 * Phase-safety validation matrix for live & paused route editing on Worker and Critic/Reviewer slots.
 * Allows editing `criticRoute` live while a node is running whenever review (`phase === 'critic'`)
 * has not started yet, and allows editing any not-yet-started (`pending`) node freely.
 */
export function canMutateNodeRoute(node, target = 'worker', applyMode = 'in-place', { runStatus = null } = {}) {
  if (!node || typeof node !== 'object') {
    return { allowed: false, code: 'UNKNOWN_NODE', reason: 'Node not found' };
  }
  const safeTarget = target === 'critic' ? 'critic' : 'worker';
  const safeMode = ['in-place', 'next-round', 'respawn', 'retry-critic'].includes(applyMode) ? applyMode : 'in-place';

  const isRunActive = !runStatus || ['planning', 'awaiting-approval', 'running', 'paused'].includes(runStatus);
  if (node.status === 'completed' && isRunActive) {
    return {
      allowed: false,
      code: 'NODE_COMPLETED',
      reason: `Stage "${node.title || node.id}" is already completed; use rerun/restart to run with a different model`,
    };
  }
  if (safeTarget === 'critic' && !node.ralph?.enabled) {
    return {
      allowed: false,
      code: 'NO_CRITIC_STAGE',
      reason: `Stage "${node.title || node.id}" does not have an enabled blind critic review stage`,
    };
  }

  if (node.status !== 'running' && node.status !== 'waiting-user') {
    return { allowed: true, effect: 'immediate' };
  }

  const phase = node.currentPhase?.phase ?? 'worker';
  if (safeTarget === 'critic') {
    if (phase !== 'critic') {
      return { allowed: true, effect: 'in-place-before-critic' };
    }
    if (safeMode === 'retry-critic') {
      return { allowed: true, effect: 'retry-critic' };
    }
    if (safeMode === 'next-round') {
      return { allowed: true, effect: 'next-round' };
    }
    return {
      allowed: false,
      code: 'CRITIC_ACTIVE',
      reason: `Critic review is currently running on "${node.title || node.id}" — choose applyMode="retry-critic" (cancels only critic, preserves worker work) or applyMode="next-round"`,
    };
  }

  if (safeMode === 'respawn') {
    return { allowed: true, effect: 'respawn' };
  }
  if (safeMode === 'next-round') {
    return { allowed: true, effect: 'next-round' };
  }
  return {
    allowed: false,
    code: 'WORKER_ACTIVE',
    reason: `Worker is currently running on "${node.title || node.id}" — choose applyMode="next-round" or applyMode="respawn" (or pause/swap critic instead)`,
  };
}

/**
 * Close any orphaned `'running'` nodes, attempts, or timeline spans on a run
 * when execution aborts, stops, times out, or restarts.
 */
export function normalizeOrphanedRunningState(run, fallbackStatus = 'cancelled', now = Date.now()) {
  if (!run || typeof run !== 'object') return;
  for (const node of run.graph?.nodes ?? []) {
    if (node.status === 'running' || node.status === 'waiting-user') {
      node.status = fallbackStatus;
    }
    node.currentPhase = null;
    for (const att of node.attempts ?? []) {
      if (att && att.status === 'running') {
        att.status = fallbackStatus;
        att.endedAt = att.endedAt ?? now;
      }
    }
  }
  for (const span of run.timeline ?? []) {
    if (span && (span.status === 'running' || span.status === 'waiting-user' || span.endedAt === null || span.endedAt === undefined)) {
      span.status = (span.status === 'running' || span.status === 'waiting-user') ? fallbackStatus : (span.status || fallbackStatus);
      span.endedAt = span.endedAt ?? now;
    }
  }
  for (const edge of run.graph?.edges ?? []) {
    if (edge) edge.active = false;
  }
}

/**
 * Pausable active-execution wall-time timer.
 * Starts ONLY after human plan approval, pauses automatically during manual `pause()`
 * and HITL `ask_user` waits, and treats `limitMs <= 0` as unlimited.
 */
export class PausableExecutionTimer {
  constructor(limitMs) {
    this.limitMs = Number.isFinite(Number(limitMs)) && Number(limitMs) > 0 ? Number(limitMs) : 0;
    this.controller = new AbortController();
    this.activeElapsedMs = 0;
    this.runningSince = null;
    this.pauseDepth = 0;
    this.started = false;
    this.disposed = false;
    this._timer = null;
  }

  get signal() {
    return this.controller.signal;
  }

  get aborted() {
    return this.controller.signal.aborted;
  }

  start() {
    if (this.disposed || this.started) return;
    this.started = true;
    if (this.pauseDepth === 0) {
      this._arm();
    }
  }

  pause() {
    if (this.disposed) return;
    this.pauseDepth++;
    if (this.pauseDepth === 1 && this.runningSince !== null) {
      this.activeElapsedMs += Math.max(0, Date.now() - this.runningSince);
      this.runningSince = null;
      this._clearTimer();
    }
  }

  resume() {
    if (this.disposed || this.pauseDepth === 0) return;
    this.pauseDepth--;
    if (this.pauseDepth === 0 && this.started && !this.aborted) {
      this._arm();
    }
  }

  _clearTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _arm() {
    this._clearTimer();
    if (this.limitMs <= 0 || this.disposed || this.aborted) return;
    const remaining = this.limitMs - this.activeElapsedMs;
    if (remaining <= 0) {
      this.controller.abort(new Error(`Run active execution deadline exceeded (${this.limitMs}ms)`));
      return;
    }
    this.runningSince = Date.now();
    const delay = Math.min(remaining, MAX_SAFE_TIMER_MS);
    this._timer = setTimeout(() => {
      this._timer = null;
      if (this.disposed || this.pauseDepth > 0 || this.aborted) return;
      if (this.runningSince !== null) {
        this.activeElapsedMs += Math.max(0, Date.now() - this.runningSince);
        this.runningSince = null;
      }
      if (this.activeElapsedMs >= this.limitMs) {
        this.controller.abort(new Error(`Run active execution deadline exceeded (${this.limitMs}ms)`));
      } else {
        this._arm();
      }
    }, delay);
    this._timer.unref?.();
  }

  dispose() {
    this.disposed = true;
    this._clearTimer();
    this.runningSince = null;
  }
}

export async function listArtifactRelPathsSafe(baseDir, maxFiles = 80) {
  if (!baseDir) return [];
  const out = [];
  async function walk(dir) {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile()) {
        out.push(relative(baseDir, full));
      }
    }
  }
  await walk(baseDir);
  return out;
}

export function hydrateTrackerFallback(tracker, initialTelemetry) {
  if (!tracker || !initialTelemetry || typeof initialTelemetry !== 'object') return;
  if (tracker.totalUsd > 0 || (tracker.buckets?.totalTokens ?? 0) > 0) return;
  if (Number.isFinite(initialTelemetry.totalUsd) && initialTelemetry.totalUsd > 0) {
    tracker.totalUsd = initialTelemetry.totalUsd;
  }
  if (initialTelemetry.costIncomplete) {
    tracker.costIncomplete = true;
  }
  if (initialTelemetry.buckets && typeof initialTelemetry.buckets === 'object' && tracker.buckets) {
    for (const key of ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']) {
      const val = Number(initialTelemetry.buckets[key] ?? 0);
      if (Number.isSafeInteger(val) && val > 0) tracker.buckets[key] = val;
    }
  }
  if (initialTelemetry.byRole && typeof initialTelemetry.byRole === 'object') {
    tracker.byRole = structuredClone(initialTelemetry.byRole);
  }
  if (initialTelemetry.byRoute && typeof initialTelemetry.byRoute === 'object') {
    tracker.byRoute = structuredClone(initialTelemetry.byRoute);
  }
  if (initialTelemetry.byNode && typeof initialTelemetry.byNode === 'object') {
    tracker.byNode = structuredClone(initialTelemetry.byNode);
  }
}
