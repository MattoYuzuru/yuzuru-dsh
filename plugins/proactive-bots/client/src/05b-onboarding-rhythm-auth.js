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

    function AmbientThemePicker({ value, onChange, t }) {
      const current = AMBIENT_THEMES.includes(value) ? value : 'dsh_native';
      return h('div', { className: 'dots-theme-grid', role: 'radiogroup', 'aria-label': t('settings.ambientTheme') },
        ...AMBIENT_THEMES.map(themeId => h('button', {
          key: themeId,
          type: 'button',
          role: 'radio',
          'aria-checked': current === themeId,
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
        h('div', { className: 'dots-species-grid', role: 'radiogroup', 'aria-label': t('onboard.speciesLabel') },
          ...list.map((sp) => {
            const selected = normalized === sp;
            return h('button', {
              key: sp,
              type: 'button',
              role: 'radio',
              'aria-checked': selected,
              className: `dots-species-card${selected ? ' is-selected' : ''}`,
              onClick: () => onStyleChange?.(sp),
            },
              h(BotMascotAvatar, { seed: seedValue, style: sp === 'auto' ? 'whale' : sp, palette: paletteValue, size: iconSize }),
              h('span', null, t(`mascot.${sp}`)));
          })),
        h('div', { className: 'dots-card-head' },
          h('div', { className: 'dots-palette-row' },
            ...MASCOT_PALETTES.map(pal => h('button', {
              key: pal.id,
              type: 'button',
              className: `dots-swatch${paletteValue === pal.id ? ' is-selected' : ''}`,
              title: pal.id,
              'aria-label': pal.id,
              style: { background: `linear-gradient(135deg, ${pal.top}, ${pal.deep})` },
              onClick: () => onPaletteChange?.(pal.id),
            }))),
          onShuffle
            ? h('button', { type: 'button', className: 'dots-btn dots-btn-sm', onClick: onShuffle },
                h(SmallIcon, { kind: 'refresh', size: 12 }), t('onboard.shuffle'))
            : null));
    }

    function VisualRhythmBuilder({ value = '0 9 * * *', onChange, t }) {
      const initial = useMemo(() => parseCronToRhythm(value), [value]);
      const [preset, setPreset] = useState(initial.preset);
      const [days, setDays] = useState(initial.days);
      const [time, setTime] = useState(initial.time);
      const [everyHours, setEveryHours] = useState(initial.everyHours);
      const [rawCron, setRawCron] = useState(value || '0 9 * * *');

      useEffect(() => {
        const parsed = parseCronToRhythm(value);
        setPreset(parsed.preset);
        setDays(parsed.days);
        setTime(parsed.time);
        setEveryHours(parsed.everyHours);
        setRawCron(value || '0 9 * * *');
      }, [value]);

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

      const summary = preset === 'pulse'
        ? tpl(t('rhythm.summaryEvery'), { n: everyHours })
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
            onClick: () => applyPreset(p.id),
          }, p.label))),

        preset === 'pulse'
          ? h('div', { className: 'dots-suggestion-row' },
              ...[1, 2, 4, 6, 12].map(hrs => h('button', {
                key: hrs,
                type: 'button',
                className: `dots-day-pill${everyHours === hrs ? ' is-active' : ''}`,
                onClick: () => { setEveryHours(hrs); emit('pulse', time, days, hrs); },
              }, tpl(t('rhythm.everyHours'), { n: hrs }))))
          : h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
              h('div', { className: 'dots-day-pills', role: 'group', 'aria-label': t('rhythm.daysLabel') },
                ...RHYTHM_DAY_ORDER.map(d => h('button', {
                  key: d,
                  type: 'button',
                  className: `dots-day-pill${days.includes(d) ? ' is-active' : ''}`,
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

        h('details', { style: { fontSize: 11.5 } },
          h('summary', { className: 'dots-hint', style: { cursor: 'pointer' } }, `${t('rhythm.cronPreview')}: ${rawCron}`),
          h('input', {
            type: 'text',
            className: 'dots-input',
            style: { marginTop: 6, fontFamily: 'var(--dots-code-font)', fontSize: 12 },
            value: rawCron,
            onChange: e => emit('custom', time, days, everyHours, e.target.value),
          })));
    }

    function AuthPromptVisualBlock({ block, store, t, botId }) {
      const tr = typeof t === 'function' ? t : (k => en[k] ?? k);
      const domain = String(block.domain || 'example.com').trim();
      const loginUrl = String(block.loginUrl || (domain.startsWith('http') ? domain : `https://${domain}`)).trim();
      const label = String(block.label || block.title || domain).trim();
      const [mode, setMode] = useState(block.defaultMode === 'vault' ? 'vault' : 'hitl');
      const [username, setUsername] = useState('');
      const [password, setPassword] = useState('');
      const [busy, setBusy] = useState(false);
      const [status, setStatus] = useState('');
      const [browserOpened, setBrowserOpened] = useState(false);

      const handleSaveVault = async () => {
        if (!store || !username.trim() || !password) return;
        setBusy(true);
        try {
          const res = await store.saveVaultSiteSecret({ domain, label, loginUrl, username: username.trim(), password, autoLogin: true });
          setPassword('');
          if (res?.authenticated === true) {
            setStatus('connected');
            if (botId) {
              void store.triggerBot(botId, { promptOverride: tpl(tr('auth.followUpPrompt'), { domain }) }).catch(() => {});
            }
          } else if (res?.captchaRequired) {
            setStatus('captcha');
          } else {
            setStatus('saved');
          }
        } catch (err) {
          store?.showToast?.(tpl(tr('toast.error'), { msg: err?.message || String(err) }), 'error');
        } finally {
          setBusy(false);
        }
      };

      const handleOpenBrowser = async () => {
        if (!store) return;
        setBusy(true);
        try {
          await store.launchHitlLogin({ domain, loginUrl });
          setBrowserOpened(true);
        } catch (err) {
          store?.showToast?.(tpl(tr('toast.error'), { msg: err?.message || String(err) }), 'error');
        } finally {
          setBusy(false);
        }
      };

      const handleSyncContinue = async () => {
        if (!store) return;
        setBusy(true);
        try {
          const res = await store.syncHitlSession({ domain });
          if (res?.authenticated === true) {
            setStatus('connected');
            if (botId) {
              void store.triggerBot(botId, { promptOverride: tpl(tr('auth.followUpPrompt'), { domain }) }).catch(() => {});
            }
          } else {
            setStatus('expired');
          }
        } catch (err) {
          store?.showToast?.(tpl(tr('toast.error'), { msg: err?.message || String(err) }), 'error');
        } finally {
          setBusy(false);
        }
      };

      const badgeTone = status === 'connected' ? 'success' : (status === 'saved' ? 'accent' : (status === 'captcha' || status === 'expired' ? 'warn' : 'accent'));
      const badgeLabel = status === 'connected'
        ? tr('auth.statusConnected')
        : (status === 'saved'
            ? tr('auth.statusSaved')
            : (status === 'captcha' || status === 'expired' ? tr('auth.statusExpired') : domain));

      return h('div', { className: 'dots-auth-card' },
        h('div', { className: 'dots-card-head' },
          h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 7, fontWeight: 600 } },
            h(SmallIcon, { kind: 'key', size: 15 }),
            h('span', null, label)),
          h(Badge, { tone: badgeTone }, badgeLabel)),

        block.text ? h('div', { className: 'dots-hint' }, renderSafeInlineMarkdown(block.text)) : null,

        h(Segmented, {
          value: mode,
          options: [
            { value: 'hitl', label: tr('auth.modeHitl') },
            { value: 'vault', label: tr('auth.modeVault') },
          ],
          onChange: setMode,
        }),

        mode === 'vault'
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('div', { className: 'dots-vault-badge' },
                h(SmallIcon, { kind: 'lock', size: 13 }),
                h('span', null, tr('auth.vaultBadge'))),
              h('div', { className: 'dots-grid-2' },
                h('input', {
                  type: 'text',
                  className: 'dots-input',
                  autoComplete: 'off',
                  placeholder: tr('auth.usernameLabel'),
                  value: username,
                  onChange: e => setUsername(e.target.value),
                }),
                h('input', {
                  type: 'password',
                  className: 'dots-input',
                  autoComplete: 'new-password',
                  placeholder: tr('auth.passwordLabel'),
                  value: password,
                  onChange: e => setPassword(e.target.value),
                })),
              h('div', { className: 'dots-actions' },
                h('button', {
                  type: 'button',
                  className: 'dots-btn dots-btn-primary dots-btn-sm',
                  disabled: busy || !username.trim() || !password || !store,
                  onClick: () => void handleSaveVault(),
                }, h(SmallIcon, { kind: 'lock', size: 12 }), tr('auth.saveAndLogin'))))
          : h('div', { className: 'dots-actions', style: { flexWrap: 'wrap' } },
              h('button', {
                type: 'button',
                className: 'dots-btn dots-btn-primary dots-btn-sm',
                disabled: busy || !store,
                onClick: () => void handleOpenBrowser(),
              }, h(SmallIcon, { kind: 'external', size: 12 }), tr('auth.openBrowser')),
              h('button', {
                type: 'button',
                className: `dots-btn dots-btn-sm${browserOpened ? ' dots-btn-call' : ''}`,
                disabled: busy || !store,
                onClick: () => void handleSyncContinue(),
              }, h(SmallIcon, { kind: 'check', size: 12 }), tr('auth.syncContinue'))));
    }

    function AuthVaultPanel({ store, snap, t, defaultOpenAdd = false }) {
      const sites = snap.vaultSites ?? [];
      const [adding, setAdding] = useState(defaultOpenAdd);
      const [wipeArmed, setWipeArmed] = useState(false);
      const [domain, setDomain] = useState('');
      const [label, setLabel] = useState('');
      const [username, setUsername] = useState('');
      const [password, setPassword] = useState('');
      const [busy, setBusy] = useState(false);

      useEffect(() => {
        if (!snap.vaultLoaded) void store.loadVaultSites().catch(() => {});
      }, [snap.vaultLoaded]);

      const saveNewSite = async () => {
        const cleanDomain = domain.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
        if (!cleanDomain || !username.trim() || !password) return;
        setBusy(true);
        try {
          await store.saveVaultSiteSecret({
            domain: cleanDomain,
            label: label.trim() || cleanDomain,
            loginUrl: `https://${cleanDomain}`,
            username: username.trim(),
            password,
            autoLogin: true,
          });
          setDomain(''); setLabel(''); setUsername(''); setPassword(''); setAdding(false);
        } catch (err) {
          store.showToast(tpl(t('toast.error'), { msg: err?.message || String(err) }), 'error');
        } finally {
          setBusy(false);
        }
      };

      const handleWipe = async () => {
        if (!wipeArmed) { setWipeArmed(true); return; }
        setWipeArmed(false);
        await store.wipeVault().catch(err => store.showToast(tpl(t('toast.error'), { msg: err?.message || String(err) }), 'error'));
      };

      return h('div', { className: 'dots-profile-block' },
        h('div', { className: 'dots-card-head' },
          h('span', { className: 'dots-label', style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
            h(SmallIcon, { kind: 'key', size: 12 }), t('auth.vaultTitle')),
          h('button', {
            type: 'button',
            className: 'dots-btn dots-btn-sm',
            onClick: () => setAdding(v => !v),
          }, h(SmallIcon, { kind: adding ? 'close' : 'plus', size: 12 }), adding ? t('auth.cancelBtn') : t('auth.addSite'))),

        adding
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 7, paddingTop: 4 } },
              h('div', { className: 'dots-vault-badge' },
                h(SmallIcon, { kind: 'lock', size: 12 }),
                h('span', null, t('auth.vaultBadge'))),
              h('input', { className: 'dots-input', placeholder: 'example.com', value: domain, onChange: e => setDomain(e.target.value) }),
              h('input', { className: 'dots-input', placeholder: t('auth.labelOptional'), value: label, onChange: e => setLabel(e.target.value) }),
              h('div', { className: 'dots-grid-2' },
                h('input', { className: 'dots-input', autoComplete: 'off', placeholder: t('auth.usernameLabel'), value: username, onChange: e => setUsername(e.target.value) }),
                h('input', { type: 'password', className: 'dots-input', autoComplete: 'new-password', placeholder: t('auth.passwordLabel'), value: password, onChange: e => setPassword(e.target.value) })),
              h('button', {
                type: 'button',
                className: 'dots-btn dots-btn-primary dots-btn-sm',
                disabled: busy || !domain.trim() || !username.trim() || !password,
                onClick: () => void saveNewSite(),
              }, h(SmallIcon, { kind: 'lock', size: 12 }), t('auth.saveAndLogin')))
          : null,

        sites.length === 0
          ? h('div', { className: 'dots-hint', style: { padding: '4px 2px' } }, t('auth.vaultEmpty'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              ...sites.map((site) => {
                const isConnected = Boolean(site.sessionActive || site.sessionStatus?.authenticated);
                const isExpired = Boolean(!isConnected && (site.expired || site.sessionStatus?.error));
                const statusKey = isConnected ? 'connected' : (site.hasSecret ? 'saved' : (isExpired ? 'expired' : 'none'));
                const tone = statusKey === 'connected' ? 'success' : (statusKey === 'saved' ? 'accent' : (statusKey === 'expired' ? 'warn' : 'neutral'));
                return h('div', { key: site.domain, className: 'dots-vault-row' },
                  h('div', { style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 } },
                    h('div', { style: { fontWeight: 600, fontSize: 12 } }, site.label || site.domain),
                    h('div', { className: 'dots-hint' }, site.domain)),
                  h('div', { className: 'dots-actions' },
                    h(Badge, { tone }, t(`auth.status${statusKey.charAt(0).toUpperCase()}${statusKey.slice(1)}`)),
                    h('button', {
                      type: 'button',
                      className: 'dots-icon-btn dots-icon-btn-xs',
                      title: t('auth.syncSession'),
                      onClick: () => void store.syncHitlSession({ domain: site.domain }).catch(() => {}),
                    }, h(SmallIcon, { kind: 'refresh', size: 12 })),
                    h('button', {
                      type: 'button',
                      className: 'dots-icon-btn dots-icon-btn-xs is-danger',
                      title: t('auth.logoutSite'),
                      onClick: () => void store.logoutVaultSite(site.domain).catch(() => {}),
                    }, h(SmallIcon, { kind: 'trash', size: 12 }))));
              })),

        sites.length > 0
          ? h('div', { style: { display: 'flex', justifyContent: 'flex-end', paddingTop: 2 } },
              h('button', {
                type: 'button',
                className: `dots-btn dots-btn-sm ${wipeArmed ? 'dots-btn-danger-solid' : 'dots-btn-danger'}`,
                onBlur: () => setWipeArmed(false),
                onClick: () => void handleWipe(),
              }, h(SmallIcon, { kind: 'trash', size: 12 }), wipeArmed ? t('auth.wipeConfirm') : t('auth.wipeVault')))
          : null,
      );
    }

    function FirstMeetOnboarding({ store, snap, t }) {
      const [species, setSpecies] = useState('whale');
      const [paletteId, setPaletteId] = useState('sapphire');
      const [seed, setSeed] = useState(() => `dot-${Date.now().toString(36)}`);
      const [name, setName] = useState('');
      const [brevity, setBrevity] = useState(snap.settings?.defaultBrevity || 'concise');
      const [tone, setTone] = useState(snap.settings?.defaultTone || 'warm');
      const [ambientTheme, setAmbientTheme] = useState(snap.settings?.ambientTheme || 'abyssal_whale');
      const [selectedRhythms, setSelectedRhythms] = useState(['morning']);
      const [firstMemory, setFirstMemory] = useState('');
      const [busy, setBusy] = useState(false);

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
        store.setPreviewAppearance({ ambientTheme: nextTheme });
      };

      const handleAwaken = async () => {
        const cleanName = name.trim();
        if (!cleanName || busy) return;
        setBusy(true);
        try {
          const rhythmDefs = {
            morning: { id: 'morning', label: t('onboard.rhythmMorning'), cronExpr: '0 9 * * *' },
            study: { id: 'study', label: t('onboard.rhythmStudy'), cronExpr: '0 18 * * *' },
            digest: { id: 'digest', label: t('onboard.rhythmDigest'), cronExpr: '0 21 * * *' },
          };
          await store.completeOnboarding({
            name: cleanName,
            avatarStyle: species,
            avatarSeed: seed,
            accentColor: paletteId,
            brevity,
            tone,
            ambientTheme,
            rhythms: selectedRhythms.map(id => rhythmDefs[id]).filter(Boolean),
            firstMemory: firstMemory.trim(),
            language: detectLocaleLang(t),
          });
        } catch (err) {
          store.showToast(tpl(t('toast.error'), { msg: err?.message || String(err) }), 'error');
        } finally {
          setBusy(false);
        }
      };

      const ctaLabel = busy
        ? t('onboard.creating')
        : tpl(t('onboard.awakenBtn'), { name: name.trim() || t('onboard.awakenDefaultName') });

      return h('div', { className: 'dots-onboard', 'data-dots-theme': ambientTheme },
        h('div', { className: 'dots-onboard-inner' },
          // Live Preview Hero
          h('div', { className: 'dots-onboard-hero' },
            h(BotMascotAvatar, { seed, style: species, palette: paletteId, size: 92 }),
            h('h1', { className: 'dots-onboard-title' }, t('onboard.title')),
            h('p', { className: 'dots-onboard-sub' }, t('onboard.subtitle'))),

          // Card 1: Identity
          h('section', { className: 'dots-onboard-card' },
            h('div', { className: 'dots-onboard-step-title' }, t('onboard.stepIdentity')),
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('onboard.nameLabel')),
              h('input', {
                type: 'text',
                className: 'dots-input',
                style: { fontSize: 15, padding: '9px 12px' },
                placeholder: t('onboard.namePlaceholder'),
                value: name,
                onChange: e => setName(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter' && name.trim()) void handleAwaken(); },
              }),
              h('div', { className: 'dots-suggestion-row', style: { marginTop: 4 } },
                h('span', { className: 'dots-hint' }, `${t('onboard.inspirationLabel')}:`),
                ...ONBOARDING_NAME_CHIPS.map(chip => h('button', {
                  key: chip,
                  type: 'button',
                  className: `dots-suggestion-chip${name === chip ? ' is-selected' : ''}`,
                  onClick: () => setName(chip),
                }, chip)))),
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('onboard.speciesLabel')),
              h(MarineSpeciesPicker, {
                styleValue: species,
                paletteValue: paletteId,
                seedValue: seed,
                onStyleChange: setSpecies,
                onPaletteChange: setPaletteId,
                onShuffle: shuffleIdentity,
                t,
                iconSize: 40,
              }))),

          // Card 2: Communication Style & Atmosphere
          h('section', { className: 'dots-onboard-card' },
            h('div', { className: 'dots-onboard-step-title' }, t('onboard.stepStyle')),
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('onboard.brevityLabel')),
              h('div', { className: 'dots-choice-grid', role: 'radiogroup' },
                ...[
                  { id: 'concise', title: t('onboard.brevityConcise'), desc: t('onboard.brevityConciseDesc') },
                  { id: 'balanced', title: t('onboard.brevityBalanced'), desc: t('onboard.brevityBalancedDesc') },
                  { id: 'detailed', title: t('onboard.brevityDetailed'), desc: t('onboard.brevityDetailedDesc') },
                ].map(opt => h('button', {
                  key: opt.id,
                  type: 'button',
                  role: 'radio',
                  'aria-checked': brevity === opt.id,
                  className: `dots-choice-card${brevity === opt.id ? ' is-selected' : ''}`,
                  onClick: () => setBrevity(opt.id),
                },
                  h('strong', { style: { fontSize: 13 } }, opt.title),
                  h('span', { className: 'dots-hint' }, opt.desc))))),
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('onboard.toneLabel')),
              h(Segmented, {
                value: tone,
                options: TONE_MODES.map(tm => ({ value: tm, label: t(`onboard.tone${tm.charAt(0).toUpperCase()}${tm.slice(1)}`) })),
                onChange: setTone,
              })),
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('onboard.themeLabel')),
              h(AmbientThemePicker, { value: ambientTheme, onChange: handleThemePick, t }))),

          // Card 3: Starter Rhythms & First Memory
          h('section', { className: 'dots-onboard-card' },
            h('div', { className: 'dots-onboard-step-title' }, t('onboard.stepRhythms')),
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('onboard.rhythmsLabel')),
              h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
                ...[
                  { id: 'morning', label: t('onboard.rhythmMorning') },
                  { id: 'study', label: t('onboard.rhythmStudy') },
                  { id: 'digest', label: t('onboard.rhythmDigest') },
                ].map(r => h('button', {
                  key: r.id,
                  type: 'button',
                  className: `dots-rhythm-chip${selectedRhythms.includes(r.id) ? ' is-selected' : ''}`,
                  onClick: () => toggleRhythm(r.id),
                },
                  h(SmallIcon, { kind: selectedRhythms.includes(r.id) ? 'check' : 'clock', size: 13 }),
                  h('span', null, r.label))))),
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('onboard.memoryPromptLabel')),
              h('textarea', {
                className: 'dots-textarea',
                style: { minHeight: 72, fontFamily: 'inherit' },
                placeholder: t('onboard.memoryPromptPlaceholder'),
                value: firstMemory,
                onChange: e => setFirstMemory(e.target.value),
              }))),

          // Primary CTA
          h('div', { style: { display: 'flex', justifyContent: 'center', paddingTop: 4 } },
            h('button', {
              type: 'button',
              className: 'dots-btn dots-btn-primary dots-onboard-cta',
              disabled: busy || !name.trim(),
              onClick: () => void handleAwaken(),
            }, h(SmallIcon, { kind: 'sparkles', size: 16 }), ctaLabel))));
    }
