import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import * as Blueprints from '../domain/blueprints.js';
import { NotFoundError, ValidationError } from '../domain/errors.js';
import { classifyTaskDomain } from '../catalog/model-benchmarks.js';
import { hasGitCommits } from '../workspace/snapshot.js';
import { parseFencedJsonResult } from './node-executor.js';
import { inferRelevantMcpServers } from './tool-scope.js';

const execFileAsync = promisify(execFile);

const MAX_INTAKE_SESSIONS = 50;
const VALID_AMBITION_MODES = new Set(['auto', 'standard', 'masterpiece']);
const VALID_CONTROL_KINDS = new Set(['multi-select', 'slider', 'segmented', 'toggles']);

function getSvc(ctx, key) {
  if (!ctx) return undefined;
  return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key];
}

function detectLanguage(text, explicitLang = null) {
  if (explicitLang === 'ru' || explicitLang === 'en') return explicitLang;
  return /[а-яё]/i.test(String(text ?? '')) ? 'ru' : 'en';
}

function isSkillOrBuildObjective(objective, taskDomain) {
  const text = String(objective ?? '');
  if (taskDomain?.primary === 'coding' || taskDomain?.primary === 'hybrid') return true;
  return /\b(skill|plugin|tool|cli|app|service|bot|script|library|sdk|mcp|agent|benchmark|eval|a2a|e2e|codebase|implement|build|refactor|api)\b|(?:скилл|плагин|инструмент|приложен|сервис|бот|скрипт|библиотек|бенчмарк|агент|реализ|разработ|написат[ь]\s+код)/i.test(text);
}

function pickRecommendedBlueprint(objective, workspaceContext, taskDomain) {
  if (typeof Blueprints.selectBestFallbackBlueprint === 'function') {
    try {
      const picked = Blueprints.selectBestFallbackBlueprint(objective, workspaceContext, taskDomain);
      if (picked) return picked;
    } catch {
      // fall through to resilient local selector
    }
  }
  const all = Array.isArray(Blueprints.BUILTIN_BLUEPRINTS) ? Blueprints.BUILTIN_BLUEPRINTS : [];
  const text = String(objective ?? '').toLowerCase();
  if (/security|уязвим|безопасн|аудит\s+безопасн|harden/i.test(text)) {
    const bp = all.find(b => b.id.includes('security'));
    if (bp) return bp;
  }
  if (/document|документ|csv|json|таблиц|batch\s+audit|выгрузк/i.test(text) && !workspaceContext?.isGitRepo) {
    const bp = all.find(b => b.id.includes('document-audit'));
    if (bp) return bp;
  }
  if (/skill|скилл|плагин|plugin|agent|агент/i.test(text)) {
    const bp = all.find(b => b.id.includes('skill') || b.id.includes('fullstack'));
    if (bp) return bp;
  }
  if (taskDomain?.primary === 'research' || taskDomain?.primary === 'writing' || (!workspaceContext?.isGitRepo && taskDomain?.primary === 'analysis')) {
    const bp = all.find(b => b.id.includes('research'));
    if (bp) return bp;
  }
  if (workspaceContext?.isGitRepo) {
    const bp = all.find(b => b.id.includes('fullstack'));
    if (bp) return bp;
  }
  return all[0] ?? null;
}

function recommendAmbitionMode(objective, requestedAmbition, taskDomain) {
  if (requestedAmbition && requestedAmbition !== 'auto' && VALID_AMBITION_MODES.has(requestedAmbition)) {
    return requestedAmbition;
  }
  const text = String(objective ?? '');
  const highAmbitionCue = /\b(masterpiece|end-to-end|e2e|benchmark|holdout|a2a|production|full-stack|comprehensive|deep\s+dive|multi-agent|architecture|skill|plugin)\b|(?:шедевр|под\s+ключ|полноценн|максимальн|бенчмарк|исследован\w*\s+и\s+реализ|скилл|плагин|комплексн)/i.test(text);
  if (highAmbitionCue || taskDomain?.isHybrid || text.length >= 180) {
    return 'masterpiece';
  }
  return 'standard';
}

function buildDefaultControls({ objective, taskDomain, ambitionMode, lang }) {
  const isRu = lang === 'ru';
  const buildTask = isSkillOrBuildObjective(objective, taskDomain);
  const mentionsSkillOrInstall = /\b(skill|plugin|install|cli|mcp)\b|(?:скилл|плагин|установ)/i.test(objective);
  const mentionsBenchmark = /\b(benchmark|eval|a2a|holdout|e2e|test)\b|(?:бенчмарк|метрик|holdout|e2e|тест)/i.test(objective);
  const isMasterpiece = ambitionMode === 'masterpiece';

  const deliverableOptions = buildTask
    ? [
        {
          id: 'research',
          label: isRu ? 'Исследование и аудит' : 'Research & Discovery',
          selected: true,
        },
        {
          id: 'implementation',
          label: isRu ? 'Рабочая реализация кода/скилла' : 'Working Code / Skill Implementation',
          selected: true,
        },
        {
          id: 'install',
          label: isRu ? 'Установка в окружение' : 'Install into Local Environment',
          selected: mentionsSkillOrInstall,
        },
        {
          id: 'benchmarks',
          label: isRu ? 'Живые A2A / holdout бенчмарки' : 'Live A2A / Holdout Benchmarks',
          selected: isMasterpiece || mentionsBenchmark,
        },
        {
          id: 'e2e',
          label: isRu ? 'E2E / запуск и проверка' : 'E2E / Live Run Verification',
          selected: true,
        },
      ]
    : [
        {
          id: 'research',
          label: isRu ? 'Сбор первичных источников и данных' : 'Primary Evidence & Sources',
          selected: true,
        },
        {
          id: 'fact_check',
          label: isRu ? 'Независимый факт-чек и контр-аргументы' : 'Blind Fact-Check & Counter-Evidence',
          selected: true,
        },
        {
          id: 'structured_artifacts',
          label: isRu ? 'Таблицы / JSON-артефакты и схемы' : 'Structured Tables / JSON Artifacts',
          selected: true,
        },
        {
          id: 'executive_report',
          label: isRu ? 'Итоговый отчёт / гайд' : 'Executive Report / Playbook',
          selected: true,
        },
      ];

  const permissionItems = [
    {
      id: 'allowLocalInstall',
      label: isRu ? 'Разрешить локальную установку (инструкция + guard прямых команд)' : 'Allow local installation (instruction + direct-command guard)',
      value: mentionsSkillOrInstall,
    },
    {
      id: 'allowRunServers',
      label: isRu ? 'Разрешить shell, серверы и тесты (выкл. = без shell-инструментов и shell-проверок)' : 'Allow shell, local servers & tests (off = remove shell tools/checks)',
      value: true,
    },
    {
      id: 'draftsOnly',
      label: isRu ? 'Только черновики (блокирует MCP-коннекторы и внешние агентские маршруты)' : 'Drafts only (blocks MCP connectors & external agent routes)',
      value: true,
    },
  ];

  const controls = [
    {
      id: 'deliverables',
      kind: 'multi-select',
      label: isRu ? 'Ожидаемые результаты' : 'Target Deliverables',
      description: isRu
        ? 'Выберите артефакты, которые фабрика обязана довести до проверяемого результата.'
        : 'Select concrete outputs the factory must deliver and verify.',
      options: deliverableOptions,
      value: deliverableOptions.filter(o => o.selected).map(o => o.id),
    },
    {
      id: 'permissions',
      kind: 'toggles',
      label: isRu ? 'Разрешения и границы безопасности' : 'Permissions & Safety Boundaries',
      description: isRu
        ? 'Детерминированные ограничения: allowRunServers=false убирает shell-инструменты и пропускает shell-проверки; draftsOnly=true блокирует MCP-инструменты и внешние CLI/ACP-маршруты; allowLocalInstall=false добавляется в инструкции и блокирует прямые команды установки в bash (это не ОС-песочница).'
        : 'Deterministic guards: allowRunServers=false removes shell tools and skips shell checks; draftsOnly=true blocks MCP tools and external CLI/ACP routes; allowLocalInstall=false is written into instructions and blocks direct package-install shell commands (not an OS sandbox).',
      items: permissionItems,
      value: Object.fromEntries(permissionItems.map(i => [i.id, i.value])),
    },
    {
      id: 'reviewRigor',
      kind: 'segmented',
      label: isRu ? 'Жёсткость приёмки (Blind Critics)' : 'Verification Rigor (Blind Critics)',
      options: [
        { id: 'standard', label: isRu ? 'Стандарт' : 'Standard' },
        { id: 'strict', label: isRu ? 'Строгая' : 'Strict' },
        { id: 'adversarial', label: isRu ? 'Адверсариал' : 'Adversarial' },
      ],
      value: isMasterpiece ? 'adversarial' : 'strict',
    },
    {
      id: 'parallelism',
      kind: 'slider',
      label: isRu ? 'Параллельность агентов' : 'Agent Parallelism',
      min: 1,
      max: 12,
      step: 1,
      value: isMasterpiece ? 8 : 6,
    },
  ];

  return controls;
}

function extractControlValues(controls) {
  const values = {};
  for (const c of controls ?? []) {
    if (!c?.id) continue;
    values[c.id] = structuredClone(c.value);
  }
  return values;
}

function applyControlValuesToControls(controls, patchValues) {
  if (!patchValues || typeof patchValues !== 'object') return;
  for (const c of controls ?? []) {
    if (!c?.id || !(c.id in patchValues)) continue;
    const nextVal = patchValues[c.id];
    if (c.kind === 'multi-select' && Array.isArray(nextVal)) {
      const allowed = new Set((c.options ?? []).map(o => o.id));
      const clean = [...new Set(nextVal.map(String).filter(id => allowed.size === 0 || allowed.has(id)))];
      c.value = clean;
      if (Array.isArray(c.options)) {
        for (const opt of c.options) opt.selected = clean.includes(opt.id);
      }
    } else if (c.kind === 'toggles' && nextVal && typeof nextVal === 'object' && !Array.isArray(nextVal)) {
      const merged = { ...(c.value && typeof c.value === 'object' ? c.value : {}) };
      for (const [k, v] of Object.entries(nextVal)) {
        merged[k] = Boolean(v);
      }
      c.value = merged;
      if (Array.isArray(c.items)) {
        for (const item of c.items) {
          if (item.id in merged) item.value = Boolean(merged[item.id]);
        }
      }
    } else if (c.kind === 'slider') {
      const num = Number(nextVal);
      if (Number.isFinite(num)) {
        const min = Number.isFinite(c.min) ? c.min : 1;
        const max = Number.isFinite(c.max) ? c.max : 16;
        c.value = Math.max(min, Math.min(max, Math.round(num)));
      }
    } else if (c.kind === 'segmented' && typeof nextVal === 'string') {
      const allowed = new Set((c.options ?? []).map(o => o.id));
      if (allowed.size === 0 || allowed.has(nextVal)) {
        c.value = nextVal;
      }
    }
  }
}

function sanitizeExtraControl(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? '').trim().replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48);
  const kind = VALID_CONTROL_KINDS.has(raw.kind) ? raw.kind : null;
  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 120) : '';
  // Disallow arbitrary LLM-invented sliders (e.g., "style fidelity 1..100") — keep only concrete choices & toggles
  if (!id || !kind || kind === 'slider' || !label) return null;
  const description = typeof raw.description === 'string' ? raw.description.trim().slice(0, 240) : undefined;

  if (kind === 'multi-select' || kind === 'segmented') {
    const rawOpts = Array.isArray(raw.options) ? raw.options : [];
    const options = rawOpts
      .map(o => (typeof o === 'string'
        ? { id: o.trim().slice(0, 48), label: o.trim().slice(0, 100), selected: false }
        : (o?.id && o?.label ? { id: String(o.id).slice(0, 48), label: String(o.label).slice(0, 100), selected: Boolean(o.selected) } : null)))
      .filter(Boolean)
      .slice(0, 8);
    if (options.length < 2) return null;
    const value = kind === 'multi-select'
      ? (Array.isArray(raw.value) ? raw.value.map(String) : options.filter(o => o.selected).map(o => o.id))
      : (typeof raw.value === 'string' && options.some(o => o.id === raw.value) ? raw.value : options[0].id);
    return { id, kind, label, ...(description ? { description } : {}), options, value };
  }

  if (kind === 'toggles') {
    const rawItems = Array.isArray(raw.items) ? raw.items : [];
    const items = rawItems
      .map(i => (i?.id && i?.label ? { id: String(i.id).slice(0, 48), label: String(i.label).slice(0, 100), value: Boolean(i.value) } : null))
      .filter(Boolean)
      .slice(0, 6);
    if (items.length === 0) return null;
    const value = Object.fromEntries(items.map(i => [i.id, i.value]));
    return { id, kind, label, ...(description ? { description } : {}), items, value };
  }

  return null;
}

function sanitizeClarificationCard(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? `q_${idx + 1}`).trim().replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48);
  const question = typeof raw.question === 'string' ? raw.question.trim().slice(0, 220) : '';
  const why = typeof raw.why === 'string' ? raw.why.trim().slice(0, 200) : '';
  const kind = raw.kind === 'multi' ? 'multi' : 'single';
  const rawOpts = Array.isArray(raw.options) ? raw.options : [];
  const options = rawOpts
    .map((o, oi) => {
      if (typeof o === 'string' && o.trim()) {
        return { id: `opt_${oi + 1}`, label: o.trim().slice(0, 110), hint: '' };
      }
      if (o && typeof o === 'object' && typeof o.label === 'string' && o.label.trim()) {
        return {
          id: String(o.id ?? `opt_${oi + 1}`).trim().replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || `opt_${oi + 1}`,
          label: o.label.trim().slice(0, 110),
          hint: typeof o.hint === 'string' ? o.hint.trim().slice(0, 140) : '',
        };
      }
      return null;
    })
    .filter(Boolean)
    .slice(0, 5);
  if (!id || !question || options.length < 2) return null;
  const defaultSel = Array.isArray(raw.defaultSelected)
    ? raw.defaultSelected.map(String).filter(oid => options.some(o => o.id === oid))
    : [];
  const value = kind === 'multi'
    ? (defaultSel.length > 0 ? defaultSel : [options[0].id])
    : (defaultSel[0] || options[0].id);
  return { id, question, ...(why ? { why } : {}), kind, options, value };
}

function extractPromptFactsHeuristic(objective, { taskDomain, lang }) {
  const text = String(objective ?? '').trim();
  const isRu = lang === 'ru';
  const facts = [];
  if (/\b(telegram|telethon|tdlib)\b|телеграм|тг\b/i.test(text)) {
    facts.push(isRu ? 'Источник: Telegram MCP' : 'Source: Telegram MCP');
  }
  if (/\b(yandex|mail|email|gmail)\b|почт/i.test(text)) {
    facts.push(isRu ? 'Источник: почта / отправленные' : 'Source: Email / Sent folder');
  }
  if (/\b(benchmark|eval|holdout|a2a|e2e|test)\b|бенчмарк|тест/i.test(text)) {
    facts.push(isRu ? 'Обязательны бенчмарки и проверки' : 'Benchmarks & verification required');
  }
  if (/\b(skill|mcp|plugin|cli)\b|скилл|плагин/i.test(text)) {
    facts.push(isRu ? 'Формат: рабочий скилл / тул' : 'Output: working skill / tool');
  }
  if (/\b(rate[- ]?limit|throttl)\b|рейтлимит/i.test(text)) {
    facts.push(isRu ? 'Учтён рейтлимитинг и поэтапный сбор' : 'Rate-limiting & incremental extraction noted');
  }
  if (/выбери сам|на тебе|реши сам|at your discretion|your call/i.test(text)) {
    facts.push(isRu ? 'Архитектура и методология делегированы фабрике' : 'Architecture & methodology delegated to factory');
  }
  if (facts.length === 0 && taskDomain?.label) {
    facts.push(isRu ? `Профиль задачи: ${taskDomain.label}` : `Task profile: ${taskDomain.label}`);
  }
  return facts.slice(0, 6);
}

function isDetailedObjective(objective) {
  const text = String(objective ?? '').trim();
  const lineCount = text.split(/\r?\n/).filter(l => l.trim()).length;
  const delegatesArch = /выбери сам|на тебе|реши сам|вся архитектура на тебе|at your discretion/i.test(text);
  return text.length >= 420 || lineCount >= 4 || delegatesArch;
}

function buildDefaultAssistantMessage({ objective, taskDomain, recommendedAmbition, detectedCapabilities, lang }) {
  const detailed = isDetailedObjective(objective);
  const capSummary = [];
  if (detectedCapabilities.gitRepo) capSummary.push('Git');
  if (detectedCapabilities.telegram) capSummary.push('Telegram MCP');
  if (detectedCapabilities.webSearch) capSummary.push('Web Search');
  if (detectedCapabilities.shell) capSummary.push('Shell');
  if (detectedCapabilities.testRunners?.length) capSummary.push(`Tests: ${detectedCapabilities.testRunners.join(', ')}`);
  const capText = capSummary.length > 0 ? capSummary.join(' · ') : (lang === 'ru' ? 'базовые инструменты' : 'standard tools');

  if (lang === 'ru') {
    if (detailed) {
      return `ТЗ подробное и самодостаточное (**${taskDomain.label}**, режим **${recommendedAmbition}**). `
        + `Доступно в окружении: ${capText}. Лишних вопросов нет — можно сразу запускать синтез плана.`;
    }
    return `Задача классифицирована как **${taskDomain.label}** (рекомендуемый режим: **${recommendedAmbition}**). `
      + `Окружение: ${capText}. При желании уточните детали ниже или сразу запускайте проектирование.`;
  }
  if (detailed) {
    return `Your brief is clear and comprehensive (**${taskDomain.label}**, **${recommendedAmbition}** mode). `
      + `Environment ready: ${capText}. No extra clarifications needed — ready to synthesize the factory plan.`;
  }
  return `Classified task as **${taskDomain.label}** (recommended ambition: **${recommendedAmbition}**). `
    + `Detected environment capabilities: ${capText}. Confirm or tweak details below before we synthesize the factory plan.`;
}

function buildDefaultFollowUpQuestions({ objective, taskDomain, detectedCapabilities, lang }) {
  if (isDetailedObjective(objective)) return [];
  if (lang === 'ru') {
    const qs = [];
    if (isSkillOrBuildObjective('', taskDomain) || taskDomain.primary === 'coding' || taskDomain.primary === 'hybrid') {
      qs.push('Есть ли целевой репозиторий/папка или ограничения, которые важно учесть?');
    } else {
      qs.push('Есть ли приоритетные источники или целевой формат финального результата?');
    }
    if (!detectedCapabilities.telegram && !detectedCapabilities.webSearch) {
      qs.push('Какие локальные файлы или репозитории считать первичными?');
    }
    return qs.slice(0, 2);
  }
  return [
    'Are there specific target directories, services, or hard constraints to honor?',
  ];
}

/**
 * Semi-Chat A2UI Pre-Flight Intake Engine.
 *
 * Probes live environment capabilities, recommends ambition tier and blueprint,
 * generates interactive A2UI controls (`multi-select`, `slider`, `segmented`, `toggles`),
 * supports conversational refinement (`replyIntake`), and compiles an immutable
 * `intakeContract` for `startOrchestratedRun`.
 */
export class IntakeEngine {
  constructor(ctx, { catalogService = null, narratorService = null } = {}) {
    this.ctx = ctx;
    this.catalogService = catalogService;
    this.narratorService = narratorService;
    /** @type {Map<string, object>} */
    this.sessions = new Map();
  }

  _rememberSession(intakeId, state) {
    if (this.sessions.has(intakeId)) this.sessions.delete(intakeId);
    this.sessions.set(intakeId, state);
    while (this.sessions.size > MAX_INTAKE_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      this.sessions.delete(oldestKey);
    }
  }

  getIntake(intakeId) {
    const state = this.sessions.get(intakeId);
    return state ? structuredClone(state) : null;
  }

  /**
   * Inspect live DSH `ctx.tools` (both native `getAll()` and PTC `names().known`),
   * workspace context, and model catalog to report real available capabilities cleanly.
   */
  probeEnvironmentCapabilities(workspaceContext = null, catalog = null) {
    const toolNames = [];
    const toolsSvc = getSvc(this.ctx, 'tools');
    if (toolsSvc) {
      if (typeof toolsSvc.names === 'function') {
        try {
          const info = toolsSvc.names();
          if (info?.known) {
            for (const name of info.known) toolNames.push(String(name));
          }
        } catch {}
      }
      if (typeof toolsSvc.getAll === 'function') {
        try {
          for (const tool of toolsSvc.getAll()) {
            if (tool?.name) toolNames.push(tool.name);
          }
        } catch {
          // Non-fatal probe error
        }
      }
    }

    const uniqueTools = [...new Set(toolNames)].sort();
    const hasMatch = re => uniqueTools.some(n => re.test(n));

    const toolMcpServers = uniqueTools
      .map((n) => {
        const m = /^mcp__([a-z0-9][a-z0-9._-]*?)__/i.exec(n)
          ?? /^mcp_([^_]+)_/i.exec(n)
          ?? /^(telegram|github|gitlab|jira|figma|docker|kubernetes|chrome-devtools|playwright|gmail|gcalendar|gdocs|gdrive|gsheets|gslides|context7)[_.:-]/i.exec(n);
        return m ? m[1].toLowerCase() : null;
      })
      .filter(Boolean);

    const localMcpScope = getSvc(this.ctx, 'localMcpScope');
    let configuredMcpServers = [];
    if (localMcpScope && typeof localMcpScope.listConfiguredServers === 'function') {
      try {
        const raw = localMcpScope.listConfiguredServers();
        if (Array.isArray(raw)) {
          configuredMcpServers = raw
            .filter(s => s && typeof s === 'object' && s.id)
            .map(s => ({
              id: String(s.id).trim().toLowerCase(),
              ...(typeof s.name === 'string' && s.name.trim() ? { name: s.name.trim() } : {}),
              ...(typeof s.description === 'string' && s.description.trim() ? { description: s.description.trim() } : {}),
              tags: Array.isArray(s.tags) ? s.tags.map(String).filter(Boolean) : [],
              ...(typeof s.readOnlyHint === 'boolean' ? { readOnlyHint: s.readOnlyHint } : {}),
              enabled: s.enabled !== false,
            }));
        }
      } catch {
        configuredMcpServers = [];
      }
    }

    const mcpServers = [...new Set([
      ...toolMcpServers,
      ...configuredMcpServers.filter(s => s.enabled !== false).map(s => s.id),
    ])];

    const providers = Array.isArray(catalog?.providers)
      ? catalog.providers.map(p => ({
          id: p.id,
          name: p.name ?? p.id,
          driver: p.driver ?? 'native',
          transportKind: p.transportKind ?? 'native-spawn',
          modelCount: Array.isArray(p.models) ? p.models.length : 0,
          quotaRemaining: typeof p.quota?.remainingPercent === 'number' ? p.quota.remainingPercent : null,
        }))
      : [];

    const hasFsTool = hasMatch(/^(?:read|write|edit|apply_patch|glob|grep|read_file|write_file|edit_file)$/i);
    const hasWorkspaceFs = Boolean(workspaceContext?.cwd || getSvc(this.ctx, 'workingDirectory'));

    return {
      telegram: hasMatch(/telegram|^tg_/i),
      webSearch: hasMatch(/web_smart|web_search|web_fetch|google_search|search_web|^web_/i),
      shell: hasMatch(/^(?:bash|shell|exec|run_command|terminal)$/i) || Boolean(getSvc(this.ctx, 'shell')),
      filesystem: hasFsTool || hasWorkspaceFs,
      gitRepo: Boolean(workspaceContext?.isGitRepo),
      gitRoot: workspaceContext?.gitRoot ?? null,
      testRunners: Array.isArray(workspaceContext?.detectedChecks)
        ? workspaceContext.detectedChecks.map(c => c.name).filter(Boolean)
        : [],
      mcpServers,
      configuredMcpServers,
      toolCount: uniqueTools.length,
      availableProviders: providers,
      availableModelsCount: Array.isArray(catalog?.models) ? catalog.models.length : 0,
    };
  }

  /**
   * Fast non-destructive Pre-Flight Readiness Probe (<= 2.5s):
   * checks target workspace/git state, provider quotas, external CLI binaries, and required MCP connectors
   * before tokens are burned on planning/execution.
   */
  async probePreFlightReadiness({ objective = '', cwd = null, workspaceContext = null, catalog = null, detectedCapabilities = null, lang = 'en', settings = {}, signal = null } = {}) {
    const isRu = lang === 'ru';
    const checks = [];
    const caps = detectedCapabilities ?? this.probeEnvironmentCapabilities(workspaceContext, catalog);

    // 1. Target workspace & Git readiness
    const targetDir = cwd || workspaceContext?.cwd || null;
    if (targetDir) {
      let exists = false;
      try { exists = existsSync(targetDir) && statSync(targetDir).isDirectory(); } catch {}
      if (!exists) {
        checks.push({
          id: 'workspace',
          kind: 'workspace',
          status: 'warn',
          label: isRu ? 'Целевая папка' : 'Target Folder',
          detail: isRu ? `Папка не существует: ${targetDir}` : `Directory does not exist: ${targetDir}`,
        });
      } else if (workspaceContext?.isGitRepo) {
        const hasCommits = await hasGitCommits(workspaceContext.gitRoot || targetDir, signal).catch(() => false);
        checks.push({
          id: 'workspace',
          kind: 'workspace',
          status: hasCommits ? 'ok' : 'warn',
          label: 'Git Worktrees',
          detail: hasCommits
            ? (isRu ? `Git-репозиторий готов (${workspaceContext.gitRoot || targetDir})` : `Git repository ready (${workspaceContext.gitRoot || targetDir})`)
            : (isRu ? 'Git-репозиторий без коммитов — worktrees недоступны до первого коммита' : 'Git repository has 0 commits — worktrees require an initial commit'),
        });
      } else {
        checks.push({
          id: 'workspace',
          kind: 'workspace',
          status: 'ok',
          label: isRu ? 'Рабочая папка' : 'Workspace Folder',
          detail: isRu ? `Режим Artifact Workspace (${targetDir})` : `Artifact Workspace mode (${targetDir})`,
        });
      }
    }

    // 2. Provider quota health
    const provs = Array.isArray(caps.availableProviders) ? caps.availableProviders : [];
    const lowQuotaProvs = provs.filter(p => typeof p.quotaRemaining === 'number' && p.quotaRemaining < 15);
    if (provs.length === 0) {
      checks.push({
        id: 'providers',
        kind: 'quota',
        status: 'warn',
        label: isRu ? 'Провайдеры моделей' : 'Model Providers',
        detail: isRu ? 'Нет обнаруженных провайдеров в каталоге' : 'No providers detected in catalog',
      });
    } else if (lowQuotaProvs.length > 0) {
      checks.push({
        id: 'quota',
        kind: 'quota',
        status: lowQuotaProvs.some(p => p.quotaRemaining <= 1) ? 'warn' : 'ok',
        label: isRu ? 'Квоты провайдеров' : 'Provider Quotas',
        detail: isRu
          ? `Низкий остаток: ${lowQuotaProvs.map(p => `${p.name} (${Math.round(p.quotaRemaining)}%)`).join(', ')}`
          : `Low quota: ${lowQuotaProvs.map(p => `${p.name} (${Math.round(p.quotaRemaining)}%)`).join(', ')}`,
      });
    } else {
      checks.push({
        id: 'quota',
        kind: 'quota',
        status: 'ok',
        label: isRu ? 'Провайдеры и квоты' : 'Providers & Quotas',
        detail: isRu ? `${provs.length} провайдер(ов), ${caps.availableModelsCount} моделей готовы` : `${provs.length} provider(s), ${caps.availableModelsCount} models ready`,
      });
    }

    // 3. External CLI binary probe for Agent Hub CLI drivers (non-blocking, bounded 1s)
    const cliBinByDriver = { codex: 'codex', 'claude-code': 'claude' };
    const extCliProvs = provs.filter(p => p.transportKind === 'external-cli' && cliBinByDriver[p.driver]);
    if (extCliProvs.length > 0 && !signal?.aborted) {
      await Promise.all(extCliProvs.slice(0, 3).map(async (p) => {
        const bin = cliBinByDriver[p.driver];
        try {
          await execFileAsync('which', [bin], { timeout: 1000, signal: signal ?? undefined });
          checks.push({
            id: `cli-${p.id}`,
            kind: 'cli',
            status: 'ok',
            label: `${p.name} CLI`,
            detail: isRu ? `CLI \`${bin}\` найден` : `CLI \`${bin}\` available`,
          });
        } catch {
          checks.push({
            id: `cli-${p.id}`,
            kind: 'cli',
            status: 'warn',
            label: `${p.name} CLI`,
            detail: isRu ? `Бинарник \`${bin}\` не найден в PATH` : `Binary \`${bin}\` not found on PATH`,
          });
        }
      }));
    }

    // 4. External MCP connectors referenced by objective. This is an advisory hint only:
    // research workers receive MCP tools only when the server is both connected and listed
    // in the explicit `researchMcpServers` allowlist.
    const wantedServers = inferRelevantMcpServers(objective, null, caps.configuredMcpServers ?? null);
    if (wantedServers.length > 0) {
      const connected = new Set((caps.mcpServers ?? []).map(s => s.toLowerCase()));
      const allowed = new Set((Array.isArray(settings?.researchMcpServers) ? settings.researchMcpServers : []).map(s => String(s).toLowerCase()));
      const missing = wantedServers.filter((s) => {
        const isConnected = connected.has(s) || [...connected].some(c => c.includes(s) || s.includes(c));
        return !isConnected || !allowed.has(s);
      });
      if (missing.length > 0) {
        checks.push({
          id: 'mcp-connectors',
          kind: 'mcp',
          status: 'warn',
          label: isRu ? 'Внешние коннекторы MCP' : 'External MCP Connectors',
          detail: isRu
            ? `Упомянуты в задаче, но не включены для research-этапов (нет в researchMcpServers или не подключены): ${missing.slice(0, 4).join(', ')}`
            : `Mentioned in task but not enabled for research stages (missing from researchMcpServers allowlist or not connected): ${missing.slice(0, 4).join(', ')}`,
        });
      }
    }

    return checks;
  }

  async startIntake({
    sessionId = null,
    cwd = null,
    objective,
    ambitionMode = 'auto',
    blueprintId = null,
    lang = null,
    workspaceContext = null,
    settings = {},
    signal = null,
  } = {}) {
    const cleanObjective = String(objective ?? '').trim();
    if (!cleanObjective) {
      throw new ValidationError('Intake requires a non-empty task objective');
    }
    if (cleanObjective.length > 32_000) {
      throw new ValidationError('Task objective exceeds maximum length (32000 characters)');
    }

    const resolvedLang = detectLanguage(cleanObjective, lang);
    const catalog = this.catalogService && typeof this.catalogService.listCatalog === 'function'
      ? await this.catalogService.listCatalog({ benchmarkOverrides: settings?.benchmarkOverrides }).catch(() => ({ providers: [], models: [] }))
      : { providers: [], models: [] };

    const taskDomain = classifyTaskDomain(cleanObjective, workspaceContext);
    const recommendedBp = pickRecommendedBlueprint(cleanObjective, workspaceContext, taskDomain);
    const recommendedTemplateId = blueprintId || recommendedBp?.id || null;
    const normalizedRequestedAmbition = VALID_AMBITION_MODES.has(ambitionMode) ? ambitionMode : 'auto';
    const recommendedAmbition = recommendAmbitionMode(cleanObjective, normalizedRequestedAmbition, taskDomain);
    const detectedCapabilities = this.probeEnvironmentCapabilities(workspaceContext, catalog);
    const readinessChecks = await this.probePreFlightReadiness({
      objective: cleanObjective,
      cwd,
      workspaceContext,
      catalog,
      detectedCapabilities,
      lang: resolvedLang,
      settings,
      signal,
    }).catch(() => []);

    const controls = buildDefaultControls({
      objective: cleanObjective,
      taskDomain,
      ambitionMode: recommendedAmbition,
      lang: resolvedLang,
    });
    let assistantMessage = buildDefaultAssistantMessage({
      objective: cleanObjective,
      taskDomain,
      recommendedAmbition,
      detectedCapabilities,
      lang: resolvedLang,
    });
    let followUpQuestions = buildDefaultFollowUpQuestions({
      objective: cleanObjective,
      taskDomain,
      detectedCapabilities,
      lang: resolvedLang,
    });
    let extractedFacts = extractPromptFactsHeuristic(cleanObjective, { taskDomain, lang: resolvedLang });
    let clarificationCards = [];
    let readiness = isDetailedObjective(cleanObjective) ? 'ready' : 'needs_clarification';

    // Optional fast direct LLM tailoring (strictly validated; deterministic fallback always ready)
    if (this.narratorService && settings?.enableNarrator !== false && !signal?.aborted) {
      const route = this.narratorService.resolveNarratorRoute(catalog, settings);
      if (route) {
        const llmRes = await this.narratorService.callDirectLlm({
          route,
          system: [
            'You are the Adaptive Pre-Flight Intake Architect for DeepSeek Agent Factory.',
            `Respond in ${resolvedLang === 'ru' ? 'Russian' : 'English'}.`,
            'Read the ENTIRE objective carefully before asking anything.',
            'STRICT RULES:',
            '1. First list concrete decisions/sources/constraints ALREADY answered in the prompt in `extractedFacts` (3-6 short bullet tags).',
            '2. NEVER ask about anything already stated in the prompt or explicitly delegated to the agent ("выбери сам", "на тебе", etc.).',
            '3. NEVER invent meaningless numeric sliders (like "quality 1..100" or "style fidelity 1..100").',
            '4. If the prompt is already comprehensive and unambiguous, set `"readiness": "ready"`, `"clarificationCards": []`, `"followUpQuestions": []`.',
            '5. ONLY if there are genuine high-leverage ambiguities (e.g., unknown target directory/repo, real external side-effects vs drafts, conflicting architectural trade-offs), return 1-3 crisp `clarificationCards` with concrete `single` or `multi` options.',
            'Return ONLY valid JSON: {"readiness": "ready"|"needs_clarification", "assistantMessage": string, "extractedFacts": string[], "clarificationCards": Array<{id, question, why?, kind: "single"|"multi", options: Array<{id, label, hint?}>, defaultSelected?: string[]}>, "followUpQuestions": string[]}.',
          ].join('\n'),
          user: JSON.stringify({
            objective: cleanObjective.slice(0, 12_000),
            taskDomain: taskDomain.label,
            recommendedAmbition,
            recommendedTemplateId,
            detectedCapabilities: {
              gitRepo: detectedCapabilities.gitRepo,
              telegram: detectedCapabilities.telegram,
              webSearch: detectedCapabilities.webSearch,
              shell: detectedCapabilities.shell,
              filesystem: detectedCapabilities.filesystem,
              testRunners: detectedCapabilities.testRunners,
              mcpServers: detectedCapabilities.mcpServers,
            },
            existingControlIds: controls.map(c => c.id),
          }),
          maxTokens: 1024,
          timeoutMs: 12_000,
          sessionId,
          signal,
        });
        if (llmRes.ok && llmRes.text) {
          const parsed = parseFencedJsonResult(llmRes.text) ?? (() => {
            try { return JSON.parse(llmRes.text); } catch { return null; }
          })();
          if (parsed && typeof parsed === 'object') {
            if (typeof parsed.assistantMessage === 'string' && parsed.assistantMessage.trim()) {
              assistantMessage = parsed.assistantMessage.trim().slice(0, 900);
            }
            if (Array.isArray(parsed.extractedFacts)) {
              const cleanFacts = parsed.extractedFacts.map(x => String(x ?? '').trim().slice(0, 120)).filter(Boolean).slice(0, 6);
              if (cleanFacts.length > 0) extractedFacts = cleanFacts;
            }
            if (Array.isArray(parsed.clarificationCards)) {
              clarificationCards = parsed.clarificationCards
                .slice(0, 3)
                .map((c, idx) => sanitizeClarificationCard(c, idx))
                .filter(Boolean);
            }
            if (Array.isArray(parsed.followUpQuestions)) {
              followUpQuestions = parsed.followUpQuestions
                .map(q => String(q ?? '').trim())
                .filter(Boolean)
                .slice(0, 2);
            }
            if (parsed.readiness === 'ready' || parsed.readiness === 'needs_clarification') {
              // Preserve LLM-supplied clarificationCards if present instead of silently discarding them
              readiness = clarificationCards.length > 0 ? 'needs_clarification' : parsed.readiness;
            } else {
              readiness = (clarificationCards.length === 0 && followUpQuestions.length === 0) ? 'ready' : 'needs_clarification';
            }
            if (readiness === 'ready') {
              followUpQuestions = [];
            }
            if (Array.isArray(parsed.extraControls)) {
              const existingIds = new Set(controls.map(c => c.id));
              for (const rawCtrl of parsed.extraControls.slice(0, 2)) {
                const safe = sanitizeExtraControl(rawCtrl);
                if (safe && !existingIds.has(safe.id)) {
                  existingIds.add(safe.id);
                  controls.push(safe);
                }
              }
            }
          }
        }
      }
    }

    const now = Date.now();
    const intakeId = `intake-${now.toString(36)}-${randomUUID().slice(0, 6)}`;
    const cardControlValues = {};
    for (const card of clarificationCards) {
      cardControlValues[`card_${card.id}`] = structuredClone(card.value);
    }
    const state = {
      intakeId,
      sessionId,
      cwd,
      objective: cleanObjective,
      lang: resolvedLang,
      taskDomain,
      ambitionMode: normalizedRequestedAmbition,
      recommendedAmbition,
      blueprintId: blueprintId ?? null,
      recommendedTemplateId,
      detectedCapabilities,
      readinessChecks,
      readiness,
      extractedFacts,
      clarificationCards,
      controls,
      controlValues: { ...extractControlValues(controls), ...cardControlValues },
      assistantMessage,
      followUpQuestions,
      messages: [
        { role: 'assistant', text: assistantMessage, at: now },
      ],
      finalized: false,
      contract: null,
      createdAt: now,
      updatedAt: now,
    };

    this._rememberSession(intakeId, state);
    return structuredClone(state);
  }

  async replyIntake(intakeId, {
    userMessage = '',
    controlValues = null,
    ambitionMode = null,
    blueprintId = undefined,
    lang = null,
    settings = {},
    signal = null,
  } = {}) {
    const state = this.sessions.get(intakeId);
    if (!state) throw new NotFoundError(`Intake session "${intakeId}" not found`);

    const now = Date.now();
    if (lang === 'ru' || lang === 'en') state.lang = lang;
    if (ambitionMode && VALID_AMBITION_MODES.has(ambitionMode)) {
      state.ambitionMode = ambitionMode;
      if (ambitionMode !== 'auto') state.recommendedAmbition = ambitionMode;
    }
    if (blueprintId !== undefined) {
      state.blueprintId = blueprintId || null;
      if (blueprintId) state.recommendedTemplateId = blueprintId;
    }
    if (controlValues && typeof controlValues === 'object') {
      applyControlValuesToControls(state.controls, controlValues);
      // Preserve & update interactive clarification card answers across reply turns!
      for (const card of state.clarificationCards ?? []) {
        const key = `card_${card.id}`;
        if (key in controlValues) {
          card.value = structuredClone(controlValues[key]);
        }
      }
      const cardMap = {};
      for (const card of state.clarificationCards ?? []) {
        cardMap[`card_${card.id}`] = structuredClone(card.value);
      }
      state.controlValues = { ...extractControlValues(state.controls), ...cardMap };
    }

    const trimmedMsg = String(userMessage ?? '').trim().slice(0, 4000);
    if (trimmedMsg) {
      state.messages.push({ role: 'user', text: trimmedMsg, at: now });
      if (state.messages.length > 50) state.messages = state.messages.slice(-50);
    }

    const isRu = state.lang === 'ru';
    let assistantMessage = trimmedMsg
      ? (isRu
          ? `Принято: «${trimmedMsg.slice(0, 140)}». Параметры и контракт запуска обновлены — можете нажимать «Собрать план».`
          : `Noted: "${trimmedMsg.slice(0, 140)}". Your intake preferences and contract are updated — ready to synthesize the plan.`)
      : (isRu
          ? 'Параметры обновлены. Готово к запуску синтеза графа.'
          : 'Preferences updated. Ready to launch plan synthesis.');
    let followUpQuestions = [];

    if (this.narratorService && settings?.enableNarrator !== false && trimmedMsg && !signal?.aborted) {
      const catalog = this.catalogService && typeof this.catalogService.listCatalog === 'function'
        ? await this.catalogService.listCatalog({ benchmarkOverrides: settings?.benchmarkOverrides }).catch(() => ({ providers: [], models: [] }))
        : { providers: [], models: [] };
      const route = this.narratorService.resolveNarratorRoute(catalog, settings);
      if (route) {
        const llmRes = await this.narratorService.callDirectLlm({
          route,
          system: [
            'You are refining a Pre-Flight Intake contract for DeepSeek Agent Factory.',
            `Respond concisely in ${isRu ? 'Russian' : 'English'}.`,
            'Return ONLY valid JSON: {"assistantMessage": string, "followUpQuestions": string[], "recommendedAmbition"?: "standard"|"masterpiece"}.',
          ].join('\n'),
          user: JSON.stringify({
            objective: state.objective.slice(0, 800),
            currentValues: state.controlValues,
            history: state.messages.slice(-6),
            userMessage: trimmedMsg.slice(0, 800),
          }),
          maxTokens: 384,
          timeoutMs: 10_000,
          sessionId: state.sessionId,
          signal,
        });
        if (llmRes.ok && llmRes.text) {
          const parsed = parseFencedJsonResult(llmRes.text) ?? (() => {
            try { return JSON.parse(llmRes.text); } catch { return null; }
          })();
          if (parsed && typeof parsed === 'object') {
            if (typeof parsed.assistantMessage === 'string' && parsed.assistantMessage.trim()) {
              assistantMessage = parsed.assistantMessage.trim().slice(0, 900);
            }
            if (Array.isArray(parsed.followUpQuestions)) {
              followUpQuestions = parsed.followUpQuestions
                .map(q => String(q ?? '').trim())
                .filter(Boolean)
                .slice(0, 2);
            }
            if (parsed.recommendedAmbition && VALID_AMBITION_MODES.has(parsed.recommendedAmbition)) {
              state.recommendedAmbition = parsed.recommendedAmbition;
            }
          }
        }
      }
    }

    state.assistantMessage = assistantMessage;
    state.followUpQuestions = followUpQuestions;
    state.messages.push({ role: 'assistant', text: assistantMessage, at: Date.now() });
    if (state.messages.length > 50) state.messages = state.messages.slice(-50);
    state.updatedAt = Date.now();
    return structuredClone(state);
  }

  finalizeIntake(intakeId, {
    controlValues = null,
    ambitionMode = null,
    blueprintId = undefined,
    userNotes = '',
  } = {}) {
    const state = this.sessions.get(intakeId);
    if (!state) throw new NotFoundError(`Intake session "${intakeId}" not found`);

    if (ambitionMode && VALID_AMBITION_MODES.has(ambitionMode)) {
      state.ambitionMode = ambitionMode;
      if (ambitionMode !== 'auto') state.recommendedAmbition = ambitionMode;
    }
    if (blueprintId !== undefined) {
      state.blueprintId = blueprintId || null;
    }
    if (controlValues && typeof controlValues === 'object') {
      applyControlValuesToControls(state.controls, controlValues);
      for (const card of state.clarificationCards ?? []) {
        const key = `card_${card.id}`;
        if (key in controlValues) {
          card.value = structuredClone(controlValues[key]);
        }
      }
    }
    const cardMap = {};
    for (const card of state.clarificationCards ?? []) {
      cardMap[`card_${card.id}`] = structuredClone(card.value);
    }
    state.controlValues = { ...extractControlValues(state.controls), ...cardMap };

    const trimmedNotes = String(userNotes ?? '').trim().slice(0, 2000);
    if (trimmedNotes) {
      state.messages.push({ role: 'user', text: trimmedNotes, at: Date.now() });
      if (state.messages.length > 50) state.messages = state.messages.slice(-50);
    }

    const deliverablesCtrl = state.controls.find(c => c.id === 'deliverables');
    const selectedDeliverableIds = Array.isArray(deliverablesCtrl?.value) ? deliverablesCtrl.value : [];
    const deliverableLabels = selectedDeliverableIds.map((id) => {
      const opt = deliverablesCtrl?.options?.find(o => o.id === id);
      return opt ? `${id}: ${opt.label}` : id;
    });

    const permissionsCtrl = state.controls.find(c => c.id === 'permissions');
    const permissions = permissionsCtrl?.value && typeof permissionsCtrl.value === 'object'
      ? { ...permissionsCtrl.value }
      : { allowLocalInstall: false, allowRunServers: true, draftsOnly: true };

    const parallelismCtrl = state.controls.find(c => c.id === 'parallelism');
    const parallelism = Number.isFinite(Number(parallelismCtrl?.value)) ? Number(parallelismCtrl.value) : 6;

    const rigorCtrl = state.controls.find(c => c.id === 'reviewRigor');
    const reviewRigor = typeof rigorCtrl?.value === 'string' ? rigorCtrl.value : 'strict';

    const standardIds = new Set(['deliverables', 'permissions', 'parallelism', 'reviewRigor']);
    const customControls = {};
    for (const c of state.controls) {
      if (!standardIds.has(c.id)) {
        customControls[c.id] = { label: c.label, value: structuredClone(c.value) };
      }
    }
    const clarificationAnswers = [];
    for (const card of state.clarificationCards ?? []) {
      const selectedIds = Array.isArray(card.value) ? card.value : (card.value ? [card.value] : []);
      const labels = selectedIds
        .map(oid => card.options?.find(o => o.id === oid)?.label ?? oid)
        .filter(Boolean);
      if (labels.length > 0) {
        clarificationAnswers.push(`${card.question} -> ${labels.join(', ')}`);
        customControls[`card_${card.id}`] = { label: card.question, value: labels };
      }
    }

    const clarifications = [
      ...clarificationAnswers,
      ...state.messages
        .filter(m => m.role === 'user' && m.text)
        .map(m => m.text),
    ].slice(-20);

    const resolvedAmbition = state.ambitionMode !== 'auto'
      ? state.ambitionMode
      : state.recommendedAmbition;
    const resolvedBlueprintId = state.blueprintId ?? null;

    const summaryParts = [
      `Ambition: ${resolvedAmbition}`,
      `Deliverables: ${selectedDeliverableIds.join(', ') || 'standard'}`,
      `Review rigor: ${reviewRigor}, parallelism: ${parallelism}`,
      `Permissions: allowLocalInstall=${Boolean(permissions.allowLocalInstall)}, allowRunServers=${Boolean(permissions.allowRunServers)}, draftsOnly=${Boolean(permissions.draftsOnly)}`,
      clarifications.length > 0 ? `User clarifications: ${clarifications.join(' | ')}` : '',
    ].filter(Boolean);

    const contract = {
      intakeId,
      ambitionMode: resolvedAmbition,
      blueprintId: resolvedBlueprintId,
      recommendedTemplateId: state.recommendedTemplateId,
      deliverables: selectedDeliverableIds,
      deliverableLabels,
      permissions,
      parallelism,
      reviewRigor,
      customControls,
      clarifications,
      detectedCapabilities: structuredClone(state.detectedCapabilities),
      summary: summaryParts.join(' · '),
    };

    state.finalized = true;
    state.contract = contract;
    state.updatedAt = Date.now();

    return {
      intakeId,
      contract: structuredClone(contract),
      state: structuredClone(state),
    };
  }
}
