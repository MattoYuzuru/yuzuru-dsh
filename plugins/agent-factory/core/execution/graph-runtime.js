import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { ValidationError } from '../domain/errors.js';
import { redactSecrets, redactSecretsDeep } from '../domain/redaction.js';
import { ensureSafeRunSubdir } from '../workspace/artifact-browser.js';
import { ensureSafeFactoryPath } from '../workspace/safe-paths.js';
import { findReadyNodes, validateAndNormalizeGraph } from '../domain/graph-validator.js';
import { LIMIT_MODES, normalizeModelRoute, sanitizeId } from '../domain/schemas.js';
import { runGit } from '../workspace/snapshot.js';
import { safeSlug, WorktreeManager } from '../workspace/worktree-manager.js';
import { estimateRunProgressAndEta, readChildSessionMetrics, RunCostTracker } from './cost-tracker.js';
import { FailoverManager } from './failover-manager.js';
import { applyInterventionDecision, maybeRunFlowObserverCheckpoint, spliceObserverStage } from './intervention-applier.js';
import { runSingleNode as executeSingleNode } from './node-runner.js';
import {
  appendLearning,
  canMutateNodeRoute,
  createDeferred,
  hydrateTrackerFallback,
  isRouteQuotaExceeded,
  listArtifactRelPathsSafe,
  normalizeOrphanedRunningState,
  normalizeQuotaLimitsSafe,
  PausableExecutionTimer,
  pushNodeHint,
  writeFileAtomic,
} from './runtime-helpers.js';

export { canMutateNodeRoute, normalizeOrphanedRunningState };

const QUOTA_REFRESH_THROTTLE_MS = 15_000;
const QUOTA_REFRESH_TIMEOUT_MS = 2_000;
const LIVE_HEARTBEAT_INTERVAL_MS = 10_000;
const DEBOUNCED_PERSIST_MS = 1_500;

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
    onTerminal = null,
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
    this.onTerminal = typeof onTerminal === 'function' ? onTerminal : null;
    this.onEvent = onEvent;
    this._terminalNotified = false;

    this.activeChildSessions = new Map(); // childId -> { nodeId, role, route, startedAt }
    this._heartbeatTimer = null;
    this._heartbeatInFlight = false;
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

    // Hydrate persisted per-node interventionsUsed, attemptedDigests, and critic-only resume flags
    for (const n of run?.graph?.nodes ?? []) {
      if (Number.isSafeInteger(n.interventionsUsed) && n.interventionsUsed > 0) {
        this.nodeInterventionsCount.set(n.id, n.interventionsUsed);
      }
      if (Array.isArray(n.attemptedDigests) && n.attemptedDigests.length > 0) {
        this.nodeAttemptedDigests.set(n.id, new Set(n.attemptedDigests));
      }
      if (n._resumeCriticOnly) {
        this.nodeResumeCriticOnly.add(n.id);
        delete n._resumeCriticOnly;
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
        ctx: this.ctx,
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

  _startLiveTelemetryHeartbeat(signal, intervalMs = LIVE_HEARTBEAT_INTERVAL_MS) {
    this._stopLiveTelemetryHeartbeat();
    const tick = async () => {
      if (this._heartbeatInFlight || signal?.aborted || this.run.status !== 'running') return;
      this._heartbeatInFlight = true;
      try {
        let dirty = false;

        // 1. Poll live token/USD projections of actively running child sessions
        const entries = [...this.activeChildSessions.entries()];
        if (entries.length > 0 && this.ctx) {
          await Promise.allSettled(entries.map(async ([childId, meta]) => {
            if (signal?.aborted) return;
            const m = await readChildSessionMetrics(this.ctx, childId, signal, meta.route).catch(() => null);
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
      } finally {
        this._heartbeatInFlight = false;
      }
    };

    const timer = setInterval(() => {
      void tick().catch(() => {});
    }, Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : LIVE_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    this._heartbeatTimer = timer;
  }

  _stopLiveTelemetryHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    this._heartbeatInFlight = false;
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

  _notifyTerminal() {
    if (this._terminalNotified) return;
    this._terminalNotified = true;
    const now = Date.now();
    this.run.telemetry = this.costTracker.snapshot();
    this.run.scorecard = this.computeScorecard();
    this.updateProgressSnapshot(now);
    this.run.updatedAt = now;
    try {
      this.onTerminal?.(this.run);
    } catch {
      // Non-fatal callback boundary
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
    let limitExceededStopReason = null;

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
            limitExceededStopReason = `Hard limit reached (${budget.reason})`;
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
      if (limitExceededStopReason) {
        this.run.status = 'partial';
        this.run.stopReason = limitExceededStopReason;
      } else if (this.run.status !== 'partial') {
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
      this._notifyTerminal();
      await this.persist();
      this.emit('run:updated', { run: this.run });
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
      this._notifyTerminal();
      await this.persist();
      this.emit('run:updated', { run: this.run });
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
    return await maybeRunFlowObserverCheckpoint(this, settledNode, runSignal);
  }

  async _spliceObserverStage(stageSpec, reasonSummary = '') {
    return await spliceObserverStage(this, stageSpec, reasonSummary);
  }

  async runSingleNode(node, runSignal) {
    return await executeSingleNode(this, node, runSignal);
  }

  async applyIntervention(node, decision, signal) {
    return await applyInterventionDecision(this, node, decision, signal);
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
