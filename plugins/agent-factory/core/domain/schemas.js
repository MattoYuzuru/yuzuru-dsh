import { ValidationError } from './errors.js';

export const NODE_ROLES = Object.freeze([
  'orchestrator',
  'scout',
  'architect',
  'lead',
  'builder',
  'researcher',
  'validator',
  'critic',
  'reviewer',
  'benchmark',
  'integrator',
  'synthesizer',
  'observer',
  'custom',
]);

export const AMBITION_MODES = Object.freeze([
  'auto',
  'standard',
  'masterpiece',
]);

export const NODE_TIERS = Object.freeze([
  'meta',
  'recon',
  'analysis',
  'architecture',
  'lead',
  'execution',
  'review',
  'benchmark',
  'delivery',
]);

export const SETTINGS_SCHEMA_VERSION = 2;

export const TOOL_PROFILES = Object.freeze([
  'read-only',
  'workspace-write',
  'artifact-write',
  'research',
  'integrator',
  'deterministic',
]);

export const ISOLATION_MODES = Object.freeze([
  'none',
  'git-worktree',
  'artifact-subdir',
]);

export const EDGE_KINDS = Object.freeze([
  'data',
  'ralph-loop',
  'blocker',
  'intervention',
  'merge',
]);

export const LIMIT_MODES = Object.freeze([
  'none',
  'quota',
  'api-usd',
]);

export const AUTO_FAILOVER_POLICIES = Object.freeze([
  'equivalent-only',
  'allow-downgrade',
  'off',
]);

const QUOTA_LIMIT_WINDOWS = Object.freeze(['weekly', 'fiveHour', 'daily', 'any']);
const BENCHMARK_DIMS = Object.freeze(['coding', 'research', 'reasoning', 'review', 'writing', 'speed']);
const BENCHMARK_TIERS = Object.freeze(['flagship', 'strong', 'standard', 'fast']);

export const QUALITY_PRESETS = Object.freeze({
  fast: {
    id: 'fast',
    label: 'Fast',
    defaultMaxRounds: 3,
    preferCrossModelCritic: false,
    defaultEffortByRole: {
      orchestrator: 'medium',
      scout: 'low',
      architect: 'medium',
      lead: 'medium',
      builder: 'low',
      researcher: 'low',
      critic: 'medium',
      reviewer: 'medium',
      benchmark: 'low',
      integrator: 'medium',
      synthesizer: 'low',
      observer: 'low',
      custom: 'low',
    },
    maxParallelNodes: 6,
    defaultBudgetUsd: 10.0,
  },
  balanced: {
    id: 'balanced',
    label: 'Balanced',
    defaultMaxRounds: 6,
    preferCrossModelCritic: true,
    defaultEffortByRole: {
      orchestrator: 'high',
      scout: 'low',
      architect: 'high',
      lead: 'high',
      builder: 'medium',
      researcher: 'medium',
      critic: 'high',
      reviewer: 'high',
      benchmark: 'medium',
      integrator: 'high',
      synthesizer: 'medium',
      observer: 'low',
      custom: 'medium',
    },
    maxParallelNodes: 6,
    defaultBudgetUsd: 25.0,
  },
  max: {
    id: 'max',
    label: 'Max Quality',
    defaultMaxRounds: 10,
    preferCrossModelCritic: true,
    defaultEffortByRole: {
      orchestrator: 'high',
      scout: 'medium',
      architect: 'xhigh',
      lead: 'high',
      builder: 'high',
      researcher: 'high',
      critic: 'xhigh',
      reviewer: 'xhigh',
      benchmark: 'high',
      integrator: 'xhigh',
      synthesizer: 'high',
      observer: 'medium',
      custom: 'high',
    },
    maxParallelNodes: 8,
    defaultBudgetUsd: 50.0,
  },
});

export const DEFAULT_SETTINGS = Object.freeze({
  defaultQualityPreset: 'balanced',
  defaultApprovalMode: 'review', // 'review' | 'auto'
  defaultLimitMode: 'none', // 'none' | 'quota' | 'api-usd'
  defaultAmbitionMode: 'auto', // 'auto' | 'standard' | 'masterpiece'
  autoOpenRightbar: true,
  useWorktreesForParallelCode: true,
  worktreeDeliveryMode: 'working-tree', // 'working-tree' | 'branch'
  cleanupWorktreesOnFinish: true,
  quotaAwareAutoRouting: true,
  quotaGuardPercent: 15,
  defaultBudgetUsd: 25.0,
  defaultMaxTokens: 0,
  defaultMaxRounds: 6,
  defaultNodeTimeoutMs: 1_800_000, // 30 minutes
  defaultRunTimeoutMs: 172_800_000, // 48 hours (0 = unlimited)
  defaultPlannerTimeoutMs: 900_000, // 15 minutes
  checkOutputBytes: 32_768,
  reviewExcerptBytes: 262_144,
  maxParallelNodes: 6,
  enableNarrator: true,
  narratorRoute: null,
  enableFlowObserver: true,
  enableAutoSessionRename: true,
  enableHotFailover: true,
  autoFailoverPolicy: 'equivalent-only', // 'equivalent-only' | 'allow-downgrade' | 'off'
  roleRoutes: {}, // { [role]: { provider, model, reasoningEffort, maxTokens, transport } }
  providerQuotaLimits: {}, // { [providerId]: { maxDeltaPercent, window, minRemainingPercent } }
  benchmarkOverrides: {}, // { [modelKey]: { coding?, research?, reasoning?, review?, writing?, speed?, tier? } }
  // Explicit allowlist of MCP servers exposed to `research`-profile workers.
  // Empty by default: MCP access is never inferred from prompts, handoffs, or objective text.
  researchMcpServers: [],
});

export const DEFAULT_SESSION_MODE = Object.freeze({
  armed: false,
  qualityPreset: 'balanced',
  approvalMode: 'review',
  limitMode: null, // null = inherit global, or 'none' | 'quota' | 'api-usd'
  ambitionMode: null, // null = inherit global, or 'auto' | 'standard' | 'masterpiece'
  blueprintId: null,
  budgetUsd: null,
  maxTokens: null,
  providerQuotaLimits: null,
  useWorktrees: true,
  targetWorkspaceRoot: null,
  initGitTarget: false,
  roleOverrides: {}, // { [role]: { provider, model, reasoningEffort } }
});

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const EFFORT_RE = /^[a-z0-9._-]{1,32}$/i;
const MCP_SERVER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_RESEARCH_MCP_SERVERS = 32;

/** Normalize an explicit MCP server allowlist (e.g. `telegram-mcp`, `chrome-devtools`). */
export function normalizeMcpServerList(raw, fallback = []) {
  const source = raw === undefined || raw === null ? fallback : raw;
  if (!Array.isArray(source)) return [];
  const out = [];
  const seen = new Set();
  for (const item of source) {
    if (typeof item !== 'string') continue;
    const name = item.trim().toLowerCase();
    if (!MCP_SERVER_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= MAX_RESEARCH_MCP_SERVERS) break;
  }
  return out;
}

export function sanitizeId(raw, fallback = 'node') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/\.\.+/g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 64);
  return cleaned || fallback;
}

export function normalizeProviderQuotaLimits(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [rawId, spec] of Object.entries(raw)) {
    const providerId = String(rawId ?? '').trim().slice(0, 100);
    if (!providerId || !spec || typeof spec !== 'object' || Array.isArray(spec)) continue;

    const rawDelta = spec.maxDeltaPercent;
    const parsedDelta = (rawDelta === null || rawDelta === undefined || rawDelta === '') ? 100 : Number(rawDelta);
    const maxDeltaPercent = Number.isFinite(parsedDelta)
      ? Math.round(Math.max(0, Math.min(100, parsedDelta)) * 10) / 10
      : 100;

    const window = QUOTA_LIMIT_WINDOWS.includes(spec.window) ? spec.window : 'weekly';

    const rawMinRem = spec.minRemainingPercent;
    const parsedMinRem = (rawMinRem === null || rawMinRem === undefined || rawMinRem === '') ? 10 : Number(rawMinRem);
    const minRemainingPercent = Number.isFinite(parsedMinRem)
      ? Math.round(Math.max(0, Math.min(80, parsedMinRem)) * 10) / 10
      : 10;

    out[providerId] = {
      maxDeltaPercent,
      window,
      minRemainingPercent,
    };
  }
  return out;
}

export function normalizeBenchmarkOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [rawKey, spec] of Object.entries(raw)) {
    const key = String(rawKey ?? '').trim().slice(0, 140);
    if (!key || !spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
    const entry = {};
    for (const dim of BENCHMARK_DIMS) {
      if (spec[dim] === null || spec[dim] === undefined || spec[dim] === '') continue;
      const n = Number(spec[dim]);
      if (Number.isFinite(n)) {
        entry[dim] = Math.max(0, Math.min(100, Math.round(n)));
      }
    }
    if (typeof spec.tier === 'string' && BENCHMARK_TIERS.includes(spec.tier)) {
      entry.tier = spec.tier;
    }
    if (Object.keys(entry).length > 0) {
      out[key] = entry;
    }
  }
  return out;
}

export function normalizeModelRoute(raw, fallback = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : {};

  const srcProvider = typeof src.provider === 'string' ? src.provider.trim() : '';
  const fbProvider = typeof fb.provider === 'string' ? fb.provider.trim() : '';
  const provider = srcProvider || fbProvider;

  const srcModel = typeof src.model === 'string' ? src.model.trim() : '';
  const fbModel = typeof fb.model === 'string' ? fb.model.trim() : '';
  const model = srcModel || fbModel;

  const rawEffort = (typeof src.reasoningEffort === 'string' && src.reasoningEffort.trim() !== '')
    ? src.reasoningEffort
    : (fb.reasoningEffort ?? 'auto');
  const reasoningEffort = typeof rawEffort === 'string' && EFFORT_RE.test(rawEffort.trim())
    ? rawEffort.trim()
    : 'auto';

  const rawMax = (src.maxTokens !== undefined && src.maxTokens !== null && src.maxTokens !== '')
    ? src.maxTokens
    : (fb.maxTokens ?? 'auto');
  const maxTokens = rawMax === 'auto' || rawMax === 0 || rawMax === null || rawMax === undefined
    ? 'auto'
    : (Number.isSafeInteger(Number(rawMax)) && Number(rawMax) >= 256 ? Math.min(262_144, Number(rawMax)) : 'auto');

  const validTransports = ['auto', 'native-spawn', 'external-cli', 'external-subagent'];
  const srcTransport = validTransports.includes(src.transport) ? src.transport : null;
  const fbTransport = validTransports.includes(fb.transport) ? fb.transport : null;
  const hasFbRoute = Boolean(fbProvider || fbModel);
  const routeUnchanged = !hasFbRoute || (provider === fbProvider && model === fbModel);

  let transport = 'auto';
  if (srcTransport && srcTransport !== 'auto') {
    transport = srcTransport;
  } else if (fbTransport && fbTransport !== 'auto' && routeUnchanged) {
    transport = fbTransport;
  } else if (srcTransport) {
    transport = srcTransport;
  } else if (fbTransport && routeUnchanged) {
    transport = fbTransport;
  }

  const rawReason = typeof src.selectionReason === 'string' && src.selectionReason.trim()
    ? src.selectionReason.trim()
    : (typeof fb.selectionReason === 'string' ? fb.selectionReason.trim() : '');
  const route = {
    provider,
    model,
    reasoningEffort,
    maxTokens,
    transport,
  };
  if (rawReason) route.selectionReason = rawReason.slice(0, 240);
  return route;
}

export function normalizeCheckSpec(raw, index = 0) {
  if (!raw || typeof raw !== 'object') {
    throw new ValidationError(`Check #${index + 1} must be an object`);
  }
  const kind = ['shell', 'json-schema', 'required-files', 'citation-check', 'regex-match'].includes(raw.kind)
    ? raw.kind
    : (typeof raw.command === 'string' ? 'shell' : 'required-files');
  const name = typeof raw.name === 'string' && raw.name.trim()
    ? raw.name.trim().slice(0, 120)
    : `Check ${index + 1}`;
  if (kind === 'shell') {
    const command = typeof raw.command === 'string' ? raw.command.trim() : '';
    if (!command || command.length > 4096) {
      throw new ValidationError(`Shell check "${name}" requires a non-empty command up to 4096 chars`);
    }
    const timeoutMs = Number.isSafeInteger(raw.timeoutMs) && raw.timeoutMs >= 1000 && raw.timeoutMs <= 900_000
      ? raw.timeoutMs
      : 180_000;
    return { kind, name, command, timeoutMs };
  }
  const target = typeof raw.target === 'string' ? raw.target.trim() : '';
  const files = Array.isArray(raw.files) ? raw.files.map(String).map(s => s.trim()).filter(Boolean) : undefined;
  const pattern = typeof raw.pattern === 'string' ? raw.pattern : undefined;
  if (kind === 'required-files' && (!files || files.length === 0) && !target) {
    throw new ValidationError(`Check "${name}" (${kind}) requires at least one file in "files" or "target"`);
  }
  if ((kind === 'json-schema' || kind === 'regex-match' || kind === 'citation-check') && !target) {
    throw new ValidationError(`Check "${name}" (${kind}) requires a non-empty "target" file path`);
  }
  if (kind === 'regex-match') {
    if (!pattern) {
      throw new ValidationError(`Check "${name}" (regex-match) requires a non-empty "pattern"`);
    }
    try {
      // Validate regex syntax upfront so invalid expressions fail fast during plan normalization
      new RegExp(pattern, 'gm');
    } catch (err) {
      throw new ValidationError(`Check "${name}" has invalid regex pattern "${pattern}": ${err?.message ?? err}`);
    }
  }
  return {
    kind,
    name,
    target,
    files,
    schema: raw.schema && typeof raw.schema === 'object' ? raw.schema : undefined,
    pattern,
    mustMatch: raw.mustMatch !== false,
    sourceRoot: typeof raw.sourceRoot === 'string' ? raw.sourceRoot.trim() : undefined,
    minMatches: Number.isSafeInteger(raw.minMatches) && raw.minMatches >= 0 ? raw.minMatches : undefined,
  };
}

export function normalizeRalphPolicy(raw, fallbackMaxRounds = 6) {
  if (!raw || typeof raw !== 'object') {
    return {
      enabled: false,
      maxRounds: 1,
      criticRoute: null,
      criticRoleLabel: 'Blind Critic',
      checks: [],
      escalateAfterRejects: 2,
      requireFreshContext: true,
    };
  }
  const enabled = raw.enabled === true;
  const maxRounds = Number.isSafeInteger(Number(raw.maxRounds))
    ? Math.max(1, Math.min(20, Number(raw.maxRounds)))
    : Math.max(1, Math.min(20, fallbackMaxRounds));
  const escalateAfterRejects = Number.isSafeInteger(Number(raw.escalateAfterRejects))
    ? Math.max(1, Math.min(6, Number(raw.escalateAfterRejects)))
    : 2;
  const checks = Array.isArray(raw.checks) ? raw.checks.map((c, idx) => normalizeCheckSpec(c, idx)) : [];
  const criticRoute = raw.criticRoute && typeof raw.criticRoute === 'object' && (raw.criticRoute.provider || raw.criticRoute.model || raw.criticRoute.reasoningEffort)
    ? normalizeModelRoute(raw.criticRoute)
    : null;
  return {
    enabled,
    maxRounds,
    criticRoute,
    criticRoleLabel: typeof raw.criticRoleLabel === 'string' && raw.criticRoleLabel.trim()
      ? raw.criticRoleLabel.trim().slice(0, 80)
      : 'Blind Critic',
    checks,
    escalateAfterRejects,
    requireFreshContext: true,
  };
}

export function defaultToolProfileForRole(role, workspaceKind = 'git') {
  switch (role) {
    case 'orchestrator':
    case 'scout':
    case 'architect':
    case 'lead':
    case 'critic':
    case 'reviewer':
    case 'observer':
      return 'read-only';
    case 'builder':
    case 'benchmark':
      return workspaceKind === 'git' ? 'workspace-write' : 'artifact-write';
    case 'integrator':
      return 'integrator';
    case 'researcher':
      return 'research';
    case 'synthesizer':
      return 'artifact-write';
    case 'validator':
      return 'deterministic';
    default:
      return workspaceKind === 'git' ? 'workspace-write' : 'artifact-write';
  }
}

export function inferTierForRole(role) {
  switch (role) {
    case 'orchestrator':
    case 'observer':
      return 'meta';
    case 'scout':
      return 'recon';
    case 'researcher':
      return 'analysis';
    case 'architect':
      return 'architecture';
    case 'lead':
      return 'lead';
    case 'builder':
      return 'execution';
    case 'critic':
    case 'reviewer':
    case 'validator':
      return 'review';
    case 'benchmark':
      return 'benchmark';
    case 'integrator':
    case 'synthesizer':
      return 'delivery';
    default:
      return 'execution';
  }
}

export function normalizeHumanSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const headline = typeof raw.headline === 'string' ? raw.headline.trim().slice(0, 240) : '';
  const bullets = Array.isArray(raw.bullets)
    ? raw.bullets.map(b => String(b ?? '').trim()).filter(Boolean).slice(0, 12).map(b => b.slice(0, 320))
    : [];
  const deliverables = Array.isArray(raw.deliverables)
    ? raw.deliverables.map(d => String(d ?? '').trim()).filter(Boolean).slice(0, 24).map(d => d.slice(0, 240))
    : [];
  const criticSummary = typeof raw.criticSummary === 'string' && raw.criticSummary.trim()
    ? raw.criticSummary.trim().slice(0, 600)
    : null;
  const parsedUpdatedAt = Number(raw.updatedAt);
  const updatedAt = Number.isFinite(parsedUpdatedAt) && parsedUpdatedAt > 0
    ? Math.round(parsedUpdatedAt)
    : null;
  if (!headline && bullets.length === 0 && deliverables.length === 0 && !criticSummary) {
    return null;
  }
  return {
    headline,
    bullets,
    deliverables,
    criticSummary,
    updatedAt,
  };
}

export function migrateSettingsPayload(rawPayload = {}, storedSchemaVersion = 1) {
  const src = rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
    ? structuredClone(rawPayload)
    : {};
  const version = Number.isSafeInteger(Number(storedSchemaVersion))
    ? Number(storedSchemaVersion)
    : 1;
  if (version < SETTINGS_SCHEMA_VERSION) {
    if (src.defaultRunTimeoutMs === 3_600_000) {
      src.defaultRunTimeoutMs = DEFAULT_SETTINGS.defaultRunTimeoutMs;
    }
    if (src.defaultNodeTimeoutMs === 600_000) {
      src.defaultNodeTimeoutMs = DEFAULT_SETTINGS.defaultNodeTimeoutMs;
    }
  }
  return src;
}

export function normalizeNodeSpec(raw, index = 0, options = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new ValidationError(`Node #${index + 1} must be an object`);
  }
  const id = sanitizeId(raw.id, `node-${index + 1}`);
  if (!ID_RE.test(id)) {
    throw new ValidationError(`Invalid node id "${raw.id}"`);
  }
  const role = NODE_ROLES.includes(raw.role) ? raw.role : 'custom';
  const tier = NODE_TIERS.includes(raw.tier) ? raw.tier : inferTierForRole(role);
  const group = typeof raw.group === 'string' && raw.group.trim()
    ? raw.group.trim().slice(0, 64)
    : null;
  const parentLeadId = typeof raw.parentLeadId === 'string' && raw.parentLeadId.trim()
    ? (sanitizeId(raw.parentLeadId, '') || null)
    : null;
  const humanSummary = normalizeHumanSummary(raw.humanSummary);
  const title = typeof raw.title === 'string' && raw.title.trim()
    ? raw.title.trim().slice(0, 120)
    : `${role[0].toUpperCase()}${role.slice(1)} ${index + 1}`;
  const shortTitle = typeof raw.shortTitle === 'string' && raw.shortTitle.trim()
    ? raw.shortTitle.trim().slice(0, 64)
    : null;
  const objective = typeof raw.objective === 'string' ? raw.objective.trim().slice(0, 16_000) : '';
  const acceptanceCriteria = Array.isArray(raw.acceptanceCriteria)
    ? raw.acceptanceCriteria.map(x => String(x ?? '').trim()).filter(Boolean).slice(0, 32)
    : (typeof raw.criteria === 'string' && raw.criteria.trim() ? [raw.criteria.trim()] : []);
  const workspaceKind = options.workspaceKind ?? 'git';
  const toolProfile = TOOL_PROFILES.includes(raw.toolProfile)
    ? raw.toolProfile
    : defaultToolProfileForRole(role, workspaceKind);
  const isolation = ISOLATION_MODES.includes(raw.isolation)
    ? raw.isolation
    : (role === 'builder' && workspaceKind === 'git' && options.useWorktrees ? 'git-worktree'
      : (workspaceKind === 'artifact' && (role === 'builder' || role === 'researcher' || role === 'synthesizer' || role === 'benchmark') ? 'artifact-subdir' : 'none'));
  const dependsOn = Array.isArray(raw.dependsOn)
    ? [...new Set(raw.dependsOn.map(d => sanitizeId(d, '')).filter(Boolean))]
    : [];
  const handoffArtifacts = Array.isArray(raw.handoffArtifacts)
    ? [...new Set(raw.handoffArtifacts.map(a => String(a ?? '').trim()).filter(Boolean))].slice(0, 32)
    : [];
  const timeoutMs = Number.isSafeInteger(Number(raw.timeoutMs)) && Number(raw.timeoutMs) >= 5_000
    ? Math.min(14_400_000, Number(raw.timeoutMs))
    : (options.defaultNodeTimeoutMs ?? DEFAULT_SETTINGS.defaultNodeTimeoutMs);

  return {
    id,
    title,
    ...(shortTitle ? { shortTitle } : {}),
    role,
    tier,
    group,
    parentLeadId,
    humanSummary,
    objective,
    acceptanceCriteria,
    route: normalizeModelRoute(raw.route),
    toolProfile,
    isolation,
    ralph: normalizeRalphPolicy(raw.ralph, options.defaultMaxRounds ?? DEFAULT_SETTINGS.defaultMaxRounds),
    dependsOn,
    handoffArtifacts,
    timeoutMs,
    checks: Array.isArray(raw.checks) ? raw.checks.map((c, i) => normalizeCheckSpec(c, i)) : [],
    status: raw.status ?? 'pending',
    attempts: Array.isArray(raw.attempts) ? raw.attempts : [],
    learnings: Array.isArray(raw.learnings) ? raw.learnings : [],
    worktreeBranch: raw.worktreeBranch ?? null,
    worktreePath: raw.worktreePath ?? null,
    outputSummary: raw.outputSummary ?? null,
    outputData: raw.outputData ?? null,
    ...(Number.isSafeInteger(raw.interventionsUsed) ? { interventionsUsed: raw.interventionsUsed } : {}),
    ...(Array.isArray(raw.attemptedDigests) ? { attemptedDigests: raw.attemptedDigests } : {}),
    ...(typeof raw.lastCheckpointPath === 'string' && raw.lastCheckpointPath ? { lastCheckpointPath: raw.lastCheckpointPath } : {}),
    ...(Array.isArray(raw.failoverHistory) && raw.failoverHistory.length > 0 ? { failoverHistory: raw.failoverHistory } : {}),
    ...(Array.isArray(raw.splitInto) && raw.splitInto.length > 0 ? { splitInto: raw.splitInto } : {}),
  };
}

export function normalizeEdgeSpec(raw, index = 0) {
  if (!raw || typeof raw !== 'object') {
    throw new ValidationError(`Edge #${index + 1} must be an object`);
  }
  const from = sanitizeId(raw.from, '');
  const to = sanitizeId(raw.to, '');
  if (!from || !to) {
    throw new ValidationError(`Edge #${index + 1} requires "from" and "to" node ids`);
  }
  const kind = EDGE_KINDS.includes(raw.kind) ? raw.kind : 'data';
  const id = typeof raw.id === 'string' && raw.id.trim()
    ? raw.id.trim().slice(0, 120)
    : `${kind}:${from}->${to}`;
  return {
    id,
    from,
    to,
    kind,
    label: typeof raw.label === 'string' ? raw.label.trim().slice(0, 80) : '',
    active: raw.active === true,
    transferCount: Number.isSafeInteger(raw.transferCount) ? raw.transferCount : 0,
    lastPayload: raw.lastPayload ?? null,
  };
}

export function normalizeSettings(raw = {}, base = DEFAULT_SETTINGS) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fallback = { ...DEFAULT_SETTINGS, ...(base && typeof base === 'object' ? base : {}) };
  const roleRoutes = {};
  const rawRoutes = src.roleRoutes && typeof src.roleRoutes === 'object' ? src.roleRoutes : fallback.roleRoutes;
  if (rawRoutes && typeof rawRoutes === 'object') {
    for (const [role, route] of Object.entries(rawRoutes)) {
      if (!NODE_ROLES.includes(role) || !route || typeof route !== 'object') continue;
      const norm = normalizeModelRoute(route);
      if (norm.provider || norm.model || norm.reasoningEffort !== 'auto') {
        roleRoutes[role] = norm;
      }
    }
  }
  const clampNum = (v, min, max, def) => {
    if (v === null || v === undefined || v === '') return def;
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
  };
  const clampInt = (v, min, max, def) => Math.round(clampNum(v, min, max, def));

  const providerQuotaLimits = src.providerQuotaLimits !== undefined
    ? normalizeProviderQuotaLimits(src.providerQuotaLimits)
    : normalizeProviderQuotaLimits(fallback.providerQuotaLimits);
  const benchmarkOverrides = src.benchmarkOverrides !== undefined
    ? normalizeBenchmarkOverrides(src.benchmarkOverrides)
    : normalizeBenchmarkOverrides(fallback.benchmarkOverrides);
  const researchMcpServers = normalizeMcpServerList(
    src.researchMcpServers !== undefined ? src.researchMcpServers : undefined,
    fallback.researchMcpServers,
  );

  const normalizeOptionalRoute = (val) => {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
    const norm = normalizeModelRoute(val);
    return (norm.provider || norm.model) ? norm : null;
  };
  const narratorRoute = src.narratorRoute !== undefined
    ? normalizeOptionalRoute(src.narratorRoute)
    : normalizeOptionalRoute(fallback.narratorRoute);

  return {
    defaultQualityPreset: QUALITY_PRESETS[src.defaultQualityPreset] ? src.defaultQualityPreset : fallback.defaultQualityPreset,
    defaultApprovalMode: ['review', 'auto'].includes(src.defaultApprovalMode) ? src.defaultApprovalMode : fallback.defaultApprovalMode,
    defaultLimitMode: LIMIT_MODES.includes(src.defaultLimitMode)
      ? src.defaultLimitMode
      : (LIMIT_MODES.includes(fallback.defaultLimitMode) ? fallback.defaultLimitMode : 'none'),
    defaultAmbitionMode: AMBITION_MODES.includes(src.defaultAmbitionMode)
      ? src.defaultAmbitionMode
      : (AMBITION_MODES.includes(fallback.defaultAmbitionMode) ? fallback.defaultAmbitionMode : 'auto'),
    autoOpenRightbar: typeof src.autoOpenRightbar === 'boolean' ? src.autoOpenRightbar : fallback.autoOpenRightbar,
    useWorktreesForParallelCode: typeof src.useWorktreesForParallelCode === 'boolean' ? src.useWorktreesForParallelCode : fallback.useWorktreesForParallelCode,
    worktreeDeliveryMode: ['working-tree', 'branch'].includes(src.worktreeDeliveryMode) ? src.worktreeDeliveryMode : fallback.worktreeDeliveryMode,
    cleanupWorktreesOnFinish: typeof src.cleanupWorktreesOnFinish === 'boolean' ? src.cleanupWorktreesOnFinish : fallback.cleanupWorktreesOnFinish,
    quotaAwareAutoRouting: typeof src.quotaAwareAutoRouting === 'boolean' ? src.quotaAwareAutoRouting : fallback.quotaAwareAutoRouting,
    quotaGuardPercent: clampInt(src.quotaGuardPercent, 0, 80, fallback.quotaGuardPercent),
    defaultBudgetUsd: clampNum(src.defaultBudgetUsd, 0, 2000, fallback.defaultBudgetUsd),
    defaultMaxTokens: clampInt(src.defaultMaxTokens, 0, 200_000_000, fallback.defaultMaxTokens),
    defaultMaxRounds: clampInt(src.defaultMaxRounds, 1, 20, fallback.defaultMaxRounds),
    defaultNodeTimeoutMs: clampInt(src.defaultNodeTimeoutMs, 10_000, 14_400_000, fallback.defaultNodeTimeoutMs),
    defaultRunTimeoutMs: clampInt(src.defaultRunTimeoutMs, 0, 604_800_000, fallback.defaultRunTimeoutMs),
    defaultPlannerTimeoutMs: clampInt(src.defaultPlannerTimeoutMs, 30_000, 3_600_000, fallback.defaultPlannerTimeoutMs),
    checkOutputBytes: clampInt(src.checkOutputBytes, 1024, 524_288, fallback.checkOutputBytes),
    reviewExcerptBytes: clampInt(src.reviewExcerptBytes, 16_384, 4_194_304, fallback.reviewExcerptBytes),
    maxParallelNodes: clampInt(src.maxParallelNodes, 1, 16, fallback.maxParallelNodes),
    enableNarrator: typeof src.enableNarrator === 'boolean' ? src.enableNarrator : fallback.enableNarrator,
    narratorRoute,
    enableFlowObserver: typeof src.enableFlowObserver === 'boolean' ? src.enableFlowObserver : fallback.enableFlowObserver,
    enableAutoSessionRename: typeof src.enableAutoSessionRename === 'boolean' ? src.enableAutoSessionRename : fallback.enableAutoSessionRename,
    enableHotFailover: typeof src.enableHotFailover === 'boolean' ? src.enableHotFailover : fallback.enableHotFailover,
    autoFailoverPolicy: AUTO_FAILOVER_POLICIES.includes(src.autoFailoverPolicy)
      ? src.autoFailoverPolicy
      : (AUTO_FAILOVER_POLICIES.includes(fallback.autoFailoverPolicy) ? fallback.autoFailoverPolicy : 'equivalent-only'),
    roleRoutes,
    providerQuotaLimits,
    benchmarkOverrides,
    researchMcpServers,
  };
}

export function normalizeSessionMode(raw = {}, settings = DEFAULT_SETTINGS) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const roleOverrides = {};
  if (src.roleOverrides && typeof src.roleOverrides === 'object') {
    for (const [role, route] of Object.entries(src.roleOverrides)) {
      if (!NODE_ROLES.includes(role) || !route || typeof route !== 'object') continue;
      const norm = normalizeModelRoute(route);
      if (norm.provider || norm.model || norm.reasoningEffort !== 'auto') {
        roleOverrides[role] = norm;
      }
    }
  }

  let budgetUsd = null;
  if (src.budgetUsd !== null && src.budgetUsd !== undefined && src.budgetUsd !== '') {
    const n = Number(src.budgetUsd);
    if (Number.isFinite(n) && n >= 0) {
      budgetUsd = Math.min(2000, n);
    }
  }

  let maxTokens = null;
  if (src.maxTokens !== null && src.maxTokens !== undefined && src.maxTokens !== '') {
    const n = Number(src.maxTokens);
    if (Number.isSafeInteger(n) && n >= 0) {
      maxTokens = Math.min(200_000_000, n);
    }
  }

  const limitMode = LIMIT_MODES.includes(src.limitMode) ? src.limitMode : null;
  const ambitionMode = AMBITION_MODES.includes(src.ambitionMode) ? src.ambitionMode : null;
  const providerQuotaLimits = (src.providerQuotaLimits && typeof src.providerQuotaLimits === 'object' && !Array.isArray(src.providerQuotaLimits))
    ? normalizeProviderQuotaLimits(src.providerQuotaLimits)
    : null;

  return {
    armed: src.armed === true,
    qualityPreset: QUALITY_PRESETS[src.qualityPreset] ? src.qualityPreset : (settings.defaultQualityPreset ?? 'balanced'),
    approvalMode: ['review', 'auto'].includes(src.approvalMode) ? src.approvalMode : (settings.defaultApprovalMode ?? 'review'),
    limitMode,
    ambitionMode,
    blueprintId: typeof src.blueprintId === 'string' && src.blueprintId.trim() ? src.blueprintId.trim().slice(0, 100) : null,
    budgetUsd,
    maxTokens,
    providerQuotaLimits,
    useWorktrees: typeof src.useWorktrees === 'boolean' ? src.useWorktrees : (settings.useWorktreesForParallelCode !== false),
    targetWorkspaceRoot: typeof src.targetWorkspaceRoot === 'string' && src.targetWorkspaceRoot.trim()
      ? src.targetWorkspaceRoot.trim().slice(0, 512)
      : null,
    initGitTarget: src.initGitTarget === true,
    roleOverrides,
  };
}
