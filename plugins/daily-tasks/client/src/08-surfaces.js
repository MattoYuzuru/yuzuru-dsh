    // -------------------------------------------------------------------------
    // Surface 1: Left Global Main Page (`main` + `sidebar.panellist`)
    // -------------------------------------------------------------------------

    function DailyTasksSidebarIcon({ size = 16, className }) {
      return h(ChecklistIcon, { size, className })
    }

    function DailyTasksMainPage({ store, onDelegateTask, t }) {
      const state = useDailyTasksStore(store)
      useEffect(() => {
        const releaseStyles = acquireStyles()
        store.setHistoryVisible(true)
        if (!state.streamConnected && store.generation) void store.loadDay(state.selectedDate, { silent: true })
        return () => {
          store.setHistoryVisible(false)
          releaseStyles()
        }
      }, [])

      return h('div', { className: 'dt-root dt-page' },
        h('div', { className: 'dt-page-inner' },
          h('header', { className: 'dt-page-head' },
            h('h1', { className: 'dt-page-title' },
              h(ChecklistIcon, { size: 22 }),
              t('title'))),
          h('div', { className: 'dt-page-grid' },
            h('section', { className: 'dt-card' },
              h(ChecklistSurface, {
                store,
                state,
                dateKey: state.selectedDate,
                compact: false,
                onDelegateTask,
                t,
              })),
            h(HistorySidebar, { store, state, t }))))
    }

    // -------------------------------------------------------------------------
    // Surface 2: Right Dock Panel Tab (`sidebar.right.pane.tab` + `.title`)
    // -------------------------------------------------------------------------

    function DailyTasksTabTitle({ store, t }) {
      const state = useDailyTasksStore(store)
      const activeDay = state.dayByDate[state.selectedDate] ?? state.dayByDate[state.today]
      const counts = activeDay?.counts
      return h(Fragment, null,
        h(ChecklistIcon, { size: 15 }),
        h('span', { style: { marginLeft: '6px' } }, t('title')),
        counts && counts.total > 0
          ? h('span', { className: 'dt-tab-count', style: { marginLeft: '5px' } }, `${counts.done}/${counts.total}`)
          : null)
    }

    function DailyTasksRightTab({ store, sessionId, onDelegateTask, onOpenFullPage, t }) {
      const state = useDailyTasksStore(store)
      useEffect(() => {
        const releaseStyles = acquireStyles()
        if (!state.streamConnected && store.generation) void store.loadDay(state.selectedDate, { silent: true })
        return releaseStyles
      }, [])

      return h('div', { className: 'dt-root dt-tab' },
        h('div', { className: 'dt-tab-scroll' },
          h(ChecklistSurface, {
            store,
            state,
            dateKey: state.selectedDate,
            sessionId,
            compact: true,
            onDelegateTask,
            onOpenFullPage,
            t,
          })))
    }

    // -------------------------------------------------------------------------
    // Surface 3: Conversation Session Header Utility + Floating Popover
    // -------------------------------------------------------------------------

    function SessionHeaderTrigger({ store, sessionId, t }) {
      const state = useDailyTasksStore(store)
      const btnRef = useRef(null)
      useEffect(() => acquireStyles(), [])

      const todayDay = state.dayByDate[state.today]
      const total = todayDay?.counts?.total ?? 0
      const done = todayDay?.counts?.done ?? 0
      const allDone = total > 0 && done === total
      const label = total > 0
        ? t('header.aria', { done, total })
        : t('header.emptyAria')

      return h('button', {
        ref: btnRef,
        type: 'button',
        className: `dt-header-trigger${allDone ? ' dt-header-trigger-done' : ''}`,
        title: label,
        'aria-label': label,
        'aria-expanded': state.popover.open,
        onClick: () => store.togglePopover(btnRef.current, sessionId),
      },
      h(ChecklistIcon, { size: 15 }),
      total > 0 ? h('span', null, `${done}/${total}`) : null)
    }

    function QuickTasksPopover({ store, openInRightbar, openFullPage, t }) {
      const state = useDailyTasksStore(store)
      const [quickText, setQuickText] = useState('')
      const [quickStyle, setQuickStyle] = useState(state.settings.defaultCopyStyle || 'unicode')
      const [quickFmt, setQuickFmt] = useState(state.settings.defaultCopyFormat || 'bullets')
      const cardRef = useRef(null)

      useEffect(() => {
        setQuickStyle(state.settings.defaultCopyStyle || 'unicode')
        setQuickFmt(state.settings.defaultCopyFormat || 'bullets')
      }, [state.settings.defaultCopyStyle, state.settings.defaultCopyFormat])

      useEffect(() => {
        if (!state.popover.open) return
        const releaseStyles = acquireStyles()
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
          releaseStyles()
        }
      }, [state.popover.open])

      if (!state.popover.open) return null

      const todayKey = state.today
      const todayDay = state.dayByDate[todayKey] ?? {
        dateKey: todayKey,
        counts: { total: 0, open: 0, done: 0 },
        items: [],
      }

      const rect = state.popover.rect
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
      const cardW = Math.min(368, vw - 24)
      const left = rect
        ? Math.max(12, Math.min(rect.right - cardW, vw - cardW - 12))
        : Math.max(12, vw - cardW - 20)
      const top = rect ? Math.max(12, rect.bottom + 8) : 56

      const submitQuick = async (e) => {
        e.preventDefault()
        if (!quickText.trim()) return
        const res = await store.addFromText(todayKey, quickText, state.popover.sessionId)
        if (res) setQuickText('')
      }

      return h(Fragment, null,
        h('div', { className: 'dt-backdrop', 'data-window-drag-exclude': '', onClick: () => store.closePopover() }),
        h('div', {
          ref: cardRef,
          className: 'dt-root dt-popover',
          'data-window-drag-exclude': '',
          role: 'dialog',
          'aria-label': t('title'),
          style: { left: `${left}px`, top: `${top}px` },
        },
        h('div', { className: 'dt-row dt-between' },
          h('div', { className: 'dt-row', style: { gap: '6px' } },
            h(ChecklistIcon, { size: 16 }),
            h('strong', null, `${t('today')} · ${todayDay.counts.done}/${todayDay.counts.total}`)),
          h('div', { className: 'dt-row', style: { gap: '2px' } },
            openInRightbar
              ? h('button', {
                type: 'button',
                className: 'dt-btn dt-btn-ghost dt-btn-icon',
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
                className: 'dt-btn dt-btn-ghost dt-btn-icon',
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
              className: 'dt-btn dt-btn-ghost dt-btn-icon',
              title: t('close'),
              'aria-label': t('close'),
              onClick: () => store.closePopover(),
            }, h(SmallIcon, { kind: 'close', size: 14 })))),

        h('form', { className: 'dt-add-form', onSubmit: submitQuick },
          h('input', {
            className: 'dt-input',
            autoFocus: true,
            placeholder: t('addPlaceholder'),
            'aria-label': t('addPlaceholder'),
            value: quickText,
            onChange: e => setQuickText(e.target.value),
            onPaste: async (e) => {
              const pasted = e.clipboardData?.getData('text')
              if (pasted && pasted.includes('\n')) {
                e.preventDefault()
                const combined = quickText.trim() ? `${quickText}\n${pasted}` : pasted
                const res = await store.addFromText(todayKey, combined, state.popover.sessionId)
                if (res) setQuickText('')
              }
            },
          })),

        h('div', { className: 'dt-popover-list' },
          todayDay.items.length === 0
            ? h('div', { className: 'dt-empty', style: { padding: '12px 6px' } }, h('span', { className: 'dt-subtle' }, t('emptyDay')))
            : h('ul', { className: 'dt-list' },
              ...todayDay.items.map(item => h(TaskRow, {
                key: item.id,
                item,
                dateKey: todayKey,
                todayKey,
                compact: true,
                defaultDuration: state.settings.defaultSlotDurationMin || 45,
                sessionNav: state.sessionNav,
                onToggle: it => void store.toggleTask(todayKey, it),
                onDelete: it => void store.deleteTask(todayKey, it),
                t,
              })))),

        h('div', { className: 'dt-row dt-between', style: { borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: '8px' } },
          h('div', { className: 'dt-row', style: { gap: '4px' } },
            h('select', {
              className: 'dt-select',
              value: quickFmt,
              onChange: e => setQuickFmt(e.target.value),
            },
            h('option', { value: 'bullets' }, t('export.format.bullets')),
            h('option', { value: 'numbered' }, t('export.format.numbered')),
            h('option', { value: 'checkboxes' }, t('export.format.checkboxes')),
            h('option', { value: 'standup' }, t('export.format.standup'))),
            h('select', {
              className: 'dt-select',
              value: quickStyle,
              onChange: e => setQuickStyle(e.target.value),
            },
            h('option', { value: 'unicode' }, 'TG/Time'),
            h('option', { value: 'rich' }, 'Rich'),
            h('option', { value: 'markdown' }, 'MD'))),
          h('button', {
            type: 'button',
            className: 'dt-btn dt-btn-ghost dt-btn-icon',
            title: t('export.copyList', {
              format: t(`export.format.${quickFmt}`),
              style: t(`export.style.${quickStyle}`),
            }),
            'aria-label': t('export.copyList', {
              format: t(`export.format.${quickFmt}`),
              style: t(`export.style.${quickStyle}`),
            }),
            onClick: () => void store.copyListToClipboard({
              date: todayKey,
              format: quickFmt,
              strikeStyle: quickStyle,
              filter: 'all',
            }),
          }, h(SmallIcon, { kind: 'copy', size: 14 })))))
    }

    // -------------------------------------------------------------------------
    // Surface 4: Global Undo & Status Toast (`shell.overlay`)
    // -------------------------------------------------------------------------

    function DailyTasksToast({ store, t }) {
      const state = useDailyTasksStore(store)
      useEffect(() => acquireStyles(), [])
      if (!state.toast) return null
      const { kind, message, undoPayload } = state.toast
      return h('div', { className: 'dt-root dt-toast-wrap', role: kind === 'error' ? 'alert' : 'status' },
        h('div', { className: `dt-toast${kind === 'error' ? ' dt-toast-error' : ''}`, 'data-window-drag-exclude': '' },
          h('span', null, message),
          undoPayload
            ? h('button', {
              type: 'button',
              className: 'dt-btn dt-btn-primary dt-btn-xs',
              onClick: () => void store.undoDelete(),
            }, t('undo'))
            : null,
          h('button', {
            type: 'button',
            className: 'dt-btn dt-btn-ghost dt-btn-icon-xs',
            'aria-label': t('close'),
            onClick: () => store.dismissToast(),
          }, h(SmallIcon, { kind: 'close', size: 12 }))))
    }

    // -------------------------------------------------------------------------
    // Surface 5: Plugin Settings Page (`plugins.bundle.config`)
    // -------------------------------------------------------------------------

    function DailyTasksSettingsPage({ store, t, view }) {
      const state = useDailyTasksStore(store)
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
          // Submit ONLY explicit user preference fields so internal state (e.g. `dismissedRollover`)
          // is never clobbered by a stale form draft.
          await store.updateSettings({
            defaultCopyFormat: draft.defaultCopyFormat,
            defaultCopyStyle: draft.defaultCopyStyle,
            completedPlacement: draft.completedPlacement,
            obsidianVaultPath: draft.obsidianVaultPath,
            obsidianFolder: draft.obsidianFolder,
            obsidianFilenameTemplate: draft.obsidianFilenameTemplate,
            defaultSlotDurationMin: Number.parseInt(String(draft.defaultSlotDurationMin), 10) || 45,
            defaultDayStartTime: draft.defaultDayStartTime,
          })
        } finally {
          setSaving(false)
        }
      }

      return h('form', { className: 'dt-root dt-settings', onSubmit },
        h('div', null,
          h('h3', { style: { margin: '0 0 4px', fontSize: '15px', fontWeight: 600 } }, t('settings.title')),
          h('p', { className: 'dt-muted', style: { margin: 0, fontSize: '12.5px' } }, t('settings.subtitle'))),

        h('section', { className: 'dt-card' },
          h('div', { className: 'dt-settings-grid' },
            h('label', { className: 'dt-field' },
              h('span', { className: 'dt-field-label' }, t('settings.defaultCopyFormat')),
              h('select', {
                className: 'dt-select',
                style: { width: '100%' },
                value: draft.defaultCopyFormat,
                onChange: e => setDraft({ ...draft, defaultCopyFormat: e.target.value }),
              },
              h('option', { value: 'bullets' }, t('export.format.bullets')),
              h('option', { value: 'numbered' }, t('export.format.numbered')),
              h('option', { value: 'checkboxes' }, t('export.format.checkboxes')),
              h('option', { value: 'standup' }, t('export.format.standup')))),

            h('label', { className: 'dt-field' },
              h('span', { className: 'dt-field-label' }, t('settings.defaultCopyStyle')),
              h('select', {
                className: 'dt-select',
                style: { width: '100%' },
                value: draft.defaultCopyStyle,
                onChange: e => setDraft({ ...draft, defaultCopyStyle: e.target.value }),
              },
              h('option', { value: 'unicode' }, t('export.style.unicode')),
              h('option', { value: 'rich' }, t('export.style.rich')),
              h('option', { value: 'markdown' }, t('export.style.markdown')))),

            h('label', { className: 'dt-field' },
              h('span', { className: 'dt-field-label' }, t('settings.completedPlacement')),
              h('select', {
                className: 'dt-select',
                style: { width: '100%' },
                value: draft.completedPlacement,
                onChange: e => setDraft({ ...draft, completedPlacement: e.target.value }),
              },
              h('option', { value: 'keep' }, t('settings.placement.keep')),
              h('option', { value: 'bottom' }, t('settings.placement.bottom')))))),

        h('section', { className: 'dt-card' },
          h('strong', { style: { fontSize: '13px' } }, t('settings.obsidianSection')),
          h('label', { className: 'dt-field' },
            h('span', { className: 'dt-field-label' }, t('settings.obsidianVaultPath')),
            h('input', {
              className: 'dt-input',
              placeholder: '~/Documents/Obsidian',
              value: draft.obsidianVaultPath || '',
              onChange: e => setDraft({ ...draft, obsidianVaultPath: e.target.value }),
            })),
          h('div', { className: 'dt-settings-grid' },
            h('label', { className: 'dt-field' },
              h('span', { className: 'dt-field-label' }, t('settings.obsidianFolder')),
              h('input', {
                className: 'dt-input',
                value: draft.obsidianFolder || '',
                onChange: e => setDraft({ ...draft, obsidianFolder: e.target.value }),
              })),
            h('label', { className: 'dt-field' },
              h('span', { className: 'dt-field-label' }, t('settings.obsidianFilename')),
              h('input', {
                className: 'dt-input',
                value: draft.obsidianFilenameTemplate || '{date}.md',
                onChange: e => setDraft({ ...draft, obsidianFilenameTemplate: e.target.value }),
              })))),

        h('section', { className: 'dt-card' },
          h('strong', { style: { fontSize: '13px' } }, t('settings.calendarSection')),
          h('div', { className: 'dt-settings-grid' },
            h('label', { className: 'dt-field' },
              h('span', { className: 'dt-field-label' }, t('settings.defaultSlotDurationMin')),
              h('input', {
                type: 'number',
                min: 5,
                max: 480,
                step: 5,
                className: 'dt-input',
                value: draft.defaultSlotDurationMin ?? 45,
                onChange: e => setDraft({ ...draft, defaultSlotDurationMin: e.target.value }),
              })),
            h('label', { className: 'dt-field' },
              h('span', { className: 'dt-field-label' }, t('settings.defaultDayStartTime')),
              h('input', {
                type: 'time',
                className: 'dt-input',
                value: draft.defaultDayStartTime || '10:00',
                onChange: e => setDraft({ ...draft, defaultDayStartTime: e.target.value }),
              })))),

        h('div', { className: 'dt-row' },
          h('button', { type: 'submit', className: 'dt-btn dt-btn-primary', disabled: saving }, t('settings.save'))))
    }

