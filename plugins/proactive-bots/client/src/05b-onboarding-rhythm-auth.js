    // -------------------------------------------------------------------------
    // Marine Species Picker, First-Meet Onboarding, Visual Rhythm Builder &
    // Interactive Encrypted Auth Prompt / Browser Vault Panel
    // -------------------------------------------------------------------------

    const AMBIENT_THEME_SWATCHES = Object.freeze({
      dsh_native: 'linear-gradient(135deg, rgb(148, 163, 184), rgb(71, 85, 105))',
      abyssal_whale: 'linear-gradient(135deg, rgb(96, 165, 250), rgb(30, 64, 175))',
      biolum_reef: 'linear-gradient(135deg, rgb(45, 212, 191), rgb(8, 145, 178))',
      nordic_kelp: 'linear-gradient(135deg, rgb(52, 211, 153), rgb(6, 95, 70))',
      pearl_sand: 'linear-gradient(135deg, rgb(251, 191, 36), rgb(234, 88, 12))',
    });

    function AmbientThemePicker({ value, onChange, t, roving = false }) {
      const current = AMBIENT_THEMES.includes(value) ? value : 'dsh_native';
      return h('div', { className: 'dots-theme-grid', role: 'radiogroup', 'aria-label': t('settings.ambientTheme'),
        onKeyDown: roving ? e => dotsMoveBetweenButtons(e, 'button', true) : undefined },
        ...AMBIENT_THEMES.map(themeId => h('button', {
          key: themeId,
          type: 'button',
          role: 'radio',
          'aria-checked': current === themeId,
          tabIndex: roving ? (current === themeId ? 0 : -1) : undefined,
          className: `dots-theme-pill${current === themeId ? ' is-selected' : ''}`,
          onClick: () => onChange?.(themeId),
        },
          h('span', { className: 'dots-theme-dot', style: { background: AMBIENT_THEME_SWATCHES[themeId] } }),
          h('span', null, t(`theme.${themeId}`)))));
    }

    function MarineSpeciesPicker({
      styleValue = 'whale',
      paletteValue = null,
      seedValue = 'dot',
      onStyleChange,
      onPaletteChange,
      onShuffle,
      t,
      iconSize = 38,
      allowAuto = false,
    }) {
      const normalized = normalizeMascotStyle(styleValue);
      const list = allowAuto ? ['auto', ...MASCOT_SPECIES_LIST] : MASCOT_SPECIES_LIST;
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { className: 'dots-species-grid', role: 'group', 'aria-label': t('onboard.speciesLabel') },
          ...list.map((sp) => {
            const selected = normalized === sp;
            return h('button', {
              key: sp,
              type: 'button',
              'aria-pressed': selected,
              className: `dots-species-card${selected ? ' is-selected' : ''}`,
              onClick: () => onStyleChange?.(sp),
            },
              h(BotMascotAvatar, { seed: seedValue, style: sp, palette: paletteValue, size: iconSize }),
              h('span', null, t(`mascot.${sp}`)));
          })),
        h('div', { className: 'dots-card-head' },
          h('div', { className: 'dots-palette-row', role: 'group', 'aria-label': dotsText(t, 'Avatar color', 'Цвет аватара') },
            ...MASCOT_PALETTES.map(pal => h('button', {
              key: pal.id,
              type: 'button',
              className: `dots-swatch${paletteValue === pal.id ? ' is-selected' : ''}`,
              title: t(`palette.${pal.id}`),
              'aria-label': t(`palette.${pal.id}`),
              'aria-pressed': paletteValue === pal.id,
              style: { display: 'inline-grid', placeItems: 'center', color: pal.ink,
                background: `linear-gradient(135deg, ${pal.top}, ${pal.mid})` },
              // Some hosts leave keyboard focus on the last tabbed swatch
              // after a pointer selection. The tick denotes selection only.
              onPointerDown: ev => { if (ev.button === 0) ev.currentTarget.focus({ preventScroll: true }); },
              onClick: () => onPaletteChange?.(pal.id),
            }, paletteValue === pal.id ? h(SmallIcon, { kind: 'check', size: 14 }) : null))),
          onShuffle
            ? h('button', { type: 'button', className: 'dots-btn dots-btn-sm', onClick: onShuffle },
                h(SmallIcon, { kind: 'refresh', size: 12 }), t('onboard.shuffle'))
            : null));
    }

    function VisualRhythmBuilder({ value = '0 9 * * *', onChange, t, heartbeatMs }) {
      const initial = useMemo(() => {
        const parsed = parseCronToRhythm(value);
        return heartbeatMs ? { ...parsed, preset: 'pulse', everyHours: heartbeatMs / 3_600_000 } : parsed;
      }, [value, heartbeatMs]);
      const [preset, setPreset] = useState(initial.preset);
      const [days, setDays] = useState(initial.days);
      const [time, setTime] = useState(initial.time);
      const [everyHours, setEveryHours] = useState(initial.everyHours);
      const [rawCron, setRawCron] = useState(value || '0 9 * * *');

      useEffect(() => {
        const parsed = initial;
        setPreset(parsed.preset);
        setDays(parsed.days);
        setTime(parsed.time);
        setEveryHours(parsed.everyHours);
        setRawCron(value || '0 9 * * *');
      }, [initial]);

      const dayKeys = { 1: 'mon', 2: 'tue', 3: 'wed', 4: 'thu', 5: 'fri', 6: 'sat', 0: 'sun' };

      const emit = (nextPreset, nextTime, nextDays, nextHours, customRaw = null) => {
        const expr = customRaw !== null
          ? customRaw
          : buildCronFromRhythm({ preset: nextPreset, time: nextTime, days: nextDays, everyHours: nextHours });
        setRawCron(expr);
        onChange?.({
          cronExpr: expr,
          triggerKind: nextPreset === 'pulse' ? 'heartbeat' : 'cron',
          intervalHours: nextHours,
        });
      };

      const applyPreset = (pId) => {
        setPreset(pId);
        if (pId === 'morning') {
          const d = [1, 2, 3, 4, 5, 6, 0];
          setTime('09:00'); setDays(d); emit('morning', '09:00', d, everyHours);
        } else if (pId === 'study') {
          const d = [1, 2, 3, 4, 5, 6, 0];
          setTime('18:00'); setDays(d); emit('study', '18:00', d, everyHours);
        } else if (pId === 'markets') {
          const d = [1, 2, 3, 4, 5];
          setTime('10:00'); setDays(d); emit('markets', '10:00', d, everyHours);
        } else if (pId === 'pulse') {
          emit('pulse', time, days, everyHours || 2);
        } else {
          emit('custom', time, days, everyHours);
        }
      };

      const toggleDay = (d) => {
        const exists = days.includes(d);
        const nextDays = exists ? days.filter(x => x !== d) : [...days, d];
        if (nextDays.length === 0) return;
        setDays(nextDays);
        setPreset('custom');
        emit('custom', time, nextDays, everyHours);
      };

      const daysLabelText = days.length === 7
        ? RHYTHM_DAY_ORDER.map(d => t(`rhythm.${dayKeys[d]}`)).join(', ')
        : RHYTHM_DAY_ORDER.filter(d => days.includes(d)).map(d => t(`rhythm.${dayKeys[d]}`)).join(', ');

      const intervalLabel = hrs => Number.isInteger(hrs)
        ? hrs === 1 ? t('rhythm.hourly') : tpl(t('rhythm.summaryEvery'), { n: hrs })
        : dotsText(t, 'Every ', 'Раз в ') + Math.round(hrs * 60) + dotsText(t, ' min', ' мин');
      const summary = preset === 'pulse'
        ? intervalLabel(everyHours)
        : (rawCron && parseCronToRhythm(rawCron).cronExpr !== buildCronFromRhythm({ preset, time, days, everyHours })
            ? tpl(t('rhythm.summaryCustom'), { expr: rawCron })
            : tpl(t('rhythm.summaryDaily'), { time, days: daysLabelText }));

      return h('div', { className: 'dots-rhythm-builder' },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
          ...[
            { id: 'morning', label: t('rhythm.presetMorning') },
            { id: 'study', label: t('rhythm.presetStudy') },
            { id: 'markets', label: t('rhythm.presetMarkets') },
            { id: 'pulse', label: t('rhythm.presetPulse') },
            { id: 'custom', label: t('rhythm.presetCustom') },
          ].map(p => h('button', {
            key: p.id,
            type: 'button',
            className: `dots-react-pill${preset === p.id ? ' is-selected' : ''}`,
            'aria-pressed': preset === p.id,
            onClick: () => applyPreset(p.id),
          }, p.label))),

        preset === 'pulse'
          ? h('div', { className: 'dots-suggestion-row' },
              ...[...new Set([1, 2, 4, 6, 12, everyHours])].sort((a, b) => a - b).map(hrs => h('button', {
                key: hrs,
                type: 'button',
                className: `dots-day-pill${everyHours === hrs ? ' is-active' : ''}`,
                'aria-pressed': everyHours === hrs,
                onClick: () => { setEveryHours(hrs); emit('pulse', time, days, hrs); },
              }, intervalLabel(hrs))))
          : h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
              h('div', { className: 'dots-day-pills', role: 'group', 'aria-label': t('rhythm.daysLabel') },
                ...RHYTHM_DAY_ORDER.map(d => h('button', {
                  key: d,
                  type: 'button',
                  className: `dots-day-pill${days.includes(d) ? ' is-active' : ''}`,
                  'aria-pressed': days.includes(d),
                  onClick: () => toggleDay(d),
                }, t(`rhythm.${dayKeys[d]}`)))),
              h('input', {
                type: 'time',
                className: 'dots-input',
                style: { width: 106, padding: '4px 8px' },
                value: time,
                'aria-label': t('rhythm.timeLabel'),
                onChange: (e) => {
                  const nextT = e.target.value || '09:00';
                  setTime(nextT);
                  setPreset('custom');
                  emit('custom', nextT, days, everyHours);
                },
              })),

        h('div', { className: 'dots-card-head' },
          h('span', { className: 'dots-hint', style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
            h(SmallIcon, { kind: 'clock', size: 12 }),
            summary)),

        (!heartbeatMs || preset !== 'pulse') && h('details', { style: { fontSize: 11.5 } },
          h('summary', { className: 'dots-hint', style: { cursor: 'pointer' } }, t('rhythm.cronPreview')),
          h('input', {
            type: 'text',
            className: 'dots-input',
            style: { marginTop: 6, fontFamily: 'var(--dots-code-font)', fontSize: 12 },
            value: rawCron,
            'aria-label': t('rhythm.cronPreview'),
            onChange: e => emit('custom', time, days, everyHours, e.target.value),
          })));
    }

    function AuthPromptVisualBlock({ block, store, t, botId }) {
      if (typeof SiteAccessCard !== 'function') return h('span', null, block?.domain || t('auth.vaultTitle'));
      return h(SiteAccessCard, { block, store, t, botId });
    }

    function AuthVaultPanel({ store, snap, t, defaultOpenAdd = false, hiddenHeading = false }) {
      if (typeof SiteAccessPanel !== 'function') return null;
      return h(SiteAccessPanel, { store, snap, t, defaultOpenAdd, hiddenHeading });
    }

    function dotsVoiceLocation(engine) {
      if (engine?.id === 'browser-webspeech') return 'browser';
      return engine?.location || engine?.group || (engine?.id?.startsWith('local-') ? 'local' : 'cloud');
    }

    // The fallback catalog lists supported models, not their installation state.
    // A bundled recording can exist even if no live voice is available.
    function dotsVoiceRestriction(t, engine, localOnly, voice) {
      if (!engine) return dotsText(t, 'Voice unavailable', 'Голос недоступен');
      const location = dotsVoiceLocation(engine);
      if (location === 'browser') return '';
      if (localOnly && location === 'cloud') return dotsText(t, 'Cloud voices are off', 'Облачные голоса отключены');
      if (engine.configured === false) return t('panel.ttsNotReady');
      if (engine.ramCheck?.allowed === false) return dotsText(t, 'Not enough memory', 'Не хватает памяти');
      if (engine.available === false) return dotsText(t, 'Temporarily unavailable', 'Сейчас недоступен');
      if (engine.configured !== true && engine.available !== true) return dotsText(t, 'Availability unknown', 'Доступность не подтверждена');
      if (voice && !(Array.isArray(engine.voices) && engine.voices.includes(voice))) {
        return dotsText(t, 'Voice unavailable', 'Голос недоступен');
      }
      return '';
    }

    function dotsEngineOptions(t, engines, current, localOnly) {
      const options = engines.map(engine => ({ engine, reason: dotsVoiceRestriction(t, engine, localOnly) }));
      if (current && current !== 'auto' && !engines.some(e => e.id === current)) {
        options.push({ engine: { id: current }, reason: dotsVoiceRestriction(t, { id: current }, localOnly) });
      }
      return options.sort((a, b) => Number(!!a.reason) - Number(!!b.reason)).map(({ engine, reason }) =>
        h('option', { key: engine.id, value: engine.id, disabled: !!reason }, dotsEngineLabel(t, engine, reason)));
    }

    function dotsEngineLabel(t, engine, reason) {
      const browser = dotsVoiceLocation(engine) === 'browser';
      const name = engine.id === 'openai-gpt-4o-mini-tts'
        ? dotsText(t, 'OpenAI gpt-4o-mini-tts · legacy, retires Jan 6, 2027', 'OpenAI gpt-4o-mini-tts · устарел, отключение 6 января 2027')
        : browser ? t('settings.browserSpeech') : String(engine.label || engine.name || engine.id)
        .replace('(Local ', '(').replace('Russian CPU', 'RU CPU');
      if (reason) return `${name} · ${reason}`;
      if (browser) return name;
      const location = dotsVoiceLocation(engine) === 'local' ? t('settings.voiceLocal') : t('settings.voiceCloud');
      return `${name} · ${location}`;
    }

    function FirstMeetOnboarding({ store, snap, t }) {
      const [species, setSpecies] = useState('whale');
      const [paletteId, setPaletteId] = useState('sapphire');
      const [seed, setSeed] = useState(() => `dot-${Date.now().toString(36)}`);
      const [name, setName] = useState('');
      // Follow changes made in preferences until the owner picks an override here.
      const [lengthChoice, setBrevity] = useState(null);
      const [toneChoice, setTone] = useState(null);
      const [themeChoice, setAmbientTheme] = useState(null);
      const brevity = lengthChoice || snap.settings?.responseBrevity || snap.settings?.defaultBrevity || 'concise';
      const tone = toneChoice || snap.settings?.responseTone || snap.settings?.defaultTone || 'warm';
      const ambientTheme = themeChoice || snap.settings?.uiTheme || snap.settings?.ambientTheme || 'abyssal_whale';
      const [selectedRhythms, setSelectedRhythms] = useState([]);
      const [deviceZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
      const [useDeviceZone, setUseDeviceZone] = useState(false);
      const [firstMemory, setFirstMemory] = useState('');
      const [busy, setBusy] = useState('');
      const [issue, setIssue] = useState('');
      const alertRef = useRef(null);
      useEffect(() => { if (issue && !busy) alertRef.current?.focus(); }, [issue, busy]);

      const toggleRhythm = (id) => {
        setSelectedRhythms(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
      };

      const shuffleIdentity = () => {
        const nextSpecies = MASCOT_SPECIES_LIST[Math.floor(Math.random() * MASCOT_SPECIES_LIST.length)];
        const nextPalette = MASCOT_PALETTES[Math.floor(Math.random() * MASCOT_PALETTES.length)].id;
        setSpecies(nextSpecies);
        setPaletteId(nextPalette);
        setSeed(`dot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
      };

      const handleThemePick = (nextTheme) => {
        setAmbientTheme(nextTheme);
        store.setPreviewAppearance({ uiTheme: nextTheme });
      };

      const checking = issue === 'unconfirmed';
      const disabled = Boolean(busy) || (!checking && !name.trim());
      const verifyCreation = async () => {
        setBusy('loading');
        setIssue(await store.loadAll() ? 'saveFailed' : 'unconfirmed');
      };
      const rhythms = [
        { id: 'morning', label: t('onboard.rhythmMorning'), cronExpr: '0 9 * * *' },
        { id: 'study', label: t('onboard.rhythmStudy'), cronExpr: '0 18 * * *' },
        { id: 'digest', label: t('onboard.rhythmDigest'), cronExpr: '0 21 * * *' },
      ];
      const defaultZone = snap.settings?.defaultTimezone || 'UTC';
      const zone = useDeviceZone && deviceZone ? deviceZone : defaultZone;
      // Pin the displayed zone on these new triggers only, even if Dots settings change during creation.
      const schedule = rhythms.filter(r => selectedRhythms.includes(r.id)).map(r => ({ ...r, timezone: zone }));
      const handleAwaken = async () => {
        const cleanName = name.trim();
        if (disabled) return;
        setIssue('');
        try {
          // A lost response can mean the first POST already created the
          // assistant. Check the list before offering another submission.
          if (checking) return await verifyCreation();
          setBusy('creating');
          await store.completeOnboarding({
            name: cleanName,
            avatarStyle: species,
            avatarSeed: seed,
            accentColor: paletteId,
            brevity,
            tone,
            ambientTheme,
            rhythms: schedule,
            firstMemory: firstMemory.trim(),
            language: detectLocaleLang(t),
          });
        } catch (err) {
          if (err?.status === 400) setIssue('checkInputs');
          else if (err?.status === 401 || err?.status === 403) setIssue('checkAccess');
          else await verifyCreation();
        } finally {
          setBusy('');
        }
      };

      const ctaLabel = busy
        ? t('onboard.' + busy)
        : checking ? t('onboard.checkAgain')
        : dotsText(t, 'Create and open chat', 'Создать и открыть чат');

      const summary = (label, value) => h('summary', null,
        h(SmallIcon, { kind: 'chevron-right', size: 14 }), h('span', null, label), h('span', { className: 'dots-hint' }, value));
      const brevityOptions = [
        { id: 'concise', title: t('onboard.brevityConcise'), desc: t('onboard.brevityConciseDesc') },
        { id: 'balanced', title: t('onboard.brevityBalanced'), desc: t('onboard.brevityBalancedDesc') },
        { id: 'detailed', title: t('onboard.brevityDetailed'), desc: t('onboard.brevityDetailedDesc') },
      ];
      const scheduleSummary = schedule.length ? schedule.map(r => r.label).join(', ') + ' · ' + zone : t('onboard.noSchedule');
      return h('div', { className: 'dots-onboard', hidden: snap.activeView === 'settings',
        'data-dots-theme': ambientTheme, lang: detectLocaleLang(t) },
        h('div', { className: 'dots-onboard-inner' },
          // Live Preview Hero
          h('div', { className: 'dots-onboard-hero' },
            h(BotMascotAvatar, { seed, style: species, palette: paletteId, size: 72 }),
            h('h1', { className: 'dots-onboard-title' }, t('onboard.title')),
            h('p', { className: 'dots-onboard-sub' },
              dotsText(t, 'I can help plan your day or draft an email.', 'Помогу спланировать день или написать письмо.'),
              h('br'), t('onboard.subtitle')),
            h(DotsLanguagePicker, { store, t, radio: true })),

          h('fieldset', { className: 'dots-onboard-card', disabled: Boolean(busy), 'aria-label': t('onboard.title') },
            h('div', { className: 'dots-field' },
              h('label', { className: 'dots-label', htmlFor: 'dots-first-name' }, t('onboard.nameLabel')),
              h('input', {
                id: 'dots-first-name', type: 'text', maxLength: 120, required: true,
                className: 'dots-input',
                style: { fontSize: 15, padding: '9px 12px' },
                placeholder: t('onboard.namePlaceholder'),
                'aria-label': t('onboard.nameLabel'),
                value: name,
                onChange: e => setName(e.target.value),
                onKeyDown: e => {
                  if (e.key !== 'Enter' || e.nativeEvent?.isComposing || e.nativeEvent?.keyCode === 229 || e.repeat) return;
                  e.preventDefault();
                  void handleAwaken();
                },
              }),
              h('div', { className: 'dots-suggestion-row', style: { marginTop: 4 } },
                h('span', { className: 'dots-hint' }, `${t('onboard.inspirationLabel')}:`),
                ...t('onboard.names').split(', ').map(chip => h('button', {
                  key: chip,
                  type: 'button',
                  'aria-pressed': name === chip,
                  className: `dots-suggestion-chip${name === chip ? ' is-selected' : ''}`,
                  onClick: () => setName(chip),
                }, chip)))),
            h('details', null,
              summary(t('onboard.stepIdentity'), t(`mascot.${species}`)),
              h(MarineSpeciesPicker, {
                styleValue: species,
                paletteValue: paletteId,
                seedValue: seed,
                onStyleChange: setSpecies,
                onPaletteChange: setPaletteId,
                onShuffle: shuffleIdentity,
                t,
                iconSize: 40,
              })),

            h('details', null,
              summary(t('onboard.stepStyle'), brevityOptions.find(o => o.id === brevity)?.title),
              h('div', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, t('onboard.brevityLabel')),
                h('div', { className: 'dots-choice-grid', role: 'radiogroup', 'aria-label': t('onboard.brevityLabel'),
                  onKeyDown: e => dotsMoveBetweenButtons(e, 'button', true) },
                  ...brevityOptions.map(opt => h('button', {
                    key: opt.id,
                    type: 'button',
                    role: 'radio',
                    'aria-checked': brevity === opt.id,
                    tabIndex: brevity === opt.id ? 0 : -1,
                    className: `dots-choice-card${brevity === opt.id ? ' is-selected' : ''}`,
                    onClick: () => setBrevity(opt.id),
                  },
                    h('strong', { style: { fontSize: 13 } }, opt.title),
                    h('span', { className: 'dots-hint' }, opt.desc))))),
              h('div', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, t('onboard.toneLabel')),
                h(Segmented, {
                  value: tone, label: t('onboard.toneLabel'), radio: true,
                  options: TONE_MODES.map(tm => ({ value: tm, label: t(`onboard.tone${tm.charAt(0).toUpperCase()}${tm.slice(1)}`) })),
                  onChange: setTone,
                })),
              h('div', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, t('onboard.themeLabel')),
                h(AmbientThemePicker, { value: ambientTheme, onChange: handleThemePick, t, roving: true }))),

            h('details', null,
              summary(t('onboard.stepRhythms'), scheduleSummary + (firstMemory.trim() ? ' · ' + t('onboard.note') : '')),
              h('div', { className: 'dots-field', role: 'group', 'aria-labelledby': 'dots-first-tasks' },
                h('span', { className: 'dots-label', id: 'dots-first-tasks', 'aria-live': 'polite' },
                  t('onboard.rhythmsLabel'), ' · ', zone),
                h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
                  ...rhythms.map(r => h('button', {
                    key: r.id,
                    type: 'button',
                    className: `dots-rhythm-chip${selectedRhythms.includes(r.id) ? ' is-selected' : ''}`,
                    'aria-pressed': selectedRhythms.includes(r.id),
                    onClick: () => toggleRhythm(r.id),
                  },
                    h(SmallIcon, { kind: selectedRhythms.includes(r.id) ? 'check' : 'clock', size: 13 }),
                    h('span', null, r.label)))),
                schedule.length > 0 && deviceZone && deviceZone !== defaultZone &&
                  h('label', { className: 'dots-first-zone' },
                    h('input', { type: 'checkbox', checked: useDeviceZone, onChange: e => setUseDeviceZone(e.target.checked) }),
                    h('span', null, dotsText(t, 'Use this device’s time zone for these tasks only',
                      'Взять часовой пояс устройства только для этих задач'), ' · ', deviceZone)),
                selectedRhythms.includes('study') && h('span', { className: 'dots-hint' }, t('onboard.studyHint'))),
              h('div', { className: 'dots-field' },
                h('label', { className: 'dots-label', htmlFor: 'dots-first-note' }, t('onboard.memoryPromptLabel')),
                h('textarea', {
                  className: 'dots-textarea', id: 'dots-first-note', 'aria-describedby': 'dots-first-note-help',
                  style: { minHeight: 72, fontFamily: 'inherit' },
                  placeholder: t('onboard.memoryPromptPlaceholder'),
                  'aria-label': t('onboard.memoryPromptLabel'),
                  value: firstMemory,
                  onChange: e => setFirstMemory(e.target.value),
                }),
                h('span', { id: 'dots-first-note-help', className: 'dots-hint' }, t('onboard.noteHint'))))),

          // Primary CTA
          issue && h('div', { className: 'dots-banner dots-banner-error', role: 'alert',
            tabIndex: -1, ref: alertRef }, t('onboard.' + issue)),
          h('div', { style: { display: 'flex', justifyContent: 'center', paddingTop: 4 } },
            h('button', {
              type: 'button',
              className: 'dots-btn dots-btn-primary dots-onboard-cta',
              disabled,
              onClick: () => void handleAwaken(),
            }, h(SmallIcon, { kind: 'sparkles', size: 16 }), h('span', null, ctaLabel)))));
    }
