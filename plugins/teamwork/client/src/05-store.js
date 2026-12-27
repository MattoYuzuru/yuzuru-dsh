    class TeamworkStore {
      constructor({ t }) {
        this.t = t
        this.listeners = new Set()
        this.stopStream = null
        this.disposed = false
        this.state = {
          projects: [],
          selectedProjectId: null,
          selectedProject: null,
          artifacts: null,
          settings: {
            defaultIntegrityMode: 'development',
            defaultExecutionPath: 'general',
            defaultProjectsRoot: '',
            maxRepairIterations: 3,
            crossModelGates: true,
            useWorktreeIsolation: true,
            autoCleanupWorktrees: true,
          },
          streamConnected: false,
          loading: false,
          toast: null,
          popoverOpen: false,
        }
      }

      subscribe(listener) {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
      }

      getSnapshot() {
        return this.state
      }

      setState(updater) {
        this.state = typeof updater === 'function' ? updater(this.state) : { ...this.state, ...updater }
        for (const l of this.listeners) {
          try { l() } catch {}
        }
      }

      showToast(kind, message) {
        this.setState(prev => ({ ...prev, toast: { kind, message } }))
      }

      dismissToast() {
        this.setState(prev => ({ ...prev, toast: null }))
      }

      start(subscribeFn) {
        if (typeof subscribeFn === 'function') {
          this.stopStream = subscribeFn({
            baseline: (frame) => {
              const p = frame?.payload ?? {}
              const projects = Array.isArray(p.projects) ? p.projects : []
              const selectedId = this.state.selectedProjectId ?? p.activeProjectId ?? projects[0]?.id ?? null
              const selected = projects.find(pr => pr.id === selectedId) ?? projects[0] ?? null
              this.setState(prev => ({
                ...prev,
                projects,
                selectedProjectId: selected?.id ?? null,
                selectedProject: selected,
                settings: p.settings ?? prev.settings,
                streamConnected: true,
              }))
            },
            update: (frame) => {
              const payload = frame?.payload ?? {}
              if (payload.settings) {
                this.setState(prev => ({ ...prev, settings: payload.settings }))
              }
              if (payload.project) {
                this.upsertProject(payload.project)
              } else {
                void this.refreshState()
              }
            },
            failed: () => {
              this.setState(prev => ({ ...prev, streamConnected: false }))
            },
          })
        }
        void this.refreshState()
      }

      upsertProject(project) {
        if (!project?.id) return
        this.setState((prev) => {
          const idx = prev.projects.findIndex(p => p.id === project.id)
          const projects = idx >= 0
            ? prev.projects.map((p, i) => (i === idx ? project : p))
            : [project, ...prev.projects]
          const selectedProjectId = prev.selectedProjectId ?? project.id
          const selectedProject = selectedProjectId === project.id ? project : prev.selectedProject
          return { ...prev, projects, selectedProjectId, selectedProject }
        })
      }

      async apiFetch(path, options = {}) {
        const res = await fetch(path, {
          headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
          ...options,
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || data.ok === false) {
          throw new Error(data?.error?.message || `Request failed (${res.status})`)
        }
        return data
      }

      async refreshState(projectId = this.state.selectedProjectId) {
        try {
          const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''
          const data = await this.apiFetch(`${API.STATE}${q}`)
          this.setState(prev => ({
            ...prev,
            projects: Array.isArray(data.projects) ? data.projects : prev.projects,
            selectedProjectId: data.selectedProject?.id ?? data.activeProjectId ?? prev.selectedProjectId,
            selectedProject: data.selectedProject ?? prev.selectedProject,
            artifacts: data.artifacts ?? prev.artifacts,
            settings: data.settings ?? prev.settings,
          }))
        } catch {
          // Graceful offline/test fallback
        }
      }

      async selectProject(projectId) {
        this.setState(prev => ({ ...prev, selectedProjectId: projectId }))
        await this.refreshState(projectId)
      }

      async startProject(payload) {
        this.setState(prev => ({ ...prev, loading: true }))
        try {
          const data = await this.apiFetch(API.START, {
            method: 'POST',
            body: JSON.stringify(payload),
          })
          if (data.project) this.upsertProject(data.project)
          await this.refreshState(data.project?.id)
          return data
        } catch (error) {
          this.showToast('error', error.message)
          return null
        } finally {
          this.setState(prev => ({ ...prev, loading: false }))
        }
      }

      async approveProject(projectId) {
        try {
          const data = await this.apiFetch(API.APPROVE, {
            method: 'POST',
            body: JSON.stringify({ projectId }),
          })
          if (data.project) this.upsertProject(data.project)
          await this.refreshState(projectId)
        } catch (error) {
          this.showToast('error', error.message)
        }
      }

      async controlProject(projectId, action) {
        try {
          const data = await this.apiFetch(API.CONTROL, {
            method: 'POST',
            body: JSON.stringify({ projectId, action }),
          })
          if (data.project) this.upsertProject(data.project)
          await this.refreshState(projectId)
        } catch (error) {
          this.showToast('error', error.message)
        }
      }

      async updateSettings(patch) {
        try {
          const data = await this.apiFetch(API.SETTINGS, {
            method: 'POST',
            body: JSON.stringify(patch),
          })
          this.setState(prev => ({ ...prev, settings: data.settings ?? prev.settings }))
          this.showToast('info', this.t('settings.saved'))
        } catch (error) {
          this.showToast('error', error.message)
        }
      }

      dispose() {
        this.disposed = true
        try { this.stopStream?.() } catch {}
        this.listeners.clear()
      }
    }

    function useTeamworkStore(store) {
      const [, setTick] = useState(0)
      useEffect(() => store.subscribe(() => setTick(n => n + 1)), [store])
      return store.getSnapshot()
    }
