    function StatusBadge({ status, t }) {
      const tone = statusTone(status)
      return h('span', { className: `dw-badge dw-badge-${tone}` }, t(status) || status)
    }

    function RunInspector({ run, onStop, t }) {
      if (!run) {
        return h('div', { className: 'dw-card' },
          h('span', { className: 'dw-muted' }, t('emptyRuns')))
      }
      const phases = Array.isArray(run.phases) ? run.phases : []
      const agents = Array.isArray(run.agents) ? run.agents : []
      const logs = Array.isArray(run.logs) ? run.logs : []

      return h('div', { className: 'dw-col', style: { gap: '12px' } },
        h('div', { className: 'dw-card' },
          h('div', { className: 'dw-row dw-between dw-wrap' },
            h('div', { className: 'dw-col', style: { gap: '3px' } },
              h('strong', null, run.title || run.id),
              h('span', { className: 'dw-muted dw-mono' },
                `${run.id} · ${formatDuration(run.createdAt, run.completedAt)} · ${t('labels.tokens')}: ${formatTokens(run.tokens?.totalTokens ?? 0)}`)),
            h('div', { className: 'dw-row' },
              h(StatusBadge, { status: run.status, t }),
              run.status === 'running'
                ? h('button', {
                  type: 'button',
                  className: 'dw-btn dw-btn-danger dw-btn-xs',
                  onClick: () => onStop(run.id),
                }, h(SmallIcon, { kind: 'stop', size: 12 }), t('stop'))
                : null)),

          run.error
            ? h('div', {
              className: 'dw-log-box',
              style: { borderColor: 'var(--dsw-alias-state-danger-primary)' },
            }, `${t('sections.error')}: ${run.error}${run.traceback ? `\n\n${run.traceback}` : ''}`)
            : null),

        h('div', { className: 'dw-card' },
          h('strong', { style: { fontSize: '12.5px' } }, t('sections.phases')),
          phases.length === 0
            ? h('span', { className: 'dw-muted' }, t('labels.noPhases'))
            : h('div', { className: 'dw-phase-list' },
              ...phases.map((p, idx) => {
                const isActive = run.status === 'running' && idx === phases.length - 1 && !p.endedAt
                return h('span', {
                  key: `${p.name}-${idx}`,
                  className: `dw-phase-chip${isActive ? ' dw-phase-chip-active' : ''}`,
                }, isActive ? '● ' : '✓ ', p.name)
              }))),

        h('div', { className: 'dw-card' },
          h('strong', { style: { fontSize: '12.5px' } }, `${t('sections.agents')} (${agents.length})`),
          agents.length === 0
            ? h('span', { className: 'dw-muted' }, t('labels.noAgents'))
            : h('div', { className: 'dw-agent-grid' },
              ...agents.map(ag => h('div', { key: ag.agentId, className: 'dw-agent-card' },
                h('div', { className: 'dw-row dw-between' },
                  h('strong', { style: { fontSize: '12px' } }, ag.role || ag.typeName || 'agent'),
                  h('span', { className: 'dw-badge dw-badge-muted' }, ag.status || 'idle')),
                h('span', { className: 'dw-muted dw-mono' }, `${t('labels.model')}: ${ag.model || 'default'}`),
                h('span', { className: 'dw-muted dw-mono' },
                  `${t('labels.turns')}: ${ag.turns ?? 0} · ${t('labels.tokens')}: ${formatTokens(ag.tokens?.totalTokens ?? 0)}`),
                ag.workspace && ag.workspace !== 'inherit'
                  ? h('span', { className: 'dw-muted dw-mono' }, `${t('labels.workspace')}: ${ag.workspace}`)
                  : null)))),

        h('div', { className: 'dw-card' },
          h('strong', { style: { fontSize: '12.5px' } }, `${t('sections.logs')} (${logs.length})`),
          logs.length === 0
            ? h('span', { className: 'dw-muted' }, t('labels.noLogs'))
            : h('div', { className: 'dw-log-box' },
              logs.map(l => `[${l.seq}] ${l.text}`).join('\n'))))
    }

    function SavedWorkflowsPanel({ items, onRun, t }) {
      const [argsByPath, setArgsByPath] = useState({})
      if (!items || items.length === 0) {
        return h('div', { className: 'dw-card' },
          h('span', { className: 'dw-muted' }, t('emptySaved')))
      }
      return h('div', { className: 'dw-col' },
        ...items.map(wf => h('div', { key: wf.scriptPath, className: 'dw-card' },
          h('div', { className: 'dw-row dw-between dw-wrap' },
            h('div', { className: 'dw-col', style: { gap: '2px' } },
              h('div', { className: 'dw-row' },
                h('strong', null, wf.name || wf.id),
                h('span', { className: 'dw-badge dw-badge-muted' }, wf.scope)),
              wf.description ? h('span', { className: 'dw-muted' }, wf.description) : null,
              h('span', { className: 'dw-muted dw-mono' }, wf.relativePath || wf.scriptPath)),
            h('button', {
              type: 'button',
              className: 'dw-btn dw-btn-primary dw-btn-xs',
              onClick: () => {
                let parsedArgs = {}
                const raw = argsByPath[wf.scriptPath]
                if (raw && raw.trim()) {
                  try { parsedArgs = JSON.parse(raw) } catch {}
                }
                void onRun(wf.scriptPath, parsedArgs)
              },
            }, h(SmallIcon, { kind: 'play', size: 12 }), t('run'))),
          wf.argsSchema
            ? h('input', {
              className: 'dw-input dw-mono',
              placeholder: `${t('labels.argsJson')}: {}`,
              value: argsByPath[wf.scriptPath] || '',
              onChange: e => setArgsByPath(prev => ({ ...prev, [wf.scriptPath]: e.target.value })),
            })
            : null)))
    }

    function WorkflowsSurface({ store, state, sessionId = null, compact = false, onOpenFullPage = null, t }) {
      const [subTab, setSubTab] = useState('runs')
      const runs = state.runs || []
      const activeRun = runs.find(r => r.id === state.selectedRunId) ?? runs[0] ?? null

      return h('div', { className: 'dw-col', style: { gap: '12px' } },
        h('div', { className: 'dw-row dw-between dw-wrap' },
          h('div', { className: 'dw-tabs' },
            h('button', {
              type: 'button',
              className: `dw-tab-btn${subTab === 'runs' ? ' dw-tab-btn-active' : ''}`,
              onClick: () => setSubTab('runs'),
            }, `${t('tabs.runs')} (${runs.length})`),
            h('button', {
              type: 'button',
              className: `dw-tab-btn${subTab === 'saved' ? ' dw-tab-btn-active' : ''}`,
              onClick: () => setSubTab('saved'),
            }, `${t('tabs.saved')} (${(state.savedWorkflows || []).length})`)),
          h('div', { className: 'dw-row', style: { gap: '4px' } },
            h('button', {
              type: 'button',
              className: 'dw-btn dw-btn-xs',
              disabled: state.loading,
              onClick: () => void store.loadState(sessionId),
            }, t('refresh')),
            compact && onOpenFullPage
              ? h('button', {
                type: 'button',
                className: 'dw-btn dw-btn-ghost dw-btn-icon',
                title: t('openFullPage'),
                'aria-label': t('openFullPage'),
                onClick: onOpenFullPage,
              }, h(SmallIcon, { kind: 'expand', size: 13 }))
              : null)),

        subTab === 'saved'
          ? h(SavedWorkflowsPanel, {
            items: state.savedWorkflows,
            onRun: (path, args) => store.runSavedWorkflow(path, args, sessionId),
            t,
          })
          : h('div', { className: 'dw-col', style: { gap: '10px' } },
            runs.length > 1
              ? h('div', { className: 'dw-run-list' },
                ...runs.slice(0, compact ? 5 : 15).map(r => h('button', {
                  key: r.id,
                  type: 'button',
                  className: `dw-run-item${activeRun?.id === r.id ? ' dw-run-item-selected' : ''}`,
                  onClick: () => store.selectRun(r.id),
                },
                h('div', { className: 'dw-row dw-between' },
                  h('strong', { style: { fontSize: '12px' } }, r.title || r.id),
                  h(StatusBadge, { status: r.status, t })),
                h('span', { className: 'dw-muted dw-mono' },
                  `${r.currentPhase || r.status} · ${formatTokens(r.tokens?.totalTokens ?? 0)} tok`))))
              : null,
            h(RunInspector, {
              run: activeRun,
              onStop: id => void store.stopRun(id),
              t,
            })))
    }
