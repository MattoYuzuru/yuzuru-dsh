    // One component owns the entire run. No parameters or active steps in
    // the shared store. Switching skills, bots or views releases the panel.
    function DotsDivePractice({ skill, guide, practice, post, t, onClose, onRevoke, revoking, setEditing, onCorrected }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const [surface, setSurface] = useState('list');
      const [params, setParams] = useState(guide.sample || {});
      const [consent, setConsent] = useState(false);
      const [voiceId, setVoiceId] = useState(null);
      const [view, setView] = useState(null);
      const [message, setMessage] = useState('');
      const [busy, setBusy] = useState(false);
      // Only ordinals survive the run, and only until this view is closed.
      const [marked, setMarked] = useState([]);
      const [canCorrect, setCanCorrect] = useState(false);
      const [correcting, setCorrecting] = useState(false);
      const correctButton = useRef(null);
      const returnFocus = useRef(false);
      useEffect(() => {
        if (correcting) returnFocus.current = true;
        else if (returnFocus.current) {
          returnFocus.current = false;
          correctButton.current?.focus();
        }
      }, [correcting]);
      const owner = useRef(null);
      const epoch = useRef(0);
      const windowMode = surface === 'window';
      const voice = !!practice.callId && voiceId === practice.callId;
      const release = id => { if (id) void post({ action:'practice.stop', id }).catch(() => {}); };
      const clear = () => {
        epoch.current++;
        const id = owner.current;
        owner.current = null;
        release(id);
        practice.setPracticing(false);
      };
      useEffect(() => clear, []);
      const end = reason => {
        clear();
        setView(null); setBusy(false); setParams(guide.sample || {}); setVoiceId(null); setConsent(false);
        const review = !skill.pendingCorrection && (reason === 'finished' || reason === 'stopped');
        setCanCorrect(review);
        if (!review) setMarked([]);
        const reasons = {
          finished:tr('Practice complete. Check your result independently.', 'Практика завершена. Сверьте результат самостоятельно.'),
          stopped:tr('Practice stopped.', 'Практика остановлена.'),
          private:tr('Privacy check stopped practice.', 'Сработал фильтр приватности. Практика остановлена.'),
          changed:tr('The selected window changed or lost focus.', 'Окно изменилось или потеряло фокус.'),
          revoked:tr('Access changed. Refresh the skill list.', 'Доступ изменился. Обновите список навыков.'),
          start:diveError(t, 'dive_start'), cancelled:diveError(t, 'cancelled'), timeout:diveError(t, 'timeout'),
          capture:diveError(t, 'capture'), display:diveError(t, 'display'),
        };
        setMessage(reasons[reason] || tr('Practice ended. Check your connection and start again.',
          'Практика прервалась. Проверьте подключение и начните заново.'));
        if (reason === 'revoked') practice.recheck?.();
      };
      const start = async () => {
        if (busy || !practice.enabled || (windowMode && !consent)) return;
        const token = ++epoch.current;
        setBusy(true);
        setMessage('');
        setCanCorrect(false);
        setMarked([]);
        practice.setPracticing(true);
        try {
          const data = await post({ action:'practice.start', id:skill.id, revision:skill.revision,
            ...practice.options, surface, consent:windowMode && consent, params,
            ...(practice.idleId ? { idleId:practice.idleId } : {}),
            ...(voice ? { voiceConsent:true, callId:voiceId } : {}) });
          if (epoch.current !== token) { release(data?.practice?.id); return; }
          if (!data?.practice?.id) throw new Error();
          owner.current = data.practice.id;
          setView(data.practice);
          setParams({});
        } catch (e) {
          if (epoch.current !== token) return;
          practice.setPracticing(false);
          setConsent(false);
          setVoiceId(null);
          setMessage(e?.status === 400 ? diveError(t, 'dive_input') : e?.status === 409
            ? tr('Close other DeepDive sessions and refresh this skill.', 'Закройте другие сеансы DeepDive и обновите список навыков.')
            : diveError(t, e));
          if (e?.status === 409 || e?.status === 403) practice.recheck?.();
        } finally { if (epoch.current === token) setBusy(false); }
      };
      const update = async action => {
        const id = owner.current;
        if (!id || view?.id !== id) return;
        const token = epoch.current;
        if (action !== 'status') setBusy(true);
        try {
          const data = await post({ action:'practice.' + action, id, version:view.version });
          if (token !== epoch.current) return;
          if (!data.practice) { end(data.reason); return; }
          if (data.practice.id !== id || data.practice.expiresAt <= Date.now()) { end('timeout'); return; }
          setView(prev => prev && data.practice.version >= prev.version ? data.practice : prev);
        } catch (e) {
          if (token !== epoch.current) return;
          // A voice or notch command may have won the same step. Refresh
          // instead of replaying the owner's previous action on the new step.
          if (action !== 'status' && e?.status === 409) await update('status');
          else end(e?.status === 403 ? 'revoked' : 'offline');
        } finally { if (token === epoch.current && action !== 'status') setBusy(false); }
      };
      useEffect(() => {
        if (!view) return;
        const timer = setTimeout(() => { void update('status'); }, view.phase === 'starting' ? 850 : 2000);
        const remaining = view.expiresAt - Date.now();
        const expiry = setTimeout(() => end(remaining <= 16000 ? 'timeout' : 'offline'), Math.max(0, Math.min(16000, remaining)));
        return () => { clearTimeout(timer); clearTimeout(expiry); };
      }, [view]);

      const hint = text => h('div', { className:'dots-hint' }, text);
      const row = (...items) => h('div', { style:diveRow }, ...items);
      const btn = (label, action, css, disabled = false) => diveButton(label, action,
        { css, disabled:busy || revoking || disabled });
      const check = (label, checked, onChange) => h('label', { style:{ ...diveRow, flexWrap:'nowrap', alignItems:'start' }, className:'dots-label' },
        h('input', { type:'checkbox', checked, onChange:e => onChange(e.target.checked), disabled:busy, 'aria-label':label }), label);
      const name = tr('Practice view', 'Где проходить шаги');
      const revoke = onRevoke && btn(tr('Revoke skill', 'Отозвать навык'), () => { end('stopped'); return onRevoke(); }, 'dots-btn-danger');
      if (correcting) return h(DotsDiveCorrection, { skill, post, marked, t, setEditing, onClose:() => setCorrecting(false),
        onSaved:updated => {
          setCorrecting(false);
          setCanCorrect(false);
          setMarked([]);
          setMessage(tr('Draft saved locally. Review it in Dots settings → DeepDive.',
            'Черновик сохранён локально. Проверьте его в настройках Dots → DeepDive.'));
          onCorrected?.(updated);
        } });
      if (!view) return h('div', { style:diveStack },
        h('strong', null, guide.title),
        message && h('div', { role:'status', className:'dots-banner' }, message),
        canCorrect && row(h('button', { type:'button', className:'dots-btn dots-btn-sm', disabled:busy || revoking,
          ref:correctButton, onClick:() => { setVoiceId(null); setConsent(false); setCorrecting(true); } }, tr('Correct steps', 'Исправить шаги')),
          marked.length > 0 && hint(tr('Marked · ', 'Отмечены · ') + marked.join(', '))),
        skill.pendingCorrection && hint(tr('Practicing approved v', 'Практика по одобренной версии v') + skill.version.number +
          tr('. A draft is waiting in DeepDive settings.', '. В настройках DeepDive есть черновик с правками.')),
        hint(practice.inCall ? tr('You perform each step. Practice ends in 10 minutes or when you close this view or minimize the call.',
          'Действия выполняете вы. Практика закончится через 10 минут или раньше, если вы закроете этот раздел или свернёте звонок.')
          : tr('Up to 10 minutes on this device. You perform each step. Closing this view clears progress.',
            'До 10 минут на этом устройстве. Действия выполняете вы. При выходе прогресс сбросится.')),
        skill.version.params.length > 0 && hint(guide.sample ? tr('We filled in the demo values. You can change them for this run.',
          'В полях уже стоят значения из примера. Их можно заменить на время практики.')
          : tr('Use fictional values or leave fields empty. The gaps show where the values go.',
            'Укажите вымышленные значения или оставьте поля пустыми. Пропуски в подсказках показывают место подстановки.')),
        h(DotsDiveFields, { version:skill.version, guide, t, params, change:setParams, disabled:busy }),
        hint(tr('Expected result · ', 'Ожидаемый результат · ') + (guide.check || guide.readable(skill.version.outcome))),
        practice.native && h('label', { className:'dots-label' }, name,
          h('select', { className:'dots-select', 'aria-label':name, value:surface, disabled:busy,
            onChange:e => { setSurface(e.target.value); setConsent(false); } },
            h('option', { value:'list' }, tr('Here, no screen access', 'Здесь, без доступа к экрану')),
            h('option', { value:'island' }, tr('Mac panel, no screen access', 'Панель Mac без доступа к экрану')),
            h('option', { value:'window' }, tr('Mac panel with window hints', 'Панель Mac с подсказками по окну')))),
        practice.native && !windowMode && hint(tr('For “Where?” choose the Mac panel with window hints.',
          'Для кнопки «Где?» выберите панель Mac с подсказками по окну.')),
        windowMode && h(Fragment, null,
          hint(tr('Stay in the selected window. Switching away stops practice. A label cannot verify the result.',
            'Оставайтесь в выбранном окне. При переходе в другое окно практика остановится. Надпись не подтверждает результат.')),
          check(tr('Allow a single frame on this Mac per hint request, up to 60. No images or recognized text are saved.',
            'Разрешаю читать один кадр выбранного окна на Mac по каждому запросу подсказки, до 60 раз. Кадры и распознанный текст не сохраняются.'), consent, setConsent)),
        practice.callId && check(tr('Use “DeepDive” commands in this call only. Other speech stays in the normal call. Spoken hints require a local voice.',
          'Принимать команды «Практика, дальше» и «Дипдайв, назад» в этом звонке. Остальные фразы идут в обычный разговор. Для озвучки подсказок нужен локальный голос.'),
          voice, checked => setVoiceId(checked ? practice.callId : null)),
        !practice.callId && hint(tr('For voice commands, start a call with this Dot and unmute before starting practice.',
          'Для голосовых команд до начала практики откройте звонок с этим ботом и включите микрофон.')),
        practice.idleId && !busy && hint(tr('Starting practice will close the empty Mac panel.',
          'При запуске практики пустая панель Mac закроется.')),
        !practice.enabled && !busy && hint(practice.badFilter
          ? tr('Check the exclusions above first.', 'Сначала проверьте исключения выше.')
          : tr('Activate the Dot and close the current DeepDive session first.',
            'Включите бота и закройте текущий сеанс DeepDive.')),
        row(btn(windowMode ? tr('Choose one window', 'Выбрать одно окно') : tr('Start practice', 'Начать практику'), start,
          'dots-btn-primary', !practice.enabled || (windowMode && !consent)),
          btn(tr('Cancel', 'Отмена'), onClose), revoke));
      const waiting = ['starting','picking'].includes(view.phase);
      const paused = view.phase === 'paused';
      const step = tr('Step ', 'Шаг ') + view.step + ' / ' + view.total;
      const commands = [
        !waiting && (paused ? tr('resume', 'продолжить') : view.result ? tr('finish', 'готово') : tr('next', 'дальше')),
        !waiting && !paused && (view.result || view.step > 1) && tr('back', 'назад'),
        !waiting && !paused && tr('pause', 'пауза'),
        view.canRead && !view.reading && tr('hint', 'подсказка'),
        !waiting && tr('which step', 'какой шаг'), tr('stop', 'стоп'),
      ].filter(Boolean);
      return h('div', { style:diveStack },
        h('div', { role:'status', style:diveStack },
          h('strong', null, waiting ? tr('Opening the panel on your Mac…', 'Открываю панель Mac…') :
            paused ? tr('Practice paused', 'Практика на паузе') :
            view.result ? tr('Check the expected result', 'Сверьте ожидаемый результат') : step + (view.app ? ' · ' + view.app : '')),
          !waiting && !paused && h(Fragment, null,
            h('progress', { style:{ width:'100%', height:6, accentColor:'var(--dots-accent)' },
              max:view.total, value:view.step, 'aria-label':step }),
            h('div', { style:{ fontSize:15, overflowWrap:'anywhere' } }, guide.readable(view.text)),
            view.result && guide.check && hint(guide.check),
            !view.result && h('details', null,
              h('summary', { className:'dots-label', style:{ cursor:'pointer' } }, tr('Expected result', 'Ожидаемый результат')),
              hint(guide.check || guide.readable(skill.version.outcome))),
            view.hint && hint(view.hint))),
        windowMode && hint(tr('Use the panel without leaving the selected window. Hint reads it once.',
          'Управляйте шагами на панели, оставаясь в выбранном окне. «Где?» прочитает его один раз.')),
        view.voice && voice && hint(tr('Say “DeepDive”, then ', 'Скажите «Практика» или «Дипдайв», затем ') +
          commands.map(word => tr('“', '«') + word + tr('”', '»')).join(', ') + '.'),
        row(!waiting && !windowMode && (paused
          ? btn(tr('Resume', 'Продолжить'), () => update('resume'), 'dots-btn-primary')
          : h(Fragment, null,
            btn(tr('Back', 'Назад'), () => update('back'), '', view.step === 1 && !view.result),
            btn(view.result ? tr('Finish', 'Готово') : tr('Next', 'Дальше'), () => update(view.result ? 'finish' : 'next'), 'dots-btn-primary'),
            btn(tr('Pause', 'Пауза'), () => update('pause')))),
          diveButton(tr('Stop practice', 'Остановить практику'), () => end('stopped')), revoke),
        !windowMode && !waiting && !paused && !view.result && !skill.pendingCorrection &&
          check(tr('Mark for correction after practice', 'Отметить для правки после практики'), marked.includes(view.step),
            flagged => setMarked(prev => flagged ? [...prev, view.step].sort((a,b) => a - b) : prev.filter(n => n !== view.step))));
    }

    // Work exclusively from unfilled skill steps. Displaying the original
    // beside the edit makes it possible to spot a lost placeholder.
    function DotsDiveCorrection({ skill, post, marked, t, setEditing, onSaved, onClose }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const steps = skill.version.steps;
      const [step, setStep] = useState(marked[0] || 1);
      const [edits, setEdits] = useState({});
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [confirm, setConfirm] = useState(false);
      const picker = useRef(null);
      useEffect(() => {
        setEditing?.(true);
        picker.current?.focus();
        return () => setEditing?.(false);
      }, [setEditing]);
      const original = steps[step - 1].text;
      const changed = n => edits[n] !== undefined && edits[n].normalize('NFKC').trim().replace(/ +/gu, ' ') !== steps[n - 1].text;
      const corrections = steps.flatMap((_, i) => changed(i + 1) ? [{ step:i + 1, text:edits[i + 1] }] : []);
      const empty = corrections.find(c => !c.text.trim());
      const invalid = !corrections.length || !!empty;
      const save = async () => {
        if (busy || invalid) return;
        setBusy(true);
        setError('');
        try {
          const result = await post({ action:'skill.correct', id:skill.id, revision:skill.revision, corrections });
          if (!result?.skill) throw new Error();
          onSaved(result.skill);
        } catch (e) {
          setError(e?.message === 'DeepDive storage full' ? diveError(t, e) : [403,404,409].includes(e?.status)
            ? tr('This skill changed or is unavailable. Close the editor and refresh the list.',
              'Навык изменился или недоступен. Закройте редактор и обновите список.')
            : tr('Could not save. Check the connection, changed steps and {{names}}. Remove private data.',
              'Не удалось сохранить. Проверьте подключение, изменённые шаги и {{имена}}. Уберите личные данные.'));
        } finally { setBusy(false); }
      };
      const label = tr('Step to correct', 'Какой шаг исправить');
      const replacement = tr('New instruction for step ', 'Новая инструкция для шага ') + step;
      const cancel = () => corrections.length ? setConfirm(true) : onClose();
      return h('div', { style:diveStack, onKeyDown:e => {
        if (e.key !== 'Escape' || e.nativeEvent?.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        if (busy) return;
        if (confirm) setConfirm(false); else cancel();
      } },
        h('strong', null, tr('Correct steps', 'Исправить шаги')),
        h('div', { className:'dots-hint' }, tr('Write what to do next time. Keep {{names}} instead of real values. The approved version stays in use until you approve the draft.',
          'Напишите, что делать в следующий раз. Оставьте {{имена}} вместо реальных данных. Прежняя версия действует до одобрения черновика.')),
        h('label', { className:'dots-label' }, label,
          h('select', { ref:picker, className:'dots-select', style:{ maxWidth:'100%' }, 'aria-label':label, value:step, disabled:busy,
            onChange:e => { setStep(Number(e.target.value)); setConfirm(false); } },
            ...steps.map((s, i) => h('option', { key:i, value:i + 1 },
              tr('Step ', 'Шаг ') + (i + 1) + (changed(i + 1) ? tr(' · changed', ' · изменён')
                : marked.includes(i + 1) ? tr(' · marked', ' · отмечен') : '') + ' · ' + s.text)))),
        h('div', { className:'dots-hint', style:{ overflowWrap:'anywhere' } }, tr('Original · ', 'Было · ') + original),
        h('label', { className:'dots-label' }, replacement,
          h('textarea', { className:'dots-input', 'aria-label':replacement, value:edits[step] ?? original, disabled:busy,
            rows:3, maxLength:300, autoComplete:'off', spellCheck:false, style:{ height:'auto', width:'100%', boxSizing:'border-box', resize:'vertical' },
            onChange:e => { setEdits({ ...edits, [step]:e.target.value }); setConfirm(false); setError(''); } })),
        h('div', { role:'status', className:'dots-hint' }, empty ? tr('Fill in step ', 'Заполните шаг ') + empty.step : corrections.length
          ? tr('Changed steps · ', 'Изменены шаги · ') + corrections.map(c => c.step).join(', ')
          : tr('No changes yet.', 'Пока нет изменений.')),
        error && h('div', { role:'alert', className:'dots-hint' }, error),
        confirm ? h('div', { style:diveRow },
          tr('Discard unsaved changes?', 'Отменить несохранённые правки?'),
          diveButton(tr('Keep editing', 'Продолжить правку'), () => setConfirm(false)),
          diveButton(tr('Discard changes', 'Отменить правки'), onClose, { css:'dots-btn-danger' }))
          : h('div', { style:diveRow },
            diveButton(tr('Save draft', 'Сохранить черновик'), save, { css:'dots-btn-primary', disabled:busy || invalid }),
            diveButton(tr('Cancel', 'Отмена'), cancel, { disabled:busy })));
    }
