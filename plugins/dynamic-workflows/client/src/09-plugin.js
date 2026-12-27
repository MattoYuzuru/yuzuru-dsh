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
        ctx.effect(() => acquireStyles(), 'dynamic-workflows: styles')
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'dynamic-workflows: locale')
        const t = ctx.locale.bind(NS)

        const store = new WorkflowsStore({ t })
        store.start(sinks => followEvents(ctx, sinks))
        ctx.effect(() => () => {
          removeStyleElement()
          return store.dispose()
        }, 'dynamic-workflows: store lifecycle')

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

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({ store }),
        }, WorkflowsMainPage))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 16,
          locale: NS,
          label: () => t('panel.label'),
        }, WorkflowsSidebarIcon))

        const registerRightbarTab = (targetCtx) => {
          const tabs = getService(targetCtx, 'sidebarRightTabs')
          if (!tabs || typeof tabs.register !== 'function') return () => {}
          return tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'extension',
            title: () => t('title'),
            guide: [{
              id: 'dynamic-workflows',
              commandId: 'dshWorkflows.open',
              order: 36,
              title: () => t('guide.title'),
              description: () => t('guide.description'),
              icon: WorkflowsSidebarIcon,
            }],
          })
        }
        bindOptionalClientService(ctx, 'sidebarRightTabs', 'dynamic-workflows: rightbar tab', registerRightbarTab)

        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          locale: NS,
          inject: sessionId => ({
            store,
            sessionId,
            onOpenFullPage: openFullPage,
          }),
        }, WorkflowsRightTab))

        ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: TAB_ID,
          locale: NS,
          inject: () => ({ store }),
        }, WorkflowsTabTitle))

        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'dynamic-workflows-trigger',
          order: -3,
          locale: NS,
          inject: sessionId => ({ store, sessionId }),
        }, SessionHeaderTrigger))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dynamic-workflows-popover',
          order: 57,
          locale: NS,
          inject: () => ({ store, openInRightbar, openFullPage }),
        }, QuickWorkflowsPopover))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dynamic-workflows-toast',
          order: 97,
          locale: NS,
          inject: () => ({ store }),
        }, WorkflowsToast))

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dynamic-workflows',
          order: 48,
          locale: NS,
          label: () => t('settings.navLabel'),
          inject: () => ({ store }),
        }, WorkflowsSettingsPage))

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'dynamic-workflows',
          locale: NS,
        }, WorkflowsSettingsIcon))

        const registerShortcut = (targetCtx) => {
          const shortcuts = getService(targetCtx, 'shortcuts')
          if (!shortcuts || typeof shortcuts.register !== 'function') return () => {}
          return shortcuts.register({
            id: 'dshWorkflows.open',
            label: () => t('shortcut.label'),
            aliases: ['dynamic workflows', 'workflows', 'run workflow', 'воркфлоу', 'динамические воркфлоу'],
            defaults: {
              'desktop:macos': { code: 'KeyY', modifiers: ['primary', 'shift'] },
              'desktop:windows': { code: 'KeyY', modifiers: ['primary', 'shift'] },
              'desktop:linux': { code: 'KeyY', modifiers: ['primary', 'shift'] },
              'web:macos': { code: 'KeyY', modifiers: ['primary', 'alt'] },
              'web:windows': { code: 'KeyY', modifiers: ['primary', 'alt'] },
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
        bindOptionalClientService(ctx, 'shortcuts', 'dynamic-workflows: shortcut', registerShortcut)
      },
    }
