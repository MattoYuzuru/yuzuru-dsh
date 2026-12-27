    // Keep host preferences and in-Studio preferences on the same form. Optional
    // features own their actions; opening Preferences never starts a setup flow.
    function dotsSettingsCategories(t) {
      const say = (a, b) => dotsText(t, a, b);
      return [
        ['general', 'sliders', t('settings.appearanceSection')],
        typeof DotsAutonomySettings === 'function' && ['autonomy', 'compass',
          say('Assignments & learning', 'Поручения и обучение'), DotsAutonomySettings],
        typeof DotsDiveSettings === 'function' && ['dive', 'brain', 'DeepDive', DotsDiveSettings],
        typeof DotsTrustSettings === 'function' && ['trust', 'shield',
          say('Access & privacy', 'Доступ и защита'), DotsTrustSettings],
        typeof DotsRemoteSettings === 'function' && ['remote', 'cloud',
          say('Telegram & cloud', 'Telegram и облако'), DotsRemoteSettings],
        ['models', 'cpu', t('settings.modelsSection')],
        typeof DotsPerformanceSettings === 'function' && ['performance', 'activity',
          say('Performance', 'Быстродействие'), DotsPerformanceSettings],
        ['voice', 'phone', t('settings.voiceSection')],
        ['alerts', 'clock', t('settings.quietSection')],
        typeof DotsSurfacesSettings === 'function' && ['surfaces', 'sparkles',
          say('Interactive cards', 'Интерактивные карточки'), DotsSurfacesSettings],
        ['integrations', 'wrench', t('settings.integrationsSection')],
        ['reset', 'rollback', t('settings.dangerZone')],
      ].filter(Boolean);
    }

    function DotsVoiceDisclosure({ t, engineId }) {
      return h('div', { className: 'dots-hint' }, dotsText(t,
        'Your bot speaks using AI-generated audio. Cloud voices send text to the provider during a call.',
        'Голос бота создаёт ИИ. При использовании облачного голоса в звонке текст отправляется провайдеру.'),
        engineId === 'openai-gpt-realtime-2.1-mini' ? dotsText(t,
          ' Realtime may rephrase the text. Check the original for exact wording.',
          ' Realtime может перефразировать текст. Если важна точность, сверьтесь с оригиналом.') : null);
    }

    function DotsPreferencesStart({ t, categories, choose }) {
      const say = (a, b) => dotsText(t, a, b);
      const guides = {
        trust: say('Choose what bots can access', 'Выберите, к чему у ботов будет доступ'),
        autonomy: say('Set how often bots can act', 'Укажите, когда боты могут действовать сами'),
        dive: say('See how DeepDive learns', 'Узнайте, как учится DeepDive'),
        remote: say('Connect Telegram or another device', 'Подключите Telegram или другое устройство'),
      };
      const links = categories.filter(([id]) => Object.hasOwn(guides, id));
      if (!links.length) return null;
      return h('nav', { className: 'dots-settings-start', 'aria-label': t('settings.title') },
        ...links.map(([id, icon, name]) => h('button', {
          type: 'button', key: id, onClick: event => choose(id, event),
        }, h(SmallIcon, { kind: icon, size: 16 }),
          h('span', null, h('strong', null, name), h('span', null, guides[id])),
          h(SmallIcon, { kind: 'chevron-right' }))));
    }

    let dotsSettingsSearchId = 0;
    function DotsSettingsSearch({ t, active, choose, quiet }) {
      const [id] = useState(() => 'dots-setting-results-' + ++dotsSettingsSearchId);
      const [query, setQuery] = useState('');
      const [focused, setFocused] = useState(false);
      const [cursor, setCursor] = useState(0);
      const list = useRef(null);
      const pending = useRef(null);
      const index = useMemo(() => dotsSettingsIndex(t), [t]);
      const results = useMemo(() => focused ? dotsFindSettings(index, query) : [], [index, query, focused]);
      const selected = results[cursor] ? cursor : 0;
      const open = results.length > 0;
      const say = (a, b) => dotsText(t, a, b);
      const label = say('Search settings', 'Поиск по настройкам');
      const empty = focused && query.trim() && !open;
      const hint = item => item.anchor === 'settings.allowUrgent' && !quiet
        ? item.hint + say(' › Enable the schedule first', ' › Сначала включите расписание')
        : item.hint;
      const edit = value => { setCursor(0); setQuery(value); };
      const go = (item, event) => {
        pending.current = item;
        edit('');
        choose(item.section, event);
      };
      // The settings pane may already be open. Consume the request once, even
      // for a jump within that pane. Store updates must never steal focus.
      const useSearchLayout = React.useLayoutEffect ?? useEffect;
      useSearchLayout(() => {
        const item = pending.current;
        if (item && item.section === active) {
          pending.current = null;
          dotsFocusSetting(list.current.closest('.dots-settings'), item);
        }
      }, [active, query]);
      useSearchLayout(() => {
        if (open) list.current.children[selected]?.scrollIntoView?.({ block: 'nearest' });
      }, [open, selected, query]);
      const onKeyDown = event => {
        if (event.nativeEvent?.isComposing || event.altKey || event.ctrlKey || event.metaKey || !query) return;
        const key = event.key;
        if (key === 'Escape') edit('');
        else if (key === 'Enter') {
          if (open) go(results[selected], event);
        } else if (open && (key === 'ArrowDown' || key === 'ArrowUp')) {
          const step = key === 'ArrowDown' ? 1 : -1;
          setCursor((selected + step + results.length) % results.length);
        } else return;
        event.preventDefault();
        event.stopPropagation();
      };
      return h('div', { className: 'dots-settings-search' },
        h(SmallIcon, { kind: 'search', size: 15 }),
        h('input', {
          className: 'dots-input', type: 'search', role: 'combobox', value: query, maxLength: 120,
          autoComplete: 'off', autoCorrect: 'off', spellCheck: false, enterKeyHint: 'go',
          placeholder: say('Find a setting, e.g. voice or budget', 'Поиск настроек · голос, лимит…'),
          'aria-label': label, 'aria-autocomplete': 'list', 'aria-controls': id, 'aria-expanded': open,
          'aria-describedby': id + '-help', 'aria-activedescendant': open ? id + '-' + selected : undefined,
          onFocus: () => setFocused(true), onBlur: () => setFocused(false),
          onChange: event => edit(event.target.value), onKeyDown,
        }),
        h('span', { className: 'dots-search-sr', id: id + '-help' }, say(
          'Use up and down arrows to choose, Enter to open and Escape to clear.',
          'Выберите стрелками вверх и вниз, нажмите Enter для перехода или Escape для очистки.')),
        h('div', { className: empty ? 'dots-search-empty dots-hint' : 'dots-search-sr', role: 'status' },
          empty ? say('No matches. Try “voice”, “budget” or “folders”.', 'Ничего не найдено. Попробуйте «голос», «лимит» или «папки».')
            : open ? say('Matches · ', 'Совпадений · ') + results.length : ''),
        h('div', { className: 'dots-search-results', role: 'listbox', ref: list, id, hidden: !open, 'aria-label': label,
          onMouseDown: event => event.preventDefault() },
          ...results.map((item, i) => h('div', {
            key: item.section + item.anchor, id: id + '-' + i, role: 'option', 'aria-selected': i === selected,
            onClick: event => go(item, event),
          }, h('strong', null, item.title), h('span', { className: 'dots-hint' }, hint(item))))));
    }

    // Native plugin preferences. Keep edits separate from live settings. A refresh
    // (including a background spending update) must not overwrite unfinished input.
    function DotsSettingsPage({ store, t, view }) {
      const snap = useStore(store);
      t = resolveDotsTranslator(store, t);
      const [changes, setChanges] = useState({});
      const [integrationChanges, setIntegrationChanges] = useState({});
      const [catalogInput, setCatalogInput] = useState(null);
      const originals = useRef(new Map());
      const [saving, setSaving] = useState(false);
      const [switchingModel, setSwitchingModel] = useState(false);
      const [resetArmed, setResetArmed] = useState(false);
      const [resetting, setResetting] = useState(false);
      const [changingVisibility, setChangingVisibility] = useState(false);
      const [sitesOpen, setSitesOpen] = useState(false);
      const categories = dotsSettingsCategories(t);
      const target = view === 'studio' ? snap.dotsSettingsSection : null;
      const [selection, setSelection] = useState('general');
      const selected = target || selection;
      const current = categories.find(([id]) => id === selected) || categories[0];
      const [active, , sectionName, Extension] = current;
      const choose = (id, event) => {
        if (view === 'studio') store.openDotsSettings(id);
        else setSelection(id);
        setResetArmed(false);
        const panel = event.currentTarget.closest?.('.dots-settings');
        if (panel && panel.getBoundingClientRect().top < 0) panel.scrollIntoView?.({ block: 'start' });
        const scroll = panel?.closest?.('.dots-preferences-scroll');
        if (scroll) scroll.scrollTop = 0;
      };
      useEffect(() => () => store.setPreviewAppearance(null), [store]);
      useEffect(() => {
        if (view !== 'summary') void store.loadRouting().catch(() => {});
      }, [store, view]);

      if (view === 'summary') return h('span', null, t('settings.sub'));
      if (!snap.settings) return null;
      const draft = { ...snap.settings, ...changes };
      const integrations = snap.settings.integrations ?? {};
      const catalogText = catalogInput ?? JSON.stringify(integrations.models?.catalog ?? [], null, 2);
      let catalogError = '';
      let catalog;
      if (catalogInput !== null) {
        try {
          catalog = JSON.parse(catalogText.trim() || '[]');
          if (!Array.isArray(catalog)) catalogError = t('settings.catalogArray');
          else if (catalog.some(entry => !String(entry?.provider ?? '').trim() || !String(entry?.id ?? entry?.model ?? '').trim())) {
            catalogError = t('settings.catalogEntry');
          }
        } catch {
          catalogError = t('settings.catalogInvalid');
        }
      }

      const isDirty = catalogInput !== null || Object.keys(integrationChanges).length > 0
        || Object.keys(changes).some(key => changes[key] !== snap.settings[key]);
      const readField = (settings, key) => {
        const [section, field] = key.split('.');
        return field ? settings.integrations?.[section]?.[field] : settings[key];
      };
      const discard = () => {
        originals.current.clear();
        setChanges({});
        setIntegrationChanges({});
        setCatalogInput(null);
        store.setPreviewAppearance(null);
      };
      const showError = err => store.showToast(tpl(t('toast.error'), { msg: err?.message || String(err) }), 'error');
      const save = async () => {
        if (catalogError || saving || changingVisibility || !isDirty) return;
        const patch = { ...changes };
        if (catalogInput !== null || Object.keys(integrationChanges).length) {
          // The server replaces integration overrides as one unit. Merge edits
          // into the latest effective values, including fields hidden in details.
          patch.integrations = structuredClone(integrations);
          for (const [section, entries] of Object.entries(integrationChanges)) {
            const target = patch.integrations[section] ??= {};
            for (const [key, { value, list }] of Object.entries(entries)) {
              target[key] = list ? value.split(',').map(s => s.trim()).filter(Boolean) : value;
            }
          }
          if (catalogInput !== null) (patch.integrations.models ??= {}).catalog = catalog;
        }
        setSaving(true);
        try {
          await store.saveSettings(patch, originals.current);
          discard();
        } catch (err) {
          // Keep the draft. A second explicit save can confirm the user's choice.
          if (err.status === 409) {
            for (const key of originals.current.keys()) originals.current.set(key, readField(store.state.settings, key));
          }
          showError(err);
        } finally {
          setSaving(false);
        }
      };

      const targetBot = snap.bots.find(b => b.role === 'chief_meta') ?? snap.bots.find(b => b.id === PRIME_BOT_ID) ?? snap.bots[0];
      const targetBotId = targetBot?.id ?? PRIME_BOT_ID;
      const botManifest = snap.botDetailsById[targetBotId]?.manifest ?? targetBot;
      const pinned = botManifest?.modelRouting?.pinnedRoute;
      const routeId = r => r.provider + '/' + r.model;
      const currentChatModel = pinned ? routeId(pinned) : 'auto';
      const routes = Array.isArray(snap.routing?.routes) ? snap.routing.routes : [];
      const applyChatModel = async (value, target = null) => {
        if (!targetBot || switchingModel || (currentChatModel === value && !target)) return;
        setSwitchingModel(true);
        try {
          const { provider, model } = value === 'auto' ? {} : parseRouteString(value);
          await store.switchRouting(value === 'auto'
            ? { botId: targetBotId, action: 'set_policy', policy: snap.settings.billingPolicy || 'subscription_first' }
            : { botId: targetBotId, action: 'pin', target: target || { provider, model } });
          await store.loadBotRuntime(targetBotId);
        } catch (err) {
          showError(err);
        } finally {
          setSwitchingModel(false);
        }
      };
      const changeVisibility = async dotsEnabled => {
        setChangingVisibility(true);
        try {
          await store.saveSettings({ dotsEnabled });
        } catch (err) {
          showError(err);
        } finally {
          setChangingVisibility(false);
        }
      };
      const handleReset = async () => {
        if (!resetArmed) { setResetArmed(true); return; }
        setResetArmed(false);
        setResetting(true);
        try {
          await store.resetToOnboarding();
          discard();
        } catch (err) {
          showError(err);
        } finally {
          setResetting(false);
        }
      };

      const { theme, fontStyle } = applyDotsAppearanceStyle(draft);
      const engines = snap.call.engines?.length ? snap.call.engines : DEFAULT_TTS_ENGINES;
      const remember = key => {
        if (!originals.current.has(key)) originals.current.set(key, readField(snap.settings, key));
      };
      const change = patch => {
        for (const key of Object.keys(patch)) remember(key);
        setChanges(prev => ({ ...prev, ...patch }));
      };
      const preview = patch => {
        change(patch);
        store.setPreviewAppearance(patch);
      };
      const editIntegration = (section, key, value, list = false) => {
        remember(section + '.' + key);
        setIntegrationChanges(prev => ({
          ...prev, [section]: { ...prev[section], [key]: { value, list } },
        }));
      };
      const hint = key => h('div', { className: 'dots-hint' }, h(SettingsMarkdown, { text: t(key), t }));
      const row = (...children) => h('div', { className: 'dots-grid-2' }, ...children);
      const field = (label, ...children) => h('div', { className: 'dots-field', 'data-dots-setting': label },
        h('span', { className: 'dots-label' }, t(label)), ...children);
      const section = (id, title, ...children) => h('section', {
        key: id, className: 'dots-card', hidden: id !== active, 'data-dots-pane': id, tabIndex: -1, 'aria-label': t(title),
      }, h('h3', { className: 'dots-card-title' }, t(title)), ...children);
      const details = (title, ...children) => h('details', { className: 'dots-details', 'data-dots-setting': title },
        h('summary', null, t(title)), h('div', { className: 'dots-details-body' }, ...children));
      const toggle = (label, checked, onChange, description, disabled = false) => h('div', { className: 'dots-toggle-row', 'data-dots-setting': label },
        h('div', null, t(label), description && hint(description)),
        h(Switch, { checked, label: t(label), onChange, disabled: disabled || saving }));
      const input = (label, value, onChange, props = {}) => field(label, h('input', {
        className: 'dots-input', 'aria-label': t(label), value, onChange: e => onChange(e.target.value), ...props,
      }));
      const select = (label, value, onChange, options, disabled = false) => field(label, h('select', {
        className: 'dots-select', 'aria-label': t(label), value, disabled, onChange: e => onChange(e.target.value),
      }, ...options));
      const integration = (section, key, label, placeholder = '', list = false) => {
        const original = integrations[section]?.[key];
        const value = integrationChanges[section]?.[key]?.value ?? (Array.isArray(original) ? original.join(', ') : original ?? '');
        return input(label, value, v => editIntegration(section, key, v, list), {
          placeholder: placeholder || (list ? t('settings.commaListPlaceholder') : ''),
        });
      };
      const limit = (label, key, fallback) => input(label, draft[key] ?? fallback,
        value => change({ [key]: Math.max(0, Number(value) || 0) }), { type: 'number', min: 0, step: 0.01 });
      const brain = (label, key) => input(label, draft[key] || '', value => change({ [key]: value }),
        { list: 'dots-voice-routes', placeholder: t('settings.autoModelsPlaceholder') });
      const systemTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const quiet = draft.quietHoursEnabled !== false;
      const busy = saving || resetting || changingVisibility;
      const tts = draft.defaultTtsEngineId || 'browser-webspeech';
      const localOnly = draft.billingPolicy === 'free_only';
      const voicePending = draft.defaultTtsEngineId !== snap.settings.defaultTtsEngineId ||
        draft.defaultTtsVoice !== snap.settings.defaultTtsVoice;

      return h('div', { className: 'dots-settings', 'data-dots-theme': theme, lang: detectLocaleLang(t), style: fontStyle },
        h(DotsSettingsSearch, { t, active, choose, quiet }),
        h('div', { className: 'dots-settings-layout' },
          h('nav', { className: 'dots-settings-nav', 'aria-label': t('settings.title') },
            ...categories.map(([id, icon, name]) => h('button', {
              type: 'button', key: id, 'data-dots-section': id,
              'aria-current': active === id ? 'page' : undefined,
              onClick: event => choose(id, event),
            }, h(SmallIcon, { kind: icon, size: 15 }), name)),
            h('select', {
              className: 'dots-select dots-settings-select', value: active, 'aria-label': t('settings.title'),
              onChange: event => choose(event.target.value, event),
            }, ...categories.map(([id, , name]) => h('option', { key: id, value: id }, name)))),
          h('fieldset', { disabled: saving || resetting, className: 'dots-settings-group' },
          active === 'general' && h(DotsPreferencesStart, { t, categories, choose }),
          // Only the active integration owns live controls. Never retain hidden
          // credential inputs, permission prompts or feature polling loops.
          Extension && h('section', {
            key: active, 'aria-label': sectionName, tabIndex: -1,
            className: 'dots-settings-extension', 'data-dots-pane': active,
          }, h(Extension, { store, snap, t, active: true })),
          section('general', 'settings.appearanceSection',
            toggle('settings.dotsEnabled', draft.dotsEnabled !== false, changeVisibility, 'settings.dotsEnabledHint', changingVisibility),
            h(DotsLanguagePicker, { store, t }),
            field('settings.ambientTheme', h(AmbientThemePicker, {
              value: draft.uiTheme || draft.ambientTheme || 'abyssal_whale', onChange: uiTheme => preview({ uiTheme }), t,
            })),
            field('settings.fontSize', h(Segmented, {
              label: t('settings.fontSize'),
              value: String(draft.chatFontSize ?? draft.fontSizePreset ?? 'auto'),
              options: FONT_SIZE_PRESETS.map(p => ({ value: p, label: p === 'auto' ? t('settings.fontSizeAuto') : p })),
              onChange: val => preview({ chatFontSize: val === 'auto' ? 'auto' : Number(val) }),
            })),
            field('settings.defaultBrevity', h(Segmented, {
              label: t('settings.defaultBrevity'),
              value: draft.responseBrevity || draft.defaultBrevity || 'concise',
              options: [
                { value: 'concise', label: t('onboard.brevityConcise') },
                { value: 'balanced', label: t('onboard.brevityBalanced') },
                { value: 'detailed', label: t('onboard.brevityDetailed') },
              ],
              onChange: responseBrevity => change({ responseBrevity }),
            })),
            field('settings.defaultTone', h(Segmented, {
              label: t('settings.defaultTone'),
              value: draft.responseTone || draft.defaultTone || 'warm',
              options: TONE_MODES.map(mode => ({ value: mode, label: t(`onboard.tone${mode.charAt(0).toUpperCase()}${mode.slice(1)}`) })),
              onChange: responseTone => change({ responseTone }),
            }))),
          section('models', 'settings.modelsSection',
            row(
              select('settings.defaultChatModel', currentChatModel, applyChatModel, [
                h('option', { key: 'auto', value: 'auto' }, t('config.autoRoute')),
                currentChatModel !== 'auto' && !routes.some(r => routeId(r) === currentChatModel)
                  ? h('option', { key: currentChatModel, value: currentChatModel }, currentChatModel) : null,
                ...routes.map(o => h('option', { key: routeId(o), value: routeId(o) },
                  (o.label || o.model) + ' · ' + dotsBillingLabel(t, o.billing || 'AUTO'))),
              ], switchingModel || !targetBot),
              select('config.billingPolicy', draft.billingPolicy || 'subscription_first', billingPolicy => change({ billingPolicy }),
                BILLING_POLICIES.map(bp => h('option', { key: bp, value: bp }, t('billing.' + bp))))),
            dotsEffortField({ t, pin: pinned, routes, busy: switchingModel || !targetBot,
              onPin: target => applyChatModel(currentChatModel, target) }),
            hint('settings.modelHint'),
            h(DotsResponsiveness, { routing: snap.routing, t }),
            details('settings.billingSection',
              row(limit('settings.softCapUsd', 'globalSoftCapDailyUsd', 1), limit('settings.hardCapUsd', 'globalMaxUsdPerDay', 5)),
              row(limit('settings.monthlyCapUsd', 'globalMaxUsdPerMonth', 150), limit('settings.perTurnConfirmUsd', 'perTurnConfirmUsd', 0.5)))),
          section('voice', 'settings.voiceSection',
            h(DotsVoiceDisclosure, { t, engineId: tts }),
            h('div', { className: 'dots-hint' }, dotsText(t, 'Save to change the default for new calls. A voice set in a Dot’s profile takes precedence.',
              'Сохраните выбор для новых звонков. Если у бота есть свой голос в профиле, он останется прежним.')),
            select('settings.defaultTts', tts, defaultTtsEngineId => change({ defaultTtsEngineId, defaultTtsVoice: '' }), [
              h('option', { key: 'auto', value: 'auto' }, dotsText(t, 'Choose on this device', 'Подобрать на устройстве')),
              ...dotsEngineOptions(t, engines, tts, localOnly),
            ]),
            active === 'voice' && h(DotsVoiceChoice, { store, t, engines, engineId: tts, voice: draft.defaultTtsVoice,
              busy, localOnly, pending: voicePending, inCall: snap.call.active, changeVoice: defaultTtsVoice => change({ defaultTtsVoice }),
              chooseExample: (defaultTtsEngineId, defaultTtsVoice) => change({ defaultTtsEngineId, defaultTtsVoice }) }),
            typeof CallMicrophonePreference === 'function'
              ? h('div', { 'data-dots-setting': 'microphone' }, h(CallMicrophonePreference, { t })) : null,
            toggle('settings.autoDeepDefault', draft.autoDeepDefault !== false, autoDeepDefault => change({ autoDeepDefault })),
            details('settings.voiceModels',
              row(brain('settings.defaultFastBrain', 'defaultFastBrain'), brain('settings.defaultDeepBrain', 'defaultDeepBrain')),
              h('datalist', { id: 'dots-voice-routes' },
                ...routes.map(o => h('option', { key: routeId(o), value: routeId(o) }, o.label || o.model))),
              hint('settings.modelRoutesHint'))),
          section('alerts', 'settings.quietSection',
            toggle('config.quietHours', quiet, quietHoursEnabled => change({ quietHoursEnabled })),
            quiet && row(
              input('config.quietStart', draft.quietHoursStart || '23:00', quietHoursStart => change({ quietHoursStart }), { type: 'time' }),
              input('config.quietEnd', draft.quietHoursEnd || '08:00', quietHoursEnd => change({ quietHoursEnd }), { type: 'time' })),
            quiet && toggle('settings.allowUrgent', Boolean(draft.allowUrgentBreakthrough), allowUrgentBreakthrough => change({ allowUrgentBreakthrough })),
            row(input('settings.timezone', draft.defaultTimezone ?? 'UTC', defaultTimezone => change({ defaultTimezone }), { placeholder: 'UTC' }),
              h('div', { className: 'dots-field' },
                hint('settings.timezoneHint'),
                systemTimezone && h('button', { type: 'button', className: 'dots-btn dots-btn-sm dots-btn-ghost',
                  onClick: () => change({ defaultTimezone: systemTimezone }) }, t('settings.useSystemTimezone'), ' · ', systemTimezone)))),
          section('integrations', 'settings.integrationsSection',
            hint('settings.integrationsHint'),
            h('details', { className: 'dots-details', 'data-dots-setting': 'auth.vaultTitle',
              onToggle: e => setSitesOpen(e.currentTarget.open) },
              h('summary', null, t('auth.vaultTitle')),
              active === 'integrations' && sitesOpen && h('div', { className: 'dots-details-body' }, h(AuthVaultPanel, { store, snap, t, hiddenHeading: true }))),
            details('settings.integrationBrowser',
              hint('settings.browserHint'),
              row(integration('browser', 'cdpUrl', 'settings.cdpUrl', t('settings.cdpUrlPlaceholder')),
                integration('browser', 'agentChromeBin', 'settings.agentChromeBin', t('settings.agentChromePlaceholder')))),
            details('settings.integrationIdentity',
              row(integration('identity', 'instanceName', 'settings.instanceName'),
                integration('identity', 'nodeId', 'settings.nodeId', t('settings.nodeIdPlaceholder'))),
              row(integration('identity', 'cloudBridgeUrl', 'settings.cloudBridgeUrl', 'http://127.0.0.1:3849'),
                integration('identity', 'cloudEndpoint', 'settings.cloudEndpoint', t('settings.optionalPlaceholder'))),
              integration('identity', 'workspaceRoots', 'settings.workspaceRoots', '', true),
              integration('identity', 'shellAllowlist', 'settings.shellAllowlist', 'git, ls, node, npm', true),
              hint('settings.dataDirHostOnly')),
            details('settings.integrationLms',
              toggle('settings.lmsEnabled', integrationChanges.lms?.enabled?.value ?? Boolean(integrations.lms?.enabled),
                value => editIntegration('lms', 'enabled', value)),
              row(integration('lms', 'domain', 'settings.lmsDomain', 'lms.example.edu'),
                integration('lms', 'label', 'settings.lmsLabel', t('settings.lmsExample'))),
              integration('lms', 'loginUrl', 'settings.lmsLoginUrl', 'https://lms.example.edu/login'),
              row(integration('lms', 'scriptPath', 'settings.lmsScriptPath', '/path/to/lms-helper.py'),
                integration('lms', 'pythonBin', 'settings.lmsPythonBin', 'python3')),
              row(integration('lms', 'storageStatePath', 'settings.lmsStorageStatePath', t('settings.optionalPlaceholder')),
                integration('lms', 'cdpUrl', 'settings.lmsCdpUrl', t('settings.lmsCdpUrlPlaceholder'))),
              integration('lms', 'ssoAllowedHosts', 'settings.lmsSsoHosts', 'sso.example.edu', true)),
            details('settings.integrationMcp',
              row(integration('mcp', 'scopeServiceName', 'settings.mcpScopeServiceName', 'localMcpScope'),
                integration('mcp', 'routerConfigPath', 'settings.mcpRouterConfigPath', t('settings.optionalPlaceholder'))),
              integration('mcp', 'defaultServers', 'settings.mcpDefaultServers', '', true),
              integration('mcp', 'excludedServers', 'settings.mcpExcludedServers', '', true)),
            details('settings.integrationModels',
              row(integration('models', 'ollamaBaseUrl', 'settings.ollamaBaseUrl', 'http://127.0.0.1:11434'),
                integration('sessions', 'cliPath', 'settings.sessionsCliPath', 'agent-sessions')),
              integration('tts', 'pythonPath', 'settings.ttsPythonPath', 'python3'),
              field('settings.modelCatalog',
                h('textarea', {
                  className: 'dots-input', rows: 5, spellCheck: false, 'aria-label': t('settings.modelCatalog'),
                  'aria-invalid': Boolean(catalogError), style: { fontFamily: 'var(--dots-code-font)' },
                  value: catalogText, placeholder: '[]', onChange: e => {
                    remember('models.catalog');
                    setCatalogInput(e.target.value);
                  },
                }),
                catalogError && h('div', { role: 'alert', className: 'dots-hint', style: { color: 'var(--dsw-alias-state-error-primary)' } }, catalogError),
                hint('settings.modelCatalogHint')))),
          section('reset', 'settings.dangerZone',
            hint('settings.resetWarning'),
            h('button', {
              type: 'button',
              className: 'dots-btn dots-btn-sm ' + (resetArmed ? 'dots-btn-danger-solid' : 'dots-btn-danger'),
              disabled: busy, onBlur: () => setResetArmed(false), onClick: handleReset,
            }, t(resetArmed ? 'settings.resetOnboardingConfirm' : 'settings.resetOnboarding'))))),
        h('div', { className: 'dots-settings-foot', hidden: !isDirty && (Boolean(Extension) || active === 'reset') },
          h('span', { className: 'dots-hint', role: 'status' },
            catalogError && active !== 'integrations'
              ? h('button', { type: 'button', className: 'dots-btn dots-btn-ghost dots-btn-sm',
                  onClick: event => choose('integrations', event) }, catalogError)
              : catalogError || (isDirty ? t('settings.unsaved') : '')),
          h('div', { className: 'dots-actions' },
            isDirty && h('button', { type: 'button', className: 'dots-btn dots-btn-ghost', disabled: busy, onClick: discard }, t('actions.discard')),
            h('button', { type: 'button', className: 'dots-btn dots-btn-primary', disabled: busy || !isDirty || Boolean(catalogError), onClick: save }, t('actions.save')))));
    }

    function DotsToast({ store, t }) {
      t = resolveDotsTranslator(store, t);
      const snap = useStore(store);
      if (!snap.toast) return null;
      const cls = snap.toast.tone === 'error' ? ' is-error' : (snap.toast.tone === 'success' ? ' is-success' : '');
      return h('div', { className: 'dots-overlay dots-toast-wrap' },
        h('div', { className: `dots-toast${cls}`, role: snap.toast.tone === 'error' ? 'alert' : 'status', 'aria-live': 'polite' },
          h('span', null, snap.toast.message),
          h('button', {
            type: 'button',
            className: 'dots-icon-btn dots-icon-btn-xs',
            'aria-label': t('actions.close'),
            onClick: () => store.dismissToast(),
          }, h(SmallIcon, { kind: 'close', size: 12 }))));
    }

    function mountDots(ctx, subscribe) {
      ensureStyles();
      ctx.effect(() => () => removeStyles(), 'proactive-bots: styles');
      ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'proactive-bots: locale');
      const hostTranslator = ctx.locale.bind(NS);

      const openStudio = () => {
        const layout = getService(ctx, 'layout');
        if (layout && typeof layout.selectPanel === 'function') {
          layout.selectPanel(PANEL_ID);
        }
      };

      const connection = getService(ctx, 'connection');
      const fetchImpl = typeof connection?.fetch === 'function' ? connection.fetch.bind(connection) : undefined;
      const store = new DotsClientStore({ t: hostTranslator, fetchImpl });
      const t = store.t;
      store.start(sinks => subscribe(ctx, sinks));
      ctx.effect(() => () => store.dispose(), 'proactive-bots: store lifecycle');

      // 1. Left Global Sidebar Entry (`sidebar.panellist` order 13, id `proactive-bots`)
      // Reactive to `settings.dotsEnabled !== false` so hiding Dots in Settings takes effect immediately!
      let sidebarDisposer = null;
      let lastDotsEnabled = null;
      const syncSidebarRegistration = () => {
        const enabled = store.state.settings?.dotsEnabled !== false;
        if (lastDotsEnabled === enabled) return;
        lastDotsEnabled = enabled;
        if (enabled) {
          if (!sidebarDisposer) {
            ctx.slots.inject('sidebar.panellist', () => {
              const dispose = ctx.slots.register({
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 13,
                locale: NS,
                label: () => t('sidebar.label'),
              }, DotsGlyph);
              sidebarDisposer = typeof dispose === 'function' ? dispose : () => {};
              return () => {
                const d = sidebarDisposer;
                sidebarDisposer = null;
                lastDotsEnabled = null;
                try { d?.(); } catch {}
              };
            });
          }
        } else if (sidebarDisposer) {
          const d = sidebarDisposer;
          sidebarDisposer = null;
          try { d(); } catch {}
        }
      };
      syncSidebarRegistration();
      const unsubSidebar = store.subscribe(syncSidebarRegistration);
      ctx.effect(() => () => {
        unsubSidebar();
        if (sidebarDisposer) {
          const d = sidebarDisposer;
          sidebarDisposer = null;
          try { d(); } catch {}
        }
      }, 'proactive-bots: sidebar toggle');

      // 2. Full-Screen Dots Studio (`main` key `proactive-bots`)
      store.openLiveDeepDive = () => {
        const layout = typeof ctx.get === 'function' ? ctx.get('layout') : ctx.layout;
        if (layout && typeof layout.selectPanel === 'function') {
          layout.selectPanel('deep-dive');
        }
      };
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        inject: () => ({ store }),
      }, DotsStudioPage));

      // 3. Persistent Live Voice Call Overlay, DeepDive Overlay & Toast (`shell.overlay`)
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'proactive-bots-call-overlay',
        order: 60,
        locale: NS,
        inject: () => ({ store }),
      }, VoiceCallOverlay));

      if (typeof DotsDiveOverlay === 'function') {
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'proactive-bots-dive-overlay',
          order: 62,
          locale: NS,
          inject: () => ({ store }),
        }, DotsDiveOverlay));
      }

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'proactive-bots-toast',
        order: 94,
        locale: NS,
        inject: () => ({ store }),
      }, DotsToast));

      // 4. Native Plugin Settings (`plugins.bundle.config` + DSH Settings `Cmd+,` `settings.section`!)
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: PKG_NAME,
        locale: NS,
        inject: () => ({ store }),
      }, DotsSettingsPage));

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: PANEL_ID,
        order: 45,
        locale: NS,
        label: () => t('plugin.title'),
        inject: () => ({ store }),
      }, DotsSettingsPage));

      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: PANEL_ID,
        inline: true,
      }, DotsGlyph));

      // 5. Global Keyboard Shortcut `proactiveBots.open` (Cmd+Shift+P / Ctrl+Shift+P)
      // Avoids Cmd+Shift+D (`dailyTasks.open`), Cmd+Shift+F (`agentFactory.open`),
      // and Cmd+P / Cmd+Alt+P (`workspace.files`).
      const registerShortcut = (targetCtx) => {
        const shortcuts = getService(targetCtx, 'shortcuts');
        if (!shortcuts || typeof shortcuts.register !== 'function') return () => {};
        try {
          return shortcuts.register({
            id: 'proactiveBots.open',
            label: () => t('shortcut.label'),
            aliases: ['dots', 'proactive bots', 'prime', 'voice call', 'боты', 'прайм', 'проактивные боты'],
            defaults: {
              'desktop:macos': { code: 'KeyP', modifiers: ['primary', 'shift'] },
              'desktop:windows': { code: 'KeyP', modifiers: ['primary', 'shift'] },
              'desktop:linux': { code: 'KeyP', modifiers: ['primary', 'shift'] },
              'web:macos': { code: 'KeyP', modifiers: ['primary', 'shift'] },
              'web:windows': { code: 'KeyP', modifiers: ['primary', 'shift'] },
            },
            regions: ['page', 'editable', 'terminal'],
            modals: [],
            resolve: () => ({
              status: 'handled',
              run: () => openStudio(),
            }),
          });
        } catch (err) {
          console.warn('[proactive-bots] shortcut registration skipped:', err);
          return () => {};
        }
      };

      bindOptionalClientService(ctx, 'shortcuts', 'proactive-bots: shortcut', registerShortcut);
      return store;
    }

    return {
      inject: ['slots', 'locale', 'remote'],
      DotsClientStore,
      SettingsMarkdown,
      DotsLanguagePicker,
      DotsResponsiveness,
      dotsEmptyChatDescription,
      ChatPhoto,
      prepareDotsAttachment,
      scopedPhotoUrl,
      loadDotsPhoto,
      resolveDotsTranslator,
      dotsText,
      requestFactoryPlan,
      BargeInVadDetector,
      DualHorizonSegmenter,
      PlaybackClock,
      CallPlaybackEngine,
      CallAudioPipeline,
      ComposerDictationCapture,
      encodeWave16k,
      resampleTo16kMono,
      bytesToBase64,
      base64ToBytes,
      pcm16Base64ToFloat32,
      computeRms,
      dbFromRms,
      levelFromRms,
      extractDshVisualBlocks,
      renderMarkdownBlockTree,
      buildLifeGraphLayout,
      classifyRouteBillingBadge,
      REPLY_QUOTE_MAX_UNITS,
      sliceUtf16Safe,
      buildFullMessageReplyQuote,
      extractExactSelectionReplyQuote,
      normalizeReplyToPayload,
      normalizeStoredReplyTo,
      resolveMessageSelection,
      MessageReplyQuote,
      ComposerReplyPreview,
      DshVisualRenderer,
      RichMarkdownWithVisuals,
      TypingIndicatorBubble,
      BotMascotAvatar,
      resolveMascotConfig,
      MASCOT_SPECIES_LIST,
      MASCOT_PALETTES,
      AMBIENT_THEMES,
      useDismissibleLayer,
      AmbientThemePicker,
      MarineSpeciesPicker,
      VisualRhythmBuilder,
      AuthPromptVisualBlock,
      AuthVaultPanel,
      FirstMeetOnboarding,
      ActiveResearchLanesBar,
      GlobalViewTopbar,
      BotChatCanvas,
      RightChatsListPane,
      RightBotProfilePane,
      RightProfileCustomizeTab,
      RightCallDetailPane,
      DotsStudioPage,
      DotsTodayView,
      dotsTodayData,
      ApprovalsView,
      InboxFeedView,
      VoiceCallOverlay,
      DotsDiveOverlay: typeof DotsDiveOverlay === 'function' ? DotsDiveOverlay : undefined,
      DotsDiveSettings: typeof DotsDiveSettings === 'function' ? DotsDiveSettings : undefined,
      DotsDiveShare: typeof DotsDiveShare === 'function' ? DotsDiveShare : undefined,
      DotsDiveEntry: typeof DotsDiveEntry === 'function' ? DotsDiveEntry : undefined,
      DotsSettingsPage,
      LOCALES: { en, ru },
      API,
      apply(ctx) { mountDots(ctx, followEvents); },
      mountDots,
    };
