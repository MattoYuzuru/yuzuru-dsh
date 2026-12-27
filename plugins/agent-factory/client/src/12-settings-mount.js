    // -------------------------------------------------------------------------
    // 5. Native Plugin Settings Page (`plugins.bundle.config`)
    // -------------------------------------------------------------------------

    function FactorySettingsPage({ store, t, view }) {
      const snap = useStore(store);
      const [draft, setDraft] = useState(() => (snap.settings ? structuredClone(snap.settings) : null));
      const [saving, setSaving] = useState(false);
      const [benchQuery, setBenchQuery] = useState('');
      const [mcpServersText, setMcpServersText] = useState(() => (Array.isArray(snap.settings?.researchMcpServers) ? snap.settings.researchMcpServers.join(', ') : ''));
      const lastSyncedJsonRef = useRef(snap.settings ? JSON.stringify(snap.settings) : null);

      useEffect(() => {
        if (!snap.settings) return;
        const incomingJson = JSON.stringify(snap.settings);
        if (!draft) {
          setDraft(structuredClone(snap.settings));
          lastSyncedJsonRef.current = incomingJson;
          return;
        }
        // Keep draft synced with remote settings:updated when user has no unsaved local edits!
        if (JSON.stringify(draft) === lastSyncedJsonRef.current && incomingJson !== lastSyncedJsonRef.current) {
          setDraft(structuredClone(snap.settings));
          lastSyncedJsonRef.current = incomingJson;
        }
      }, [snap.settings, draft]);

      useEffect(() => {
        void store.loadState();
      }, []);

      useEffect(() => {
        if (!snap.settings) return;
        setMcpServersText((Array.isArray(snap.settings.researchMcpServers) ? snap.settings.researchMcpServers : []).join(', '));
      }, [JSON.stringify(snap.settings?.researchMcpServers ?? [])]);

      if (view === 'summary') return h('span', null, t('settings.sub'));
      if (!draft) return null;

      const isDirty = snap.settings ? JSON.stringify(draft) !== JSON.stringify(snap.settings) : false;
      const customRolesCount = Object.keys(draft.roleRoutes ?? {}).length;
      const presetEfforts = PRESET_EFFORT_MAP[draft.defaultQualityPreset] ?? PRESET_EFFORT_MAP.balanced;
      const quotaConnected = Boolean(snap.catalog?.quotaConnected);
      const quotaProviders = snap.catalog?.quotaProviders ?? [];
      const catalogModels = [...(snap.catalog?.models ?? [])].sort((a, b) => (b.benchmarks?.overall ?? 0) - (a.benchmarks?.overall ?? 0));

      const save = async () => {
        setSaving(true);
        try {
          const saved = await store.saveSettings(draft);
          if (saved) {
            setDraft(structuredClone(saved));
            lastSyncedJsonRef.current = JSON.stringify(saved);
          }
          store.showToast(t('settings.saved'), 'success');
        } catch (err) {
          store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error');
        } finally {
          setSaving(false);
        }
      };

      const discard = () => {
        if (snap.settings) {
          setDraft(structuredClone(snap.settings));
          setMcpServersText((Array.isArray(snap.settings.researchMcpServers) ? snap.settings.researchMcpServers : []).join(', '));
        }
      };

      const tokenCapMillions = draft.defaultMaxTokens > 0
        ? Math.round((draft.defaultMaxTokens / 1_000_000) * 10) / 10
        : 0;
      const runTimeoutHours = Number.isFinite(draft.defaultRunTimeoutMs)
        ? Math.round((draft.defaultRunTimeoutMs / 3_600_000) * 10) / 10
        : 48;
      const plannerTimeoutMinutes = Number.isFinite(draft.defaultPlannerTimeoutMs) && draft.defaultPlannerTimeoutMs > 0
        ? Math.max(1, Math.round(draft.defaultPlannerTimeoutMs / 60_000))
        : 15;

      return h('div', { className: 'af-settings' },
        // Card 1: Defaults & Spending Limits
        h('section', { className: 'af-scard' },
          h('div', { className: 'af-scard-head' },
            h('div', { className: 'af-scard-head-main' },
              h('h3', { className: 'af-scard-title' }, h(FactoryGlyph, { size: 16 }), t('settings.title')),
              h('p', { className: 'af-scard-sub' }, t('settings.sub')))),
          h('div', { className: 'af-scard-body' },
            h('div', { className: 'af-field' },
              h('span', { className: 'af-label' }, t('settings.ambitionLabel')),
              h(Segmented, {
                value: draft.defaultAmbitionMode || 'auto',
                options: [
                  { value: 'auto', label: t('ambition.auto') },
                  { value: 'standard', label: t('ambition.standard') },
                  { value: 'masterpiece', label: t('ambition.masterpiece') },
                ],
                onChange: defaultAmbitionMode => setDraft(d => ({ ...d, defaultAmbitionMode })),
              }),
              h('span', { className: 'af-field-hint' }, t(`ambition.${draft.defaultAmbitionMode || 'auto'}Desc`))),

            h('div', { className: 'af-field' },
              h('span', { className: 'af-label' }, t('popover.preset')),
              h(Segmented, {
                value: draft.defaultQualityPreset,
                options: [
                  { value: 'fast', label: t('preset.fast') },
                  { value: 'balanced', label: t('preset.balanced') },
                  { value: 'max', label: t('preset.max') },
                ],
                onChange: defaultQualityPreset => setDraft(d => ({ ...d, defaultQualityPreset })),
              }),
              h('span', { className: 'af-field-hint' }, t(`preset.${draft.defaultQualityPreset}Hint`))),

            h('div', { className: 'af-field' },
              h('span', { className: 'af-label' }, t('limit.modeLabel')),
              h(Segmented, {
                value: draft.defaultLimitMode || 'none',
                options: [
                  { value: 'none', label: t('limit.none') },
                  { value: 'quota', label: t('limit.quota') },
                  { value: 'api-usd', label: t('limit.apiUsd') },
                ],
                onChange: defaultLimitMode => setDraft(d => ({ ...d, defaultLimitMode })),
              }),
              draft.defaultLimitMode === 'api-usd'
                ? h('span', { className: 'af-field-hint' }, t('limit.apiNote'))
                : null),

            h('div', { className: 'af-grid-2' },
              h('div', { className: 'af-field' },
                h('span', { className: 'af-label' }, t('popover.approval')),
                h(Segmented, {
                  value: draft.defaultApprovalMode,
                  options: [
                    { value: 'review', label: t('popover.review') },
                    { value: 'auto', label: t('popover.auto') },
                  ],
                  onChange: defaultApprovalMode => setDraft(d => ({ ...d, defaultApprovalMode })),
                })),
              h('div', { className: 'af-field' },
                h('span', { className: 'af-label' }, t('settings.deliveryMode')),
                h(Segmented, {
                  value: draft.worktreeDeliveryMode,
                  options: [
                    { value: 'working-tree', label: t('settings.deliveryWorking') },
                    { value: 'branch', label: t('settings.deliveryBranch') },
                  ],
                  onChange: worktreeDeliveryMode => setDraft(d => ({ ...d, worktreeDeliveryMode })),
                }))),

            h('div', { className: 'af-sgrid' },
              h('div', { className: 'af-field' },
                h('label', { className: 'af-label' }, t('settings.runTimeoutLabel')),
                h('input', {
                  type: 'number', min: 0, max: 168, step: 1, className: 'af-input',
                  value: runTimeoutHours,
                  onChange: e => {
                    const hrs = Math.max(0, Math.min(168, Number(e.target.value) || 0));
                    setDraft(d => ({ ...d, defaultRunTimeoutMs: Math.round(hrs * 3_600_000) }));
                  },
                }),
                h('span', { className: 'af-field-hint' }, t('settings.runTimeoutHint'))),
              h('div', { className: 'af-field' },
                h('label', { className: 'af-label' }, t('settings.plannerTimeoutLabel')),
                h('input', {
                  type: 'number', min: 1, max: 60, step: 1, className: 'af-input',
                  value: plannerTimeoutMinutes,
                  onChange: e => {
                    const mins = Math.max(1, Math.min(60, Number(e.target.value) || 15));
                    setDraft(d => ({ ...d, defaultPlannerTimeoutMs: Math.round(mins * 60_000) }));
                  },
                }),
                h('span', { className: 'af-field-hint' }, t('settings.plannerTimeoutHint'))),
              h('div', { className: 'af-field' },
                h('label', { className: 'af-label' }, t('settings.budgetLabel')),
                h('input', {
                  type: 'number', min: 0, max: 2000, step: 1, className: 'af-input',
                  value: draft.defaultBudgetUsd,
                  onChange: e => setDraft(d => ({ ...d, defaultBudgetUsd: Math.max(0, Number(e.target.value) || 0) })),
                }),
                h('span', { className: 'af-field-hint' }, t('settings.budgetHint'))),
              h('div', { className: 'af-field' },
                h('label', { className: 'af-label' }, t('settings.tokensLabel')),
                h('input', {
                  type: 'number', min: 0, max: 200, step: 1, className: 'af-input',
                  value: tokenCapMillions,
                  onChange: e => {
                    const m = Math.max(0, Number(e.target.value) || 0);
                    setDraft(d => ({ ...d, defaultMaxTokens: Math.round(m * 1_000_000) }));
                  },
                }),
                h('span', { className: 'af-field-hint' }, t('settings.tokensHint'))),
              h('div', { className: 'af-field' },
                h('label', { className: 'af-label' }, t('settings.roundsLabel')),
                h('input', {
                  type: 'number', min: 1, max: 20, step: 1, className: 'af-input',
                  value: draft.defaultMaxRounds,
                  onChange: e => setDraft(d => ({ ...d, defaultMaxRounds: Math.max(1, Math.min(20, Number(e.target.value) || 6)) })),
                }),
                h('span', { className: 'af-field-hint' }, t('settings.roundsHint'))),
              h('div', { className: 'af-field' },
                h('label', { className: 'af-label' }, t('settings.parallelLabel')),
                h('input', {
                  type: 'number', min: 1, max: 16, step: 1, className: 'af-input',
                  value: draft.maxParallelNodes,
                  onChange: e => setDraft(d => ({ ...d, maxParallelNodes: Math.max(1, Math.min(16, Number(e.target.value) || 6)) })),
                }),
                h('span', { className: 'af-field-hint' }, t('settings.parallelHint')))),

            h('div', { className: 'af-field' },
              h('label', { className: 'af-label' }, t('settings.researchMcpServers')),
              h('input', {
                type: 'text',
                className: 'af-input',
                placeholder: 'github, context7',
                value: mcpServersText,
                onChange: e => {
                  const raw = String(e.target.value ?? '');
                  setMcpServersText(raw);
                  const list = raw.split(',').map(x => x.trim()).filter(Boolean);
                  setDraft(d => ({ ...d, researchMcpServers: list }));
                },
              }),
              Array.isArray(snap.configuredMcpServers) && snap.configuredMcpServers.some(s => s?.enabled !== false)
                ? h('div', { className: 'af-cap-strip', style: { marginTop: 4 } },
                    ...snap.configuredMcpServers
                      .filter(s => s && s.id && s.enabled !== false)
                      .map((srv) => {
                        const cur = Array.isArray(draft.researchMcpServers) ? draft.researchMcpServers : [];
                        const active = cur.some(x => String(x).toLowerCase() === srv.id.toLowerCase());
                        return h('button', {
                          key: srv.id,
                          type: 'button',
                          className: 'af-a2ui-chip',
                          'data-selected': active ? 'true' : 'false',
                          'aria-pressed': active,
                          title: srv.description || srv.name || srv.id,
                          onClick: () => {
                            const nextList = active
                              ? cur.filter(x => String(x).toLowerCase() !== srv.id.toLowerCase())
                              : [...cur, srv.id];
                            setDraft(d => ({ ...d, researchMcpServers: nextList }));
                            setMcpServersText(nextList.join(', '));
                          },
                        }, `${active ? '✓ ' : '+ '}${srv.id}`);
                      }))
                : null,
              h('span', { className: 'af-field-hint' }, t('settings.researchMcpServersHint'))),

            h('div', { className: 'af-divider' }),

            h('div', { className: 'af-toggle-row' },
              h('div', { className: 'af-toggle-main' },
                h('span', { className: 'af-toggle-title' }, t('settings.autoOpen')),
                h('span', { className: 'af-toggle-hint' }, t('settings.autoOpenHint'))),
              h(Switch, {
                checked: draft.autoOpenRightbar,
                label: t('settings.autoOpen'),
                onChange: autoOpenRightbar => setDraft(d => ({ ...d, autoOpenRightbar })),
              })),
            h('div', { className: 'af-toggle-row' },
              h('div', { className: 'af-toggle-main' },
                h('span', { className: 'af-toggle-title' }, t('popover.worktrees')),
                h('span', { className: 'af-toggle-hint' }, t('popover.worktreesHint'))),
              h(Switch, {
                checked: draft.useWorktreesForParallelCode !== false,
                label: t('popover.worktrees'),
                onChange: useWorktreesForParallelCode => setDraft(d => ({ ...d, useWorktreesForParallelCode })),
              })),
            h('div', { className: 'af-toggle-row' },
              h('div', { className: 'af-toggle-main' },
                h('span', { className: 'af-toggle-title' }, t('settings.cleanup')),
                h('span', { className: 'af-toggle-hint' }, t('settings.cleanupHint'))),
              h(Switch, {
                checked: draft.cleanupWorktreesOnFinish,
                label: t('settings.cleanup'),
                onChange: cleanupWorktreesOnFinish => setDraft(d => ({ ...d, cleanupWorktreesOnFinish })),
              })))),

        // Card 1B: V3 Autonomous Intelligence, Narrator, Flow Observer & Failover
        h('section', { className: 'af-scard' },
          h('div', { className: 'af-scard-head' },
            h('div', { className: 'af-scard-head-main' },
              h('h3', { className: 'af-scard-title' }, h(SmallIcon, { kind: 'sparkles', size: 15 }), t('settings.v3Title')),
              h('p', { className: 'af-scard-sub' }, t('settings.v3Sub')))),
          h('div', { className: 'af-scard-body' },
            h('div', { className: 'af-toggle-row' },
              h('div', { className: 'af-toggle-main' },
                h('span', { className: 'af-toggle-title' }, t('settings.enableNarrator')),
                h('span', { className: 'af-toggle-hint' }, t('settings.enableNarratorHint'))),
              h(Switch, {
                checked: draft.enableNarrator !== false,
                label: t('settings.enableNarrator'),
                onChange: enableNarrator => setDraft(d => ({ ...d, enableNarrator })),
              })),
            draft.enableNarrator !== false
              ? h('div', { className: 'af-field' },
                  h('label', { className: 'af-label' }, t('settings.narratorRouteLabel')),
                  h(RouteSelector, {
                    catalog: snap.catalog,
                    value: draft.narratorRoute ?? null,
                    role: null,
                    showPreview: false,
                    preset: draft.defaultQualityPreset,
                    quotaAware: draft.quotaAwareAutoRouting !== false,
                    quotaGuardPercent: draft.quotaGuardPercent ?? 15,
                    providerQuotaLimits: draft.providerQuotaLimits,
                    compact: true,
                    onChange: (next) => {
                      const isEmpty = !next.provider && !next.model;
                      setDraft(d => ({ ...d, narratorRoute: isEmpty ? null : next }));
                    },
                    t,
                  }),
                  h('span', { className: 'af-field-hint' }, t('settings.narratorRouteHint')))
              : null,
            h('div', { className: 'af-divider' }),
            h('div', { className: 'af-toggle-row' },
              h('div', { className: 'af-toggle-main' },
                h('span', { className: 'af-toggle-title' }, t('settings.enableFlowObserver')),
                h('span', { className: 'af-toggle-hint' }, t('settings.enableFlowObserverHint'))),
              h(Switch, {
                checked: draft.enableFlowObserver !== false,
                label: t('settings.enableFlowObserver'),
                onChange: enableFlowObserver => setDraft(d => ({ ...d, enableFlowObserver })),
              })),
            h('div', { className: 'af-toggle-row' },
              h('div', { className: 'af-toggle-main' },
                h('span', { className: 'af-toggle-title' }, t('settings.enableAutoRename')),
                h('span', { className: 'af-toggle-hint' }, t('settings.enableAutoRenameHint'))),
              h(Switch, {
                checked: draft.enableAutoSessionRename !== false,
                label: t('settings.enableAutoRename'),
                onChange: enableAutoSessionRename => setDraft(d => ({ ...d, enableAutoSessionRename })),
              })),
            h('div', { className: 'af-toggle-row' },
              h('div', { className: 'af-toggle-main' },
                h('span', { className: 'af-toggle-title' }, t('settings.enableHotFailover')),
                h('span', { className: 'af-toggle-hint' }, t('settings.enableHotFailoverHint'))),
              h(Switch, {
                checked: draft.enableHotFailover !== false,
                label: t('settings.enableHotFailover'),
                onChange: enableHotFailover => setDraft(d => ({ ...d, enableHotFailover })),
              })),
            h('div', { className: 'af-field' },
              h('span', { className: 'af-label' }, t('settings.autoFailoverPolicy')),
              h(Segmented, {
                value: draft.autoFailoverPolicy || 'equivalent-only',
                options: [
                  { value: 'equivalent-only', label: t('settings.failoverEquivalentOnly') },
                  { value: 'allow-downgrade', label: t('settings.failoverAllowDowngrade') },
                  { value: 'off', label: t('settings.failoverOff') },
                ],
                onChange: autoFailoverPolicy => setDraft(d => ({ ...d, autoFailoverPolicy })),
              }),
              h('span', { className: 'af-field-hint' }, t('settings.autoFailoverPolicyDesc'))))),

        // Card 2: Benchmark-First & Quota-Aware Auto Routing + Per-Provider Quota Limits
        h('section', { className: 'af-scard' },
          h('div', { className: 'af-scard-head' },
            h('div', { className: 'af-scard-head-main' },
              h('h3', { className: 'af-scard-title' }, t('settings.autoTitle')),
              h('p', { className: 'af-scard-sub' }, t('settings.autoSub'))),
            h('span', { className: `af-badge ${quotaConnected ? 'af-tone-success' : 'af-tone-neutral'}` },
              h('span', { className: `af-qdot ${quotaConnected ? 'af-qdot-ok' : ''}` }),
              quotaConnected ? t('settings.quotaConnected') : t('settings.quotaDisconnected'))),
          h('div', { className: 'af-scard-body' },
            h('div', { className: 'af-subpanel' },
              h('div', { className: 'af-explain-item' },
                h('strong', null, t('settings.autoHowModelTitle')),
                h('span', null, t('settings.autoHowModelBody'))),
              h('div', { className: 'af-explain-item' },
                h('strong', null, t('settings.autoHowEffortTitle')),
                h('span', null, t('settings.autoHowEffortBody'))),
              h('div', { className: 'af-explain-item' },
                h('strong', null, t('settings.autoHowPriorityTitle')),
                h('span', null, t('settings.autoHowPriorityBody')))),

            h('div', { className: 'af-toggle-row' },
              h('div', { className: 'af-toggle-main' },
                h('span', { className: 'af-toggle-title' }, t('settings.quotaToggle')),
                h('span', { className: 'af-toggle-hint' }, t('settings.quotaToggleHint'))),
              h(Switch, {
                checked: draft.quotaAwareAutoRouting !== false,
                label: t('settings.quotaToggle'),
                onChange: quotaAwareAutoRouting => setDraft(d => ({ ...d, quotaAwareAutoRouting })),
              })),

            draft.quotaAwareAutoRouting !== false
              ? h('div', { className: 'af-row-between' },
                  h('div', { className: 'af-toggle-main' },
                    h('span', { className: 'af-label' }, t('settings.quotaGuardLabel')),
                    h('span', { className: 'af-field-hint' }, t('settings.quotaGuardHint'))),
                  h('input', {
                    type: 'number', min: 0, max: 80, step: 5, className: 'af-input',
                    style: { width: 84, textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
                    value: draft.quotaGuardPercent ?? 15,
                    onChange: e => setDraft(d => ({ ...d, quotaGuardPercent: Math.max(0, Math.min(80, Number(e.target.value) || 0)) })),
                  }))
              : null,

            h('div', { className: 'af-divider' }),
            h(CollapsibleSection, {
              title: t('settings.providerQuotasToggle'),
              badge: quotaProviders.length,
              defaultOpen: Object.keys(draft.providerQuotaLimits ?? {}).length > 0,
            },
            h('span', { className: 'af-field-hint' }, t('settings.quotaLimitsSub')),
            h(ProviderQuotaLimitsEditor, {
              providers: quotaProviders,
              limits: draft.providerQuotaLimits ?? {},
              onChange: providerQuotaLimits => setDraft(d => ({ ...d, providerQuotaLimits })),
              t,
            })))),

        // Card 3: Collapsible & Searchable Live Model Benchmarks Overview
        catalogModels.length > 0
          ? h('section', { className: 'af-scard' },
              h(CollapsibleSection, {
                title: tpl(t('settings.benchmarksToggle'), { n: catalogModels.length }),
                defaultOpen: false,
              },
              h('input', {
                type: 'search',
                className: 'af-input',
                placeholder: t('settings.benchmarksSearch'),
                'aria-label': t('settings.benchmarksSearch'),
                value: benchQuery,
                onChange: e => setBenchQuery(e.target.value),
              }),
              h('div', { className: 'af-table-wrap' },
                h('table', { className: 'af-table' },
                  h('thead', null,
                    h('tr', null,
                      h('th', null, t('dash.colModel')),
                      h('th', null, t('bench.coding')),
                      h('th', null, t('bench.research')),
                      h('th', null, t('bench.reasoning')),
                      h('th', null, t('bench.review')),
                      h('th', null, t('bench.writing')),
                      h('th', null, t('bench.speed')))),
                  h('tbody', null,
                    ...catalogModels
                      .filter(m => !benchQuery.trim() || `${m.name || ''} ${m.id || ''} ${m.provider || ''}`.toLowerCase().includes(benchQuery.trim().toLowerCase()))
                      .slice(0, 24)
                      .map((m) => {
                        const b = m.benchmarks ?? {};
                        const tierStr = safeTierLabel(b.tier, t);
                        return h('tr', { key: `${m.provider}:${m.id}` },
                          h('td', null,
                            h('div', { style: { fontWeight: 500 } }, m.name || m.id),
                            h('div', { className: 'af-field-hint' },
                              `${m.providerName || m.provider}${tierStr ? ` · ${tierStr}` : ''}${m.quota?.status === 'ok' && typeof m.quota.remainingPercent === 'number' ? ` · ${Math.round(m.quota.remainingPercent)}%` : ''}`)),
                          h('td', null, b.coding ?? '—'),
                          h('td', null, b.research ?? '—'),
                          h('td', null, b.reasoning ?? '—'),
                          h('td', null, b.review ?? '—'),
                          h('td', null, b.writing ?? '—'),
                          h('td', null, b.speed ?? '—'));
                      }))))))
          : null,

        // Card 4: Per-Role Model Routing Matrix (Core (3) + Collapsible Specialist (9))
        h('section', { className: 'af-scard' },
          h('div', { className: 'af-scard-head' },
            h('div', { className: 'af-scard-head-main' },
              h('h3', { className: 'af-scard-title' }, t('settings.rolesTitle')),
              h('p', { className: 'af-scard-sub' }, t('settings.rolesSub'))),
            h('div', { className: 'af-actions' },
              h('span', { className: `af-badge ${customRolesCount > 0 ? 'af-tone-accent' : 'af-tone-neutral'}` },
                customRolesCount > 0 ? tpl(t('settings.rolesCustomCount'), { n: customRolesCount }) : t('settings.rolesAllAuto')),
              customRolesCount > 0
                ? h('button', {
                    type: 'button', className: 'af-btn af-btn-ghost af-btn-sm',
                    onClick: () => setDraft(d => ({ ...d, roleRoutes: {} })),
                  }, t('settings.rolesResetAll'))
                : null)),
          (() => {
            const renderSettingsRoleRow = (role) => {
              const cur = draft.roleRoutes?.[role] ?? null;
              const isCustom = Boolean(cur && (cur.provider || cur.model || (cur.reasoningEffort && cur.reasoningEffort !== 'auto')));
              const autoEff = presetEfforts[role] ?? 'medium';
              return h('div', { key: role, className: 'af-role-row' },
                h('div', { className: 'af-role-head' },
                  h('div', { className: 'af-role-meta' },
                    h('span', { className: 'af-role-name' }, `${ROLE_META[role]?.glyph ?? '◆'} ${t(`role.${role}`)}`),
                    h('span', { className: 'af-badge af-tone-neutral' },
                      isCustom ? `${cur.model || cur.provider} · ${cur.reasoningEffort || 'auto'}` : `${t('common.effortAuto')} → ${autoEff}`)),
                  isCustom
                    ? h('button', {
                        type: 'button', className: 'af-icon-btn af-icon-btn-xs',
                        title: t('common.reset'), 'aria-label': t('common.reset'),
                        onClick: () => setDraft((d) => {
                          const roleRoutes = { ...(d.roleRoutes ?? {}) };
                          delete roleRoutes[role];
                          return { ...d, roleRoutes };
                        }),
                      }, h(SmallIcon, { kind: 'reset', size: 13 }))
                    : null),
                h('div', { className: 'af-role-desc' }, t(`role.${role}Desc`)),
                h(RouteSelector, {
                  catalog: snap.catalog,
                  value: cur,
                  role,
                  preset: draft.defaultQualityPreset,
                  quotaAware: draft.quotaAwareAutoRouting !== false,
                  quotaGuardPercent: draft.quotaGuardPercent ?? 15,
                  providerQuotaLimits: draft.providerQuotaLimits,
                  compact: true,
                  onChange: (next) => {
                    setDraft((d) => {
                      const roleRoutes = { ...(d.roleRoutes ?? {}) };
                      if (!next.provider && !next.model && next.reasoningEffort === 'auto') delete roleRoutes[role];
                      else roleRoutes[role] = next;
                      return { ...d, roleRoutes };
                    });
                  },
                  t,
                }));
            };
            const specialistCustomCount = ADVANCED_ROLES.filter(r => Boolean(draft.roleRoutes?.[r])).length;
            return h('div', { className: 'af-scard-body', style: { gap: 10 } },
              h('div', { className: 'af-card-title' }, t('settings.coreRoles')),
              h('div', { className: 'af-role-list' }, ...PRIMARY_ROLES.map(renderSettingsRoleRow)),
              h(CollapsibleSection, {
                title: tpl(t('settings.specialistRoles'), { n: ADVANCED_ROLES.length }),
                badge: specialistCustomCount > 0 ? specialistCustomCount : null,
                defaultOpen: specialistCustomCount > 0,
                bodyStyle: { padding: 0 },
              }, h('div', { className: 'af-role-list' }, ...ADVANCED_ROLES.map(renderSettingsRoleRow))));
          })()),

        // Sticky Footer Save Bar
        h('div', { className: 'af-settings-foot' },
          h('span', { className: 'af-field-hint' }, isDirty ? t('settings.unsaved') : ''),
          h('div', { className: 'af-actions' },
            isDirty
              ? h('button', { type: 'button', className: 'af-btn af-btn-ghost', disabled: saving, onClick: discard }, t('settings.discard'))
              : null,
            h('button', { type: 'button', className: 'af-btn af-btn-primary', disabled: saving, onClick: save }, t('settings.save')))));
    }

    function FactoryToast({ store, t }) {
      const snap = useStore(store);
      if (!snap.toast) return null;
      const isErr = snap.toast.tone === 'error';
      const toneCls = isErr ? ' is-error' : snap.toast.tone === 'success' ? ' is-success' : '';
      return h('div', { className: `af-toast${toneCls}`, role: isErr ? 'alert' : 'status', 'aria-live': isErr ? 'assertive' : 'polite' },
        h('span', { style: { flex: 1 } }, snap.toast.message),
        h('button', {
          type: 'button',
          className: 'af-icon-btn af-icon-btn-xs',
          title: t('common.dismiss'),
          'aria-label': t('common.dismiss'),
          onClick: () => store.dismissToast(),
        }, h(SmallIcon, { kind: 'close', size: 13 })));
    }

    return {
      inject: ['slots', 'locale', 'remote'],
      FactoryClientStore,
      // Export pure layout, routing, wrapping, reveal, ETA, Markdown, progress, and V3 components for unit verification
      computeGraphLayout,
      computeEdgePaths,
      wrapNodeTitle,
      computeRevealTimeline,
      formatEta,
      formatEtaRange,
      formatBytes,
      computeLiveProgress,
      shouldShowFallbackBanner,
      clampInspectorWidth,
      normalizeCapabilitiesList,
      localizeBlueprint,
      renderSafeMarkdown,
      buildDshResourceAddress,
      resolveArtifactPathInListing,
      computeTierHeaders,
      mapMinimapClickToGraphPoint,
      computeMinimapViewportRect,
      applyCursorZoom,
      computeReadableZoomBounds,
      humanizeErrorMessage,
      StageRouteEditor,
      UpcomingLineupDrawer,
      HitlQueueCard,
      ArtifactPreviewBody,
      CollapsibleSection,
      normalizeCodeLang,
      highlightCodeLine,
      renderHighlightedCode,
      parseDelimitedTable,
      formatJsonPreview,
      CsvTableViewer,
      predictAutoRoute,
      collapseRunEvents,
      FactoryDashboard,
      PlanningCanvasCard,
      A2UIIntakePanel,
      FactoryLaunchpad,
      ArtifactsPanel,
      FactoryRunsHub,
      GraphInspector,
      FactoryGraphCanvas,
      FactoryRunWorkspace,
      FactoryStudioPage,
      FactorySettingsPage,
      MorphControlButton,
      LOCALES: { en, ru },
      apply(ctx) { return mountFactory(ctx, followEvents); },
      mountFactory,
    };

    function mountFactory(ctx, subscribe) {
        ensureStyles();
        ctx.effect(() => () => removeStyles(), 'agent-factory: styles');
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'agent-factory: locale');
        const t = ctx.locale.bind(NS);

        const openFullPage = () => {
          const layout = ctx.get?.('layout') ?? ctx.layout;
          if (layout && typeof layout.selectPanel === 'function') {
            layout.selectPanel(PANEL_ID);
          }
        };

        const openInRightbar = (sessionId) => {
          const sr = ctx.get?.('sidebarRight') ?? ctx.sidebarRight;
          if (!sr) { openFullPage(); return; }
          try {
            if (sessionId && typeof sr.openTabIn === 'function') sr.openTabIn(sessionId, TAB_KIND);
            else if (typeof sr.openTab === 'function') sr.openTab(TAB_KIND);
            else openFullPage();
          } catch {
            openFullPage();
          }
        };

        const openChildSession = (childId) => {
          if (!childId) return;
          const uiWs = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace;
          if (uiWs && typeof uiWs.selectSession === 'function') {
            uiWs.selectSession(childId);
            return;
          }
          const sessions = ctx.get?.('sessions') ?? ctx.sessions;
          if (sessions && typeof sessions.select === 'function') {
            sessions.select(childId);
          }
        };

        const store = new FactoryClientStore({ onAutoOpenRightbar: openInRightbar, t });

        const openArtifactInDsh = (runObj, relPath, fallbackPreview = null, opts = {}) => {
          const fallbackFn = typeof fallbackPreview === 'function' ? fallbackPreview : null;
          const options = (fallbackPreview && typeof fallbackPreview === 'object') ? fallbackPreview : (opts ?? {});
          const sr = ctx.get?.('sidebarRight') ?? ctx.sidebarRight;
          const uiWs = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace;
          const targetSessionId = runObj?.sessionId || store.activeSessionId || null;
          const address = buildDshResourceAddress(runObj, relPath, {
            absolutePath: options.absolutePath ?? null,
            rootDir: options.rootDir ?? null,
            fallbackSessionId: store.activeSessionId,
          });
          if (sr && targetSessionId && address) {
            try {
              const needsSessionSwitch = Boolean(store.activeSessionId && targetSessionId !== store.activeSessionId);
              if (needsSessionSwitch && uiWs && typeof uiWs.selectSession === 'function') {
                uiWs.selectSession(targetSessionId);
              }
              if (typeof sr.openResourceIn === 'function') {
                const res = sr.openResourceIn(targetSessionId, address);
                if (res !== false) {
                  store.showToast(t('artifacts.openedDshToast'), 'success');
                  return true;
                }
              } else if ((!needsSessionSwitch || (uiWs && typeof uiWs.selectSession === 'function')) && typeof sr.openResource === 'function') {
                const res = sr.openResource(address);
                if (res !== false) {
                  store.showToast(t('artifacts.openedDshToast'), 'success');
                  return true;
                }
              }
            } catch {
              // Fall through cleanly to inline preview or copy fallback
            }
          }
          if (fallbackFn) {
            fallbackFn();
            store.showToast(t('artifacts.dshUnavailableToast'), 'info');
            return false;
          }
          const copyTarget = options.absolutePath || (relPath ? String(relPath) : '');
          if (copyTarget && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(copyTarget)
              .then(() => store.showToast(t('artifacts.dshUnavailableToast'), 'info'))
              .catch(() => store.showToast(t('artifacts.dshUnavailableToast'), 'info'));
          } else {
            store.showToast(t('artifacts.dshUnavailableToast'), 'info');
          }
          return false;
        };

        const sendArtifactToChat = (runObj, relPath, absolutePath = null) => {
          const cleanRel = String(relPath ?? '').replace(/^\/+/, '');
          const refPath = absolutePath || (runObj?.id ? `.dsh-factory/runs/${runObj.id}/${cleanRel}` : cleanRel);
          const text = `\`${refPath}\``;
          const conv = ctx.get?.('conversation') ?? ctx.conversation;
          const input = conv?.input;
          try {
            if (input && typeof input.insertText === 'function') {
              input.insertText(text);
              store.showToast(t('artifacts.sentToChatToast'), 'success');
              return;
            }
            if (input && typeof input.append === 'function') {
              input.append(text);
              store.showToast(t('artifacts.sentToChatToast'), 'success');
              return;
            }
            if (input && typeof input.setValue === 'function') {
              const prev = typeof input.getValue === 'function' ? input.getValue() : (input.value ?? '');
              input.setValue(prev ? `${prev} ${text}` : text);
              store.showToast(t('artifacts.sentToChatToast'), 'success');
              return;
            }
          } catch {
            // Fall through to clipboard
          }
          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(text)
              .then(() => store.showToast(t('artifacts.copiedToast'), 'success'))
              .catch(() => store.showToast(text, 'info'));
          } else {
            store.showToast(text, 'info');
          }
        };

        store.start(sinks => subscribe(ctx, sinks));
        ctx.effect(() => () => store.dispose(), 'agent-factory: store lifecycle');

        // 1. Composer input trigger + popover + toast overlay
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'agent-factory-trigger',
          order: 8,
          locale: NS,
          inject: sessionId => ({ store, sessionId }),
        }, ComposerFactoryTrigger));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'agent-factory-popover',
          order: 54,
          locale: NS,
          inject: () => ({ store, openInRightbar, openFullPage }),
        }, ComposerFactoryPopover));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'agent-factory-toast',
          order: 92,
          locale: NS,
          inject: () => ({ store }),
        }, FactoryToast));

        // 2. Right Dock Panel tab (`sidebarRightTabs` + tab + title)
        const registerRightbarTab = (targetCtx) => {
          const tabs = targetCtx.get?.('sidebarRightTabs') ?? targetCtx.sidebarRightTabs;
          if (!tabs || typeof tabs.register !== 'function') return () => {};
          return tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'extension',
            title: () => t('title'),
            guide: [{
              id: 'agent-factory',
              commandId: 'agentFactory.open',
              order: 32,
              title: () => t('guide.title'),
              description: () => t('guide.description'),
              icon: FactoryGlyph,
            }],
          });
        };

        if (ctx.get?.('sidebarRightTabs') || ctx.sidebarRightTabs) {
          ctx.effect(() => registerRightbarTab(ctx), 'agent-factory: rightbar tab type');
        } else if (typeof ctx.inject === 'function') {
          try {
            ctx.inject(['sidebarRightTabs'], (childCtx) => {
              childCtx.effect(() => registerRightbarTab(childCtx), 'agent-factory: rightbar tab type');
            });
          } catch {}
        }

        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          locale: NS,
          inject: sessionId => ({
            store,
            sessionId,
            onOpenFullPage: openFullPage,
            onOpenSession: openChildSession,
            onOpenInDsh: openArtifactInDsh,
            onSendToChat: sendArtifactToChat,
          }),
        }, FactoryRightTab));

        ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: TAB_ID,
          locale: NS,
          inject: sessionId => ({ store, sessionId }),
        }, FactoryTabTitle));

        // 3. Full-Screen Studio (`main` + `sidebar.panellist`)
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({
            store,
            onOpenSession: openChildSession,
            onOpenInDsh: openArtifactInDsh,
            onSendToChat: sendArtifactToChat,
          }),
        }, FactoryStudioPage));

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 14,
          locale: NS,
          label: () => t('panel.label'),
        }, FactoryGlyph));

        // 4. Session Header trigger & Composer Dock live status pill
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'agent-factory-header',
          order: -6,
          locale: NS,
          inject: sessionId => ({ store, sessionId, openInRightbar }),
        }, SessionHeaderTrigger));

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'agent-factory-dock',
          order: 4,
          locale: NS,
          inject: sessionId => ({ store, sessionId, openInRightbar }),
        }, ComposerDockPill));

        // 5. Native Settings inside Plugins -> Agent Factory
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PKG_NAME,
          locale: NS,
          inject: () => ({ store }),
        }, FactorySettingsPage));

        // 6. Global Keyboard Shortcut (Cmd+Shift+F / Ctrl+Shift+F)
        const registerShortcut = (targetCtx) => {
          const shortcuts = targetCtx.get?.('shortcuts') ?? targetCtx.shortcuts;
          if (!shortcuts || typeof shortcuts.register !== 'function') return () => {};
          return shortcuts.register({
            id: 'agentFactory.open',
            label: () => t('shortcut.label'),
            aliases: ['agent factory', 'factory graph', 'ralph loop', 'фабрика агентов', 'граф агентов'],
            defaults: {
              'desktop:macos': { code: 'KeyF', modifiers: ['primary', 'shift'] },
              'desktop:windows': { code: 'KeyF', modifiers: ['primary', 'shift'] },
              'desktop:linux': { code: 'KeyF', modifiers: ['primary', 'shift'] },
              'web:macos': { code: 'KeyF', modifiers: ['primary', 'alt'] },
              'web:windows': { code: 'KeyF', modifiers: ['primary', 'alt'] },
            },
            regions: ['page', 'editable', 'terminal'],
            modals: [],
            resolve: ({ target: element }) => ({
              status: 'handled',
              run: () => {
                const sr = targetCtx.get?.('sidebarRight') ?? targetCtx.sidebarRight;
                const target = sr?.commandTarget?.(element);
                if (target && typeof sr.openTabFromTarget === 'function') {
                  sr.openTabFromTarget(TAB_KIND, target);
                  return;
                }
                openFullPage();
              },
            }),
          });
        };

        if (ctx.get?.('shortcuts') || ctx.shortcuts) {
          ctx.effect(() => registerShortcut(ctx), 'agent-factory: shortcut');
        } else if (typeof ctx.inject === 'function') {
          try {
            ctx.inject(['shortcuts'], (childCtx) => {
              childCtx.effect(() => registerShortcut(childCtx), 'agent-factory: shortcut');
            });
          } catch {}
        }
    }
