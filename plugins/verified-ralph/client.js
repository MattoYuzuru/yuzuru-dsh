window.__ModuleLoader__.load({
  id: '@local/dsh-verified-ralph',
  factory(require) {
    const { createElement: h } = require('react');
    const {
      SettingsForm,
      SettingsFormModel,
      SettingsValueField,
      Switch,
      settingsNumberField,
      settingsTextField,
    } = require('@deepseek-ai/dsh-client-ui-primitives');

    const namespace = 'verified-ralph';
    const VALID_EFFORTS = new Set([
      'auto',
      'off',
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
    ]);

    const numericFields = [
      'maxRounds',
      'maxDelegatedTokens',
      'maxWallTimeMs',
      'workerOutputTokens',
      'reviewerOutputTokens',
      'checkOutputBytes',
      'reviewExcerptBytes',
    ];

    const routeFields = [
      'workerProvider',
      'workerModel',
      'workerReasoningEffort',
      'reviewerProvider',
      'reviewerModel',
      'reviewerReasoningEffort',
    ];

    const booleanFields = [
      'allowDirtyBaseline',
      'allowAutoWorkspace',
      'allowBinary',
      'requireAcceptanceChecks',
      'rollbackOnFailure',
    ];

    const allFields = [...numericFields, ...routeFields, ...booleanFields];

    function settingsEffortField(field) {
      return {
        field,
        format: value => (typeof value === 'string' && value.trim() ? value : 'auto'),
        parse(text) {
          const normalized = String(text ?? '').trim().toLowerCase();
          if (normalized === '') return { kind: 'clear' };
          return VALID_EFFORTS.has(normalized) ? { kind: 'set', value: normalized } : undefined;
        },
      };
    }

    function settingsBooleanField(field) {
      return {
        field,
        format: value => (value === true ? 'true' : 'false'),
        parse(text) {
          const normalized = String(text ?? '').trim().toLowerCase();
          if (normalized === '') return { kind: 'clear' };
          if (normalized === 'true') return { kind: 'set', value: true };
          if (normalized === 'false') return { kind: 'set', value: false };
          return undefined;
        },
      };
    }

    const en = {
      sectionBudgets: 'Execution & Budgets',
      sectionRoutes: 'Model & Reasoning Overrides',
      sectionPolicies: 'Workspace & Safety Policies',
      maxRounds: 'Maximum rounds',
      maxRoundsHint: 'Each round runs a fresh implementer, acceptance checks with failure logs, and an independent reviewer. Range 1–12.',
      maxDelegatedTokens: 'Delegated token budget',
      maxDelegatedTokensHint: 'Total across implementers and reviewers. Checked after each subagent finishes. Range 1,000–10,000,000.',
      maxWallTimeMs: 'Time limit (ms)',
      maxWallTimeMsHint: 'Elapsed time for the whole run. Range 1,000–3,600,000 milliseconds.',
      workerOutputTokens: 'Implementer output tokens (0 = auto)',
      workerOutputTokensHint: '0 scales automatically with reasoning effort and real model limits (defaultMaxTokens). Range 0–131,072.',
      reviewerOutputTokens: 'Reviewer output tokens (0 = auto)',
      reviewerOutputTokensHint: '0 scales automatically with reasoning effort and real model limits (defaultMaxTokens). Range 0–131,072.',
      checkOutputBytes: 'Check log tail bytes',
      checkOutputBytesHint: 'Bytes of stdout/stderr from failed checks forwarded to the next fresh worker and reviewer. Range 1,024–131,072.',
      reviewExcerptBytes: 'Inline review excerpt bytes',
      reviewExcerptBytesHint: 'Inline diff budget before switching to manifest + on-demand read/grep. Full SHA-256 covers all files. Range 16,384–2,097,152.',
      workerProvider: 'Implementer provider override',
      workerProviderHint: 'Optional registered native API provider ID (e.g. deepseek, zai-54). Leave blank to inherit the parent session.',
      workerModel: 'Implementer model override',
      workerModelHint: 'Optional model ID on the implementer provider. Must be paired with Implementer provider override.',
      workerReasoningEffort: 'Implementer reasoning effort',
      workerReasoningEffortHint: 'auto inherits active parent effort; or specify off, none, minimal, low, medium, high, xhigh, max, ultra.',
      reviewerProvider: 'Reviewer provider override',
      reviewerProviderHint: 'Optional registered native API provider ID for independent review. Leave blank to inherit the parent session.',
      reviewerModel: 'Reviewer model override',
      reviewerModelHint: 'Optional model ID on the reviewer provider. Must be paired with Reviewer provider override.',
      reviewerReasoningEffort: 'Reviewer reasoning effort',
      reviewerReasoningEffortHint: 'auto inherits active parent effort; or specify off, none, minimal, low, medium, high, xhigh, max, ultra.',
      allowDirtyBaseline: 'Allow dirty Git baseline',
      allowDirtyBaselineHint: 'Start on uncommitted WIP worktrees using isolated baseline-tree delta diffing (reviewer sees only worker changes).',
      allowAutoWorkspace: 'Allow automatic workspace detection',
      allowAutoWorkspaceHint: 'Auto-detect project checks (npm/pnpm/yarn/bun, pytest, cargo, go, gradle, maven, swift, make) and allow per-call checks.',
      allowBinary: 'Allow binary & submodule diffs',
      allowBinaryHint: 'Include newly added or modified binary files in snapshots (hashed by SHA-256 with size markers instead of rejecting).',
      requireAcceptanceChecks: 'Require real acceptance checks',
      requireAcceptanceChecksHint: 'Refuse whitespace-only completion when no test/lint checks are configured or auto-detected unless caller explicitly opts in.',
      rollbackOnFailure: 'Rollback worktree delta on failure',
      rollbackOnFailureHint: 'Restore only worker changes back to baseline if the run fails or times out (skipped on workspace-changed or HEAD moves).',
      inheritPlaceholder: 'Inherit parent session',
      overridden: 'Overridden',
      reset: 'Reset to default',
      invalid: 'Enter a whole number in the allowed range.',
      invalidEffort: 'Use auto, off, none, minimal, low, medium, high, xhigh, max, or ultra.',
      pairRequired: 'Provide both Provider and Model together, or leave both empty.',
      unavailable: 'Enable Verified Ralph to edit its settings.',
      readOnly: 'This profile stores settings read-only.',
      saveFailed: 'The profile did not accept these values. Your edits are still here.',
      save: 'Save',
      saving: 'Saving…',
    };

    const ru = {
      sectionBudgets: 'Выполнение и бюджеты',
      sectionRoutes: 'Модели и уровень рассуждений',
      sectionPolicies: 'Политики worktree и безопасности',
      maxRounds: 'Максимум раундов',
      maxRoundsHint: 'В каждом раунде работают свежий исполнитель, проверки с логами ошибок и независимый ревьюер. От 1 до 12.',
      maxDelegatedTokens: 'Бюджет токенов подагентов',
      maxDelegatedTokensHint: 'Общий расход исполнителей и ревьюеров. Проверяется после завершения каждого подагента. От 1 000 до 10 000 000.',
      maxWallTimeMs: 'Лимит времени (мс)',
      maxWallTimeMsHint: 'Время на весь запуск. От 1 000 до 3 600 000 миллисекунд.',
      workerOutputTokens: 'Выходные токены исполнителя (0 = авто)',
      workerOutputTokensHint: '0 автоматически масштабирует лимит под reasoning effort и реальный лимит модели (defaultMaxTokens). От 0 до 131 072.',
      reviewerOutputTokens: 'Выходные токены ревьюера (0 = авто)',
      reviewerOutputTokensHint: '0 автоматически масштабирует лимит под reasoning effort и реальный лимит модели (defaultMaxTokens). От 0 до 131 072.',
      checkOutputBytes: 'Размер хвоста логов проверок (байт)',
      checkOutputBytesHint: 'Сколько байт stdout/stderr упавших тестов передаётся следующему воркеру и ревьюеру. От 1 024 до 131 072.',
      reviewExcerptBytes: 'Размер инлайн-диффа для ревью (байт)',
      reviewExcerptBytesHint: 'Свыше этого порога ревьюер получает полный манифест файлов и дочитывает их через read/grep. SHA-256 покрывает всё. От 16 384 до 2 097 152.',
      workerProvider: 'Провайдер исполнителя',
      workerProviderHint: 'Опциональный ID нативного API-провайдера (например deepseek, zai-54). Пусто — наследовать родительскую сессию.',
      workerModel: 'Модель исполнителя',
      workerModelHint: 'Опциональный ID модели для исполнителя. Задаётся парой с провайдером исполнителя.',
      workerReasoningEffort: 'Reasoning effort исполнителя',
      workerReasoningEffortHint: 'auto наследует активный effort родителя; либо off, none, minimal, low, medium, high, xhigh, max, ultra.',
      reviewerProvider: 'Провайдер ревьюера',
      reviewerProviderHint: 'Опциональный ID нативного API-провайдера для независимого ревью. Пусто — наследовать родительскую сессию.',
      reviewerModel: 'Модель ревьюера',
      reviewerModelHint: 'Опциональный ID модели для ревьюера. Задаётся парой с провайдером ревьюера.',
      reviewerReasoningEffort: 'Reasoning effort ревьюера',
      reviewerReasoningEffortHint: 'auto наследует активный effort родителя; либо off, none, minimal, low, medium, high, xhigh, max, ultra.',
      allowDirtyBaseline: 'Разрешить грязный Git baseline',
      allowDirtyBaselineHint: 'Запуск поверх незакоммиченного WIP с изолированным дельта-диффом от baseline-дерева (ревьюер видит только правки воркера).',
      allowAutoWorkspace: 'Авто-детект проверок worktree',
      allowAutoWorkspaceHint: 'Автоматически искать тесты (npm/pnpm/yarn/bun, pytest, cargo, go, gradle, maven, swift, make) и принимать checks в вызове.',
      allowBinary: 'Разрешить бинарные файлы и сабмодули',
      allowBinaryHint: 'Включать новые/изменённые бинарные файлы в снапшот (SHA-256 + маркер размера вместо отказа).',
      requireAcceptanceChecks: 'Требовать реальные проверки',
      requireAcceptanceChecksHint: 'Блокировать завершение по одному Git whitespace, если не найдены тесты/линтеры (если вызывающий явно не разрешил).',
      rollbackOnFailure: 'Откатывать правки воркера при сбое',
      rollbackOnFailureHint: 'Возвращать дельту воркера к baseline при ошибке/таймауте (пропускается при workspace-changed или смене HEAD).',
      inheritPlaceholder: 'Наследовать родительскую сессию',
      overridden: 'Переопределено',
      reset: 'Сбросить к умолчанию',
      invalid: 'Введи целое число в допустимом диапазоне.',
      invalidEffort: 'Укажи auto, off, none, minimal, low, medium, high, xhigh, max или ultra.',
      pairRequired: 'Укажи провайдер и модель вместе либо оставь оба поля пустыми.',
      unavailable: 'Включи Verified Ralph, чтобы изменить настройки.',
      readOnly: 'Настройки этого профиля доступны только для чтения.',
      saveFailed: 'Профиль отклонил значения. Введённые правки сохранились в форме.',
      save: 'Сохранить',
      saving: 'Сохранение…',
    };

    const sectionTitleStyle = {
      margin: '14px 0 6px',
      fontSize: '12px',
      fontWeight: 600,
      opacity: 0.72,
      textTransform: 'uppercase',
      letterSpacing: '0.04em',
    };

    const toggleRowStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: '4px',
      padding: '8px 0',
      borderBottom: '1px solid var(--border-subtle, rgba(128,128,128,0.16))',
    };

    const toggleHeaderStyle = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '12px',
    };

    const toggleControlsStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
    };

    const hintStyle = {
      margin: 0,
      fontSize: '12px',
      opacity: 0.72,
      lineHeight: 1.4,
    };

    function ToggleField({ id, label, hint, checked, overridden, disabled, overriddenLabel, resetLabel, onToggle, onReset }) {
      return h('div', { style: toggleRowStyle },
        h('div', { style: toggleHeaderStyle },
          h('label', { htmlFor: id, style: { fontWeight: 500, fontSize: '13px' } }, label),
          h('div', { style: toggleControlsStyle },
            overridden ? h('span', { style: { fontSize: '11px', opacity: 0.72 } }, overriddenLabel) : null,
            overridden
              ? h('button', {
                type: 'button',
                disabled,
                onClick: onReset,
                style: {
                  background: 'transparent',
                  border: 'none',
                  padding: '0 4px',
                  fontSize: '11px',
                  cursor: disabled ? 'default' : 'pointer',
                  textDecoration: 'underline',
                  color: 'inherit',
                  opacity: disabled ? 0.45 : 0.8,
                },
              }, resetLabel)
              : null,
            h(Switch, { checked, disabled, label, onChange: onToggle }),
          ),
        ),
        hint ? h('p', { style: hintStyle }, hint) : null,
      );
    }

    function RalphSettings({ t, useRalphForm, save, discard, edit, resetField }) {
      const state = useRalphForm(snapshot => snapshot);
      const disabled = !state.writable || state.saving;
      const labels = Object.fromEntries(
        ['unavailable', 'readOnly', 'saveFailed', 'save', 'saving'].map(key => [key, t(key)]),
      );

      const handleSave = () => {
        if (!state.invalid) save();
      };

      const renderRouteField = (key) => {
        const isEffort = key === 'workerReasoningEffort' || key === 'reviewerReasoningEffort';
        const isWorkerPair = (key === 'workerProvider' || key === 'workerModel') && state.workerPairInvalid;
        const isReviewerPair = (key === 'reviewerProvider' || key === 'reviewerModel') && state.reviewerPairInvalid;
        const fieldState = state.fields[key];
        const pairMissing = (isWorkerPair || isReviewerPair) && !fieldState.text.trim();
        return h(SettingsValueField, {
          key,
          id: `verified-ralph-${key}`,
          label: t(key),
          hint: t(`${key}Hint`),
          numeric: false,
          placeholder: isEffort ? 'auto' : t('inheritPlaceholder'),
          disabled,
          overriddenLabel: t('overridden'),
          resetLabel: t('reset'),
          invalidLabel: isEffort ? t('invalidEffort') : t('pairRequired'),
          ...fieldState,
          invalid: fieldState.invalid || pairMissing,
          onEdit: value => edit(key, value),
          onReset: () => resetField(key),
        });
      };

      return h(SettingsForm, { labels, state, onSave: handleSave, onDiscard: discard },
        h('div', { style: sectionTitleStyle }, t('sectionBudgets')),
        numericFields.map(key => h(SettingsValueField, {
          key,
          id: `verified-ralph-${key}`,
          label: t(key),
          hint: t(`${key}Hint`),
          numeric: true,
          disabled,
          overriddenLabel: t('overridden'),
          resetLabel: t('reset'),
          invalidLabel: t('invalid'),
          ...state.fields[key],
          onEdit: value => edit(key, value),
          onReset: () => resetField(key),
        })),
        h('div', { style: sectionTitleStyle }, t('sectionRoutes')),
        routeFields.map(renderRouteField),
        h('div', { style: sectionTitleStyle }, t('sectionPolicies')),
        booleanFields.map((key) => {
          const fieldState = state.fields[key];
          const checked = fieldState.text === 'true';
          return h(ToggleField, {
            key,
            id: `verified-ralph-${key}`,
            label: t(key),
            hint: t(`${key}Hint`),
            checked,
            overridden: fieldState.overridden,
            disabled,
            overriddenLabel: t('overridden'),
            resetLabel: t('reset'),
            onToggle: next => edit(key, next ? 'true' : 'false'),
            onReset: () => resetField(key),
          });
        }),
      );
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        const specs = [
          ...numericFields.map(key => settingsNumberField(key)),
          settingsTextField('workerProvider'),
          settingsTextField('workerModel'),
          settingsEffortField('workerReasoningEffort'),
          settingsTextField('reviewerProvider'),
          settingsTextField('reviewerModel'),
          settingsEffortField('reviewerReasoningEffort'),
          ...booleanFields.map(key => settingsBooleanField(key)),
        ];

        const form = new SettingsFormModel(ctx.configForms.get(namespace), specs);
        const store = form.bind(() => {
          const fields = Object.fromEntries(allFields.map(key => [key, form.field(key)]));
          const workerPairInvalid = Boolean(fields.workerProvider.text.trim()) !== Boolean(fields.workerModel.text.trim());
          const reviewerPairInvalid = Boolean(fields.reviewerProvider.text.trim()) !== Boolean(fields.reviewerModel.text.trim());
          const shell = form.shell();
          return {
            ...shell,
            invalid: shell.invalid || workerPairInvalid || reviewerPairInvalid,
            workerPairInvalid,
            reviewerPairInvalid,
            fields,
          };
        });

        ctx.effect(() => () => form.dispose(), 'verified-ralph: form subscription');
        ctx.effect(() => ctx.locale.register(namespace, { en, ru }), 'verified-ralph: settings locale');
        ctx.effect(() => ctx.configForms.whileServed([namespace], () => ctx.slots.inject('plugins.bundle.config',
          () => ctx.slots.register({
            name: 'plugins.bundle.config', key: '@local/dsh-verified-ralph', locale: namespace,
            inject: () => ({ hooks: { ralphForm: store }, ...form.actions() }),
          }, RalphSettings))), 'verified-ralph: bundle settings');
      },
    };
  },
});
