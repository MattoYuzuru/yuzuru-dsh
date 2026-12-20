    // -------------------------------------------------------------------------
    // Human-Readable Side Inspector (`GraphInspector`)
    // -------------------------------------------------------------------------

    function GraphInspector({
      run,
      selected,
      catalog,
      store,
      onOpenSession,
      onOpenArtifact,
      onOpenInDsh,
      sideMode = false,
      nowTick,
      t,
    }) {
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const [inspTab, setInspTab] = useState('summary');
      const [attemptIdx, setAttemptIdx] = useState(null);
      const [hintText, setHintText] = useState('');
      const [showHintBox, setShowHintBox] = useState(false);
      const [showSwapBox, setShowSwapBox] = useState(false);
      const [swapDraft, setSwapDraft] = useState({ provider: '', model: '', reasoningEffort: 'auto' });
      const [editDraft, setEditDraft] = useState(null);
      const [busyAction, setBusyAction] = useState(null);
      const [showProblemTech, setShowProblemTech] = useState(false);
      const [expandedChecks, setExpandedChecks] = useState(false);
      const [showEditStage, setShowEditStage] = useState(false);

      const node = selected?.kind === 'node' ? run?.graph?.nodes?.find(n => n.id === selected.id) : null;
      const edge = selected?.kind === 'edge' ? run?.graph?.edges?.find(e => e.id === selected.id) : null;
      const canEditPlan = ['awaiting-approval', 'paused'].includes(run?.status);

      const snapSettings = store?.getSnapshot?.()?.settings;
      const effQuotaAware = snapSettings?.quotaAwareAutoRouting !== false;
      const effQuotaGuard = snapSettings?.quotaGuardPercent ?? 15;
      const effQuotaLimits = run?.providerQuotaLimits ?? snapSettings?.providerQuotaLimits ?? null;

      // Reset transient inspector state ONLY when switching run or selection (NEVER on live graph.version bumps!)
      useEffect(() => {
        setAttemptIdx(null);
        setHintText('');
        setShowHintBox(false);
        setShowSwapBox(false);
        setShowProblemTech(false);
        setShowEditStage(false);
        setExpandedChecks(selected?.focus === 'critic');
        if (selected?.focus === 'critic') {
          setInspTab('details');
        } else if (selected) {
          setInspTab('summary');
        }
        if (node) {
          if (node.route?.provider && node.route?.model) {
            setSwapDraft({ ...node.route });
          } else {
            const pred = predictAutoRoute(catalog, node.role, {
              preset: run?.qualityPreset,
              quotaAware: effQuotaAware,
              quotaGuardPercent: effQuotaGuard,
              providerQuotaLimits: effQuotaLimits,
            });
            setSwapDraft(pred
              ? { provider: pred.model.provider, model: pred.model.id, reasoningEffort: pred.effort || 'auto', transport: pred.model.transportKind || 'auto' }
              : { provider: '', model: '', reasoningEffort: 'auto' });
          }
        }
      }, [run?.id, selected?.kind, selected?.id, selected?.focus]);

      // Keep Plan Editor draft synced with graph mutations without resetting active tab or typed hints
      useEffect(() => {
        if (node && canEditPlan) {
          setEditDraft({
            title: node.title,
            objective: node.objective,
            route: { ...(node.route ?? { provider: '', model: '', reasoningEffort: 'auto' }) },
            criticRoute: node.ralph?.criticRoute ? { ...node.ralph.criticRoute } : { provider: '', model: '', reasoningEffort: 'auto' },
            ralphEnabled: Boolean(node.ralph?.enabled),
            maxRounds: node.ralph?.maxRounds ?? 4,
            isolation: node.isolation || 'none',
          });
        } else {
          setEditDraft(null);
        }
      }, [run?.id, node?.id, canEditPlan, run?.graph?.version]);

      const wrapClass = `af-inspector${sideMode ? ' af-inspector-side' : ''}`;

      const copyPath = (rawPath) => {
        const target = String(rawPath ?? '').trim();
        if (!target) return;
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(target)
            .then(() => store?.showToast?.(t('artifacts.copiedToast'), 'success'))
            .catch(() => store?.showToast?.(target, 'info'));
        } else {
          store?.showToast?.(target, 'info');
        }
      };

      const runSafe = async (key, fn, okToast) => {
        setBusyAction(key);
        try {
          await fn();
          if (okToast) store?.showToast?.(okToast, 'success');
        } catch (err) {
          store?.showToast?.(tpl(t('toast.actionFailed'), { msg: err?.message || String(err) }), 'error');
        } finally {
          setBusyAction(null);
        }
      };

      // Sub-tabs Bar (`Сводка` | `Память` | `Детали`)
      const subTabsBar = h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 6 } },
        h(Segmented, {
          value: inspTab,
          options: [
            { value: 'summary', label: t('inspector.tab.summary') },
            { value: 'memory', label: t('inspector.tab.memory') },
            { value: 'details', label: t('inspector.tab.details') },
          ],
          onChange: setInspTab,
        }),
        inspTab === 'memory' && run
          ? h('button', {
              type: 'button',
              className: 'af-btn af-btn-sm af-btn-ghost',
              onClick: () => onOpenArtifact?.('MEMORY.md'),
            }, h(SmallIcon, { kind: 'file', size: 12 }), t('inspector.openMemoryMd'))
          : null);

      // Living Factory Memory Tab (`Память`)
      const renderMemoryTab = () => {
        const mem = run?.memory;
        const sections = [
          { key: 'verifiedFacts', label: t('memory.verifiedFacts'), items: mem?.verifiedFacts ?? [], isFiles: false, tone: 'success' },
          { key: 'decisions', label: t('memory.decisions'), items: mem?.decisions ?? [], isFiles: false, tone: 'accent' },
          { key: 'constraintsAndAccess', label: t('memory.constraintsAndAccess'), items: mem?.constraintsAndAccess ?? [], isFiles: false, tone: 'warn' },
          { key: 'producedArtifacts', label: t('memory.producedArtifacts'), items: mem?.producedArtifacts ?? [], isFiles: true, tone: 'info' },
          { key: 'openRisks', label: t('memory.openRisks'), items: mem?.openRisks ?? [], isFiles: false, tone: 'error' },
        ];
        const hasAny = sections.some(s => s.items.length > 0);
        if (!hasAny) {
          return h('div', { className: 'af-card' },
            h('div', { className: 'af-field-hint', style: { lineHeight: 1.55 } }, t('inspector.memoryEmpty')));
        }
        return h(Fragment, null,
          ...sections.filter(s => s.items.length > 0).map(sec =>
            h('div', { key: sec.key, className: 'af-card' },
              h('div', { className: 'af-card-title' },
                h('span', null, sec.label),
                h('span', { className: `af-badge af-tone-${sec.tone}` }, String(sec.items.length))),
              sec.isFiles
                ? h('div', { className: 'af-row-wrap', style: { gap: 5 } },
                    ...sec.items.map((p, idx) =>
                      h('button', {
                        key: `${sec.key}-${idx}`,
                        type: 'button',
                        className: 'af-file-pill',
                        onClick: () => onOpenArtifact?.(p),
                      }, p)))
                : renderSafeMarkdown(sec.items.map(x => `- ${x}`).join('\n'), { onFileClick: onOpenArtifact }))));
      };

      // Digest Spotlight when no node/edge is selected
      const renderDigestTab = () => {
        const digest = run?.digest;
        const primaryDeliverable = digest?.primaryDeliverables?.[0] ?? run?.memory?.producedArtifacts?.[0] ?? null;
        if (!digest && !primaryDeliverable) {
          return h('div', { className: 'af-card' },
            h('div', { className: 'af-card-title' }, t('inspector.digestTitle')),
            h('div', { className: 'af-field-hint', style: { lineHeight: 1.55 } }, t('inspector.noDigest')),
            h('div', { className: 'af-field-hint', style: { lineHeight: 1.5 } }, t('inspector.selectPrompt')));
        }
        return h(Fragment, null,
          digest
            ? h('div', { className: 'af-card' },
                h('div', { className: 'af-card-title' },
                  h('span', null, t('inspector.digestTitle')),
                  digest.statusNarrative ? h('span', { className: 'af-badge af-tone-accent' }, truncate(digest.statusNarrative, 28)) : null),
                digest.headline
                  ? h('div', { style: { fontWeight: 600, fontSize: 13, lineHeight: 1.45, color: 'var(--dsw-alias-label-primary)' } }, digest.headline)
                  : null,
                Array.isArray(digest.summaryBullets) && digest.summaryBullets.length > 0
                  ? renderSafeMarkdown(digest.summaryBullets.map(b => `- ${b}`).join('\n'), { onFileClick: onOpenArtifact })
                  : null)
            : null,
          primaryDeliverable
            ? h('div', { className: 'af-artifact-spotlight' },
                h('div', { className: 'af-card-title' }, `✦ ${t('inspector.primaryResultTitle')}`),
                h('div', { style: { fontFamily: 'var(--dsw-font-mono,monospace)', fontSize: 11.5, wordBreak: 'break-word' } }, primaryDeliverable),
                h('div', { className: 'af-row-wrap', style: { gap: 5 } },
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm af-btn-primary',
                    onClick: () => onOpenArtifact?.(primaryDeliverable),
                  }, h(SmallIcon, { kind: 'eye', size: 12 }), t('artifacts.preview')),
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm',
                    onClick: () => {
                      const artListing = run?.id ? store?.getSnapshot?.()?.artifactsByRunId?.[run.id]?.data : null;
                      const resolvedRel = artListing
                        ? (resolveArtifactPathInListing(primaryDeliverable, artListing) || primaryDeliverable)
                        : primaryDeliverable;
                      const matchedFile = artListing?.files?.find(f => f.relPath === resolvedRel) ?? null;
                      onOpenInDsh?.(run, resolvedRel, () => onOpenArtifact?.(primaryDeliverable), {
                        absolutePath: matchedFile?.absolutePath || null,
                        rootDir: artListing?.rootDir ?? null,
                      });
                    },
                  }, h(SmallIcon, { kind: 'external', size: 12 }), t('artifacts.openInDsh')),
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                    onClick: () => copyPath(primaryDeliverable),
                  }, h(SmallIcon, { kind: 'copy', size: 12 }), t('artifacts.copyPath'))))
            : null,
          Array.isArray(digest?.primaryDeliverables) && digest.primaryDeliverables.length > 1
            ? h('div', { className: 'af-card' },
                h('div', { className: 'af-card-title' }, t('inspector.deliverablesTitle')),
                h('div', { className: 'af-row-wrap', style: { gap: 5 } },
                  ...digest.primaryDeliverables.slice(1, 10).map((p, idx) =>
                    h('button', {
                      key: `dig-deliv-${idx}`,
                      type: 'button',
                      className: 'af-file-pill',
                      onClick: () => onOpenArtifact?.(p),
                    }, p))))
            : null);
      };

      // Memory Tab takes priority regardless of selection
      if (inspTab === 'memory') {
        return h('div', { className: wrapClass }, subTabsBar, renderMemoryTab());
      }

      // No selection -> Digest in Summary, prompt in Details
      if (!node && !edge) {
        return h('div', { className: wrapClass },
          subTabsBar,
          inspTab === 'summary'
            ? renderDigestTab()
            : h('div', { className: 'af-card' },
                h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: 1.55 } },
                  t('inspector.selectPrompt'))));
      }

      // Edge Inspector
      if (edge) {
        const fromNode = run?.graph?.nodes?.find(n => n.id === edge.from);
        const toNode = run?.graph?.nodes?.find(n => n.id === edge.to);
        const edgeTone = edge.kind === 'blocker' ? 'error' : edge.kind === 'intervention' ? 'warn' : 'accent';
        const payload = edge.lastPayload;
        const summaryLine = payload?.reason || payload?.rationale || payload?.summary || payload?.message || null;

        return h('div', { className: wrapClass },
          subTabsBar,
          h('div', { className: 'af-insp-head' },
            h('div', { className: 'af-insp-title' }, `${fromNode?.title || edge.from} → ${toNode?.title || edge.to}`),
            h('span', { className: `af-badge af-tone-${edgeTone}` }, t(`edge.kind.${edge.kind}`))),
          inspTab === 'summary'
            ? h('div', { className: 'af-card' },
                h('div', { className: 'af-card-title' },
                  h('span', null, t('inspector.payload')),
                  h('span', { className: 'af-badge af-tone-neutral' }, tpl(t('edge.transfers'), { n: edge.transferCount ?? 0 }))),
                summaryLine
                  ? h('div', { style: { fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' } },
                      edge.kind === 'blocker' ? humanizeErrorMessage(summaryLine, lang) : summaryLine)
                  : h('div', { className: 'af-field-hint' },
                      payload ? `${t(`edge.kind.${edge.kind}`)} (${edge.label || edge.kind})` : t('inspector.noPayload')))
            : h(CollapsibleSection, { title: t('inspector.techJson'), defaultOpen: true },
                payload
                  ? h('pre', { className: 'af-code' }, JSON.stringify(payload, null, 2))
                  : h('div', { className: 'af-field-hint' }, t('inspector.noPayload'))));
      }

      // Node Inspector (Summary vs Collapsible Details)
      const attempts = node.attempts ?? [];
      const activeIdx = attemptIdx !== null && attemptIdx < attempts.length ? attemptIdx : Math.max(0, attempts.length - 1);
      const currentAttempt = attempts[activeIdx] ?? null;
      const dedupedNotes = dedupeLearnings(node.learnings);
      const isProblem = node.status === 'blocked' || node.status === 'failed';
      const isLiveNode = node.status === 'running' || node.status === 'paused' || node.status === 'waiting-user';
      const canRecover = !canEditPlan && node.role !== 'orchestrator' && run?.status !== 'planning';

      const saveNodeEdits = () => runSafe('save', async () => {
        if (!editDraft || !run?.graph) return;
        const nextGraph = structuredClone(run.graph);
        const target = nextGraph.nodes.find(n => n.id === node.id);
        if (!target) return;
        target.title = editDraft.title.trim() || target.title;
        target.objective = editDraft.objective;
        target.route = editDraft.route;
        target.isolation = editDraft.isolation;
        const hasExplicitCritic = Boolean(editDraft.criticRoute?.provider || editDraft.criticRoute?.model);
        target.ralph = {
          ...(target.ralph ?? {}),
          enabled: editDraft.ralphEnabled,
          maxRounds: Math.max(1, Math.min(20, Number(editDraft.maxRounds) || 4)),
          criticRoute: hasExplicitCritic ? editDraft.criticRoute : null,
        };
        await store.runAction({ action: 'edit_plan', runId: run.id, graph: nextGraph });
      }, t('inspector.savedToast'));

      const doRespawn = () => runSafe('respawn', async () => {
        await store.runAction({
          action: 'kill_respawn_node',
          runId: run.id,
          nodeId: node.id,
          hint: hintText.trim() || undefined,
        });
        setHintText('');
        setShowHintBox(false);
      }, t('inspector.retriedToast'));

      const doStageSwap = (targetNodeId, nextRoute, { target = 'worker', applyMode = 'in-place' } = {}) => runSafe('swap', async () => {
        await store.swapNodeRoute(run.id, targetNodeId, nextRoute, { target, applyMode });
      }, t('route.swapSuccess'));

      const doRetryCriticOnly = (targetNodeId, criticRoute = null) => runSafe('retryCritic', async () => {
        await store.retryCriticOnly(run.id, targetNodeId, { criticRoute });
      }, t('route.criticRetrySuccess'));

      const doSwapRoute = (andRetry = false) => runSafe('swap', async () => {
        let resolvedRoute = swapDraft;
        if (!resolvedRoute?.provider && !resolvedRoute?.model) {
          const pred = predictAutoRoute(catalog, node.role, {
            preset: run?.qualityPreset,
            quotaAware: effQuotaAware,
            quotaGuardPercent: effQuotaGuard,
            providerQuotaLimits: effQuotaLimits,
          });
          if (!pred) {
            throw new Error(lang === 'ru' ? 'Выберите конкретную модель из списка' : 'Select a concrete model from the list');
          }
          resolvedRoute = {
            provider: pred.model.provider,
            model: pred.model.id,
            reasoningEffort: pred.effort || 'auto',
            transport: pred.model.transportKind || 'auto',
          };
          setSwapDraft(resolvedRoute);
        }
        await store.runAction({
          action: 'swap_node_route',
          runId: run.id,
          nodeId: node.id,
          route: resolvedRoute,
        });
        if (andRetry) {
          await store.runAction({
            action: 'kill_respawn_node',
            runId: run.id,
            nodeId: node.id,
            hint: hintText.trim() || undefined,
            route: resolvedRoute,
          });
          setHintText('');
          setShowHintBox(false);
        }
        setShowSwapBox(false);
      }, andRetry ? t('inspector.retriedToast') : t('inspector.modelSwappedToast'));

      const doSendHint = () => {
        if (!hintText.trim()) return;
        return runSafe('hint', async () => {
          await store.runAction({ action: 'send_hint', runId: run.id, nodeId: node.id, hint: hintText.trim() });
          setHintText('');
          setShowHintBox(false);
        }, t('inspector.hintSentToast'));
      };

      const rawErrorText = node.outputSummary
        || attempts.at(-1)?.killReason
        || attempts.at(-1)?.summary
        || run?.incidents?.filter(i => i.nodeId === node.id).at(-1)?.message
        || '';

      const planDirty = Boolean(canEditPlan && editDraft && (
        editDraft.title !== node.title
        || editDraft.objective !== node.objective
        || editDraft.isolation !== (node.isolation || 'none')
        || editDraft.ralphEnabled !== Boolean(node.ralph?.enabled)
        || Number(editDraft.maxRounds) !== Number(node.ralph?.maxRounds ?? 4)
        || JSON.stringify(editDraft.route) !== JSON.stringify(node.route ?? {})
        || JSON.stringify(editDraft.criticRoute) !== JSON.stringify(node.ralph?.criticRoute ?? { provider: '', model: '', reasoningEffort: 'auto' })
      ));

      const tierKey = node.tier ? `tier.${node.tier}` : null;
      const tierLabel = tierKey && t(tierKey) !== tierKey ? t(tierKey) : null;
      const hs = node.humanSummary;
      const artListing = run?.id ? store?.getSnapshot?.()?.artifactsByRunId?.[run.id]?.data : null;
      const rawProduced = [
        ...(Array.isArray(node.outputData?.actualArtifacts) ? node.outputData.actualArtifacts : []),
        ...(Array.isArray(node.outputData?.artifacts) ? node.outputData.artifacts : []),
        ...(Array.isArray(hs?.deliverables) ? hs.deliverables : []),
      ];
      // If a completed node returned an inline deliverable without explicit files, point to its auto-materialized deliverable.md
      if (node.status === 'completed' && rawProduced.length === 0 && typeof node.outputData?.deliverable === 'string' && node.outputData.deliverable.trim()) {
        rawProduced.push(`artifacts/${String(node.id).replace(/[^a-zA-Z0-9_-]/g, '-')}/deliverable.md`);
      }
      const verifiedDeliverables = [...new Set(rawProduced.map(p => String(p ?? '').trim()).filter(Boolean))];
      const plannedDeliverables = [...new Set(
        (Array.isArray(node.handoffArtifacts) ? node.handoffArtifacts : [])
          .map(p => String(p ?? '').trim())
          .filter(Boolean)
          .filter(p => !verifiedDeliverables.some(v => v === p || v.endsWith(`/${p}`))),
      )];
      // When listing is loaded, promote any planned deliverable that actually exists on disk into verifiedDeliverables
      const clickableDeliverables = [];
      const unmaterializedPlanned = [];
      for (const p of verifiedDeliverables) {
        if (artListing?.files?.length) {
          const matched = resolveArtifactPathInListing(p, artListing);
          const existsOnDisk = Boolean(matched && artListing.files.some(f => f.relPath === matched));
          if (existsOnDisk) clickableDeliverables.push(matched);
          else if (node.status === 'completed') clickableDeliverables.push(p);
          else unmaterializedPlanned.push(p);
        } else {
          clickableDeliverables.push(p);
        }
      }
      for (const p of plannedDeliverables) {
        if (artListing?.files?.length) {
          const matched = resolveArtifactPathInListing(p, artListing);
          const existsOnDisk = Boolean(matched && artListing.files.some(f => f.relPath === matched));
          if (existsOnDisk && !clickableDeliverables.includes(matched)) clickableDeliverables.push(matched);
          else if (!existsOnDisk) unmaterializedPlanned.push(p);
        } else {
          unmaterializedPlanned.push(p);
        }
      }

      const nodeHeader = h('div', { className: 'af-insp-head' },
        h('div', { className: 'af-insp-title' },
          h('span', null, `${ROLE_META[node.role]?.glyph ?? '◆'} ${node.title}`),
          h('span', { className: `af-badge af-tone-${STATUS_TONE[node.status] ?? 'neutral'}` }, statusLabel(node.status, t)),
          tierLabel ? h('span', { className: 'af-badge af-tone-neutral' }, tierLabel) : null),
        node.worktreeBranch ? h('span', { className: 'af-badge af-tone-neutral' }, `⎇ ${node.worktreeBranch}`) : null);

      // Details Tab: Collapsible Technical Forensics (controlled React accordions — zero 1Hz bounce!)
      if (inspTab === 'details') {
        return h('div', { className: wrapClass },
          subTabsBar,
          nodeHeader,

          // Accordion 1: Stage Objective & Acceptance Criteria
          (node.objective || (node.acceptanceCriteria?.length ?? 0) > 0)
            ? h(CollapsibleSection, { title: t('inspector.objective'), defaultOpen: true },
                node.objective ? renderSafeMarkdown(node.objective, { onFileClick: onOpenArtifact }) : null,
                (node.acceptanceCriteria?.length ?? 0) > 0
                  ? h(Fragment, null,
                      h('div', { className: 'af-card-title', style: { marginTop: 4 } }, t('inspector.criteria')),
                      ...node.acceptanceCriteria.map((c, i) =>
                        h('div', { key: i, style: { fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.45 } }, `• ${c}`)))
                  : null)
            : null,

          // Accordion 2: Unified Worker / Critic Route Editor
          h(CollapsibleSection, {
            title: t('inspector.route'),
            badge: t(`role.${node.role}`),
            defaultOpen: true,
          },
          h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 6 } },
            h('span', { style: { fontFamily: 'var(--dsw-font-mono,monospace)', fontSize: 12 } },
              `${node.route?.model || node.route?.provider || t('common.effortAuto')}${node.route?.reasoningEffort && node.route.reasoningEffort !== 'auto' ? ` · ${node.route.reasoningEffort}` : ''}`),
            node.route?.transport && node.route.transport !== 'auto'
              ? h('span', { className: 'af-badge af-tone-neutral' }, ['external-cli', 'external-subagent'].includes(node.route.transport) ? 'CLI' : 'API')
              : null),
          node.route?.selectionReason
            ? h('div', { className: 'af-field-hint' }, `${t('inspector.whyAuto')}: ${node.route.selectionReason}`)
            : null,
          node.role !== 'orchestrator' && run?.status !== 'planning'
            ? h(StageRouteEditor, {
                run,
                node,
                catalog,
                onSwapRoute: doStageSwap,
                onRetryCriticOnly: doRetryCriticOnly,
                busy: Boolean(busyAction),
                t,
              })
            : null),

          // Accordion 3: Attempt History
          h(CollapsibleSection, {
            title: t('inspector.attempts'),
            badge: attempts.length,
            defaultOpen: attempts.length > 0,
          },
          attempts.length === 0
            ? h('div', { className: 'af-field-hint' }, t('inspector.noAttempts'))
            : h(Fragment, null,
                h('div', { className: 'af-attempt-tabs' },
                  attempts.map((att, idx) => {
                    const icon = att.status === 'passed' ? '✓'
                      : att.status === 'running' ? '●'
                      : att.status === 'changes-requested' ? '↻' : '✕';
                    return h('button', {
                      key: att.attemptNumber ?? idx,
                      type: 'button',
                      className: `af-attempt-tab${idx === activeIdx ? ' is-active' : ''}`,
                      onClick: () => setAttemptIdx(idx),
                    }, `${tpl(t('inspector.attemptLabel'), { n: att.attemptNumber ?? idx + 1 })} ${icon}`);
                  })),
                currentAttempt
                  ? h(Fragment, null,
                      h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 6, fontSize: 11.5 } },
                        h('div', { className: 'af-row', style: { gap: 6 } },
                          h('span', { className: `af-badge af-tone-${STATUS_TONE[currentAttempt.status] ?? 'neutral'}` },
                            statusLabel(currentAttempt.status, t)),
                          currentAttempt.roundNumber
                            ? h('span', { className: 'af-field-hint' }, tpl(t('inspector.roundLabel'), { n: currentAttempt.roundNumber }))
                            : null),
                        h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } },
                          [
                            fmtDuration((currentAttempt.endedAt ?? nowTick) - (currentAttempt.startedAt ?? nowTick), lang),
                            currentAttempt.usage?.totalTokens ? `${fmtTokens(currentAttempt.usage.totalTokens)} ${t('common.tokUnit')}` : null,
                            run?.limitMode === 'api-usd' && currentAttempt.costUsd ? fmtUsd(currentAttempt.costUsd) : null,
                          ].filter(Boolean).join(' · '))),
                      h('div', { style: { fontFamily: 'var(--dsw-font-mono,monospace)', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                        `${currentAttempt.route?.model || currentAttempt.route?.provider || t('common.effortAuto')}${currentAttempt.route?.reasoningEffort && currentAttempt.route.reasoningEffort !== 'auto' ? ` · ${currentAttempt.route.reasoningEffort}` : ''}`),
                      currentAttempt.killedBy
                        ? h('div', { className: 'af-badge af-tone-error', style: { alignSelf: 'flex-start', whiteSpace: 'normal' } },
                            `${t('inspector.killedBy')} ${humanizeKilledBy(currentAttempt.killedBy, lang)}${currentAttempt.killReason ? `: ${humanizeKillReason(currentAttempt.killReason, lang)}` : ''}`)
                        : null,
                      currentAttempt.summary
                        ? renderSafeMarkdown(currentAttempt.summary, { onFileClick: onOpenArtifact })
                        : null,
                      currentAttempt.childSessionId || currentAttempt.criticSessionId
                        ? h('div', { className: 'af-row-wrap', style: { gap: 6 } },
                            currentAttempt.childSessionId
                              ? h('button', {
                                  type: 'button', className: 'af-btn af-btn-sm',
                                  onClick: () => onOpenSession?.(currentAttempt.childSessionId),
                                }, t('controls.openSession'))
                              : null,
                            currentAttempt.criticSessionId
                              ? h('button', {
                                  type: 'button', className: 'af-btn af-btn-sm',
                                  onClick: () => onOpenSession?.(currentAttempt.criticSessionId),
                                }, t('controls.openCriticSession'))
                              : null)
                        : null,
                      (currentAttempt.criticVerdict || (currentAttempt.criticFindings?.length ?? 0) > 0)
                        ? h('div', { className: 'af-col', style: { gap: 5, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                            h('div', { className: 'af-row-between' },
                              h('span', { className: 'af-card-title' }, t('inspector.findings')),
                              currentAttempt.criticVerdict
                                ? h('span', { className: `af-badge af-tone-${STATUS_TONE[currentAttempt.criticVerdict] ?? 'neutral'}` },
                                    statusLabel(currentAttempt.criticVerdict, t))
                                : null),
                            ...(currentAttempt.criticFindings ?? []).map((f, i) =>
                              h('div', { key: i, className: 'af-code' },
                                `[${f.severity || 'note'}] ${f.path ? `${f.path}${f.line ? `:${f.line}` : ''} — ` : ''}${f.evidence || ''}${f.suggestion ? `\n→ ${f.suggestion}` : ''}`)))
                        : null,
                      (currentAttempt.checks?.length ?? 0) > 0
                        ? h('div', { className: 'af-col', style: { gap: 5, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                            h('button', {
                              type: 'button',
                              className: 'af-disclosure',
                              onClick: () => setExpandedChecks(v => !v),
                            },
                            h(SmallIcon, { kind: expandedChecks ? 'chevronDown' : 'chevronRight', size: 12 }),
                            `${t('inspector.checks')} (${currentAttempt.checks.filter(c => c.passed).length}/${currentAttempt.checks.length})`),
                            expandedChecks
                              ? currentAttempt.checks.map((c, i) =>
                                  h('div', { key: i, className: 'af-col', style: { gap: 3 } },
                                    h('div', { className: 'af-row-between', style: { fontSize: 11.5 } },
                                      h('span', null, `${c.passed ? '✓' : '✕'} ${c.name}`),
                                      h('span', { className: `af-badge af-tone-${c.passed ? 'success' : 'error'}` },
                                        c.passed ? t('inspector.checkPass') : tpl(t('inspector.checkFail'), { code: c.exitCode ?? 1 }))),
                                    c.outputTail ? h('pre', { className: 'af-code' }, c.outputTail) : null))
                              : null)
                        : null)
                  : null)),

          // Accordion 4: Notes between attempts
          dedupedNotes.length > 0
            ? h(CollapsibleSection, {
                title: tpl(t('inspector.learnings'), { n: dedupedNotes.length }),
                defaultOpen: false,
              },
              ...dedupedNotes.map((l, i) =>
                h('div', { key: i, style: { fontSize: 11.5, lineHeight: 1.45, color: 'var(--dsw-alias-label-secondary)' } }, `${i + 1}. ${l}`)))
            : null);
      }

      // Default Summary Tab (`Сводка`): Human-First Narrator Summary + Active/Problem Controls + Plan Editor
      return h('div', { className: wrapClass },
        subTabsBar,
        nodeHeader,

        // 1. Prominent Problem Card when blocked or failed (with unified StageRouteEditor & Retry Critic Only)
        isProblem
          ? h('div', { className: 'af-problem-card' },
              h('div', { className: 'af-row', style: { gap: 6, fontWeight: 600, color: 'var(--dsw-alias-state-error-primary)' } },
                h(SmallIcon, { kind: 'alert', size: 15 }),
                h('span', null, t('inspector.problemTitle'))),
              h('div', { style: { fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' } },
                humanizeErrorMessage(rawErrorText, lang)),
              rawErrorText
                ? h(Fragment, null,
                    h('button', {
                      type: 'button',
                      className: 'af-disclosure',
                      onClick: () => setShowProblemTech(v => !v),
                    }, h(SmallIcon, { kind: showProblemTech ? 'chevronDown' : 'chevronRight', size: 12 }), t('inspector.problemDetail')),
                    showProblemTech ? h('pre', { className: 'af-code' }, rawErrorText) : null)
                : null,
              h('div', { className: 'af-col', style: { gap: 6 } },
                h('div', { className: 'af-row-wrap', style: { gap: 6 } },
                  h('button', {
                    type: 'button',
                    className: 'af-btn af-btn-sm af-btn-primary',
                    style: { flex: 1 },
                    disabled: Boolean(busyAction),
                    onClick: doRespawn,
                  }, busyAction === 'respawn' ? '…' : h(SmallIcon, { kind: 'reset', size: 13 }), t('controls.respawn')),
                  node.ralph?.enabled
                    ? h('button', {
                        type: 'button',
                        className: 'af-btn af-btn-sm',
                        disabled: Boolean(busyAction),
                        onClick: () => doRetryCriticOnly(node.id, null),
                      }, h(SmallIcon, { kind: 'reset', size: 12 }), t('route.retryCriticOnly'))
                    : null),
                h(StageRouteEditor, {
                  run,
                  node,
                  catalog,
                  onSwapRoute: doStageSwap,
                  onRetryCriticOnly: doRetryCriticOnly,
                  busy: Boolean(busyAction),
                  t,
                }),
                h('button', {
                  type: 'button',
                  className: 'af-disclosure',
                  onClick: () => setShowHintBox(v => !v),
                }, h(SmallIcon, { kind: showHintBox ? 'chevronDown' : 'chevronRight', size: 13 }), t('controls.addGuidance')),
                showHintBox
                  ? h('div', { className: 'af-col', style: { gap: 6 } },
                      h('textarea', {
                        className: 'af-textarea af-auto-ta',
                        rows: 2,
                        placeholder: t('inspector.hintPlaceholder'),
                        value: hintText,
                        onChange: e => setHintText(e.target.value),
                        onKeyDown: (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && hintText.trim()) { e.preventDefault(); void doSendHint(); } },
                      }),
                      h('button', {
                        type: 'button',
                        className: 'af-btn af-btn-sm af-btn-block',
                        disabled: Boolean(busyAction) || !hintText.trim(),
                        onClick: doSendHint,
                      }, busyAction === 'hint' ? '…' : t('controls.sendHint')))
                  : null))
          : null,

        // 2. Live Running / Paused / Pending Stage Route & Guidance Controls (unified StageRouteEditor!)
        !isProblem && node.role !== 'orchestrator' && run?.status !== 'planning' && run?.status !== 'awaiting-approval' && (isLiveNode || node.status === 'pending' || run?.status === 'paused')
          ? h('div', { className: 'af-card' },
              h('div', { className: 'af-card-title' },
                h('span', null, isLiveNode ? t('inspector.livePhase') : t('inspector.route')),
                node.currentPhase?.phase
                  ? h('span', { className: 'af-badge af-tone-accent' },
                      `${t(`phase.${node.currentPhase.phase}`)}${node.currentPhase.maxRounds > 1 ? ` · ${tpl(t('phase.roundShort'), { round: node.currentPhase.round ?? 1, max: node.currentPhase.maxRounds })}` : ''}`)
                  : null),
              isLiveNode && (node.currentPhase?.startedAt || node.currentPhase?.updatedAt)
                ? h('div', { className: 'af-field-hint' },
                    tpl(t('progress.elapsed'), { time: fmtDuration(Math.max(0, nowTick - (node.currentPhase.startedAt ?? node.currentPhase.updatedAt)), lang) }))
                : null,
              h(StageRouteEditor, {
                run,
                node,
                catalog,
                onSwapRoute: doStageSwap,
                onRetryCriticOnly: doRetryCriticOnly,
                busy: Boolean(busyAction),
                t,
              }),
              h('div', { className: 'af-row-wrap', style: { gap: 6 } },
                isLiveNode
                  ? h('button', {
                      type: 'button', className: 'af-btn af-btn-sm af-btn-danger', disabled: Boolean(busyAction),
                      onClick: doRespawn,
                    }, busyAction === 'respawn' ? '…' : t('controls.respawn'))
                  : null,
                canEditPlan && run?.status === 'paused'
                  ? h('button', {
                      type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                      onClick: () => setShowEditStage(v => !v),
                    }, showEditStage ? t('inspector.doneEditing') : t('inspector.editStage'))
                  : null,
                h('button', {
                  type: 'button', className: 'af-disclosure',
                  onClick: () => setShowHintBox(v => !v),
                }, h(SmallIcon, { kind: showHintBox ? 'chevronDown' : 'chevronRight', size: 13 }), t('controls.addGuidance'))),
              showHintBox
                ? h('div', { className: 'af-col', style: { gap: 6 } },
                    h('textarea', {
                      className: 'af-textarea af-auto-ta',
                      rows: 2,
                      placeholder: t('inspector.hintPlaceholder'),
                      value: hintText,
                      onChange: e => setHintText(e.target.value),
                      onKeyDown: (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && hintText.trim()) { e.preventDefault(); void doSendHint(); } },
                    }),
                    h('button', {
                      type: 'button', className: 'af-btn af-btn-sm af-btn-block',
                      disabled: Boolean(busyAction) || !hintText.trim(),
                      onClick: doSendHint,
                    }, busyAction === 'hint' ? '…' : t('controls.sendHint')))
                : null)
          : null,

        // 3. Inline Plan Editor (auto-open in awaiting-approval; toggled via "Edit stage" when paused so Summary stays visible!)
        canEditPlan && editDraft && (run?.status === 'awaiting-approval' || showEditStage)
          ? h('div', { className: 'af-card' },
              h('div', { className: 'af-field' },
                h('label', { className: 'af-label' }, t('inspector.stageTitle')),
                h('input', {
                  className: 'af-input',
                  value: editDraft.title,
                  onChange: e => setEditDraft(d => ({ ...d, title: e.target.value })),
                })),
              h('div', { className: 'af-field' },
                h('label', { className: 'af-label' }, t('inspector.route')),
                h(RouteSelector, {
                  catalog,
                  value: editDraft.route,
                  role: node.role,
                  preset: run?.qualityPreset,
                  quotaAware: effQuotaAware,
                  quotaGuardPercent: effQuotaGuard,
                  providerQuotaLimits: effQuotaLimits,
                  onChange: route => setEditDraft(d => ({ ...d, route })),
                  t,
                })),
              h('div', { className: 'af-toggle-row' },
                h('span', { className: 'af-label' }, t('inspector.ralphToggle')),
                h(Switch, {
                  checked: editDraft.ralphEnabled,
                  label: t('inspector.ralphToggle'),
                  onChange: ralphEnabled => setEditDraft(d => ({ ...d, ralphEnabled })),
                })),
              editDraft.ralphEnabled
                ? h('div', { className: 'af-field' },
                    h('label', { className: 'af-label' }, t('inspector.criticRoute')),
                    h(RouteSelector, {
                      catalog,
                      value: editDraft.criticRoute,
                      role: 'critic',
                      preset: run?.qualityPreset,
                      quotaAware: effQuotaAware,
                      quotaGuardPercent: effQuotaGuard,
                      providerQuotaLimits: effQuotaLimits,
                      onChange: criticRoute => setEditDraft(d => ({ ...d, criticRoute })),
                      t,
                    }))
                : null,
              h('div', { className: 'af-grid-2' },
                h('div', { className: 'af-field' },
                  h('label', { className: 'af-label' }, t('inspector.ralphRounds')),
                  h('input', {
                    type: 'number', min: 1, max: 20, className: 'af-input',
                    disabled: !editDraft.ralphEnabled,
                    value: editDraft.maxRounds,
                    onChange: e => setEditDraft(d => ({ ...d, maxRounds: Number(e.target.value) })),
                  })),
                h('div', { className: 'af-field' },
                  h('label', { className: 'af-label' }, t('inspector.isolation')),
                  h('select', {
                    className: 'af-select', value: editDraft.isolation,
                    onChange: e => setEditDraft(d => ({ ...d, isolation: e.target.value })),
                  },
                  h('option', { value: 'none' }, t('inspector.iso.none')),
                  h('option', { value: 'git-worktree' }, t('inspector.iso.git-worktree')),
                  h('option', { value: 'artifact-subdir' }, t('inspector.iso.artifact-subdir'))))),
              h('div', { className: 'af-field' },
                h('label', { className: 'af-label' }, t('inspector.objective')),
                h('textarea', {
                  className: 'af-textarea', value: editDraft.objective,
                  onChange: e => setEditDraft(d => ({ ...d, objective: e.target.value })),
                })),
              h('div', { className: 'af-row-between' },
                h('span', { className: 'af-field-hint' }, planDirty ? t('settings.unsaved') : ''),
                h('button', {
                  type: 'button',
                  className: 'af-btn af-btn-sm af-btn-primary',
                  disabled: Boolean(busyAction) || !planDirty,
                  onClick: saveNodeEdits,
                }, busyAction === 'save' ? '…' : t('controls.saveNode'))))
          : null,

        // 4. Human-First Narrator Summary Card (STAYS VISIBLE on paused/blocked! Hidden only during awaiting-approval plan editor)
        run?.status !== 'awaiting-approval'
          ? h('div', { className: 'af-card' },
              h('div', { className: 'af-card-title' },
                h('span', null, t('inspector.outputSummary')),
                h('span', { style: { fontFamily: 'var(--dsw-font-mono,monospace)', fontSize: 10.5, textTransform: 'none', fontWeight: 500 } },
                  truncate(node.route?.model || node.route?.provider || t('common.effortAuto'), 24))),
              // Verification & Autonomous Continuation Badges
              (() => {
                const lastAtt = attempts.at(-1);
                const attChecks = Array.isArray(lastAtt?.checks) ? lastAtt.checks : [];
                const passedChecks = attChecks.filter(c => c.passed).length;
                const lastFo = Array.isArray(node.failoverHistory) && node.failoverHistory.length > 0
                  ? node.failoverHistory[node.failoverHistory.length - 1]
                  : null;
                if (attChecks.length === 0 && lastAtt?.criticVerdict !== 'pass' && !lastFo) return null;
                return h('div', { className: 'af-row-wrap', style: { gap: 5 } },
                  attChecks.length > 0
                    ? h('span', { className: 'af-badge-verify' }, `${tpl(t('verify.checksShort'), { passed: passedChecks, total: attChecks.length })}${passedChecks === attChecks.length ? ' ✓' : ''}`)
                    : null,
                  lastAtt?.criticVerdict === 'pass'
                    ? h('span', { className: 'af-badge-verify' }, t('verify.criticPass'))
                    : null,
                  lastFo
                    ? h('span', { className: 'af-badge-failover' },
                        `↻ ${t('failover.autoContinued')} · ${lastFo.to?.model || lastFo.to?.provider || '?'}${lastFo.effortCompensation?.steps > 0 ? ` · ${tpl(t('failover.effortUp'), { from: lastFo.effortCompensation.from, to: lastFo.effortCompensation.to })}` : ''}`)
                    : null);
              })(),
              hs
                ? h(Fragment, null,
                    hs.headline ? h('div', { style: { fontWeight: 600, fontSize: 13, lineHeight: 1.45 } }, hs.headline) : null,
                    Array.isArray(hs.bullets) && hs.bullets.length > 0
                      ? renderSafeMarkdown(hs.bullets.map(b => `- ${b}`).join('\n'), { onFileClick: onOpenArtifact })
                      : null,
                    hs.criticSummary
                      ? h('div', { className: 'af-subpanel', style: { gap: 3, padding: '7px 10px' } },
                          h('span', { className: 'af-label' }, t('inspector.criticCheckTitle')),
                          h('span', { style: { fontSize: 12, lineHeight: 1.45 } }, hs.criticSummary))
                      : null)
                : (node.outputSummary && !isProblem
                    ? renderSafeMarkdown(truncate(node.outputSummary, 480), { onFileClick: onOpenArtifact })
                    : h('div', { className: 'af-field-hint', style: { lineHeight: 1.5 } },
                        node.objective ? truncate(node.objective, 220) : t('inspector.noAttempts'))),
              clickableDeliverables.length > 0
                ? h('div', { className: 'af-col', style: { gap: 5, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                    h('span', { className: 'af-card-title' }, t('inspector.deliverablesTitle')),
                    h('div', { className: 'af-row-wrap', style: { gap: 5 } },
                      ...clickableDeliverables.map((p, idx) =>
                        h('button', {
                          key: `nd-${idx}`,
                          type: 'button',
                          className: 'af-file-pill',
                          onClick: () => onOpenArtifact?.(p),
                        }, p))))
                : null,
              unmaterializedPlanned.length > 0
                ? h('div', { className: 'af-col', style: { gap: 5, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                    h('span', { className: 'af-card-title' }, t('inspector.plannedArtifacts')),
                    h('div', { className: 'af-row-wrap', style: { gap: 5 } },
                      ...unmaterializedPlanned.map((p, idx) =>
                        h('span', {
                          key: `np-${idx}`,
                          className: 'af-file-pill-planned',
                          title: t('artifacts.notMaterialized'),
                        }, p))))
                : null,
              // Concise key stats + quick recovery on terminal runs
              h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 6, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                h('span', { className: 'af-field-hint' },
                  `${t(`role.${node.role}`)}${attempts.length > 0 ? ` · ${t('inspector.attempts')}: ${attempts.length}` : ''}`),
                h('button', {
                  type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                  onClick: () => setInspTab('details'),
                }, t('inspector.tab.details'))),
              canRecover && !isProblem && !isLiveNode && ['completed', 'partial', 'skipped', 'stopped', 'cancelled', 'blocked', 'failed'].includes(run?.status)
                ? h('div', { className: 'af-col', style: { gap: 6 } },
                    h('div', { className: 'af-row-wrap', style: { gap: 6 } },
                      h('button', { type: 'button', className: 'af-btn af-btn-sm', disabled: Boolean(busyAction), onClick: doRespawn }, t('controls.respawn')),
                      h('button', { type: 'button', className: 'af-btn af-btn-sm af-btn-ghost', disabled: Boolean(busyAction), onClick: () => setShowSwapBox(v => !v) }, t('controls.swapModel'))),
                    showSwapBox
                      ? h(StageRouteEditor, {
                          run,
                          node,
                          catalog,
                          onSwapRoute: doStageSwap,
                          onRetryCriticOnly: doRetryCriticOnly,
                          busy: Boolean(busyAction),
                          t,
                        })
                      : null)
                : null)
          : null);
    }

    // -------------------------------------------------------------------------
    // Useful Overview Dashboard (`FactoryDashboard`)
    // -------------------------------------------------------------------------

    function FactoryDashboard({ visible = true, run, catalog, store = null, liveProgress, nowTick, onSelectNode, t }) {
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const tel = run?.telemetry;
      const sc = run?.scorecard;
      const [refreshingQuotas, setRefreshingQuotas] = useState(false);

      // Refresh live provider quotas automatically when opening Dashboard and periodically while running
      useEffect(() => {
        if (!visible || !store || typeof store.refreshQuotas !== 'function') return undefined;
        void store.refreshQuotas(run?.id ?? null);
        if (run?.status !== 'running') return undefined;
        const id = setInterval(() => { void store.refreshQuotas(run?.id ?? null); }, 20_000);
        return () => clearInterval(id);
      }, [visible, store, run?.id, run?.status]);

      // ALL hooks MUST execute unconditionally before any early return (React Rules of Hooks)
      const quotaEntries = useMemo(() => {
        const byId = new Map();
        const quotaLimits = run?.providerQuotaLimits ?? {};
        for (const qp of catalog?.quotaProviders ?? []) {
          if (!qp?.id) continue;
          byId.set(qp.id, {
            id: qp.id,
            name: qp.name || qp.id,
            status: qp.status,
            tone: qp.tone || 'neutral',
            currentPercent: qp.remainingPercent ?? null,
            deltaPercent: null,
            windows: qp.windows ?? [],
            secondaryGroups: qp.secondaryGroups ?? [],
            balanceText: qp.balanceText ?? null,
            limit: quotaLimits[qp.id] ?? null,
          });
        }
        for (const [id, qu] of Object.entries(tel?.quotaUsage ?? {})) {
          const prev = byId.get(id) ?? {};
          byId.set(id, {
            ...prev,
            id: qu.id || id,
            name: qu.name || prev.name || id,
            status: qu.status || prev.status || 'ok',
            tone: qu.tone || prev.tone || 'neutral',
            currentPercent: qu.currentPercent ?? prev.currentPercent ?? null,
            deltaPercent: typeof qu.deltaPercent === 'number' ? qu.deltaPercent : null,
            windows: (qu.windows?.length ? qu.windows : prev.windows) ?? [],
            secondaryGroups: (qu.secondaryGroups?.length ? qu.secondaryGroups : prev.secondaryGroups) ?? [],
            balanceText: qu.balanceText ?? prev.balanceText ?? null,
            limit: quotaLimits[qu.id || id] ?? prev.limit ?? null,
          });
        }
        return [...byId.values()];
      }, [catalog?.quotaProviders, tel?.quotaUsage, run?.providerQuotaLimits]);

      if (!run) {
        return h('div', { className: 'af-empty' }, h('div', null, t('dash.noData')));
      }

      const routes = Object.values(tel?.byRoute ?? {}).sort((a, b) => (b.buckets?.totalTokens ?? 0) - (a.buckets?.totalTokens ?? 0));
      const byNode = Object.values(tel?.byNode ?? {});

      // Derive role + duration per route (prefer `rt.durationMs` directly, fallback to node sum)
      const routeRows = routes.map((rt) => {
        const rolesSet = new Set();
        let nodeDurSum = 0;
        for (const n of run.graph?.nodes ?? []) {
          if (n.route?.provider === rt.provider && n.route?.model === rt.model) {
            rolesSet.add(n.role);
            nodeDurSum += tel?.byNode?.[n.id]?.durationMs ?? 0;
          }
          if (n.ralph?.criticRoute?.provider === rt.provider && n.ralph?.criticRoute?.model === rt.model) {
            rolesSet.add('critic');
          }
        }
        const roles = [...rolesSet];
        const durMs = (Number.isFinite(rt.durationMs) && rt.durationMs > 0) ? rt.durationMs : nodeDurSum;
        const b = rt.buckets ?? {};
        const inTotal = (b.uncachedInputTokens ?? 0) + (b.cacheReadTokens ?? 0) + (b.cacheWriteTokens ?? 0);
        const cachePct = inTotal > 0 ? Math.round(((b.cacheReadTokens ?? 0) / inTotal) * 100) : 0;
        return { ...rt, roles, durMs, cachePct };
      });

      const bottlenecks = [...byNode]
        .sort((a, b) => ((b.respawns * 3 + b.rejects * 2) - (a.respawns * 3 + a.rejects * 2)) || (b.durationMs - a.durationMs))
        .slice(0, 6);

      const spans = run.timeline ?? [];
      const minT = spans.length ? Math.min(...spans.map(s => s.startedAt)) : (run.startedAt ?? run.createdAt);
      const maxT = spans.length ? Math.max(...spans.map(s => s.endedAt ?? nowTick), minT + 1000) : minT + 1000;
      const totalSpan = Math.max(1, maxT - minT);

      // KPI values
      const etaText = formatEtaRange(liveProgress, lang, run.status);
      const timeHeadline = fmtDuration(liveProgress.elapsedMs, lang);
      const timeSub = run.status === 'completed'
        ? tpl(t('progress.doneIn'), { time: timeHeadline })
        : (etaText
            ? (etaText === t('eta.calibrating') ? etaText : tpl(t('progress.eta'), { time: etaText }))
            : statusLabel(run.status, t));

      const limitModeLabel = run.limitMode === 'quota'
        ? t('limit.chipQuota')
        : run.limitMode === 'api-usd'
          ? t('limit.chipApi')
          : t('limit.chipUnlimited');
      const lowestQuota = quotaEntries
        .filter(q => typeof q.currentPercent === 'number')
        .sort((a, b) => a.currentPercent - b.currentPercent)[0] ?? null;
      const quotaHeadline = run.limitMode === 'api-usd'
        ? `${tel?.costIncomplete ? '≈ ' : ''}${fmtUsd(tel?.totalUsd ?? 0)}`
        : (lowestQuota ? `${Math.round(lowestQuota.currentPercent)}%` : fmtTokens(tel?.buckets?.totalTokens ?? 0));
      const quotaSub = run.limitMode === 'api-usd'
        ? `${limitModeLabel}${run.budgetUsd ? ` / ${fmtUsd(run.budgetUsd)}` : ''}`
        : (lowestQuota ? `${lowestQuota.name} · ${fmtTokens(tel?.buckets?.totalTokens ?? 0)} ${t('common.tokUnit')}` : `${limitModeLabel} · ${t('dash.cacheHit')} ${Math.round((tel?.cacheHitRatio ?? 0) * 100)}%`);

      // Honest check pass rate: render `—` when `gatePassRate` is null OR `totalChecks === 0` (V1 persisted runs!), NEVER fake 100%!
      const gateRateText = (sc && typeof sc.gatePassRate === 'number' && (sc.totalChecks === undefined || sc.totalChecks > 0))
        ? `${Math.round(sc.gatePassRate * 100)}%`
        : '—';

      return h('div', { className: 'af-scroll' },
        // 4 Top KPI Cards
        h('div', { className: 'af-kpi-grid' },
          h('div', { className: 'af-kpi' },
            h('div', { className: 'af-kpi-label' }, t('dash.progress')),
            h('div', { className: 'af-kpi-val' }, `${liveProgress.percent}%`),
            h('div', { className: 'af-meter', style: { flex: 'none', width: '100%' } },
              h('div', {
                className: `af-meter-fill${run.status === 'completed' ? ' is-ok' : (run.status === 'blocked' || run.status === 'failed') ? ' is-err' : ''}`,
                style: { width: `${liveProgress.percent}%` },
              })),
            h('div', { className: 'af-kpi-sub' },
              tpl(t('progress.stages'), {
                done: liveProgress.completedWorkers,
                total: liveProgress.totalWorkers || liveProgress.totalNodes,
                pct: liveProgress.percent,
              }))),

          h('div', { className: 'af-kpi' },
            h('div', { className: 'af-kpi-label' }, t('dash.time')),
            h('div', { className: 'af-kpi-val' }, timeHeadline),
            h('div', { className: 'af-kpi-sub' }, timeSub)),

          h('div', { className: 'af-kpi' },
            h('div', { className: 'af-kpi-label' },
              h('span', null, t('dash.modelsQuota')),
              tel?.costIncomplete
                ? h('span', { className: 'af-badge-partial', title: t('verify.partialCostTip'), style: { marginLeft: 6 } }, t('verify.partialCost'))
                : null),
            h('div', { className: 'af-kpi-val' }, quotaHeadline),
            h('div', { className: 'af-kpi-sub' }, quotaSub)),

          h('div', { className: 'af-kpi' },
            h('div', { className: 'af-kpi-label' }, t('dash.quality')),
            h('div', { className: 'af-kpi-val' }, `${t('dash.gateRate')}: ${gateRateText}`),
            h('div', { className: 'af-kpi-sub' },
              `${tpl(t('dash.caught'), { n: sc?.defectsCaughtByCritic ?? 0 })} · ${tpl(t('dash.respawns'), { n: sc?.totalRespawns ?? 0 })}`))),

        // Live Provider Quotas Card
        h('div', { className: 'af-card' },
          h('div', { className: 'af-card-title' },
            h('span', null, t('dash.liveQuotas')),
            store && typeof store.refreshQuotas === 'function'
              ? h('button', {
                  type: 'button',
                  className: 'af-btn af-btn-sm af-btn-ghost',
                  disabled: refreshingQuotas,
                  onClick: () => {
                    setRefreshingQuotas(true);
                    void store.refreshQuotas(run.id).finally(() => setRefreshingQuotas(false));
                  },
                }, h(SmallIcon, { kind: 'reset', size: 12 }), t('dash.refreshQuotas'))
              : null),
          quotaEntries.length === 0
            ? h('div', { className: 'af-field-hint' }, t('dash.noQuotas'))
            : h('div', { className: 'af-col', style: { gap: 8 } },
                ...quotaEntries.map((q) => {
                  const dotCls = q.status === 'exceeded' || q.tone === 'critical' ? 'af-qdot-critical'
                    : q.status === 'warning' || q.tone === 'warn' ? 'af-qdot-warn'
                    : 'af-qdot-ok';
                  const windows = q.windows.length > 0
                    ? q.windows
                    : (typeof q.currentPercent === 'number' ? [{ window: 'any', remainingPercent: q.currentPercent, nextResetTime: null }] : []);

                  return h('div', { key: q.id, className: 'af-quota-row' },
                    h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 6 } },
                      h('span', { className: 'af-row', style: { gap: 6, fontWeight: 600, fontSize: 12 } },
                        h('span', { className: `af-qdot ${dotCls}` }),
                        h('span', null, q.name)),
                      h('div', { className: 'af-row', style: { gap: 5 } },
                        typeof q.deltaPercent === 'number' && q.deltaPercent > 0
                          ? h('span', { className: 'af-badge af-tone-warn' }, tpl(t('dash.quotaDelta'), { delta: Math.round(q.deltaPercent * 10) / 10 }))
                          : null,
                        q.limit
                          ? h('span', { className: `af-badge af-tone-${q.limit.maxDeltaPercent === 0 ? 'error' : 'neutral'}` },
                              q.limit.maxDeltaPercent === 0 ? t('dash.quotaBlocked') : tpl(t('dash.quotaCap'), { pct: q.limit.maxDeltaPercent }))
                          : null,
                        q.balanceText ? h('span', { className: 'af-badge af-tone-neutral' }, q.balanceText) : null)),
                    ...windows.map((w, wi) => {
                      const rem = typeof w.remainingPercent === 'number' ? Math.max(0, Math.min(100, Math.round(w.remainingPercent))) : null;
                      const wName = w.window === 'fiveHour' ? t('limit.window.fiveHour')
                        : w.window === 'weekly' ? t('limit.window.weekly')
                        : w.window === 'daily' ? t('limit.window.daily')
                        : (w.label || t('limit.window.any'));
                      const reset = formatResetCountdown(w.nextResetTime, lang, nowTick);
                      const barCls = rem !== null && rem <= 15 ? ' is-err' : rem !== null && rem <= 35 ? ' is-warn' : ' is-ok';
                      return h('div', { key: `${q.id}-w-${wi}`, className: 'af-progress-strip', style: { gap: 8 } },
                        h('span', { style: { minWidth: 68 } }, wName),
                        h('div', { className: 'af-meter' },
                          h('div', { className: `af-meter-fill${barCls}`, style: { width: `${rem ?? 0}%` } })),
                        h('span', { style: { minWidth: 36, textAlign: 'right', fontWeight: 500 } }, rem !== null ? `${rem}%` : '—'),
                        reset ? h('span', { className: 'af-field-hint' }, tpl(t('dash.quotaReset'), { time: reset })) : null);
                    }));
                }))),

        // Model Usage Table (Model, Localized Role, Calls, Duration, Tokens + Cache % + 4-bucket breakdown)
        routeRows.length > 0
          ? h('div', { className: 'af-card' },
              h('div', { className: 'af-card-title' }, t('dash.modelUsage')),
              h('div', { className: 'af-table-wrap' },
                h('table', { className: 'af-table' },
                  h('thead', null,
                    h('tr', null,
                      h('th', null, t('dash.colModel')),
                      h('th', null, t('dash.colRole')),
                      h('th', null, t('dash.colCalls')),
                      h('th', null, t('dash.colTime')),
                      h('th', null, t('dash.colTokens')))),
                  h('tbody', null,
                    ...routeRows.map((rt) => {
                      const b = rt.buckets ?? {};
                      const roleStr = rt.roles.length > 0
                        ? rt.roles.map(r => t(`role.${r}`)).join(', ')
                        : '—';
                      return h('tr', { key: rt.key },
                        h('td', null,
                          h('div', { style: { fontFamily: 'var(--dsw-font-mono,monospace)', fontWeight: 500 } }, rt.model || rt.provider),
                          h('div', { className: 'af-field-hint' }, `${rt.provider}${rt.reasoningEffort && rt.reasoningEffort !== 'auto' ? ` · ${rt.reasoningEffort}` : ''}`)),
                        h('td', null, roleStr),
                        h('td', null, `${rt.invocations ?? 1}×`),
                        h('td', null, rt.durMs > 0 ? fmtDuration(rt.durMs, lang) : '—'),
                        h('td', null,
                          h('div', { style: { fontWeight: 500 } },
                            `${fmtTokens(b.totalTokens ?? 0)} · ${t('dash.cacheHit')} ${rt.cachePct}%${run.limitMode === 'api-usd' && rt.usd > 0 ? ` · ${fmtUsd(rt.usd)}` : ''}`),
                          h('div', { className: 'af-field-hint' },
                            `${t('dash.bucketIn')} ${fmtTokens(b.uncachedInputTokens ?? 0)} / ${t('dash.bucketOut')} ${fmtTokens(b.outputTokens ?? 0)} / ${t('dash.bucketCacheR')} ${fmtTokens(b.cacheReadTokens ?? 0)} / ${t('dash.bucketCacheW')} ${fmtTokens(b.cacheWriteTokens ?? 0)}`)));
                    })))))
          : null,

        // Stage Waterfall Timeline
        spans.length > 0
          ? h('div', { className: 'af-card' },
              h('div', { className: 'af-card-title' }, t('dash.waterfall')),
              ...spans.map((sp) => {
                const left = ((sp.startedAt - minT) / totalSpan) * 100;
                const width = Math.max(2, (((sp.endedAt ?? nowTick) - sp.startedAt) / totalSpan) * 100);
                const bg = sp.status === 'completed' ? 'var(--dsw-alias-state-success-primary)'
                  : (sp.status === 'blocked' || sp.status === 'failed') ? 'var(--dsw-alias-state-error-primary)'
                  : 'var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))';
                const nodeObj = run.graph?.nodes?.find(n => n.id === sp.nodeId);
                return h('div', {
                  key: sp.id,
                  className: 'af-waterfall-row',
                  onClick: () => sp.nodeId && onSelectNode?.(sp.nodeId),
                },
                h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: nodeObj?.title || sp.label },
                  nodeObj?.title || sp.label),
                h('div', { className: 'af-waterfall-track' },
                  h('div', { className: 'af-waterfall-bar', style: { left: `${left}%`, width: `${Math.min(100 - left, width)}%`, background: bg } })),
                h('span', { style: { textAlign: 'right', color: 'var(--dsw-alias-label-secondary)' } },
                  fmtDuration((sp.endedAt ?? nowTick) - sp.startedAt, lang)));
              }))
          : null,

        // Slowest & Retried Stages (Bottlenecks)
        bottlenecks.length > 0
          ? h('div', { className: 'af-card' },
              h('div', { className: 'af-card-title' }, t('dash.bottlenecks')),
              ...bottlenecks.map((b) => {
                const node = run.graph?.nodes?.find(n => n.id === b.nodeId);
                return h('button', {
                  key: b.nodeId,
                  type: 'button',
                  className: 'af-btn af-row-between',
                  style: { justifyContent: 'space-between', width: '100%' },
                  onClick: () => onSelectNode?.(b.nodeId),
                },
                h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, node?.title || b.nodeId),
                h('span', { className: 'af-row', style: { fontSize: 11, flex: 'none' } },
                  b.respawns > 0 ? h('span', { className: 'af-badge af-tone-error' }, tpl(t('dash.respawns'), { n: b.respawns })) : null,
                  b.rejects > 0 ? h('span', { className: 'af-badge af-tone-warn' }, tpl(t('dash.caught'), { n: b.rejects })) : null,
                  h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, fmtDuration(b.durationMs, lang))));
              }))
          : null);
    }

