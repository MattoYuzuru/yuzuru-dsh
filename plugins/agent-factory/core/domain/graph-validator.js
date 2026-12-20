import { ValidationError } from './errors.js';
import { normalizeEdgeSpec, normalizeNodeSpec } from './schemas.js';

/**
 * Validate, normalize, and enrich a `FactoryGraph`:
 *  - Ensures unique node IDs and valid edge references
 *  - Reconciles `dependsOn` <-> `data`/`merge` edges bidirectionally
 *  - Verifies the macro execution graph (`data` + `merge` edges) is strictly a DAG (no deadlocks)
 *  - Ensures Ralph loopback edges & Blocker escalation edges to the orchestrator are synthesized cleanly
 *  - Auto-checks worktree convergence (flags or wires a dedicated `integrator` node if parallel worktree branches exist)
 *  - Computes deterministic topological layers (`layers: string[][]`) used by both scheduler and SVG layout
 */
export function validateAndNormalizeGraph(rawGraph, options = {}) {
  if (!rawGraph || typeof rawGraph !== 'object') {
    throw new ValidationError('Factory graph must be an object');
  }
  const rawNodes = Array.isArray(rawGraph.nodes) ? rawGraph.nodes : [];
  if (rawNodes.length === 0) {
    throw new ValidationError('Factory graph must contain at least one node');
  }
  if (rawNodes.length > 64) {
    throw new ValidationError('Factory graph exceeds maximum node count (64)');
  }

  const workspaceKind = ['git', 'artifact', 'hybrid'].includes(rawGraph.workspaceKind)
    ? rawGraph.workspaceKind
    : (options.workspaceKind ?? 'git');

  const isGitAvailable = options.isGitRepo !== false;
  const effectiveNodeWorkspaceKind = workspaceKind === 'artifact'
    ? 'artifact'
    : (workspaceKind === 'hybrid' && !isGitAvailable ? 'artifact' : 'git');

  const nodes = [];
  const nodeMap = new Map();
  for (let i = 0; i < rawNodes.length; i++) {
    const node = normalizeNodeSpec(rawNodes[i], i, {
      workspaceKind: effectiveNodeWorkspaceKind,
      useWorktrees: options.useWorktrees !== false && isGitAvailable,
      defaultMaxRounds: options.defaultMaxRounds,
      defaultNodeTimeoutMs: options.defaultNodeTimeoutMs,
    });
    if (!isGitAvailable && node.isolation === 'git-worktree') {
      node.isolation = 'artifact-subdir';
    }
    if (nodeMap.has(node.id)) {
      throw new ValidationError(`Duplicate node id "${node.id}"`);
    }
    nodeMap.set(node.id, node);
    nodes.push(node);
  }

  // Normalize explicit edges and reconcile with node.dependsOn
  const edgeMap = new Map();
  const addEdge = (edge) => {
    if (!nodeMap.has(edge.from) || !nodeMap.has(edge.to)) {
      throw new ValidationError(`Edge "${edge.id}" references unknown node ("${edge.from}" -> "${edge.to}")`);
    }
    if (edge.from === edge.to && edge.kind !== 'ralph-loop') {
      throw new ValidationError(`Self-loop edge "${edge.id}" is only permitted for kind="ralph-loop"`);
    }
    const existing = edgeMap.get(edge.id);
    if (!existing) edgeMap.set(edge.id, edge);
  };

  const rawEdges = Array.isArray(rawGraph.edges) ? rawGraph.edges : [];
  const rebuildEdgesFromDependsOn = options.rebuildEdgesFromDependsOn === true;
  for (let i = 0; i < rawEdges.length; i++) {
    const edge = normalizeEdgeSpec(rawEdges[i], i);
    // When callers mutate `nodes[].dependsOn` directly (e.g. `split_node`, `editPlan`,
    // `_spliceObserverStage`), skip stale `data`/`merge` edges so pruned dependencies never resurrect.
    if (rebuildEdgesFromDependsOn && (edge.kind === 'data' || edge.kind === 'merge')) {
      continue;
    }
    if (!nodeMap.has(edge.from) || !nodeMap.has(edge.to)) {
      if (rebuildEdgesFromDependsOn) continue;
    }
    addEdge(edge);
    if (edge.kind === 'data' || edge.kind === 'merge') {
      const target = nodeMap.get(edge.to);
      if (target && !target.dependsOn.includes(edge.from)) {
        target.dependsOn.push(edge.from);
      }
    }
  }

  // Ensure every node.dependsOn has a matching data/merge edge
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!nodeMap.has(dep)) {
        throw new ValidationError(`Node "${node.id}" depends on unknown node "${dep}"`);
      }
      if (dep === node.id) {
        throw new ValidationError(`Node "${node.id}" cannot depend on itself`);
      }
      const depNode = nodeMap.get(dep);
      const isMerge = node.role === 'integrator' && depNode?.isolation === 'git-worktree';
      const dataId = `data:${dep}->${node.id}`;
      const mergeId = `merge:${dep}->${node.id}`;
      if (!edgeMap.has(dataId) && !edgeMap.has(mergeId)) {
        addEdge(normalizeEdgeSpec({
          id: isMerge ? mergeId : dataId,
          from: dep,
          to: node.id,
          kind: isMerge ? 'merge' : 'data',
          label: isMerge ? 'branch merge' : '',
        }));
      }
    }
  }

  // Auto-wire a dedicated permanent Integrator node if git-worktree nodes exist without a downstream integrator
  const worktreeNodes = nodes.filter(n => n.isolation === 'git-worktree');
  const hasIntegrator = nodes.some(n => n.role === 'integrator');
  if (worktreeNodes.length > 0 && !hasIntegrator && options.autoWireIntegrator !== false) {
    const integratorId = nodeMap.has('integrator') ? `integrator-${nodes.length + 1}` : 'integrator';
    const seenChecks = new Set();
    const dedupedChecks = [];
    for (const wt of worktreeNodes) {
      for (const chk of [...(wt.checks ?? []), ...(wt.ralph?.checks ?? [])]) {
        const sig = `${chk.kind}|${chk.command ?? ''}|${chk.target ?? ''}|${(chk.files ?? []).join(',')}`;
        if (!seenChecks.has(sig)) {
          seenChecks.add(sig);
          dedupedChecks.push(chk);
        }
        if (dedupedChecks.length >= 16) break;
      }
      if (dedupedChecks.length >= 16) break;
    }
    const wtIds = new Set(worktreeNodes.map(n => n.id));
    const integratorNode = normalizeNodeSpec({
      id: integratorId,
      title: 'Merge & Integration Specialist',
      role: 'integrator',
      objective: 'Merge all isolated builder worktree branches, resolve any merge or semantic conflicts, run the complete test suite, and verify unified integration quality.',
      acceptanceCriteria: [
        'All parallel builder branches are cleanly merged with zero conflict markers or regressions',
        'Full repository test suite and checks pass on the unified integration tree',
        'Independent blind integration review approves the combined diff',
      ],
      toolProfile: 'integrator',
      isolation: 'none',
      dependsOn: worktreeNodes.map(n => n.id),
      ralph: {
        enabled: true,
        maxRounds: Math.max(2, Math.min(4, options.defaultMaxRounds ?? 4)),
        criticRoleLabel: 'Integration Judge',
        checks: dedupedChecks,
        escalateAfterRejects: 2,
      },
    }, nodes.length, { workspaceKind: 'git', useWorktrees: false });
    if (nodes.length + 1 > 64) {
      throw new ValidationError('Factory graph exceeds maximum node count (64) after auto-wiring the integrator');
    }
    nodes.push(integratorNode);
    nodeMap.set(integratorNode.id, integratorNode);
    for (const wt of worktreeNodes) {
      addEdge(normalizeEdgeSpec({
        id: `merge:${wt.id}->${integratorNode.id}`,
        from: wt.id,
        to: integratorNode.id,
        kind: 'merge',
        label: 'worktree merge',
      }));
    }
    // Splice integrator BEFORE any downstream terminal nodes (e.g. synthesizer/reviewer) that depended on worktree branches
    for (const downstream of nodes) {
      if (downstream.id === integratorNode.id || wtIds.has(downstream.id)) continue;
      const matchedWtDeps = downstream.dependsOn.filter(d => wtIds.has(d));
      if (matchedWtDeps.length > 0 && matchedWtDeps.length === worktreeNodes.length) {
        downstream.dependsOn = [
          ...downstream.dependsOn.filter(d => !wtIds.has(d)),
          integratorNode.id,
        ];
        for (const wtId of matchedWtDeps) {
          edgeMap.delete(`data:${wtId}->${downstream.id}`);
          edgeMap.delete(`merge:${wtId}->${downstream.id}`);
        }
        addEdge(normalizeEdgeSpec({
          id: `data:${integratorNode.id}->${downstream.id}`,
          from: integratorNode.id,
          to: downstream.id,
          kind: 'data',
          label: 'integrated output',
        }));
      }
    }
  }

  // Compute DAG topological order and layers (Kahn's algorithm) over `dependsOn`
  const inDegree = new Map();
  const children = new Map();
  for (const node of nodes) {
    inDegree.set(node.id, node.dependsOn.length);
    children.set(node.id, []);
  }
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      children.get(dep).push(node.id);
    }
  }

  const layers = [];
  let frontier = nodes.filter(n => inDegree.get(n.id) === 0).map(n => n.id);
  let visited = 0;
  const layerOf = new Map();

  while (frontier.length > 0) {
    const currentLayer = [...frontier];
    layers.push(currentLayer);
    const nextFrontier = [];
    for (const id of currentLayer) {
      visited++;
      layerOf.set(id, layers.length - 1);
      for (const childId of children.get(id)) {
        const nextDeg = inDegree.get(childId) - 1;
        inDegree.set(childId, nextDeg);
        if (nextDeg === 0) nextFrontier.push(childId);
      }
    }
    frontier = nextFrontier;
  }

  if (visited !== nodes.length) {
    const cyclic = nodes.filter(n => (inDegree.get(n.id) ?? 0) > 0).map(n => n.id);
    throw new ValidationError(
      `Dependency cycle detected in macro DAG involving nodes: ${cyclic.join(', ')}. Use ralph policies for iterative cycles.`,
      { cyclic },
    );
  }

  // Barycenter crossing-minimization across topological layers (2 alternating top-down / bottom-up sweeps)
  if (layers.length > 1) {
    const origIndex = new Map(nodes.map((n, idx) => [n.id, idx]));
    const posInLayer = new Map();
    const updateLayerPositions = (layer) => {
      const denom = Math.max(1, layer.length - 1);
      for (let i = 0; i < layer.length; i++) {
        posInLayer.set(layer[i], layer.length > 1 ? i / denom : 0.5);
      }
    };
    for (const layer of layers) updateLayerPositions(layer);

    const compareByBarycenter = (scores) => (a, b) => {
      const sa = scores.get(a);
      const sb = scores.get(b);
      if (Math.abs(sa - sb) > 1e-9) return sa - sb;
      const ga = nodeMap.get(a)?.group ?? '';
      const gb = nodeMap.get(b)?.group ?? '';
      if (ga !== gb) {
        if (!ga) return 1;
        if (!gb) return -1;
        return ga < gb ? -1 : 1;
      }
      return (origIndex.get(a) ?? 0) - (origIndex.get(b) ?? 0);
    };

    for (let sweep = 0; sweep < 2; sweep++) {
      // Top-down pass: layer 1..L-1 ordered by average parent position in prior layers
      for (let li = 1; li < layers.length; li++) {
        const layer = layers[li];
        if (layer.length <= 1) continue;
        const scores = new Map();
        for (const id of layer) {
          const parents = (nodeMap.get(id)?.dependsOn ?? []).filter(p => (layerOf.get(p) ?? -1) < li);
          if (parents.length > 0) {
            let sum = 0;
            for (const p of parents) sum += (posInLayer.get(p) ?? 0.5);
            scores.set(id, sum / parents.length);
          } else {
            scores.set(id, posInLayer.get(id) ?? 0.5);
          }
        }
        layer.sort(compareByBarycenter(scores));
        updateLayerPositions(layer);
      }

      // Bottom-up pass: layer L-2..0 ordered by average child position in subsequent layers
      for (let li = layers.length - 2; li >= 0; li--) {
        const layer = layers[li];
        if (layer.length <= 1) continue;
        const scores = new Map();
        for (const id of layer) {
          const kids = (children.get(id) ?? []).filter(c => (layerOf.get(c) ?? -1) > li);
          if (kids.length > 0) {
            let sum = 0;
            for (const c of kids) sum += (posInLayer.get(c) ?? 0.5);
            scores.set(id, sum / kids.length);
          } else {
            scores.set(id, posInLayer.get(id) ?? 0.5);
          }
        }
        layer.sort(compareByBarycenter(scores));
        updateLayerPositions(layer);
      }
    }
  }

  // Synthesize explicit Ralph loopback visual edges for nodes with ralph.enabled
  for (const node of nodes) {
    if (node.ralph?.enabled) {
      const loopId = `ralph-loop:${node.id}->${node.id}`;
      if (!edgeMap.has(loopId)) {
        edgeMap.set(loopId, normalizeEdgeSpec({
          id: loopId,
          from: node.id,
          to: node.id,
          kind: 'ralph-loop',
          label: `↻ Ralph 0/${node.ralph.maxRounds}`,
        }));
      }
    }
  }

  const shortTitle = typeof rawGraph.shortTitle === 'string' && rawGraph.shortTitle.trim()
    ? rawGraph.shortTitle.trim().slice(0, 80)
    : null;

  const normalized = {
    version: Number.isSafeInteger(rawGraph.version) && rawGraph.version >= 1 ? rawGraph.version : 1,
    title: typeof rawGraph.title === 'string' && rawGraph.title.trim()
      ? rawGraph.title.trim().slice(0, 140)
      : 'Agent Factory Plan',
    shortTitle,
    summary: typeof rawGraph.summary === 'string' ? rawGraph.summary.trim().slice(0, 2000) : '',
    workspaceKind,
    nodes,
    edges: [...edgeMap.values()],
    layers,
  };

  return normalized;
}

/** Compute nodes that are ready to start right now given current node statuses. */
export function findReadyNodes(graph) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const ready = [];
  for (const node of graph.nodes) {
    if (node.status !== 'pending') continue;
    const allDepsSatisfied = node.dependsOn.every((depId) => {
      const dep = byId.get(depId);
      if (!dep) return false;
      if (dep.status === 'completed') return true;
      // Only allow `skipped` when the dependency was intentionally replaced by `split_node`
      if (dep.status === 'skipped') {
        const isSplit = (Array.isArray(dep.splitInto) && dep.splitInto.length > 0)
          || /split by orchestrator/i.test(String(dep.outputSummary ?? ''));
        return isSplit;
      }
      return false;
    });
    if (allDepsSatisfied) ready.push(node);
  }
  return ready;
}

/** Check if all nodes have reached a terminal state. */
export function isGraphTerminal(graph) {
  return graph.nodes.every(n => ['completed', 'failed', 'blocked', 'skipped', 'cancelled'].includes(n.status));
}
