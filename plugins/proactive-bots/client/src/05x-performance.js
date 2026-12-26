function DotsPerformanceSettings({ store, t }) {
      const [data, setData] = useState(null);
      const [state, setState] = useState('loading');
      const [tick, setTick] = useState(0);
      const tr = (en, ru) => dotsText(t, en, ru);
      const locale = detectLocaleLang(t);
      const fmt = n => Number(n).toLocaleString(locale);
      const ms = n => n == null ? '—' : n < 1000 ? fmt(Math.round(n)) + tr(' ms', ' мс')
        : (n / 1000).toLocaleString(locale, { maximumFractionDigits: 2 }) + tr(' s', ' с');
      useEffect(() => {
        let alive = true;
        setState('loading');
        store.api('/api/proactive-bots/performance').then(result => {
          if (!alive) return;
          setData(result);
          setState('ready');
        }, () => { if (alive) setState('error'); });
        return () => { alive = false; };
      }, [store, tick]);
      const rows = [
        [tr('First update', 'Первый отклик'), data?.chat?.feedback],
        [tr('Short answer', 'Короткий ответ'), data?.chat?.direct],
        [tr('Full answer', 'Развёрнутый ответ'), data?.chat?.worker],
        [tr('Local card', 'Карточка без модели'), data?.timings?.local],
        [tr('Generated card', 'Карточка от модели'), data?.timings?.form],
        [tr('First model text', 'Первый текст от модели'), data?.timings?.firstText],
        [tr('Longest quiet interval', 'Пауза между обновлениями'), data?.timings?.silence],
      ];
      const parallel = [
        [tr('Planner to launch', 'План и запуск'), data?.timings?.handoff],
        [tr('Waiting for a slot', 'Ожидание исполнителя'), data?.timings?.queue],
        [tr('Work on one subtask', 'Выполнение подзадачи'), data?.timings?.lane],
        [tr('Combining findings', 'Сборка ответа'), data?.timings?.synthesis],
        [tr('Parallel job, end to end', 'Вся задача целиком'), data?.timings?.research],
      ];
      const titles = {
        reflex: tr('Quick reply', 'Быстрый ответ'), worker: tr('Main request', 'Основной запрос'),
        calculation: tr('Calculation', 'Расчёт'),
        form: tr('Card', 'Генерация карточки'), cardReply: tr('Selection', 'Ответ на выбор'),
        lane: tr('Subtask', 'Подзадача'), synthesis: tr('Synthesis', 'Общий ответ'),
        verification: tr('Verification', 'Проверка'), triage: tr('Triage', 'Оценка события'),
        review: tr('Learning review', 'Проверка памяти'),
      };
      const cols = data?.byRole ?? [];
      const sum = key => cols.reduce((n, r) => n + (r[key] ?? 0), 0);
      const headline = (label, value, note) => h('div', { className: 'dp-value' },
        h('span', null, label), h('strong', null, value), h('small', null, note));
      const section = (name, children) => h('section', { className: 'dots-card dp-sheet' },
        h('h3', { className: 'dots-card-title' }, name), ...children);
      const stage = ([label, entry]) => {
        if (!entry) return null;
        const total = (entry.count || 0) + (entry.failed || 0);
        const ratio = total ? Math.round(entry.withinTarget / total * 100) : null;
        return h('div', { key: label, className: 'dp-row' },
          h('div', { className: 'dp-name' }, label, h('small', null, tr('Goal ', 'Цель ') + ms(entry.targetMs))),
          total ? h('div', { className: 'dp-chart' },
            h('div', { className: 'dp-track', 'aria-hidden': true },
              h('i', { style: { width: ratio + '%', background: ratio < 90 ? 'var(--dsw-alias-label-secondary)' : 'var(--dots-accent-text)' } })),
            h('small', null, tr('Within target ', 'В срок ') + entry.withinTarget + '/' + total))
            : h('small', null, tr('No samples', 'Нет замеров')),
          h('div', { className: 'dp-end' }, ms(entry.p50Ms), h('small', null, 'P95 ' + ms(entry.p95Ms))));
      };
      const feedback = data?.chat?.feedback;
      const heading = h('div', { className: 'dp-head' },
        h('strong', { className: 'dots-card-title' }, tr('This session', 'Текущий сеанс')),
        h('button', { type: 'button', className: 'dots-btn dots-btn-sm', disabled: state === 'loading',
          onClick: () => setTick(n => n + 1) }, h(SmallIcon, { kind: 'refresh' }), tr('Refresh', 'Обновить')));
      return h('div', { className: 'dots-perf' },
        h('style', null, `
          .dots-perf {display:grid;min-width:0;gap:12px;line-height:1.45;font-variant-numeric:tabular-nums;container-type:inline-size}
          .dots-perf .dp-head {display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px}
          .dots-perf .dp-sheet {display:grid;gap:10px;min-width:0}
          .dots-perf .dp-grid {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
          .dots-perf .dp-value {display:grid;gap:3px;align-content:start;overflow-wrap:anywhere;font-size:12px}
          .dots-perf .dp-value strong {font-size:clamp(17px,4.7cqi,23px);line-height:1.22;letter-spacing:-.03em}
          .dots-perf small {display:block;color:var(--dsw-alias-label-secondary);font-size:11.5px;font-weight:400}
          .dots-perf .dp-row {display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr) minmax(65px,.65fr);align-items:center;gap:9px;font-size:12.5px;font-weight:550;min-width:0;overflow-wrap:anywhere}
          .dots-perf .dp-row + .dp-row {border-block-start:1px solid var(--dsw-alias-border-l1);padding-block-start:10px}
          .dots-perf .dp-chart {display:grid;gap:4px;min-width:0}
          .dots-perf .dp-track {height:4px;border-radius:4px;background:var(--dsw-alias-border-l1);overflow:hidden}
          .dots-perf .dp-track i {display:block;border-radius:4px;height:4px}
          .dots-perf .dp-end {text-align:end}
          .dots-perf .dp-end small {white-space:nowrap}
          .dots-perf .dp-copy {font-size:12px;color:var(--dsw-alias-label-secondary)}
          @container (max-width:370px) {
            .dots-perf .dp-row {grid-template-columns:minmax(0,1fr) auto;gap:5px 9px}
            .dots-perf .dp-chart {grid-area:2/1/3/3;display:flex;align-items:center;gap:8px}
            .dots-perf .dp-track {flex:1}
            .dots-perf .dp-end {grid-column:2;grid-row:1}
            .dots-perf .dp-grid {grid-template-columns:1fr}
            .dots-perf .dp-value {grid-template-columns:1fr auto;align-items:center}
            .dots-perf .dp-value small {grid-column:1/-1}
          }
        `),
        heading,
        state === 'error' && h('div', { role: 'alert', className: 'dots-hint' },
          tr('Could not refresh the measurements.', 'Не получилось обновить замеры.')),
        state === 'loading' && !data && h('div', { role: 'status' }, tr('Reading timings…', 'Загружаю замеры…')),
        data && h('div', { className: 'dots-card dp-sheet' },
          h('div', { className: 'dp-grid' },
            headline(tr('First update', 'Первый отклик'), ms(feedback?.p50Ms),
              tr('median of ', 'медиана по замерам · ') + fmt(feedback?.count ?? 0)),
            headline(tr('Local cards', 'Локальные карточки'), fmt(data.timings.local?.count ?? 0),
              tr('without a model call', 'без вызова модели')),
            headline(tr('Cache reads', 'Из кэша'), sum('reported') ? fmt(sum('cached')) : '—',
              sum('reported') ? tr('tokens, reported calls · ', 'токены, замеров · ') + fmt(sum('reported')) : tr('no provider data', 'нет данных провайдера'))),
          h('div', { className: 'dp-copy' }, !feedback?.count && !cols.length && !data.timings.local?.count
            ? tr('Send a message or try /poll to start measuring.', 'Отправьте сообщение или попробуйте /опрос, чтобы получить первые замеры.')
            : tr('Chat errors · ', 'Ошибки в чате · ') + data.chat.failed + tr('   Fast path timeouts · ', '   Таймауты быстрого ответа · ') + data.chat.timedOut)),
        data && section(tr('Chat & cards', 'Чат и карточки'), rows.map(stage)),
        data && section(tr('Parallel work', 'Параллельная работа'), parallel.map(stage)),
        data?.browser?.maxTasks > 0 && section(tr('Background browser', 'Фоновый браузер'), [
          h('div', { className: 'dp-grid' },
            headline('CPU', data.browser.cpuPercent == null ? '—' : data.browser.cpuPercent + '%',
              tr('threshold ', 'порог ') + data.browser.cpuLimitPercent + '%'),
            headline(tr('Memory', 'Память'), data.browser.rssMiB == null ? '—' : fmt(data.browser.rssMiB) + tr(' MiB', ' МиБ'),
              tr('threshold ', 'порог ') + fmt(data.browser.rssLimitMiB) + tr(' MiB', ' МиБ')),
            headline(tr('Task limit', 'Лимит задач'), data.browser.maxTasks, tr('in parallel', 'одновременно'))),
          h('small', null, data.browser.cooldownSeconds > 0
            ? tr('Paused after sustained load for ', 'Пауза после длительной нагрузки · ') + ms(data.browser.cooldownSeconds * 1000)
            : tr('Only the Dots background browser is sampled while active. Persistent excess pauses it.',
              'Замеры идут во время работы фонового браузера Dots. Если нагрузка долго превышает порог, он приостанавливается.')),
        ]),
        cols.length > 0 && section(tr('Where tokens went', 'Расход токенов'), [
          h('div', { className: 'dp-copy' }, tr('Token usage from the model provider. A dash means it was not reported.',
            'Показаны данные провайдера. Прочерк означает, что он не передал значение.')),
          ...cols.map(r => h('div', { key: r.role, className: 'dp-row' },
            h('div', { className: 'dp-name' }, titles[r.role],
              h('small', null, tr('Calls ', 'Вызовов ') + r.count + (r.failed ? tr(' · errors ', ' · ошибок ') + r.failed : ''))),
            h('div', null, r.measured ? fmt(r.input) + ' / ' + fmt(r.output) : '—',
              h('small', null, tr('input / output', 'вход / выход'))),
            h('div', { className: 'dp-end' }, r.reported ? fmt(r.cached) : '—',
              h('small', null, tr('cached', 'из кэша'))))),
          h('small', null, tr('Shortened optional context · ', 'Запросы с сокращённым контекстом · ') + sum('clipped')),
        ]),
        data && h('div', { className: 'dp-copy' }, tr(
          'Local goals cover the last 128 samples per track until restart. The median is the typical successful time. P95 covers 95% of successes. Small samples vary. The first update can be a status, the first model text is measured separately. No message content is recorded here.',
          'Цели заданы в Dots. Храним до 128 замеров на группу до перезапуска, без текста сообщений. Справа указаны медиана и время, за которое завершились 95% успешных запросов. При малом числе замеров значения нестабильны. Первым откликом может быть статус. Текст от модели замеряется отдельно.')));
    }
