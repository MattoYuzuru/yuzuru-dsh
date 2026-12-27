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

    return {
      inject: ['slots', 'locale', 'remote'],
      apply(ctx) {
        ctx.effect(() => acquireStyles(), 'swarm: styles')
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'swarm: locale')
        const t = ctx.locale.bind(NS)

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
            openFullPage()
          }
        }

        const openSession = (sessionId) => {
          if (!sessionId) return
          const uiWs = getService(ctx, 'uiWorkspace')
          if (uiWs && typeof uiWs.selectSession === 'function') {
            uiWs.selectSession(sessionId)
            return
          }
          const sessions = getService(ctx, 'sessions')
          if (sessions && typeof sessions.select === 'function') {
            sessions.select(sessionId)
          }
        }

        const store = new SwarmStore({
          t,
          onUiEvent: (frame) => {
            if (frame?.type === 'ui.openSwarm') {
              openInRightbar(frame.payload?.sessionId)
            }
          },
        })
        store.start(sinks => followEvents(ctx, sinks))
        ctx.effect(() => () => {
          removeStyleElement()
          return store.dispose()
        }, 'swarm: store lifecycle')

        // 1. Left Sidebar Entry + Full Page (`sidebar.panellist` order 17)
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({ store, onOpenSession: openSession }),
        }, SwarmMainPage))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 17,
          locale: NS,
          label: () => t('panel.label'),
        }, SwarmSidebarIcon))

        // 2. Right Dock Panel Tab + Guide Entry
        bindOptionalClientService(ctx, 'sidebarRightTabs', 'swarm: rightbar tab type', (targetCtx) => {
          const tabs = getService(targetCtx, 'sidebarRightTabs')
          if (!tabs || typeof tabs.register !== 'function') return () => {}
          return tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'extension',
            title: () => t('title'),
            guide: [{
              id: 'swarm',
              commandId: 'swarm.open',
              order: 37,
              title: () => t('guide.title'),
              description: () => t('guide.description'),
              icon: SwarmSidebarIcon,
            }],
          })
        })

        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          locale: NS,
          inject: sessionId => ({ store, sessionId, onOpenSession: openSession }),
        }, SwarmRightTab))

        ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: TAB_ID,
          locale: NS,
          inject: () => ({ store }),
        }, SwarmTabTitle))

        // 3. Session Header Utility Trigger + Floating Popover (`shell.overlay` order 58)
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'swarm-trigger',
          order: -6,
          locale: NS,
          inject: sessionId => ({ store, sessionId }),
        }, SwarmHeaderTrigger))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'swarm-popover',
          order: 58,
          locale: NS,
          inject: () => ({ store, openInRightbar, openFullPage }),
        }, SwarmQuickPopover))

        // 4. Toast Overlay (`shell.overlay` order 98)
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'swarm-toast',
          order: 98,
          locale: NS,
          inject: () => ({ store }),
        }, SwarmToast))

        // 5. Settings (`plugins.bundle.config` + `settings.section` order 49)
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PKG_NAME,
          locale: NS,
          inject: () => ({ store }),
        }, SwarmSettingsPage))

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: PANEL_ID,
          order: 49,
          locale: NS,
          label: () => t('title'),
          inject: () => ({ store }),
        }, SwarmSettingsPage))

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: PANEL_ID,
          inline: true,
        }, SwarmSidebarIcon))

        // 6. Keyboard Shortcut (`Cmd+Shift+M` / `Ctrl+Shift+M`)
        bindOptionalClientService(ctx, 'shortcuts', 'swarm: shortcut', (targetCtx) => {
          const shortcuts = getService(targetCtx, 'shortcuts')
          if (!shortcuts || typeof shortcuts.register !== 'function') return () => {}
          return shortcuts.register({
            id: 'swarm.open',
            label: () => t('shortcut.label'),
            aliases: ['swarm', 'board', 'agents', 'рой', 'доска'],
            defaults: {
              'desktop:macos': { code: 'KeyM', modifiers: ['primary', 'shift'] },
              'desktop:windows': { code: 'KeyM', modifiers: ['primary', 'shift'] },
              'desktop:linux': { code: 'KeyM', modifiers: ['primary', 'shift'] },
              'web:macos': { code: 'KeyM', modifiers: ['primary', 'alt'] },
              'web:windows': { code: 'KeyM', modifiers: ['primary', 'alt'] },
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
        })
      },
    }
