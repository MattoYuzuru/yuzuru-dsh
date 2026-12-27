    function WorkflowsSidebarIcon({ size = 16, className }) {
      return h(WorkflowIcon, { size, className })
    }

    function WorkflowsMainPage({ store, t }) {
      const state = useWorkflowsStore(store)
      useEffect(() => {
        const release = acquireStyles()
        void store.loadState()
        return release
      }, [])

      return h('div', { className: 'dw-root dw-page' },
        h('div', { className: 'dw-page-inner' },
          h('header', { className: 'dw-page-head' },
            h('h1', { className: 'dw-page-title' },
              h(WorkflowIcon, { size: 22 }),
              t('title'))),
          h(WorkflowsSurface, { store, state, compact: false, t })))
    }

    function WorkflowsTabTitle({ store, t }) {
      const state = useWorkflowsStore(store)
      const activeCount = (state.runs || []).filter(r => r.status === 'running').length
      return h(Fragment, null,
        h(WorkflowIcon, { size: 15 }),
        h('span', { style: { marginLeft: '6px' } }, t('panel.label')),
        activeCount > 0
          ? h('span', { style: { marginLeft: '5px', fontSize: '11px' } }, `(${activeCount})`)
          : null)
    }

    function WorkflowsRightTab({ store, sessionId, onOpenFullPage, t }) {
      const state = useWorkflowsStore(store)
      useEffect(() => {
        const release = acquireStyles()
        void store.loadState(sessionId)
        return release
      }, [sessionId])

      return h('div', { className: 'dw-root dw-tab' },
        h('div', { className: 'dw-tab-scroll' },
          h(WorkflowsSurface, { store, state, sessionId, compact: true, onOpenFullPage, t })))
    }

    function SessionHeaderTrigger({ store, sessionId, t }) {
      const state = useWorkflowsStore(store)
      const btnRef = useRef(null)
      useEffect(() => acquireStyles(), [])

      const active = (state.runs || []).filter(r => r.status === 'running').length
      const label = active > 0 ? t('header.aria', { active }) : t('header.emptyAria')

      return h('button', {
        ref: btnRef,
        type: 'button',
        className: 'dw-header-trigger',
        title: label,
        'aria-label': label,
        'aria-expanded': state.popover.open,
        onClick: () => store.togglePopover(btnRef.current, sessionId),
      },
      h(WorkflowIcon, { size: 15 }),
      active > 0 ? h('span', null, String(active)) : null)
    }

    function QuickWorkflowsPopover({ store, openInRightbar, openFullPage, t }) {
      const state = useWorkflowsStore(store)
      useEffect(() => {
        if (!state.popover.open) return
        const release = acquireStyles()
        const onKey = (ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault()
            ev.stopPropagation()
            store.closePopover()
          }
        }
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('keydown', onKey, true)
          release()
        }
      }, [state.popover.open])

      if (!state.popover.open) return null
      const rect = state.popover.rect
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
      const cardW = Math.min(380, vw - 24)
      const left = rect ? Math.max(12, Math.min(rect.right - cardW, vw - cardW - 12)) : Math.max(12, vw - cardW - 20)
      const top = rect ? Math.max(12, rect.bottom + 8) : 56

      const recent = (state.runs || []).slice(0, 5)
      return h(Fragment, null,
        h('div', { className: 'dw-backdrop', 'data-window-drag-exclude': '', onClick: () => store.closePopover() }),
        h('div', {
          className: 'dw-root dw-popover',
          'data-window-drag-exclude': '',
          role: 'dialog',
          'aria-label': t('title'),
          style: { left: `${left}px`, top: `${top}px` },
        },
        h('div', { className: 'dw-row dw-between' },
          h('div', { className: 'dw-row' },
            h(WorkflowIcon, { size: 15 }),
            h('strong', null, t('title'))),
          h('div', { className: 'dw-row', style: { gap: '2px' } },
            openInRightbar
              ? h('button', {
                type: 'button',
                className: 'dw-btn dw-btn-ghost dw-btn-icon',
                title: t('pinRight'),
                'aria-label': t('pinRight'),
                onClick: () => {
                  const sid = state.popover.sessionId
                  store.closePopover()
                  openInRightbar(sid)
                },
              }, h(SmallIcon, { kind: 'dock', size: 14 }))
              : null,
            openFullPage
              ? h('button', {
                type: 'button',
                className: 'dw-btn dw-btn-ghost dw-btn-icon',
                title: t('openFullPage'),
                'aria-label': t('openFullPage'),
                onClick: () => {
                  store.closePopover()
                  openFullPage()
                },
              }, h(SmallIcon, { kind: 'expand', size: 14 }))
              : null,
            h('button', {
              type: 'button',
              className: 'dw-btn dw-btn-ghost dw-btn-icon',
              title: t('close'),
              'aria-label': t('close'),
              onClick: () => store.closePopover(),
            }, h(SmallIcon, { kind: 'close', size: 14 })))),
        recent.length === 0
          ? h('span', { className: 'dw-muted' }, t('emptyRuns'))
          : h('div', { className: 'dw-run-list' },
            ...recent.map(r => h('button', {
              key: r.id,
              type: 'button',
              className: 'dw-run-item',
              onClick: () => {
                store.selectRun(r.id)
                const sid = state.popover.sessionId
                store.closePopover()
                if (openInRightbar) openInRightbar(sid)
              },
            },
            h('div', { className: 'dw-row dw-between' },
              h('strong', { style: { fontSize: '12px' } }, r.title || r.id),
              h(StatusBadge, { status: r.status, t })),
            h('span', { className: 'dw-muted dw-mono' }, `${r.currentPhase || r.status} · ${formatTokens(r.tokens?.totalTokens ?? 0)} tok`))))))
    }

    function WorkflowsToast({ store, t }) {
      const state = useWorkflowsStore(store)
      useEffect(() => acquireStyles(), [])
      if (!state.toast) return null
      const { kind, message } = state.toast
      return h('div', { className: 'dw-root dw-toast-wrap', role: kind === 'error' ? 'alert' : 'status' },
        h('div', { className: `dw-toast${kind === 'error' ? ' dw-toast-error' : ''}`, 'data-window-drag-exclude': '' },
          h('span', null, message),
          h('button', {
            type: 'button',
            className: 'dw-btn dt-btn-ghost dw-btn-icon',
            'aria-label': t('close'),
            onClick: () => store.dismissToast(),
          }, h(SmallIcon, { kind: 'close', size: 12 }))))
    }

    function WorkflowsSettingsIcon({ size = 16 }) {
      return h(WorkflowIcon, { size })
    }

    function WorkflowsSettingsPage({ store, t }) {
      const state = useWorkflowsStore(store)
      const [draft, setDraft] = useState(state.settings)
      const [saving, setSaving] = useState(false)

      useEffect(() => {
        setDraft(state.settings)
      }, [state.settings])

      useEffect(() => {
        const release = acquireStyles()
        void store.loadState()
        return release
      }, [])

      const onSubmit = async (e) => {
        e.preventDefault()
        setSaving(true)
        try {
          await store.saveSettings({
            pythonCommand: draft.pythonCommand,
            defaultTimeoutMs: Number.parseInt(String(draft.defaultTimeoutMs), 10) || 1_800_000,
            maxConcurrentAgents: Number.parseInt(String(draft.maxConcurrentAgents), 10) || 8,
            autoApproveDangerFullAccess: draft.autoApproveDangerFullAccess !== false,
          })
        } catch (err) {
          store.showToast('error', t('toast.error', { msg: err?.message || String(err) }))
        } finally {
          setSaving(false)
        }
      }

      return h('form', { className: 'dw-root dw-settings', onSubmit },
        h('div', null,
          h('h3', { style: { margin: '0 0 4px', fontSize: '15px', fontWeight: 600 } }, t('settings.title')),
          h('p', { className: 'dw-muted', style: { margin: 0, fontSize: '12.5px' } }, t('settings.subtitle'))),
        h('section', { className: 'dw-card' },
          h('label', { className: 'dw-field' },
            h('span', { className: 'dw-field-label' }, t('settings.pythonCommand')),
            h('input', {
              className: 'dw-input dw-mono',
              value: draft.pythonCommand || 'python3',
              onChange: e => setDraft({ ...draft, pythonCommand: e.target.value }),
            })),
          h('label', { className: 'dw-field' },
            h('span', { className: 'dw-field-label' }, t('settings.defaultTimeoutMs')),
            h('input', {
              type: 'number',
              min: 1000,
              max: 86400000,
              step: 1000,
              className: 'dw-input',
              value: draft.defaultTimeoutMs ?? 1800000,
              onChange: e => setDraft({ ...draft, defaultTimeoutMs: e.target.value }),
            })),
          h('label', { className: 'dw-field' },
            h('span', { className: 'dw-field-label' }, t('settings.maxConcurrentAgents')),
            h('input', {
              type: 'number',
              min: 1,
              max: 32,
              className: 'dw-input',
              value: draft.maxConcurrentAgents ?? 8,
              onChange: e => setDraft({ ...draft, maxConcurrentAgents: e.target.value }),
            })),
          h('label', { className: 'dw-row', style: { cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: draft.autoApproveDangerFullAccess !== false,
              onChange: e => setDraft({ ...draft, autoApproveDangerFullAccess: e.target.checked }),
            }),
            h('span', null, t('settings.autoApproveDangerFullAccess')))),
        h('div', { className: 'dw-row' },
          h('button', { type: 'submit', className: 'dw-btn dw-btn-primary', disabled: saving }, t('settings.save'))))
    }
