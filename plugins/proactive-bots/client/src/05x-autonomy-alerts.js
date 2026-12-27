    // One foreground watcher per studio. No timer for each Dot, new chat row,
    // desktop notification, focus steal, or sending task text to the worker.
    const dotsAssignmentAlertCss = `
      .dots-root .dots-alert-link { position:relative; }
      .dots-root .dots-alert-link::after {
        content:""; position:absolute; inset-inline-end:1px; inset-block-start:1px; width:7px; height:7px;
        border:1px solid var(--dots-surface); border-radius:50%; background:var(--dots-accent);
      }
      .dots-root .dots-assignment-alert {
        display:flex; flex:0 0 auto; align-items:center; gap:4px 8px; flex-wrap:wrap;
        padding:6px 12px; font-size:12px; border-bottom:1px solid var(--dsw-alias-border-l1);
        color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; min-width:0;
      }
      .dots-root .dots-assignment-alert > span { flex:1 1 190px; min-width:0; }
      .dots-root .dots-assignment-alert > button { min-height:30px; white-space:normal; }
      @container dots-main (max-width: 430px) {
        .dots-root .dots-assignment-alert { padding-inline:8px; gap:3px; }
        .dots-root .dots-assignment-alert > span { flex-basis:100%; }
        .dots-root .dots-assignment-alert > button { padding-inline:6px; }
      }
    `;

    function useDotsAssignmentAlert(store, snap, rootRef) {
      const [notice, setNotice] = useState(null);
      const [error, setError] = useState(false);
      const [pending, setPending] = useState(false);
      const ticket = useRef(null);
      const request = useRef(0);
      const open = useMemo(() => (snap.missions || []).filter(m => m.assignment?.activatedAt &&
        !m.assignment.pauseUntil && !m.assignment.inFlight &&
        ['active', 'waiting_approval', 'waiting_local_bridge', 'waiting_external', 'stalled'].includes(m.status)), [snap.missions]);
      const enabled = Boolean(snap.loaded && open.length && !snap.globalPaused &&
        snap.settings?.dotsEnabled !== false && !snap.newBotModalOpen && !snap.call?.active && snap.activeView !== 'today' &&
        (['bot', 'settings'].includes(snap.activeView) || (snap.rightPanelOpen && snap.rightPanelMode === 'chats')));
      const stamp = useMemo(() => JSON.stringify([store.generation, snap.initiativeRevision, snap.settings?.revision, snap.pausedBots,
        snap.bots.map(b => [b.id, b.revision, b.status]), open.map(m => [m.id, m.revision])]),
        [store.generation, snap.initiativeRevision, snap.settings?.revision, snap.pausedBots, snap.bots, open]);
      const url = '/api/proactive-bots/autonomy';
      const post = (item, action) => store.api(url, { method: 'POST', body: {
        area: 'initiative', botId: item.botId, action, key: item.key, version: item.version,
        revision: item.revision, missionId: item.missionId, receipt: item.receipt,
      } });
      useEffect(() => {
        if (!enabled || !store.api || typeof document === 'undefined') {
          setNotice(null);
          return;
        }
        let stopped = false, timer, expire;
        const visible = () => !document.hidden && rootRef.current?.getClientRects?.().length &&
          !rootRef.current.querySelector('dialog[open]');
        const update = async () => {
          clearTimeout(timer);
          const id = ++request.current;
          const live = () => !stopped && id === request.current && !store.disposed && visible();
          let poll = true;
          try {
            if (!live()) { setNotice(null); return; }
            const suffix = ticket.current ? '&receipt=' + encodeURIComponent(ticket.current) : '';
            const preview = await store.api(url + '?area=initiative&view=alerts' + suffix);
            if (!live()) return;
            poll = preview?.enabled === true;
            let item = preview?.alert;
            const mission = open.find(m => m.id === item?.missionId && m.botId === item?.botId && m.revision === item?.revision);
            const bot = snap.bots.find(b => b.id === item?.botId);
            if (!mission || bot?.status !== 'active' || bot.initiative?.enabled === false ||
                bot.channels?.desktopUi === false || snap.pausedBots?.includes(bot.id)) {
              ticket.current = null;
              setNotice(null);
              return;
            }
            if (!item.receipt) {
              // Wait until the writer has finished composing in this chat.
              const composing = rootRef.current.querySelector('.dots-composer-input')?.value?.trim();
              if (snap.activeView === 'bot' && snap.selectedBotId === item.botId &&
                  (composing || store.state.runningBotIds?.[item.botId])) return;
              item = (await post(item, 'claim_alert'))?.alert;
            }
            if (!live() || !item?.receipt || !(item.expiresAt > Date.now())) return;
            ticket.current = item.receipt;
            setNotice({ item, stamp });
            setError(false);
            clearTimeout(expire);
            expire = setTimeout(() => { ticket.current = null; setNotice(null); }, item.expiresAt - Date.now());
          } catch {
            if (!stopped && request.current === id) setNotice(null);
          } finally {
            if (!stopped && request.current === id && poll && !document.hidden) {
              timer = setTimeout(update, 60_000 - (Date.now() % 60_000) + 10);
            }
          }
        };
        // Coalesce bursts of mission and preference changes. Cleanup also
        // prevents a pending response from repopulating a reset studio.
        timer = setTimeout(update, 250);
        document.addEventListener('visibilitychange', update);
        window.addEventListener('focus', update);
        return () => {
          stopped = true;
          clearTimeout(timer);
          clearTimeout(expire);
          document.removeEventListener('visibilitychange', update);
          window.removeEventListener('focus', update);
        };
      }, [store, enabled, stamp, snap.activeView, snap.selectedBotId]);

      if (!enabled || !notice || stamp !== notice.stamp || !(notice.item.expiresAt > Date.now())) return null;
      const item = notice.item;
      const clear = () => { ticket.current = null; setNotice(null); };
      const target = () => {
        clear();
        store.setActiveView('today', { view: 'assignment', id: item.missionId });
      };
      const change = async action => {
        if (pending) return;
        const generation = store.generation;
        setPending(true);
        setError(false);
        try {
          if (!(await post(item, action))?.saved) throw new Error();
          if (!store.disposed && store.generation === generation && ticket.current === item.receipt) {
            clear();
            store.setState(prev => ({ ...prev, initiativeRevision: (prev.initiativeRevision || 0) + 1 }));
            if (store.state.selectedBotId === item.botId && store.state.activeView === 'bot') {
              rootRef.current?.querySelector('.dots-today-link')?.focus?.({ preventScroll: true });
            }
          }
        } catch { if (ticket.current === item.receipt) setError(true); }
        finally { setPending(false); }
      };
      return { item, pending, error, clear, target, change };
    }

    function DotsAssignmentAlert({ alert, onOpen, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const reason = {
        approval: tr('A step needs approval.', 'Шаг ждёт подтверждения.'),
        blocked: tr('An assignment needs your help.', 'Поручение остановилось. Проверьте последний шаг.'),
        bridge: tr('Check the local connection.', 'Проверьте подключение к компьютеру.'),
        cadence: tr('The steps won’t fit before the deadline.', 'Шаги не укладываются в срок.'),
        tight: tr('Little time to spare between steps.', 'В расписании почти нет запаса времени.'),
        review: tr('An assignment is ready to review.', 'Поручение готово к проверке.'),
        overlap: tr('Check the order of upcoming assignments.', 'Проверьте порядок ближайших поручений.'),
        deadline: tr('An assignment is due within six hours.', 'До срока поручения осталось не больше шести часов.'),
      }[alert.item.reason];
      return h('div', { className: 'dots-assignment-alert' },
        h('span', { role: 'status' }, alert.error
          ? tr('Could not save. Open the assignment to check.', 'Не удалось сохранить. Откройте поручение для проверки.') : reason),
        h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: alert.pending,
          'aria-haspopup': 'dialog', onClick: onOpen }, tr('Open', 'Открыть')),
        alert.item.canSnooze && h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: alert.pending,
          title: tr('Snooze this alert for two hours', 'Отложить предупреждение на два часа'),
          onClick: () => void alert.change('snooze_alert') }, tr('Snooze 2 h', 'Отложить на 2 ч')),
        h('button', { type: 'button', className: 'dots-btn dots-btn-sm dots-btn-ghost', disabled: alert.pending,
          title: tr('Hide this suggestion until it changes', 'Скрыть подсказку до изменений'),
          onClick: () => void alert.change('hide_alert') }, tr('Hide', 'Скрыть')));
    }
