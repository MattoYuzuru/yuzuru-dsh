import { validateAndNormalizeGraph } from '../domain/graph-validator.js';
import { sanitizeId } from '../domain/schemas.js';
import {
  appendLearning,
  createDeferred,
  listArtifactRelPathsSafe,
  pushNodeHint,
} from './runtime-helpers.js';

export async function maybeRunFlowObserverCheckpoint(ctrl, settledNode, runSignal) {
  if (!ctrl.flowObserver || ctrl.settings?.enableFlowObserver === false || runSignal?.aborted) return;
  const layers = Array.isArray(ctrl.run.graph?.layers) ? ctrl.run.graph.layers : [];
  const layerIndex = layers.findIndex(layer => Array.isArray(layer) && layer.includes(settledNode.id));
  const nodeMap = new Map((ctrl.run.graph?.nodes ?? []).map(n => [n.id, n]));
  const isTerminalStatus = s => ['completed', 'skipped', 'blocked', 'failed', 'cancelled'].includes(s);

  let trigger = null;
  const layerKey = `${ctrl.run.graph?.version ?? 1}:${layerIndex}`;
  if (layerIndex >= 0 && !ctrl.observedLayers.has(layerKey)) {
    const allLayerDone = layers[layerIndex].every(id => isTerminalStatus(nodeMap.get(id)?.status));
    if (allLayerDone) {
      ctrl.observedLayers.add(layerKey);
      trigger = 'layer-completed';
    }
  }
  if (!trigger && settledNode.status === 'blocked') {
    trigger = 'node-blocked';
  }
  if (!trigger) return;

  const artifactList = await listArtifactRelPathsSafe(ctrl.artifactsDir);
  const checkpoint = await ctrl.flowObserver.inspectCheckpoint({
    run: ctrl.run,
    trigger,
    completedNode: settledNode,
    layerIndex: layerIndex >= 0 ? layerIndex : 0,
    artifactList,
    catalog: ctrl.catalog,
    settings: ctrl.settings,
    signal: runSignal,
  });

  if (!Array.isArray(ctrl.run.observerCheckpoints)) ctrl.run.observerCheckpoints = [];
  ctrl.run.observerCheckpoints.push(checkpoint);
  if (ctrl.run.observerCheckpoints.length > 50) ctrl.run.observerCheckpoints.shift();
  ctrl.emit('observer:checkpoint', { checkpoint });

  if (checkpoint.constraintNote) {
    if (!ctrl.run.memory || typeof ctrl.run.memory !== 'object') {
      ctrl.run.memory = { verifiedFacts: [], decisions: [], constraintsAndAccess: [], producedArtifacts: [], openRisks: [], updatedAt: Date.now() };
    }
    if (!Array.isArray(ctrl.run.memory.constraintsAndAccess)) ctrl.run.memory.constraintsAndAccess = [];
    if (!ctrl.run.memory.constraintsAndAccess.includes(checkpoint.constraintNote)) {
      ctrl.run.memory.constraintsAndAccess.push(checkpoint.constraintNote);
      ctrl.run.memory.updatedAt = Date.now();
    }
  }

  if (checkpoint.action === 'inject_guidance' && checkpoint.guidanceByNode && typeof checkpoint.guidanceByNode === 'object') {
    for (const [targetId, msg] of Object.entries(checkpoint.guidanceByNode)) {
      const targetNode = ctrl.run.graph.nodes.find(n => n.id === targetId && n.status === 'pending');
      if (targetNode && typeof msg === 'string' && msg.trim()) {
        const cleanGuidance = pushNodeHint(ctrl.nodeHints, targetId, msg);
        if (cleanGuidance) appendLearning(targetNode, `[FlowObserver]: ${cleanGuidance}`);
      }
    }
    await ctrl.persist().catch(() => {});
    ctrl.emit('run:updated', { run: ctrl.run });
  } else if (checkpoint.action === 'insert_stage' && checkpoint.newStageSpec) {
    try {
      await spliceObserverStage(ctrl, checkpoint.newStageSpec, checkpoint.summary);
    } catch (err) {
      ctrl.addIncident({
        kind: 'observer-warning',
        nodeId: settledNode.id,
        message: `Flow Observer skipped stage splice (${err?.message ?? String(err)})`,
        details: { checkpointId: checkpoint.id, layerIndex },
      });
    }
  } else if (checkpoint.action === 'flag_warning' && checkpoint.warning) {
    ctrl.addIncident({
      kind: 'observer-warning',
      nodeId: settledNode.id,
      message: checkpoint.warning,
      details: { checkpointId: checkpoint.id, layerIndex },
    });
  }
}

export async function spliceObserverStage(ctrl, stageSpec, reasonSummary = '') {
  const existingIds = new Set((ctrl.run.graph?.nodes ?? []).map(n => n.id));
  const newId = sanitizeId(stageSpec.id, `obs-stage-${ctrl.run.graph.nodes.length + 1}`);
  if (existingIds.has(newId)) return false;

  const resolveRole = (role, excludeRoute = null) => ctrl.catalogService?.resolveRouteForRole
    ? ctrl.catalogService.resolveRouteForRole({
        role,
        catalog: ctrl.catalog,
        sessionOverrides: ctrl.run.sessionOverrides,
        settingsRoleRoutes: ctrl.settings?.roleRoutes,
        qualityPreset: ctrl.run.qualityPreset,
        excludeRoute,
        taskDomain: ctrl.run.planMeta?.taskDomain,
        objective: ctrl.run.objective,
        workspaceContext: ctrl.run.workspaceContext,
        providerQuotaLimits: ctrl.run.providerQuotaLimits,
        benchmarkOverrides: ctrl.settings?.benchmarkOverrides,
        quotaAware: ctrl.settings?.quotaAwareAutoRouting !== false,
        quotaGuardPercent: ctrl.settings?.quotaGuardPercent ?? 15,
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
    for (const candidate of ctrl.run.graph.nodes) {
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

  const nextNodes = ctrl.run.graph.nodes.map(n => ({ ...n, dependsOn: [...(n.dependsOn ?? [])] }));
  nextNodes.push(newNode);

  for (const target of nextNodes) {
    if (target.id === newId || !beforeSet.has(target.id)) continue;
    if (!target.dependsOn.includes(newId)) {
      target.dependsOn.push(newId);
    }
  }

  const validated = validateAndNormalizeGraph(
    { ...ctrl.run.graph, version: (ctrl.run.graph.version ?? 1) + 1, nodes: nextNodes },
    {
      workspaceKind: ctrl.run.graph.workspaceKind,
      isGitRepo: ctrl.isGitRepo,
      useWorktrees: ctrl.run.useWorktrees,
      defaultMaxRounds: ctrl.settings?.defaultMaxRounds,
      defaultNodeTimeoutMs: ctrl.settings?.defaultNodeTimeoutMs,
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

  ctrl._applyNormalizedGraphPreservingIdentity(validated, { preserveAllExistingFields: true });
  ctrl.addIncident({
    kind: 'observer-insert-stage',
    nodeId: newId,
    message: reasonSummary || `Flow Observer dynamically inserted stage "${newNode.title}"`,
    details: { insertedNodeId: newId, insertBeforeNodeIds: [...beforeSet] },
  });
  await ctrl.persist().catch(() => {});
  ctrl.emit('graph:mutated', { graph: ctrl.run.graph, reason: 'observer-insert-stage', nodeId: newId });
  ctrl.emit('run:updated', { run: ctrl.run });
  ctrl.wakeScheduler();
  return true;
}

/** Apply an Orchestrator intervention to the live graph & node state. Returns `true` to loop & re-run this node immediately. */
export async function applyInterventionDecision(ctrl, node, decision, signal) {
  switch (decision.action) {
    case 'kill_and_respawn': {
      const targets = decision.targetNodeIds?.length ? decision.targetNodeIds : [node.id];
      for (const tid of targets) {
        const targetNode = ctrl.run.graph.nodes.find(n => n.id === tid);
        if (!targetNode) continue;
        const lastAttempt = targetNode.attempts.at(-1);
        if (lastAttempt && !lastAttempt.killedBy) {
          lastAttempt.status = 'killed';
          lastAttempt.killedBy = 'orchestrator';
          lastAttempt.killReason = decision.rationale || 'Orchestrator Kill & Respawn Fresh';
          lastAttempt.endedAt = lastAttempt.endedAt ?? Date.now();
        }
        ctrl.costTracker.recordRespawn?.(tid, targetNode.role);
        if (targetNode.isolation === 'git-worktree' && ctrl.worktreeManager && tid === node.id) {
          await ctrl.worktreeManager.createBranchWorktree(tid, signal).catch(() => {});
        }
        if (tid !== node.id) {
          if (ctrl.nodeAbortControllers.has(tid)) {
            ctrl.coupledKillQueue.add(tid);
            ctrl.nodeAbortControllers.get(tid)?.abort(new Error('orchestrator-coupled-kill'));
          }
          targetNode.status = 'pending';
        }
      }
      if (decision.newProvider || decision.newModel || decision.newEffort || decision.newMaxTokens) {
        if (decision.target === 'critic' && node.ralph?.enabled) {
          node.ralph.criticRoute = ctrl._mergeRouteWithCatalog({
            provider: decision.newProvider,
            model: decision.newModel,
            reasoningEffort: decision.newEffort,
            maxTokens: decision.newMaxTokens,
          }, node.ralph.criticRoute ?? node.route);
        } else {
          node.route = ctrl._mergeRouteWithCatalog({
            provider: decision.newProvider,
            model: decision.newModel,
            reasoningEffort: decision.newEffort,
            maxTokens: decision.newMaxTokens,
          }, node.route);
        }
      }
      ctrl.addIncident({
        kind: 'kill-respawn',
        nodeId: node.id,
        message: `Orchestrator killed & respawned ${targets.join(', ')} with fresh context: ${decision.rationale}`,
      });
      await ctrl.persist().catch(() => {});
      ctrl.emit('run:updated', { run: ctrl.run });
      return true;
    }

    case 'retry_critic_only': {
      if (node.ralph?.enabled) {
        if (decision.newProvider || decision.newModel || decision.newEffort || decision.newMaxTokens) {
          node.ralph.criticRoute = ctrl._mergeRouteWithCatalog({
            provider: decision.newProvider,
            model: decision.newModel,
            reasoningEffort: decision.newEffort,
            maxTokens: decision.newMaxTokens,
          }, node.ralph.criticRoute ?? node.route);
        }
        ctrl.nodeResumeCriticOnly.add(node.id);
        ctrl.addIncident({
          kind: 'critic-retry',
          nodeId: node.id,
          message: `Orchestrator retrying critic only on "${node.title}" (worker snapshot preserved): ${decision.rationale}`,
        });
        await ctrl.persist().catch(() => {});
        ctrl.emit('graph:mutated', { graph: ctrl.run.graph, reason: 'retry-critic-only', nodeId: node.id });
        ctrl.emit('run:updated', { run: ctrl.run });
        return true;
      }
      return applyInterventionDecision(ctrl, node, { ...decision, action: 'kill_and_respawn' }, signal);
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
          node.ralph.criticRoute = ctrl._mergeRouteWithCatalog(patch, node.ralph.criticRoute ?? node.route);
        } else {
          node.route = ctrl._mergeRouteWithCatalog(patch, node.route);
        }
      }
      if (isCriticTarget && ctrl.nodePreservedSnapshots.has(node.id)) {
        ctrl.nodeResumeCriticOnly.add(node.id);
      } else {
        ctrl.nodeFailoverContinuations.add(node.id);
      }
      await ctrl.persist().catch(() => {});
      ctrl.emit('graph:mutated', { graph: ctrl.run.graph, reason: 'reassign-route', nodeId: node.id });
      ctrl.emit('run:updated', { run: ctrl.run });
      return true;
    }

    case 'split_node': {
      const subSpecs = Array.isArray(decision.splitSubnodes) && decision.splitSubnodes.length >= 2
        ? decision.splitSubnodes.slice(0, 3)
        : null;
      if (!subSpecs) {
        return applyInterventionDecision(ctrl, node, { ...decision, action: 'kill_and_respawn' }, signal);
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
      const nextNodes = ctrl.run.graph.nodes.map((other) => {
        const deps = Array.isArray(other.dependsOn) ? [...other.dependsOn] : [];
        if (deps.includes(node.id)) {
          return { ...other, dependsOn: [...new Set([...deps.filter(d => d !== node.id), ...newIds])] };
        }
        return { ...other, dependsOn: deps };
      });
      nextNodes.push(...addedNodes);
      const validatedSplit = validateAndNormalizeGraph(
        { ...ctrl.run.graph, version: ctrl.run.graph.version + 1, nodes: nextNodes },
        {
          workspaceKind: ctrl.run.graph.workspaceKind,
          isGitRepo: ctrl.isGitRepo,
          useWorktrees: ctrl.run.useWorktrees,
          autoWireIntegrator: false,
          rebuildEdgesFromDependsOn: true,
        },
      );
      ctrl._applyNormalizedGraphPreservingIdentity(validatedSplit, { preserveAllExistingFields: true });
      await ctrl.persist();
      ctrl.emit('graph:mutated', { graph: ctrl.run.graph, reason: 'split-node', nodeId: node.id, newIds });
      return false;
    }

    case 'insert_scout': {
      const scoutId = sanitizeId(`scout-for-${node.id}-${ctrl.run.graph.nodes.length + 1}`, `scout-${Date.now().toString(36)}`);
      const scoutRoute = ctrl.catalogService.resolveRouteForRole({
        role: 'scout',
        catalog: ctrl.catalog,
        sessionOverrides: ctrl.run.sessionOverrides,
        settingsRoleRoutes: ctrl.settings.roleRoutes,
        qualityPreset: ctrl.run.qualityPreset,
        taskDomain: ctrl.run.planMeta?.taskDomain,
        objective: ctrl.run.objective,
        workspaceContext: ctrl.run.workspaceContext,
        providerQuotaLimits: ctrl.run.providerQuotaLimits,
        benchmarkOverrides: ctrl.settings?.benchmarkOverrides,
        quotaAware: ctrl.settings?.quotaAwareAutoRouting !== false,
        quotaGuardPercent: ctrl.settings?.quotaGuardPercent ?? 15,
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
      const nextNodes = ctrl.run.graph.nodes.map((other) => {
        const deps = Array.isArray(other.dependsOn) ? [...other.dependsOn] : [];
        if (other.id === node.id) {
          return { ...other, dependsOn: [...new Set([...deps, scoutId])] };
        }
        return { ...other, dependsOn: deps };
      });
      nextNodes.push(scoutNode);
      node.status = 'pending';
      const validatedScout = validateAndNormalizeGraph(
        { ...ctrl.run.graph, version: ctrl.run.graph.version + 1, nodes: nextNodes },
        { workspaceKind: ctrl.run.graph.workspaceKind, useWorktrees: ctrl.run.useWorktrees, autoWireIntegrator: false },
      );
      ctrl._applyNormalizedGraphPreservingIdentity(validatedScout, { preserveAllExistingFields: true });
      await ctrl.persist();
      ctrl.emit('graph:mutated', { graph: ctrl.run.graph, reason: 'insert-scout', nodeId: node.id, scoutId });
      return false;
    }

    case 'ask_user': {
      const question = decision.questionForUser || decision.rationale || `Clarification needed to unblock "${node.title}"`;
      const deferred = createDeferred();
      deferred.promise.catch(() => {});
      ctrl.hitlGates.set(node.id, { deferred, question, bestDowngradeCandidate: decision.bestDowngradeCandidate ?? null, failoverTarget: decision.failoverTarget ?? 'worker' });
      ctrl.run.pendingQuestions.push({
        id: `q-${Date.now().toString(36)}`,
        nodeId: node.id,
        nodeTitle: node.title,
        question,
        ...(decision.bestDowngradeCandidate ? { bestDowngradeCandidate: decision.bestDowngradeCandidate } : {}),
        ...(decision.checkpointPath ? { checkpointPath: decision.checkpointPath } : {}),
        at: Date.now(),
      });
      node.status = 'waiting-user';
      await ctrl.persist();
      ctrl.emit('hitl:question', { nodeId: node.id, nodeTitle: node.title, question, bestDowngradeCandidate: decision.bestDowngradeCandidate ?? null });
      ctrl.emit('run:updated', { run: ctrl.run });

      const onAbort = () => deferred.reject(signal.reason ?? new Error('Aborted while awaiting user input'));
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      ctrl._executionTimer?.pause();
      let userAnswer = '';
      try {
        userAnswer = await deferred.promise;
      } finally {
        ctrl._executionTimer?.resume();
        signal.removeEventListener('abort', onAbort);
        ctrl.hitlGates.delete(node.id);
        ctrl.run.pendingQuestions = ctrl.run.pendingQuestions.filter(q => q.nodeId !== node.id);
      }
      if (decision.bestDowngradeCandidate && /\b(?:approve_downgrade|downgrade|continue)\b/i.test(String(userAnswer))) {
        if (decision.failoverTarget === 'critic' && node.ralph?.enabled) {
          node.ralph.criticRoute = decision.bestDowngradeCandidate;
        } else {
          node.route = decision.bestDowngradeCandidate;
        }
        ctrl.emit('graph:mutated', { graph: ctrl.run.graph, reason: 'hitl-approved-downgrade', nodeId: node.id });
      }
      node.status = 'running';
      ctrl.emit('run:updated', { run: ctrl.run });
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
