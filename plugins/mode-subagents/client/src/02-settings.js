    const { createElement: h } = require('react');
    const {
      SettingsForm,
      SettingsFormModel,
      SettingsValueField,
      settingsTextField,
    } = require('@deepseek-ai/dsh-client-ui-primitives');

    const NS = 'mode-subagents';
    const SETTINGS_ORDER = 46;
    const VALID_WORKSPACES = new Set(['inherit', 'branch', 'share']);

    function settingsWorkspaceField(field) {
      return {
        field,
        format: value => (typeof value === 'string' && value.trim() ? value : 'inherit'),
        parse(text) {
          const normalized = String(text ?? '').trim().toLowerCase();
          if (normalized === '') return { kind: 'clear' };
          return VALID_WORKSPACES.has(normalized) ? { kind: 'set', value: normalized } : undefined;
        },
      };
    }

    function SubagentsSettings({ t, useSubagentsForm, save, discard, edit, resetField }) {
      const state = useSubagentsForm(snapshot => snapshot);
      const disabled = !state.writable || state.saving;
      const labels = Object.fromEntries(
        ['unavailable', 'readOnly', 'saveFailed', 'save', 'saving'].map(key => [key, t(key)]),
      );

      const handleSave = () => {
        if (!state.invalid) save();
      };

      return h(SettingsForm, { labels, state, onSave: handleSave, onDiscard: discard },
        h('p', { style: { margin: '0 0 12px', fontSize: '12px', opacity: 0.78 } }, t('description')),
        h(SettingsValueField, {
          id: 'mode-subagents-defaultModel',
          label: t('defaultModel'),
          hint: t('defaultModelHint'),
          numeric: false,
          placeholder: 'inherit',
          disabled,
          overriddenLabel: t('overridden'),
          resetLabel: t('reset'),
          invalidLabel: '',
          ...state.fields.defaultModel,
          onEdit: value => edit('defaultModel', value),
          onReset: () => resetField('defaultModel'),
        }),
        h(SettingsValueField, {
          id: 'mode-subagents-defaultWorkspace',
          label: t('defaultWorkspace'),
          hint: t('defaultWorkspaceHint'),
          numeric: false,
          placeholder: 'inherit',
          disabled,
          overriddenLabel: t('overridden'),
          resetLabel: t('reset'),
          invalidLabel: t('invalidWorkspace'),
          ...state.fields.defaultWorkspace,
          onEdit: value => edit('defaultWorkspace', value),
          onReset: () => resetField('defaultWorkspace'),
        }),
      );
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        const t = ctx.locale.bind(NS);
        const specs = [
          settingsTextField('defaultModel'),
          settingsWorkspaceField('defaultWorkspace'),
        ];
        const form = new SettingsFormModel(ctx.configForms.get(NS), specs);
        const store = form.bind(() => ({
          ...form.shell(),
          fields: {
            defaultModel: form.field('defaultModel'),
            defaultWorkspace: form.field('defaultWorkspace'),
          },
        }));

        ctx.effect(() => () => form.dispose(), 'mode-subagents: form subscription');
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'mode-subagents: settings locale');
        ctx.effect(() => ctx.configForms.whileServed([NS], () => ctx.slots.inject('settings.section',
          () => ctx.slots.register({
            name: 'settings.section',
            id: NS,
            order: SETTINGS_ORDER,
            label: () => t('sectionTitle'),
            locale: NS,
            inject: () => ({ hooks: { subagentsForm: store }, ...form.actions() }),
          }, SubagentsSettings))), 'mode-subagents: settings section');
      },
    };
