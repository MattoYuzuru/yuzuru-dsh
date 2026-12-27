/**
 * Strict, zero-dependency domain schema validators & normalizers for `@local/dsh-proactive-bots`.
 *
 * Hard Security Invariants enforced deterministically at schema validation time:
 *  1. `L4` risk tier can NEVER be set to `'autonomous'` (throws `SecurityInvariantError`).
 *  2. Forbidden system roots (`/`, `/System`, `/usr`, `/etc`, ...) are rejected;
 *     default denied paths & sensitive macOS bundle IDs are always merged in.
 *  3. `CONFIDENTIAL_NDA` and `SECRET_NO_MEMORY` compartments always force `syncPolicy: 'mac_only'`.
 *  4. `SecretBinding` never accepts raw plaintext secret fields and requires `allowedHosts`
 *     for HTTP/browser injection.
 */

import { SecurityInvariantError, ValidationError } from '../shared/errors.js';
import {
  createApprovalId,
  createBotId,
  createEdgeId,
  createEntityId,
  createEnvelopeId,
  createGrantId,
  createHandoffId,
  createMemoryId,
  createMissionId,
  createProspectiveTriggerId,
  createRunId,
  createTriggerId,
  sanitizeSlug,
} from '../shared/ids.js';
import { validateAssignmentState } from '../autonomy/assignment-state.js';
import { estimateTokens } from '../shared/hash.js';
import { validateCronAndTimezone } from '../governor/scheduler.js';
import {
  parseIntegrationsOverrides,
  validateTimeZone,
} from './integrations-config.js';
import {
  AUTONOMY_MODES,
  BILLING_POLICIES,
  BOT_MEMORY_LAYERS,
  BOT_ROLES,
  BOT_STATUSES,
  CAPABILITY_TIERS,
  COMPARTMENTS,
  DEFAULT_DENIED_BUNDLE_IDS,
  DEFAULT_DENIED_PATHS,
  DEFAULT_FLEET_SETTINGS,
  DEFAULT_GOVERNANCE,
  DEFAULT_INITIATIVE_POLICY,
  DEFAULT_MODEL_ROUTING_POLICY,
  FAILOVER_STEPS,
  FORBIDDEN_FS_ROOTS,
  HORIZON_KINDS,
  INITIATIVE_LEVELS,
  LEGACY_AVATAR_STYLE_MAP,
  LIFE_GRAPH_ENTITY_KINDS,
  LIFE_GRAPH_SENSITIVITIES,
  LIFE_GRAPH_STATUSES,
  MARINE_MASCOT_STYLES,
  MAX_PARALLEL_WORKERS_HARD_CAP,
  MEMORY_DECAY_CLASSES,
  MEMORY_TRUST_TIERS,
  MISFIRE_POLICIES,
  MISSION_STATUSES,
  PROACTIVITY_STYLES,
  RESPONSE_BREVITY_MODES,
  RESPONSE_TONE_MODES,
  RISK_TIERS,
  RUN_STATUSES,
  SECRET_INJECTION_MODES,
  SYNC_POLICIES,
  TASK_LOCALITIES,
  TRIGGER_KINDS,
  UI_THEMES,
} from './defaults.js';

export function mapLegacyAvatarStyle(style, fallback = 'whale') {
  const s = String(style ?? '').trim();
  if (!s) return fallback;
  if (Object.prototype.hasOwnProperty.call(LEGACY_AVATAR_STYLE_MAP, s)) {
    return LEGACY_AVATAR_STYLE_MAP[s];
  }
  if (MARINE_MASCOT_STYLES.includes(s)) return s;
  return fallback;
}

function validateActorString(value, fallback, fieldName) {
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim();
  if (!s || s.length > 80) {
    throw new ValidationError(`Invalid "${fieldName}": must be a non-empty string up to 80 chars`);
  }
  return s;
}

const CHAT_FONT_SIZE_PRESET_MAP = Object.freeze({
  compact: 13,
  small: 13,
  normal: 15,
  default: 15,
  medium: 15,
  comfortable: 16,
  large: 18,
});

function validateChatFontSize(value, fallback = 'auto') {
  if (value === undefined || value === null || value === '' || value === 'auto') {
    return value === undefined || value === null || value === '' ? fallback : 'auto';
  }
  if (typeof value === 'string') {
    const key = value.trim().toLowerCase();
    if (key === 'auto') return 'auto';
    if (Object.hasOwn(CHAT_FONT_SIZE_PRESET_MAP, key)) return CHAT_FONT_SIZE_PRESET_MAP[key];
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(12, Math.min(20, Math.round(num)));
}

function sanitizeDailySpendLedger(raw) {
  if (!isPlainObject(raw)) return {};
  const entries = [];
  for (const [key, val] of Object.entries(raw)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue;
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) continue;
    entries.push([key, Number(num.toFixed(6))]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  const recent = entries.slice(-14);
  const out = {};
  for (const [k, v] of recent) out[k] = v;
  return out;
}

function sanitizeMonthlySpendLedger(raw) {
  if (!isPlainObject(raw)) return {};
  const entries = [];
  for (const [monthKey, val] of Object.entries(raw)) {
    if (!/^\d{4}-\d{2}$/.test(monthKey)) continue;
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) continue;
    entries.push([monthKey, Number(num.toFixed(6))]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  const recent = entries.slice(-12);
  const out = {};
  for (const [k, v] of recent) out[k] = v;
  return out;
}

function sanitizeDailyBotSpendLedger(raw) {
  if (!isPlainObject(raw)) return {};
  const entries = [];
  for (const [dayKey, botMap] of Object.entries(raw)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey) || !isPlainObject(botMap)) continue;
    const cleanBots = {};
    for (const [botId, val] of Object.entries(botMap)) {
      const id = String(botId ?? '').trim().slice(0, 80);
      const num = Number(val);
      if (!id || !Number.isFinite(num) || num < 0) continue;
      cleanBots[id] = Number(num.toFixed(6));
    }
    if (Object.keys(cleanBots).length > 0) {
      entries.push([dayKey, cleanBots]);
    }
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  const recent = entries.slice(-14);
  const out = {};
  for (const [k, v] of recent) out[k] = v;
  return out;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function clamp(n, min, max, fallback) {
  const num = Number(n);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function clampInt(n, min, max, fallback) {
  return Math.round(clamp(n, min, max, fallback));
}

function assertEnum(value, allowed, fieldName, fallback = undefined) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw new ValidationError(`Field "${fieldName}" is required`);
  }
  if (!allowed.includes(value)) {
    throw new ValidationError(`Invalid "${fieldName}": ${JSON.stringify(value)} (allowed: ${allowed.join(', ')})`);
  }
  return value;
}

function assertIsoOrNow(value, nowIso) {
  if (!value) return nowIso;
  const parsed = Date.parse(String(value));
  if (!Number.isFinite(parsed)) {
    throw new ValidationError(`Invalid ISO timestamp: ${JSON.stringify(value)}`);
  }
  return new Date(parsed).toISOString();
}

function assertHHMM(value, fallback, fieldName) {
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) {
    throw new ValidationError(`Invalid "${fieldName}" time (expected HH:MM): ${JSON.stringify(value)}`);
  }
  return s;
}

function uniqueStrings(arr, maxLen = 256) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const s = String(item ?? '').trim().slice(0, maxLen);
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

export function validateModelRouteRef(raw, fallback = null) {
  if (!raw && fallback) return structuredClone(fallback);
  if (!isPlainObject(raw)) {
    throw new ValidationError('ModelRouteRef must be an object');
  }
  const provider = String(raw.provider ?? fallback?.provider ?? '').trim();
  const model = String(raw.model ?? fallback?.model ?? '').trim();
  if (!provider || !model) {
    throw new ValidationError('ModelRouteRef requires non-empty "provider" and "model"');
  }
  if (provider.length > 120 || model.length > 200 || /[\u0000-\u001F\u007F]/.test(provider + model)) {
    throw new ValidationError('ModelRouteRef provider/model must be short printable identifiers');
  }
  const validEfforts = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'auto'];
  const reasoningEffort = raw.reasoningEffort !== undefined && raw.reasoningEffort !== null && raw.reasoningEffort !== ''
    ? assertEnum(String(raw.reasoningEffort).toLowerCase(), validEfforts, 'reasoningEffort')
    : (fallback?.reasoningEffort ?? undefined);

  const result = {
    provider,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
  if (raw.fallback) {
    const fb = validateModelRouteRef(raw.fallback);
    delete fb.fallback;
    result.fallback = fb;
  }
  return result;
}

export function validateModelRoutingPolicy(raw = {}) {
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    throw new ValidationError('ModelRoutingPolicy must be an object');
  }
  const src = raw ?? {};
  const def = DEFAULT_MODEL_ROUTING_POLICY;

  const pinnedRoute = src.pinnedRoute ? validateModelRouteRef(src.pinnedRoute) : null;
  const tier = assertEnum(src.tier, CAPABILITY_TIERS, 'modelRouting.tier', def.tier);
  const billingPolicy = assertEnum(src.billingPolicy, BILLING_POLICIES, 'modelRouting.billingPolicy', def.billingPolicy);

  const cg = isPlainObject(src.cashGuard) ? src.cashGuard : {};
  const softCapDailyUsd = clamp(cg.softCapDailyUsd, 0, 10_000, def.cashGuard.softCapDailyUsd);
  const hardCapDailyUsd = clamp(cg.hardCapDailyUsd, softCapDailyUsd, 50_000, Math.max(softCapDailyUsd, def.cashGuard.hardCapDailyUsd));
  const cashGuard = {
    softCapDailyUsd,
    hardCapDailyUsd,
    perTurnConfirmUsd: clamp(cg.perTurnConfirmUsd, 0, 500, def.cashGuard.perTurnConfirmUsd),
    allowPremiumCashAuto: typeof cg.allowPremiumCashAuto === 'boolean' ? cg.allowPremiumCashAuto : def.cashGuard.allowPremiumCashAuto,
    blockOver272kCashCliff: typeof cg.blockOver272kCashCliff === 'boolean' ? cg.blockOver272kCashCliff : def.cashGuard.blockOver272kCashCliff,
  };

  const qg = isPlainObject(src.quotaGuard) ? src.quotaGuard : {};
  const criticalRemainingPercent = clamp(qg.criticalRemainingPercent, 0, 50, def.quotaGuard.criticalRemainingPercent);
  const minRemainingPercent = clamp(qg.minRemainingPercent, criticalRemainingPercent, 80, Math.max(criticalRemainingPercent, def.quotaGuard.minRemainingPercent));
  const quotaGuard = {
    minRemainingPercent,
    criticalRemainingPercent,
    antigravity3pFloorPercent: clamp(qg.antigravity3pFloorPercent, 0, 80, def.quotaGuard.antigravity3pFloorPercent),
    preferHigherHeadroomTiebreak: typeof qg.preferHigherHeadroomTiebreak === 'boolean'
      ? qg.preferHigherHeadroomTiebreak
      : def.quotaGuard.preferHigherHeadroomTiebreak,
  };

  let failoverLadder;
  if (Array.isArray(src.failoverLadder) && src.failoverLadder.length > 0) {
    failoverLadder = src.failoverLadder.map(step => assertEnum(step, FAILOVER_STEPS, 'modelRouting.failoverLadder[]'));
  } else {
    failoverLadder = [...def.failoverLadder];
  }

  const primary = src.primary
    ? validateModelRouteRef(src.primary)
    : (def.primary ? validateModelRouteRef(def.primary) : null);
  const triage = src.triage !== undefined && src.triage !== null
    ? validateModelRouteRef(src.triage)
    : (def.triage ? structuredClone(def.triage) : null);
  const verifier = src.verifier !== undefined && src.verifier !== null
    ? validateModelRouteRef(src.verifier)
    : (def.verifier ? structuredClone(def.verifier) : null);
  const swarmWorkers = Array.isArray(src.swarmWorkers)
    ? src.swarmWorkers.map(w => validateModelRouteRef(w))
    : structuredClone(def.swarmWorkers ?? []);

  const maxParallelWorkers = clampInt(src.maxParallelWorkers, 1, MAX_PARALLEL_WORKERS_HARD_CAP, def.maxParallelWorkers);
  const allowFactoryHandoff = typeof src.allowFactoryHandoff === 'boolean' ? src.allowFactoryHandoff : def.allowFactoryHandoff;

  return {
    pinnedRoute,
    tier,
    billingPolicy,
    cashGuard,
    quotaGuard,
    failoverLadder,
    primary,
    triage,
    verifier,
    swarmWorkers,
    maxParallelWorkers,
    allowFactoryHandoff,
  };
}

/**
 * Validate Risk Tier Overrides.
 * HARD SECURITY INVARIANT: `L4` can NEVER be set to `'autonomous'`.
 */
export function validateRiskOverrides(raw = {}, fallback = DEFAULT_GOVERNANCE.riskOverrides) {
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    throw new ValidationError('riskOverrides must be an object');
  }
  const src = raw ?? {};
  if (src.L4 === 'autonomous') {
    throw new SecurityInvariantError(
      'Security invariant violation: Risk tier L4 can NEVER be set to "autonomous"',
      { riskTier: 'L4', attemptedMode: 'autonomous' },
    );
  }
  const out = {};
  for (const tier of RISK_TIERS) {
    const mode = assertEnum(src[tier], AUTONOMY_MODES, `governance.riskOverrides.${tier}`, fallback[tier] ?? 'ask_first');
    if (tier === 'L4' && mode === 'autonomous') {
      throw new SecurityInvariantError(
        'Security invariant violation: Risk tier L4 can NEVER be set to "autonomous"',
        { riskTier: 'L4', attemptedMode: mode },
      );
    }
    out[tier] = tier === 'L4' ? (mode === 'dry_run' ? 'dry_run' : 'ask_first') : mode;
  }
  return out;
}

export function validateSecretBinding(raw) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('SecretBinding must be an object');
  }
  // Reject any attempt to store plaintext secrets inside the binding
  for (const forbidden of ['secret', 'value', 'token', 'password', 'apiKey', 'plaintext']) {
    if (raw[forbidden] !== undefined && raw[forbidden] !== null && raw[forbidden] !== '') {
      throw new SecurityInvariantError(
        `SecretBinding must be handle-only; plaintext field "${forbidden}" is strictly forbidden`,
        { field: forbidden },
      );
    }
  }
  const handle = String(raw.handle ?? '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(handle)) {
    throw new ValidationError(`Invalid secret handle: ${JSON.stringify(raw.handle)}`);
  }
  const credentialRecordId = String(raw.credentialRecordId ?? '').trim();
  if (!credentialRecordId) {
    throw new ValidationError(`SecretBinding "${handle}" requires credentialRecordId`);
  }
  const injectionMode = assertEnum(raw.injectionMode, SECRET_INJECTION_MODES, 'secretBinding.injectionMode');
  const allowedHosts = uniqueStrings(raw.allowedHosts, 255).map(h => h.toLowerCase());
  if ((injectionMode === 'http_header' || injectionMode === 'browser_vault_fill') && allowedHosts.length === 0) {
    throw new SecurityInvariantError(
      `SecretBinding "${handle}" (${injectionMode}) requires non-empty allowedHosts pinning`,
      { handle, injectionMode },
    );
  }
  if (allowedHosts.some(h => h === '*' || h === '*.*')) {
    throw new SecurityInvariantError(
      `SecretBinding "${handle}" forbids wildcard host pinning ("*")`,
      { handle },
    );
  }
  return {
    handle,
    credentialRecordId,
    injectionMode,
    ...(raw.headerName ? { headerName: String(raw.headerName).trim() } : {}),
    ...(raw.headerPrefix !== undefined ? { headerPrefix: String(raw.headerPrefix) } : {}),
    ...(raw.envVarName ? { envVarName: String(raw.envVarName).trim() } : {}),
    allowedHosts,
    allowedTools: uniqueStrings(raw.allowedTools, 128),
    maxUsesPerRun: clampInt(raw.maxUsesPerRun, 1, 100, 10),
    requiresApprovalPerUse: raw.requiresApprovalPerUse === true,
  };
}

export function validateInitiativePolicy(raw = {}) {
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    throw new ValidationError('InitiativePolicy must be an object');
  }
  const src = raw ?? {};
  const def = DEFAULT_INITIATIVE_POLICY;

  const qh = isPlainObject(src.quietHours) ? src.quietHours : {};
  const ab = isPlainObject(src.attentionBudget) ? src.attentionBudget : {};
  const th = isPlainObject(src.thresholds) ? src.thresholds : {};
  const wt = isPlainObject(src.weights) ? src.weights : {};
  const dd = isPlainObject(src.deduplication) ? src.deduplication : {};
  const es = isPlainObject(src.engagementState) ? src.engagementState : {};

  const u = clamp(wt.urgency, 0, 1, def.weights.urgency);
  const i = clamp(wt.importance, 0, 1, def.weights.importance);
  const n = clamp(wt.novelty, 0, 1, def.weights.novelty);
  const sum = u + i + n;
  const weights = sum > 0
    ? {
        urgency: Number((u / sum).toFixed(4)),
        importance: Number((i / sum).toFixed(4)),
        novelty: Number((1 - Number((u / sum).toFixed(4)) - Number((i / sum).toFixed(4))).toFixed(4)),
      }
    : { ...def.weights };

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : def.enabled,
    quietHours: {
      enabled: typeof qh.enabled === 'boolean' ? qh.enabled : def.quietHours.enabled,
      timezone: validateTimeZone(qh.timezone ?? def.quietHours.timezone, 'initiative.quietHours.timezone', def.quietHours.timezone),
      startLocal: assertHHMM(qh.startLocal, def.quietHours.startLocal, 'quietHours.startLocal'),
      endLocal: assertHHMM(qh.endLocal, def.quietHours.endLocal, 'quietHours.endLocal'),
      allowUrgentBreakthrough: typeof qh.allowUrgentBreakthrough === 'boolean'
        ? qh.allowUrgentBreakthrough
        : def.quietHours.allowUrgentBreakthrough,
    },
    attentionBudget: {
      maxActivePingsPerHour: clampInt(ab.maxActivePingsPerHour, 0, 12, def.attentionBudget.maxActivePingsPerHour),
      maxActivePingsPerDay: clampInt(ab.maxActivePingsPerDay, 0, 48, def.attentionBudget.maxActivePingsPerDay),
      minCooldownBetweenPingsMs: clampInt(ab.minCooldownBetweenPingsMs, 0, 86_400_000, def.attentionBudget.minCooldownBetweenPingsMs),
      digestCadenceCron: String(ab.digestCadenceCron ?? def.attentionBudget.digestCadenceCron).trim() || def.attentionBudget.digestCadenceCron,
    },
    thresholds: {
      ambientMinScore: clamp(th.ambientMinScore, 0, 1, def.thresholds.ambientMinScore),
      digestMinScore: clamp(th.digestMinScore, 0, 1, def.thresholds.digestMinScore),
      activePingMinScore: clamp(th.activePingMinScore, 0, 1, def.thresholds.activePingMinScore),
      urgentMinScore: clamp(th.urgentMinScore, 0, 1, def.thresholds.urgentMinScore),
      urgentMinUrgency: clamp(th.urgentMinUrgency, 0, 1, def.thresholds.urgentMinUrgency),
      urgentMinConfidence: clamp(th.urgentMinConfidence, 0, 1, def.thresholds.urgentMinConfidence),
    },
    weights,
    coiLambda: clamp(src.coiLambda, 0, 2, def.coiLambda),
    deduplication: {
      exactKeyWindowMs: clampInt(dd.exactKeyWindowMs, 60_000, 604_800_000, def.deduplication.exactKeyWindowMs),
      dismissedTopicCooldownMs: clampInt(dd.dismissedTopicCooldownMs, 60_000, 2_592_000_000, def.deduplication.dismissedTopicCooldownMs),
    },
    engagementState: {
      multiplier: clamp(es.multiplier, 0.40, 1.35, def.engagementState.multiplier),
      fastEma: clamp(es.fastEma, 0.40, 1.35, es.multiplier ?? def.engagementState.fastEma),
      slowEma: clamp(es.slowEma, 0.40, 1.35, es.multiplier ?? def.engagementState.slowEma),
      actedCount: clampInt(es.actedCount, 0, 1_000_000, def.engagementState.actedCount),
      dismissedCount: clampInt(es.dismissedCount, 0, 1_000_000, def.engagementState.dismissedCount),
      snoozedCount: clampInt(es.snoozedCount, 0, 1_000_000, def.engagementState.snoozedCount),
      lastInteractionAt: es.lastInteractionAt ? String(es.lastInteractionAt) : null,
    },
  };
}

export function validateBotManifest(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('BotManifest must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const id = String(raw.id ?? '').trim() || createBotId();
  const name = String(raw.name ?? '').trim();
  if (!name) throw new ValidationError('BotManifest requires non-empty "name"');
  const slug = sanitizeSlug(raw.slug || name);
  if (!slug) throw new ValidationError('BotManifest requires valid "slug"');

  const role = assertEnum(raw.role, BOT_ROLES, 'role', 'specialist');
  const status = assertEnum(raw.status, BOT_STATUSES, 'status', 'draft');
  const horizon = assertEnum(raw.horizon, HORIZON_KINDS, 'horizon', 'H1_watcher');
  const createdBy = validateActorString(raw.createdBy, 'user', 'createdBy');
  const locality = assertEnum(raw.locality, TASK_LOCALITIES, 'locality', 'CloudAutonomous');

  const caps = isPlainObject(raw.capabilities) ? raw.capabilities : {};
  const fsCaps = isPlainObject(caps.filesystem) ? caps.filesystem : {};
  const allowedRoots = uniqueStrings(fsCaps.allowedRoots, 512);
  for (const root of allowedRoots) {
    const clean = root.replace(/\/+$/, '') || '/';
    if (FORBIDDEN_FS_ROOTS.includes(clean)) {
      throw new SecurityInvariantError(
        `Forbidden filesystem root in allowedRoots: ${JSON.stringify(root)}`,
        { root },
      );
    }
  }
  const deniedPaths = uniqueStrings([...DEFAULT_DENIED_PATHS, ...(fsCaps.deniedPaths ?? [])], 512);

  const shellCaps = isPlainObject(caps.shell) ? caps.shell : {};
  const browserCaps = isPlainObject(caps.browser) ? caps.browser : {};
  const cuCaps = isPlainObject(caps.computerUse) ? caps.computerUse : {};
  const deniedBundleIds = uniqueStrings([...DEFAULT_DENIED_BUNDLE_IDS, ...(cuCaps.deniedBundleIds ?? [])], 160);

  const secretBindings = Array.isArray(caps.secretBindings)
    ? caps.secretBindings.map(validateSecretBinding)
    : [];

  const gov = isPlainObject(raw.governance) ? raw.governance : {};
  const riskOverrides = validateRiskOverrides(gov.riskOverrides ?? {});
  const bud = isPlainObject(gov.budgets) ? gov.budgets : {};

  const mem = isPlainObject(raw.memoryScope) ? raw.memoryScope : {};
  const channels = isPlainObject(raw.channels) ? raw.channels : {};

  return {
    id,
    slug,
    name: name.slice(0, 120),
    emojiOrIcon: String(raw.emojiOrIcon ?? '✦').trim().slice(0, 32) || '✦',
    accentColor: String(raw.accentColor ?? '#6366f1').trim().slice(0, 32) || '#6366f1',
    avatarSeed: String(raw.avatarSeed ?? id).trim().slice(0, 64) || id,
    avatarStyle: (() => {
      const requested = String(raw.avatarStyle ?? (role === 'chief_meta' || id === 'bot_prime' ? 'whale' : 'auto')).trim().slice(0, 32) || 'auto';
      if (MARINE_MASCOT_STYLES.includes(requested) || Object.prototype.hasOwnProperty.call(LEGACY_AVATAR_STYLE_MAP, requested)) {
        return requested;
      }
      return 'auto';
    })(),
    voiceConfig: isPlainObject(raw.voiceConfig)
      ? {
          ...(raw.voiceConfig.ttsEngineId ? { ttsEngineId: String(raw.voiceConfig.ttsEngineId).trim().slice(0, 80) } : {}),
          ...(raw.voiceConfig.voice ? { voice: String(raw.voiceConfig.voice).trim().slice(0, 120) } : {}),
          ...(raw.voiceConfig.style ? { style: String(raw.voiceConfig.style).trim().slice(0, 240) } : {}),
          ...(raw.voiceConfig.sttModelId ? { sttModelId: String(raw.voiceConfig.sttModelId).trim().slice(0, 80) } : {}),
        }
      : {},
    chatConfig: isPlainObject(raw.chatConfig)
      ? {
          twoBeat: raw.chatConfig.twoBeat !== false,
          brevity: ['inherit', ...RESPONSE_BREVITY_MODES].includes(raw.chatConfig.brevity) ? raw.chatConfig.brevity : 'inherit',
          tone: typeof raw.chatConfig.tone === 'string' && raw.chatConfig.tone.trim()
            ? raw.chatConfig.tone.trim().slice(0, 32)
            : 'inherit',
          allowMultiLane: raw.chatConfig.allowMultiLane !== false,
        }
      : { twoBeat: true, brevity: 'inherit', tone: 'inherit', allowMultiLane: true },
    role,
    immutableSystemBot: Boolean(raw.immutableSystemBot),
    status,
    horizon,
    locality,
    description: String(raw.description ?? '').trim().slice(0, 1000),
    createdBy,
    parentBotId: raw.parentBotId ? String(raw.parentBotId).trim() : null,
    modelRouting: validateModelRoutingPolicy(raw.modelRouting ?? {}),
    capabilities: {
      filesystem: {
        mode: assertEnum(fsCaps.mode, ['none', 'read_only', 'workspace_write', 'full_home'], 'capabilities.filesystem.mode', 'none'),
        allowedRoots,
        deniedPaths,
      },
      shell: {
        enabled: shellCaps.enabled === true,
        mode: assertEnum(shellCaps.mode, ['read_only', 'workspace_write', 'unrestricted'], 'capabilities.shell.mode', 'read_only'),
        commandAllowlist: uniqueStrings(shellCaps.commandAllowlist, 128),
      },
      browser: {
        mode: assertEnum(browserCaps.mode, ['none', 'local_agent_chrome', 'cloud_browser', 'hybrid'], 'capabilities.browser.mode', 'none'),
        allowedDomains: uniqueStrings(browserCaps.allowedDomains, 255).map(d => d.toLowerCase()),
        maxConcurrentTabs: clampInt(browserCaps.maxConcurrentTabs, 1, 8, 2),
      },
      computerUse: {
        enabled: cuCaps.enabled === true,
        allowedBundleIds: uniqueStrings(cuCaps.allowedBundleIds, 160),
        deniedBundleIds,
        requireHudConfirmation: cuCaps.requireHudConfirmation !== false,
      },
      mcpServers: uniqueStrings(caps.mcpServers, 80),
      dshPlugins: uniqueStrings(caps.dshPlugins, 80),
      secretBindings,
      ...(isPlainObject(caps.integrationDefaults) ? {
        integrationDefaults: {
          workspaceRoots: uniqueStrings(caps.integrationDefaults.workspaceRoots, 64),
          shellAllowlist: uniqueStrings(caps.integrationDefaults.shellAllowlist, 128),
          mcpServers: uniqueStrings(caps.integrationDefaults.mcpServers, 80),
        },
      } : {}),
    },
    governance: {
      defaultMode: assertEnum(gov.defaultMode, AUTONOMY_MODES, 'governance.defaultMode', DEFAULT_GOVERNANCE.defaultMode),
      riskOverrides,
      // Security invariant: untrusted-input taint escalation can never be disabled.
      escalateOnUntrustedTaint: true,
      budgets: {
        maxUsdPerRun: clamp(bud.maxUsdPerRun, 0, 100, DEFAULT_GOVERNANCE.budgets.maxUsdPerRun),
        maxUsdPerDay: clamp(bud.maxUsdPerDay, 0, 500, DEFAULT_GOVERNANCE.budgets.maxUsdPerDay),
        maxTokensPerRun: clampInt(bud.maxTokensPerRun, 1024, 2_000_000, DEFAULT_GOVERNANCE.budgets.maxTokensPerRun),
        maxStepsPerRun: clampInt(bud.maxStepsPerRun, 1, 100, DEFAULT_GOVERNANCE.budgets.maxStepsPerRun),
        maxWallClockMs: clampInt(bud.maxWallClockMs, 5_000, 3_600_000, DEFAULT_GOVERNANCE.budgets.maxWallClockMs),
      },
    },
    // Owner-approved scoped reads are deliberately separate from the shared graph/tool ACL.
    ownMemoryGrant: typeof raw.ownMemoryGrant === 'string' && /^apr_[a-z0-9]{26}$/u.test(raw.ownMemoryGrant)
      ? raw.ownMemoryGrant : null,
    memoryScope: {
      lifeGraphReadSlices: uniqueStrings(mem.lifeGraphReadSlices, 120),
      allowedCompartments: Array.isArray(mem.allowedCompartments) && mem.allowedCompartments.length > 0
        ? mem.allowedCompartments.map(c => assertEnum(c, COMPARTMENTS, 'memoryScope.allowedCompartments[]'))
        : ['PUBLIC', 'INTERNAL'],
      lifeGraphWritePolicy: assertEnum(
        mem.lifeGraphWritePolicy,
        ['propose_only', 'auto_low_sensitivity', 'disabled'],
        'memoryScope.lifeGraphWritePolicy',
        'propose_only',
      ),
      crossBotReadGrants: uniqueStrings(mem.crossBotReadGrants, 80),
      workingCoreTokenBudget: clampInt(mem.workingCoreTokenBudget, 256, 32_000, 4000),
      episodicRetentionDays: clampInt(mem.episodicRetentionDays, 1, 3650, 90),
    },
    initiative: validateInitiativePolicy(raw.initiative ?? {}),
    channels: {
      desktopUi: channels.desktopUi !== false,
      macOsNotify: channels.macOsNotify !== false,
      telegramChatId: channels.telegramChatId ? String(channels.telegramChatId).trim() : null,
      mobilePush: channels.mobilePush === true,
    },
    revision: clampInt(raw.revision, 0, 1_000_000, 1),
    createdAt: assertIsoOrNow(raw.createdAt, nowIso),
    updatedAt: assertIsoOrNow(raw.updatedAt, nowIso),
  };
}

export function validateBotSoul(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('BotSoul must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const botId = String(raw.botId ?? '').trim();
  if (!botId) throw new ValidationError('BotSoul requires "botId"');
  const identity = String(raw.identity ?? '').trim();
  if (!identity) throw new ValidationError('BotSoul requires non-empty "identity"');

  const coreDirectives = uniqueStrings(raw.coreDirectives, 500);
  const antiGoals = uniqueStrings(raw.antiGoals, 500);
  const toneAndVoice = String(raw.toneAndVoice ?? 'Concise, accurate, signal-first').trim().slice(0, 500);
  const proactivityStyle = assertEnum(raw.proactivityStyle, PROACTIVITY_STYLES, 'proactivityStyle', 'balanced');
  const userContract = String(raw.userContract ?? 'Respect quiet hours, never spam, verify before interrupting.').trim().slice(0, 1000);

  const rawMarkdown = typeof raw.rawMarkdown === 'string' && raw.rawMarkdown.trim()
    ? raw.rawMarkdown.trim()
    : [
        `# SOUL — ${botId}`,
        '',
        `## Identity`,
        identity,
        '',
        `## Tone & Voice`,
        toneAndVoice,
        '',
        `## Core Directives`,
        ...(coreDirectives.length > 0 ? coreDirectives.map(d => `- ${d}`) : ['- Stay useful and factual.']),
        '',
        `## Anti-Goals`,
        ...(antiGoals.length > 0 ? antiGoals.map(a => `- ${a}`) : ['- Never fabricate facts or leak secrets.']),
        '',
        `## User Contract`,
        userContract,
      ].join('\n');

  return {
    botId,
    version: clampInt(raw.version, 1, 1_000_000, 1),
    identity: identity.slice(0, 2000),
    toneAndVoice,
    coreDirectives,
    proactivityStyle,
    antiGoals,
    userContract,
    rawMarkdown,
    updatedAt: assertIsoOrNow(raw.updatedAt, nowIso),
    updatedBy: validateActorString(raw.updatedBy, 'user', 'updatedBy'),
  };
}

export function validateTriggerSpec(raw) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('TriggerSpec must be an object');
  }
  const botId = String(raw.botId ?? '').trim();
  if (!botId) throw new ValidationError('TriggerSpec requires "botId"');
  const kind = assertEnum(raw.kind, TRIGGER_KINDS, 'trigger.kind');
  const name = String(raw.name ?? `${kind}-trigger`).trim().slice(0, 120);
  const promptTemplate = String(raw.promptTemplate ?? '').trim();
  if (!promptTemplate) throw new ValidationError('TriggerSpec requires non-empty "promptTemplate"');

  const out = {
    id: String(raw.id ?? '').trim() || createTriggerId(),
    botId,
    name,
    enabled: raw.enabled !== false,
    kind,
    promptTemplate: promptTemplate.slice(0, 8000),
    horizon: assertEnum(raw.horizon, HORIZON_KINDS, 'trigger.horizon', 'H1_watcher'),
    misfirePolicy: assertEnum(raw.misfirePolicy, MISFIRE_POLICIES, 'trigger.misfirePolicy', 'run_once_coalesced'),
    breakGlassEligible: raw.breakGlassEligible === true,
    runtimeState: {
      nextFireAt: raw.runtimeState?.nextFireAt ?? null,
      lastFiredAt: raw.runtimeState?.lastFiredAt ?? null,
      lastOutcome: assertEnum(
        raw.runtimeState?.lastOutcome,
        ['never', 'no_action', 'acted', 'delivered', 'error'],
        'trigger.runtimeState.lastOutcome',
        'never',
      ),
      consecutiveNoAction: clampInt(raw.runtimeState?.consecutiveNoAction, 0, 10_000, 0),
      consecutiveErrors: clampInt(raw.runtimeState?.consecutiveErrors, 0, 10_000, 0),
      backoffUntil: raw.runtimeState?.backoffUntil ?? null,
      ...(raw.runtimeState?.currentIntervalMs ? { currentIntervalMs: clampInt(raw.runtimeState.currentIntervalMs, 1000, 86_400_000, 900_000) } : {}),
    },
  };

  if (kind === 'cron') {
    if (!isPlainObject(raw.cron) || !String(raw.cron.expression ?? '').trim()) {
      throw new ValidationError('Cron trigger requires cron.expression');
    }
    const timezone = validateTimeZone(raw.cron.timezone, 'trigger.cron.timezone', 'UTC');
    const validatedCron = validateCronAndTimezone(raw.cron.expression, timezone);
    out.cron = {
      expression: validatedCron.expression,
      timezone: validatedCron.timezone,
      ...(raw.cron.exactTime === true ? { exactTime: true } : {}),
    };
  } else if (kind === 'interval') {
    const everyMs = clampInt(raw.interval?.everyMs, 5_000, 86_400_000 * 30, 0);
    if (!everyMs) throw new ValidationError('Interval trigger requires interval.everyMs >= 5000');
    out.interval = {
      everyMs,
      jitterMs: clampInt(raw.interval?.jitterMs, 0, 300_000, 0),
    };
  } else if (kind === 'heartbeat') {
    const baseIntervalMs = clampInt(raw.heartbeat?.baseIntervalMs, 60_000, 86_400_000, 900_000);
    const minIntervalMs = clampInt(raw.heartbeat?.minIntervalMs, 30_000, baseIntervalMs, Math.min(300_000, baseIntervalMs));
    const maxIntervalMs = clampInt(raw.heartbeat?.maxIntervalMs, baseIntervalMs, 86_400_000, Math.max(7_200_000, baseIntervalMs));
    out.heartbeat = {
      baseIntervalMs,
      minIntervalMs,
      maxIntervalMs,
      adaptiveSlowdownAfterNoAction: clampInt(raw.heartbeat?.adaptiveSlowdownAfterNoAction, 1, 50, 4),
    };
  } else if (kind === 'one_shot') {
    if (!raw.oneShot?.fireAt || !Number.isFinite(Date.parse(raw.oneShot.fireAt))) {
      throw new ValidationError('one_shot trigger requires valid ISO oneShot.fireAt');
    }
    out.oneShot = {
      fireAt: new Date(Date.parse(raw.oneShot.fireAt)).toISOString(),
      autoDisableAfterFire: raw.oneShot.autoDisableAfterFire !== false,
    };
  } else if (kind === 'event_bus') {
    const topic = String(raw.eventBus?.topic ?? '').trim();
    if (!topic) throw new ValidationError('event_bus trigger requires eventBus.topic');
    out.eventBus = {
      topic,
      ...(isPlainObject(raw.eventBus?.filterExpr) ? { filterExpr: { ...raw.eventBus.filterExpr } } : {}),
      debounceMs: clampInt(raw.eventBus?.debounceMs, 0, 300_000, 3000),
    };
  } else if (kind === 'condition_poll') {
    const probeKind = assertEnum(
      raw.conditionPoll?.probeKind,
      ['http_head_etag', 'file_stat_hash', 'mcp_light_check', 'daily_tasks_diff'],
      'conditionPoll.probeKind',
    );
    const target = String(raw.conditionPoll?.target ?? '').trim();
    if (!target) throw new ValidationError('condition_poll trigger requires conditionPoll.target');
    out.conditionPoll = {
      probeKind,
      target,
      everyMs: clampInt(raw.conditionPoll?.everyMs, 10_000, 86_400_000, 300_000),
      ...(raw.conditionPoll?.lastFingerprint !== undefined ? { lastFingerprint: String(raw.conditionPoll.lastFingerprint) } : {}),
    };
  }

  return out;
}

export function validateProspectiveTrigger(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('ProspectiveTrigger must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const botId = String(raw.botId ?? '').trim();
  if (!botId) throw new ValidationError('ProspectiveTrigger requires "botId"');
  const cueSignature = String(raw.cueSignature ?? '').trim();
  if (!cueSignature) throw new ValidationError('ProspectiveTrigger requires "cueSignature"');

  return {
    id: String(raw.id ?? '').trim() || createProspectiveTriggerId(),
    botId,
    cueSignature: cueSignature.slice(0, 256),
    cueKeywords: uniqueStrings(raw.cueKeywords, 80).map(k => k.toLowerCase()),
    triggerPredicate: isPlainObject(raw.triggerPredicate) ? structuredClone(raw.triggerPredicate) : {},
    compartment: assertEnum(raw.compartment, COMPARTMENTS, 'prospectiveTrigger.compartment', 'INTERNAL'),
    expiresAt: raw.expiresAt ? assertIsoOrNow(raw.expiresAt, nowIso) : null,
    cancellationCheckQuery: raw.cancellationCheckQuery ? String(raw.cancellationCheckQuery).trim().slice(0, 512) : null,
    linkedEdgeIds: uniqueStrings(raw.linkedEdgeIds, 128),
    ceilingLevel: assertEnum(raw.ceilingLevel, INITIATIVE_LEVELS, 'prospectiveTrigger.ceilingLevel', 'I3'),
    status: assertEnum(raw.status, ['armed', 'fired', 'cancelled', 'expired'], 'prospectiveTrigger.status', 'armed'),
    payload: isPlainObject(raw.payload) ? structuredClone(raw.payload) : {},
    createdAt: assertIsoOrNow(raw.createdAt, nowIso),
    firedAt: raw.firedAt ? assertIsoOrNow(raw.firedAt, nowIso) : null,
  };
}

export function validateHandoffEnvelope(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('HandoffEnvelope must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const missionId = String(raw.missionId ?? '').trim();
  const botId = String(raw.botId ?? '').trim();
  if (!missionId || !botId) {
    throw new ValidationError('HandoffEnvelope requires "missionId" and "botId"');
  }
  return {
    id: String(raw.id ?? '').trim() || createHandoffId(),
    missionId,
    botId,
    stepIndex: clampInt(raw.stepIndex, 0, 10_000, 0),
    locality: assertEnum(raw.locality, TASK_LOCALITIES, 'handoff.locality', 'LocalBound'),
    requiredCapability: String(raw.requiredCapability ?? 'local.fs').trim(),
    fencingEpoch: clampInt(raw.fencingEpoch, 1, 1_000_000_000, 1),
    idempotencyKey: String(raw.idempotencyKey ?? `${missionId}:${raw.stepIndex ?? 0}:e${raw.fencingEpoch ?? 1}`),
    confirmedProgress: String(raw.confirmedProgress ?? '').slice(0, 4000),
    openRequirements: uniqueStrings(raw.openRequirements, 500),
    artifactRefs: uniqueStrings(raw.artifactRefs, 512),
    cancellationCheckQuery: raw.cancellationCheckQuery ? String(raw.cancellationCheckQuery).trim() : null,
    notifyIfP0: raw.notifyIfP0 === true,
    expiresAt: raw.expiresAt ? assertIsoOrNow(raw.expiresAt, nowIso) : null,
    createdAt: assertIsoOrNow(raw.createdAt, nowIso),
  };
}

export function validateMissionRecord(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('MissionRecord must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const botId = String(raw.botId ?? '').trim();
  const title = String(raw.title ?? '').trim();
  const objective = String(raw.objective ?? '').trim();
  if (!botId || !title || !objective) {
    throw new ValidationError('MissionRecord requires "botId", "title", and "objective"');
  }
  const steps = Array.isArray(raw.steps)
    ? raw.steps.map((s, idx) => ({
        id: String(s?.id ?? `step_${idx + 1}`).trim(),
        title: String(s?.title ?? `Step ${idx + 1}`).trim().slice(0, 240),
        status: assertEnum(s?.status, ['pending', 'in_progress', 'blocked', 'waiting_local_bridge', 'done', 'skipped'], `steps[${idx}].status`, 'pending'),
        locality: assertEnum(s?.locality, TASK_LOCALITIES, `steps[${idx}].locality`, 'CloudAutonomous'),
        ...(s?.requiredCapability ? { requiredCapability: String(s.requiredCapability).trim() } : {}),
        ...(s?.assignedWorker ? { assignedWorker: String(s.assignedWorker).trim() } : {}),
        ...(s?.checkpointNote ? { checkpointNote: String(s.checkpointNote).slice(0, 2000) } : {}),
        artifactRefs: uniqueStrings(s?.artifactRefs, 512),
        updatedAt: assertIsoOrNow(s?.updatedAt, nowIso),
      }))
    : [];

  return {
    id: String(raw.id ?? '').trim() || createMissionId(),
    botId,
    title: title.slice(0, 200),
    objective: objective.slice(0, 4000),
    horizon: assertEnum(raw.horizon, ['H3_mission', 'H4_evergreen'], 'mission.horizon', 'H3_mission'),
    locality: assertEnum(raw.locality, TASK_LOCALITIES, 'mission.locality', 'CloudAutonomous'),
    status: assertEnum(raw.status, MISSION_STATUSES, 'mission.status', 'draft'),
    successCriteria: uniqueStrings(raw.successCriteria, 500),
    ...(raw.assignment ? { assignment: validateAssignmentState(raw.assignment) } : {}),
    steps,
    currentStepIndex: clampInt(raw.currentStepIndex, 0, Math.max(0, steps.length), 0),
    linkedLifeGraphGoalIds: uniqueStrings(raw.linkedLifeGraphGoalIds, 128),
    linkedDailyTaskIds: uniqueStrings(raw.linkedDailyTaskIds, 128),
    pendingHandoff: raw.pendingHandoff ? validateHandoffEnvelope(raw.pendingHandoff, { now }) : null,
    stallState: {
      recentProgressHashes: Array.isArray(raw.stallState?.recentProgressHashes)
        ? raw.stallState.recentProgressHashes.map(String).slice(-10)
        : [],
      recentToolFingerprints: Array.isArray(raw.stallState?.recentToolFingerprints)
        ? raw.stallState.recentToolFingerprints.map(String).slice(-10)
        : [],
      stallReason: raw.stallState?.stallReason ? String(raw.stallState.stallReason) : null,
    },
    fencingEpoch: clampInt(raw.fencingEpoch, 1, 1_000_000_000, 1),
    nextCheckAt: raw.nextCheckAt ? assertIsoOrNow(raw.nextCheckAt, nowIso) : null,
    deadlineAt: raw.deadlineAt ? assertIsoOrNow(raw.deadlineAt, nowIso) : null,
    totalUsdSpent: clamp(raw.totalUsdSpent, 0, 100_000, 0),
    runIds: uniqueStrings(raw.runIds, 128),
    revision: clampInt(raw.revision, 0, 1_000_000, 1),
    createdAt: assertIsoOrNow(raw.createdAt, nowIso),
    updatedAt: assertIsoOrNow(raw.updatedAt, nowIso),
  };
}

export function validateRunRecord(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('RunRecord must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const botId = String(raw.botId ?? '').trim();
  if (!botId) throw new ValidationError('RunRecord requires "botId"');
  const validTriggerKinds = [...TRIGGER_KINDS, 'manual', 'user_chat', 'prime_delegation', 'prospective'];

  return {
    id: String(raw.id ?? '').trim() || createRunId(),
    botId,
    missionId: raw.missionId ? String(raw.missionId).trim() : null,
    triggerId: raw.triggerId ? String(raw.triggerId).trim() : null,
    triggerKind: assertEnum(raw.triggerKind, validTriggerKinds, 'run.triggerKind', 'manual'),
    dryRun: raw.dryRun === true,
    status: assertEnum(raw.status, RUN_STATUSES, 'run.status', 'queued'),
    taintedByExternalInput: raw.taintedByExternalInput === true,
    initiativeEvaluation: isPlainObject(raw.initiativeEvaluation) ? structuredClone(raw.initiativeEvaluation) : null,
    swarmTrace: {
      pattern: raw.swarmTrace?.pattern ?? 'single',
      childActivations: Array.isArray(raw.swarmTrace?.childActivations)
        ? structuredClone(raw.swarmTrace.childActivations)
        : [],
    },
    metrics: {
      totalTokensIn: clampInt(raw.metrics?.totalTokensIn, 0, 100_000_000, 0),
      totalTokensOut: clampInt(raw.metrics?.totalTokensOut, 0, 100_000_000, 0),
      totalUsd: raw.metrics?.totalUsd === null || raw.metrics?.totalUsd === undefined
        ? null
        : clamp(raw.metrics.totalUsd, 0, 10_000, 0),
      ...(raw.metrics?.usageIncomplete === true && { usageIncomplete: true }),
      toolCallCount: clampInt(raw.metrics?.toolCallCount, 0, 10_000, 0),
      durationMs: clampInt(raw.metrics?.durationMs, 0, 86_400_000, 0),
    },
    summary: String(raw.summary ?? '').slice(0, 4000),
    error: raw.error ? String(raw.error).slice(0, 2000) : null,
    startedAt: assertIsoOrNow(raw.startedAt, nowIso),
    finishedAt: raw.finishedAt ? assertIsoOrNow(raw.finishedAt, nowIso) : null,
  };
}

export function validateApprovalRequestRecord(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('ApprovalRequestRecord must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const botId = String(raw.botId ?? '').trim();
  const actionType = String(raw.actionType ?? '').trim();
  if (!botId || !actionType) {
    throw new ValidationError('ApprovalRequestRecord requires "botId" and "actionType"');
  }
  return {
    id: String(raw.id ?? '').trim() || createApprovalId(),
    botId,
    runId: raw.runId ? String(raw.runId).trim() : null,
    actionType,
    riskTier: assertEnum(raw.riskTier, RISK_TIERS, 'approval.riskTier', 'L3'),
    tainted: raw.tainted === true,
    taintBanner: raw.taintBanner === true || (raw.tainted === true && ['L3', 'L4'].includes(raw.riskTier)),
    stepUpRequired: raw.stepUpRequired === true || raw.riskTier === 'L4',
    title: String(raw.title ?? actionType).slice(0, 240),
    preview: String(raw.preview ?? '').slice(0, 4000),
    reason: String(raw.reason ?? '').slice(0, 1000),
    spec: isPlainObject(raw.spec) ? structuredClone(raw.spec) : {},
    pendingOperation: isPlainObject(raw.pendingOperation) ? structuredClone(raw.pendingOperation) : null,
    applicationStatus: raw.applicationStatus
      ? assertEnum(raw.applicationStatus, ['pending', 'applied', 'apply_failed', 'not_applicable'], 'approval.applicationStatus')
      : null,
    applicationError: raw.applicationError ? String(raw.applicationError).slice(0, 1000) : null,
    status: assertEnum(raw.status, ['pending', 'approved', 'rejected', 'expired', 'paused_by_kill_switch'], 'approval.status', 'pending'),
    decidedBy: raw.decidedBy ? String(raw.decidedBy) : null,
    decisionNote: raw.decisionNote ? String(raw.decisionNote).slice(0, 1000) : null,
    expiresAt: raw.expiresAt ? assertIsoOrNow(raw.expiresAt, nowIso) : new Date(Date.parse(nowIso) + 3_600_000).toISOString(),
    createdAt: assertIsoOrNow(raw.createdAt, nowIso),
    decidedAt: raw.decidedAt ? assertIsoOrNow(raw.decidedAt, nowIso) : null,
  };
}

export function validateDeliveryEnvelope(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('DeliveryEnvelope must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const botId = String(raw.botId ?? '').trim();
  const runId = String(raw.runId ?? '').trim();
  const title = String(raw.title ?? '').trim();
  if (!botId || !runId || !title) {
    throw new ValidationError('DeliveryEnvelope requires "botId", "runId", and "title"');
  }
  const id = String(raw.id ?? '').trim() || createEnvelopeId();
  const defaultReceipt = () => ({ status: 'pending', externalMessageId: null, updatedAt: nowIso });
  const receipts = isPlainObject(raw.channelReceipts) ? raw.channelReceipts : {};

  return {
    id,
    idempotencyKey: String(raw.idempotencyKey ?? id),
    botId,
    runId,
    level: assertEnum(raw.level, ['I1', 'I2', 'I3', 'I4'], 'delivery.level', 'I2'),
    title: title.slice(0, 240),
    bodyMarkdown: String(raw.bodyMarkdown ?? title).slice(0, 16_000),
    plainTextFallback: String(raw.plainTextFallback ?? raw.bodyMarkdown ?? title).slice(0, 4000),
    actions: Array.isArray(raw.actions) ? structuredClone(raw.actions) : [],
    channelReceipts: {
      desktop_ui: receipts.desktop_ui ?? defaultReceipt(),
      macos_notify: receipts.macos_notify ?? defaultReceipt(),
      telegram: receipts.telegram ?? defaultReceipt(),
      mobile_push: receipts.mobile_push ?? defaultReceipt(),
    },
    userReaction: raw.userReaction
      ? assertEnum(raw.userReaction, ['acted', 'opened', 'snoozed', 'dismissed', 'muted'], 'delivery.userReaction')
      : null,
    createdAt: assertIsoOrNow(raw.createdAt, nowIso),
  };
}

export function validateAuditEvent(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('AuditEvent must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const timestamp = assertIsoOrNow(raw.timestamp, nowIso);
  const dayKey = String(raw.dayKey ?? timestamp.slice(0, 10));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
    throw new ValidationError(`Invalid AuditEvent dayKey: ${JSON.stringify(dayKey)}`);
  }
  return {
    seq: clampInt(raw.seq, 1, Number.MAX_SAFE_INTEGER, 1),
    dayKey,
    timestamp,
    actor: validateActorString(raw.actor, 'governor', 'audit.actor'),
    botId: String(raw.botId ?? 'system').trim(),
    runId: raw.runId ? String(raw.runId).trim() : null,
    actionType: String(raw.actionType ?? 'event').trim(),
    riskTier: assertEnum(raw.riskTier, RISK_TIERS, 'audit.riskTier', 'L0'),
    tainted: raw.tainted === true,
    policyDecision: assertEnum(
      raw.policyDecision,
      ['allowed', 'approved_by_user', 'denied', 'dry_run_simulated', 'aborted'],
      'audit.policyDecision',
      'allowed',
    ),
    approvalId: raw.approvalId ? String(raw.approvalId).trim() : null,
    redactedSummary: String(raw.redactedSummary ?? '').slice(0, 4000),
    costUsd: raw.costUsd === null || raw.costUsd === undefined ? null : clamp(raw.costUsd, 0, 10_000, 0),
    prevHash: String(raw.prevHash ?? '0'.repeat(64)),
    hash: String(raw.hash ?? ''),
  };
}

function resolveEnforcedSyncPolicy(compartment, requestedSyncPolicy) {
  if (compartment === 'CONFIDENTIAL_NDA' || compartment === 'SECRET_NO_MEMORY') {
    return 'mac_only';
  }
  return assertEnum(requestedSyncPolicy, SYNC_POLICIES, 'syncPolicy', 'cloud_mirror');
}

export function validateLifeGraphEntity(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('LifeGraphEntity must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const canonicalName = String(raw.canonicalName ?? '').trim();
  if (!canonicalName) throw new ValidationError('LifeGraphEntity requires non-empty "canonicalName"');
  const compartment = assertEnum(raw.compartment, COMPARTMENTS, 'entity.compartment', 'INTERNAL');
  const trustTier = assertEnum(raw.trustTier, MEMORY_TRUST_TIERS, 'entity.trustTier', 'T2_PROPOSED');
  const tainted = raw.tainted === true || trustTier === 'T3_EXTERNAL_UNTRUSTED';

  return {
    id: String(raw.id ?? '').trim() || createEntityId(),
    kind: assertEnum(raw.kind, LIFE_GRAPH_ENTITY_KINDS, 'entity.kind', 'observation'),
    canonicalName: canonicalName.slice(0, 240),
    aliases: uniqueStrings(raw.aliases, 120),
    domainSlice: String(raw.domainSlice ?? 'personal').trim().toLowerCase() || 'personal',
    compartment,
    syncPolicy: resolveEnforcedSyncPolicy(compartment, raw.syncPolicy),
    trustTier,
    tainted,
    decayClass: assertEnum(raw.decayClass, MEMORY_DECAY_CLASSES, 'entity.decayClass', 'Semantic'),
    proofCount: clampInt(raw.proofCount, 1, 1_000_000, 1),
    accessCount: clampInt(raw.accessCount, 1, 1_000_000, 1),
    summary: String(raw.summary ?? canonicalName).slice(0, 4000),
    attributes: isPlainObject(raw.attributes) ? structuredClone(raw.attributes) : {},
    sensitivity: assertEnum(raw.sensitivity, LIFE_GRAPH_SENSITIVITIES, 'entity.sensitivity', 'scoped_domain'),
    status: assertEnum(raw.status, LIFE_GRAPH_STATUSES, 'entity.status', trustTier === 'T2_PROPOSED' ? 'proposed' : 'confirmed'),
    confidence: clamp(raw.confidence, 0, 1, 0.7),
    halfLifeDays: raw.halfLifeDays === null || raw.halfLifeDays === undefined ? null : clamp(raw.halfLifeDays, 1, 3650, 90),
    validFrom: raw.validFrom ? assertIsoOrNow(raw.validFrom, nowIso) : nowIso,
    validTo: raw.validTo ? assertIsoOrNow(raw.validTo, nowIso) : null,
    expiredAt: raw.expiredAt ? assertIsoOrNow(raw.expiredAt, nowIso) : null,
    revokedBy: raw.revokedBy ? String(raw.revokedBy) : null,
    supersedesId: raw.supersedesId ? String(raw.supersedesId) : null,
    lastReinforcedAt: assertIsoOrNow(raw.lastReinforcedAt, nowIso),
    lastAccessedAt: assertIsoOrNow(raw.lastAccessedAt, nowIso),
    provenance: Array.isArray(raw.provenance) ? structuredClone(raw.provenance).slice(-20) : [],
    revision: clampInt(raw.revision, 0, 1_000_000, 1),
    createdAt: assertIsoOrNow(raw.createdAt, nowIso),
    updatedAt: assertIsoOrNow(raw.updatedAt, nowIso),
  };
}

export function validateLifeGraphEdge(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('LifeGraphEdge must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const fromEntityId = String(raw.fromEntityId ?? '').trim();
  const toEntityId = String(raw.toEntityId ?? '').trim();
  const relation = String(raw.relation ?? '').trim();
  if (!fromEntityId || !toEntityId || !relation) {
    throw new ValidationError('LifeGraphEdge requires "fromEntityId", "toEntityId", and "relation"');
  }
  const compartment = assertEnum(raw.compartment, COMPARTMENTS, 'edge.compartment', 'INTERNAL');
  const trustTier = assertEnum(raw.trustTier, MEMORY_TRUST_TIERS, 'edge.trustTier', 'T2_PROPOSED');
  const tainted = raw.tainted === true || trustTier === 'T3_EXTERNAL_UNTRUSTED';

  return {
    id: String(raw.id ?? '').trim() || createEdgeId(),
    fromEntityId,
    toEntityId,
    relation: relation.slice(0, 120),
    summaryText: String(raw.summaryText ?? `${fromEntityId} ${relation} ${toEntityId}`).slice(0, 4000),
    domainSlice: String(raw.domainSlice ?? 'personal').trim().toLowerCase() || 'personal',
    compartment,
    syncPolicy: resolveEnforcedSyncPolicy(compartment, raw.syncPolicy),
    trustTier,
    tainted,
    decayClass: assertEnum(raw.decayClass, MEMORY_DECAY_CLASSES, 'edge.decayClass', 'Semantic'),
    proofCount: clampInt(raw.proofCount, 1, 1_000_000, 1),
    accessCount: clampInt(raw.accessCount, 1, 1_000_000, 1),
    weight: clamp(raw.weight, 0, 1, 0.7),
    confidence: clamp(raw.confidence, 0, 1, 0.7),
    status: assertEnum(raw.status, LIFE_GRAPH_STATUSES, 'edge.status', trustTier === 'T2_PROPOSED' ? 'proposed' : 'confirmed'),
    validFrom: raw.validFrom ? assertIsoOrNow(raw.validFrom, nowIso) : nowIso,
    validTo: raw.validTo ?? raw.validUntil ? assertIsoOrNow(raw.validTo ?? raw.validUntil, nowIso) : null,
    expiredAt: raw.expiredAt ? assertIsoOrNow(raw.expiredAt, nowIso) : null,
    revokedBy: raw.revokedBy ? String(raw.revokedBy) : null,
    supersedesId: raw.supersedesId ? String(raw.supersedesId) : null,
    exclusivityKey: raw.exclusivityKey ? String(raw.exclusivityKey).trim() : null,
    polarity: assertEnum(raw.polarity, ['positive', 'negative', 'neutral'], 'edge.polarity', 'positive'),
    provenance: isPlainObject(raw.provenance)
      ? structuredClone(raw.provenance)
      : { sourceKind: 'bot_observation', botId: 'system', observedAt: nowIso },
    lastAccessedAt: assertIsoOrNow(raw.lastAccessedAt, nowIso),
    revision: clampInt(raw.revision, 0, 1_000_000, 1),
    createdAt: assertIsoOrNow(raw.createdAt, nowIso),
    updatedAt: assertIsoOrNow(raw.updatedAt, nowIso),
  };
}

export function validateCrossBotMemoryGrant(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('CrossBotMemoryGrant must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const requesterBotId = String(raw.requesterBotId ?? '').trim();
  const targetBotId = String(raw.targetBotId ?? '').trim();
  if (!requesterBotId || !targetBotId) {
    throw new ValidationError('CrossBotMemoryGrant requires "requesterBotId" and "targetBotId"');
  }
  const layers = Array.isArray(raw.layers) && raw.layers.length > 0
    ? raw.layers.map(l => assertEnum(l, BOT_MEMORY_LAYERS, 'grant.layers[]'))
    : ['working_core', 'semantic_note'];
  return {
    id: String(raw.id ?? '').trim() || createGrantId(),
    requesterBotId,
    targetBotId,
    layers,
    lifeGraphSlices: uniqueStrings(raw.lifeGraphSlices, 120),
    allowedCompartments: Array.isArray(raw.allowedCompartments) && raw.allowedCompartments.length > 0
      ? raw.allowedCompartments.map(c => assertEnum(c, COMPARTMENTS, 'grant.allowedCompartments[]'))
      : ['PUBLIC', 'INTERNAL'],
    scope: assertEnum(raw.scope, ['one_shot', 'time_bounded', 'standing'], 'grant.scope', 'one_shot'),
    expiresAt: raw.expiresAt ? assertIsoOrNow(raw.expiresAt, nowIso) : null,
    grantedBy: assertEnum(raw.grantedBy, ['user_chat_directive', 'user_ui_approval'], 'grant.grantedBy', 'user_ui_approval'),
    reason: String(raw.reason ?? '').trim().slice(0, 500),
    revoked: raw.revoked === true,
    usedCount: clampInt(raw.usedCount, 0, 1_000_000, 0),
    createdAt: assertIsoOrNow(raw.createdAt, nowIso),
  };
}

export function validateBotMemoryRecord(raw, { now = new Date() } = {}) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('BotMemoryRecord must be an object');
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const botId = String(raw.botId ?? '').trim();
  const title = String(raw.title ?? '').trim();
  const content = String(raw.content ?? '').trim();
  if (!botId || !title || !content) {
    throw new ValidationError('BotMemoryRecord requires "botId", "title", and "content"');
  }
  const layer = assertEnum(raw.layer, BOT_MEMORY_LAYERS, 'botMemory.layer');
  const compartment = assertEnum(raw.compartment, COMPARTMENTS, 'botMemory.compartment', 'INTERNAL');
  const trustTier = assertEnum(raw.trustTier, MEMORY_TRUST_TIERS, 'botMemory.trustTier', 'T1_VERIFIED_LOCAL');
  const tainted = raw.tainted === true || trustTier === 'T3_EXTERNAL_UNTRUSTED';
  const defaultDecay = layer === 'working_core' && raw.pinned
    ? 'PinnedHard'
    : (layer === 'procedural_skill' ? 'Procedural' : (layer === 'episodic_run' ? 'Episodic' : 'Semantic'));

  // Hard invariant: Untrusted/tainted records cannot be created directly as procedural_skill
  if (layer === 'procedural_skill' && tainted && trustTier !== 'T0_USER_EXPLICIT') {
    throw new SecurityInvariantError(
      'Security invariant violation: tainted/T3 records cannot be stored as procedural_skill without T0 human approval',
      { botId, layer, trustTier, tainted },
    );
  }

  const metadata = isPlainObject(raw.metadata) ? structuredClone(raw.metadata) : undefined;

  return {
    id: String(raw.id ?? '').trim() || createMemoryId(),
    botId,
    layer,
    title: title.slice(0, 240),
    content: content.slice(0, 32_000),
    tags: uniqueStrings(raw.tags, 64),
    pinned: raw.pinned === true,
    compartment,
    syncPolicy: resolveEnforcedSyncPolicy(compartment, raw.syncPolicy),
    trustTier,
    tainted,
    decayClass: assertEnum(raw.decayClass, MEMORY_DECAY_CLASSES, 'botMemory.decayClass', defaultDecay),
    tokenEstimate: clampInt(raw.tokenEstimate, 1, 100_000, Math.max(1, estimateTokens(content))),
    importance: clamp(raw.importance, 0, 1, 0.5),
    accessCount: clampInt(raw.accessCount, 1, 1_000_000, 1),
    sourceRunId: raw.sourceRunId ? String(raw.sourceRunId) : null,
    lineageEventIds: uniqueStrings(raw.lineageEventIds, 128),
    lastAccessedAt: assertIsoOrNow(raw.lastAccessedAt, nowIso),
    expiresAt: raw.expiresAt ? assertIsoOrNow(raw.expiresAt, nowIso) : null,
    ...(metadata !== undefined ? { metadata } : {}),
    revision: clampInt(raw.revision, 0, 1_000_000, 1),
    createdAt: assertIsoOrNow(raw.createdAt, nowIso),
    updatedAt: assertIsoOrNow(raw.updatedAt, nowIso),
  };
}

// A named voice belongs to an engine. A patch that only changes engines
// must not carry a voice with the same spelling to an unrelated provider.
export function patchFleetSettings(current, patch, options) {
  const merged = { ...current, ...patch, revision: (current.revision ?? 0) + 1 };
  if (merged.defaultTtsEngineId !== current.defaultTtsEngineId && patch?.defaultTtsVoice === undefined) {
    merged.defaultTtsVoice = '';
  }
  return validateFleetSettings(merged, current, options);
}

export function validateFleetSettings(raw = {}, base = DEFAULT_FLEET_SETTINGS, { now = new Date() } = {}) {
  const src = isPlainObject(raw) ? raw : {};
  const fb = { ...DEFAULT_FLEET_SETTINGS, ...(isPlainObject(base) ? base : {}) };
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const softCap = clamp(src.globalSoftCapDailyUsd, 0, 10_000, fb.globalSoftCapDailyUsd);
  const hardCap = clamp(src.globalMaxUsdPerDay, softCap, 50_000, Math.max(softCap, fb.globalMaxUsdPerDay));

  const defaultTtsEngineId = String(src.defaultTtsEngineId ?? fb.defaultTtsEngineId ?? 'browser-webspeech').trim() || 'browser-webspeech';
  const voice = src.defaultTtsVoice ?? (defaultTtsEngineId === fb.defaultTtsEngineId ? fb.defaultTtsVoice : '');
  const validVoice = defaultTtsEngineId === 'browser-webspeech'
    ? /^[\p{L}\p{M}\d][\p{L}\p{M}\d._() -]{0,119}$/u
    : /^[a-zA-Z0-9._-]{1,80}$/;
  const defaultTtsVoice = typeof voice === 'string' && validVoice.test(voice) ? voice : '';

  return {
    schemaVersion: 1,
    globalPaused: typeof src.globalPaused === 'boolean' ? src.globalPaused : fb.globalPaused,
    defaultTimezone: validateTimeZone(src.defaultTimezone ?? fb.defaultTimezone, 'settings.defaultTimezone', fb.defaultTimezone ?? 'UTC'),
    billingPolicy: assertEnum(src.billingPolicy, BILLING_POLICIES, 'settings.billingPolicy', fb.billingPolicy),
    globalSoftCapDailyUsd: softCap,
    globalMaxUsdPerDay: hardCap,
    globalMaxUsdPerMonth: clamp(src.globalMaxUsdPerMonth, hardCap, 500_000, Math.max(hardCap, fb.globalMaxUsdPerMonth)),
    perTurnConfirmUsd: clamp(src.perTurnConfirmUsd, 0, 500, fb.perTurnConfirmUsd),
    globalMaxPingsPerHour: clampInt(src.globalMaxPingsPerHour, 1, 30, fb.globalMaxPingsPerHour),
    globalMaxPingsPerDay: clampInt(src.globalMaxPingsPerDay, 1, 100, fb.globalMaxPingsPerDay),
    globalMinPingSpacingMs: clampInt(src.globalMinPingSpacingMs, 0, 86_400_000, fb.globalMinPingSpacingMs),
    quietHoursEnabled: typeof src.quietHoursEnabled === 'boolean' ? src.quietHoursEnabled : fb.quietHoursEnabled,
    quietHoursStart: assertHHMM(src.quietHoursStart, fb.quietHoursStart, 'settings.quietHoursStart'),
    quietHoursEnd: assertHHMM(src.quietHoursEnd, fb.quietHoursEnd, 'settings.quietHoursEnd'),
    allowUrgentBreakthrough: typeof src.allowUrgentBreakthrough === 'boolean' ? src.allowUrgentBreakthrough : fb.allowUrgentBreakthrough,
    dreamerCron: String(src.dreamerCron ?? fb.dreamerCron).trim() || fb.dreamerCron,
    defaultTtsEngineId,
    defaultTtsVoice,
    defaultFastBrain: String(src.defaultFastBrain ?? fb.defaultFastBrain ?? '').trim().slice(0, 240),
    defaultDeepBrain: String(src.defaultDeepBrain ?? fb.defaultDeepBrain ?? '').trim().slice(0, 240),
    autoDeepDefault: typeof src.autoDeepDefault === 'boolean' ? src.autoDeepDefault : (fb.autoDeepDefault !== false),
    onboardingCompleted: typeof src.onboardingCompleted === 'boolean' ? src.onboardingCompleted : Boolean(fb.onboardingCompleted),
    primaryBotId: src.primaryBotId !== undefined
      ? (src.primaryBotId === null || src.primaryBotId === '' ? null : String(src.primaryBotId).trim().slice(0, 80))
      : (fb.primaryBotId ?? null),
    dotsEnabled: typeof src.dotsEnabled === 'boolean' ? src.dotsEnabled : (fb.dotsEnabled !== false),
    chatFontSize: validateChatFontSize(src.chatFontSize ?? src.fontSizePreset, fb.chatFontSize ?? 'auto'),
    responseBrevity: assertEnum(src.responseBrevity ?? src.defaultBrevity, RESPONSE_BREVITY_MODES, 'settings.responseBrevity', fb.responseBrevity ?? 'concise'),
    responseTone: assertEnum(src.responseTone ?? src.defaultTone, RESPONSE_TONE_MODES, 'settings.responseTone', fb.responseTone ?? 'warm'),
    uiTheme: assertEnum(src.uiTheme ?? src.ambientTheme, UI_THEMES, 'settings.uiTheme', fb.uiTheme ?? 'abyssal_whale'),
    dailySpendLedger: sanitizeDailySpendLedger(src.dailySpendLedger !== undefined ? src.dailySpendLedger : fb.dailySpendLedger),
    dailyBotSpendLedger: sanitizeDailyBotSpendLedger(src.dailyBotSpendLedger !== undefined ? src.dailyBotSpendLedger : fb.dailyBotSpendLedger),
    monthlySpendLedger: sanitizeMonthlySpendLedger(src.monthlySpendLedger !== undefined ? src.monthlySpendLedger : fb.monthlySpendLedger),
    integrations: parseIntegrationsOverrides(src.integrations !== undefined ? src.integrations : (fb.integrations ?? {})),
    revision: clampInt(src.revision, 0, 1_000_000, fb.revision ?? 0),
    updatedAt: assertIsoOrNow(src.updatedAt, nowIso),
  };
}

export const validateSettings = validateFleetSettings;
