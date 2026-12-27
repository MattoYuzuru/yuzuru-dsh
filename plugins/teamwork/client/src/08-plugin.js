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
        ctx.effect(() => acquireStyles(), 'teamwork: styles')
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'teamwork: locale')
        const t = ctx.locale.bind(NS)

        const store = new TeamworkStore({ t })
        store.start(sinks => followEvents(ctx, sinks))
        ctx.effect(() => () => store.dispose(), 'teamwork: store lifecycle')

        const openFullPage = () => {
          const layout = getService(ctx, 'layout')
          if (layout && typeof layout.selectPanel === 'function') {
            layout.selectPanel(PANEL_ID)
          }
        }

        // 1. Left Sidebar Entry + Full Page (`sidebar.panellist` order 18)
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({ store }),
        }, TeamworkMainPage))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 18,
          locale: NS,
          label: () => t('panel.label'),
        }, TeamworkSidebarIcon))

        // 2. Right Sidebar Milestone & 4-Gate Inspector
        const registerRightbarTab = (targetCtx) => {
          const tabs = getService(targetCtx, 'sidebarRightTabs')
          if (!tabs || typeof tabs.register !== 'function') return () => {}
          return tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'extension',
            title: () => t('title'),
            guide: [{
              id: 'teamwork',
              commandId: 'teamwork.open',
              order: 38,
              title: () => t('guide.title'),
              description: () => t('guide.description'),
              icon: TeamworkSidebarIcon,
            }],
          })
        }

        bindOptionalClientService(ctx, 'sidebarRightTabs', 'teamwork: rightbar tab type', registerRightbarTab)

        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          locale: NS,
          inject: sessionId => ({
            store,
            sessionId,
            onOpenFullPage: openFullPage,
          }),
        }, TeamworkRightTab))

        ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: TAB_ID,
          locale: NS,
          inject: () => ({ store }),
        }, TeamworkTabTitle))

        // 3. Shell Overlays (order 59 popover, order 99 toast)
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'teamwork-popover',
          order: 59,
          locale: NS,
          inject: () => ({ store, openFullPage }),
        }, TeamworkPopover))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'teamwork-toast',
          order: 99,
          locale: NS,
          inject: () => ({ store }),
        }, TeamworkToast))

        // 4. Native Settings (`plugins.bundle.config` + `settings.section` order 50)
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PKG_NAME,
          locale: NS,
          inject: () => ({ store }),
        }, TeamworkSettingsPage))

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: PANEL_ID,
          order: 50,
          locale: NS,
          label: () => t('title'),
          inject: () => ({ store }),
        }, TeamworkSettingsPage))

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: PANEL_ID,
          inline: true,
        }, TeamworkSidebarIcon))

        // 5. Global Shortcut (Cmd+Shift+T / Ctrl+Shift+T)
        const registerShortcut = (targetCtx) => {
          const shortcuts = getService(targetCtx, 'shortcuts')
          if (!shortcuts || typeof shortcuts.register !== 'function') return () => {}
          try {
            return shortcuts.register({
              id: 'teamwork.open',
              label: () => t('shortcut.label'),
              aliases: ['teamwork', 'teamwork inspector', 'gates', 'инспектор teamwork'],
              defaults: {
                'desktop:macos': { code: 'KeyT', modifiers: ['primary', 'shift'] },
                'desktop:windows': { code: 'KeyT', modifiers: ['primary', 'shift'] },
                'desktop:linux': { code: 'KeyT', modifiers: ['primary', 'shift'] },
                'web:macos': { code: 'KeyT', modifiers: ['primary', 'alt'] },
                'web:windows': { code: 'KeyT', modifiers: ['primary', 'alt'] },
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
          } catch {
            return () => {}
          }
        }

        bindOptionalClientService(ctx, 'shortcuts', 'teamwork: shortcut', registerShortcut)
      },
    }
