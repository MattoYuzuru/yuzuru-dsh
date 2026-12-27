import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { NotFoundError, ValidationError } from '../domain/errors.js';
import { LIMIT_MODES, normalizeModelRoute } from '../domain/schemas.js';
import { RunCostTracker } from '../execution/cost-tracker.js';
import { canMutateNodeRoute, normalizeOrphanedRunningState } from '../execution/graph-runtime.js';
import { appendLearning, normalizeQuotaLimitsSafe } from '../execution/runtime-helpers.js';
import { resolveRunRootDir } from '../workspace/artifact-browser.js';
import { RunParentAnchor, resolveWorkspaceCwd } from './parent-resolver.js';
import {
  ensureInlineDeliverablesMaterialized,
  hasExistingNodeArtifactFiles,
  inspectWorkspaceContext,
} from './run-helpers.js';

export async function restartPersistedRun(service, run, { mode, nodeIds, hint, approvalMode, routeOverride, parent, signal }) {
  const runId = run.id;
  const settings = service.getSettings();
  if (!['review', 'auto'].includes(run.approvalMode)) run.approvalMode = 'review';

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
    const blueprint = run.blueprintId ? service.getBlueprint(run.blueprintId) : null;
    await service.repository.saveRun(run);
    service.eventBus.publish('run:updated', { run });
    return await service._startPlanAndExecute(run, {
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

    normalizeOrphanedRunningState(run, 'cancelled');
    await ensureInlineDeliverablesMaterialized(run).catch(() => {});

    for (const nid of resetIds) {
      const node = nodeMap.get(nid);
      if (!node || node.role === 'orchestrator') continue;
      node.status = 'pending';
      node.currentPhase = null;
      node.outputSummary = null;
      node.outputData = null;
      node.attemptedDigests = [];
      const hasExistingFiles = await hasExistingNodeArtifactFiles(run, nid);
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

  return await service._launchControllerForRun(run, { initialHints, parent, signal });
}

export async function replanPersistedRun(service, runId, hint, signal) {
  const existing = service.repository.getRun(runId);
  if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
  if (!['awaiting-approval', 'paused', 'blocked', 'failed', 'partial', 'stopped', 'cancelled'].includes(existing.status)) {
    throw new ValidationError(`Re-planning is not supported while run status is "${existing.status}"`);
  }
  const settings = service.getSettings();
  const prevStatus = existing.status;
  const prevDetectedCaps = existing.planMeta?.detectedCapabilities ?? existing.intakeContract?.detectedCapabilities ?? null;
  const cwd = await resolveWorkspaceCwd(service.ctx, {
    explicitCwd: existing.targetWorkspaceRoot ?? existing.workspaceRoot,
    sessionId: existing.sessionId,
    signal,
  });
  const workspaceContext = existing.workspaceContext ?? await inspectWorkspaceContext(service, cwd, signal);
  const anchor = new RunParentAnchor({
    ctx: service.ctx,
    runId,
    sessionId: existing.sessionId,
    initialParent: null,
    cwd: workspaceContext.gitRoot ?? cwd,
    defaultSelection: service.catalogService?.currentDefaultSelection?.() ?? null,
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
  service.eventBus.publish('plan:progress', { runId, sessionId: existing.sessionId, ...existing.planProgress });
  service.eventBus.publish('run:updated', { run: existing });

  try {
    const {
      graph,
      rationale,
      usedFallback = false,
      plannerError = null,
      plannerRoute = null,
      taskDomain = null,
    } = await service.orchestrator.synthesizePlan({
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
        service.eventBus.publish(type, { runId, sessionId: existing.sessionId, ...payload });
      },
      onChildStarted: (childId, label) => {
        service.narratorService?.renameChildSession?.(childId, label, settings);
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
    await service.repository.saveRun(existing);
    service.eventBus.publish('graph:mutated', { runId, sessionId: existing.sessionId, graph: existing.graph, reason: 'orchestrator-replan', hint });
    service.eventBus.publish('run:updated', { run: existing });
    return structuredClone(existing);
  } catch (error) {
    existing.status = prevStatus;
    existing.updatedAt = Date.now();
    await service.repository.saveRun(existing).catch(() => {});
    service.eventBus.publish('run:updated', { run: existing });
    throw error;
  } finally {
    await anchor.dispose().catch(() => {});
  }
}

export async function swapPersistedNodeRoute(service, runId, nodeId, route, options = {}) {
  const existing = service.repository.getRun(runId);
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
    const settings = service.getSettings();
    const catalog = await service.catalogService.listCatalog({ benchmarkOverrides: settings.benchmarkOverrides })
      .catch(() => ({ models: [] }));
    const entry = service.catalogService?.findModel?.(catalog, merged.provider, merged.model);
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
  await service.repository.saveRun(existing);
  service.eventBus.publish('graph:mutated', { runId, sessionId: existing.sessionId, graph: existing.graph, reason: `route-swap-${safeTarget}`, nodeId, target: safeTarget });
  service.eventBus.publish('run:updated', { run: existing });
  return structuredClone(existing);
}

export async function batchSwapPersistedRoutes(service, runId, updates = []) {
  const existing = service.repository.getRun(runId);
  if (!existing) throw new NotFoundError(`Factory run "${runId}" not found`);
  const settings = service.getSettings();
  const catalog = await service.catalogService.listCatalog({ benchmarkOverrides: settings.benchmarkOverrides })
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
    const entry = service.catalogService?.findModel?.(catalog, merged.provider, merged.model);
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
    await service.repository.saveRun(existing);
    service.eventBus.publish('graph:mutated', { runId, sessionId: existing.sessionId, graph: existing.graph, reason: 'batch-route-swap', updatedNodeIds });
    service.eventBus.publish('run:updated', { run: existing });
  }
  return { run: structuredClone(existing), updatedNodeIds, skipped };
}

export async function updatePersistedRunLimits(service, runId, limits = {}) {
  const planning = service.planningControllers.get(runId);
  const target = planning?.run ?? service.repository.getRun(runId);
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

  if (target.telemetry && typeof target.telemetry === 'object') {
    const quotaOverview = service.catalogService?.getQuotaService?.()?.getOverview?.() ?? null;
    const syncTracker = new RunCostTracker({
      limitMode: target.limitMode,
      budgetUsd: target.budgetUsd,
      maxTokens: target.maxTokens,
      providerQuotaLimits: target.providerQuotaLimits,
      initialQuotaOverview: quotaOverview,
      initialTelemetry: target.telemetry,
      ctx: service.ctx,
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
  await service.repository.saveRun(target);
  service.eventBus.publish('run:updated', { run: target });
  return structuredClone(target);
}
