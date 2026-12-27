    // DeepDive holds evidence in component state only. The shared store,
    // general settings and event stream never receive a window title or frame.
    const DIVE_API = '/api/proactive-bots/dive';
    const diveRow = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' };
    const diveStack = { display: 'flex', flexDirection: 'column', minWidth: 0, gap: 10 };
    function diveLocale(t, key, enFallback, ruFallback) {
      if (typeof t === 'function') {
        const translated = t(key);
        if (translated && translated !== key) return translated;
      }
      return dotsText(t, enFallback, ruFallback);
    }
    function diveOptions(bot, t) {
      const cfg = resolveMascotConfig(bot);
      return { language: dotsText(t, 'en', 'ru'), style: cfg.style, palette: cfg.palette.id };
    }
    function divePracticeCall(call, botId) {
      return call?.active && call.botId === botId && !call.muted && !call.onHold &&
        !call.voiceInChat && !call.changingChannel ? call.callId : null;
    }
    function diveButton(label, fn, options = {}) {
      return h('button', { type: 'button', className: 'dots-btn dots-btn-sm ' + (options.css || ''),
        disabled: !!options.disabled, onClick: fn, title: options.title },
        options.icon && h(SmallIcon, { kind: options.icon, size: 14 }), label);
    }
    function divePost(store, body) {
      return store.api(DIVE_API, { method: 'POST', body }).then(data => {
        if (!data) throw new Error('dive_missing');
        return data;
      });
    }
    function diveError(t, err) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const l = (key, en, ru) => diveLocale(t, key, en, ru);
      switch (err?.message || err) {
        case 'dive_start': return l('dive.errStart',
          'DeepDive could not open. Check screen capture permissions and native helper availability, or try the demo.',
          'Не удалось открыть DeepDive. Проверьте права захвата экрана и вспомогательный модуль или попробуйте пример.');
        case 'dive_mac':
        case 'dive_platform': return l('dive.errPlatform',
          'Window sharing is unavailable on this device or requires capture permissions.',
          'Показ окна недоступен на этом устройстве или требуются права захвата экрана.');
        case 'private': return l('dive.errPrivate', 'Private information or an excluded app was detected. Recording discarded.',
          'Найдены личные данные или исключённое приложение. Запись удалена.');
        case 'capture': case 'picker': return l('dive.errCapture', 'Could not read the selected window. Check sharing permissions and choose it again.',
          'Не удалось прочитать окно. Проверьте разрешение на показ и выберите окно ещё раз.');
        case 'display': return l('dive.errDisplay', 'Display disconnected. Check the window before continuing.', 'Монитор отключён. Проверьте окно перед продолжением.');
        case 'cancelled': return l('dive.errCancelled', 'Selection cancelled.', 'Выбор отменён.');
        case 'timeout': return l('dive.errTimeout', 'Session time limit reached.', 'Время сеанса истекло.');
        case 'sleep': return l('dive.errSleep', 'Recording stopped when the device went to sleep. Choose the window again.',
          'Запись остановилась при переходе устройства в режим сна. Выберите окно заново.');
        case 'hidden': return l('dive.errHidden', 'Recording stopped. Keep the overlay visible during the demonstration.',
          'Запись остановилась. Оставьте панель видимой во время показа.');
        case 'video': return l('dive.errVideo', 'Choose a local MP4, M4V or MOV up to 15 minutes long.', 'Выберите локальный MP4, M4V или MOV длительностью до 15 минут.');
        case 'empty': return l('dive.errEmpty', 'No steps captured. Mark a visible step before stopping.', 'Нет шагов. Отметьте видимый шаг перед остановкой.');
        case 'dive_route': return l('dive.errRoute', 'The model changed or is unavailable. Reopen review to verify the route.', 'Модель изменилась или недоступна. Откройте проверку заново.');
        case 'dive_budget': return l('dive.errBudget', 'The current spending limits do not allow this analysis.', 'Анализ превышает лимит расходов.');
        case 'dive_selection': return l('dive.errSelection', 'Select up to 24 short steps. Cloud vision needs a frame.', 'Выберите до 24 коротких шагов. Для облачного анализа нужен кадр.');
        case 'dive_shorter': return l('dive.errShorter', 'Select fewer steps for the on-device model.', 'Выберите меньше шагов для локальной модели.');
        case 'dive_analysis': return l('dive.errAnalysis', 'The model returned no usable steps. Continue with local analysis.', 'Модель не вернула подходящие шаги. Доступен локальный разбор.');
        case 'dive_input': return l('dive.errInput', 'Check the length and remove personal data, links and secrets.', 'Проверьте длину. Уберите личные данные, ссылки и секреты.');
        case 'dive_note_template': return l('dive.errTemplate', 'Shorten the note or split it up. Use up to 12 fields per step, written as {{name}}.',
          'Сократите пояснение или разбейте его на части. В каждом шаге допустимо до 12 полей вида {{имя}}.');
        case 'dive_incomplete': return l('dive.errIncomplete', 'Some steps could not be saved. Check app names, reduce the number of fields or select fewer steps. The recording is still available for review.',
          'Не все шаги удалось сохранить. Проверьте названия приложений, сократите число полей или выберите меньше шагов. Запись пока доступна для проверки.');
        case 'DeepDive storage full': return l('dive.errStorageFull', 'The local skill library is full. Free up space in the library and retry before the review expires.',
          'В библиотеке навыков закончилось место. Освободите место и повторите сохранение до конца проверки.');
        default: return err?.status === 409
          ? l('dive.errConflict', 'Another session is open or this one expired. Check DeepDive settings.', 'Уже идёт другой сеанс или истекло время. Проверьте настройки DeepDive.')
          : err?.status === 403 ? l('dive.errForbidden', 'The Dot is paused or access was denied.', 'Бот на паузе или доступ запрещён.')
          : l('dive.errUnavailable', 'DeepDive is unavailable. Check your connection and retry.', tr('DeepDive is unavailable. Check your connection and retry.', 'DeepDive недоступен. Проверьте подключение и повторите.'));
      }
    }

    function DotsDiveSettings({ store, snap, t }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const l = (key, en, ru) => diveLocale(t, key, en, ru);
      const bots = (snap.bots || []).filter(b => b.status !== 'archived');
      const [choice, setChoice] = useState(snap.selectedBotId || '');
      const [state, setState] = useState(null);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState('');
      const [mode, setMode] = useState('local');
      const [automatic, setAutomatic] = useState(false);
      const [multiple, setMultiple] = useState(false);
      const [exclude, setExclude] = useState('');
      const [pendingNote, setPendingNote] = useState(null);
      const [discardId, setDiscardId] = useState(null);
      const [editing, setEditing] = useState(false);
      const [result, setResult] = useState(null);
      const [practicing, setPracticing] = useState(false);
      const sequence = useRef(0);
      const skipNextPoll = useRef(false);
      const errorSource = useRef('');
      const s = state?.session;
      const bot = bots.find(b => b.id === (s?.botId || choice)) ?? bots.find(b => b.status === 'active') ?? bots[0];
      const id = s?.botId || bot?.id;
      const saved = result?.botId === id && !s ? result : null;
      const canStart = !!id && !busy && !editing && bot?.status === 'active' && !snap.settings?.globalPaused;
      const exclusions = exclude.split(/[,\n]/).map(s => s.trim()).filter(Boolean);
      const badFilter = exclusions.length > 16 || exclusions.some(s => s.length > 60 || /[\p{Cc}\p{Cf}]/u.test(s));
      const live = s && ['picking', 'recording', 'paused', 'starting'].includes(s.phase);
      const frozen = s?.phase === 'review';
      const idle = s?.phase === 'idle' && !s.count;
      const writing = s?.source === 'window' && ['recording','paused'].includes(s.phase);
      const empty = idle && s.reason === 'empty';
      // The panel may be reused for a different take without changing its ID.
      // Keep unfinished text local and transfer it only to this take's review.
      const take = s && s.id + '/' + s.startedAt;
      const note = take && pendingNote?.take === take ? pendingNote.text : '';
      useEffect(() => {
        if (!s && !busy && !practicing && !editing && snap.selectedBotId) setChoice(snap.selectedBotId);
      }, [snap.selectedBotId, !!s, !!busy, practicing, editing]);
      useEffect(() => {
        if ((!writing && !empty) || pendingNote?.take !== take) setPendingNote(null);
        if (!frozen) setDiscardId(null);
      }, [take, writing, empty, frozen]);
      const poll = async () => {
        const n = ++sequence.current;
        try {
          const data = await store.api(DIVE_API);
          if (!data) throw new Error();
          if (n === sequence.current) {
            setState(data);
            if (errorSource.current === 'poll') {
              errorSource.current = '';
              setError('');
            }
            store.syncDiveState?.(data);
          }
          return data;
        } catch {
          if (n === sequence.current) {
            errorSource.current = 'poll';
            setError(diveError(t));
          }
          return null;
        }
      };
      useEffect(() => {
        if (busy) return;
        let timer, cancelled = false;
        const schedule = sessionObj => {
          if (cancelled || !sessionObj) return;
          const isLive = ['picking', 'recording', 'paused', 'starting'].includes(sessionObj.phase);
          timer = setTimeout(next, isLive ? 850 : 2000);
        };
        const next = async () => {
          const fresh = await poll();
          if (cancelled) return;
          const cur = fresh && Object.hasOwn(fresh, 'session') ? fresh.session : s;
          schedule(cur);
        };
        if (skipNextPoll.current) {
          skipNextPoll.current = false;
          schedule(s);
        } else {
          void next();
        }
        return () => { sequence.current++; cancelled = true; clearTimeout(timer); };
      }, [store, busy, s?.id, live, practicing]);
      const run = async (action, extra = {}) => {
        if (busy) return;
        sequence.current++;
        errorSource.current = '';
        setError('');
        setBusy(action);
        try {
          const setup = ['demo', 'show', 'window', 'video'].includes(action) ? {
            ...diveOptions(bot, t), mode, continuous: automatic, consent: automatic, multiple: mode === 'local' && multiple,
            exclusions,
          } : {};
          const data = await divePost(store, { botId: id, id: s?.id, action, ...setup, ...extra });
          if (Object.hasOwn(data, 'session')) {
            setState(data);
            skipNextPoll.current = true;
            store.syncDiveState?.(data);
          }
          if (action === 'note' || action === 'discard' || action === 'save') setPendingNote(null);
          if (action === 'save') setChoice(id);
          setResult(action === 'save' ? { ...data, botId:id } : null);
          if (action === 'window') setAutomatic(false);
        } catch (e) {
          errorSource.current = 'action';
          if (state) skipNextPoll.current = true;
          setError(diveError(t, e));
        }
        finally { setBusy(''); }
      };
      const label = {
        idle: l('dive.phaseIdle', 'Island open', 'Панель открыта'),
        starting: l('dive.phaseStarting', 'Starting…', 'Запуск…'),
        picking: l('dive.phasePicking', 'Choose a source on this device', 'Выберите источник на устройстве'),
        recording: l('dive.phaseRecording', 'Recording', 'Идёт запись'),
        paused: l('dive.phasePaused', 'Paused', 'Пауза'),
        review: l('dive.phaseReview', 'Review', 'Проверка'),
        failed: l('dive.phaseFailed', 'Stopped', 'Остановлено'),
        blocked: l('dive.phaseBlocked', 'Blocked', 'Заблокировано'),
      };
      const btn = (title, action, icon, css = '') => diveButton(title, () => run(action), { icon, css, disabled: !!busy });
      return h('div', { style: diveStack },
        h('section', { className: 'dots-card' },
          h('div', { className: 'dots-card-head' },
            h('div', { style: diveRow }, h(BotMascotAvatar, { bot, size: 38 }),
              h('div', null, h('strong', { className: 'dots-card-title' }, l('dive.title', 'DeepDive', 'DeepDive')),
                h('div', { className: 'dots-hint' }, l('dive.subtitle', 'Teach a Dot by example', 'Обучение на вашем примере')))),
            h('div', { style: diveRow },
              typeof store.openLiveDeepDive === 'function' && diveButton(
                tr('Open Live DeepDive', 'Открыть живой DeepDive'),
                () => store.openLiveDeepDive(),
                { icon: 'sparkles', css: 'dots-btn-primary' }),
              typeof store.setDiveOverlayOpen === 'function' && diveButton(
                l('dive.openOverlay', 'Overlay & Draw', 'Панель и рисование'),
                () => store.setDiveOverlayOpen(true),
                { icon: 'palette', disabled: !id }),
              h('select', { className: 'dots-select', style: { width: 'auto', maxWidth: '100%' }, disabled: !!s || !!busy || practicing || editing,
                'aria-label': l('dive.dotToTeach', 'Dot to teach', 'Кого обучить'), value: id || '', onChange: e => { setResult(null); setChoice(e.target.value); } },
                ...bots.map(b => h('option', { key: b.id, value: b.id }, b.name || b.id))))),
          error && h('div', { role: 'alert', className: 'dots-banner dots-banner-error' }, error,
            diveButton(tr('Refresh', 'Обновить'), () => { setError(''); void poll(); })),
          s && !(practicing && idle) && h('div', { role: 'status', className: 'dots-banner' },
            h('div', { style: diveRow }, h(StatusDot, { status: s.phase === 'paused' ? 'paused' : 'active', pulse: s.phase === 'recording' }),
              label[s.phase], s.source === 'demo' && tr(' · sample', ' · пример'),
              s.count > 0 && tr(' · Steps ', ' · Шагов ') + s.count),
            live && s.phase !== 'starting' && btn(l('dive.stop', 'Stop', 'Стоп'), 'stop', 'stop', 'dots-btn-danger'),
            !live && (!frozen ? btn(l('dive.hide', 'Hide', 'Скрыть'), 'discard', 'close')
              : discardId !== s.id ? diveButton(l('dive.discard', 'Discard', 'Удалить запись'), () => setDiscardId(s.id), { icon:'trash', disabled:!!busy })
              : h('div', { style:diveRow },
                l('dive.discardConfirm', 'Discard all steps and notes?', 'Удалить все шаги и пояснения?'),
                btn(l('dive.discardForever', 'Discard permanently', 'Удалить безвозвратно'), 'discard', 'trash', 'dots-btn-danger'),
                diveButton(l('dive.keepReviewing', 'Keep reviewing', 'Продолжить проверку'), () => setDiscardId(null))))),
          s?.reason && !frozen && h('div', { className: 'dots-hint' }, diveError(t, s.reason === 'start' ? 'dive_start' : s.reason)),
          empty && note && h('label', { className:'dots-field dots-label' },
            tr('No steps recorded. Copy this unsaved note before closing or restarting the panel.',
              'Шагов нет. Скопируйте несохранённое пояснение до закрытия панели или нового показа.'),
            h('input', { className:'dots-input', readOnly:true, value:note, autoComplete:'off' })),
          busy && ['show','window','video'].includes(busy) && h('div', { role: 'status', className: 'dots-hint' },
            l('dive.preparingPanel', 'Preparing the native overlay. First launch can take a moment.', 'Готовлю панель наложения. Первый запуск может занять минуту.')),
          !state && !error && h('div', { role: 'status' }, l('dive.checkingAvailability', 'Checking availability…', 'Проверяю доступность…')),
          state && !live && !frozen && !practicing && !editing && !saved && h(Fragment, null,
            !canStart && !busy && h('div', { role:'status', className:'dots-hint' }, snap.settings?.globalPaused
              ? l('dive.resumeDotsHint', 'Resume Dots to start a demonstration.', 'Снимите общую паузу в Dots, чтобы начать показ.')
              : l('dive.chooseActiveDot', 'Choose an active Dot to start.', 'Чтобы начать, выберите активного бота.')),
            h('div', { className: 'dots-card-head' },
              h('span', { className: 'dots-hint' }, l('dive.sampleHint', 'Try four steps with a sample report. No screen access needed.',
                'Попробуйте четыре шага с учебным отчётом. Доступ к экрану не нужен.')),
              diveButton(l('dive.trySample', 'Try sample', 'Открыть пример'), () => run('demo'), { disabled: !canStart || badFilter })),
            state.supported ? h(Fragment, null,
              h('div', { className: 'dots-card-head' },
                h('span', { className: 'dots-label' }, l('dive.howToAnalyze', 'How to analyze', 'Где разбирать')),
                h(Segmented, { label: l('dive.processing', 'Processing', 'Обработка'), value: mode, onChange: setMode, options: [
                  { value: 'local', label: l('dive.modeLocal', 'This device', 'На устройстве') },
                  { value: 'hybrid', label: l('dive.modeHybrid', 'Hybrid', 'Гибрид') },
                  { value: 'cloud', label: l('dive.modeCloud', 'Cloud', 'Облако') }] })),
              h('div', { className: 'dots-hint' }, mode === 'local'
                ? l('dive.localExplain', 'On-device OCR reads text locally. No screenshots are saved. Only the reviewed checklist is kept.',
                  'Локальное распознавание читает текст на устройстве. Кадры не сохраняются. Останется только проверенный список шагов.')
                : mode === 'hybrid'
                  ? l('dive.hybridExplain', 'On-device OCR reads the window. Only text you select and confirm can go to the model.',
                    'Локальное распознавание читает окно. Модели можно отправить только выбранный и подтверждённый текст.')
                  : l('dive.cloudExplain', 'Up to six frames stay in memory for review. Only selected images and text go to the named model after confirmation.',
                    'До шести кадров остаются в памяти для проверки. Только выбранные кадры и текст уйдут указанной модели после подтверждения.')),
              h('label', { className: 'dots-field dots-label' }, l('dive.excludeLabel', 'Exclude apps and words, separated by commas', 'Исключить приложения и слова через запятую'),
                h('input', { className: 'dots-input', value: exclude, maxLength: 300, autoComplete: 'off', 'aria-invalid':badFilter,
                  placeholder: l('dive.excludePlaceholder', 'For example, Calendar, Personnel', 'Например, Календарь, Кадры'), onChange: e => setExclude(e.target.value) })),
              badFilter && h('div', { role:'alert', className:'dots-hint' }, l('dive.excludeError',
                'Use up to 16 exclusions, up to 60 characters each. Remove invisible characters.',
                'Укажите до 16 исключений по 60 символов. Уберите невидимые символы.')),
              mode === 'local' && h('label', { style: diveRow, className: 'dots-label' },
                h('input', { type:'checkbox', checked:multiple, disabled:!!busy, onChange:e => setMultiple(e.target.checked) }),
                l('dive.multipleWindows', 'Select up to six windows together. Local only.', 'Выбрать до шести окон одновременно. Только локально.')),
              h('div', { className: 'dots-card-head' },
                h('strong', { className: 'dots-card-title' }, l('dive.continuousTitle', 'Observe changes continuously', 'Следить за изменениями непрерывно')),
                h(Switch, { checked: automatic, onChange: setAutomatic, disabled: !!busy, label: l('dive.continuousSwitch', 'Continuous mode', 'Непрерывный режим') })),
              h('div', { className: 'dots-hint' }, automatic
                ? l('dive.continuousExplain', 'Selected windows every two seconds for up to 15 min or 120 changes. Switching to another app pauses recording. Stop from the overlay.',
                  'Выбранные окна каждые две секунды, до 15 минут или 120 изменений. В другом приложении включится пауза. Остановить можно с панели.')
                : l('dive.manualExplain', 'Select a source and press Mark step on the overlay after each action. No audio or keystrokes.',
                  'Выберите источник. После каждого действия нажимайте «Отметить шаг» на панели. Звук и нажатия клавиш не записываются.')),
              h('div', { style: diveRow },
                diveButton(automatic ? l('dive.recordChanges', 'Record changes', 'Записать изменения') : multiple && mode === 'local' ? l('dive.chooseWindows', 'Choose windows', 'Выбрать окна') : l('dive.chooseWindow', 'Choose window', 'Выбрать окно'), () => run('window'),
                  { icon: 'play', css: 'dots-btn-primary', disabled: !canStart || badFilter }),
                diveButton(l('dive.videoLimit', 'Video up to 15 min', 'Видео до 15 мин'), () => run('video'), { icon: 'file', disabled: !canStart || badFilter }),
                diveButton(s?.native ? l('dive.updateIsland', 'Update overlay', 'Обновить панель') : l('dive.showIsland', 'Show overlay', 'Показать панель'), () => run('show'),
                  { icon: 'sparkles', disabled: !canStart || badFilter })))
              : h('div', { className: 'dots-hint' }, diveError(t, 'dive_platform'))),
          writing && h(Fragment, null,
            h('div', { className:'dots-hint' }, s.phase === 'paused'
              ? tr('You can add a note while paused. Resume and return to the selected window to continue.',
                'На паузе можно добавить пояснение. Нажмите «Продолжить» и вернитесь к выбранному окну.')
              : !s.manual ? tr('Changes are recorded automatically. Mark important steps on the overlay. Stop to review.',
                'Изменения записываются автоматически. Отмечайте важные шаги на панели. Для проверки нажмите «Стоп».')
              : tr('Mark the result of each action on the overlay. Stop to review the steps.',
                'Отмечайте результат каждого действия кнопкой «Шаг» на панели. Для проверки нажмите «Стоп».')),
            snap.call?.active && snap.call.botId === id && h('div', { className:'dots-hint' }, tr(
              'You can keep talking. To include an explanation in the steps, type it below.',
              'Можно продолжать разговор. Если пояснение должно попасть в шаги, напишите его ниже.')),
            h('div', { style: diveRow },
              s.phase === 'recording' ? btn(l('dive.markStep', 'Mark step', 'Отметить шаг'), 'mark', 'plus', 'dots-btn-primary') : null,
              s.phase === 'recording' ? btn(l('dive.pause', 'Pause', 'Пауза'), 'pause', 'pause') : btn(l('dive.resume', 'Resume', 'Продолжить'), 'resume', 'play')),
            h('label', { className: 'dots-field dots-label' }, l('dive.explainStep', 'Explain a step', 'Поясните шаг'),
              h('input', { className: 'dots-input', value: note, maxLength: 300, autoComplete: 'off', disabled:!!busy,
                onChange: e => setPendingNote({ take, text:e.target.value }), placeholder: tr('Filter the “June” report', 'Отфильтровать отчёт за «июнь»') })),
            diveButton(l('dive.addNote', 'Add note', 'Добавить пояснение'), () => run('note', { note }), { disabled: !!busy || !note.trim() })),
          frozen && (s.source === 'snapshot'
            ? h('div', { className: 'dots-hint' }, tr('Review in chat or call. No data has been sent yet.', 'Проверьте в чате или звонке. Данные ещё не отправлены.'))
            : h(DotsDiveReview, { key: take, session: s, t, store, busy, unfinished:note, editing, onSave: args => run('save', args) })),
          saved && !practicing && h('div', { className:'dots-card-head' },
            h('span', { role:'status', className:'dots-hint' },
              l('dive.savedLocally', 'Saved locally', 'Сохранено локально') + (saved.drafts + saved.updated > 1
                ? tr(' · Skills ', ' · Навыков ') + (saved.drafts + saved.updated) : ''),
              saved.ignored > 0 ? tr(' · Skipped ', ' · Пропущено ') + saved.ignored : null),
            diveButton(l('dive.newDemo', 'New demonstration', 'Новая демонстрация'), () => setResult(null), { disabled:editing }))),
        h(DotsDiveLearning, { store, snap, t, botId: id, refreshKey: saved, editing, setEditing,
          practice: { enabled:!!state && canStart && (!s || idle) && !badFilter, native:state?.supported,
            platform: state?.capabilities?.platform, setPracticing,
            active:practicing, idleId:idle ? s.id : undefined, badFilter,
            options:{ ...diveOptions(bot, t), exclusions },
            callId:divePracticeCall(snap.call, id) } }));
    }

    function DotsDiveReview({ store, t, session, busy, unfinished = '', editing, onSave }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [data, setData] = useState(null);
      const [selected, setSelected] = useState([]);
      const [error, setError] = useState('');
      const [notes, setNotes] = useState(unfinished);
      const [carried] = useState(!!unfinished.trim());
      const [consent, setConsent] = useState(false);
      const [analyzing, setAnalyzing] = useState(false);
      const [attempt, setAttempt] = useState(0);
      const [photo, setPhoto] = useState(null);
      const viewer = useRef(null);
      const expiresAt = session.expiresAt;
      const expired = () => expiresAt && Date.now() >= expiresAt;
      useEffect(() => {
        if (photo !== null && !viewer.current?.open) viewer.current?.showModal?.();
      }, [photo]);
      useEffect(() => {
        if (!expiresAt) return;
        // An offline app can stop receiving owner-status updates. Drop cached
        // text and frames on the same deadline even if polling fails.
        const timer = setTimeout(() => {
          setPhoto(null);
          setData(null);
          setNotes('');
          setSelected([]);
          setConsent(false);
          setError(tr('Review expired. Start a new recording.', 'Время проверки истекло. Начните новую запись.'));
        }, Math.max(0, expiresAt - Date.now()));
        return () => clearTimeout(timer);
      }, [expiresAt]);
      const post = (action, extra) => divePost(store, { action, botId: session.botId, id: session.id, ...extra });
      useEffect(() => {
        let open = true;
        post('review').then(response => {
          if (!open || expired()) return;
          setPhoto(null);
          setData(response);
          setSelected(session.mode === 'local' ? response.events.map((_, i) => i) : []);
          setConsent(false);
          setError('');
        }, e => { if (open) setError(diveError(t, e)); });
        return () => { open = false; };
      }, [store, session.id, attempt]);
      const analyze = async () => {
        if (analyzing || expired() || (!consent && !data.onDevice)) return;
        setAnalyzing(true);
        setError('');
        try {
          const result = await post('analyze', { route: data.route, consent: true, selected });
          if (!expired()) setNotes(prev => [prev.trim(), ...result.notes].filter(Boolean).join('\n'));
        } catch (e) { setError(diveError(t, e)); }
        finally { setConsent(false); setAnalyzing(false); }
      };
      const extra = notes.split('\n').map(line => line.trim()).filter(Boolean);
      const invalidLine = extra.findIndex(line => line.length > 300);
      const total = selected.length + extra.length;
      const issue = invalidLine >= 0
        ? tr('Shorten note ', 'Сократите пояснение №') + (invalidLine + 1) + tr(' to 300 characters or split it into steps.',
          ' до 300 символов или разбейте его на шаги.')
        : extra.length > 24 ? tr('Keep up to 24 extra steps. Current count ', 'Оставьте до 24 пояснений. Сейчас их ') + extra.length + '.'
        : total > 120 ? tr('Up to 120 steps including notes. Deselect or remove ', 'До 120 шагов вместе с пояснениями. Снимите отметки или удалите лишнее. Сверх лимита ') + (total - 120) + '.'
        : editing ? tr('Save or cancel the skill edit below first.', 'Сначала сохраните или отмените правки навыка ниже.') : '';
      const minutes = expiresAt && Math.max(0, Math.ceil((expiresAt - Date.now()) / 60000));
      const choose = next => { setSelected(next.sort((a, b) => a - b)); setConsent(false); };
      const photos = selected.filter(i => data?.events[i].jpeg).length;
      const isCloud = session.mode === 'cloud';
      const clock = event => {
        const sec = Math.max(0, Math.floor((event.atMs || 0) / 1000));
        return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
      };
      const selectionHint = selected.length > 24 ? tr('Select up to 24 short steps for the model.', 'Для модели выберите до 24 коротких шагов.')
        : isCloud && !photos ? tr('Select at least one step with a frame, or create a local draft.',
          'Отметьте хотя бы один шаг с кадром или создайте локальный черновик.')
        : !selected.length ? tr('Select the steps you want to share.', 'Отметьте шаги, которые хотите отправить.') : '';
      const image = photo !== null && data?.events[photo]?.jpeg;
      const closeViewer = () => { viewer.current?.close?.(); setPhoto(null); };
      const alt = tr('Selected window frame', 'Кадр выбранного окна');
      return h('div', { style: diveStack },
        error && h('div', { className: 'dots-banner dots-banner-error', role: 'alert' }, error,
          diveButton(tr('Reload', 'Обновить'), () => setAttempt(n => n + 1))),
        !data && !error ? h('div', { role: 'status' }, tr('Loading steps…', 'Загружаю шаги…')) : null,
        data && h(Fragment, null,
          h('div', { className: 'dots-card-head' },
            h('strong', { className: 'dots-card-title' }, tr('Review steps', 'Проверьте шаги'), ' · ', selected.length, '/', data.events.length),
            diveButton(selected.length ? tr('Clear selection', 'Снять выбор') : tr('Select all', 'Выбрать всё'),
              () => choose(selected.length ? [] : data.events.map((_, i) => i)), { disabled: analyzing })),
          h('div', { className: 'dots-hint' }, tr(
            'Remove private or irrelevant steps. The recording is deleted when you save or time runs out.',
            'Исключите личное и лишнее. Запись удалится при сохранении или по истечении времени.'),
            !!minutes && h('strong', null, minutes === 1 ? tr(' Less than a minute left.', ' Осталось меньше минуты.')
              : tr(' About ', ' Осталось около ') + minutes + tr(' min left.', ' мин.'))),
          h('div', { style: { ...diveStack, maxHeight: 360, overflowY: 'auto', padding: 2 } },
            ...data.events.map((event, i) => h('div', { key: i, className: 'dots-banner', style: { flex: 'none', alignItems: 'start' } },
              h('div', { style: { ...diveStack, flex: 1, overflowWrap: 'anywhere' } },
                h('label', { style: { ...diveRow, flexWrap: 'nowrap', alignItems: 'start', cursor: 'pointer' } },
                  h('input', { type: 'checkbox', disabled: analyzing, checked: selected.includes(i),
                    onChange: e => choose(e.target.checked ? [...selected, i] : selected.filter(j => j !== i)) }),
                  h('span', { style: { flex:1, minWidth:0 } },
                    h('strong', null, (i + 1) + '. ', event.app, ' ', event.kind === 'mark' ? tr('· marked', '· отметка') : ''),
                    h('span', { className:'dots-hint', style:{ fontVariantNumeric:'tabular-nums' } }, ' · ', clock(event)),
                    h('span', { style:{ display:'block' } }, event.note || event.labels.join(' · ') || tr('No readable text', 'Без текста')))),
                event.jpeg && h('button', { type:'button', 'aria-haspopup':'dialog', onClick:() => setPhoto(i),
                  style: { ...diveStack, cursor:'zoom-in', color:'inherit', border:0, background:'transparent', padding:0, alignItems:'center' } },
                  h('img', { alt, src:'data:image/jpeg;base64,' + event.jpeg, draggable:false,
                    style:{ display:'block', maxWidth:'100%', maxHeight:175, borderRadius:6 } }),
                  tr('Inspect full frame', 'Посмотреть кадр целиком')))))),
          image && h('dialog', { ref:viewer, className:'dots-card', 'aria-label':alt, onCancel:e => { e.preventDefault(); closeViewer(); },
            style:{ margin:'auto', color:'var(--dsw-alias-label-primary)', background:'var(--dsw-alias-bg-base)',
              maxWidth:'92vw', maxHeight:'90vh', boxShadow:'0 10px 60px #0004' } },
            h('div', { className:'dots-card-head' },
              h('strong', null, alt + ' · ' + clock(data.events[photo])),
              diveButton(tr('Close preview', 'Закрыть просмотр'), closeViewer)),
            h('div', { tabIndex:0, style:{ overflow:'auto', maxWidth:'85vw', maxHeight:'72vh' } },
              h('img', { alt, src:'data:image/jpeg;base64,' + image, draggable:false, style:{ display:'block', maxWidth:'none', width:'auto' } }))),
          data.onDevice && diveButton(analyzing ? tr('Analyzing…', 'Разбираю…') :
            tr('Suggest steps on this Mac with Apple Intelligence', 'Предложить шаги на Mac с Apple Intelligence'), analyze,
            { icon:'cpu', disabled: busy || analyzing || !selected.length }),
          session.mode !== 'local' && (data.route ? h('div', { style: diveStack },
            selectionHint && h('div', { className:'dots-hint', role:'status' }, selectionHint),
            h('label', { style: { ...diveRow, flexWrap: 'nowrap', fontSize: 12, overflowWrap: 'anywhere' } },
              h('input', { type: 'checkbox', checked: consent, disabled: analyzing || !!selectionHint, onChange: e => setConsent(e.target.checked) }),
              tr('Send selected text', 'Отправить выбранный текст') + (isCloud ? tr(' and frames', ' и кадры') + ' (' + photos + ')' : '') +
                tr(' once to ', ' один раз в ') + data.route + tr('. Model usage may be billed.', '. Возможны расходы.')),
            diveButton(analyzing ? tr('Analyzing…', 'Разбираю…') : tr('Suggest steps with model', 'Предложить шаги с помощью модели'), analyze,
              { icon: 'cloud', disabled: busy || analyzing || !consent || !!selectionHint }))
            : h('div', { className: 'dots-hint' }, tr('No compatible direct model. Local review is still available.',
              'Нет подходящей модели с прямым доступом. Шаги можно разобрать на Mac.'))),
          carried && h('div', { className:'dots-hint', role:'status' }, tr(
            'Your unfinished note was moved here. Edit or remove it before saving. It is not sent for analysis.',
            'Сюда перенесено незавершённое пояснение. Исправьте или удалите его перед сохранением. На анализ оно не отправляется.')),
          h('label', { className: 'dots-field dots-label' },
            tr('Extra steps or model suggestions. Edit before saving, one step per line.', 'Пояснения и подсказки модели. Исправьте до сохранения, по шагу на строку.'),
            h('textarea', { className: 'dots-textarea', rows: 3, value: notes, maxLength: 7223, autoComplete: 'off', disabled:!!busy,
              placeholder: tr('Check the “June” total', 'Проверить итог за «июнь»'), onChange: e => setNotes(e.target.value) })),
          issue && h('div', { role:'alert', className:'dots-hint' }, issue),
          diveButton(tr('Create local draft', 'Создать локальный черновик'), () => onSave({ selected, notes: extra }),
            { disabled: busy || analyzing || !!issue || !total, icon: 'check', css: 'dots-btn-primary' })));
    }

    function DotsDiveShare({ store, snap, t, botId, destination = 'chat', onShare, onPractice }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const l = (key, en, ru) => diveLocale(t, key, en, ru);
      const voice = destination === 'voice';
      const [open, setOpen] = useState(voice);
      const [step, setStep] = useState('idle');
      const [excerpt, setExcerpt] = useState('');
      const [cloud, setCloud] = useState(false);
      const [error, setError] = useState('');
      const [capSupported, setCapSupported] = useState(() => snap?.dive?.supported ?? null);
      const dialog = useRef(null);
      const icon = useRef(null);
      const shortcut = useRef(null);
      const [practiceCall, setPracticeCall] = useState(null);
      const active = useRef(null);
      const pendingShare = useRef(null);
      const epoch = useRef(0);
      const title = l('dive.shareTitle', 'Share one window', 'Показать одно окно');
      const launcher = onPractice ? l('dive.shareLauncher', 'Share a window or practice a skill', 'Показать окно или пройти по шагам') : title;
      const effectiveSupported = snap?.dive?.supported ?? capSupported;
      const discard = () => {
        epoch.current++;
        pendingShare.current = null;
        const session = active.current;
        active.current = null;
        if (session) void divePost(store, { action:'discard', id:session.id, botId:session.botId }).catch(() => {});
      };
      const reset = () => {
        discard();
        setExcerpt(''); setCloud(false); setStep('idle'); setError('');
        if (!voice) setOpen(false);
      };
      useEffect(() => {
        if (open && !voice && !dialog.current?.open) dialog.current?.showModal?.();
        if (open && !voice && snap?.dive?.supported === undefined && capSupported === null && typeof store?.api === 'function') {
          let alive = true;
          void store.api(DIVE_API).then(info => {
            if (!alive || !info) return;
            if (typeof info.supported === 'boolean') {
              setCapSupported(info.supported);
              store.syncDiveState?.(info);
            }
          }).catch(() => {});
          return () => { alive = false; discard(); };
        }
        return discard;
      }, [open, botId, destination]);
      useEffect(() => {
        pendingShare.current = null;
        setExcerpt(''); setCloud(false); setStep('idle'); setError('');
      }, [botId]);
      useEffect(() => {
        if (step !== 'review' || !active.current?.expiresAt) return;
        const timer = setTimeout(() => {
          discard();
          setExcerpt('');
          setCloud(false);
          setStep('idle');
          setError(diveError(t, 'timeout'));
        }, Math.max(0, active.current.expiresAt - Date.now()));
        return () => clearTimeout(timer);
      }, [step, botId]);
      const start = async () => {
        if (effectiveSupported === false) {
          setError(diveError(t, 'dive_platform'));
          return;
        }
        const generation = ++epoch.current;
        pendingShare.current = null;
        setError('');
        setStep('waiting');
        try {
          const bot = snap.bots?.find(b => b.id === botId) || { id: botId };
          const data = await divePost(store, { action:'snapshot', botId, ...diveOptions(bot, t) });
          const session = data.session;
          if (!session?.id || generation !== epoch.current) {
            if (session?.id) void divePost(store, { action:'discard', botId, id:session.id }).catch(() => {});
            return;
          }
          active.current = session;
          let view = session;
          let polls = 0;
          const maxPolls = 150;
          const deadline = Date.now() + 90000;
          while (generation === epoch.current && ['starting', 'picking', 'recording'].includes(view?.phase) && view.id === session.id) {
            if (polls++ >= maxPolls || Date.now() >= deadline) throw new Error('timeout');
            await new Promise(resolve => setTimeout(resolve, 600));
            if (generation !== epoch.current) return;
            view = (await store.api(DIVE_API))?.session;
          }
          if (generation !== epoch.current) return;
          if (!view || view.id !== session.id || view.phase !== 'review') throw new Error(view?.reason || 'capture');
          const result = await divePost(store, { action:'review', id:session.id, botId });
          if (generation !== epoch.current) return;
          active.current = result.session;
          const text = result.events.flatMap(e => e.labels).join('\n').slice(0, 1500);
          if (!text.trim()) throw new Error('empty');
          setExcerpt(text);
          setStep('review');
        } catch (e) {
          if (epoch.current !== generation) return;
          discard();
          setError(diveError(t, e));
          setStep('idle');
        }
      };
      const send = async () => {
        const session = active.current;
        if ((!session && !pendingShare.current) || !excerpt.trim() || (voice && !cloud)) return;
        const generation = epoch.current;
        setError('');
        setStep('sending');
        try {
          const prompt = excerpt.trim();
          let shareId = pendingShare.current?.prompt === prompt && pendingShare.current?.localOnly === !cloud
            ? pendingShare.current.shareId : null;
          if (!shareId) {
            const response = await divePost(store, { action:'share', destination, prompt, botId, id:session.id, localOnly:!cloud, cloudConsent:cloud });
            if (epoch.current !== generation || !response.shareId) return;
            shareId = response.shareId;
            pendingShare.current = { shareId, prompt, localOnly:!cloud };
          }
          const result = await onShare(prompt, { shareId, localOnly:!cloud });
          if (result === false || result?.ok === false) throw new Error();
          if (epoch.current === generation) {
            pendingShare.current = null;
            active.current = null;
            reset();
          }
        } catch (e) {
          if (epoch.current !== generation) return;
          if (e?.status === 403 || e?.status === 409) pendingShare.current = null;
          const canRetry = !!(active.current || pendingShare.current);
          setStep(canRetry ? 'review' : 'idle');
          setError(e?.message ? diveError(t, e) : l('dive.deliveryFailed',
            'Delivery failed. Check the selected model and retry.',
            'Не удалось отправить. Проверьте модель и повторите.'));
        }
      };
      const callId = voice && snap.call?.active && snap.call.botId === botId ? snap.call.callId : null;
      if (practiceCall && callId === practiceCall) return h(DotsDiveEntry, {
        key:botId + '/' + callId, botId, store, snap, t, callId,
        onClose:() => { setPracticeCall(null); queueMicrotask(() => shortcut.current?.focus()); },
      });
      const content = h('div', { style: diveStack },
        h('div', { className: 'dots-card-head' },
          h('strong', { className: 'dots-card-title' }, title),
          (!voice || step !== 'idle') && diveButton(tr('Cancel', 'Отмена'), reset, { disabled: step === 'sending' })),
        h('div', { className: 'dots-hint' }, l('dive.shareHint',
          'Choose a window to read one frame on this device. Check the text before sending. No image is shared.',
          'Выберите окно, чтобы распознать один кадр на устройстве. Проверьте текст перед отправкой. Картинка не отправляется.')),
        effectiveSupported === false && h('div', { role:'status', className:'dots-hint' }, diveError(t, 'dive_platform')),
        error && h('div', { role:'alert', className:'dots-banner dots-banner-error' }, error),
        step === 'idle' ? h('div', { style:diveRow },
          diveButton(l('dive.chooseWindow', 'Choose window', 'Выбрать окно'), start,
            { css:'dots-btn-primary', disabled: !botId || effectiveSupported === false }),
          typeof DotsDiveEntry === 'function' && (onPractice || callId) && h('button', { type:'button',
            ref:shortcut, className:'dots-btn dots-btn-sm', title:tr('Use approved skills without sharing a window', 'Одобренные навыки без показа окна'), onClick:() => {
              if (voice) setPracticeCall(callId);
              else { reset(); onPractice(icon.current); }
            } }, l('dive.practiceSkill', 'Practice a skill', 'Пройти по шагам'))) :
        step === 'waiting' || step === 'sending' ? h('div', { role:'status' }, step === 'waiting'
          ? tr('Choose the window and wait for recognition…', 'Выберите окно и дождитесь распознавания…')
          : tr('Sending…', 'Отправляю…')) : h(Fragment, null,
          h('label', { className:'dots-field dots-label' }, tr('Review text · ', 'Проверьте текст · ') + excerpt.length + '/1500',
            h('textarea', { className:'dots-textarea', value:excerpt, maxLength:1500, rows:6,
              autoComplete:'off', onChange:e => { pendingShare.current = null; setExcerpt(e.target.value); setCloud(false); } })),
          h('label', { style:{ ...diveRow, flexWrap:'nowrap', fontSize:12 } },
            h('input', { type:'checkbox', checked:cloud, onChange:e => { pendingShare.current = null; setCloud(e.target.checked); } }),
            voice ? tr('Allow this text in call history and cloud processing, including speech.', 'Разрешаю добавить текст в историю звонка и обработать в облаке, в том числе для озвучки.')
              : tr('Allow cloud model for this text. Otherwise use a local model only.', 'Разрешаю облачную модель для этого текста. Без согласия доступна только локальная модель.')),
          diveButton(voice ? l('dive.sendToCall', 'Send to call', 'Отправить в звонок') : l('dive.sendToChat', 'Send to chat', 'Отправить в чат'), send,
            { css:'dots-btn-primary', disabled: !excerpt.trim() || (voice && !cloud) })));
      if (voice) return content;
      return h(Fragment, null,
        h('button', { type:'button', ref:icon, className:'dots-bare-icon', title:launcher, 'aria-label':launcher, 'aria-haspopup':'dialog', onClick:() => setOpen(true) },
          h('svg', { width:17, height:17, viewBox:'0 0 24 24', fill:'none', stroke:'currentColor', strokeWidth:1.75, strokeLinecap:'round', strokeLinejoin:'round', 'aria-hidden':true },
            h('rect', { x:2, y:3, width:20, height:15, rx:3 }), h('path', { d:'M7 21h10M12 18v3M12 14V7m-3 3 3-3 3 3' }))),
        open && h('dialog', { ref:dialog, className:'dots-card', 'aria-label':title, onCancel:e => { e.preventDefault(); reset(); },
          style:{ margin:'auto', color:'var(--dsw-alias-label-primary)', background:'var(--dsw-alias-bg-base)', width:'min(440px,92vw)', maxHeight:'85vh', overflow:'auto', boxShadow:'0 10px 60px #0004' } }, content));
    }
