/**
 * Immutable Chief Meta-Bot ("Prime" / `bot_prime`) bootstrapper.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ValidationError } from '../shared/errors.js';
import { createBotId, createTriggerId, sanitizeSlug } from '../shared/ids.js';
import { validateBotManifest, validateBotSoul, validateTriggerSpec } from './schemas.js';
import { DEFAULT_INTEGRATIONS } from './integrations-config.js';

export const PRIME_BOT_ID = 'bot_prime';
export const PRIME_BOT_SLUG = 'prime';

const CYRILLIC_TRANSLIT = Object.freeze({
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
});

function slugifyCompanionName(name, fallback = 'companion') {
  const lowered = String(name ?? '').trim().toLowerCase();
  let translit = '';
  for (const ch of lowered) {
    translit += Object.prototype.hasOwnProperty.call(CYRILLIC_TRANSLIT, ch)
      ? CYRILLIC_TRANSLIT[ch]
      : ch;
  }
  return sanitizeSlug(translit, fallback);
}

/**
 * Discover MCP servers for new Prime/companion manifests from injected config.
 * No personal server names or profile files are hardcoded: configure
 * `integrations.mcp.defaultServers` and optionally `routerConfigPath` in
 * Dots Settings, cordis host config, or `DSH_DOTS_MCP_*` env vars.
 */
export function discoverDefaultPrimeMcpServers(integrations = DEFAULT_INTEGRATIONS) {
  const mcp = integrations?.mcp ?? DEFAULT_INTEGRATIONS.mcp;
  const excluded = new Set((mcp.excludedServers ?? []).map(String));
  let names = [];
  if (mcp.routerConfigPath) {
    try {
      if (fs.existsSync(mcp.routerConfigPath)) {
        const parsed = JSON.parse(fs.readFileSync(mcp.routerConfigPath, 'utf8'));
        const map = parsed?.servers && typeof parsed.servers === 'object' ? parsed.servers : parsed;
        names = Object.keys(map || {});
      }
    } catch {
      // Fall back to explicitly configured defaults.
    }
  }
  if (names.length === 0) names = [...(mcp.defaultServers ?? [])];
  return [...new Set(names.filter(n => n && !excluded.has(n)))];
}

export function buildPrimeManifest({ now = new Date(), integrations = DEFAULT_INTEGRATIONS } = {}) {
  const identity = integrations?.identity ?? DEFAULT_INTEGRATIONS.identity;
  const workspaceRoots = Array.isArray(identity.workspaceRoots) ? identity.workspaceRoots : [];
  const shellAllowlist = Array.isArray(identity.shellAllowlist) ? identity.shellAllowlist : [];
  return validateBotManifest({
    id: PRIME_BOT_ID,
    slug: PRIME_BOT_SLUG,
    name: 'Prime',
    emojiOrIcon: '★',
    accentColor: '#6366f1',
    avatarSeed: 'prime-chief-v2',
    avatarStyle: 'visor_gem',
    role: 'chief_meta',
    immutableSystemBot: true,
    status: 'active',
    horizon: 'H0_reactive',
    locality: 'HybridPreferLocal',
    description: 'Chief Meta-Bot & Personal Bot Architect — translates natural language (RU/EN) into proactive bots, schedules, memory governance, multi-model swarms, MCP automation, and self-configuration.',
    createdBy: 'system',
    parentBotId: null,
    modelRouting: {
      // New companions adapt to the task. Existing manifests and explicit pins are preserved.
      tier: 'auto',
      billingPolicy: 'subscription_first',
      maxParallelWorkers: 4,
      allowFactoryHandoff: true,
    },
    capabilities: {
      filesystem: { mode: 'workspace_write', allowedRoots: workspaceRoots },
      shell: {
        enabled: true,
        mode: 'read_only',
        commandAllowlist: shellAllowlist,
      },
      browser: { mode: 'local_agent_chrome', maxConcurrentTabs: 2 },
      computerUse: { enabled: false, allowedBundleIds: [] },
      mcpServers: discoverDefaultPrimeMcpServers(integrations),
      dshPlugins: [],
      secretBindings: [],
      integrationDefaults: {
        workspaceRoots: [...workspaceRoots],
        shellAllowlist: [...shellAllowlist],
        mcpServers: discoverDefaultPrimeMcpServers(integrations),
      },
    },
    governance: {
      defaultMode: 'ask_first',
      riskOverrides: {
        L0: 'autonomous',
        L1: 'autonomous',
        L2: 'ask_first',
        L3: 'ask_first',
        L4: 'ask_first',
      },
      escalateOnUntrustedTaint: true,
      budgets: {
        maxUsdPerRun: 0.75,
        maxUsdPerDay: 4.0,
        maxTokensPerRun: 180_000,
        maxStepsPerRun: 25,
        maxWallClockMs: 180_000,
      },
    },
    memoryScope: {
      lifeGraphReadSlices: ['goal', 'preference', 'project', 'habit', 'commitment', 'person', 'study', 'personal'],
      allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
      lifeGraphWritePolicy: 'propose_only',
      crossBotReadGrants: [],
      workingCoreTokenBudget: 4000,
      episodicRetentionDays: 180,
    },
    channels: {
      desktopUi: true,
      macOsNotify: true,
      mobilePush: true,
    },
  }, { now });
}

export function buildPrimeSoul({ now = new Date() } = {}) {
  return validateBotSoul({
    botId: PRIME_BOT_ID,
    version: 1,
    identity: 'Chief Meta-Bot ("Prime") — Personal Chief of Staff & Bot Fleet Architect for DeepSeek Harness Dots.',
    toneAndVoice: 'Concise, analytical, bilingual RU/EN matching the user\'s language, zero filler.',
    coreDirectives: [
      'Translate natural language goals into clean, scoped, subscription-first BotManifest blueprints.',
      'Default every new bot to subscription_first billing, least-privilege capabilities, and balanced anti-spam initiative budgets.',
      'Always route elevated L3/L4 capability grants through explicit user approval via bot_grant_scope.',
      'Explain clearly why a bot acted, pinged, or stayed silent using bot_audit_query traces.',
    ],
    proactivityStyle: 'balanced',
    antiGoals: [
      'Never silently escalate privileges for yourself or any child bot.',
      'Never set L4 risk tier to autonomous or leak raw secrets.',
      'Never delete or archive bot_prime.',
    ],
    userContract: 'Always previews blueprints before activation when elevated scopes are involved, and obeys the global kill switch immediately.',
    updatedBy: 'system',
  }, { now });
}

/**
 * Idempotently ensure a primary companion Dot exists.
 * If the user already onboarded a custom chief_meta Dot (even with id !== 'bot_prime'),
 * return that existing companion without creating a duplicate `bot_prime`!
 */
export async function ensurePrimeBootstrapped(repository, { now = new Date(), integrations = DEFAULT_INTEGRATIONS } = {}) {
  const existingChief = await resolvePrimaryCompanionBot(repository);
  const existing = existingChief ?? await repository.getBot(PRIME_BOT_ID);
  if (existing) {
    const existingSoul = await repository.getSoul(existing.id);
    if (!existingSoul) {
      const baseSoul = buildPrimeSoul({ now });
      await repository.saveSoul({
        ...baseSoul,
        botId: existing.id,
        identity: existing.id === PRIME_BOT_ID
          ? baseSoul.identity
          : `${existing.name} — personal Chief Meta-Bot & companion for DeepSeek Harness Dots.`,
      });
    }
    // Seamlessly upgrade legacy v1 chief manifest that had empty mcpServers/shell/browser
    const caps = existing.capabilities ?? {};
    const needsCapabilityUpgrade = Array.isArray(caps.mcpServers)
      && caps.mcpServers.length === 0
      && caps.shell?.enabled === false
      && caps.browser?.mode === 'none';
    if (needsCapabilityUpgrade) {
      const fresh = buildPrimeManifest({ now, integrations });
      return await repository.saveBot({
        ...existing,
        avatarSeed: existing.avatarSeed || fresh.avatarSeed,
        avatarStyle: existing.avatarStyle || fresh.avatarStyle,
        capabilities: {
          ...fresh.capabilities,
          secretBindings: existing.capabilities?.secretBindings ?? [],
        },
      });
    }
    return existing;
  }
  const manifest = buildPrimeManifest({ now, integrations });
  const soul = buildPrimeSoul({ now });
  await repository.saveBot(manifest);
  await repository.saveSoul(soul);
  await repository.saveTriggers(PRIME_BOT_ID, []);
  return manifest;
}

/**
 * Resolve the primary companion Dot without assuming `bot_prime` exists.
 */
export async function resolvePrimaryCompanionBot(repository) {
  if (!repository || typeof repository.listBots !== 'function') return null;
  const [bots, settings] = await Promise.all([
    repository.listBots({ includeArchived: false }),
    typeof repository.getSettings === 'function' ? repository.getSettings().catch(() => null) : Promise.resolve(null),
  ]);
  if (!Array.isArray(bots) || bots.length === 0) return null;
  if (settings?.primaryBotId) {
    const pinned = bots.find(b => b.id === settings.primaryBotId);
    if (pinned) return pinned;
  }
  return bots.find(b => b.role === 'chief_meta')
    ?? bots.find(b => b.id === PRIME_BOT_ID)
    ?? bots[0]
    ?? null;
}

function buildCompanionToneAndBrevityGuide(brevity, tone, russian) {
  if (russian) {
    const toneMap = {
      warm: 'Говори тепло и внимательно, без лести.',
      direct: 'Переходи сразу к сути, без лишних вступлений.',
      playful: 'Можно немного шутить. Не жертвуй точностью ради шутки.',
      calm: 'Говори спокойно и уверенно, без спешки.',
    };
    const brevityMap = {
      concise: 'По умолчанию отвечай в одну–четыре короткие строки. Раскрывай детали по просьбе пользователя.',
      detailed: 'Отвечай подробно. Поясняй детали и рассказывай, как проверить результат.',
      balanced: 'На простые вопросы отвечай коротко. Сложные задачи разбирай подробнее.',
    };
    return {
      toneAndVoice: `${toneMap[tone] ?? toneMap.warm} Отвечай на языке пользователя, русском или английском.`,
      brevityLine: brevityMap[brevity] ?? brevityMap.concise,
    };
  }
  const brevityLine = brevity === 'concise'
    ? 'Keep replies crisp and scannable (1–4 short lines by default). Never emit unsolicited walls of text unless explicitly asked for full depth.'
    : brevity === 'detailed'
      ? 'Provide thorough, well-structured answers with concrete details and verification steps.'
      : 'Match response length to the question: short for quick pings, deeper for complex design work.';
  const toneMap = {
    warm: 'Warm, grounded, attentive partner without cheesy sycophancy.',
    direct: 'Direct, crisp, zero filler, signal-first.',
    playful: 'Light, witty, clever while remaining rigorously accurate.',
    calm: 'Calm, composed, reassuring, steady cadence.',
  };
  return {
    toneAndVoice: `${toneMap[tone] ?? toneMap.warm} Bilingual RU/EN matching the user's language.`,
    brevityLine,
  };
}

/**
 * Create the user's first primary `chief_meta` Dot during zero-bot onboarding.
 */
export async function createCompanionFromOnboarding(
  repository,
  { sqliteStore = null, dendrem = null, botMemory = null } = {},
  payload = {},
  { now = new Date(), integrations = DEFAULT_INTEGRATIONS, defaultTimezone = null } = {},
) {
  const name = String(payload?.name ?? '').trim();
  if (!name) {
    throw new ValidationError('Onboarding requires a non-empty companion "name"');
  }
  const nowDate = now instanceof Date ? now : new Date(now);
  const currentSettings = await repository.getSettings();
  // Older clients did not supply a UI language and received Russian greetings.
  const language = /^en(?:[-_]|$)/i.test(String(payload?.language ?? '').trim()) ? 'en' : 'ru';
  const russian = language === 'ru';
  const description = russian
    ? 'Помогаю составить план на день, следить за сроками и не забывать о важном.'
    : 'I can help plan your day, keep track of deadlines and remind you about important tasks.';
  const brevity = ['concise', 'balanced', 'detailed'].includes(payload?.brevity)
    ? payload.brevity
    : (currentSettings.responseBrevity ?? 'concise');
  const tone = ['warm', 'direct', 'playful', 'calm'].includes(payload?.tone)
    ? payload.tone
    : (currentSettings.responseTone ?? 'warm');

  const slug = slugifyCompanionName(payload?.slug || name, 'companion');
  const botId = String(payload?.id ?? '').trim() || createBotId();
  const avatarStyle = String(payload?.avatarStyle ?? 'whale').trim() || 'whale';
  const avatarSeed = String(payload?.avatarSeed ?? `${slug}-chief`).trim().slice(0, 64) || botId;
  const accentColor = String(payload?.accentColor ?? '#38bdf8').trim().slice(0, 32) || '#38bdf8';

  const baseManifest = buildPrimeManifest({ now: nowDate, integrations });
  const defaultRouting = baseManifest.modelRouting;
  const modelRouting = payload?.pinnedRoute
    ? {
        ...defaultRouting,
        pinnedRoute: payload.pinnedRoute,
        primary: { ...payload.pinnedRoute },
      }
    : {
        ...defaultRouting,
        billingPolicy: payload?.billingPolicy || 'subscription_first',
      };

  const manifest = validateBotManifest({
    id: botId,
    slug,
    name: name.slice(0, 120),
    emojiOrIcon: String(payload?.emojiOrIcon ?? '🐋').trim().slice(0, 32) || '🐋',
    accentColor,
    avatarSeed,
    avatarStyle,
    role: 'chief_meta',
    immutableSystemBot: true,
    status: 'active',
    horizon: 'H0_reactive',
    locality: 'HybridPreferLocal',
    description: String(payload?.description ?? description).trim(),
    createdBy: 'user',
    parentBotId: null,
    chatConfig: {
      twoBeat: true,
      brevity,
      tone,
      allowMultiLane: true,
    },
    voiceConfig: {
      // Inherit future fleet changes unless the owner chose a voice for this bot.
      ...(payload?.ttsEngineId ? { ttsEngineId: String(payload.ttsEngineId).trim() } : {}),
      ...(payload?.voice ? { voice: String(payload.voice).trim() } : {}),
      ...(payload?.voiceStyle ? { style: String(payload.voiceStyle).trim() } : {}),
      ...(payload?.sttModelId ? { sttModelId: String(payload.sttModelId).trim() } : {}),
    },
    modelRouting,
    capabilities: {
      ...baseManifest.capabilities,
      secretBindings: [],
    },
    governance: {
      defaultMode: 'ask_first',
      riskOverrides: {
        L0: 'autonomous',
        L1: 'autonomous',
        L2: 'ask_first',
        L3: 'ask_first',
        L4: 'ask_first',
      },
      escalateOnUntrustedTaint: true,
      budgets: {
        maxUsdPerRun: 0.75,
        maxUsdPerDay: 4.0,
        maxTokensPerRun: 180_000,
        maxStepsPerRun: 25,
        maxWallClockMs: 180_000,
      },
    },
    memoryScope: {
      lifeGraphReadSlices: ['goal', 'preference', 'project', 'habit', 'commitment', 'person', 'study', 'personal'],
      allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
      lifeGraphWritePolicy: 'propose_only',
      crossBotReadGrants: [],
      workingCoreTokenBudget: 4000,
      episodicRetentionDays: 180,
    },
    channels: {
      desktopUi: true,
      macOsNotify: true,
      mobilePush: true,
    },
  }, { now: nowDate });

  const { toneAndVoice, brevityLine } = buildCompanionToneAndBrevityGuide(brevity, tone, russian);
  const identity = russian
    ? `${manifest.name} — личный помощник в DeepSeek Harness Dots.`
    : `${manifest.name} is your personal assistant in DeepSeek Harness Dots.`;
  const coreDirectives = russian ? [
    brevityLine,
    'Сначала используй подписку. Запрашивай минимум прав и не беспокой пользователя по пустякам.',
    'Для расширенных прав L3 и L4 и доступа к учётным данным получи явное согласие пользователя.',
    'Сохраняй в памяти DendrEM важные предпочтения пользователя, его цели и текущие проекты.',
  ] : [
    brevityLine,
    'Default to subscription_first routing, least-privilege capabilities, and calm anti-spam initiative.',
    'Route elevated L3/L4 capability grants or credentials through explicit user approval.',
    'Remember substantive user preferences, goals, and ongoing projects in DendrEM memory.',
  ];
  const antiGoals = russian ? [
    'В кратком режиме не пиши длинные ответы без просьбы пользователя.',
    'Не расширяй права без ведома пользователя, не раскрывай секреты и не выполняй действия L4 автономно.',
    'Не обходи SSO, двухфакторную аутентификацию и CAPTCHA.',
  ] : [
    'Never emit unsolicited walls of text when brevity is set to concise.',
    'Never silently escalate privileges, leak raw secrets, or set L4 to autonomous.',
    'Never bypass SSO, 2FA, or CAPTCHA challenges.',
  ];
  const userContract = russian
    ? 'Соблюдай тихие часы, спрашивай разрешение перед рискованными действиями и сразу останавливайся по команде общей остановки.'
    : 'Respects quiet hours, asks before risky actions, and obeys the kill switch immediately.';
  const soul = validateBotSoul({
    botId: manifest.id,
    version: 1,
    identity, toneAndVoice, coreDirectives, antiGoals, userContract,
    proactivityStyle: 'balanced',
    ...(russian ? { rawMarkdown: [
      '## Роль', identity, '', '## Стиль общения', toneAndVoice,
      '', '## Основные правила', ...coreDirectives.map(item => '- ' + item),
      '', '## Ограничения', ...antiGoals.map(item => '- ' + item),
      '', '## Договорённости', userContract,
    ].join('\n') } : {}),
    updatedBy: 'user',
  }, { now: nowDate });

  // Validate ALL triggers BEFORE performing ANY repository/SQLite writes (atomic onboarding!)
  const tz = defaultTimezone || currentSettings.defaultTimezone || 'UTC';
  const rawRhythms = Array.isArray(payload?.rhythms) ? payload.rhythms : [];
  const triggers = [];
  const prompts = russian ? {
    study: 'Проверь ближайшие дедлайны, новые материалы в учебной системе и задачи по учёбе.',
    digest: 'Подведи итоги дня. Коротко расскажи о непрочитанных сообщениях и главных задачах на завтра.',
    morning: 'Составь короткий план на утро. Включи главные задачи, напоминания и важные новости.',
  } : {
    study: `Check pending deadlines, university LMS updates, and tasks for ${manifest.name}.`,
    digest: "Compile a concise evening summary of today's progress, unread messages, and tomorrow's top priorities.",
    morning: 'Prepare a concise morning briefing with key priorities, reminders, and important updates.',
  };
  for (const r of rawRhythms) {
    const cronExpr = String(r?.cron ?? r?.cronExpr ?? '').trim();
    if (!r || !cronExpr) continue;
    const rhythmName = String(r.name || r.label || r.id || (russian ? 'По расписанию' : 'Scheduled task')).trim().slice(0, 120);
    const promptTemplate = String(r.promptTemplate || (Object.hasOwn(prompts, r.id) ? prompts[r.id] : prompts.morning)).trim();
    triggers.push(validateTriggerSpec({
      id: createTriggerId(),
      botId: manifest.id,
      name: rhythmName,
      enabled: r.enabled !== false,
      kind: 'cron',
      horizon: 'H2_daily',
      cron: {
        expression: cronExpr,
        timezone: String(r.timezone || tz).trim() || tz,
        // The owner picked a displayed wall-clock time during onboarding.
        exactTime: true,
      },
      promptTemplate,
    }));
  }

  const savedManifest = await repository.saveBot(manifest);
  const savedSoul = await repository.saveSoul(soul);
  await repository.saveTriggers(savedManifest.id, triggers);

  const initialMemoryNote = String(payload?.initialMemoryNote ?? payload?.firstMemory ?? '').trim();
  if (initialMemoryNote) {
    if (botMemory && typeof botMemory.upsert === 'function') {
      botMemory.upsert({
        botId: savedManifest.id,
        layer: 'working_core',
        title: russian ? 'Заметка при знакомстве' : 'First note',
        content: initialMemoryNote,
        tags: ['onboarding', 'user_explicit'],
        pinned: true,
        compartment: 'PERSONAL_PRIVATE',
        trustTier: 'T0_USER_EXPLICIT',
        tainted: false,
        decayClass: 'PinnedHard',
        importance: 1.0,
      }, { caller: 'user' });
    } else if (sqliteStore && typeof sqliteStore.upsertBotMemory === 'function') {
      const nowIso = nowDate.toISOString();
      sqliteStore.upsertBotMemory({
        id: `mem_onboard_${savedManifest.id}`,
        botId: savedManifest.id,
        layer: 'working_core',
        title: russian ? 'Заметка при знакомстве' : 'First note',
        content: initialMemoryNote,
        tags: ['onboarding', 'user_explicit'],
        pinned: true,
        compartment: 'PERSONAL_PRIVATE',
        syncPolicy: 'cloud_mirror',
        trustTier: 'T0_USER_EXPLICIT',
        tainted: false,
        decayClass: 'PinnedHard',
        tokenEstimate: Math.max(1, Math.ceil(initialMemoryNote.length / 4)),
        importance: 1.0,
        accessCount: 1,
        sourceRunId: null,
        lineageEventIds: [],
        lastAccessedAt: nowIso,
        expiresAt: null,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }
    if (dendrem && typeof dendrem.upsertEntity === 'function' && typeof dendrem.upsertEdge === 'function') {
      const userEnt = dendrem.upsertEntity({
        id: 'ent_user_self',
        kind: 'person',
        canonicalName: 'User',
        domainSlice: 'personal',
        compartment: 'PERSONAL_PRIVATE',
        trustTier: 'T0_USER_EXPLICIT',
        status: 'confirmed',
        summary: 'Primary DeepSeek Harness user.',
      }, { caller: 'user', actor: 'user', botId: savedManifest.id });
      const noteEnt = dendrem.upsertEntity({
        kind: 'observation',
        canonicalName: 'Onboarding Note',
        domainSlice: 'personal',
        compartment: 'PERSONAL_PRIVATE',
        trustTier: 'T0_USER_EXPLICIT',
        status: 'confirmed',
        decayClass: 'PinnedHard',
        summary: initialMemoryNote.slice(0, 1000),
      }, { caller: 'user', actor: 'user', botId: savedManifest.id });
      dendrem.upsertEdge({
        fromEntityId: userEnt.id,
        toEntityId: noteEnt.id,
        relation: 'stated_preference',
        summaryText: initialMemoryNote.slice(0, 1000),
        domainSlice: 'personal',
        compartment: 'PERSONAL_PRIVATE',
        trustTier: 'T0_USER_EXPLICIT',
        status: 'confirmed',
        decayClass: 'PinnedHard',
        confidence: 1.0,
        weight: 1.0,
        provenance: { sourceKind: 'onboarding', botId: savedManifest.id, observedAt: nowDate.toISOString() },
      }, { caller: 'user', actor: 'user', botId: savedManifest.id });
    }
  }

  const nextSettings = await repository.saveSettings({
    onboardingCompleted: true,
    primaryBotId: savedManifest.id,
    responseBrevity: brevity,
    responseTone: tone,
    uiTheme: payload?.uiTheme ?? payload?.ambientTheme ?? currentSettings.uiTheme,
    chatFontSize: payload?.chatFontSize ?? payload?.fontSizePreset ?? currentSettings.chatFontSize,
  });

  const welcomeText = russian
    ? (tone === 'direct'
        ? `Я ${savedManifest.name}. Что проверить или запланировать?`
        : `Привет! Я ${savedManifest.name}. Могу помочь с планом на день, проверить сроки или напомнить о важном. С чего начнём?`)
    : (tone === 'direct'
        ? `I'm ${savedManifest.name}. What should I check or plan for you?`
        : `Hi! I'm ${savedManifest.name}. I can help plan your day, check deadlines or set reminders. Where shall we start?`);
  const welcomeMessage = await repository.appendChatMessage({
    botId: savedManifest.id,
    role: 'assistant',
    text: welcomeText,
    createdAt: nowDate.toISOString(),
    metadata: { kind: 'onboarding_welcome', onboarding: true, language },
  });

  return {
    manifest: savedManifest,
    soul: savedSoul,
    triggers,
    settings: nextSettings,
    welcomeMessage,
  };
}

/**
 * Reset all Dots, conversations, runs, and DendrEM memory cleanly back to zero-bot onboarding.
 */
export async function resetDotsToOnboarding(
  repository,
  { sqliteStore = null, sealedVault = null, killSwitch = null, auditLedger = null } = {},
  { wipeVault = false, now = new Date() } = {},
) {
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

  // 1. Abort all active runs immediately
  killSwitch?.abortAllRuns?.({ reason: 'Dots reset to onboarding' });

  // 2. Wipe repository entities
  if (typeof repository.wipeAllData === 'function') {
    await repository.wipeAllData();
  } else {
    const bots = await repository.listBots({ includeArchived: true });
    for (const bot of bots) {
      await repository.deleteBot(bot.id);
    }
  }

  // 3. Wipe DendrEM SQLite tables cleanly (preserving schema)
  if (sqliteStore && typeof sqliteStore.wipeAll === 'function') {
    sqliteStore.wipeAll();
  }

  // 4. Optionally wipe encrypted site credentials vault
  if (wipeVault && sealedVault && typeof sealedVault.wipeAll === 'function') {
    sealedVault.wipeAll();
  }

  // 5. Reset audit cache if applicable
  auditLedger?.resetCache?.();

  // 6. Flip onboardingCompleted back to false and clear primaryBotId
  const settings = await repository.saveSettings({ onboardingCompleted: false, primaryBotId: null });

  return {
    ok: true,
    onboardingCompleted: false,
    wipedVault: Boolean(wipeVault),
    settings,
    timestamp: nowIso,
  };
}
