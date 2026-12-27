    class SwarmStore {
      constructor(options = {}) {
        this.t = options.t ?? (key => key)
        this.fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null)
        this.listeners = new Set()
        this.stopFollowing = null
        this.disposed = false
        this.toastTimer = null
        this.onUiEvent = options.onUiEvent ?? null

        this.state = {
          streamConnected: false,
          loading: false,
          swarms: [],
          activeSwarmId: null,
          activeSwarm: null,
          posts: [],
          graph: { uptoSeq: 0, maxSeq: 0, nodes: [], edges: [] },
          modelsCatalog: { current: null, providers: [], quotaAvailable: false },
          settings: {
            monitorEnabled: true,
            monitorIntervalMs: 30000,
            defaultWorkspace: 'inherit',
            maxWorkers: 16,
            autoDisposeWaiting: true,
            autoDetectPlanFiles: true,
            allowCuaInWorkers: false,
          },
          activeTab: 'board', // 'board' | 'members' | 'graph' | 'overview'
          filterChannel: '',
          searchQuery: '',
          autoFollow: true,
          replaySeq: null, // null = live
          popover: { open: false, rect: null, sessionId: null },
          toast: null,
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
        const next = typeof updater === 'function' ? updater(this.state) : updater
        if (next === this.state) return
        this.state = next
        for (const l of [...this.listeners]) {
          try { l() } catch {}
        }
      }

      showToast(kind, message) {
        if (this.toastTimer) clearTimeout(this.toastTimer)
        this.setState(prev => ({ ...prev, toast: { kind, message } }))
        this.toastTimer = setTimeout(() => this.dismissToast(), 4200)
      }

      dismissToast() {
        if (this.toastTimer) {
          clearTimeout(this.toastTimer)
          this.toastTimer = null
        }
        this.setState(prev => (prev.toast ? { ...prev, toast: null } : prev))
      }

      start(subscribeRemote) {
        if (typeof subscribeRemote === 'function') {
          this.stopFollowing = subscribeRemote({
            baseline: frame => this.applyBaseline(frame?.payload),
            update: frame => this.applyEvent(frame),
            failed: () => this.setState(prev => ({ ...prev, streamConnected: false })),
          })
        }
        void this.loadSnapshot({ silent: true })
        void this.loadModels({ silent: true })
      }

      async dispose() {
        this.disposed = true
        if (this.toastTimer) clearTimeout(this.toastTimer)
        const stop = this.stopFollowing
        this.stopFollowing = null
        if (typeof stop === 'function') {
          await Promise.resolve(stop()).catch(() => {})
        }
        this.listeners.clear()
      }

      applyBaseline(payload) {
        if (!payload || typeof payload !== 'object') return
        this.setState(prev => ({
          ...prev,
          streamConnected: true,
          swarms: Array.isArray(payload.swarms) ? payload.swarms : prev.swarms,
          activeSwarmId: payload.activeSwarmId ?? prev.activeSwarmId,
          activeSwarm: payload.activeSwarm ?? prev.activeSwarm,
          posts: Array.isArray(payload.posts) ? payload.posts : prev.posts,
          graph: payload.graph ?? prev.graph,
          settings: payload.settings ? { ...prev.settings, ...payload.settings } : prev.settings,
        }))
      }

      applyEvent(frame) {
        if (!frame || typeof frame !== 'object') return
        if (frame.type === 'ui.openSwarm') {
          if (frame.payload?.tab) {
            this.setState(prev => ({ ...prev, activeTab: frame.payload.tab }))
          }
          this.onUiEvent?.(frame)
          return
        }
        if (frame.type === 'board.post' && frame.payload?.post) {
          const post = frame.payload.post
          this.setState((prev) => {
            if (prev.activeSwarmId && post.swarmId !== prev.activeSwarmId) return prev
            const exists = prev.posts.some(p => p.seq === post.seq && p.swarmId === post.swarmId)
            const nextPosts = exists ? prev.posts : [...prev.posts, post]
            const nextMembers = Array.isArray(frame.payload.members) ? frame.payload.members : (prev.activeSwarm?.members ?? [])
            const nextSwarm = prev.activeSwarm
              ? { ...prev.activeSwarm, members: nextMembers, latestSeq: post.seq, postCount: nextPosts.length }
              : prev.activeSwarm
            return {
              ...prev,
              streamConnected: true,
              activeSwarm: nextSwarm,
              posts: nextPosts,
              graph: computeGraphSliceFromPosts(nextPosts, nextMembers),
            }
          })
          return
        }
        // For structural changes (member add/kill/model/channel/overview/settings), refresh snapshot
        void this.loadSnapshot({ silent: true })
      }

      async _request(url, options = {}) {
        if (!this.fetchImpl) throw new Error('fetch unavailable')
        const res = await this.fetchImpl(url, {
          headers: { 'content-type': 'application/json', ...(options.headers || {}) },
          ...options,
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || data?.ok === false) {
          throw new Error(data?.error?.message || `HTTP ${res.status}`)
        }
        return data
      }

      async loadSnapshot({ swarmId, silent = false } = {}) {
        const targetId = swarmId ?? this.state.activeSwarmId
        const qs = targetId ? `?swarmId=${encodeURIComponent(targetId)}` : ''
        if (!silent) this.setState(prev => ({ ...prev, loading: true }))
        try {
          const data = await this._request(`${API.SWARMS}${qs}`, { method: 'GET' })
          this.applyBaseline(data)
          return data
        } catch (err) {
          if (!silent) this.showToast('error', err.message)
          return null
        } finally {
          if (!silent) this.setState(prev => ({ ...prev, loading: false }))
        }
      }

      async loadModels({ silent = true } = {}) {
        try {
          const data = await this._request(API.MODELS, { method: 'GET' })
          this.setState(prev => ({
            ...prev,
            modelsCatalog: {
              current: data.current ?? null,
              providers: Array.isArray(data.providers) ? data.providers : [],
              quotaAvailable: Boolean(data.quotaAvailable),
            },
          }))
          return data
        } catch (err) {
          if (!silent) this.showToast('error', err.message)
          return null
        }
      }

      async createSwarm({ title, objective, rootSessionId } = {}) {
        try {
          const data = await this._request(API.MEMBER, {
            method: 'POST',
            body: JSON.stringify({ action: 'createSwarm', title, objective, rootSessionId }),
          })
          await this.loadSnapshot({ swarmId: data.swarm?.id, silent: true })
          return data.swarm
        } catch (err) {
          this.showToast('error', err.message)
          return null
        }
      }

      async postMessage({ text, channel = 'general', author } = {}) {
        try {
          const data = await this._request(API.POST, {
            method: 'POST',
            body: JSON.stringify({
              swarmId: this.state.activeSwarmId,
              text,
              channel: channel || 'general',
              author,
            }),
          })
          await this.loadSnapshot({ silent: true })
          return data
        } catch (err) {
          this.showToast('error', err.message)
          return null
        }
      }

      async addMember({ name, brief, model, workspace = 'inherit', channels = ['general'] } = {}) {
        try {
          const data = await this._request(API.MEMBER, {
            method: 'POST',
            body: JSON.stringify({
              action: 'add',
              swarmId: this.state.activeSwarmId,
              name,
              brief,
              model: model || undefined,
              workspace,
              channels,
            }),
          })
          await this.loadSnapshot({ silent: true })
          return data
        } catch (err) {
          this.showToast('error', err.message)
          return null
        }
      }

      async switchModel(target, model) {
        try {
          const data = await this._request(API.MEMBER, {
            method: 'POST',
            body: JSON.stringify({
              action: 'model',
              swarmId: this.state.activeSwarmId,
              target,
              model,
            }),
          })
          await this.loadSnapshot({ silent: true })
          return data
        } catch (err) {
          this.showToast('error', err.message)
          return null
        }
      }

      async killMember(target = 'all') {
        try {
          const data = await this._request(API.MEMBER, {
            method: 'POST',
            body: JSON.stringify({
              action: 'kill',
              swarmId: this.state.activeSwarmId,
              target,
            }),
          })
          await this.loadSnapshot({ silent: true })
          return data
        } catch (err) {
          this.showToast('error', err.message)
          return null
        }
      }

      async manageChannel({ channelAction, channel, members, description } = {}) {
        try {
          const data = await this._request(API.CHANNEL, {
            method: 'POST',
            body: JSON.stringify({
              swarmId: this.state.activeSwarmId,
              channelAction,
              channel,
              members,
              description,
            }),
          })
          await this.loadSnapshot({ silent: true })
          return data
        } catch (err) {
          this.showToast('error', err.message)
          return null
        }
      }

      async syncPlan() {
        try {
          const data = await this._request(API.MEMBER, {
            method: 'POST',
            body: JSON.stringify({ action: 'syncPlan', swarmId: this.state.activeSwarmId }),
          })
          await this.loadSnapshot({ silent: true })
          return data
        } catch (err) {
          this.showToast('error', err.message)
          return null
        }
      }

      async updateSettings(patch) {
        try {
          const data = await this._request(API.SETTINGS, {
            method: 'POST',
            body: JSON.stringify(patch),
          })
          if (data.settings) {
            this.setState(prev => ({ ...prev, settings: data.settings }))
          }
          this.showToast('info', this.t('settings.saved'))
          return data.settings
        } catch (err) {
          this.showToast('error', err.message)
          return null
        }
      }

      togglePopover(anchorEl, sessionId) {
        const rect = anchorEl?.getBoundingClientRect ? anchorEl.getBoundingClientRect() : null
        this.setState(prev => ({
          ...prev,
          popover: prev.popover.open
            ? { open: false, rect: null, sessionId: null }
            : { open: true, rect, sessionId: sessionId ?? null },
        }))
      }

      closePopover() {
        this.setState(prev => (prev.popover.open ? { ...prev, popover: { open: false, rect: null, sessionId: null } } : prev))
      }
    }

    function useSwarmStore(store) {
      const [snap, setSnap] = useState(() => store.getSnapshot())
      useEffect(() => {
        setSnap(store.getSnapshot())
        return store.subscribe(() => setSnap(store.getSnapshot()))
      }, [store])
      return snap
    }
