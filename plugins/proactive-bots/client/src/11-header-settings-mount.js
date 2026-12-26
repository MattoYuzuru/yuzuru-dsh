    // -------------------------------------------------------------------------
    // Native Plugin Settings, Toast & Cordis Mount
    // -------------------------------------------------------------------------

    function DotsSettingsPage({ store, t, view }) {
      const snap = useStore(store);
      const [draft, setDraft] = useState(() => structuredClone(snap.settings));
      const [saving, setSaving] = useState(false);
      const [switchingModel, setSwitchingModel] = useState(false);
      const [catalogText, setCatalogText] = useState(() => JSON.stringify(snap.settings?.integrations?.models?.catalog ?? [], null, 2));
      const [catalogError, setCatalogError] = useState('');
      const [resetArmed, setResetArmed] = useState(false);
      const [resetting, setResetting] = useState(false);
      const baselineRef = useRef(snap.settings ?? null);

      useEffect(() => {
        if (!snap.settings) return;
        const previousBaseline = baselineRef.current;
        baselineRef.current = snap.settings;
        setDraft(prev => {
          if (!prev) return structuredClone(snap.settings);
          const dirty = JSON.stringify(prev) !== JSON.stringify(previousBaseline);
          return dirty ? prev : structuredClone(snap.settings);
        });
        setCatalogText(JSON.stringify(snap.settings?.integrations?.models?.catalog ?? [], null, 2));
        setCatalogError('');
      }, [snap.settings?.revision]);

      useEffect(() => () => {
        store.setPreviewAppearance(null);
      }, [store]);

      if (view === 'summary') return h('span', null, t('settings.sub'));
      if (!draft) return null;

      const isDirty = JSON.stringify(draft) !== JSON.stringify(snap.settings);
      const save = async () => {
        setSaving(true);
        try {
          await store.saveSettings(draft);
        } catch (err) {
          store.showToast(tpl(t('toast.error'), { msg: err.message }), 'error');
        } finally {
          setSaving(false);
        }
      };

      const targetBot = snap.bots.find(b => b.role === 'chief_meta') ?? snap.bots.find(b => b.id === PRIME_BOT_ID) ?? snap.bots[0] ?? null;
      const targetBotId = targetBot?.id ?? PRIME_BOT_ID;
      const botManifest = (targetBotId && snap.botDetailsById[targetBotId]?.manifest) ?? targetBot ?? null;
      const primeRouting = botManifest?.modelRouting ?? {};
      const currentChatModel = primeRouting.pinnedRoute
        ? `${primeRouting.pinnedRoute.provider}/${primeRouting.pinnedRoute.model}`
        : 'auto';

      const applyChatModel = async (nextRoute) => {
        if (!targetBot) return;
        setSwitchingModel(true);
        try {
          if (nextRoute === 'auto') {
            await store.switchRouting({
              botId: targetBotId,
              action: 'set_policy',
              policy: draft.billingPolicy || 'subscription_first',
            });
          } else {
            const parsed = parseRouteString(nextRoute);
            await store.switchRouting({
              botId: targetBotId,
              action: 'pin',
              target: { provider: parsed.provider, model: parsed.model, reasoningEffort: 'high' },
            });
          }
          await store.loadBotRuntime(targetBotId);
        } catch (err) {
          store.showToast(tpl(t('toast.error'), { msg: err.message }), 'error');
        } finally {
          setSwitchingModel(false);
        }
      };

      const applyLivePref = (patch) => {
        setDraft(d => ({ ...d, ...patch }));
        store.setPreviewAppearance(patch);
      };

      const handleReset = async () => {
        if (!resetArmed) { setResetArmed(true); return; }
        setResetArmed(false);
        setResetting(true);
        try {
          await store.resetToOnboarding();
        } catch (err) {
          store.showToast(tpl(t('toast.error'), { msg: err?.message || String(err) }), 'error');
        } finally {
          setResetting(false);
        }
      };

      const { theme, fontStyle } = applyDotsAppearanceStyle(draft);
      const engines = snap.call.engines?.length ? snap.call.engines : DEFAULT_TTS_ENGINES;
      const routes = Array.isArray(snap.routing?.routes) ? snap.routing.routes : [];
      const routeId = (r) => `${r.provider}/${r.model}`;
      const currentIntegrations = draft.integrations ?? {};
      const integrationValue = (section, key, fallback = '') => {
        const v = currentIntegrations?.[section]?.[key];
        return v === undefined || v === null ? fallback : v;
      };
      const setIntegration = (section, key, value) => setDraft(d => ({
        ...d,
        integrations: {
          ...(d.integrations ?? {}),
          [section]: {
            ...((d.integrations ?? {})[section] ?? {}),
            [key]: value,
          },
        },
      }));
      const listIntegrationValue = (section, key) => {
        const v = currentIntegrations?.[section]?.[key];
        return Array.isArray(v) ? v.join(', ') : '';
      };
      const setIntegrationList = (section, key, raw) => setIntegration(
        section,
        key,
        String(raw ?? '').split(',').map(x => x.trim()).filter(Boolean),
      );
      const applySystemTimezone = () => {
        try {
          const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
          if (tz) setDraft(d => ({ ...d, defaultTimezone: tz }));
        } catch {}
      };

      return h('div', { className: 'dots-settings', 'data-dots-theme': theme, style: fontStyle },
        // 1. Appearance, Sidebar Toggle, Text Size, Brevity & 5 Ambient Themes
        h('section', { className: 'dots-card' },
          h('h3', { className: 'dots-card-title' }, h(SmallIcon, { kind: 'palette', size: 15 }), t('settings.appearanceSection')),
          h('div', { className: 'dots-toggle-row' },
            h('div', null,
              h('div', { style: { fontWeight: 500 } }, t('settings.dotsEnabled')),
              h('div', { className: 'dots-hint' }, t('settings.dotsEnabledHint'))),
            h(Switch, {
              checked: draft.dotsEnabled !== false,
              label: t('settings.dotsEnabled'),
              onChange: async (dotsEnabled) => {
                setDraft(d => ({ ...d, dotsEnabled }));
                store.setSettingsLocal({ dotsEnabled });
                try {
                  await store.saveSettings({ dotsEnabled });
                } catch (err) {
                  store.showToast(tpl(t('toast.error'), { msg: err?.message || String(err) }), 'error');
                }
              },
            })),
          h('div', { className: 'dots-field' },
            h('span', { className: 'dots-label' }, t('settings.fontSize')),
            h(Segmented, {
              value: String(draft.chatFontSize ?? draft.fontSizePreset ?? 'auto'),
              options: FONT_SIZE_PRESETS.map(p => ({ value: p, label: p === 'auto' ? t('settings.fontSizeAuto') : `${p}px` })),
              onChange: (val) => applyLivePref({ chatFontSize: val === 'auto' ? 'auto' : Number(val), fontSizePreset: val }),
            })),
          h('div', { className: 'dots-field' },
            h('span', { className: 'dots-label' }, t('settings.defaultBrevity')),
            h(Segmented, {
              value: draft.responseBrevity || draft.defaultBrevity || 'concise',
              options: [
                { value: 'concise', label: t('onboard.brevityConcise') },
                { value: 'balanced', label: t('onboard.brevityBalanced') },
                { value: 'detailed', label: t('onboard.brevityDetailed') },
              ],
              onChange: val => applyLivePref({ responseBrevity: val, defaultBrevity: val }),
            })),
          h('div', { className: 'dots-field' },
            h('span', { className: 'dots-label' }, t('settings.ambientTheme')),
            h(AmbientThemePicker, {
              value: draft.uiTheme || draft.ambientTheme || 'abyssal_whale',
              onChange: val => applyLivePref({ uiTheme: val, ambientTheme: val }),
              t,
            }))),

        // 2. Models (Chat + Voice Fast/Deep + Billing) — Primary & Minimal
        h('section', { className: 'dots-card' },
          h('h3', { className: 'dots-card-title' }, h(DotsGlyph, { size: 15 }), t('settings.modelsSection')),
          h('div', { className: 'dots-grid-2' },
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('settings.defaultChatModel')),
              h('select', {
                className: 'dots-select',
                value: currentChatModel,
                disabled: switchingModel,
                'aria-label': t('settings.defaultChatModel'),
                onChange: e => void applyChatModel(e.target.value),
              },
                h('option', { value: 'auto' }, t('config.autoRoute')),
                ...(currentChatModel !== 'auto' && !routes.some(r => routeId(r) === currentChatModel)
                  ? [h('option', { key: currentChatModel, value: currentChatModel }, currentChatModel)]
                  : []),
                ...routes.map(o => h('option', { key: routeId(o), value: routeId(o) }, `${o.label || o.model} · ${o.billing || 'AUTO'}`)))),
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('config.billingPolicy')),
              h('select', {
                className: 'dots-select',
                value: draft.billingPolicy || 'subscription_first',
                onChange: e => setDraft(d => ({ ...d, billingPolicy: e.target.value })),
              }, ...BILLING_POLICIES.map(bp => h('option', { key: bp, value: bp }, t(`billing.${bp}`)))))),
          h('div', { className: 'dots-grid-2' },
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('settings.defaultFastBrain')),
              h('input', {
                className: 'dots-input',
                list: 'dots-route-options-fast',
                value: draft.defaultFastBrain || '',
                placeholder: t('settings.autoModelsPlaceholder'),
                onChange: e => setDraft(d => ({ ...d, defaultFastBrain: e.target.value })),
              }),
              h('datalist', { id: 'dots-route-options-fast' },
                ...routes.map(o => h('option', { key: `fast_${routeId(o)}`, value: routeId(o) }, o.label || o.model)))),
            h('div', { className: 'dots-field' },
              h('span', { className: 'dots-label' }, t('settings.defaultDeepBrain')),
              h('input', {
                className: 'dots-input',
                list: 'dots-route-options-deep',
                value: draft.defaultDeepBrain || '',
                placeholder: t('settings.autoModelsPlaceholder'),
                onChange: e => setDraft(d => ({ ...d, defaultDeepBrain: e.target.value })),
              }),
              h('datalist', { id: 'dots-route-options-deep' },
                ...routes.map(o => h('option', { key: `deep_${routeId(o)}`, value: routeId(o) }, o.label || o.model))))),
          h('div', { className: 'dots-hint' }, t('settings.modelRoutesHint'))),

        // 2. Voice & TTS
        h('section', { className: 'dots-card' },
          h('h3', { className: 'dots-card-title' }, t('settings.voiceSection')),
          h('div', { className: 'dots-field' },
            h('span', { className: 'dots-label' }, t('settings.defaultTts')),
            h('select', {
              className: 'dots-select',
              value: draft.defaultTtsEngineId || 'browser-webspeech',
              onChange: e => setDraft(d => ({ ...d, defaultTtsEngineId: e.target.value })),
            }, ...engines.map((eng) => {
              const ready = eng.configured !== false || eng.location === 'browser';
              const tag = ready ? (eng.location === 'local' ? '✓ Local' : (eng.location === 'browser' ? 'OS' : '✓ Cloud')) : t('panel.ttsNotReady');
              return h('option', { key: eng.id, value: eng.id }, `${eng.label || eng.name || eng.id} · ${tag}`);
            }))),
          h('div', { className: 'dots-toggle-row' },
            h('span', null, t('settings.autoDeepDefault')),
            h(Switch, {
              checked: draft.autoDeepDefault !== false,
              label: t('settings.autoDeepDefault'),
              onChange: autoDeepDefault => setDraft(d => ({ ...d, autoDeepDefault })),
            }))),

        // 3. Quiet Hours & CashGuard (Compact)
        h('section', { className: 'dots-card' },
          h('h3', { className: 'dots-card-title' }, t('settings.quietAndLimitsSection')),
          h('div', { className: 'dots-toggle-row' },
            h('span', null, t('config.quietHours')),
            h(Switch, {
              checked: draft.quietHoursEnabled !== false,
              label: t('config.quietHours'),
              onChange: quietHoursEnabled => setDraft(d => ({ ...d, quietHoursEnabled })),
            })),
          draft.quietHoursEnabled !== false
            ? h('div', { className: 'dots-grid-3' },
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('config.quietStart')),
                  h('input', { type: 'time', className: 'dots-input', value: draft.quietHoursStart || '23:00', onChange: e => setDraft(d => ({ ...d, quietHoursStart: e.target.value })) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('config.quietEnd')),
                  h('input', { type: 'time', className: 'dots-input', value: draft.quietHoursEnd || '08:00', onChange: e => setDraft(d => ({ ...d, quietHoursEnd: e.target.value })) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.timezone')),
                  h('input', { type: 'text', className: 'dots-input', value: draft.defaultTimezone || 'UTC', placeholder: 'UTC', onChange: e => setDraft(d => ({ ...d, defaultTimezone: e.target.value })) }),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 } },
                    h('span', { className: 'dots-hint' }, t('settings.timezoneHint')),
                    h('button', { type: 'button', className: 'dots-btn dots-btn-sm dots-btn-ghost', onClick: applySystemTimezone }, t('settings.useSystemTimezone')))))
            : null,
          h('details', { className: 'dots-details' },
            h('summary', null, t('settings.billingSection')),
            h('div', { className: 'dots-details-body' },
              h('div', { className: 'dots-grid-2' },
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.softCapUsd')),
                  h('input', { type: 'number', min: 0, step: 0.25, className: 'dots-input', value: draft.globalSoftCapDailyUsd ?? 1.0, onChange: e => setDraft(d => ({ ...d, globalSoftCapDailyUsd: Number(e.target.value) || 0 })) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.hardCapUsd')),
                  h('input', { type: 'number', min: 0, step: 0.5, className: 'dots-input', value: draft.globalMaxUsdPerDay ?? 5.0, onChange: e => setDraft(d => ({ ...d, globalMaxUsdPerDay: Number(e.target.value) || 0 })) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.monthlyCapUsd')),
                  h('input', { type: 'number', min: 0, step: 5, className: 'dots-input', value: draft.globalMaxUsdPerMonth ?? 150.0, onChange: e => setDraft(d => ({ ...d, globalMaxUsdPerMonth: Number(e.target.value) || 0 })) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.perTurnConfirmUsd')),
                  h('input', { type: 'number', min: 0, step: 0.1, className: 'dots-input', value: draft.perTurnConfirmUsd ?? 0.5, onChange: e => setDraft(d => ({ ...d, perTurnConfirmUsd: Number(e.target.value) || 0 })) }))),
              h('div', { className: 'dots-toggle-row' },
                h('span', null, t('settings.allowUrgent')),
                h(Switch, {
                  checked: Boolean(draft.allowUrgentBreakthrough),
                  label: t('settings.allowUrgent'),
                  onChange: allowUrgentBreakthrough => setDraft(d => ({ ...d, allowUrgentBreakthrough })),
                }))))),

        // Integrations & Instance (all user-specific wiring is configured here, never in source)
        h('section', { className: 'dots-card' },
          h('h3', { className: 'dots-card-title' }, h(SmallIcon, { kind: 'key', size: 15 }), t('settings.integrationsSection')),
          h('div', { className: 'dots-hint' }, t('settings.integrationsHint')),

          h('details', { className: 'dots-details' },
            h('summary', null, t('settings.integrationIdentity')),
            h('div', { className: 'dots-details-body' },
              h('div', { className: 'dots-grid-2' },
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.instanceName')),
                  h('input', { className: 'dots-input', value: integrationValue('identity', 'instanceName'), onChange: e => setIntegration('identity', 'instanceName', e.target.value) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.nodeId')),
                  h('input', { className: 'dots-input', value: integrationValue('identity', 'nodeId'), placeholder: t('settings.nodeIdPlaceholder'), onChange: e => setIntegration('identity', 'nodeId', e.target.value) }))),
              h('div', { className: 'dots-grid-2' },
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.cloudBridgeUrl')),
                  h('input', { className: 'dots-input', value: integrationValue('identity', 'cloudBridgeUrl'), placeholder: 'http://127.0.0.1:3849', onChange: e => setIntegration('identity', 'cloudBridgeUrl', e.target.value) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.cloudEndpoint')),
                  h('input', { className: 'dots-input', value: integrationValue('identity', 'cloudEndpoint'), placeholder: t('settings.optionalPlaceholder'), onChange: e => setIntegration('identity', 'cloudEndpoint', e.target.value) }))),
              h('div', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, t('settings.workspaceRoots')),
                h('input', { className: 'dots-input', value: listIntegrationValue('identity', 'workspaceRoots'), placeholder: t('settings.commaListPlaceholder'), onChange: e => setIntegrationList('identity', 'workspaceRoots', e.target.value) })),
              h('div', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, t('settings.shellAllowlist')),
                h('input', { className: 'dots-input', value: listIntegrationValue('identity', 'shellAllowlist'), placeholder: 'git, ls, node, npm', onChange: e => setIntegrationList('identity', 'shellAllowlist', e.target.value) })),
              h('div', { className: 'dots-hint' }, t('settings.dataDirHostOnly')))),

          h('details', { className: 'dots-details' },
            h('summary', null, t('settings.integrationBrowser')),
            h('div', { className: 'dots-details-body' },
              h('div', { className: 'dots-grid-2' },
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.cdpUrl')),
                  h('input', { className: 'dots-input', value: integrationValue('browser', 'cdpUrl'), placeholder: t('settings.cdpUrlPlaceholder'), onChange: e => setIntegration('browser', 'cdpUrl', e.target.value) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.agentChromeBin')),
                  h('input', { className: 'dots-input', value: integrationValue('browser', 'agentChromeBin'), placeholder: t('settings.agentChromePlaceholder'), onChange: e => setIntegration('browser', 'agentChromeBin', e.target.value) }))))),

          h('details', { className: 'dots-details' },
            h('summary', null, t('settings.integrationLms')),
            h('div', { className: 'dots-details-body' },
              h('div', { className: 'dots-toggle-row' },
                h('span', null, t('settings.lmsEnabled')),
                h(Switch, { checked: Boolean(integrationValue('lms', 'enabled', false)), label: t('settings.lmsEnabled'), onChange: v => setIntegration('lms', 'enabled', Boolean(v)) })),
              h('div', { className: 'dots-grid-2' },
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.lmsDomain')),
                  h('input', { className: 'dots-input', value: integrationValue('lms', 'domain'), placeholder: 'lms.example.edu', onChange: e => setIntegration('lms', 'domain', e.target.value) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.lmsLabel')),
                  h('input', { className: 'dots-input', value: integrationValue('lms', 'label'), placeholder: 'University LMS', onChange: e => setIntegration('lms', 'label', e.target.value) }))),
              h('div', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, t('settings.lmsLoginUrl')),
                h('input', { className: 'dots-input', value: integrationValue('lms', 'loginUrl'), placeholder: 'https://lms.example.edu/login', onChange: e => setIntegration('lms', 'loginUrl', e.target.value) })),
              h('div', { className: 'dots-grid-2' },
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.lmsScriptPath')),
                  h('input', { className: 'dots-input', value: integrationValue('lms', 'scriptPath'), placeholder: '/path/to/lms-helper.py', onChange: e => setIntegration('lms', 'scriptPath', e.target.value) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.lmsPythonBin')),
                  h('input', { className: 'dots-input', value: integrationValue('lms', 'pythonBin', 'python3'), placeholder: 'python3', onChange: e => setIntegration('lms', 'pythonBin', e.target.value) }))),
              h('div', { className: 'dots-grid-2' },
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.lmsStorageStatePath')),
                  h('input', { className: 'dots-input', value: integrationValue('lms', 'storageStatePath'), placeholder: t('settings.optionalPlaceholder'), onChange: e => setIntegration('lms', 'storageStatePath', e.target.value) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.lmsCdpUrl')),
                  h('input', { className: 'dots-input', value: integrationValue('lms', 'cdpUrl'), placeholder: t('settings.lmsCdpUrlPlaceholder'), onChange: e => setIntegration('lms', 'cdpUrl', e.target.value) }))),
              h('div', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, t('settings.lmsSsoHosts')),
                h('input', { className: 'dots-input', value: listIntegrationValue('lms', 'ssoAllowedHosts'), placeholder: 'sso.example.edu', onChange: e => setIntegrationList('lms', 'ssoAllowedHosts', e.target.value) })))),

          h('details', { className: 'dots-details' },
            h('summary', null, t('settings.integrationMcp')),
            h('div', { className: 'dots-details-body' },
              h('div', { className: 'dots-grid-2' },
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.mcpScopeServiceName')),
                  h('input', { className: 'dots-input', value: integrationValue('mcp', 'scopeServiceName', 'localMcpScope'), placeholder: 'localMcpScope', onChange: e => setIntegration('mcp', 'scopeServiceName', e.target.value) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.mcpRouterConfigPath')),
                  h('input', { className: 'dots-input', value: integrationValue('mcp', 'routerConfigPath'), placeholder: t('settings.optionalPlaceholder'), onChange: e => setIntegration('mcp', 'routerConfigPath', e.target.value) }))),
              h('div', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, t('settings.mcpDefaultServers')),
                h('input', { className: 'dots-input', value: listIntegrationValue('mcp', 'defaultServers'), placeholder: t('settings.commaListPlaceholder'), onChange: e => setIntegrationList('mcp', 'defaultServers', e.target.value) })),
              h('div', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, t('settings.mcpExcludedServers')),
                h('input', { className: 'dots-input', value: listIntegrationValue('mcp', 'excludedServers'), placeholder: t('settings.commaListPlaceholder'), onChange: e => setIntegrationList('mcp', 'excludedServers', e.target.value) })))),

          h('details', { className: 'dots-details' },
            h('summary', null, t('settings.integrationModels')),
            h('div', { className: 'dots-details-body' },
              h('div', { className: 'dots-grid-2' },
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.ollamaBaseUrl')),
                  h('input', { className: 'dots-input', value: integrationValue('models', 'ollamaBaseUrl', 'http://127.0.0.1:11434'), placeholder: 'http://127.0.0.1:11434', onChange: e => setIntegration('models', 'ollamaBaseUrl', e.target.value) })),
                h('div', { className: 'dots-field' },
                  h('span', { className: 'dots-label' }, t('settings.sessionsCliPath')),
                  h('input', { className: 'dots-input', value: integrationValue('sessions', 'cliPath'), placeholder: 'agent-sessions', onChange: e => setIntegration('sessions', 'cliPath', e.target.value) }))),
              h('div', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, t('settings.ttsPythonPath')),
                h('input', { className: 'dots-input', value: integrationValue('tts', 'pythonPath'), placeholder: 'python3', onChange: e => setIntegration('tts', 'pythonPath', e.target.value) })),
              h('div', { className: 'dots-field' },
                h('span', { className: 'dots-label' }, t('settings.modelCatalog')),
                h('textarea', {
                  className: 'dots-input',
                  rows: 4,
                  style: { fontFamily: 'var(--dots-code-font)', fontSize: 11 },
                  value: catalogText,
                  placeholder: '[]',
                  onChange: e => {
                    const text = e.target.value;
                    setCatalogText(text);
                    if (!text.trim()) { setCatalogError(''); setIntegration('models', 'catalog', []); return; }
                    try {
                      const parsed = JSON.parse(text);
                      if (!Array.isArray(parsed)) throw new Error('JSON array required');
                      setCatalogError('');
                      setIntegration('models', 'catalog', parsed);
                    } catch (err) {
                      setCatalogError(String(err?.message || err));
                    }
                  },
                }),
                catalogError ? h('div', { className: 'dots-hint', style: { color: 'var(--dsw-alias-state-error-primary)' } }, catalogError) : null,
                h('div', { className: 'dots-hint' }, t('settings.modelCatalogHint')))))),


        // Reset Dots & Start Onboarding From Zero (2-click inline confirm)
        h('section', { className: 'dots-card' },
          h('div', { className: 'dots-card-head' },
            h('h3', { className: 'dots-card-title' }, h(SmallIcon, { kind: 'refresh', size: 14 }), t('settings.dangerZone')),
            h('button', {
              type: 'button',
              className: `dots-btn dots-btn-sm ${resetArmed ? 'dots-btn-danger-solid' : 'dots-btn-danger'}`,
              disabled: resetting,
              onBlur: () => setResetArmed(false),
              onClick: () => void handleReset(),
            }, resetArmed ? t('settings.resetOnboardingConfirm') : t('settings.resetOnboarding')))),

        h('div', { className: 'dots-settings-foot' },
          h('span', { className: 'dots-hint' }, isDirty ? t('settings.unsaved') : ''),
          h('div', { className: 'dots-actions' },
            isDirty ? h('button', { type: 'button', className: 'dots-btn dots-btn-ghost', disabled: saving, onClick: () => { setDraft(structuredClone(snap.settings)); store.setPreviewAppearance(null); } }, t('actions.discard')) : null,
            h('button', { type: 'button', className: 'dots-btn dots-btn-primary', disabled: saving || !isDirty, onClick: save }, t('actions.save')))),
      );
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
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        inject: () => ({ store }),
      }, DotsStudioPage));

      // 3. Persistent Live Voice Call Overlay & Toast (`shell.overlay`)
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'proactive-bots-call-overlay',
        order: 60,
        locale: NS,
        inject: () => ({ store }),
      }, VoiceCallOverlay));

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
      RightCallDetailPane,
      DotsStudioPage,
      VoiceCallOverlay,
      DotsSettingsPage,
      LOCALES: { en, ru },
      API,
      apply(ctx) { mountDots(ctx, followEvents); },
      mountDots,
    };
