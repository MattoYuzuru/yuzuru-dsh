    // -------------------------------------------------------------------------
    // Global Fleet Views: Inbox, Approvals, Life Graph, Cloud Bridge, Audit/CashGuard
    // -------------------------------------------------------------------------

    // Unknown values can come from other plugins. Keep their identifiers visible.
    function dotsValueLabel(t, prefix, value) {
      const key = prefix + '.' + value;
      return Object.hasOwn(en, key) ? t(key) : String(value ?? '');
    }

    function dotsNeedsDecision(request, now = Date.now()) {
      return request.status === 'pending' && !(Date.parse(request.expiresAt) <= now);
    }

    function dotsDecisionTitle(ap, t) {
      return !ap.title || ap.title === ap.actionType || ap.title === ap.riskTier + ': ' + ap.actionType
        ? dotsValueLabel(t, 'audit.action', ap.actionType) : ap.title;
    }

    function GlobalViewTopbar({ title, store, snap, t, actions = null }) {
      const fromToday = snap.dotsTodayFocus?.view === snap.activeView && Boolean(snap.activeView);
      const hasChat = snap.bots.some(bot => bot.status !== 'archived');
      const back = fromToday ? t('panel.activityToday') : hasChat ? t('panel.backToChat') : dotsText(t, 'Set up', 'К началу');
      return h('header', { className: 'dots-chat-topbar dots-global-bar' },
        h('div', { className: 'dots-chat-topbar-left' },
          h('button', {
            type: 'button',
            className: 'dots-rpanel-back',
            'aria-label': back, title: back,
            onClick: () => store.setActiveView(fromToday ? 'today' : 'bot'),
          }, h(SmallIcon, { kind: 'back', size: 15 }), h('span', null, back))),
        h('div', { className: 'dots-gview-title-wrap' }, title),
        h('div', { className: 'dots-chat-topbar-right' },
          actions,
          hasChat && h('button', {
            type: 'button',
            className: `dots-bare-icon${snap.rightPanelOpen ? ' is-active' : ''}`,
            title: t('panel.toggleRight'),
            'aria-label': t('panel.toggleRight'), 'aria-expanded': snap.rightPanelOpen,
            'data-dots-open': 'panel',
            onClick: () => store.toggleRightPanel(),
          }, h(SmallIcon, { kind: 'sidebar-right', size: 16 }))));
    }

    function InboxFeedView({ store, snap, t }) {
      const [levelFilter, setLevelFilter] = useState('ALL');
      const focus = snap.dotsTodayFocus?.view === 'inbox' ? snap.dotsTodayFocus.id : null;
      const items = useMemo(() => {
        if (focus) return snap.deliveries.filter(item => item.id === focus);
        if (levelFilter === 'ALL') return snap.deliveries;
        return snap.deliveries.filter(d => d.level === levelFilter);
      }, [snap.deliveries, levelFilter, focus]);

      return h(Fragment, null,
        h(GlobalViewTopbar, { title: t('workspace.inbox'), store, snap, t }),
        h('div', { className: 'dots-gview-toolbar' },
          h('span', { className: 'dots-hint' }, t('inbox.sub')),
          focus ? h('button', {
            type: 'button', className: 'dots-btn dots-btn-sm', onClick: () => store.setActiveView('inbox'),
          }, t('inbox.filterAll')) : h(Segmented, {
            value: levelFilter,
            options: [
              { value: 'ALL', label: t('inbox.filterAll') },
              { value: 'I4', label: t('initiative.I4') },
              { value: 'I3', label: t('initiative.I3') },
              { value: 'I2', label: t('initiative.I2') },
              { value: 'I1', label: t('initiative.I1') },
            ],
            onChange: setLevelFilter,
          })),
        h('div', { className: 'dots-main-scroll' },
          items.length === 0
            ? h(EmptyState, { icon: 'inbox', title: t('inbox.empty') })
            : items.map((env) => {
                const bot = snap.bots.find(b => b.id === env.botId);
                const tone = env.level === 'I4' ? 'error' : (env.level === 'I3' ? 'warn' : 'accent');
                return h('article', { key: env.id, className: 'dots-feed-item' },
                  h('div', { className: 'dots-card-head' },
                    h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 7, fontWeight: 600 } },
                      h(Badge, { tone }, dotsValueLabel(t, 'initiative', env.level || 'I2')),
                      bot ? h(Badge, { tone: 'neutral' }, bot.name) : null,
                      h('span', null, env.title)),
                    h('span', { className: 'dots-hint' }, formatDateTime(env.createdAt, t, snap.settings?.defaultTimezone))),
                  h(RichMarkdownWithVisuals, { text: env.bodyMarkdown || env.plainTextFallback, store, t, botId: env.botId }),
                  h(DeliveryReactionBar, { envelope: env, store, t }));
              })),
      );
    }

    function ApprovalsView({ store, snap, t }) {
      const focus = snap.dotsTodayFocus?.view === 'approvals' ? snap.dotsTodayFocus.id : null;
      const [tab, setTab] = useState('pending');
      const [busy, setBusy] = useState(null);
      const now = useDotsTodayClock();
      const [notes, setNotes] = useState({});
      const [stepUpChecks, setStepUpChecks] = useState({});
      const pending = snap.approvals.filter(a => dotsNeedsDecision(a, now));
      const history = snap.approvals.filter(a => !dotsNeedsDecision(a, now));
      // Never replace a resolved request under the pointer with the next decision.
      const list = focus ? snap.approvals.filter(a => a.id === focus) : tab === 'pending' ? pending : history;

      const decide = async (id, decision, { needsStepUp = false } = {}) => {
        if (busy || !snap.approvals.some(ap => ap.id === id && dotsNeedsDecision(ap))) return;
        setBusy(id);
        try {
          let stepUpToken = null;
          if (decision === 'approved' && needsStepUp) {
            const challenge = await store.requestStepUp(id);
            stepUpToken = challenge?.stepUpToken ?? null;
            if (!stepUpToken) throw new Error(t('approvals.stepUpUnavailable'));
          }
          // A request can expire or be resolved elsewhere during step-up.
          if (!store.state.approvals.some(ap => ap.id === id && dotsNeedsDecision(ap))) return;
          await store.decideApproval(id, decision, notes[id] || '', { stepUpToken });
        } catch (err) {
          const message = err?.status === 409 && err?.message === 'ACCESS_CHANGED'
            ? dotsText(t, 'Permissions changed. Ask the bot to request access again.',
              'Права бота изменились. Попросите его запросить доступ заново.')
            : err.message;
          store.showToast(tpl(t('toast.error'), { msg: message }), 'error');
          // A decision can succeed even if applying the operation failed.
          await store.loadApprovals().catch(() => {});
        } finally {
          setBusy(null);
        }
      };

      return h(Fragment, null,
        h(GlobalViewTopbar, { title: t('workspace.approvals'), store, snap, t }),
        h('div', { className: 'dots-gview-toolbar' },
          h('span', { className: 'dots-hint' }, t('approvals.sub')),
          focus ? h('button', {
            type: 'button', className: 'dots-btn dots-btn-sm', onClick: () => store.setActiveView('approvals'),
          }, dotsText(t, 'All requests', 'Все запросы')) : h(Segmented, {
            value: tab,
            options: [
              { value: 'pending', label: tpl(t('approvals.pendingTab'), { n: pending.length }) },
              { value: 'history', label: tpl(t('approvals.historyTab'), { n: history.length }) },
            ],
            onChange: setTab,
          })),
        h('div', { className: 'dots-main-scroll' },
          list.length === 0
            ? h(EmptyState, { icon: 'shield', title: t('approvals.empty') })
            : list.map((ap) => {
                const bot = snap.bots.find(b => b.id === ap.botId);
                const isTainted = Boolean(ap.tainted || ap.taintBanner);
                return h('article', { key: ap.id, className: 'dots-card' },
                  isTainted
                    ? h('div', { className: 'dots-banner dots-banner-error' },
                        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 } },
                          h(SmallIcon, { kind: 'alert', size: 15 }),
                          t('security.taintBanner')),
                        h(Badge, { tone: 'error' }, t('memory.tainted')))
                    : null,
                  h('div', { className: 'dots-card-head' },
                    h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
                      h(Badge, { tone: ap.riskTier === 'L4' ? 'error' : 'warn' }, dotsValueLabel(t, 'risk', ap.riskTier || 'L3')),
                      ap.stepUpRequired ? h(Badge, { tone: 'error' }, h(SmallIcon, { kind: 'lock', size: 11 }), t('approvals.stepUp')) : null,
                      bot ? h(Badge, { tone: 'neutral' }, bot.name) : null,
                      h('strong', null, dotsDecisionTitle(ap, t))),
                    h('span', { className: 'dots-hint' }, formatDateTime(ap.createdAt, t, snap.settings?.defaultTimezone))),
                  ap.reason ? h('div', { className: 'dots-hint' }, ap.reason) : null,
                  ap.preview ? h('pre', { className: 'dots-pre' }, ap.preview) : null,
                  ap.applicationStatus === 'apply_failed' && h('div', { className: 'dots-banner dots-banner-error' },
                    dotsText(t, 'The decision was saved but the action failed.', 'Решение сохранено, но действие выполнить не удалось.')),
                  dotsNeedsDecision(ap, now)
                    ? (() => {
                        const needsStepUp = Boolean(ap.riskTier === 'L4' || ap.stepUpRequired);
                        const stepUpAcked = Boolean(stepUpChecks[ap.id]);
                        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                          needsStepUp
                            ? h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 12, fontWeight: 500, cursor: 'pointer', color: 'var(--dsw-alias-state-error-primary)' } },
                                h('input', {
                                  type: 'checkbox',
                                  checked: stepUpAcked,
                                  onChange: e => setStepUpChecks(prev => ({ ...prev, [ap.id]: e.target.checked })),
                                }),
                                h('span', null, t('approvals.stepUpAck')))
                            : null,
                          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                            h('input', {
                              className: 'dots-input',
                              style: { flex: '1 1 200px' },
                              placeholder: t('approvals.notePlaceholder'),
                              'aria-label': t('approvals.notePlaceholder'),
                              value: notes[ap.id] || '',
                              onChange: e => setNotes(prev => ({ ...prev, [ap.id]: e.target.value })),
                            }),
                            h('button', {
                              type: 'button',
                              className: 'dots-btn dots-btn-primary',
                              disabled: Boolean(busy) || (needsStepUp && !stepUpAcked),
                              onClick: () => void decide(ap.id, 'approved', { needsStepUp }),
                            }, h(SmallIcon, { kind: 'check', size: 13 }), ap.actionType === 'memory.own_read'
                              ? dotsText(t, 'Allow until revoked', 'Разрешить до отзыва') : t('actions.approveOnce')),
                            h('button', {
                              type: 'button',
                              className: 'dots-btn dots-btn-danger',
                              disabled: Boolean(busy), onClick: () => void decide(ap.id, 'rejected'),
                            }, h(SmallIcon, { kind: 'close', size: 13 }), t('actions.reject'))));
                      })()
                    : h('div', { className: 'dots-actions' },
                        h(Badge, { tone: ap.status === 'approved' ? 'success' : 'neutral' }, dotsValueLabel(t, 'approvalStatus', ap.status === 'pending' ? 'expired' : ap.status)),
                        ap.decisionNote ? h('span', { className: 'dots-hint' }, ap.decisionNote) : null));
              })),
      );
    }

    function LifeGraphView({ store, snap, t }) {
      const [query, setQuery] = useState('');
      const [compartment, setCompartment] = useState('ALL');
      const [selectedNodeId, setSelectedNodeId] = useState(null);
      const [hoveredEdgeId, setHoveredEdgeId] = useState(null);
      const [addingFact, setAddingFact] = useState(false);
      const [factName, setFactName] = useState('');
      const [factSummary, setFactSummary] = useState('');
      const [factComp, setFactComp] = useState('INTERNAL');
      const [clearAllArmed, setClearAllArmed] = useState(false);

      useEffect(() => {
        void store.queryMemory({ scope: 'life_graph', q: '' }).catch(() => {});
      }, []);

      const hits = snap.memory.lifeGraphHits ?? [];
      const filtered = useMemo(() => {
        if (compartment === 'ALL') return hits;
        return hits.filter(item => (item.compartment || 'INTERNAL') === compartment);
      }, [hits, compartment]);

      const quarantined = useMemo(
        () => filtered.filter(item => item.trustTier === 'T2_PROPOSED' || item.status === 'proposed'),
        [filtered],
      );

      const graph = useMemo(() => buildLifeGraphLayout(filtered, 600, 250), [filtered]);
      const entityName = (id, label) => id === 'ent_user_self' && label === 'User' ? t('chat.userLabel') : label;
      const relatedLabel = id => entityName(id, graph.nodes.find(n => n.id === id)?.label || id);
      const relationLabel = relation => dotsValueLabel(t, 'relation', relation);
      const summaryText = item => {
        const text = item.summary || item.summaryText || item.raw?.summary || '';
        return item.id === 'ent_user_self' && text === 'Primary DeepSeek Harness user.' ? '' : text;
      };
      const selectedNode = graph.nodes.find(n => n.id === selectedNodeId) ?? graph.nodes[0] ?? null;
      const connectedEdges = useMemo(
        () => (selectedNode ? graph.edges.filter(e => e.from === selectedNode.id || e.to === selectedNode.id) : []),
        [graph.edges, selectedNode],
      );

      const runSearch = () => void store.queryMemory({ scope: 'life_graph', q: query });

      const saveFact = async () => {
        if (!factName.trim()) return;
        try {
          await store.addLifeGraphFact({
            canonicalName: factName,
            summary: factSummary,
            compartment: factComp,
            trustTier: 'T0_USER_EXPLICIT',
          });
          setFactName('');
          setFactSummary('');
          setAddingFact(false);
        } catch (err) {
          store.showToast(tpl(t('toast.error'), { msg: err?.message || String(err) }), 'error');
        }
      };

      const handleClearAll = async () => {
        if (!clearAllArmed) { setClearAllArmed(true); return; }
        setClearAllArmed(false);
        await store.clearAllMemory().catch(err => store.showToast(tpl(t('toast.error'), { msg: err?.message || String(err) }), 'error'));
      };

      const tierTone = (item) => {
        if (item.tainted || item.trustTier === 'T3_EXTERNAL_UNTRUSTED') return 'error';
        if (item.trustTier === 'T2_PROPOSED' || item.status === 'proposed') return 'warn';
        if (item.trustTier === 'T0_USER_EXPLICIT' || item.trustTier === 'T2_CONFIRMED') return 'success';
        return 'accent';
      };

      return h(Fragment, null,
        h(GlobalViewTopbar, {
          title: t('workspace.lifeGraph'),
          store,
          snap,
          t,
          actions: h(Fragment, null,
            h('button', { type: 'button', className: 'dots-btn dots-btn-sm', onClick: () => setAddingFact(v => !v) },
              h(SmallIcon, { kind: addingFact ? 'close' : 'plus', size: 12 }), t('lifeGraph.addFact')),
            h('button', { type: 'button', className: 'dots-btn dots-btn-primary dots-btn-sm', onClick: runSearch },
              h(SmallIcon, { kind: 'refresh', size: 12 }), t('actions.refresh'))),
        }),
        h('div', { className: 'dots-gview-toolbar' },
          h('div', { className: 'dots-actions', style: { flex: 1 } },
            h('input', {
              type: 'search',
              className: 'dots-input',
              style: { width: 'min(280px, 100%)' },
              placeholder: t('lifeGraph.searchPlaceholder'),
              'aria-label': t('lifeGraph.searchPlaceholder'),
              value: query,
              onChange: e => setQuery(e.target.value),
              onKeyDown: e => { if (e.key === 'Enter') runSearch(); },
            }),
            h('select', { className: 'dots-select', style: { width: 170 }, 'aria-label': t('lifeGraph.compartment'), value: compartment, onChange: e => setCompartment(e.target.value) },
              h('option', { value: 'ALL' }, t('lifeGraph.allCompartments')),
              ...COMPARTMENTS.map(c => h('option', { key: c, value: c }, dotsValueLabel(t, 'compartment', c))))),
          filtered.length > 0
            ? h('button', {
                type: 'button',
                className: `dots-btn dots-btn-sm ${clearAllArmed ? 'dots-btn-danger-solid' : 'dots-btn-danger'}`,
                onBlur: () => setClearAllArmed(false),
                onClick: () => void handleClearAll(),
              }, h(SmallIcon, { kind: 'trash', size: 12 }), clearAllArmed ? t('lifeGraph.clearAllConfirm') : t('lifeGraph.clearAll'))
            : null),

        h('div', { className: 'dots-main-scroll' },
          addingFact
            ? h('section', { className: 'dots-card' },
                h('h3', { className: 'dots-card-title' }, h(SmallIcon, { kind: 'plus', size: 13 }), t('lifeGraph.addFact')),
                h('div', { className: 'dots-grid-2' },
                  h('input', { className: 'dots-input', placeholder: t('lifeGraph.factName'), value: factName, onChange: e => setFactName(e.target.value) }),
                  h('select', { className: 'dots-select', 'aria-label': t('lifeGraph.compartment'), value: factComp, onChange: e => setFactComp(e.target.value) },
                    ...COMPARTMENTS.map(c => h('option', { key: c, value: c }, dotsValueLabel(t, 'compartment', c))))),
                h('textarea', { className: 'dots-textarea', style: { minHeight: 60, fontFamily: 'inherit' }, placeholder: t('lifeGraph.factSummary'), value: factSummary, onChange: e => setFactSummary(e.target.value) }),
                h('div', { className: 'dots-actions', style: { justifyContent: 'flex-end' } },
                  h('button', { type: 'button', className: 'dots-btn dots-btn-ghost dots-btn-sm', onClick: () => setAddingFact(false) }, t('actions.cancel')),
                  h('button', { type: 'button', className: 'dots-btn dots-btn-primary dots-btn-sm', disabled: !factName.trim(), onClick: () => void saveFact() }, t('actions.save'))))
            : null,

          // T2_PROPOSED Quarantine Banner
          quarantined.length > 0
            ? h('div', { className: 'dots-banner dots-banner-warn' },
                h('span', { style: { fontWeight: 600 } }, tpl(t('lifeGraph.quarantineBanner'), { n: quarantined.length })),
                h(Badge, { tone: 'warn' }, t('memory.T2_PROPOSED')))
            : null,

          // Visual SVG Mini-Graph + Selected Entity Node Card
          h('div', { className: 'dots-grid-2' },
            h('section', { className: 'dots-card' },
              h('h3', { className: 'dots-card-title' }, t('lifeGraph.graphTitle')),
              graph.nodes.length === 0
                ? h('div', { className: 'dots-hint' }, t('lifeGraph.graphEmpty'))
                : h('div', { className: 'dots-graph-box' },
                    h('svg', { viewBox: `0 0 ${graph.width} ${graph.height}`, width: '100%', height: 230, role: 'group', 'aria-label': t('lifeGraph.graphTitle') },
                      ...graph.edges.map((e) => {
                        const isConnected = selectedNode && (e.from === selectedNode.id || e.to === selectedNode.id);
                        const showLabel = hoveredEdgeId === e.id || isConnected;
                        return h('g', {
                          key: e.id,
                          onMouseEnter: () => setHoveredEdgeId(e.id),
                          onMouseLeave: () => setHoveredEdgeId(null),
                        },
                          h('line', {
                            x1: e.x1, y1: e.y1, x2: e.x2, y2: e.y2,
                            stroke: e.tainted
                              ? 'var(--dsw-alias-state-error-primary)'
                              : (isConnected ? 'var(--dots-accent)' : 'var(--dsw-alias-border-l2)'),
                            strokeWidth: isConnected ? 2.2 : 1.4,
                            opacity: selectedNode && !isConnected ? 0.35 : 0.9,
                          }),
                          showLabel
                            ? h('text', {
                                x: e.mx ?? (e.x1 + e.x2) / 2,
                                y: e.my ?? (e.y1 + e.y2) / 2 - 6,
                                fontSize: 10,
                                fontWeight: 500,
                                fill: 'var(--dsw-alias-label-secondary)',
                                textAnchor: 'middle',
                              }, relationLabel(e.relation))
                            : null);
                      }),
                      ...graph.nodes.map((n) => {
                        const isSel = selectedNode?.id === n.id;
                        const fill = n.tainted
                          ? 'var(--dsw-alias-state-error-primary)'
                          : (n.trustTier === 'T2_PROPOSED'
                              ? 'var(--dsw-alias-state-warn-primary)'
                              : 'var(--dots-accent)');
                        return h('g', {
                          key: n.id,
                          className: 'dots-graph-node',
                          role: 'button', tabIndex: 0, 'aria-pressed': isSel, 'aria-label': entityName(n.id, n.label),
                          onKeyDown: e => {
                            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedNodeId(n.id); }
                          },
                          onClick: () => setSelectedNodeId(n.id),
                        },
                          h('circle', {
                            cx: n.x, cy: n.y, r: isSel ? 11.5 : 8.5,
                            fill,
                            stroke: isSel ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-bg-base)',
                            strokeWidth: 2,
                          }),
                          h('text', {
                            x: n.x, y: n.y + 22,
                            fontSize: 11,
                            fontWeight: isSel ? 600 : 400,
                            fill: 'var(--dsw-alias-label-primary)',
                            textAnchor: 'middle',
                          }, entityName(n.id, n.label)));
                      })))),

            h('section', { className: 'dots-card' },
              h('h3', { className: 'dots-card-title' }, t('lifeGraph.selectedNode')),
              selectedNode
                ? h(Fragment, null,
                    h('div', { style: { fontWeight: 600, fontSize: 15 } }, entityName(selectedNode.id, selectedNode.raw?.canonicalName || selectedNode.label)),
                    h('div', { className: 'dots-actions' },
                      h(Badge, { tone: tierTone(selectedNode.raw || selectedNode) }, dotsValueLabel(t, 'memory', selectedNode.trustTier)),
                      h(Badge, { tone: 'neutral' }, dotsValueLabel(t, 'compartment', selectedNode.compartment)),
                      selectedNode.tainted ? h(Badge, { tone: 'error' }, t('memory.tainted')) : null),
                    summaryText(selectedNode)
                      ? h('div', { className: 'dots-hint' }, h(SettingsMarkdown, { text: summaryText(selectedNode), t }))
                      : null,
                    connectedEdges.length > 0
                      ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 } },
                          h('span', { className: 'dots-label' }, t('lifeGraph.relationsTitle')),
                          ...connectedEdges.map(ed => h('div', { key: ed.id, className: 'dots-hint', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 } },
                            h('span', null, `${ed.from === selectedNode.id ? '→' : '←'} ${relationLabel(ed.relation)} (${relatedLabel(ed.from === selectedNode.id ? ed.to : ed.from)})`),
                            ed.trustTier === 'T2_PROPOSED'
                              ? h('button', { type: 'button', className: 'dots-btn dots-btn-primary dots-btn-sm', onClick: () => void store.confirmT2(ed.id, 'edge') }, t('actions.confirmMemory'))
                              : null)))
                      : null,
                    h('div', { className: 'dots-actions', style: { marginTop: 'auto' } },
                      selectedNode.trustTier === 'T2_PROPOSED'
                        ? h('button', {
                            type: 'button',
                            className: 'dots-btn dots-btn-primary dots-btn-sm',
                            onClick: () => void store.confirmT2(selectedNode.id, 'entity'),
                          }, t('actions.confirmMemory'))
                        : null,
                      h('button', {
                        type: 'button',
                        className: 'dots-btn dots-btn-danger dots-btn-sm',
                        onClick: () => void store.forgetMemory(selectedNode.id),
                      }, t('actions.forgetMemory'))))
                : h('div', { className: 'dots-hint' }, t('lifeGraph.graphEmpty')))),

          // Facts list with 1-click Confirm Fact / HardForget
          h('section', { className: 'dots-card' },
            h('h3', { className: 'dots-card-title' }, `${t('lifeGraph.listTitle')} (${filtered.length})`),
            filtered.length === 0
              ? h('div', { className: 'dots-hint' }, t('lifeGraph.graphEmpty'))
              : filtered.map((item) => {
                  const isQuarantined = item.trustTier === 'T2_PROPOSED' || item.status === 'proposed';
                  const isEdge = Boolean(item.fromEntityId && item.toEntityId);
                  return h('div', { key: item.id, className: 'dots-visual-card' },
                    h('div', { className: 'dots-card-head' },
                      h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                        h(Badge, { tone: tierTone(item) }, dotsValueLabel(t, 'memory', item.trustTier || 'T1_VERIFIED_LOCAL')),
                        item.tainted ? h(Badge, { tone: 'error' }, t('memory.tainted')) : null,
                        h(Badge, { tone: 'neutral' }, dotsValueLabel(t, 'compartment', item.compartment || 'INTERNAL')),
                        h('strong', { style: { fontSize: 12.5 } }, entityName(item.id, item.canonicalName) || relationLabel(item.relation) || item.id)),
                      h('div', { className: 'dots-actions' },
                        isQuarantined
                          ? h('button', {
                              type: 'button',
                              className: 'dots-btn dots-btn-primary dots-btn-sm',
                              onClick: () => void store.confirmT2(item.id, isEdge ? 'edge' : 'entity'),
                            }, t('actions.confirmMemory'))
                          : null,
                        h('button', {
                          type: 'button',
                          className: 'dots-btn dots-btn-danger dots-btn-sm',
                          onClick: () => void store.forgetMemory(item.id),
                        }, t('actions.forgetMemory')))),
                    h(SettingsMarkdown, { text: summaryText(item), t }));
                }))),
      );
    }

    function CloudSyncView({ store, snap, t }) {
      const cloud = snap.cloud;
      const transportLabel = cloud.transport && cloud.transport !== 'offline'
        ? dotsValueLabel(t, 'cloud.transport', cloud.transport)
        : t('cloud.offline');

      return h(Fragment, null,
        h(GlobalViewTopbar, {
          title: t('workspace.cloud'),
          store,
          snap,
          t,
          actions: h('button', {
            type: 'button',
            className: 'dots-btn dots-btn-primary dots-btn-sm',
            disabled: cloud.syncInFlight || !cloud.configured,
            onClick: () => void store.syncCloudNow(),
          }, h(SmallIcon, { kind: 'refresh', size: 12 }), cloud.syncInFlight ? t('cloud.syncing') : t('actions.syncNow')),
        }),

        h('div', { className: 'dots-main-scroll' },
          h('div', { className: 'dots-grid-3' },
            h('section', { className: 'dots-card' },
              h('div', { className: 'dots-card-head' },
                h('h3', { className: 'dots-card-title' }, h(SmallIcon, { kind: 'cloud', size: 14 }), t('cloud.brainStatus')),
                h(Badge, { tone: cloud.connected ? 'success' : 'warn' },
                  h(StatusDot, { status: cloud.connected ? 'active' : 'paused', pulse: cloud.connected }),
                  cloud.connected ? t('cloud.online') : t('cloud.offline'))),
              h('div', { className: 'dots-hint' }, `${t('cloud.transport')}: `, h('code', { className: 'dots-inline-code' }, transportLabel)),
              h('div', { className: 'dots-hint' }, `${t('cloud.endpoint')}: `, h('code', { className: 'dots-inline-code' }, cloud.endpoint || t('cloud.notConfigured')))),

            h('section', { className: 'dots-card' },
              h('div', { className: 'dots-card-head' },
                h('h3', { className: 'dots-card-title' }, t('cloud.bridgeStatus')),
                h(Badge, { tone: cloud.bridgeOnline ? 'success' : 'neutral' },
                  h(StatusDot, { status: cloud.bridgeOnline ? 'active' : 'paused', pulse: cloud.bridgeOnline }),
                  cloud.bridgeOnline ? t('cloud.online') : t('cloud.offline'))),
              h('div', { className: 'dots-label' }, t('cloud.capabilities')),
              h('div', { className: 'dots-actions' },
                ...(cloud.bridgeCapabilities ?? []).map(cap => h(Badge, { key: cap, tone: 'neutral' }, dotsValueLabel(t, 'cloud.capability', cap))))),

            h('section', { className: 'dots-card' },
              h('div', { className: 'dots-card-head' },
                h('h3', { className: 'dots-card-title' }, t('cloud.syncSchedule')),
                h(Badge, { tone: 'accent' }, t('cloud.scheduleBadge'))),
              h('div', { className: 'dots-hint' }, `${t('cloud.lastSync')}: ${cloud.lastSyncAt ? formatDateTime(cloud.lastSyncAt, t, snap.settings?.defaultTimezone) : t('cloud.never')}`),
              h('div', { className: 'dots-hint' }, `${t('cloud.outboxPending')}: ${cloud.outboxCount ?? 0}`))),

          h('section', { className: 'dots-card' },
            h('div', { className: 'dots-card-head' },
              h('h3', { className: 'dots-card-title' }, t('cloud.queueTitle')),
              h(Badge, { tone: (cloud.waitingLocalBridge?.length ?? 0) > 0 ? 'warn' : 'success' }, String(cloud.waitingLocalBridge?.length ?? 0))),
            (cloud.waitingLocalBridge?.length ?? 0) === 0
              ? h('div', { className: 'dots-hint' }, t('cloud.queueEmpty'))
              : cloud.waitingLocalBridge.map((item, i) => h('div', { key: item.id || i, className: 'dots-visual-card' },
                  h('div', { className: 'dots-card-head' },
                    h('strong', null, item.title || item.missionId || item.id),
                    h(Badge, { tone: 'warn' }, item.requiredCapability ? dotsValueLabel(t, 'cloud.capability', item.requiredCapability) : t('cloud.waiting'))),
                  item.objective ? h('div', { className: 'dots-hint' }, item.objective) : null)))),
      );
    }

    function AuditCashGuardView({ store, snap, t }) {
      const [botFilter, setBotFilter] = useState('');
      const [tierFilter, setTierFilter] = useState('');
      const [taintedOnly, setTaintedOnly] = useState(false);

      const dailyUsd = Number(snap.routing.dailyCashUsd ?? 0) || 0;
      const softCap = Math.max(0, Number(snap.settings?.globalSoftCapDailyUsd ?? 1));
      const hardCap = Math.max(0, Number(snap.settings?.globalMaxUsdPerDay ?? 5));
      const pct = hardCap ? Math.min(100, Math.round((dailyUsd / hardCap) * 100)) : 100;
      const softPct = hardCap ? Math.min(100, Math.round((softCap / hardCap) * 100)) : 0;
      const meterTone = dailyUsd >= hardCap ? 'is-err' : (dailyUsd >= softCap ? 'is-warn' : 'is-ok');

      const chainValid = snap.audit.chainVerification?.valid;
      const filteredEvents = useMemo(() => {
        return (snap.audit.events ?? []).filter((ev) => {
          if (botFilter && ev.botId !== botFilter) return false;
          if (tierFilter && ev.riskTier !== tierFilter) return false;
          if (taintedOnly && !ev.tainted) return false;
          return true;
        });
      }, [snap.audit.events, botFilter, tierFilter, taintedOnly]);

      return h(Fragment, null,
        h(GlobalViewTopbar, {
          title: t('workspace.audit'),
          store,
          snap,
          t,
          actions: h(Fragment, null,
            chainValid == null ? h(Badge, { tone: 'neutral' }, t('security.chainUnknown')) : h(Badge, { tone: chainValid ? 'success' : 'error' },
              h(SmallIcon, { kind: chainValid ? 'check' : 'alert', size: 12 }),
              chainValid ? t('security.chainVerified') : t('security.chainBroken')),
            h('button', { type: 'button', className: 'dots-btn dots-btn-sm', onClick: () => { void store.loadAudit({ botId: botFilter }); void store.loadRouting(); } },
              h(SmallIcon, { kind: 'refresh', size: 12 }), t('actions.refresh'))),
        }),

        h('div', { className: 'dots-main-scroll' },
          // CashGuard Daily Gauge
          h('section', { className: 'dots-card' },
            h('div', { className: 'dots-card-head' },
              h('h3', { className: 'dots-card-title' }, t('cashGuard.dailyGauge')),
              h('strong', { style: { fontVariantNumeric: 'tabular-nums' } }, `${formatUsd(dailyUsd)} / ${formatUsd(hardCap)}`)),
            h('div', { className: 'dots-meter' },
              h('div', { className: `dots-meter-fill ${meterTone}`, style: { width: `${pct}%` } }),
              h('div', { className: 'dots-meter-marker', style: { left: `${softPct}%` }, title: `${t('cashGuard.softCap')}: ${formatUsd(softCap)}` })),
            h('div', { className: 'dots-card-head' },
              h('span', { className: 'dots-hint' }, `${t('cashGuard.softCap')}: ${formatUsd(softCap)}`),
              h('span', { className: 'dots-hint' }, `${t('cashGuard.hardCap')}: ${formatUsd(hardCap)}`))),

          // Routing Matrix
          snap.routing.matrix
            ? h('details', { className: 'dots-details' },
                h('summary', null, t('audit.routingMatrix')),
                h('pre', { className: 'dots-pre' }, snap.routing.matrix))
            : null,

          // Filterable Audit Ledger
          h('section', { className: 'dots-card' },
            h('div', { className: 'dots-card-head' },
              h('div', { className: 'dots-actions' },
                h('select', { className: 'dots-select', style: { width: 170 }, 'aria-label': t('audit.filterAllBots'), value: botFilter, onChange: e => setBotFilter(e.target.value) },
                  h('option', { value: '' }, t('audit.filterAllBots')),
                  ...snap.bots.map(b => h('option', { key: b.id, value: b.id }, b.name))),
                h('select', { className: 'dots-select', style: { width: 190 }, 'aria-label': t('audit.filterAllTiers'), value: tierFilter, onChange: e => setTierFilter(e.target.value) },
                  h('option', { value: '' }, t('audit.filterAllTiers')),
                  ...RISK_TIERS.map(rt => h('option', { key: rt, value: rt }, dotsValueLabel(t, 'risk', rt)))),
                h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' } },
                  h('input', { type: 'checkbox', checked: taintedOnly, onChange: e => setTaintedOnly(e.target.checked) }),
                  t('audit.taintedOnly')))),
            filteredEvents.length === 0
              ? h('div', { className: 'dots-hint' }, t('audit.empty'))
              : filteredEvents.slice(0, 60).map((ev) => {
                  const decTone = ev.policyDecision === 'denied' || ev.policyDecision === 'aborted' ? 'error' : (ev.policyDecision === 'approved_by_user' ? 'success' : 'neutral');
                  return h('div', { key: `${ev.seq}-${ev.hash}`, className: 'dots-visual-card' },
                    h('div', { className: 'dots-card-head' },
                      h('div', { className: 'dots-actions' },
                        h('code', { className: 'dots-inline-code' }, `#${ev.seq}`),
                        h(Badge, { tone: ev.riskTier === 'L4' ? 'error' : (ev.riskTier === 'L3' ? 'warn' : 'neutral') }, dotsValueLabel(t, 'risk', ev.riskTier)),
                        h(Badge, { tone: decTone }, dotsValueLabel(t, 'audit', ev.policyDecision)),
                        ev.tainted ? h(Badge, { tone: 'error' }, t('memory.tainted')) : null,
                        h('strong', { title: ev.actionType, style: { fontSize: 12 } }, dotsValueLabel(t, 'audit.action', ev.actionType))),
                      h('span', { className: 'dots-hint' },
                        `${formatDateTime(ev.timestamp, t, snap.settings?.defaultTimezone)}${ev.costUsd ? ` · ${formatUsd(ev.costUsd)}` : ''}${ev.hash ? ` · ${ev.hash.slice(0, 10)}` : ''}`)),
                    h('div', { className: 'dots-hint' }, ev.redactedSummary));
                }))),
      );
    }
