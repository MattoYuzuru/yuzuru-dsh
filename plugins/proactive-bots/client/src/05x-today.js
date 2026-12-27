    // Day boundaries follow the same timezone as the schedule. The view derives
    // everything from the current snapshot and keeps no separate activity log.
    function useDotsTodayClock(enabled = true) {
      const [, setNow] = useState(Date.now);
      useEffect(() => {
        if (!enabled) return;
        const timer = setInterval(() => setNow(Date.now()), 15000);
        return () => clearInterval(timer);
      }, [enabled]);
      return Date.now();
    }

    function dotsTodayData(snap, t, now) {
      const lang = detectLocaleLang(t);
      const say = (a, b) => dotsText(t, a, b);
      const { zone, day, clock } = dotsCalendar(snap.settings?.defaultTimezone, lang);
      const date = day.format(now);
      const title = new Intl.DateTimeFormat(lang, {
        weekday: 'long', month: 'long', day: 'numeric', timeZone: zone,
      }).format(now);
      const time = stamp => {
        const ms = Date.parse(stamp);
        if (!Number.isFinite(ms)) return '';
        return (day.format(ms) === date ? '' : day.format(ms) + ' · ') + clock.format(ms);
      };
      const bots = new Map(snap.bots.filter(b => b.status !== 'archived').map(b => [b.id, b]));
      const paused = id => snap.globalPaused || snap.settings?.dotsEnabled === false
        || snap.pausedBots.includes(id) || bots.get(id)?.status === 'paused';
      const running = [...bots.values()].filter(b => !paused(b.id)
        && (snap.botActivityByBot[b.id] || snap.runningBotIds[b.id]));
      const pending = snap.approvals.filter(ap => dotsNeedsDecision(ap, now))
        .sort((a, b) => (Date.parse(a.expiresAt) || Infinity) - (Date.parse(b.expiresAt) || Infinity));
      const missions = snap.missions.filter(m => m.assignment && bots.has(m.botId));
      const active = missions.filter(m => !['cancelled', 'failed', 'completed', 'draft', 'paused'].includes(m.status));
      const next = active.flatMap(m => [
        { mission: m, stamp: m.deadlineAt, label: Date.parse(m.deadlineAt) < now ? say('Overdue', 'Срок истёк') : say('Due', 'Срок') },
        ...(!paused(m.botId) && m.status === 'active' && !m.assignment.inFlight && Date.parse(m.nextCheckAt) > now
          ? [{ mission: m, stamp: m.nextCheckAt, label: say('Next check', 'Следующая проверка') }] : []),
      ]).filter(item => Number.isFinite(Date.parse(item.stamp)))
        .sort((a, b) => Date.parse(a.stamp) - Date.parse(b.stamp))[0];
      const review = active.find(m => ['review', 'submitted', 'blocked', 'deadline'].includes(m.assignment.lastOutcome)
        || ['stalled', 'waiting_external', 'waiting_local_bridge'].includes(m.status));

      const changes = [];
      const record = (view, item, stamp, label, headline, note = '') => {
        const ms = Date.parse(stamp);
        if (!Number.isFinite(ms) || day.format(ms) !== date || ms > now) return;
        changes.push({ view, id: item.id, ms, time: clock.format(ms), label, headline,
          note: typeof note === 'string' ? note.trim() : '', bot: bots.get(item.botId) });
      };
      for (const delivery of snap.deliveries) {
        if (['dismissed', 'muted', 'snoozed'].includes(delivery.userReaction)) continue;
        record('inbox', delivery, delivery.createdAt, t('workspace.inbox'), delivery.title);
      }
      for (const ap of snap.approvals) {
        if (ap.status === 'pending') continue;
        const label = ap.applicationStatus === 'apply_failed' ? say('Could not apply', 'Не удалось применить')
          : dotsValueLabel(t, 'approvalStatus', ap.status);
        record('approvals', ap, ap.decidedAt, label, dotsDecisionTitle(ap, t));
      }
      const outcomes = {
        created: ['Assigned', 'Поручение создано'], proposed: ['Proposed', 'Предложение'],
        started: ['Started', 'Начато'], progress: ['Progress', 'Есть прогресс'],
        submitted: ['Ready for review', 'На проверке'], review: ['Review needed', 'Нужна проверка'],
        blocked: ['Blocked', 'Есть препятствие'], interrupted: ['Interrupted', 'Прервано'],
        deadline: ['Deadline reached', 'Срок истёк'], paused: ['Paused', 'На паузе'],
        resumed: ['Resumed', 'Возобновлено'], revised: ['Revised', 'Обновлено'],
        stalled: ['Stalled', 'Нет прогресса'], failed: ['Failed', 'Ошибка'],
        accepted: ['Accepted', 'Принято'], cancelled: ['Cancelled', 'Отменено'],
        budget: ['Budget reached', 'Лимит расходов'], denied: ['Denied', 'Отклонено'],
        approval: ['Needs approval', 'Ждёт решения'], deferred: ['Deferred', 'Отложено'],
      };
      for (const mission of missions) {
        const outcome = mission.assignment.lastOutcome;
        record('assignment', mission, mission.updatedAt || mission.createdAt,
          Object.hasOwn(outcomes, outcome) ? say(...outcomes[outcome]) : say('Assignment updated', 'Поручение обновлено'),
          mission.title, mission.assignment.latestNote);
      }
      changes.sort((a, b) => b.ms - a.ms);
      return { title, zone, time, bots, pending, running, active, review, next, changes };
    }

    // A guide can only prepare a draft in the chat the owner would return to.
    // Recheck the live snapshot on click in case a reply or upload just arrived.
    function dotsTryChat(snap) {
      const live = snap.bots.filter(b => b.status !== 'archived');
      const bot = live.find(b => b.id === snap.selectedBotId) || live.find(b => b.role === 'chief_meta') || live[0];
      if (!bot) return {};
      const id = bot.id;
      const draft = snap.draftByBot?.[id];
      if (draft?.text || draft?.attachments?.length || snap.replyTargetByBot?.[id] || snap.uploadsByBot?.[id]) {
        return { bot, blocked: 'draft' };
      }
      if (snap.settings?.dotsEnabled === false || snap.globalPaused || snap.pausedBots?.includes(id) || bot.status === 'paused') {
        return { bot, blocked: 'paused' };
      }
      return { bot, blocked: snap.runningBotIds?.[id] || snap.botActivityByBot?.[id] ? 'busy' : '' };
    }

    function DotsTryGuide({ store, snap, t, onAssignment, onKeyDown }) {
      const say = (a, b) => dotsText(t, a, b);
      const { bot, blocked } = dotsTryChat(snap);
      const examples = typeof dotsSurfaceExamples === 'function' && bot ? dotsSurfaceExamples(t) : [];
      const draft = code => {
        const live = dotsTryChat(store.state);
        if (store.state.activeView !== 'today' || live.bot?.id !== bot.id || live.blocked) return;
        store.setBotDraft(bot.id, { text: code, attachments: [] });
        store.setActiveView('bot', { view: 'try-draft', id: bot.id });
      };
      const path = (id, icon, title, note, onClick) => h('button', {
        type: 'button', className: 'dots-today-row', 'data-try': id,
        onClick: onClick || (() => store.openDotsSettings(id)),
      }, h(SmallIcon, { kind: icon, size: 17 }),
        h('span', { className: 'dots-today-copy' }, h('strong', null, title), h('span', null, note)),
        h(SmallIcon, { kind: 'chevron-right', size: 13 }));
      return h('section', { className: 'dots-try-guide', onKeyDown, 'aria-label': say('What to try', 'Что попробовать') },
        h('div', { className: 'dots-today-heading' },
          h('h3', null, say('Try Dots 0.4', 'Попробуйте Dots 0.4'))),
        examples.length > 0 && h('div', { className: 'dots-try-examples', role: 'group',
          'aria-label': say('Interactive cards', 'Интерактивные карточки') },
          h('span', null, h('strong', null, bot.name || bot.id), ' · ',
            blocked === 'draft' ? say('Finish your message before trying a card.', 'Сначала закончите сообщение в чате.')
            : blocked === 'paused' ? say('Resume the chat to try a card.', 'Чтобы попробовать карточки, снимите паузу.')
            : blocked === 'busy' ? say('Wait for a reply to try a card.', 'Дождитесь ответа, чтобы попробовать карточки.')
            : say('Pick a card to draft a message. Edit and send it when ready.',
              'Выберите карточку. В чате появится черновик, который можно изменить перед отправкой.')),
          h('div', { className: 'dots-suggestion-row' },
            blocked ? h('button', { type: 'button', className: 'dots-suggestion-chip', 'data-try': 'return',
              onClick: () => store.setActiveView('bot') }, say('Return to chat', 'Вернуться в чат'))
            : examples.map(({ title, code }) => h('button', {
                type: 'button', key: code, title: code, className: 'dots-suggestion-chip dots-try-command',
                onClick: () => draft(code),
              }, title)))),
        h('div', { className: 'dots-try-paths' },
          path('presets', 'plus', say('Pick a helper', 'Подобрать помощника'),
            say('Templates for learning, writing and planning', 'Шаблоны для учёбы, текстов и планирования'),
            () => store.setNewBotModalOpen(true)),
          onAssignment && path('assignment', 'clock', say('Plan an assignment', 'Поручение со сроком'),
            say('Set a deadline and define a good result', 'Задайте срок и опишите нужный результат'), onAssignment),
          typeof DotsDiveSettings === 'function' && path('dive', 'brain', say('Teach by example', 'Обучить на примере'),
            say('DeepDive has a sample that needs no screen access', 'В DeepDive есть пример без доступа к экрану')),
          path('voice', 'phone', say('Set up calls', 'Настроить звонки'),
            say('Choose how your bot speaks', 'Выберите, как будет звучать бот')),
          typeof DotsRemoteSettings === 'function' && path('remote', 'cloud', say('Connect Telegram', 'Подключить Telegram'),
            say('Continue a conversation on your phone', 'Продолжайте диалог с телефона')),
          typeof DotsTrustSettings === 'function' && path('trust', 'shield', say('Review access', 'Проверить доступ'),
            say('Check which sites a bot can open', 'Узнайте, какие сайты может открывать бот'))));
    }

    function DotsTodayView({ store, snap, t }) {
      const say = (a, b) => dotsText(t, a, b);
      const now = useDotsTodayClock();
      const { title, zone, time, bots, pending, running, active, review, next, changes } = dotsTodayData(snap, t, now);
      const [shown, setShown] = useState(4);
      const [createRequest, setCreateRequest] = useState(0);
      const [focusMissionId, setFocus] = useState(null);
      const assignments = useRef(null);
      const fromChat = snap.dotsTodayFocus?.view === 'try';
      const [guide, setGuide] = useState(fromChat);
      const toggle = useRef(null);
      useEffect(() => { if (fromChat) toggle.current?.focus(); }, [fromChat]);
      const dismissGuide = event => {
        if (!guide || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        setGuide(false);
        toggle.current?.focus();
      };
      const chat = bots.get(snap.selectedBotId) || bots.values().next().value;
      const go = (view, id) => {
        if (view === 'assignment') {
          if (!assignments.current) return;
          // A second entry point must not replace an assignment being edited.
          const editing = !id && assignments.current.querySelector?.('.dots-assignments > .da-stack input');
          if (editing) { editing.focus(); return; }
          setFocus(id || null);
          if (!id) setCreateRequest(n => n + 1);
          assignments.current.focus({ preventScroll: true });
          assignments.current.scrollIntoView?.({ block: 'start' });
        } else {
          store.setActiveView(view, { view, id });
        }
      };
      const openSettings = (section = 'general') => store.openDotsSettings(section);
      const hasAssignments = typeof DotsAssignments === 'function';
      const brief = pending.length
        ? say('Waiting for your decision', 'Нужно ваше решение')
        : review ? say('Check the assignment', 'Проверьте поручение')
        : next ? next.label + ' · ' + time(next.stamp)
        : running.length ? say('Work in progress', 'Работа идёт')
        : active.length ? say('Your assignments', 'Ваши поручения')
        : changes.length ? say('No decisions pending', 'Запросов на подтверждение нет')
        : say('What can I take care of?', 'Что мне поручить?');
      const focus = pending[0] || review || next?.mission || running[0] || active[0] || chat;
      let headline, action, open;
      if (pending.length) {
        headline = say('Review the details before allowing an action.', 'Проверьте детали запроса, прежде чем разрешить действие.');
        action = pending.length === 1 ? say('Review request', 'Проверить запрос') : say('All requests', 'Все запросы');
        open = () => go('approvals', pending.length === 1 ? focus.id : undefined);
      } else if (hasAssignments && (review || next || (active.length && !running.length))) {
        headline = focus.title;
        action = say('View assignment', 'К поручению');
        open = () => go('assignment', focus.id);
      } else if (running.length) {
        headline = dotsProgressLabel(snap.botActivityByBot[running[0].id], running[0].name, t);
        action = say('Open chat', 'В чат');
        open = () => store.selectBot(running[0].id);
      } else if (hasAssignments) {
        headline = say('Set a goal and decide how to check the result.', 'Задайте цель и укажите, как проверить результат.');
        action = say('New assignment', 'Дать поручение');
        open = () => go('assignment');
      } else {
        headline = chat?.name;
        action = say('Open chat', 'В чат');
        open = () => store.selectBot(chat.id);
      }
      const mascot = bots.get(focus?.botId) || bots.get(focus?.id) || chat;
      const heading = (name, count, extra) => h('div', { className: 'dots-today-heading' },
        h('h3', null, name), count > 0 && h('span', { className: 'dots-today-count' }, String(count)), extra);
      const shortcut = (icon, label, onClick) => h('button', {
        type: 'button', className: 'dots-today-shortcut', onClick,
      }, h(SmallIcon, { kind: icon }), label);
      return h(Fragment, null,
        h(GlobalViewTopbar, {
          store, snap, t, title: t('panel.activityToday'),
          actions: h('button', {
            type: 'button', className: 'dots-bare-icon', title: t('settings.title'),
            'aria-label': t('settings.title'), onClick: () => openSettings(),
          }, h(SmallIcon, { kind: 'sliders', size: 17 })),
        }),
        h('div', { className: 'dots-main-scroll dots-day-scroll' },
          h('div', { className: 'dots-today' },
            h('div', { className: 'dots-today-date' },
              h('span', null, title),
              h('button', { type: 'button', title: t('settings.timezone'), onClick: () => openSettings('alerts') },
                h(SmallIcon, { kind: 'clock', size: 12 }), zone),
              h('button', {
                type: 'button', className: 'dots-try-toggle', ref: toggle, 'aria-expanded': guide,
                onClick: () => setGuide(open => !open), onKeyDown: dismissGuide,
              }, h(SmallIcon, { kind: 'sparkles', size: 14 }), say('What to try', 'Что попробовать'),
                h(SmallIcon, { kind: 'chevron', size: 12 }))),
            guide && h(DotsTryGuide, { store, snap, t, onKeyDown: dismissGuide,
              onAssignment: hasAssignments ? () => go('assignment') : null }),
            h('section', { className: 'dots-today-lead' },
              h(BotMascotAvatar, { bot: snap.botDetailsById[mascot?.id]?.manifest || mascot, size: 54 }),
              h('div', { className: 'dots-today-copy' },
                h('h2', null, brief),
                h('span', null, headline)),
              h('button', { type: 'button', className: 'dots-btn dots-btn-primary', onClick: open }, action,
                h(SmallIcon, { kind: 'chevron-right', size: 13 }))),
            pending.length > 0 && h('section', { className: 'dots-today-decisions' },
              heading(say('Decisions', 'Решения'), pending.length),
              ...pending.slice(0, 3).map(ap => h('button', {
                type: 'button', className: 'dots-today-row', key: ap.id, onClick: () => go('approvals', ap.id),
              },
                h(SmallIcon, { kind: ap.tainted || ap.taintBanner ? 'alert' : 'shield', size: 16 }),
                h('span', { className: 'dots-today-copy' },
                  h('strong', null, dotsDecisionTitle(ap, t)),
                  h('span', null, [bots.get(ap.botId)?.name,
                    ap.tainted || ap.taintBanner ? t('memory.tainted') : '',
                    ap.stepUpRequired || ap.riskTier === 'L4' ? t('approvals.stepUp') : '',
                    ap.expiresAt && say('Until ', 'До ') + time(ap.expiresAt)].filter(Boolean).join(' · '))),
                h(Badge, { tone: ap.riskTier === 'L4' ? 'error' : 'warn' }, dotsValueLabel(t, 'risk', ap.riskTier || 'L3')),
                h(SmallIcon, { kind: 'chevron-right' })))),
            running.length > 0 && h('section', { className: 'dots-today-running' },
              heading(say('Working now', 'Сейчас в работе'), running.length),
              ...running.map(bot => h('div', { key: bot.id, className: 'dots-today-live' },
                h('button', { type: 'button', className: 'dots-today-row', onClick: () => store.selectBot(bot.id) },
                  h(BotMascotAvatar, { bot: snap.botDetailsById[bot.id]?.manifest || bot, size: 32 }),
                  h('span', { className: 'dots-today-copy' }, h('strong', null, bot.name),
                    h('span', null, dotsProgressLabel(snap.botActivityByBot[bot.id], bot.name, t)))),
                h('button', {
                  type: 'button', className: 'dots-btn dots-btn-danger dots-btn-sm',
                  'aria-label': say('Stop current work for ', 'Остановить работу бота ') + bot.name,
                  onClick: () => void store.abortBotRun(bot.id),
                }, h(SmallIcon, { kind: 'stop', size: 13 }), t('actions.stop'))))),
            h('section', { className: 'dots-today-changes' },
              heading(say('What changed', 'Что изменилось'), changes.length,
                shortcut('inbox', t('workspace.inbox'), () => go('inbox'))),
              !changes.length && h('div', { className: 'dots-hint' },
                say('Updates, decisions and assignment results will appear here.', 'Здесь появятся обновления, ваши решения и результаты поручений.')),
              ...changes.slice(0, shown).map(change => h('button', {
                key: change.view + '-' + change.id, type: 'button', className: 'dots-today-row',
                onClick: () => go(change.view, change.id),
              },
                h('time', { dateTime: new Date(change.ms).toISOString() }, change.time),
                h('span', { className: 'dots-today-copy' },
                  h('span', null, [change.label, change.bot?.name].filter(Boolean).join(' · ')),
                  h('strong', null, change.headline),
                  change.note && h('span', null, change.note)),
                h(SmallIcon, { kind: 'chevron-right' }))),
              changes.length > shown && shortcut('chevron', say('Show more', 'Показать ещё'), () => setShown(n => n + 8))),
            typeof DotsAnticipation === 'function' && h(DotsAnticipation, {
              store, snap, t, botId: null, onOpenAssignment: id => go('assignment', id),
            }),
            hasAssignments && h('div', { ref: assignments, tabIndex: -1, className: 'dots-today-assignments' },
              h(DotsAssignments, { store, snap, t, botId: null, createRequest, focusMissionId })),
            h('nav', { className: 'dots-today-links', 'aria-label': t('panel.folderFleet') },
              shortcut('shield', t('workspace.approvals'), () => go('approvals')),
              shortcut('brain', t('workspace.lifeGraph'), () => go('life_graph')),
              shortcut('cpu', t('workspace.audit'), () => go('audit')),
              shortcut('cloud', t('workspace.cloud'), () => go('cloud')),
              shortcut('sliders', t('settings.title'), () => openSettings())))));
    }

    const DOTS_TODAY_CSS = `
.dots-root .dots-global-bar + .dots-gview-toolbar + .dots-main-scroll :is(.dots-card, .dots-feed-item) {
  overflow-wrap: anywhere;
}
.dots-root .dots-global-bar + .dots-gview-toolbar + .dots-main-scroll .dots-card-head > div {
  min-width: 0;
  flex-wrap: wrap;
}
.dots-root .dots-quick-nav {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
  margin: 8px 12px 0;
}
.dots-root .dots-quick-nav button,
.dots-today .dots-today-shortcut,
.dots-today-date button,
.dots-today .dots-today-row {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 6px;
  border: 0;
  border-radius: 9px;
  padding: 6px 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  cursor: pointer;
}
.dots-root .dots-quick-nav button { justify-content: center; padding-inline: 3px; font-weight: 500; }
.dots-root .dots-quick-nav button[aria-current],
.dots-today .dots-today-shortcut:hover,
.dots-today-date button:hover,
.dots-root .dots-quick-nav button:hover {
  background: color-mix(in srgb, var(--dots-accent) 10%, transparent);
  color: var(--dots-accent-text);
}
.dots-root .dots-first-settings { display: flex; padding: 8px 12px 0; justify-content: end; }
.dots-root .dots-day-scroll { padding: clamp(14px, 3cqw, 32px); }
.dots-today {
  width: min(100%, 820px);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 21px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.dots-today > *, .dots-today-assignments > * { min-width: 0; max-width: 100%; }
.dots-today .dots-today-date, .dots-today .dots-today-heading,
.dots-today .dots-today-live, .dots-today .dots-today-links {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dots-today .dots-today-date {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  justify-content: space-between;
  flex-wrap: wrap;
  margin-bottom: -12px;
}
.dots-today .dots-today-date > span::first-letter { text-transform: uppercase; }
.dots-today .dots-today-date button { padding: 3px 4px; font-size: 12px; }
.dots-today .dots-today-date > span { margin-inline-end: auto; }
.dots-today .dots-try-toggle {
  min-height: 32px;
  color: var(--dots-accent-text);
  font-weight: 550;
  white-space: normal;
}
.dots-try-toggle[aria-expanded=true] svg:last-child { transform: rotate(180deg); }
.dots-try-guide {
  padding: clamp(12px, 2cqw, 18px);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 16px;
  background: var(--dots-surface-layer);
}
.dots-try-examples {
  display: grid;
  gap: 10px;
  padding-bottom: 14px;
  margin-bottom: 6px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
  line-height: 1.45;
  font-size: 13px;
}
.dots-try-examples .dots-suggestion-chip {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  color: var(--dots-accent-text);
}
.dots-try-paths {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 265px), 1fr));
  column-gap: 12px;
}
.dots-try-paths .dots-today-row { white-space: normal; }
.dots-try-paths .dots-today-copy > :is(strong, span) { display: block; }
.dots-root .dots-open-try.dots-suggestion-chip {
  color: var(--dots-accent-text);
  white-space: normal;
  overflow-wrap: anywhere;
}
.dots-msg-bubble > .dots-open-try { margin-top: 8px; }
.dots-root .dots-menu-pop:has(.dots-open-try) { max-height: min(460px, 75vh); overflow-y: auto; }
.dots-today .dots-today-lead {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 16px;
  align-items: center;
  padding: clamp(14px, 3cqw, 23px);
  border: 1px solid color-mix(in srgb, var(--dots-accent) 21%, var(--dsw-alias-border-l1));
  border-radius: 18px;
  background: radial-gradient(ellipse at 2% 20%, color-mix(in srgb, var(--dots-accent) 12%, transparent), transparent 70%),
    var(--dots-surface-layer);
}
.dots-today .dots-today-lead h2, .dots-today .dots-today-heading h3 {
  margin: 0;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  font-size: 15px;
  line-height: 1.3;
}
.dots-today .dots-today-lead h2 { font-size: clamp(17px, 3.2cqw, 22px); letter-spacing: -.025em; }
.dots-today .dots-today-lead .dots-btn { max-width: 100%; height: auto; min-height: 34px; white-space: normal; }
.dots-today .dots-today-heading { flex-wrap: wrap; margin-bottom: 6px; min-height: 27px; }
.dots-today .dots-today-count { font-size: 13px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
.dots-today .dots-today-heading button { margin-inline-start: auto; color: var(--dots-accent-text); }
.dots-today .dots-today-row {
  text-align: start;
  width: 100%;
  gap: 12px;
  padding: 10px 8px;
  font-size: 13.5px;
}
.dots-today .dots-today-row:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dots-surface-layer)); }
.dots-today .dots-today-row > svg, .dots-today .dots-today-live > button:last-child { flex: none; }
.dots-today .dots-today-copy { flex: 1; min-width: 0; display: grid; gap: 2px; }
.dots-today .dots-today-copy > span, .dots-today .dots-today-copy > strong {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.dots-today .dots-today-copy > strong { color: var(--dsw-alias-label-primary); font-weight: 550; }
.dots-today .dots-today-copy > span { font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
.dots-today .dots-today-lead .dots-today-copy { gap: 4px; }
.dots-today .dots-today-lead .dots-today-copy > span { font-size: 13.5px; }
.dots-today .dots-today-row time {
  font-variant-numeric: tabular-nums;
  text-align: end;
  font-size: 12px;
  color: var(--dots-accent-text);
}
.dots-today .dots-today-assignments { scroll-margin-block: 16px; }
.dots-today .dots-today-links {
  border-top: 1px solid var(--dsw-alias-border-l1);
  flex-wrap: wrap;
  padding-block: 12px;
}
@container dots-main (max-width: 580px) {
  .dots-today .dots-today-lead { grid-template-columns: auto minmax(0, 1fr); gap: 12px; }
  .dots-today .dots-today-lead .dots-btn { grid-column: 1 / -1; }
  .dots-today .dots-today-row { gap: 7px; padding-inline: 3px; }
  .dots-today .dots-today-row .dots-badge { max-width: 35%; white-space: normal; }
  .dots-root .dots-global-bar .dots-rpanel-back > span { display: none; }
  .dots-root .dots-global-bar:has(.dots-chat-topbar-right .dots-btn) {
    grid-template-columns: auto minmax(0, 1fr);
    height: auto; padding-block: 4px;
  }
  .dots-root .dots-global-bar:has(.dots-chat-topbar-right .dots-btn) .dots-chat-topbar-right {
    grid-column: 1 / -1; flex-wrap: wrap; gap: 4px; justify-content: start;
  }
  .dots-root .dots-global-bar:has(.dots-chat-topbar-right .dots-btn) .dots-chat-topbar-right .dots-bare-icon {
    margin-inline-start: auto;
  }
  .dots-root .dots-global-bar .dots-gview-title-wrap { white-space: normal; text-align: center; font-size: 13px; }
}
@container dots-panel (max-width: 280px) {
  .dots-root .dots-quick-nav button { font-size: 12px; gap: 4px; }
  .dots-root .dots-quick-nav button > svg { display: none; }
}
`;
