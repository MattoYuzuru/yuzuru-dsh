import { validateAndNormalizeGraph } from './graph-validator.js';
import { sanitizeId } from './schemas.js';
import {
  AI_SKILL_BLUEPRINT,
  FULLSTACK_SERVICE_BLUEPRINT,
  SECURITY_REFACTOR_BLUEPRINT,
} from './blueprints-engineering-core.js';
import {
  DEEP_RESEARCH_BLUEPRINT,
  DOCUMENT_AUDIT_BLUEPRINT,
} from './blueprints-research.js';
import {
  FRONTEND_MASTERPIECE_BLUEPRINT,
  INCIDENT_POSTMORTEM_BLUEPRINT,
  RFC_PROTOTYPE_BLUEPRINT,
} from './blueprints-engineering-specialized.js';

export const BUILTIN_BLUEPRINTS = Object.freeze([
  AI_SKILL_BLUEPRINT,
  FULLSTACK_SERVICE_BLUEPRINT,
  DEEP_RESEARCH_BLUEPRINT,
  DOCUMENT_AUDIT_BLUEPRINT,
  SECURITY_REFACTOR_BLUEPRINT,
  FRONTEND_MASTERPIECE_BLUEPRINT,
  INCIDENT_POSTMORTEM_BLUEPRINT,
  RFC_PROTOTYPE_BLUEPRINT,
]);

function formatIntakeContractBlock(intakeContract) {
  if (!intakeContract || typeof intakeContract !== 'object' || Array.isArray(intakeContract)) {
    return { promptBlock: '', deliverableCriteria: [] };
  }
  const lines = [];
  const deliverableCriteria = [];

  if (typeof intakeContract.summary === 'string' && intakeContract.summary.trim()) {
    lines.push(`Contract Summary: ${intakeContract.summary.trim()}`);
  }
  if (Array.isArray(intakeContract.deliverables) && intakeContract.deliverables.length > 0) {
    const clean = intakeContract.deliverables.map(x => String(x ?? '').trim()).filter(Boolean);
    if (clean.length > 0) {
      lines.push(`Required Deliverables:\n${clean.map(d => `- ${d}`).join('\n')}`);
      deliverableCriteria.push(...clean);
    }
  }
  if (Array.isArray(intakeContract.permissions) && intakeContract.permissions.length > 0) {
    const clean = intakeContract.permissions.map(x => String(x ?? '').trim()).filter(Boolean);
    if (clean.length > 0) {
      lines.push(`Authorized Sources & Permissions:\n${clean.map(p => `- ${p}`).join('\n')}`);
    }
  } else if (intakeContract.permissions && typeof intakeContract.permissions === 'object') {
    const entries = Object.entries(intakeContract.permissions)
      .map(([rawKey, val]) => [String(rawKey ?? '').trim(), val])
      .filter(([key]) => Boolean(key));
    if (entries.length > 0) {
      const granted = [];
      const denied = [];
      const other = [];
      for (const [key, val] of entries) {
        if (typeof val === 'boolean') {
          if (val) granted.push(key);
          else denied.push(key);
        } else if (val !== null && val !== undefined && String(val).trim() !== '') {
          other.push(`${key}: ${String(val).trim()}`);
        }
      }
      const permLines = [];
      if (granted.length > 0) permLines.push(`- Allowed / Enabled: ${granted.join(', ')}`);
      if (denied.length > 0) permLines.push(`- Denied / Disabled: ${denied.join(', ')}`);
      for (const item of other) permLines.push(`- ${item}`);
      if (permLines.length > 0) {
        lines.push(`Authorized Sources & Permissions:\n${permLines.join('\n')}`);
      }
    }
  }
  if (Array.isArray(intakeContract.constraints) && intakeContract.constraints.length > 0) {
    const clean = intakeContract.constraints.map(x => String(x ?? '').trim()).filter(Boolean);
    if (clean.length > 0) {
      lines.push(`Constraints:\n${clean.map(c => `- ${c}`).join('\n')}`);
    }
  }
  if (Array.isArray(intakeContract.clarifications) && intakeContract.clarifications.length > 0) {
    const clean = intakeContract.clarifications
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          const q = String(item.question ?? item.topic ?? '').trim();
          const a = String(item.answer ?? item.value ?? '').trim();
          if (q && a) return `${q}: ${a}`;
          return a || q;
        }
        return '';
      })
      .filter(Boolean);
    if (clean.length > 0) {
      lines.push(`User Clarifications:\n${clean.map(c => `- ${c}`).join('\n')}`);
    }
  }
  if (Array.isArray(intakeContract.nonGoals) && intakeContract.nonGoals.length > 0) {
    const clean = intakeContract.nonGoals.map(x => String(x ?? '').trim()).filter(Boolean);
    if (clean.length > 0) {
      lines.push(`Non-Goals:\n${clean.map(n => `- ${n}`).join('\n')}`);
    }
  }

  return {
    promptBlock: lines.length > 0 ? `\n\nIntake Contract:\n${lines.join('\n\n')}` : '',
    deliverableCriteria,
  };
}

/**
 * Intelligently select the best matching built-in fallback blueprint across all 8 templates
 * for Russian or English prompts, workspace context, and task domain.
 */
export function selectBestFallbackBlueprint(objective = '', workspaceContext = null, taskDomain = null) {
  const byId = (id) => BUILTIN_BLUEPRINTS.find(b => b.id === id) ?? BUILTIN_BLUEPRINTS[0];
  const text = String(objective ?? '').trim();

  if (text) {
    // 1. AI Skill / Tool / Agent / MCP / Context-budget / Stylometry replicator
    if (/(?:^|[^\p{L}])(ai[\s-]?skill|skill\.md|скилл\p{L}*|тул\p{L}*|агент\p{L}*|agentic|mcp\b|tool[\s-]?call|subagent|субагент\p{L}*|context\s*rot|промпт\p{L}*|prompt[\s-]?engineer|style[\s-]?card|копирова\p{L}*\s+стил|стил\p{L}*\s+письм)/iu.test(text)) {
      return byId('builtin:ai-skill-engineering');
    }
    // 2. Incident Forensics / Crash / Deadlock / Surgical Bugfix
    if (/(?:^|[^\p{L}])(incident|postmortem|forensic|outage|crash|deadlock|инцидент\p{L}*|постмортем|упал\p{L}*|завис\p{L}*|краш\p{L}*|сломал\p{L}*|расследован\p{L}*|хирургическ\p{L}*\s+фикс|root[\s-]?cause|баг\p{L}*\b)/iu.test(text)) {
      return byId('builtin:incident-postmortem');
    }
    // 3. Security / Vulnerability / Hardening / Refactor
    if (/(?:^|[^\p{L}])(security|vulnerab\w*|hardening|threat[\s-]?model|pentest|cve\b|xss\b|sqli\b|csrf\b|refactor\w*|безопасност\p{L}*|уязвимост\p{L}*|хард\p{L}*|рефакторинг\p{L}*|аудит\s+кода|codebase\s+audit)/iu.test(text)) {
      return byId('builtin:security-refactor');
    }
    // 4. Frontend / Design System / UI / Animation / Website
    if (/(?:^|[^\p{L}])(frontend|design[\s-]?system|landing[\s-]?page|ui\/ux|tailwind|react\b|svelte\b|animation|a11y|accessibility|сайт\p{L}*|фронтенд\p{L}*|дизайн[\s-]?систем\p{L}*|интерфейс\p{L}*|анимаци\p{L}*|верстк\p{L}*|лендинг\p{L}*|дизайн\p{L}*|\bui\b)/iu.test(text)) {
      return byId('builtin:frontend-masterpiece');
    }
    // 5. Technical RFC / Strategy / ADR / Working Prototype
    if (/(?:^|[^\p{L}])(\brfc\b|\badr\b|architecture[\s-]?proposal|technical[\s-]?strategy|trade-?off|\bpoc\b|proof[\s-]?of[\s-]?concept|prototype|прототип\p{L}*|стратеги\p{L}*|архитектур\p{L}*|техническ\p{L}*\s+предложен)/iu.test(text)) {
      return byId('builtin:rfc-prototype');
    }
    // 6. Data Pipeline / Document Batch Audit / CSV / Schema / Empirical Benchmark
    if (/(?:^|[^\p{L}])(\bcsv\b|\btsv\b|\bjsonl?\b|parquet|\betl\b|data[\s-]?pipeline|batch[\s-]?audit|document[\s-]?audit|schema[\s-]?validation|дата[\s-]?пайплайн\p{L}*|аудит\s+документ\p{L}*|данн\p{L}*\s+аудит|таблиц\p{L}*|датасет\p{L}*|dataset)/iu.test(text)) {
      return byId('builtin:document-audit');
    }
    // 7. Deep Research / Fact-Check / Literature / Report
    if (/(?:^|[^\p{L}])(research|fact-?check|citation|literature|survey|whitepaper|исследован\p{L}*|факт-?чек\p{L}*|отч[её]т\p{L}*|источник\p{L}*|аналитик\p{L}*)/iu.test(text)) {
      return byId('builtin:deep-research');
    }
  }

  const domainPrimary = typeof taskDomain === 'string'
    ? taskDomain
    : (typeof taskDomain?.primary === 'string' ? taskDomain.primary : null);

  if (domainPrimary === 'research' || domainPrimary === 'writing') {
    return byId('builtin:deep-research');
  }
  if (domainPrimary === 'analysis') {
    return byId('builtin:document-audit');
  }
  if (workspaceContext?.isGitRepo || domainPrimary === 'coding') {
    return byId('builtin:fullstack-service');
  }
  return byId('builtin:deep-research');
}

/** Instantiate a blueprint for a concrete objective, applying ambition expansion, intake contract, routes, and checks. */
export function instantiateBlueprint(blueprint, {
  objective,
  criteria = [],
  workspaceKind,
  useWorktrees = true,
  defaultChecks = [],
  routeResolver = null,
  defaultMaxRounds = 4,
  ambitionMode = 'auto',
  intakeContract = null,
} = {}) {
  const tpl = structuredClone(blueprint.graphTemplate);
  const rawMasterpieceNodes = blueprint.masterpieceNodes ?? blueprint.graphTemplate?.masterpieceNodes;
  const useMasterpiece = ambitionMode === 'masterpiece' && Array.isArray(rawMasterpieceNodes) && rawMasterpieceNodes.length > 0;
  const sourceNodes = useMasterpiece ? structuredClone(rawMasterpieceNodes) : tpl.nodes;

  const resolvedKind = workspaceKind ?? tpl.workspaceKind ?? 'git';
  const { promptBlock: intakePromptBlock, deliverableCriteria } = formatIntakeContractBlock(intakeContract);
  const combinedCriteria = [
    ...(Array.isArray(criteria) ? criteria : []),
    ...deliverableCriteria,
  ].map(x => String(x ?? '').trim()).filter(Boolean);

  const resolvedRouteById = new Map();
  const nodes = sourceNodes.map((node) => {
    const next = { ...node };
    if (next.role !== 'orchestrator') {
      const taskTail = objective ? `\n\nTask Objective:\n${objective}` : '';
      next.objective = `${next.objective}${taskTail}${intakePromptBlock}`;
    } else if (objective || intakePromptBlock) {
      const baseOrch = objective ? `Orchestrate and supervise: ${objective}` : next.objective;
      next.objective = `${baseOrch}${intakePromptBlock}`;
    }
    if (combinedCriteria.length > 0 && ['builder', 'integrator', 'synthesizer', 'benchmark', 'lead'].includes(next.role)) {
      next.acceptanceCriteria = [...new Set([...(next.acceptanceCriteria ?? []), ...combinedCriteria])];
    }
    if (resolvedKind !== 'git' && next.isolation === 'git-worktree') {
      next.isolation = 'artifact-subdir';
    } else if (!useWorktrees && next.isolation === 'git-worktree') {
      next.isolation = 'none';
    }
    if (
      resolvedKind === 'git'
      && next.isolation !== 'artifact-subdir'
      && next.ralph?.enabled
      && defaultChecks.length > 0
      && (!next.ralph.checks || next.ralph.checks.length === 0)
      && ['builder', 'integrator', 'benchmark'].includes(next.role)
    ) {
      next.ralph.checks = structuredClone(defaultChecks);
    }
    if (typeof routeResolver === 'function') {
      const upstreamRoutes = next.role === 'reviewer'
        ? (next.dependsOn ?? []).map(depId => resolvedRouteById.get(depId)).filter(Boolean)
        : null;
      next.route = routeResolver(next.role, next.route, upstreamRoutes?.length ? { excludeRoute: upstreamRoutes } : undefined);
      resolvedRouteById.set(next.id, next.route);
      if (next.ralph?.enabled) {
        next.ralph.criticRoute = routeResolver('critic', next.ralph.criticRoute, { excludeRoute: next.route });
      }
    }
    return next;
  });

  // Drop unnecessary integrator when no worktrees are used in a git repo, safely rewiring any downstream dependents
  const hasWorktree = nodes.some(n => n.isolation === 'git-worktree');
  let finalNodes = nodes;
  if (!hasWorktree && resolvedKind === 'git' && !useWorktrees) {
    const droppedIntegrators = new Map();
    for (const n of nodes) {
      if (n.role === 'integrator') {
        droppedIntegrators.set(n.id, Array.isArray(n.dependsOn) ? [...n.dependsOn] : []);
      }
    }
    if (droppedIntegrators.size > 0) {
      finalNodes = nodes
        .filter(n => !droppedIntegrators.has(n.id))
        .map((n) => {
          if (!Array.isArray(n.dependsOn) || !n.dependsOn.some(d => droppedIntegrators.has(d))) {
            return n;
          }
          const rewired = [];
          for (const d of n.dependsOn) {
            if (droppedIntegrators.has(d)) {
              rewired.push(...droppedIntegrators.get(d));
            } else {
              rewired.push(d);
            }
          }
          return { ...n, dependsOn: [...new Set(rewired)] };
        });
    }
  }

  return validateAndNormalizeGraph({
    ...tpl,
    title: objective ? `${blueprint.name}: ${objective.slice(0, 64)}` : blueprint.name,
    shortTitle: blueprint.name,
    summary: blueprint.description,
    workspaceKind: resolvedKind,
    nodes: finalNodes,
  }, {
    workspaceKind: resolvedKind,
    useWorktrees,
    defaultMaxRounds,
    autoWireIntegrator: hasWorktree,
  });
}

/** Extract a clean reusable BlueprintRecord from a completed or edited run. */
export function extractBlueprintFromRun(run, { id, name, description, category = 'custom', tags = [], preserveRoutes = false } = {}) {
  const safeId = id
    ? sanitizeId(id, 'bp')
    : `user-${sanitizeId(name || run.graph?.title || 'factory', 'factory')}-${Date.now().toString(36)}`;
  const stripRunSuffix = (obj) => String(obj ?? '')
    .replace(/\n\nTask Objective:\n[\s\S]*$/, '')
    .replace(/\n\nIntake Contract:\n[\s\S]*$/, '')
    .trim();
  const cleanNodes = (run.graph?.nodes ?? []).map(n => ({
    id: n.id,
    title: n.title,
    ...(n.shortTitle ? { shortTitle: n.shortTitle } : {}),
    role: n.role,
    ...(n.tier ? { tier: n.tier } : {}),
    ...(n.group ? { group: n.group } : {}),
    ...(n.parentLeadId ? { parentLeadId: n.parentLeadId } : {}),
    objective: stripRunSuffix(n.objective) || n.objective,
    acceptanceCriteria: [...(n.acceptanceCriteria ?? [])],
    route: preserveRoutes && n.route ? { ...n.route } : { reasoningEffort: n.route?.reasoningEffort || 'auto' },
    toolProfile: n.toolProfile,
    isolation: n.isolation,
    dependsOn: [...(n.dependsOn ?? [])],
    handoffArtifacts: [...(n.handoffArtifacts ?? [])],
    timeoutMs: n.timeoutMs,
    ralph: n.ralph
      ? {
          ...n.ralph,
          criticRoute: preserveRoutes && n.ralph.criticRoute
            ? { ...n.ralph.criticRoute }
            : (n.ralph.criticRoute?.reasoningEffort ? { reasoningEffort: n.ralph.criticRoute.reasoningEffort } : null),
          checks: structuredClone(n.ralph.checks ?? []),
        }
      : undefined,
  }));
  const cleanEdges = (run.graph?.edges ?? [])
    .filter(e => e.kind === 'data' || e.kind === 'merge')
    .map(e => ({ id: e.id, from: e.from, to: e.to, kind: e.kind, label: e.label }));
  return {
    id: safeId,
    name: (name || run.graph?.title || 'Custom Factory').trim().slice(0, 120),
    description: (description || run.graph?.summary || 'Saved from Agent Factory run').trim().slice(0, 600),
    category,
    workspaceKind: run.graph?.workspaceKind ?? 'git',
    builtIn: false,
    tags: Array.isArray(tags) ? tags.map(String).slice(0, 10) : [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    graphTemplate: {
      title: (name || run.graph?.title || 'Custom Factory').trim().slice(0, 120),
      workspaceKind: run.graph?.workspaceKind ?? 'git',
      nodes: cleanNodes,
      edges: cleanEdges,
    },
  };
}
