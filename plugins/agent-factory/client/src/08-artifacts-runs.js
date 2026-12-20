    // -------------------------------------------------------------------------
    // V3 Dedicated Artifacts Hub & Inline Previewer (`ArtifactsPanel`)
    // -------------------------------------------------------------------------

    const ARTIFACT_CATEGORIES = Object.freeze([
      'primary',
      'reusable_tools',
      'benchmarks',
      'data_evidence',
      'meta',
    ]);

    function ArtifactsPanel({
      run,
      store,
      initialRelPath = null,
      onOpenInDsh,
      onSendToChat,
      t,
    }) {
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const snap = useStore(store);
      const [scope, setScope] = useState('run');
      const [selectedPath, setSelectedPath] = useState(initialRelPath);
      const [viewMode, setViewMode] = useState('formatted');

      const cacheKey = run?.id ? (scope !== 'run' ? `${run.id}::${scope}` : run.id) : null;
      const entry = cacheKey ? snap.artifactsByRunId?.[cacheKey] : null;
      const listing = entry?.data ?? null;
      const files = Array.isArray(listing?.files) ? listing.files : [];

      useEffect(() => {
        if (!initialRelPath) return;
        const resolved = listing ? (resolveArtifactPathInListing(initialRelPath, listing) || initialRelPath) : initialRelPath;
        setSelectedPath(resolved);
      }, [initialRelPath, listing]);

      useEffect(() => {
        setSelectedPath(initialRelPath || null);
        if (run?.id) {
          void store.loadRunArtifacts(run.id, { scope });
        }
      }, [run?.id, scope]);

      // Auto-reload artifacts when invalidated by node:attempt / narrator:updated / run completion
      useEffect(() => {
        if (run?.id && entry?.stale && !entry?.loading) {
          void store.loadRunArtifacts(run.id, { force: true, scope });
        }
      }, [run?.id, scope, entry?.stale, entry?.loading]);

      const defaultListingPath = listing?.primaryEntryPath || (files.length > 0 ? files[0].relPath : null);
      const rawCandidatePath = selectedPath || defaultListingPath || null;
      // Wait for listing to finish loading before resolving & fetching a raw deliverable link so we never fire a premature 404
      const canFetchContent = Boolean(run?.id && rawCandidatePath && (listing || entry?.error));
      const effectivePath = rawCandidatePath
        ? (listing ? (resolveArtifactPathInListing(rawCandidatePath, listing) || rawCandidatePath) : rawCandidatePath)
        : null;

      useEffect(() => {
        setViewMode('formatted');
      }, [effectivePath]);

      const previewKey = run?.id && effectivePath
        ? (scope !== 'run' ? `${run.id}::${scope}::${effectivePath}` : `${run.id}::${effectivePath}`)
        : null;

      useEffect(() => {
        if (canFetchContent && run?.id && effectivePath) {
          void store.loadArtifactContent(run.id, effectivePath, {
            scope,
            force: Boolean(previewKey && snap.artifactContentCache?.[previewKey]?.error),
          });
        }
      }, [canFetchContent, run?.id, effectivePath, scope]);

      const previewEntry = previewKey ? snap.artifactContentCache?.[previewKey] : null;
      const previewFile = previewEntry?.file ?? null;

      if (!run) {
        return h('div', { className: 'af-empty' }, t('artifacts.empty'));
      }

      const categories = listing?.categories ?? {};
      const primaryRel = listing?.primaryEntryPath || (files.length > 0 ? files[0].relPath : null);
      const primaryItem = primaryRel
        ? (files.find(f => f.relPath === primaryRel) ?? { relPath: primaryRel, name: primaryRel.split('/').pop(), sizeBytes: 0, sensitive: false })
        : null;

      const copyArtifactPath = (relPath, absPath = null) => {
        const target = absPath || (listing?.rootDir ? `${listing.rootDir}/${relPath}` : relPath);
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(target)
            .then(() => store.showToast(t('artifacts.copiedToast'), 'success'))
            .catch(() => store.showToast(target, 'info'));
        } else {
          store.showToast(target, 'info');
        }
      };

      const resolveRelPathFromLink = (rawPath) => (
        resolveArtifactPathInListing(rawPath, listing) || stripDeliverableCommentary(rawPath).replace(/^\/+/, '')
      );

      return h('div', { className: 'af-artifacts-wrap' },
        // Left Sidebar: Spotlight + Categorized Sections
        h('div', { className: 'af-artifacts-list' },
          h('div', { className: 'af-row-between' },
            h('div', { className: 'af-col', style: { gap: 2 } },
              h('span', { style: { fontWeight: 600, fontSize: 13 } }, t('artifacts.title')),
              listing
                ? h('span', { className: 'af-field-hint' },
                    tpl(t('artifacts.totalSummary'), {
                      files: listing.totalFiles ?? files.length,
                      size: formatBytes(listing.totalBytes ?? 0, lang),
                    }))
                : null),
            h('button', {
              type: 'button',
              className: 'af-btn af-btn-sm af-btn-ghost',
              disabled: Boolean(entry?.loading),
              onClick: () => void store.loadRunArtifacts(run.id, { force: true, scope }),
            }, h(SmallIcon, { kind: 'reset', size: 12 }), t('artifacts.refresh'))),

          h(Segmented, {
            value: scope,
            full: true,
            options: [
              { value: 'run', label: t('artifacts.scopeRun') },
              { value: 'workspace', label: t('artifacts.scopeWorkspace') },
            ],
            onChange: (nextScope) => {
              setScope(nextScope);
              setSelectedPath(null);
            },
          }),

          entry?.error
            ? h('div', { className: 'af-badge af-tone-error', style: { whiteSpace: 'normal' } }, entry.error)
            : null,

          entry?.loading && !listing
            ? h('div', { className: 'af-field-hint' }, t('artifacts.loading'))
            : null,

          // Primary Result Spotlight Card
          primaryItem
            ? h('div', { className: 'af-artifact-spotlight' },
                h('div', { className: 'af-row-between' },
                  h('span', { className: 'af-card-title' }, `✦ ${t('artifacts.primarySpotlight')}`),
                  primaryItem.sensitive
                    ? h('span', { className: 'af-badge af-tone-warn' }, t('artifacts.sensitiveBadge'))
                    : null),
                h('div', { style: { fontWeight: 600, fontSize: 12.5, wordBreak: 'break-word' } }, primaryItem.name),
                h('div', { className: 'af-field-hint', style: { fontFamily: 'var(--dsw-font-mono,monospace)' } },
                  `${primaryItem.relPath}${primaryItem.sizeBytes ? ` · ${formatBytes(primaryItem.sizeBytes, lang)}` : ''}`),
                h('div', { className: 'af-row-wrap', style: { gap: 5 } },
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm af-btn-primary',
                    onClick: () => setSelectedPath(primaryItem.relPath),
                  }, h(SmallIcon, { kind: 'eye', size: 12 }), t('artifacts.preview')),
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm',
                    onClick: () => onOpenInDsh?.(run, primaryItem.relPath, () => setSelectedPath(primaryItem.relPath), {
                      absolutePath: primaryItem.absolutePath || (listing?.rootDir ? `${listing.rootDir}/${primaryItem.relPath}` : null),
                      rootDir: listing?.rootDir ?? null,
                    }),
                  }, h(SmallIcon, { kind: 'external', size: 12 }), t('artifacts.openInDsh')),
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                    onClick: () => copyArtifactPath(primaryItem.relPath),
                  }, h(SmallIcon, { kind: 'copy', size: 12 }), t('artifacts.copyPath')),
                  h('button', {
                    type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                    onClick: () => onSendToChat?.(run, primaryItem.relPath, listing?.rootDir ? `${listing.rootDir}/${primaryItem.relPath}` : primaryItem.relPath),
                  }, h(SmallIcon, { kind: 'send', size: 12 }), t('artifacts.sendToChat'))))
            : null,

          // Empty State
          listing && files.length === 0
            ? h('div', { className: 'af-empty', style: { padding: '18px 8px' } }, t('artifacts.empty'))
            : null,

          // Categorized Collapsible Sections (controlled React accordion — zero 1Hz <details> snap-back!)
          ...ARTIFACT_CATEGORIES.map((catKey) => {
            const list = Array.isArray(categories[catKey]) ? categories[catKey] : [];
            if (list.length === 0) return null;
            const defaultOpen = catKey !== 'meta' || list.some(f => f.relPath === effectivePath);
            return h(CollapsibleSection, {
              key: `${scope}-${catKey}`,
              title: t(`artifacts.cat.${catKey}`),
              badge: list.length,
              defaultOpen,
              bodyStyle: { gap: 4, padding: '6px 8px' },
            },
            ...list.map((f) => {
              const active = f.relPath === effectivePath;
              return h('button', {
                key: f.relPath,
                type: 'button',
                className: `af-artifact-row${active ? ' is-active' : ''}`,
                onClick: () => setSelectedPath(f.relPath),
              },
              h('div', { className: 'af-col', style: { gap: 1, minWidth: 0, flex: 1 } },
                h('span', { style: { fontWeight: active ? 600 : 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, f.name),
                h('span', { className: 'af-field-hint', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--dsw-font-mono,monospace)', fontSize: 10.5 } }, f.relPath)),
              h('div', { className: 'af-row', style: { gap: 5, flex: 'none' } },
                f.sensitive ? h('span', { className: 'af-badge af-tone-warn' }, t('artifacts.piiShort')) : null,
                h('span', { className: 'af-field-hint', style: { fontVariantNumeric: 'tabular-nums' } }, formatBytes(f.sizeBytes, lang))));
            }));
          })),

        // Right Pane: V5 Format-Aware Inline Previewer (Markdown + GFM tables, CSV/TSV Table, JSON Pretty, Syntax-Highlighted Code)
        h('div', { className: 'af-artifact-preview' },
          !effectivePath
            ? h('div', { className: 'af-empty' }, t('artifacts.selectPrompt'))
            : previewEntry?.loading && !previewFile
              ? h('div', { className: 'af-empty' }, t('artifacts.loading'))
              : previewEntry?.error
                ? (/not found|enoent|404/i.test(String(previewEntry.error))
                    ? h('div', { className: 'af-card', style: { gap: 10, maxWidth: 560 } },
                        h('div', { className: 'af-row', style: { gap: 8 } },
                          h(SmallIcon, { kind: 'file', size: 15 }),
                          h('span', { style: { fontFamily: 'var(--dsw-font-mono,monospace)', fontSize: 12, fontWeight: 600, wordBreak: 'break-all' } }, effectivePath)),
                        h('div', { className: 'af-field-hint', style: { lineHeight: 1.5 } }, t('artifacts.notMaterialized')),
                        h('div', { className: 'af-actions' },
                          primaryItem && primaryItem.relPath !== effectivePath
                            ? h('button', {
                                type: 'button',
                                className: 'af-btn af-btn-sm af-btn-primary',
                                onClick: () => setSelectedPath(primaryItem.relPath),
                              }, h(SmallIcon, { kind: 'eye', size: 12 }), t('artifacts.openPrimary'))
                            : null,
                          h('button', {
                            type: 'button',
                            className: 'af-btn af-btn-sm af-btn-ghost',
                            onClick: () => {
                              void store.loadRunArtifacts(run.id, { force: true });
                              void store.loadArtifactContent(run.id, effectivePath, { force: true });
                            },
                          }, h(SmallIcon, { kind: 'reset', size: 12 }), t('artifacts.refresh'))))
                    : h('div', { className: 'af-card' },
                        h('div', { className: 'af-badge af-tone-error' }, previewEntry.error)))
                : previewFile
                  ? (() => {
                      const fName = previewFile.name || effectivePath || '';
                      const fLang = String(previewFile.language || '').toLowerCase();
                      const isMd = fLang === 'markdown' || /\.(?:md|markdown)$/i.test(fName);
                      const isTsv = fLang === 'tsv' || /\.tsv$/i.test(fName);
                      const isCsv = fLang === 'csv' || /\.csv$/i.test(fName);
                      const isJsonl = fLang === 'jsonl' || /\.(?:jsonl|ndjson)$/i.test(fName);
                      const isJson = fLang === 'json' || /\.json$/i.test(fName);
                      const supportsViewToggle = !previewFile.isBinary && (isCsv || isTsv || isJson || isJsonl);
                      const bodyNode = h(ArtifactPreviewBody, {
                        file: previewFile,
                        relPath: effectivePath,
                        viewMode,
                        onFileClick: p => setSelectedPath(resolveRelPathFromLink(p)),
                        keyPrefix: 'art',
                        t,
                      });

                      return h(Fragment, null,
                        h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 8, paddingBottom: 8, borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
                          h('div', { className: 'af-col', style: { gap: 2, minWidth: 0 } },
                            h('div', { className: 'af-row', style: { gap: 6, flexWrap: 'wrap' } },
                              h(SmallIcon, { kind: 'file', size: 14 }),
                              h('strong', { style: { fontSize: 13 } }, fName),
                              previewFile.language ? h('span', { className: 'af-badge af-tone-neutral' }, previewFile.language) : null,
                              previewFile.sensitive ? h('span', { className: 'af-badge af-tone-warn' }, t('artifacts.sensitiveBadge')) : null),
                            h('span', { className: 'af-field-hint', style: { fontFamily: 'var(--dsw-font-mono,monospace)' } },
                              `${previewFile.relPath || effectivePath} · ${formatBytes(previewFile.sizeBytes, lang)}`)),
                          h('div', { className: 'af-actions' },
                            supportsViewToggle
                              ? h(Segmented, {
                                  value: viewMode,
                                  options: [
                                    { value: 'formatted', label: (isCsv || isTsv) ? t('artifacts.viewTable') : t('artifacts.viewFormatted') },
                                    { value: 'raw', label: t('artifacts.viewRaw') },
                                  ],
                                  onChange: setViewMode,
                                })
                              : null,
                            h('button', {
                              type: 'button', className: 'af-btn af-btn-sm',
                              onClick: () => onOpenInDsh?.(run, previewFile.relPath || effectivePath, null, {
                                absolutePath: previewFile.absolutePath || (listing?.rootDir ? `${listing.rootDir}/${previewFile.relPath || effectivePath}` : null),
                                rootDir: listing?.rootDir ?? null,
                              }),
                            }, h(SmallIcon, { kind: 'external', size: 12 }), t('artifacts.openInDsh')),
                            h('button', {
                              type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                              onClick: () => copyArtifactPath(previewFile.relPath || effectivePath, previewFile.absolutePath),
                            }, h(SmallIcon, { kind: 'copy', size: 12 }), t('artifacts.copyPath')),
                            h('button', {
                              type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                              onClick: () => onSendToChat?.(run, previewFile.relPath || effectivePath, previewFile.absolutePath),
                            }, h(SmallIcon, { kind: 'send', size: 12 }), t('artifacts.sendToChat')))),
                        previewFile.truncated
                          ? h('div', { className: 'af-badge af-tone-warn', style: { alignSelf: 'flex-start', whiteSpace: 'normal' } }, t('artifacts.truncatedNotice'))
                          : null,
                        bodyNode);
                    })()
                  : h('div', { className: 'af-empty' }, t('artifacts.selectPrompt'))));
    }

    // -------------------------------------------------------------------------
    // V3 Expandable Mission Dossiers (`FactoryRunsHub` — Запуски фабрик)
    // -------------------------------------------------------------------------

    function FactoryRunsHub({ snap, store, onOpenRun, onRepeatRun, onOpenInDsh, onSendToChat, t }) {
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const [expandedIds, setExpandedIds] = useState(() => new Set());
      const [previewTarget, setPreviewTarget] = useState(null); // { runId, relPath }

      const runs = snap?.recentRuns ?? [];

      const toggleExpand = (runId) => {
        const willExpand = !expandedIds.has(runId);
        setExpandedIds((prev) => {
          const next = new Set(prev);
          if (next.has(runId)) next.delete(runId);
          else next.add(runId);
          return next;
        });
        if (willExpand) {
          void store.loadRunArtifacts(runId);
        }
      };

      const openInlinePreview = (runId, relPath) => {
        setPreviewTarget({ runId, relPath });
        void store.loadArtifactContent(runId, relPath);
      };

      const copyPath = (target) => {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(target)
            .then(() => store.showToast(t('artifacts.copiedToast'), 'success'))
            .catch(() => store.showToast(target, 'info'));
        } else {
          store.showToast(target, 'info');
        }
      };

      if (runs.length === 0) {
        return h('div', { className: 'af-empty' }, t('empty.history'));
      }

      return h('div', { className: 'af-scroll' },
        ...runs.map((item) => {
          const expanded = expandedIds.has(item.id);
          const artEntry = snap?.artifactsByRunId?.[item.id];
          const listing = artEntry?.data ?? null;
          const listingFiles = Array.isArray(listing?.files) ? listing.files : [];
          const rawPrimaryPath = listing?.primaryEntryPath
            || (listingFiles.length > 0 ? listingFiles[0].relPath : null)
            || item.primaryArtifactPath
            || null;
          const primaryPath = rawPrimaryPath
            ? (listing ? (resolveArtifactPathInListing(rawPrimaryPath, listing) || rawPrimaryPath) : rawPrimaryPath)
            : null;
          const primaryFileEntry = primaryPath ? listingFiles.find(f => f.relPath === primaryPath) : null;
          const reusableList = [
            ...(Array.isArray(listing?.categories?.reusable_tools) ? listing.categories.reusable_tools : []),
            ...(Array.isArray(listing?.categories?.benchmarks) ? listing.categories.benchmarks : []),
          ].slice(0, 8);
          const pct = item.progress?.progressPercent ?? (item.nodeCount ? Math.round((item.completedNodes / item.nodeCount) * 100) : 0);
          const cachePct = Math.round((item.cacheHitRatio ?? 0) * 100);
          const ambitionKey = `ambition.${item.ambitionMode || 'auto'}`;
          const previewKey = previewTarget?.runId === item.id ? `${item.id}::${previewTarget.relPath}` : null;
          const previewFile = previewKey ? snap?.artifactContentCache?.[previewKey]?.file : null;
          const previewLoading = previewKey ? snap?.artifactContentCache?.[previewKey]?.loading : false;

          return h('div', { key: item.id, className: 'af-run-card' },
            h('button', {
              type: 'button',
              className: 'af-run-head',
              'aria-expanded': expanded,
              onClick: () => toggleExpand(item.id),
            },
            h('div', { className: 'af-row', style: { gap: 8, minWidth: 0, flex: '1 1 240px' } },
              h(SmallIcon, { kind: expanded ? 'chevronDown' : 'chevronRight', size: 14 }),
              h('div', { className: 'af-col', style: { gap: 2, minWidth: 0 } },
                h('div', { style: { fontWeight: 600, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  item.shortTitle || item.title),
                h('div', { className: 'af-field-hint' },
                  [
                    tpl(t('progress.stages'), { done: item.completedNodes, total: item.nodeCount, pct }),
                    item.durationMs > 0 ? fmtDuration(item.durationMs, lang) : null,
                    item.createdAt ? new Date(item.createdAt).toLocaleString() : null,
                  ].filter(Boolean).join(' · ')))),
            h('div', { className: 'af-row-wrap', style: { gap: 6, flex: 'none' } },
              h('span', { className: `af-badge af-tone-${STATUS_TONE[item.status] ?? 'neutral'}` }, statusLabel(item.status, t)),
              h('span', { className: 'af-badge af-tone-accent' }, t(ambitionKey)),
              h('span', { className: 'af-field-hint', style: { fontVariantNumeric: 'tabular-nums' } },
                `${fmtTokens(item.totalTokens)} ${t('common.tokUnit')}${cachePct > 0 ? ` · ${tpl(t('runs.cachePct'), { pct: cachePct })}` : ''}`))),

            expanded
              ? h('div', { className: 'af-run-body' },
                  // Narrator Headline
                  item.digestHeadline
                    ? h('div', { style: { fontSize: 12.5, lineHeight: 1.5, fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } },
                        item.digestHeadline)
                    : null,

                  // Metrics & Models Used
                  h('div', { className: 'af-row-wrap', style: { gap: 6 } },
                    item.durationMs > 0
                      ? h('span', { className: 'af-badge af-tone-neutral' }, `${t('runs.duration')}: ${fmtDuration(item.durationMs, lang)}`)
                      : null,
                    h('span', { className: 'af-badge af-tone-neutral' }, tpl(t('runs.defectsCaught'), { n: item.defectsCaught ?? 0 })),
                    ...(item.modelsUsed ?? []).slice(0, 4).map(m =>
                      h('span', { key: m, className: 'af-badge af-tone-neutral', style: { fontFamily: 'var(--dsw-font-mono,monospace)' } },
                        truncate(m.split('/').pop() || m, 24)))),

                  // Primary Deliverable Spotlight Row
                  primaryPath
                    ? h('div', { className: 'af-subpanel', style: { gap: 6 } },
                        h('div', { className: 'af-row-between', style: { flexWrap: 'wrap', gap: 6 } },
                          h('div', { className: 'af-col', style: { gap: 1, minWidth: 0 } },
                            h('span', { className: 'af-card-title' }, `✦ ${t('runs.primaryResult')}`),
                            h('span', { style: { fontFamily: 'var(--dsw-font-mono,monospace)', fontSize: 11.5, wordBreak: 'break-word' } }, primaryPath)),
                          h('div', { className: 'af-actions' },
                            h('button', {
                              type: 'button', className: 'af-btn af-btn-sm af-btn-primary',
                              onClick: () => openInlinePreview(item.id, primaryPath),
                            }, h(SmallIcon, { kind: 'eye', size: 12 }), t('artifacts.preview')),
                            h('button', {
                              type: 'button', className: 'af-btn af-btn-sm',
                              onClick: () => onOpenInDsh?.(item, primaryPath, () => openInlinePreview(item.id, primaryPath), {
                                absolutePath: primaryFileEntry?.absolutePath || (listing?.rootDir ? `${listing.rootDir}/${primaryPath}` : null),
                                rootDir: listing?.rootDir ?? null,
                              }),
                            }, h(SmallIcon, { kind: 'external', size: 12 }), t('artifacts.openInDsh')),
                            h('button', {
                              type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                              onClick: () => copyPath(listing?.rootDir ? `${listing.rootDir}/${primaryPath}` : primaryPath),
                            }, h(SmallIcon, { kind: 'copy', size: 12 }), t('artifacts.copyPath')))))
                    : (artEntry?.loading
                        ? h('div', { className: 'af-field-hint' }, t('artifacts.loading'))
                        : h('div', { className: 'af-field-hint' }, t('runs.noArtifactsYet'))),

                  // Reusable Assets List (Skills, Scripts, Benchmarks)
                  reusableList.length > 0
                    ? h('div', { className: 'af-col', style: { gap: 5 } },
                        h('span', { className: 'af-card-title' }, `${t('runs.reusableAssets')} (${reusableList.length})`),
                        ...reusableList.map(asset =>
                          h('div', { key: asset.relPath, className: 'af-row-between', style: { flexWrap: 'wrap', gap: 6, fontSize: 12 } },
                            h('span', { style: { fontFamily: 'var(--dsw-font-mono,monospace)', fontSize: 11.5 } },
                              `${asset.relPath} (${formatBytes(asset.sizeBytes, lang)})`),
                            h('div', { className: 'af-actions' },
                              h('button', {
                                type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                                onClick: () => openInlinePreview(item.id, asset.relPath),
                              }, t('artifacts.preview')),
                              h('button', {
                                type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                                onClick: () => copyPath(listing?.rootDir ? `${listing.rootDir}/${asset.relPath}` : asset.relPath),
                              }, t('artifacts.copyPath')),
                              h('button', {
                                type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                                onClick: () => onOpenInDsh?.(item, asset.relPath, () => openInlinePreview(item.id, asset.relPath), {
                                  absolutePath: asset.absolutePath || (listing?.rootDir ? `${listing.rootDir}/${asset.relPath}` : null),
                                  rootDir: listing?.rootDir ?? null,
                                }),
                              }, t('artifacts.openInDsh'))))))
                    : null,

                  // Inline Dossier Preview Drawer
                  previewTarget?.runId === item.id
                    ? h('div', { className: 'af-card', style: { gap: 8 } },
                        h('div', { className: 'af-row-between' },
                          h('span', { style: { fontWeight: 600, fontSize: 12, fontFamily: 'var(--dsw-font-mono,monospace)' } }, previewTarget.relPath),
                          h('div', { className: 'af-actions' },
                            previewFile
                              ? h('button', {
                                  type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                                  onClick: () => onSendToChat?.(item, previewTarget.relPath, previewFile.absolutePath),
                                }, t('artifacts.sendToChat'))
                              : null,
                            h('button', {
                              type: 'button', className: 'af-btn af-btn-sm af-btn-ghost',
                              onClick: () => setPreviewTarget(null),
                            }, t('artifacts.closePreview')))),
                        previewLoading && !previewFile
                          ? h('div', { className: 'af-field-hint' }, t('artifacts.loading'))
                          : previewFile
                            ? h(ArtifactPreviewBody, {
                                file: previewFile,
                                relPath: previewTarget.relPath,
                                viewMode: 'formatted',
                                keyPrefix: `run-prev-${item.id}`,
                                t,
                              })
                            : null)
                    : null,

                  // Footer Actions
                  h('div', { className: 'af-row-wrap', style: { gap: 8, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                    h('button', {
                      type: 'button', className: 'af-btn af-btn-sm af-btn-primary',
                      onClick: () => onOpenRun?.(item.id),
                    }, h(FactoryGlyph, { size: 13 }), t('runs.openGraph')),
                    h('button', {
                      type: 'button', className: 'af-btn af-btn-sm',
                      onClick: () => onRepeatRun?.(item),
                    }, h(SmallIcon, { kind: 'reset', size: 12 }), t('runs.repeatBasedOn'))))
              : null);
        }));
    }

