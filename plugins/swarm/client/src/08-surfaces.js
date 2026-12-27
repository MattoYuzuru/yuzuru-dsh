    function SwarmSidebarIcon({ size = 16, className }) {
      return h(SwarmIcon, { size, className })
    }

    function SwarmMainPage({ store, onOpenSession, t }) {
      const state = useSwarmStore(store)
      useEffect(() => {
        const release = acquireStyles()
        if (!state.streamConnected) void store.loadSnapshot({ silent: true })
        return release
      }, [])

      return h('div', { className: 'sw-root sw-page' },
        h('div', { className: 'sw-page-inner' },
          h('header', { className: 'sw-head' },
            h('h1', { className: 'sw-title' },
              h(SwarmIcon, { size: 22 }),
              t('title'))),
          h(SwarmSurfaceBody, { store, state, onOpenSession, compact: false, t })))
    }

    function SwarmTabTitle({ store, t }) {
      const state = useSwarmStore(store)
      const working = (state.activeSwarm?.members ?? []).filter(m => m.status === 'working').length
      return h(Fragment, null,
        h(SwarmIcon, { size: 15 }),
        h('span', { style: { marginLeft: '6px' } }, t('title')),
        working > 0
          ? h('span', { className: 'sw-badge sw-badge-working', style: { marginLeft: '6px' } }, String(working))
          : null)
    }

    function SwarmRightTab({ store, onOpenSession, t }) {
      const state = useSwarmStore(store)
      useEffect(() => {
        const release = acquireStyles()
        if (!state.streamConnected) void store.loadSnapshot({ silent: true })
        return release
      }, [])

      return h('div', { className: 'sw-root sw-tab' },
        h('div', { className: 'sw-tab-scroll' },
          h(SwarmSurfaceBody, { store, state, onOpenSession, compact: true, t })))
    }

    function SwarmHeaderTrigger({ store, sessionId, t }) {
      const state = useSwarmStore(store)
      const btnRef = useRef(null)
      useEffect(() => acquireStyles(), [])
      const members = state.activeSwarm?.members ?? []
      const working = members.filter(m => m.status === 'working').length
      const total = members.length
      const label = total > 0
        ? t('header.aria', { working, total })
        : t('header.emptyAria')

      return h('button', {
        ref: btnRef,
        type: 'button',
        className: `sw-header-trigger${working > 0 ? ' sw-header-trigger-active' : ''}`,
        title: label,
        'aria-label': label,
        'aria-expanded': state.popover.open,
        onClick: () => store.togglePopover(btnRef.current, sessionId),
      },
      h(SwarmIcon, { size: 15 }),
      total > 0 ? h('span', null, `${working}/${total}`) : null)
    }

    function SwarmQuickPopover({ store, openInRightbar, openFullPage, t }) {
      const state = useSwarmStore(store)
      const [quickText, setQuickText] = useState('')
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
      const cardW = Math.min(372, vw - 24)
      const left = rect ? Math.max(12, Math.min(rect.right - cardW, vw - cardW - 12)) : Math.max(12, vw - cardW - 20)
      const top = rect ? Math.max(12, rect.bottom + 8) : 56

      const recentPosts = (state.posts ?? []).slice(-6)
      const submitQuick = async (e) => {
        e.preventDefault()
        if (!quickText.trim()) return
        const res = await store.postMessage({ text: quickText })
        if (res) setQuickText('')
      }

      return h(Fragment, null,
        h('div', { className: 'sw-backdrop', 'data-window-drag-exclude': '', onClick: () => store.closePopover() }),
        h('div', {
          className: 'sw-root sw-popover',
          'data-window-drag-exclude': '',
          role: 'dialog',
          'aria-label': t('title'),
          style: { left: `${left}px`, top: `${top}px` },
        },
        h('div', { className: 'sw-row sw-between' },
          h('div', { className: 'sw-row', style: { gap: '6px' } },
            h(SwarmIcon, { size: 16 }),
            h('strong', null, state.activeSwarm?.title || t('title'))),
          h('div', { className: 'sw-row', style: { gap: '2px' } },
            openInRightbar
              ? h('button', {
                  type: 'button',
                  className: 'sw-btn sw-btn-ghost sw-btn-xs',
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
                  className: 'sw-btn sw-btn-ghost sw-btn-xs',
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
              className: 'sw-btn sw-btn-ghost sw-btn-xs',
              title: t('close'),
              'aria-label': t('close'),
              onClick: () => store.closePopover(),
            }, h(SmallIcon, { kind: 'close', size: 14 })))),
        recentPosts.length === 0
          ? h('div', { className: 'sw-muted' }, t('board.empty'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', maxHeight: '220px', overflow: 'auto' } },
              ...recentPosts.map(p => h('div', { key: p.seq, className: 'sw-post' },
                h('div', { className: 'sw-post-meta' },
                  h('span', { className: 'sw-seq' }, `#${p.seq} @${p.author}`),
                  h('span', null, formatRelativeTime(p.timestamp))),
                h('div', { className: 'sw-post-body' }, p.text)))),
        h('form', { className: 'sw-row', onSubmit: submitQuick },
          h('input', {
            className: 'sw-input sw-input-grow',
            placeholder: t('board.postPlaceholder'),
            value: quickText,
            onChange: e => setQuickText(e.target.value),
          }),
          h('button', { type: 'submit', className: 'sw-btn sw-btn-primary sw-btn-xs' }, t('board.send')))))
    }

    function SwarmToast({ store, t }) {
      const state = useSwarmStore(store)
      useEffect(() => acquireStyles(), [])
      if (!state.toast) return null
      return h('div', { className: 'sw-root sw-toast-wrap', role: state.toast.kind === 'error' ? 'alert' : 'status' },
        h('div', { className: `sw-toast${state.toast.kind === 'error' ? ' sw-toast-error' : ''}`, 'data-window-drag-exclude': '' },
          h('span', null, state.toast.message),
          h('button', {
            type: 'button',
            className: 'sw-btn sw-btn-ghost sw-btn-xs',
            'aria-label': t('close'),
            onClick: () => store.dismissToast(),
          }, h(SmallIcon, { kind: 'close', size: 12 }))))
    }

    function SwarmSettingsPage({ store, t, view }) {
      const state = useSwarmStore(store)
      const [draft, setDraft] = useState(state.settings)
      const [saving, setSaving] = useState(false)

      useEffect(() => { setDraft(state.settings) }, [state.settings])
      useEffect(() => acquireStyles(), [])

      if (view === 'summary') {
        return h('span', null, t('settings.subtitle'))
      }

      const onSubmit = async (e) => {
        e.preventDefault()
        setSaving(true)
        try {
          await store.updateSettings({
            monitorEnabled: Boolean(draft.monitorEnabled),
            monitorIntervalMs: Number.parseInt(String(draft.monitorIntervalMs), 10) || 30000,
            defaultWorkspace: draft.defaultWorkspace || 'inherit',
            maxWorkers: Number.parseInt(String(draft.maxWorkers), 10) || 16,
            autoDisposeWaiting: Boolean(draft.autoDisposeWaiting),
            autoDetectPlanFiles: Boolean(draft.autoDetectPlanFiles),
            allowCuaInWorkers: Boolean(draft.allowCuaInWorkers),
          })
        } finally {
          setSaving(false)
        }
      }

      return h('form', { className: 'sw-root sw-settings', onSubmit },
        h('div', null,
          h('h3', { style: { margin: '0 0 4px', fontSize: '15px', fontWeight: 600 } }, t('settings.title')),
          h('p', { className: 'sw-muted', style: { margin: 0 } }, t('settings.subtitle'))),

        h('section', { className: 'sw-card' },
          h('label', { className: 'sw-field-inline' },
            h('input', {
              type: 'checkbox',
              checked: Boolean(draft.monitorEnabled),
              onChange: e => setDraft({ ...draft, monitorEnabled: e.target.checked }),
            }),
            t('settings.monitorEnabled')),
          h('label', { className: 'sw-field' },
            h('span', { className: 'sw-muted' }, t('settings.monitorIntervalMs')),
            h('input', {
              type: 'number',
              min: 1000,
              max: 600000,
              className: 'sw-input',
              value: draft.monitorIntervalMs ?? 30000,
              onChange: e => setDraft({ ...draft, monitorIntervalMs: e.target.value }),
            })),
          h('label', { className: 'sw-field' },
            h('span', { className: 'sw-muted' }, t('settings.defaultWorkspace')),
            h('select', {
              className: 'sw-select',
              value: draft.defaultWorkspace || 'inherit',
              onChange: e => setDraft({ ...draft, defaultWorkspace: e.target.value }),
            },
            h('option', { value: 'inherit' }, 'inherit'),
            h('option', { value: 'share' }, 'share'),
            h('option', { value: 'branch' }, 'branch'))),
          h('label', { className: 'sw-field' },
            h('span', { className: 'sw-muted' }, t('settings.maxWorkers')),
            h('input', {
              type: 'number',
              min: 1,
              max: 64,
              className: 'sw-input',
              value: draft.maxWorkers ?? 16,
              onChange: e => setDraft({ ...draft, maxWorkers: e.target.value }),
            })),
          h('label', { className: 'sw-field-inline' },
            h('input', {
              type: 'checkbox',
              checked: Boolean(draft.autoDisposeWaiting),
              onChange: e => setDraft({ ...draft, autoDisposeWaiting: e.target.checked }),
            }),
            t('settings.autoDisposeWaiting')),
          h('label', { className: 'sw-field-inline' },
            h('input', {
              type: 'checkbox',
              checked: Boolean(draft.autoDetectPlanFiles),
              onChange: e => setDraft({ ...draft, autoDetectPlanFiles: e.target.checked }),
            }),
            t('settings.autoDetectPlanFiles')),
          h('label', { className: 'sw-field-inline' },
            h('input', {
              type: 'checkbox',
              checked: Boolean(draft.allowCuaInWorkers),
              onChange: e => setDraft({ ...draft, allowCuaInWorkers: e.target.checked }),
            }),
            t('settings.allowCuaInWorkers'))),

        h('div', { className: 'sw-row' },
          h('button', { type: 'submit', className: 'sw-btn sw-btn-primary', disabled: saving }, t('settings.save'))))
    }
