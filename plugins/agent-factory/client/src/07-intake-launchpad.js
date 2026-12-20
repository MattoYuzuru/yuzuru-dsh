    function buildControlValuesMap(intake) {
      if (intake?.controlValues && typeof intake.controlValues === 'object') {
        return structuredClone(intake.controlValues);
      }
      const out = {};
      for (const c of intake?.controls ?? []) {
        if (!c?.id) continue;
        out[c.id] = structuredClone(c.value);
      }
      return out;
    }

    function A2UIIntakePanel({
      intake,
      ambitionMode = 'auto',
      blueprintId = '',
      blueprints = [],
      onAmbitionChange,
      onBlueprintChange,
      onReply,
      onFinalize,
      onBack,
      busy = null,
      t,
    }) {
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const [controlValues, setControlValues] = useState(() => buildControlValuesMap(intake));
      const [replyText, setReplyText] = useState('');
      const [showContractParams, setShowContractParams] = useState(() => intake?.readiness !== 'ready');

      useEffect(() => {
        if (!intake) return;
        setControlValues(buildControlValuesMap(intake));
        setShowContractParams(intake.readiness !== 'ready');
      }, [intake?.intakeId, intake?.updatedAt]);

      const capabilities = useMemo(
        () => normalizeCapabilitiesList(intake?.detectedCapabilities, t),
        [intake?.detectedCapabilities, t],
      );

      if (!intake) return null;

      const messages = Array.isArray(intake.messages) && intake.messages.length > 0
        ? intake.messages
        : (intake.assistantMessage ? [{ role: 'assistant', text: intake.assistantMessage, at: intake.createdAt }] : []);
      const controls = Array.isArray(intake.controls) ? intake.controls : [];
      const followUps = Array.isArray(intake.followUpQuestions) ? intake.followUpQuestions : [];
      const extractedFacts = Array.isArray(intake.extractedFacts) ? intake.extractedFacts : [];
      const clarificationCards = Array.isArray(intake.clarificationCards) ? intake.clarificationCards : [];
      const isReadyFastTrack = intake.readiness === 'ready' && clarificationCards.length === 0;

      const updateControl = (ctrlId, nextVal) => {
        setControlValues(prev => ({ ...prev, [ctrlId]: nextVal }));
      };

      const toggleCardOption = (card, optId) => {
        const key = `card_${card.id}`;
        if (card.kind === 'multi') {
          toggleMultiOption(key, optId, Array.isArray(card.value) ? card.value : []);
        } else {
          updateControl(key, optId);
        }
      };

      const toggleMultiOption = (ctrlId, optId, fallbackList = []) => {
        setControlValues((prev) => {
          const cur = Array.isArray(prev[ctrlId]) ? prev[ctrlId] : fallbackList;
          const exists = cur.includes(optId);
          const next = exists ? cur.filter(x => x !== optId) : [...cur, optId];
          return { ...prev, [ctrlId]: next };
        });
      };

      const toggleSwitchItem = (ctrlId, itemId, currentMap = {}) => {
        setControlValues((prev) => {
          const base = prev[ctrlId] && typeof prev[ctrlId] === 'object' ? prev[ctrlId] : currentMap;
          return { ...prev, [ctrlId]: { ...base, [itemId]: !base[itemId] } };
        });
      };

      const submitReply = async () => {
        const msg = replyText.trim();
        if (!msg || busy) return;
        const ok = await onReply?.(msg, controlValues);
        if (ok !== false) {
          setReplyText('');
        }
      };

      return h('div', { className: 'af-intake' },
        // Header + Ambition quick switcher
        h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 8 } },
          h('div', { className: 'af-row', style: { gap: 8 } },
            h(SmallIcon, { kind: 'sparkles', size: 16 }),
            h('span', { style: { fontWeight: 600, fontSize: 14 } }, t('intake.title')),
            intake.recommendedAmbition
              ? h('span', { className: 'af-badge af-tone-accent' },
                  `${t('ambition.recommended')}: ${t(`ambition.${intake.recommendedAmbition}`)}`)
              : null),
          h(Segmented, {
            value: ambitionMode || 'auto',
            options: [
              { value: 'auto', label: t('ambition.auto') },
              { value: 'standard', label: t('ambition.standard') },
              { value: 'masterpiece', label: t('ambition.masterpiece') },
            ],
            onChange: next => onAmbitionChange?.(next),
          })),

        // Detected Environment Capabilities Strip
        capabilities.length > 0
          ? h('div', { className: 'af-col af-intake-anim', style: { gap: 5, animationDelay: '30ms' } },
              h('span', { className: 'af-label' }, t('intake.capabilities')),
              h('div', { className: 'af-cap-strip' },
                ...capabilities.map(cap =>
                  h('span', {
                    key: cap.id,
                    className: `af-cap-pill${cap.available ? ' is-on' : ''}`,
                    title: cap.note || (cap.available ? t('intake.capAvailable') : t('intake.capUnavailable')),
                  },
                  h('span', { className: `af-qdot ${cap.available ? 'af-qdot-ok' : ''}` }),
                  h('span', null, cap.label)))))
          : null,

        // Already Extracted From Prompt Pills
        extractedFacts.length > 0
          ? h('div', { className: 'af-col af-intake-anim', style: { gap: 6, animationDelay: '65ms' } },
              h('span', { className: 'af-label' }, t('intake.extractedTitle')),
              h('div', { className: 'af-cap-strip' },
                ...extractedFacts.map((fact, idx) =>
                  h('span', { key: `ef-${idx}`, className: 'af-extracted-pill' },
                    h('span', { style: { color: 'var(--dsw-alias-state-success-primary)', fontWeight: 700 } }, '✓'),
                    h('span', null, fact)))))
          : null,

        // Ready Fast-Track Banner when prompt already answered everything
        isReadyFastTrack
          ? h('div', { className: 'af-intake-ready', style: { animationDelay: '100ms' } },
              h('div', { className: 'af-row', style: { gap: 7, fontWeight: 600, fontSize: 13 } },
                h(SmallIcon, { kind: 'check', size: 15 }),
                h('span', null, t('intake.readyHeadline'))),
              h('div', { className: 'af-field-hint', style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
                intake.assistantMessage || t('intake.readySub')))
          : null,

        // Semi-Chat Thread (shown when conversation has multiple turns or not in fast-track)
        (!isReadyFastTrack || messages.length > 1) && messages.length > 0
          ? h('div', { className: 'af-chat-thread af-intake-anim', style: { animationDelay: '95ms' } },
              ...messages.map((m, idx) =>
                h('div', {
                  key: `${m.role}-${idx}`,
                  className: `af-chat-msg ${m.role === 'user' ? 'is-user' : 'is-assistant'}`,
                },
                m.role === 'assistant'
                  ? renderSafeMarkdown(m.text)
                  : h('span', null, m.text))))
          : null,

        // Structured Animated Clarification Cards (only when genuine high-leverage ambiguities exist)
        clarificationCards.length > 0
          ? h('div', { className: 'af-col', style: { gap: 10 } },
              ...clarificationCards.map((card, cIdx) => {
                const key = `card_${card.id}`;
                const curVal = controlValues[key] !== undefined ? controlValues[key] : card.value;
                const selList = Array.isArray(curVal) ? curVal : (curVal ? [curVal] : []);
                return h('div', {
                  key: card.id,
                  className: 'af-clarify-card',
                  style: { animationDelay: `${110 + cIdx * 55}ms` },
                },
                h('div', { className: 'af-col', style: { gap: 2 } },
                  h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, card.question),
                  card.why ? h('span', { className: 'af-field-hint' }, card.why) : null),
                h('div', { className: 'af-grid-2' },
                  ...(card.options ?? []).map((opt) => {
                    const isSel = selList.includes(opt.id);
                    return h('button', {
                      key: opt.id,
                      type: 'button',
                      className: 'af-clarify-opt',
                      'data-selected': isSel ? 'true' : 'false',
                      'aria-pressed': isSel,
                      onClick: () => toggleCardOption(card, opt.id),
                    },
                    h('span', { style: { fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 } },
                      h('span', null, isSel ? '✓' : '○'),
                      h('span', null, opt.label)),
                    opt.hint ? h('span', { className: 'af-field-hint' }, opt.hint) : null);
                  })));
              }))
          : null,

        // Follow-up Questions Quick Chips (only when not ready fast-track and no structured cards cover them)
        !isReadyFastTrack && clarificationCards.length === 0 && followUps.length > 0
          ? h('div', { className: 'af-col af-intake-anim', style: { gap: 5, animationDelay: '115ms' } },
              h('span', { className: 'af-label' }, t('intake.questionsTitle')),
              h('div', { className: 'af-a2ui-chips' },
                ...followUps.map((q, idx) =>
                  h('button', {
                    key: `fq-${idx}`,
                    type: 'button',
                    className: 'af-a2ui-chip',
                    onClick: () => setReplyText(prev => (prev ? `${prev}\n${q}: ` : `${q} — `)),
                  }, q))))
          : null,

        // Collapsible Standard Contract Controls (compact when prompt is already clear)
        controls.length > 0
          ? h('div', { className: 'af-col', style: { gap: 8 } },
              isReadyFastTrack
                ? h('button', {
                    type: 'button',
                    className: 'af-disclosure',
                    onClick: () => setShowContractParams(v => !v),
                  },
                  h(SmallIcon, { kind: showContractParams ? 'chevronDown' : 'chevronRight', size: 13 }),
                  h(SmallIcon, { kind: 'sliders', size: 12 }),
                  t('intake.contractParams'))
                : null,
              showContractParams
                ? h('div', { className: 'af-col af-intake-anim', style: { gap: 8 } },
                    ...controls.map((ctrl) => {
                if (!ctrl?.id) return null;
                const val = controlValues[ctrl.id] !== undefined ? controlValues[ctrl.id] : ctrl.value;

                if (ctrl.kind === 'multi-select') {
                  const selectedList = Array.isArray(val) ? val : [];
                  return h('div', { key: ctrl.id, className: 'af-a2ui-ctrl' },
                    h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, ctrl.label),
                    ctrl.description ? h('span', { className: 'af-field-hint' }, ctrl.description) : null,
                    h('div', { className: 'af-a2ui-chips' },
                      ...(ctrl.options ?? []).map((opt) => {
                        const isSel = selectedList.includes(opt.id);
                        return h('button', {
                          key: opt.id,
                          type: 'button',
                          className: 'af-a2ui-chip',
                          'data-selected': isSel ? 'true' : 'false',
                          'aria-pressed': isSel,
                          onClick: () => toggleMultiOption(ctrl.id, opt.id, selectedList),
                        },
                        h('span', null, isSel ? '✓' : '+'),
                        h('span', null, opt.label));
                      })));
                }

                if (ctrl.kind === 'toggles') {
                  const mapVal = val && typeof val === 'object' ? val : {};
                  return h('div', { key: ctrl.id, className: 'af-a2ui-ctrl' },
                    h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, ctrl.label),
                    ctrl.description ? h('span', { className: 'af-field-hint' }, ctrl.description) : null,
                    ...(ctrl.items ?? []).map((item) => {
                      const on = item.id in mapVal ? Boolean(mapVal[item.id]) : Boolean(item.value);
                      return h('div', { key: item.id, className: 'af-toggle-row' },
                        h('span', { style: { fontSize: 12 } }, item.label),
                        h(Switch, {
                          checked: on,
                          label: item.label,
                          onChange: () => toggleSwitchItem(ctrl.id, item.id, mapVal),
                        }));
                    }));
                }

                if (ctrl.kind === 'segmented') {
                  const segVal = typeof val === 'string' ? val : (ctrl.options?.[0]?.id ?? '');
                  return h('div', { key: ctrl.id, className: 'af-a2ui-ctrl' },
                    h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 8 } },
                      h('div', { className: 'af-col', style: { gap: 2 } },
                        h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, ctrl.label),
                        ctrl.description ? h('span', { className: 'af-field-hint' }, ctrl.description) : null),
                      h(Segmented, {
                        value: segVal,
                        options: (ctrl.options ?? []).map(o => ({ value: o.id, label: o.label })),
                        onChange: next => updateControl(ctrl.id, next),
                      })));
                }

                if (ctrl.kind === 'slider') {
                  const min = Number.isFinite(Number(ctrl.min)) ? Number(ctrl.min) : 1;
                  const max = Number.isFinite(Number(ctrl.max)) ? Number(ctrl.max) : 12;
                  const step = Number.isFinite(Number(ctrl.step)) && Number(ctrl.step) > 0 ? Number(ctrl.step) : 1;
                  const numVal = Number.isFinite(Number(val)) ? Number(val) : min;
                  return h('div', { key: ctrl.id, className: 'af-a2ui-ctrl' },
                    h('div', { className: 'af-row-between' },
                      h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, ctrl.label),
                      h('span', { className: 'af-badge af-tone-accent' }, String(numVal))),
                    ctrl.description ? h('span', { className: 'af-field-hint' }, ctrl.description) : null,
                    h('div', { className: 'af-slider-row' },
                      h('span', { className: 'af-field-hint' }, String(min)),
                      h('input', {
                        type: 'range',
                        className: 'af-slider',
                        min, max, step,
                        value: numVal,
                        'aria-label': ctrl.label,
                        onChange: e => updateControl(ctrl.id, Number(e.target.value)),
                      }),
                      h('span', { className: 'af-field-hint' }, String(max))));
                }

                return null;
              }))
                : null)
          : null,

        // Optional Template Override Selector inside Intake
        blueprints.length > 0
          ? h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 8 } },
              h('label', { className: 'af-label' }, t('launchpad.templatesLabel')),
              h('select', {
                className: 'af-select af-select-compact',
                style: { width: 'auto', minWidth: 220, maxWidth: 320 },
                value: blueprintId || '',
                onChange: e => onBlueprintChange?.(e.target.value),
              },
              h('option', { value: '' }, t('launchpad.autoDesignChip')),
              ...blueprints.map((bp) => {
                const loc = localizeBlueprint(bp, lang);
                return h('option', { key: bp.id, value: bp.id }, `${bp.builtIn ? '◈ ' : '★ '}${loc.name}`);
              })))
          : null,

        // Multiline Chat Reply Input (`⌘↵` submit, preserves newlines!)
        h('div', { className: 'af-col', style: { gap: 6 } },
          h('textarea', {
            className: 'af-input af-auto-ta',
            rows: 2,
            placeholder: t('intake.replyPlaceholder'),
            'aria-label': t('intake.replyPlaceholder'),
            value: replyText,
            disabled: Boolean(busy),
            onChange: e => setReplyText(e.target.value),
            onKeyDown: (e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && replyText.trim()) {
                e.preventDefault();
                void submitReply();
              }
            },
          }),
          h('div', { className: 'af-row-between' },
            h('span', { className: 'af-field-hint' }, t('hitl.multilineHint')),
            h('button', {
              type: 'button',
              className: 'af-btn af-btn-sm',
              disabled: Boolean(busy) || !replyText.trim(),
              onClick: submitReply,
            }, busy === 'reply' ? '…' : h(SmallIcon, { kind: 'send', size: 12 }), t('intake.sendReply')))),

        // Footer CTA
        h('div', { className: 'af-row-between', style: { paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
          h('button', {
            type: 'button',
            className: 'af-btn af-btn-ghost',
            disabled: Boolean(busy),
            onClick: onBack,
          }, t('intake.back')),
          h('button', {
            type: 'button',
            className: 'af-btn af-btn-primary',
            disabled: Boolean(busy),
            onClick: () => onFinalize?.(controlValues, replyText.trim()),
          },
          busy === 'finalize' ? t('intake.finalizing') : h(Fragment, null, h(SmallIcon, { kind: 'sparkles', size: 13 }), t('intake.buildPlan')))));
    }

    // -------------------------------------------------------------------------
    // V3 Inviting Studio Launchpad (`FactoryLaunchpad`)
    // -------------------------------------------------------------------------

    function FactoryLaunchpad({
      store,
      snap,
      prefill = null,
      onConsumedPrefill,
      onLaunched,
      onOpenRun,
      t,
    }) {
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const touchedFieldsRef = useRef(new Set());
      const [objective, setObjective] = useState('');
      const [ambitionMode, setAmbitionMode] = useState(() => snap?.settings?.defaultAmbitionMode || 'auto');
      const [blueprintId, setBlueprintId] = useState('');
      const [showAdvanced, setShowAdvanced] = useState(false);
      const [qualityPreset, setQualityPreset] = useState(() => snap?.settings?.defaultQualityPreset || 'balanced');
      const [approvalMode, setApprovalMode] = useState(() => snap?.settings?.defaultApprovalMode || 'review');
      const [limitMode, setLimitMode] = useState(() => snap?.settings?.defaultLimitMode || 'none');
      const [budgetUsd, setBudgetUsd] = useState(() => snap?.settings?.defaultBudgetUsd ?? 25);
      const [maxTokens, setMaxTokens] = useState(() => snap?.settings?.defaultMaxTokens ?? 0);
      const [quotaLimits, setQuotaLimits] = useState(() => (
        snap?.settings?.providerQuotaLimits && typeof snap.settings.providerQuotaLimits === 'object'
          ? structuredClone(snap.settings.providerQuotaLimits)
          : {}
      ));
      const [roleOverrides, setRoleOverrides] = useState({});
      const [showAdvRoles, setShowAdvRoles] = useState(false);
      const [targetWorkspaceRoot, setTargetWorkspaceRoot] = useState('');
      const [useWorktrees, setUseWorktrees] = useState(() => snap?.settings?.enableGitWorktrees !== false);
      const [initGitTarget, setInitGitTarget] = useState(false);
      const [intake, setIntake] = useState(null);
      const [busyMode, setBusyMode] = useState(null);

      const markAmbition = (next) => { touchedFieldsRef.current.add('ambitionMode'); setAmbitionMode(next); };
      const markQualityPreset = (next) => { touchedFieldsRef.current.add('qualityPreset'); setQualityPreset(next); };
      const markApprovalMode = (next) => { touchedFieldsRef.current.add('approvalMode'); setApprovalMode(next); };
      const markLimitMode = (next) => { touchedFieldsRef.current.add('limitMode'); setLimitMode(next); };
      const markBudgetUsd = (next) => { touchedFieldsRef.current.add('budgetUsd'); setBudgetUsd(next); };
      const markMaxTokens = (next) => { touchedFieldsRef.current.add('maxTokens'); setMaxTokens(next); };
      const markQuotaLimits = (next) => { touchedFieldsRef.current.add('quotaLimits'); setQuotaLimits(next); };

      // Hydrate default launch settings once async state loads (for every field the user has not manually touched)
      useEffect(() => {
        const s = snap?.settings;
        if (!s) return;
        const touched = touchedFieldsRef.current;
        if (!touched.has('ambitionMode') && s.defaultAmbitionMode) setAmbitionMode(s.defaultAmbitionMode);
        if (!touched.has('qualityPreset') && s.defaultQualityPreset) setQualityPreset(s.defaultQualityPreset);
        if (!touched.has('approvalMode') && s.defaultApprovalMode) setApprovalMode(s.defaultApprovalMode);
        if (!touched.has('limitMode') && s.defaultLimitMode) setLimitMode(s.defaultLimitMode);
        if (!touched.has('budgetUsd') && s.defaultBudgetUsd !== undefined) setBudgetUsd(s.defaultBudgetUsd);
        if (!touched.has('maxTokens') && s.defaultMaxTokens !== undefined) setMaxTokens(s.defaultMaxTokens);
        if (!touched.has('quotaLimits') && s.providerQuotaLimits && typeof s.providerQuotaLimits === 'object') {
          setQuotaLimits(structuredClone(s.providerQuotaLimits));
        }
      }, [snap?.settings]);

      useEffect(() => {
        if (!prefill) return;
        if (prefill.resetToDefaults) {
          touchedFieldsRef.current.clear();
          const s = snap?.settings;
          setAmbitionMode(prefill.ambitionMode || s?.defaultAmbitionMode || 'auto');
          setQualityPreset(s?.defaultQualityPreset || 'balanced');
          setApprovalMode(s?.defaultApprovalMode || 'review');
          setLimitMode(s?.defaultLimitMode || 'none');
          setBudgetUsd(s?.defaultBudgetUsd ?? 25);
          setMaxTokens(s?.defaultMaxTokens ?? 0);
          setQuotaLimits(s?.providerQuotaLimits && typeof s.providerQuotaLimits === 'object' ? structuredClone(s.providerQuotaLimits) : {});
          setRoleOverrides({});
          setTargetWorkspaceRoot('');
          setUseWorktrees(s?.enableGitWorktrees !== false);
          setInitGitTarget(false);
        }
        if (typeof prefill.objective === 'string') setObjective(prefill.objective);
        if (prefill.ambitionMode && !prefill.resetToDefaults) markAmbition(prefill.ambitionMode);
        if (prefill.blueprintId !== undefined) setBlueprintId(prefill.blueprintId || '');
        if (prefill.qualityPreset) markQualityPreset(prefill.qualityPreset);
        if (prefill.approvalMode) markApprovalMode(prefill.approvalMode);
        if (prefill.limitMode) markLimitMode(prefill.limitMode);
        if (prefill.budgetUsd !== undefined && prefill.budgetUsd !== null) markBudgetUsd(prefill.budgetUsd);
        if (prefill.maxTokens !== undefined && prefill.maxTokens !== null) markMaxTokens(prefill.maxTokens);
        if (prefill.providerQuotaLimits && typeof prefill.providerQuotaLimits === 'object') {
          markQuotaLimits(structuredClone(prefill.providerQuotaLimits));
        }
        if (prefill.roleOverrides && typeof prefill.roleOverrides === 'object') {
          setRoleOverrides(structuredClone(prefill.roleOverrides));
        }
        if (typeof prefill.targetWorkspaceRoot === 'string') setTargetWorkspaceRoot(prefill.targetWorkspaceRoot);
        if (typeof prefill.useWorktrees === 'boolean') setUseWorktrees(prefill.useWorktrees);
        setIntake(null);
        onConsumedPrefill?.();
      }, [prefill?.nonce]);

      const blueprints = snap?.blueprints ?? [];
      const latestRun = snap?.recentRuns?.[0] ?? null;

      const handleStartIntake = async () => {
        if (!objective.trim() || busyMode) return;
        setBusyMode('intake');
        try {
          const started = await store.startIntake({
            sessionId: store.activeSessionId,
            objective: objective.trim(),
            ambitionMode,
            blueprintId: blueprintId || null,
            lang,
          });
          if (started) {
            setIntake(started);
          }
        } catch (err) {
          store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error');
        } finally {
          setBusyMode(null);
        }
      };

      const handleIntakeReply = async (userMessage, controlValues) => {
        if (!intake?.intakeId) return false;
        setBusyMode('reply');
        try {
          const updated = await store.replyIntake({
            intakeId: intake.intakeId,
            userMessage,
            controlValues,
            ambitionMode,
            blueprintId: blueprintId || null,
            lang,
          });
          if (updated) {
            setIntake(updated);
            return true;
          }
          return false;
        } catch (err) {
          store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error');
          return false;
        } finally {
          setBusyMode(null);
        }
      };

      const handleDirectLaunch = async (intakeContract = null, intakeId = null) => {
        if (!objective.trim()) return;
        setBusyMode(intakeContract ? 'finalize' : 'skip');
        try {
          const effectiveQuotaLimits = limitMode === 'quota'
            ? (Object.keys(quotaLimits ?? {}).length > 0 ? quotaLimits : (snap?.settings?.providerQuotaLimits ?? null))
            : null;
          const run = await store.runAction({
            action: 'create',
            sessionId: store.activeSessionId,
            objective: objective.trim(),
            qualityPreset,
            ambitionMode: intakeContract?.ambitionMode ?? ambitionMode,
            approvalMode,
            blueprintId: (blueprintId || intakeContract?.blueprintId) || null,
            intakeId: intakeId || intakeContract?.intakeId || null,
            intakeContract,
            limitMode,
            budgetUsd: limitMode === 'api-usd' ? Math.max(0, Number(budgetUsd) || 0) : null,
            maxTokens: Number(maxTokens) > 0 ? Math.round(Number(maxTokens)) : null,
            providerQuotaLimits: effectiveQuotaLimits,
            roleOverrides: Object.keys(roleOverrides).length > 0 ? roleOverrides : null,
            targetWorkspaceRoot: targetWorkspaceRoot.trim() || null,
            useWorktrees,
            initGitTarget: Boolean(initGitTarget),
          });
          if (run?.id) {
            setObjective('');
            setIntake(null);
            onLaunched?.(run);
          }
        } catch (err) {
          store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error');
        } finally {
          setBusyMode(null);
        }
      };

      const handleIntakeFinalize = async (controlValues, userNotes) => {
        if (!intake?.intakeId || busyMode) return;
        setBusyMode('finalize');
        try {
          const fin = await store.finalizeIntake({
            intakeId: intake.intakeId,
            controlValues,
            ambitionMode,
            blueprintId: blueprintId || null,
            userNotes: userNotes || '',
          });
          await handleDirectLaunch(fin.contract, fin.intakeId);
        } catch (err) {
          store.showToast(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error');
          setBusyMode(null);
        }
      };

      const renderRoleOverrideRow = (role) => h('div', { key: role, className: 'af-field' },
        h('label', { className: 'af-label' }, `${ROLE_META[role]?.glyph ?? '◆'} ${t(`role.${role}`)}`),
        h(RouteSelector, {
          catalog: snap?.catalog,
          value: roleOverrides[role] ?? null,
          role,
          preset: qualityPreset,
          quotaAware: snap?.settings?.quotaAwareAutoRouting !== false,
          quotaGuardPercent: snap?.settings?.quotaGuardPercent ?? 15,
          providerQuotaLimits: limitMode === 'quota' ? quotaLimits : snap?.settings?.providerQuotaLimits,
          compact: true,
          onChange: (next) => {
            setRoleOverrides((prev) => {
              const copy = { ...prev };
              if (!next.provider && !next.model && next.reasoningEffort === 'auto') delete copy[role];
              else copy[role] = next;
              return copy;
            });
          },
          t,
        }));

      const ambitionCards = [
        { id: 'auto', icon: 'compass', title: t('ambition.auto'), desc: t('ambition.autoDesc') },
        { id: 'standard', icon: 'layers', title: t('ambition.standard'), desc: t('ambition.standardDesc') },
        { id: 'masterpiece', icon: 'sparkles', title: t('ambition.masterpiece'), desc: t('ambition.masterpieceDesc') },
      ];

      return h('div', { className: 'af-launchpad-wrap' },
        h('div', { className: 'af-launchpad' },
          // Subtle Latest Run Pill (so Launchpad stays inviting & serene even when history exists)
          latestRun && onOpenRun
            ? h('button', {
                type: 'button',
                className: 'af-last-run-pill',
                onClick: () => onOpenRun(latestRun.id),
              },
              h('span', { className: `af-badge af-tone-${STATUS_TONE[latestRun.status] ?? 'neutral'}` }, statusLabel(latestRun.status, t)),
              h('span', null, tpl(t('studio.lastRunBanner'), { title: truncate(latestRun.shortTitle || latestRun.title, 44) })),
              h('strong', { style: { color: 'var(--dsw-alias-label-primary)' } }, t('studio.openLastRun')))
            : null,

          // Hero Headline
          h('div', { className: 'af-launchpad-hero' },
            h('h2', { className: 'af-launchpad-h1' }, t('launchpad.title')),
            h('p', { className: 'af-launchpad-sub' }, t('launchpad.subtitle'))),

          // Active Semi-Chat A2UI Pre-Flight Intake Panel OR Launchpad Form
          intake
            ? h(A2UIIntakePanel, {
                intake,
                ambitionMode,
                blueprintId,
                blueprints,
                onAmbitionChange: markAmbition,
                onBlueprintChange: setBlueprintId,
                onReply: handleIntakeReply,
                onFinalize: handleIntakeFinalize,
                onBack: () => setIntake(null),
                busy: busyMode,
                t,
              })
            : h(Fragment, null,
                // Hero Prompt Box with distinct tactile Prompt Composer
                h('div', { className: 'af-launchpad-box' },
                  h('div', { className: 'af-prompt-composer' },
                    h('div', { className: 'af-prompt-composer-head' },
                      h('span', { className: 'af-row', style: { gap: 6 } },
                        h(SmallIcon, { kind: 'sparkles', size: 13 }),
                        h('span', null, t('launchpad.promptLabel'))),
                      h('span', { className: 'af-field-hint' }, t('launchpad.promptShortcut'))),
                    h('textarea', {
                      className: 'af-launchpad-prompt',
                      autoFocus: true,
                      placeholder: t('launchpad.promptPlaceholder'),
                      value: objective,
                      onChange: e => setObjective(e.target.value),
                      onKeyDown: (e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && objective.trim()) {
                          void handleStartIntake();
                        }
                      },
                    }),
                    h('div', { className: 'af-prompt-composer-foot' },
                      h('span', null, objective.trim() ? tpl(t('launchpad.charsCount'), { n: objective.trim().length }) : ''),
                      h('span', null, blueprintId ? t('launchpad.templatesLabel') : t('launchpad.autoDesignChip')))),

                  // 3 Rich Ambition Mode Cards
                  h('div', { className: 'af-field' },
                    h('span', { className: 'af-label' }, t('ambition.label')),
                    h('div', { className: 'af-ambition-grid' },
                      ...ambitionCards.map(card =>
                        h('button', {
                          key: card.id,
                          type: 'button',
                          className: 'af-ambition-card',
                          'data-active': ambitionMode === card.id ? 'true' : 'false',
                          'aria-pressed': ambitionMode === card.id,
                          onClick: () => markAmbition(card.id),
                        },
                        h('div', { className: 'af-ambition-head' },
                          h('span', { className: 'af-row', style: { gap: 6 } },
                            h(SmallIcon, { kind: card.icon, size: 14 }),
                            card.title),
                          ambitionMode === card.id ? h(SmallIcon, { kind: 'check', size: 13 }) : null),
                        h('span', { className: 'af-ambition-desc' }, card.desc))))),

                  // Quick Localized Template Chips (all 8 built-ins + user saved)
                  blueprints.length > 0
                    ? h('div', { className: 'af-field' },
                        h('span', { className: 'af-label' }, t('launchpad.templatesLabel')),
                        h('div', { className: 'af-tpl-chips' },
                          h('button', {
                            type: 'button',
                            className: 'af-tpl-chip',
                            'data-active': !blueprintId ? 'true' : 'false',
                            onClick: () => setBlueprintId(''),
                          }, h(SmallIcon, { kind: 'sparkles', size: 12 }), t('launchpad.autoDesignChip')),
                          ...blueprints.map((bp) => {
                            const loc = localizeBlueprint(bp, lang);
                            const active = blueprintId === bp.id;
                            return h('button', {
                              key: bp.id,
                              type: 'button',
                              className: 'af-tpl-chip',
                              'data-active': active ? 'true' : 'false',
                              title: loc.description,
                              onClick: () => setBlueprintId(active ? '' : bp.id),
                            },
                            h(SmallIcon, { kind: bp.icon || (bp.builtIn ? 'layers' : 'star'), size: 12 }),
                            loc.name);
                          })))
                    : null,

                  // Compact Pre-Flight Readiness Strip (providers, low quotas, workspace mode)
                  (() => {
                    const provList = snap?.catalog?.providers ?? [];
                    const qpList = snap?.catalog?.quotaProviders ?? [];
                    const lowQuotas = qpList.filter(q =>
                      q.tone === 'critical'
                      || q.tone === 'warn'
                      || (q.status === 'ok' && typeof q.remainingPercent === 'number' && q.remainingPercent <= (snap?.settings?.quotaGuardPercent ?? 15)),
                    );
                    if (provList.length === 0 && qpList.length === 0) return null;
                    return h('div', { className: 'af-preflight-strip', role: 'status' },
                      h('span', { className: 'af-field-hint', style: { fontWeight: 600 } }, `${t('launchpad.preflightTitle')}:`),
                      h('span', { className: `af-preflight-pill${provList.length > 0 ? ' is-ok' : ' is-err'}` },
                        tpl(t('launchpad.preflightProviders'), { n: provList.length })),
                      lowQuotas.length > 0
                        ? h('span', { className: 'af-preflight-pill is-warn' },
                            tpl(t('launchpad.preflightQuotasLow'), { list: lowQuotas.map(q => q.name || q.id).slice(0, 3).join(', ') }))
                        : (qpList.length > 0 ? h('span', { className: 'af-preflight-pill is-ok' }, t('launchpad.preflightQuotasOk')) : null),
                      h('span', { className: `af-preflight-pill${useWorktrees ? ' is-ok' : ''}` },
                        useWorktrees ? t('launchpad.preflightGitOk') : t('launchpad.preflightGitNone')));
                  })(),

                  // Compact Collapsible "Модели и лимиты" Row
                  h('div', { className: 'af-col', style: { gap: 8 } },
                    h('button', {
                      type: 'button',
                      className: 'af-disclosure',
                      'aria-expanded': showAdvanced,
                      onClick: () => setShowAdvanced(v => !v),
                    },
                    h(SmallIcon, { kind: showAdvanced ? 'chevronDown' : 'chevronRight', size: 13 }),
                    h(SmallIcon, { kind: 'sliders', size: 12 }),
                    t('launchpad.advancedToggle')),
                    showAdvanced
                      ? h('div', { className: 'af-subpanel', style: { gap: 10 } },
                          // Target Folder (cwd) + Git Worktrees & auto git init
                          h('div', { className: 'af-field' },
                            h('label', { className: 'af-label', htmlFor: 'af-lp-target-cwd' }, t('launchpad.targetFolder')),
                            h('input', {
                              id: 'af-lp-target-cwd',
                              type: 'text',
                              className: 'af-input',
                              placeholder: t('launchpad.targetFolderPlaceholder'),
                              value: targetWorkspaceRoot,
                              onChange: e => setTargetWorkspaceRoot(e.target.value),
                            })),
                          h('div', { className: 'af-row-wrap', style: { gap: 14 } },
                            h(Switch, {
                              checked: useWorktrees,
                              label: t('launchpad.gitWorktrees'),
                              onChange: setUseWorktrees,
                            }),
                            h(Switch, {
                              checked: initGitTarget,
                              label: t('launchpad.initGitTarget'),
                              onChange: setInitGitTarget,
                            })),
                          h('div', { className: 'af-row-wrap', style: { gap: 10 } },
                            h(Segmented, {
                              value: qualityPreset,
                              options: [
                                { value: 'fast', label: t('preset.fast') },
                                { value: 'balanced', label: t('preset.balanced') },
                                { value: 'max', label: t('preset.max') },
                              ],
                              onChange: markQualityPreset,
                            }),
                            h(Segmented, {
                              value: approvalMode,
                              options: [
                                { value: 'review', label: t('popover.review') },
                                { value: 'auto', label: t('popover.auto') },
                              ],
                              onChange: markApprovalMode,
                            }),
                            h(Segmented, {
                              value: limitMode,
                              options: [
                                { value: 'none', label: t('limit.none') },
                                { value: 'quota', label: t('limit.quotaShort') },
                                { value: 'api-usd', label: t('limit.apiUsdShort') },
                              ],
                              onChange: markLimitMode,
                            }),
                            limitMode === 'api-usd'
                              ? h('input', {
                                  type: 'number', min: 0, step: 1, className: 'af-input',
                                  title: t('settings.budgetLabel'),
                                  'aria-label': t('settings.budgetLabel'),
                                  style: { width: 78, height: 29, textAlign: 'right' },
                                  value: budgetUsd,
                                  onChange: e => markBudgetUsd(Math.max(0, Number(e.target.value) || 0)),
                                })
                              : null,
                            limitMode !== 'none'
                              ? h('input', {
                                  type: 'number', min: 0, step: 0.5, className: 'af-input',
                                  title: t('launchpad.maxTokens'),
                                  'aria-label': t('launchpad.maxTokens'),
                                  placeholder: t('launchpad.maxTokensPlaceholder'),
                                  style: { width: 104, height: 29, textAlign: 'right' },
                                  value: maxTokens > 0 ? Math.round((maxTokens / 1_000_000) * 10) / 10 : 0,
                                  onChange: e => markMaxTokens(Math.max(0, Math.round((Number(e.target.value) || 0) * 1_000_000))),
                                })
                              : null),
                          limitMode === 'quota'
                            ? h(ProviderQuotaLimitsEditor, {
                                providers: snap?.catalog?.quotaProviders ?? [],
                                limits: quotaLimits,
                                compact: true,
                                onChange: markQuotaLimits,
                                t,
                              })
                            : null,
                          ...PRIMARY_ROLES.map(renderRoleOverrideRow),
                          h('button', {
                            type: 'button',
                            className: 'af-disclosure',
                            onClick: () => setShowAdvRoles(v => !v),
                          },
                          h(SmallIcon, { kind: showAdvRoles ? 'chevronDown' : 'chevronRight', size: 12 }),
                          tpl(t('popover.advancedRoles'), { n: ALL_ROLES.length })),
                          showAdvRoles ? ADVANCED_ROLES.map(renderRoleOverrideRow) : null)
                      : null),

                  // Primary + Secondary Launch CTAs
                  h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 8, paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                    h('button', {
                      type: 'button',
                      className: 'af-btn af-btn-ghost',
                      disabled: Boolean(busyMode) || !objective.trim(),
                      onClick: () => void handleDirectLaunch(null, null),
                    }, busyMode === 'skip' ? '…' : t('launchpad.skipToPlan')),
                    h('button', {
                      type: 'button',
                      className: 'af-btn af-btn-primary',
                      disabled: Boolean(busyMode) || !objective.trim(),
                      onClick: handleStartIntake,
                    },
                    busyMode === 'intake'
                      ? t('launchpad.startingIntake')
                      : h(Fragment, null, h(SmallIcon, { kind: 'sparkles', size: 13 }), t('launchpad.configureAndStart'))))))));
    }

