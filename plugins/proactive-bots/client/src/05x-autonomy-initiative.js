    const dotsInitiativeCss = `
      .dots-initiative { display:grid; gap:10px; min-width:0; overflow-wrap:anywhere; }
      .dots-initiative .di-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
      .dots-initiative .di-row > strong { flex:1 1 98px; min-width:0; }
      .dots-initiative .di-row > select { width:auto; max-width:100%; min-width:0; flex:0 1 auto; }
      .dots-initiative .di-item { display:grid; gap:6px; min-width:0; }
      .dots-initiative .di-item > .di-row:first-child { row-gap:3px; }
      .dots-initiative .di-item > .di-row:first-child > strong { flex-basis:15rem; }
      .dots-initiative .di-item + .di-item { border-block-start:1px solid var(--dsw-alias-border-l1); padding-block-start:10px; }
      .dots-initiative .di-title { display:flex; gap:6px; align-items:center; color:var(--dots-accent-text); }
    `;

    function useDotsInitiative({ store, snap, t, botId }, today) {
      const [data, setData] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [refresh, setRefresh] = useState(0);
      const generation = useRef(0);
      const tr = (en, ru) => dotsText(t, en, ru);
      const url = '/api/proactive-bots/autonomy';
      const suspended = snap.globalPaused || snap.settings?.dotsEnabled === false;
      const assignments = today && !suspended ? (snap.missions || []).filter(m => m.assignment?.activatedAt
        && ['active', 'waiting_external', 'waiting_approval', 'waiting_local_bridge', 'stalled'].includes(m.status)
        && (!botId || m.botId === botId)) : [];
      const stamp = JSON.stringify([botId, suspended, snap.pausedBots, snap.initiativeRevision,
        (snap.bots || []).map(b => [b.id, b.status, b.revision]), assignments.map(m => [m.id, m.status, m.revision])]);
      const enabled = today && data?.profiles?.some(p => p.style !== 'off' && !p.suspended);
      useEffect(() => {
        if (!enabled) return;
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || !document.hidden) setRefresh(n => n + 1);
        }, 60000);
        return () => clearInterval(timer);
      }, [enabled]);
      useEffect(() => {
        const id = ++generation.current;
        if (!store?.api || (today && !assignments.length)) {
          setData(null);
          return;
        }
        const path = url + '?area=initiative' + (today ? '&view=today' : '')
          + (botId ? '&botId=' + encodeURIComponent(botId) : '');
        store.api(path).then(result => {
          if (id !== generation.current) return;
          setData(result?.available ? result : null);
          setError(old => result?.available ? (old === 'read' ? '' : old) : 'read');
        }).catch(() => {
          if (id === generation.current) { setData(null); setError('read'); }
        });
        return () => { ++generation.current; };
      }, [store, stamp, refresh]);
      const save = async (profile, change) => {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          const result = await store.api(url, { method: 'POST', body: {
            area: 'initiative', botId: profile.botId, version: profile.version, ...change,
          } });
          if (!result?.saved) throw new Error();
          if (store.setState) store.setState(prev => ({ ...prev, initiativeRevision: (prev.initiativeRevision || 0) + 1 }));
          else setRefresh(n => n + 1);
        } catch (e) {
          setError(e?.status === 409 ? 'stale' : 'write');
          setRefresh(n => n + 1);
        } finally { setBusy(false); }
      };
      const status = error ? h('div', { role: 'status', className: 'di-row dots-hint' },
        error === 'stale' ? tr('This changed. Check the latest version.', 'Данные изменились. Проверьте новую версию.')
          : error === 'write' ? tr('Could not save your choice.', 'Не удалось сохранить выбор.')
          : tr('Suggestions unavailable.', 'Подсказки недоступны.'),
        h('button', { type: 'button', className: 'dots-btn dots-btn-sm', onClick: () => { setError(''); setRefresh(n => n + 1); } },
          tr('Refresh', 'Обновить'))) : null;
      return { data, assignments, save, busy, tr, status };
    }

    function DotsInitiative({ store, snap, t }) {
      const { data, save, busy, tr, status } = useDotsInitiative({ store, snap, t }, false);
      const styles = {
        off: tr('No suggestions', 'Без подсказок'),
        reserved: tr('Remind · 24 h', 'Напомнить · 24 ч'),
        balanced: tr('Flag risks · 3 days', 'Показать риски · 3 дня'),
        assertive: tr('Anticipate · 7 days', 'Предвидеть · 7 дней'),
        prepare: tr('Prepare a plan · 7 days', 'Подготовить план · 7 дней'),
      };
      return h('section', { className: 'dots-initiative' }, h('style', null, dotsInitiativeCss),
        h('strong', null, tr('Assignment suggestions', 'Подсказки по поручениям')),
        h('div', { className: 'dots-hint' }, tr(
          'Choose how far ahead each Dot looks in Today and Assignments. Chat alerts and draft suggestions are separate options. No model calls or new permissions.',
          'Выберите, за сколько до срока дать подсказку в «Сегодня» и «Поручениях». Предупреждения в чате и предложения черновиков включаются отдельно. Для них не нужны модель и новые права.')),
        status,
        ...(data?.profiles || []).map(p => {
          const name = snap.bots?.find(b => b.id === p.botId)?.name || p.botId;
          return h('div', { key: p.botId, className: 'di-item' },
            h('label', { className: 'di-row' }, h('strong', null, name),
              h('select', { className: 'dots-select', value: p.style, disabled: busy,
                onChange: ev => void save(p, { action: 'set_style', style: ev.target.value }) },
                ...Object.entries(styles).map(([id, label]) => h('option', { key: id, value: id }, label)))),
            p.suspended ? h('div', { className: 'dots-hint' }, tr('Suggestions paused', 'Подсказки на паузе')) : null,
            p.style === 'off' && p.suggested ? h('div', { className: 'dots-hint' }, tr('Profile preference · ', 'Стиль в профиле · ') + styles[p.suggested])
              : p.style === 'prepare' ? h('div', { className: 'dots-hint' }, tr(
                'Also drafts a local timeline and review checklist on assignment updates. Nothing is sent or rescheduled.',
                'При изменении поручения бот сам подготовит план и список для проверки на этом устройстве. Ничего не отправит и не перенесёт.'))
              : p.style === 'balanced' || p.style === 'assertive' ? h('div', { className: 'dots-hint' }, p.style === 'balanced'
                ? tr('Also flags a tight schedule.', 'Также показывает, когда почти не осталось запаса времени.')
                : tr('Also flags a tight schedule, coinciding deadlines and competing starts.', 'Также показывает малый запас времени, совпадающие сроки и близкие запуски.')) : null,
            p.commitmentNeedsStyle && h('div', { className: 'dots-hint' }, tr(
              'To get drafts for promises, select “Anticipate” or “Prepare a plan”, then turn on the checkbox below.',
              'Для черновиков по обещаниям выберите «Предвидеть» или «Подготовить план». Затем включите флажок, который появится ниже.')),
            (p.commitmentsAvailable || p.commitments) && h('label', { className: 'di-row' },
              h('input', { type: 'checkbox', checked: p.commitments, disabled: busy,
                'aria-label': tr('Offer a draft for my promises · ', 'Предлагать черновик по моим обещаниям · ') + name,
                onChange: ev => void save(p, { action: 'set_commitments', enabled: ev.target.checked }) }),
              tr('Offer a draft for my promises', 'Предлагать черновик по моим обещаниям')),
            p.commitmentsAvailable && h('div', { className: 'dots-hint' }, tr(
              'For example, “I promised to prepare a report by Friday.” A button can appear on your new message. Check the date and save a draft yourself. No extra model call.',
              'Например, «Я обещал подготовить отчёт к пятнице». У нового сообщения может появиться кнопка. Вы сами проверите дату и сохраните черновик. Дополнительного запроса к модели нет.')),
            p.style !== 'off' && (p.alertsAvailable || p.alerts) && h('label', { className: 'di-row' },
              h('input', { type: 'checkbox', checked: p.alerts, disabled: busy,
                'aria-label': tr('Assignment alerts in Dots · ', 'Предупреждения в Dots · ') + name,
                onChange: ev => void save(p, { action: 'set_alerts', enabled: ev.target.checked }) }),
              tr('Warn me in Dots', 'Предупреждать в Dots')),
            p.style !== 'off' && p.alertsAvailable && h('div', { className: 'dots-hint' }, tr(
              'In this chat or as a dot on Today for a blocker, a schedule risk, a result to review or a deadline within 6 h. Only when Dots is visible, outside quiet hours. Up to two per Dot and three in total per 24 h.',
              'Если нужна помощь, мало времени, готов результат или до срока не больше 6 часов. В чате бота или отметкой на «Сегодня», когда Dots виден. В тихие часы предупреждений нет. За сутки до двух от бота, до трёх от всех.')),
            p.hiddenCount > 0 ? h('div', { className: 'di-row' }, h('button', {
              type: 'button', className: 'dots-btn dots-btn-sm', disabled: busy,
              onClick: () => void save(p, { action: 'restore' }) },
              tr('Restore hidden suggestions', 'Вернуть скрытые подсказки'))) : null);
        }));
    }

    function dotsForecastText(card, tr, t, zone) {
      const when = iso => formatDateTime(iso, t, zone);
      switch (card.reason) {
        case 'plan': return tr('A draft plan is ready. Check the order of steps.', 'План готов. Проверьте порядок шагов.');
        case 'approval': return tr('Review the pending approval to unblock the next step.', 'Проверьте запрос на подтверждение. Следующий шаг ждёт вашего решения.');
        case 'bridge': return tr('Check the local connection before the next step.', 'Для следующего шага проверьте подключение к компьютеру.');
        case 'blocked': return tr('Review the last result before resuming the assignment.', 'Проверьте последний результат, прежде чем продолжать поручение.');
        case 'review': return tr('All steps are ready for review. Check the result before closing.', 'Все шаги готовы к проверке. Сверьте результат перед завершением.');
        case 'cadence': case 'tight': {
          const last = when(card.earliestLastStepAt);
          return tr(
            `With ${card.remaining} steps left and ${card.cadenceMinutes} min between steps, the last can start no earlier than ${last}. `,
            `Осталось шагов — ${card.remaining}. При интервале ${card.cadenceMinutes} мин последний начнётся не раньше ${last}. `)
            + (card.nextCheckAt && card.startBeforeAt && card.remaining > 1
              ? tr(`The next step must start before ${when(card.startBeforeAt)}. `,
                `При таком интервале ближайший шаг нужно начать до ${when(card.startBeforeAt)}. `) : '')
            + (card.reason === 'cadence'
              ? tr('Check the schedule or start earlier.', 'Проверьте расписание или начните раньше.')
              : tr('There is less than one interval to spare.', 'В запасе меньше одного интервала.'));
        }
        case 'overlap': return card.startConflict ? tr(
          'Another assignment may start in the same 30-second check. This Dot can start only one at a time. Check the order.',
          'Ближайшие запуски двух поручений могут совпасть. Раз в 30 секунд бот запускает не больше одного шага. Проверьте порядок.')
          : tr(`${card.concurrent} assignments share this deadline. Decide which goes first.`,
          `Срок совпадает у ${card.concurrent} поручений. Решите, какое выполнить первым.`);
        default: return tr(`Check the next step before the deadline. ${card.remaining} remaining.`,
          `Проверьте следующий шаг до срока. Осталось шагов — ${card.remaining}.`);
      }
    }

    function dotsInitiativeDraft(draft, mission, tr, t, zone) {
      if (!draft) return null;
      const title = index => mission.steps?.[index]?.title || tr('Step ', 'Шаг ') + (index + 1);
      return h('details', { className: 'dots-details' },
        h('summary', null, tr('Draft plan and review', 'План и проверка')),
        draft.plan.length && mission.deadlineAt ? h('div', { className: 'dots-hint' }, tr(
          'Latest start limits at the current interval. Allow extra time for each step. The schedule has not changed.',
          'Начать нужно раньше указанных дат при текущем интервале. Заложите время на сами шаги. Расписание не изменилось.')) : null,
        draft.plan.length ? h('ol', null, ...draft.plan.map(row => h('li', { key: row.index },
          title(row.index), row.beforeAt ? tr(' · before ', ' · до ') + formatDateTime(row.beforeAt, t, zone) : null))) : null,
        draft.review.length ? h('strong', null, tr('Check the results', 'Проверить результаты')) : null,
        draft.review.length ? h('ul', null, ...draft.review.map(row => h('li', { key: row.index },
          title(row.index), row.references ? tr(' · references ', ' · ссылок ') + row.references : tr(' · no links attached', ' · без ссылок')))) : null);
    }

    function DotsAnticipation(props) {
      const { t, snap } = props;
      const zone = snap.settings?.defaultTimezone;
      const { data, assignments, save, busy, tr, status } = useDotsInitiative(props, true);
      if (!assignments.length || (!data && !status)) return null;
      const cards = (data?.items || []).flatMap(card => {
        const mission = assignments.find(m => m.botId === card.botId && m.id === card.missionId && m.revision === card.revision);
        const profile = data.profiles.find(p => p.botId === card.botId);
        const bot = snap.bots?.find(b => b.id === card.botId);
        if (!mission || !profile || profile.suspended || snap.pausedBots?.includes(card.botId)
            || bot?.status !== 'active' || bot.initiative?.enabled === false || bot.channels?.desktopUi === false) return [];
        return [h('article', { key: card.key, className: 'di-item' },
          h('div', { className: 'di-row' }, h('strong', null, mission.title),
            h('span', { className: 'dots-hint' }, bot.name),
            card.deadlineAt ? h('span', { className: 'dots-hint' }, tr('Due · ', 'Срок · ') + formatDateTime(card.deadlineAt, t, zone)) : null),
          h('div', null, dotsForecastText(card, tr, t, zone)),
          dotsInitiativeDraft(card.draft, mission, tr, t, zone),
          h('div', { className: 'di-row' },
            h('button', { type: 'button', className: 'dots-btn dots-btn-sm', onClick: () => {
              if (props.onOpenAssignment?.(card.missionId)) return;
              const row = document.getElementById('dots-assignment-' + card.missionId);
              row?.scrollIntoView?.({ block: 'center' });
              row?.focus?.({ preventScroll: true });
            } }, tr('Go to assignment', 'К поручению')),
            h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: busy,
              onClick: () => void save(profile, { action: 'hide', key: card.key }) },
              tr('Hide until it changes', 'Скрыть до изменений'))))];
      });
      if (!cards.length && !status) return null;
      return h('section', { className: 'dots-initiative dots-card' }, h('style', null, dotsInitiativeCss),
        h('strong', { className: 'di-title' }, h(SmallIcon, { kind: 'sparkles' }), tr('Looking ahead', 'На что обратить внимание')),
        status, ...cards);
    }
