    // -------------------------------------------------------------------------
    // Shared Mission Workspace (`FactoryRunWorkspace`)
    // -------------------------------------------------------------------------

    function readSavedInspectorWidth() {
      try {
        if (typeof localStorage === 'undefined') return DEFAULT_INSPECTOR_WIDTH;
        const raw = localStorage.getItem(INSPECTOR_WIDTH_KEY);
        if (!raw) return DEFAULT_INSPECTOR_WIDTH;
        return clampInspectorWidth(Number(raw), typeof window !== 'undefined' ? window.innerWidth : 1400);
      } catch {
        return DEFAULT_INSPECTOR_WIDTH;
      }
    }

    function FactoryRunWorkspace({
      run,
      catalog,
      store,
      fullScreen = false,
      onExpand,
      onOpenSession,
      onOpenInDsh,
      onSendToChat,
      t,
    }) {
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const [tab, setTab] = useState('graph');
      const [selected, setSelected] = useState(null);
      const [artifactPreviewPath, setArtifactPreviewPath] = useState(null);
      const [replanHint, setReplanHint] = useState('');
      const [showReplanBar, setShowReplanBar] = useState(false);
      const [replanning, setReplanning] = useState(false);
      const [hitlReply, setHitlReply] = useState('');
      const [busyKey, setBusyKey] = useState(null);
      const [nowTick, setNowTick] = useState(() => Date.now());
      const panelRef = useRef(null);
      const [visible, setVisible] = useState(false);
      useEffect(() => {
        if (!panelRef.current || typeof document === 'undefined') return;
        let inView = typeof IntersectionObserver !== 'function';
        const sync = () => setVisible(inView && !document.hidden);
        const observer = inView ? null : new IntersectionObserver(([entry]) => {
          inView = entry.isIntersecting;
          sync();
        });
        observer?.observe(panelRef.current);
        document.addEventListener('visibilitychange', sync);
        sync();
        return () => {
          observer?.disconnect();
          document.removeEventListener('visibilitychange', sync);
        };
      }, [Boolean(run)]);
      const [dismissedFallbackIds, setDismissedFallbackIds] = useState(() => new Set());

      // Resizable Right Inspector width (persisted to localStorage, clamped [300, 680])
      const [inspectorW, setInspectorW] = useState(readSavedInspectorWidth);
      const [draggingSplit, setDraggingSplit] = useState(false);
      const splitRef = useRef(null);
      const replanInputRef = useRef(null);

      // Inline Limits Editor state (available pre-launch AND mid-run / paused / blocked / waiting-user!)
      const [showLimits, setShowLimits] = useState(false);
      const [limitDraft, setLimitDraft] = useState(null);

      // Inline Upcoming Lineup Drawer (live & paused bulk/individual route swap for pending stages)
      const [showLineup, setShowLineup] = useState(false);

      // Inline Save Template popover & compact `⋯` overflow menu
      const [showSaveBp, setShowSaveBp] = useState(false);
      const [showMoreMenu, setShowMoreMenu] = useState(false);
      const [bpName, setBpName] = useState('');

      const canConfigureLimits = ['awaiting-approval', 'running', 'paused', 'blocked', 'waiting-user'].includes(run?.status);
      const pendingStagesCount = (run?.graph?.nodes ?? []).filter(n => n.role !== 'orchestrator' && n.status === 'pending').length;

      // Clean state reset whenever switching to a different run
      useEffect(() => {
        setSelected(null);
        setArtifactPreviewPath(null);
        setReplanHint('');
        setShowReplanBar(false);
        setHitlReply('');
        setShowLimits(false);
        setShowLineup(false);
        setShowSaveBp(false);
        setShowMoreMenu(false);
        setBpName('');
        setNowTick(Date.now());
      }, [run?.id]);

      // Automatically hide limits drawer on terminal completion
      useEffect(() => {
        if (!canConfigureLimits && showLimits) {
          setShowLimits(false);
        }
      }, [canConfigureLimits, showLimits]);

      // Live 1-second timer while planning, running, or waiting-user
      useEffect(() => {
        if (!visible || !['planning', 'running', 'waiting-user'].includes(run?.status)) return undefined;
        setNowTick(Date.now());
        const id = setInterval(() => setNowTick(Date.now()), 1000);
        return () => clearInterval(id);
      }, [visible, run?.status, run?.id]);

      // Keep limit draft synced when opening Limits panel
      useEffect(() => {
        if (!canConfigureLimits || !showLimits || !run) return;
        setLimitDraft({
          limitMode: run.limitMode || 'none',
          budgetUsd: run.budgetUsd ?? 0,
          maxTokensMillions: run.maxTokens > 0 ? Math.round((run.maxTokens / 1_000_000) * 10) / 10 : 0,
          providerQuotaLimits: structuredClone(run.providerQuotaLimits ?? {}),
        });
      }, [canConfigureLimits, showLimits, run?.id]);

      // Pointer drag resizer lifecycle
      useEffect(() => {
        if (!draggingSplit || typeof window === 'undefined') return undefined;
        const onMove = (e) => {
          const rect = splitRef.current?.getBoundingClientRect?.();
          if (!rect) return;
          const next = clampInspectorWidth(rect.right - e.clientX, rect.width);
          setInspectorW(next);
          try { localStorage.setItem(INSPECTOR_WIDTH_KEY, String(next)); } catch {}
        };
        const onUp = () => setDraggingSplit(false);
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        return () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
        };
      }, [draggingSplit]);

      const liveProgress = useMemo(() => computeLiveProgress(run, nowTick), [run, nowTick]);
      const tel = run?.telemetry;
      const budgetStatus = tel?.budgetStatus;

      const limitChipInfo = useMemo(() => {
        const tokText = `${fmtTokens(tel?.buckets?.totalTokens ?? 0)} ${t('common.tokUnit')}`;
        if (run?.limitMode === 'quota') {
          const entries = Object.values(tel?.quotaUsage ?? {});
          const top = entries.find(e => typeof e.currentPercent === 'number');
          const detail = top
            ? `${top.name || top.id} ${Math.round(top.currentPercent)}%${top.deltaPercent > 0 ? ` (−${Math.round(top.deltaPercent)}%)` : ''}`
            : tokText;
          return {
            text: `${t('limit.chipQuota')} · ${detail}`,
            quietText: `${t('limit.quotaShort')} · ${tokText}`,
            title: t('limit.chipTooltip'),
            toneClass: budgetStatus?.state === 'exceeded' ? ' is-err' : budgetStatus?.state === 'warning' ? ' is-warn' : '',
          };
        }
        if (run?.limitMode === 'api-usd') {
          const cap = run.budgetUsd > 0 ? ` / ${fmtUsd(run.budgetUsd)}` : '';
          return {
            text: `${t('limit.chipApi')} · ${fmtUsd(tel?.totalUsd ?? 0)}${cap}`,
            quietText: `${t('limit.apiUsdShort')} · ${fmtUsd(tel?.totalUsd ?? 0)}`,
            title: t('limit.apiTooltip'),
            toneClass: budgetStatus?.state === 'exceeded' ? ' is-err' : budgetStatus?.state === 'warning' ? ' is-warn' : '',
          };
        }
        return {
          text: `${t('limit.chipUnlimited')} · ${tokText}`,
          quietText: `${t('limit.chipUnlimited')} · ${tokText}`,
          title: t('limit.chipTooltip'),
          toneClass: '',
        };
      }, [run?.limitMode, run?.budgetUsd, tel, budgetStatus, t]);

      if (!run) return null;

      const execSafe = async (key, fn, okToast) => {
        setBusyKey(key);
        try {
          await fn();
          if (okToast) store.showToast(okToast, 'success');
        } catch (err) {
          store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error');
        } finally {
          setBusyKey(null);
        }
      };

      const handleApprove = (autoFuture = false) => execSafe('approve', async () => {
        if (autoFuture) {
          await store.updateSessionMode(run.sessionId, { approvalMode: 'auto' });
        }
        await store.runAction({ action: 'approve', runId: run.id });
      }, t('toast.runLaunched'));

      const handleReplan = () => {
        if (!replanHint.trim()) return;
        setReplanning(true);
        return execSafe('replan', async () => {
          try {
            await store.runAction({ action: 'replan', runId: run.id, hint: replanHint.trim() });
            setReplanHint('');
            setShowReplanBar(false);
          } finally {
            setReplanning(false);
          }
        }, t('toast.replanned'));
      };

      const handleSaveLimits = () => execSafe('limits', async () => {
        if (!limitDraft) return;
        await store.runAction({
          action: 'update_limits',
          runId: run.id,
          limitMode: limitDraft.limitMode,
          budgetUsd: limitDraft.limitMode === 'api-usd' ? Math.max(0, Number(limitDraft.budgetUsd) || 0) : null,
          maxTokens: Math.max(0, Math.round((Number(limitDraft.maxTokensMillions) || 0) * 1_000_000)),
          providerQuotaLimits: limitDraft.providerQuotaLimits,
        });
        setShowLimits(false);
      }, t('limit.saved'));

      const handleSaveBlueprint = () => {
        const clean = bpName.trim();
        if (!clean) return;
        return execSafe('saveBp', async () => {
          await store.saveRunAsBlueprint(run.id, clean, run.graph?.summary || '');
          setShowSaveBp(false);
          setBpName('');
        }, t('bp.savedToast'));
      };

      const handleOpenArtifact = (relPath) => {
        if (relPath) setArtifactPreviewPath(relPath);
        setTab('artifacts');
      };

      const pendingQuestions = Array.isArray(run?.pendingQuestions) ? run.pendingQuestions : [];
      const pendingQ = pendingQuestions[0] ?? null;
      const storeSnap = store?.getSnapshot?.() ?? {};
      const failoverNotice = storeSnap.lastFailoverNotice && storeSnap.lastFailoverNotice.runId === run.id
        ? storeSnap.lastFailoverNotice
        : null;
      const isTerminalRecoverable = ['blocked', 'failed', 'partial', 'stopped', 'cancelled'].includes(run.status);
      const showFallbackNotice = shouldShowFallbackBanner(run, dismissedFallbackIds);
      const displayTitle = run.shortTitle || run.graph?.title || run.objective;

      const handleBatchLineupSwap = (swaps) => execSafe('lineup', async () => {
        await store.batchSwapRoutes(run.id, swaps);
        setShowLineup(false);
      }, tpl(t('lineup.appliedToast'), { n: swaps.length }));

      const handleAnswerHitl = (questionId, answer) => execSafe('hitl', async () => {
        const q = pendingQuestions.find(item => item.id === questionId) ?? pendingQ;
        await store.runAction({ action: 'answer_hitl', runId: run.id, nodeId: q?.nodeId, questionId: q?.id, answer });
        setHitlReply('');
      }, t('toast.hitlSent'));

      const etaText = formatEtaRange(liveProgress, lang, run.status);
      const progressLeftText = run.status === 'planning'
        ? tpl(t('progress.planning'), { pct: liveProgress.percent })
        : tpl(t('progress.stages'), {
            done: liveProgress.completedWorkers,
            total: liveProgress.totalWorkers || liveProgress.totalNodes,
            pct: liveProgress.percent,
          });
      const progressRightText = run.status === 'completed'
        ? tpl(t('progress.doneIn'), { time: fmtDuration(liveProgress.elapsedMs, lang) })
        : [
            liveProgress.elapsedMs > 0 || run.status === 'running' || run.status === 'planning'
              ? tpl(t('progress.elapsed'), { time: fmtDuration(liveProgress.elapsedMs, lang) })
              : null,
            etaText
              ? (etaText === t('eta.calibrating') ? etaText : tpl(t('progress.eta'), { time: etaText }))
              : null,
          ].filter(Boolean).join(' · ');

      return h('div', { ref: panelRef, className: 'af-shell' },
        // Mission Header
        h('div', { className: 'af-header' },
          h('div', { className: 'af-header-top' },
            h('div', { className: 'af-title-group' },
              h(FactoryGlyph, { size: 15 }),
              h('span', { className: 'af-title-text', title: displayTitle }, displayTitle),
              h('span', { className: `af-badge af-tone-${STATUS_TONE[run.status] ?? 'neutral'}` },
                statusLabel(run.status, t, liveProgress.activeNodes)),
              run.ambitionMode && run.ambitionMode !== 'auto'
                ? h('span', { className: 'af-badge af-tone-accent' }, t(`ambition.${run.ambitionMode}`))
                : null),

            // Animated 36x36 Morphing Controls (Play <-> Pause, Stop) + Expand / Save Template
            h('div', { className: 'af-actions' },
              !fullScreen && onExpand
                ? h('button', { type: 'button', className: 'af-icon-btn', title: t('controls.expand'), 'aria-label': t('controls.expand'), onClick: onExpand }, h(SmallIcon, { kind: 'expand', size: 14 }))
                : null,
              (run.status === 'running' || run.status === 'paused' || run.status === 'waiting-user')
                ? h(MorphControlButton, {
                    kind: 'play-pause',
                    paused: run.status === 'paused',
                    disabled: Boolean(busyKey),
                    title: run.status === 'paused' ? t('controls.resume') : t('controls.pause'),
                    onClick: () => (run.status === 'paused'
                      ? execSafe('resume', () => store.runAction({ action: 'resume', runId: run.id }), t('toast.runResumed'))
                      : execSafe('pause', () => store.runAction({ action: 'pause', runId: run.id }), t('toast.runPaused'))),
                  })
                : null,
              ['planning', 'awaiting-approval', 'running', 'paused', 'waiting-user'].includes(run.status)
                ? h(MorphControlButton, {
                    kind: 'stop',
                    disabled: Boolean(busyKey),
                    title: t('controls.stop'),
                    onClick: () => execSafe('stop', () => store.runAction({ action: 'stop', runId: run.id }), t('toast.runStopped')),
                  })
                : null,
              pendingStagesCount > 0 && ['awaiting-approval', 'running', 'paused', 'waiting-user', 'blocked'].includes(run.status)
                ? h('button', {
                    type: 'button',
                    className: `af-btn af-btn-sm${showLineup ? ' af-btn-primary' : ''}`,
                    'aria-expanded': showLineup,
                    onClick: () => setShowLineup(v => !v),
                  }, h(SmallIcon, { kind: 'sliders', size: 12 }), tpl(t('lineup.button'), { n: pendingStagesCount }))
                : null,
              run.graph?.nodes?.length > 0
                ? h('div', { className: 'af-menu-wrap' },
                    h('button', {
                      type: 'button',
                      className: `af-icon-btn${showMoreMenu || showSaveBp ? ' is-accent' : ''}`,
                      title: t('common.more'),
                      'aria-label': t('common.more'),
                      'aria-expanded': showMoreMenu,
                      onClick: () => setShowMoreMenu(v => !v),
                    }, '⋯'),
                    showMoreMenu
                      ? h('div', { className: 'af-menu-pop', role: 'menu' },
                          h('button', {
                            type: 'button', className: 'af-menu-item', role: 'menuitem',
                            onClick: () => {
                              setShowMoreMenu(false);
                              setShowSaveBp(v => !v);
                              if (!bpName) setBpName(displayTitle || t('shortTitle'));
                            },
                          }, h(SmallIcon, { kind: 'star', size: 13 }), t('controls.saveBp')),
                          ['awaiting-approval', 'paused', 'blocked', 'failed', 'partial', 'stopped', 'cancelled'].includes(run.status)
                            ? h('button', {
                                type: 'button', className: 'af-menu-item', role: 'menuitem',
                                onClick: () => {
                                  setShowMoreMenu(false);
                                  setShowReplanBar(v => !v);
                                },
                              }, h(SmallIcon, { kind: 'sparkles', size: 13 }), t('plan.replanBtn'))
                            : null,
                          !fullScreen && onExpand
                            ? h('button', {
                                type: 'button', className: 'af-menu-item', role: 'menuitem',
                                onClick: () => { setShowMoreMenu(false); onExpand(); },
                              }, h(SmallIcon, { kind: 'expand', size: 13 }), t('controls.expand'))
                            : null)
                      : null)
                : null)),

          // Progress Bar + Honest Calibrated Range ETA + Pre-Launch-Only Limits Control
          h('div', { className: 'af-progress-strip' },
            h('span', { style: { fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } }, progressLeftText),
            h('div', { className: 'af-meter' },
              h('div', {
                className: `af-meter-fill${run.status === 'completed' ? ' is-ok' : (run.status === 'blocked' || run.status === 'failed') ? ' is-err' : ''}`,
                style: { width: `${liveProgress.percent}%` },
              })),
            progressRightText ? h('span', null, progressRightText) : null,
            canConfigureLimits
              ? h('button', {
                  type: 'button',
                  className: `af-chip-btn${showLimits ? ' is-active' : ''}${limitChipInfo.toneClass}`,
                  'aria-pressed': showLimits,
                  title: limitChipInfo.title,
                  onClick: () => setShowLimits(v => !v),
                }, h(SmallIcon, { kind: 'sliders', size: 11 }), limitChipInfo.text)
              : h('span', { className: 'af-badge af-tone-neutral', title: limitChipInfo.quietText }, limitChipInfo.quietText)),

          // Tabs Row (`Граф` | `Артефакты` | `Обзор` | `Журнал`)
          h('div', { className: 'af-row-between', style: { flexWrap: 'wrap' } },
            h('div', { className: 'af-tabs' },
              ['graph', 'artifacts', 'dashboard', 'timeline'].map(id =>
                h('button', {
                  key: id, type: 'button',
                  className: `af-tab${tab === id ? ' is-active' : ''}`,
                  onClick: () => setTab(id),
                }, t(`tabs.${id}`)))),
            isTerminalRecoverable
              ? h('div', { className: 'af-actions' },
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm af-btn-primary', disabled: Boolean(busyKey),
                    onClick: () => execSafe('retry', () => store.runAction({ action: 'restart_run', runId: run.id, mode: 'retry_failed' }), t('toast.runRestarted')),
                  }, h(SmallIcon, { kind: 'reset', size: 12 }), t('controls.retryFailed')),
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm', disabled: Boolean(busyKey),
                    onClick: () => execSafe('scratch', () => store.runAction({ action: 'restart_run', runId: run.id, mode: 'from_scratch' }), t('toast.runRestarted')),
                  }, t('controls.restartScratch')),
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm af-btn-ghost', disabled: Boolean(busyKey),
                    onClick: () => setShowReplanBar(v => !v),
                  }, t('plan.replanBtn')))
              : null)),

        // Inline Save-as-Template Popover (non-blocking native UI)
        showSaveBp
          ? h('div', { className: 'af-limits-panel' },
              h('div', { className: 'af-row', style: { flexWrap: 'wrap' } },
                h('input', {
                  className: 'af-input',
                  style: { flex: '1 1 200px' },
                  placeholder: t('controls.saveBpPlaceholder'),
                  value: bpName,
                  onChange: e => setBpName(e.target.value),
                  onKeyDown: e => { if (e.key === 'Enter') void handleSaveBlueprint(); },
                }),
                h('button', {
                  type: 'button', className: 'af-btn af-btn-sm af-btn-primary',
                  disabled: !bpName.trim() || busyKey === 'saveBp',
                  onClick: handleSaveBlueprint,
                }, t('controls.saveBpConfirm')),
                h('button', {
                  type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                  onClick: () => setShowSaveBp(false),
                }, t('controls.cancel'))))
          : null,

        // Upcoming Stage Lineup Drawer (live & paused bulk/individual route swapping for pending stages)
        showLineup
          ? h(UpcomingLineupDrawer, {
              run,
              catalog,
              onBatchSwap: handleBatchLineupSwap,
              onClose: () => setShowLineup(false),
              busy: busyKey === 'lineup',
              t,
            })
          : null,

        // Inline Limits Editor (available pre-launch AND mid-run / paused / blocked / waiting-user!)
        canConfigureLimits && showLimits && limitDraft
          ? h('div', { className: 'af-limits-panel' },
              h('div', { className: 'af-row-between', style: { flexWrap: 'wrap' } },
                h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, t('limit.modeLabel')),
                h(Segmented, {
                  value: limitDraft.limitMode,
                  options: [
                    { value: 'none', label: t('limit.none') },
                    { value: 'quota', label: t('limit.quotaShort') },
                    { value: 'api-usd', label: t('limit.apiUsdShort') },
                  ],
                  onChange: limitMode => setLimitDraft(d => ({ ...d, limitMode })),
                })),

              limitDraft.limitMode === 'quota'
                ? h('div', { className: 'af-col', style: { gap: 8 } },
                    h(ProviderQuotaLimitsEditor, {
                      providers: catalog?.quotaProviders ?? [],
                      limits: limitDraft.providerQuotaLimits,
                      onChange: providerQuotaLimits => setLimitDraft(d => ({ ...d, providerQuotaLimits })),
                      t,
                    }),
                    h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                      h('label', { className: 'af-label' }, t('limit.tokenCapLabel')),
                      h('input', {
                        type: 'number', min: 0, step: 0.5, className: 'af-input',
                        style: { width: 96, height: 28, textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
                        value: limitDraft.maxTokensMillions,
                        onChange: e => setLimitDraft(d => ({ ...d, maxTokensMillions: Math.max(0, Number(e.target.value) || 0) })),
                      })))
                : null,

              limitDraft.limitMode === 'api-usd'
                ? h('div', { className: 'af-col', style: { gap: 8 } },
                    h('div', { className: 'af-grid-2' },
                      h('div', { className: 'af-field' },
                        h('label', { className: 'af-label' }, t('popover.budget')),
                        h('input', {
                          type: 'number', min: 0, step: 1, className: 'af-input',
                          value: limitDraft.budgetUsd,
                          onChange: e => setLimitDraft(d => ({ ...d, budgetUsd: e.target.value === '' ? 0 : Math.max(0, Number(e.target.value)) })),
                        })),
                      h('div', { className: 'af-field' },
                        h('label', { className: 'af-label' }, t('limit.tokenCapLabel')),
                        h('input', {
                          type: 'number', min: 0, step: 1, className: 'af-input',
                          value: limitDraft.maxTokensMillions,
                          onChange: e => setLimitDraft(d => ({ ...d, maxTokensMillions: Math.max(0, Number(e.target.value) || 0) })),
                        }))),
                    h('div', { className: 'af-field-hint' }, t('limit.apiNote')))
                : null,

              h('div', { className: 'af-row-between' },
                h('span', null),
                h('div', { className: 'af-actions' },
                  h('button', { type: 'button', className: 'af-btn af-btn-sm af-btn-ghost', onClick: () => setShowLimits(false) }, t('controls.cancel')),
                  h('button', { type: 'button', className: 'af-btn af-btn-sm af-btn-primary', disabled: busyKey === 'limits', onClick: handleSaveLimits },
                    busyKey === 'limits' ? '…' : t('limit.apply')))))
          : null,

        // Unified Priority Action Rail (1 priority card at a time: HITL Queue -> Plan Review -> Fallback/Needs Attention -> Auto-Continued)
        (() => {
          const cards = [];
          // 1. HITL Queue (`1 of N`) takes top priority
          if (pendingQuestions.length > 0) {
            cards.push(h(HitlQueueCard, {
              key: 'priority-hitl',
              questions: pendingQuestions,
              onAnswer: handleAnswerHitl,
              onSelectNode: (nid) => { setSelected({ kind: 'node', id: nid }); setTab('graph'); },
              busy: busyKey === 'hitl',
              t,
            }));
          } else if (run.status === 'awaiting-approval') {
            // 2. Plan Review & Launch card (embeds compact fallback note when planner fell back!)
            cards.push(h('div', { key: 'priority-review', className: 'af-priority-card is-accent' },
              showFallbackNotice
                ? h('div', { className: 'af-row-between', 'data-af-fallback-banner': 'true', style: { gap: 8, paddingBottom: 6, borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
                    h('span', { className: 'af-field-hint', style: { color: 'var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary))' } },
                      `${t('plan.fallbackTitle')}: ${shortPlannerError(run.planMeta.plannerError, lang)}`),
                    h('button', {
                      type: 'button', className: 'af-icon-btn af-icon-btn-xs',
                      title: t('common.dismiss'), 'aria-label': t('common.dismiss'),
                      onClick: () => setDismissedFallbackIds(prev => new Set([...prev, run.id])),
                    }, h(SmallIcon, { kind: 'close', size: 12 })))
                : null,
              h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 6 } },
                h('div', { className: 'af-banner-title' }, `◈ ${t('plan.bannerTitle')}`),
                h('div', { className: 'af-actions' },
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm af-btn-primary', disabled: Boolean(busyKey),
                    onClick: () => handleApprove(false),
                  }, h(SmallIcon, { kind: 'play', size: 12 }), t('plan.launch')),
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm', disabled: Boolean(busyKey),
                    onClick: () => handleApprove(true),
                  }, t('plan.autoLaunch')),
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                    onClick: () => setShowLimits(v => !v),
                  }, t('controls.limits')))),
              h('div', { className: 'af-banner-sub' }, t('plan.bannerSub')),
              h('div', { className: 'af-row', style: { alignItems: 'flex-end' } },
                h('textarea', {
                  ref: replanInputRef,
                  className: 'af-input af-auto-ta',
                  rows: 1,
                  style: { minHeight: 34, flex: 1 },
                  placeholder: t('plan.replanPlaceholder'),
                  value: replanHint,
                  onChange: e => setReplanHint(e.target.value),
                  onKeyDown: e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && replanHint.trim()) { e.preventDefault(); void handleReplan(); } },
                }),
                h('button', {
                  type: 'button', className: 'af-btn af-btn-sm',
                  disabled: replanning || !replanHint.trim(),
                  onClick: handleReplan,
                }, replanning ? '…' : t('plan.replanBtn')))));
          } else if (showFallbackNotice) {
            cards.push(h('div', { key: 'priority-fallback', className: 'af-fallback-banner', 'data-af-fallback-banner': 'true' },
              h('div', { className: 'af-fallback-main' },
                h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)', paddingTop: 1, flex: 'none' } },
                  h(SmallIcon, { kind: 'alert', size: 15 })),
                h('div', { className: 'af-fallback-text' },
                  h('div', { className: 'af-banner-title' }, t('plan.fallbackTitle')),
                  h('div', { className: 'af-banner-sub' },
                    tpl(t('plan.fallbackBody'), { reason: shortPlannerError(run.planMeta.plannerError, lang) })))),
              h('div', { className: 'af-fallback-actions' },
                h('button', {
                  type: 'button', className: 'af-btn af-btn-sm',
                  onClick: () => setShowReplanBar(true),
                }, t('plan.replanBtn')),
                h('button', {
                  type: 'button', className: 'af-icon-btn af-icon-btn-xs',
                  title: t('common.dismiss'), 'aria-label': t('common.dismiss'),
                  onClick: () => setDismissedFallbackIds(prev => new Set([...prev, run.id])),
                }, h(SmallIcon, { kind: 'close', size: 13 })))));
          } else if (failoverNotice) {
            // 4. Calm Auto-Continued notice
            const toName = failoverNotice.to?.model || failoverNotice.to?.provider || '?';
            const effText = failoverNotice.effortCompensation?.steps > 0
              ? ` · ${tpl(t('failover.effortUp'), { from: failoverNotice.effortCompensation.from, to: failoverNotice.effortCompensation.to })}`
              : '';
            cards.push(h('div', { key: 'priority-failover', className: 'af-priority-card is-accent', style: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: '7px 10px' } },
              h('div', { className: 'af-row-wrap', style: { gap: 6, fontSize: 12 } },
                h('span', { className: 'af-badge-failover' }, `↻ ${t('failover.autoContinued')}`),
                h('span', { style: { fontFamily: 'var(--dsw-font-mono,monospace)', fontSize: 11.5 } }, `${toName}${effText}`),
                failoverNotice.nodeId
                  ? h('button', {
                      type: 'button', className: 'af-chip-btn',
                      onClick: () => { setSelected({ kind: 'node', id: failoverNotice.nodeId }); setTab('graph'); },
                    }, failoverNotice.nodeId)
                  : null),
              h('button', {
                type: 'button', className: 'af-icon-btn af-icon-btn-xs',
                title: t('common.dismiss'), 'aria-label': t('common.dismiss'),
                onClick: () => store?.dismissFailoverNotice?.(),
              }, h(SmallIcon, { kind: 'close', size: 12 }))));
          }
          if (cards.length === 0) return null;
          return h('div', { className: 'af-priority-rail' }, ...cards);
        })(),

        // On-demand Replan bar for blocked/failed/stopped/paused runs (multiline `⌘↵`)
        showReplanBar && run.status !== 'awaiting-approval'
          ? h('div', { className: 'af-limits-panel' },
              h('div', { className: 'af-row', style: { alignItems: 'flex-end' } },
                h('textarea', {
                  ref: replanInputRef,
                  className: 'af-input af-auto-ta',
                  rows: 2,
                  style: { flex: 1 },
                  placeholder: t('plan.replanPlaceholder'),
                  value: replanHint,
                  onChange: e => setReplanHint(e.target.value),
                  onKeyDown: e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && replanHint.trim()) { e.preventDefault(); void handleReplan(); } },
                }),
                h('button', {
                  type: 'button', className: 'af-btn af-btn-sm af-btn-primary',
                  disabled: replanning || !replanHint.trim(),
                  onClick: handleReplan,
                }, replanning ? '…' : t('plan.replanBtn')),
                h('button', {
                  type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                  onClick: () => setShowReplanBar(false),
                }, t('controls.cancel'))))
          : null,

        // Body
        tab === 'graph'
          ? h('div', {
              ref: splitRef,
              className: fullScreen ? 'af-body-split' : 'af-body',
              style: fullScreen ? { '--af-inspector-w': `${inspectorW}px` } : undefined,
            },
            h(FactoryGraphCanvas, {
              nowTick,
              run,
              orientation: fullScreen ? 'LR' : 'TB',
              selected,
              onSelect: setSelected,
              liveProgress,
              onStop: () => execSafe('stop', () => store.runAction({ action: 'stop', runId: run.id }), t('toast.runStopped')),
              stopping: busyKey === 'stop',
              t,
            }),
            fullScreen
              ? h('div', {
                  className: `af-resizer${draggingSplit ? ' is-dragging' : ''}`,
                  role: 'separator',
                  'aria-orientation': 'vertical',
                  'aria-label': t('inspector.resizerHint'),
                  title: t('inspector.resizerHint'),
                  onPointerDown: (e) => {
                    e.preventDefault();
                    setDraggingSplit(true);
                  },
                  onDoubleClick: () => {
                    setInspectorW(DEFAULT_INSPECTOR_WIDTH);
                    try { localStorage.setItem(INSPECTOR_WIDTH_KEY, String(DEFAULT_INSPECTOR_WIDTH)); } catch {}
                  },
                })
              : null,
            h(GraphInspector, {
              run,
              selected,
              catalog,
              store,
              onOpenSession,
              onOpenArtifact: handleOpenArtifact,
              onOpenInDsh,
              sideMode: fullScreen,
              nowTick,
              t,
            }))
          : tab === 'artifacts'
            ? h(ArtifactsPanel, {
                run,
                store,
                initialRelPath: artifactPreviewPath,
                onOpenInDsh,
                onSendToChat,
                t,
              })
            : tab === 'dashboard'
              ? h(FactoryDashboard, {
                  visible,
                  run,
                  catalog,
                  store,
                  liveProgress,
                  nowTick,
                  onSelectNode: (nodeId) => { setSelected({ kind: 'node', id: nodeId }); setTab('graph'); },
                  t,
                })
              : h('div', { className: 'af-scroll' },
                  (() => {
                    const feed = collapseRunEvents(run.incidents, run.interventions);
                    const liveEvs = (store.getSnapshot().events ?? []).filter((e) => {
                      const evRunId = e.payload?.runId ?? e.payload?.run?.id ?? null;
                      return evRunId === run.id;
                    });
                    if (feed.length === 0 && liveEvs.length === 0) {
                      return h('div', { className: 'af-empty' }, t('dash.noEvents'));
                    }
                    return h(Fragment, null,
                      ...feed.map((ev, idx) =>
                        h('div', {
                          key: `${ev.id}-${idx}`,
                          className: 'af-card',
                          style: { cursor: ev.nodeId ? 'pointer' : 'default' },
                          onClick: () => { if (ev.nodeId) { setSelected({ kind: 'node', id: ev.nodeId }); setTab('graph'); } },
                        },
                        h('div', { className: 'af-row-between' },
                          h('span', { className: `af-badge af-tone-${ev.tone}` },
                            ev.source === 'intervention' ? t('edge.kind.intervention') : t('edge.kind.blocker')),
                          h('div', { className: 'af-row', style: { gap: 6 } },
                            ev.count > 1 ? h('span', { className: 'af-badge af-tone-neutral' }, `×${ev.count}`) : null,
                            h('span', { className: 'af-field-hint' }, ev.at ? new Date(ev.at).toLocaleTimeString() : ''))),
                        h('div', { style: { fontSize: 12, lineHeight: 1.45 } },
                          ev.tone === 'error' || ev.tone === 'warn' || ev.source === 'incident'
                            ? humanizeErrorMessage(ev.message, lang)
                            : ev.message))),
                      ...liveEvs.slice(0, 30).map((ev, idx) =>
                        h('div', { key: `${ev.id}-${idx}`, className: 'af-card' },
                          h('div', { className: 'af-row-between' },
                            h('span', { className: 'af-badge af-tone-neutral' }, localizeEventType(ev.type, t)),
                            h('span', { className: 'af-field-hint' }, new Date(ev.at).toLocaleTimeString())),
                          ev.payload?.message
                            ? h('div', { style: { fontSize: 12 } }, humanizeErrorMessage(ev.payload.message, lang))
                            : null)));
                  })()));
    }

    // -------------------------------------------------------------------------
    // Helper: Resolve Run Scoped Safely to a Session (no cross-chat bleed!)
    // -------------------------------------------------------------------------

    function resolveRunForSession(snap, sessionId) {
      if (sessionId) {
        const mappedId = snap.activeRunBySession?.[sessionId];
        if (mappedId && snap.runsById[mappedId]) return snap.runsById[mappedId];
        if (snap.activeRunId && snap.runsById[snap.activeRunId]?.sessionId === sessionId) {
          return snap.runsById[snap.activeRunId];
        }
        const match = Object.values(snap.runsById).find(r => r.sessionId === sessionId);
        return match ?? null;
      }
      return snap.activeRunId ? (snap.runsById[snap.activeRunId] ?? null) : null;
    }

    // -------------------------------------------------------------------------
    // 1. Composer Trigger (`conversation.input.right`) + Popover (`shell.overlay`)
    // -------------------------------------------------------------------------

    function ComposerFactoryTrigger({ sessionId, store, t }) {
      const snap = useStore(store);
      const groupRef = useRef(null);
      const [compact, setCompact] = useState(false);
      const mode = snap.sessionModes[sessionId || '__default__'] ?? snap.sessionModes.__default__ ?? { armed: false, qualityPreset: 'balanced', approvalMode: 'review' };
      const isOpen = snap.popover.open && snap.popover.anchor === groupRef.current;

      useEffect(() => {
        if (sessionId && store.activeSessionId !== sessionId) {
          void store.loadState(sessionId);
        }
      }, [sessionId]);

      useEffect(() => {
        const el = groupRef.current;
        if (!el || typeof ResizeObserver !== 'function') return;
        const container = el.closest?.('form, [class*="composer"], [class*="input"]') ?? el.parentElement?.parentElement ?? el.parentElement;
        if (!container) return;
        const update = (w) => setCompact(w > 0 && w < 540);
        update(container.getBoundingClientRect?.().width ?? 0);
        const ro = new ResizeObserver((entries) => {
          const w = entries[0]?.contentRect?.width ?? container.getBoundingClientRect?.().width ?? 0;
          update(w);
        });
        ro.observe(container);
        return () => ro.disconnect();
      }, []);

      const toggleArmed = () => {
        void store.updateSessionMode(sessionId || null, { armed: !mode.armed })
          .catch(err => store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error'));
      };

      const togglePopover = (e) => {
        if (e) { e.preventDefault(); e.stopPropagation(); }
        if (isOpen) {
          store.setState(prev => ({ ...prev, popover: { open: false, anchor: null, rect: null, sessionId: null } }));
          return;
        }
        const rect = groupRef.current?.getBoundingClientRect?.() ?? null;
        store.setState(prev => ({ ...prev, popover: { open: true, anchor: groupRef.current, rect, sessionId: sessionId || null } }));
        void store.loadState(sessionId);
      };

      const presetSuffix = mode.armed && mode.qualityPreset !== 'balanced'
        ? ` · ${t(`preset.${mode.qualityPreset}`)}`
        : '';
      const label = `${t('shortTitle')}${presetSuffix}`;

      return h('div', {
        ref: groupRef,
        className: `af-composer-group${mode.armed ? ' is-armed' : ''}${isOpen ? ' is-open' : ''}${compact ? ' is-compact' : ''}`,
        'data-agent-factory-trigger': mode.armed ? 'armed' : 'off',
        onContextMenu: togglePopover,
      },
      h('button', {
        type: 'button',
        className: 'af-composer-main',
        title: t('pill.tooltip'),
        'aria-pressed': Boolean(mode.armed),
        onMouseDown: e => e.preventDefault(),
        onClick: toggleArmed,
      },
      h('span', { className: 'af-composer-icon-wrap' },
        h(FactoryGlyph, { size: 17 }),
        mode.armed ? h('span', { className: 'af-composer-corner-dot', 'aria-hidden': true }) : null),
      h('span', { className: 'af-composer-label' }, label)),
      h('button', {
        type: 'button',
        className: 'af-composer-caret',
        title: t('pill.settingsTooltip'),
        'aria-label': t('pill.settingsTooltip'),
        'aria-haspopup': 'dialog',
        'aria-expanded': isOpen,
        'aria-controls': isOpen ? POPOVER_ID : undefined,
        onMouseDown: e => e.preventDefault(),
        onClick: togglePopover,
      }, h(SmallIcon, { kind: 'chevronDown', size: 12 })));
    }

    function ComposerFactoryPopover({ store, openInRightbar, openFullPage, t }) {
      const snap = useStore(store);
      const pop = snap.popover;
      const popoverRef = useRef(null);
      const [showRoles, setShowRoles] = useState(false);
      const [showAdvancedRoles, setShowAdvancedRoles] = useState(false);

      const close = useCallback(() => {
        store.setState(prev => ({ ...prev, popover: { open: false, anchor: null, rect: null, sessionId: null } }));
      }, [store]);

      useEffect(() => {
        if (!pop.open) return;
        popoverRef.current?.focus?.();
        const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [pop.open, close]);

      if (!pop.open || !pop.rect) return null;

      const sid = pop.sessionId || '__default__';
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const mode = snap.sessionModes[sid] ?? snap.sessionModes.__default__ ?? {
        armed: false,
        qualityPreset: 'balanced',
        approvalMode: 'review',
        ambitionMode: null,
        limitMode: null,
        blueprintId: null,
        useWorktrees: true,
        budgetUsd: null,
        providerQuotaLimits: null,
        roleOverrides: {},
      };

      const effectiveLimitMode = mode.limitMode ?? snap.settings?.defaultLimitMode ?? 'none';
      const effectiveAmbitionMode = mode.ambitionMode ?? snap.settings?.defaultAmbitionMode ?? 'auto';

      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const w = Math.min(424, vw - 24);
      const left = Math.max(12, Math.min((pop.rect.right ?? pop.rect.left + 80) - w, vw - w - 12));
      const posStyle = pop.rect.top > 280
        ? { left: `${left}px`, bottom: `${Math.max(12, vh - pop.rect.top + 8)}px` }
        : { left: `${left}px`, top: `${Math.max(12, (pop.rect.bottom ?? pop.rect.top + 28) + 8)}px` };

      const patch = (p) => void store.updateSessionMode(pop.sessionId, p)
        .catch(err => store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error'));

      const roleOverrideCount = Object.keys(mode.roleOverrides ?? {}).length;

      const renderRoleRow = (role) => h('div', { key: role, className: 'af-field' },
        h('label', { className: 'af-label' }, `${ROLE_META[role]?.glyph ?? '◆'} ${t(`role.${role}`)}`),
        h(RouteSelector, {
          catalog: snap.catalog,
          value: mode.roleOverrides?.[role] ?? null,
          role,
          preset: mode.qualityPreset,
          quotaAware: snap.settings?.quotaAwareAutoRouting !== false,
          quotaGuardPercent: snap.settings?.quotaGuardPercent ?? 15,
          providerQuotaLimits: mode.providerQuotaLimits ?? snap.settings?.providerQuotaLimits,
          compact: true,
          onChange: (next) => {
            const nextOverrides = { ...(mode.roleOverrides ?? {}) };
            if (!next.provider && !next.model && next.reasoningEffort === 'auto') delete nextOverrides[role];
            else nextOverrides[role] = next;
            patch({ roleOverrides: nextOverrides });
          },
          t,
        }));

      return h(Fragment, null,
        h('div', { className: 'af-backdrop', 'data-window-drag-exclude': '', onClick: close }),
        h('div', { ref: popoverRef, tabIndex: -1, id: POPOVER_ID, role: 'dialog', 'aria-label': t('popover.title'), 'data-window-drag-exclude': '', className: 'af-popover', style: posStyle },
          h('div', { className: 'af-pop-head' },
            h('div', { style: { minWidth: 0 } },
              h('h3', { className: 'af-pop-title' }, h(FactoryGlyph, { size: 16 }), t('popover.title')),
              h('p', { className: 'af-pop-sub' }, t('popover.subtitle'))),
            h('div', { className: 'af-pop-tools' },
              h('button', {
                type: 'button', className: 'af-icon-btn', title: t('popover.openRightbar'), 'aria-label': t('popover.openRightbar'),
                onClick: () => { close(); openInRightbar(pop.sessionId); },
              }, h(SmallIcon, { kind: 'dock', size: 15 })),
              h('button', {
                type: 'button', className: 'af-icon-btn', title: t('popover.openStudio'), 'aria-label': t('popover.openStudio'),
                onClick: () => { close(); openFullPage(); },
              }, h(SmallIcon, { kind: 'expand', size: 14 })),
              h('button', {
                type: 'button', className: 'af-icon-btn', title: t('common.close'), 'aria-label': t('common.close'),
                onClick: close,
              }, h(SmallIcon, { kind: 'close', size: 15 })))),

          // Master Arm Switch
          h('div', { className: 'af-subpanel' },
            h('div', { className: 'af-toggle-row' },
              h('div', { className: 'af-toggle-main' },
                h('span', { className: 'af-toggle-title' }, t('popover.arm')),
                h('span', { className: 'af-toggle-hint' }, t('popover.armHint'))),
              h(Switch, {
                checked: Boolean(mode.armed),
                label: t('popover.arm'),
                onChange: armed => patch({ armed }),
              }))),

          // Ambition Depth (Авто / Обычный / Шедевр)
          h('div', { className: 'af-field' },
            h('span', { className: 'af-label' }, t('ambition.label')),
            h(Segmented, {
              value: effectiveAmbitionMode,
              full: true,
              options: [
                { value: 'auto', label: t('ambition.auto') },
                { value: 'standard', label: t('ambition.standard') },
                { value: 'masterpiece', label: t('ambition.masterpiece') },
              ],
              onChange: ambitionMode => patch({ armed: true, ambitionMode }),
            })),

          // Quality Preset
          h('div', { className: 'af-field' },
            h('span', { className: 'af-label' }, t('popover.preset')),
            h(Segmented, {
              value: mode.qualityPreset,
              full: true,
              options: [
                { value: 'fast', label: t('preset.fast') },
                { value: 'balanced', label: t('preset.balanced') },
                { value: 'max', label: t('preset.max') },
              ],
              onChange: qualityPreset => patch({ armed: true, qualityPreset }),
            })),

          // Approval Gate
          h('div', { className: 'af-field' },
            h('span', { className: 'af-label' }, t('popover.approval')),
            h(Segmented, {
              value: mode.approvalMode,
              full: true,
              options: [
                { value: 'review', label: t('popover.review') },
                { value: 'auto', label: t('popover.auto') },
              ],
              onChange: approvalMode => patch({ armed: true, approvalMode }),
            })),

          // Template Picker (localized RU/EN names)
          h('div', { className: 'af-field' },
            h('label', { className: 'af-label' }, t('popover.blueprint')),
            h('select', {
              className: 'af-select af-select-compact', value: mode.blueprintId || '',
              onChange: e => patch({ armed: true, blueprintId: e.target.value || null }),
            },
            h('option', { value: '' }, t('popover.autoSynth')),
            ...(snap.blueprints ?? []).map((bp) => {
              const loc = localizeBlueprint(bp, lang);
              return h('option', { key: bp.id, value: bp.id }, `${bp.builtIn ? '◈ ' : '★ '}${loc.name}`);
            }))),

          // Worktrees + 3-Tab Limit Mode Selector (Без лимитов / Квоты % / API $)
          h('div', { className: 'af-subpanel', style: { gap: 10 } },
            h('div', { className: 'af-toggle-row' },
              h('span', { className: 'af-toggle-title' }, t('popover.worktrees')),
              h(Switch, {
                checked: mode.useWorktrees !== false,
                label: t('popover.worktrees'),
                onChange: useWorktrees => patch({ useWorktrees }),
              })),
            h('div', { className: 'af-divider' }),
            h('div', { className: 'af-field' },
              h('span', { className: 'af-label' }, t('limit.modeLabel')),
              h(Segmented, {
                value: effectiveLimitMode,
                full: true,
                options: [
                  { value: 'none', label: t('limit.none') },
                  { value: 'quota', label: t('limit.quotaShort') },
                  { value: 'api-usd', label: t('limit.apiUsdShort') },
                ],
                onChange: limitMode => patch({ limitMode }),
              })),
            effectiveLimitMode === 'quota'
              ? h(ProviderQuotaLimitsEditor, {
                  providers: snap.catalog?.quotaProviders ?? [],
                  limits: mode.providerQuotaLimits ?? snap.settings?.providerQuotaLimits ?? {},
                  compact: true,
                  onChange: providerQuotaLimits => patch({ limitMode: 'quota', providerQuotaLimits }),
                  t,
                })
              : null,
            effectiveLimitMode === 'api-usd'
              ? h('div', { className: 'af-col', style: { gap: 6 } },
                  h('div', { className: 'af-row-between' },
                    h('label', { className: 'af-label' }, t('popover.budget')),
                    h('input', {
                      type: 'number', step: '1', min: '0', className: 'af-input',
                      style: { width: 96, height: 28, padding: '3px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
                      placeholder: String(snap.settings?.defaultBudgetUsd ?? 25),
                      value: mode.budgetUsd === 0 ? '0' : (mode.budgetUsd ?? ''),
                      onChange: e => patch({ limitMode: 'api-usd', budgetUsd: e.target.value !== '' ? Math.max(0, Number(e.target.value)) : null }),
                    })),
                  h('div', { className: 'af-field-hint' }, t('limit.apiNote')))
              : null),

          // Simple Mode (3 primary roles) + Collapsible Advanced Roles (8)
          h('div', { className: 'af-subpanel', style: { gap: showRoles ? 9 : 0 } },
            h('button', {
              type: 'button', className: 'af-row-between',
              style: { background: 'none', border: 0, color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', padding: 0, width: '100%', fontWeight: 500, fontSize: 12.5 },
              onClick: () => setShowRoles(v => !v),
            },
            h('span', { className: 'af-row', style: { gap: 6 } },
              h('span', null, t('popover.roleRouting')),
              roleOverrideCount > 0 ? h('span', { className: 'af-badge af-tone-accent' }, String(roleOverrideCount)) : null),
            h(SmallIcon, { kind: showRoles ? 'chevronDown' : 'chevronRight', size: 14 })),
            showRoles
              ? h('div', { className: 'af-col', style: { paddingTop: 4 } },
                  h('div', { className: 'af-toggle-hint' }, t('popover.roleRoutingHint')),
                  ...PRIMARY_ROLES.map(renderRoleRow),
                  h('button', {
                    type: 'button',
                    className: 'af-disclosure',
                    onClick: () => setShowAdvancedRoles(v => !v),
                  },
                  h(SmallIcon, { kind: showAdvancedRoles ? 'chevronDown' : 'chevronRight', size: 12 }),
                  tpl(t('popover.advancedRoles'), { n: ALL_ROLES.length })),
                  showAdvancedRoles ? ADVANCED_ROLES.map(renderRoleRow) : null)
              : null)));
    }

    // -------------------------------------------------------------------------
    // 2. Right Dock Panel Tab (`sidebar.right.pane.tab` + `tab.title`)
    // -------------------------------------------------------------------------

    function FactoryRightTab({ sessionId, store, onOpenFullPage, onOpenSession, onOpenInDsh, onSendToChat, t }) {
      const snap = useStore(store);
      useEffect(() => {
        if (sessionId) void store.loadState(sessionId);
      }, [sessionId]);

      // Strictly session-scoped so unrelated chats never bleed their active run here!
      const run = resolveRunForSession(snap, sessionId);

      if (!run) {
        return h('div', { className: 'af-shell' },
          h('div', { className: 'af-empty' },
            h(FactoryGlyph, { size: 28 }),
            h('div', { className: 'af-empty-title' }, t('empty.title')),
            h('div', { style: { fontSize: 12, lineHeight: 1.5, maxWidth: 280 } }, t('empty.sub')),
            h('button', { type: 'button', className: 'af-btn af-btn-primary', onClick: onOpenFullPage }, h(SmallIcon, { kind: 'expand', size: 14 }), t('popover.openStudio'))));
      }

      return h(FactoryRunWorkspace, {
        run,
        catalog: snap.catalog,
        store,
        fullScreen: false,
        onExpand: onOpenFullPage,
        onOpenSession,
        onOpenInDsh,
        onSendToChat,
        t,
      });
    }

    function FactoryTabTitle({ sessionId, store, t }) {
      const snap = useStore(store);
      const run = resolveRunForSession(snap, sessionId ?? store.activeSessionId);
      const isLive = run && ['running', 'planning', 'awaiting-approval', 'waiting-user'].includes(run.status);
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        isLive ? h('span', { className: 'af-trigger-dot' }) : h(FactoryGlyph, { size: 15 }),
        h('span', null, t('shortTitle')));
    }

    // -------------------------------------------------------------------------
    // 3. Full-Screen Agent Factory Studio (`main` + `sidebar.panellist`)
    // -------------------------------------------------------------------------

    function FactoryStudioPage({ store, onOpenSession, onOpenInDsh, onSendToChat, t }) {
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const snap = useStore(store);
      const activeRun = snap.activeRunId ? snap.runsById[snap.activeRunId] : null;
      const hasLiveRun = Boolean(activeRun && LIVE_RUN_STATUSES.has(activeRun.status));

      // Default to inviting Launchpad whenever no live run is active (even if past completed runs exist!)
      const [section, setSection] = useState(() => (hasLiveRun ? 'live' : 'launchpad'));
      const [launchPrefill, setLaunchPrefill] = useState(null);
      const userNavigatedRef = useRef(false);

      useEffect(() => {
        if (hasLiveRun && !userNavigatedRef.current && section === 'launchpad') {
          setSection('live');
        }
      }, [hasLiveRun, section]);

      const selectSection = (next) => {
        userNavigatedRef.current = true;
        setSection(next);
      };

      const openRunInLive = async (runId) => {
        try {
          await store.loadRun(runId, true);
          selectSection('live');
        } catch (err) {
          store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error');
        }
      };

      const repeatFromRun = (item) => {
        const full = (item?.id && snap.runsById?.[item.id]) ? snap.runsById[item.id] : item;
        setLaunchPrefill({
          objective: full?.objective || item.objective || item.shortTitle || item.title || '',
          ambitionMode: full?.ambitionMode || item.ambitionMode || 'auto',
          blueprintId: full?.blueprintId ?? item.blueprintId ?? '',
          qualityPreset: full?.qualityPreset || item.qualityPreset || undefined,
          approvalMode: full?.approvalMode || item.approvalMode || undefined,
          limitMode: full?.limitMode || item.limitMode || undefined,
          budgetUsd: full?.budgetUsd ?? undefined,
          maxTokens: full?.maxTokens ?? undefined,
          providerQuotaLimits: full?.providerQuotaLimits ?? undefined,
          roleOverrides: full?.sessionOverrides?.roleOverrides ?? undefined,
          targetWorkspaceRoot: full?.targetWorkspaceRoot ?? undefined,
          useWorktrees: typeof full?.useWorktrees === 'boolean' ? full.useWorktrees : undefined,
          nonce: Date.now(),
        });
        selectSection('launchpad');
        store.showToast(t('runs.prefilledToast'), 'info');
      };

      const launchTemplateInStudio = (bp) => {
        setLaunchPrefill({
          blueprintId: bp.id,
          ambitionMode: bp.recommendedAmbition || 'auto',
          nonce: Date.now(),
        });
        selectSection('launchpad');
      };

      const savedTemplates = (snap.blueprints ?? []).filter(b => !b.builtIn);
      const builtinTemplates = (snap.blueprints ?? []).filter(b => b.builtIn);

      return h('div', { className: 'af-shell' },
        // Top Studio Header with macOS Darwin `--dsh-frame-top-clearance`, 4 clean sections & `+ Новая фабрика`
        h('div', { className: 'af-header af-studio-header' },
          h('div', { className: 'af-header-top' },
            h('div', { className: 'af-title-group' },
              h(FactoryGlyph, { size: 18 }),
              h('span', { style: { fontSize: 15, fontWeight: 600 } }, t('panel.label')),
              !snap.streamConnected
                ? h('span', {
                    className: 'af-qdot af-qdot-warn',
                    title: t('studio.offline'),
                    'aria-label': t('studio.offline'),
                  })
                : null),
            h('div', { className: 'af-actions' },
              h('div', { className: 'af-tabs' },
                ['live', 'history', 'blueprints'].map(id =>
                  h('button', {
                    key: id, type: 'button',
                    className: `af-tab${section === id ? ' is-active' : ''}`,
                    style: { display: 'inline-flex', alignItems: 'center', gap: 5 },
                    onClick: () => selectSection(id),
                  },
                  id === 'live' && hasLiveRun ? h('span', { className: 'af-trigger-dot' }) : null,
                  t(`studio.${id}`)))),
              h('button', {
                type: 'button',
                className: `af-btn af-btn-sm${section === 'launchpad' ? ' af-btn-primary' : ''}`,
                onClick: () => {
                  setLaunchPrefill({
                    objective: '',
                    blueprintId: '',
                    ambitionMode: snap.settings?.defaultAmbitionMode || 'auto',
                    resetToDefaults: true,
                    nonce: Date.now(),
                  });
                  selectSection('launchpad');
                },
              }, h(SmallIcon, { kind: 'plus', size: 13 }), t('studio.newRun'))))),

        section === 'launchpad'
          ? h(FactoryLaunchpad, {
              store,
              snap,
              prefill: launchPrefill,
              onConsumedPrefill: () => setLaunchPrefill(null),
              onLaunched: () => selectSection('live'),
              onOpenRun: openRunInLive,
              t,
            })
          : section === 'live'
            ? (activeRun
                ? h(FactoryRunWorkspace, {
                    run: activeRun,
                    catalog: snap.catalog,
                    store,
                    fullScreen: true,
                    onOpenSession,
                    onOpenInDsh,
                    onSendToChat,
                    t,
                  })
                : h(FactoryLaunchpad, {
                    store,
                    snap,
                    prefill: launchPrefill,
                    onConsumedPrefill: () => setLaunchPrefill(null),
                    onLaunched: () => selectSection('live'),
                    onOpenRun: openRunInLive,
                    t,
                  }))
            : section === 'history'
              ? h(FactoryRunsHub, {
                  snap,
                  store,
                  onOpenRun: openRunInLive,
                  onRepeatRun: repeatFromRun,
                  onOpenInDsh,
                  onSendToChat,
                  t,
                })
              : h('div', { className: 'af-scroll' },
                  // Saved user templates
                  savedTemplates.length > 0
                    ? h(Fragment, null,
                        h('div', { className: 'af-card-title' }, t('bp.saved')),
                        h('div', { className: 'af-bp-grid' },
                          ...savedTemplates.map((bp) => {
                            const loc = localizeBlueprint(bp, lang);
                            return h('div', { key: bp.id, className: 'af-bp-card' },
                              h('div', { className: 'af-col', style: { gap: 6 } },
                                h('div', { className: 'af-row', style: { gap: 8 } },
                                  h('span', { className: 'af-bp-icon' }, h(SmallIcon, { kind: 'star', size: 15 })),
                                  h('strong', { style: { fontSize: 13.5 } }, loc.name)),
                                loc.description ? h('div', { className: 'af-field-hint', style: { lineHeight: 1.48 } }, loc.description) : null),
                              h('div', { className: 'af-row-wrap', style: { gap: 6, paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                                h('button', {
                                  type: 'button', className: 'af-btn af-btn-sm af-btn-primary',
                                  onClick: () => launchTemplateInStudio(bp),
                                }, t('bp.launchInStudio')),
                                h('button', {
                                  type: 'button', className: 'af-btn af-btn-sm',
                                  onClick: () => void store.updateSessionMode(store.activeSessionId, { armed: true, blueprintId: bp.id })
                                    .then(() => store.showToast(tpl(t('bp.selectedToast'), { name: loc.name }), 'success'))
                                    .catch(err => store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error')),
                                }, t('bp.use')),
                                h('button', {
                                  type: 'button', className: 'af-btn af-btn-sm af-btn-danger',
                                  onClick: () => void store.deleteBlueprint(bp.id)
                                    .then(() => store.showToast(t('bp.deletedToast'), 'info'))
                                    .catch(err => store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error')),
                                }, t('bp.delete'))));
                          })))
                    : null,

                  // All 8 Localized Built-in Templates Gallery
                  h('div', { className: 'af-card-title', style: { marginTop: savedTemplates.length > 0 ? 8 : 0 } }, t('bp.builtin')),
                  h('div', { className: 'af-bp-grid' },
                    ...builtinTemplates.map((bp) => {
                      const loc = localizeBlueprint(bp, lang);
                      const stageCount = bp.graphTemplate?.nodes?.length ?? 0;
                      return h('div', { key: bp.id, className: 'af-bp-card' },
                        h('div', { className: 'af-col', style: { gap: 8 } },
                          h('div', { className: 'af-row-between', style: { alignItems: 'flex-start', gap: 8 } },
                            h('div', { className: 'af-row', style: { gap: 9, alignItems: 'center', minWidth: 0 } },
                              h('span', { className: 'af-bp-icon' }, h(SmallIcon, { kind: bp.icon || 'layers', size: 15 })),
                              h('strong', { style: { fontSize: 13.5, lineHeight: 1.35 } }, loc.name)),
                            bp.recommendedAmbition
                              ? h('span', { className: 'af-badge af-tone-accent' }, t(`ambition.${bp.recommendedAmbition}`))
                              : null),
                          h('div', { style: { fontSize: 12, lineHeight: 1.48, color: 'var(--dsw-alias-label-secondary)' } }, loc.description),
                          loc.bestFor
                            ? h('div', { className: 'af-explain-item' },
                                h('strong', null, t('bp.bestFor')),
                                h('span', null, loc.bestFor))
                            : null,
                          loc.deliverables
                            ? h('div', { className: 'af-explain-item' },
                                h('strong', null, t('bp.deliverables')),
                                h('span', null, loc.deliverables))
                            : null,
                          h('div', { className: 'af-row-wrap', style: { gap: 5 } },
                            stageCount > 0 ? h('span', { className: 'af-badge af-tone-neutral' }, tpl(t('bp.stagesCount'), { n: stageCount })) : null,
                            bp.supportsMasterpieceExpansion
                              ? h('span', { className: 'af-badge af-tone-info' }, `✦ ${t('bp.masterpieceReady')}`)
                              : null)),
                        h('div', { className: 'af-row-wrap', style: { gap: 6, paddingTop: 8, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                          h('button', {
                            type: 'button', className: 'af-btn af-btn-sm af-btn-primary',
                            onClick: () => launchTemplateInStudio(bp),
                          }, h(SmallIcon, { kind: 'sparkles', size: 12 }), t('bp.launchInStudio')),
                          h('button', {
                            type: 'button', className: 'af-btn af-btn-sm',
                            onClick: () => void store.updateSessionMode(store.activeSessionId, { armed: true, blueprintId: bp.id })
                              .then(() => store.showToast(tpl(t('bp.selectedToast'), { name: loc.name }), 'success'))
                              .catch(err => store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error')),
                          }, t('bp.use'))));
                    }))));
    }

    // -------------------------------------------------------------------------
    // 4. Session Header Trigger & Composer Dock Live Status Pill
    // -------------------------------------------------------------------------

    function SessionHeaderTrigger({ sessionId, store, openInRightbar, t }) {
      const snap = useStore(store);
      const run = resolveRunForSession(snap, sessionId);
      const isLive = run && ['planning', 'awaiting-approval', 'running', 'waiting-user'].includes(run.status);
      const prog = run ? computeLiveProgress(run) : null;
      const counter = isLive && prog && (prog.totalWorkers || prog.totalNodes) > 0
        ? `${prog.completedWorkers}/${prog.totalWorkers || prog.totalNodes}`
        : null;
      return h('button', {
        type: 'button',
        className: `af-header-trigger${isLive ? ' is-live' : ''}`,
        title: t('title'),
        'aria-label': t('title'),
        onClick: () => openInRightbar(sessionId),
      },
      h(FactoryGlyph, { size: 16 }),
      counter ? h('span', null, counter) : null);
    }

    function ComposerDockPill({ sessionId, store, openInRightbar, t }) {
      const snap = useStore(store);
      const run = resolveRunForSession(snap, sessionId);
      if (!run || !['planning', 'awaiting-approval', 'running', 'paused', 'waiting-user'].includes(run.status)) return null;
      const prog = computeLiveProgress(run);
      const pctSuffix = run.status === 'running' || run.status === 'planning' ? ` · ${prog.percent}%` : '';
      return h('button', {
        type: 'button',
        className: 'af-dock-pill is-live',
        onClick: () => openInRightbar(sessionId),
      },
      h('span', { className: 'af-trigger-dot' }),
      `${t('shortTitle')} · ${statusLabel(run.status, t, prog.activeNodes)}${pctSuffix}`);
    }

