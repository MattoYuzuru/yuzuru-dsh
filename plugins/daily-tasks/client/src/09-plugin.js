    // -------------------------------------------------------------------------
    // Cordis 4.1.0 Safe Service Access & Structural Fingerprinting
    // -------------------------------------------------------------------------

    function getService(targetCtx, name) {
      if (!targetCtx) return undefined
      if (typeof targetCtx.get === 'function') return targetCtx.get(name)
      return targetCtx[name]
    }

    function bindOptionalClientService(ctx, serviceName, label, bindFn) {
      if (!ctx) return
      const hasRealCordisInject = typeof ctx.inject === 'function' && ctx.fiber !== undefined
      if (hasRealCordisInject) {
        try {
          ctx.inject([serviceName], (childCtx) => {
            childCtx.effect(() => bindFn(childCtx), label)
          })
        } catch {}
        return
      }
      if (getService(ctx, serviceName)) {
        ctx.effect(() => bindFn(ctx), label)
      } else if (typeof ctx.inject === 'function') {
        try {
          ctx.inject([serviceName], (childCtx) => {
            childCtx.effect(() => bindFn(childCtx), label)
          })
        } catch {}
      }
    }

    /**
     * Compute a streaming-immune structural fingerprint of `sessionNav` inputs:
     *  - `canStartSession`
     *  - workspaces: ONLY `(workspaceId, title, path, sessionIds)` (ignores ephemeral activity/state/updatedAt)
     *  - sessions: ONLY `(id, cwd)` (ignores streaming tokens, status, displayTitle, updatedAt)
     * Guarantees 0 store updates / 0 React re-renders during active LLM streaming while keeping
     * workspace tooltips 100% accurate.
     */
    function computeSessionNavFingerprint(canStartSession, sessionsSnap, workspacesSnap) {
      const wsItems = Array.isArray(workspacesSnap?.items) ? workspacesSnap.items : []
      const wsSig = wsItems
        .map(w => `${w.workspaceId ?? ''}\x1f${w.title ?? ''}\x1f${w.path ?? ''}\x1f${Array.isArray(w.sessionIds) ? w.sessionIds.join(',') : ''}`)
        .join('\x1e')
      const byId = sessionsSnap?.byId && typeof sessionsSnap.byId === 'object' ? sessionsSnap.byId : null
      let sessSig = ''
      if (byId) {
        const ids = Object.keys(byId).sort()
        const parts = []
        for (let i = 0; i < ids.length; i += 1) {
          const id = ids[i]
          const cwd = byId[id]?.cwd ?? ''
          parts.push(`${id}\x1f${cwd}`)
        }
        sessSig = parts.join('\x1e')
      }
      return `${canStartSession ? '1' : '0'}|${wsSig}|${sessSig}`
    }

    // -------------------------------------------------------------------------
    // Cordis Client Plugin Export
    // -------------------------------------------------------------------------

    return {
      inject: ['slots', 'locale', 'remote'],
      apply(ctx) {
        ctx.effect(() => acquireStyles(), 'daily-tasks: styles')
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'daily-tasks: locale')
        const t = ctx.locale.bind(NS)

        const store = new DailyTasksStore({ t })
        store.start(sinks => followEvents(ctx, sinks))
        ctx.effect(() => () => {
          removeStyleElement()
          return store.dispose()
        }, 'daily-tasks: store lifecycle')

        const openFullPage = () => {
          const layout = getService(ctx, 'layout')
          if (layout && typeof layout.selectPanel === 'function') {
            layout.selectPanel(PANEL_ID)
          }
        }

        const openInRightbar = (sessionId) => {
          const sr = getService(ctx, 'sidebarRight')
          if (!sr) {
            openFullPage()
            return
          }
          try {
            if (sessionId && typeof sr.openTabIn === 'function') {
              sr.openTabIn(sessionId, TAB_KIND)
            } else if (typeof sr.openTab === 'function') {
              sr.openTab(TAB_KIND)
            } else {
              openFullPage()
            }
          } catch {
            // No active session mounted (e.g. Hero screen) -> open full planner instead.
            openFullPage()
          }
        }

        // Reactive Phase 2 task delegation: bind `uiWorkspace`, `sessions`, and `workspaces`
        // safely via Cordis `getService` / `ctx.inject` with streaming-immune memoization.
        let liveUiWorkspace = getService(ctx, 'uiWorkspace') ?? null
        let liveSessions = getService(ctx, 'sessions') ?? null
        let liveWorkspaces = getService(ctx, 'workspaces') ?? null
        let lastSessionNavFingerprint = ''

        const readLiveSessionNav = () => {
          const uiWs = liveUiWorkspace ?? getService(ctx, 'uiWorkspace') ?? null
          const sess = liveSessions ?? getService(ctx, 'sessions') ?? null
          const ws = liveWorkspaces ?? getService(ctx, 'workspaces') ?? null
          return {
            uiWs,
            canStartSession: Boolean(uiWs && typeof uiWs.startSession === 'function'),
            sessionsSnap: typeof sess?.list?.getSnapshot === 'function' ? sess.list.getSnapshot() : null,
            workspacesSnap: typeof ws?.list?.getSnapshot === 'function' ? ws.list.getSnapshot() : null,
          }
        }

        const syncSessionNav = () => {
          if (store.disposed) return
          const { canStartSession, sessionsSnap, workspacesSnap } = readLiveSessionNav()
          const fp = computeSessionNavFingerprint(canStartSession, sessionsSnap, workspacesSnap)
          if (fp === lastSessionNavFingerprint) return
          lastSessionNavFingerprint = fp
          store.setState(prev => ({
            ...prev,
            sessionNav: { canStartSession, sessionsSnap, workspacesSnap },
          }))
        }

        const bindUiWorkspace = (targetCtx) => {
          const uiWs = getService(targetCtx, 'uiWorkspace') ?? null
          if (!uiWs || typeof uiWs.startSession !== 'function') return () => {}
          liveUiWorkspace = uiWs
          syncSessionNav()
          return () => {
            if (liveUiWorkspace === uiWs) liveUiWorkspace = null
            syncSessionNav()
          }
        }

        const bindSessionsFeed = (targetCtx) => {
          const sess = getService(targetCtx, 'sessions') ?? null
          if (!sess?.list) return () => {}
          liveSessions = sess
          syncSessionNav()
          const off = typeof sess.list.subscribe === 'function'
            ? sess.list.subscribe(() => syncSessionNav())
            : () => {}
          return () => {
            try { off?.() } catch {}
            if (liveSessions === sess) liveSessions = null
            syncSessionNav()
          }
        }

        const bindWorkspacesFeed = (targetCtx) => {
          const ws = getService(targetCtx, 'workspaces') ?? null
          if (!ws?.list) return () => {}
          liveWorkspaces = ws
          syncSessionNav()
          const off = typeof ws.list.subscribe === 'function'
            ? ws.list.subscribe(() => syncSessionNav())
            : () => {}
          return () => {
            try { off?.() } catch {}
            if (liveWorkspaces === ws) liveWorkspaces = null
            syncSessionNav()
          }
        }

        bindOptionalClientService(ctx, 'uiWorkspace', 'daily-tasks: uiWorkspace', bindUiWorkspace)
        bindOptionalClientService(ctx, 'sessions', 'daily-tasks: sessions feed', bindSessionsFeed)
        bindOptionalClientService(ctx, 'workspaces', 'daily-tasks: workspaces feed', bindWorkspacesFeed)

        const delegateTaskToNewChat = async (dateKey, item) => {
          if (!item) return
          const prompt = buildDelegationPrompt(dateKey, item, t)
          const live = readLiveSessionNav()
          const uiWorkspace = live.uiWs
          if (!uiWorkspace || typeof uiWorkspace.startSession !== 'function') {
            const copied = await writeBrowserClipboard(prompt, null)
            store.showToast(copied ? 'info' : 'error', copied ? t('delegate.copiedFallback') : t('delegate.unavailable'))
            return
          }
          const targetWs = resolveTargetWorkspace(item, {
            canStartSession: live.canStartSession,
            sessionsSnap: live.sessionsSnap,
            workspacesSnap: live.workspacesSnap,
          })
          try {
            uiWorkspace.startSession(targetWs?.workspaceId, {
              prompt,
              whenDraftExists: 'replace',
            })
          } catch (error) {
            store.showToast('error', error?.message || t('delegate.unavailable'))
          }
        }

        // 1. Left Global Sidebar Entry + Full Main Planner Page (available everywhere including Hero)
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({
            store,
            onDelegateTask: delegateTaskToNewChat,
          }),
        }, DailyTasksMainPage))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 15,
          locale: NS,
          label: () => t('panel.label'),
        }, DailyTasksSidebarIcon))

        // 2. Right Dock Panel Tab + Guide Entry (when sidebarRightTabs is mounted)
        const registerRightbarTab = (targetCtx) => {
          const tabs = getService(targetCtx, 'sidebarRightTabs')
          if (!tabs || typeof tabs.register !== 'function') return () => {}
          return tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'extension',
            title: () => t('title'),
            guide: [{
              id: 'daily-tasks',
              commandId: 'dailyTasks.open',
              order: 35,
              title: () => t('guide.title'),
              description: () => t('guide.description'),
              icon: DailyTasksSidebarIcon,
            }],
          })
        }

        bindOptionalClientService(ctx, 'sidebarRightTabs', 'daily-tasks: rightbar tab type', registerRightbarTab)

        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          locale: NS,
          inject: sessionId => ({
            store,
            sessionId,
            onDelegateTask: delegateTaskToNewChat,
            onOpenFullPage: openFullPage,
          }),
        }, DailyTasksRightTab))

        ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: TAB_ID,
          locale: NS,
          inject: () => ({ store }),
        }, DailyTasksTabTitle))

        // 3. Session Header Utility Trigger + Floating Quick Popover
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'daily-tasks-trigger',
          order: -4,
          locale: NS,
          inject: sessionId => ({ store, sessionId }),
        }, SessionHeaderTrigger))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'daily-tasks-popover',
          order: 55,
          locale: NS,
          inject: () => ({ store, openInRightbar, openFullPage }),
        }, QuickTasksPopover))

        // 4. Global Undo / Status Toast
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'daily-tasks-toast',
          order: 90,
          locale: NS,
          inject: () => ({ store }),
        }, DailyTasksToast))

        // 5. Plugin Preferences inside Plugins → Daily Tasks
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PKG_NAME,
          locale: NS,
          inject: () => ({ store }),
        }, DailyTasksSettingsPage))

        // 6. Configurable Global Keyboard Shortcut (Settings → Shortcuts)
        const registerShortcut = (targetCtx) => {
          const shortcuts = getService(targetCtx, 'shortcuts')
          if (!shortcuts || typeof shortcuts.register !== 'function') return () => {}
          return shortcuts.register({
            id: 'dailyTasks.open',
            label: () => t('shortcut.label'),
            aliases: ['daily plan', 'daily tasks', 'todo', 'checklist', 'план дня', 'чек-лист', 'задачи на день'],
            defaults: {
              'desktop:macos': { code: 'KeyD', modifiers: ['primary', 'shift'] },
              'desktop:windows': { code: 'KeyD', modifiers: ['primary', 'shift'] },
              'desktop:linux': { code: 'KeyD', modifiers: ['primary', 'shift'] },
              'web:macos': { code: 'KeyD', modifiers: ['primary', 'alt'] },
              'web:windows': { code: 'KeyD', modifiers: ['primary', 'alt'] },
            },
            regions: ['page', 'editable', 'terminal'],
            modals: [],
            resolve: ({ target: element }) => ({
              status: 'handled',
              run: () => {
                const sr = getService(targetCtx, 'sidebarRight') ?? getService(ctx, 'sidebarRight')
                const target = sr?.commandTarget?.(element)
                if (target && typeof sr.openTabFromTarget === 'function') {
                  sr.openTabFromTarget(TAB_KIND, target)
                  return
                }
                openFullPage()
              },
            }),
          })
        }

        bindOptionalClientService(ctx, 'shortcuts', 'daily-tasks: shortcut', registerShortcut)
      },
    }
