import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryUnavailableError, NotFoundError, ValidationError } from '../domain/errors.js';
import { extractBlueprintFromRun } from '../domain/blueprints.js';
import { validateAndNormalizeGraph } from '../domain/graph-validator.js';
import {
  AUTO_FAILOVER_POLICIES,
  LIMIT_MODES,
  normalizeModelRoute,
  normalizeProviderQuotaLimits,
  normalizeSessionMode,
  sanitizeId,
} from '../domain/schemas.js';
import { estimateRunProgressAndEta, RunCostTracker } from '../execution/cost-tracker.js';
import { FailoverManager } from '../execution/failover-manager.js';
import { detectGitRoot, detectRepoChecks, hasGitCommits, runGit } from '../workspace/snapshot.js';
import {
  ensureSafeRunSubdir,
  listRunArtifacts as browseRunArtifacts,
  readRunArtifact as readRunArtifactFile,
  resolveRunRootDir,
} from '../workspace/artifact-browser.js';
import { WorktreeManager } from '../workspace/worktree-manager.js';
import { canMutateNodeRoute, GraphRunController, normalizeOrphanedRunningState } from '../execution/graph-runtime.js';
import { NarratorService } from '../execution/narrator-service.js';
import { IntakeEngine } from '../execution/intake-engine.js';
import { FlowObserver } from '../execution/flow-observer.js';
import { FactoryJobs } from './jobs.js';
import { FactoryEventBus } from './event-bus.js';
import { RunParentAnchor, resolveWorkspaceCwd } from './parent-resolver.js';

const VALID_AMBITION_MODES = new Set(['auto', 'standard', 'masterpiece']);
const REUSABLE_ASSET_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|py|sh|go|rs|json|yaml|yml|toml)$/i;

const DEFAULT_SESSION_KEY = '__default__';
const TERMINAL_RUN_STATUSES = new Set(['completed', 'blocked', 'failed', 'partial', 'stopped', 'cancelled']);
const TERMINAL_WORKTREE_STATUSES = new Set(['completed', 'stopped', 'cancelled']);

function pickExplicit(...values) {
  for (const v of values) {
    if (v !== null && v !== undefined && v !== '') return v;
  }
  return null;
}

function normalizeQuotaLimitsSafe(raw) {
  return typeof normalizeProviderQuotaLimits === 'function'
    ? normalizeProviderQuotaLimits(raw)
    : (raw && typeof raw === 'object' && !Array.isArray(raw) ? structuredClone(raw) : {});
}

function markPlanningStopped(run, reason) {
  const now = Date.now();
  run.stopReason = reason;
  run.status = 'stopped';
  run.endedAt = run.updatedAt = now;
  run.planProgress = { ...run.planProgress, stage: 'stopped', message: reason, updatedAt: now };
  run.progress = estimateRunProgressAndEta?.(run, now) ?? run.progress;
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

function applyNormalizedGraphEdit(run, nextRawGraph, settings) {
  const normalized = validateAndNormalizeGraph(
    { ...nextRawGraph, version: (run.graph?.version ?? 1) + 1 },
    {
      workspaceKind: nextRawGraph.workspaceKind ?? run.graph?.workspaceKind ?? 'git',
      isGitRepo: Boolean(run.workspaceContext?.isGitRepo),
      useWorktrees: run.useWorktrees,
      defaultMaxRounds: settings.defaultMaxRounds,
      defaultNodeTimeoutMs: settings.defaultNodeTimeoutMs,
      autoWireIntegrator: true,
      rebuildEdgesFromDependsOn: true,
    },
  );
  const prevById = new Map((run.graph?.nodes ?? []).map(n => [n.id, n]));
  for (const node of normalized.nodes) {
    const prev = prevById.get(node.id);
    if (prev && prev.status !== 'pending') {
      node.status = prev.status;
      node.attempts = prev.attempts;
      node.learnings = prev.learnings;
      node.worktreeBranch = prev.worktreeBranch;
      node.worktreePath = prev.worktreePath;
      node.outputSummary = prev.outputSummary;
      node.outputData = prev.outputData;
    }
  }
  run.graph = normalized;
  run.updatedAt = Date.now();
  return normalized;
}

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
    this.activeAnchors = new Map(); // runId -> RunParentAnchor
    this.activePromises = new Map(); // runId -> Promise
    this.runEpochs = new Map(); // runId -> monotonic generation counter
    this.activeRunBySession = new Map(); // sessionId -> runId (bounded LRU <= 200)
    this._replanningRuns = new Set(); // per-run replan lock
    this.prunedRoots = new Set();

    // Non-blocking startup reconciliation of orphaned 'running'/'planning' runs left after a Host crash/restart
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

  _rememberBoundedMap(map, key, value, max = 200) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > max) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  _nextRunEpoch(runId) {
    const next = (this.runEpochs.get(runId) ?? 0) + 1;
    this.runEpochs.set(runId, next);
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
    this._rememberBoundedMap(this.sessionModes, key, merged, 200);
    // Also mirror default preferences if toggling from draft/hero before sessionId exists
    if (!sessionId) this._rememberBoundedMap(this.sessionModes, DEFAULT_SESSION_KEY, merged, 200);
    this.eventBus.publish('session-mode:updated', { sessionId: key, mode: merged });
    return merged;
  }

  listRuns(filter = {}) {
    const stored = this.repository.listRuns(filter);
    // Overlay live in-memory planning / controller state so UI always sees real-time progress
    return stored.map((r) => {
      const live = this.activeControllers.get(r.id)?.run ?? this.planningControllers.get(r.id)?.run;
      return live ? structuredClone(live) : r;
    });
  }

  getRun(runId) {
    const live = this.activeControllers.get(runId)?.run ?? this.planningControllers.get(runId)?.run;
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
    // Fallback to most recent active, planning, or historical run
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
    if (!cwd) {
      return { cwd: null, isGitRepo: false, hasCommits: false, gitRoot: null, topLevelEntries: [], detectedChecks: [] };
    }
    const gitRoot = await detectGitRoot(cwd, signal);
    const hasCommits = gitRoot ? await hasGitCommits(gitRoot, signal).catch(() => false) : false;
    const root = gitRoot ?? cwd;
    if (gitRoot && !this.prunedRoots.has(gitRoot)) {
      this.prunedRoots.add(gitRoot);
      const activeIds = new Set(this.activeControllers.keys());
      // Preserve worktrees/branches belonging to persisted non-terminal runs
      // (blocked/failed/partial/paused/etc.) so retry can rehydrate them after reload.
      try {
        for (const persisted of this.repository.listRuns({ limit: 200 }) ?? []) {
          if (persisted?.id && !TERMINAL_WORKTREE_STATUSES.has(persisted.status)) {
            activeIds.add(persisted.id);
          }
        }
      } catch {
        // Non-fatal: active in-memory runs remain protected.
      }
      void WorktreeManager.pruneOrphans(gitRoot, activeIds, signal).catch(() => {});
    }
    let topLevelEntries = [];
    try {
      const entries = await readdir(root, { withFileTypes: true });
      topLevelEntries = entries
        .filter(e => !e.name.startsWith('.dsh-factory') && e.name !== '.git' && e.name !== 'node_modules')
        .slice(0, 50)
        .map(e => (e.isDirectory() ? `${e.name}/` : e.name));
    } catch {
      // ignore
    }
    const detectedChecks = await detectRepoChecks(root).catch(() => []);
    return {
      cwd,
      isGitRepo: Boolean(gitRoot && hasCommits),
      hasGitDir: Boolean(gitRoot),
      hasCommits,
      gitRoot,
      topLevelEntries,
      detectedChecks,
    };
  }

  async _ensureGitInitialized(targetDir, signal) {
    if (!targetDir) return false;
    try {
      await mkdir(targetDir, { recursive: true });
      const existingRoot = await detectGitRoot(targetDir, signal);
      if (!existingRoot) {
        await runGit(targetDir, ['init', '-q'], { signal });
      }
      const commitsExist = await hasGitCommits(targetDir, signal);
      if (!commitsExist) {
        await runGit(targetDir, ['add', '-A'], { signal }).catch(() => {});
        await runGit(targetDir, ['-c', 'user.name=Agent Factory', '-c', 'user.email=factory@local.dsh', 'commit', '--allow-empty', '--no-verify', '-qm', 'chore: initialize target workspace for Agent Factory'], { signal });
      }
      return true;
    } catch {
      return false;
    }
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

  async _ensureInlineDeliverablesMaterialized(run) {
    if (!run?.graph?.nodes?.length) return false;
    let rootDir;
    try {
      rootDir = resolveRunRootDir(run);
    } catch {
      return false;
    }
    try {
      const st = await stat(rootDir);
      if (!st.isDirectory()) return false;
    } catch {
      return false;
    }
    let materializedAny = false;
    for (const node of run.graph.nodes) {
      if (!node || node.status !== 'completed' || node.role === 'orchestrator') continue;
      const deliverable = typeof node.outputData?.deliverable === 'string' ? node.outputData.deliverable.trim() : '';
      if (!deliverable) continue;
      const safeId = sanitizeId(node.id, 'node');
      let ensured;
      try {
        ensured = await ensureSafeRunSubdir(run, ['artifacts', safeId]);
      } catch {
        continue;
      }
      const subDir = ensured.path;
      let entries = [];
      try {
        entries = await readdir(subDir);
      } catch {
        entries = [];
      }
      const visible = entries.filter(name => name && name !== '.DS_Store');
      if (visible.length === 0) {
        try {
          const heading = `# ${node.title || node.id}\n\n`;
          const body = deliverable.startsWith('#') ? deliverable : `${heading}${deliverable}`;
          const targetPath = join(subDir, 'deliverable.md');
          const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
          await writeFile(tmpPath, `${body}\n`, 'utf8');
          await rename(tmpPath, targetPath);
          const rel = `artifacts/${safeId}/deliverable.md`;
          if (!node.outputData || typeof node.outputData !== 'object') node.outputData = {};
          if (!Array.isArray(node.outputData.actualArtifacts) || !node.outputData.actualArtifacts.includes(rel)) {
            node.outputData.actualArtifacts = [rel];
          }
          materializedAny = true;
        } catch {
          // Best-effort materialization
        }
      }
    }
    return materializedAny;
  }

  async _hasExistingNodeArtifactFiles(run, nodeId) {
    if (!run || !nodeId) return false;
    let rootDir;
    try {
      rootDir = resolveRunRootDir(run);
    } catch {
      return false;
    }
    const safeId = sanitizeId(nodeId, 'node');
    try {
      const ensured = await ensureSafeRunSubdir(run, ['artifacts', safeId]);
      const entries = await readdir(ensured.path);
      return entries.some(name => name && name !== '.DS_Store');
    } catch {
      return false;
    }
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

  /**
   * Plan and execute a full Agent Factory run (used by `factory_orchestrate` tool and Studio Launch).
   * - When `awaitCompletion === false` (HTTP Studio launch): returns immediately with `status: 'planning'`
   *   and streams live `plan:progress` SSE updates while planning runs in the background (decoupled from
   *   HTTP request abort signal and cancellable via `stopRun`).
   * - When `awaitCompletion === true` (root tool / unit tests): awaits the full lifecycle to completion.
   */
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

    // Explicit `0` must override global defaults (distinguished cleanly from `null`/`undefined`)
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
      // Until the controller takes over, the initial commit and any shutdown
      // checkpoint form one storage-only operation. Never wait on a planner here.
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
      if (sessionId) this._rememberBoundedMap(this.activeRunBySession, sessionId, runId, 200);
      this.eventBus.publish('run:created', { run: structuredClone(run), autoOpenRightbar: settings.autoOpenRightbar });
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
    // Detached launches observe plugin shutdown, never the HTTP request signal.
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
          onPersist: async r => {
            if (TERMINAL_RUN_STATUSES.has(r?.status) && controller && this.activeControllers.get(runId) === controller) {
              this.activeControllers.delete(runId);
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
        safePublish('run:planned', { run: structuredClone(run), autoOpenRightbar: settings.autoOpenRightbar });

        // Best-effort auto-rename of the DSH sidebar session title & crisp run.shortTitle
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
            safePublish('run:updated', { run: structuredClone(run) });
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
            safePublish('run:updated', { run: structuredClone(run) });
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
        if (this.activeAnchors.get(runId) === anchor) {
          this.activeAnchors.delete(runId);
        }
        if (this.activePromises.get(runId) === pipelinePromise) {
          this.activePromises.delete(runId);
        }
        await anchor.dispose().catch(() => {});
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

  /**
   * Hydrate and launch a `GraphRunController` for an already-planned/persisted run
   * (used by `restartRun`, persisted `approveRun`, and persisted `killRespawnNode`).
   */
  async _launchControllerForRun(run, { initialHints = null, parent = null, signal } = {}) {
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
      onPersist: async r => {
        if (TERMINAL_RUN_STATUSES.has(r?.status) && this.activeControllers.get(runId) === controller) {
          this.activeControllers.delete(runId);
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

    this.activeControllers.set(runId, controller);
    this.activeAnchors.set(runId, anchor);
    if (run.sessionId) this.activeRunBySession.set(run.sessionId, runId);

    run.updatedAt = Date.now();
    const launch = async () => {
      await safePersist(run);
      safePublish('run:updated', { run: structuredClone(run) });
      return { snapshot: structuredClone(run), finished: controller.execute(signal) };
    };
    const started = launch();
    const execPromise = started.then(({ finished }) => finished).finally(async () => {
      if (this.activeControllers.get(runId) === controller) {
        this.activeControllers.delete(runId);
      }
      if (this.activeAnchors.get(runId) === anchor) {
        this.activeAnchors.delete(runId);
      }
      if (this.activePromises.get(runId) === execPromise) {
        this.activePromises.delete(runId);
      }
      await anchor.dispose().catch(() => {});
    });
    this.activePromises.set(runId, execPromise);
    execPromise.catch(() => {});

    return { snapshot: (await started).snapshot, finished: execPromise };
  }

  requireActiveController(runId) {
    const controller = this.activeControllers.get(runId);
    if (!controller) {
      const existing = this.repository.getRun(runId);
      if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
      throw new ValidationError(`Factory run "${runId}" is not active (status: ${existing.status})`);
    }
    return controller;
  }

  /**
   * Restart or resume ANY persisted or active run:
   *  - `mode: 'from_scratch'`: resets all non-orchestrator nodes, strips dynamic edges, clears incidents/timeline, and re-runs.
   *  - `mode: 'retry_failed'` (default): resets blocked/failed/skipped/cancelled nodes (or specified `nodeIds` + downstream dependents) to `pending` and resumes execution.
   */
  async restartRun(runId, { mode = 'retry_failed', nodeIds = null, hint = '', approvalMode = null, routeOverride = null, toolCall } = {}) {
    if (!['retry_failed', 'from_scratch'].includes(mode)) {
      throw new ValidationError(`Unsupported restart mode "${mode}"`);
    }

    const exists = this.getRun(runId);
    if (!exists) throw new NotFoundError(`Factory run "${runId}" not found`);

    // If currently planning or running, stop it cleanly first and wait for full settlement so epochs never overlap
    if (this.planningControllers.has(runId) || this.activeControllers.has(runId)) {
      const prevPromise = this.activePromises.get(runId);
      await this.stopRun(runId, 'Restarting run');
      if (prevPromise) {
        await prevPromise.catch(() => {});
      }
      await this.jobs.drain(runId);
    }
    const run = this.repository.getRun(runId);
    if (!run) throw new NotFoundError(`Factory run "${runId}" not found`);

    return this.jobs.launch(run, ({ parent, signal }) =>
      this._restart(run, { mode, nodeIds, hint, approvalMode, routeOverride, parent, signal }), toolCall);
  }

  async _restart(run, { mode, nodeIds, hint, approvalMode, routeOverride, parent, signal }) {
    const runId = run.id;
    const settings = this.getSettings();
    if (!['review', 'auto'].includes(run.approvalMode)) run.approvalMode = 'review';

    // If the run stopped/failed during planning before a graph existed, re-run planning cleanly
    if (!run.graph?.nodes?.length) {
      const now = Date.now();
      run.status = 'planning';
      run.stopReason = null;
      run.endedAt = null;
      run.updatedAt = now;
      if (approvalMode === 'review' || approvalMode === 'auto') {
        run.approvalMode = approvalMode;
        run.approvedAt = approvalMode === 'auto' ? (run.approvedAt || Date.now()) : null;
      }
      run.planProgress = {
        stage: 'inspecting_workspace',
        percent: 10,
        message: 'Restarting plan synthesis…',
        startedAt: now,
        updatedAt: now,
        plannerRoute: null,
        taskDomain: null,
      };
      const blueprint = run.blueprintId ? this.getBlueprint(run.blueprintId) : null;
      await this.repository.saveRun(run);
      this.eventBus.publish('run:updated', { run: structuredClone(run) });
      return await this._startPlanAndExecute(run, {
        explicitCwd: run.workspaceRoot,
        parent,
        callerSignal: signal,
        blueprint,
        settings,
        awaitCompletion: false,
      });
    }

    const initialHints = {};
    const trimmedHint = String(hint ?? '').trim().slice(0, 2000);

    if (mode === 'from_scratch') {
      try {
        const canonicalRoot = resolveRunRootDir(run);
        await rm(join(canonicalRoot, 'artifacts'), { recursive: true, force: true }).catch(() => {});
      } catch {
        // Never delete when the persisted artifact root cannot be validated.
      }
      for (const node of run.graph.nodes) {
        if (node.role === 'orchestrator') {
          node.status = 'pending';
          node.currentPhase = null;
          continue;
        }
        node.status = 'pending';
        node.attempts = [];
        node.learnings = [];
        node.outputSummary = null;
        node.outputData = null;
        node.humanSummary = null;
        node.currentPhase = null;
        node.worktreeBranch = null;
        node.worktreePath = null;
        if (routeOverride?.[node.id]) {
          node.route = normalizeModelRoute(routeOverride[node.id], node.route);
        }
        if (trimmedHint && (!nodeIds?.length || nodeIds.includes(node.id))) {
          appendLearning(node, `User restart hint: ${trimmedHint}`);
          initialHints[node.id] = [trimmedHint];
        }
      }
      run.graph.edges = (run.graph.edges ?? [])
        .filter(e => e.kind !== 'blocker' && e.kind !== 'intervention')
        .map(e => ({ ...e, active: false, transferCount: 0, lastPayload: null }));
      run.incidents = [];
      run.interventions = [];
      run.timeline = [];
      run.pendingQuestions = [];
      run.digest = null;
      run.memory = null;
      run.observerCheckpoints = [];
      run.telemetry = null;
      run.scorecard = null;
      run.progress = null;
      run.stopReason = null;
      run.startedAt = null;
      run.endedAt = null;
      const priorMode = run.approvalMode === 'auto' ? 'auto' : 'review';
      const effectiveApprovalMode = approvalMode === 'review' || approvalMode === 'auto' ? approvalMode : priorMode;
      run.approvalMode = effectiveApprovalMode;
      if (effectiveApprovalMode === 'review') {
        if (approvalMode === 'review') run.approvedAt = null;
        else if (run.status === 'awaiting-approval' || !run.approvedAt) run.approvedAt = null;
        run.status = run.approvedAt ? 'running' : 'awaiting-approval';
      } else {
        run.approvedAt = run.approvedAt || Date.now();
        run.status = 'running';
      }
    } else {
      // mode === 'retry_failed'
      const nodes = run.graph.nodes;
      const nodeMap = new Map(nodes.map(n => [n.id, n]));
      let seedIds;
      if (Array.isArray(nodeIds) && nodeIds.length > 0) {
        for (const nid of nodeIds) {
          if (!nodeMap.has(nid)) throw new ValidationError(`Unknown node "${nid}" in run "${runId}"`);
        }
        seedIds = new Set(nodeIds);
      } else {
        seedIds = new Set(
          nodes
            .filter(n => n.role !== 'orchestrator' && ['pending', 'blocked', 'failed', 'skipped', 'cancelled', 'waiting-user', 'running'].includes(n.status))
            .map(n => n.id),
        );
        if (seedIds.size === 0 && run.status !== 'awaiting-approval') {
          for (const n of nodes) {
            if (n.role !== 'orchestrator') seedIds.add(n.id);
          }
        }
      }

      // Include transitive downstream dependents of every reset seed node
      const resetIds = new Set(seedIds);
      const queue = [...seedIds];
      while (queue.length > 0) {
        const curr = queue.shift();
        for (const n of nodes) {
          if (resetIds.has(n.id)) continue;
          if (Array.isArray(n.dependsOn) && n.dependsOn.includes(curr)) {
            resetIds.add(n.id);
            queue.push(n.id);
          }
        }
      }

      // Close any orphaned running attempts/spans left from a previous crash/abort before retrying
      normalizeOrphanedRunningState(run, 'cancelled');
      await this._ensureInlineDeliverablesMaterialized(run).catch(() => {});

      for (const nid of resetIds) {
        const node = nodeMap.get(nid);
        if (!node || node.role === 'orchestrator') continue;
        node.status = 'pending';
        node.currentPhase = null;
        node.outputSummary = null;
        node.outputData = null;
        node.attemptedDigests = [];
        const hasExistingFiles = await this._hasExistingNodeArtifactFiles(run, nid);
        if (hasExistingFiles) {
          node._resumedFromCheckpoint = true;
        }
        if (routeOverride?.[nid]) {
          node.route = normalizeModelRoute(routeOverride[nid], node.route);
        }
        if (trimmedHint && seedIds.has(nid)) {
          appendLearning(node, `User retry hint: ${trimmedHint}`);
          initialHints[nid] = [trimmedHint];
        }
      }

      for (const edge of run.graph.edges ?? []) {
        edge.active = false;
      }
      run.pendingQuestions = [];
      run.stopReason = null;
      run.endedAt = null;
      const priorMode = run.approvalMode === 'auto' ? 'auto' : 'review';
      const effectiveApprovalMode = approvalMode === 'review' || approvalMode === 'auto' ? approvalMode : priorMode;
      run.approvalMode = effectiveApprovalMode;
      if (effectiveApprovalMode === 'review') {
        if (approvalMode === 'review') run.approvedAt = null;
        else if (run.status === 'awaiting-approval' || !run.approvedAt) run.approvedAt = null;
        run.status = run.approvedAt ? 'running' : 'awaiting-approval';
      } else {
        run.approvedAt = run.approvedAt || Date.now();
        run.status = 'running';
      }
    }

    return await this._launchControllerForRun(run, { initialHints, parent, signal });
  }

  async approveRun(runId, editedGraph = null, toolCall) {
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      const approved = await ctrl.approve(editedGraph);
      if (!approved) {
        throw new ValidationError(`Factory run "${runId}" is not awaiting approval (status: ${ctrl.run.status})`);
      }
      return structuredClone(ctrl.run);
    }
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
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      await ctrl.editPlan(nextGraph);
      return structuredClone(ctrl.run);
    }
    const existing = this.repository.getRun(runId);
    if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
    if (!['awaiting-approval', 'paused', 'blocked', 'failed', 'partial', 'stopped', 'cancelled'].includes(existing.status)) {
      throw new ValidationError(`Cannot edit graph while run status is "${existing.status}"`);
    }
    const settings = this.getSettings();
    applyNormalizedGraphEdit(existing, nextGraph, settings);
    await this.repository.saveRun(existing);
    this.eventBus.publish('graph:mutated', { runId, sessionId: existing.sessionId, graph: existing.graph, reason: 'user-edit' });
    this.eventBus.publish('run:updated', { run: structuredClone(existing) });
    return structuredClone(existing);
  }

  async replanRun(runId, rawHint, signal) {
    const hint = String(rawHint ?? '').trim().slice(0, 2000);
    if (this._replanningRuns.has(runId)) {
      throw new ValidationError(`Run "${runId}" is already re-planning`);
    }
    this._replanningRuns.add(runId);
    try {
      const ctrl = this.activeControllers.get(runId);
      if (ctrl) {
        await ctrl.replanWithHint(hint, signal);
        return structuredClone(ctrl.run);
      }
      const existing = this.repository.getRun(runId);
      if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
      if (!['awaiting-approval', 'paused', 'blocked', 'failed', 'partial', 'stopped', 'cancelled'].includes(existing.status)) {
        throw new ValidationError(`Re-planning is not supported while run status is "${existing.status}"`);
      }
      const settings = this.getSettings();
      const prevStatus = existing.status;
      const prevDetectedCaps = existing.planMeta?.detectedCapabilities ?? existing.intakeContract?.detectedCapabilities ?? null;
      const cwd = await resolveWorkspaceCwd(this.ctx, {
        explicitCwd: existing.targetWorkspaceRoot ?? existing.workspaceRoot,
        sessionId: existing.sessionId,
        signal,
      });
      const workspaceContext = existing.workspaceContext ?? await this.inspectWorkspaceContext(cwd, signal);
      const anchor = new RunParentAnchor({
        ctx: this.ctx,
        runId,
        sessionId: existing.sessionId,
        initialParent: null,
        cwd: workspaceContext.gitRoot ?? cwd,
        defaultSelection: this.catalogService?.currentDefaultSelection?.() ?? null,
      });

      existing.status = 'planning';
      existing.planProgress = {
        stage: 'loading_catalog',
        percent: 20,
        message: 'Re-planning factory graph with your instructions…',
        startedAt: Date.now(),
        updatedAt: Date.now(),
        plannerRoute: null,
        taskDomain: existing.planMeta?.taskDomain ?? null,
      };
      this.eventBus.publish('plan:progress', { runId, sessionId: existing.sessionId, ...existing.planProgress });
      this.eventBus.publish('run:updated', { run: structuredClone(existing) });

      try {
        const {
          graph,
          rationale,
          usedFallback = false,
          plannerError = null,
          plannerRoute = null,
          taskDomain = null,
        } = await this.orchestrator.synthesizePlan({
          objective: existing.objective,
          criteria: existing.criteria,
          workspaceContext,
          qualityPreset: existing.qualityPreset,
          ambitionMode: existing.ambitionMode ?? 'auto',
          intakeContract: existing.intakeContract ?? null,
          detectedCapabilities: prevDetectedCaps,
          sessionOverrides: existing.sessionOverrides,
          providerQuotaLimits: existing.providerQuotaLimits,
          settings,
          parent: null,
          resolveParent: () => anchor.resolveParent(),
          cwd: workspaceContext.gitRoot ?? cwd,
          onEvent: (type, payload) => {
            if (type === 'plan:progress') {
              existing.planProgress = { ...(existing.planProgress ?? {}), ...payload, updatedAt: Date.now() };
            }
            this.eventBus.publish(type, { runId, sessionId: existing.sessionId, ...payload });
          },
          onChildStarted: (childId, label) => {
            this.narratorService?.renameChildSession?.(childId, label, settings);
          },
          signal,
          userHint: hint,
          previousGraph: existing.graph,
          useWorktrees: existing.useWorktrees,
        });

        graph.version = (existing.graph?.version ?? 1) + 1;
        existing.graph = graph;
        existing.planRationale = rationale;
        existing.planMeta = {
          usedFallback: Boolean(usedFallback),
          plannerError,
          plannerRoute,
          taskDomain,
          detectedCapabilities: prevDetectedCaps,
          synthesizedAt: Date.now(),
        };
        existing.status = prevStatus;
        existing.updatedAt = Date.now();
        await this.repository.saveRun(existing);
        this.eventBus.publish('graph:mutated', { runId, sessionId: existing.sessionId, graph: existing.graph, reason: 'orchestrator-replan', hint });
        this.eventBus.publish('run:updated', { run: structuredClone(existing) });
        return structuredClone(existing);
      } catch (error) {
        existing.status = prevStatus;
        existing.updatedAt = Date.now();
        await this.repository.saveRun(existing).catch(() => {});
        this.eventBus.publish('run:updated', { run: structuredClone(existing) });
        throw error;
      } finally {
        await anchor.dispose().catch(() => {});
      }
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
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      ctrl.resume();
      return structuredClone(ctrl.run);
    }
    // Support resuming a persisted 'paused' run cleanly after Host restart!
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
      this.eventBus.publish('run:updated', { run: structuredClone(planning.run) });
      return structuredClone(planning.run);
    }

    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      ctrl.stop(reason);
      return structuredClone(ctrl.run);
    }

    const existing = this.repository.getRun(runId);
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
      this.eventBus.publish('run:updated', { run: structuredClone(existing) });
      return structuredClone(existing);
    }
    throw new ValidationError(`Factory run "${runId}" is not active (status: ${existing.status})`);
  }

  async killRespawnNode(runId, nodeId, options = {}) {
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      ctrl.killRespawnNode(nodeId, options);
      return structuredClone(ctrl.run);
    }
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
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      // Pass raw partial patch so ctrl.swapNodeRoute preserves existing provider/model/effort and re-resolves transport!
      ctrl.swapNodeRoute(nodeId, route, options);
      return structuredClone(ctrl.run);
    }
    const existing = this.repository.getRun(runId);
    if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
    const node = existing.graph?.nodes?.find(n => n.id === nodeId);
    if (!node) throw new ValidationError(`Unknown node "${nodeId}"`);
    const safeTarget = options.target === 'critic' ? 'critic' : 'worker';
    const check = canMutateNodeRoute(node, safeTarget, options.applyMode ?? 'in-place', { runStatus: existing.status });
    if (!check.allowed) {
      throw new ValidationError(check.reason, { code: check.code, nodeId, target: safeTarget });
    }

    const src = route && typeof route === 'object' ? route : {};
    const prev = safeTarget === 'critic' && node.ralph ? (node.ralph.criticRoute ?? node.route) : node.route;
    const providerChanged = Boolean(src.provider && src.provider !== prev?.provider);
    const modelChanged = Boolean(src.model && src.model !== prev?.model);
    const merged = normalizeModelRoute(src, prev);
    const explicitTransport = src.transport && src.transport !== 'auto';
    if (!explicitTransport && (providerChanged || modelChanged || merged.transport === 'auto')) {
      const settings = this.getSettings();
      const catalog = await this.catalogService.listCatalog({ benchmarkOverrides: settings.benchmarkOverrides })
        .catch(() => ({ models: [] }));
      const entry = this.catalogService?.findModel?.(catalog, merged.provider, merged.model);
      if (entry) {
        merged.provider = entry.provider;
        merged.model = entry.id;
        merged.transport = entry.transportKind || 'native-spawn';
      } else if (providerChanged || modelChanged) {
        merged.transport = 'native-spawn';
      }
    }

    if (safeTarget === 'critic' && node.ralph) {
      node.ralph.criticRoute = merged;
    } else {
      node.route = merged;
    }
    existing.updatedAt = Date.now();
    await this.repository.saveRun(existing);
    this.eventBus.publish('graph:mutated', { runId, sessionId: existing.sessionId, graph: existing.graph, reason: `route-swap-${safeTarget}`, nodeId, target: safeTarget });
    this.eventBus.publish('run:updated', { run: structuredClone(existing) });
    return structuredClone(existing);
  }

  async batchSwapRoutes(runId, updates = []) {
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      const result = ctrl.batchSwapRoutes(updates);
      return { run: structuredClone(ctrl.run), ...result };
    }
    const existing = this.repository.getRun(runId);
    if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
    const settings = this.getSettings();
    const catalog = await this.catalogService.listCatalog({ benchmarkOverrides: settings.benchmarkOverrides })
      .catch(() => ({ models: [] }));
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
        for (const n of existing.graph?.nodes ?? []) {
          if (n.role === 'orchestrator') continue;
          if (item.role && item.role !== 'critic' && item.role !== 'all' && n.role !== item.role) continue;
          if (target === 'critic' && !n.ralph?.enabled) continue;
          if (onlyNotStarted && n.status !== 'pending' && n.status !== 'awaiting-approval') continue;
          expanded.push({ nodeId: n.id, target, applyMode: item.applyMode ?? 'in-place', route: item.route });
        }
      }
    }

    for (const u of expanded) {
      const node = existing.graph?.nodes?.find(n => n.id === u.nodeId);
      if (!node) { skipped.push({ nodeId: u.nodeId, reason: 'Unknown node' }); continue; }
      const safeTarget = u.target === 'critic' ? 'critic' : 'worker';
      const check = canMutateNodeRoute(node, safeTarget, u.applyMode);
      if (!check.allowed) { skipped.push({ nodeId: u.nodeId, target: safeTarget, reason: check.reason }); continue; }
      const prev = safeTarget === 'critic' && node.ralph ? (node.ralph.criticRoute ?? node.route) : node.route;
      const merged = normalizeModelRoute(u.route, prev);
      const entry = this.catalogService?.findModel?.(catalog, merged.provider, merged.model);
      if (entry) {
        merged.provider = entry.provider;
        merged.model = entry.id;
        if (!u.route.transport || u.route.transport === 'auto') merged.transport = entry.transportKind || 'native-spawn';
      }
      if (safeTarget === 'critic' && node.ralph) node.ralph.criticRoute = merged;
      else node.route = merged;
      updatedNodeIds.push(`${u.nodeId}:${safeTarget}`);
    }

    if (updatedNodeIds.length > 0) {
      existing.updatedAt = Date.now();
      await this.repository.saveRun(existing);
      this.eventBus.publish('graph:mutated', { runId, sessionId: existing.sessionId, graph: existing.graph, reason: 'batch-route-swap', updatedNodeIds });
      this.eventBus.publish('run:updated', { run: structuredClone(existing) });
    }
    return { run: structuredClone(existing), updatedNodeIds, skipped };
  }

  async retryCriticOnly(runId, nodeId, { criticRoute = null, hint = '', toolCall } = {}) {
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      ctrl.retryCriticOnly(nodeId, { criticRoute, hint });
      return structuredClone(ctrl.run);
    }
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
      if (hint?.trim()) appendLearning(targetNode, `Critic retry hint: ${hint.trim()}`);
    }
    updated.status = 'running';
    updated.endedAt = null;
    updated.stopReason = null;
    return this.jobs.launch(updated, async (opts) => {
      const launched = await this._launchControllerForRun(updated, opts);
      this.activeControllers.get(runId)?.nodeResumeCriticOnly.add(nodeId);
      return launched;
    }, toolCall);
  }

  async sendNodeHint(runId, nodeId, hint) {
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      ctrl.sendNodeHint(nodeId, hint);
      return structuredClone(ctrl.run);
    }
    const existing = this.repository.getRun(runId);
    if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
    const node = existing.graph?.nodes?.find(n => n.id === nodeId);
    if (!node) throw new ValidationError(`Unknown node "${nodeId}"`);
    if (hint?.trim()) {
      appendLearning(node, `User guidance: ${hint.trim()}`);
      existing.updatedAt = Date.now();
      await this.repository.saveRun(existing);
      this.eventBus.publish('run:updated', { run: structuredClone(existing) });
    }
    return structuredClone(existing);
  }

  async updateRunLimits(runId, limits = {}) {
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      await ctrl.updateLimits(limits);
      return structuredClone(ctrl.run);
    }
    const planning = this.planningControllers.get(runId);
    const target = planning?.run ?? this.repository.getRun(runId);
    if (!target) throw new NotFoundError(`Factory run "${runId}" not found`);

    if (limits.limitMode !== undefined && limits.limitMode !== null) {
      if (!LIMIT_MODES.includes(limits.limitMode)) {
        throw new ValidationError(`Unsupported limitMode "${limits.limitMode}" (expected one of: ${LIMIT_MODES.join(', ')})`);
      }
      target.limitMode = limits.limitMode;
    }
    if (limits.budgetUsd !== undefined) {
      if (limits.budgetUsd === null || limits.budgetUsd === '') {
        target.budgetUsd = null;
      } else {
        const parsed = Number(limits.budgetUsd);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new ValidationError('budgetUsd must be a non-negative finite number or null');
        }
        target.budgetUsd = parsed;
      }
    }
    if (limits.maxTokens !== undefined) {
      if (limits.maxTokens === null || limits.maxTokens === '') {
        target.maxTokens = null;
      } else {
        const parsed = Number(limits.maxTokens);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new ValidationError('maxTokens must be a non-negative safe integer or null');
        }
        target.maxTokens = parsed;
      }
    }
    if (limits.providerQuotaLimits !== undefined && limits.providerQuotaLimits !== null) {
      target.providerQuotaLimits = normalizeQuotaLimitsSafe(limits.providerQuotaLimits);
    }

    // Keep persisted telemetry limit fields in sync when telemetry snapshot already exists
    if (target.telemetry && typeof target.telemetry === 'object') {
      const quotaOverview = this.catalogService?.getQuotaService?.()?.getOverview?.() ?? null;
      const syncTracker = new RunCostTracker({
        limitMode: target.limitMode,
        budgetUsd: target.budgetUsd,
        maxTokens: target.maxTokens,
        providerQuotaLimits: target.providerQuotaLimits,
        initialQuotaOverview: quotaOverview,
        initialTelemetry: target.telemetry,
      });
      if (syncTracker.totalUsd === 0 && Number.isFinite(target.telemetry.totalUsd)) {
        syncTracker.totalUsd = target.telemetry.totalUsd;
      }
      if ((syncTracker.buckets?.totalTokens ?? 0) === 0 && target.telemetry.buckets) {
        syncTracker.buckets = { ...target.telemetry.buckets };
      }
      const nextSnap = syncTracker.snapshot();
      target.telemetry = {
        ...target.telemetry,
        limitMode: nextSnap.limitMode,
        budgetUsd: nextSnap.budgetUsd,
        maxTokens: nextSnap.maxTokens,
        providerQuotaLimits: nextSnap.providerQuotaLimits,
        budgetStatus: nextSnap.budgetStatus,
      };
    }

    target.updatedAt = Date.now();
    await this.repository.saveRun(target);
    this.eventBus.publish('run:updated', { run: structuredClone(target) });
    return structuredClone(target);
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
      activeRun: this.getActiveRunForSession(sessionId),
      recentRuns: this.listRuns({ limit: 30 }).map(summarizeRunForList),
      blueprints: this.listBlueprints(),
    };
  }

  // Removing a Host registration does not revoke a previously captured callback
  // or wait for an invocation suspended between two repository operations.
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
    this.activePromises.clear();
    this.requests.clear();
    this.sessionModes.clear();
    this.eventBus.clear();
    // Domain.close drains queued writes but prevents the next put immediately.
    // Wait only for admitted initial commits and their cancellation records.
    await Promise.all(this.initialWrites);
    await this.repository.close?.();
  }
}

function summarizeRunForList(run) {
  const nodes = run.graph?.nodes ?? [];
  const completedNodes = nodes.filter(n => n.status === 'completed' && n.role !== 'orchestrator');
  const allArtifacts = [...new Set([
    ...(Array.isArray(run.digest?.primaryDeliverables) ? run.digest.primaryDeliverables : []),
    ...(Array.isArray(run.memory?.producedArtifacts) ? run.memory.producedArtifacts : []),
    ...completedNodes.flatMap(n => [
      ...(Array.isArray(n.outputData?.actualArtifacts) ? n.outputData.actualArtifacts : []),
      ...(Array.isArray(n.outputData?.artifacts) ? n.outputData.artifacts : []),
    ]),
  ].map(a => String(a ?? '').trim()).filter(Boolean))];

  const reusableAssetCount = allArtifacts.filter(p =>
    REUSABLE_ASSET_EXT_RE.test(p) || /skill\.md$/i.test(p),
  ).length;

  const modelsSet = new Set();
  for (const rt of Object.values(run.telemetry?.byRoute ?? {})) {
    if (rt?.provider && rt?.model) modelsSet.add(`${rt.provider}/${rt.model}`);
  }
  if (modelsSet.size === 0) {
    for (const n of nodes) {
      if (n.route?.provider && n.route?.model) modelsSet.add(`${n.route.provider}/${n.route.model}`);
    }
  }

  const endRef = run.endedAt ?? run.updatedAt ?? Date.now();
  const durationMs = run.startedAt ? Math.max(0, endRef - run.startedAt) : 0;

  return {
    id: run.id,
    sessionId: run.sessionId,
    shortTitle: run.shortTitle || run.graph?.title || run.objective.slice(0, 80),
    title: run.graph?.title || run.objective.slice(0, 80),
    objective: run.objective,
    status: run.status,
    qualityPreset: run.qualityPreset,
    ambitionMode: run.ambitionMode ?? 'auto',
    approvalMode: run.approvalMode,
    blueprintId: run.blueprintId ?? null,
    blueprintName: run.blueprintName ?? null,
    limitMode: run.limitMode ?? 'none',
    workspaceKind: run.graph?.workspaceKind ?? 'git',
    nodeCount: nodes.length,
    completedNodes: nodes.filter(n => n.status === 'completed').length,
    totalUsd: run.telemetry?.totalUsd ?? 0,
    totalTokens: run.telemetry?.buckets?.totalTokens ?? 0,
    cacheHitRatio: run.telemetry?.cacheHitRatio ?? 0,
    durationMs,
    modelsUsed: [...modelsSet],
    defectsCaught: run.scorecard?.defectsCaughtByCritic ?? 0,
    respawns: run.scorecard?.totalRespawns ?? 0,
    digestHeadline: run.digest?.headline ?? null,
    primaryArtifactPath: allArtifacts[0] ?? null,
    artifactCount: allArtifacts.length,
    reusableAssetCount,
    artifactsDir: run.artifactsDir ?? null,
    progress: run.progress ?? null,
    planProgress: run.planProgress ?? null,
    planMeta: run.planMeta ?? null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    endedAt: run.endedAt,
  };
}
