    // Search only on an explicit composer action. The term, titles, and
    // selected guide never become a prompt, history row, or shared snapshot.
    function divePracticeQuery(text) {
      return /^\/(?:practice|практика)(?:\s+|$)([\s\S]*)$/iu.exec(text)?.[1] ?? null;
    }

    function DotsDiveEntry({ store, snap, t, botId, initial = '', callId, onClose, onLearn }) {
      const tr = (en, ru) => dotsText(t, en, ru);
      const bot = snap.bots.find(b => b.id === botId);
      const enabled = state => (callId ? state.call?.active && state.call.callId === callId && state.call.botId === botId
          : state.selectedBotId === botId && state.activeView === 'bot')
        && state.bots.some(b => b.id === botId && b.status === 'active') && !state.globalPaused
        && !state.pausedBots?.includes(botId) && !state.settings?.globalPaused && state.settings?.dotsEnabled !== false;
      const available = enabled(snap);
      const [query, setQuery] = useState(initial);
      const [page, setPage] = useState(null);
      const [running, setRunning] = useState(false);
      const [error, setError] = useState('');
      const [correctedNotice, setCorrectedNotice] = useState('');
      const seq = useRef(0);
      const pane = useRef(null);
      const search = useRef(null);
      const focused = useRef(false);
      const load = async (target, keepSetup = false) => {
        const n = ++seq.current;
        if (!keepSetup) {
          setPage(null);
          setCorrectedNotice('');
        }
        setError('');
        if (!enabled(store.state)) return;
        try {
          const [data, info] = await Promise.all([
            store.api(DIVE_API + '?skills=1&botId=' + encodeURIComponent(botId)),
            store.api(DIVE_API),
          ]);
          if (n !== seq.current || !enabled(store.state)) return;
          if (!Array.isArray(data?.skills) || !info) throw new Error();
          // Never substitute a different version, even if its title matches.
          // practice.start checks the same binding against storage again.
          const skills = data.skills.filter(s => !s.botId || s.botId === botId).map(diveApprovedSkill).filter(Boolean);
          const selected = target && skills.find(s => s.id === target.id && s.revision === target.revision);
          if (target && !selected) setError(tr('This skill changed. Choose again.', 'Навык изменился. Выберите его заново.'));
          setPage({ skills, selected, native:info.supported, busy:!!info.session && !keepSetup });
        } catch (e) {
          if (n !== seq.current) return;
          setPage(null);
          setError(diveError(t, e));
        }
      };
      useEffect(() => { void load(); return () => { seq.current++; }; }, [store, available]);
      useEffect(() => {
        const panel = pane.current;
        if (!panel) return;
        panel.scrollTop = 0;
        // A delayed response must not pull the cursor out of an ongoing call.
        if (focused.current && document.activeElement !== document.body && !panel.contains(document.activeElement)) return;
        focused.current = true;
        (search.current || panel).focus();
      }, [page, available]);
      const cancel = e => {
        if (e.key !== 'Escape' || e.nativeEvent?.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      };
      const noDrop = e => { e.preventDefault(); e.stopPropagation(); };
      const hint = text => h('div', { className:'dots-hint' }, text);
      const skill = page?.selected;
      const normalize = value => value.trim().toLowerCase().replace(/ё/gu, 'е');
      const words = normalize(query).split(/\s+/);
      const choices = useMemo(() => !skill && page
        ? page.skills.map(item => ({ item, title:diveSkillGuide(item, t).title })) : [], [page, t]);
      const matches = choices.filter(row => words.every(word => normalize(row.title).includes(word)));
      const heading = tr('Practice', 'Практика') + ' · ' + (bot?.name || 'DeepDive');
      const retry = () => diveButton(tr('Refresh', 'Обновить'), () => load());
      const choose = () => h(Fragment, null,
        page.skills.length ? h(Fragment, null,
          hint(tr('Choose an approved skill. Search terms and instructions stay out of chat and model requests.',
            'Выберите одобренный навык. Поиск и шаги не попадут в чат или к модели.')),
          h('input', { ref:search, type:'text', className:'dots-input', value:query, maxLength:120,
            autoComplete:'off', spellCheck:false, placeholder:tr('Find by name', 'Поиск по названию'),
            'aria-label':tr('Find by name', 'Поиск по названию'), onChange:e => setQuery(e.target.value),
            onKeyDown:e => {
              if (e.nativeEvent?.isComposing) return;
              if (e.key === 'Enter' && matches.length === 1) { e.preventDefault(); void load(matches[0].item); }
              else if (e.key === 'ArrowDown' && matches.length) {
                e.preventDefault();
                pane.current.querySelector('.dots-dive-match')?.focus();
              }
            } }),
          matches.length ? h('div', { style:diveStack, onKeyDown:e => dotsMoveBetweenButtons(e, 'button') },
            ...matches.map(({ item, title }) => h('button', { type:'button', key:item.id, className:'dots-btn dots-dive-match',
              style:{ height:'auto', padding:10, textAlign:'start', whiteSpace:'normal', justifyContent:'space-between' },
              onClick:() => load(item) },
              h('span', { style:{ ...diveStack, gap:3 } }, h('strong', null, title),
                h('span', { className:'dots-hint' }, item.source === 'demo' && tr('Sample · ', 'Пример · '),
                  tr('Steps · ', 'Шагов · ') + item.version.steps.length, ' · ', new Date(item.updatedAt).toLocaleString(tr('en','ru')))),
              h(SmallIcon, { kind:'chevron-right', size:14 }))))
            : h('div', { role:'status' }, tr('No matches. Try a shorter name.', 'Совпадений нет. Введите часть названия.')))
          : h(Fragment, null,
            h('strong', null, tr('No approved skills yet', 'Пока нет одобренных навыков')),
            hint(tr('In Dots settings, open DeepDive. Review a draft or try the sample report without sharing your screen.',
              'В настройках Dots откройте DeepDive. Проверьте черновик или попробуйте учебный отчёт без доступа к экрану.'))),
        h('div', { style:diveRow },
          onLearn && !page.skills.length && diveButton(tr('Open DeepDive', 'Открыть DeepDive'), onLearn, { css:'dots-btn-primary' }),
          retry()));
      const content = !available ? hint(tr('Resume this Dot to practice.', 'Снимите паузу с бота для практики.'))
        : !page ? (error ? retry() : h('div', { role:'status' }, tr('Checking skills…', 'Проверяю навыки…')))
        : page.busy ? h(Fragment, null, hint(tr('Finish the current session in DeepDive settings and refresh.',
          'Завершите текущий сеанс в настройках DeepDive и обновите список.')), retry())
        : !skill ? choose() : h(Fragment, null,
          h(DotsDivePractice, {
            key: skill.id + '-' + skill.revision,
            skill, guide:diveSkillGuide(skill, t), t, initialMessage: correctedNotice, onClose:() => load(),
            onCorrected:(updated, msg) => {
              const selected = diveApprovedSkill(updated);
              if (msg) setCorrectedNotice(msg);
              setPage(prev => prev?.selected === skill ? { ...prev, selected } : prev);
            },
            post:body => {
              if (body.action === 'practice.start' && (!enabled(store.state) ||
                  (body.voiceConsent && body.callId !== divePracticeCall(store.state.call, botId)))) throw new Error();
              return divePost(store, { ...body, botId });
            },
            practice:{ enabled:available, native:page.native, setPracticing:setRunning, recheck:() => load(skill, true),
              inCall:!!callId,
              options:diveOptions(bot, t), callId:divePracticeCall(snap.call, botId) },
          }));
      // Keep call controls reachable. The chat stays mounted underneath, so
      // its scroll position, pending uploads and unsent reply survive Escape.
      return h('section', { className:'dots-dive-entry', role:callId ? 'region' : 'dialog', 'aria-label':heading,
        onKeyDown:cancel, onDragEnter:noDrop, onDragOver:noDrop, onDrop:noDrop,
        style:callId ? diveStack : { display:'flex', position:'absolute', inset:0, visibility:'visible',
          padding:12, paddingBottom:snap.call?.active ? 76 : 12, zIndex:22, overflow:'auto' } },
        h('div', { className:callId ? '' : 'dots-card', style:{ ...diveStack, margin:'auto', width:'100%',
          maxWidth:520, maxHeight:'100%', overflowWrap:'anywhere' } },
          h('div', { className:'dots-card-head' }, h('strong', null, heading),
            diveButton(running ? tr('Stop and close', 'Остановить и закрыть') : tr('Close', 'Закрыть'), onClose)),
          h('div', { ref:pane, tabIndex:-1, style:{ ...diveStack, display:'grid', gridTemplateColumns:'minmax(0, 1fr)',
            overflow:'auto', overscrollBehavior:'contain', padding:3 } },
            error && h('div', { role:'alert', className:'dots-hint' }, error), content)));
    }
