    function BoardTab({ store, state, t }) {
      const [postText, setPostText] = useState('')
      const [postChannel, setPostChannel] = useState('general')
      const listRef = useRef(null)
      const channels = Object.values(state.activeSwarm?.channels ?? {})

      const filteredPosts = useMemo(() => {
        const q = (state.searchQuery || '').trim().toLowerCase()
        return (state.posts ?? []).filter((p) => {
          if (state.filterChannel && p.channel !== state.filterChannel) return false
          if (!q) return true
          return (`#${p.seq} @${p.author} #${p.channel} ${p.text}`).toLowerCase().includes(q)
        })
      }, [state.posts, state.filterChannel, state.searchQuery])

      useEffect(() => {
        if (state.autoFollow && listRef.current) {
          listRef.current.scrollTop = listRef.current.scrollHeight
        }
      }, [filteredPosts.length, state.autoFollow])

      const submitPost = async (e) => {
        e.preventDefault()
        if (!postText.trim()) return
        const res = await store.postMessage({ text: postText, channel: postChannel })
        if (res) setPostText('')
      }

      return h('div', { className: 'sw-card' },
        h('div', { className: 'sw-row sw-between' },
          h('input', {
            className: 'sw-input sw-input-grow',
            placeholder: t('board.searchPlaceholder'),
            value: state.searchQuery,
            onChange: e => store.setState(prev => ({ ...prev, searchQuery: e.target.value })),
          }),
          h('select', {
            className: 'sw-select',
            value: state.filterChannel,
            onChange: e => store.setState(prev => ({ ...prev, filterChannel: e.target.value })),
          },
          h('option', { value: '' }, t('board.allChannels')),
          ...channels.map(ch => h('option', { key: ch.name, value: ch.name }, `#${ch.name}`))),
          h('label', { className: 'sw-field-inline sw-muted' },
            h('input', {
              type: 'checkbox',
              checked: state.autoFollow,
              onChange: e => store.setState(prev => ({ ...prev, autoFollow: e.target.checked })),
            }),
            t('follow'))),

        h('div', { ref: listRef, className: 'sw-post-list' },
          filteredPosts.length === 0
            ? h('div', { className: 'sw-muted', style: { padding: '12px 4px' } }, t('board.empty'))
            : filteredPosts.map(p => h('div', { key: `${p.swarmId}-${p.seq}`, className: 'sw-post' },
                h('div', { className: 'sw-post-meta' },
                  h('div', { className: 'sw-row', style: { gap: '6px' } },
                    h('span', { className: 'sw-seq' }, `#${p.seq}`),
                    h('strong', null, `@${p.author}`),
                    p.channel && p.channel !== 'general'
                      ? h('span', { className: 'sw-badge' }, `#${p.channel}`)
                      : null,
                    ...(p.targets ?? []).map(tgt => h('span', { key: tgt, className: 'sw-badge' }, `@${tgt}`))),
                  h('span', null, formatRelativeTime(p.timestamp))),
                h('div', { className: 'sw-post-body' }, p.text)))),

        h('form', { className: 'sw-row', onSubmit: submitPost },
          h('select', {
            className: 'sw-select',
            value: postChannel,
            onChange: e => setPostChannel(e.target.value),
          },
          ...channels.filter(c => !c.archived).map(ch => h('option', { key: ch.name, value: ch.name }, `#${ch.name}`))),
          h('input', {
            className: 'sw-input sw-input-grow',
            placeholder: t('board.postPlaceholder'),
            value: postText,
            onChange: e => setPostText(e.target.value),
          }),
          h('button', { type: 'submit', className: 'sw-btn sw-btn-primary' }, t('board.send'))))
    }

    function MembersTab({ store, state, onOpenSession, t }) {
      const [name, setName] = useState('')
      const [brief, setBrief] = useState('')
      const [workspace, setWorkspace] = useState(state.settings?.defaultWorkspace || 'inherit')
      const [model, setModel] = useState('')
      const members = state.activeSwarm?.members ?? []

      const flatModelOptions = useMemo(() => {
        const opts = []
        for (const p of state.modelsCatalog?.providers ?? []) {
          for (const m of p.models ?? []) {
            opts.push(`${p.id}/${m.id}`)
          }
        }
        return opts
      }, [state.modelsCatalog])

      const submitAdd = async (e) => {
        e.preventDefault()
        if (!name.trim() || !brief.trim()) return
        const res = await store.addMember({
          name: name.trim(),
          brief: brief.trim(),
          model: model.trim() || undefined,
          workspace,
        })
        if (res) {
          setName('')
          setBrief('')
        }
      }

      return h('div', { className: 'sw-card' },
        h('form', { className: 'sw-row', onSubmit: submitAdd },
          h('input', {
            className: 'sw-input',
            style: { width: '140px' },
            placeholder: t('members.namePlaceholder'),
            value: name,
            onChange: e => setName(e.target.value),
          }),
          h('input', {
            className: 'sw-input sw-input-grow',
            placeholder: t('members.briefPlaceholder'),
            value: brief,
            onChange: e => setBrief(e.target.value),
          }),
          h('select', {
            className: 'sw-select',
            value: workspace,
            onChange: e => setWorkspace(e.target.value),
            'aria-label': t('members.workspace'),
          },
          h('option', { value: 'inherit' }, 'inherit'),
          h('option', { value: 'share' }, 'share'),
          h('option', { value: 'branch' }, 'branch')),
          h('select', {
            className: 'sw-select',
            value: model,
            onChange: e => setModel(e.target.value),
            'aria-label': t('members.model'),
          },
          h('option', { value: '' }, 'inherit'),
          h('option', { value: 'flash_lite' }, 'flash_lite'),
          h('option', { value: 'flash' }, 'flash'),
          h('option', { value: 'pro' }, 'pro'),
          ...flatModelOptions.map(opt => h('option', { key: opt, value: opt }, opt))),
          h('button', { type: 'submit', className: 'sw-btn sw-btn-primary' }, t('members.addSubmit'))),

        members.length === 0
          ? h('div', { className: 'sw-muted' }, t('members.empty'))
          : h('div', { className: 'sw-member-grid' },
              ...members.map((m) => {
                const statusKey = `members.status.${m.status}`
                const canSwitchModel = m.status === 'waiting' || m.role === 'coordinator'
                const currentModelStr = m.modelSelection
                  ? `${m.modelSelection.provider}/${m.modelSelection.model}`
                  : 'inherit'
                return h('div', { key: m.name, className: 'sw-member-card' },
                  h('div', { className: 'sw-row sw-between' },
                    h('div', { className: 'sw-row', style: { gap: '6px' } },
                      h('strong', null, `@${m.name}`),
                      h('span', { className: 'sw-badge' }, m.role)),
                    h('span', { className: `sw-badge sw-badge-${m.status}` }, t(statusKey))),
                  h('div', { className: 'sw-muted' }, `${currentModelStr}${m.workspaceMode !== 'inherit' ? ` · ${m.workspaceMode}` : ''}`),
                  m.brief ? h('div', { style: { fontSize: '12px' } }, m.brief) : null,
                  h('div', { className: 'sw-row sw-between' },
                    canSwitchModel
                      ? h('select', {
                          className: 'sw-select',
                          style: { maxWidth: '155px' },
                          value: '',
                          'aria-label': t('members.switchModel'),
                          onChange: (e) => {
                            if (e.target.value) void store.switchModel(m.name, e.target.value)
                          },
                        },
                        h('option', { value: '' }, t('members.switchModel')),
                        h('option', { value: 'flash_lite' }, 'flash_lite'),
                        h('option', { value: 'flash' }, 'flash'),
                        h('option', { value: 'pro' }, 'pro'),
                        ...flatModelOptions.map(opt => h('option', { key: opt, value: opt }, opt)))
                      : h('span', null),
                    h('div', { className: 'sw-row', style: { gap: '4px' } },
                      m.sessionId && onOpenSession
                        ? h('button', {
                            type: 'button',
                            className: 'sw-btn sw-btn-xs',
                            onClick: () => onOpenSession(m.sessionId),
                          }, t('members.openChat'))
                        : null,
                      m.role !== 'coordinator' && (m.status === 'working' || m.status === 'waiting')
                        ? h('button', {
                            type: 'button',
                            className: 'sw-btn sw-btn-xs sw-btn-danger',
                            onClick: () => void store.killMember(m.name),
                          }, t('members.kill'))
                        : null)))
              })))
    }

    function GraphTab({ store, state, t }) {
      const [playing, setPlaying] = useState(false)
      const maxSeq = state.posts?.length ? state.posts[state.posts.length - 1].seq : 0
      const effectiveSeq = state.replaySeq === null ? maxSeq : Math.min(state.replaySeq, maxSeq)

      useEffect(() => {
        if (!playing) return
        const timer = setInterval(() => {
          store.setState((prev) => {
            const cur = prev.replaySeq === null ? 0 : prev.replaySeq
            if (cur >= maxSeq) {
              setPlaying(false)
              return { ...prev, replaySeq: null }
            }
            return { ...prev, replaySeq: cur + 1 }
          })
        }, 700)
        return () => clearInterval(timer)
      }, [playing, maxSeq, store])

      const slice = useMemo(() => {
        return computeGraphSliceFromPosts(
          state.posts ?? [],
          state.activeSwarm?.members ?? [],
          effectiveSeq,
        )
      }, [state.posts, state.activeSwarm?.members, effectiveSeq])

      const layout = useMemo(() => computeCircularGraphLayout(slice.nodes, 480, 260), [slice.nodes])
      const posById = useMemo(() => new Map(layout.nodes.map(n => [n.id, n])), [layout.nodes])

      return h('div', { className: 'sw-card' },
        h('div', { className: 'sw-row sw-between' },
          h('span', { className: 'sw-muted' }, t('graph.legend', { nodes: slice.nodes.length, edges: slice.edges.length })),
          h('div', { className: 'sw-row', style: { gap: '4px' } },
            h('button', {
              type: 'button',
              className: 'sw-btn sw-btn-xs',
              disabled: maxSeq === 0,
              onClick: () => {
                setPlaying(false)
                store.setState(prev => ({
                  ...prev,
                  replaySeq: Math.max(0, (prev.replaySeq === null ? maxSeq : prev.replaySeq) - 1),
                }))
              },
            }, t('graph.stepBack')),
            h('button', {
              type: 'button',
              className: 'sw-btn sw-btn-xs',
              disabled: maxSeq === 0,
              onClick: () => {
                if (!playing && (state.replaySeq === null || state.replaySeq >= maxSeq)) {
                  store.setState(prev => ({ ...prev, replaySeq: 0 }))
                }
                setPlaying(p => !p)
              },
            }, playing ? t('graph.pause') : t('graph.play')),
            h('button', {
              type: 'button',
              className: 'sw-btn sw-btn-xs',
              disabled: maxSeq === 0,
              onClick: () => {
                setPlaying(false)
                store.setState(prev => ({
                  ...prev,
                  replaySeq: Math.min(maxSeq, (prev.replaySeq === null ? maxSeq : prev.replaySeq) + 1),
                }))
              },
            }, t('graph.stepFwd')),
            h('button', {
              type: 'button',
              className: 'sw-btn sw-btn-xs',
              onClick: () => {
                setPlaying(false)
                store.setState(prev => ({ ...prev, replaySeq: null }))
              },
            }, `${t('graph.reset')} (#${effectiveSeq}/${maxSeq})`))),

        layout.nodes.length === 0
          ? h('div', { className: 'sw-muted' }, t('graph.empty'))
          : h('div', { className: 'sw-graph-wrap' },
              h('svg', {
                className: 'sw-graph-svg',
                viewBox: `0 0 ${layout.width} ${layout.height}`,
                role: 'img',
                'aria-label': t('tabs.graph'),
              },
              h('defs', null,
                h('marker', {
                  id: 'sw-arrow',
                  viewBox: '0 0 10 10',
                  refX: 8,
                  refY: 5,
                  markerWidth: 6,
                  markerHeight: 6,
                  orient: 'auto-start-reverse',
                },
                h('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'var(--dsw-alias-state-business-primary)' }))),
              ...slice.edges.map((e) => {
                const a = posById.get(e.from)
                const b = posById.get(e.to)
                if (!a || !b) return null
                const dx = b.x - a.x
                const dy = b.y - a.y
                const dist = Math.hypot(dx, dy) || 1
                const pad = 22
                const sx = a.x + (dx / dist) * pad
                const sy = a.y + (dy / dist) * pad
                const ex = b.x - (dx / dist) * pad
                const ey = b.y - (dy / dist) * pad
                const mx = (sx + ex) / 2 - (dy / dist) * 14
                const my = (sy + ey) / 2 + (dx / dist) * 14
                return h('g', { key: `${e.from}->${e.to}` },
                  h('path', {
                    d: `M ${sx} ${sy} Q ${mx} ${my} ${ex} ${ey}`,
                    fill: 'none',
                    stroke: 'var(--dsw-alias-state-business-primary)',
                    strokeWidth: Math.min(4, 1 + e.count * 0.5),
                    strokeOpacity: 0.75,
                    markerEnd: 'url(#sw-arrow)',
                  }),
                  h('text', {
                    x: mx,
                    y: my,
                    fontSize: '10',
                    textAnchor: 'middle',
                    fill: 'var(--dsw-alias-label-secondary)',
                  }, `×${e.count}`))
              }),
              ...layout.nodes.map((n) => {
                const strokeColor = n.status === 'working'
                  ? 'var(--dsw-alias-state-success)'
                  : n.status === 'killed' || n.status === 'stopped'
                    ? 'var(--dsw-alias-border-l1)'
                    : 'var(--dsw-alias-state-business-primary)'
                return h('g', { key: n.id, transform: `translate(${n.x}, ${n.y})` },
                  h('circle', {
                    r: 18,
                    fill: 'var(--dsw-alias-bg-l1)',
                    stroke: strokeColor,
                    strokeWidth: 2.2,
                  }),
                  h('text', {
                    y: 4,
                    fontSize: '10.5',
                    fontWeight: '600',
                    textAnchor: 'middle',
                    fill: 'var(--dsw-alias-label-primary)',
                  }, `@${n.id.slice(0, 10)}`))
              }))))
    }

    function OverviewTab({ store, state, t }) {
      const [newChan, setNewChan] = useState('')
      const swarm = state.activeSwarm
      const channels = Object.values(swarm?.channels ?? {})
      const plan = swarm?.plan
      const view = swarm?.view

      const submitChannel = async (e) => {
        e.preventDefault()
        if (!newChan.trim()) return
        const res = await store.manageChannel({ channelAction: 'create', channel: newChan.trim() })
        if (res) setNewChan('')
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { className: 'sw-card' },
          h('div', { className: 'sw-row sw-between' },
            h('strong', null, t('overview.plan')),
            h('button', {
              type: 'button',
              className: 'sw-btn sw-btn-xs',
              onClick: () => void store.syncPlan(),
            }, t('overview.syncPlan'))),
          !plan && !view
            ? h('div', { className: 'sw-muted' }, t('overview.noPlan'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                view?.summary
                  ? h('div', { className: 'sw-post' },
                      h('strong', null, `${t('overview.narrator')}${view.headline ? `: ${view.headline}` : ''}`),
                      h('div', { style: { fontSize: '12.5px' } }, view.summary))
                  : null,
                ...(plan?.threads ?? []).map(th => h('div', { key: th.id, className: 'sw-post' },
                  h('div', { className: 'sw-row sw-between' },
                    h('strong', null, th.title),
                    h('span', { className: 'sw-badge' }, `${th.status}${th.owner ? ` · @${th.owner}` : ''}`)),
                  th.progress != null
                    ? h('div', { className: 'sw-progress-track' },
                        h('div', { className: 'sw-progress-fill', style: { width: `${th.progress}%` } }))
                    : null,
                  th.notes ? h('div', { className: 'sw-muted' }, th.notes) : null)))),

        h('div', { className: 'sw-card' },
          h('strong', null, t('overview.channels')),
          h('form', { className: 'sw-row', onSubmit: submitChannel },
            h('input', {
              className: 'sw-input sw-input-grow',
              placeholder: t('overview.newChannel'),
              value: newChan,
              onChange: e => setNewChan(e.target.value),
            }),
            h('button', { type: 'submit', className: 'sw-btn sw-btn-primary' }, t('overview.createChannel'))),
          h('div', { className: 'sw-row' },
            ...channels.map(ch => h('span', { key: ch.name, className: 'sw-badge' },
              `#${ch.name} (${ch.members?.length ?? 0})${ch.archived ? ` · ${t('overview.archived')}` : ''}`,
              !ch.archived && ch.name !== 'general'
                ? h('button', {
                    type: 'button',
                    className: 'sw-btn sw-btn-ghost sw-btn-xs',
                    onClick: () => void store.manageChannel({ channelAction: 'archive', channel: ch.name }),
                  }, t('overview.archive'))
                : null)))))
    }

    function SwarmSurfaceBody({ store, state, onOpenSession, compact = false, t }) {
      const [newTitle, setNewTitle] = useState('')
      const swarm = state.activeSwarm

      const startSwarm = async (e) => {
        e.preventDefault()
        await store.createSwarm({ title: newTitle.trim() || 'Swarm Session' })
        setNewTitle('')
      }

      if (!swarm) {
        return h('div', { className: 'sw-card' },
          h('p', { className: 'sw-muted', style: { margin: 0 } }, t('noSwarm')),
          h('form', { className: 'sw-row', onSubmit: startSwarm },
            h('input', {
              className: 'sw-input sw-input-grow',
              placeholder: t('swarmTitlePlaceholder'),
              value: newTitle,
              onChange: e => setNewTitle(e.target.value),
            }),
            h('button', { type: 'submit', className: 'sw-btn sw-btn-primary' }, t('startSwarm'))))
      }

      return h(Fragment, null,
        h('div', { className: 'sw-row sw-between', style: { marginBottom: '8px' } },
          h('div', { className: 'sw-row' },
            h('strong', null, swarm.title),
            h('span', { className: 'sw-badge' }, `#${swarm.latestSeq ?? 0}`),
            h('span', { className: 'sw-badge' }, swarm.status)),
          h('div', { className: 'sw-row', style: { gap: '4px' } },
            h('button', {
              type: 'button',
              className: 'sw-btn sw-btn-xs',
              onClick: () => void store.loadSnapshot(),
            }, t('refresh')),
            swarm.status === 'active'
              ? h('button', {
                  type: 'button',
                  className: 'sw-btn sw-btn-xs sw-btn-danger',
                  onClick: () => void store.killMember('all'),
                }, t('stopSwarm'))
              : null)),

        h('div', { className: 'sw-tabs', role: 'tablist' },
          ['board', 'members', 'graph', 'overview'].map(tab => h('button', {
            key: tab,
            type: 'button',
            role: 'tab',
            'aria-selected': state.activeTab === tab,
            className: `sw-tab-btn${state.activeTab === tab ? ' sw-tab-btn-active' : ''}`,
            onClick: () => store.setState(prev => ({ ...prev, activeTab: tab })),
          }, t(`tabs.${tab}`)))),

        state.activeTab === 'board'
          ? h(BoardTab, { store, state, t })
          : state.activeTab === 'members'
            ? h(MembersTab, { store, state, onOpenSession, t })
            : state.activeTab === 'graph'
              ? h(GraphTab, { store, state, t })
              : h(OverviewTab, { store, state, t }))
    }
