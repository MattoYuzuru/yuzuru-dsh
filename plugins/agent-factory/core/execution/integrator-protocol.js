import { existsSync } from 'node:fs';
import { executeNodeWithRalph } from './ralph-controller.js';

/**
 * Dedicated permanent `Integrator / Merge Specialist` protocol:
 *  1. Stages all upstream Git worktree branches into `_integration` via deterministic 3-way merge.
 *  2. If merge conflicts or remaining unmerged branches exist, constructs a rich `conflictBundle`
 *     so the Integrator Agent resolves every conflict semantically and merges any remaining branches.
 *  3. Runs full acceptance checks + Blind Integration Judge via Ralph Loop v2 on the unified diff.
 *  4. Normalizes the integration tree cleanly against `baseHead` and delivers to the target workspace.
 */
export async function executeIntegratorNode({
  node,
  worktreeManager,
  upstreamBranchNodes,
  upstreamHandoffs,
  parent,
  resolveParent = null,
  refreshQuotaSnapshot = null,
  executor,
  costTracker,
  ctx,
  settings,
  userHints,
  memoryBrief = '',
  failoverBrief = '',
  preserveExistingIntegration = false,
  allowBaselineMatch = false,
  reviewRigor = 'standard',
  permissionsSummary = '',
  workspacePaths = null,
  resumeCriticOnly = false,
  preservedSnapshot = null,
  onCriticFailover = null,
  registerCriticAbort = null,
  artifactFallbackCwd = null,
  onEvent,
  onChildStarted = null,
  checkPausedOrCancelled,
  signal,
  attemptedDigests,
  priorFeedback,
  allowUnsandboxedShell = false,
  intakePermissions = null,
}) {
  const emit = (type, payload) => onEvent?.(type, payload);

  // Artifact-merge mode when workspace is not a Git repository (no worktreeManager)
  if (!worktreeManager) {
    const cwd = artifactFallbackCwd || workspacePaths?.artifactsDir || process.cwd();
    const wrappedOnEvent = (type, payload) => {
      if (type === 'node:updated' && payload?.nodeId === node.id) {
        node.currentPhase = payload.currentPhase ?? null;
      }
      emit(type, payload);
    };
    try {
      return await executeNodeWithRalph({
        node,
        workspaceKind: 'artifact',
        cwd,
        parent,
        resolveParent,
        refreshQuotaSnapshot,
        upstreamHandoffs,
        userHints,
        extraBrief: 'Artifact-Merge Integrator Mode (non-Git workspace): reconcile, unify, and verify all upstream artifacts in this workspace into one cohesive final deliverable.',
        memoryBrief,
        failoverBrief,
        executor,
        costTracker,
        ctx,
        settings,
        onEvent: wrappedOnEvent,
        onChildStarted,
        checkPausedOrCancelled,
        signal,
        attemptedDigests,
        priorFeedback,
        allowBaselineMatch: Boolean(allowBaselineMatch || preserveExistingIntegration),
        reviewRigor,
        permissionsSummary,
        workspacePaths,
        resumeCriticOnly,
        preservedSnapshot,
        onCriticFailover,
        registerCriticAbort,
        allowUnsandboxedShell,
        intakePermissions,
      });
    } finally {
      node.currentPhase = null;
    }
  }

  const branchIds = upstreamBranchNodes.map(n => n.id);

  // Fire animated merge edges from every upstream worktree branch into this Integrator node
  for (const bNode of upstreamBranchNodes) {
    emit('edge:transfer', {
      edgeId: `merge:${bNode.id}->${node.id}`,
      from: bNode.id,
      to: node.id,
      kind: 'merge',
      label: `merge ${bNode.worktreeBranch || bNode.id}`,
      payload: {
        branch: bNode.worktreeBranch,
        summary: bNode.outputSummary,
      },
    });
  }

  let prep;
  if (
    preserveExistingIntegration
    && worktreeManager.integration?.dir
    && existsSync(worktreeManager.integration.dir)
  ) {
    const liveState = typeof worktreeManager.getIntegrationState === 'function'
      ? await worktreeManager.getIntegrationState(signal).catch(() => null)
      : null;
    prep = liveState
      ? { ...liveState, resumedFromFailover: true }
      : {
          clean: true,
          integrationDir: worktreeManager.integration.dir,
          integrationBranch: worktreeManager.integration.branchName,
          baseHead: worktreeManager.baseHead,
          effectiveBaseHead: worktreeManager.effectiveBaseHead || worktreeManager.baseHead,
          mergedBranches: branchIds,
          conflicts: [],
          remainingBranches: [],
          resumedFromFailover: true,
        };
  } else {
    prep = await worktreeManager.prepareIntegrationWorktree(branchIds, signal);
  }
  node.worktreeBranch = prep.integrationBranch;
  node.worktreePath = prep.integrationDir;

  if (!prep.clean) {
    emit('incident', {
      id: `merge-conflict-${Date.now().toString(36)}`,
      kind: 'merge-conflict',
      nodeId: node.id,
      at: Date.now(),
      message: `Merge conflicts detected while merging ${prep.conflicts.map(c => c.branchNodeId).join(', ')} (${prep.conflicts.reduce((s, c) => s + c.files.length, 0)} file(s)) — routing to dedicated Integrator specialist`,
      details: {
        mergedBranches: prep.mergedBranches,
        conflicts: prep.conflicts.map(c => ({ branchNodeId: c.branchNodeId, files: c.files.map(f => f.path) })),
        remainingBranches: prep.remainingBranches,
      },
    });
  }

  const integrationBrief = buildIntegrationBrief(prep, upstreamBranchNodes);

  // If the 3-way merge was already clean and all upstream branches passed, we still run the
  // Integrator inside `prep.integrationDir` so semantic mismatches (duplicate exports, cross-module
  // imports, shared config wiring) are verified and tested as a single coherent unit!
  const wrappedOnEvent = (type, payload) => {
    if (type === 'node:updated' && payload?.nodeId === node.id) {
      node.currentPhase = payload.currentPhase ?? null;
    }
    emit(type, payload);
  };
  let result;
  try {
    result = await executeNodeWithRalph({
      node: {
        ...node,
        ralph: node.ralph?.enabled ? node.ralph : {
          enabled: true,
          maxRounds: Math.max(2, Math.min(4, settings.defaultMaxRounds ?? 4)),
          criticRoute: node.ralph?.criticRoute ?? null,
          criticRoleLabel: 'Integration Judge',
          checks: node.ralph?.checks ?? node.checks ?? [],
          escalateAfterRejects: 2,
          requireFreshContext: true,
        },
      },
      workspaceKind: 'git',
      cwd: prep.integrationDir,
      parent,
      resolveParent,
      refreshQuotaSnapshot,
      upstreamHandoffs,
      userHints,
      extraBrief: integrationBrief,
      memoryBrief,
      failoverBrief,
      executor,
      costTracker,
      ctx,
      settings,
      onEvent: wrappedOnEvent,
      onChildStarted,
      checkPausedOrCancelled,
      signal,
      attemptedDigests,
      priorFeedback,
      allowBaselineMatch: Boolean(allowBaselineMatch || preserveExistingIntegration || (prep.clean && prep.mergedBranches.length > 0)),
      allowHeadAdvance: true,
      diffBaseRevision: prep.effectiveBaseHead || prep.baseHead || null,
      reviewRigor,
      permissionsSummary,
      workspacePaths,
      resumeCriticOnly,
      preservedSnapshot,
      onCriticFailover,
      registerCriticAbort,
      allowUnsandboxedShell,
      intakePermissions,
    });
  } finally {
    node.currentPhase = null;
  }

  if (result.outcome !== 'completed') {
    return result;
  }

  // Normalize any resolved merge commits cleanly against baseHead and deliver to user workspace!
  await worktreeManager.normalizeIntegrationAgainstBase(signal);
  const delivery = await worktreeManager.deliverIntegration({
    mode: settings.worktreeDeliveryMode ?? 'working-tree',
    branchSlug: node.id,
  }, signal);

  emit('integration:delivered', {
    nodeId: node.id,
    delivery,
    mergedBranches: prep.mergedBranches,
    hadConflicts: !prep.clean,
  });

  return {
    ...result,
    delivery,
    hadConflicts: !prep.clean,
  };
}

function buildIntegrationBrief(prep, upstreamBranchNodes) {
  const lines = [
    '=== DEDICATED MERGE & INTEGRATION SPECIALIST BRIEF ===',
    `Integration worktree: ${prep.integrationDir}`,
    `Base HEAD: ${prep.baseHead}`,
    `Upstream parallel branches (${upstreamBranchNodes.length}):`,
    ...upstreamBranchNodes.map(n => `- ${n.id} (${n.title}): branch="${n.worktreeBranch}" | summary: ${n.outputSummary || 'completed'}`),
  ];

  if (prep.resumedFromFailover) {
    lines.push(
      '',
      'RESUMED IN PRESERVED `_integration` WORKTREE (hot model failover):',
      '1. Inspect `git status` and `git diff` first — preserve valid partial merge/integration work already on disk.',
      '2. Finish any remaining conflict resolution, cross-module wiring, and verification tests without discarding prior progress.',
    );
  } else if (prep.clean) {
    lines.push(
      '',
      'Deterministic 3-way Git merge succeeded cleanly with zero textual conflicts.',
      'Your responsibilities:',
      '1. Inspect the combined diff across all merged branches for SEMANTIC conflicts (broken cross-module imports, duplicate exports/routes, conflicting schema versions, missing wiring in entrypoints).',
      '2. Fix any integration glitches, run the full test suite, and ensure all files are cohesive and uncommitted against base HEAD.',
    );
  } else {
    lines.push(
      '',
      'TEXTUAL MERGE CONFLICTS DETECTED during deterministic 3-way merge!',
      `Already merged cleanly: ${prep.mergedBranches.join(', ') || 'none'}`,
      'Conflicting files (conflict markers are currently in the working tree):',
      JSON.stringify(prep.conflicts, null, 2),
    );
    if (prep.remainingBranches?.length > 0) {
      lines.push(
        '',
        'Remaining branches NOT YET merged (after resolving the current conflicts and committing the merge resolution, merge these branches too):',
        ...prep.remainingBranches.map(b => `- git merge --no-ff ${b.branchName}  (node: ${b.nodeId})`),
      );
    }
    lines.push(
      '',
      'Your responsibilities:',
      '1. Resolve EVERY conflict marker preserving the intent and acceptance criteria of ALL contributing branches.',
      '2. Merge any remaining branches listed above cleanly.',
      '3. Verify cross-module wiring and run the full test suite until everything passes cleanly.',
      '4. Do NOT leave any `<<<<<<<`, `=======`, or `>>>>>>>` markers anywhere in the tree.',
    );
  }
  return lines.join('\n');
}
