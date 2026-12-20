/**
 * Browser half of `@local/dsh-agent-hub`.
 *
 * Integrates natively into DeepSeek Harness `0.2.2-rc.5` without competing for
 * a top-level Settings navigation row:
 * - `plugins.bundle.config` (key: '@local/dsh-agent-hub') — full configuration
 *   page right inside Plugins → Agent Hub (models/subscriptions + delegation).
 * - `plugins.bundle.activation` (key: '@local/dsh-agent-hub') — first-enable
 *   setup dialog linking directly to the bundle configuration page.
 * - `settings.models.footer` (id: 'agent-hub') — native subscriptions & CLI
 *   agents section at the bottom of Settings → Models with inline add/auth and
 *   a 1-click jump to Plugins → Agent Hub via `pluginNavigation.openBundle`.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-agent-hub',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { Fragment, useCallback, useEffect, useState } = React

    const PKG_NAME = '@local/dsh-agent-hub'
    const NS = 'agent-hub'
    const API = '/api/agent-hub'

    const en = {
      nativeTitle:'API catalogs · DeepSeek Harness', syncOn:'Sync automatically', syncOff:'Pause sync', syncError:'Update failed', automatic:'Automatic CLI', manual:'Manual path', search:'Search providers', extra:'Additional models', pinned:'Keep in picker', connectApi:'Connect', keyHint:'API key (optional if saved)', installed:'Installed catalog', checked:'Last sync',
      modelsSectionTitle: 'Models & subscriptions',
      modelsSectionSub: 'Choose any subscription (Antigravity, Anthropic Claude Code, OpenAI Codex, Gemini CLI, OpenCode) or API gateway to use in chat and as subagents.',
      footerTitle: 'Subscriptions & CLI agents (Agent Hub)',
      footerSub: 'Connect OAuth subscriptions and local CLI agents alongside API providers. Enabled models appear directly in the chat model picker.',
      openInPlugins: 'Open in Plugins →',
      addModel: '+ Add model',
      addSubscription: '+ Add subscription',
      cancelAdd: 'Cancel',
      pickerTitle: 'Choose a subscription or model provider',
      pickerTabSubs: 'Subscriptions & CLI',
      pickerTabApi: 'API providers',
      pickerTabAll: 'All',
      refresh: 'Refresh',
      refreshModels: 'Refresh models',
      liveModels: 'Available models',
      probeAll: 'Check all',
      probing: 'Checking…',
      delegationTitle: 'Subagent delegation',
      delegationDesc: 'Select which enabled subagents orchestrators should proactively call, and add optional routing guidance.',
      delegationEnable: 'Advertise selected subagents in system prompt',
      delegationExternal: 'Share companion-agent note with external orchestrators (ACP / Claude / Codex)',
      delegationInstructions: 'Extra delegation instructions (optional)',
      delegationPlaceholder: 'Example: Call subagent_antigravity for independent architectural review before large refactors.',
      saveDelegation: 'Save delegation policy',
      saved: 'Saved',
      enabled: 'Enabled',
      disabled: 'Disabled',
      chatChip: 'Chat',
      subagentChip: 'Subagent',
      orchestrator: 'Show in chat model picker (main orchestrator)',
      subagent: 'Enable as subagent tool',
      signIn: 'Sign in',
      signingIn: 'Signing in…',
      verifying: 'Verifying…',
      cancelLogin: 'Cancel sign-in',
      saveKey: 'Save key',
      clearKey: 'Clear',
      keyConfigured: 'Key saved',
      keyMissing: 'Key required',
      keyPlaceholder: 'Paste API key (stored in Harness credentials, never in YAML)',
      testConn: 'Check',
      testPrompt: 'Test prompt',
      testing: 'Testing…',
      configure: 'Configure',
      collapse: 'Hide',
      remove: 'Remove',
      confirmRemove: 'Confirm remove?',
      save: 'Save changes',
      advanced: 'Connection & advanced settings',
      modelsCount: '{n} models',
      displayName: 'Display name',
      routeId: 'Route ID',
      toolName: 'Subagent tool name',
      command: 'CLI command',
      args: 'Arguments (supports quotes)',
      loginArgs: 'Login arguments',
      baseURL: 'Base URL',
      apiStyle: 'API style',
      apiStyleOpenAi: 'OpenAI-compatible (/chat/completions)',
      apiStyleGemini: 'Google Generative AI (Gemini)',
      apiKeyEnv: 'Credential ref (env name)',
      defaultModel: 'Default model ID (optional)',
      roleHint: 'Specialty / role hint for orchestrators',
      permissions: 'Tool permissions policy',
      goalAlias: 'Enable /go <objective> as a shortcut for /goal',
      intelligentUi: 'Intelligent UI: charts, diagrams and calculators in chat (on by default)',
      permAuto: 'Auto (follow DSH sandbox & approval policy)',
      permAsk: 'Ask user on every tool permission',
      permAllow: 'Allow all (bypass sandbox/approvals)',
      permReject: 'Reject (read-only / deny tool escalations)',
      subagentPermission: 'Subagent permissions',
      subagentPermReject: 'Reject (restricted)',
      subagentPermAllow: 'Allow (workspace write)',
      permissionMode: 'CLI permission mode',
      orchestratorPermissionMode: 'Orchestrator permission mode',
      includeClaude: 'Include Claude models (ACP catalog)',
      subagentMcpServers: 'Forward MCP servers to one-shot subagents',
      envVars: 'Environment variables (KEY=VALUE per line)',
      mcpServersJson: 'MCP servers (JSON array)',
      invalidMcpJson: 'MCP servers must be a valid JSON array.',
      openAuthUrl: 'Open sign-in page',
      deviceCode: 'Code',
      statusConnected: 'Connected',
      statusSignedIn: 'Signed in',
      statusSigningIn: 'Signing in…',
      statusVerifying: 'Verifying…',
      statusAuthRequired: 'Sign-in required',
      statusCliMissing: 'CLI not found',
      statusError: 'Error',
      statusIdle: 'Not checked',
      loginRunning: 'Complete sign-in in the browser window…',
      loginVerifying: 'Sign-in completed — verifying credentials and enabling…',
      loginCompleted: 'Signed in and connected.',
      loginFailed: 'Sign-in failed',
      loginCancelled: 'Sign-in cancelled.',
      noProviders: 'No subscriptions or models added yet. Click "+ Add model" to connect OpenAI, Anthropic, Antigravity, Gemini, or any custom endpoint.',
      readOnlyNotice: 'Configuration editor is read-only in this profile; changes apply for the current session only.',
      activationTitle: 'Agent Hub enabled',
      activationBody: 'Connect your subscriptions (Google Antigravity, Anthropic Claude Code, OpenAI Codex, Gemini CLI) or API gateways to use them in chat and as subagents.',
      activationPrimary: 'Configure models & subscriptions',
      activationLater: 'Later',
    }

    const ru = {
      nativeTitle:'Каталоги API · DeepSeek Harness', syncOn:'Включить синхронизацию', syncOff:'Приостановить', syncError:'Ошибка обновления', automatic:'Автовыбор CLI', manual:'Путь вручную', search:'Найти провайдера', extra:'Другие модели', pinned:'Закрепить в списке', connectApi:'Подключить', keyHint:'API-ключ (если ещё не сохранён)', installed:'Встроенный каталог', checked:'Обновлено',
      modelsSectionTitle: 'Модели и подписки',
      modelsSectionSub: 'Выберите любую подписку (Antigravity, Anthropic Claude Code, OpenAI Codex, Gemini CLI, OpenCode) или API-провайдера для работы в чате и как сабагента.',
      footerTitle: 'Подписки и CLI-агенты (Agent Hub)',
      footerSub: 'Подключайте OAuth-подписки и локальных CLI-агентов рядом с API-провайдерами. Включённые модели сразу появляются в выборе модели в чате.',
      openInPlugins: 'Настроить в плагинах →',
      addModel: '+ Добавить модель',
      addSubscription: '+ Добавить подписку',
      cancelAdd: 'Отмена',
      pickerTitle: 'Выберите подписку или провайдера моделей',
      pickerTabSubs: 'Подписки и CLI',
      pickerTabApi: 'API-провайдеры',
      pickerTabAll: 'Все',
      refresh: 'Обновить',
      refreshModels: 'Обновить модели',
      liveModels: 'Доступные модели',
      probeAll: 'Проверить все',
      probing: 'Проверка…',
      delegationTitle: 'Делегирование сабагентам',
      delegationDesc: 'Укажите, каких подключённых сабагентов оркестратор должен вызывать для специализированных задач, и добавьте правила маршрутизации.',
      delegationEnable: 'Передавать выбранных сабагентов в системный промпт',
      delegationExternal: 'Передавать заметку о доп. агентах внешним оркестраторам (ACP / Claude / Codex)',
      delegationInstructions: 'Дополнительные инструкции делегирования (необязательно)',
      delegationPlaceholder: 'Например: для независимого ревью архитектуры перед крупным рефакторингом вызывай subagent_antigravity.',
      saveDelegation: 'Сохранить политику',
      saved: 'Сохранено',
      enabled: 'Включён',
      disabled: 'Выключен',
      chatChip: 'Чат',
      subagentChip: 'Сабагент',
      orchestrator: 'Показывать в выборе моделей чата (главный оркестратор)',
      subagent: 'Доступен как инструмент сабагента',
      signIn: 'Войти',
      signingIn: 'Вход…',
      verifying: 'Проверка…',
      cancelLogin: 'Отменить вход',
      saveKey: 'Сохранить ключ',
      clearKey: 'Удалить',
      keyConfigured: 'Ключ сохранён',
      keyMissing: 'Нужен ключ',
      keyPlaceholder: 'Вставьте API-ключ (хранится в credentials Harness, не в YAML)',
      testConn: 'Проверить',
      testPrompt: 'Тестовый запрос',
      testing: 'Запрос…',
      configure: 'Настроить',
      collapse: 'Свернуть',
      remove: 'Удалить',
      confirmRemove: 'Подтвердить удаление?',
      save: 'Сохранить',
      advanced: 'Параметры подключения',
      modelsCount: 'моделей: {n}',
      displayName: 'Название',
      routeId: 'ID маршрута',
      toolName: 'Имя инструмента сабагента',
      command: 'Команда CLI',
      args: 'Аргументы (поддерживаются кавычки)',
      loginArgs: 'Аргументы входа',
      baseURL: 'Base URL',
      apiStyle: 'Формат API',
      apiStyleOpenAi: 'OpenAI-совместимый (/chat/completions)',
      apiStyleGemini: 'Google Generative AI (Gemini)',
      apiKeyEnv: 'Имя секрета (credential ref)',
      defaultModel: 'Модель по умолчанию (необязательно)',
      roleHint: 'Специализация агента (подсказка оркестратору)',
      permissions: 'Политика разрешений инструментов',
      goalAlias: 'Разрешить /go <цель> как короткую запись /goal',
      intelligentUi: 'Intelligent UI: графики, схемы и калькуляторы в чате (включено по умолчанию)',
      permAuto: 'Авто (следовать песочнице и approval DSH)',
      permAsk: 'Спрашивать пользователя каждый раз',
      permAllow: 'Разрешать всё (обход песочницы/подтверждений)',
      permReject: 'Запрещать (только чтение / отклонять эскалацию)',
      subagentPermission: 'Права сабагента',
      subagentPermReject: 'Запрещать (ограничено)',
      subagentPermAllow: 'Разрешать (запись в рабочую папку)',
      permissionMode: 'Режим разрешений CLI',
      orchestratorPermissionMode: 'Режим разрешений оркестратора',
      includeClaude: 'Показывать модели Claude (каталог ACP)',
      subagentMcpServers: 'Передавать MCP-серверы одноразовым сабагентам',
      envVars: 'Переменные окружения (KEY=VALUE построчно)',
      mcpServersJson: 'MCP-серверы (JSON-массив)',
      invalidMcpJson: 'MCP-серверы должны быть валидным JSON-массивом.',
      openAuthUrl: 'Открыть страницу входа',
      deviceCode: 'Код',
      statusConnected: 'Подключён',
      statusSignedIn: 'Вход выполнен',
      statusSigningIn: 'Идёт вход…',
      statusVerifying: 'Проверка входа…',
      statusAuthRequired: 'Нужен вход',
      statusCliMissing: 'CLI не найден',
      statusError: 'Ошибка',
      statusIdle: 'Не проверен',
      loginRunning: 'Завершите вход в открывшемся окне браузера…',
      loginVerifying: 'Вход завершён — проверяем статус и включаем провайдера…',
      loginCompleted: 'Вход выполнен и подключение проверено.',
      loginFailed: 'Ошибка входа',
      loginCancelled: 'Вход отменён.',
      noProviders: 'Модели и подписки ещё не добавлены. Нажмите «+ Добавить модель», чтобы подключить OpenAI, Anthropic, Antigravity, Gemini или свой API.',
      readOnlyNotice: 'Редактор конфигурации недоступен в этом профиле; изменения действуют до перезапуска.',
      activationTitle: 'Хаб агентов включён',
      activationBody: 'Подключите подписки (Google Antigravity, Anthropic Claude Code, OpenAI Codex, Gemini CLI) или API-провайдеров — они сразу появятся в выборе моделей чата и как сабагенты.',
      activationPrimary: 'Настроить модели и подписки',
      activationLater: 'Позже',
    }

    /** Shell-like quote-aware CLI argument parser (`"a b"`, `'c d'`, `a\ b`). */
    function parseCliArgs(input) {
      const str = String(input ?? '')
      const args = []
      let current = ''
      let inSingle = false
      let inDouble = false
      let hasToken = false

      for (let i = 0; i < str.length; i++) {
        const ch = str[i]
        if (inSingle) {
          if (ch === '\'') inSingle = false
          else current += ch
          continue
        }
        if (inDouble) {
          if (ch === '\\' && i + 1 < str.length && (str[i + 1] === '"' || str[i + 1] === '\\')) {
            current += str[++i]
          } else if (ch === '"') {
            inDouble = false
          } else {
            current += ch
          }
          continue
        }
        if (ch === '\\' && i + 1 < str.length) {
          current += str[++i]
          hasToken = true
          continue
        }
        if (ch === '\'') {
          inSingle = true
          hasToken = true
          continue
        }
        if (ch === '"') {
          inDouble = true
          hasToken = true
          continue
        }
        if (/\s/.test(ch)) {
          if (hasToken) {
            args.push(current)
            current = ''
            hasToken = false
          }
          continue
        }
        current += ch
        hasToken = true
      }
      if (hasToken) args.push(current)
      return args
    }

    /** Format CLI args array back into a quote-safe string for editing. */
    function formatCliArgs(args) {
      if (!Array.isArray(args) || args.length === 0) return ''
      return args.map((raw) => {
        const s = String(raw ?? '')
        if (s === '') return '""'
        if (!/[\s"'\\]/.test(s)) return s
        return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
      }).join(' ')
    }

    /** Parse `KEY=VALUE` lines preserving `=` inside values (e.g. base64 tokens). */
    function parseEnvLines(text) {
      const out = {}
      for (const rawLine of String(text ?? '').split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        const eq = line.indexOf('=')
        if (eq <= 0) continue
        const key = line.slice(0, eq).trim()
        const value = line.slice(eq + 1)
        if (key) out[key] = value
      }
      return out
    }

    /** Format env object to `KEY=VALUE` lines. */
    function formatEnvLines(env) {
      if (!env || typeof env !== 'object') return ''
      return Object.entries(env)
        .filter(([k, v]) => typeof k === 'string' && k.trim() !== '' && v !== undefined && v !== null)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')
    }

    async function apiGet() {
      const res = await fetch(API, { method: 'GET', cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    }

    async function apiPost(payload) {
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`)
      return json
    }

    /** Shared client store keeping Plugins → Agent Hub and Settings → Models in sync. */
    function hasPendingWork(data) {
      return Boolean(data?.nativeCatalogs?.some(c => c.pending) || data?.providers?.some(p =>
        p.login?.status === 'running'
        || p.login?.status === 'verifying'
        || (p.enabled && p.live?.catalogRefreshing === true),
      ))
    }

    function inferBusyTarget(payload, opts) {
      if (opts && Object.hasOwn(opts, 'busyId')) return opts.busyId || null
      if (typeof payload?.id === 'string' && payload.id.trim() !== '') return payload.id.trim()
      if (payload?.action === 'upsert-provider' && typeof payload?.provider?.id === 'string' && payload.provider.id.trim() !== '') {
        return payload.provider.id.trim()
      }
      return null
    }

    function createHubStore(pollIntervalMs = 1500) {
      let busyCounts = {}
      let globalBusyCount = 0
      let snapshot = { data: null, loading: false, busy: false, globalBusy: false, busyIds: {}, error: null }
      const listeners = new Set()
      let inflight = null
      let pollTimer = null
      let focusBound = false

      const emit = () => {
        for (const fn of listeners) fn(snapshot)
      }

      const computeBusyFields = () => {
        const activeIds = {}
        let anyPerId = false
        for (const [k, count] of Object.entries(busyCounts)) {
          if (count > 0) {
            activeIds[k] = true
            anyPerId = true
          }
        }
        const globalBusy = globalBusyCount > 0
        return {
          globalBusy,
          busyIds: activeIds,
          busy: globalBusy || anyPerId,
        }
      }

      const load = async (silent = false) => {
        if (inflight) return inflight
        if (!silent) patch({ loading: true, error: null })
        const request = apiGet()
          .then((data) => {
            if (inflight !== request) return snapshot.data
            const next = silent
              ? { data, loading: false }
              : { data, loading: false, error: null }
            patch(next)
            return data
          })
          .catch((err) => {
            if (inflight !== request) return snapshot.data
            if (!silent) {
              patch({ loading: false, error: err?.message || String(err) })
            }
            throw err
          })
          .finally(() => { if (inflight === request) inflight = null })
        inflight = request
        return request
      }

      const onWindowFocus = () => {
        if (listeners.size > 0 && hasPendingWork(snapshot.data)) {
          void load(true).catch(() => {})
        }
      }
      const onVisibilityChange = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          onWindowFocus()
        }
      }

      const stopPolling = () => {
        if (pollTimer !== null) {
          clearInterval(pollTimer)
          pollTimer = null
        }
        if (focusBound) {
          focusBound = false
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('focus', onWindowFocus)
          }
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisibilityChange)
          }
        }
      }

      const syncPolling = () => {
        const shouldPoll = listeners.size > 0 && hasPendingWork(snapshot.data)
        if (!shouldPoll) {
          stopPolling()
          return
        }
        if (pollTimer === null && typeof setInterval === 'function') {
          pollTimer = setInterval(() => {
            if (listeners.size === 0 || !hasPendingWork(snapshot.data)) {
              stopPolling()
              return
            }
            void load(true).catch(() => {})
          }, pollIntervalMs)
          pollTimer?.unref?.()
        }
        if (!focusBound) {
          focusBound = true
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('focus', onWindowFocus)
          }
          if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', onVisibilityChange)
          }
        }
      }

      const patch = (next) => {
        snapshot = { ...snapshot, ...next }
        syncPolling()
        emit()
      }

      const act = async (payload, opts = {}) => {
        const targetId = inferBusyTarget(payload, opts)
        if (targetId) {
          busyCounts = { ...busyCounts, [targetId]: (busyCounts[targetId] || 0) + 1 }
        } else {
          globalBusyCount += 1
        }
        patch({ ...computeBusyFields(), error: null })
        try {
          const res = await apiPost(payload)
          if (targetId) {
            const nextCount = Math.max(0, (busyCounts[targetId] || 1) - 1)
            const nextCounts = { ...busyCounts }
            if (nextCount === 0) delete nextCounts[targetId]
            else nextCounts[targetId] = nextCount
            busyCounts = nextCounts
          } else {
            globalBusyCount = Math.max(0, globalBusyCount - 1)
          }
          const busyFields = computeBusyFields()
          const updated = res?.providers ? res : res?.state
          if (updated?.providers) {
            // A poll started before the save may still carry the previous settings.
            inflight = null
            patch({ data: updated, loading: false, ...busyFields, error: null })
          } else patch(busyFields)
          return res
        } catch (err) {
          if (targetId) {
            const nextCount = Math.max(0, (busyCounts[targetId] || 1) - 1)
            const nextCounts = { ...busyCounts }
            if (nextCount === 0) delete nextCounts[targetId]
            else nextCounts[targetId] = nextCount
            busyCounts = nextCounts
          } else {
            globalBusyCount = Math.max(0, globalBusyCount - 1)
          }
          patch({ ...computeBusyFields(), error: err?.message || String(err) })
          throw err
        }
      }

      const isProviderBusy = (providerId) => {
        if (snapshot.globalBusy) return true
        return Boolean(providerId && snapshot.busyIds?.[providerId])
      }

      return {
        getSnapshot: () => snapshot,
        isProviderBusy,
        subscribe: (fn) => {
          listeners.add(fn)
          syncPolling()
          return () => {
            listeners.delete(fn)
            syncPolling()
          }
        },
        load,
        act,
        stopPolling,
        helpers: { parseCliArgs, formatCliArgs, parseEnvLines, formatEnvLines },
      }
    }

    const stylesText = `
      .ah-wrap { display: flex; flex-direction: column; gap: 16px; color: var(--dsw-alias-label-primary, inherit); font-size: 13px; }
      .ah-footer-wrap { display: flex; flex-direction: column; gap: 12px; margin-top: 20px; padding-top: 18px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.2)); color: var(--dsw-alias-label-primary, inherit); font-size: 13px; }
      .ah-sec-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
      .ah-sec-title { font-size: 14px; font-weight: 600; margin: 0 0 3px 0; color: var(--dsw-alias-label-primary, inherit); }
      .ah-sec-sub { font-size: 12px; color: var(--dsw-alias-label-secondary, #6b7280); margin: 0; line-height: 1.45; max-width: 640px; }
      .ah-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .ah-btn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.28)); background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-label-primary, inherit); border-radius: var(--dsw-radius-md, 8px); padding: 5px 11px; font-size: 12px; font-weight: 500; cursor: pointer; line-height: 1.3; transition: background 0.12s ease, border-color 0.12s ease; }
      .ah-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.09)); }
      .ah-btn:disabled { opacity: 0.5; cursor: default; }
      .ah-btn-primary { background: var(--dsw-alias-button-primary-fill, #111827); color: var(--dsw-alias-label-primary-foreground, #ffffff); border-color: transparent; }
      .ah-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #1f2937); filter: brightness(1.04); }
      .ah-btn-ghost { border-color: transparent; background: transparent; color: var(--dsw-alias-label-secondary, #6b7280); padding: 5px 8px; }
      .ah-btn-ghost:hover:not(:disabled) { color: var(--dsw-alias-label-primary, inherit); background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.08)); }
      .ah-btn-danger { color: var(--dsw-alias-state-error-primary, #dc2626); border-color: rgba(220,38,38,0.32); }
      .ah-btn-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger, rgba(220,38,38,0.09)); }
      .ah-card { background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1, transparent)); border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2, rgba(127,127,127,0.2))); border-radius: var(--dsw-radius-lg, 12px); overflow: hidden; }
      .ah-list { display: flex; flex-direction: column; }
      .ah-item { border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.16)); }
      .ah-item:last-child { border-bottom: none; }
      .ah-item-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 11px 14px; min-height: 48px; box-sizing: border-box; flex-wrap: wrap; }
      .ah-item-main { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1 1 240px; cursor: pointer; }
      .ah-dot { width: 8px; height: 8px; border-radius: 999px; flex-shrink: 0; background: var(--dsw-alias-label-tertiary, #9ca3af); }
      .ah-dot-ok { background: var(--dsw-alias-state-success-primary, #16a34a); }
      .ah-dot-warn { background: var(--dsw-alias-state-warn-label, #d97706); }
      .ah-dot-err { background: var(--dsw-alias-state-error-primary, #dc2626); }
      .ah-item-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .ah-item-title { display: flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 600; flex-wrap: wrap; }
      .ah-item-meta { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--dsw-alias-label-secondary, #6b7280); flex-wrap: wrap; }
      .ah-chip { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12)); color: var(--dsw-alias-label-secondary, inherit); font-weight: 500; }
      .ah-chip-ok { background: rgba(22,163,74,0.14); color: var(--dsw-alias-state-success-primary, #15803d); }
      .ah-chip-warn { background: rgba(217,119,6,0.15); color: var(--dsw-alias-state-warn-label, #b45309); }
      .ah-chip-err { background: rgba(220,38,38,0.14); color: var(--dsw-alias-state-error-primary, #b91c1c); }
      .ah-switch { position: relative; display: inline-flex; width: 34px; height: 20px; border-radius: 999px; border: none; padding: 2px; cursor: pointer; background: var(--dsw-alias-border-l4, rgba(127,127,127,0.35)); transition: background 0.15s ease; flex-shrink: 0; }
      .ah-switch[data-on="true"] { background: var(--dsw-alias-button-primary-fill, #111827); }
      .ah-switch:disabled { opacity: 0.5; cursor: default; }
      .ah-switch-knob { width: 16px; height: 16px; border-radius: 999px; background: #ffffff; transform: translateX(0); transition: transform 0.15s ease; box-shadow: 0 1px 2px rgba(0,0,0,0.22); }
      .ah-switch[data-on="true"] .ah-switch-knob { transform: translateX(14px); }
      .ah-detail { padding: 12px 14px 14px 32px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.14)); background: var(--dsw-alias-bg-module-platform, rgba(127,127,127,0.03)); display: flex; flex-direction: column; gap: 12px; }
      .ah-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
      .ah-check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-size: 12.5px; color: var(--dsw-alias-label-primary, inherit); }
      .ah-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; }
      .ah-field { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; color: var(--dsw-alias-label-secondary, #6b7280); }
      .ah-input, .ah-textarea, .ah-select { border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.28)); background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-label-primary, inherit); border-radius: var(--dsw-radius-sm, 6px); padding: 6px 9px; font-size: 12px; width: 100%; box-sizing: border-box; font-family: inherit; }
      .ah-textarea { min-height: 64px; resize: vertical; }
      .ah-code { font-family: var(--dsw-font-mono, var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)); font-size: 11.5px; }
      .ah-banner { padding: 8px 10px; border-radius: var(--dsw-radius-sm, 7px); font-size: 12px; background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.1)); line-height: 1.45; }
      .ah-banner-ok { background: rgba(22,163,74,0.12); color: var(--dsw-alias-state-success-primary, #15803d); }
      .ah-banner-err { background: rgba(220,38,38,0.12); color: var(--dsw-alias-state-error-primary, #b91c1c); }
      .ah-picker { background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1, transparent)); border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3, rgba(127,127,127,0.26))); border-radius: var(--dsw-radius-lg, 12px); padding: 14px; display: flex; flex-direction: column; gap: 12px; }
      .ah-tabs { display: inline-flex; gap: 4px; padding: 3px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.1)); align-self: flex-start; }
      .ah-tab { border: none; background: transparent; color: var(--dsw-alias-label-secondary, #6b7280); border-radius: var(--dsw-radius-sm, 6px); padding: 4px 10px; font-size: 12px; font-weight: 500; cursor: pointer; }
      .ah-tab[data-active="true"] { background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, inherit); box-shadow: 0 1px 2px rgba(0,0,0,0.08); }
      .ah-preset-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px; }
      .ah-preset-card { text-align: left; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.22)); background: var(--dsw-alias-bg-layer-1, transparent); color: inherit; border-radius: var(--dsw-radius-md, 9px); padding: 10px 11px; cursor: pointer; display: flex; flex-direction: column; gap: 4px; transition: border-color 0.12s ease, background 0.12s ease; }
      .ah-preset-card:hover:not(:disabled) { border-color: var(--dsw-alias-border-l4, rgba(127,127,127,0.45)); background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.06)); }
      .ah-preset-card:disabled { opacity: 0.55; cursor: default; }
      .ah-preset-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 600; }
      .ah-preset-desc { font-size: 11.5px; color: var(--dsw-alias-label-secondary, #6b7280); line-height: 1.38; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .ah-pad { padding: 14px; display: flex; flex-direction: column; gap: 10px; }
      .ah-empty { padding: 18px 14px; font-size: 12.5px; color: var(--dsw-alias-label-secondary, #6b7280); text-align: center; }
      .ah-modal-mask { position: fixed; inset: 0; z-index: 1200; background: rgba(0,0,0,0.36); display: flex; align-items: center; justify-content: center; padding: 20px; }
      .ah-modal { width: 100%; max-width: 440px; background: var(--dsw-alias-bg-layer-1, #ffffff); border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.25)); border-radius: var(--dsw-radius-xl, 14px); padding: 20px; box-shadow: var(--dsw-elevation-prominent, 0 12px 36px rgba(0,0,0,0.22)); display: flex; flex-direction: column; gap: 12px; color: var(--dsw-alias-label-primary, inherit); }
      .ah-modal-title { margin: 0; font-size: 15px; font-weight: 600; }
      .ah-modal-body { margin: 0; font-size: 13px; color: var(--dsw-alias-label-secondary, #6b7280); line-height: 1.5; }
      .ah-modal-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
    `

    function ensureStyles() {
      if (typeof document === 'undefined' || !document.head) return
      if (document.getElementById('dsh-agent-hub-styles')) return
      const el = document.createElement('style')
      el.id = 'dsh-agent-hub-styles'
      el.textContent = stylesText
      document.head.appendChild(el)
    }

    function useHubStore(store) {
      const [snap, setSnap] = useState(() => store.getSnapshot())
      useEffect(() => {
        ensureStyles()
        const off = store.subscribe(setSnap)
        if (!store.getSnapshot().data && !store.getSnapshot().loading) {
          void store.load().catch(() => {})
        }
        return off
      }, [store])
      return snap
    }

    function statusMeta(provider, t) {
      if (provider.login?.status === 'running') {
        return { dot: 'ah-dot ah-dot-warn', text: t('statusSigningIn'), chip: 'ah-chip ah-chip-warn', needsAuth: false }
      }
      if (provider.login?.status === 'verifying') {
        return { dot: 'ah-dot ah-dot-warn', text: t('statusVerifying'), chip: 'ah-chip ah-chip-warn', needsAuth: false }
      }
      const p = provider.probe
      if (p) {
        if (p.ok) {
          if (provider.enabled) {
            return { dot: 'ah-dot ah-dot-ok', text: `${t('statusConnected')} (${p.latencyMs}ms)`, chip: 'ah-chip ah-chip-ok', needsAuth: false }
          }
          return { dot: 'ah-dot ah-dot-ok', text: t('statusSignedIn'), chip: 'ah-chip ah-chip-ok', needsAuth: false }
        }
        if (p.status === 'auth-required') return { dot: 'ah-dot ah-dot-warn', text: t('statusAuthRequired'), chip: 'ah-chip ah-chip-warn', needsAuth: true }
        if (p.status === 'cli-missing') return { dot: 'ah-dot ah-dot-err', text: t('statusCliMissing'), chip: 'ah-chip ah-chip-err', needsAuth: false }
        return { dot: 'ah-dot ah-dot-err', text: t('statusError'), chip: 'ah-chip ah-chip-err', needsAuth: false }
      }
      if (provider.driver === 'openai-compat' && provider.credential?.required) {
        return provider.credential.configured
          ? { dot: 'ah-dot ah-dot-ok', text: t('keyConfigured'), chip: 'ah-chip ah-chip-ok', needsAuth: false }
          : { dot: 'ah-dot ah-dot-warn', text: t('keyMissing'), chip: 'ah-chip ah-chip-warn', needsAuth: true }
      }
      if (provider.enabled && provider.live?.modelCount > 0) {
        return { dot: 'ah-dot ah-dot-ok', text: t('enabled'), chip: 'ah-chip ah-chip-ok', needsAuth: false }
      }
      return { dot: 'ah-dot', text: provider.enabled ? t('statusIdle') : t('disabled'), chip: 'ah-chip', needsAuth: false }
    }

    function Switch({ checked, disabled, label, onChange }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked,
        'aria-label': label,
        className: 'ah-switch',
        'data-on': checked ? 'true' : 'false',
        disabled,
        onClick: (e) => {
          e.stopPropagation()
          onChange(!checked)
        },
      }, h('span', { className: 'ah-switch-knob' }))
    }

    function buildDraftFromProvider(provider) {
      return {
        ...provider,
        argsText: formatCliArgs(provider.args),
        loginArgsText: formatCliArgs(provider.loginArgs),
        envText: formatEnvLines(provider.env),
        mcpServersText: Array.isArray(provider.mcpServers) && provider.mcpServers.length > 0
          ? JSON.stringify(provider.mcpServers, null, 2)
          : '',
      }
    }

    function NativeRow({item:c, store, busy, t}) {
      const [key,setKey] = useState('')
      const send = (args) => void store.act({action:'native-catalog',id:c.id,...args})
        .then(() => setKey('')).catch(() => {})
      const btn = (label, onClick) => h('button',{type:'button',className:'ah-btn',disabled:busy || c.pending,onClick},label)
      const other = [...new Set([...(c.pins || []), ...(c.available || []).filter(m => !c.models.includes(m))])]
      return h('div',{className:'ah-item'},
        h('div',{className:'ah-item-row'},
          h('div',{className:'ah-item-info'},
            h('div',{className:'ah-item-title'}, c.title,
              h('span',{className:'ah-chip'},c.models.length ? t('modelsCount',{n:String(c.models.length)}) : t('installed'))),
            h('div',{className:'ah-item-meta'},c.pending ? t('probing') :
              c.updatedAt ? t('checked')+' '+new Date(c.updatedAt).toLocaleString()+' · /models' : c.id),
            c.error && h('div',{className:'ah-banner ah-banner-err'},t('syncError')+' · '+c.error)),
          h('div',{className:'ah-actions'},
            !c.connected && h('input',{type:'password',className:'ah-input',autoComplete:'off',value:key,placeholder:t('keyHint'),onChange:e=>setKey(e.target.value)}),
            c.managed && c.connected && btn(t('refreshModels'),()=>void store.act({action:'refresh-models',id:c.id}).catch(()=>{})),
            btn(!c.connected ? t('connectApi') : c.managed ? t('syncOff') : t('syncOn'),()=>send({enabled:!c.connected || !c.managed,key})))),
        c.models.length > 0 && h('div',{style:{display:'flex',gap:5,flexWrap:'wrap',padding:'0 12px 10px'}},
          c.models.map(m => h('span',{className:'ah-chip',key:m},m))),
        c.managed && c.id === 'openai' && other.length > 0 && h('details',{style:{padding:'0 12px 12px'}},
          h('summary',{style:{cursor:'pointer'}},t('extra')+' · '+t('pinned')),
          h('div',{style:{display:'flex',gap:10,flexWrap:'wrap',marginTop:8}},
            other.map(m => h('label',{key:m},h('input',{type:'checkbox',disabled:busy,checked:c.pins.includes(m),
              onChange:e=>send({pins:e.target.checked ? [...c.pins,m] : c.pins.filter(x=>x!==m)})}),m)))))
    }

    function NativeSection({state,store,busy,t}) {
      const entries = state?.nativeCatalogs?.filter(c => c.connected || c.managed)
      if (!entries?.length) return null
      return h('div',{className:'ah-card'},h('h4',{className:'ah-sec-title',style:{padding:'12px'}},t('nativeTitle')),
        entries.map(item => h(NativeRow,{key:item.id,item,store,busy,t})))
    }

    /** Preset picker card used in both Plugins → Agent Hub and Settings → Models footer. */
    function AddProviderPicker({ presets, nativeCatalogs, store, busy, t, onSelect, onCancel }) {
      const [query,setQuery] = useState('')
      const matches = text => text.toLowerCase().includes(query.trim().toLowerCase())
      const [tab, setTab] = useState('all')
      const filtered = (presets || []).filter((preset) => {
        if (query.trim()) return matches(preset.displayName+' '+preset.presetId)
        if (tab === 'subs') return preset.driver !== 'openai-compat'
        if (tab === 'api') return preset.driver === 'openai-compat'
        return true
      })

      return h('div', { className: 'ah-picker' },
        h('div', { className: 'ah-sec-head' },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h('strong', { style: { fontSize: 13 } }, t('pickerTitle')),
            h('div', { className: 'ah-tabs', role: 'tablist' },
              h('button', { type: 'button', role: 'tab', className: 'ah-tab', 'data-active': tab === 'subs' ? 'true' : 'false', onClick: () => setTab('subs') }, t('pickerTabSubs')),
              h('button', { type: 'button', role: 'tab', className: 'ah-tab', 'data-active': tab === 'api' ? 'true' : 'false', onClick: () => setTab('api') }, t('pickerTabApi')),
              h('button', { type: 'button', role: 'tab', className: 'ah-tab', 'data-active': tab === 'all' ? 'true' : 'false', onClick: () => setTab('all') }, t('pickerTabAll')),
            ),
          ),
          h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', onClick: onCancel }, t('cancelAdd')),
        ),
        h('input',{className:'ah-input',value:query,placeholder:t('search'),onChange:e=>setQuery(e.target.value)}),
        (tab !== 'subs' || query.trim()) && nativeCatalogs?.filter(c => !c.connected && matches(c.title+' '+c.id))
          .map(item => h(NativeRow,{key:item.id,item,store,busy,t})),
        h('div', { className: 'ah-preset-grid' },
          filtered.map((preset) =>
            h('button', {
              key: preset.presetId,
              type: 'button',
              className: 'ah-preset-card',
              disabled: busy,
              onClick: () => onSelect(preset.presetId),
            },
              h('div', { className: 'ah-preset-head' },
                h('span', null, preset.displayName),
                h('span', { className: 'ah-chip' }, preset.driver),
              ),
              h('div', { className: 'ah-preset-desc' }, preset.description),
            ),
          ),
        ),
      )
    }

    /** Shared provider list with compact rows, inline auth, per-provider busy, delete confirm, and advanced editor. */
    function ProviderList({ store, state, globalBusy, busyIds, t, expandedId, setExpandedId, compact = false }) {
      const [draft, setDraft] = useState(null)
      const [showAdvanced, setShowAdvanced] = useState(false)
      const [keyInputs, setKeyInputs] = useState({})
      const [testResults, setTestResults] = useState({})
      const [confirmDeleteId, setConfirmDeleteId] = useState(null)
      const [draftError, setDraftError] = useState(null)

      const isRowBusy = id => Boolean(globalBusy || (id && busyIds?.[id]))

      const openRow = useCallback((provider) => {
        setConfirmDeleteId(null)
        setDraftError(null)
        if (expandedId === provider.id) {
          setExpandedId(null)
          setDraft(null)
          setShowAdvanced(false)
          return
        }
        setExpandedId(provider.id)
        setDraft(buildDraftFromProvider(provider))
        setShowAdvanced(!compact && provider.driver === 'cli-exec')
      }, [expandedId, setExpandedId, compact])

      useEffect(() => {
        if (!expandedId || !state?.providers) return
        const found = state.providers.find(p => p.id === expandedId)
        if (!found) {
          setExpandedId(null)
          setDraft(null)
          setConfirmDeleteId(null)
          return
        }
        setDraft((prev) => {
          if (prev && prev.id === found.id) return prev
          return buildDraftFromProvider(found)
        })
      }, [expandedId, state, setExpandedId])

      const saveEdit = () => {
        if (!draft) return
        setDraftError(null)
        let parsedMcpServers
        const supportsMcp = draft.driver === 'acp' || draft.driver === 'claude-code'
        if (supportsMcp) {
          const rawMcp = String(draft.mcpServersText ?? '').trim()
          if (rawMcp === '') {
            parsedMcpServers = []
          } else {
            try {
              const parsed = JSON.parse(rawMcp)
              if (!Array.isArray(parsed)) {
                setDraftError(t('invalidMcpJson'))
                return
              }
              parsedMcpServers = parsed
            } catch {
              setDraftError(t('invalidMcpJson'))
              return
            }
          }
        }

        const latest = (state?.providers || []).find(p => p.id === draft.id)
        const { live, credential, probe, login, argsText, loginArgsText, envText, mcpServersText, ...clean } = draft
        const nextProvider = {
          ...clean,
          // Preserve live enabled/roles state mutated via row switch & role checkboxes.
          ...(latest ? { enabled: latest.enabled, roles: latest.roles } : {}),
          args: parseCliArgs(argsText),
          loginArgs: parseCliArgs(loginArgsText),
          env: parseEnvLines(envText),
          ...(supportsMcp ? { mcpServers: parsedMcpServers } : {}),
        }
        void store.act({ action: 'upsert-provider', provider: nextProvider }, { busyId: draft.id })
          .then(() => {
            setExpandedId(null)
            setDraft(null)
            setShowAdvanced(false)
            setDraftError(null)
          })
          .catch(() => {})
      }

      const runTestPrompt = async (provider) => {
        setTestResults(prev => ({ ...prev, [provider.id]: { running: true } }))
        try {
          const res = await apiPost({ action: 'test-prompt', id: provider.id })
          setTestResults(prev => ({ ...prev, [provider.id]: res }))
        } catch (err) {
          setTestResults(prev => ({ ...prev, [provider.id]: { ok: false, error: err?.message || String(err) } }))
        }
      }

      if (!state?.providers?.length) {
        return h('div', { className: 'ah-card' }, h('div', { className: 'ah-empty' }, t('noProviders')))
      }

      return h('div', { className: 'ah-card' },
        h('div', { className: 'ah-list' },
          state.providers.map((p) => {
            const rowBusy = isRowBusy(p.id)
            const meta = statusMeta(p, t)
            const isOpen = expandedId === p.id
            const testRes = testResults[p.id]
            const canCliLogin = p.driver !== 'openai-compat' && p.loginArgs?.length > 0
            const isLoggingIn = p.login?.status === 'running' || p.login?.status === 'verifying'
            const loginBtnLabel = p.login?.status === 'verifying'
              ? t('verifying')
              : isLoggingIn
                ? t('signingIn')
                : t('signIn')
            const showRowSignIn = canCliLogin && (isLoggingIn || meta.needsAuth || (!p.enabled && !p.probe?.ok))
            const isConfirmingDelete = confirmDeleteId === p.id

            return h('div', { key: p.id, className: 'ah-item' },
              h('div', { className: 'ah-item-row' },
                h('div', { className: 'ah-item-main', onClick: () => openRow(p) },
                  h('span', { className: meta.dot, title: meta.text }),
                  h('div', { className: 'ah-item-info' },
                    h('div', { className: 'ah-item-title' },
                      h('span', null, p.displayName),
                      p.roles?.orchestrator && h('span', { className: 'ah-chip' }, t('chatChip')),
                      p.roles?.subagent && h('span', { className: 'ah-chip' }, t('subagentChip')),
                      h('span', { className: meta.chip }, meta.text),
                    ),
                    h('div', { className: 'ah-item-meta' },
                      h('span', { className: 'ah-code' }, p.id),
                      h('span', null, '·'),
                      h('span', null, p.driver),
                      p.live?.cliVersion && h('span', {title:p.command}, p.live.cliVersion),
                      p.live?.catalogSource && h('span', null, p.live.catalogSource),
                      !!p.live?.updatedAt && h('time', null, new Date(p.live.updatedAt).toLocaleString()),
                      p.live?.failed && h('span',{role:'alert'},t('syncError')),
                      p.live?.modelCount > 0 && h(Fragment, null,
                        h('span', null, '·'),
                        h('span', null, t('modelsCount', { n: String(p.live.modelCount) })),
                      ),
                    ),
                  ),
                ),
                h('div', { className: 'ah-actions' },
                  showRowSignIn && h('button', {
                    type: 'button',
                    className: 'ah-btn ah-btn-primary',
                    disabled: rowBusy || isLoggingIn,
                    onClick: (e) => {
                      e.stopPropagation()
                      if (!isOpen) openRow(p)
                      void store.act({ action: 'start-login', id: p.id }, { busyId: p.id }).catch(() => {})
                    },
                  }, loginBtnLabel),
                  h('button', {
                    type: 'button',
                    className: 'ah-btn ah-btn-ghost',
                    disabled: rowBusy,
                    onClick: () => openRow(p),
                  }, isOpen ? t('collapse') : t('configure')),
                  h(Switch, {
                    checked: Boolean(p.enabled),
                    disabled: rowBusy || isLoggingIn,
                    label: p.displayName,
                    onChange: (next) => void store.act({ action: 'toggle-provider', id: p.id, enabled: next }, { busyId: p.id }).catch(() => {}),
                  }),
                ),
              ),

              isOpen && h('div', { className: 'ah-detail' },
                // Primary auth & quick actions bar
                h('div', { className: 'ah-actions' },
                  canCliLogin && h('button', {
                    type: 'button',
                    className: 'ah-btn ah-btn-primary',
                    disabled: rowBusy || isLoggingIn,
                    onClick: () => void store.act({ action: 'start-login', id: p.id }, { busyId: p.id }).catch(() => {}),
                  }, loginBtnLabel),
                  h('button', {
                    type: 'button',
                    className: 'ah-btn',
                    disabled: rowBusy,
                    onClick: () => void store.act({ action: 'probe', id: p.id }, { busyId: p.id }).catch(() => {}),
                  }, t('testConn')),
                  h('button', {
                    type: 'button',
                    className: 'ah-btn',
                    disabled: rowBusy,
                    onClick: () => void store.act({ action: 'refresh-models', id: p.id }, { busyId: p.id }).catch(() => {}),
                  }, t('refreshModels')),
                  p.enabled && h('button', {
                    type: 'button',
                    className: 'ah-btn',
                    disabled: rowBusy || testRes?.running,
                    onClick: () => void runTestPrompt(p),
                  }, testRes?.running ? t('testing') : t('testPrompt')),
                  h('button', {
                    type: 'button',
                    className: 'ah-btn ah-btn-ghost',
                    onClick: () => setShowAdvanced(v => !v),
                  }, showAdvanced ? `▾ ${t('advanced')}` : `▸ ${t('advanced')}`),
                  isConfirmingDelete
                    ? h('div', { className: 'ah-actions', style: { marginLeft: 'auto' } },
                        h('button', {
                          type: 'button',
                          className: 'ah-btn ah-btn-danger',
                          disabled: rowBusy,
                          onClick: () => {
                            setConfirmDeleteId(null)
                            void store.act({ action: 'delete-provider', id: p.id }, { busyId: p.id }).catch(() => {})
                          },
                        }, t('confirmRemove')),
                        h('button', {
                          type: 'button',
                          className: 'ah-btn ah-btn-ghost',
                          onClick: () => setConfirmDeleteId(null),
                        }, t('cancelAdd')),
                      )
                    : h('button', {
                        type: 'button',
                        className: 'ah-btn ah-btn-danger',
                        style: { marginLeft: 'auto' },
                        disabled: rowBusy,
                        onClick: () => setConfirmDeleteId(p.id),
                      }, t('remove')),
                ),

                // API key input for credential-backed routes
                p.apiKeyEnv && h('div', { className: 'ah-row' },
                  h('span', { className: 'ah-code' }, `${p.apiKeyEnv}: ${p.credential?.configured ? (p.credential.masked || '••••') : t('keyMissing')}`),
                  h('input', {
                    className: 'ah-input',
                    style: { maxWidth: 280 },
                    type: 'password',
                    placeholder: t('keyPlaceholder'),
                    value: keyInputs[p.id] ?? '',
                    onChange: e => setKeyInputs(prev => ({ ...prev, [p.id]: e.target.value })),
                  }),
                  h('button', {
                    type: 'button',
                    className: 'ah-btn ah-btn-primary',
                    disabled: rowBusy || !(keyInputs[p.id] || '').trim(),
                    onClick: () => void store.act({ action: 'save-key', ref: p.apiKeyEnv, value: keyInputs[p.id] }, { busyId: p.id })
                      .then(() => setKeyInputs(prev => ({ ...prev, [p.id]: '' })))
                      .catch(() => {}),
                  }, t('saveKey')),
                  p.credential?.configured && h('button', {
                    type: 'button',
                    className: 'ah-btn',
                    disabled: rowBusy,
                    onClick: () => void store.act({ action: 'clear-key', ref: p.apiKeyEnv }, { busyId: p.id }).catch(() => {}),
                  }, t('clearKey')),
                ),

                // Role checkboxes
                h('div', { className: 'ah-row' },
                  h('label', { className: 'ah-check' },
                    h('input', {
                      type: 'checkbox',
                      checked: Boolean(p.roles?.orchestrator),
                      disabled: rowBusy,
                      onChange: e => void store.act({ action: 'toggle-provider', id: p.id, orchestrator: e.target.checked }, { busyId: p.id }).catch(() => {}),
                    }),
                    t('orchestrator'),
                  ),
                  h('label', { className: 'ah-check' },
                    h('input', {
                      type: 'checkbox',
                      checked: Boolean(p.roles?.subagent),
                      disabled: rowBusy,
                      onChange: e => void store.act({ action: 'toggle-provider', id: p.id, subagent: e.target.checked }, { busyId: p.id }).catch(() => {}),
                    }),
                    `${t('subagent')} (${p.toolName})`,
                  ),
                ),

                // Live discovered models preview
                p.live?.models?.length > 0 && h('div', { className: 'ah-row' },
                  h('span', { className: 'ah-item-meta' }, `${t('liveModels')}:`),
                  p.live.models.slice(0, 12).map(m =>
                    h('span', { key: m.id, className: 'ah-chip', title: m.id }, m.name || m.id),
                  ),
                  p.live.models.length > 12 && h('span', { className: 'ah-item-meta' }, `+${p.live.models.length - 12}`),
                ),

                // Status feedback banners
                p.probe?.message && h('div', { className: `ah-banner ${p.probe.ok ? 'ah-banner-ok' : 'ah-banner-err'}` }, p.probe.message),
                p.login && p.login.status !== 'idle' && h('div', {
                  className: `ah-banner ${
                    p.login.status === 'failed' || (p.login.status === 'completed' && p.login.error)
                      ? 'ah-banner-err'
                      : p.login.status === 'completed'
                        ? 'ah-banner-ok'
                        : ''
                  }`,
                },
                  p.login.status === 'running' && t('loginRunning'),
                  p.login.status === 'verifying' && t('loginVerifying'),
                  p.login.status === 'completed' && !p.login.error && t('loginCompleted'),
                  p.login.status === 'completed' && p.login.error && p.login.error,
                  p.login.status === 'failed' && `${t('loginFailed')}${p.login.error ? `: ${p.login.error}` : ''}`,
                  p.login.status === 'cancelled' && t('loginCancelled'),
                  p.login.status === 'running' && p.login.url && h(Fragment, null, ' · ', h('a', { href: p.login.url, target: '_blank', rel: 'noreferrer' }, t('openAuthUrl'))),
                  p.login.status === 'running' && p.login.code && ` · ${t('deviceCode')}: ${p.login.code}`,
                  p.login.status === 'running' && h('button', {
                    type: 'button',
                    className: 'ah-btn',
                    style: { marginLeft: 8 },
                    onClick: () => void store.act({ action: 'cancel-login', id: p.id }, { busyId: p.id }).catch(() => {}),
                  }, t('cancelLogin')),
                ),
                testRes && !testRes.running && h('div', { className: `ah-banner ${testRes.ok ? '' : 'ah-banner-err'}` },
                  testRes.ok
                    ? `✔ ${testRes.model} (${testRes.latencyMs}ms): ${testRes.text || '(empty)'}`
                    : `✘ ${testRes.error || testRes.finishReason?.failure?.message || 'Test failed'}`,
                ),

                // Advanced connection & security fields
                showAdvanced && draft && draft.id === p.id && h(Fragment, null,
                  h('div', { className: 'ah-grid' },
                    h('label', { className: 'ah-field' }, t('displayName'),
                      h('input', { className: 'ah-input', value: draft.displayName || '', onChange: e => setDraft({ ...draft, displayName: e.target.value }) }),
                    ),
                    h('label', { className: 'ah-field' }, t('toolName'),
                      h('input', { className: 'ah-input ah-code', value: draft.toolName || '', onChange: e => setDraft({ ...draft, toolName: e.target.value }) }),
                    ),
                    h('label', { className: 'ah-field' }, t('defaultModel'),
                      h('input', { className: 'ah-input ah-code', value: draft.defaultModel || '', onChange: e => setDraft({ ...draft, defaultModel: e.target.value }) }),
                    ),
                    draft.driver !== 'openai-compat' && h(Fragment, null,
                      draft.commandMode && h('label',{className:'ah-field'},t('command'),
                        h('select',{className:'ah-input',value:draft.commandMode,onChange:e=>setDraft({...draft,commandMode:e.target.value})},
                          h('option',{value:'auto'},t('automatic')),h('option',{value:'manual'},t('manual')))),
                      h('label', { className: 'ah-field' }, t('command'),
                        h('input', { className: 'ah-input ah-code', disabled:draft.commandMode === 'auto', value: draft.command || '', onChange: e => setDraft({ ...draft, command: e.target.value }) }),
                      ),
                      h('label', { className: 'ah-field' }, t('args'),
                        h('input', { className: 'ah-input ah-code', value: draft.argsText || '', onChange: e => setDraft({ ...draft, argsText: e.target.value }) }),
                      ),
                      h('label', { className: 'ah-field' }, t('loginArgs'),
                        h('input', { className: 'ah-input ah-code', value: draft.loginArgsText || '', onChange: e => setDraft({ ...draft, loginArgsText: e.target.value }) }),
                      ),
                      h('label', { className: 'ah-field' }, t('permissions'),
                        h('select', {
                          className: 'ah-select',
                          value: draft.permissions || 'auto',
                          onChange: e => setDraft({ ...draft, permissions: e.target.value }),
                        },
                          h('option', { value: 'auto' }, t('permAuto')),
                          h('option', { value: 'ask' }, t('permAsk')),
                          h('option', { value: 'allow' }, t('permAllow')),
                          h('option', { value: 'reject' }, t('permReject')),
                        ),
                      ),
                      draft.driver !== 'openai-compat' && h('label', { className: 'ah-field' },
                        h('span', null, t('intelligentUi')),
                        h('input', {
                          type: 'checkbox',
                          checked: draft.intelligentUi !== false,
                          onChange: e => setDraft({ ...draft, intelligentUi: e.target.checked }),
                        }),
                      ),
                      (draft.driver === 'acp' || draft.driver === 'codex' || draft.driver === 'claude-code') && h('label', { className: 'ah-field' }, t('subagentPermission'),
                        h('select', {
                          className: 'ah-select',
                          value: draft.subagentPermission || 'reject',
                          onChange: e => setDraft({ ...draft, subagentPermission: e.target.value }),
                        },
                          h('option', { value: 'reject' }, t('subagentPermReject')),
                          h('option', { value: 'allow' }, t('subagentPermAllow')),
                        ),
                      ),
                      draft.driver === 'claude-code' && h(Fragment, null,
                        h('label', { className: 'ah-field' }, t('permissionMode'),
                          h('select', {
                            className: 'ah-select',
                            value: draft.permissionMode || 'dontAsk',
                            onChange: e => setDraft({ ...draft, permissionMode: e.target.value }),
                          },
                            h('option', { value: 'dontAsk' }, 'dontAsk'),
                            h('option', { value: 'acceptEdits' }, 'acceptEdits'),
                            h('option', { value: 'auto' }, 'auto'),
                            h('option', { value: 'plan' }, 'plan'),
                            h('option', { value: 'bypassPermissions' }, 'bypassPermissions'),
                          ),
                        ),
                        h('label', { className: 'ah-field' }, t('orchestratorPermissionMode'),
                          h('select', {
                            className: 'ah-select',
                            value: draft.orchestratorPermissionMode || 'dontAsk',
                            onChange: e => setDraft({ ...draft, orchestratorPermissionMode: e.target.value }),
                          },
                            h('option', { value: 'dontAsk' }, 'dontAsk'),
                            h('option', { value: 'acceptEdits' }, 'acceptEdits'),
                            h('option', { value: 'auto' }, 'auto'),
                            h('option', { value: 'plan' }, 'plan'),
                            h('option', { value: 'bypassPermissions' }, 'bypassPermissions'),
                          ),
                        ),
                      ),
                      draft.driver === 'codex' && h('label', { className: 'ah-field' }, t('permissionMode'),
                        h('select', {
                          className: 'ah-select',
                          value: draft.permissionMode || 'never',
                          onChange: e => setDraft({ ...draft, permissionMode: e.target.value }),
                        },
                          h('option', { value: 'never' }, 'never'),
                          h('option', { value: 'approve-for-me' }, 'approve-for-me'),
                          h('option', { value: 'dangerously-bypass-approvals-and-sandbox' }, 'dangerously-bypass-approvals-and-sandbox'),
                        ),
                      ),
                    ),
                    draft.driver === 'openai-compat' && h(Fragment, null,
                      h('label', { className: 'ah-field' }, t('baseURL'),
                        h('input', { className: 'ah-input ah-code', value: draft.baseURL || '', onChange: e => setDraft({ ...draft, baseURL: e.target.value }) }),
                      ),
                      h('label', { className: 'ah-field' }, t('apiStyle'),
                        h('select', {
                          className: 'ah-select',
                          value: draft.apiStyle || 'openai-completions',
                          onChange: e => setDraft({ ...draft, apiStyle: e.target.value }),
                        },
                          h('option', { value: 'openai-completions' }, t('apiStyleOpenAi')),
                          h('option', { value: 'google-generative-ai' }, t('apiStyleGemini')),
                        ),
                      ),
                      h('label', { className: 'ah-field' }, t('apiKeyEnv'),
                        h('input', { className: 'ah-input ah-code', value: draft.apiKeyEnv || '', onChange: e => setDraft({ ...draft, apiKeyEnv: e.target.value }) }),
                      ),
                    ),
                  ),
                  (draft.driver === 'acp' || draft.driver === 'claude-code') && h('div', { className: 'ah-row' },
                    draft.driver === 'acp' && h('label', { className: 'ah-check' },
                      h('input', {
                        type: 'checkbox',
                        checked: draft.includeClaude !== false,
                        onChange: e => setDraft({ ...draft, includeClaude: e.target.checked }),
                      }),
                      t('includeClaude'),
                    ),
                    h('label', { className: 'ah-check' },
                      h('input', {
                        type: 'checkbox',
                        checked: draft.subagentMcpServers !== false,
                        onChange: e => setDraft({ ...draft, subagentMcpServers: e.target.checked }),
                      }),
                      t('subagentMcpServers'),
                    ),
                  ),
                  h('label', { className: 'ah-field' }, t('roleHint'),
                    h('input', { className: 'ah-input', value: draft.roleHint || '', onChange: e => setDraft({ ...draft, roleHint: e.target.value }) }),
                  ),
                  h('label', { className: 'ah-field' }, t('envVars'),
                    h('textarea', {
                      className: 'ah-textarea ah-code',
                      placeholder: 'FOO=bar',
                      value: draft.envText || '',
                      onChange: e => setDraft({ ...draft, envText: e.target.value }),
                    }),
                  ),
                  (draft.driver === 'acp' || draft.driver === 'claude-code') && h('label', { className: 'ah-field' }, t('mcpServersJson'),
                    h('textarea', {
                      className: 'ah-textarea ah-code',
                      placeholder: '[{"name":"web-smart","command":"node","args":["/path/server.js"]}]',
                      value: draft.mcpServersText || '',
                      onChange: e => { setDraft({ ...draft, mcpServersText: e.target.value }); setDraftError(null) },
                    }),
                  ),
                  draftError && h('div', { className: 'ah-banner ah-banner-err' }, draftError),
                  h('div', { className: 'ah-actions' },
                    h('button', { type: 'button', className: 'ah-btn ah-btn-primary', disabled: rowBusy, onClick: saveEdit }, t('save')),
                    h('button', { type: 'button', className: 'ah-btn', onClick: () => { setShowAdvanced(false); setDraftError(null) } }, t('cancelAdd')),
                  ),
                ),
              ),
            )
          }),
        ),
      )
    }

    /** Full configuration page rendered inside Plugins → Agent Hub (`plugins.bundle.config`). */
    function BundleConfigPage({ store, t }) {
      const { data: state, loading, globalBusy, busyIds, error } = useHubStore(store)
      const [pickerOpen, setPickerOpen] = useState(false)
      const [expandedId, setExpandedId] = useState(null)
      const [edits, setEdits] = useState({})
      const [delegationSaved, setDelegationSaved] = useState(false)
      // The chat plugin can update instructions while this form is open.
      // Keep local edits across background refreshes and send only changed keys.
      const base = state?.delegation && { ...state.delegation, goalAlias: state.goalAlias === true }
      const delegationDraft = base && { ...base, ...edits }
      const edit = (key, value) => {
        setEdits(previous => {
          const next = { ...previous, [key]: value }
          if (JSON.stringify(value) === JSON.stringify(base[key])) delete next[key]
          return next
        })
        setDelegationSaved(false)
      }

      const addPreset = (presetId) => {
        const beforeIds = new Set((state?.providers || []).map(p => p.id))
        void store.act({ action: 'add-preset', presetId, enabled: true })
          .then((res) => {
            const added = (res?.providers || []).find(p => !beforeIds.has(p.id))
            setPickerOpen(false)
            if (added) setExpandedId(added.id)
          })
          .catch(() => {})
      }

      const toggleAdditionalAgent = (toolName) => {
        if (!delegationDraft) return
        const set = new Set(delegationDraft.additionalAgents || [])
        if (set.has(toolName)) set.delete(toolName)
        else set.add(toolName)
        edit('additionalAgents', [...set])
      }

      return h('div', { className: 'ah-wrap' },
        // Models & subscriptions section
        h('div', { className: 'ah-sec-head' },
          h('div', null,
            h('h4', { className: 'ah-sec-title' }, t('modelsSectionTitle')),
            h('p', { className: 'ah-sec-sub' }, t('modelsSectionSub')),
          ),
          h('div', { className: 'ah-actions' },
            h('button', { type: 'button', className: 'ah-btn', disabled: globalBusy || loading, onClick: () => void store.act({ action: 'refresh-models' }).catch(() => {}) }, t('refresh')),
            h('button', { type: 'button', className: 'ah-btn', disabled: globalBusy || loading, onClick: () => void store.act({ action: 'probe' }).catch(() => {}) }, globalBusy ? t('probing') : t('probeAll')),
            h('button', { type: 'button', className: 'ah-btn ah-btn-primary', disabled: globalBusy || loading, onClick: () => setPickerOpen(v => !v) }, pickerOpen ? t('cancelAdd') : t('addModel')),
          ),
        ),

        error && h('div', { className: 'ah-banner ah-banner-err' }, error),
        state && !state.writable && h('div', { className: 'ah-banner' }, t('readOnlyNotice')),

        pickerOpen && state && h(AddProviderPicker, {
          presets: state.presets, nativeCatalogs:state.nativeCatalogs, store,
          busy: globalBusy,
          t,
          onSelect: addPreset,
          onCancel: () => setPickerOpen(false),
        }),

        state && h(NativeSection,{state,store,busy:globalBusy || Object.keys(busyIds || {}).length > 0,t}),
        state && h(ProviderList, {
          store,
          state,
          globalBusy,
          busyIds,
          t,
          expandedId,
          setExpandedId,
          compact: false,
        }),

        // Delegation section
        state && delegationDraft && h('div', { className: 'ah-card' },
          h('div', { className: 'ah-pad' },
            h('div', null,
              h('h4', { className: 'ah-sec-title' }, t('delegationTitle')),
              h('p', { className: 'ah-sec-sub' }, t('delegationDesc')),
            ),
            h('label', { className: 'ah-check' },
              h('input', {
                type: 'checkbox',
                checked: delegationDraft.enabled !== false,
                disabled: globalBusy,
                onChange: e => edit('enabled', e.target.checked),
              }),
              t('delegationEnable'),
            ),
            h('label', { className: 'ah-check' },
              h('input', {
                type: 'checkbox',
                checked: delegationDraft.shareWithExternalOrchestrators !== false,
                disabled: globalBusy,
                onChange: e => edit('shareWithExternalOrchestrators', e.target.checked),
              }),
              t('delegationExternal'),
            ),
            h('label', { className: 'ah-check' },
              h('input', {
                type: 'checkbox',
                checked: delegationDraft.goalAlias === true,
                disabled: !state.writable || globalBusy,
                onChange: e => edit('goalAlias', e.target.checked),
              }),
              t('goalAlias'),
            ),
            state.activeTools?.length > 0 && h('div', { className: 'ah-row' },
              state.activeTools.map(tool =>
                h('label', { key: tool.toolName, className: 'ah-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: (delegationDraft.additionalAgents || []).includes(tool.toolName),
                    disabled: globalBusy,
                    onChange: () => toggleAdditionalAgent(tool.toolName),
                  }),
                  h('span', { className: 'ah-code' }, tool.toolName),
                  ` (${tool.displayName})`,
                ),
              ),
            ),
            h('label', { className: 'ah-field' }, t('delegationInstructions'),
              h('textarea', {
                className: 'ah-textarea',
                placeholder: t('delegationPlaceholder'),
                value: delegationDraft.instructions || '',
                disabled: globalBusy,
                onChange: e => edit('instructions', e.target.value),
              }),
            ),
            h('div', { className: 'ah-actions' },
              h('button', {
                type: 'button',
                className: 'ah-btn ah-btn-primary',
                disabled: globalBusy || Object.keys(edits).length === 0,
                onClick: () => {
                  const { goalAlias, ...delegation } = edits
                  void store.act({ action: 'update-delegation', delegation, goalAlias })
                    .then(() => { setEdits({}); setDelegationSaved(true) })
                    .catch(() => {})
                },
              }, delegationSaved ? `✔ ${t('saved')}` : t('saveDelegation')),
            ),
          ),
        ),
      )
    }

    /** Native footer block inside Settings → Models (`settings.models.footer`). */
    function ModelsFooterSection({ store, openPluginConfig, hasPluginNavigation, t }) {
      const { data: state, loading, globalBusy, busyIds, error } = useHubStore(store)
      const [pickerOpen, setPickerOpen] = useState(false)
      const [expandedId, setExpandedId] = useState(null)
      const canOpenPlugin = typeof hasPluginNavigation === 'function' ? hasPluginNavigation() : true

      const addPreset = (presetId) => {
        const beforeIds = new Set((state?.providers || []).map(p => p.id))
        void store.act({ action: 'add-preset', presetId, enabled: true })
          .then((res) => {
            const added = (res?.providers || []).find(p => !beforeIds.has(p.id))
            setPickerOpen(false)
            if (added) setExpandedId(added.id)
          })
          .catch(() => {})
      }

      return h('div', { className: 'ah-footer-wrap' },
        h('div', { className: 'ah-sec-head' },
          h('div', null,
            h('h3', { className: 'ah-sec-title' }, t('footerTitle')),
            h('p', { className: 'ah-sec-sub' }, t('footerSub')),
          ),
          h('div', { className: 'ah-actions' },
            h('button', {
              type: 'button',
              className: 'ah-btn ah-btn-primary',
              disabled: globalBusy || loading,
              onClick: () => setPickerOpen(v => !v),
            }, pickerOpen ? t('cancelAdd') : t('addSubscription')),
            canOpenPlugin && h('button', {
              type: 'button',
              className: 'ah-btn',
              onClick: openPluginConfig,
            }, t('openInPlugins')),
          ),
        ),

        error && h('div', { className: 'ah-banner ah-banner-err' }, error),

        pickerOpen && state && h(AddProviderPicker, {
          presets: state.presets, nativeCatalogs:state.nativeCatalogs, store,
          busy: globalBusy,
          t,
          onSelect: addPreset,
          onCancel: () => setPickerOpen(false),
        }),

        state && h(NativeSection,{state,store,busy:globalBusy || Object.keys(busyIds || {}).length > 0,t}),
        state && h(ProviderList, {
          store,
          state,
          globalBusy,
          busyIds,
          t,
          expandedId,
          setExpandedId,
          compact: true,
        }),
      )
    }

    /** First-enable guidance dialog shown via `plugins.bundle.activation`. */
    function ActivationPrompt({ onDismiss, onOpenDetails, t }) {
      useEffect(() => { ensureStyles() }, [])
      return h('div', { className: 'ah-modal-mask', onClick: onDismiss },
        h('div', { className: 'ah-modal', role: 'dialog', 'aria-modal': 'true', onClick: e => e.stopPropagation() },
          h('h3', { className: 'ah-modal-title' }, t('activationTitle')),
          h('p', { className: 'ah-modal-body' }, t('activationBody')),
          h('div', { className: 'ah-modal-foot' },
            h('button', { type: 'button', className: 'ah-btn', onClick: onDismiss }, t('activationLater')),
            h('button', { type: 'button', className: 'ah-btn ah-btn-primary', onClick: onOpenDetails }, t('activationPrimary')),
          ),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'agent-hub: locale')
        const t = ctx.locale.bind(NS)
        const store = createHubStore()
        ctx.effect(() => () => store.stopPolling(), 'agent-hub: polling cleanup')

        const openPluginConfig = () => {
          // Close the Settings modal if currently open, then navigate straight to Plugins → Agent Hub.
          if (typeof document !== 'undefined') {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
          }
          ctx.get('pluginNavigation')?.openBundle(PKG_NAME)
        }

        // 1. Primary home: configuration form inside Plugins → Agent Hub.
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PKG_NAME,
          locale: NS,
          inject: () => ({ store }),
        }, BundleConfigPage))

        // 2. Onboarding dialog when enabling the bundle from the Plugins list.
        ctx.slots.inject('plugins.bundle.activation', () => ctx.slots.register({
          name: 'plugins.bundle.activation',
          key: PKG_NAME,
          locale: NS,
        }, ActivationPrompt))

        // 3. Native bridge at the bottom of Settings → Models.
        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer',
          id: 'agent-hub',
          order: 10,
          label: () => t('footerTitle'),
          locale: NS,
          inject: () => ({
            store,
            openPluginConfig,
            hasPluginNavigation: () => Boolean(ctx.get('pluginNavigation')),
          }),
        }, ModelsFooterSection))
      },
    }
  },
})
