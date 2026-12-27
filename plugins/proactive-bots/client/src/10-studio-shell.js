    // -------------------------------------------------------------------------
    // Full-Screen Dots Studio (`main` slot key `proactive-bots`)
    // Layout: Main Chat Canvas (left) + Resizable, Collapsible Right Panel
    // -------------------------------------------------------------------------

    function RightChatsListPane({ store, snap, t, alert = null }) {
      const [query, setQuery] = useState('');

      const allBots = useMemo(
        () => snap.bots.filter(b => b.status !== 'archived'),
        [snap.bots],
      );

      const filteredBots = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return allBots.filter((b) => {
          const isPaused = snap.globalPaused || b.status === 'paused' || snap.pausedBots.includes(b.id);
          if (snap.chatFolder === 'active' && isPaused) return false;
          if (!needle) return true;
          return `${b.name ?? ''} ${b.slug ?? ''} ${b.description ?? ''}`.toLowerCase().includes(needle);
        });
      }, [allBots, query, snap.chatFolder, snap.globalPaused, snap.pausedBots]);

      const now = useDotsTodayClock(snap.approvals.some(a => a.expiresAt && dotsNeedsDecision(a)));
      const pendingApprovalsCount = snap.approvals.filter(a => dotsNeedsDecision(a, now)).length;

      const fleetCapsules = [
        { id: 'inbox', label: t('workspace.inbox'), icon: 'inbox', badge: snap.deliveries.filter(d => !d.userReaction).length },
        { id: 'approvals', label: t('workspace.approvals'), icon: 'shield', badge: pendingApprovalsCount, warn: pendingApprovalsCount > 0 },
        { id: 'life_graph', label: t('workspace.lifeGraph'), icon: 'brain', badge: 0 },
        { id: 'cloud', label: t('workspace.cloud'), icon: 'cloud', badge: snap.cloud.waitingLocalBridge?.length ?? 0 },
        { id: 'audit', label: t('workspace.audit'), icon: 'cpu', badge: 0 },
      ];

      const getPreview = (bot) => {
        if (snap.botActivityByBot?.[bot.id]) {
          return { text: dotsProgressLabel(snap.botActivityByBot[bot.id], bot.name, t), ts: null, active: true };
        }
        const msgs = snap.chatMessagesByBot[bot.id] ?? [];
        const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
        if (lastMsg) {
          const txt = lastMsg.role === 'call_summary'
            ? `${formatDurationSec(lastMsg.callMeta?.durationSec ?? 0)} · ${lastMsg.callMeta?.summary || t('panel.callLabel')}`
            : formatPinnedMessageExcerpt(lastMsg, t);
          return { text: txt.slice(0, 68), ts: lastMsg.createdAt };
        }
        const lastDeliv = snap.deliveries.find(d => d.botId === bot.id);
        if (lastDeliv) {
          const text = formatPinnedMessageExcerpt({
            role: 'assistant', text: lastDeliv.bodyMarkdown || lastDeliv.plainTextFallback || lastDeliv.title,
          }, t);
          return { text: text.slice(0, 68), ts: lastDeliv.createdAt };
        }
        return { text: t('panel.noPreview'), ts: null };
      };

      return h('div', { className: 'dots-rpanel-inner' },
        // Top Bar: Brand/Folders + New Bot (+) + icon-only Close (×)
        h('div', { className: 'dots-rpanel-head' },
          h('div', { className: 'dots-rpanel-title' },
            h(DotsGlyph, { size: 16 }),
            h('span', null, t('panel.chatsTitle'))),
          h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
            h('button', {
              type: 'button',
              className: 'dots-bare-icon',
              title: t('sidebar.newBot'),
              'aria-label': t('sidebar.newBot'),
              'aria-haspopup': 'dialog', 'data-dots-open': 'creator',
              onClick: () => store.setNewBotModalOpen(true),
            }, h(SmallIcon, { kind: 'plus', size: 16 })),
            h('button', {
              type: 'button',
              className: 'dots-bare-icon',
              title: t('actions.close'),
              'aria-label': t('actions.close'),
              onClick: () => store.setRightPanelOpen(false),
            }, h(SmallIcon, { kind: 'close', size: 15 })))),

        h('nav', { className: 'dots-quick-nav', 'aria-label': t('panel.chatsTitle') },
          h('button', {
            type: 'button', 'aria-current': snap.activeView === 'today' ? 'page' : undefined,
            className: alert ? 'dots-alert-link' : undefined,
            'aria-label': alert ? dotsText(t, 'Today · open flagged assignment', 'Сегодня · открыть поручение с предупреждением') : undefined,
            onClick: alert?.target || (() => store.setActiveView('today')),
          }, h(SmallIcon, { kind: 'compass', size: 15 }), t('panel.activityToday'),
            pendingApprovalsCount > 0 && h('span', { className: 'dots-folder-badge' }, String(pendingApprovalsCount))),
          h('button', {
            type: 'button', 'aria-current': snap.activeView === 'settings' ? 'page' : undefined,
            onClick: () => store.openDotsSettings(),
          }, h(SmallIcon, { kind: 'sliders', size: 14 }), t('panel.profileTabCustomize'))),

        // Telegram-style compact folder pills in native DSH tokens
        h('div', { className: 'dots-folder-bar', role: 'tablist', 'aria-label': dotsText(t, 'Chat folders', 'Папки чатов'),
          onKeyDown: e => dotsMoveBetweenButtons(e, 'button', true) },
          ...[
            { id: 'all', label: t('panel.folderAll') },
            { id: 'active', label: t('panel.folderActive') },
            { id: 'fleet', label: t('panel.folderFleet'), badge: pendingApprovalsCount },
          ].map(f => h('button', {
            key: f.id,
            type: 'button',
            role: 'tab',
            'aria-selected': snap.chatFolder === f.id,
            tabIndex: snap.chatFolder === f.id ? 0 : -1,
            className: `dots-folder-pill${snap.chatFolder === f.id ? ' is-active' : ''}`,
            onClick: () => store.setChatFolder(f.id),
          },
            h('span', null, f.label),
            f.badge > 0 ? h('span', { className: 'dots-folder-badge' }, String(f.badge)) : null))),

        snap.chatFolder !== 'fleet' && (allBots.length > 4 || query)
          ? h('div', { className: 'dots-rpanel-search' },
              h(SmallIcon, { kind: 'search', size: 13 }),
              h('input', {
                type: 'search',
                className: 'dots-rpanel-search-input',
                placeholder: t('panel.searchPlaceholder'), 'aria-label': t('panel.searchPlaceholder'),
                value: query,
                onChange: e => setQuery(e.target.value),
              }))
          : null,

        // Body: Dots Chat List OR Fleet Start-Panel Capsules (DSH Screenshot 3 aesthetic!)
        h('div', { className: 'dots-rpanel-scroll' },
          snap.chatFolder === 'fleet'
            ? h('div', { className: 'dots-fleet-capsules' },
                ...fleetCapsules.map(item => h('button', {
                  key: item.id,
                  type: 'button',
                  className: `dots-start-capsule${snap.activeView === item.id ? ' is-active' : ''}`,
                  onClick: () => store.setActiveView(item.id),
                },
                  h('span', { className: 'dots-start-capsule-left' },
                    h(SmallIcon, { kind: item.icon, size: 16 }),
                    h('span', null, item.label)),
                  item.badge > 0
                    ? h(Badge, { tone: item.warn ? 'warn' : 'neutral' }, String(item.badge))
                    : h(SmallIcon, { kind: 'chevron-right', size: 14 }))),
                  h('button', {
                    type: 'button',
                    className: `dots-kill-btn${snap.globalPaused ? ' is-active' : ''}`,
                    style: { marginTop: 6 },
                    onClick: () => void store.toggleKillSwitch(snap.globalPaused ? 'resume_all' : 'pause_all'),
                  },
                    h(SmallIcon, { kind: snap.globalPaused ? 'play' : 'stop', size: 14 }),
                    snap.globalPaused ? t('sidebar.resumeAll') : t('sidebar.pauseAll')),
                h(AuthVaultPanel, { store, snap, t }))
            : h('div', { className: 'dots-chat-list' },
                !filteredBots.length
                  ? h('div', { className: 'dots-empty', role: 'status' },
                      query ? dotsText(t, 'No matching chats', 'Таких чатов нет') : dotsText(t, 'No active chats', 'Нет активных чатов'))
                  : null,
                ...filteredBots.map((b) => {
                  const isSel = snap.activeView === 'bot' && snap.selectedBotId === b.id;
                  const isPaused = snap.globalPaused || b.status === 'paused' || snap.pausedBots.includes(b.id);
                  const unread = snap.deliveries.filter(d => d.botId === b.id && !d.userReaction).length + (b.pendingApprovals || 0);
                  const preview = getPreview(b);
                  return h('button', {
                    key: b.id, type: 'button', 'aria-current': isSel ? 'true' : undefined,
                    className: `dots-chat-row-item${isSel ? ' is-selected' : ''}`,
                    onClick: () => store.selectBot(b.id),
                  },
                    h('span', { className: 'dots-chat-row-avatar-wrap' },
                      h(BotMascotAvatar, { bot: snap.botDetailsById[b.id]?.manifest || b, size: 38 })),
                    h('span', { className: 'dots-chat-row-body' },
                      h('span', { className: 'dots-chat-row-top' },
                        h('span', { className: 'dots-chat-row-name' }, b.name),
                        preview.ts ? h('span', { className: 'dots-chat-row-time' }, formatShortTime(preview.ts, snap.settings?.defaultTimezone)) : null),
                      h('span', { className: 'dots-chat-row-bottom' },
                        h('span', { className: 'dots-chat-row-preview' + (preview.active ? ' is-working' : '') },
                          isPaused ? t('status.paused') : preview.text),
                        unread > 0 ? h('span', { className: 'dots-unread-pill' }, String(unread)) : null)));
                }))),
      );
    }

    // Let the browser handle ordinary tab order. Only wrap at the edges of
    // the frontmost overlay, excluding folded content and inactive controls.
    function dotsContainTab(e) {
      if (e.key !== 'Tab' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.target.closest('dialog[open]')) return;
      const items = [...e.currentTarget.querySelectorAll('button, input, select, textarea, a[href], summary, [tabindex]')]
        .filter(el => el.tabIndex >= 0 && !el.matches(':disabled')
          && !el.closest('[hidden], [inert], details:not([open]) > :not(summary)')
          && el.checkVisibility?.({ checkVisibilityCSS: true }) !== false);
      if (!items.length || e.target !== (e.shiftKey ? items[0] : items.at(-1))) return;
      e.preventDefault();
      (e.shiftKey ? items.at(-1) : items[0]).focus();
    }

    function useDotsPanelFocus(rootRef, snap, botId) {
      const opener = useRef(null);
      const creator = useRef(null);
      const last = useRef(null);
      const panel = botId && snap.rightPanelOpen ? snap.rightPanelMode : null;
      const drawer = Boolean(panel && snap.compactStudio);
      const modal = snap.newBotModalOpen;
      const remember = event => {
        const button = event.target.closest('[data-dots-open], [data-try=presets], .dots-call-summary-card');
        if (!button || modal) return;
        // A menu item disappears on activation. Its anchor remains available.
        const target = button.matches('[data-dots-open=creator], [data-try=presets]') ? creator : opener;
        target.current = button.closest('.dots-menu-pop')?.parentElement.querySelector('button') || button;
      };
      useEffect(() => {
        const previous = last.current;
        last.current = { panel, drawer, modal, botId };
        const root = rootRef.current;
        if (!root || !previous?.botId || !botId || modal) return;
        const restore = target => {
          const fallback = root.querySelector('.dots-center-identity, .dots-global-bar .dots-rpanel-back');
          (target?.isConnected && !target.closest('[inert]') ? target : fallback)?.focus();
        };
        if (previous.modal) {
          restore(botId === previous.botId ? creator.current : null);
          creator.current = null;
        } else if (panel && (panel !== previous.panel || (drawer && !previous.drawer))) {
          const side = root.querySelector('.dots-rpanel');
          const selected = side?.querySelector('[role=tab][aria-selected=true]');
          (selected || side?.querySelector('.dots-rpanel-head button'))?.focus();
        } else if (previous.panel && !panel && (previous.drawer || !snap.compactStudio)) {
          const picker = botId === previous.botId && root.querySelector('.dots-excerpts');
          if (picker) {
            const button = picker.querySelector('input[type="checkbox"]:not(:disabled), [data-dots-open="panel"]');
            (button || picker).focus({ preventScroll:true });
          } else restore(botId === previous.botId ? opener.current : null);
          opener.current = null;
        }
      }, [botId, panel, drawer, modal, snap.compactStudio]);
      return { remember, drawer };
    }

    function DotsStudioPage({ store, t }) {
      const snap = useStore(store);
      t = resolveDotsTranslator(store, t);
      const rootRef = useRef(null);
      const alert = typeof useDotsAssignmentAlert === 'function' ? useDotsAssignmentAlert(store, snap, rootRef) : null;
      const stopDragging = useRef(null);
      // The DSH workspace can be narrow even on a wide monitor. Let the
      // conversation keep the full width and open navigation as a drawer.
      useEffect(() => {
        if (!rootRef.current || typeof ResizeObserver !== 'function') return;
        const observer = new ResizeObserver(entries => {
          const width = entries[0]?.contentRect.width;
          if (!width) return;
          const compact = width < 740;
          if (store.state.compactStudio === compact) return;
          store.setState({ compactStudio: compact, rightPanelOpen: compact ? false : readStoredPref('dsh.dots.rightPanelOpen', true) !== false });
        });
        observer.observe(rootRef.current);
        return () => { observer.disconnect(); stopDragging.current?.(); };
      }, [store]);
      useEffect(() => {
        if (!snap.compactStudio || !snap.rightPanelOpen || typeof document === 'undefined') return;
        const dismiss = e => {
          if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented || store.state.newBotModalOpen
              || document.querySelector?.('dialog[open]') || !rootRef.current?.contains(document.activeElement)) return;
          e.preventDefault();
          store.setRightPanelOpen(false);
        };
        document.addEventListener('keydown', dismiss);
        return () => document.removeEventListener('keydown', dismiss);
      }, [store, snap.compactStudio, snap.rightPanelOpen]);

      const liveBots = useMemo(
        () => snap.bots.filter(b => b.status !== 'archived'),
        [snap.bots],
      );

      const activeBot = useMemo(
        () => liveBots.find(b => b.id === snap.selectedBotId)
          ?? liveBots.find(b => b.role === 'chief_meta')
          ?? liveBots[0]
          ?? null,
        [liveBots, snap.selectedBotId],
      );

      // Smooth mouse-drag resizer on the left edge of the Right Panel
      const onResizeStart = (e) => {
        if (typeof window === 'undefined') return;
        e.preventDefault();
        const startX = e.clientX;
        const startWidth = snap.rightPanelWidth || 336;
        stopDragging.current?.();

        const onMove = (ev) => {
          const delta = startX - ev.clientX;
          store.setRightPanelWidth(startWidth + delta);
        };
        const onUp = () => {
          stopDragging.current = null;
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
        stopDragging.current = onUp;
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      };

      const { theme, fontStyle } = applyDotsAppearanceStyle({ ...snap.settings, ...(snap.previewAppearance ?? {}) });
      const rootStyle = {
        ...fontStyle,
        ...(snap.rightPanelOpen && activeBot ? { '--dots-rpanel-w': `${snap.rightPanelWidth || 336}px` } : {}),
      };

      const view = activeBot || snap.activeView === 'settings' ? snap.activeView : 'setup';
      const { remember, drawer } = useDotsPanelFocus(rootRef, snap, activeBot?.id);
      const lastView = useRef(null);
      useEffect(() => {
        const previous = lastView.current;
        lastView.current = snap.loaded ? view : null;
        if (!previous || previous === view || !snap.loaded) return;
        if (previous === 'setup') {
          const target = view === 'settings' ? '.dots-global-bar .dots-rpanel-back' : '.dots-center-identity';
          rootRef.current?.querySelector(target)?.focus();
        } else if (view === 'setup') {
          rootRef.current?.querySelector('.dots-first-settings button')?.focus();
        }
      }, [snap.loaded, view]);

      // Loading screen before initial baseline/loadAll finishes
      if (!snap.loaded && liveBots.length === 0) {
        return h('div', {
          ref: rootRef, className: 'dots-root dots-studio-v2',
          'data-dots-theme': theme, lang: detectLocaleLang(t),
          style: fontStyle,
        },
          h('main', { className: 'dots-main', style: { alignItems: 'center', justifyContent: 'center', gap: 12 } },
            h(BotMascotAvatar, { seed: 'whale-loading', style: 'whale', palette: 'sapphire', size: 96 }),
            snap.loading
              ? h('div', { className: 'dots-hint', role: 'status' }, t('onboard.loading'))
              : h(Fragment, null,
                  h('p', { className: 'dots-onboard-sub', role: 'alert' }, t('onboard.loadFailed')),
                  h('button', { type: 'button', className: 'dots-btn dots-btn-primary dots-start-retry',
                    onClick: () => void store.loadAll() }, t('onboard.retry')))));
      }

      return h('div', {
        ref: rootRef, className: `dots-root dots-studio-v2${snap.rightPanelOpen && activeBot ? ' has-rpanel' : ''}${snap.compactStudio ? ' is-compact' : ''}`,
        'data-dots-theme': theme, lang: detectLocaleLang(t),
        style: rootStyle, onClickCapture: remember,
      },
        // Main Left Workspace: Active Chat Canvas OR Selected Global View (SINGLE 52px topbar!)
        h('main', { className: 'dots-main', inert: drawer || snap.newBotModalOpen },
          snap.globalPaused
            ? h('div', { className: 'dots-banner dots-banner-error', style: { borderRadius: 0, borderLeft: 0, borderRight: 0, borderTop: 0 } },
                h('span', { style: { fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 6 } },
                  h(SmallIcon, { kind: 'alert', size: 15 }),
                  t('security.killSwitchActive')),
                h('button', {
                  type: 'button',
                  className: 'dots-btn dots-btn-sm',
                  onClick: () => void store.toggleKillSwitch('resume_all'),
                }, t('sidebar.resumeAll')))
            : null,

          // Keep the draft in this component only while the owner visits
          // preferences. Creating a bot or resetting unmounts the form.
          view === 'setup' && h('div', { className: 'dots-first-settings' },
            h('button', { type: 'button', className: 'dots-btn dots-btn-ghost dots-btn-sm',
              onClick: () => store.openDotsSettings() },
              h(SmallIcon, { kind: 'sliders' }), t('settings.title'))),
          !activeBot && h(FirstMeetOnboarding, { key: store.generation, store, snap, t }),

          view === 'bot' && activeBot ? h(BotChatCanvas, { bot: activeBot, store, snap, t, alert }) : null,
          view === 'today' ? h(DotsTodayView, { store, snap, t }) : null,
          view === 'settings' ? h(Fragment, null,
            h(GlobalViewTopbar, {
              store, snap, t, title: t('settings.title'),
              actions: activeBot && h('button', {
                type: 'button', className: 'dots-bare-icon' + (alert ? ' dots-alert-link' : ''), title: t('panel.activityToday'),
                'aria-label': alert ? dotsText(t, 'Today · open flagged assignment', 'Сегодня · открыть поручение с предупреждением') : t('panel.activityToday'),
                onClick: alert?.target || (() => store.setActiveView('today')),
              }, h(SmallIcon, { kind: 'compass', size: 17 })),
            }),
            h('div', { className: 'dots-main-scroll dots-preferences-scroll' },
              h(DotsSettingsPage, { store, t, view: 'studio' }))) : null,
          view === 'inbox' ? h(InboxFeedView, { store, snap, t }) : null,
          view === 'approvals' ? h(ApprovalsView, { store, snap, t }) : null,
          view === 'life_graph' ? h(LifeGraphView, { store, snap, t }) : null,
          view === 'cloud' ? h(CloudSyncView, { store, snap, t }) : null,
          view === 'audit' ? h(AuditCashGuardView, { store, snap, t }) : null),

        alert && h('style', null, dotsAssignmentAlertCss),
        // Resizable, Collapsible Right Panel (Chats List <-> Bot Profile <-> Call Detail)
        drawer
          ? h('button', { type: 'button', className: 'dots-panel-scrim', 'aria-label': t('actions.close'), tabIndex: -1,
              inert: snap.newBotModalOpen,
              onClick: () => store.setRightPanelOpen(false) }) : null,
        activeBot && snap.rightPanelOpen
          ? h('aside', { className: 'dots-rpanel', inert: snap.newBotModalOpen,
              ...(drawer ? { role: 'dialog', 'aria-modal': true, onKeyDown: dotsContainTab } : {}),
              'aria-label': snap.rightPanelMode === 'chats' ? dotsText(t, 'Chats', 'Чаты') : activeBot.name },
              h('div', {
                className: 'dots-rpanel-resizer',
                role: 'separator',
                'aria-orientation': 'vertical', tabIndex: drawer ? -1 : 0,
                'aria-label': dotsText(t, 'Panel width', 'Ширина панели'),
                'aria-valuemin': 268, 'aria-valuemax': 560, 'aria-valuenow': snap.rightPanelWidth || 336,
                onKeyDown: e => {
                  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
                  e.preventDefault();
                  const sizes = { Home: 268, End: 560, ArrowLeft: snap.rightPanelWidth + 16, ArrowRight: snap.rightPanelWidth - 16 };
                  store.setRightPanelWidth(sizes[e.key]);
                },
                onMouseDown: onResizeStart,
              }),
              snap.rightPanelMode === 'call_detail' && snap.activeCallDetailId
                ? h(RightCallDetailPane, { callId: snap.activeCallDetailId, store, snap, t })
                : (snap.rightPanelMode === 'profile' && activeBot
                    ? h(RightBotProfilePane, { bot: activeBot, store, snap, t })
                    : h(RightChatsListPane, { store, snap, t, alert })))
          : null,

        snap.newBotModalOpen ? h(NewBotModal, { store, snap, t }) : null,
      );
    }
