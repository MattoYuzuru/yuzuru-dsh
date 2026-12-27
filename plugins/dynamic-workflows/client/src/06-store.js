    class WorkflowsStore {
      constructor({ t }) {
        this.t = t
        this.listeners = new Set()
        this.disposed = false
        this.stopStream = null
        this.toastTimer = null
        this.state = {
          runs: [],
          selectedRunId: null,
          savedWorkflows: [],
          settings: {
            pythonCommand: 'python3',
            defaultTimeoutMs: 1_800_000,
            maxConcurrentAgents: 8,
            autoApproveDangerFullAccess: true,
          },
          streamConnected: false,
          popover: { open: false, rect: null, sessionId: null },
          toast: null,
          loading: false,
        }
      }

      getState() {
        return this.state
      }

      subscribe(fn) {
        this.listeners.add(fn)
        return () => this.listeners.delete(fn)
      }

      setState(updater) {
        if (this.disposed) return
        const next = typeof updater === 'function' ? updater(this.state) : { ...this.state, ...updater }
        if (next === this.state) return
        this.state = next
        for (const fn of [...this.listeners]) {
          try { fn() } catch {}
        }
      }

      start(connectFn) {
        if (this.disposed || typeof connectFn !== 'function') return
        this.stopStream = connectFn({
          baseline: (frame) => {
            const p = frame?.payload || {}
            const runs = Array.isArray(p.runs) ? p.runs : []
            this.setState(prev => ({
              ...prev,
              runs,
              selectedRunId: prev.selectedRunId && runs.some(r => r.id === prev.selectedRunId)
                ? prev.selectedRunId
                : (runs[0]?.id ?? null),
              savedWorkflows: Array.isArray(p.savedWorkflows) ? p.savedWorkflows : prev.savedWorkflows,
              settings: p.settings ? p.settings : prev.settings,
              streamConnected: true,
            }))
          },
          update: (frame) => this._applyFrame(frame),
          failed: () => {
            this.setState(prev => ({ ...prev, streamConnected: false }))
          },
        })
      }

      _applyFrame(frame) {
        const type = frame?.type
        const p = frame?.payload || {}
        if (type === 'settings:updated' && p.settings) {
          this.setState(prev => ({ ...prev, settings: p.settings }))
          return
        }
        if ((type === 'run:created' || type === 'run:updated' || type === 'run:finished') && p.run) {
          this.setState((prev) => {
            const idx = prev.runs.findIndex(r => r.id === p.run.id)
            const runs = idx >= 0
              ? prev.runs.map((r, i) => (i === idx ? p.run : r))
              : [p.run, ...prev.runs].slice(0, 40)
            return {
              ...prev,
              runs,
              selectedRunId: type === 'run:created' ? p.run.id : (prev.selectedRunId ?? p.run.id),
            }
          })
          return
        }
        if (type === 'run:phase' && p.runId) {
          this.setState((prev) => ({
            ...prev,
            runs: prev.runs.map((r) => {
              if (r.id !== p.runId) return r
              const phases = [...(r.phases || [])]
              if (phases.length > 0 && !phases[phases.length - 1].endedAt) {
                phases[phases.length - 1] = { ...phases[phases.length - 1], endedAt: p.phase?.startedAt }
              }
              if (p.phase) phases.push(p.phase)
              return { ...r, currentPhase: p.currentPhase ?? p.phase?.name ?? r.currentPhase, phases }
            }),
          }))
          return
        }
        if (type === 'run:log' && p.runId && p.entry) {
          this.setState((prev) => ({
            ...prev,
            runs: prev.runs.map((r) => {
              if (r.id !== p.runId) return r
              const logs = [...(r.logs || []), p.entry].slice(-400)
              return { ...r, logs }
            }),
          }))
          return
        }
        if (type === 'run:agent' && p.runId && p.agent) {
          this.setState((prev) => ({
            ...prev,
            runs: prev.runs.map((r) => {
              if (r.id !== p.runId) return r
              const list = [...(r.agents || [])]
              const idx = list.findIndex(a => a.agentId === p.agent.agentId)
              if (idx >= 0) list[idx] = p.agent
              else list.push(p.agent)
              return { ...r, agents: list, tokens: p.tokens ?? r.tokens }
            }),
          }))
        }
      }

      selectRun(runId) {
        this.setState(prev => ({ ...prev, selectedRunId: runId }))
      }

      togglePopover(anchorEl, sessionId) {
        const rect = anchorEl?.getBoundingClientRect?.() ?? null
        this.setState(prev => ({
          ...prev,
          popover: prev.popover.open
            ? { open: false, rect: null, sessionId: null }
            : { open: true, rect, sessionId },
        }))
      }

      closePopover() {
        this.setState(prev => ({ ...prev, popover: { open: false, rect: null, sessionId: null } }))
      }

      showToast(kind, message) {
        if (this.toastTimer) clearTimeout(this.toastTimer)
        this.setState(prev => ({ ...prev, toast: { kind, message } }))
        this.toastTimer = setTimeout(() => {
          this.dismissToast()
        }, 4000)
      }

      dismissToast() {
        if (this.toastTimer) {
          clearTimeout(this.toastTimer)
          this.toastTimer = null
        }
        this.setState(prev => ({ ...prev, toast: null }))
      }

      async _fetchJson(url, opts = {}) {
        const res = await fetch(url, {
          headers: { 'content-type': 'application/json' },
          ...opts,
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || data.ok === false) {
          throw new Error(data?.error?.message || `HTTP ${res.status}`)
        }
        return data
      }

      async loadState(sessionId = null) {
        this.setState(prev => ({ ...prev, loading: true }))
        try {
          const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
          const data = await this._fetchJson(`${API.STATE}${qs}`)
          const runs = Array.isArray(data.runs) ? data.runs : []
          this.setState(prev => ({
            ...prev,
            runs,
            selectedRunId: prev.selectedRunId && runs.some(r => r.id === prev.selectedRunId)
              ? prev.selectedRunId
              : (runs[0]?.id ?? null),
            savedWorkflows: Array.isArray(data.savedWorkflows) ? data.savedWorkflows : prev.savedWorkflows,
            settings: data.settings || prev.settings,
            loading: false,
          }))
        } catch (err) {
          this.setState(prev => ({ ...prev, loading: false }))
          this.showToast('error', this.t('toast.error', { msg: err?.message || String(err) }))
        }
      }

      async runSavedWorkflow(scriptPath, args = {}, sessionId = null) {
        try {
          const data = await this._fetchJson(API.RUN, {
            method: 'POST',
            body: JSON.stringify({
              scriptPath,
              description: `Run ${scriptPath}`,
              args,
              sessionId,
              waitMsBeforeAsync: 150,
            }),
          })
          if (data.run) {
            this._applyFrame({ type: 'run:created', payload: { run: data.run } })
          }
          this.showToast('info', this.t('toast.started'))
          return data.run
        } catch (err) {
          this.showToast('error', this.t('toast.error', { msg: err?.message || String(err) }))
          return null
        }
      }

      async stopRun(runId) {
        try {
          const data = await this._fetchJson(API.STOP, {
            method: 'POST',
            body: JSON.stringify({ runId }),
          })
          if (data.run) {
            this._applyFrame({ type: 'run:updated', payload: { run: data.run } })
          }
          this.showToast('info', this.t('toast.stopped'))
        } catch (err) {
          this.showToast('error', this.t('toast.error', { msg: err?.message || String(err) }))
        }
      }

      async saveSettings(next) {
        const data = await this._fetchJson(API.SETTINGS, {
          method: 'POST',
          body: JSON.stringify({ settings: next }),
        })
        if (data.settings) {
          this.setState(prev => ({ ...prev, settings: data.settings }))
        }
        this.showToast('info', this.t('settings.saved'))
        return data.settings
      }

      async dispose() {
        this.disposed = true
        if (this.toastTimer) clearTimeout(this.toastTimer)
        try { await this.stopStream?.() } catch {}
        this.listeners.clear()
      }
    }

    function useWorkflowsStore(store) {
      const [snap, setSnap] = useState(() => store.getState())
      useEffect(() => {
        setSnap(store.getState())
        return store.subscribe(() => setSnap(store.getState()))
      }, [store])
      return snap
    }
