    function TeamworkSidebarIcon({ size = 16, className }) {
      return h(TeamworkShieldIcon, { size, className })
    }

    function TeamworkMainPage({ store, t }) {
      const state = useTeamworkStore(store)
      useEffect(() => {
        const releaseStyles = acquireStyles()
        void store.refreshState()
        return releaseStyles
      }, [])

      return h('div', { className: 'tw-root tw-page' },
        h('div', { className: 'tw-row tw-between', style: { marginBottom: '14px' } },
          h('div', { className: 'tw-row' },
            h(TeamworkShieldIcon, { size: 22 }),
            h('h1', { className: 'tw-title' }, t('title'))),
          h('button', {
            type: 'button',
            className: 'tw-btn',
            onClick: () => void store.refreshState(),
          }, t('controls.refresh'))),
        h('div', { className: 'tw-grid' },
          h('aside', null,
            h(ProjectLauncher, { store, state, t }),
            h('div', { className: 'tw-card' },
              h('h3', { className: 'tw-h3' }, t('section.projects')),
              state.projects.length === 0
                ? h('div', { className: 'tw-muted' }, t('empty.title'))
                : state.projects.map(p => h('button', {
                  key: p.id,
                  type: 'button',
                  className: `tw-list-item${p.id === state.selectedProjectId ? ' tw-list-item-active' : ''}`,
                  onClick: () => void store.selectProject(p.id),
                },
                h('div', { className: 'tw-row tw-between' },
                  h('strong', null, p.name),
                  h('span', { className: statusBadgeClass(p.status) }, p.status)),
                h('div', { className: 'tw-muted' }, `${p.integrityMode} · ${p.executionPath}`))))),
          h('main', null,
            h(ProjectInspector, {
              store,
              state,
              project: state.selectedProject,
              artifacts: state.artifacts,
              compact: false,
              t,
            }))))
    }

    function TeamworkTabTitle({ store, t }) {
      const state = useTeamworkStore(store)
      const proj = state.selectedProject
      return h(Fragment, null,
        h(TeamworkShieldIcon, { size: 15 }),
        h('span', { style: { marginLeft: '6px' } }, t('title')),
        proj ? h('span', { className: 'tw-badge', style: { marginLeft: '6px' } }, proj.status) : null)
    }

    function TeamworkRightTab({ store, onOpenFullPage, t }) {
      const state = useTeamworkStore(store)
      useEffect(() => {
        const releaseStyles = acquireStyles()
        void store.refreshState()
        return releaseStyles
      }, [])

      return h('div', { className: 'tw-root tw-tab' },
        h(ProjectInspector, {
          store,
          state,
          project: state.selectedProject,
          artifacts: state.artifacts,
          compact: true,
          onOpenFullPage,
          t,
        }))
    }

    function TeamworkPopover({ store, openFullPage, t }) {
      const state = useTeamworkStore(store)
      if (!state.popoverOpen) return null
      return h('div', {
        className: 'tw-root tw-card',
        style: { position: 'fixed', top: '56px', right: '20px', width: '360px', zIndex: 9998 },
      },
      h('div', { className: 'tw-row tw-between', style: { marginBottom: '8px' } },
        h('strong', null, t('title')),
        h('button', {
          type: 'button',
          className: 'tw-btn',
          onClick: () => store.setState(prev => ({ ...prev, popoverOpen: false })),
        }, t('controls.close'))),
      h(ProjectInspector, {
        store,
        state,
        project: state.selectedProject,
        artifacts: state.artifacts,
        compact: true,
        onOpenFullPage: () => {
          store.setState(prev => ({ ...prev, popoverOpen: false }))
          openFullPage?.()
        },
        t,
      }))
    }

    function TeamworkToast({ store, t }) {
      const state = useTeamworkStore(store)
      useEffect(() => acquireStyles(), [])
      if (!state.toast) return null
      return h('div', { className: 'tw-root tw-toast-wrap', role: state.toast.kind === 'error' ? 'alert' : 'status' },
        h('div', { className: 'tw-toast' },
          h('span', null, state.toast.message),
          h('button', {
            type: 'button',
            className: 'tw-btn',
            onClick: () => store.dismissToast(),
          }, t('controls.close'))))
    }

    function TeamworkSettingsPage({ store, t, view }) {
      const state = useTeamworkStore(store)
      const [draft, setDraft] = useState(state.settings)
      const [saving, setSaving] = useState(false)

      useEffect(() => {
        setDraft(state.settings)
      }, [state.settings])

      useEffect(() => acquireStyles(), [])

      if (view === 'summary') {
        return h('span', null, t('settings.subtitle'))
      }

      const onSubmit = async (e) => {
        e.preventDefault()
        setSaving(true)
        try {
          await store.updateSettings({
            defaultIntegrityMode: draft.defaultIntegrityMode,
            defaultExecutionPath: draft.defaultExecutionPath,
            defaultProjectsRoot: draft.defaultProjectsRoot,
            maxRepairIterations: Number.parseInt(String(draft.maxRepairIterations), 10) || 3,
            crossModelGates: Boolean(draft.crossModelGates),
            useWorktreeIsolation: Boolean(draft.useWorktreeIsolation),
            autoCleanupWorktrees: Boolean(draft.autoCleanupWorktrees),
          })
        } finally {
          setSaving(false)
        }
      }

      return h('form', { className: 'tw-root tw-settings', onSubmit },
        h('div', null,
          h('h3', { className: 'tw-h3' }, t('settings.title')),
          h('p', { className: 'tw-muted', style: { margin: 0 } }, t('settings.subtitle'))),
        h('section', { className: 'tw-card' },
          h('label', { className: 'tw-field' },
            h('span', { className: 'tw-field-label' }, t('settings.defaultIntegrityMode')),
            h('select', {
              className: 'tw-select',
              value: draft.defaultIntegrityMode,
              onChange: e => setDraft({ ...draft, defaultIntegrityMode: e.target.value }),
            },
            h('option', { value: 'development' }, 'development'),
            h('option', { value: 'demo' }, 'demo'),
            h('option', { value: 'benchmark' }, 'benchmark'))),
          h('label', { className: 'tw-field' },
            h('span', { className: 'tw-field-label' }, t('settings.defaultExecutionPath')),
            h('select', {
              className: 'tw-select',
              value: draft.defaultExecutionPath,
              onChange: e => setDraft({ ...draft, defaultExecutionPath: e.target.value }),
            },
            h('option', { value: 'general' }, 'general'),
            h('option', { value: 'iterative' }, 'iterative'),
            h('option', { value: 'document-review' }, 'document-review'),
            h('option', { value: 'math-proof' }, 'math-proof'),
            h('option', { value: 'math-proof-large' }, 'math-proof-large'))),
          h('label', { className: 'tw-field' },
            h('span', { className: 'tw-field-label' }, t('settings.defaultProjectsRoot')),
            h('input', {
              className: 'tw-input',
              placeholder: '~/teamwork_projects',
              value: draft.defaultProjectsRoot || '',
              onChange: e => setDraft({ ...draft, defaultProjectsRoot: e.target.value }),
            })),
          h('label', { className: 'tw-field' },
            h('span', { className: 'tw-field-label' }, t('settings.maxRepairIterations')),
            h('input', {
              type: 'number',
              min: 0,
              max: 10,
              className: 'tw-input',
              value: draft.maxRepairIterations ?? 3,
              onChange: e => setDraft({ ...draft, maxRepairIterations: e.target.value }),
            })),
          h('label', { className: 'tw-row', style: { marginBottom: '8px' } },
            h('input', {
              type: 'checkbox',
              checked: draft.crossModelGates !== false,
              onChange: e => setDraft({ ...draft, crossModelGates: e.target.checked }),
            }),
            h('span', null, t('settings.crossModelGates'))),
          h('label', { className: 'tw-row', style: { marginBottom: '8px' } },
            h('input', {
              type: 'checkbox',
              checked: draft.useWorktreeIsolation !== false,
              onChange: e => setDraft({ ...draft, useWorktreeIsolation: e.target.checked }),
            }),
            h('span', null, t('settings.useWorktreeIsolation'))),
          h('label', { className: 'tw-row' },
            h('input', {
              type: 'checkbox',
              checked: draft.autoCleanupWorktrees !== false,
              onChange: e => setDraft({ ...draft, autoCleanupWorktrees: e.target.checked }),
            }),
            h('span', null, t('settings.autoCleanupWorktrees')))),
        h('div', null,
          h('button', { type: 'submit', className: 'tw-btn tw-btn-primary', disabled: saving }, t('settings.save'))))
    }
