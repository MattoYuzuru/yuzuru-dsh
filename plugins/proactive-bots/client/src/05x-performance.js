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
        [tr('Save a local choice', 'Сохранение выбора без модели'), data?.timings?.localReceipt],
        [tr('Generated card', 'Карточка от модели'), data?.timings?.form],
        [tr('First model text', 'Первый текст от модели'), data?.timings?.firstText],
        [tr('Longest quiet interval', 'Пауза между обновлениями'), data?.timings?.silence],
        [tr('Calculation', 'Расчёт'), data?.timings?.calculation],
        [tr('Answer from history', 'Ответ по переписке'), data?.timings?.historyAnswer],
        [tr('Reply to a selection', 'Ответ на выбор'), data?.timings?.cardReply],
      ];
      const parallel = [
        [tr('Planner to launch', 'План и запуск'), data?.timings?.handoff],
        [tr('Waiting for a slot', 'Ожидание исполнителя'), data?.timings?.queue],
        [tr('Work on one subtask', 'Выполнение подзадачи'), data?.timings?.lane],
        [tr('Combining findings', 'Сборка ответа'), data?.timings?.synthesis],
        [tr('Parallel job, end to end', 'Вся задача целиком'), data?.timings?.research],
        [tr('Of these, short calculations', 'Из них короткие расчёты'), data?.timings?.parallelCalculation],
      ];
      const sources = [
        [tr('Search with results', 'Поиск с источниками'), data?.timings?.webSearch],
        [tr('Page retrieved', 'Чтение страницы'), data?.timings?.webFetch],
      ];
      const titles = {
        reflex: tr('Quick reply', 'Быстрый ответ'), worker: tr('Main request', 'Основной запрос'),
        calculation: tr('Calculation', 'Расчёт'), historyAnswer: tr('Chat history', 'Поиск в переписке'),
        carry: tr('Transferred chat', 'Перенесённый диалог'),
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
      const stage = ([label, entry], stamp = ms) => {
        if (!entry) return null;
        const total = (entry.count || 0) + (entry.failed || 0);
        const ratio = total ? Math.round(entry.withinTarget / total * 100) : null;
        return h('div', { key: label, className: 'dp-row' },
          h('div', { className: 'dp-name' }, label, h('small', null, tr('Goal ', 'Цель ') + stamp(entry.targetMs))),
          total ? h('div', { className: 'dp-chart' },
            h('div', { className: 'dp-track', 'aria-hidden': true },
              h('i', { style: { width: ratio + '%', background: ratio < 90 ? 'var(--dsw-alias-label-secondary)' : 'var(--dots-accent-text)' } })),
            h('small', null, tr('Within target ', 'В срок ') + entry.withinTarget + '/' + total))
            : h('small', null, tr('No samples', 'Нет замеров')),
          h('div', { className: 'dp-end' }, stamp(entry.p50Ms), entry.count >= 20 && entry.p95Ms != null && h('small', null, 'P95 ' + stamp(entry.p95Ms))));
      };
      const observed = row => row[1]?.count || row[1]?.failed;
      const feedback = data?.chat?.feedback;
      const current = [...rows, ...parallel, ...sources].some(observed) || cols.length > 0;
      const hasCalls = data?.voice?.turns > 0 || data?.voice?.changes?.length > 0;
      // Keep quiet channels out of the way. A goal with no observations
      // is a target, never a latency of zero or a failed measurement.
      const goals = (items) => items.map(([name, item]) => !item?.targetMs ? null :
        h('div', { key: name, className: 'dp-head dp-goal' }, h('span', null, name), h('strong', null, ms(item.targetMs))));
      const stages = (items) => items.filter(observed).map(row => stage(row));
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
          .dots-perf .dp-voice {min-width:0;font-size:12px;overflow-wrap:anywhere}
          .dots-perf .dp-voice summary {cursor:pointer;font-weight:600}
          .dots-perf .dp-voice[open] summary {margin-bottom:10px}
          .dots-perf .dp-goal {font-size:12.5px;line-height:1.55}
          .dots-perf .dp-goal strong {font-weight:550;white-space:nowrap}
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
        data && current && h('div', { className: 'dots-card dp-sheet' },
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
        data && !current && !hasCalls && section(tr('What we measure', 'Что измеряем'), [
          h('div', { className:'dp-copy' }, tr(
            'Try /poll in chat or make a call. Refresh here to see timings without the text or audio.',
            'Наберите /опрос в чате или позвоните боту. Нажмите «Обновить», чтобы увидеть время ответа. Текст и звук сюда не попадают.')),
          h('strong', { style: { fontSize: 13 } }, tr('Chat targets', 'Цели для чата')),
          ...goals([rows[0], rows[1], rows[3], rows[4], rows[6]]),
          h('strong', { style: { fontSize: 13 } }, tr('Parallel work', 'Параллельная работа')),
          ...goals([parallel[0], parallel[4]]),
          ...(data.voice ? [h('strong', { style: { fontSize: 13 } }, tr('Voice calls', 'Звонки')),
            ...goals([[tr('Speech to playback', 'От конца речи до звука'), data.voice.timing?.started]])] : []),
        ]),
        data && rows.some(observed) && section(tr('Chat & cards', 'Чат и карточки'), stages(rows)),
        data?.voice && (hasCalls || current) && h(DotsVoicePerformance, { voice:data.voice, tr, fmt, stage, headline }),
        data && parallel.some(observed) && section(tr('Parallel work', 'Параллельная работа'), stages(parallel)),
        data && sources.some(observed) && section(tr('Public sources', 'Публичные источники'), [
          h('div', { className: 'dp-copy' }, tr(
            'For web-only lookups, Dots counts a search when the service returns a link, and a page when it responds successfully. Check the source to verify a claim.',
            'В режиме веб-поиска Dots засчитывает поиск, если сервис вернул ссылку, а чтение страницы — при успешном ответе сайта. Подтверждение фактов лучше сверить с источником.')),
          ...stages(sources),
        ]),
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
          sum('incomplete') > 0 && h('div', { className: 'dp-copy' }, tr('Incomplete usage reports · ', 'Неполные данные о расходах · ') + fmt(sum('incomplete')) + tr(
            '. Only reported tokens are shown. A paid request may still count against the budget at its reserved amount.',
            '. Здесь видны только известные токены. Для платного запроса в бюджете может остаться зарезервированная сумма.')),
          ...cols.map(r => h('div', { key: r.role, className: 'dp-row' },
            h('div', { className: 'dp-name' }, titles[r.role],
              h('small', null, tr('Calls ', 'Вызовов ') + r.count + (r.failed ? tr(' · errors ', ' · ошибок ') + r.failed : ''))),
            h('div', null, r.measured ? fmt(r.input) + ' / ' + fmt(r.output) : '—',
              h('small', null, tr('input / output', 'вход / выход'))),
            h('div', { className: 'dp-end' }, r.reported ? fmt(r.cached) : '—',
              h('small', null, tr('cached', 'из кэша'))))),
          h('small', null, tr('Shortened optional context · ', 'Запросы с сокращённым контекстом · ') + sum('clipped')),
        ]),
        data && (current || hasCalls) && h('div', { className: 'dp-copy' }, tr(
          'Local goals cover the last 128 samples per track until restart. The median is the typical successful time. After 20 successes, P95 shows the time that covers 95% of them. The first update can be a status, the first model text is measured separately. No message content is recorded here.',
          'Цели заданы в Dots. Храним до 128 замеров на группу до перезапуска, без текста сообщений. Справа указана медиана. После 20 успешных запросов появится P95 — время, за которое завершились 95% из них. Первым откликом может быть статус. Текст от модели замеряется отдельно.')));
    }

    function DotsVoicePerformance({ voice, tr, fmt, stage, headline }) {
      const timing = voice.timing;
      const engine = id => id === 'other' ? tr('Other engine', 'Другой движок')
        : id === 'browser-webspeech' ? tr('System voice', 'Системный голос')
        : (typeof DEFAULT_TTS_ENGINES !== 'undefined' && DEFAULT_TTS_ENGINES.find(e => e.id === id)?.label) || id;
      const duration = n => n == null ? '—' : n < 1000
        ? (n < 10 ? '<10' : fmt(Math.round(n / 10) * 10)) + tr(' ms', ' мс')
        : fmt(Math.round(n / 100) / 10) + tr(' s', ' с');
      const samples = item => tr('samples · ', 'замеров · ') + fmt(item.count);
      const value = (label, item) => headline(label, duration(item.p50Ms), samples(item));
      const failures = voice.recognitionErrors + voice.answerErrors + voice.synthesisErrors + voice.playbackErrors;
      const reasons = {
        manual: tr('Selected manually', 'Выбор в звонке'),
        retry: tr('Local retry requested', 'Запрошен повтор локально'),
        policy: tr('Selection blocked by the local-only setting', 'Выбор запрещён локальным режимом'),
        memory: tr('Insufficient memory. Used the backup engine', 'Не хватило памяти. Включён запасной движок'),
        blocked: tr('Selection blocked by the memory limit', 'Выбор отклонён из-за лимита памяти'),
        rate: tr('Provider limit. Used the backup engine', 'Лимит провайдера. Включён запасной движок'),
        unavailable: tr('Preferred engine unavailable. Used the backup', 'Выбранный движок недоступен. Включён запасной'),
        local: tr('Local-only mode. Used a local engine', 'Локальный режим. Включён местный движок'),
      };
      const measurements = [
        [tr('End-of-speech pause', 'Ожидание конца фразы'), timing.endpoint],
        [tr('Recognition', 'Распознавание'), timing.recognition],
        [tr('After recognition to first phrase', 'После распознавания до фразы'), timing.preparation],
        [tr('Final input to first phrase', 'От приёма до первой фразы'), timing.reply],
        [tr('Phrase to first audio', 'От фразы до аудио'), timing.synthesis],
        [tr('Final input to first audio', 'От приёма до аудио'), timing.audio],
        [tr('Last speech to audio received', 'От речи до получения аудио'), timing.received],
        [tr('Player startup', 'Запуск плеера'), timing.output],
        [tr('Last speech to playback', 'От речи до воспроизведения'), timing.started],
      ];
      const slow = [
        [timing.endpoint, tr('The pause detector is waiting longer. Check the long pauses option.',
          'Дольше ждём конца фразы. Проверьте настройку длинных пауз.')],
        [timing.recognition, tr('Speech recognition is over budget. Try a lighter recognition model.',
          'Распознавание занимает больше времени. Попробуйте менее требовательную модель распознавания.')],
        [timing.preparation, tr('Preparing the first phrase takes longer. Check the fast model in the call.',
          'Первая фраза готовится долго. Проверьте быструю модель в звонке.')],
        [timing.synthesis, tr('Generating audio takes longer. Compare voice engines below.',
          'Синтез занимает много времени. Сравните движки ниже.')],
        [timing.output, tr('The player starts slowly after delivery. Check the output device or system voice.',
          'Плеер долго запускается. Проверьте устройство вывода или системный голос.')],
      ].filter(([item]) => item.count >= 3 && item.p50Ms > item.targetMs)
        .sort(([a],[b]) => (b.p50Ms - b.targetMs) - (a.p50Ms - a.targetMs))[0];
      const summary = [
        tr('Interruptions ', 'Перебиваний ') + fmt(voice.interruptions),
        tr('Errors ', 'Ошибок ') + fmt(failures),
        tr('Unconfirmed starts ', 'Без подтверждения старта ') + fmt(voice.unconfirmed),
      ].join(' · ');
      const detail = [
        tr('Recognition ', 'Распознавание ') + fmt(voice.recognitionErrors),
        tr('Reply ', 'Ответ ') + fmt(voice.answerErrors),
        tr('Synthesis ', 'Синтез ') + fmt(voice.synthesisErrors),
        tr('Playback ', 'Плеер ') + fmt(voice.playbackErrors),
      ].join(' · ');
      return h('section', { className:'dots-card dp-sheet' },
        h('h3', { className:'dots-card-title' }, tr('Voice calls', 'Звонки')),
        !voice.turns && !voice.changes.length ? h('div', { className:'dp-copy' }, tr(
          'Speak during a call to measure speed. Screen sharing and typed messages are excluded.',
          'Произнесите фразу в звонке, чтобы измерить скорость. Показ окна и ввод с клавиатуры не учитываются.')) :
        h('div', { className:'dp-sheet' },
          h('div', { className:'dp-grid' },
            value(tr('Speech to playback', 'От речи до звука'), timing.started),
            value(tr('Recognition', 'Распознавание'), timing.recognition),
            value(tr('First phrase', 'Первая фраза'), timing.reply)),
          h('small', null, tr(
            'Playback includes the final pause. First phrase starts with receipt of the recording and includes recognition. Medians shown.',
            'До звука считаем с конца речи, включая паузу. До первой фразы считаем с приёма записи, включая распознавание. Показаны медианы.')),
          h('div', { className:'dp-copy' }, summary),
          slow && h('div', { className:'dp-copy' }, slow[1]),
          h('details', { className:'dp-voice' },
            h('summary', null, tr('Timings, engines and voice changes', 'Этапы, движки и смена голоса')),
            h('div', { className:'dp-sheet' },
              ...measurements.filter(([, entry]) => entry.count).map(row => stage(row, duration)),
              h('small', null, tr(
                'Player startup runs from receipt of audio or a speech command to a Web Audio clock check or a system speech start event. Device latency is unknown. System voices supply no audio chunks. P95 appears after 20 samples.',
                'Запуск плеера — от получения аудио или команды до старта по часам Web Audio или сигналу системы. Задержка динамиков неизвестна. Системный голос не передаёт аудиопорций. P95 появляется с 20 замеров.')),
              h('strong', null, tr('Errors by stage', 'Ошибки по этапам')),
              h('div', null, detail),
              h('small', null, tr('Filtered or empty recordings ', 'Отфильтрованных и пустых записей ') + fmt(voice.filtered) +
                tr('. Missing start confirmations may mean a pending response or a lost signal.', '. Подтверждение может ещё не прийти или потеряться.')),
              ...voice.byEngine.map(item => h('div', { key:item.kind + item.id, className:'dp-head' },
                h('div', null, engine(item.id), h('small', null,
                  tr('Attempts ', 'Попыток ') + fmt(item.count) + tr(' · errors ', ' · ошибок ') + fmt(item.failed))),
                h('div', { className:'dp-end' }, duration(item.typical.p50Ms),
                  h('small', null, (item.kind === 'stt' ? tr('Recognition · ', 'Распознавание · ') :
                    tr('Speech to playback · ', 'От речи до звука · ')) + samples(item.typical)),
                  item.synthesis?.count > 0 && h('small', null, tr('Synthesis ', 'Синтез ') + duration(item.synthesis.p50Ms) +
                    ' · ' + samples(item.synthesis))))),
              h('strong', null, tr('Voice changes', 'Смена голоса')),
              ...voice.changes.map(c => h('div', { key:[c.reason,c.from,c.to].join('/') },
                engine(c.from) + (c.from === c.to ? '' : ' → ' + engine(c.to)) + ' × ' + fmt(c.count),
                h('small', null, reasons[c.reason]))),
              h('small', null, tr('Replies using a substitute voice ', 'Ответов с подобранным голосом ') + fmt(voice.mapped)),
              h('small', null, tr(
                'Only the last 128 hands-free recordings and 128 engine decisions are counted in memory. No speech, screen content, voice names or identifiers.',
                'В памяти только счётчики и время по последним 128 фразам в режиме свободного разговора и 128 решениям по движкам. Без речи, содержимого окна, имён голосов и личных данных.'))))));
    }
