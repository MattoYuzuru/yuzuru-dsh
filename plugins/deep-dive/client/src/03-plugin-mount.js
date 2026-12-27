    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => acquireStyles(), 'deep-dive: styles');
        ctx.effect(() => ctx.locale.register(NS, LOCALES), 'deep-dive: locale');
        const t = ctx.locale.bind(NS);

        const store = new DeepDiveStore({ t });
        store.startPolling();
        ctx.effect(() => () => store.dispose(), 'deep-dive: store');

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({ store, t }),
        }, DeepDiveStudioPage));

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 15,
          locale: NS,
          label: () => t('panel.label'),
        }, DeepDiveSidebarIcon));

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: PANEL_ID,
          order: 46,
          locale: NS,
          label: () => t('panel.label'),
          inject: () => ({ store, t }),
        }, DeepDiveStudioPage));
      },
      DeepDiveStore,
      DeepDiveStudioPage,
      DeepDiveSidebarIcon,
    };
