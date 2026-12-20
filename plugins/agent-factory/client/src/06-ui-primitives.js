    // -------------------------------------------------------------------------
    // Crisp SVG Icons (inherit `currentColor`)
    // -------------------------------------------------------------------------

    function FactoryGlyph({ size = 16, className }) {
      return h('svg', {
        width: size, height: size, className, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('rect', { x: 3, y: 3, width: 6.5, height: 6.5, rx: 2 }),
      h('rect', { x: 14.5, y: 3, width: 6.5, height: 6.5, rx: 2 }),
      h('rect', { x: 14.5, y: 14.5, width: 6.5, height: 6.5, rx: 2 }),
      h('path', { d: 'M9.5 6.25h5' }),
      h('path', { d: 'M6.25 9.5v4.5a3.75 3.75 0 0 0 3.75 3.75h4.5' }));
    }

    function SmallIcon({ kind, size = 14 }) {
      const common = {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      };
      switch (kind) {
        case 'dock':
          return h('svg', common, h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }), h('path', { d: 'M14 4v16' }));
        case 'expand':
          return h('svg', common, h('path', { d: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7' }));
        case 'close':
          return h('svg', common, h('path', { d: 'M18 6 6 18M6 6l12 12' }));
        case 'chevronDown':
          return h('svg', common, h('path', { d: 'm6 9 6 6 6-6' }));
        case 'chevronRight':
          return h('svg', common, h('path', { d: 'm9 6 6 6-6 6' }));
        case 'play':
          return h('svg', common, h('polygon', { points: '6 4 20 12 6 20 6 4' }));
        case 'pause':
          return h('svg', common, h('rect', { x: 6, y: 4, width: 4, height: 16, rx: 1 }), h('rect', { x: 14, y: 4, width: 4, height: 16, rx: 1 }));
        case 'stop':
          return h('svg', common, h('rect', { x: 5, y: 5, width: 14, height: 14, rx: 2 }));
        case 'star':
          return h('svg', common, h('polygon', { points: '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2' }));
        case 'plus':
          return h('svg', common, h('path', { d: 'M12 5v14M5 12h14' }));
        case 'minus':
          return h('svg', common, h('path', { d: 'M5 12h14' }));
        case 'fit':
          return h('svg', common, h('path', { d: 'M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3' }));
        case 'reset':
          return h('svg', common, h('path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }), h('path', { d: 'M3 3v5h5' }));
        case 'sliders':
          return h('svg', common, h('line', { x1: 4, y1: 6, x2: 20, y2: 6 }), h('line', { x1: 4, y1: 12, x2: 20, y2: 12 }), h('line', { x1: 4, y1: 18, x2: 20, y2: 18 }), h('circle', { cx: 9, cy: 6, r: 2 }), h('circle', { cx: 15, cy: 12, r: 2 }), h('circle', { cx: 11, cy: 18, r: 2 }));
        case 'alert':
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 9 }), h('line', { x1: 12, y1: 8, x2: 12, y2: 12 }), h('line', { x1: 12, y1: 16, x2: 12.01, y2: 16 }));
        case 'check':
          return h('svg', common, h('polyline', { points: '20 6 9 17 4 12' }));
        case 'sparkles':
          return h('svg', common, h('path', { d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z' }), h('path', { d: 'M19 3v3M17.5 4.5h3M5 17v3M3.5 18.5h3' }));
        case 'layers':
          return h('svg', common, h('polygon', { points: '12 2 2 7 12 12 22 7 12 2' }), h('polyline', { points: '2 12 12 17 22 12' }), h('polyline', { points: '2 17 12 22 22 17' }));
        case 'search':
          return h('svg', common, h('circle', { cx: 11, cy: 11, r: 7 }), h('path', { d: 'm20 20-3.5-3.5' }));
        case 'database':
          return h('svg', common, h('ellipse', { cx: 12, cy: 5, rx: 8, ry: 3 }), h('path', { d: 'M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5' }), h('path', { d: 'M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3' }));
        case 'shield':
          return h('svg', common, h('path', { d: 'M12 3l7 3v5c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-3z' }));
        case 'palette':
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 9 }), h('circle', { cx: 9, cy: 9.5, r: 1.2, fill: 'currentColor' }), h('circle', { cx: 14.5, cy: 8.5, r: 1.2, fill: 'currentColor' }), h('circle', { cx: 16, cy: 13.5, r: 1.2, fill: 'currentColor' }));
        case 'flame':
          return h('svg', common, h('path', { d: 'M12 2c2.5 3.5 6 6.2 6 11a6 6 0 1 1-12 0c0-2.5 1.3-4.6 3-6.5.2 1.7 1.2 2.7 2.5 3C11.1 7 11.4 4.5 12 2z' }));
        case 'compass':
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 9 }), h('polygon', { points: '16 8 13.5 13.5 8 16 10.5 10.5 16 8' }));
        case 'file':
          return h('svg', common, h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }), h('polyline', { points: '14 2 14 8 20 8' }));
        case 'copy':
          return h('svg', common, h('rect', { x: 9, y: 9, width: 13, height: 13, rx: 2 }), h('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }));
        case 'external':
          return h('svg', common, h('path', { d: 'M14 3h7v7M10 14 21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5' }));
        case 'send':
          return h('svg', common, h('path', { d: 'M22 2 11 13' }), h('polygon', { points: '22 2 15 22 11 13 2 9 22 2' }));
        case 'eye':
          return h('svg', common, h('path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z' }), h('circle', { cx: 12, cy: 12, r: 3 }));
        case 'target':
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 8 }), h('circle', { cx: 12, cy: 12, r: 3 }), h('path', { d: 'M12 2v3M12 19v3M2 12h3M19 12h3' }));
        case 'brain':
          return h('svg', common, h('path', { d: 'M9 4a3 3 0 0 0-3 3v1a2.5 2.5 0 0 0 0 5v1a3 3 0 0 0 3 3h1V4H9z' }), h('path', { d: 'M15 4a3 3 0 0 1 3 3v1a2.5 2.5 0 0 1 0 5v1a3 3 0 0 1-3 3h-1V4h1z' }));
        default:
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 4 }));
      }
    }

    /** Large 36x36 animated morphing run control button (Play <-> Pause or Stop). */
    function MorphControlButton({ kind, paused = false, disabled = false, title, onClick }) {
      const isPlayPause = kind === 'play-pause';
      const cls = `af-morph-btn${isPlayPause && paused ? ' is-resume' : ''}${kind === 'stop' ? ' is-stop' : ''}`;
      return h('button', {
        type: 'button',
        className: cls,
        disabled,
        title,
        'aria-label': title,
        'data-af-morph': isPlayPause ? (paused ? 'play' : 'pause') : 'stop',
        onClick,
      },
      isPlayPause
        ? h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'currentColor', className: 'af-morph-svg', 'aria-hidden': true },
            h('g', { className: `af-morph-layer ${paused ? 'is-hidden-ccw' : 'is-shown'}` },
              h('rect', { x: 5.5, y: 4.5, width: 4.4, height: 15, rx: 1.6 }),
              h('rect', { x: 14.1, y: 4.5, width: 4.4, height: 15, rx: 1.6 })),
            h('g', { className: `af-morph-layer ${paused ? 'is-shown' : 'is-hidden-cw'}` },
              h('path', { d: 'M7.5 5.1c0-1.1 1.2-1.8 2.2-1.2l9.8 6.9c.8.55.8 1.85 0 2.4l-9.8 6.9c-1 .6-2.2-.1-2.2-1.2V5.1z' })))
        : h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'currentColor', className: 'af-morph-svg', 'aria-hidden': true },
            h('rect', { x: 4.5, y: 4.5, width: 15, height: 15, rx: 3.4 })));
    }

    function Switch({ checked, disabled, label, onChange }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': Boolean(checked),
        'aria-label': label,
        className: 'af-switch',
        'data-on': checked ? 'true' : 'false',
        disabled,
        onClick: (e) => {
          e.stopPropagation();
          onChange(!checked);
        },
      }, h('span', { className: 'af-switch-knob' }));
    }

    function Segmented({ value, options, full = false, disabled = false, onChange }) {
      return h('div', { className: `af-seg${full ? ' af-seg-full' : ''}`, role: 'tablist' },
        ...options.map(opt => h('button', {
          key: opt.value,
          type: 'button',
          role: 'tab',
          'aria-selected': value === opt.value,
          className: 'af-seg-btn',
          'data-active': value === opt.value ? 'true' : 'false',
          disabled,
          onClick: () => { if (value !== opt.value) onChange(opt.value); },
        }, opt.label)));
    }

    // -------------------------------------------------------------------------
    // Reactive Store with Single-Flight Sync, Remote events & Session Scoping
    // -------------------------------------------------------------------------


    // -------------------------------------------------------------------------
    // Grouped Effortless Model Picker (`RouteSelector`) with Benchmark Insights
    // -------------------------------------------------------------------------

    function RouteSelector({
      catalog,
      value,
      onChange,
      t,
      compact = false,
      role = null,
      preset = 'balanced',
      quotaAware = true,
      quotaGuardPercent = 15,
      providerQuotaLimits = null,
      showPreview = true,
      allowAuto = true,
    }) {
      const providers = catalog?.providers ?? [];
      const allModels = catalog?.models ?? [];
      const curProvider = value?.provider || '';
      const curModel = value?.model || '';
      const curEffort = value?.reasoningEffort || 'auto';
      const combinedVal = curProvider && curModel ? `${curProvider}${MODEL_VALUE_SEP}${curModel}` : '';

      const selectedModel = useMemo(
        () => allModels.find(m => m.provider === curProvider && m.id === curModel) ?? null,
        [allModels, curProvider, curModel],
      );

      const supportedEfforts = useMemo(
        () => (Array.isArray(selectedModel?.efforts) ? selectedModel.efforts.map(e => e.id).filter(Boolean) : []),
        [selectedModel],
      );

      const hasKnownModel = Boolean(selectedModel);
      const isCustomMissing = Boolean(combinedVal && !hasKnownModel);

      const autoPreview = useMemo(() => {
        if (combinedVal || !role || !showPreview || !allowAuto) return null;
        return predictAutoRoute(catalog, role, { preset, quotaAware, quotaGuardPercent, providerQuotaLimits });
      }, [combinedVal, role, showPreview, allowAuto, catalog, preset, quotaAware, quotaGuardPercent, providerQuotaLimits]);

      const handleModelSelect = (e) => {
        const raw = e.target.value;
        if (!raw) {
          onChange({ provider: '', model: '', reasoningEffort: 'auto', transport: 'auto' });
          return;
        }
        const [provId, ...rest] = raw.split(MODEL_VALUE_SEP);
        const modelId = rest.join(MODEL_VALUE_SEP);
        const modelEntry = allModels.find(m => m.provider === provId && m.id === modelId);
        const nextSupported = (modelEntry?.efforts ?? []).map(ef => ef.id);
        // Never leak a stale invalid effort across model switches!
        let nextEffort = 'auto';
        if (nextSupported.length > 0) {
          if (curEffort !== 'auto' && nextSupported.includes(curEffort)) {
            nextEffort = curEffort;
          } else {
            nextEffort = modelEntry?.defaultEffort && nextSupported.includes(modelEntry.defaultEffort)
              ? modelEntry.defaultEffort
              : 'auto';
          }
        }
        onChange({
          provider: provId,
          model: modelId,
          reasoningEffort: nextEffort,
          transport: modelEntry?.transportKind ?? 'auto',
        });
      };

      const handleEffortChange = (e) => {
        onChange({
          provider: curProvider,
          model: curModel,
          reasoningEffort: e.target.value,
          transport: value?.transport ?? selectedModel?.transportKind ?? 'auto',
        });
      };

      const formatProviderGroupLabel = (p) => {
        const parts = [['external-cli', 'external-subagent'].includes(p.transportKind) ? 'CLI' : 'API'];
        if (p.quota?.status === 'ok' && typeof p.quota.remainingPercent === 'number') {
          parts.push(tpl(t('common.leftShort'), { pct: Math.round(p.quota.remainingPercent) }));
        } else if (p.quota?.balanceText) {
          parts.push(p.quota.balanceText);
        }
        return `${p.name} (${parts.join(' · ')})`;
      };

      const formatModelOption = (m) => {
        const parts = [m.name || m.id];
        const bench = formatModelBenchTag(m, t);
        if (bench) parts.push(bench);
        parts.push(['external-cli', 'external-subagent'].includes(m.transportKind) ? 'CLI' : 'API');
        if (m.quota?.status === 'ok' && typeof m.quota.remainingPercent === 'number') {
          parts.push(tpl(t('common.leftShort'), { pct: Math.round(m.quota.remainingPercent) }));
        } else if (m.quota?.balanceText) {
          parts.push(m.quota.balanceText);
        }
        return parts.join(' · ');
      };

      const selCls = compact ? 'af-select af-select-compact' : 'af-select';
      const showEffortSelect = supportedEfforts.length > 0;
      const safeEffortValue = (curEffort === 'auto' || supportedEfforts.includes(curEffort)) ? curEffort : 'auto';

      return h('div', { className: 'af-field', style: { gap: 4 } },
        h('div', { className: showEffortSelect ? 'af-route-grid' : '' },
          h('select', {
            className: selCls,
            value: combinedVal,
            onChange: handleModelSelect,
            'aria-label': t('inspector.route'),
          },
          allowAuto ? h('option', { value: '' }, t('common.inherit')) : (!combinedVal ? h('option', { value: '', disabled: true }, t('inspector.route')) : null),
          isCustomMissing
            ? h('option', { value: combinedVal }, `${curModel} (${curProvider})`)
            : null,
          ...providers.filter(p => (p.models?.length ?? 0) > 0).map(p =>
            h('optgroup', { key: p.id, label: formatProviderGroupLabel(p) },
              ...p.models.map(m =>
                h('option', { key: `${p.id}:${m.id}`, value: `${p.id}${MODEL_VALUE_SEP}${m.id}` }, formatModelOption(m)))))),
          showEffortSelect
            ? h('select', {
                className: selCls,
                style: { minWidth: 96 },
                value: safeEffortValue,
                onChange: handleEffortChange,
                'aria-label': t('common.effortAuto'),
              },
              h('option', { value: 'auto' }, t('common.effortAuto')),
              ...supportedEfforts.filter(id => id !== 'auto').map(id => h('option', { key: id, value: id }, id)))
            : null),
        autoPreview
          ? h('span', { className: 'af-field-hint' }, tpl(t('common.autoPickPreview'), {
              model: autoPreview.model.name || autoPreview.model.id,
              effort: autoPreview.effort ? ` · ${autoPreview.effort}` : '',
              reason: [
                `${t(`bench.${autoPreview.topDim}`)} ${autoPreview.topVal}`,
                autoPreview.remainingPercent !== null ? tpl(t('common.leftShort'), { pct: Math.round(autoPreview.remainingPercent) }) : null,
              ].filter(Boolean).join(', '),
            }))
          : null);
    }

    // -------------------------------------------------------------------------
    // Inline Limits Editor (shared by Run Header + Quick Launch + Settings)
    // -------------------------------------------------------------------------

    function ProviderQuotaLimitsEditor({ providers, limits, onChange, t, compact = false }) {
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const now = Date.now();
      const map = limits && typeof limits === 'object' ? limits : {};

      if (!providers || providers.length === 0) {
        return h('div', { className: 'af-field-hint' }, t('limit.quotaEmpty'));
      }

      const updateOne = (id, patch) => {
        const cur = map[id] ?? { maxDeltaPercent: 100, window: 'weekly', minRemainingPercent: 10 };
        const nextEntry = { ...cur, ...patch };
        const next = { ...map, [id]: nextEntry };
        if (nextEntry.maxDeltaPercent === 100 && nextEntry.minRemainingPercent === 10 && nextEntry.window === 'weekly') {
          delete next[id];
        }
        onChange(next);
      };

      return h('div', { className: 'af-col', style: { gap: 6 } },
        ...providers.map((qp) => {
          const cur = map[qp.id] ?? { maxDeltaPercent: 100, window: 'weekly', minRemainingPercent: 10 };
          const dotCls = qp.tone === 'critical' ? 'af-qdot-critical'
            : qp.tone === 'warn' ? 'af-qdot-warn'
            : qp.status === 'ok' ? 'af-qdot-ok' : '';
          const winChips = (qp.windows ?? []).slice(0, 3).map((w) => {
            const pct = typeof w.remainingPercent === 'number' ? `${Math.round(w.remainingPercent)}%` : '—';
            const wLabel = w.window === 'fiveHour'
              ? (lang === 'ru' ? '5ч' : '5h')
              : w.window === 'weekly'
                ? (lang === 'ru' ? 'нед' : 'wk')
                : (w.label || w.window);
            const reset = formatResetCountdown(w.nextResetTime, lang, now);
            return `${wLabel}: ${pct}${reset ? ` (${reset})` : ''}`;
          });
          const fallbackStat = winChips.length === 0
            ? (typeof qp.remainingPercent === 'number' ? `${Math.round(qp.remainingPercent)}%` : (qp.balanceText || ''))
            : '';

          return h('div', { key: qp.id, className: 'af-quota-row' },
            h('div', { className: 'af-row-between', style: { flexWrap: 'wrap' } },
              h('span', { className: 'af-row', style: { gap: 6, fontWeight: 500, fontSize: 12 } },
                h('span', { className: `af-qdot ${dotCls}` }),
                h('span', null, qp.name || qp.id)),
              h('span', { className: 'af-field-hint', style: { fontVariantNumeric: 'tabular-nums' } },
                winChips.length > 0 ? winChips.join(' · ') : fallbackStat)),
            h('div', { className: 'af-quota-controls' },
              h('select', {
                className: 'af-select af-select-compact',
                value: String(cur.maxDeltaPercent ?? 100),
                'aria-label': t('limit.maxSpend'),
                onChange: e => updateOne(qp.id, { maxDeltaPercent: Number(e.target.value) }),
              },
              h('option', { value: '100' }, t('limit.preset.unlimited')),
              h('option', { value: '50' }, `${t('limit.maxSpend')}: 50%`),
              h('option', { value: '25' }, `${t('limit.maxSpend')}: 25%`),
              h('option', { value: '20' }, `${t('limit.maxSpend')}: 20%`),
              h('option', { value: '10' }, `${t('limit.maxSpend')}: 10%`),
              h('option', { value: '0' }, t('limit.preset.block'))),
              !compact
                ? h('select', {
                    className: 'af-select af-select-compact',
                    value: cur.window || 'weekly',
                    'aria-label': t('limit.window'),
                    onChange: e => updateOne(qp.id, { window: e.target.value }),
                  },
                  h('option', { value: 'weekly' }, t('limit.window.weekly')),
                  h('option', { value: 'fiveHour' }, t('limit.window.fiveHour')),
                  h('option', { value: 'daily' }, t('limit.window.daily')),
                  h('option', { value: 'any' }, t('limit.window.any')))
                : null,
              !compact
                ? h('input', {
                    type: 'number', min: 0, max: 80, step: 5,
                    className: 'af-input',
                    style: { height: 29, padding: '2px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
                    title: t('limit.minFloor'),
                    'aria-label': t('limit.minFloor'),
                    value: cur.minRemainingPercent ?? 10,
                    onChange: e => updateOne(qp.id, { minRemainingPercent: Math.max(0, Math.min(80, Number(e.target.value) || 0)) }),
                  })
                : null));
        }));
    }

    // -------------------------------------------------------------------------
    // Live Planning Canvas Card (shown during `planning` / replan overlay)
    // -------------------------------------------------------------------------

    function PlanningCanvasCard({ run, liveProgress, floating = false, onStop, stopping, t }) {
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const pp = run?.planProgress ?? {};
      const stageId = pp.stage || 'inspecting_workspace';
      const activeIdx = Math.max(0, PLAN_STAGES.findIndex(s => s.id === stageId));
      const pct = Math.max(5, Math.min(100, Number(pp.percent ?? liveProgress?.percent ?? 15)));
      const etaText = formatEtaRange(liveProgress, lang, run?.status ?? 'planning');
      const plannerModel = pp.plannerRoute?.model || pp.plannerRoute?.provider || '';
      const domainId = typeof pp?.taskDomain === 'string' ? pp.taskDomain : pp?.taskDomain?.primary;
      const domainKey = domainId && VALID_DOMAINS.has(domainId) ? `domain.${domainId}` : null;

      return h('div', { className: floating ? 'af-plan-floating' : 'af-plan-overlay' },
        h('div', { className: 'af-plan-card' },
          h('div', { className: 'af-row-between' },
            h('div', { className: 'af-row', style: { gap: 8 } },
              h('span', { className: 'af-trigger-dot' }),
              h('span', { style: { fontWeight: 600, fontSize: 13 } },
                floating ? t('plan.replanningTitle') : t('plan.designingTitle'))),
            h('button', {
              type: 'button',
              className: 'af-btn af-btn-sm af-btn-danger',
              disabled: stopping,
              onClick: onStop,
            }, h(SmallIcon, { kind: 'stop', size: 12 }), t('controls.stop'))),

          h('div', { className: 'af-plan-steps' },
            ...PLAN_STAGES.map((st, idx) => {
              const isDone = stageId === 'ready' || idx < activeIdx;
              const isActive = !isDone && idx === activeIdx;
              return h('div', {
                key: st.id,
                className: `af-plan-step${isDone ? ' is-done' : ''}${isActive ? ' is-active' : ''}`,
              },
              h('span', { style: { fontWeight: 600 } }, isDone ? '✓' : `${idx + 1}`),
              h('span', null, t(st.key)));
            })),

          h('div', { className: 'af-progress-strip' },
            h('div', { className: 'af-meter' },
              h('div', { className: 'af-meter-fill', style: { width: `${pct}%` } })),
            h('span', null, `${pct}% · ${fmtDuration(liveProgress?.elapsedMs ?? 0, lang)}${etaText ? ` · ${etaText}` : ''}`)),

          h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 6 } },
            h('span', { className: 'af-field-hint' }, pp.message || ''),
            h('div', { className: 'af-row', style: { gap: 5 } },
              domainKey ? h('span', { className: 'af-badge af-tone-accent' }, t(domainKey)) : null,
              plannerModel ? h('span', { className: 'af-badge af-tone-neutral' }, truncate(plannerModel, 24)) : null))));
    }

    // -------------------------------------------------------------------------
    // v0.7.0 Controlled Accordion, Multiline AutoTextarea, Shared Preview,
    // Unified StageRouteEditor, UpcomingLineupDrawer & HITL Queue
    // -------------------------------------------------------------------------

    function CollapsibleSection({ title, badge = null, defaultOpen = false, bodyStyle = null, children }) {
      const [open, setOpen] = useState(Boolean(defaultOpen));
      return h('div', { className: 'af-acc' },
        h('button', {
          type: 'button',
          className: 'af-acc-head',
          'aria-expanded': open,
          onClick: () => setOpen(v => !v),
        },
        h('span', { className: 'af-row', style: { gap: 6, minWidth: 0 } },
          h(SmallIcon, { kind: open ? 'chevronDown' : 'chevronRight', size: 12 }),
          h('span', null, title)),
        badge !== null && badge !== undefined
          ? (typeof badge === 'string' || typeof badge === 'number'
              ? h('span', { className: 'af-badge af-tone-neutral' }, String(badge))
              : badge)
          : null),
        open ? h('div', { className: 'af-acc-body', style: bodyStyle || undefined }, children) : null);
    }

    function AutoTextarea({
      id = null,
      value,
      onChange,
      onSubmit = null,
      placeholder = '',
      rows = 2,
      disabled = false,
      ariaLabel = null,
      style = null,
    }) {
      const ref = useRef(null);
      useEffect(() => {
        const el = ref.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.max(48, Math.min(220, el.scrollHeight || 56))}px`;
      }, [value]);
      return h('textarea', {
        ref,
        id: id || undefined,
        className: 'af-auto-ta',
        rows,
        disabled,
        value: value ?? '',
        placeholder,
        'aria-label': ariaLabel || placeholder || undefined,
        style: style || undefined,
        onChange: e => onChange?.(e.target.value),
        onKeyDown: (e) => {
          if (onSubmit && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            onSubmit();
          }
        },
      });
    }

    function ArtifactPreviewBody({ file, relPath, viewMode = 'formatted', onFileClick = null, keyPrefix = 'art', t }) {
      if (!file) return null;
      if (file.isBinary) {
        return h('div', { className: 'af-empty' }, t('artifacts.binaryNotice'));
      }
      const fName = file.name || relPath || '';
      const fLang = String(file.language || '').toLowerCase();
      const isMd = fLang === 'markdown' || /\.(?:md|markdown)$/i.test(fName);
      const isTsv = fLang === 'tsv' || /\.tsv$/i.test(fName);
      const isCsv = fLang === 'csv' || /\.csv$/i.test(fName);
      const isJsonl = fLang === 'jsonl' || /\.(?:jsonl|ndjson)$/i.test(fName);
      const isJson = fLang === 'json' || /\.json$/i.test(fName);
      const normCodeLang = normalizeCodeLang(fLang, fName);
      if (isMd && viewMode !== 'raw') {
        return renderSafeMarkdown(file.content || '', { onFileClick });
      }
      if ((isCsv || isTsv) && viewMode !== 'raw') {
        return h(CsvTableViewer, {
          content: file.content ?? '',
          delimiter: isTsv ? '\t' : ',',
          t,
        });
      }
      if ((isJson || isJsonl) && viewMode !== 'raw') {
        const formattedJson = formatJsonPreview(file.content ?? '', isJsonl);
        return renderHighlightedCode(formattedJson?.text ?? (file.content ?? ''), 'json', {
          showLineNumbers: true,
          keyPrefix: `${keyPrefix}-json`,
          filename: fName,
        });
      }
      if (viewMode !== 'raw' && normCodeLang !== 'text') {
        return renderHighlightedCode(file.content ?? '', normCodeLang, {
          showLineNumbers: true,
          keyPrefix: `${keyPrefix}-code`,
          filename: fName,
        });
      }
      return h('pre', { className: 'af-code af-code-tall' }, h('code', null, file.content ?? ''));
    }

    function StageRouteEditor({
      run,
      node,
      catalog,
      onSwapRoute,
      onRetryCriticOnly = null,
      busy = false,
      t,
    }) {
      const hasCritic = Boolean(node?.ralph?.enabled);
      const [activeTarget, setActiveTarget] = useState('worker');
      const [draftWorker, setDraftWorker] = useState(node?.route ?? {});
      const [draftCritic, setDraftCritic] = useState(node?.ralph?.criticRoute ?? {});

      useEffect(() => {
        setDraftWorker(node?.route ?? {});
        setDraftCritic(node?.ralph?.criticRoute ?? {});
        if (activeTarget === 'critic' && !node?.ralph?.enabled) {
          setActiveTarget('worker');
        }
      }, [node?.id, node?.route?.provider, node?.route?.model, node?.route?.reasoningEffort, node?.ralph?.enabled, node?.ralph?.criticRoute?.provider, node?.ralph?.criticRoute?.model, node?.ralph?.criticRoute?.reasoningEffort]);

      if (!node) return null;
      const target = hasCritic && activeTarget === 'critic' ? 'critic' : 'worker';
      const isNodeRunning = node.status === 'running' || node.status === 'waiting-user';
      const isRunActive = ['planning', 'awaiting-approval', 'running', 'paused'].includes(run?.status);
      const isLocked = node.status === 'completed' && isRunActive;
      const phase = node.currentPhase?.phase ?? 'worker';
      const isCriticRunning = isNodeRunning && phase === 'critic';
      const isWorkerRunning = isNodeRunning && phase !== 'critic';

      const curRoute = target === 'critic' ? (node.ralph?.criticRoute ?? {}) : (node.route ?? {});
      const draft = target === 'critic' ? draftCritic : draftWorker;
      const setDraft = target === 'critic' ? setDraftCritic : setDraftWorker;

      const isDirty = Boolean(
        draft?.provider !== (curRoute?.provider ?? '')
        || draft?.model !== (curRoute?.model ?? '')
        || (draft?.reasoningEffort || 'auto') !== (curRoute?.reasoningEffort || 'auto'),
      );
      const hasConcreteTarget = Boolean(draft?.provider && draft?.model);

      let pillLabel = t('route.canSwapLive');
      let pillClass = 'af-phase-pill';
      if (isLocked) {
        pillLabel = t('route.completedLocked');
        pillClass = 'af-phase-pill is-locked';
      } else if (target === 'critic') {
        if (isCriticRunning) {
          pillLabel = t('route.criticRunning');
          pillClass = 'af-phase-pill is-active';
        } else {
          pillLabel = t('route.criticIdleLive');
        }
      } else if (isNodeRunning) {
        pillLabel = t('route.activeCheckpoint');
        pillClass = 'af-phase-pill is-active';
      }

      const lastAttempt = Array.isArray(node.attempts) && node.attempts.length > 0 ? node.attempts[node.attempts.length - 1] : null;
      const canRetryCriticOnly = Boolean(
        hasCritic
        && onRetryCriticOnly
        && !isLocked
        && (isCriticRunning || lastAttempt?.criticVerdict === 'error' || ['blocked', 'failed', 'paused'].includes(node.status)),
      );

      return h('div', { className: 'af-route-editor' },
        h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 6 } },
          hasCritic
            ? h(Segmented, {
                value: target,
                options: [
                  { value: 'worker', label: t('route.tabWorker') },
                  { value: 'critic', label: t('route.tabCritic') },
                ],
                onChange: setActiveTarget,
              })
            : h('span', { className: 'af-card-title' }, t('route.tabWorker')),
          h('span', { className: pillClass }, pillLabel)),

        h(RouteSelector, {
          catalog,
          value: draft,
          onChange: setDraft,
          t,
          compact: true,
          role: target === 'critic' ? 'critic' : node.role,
          preset: run?.qualityPreset ?? 'balanced',
          providerQuotaLimits: run?.providerQuotaLimits ?? null,
          showPreview: false,
          allowAuto: false,
        }),

        h('div', { className: 'af-actions' },
          !isLocked && (!isNodeRunning || (target === 'critic' && !isCriticRunning))
            ? h('button', {
                type: 'button',
                className: 'af-btn af-btn-sm af-btn-primary',
                disabled: busy || !hasConcreteTarget || !isDirty,
                onClick: () => onSwapRoute?.(node.id, draft, { target, applyMode: 'in-place' }),
              }, t('route.applyInPlace'))
            : null,
          !isLocked && isNodeRunning && target === 'worker'
            ? h(Fragment, null,
                h('button', {
                  type: 'button',
                  className: 'af-btn af-btn-sm',
                  disabled: busy || !hasConcreteTarget || !isDirty,
                  onClick: () => onSwapRoute?.(node.id, draft, { target: 'worker', applyMode: 'next-round' }),
                }, t('route.applyNextRound')),
                h('button', {
                  type: 'button',
                  className: 'af-btn af-btn-sm af-btn-primary',
                  disabled: busy || !hasConcreteTarget,
                  onClick: () => onSwapRoute?.(node.id, draft, { target: 'worker', applyMode: 'respawn' }),
                }, t('route.applyRespawn')))
            : null,
          !isLocked && isCriticRunning && target === 'critic'
            ? h(Fragment, null,
                h('button', {
                  type: 'button',
                  className: 'af-btn af-btn-sm af-btn-primary',
                  disabled: busy || !hasConcreteTarget,
                  onClick: () => onSwapRoute?.(node.id, draft, { target: 'critic', applyMode: 'retry-critic' }),
                }, t('route.applyRetryCritic')),
                h('button', {
                  type: 'button',
                  className: 'af-btn af-btn-sm',
                  disabled: busy || !hasConcreteTarget || !isDirty,
                  onClick: () => onSwapRoute?.(node.id, draft, { target: 'critic', applyMode: 'next-round' }),
                }, t('route.applyNextRound')))
            : null,
          canRetryCriticOnly && !isCriticRunning
            ? h('button', {
                type: 'button',
                className: 'af-btn af-btn-sm',
                disabled: busy,
                onClick: () => onRetryCriticOnly?.(node.id, hasConcreteTarget && target === 'critic' ? draft : null),
              }, h(SmallIcon, { kind: 'reset', size: 12 }), t('route.retryCriticOnly'))
            : null));
    }

    function UpcomingLineupDrawer({ run, catalog, onBatchSwap, onClose, busy = false, t }) {
      const pendingNodes = useMemo(
        () => (run?.graph?.nodes ?? []).filter(n => n.role !== 'orchestrator' && n.status === 'pending'),
        [run?.graph?.nodes],
      );
      const [bulkRole, setBulkRole] = useState('all');
      const [bulkTarget, setBulkTarget] = useState('worker');
      const [bulkRoute, setBulkRoute] = useState({ provider: '', model: '', reasoningEffort: 'auto' });
      const [edits, setEdits] = useState({}); // key `${nodeId}:${target}` -> route

      const distinctRoles = useMemo(() => [...new Set(pendingNodes.map(n => n.role))], [pendingNodes]);

      const matchingBulkNodes = useMemo(
        () => pendingNodes.filter((n) => {
          if (bulkRole !== 'all' && n.role !== bulkRole) return false;
          if (bulkTarget === 'critic' && !n.ralph?.enabled) return false;
          return true;
        }),
        [pendingNodes, bulkRole, bulkTarget],
      );

      const pendingEditsList = Object.entries(edits)
        .filter(([, rt]) => rt && rt.provider && rt.model)
        .map(([k, route]) => {
          const [nodeId, target] = k.split(':');
          return { nodeId, target, route, applyMode: 'in-place' };
        });

      const handleApplyBulk = () => {
        if (!bulkRoute?.provider || !bulkRoute?.model || matchingBulkNodes.length === 0) return;
        const swaps = matchingBulkNodes.map(n => ({
          nodeId: n.id,
          target: bulkTarget,
          route: bulkRoute,
          applyMode: 'in-place',
        }));
        onBatchSwap?.(swaps);
      };

      const handleApplyRowEdits = () => {
        if (pendingEditsList.length === 0) return;
        onBatchSwap?.(pendingEditsList);
        setEdits({});
      };

      return h('div', { className: 'af-lineup-drawer' },
        h('div', { className: 'af-row-between' },
          h('div', { className: 'af-col', style: { gap: 2 } },
            h('strong', { style: { fontSize: 12.5 } }, `${t('lineup.title')} (${pendingNodes.length})`),
            h('span', { className: 'af-field-hint' }, t('lineup.subtitle'))),
          h('button', {
            type: 'button',
            className: 'af-icon-btn',
            title: t('common.close'),
            'aria-label': t('common.close'),
            onClick: onClose,
          }, h(SmallIcon, { kind: 'close', size: 13 }))),

        pendingNodes.length === 0
          ? h('div', { className: 'af-field-hint' }, t('lineup.empty'))
          : h(Fragment, null,
              // Bulk Role/Slot Swap Bar
              h('div', { className: 'af-row-wrap', style: { gap: 6, alignItems: 'center' } },
                h('select', {
                  className: 'af-select af-select-compact',
                  style: { width: 'auto', minWidth: 130 },
                  value: bulkRole,
                  'aria-label': t('lineup.bulkRole'),
                  onChange: e => setBulkRole(e.target.value),
                },
                h('option', { value: 'all' }, t('lineup.bulkAllRoles')),
                ...distinctRoles.map(r => h('option', { key: r, value: r }, t(`role.${r}`)))),
                h(Segmented, {
                  value: bulkTarget,
                  options: [
                    { value: 'worker', label: t('route.tabWorker') },
                    { value: 'critic', label: t('route.tabCritic') },
                  ],
                  onChange: setBulkTarget,
                }),
                h('div', { style: { flex: '1 1 200px', minWidth: 180 } },
                  h(RouteSelector, {
                    catalog,
                    value: bulkRoute,
                    onChange: setBulkRoute,
                    t,
                    compact: true,
                    role: bulkTarget === 'critic' ? 'critic' : (bulkRole === 'all' ? 'builder' : bulkRole),
                    preset: run?.qualityPreset ?? 'balanced',
                    showPreview: false,
                    allowAuto: false,
                  })),
                h('button', {
                  type: 'button',
                  className: 'af-btn af-btn-sm af-btn-primary',
                  disabled: busy || !bulkRoute?.provider || !bulkRoute?.model || matchingBulkNodes.length === 0,
                  onClick: handleApplyBulk,
                }, tpl(t('lineup.applyBulk'), { n: matchingBulkNodes.length }))),

              // Individual Pending Stage Rows
              h('div', { className: 'af-col', style: { gap: 5 } },
                ...pendingNodes.map((n) => {
                  const wKey = `${n.id}:worker`;
                  const cKey = `${n.id}:critic`;
                  return h('div', { key: n.id, className: 'af-lineup-row' },
                    h('div', { className: 'af-col', style: { gap: 1, minWidth: 0 } },
                      h('span', { style: { fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, n.shortTitle || n.title),
                      h('span', { className: 'af-field-hint' }, t(`role.${n.role}`))),
                    h('div', { className: 'af-col', style: { gap: 2 } },
                      h('span', { className: 'af-field-hint', style: { fontSize: 10.5 } }, t('route.tabWorker')),
                      h(RouteSelector, {
                        catalog,
                        value: edits[wKey] ?? n.route ?? {},
                        onChange: rt => setEdits(prev => ({ ...prev, [wKey]: rt })),
                        t, compact: true, role: n.role, preset: run?.qualityPreset ?? 'balanced',
                        showPreview: false, allowAuto: false,
                      })),
                    n.ralph?.enabled
                      ? h('div', { className: 'af-col', style: { gap: 2 } },
                          h('span', { className: 'af-field-hint', style: { fontSize: 10.5 } }, t('route.tabCritic')),
                          h(RouteSelector, {
                            catalog,
                            value: edits[cKey] ?? n.ralph?.criticRoute ?? {},
                            onChange: rt => setEdits(prev => ({ ...prev, [cKey]: rt })),
                            t, compact: true, role: 'critic', preset: run?.qualityPreset ?? 'balanced',
                            showPreview: false, allowAuto: false,
                          }))
                      : h('span', { className: 'af-field-hint' }, '—'));
                })),

              pendingEditsList.length > 0
                ? h('div', { className: 'af-actions' },
                    h('button', {
                      type: 'button',
                      className: 'af-btn af-btn-sm af-btn-primary',
                      disabled: busy,
                      onClick: handleApplyRowEdits,
                    }, tpl(t('lineup.applyChanges'), { n: pendingEditsList.length })))
                : null));
    }

    function HitlQueueCard({ questions = [], onAnswer, onSelectNode, busy = false, t }) {
      const [idx, setIdx] = useState(0);
      const [answerText, setAnswerText] = useState('');
      const safeIdx = Math.max(0, Math.min(idx, Math.max(0, questions.length - 1)));
      const q = questions[safeIdx];

      useEffect(() => {
        if (idx >= questions.length && questions.length > 0) setIdx(0);
      }, [questions.length]);

      if (!q) return null;

      const submit = (explicitText = null) => {
        const val = String(explicitText ?? answerText).trim();
        if (!val || busy) return;
        onAnswer?.(q.id, val);
        setAnswerText('');
      };

      return h('div', { className: 'af-priority-card is-warn', role: 'region', 'aria-label': t('hitl.title') },
        h('div', { className: 'af-row-between', style: { gap: 8 } },
          h('div', { className: 'af-row', style: { gap: 6, minWidth: 0 } },
            h(SmallIcon, { kind: 'warn', size: 14 }),
            h('strong', { style: { fontSize: 12.5 } }, t('hitl.title')),
            q.nodeId
              ? h('button', {
                  type: 'button',
                  className: 'af-chip-btn',
                  onClick: () => onSelectNode?.(q.nodeId),
                }, q.nodeId)
              : null),
          questions.length > 1
            ? h('div', { className: 'af-hitl-nav' },
                h('button', {
                  type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                  disabled: safeIdx <= 0,
                  onClick: () => setIdx(i => Math.max(0, i - 1)),
                }, t('hitl.prev')),
                h('span', null, tpl(t('hitl.queueIndex'), { cur: safeIdx + 1, total: questions.length })),
                h('button', {
                  type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                  disabled: safeIdx >= questions.length - 1,
                  onClick: () => setIdx(i => Math.min(questions.length - 1, i + 1)),
                }, t('hitl.next')))
            : null),
        h('div', { style: { fontSize: 12.5, lineHeight: 1.45, whiteSpace: 'pre-wrap' } }, q.question),
        Array.isArray(q.options) && q.options.length > 0
          ? h('div', { className: 'af-row-wrap', style: { gap: 5 } },
              ...q.options.map((opt, oi) =>
                h('button', {
                  key: `${q.id}-opt-${oi}`,
                  type: 'button',
                  className: `af-btn af-btn-sm${oi === 0 ? ' af-btn-primary' : ''}`,
                  disabled: busy,
                  onClick: () => submit(typeof opt === 'string' ? opt : (opt.value || opt.label)),
                }, typeof opt === 'string' ? opt : (opt.label || opt.value))))
          : null,
        h(AutoTextarea, {
          value: answerText,
          onChange: setAnswerText,
          onSubmit: () => submit(),
          placeholder: t('hitl.placeholder'),
          disabled: busy,
          rows: 2,
        }),
        h('div', { className: 'af-row-between' },
          h('span', { className: 'af-field-hint' }, t('hitl.multilineHint')),
          h('button', {
            type: 'button',
            className: 'af-btn af-btn-sm af-btn-primary',
            disabled: busy || !answerText.trim(),
            onClick: () => submit(),
          }, h(SmallIcon, { kind: 'send', size: 12 }), t('hitl.send'))));
    }

    // -------------------------------------------------------------------------
    // V3 Semi-Chat A2UI Pre-Flight Intake (`A2UIIntakePanel`)
    // -------------------------------------------------------------------------

