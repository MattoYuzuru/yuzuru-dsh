import { sanitizeId } from '../domain/schemas.js';
import { ensureSafeRunSubdir } from '../workspace/artifact-browser.js';
import { isFailoverEligibleFailure, MAX_HOT_FAILOVERS_PER_NODE, routeKeyOf } from './failover-manager.js';
import { executeIntegratorNode } from './integrator-protocol.js';
import { capturePartialOutput } from './node-executor.js';
import { executeNodeWithRalph } from './ralph-controller.js';
import {
  appendLearning,
  formatPermissionsSummary,
  isRouteQuotaExceeded,
  listArtifactRelPathsSafe,
} from './runtime-helpers.js';

const MAX_INTERVENTIONS_PER_NODE = 5;

/** Execute one node with full support for worktrees, Integrator, zero-loss hot failover, manual Kill/Respawn, and Orchestrator interventions. */
export async function runSingleNode(ctrl, node, runSignal) {
  const span = ctrl.addTimelineSpan({
    id: `span-${node.id}-${Date.now().toString(36)}`,
    nodeId: node.id,
    role: node.role,
    label: node.title,
    startedAt: Date.now(),
    endedAt: null,
    status: 'running',
  });

  const attemptedDigests = ctrl.nodeAttemptedDigests.get(node.id) ?? new Set();
  ctrl.nodeAttemptedDigests.set(node.id, attemptedDigests);
  const attemptedRoutes = ctrl.nodeAttemptedRoutes.get(node.id) ?? new Set();
  ctrl.nodeAttemptedRoutes.set(node.id, attemptedRoutes);
  let priorFeedback = null;
  const reviewRigor = ctrl.run.intakeContract?.reviewRigor || (ctrl.run.ambitionMode === 'masterpiece' ? 'adversarial' : 'strict');
  const permissionsSummary = formatPermissionsSummary(ctrl.run.intakeContract);
  const intakePermissions = ctrl.run.intakeContract?.permissions && typeof ctrl.run.intakeContract.permissions === 'object' && !Array.isArray(ctrl.run.intakeContract.permissions)
    ? ctrl.run.intakeContract.permissions
    : null;
  const autoFailoverPolicy = ctrl.run.autoFailoverPolicy ?? ctrl.settings?.autoFailoverPolicy ?? 'equivalent-only';

  const registerCriticAbort = (nid, ac) => {
    ctrl.activeCriticAborts.set(nid, ac);
    return () => {
      if (ctrl.activeCriticAborts.get(nid) === ac) ctrl.activeCriticAborts.delete(nid);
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
    if (ctrl.settings?.enableHotFailover === false || autoFailoverPolicy === 'off' || !ctrl.failoverManager) {
      return { replacement: null };
    }
    if (!isFailoverEligibleFailure(failureKind) && failureKind !== 'invalid-critic-verdict') {
      return { replacement: null };
    }
    if (isFailoverEligibleFailure(failureKind)) {
      ctrl.failoverManager.markFailure(failedRoute, ctrl.catalog, { failureKind, reason, resetIn });
    }
    const evaluated = ctrl.failoverManager.evaluatePeerReplacement({
      failedRoute,
      role: 'critic',
      taskDomain: ctrl.run.planMeta?.taskDomain,
      catalog: ctrl.catalog,
      qualityPreset: ctrl.run.qualityPreset,
      costTracker: ctrl.costTracker,
      providerQuotaLimits: ctrl.run.providerQuotaLimits,
      benchmarkOverrides: ctrl.settings?.benchmarkOverrides,
      excludeRoute: node.route,
      quotaGuardPercent: ctrl.settings?.quotaGuardPercent ?? 15,
      failureKind,
      attemptedRoutes: attemptedCriticRoutes,
      autoFailoverPolicy,
      ambitionMode: ctrl.run.ambitionMode ?? 'auto',
    });
    const cp = await ctrl.failoverManager.writeContinuationCheckpoint(ctrl.runDir, {
      runId: ctrl.run.id,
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
      ctrl.addIncident({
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
      ctrl.emit('route:failover', {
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
      ctrl.emit('graph:mutated', { graph: ctrl.run.graph, reason: 'route-failover', nodeId: node.id });
      await ctrl.persist().catch(() => {});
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
      await ctrl.waitIfPaused(runSignal);

      const nodeAc = new AbortController();
      ctrl.nodeAbortControllers.set(node.id, nodeAc);
      const nodeSignal = AbortSignal.any([runSignal, nodeAc.signal]);

      try {
        if (node.route?.provider && node.route?.model) {
          attemptedRoutes.add(routeKeyOf(node.route));
        }
        let nodeCwd = ctrl.workspaceRoot ?? ctrl.artifactsDir;
        let nodeWorkspaceKind = ctrl.run.graph.workspaceKind === 'artifact' ? 'artifact' : (ctrl.isGitRepo ? 'git' : 'artifact');

        if (node.isolation === 'git-worktree' && ctrl.worktreeManager) {
          const wt = ctrl.worktreeManager.branches.get(node.id) ?? await ctrl.worktreeManager.createBranchWorktree(node.id, nodeSignal);
          nodeCwd = wt.dir;
          node.worktreeBranch = wt.branchName;
          node.worktreePath = wt.dir;
          nodeWorkspaceKind = 'git';
        } else if (node.isolation === 'artifact-subdir' || nodeWorkspaceKind === 'artifact') {
          const safeNodeDir = await ensureSafeRunSubdir(ctrl.run, ['artifacts', sanitizeId(node.id, 'node')]);
          nodeCwd = safeNodeDir.path;
          nodeWorkspaceKind = 'artifact';
        }

        const workspacePaths = {
          runDir: ctrl.runDir,
          artifactsDir: ctrl.artifactsDir,
          targetWorkspaceRoot: ctrl.run.targetWorkspaceRoot || ctrl.workspaceRoot || null,
        };

        const upstreamHandoffs = node.dependsOn.map((depId) => {
          const dep = ctrl.run.graph.nodes.find(n => n.id === depId);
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

        const userHints = ctrl.nodeHints.get(node.id) ?? [];
        const memoryBrief = ctrl.narratorService?.formatMemoryForPrompt?.(ctrl.run.memory) ?? '';
        const failoverBrief = ctrl.nodeFailoverBriefs.get(node.id) ?? '';
        const isFailoverContinuation = ctrl.nodeFailoverContinuations.delete(node.id);
        if (failoverBrief) ctrl.nodeFailoverBriefs.delete(node.id);

        const resumeCriticOnly = ctrl.nodeResumeCriticOnly.delete(node.id);
        const preservedSnapshot = resumeCriticOnly ? (ctrl.nodePreservedSnapshots.get(node.id) ?? null) : null;

        const existingWorkspaceFiles = nodeWorkspaceKind === 'artifact' && nodeCwd
          ? await listArtifactRelPathsSafe(nodeCwd, 60)
          : [];
        const isCheckpointResume = Boolean(node._resumedFromCheckpoint);
        if (isCheckpointResume) delete node._resumedFromCheckpoint;
        const allowBaselineOnPass = Boolean(
          isFailoverContinuation || (isCheckpointResume && existingWorkspaceFiles.length > 0),
        );

        let res;

        if (node.role === 'integrator' && (ctrl.worktreeManager || nodeWorkspaceKind === 'artifact')) {
          const upstreamWorktreeNodes = node.dependsOn
            .map(id => ctrl.run.graph.nodes.find(n => n.id === id))
            .filter(n => n && n.isolation === 'git-worktree' && n.status === 'completed');
          const liveParent = ctrl.resolveParent ? await ctrl.resolveParent().catch(() => ctrl.parent) : ctrl.parent;
          res = await executeIntegratorNode({
            node,
            worktreeManager: ctrl.worktreeManager,
            upstreamBranchNodes: upstreamWorktreeNodes,
            upstreamHandoffs,
            parent: liveParent,
            resolveParent: ctrl.resolveParent,
            refreshQuotaSnapshot: () => ctrl.syncQuotaSnapshot({ allowRefresh: true }),
            executor: ctrl.boundExecutor,
            costTracker: ctrl.costTracker,
            ctx: ctrl.ctx,
            settings: ctrl.settings,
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
            allowUnsandboxedShell: ctrl.allowUnsandboxedShell,
            intakePermissions,
            artifactFallbackCwd: nodeCwd,
            onEvent: (t, p) => ctrl.handleNodeEvent(t, p),
            onChildStarted: ctrl._onChildStarted,
            checkPausedOrCancelled: () => ctrl.waitIfPaused(nodeSignal),
            signal: nodeSignal,
            attemptedDigests,
            priorFeedback,
          });
        } else {
          res = await executeNodeWithRalph({
            node,
            workspaceKind: nodeWorkspaceKind,
            cwd: nodeCwd,
            sourceRoot: ctrl.workspaceRoot,
            parent: ctrl.parent,
            resolveParent: ctrl.resolveParent,
            refreshQuotaSnapshot: () => ctrl.syncQuotaSnapshot({ allowRefresh: true }),
            upstreamHandoffs,
            userHints,
            memoryBrief,
            failoverBrief,
            executor: ctrl.executor,
            costTracker: ctrl.costTracker,
            ctx: ctrl.ctx,
            settings: ctrl.settings,
            onEvent: (t, p) => ctrl.handleNodeEvent(t, p),
            onChildStarted: ctrl._onChildStarted,
            checkPausedOrCancelled: () => ctrl.waitIfPaused(nodeSignal),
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
            allowUnsandboxedShell: ctrl.allowUnsandboxedShell,
            intakePermissions,
          });
        }

        node.attemptedDigests = [...attemptedDigests].slice(-12);

        if (ctrl.manualRespawnQueue.delete(node.id)) {
          const last = node.attempts.at(-1);
          if (last && (last.status === 'running' || last.status === 'cancelled') && !last.killedBy) {
            last.status = 'killed';
            last.killedBy = 'user';
            last.killReason = 'Killed & respawned by user';
            last.endedAt = last.endedAt ?? Date.now();
          }
          ctrl.deactivateNodeDynamicEdges(node.id);
          continue;
        }

        if (res.outcome === 'completed') {
          ctrl.nodePreservedSnapshots.delete(node.id);
          node.attemptedDigests = [];
          ctrl.nodeAttemptedDigests.delete(node.id);
          if (node.isolation === 'git-worktree' && ctrl.worktreeManager) {
            await ctrl.worktreeManager.commitBranchWorktree(node.id, `dsh-factory(${node.id}): ${res.summary?.slice(0, 72) || 'verified'}`, runSignal);
          }
          const actualArtifacts = await ctrl._materializeAndScanNodeArtifacts(node, res);
          ctrl.observerCheckpointsInFlight.add(node.id);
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
            ctrl.deactivateNodeDynamicEdges(node.id);
            span.endedAt = Date.now();
            span.status = 'completed';
            await ctrl.writeLearningsFile();
            await ctrl.persist().catch(() => {});
            await ctrl._maybeRunFlowObserverCheckpoint(node, runSignal);
          } finally {
            ctrl.observerCheckpointsInFlight.delete(node.id);
          }
          ctrl.emit('run:updated', { run: ctrl.run });
          ctrl._scheduleNodeNarration(node);
          ctrl.wakeScheduler();
          return;
        }

        const escalation = res.escalation ?? { kind: 'error', reason: 'Node failed to converge' };
        if (escalation.preservedSnapshot) {
          ctrl.nodePreservedSnapshots.set(node.id, escalation.preservedSnapshot);
        }
        priorFeedback = escalation.feedback ?? priorFeedback;
        const orchNodeId = ctrl.run.graph.nodes.find(n => n.role === 'orchestrator')?.id ?? 'orchestrator';

        if (
          isFailoverEligibleFailure(escalation.kind)
          && ctrl.settings?.enableHotFailover !== false
          && autoFailoverPolicy !== 'off'
          && ctrl.failoverManager
        ) {
          const isCritic = escalation.target === 'critic' && Boolean(node.ralph?.enabled);
          const failedRoute = escalation.failedRoute ?? (isCritic ? (node.ralph?.criticRoute ?? node.route) : node.route);
          ctrl.failoverManager.markFailure(failedRoute, ctrl.catalog, {
            failureKind: escalation.kind,
            reason: escalation.reason,
            resetIn: escalation.resetIn ?? null,
          });

          const usedFailovers = ctrl.nodeFailoverCount.get(node.id) ?? 0;
          const evaluated = usedFailovers < MAX_HOT_FAILOVERS_PER_NODE
            ? ctrl.failoverManager.evaluatePeerReplacement({
                failedRoute,
                role: isCritic ? 'critic' : node.role,
                taskDomain: ctrl.run.planMeta?.taskDomain,
                catalog: ctrl.catalog,
                qualityPreset: ctrl.run.qualityPreset,
                costTracker: ctrl.costTracker,
                providerQuotaLimits: ctrl.run.providerQuotaLimits,
                benchmarkOverrides: ctrl.settings?.benchmarkOverrides,
                excludeRoute: isCritic ? node.route : (node.ralph?.criticRoute ?? null),
                quotaGuardPercent: ctrl.settings?.quotaGuardPercent ?? 15,
                failureKind: escalation.kind,
                attemptedRoutes: isCritic ? null : attemptedRoutes,
                autoFailoverPolicy,
                ambitionMode: ctrl.run.ambitionMode ?? 'auto',
              })
            : { replacement: null, reason: 'failover-limit-reached', bestDowngradeCandidate: null };

          let partialOutput = null;
          if (!isCritic) {
            partialOutput = await capturePartialOutput(ctrl.ctx, {
              childId: escalation.childId ?? null,
              cwd: escalation.cwd ?? nodeCwd,
              workspaceKind: escalation.workspaceKind ?? nodeWorkspaceKind,
              rawText: escalation.rawText ?? '',
              signal: nodeSignal,
            });
          }

          const checkpoint = await ctrl.failoverManager.writeContinuationCheckpoint(ctrl.runDir, {
            runId: ctrl.run.id,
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
            ctrl.nodeFailoverCount.set(node.id, usedFailovers + 1);
            if (!isCritic) {
              attemptedRoutes.add(routeKeyOf(replacement));
              const handoffBrief = ctrl.failoverManager.buildSeamlessContinuationBrief({
                failedRoute,
                replacementRoute: replacement,
                failureKind: escalation.kind,
                reason: escalation.reason,
                partialOutput,
                memory: ctrl.run.memory,
                priorFeedback: priorFeedback ? JSON.stringify(priorFeedback, null, 2) : '',
                checkpointPath: checkpoint?.path ?? null,
              });
              ctrl.nodeFailoverBriefs.set(node.id, handoffBrief);
              ctrl.nodeFailoverContinuations.add(node.id);
              node.route = replacement;
            } else {
              node.ralph.criticRoute = replacement;
              if (escalation.preservedSnapshot) {
                ctrl.nodeResumeCriticOnly.add(node.id);
              } else {
                ctrl.nodeFailoverContinuations.add(node.id);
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
            ctrl.addIncident({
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
            ctrl.emit('route:failover', {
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
            ctrl.emit('graph:mutated', { graph: ctrl.run.graph, reason: 'route-failover', nodeId: node.id });
            await ctrl.persist().catch(() => {});
            ctrl.emit('run:updated', { run: ctrl.run });
            ctrl.deactivateNodeDynamicEdges(node.id);
            continue;
          }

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
            const shouldContinueAfterHitl = await ctrl.applyIntervention(node, {
              action: 'ask_user',
              rationale: `Paused awaiting user decision after ${escalation.kind} (no equivalent peer)`,
              questionForUser: qText,
              bestDowngradeCandidate: bestDown ?? null,
              failoverTarget: isCritic ? 'critic' : 'worker',
              checkpointPath: checkpoint?.path ?? null,
            }, nodeSignal);
            if (shouldContinueAfterHitl) {
              if (isCritic && escalation.preservedSnapshot) {
                ctrl.nodeResumeCriticOnly.add(node.id);
              } else {
                ctrl.nodeFailoverContinuations.add(node.id);
              }
              continue;
            }
          }
        }

        if (escalation.kind === 'quota-limit-exceeded') {
          const currentBudget = ctrl.costTracker.budgetStatus();
          if (escalation.target === 'critic' && node.ralph?.enabled) {
            const prevCritic = node.ralph.criticRoute ?? node.route;
            const altCritic = ctrl.findQuotaAlternativeRoute(
              { ...node, role: 'critic', route: prevCritic },
              escalation.exceededProviders ?? [prevCritic?.provider],
              node.route,
              currentBudget,
            );
            if (altCritic) {
              const prevStr = `${prevCritic?.provider}/${prevCritic?.model}`;
              node.ralph.criticRoute = altCritic;
              ctrl.nodeFailoverContinuations.add(node.id);
              ctrl.addIncident({
                kind: 'quota-reroute',
                nodeId: node.id,
                message: `Critic quota limit hit on ${prevStr}; auto-rerouted critic for "${node.title}" to ${altCritic.provider}/${altCritic.model}`,
              });
              ctrl.emit('graph:mutated', { graph: ctrl.run.graph, reason: 'quota-reroute-critic', nodeId: node.id });
              ctrl.deactivateNodeDynamicEdges(node.id);
              continue;
            }
          } else {
            const altRoute = ctrl.findQuotaAlternativeRoute(
              node,
              escalation.exceededProviders ?? [node.route?.provider],
              null,
              currentBudget,
            );
            if (altRoute) {
              const prevRouteStr = `${node.route?.provider}/${node.route?.model}`;
              node.route = altRoute;
              ctrl.addIncident({
                kind: 'quota-reroute',
                nodeId: node.id,
                message: `Quota limit hit on ${prevRouteStr}; auto-rerouted "${node.title}" to ${altRoute.provider}/${altRoute.model}`,
              });
              ctrl.emit('graph:mutated', { graph: ctrl.run.graph, reason: 'quota-reroute', nodeId: node.id });
              ctrl.deactivateNodeDynamicEdges(node.id);
              continue;
            }
          }
          node.status = 'blocked';
          node.currentPhase = null;
          node.outputSummary = `Escalated (quota-limit-exceeded): ${escalation.reason}`;
          ctrl.addIncident({
            kind: 'quota-limit-exceeded',
            nodeId: node.id,
            message: `${node.title}: ${escalation.reason}`,
            details: escalation,
          });
          ctrl.deactivateNodeDynamicEdges(node.id);
          span.endedAt = Date.now();
          span.status = 'blocked';
          ctrl.emit('run:updated', { run: ctrl.run });
          ctrl._scheduleNodeNarration(node);
          return;
        }

        ctrl.upsertDynamicEdge({
          id: `blocker:${node.id}->${orchNodeId}`,
          from: node.id,
          to: orchNodeId,
          kind: 'blocker',
          label: `! ${escalation.kind}`,
          active: true,
          lastPayload: escalation,
        });
        ctrl.addIncident({
          kind: escalation.kind || 'blocker',
          nodeId: node.id,
          message: `${node.title}: ${escalation.reason}`,
          details: escalation,
        });
        ctrl.emit('blocker:escalated', { nodeId: node.id, to: orchNodeId, escalation });

        const interventionsUsed = ctrl.nodeInterventionsCount.get(node.id) ?? 0;
        if (interventionsUsed >= MAX_INTERVENTIONS_PER_NODE || escalation.kind === 'budget-exceeded') {
          node.status = 'blocked';
          node.currentPhase = null;
          node.outputSummary = `Escalated (${escalation.kind}): ${escalation.reason}`;
          span.endedAt = Date.now();
          span.status = 'blocked';
          ctrl.deactivateNodeDynamicEdges(node.id);
          ctrl.emit('run:updated', { run: ctrl.run });
          ctrl._scheduleNodeNarration(node);
          await ctrl._maybeRunFlowObserverCheckpoint(node, runSignal);
          return;
        }

        ctrl.nodeInterventionsCount.set(node.id, interventionsUsed + 1);
        node.interventionsUsed = interventionsUsed + 1;
        const decision = await ctrl.orchestrator.decideIntervention({
          run: ctrl.run,
          blockedNode: node,
          escalation,
          catalog: ctrl.catalog,
          failoverManager: ctrl.failoverManager,
          parent: ctrl.parent,
          resolveParent: ctrl.resolveParent,
          cwd: ctrl.workspaceRoot ?? ctrl.artifactsDir,
          settings: ctrl.settings,
          costTracker: ctrl.costTracker,
          onEvent: (t, p) => ctrl.handleNodeEvent(t, p),
          onChildStarted: ctrl._onChildStarted,
          signal: nodeSignal,
        });

        ctrl.deactivateEdge(`blocker:${node.id}->${orchNodeId}`);

        const interventionRec = {
          id: `int-${Date.now().toString(36)}`,
          at: Date.now(),
          nodeId: node.id,
          escalationKind: escalation.kind,
          ...decision,
        };
        ctrl.run.interventions.push(interventionRec);
        ctrl.upsertDynamicEdge({
          id: `intervention:${orchNodeId}->${node.id}`,
          from: orchNodeId,
          to: node.id,
          kind: 'intervention',
          label: decision.action.replace(/_/g, ' '),
          active: true,
          lastPayload: interventionRec,
        });
        ctrl.emit('intervention', interventionRec);

        if (decision.lesson) {
          appendLearning(node, `[Orchestrator ${decision.action}]: ${decision.lesson}`);
        }
        await ctrl.writeLearningsFile();

        const shouldContinue = await ctrl.applyIntervention(node, decision, nodeSignal);
        ctrl.deactivateEdge(`intervention:${orchNodeId}->${node.id}`);
        ctrl.deactivateEdge(`ralph-loop:${node.id}->${node.id}`);

        if (!shouldContinue) {
          node.currentPhase = null;
          ctrl.deactivateNodeDynamicEdges(node.id);
          span.endedAt = Date.now();
          span.status = node.status;
          ctrl.emit('run:updated', { run: ctrl.run });
          if (node.status === 'blocked' || node.status === 'failed') {
            ctrl._scheduleNodeNarration(node);
            await ctrl._maybeRunFlowObserverCheckpoint(node, runSignal);
          }
          return;
        }
      } catch (error) {
        if (ctrl.coupledKillQueue.delete(node.id) && !runSignal.aborted) {
          node.status = 'pending';
          node.currentPhase = null;
          ctrl.deactivateNodeDynamicEdges(node.id);
          ctrl.wakeScheduler();
          return;
        }
        if (ctrl.manualRespawnQueue.delete(node.id) && !runSignal.aborted) {
          ctrl.hitlGates.delete(node.id);
          ctrl.run.pendingQuestions = ctrl.run.pendingQuestions.filter(q => q.nodeId !== node.id);
          const last = node.attempts.at(-1);
          if (last && (last.status === 'running' || last.status === 'cancelled') && !last.killedBy) {
            last.status = 'killed';
            last.killedBy = 'user';
            last.killReason = 'Killed & respawned by user';
            last.endedAt = last.endedAt ?? Date.now();
          }
          node.status = 'running';
          ctrl.deactivateNodeDynamicEdges(node.id);
          ctrl.emit('run:updated', { run: ctrl.run });
          continue;
        }
        throw error;
      } finally {
        ctrl.nodeAbortControllers.delete(node.id);
        ctrl.activeCriticAborts.delete(node.id);
        ctrl.deactivateNodeDynamicEdges(node.id);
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
