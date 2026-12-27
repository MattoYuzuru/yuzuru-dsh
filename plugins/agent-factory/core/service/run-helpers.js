import { mkdir, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateAndNormalizeGraph } from '../domain/graph-validator.js';
import { sanitizeId } from '../domain/schemas.js';
import { estimateRunProgressAndEta } from '../execution/cost-tracker.js';
import { ensureSafeRunSubdir, resolveRunRootDir } from '../workspace/artifact-browser.js';
import { detectGitRoot, detectRepoChecks, hasGitCommits, runGit } from '../workspace/snapshot.js';
import { WorktreeManager } from '../workspace/worktree-manager.js';

const REUSABLE_ASSET_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|py|sh|go|rs|json|yaml|yml|toml)$/i;
const TERMINAL_WORKTREE_STATUSES = new Set(['completed', 'stopped', 'cancelled']);

export function pickExplicit(...values) {
  for (const v of values) {
    if (v !== null && v !== undefined && v !== '') return v;
  }
  return null;
}

export function markPlanningStopped(run, reason) {
  const now = Date.now();
  run.stopReason = reason;
  run.status = 'stopped';
  run.endedAt = run.updatedAt = now;
  run.planProgress = { ...run.planProgress, stage: 'stopped', message: reason, updatedAt: now };
  run.progress = estimateRunProgressAndEta?.(run, now) ?? run.progress;
}

export function applyNormalizedGraphEdit(run, nextRawGraph, settings) {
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

export async function inspectWorkspaceContext(service, cwd, signal) {
  if (!cwd) {
    return { cwd: null, isGitRepo: false, hasCommits: false, gitRoot: null, topLevelEntries: [], detectedChecks: [] };
  }
  const gitRoot = await detectGitRoot(cwd, signal);
  const hasCommits = gitRoot ? await hasGitCommits(gitRoot, signal).catch(() => false) : false;
  const root = gitRoot ?? cwd;
  if (gitRoot && !service.prunedRoots.has(gitRoot)) {
    service.prunedRoots.add(gitRoot);
    const activeIds = new Set(service.activeControllers.keys());
    try {
      for (const persisted of service.repository.listRuns({ limit: 200 }) ?? []) {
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

export async function ensureGitInitialized(targetDir, signal) {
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

export async function ensureInlineDeliverablesMaterialized(run) {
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

export async function hasExistingNodeArtifactFiles(run, nodeId) {
  if (!run || !nodeId) return false;
  try {
    resolveRunRootDir(run);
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

export function summarizeRunForList(run) {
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
