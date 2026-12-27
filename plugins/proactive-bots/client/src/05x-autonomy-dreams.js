    function DotsDreams({ store, snap, t, profileBotId = null }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const bots = (snap?.bots || []).filter(b => b.status !== 'archived');
      const [selected, setSelected] = useState('');
      const [expanded, setExpanded] = useState(false);
      const inProfile = profileBotId !== null;
      const botId = inProfile ? bots.find(b => b.id === profileBotId)?.id
        : bots.find(b => b.id === selected)?.id || bots.find(b => b.role === 'chief_meta')?.id || bots[0]?.id;
      if (!botId) return null;
      const panel = h(DotsDreamPanel, { key: botId, botId, store, t });
      return h('section', { className: (inProfile ? 'dots-profile-block' : 'dots-card') + ' dots-dreams' },
        h('style', null, `
          .dots-dreams > details > summary { cursor:pointer; }
          .dots-dreams > details[open] > summary { margin-bottom:10px; }
          .dots-dreams .dream-line button { height:auto; white-space:normal; overflow-wrap:anywhere; }
          .dots-dreams .dream-line { display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px; }
          .dots-dreams .dream-line > :is(select,input,button) { width:auto; max-width:100%; }
          .dots-dreams .dream-line > strong { flex:1 1 11rem; }
          .dots-dreams .dream-line label { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; }
          .dots-dreams .dream-line input[type=time] { width:8em; }
          .dots-dreams .dream-log { display:grid; gap:10px; min-width:0; overflow-wrap:anywhere; }
          .dots-dreams .dream-log > details { border-top:1px solid var(--dsw-alias-border-l1); padding-top:10px; }
          .dots-dreams .dream-log summary { cursor:pointer; }
          .dots-dreams .dream-log details[open] > * + * { margin-top:6px; }
          .dots-dreams .dream-state { color:var(--dots-accent-text); font-weight:550; }
        `),
        inProfile ? h('details', { onToggle: e => setExpanded(e.currentTarget.open) },
          h('summary', { className: 'dots-label' }, tr('Dreams · learning for this bot', 'Сны · обучение этого бота')),
          expanded && panel)
        : h('div', { className: 'dream-line' },
          h('strong', { className: 'dots-card-title' }, tr('Dreams · learning from requests', 'Сны · обучение на запросах')),
          h('select', { className: 'dots-select', value: botId, 'aria-label': tr('Dot for learning', 'Бот для обучения'),
            onChange: e => setSelected(e.target.value) },
          ...bots.map(bot => h('option', { key: bot.id, value: bot.id }, bot.name)))),
        !inProfile && panel);
    }

    function DotsDreamPanel({ botId, store, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [view, setView] = useState(null);
      const [time, setTime] = useState('');
      const [local, setLocal] = useState(false);
      const [formatOnly, setFormatOnly] = useState(true);
      const [busy, setBusy] = useState('');
      const [failed, setFailed] = useState(false);
      const seq = useRef(0);
      const request = async (input = null) => {
        const path = '/api/proactive-bots/autonomy';
        const generation = ++seq.current;
        setBusy(input?.action || 'load');
        setFailed(false);
        try {
          const result = input
            ? await store.api(path, { method: 'POST', body: { area: 'dreams', botId, ...input } })
            : await store.api(path + '?area=dreams&botId=' + encodeURIComponent(botId));
          if (generation !== seq.current) return;
          if (result?.botId !== botId) throw new Error();
          setView(result);
          setTime(result.dailyTime);
          setLocal(result.localOnly);
          setFormatOnly(result.formatOnly);
        } catch {
          if (generation === seq.current) setFailed(true);
        } finally {
          if (generation === seq.current) setBusy('');
        }
      };
      useEffect(() => {
        void request();
        return () => { seq.current++; };
      }, [store, botId]);
      useEffect(() => {
        if (!view?.busy || busy || failed) return;
        const timer = setTimeout(() => void request(), 3500);
        return () => clearTimeout(timer);
      }, [view, busy, failed]);
      const button = (label, data, disabled = false) => h('button', { type: 'button',
        className: 'dots-btn dots-btn-sm', disabled: disabled || (!!busy && !(busy === 'run' && data?.action === 'configure' && data.enabled === false)),
        onClick: () => void request(data) }, label);
      const refresh = button(tr('Refresh', 'Обновить'), null);
      const loading = busy === 'run' || view?.busy;
      const status = h('div', { className: 'dots-hint', role: 'status' },
        failed ? tr('Could not update Dreams. Check the connection and refresh.', 'Не удалось обновить сны. Проверьте подключение и обновите данные.')
          : loading ? tr('Reviewers are checking the evidence…', 'Рецензенты проверяют наблюдения…')
            : busy ? tr('Updating…', 'Обновляю…') : null);
      if (!view) return h('div', { className: 'dream-line' }, status, failed && refresh);
      const configure = enabled => ({ action: 'configure', enabled, formatOnly,
        dailyTime: enabled ? time : view.dailyTime, localOnly: enabled ? local : view.localOnly });
      const dirty = time !== view.dailyTime || local !== view.localOnly || formatOnly !== view.formatOnly;
      const digest = view.digest;
      const date = value => new Date(value).toLocaleString(tr('en-US', 'ru-RU'), {
        timeZone: view.timezone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
      });
      const summary = {
        interrupted: tr('Review interrupted. You can try again.', 'Проверка прервалась. Можно повторить.'),
        empty: tr('No new patterns with enough evidence.', 'Новых закономерностей с достаточным числом примеров пока нет.'),
        unavailable: tr('No eligible reviewer responded. No changes.', 'Доступный рецензент не ответил. Ничего не изменилось.'),
        invalid: tr('Review failed validation. No changes.', 'Ответ рецензента не прошёл проверку. Ничего не изменилось.'),
        changed: tr('Evidence changed during review. Run again.', 'Во время проверки появились изменения. Запустите её ещё раз.'),
        reviewed: tr('Applied', 'Применено') + ' ' + digest?.applied + ' / ' + digest?.proposals,
      };
      const labels = {
        weather: tr('Weather · place, period and uncertainty', 'Погода · место, период и неопределённость прогноза'),
        agenda: tr('Calendar · date, time zone and overlaps', 'Календарь · дата, часовой пояс и пересечения'),
        comparison: tr('Compare using the same criteria and mark gaps', 'Сравнивать по общим критериям и отмечать пробелы'),
        table: tr('Show comparisons as tables', 'Показывать сравнения в таблице'),
        concise: tr('Start summaries with a short conclusion', 'Начинать сводки с краткого вывода'),
        steps: tr('Explain instructions step by step', 'Давать инструкции по шагам'),
        sources: tr('Include links in research answers', 'Прикладывать ссылки к исследованиям'),
      };
      const kind = { skill: tr('Skill', 'Навык'), preset: tr('Format', 'Формат'), memory: tr('Memory', 'Память') };
      const state = {
        applied: view.enabled ? tr('Active', 'Действует') : tr('Paused', 'Приостановлено'),
        rejected: tr('No consensus', 'Нет согласия'), corrected: tr('Corrected', 'Исправлено'),
        retired: tr('Evidence withdrawn', 'Основание отозвано'), expired: tr('Expired', 'Срок истёк'),
        undone: tr('Undone', 'Отменено'),
      };
      const why = {
        distinct_requests: tr('repeated on separate days', 'повторялось в разные дни'),
        bounded_reversible: tr('limited to this task and reversible', 'действует в рамках задачи, можно отменить'),
        insufficient: tr('insufficient evidence', 'мало наблюдений'),
        overgeneralization: tr('too broad a conclusion', 'слишком широкое обобщение'),
        one_off_context: tr('may be specific to one situation', 'может относиться к одной ситуации'),
        ambiguous_intent: tr('ambiguous intent', 'намерение неясно'),
        narrow_sample: tr('limited sample', 'мало разных примеров'),
        repeated_template: tr('possible repeated template', 'возможно, повторялся шаблон'),
      };
      const opinion = (label, vote) => h('div', { className: 'dots-hint' },
        [label, why[vote.reason], why[vote.limitation]].join(' · '));
      const entry = item => h('details', { key: item.id },
        h('summary', null, h('span', { className: 'dream-state' }, item.scopePaused && item.state === 'applied' ? tr('Paused', 'Приостановлено') : state[item.state]),
          ' · ', [kind[item.kind], labels[item.code], date(item.reviewedAt)].filter(Boolean).join(' · ')),
        item.proof && h('div', null, tr('Distinct requests', 'Разных запросов'), ' ', item.proof.distinctRequests,
          ' · ', tr('days', 'дней'), ' ', item.proof.days),
        item.votes && opinion(tr('Analyst', 'Аналитик'), item.votes.analyst),
        item.votes && opinion(tr('Skeptic', 'Критик'), item.votes.skeptic),
        item.votes && h('div', { className: 'dots-hint' }, item.votes.sameModel
          ? tr('Two isolated reviews using one model', 'Две отдельные проверки одной моделью')
          : tr('Two different models', 'Две разные модели')),
        item.state === 'applied' && h('div', { className: 'dream-line' },
          h('span', { className: 'dots-hint' }, tr('Until ', 'До ') + date(item.expiresAt),
            (item.localOnly || view.localOnly) && tr(' · local only', ' · только локально')),
          button(tr('Undo and stop suggesting this', 'Отменить и больше не предлагать'), { action: 'undo', reviewId: item.id })),
        item.undoneAt && h('div', { className: 'dots-hint' }, date(item.undoneAt)));
      return h('div', { className: 'dream-log' },
        h('div', { className: 'dots-hint' }, tr(
          'After you enable Dreams, three different requests across two days can form a pattern. Two reviewers must agree before a temporary hint is applied. Your current request takes priority.',
          'После включения нужны три разных запроса за два дня или дольше. Временная подсказка появится, если оба рецензента согласны. Текущий запрос важнее.')),
        view.canLearnTopics && h('div', { className: 'dream-line' },
          h('label', null, tr('Learn from', 'Что учитывать'),
            h('select', { className: 'dots-select', disabled: !!busy, value: formatOnly ? 'format' : 'full',
              onChange: e => setFormatOnly(e.target.value === 'format') },
              h('option', { value: 'format' }, tr('Answer format only', 'Только формат ответа')),
              h('option', { value: 'full' }, tr('Topics and answer format', 'Темы и формат ответа'))))),
        formatOnly && h('div', { className: 'dots-hint' }, tr(
          'Format only. New requests can signal a table, steps, a short summary or sources. Reviews use counters without reading your private memory.',
          'Только формат. В новых запросах учитываются просьбы о таблице, шагах, кратком выводе или ссылках. Проверка использует счётчики без чтения личной памяти.')),
        h('div', { className: 'dream-line' },
          h('label', null, tr('Daily at', 'Ежедневно в'),
            h('input', { type: 'time', className: 'dots-input', value: time, disabled: !!busy, onChange: e => setTime(e.target.value) }),
            view.timezone),
          h('label', null, h('input', { type: 'checkbox', checked: local, disabled: !!busy || view.localBound,
            onChange: e => setLocal(e.target.checked) }), tr('Local models only', 'Только локальные модели'))),
        h('div', { className: 'dots-hint' }, !view.eligible
          ? tr('Learning paused. Check the Dot’s status and memory settings.', 'Обучение недоступно. Проверьте состояние бота и настройки памяти.')
          : local ? tr('Both reviews and hints stay on this device.', 'Проверки и подсказки останутся на этом устройстве.')
            : tr('Allowed providers may receive pattern categories, counts and generic hints. No chat excerpts are sent for review.',
              'Разрешённые провайдеры могут получить категории, счётчики и типовые подсказки. Цитаты из чата на проверку не передаются.')),
        h('div', { className: 'dream-line' },
          button(view.enabled ? tr('Turn off', 'Выключить') : formatOnly
            ? tr('Learn formats only', 'Запоминать только формат') : tr('Enable Dreams', 'Включить сны'), configure(!view.enabled),
            !view.enabled && (!view.eligible || !time)),
          view.enabled && dirty && button(tr('Save', 'Сохранить'), configure(true), !time || !view.eligible),
          view.enabled && button(tr('Review now', 'Проверить сейчас'), { action: 'run' },
            dirty || view.busy || view.paused || !view.available),
          refresh),
        view.enabled && (!view.available || view.paused) && h('div', { className: 'dots-hint' },
          !view.available ? tr('Review service unavailable.', 'Сервис рецензирования недоступен.')
            : tr('Paused. Check this Dot and the global pause.', 'Пауза. Проверьте состояние бота и общую паузу.')),
        (failed || busy || loading) && status,
        digest && !loading && h('div', null, h('strong', null, summary[digest.state]),
          h('div', { className: 'dots-hint' }, date(digest.at), ' · ', tr('Signals', 'Наблюдений'), ' ', digest.scanned,
            ' · ', tr('duplicates', 'повторов'), ' ', digest.duplicates, ' · ', tr('contradictions', 'противоречий'), ' ', digest.blocked)),
        view.history.length > 0 && h('details', { className: 'dream-log' },
          h('summary', null, tr('Review history', 'История решений'), ' · ', view.history.length),
          ...view.history.map(entry)));
    }
