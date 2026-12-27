    // -------------------------------------------------------------------------
    // Reusable UI Components
    // -------------------------------------------------------------------------

    function TaskRow({
      item,
      dateKey,
      todayKey,
      compact,
      defaultDuration,
      sessionNav,
      onToggle,
      onEdit,
      onDelete,
      onMoveUp,
      onMoveDown,
      onCopyToToday,
      onDelegateTask,
      onDragStart,
      onDragOver,
      onDrop,
      onDragEnd,
      canDrag = false,
      isDragging,
      isDragOver,
      t,
    }) {
      const [editing, setEditing] = useState(false)
      const [draftTitle, setDraftTitle] = useState(item.title)
      const [draftNotes, setDraftNotes] = useState(item.notes || '')
      const [draftPriority, setDraftPriority] = useState(item.priority || 'normal')
      const [draftTags, setDraftTags] = useState((item.tags || []).join(', '))
      const [draftTime, setDraftTime] = useState(item.schedule?.startTime || '')
      const [draftDur, setDraftDur] = useState(item.schedule?.durationMin ? String(item.schedule.durationMin) : '')
      const [draftWs, setDraftWs] = useState(item.linkedWorkspace || '')

      useEffect(() => {
        if (!editing) {
          setDraftTitle(item.title)
          setDraftNotes(item.notes || '')
          setDraftPriority(item.priority || 'normal')
          setDraftTags((item.tags || []).join(', '))
          setDraftTime(item.schedule?.startTime || '')
          setDraftDur(item.schedule?.durationMin ? String(item.schedule.durationMin) : '')
          setDraftWs(item.linkedWorkspace || '')
        }
      }, [item, editing])

      const isDone = item.status === 'done'
      const isHistorical = dateKey !== todayKey
      const canEdit = Boolean(onEdit)
      const showDelegate = Boolean(!isDone && onDelegateTask && sessionNav?.canStartSession)
      const targetWs = showDelegate ? resolveTargetWorkspace(item, sessionNav) : null
      const targetWsLabel = targetWs ? (targetWs.title || pathBasename(targetWs.path)) : null
      const delegateTooltip = targetWsLabel
        ? t('delegateTitleWorkspace', { workspace: targetWsLabel })
        : t('delegateTitle')

      const submitEdit = async (e) => {
        if (e) e.preventDefault()
        const trimmed = draftTitle.trim()
        if (!trimmed) return
        const durNum = draftDur.trim() ? Number.parseInt(draftDur.trim(), 10) : null
        const res = await onEdit(item.id, {
          title: trimmed,
          notes: draftNotes,
          priority: draftPriority,
          tags: draftTags.split(/[,\s]+/).map(s => s.trim()).filter(Boolean),
          startTime: draftTime.trim() || null,
          durationMin: Number.isInteger(durNum) ? durNum : null,
          workspace: draftWs.trim() || null,
        })
        if (res) setEditing(false)
      }

      const rowClasses = [
        'dt-item',
        compact ? 'dt-item-compact' : '',
        isDone ? 'dt-item-done' : '',
        isDragging ? 'dt-item-dragging' : '',
        isDragOver ? 'dt-item-dragover' : '',
      ].filter(Boolean).join(' ')

      const draggableEnabled = Boolean(canDrag && !editing && onDrop)

      return h('li', {
        className: rowClasses,
        draggable: draggableEnabled,
        onDragStart: draggableEnabled ? () => onDragStart?.(item.id) : undefined,
        onDragOver: draggableEnabled
          ? (e) => {
            e.preventDefault()
            onDragOver?.(item.id)
          }
          : undefined,
        onDrop: draggableEnabled
          ? (e) => {
            e.preventDefault()
            onDrop?.(item.id)
          }
          : undefined,
        onDragEnd: () => onDragEnd?.(),
      },
      h('div', { className: 'dt-item-main' },
        h('button', {
          type: 'button',
          role: 'checkbox',
          'aria-checked': isDone,
          'aria-label': item.title,
          className: `dt-check${isDone ? ' dt-check-done' : ''}`,
          onClick: () => onToggle(item),
        }, isDone ? h(CheckmarkIcon) : null),

        h('div', {
          className: 'dt-item-body',
          onDoubleClick: () => { if (canEdit) setEditing(true) },
        },
        h('div', { className: 'dt-item-title-row' },
          h('span', { className: 'dt-item-idx' }, `#${item.index}`),
          h('span', { className: 'dt-item-title' }, item.title)),
        item.notes && canEdit ? h('div', { className: 'dt-item-notes' }, item.notes) : null,
        (item.priority !== 'normal' || item.schedule?.startTime || (item.tags && item.tags.length > 0) || item.linkedWorkspace || item.source === 'agent' || showDelegate)
          ? h('div', { className: 'dt-meta' },
            item.schedule?.startTime
              ? h('span', { className: 'dt-chip dt-chip-time' },
                item.schedule.durationMin
                  ? `${item.schedule.startTime} · ${item.schedule.durationMin}m`
                  : item.schedule.startTime)
              : null,
            item.priority === 'high'
              ? h('span', { className: 'dt-chip dt-chip-high' }, t('priority.high'))
              : item.priority === 'low'
                ? h('span', { className: 'dt-chip' }, t('priority.low'))
                : null,
            ...(item.tags || []).map(tag => h('span', { key: tag, className: 'dt-chip' }, `#${tag}`)),
            item.linkedWorkspace
              ? h('span', { className: 'dt-chip', title: item.linkedWorkspace }, item.linkedWorkspace)
              : null,
            item.source === 'agent'
              ? h('span', { className: 'dt-chip dt-chip-agent' }, t('source.agent'))
              : null,
            showDelegate
              ? h('button', {
                type: 'button',
                className: 'dt-chip dt-chip-link',
                title: delegateTooltip,
                'aria-label': delegateTooltip,
                onClick: () => void onDelegateTask(dateKey, item),
              }, h(SmallIcon, { kind: 'bot', size: 11 }), t('delegate'))
              : null,
            !compact
              ? h('a', {
                className: 'dt-chip dt-chip-link',
                href: buildGoogleLink(dateKey, item, defaultDuration),
                target: '_blank',
                rel: 'noopener noreferrer',
                style: { textDecoration: 'none' },
                title: 'Google Calendar',
              }, t('export.googleCal'))
              : null,
            !compact
              ? h('a', {
                className: 'dt-chip dt-chip-link',
                href: buildOutlookLink(dateKey, item, defaultDuration),
                target: '_blank',
                rel: 'noopener noreferrer',
                style: { textDecoration: 'none' },
                title: 'Outlook Calendar',
              }, t('export.outlookCal'))
              : null)
          : null),

        h('div', { className: 'dt-item-actions' },
          isHistorical && onCopyToToday
            ? h('button', {
              type: 'button',
              className: 'dt-btn dt-btn-ghost dt-btn-xs',
              title: t('copyToToday'),
              onClick: () => onCopyToToday(item),
            }, t('copyToToday'))
            : null,
          !compact && onMoveUp
            ? h('button', {
              type: 'button',
              className: 'dt-btn dt-btn-ghost dt-btn-icon-xs',
              title: t('moveUp'),
              'aria-label': t('moveUp'),
              onClick: () => onMoveUp(item.id),
            }, h(SmallIcon, { kind: 'up', size: 13 }))
            : null,
          !compact && onMoveDown
            ? h('button', {
              type: 'button',
              className: 'dt-btn dt-btn-ghost dt-btn-icon-xs',
              title: t('moveDown'),
              'aria-label': t('moveDown'),
              onClick: () => onMoveDown(item.id),
            }, h(SmallIcon, { kind: 'down', size: 13 }))
            : null,
          canEdit
            ? h('button', {
              type: 'button',
              className: 'dt-btn dt-btn-ghost dt-btn-icon-xs',
              title: t('edit'),
              'aria-label': t('edit'),
              onClick: () => setEditing(v => !v),
            }, h(SmallIcon, { kind: 'edit', size: 13 }))
            : null,
          h('button', {
            type: 'button',
            className: 'dt-btn dt-btn-ghost dt-btn-danger dt-btn-icon-xs',
            title: t('delete'),
            'aria-label': t('delete'),
            onClick: () => onDelete(item),
          }, h(SmallIcon, { kind: 'trash', size: 13 })))),

      editing
        ? h('form', { className: 'dt-editor', onSubmit: submitEdit },
          h('input', {
            className: 'dt-input',
            value: draftTitle,
            autoFocus: true,
            onChange: e => setDraftTitle(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Escape') setEditing(false) },
          }),
          h('textarea', {
            className: 'dt-textarea',
            placeholder: t('notesPlaceholder'),
            value: draftNotes,
            onChange: e => setDraftNotes(e.target.value),
          }),
          h('div', { className: 'dt-editor-grid' },
            h('label', { className: 'dt-field' },
              h('span', { className: 'dt-field-label' }, t('priorityLabel')),
              h('select', {
                className: 'dt-select',
                value: draftPriority,
                onChange: e => setDraftPriority(e.target.value),
              },
              h('option', { value: 'high' }, t('priority.high')),
              h('option', { value: 'normal' }, t('priority.normal')),
              h('option', { value: 'low' }, t('priority.low')))),
            h('label', { className: 'dt-field' },
              h('span', { className: 'dt-field-label' }, t('timeLabel')),
              h('input', {
                type: 'time',
                className: 'dt-input',
                value: draftTime,
                onChange: e => setDraftTime(e.target.value),
              })),
            h('label', { className: 'dt-field' },
              h('span', { className: 'dt-field-label' }, t('durationLabel')),
              h('input', {
                type: 'number',
                min: 5,
                max: 1440,
                step: 5,
                className: 'dt-input',
                placeholder: String(defaultDuration),
                value: draftDur,
                onChange: e => setDraftDur(e.target.value),
              }))),
          h('div', { className: 'dt-editor-grid' },
            h('input', {
              className: 'dt-input',
              placeholder: t('tagsPlaceholder'),
              value: draftTags,
              onChange: e => setDraftTags(e.target.value),
            }),
            h('input', {
              className: 'dt-input',
              placeholder: t('workspacePlaceholder'),
              value: draftWs,
              onChange: e => setDraftWs(e.target.value),
            })),
          h('div', { className: 'dt-row', style: { justifyContent: 'flex-end' } },
            h('button', { type: 'button', className: 'dt-btn', onClick: () => setEditing(false) }, t('cancel')),
            h('button', { type: 'submit', className: 'dt-btn dt-btn-primary' }, t('save'))))
        : null)
    }

    function ExportFlyout({
      open,
      anchorRect,
      onClose,
      store,
      dateKey,
      settings,
      format,
      onFormatChange,
      strikeStyle,
      onStrikeStyleChange,
      activeStatusFilter,
      activeTag,
      t,
    }) {
      const [filter, setFilter] = useState(activeStatusFilter || 'all')
      const [obsidianWriteMode, setObsidianWriteMode] = useState('append')
      const [icsMode, setIcsMode] = useState('vevent')
      const [autoSchedule, setAutoSchedule] = useState(false)
      const [preview, setPreview] = useState(null)
      const [busy, setBusy] = useState(false)

      useEffect(() => {
        if (open) {
          setFilter(activeStatusFilter || 'all')
          setPreview(null)
        }
      }, [open, activeStatusFilter])

      useEffect(() => {
        if (!open) return
        const onKey = (ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault()
            ev.stopPropagation()
            onClose()
          }
        }
        document.addEventListener('keydown', onKey, true)
        return () => document.removeEventListener('keydown', onKey, true)
      }, [open, onClose])

      if (!open) return null

      const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
      const vh = typeof window !== 'undefined' ? window.innerHeight : 768
      const cardW = Math.min(356, vw - 24)
      const estH = preview !== null ? 440 : 320
      const left = anchorRect
        ? Math.max(12, Math.min(anchorRect.right - cardW, vw - cardW - 12))
        : Math.max(12, vw - cardW - 20)
      const fitsBelow = anchorRect ? (anchorRect.bottom + 8 + estH <= vh - 12) : true
      const top = anchorRect
        ? (fitsBelow ? Math.max(12, anchorRect.bottom + 6) : Math.max(12, anchorRect.top - estH - 6))
        : 64

      const handleCopy = async () => {
        setBusy(true)
        try {
          const res = await store.copyListToClipboard({
            date: dateKey,
            format,
            strikeStyle,
            filter,
            ...(activeTag ? { tag: activeTag } : {}),
          })
          if (res?.plain !== undefined) setPreview(res.plain)
        } finally {
          setBusy(false)
        }
      }

      const handlePreview = async () => {
        if (preview !== null) {
          setPreview(null)
          return
        }
        setBusy(true)
        try {
          const res = await store.exportTasks({
            date: dateKey,
            format,
            strikeStyle,
            filter,
            ...(activeTag ? { tag: activeTag } : {}),
          })
          setPreview(res?.plain || '')
        } finally {
          setBusy(false)
        }
      }

      return h(Fragment, null,
        h('div', { className: 'dt-backdrop', 'data-window-drag-exclude': '', onClick: onClose }),
        h('div', {
          className: 'dt-root dt-export-popover',
          'data-window-drag-exclude': '',
          role: 'dialog',
          'aria-label': t('export.downloadMenu'),
          style: { left: `${left}px`, top: `${top}px` },
        },
        h('div', { className: 'dt-row dt-between' },
          h('strong', { style: { fontSize: '12.5px' } }, t('export.title')),
          h('button', {
            type: 'button',
            className: 'dt-btn dt-btn-ghost dt-btn-icon',
            title: t('close'),
            'aria-label': t('close'),
            onClick: onClose,
          }, h(SmallIcon, { kind: 'close', size: 14 }))),

        // Copy format & style section
        h('div', { className: 'dt-export-section' },
          h('span', { className: 'dt-subtle', style: { fontWeight: 600 } }, t('export.copySection')),
          h('div', { className: 'dt-export-grid' },
            h('select', {
              className: 'dt-select',
              'aria-label': t('settings.defaultCopyFormat'),
              value: format,
              onChange: e => { onFormatChange(e.target.value); setPreview(null) },
            },
            h('option', { value: 'bullets' }, t('export.format.bullets')),
            h('option', { value: 'numbered' }, t('export.format.numbered')),
            h('option', { value: 'checkboxes' }, t('export.format.checkboxes')),
            h('option', { value: 'standup' }, t('export.format.standup'))),

            h('select', {
              className: 'dt-select',
              'aria-label': t('settings.defaultCopyStyle'),
              value: strikeStyle,
              onChange: e => { onStrikeStyleChange(e.target.value); setPreview(null) },
            },
            h('option', { value: 'unicode' }, t('export.style.unicode')),
            h('option', { value: 'rich' }, t('export.style.rich')),
            h('option', { value: 'markdown' }, t('export.style.markdown')))),

          h('div', { className: 'dt-row dt-between', style: { gap: '6px' } },
            h('select', {
              className: 'dt-select',
              'aria-label': t('export.filterLabel'),
              value: filter,
              onChange: e => { setFilter(e.target.value); setPreview(null) },
            },
            h('option', { value: 'all' }, t('filter.all')),
            h('option', { value: 'open' }, t('filter.open')),
            h('option', { value: 'done' }, t('filter.done'))),
            h('div', { className: 'dt-row', style: { gap: '4px' } },
              h('button', {
                type: 'button',
                className: 'dt-btn dt-btn-xs',
                disabled: busy,
                onClick: handlePreview,
              }, t('export.preview')),
              h('button', {
                type: 'button',
                className: 'dt-btn dt-btn-primary dt-btn-xs',
                disabled: busy,
                onClick: handleCopy,
              }, h(SmallIcon, { kind: 'copy', size: 12 }), t('export.copy')))),

          preview !== null
            ? h('pre', { className: 'dt-preview' }, preview || t('export.copyEmpty'))
            : null),

        h('div', { className: 'dt-export-divider' }),

        // File & calendar export section
        h('div', { className: 'dt-export-section' },
          h('span', { className: 'dt-subtle', style: { fontWeight: 600 } }, t('export.downloadSection')),
          settings.obsidianVaultPath
            ? h('select', {
              className: 'dt-select',
              style: { width: '100%' },
              'aria-label': t('export.obsidianModeLabel'),
              value: obsidianWriteMode,
              onChange: e => setObsidianWriteMode(e.target.value),
            },
            h('option', { value: 'append' }, t('export.obsidianModeAppend')),
            h('option', { value: 'overwrite' }, t('export.obsidianModeOverwrite')))
            : null,
          h('div', { className: 'dt-row dt-row-wrap', style: { gap: '6px' } },
            h('button', {
              type: 'button',
              className: 'dt-btn dt-btn-xs',
              disabled: busy,
              onClick: () => { void store.downloadMarkdown(dateKey, filter, activeTag); onClose() },
            }, h(SmallIcon, { kind: 'download', size: 12 }), t('export.obsidianDownload')),
            settings.obsidianVaultPath
              ? h('button', {
                type: 'button',
                className: 'dt-btn dt-btn-xs',
                disabled: busy,
                onClick: () => { void store.saveToObsidian(dateKey, filter, obsidianWriteMode, activeTag); onClose() },
              }, t('export.obsidianSave'))
              : null),

          h('div', { className: 'dt-export-actions' },
            h('select', {
              className: 'dt-select',
              style: { width: '100%' },
              value: icsMode,
              onChange: e => setIcsMode(e.target.value),
            },
            h('option', { value: 'vevent' }, t('export.icsModeVevent')),
            h('option', { value: 'vtodo' }, t('export.icsModeVtodo'))),
            h('div', { className: 'dt-export-ics-row' },
              icsMode === 'vevent'
                ? h('label', { className: 'dt-row', style: { gap: '5px', fontSize: '11.5px', cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox',
                    checked: autoSchedule,
                    onChange: e => setAutoSchedule(e.target.checked),
                  }),
                  t('export.icsAuto'))
                : h('span', null),
              h('button', {
                type: 'button',
                className: 'dt-btn dt-btn-xs',
                disabled: busy,
                onClick: () => { void store.downloadIcs(dateKey, { mode: icsMode, filter, autoSchedule, tag: activeTag }); onClose() },
              }, h(SmallIcon, { kind: 'calendar', size: 12 }), t('export.icsDownload'))),
            h('span', { className: 'dt-subtle' }, t('export.yandexHint'))))))
    }

    function ChecklistSurface({
      store,
      state,
      dateKey,
      sessionId = null,
      compact = false,
      onDelegateTask = null,
      onOpenFullPage = null,
      t,
    }) {
      const [inputText, setInputText] = useState('')
      const [statusFilter, setStatusFilter] = useState('all')
      const [activeTag, setActiveTag] = useState('')
      const [dragId, setDragId] = useState(null)
      const [dragOverId, setDragOverId] = useState(null)
      const [copyFormat, setCopyFormat] = useState(state.settings.defaultCopyFormat || 'bullets')
      const [copyStyle, setCopyStyle] = useState(state.settings.defaultCopyStyle || 'unicode')
      const [exportOpen, setExportOpen] = useState(false)
      const [exportRect, setExportRect] = useState(null)
      const [copying, setCopying] = useState(false)
      const [copied, setCopied] = useState(false)
      const exportBtnRef = useRef(null)
      const copiedTimerRef = useRef(null)

      useEffect(() => {
        setCopyFormat(state.settings.defaultCopyFormat || 'bullets')
        setCopyStyle(state.settings.defaultCopyStyle || 'unicode')
      }, [state.settings.defaultCopyFormat, state.settings.defaultCopyStyle])

      useEffect(() => () => {
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      }, [])

      const closeExportMenu = useCallback(() => setExportOpen(false), [])

      const handleQuickCopy = async () => {
        setCopying(true)
        try {
          const res = await store.copyListToClipboard({
            date: dateKey,
            format: copyFormat,
            strikeStyle: copyStyle,
            filter: statusFilter,
            ...(activeTag ? { tag: activeTag } : {}),
          })
          if (res && (res.itemCount ?? 0) > 0) {
            setCopied(true)
            if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
            copiedTimerRef.current = setTimeout(() => setCopied(false), 1500)
          }
        } finally {
          setCopying(false)
        }
      }

      const toggleExportMenu = () => {
        if (exportOpen) {
          setExportOpen(false)
          return
        }
        const rect = exportBtnRef.current?.getBoundingClientRect
          ? exportBtnRef.current.getBoundingClientRect()
          : null
        setExportRect(rect)
        setExportOpen(true)
      }

      useEffect(() => {
        const releaseStyles = acquireStyles()
        if (store.generation && !state.dayByDate[dateKey]) {
          void store.loadDay(dateKey)
        }
        return releaseStyles
      }, [dateKey])

      const day = state.dayByDate[dateKey] ?? {
        dateKey,
        revision: 0,
        counts: { total: 0, open: 0, done: 0, highPriorityOpen: 0 },
        items: [],
        rolloverCandidate: null,
      }

      const displayedItems = useMemo(() => {
        let list = [...(day.items || [])]
        if (statusFilter === 'open') list = list.filter(i => i.status === 'open')
        else if (statusFilter === 'done') list = list.filter(i => i.status === 'done')
        if (activeTag) list = list.filter(i => (i.tags || []).includes(activeTag))
        if (state.settings.completedPlacement === 'bottom' && statusFilter === 'all') {
          list.sort((a, b) => {
            if (a.status !== b.status) return a.status === 'done' ? 1 : -1
            return a.order - b.order
          })
        }
        return list
      }, [day.items, statusFilter, activeTag, state.settings.completedPlacement])

      const dayTags = useMemo(() => {
        const set = new Set()
        for (const item of day.items || []) {
          for (const tag of item.tags || []) set.add(tag)
        }
        return [...set].sort()
      }, [day.items])

      const submitAdd = async (e) => {
        if (e) e.preventDefault()
        if (!inputText.trim()) return
        const res = await store.addFromText(dateKey, inputText, sessionId)
        if (res) setInputText('')
      }

      const handlePaste = async (e) => {
        const pasted = e.clipboardData?.getData('text')
        if (pasted && pasted.includes('\n')) {
          e.preventDefault()
          const combined = inputText.trim() ? `${inputText}\n${pasted}` : pasted
          const res = await store.addFromText(dateKey, combined, sessionId)
          if (res) setInputText('')
        }
      }

      const moveByDelta = (itemId, delta) => {
        const ids = (day.items || []).map(i => i.id)
        const idx = ids.indexOf(itemId)
        const targetIdx = idx + delta
        if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return
        const next = [...ids]
        const [moved] = next.splice(idx, 1)
        next.splice(targetIdx, 0, moved)
        void store.reorderTasks(dateKey, next)
      }

      const handleDrop = (targetId) => {
        if (!dragId || dragId === targetId) {
          setDragId(null)
          setDragOverId(null)
          return
        }
        const ids = (day.items || []).map(i => i.id)
        const fromIdx = ids.indexOf(dragId)
        const toIdx = ids.indexOf(targetId)
        if (fromIdx >= 0 && toIdx >= 0) {
          const next = [...ids]
          const [moved] = next.splice(fromIdx, 1)
          next.splice(toIdx, 0, moved)
          void store.reorderTasks(dateKey, next)
        }
        setDragId(null)
        setDragOverId(null)
      }

      const handleDragEnd = () => {
        setDragId(null)
        setDragOverId(null)
      }

      const canReorder = statusFilter === 'all' && !activeTag && state.settings.completedPlacement !== 'bottom'
      const pct = day.counts.total > 0 ? Math.round((day.counts.done / day.counts.total) * 100) : 0

      return h(Fragment, null,
        // Date Navigation Row
        h('div', { className: 'dt-datebar' },
          h('div', { className: 'dt-date-nav' },
            h('button', {
              type: 'button',
              className: 'dt-btn dt-btn-ghost dt-btn-icon',
              title: t('prevDay'),
              'aria-label': t('prevDay'),
              onClick: () => store.selectDate(shiftDate(dateKey, -1)),
            }, h(SmallIcon, { kind: 'prev' })),
            h('span', { className: 'dt-date-label' }, formatHumanDate(dateKey, state.today, t)),
            h('button', {
              type: 'button',
              className: 'dt-btn dt-btn-ghost dt-btn-icon',
              title: t('nextDay'),
              'aria-label': t('nextDay'),
              onClick: () => store.selectDate(shiftDate(dateKey, 1)),
            }, h(SmallIcon, { kind: 'next' }))),

          h('div', { className: 'dt-row', style: { gap: '4px' } },
            dateKey !== state.today
              ? h('button', {
                type: 'button',
                className: 'dt-btn dt-btn-xs',
                onClick: () => store.selectDate(state.today),
              }, t('today'))
              : null,
            h('input', {
              type: 'date',
              className: 'dt-date-input',
              'aria-label': t('pickDate'),
              value: dateKey,
              onChange: e => { if (e.target.value) store.selectDate(e.target.value) },
            }),
            onOpenFullPage
              ? h('button', {
                type: 'button',
                className: 'dt-btn dt-btn-ghost dt-btn-icon',
                title: t('openFullPage'),
                'aria-label': t('openFullPage'),
                onClick: onOpenFullPage,
              }, h(SmallIcon, { kind: 'expand' }))
              : null)),

        // Progress Bar + Live Indicator
        h('div', { className: 'dt-progress-wrap' },
          h('div', { className: 'dt-progress-track', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 },
            h('div', { className: 'dt-progress-fill', style: { width: `${pct}%` } })),
          h('span', { className: 'dt-progress-num' }, t('progress', { done: day.counts.done, total: day.counts.total })),
          h('span', {
            className: `dt-status-dot${state.streamConnected ? '' : ' dt-status-dot-off'}`,
            title: state.streamConnected ? t('toast.live') : t('toast.offline'),
          })),

        // Morning Rollover Banner (multi-day aware, default move + optional copy + dismiss)
        day.rolloverCandidate
          ? h('div', { className: 'dt-rollover' },
            h('span', null, (day.rolloverCandidate.fromDates?.length ?? 1) > 1
              ? t('rollover.bannerMulti', {
                count: day.rolloverCandidate.count,
                days: day.rolloverCandidate.fromDates.length,
              })
              : t('rollover.banner', {
                count: day.rolloverCandidate.count,
                date: day.rolloverCandidate.fromDate,
              })),
            h('div', { className: 'dt-row', style: { gap: '4px' } },
              h('button', {
                type: 'button',
                className: 'dt-btn dt-btn-primary dt-btn-xs',
                onClick: () => void store.rollover(undefined, dateKey, 'move'),
              }, t('rollover.move')),
              h('button', {
                type: 'button',
                className: 'dt-btn dt-btn-xs',
                onClick: () => void store.rollover(undefined, dateKey, 'copy'),
              }, t('rollover.copy')),
              h('button', {
                type: 'button',
                className: 'dt-btn dt-btn-ghost dt-btn-icon-xs',
                title: t('rollover.dismiss'),
                'aria-label': t('rollover.dismiss'),
                onClick: () => void store.dismissRollover(dateKey),
              }, h(SmallIcon, { kind: 'close', size: 12 }))))
          : null,

        // Quick Add Input (Enter to submit, multi-line paste supported — no redundant Add button)
        h('form', { className: 'dt-add-form', onSubmit: submitAdd },
          h('input', {
            className: 'dt-input',
            placeholder: t('addPlaceholder'),
            'aria-label': t('addPlaceholder'),
            value: inputText,
            onChange: e => setInputText(e.target.value),
            onPaste: handlePaste,
          })),

        // Filter Pills (left) + Compact Copy & Export Icon Actions (right)
        h('div', { className: 'dt-toolbar' },
          h('div', { className: 'dt-toolbar-filters' },
            ...['all', 'open', 'done'].map(kind => h('button', {
              key: kind,
              type: 'button',
              className: 'dt-pill',
              'aria-pressed': statusFilter === kind,
              onClick: () => setStatusFilter(kind),
            }, `${t(`filter.${kind}`)}${kind === 'all' ? ` (${day.counts.total})` : kind === 'open' ? ` (${day.counts.open})` : ` (${day.counts.done})`}`)),
            ...dayTags.map(tag => h('button', {
              key: `tag-${tag}`,
              type: 'button',
              className: 'dt-pill',
              'aria-pressed': activeTag === tag,
              onClick: () => setActiveTag(cur => (cur === tag ? '' : tag)),
            }, `#${tag}`))),

          h('div', { className: 'dt-toolbar-actions' },
            h('button', {
              type: 'button',
              className: `dt-btn dt-btn-ghost dt-btn-icon${copied ? ' dt-btn-icon-copied' : ''}`,
              disabled: copying,
              title: t('export.copyList', {
                format: t(`export.format.${copyFormat}`),
                style: t(`export.style.${copyStyle}`),
              }),
              'aria-label': t('export.copyList', {
                format: t(`export.format.${copyFormat}`),
                style: t(`export.style.${copyStyle}`),
              }),
              onClick: handleQuickCopy,
            }, h(SmallIcon, { kind: copied ? 'check' : 'copy', size: 14 })),
            h('button', {
              ref: exportBtnRef,
              type: 'button',
              className: `dt-btn dt-btn-ghost dt-btn-icon${exportOpen ? ' dt-btn-icon-active' : ''}`,
              title: t('export.downloadMenu'),
              'aria-label': t('export.downloadMenu'),
              'aria-haspopup': 'dialog',
              'aria-expanded': exportOpen,
              onClick: toggleExportMenu,
            }, h(SmallIcon, { kind: 'download', size: 14 })))),

        // Anchored Export & Format Popover (only mounted when open)
        h(ExportFlyout, {
          open: exportOpen,
          anchorRect: exportRect,
          onClose: closeExportMenu,
          store,
          dateKey,
          settings: state.settings,
          format: copyFormat,
          onFormatChange: setCopyFormat,
          strikeStyle: copyStyle,
          onStrikeStyleChange: setCopyStyle,
          activeStatusFilter: statusFilter,
          activeTag,
          t,
        }),

        // Error Banner
        state.error
          ? h('div', { role: 'alert', className: 'dt-subtle', style: { color: 'var(--dsw-alias-state-error-primary)' } }, state.error)
          : null,

        // Task List
        displayedItems.length === 0
          ? h('div', { className: 'dt-empty' },
            h('strong', null, t('emptyDay')),
            h('span', { className: 'dt-subtle', style: { maxWidth: '340px' } }, t('emptyDayHint')))
          : h('ul', { className: 'dt-list' },
            ...displayedItems.map(item => h(TaskRow, {
              key: item.id,
              item,
              dateKey,
              todayKey: state.today,
              compact,
              defaultDuration: state.settings.defaultSlotDurationMin || 45,
              sessionNav: state.sessionNav,
              onToggle: it => void store.toggleTask(dateKey, it),
              onEdit: (id, patch) => store.editTask(dateKey, id, patch),
              onDelete: it => void store.deleteTask(dateKey, it),
              onMoveUp: canReorder ? id => moveByDelta(id, -1) : null,
              onMoveDown: canReorder ? id => moveByDelta(id, 1) : null,
              onCopyToToday: dateKey !== state.today ? it => void store.copyOrMoveToDate(dateKey, state.today, it, true) : null,
              onDelegateTask,
              onDragStart: id => setDragId(id),
              onDragOver: id => setDragOverId(id),
              onDrop: handleDrop,
              onDragEnd: handleDragEnd,
              canDrag: canReorder,
              isDragging: dragId === item.id,
              isDragOver: dragOverId === item.id && dragId !== item.id,
              t,
            }))))
    }

    function HistorySidebar({ store, state, t }) {
      const [searchInput, setSearchInput] = useState(state.search.query)
      const searchTimer = useRef(null)

      useEffect(() => () => {
        if (searchTimer.current) {
          clearTimeout(searchTimer.current)
          searchTimer.current = null
        }
      }, [])

      const monthDays = state.daysByMonth[state.monthKey] || []
      const summaryByDate = useMemo(() => {
        const map = new Map()
        for (const entry of monthDays) map.set(entry.dateKey, entry)
        return map
      }, [monthDays])

      const cells = useMemo(() => buildMonthGrid(state.monthKey), [state.monthKey])
      const weekdays = String(t('weekdays')).split(',')

      const handleSearchChange = (value) => {
        setSearchInput(value)
        if (searchTimer.current) clearTimeout(searchTimer.current)
        searchTimer.current = setTimeout(() => {
          void store.runSearch({ query: value })
        }, 180)
      }

      return h('aside', { style: { display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 } },
        // Monthly Calendar Card
        h('section', { className: 'dt-card' },
          h('div', { className: 'dt-cal-head' },
            h('button', {
              type: 'button',
              className: 'dt-btn dt-btn-ghost dt-btn-icon',
              title: t('history.prevMonth'),
              'aria-label': t('history.prevMonth'),
              onClick: () => store.setMonth(shiftMonth(state.monthKey, -1)),
            }, h(SmallIcon, { kind: 'prev' })),
            h('span', { className: 'dt-cal-title' }, formatMonthTitle(state.monthKey, t)),
            h('div', { className: 'dt-row', style: { gap: '2px' } },
              state.monthKey !== state.today.slice(0, 7)
                ? h('button', {
                  type: 'button',
                  className: 'dt-btn dt-btn-ghost dt-btn-xs',
                  onClick: () => store.selectDate(state.today),
                }, t('history.jumpToday'))
                : null,
              h('button', {
                type: 'button',
                className: 'dt-btn dt-btn-ghost dt-btn-icon',
                title: t('history.nextMonth'),
                'aria-label': t('history.nextMonth'),
                onClick: () => store.setMonth(shiftMonth(state.monthKey, 1)),
              }, h(SmallIcon, { kind: 'next' })))),

          h('div', { className: 'dt-cal-weekdays' },
            ...weekdays.map(wd => h('div', { key: wd, className: 'dt-cal-wd' }, wd))),

          h('div', { className: 'dt-cal-grid' },
            ...cells.map((cellDate, idx) => {
              if (!cellDate) return h('div', { key: `pad-${idx}` })
              const summary = summaryByDate.get(cellDate)
              const isSelected = cellDate === state.selectedDate
              const isToday = cellDate === state.today
              const dayNum = Number(cellDate.slice(-2))
              const allDone = summary && summary.total > 0 && summary.open === 0
              const cls = [
                'dt-cal-day',
                isToday ? 'dt-cal-day-today' : '',
                isSelected ? 'dt-cal-day-selected' : '',
              ].filter(Boolean).join(' ')
              return h('button', {
                key: cellDate,
                type: 'button',
                className: cls,
                title: summary ? `${cellDate} (${summary.done}/${summary.total})` : cellDate,
                'aria-pressed': isSelected,
                onClick: () => store.selectDate(cellDate),
              },
              h('span', null, String(dayNum)),
              summary && summary.total > 0
                ? h('span', { className: `dt-cal-dot${allDone ? ' dt-cal-dot-done' : ''}` })
                : null)
            })),

          h('div', { className: 'dt-row dt-between dt-subtle' },
            h('span', null, t('history.totalDays', { count: state.historyMeta.totalDays })),
            state.historyMeta.oldestDateKey
              ? h('span', null, `${state.historyMeta.oldestDateKey} → ${state.historyMeta.newestDateKey || state.today}`)
              : null)),

        // Cross-History Search & Global Tags Card
        h('section', { className: 'dt-card' },
          h('strong', { style: { fontSize: '13px' } }, t('history.title')),
          h('input', {
            type: 'search',
            className: 'dt-input',
            placeholder: t('history.searchPlaceholder'),
            'aria-label': t('history.searchPlaceholder'),
            value: searchInput,
            onChange: e => handleSearchChange(e.target.value),
          }),
          state.historyMeta.tags.length > 0
            ? h('div', { className: 'dt-row dt-row-wrap', style: { gap: '4px' } },
              ...state.historyMeta.tags.slice(0, 14).map(entry => h('button', {
                key: entry.tag,
                type: 'button',
                className: 'dt-pill',
                'aria-pressed': state.search.tag === entry.tag,
                onClick: () => void store.runSearch({
                  tag: state.search.tag === entry.tag ? '' : entry.tag,
                }),
              }, `#${entry.tag} · ${entry.count}`)),
              state.search.tag
                ? h('button', {
                  type: 'button',
                  className: 'dt-btn dt-btn-ghost dt-btn-xs',
                  onClick: () => void store.runSearch({ tag: '' }),
                }, t('history.clearTag'))
                : null)
            : null,

          (state.search.query.trim() || state.search.tag)
            ? h(Fragment, null,
              h('div', { className: 'dt-subtle' },
                state.search.loading
                  ? t('history.searching')
                  : t('history.matches', { total: state.search.total })),
              state.search.items.length === 0 && !state.search.loading
                ? h('div', { className: 'dt-subtle' }, t('history.noMatches'))
                : h('div', { className: 'dt-search-list' },
                  ...state.search.items.map(hit => h('div', { key: `${hit.dateKey}-${hit.item.id}`, className: 'dt-search-hit' },
                    h('button', {
                      type: 'button',
                      className: 'dt-search-hit-btn',
                      onClick: () => store.selectDate(hit.dateKey),
                    },
                    h('span', {
                      className: `dt-search-hit-title${hit.item.status === 'done' ? ' dt-search-hit-done' : ''}`,
                    }, hit.item.title),
                    h('span', { className: 'dt-subtle' }, `${hit.dateKey} · #${hit.index}`)),
                    hit.dateKey !== state.today
                      ? h('button', {
                        type: 'button',
                        className: 'dt-btn dt-btn-ghost dt-btn-xs',
                        onClick: () => void store.copyOrMoveToDate(hit.dateKey, state.today, hit.item, true),
                      }, t('copyToToday'))
                      : null))))
            : null))
    }

