    function statusBadgeClass(status) {
      if (status === 'completed' || status === 'passed' || status === 'pass') return 'tw-badge tw-badge-pass'
      if (status === 'failed' || status === 'fail' || status === 'stopped') return 'tw-badge tw-badge-fail'
      if (status === 'running') return 'tw-badge tw-badge-run'
      return 'tw-badge tw-badge-wait'
    }

    function GateCard({ gateKey, verdict, t }) {
      const status = verdict?.status || 'pending'
      return h('div', { className: 'tw-card', style: { marginBottom: 0, padding: '8px 10px' } },
        h('div', { className: 'tw-row tw-between' },
          h('strong', { style: { fontSize: '12px' } }, t(`gate.${gateKey}`)),
          h('span', { className: statusBadgeClass(status) }, status)),
        verdict?.route?.model
          ? h('div', { className: 'tw-muted tw-code', style: { marginTop: '4px' } },
            `${verdict.route.provider}/${verdict.route.model}`)
          : null,
        verdict?.summary
          ? h('div', { className: 'tw-muted', style: { marginTop: '4px' } }, verdict.summary)
          : null)
    }

    function ProjectLauncher({ store, state, t }) {
      const [goal, setGoal] = useState('')
      const [slug, setSlug] = useState('')
      const [integrityMode, setIntegrityMode] = useState(state.settings.defaultIntegrityMode || 'development')
      const [executionPath, setExecutionPath] = useState(state.settings.defaultExecutionPath || 'general')

      const onSubmit = async (e) => {
        e.preventDefault()
        if (!goal.trim()) return
        const res = await store.startProject({
          goal: goal.trim(),
          projectName: slug.trim() || undefined,
          integrityMode,
          executionPath,
        })
        if (res) {
          setGoal('')
          setSlug('')
        }
      }

      return h('form', { className: 'tw-card', onSubmit },
        h('h3', { className: 'tw-h3' }, t('launcher.start')),
        h('div', { className: 'tw-field' },
          h('textarea', {
            className: 'tw-textarea',
            rows: 2,
            placeholder: t('launcher.goalPlaceholder'),
            value: goal,
            onChange: e => setGoal(e.target.value),
          })),
        h('div', { className: 'tw-row', style: { marginBottom: '8px' } },
          h('input', {
            className: 'tw-input',
            style: { flex: '1 1 140px' },
            placeholder: t('launcher.projectNamePlaceholder'),
            value: slug,
            onChange: e => setSlug(e.target.value),
          }),
          h('select', {
            className: 'tw-select',
            style: { flex: '1 1 120px' },
            value: integrityMode,
            onChange: e => setIntegrityMode(e.target.value),
          },
          h('option', { value: 'development' }, 'development'),
          h('option', { value: 'demo' }, 'demo'),
          h('option', { value: 'benchmark' }, 'benchmark')),
          h('select', {
            className: 'tw-select',
            style: { flex: '1 1 120px' },
            value: executionPath,
            onChange: e => setExecutionPath(e.target.value),
          },
          h('option', { value: 'general' }, 'general'),
          h('option', { value: 'iterative' }, 'iterative'),
          h('option', { value: 'document-review' }, 'document-review'),
          h('option', { value: 'math-proof' }, 'math-proof'),
          h('option', { value: 'math-proof-large' }, 'math-proof-large'))),
        h('button', {
          type: 'submit',
          className: 'tw-btn tw-btn-primary',
          disabled: state.loading || !goal.trim(),
        }, t('launcher.start')))
    }

    function ProjectInspector({ store, state, project, artifacts, compact = false, onOpenFullPage, t }) {
      if (!project) {
        return h('div', { className: 'tw-card' },
          h('h3', { className: 'tw-h3' }, t('empty.title')),
          h('p', { className: 'tw-muted' }, t('empty.subtitle')))
      }

      const milestones = Array.isArray(project.milestones) ? project.milestones : []
      const handoffs = Array.isArray(project.handoffHistory) ? project.handoffHistory : []

      return h(Fragment, null,
        h('div', { className: 'tw-card' },
          h('div', { className: 'tw-row tw-between' },
            h('div', null,
              h('h3', { className: 'tw-h3', style: { marginBottom: '2px' } }, project.name),
              h('div', { className: 'tw-muted tw-code' }, `${t('meta.dir')}: ${project.projectDir}`)),
            h('span', { className: statusBadgeClass(project.status) }, project.status)),
          h('div', { className: 'tw-row', style: { marginTop: '8px' } },
            h('span', { className: 'tw-badge' }, `${t('meta.integrity')}: ${project.integrityMode}`),
            h('span', { className: 'tw-badge' }, `${t('meta.path')}: ${project.executionPath}`),
            h('span', { className: 'tw-badge' }, `${t('meta.handoffs')}: ${handoffs.length}`)),
          h('div', { className: 'tw-row', style: { marginTop: '10px' } },
            !project.approved
              ? h('button', {
                type: 'button',
                className: 'tw-btn tw-btn-primary',
                onClick: () => void store.approveProject(project.id),
              }, t('launcher.approve'))
              : null,
            project.status === 'running'
              ? h('button', {
                type: 'button',
                className: 'tw-btn',
                onClick: () => void store.controlProject(project.id, 'pause'),
              }, t('controls.pause'))
              : null,
            project.status === 'paused'
              ? h('button', {
                type: 'button',
                className: 'tw-btn tw-btn-primary',
                onClick: () => void store.controlProject(project.id, 'resume'),
              }, t('controls.resume'))
              : null,
            (project.status === 'running' || project.status === 'paused' || project.status === 'awaiting_approval')
              ? h('button', {
                type: 'button',
                className: 'tw-btn',
                onClick: () => void store.controlProject(project.id, 'stop'),
              }, t('controls.stop'))
              : null,
            compact && onOpenFullPage
              ? h('button', {
                type: 'button',
                className: 'tw-btn',
                onClick: onOpenFullPage,
              }, t('controls.openFull'))
              : null),
          project.error
            ? h('div', { className: 'tw-muted', style: { color: 'var(--dsw-alias-status-danger, #dc2626)', marginTop: '8px' } }, project.error)
            : null),

        artifacts?.spec
          ? h('div', { className: 'tw-card' },
            h('h3', { className: 'tw-h3' }, t('section.phase1')),
            h('pre', { className: 'tw-pre' }, artifacts.spec))
          : null,

        h('div', { className: 'tw-card' },
          h('h3', { className: 'tw-h3' }, t('section.gates')),
          h('div', { className: 'tw-gates-grid' },
            h(GateCard, { gateKey: 'critic', verdict: milestones[milestones.length - 1]?.gates?.critic, t }),
            h(GateCard, { gateKey: 'challenger', verdict: milestones[milestones.length - 1]?.gates?.challenger, t }),
            h(GateCard, { gateKey: 'auditor', verdict: milestones[milestones.length - 1]?.gates?.auditor, t }),
            h(GateCard, { gateKey: 'success_auditor', verdict: project.successGate, t }))),

        h('div', { className: 'tw-card' },
          h('h3', { className: 'tw-h3' }, t('section.milestones')),
          milestones.length === 0
            ? h('div', { className: 'tw-muted' }, 'Phase 2 will decompose milestones upon approval.')
            : milestones.map(ms => h('div', {
              key: ms.id,
              style: {
                padding: '8px 0',
                borderTop: '1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.14))',
              },
            },
            h('div', { className: 'tw-row tw-between' },
              h('strong', null, `${ms.id}: ${ms.title}`),
              h('div', { className: 'tw-row' },
                ms.repairCount > 0 ? h('span', { className: 'tw-badge' }, `${t('meta.repairs')}: ${ms.repairCount}`) : null,
                h('span', { className: statusBadgeClass(ms.status) }, ms.status))),
            ms.orchestratorSessionId
              ? h('div', { className: 'tw-muted tw-code', style: { marginTop: '3px' } },
                `orchestrator: ${ms.orchestratorSessionId}`)
              : null,
            Array.isArray(ms.workers) && ms.workers.length > 0
              ? h('div', { style: { marginTop: '6px' } },
                h('div', { className: 'tw-muted', style: { fontWeight: 600 } }, t('section.workers')),
                ...ms.workers.map(w => h('div', { key: w.id, className: 'tw-muted tw-code' },
                  `${w.id} [${w.status}]: ${(w.ownedPaths || []).join(', ')}`)))
              : null))))
    }
