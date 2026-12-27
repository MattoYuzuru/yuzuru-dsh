/**
 * Canonical constants, frozen ACT-R parameters, compartment hierarchy,
 * security denylists, and production defaults for `@local/dsh-proactive-bots`.
 */

export const BOT_ROLES = Object.freeze(['chief_meta', 'specialist']);
export const BOT_STATUSES = Object.freeze(['active', 'paused', 'draft', 'error_backoff', 'archived']);
export const HORIZON_KINDS = Object.freeze(['H0_reactive', 'H1_watcher', 'H2_daily', 'H3_mission', 'H4_evergreen']);
export const AUTONOMY_MODES = Object.freeze(['autonomous', 'ask_first', 'dry_run']);
export const RISK_TIERS = Object.freeze(['L0', 'L1', 'L2', 'L3', 'L4']);
export const INITIATIVE_LEVELS = Object.freeze(['I0', 'I1', 'I2', 'I3', 'I4']);
export const TRIGGER_KINDS = Object.freeze(['heartbeat', 'cron', 'interval', 'one_shot', 'event_bus', 'condition_poll']);
export const MISFIRE_POLICIES = Object.freeze(['skip', 'run_once_coalesced', 'catch_up_bounded']);
export const PROACTIVITY_STYLES = Object.freeze(['reserved', 'balanced', 'assertive']);

export const MARINE_MASCOT_STYLES = Object.freeze([
  'auto',
  'whale',
  'orca',
  'dolphin',
  'octopus',
  'jellyfish',
  'narwhal',
  'manta',
  'puffer',
  'starfish',
  'crab',
  'shell',
]);

export const LEGACY_AVATAR_STYLE_MAP = Object.freeze({
  akira_shades: 'orca',
  visor_gem: 'whale',
  scholar_orb: 'octopus',
  hex_buddy: 'narwhal',
  cloud_sprite: 'jellyfish',
  star_core: 'dolphin',
});

export const RESPONSE_BREVITY_MODES = Object.freeze(['concise', 'balanced', 'detailed']);
export const RESPONSE_TONE_MODES = Object.freeze(['warm', 'direct', 'playful', 'calm']);
export const UI_THEMES = Object.freeze([
  'dsh_native',
  'abyssal_whale',
  'biolum_reef',
  'nordic_kelp',
  'pearl_sand',
]);

export const MISSION_STATUSES = Object.freeze([
  'draft',
  'active',
  'waiting_external',
  'waiting_approval',
  'waiting_local_bridge',
  'stalled',
  'paused',
  'completed',
  'failed',
  'cancelled',
]);

export const RUN_STATUSES = Object.freeze([
  'queued',
  'admitted',
  'preflight_skipped',
  'planning',
  'executing',
  'verifying',
  'awaiting_approval',
  'delivering',
  'completed',
  'no_action',
  'stalled',
  'failed',
  'aborted',
  'budget_capped',
]);

export const TASK_LOCALITIES = Object.freeze([
  'CloudAutonomous',
  'HybridPreferLocal',
  'LocalBound',
]);

export const BILLING_TIERS = Object.freeze(['free_local', 'flat_subscription', 'cash_api']);
export const CAPABILITY_TIERS = Object.freeze([
  'auto',
  'T0_REFLEX',
  'T1_WORKER',
  'T2_DEEP_REASONER',
  'T3_ARCHITECT_PLANNER',
]);
export const BILLING_POLICIES = Object.freeze([
  'free_only',
  'subscription_first',
  'budget_cash_allowed',
  'unrestricted',
]);
export const FAILOVER_STEPS = Object.freeze([
  'same_tier_subscription',
  'adjacent_subscription',
  'budget_cash',
  'free_local',
  'pause_and_ask',
]);

export const BOT_MEMORY_LAYERS = Object.freeze([
  'working_core',
  'episodic_run',
  'procedural_skill',
  'semantic_note',
]);

/** DendrEM 4-tier epistemic trust lattice + external untrusted taint tier. */
export const MEMORY_TRUST_TIERS = Object.freeze([
  'T0_USER_EXPLICIT',
  'T1_VERIFIED_LOCAL',
  'T2_PROPOSED',
  'T2_CONFIRMED',
  'T3_EXTERNAL_UNTRUSTED',
]);

export const MEMORY_DECAY_CLASSES = Object.freeze([
  'Episodic',
  'Semantic',
  'Procedural',
  'PinnedHard',
]);

/** Frozen Sigmoid ACT-R retrieval decay constants (tau_0 = 3600s). */
export const ACTR_TAU_0_SECONDS = 3600;
export const ACTR_DECAY_PARAMS = Object.freeze({
  Episodic: Object.freeze({ d: 0.65, mu: -1.5, s: 1.0 }),
  Semantic: Object.freeze({ d: 0.35, mu: -1.0, s: 1.0 }),
  Procedural: Object.freeze({ d: 0.20, mu: -0.8, s: 0.8 }),
  PinnedHard: Object.freeze({ d: 0.00, mu: 0.0, s: 1.0 }),
});

/** DendrEM 5-level Compartment ACL confidentiality lattice. */
export const COMPARTMENTS = Object.freeze([
  'PUBLIC',
  'INTERNAL',
  'PERSONAL_PRIVATE',
  'CONFIDENTIAL_NDA',
  'SECRET_NO_MEMORY',
]);

export const COMPARTMENT_RANK = Object.freeze({
  PUBLIC: 0,
  INTERNAL: 1,
  PERSONAL_PRIVATE: 2,
  CONFIDENTIAL_NDA: 3,
  SECRET_NO_MEMORY: 4,
});

export const SYNC_POLICIES = Object.freeze([
  'cloud_mirror',
  'cloud_encrypted_blob',
  'mac_only',
]);

export const LIFE_GRAPH_ENTITY_KINDS = Object.freeze([
  'person',
  'project',
  'goal',
  'preference',
  'habit',
  'place',
  'organization',
  'artifact',
  'event',
  'commitment',
  'account_ref',
  'world',
  'experience',
  'observation',
  'opinion',
  'foresight',
  'procedural',
  'artifact_trail',
]);

export const LIFE_GRAPH_SENSITIVITIES = Object.freeze([
  'public_to_bots',
  'scoped_domain',
  'user_private',
  'redline',
]);

export const LIFE_GRAPH_STATUSES = Object.freeze([
  'proposed',
  'inferred',
  'confirmed',
  'disputed',
  'retracted',
]);

export const SECRET_INJECTION_MODES = Object.freeze([
  'http_header',
  'env_var',
  'browser_vault_fill',
  'mcp_param',
]);

export const MAX_ACTIVE_VECTORS = 50_000;
export const COLD_ARCHIVE_INDEX_MAX_BYTES = 50 * 1024;
export const MAX_PARALLEL_WORKERS_HARD_CAP = 6;
export const OPENAI_272K_PRICE_CLIFF_TOKENS = 272_000;

export const FORBIDDEN_FS_ROOTS = Object.freeze([
  '/',
  '/System',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/private/etc',
  '/var/root',
]);

export const DEFAULT_DENIED_PATHS = Object.freeze([
  '~/.ssh',
  '~/.aws',
  '~/.gnupg',
  '~/Library/Keychains',
  '~/.dsh/credentials',
  '~/.dsh/.credentials.yaml',
  '~/.dsh/mcp-router.json',
  '~/.dsh/proactive-bots',
  '~/.dsh/dots-bridge-auth.json',
  '~/.codex',
  '~/.config/credentials',
  '~/.local/share/keyrings',
  '~/Library/Application Support/Google/Chrome',
  '~/Library/Application Support/Chromium',
  '~/Library/Application Support/Firefox/Profiles',
  '~/Library/Safari',
  '~/.config/gh',
]);

export const DEFAULT_DENIED_BUNDLE_IDS = Object.freeze([
  'com.apple.keychainaccess',
  'com.1password.1password',
  'com.agilebits.onepassword7',
  'com.bitwarden.desktop',
  'com.apple.systempreferences',
  'com.apple.SystemSettings',
]);

export const DEFAULT_MODEL_ROUTING_POLICY = Object.freeze({
  pinnedRoute: null,
  tier: 'auto',
  billingPolicy: 'subscription_first',
  cashGuard: Object.freeze({
    softCapDailyUsd: 1.0,
    hardCapDailyUsd: 5.0,
    perTurnConfirmUsd: 0.5,
    allowPremiumCashAuto: false,
    blockOver272kCashCliff: true,
  }),
  quotaGuard: Object.freeze({
    minRemainingPercent: 15,
    criticalRemainingPercent: 5,
    antigravity3pFloorPercent: 20,
    preferHigherHeadroomTiebreak: true,
  }),
  failoverLadder: Object.freeze([
    'same_tier_subscription',
    'adjacent_subscription',
    'free_local',
    'pause_and_ask',
  ]),
  // Optional explicit role pins. Left unset so the router picks from the
  // user's configured routes and quotas instead of a maintainer's accounts.
  primary: null,
  triage: null,
  verifier: null,
  swarmWorkers: Object.freeze([]),
  maxParallelWorkers: 3,
  allowFactoryHandoff: false,
});

export const DEFAULT_INITIATIVE_POLICY = Object.freeze({
  enabled: true,
  quietHours: Object.freeze({
    enabled: true,
    timezone: 'UTC',
    startLocal: '23:00',
    endLocal: '08:00',
    allowUrgentBreakthrough: false,
  }),
  attentionBudget: Object.freeze({
    maxActivePingsPerHour: 1,
    maxActivePingsPerDay: 4,
    minCooldownBetweenPingsMs: 1_800_000,
    digestCadenceCron: '0 9,19 * * *',
  }),
  thresholds: Object.freeze({
    ambientMinScore: 0.22,
    digestMinScore: 0.45,
    activePingMinScore: 0.70,
    urgentMinScore: 0.88,
    urgentMinUrgency: 0.85,
    urgentMinConfidence: 0.80,
  }),
  weights: Object.freeze({
    urgency: 0.40,
    importance: 0.35,
    novelty: 0.25,
  }),
  coiLambda: 0.35,
  deduplication: Object.freeze({
    exactKeyWindowMs: 21_600_000, // 6h
    dismissedTopicCooldownMs: 86_400_000, // 24h
  }),
  engagementState: Object.freeze({
    multiplier: 1.0,
    fastEma: 1.0,
    slowEma: 1.0,
    actedCount: 0,
    dismissedCount: 0,
    snoozedCount: 0,
    lastInteractionAt: null,
  }),
});

export const DEFAULT_GOVERNANCE = Object.freeze({
  defaultMode: 'ask_first',
  riskOverrides: Object.freeze({
    L0: 'autonomous',
    L1: 'autonomous',
    L2: 'ask_first',
    L3: 'ask_first',
    L4: 'ask_first',
  }),
  escalateOnUntrustedTaint: true,
  budgets: Object.freeze({
    maxUsdPerRun: 0.75,
    maxUsdPerDay: 4.0,
    maxTokensPerRun: 180_000,
    maxStepsPerRun: 25,
    maxWallClockMs: 180_000,
  }),
});

export const DEFAULT_FLEET_SETTINGS = Object.freeze({
  schemaVersion: 1,
  globalPaused: false,
  defaultTimezone: 'UTC',
  billingPolicy: 'subscription_first',
  globalSoftCapDailyUsd: 1.0,
  globalMaxUsdPerDay: 5.0,
  globalMaxUsdPerMonth: 150.0,
  perTurnConfirmUsd: 0.5,
  globalMaxPingsPerHour: 3,
  globalMaxPingsPerDay: 12,
  globalMinPingSpacingMs: 600_000,
  quietHoursEnabled: true,
  quietHoursStart: '23:00',
  quietHoursEnd: '08:00',
  allowUrgentBreakthrough: false,
  dreamerCron: '15 3 * * *',
  defaultTtsEngineId: 'browser-webspeech',
  defaultTtsVoice: '',
  defaultFastBrain: '',
  defaultDeepBrain: '',
  autoDeepDefault: true,
  onboardingCompleted: false,
  primaryBotId: null,
  dotsEnabled: true,
  chatFontSize: 'auto',
  responseBrevity: 'concise',
  responseTone: 'warm',
  uiTheme: 'abyssal_whale',
  dailySpendLedger: Object.freeze({}),
  dailyBotSpendLedger: Object.freeze({}),
  monthlySpendLedger: Object.freeze({}),
  integrations: Object.freeze({}),
  revision: 0,
  updatedAt: null,
});

export const DEFAULT_GLOBAL_SETTINGS = DEFAULT_FLEET_SETTINGS;
