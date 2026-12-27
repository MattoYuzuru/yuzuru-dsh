    const {
      SettingsForm,
      SettingsFormModel,
      SettingsValueField,
      Switch,
      settingsNumberField,
      settingsTextField,
    } = require('@deepseek-ai/dsh-client-ui-primitives');

    const SETTINGS_ORDER = 47;
    const VALID_EFFORTS = new Set(['auto', 'off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

    const numericFields = [
      'maxRounds',
      'maxDelegatedTokens',
      'maxWallTimeMs',
      'workerOutputTokens',
      'challengerOutputTokens',
      'checkOutputBytes',
      'reviewExcerptBytes',
    ];

    const routeFields = [
      'workerProvider',
      'workerModel',
      'workerReasoningEffort',
      'challengerProvider',
      'challengerModel',
      'challengerReasoningEffort',
    ];

    const booleanFields = [
      'allowDirtyBaseline',
      'allowAutoWorkspace',
      'allowBinary',
      'requireAcceptanceChecks',
      'rollbackOnFailure',
      'crossFamilyChallenger',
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

    function ToggleField({ id, label, hint, checked, overridden, disabled, overriddenLabel, resetLabel, onToggle, onReset }) {
      return h('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '4px',
          padding: '8px 0',
          borderBottom: '1px solid var(--border-subtle, rgba(128,128,128,0.16))',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' } },
          h('label', { htmlFor: id, style: { fontWeight: 500, fontSize: '13px' } }, label),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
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
        hint ? h('p', { style: { margin: 0, fontSize: '12px', opacity: 0.72, lineHeight: 1.4 } }, hint) : null,
      );
    }

    function BoostSettings({ t, useBoostForm, save, discard, edit, resetField }) {
      const state = useBoostForm(snapshot => snapshot);
      const disabled = !state.writable || state.saving;
      const labels = Object.fromEntries(
        ['unavailable', 'readOnly', 'saveFailed', 'save', 'saving'].map(key => [key, t(key)]),
      );

      const handleSave = () => {
        if (!state.invalid) save();
      };

      const renderRouteField = (key) => {
        const isEffort = key === 'workerReasoningEffort' || key === 'challengerReasoningEffort';
        const isWorkerPair = (key === 'workerProvider' || key === 'workerModel') && state.workerPairInvalid;
        const isChallengerPair = (key === 'challengerProvider' || key === 'challengerModel') && state.challengerPairInvalid;
        const fieldState = state.fields[key];
        const pairMissing = (isWorkerPair || isChallengerPair) && !fieldState.text.trim();
        return h(SettingsValueField, {
          key,
          id: `boost-${key}`,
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

      const sectionTitleStyle = {
        margin: '14px 0 6px',
        fontSize: '12px',
        fontWeight: 600,
        opacity: 0.72,
        textTransform: 'uppercase',
        letterSpacing: '0.04em',
      };

      return h(SettingsForm, { labels, state, onSave: handleSave, onDiscard: discard },
        h('p', { style: { margin: '0 0 10px', fontSize: '12px', opacity: 0.78 } }, t('description')),
        h('div', { style: sectionTitleStyle }, t('sectionBudgets')),
        numericFields.map(key => h(SettingsValueField, {
          key,
          id: `boost-${key}`,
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
          return h(ToggleField, {
            key,
            id: `boost-${key}`,
            label: t(key),
            hint: t(`${key}Hint`),
            checked: fieldState.text === 'true',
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
        const t = ctx.locale.bind(NS);
        const store = createBoostClientStore(ctx);
        ctx.effect(() => () => store.dispose(), 'boost: client store');

        const specs = [
          ...numericFields.map(key => settingsNumberField(key)),
          settingsTextField('workerProvider'),
          settingsTextField('workerModel'),
          settingsEffortField('workerReasoningEffort'),
          settingsTextField('challengerProvider'),
          settingsTextField('challengerModel'),
          settingsEffortField('challengerReasoningEffort'),
          ...booleanFields.map(key => settingsBooleanField(key)),
        ];

        const form = new SettingsFormModel(ctx.configForms.get(NS), specs);
        const formStore = form.bind(() => {
          const fields = Object.fromEntries(allFields.map(key => [key, form.field(key)]));
          const workerPairInvalid = Boolean(fields.workerProvider.text.trim()) !== Boolean(fields.workerModel.text.trim());
          const challengerPairInvalid = Boolean(fields.challengerProvider.text.trim()) !== Boolean(fields.challengerModel.text.trim());
          const shell = form.shell();
          return {
            ...shell,
            invalid: shell.invalid || workerPairInvalid || challengerPairInvalid,
            workerPairInvalid,
            challengerPairInvalid,
            fields,
          };
        });

        ctx.effect(() => () => form.dispose(), 'boost: form subscription');
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'boost: settings locale');

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'boost-popover',
          order: OVERLAY_POPOVER_ORDER,
          locale: NS,
          inject: () => ({ store }),
        }, BoostPopover));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'boost-toast',
          order: OVERLAY_TOAST_ORDER,
          locale: NS,
          inject: () => ({ store }),
        }, BoostToast));

        ctx.effect(() => ctx.configForms.whileServed([NS], () => ctx.slots.inject('settings.section',
          () => ctx.slots.register({
            name: 'settings.section',
            id: NS,
            order: SETTINGS_ORDER,
            label: () => t('sectionTitle'),
            locale: NS,
            inject: () => ({ hooks: { boostForm: formStore }, ...form.actions() }),
          }, BoostSettings))), 'boost: settings section');
      },
    };
