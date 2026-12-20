/**
 * Multi-Domain Model Capability & Benchmark Engine for Agent Factory V2.
 *
 * Provides transparent, quality-first scoring across:
 *  - Bilingual (RU + EN) task domain classification (coding, research, analysis, writing, hybrid)
 *  - Canonical model family detection for true cross-family blind critic diversity
 *  - Curated & inferred 6-dimension capability profiles (coding, research, reasoning, review, writing, speed)
 *  - Role-weighted, domain-aware, quota-conscious candidate scoring with human-readable rationales
 */

import { QUALITY_PRESETS } from '../domain/schemas.js';

export const TASK_DOMAINS = Object.freeze(['coding', 'research', 'analysis', 'writing', 'hybrid']);

export const BENCHMARK_DIMENSIONS = Object.freeze([
  'coding',
  'research',
  'reasoning',
  'review',
  'writing',
  'speed',
]);

const DIMENSION_LABELS = Object.freeze({
  coding: 'Coding',
  research: 'Research',
  reasoning: 'Reasoning',
  review: 'Review',
  writing: 'Writing',
  speed: 'Speed',
});

const DOMAIN_LABELS = Object.freeze({
  coding: 'Software Engineering',
  research: 'Deep Research & Verification',
  analysis: 'Analytics & Investigation',
  writing: 'Editorial & Documentation',
  hybrid: 'Hybrid Engineering & Research',
});

const DOMAIN_BASE_WEIGHTS = Object.freeze({
  coding: { coding: 0.36, reasoning: 0.24, review: 0.20, research: 0.08, writing: 0.06, speed: 0.06 },
  research: { research: 0.34, reasoning: 0.24, review: 0.18, writing: 0.14, coding: 0.04, speed: 0.06 },
  analysis: { reasoning: 0.30, research: 0.26, review: 0.20, writing: 0.12, coding: 0.06, speed: 0.06 },
  writing: { writing: 0.36, research: 0.22, reasoning: 0.18, review: 0.16, coding: 0.02, speed: 0.06 },
  hybrid: { coding: 0.24, research: 0.22, reasoning: 0.22, review: 0.16, writing: 0.10, speed: 0.06 },
});

const DOMAIN_PRIMARY_DIM = Object.freeze({
  coding: 'coding',
  research: 'research',
  analysis: 'reasoning',
  writing: 'writing',
  hybrid: 'reasoning',
});

/** Bilingual (EN + RU) keyword patterns for task domain detection. */
const DOMAIN_PATTERNS = Object.freeze({
  coding: [
    /\b(code|coding|codebase|api|service|repo|repository|refactor|refactoring|bug|bugfix|hotfix|plugin|skill|cli|sdk|frontend|backend|fullstack|endpoint|schema|migration|database|sql|git|worktree|typescript|javascript|python|rust|golang|react|vue|node\.?js|unit\s*tests?|e2e|tests?|ci\/cd|docker|kubernetes|implement|implementation|component|module|debug|debugging|patch|pull\s*request|commit|compile|lint|linter|package|runtime|server|client)\b/gi,
    /(?:^|[^а-яёa-z])(код\w*|кодинг\w*|разработ\w*|рефактор\w*|баг\w*|фикс\w*|исправ\w*|плагин\w*|скилл\w*|сервис\w*|репозитор\w*|тест(?:ы|ов|ам|ами|ах|ир\w*)|компонент\w*|модул\w*|бэкенд\w*|фронтенд\w*|эндпоинт\w*|скрипт\w*|миграц\w*|депло\w*|реализ\w*|интегр\w*|библиотек\w*|утилит\w*|приложен\w*|архитектур\w*)/gi,
  ],
  research: [
    /\b(research|fact[\s-]?check\w*|investigat\w*|survey|literature|papers?|telegram|channel|channels|scrape|crawl|dataset|data[\s-]?mining|market|competitors?|landscape|sources?|citations?|verify|verification|study|explore|discover\w*|benchmarks?|methodology|comparison|compare|comparing|evidence|web\s*search|news|trends?|osint|fact[\s-]?finding|due\s*diligence)\b/gi,
    /(?:^|[^а-яёa-z])(исследован\w*|факт[\s-]?чек\w*|провер\w*\s+факт\w*|телеграм\w*|тг[\s-]?канал\w*|канал\w*|источник\w*|ссылк\w*|обзор\w*|рынк\w*|рынок|конкурент\w*|сравн\w*|бенчмарк\w*|методолог\w*|изуч\w*|выясн\w*|разведк\w*|сбор\w*\s+данн\w*|поиск\w*|тренд\w*|публикац\w*|доказатель\w*)/gi,
  ],
  analysis: [
    /\b(analy[sz]e|analysis|analytics|metrics?|statistics?|statistical|data\s*analysis|patterns?|style\s*analysis|scoring|rubric|diagnostics?|telemetry|profiling|forecast\w*|correlation|regression|clustering|audit|root\s*cause|postmortem|financial|portfolio|evaluat\w*|assess\w*|quant\w*|breakdown|insights?)\b/gi,
    /(?:^|[^а-яёa-z])(анализ\w*|аналитик\w*|проанализир\w*|метрик\w*|статистик\w*|паттерн\w*|стил\w*|скоринг\w*|оцен\w*|диагностик\w*|профилир\w*|прогноз\w*|корреляц\w*|кластер\w*|аудит\w*|разбор\w*|гипотез\w*|вывод\w*|таблиц\w*|данны[хме])/gi,
  ],
  writing: [
    /\b(write|writing|docs|documentation|readme|copywriting|editorial|articles?|blog|posts?|essay|spec|specification|rfc|prd|proposal|report|whitepaper|guide|manual|tutorial|pitch|deck|summary|summari[sz]e|narrative|translate|translation|rewrite|draft|book|content\s*plan|press\s*release|tone\s*of\s*voice)\b/gi,
    /(?:^|[^а-яёa-z])(напис\w*|текст\w*|стать[яюейи]|пост(?:ы|ов|ам|ами|ах)?|документац\w*|спецификац\w*|отч[её]т\w*|эссе|редактур\w*|копирайт\w*|гайд\w*|руководств\w*|презентац\w*|резюме|саммари|драфт\w*|черновик\w*|рерайт\w*|перевод\w*|методичк\w*|контент\w*|книг\w*|письм\w*)/gi,
  ],
});

const VALID_TIERS = new Set(['flagship', 'strong', 'standard', 'fast']);

/** Ordered curated capability profiles covering DSH & mainstream frontier models. */
const CURATED_PROFILES = Object.freeze([
  {
    match: /gemini[-_.]?pro[-_.]?orchestrator[-_.]?neon/i,
    profile: { coding: 93, research: 96, reasoning: 98, review: 95, writing: 94, speed: 74, tier: 'flagship' },
  },
  {
    match: /gemini[-_.]?pro[-_.]?orchestrator[-_.]?argon/i,
    profile: { coding: 87, research: 90, reasoning: 91, review: 88, writing: 88, speed: 84, tier: 'strong' },
  },
  {
    match: /gemini[-_.]?pro[-_.]?orchestrator(?:[-_.]?carbon)?\b/i,
    profile: { coding: 80, research: 83, reasoning: 84, review: 81, writing: 82, speed: 92, tier: 'strong' },
  },
  {
    match: /gemini[-_.]?4[-_.]?neon/i,
    profile: { coding: 96, research: 96, reasoning: 97, review: 95, writing: 95, speed: 76, tier: 'flagship' },
  },
  {
    match: /gemini[-_.]?4[-_.]?hydrogen/i,
    profile: { coding: 88, research: 89, reasoning: 88, review: 86, writing: 87, speed: 92, tier: 'strong' },
  },
  {
    match: /gemini[-_.]?4[-_.]?carbon/i,
    profile: { coding: 80, research: 82, reasoning: 79, review: 78, writing: 82, speed: 96, tier: 'fast' },
  },
  {
    match: /gpt[-_.]?6\.3(?:[-_.](?:astra|sol|terra))?(?:[-_.]|$)/i,
    profile: { coding: 98, research: 94, reasoning: 97, review: 97, writing: 93, speed: 78, tier: 'flagship' },
  },
  {
    match: /gpt[-_.]?6\.2(?:[-_.](?:sol|astra))?(?:[-_.]|$)/i,
    profile: { coding: 97, research: 92, reasoning: 96, review: 96, writing: 92, speed: 76, tier: 'flagship' },
  },
  {
    match: /gpt[-_.]?6\.1(?:[-_.](?:terra|sol))?(?:[-_.]|$)/i,
    profile: { coding: 93, research: 89, reasoning: 92, review: 93, writing: 89, speed: 82, tier: 'flagship' },
  },
  {
    match: /claude[-_.]?opus/i,
    profile: { coding: 96, research: 94, reasoning: 95, review: 96, writing: 97, speed: 70, tier: 'flagship' },
  },
  {
    match: /claude[-_.]?sonnet/i,
    profile: { coding: 93, research: 90, reasoning: 91, review: 92, writing: 94, speed: 84, tier: 'strong' },
  },
  {
    match: /deepseek[-_.]?v4(?:\.\d+)?[-_.]?pro/i,
    profile: { coding: 95, research: 92, reasoning: 96, review: 94, writing: 90, speed: 78, tier: 'flagship' },
  },
  {
    match: /deepseek[-_.]?v4(?:\.\d+)?[-_.]?flash/i,
    profile: { coding: 86, research: 86, reasoning: 87, review: 85, writing: 85, speed: 93, tier: 'strong' },
  },
  {
    match: /glm[-_.]?5\.4/i,
    profile: { coding: 92, research: 89, reasoning: 92, review: 90, writing: 87, speed: 82, tier: 'strong' },
  },
  {
    match: /glm[-_.]?5\.3/i,
    profile: { coding: 88, research: 86, reasoning: 88, review: 86, writing: 85, speed: 86, tier: 'strong' },
  },
  {
    match: /qwen[-_.]?4[-_.]?max/i,
    profile: { coding: 93, research: 93, reasoning: 93, review: 92, writing: 90, speed: 80, tier: 'flagship' },
  },
  {
    match: /qwen[-_.]?3\.8[-_.]?max|qwen[-_.]?3\.7[-_.]?plus/i,
    profile: { coding: 85, research: 86, reasoning: 85, review: 84, writing: 84, speed: 86, tier: 'strong' },
  },
  {
    match: /qwen[-_.]?3\.8[-_.]?flash|(?:^|[-_.\s/])(flash|mini|lite|haiku)(?:[-_.\s/0-9]|$)/i,
    profile: { coding: 74, research: 76, reasoning: 73, review: 72, writing: 76, speed: 96, tier: 'fast' },
  },
  {
    match: /deepseek[-_.]?reasoner|(?:^|[-_.\s/])(r1|o3|o4)(?:[-_.\s/]|$)/i,
    profile: { coding: 92, research: 88, reasoning: 94, review: 92, writing: 85, speed: 72, tier: 'flagship' },
  },
  {
    match: /deepseek[-_.]?(chat|v3)/i,
    profile: { coding: 88, research: 87, reasoning: 87, review: 86, writing: 87, speed: 86, tier: 'strong' },
  },
]);

function clampScore(v, fallback = 78) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function normalizeWeights(raw) {
  const out = {};
  let sum = 0;
  for (const dim of BENCHMARK_DIMENSIONS) {
    const val = Math.max(0, Number(raw?.[dim] ?? 0));
    out[dim] = Number.isFinite(val) ? val : 0;
    sum += out[dim];
  }
  if (sum <= 0) {
    return { ...DOMAIN_BASE_WEIGHTS.hybrid };
  }
  // Normalize with 4-decimal precision and adjust largest dimension so exact sum === 1.0
  let running = 0;
  let maxDim = BENCHMARK_DIMENSIONS[0];
  for (const dim of BENCHMARK_DIMENSIONS) {
    out[dim] = Math.round((out[dim] / sum) * 10_000) / 10_000;
    running += out[dim];
    if (out[dim] > out[maxDim]) maxDim = dim;
  }
  out[maxDim] = Math.round((out[maxDim] + (1 - running)) * 10_000) / 10_000;
  return out;
}

function countPatternMatches(text, patterns) {
  const seen = new Set();
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const token = (m[1] ?? m[0]).trim().toLowerCase();
      if (token) seen.add(token);
      if (m.index === re.lastIndex) re.lastIndex++;
    }
  }
  return seen.size;
}

/**
 * Classify a task objective (Russian and/or English) and workspace context into a
 * normalized task domain and dimension weight vector summing to 1.0.
 */
export function classifyTaskDomain(objective = '', workspaceContext = null) {
  const text = String(objective ?? '').trim();
  const isGitRepo = Boolean(workspaceContext?.isGitRepo);

  const scores = {
    coding: countPatternMatches(text, DOMAIN_PATTERNS.coding),
    research: countPatternMatches(text, DOMAIN_PATTERNS.research),
    analysis: countPatternMatches(text, DOMAIN_PATTERNS.analysis),
    writing: countPatternMatches(text, DOMAIN_PATTERNS.writing),
  };

  const explicitCodeHits = scores.coding;
  const nonCodeResearch = scores.research + scores.analysis;
  const totalHits = explicitCodeHits + scores.research + scores.analysis + scores.writing;

  // Gentle workspace hint: only nudges ambiguous/empty tasks inside a Git repo; never overrides strong research/writing tasks
  if (isGitRepo) {
    scores.coding += totalHits === 0 ? 2 : 1;
  }

  let primary = 'hybrid';
  let isHybrid = false;

  if (totalHits === 0) {
    primary = isGitRepo ? 'coding' : 'hybrid';
    isHybrid = primary === 'hybrid';
  } else if (explicitCodeHits >= 2 && nonCodeResearch >= 2) {
    // Task explicitly combines engineering + research/analytics/benchmarking
    primary = 'hybrid';
    isHybrid = true;
  } else if (explicitCodeHits >= 1 && nonCodeResearch >= 2 && explicitCodeHits >= Math.ceil(nonCodeResearch * 0.5)) {
    primary = 'hybrid';
    isHybrid = true;
  } else {
    const ranked = ['coding', 'research', 'analysis', 'writing']
      .map(domain => ({ domain, score: scores[domain] }))
      .sort((a, b) => b.score - a.score);
    primary = ranked[0].domain;
    // Detect hybrid when coding and research/analysis are tightly neck-and-neck
    if (
      (primary === 'coding' && nonCodeResearch >= 2 && explicitCodeHits >= 1)
      || ((primary === 'research' || primary === 'analysis') && explicitCodeHits >= 2)
    ) {
      primary = 'hybrid';
      isHybrid = true;
    }
  }

  // Start from primary domain weights, subtly incorporating secondary domain signals when present
  const blended = { ...DOMAIN_BASE_WEIGHTS[primary] };
  if (totalHits > 0 && !isHybrid) {
    const signalSum = scores.coding + scores.research + scores.analysis + scores.writing;
    if (signalSum > 0) {
      for (const d of ['coding', 'research', 'analysis', 'writing']) {
        if (d === primary || scores[d] <= 0) continue;
        const share = Math.min(0.25, (scores[d] / signalSum) * 0.3);
        const secondaryW = DOMAIN_BASE_WEIGHTS[d];
        for (const dim of BENCHMARK_DIMENSIONS) {
          blended[dim] = blended[dim] * (1 - share) + secondaryW[dim] * share;
        }
      }
    }
  }

  return {
    primary,
    weights: normalizeWeights(blended),
    label: DOMAIN_LABELS[primary] ?? DOMAIN_LABELS.hybrid,
    isHybrid,
  };
}

/**
 * Resolve canonical vendor lineage for true cross-family blind critic diversity.
 * Inspects modelId first (so multi-vendor hubs like Antigravity separate Gemini vs Claude vs GPT),
 * while grouping same-vendor variants (e.g. `gemini-pro-orchestrator` + `gemini-4-neon` -> `'gemini'`,
 * `gpt-5.4-codex` + `gpt-6.2-sol` -> `'gpt'`) so same-vendor siblings do not get cross-family bonuses.
 */
export function detectModelFamily(provider, modelId) {
  const m = String(modelId ?? '').trim().toLowerCase();
  const p = String(provider ?? '').trim().toLowerCase().replace(/^(?:agent-hub:|hub-)/, '');

  if (m) {
    if (/gemini|pro[-_.]?orchestrator/.test(m)) return 'gemini';
    if (/^gpt|\bgpt[-_.]|(?:^|[-_/])o[134](?:[-_.]|$)/.test(m)) return 'gpt';
    if (/claude|opus|sonnet|haiku/.test(m)) return 'claude';
    if (/\bglm\b|^glm|glm[-_.\s]?\d/.test(m)) return 'glm';
    if (/qwen/.test(m)) return 'qwen';
    if (/deepseek|(?:^|[-_/])r1(?:[-_.]|$)/.test(m)) return 'deepseek';
    if (/kimi|moonshot/.test(m)) return 'kimi';
    if (/minimax|abab/.test(m)) return 'minimax';
    if (/llama/.test(m)) return 'llama';
    if (/mistral|mixtral|codestral/.test(m)) return 'mistral';
    if (/grok/.test(m)) return 'grok';

    // Generic prefix from model ID (strip vendor prefix before '/')
    // Router aliases (`auto`, `default`, `router`) inherit the provider's lineage instead of forming a fake family.
    const bare = m.includes('/') ? m.split('/').pop() : m;
    const prefix = bare.split(/[-_.\s:]+/).filter(Boolean)[0];
    if (prefix && prefix !== 'default' && prefix !== 'auto' && prefix !== 'router') return prefix;
  }

  return p || 'unknown';
}

function inferUnknownProfile(modelEntry) {
  const id = String(modelEntry?.id ?? modelEntry?.model ?? '').toLowerCase();
  const contextWindow = Number(modelEntry?.contextWindow ?? 0);
  const effortCount = Array.isArray(modelEntry?.efforts) ? modelEntry.efforts.length : 0;

  let coding = 78;
  let research = 78;
  let reasoning = 78;
  let review = 77;
  let writing = 78;
  let speed = 82;
  let tier = 'standard';

  const isFlagshipCue = /(?:^|[-_.\s/])(ultra|opus|orchestrator|flagship)(?:[-_.\s/0-9]|$)/i.test(id);
  const isStrongCue = /(?:^|[-_.\s/])(pro|max|sonnet|reasoner|reasoning|plus|large|heavy|codex)(?:[-_.\s/0-9]|$)/i.test(id);
  const isFastCue = /(?:^|[-_.\s/])(flash|mini|nano|lite|haiku|small|fast|turbo|instant)(?:[-_.\s/0-9]|$)/i.test(id);
  const isCodeCue = /(?:^|[-_.\s/])(coder|code|codestral)(?:[-_.\s/0-9]|$)/i.test(id);

  if (isFlagshipCue && !isFastCue) {
    coding += 12;
    research += 11;
    reasoning += 13;
    review += 12;
    writing += 10;
    speed -= 8;
    tier = 'flagship';
  } else if (isStrongCue && !isFastCue) {
    coding += 8;
    research += 8;
    reasoning += 9;
    review += 8;
    writing += 7;
    speed -= 2;
    tier = 'strong';
  } else if (isFastCue) {
    coding -= 5;
    research -= 3;
    reasoning -= 5;
    review -= 6;
    writing -= 3;
    speed += 13;
    tier = 'fast';
  }

  if (isCodeCue) {
    coding += 6;
    review += 3;
  }

  if (Number.isFinite(contextWindow) && contextWindow >= 500_000) {
    research += 2;
    reasoning += 2;
  } else if (Number.isFinite(contextWindow) && contextWindow >= 200_000) {
    research += 1;
  }

  if (effortCount >= 3) {
    reasoning += 3;
    review += 3;
    coding += 2;
    if (tier === 'standard') tier = 'strong';
  } else if (effortCount >= 1) {
    reasoning += 1;
  }

  return {
    coding: clampScore(coding),
    research: clampScore(research),
    reasoning: clampScore(reasoning),
    review: clampScore(review),
    writing: clampScore(writing),
    speed: clampScore(speed),
    tier,
  };
}

function computeOverall(scores) {
  return Math.round(
    scores.coding * 0.22
    + scores.research * 0.20
    + scores.reasoning * 0.24
    + scores.review * 0.18
    + scores.writing * 0.12
    + scores.speed * 0.04,
  );
}

function computeTopStrengths(scores, tier) {
  const candidates = BENCHMARK_DIMENSIONS.filter(dim => dim !== 'speed' || tier === 'fast' || scores.speed >= 94);
  return [...candidates]
    .sort((a, b) => scores[b] - scores[a])
    .slice(0, 3);
}

/**
 * Retrieve curated, inferred, or user-overridden capability benchmarks for a catalog model entry.
 */
export function getModelBenchmarkProfile(modelEntry, overrides = {}) {
  const provider = String(modelEntry?.provider ?? '').trim();
  const modelId = String(modelEntry?.id ?? modelEntry?.model ?? '').trim();
  const family = detectModelFamily(provider, modelId);

  let matched = null;
  for (const rule of CURATED_PROFILES) {
    if (rule.match.test(modelId)) {
      matched = rule.profile;
      break;
    }
  }

  let source = matched ? 'curated' : 'inferred';
  const base = matched ? { ...matched } : inferUnknownProfile(modelEntry);

  // Merge optional user overrides (`overrides[modelId]` then `overrides["provider/modelId"]`)
  const ovMap = overrides && typeof overrides === 'object' ? overrides : {};
  const byModel = modelId && ovMap[modelId] && typeof ovMap[modelId] === 'object' ? ovMap[modelId] : null;
  const byComposite = provider && modelId && ovMap[`${provider}/${modelId}`] && typeof ovMap[`${provider}/${modelId}`] === 'object'
    ? ovMap[`${provider}/${modelId}`]
    : null;

  for (const ov of [byModel, byComposite]) {
    if (!ov) continue;
    let applied = false;
    for (const dim of BENCHMARK_DIMENSIONS) {
      if (ov[dim] !== undefined && ov[dim] !== null && Number.isFinite(Number(ov[dim]))) {
        base[dim] = clampScore(ov[dim], base[dim]);
        applied = true;
      }
    }
    if (typeof ov.tier === 'string' && VALID_TIERS.has(ov.tier)) {
      base.tier = ov.tier;
      applied = true;
    }
    if (applied) source = 'override';
  }

  const overall = computeOverall(base);
  const topStrengths = computeTopStrengths(base, base.tier);

  return {
    coding: base.coding,
    research: base.research,
    reasoning: base.reasoning,
    review: base.review,
    writing: base.writing,
    speed: base.speed,
    overall,
    tier: base.tier,
    family,
    source,
    topStrengths,
  };
}

function getRoleWeights(role, domainPrimary) {
  switch (role) {
    case 'orchestrator':
      return { reasoning: 0.45, research: 0.25, coding: 0.20, review: 0.10, writing: 0, speed: 0 };
    case 'researcher':
      return { research: 0.45, reasoning: 0.25, writing: 0.20, review: 0.10, coding: 0, speed: 0 };
    case 'builder':
      return { coding: 0.55, reasoning: 0.25, review: 0.10, speed: 0.10, research: 0, writing: 0 };
    case 'critic':
    case 'reviewer': {
      const w = { review: 0.50, reasoning: 0.30, coding: 0, research: 0, writing: 0, speed: 0 };
      if (domainPrimary === 'hybrid') {
        w.coding += 0.10;
        w.research += 0.10;
      } else {
        const primaryDim = DOMAIN_PRIMARY_DIM[domainPrimary] ?? 'reasoning';
        w[primaryDim] = (w[primaryDim] ?? 0) + 0.20;
      }
      return w;
    }
    case 'architect':
      return { reasoning: 0.45, coding: 0.35, research: 0.20, review: 0, writing: 0, speed: 0 };
    case 'lead':
      return { reasoning: 0.35, coding: 0.25, research: 0.20, review: 0.20, writing: 0, speed: 0 };
    case 'synthesizer':
      return { writing: 0.45, research: 0.30, reasoning: 0.25, coding: 0, review: 0, speed: 0 };
    case 'scout':
      return { speed: 0.45, research: 0.30, coding: 0.25, reasoning: 0, review: 0, writing: 0 };
    case 'integrator':
      return { coding: 0.50, review: 0.30, reasoning: 0.20, research: 0, writing: 0, speed: 0 };
    case 'benchmark':
      return { coding: 0.35, reasoning: 0.30, review: 0.25, research: 0.10, writing: 0, speed: 0 };
    case 'observer':
      return { reasoning: 0.35, review: 0.30, speed: 0.20, research: 0.15, coding: 0, writing: 0 };
    case 'validator':
      return { review: 0.40, reasoning: 0.30, coding: 0.20, research: 0.10, writing: 0, speed: 0 };
    default:
      return { reasoning: 0.30, coding: 0.25, research: 0.20, review: 0.15, writing: 0.05, speed: 0.05 };
  }
}

/** Match a modelId against primary + `secondaryGroups` pools on a multi-pool quota snapshot (e.g. Antigravity). */
export function matchQuotaPoolForModel(quota, modelId = null) {
  if (!quota || typeof quota !== 'object') return null;
  const primary = {
    id: null,
    name: quota.activeGroup ?? null,
    modelsSummary: null,
    windows: Array.isArray(quota.windows) ? quota.windows : [],
    isPrimary: true,
  };
  const secondary = Array.isArray(quota.secondaryGroups)
    ? quota.secondaryGroups.map(g => ({
        id: g?.id ?? null,
        name: g?.name ?? null,
        modelsSummary: g?.modelsSummary ?? null,
        windows: Array.isArray(g?.windows) ? g.windows : [],
        isPrimary: false,
      }))
    : [];

  const needle = String(modelId ?? '').trim().toLowerCase();
  if (!needle || secondary.length === 0) return primary;

  const pools = [primary, ...secondary];
  const tokens = needle
    .replace(/-(low|medium|high|xhigh|max|ultra)$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();

  // 1. Exact model-token match inside secondary `modelsSummary` (e.g. "Claude Opus 5.5, GPT-6.2")
  if (tokens) {
    for (const pool of secondary) {
      const summary = String(pool.modelsSummary ?? '').toLowerCase().replace(/[-_]+/g, ' ');
      if (summary && summary.includes(tokens)) return pool;
    }
  }

  // 2. Vendor family match across primary first, then secondary pools
  const isThirdParty = /^(claude|gpt|o[134])/.test(needle)
    || /claude|opus|sonnet|haiku|\bgpt\b/.test(needle);
  const isGemini = needle.includes('gemini') || needle.includes('orchestrator');

  for (const pool of pools) {
    const name = String(pool.name ?? '').toLowerCase();
    const summary = String(pool.modelsSummary ?? '').toLowerCase();
    const winIds = pool.windows.map(w => String(w?.id ?? '').toLowerCase());
    if (
      isThirdParty
      && (name.includes('claude') || name.includes('gpt') || summary.includes('claude') || summary.includes('gpt') || winIds.some(id => id.startsWith('3p-')))
    ) {
      return pool;
    }
    if (
      isGemini
      && (name.includes('gemini') || summary.includes('gemini') || winIds.some(id => id.startsWith('gemini-')))
    ) {
      return pool;
    }
  }

  return primary;
}

/** Resolve the strictest matching provider quota limit across providerId, sibling aliases, and cacheKey. */
export function resolveProviderQuotaLimit(providerId, quota = null, providerQuotaLimits = {}) {
  if (!providerQuotaLimits || typeof providerQuotaLimits !== 'object') return null;
  const keys = new Set();
  if (providerId) keys.add(String(providerId));
  if (quota?.id) keys.add(String(quota.id));
  if (Array.isArray(quota?.aliases)) {
    for (const a of quota.aliases) {
      if (a) keys.add(String(a));
    }
  }
  if (quota?.cacheKey) keys.add(String(quota.cacheKey));

  const matched = [];
  for (const k of keys) {
    const lim = providerQuotaLimits[k];
    if (lim && typeof lim === 'object') matched.push(lim);
  }
  if (matched.length === 0) return null;
  if (matched.length === 1) return matched[0];

  let maxDeltaPercent = 100;
  let minRemainingPercent = 0;
  let window = 'weekly';
  let windowPicked = false;
  for (const lim of matched) {
    if (typeof lim.maxDeltaPercent === 'number' && Number.isFinite(lim.maxDeltaPercent)) {
      maxDeltaPercent = Math.min(maxDeltaPercent, lim.maxDeltaPercent);
    }
    if (typeof lim.minRemainingPercent === 'number' && Number.isFinite(lim.minRemainingPercent)) {
      minRemainingPercent = Math.max(minRemainingPercent, lim.minRemainingPercent);
    }
    if (!windowPicked && lim.window && lim.window !== 'any') {
      window = lim.window;
      windowPicked = true;
    }
  }
  return { maxDeltaPercent, minRemainingPercent, window };
}

/** Extract effective remaining percentage for a model entry respecting multi-pool `secondaryGroups` and configured window. */
export function resolveEffectiveQuotaPercent(quota, providerLimit = null, modelId = null) {
  if (!quota || quota.status !== 'ok') return null;
  const pool = matchQuotaPoolForModel(quota, modelId);
  const windows = pool?.windows ?? [];
  const preferredWindow = providerLimit?.window && providerLimit.window !== 'any' ? providerLimit.window : null;

  if (preferredWindow && windows.length > 0) {
    const hit = windows.find(w => w?.window === preferredWindow && typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent));
    if (hit) return hit.remainingPercent;
  }

  // If matched to a secondary group pool, compute bottleneck directly from that pool's windows (never primary summary!)
  if (pool && !pool.isPrimary) {
    let minPct = null;
    for (const w of windows) {
      if (typeof w?.remainingPercent !== 'number' || !Number.isFinite(w.remainingPercent)) continue;
      if (minPct === null || w.remainingPercent < minPct) minPct = w.remainingPercent;
    }
    return minPct;
  }

  if (typeof quota.remainingPercent === 'number' && Number.isFinite(quota.remainingPercent)) {
    return quota.remainingPercent;
  }

  let minPct = null;
  for (const w of windows) {
    if (typeof w?.remainingPercent !== 'number' || !Number.isFinite(w.remainingPercent)) continue;
    if (minPct === null || w.remainingPercent < minPct) minPct = w.remainingPercent;
  }
  return minPct;
}

/**
 * Score a candidate catalog model entry for a specific Factory role, task domain, preset,
 * cross-family critic diversity requirement, and live quota policy.
 */
export function scoreModelForRole({
  modelEntry,
  role = 'builder',
  taskDomain = null,
  qualityPreset = 'balanced',
  quotaAware = true,
  quotaGuardPercent = 15,
  providerQuotaLimits = {},
  excludeRoute = null,
  benchmarkOverrides = {},
}) {
  const preset = QUALITY_PRESETS[qualityPreset] ?? QUALITY_PRESETS.balanced;
  const hasOverrides = benchmarkOverrides && typeof benchmarkOverrides === 'object' && Object.keys(benchmarkOverrides).length > 0;
  const profile = (!hasOverrides && modelEntry?.benchmarks && typeof modelEntry.benchmarks.overall === 'number')
    ? modelEntry.benchmarks
    : getModelBenchmarkProfile(modelEntry, benchmarkOverrides);

  const resolvedDomain = taskDomain && taskDomain.weights
    ? taskDomain
    : classifyTaskDomain('', null);

  const roleW = getRoleWeights(role, resolvedDomain.primary);
  const domainW = resolvedDomain.weights;

  // Blend 70% role weights + 30% task domain weights
  const blended = {};
  for (const dim of BENCHMARK_DIMENSIONS) {
    blended[dim] = 0.70 * (roleW[dim] ?? 0) + 0.30 * (domainW[dim] ?? 0);
  }

  // In `fast` preset, increase speed weight (+0.15) while scaling remaining weights by 0.85
  if (qualityPreset === 'fast') {
    for (const dim of BENCHMARK_DIMENSIONS) {
      blended[dim] *= 0.85;
    }
    blended.speed += 0.15;
  }

  const finalWeights = normalizeWeights(blended);

  let baseQualityScore = 0;
  for (const dim of BENCHMARK_DIMENSIONS) {
    baseQualityScore += finalWeights[dim] * profile[dim];
  }

  let score = baseQualityScore;

  // Preset quality tuning
  if (qualityPreset === 'max') {
    if (profile.tier === 'flagship') score += 3;
    if (profile.tier === 'fast' && role !== 'scout') score -= 4;
  } else if (qualityPreset === 'fast') {
    // Keep minimum quality floor so weak models cannot win purely on speed
    if (profile.overall < 70) score -= 10;
  }

  // Specialist affinity: orchestrator-tuned models excel at orchestration
  if (role === 'orchestrator' && /orchestrator/i.test(String(modelEntry?.id ?? ''))) {
    score += 2;
  }

  // Prefer native/CLI models with full effort/schema controls over opaque external-subagent wrappers
  if (modelEntry?.transportKind === 'external-subagent') {
    score -= 4;
  }

  // Strong quality floor for Blind Critics & Reviewers across ALL presets (fast/balanced/max):
  // lightweight flash/carbon models must never beat flagship/strong models as critics/reviewers.
  const isReviewRole = role === 'critic' || role === 'reviewer';
  const isRouterAlias = /^(?:auto|default|router)$/i.test(String(modelEntry?.id ?? '').trim());
  if (isReviewRole && profile.tier === 'fast') {
    score -= 16;
  }
  if (isReviewRole && isRouterAlias) {
    // Opaque router aliases hide their real underlying model family; avoid auto-selecting them as independent reviewers.
    score -= 12;
  }

  // Cross-family blind critic / reviewer diversity (honoring preset.preferCrossModelCritic)
  let crossFamily = false;
  let sameRoute = false;
  const excludeList = Array.isArray(excludeRoute)
    ? excludeRoute.filter(r => r && (r.provider || r.model))
    : (excludeRoute && (excludeRoute.provider || excludeRoute.model) ? [excludeRoute] : []);
  if (isReviewRole && excludeList.length > 0) {
    const excludeFamilies = new Set(excludeList.map(r => detectModelFamily(r.provider, r.model)));
    sameRoute = excludeList.some(r =>
      modelEntry?.provider === r.provider && modelEntry?.id === r.model,
    );
    if (preset.preferCrossModelCritic !== false) {
      if (sameRoute) {
        score -= 14;
      } else if (!isRouterAlias && !excludeFamilies.has(profile.family)) {
        crossFamily = true;
        score += 6;
      } else {
        // Different model inside the exact same vendor lineage (e.g. gemini-4-neon vs gemini-4-hydrogen)
        score -= 3;
      }
    }
  }

  // Quota evaluation (strictly quality-first, alias-aware & multi-pool-aware)
  const providerLimit = resolveProviderQuotaLimit(modelEntry?.provider, modelEntry?.quota, providerQuotaLimits);
  let eligible = true;
  let quotaBlocked = false;
  let effectiveRemaining = null;
  let balanceDepleted = false;

  if (providerLimit && providerLimit.maxDeltaPercent === 0) {
    eligible = false;
    quotaBlocked = true;
    score -= 100;
  } else if (quotaAware && modelEntry?.quota && modelEntry.quota.status === 'ok') {
    if (modelEntry.quota.kind === 'balance' && modelEntry.quota.tone === 'critical') {
      balanceDepleted = true;
      quotaBlocked = true;
      score -= 40;
    } else {
      effectiveRemaining = resolveEffectiveQuotaPercent(modelEntry.quota, providerLimit, modelEntry?.id);
      const guardFloor = (providerLimit && typeof providerLimit.minRemainingPercent === 'number' && Number.isFinite(providerLimit.minRemainingPercent))
        ? providerLimit.minRemainingPercent
        : quotaGuardPercent;

      if (effectiveRemaining !== null) {
        if (Number.isFinite(guardFloor) && guardFloor > 0 && effectiveRemaining < guardFloor) {
          quotaBlocked = true;
          score -= 40;
        } else {
          // Gentle tie-breaker (+0..+3 max) so quality ALWAYS dominates healthy candidates
          score += Math.min(3, Math.max(0, (effectiveRemaining / 100) * 3));
        }
      }
      // Unknown / idle quota receives neutral +0 (no fake 75% boost)
    }
  }

  // Build concise, human-readable selection reason
  const topDims = [...BENCHMARK_DIMENSIONS]
    .sort((a, b) => (finalWeights[b] - finalWeights[a]) || (profile[b] - profile[a]))
    .slice(0, 2);

  const reasonParts = topDims.map(dim => `${DIMENSION_LABELS[dim]} ${profile[dim]}`);
  if (isReviewRole && crossFamily) {
    reasonParts.push('cross-family');
  }
  if (!eligible) {
    reasonParts.push('excluded by quota limit');
  } else if (balanceDepleted) {
    reasonParts.push('balance depleted');
  } else if (effectiveRemaining !== null) {
    const pct = Math.round(effectiveRemaining);
    reasonParts.push(quotaBlocked ? `low quota ${pct}%` : `quota ${pct}%`);
  } else if (modelEntry?.quota?.status === 'ok' && modelEntry.quota.balanceText) {
    reasonParts.push(`balance ${modelEntry.quota.balanceText}`);
  }

  return {
    score: Number(score.toFixed(2)),
    baseQualityScore: Number(baseQualityScore.toFixed(2)),
    eligible,
    quotaBlocked,
    crossFamily,
    sameRoute,
    family: profile.family,
    tier: profile.tier,
    profile,
    reason: reasonParts.join(' · '),
    reasonMeta: {
      role,
      domain: resolvedDomain.primary,
      topDims: topDims.map(dim => ({ dim, score: profile[dim], weight: finalWeights[dim] })),
      quotaPercent: effectiveRemaining,
      quotaBlocked,
      crossFamily,
      sameRoute,
      tier: profile.tier,
      source: profile.source,
    },
  };
}
