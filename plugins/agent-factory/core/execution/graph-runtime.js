import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { ValidationError } from '../domain/errors.js';
import { redactSecrets, redactSecretsDeep } from '../domain/redaction.js';
import { ensureSafeRunSubdir } from '../workspace/artifact-browser.js';
import { ensureSafeFactoryPath } from '../workspace/safe-paths.js';
import { findReadyNodes, isGraphTerminal, validateAndNormalizeGraph } from '../domain/graph-validator.js';
import { LIMIT_MODES, normalizeModelRoute, normalizeProviderQuotaLimits, sanitizeId } from '../domain/schemas.js';
import { runGit } from '../workspace/snapshot.js';
import { safeSlug, WorktreeManager } from '../workspace/worktree-manager.js';
import { estimateRunProgressAndEta, readChildSessionMetrics, RunCostTracker } from './cost-tracker.js';
import {
  FailoverManager,
  isFailoverEligibleFailure,
  MAX_HOT_FAILOVERS_PER_NODE,
  routeKeyOf,
} from './failover-manager.js';
import { capturePartialOutput } from './node-executor.js';
import { executeNodeWithRalph } from './ralph-controller.js';
import { executeIntegratorNode } from './integrator-protocol.js';

const MAX_INTERVENTIONS_PER_NODE = 5;
const QUOTA_REFRESH_THROTTLE_MS = 15_000;
const QUOTA_REFRESH_TIMEOUT_MS = 2_000;
const LIVE_HEARTBEAT_INTERVAL_MS = 10_000;
const DEBOUNCED_PERSIST_MS = 1_500;
const MAX_SAFE_TIMER_MS = 2_147_483_000;

async function writeFileAtomic(targetPath, text) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await writeFile(tmpPath, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

function formatPermissionsSummary(intakeContract) {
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

  // Pending, awaiting-approval, paused, blocked, failed, partial, cancelled, skipped -> always editable in-place
  if (node.status !== 'running' && node.status !== 'waiting-user') {
    return { allowed: true, effect: 'immediate' };
  }

  const phase = node.currentPhase?.phase ?? 'worker';
  if (safeTarget === 'critic') {
    // Critic has NOT started yet (`phase === 'worker' | 'checks'` or idle) -> live in-place swap with zero disruption!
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

  // target === 'worker' on an actively running / waiting-user node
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
class PausableExecutionTimer {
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

async function listArtifactRelPathsSafe(baseDir, maxFiles = 80) {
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

function hydrateTrackerFallback(tracker, initialTelemetry) {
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

function createDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function appendLearning(node, rawText) {
  const text = String(rawText ?? '').trim().slice(0, 1200);
  if (!text) return;
  if (!Array.isArray(node.learnings)) node.learnings = [];
  const baseOf = s => s.replace(/\s+\(×\d+\)$/, '');
  const idx = node.learnings.findIndex(existing => baseOf(existing) === text);
  if (idx >= 0) {
    const match = /\(×(\d+)\)$/.exec(node.learnings[idx]);
    const nextCount = match ? Number(match[1]) + 1 : 2;
    node.learnings[idx] = `${text} (×${nextCount})`;
  } else {
    node.learnings.push(text);
  }
  while (node.learnings.length > 12) node.learnings.shift();
  let total = node.learnings.reduce((sum, item) => sum + String(item).length, 0);
  while (total > 8000 && node.learnings.length > 1) {
    total -= String(node.learnings.shift()).length;
  }
}

function pushNodeHint(map, nodeId, rawHint) {
  const text = String(rawHint ?? '').trim().slice(0, 2000);
  if (!text) return '';
  const list = map.get(nodeId) ?? [];
  list.push(text);
  while (list.length > 12) list.shift();
  map.set(nodeId, list);
  return text;
}

function normalizeQuotaLimitsSafe(raw) {
  return typeof normalizeProviderQuotaLimits === 'function'
    ? normalizeProviderQuotaLimits(raw)
    : (raw && typeof raw === 'object' && !Array.isArray(raw) ? structuredClone(raw) : {});
}

function isRouteQuotaExceeded(costTracker, route, budgetStatus) {
  if (!route?.provider) return false;
  if (typeof costTracker?.getQuotaForRoute === 'function') {
    const rq = costTracker.getQuotaForRoute(route.provider, route.model ?? null);
    if (rq) return rq.status === 'exceeded';
  }
  const exceeded = Array.isArray(budgetStatus?.exceededProviders) ? budgetStatus.exceededProviders : [];
  return exceeded.includes(route.provider);
}

/**
 * Deterministic Macro-DAG + Micro-Ralph Factory Execution Controller.
 *
 * Drives one `FactoryRun` through:
 *   planning -> [awaiting-approval (Review & Edit)] -> running [paused / hitl] -> completed | partial | blocked | failed | cancelled
 *
 * Emits fine-grained SSE events for the live animated SVG graph, time-travel inspector,
 * cost dashboard, bottleneck detector, and waterfall timeline.
 */
export class GraphRunController {
  constructor({
    run,
    workspaceRoot,
    isGitRepo,
    catalog,
    catalogService,
    orchestrator,
    executor,
    failoverManager = null,
    narratorService = null,
    flowObserver = null,
    ctx = null,
    parent = null,
    resolveParent = null,
    limitMode = null,
    providerQuotaLimits = null,
    initialQuotaOverview = null,
    initialCostTracker = null,
    initialTelemetry = null,
    settings,
    onPersist,
    onEvent,
    allowUnsandboxedShell = false,
  }) {
    this.run = run;
    // Unknown/corrupted approval modes fail closed to the review gate.
    this.run.approvalMode = run.approvalMode === 'auto' ? 'auto' : 'review';
    this.workspaceRoot = workspaceRoot;
    this.isGitRepo = isGitRepo;
    this.catalog = catalog;
    this.catalogService = catalogService;
    this.orchestrator = orchestrator;
    this.executor = executor;
    this.failoverManager = failoverManager ?? new FailoverManager();
    this.narratorService = narratorService;
    this.flowObserver = flowObserver;
    this.ctx = ctx;
    this.parent = parent;
    this.resolveParent = typeof resolveParent === 'function' ? resolveParent : null;
    this.settings = settings;
    this.allowUnsandboxedShell = allowUnsandboxedShell === true;
    this.onPersist = onPersist;
    this.onEvent = onEvent;

    this.activeChildSessions = new Map(); // childId -> { nodeId, role, route, startedAt }
    this._heartbeatTimer = null;
    this._persistTimer = null;
    this._persistChain = Promise.resolve();
    this._learningsChain = Promise.resolve();
    this._lastTelemetrySig = '';

    this._onChildStarted = (childId, label, meta = null) => {
      if (childId && meta?.nodeId) {
        this.activeChildSessions.set(childId, {
          nodeId: meta.nodeId,
          role: meta.role || 'custom',
          route: meta.route ? { ...meta.route } : {},
          startedAt: Date.now(),
        });
      }
      this.narratorService?.renameChildSession?.(childId, label, this.settings);
    };

    // Bound executor forwards `resolveParent` and `onChildStarted` automatically even through wrappers like executeIntegratorNode
    this.boundExecutor = this.executor
      ? {
          invoke: (spec) => this.executor.invoke({
            ...spec,
            ...(this.resolveParent ? { resolveParent: spec.resolveParent ?? this.resolveParent } : {}),
            onChildStarted: spec.onChildStarted ?? this._onChildStarted,
          }),
        }
      : this.executor;

    this.abortController = new AbortController();
    this.narrationAbortController = new AbortController();
    this.nodeAbortControllers = new Map(); // nodeId -> AbortController
    this.activeNodeAborts = this.nodeAbortControllers;
    this.activeCriticAborts = new Map(); // nodeId -> AbortController (for critic-only live swaps!)
    this.nodeHints = new Map(); // nodeId -> string[]
    this.nodeAttemptedDigests = new Map(); // nodeId -> Set<string>
    this.nodeAttemptedRoutes = new Map(); // nodeId -> Set<string> ("provider/model")
    this.nodePreservedSnapshots = new Map(); // nodeId -> WorkArtifactSnapshot (for Retry Critic Only!)
    this.nodeResumeCriticOnly = new Set(); // nodeIds queued to skip Stage A worker and run Stage D Critic only
    this.nodeInterventionsCount = new Map(); // nodeId -> number
    this.nodeFailoverCount = new Map(); // nodeId -> number
    this.nodeFailoverBriefs = new Map(); // nodeId -> string
    this.nodeFailoverContinuations = new Set(); // nodeIds hot-swapped mid-task
    this.manualRespawnQueue = new Set(); // nodeIds requested by user for immediate fresh respawn
    this.coupledKillQueue = new Set(); // nodeIds aborted by orchestrator coupled kill
    this.edgeTimers = new Set();

    // Hydrate persisted per-node interventionsUsed & attemptedDigests on resume/retry
    for (const n of run?.graph?.nodes ?? []) {
      if (Number.isSafeInteger(n.interventionsUsed) && n.interventionsUsed > 0) {
        this.nodeInterventionsCount.set(n.id, n.interventionsUsed);
      }
      if (Array.isArray(n.attemptedDigests) && n.attemptedDigests.length > 0) {
        this.nodeAttemptedDigests.set(n.id, new Set(n.attemptedDigests));
      }
    }
    this.observedLayers = new Set();
    this.observerCheckpointsInFlight = new Set();
    this.backgroundTasks = new Set();
    this._executionTimer = null;

    this.approvalGate = null;
    this.preApproved = Boolean(run.approvedAt);
    this.pauseGate = null;
    this.schedulerWake = null;
    this.hitlGates = new Map(); // nodeId -> { deferred, question }

    this.worktreeManager = null;
    this.runDir = null;
    this.artifactsDir = null;

    this._lastQuotaRefreshAt = 0;
    this._quotaRefreshInFlight = null;

    const resolvedLimitMode = limitMode ?? run.limitMode ?? settings?.defaultLimitMode ?? 'none';
    const resolvedBudgetUsd = run.budgetUsd !== null && run.budgetUsd !== undefined
      ? run.budgetUsd
      : settings?.defaultBudgetUsd;
    const resolvedMaxTokens = run.maxTokens !== null && run.maxTokens !== undefined
      ? run.maxTokens
      : settings?.defaultMaxTokens;
    const resolvedQuotaLimits = normalizeQuotaLimitsSafe(
      providerQuotaLimits ?? run.providerQuotaLimits ?? settings?.providerQuotaLimits,
    );
    const quotaOverview = initialQuotaOverview
      ?? this.catalogService?.getQuotaService?.()?.getOverview?.()
      ?? null;

    this.run.limitMode = resolvedLimitMode;
    this.run.providerQuotaLimits = resolvedQuotaLimits;

    if (initialCostTracker) {
      this.costTracker = initialCostTracker;
      if (typeof this.costTracker.updateLimits === 'function') {
        this.costTracker.updateLimits({
          limitMode: resolvedLimitMode,
          budgetUsd: resolvedBudgetUsd,
          maxTokens: resolvedMaxTokens,
          providerQuotaLimits: resolvedQuotaLimits,
        });
      }
      if (quotaOverview && typeof this.costTracker.updateQuotaSnapshot === 'function') {
        this.costTracker.updateQuotaSnapshot(quotaOverview);
      }
    } else {
      const seedTelemetry = initialTelemetry ?? run.telemetry ?? null;
      this.costTracker = new RunCostTracker({
        limitMode: resolvedLimitMode,
        budgetUsd: resolvedBudgetUsd,
        maxTokens: resolvedMaxTokens,
        providerQuotaLimits: resolvedQuotaLimits,
        initialQuotaOverview: quotaOverview,
        initialTelemetry: seedTelemetry,
      });
      hydrateTrackerFallback(this.costTracker, seedTelemetry);
    }
  }

  emit(type, payload = {}) {
    const now = Date.now();
    if (type === 'run:updated') {
      this.updateProgressSnapshot(now);
    }
    const event = {
      runId: this.run.id,
      sessionId: this.run.sessionId,
      at: now,
      ...payload,
    };
    this.run.updatedAt = event.at;
    this.onEvent?.(type, event);
  }

  updateProgressSnapshot(now = Date.now()) {
    if (typeof estimateRunProgressAndEta === 'function') {
      try {
        this.run.progress = estimateRunProgressAndEta(this.run, now);
        return this.run.progress;
      } catch {
        // fallback below
      }
    }
    const nodes = (this.run.graph?.nodes ?? []).filter(n => n.role !== 'orchestrator');
    const completed = nodes.filter(n => n.status === 'completed').length;
    const running = nodes.filter(n => n.status === 'running').length;
    const total = nodes.length;
    const rawPct = total > 0
      ? Math.round(((completed + running * 0.35) / total) * 100)
      : (this.run.status === 'completed' ? 100 : 0);
    this.run.progress = {
      progressPercent: Math.max(0, Math.min(100, rawPct)),
      completedNodes: completed,
      totalNodes: total,
      completedWorkers: completed,
      totalWorkers: total,
      activeNodes: running,
      elapsedMs: this.run.startedAt ? Math.max(0, now - this.run.startedAt) : 0,
      estimatedRemainingMs: null,
      confidence: 'none',
    };
    return this.run.progress;
  }

  async syncQuotaSnapshot({ allowRefresh = true, forceRefresh = false } = {}) {
    const quotaSvc = this.catalogService?.getQuotaService?.();
    if (
      allowRefresh
      && quotaSvc
      && typeof quotaSvc.refreshProvider === 'function'
    ) {
      const now = Date.now();
      if (forceRefresh || now - this._lastQuotaRefreshAt >= QUOTA_REFRESH_THROTTLE_MS) {
        if (!this._quotaRefreshInFlight) {
          this._lastQuotaRefreshAt = now;
          this._quotaRefreshInFlight = Promise.race([
            Promise.resolve().then(() => quotaSvc.refreshProvider()),
            new Promise((resolve) => {
              const t = setTimeout(resolve, QUOTA_REFRESH_TIMEOUT_MS);
              t.unref?.();
            }),
          ]).catch(() => {}).finally(() => {
            this._quotaRefreshInFlight = null;
          });
        }
        await this._quotaRefreshInFlight;
      }
    }
    const overview = quotaSvc?.getOverview?.() ?? null;
    if (overview && typeof this.costTracker?.updateQuotaSnapshot === 'function') {
      try {
        this.costTracker.updateQuotaSnapshot(overview);
        this.run.telemetry = this.costTracker.snapshot();
      } catch {
        // ignore
      }
    }
    return overview;
  }

  _startLiveTelemetryHeartbeat(signal) {
    this._stopLiveTelemetryHeartbeat();
    const tick = async () => {
      if (signal?.aborted || this.run.status !== 'running') return;
      let dirty = false;

      // 1. Poll live token/USD projections of actively running child sessions
      const entries = [...this.activeChildSessions.entries()];
      if (entries.length > 0 && this.ctx) {
        await Promise.allSettled(entries.map(async ([childId, meta]) => {
          if (signal?.aborted) return;
          const m = await readChildSessionMetrics(this.ctx, childId, signal).catch(() => null);
          if (!m || (!m.usage && m.costUsd === null)) return;
          const changed = this.costTracker.setInFlightOverlay?.(childId, {
            nodeId: meta.nodeId,
            role: meta.role,
            route: meta.route,
            usage: m.usage,
            costUsd: m.costUsd,
            costComplete: m.costComplete,
            durationMs: Math.max(0, Date.now() - (meta.startedAt || Date.now())),
          });
          if (changed) dirty = true;
        }));
      }

      // 2. Refresh live provider quotas in ALL limit modes (none, api-usd, quota)
      await this.syncQuotaSnapshot({ allowRefresh: true }).catch(() => {});

      const snap = this.costTracker.snapshot();
      this.run.telemetry = snap;
      this.run.scorecard = this.computeScorecard();
      const quotaSig = Object.entries(snap.quotaUsage ?? {})
        .map(([k, q]) => `${k}:${q.currentPercent ?? ''}:${q.deltaPercent ?? ''}`)
        .join('|');
      const sig = `${snap.buckets?.totalTokens ?? 0}:${snap.totalUsd ?? 0}:${quotaSig}`;
      if (dirty || sig !== this._lastTelemetrySig) {
        this._lastTelemetrySig = sig;
        this.emit('cost:tick', snap);
        this._schedulePersist(false);
      }
    };

    const timer = setInterval(() => {
      void tick().catch(() => {});
    }, LIVE_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    this._heartbeatTimer = timer;
  }

  _stopLiveTelemetryHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _schedulePersist(immediate = false) {
    if (immediate) {
      if (this._persistTimer) {
        clearTimeout(this._persistTimer);
        this._persistTimer = null;
      }
      return this.persist().catch(() => {});
    }
    if (this._persistTimer) return this._persistChain;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      void this.persist().catch(() => {});
    }, DEBOUNCED_PERSIST_MS);
    this._persistTimer.unref?.();
    return this._persistChain;
  }

  wakeScheduler() {
    if (this.schedulerWake) {
      const gate = this.schedulerWake;
      this.schedulerWake = null;
      gate.resolve(true);
    }
  }

  persist() {
    const runOnce = () => {
      const now = Date.now();
      this.run.telemetry = this.costTracker.snapshot();
      this.run.scorecard = this.computeScorecard();
      this.updateProgressSnapshot(now);
      this.run.updatedAt = now;
      return Promise.resolve(this.onPersist?.(this.run));
    };
    let task;
    if (!this._persistInFlight) {
      this._persistInFlight = true;
      try {
        task = runOnce();
      } catch (err) {
        this._persistInFlight = false;
        return Promise.reject(err);
      }
    } else {
      task = this._persistChain.then(() => runOnce());
    }
    const tail = task.catch(() => {});
    this._persistChain = tail;
    tail.finally(() => {
      if (this._persistChain === tail) this._persistInFlight = false;
    });
    return task;
  }

  addIncident(incident) {
    const rec = {
      id: incident.id || `inc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      at: incident.at ?? Date.now(),
      kind: incident.kind,
      nodeId: incident.nodeId ?? null,
      message: redactSecrets(incident.message),
      details: redactSecretsDeep(incident.details ?? {}),
    };
    this.run.incidents.push(rec);
    if (this.run.incidents.length > 200) this.run.incidents.shift();
    this.emit('incident', rec);
    this._schedulePersist(false);
    return rec;
  }

  addTimelineSpan(span) {
    this.run.timeline.push(span);
    return span;
  }

  computeScorecard() {
    let defectsCaught = 0;
    let totalChecks = 0;
    let passedChecks = 0;
    let totalRespawns = 0;
    let firstPassNodes = 0;
    let ralphNodesCompleted = 0;

    for (const node of this.run.graph?.nodes ?? []) {
      const attempts = node.attempts ?? [];
      for (const att of attempts) {
        if (att.criticVerdict === 'changes-requested') {
          defectsCaught += Math.max(1, att.criticFindings?.length ?? 0);
        }
        if (att.killedBy) totalRespawns++;
        for (const ch of att.checks ?? []) {
          if (ch?.skipped) continue;
          totalChecks++;
          if (ch.passed) passedChecks++;
        }
      }
      if (node.ralph?.enabled && node.status === 'completed') {
        ralphNodesCompleted++;
        if (attempts.length === 1) firstPassNodes++;
      }
    }

    return {
      defectsCaughtByCritic: defectsCaught,
      totalChecks,
      passedChecks,
      gatePassRate: totalChecks > 0 ? Number((passedChecks / totalChecks).toFixed(4)) : null,
      totalRespawns,
      totalInterventions: this.run.interventions.length,
      ralphNodesCompleted,
      firstPassConvergenceRate: ralphNodesCompleted > 0 ? Number((firstPassNodes / ralphNodesCompleted).toFixed(4)) : null,
    };
  }

  async ensureRunDirectories() {
    const runId = String(this.run?.id ?? '');
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(runId) || runId.includes('..')) {
      throw new ValidationError(`Run has an invalid or unsafe id: "${runId}"`);
    }
    if (this.workspaceRoot) {
      await mkdir(this.workspaceRoot, { recursive: true }).catch(() => {});
    }
    const rootSpec = this.workspaceRoot
      ? { id: runId, workspaceRoot: this.workspaceRoot }
      : { id: runId, artifactsDir: join(tmpdir(), 'dsh-factory', 'runs', runId, 'artifacts') };
    const ensured = await ensureSafeRunSubdir(rootSpec, ['artifacts']);
    this.runDir = ensured.rootDir;
    this.artifactsDir = ensured.path;
    this.run.artifactsDir = this.artifactsDir;
    this.run.workspaceRoot = this.run.workspaceRoot || this.workspaceRoot || null;
  }

  async writeLearningsFile() {
    if (!this.runDir) return;
    const task = this._learningsChain
      .catch(() => {})
      .then(async () => {
        const sections = ['# Agent Factory Run Learnings', `Run: ${this.run.id}`, ''];
        for (const node of this.run.graph?.nodes ?? []) {
          if (!node.learnings?.length) continue;
          sections.push(`## ${node.title} (${node.id})`);
          for (const l of node.learnings) sections.push(`- ${l}`);
          sections.push('');
        }
        await ensureSafeFactoryPath(this.runDir, { create: true });
        await writeFileAtomic(join(this.runDir, 'LEARNINGS.md'), sections.join('\n')).catch(() => {});
      });
    this._learningsChain = task.catch(() => {});
    return await task;
  }

  async waitIfPaused(signal) {
    signal?.throwIfAborted?.();
    if (!this.pauseGate) return;
    await Promise.race([
      this.pauseGate.promise,
      new Promise((_, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    ]);
  }

  /** Wait for human review/edit/approval when `approvalMode === 'review'`. */
  async waitForApproval(signal) {
    if (this.run.approvedAt || this.preApproved) {
      if (!this.run.approvedAt) this.run.approvedAt = Date.now();
      return;
    }
    signal?.throwIfAborted?.();

    // Create gate and register abort listener BEFORE persisting so concurrent approve()/stop() cannot race or deadlock!
    const gate = createDeferred();
    gate.promise.catch(() => {});
    this.approvalGate = gate;
    const onAbort = () => gate.reject(signal.reason ?? new Error('Cancelled while awaiting plan approval'));
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      this.run.status = 'awaiting-approval';
      await this.persist();
      this.emit('run:updated', { run: this.run });

      if (signal?.aborted) {
        signal.throwIfAborted();
      }
      if (this.run.approvedAt || this.preApproved) {
        if (!this.run.approvedAt) this.run.approvedAt = Date.now();
        return;
      }
      await gate.promise;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (this.approvalGate === gate) this.approvalGate = null;
    }
  }

  /** User approves (optionally supplying edited graph) and starts execution. */
  async approve(editedGraph = null) {
    const canApprove = this.run.status === 'awaiting-approval'
      || Boolean(this.approvalGate)
      || (this.run.status === 'planning' && this.run.approvalMode === 'review');
    if (!canApprove) return false;
    if (editedGraph) {
      await this.editPlan(editedGraph);
    }
    this.preApproved = true;
    this.run.approvedAt = Date.now();
    this.approvalGate?.resolve(true);
    return true;
  }

  /**
   * Apply a freshly validated graph while preserving exact JS object identity of
   * every existing node in `this.run.graph.nodes` so concurrent in-flight coroutines
   * and background narration never hold detached stale node references.
   */
  _applyNormalizedGraphPreservingIdentity(validated, { preserveAllExistingFields = false } = {}) {
    const existingById = new Map((this.run.graph?.nodes ?? []).map(n => [n.id, n]));
    const mergedNodes = validated.nodes.map((vn) => {
      const existing = existingById.get(vn.id);
      if (!existing) return vn;

      // Update structural/graph fields in-place on the existing live object
      existing.dependsOn = [...(vn.dependsOn ?? [])];
      if (!preserveAllExistingFields) {
        existing.title = vn.title;
        if (vn.shortTitle) existing.shortTitle = vn.shortTitle;
        if (vn.tier) existing.tier = vn.tier;
        if (vn.group) existing.group = vn.group;
        if (vn.parentLeadId) existing.parentLeadId = vn.parentLeadId;
        existing.role = vn.role;
        existing.objective = vn.objective;
        existing.acceptanceCriteria = vn.acceptanceCriteria;
        existing.route = vn.route;
        existing.toolProfile = vn.toolProfile;
        existing.isolation = vn.isolation;
        existing.ralph = vn.ralph;
        existing.handoffArtifacts = vn.handoffArtifacts;
        existing.timeoutMs = vn.timeoutMs;
        existing.checks = vn.checks;
      }
      // Strictly preserve runtime execution state on the live object
      return existing;
    });
    validated.nodes = mergedNodes;
    this.run.graph = validated;
    return validated;
  }

  /** User edits graph nodes/routes/efforts/edges during `awaiting-approval`, `paused`, or terminal states. */
  async editPlan(nextRawGraph) {
    if (!['awaiting-approval', 'paused', 'blocked', 'failed', 'partial', 'stopped', 'cancelled'].includes(this.run.status)) {
      throw new ValidationError(`Cannot edit graph while run status is "${this.run.status}"`);
    }
    const normalized = validateAndNormalizeGraph(
      { ...nextRawGraph, version: (this.run.graph?.version ?? 1) + 1 },
      {
        workspaceKind: nextRawGraph.workspaceKind ?? this.run.graph?.workspaceKind ?? 'git',
        isGitRepo: this.isGitRepo,
        useWorktrees: this.run.useWorktrees,
        defaultMaxRounds: this.settings.defaultMaxRounds,
        defaultNodeTimeoutMs: this.settings.defaultNodeTimeoutMs,
        autoWireIntegrator: true,
        rebuildEdgesFromDependsOn: true,
      },
    );
    this._applyNormalizedGraphPreservingIdentity(normalized);
    await this.persist();
    this.emit('graph:mutated', { graph: this.run.graph, reason: 'user-edit' });
    this.emit('run:updated', { run: this.run });
    return this.run.graph;
  }

  /** Ask Orchestrator to revise the draft plan based on a natural-language user hint. */
  async replanWithHint(rawHint, signal) {
    const hint = String(rawHint ?? '').trim().slice(0, 2000);
    if (!['awaiting-approval', 'paused', 'blocked', 'failed', 'partial', 'stopped', 'cancelled'].includes(this.run.status)) {
      throw new ValidationError(`Re-planning is not supported while run status is "${this.run.status}"`);
    }
    const prevStatus = this.run.status;
    const replanSignal = signal
      ? AbortSignal.any([signal, this.abortController.signal])
      : this.abortController.signal;

    this.run.status = 'planning';
    this.run.planProgress = {
      stage: 'loading_catalog',
      percent: 20,
      message: 'Re-planning factory graph with your instructions…',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      plannerRoute: null,
      taskDomain: this.run.planMeta?.taskDomain ?? null,
    };
    this.emit('plan:progress', { ...this.run.planProgress });
    this.emit('run:updated', { run: this.run });
    try {
      const {
        graph,
        rationale,
        catalog,
        usedFallback = false,
        plannerError = null,
        plannerRoute = null,
        taskDomain = null,
      } = await this.orchestrator.synthesizePlan({
        objective: this.run.objective,
        criteria: this.run.criteria,
        workspaceContext: this.run.workspaceContext,
        qualityPreset: this.run.qualityPreset,
        ambitionMode: this.run.ambitionMode ?? 'auto',
        intakeContract: this.run.intakeContract ?? null,
        detectedCapabilities: this.run.intakeContract?.detectedCapabilities ?? this.run.planMeta?.detectedCapabilities ?? null,
        sessionOverrides: this.run.sessionOverrides,
        providerQuotaLimits: this.run.providerQuotaLimits,
        settings: this.settings,
        parent: this.parent,
        resolveParent: this.resolveParent,
        cwd: this.workspaceRoot ?? process.cwd(),
        costTracker: this.costTracker,
        onEvent: (t, p) => {
          if (replanSignal.aborted) return;
          if (t === 'plan:progress') {
            this.run.planProgress = { ...(this.run.planProgress ?? {}), ...p, updatedAt: Date.now() };
          }
          this.emit(t, p);
        },
        onChildStarted: this._onChildStarted,
        signal: replanSignal,
        userHint: hint,
        previousGraph: this.run.graph,
        useWorktrees: this.run.useWorktrees,
      });
      replanSignal.throwIfAborted();
      this.catalog = catalog;
      graph.version = (this.run.graph?.version ?? 1) + 1;
      this.run.graph = graph;
      this.run.planRationale = rationale;
      this.run.planMeta = {
        usedFallback: Boolean(usedFallback),
        plannerError,
        plannerRoute,
        taskDomain,
        synthesizedAt: Date.now(),
      };
      if (!this.abortController.signal.aborted && this.run.status === 'planning') {
        this.run.status = prevStatus;
      }
      await this.persist();
      this.emit('graph:mutated', { graph: this.run.graph, reason: 'orchestrator-replan', hint });
      this.emit('run:updated', { run: this.run });
      return this.run.graph;
    } catch (error) {
      if (!this.abortController.signal.aborted && this.run.status === 'planning') {
        this.run.status = prevStatus;
      }
      await this.persist().catch(() => {});
      this.emit('run:updated', { run: this.run });
      throw error;
    }
  }

  async updateLimits({ limitMode, budgetUsd, maxTokens, providerQuotaLimits } = {}) {
    if (limitMode !== undefined && limitMode !== null) {
      if (!LIMIT_MODES.includes(limitMode)) {
        throw new ValidationError(`Unsupported limitMode "${limitMode}" (expected one of: ${LIMIT_MODES.join(', ')})`);
      }
      this.run.limitMode = limitMode;
    }
    if (budgetUsd !== undefined) {
      if (budgetUsd === null || budgetUsd === '') {
        this.run.budgetUsd = null;
      } else {
        const parsed = Number(budgetUsd);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new ValidationError('budgetUsd must be a non-negative finite number or null');
        }
        this.run.budgetUsd = parsed;
      }
    }
    if (maxTokens !== undefined) {
      if (maxTokens === null || maxTokens === '') {
        this.run.maxTokens = null;
      } else {
        const parsed = Number(maxTokens);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new ValidationError('maxTokens must be a non-negative safe integer or null');
        }
        this.run.maxTokens = parsed;
      }
    }
    if (providerQuotaLimits !== undefined && providerQuotaLimits !== null) {
      this.run.providerQuotaLimits = normalizeQuotaLimitsSafe(providerQuotaLimits);
    }
    if (typeof this.costTracker?.updateLimits === 'function') {
      this.costTracker.updateLimits({
        limitMode: this.run.limitMode,
        budgetUsd: this.run.budgetUsd,
        maxTokens: this.run.maxTokens,
        providerQuotaLimits: this.run.providerQuotaLimits,
      });
    } else if (this.costTracker) {
      this.costTracker.budgetUsd = Number.isFinite(this.run.budgetUsd) && this.run.budgetUsd > 0 ? this.run.budgetUsd : null;
      this.costTracker.maxTokens = Number.isSafeInteger(this.run.maxTokens) && this.run.maxTokens > 0 ? this.run.maxTokens : null;
    }
    if (this.run.limitMode === 'quota') {
      await this.syncQuotaSnapshot({ allowRefresh: false });
    }
    this.costTracker.softWarningEmitted = false;
    const snap = this.costTracker.snapshot();
    await this.persist();
    this.emit('cost:tick', snap);
    this.emit('run:updated', { run: this.run });
    return this.run;
  }

  pause() {
    if (this.run.status !== 'running' || this.pauseGate) return false;
    this.pauseGate = createDeferred();
    this._executionTimer?.pause();
    this.run.status = 'paused';
    void this.persist().catch(() => {});
    this.emit('run:updated', { run: this.run });
    return true;
  }

  resume() {
    if (this.run.status !== 'paused' || !this.pauseGate) return false;
    const gate = this.pauseGate;
    this.pauseGate = null;
    this.run.status = 'running';
    this._executionTimer?.resume();
    gate.resolve(true);
    void this.persist().catch(() => {});
    this.emit('run:updated', { run: this.run });
    return true;
  }

  stop(reason = 'Stopped by user') {
    this.run.stopReason = reason;
    this.pauseGate?.resolve(false);
    this.pauseGate = null;
    this.wakeScheduler();
    for (const gate of this.hitlGates.values()) gate.deferred.reject(new Error(reason));
    this.hitlGates.clear();
    this.approvalGate?.reject(new Error(reason));
    if (!this.narrationAbortController.signal.aborted) {
      this.narrationAbortController.abort(new Error(reason));
    }
    this.abortController.abort(new Error(reason));
  }

  resetDownstreamDependents(rootNodeId, { onlySkipped = true } = {}) {
    const nodes = this.run.graph?.nodes ?? [];
    const queue = [rootNodeId];
    const visited = new Set([rootNodeId]);
    while (queue.length > 0) {
      const curr = queue.shift();
      for (const candidate of nodes) {
        if (visited.has(candidate.id)) continue;
        if (Array.isArray(candidate.dependsOn) && candidate.dependsOn.includes(curr)) {
          visited.add(candidate.id);
          queue.push(candidate.id);
          if (!onlySkipped || candidate.status === 'skipped') {
            candidate.status = 'pending';
            candidate.currentPhase = null;
            candidate.outputSummary = null;
            candidate.outputData = null;
            this.nodeInterventionsCount.set(candidate.id, 0);
          }
        }
      }
    }
  }

  deactivateNodeDynamicEdges(nodeId) {
    for (const edge of this.run.graph?.edges ?? []) {
      if ((edge.from === nodeId || edge.to === nodeId) && ['blocker', 'intervention', 'ralph-loop'].includes(edge.kind)) {
        edge.active = false;
      }
    }
  }

  /** User manually kills an active node and queues a fresh respawn (Run #(N+1) · fresh). */
  killRespawnNode(nodeId, { hint = '', route = null } = {}) {
    const node = this.run.graph?.nodes.find(n => n.id === nodeId);
    if (!node) throw new ValidationError(`Unknown node "${nodeId}"`);
    const cleanHint = pushNodeHint(this.nodeHints, nodeId, hint);
    if (cleanHint) {
      appendLearning(node, `User respawn hint: ${cleanHint}`);
    }
    if (route) {
      node.route = this._mergeRouteWithCatalog(route, node.route);
    }
    const activeAc = this.activeNodeAborts.get(nodeId);
    if (activeAc) {
      // ONLY queue manual respawn when the node is actively in-flight (prevents double-execution bug!)
      this.manualRespawnQueue.add(nodeId);
      activeAc.abort(new Error('manual-respawn'));
    } else {
      this.manualRespawnQueue.delete(nodeId);
      node.status = 'pending';
      node.currentPhase = null;
      this.nodeInterventionsCount.set(nodeId, 0);
      this.resetDownstreamDependents(nodeId, { onlySkipped: true });
      this.deactivateNodeDynamicEdges(nodeId);
      this.wakeScheduler();
    }
    this.addIncident({
      kind: 'manual-respawn',
      nodeId,
      message: `User requested Kill & Respawn Fresh on "${node.title}"${cleanHint ? `: ${cleanHint}` : ''}`,
    });
    void this.persist().catch(() => {});
    this.emit('run:updated', { run: this.run });
  }

  _mergeRouteWithCatalog(patchRoute, prevRoute) {
    const src = patchRoute && typeof patchRoute === 'object' ? patchRoute : {};
    const prev = prevRoute && typeof prevRoute === 'object' ? prevRoute : {};
    const providerChanged = Boolean(src.provider && src.provider !== prev.provider);
    const modelChanged = Boolean(src.model && src.model !== prev.model);
    const merged = normalizeModelRoute(src, prev);
    const explicitTransport = src.transport && src.transport !== 'auto';
    if (!explicitTransport && (providerChanged || modelChanged || merged.transport === 'auto')) {
      const entry = this.catalogService?.findModel?.(this.catalog, merged.provider, merged.model);
      if (entry) {
        merged.provider = entry.provider;
        merged.model = entry.id;
        merged.transport = entry.transportKind || 'native-spawn';
      } else if (providerChanged || modelChanged) {
        merged.transport = 'native-spawn';
      }
    }
    return merged;
  }

  swapNodeRoute(nodeId, nextRoute, { target = 'worker', applyMode = 'in-place' } = {}) {
    const node = this.run.graph?.nodes.find(n => n.id === nodeId);
    if (!node) throw new ValidationError(`Unknown node "${nodeId}"`);
    const safeTarget = target === 'critic' ? 'critic' : 'worker';
    const check = canMutateNodeRoute(node, safeTarget, applyMode, { runStatus: this.run.status });
    if (!check.allowed) {
      throw new ValidationError(check.reason, { code: check.code, nodeId, target: safeTarget, phase: node.currentPhase?.phase ?? null });
    }
    if (safeTarget === 'critic' && node.ralph) {
      node.ralph.criticRoute = this._mergeRouteWithCatalog(nextRoute, node.ralph.criticRoute ?? node.route);
    } else {
      node.route = this._mergeRouteWithCatalog(nextRoute, node.route);
    }

    // Apply live runtime transitions when requested on an active phase
    if (check.effect === 'retry-critic') {
      const criticAc = this.activeCriticAborts.get(nodeId);
      if (criticAc) {
        criticAc.abort(new Error('live-critic-swap'));
      }
    } else if (check.effect === 'respawn') {
      const activeAc = this.activeNodeAborts.get(nodeId);
      if (activeAc) {
        this.manualRespawnQueue.add(nodeId);
        activeAc.abort(new Error('manual-respawn'));
      }
    }

    this.addIncident({
      kind: 'route-swap',
      nodeId,
      message: `Swapped ${safeTarget} route on "${node.title}" to ${(safeTarget === 'critic' ? node.ralph?.criticRoute : node.route)?.provider}/${(safeTarget === 'critic' ? node.ralph?.criticRoute : node.route)?.model} (${check.effect})`,
      details: { target: safeTarget, effect: check.effect, route: safeTarget === 'critic' ? node.ralph?.criticRoute : node.route },
    });
    void this.persist().catch(() => {});
    this.emit('graph:mutated', { graph: this.run.graph, reason: `route-swap-${safeTarget}`, nodeId, target: safeTarget, effect: check.effect });
    this.emit('run:updated', { run: this.run });
    return { nodeId, target: safeTarget, effect: check.effect };
  }

  /**
   * Bulk-update upcoming/not-yet-started stage routes (by explicit update list OR role filter).
   * Safe to invoke during both paused and live running states without disrupting active stages.
   */
  batchSwapRoutes(updates = []) {
    const list = Array.isArray(updates) ? updates : (updates && typeof updates === 'object' ? [updates] : []);
    const updatedNodeIds = [];
    const skipped = [];

    const expanded = [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || !item.route) continue;
      if (item.nodeId) {
        expanded.push({ nodeId: item.nodeId, target: item.target ?? 'worker', applyMode: item.applyMode ?? 'in-place', route: item.route });
      } else if (item.role || item.allUpcoming) {
        const target = item.target ?? (item.role === 'critic' ? 'critic' : 'worker');
        const onlyNotStarted = item.onlyNotStarted !== false;
        for (const n of this.run.graph?.nodes ?? []) {
          if (n.role === 'orchestrator') continue;
          if (item.role && item.role !== 'critic' && item.role !== 'all' && n.role !== item.role) continue;
          if (target === 'critic' && !n.ralph?.enabled) continue;
          if (onlyNotStarted) {
            if (target === 'critic') {
              if (n.status === 'completed' || (n.status === 'running' && n.currentPhase?.phase === 'critic')) continue;
            } else if (n.status !== 'pending' && n.status !== 'awaiting-approval') {
              continue;
            }
          }
          expanded.push({ nodeId: n.id, target, applyMode: item.applyMode ?? 'in-place', route: item.route });
        }
      }
    }

    for (const u of expanded) {
      const node = this.run.graph?.nodes.find(n => n.id === u.nodeId);
      if (!node) {
        skipped.push({ nodeId: u.nodeId, reason: 'Unknown node' });
        continue;
      }
      const safeTarget = u.target === 'critic' ? 'critic' : 'worker';
      const check = canMutateNodeRoute(node, safeTarget, u.applyMode);
      if (!check.allowed) {
        skipped.push({ nodeId: u.nodeId, target: safeTarget, reason: check.reason });
        continue;
      }
      if (safeTarget === 'critic' && node.ralph) {
        node.ralph.criticRoute = this._mergeRouteWithCatalog(u.route, node.ralph.criticRoute ?? node.route);
      } else {
        node.route = this._mergeRouteWithCatalog(u.route, node.route);
      }
      updatedNodeIds.push(`${u.nodeId}:${safeTarget}`);
    }

    if (updatedNodeIds.length > 0) {
      this.addIncident({
        kind: 'route-swap',
        message: `Batch updated ${updatedNodeIds.length} stage route(s)`,
        details: { updatedNodeIds, skippedCount: skipped.length },
      });
      void this.persist().catch(() => {});
      this.emit('graph:mutated', { graph: this.run.graph, reason: 'batch-route-swap', updatedNodeIds });
      this.emit('run:updated', { run: this.run });
    }
    return { updatedNodeIds, skipped };
  }

  /**
   * Re-run ONLY Stage D Blind Critic over the existing workspace snapshot without respawning Stage A Worker.
   */
  retryCriticOnly(nodeId, { criticRoute = null, hint = '' } = {}) {
    const node = this.run.graph?.nodes.find(n => n.id === nodeId);
    if (!node) throw new ValidationError(`Unknown node "${nodeId}"`);
    if (!node.ralph?.enabled) {
      throw new ValidationError(`Stage "${node.title || nodeId}" does not have a blind critic stage`);
    }
    if (criticRoute) {
      node.ralph.criticRoute = this._mergeRouteWithCatalog(criticRoute, node.ralph.criticRoute ?? node.route);
    }
    const cleanHint = pushNodeHint(this.nodeHints, nodeId, hint);
    if (cleanHint) {
      appendLearning(node, `Critic retry hint: ${cleanHint}`);
    }
    const activeCriticAc = this.activeCriticAborts.get(nodeId);
    if (activeCriticAc) {
      activeCriticAc.abort(new Error('live-critic-swap'));
    } else if (node.status !== 'running') {
      this.nodeResumeCriticOnly.add(nodeId);
      node.status = 'pending';
      node.currentPhase = null;
      this.nodeInterventionsCount.set(nodeId, 0);
      node.interventionsUsed = 0;
      this.resetDownstreamDependents(nodeId, { onlySkipped: true });
      this.deactivateNodeDynamicEdges(nodeId);
      this.wakeScheduler();
    }
    this.addIncident({
      kind: 'critic-retry',
      nodeId,
      message: `Retrying Blind Critic only on "${node.title}" using ${node.ralph.criticRoute?.provider || node.route?.provider}/${node.ralph.criticRoute?.model || node.route?.model} (worker work preserved)`,
    });
    void this.persist().catch(() => {});
    this.emit('graph:mutated', { graph: this.run.graph, reason: 'retry-critic-only', nodeId });
    this.emit('run:updated', { run: this.run });
  }

  sendNodeHint(nodeId, hint) {
    const node = this.run.graph?.nodes.find(n => n.id === nodeId);
    if (!node) throw new ValidationError(`Unknown node "${nodeId}"`);
    const cleanHint = pushNodeHint(this.nodeHints, nodeId, hint);
    if (cleanHint) {
      appendLearning(node, `User guidance: ${cleanHint}`);
      void this.persist().catch(() => {});
      this.emit('run:updated', { run: this.run });
    }
  }

  answerHitl(nodeId, answer) {
    const gate = this.hitlGates.get(nodeId);
    if (!gate) throw new ValidationError(`No pending user question for node "${nodeId}"`);
    this.hitlGates.delete(nodeId);
    this.run.pendingQuestions = this.run.pendingQuestions.filter(q => q.nodeId !== nodeId);
    this.sendNodeHint(nodeId, `Answer to "${gate.question}": ${answer}`);
    gate.deferred.resolve(String(answer ?? ''));
    this.emit('run:updated', { run: this.run });
  }

  /** Execute the entire FactoryRun lifecycle from approval through parallel DAG completion and cleanup. */
  async execute(parentSignal) {
    // Phase 1 signal (approval wait): NO execution wall-time deadline yet!
    const approvalSignal = parentSignal
      ? AbortSignal.any([parentSignal, this.abortController.signal])
      : this.abortController.signal;

    const rawRunTimeoutMs = this.settings?.defaultRunTimeoutMs;
    const effectiveRunTimeoutMs = rawRunTimeoutMs === 0 || rawRunTimeoutMs === null
      ? 0
      : (Number.isFinite(Number(rawRunTimeoutMs)) && Number(rawRunTimeoutMs) > 0
        ? Number(rawRunTimeoutMs)
        : 172_800_000);
    const executionTimer = new PausableExecutionTimer(effectiveRunTimeoutMs);
    this._executionTimer = executionTimer;

    const signal = parentSignal
      ? AbortSignal.any([parentSignal, this.abortController.signal, executionTimer.signal])
      : AbortSignal.any([this.abortController.signal, executionTimer.signal]);

    // Cancellation from the DSH registry must release gates and wake a sleeping scheduler.
    const onCancel = () => this.stop(parentSignal.reason?.message ?? 'Factory job cancelled');
    parentSignal?.addEventListener('abort', onCancel, { once: true });

    // Hoisted so catch/finally ALWAYS drain every in-flight task before worktree cleanup or anchor disposal
    const inFlight = new Map(); // nodeId -> Promise

    try {
      signal.throwIfAborted();
      await this.ensureRunDirectories();
      signal.throwIfAborted();
      // Optional interactive Plan Review Gate (does NOT consume active execution timeout!)
      if (this.run.approvalMode === 'review' && !this.run.approvedAt && !this.preApproved) {
        await this.waitForApproval(approvalSignal);
      }

      // Start the pausable execution clock ONLY AFTER approval!
      executionTimer.start();

      this.run.status = 'running';
      this.run.startedAt = this.run.startedAt || Date.now();
      this.run.endedAt = null;

      // Mark root orchestrator node as planned/completed so initial fan-out edges ignite!
      const orchNode = this.run.graph.nodes.find(n => n.role === 'orchestrator');
      if (orchNode && orchNode.status === 'pending') {
        orchNode.status = 'completed';
        orchNode.outputSummary = this.run.planRationale || 'Synthesized factory graph';
        this.addTimelineSpan({
          id: `span-orch-plan`,
          nodeId: orchNode.id,
          role: 'orchestrator',
          label: 'Plan Synthesis',
          startedAt: this.run.createdAt,
          endedAt: this.run.startedAt,
          status: 'completed',
        });
      }

      // Initialize isolated Git WorktreeManager when any node uses git-worktree
      const needsWorktrees = this.isGitRepo && this.run.graph.nodes.some(n => n.isolation === 'git-worktree');
      if (needsWorktrees) {
        this.worktreeManager = new WorktreeManager(this.workspaceRoot, this.run.id);
        await this.worktreeManager.initialize(signal);
        await this._rehydrateCompletedWorktreeBranches(signal);
      }

      await this.persist();
      this.emit('run:updated', { run: this.run });
      this._startLiveTelemetryHeartbeat(signal);

      // Main deterministic parallel DAG scheduling loop (honoring intakeContract.parallelism when provided)
      const contractPar = Number(this.run.intakeContract?.parallelism);
      const rawMaxParallel = Number.isSafeInteger(contractPar) && contractPar >= 1
        ? contractPar
        : (this.settings.maxParallelNodes ?? 6);
      const maxParallel = Math.max(1, Math.min(16, rawMaxParallel));

      while (true) {
        signal.throwIfAborted();
        await this.waitIfPaused(signal);

        await this.syncQuotaSnapshot({ allowRefresh: true });
        const budget = this.costTracker.budgetStatus();
        if (budget.state === 'warning' && !this.costTracker.softWarningEmitted) {
          this.costTracker.softWarningEmitted = true;
          this.addIncident({
            kind: 'budget-warning',
            message: `Limit reached ${Math.round((budget.ratio ?? 0) * 100)}% (${budget.reason})`,
          });
        }

        const exceededProviders = Array.isArray(budget.exceededProviders) ? budget.exceededProviders : [];
        const tokenCapHit = Boolean(this.costTracker.maxTokens && (this.costTracker.buckets?.totalTokens ?? 0) >= this.costTracker.maxTokens);
        if (budget.state === 'exceeded') {
          if (budget.mode !== 'quota' || exceededProviders.length === 0 || tokenCapHit) {
            this.addIncident({
              kind: budget.mode === 'quota' && !tokenCapHit ? 'quota-limit-exceeded' : 'budget-exceeded',
              message: `Hard limit reached (${budget.reason})`,
            });
            this.run.status = 'partial';
            this.run.stopReason = `Hard limit reached (${budget.reason})`;
            break;
          }
        }

        const ready = findReadyNodes(this.run.graph);
        for (const node of ready) {
          if (inFlight.size >= maxParallel) break;
          if (inFlight.has(node.id)) continue;
          // Wait for any active FlowObserver checkpoint before launching delivery nodes or dependents of the gating node
          if (
            this.observerCheckpointsInFlight.size > 0
            && (
              ['synthesizer', 'reviewer', 'observer'].includes(node.role)
              || (node.dependsOn ?? []).some(depId => this.observerCheckpointsInFlight.has(depId))
            )
          ) {
            continue;
          }

          // Pre-launch check: proactively hot-swap BOTH worker AND critic routes if in a known exhausted pool
          if (this.settings?.enableHotFailover !== false && this.failoverManager) {
            if (this.failoverManager.isExhausted(node.route, this.catalog)) {
              const preSwap = this.failoverManager.selectPeerReplacement({
                failedRoute: node.route,
                role: node.role,
                taskDomain: this.run.planMeta?.taskDomain,
                catalog: this.catalog,
                qualityPreset: this.run.qualityPreset,
                costTracker: this.costTracker,
                providerQuotaLimits: this.run.providerQuotaLimits,
                benchmarkOverrides: this.settings?.benchmarkOverrides,
                quotaGuardPercent: this.settings?.quotaGuardPercent ?? 15,
              });
              if (preSwap) {
                const prevRoute = { ...node.route };
                node.route = preSwap;
                this.addIncident({
                  kind: 'route-failover',
                  nodeId: node.id,
                  message: `Pool exhausted on ${prevRoute.provider}/${prevRoute.model}; proactively routed "${node.title}" to ${preSwap.provider}/${preSwap.model}`,
                  details: { from: prevRoute, to: preSwap, target: 'worker', proactive: true },
                });
                this.emit('route:failover', { nodeId: node.id, target: 'worker', from: prevRoute, to: preSwap, proactive: true });
                this.emit('graph:mutated', { graph: this.run.graph, reason: 'route-failover', nodeId: node.id });
              }
            }
            if (node.ralph?.enabled) {
              const criticRoute = node.ralph.criticRoute ?? node.route;
              if (criticRoute && this.failoverManager.isExhausted(criticRoute, this.catalog)) {
                const preCriticSwap = this.failoverManager.selectPeerReplacement({
                  failedRoute: criticRoute,
                  role: 'critic',
                  taskDomain: this.run.planMeta?.taskDomain,
                  catalog: this.catalog,
                  qualityPreset: this.run.qualityPreset,
                  costTracker: this.costTracker,
                  providerQuotaLimits: this.run.providerQuotaLimits,
                  benchmarkOverrides: this.settings?.benchmarkOverrides,
                  excludeRoute: node.route,
                  quotaGuardPercent: this.settings?.quotaGuardPercent ?? 15,
                });
                if (preCriticSwap) {
                  const prevCritic = { ...criticRoute };
                  node.ralph.criticRoute = preCriticSwap;
                  this.addIncident({
                    kind: 'route-failover',
                    nodeId: node.id,
                    message: `Critic pool exhausted on ${prevCritic.provider}/${prevCritic.model}; proactively routed critic for "${node.title}" to ${preCriticSwap.provider}/${preCriticSwap.model}`,
                    details: { from: prevCritic, to: preCriticSwap, target: 'critic', proactive: true },
                  });
                  this.emit('route:failover', { nodeId: node.id, target: 'critic', from: prevCritic, to: preCriticSwap, proactive: true });
                  this.emit('graph:mutated', { graph: this.run.graph, reason: 'route-failover', nodeId: node.id });
                }
              }
            }
          }

          // Quota-limit check per route/pool before launching node (both worker & critic routes, supporting multi-pool providers)
          if (budget.state === 'exceeded' && budget.mode === 'quota' && exceededProviders.length > 0) {
            if (isRouteQuotaExceeded(this.costTracker, node.route, budget)) {
              const altRoute = this.findQuotaAlternativeRoute(node, exceededProviders, null, budget);
              if (altRoute) {
                const prevRouteStr = `${node.route?.provider}/${node.route?.model}`;
                node.route = altRoute;
                this.addIncident({
                  kind: 'quota-reroute',
                  nodeId: node.id,
                  message: `Provider quota limit exceeded on ${prevRouteStr}; auto-rerouted "${node.title}" to ${altRoute.provider}/${altRoute.model}`,
                });
                this.emit('graph:mutated', { graph: this.run.graph, reason: 'quota-reroute', nodeId: node.id });
              } else {
                node.status = 'blocked';
                node.outputSummary = `Quota limit exceeded for "${node.route?.provider}/${node.route?.model}" (${budget.reason || 'quota-limit-exceeded'}) with no eligible fallback model`;
                this.addIncident({
                  kind: 'quota-limit-exceeded',
                  nodeId: node.id,
                  message: node.outputSummary,
                });
                this.emit('run:updated', { run: this.run });
                continue;
              }
            }
            if (node.ralph?.enabled) {
              const criticRouteObj = node.ralph.criticRoute ?? node.route;
              if (criticRouteObj?.provider && isRouteQuotaExceeded(this.costTracker, criticRouteObj, budget)) {
                const altCritic = this.findQuotaAlternativeRoute(
                  { ...node, role: 'critic', route: criticRouteObj },
                  exceededProviders,
                  node.route,
                  budget,
                );
                if (altCritic) {
                  node.ralph.criticRoute = altCritic;
                  this.addIncident({
                    kind: 'quota-reroute',
                    nodeId: node.id,
                    message: `Critic quota limit exceeded on "${criticRouteObj.provider}/${criticRouteObj.model}"; auto-rerouted critic for "${node.title}" to ${altCritic.provider}/${altCritic.model}`,
                  });
                  this.emit('graph:mutated', { graph: this.run.graph, reason: 'quota-reroute-critic', nodeId: node.id });
                } else {
                  node.status = 'blocked';
                  node.outputSummary = `Quota limit exceeded for critic "${criticRouteObj.provider}/${criticRouteObj.model}" (${budget.reason || 'quota-limit-exceeded'}) with no eligible fallback model`;
                  this.addIncident({
                    kind: 'quota-limit-exceeded',
                    nodeId: node.id,
                    message: node.outputSummary,
                  });
                  this.emit('run:updated', { run: this.run });
                  continue;
                }
              }
            }
          }

          // Ignite incoming data edges when launching a node
          for (const depId of node.dependsOn) {
            const depNode = this.run.graph.nodes.find(n => n.id === depId);
            const edge = this.run.graph.edges.find(e => e.from === depId && e.to === node.id && (e.kind === 'data' || e.kind === 'merge'));
            if (edge) {
              edge.active = true;
              edge.transferCount = (edge.transferCount ?? 0) + 1;
              edge.lastPayload = {
                from: depId,
                summary: depNode?.outputSummary ?? '',
                artifacts: depNode?.handoffArtifacts ?? [],
              };
              this.emit('edge:transfer', {
                edgeId: edge.id,
                from: edge.from,
                to: edge.to,
                kind: edge.kind,
                label: edge.label || 'handoff',
                payload: edge.lastPayload,
              });
            }
          }

          node.status = 'running';
          this.emit('run:updated', { run: this.run });
          const task = this.runSingleNode(node, signal)
            .catch((nodeErr) => {
              // Per-node error boundary: never let one node's unexpected exception crash healthy parallel branches!
              if (signal.aborted) return;
              if (node.status === 'running' || node.status === 'waiting-user') {
                node.status = 'failed';
                node.currentPhase = null;
                node.outputSummary = `Node error: ${nodeErr?.message ?? String(nodeErr)}`;
              }
              this.addIncident({
                kind: 'node-error',
                nodeId: node.id,
                message: `Node "${node.title}" failed unexpectedly: ${nodeErr?.message ?? String(nodeErr)}`,
              });
              this.emit('run:updated', { run: this.run });
            })
            .finally(() => {
              inFlight.delete(node.id);
              // Clear incoming edge pulse
              for (const edge of this.run.graph.edges) {
                if (edge.to === node.id && (edge.kind === 'data' || edge.kind === 'merge')) {
                  edge.active = false;
                }
              }
            });
          inFlight.set(node.id, task);
        }

        if (inFlight.size === 0) {
          // Re-check if any newly reset nodes became ready synchronously
          if (findReadyNodes(this.run.graph).length > 0) continue;
          // Check if any pending nodes are now unreachable due to upstream failure/block
          const stillPending = this.run.graph.nodes.filter(n => n.status === 'pending');
          if (stillPending.length > 0) {
            for (const n of stillPending) {
              n.status = 'skipped';
              n.outputSummary = 'Skipped because an upstream dependency did not complete';
            }
          }
          break;
        }

        this.schedulerWake = createDeferred();
        try {
          await Promise.race([...inFlight.values(), this.schedulerWake.promise]);
        } finally {
          this.schedulerWake = null;
        }
        await this.persist();
      }

      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
      }

      // Compute final run status
      if (this.run.status !== 'partial') {
        const nodes = this.run.graph.nodes;
        const allOk = nodes.every(n =>
          n.status === 'completed'
          || (n.status === 'skipped' && String(n.outputSummary ?? '').startsWith('Split by Orchestrator')),
        );
        const anyBlocked = nodes.some(n => n.status === 'blocked');
        const anyCompleted = nodes.some(n => n.status === 'completed' && n.role !== 'orchestrator');
        this.run.status = allOk ? 'completed' : (anyBlocked ? 'blocked' : (anyCompleted ? 'partial' : 'failed'));
      }
      normalizeOrphanedRunningState(this.run, 'cancelled');
      this.clearAllActiveStates();
      this.run.endedAt = Date.now();
      await this._drainBackgroundTasks(3000);
      await this.writeLearningsFile();
      await this.persist();
      this.emit('run:updated', { run: this.run });
      return this.run;
    } catch (error) {
      // Capture cancellation/deadline status BEFORE aborting sibling tasks so real runtime errors are never misclassified as 'cancelled'!
      const wasCancelled = this.abortController.signal.aborted || Boolean(parentSignal?.aborted);
      const wasDeadline = Boolean(executionTimer.aborted);
      // Abort any remaining sibling tasks & background narration, then drain EVERY in-flight task before final persist/cleanup!
      if (!this.narrationAbortController.signal.aborted) {
        this.narrationAbortController.abort(error);
      }
      if (!this.abortController.signal.aborted) {
        this.abortController.abort(error);
      }
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
      }
      if (wasCancelled) {
        this.run.status = 'cancelled';
        this.run.stopReason = this.run.stopReason || error?.message || 'Cancelled';
      } else if (wasDeadline) {
        this.run.status = 'partial';
        this.run.stopReason = 'Run active execution deadline exceeded';
      } else {
        this.run.status = 'failed';
        this.run.stopReason = error?.message ?? String(error);
      }
      normalizeOrphanedRunningState(this.run, wasCancelled || wasDeadline ? 'cancelled' : 'failed');
      // Finalize in-flight telemetry BEFORE persisting so active spend (tokens/USD) never evaporates on stop/cancel!
      this.costTracker.finalizeInFlight?.();
      this.clearAllActiveStates();
      this.run.endedAt = Date.now();
      await this._drainBackgroundTasks(1500);
      await this.writeLearningsFile();
      await this.persist();
      this.emit('run:updated', { run: this.run });
      return this.run;
    } finally {
      parentSignal?.removeEventListener('abort', onCancel);
      this._stopLiveTelemetryHeartbeat();
      if (this._persistTimer) {
        clearTimeout(this._persistTimer);
        this._persistTimer = null;
      }
      this.activeChildSessions.clear();
      executionTimer.dispose();
      if (this._executionTimer === executionTimer) this._executionTimer = null;
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
      }
      this.clearAllActiveStates();
      // Preserve worktree branches when run did NOT complete so retry_failed / killRespawnNode never loses sibling branches!
      if (
        this.worktreeManager
        && this.run.status === 'completed'
        && this.settings.cleanupWorktreesOnFinish !== false
      ) {
        await this.worktreeManager.cleanup(new AbortController().signal).catch(() => {});
      }
    }
  }

  /**
   * On `retry_failed` / resumed Git worktree runs, re-register preserved Git branches of already-completed
   * builders into `worktreeManager.branches`. If a completed builder's branch is missing and an Integrator
   * still needs to run, automatically reset that builder to `pending` so no code is silently dropped.
   */
  async _rehydrateCompletedWorktreeBranches(signal) {
    if (!this.worktreeManager) return;
    const baseDir = resolve(this.worktreeManager.baseDir);
    const isWithinWorktreeBase = (p) => {
      if (typeof p !== 'string' || !p.trim()) return false;
      const rel = relative(baseDir, resolve(p));
      return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
    };
    const isSafeFactoryBranch = (name) =>
      typeof name === 'string' && name.startsWith('dsh-factory/') && !name.includes('..') && !name.includes('\\') && !name.includes(' ');
    const hasPendingIntegrator = (this.run.graph?.nodes ?? []).some(
      n => n.role === 'integrator' && n.status !== 'completed',
    );
    let prunedAny = false;
    for (const node of this.run.graph?.nodes ?? []) {
      if (node.isolation !== 'git-worktree') continue;

      // For nodes being retried (not completed), clean any leftover worktree/branch from a prior blocked attempt
      if (node.status !== 'completed') {
        if (node.worktreePath && isWithinWorktreeBase(node.worktreePath)) {
          await runGit(this.workspaceRoot, ['worktree', 'remove', '--force', '--', resolve(node.worktreePath)], { signal }).catch(() => {});
          prunedAny = true;
        }
        if (node.worktreeBranch && isSafeFactoryBranch(node.worktreeBranch)) {
          await runGit(this.workspaceRoot, ['worktree', 'prune'], { signal }).catch(() => {});
          await runGit(this.workspaceRoot, ['branch', '-D', '--', node.worktreeBranch], { signal }).catch(() => {});
          prunedAny = true;
        }
        node.worktreeBranch = null;
        node.worktreePath = null;
        continue;
      }

      const branchName = node.worktreeBranch;
      let committedSha = null;
      if (isSafeFactoryBranch(branchName)) {
        try {
          committedSha = (await runGit(this.workspaceRoot, ['rev-parse', '--verify', `refs/heads/${branchName}`], { signal }))
            .toString('utf8')
            .trim();
        } catch {
          committedSha = null;
        }
      }
      if (committedSha) {
        this.worktreeManager.branches.set(node.id, {
          nodeId: node.id,
          branchName,
          dir: node.worktreePath || join(this.worktreeManager.baseDir, safeSlug(node.id)),
          committedSha,
        });
      } else if (hasPendingIntegrator) {
        node.status = 'pending';
        node.currentPhase = null;
        node.outputSummary = null;
        node.outputData = null;
        node.worktreeBranch = null;
        node.worktreePath = null;
        node.attemptedDigests = [];
        this.nodeAttemptedDigests.delete(node.id);
        this.nodeInterventionsCount.set(node.id, 0);
        this.addIncident({
          kind: 'worktree-branch-missing',
          nodeId: node.id,
          message: `Preserved Git branch for "${node.title}" was missing; re-scheduling builder before integration`,
        });
      }
    }
    if (prunedAny) {
      await runGit(this.workspaceRoot, ['worktree', 'prune'], { signal }).catch(() => {});
    }
  }

  clearAllActiveStates() {
    for (const t of this.edgeTimers) clearTimeout(t);
    this.edgeTimers.clear();
    for (const edge of this.run.graph?.edges ?? []) {
      edge.active = false;
    }
    for (const node of this.run.graph?.nodes ?? []) {
      node.currentPhase = null;
    }
  }

  findQuotaAlternativeRoute(node, exceededProviders = [], excludeRoute = null, budgetStatus = null) {
    if (!this.catalog?.models?.length || !this.catalogService?.resolveRouteForRole) return null;
    const status = budgetStatus ?? this.costTracker?.budgetStatus?.() ?? { exceededProviders };
    const prevProvider = node.route?.provider || '';
    const prevModel = node.route?.model || '';

    const eligibleModels = this.catalog.models.filter((m) => {
      if (m.provider === prevProvider && (!prevModel || m.id === prevModel)) return false;
      if (this.failoverManager?.isExhausted({ provider: m.provider, model: m.id }, this.catalog)) return false;
      return !isRouteQuotaExceeded(this.costTracker, { provider: m.provider, model: m.id }, status);
    });
    if (eligibleModels.length === 0) return null;

    const eligibleProviderIds = new Set(eligibleModels.map(m => m.provider));
    const def = this.catalog.defaultSelection;
    const defStillEligible = def
      && !(def.provider === prevProvider && (!prevModel || def.model === prevModel))
      && !isRouteQuotaExceeded(this.costTracker, def, status);

    const filteredCatalog = {
      ...this.catalog,
      defaultSelection: defStillEligible ? def : null,
      providers: (this.catalog.providers ?? []).filter(p => eligibleProviderIds.has(p.id)),
      models: eligibleModels,
    };
    const candidate = this.catalogService.resolveRouteForRole({
      role: node.role,
      catalog: filteredCatalog,
      qualityPreset: this.run.qualityPreset,
      excludeRoute,
      taskDomain: this.run.planMeta?.taskDomain,
      objective: this.run.objective,
      workspaceContext: this.run.workspaceContext,
      providerQuotaLimits: this.run.providerQuotaLimits,
      benchmarkOverrides: this.settings?.benchmarkOverrides,
      quotaAware: true,
      quotaGuardPercent: this.settings?.quotaGuardPercent ?? 15,
    });
    if (!candidate?.provider) return null;
    if (candidate.provider === prevProvider && (!prevModel || candidate.model === prevModel)) return null;
    if (isRouteQuotaExceeded(this.costTracker, candidate, status)) return null;
    return candidate;
  }

  async _drainBackgroundTasks(timeoutMs = 2500) {
    if (this.backgroundTasks.size === 0) return;
    await Promise.race([
      Promise.allSettled([...this.backgroundTasks]),
      new Promise((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        t.unref?.();
      }),
    ]);
  }

  _scheduleNodeNarration(node) {
    if (!this.narratorService) return;
    const narrationSignal = this.narrationAbortController.signal;
    if (narrationSignal.aborted) return;
    const task = (async () => {
      try {
        if (narrationSignal.aborted) return;
        const artifactList = await listArtifactRelPathsSafe(this.artifactsDir);
        if (narrationSignal.aborted) return;
        const humanSummary = await this.narratorService.summarizeNode(this.run, node, {
          artifactList,
          catalog: this.catalog,
          settings: this.settings,
          signal: narrationSignal,
        });
        if (narrationSignal.aborted) return;
        this.emit('node:updated', {
          nodeId: node.id,
          status: node.status,
          humanSummary,
        });
        await this.narratorService.refreshRunDigestAndMemory(this.run, {
          runDir: this.runDir,
          artifactList,
          catalog: this.catalog,
          settings: this.settings,
          signal: narrationSignal,
        });
        if (narrationSignal.aborted) return;
        await this.persist().catch(() => {});
        if (narrationSignal.aborted) return;
        this.emit('run:updated', { run: this.run });
      } catch {
        // Narrator is strictly non-fatal
      }
    })();
    this.backgroundTasks.add(task);
    task.finally(() => this.backgroundTasks.delete(task));
  }

  async _maybeRunFlowObserverCheckpoint(settledNode, runSignal) {
    if (!this.flowObserver || this.settings?.enableFlowObserver === false || runSignal?.aborted) return;
    const layers = Array.isArray(this.run.graph?.layers) ? this.run.graph.layers : [];
    const layerIndex = layers.findIndex(layer => Array.isArray(layer) && layer.includes(settledNode.id));
    const nodeMap = new Map((this.run.graph?.nodes ?? []).map(n => [n.id, n]));
    const isTerminalStatus = s => ['completed', 'skipped', 'blocked', 'failed', 'cancelled'].includes(s);

    let trigger = null;
    const layerKey = `${this.run.graph?.version ?? 1}:${layerIndex}`;
    if (layerIndex >= 0 && !this.observedLayers.has(layerKey)) {
      const allLayerDone = layers[layerIndex].every(id => isTerminalStatus(nodeMap.get(id)?.status));
      if (allLayerDone) {
        this.observedLayers.add(layerKey);
        trigger = 'layer-completed';
      }
    }
    if (!trigger && settledNode.status === 'blocked') {
      trigger = 'node-blocked';
    }
    if (!trigger) return;

    const artifactList = await listArtifactRelPathsSafe(this.artifactsDir);
    const checkpoint = await this.flowObserver.inspectCheckpoint({
      run: this.run,
      trigger,
      completedNode: settledNode,
      layerIndex: layerIndex >= 0 ? layerIndex : 0,
      artifactList,
      catalog: this.catalog,
      settings: this.settings,
      signal: runSignal,
    });

    if (!Array.isArray(this.run.observerCheckpoints)) this.run.observerCheckpoints = [];
    this.run.observerCheckpoints.push(checkpoint);
    if (this.run.observerCheckpoints.length > 50) this.run.observerCheckpoints.shift();
    this.emit('observer:checkpoint', { checkpoint });

    if (checkpoint.constraintNote) {
      if (!this.run.memory || typeof this.run.memory !== 'object') {
        this.run.memory = { verifiedFacts: [], decisions: [], constraintsAndAccess: [], producedArtifacts: [], openRisks: [], updatedAt: Date.now() };
      }
      if (!Array.isArray(this.run.memory.constraintsAndAccess)) this.run.memory.constraintsAndAccess = [];
      if (!this.run.memory.constraintsAndAccess.includes(checkpoint.constraintNote)) {
        this.run.memory.constraintsAndAccess.push(checkpoint.constraintNote);
        this.run.memory.updatedAt = Date.now();
      }
    }

    if (checkpoint.action === 'inject_guidance' && checkpoint.guidanceByNode && typeof checkpoint.guidanceByNode === 'object') {
      for (const [targetId, msg] of Object.entries(checkpoint.guidanceByNode)) {
        const targetNode = this.run.graph.nodes.find(n => n.id === targetId && n.status === 'pending');
        if (targetNode && typeof msg === 'string' && msg.trim()) {
          const cleanGuidance = pushNodeHint(this.nodeHints, targetId, msg);
          if (cleanGuidance) appendLearning(targetNode, `[FlowObserver]: ${cleanGuidance}`);
        }
      }
      await this.persist().catch(() => {});
      this.emit('run:updated', { run: this.run });
    } else if (checkpoint.action === 'insert_stage' && checkpoint.newStageSpec) {
      try {
        await this._spliceObserverStage(checkpoint.newStageSpec, checkpoint.summary);
      } catch (err) {
        this.addIncident({
          kind: 'observer-warning',
          nodeId: settledNode.id,
          message: `Flow Observer skipped stage splice (${err?.message ?? String(err)})`,
          details: { checkpointId: checkpoint.id, layerIndex },
        });
      }
    } else if (checkpoint.action === 'flag_warning' && checkpoint.warning) {
      this.addIncident({
        kind: 'observer-warning',
        nodeId: settledNode.id,
        message: checkpoint.warning,
        details: { checkpointId: checkpoint.id, layerIndex },
      });
    }
  }

  async _spliceObserverStage(stageSpec, reasonSummary = '') {
    const existingIds = new Set((this.run.graph?.nodes ?? []).map(n => n.id));
    const newId = sanitizeId(stageSpec.id, `obs-stage-${this.run.graph.nodes.length + 1}`);
    if (existingIds.has(newId)) return false;

    const resolveRole = (role, excludeRoute = null) => this.catalogService?.resolveRouteForRole
      ? this.catalogService.resolveRouteForRole({
          role,
          catalog: this.catalog,
          sessionOverrides: this.run.sessionOverrides,
          settingsRoleRoutes: this.settings?.roleRoutes,
          qualityPreset: this.run.qualityPreset,
          excludeRoute,
          taskDomain: this.run.planMeta?.taskDomain,
          objective: this.run.objective,
          workspaceContext: this.run.workspaceContext,
          providerQuotaLimits: this.run.providerQuotaLimits,
          benchmarkOverrides: this.settings?.benchmarkOverrides,
          quotaAware: this.settings?.quotaAwareAutoRouting !== false,
          quotaGuardPercent: this.settings?.quotaGuardPercent ?? 15,
        })
      : { provider: '', model: '', reasoningEffort: 'auto', maxTokens: 'auto', transport: 'native-spawn' };

    const stageRole = stageSpec.role || 'builder';
    const stageRoute = resolveRole(stageRole, null);
    const ralphCfg = stageSpec.ralph?.enabled
      ? {
          ...stageSpec.ralph,
          criticRoute: stageSpec.ralph.criticRoute ?? resolveRole('critic', stageRoute),
        }
      : { enabled: false, maxRounds: 1, checks: [] };

    const beforeSet = new Set(
      (Array.isArray(stageSpec.insertBeforeNodeIds) ? stageSpec.insertBeforeNodeIds : [])
        .filter(id => existingIds.has(id)),
    );

    // Compute forbidden dependency set = beforeSet + every transitive descendant of beforeSet (guarantees cycle-free splice!)
    const forbiddenDeps = new Set(beforeSet);
    const descQueue = [...beforeSet];
    while (descQueue.length > 0) {
      const curr = descQueue.shift();
      for (const candidate of this.run.graph.nodes) {
        if (forbiddenDeps.has(candidate.id)) continue;
        if (Array.isArray(candidate.dependsOn) && candidate.dependsOn.includes(curr)) {
          forbiddenDeps.add(candidate.id);
          descQueue.push(candidate.id);
        }
      }
    }

    const validDeps = [...new Set(
      (stageSpec.dependsOn ?? []).filter(d => existingIds.has(d) && !forbiddenDeps.has(d)),
    )];
    const newNode = {
      id: newId,
      title: stageSpec.title || 'Observer Verification Stage',
      ...(stageSpec.shortTitle ? { shortTitle: stageSpec.shortTitle } : {}),
      role: stageRole,
      ...(stageSpec.tier ? { tier: stageSpec.tier } : {}),
      ...(stageSpec.group ? { group: stageSpec.group } : {}),
      objective: stageSpec.objective || reasonSummary,
      acceptanceCriteria: Array.isArray(stageSpec.acceptanceCriteria) ? stageSpec.acceptanceCriteria : [],
      route: stageRoute,
      toolProfile: stageSpec.toolProfile || 'artifact-write',
      isolation: stageSpec.isolation || 'artifact-subdir',
      dependsOn: validDeps,
      handoffArtifacts: [],
      ralph: ralphCfg,
      status: 'pending',
      attempts: [],
      learnings: [],
    };

    const nextNodes = this.run.graph.nodes.map(n => ({ ...n, dependsOn: [...(n.dependsOn ?? [])] }));
    nextNodes.push(newNode);

    for (const target of nextNodes) {
      if (target.id === newId || !beforeSet.has(target.id)) continue;
      if (!target.dependsOn.includes(newId)) {
        target.dependsOn.push(newId);
      }
    }

    const validated = validateAndNormalizeGraph(
      { ...this.run.graph, version: (this.run.graph.version ?? 1) + 1, nodes: nextNodes },
      {
        workspaceKind: this.run.graph.workspaceKind,
        isGitRepo: this.isGitRepo,
        useWorktrees: this.run.useWorktrees,
        defaultMaxRounds: this.settings?.defaultMaxRounds,
        defaultNodeTimeoutMs: this.settings?.defaultNodeTimeoutMs,
        autoWireIntegrator: false,
        rebuildEdgesFromDependsOn: true,
      },
    );

    const addedNode = validated.nodes.find(n => n.id === newId);
    if (addedNode) {
      if (stageSpec.shortTitle && !addedNode.shortTitle) addedNode.shortTitle = stageSpec.shortTitle;
      if (stageSpec.tier && !addedNode.tier) addedNode.tier = stageSpec.tier;
      if (stageSpec.group && !addedNode.group) addedNode.group = stageSpec.group;
      if (stageRole && addedNode.role === 'custom') addedNode.role = stageRole;
    }

    this._applyNormalizedGraphPreservingIdentity(validated, { preserveAllExistingFields: true });
    this.addIncident({
      kind: 'observer-insert-stage',
      nodeId: newId,
      message: reasonSummary || `Flow Observer dynamically inserted stage "${newNode.title}"`,
      details: { insertedNodeId: newId, insertBeforeNodeIds: [...beforeSet] },
    });
    await this.persist().catch(() => {});
    this.emit('graph:mutated', { graph: this.run.graph, reason: 'observer-insert-stage', nodeId: newId });
    this.emit('run:updated', { run: this.run });
    this.wakeScheduler();
    return true;
  }

  /** Execute one node with full support for worktrees, Integrator, zero-loss hot failover, manual Kill/Respawn, and Orchestrator interventions. */
  async runSingleNode(node, runSignal) {
    const span = this.addTimelineSpan({
      id: `span-${node.id}-${Date.now().toString(36)}`,
      nodeId: node.id,
      role: node.role,
      label: node.title,
      startedAt: Date.now(),
      endedAt: null,
      status: 'running',
    });

    const attemptedDigests = this.nodeAttemptedDigests.get(node.id) ?? new Set();
    this.nodeAttemptedDigests.set(node.id, attemptedDigests);
    const attemptedRoutes = this.nodeAttemptedRoutes.get(node.id) ?? new Set();
    this.nodeAttemptedRoutes.set(node.id, attemptedRoutes);
    let priorFeedback = null;
    const reviewRigor = this.run.intakeContract?.reviewRigor || (this.run.ambitionMode === 'masterpiece' ? 'adversarial' : 'strict');
    const permissionsSummary = formatPermissionsSummary(this.run.intakeContract);
    const intakePermissions = this.run.intakeContract?.permissions && typeof this.run.intakeContract.permissions === 'object' && !Array.isArray(this.run.intakeContract.permissions)
      ? this.run.intakeContract.permissions
      : null;
    const autoFailoverPolicy = this.run.autoFailoverPolicy ?? this.settings?.autoFailoverPolicy ?? 'equivalent-only';

    const registerCriticAbort = (nid, ac) => {
      this.activeCriticAborts.set(nid, ac);
      return () => {
        if (this.activeCriticAborts.get(nid) === ac) this.activeCriticAborts.delete(nid);
      };
    };

    const handleInLoopCriticFailover = async ({
      failedRoute,
      failureKind,
      reason,
      resetIn,
      currentSnap,
      attemptNumber,
      attemptedCriticRoutes,
    }) => {
      if (this.settings?.enableHotFailover === false || autoFailoverPolicy === 'off' || !this.failoverManager) {
        return { replacement: null };
      }
      if (!isFailoverEligibleFailure(failureKind) && failureKind !== 'invalid-critic-verdict') {
        return { replacement: null };
      }
      if (isFailoverEligibleFailure(failureKind)) {
        this.failoverManager.markFailure(failedRoute, this.catalog, { failureKind, reason, resetIn });
      }
      const evaluated = this.failoverManager.evaluatePeerReplacement({
        failedRoute,
        role: 'critic',
        taskDomain: this.run.planMeta?.taskDomain,
        catalog: this.catalog,
        qualityPreset: this.run.qualityPreset,
        costTracker: this.costTracker,
        providerQuotaLimits: this.run.providerQuotaLimits,
        benchmarkOverrides: this.settings?.benchmarkOverrides,
        excludeRoute: node.route,
        quotaGuardPercent: this.settings?.quotaGuardPercent ?? 15,
        failureKind,
        attemptedRoutes: attemptedCriticRoutes,
        autoFailoverPolicy,
        ambitionMode: this.run.ambitionMode ?? 'auto',
      });
      const cp = await this.failoverManager.writeContinuationCheckpoint(this.runDir, {
        runId: this.run.id,
        nodeId: node.id,
        attempt: attemptNumber,
        role: 'critic',
        target: 'critic',
        failureKind,
        reason,
        failedRoute,
        replacementRoute: evaluated.replacement,
        qualityGap: evaluated.qualityGap,
        effortCompensation: evaluated.effortCompensation,
        snapshotDigest: currentSnap?.digest ?? null,
        writtenFiles: (currentSnap?.fileManifest ?? []).map(f => f.path).filter(Boolean),
        attemptedRoutes: [...(attemptedCriticRoutes ?? [])],
      }).catch(() => null);
      if (cp?.path) node.lastCheckpointPath = cp.path;

      if (evaluated.replacement) {
        const rep = evaluated.replacement;
        const fromLabel = `${failedRoute?.provider || 'unknown'}/${failedRoute?.model || 'unknown'}`;
        const toLabel = `${rep.provider}/${rep.model}`;
        if (!Array.isArray(node.failoverHistory)) node.failoverHistory = [];
        node.failoverHistory.push({
          at: Date.now(),
          target: 'critic',
          kind: failureKind,
          from: failedRoute,
          to: rep,
          qualityGap: evaluated.qualityGap,
          effortCompensation: evaluated.effortCompensation,
          checkpointPath: cp?.path ?? null,
        });
        this.addIncident({
          kind: 'route-failover',
          nodeId: node.id,
          message: `Auto-continued critic (${failureKind}): swapped ${fromLabel} -> ${toLabel} over frozen snapshot${evaluated.effortCompensation?.steps > 0 ? ` (effort ${evaluated.effortCompensation.from}→${evaluated.effortCompensation.to})` : ''}`,
          details: {
            kind: failureKind,
            target: 'critic',
            from: failedRoute,
            to: rep,
            qualityGap: evaluated.qualityGap,
            effortCompensation: evaluated.effortCompensation,
            checkpointPath: cp?.path ?? null,
            preservedFilesCount: currentSnap?.fileManifest?.length ?? 0,
          },
        });
        this.emit('route:failover', {
          nodeId: node.id,
          kind: failureKind,
          target: 'critic',
          from: failedRoute,
          to: rep,
          qualityGap: evaluated.qualityGap,
          effortCompensation: evaluated.effortCompensation,
          checkpointPath: cp?.path ?? null,
          reason,
          resetIn,
        });
        this.emit('graph:mutated', { graph: this.run.graph, reason: 'route-failover', nodeId: node.id });
        await this.persist().catch(() => {});
        return { replacement: rep, checkpointPath: cp?.path ?? null };
      }

      if (evaluated.reason === 'no-equivalent-peer') {
        return {
          replacement: null,
          pauseForUser: true,
          bestDowngradeCandidate: evaluated.bestDowngradeCandidate,
          checkpointPath: cp?.path ?? null,
        };
      }
      return { replacement: null, checkpointPath: cp?.path ?? null };
    };

    try {
      while (true) {
        runSignal.throwIfAborted();
        await this.waitIfPaused(runSignal);

        const nodeAc = new AbortController();
        this.nodeAbortControllers.set(node.id, nodeAc);
        const nodeSignal = AbortSignal.any([runSignal, nodeAc.signal]);

        try {
          if (node.route?.provider && node.route?.model) {
            attemptedRoutes.add(routeKeyOf(node.route));
          }
          // Resolve isolated CWD for this node
          let nodeCwd = this.workspaceRoot ?? this.artifactsDir;
          let nodeWorkspaceKind = this.run.graph.workspaceKind === 'artifact' ? 'artifact' : (this.isGitRepo ? 'git' : 'artifact');

          if (node.isolation === 'git-worktree' && this.worktreeManager) {
            const wt = this.worktreeManager.branches.get(node.id) ?? await this.worktreeManager.createBranchWorktree(node.id, nodeSignal);
            nodeCwd = wt.dir;
            node.worktreeBranch = wt.branchName;
            node.worktreePath = wt.dir;
            nodeWorkspaceKind = 'git';
          } else if (node.isolation === 'artifact-subdir' || nodeWorkspaceKind === 'artifact') {
            const safeNodeDir = await ensureSafeRunSubdir(this.run, ['artifacts', sanitizeId(node.id, 'node')]);
            nodeCwd = safeNodeDir.path;
            nodeWorkspaceKind = 'artifact';
          }

          const workspacePaths = {
            runDir: this.runDir,
            artifactsDir: this.artifactsDir,
            targetWorkspaceRoot: this.run.targetWorkspaceRoot || this.workspaceRoot || null,
          };

          const upstreamHandoffs = node.dependsOn.map((depId) => {
            const dep = this.run.graph.nodes.find(n => n.id === depId);
            return dep ? {
              nodeId: dep.id,
              role: dep.role,
              summary: dep.outputSummary,
              deliverable: dep.outputData?.deliverable,
              artifacts: dep.outputData?.actualArtifacts?.length
                ? dep.outputData.actualArtifacts
                : (dep.outputData?.artifacts ?? dep.handoffArtifacts),
            } : null;
          }).filter(Boolean);

          const userHints = this.nodeHints.get(node.id) ?? [];
          const memoryBrief = this.narratorService?.formatMemoryForPrompt?.(this.run.memory) ?? '';
          const failoverBrief = this.nodeFailoverBriefs.get(node.id) ?? '';
          const isFailoverContinuation = this.nodeFailoverContinuations.delete(node.id);
          if (failoverBrief) this.nodeFailoverBriefs.delete(node.id);

          const resumeCriticOnly = this.nodeResumeCriticOnly.delete(node.id);
          const preservedSnapshot = resumeCriticOnly ? (this.nodePreservedSnapshots.get(node.id) ?? null) : null;

          const existingWorkspaceFiles = nodeWorkspaceKind === 'artifact' && nodeCwd
            ? await listArtifactRelPathsSafe(nodeCwd, 60)
            : [];
          const isCheckpointResume = Boolean(node._resumedFromCheckpoint);
          if (isCheckpointResume) delete node._resumedFromCheckpoint;
          const allowBaselineOnPass = Boolean(
            isFailoverContinuation || (isCheckpointResume && existingWorkspaceFiles.length > 0),
          );

          let res;

          if (node.role === 'integrator' && (this.worktreeManager || nodeWorkspaceKind === 'artifact')) {
            const upstreamWorktreeNodes = node.dependsOn
              .map(id => this.run.graph.nodes.find(n => n.id === id))
              .filter(n => n && n.isolation === 'git-worktree' && n.status === 'completed');
            const liveParent = this.resolveParent ? await this.resolveParent().catch(() => this.parent) : this.parent;
            res = await executeIntegratorNode({
              node,
              worktreeManager: this.worktreeManager,
              upstreamBranchNodes: upstreamWorktreeNodes,
              upstreamHandoffs,
              parent: liveParent,
              resolveParent: this.resolveParent,
              refreshQuotaSnapshot: () => this.syncQuotaSnapshot({ allowRefresh: true }),
              executor: this.boundExecutor,
              costTracker: this.costTracker,
              ctx: this.ctx,
              settings: this.settings,
              userHints,
              memoryBrief,
              failoverBrief,
              preserveExistingIntegration: isFailoverContinuation,
              allowBaselineMatch: allowBaselineOnPass,
              reviewRigor,
              permissionsSummary,
              workspacePaths,
              resumeCriticOnly,
              preservedSnapshot,
              onCriticFailover: handleInLoopCriticFailover,
              registerCriticAbort,
              allowUnsandboxedShell: this.allowUnsandboxedShell,
              intakePermissions,
              artifactFallbackCwd: nodeCwd,
              onEvent: (t, p) => this.handleNodeEvent(t, p),
              onChildStarted: this._onChildStarted,
              checkPausedOrCancelled: () => this.waitIfPaused(nodeSignal),
              signal: nodeSignal,
              attemptedDigests,
              priorFeedback,
            });
          } else {
            res = await executeNodeWithRalph({
              node,
              workspaceKind: nodeWorkspaceKind,
              cwd: nodeCwd,
              sourceRoot: this.workspaceRoot,
              parent: this.parent,
              resolveParent: this.resolveParent,
              refreshQuotaSnapshot: () => this.syncQuotaSnapshot({ allowRefresh: true }),
              upstreamHandoffs,
              userHints,
              memoryBrief,
              failoverBrief,
              executor: this.executor,
              costTracker: this.costTracker,
              ctx: this.ctx,
              settings: this.settings,
              onEvent: (t, p) => this.handleNodeEvent(t, p),
              onChildStarted: this._onChildStarted,
              checkPausedOrCancelled: () => this.waitIfPaused(nodeSignal),
              signal: nodeSignal,
              attemptedDigests,
              priorFeedback,
              allowBaselineMatch: allowBaselineOnPass,
              existingWorkspaceFiles: (isCheckpointResume || isFailoverContinuation) ? existingWorkspaceFiles : [],
              reviewRigor,
              permissionsSummary,
              workspacePaths,
              resumeCriticOnly,
              preservedSnapshot,
              onCriticFailover: handleInLoopCriticFailover,
              registerCriticAbort,
              allowUnsandboxedShell: this.allowUnsandboxedShell,
              intakePermissions,
            });
          }

          node.attemptedDigests = [...attemptedDigests].slice(-12);

          // Did user request manual Kill & Respawn while the node was running?
          if (this.manualRespawnQueue.delete(node.id)) {
            const last = node.attempts.at(-1);
            if (last && (last.status === 'running' || last.status === 'cancelled') && !last.killedBy) {
              last.status = 'killed';
              last.killedBy = 'user';
              last.killReason = 'Killed & respawned by user';
              last.endedAt = last.endedAt ?? Date.now();
            }
            this.deactivateNodeDynamicEdges(node.id);
            continue;
          }

          if (res.outcome === 'completed') {
            this.nodePreservedSnapshots.delete(node.id);
            node.attemptedDigests = [];
            this.nodeAttemptedDigests.delete(node.id);
            if (node.isolation === 'git-worktree' && this.worktreeManager) {
              await this.worktreeManager.commitBranchWorktree(node.id, `dsh-factory(${node.id}): ${res.summary?.slice(0, 72) || 'verified'}`, runSignal);
            }
            const actualArtifacts = await this._materializeAndScanNodeArtifacts(node, res);
            this.observerCheckpointsInFlight.add(node.id);
            try {
              node.status = 'completed';
              node.currentPhase = null;
              node.outputSummary = res.summary;
              node.outputData = {
                deliverable: res.deliverable,
                artifacts: actualArtifacts.length > 0 ? actualArtifacts : (res.artifacts ?? []),
                actualArtifacts,
                delivery: res.delivery,
              };
              this.deactivateNodeDynamicEdges(node.id);
              span.endedAt = Date.now();
              span.status = 'completed';
              await this.writeLearningsFile();
              await this.persist().catch(() => {});
              await this._maybeRunFlowObserverCheckpoint(node, runSignal);
            } finally {
              this.observerCheckpointsInFlight.delete(node.id);
            }
            this.emit('run:updated', { run: this.run });
            this._scheduleNodeNarration(node);
            this.wakeScheduler();
            return;
          }

          // --- Blocker Escalation -> Smart Autonomous Continuity Failover FIRST, then Orchestrator Arbitration! ---
          const escalation = res.escalation ?? { kind: 'error', reason: 'Node failed to converge' };
          if (escalation.preservedSnapshot) {
            this.nodePreservedSnapshots.set(node.id, escalation.preservedSnapshot);
          }
          priorFeedback = escalation.feedback ?? priorFeedback;
          const orchNodeId = this.run.graph.nodes.find(n => n.role === 'orchestrator')?.id ?? 'orchestrator';

          // Zero-Loss Autonomous Continuity & Adaptive-Effort Equivalent-Peer Failover
          if (
            isFailoverEligibleFailure(escalation.kind)
            && this.settings?.enableHotFailover !== false
            && autoFailoverPolicy !== 'off'
            && this.failoverManager
          ) {
            const isCritic = escalation.target === 'critic' && Boolean(node.ralph?.enabled);
            const failedRoute = escalation.failedRoute ?? (isCritic ? (node.ralph?.criticRoute ?? node.route) : node.route);
            this.failoverManager.markFailure(failedRoute, this.catalog, {
              failureKind: escalation.kind,
              reason: escalation.reason,
              resetIn: escalation.resetIn ?? null,
            });

            const usedFailovers = this.nodeFailoverCount.get(node.id) ?? 0;
            const evaluated = usedFailovers < MAX_HOT_FAILOVERS_PER_NODE
              ? this.failoverManager.evaluatePeerReplacement({
                  failedRoute,
                  role: isCritic ? 'critic' : node.role,
                  taskDomain: this.run.planMeta?.taskDomain,
                  catalog: this.catalog,
                  qualityPreset: this.run.qualityPreset,
                  costTracker: this.costTracker,
                  providerQuotaLimits: this.run.providerQuotaLimits,
                  benchmarkOverrides: this.settings?.benchmarkOverrides,
                  excludeRoute: isCritic ? node.route : (node.ralph?.criticRoute ?? null),
                  quotaGuardPercent: this.settings?.quotaGuardPercent ?? 15,
                  failureKind: escalation.kind,
                  attemptedRoutes: isCritic ? null : attemptedRoutes,
                  autoFailoverPolicy,
                  ambitionMode: this.run.ambitionMode ?? 'auto',
                })
              : { replacement: null, reason: 'failover-limit-reached', bestDowngradeCandidate: null };

            let partialOutput = null;
            if (!isCritic) {
              partialOutput = await capturePartialOutput(this.ctx, {
                childId: escalation.childId ?? null,
                cwd: escalation.cwd ?? nodeCwd,
                workspaceKind: escalation.workspaceKind ?? nodeWorkspaceKind,
                rawText: escalation.rawText ?? '',
                signal: nodeSignal,
              });
            }

            // Persist atomic ContinuationCheckpoint JSON on disk BEFORE switching or pausing!
            const checkpoint = await this.failoverManager.writeContinuationCheckpoint(this.runDir, {
              runId: this.run.id,
              nodeId: node.id,
              attempt: escalation.attemptNumber ?? node.attempts.length,
              role: isCritic ? 'critic' : node.role,
              target: isCritic ? 'critic' : 'worker',
              failureKind: escalation.kind,
              reason: escalation.reason,
              failedRoute,
              replacementRoute: evaluated.replacement,
              qualityGap: evaluated.qualityGap,
              effortCompensation: evaluated.effortCompensation,
              workspaceKind: escalation.workspaceKind ?? nodeWorkspaceKind,
              cwd: escalation.cwd ?? nodeCwd,
              targetWorkspaceRoot: workspacePaths.targetWorkspaceRoot,
              snapshotDigest: escalation.preservedSnapshot?.digest ?? null,
              writtenFiles: partialOutput?.writtenFiles ?? (escalation.preservedSnapshot?.fileManifest ?? []).map(f => f.path),
              partialText: partialOutput?.partialText ?? '',
              snapshotExcerpt: partialOutput?.snapshotExcerpt ?? '',
              priorFeedback,
              attemptedRoutes: [...attemptedRoutes],
            }).catch(() => null);
            if (checkpoint?.path) {
              node.lastCheckpointPath = checkpoint.path;
            }

            if (evaluated.replacement) {
              const replacement = evaluated.replacement;
              this.nodeFailoverCount.set(node.id, usedFailovers + 1);
              if (!isCritic) {
                attemptedRoutes.add(routeKeyOf(replacement));
                const handoffBrief = this.failoverManager.buildSeamlessContinuationBrief({
                  failedRoute,
                  replacementRoute: replacement,
                  failureKind: escalation.kind,
                  reason: escalation.reason,
                  partialOutput,
                  memory: this.run.memory,
                  priorFeedback: priorFeedback ? JSON.stringify(priorFeedback, null, 2) : '',
                  checkpointPath: checkpoint?.path ?? null,
                });
                this.nodeFailoverBriefs.set(node.id, handoffBrief);
                this.nodeFailoverContinuations.add(node.id);
                node.route = replacement;
              } else {
                node.ralph.criticRoute = replacement;
                if (escalation.preservedSnapshot) {
                  this.nodeResumeCriticOnly.add(node.id);
                } else {
                  this.nodeFailoverContinuations.add(node.id);
                }
              }

              if (!Array.isArray(node.failoverHistory)) node.failoverHistory = [];
              node.failoverHistory.push({
                at: Date.now(),
                target: isCritic ? 'critic' : 'worker',
                kind: escalation.kind,
                from: failedRoute,
                to: replacement,
                matchType: replacement.matchType ?? 'equivalent-peer',
                qualityGap: evaluated.qualityGap,
                effortCompensation: evaluated.effortCompensation,
                preservedFilesCount: partialOutput?.writtenFiles?.length ?? escalation.preservedSnapshot?.fileManifest?.length ?? 0,
                checkpointPath: checkpoint?.path ?? null,
              });

              const fromLabel = `${failedRoute?.provider || 'unknown'}/${failedRoute?.model || 'unknown'}`;
              const toLabel = `${replacement.provider}/${replacement.model}`;
              const effBadge = evaluated.effortCompensation?.steps > 0
                ? ` · ↑ effort ${evaluated.effortCompensation.from}→${evaluated.effortCompensation.to}`
                : '';
              this.addIncident({
                kind: 'route-failover',
                nodeId: node.id,
                message: `Auto-continued (${escalation.kind}, ${isCritic ? 'critic' : 'worker'}): ${fromLabel} -> ${toLabel}${effBadge}${escalation.resetIn ? ` (resets in ${escalation.resetIn})` : ''}`,
                details: {
                  kind: escalation.kind,
                  target: isCritic ? 'critic' : 'worker',
                  from: failedRoute,
                  to: replacement,
                  matchType: replacement.matchType,
                  qualityGap: evaluated.qualityGap,
                  effortCompensation: evaluated.effortCompensation,
                  resetIn: escalation.resetIn ?? null,
                  writtenFiles: partialOutput?.writtenFiles ?? [],
                  preservedFilesCount: partialOutput?.writtenFiles?.length ?? escalation.preservedSnapshot?.fileManifest?.length ?? 0,
                  checkpointPath: checkpoint?.path ?? null,
                },
              });
              this.emit('route:failover', {
                nodeId: node.id,
                kind: escalation.kind,
                target: isCritic ? 'critic' : 'worker',
                from: failedRoute,
                to: replacement,
                matchType: replacement.matchType,
                qualityGap: evaluated.qualityGap,
                effortCompensation: evaluated.effortCompensation,
                checkpointPath: checkpoint?.path ?? null,
                reason: escalation.reason,
                resetIn: escalation.resetIn ?? null,
                writtenFiles: partialOutput?.writtenFiles ?? [],
              });
              this.emit('graph:mutated', { graph: this.run.graph, reason: 'route-failover', nodeId: node.id });
              await this.persist().catch(() => {});
              this.emit('run:updated', { run: this.run });
              this.deactivateNodeDynamicEdges(node.id);
              continue;
            }

            // No equivalent peer under `equivalent-only`: pause node cleanly with saved checkpoint + HITL options!
            if (evaluated.reason === 'no-equivalent-peer' || escalation.pauseForUser) {
              const bestDown = evaluated.bestDowngradeCandidate ?? escalation.bestDowngradeCandidate;
              const downLabel = bestDown ? `${bestDown.provider}/${bestDown.model} (${bestDown.reasoningEffort})` : 'custom route';
              const qText = [
                `No equivalent-tier replacement model is currently healthy after ${failedRoute?.provider}/${failedRoute?.model} failed (${escalation.kind}: ${escalation.reason}).`,
                checkpoint?.path ? `All workspace artifacts & progress were checkpointed to ${checkpoint.path}.` : 'All workspace artifacts were preserved on disk.',
                bestDown
                  ? `Reply "approve_downgrade" to continue with ${downLabel} (quality gap ${bestDown.qualityGap}), swap the stage route in the inspector and reply "retry", or pause until quota resets.`
                  : 'Swap the stage route in the inspector and reply "retry" to continue without losing work.',
              ].join(' ');
              const shouldContinueAfterHitl = await this.applyIntervention(node, {
                action: 'ask_user',
                rationale: `Paused awaiting user decision after ${escalation.kind} (no equivalent peer)`,
                questionForUser: qText,
                bestDowngradeCandidate: bestDown ?? null,
                failoverTarget: isCritic ? 'critic' : 'worker',
                checkpointPath: checkpoint?.path ?? null,
              }, nodeSignal);
              if (shouldContinueAfterHitl) {
                if (isCritic && escalation.preservedSnapshot) {
                  this.nodeResumeCriticOnly.add(node.id);
                } else {
                  this.nodeFailoverContinuations.add(node.id);
                }
                continue;
              }
            }
          }

          // Quota-limit auto-reroute (both worker and critic targets, supporting multi-pool providers) before falling back to blocked escalation
          if (escalation.kind === 'quota-limit-exceeded') {
            const currentBudget = this.costTracker.budgetStatus();
            if (escalation.target === 'critic' && node.ralph?.enabled) {
              const prevCritic = node.ralph.criticRoute ?? node.route;
              const altCritic = this.findQuotaAlternativeRoute(
                { ...node, role: 'critic', route: prevCritic },
                escalation.exceededProviders ?? [prevCritic?.provider],
                node.route,
                currentBudget,
              );
              if (altCritic) {
                const prevStr = `${prevCritic?.provider}/${prevCritic?.model}`;
                node.ralph.criticRoute = altCritic;
                this.nodeFailoverContinuations.add(node.id);
                this.addIncident({
                  kind: 'quota-reroute',
                  nodeId: node.id,
                  message: `Critic quota limit hit on ${prevStr}; auto-rerouted critic for "${node.title}" to ${altCritic.provider}/${altCritic.model}`,
                });
                this.emit('graph:mutated', { graph: this.run.graph, reason: 'quota-reroute-critic', nodeId: node.id });
                this.deactivateNodeDynamicEdges(node.id);
                continue;
              }
            } else {
              const altRoute = this.findQuotaAlternativeRoute(
                node,
                escalation.exceededProviders ?? [node.route?.provider],
                null,
                currentBudget,
              );
              if (altRoute) {
                const prevRouteStr = `${node.route?.provider}/${node.route?.model}`;
                node.route = altRoute;
                this.addIncident({
                  kind: 'quota-reroute',
                  nodeId: node.id,
                  message: `Quota limit hit on ${prevRouteStr}; auto-rerouted "${node.title}" to ${altRoute.provider}/${altRoute.model}`,
                });
                this.emit('graph:mutated', { graph: this.run.graph, reason: 'quota-reroute', nodeId: node.id });
                this.deactivateNodeDynamicEdges(node.id);
                continue;
              }
            }
            node.status = 'blocked';
            node.currentPhase = null;
            node.outputSummary = `Escalated (quota-limit-exceeded): ${escalation.reason}`;
            this.addIncident({
              kind: 'quota-limit-exceeded',
              nodeId: node.id,
              message: `${node.title}: ${escalation.reason}`,
              details: escalation,
            });
            this.deactivateNodeDynamicEdges(node.id);
            span.endedAt = Date.now();
            span.status = 'blocked';
            this.emit('run:updated', { run: this.run });
            this._scheduleNodeNarration(node);
            return;
          }

          // Synthesize / pulse live Blocker Edge back to Orchestrator on the visual graph!
          this.upsertDynamicEdge({
            id: `blocker:${node.id}->${orchNodeId}`,
            from: node.id,
            to: orchNodeId,
            kind: 'blocker',
            label: `! ${escalation.kind}`,
            active: true,
            lastPayload: escalation,
          });
          this.addIncident({
            kind: escalation.kind || 'blocker',
            nodeId: node.id,
            message: `${node.title}: ${escalation.reason}`,
            details: escalation,
          });
          this.emit('blocker:escalated', { nodeId: node.id, to: orchNodeId, escalation });

          const interventionsUsed = this.nodeInterventionsCount.get(node.id) ?? 0;
          if (interventionsUsed >= MAX_INTERVENTIONS_PER_NODE || escalation.kind === 'budget-exceeded') {
            node.status = 'blocked';
            node.currentPhase = null;
            node.outputSummary = `Escalated (${escalation.kind}): ${escalation.reason}`;
            span.endedAt = Date.now();
            span.status = 'blocked';
            this.deactivateNodeDynamicEdges(node.id);
            this.emit('run:updated', { run: this.run });
            this._scheduleNodeNarration(node);
            await this._maybeRunFlowObserverCheckpoint(node, runSignal);
            return;
          }

          this.nodeInterventionsCount.set(node.id, interventionsUsed + 1);
          node.interventionsUsed = interventionsUsed + 1;
          const decision = await this.orchestrator.decideIntervention({
            run: this.run,
            blockedNode: node,
            escalation,
            catalog: this.catalog,
            failoverManager: this.failoverManager,
            parent: this.parent,
            resolveParent: this.resolveParent,
            cwd: this.workspaceRoot ?? this.artifactsDir,
            settings: this.settings,
            costTracker: this.costTracker,
            onEvent: (t, p) => this.handleNodeEvent(t, p),
            onChildStarted: this._onChildStarted,
            signal: nodeSignal,
          });

          this.deactivateEdge(`blocker:${node.id}->${orchNodeId}`);

          const interventionRec = {
            id: `int-${Date.now().toString(36)}`,
            at: Date.now(),
            nodeId: node.id,
            escalationKind: escalation.kind,
            ...decision,
          };
          this.run.interventions.push(interventionRec);
          this.upsertDynamicEdge({
            id: `intervention:${orchNodeId}->${node.id}`,
            from: orchNodeId,
            to: node.id,
            kind: 'intervention',
            label: decision.action.replace(/_/g, ' '),
            active: true,
            lastPayload: interventionRec,
          });
          this.emit('intervention', interventionRec);

          if (decision.lesson) {
            appendLearning(node, `[Orchestrator ${decision.action}]: ${decision.lesson}`);
          }
          await this.writeLearningsFile();

          const shouldContinue = await this.applyIntervention(node, decision, nodeSignal);
          this.deactivateEdge(`intervention:${orchNodeId}->${node.id}`);
          this.deactivateEdge(`ralph-loop:${node.id}->${node.id}`);

          if (!shouldContinue) {
            node.currentPhase = null;
            this.deactivateNodeDynamicEdges(node.id);
            span.endedAt = Date.now();
            span.status = node.status;
            this.emit('run:updated', { run: this.run });
            if (node.status === 'blocked' || node.status === 'failed') {
              this._scheduleNodeNarration(node);
              await this._maybeRunFlowObserverCheckpoint(node, runSignal);
            }
            return;
          }
        } catch (error) {
          if (this.coupledKillQueue.delete(node.id) && !runSignal.aborted) {
            node.status = 'pending';
            node.currentPhase = null;
            this.deactivateNodeDynamicEdges(node.id);
            this.wakeScheduler();
            return;
          }
          if (this.manualRespawnQueue.delete(node.id) && !runSignal.aborted) {
            this.hitlGates.delete(node.id);
            this.run.pendingQuestions = this.run.pendingQuestions.filter(q => q.nodeId !== node.id);
            const last = node.attempts.at(-1);
            if (last && (last.status === 'running' || last.status === 'cancelled') && !last.killedBy) {
              last.status = 'killed';
              last.killedBy = 'user';
              last.killReason = 'Killed & respawned by user';
              last.endedAt = last.endedAt ?? Date.now();
            }
            node.status = 'running';
            this.deactivateNodeDynamicEdges(node.id);
            this.emit('run:updated', { run: this.run });
            continue;
          }
          throw error;
        } finally {
          this.nodeAbortControllers.delete(node.id);
          this.activeCriticAborts.delete(node.id);
          this.deactivateNodeDynamicEdges(node.id);
        }
      }
    } finally {
      const now = Date.now();
      for (const att of node.attempts ?? []) {
        if (att && att.status === 'running') {
          att.status = runSignal.aborted ? 'cancelled' : 'failed';
          att.endedAt = att.endedAt ?? now;
        }
      }
      if (span.endedAt === null || span.endedAt === undefined) {
        span.endedAt = now;
        span.status = (node.status === 'running' || node.status === 'waiting-user')
          ? (runSignal.aborted ? 'cancelled' : 'failed')
          : node.status;
      }
    }
  }

  /** Apply an Orchestrator intervention to the live graph & node state. Returns `true` to loop & re-run this node immediately. */
  async applyIntervention(node, decision, signal) {
    switch (decision.action) {
      case 'kill_and_respawn': {
        const targets = decision.targetNodeIds?.length ? decision.targetNodeIds : [node.id];
        for (const tid of targets) {
          const targetNode = this.run.graph.nodes.find(n => n.id === tid);
          if (!targetNode) continue;
          const lastAttempt = targetNode.attempts.at(-1);
          if (lastAttempt && !lastAttempt.killedBy) {
            lastAttempt.status = 'killed';
            lastAttempt.killedBy = 'orchestrator';
            lastAttempt.killReason = decision.rationale || 'Orchestrator Kill & Respawn Fresh';
            lastAttempt.endedAt = lastAttempt.endedAt ?? Date.now();
          }
          this.costTracker.recordRespawn?.(tid, targetNode.role);
          // Reset isolated worktree cleanly if killing a stuck branch so fresh attempt starts clean
          if (targetNode.isolation === 'git-worktree' && this.worktreeManager && tid === node.id) {
            await this.worktreeManager.createBranchWorktree(tid, signal).catch(() => {});
          }
          if (tid !== node.id) {
            // Coupled sibling reset: abort cleanly via coupledKillQueue so sibling returns to pending without unhandled rejection!
            if (this.nodeAbortControllers.has(tid)) {
              this.coupledKillQueue.add(tid);
              this.nodeAbortControllers.get(tid)?.abort(new Error('orchestrator-coupled-kill'));
            }
            targetNode.status = 'pending';
          }
        }
        if (decision.newProvider || decision.newModel || decision.newEffort || decision.newMaxTokens) {
          if (decision.target === 'critic' && node.ralph?.enabled) {
            node.ralph.criticRoute = this._mergeRouteWithCatalog({
              provider: decision.newProvider,
              model: decision.newModel,
              reasoningEffort: decision.newEffort,
              maxTokens: decision.newMaxTokens,
            }, node.ralph.criticRoute ?? node.route);
          } else {
            node.route = this._mergeRouteWithCatalog({
              provider: decision.newProvider,
              model: decision.newModel,
              reasoningEffort: decision.newEffort,
              maxTokens: decision.newMaxTokens,
            }, node.route);
          }
        }
        this.addIncident({
          kind: 'kill-respawn',
          nodeId: node.id,
          message: `Orchestrator killed & respawned ${targets.join(', ')} with fresh context: ${decision.rationale}`,
        });
        await this.persist().catch(() => {});
        this.emit('run:updated', { run: this.run });
        return true;
      }

      case 'retry_critic_only': {
        if (node.ralph?.enabled) {
          if (decision.newProvider || decision.newModel || decision.newEffort || decision.newMaxTokens) {
            node.ralph.criticRoute = this._mergeRouteWithCatalog({
              provider: decision.newProvider,
              model: decision.newModel,
              reasoningEffort: decision.newEffort,
              maxTokens: decision.newMaxTokens,
            }, node.ralph.criticRoute ?? node.route);
          }
          this.nodeResumeCriticOnly.add(node.id);
          this.addIncident({
            kind: 'critic-retry',
            nodeId: node.id,
            message: `Orchestrator retrying critic only on "${node.title}" (worker snapshot preserved): ${decision.rationale}`,
          });
          await this.persist().catch(() => {});
          this.emit('graph:mutated', { graph: this.run.graph, reason: 'retry-critic-only', nodeId: node.id });
          this.emit('run:updated', { run: this.run });
          return true;
        }
        return this.applyIntervention(node, { ...decision, action: 'kill_and_respawn' }, signal);
      }

      case 'reassign_route': {
        const isCriticTarget = decision.target === 'critic' && Boolean(node.ralph?.enabled);
        if (decision.newProvider || decision.newModel || decision.newEffort || decision.newMaxTokens) {
          const patch = {
            provider: decision.newProvider,
            model: decision.newModel,
            reasoningEffort: decision.newEffort,
            maxTokens: decision.newMaxTokens,
          };
          if (isCriticTarget) {
            node.ralph.criticRoute = this._mergeRouteWithCatalog(patch, node.ralph.criticRoute ?? node.route);
          } else {
            node.route = this._mergeRouteWithCatalog(patch, node.route);
          }
        }
        if (isCriticTarget && this.nodePreservedSnapshots.has(node.id)) {
          this.nodeResumeCriticOnly.add(node.id);
        } else {
          this.nodeFailoverContinuations.add(node.id);
        }
        await this.persist().catch(() => {});
        this.emit('graph:mutated', { graph: this.run.graph, reason: 'reassign-route', nodeId: node.id });
        this.emit('run:updated', { run: this.run });
        return true;
      }

      case 'split_node': {
        const subSpecs = Array.isArray(decision.splitSubnodes) && decision.splitSubnodes.length >= 2
          ? decision.splitSubnodes.slice(0, 3)
          : null;
        if (!subSpecs) {
          // Fallback to kill_and_respawn if no valid subnodes provided
          return this.applyIntervention(node, { ...decision, action: 'kill_and_respawn' }, signal);
        }
        node.status = 'skipped';
        node.outputSummary = `Split by Orchestrator into ${subSpecs.map(s => s.id).join(', ')}`;
        const newIds = [];
        const addedNodes = [];
        for (let i = 0; i < subSpecs.length; i++) {
          const s = subSpecs[i];
          const newId = sanitizeId(`${node.id}-${s.id || i + 1}`, `${node.id}-p${i + 1}`);
          newIds.push(newId);
          addedNodes.push({
            ...structuredClone(node),
            id: newId,
            title: s.title || `${node.title} (Part ${i + 1})`,
            objective: s.objective,
            acceptanceCriteria: s.acceptanceCriteria?.length ? s.acceptanceCriteria : node.acceptanceCriteria,
            status: 'pending',
            attempts: [],
            worktreeBranch: null,
            worktreePath: null,
            outputSummary: null,
            outputData: null,
          });
        }
        node.splitInto = newIds;
        // Re-wire downstream dependents of `node` to depend on all newly split subnodes
        const nextNodes = this.run.graph.nodes.map((other) => {
          const deps = Array.isArray(other.dependsOn) ? [...other.dependsOn] : [];
          if (deps.includes(node.id)) {
            return { ...other, dependsOn: [...new Set([...deps.filter(d => d !== node.id), ...newIds])] };
          }
          return { ...other, dependsOn: deps };
        });
        nextNodes.push(...addedNodes);
        const validatedSplit = validateAndNormalizeGraph(
          { ...this.run.graph, version: this.run.graph.version + 1, nodes: nextNodes },
          {
            workspaceKind: this.run.graph.workspaceKind,
            isGitRepo: this.isGitRepo,
            useWorktrees: this.run.useWorktrees,
            autoWireIntegrator: false,
            rebuildEdgesFromDependsOn: true,
          },
        );
        this._applyNormalizedGraphPreservingIdentity(validatedSplit, { preserveAllExistingFields: true });
        await this.persist();
        this.emit('graph:mutated', { graph: this.run.graph, reason: 'split-node', nodeId: node.id, newIds });
        return false;
      }

      case 'insert_scout': {
        const scoutId = sanitizeId(`scout-for-${node.id}-${this.run.graph.nodes.length + 1}`, `scout-${Date.now().toString(36)}`);
        const scoutRoute = this.catalogService.resolveRouteForRole({
          role: 'scout',
          catalog: this.catalog,
          sessionOverrides: this.run.sessionOverrides,
          settingsRoleRoutes: this.settings.roleRoutes,
          qualityPreset: this.run.qualityPreset,
          taskDomain: this.run.planMeta?.taskDomain,
          objective: this.run.objective,
          workspaceContext: this.run.workspaceContext,
          providerQuotaLimits: this.run.providerQuotaLimits,
          benchmarkOverrides: this.settings?.benchmarkOverrides,
          quotaAware: this.settings?.quotaAwareAutoRouting !== false,
          quotaGuardPercent: this.settings?.quotaGuardPercent ?? 15,
        });
        const scoutNode = {
          id: scoutId,
          title: `Targeted Scout (${node.title})`,
          role: 'scout',
          objective: decision.scoutObjective || `Investigate missing context blocking "${node.title}": ${decision.rationale}`,
          acceptanceCriteria: ['Concrete evidence and file references handed off'],
          route: scoutRoute,
          toolProfile: 'read-only',
          isolation: 'none',
          dependsOn: [...node.dependsOn],
          ralph: { enabled: false, maxRounds: 1, checks: [] },
          status: 'pending',
          attempts: [],
          learnings: [],
        };
        const nextNodes = this.run.graph.nodes.map((other) => {
          const deps = Array.isArray(other.dependsOn) ? [...other.dependsOn] : [];
          if (other.id === node.id) {
            return { ...other, dependsOn: [...new Set([...deps, scoutId])] };
          }
          return { ...other, dependsOn: deps };
        });
        nextNodes.push(scoutNode);
        node.status = 'pending'; // Return to pending so scheduler runs the inserted scout first!
        const validatedScout = validateAndNormalizeGraph(
          { ...this.run.graph, version: this.run.graph.version + 1, nodes: nextNodes },
          { workspaceKind: this.run.graph.workspaceKind, useWorktrees: this.run.useWorktrees, autoWireIntegrator: false },
        );
        this._applyNormalizedGraphPreservingIdentity(validatedScout, { preserveAllExistingFields: true });
        await this.persist();
        this.emit('graph:mutated', { graph: this.run.graph, reason: 'insert-scout', nodeId: node.id, scoutId });
        return false;
      }

      case 'ask_user': {
        const question = decision.questionForUser || decision.rationale || `Clarification needed to unblock "${node.title}"`;
        const deferred = createDeferred();
        deferred.promise.catch(() => {});
        this.hitlGates.set(node.id, { deferred, question, bestDowngradeCandidate: decision.bestDowngradeCandidate ?? null, failoverTarget: decision.failoverTarget ?? 'worker' });
        this.run.pendingQuestions.push({
          id: `q-${Date.now().toString(36)}`,
          nodeId: node.id,
          nodeTitle: node.title,
          question,
          ...(decision.bestDowngradeCandidate ? { bestDowngradeCandidate: decision.bestDowngradeCandidate } : {}),
          ...(decision.checkpointPath ? { checkpointPath: decision.checkpointPath } : {}),
          at: Date.now(),
        });
        node.status = 'waiting-user';
        await this.persist();
        this.emit('hitl:question', { nodeId: node.id, nodeTitle: node.title, question, bestDowngradeCandidate: decision.bestDowngradeCandidate ?? null });
        this.emit('run:updated', { run: this.run });

        const onAbort = () => deferred.reject(signal.reason ?? new Error('Aborted while awaiting user input'));
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
        this._executionTimer?.pause();
        let userAnswer = '';
        try {
          userAnswer = await deferred.promise;
        } finally {
          this._executionTimer?.resume();
          signal.removeEventListener('abort', onAbort);
          this.hitlGates.delete(node.id);
          this.run.pendingQuestions = this.run.pendingQuestions.filter(q => q.nodeId !== node.id);
        }
        if (decision.bestDowngradeCandidate && /\b(?:approve_downgrade|downgrade|continue)\b/i.test(String(userAnswer))) {
          if (decision.failoverTarget === 'critic' && node.ralph?.enabled) {
            node.ralph.criticRoute = decision.bestDowngradeCandidate;
          } else {
            node.route = decision.bestDowngradeCandidate;
          }
          this.emit('graph:mutated', { graph: this.run.graph, reason: 'hitl-approved-downgrade', nodeId: node.id });
        }
        node.status = 'running';
        this.emit('run:updated', { run: this.run });
        return true;
      }

      case 'graceful_stop':
      default: {
        node.status = 'blocked';
        node.outputSummary = decision.rationale || 'Stopped gracefully by Orchestrator';
        return false;
      }
    }
  }

  async _materializeAndScanNodeArtifacts(node, res) {
    if (!this.artifactsDir || !node?.id) return [];
    const safeId = sanitizeId(node.id, 'node');
    const ensured = await ensureSafeRunSubdir(this.run, ['artifacts', safeId]);
    const subDir = ensured.path;
    let relFiles = await listArtifactRelPathsSafe(subDir, 80);
    if (relFiles.length === 0 && typeof res?.deliverable === 'string' && res.deliverable.trim()) {
      try {
        const heading = `# ${node.title || node.id}\n\n`;
        const body = res.deliverable.trim().startsWith('#') ? res.deliverable.trim() : `${heading}${res.deliverable.trim()}`;
        await writeFileAtomic(join(subDir, 'deliverable.md'), `${body}\n`);
        relFiles = ['deliverable.md'];
      } catch {
        // Best-effort materialization
      }
    }
    return relFiles.map(f => `artifacts/${safeId}/${String(f).replace(/\\/g, '/').replace(/^\/+/, '')}`);
  }

  handleNodeEvent(type, payload) {
    if (type === 'cost:tick') {
      const snap = this.costTracker.snapshot();
      this.run.telemetry = snap;
      this.run.scorecard = this.computeScorecard();
      this._schedulePersist(false);
      this.emit(type, snap);
      return;
    }
    if (type === 'node:attempt') {
      const att = payload?.attempt;
      if (att && att.status !== 'running') {
        if (att.childSessionId) {
          this.activeChildSessions.delete(att.childSessionId);
          this.costTracker.clearInFlightOverlay?.(att.childSessionId);
        }
        if (att.criticSessionId) {
          this.activeChildSessions.delete(att.criticSessionId);
          this.costTracker.clearInFlightOverlay?.(att.criticSessionId);
        }
        this.run.telemetry = this.costTracker.snapshot();
        this.run.scorecard = this.computeScorecard();
        this._schedulePersist(true);
      } else {
        this._schedulePersist(false);
      }
    }
    if (type === 'edge:transfer') {
      const edge = this.run.graph.edges.find(e => e.id === payload.edgeId);
      if (edge) {
        edge.label = payload.label ?? edge.label;
        edge.transferCount = (edge.transferCount ?? 0) + 1;
        edge.lastPayload = payload.payload ?? edge.lastPayload;
        edge.active = true;
        const t = setTimeout(() => {
          this.edgeTimers.delete(t);
          edge.active = false;
        }, 1200);
        t.unref?.();
        this.edgeTimers.add(t);
      }
    }
    if (type === 'incident') {
      this.addIncident(payload);
      return;
    }
    this.emit(type, payload);
  }

  upsertDynamicEdge(spec) {
    const idx = this.run.graph.edges.findIndex(e => e.id === spec.id);
    if (idx >= 0) {
      this.run.graph.edges[idx] = { ...this.run.graph.edges[idx], ...spec, transferCount: (this.run.graph.edges[idx].transferCount ?? 0) + 1 };
    } else {
      this.run.graph.edges.push({ ...spec, transferCount: 1 });
    }
  }

  deactivateEdge(edgeId) {
    const edge = this.run.graph.edges.find(e => e.id === edgeId);
    if (edge) edge.active = false;
  }
}
