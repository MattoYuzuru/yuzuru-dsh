/**
 * Browser half of `@local/dsh-web-smart`.
 *
 * Registers natively in DeepSeek Harness 0.3.x:
 *  - `plugins.bundle.config` (key: '@local/dsh-web-smart') — full observability,
 *    search policy & Google Grounding quota/cooldown management, fetch/extract/MCP
 *    toggles, provider status diagnostics, quick Test Bench, and recent activity table.
 *  - `plugins.bundle.activation` (key: '@local/dsh-web-smart') — first-enable
 *    onboarding dialog linking straight into plugin settings.
 *
 * Uses pure `React.createElement` (no JSX) and verified DSH `--dsw-*` semantic tokens.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-web-smart',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React
    const useRef = React.useRef || ((init) => useState({ current: init })[0])

    const PKG_NAME = '@local/dsh-web-smart'
    const NS = 'web-smart'
    const API_STATUS = '/api/web-smart'
    const API_CONFIG = '/api/web-smart/config'
    const API_CACHE_CLEAR = '/api/web-smart/cache/clear'
    const API_COOLDOWN_CLEAR = '/api/web-smart/cooldown/clear'
    const API_TEST = '/api/web-smart/test'

    const en = {
      title: 'Smart Web Research',
      subtitle: 'Free-first Google Grounding search, shared async L1/L2 caching, Readability + PDF cleaning, domain adapters, and focused `web_extract`.',
      refresh: 'Refresh',
      autoRefresh: 'Auto-refresh (10s)',
      clearCache: 'Clear cache',
      clearing: 'Clearing…',
      cacheCleared: 'Cache cleared ({mem} memory, {disk} disk)',
      clearCooldown: 'Clear cooldown',
      clearingCooldown: 'Clearing…',
      cooldownCleared: 'Gemini cooldown cleared',
      save: 'Save settings',
      saving: 'Saving…',
      saved: 'Saved',
      savedProfile: 'Saved to DSH profile',
      readOnlyNotice: 'Config editor is unavailable in this profile; changes apply until restart.',
      maxBodyChars: 'Fetch max chars',
      maxOutputChars: 'Extract max chars',
      cacheTtlMin: 'Cache TTL (min, 0 = off)',
      fetchTimeoutMs: 'Fetch timeout (ms)',
      metricSearches: 'Searches',
      metricFetches: 'Fetches & Extracts',
      metricCacheHit: 'Cache hit rate',
      metricFreeSearch: 'Free search %',
      metricTokensSaved: 'Est. tokens saved',
      metricAvgLatency: 'Avg latency',
      searchQuotaTitle: 'Search policy & Google Grounding quota',
      searchQuotaSub: 'Choose how `smart-search` routes between free Gemini Google Search grounding and fallback providers.',
      searchPolicy: 'Search routing policy',
      policyFreeFirst: 'Free-first (Gemini Grounding → Fallback)',
      policyDeepseekFirst: 'DeepSeek-first (Fallback → Gemini)',
      policyParallelMerge: 'Parallel merge (Gemini + Fallback)',
      groundingEnabled: 'Enable Google Grounding (Gemini)',
      groundingModel: 'Gemini model',
      dailyQuotaLimit: 'Daily quota limit (0 = unlimited)',
      quotaUsage: 'Search today: {used} / {limit} ({remaining} remaining) · Extract: {extractUsed} · Resets midnight PT',
      quotaUnlimited: 'Search today: {used} (Unlimited) · Extract: {extractUsed} · Resets midnight PT',
      keyReady: 'API key configured ({source})',
      keyMissing: 'API key missing (set GEMINI_API_KEY or GOOGLE_AI_SEARCH_API_KEY)',
      inSearchCooldown: 'Search cooldown until {time}',
      inExtractCooldown: 'Extract cooldown until {time}',
      activeProviders: 'Active DSH providers',
      registeredProviders: 'Registered providers',
      providerMismatchWarn: 'DSH is currently routing web traffic to search="{search}", fetch="{fetch}". Select "smart-search" and "smart-fetch" in DSH Web Settings to activate Smart Web Research.',
      featuresTitle: 'Fetch, Extract, Cache & MCP settings',
      featuresSub: 'Toggle cleaning pipelines, domain adapters, LLM extraction, cache TTL, and standalone MCP access.',
      enableReadability: 'Readability HTML cleaning (strip nav/boilerplate)',
      enablePdfExtract: 'Native PDF text extraction (reading order)',
      enableGithubRewrite: 'GitHub blob / repo → raw content rewrite',
      enableArxivAdapter: 'ArXiv abstract / HTML paper adapter',
      enableSpaFallback: 'SPA / WAF / transport fallback extraction',
      enableJinaFallback: 'Jina Reader fallback (external)',
      enableExtractTool: 'Enable `web_extract` model tool',
      enableLlmExtract: 'Use LLM extraction in `web_extract` when available',
      enableCache: 'Enable shared L1/L2 cache',
      enableMcp: 'Enable standalone MCP server (`dsh-web-smart-mcp`)',
      cacheInfo: 'Memory entries: {mem} · Coalesced hits: {coal} · Dir: {dir}',
      mcpInfo: 'Standalone MCP session: {searches} searches, {fetches} fetches, {extracts} extracts',
      testTitle: 'Quick Test Bench',
      testSub: 'Run a live search, fetch, or focused extract to inspect active provider, latency, cache status, and output size.',
      testKindSearch: 'Search',
      testKindFetch: 'Fetch',
      testKindExtract: 'Extract',
      testQueryPlaceholder: 'e.g. DeepSeek Harness plugin architecture',
      testUrlPlaceholder: 'https://example.com/docs',
      testFocusPlaceholder: 'e.g. pricing tiers and API rate limits',
      runTest: 'Run test',
      runningTest: 'Running…',
      testMeta: 'Provider: {provider} · Latency: {ms} ms · Cache: {cache} · Output: {out}',
      cacheHitYes: 'HIT',
      cacheHitNo: 'MISS',
      activityTitle: 'Recent activity',
      activityEmpty: 'No web operations recorded yet in this session.',
      colTime: 'Time',
      colType: 'Op',
      colTarget: 'Query / URL',
      colProvider: 'Provider',
      colCache: 'Cache',
      colSaved: 'Saved',
      colLatency: 'Latency',
      colStatus: 'Status',
      statusOk: 'OK',
      statusErr: 'ERR',
      activationTitle: 'Smart Web Research enabled',
      activationBody: 'Free-first Google Grounding search, shared disk caching, Readability/PDF cleaning, and the `web_extract` tool are ready. Open plugin settings to verify your Gemini key and preferences.',
      activationPrimary: 'Open Smart Web settings',
      activationLater: 'Later',
    }

    const ru = {
      title: 'Умный веб-поиск и извлечение',
      subtitle: 'Бесплатный Google Grounding в приоритете, асинхронный L1/L2 кэш, очистка Readability + PDF, адаптеры доменов и целевой `web_extract`.',
      refresh: 'Обновить',
      autoRefresh: 'Автообновление (10с)',
      clearCache: 'Очистить кэш',
      clearing: 'Очистка…',
      cacheCleared: 'Кэш очищен (память: {mem}, диск: {disk})',
      clearCooldown: 'Сбросить паузу',
      clearingCooldown: 'Сброс…',
      cooldownCleared: 'Пауза Gemini сброшена',
      save: 'Сохранить настройки',
      saving: 'Сохранение…',
      saved: 'Сохранено',
      savedProfile: 'Сохранено в профиль DSH',
      readOnlyNotice: 'Редактор конфигурации недоступен в этом профиле; изменения действуют до перезапуска.',
      maxBodyChars: 'Лимит символов web_fetch',
      maxOutputChars: 'Лимит символов web_extract',
      cacheTtlMin: 'TTL кэша (мин, 0 = выкл)',
      fetchTimeoutMs: 'Таймаут загрузки (мс)',
      metricSearches: 'Поисков',
      metricFetches: 'Загрузок и извлечений',
      metricCacheHit: 'Попадания в кэш',
      metricFreeSearch: 'Бесплатный поиск',
      metricTokensSaved: 'Сэкономлено токенов',
      metricAvgLatency: 'Средняя задержка',
      searchQuotaTitle: 'Политика поиска и квота Google Grounding',
      searchQuotaSub: 'Настройте маршрутизацию `smart-search` между бесплатным Gemini Google Grounding и резервными провайдерами.',
      searchPolicy: 'Политика маршрутизации поиска',
      policyFreeFirst: 'Сначала бесплатный (Gemini Grounding → Резерв)',
      policyDeepseekFirst: 'Сначала DeepSeek (Резерв → Gemini)',
      policyParallelMerge: 'Параллельное слияние (Gemini + Резерв)',
      groundingEnabled: 'Включить Google Grounding (Gemini)',
      groundingModel: 'Модель Gemini',
      dailyQuotaLimit: 'Дневной лимит (0 = без лимита)',
      quotaUsage: 'Поиск сегодня: {used} / {limit} (осталось {remaining}) · Extract: {extractUsed} · Сброс в полночь PT',
      quotaUnlimited: 'Поиск сегодня: {used} (без лимита) · Extract: {extractUsed} · Сброс в полночь PT',
      keyReady: 'API-ключ найден ({source})',
      keyMissing: 'API-ключ не найден (задайте GEMINI_API_KEY или GOOGLE_AI_SEARCH_API_KEY)',
      inSearchCooldown: 'Пауза поиска до {time}',
      inExtractCooldown: 'Пауза extract до {time}',
      activeProviders: 'Активные провайдеры DSH',
      registeredProviders: 'Зарегистрированные провайдеры',
      providerMismatchWarn: 'DSH сейчас использует search="{search}", fetch="{fetch}". Выберите «smart-search» и «smart-fetch» в настройках веба DSH.',
      featuresTitle: 'Параметры загрузки, извлечения, кэша и MCP',
      featuresSub: 'Управляйте очисткой HTML, PDF, адаптерами, LLM-экстракцией, TTL кэша и автономным MCP.',
      enableReadability: 'Очистка HTML через Readability (убирает навигацию и шум)',
      enablePdfExtract: 'Встроенное извлечение текста из PDF (порядок чтения)',
      enableGithubRewrite: 'Перезапись GitHub blob / repo → raw-файл',
      enableArxivAdapter: 'Адаптер метаданных и HTML ArXiv',
      enableSpaFallback: 'Резерв для SPA / WAF / сетевых сбоев',
      enableJinaFallback: 'Резерв через Jina Reader (внешний)',
      enableExtractTool: 'Включить инструмент модели `web_extract`',
      enableLlmExtract: 'Использовать LLM в `web_extract`, когда доступно',
      enableCache: 'Включить общий L1/L2 кэш',
      enableMcp: 'Включить автономный MCP-сервер (`dsh-web-smart-mcp`)',
      cacheInfo: 'В памяти: {mem} · Совмещённых запросов: {coal} · Папка: {dir}',
      mcpInfo: 'Автономный MCP: поисков {searches}, загрузок {fetches}, извлечений {extracts}',
      testTitle: 'Быстрая проверка',
      testSub: 'Выполните тестовый поиск, загрузку или извлечение и проверьте провайдера, задержку и размер ответа.',
      testKindSearch: 'Поиск',
      testKindFetch: 'Загрузка',
      testKindExtract: 'Извлечение',
      testQueryPlaceholder: 'например: DeepSeek Harness plugin architecture',
      testUrlPlaceholder: 'https://example.com/docs',
      testFocusPlaceholder: 'например: тарифы и лимиты API',
      runTest: 'Запустить тест',
      runningTest: 'Выполняется…',
      testMeta: 'Провайдер: {provider} · Задержка: {ms} мс · Кэш: {cache} · Вывод: {out}',
      cacheHitYes: 'ХИТ',
      cacheHitNo: 'МИМО',
      activityTitle: 'Недавняя активность',
      activityEmpty: 'В этой сессии веб-запросов ещё не было.',
      colTime: 'Время',
      colType: 'Тип',
      colTarget: 'Запрос / URL',
      colProvider: 'Провайдер',
      colCache: 'Кэш',
      colSaved: 'Экономия',
      colLatency: 'Задержка',
      colStatus: 'Статус',
      statusOk: 'ОК',
      statusErr: 'ОШИБКА',
      activationTitle: 'Умный веб-поиск включён',
      activationBody: 'Бесплатный поиск Google Grounding, общий дисковый кэш, очистка Readability/PDF и инструмент `web_extract` готовы к работе.',
      activationPrimary: 'Открыть настройки Web Smart',
      activationLater: 'Позже',
    }

    function fmt(str, vars = {}) {
      let out = String(str ?? '')
      for (const [k, v] of Object.entries(vars)) {
        out = out.split(`{${k}}`).join(String(v ?? ''))
      }
      return out
    }

    function fmtNum(n) {
      const val = Number(n) || 0
      if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}M`
      if (val >= 10_000) return `${(val / 1000).toFixed(1)}k`
      return val.toLocaleString()
    }

    function fmtTime(iso) {
      if (!iso) return '—'
      try {
        const d = new Date(iso)
        return d.toTimeString().slice(0, 8)
      } catch {
        return String(iso).slice(11, 19)
      }
    }

    function parseBoundedInt(raw, fallback, min, max) {
      if (raw === '' || raw === null || raw === undefined) return fallback
      const num = Number(raw)
      if (!Number.isFinite(num)) return fallback
      return Math.max(min, Math.min(max, Math.trunc(num)))
    }

    function normalizeProviderEntries(list) {
      if (!Array.isArray(list)) return []
      return list
        .map(item => {
          if (typeof item === 'string') return { id: item, title: item }
          if (item && typeof item === 'object' && typeof item.id === 'string') {
            return { id: item.id, title: item.title || item.id }
          }
          return null
        })
        .filter(Boolean)
    }

    function configToDraft(cfg) {
      if (!cfg || typeof cfg !== 'object') return cfg
      const ttlMs = cfg.fetch?.cacheTtlMs ?? cfg.search?.cacheTtlMs ?? 1800000
      return {
        ...cfg,
        search: {
          ...(cfg.search || {}),
          googleGrounding: {
            ...(cfg.search?.googleGrounding || {}),
            dailyQuotaLimit: String(cfg.search?.googleGrounding?.dailyQuotaLimit ?? 450),
          },
        },
        fetch: {
          ...(cfg.fetch || {}),
          maxBodyChars: String(cfg.fetch?.maxBodyChars ?? 28000),
          timeoutMs: String(cfg.fetch?.timeoutMs ?? 25000),
        },
        extract: {
          ...(cfg.extract || {}),
          maxOutputChars: String(cfg.extract?.maxOutputChars ?? 8000),
        },
        _ui: {
          cacheTtlMin: String(Math.max(0, Math.round(ttlMs / 60000))),
          cacheTtlDirty: false,
        },
      }
    }

    function draftToConfigPayload(draft) {
      const dailyQuotaLimit = parseBoundedInt(draft.search?.googleGrounding?.dailyQuotaLimit, 450, 0, 100000)
      const maxBodyChars = parseBoundedInt(draft.fetch?.maxBodyChars, 28000, 1000, 500000)
      const timeoutMs = parseBoundedInt(draft.fetch?.timeoutMs, 25000, 1000, 180000)
      const maxOutputChars = parseBoundedInt(draft.extract?.maxOutputChars, 8000, 500, 30000)
      const cacheTtlMin = parseBoundedInt(draft._ui?.cacheTtlMin, 30, 0, 10080)
      const cacheTtlMs = cacheTtlMin * 60000
      const applyUnifiedCacheTtl = Boolean(draft._ui?.cacheTtlDirty)

      const { _ui: _ignoredUi, ...cleanDraft } = draft
      const { persistDir: _ignoredPersistDir, ...cleanCache } = cleanDraft.cache || {}
      const { userAgent: _ignoredUserAgent, ...cleanFetch } = cleanDraft.fetch || {}
      return {
        ...cleanDraft,
        ...(Object.keys(cleanCache).length > 0 || cleanDraft.cache ? { cache: cleanCache } : {}),
        search: {
          ...(cleanDraft.search || {}),
          ...(applyUnifiedCacheTtl ? { cacheTtlMs } : {}),
          googleGrounding: {
            ...(cleanDraft.search?.googleGrounding || {}),
            dailyQuotaLimit,
          },
        },
        fetch: {
          ...cleanFetch,
          ...(applyUnifiedCacheTtl ? { cacheTtlMs } : {}),
          maxBodyChars,
          timeoutMs,
        },
        extract: {
          ...(cleanDraft.extract || {}),
          ...(applyUnifiedCacheTtl ? { cacheTtlMs } : {}),
          maxOutputChars,
        },
      }
    }

    async function apiJson(url, method = 'GET', payload, signal) {
      const init = { method, cache: 'no-store', ...(signal ? { signal } : {}) }
      if (payload !== undefined) {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(payload)
      }
      const res = await fetch(url, init)
      const json = await res.json().catch(() => ({}))
      if (!res.ok || json.ok === false) {
        const errMsg = typeof json.error === 'string'
          ? json.error
          : (json.error?.message || `HTTP ${res.status}`)
        throw new Error(errMsg)
      }
      return json
    }

    const stylesText = `
      .ws-wrap { display: flex; flex-direction: column; gap: 16px; color: var(--dsw-alias-label-primary, inherit); font-size: 13px; }
      .ws-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
      .ws-title { font-size: 15px; font-weight: 600; margin: 0 0 4px 0; }
      .ws-sub { font-size: 12px; color: var(--dsw-alias-label-secondary, rgba(127,127,127,0.85)); margin: 0; line-height: 1.45; max-width: 660px; }
      .ws-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .ws-btn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.28)); background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-label-primary, inherit); border-radius: var(--dsw-radius-md, 8px); padding: 5px 11px; font-size: 12px; font-weight: 500; cursor: pointer; line-height: 1.3; }
      .ws-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.09)); }
      .ws-btn:disabled { opacity: 0.5; cursor: default; }
      .ws-btn-primary { background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #111827)); color: var(--dsw-alias-label-primary-foreground, #ffffff); border-color: transparent; }
      .ws-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary, #1f2937)); }
      .ws-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 10px; }
      .ws-metric { border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.2)); background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.04)); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 4px; }
      .ws-metric-label { font-size: 11px; color: var(--dsw-alias-label-secondary, rgba(127,127,127,0.85)); }
      .ws-metric-val { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; }
      .ws-card { border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.2)); background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.03)); border-radius: 10px; padding: 14px; display: flex; flex-direction: column; gap: 12px; }
      .ws-sec-title { font-size: 13px; font-weight: 600; margin: 0 0 2px 0; }
      .ws-sec-sub { font-size: 12px; color: var(--dsw-alias-label-secondary, rgba(127,127,127,0.85)); margin: 0; line-height: 1.4; }
      .ws-form-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 10px; }
      .ws-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--dsw-alias-label-secondary, rgba(127,127,127,0.85)); }
      .ws-input, .ws-select { border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.3)); background: var(--dsw-alias-bg-layer-0, transparent); color: var(--dsw-alias-label-primary, inherit); border-radius: 7px; padding: 6px 9px; font-size: 12px; outline: none; }
      .ws-toggles { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 8px 14px; }
      .ws-check { display: flex; align-items: center; gap: 8px; font-size: 12px; cursor: pointer; user-select: none; }
      .ws-bar { height: 7px; border-radius: 999px; background: var(--dsw-alias-border-l2, rgba(127,127,127,0.2)); overflow: hidden; }
      .ws-bar-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--dsw-alias-brand-primary, #0ea5e9), var(--dsw-alias-state-success-primary, #10b981)); transition: width 0.2s ease; }
      .ws-pill-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .ws-pill { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 500; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25)); }
      .ws-pill-ok { background: var(--dsw-alias-state-success-tertiary, rgba(16, 185, 129, 0.14)); color: var(--dsw-alias-state-success-primary, #10b981); border-color: var(--dsw-alias-state-success-secondary, rgba(16, 185, 129, 0.35)); }
      .ws-pill-warn { background: var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.14)); color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary, #d97706)); border-color: var(--dsw-alias-state-warn-secondary, rgba(245, 158, 11, 0.35)); }
      .ws-pill-err { background: var(--dsw-alias-state-error-secondary, rgba(239, 68, 68, 0.14)); color: var(--dsw-alias-state-error-primary, #ef4444); border-color: var(--dsw-alias-state-error-primary, rgba(239, 68, 68, 0.35)); }
      .ws-banner { padding: 8px 11px; border-radius: 8px; font-size: 12px; line-height: 1.4; }
      .ws-banner-ok { background: var(--dsw-alias-state-success-tertiary, rgba(16, 185, 129, 0.12)); color: var(--dsw-alias-state-success-primary, #10b981); border: 1px solid var(--dsw-alias-state-success-secondary, rgba(16, 185, 129, 0.25)); }
      .ws-banner-warn { background: var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.12)); color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary, #d97706)); border: 1px solid var(--dsw-alias-state-warn-secondary, rgba(245, 158, 11, 0.3)); }
      .ws-banner-err { background: var(--dsw-alias-state-error-secondary, rgba(239, 68, 68, 0.12)); color: var(--dsw-alias-state-error-primary, #ef4444); border: 1px solid var(--dsw-alias-state-error-primary, rgba(239, 68, 68, 0.25)); }
      .ws-pre { margin: 0; padding: 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-0, rgba(127,127,127,0.06)); border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.18)); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto; }
      .ws-table-wrap { overflow-x: auto; }
      .ws-table { width: 100%; border-collapse: collapse; font-size: 12px; }
      .ws-table th, .ws-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.16)); vertical-align: top; }
      .ws-table th { font-size: 11px; color: var(--dsw-alias-label-secondary, rgba(127,127,127,0.85)); font-weight: 500; white-space: nowrap; }
      .ws-target { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ws-tabs { display: inline-flex; gap: 4px; }
      .ws-tab { border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.25)); background: transparent; color: inherit; border-radius: 6px; padding: 4px 9px; font-size: 12px; cursor: pointer; }
      .ws-tab-active { background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #111827)); color: var(--dsw-alias-label-primary-foreground, #ffffff); border-color: transparent; }
      .ws-modal-mask { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); display: flex; align-items: center; justify-content: center; z-index: 9999; padding: 16px; }
      .ws-modal { background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #111827); border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25)); border-radius: 12px; max-width: 440px; width: 100%; padding: 18px; display: flex; flex-direction: column; gap: 12px; }
      .ws-modal-title { margin: 0; font-size: 15px; font-weight: 600; }
      .ws-modal-body { margin: 0; font-size: 13px; color: var(--dsw-alias-label-secondary, rgba(127,127,127,0.85)); line-height: 1.5; }
      .ws-modal-foot { display: flex; justify-content: flex-end; gap: 8px; }
    `

    function ensureStyles() {
      if (typeof document === 'undefined' || !document.head) return
      const existing = document.getElementById('dsh-web-smart-styles')
      if (existing) {
        if (existing.textContent !== stylesText) existing.textContent = stylesText
        return
      }
      const el = document.createElement('style')
      el.id = 'dsh-web-smart-styles'
      el.textContent = stylesText
      document.head.appendChild(el)
    }

    function BundleConfigPage({ t }) {
      const [status, setStatus] = useState(null)
      const [draft, setDraft] = useState(null)
      const [loading, setLoading] = useState(true)
      const [busyAction, setBusyAction] = useState(null)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [autoRefresh, setAutoRefresh] = useState(false)
      const busy = busyAction !== null

      const [testKind, setTestKind] = useState('search')
      const [testQuery, setTestQuery] = useState('')
      const [testUrl, setTestUrl] = useState('')
      const [testFocus, setTestFocus] = useState('')
      const [testRunning, setTestRunning] = useState(false)
      const [testResult, setTestResult] = useState(null)

      const mountedRef = useRef(true)
      const activeControllersRef = useRef(new Set())

      useEffect(() => {
        mountedRef.current = true
        ensureStyles()
        return () => {
          mountedRef.current = false
          for (const ctrl of activeControllersRef.current) {
            try { ctrl.abort() } catch {}
          }
          activeControllersRef.current.clear()
        }
      }, [])

      const runManagedRequest = useCallback(async (url, method, payload) => {
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        if (controller) activeControllersRef.current.add(controller)
        try {
          return await apiJson(url, method, payload, controller?.signal)
        } finally {
          if (controller) activeControllersRef.current.delete(controller)
        }
      }, [])

      const loadStatus = useCallback(async ({ preserveDraft = false, silent = false } = {}) => {
        if (!silent) {
          setLoading(true)
          setError(null)
        }
        try {
          const data = await runManagedRequest(API_STATUS, 'GET')
          if (!mountedRef.current) return
          setStatus(data)
          if (!preserveDraft) {
            setDraft(configToDraft(data.config))
          } else {
            setDraft(prev => prev ?? configToDraft(data.config))
          }
        } catch (err) {
          if (!mountedRef.current || err?.name === 'AbortError') return
          if (!silent) setError(err?.message || String(err))
        } finally {
          if (mountedRef.current && !silent) setLoading(false)
        }
      }, [runManagedRequest])

      useEffect(() => { void loadStatus() }, [loadStatus])

      useEffect(() => {
        if (!autoRefresh) return undefined
        const timer = setInterval(() => {
          void loadStatus({ preserveDraft: true, silent: true })
        }, 10_000)
        return () => clearInterval(timer)
      }, [autoRefresh, loadStatus])

      const patchDraft = (section, key, value) => {
        setNotice(null)
        setDraft(prev => {
          if (!prev) return prev
          return {
            ...prev,
            [section]: {
              ...(prev[section] || {}),
              [key]: value,
            },
          }
        })
      }

      const patchGrounding = (key, value) => {
        setNotice(null)
        setDraft(prev => {
          if (!prev) return prev
          return {
            ...prev,
            search: {
              ...(prev.search || {}),
              googleGrounding: {
                ...(prev.search?.googleGrounding || {}),
                [key]: value,
              },
            },
          }
        })
      }

      const handleSave = async () => {
        if (!draft) return
        setBusyAction('save')
        setError(null)
        setNotice(null)
        try {
          const normalizedPayload = draftToConfigPayload(draft)
          const updated = await runManagedRequest(API_CONFIG, 'POST', { config: normalizedPayload })
          if (!mountedRef.current) return
          setStatus(updated)
          setDraft(configToDraft(updated.config))
          setNotice(updated.writable ? t('savedProfile') : t('saved'))
        } catch (err) {
          if (!mountedRef.current || err?.name === 'AbortError') return
          setError(err?.message || String(err))
        } finally {
          if (mountedRef.current) setBusyAction(null)
        }
      }

      const handleClearCache = async () => {
        setBusyAction('clear')
        setError(null)
        setNotice(null)
        try {
          const res = await runManagedRequest(API_CACHE_CLEAR, 'POST', {})
          if (!mountedRef.current) return
          const cleared = res.cleared || {}
          setNotice(fmt(t('cacheCleared'), {
            mem: cleared.clearedMemory ?? 0,
            disk: cleared.clearedDisk ?? 0,
          }))
          await loadStatus({ preserveDraft: true })
        } catch (err) {
          if (!mountedRef.current || err?.name === 'AbortError') return
          setError(err?.message || String(err))
        } finally {
          if (mountedRef.current) setBusyAction(null)
        }
      }

      const handleClearCooldown = async () => {
        setBusyAction('cooldown')
        setError(null)
        setNotice(null)
        try {
          const updated = await runManagedRequest(API_COOLDOWN_CLEAR, 'POST', { scope: 'all' })
          if (!mountedRef.current) return
          setStatus(updated)
          setNotice(t('cooldownCleared'))
        } catch (err) {
          if (!mountedRef.current || err?.name === 'AbortError') return
          setError(err?.message || String(err))
        } finally {
          if (mountedRef.current) setBusyAction(null)
        }
      }

      const handleRunTest = async () => {
        setTestRunning(true)
        setError(null)
        setTestResult(null)
        try {
          const payload = testKind === 'search'
            ? { kind: 'search', query: testQuery }
            : testKind === 'fetch'
              ? { kind: 'fetch', url: testUrl }
              : { kind: 'extract', url: testUrl, focus: testFocus }
          const res = await runManagedRequest(API_TEST, 'POST', payload)
          if (!mountedRef.current) return
          setTestResult(res)
          void loadStatus({ preserveDraft: true, silent: true })
        } catch (err) {
          if (!mountedRef.current || err?.name === 'AbortError') return
          setError(err?.message || String(err))
        } finally {
          if (mountedRef.current) setTestRunning(false)
        }
      }

      const tel = status?.telemetry || {}
      const totals = tel.totals || {}
      const searches = totals.searches || 0
      const fetches = totals.fetches || 0
      const extracts = totals.extracts || 0
      const totalCacheable = searches + fetches + extracts
      const cacheHitPct = totalCacheable > 0
        ? Math.round((((totals.cacheHits || 0) + (totals.coalescedHits || 0)) / totalCacheable) * 100)
        : 0
      const freePct = Math.round(((tel.search?.freeRatio || 0) * 100))
      const tokensSaved = tel.savings?.estimatedTokensSaved || 0
      const avgLatency = Number.isFinite(tel.weightedAvgLatencyMs)
        ? Math.round(tel.weightedAvgLatencyMs)
        : (() => {
            const totalOps = searches + fetches + extracts
            if (totalOps <= 0) return 0
            const weightedSum =
              (tel.search?.avgLatencyMs || 0) * searches
              + (tel.fetch?.avgLatencyMs || 0) * fetches
              + (tel.extract?.avgLatencyMs || 0) * extracts
            return Math.round(weightedSum / totalOps)
          })()

      const quota = status?.quota || {}
      const isUnlimitedQuota = quota.unlimited === true || quota.dailyLimit === 0
      const quotaPct = !isUnlimitedQuota && quota.dailyLimit > 0
        ? Math.min(100, Math.round(((quota.usedToday || 0) / quota.dailyLimit) * 100))
        : 0
      const hasAnyCooldown = Boolean(quota.inCooldown || quota.extractInCooldown)
      const cacheStats = status?.cache || {}
      const mcpTotals = status?.mcpTelemetry?.totals || null
      const recentEvents = Array.isArray(tel.recentEvents) ? [...tel.recentEvents].reverse().slice(0, 20) : []

      const registeredSearchProviders = normalizeProviderEntries(status?.providers?.search)
      const registeredFetchProviders = normalizeProviderEntries(status?.providers?.fetch)
      const activeSearch = status?.activeSelection?.search || 'none'
      const activeFetch = status?.activeSelection?.fetch || 'none'
      const hasProviderMismatch = Boolean(
        status?.activeSelection && (activeSearch !== 'smart-search' || activeFetch !== 'smart-fetch')
      )

      const acceptDigitsOnly = (val) => val === '' || /^\d+$/.test(val)

      return h('div', { className: 'ws-wrap' },
        h('div', { className: 'ws-head' },
          h('div', null,
            h('h3', { className: 'ws-title' }, t('title')),
            h('p', { className: 'ws-sub' }, t('subtitle')),
          ),
          h('div', { className: 'ws-actions' },
            h('label', { className: 'ws-check', style: { marginRight: '4px' } },
              h('input', {
                type: 'checkbox',
                checked: autoRefresh,
                onChange: e => setAutoRefresh(e.target.checked),
              }),
              t('autoRefresh'),
            ),
            h('button', {
              type: 'button',
              className: 'ws-btn',
              disabled: loading || busy,
              onClick: () => void loadStatus(),
            }, t('refresh')),
            h('button', {
              type: 'button',
              className: 'ws-btn',
              disabled: loading || busy,
              onClick: () => void handleClearCache(),
            }, busyAction === 'clear' ? t('clearing') : t('clearCache')),
          ),
        ),

        error && h('div', { className: 'ws-banner ws-banner-err' }, error),
        notice && h('div', { className: 'ws-banner ws-banner-ok' }, notice),
        hasProviderMismatch && h('div', { className: 'ws-banner ws-banner-warn' },
          fmt(t('providerMismatchWarn'), { search: activeSearch, fetch: activeFetch }),
        ),
        status && status.writable === false && h('div', { className: 'ws-sec-sub' }, t('readOnlyNotice')),

        // 1. Metric cards
        h('div', { className: 'ws-grid' },
          h('div', { className: 'ws-metric' },
            h('span', { className: 'ws-metric-label' }, t('metricSearches')),
            h('span', { className: 'ws-metric-val' }, fmtNum(searches)),
          ),
          h('div', { className: 'ws-metric' },
            h('span', { className: 'ws-metric-label' }, t('metricFetches')),
            h('span', { className: 'ws-metric-val' }, `${fmtNum(fetches)} / ${fmtNum(extracts)}`),
          ),
          h('div', { className: 'ws-metric' },
            h('span', { className: 'ws-metric-label' }, t('metricCacheHit')),
            h('span', { className: 'ws-metric-val' }, `${cacheHitPct}%`),
          ),
          h('div', { className: 'ws-metric' },
            h('span', { className: 'ws-metric-label' }, t('metricFreeSearch')),
            h('span', { className: 'ws-metric-val' }, `${freePct}%`),
          ),
          h('div', { className: 'ws-metric' },
            h('span', { className: 'ws-metric-label' }, t('metricTokensSaved')),
            h('span', { className: 'ws-metric-val' }, fmtNum(tokensSaved)),
          ),
          h('div', { className: 'ws-metric' },
            h('span', { className: 'ws-metric-label' }, t('metricAvgLatency')),
            h('span', { className: 'ws-metric-val' }, `${avgLatency} ms`),
          ),
        ),

        // 2. Search Policy & Google Grounding Quota card
        draft && h('div', { className: 'ws-card' },
          h('div', { className: 'ws-head' },
            h('div', null,
              h('h4', { className: 'ws-sec-title' }, t('searchQuotaTitle')),
              h('p', { className: 'ws-sec-sub' }, t('searchQuotaSub')),
            ),
            h('span', { className: `ws-pill ${quota.configured ? 'ws-pill-ok' : 'ws-pill-warn'}` },
              quota.configured
                ? fmt(t('keyReady'), { source: quota.keySource || 'env' })
                : t('keyMissing'),
            ),
          ),

          h('div', { className: 'ws-form-row' },
            h('label', { className: 'ws-field' },
              t('searchPolicy'),
              h('select', {
                className: 'ws-select',
                value: draft.search?.policy || 'free-first',
                onChange: e => patchDraft('search', 'policy', e.target.value),
              },
                h('option', { value: 'free-first' }, t('policyFreeFirst')),
                h('option', { value: 'deepseek-first' }, t('policyDeepseekFirst')),
                h('option', { value: 'parallel-merge' }, t('policyParallelMerge')),
              ),
            ),
            h('label', { className: 'ws-field' },
              t('groundingModel'),
              h('input', {
                type: 'text',
                className: 'ws-input',
                value: draft.search?.googleGrounding?.model ?? 'gemini-2.5-flash-lite',
                onChange: e => patchGrounding('model', e.target.value),
              }),
            ),
            h('label', { className: 'ws-field' },
              t('dailyQuotaLimit'),
              h('input', {
                type: 'text',
                inputMode: 'numeric',
                className: 'ws-input',
                value: String(draft.search?.googleGrounding?.dailyQuotaLimit ?? '450'),
                onChange: e => {
                  const raw = e.target.value
                  if (acceptDigitsOnly(raw)) patchGrounding('dailyQuotaLimit', raw)
                },
                onBlur: e => {
                  const normalized = parseBoundedInt(e.target.value, 450, 0, 100000)
                  patchGrounding('dailyQuotaLimit', String(normalized))
                },
              }),
            ),
          ),

          h('label', { className: 'ws-check' },
            h('input', {
              type: 'checkbox',
              checked: draft.search?.googleGrounding?.enabled !== false,
              onChange: e => patchGrounding('enabled', e.target.checked),
            }),
            t('groundingEnabled'),
          ),

          h('div', null,
            h('div', { className: 'ws-head', style: { marginBottom: '6px' } },
              h('span', { className: 'ws-sec-sub' }, isUnlimitedQuota
                ? fmt(t('quotaUnlimited'), {
                    used: quota.usedToday ?? 0,
                    extractUsed: quota.extractUsedToday ?? 0,
                  })
                : fmt(t('quotaUsage'), {
                    used: quota.usedToday ?? 0,
                    limit: quota.dailyLimit ?? 450,
                    remaining: quota.remainingToday ?? 0,
                    extractUsed: quota.extractUsedToday ?? 0,
                  })),
              hasAnyCooldown && h('div', { className: 'ws-pill-row' },
                quota.inCooldown && Number.isFinite(quota.cooldownUntil) && quota.cooldownUntil > 0 && h('span', { className: 'ws-pill ws-pill-warn' },
                  fmt(t('inSearchCooldown'), { time: fmtTime(new Date(quota.cooldownUntil).toISOString()) }),
                ),
                quota.extractInCooldown && Number.isFinite(quota.extractCooldownUntil) && quota.extractCooldownUntil > 0 && h('span', { className: 'ws-pill ws-pill-warn' },
                  fmt(t('inExtractCooldown'), { time: fmtTime(new Date(quota.extractCooldownUntil).toISOString()) }),
                ),
                h('button', {
                  type: 'button',
                  className: 'ws-btn',
                  disabled: busy,
                  onClick: () => void handleClearCooldown(),
                }, busyAction === 'cooldown' ? t('clearingCooldown') : t('clearCooldown')),
              ),
            ),
            !isUnlimitedQuota && h('div', { className: 'ws-bar' },
              h('div', { className: 'ws-bar-fill', style: { width: `${quotaPct}%` } }),
            ),
          ),

          status?.activeSelection && h('div', { className: 'ws-pill-row' },
            h('span', { className: 'ws-sec-sub' }, `${t('activeProviders')}:`),
            h('span', { className: `ws-pill ${activeSearch === 'smart-search' ? 'ws-pill-ok' : 'ws-pill-warn'}` }, `search: ${activeSearch}`),
            h('span', { className: `ws-pill ${activeFetch === 'smart-fetch' ? 'ws-pill-ok' : 'ws-pill-warn'}` }, `fetch: ${activeFetch}`),
          ),

          (registeredSearchProviders.length > 0 || registeredFetchProviders.length > 0) && h('div', { className: 'ws-pill-row' },
            h('span', { className: 'ws-sec-sub' }, `${t('registeredProviders')}:`),
            registeredSearchProviders.map(p =>
              h('span', { key: `s-${p.id}`, className: 'ws-pill', title: p.title }, `search/${p.id}`),
            ),
            registeredFetchProviders.map(p =>
              h('span', { key: `f-${p.id}`, className: 'ws-pill', title: p.title }, `fetch/${p.id}`),
            ),
          ),
        ),

        // 3. Fetch, Extract, Cache & MCP toggles
        draft && h('div', { className: 'ws-card' },
          h('div', null,
            h('h4', { className: 'ws-sec-title' }, t('featuresTitle')),
            h('p', { className: 'ws-sec-sub' }, t('featuresSub')),
          ),
          h('div', { className: 'ws-toggles' },
            h('label', { className: 'ws-check' },
              h('input', {
                type: 'checkbox',
                checked: draft.fetch?.enableReadability !== false,
                onChange: e => patchDraft('fetch', 'enableReadability', e.target.checked),
              }),
              t('enableReadability'),
            ),
            h('label', { className: 'ws-check' },
              h('input', {
                type: 'checkbox',
                checked: draft.fetch?.enablePdfExtract !== false,
                onChange: e => patchDraft('fetch', 'enablePdfExtract', e.target.checked),
              }),
              t('enablePdfExtract'),
            ),
            h('label', { className: 'ws-check' },
              h('input', {
                type: 'checkbox',
                checked: draft.fetch?.enableGithubRewrite !== false,
                onChange: e => patchDraft('fetch', 'enableGithubRewrite', e.target.checked),
              }),
              t('enableGithubRewrite'),
            ),
            h('label', { className: 'ws-check' },
              h('input', {
                type: 'checkbox',
                checked: draft.fetch?.enableArxivAdapter !== false,
                onChange: e => patchDraft('fetch', 'enableArxivAdapter', e.target.checked),
              }),
              t('enableArxivAdapter'),
            ),
            h('label', { className: 'ws-check' },
              h('input', {
                type: 'checkbox',
                checked: draft.fetch?.enableSpaFallback !== false,
                onChange: e => patchDraft('fetch', 'enableSpaFallback', e.target.checked),
              }),
              t('enableSpaFallback'),
            ),
            h('label', { className: 'ws-check' },
              h('input', {
                type: 'checkbox',
                checked: draft.fetch?.enableJinaFallback === true,
                onChange: e => patchDraft('fetch', 'enableJinaFallback', e.target.checked),
              }),
              t('enableJinaFallback'),
            ),
            h('label', { className: 'ws-check' },
              h('input', {
                type: 'checkbox',
                checked: draft.extract?.enabled !== false,
                onChange: e => patchDraft('extract', 'enabled', e.target.checked),
              }),
              t('enableExtractTool'),
            ),
            h('label', { className: 'ws-check' },
              h('input', {
                type: 'checkbox',
                checked: draft.extract?.useLlmWhenAvailable !== false,
                onChange: e => patchDraft('extract', 'useLlmWhenAvailable', e.target.checked),
              }),
              t('enableLlmExtract'),
            ),
            h('label', { className: 'ws-check' },
              h('input', {
                type: 'checkbox',
                checked: draft.cache?.enabled !== false,
                onChange: e => patchDraft('cache', 'enabled', e.target.checked),
              }),
              t('enableCache'),
            ),
            h('label', { className: 'ws-check' },
              h('input', {
                type: 'checkbox',
                checked: draft.mcp?.enabled !== false,
                onChange: e => patchDraft('mcp', 'enabled', e.target.checked),
              }),
              t('enableMcp'),
            ),
          ),
          h('div', { className: 'ws-form-row' },
            h('label', { className: 'ws-field' },
              t('maxBodyChars'),
              h('input', {
                type: 'text',
                inputMode: 'numeric',
                className: 'ws-input',
                value: String(draft.fetch?.maxBodyChars ?? '28000'),
                onChange: e => {
                  const raw = e.target.value
                  if (acceptDigitsOnly(raw)) patchDraft('fetch', 'maxBodyChars', raw)
                },
                onBlur: e => {
                  patchDraft('fetch', 'maxBodyChars', String(parseBoundedInt(e.target.value, 28000, 1000, 500000)))
                },
              }),
            ),
            h('label', { className: 'ws-field' },
              t('maxOutputChars'),
              h('input', {
                type: 'text',
                inputMode: 'numeric',
                className: 'ws-input',
                value: String(draft.extract?.maxOutputChars ?? '8000'),
                onChange: e => {
                  const raw = e.target.value
                  if (acceptDigitsOnly(raw)) patchDraft('extract', 'maxOutputChars', raw)
                },
                onBlur: e => {
                  patchDraft('extract', 'maxOutputChars', String(parseBoundedInt(e.target.value, 8000, 500, 30000)))
                },
              }),
            ),
            h('label', { className: 'ws-field' },
              t('cacheTtlMin'),
              h('input', {
                type: 'text',
                inputMode: 'numeric',
                className: 'ws-input',
                value: String(draft._ui?.cacheTtlMin ?? '30'),
                onChange: e => {
                  const raw = e.target.value
                  if (acceptDigitsOnly(raw)) {
                    setNotice(null)
                    setDraft(prev => prev ? {
                      ...prev,
                      _ui: { ...(prev._ui || {}), cacheTtlMin: raw, cacheTtlDirty: true },
                    } : prev)
                  }
                },
                onBlur: e => {
                  const normalized = String(parseBoundedInt(e.target.value, 30, 0, 10080))
                  setDraft(prev => prev ? {
                    ...prev,
                    _ui: { ...(prev._ui || {}), cacheTtlMin: normalized },
                  } : prev)
                },
              }),
            ),
            h('label', { className: 'ws-field' },
              t('fetchTimeoutMs'),
              h('input', {
                type: 'text',
                inputMode: 'numeric',
                className: 'ws-input',
                value: String(draft.fetch?.timeoutMs ?? '25000'),
                onChange: e => {
                  const raw = e.target.value
                  if (acceptDigitsOnly(raw)) patchDraft('fetch', 'timeoutMs', raw)
                },
                onBlur: e => {
                  patchDraft('fetch', 'timeoutMs', String(parseBoundedInt(e.target.value, 25000, 1000, 180000)))
                },
              }),
            ),
          ),
          h('div', { className: 'ws-sec-sub' }, fmt(t('cacheInfo'), {
            mem: cacheStats.memoryEntries ?? 0,
            coal: cacheStats.coalescedHits ?? 0,
            dir: cacheStats.persistDir || 'memory-only',
          })),
          mcpTotals && h('div', { className: 'ws-sec-sub' }, fmt(t('mcpInfo'), {
            searches: mcpTotals.searches ?? 0,
            fetches: mcpTotals.fetches ?? 0,
            extracts: mcpTotals.extracts ?? 0,
          })),
          h('div', { className: 'ws-actions' },
            h('button', {
              type: 'button',
              className: 'ws-btn ws-btn-primary',
              disabled: busy,
              onClick: () => void handleSave(),
            }, busyAction === 'save' ? t('saving') : t('save')),
          ),
        ),

        // 4. Quick Test Bench
        h('div', { className: 'ws-card' },
          h('div', { className: 'ws-head' },
            h('div', null,
              h('h4', { className: 'ws-sec-title' }, t('testTitle')),
              h('p', { className: 'ws-sec-sub' }, t('testSub')),
            ),
            h('div', { className: 'ws-tabs' },
              ['search', 'fetch', 'extract'].map(k =>
                h('button', {
                  key: k,
                  type: 'button',
                  className: `ws-tab ${testKind === k ? 'ws-tab-active' : ''}`,
                  onClick: () => { setTestKind(k); setTestResult(null) },
                }, k === 'search' ? t('testKindSearch') : k === 'fetch' ? t('testKindFetch') : t('testKindExtract')),
              ),
            ),
          ),

          testKind === 'search'
            ? h('input', {
                type: 'text',
                className: 'ws-input',
                placeholder: t('testQueryPlaceholder'),
                value: testQuery,
                onChange: e => setTestQuery(e.target.value),
              })
            : h('div', { className: 'ws-form-row' },
                h('input', {
                  type: 'text',
                  className: 'ws-input',
                  placeholder: t('testUrlPlaceholder'),
                  value: testUrl,
                  onChange: e => setTestUrl(e.target.value),
                }),
                testKind === 'extract' && h('input', {
                  type: 'text',
                  className: 'ws-input',
                  placeholder: t('testFocusPlaceholder'),
                  value: testFocus,
                  onChange: e => setTestFocus(e.target.value),
                }),
              ),

          h('div', { className: 'ws-actions' },
            h('button', {
              type: 'button',
              className: 'ws-btn ws-btn-primary',
              disabled: testRunning
                || (testKind === 'search' && !testQuery.trim())
                || (testKind === 'fetch' && !testUrl.trim())
                || (testKind === 'extract' && (!testUrl.trim() || !testFocus.trim())),
              onClick: () => void handleRunTest(),
            }, testRunning ? t('runningTest') : t('runTest')),
          ),

          testResult && h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { className: 'ws-sec-sub' }, fmt(t('testMeta'), {
              provider: testResult.provider || 'smart',
              ms: testResult.latencyMs ?? 0,
              cache: testResult.cacheHit ? t('cacheHitYes') : t('cacheHitNo'),
              out: testResult.kind === 'search'
                ? `${testResult.count ?? 0} sources`
                : `${fmtNum(testResult.chars ?? 0)} chars${testResult.savedChars ? ` (-${fmtNum(testResult.savedChars)})` : ''}`,
            })),
            h('pre', { className: 'ws-pre' }, testResult.preview || ''),
          ),
        ),

        // 5. Recent Activity Table
        h('div', { className: 'ws-card' },
          h('h4', { className: 'ws-sec-title' }, t('activityTitle')),
          recentEvents.length === 0
            ? h('p', { className: 'ws-sec-sub' }, t('activityEmpty'))
            : h('div', { className: 'ws-table-wrap' },
                h('table', { className: 'ws-table' },
                  h('thead', null,
                    h('tr', null,
                      h('th', null, t('colTime')),
                      h('th', null, t('colType')),
                      h('th', null, t('colTarget')),
                      h('th', null, t('colProvider')),
                      h('th', null, t('colCache')),
                      h('th', null, t('colSaved')),
                      h('th', null, t('colLatency')),
                      h('th', null, t('colStatus')),
                    ),
                  ),
                  h('tbody', null,
                    recentEvents.map((ev, idx) => {
                      const saved = ev.type === 'fetch'
                        ? Math.max(0, (ev.rawChars || 0) - (ev.cleanedChars || 0))
                        : ev.type === 'extract'
                          ? Math.max(0, (ev.inputChars || 0) - (ev.outputChars || 0))
                          : 0
                      return h('tr', { key: `${ev.timestamp}-${idx}` },
                        h('td', null, fmtTime(ev.timestamp)),
                        h('td', null, ev.type),
                        h('td', { className: 'ws-target', title: ev.query || ev.url || '' }, ev.query || ev.url || '—'),
                        h('td', null, ev.provider || ev.mode || '—'),
                        h('td', null, ev.cacheHit ? t('cacheHitYes') : (ev.coalesced ? 'COALESCED' : t('cacheHitNo'))),
                        h('td', null, saved > 0 ? `${fmtNum(saved)} ch` : '—'),
                        h('td', null, `${Math.round(ev.latencyMs || 0)} ms`),
                        h('td', null,
                          h('span', { className: `ws-pill ${ev.ok !== false ? 'ws-pill-ok' : 'ws-pill-err'}` },
                            ev.ok !== false ? t('statusOk') : (ev.errorCode || t('statusErr')),
                          ),
                        ),
                      )
                    }),
                  ),
                ),
              ),
        ),
      )
    }

    function ActivationPrompt({ onDismiss, onOpenDetails, t }) {
      useEffect(() => { ensureStyles() }, [])
      useEffect(() => {
        if (typeof window === 'undefined') return undefined
        const onKeyDown = (e) => {
          if (e.key === 'Escape') onDismiss?.()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onDismiss])
      return h('div', { className: 'ws-modal-mask', onClick: onDismiss },
        h('div', { className: 'ws-modal', role: 'dialog', 'aria-modal': 'true', onClick: e => e.stopPropagation() },
          h('h3', { className: 'ws-modal-title' }, t('activationTitle')),
          h('p', { className: 'ws-modal-body' }, t('activationBody')),
          h('div', { className: 'ws-modal-foot' },
            h('button', { type: 'button', className: 'ws-btn', onClick: onDismiss }, t('activationLater')),
            h('button', { type: 'button', className: 'ws-btn ws-btn-primary', onClick: onOpenDetails }, t('activationPrimary')),
          ),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'web-smart: locale')

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PKG_NAME,
          locale: NS,
        }, BundleConfigPage))

        ctx.slots.inject('plugins.bundle.activation', () => ctx.slots.register({
          name: 'plugins.bundle.activation',
          key: PKG_NAME,
          locale: NS,
        }, ActivationPrompt))
      },
    }
  },
})
