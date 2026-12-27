    // Keep ownership in the call overlay. The picker, drawer and floating pill
    // can mount independently without starting another capture or losing Stop.
    function useDiveLiveWindow({ store, call, stopAudio }) {
      const current = useRef(null);
      const [view, setView] = useState(null);
      const allowed = live => live?.active && live.callId && !live.voiceInChat &&
        !live.changingChannel && !live.muted && !live.onHold;
      const owns = s => current.current === s && store.state.call.callId === s.id;
      const control = async (id, action, body) => {
        try {
          if (store.state.call.callId === id) {
            const res = await store.sendCallControl(action, body);
            if (!res && action === 'window_start' && store._lastCallControlError?.action === 'window_start' && store._lastCallControlError?.callId === id) {
              const err = store._lastCallControlError;
              return { ok: false, status: err.status, code: err.code, error: err.message };
            }
            return res;
          }
          // sendCallControl reads the *current* id. A late cleanup must never
          // target the replacement call.
          if (action === 'window_stop') return await store.api(API.CALL_CONTROL, {
            method:'POST', body:{ callId:id, action },
          });
        } catch (err) {
          if (action === 'window_start') {
            return { ok: false, status: err?.status ?? null, code: err?.code ?? null, error: err?.message ?? '' };
          }
        }
        return null;
      };
      const update = (s, changes) => {
        if (!owns(s)) return;
        s.view = { ...s.view, ...changes };
        setView(s.view);
      };
      const end = (s, reason) => {
        if (!owns(s)) return;
        clearInterval(s.timer);
        stopAudio();
        current.current = null;
        setView({ id:s.id, phase:'ended', reason:reason || 'stopped' });
      };
      const stop = async (reason = 'stopped') => {
        const s = current.current;
        if (!s || s.stopping) return;
        s.reason = reason;
        s.stopping = true;
        s.stalled = 0;
        const request = ++s.stopId;
        stopAudio();
        update(s, { phase:'stopping' });
        const result = await control(s.id, 'window_stop');
        if (!owns(s) || request !== s.stopId) return;
        s.stopping = false;
        if (result?.ok) end(s, reason);
        else update(s, { phase:'unconfirmed' });
      };
      const apply = (s, response) => {
        if (!owns(s) || s.stopping) return;
        const v = response?.visual;
        if (!response?.ok || v === undefined) {
          if (!s.reason) void stop('offline');
          return;
        }
        if (v === null || v.phase === 'ended') {
          if (!s.starting || s.reason) end(s, v?.reason || s.reason);
          return;
        }
        if (s.reason) return;
        if (!allowed(store.state.call)) { void stop('paused'); return; }
        if (v.mode !== s.view.mode || (v.route || '') !== s.view.route) { void stop('route'); return; }
        if (!['picking', 'ready', 'reading'].includes(v.phase)) { void stop('capture'); return; }
        update(s, { phase:v.phase, count:Number.isInteger(v.count) ? v.count : 0 });
      };
      const start = async body => {
        const id = call.callId;
        if (current.current || !allowed(store.state.call) || id !== store.state.call.callId) return;
        const s = { id, starting:true, stopId:0, stalled:0, view:{ id, phase:'picking', mode:body.mode, route:body.route, count:0 } };
        current.current = s;
        setView(s.view);
        s.timer = setInterval(async () => {
          if (!owns(s)) return;
          if (s.polling || s.stopping) {
            // A transport can stall without rejecting. Keep Stop available
            // and never present a missing acknowledgement as success.
            if (++s.stalled >= 4) {
              if (s.stopping) {
                s.stopping = false;
                update(s, { phase:'unconfirmed' });
              } else if (!s.reason) void stop('offline');
            }
            return;
          }
          s.stalled = 0;
          s.polling = true;
          const starting = s.starting;
          const result = await control(id, 'window_status');
          s.polling = false;
          // Never let an older status overwrite the start acknowledgment.
          if (s.starting === starting) apply(s, result);
        }, 1500);
        const result = await control(id, 'window_start', body);
        s.starting = false;
        if (!owns(s)) {
          // A picker can finish after Stop or after the drawer is destroyed.
          if (result?.visual && result.visual.phase !== 'ended' && current.current?.id !== id) {
            void control(id, 'window_stop');
          }
          return;
        }
        if (!result?.ok || result.visual === undefined) {
          if (!s.reason && !s.stopping) {
            const raw = String(result?.reason || result?.code || result?.error || '');
            const reason = result?.reason && ['private', 'display', 'changed', 'hidden', 'limit', 'timeout', 'cancelled', 'paused', 'route', 'capture', 'budget', 'empty', 'denied', 'conflict', 'unsupported'].includes(result.reason)
              ? result.reason
              : (raw === 'dive_denied' || result?.status === 403) ? 'denied'
              : (raw === 'dive_changed' || raw === 'source_busy' || result?.status === 409) ? 'conflict'
              : raw === 'dive_route' ? 'route'
              : (raw === 'dive_mac' || raw === 'dive_platform') ? 'unsupported'
              : raw === 'dive_budget' ? 'budget'
              : (raw === 'dive_start' || raw === 'capture') ? 'capture'
              : 'offline';
            end(s, reason);
          }
          return;
        }
        apply(s, result);
      };
      useEffect(() => {
        setView(null);
        const release = () => {
          const s = current.current;
          if (!s || s.id !== call.callId) return;
          clearInterval(s.timer);
          current.current = null;
          stopAudio();
          void control(s.id, 'window_stop');
        };
        const hide = () => { void stop('hidden'); };
        if (typeof window !== 'undefined') window.addEventListener('pagehide', hide);
        return () => {
          if (typeof window !== 'undefined') window.removeEventListener('pagehide', hide);
          release();
        };
      }, [call.callId, call.active]);
      useEffect(() => {
        if (!allowed(call)) void stop('paused');
      }, [call.callId, call.voiceInChat, call.changingChannel, call.muted, call.onHold]);
      const shown = view?.id === call.callId ? view : null;
      return {
        start, stop, view:shown, active:!!shown && shown.phase !== 'ended',
        dismiss:() => setView(null),
        busy:() => !!current.current,
        acceptsSpeech:() => !!current.current && owns(current.current) && !current.current.reason && allowed(store.state.call),
      };
    }

    function diveLiveReason(t, reason) {
      const tr = (en, ru) => dotsText(t, en, ru);
      switch (reason) {
        case 'private': return tr('Private data or an exclusion matched.', 'Обнаружены личные данные или исключение.');
        case 'display': return tr('Display disconnected. Select a window again.', 'Монитор отключён. Выберите окно заново.');
        case 'changed': return tr('The window changed. Select it again.', 'Окно изменилось. Выберите его заново.');
        case 'hidden': return tr('Keep the chosen app in front.', 'Оставьте выбранное приложение на переднем плане.');
        case 'limit': return tr('Reached 60 reads.', 'Достигнут предел в 60 просмотров.');
        case 'timeout': return tr('The sharing time expired.', 'Время показа истекло.');
        case 'cancelled': return tr('Window selection cancelled.', 'Выбор окна отменён.');
        case 'paused': return tr('Resume the call and select the window again.', 'Возобновите звонок и снова выберите окно.');
        case 'route': return tr('The model changed or is unavailable.', 'Модель изменилась или недоступна.');
        case 'capture': return tr('Check window sharing permissions.', 'Проверьте разрешение на показ окна.');
        case 'offline': return tr('Connection lost. Try again.', 'Связь прервалась. Попробуйте ещё раз.');
        case 'budget': return tr('The usage limit was reached.', 'Достигнут лимит расходов.');
        case 'empty': return tr('No readable controls found.', 'Не нашёл доступных для чтения элементов.');
        case 'denied': return tr('Window sharing permission was denied.', 'Доступ к показу окна запрещён.');
        case 'conflict': return tr('Another DeepDive session is already active.', 'Другой сеанс DeepDive уже активен.');
        case 'unsupported': return tr('Live window sharing is unavailable. Check capture permissions and helper support.',
          'Показ окна недоступен. Проверьте права захвата экрана и поддержку модуля.');
        default: return '';
      }
    }

    function DotsDiveLiveStatus({ live, t, compact = false }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const platform = live?.view?.platform || (typeof navigator !== 'undefined' && navigator?.platform) || '';
      const nonMac = /^(win|linux|x11)/i.test(String(platform));
      const l = (key, en, ru) => {
        const v = typeof t === 'function' ? t(key) : null;
        return (v && v !== key) ? v : tr(en, ru);
      };
      const { phase, count, reason, mode, route } = live.view;
      const ended = phase === 'ended';
      const waiting = phase === 'stopping';
      const label = ended ? l('diveLive.ended', 'Window sharing ended', 'Показ окна завершён')
        : phase === 'picking' ? l('diveLive.picking', nonMac ? 'Choose one window on this device' : 'Choose one window on your Mac', nonMac ? 'Выберите одно окно на этом устройстве' : 'Выберите одно окно на Mac')
        : phase === 'unconfirmed' ? l('diveLive.unconfirmed', 'Stop not confirmed. Retry or end the call.', 'Остановка не подтверждена. Повторите или завершите звонок.')
        : waiting ? l('diveLive.stopping', 'Stopping sharing…', 'Останавливаю показ…')
        : phase === 'reading' ? l('diveLive.reading', 'Reading window…', 'Читаю окно…') : l('diveLive.sharing', 'Sharing one window', 'Показ одного окна');
      const detail = ended ? diveLiveReason(t, reason)
        : phase === 'ready' || phase === 'reading' ? [
          mode === 'guide' ? l('diveLive.guide', 'Guide', 'Подсказки') : mode === 'local' ? l('diveLive.local', nonMac ? 'On device' : 'On Mac', nonMac ? 'Локально' : 'На Mac') : l('diveLive.cloud', 'Cloud', 'Облако'),
          compact ? '' : route, count + '/60',
        ].filter(Boolean).join(' · ') : '';
      return h('div', { className:'dots-banner', style:{
        display:'flex', alignItems:'center', gap:6, flexWrap:'wrap', margin:compact ? 0 : '0 12px 6px',
        minWidth:0, fontSize:12, overflowWrap:'anywhere', padding:'6px 8px', flexShrink:0,
      } },
        !ended && h('span', { 'aria-hidden':true, className:'dots-dot is-active dots-pulse-dot' }),
        h('div', { role:'status', style:{ minWidth:0, flex:'1 1 124px' } },
          h('strong', null, label), detail && h('div', { className:'dots-hint' }, detail)),
        h('button', { type:'button', className:'dots-btn dots-btn-sm' + (ended ? '' : ' dots-btn-danger'),
          disabled:waiting, onClick:ended ? live.dismiss : () => void live.stop() },
          ended ? tr('Dismiss', 'Скрыть') : tr('Stop sharing', 'Остановить показ')));
    }

    function DotsDiveLiveSetup({ store, call, bot, t, voiceLabel, onStart, busy }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const l = (key, en, ru) => {
        const v = typeof t === 'function' ? t(key) : null;
        return (v && v !== key) ? v : tr(en, ru);
      };
      const [options, setOptions] = useState(null);
      const [mode, setMode] = useState('guide');
      const [filters, setFilters] = useState('');
      const [cloud, setCloud] = useState(false);
      const [speech, setSpeech] = useState(false);
      const [attempt, setAttempt] = useState(0);
      const mounted = useRef(false);
      useEffect(() => {
        let cancelled = false;
        mounted.current = true;
        setOptions(null);
        setCloud(false);
        setSpeech(false);
        setMode('guide');
        void (async () => {
          let result;
          try { result = await store.sendCallControl('window_options'); } catch {}
          if (!cancelled && store.state.call.callId === call.callId) setOptions(result?.ok ? result : false);
        })();
        return () => { cancelled = true; mounted.current = false; };
      }, [call.callId, attempt]);
      if (options === null) return h('div', { role:'status' }, tr('Checking availability…', 'Проверяю доступность…'));
      if (!options || options.sourceBusy) return h('div', { className:'dots-banner', role:'alert' },
        options?.sourceBusy
          ? tr('DeepDive is busy. In Settings → DeepDive, finish the current session and save or discard any recording.',
            'DeepDive занят. В настройках DeepDive завершите текущий сеанс. Если есть запись, сохраните или удалите её.')
          : tr('Could not check sharing options.', 'Не удалось проверить доступные режимы.'),
        h('button', { type:'button', className:'dots-btn dots-btn-sm', onClick:() => setAttempt(n => n + 1) },
          tr('Retry', 'Повторить')));
      if (!options.supported) return h('div', { className:'dots-hint', role:'status' },
        tr('Live window sharing is unavailable. Check capture permissions and helper support.',
          'Показ окна недоступен. Проверьте права захвата экрана и поддержку модуля.'));
      const exclusions = filters.split(/[,\n]/).map(s => s.trim()).filter(Boolean);
      const invalid = exclusions.length > 16 || exclusions.some(s => s.length > 60 || /[\p{Cc}\p{Cf}]/u.test(s));
      const nonMac = /^(win|linux|x11)/i.test(String(options?.platform || (typeof navigator !== 'undefined' && navigator?.platform) || ''));
      const remote = mode === 'cloud';
      const allowCloudVoice = mode === 'guide' && options.localSpeech === false;
      const route = mode === 'guide' ? '' : remote ? options.cloudRoute : options.localRoute;
      const blocked = busy || invalid || !['guide', 'local', 'cloud'].includes(mode) ||
        (mode !== 'guide' && !route) || (remote && !cloud);
      const start = () => {
        if (blocked || !mounted.current || store.state.call.callId !== call.callId) return;
        const { style, palette } = diveOptions(bot, t);
        onStart({ mode, route, consent:true, cloudConsent:remote && cloud, style, palette, exclusions,
          ...(allowCloudVoice && speech ? { speechConsent:true } : {}) });
      };
      return h('section', { style:{ display:'grid', gap:8, fontSize:12, overflowWrap:'anywhere' } },
        h('strong', null, tr('Share this window until you pause or end the call',
          'Показывать это окно до паузы или завершения звонка')),
        h('div', { className:'dots-hint' }, tr(
          'One read per completed phrase, up to once a second. Sharing ends after 60 reads or 15 minutes. Keep the chosen app in front.',
          'Один просмотр после каждой фразы, не чаще раза в секунду. До 60 просмотров или 15 минут. Оставьте выбранное приложение на переднем плане.')),
        h('label', { className:'dots-field dots-label' }, tr('Window access', 'Доступ к окну'),
          h('select', { className:'dots-select', style:{ width:'100%', minWidth:0 }, value:mode, onChange:e => {
            setMode(e.target.value); setCloud(false); setSpeech(false);
          } },
            h('option', { value:'guide' }, l('diveLive.guideOption', nonMac ? 'Guide on this device' : 'Guide on this Mac', nonMac ? 'Подсказки на устройстве' : 'Подсказки на Mac')),
            h('option', { value:'local', disabled:!options.localRoute }, options.localRoute
              ? l('diveLive.localOption', nonMac ? 'Detailed on this device' : 'Detailed on Mac', nonMac ? 'Подробно на устройстве' : 'Подробно на Mac') + ' · ' + options.localRoute
              : tr('Detailed · no local model', 'Подробно · нет локальной модели')),
            h('option', { value:'cloud', disabled:!options.cloudRoute }, options.cloudRoute
              ? l('diveLive.cloud', 'Cloud', 'Облако') + ' · ' + options.cloudRoute
              : tr('Cloud · no model', 'Облако · нет модели')))),
        h('div', null, remote ? l('diveLive.cloudPrivacy',
          nonMac
            ? 'Only your question, known controls, statuses and positions go to the model. Screenshots and other window text stay on this device.'
            : 'Only your question, known controls, statuses and positions go to the model. Screenshots and other window text stay on this Mac.',
          nonMac
            ? 'Модели передаются ваш вопрос, стандартные элементы, их состояние и расположение. Кадры и остальной текст окна остаются на устройстве.'
            : 'Модели передаются ваш вопрос, стандартные элементы, их состояние и расположение. Кадры и остальной текст окна остаются на Mac.')
          : mode === 'local' ? tr(
            'After privacy checks the local model can read up to 36 recognized lines (3,000 characters), including your own text.',
            'После проверки локальная модель прочитает до 36 распознанных строк (3000 символов), включая ваш текст.') + ' · ' + route
          : l('diveLive.guidePrivacy',
            nonMac
              ? 'Find known controls and their positions on this device without a model.'
              : 'Find known controls and their positions on this Mac without a model.',
            nonMac
              ? 'Поиск знакомых элементов и их расположения на устройстве без модели.'
              : 'Поиск знакомых элементов и их расположения на Mac без модели.')),
        !remote && !(allowCloudVoice && speech) && h('div', { className:'dots-hint' }, options.localSpeech
          ? tr('Local speech is available.', 'Доступна локальная озвучка.')
          : tr('Text replies only. Local speech is unavailable.', 'Ответы только текстом. Локальная озвучка недоступна.')),
        allowCloudVoice && h('label', { style:{ display:'flex', alignItems:'start', gap:6 } },
          h('input', { type:'checkbox', checked:speech, onChange:e => setSpeech(e.target.checked) }),
          tr('Speak hints using the selected cloud voice. The service receives only standard button names and positions.',
            'Озвучивать подсказки выбранным облачным голосом. Сервис получит только стандартные названия кнопок и их расположение.') + ' · ' + voiceLabel),
        h('label', { className:'dots-field dots-label' }, tr('Block apps or words, separated by commas',
          'Блокировать приложения и слова через запятую'),
          h('input', { className:'dots-input', value:filters, autoComplete:'off', spellCheck:false, maxLength:1000,
            placeholder:tr('Optional, e.g. Mail, Payroll', 'Необязательно, например Почта, Зарплата'),
            'aria-invalid':invalid, onChange:e => { setFilters(e.target.value); setCloud(false); setSpeech(false); } })),
        invalid && h('div', { role:'alert' }, tr('Up to 16 entries, 60 printable characters each.',
          'До 16 исключений по 60 печатных символов.')),
        h('div', { className:'dots-hint' }, tr(
          'Private data or a blocked term stops sharing. No tools. Dots does not save these turns.',
          'При обнаружении личных данных или исключений показ остановится. Dots не запускает инструменты и не сохраняет эти реплики.')),
        remote && h('label', { style:{ display:'flex', alignItems:'start', gap:6 } },
          h('input', { type:'checkbox', checked:cloud, onChange:e => setCloud(e.target.checked) }),
          tr('I allow cloud processing by ', 'Разрешаю обработку в облаке моделью ') + route +
            tr(' and sending replies for speech to ', ' и передачу ответов для озвучки в ') + voiceLabel),
        h('button', { type:'button', className:'dots-btn dots-btn-primary', disabled:blocked, onClick:start },
          tr('Allow and choose one window', 'Разрешить и выбрать окно')));
    }
