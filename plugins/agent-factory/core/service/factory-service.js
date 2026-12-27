import { randomUUID } from 'node:crypto';
import { FactoryUnavailableError, NotFoundError, ValidationError } from '../domain/errors.js';
import { extractBlueprintFromRun } from '../domain/blueprints.js';
import {
  AUTO_FAILOVER_POLICIES,
  LIMIT_MODES,
  normalizeSessionMode,
  sanitizeId,
} from '../domain/schemas.js';
import { estimateRunProgressAndEta, RunCostTracker } from '../execution/cost-tracker.js';
import { FailoverManager } from '../execution/failover-manager.js';
import { GraphRunController, normalizeOrphanedRunningState } from '../execution/graph-runtime.js';
import { appendLearning, normalizeQuotaLimitsSafe } from '../execution/runtime-helpers.js';
import { NarratorService } from '../execution/narrator-service.js';
import { IntakeEngine } from '../execution/intake-engine.js';
import { FlowObserver } from '../execution/flow-observer.js';
import { getOptionalService } from '../shared/cordis-utils.js';
import { listRunArtifacts as browseRunArtifacts, readRunArtifact as readRunArtifactFile } from '../workspace/artifact-browser.js';
import { FactoryJobs } from './jobs.js';
import { FactoryEventBus } from './event-bus.js';
import { RunParentAnchor, resolveWorkspaceCwd } from './parent-resolver.js';
import {
  applyNormalizedGraphEdit,
  ensureGitInitialized,
  inspectWorkspaceContext as inspectWorkspace,
  markPlanningStopped,
  pickExplicit,
  summarizeRunForList,
} from './run-helpers.js';
import {
  batchSwapPersistedRoutes,
  replanPersistedRun,
  restartPersistedRun,
  swapPersistedNodeRoute,
  updatePersistedRunLimits,
} from './run-mutations.js';

const VALID_AMBITION_MODES = new Set(['auto', 'standard', 'masterpiece']);
const DEFAULT_SESSION_KEY = '__default__';
const TERMINAL_RUN_STATUSES = new Set(['completed', 'blocked', 'failed', 'partial', 'stopped', 'cancelled']);
const MAX_SESSION_MODES = 200;
const MAX_ACTIVE_RUN_BY_SESSION = 200;
const MAX_RUN_EPOCHS = 500;

export class FactoryService {
  constructor({
    repository,
    catalogService,
    executor,
    orchestrator,
    narratorService = null,
    intakeEngine = null,
    flowObserver = null,
    jobs = null,
    ctx = null,
  }) {
    this.repository = repository;
    this.catalogService = catalogService;
    this.executor = executor;
    this.orchestrator = orchestrator;
    this.ctx = ctx;
    this.jobs = new FactoryJobs(ctx, jobs);
    this.narratorService = narratorService ?? new NarratorService(ctx, { catalogService });
    this.intakeEngine = intakeEngine ?? new IntakeEngine(ctx, { catalogService, narratorService: this.narratorService });
    this.flowObserver = flowObserver ?? new FlowObserver({ narratorService: this.narratorService, catalogService });
    this.failoverManager = new FailoverManager({ repository });
    this.eventBus = new FactoryEventBus();
    this.shutdown = new AbortController();
    this.requests = new Set();
    this.initialWrites = new Set();

    this.sessionModes = new Map(); // sessionId -> SessionModeConfig (bounded LRU <= 200)
    this.planningControllers = new Map(); // runId -> { abortController, promise, anchor, run, epoch }
    this.activeControllers = new Map(); // runId -> GraphRunController
    this.drainingControllers = new Map(); // runId -> GraphRunController (terminal, draining background tasks/learnings)
    this.activeAnchors = new Map(); // runId -> RunParentAnchor
    this.activePromises = new Map(); // runId -> Promise
    this.runEpochs = new Map(); // runId -> monotonic generation counter (bounded LRU <= 500)
    this.activeRunBySession = new Map(); // sessionId -> runId (bounded LRU <= 200)
    this._replanningRuns = new Set();
    this.prunedRoots = new Set();

    this._reconcileOrphanedRuns();
  }

  _reconcileOrphanedRuns() {
    try {
      const persisted = this.repository?.listRuns?.({ limit: 100 }) ?? [];
      const now = Date.now();
      for (const run of persisted) {
        if (!run?.id) continue;
        if (this.activeControllers.has(run.id) || this.planningControllers.has(run.id)) continue;
        if (run.status === 'running' || run.status === 'planning') {
          run.status = 'stopped';
          run.stopReason = run.stopReason || 'Host restarted while run was active';
          run.endedAt = run.endedAt ?? now;
          run.updatedAt = now;
          normalizeOrphanedRunningState(run, 'cancelled', now);
          run.progress = estimateRunProgressAndEta?.(run, now) ?? run.progress;
          Promise.resolve(this.repository.saveRun(run)).catch(() => {});
        }
      }
    } catch {
      // Best-effort startup reconciliation
    }
  }

  _rememberBoundedMap(map, key, value, max = 200, isPinned = null) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size <= max) return;
    for (const candidate of [...map.keys()]) {
      if (map.size <= max) break;
      if (candidate === key || isPinned?.(candidate, map.get(candidate))) continue;
      map.delete(candidate);
    }
  }

  _pruneCompletedSessionMapping(runId) {
    for (const [sid, mappedId] of this.activeRunBySession.entries()) {
      if (mappedId === runId && this.activeRunBySession.size > MAX_ACTIVE_RUN_BY_SESSION) {
        this.activeRunBySession.delete(sid);
      }
    }
  }

  _nextRunEpoch(runId) {
    const next = (this.runEpochs.get(runId) ?? 0) + 1;
    this._rememberBoundedMap(
      this.runEpochs,
      runId,
      next,
      MAX_RUN_EPOCHS,
      id => this.activeControllers.has(id) || this.planningControllers.has(id) || this.activePromises.has(id),
    );
    return next;
  }

  _isCurrentEpoch(runId, epoch) {
    return this.runEpochs.get(runId) === epoch;
  }

  getSettings() {
    return this.repository.getSettings();
  }

  async updateSettings(patch) {
    const next = await this.repository.saveSettings(patch);
    this.eventBus.publish('settings:updated', { settings: next });
    return next;
  }

  getSessionMode(sessionId, { includeDefaults = true } = {}) {
    const key = sessionId || DEFAULT_SESSION_KEY;
    const stored = this.sessionModes.get(key) ?? this.sessionModes.get(DEFAULT_SESSION_KEY);
    if (!includeDefaults) return stored ? structuredClone(stored) : null;
    return normalizeSessionMode(stored, this.getSettings());
  }

  isSessionArmed(sessionId) {
    return this.getSessionMode(sessionId).armed === true;
  }

  setSessionMode(sessionId, patch = {}) {
    const settings = this.getSettings();
    const key = sessionId || DEFAULT_SESSION_KEY;
    const prev = this.getSessionMode(key);
    const merged = normalizeSessionMode({
      ...prev,
      ...patch,
      roleOverrides: patch.roleOverrides !== undefined ? patch.roleOverrides : prev.roleOverrides,
      providerQuotaLimits: patch.providerQuotaLimits !== undefined ? patch.providerQuotaLimits : prev.providerQuotaLimits,
    }, settings);
    this._rememberBoundedMap(this.sessionModes, key, merged, MAX_SESSION_MODES);
    if (!sessionId) this._rememberBoundedMap(this.sessionModes, DEFAULT_SESSION_KEY, merged, MAX_SESSION_MODES);
    this.eventBus.publish('session-mode:updated', { sessionId: key, mode: merged });
    return merged;
  }

  _getLiveActiveController(runId) {
    const ctrl = this.activeControllers.get(runId);
    if (!ctrl) return null;
    if (TERMINAL_RUN_STATUSES.has(ctrl.run?.status)) {
      this.activeControllers.delete(runId);
      this.drainingControllers.set(runId, ctrl);
      this._pruneCompletedSessionMapping(runId);
      return null;
    }
    return ctrl;
  }

  async _waitForDrainingRun(runId) {
    if (this.planningControllers.has(runId) || this._getLiveActiveController(runId)) return;
    const drainingPromise = this.activePromises.get(runId);
    if (drainingPromise) {
      await drainingPromise.catch(() => {});
    }
    await this.jobs.drain(runId);
  }

  listRuns(filter = {}) {
    const stored = this.repository.listRuns(filter);
    return stored.map((r) => {
      const live = this.activeControllers.get(r.id)?.run
        ?? this.planningControllers.get(r.id)?.run
        ?? this.drainingControllers.get(r.id)?.run;
      return live ? structuredClone(live) : r;
    });
  }

  getRun(runId) {
    const live = this.activeControllers.get(runId)?.run
      ?? this.planningControllers.get(runId)?.run
      ?? this.drainingControllers.get(runId)?.run;
    if (live) return structuredClone(live);
    return this.repository.getRun(runId);
  }

  getActiveRunForSession(sessionId) {
    if (sessionId) {
      const mappedId = this.activeRunBySession.get(sessionId);
      if (mappedId) {
        const run = this.getRun(mappedId);
        if (run?.sessionId === sessionId) return run;
      }
      const sessionRuns = this.listRuns({ sessionId, limit: 1 });
      return sessionRuns[0] ?? null;
    }
    const active = [...this.activeControllers.values()].at(-1)?.run;
    if (active) return structuredClone(active);
    const planning = [...this.planningControllers.values()].at(-1)?.run;
    if (planning) return structuredClone(planning);
    return this.listRuns({ limit: 1 })[0] ?? null;
  }

  listBlueprints() {
    return this.repository.listBlueprints();
  }

  getBlueprint(id) {
    return this.repository.getBlueprint(id);
  }

  async saveBlueprint(raw) {
    if (!raw || typeof raw !== 'object' || !String(raw.name ?? '').trim()) {
      throw new ValidationError('Blueprint requires a non-empty name');
    }
    const now = new Date().toISOString();
    const id = raw.id && !String(raw.id).startsWith('builtin:')
      ? sanitizeId(raw.id, `user-${Date.now().toString(36)}`)
      : `user-${sanitizeId(raw.name, 'blueprint')}-${Date.now().toString(36)}`;
    const existing = this.repository.getBlueprint(id);
    const bp = {
      id,
      name: String(raw.name).trim().slice(0, 120),
      description: String(raw.description ?? '').trim().slice(0, 600),
      category: String(raw.category ?? 'custom').trim().slice(0, 40),
      workspaceKind: ['git', 'artifact', 'hybrid'].includes(raw.workspaceKind) ? raw.workspaceKind : 'git',
      builtIn: false,
      tags: Array.isArray(raw.tags) ? raw.tags.map(String).slice(0, 10) : [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      graphTemplate: raw.graphTemplate,
    };
    const saved = await this.repository.saveBlueprint(bp);
    this.eventBus.publish('blueprint:updated', { blueprint: saved });
    return saved;
  }

  async saveRunAsBlueprint(runId, meta = {}) {
    const run = this.getRun(runId);
    if (!run) throw new NotFoundError(`Run "${runId}" not found`);
    const bp = extractBlueprintFromRun(run, meta);
    const saved = await this.repository.saveBlueprint(bp);
    this.eventBus.publish('blueprint:updated', { blueprint: saved });
    return saved;
  }

  async deleteBlueprint(id) {
    if (String(id).startsWith('builtin:')) {
      throw new ValidationError('Built-in blueprints cannot be deleted');
    }
    const ok = await this.repository.deleteBlueprint(id);
    this.eventBus.publish('blueprint:deleted', { id });
    return ok;
  }

  async inspectWorkspaceContext(cwd, signal) {
    return await inspectWorkspace(this, cwd, signal);
  }

  async _ensureGitInitialized(targetDir, signal) {
    return await ensureGitInitialized(targetDir, signal);
  }

  async startIntake({
    sessionId = null,
    cwd = null,
    objective,
    ambitionMode = 'auto',
    blueprintId = null,
    lang = null,
    signal = null,
  } = {}) {
    const settings = this.getSettings();
    const resolvedCwd = await resolveWorkspaceCwd(this.ctx, { explicitCwd: cwd, sessionId, signal });
    const workspaceContext = await this.inspectWorkspaceContext(resolvedCwd, signal);
    return await this.intakeEngine.startIntake({
      sessionId,
      cwd: resolvedCwd,
      objective,
      ambitionMode,
      blueprintId,
      lang,
      workspaceContext,
      settings,
      signal,
    });
  }

  async replyIntake(intakeId, body = {}, signal = null) {
    const settings = this.getSettings();
    return await this.intakeEngine.replyIntake(intakeId, {
      userMessage: body.userMessage ?? body.message ?? '',
      controlValues: body.controlValues ?? null,
      ambitionMode: body.ambitionMode ?? null,
      blueprintId: body.blueprintId,
      lang: body.lang ?? null,
      settings,
      signal,
    });
  }

  finalizeIntake(intakeId, body = {}) {
    return this.intakeEngine.finalizeIntake(intakeId, {
      controlValues: body.controlValues ?? null,
      ambitionMode: body.ambitionMode ?? null,
      blueprintId: body.blueprintId,
      userNotes: body.userNotes ?? '',
    });
  }

  getIntake(intakeId) {
    return this.intakeEngine.getIntake(intakeId);
  }

  async listRunArtifacts(runId, opts = {}) {
    const run = this.getRun(runId);
    if (!run) throw new NotFoundError(`Factory run "${runId}" not found`);
    return await browseRunArtifacts(run, opts);
  }

  async readRunArtifact(runId, relPath, opts = {}) {
    const run = this.getRun(runId);
    if (!run) throw new NotFoundError(`Factory run "${runId}" not found`);
    return await readRunArtifactFile(run, relPath, opts);
  }

  async startOrchestratedRun({
    sessionId = null,
    parent = null,
    cwd = null,
    targetWorkspaceRoot = null,
    initGitTarget = false,
    autoFailoverPolicy = null,
    objective,
    criteria = [],
    qualityPreset = null,
    ambitionMode = null,
    intakeId = null,
    intakeContract = null,
    approvalMode = null,
    blueprintId = null,
    limitMode = null,
    budgetUsd = null,
    maxTokens = null,
    providerQuotaLimits = null,
    useWorktrees = null,
    roleOverrides = null,
    awaitCompletion = true,
    signal,
  }) {
    this.shutdown.signal.throwIfAborted();
    const cleanObjective = String(objective ?? '').trim();
    if (!cleanObjective) throw new ValidationError('Provide a non-empty task objective for Agent Factory');
    if (cleanObjective.length > 32_000) {
      throw new ValidationError('Task objective exceeds maximum length (32000 characters)');
    }

    let resolvedIntakeContract = intakeContract && typeof intakeContract === 'object'
      ? structuredClone(intakeContract)
      : null;
    if (!resolvedIntakeContract && intakeId && this.intakeEngine) {
      const intakeState = this.intakeEngine.getIntake(intakeId);
      if (intakeState) {
        resolvedIntakeContract = intakeState.finalized && intakeState.contract
          ? structuredClone(intakeState.contract)
          : this.intakeEngine.finalizeIntake(intakeId).contract;
      }
    }

    const settings = this.getSettings();
    const sessionMode = this.getSessionMode(sessionId);
    const requestedPreset = pickExplicit(qualityPreset, sessionMode.qualityPreset, settings.defaultQualityPreset);
    const resolvedPreset = ['fast', 'balanced', 'max'].includes(requestedPreset) ? requestedPreset : 'balanced';
    const rawAmbition = pickExplicit(
      ambitionMode,
      resolvedIntakeContract?.ambitionMode,
      sessionMode.ambitionMode,
      settings.defaultAmbitionMode,
    );
    const resolvedAmbition = VALID_AMBITION_MODES.has(rawAmbition) ? rawAmbition : 'auto';
    const requestedApproval = pickExplicit(approvalMode, sessionMode.approvalMode, settings.defaultApprovalMode);
    const resolvedApproval = ['review', 'auto'].includes(requestedApproval) ? requestedApproval : 'review';
    const resolvedBlueprintId = blueprintId !== undefined
      ? blueprintId
      : (resolvedIntakeContract?.blueprintId ?? sessionMode.blueprintId);

    const requestedLimitMode = pickExplicit(limitMode, sessionMode.limitMode, settings.defaultLimitMode);
    const resolvedLimitMode = LIMIT_MODES.includes(requestedLimitMode) ? requestedLimitMode : 'none';
    const rawBudgetUsd = pickExplicit(budgetUsd, sessionMode.budgetUsd, settings.defaultBudgetUsd);
    const resolvedBudgetUsd = rawBudgetUsd !== null && Number.isFinite(Number(rawBudgetUsd)) ? Number(rawBudgetUsd) : null;
    const rawMaxTokens = pickExplicit(maxTokens, sessionMode.maxTokens, settings.defaultMaxTokens);
    const resolvedMaxTokens = rawMaxTokens !== null && Number.isFinite(Number(rawMaxTokens)) ? Number(rawMaxTokens) : null;
    const resolvedProviderQuotaLimits = providerQuotaLimits !== null && providerQuotaLimits !== undefined
      ? normalizeQuotaLimitsSafe(providerQuotaLimits)
      : (sessionMode.providerQuotaLimits !== null && sessionMode.providerQuotaLimits !== undefined
        ? normalizeQuotaLimitsSafe(sessionMode.providerQuotaLimits)
        : normalizeQuotaLimitsSafe(settings.providerQuotaLimits));

    const resolvedWorktrees = typeof useWorktrees === 'boolean' ? useWorktrees : sessionMode.useWorktrees;
    const rawOverrides = roleOverrides && typeof roleOverrides === 'object' && !Array.isArray(roleOverrides) ? roleOverrides : {};
    const mergedOverrides = normalizeSessionMode({
      ...sessionMode,
      roleOverrides: { ...(sessionMode.roleOverrides ?? {}), ...rawOverrides },
    }, settings).roleOverrides ?? {};
    const blueprint = resolvedBlueprintId ? this.getBlueprint(resolvedBlueprintId) : null;

    const runId = `af-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const now = Date.now();
    const explicitTargetDir = pickExplicit(targetWorkspaceRoot, cwd, sessionMode.targetWorkspaceRoot);
    const initialCwd = typeof explicitTargetDir === 'string' && explicitTargetDir.trim() ? explicitTargetDir.trim() : null;
    const resolvedInitGitTarget = typeof initGitTarget === 'boolean' ? initGitTarget : Boolean(sessionMode.initGitTarget);
    const resolvedFailoverPolicy = AUTO_FAILOVER_POLICIES.includes(autoFailoverPolicy)
      ? autoFailoverPolicy
      : (AUTO_FAILOVER_POLICIES.includes(settings.autoFailoverPolicy) ? settings.autoFailoverPolicy : 'equivalent-only');

    const run = {
      id: runId,
      sessionId,
      shortTitle: null,
      objective: cleanObjective,
      criteria: Array.isArray(criteria)
        ? criteria.map(c => String(c ?? '').trim().slice(0, 1000)).filter(Boolean).slice(0, 32)
        : [],
      status: 'planning',
      qualityPreset: resolvedPreset,
      ambitionMode: resolvedAmbition,
      intakeId: intakeId ?? resolvedIntakeContract?.intakeId ?? null,
      intakeContract: resolvedIntakeContract,
      approvalMode: resolvedApproval,
      blueprintId: blueprint?.id ?? null,
      blueprintName: blueprint?.name ?? null,
      limitMode: resolvedLimitMode,
      budgetUsd: resolvedBudgetUsd,
      maxTokens: resolvedMaxTokens,
      providerQuotaLimits: resolvedProviderQuotaLimits,
      autoFailoverPolicy: resolvedFailoverPolicy,
      useWorktrees: resolvedWorktrees,
      initGitTarget: resolvedInitGitTarget,
      sessionOverrides: mergedOverrides,
      workspaceRoot: initialCwd,
      targetWorkspaceRoot: initialCwd,
      workspaceContext: null,
      planRationale: '',
      planProgress: {
        stage: 'inspecting_workspace',
        percent: 10,
        message: 'Analyzing workspace context…',
        startedAt: now,
        updatedAt: now,
        plannerRoute: null,
        taskDomain: null,
      },
      planMeta: {
        usedFallback: false,
        plannerError: null,
        plannerRoute: null,
        taskDomain: null,
        synthesizedAt: null,
      },
      progress: null,
      graph: null,
      digest: null,
      memory: null,
      observerCheckpoints: [],
      telemetry: null,
      scorecard: null,
      interventions: [],
      incidents: [],
      timeline: [],
      pendingQuestions: [],
      artifactsDir: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      approvedAt: null,
      endedAt: null,
      stopReason: null,
    };

    run.progress = estimateRunProgressAndEta?.(run, now) ?? null;

    const start = async ({ parent: owner = parent, signal: jobSignal } = {}) => {
      this.shutdown.signal.throwIfAborted();
      const committed = Promise.withResolvers();
      this.initialWrites.add(committed.promise);
      try {
        await this.repository.saveRun(run);
        if (this.shutdown.signal.aborted) {
          const reason = this.shutdown.signal.reason;
          markPlanningStopped(run, reason.message);
          await this.repository.saveRun(run);
          throw reason;
        }
      } finally {
        this.initialWrites.delete(committed.promise);
        committed.resolve();
      }
      if (sessionId) this._rememberBoundedMap(this.activeRunBySession, sessionId, runId, MAX_ACTIVE_RUN_BY_SESSION);
      this.eventBus.publish('run:created', { run, autoOpenRightbar: settings.autoOpenRightbar });
      return this._startPlanAndExecute(run, {
        explicitCwd: initialCwd,
        parent: owner,
        blueprint,
        settings,
        awaitCompletion,
        callerSignal: awaitCompletion ? signal : jobSignal,
      });
    };
    return awaitCompletion ? start() : this.jobs.launch(run, start);
  }

  async _startPlanAndExecute(run, { explicitCwd = null, parent = null, blueprint = null, settings, awaitCompletion = false, callerSignal = null }) {
    const runId = run.id;
    const sessionId = run.sessionId;
    const epoch = this._nextRunEpoch(runId);
    const runAbort = new AbortController();
    const planSignal = AbortSignal.any([this.shutdown.signal, runAbort.signal, ...(callerSignal ? [callerSignal] : [])]);

    const anchor = new RunParentAnchor({
      ctx: this.ctx,
      runId,
      sessionId,
      initialParent: parent,
      cwd: run.workspaceRoot,
      defaultSelection: this.catalogService?.currentDefaultSelection?.() ?? null,
    });

    const planningEntry = { abortController: runAbort, promise: null, anchor, run, epoch };
    this.planningControllers.set(runId, planningEntry);

    const safePersist = async (targetRun) => {
      if (!this._isCurrentEpoch(runId, epoch)) return;
      await this.repository.saveRun(targetRun);
    };

    const safePublish = (type, payload) => {
      if (!this._isCurrentEpoch(runId, epoch)) return;
      this.eventBus.publish(type, payload);
    };

    const emitPlanProgress = (patch) => {
      if (planSignal.aborted || !this._isCurrentEpoch(runId, epoch)) return;
      const ts = Date.now();
      run.planProgress = {
        ...(run.planProgress ?? { startedAt: run.createdAt ?? ts }),
        ...patch,
        updatedAt: ts,
      };
      run.progress = estimateRunProgressAndEta?.(run, ts) ?? run.progress;
      run.updatedAt = ts;
      safePublish('plan:progress', {
        runId,
        sessionId,
        ...run.planProgress,
      });
    };

    const planAndExecute = async () => {
      let controller = null;
      try {
        planSignal.throwIfAborted();
        emitPlanProgress({
          stage: 'inspecting_workspace',
          percent: 15,
          message: 'Resolving workspace directory & repository checks…',
        });

        const resolvedCwd = await resolveWorkspaceCwd(this.ctx, {
          explicitCwd: explicitCwd ?? run.targetWorkspaceRoot ?? run.workspaceRoot,
          parent,
          sessionId,
          signal: planSignal,
        });
        if (run.initGitTarget && resolvedCwd) {
          await this._ensureGitInitialized(resolvedCwd, planSignal);
        }
        anchor.cwd = resolvedCwd;

        const workspaceContext = await this.inspectWorkspaceContext(resolvedCwd, planSignal);
        planSignal.throwIfAborted();

        run.workspaceRoot = workspaceContext.gitRoot ?? resolvedCwd;
        run.targetWorkspaceRoot = run.targetWorkspaceRoot ?? resolvedCwd;
        run.workspaceContext = workspaceContext;
        anchor.cwd = run.workspaceRoot;
        await safePersist(run);
        planSignal.throwIfAborted();

        const initialQuotaOverview = this.catalogService?.getQuotaService?.()?.getOverview?.() ?? null;
        const planCostTracker = new RunCostTracker({
          limitMode: run.limitMode,
          budgetUsd: run.budgetUsd,
          maxTokens: run.maxTokens,
          providerQuotaLimits: run.providerQuotaLimits,
          initialQuotaOverview,
          initialTelemetry: run.telemetry ?? null,
          ctx: this.ctx,
        });

        const detectedCapabilities = run.intakeContract?.detectedCapabilities
          ?? this.intakeEngine?.probeEnvironmentCapabilities?.(workspaceContext, null)
          ?? null;
        const {
          graph,
          rationale,
          catalog,
          usedFallback = false,
          plannerError = null,
          plannerRoute = null,
          taskDomain = null,
        } = await this.orchestrator.synthesizePlan({
          objective: run.objective,
          criteria: run.criteria,
          workspaceContext,
          blueprint,
          qualityPreset: run.qualityPreset,
          ambitionMode: run.ambitionMode ?? 'auto',
          intakeContract: run.intakeContract ?? null,
          detectedCapabilities,
          sessionOverrides: run.sessionOverrides,
          providerQuotaLimits: run.providerQuotaLimits,
          settings,
          parent,
          resolveParent: () => anchor.resolveParent(),
          cwd: run.workspaceRoot ?? process.cwd(),
          costTracker: planCostTracker,
          onEvent: (type, payload) => {
            if (!this._isCurrentEpoch(runId, epoch)) return;
            if (type === 'plan:progress') {
              emitPlanProgress(payload);
            } else {
              safePublish(type, { runId, sessionId, ...payload });
            }
          },
          onChildStarted: (childId, label) => {
            this.narratorService?.renameChildSession?.(childId, label, settings);
          },
          signal: planSignal,
          useWorktrees: run.useWorktrees,
        });

        planSignal.throwIfAborted();

        const synthesizedAt = Date.now();
        run.graph = graph;
        run.planRationale = rationale;
        run.telemetry = planCostTracker.snapshot();
        run.planMeta = {
          usedFallback: Boolean(usedFallback),
          plannerError: plannerError ?? null,
          plannerRoute: plannerRoute ?? null,
          taskDomain: taskDomain ?? null,
          detectedCapabilities,
          synthesizedAt,
        };
        emitPlanProgress({
          stage: 'ready',
          percent: 100,
          message: usedFallback
            ? `Fallback topology ready (${graph.nodes.length} nodes).`
            : `Plan ready (${graph.nodes.length} nodes).`,
          plannerRoute: plannerRoute ?? null,
          taskDomain: taskDomain ?? null,
        });

        if (run.approvalMode === 'review' && !run.approvedAt) {
          run.status = 'awaiting-approval';
        }
        run.progress = estimateRunProgressAndEta?.(run, Date.now()) ?? run.progress;

        const latestQuotaOverview = this.catalogService?.getQuotaService?.()?.getOverview?.() ?? initialQuotaOverview;
        controller = new GraphRunController({
          run,
          workspaceRoot: run.workspaceRoot,
          isGitRepo: workspaceContext.isGitRepo,
          catalog,
          catalogService: this.catalogService,
          orchestrator: this.orchestrator,
          executor: this.executor,
          failoverManager: this.failoverManager,
          narratorService: this.narratorService,
          flowObserver: this.flowObserver,
          ctx: this.ctx,
          parent,
          resolveParent: () => anchor.resolveParent(),
          limitMode: run.limitMode,
          providerQuotaLimits: run.providerQuotaLimits,
          initialQuotaOverview: latestQuotaOverview,
          initialCostTracker: planCostTracker,
          settings,
          onTerminal: (r) => {
            if (TERMINAL_RUN_STATUSES.has(r?.status) && controller && this.activeControllers.get(runId) === controller) {
              this.activeControllers.delete(runId);
              this.drainingControllers.set(runId, controller);
              this._pruneCompletedSessionMapping(runId);
            }
          },
          onPersist: async r => {
            if (TERMINAL_RUN_STATUSES.has(r?.status) && controller && this.activeControllers.get(runId) === controller) {
              this.activeControllers.delete(runId);
              this.drainingControllers.set(runId, controller);
              this._pruneCompletedSessionMapping(runId);
            }
            await safePersist(r);
          },
          onEvent: (type, payload) => safePublish(type, payload),
        });

        if (!this._isCurrentEpoch(runId, epoch)) {
          return run;
        }

        this.activeControllers.set(runId, controller);
        this.activeAnchors.set(runId, anchor);
        if (this.planningControllers.get(runId) === planningEntry) {
          this.planningControllers.delete(runId);
        }
        await safePersist(run);
        safePublish('run:planned', { run, autoOpenRightbar: settings.autoOpenRightbar });

        if (this.narratorService && settings?.enableAutoSessionRename !== false) {
          const renameSignal = AbortSignal.any([planSignal, controller.narrationAbortController.signal]);
          const renameTask = this.narratorService.renameSessionForRun({
            sessionId: run.sessionId,
            parent,
            preferredTitle: run.graph?.title || '',
            objective: run.objective,
            lang: /[а-яё]/i.test(run.objective) ? 'ru' : 'en',
            catalog,
            settings,
            signal: renameSignal,
          }).then(async ({ title }) => {
            if (!title || renameSignal.aborted || !this._isCurrentEpoch(runId, epoch)) return;
            run.shortTitle = title;
            await safePersist(run).catch(() => {});
            safePublish('run:updated', { run });
          }).catch(() => {});
          controller.backgroundTasks.add(renameTask);
          renameTask.finally(() => controller.backgroundTasks.delete(renameTask));
        }

        return await controller.execute(planSignal);
      } catch (error) {
        if (!controller) {
          if (this.planningControllers.get(runId) === planningEntry) {
            this.planningControllers.delete(runId);
          }
          if (this._isCurrentEpoch(runId, epoch)) {
            if (runAbort.signal.aborted || planSignal.aborted) {
              run.status = 'stopped';
              run.stopReason = run.stopReason || error?.message || 'Stopped during planning';
            } else {
              run.status = 'failed';
              run.stopReason = error?.message ?? String(error);
            }
            const nowTs = Date.now();
            run.planProgress = {
              ...(run.planProgress ?? {}),
              stage: run.status === 'stopped' ? 'stopped' : 'failed',
              message: run.stopReason,
              updatedAt: nowTs,
            };
            run.endedAt = nowTs;
            run.updatedAt = nowTs;
            run.progress = estimateRunProgressAndEta?.(run, nowTs) ?? run.progress;
            await safePersist(run).catch(() => {});
            safePublish('run:updated', { run });
          }
          if (awaitCompletion) throw error;
          return run;
        }
        throw error;
      } finally {
        if (this.planningControllers.get(runId) === planningEntry) {
          this.planningControllers.delete(runId);
        }
        if (controller && this.activeControllers.get(runId) === controller) {
          this.activeControllers.delete(runId);
        }
        if (controller && this.drainingControllers.get(runId) === controller) {
          this.drainingControllers.delete(runId);
        }
        if (this.activeAnchors.get(runId) === anchor) {
          this.activeAnchors.delete(runId);
        }
        this._pruneCompletedSessionMapping(runId);
        await anchor.dispose().catch(() => {});
        if (this.activePromises.get(runId) === pipelinePromise) {
          this.activePromises.delete(runId);
        }
      }
    };

    const pipelinePromise = Promise.resolve().then(planAndExecute);
    planningEntry.promise = pipelinePromise;
    this.activePromises.set(runId, pipelinePromise);

    if (!awaitCompletion) {
      pipelinePromise.catch(() => {});
      return { snapshot: structuredClone(run), finished: pipelinePromise };
    }

    const finished = await pipelinePromise;
    return structuredClone(finished);
  }

  async _launchControllerForRun(run, { initialHints = null, resumeCriticOnlyNodes = null, parent = null, signal } = {}) {
    const runId = run.id;
    const epoch = this._nextRunEpoch(runId);
    const settings = this.getSettings();
    const resolvedCwd = await resolveWorkspaceCwd(this.ctx, {
      explicitCwd: run.workspaceRoot,
      signal,
      sessionId: run.sessionId,
    });
    if (!run.workspaceContext) {
      run.workspaceContext = await this.inspectWorkspaceContext(resolvedCwd, signal);
      run.workspaceRoot = run.workspaceContext.gitRoot ?? resolvedCwd;
    } else if (!run.workspaceRoot) {
      run.workspaceRoot = run.workspaceContext.gitRoot ?? resolvedCwd;
    }

    const catalog = await this.catalogService.listCatalog({
      benchmarkOverrides: settings.benchmarkOverrides,
    }).catch(() => ({ defaultSelection: null, quotaConnected: false, quotaProviders: [], providers: [], models: [] }));

    signal?.throwIfAborted();
    const anchor = new RunParentAnchor({
      ctx: this.ctx,
      runId,
      sessionId: run.sessionId,
      initialParent: parent,
      cwd: run.workspaceRoot,
      defaultSelection: catalog.defaultSelection ?? this.catalogService?.currentDefaultSelection?.() ?? null,
    });

    const safePersist = async (targetRun) => {
      if (!this._isCurrentEpoch(runId, epoch)) return;
      await this.repository.saveRun(targetRun);
    };
    const safePublish = (type, payload) => {
      if (!this._isCurrentEpoch(runId, epoch)) return;
      this.eventBus.publish(type, payload);
    };

    const initialQuotaOverview = this.catalogService?.getQuotaService?.()?.getOverview?.() ?? null;
    let controller;
    controller = new GraphRunController({
      run,
      workspaceRoot: run.workspaceRoot,
      isGitRepo: Boolean(run.workspaceContext?.isGitRepo),
      catalog,
      catalogService: this.catalogService,
      orchestrator: this.orchestrator,
      executor: this.executor,
      failoverManager: this.failoverManager,
      narratorService: this.narratorService,
      flowObserver: this.flowObserver,
      ctx: this.ctx,
      parent,
      resolveParent: () => anchor.resolveParent(),
      limitMode: run.limitMode ?? settings.defaultLimitMode,
      providerQuotaLimits: run.providerQuotaLimits ?? settings.providerQuotaLimits,
      initialQuotaOverview,
      initialTelemetry: run.telemetry ?? null,
      settings,
      onTerminal: (r) => {
        if (TERMINAL_RUN_STATUSES.has(r?.status) && this.activeControllers.get(runId) === controller) {
          this.activeControllers.delete(runId);
          this.drainingControllers.set(runId, controller);
          this._pruneCompletedSessionMapping(runId);
        }
      },
      onPersist: async r => {
        if (TERMINAL_RUN_STATUSES.has(r?.status) && this.activeControllers.get(runId) === controller) {
          this.activeControllers.delete(runId);
          this.drainingControllers.set(runId, controller);
          this._pruneCompletedSessionMapping(runId);
        }
        await safePersist(r);
      },
      onEvent: (type, payload) => safePublish(type, payload),
    });

    if (initialHints && typeof initialHints === 'object') {
      for (const [nid, list] of Object.entries(initialHints)) {
        if (Array.isArray(list) && list.length > 0) {
          controller.nodeHints.set(nid, [...list]);
        }
      }
    }
    if (Array.isArray(resumeCriticOnlyNodes)) {
      for (const nid of resumeCriticOnlyNodes) {
        if (nid) controller.nodeResumeCriticOnly.add(nid);
      }
    }

    this.activeControllers.set(runId, controller);
    this.activeAnchors.set(runId, anchor);
    if (run.sessionId) this._rememberBoundedMap(this.activeRunBySession, run.sessionId, runId, MAX_ACTIVE_RUN_BY_SESSION);

    run.updatedAt = Date.now();
    const launch = async () => {
      await safePersist(run);
      safePublish('run:updated', { run });
      return { snapshot: structuredClone(run), finished: controller.execute(signal) };
    };
    const started = launch();
    const execPromise = started.then(({ finished }) => finished).finally(async () => {
      if (this.activeControllers.get(runId) === controller) {
        this.activeControllers.delete(runId);
      }
      if (this.drainingControllers.get(runId) === controller) {
        this.drainingControllers.delete(runId);
      }
      if (this.activeAnchors.get(runId) === anchor) {
        this.activeAnchors.delete(runId);
      }
      this._pruneCompletedSessionMapping(runId);
      await anchor.dispose().catch(() => {});
      if (this.activePromises.get(runId) === execPromise) {
        this.activePromises.delete(runId);
      }
    });
    this.activePromises.set(runId, execPromise);
    execPromise.catch(() => {});

    return { snapshot: (await started).snapshot, finished: execPromise };
  }

  requireActiveController(runId) {
    const controller = this._getLiveActiveController(runId);
    if (!controller) {
      const existing = this.getRun(runId);
      if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
      throw new ValidationError(`Factory run "${runId}" is not active (status: ${existing.status})`);
    }
    return controller;
  }

  async restartRun(runId, { mode = 'retry_failed', nodeIds = null, hint = '', approvalMode = null, routeOverride = null, toolCall } = {}) {
    if (!['retry_failed', 'from_scratch'].includes(mode)) {
      throw new ValidationError(`Unsupported restart mode "${mode}"`);
    }

    const exists = this.getRun(runId);
    if (!exists) throw new NotFoundError(`Factory run "${runId}" not found`);

    if (this.planningControllers.has(runId) || this._getLiveActiveController(runId)) {
      const prevPromise = this.activePromises.get(runId);
      await this.stopRun(runId, 'Restarting run');
      if (prevPromise) {
        await prevPromise.catch(() => {});
      }
      await this.jobs.drain(runId);
    } else {
      await this._waitForDrainingRun(runId);
    }
    const run = this.repository.getRun(runId);
    if (!run) throw new NotFoundError(`Factory run "${runId}" not found`);

    return this.jobs.launch(run, ({ parent, signal }) =>
      restartPersistedRun(this, run, { mode, nodeIds, hint, approvalMode, routeOverride, parent, signal }), toolCall);
  }

  async approveRun(runId, editedGraph = null, toolCall) {
    const ctrl = this._getLiveActiveController(runId);
    if (ctrl) {
      const approved = await ctrl.approve(editedGraph);
      if (!approved) {
        throw new ValidationError(`Factory run "${runId}" is not awaiting approval (status: ${ctrl.run.status})`);
      }
      return structuredClone(ctrl.run);
    }
    await this._waitForDrainingRun(runId);
    const existing = this.repository.getRun(runId);
    if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
    if (existing.status !== 'awaiting-approval') {
      throw new ValidationError(`Factory run "${runId}" is not awaiting approval (status: ${existing.status})`);
    }
    const settings = this.getSettings();
    if (editedGraph) {
      applyNormalizedGraphEdit(existing, editedGraph, settings);
    }
    existing.approvedAt = Date.now();
    existing.status = 'running';
    return this.jobs.launch(existing, options => this._launchControllerForRun(existing, options), toolCall);
  }

  async editRunPlan(runId, nextGraph) {
    const ctrl = this._getLiveActiveController(runId);
    if (ctrl) {
      await ctrl.editPlan(nextGraph);
      return structuredClone(ctrl.run);
    }
    await this._waitForDrainingRun(runId);
    const existing = this.repository.getRun(runId);
    if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
    if (!['awaiting-approval', 'paused', 'blocked', 'failed', 'partial', 'stopped', 'cancelled'].includes(existing.status)) {
      throw new ValidationError(`Cannot edit graph while run status is "${existing.status}"`);
    }
    const settings = this.getSettings();
    applyNormalizedGraphEdit(existing, nextGraph, settings);
    await this.repository.saveRun(existing);
    this.eventBus.publish('graph:mutated', { runId, sessionId: existing.sessionId, graph: existing.graph, reason: 'user-edit' });
    this.eventBus.publish('run:updated', { run: existing });
    return structuredClone(existing);
  }

  async replanRun(runId, rawHint, signal) {
    const hint = String(rawHint ?? '').trim().slice(0, 2000);
    if (this._replanningRuns.has(runId)) {
      throw new ValidationError(`Run "${runId}" is already re-planning`);
    }
    this._replanningRuns.add(runId);
    try {
      const ctrl = this._getLiveActiveController(runId);
      if (ctrl) {
        await ctrl.replanWithHint(hint, signal);
        return structuredClone(ctrl.run);
      }
      await this._waitForDrainingRun(runId);
      return await replanPersistedRun(this, runId, hint, signal);
    } finally {
      this._replanningRuns.delete(runId);
    }
  }

  pauseRun(runId) {
    const ctrl = this.requireActiveController(runId);
    ctrl.pause();
    return structuredClone(ctrl.run);
  }

  async resumeRun(runId, toolCall) {
    const ctrl = this._getLiveActiveController(runId);
    if (ctrl) {
      ctrl.resume();
      return structuredClone(ctrl.run);
    }
    await this._waitForDrainingRun(runId);
    const existing = this.repository.getRun(runId);
    if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
    if (existing.status === 'paused') {
      return await this.restartRun(runId, { mode: 'retry_failed', toolCall });
    }
    throw new ValidationError(`Factory run "${runId}" is not paused or active (status: ${existing.status})`);
  }

  async stopRun(runId, reason = 'Stopped by user') {
    const planning = this.planningControllers.get(runId);
    if (planning) {
      markPlanningStopped(planning.run, reason);
      planning.abortController.abort(new Error(reason));
      await this.repository.saveRun(planning.run);
      this.eventBus.publish('run:updated', { run: planning.run });
      return structuredClone(planning.run);
    }

    const ctrl = this._getLiveActiveController(runId);
    if (ctrl) {
      ctrl.stop(reason);
      return structuredClone(ctrl.run);
    }

    const existing = this.getRun(runId);
    if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
    if (['planning', 'awaiting-approval', 'running', 'paused'].includes(existing.status)) {
      const nowTs = Date.now();
      existing.status = 'stopped';
      existing.stopReason = reason;
      existing.endedAt = nowTs;
      existing.updatedAt = nowTs;
      existing.progress = estimateRunProgressAndEta?.(existing, nowTs) ?? existing.progress;
      normalizeOrphanedRunningState(existing, 'cancelled', nowTs);
      await this.repository.saveRun(existing);
      this.eventBus.publish('run:updated', { run: existing });
      return structuredClone(existing);
    }
    throw new ValidationError(`Factory run "${runId}" is not active (status: ${existing.status})`);
  }

  async killRespawnNode(runId, nodeId, options = {}) {
    const ctrl = this._getLiveActiveController(runId);
    if (ctrl) {
      ctrl.killRespawnNode(nodeId, options);
      return structuredClone(ctrl.run);
    }
    await this._waitForDrainingRun(runId);
    const existing = this.repository.getRun(runId);
    if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
    if (['blocked', 'failed', 'stopped', 'cancelled', 'completed', 'partial'].includes(existing.status)) {
      return await this.restartRun(runId, {
        mode: 'retry_failed',
        nodeIds: [nodeId],
        hint: options.hint || '',
        toolCall: options.toolCall,
        routeOverride: options.route ? { [nodeId]: options.route } : null,
      });
    }
    throw new ValidationError(`Factory run "${runId}" is not active (status: ${existing.status})`);
  }

  async swapNodeRoute(runId, nodeId, route, options = {}) {
    const ctrl = this._getLiveActiveController(runId);
    if (ctrl) {
      ctrl.swapNodeRoute(nodeId, route, options);
      return structuredClone(ctrl.run);
    }
    await this._waitForDrainingRun(runId);
    return await swapPersistedNodeRoute(this, runId, nodeId, route, options);
  }

  async batchSwapRoutes(runId, updates = []) {
    const ctrl = this._getLiveActiveController(runId);
    if (ctrl) {
      const result = ctrl.batchSwapRoutes(updates);
      return { run: structuredClone(ctrl.run), ...result };
    }
    await this._waitForDrainingRun(runId);
    return await batchSwapPersistedRoutes(this, runId, updates);
  }

  async retryCriticOnly(runId, nodeId, { criticRoute = null, hint = '', toolCall } = {}) {
    const ctrl = this._getLiveActiveController(runId);
    if (ctrl) {
      ctrl.retryCriticOnly(nodeId, { criticRoute, hint });
      return structuredClone(ctrl.run);
    }
    await this._waitForDrainingRun(runId);
    const existing = this.repository.getRun(runId);
    if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
    const node = existing.graph?.nodes?.find(n => n.id === nodeId);
    if (!node) throw new ValidationError(`Unknown node "${nodeId}"`);
    if (!node.ralph?.enabled) {
      throw new ValidationError(`Stage "${node.title || nodeId}" does not have a blind critic stage`);
    }
    if (criticRoute) {
      await this.swapNodeRoute(runId, nodeId, criticRoute, { target: 'critic' });
    }
    const updated = this.repository.getRun(runId);
    const targetNode = updated.graph?.nodes?.find(n => n.id === nodeId);
    if (targetNode) {
      targetNode.status = 'pending';
      targetNode.currentPhase = null;
      targetNode._resumeCriticOnly = true;
      if (hint?.trim()) appendLearning(targetNode, `Critic retry hint: ${hint.trim()}`);
    }
    updated.status = 'running';
    updated.endedAt = null;
    updated.stopReason = null;
    return this.jobs.launch(updated, async (opts) => {
      await this.repository.saveRun(updated);
      return await this._launchControllerForRun(updated, {
        ...opts,
        resumeCriticOnlyNodes: [nodeId],
      });
    }, toolCall);
  }

  async sendNodeHint(runId, nodeId, hint) {
    const ctrl = this._getLiveActiveController(runId);
    if (ctrl) {
      ctrl.sendNodeHint(nodeId, hint);
      return structuredClone(ctrl.run);
    }
    await this._waitForDrainingRun(runId);
    const existing = this.repository.getRun(runId);
    if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
    const node = existing.graph?.nodes?.find(n => n.id === nodeId);
    if (!node) throw new ValidationError(`Unknown node "${nodeId}"`);
    if (hint?.trim()) {
      appendLearning(node, `User guidance: ${hint.trim()}`);
      existing.updatedAt = Date.now();
      await this.repository.saveRun(existing);
      this.eventBus.publish('run:updated', { run: existing });
    }
    return structuredClone(existing);
  }

  async updateRunLimits(runId, limits = {}) {
    const ctrl = this._getLiveActiveController(runId);
    if (ctrl) {
      await ctrl.updateLimits(limits);
      return structuredClone(ctrl.run);
    }
    await this._waitForDrainingRun(runId);
    return await updatePersistedRunLimits(this, runId, limits);
  }

  answerHitl(runId, nodeId, answer) {
    const ctrl = this.requireActiveController(runId);
    ctrl.answerHitl(nodeId, answer);
    return structuredClone(ctrl.run);
  }

  async refreshQuotas(runId = null) {
    const quotaSvc = this.catalogService?.getQuotaService?.();
    if (quotaSvc && typeof quotaSvc.refreshProvider === 'function') {
      await Promise.race([
        Promise.resolve().then(() => quotaSvc.refreshProvider()),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 2500);
          t.unref?.();
        }),
      ]).catch(() => {});
    }
    const settings = this.getSettings();
    const catalog = await this.catalogService.listCatalog({ benchmarkOverrides: settings.benchmarkOverrides })
      .catch(() => ({ defaultSelection: null, quotaConnected: false, quotaProviders: [], providers: [], models: [] }));

    let run = null;
    if (runId) {
      const ctrl = this.activeControllers.get(runId);
      if (ctrl) {
        await ctrl.syncQuotaSnapshot({ allowRefresh: false }).catch(() => {});
        const snap = ctrl.costTracker.snapshot();
        ctrl.run.telemetry = snap;
        ctrl.emit('cost:tick', snap);
        run = structuredClone(ctrl.run);
      } else {
        const stored = this.repository.getRun(runId);
        if (stored) {
          const overview = quotaSvc?.getOverview?.() ?? null;
          if (overview && stored.telemetry) {
            const tracker = new RunCostTracker({
              limitMode: stored.limitMode,
              budgetUsd: stored.budgetUsd,
              maxTokens: stored.maxTokens,
              providerQuotaLimits: stored.providerQuotaLimits,
              initialQuotaOverview: overview,
              initialTelemetry: stored.telemetry,
              ctx: this.ctx,
            });
            const nextSnap = tracker.snapshot();
            stored.telemetry = {
              ...stored.telemetry,
              quotaUsage: nextSnap.quotaUsage,
              budgetStatus: nextSnap.budgetStatus,
              updatedAt: Date.now(),
            };
          }
          run = structuredClone(stored);
        }
      }
    }
    return { catalog, quotaProviders: catalog.quotaProviders ?? [], run };
  }

  _listConfiguredMcpServers() {
    const localMcpScope = getOptionalService(this.ctx, 'localMcpScope');
    if (!localMcpScope || typeof localMcpScope.listConfiguredServers !== 'function') return [];
    try {
      const raw = localMcpScope.listConfiguredServers();
      if (!Array.isArray(raw)) return [];
      return raw
        .filter(s => s && typeof s === 'object' && s.id)
        .map(s => ({
          id: String(s.id).trim().toLowerCase(),
          ...(typeof s.name === 'string' && s.name.trim() ? { name: s.name.trim() } : {}),
          ...(typeof s.description === 'string' && s.description.trim() ? { description: s.description.trim() } : {}),
          tags: Array.isArray(s.tags) ? s.tags.map(String).filter(Boolean) : [],
          ...(typeof s.readOnlyHint === 'boolean' ? { readOnlyHint: s.readOnlyHint } : {}),
          enabled: s.enabled !== false,
        }));
    } catch {
      return [];
    }
  }

  async getStateSnapshot(sessionId = null, { refreshQuotas = false } = {}) {
    if (refreshQuotas) {
      const quotaSvc = this.catalogService?.getQuotaService?.();
      if (quotaSvc && typeof quotaSvc.refreshProvider === 'function') {
        await Promise.race([
          Promise.resolve().then(() => quotaSvc.refreshProvider()),
          new Promise((resolve) => {
            const t = setTimeout(resolve, 2000);
            t.unref?.();
          }),
        ]).catch(() => {});
      }
    }
    const settings = this.getSettings();
    const [catalog] = await Promise.all([
      this.catalogService.listCatalog({ benchmarkOverrides: settings.benchmarkOverrides })
        .catch(() => ({ defaultSelection: null, quotaConnected: false, quotaProviders: [], providers: [], models: [] })),
    ]);
    return {
      settings,
      sessionMode: this.getSessionMode(sessionId),
      catalog,
      configuredMcpServers: this._listConfiguredMcpServers(),
      activeRun: this.getActiveRunForSession(sessionId),
      recentRuns: this.listRuns({ limit: 30 }).map(summarizeRunForList),
      blueprints: this.listBlueprints(),
    };
  }

  async handleRequest(invoke) {
    this.shutdown.signal.throwIfAborted();
    const done = Promise.withResolvers();
    this.requests.add(done.promise);
    try {
      return await invoke();
    } finally {
      this.requests.delete(done.promise);
      done.resolve();
    }
  }

  beginShutdown() {
    if (!this.shutdown.signal.aborted) this.shutdown.abort(new FactoryUnavailableError());
  }

  async dispose() {
    this.beginShutdown();
    const drainingJobs = this.jobs.dispose();
    const pending = [...this.requests, ...this.activePromises.values()];

    for (const planning of [...this.planningControllers.values()]) {
      try { planning.abortController.abort(new Error('Agent Factory shutting down')); } catch {}
    }
    this.planningControllers.clear();

    for (const ctrl of [...this.activeControllers.values()]) {
      try { ctrl.stop('Agent Factory shutting down'); } catch {}
    }
    this.activeControllers.clear();

    if (pending.length > 0) {
      let timer;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 2000);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    await drainingJobs;
    for (const anchor of [...this.activeAnchors.values()]) {
      try { await anchor.dispose(); } catch {}
    }
    this.activeAnchors.clear();
    this.drainingControllers.clear();
    this.activePromises.clear();
    this.requests.clear();
    this.sessionModes.clear();
    this.activeRunBySession.clear();
    this.runEpochs.clear();
    this.eventBus.clear();
    await Promise.all(this.initialWrites);
    await this.repository.close?.();
  }
}
