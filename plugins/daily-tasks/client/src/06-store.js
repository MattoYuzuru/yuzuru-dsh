    // -------------------------------------------------------------------------
    // HTTP Client & Shared Live Store (OOP)
    // -------------------------------------------------------------------------

    function computeTagCountsSignature(items) {
      if (!Array.isArray(items) || items.length === 0) return ''
      const counts = new Map()
      for (const item of items) {
        for (const tag of item?.tags || []) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1)
        }
      }
      if (counts.size === 0) return ''
      return [...counts.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([tag, n]) => `${tag}:${n}`)
        .join('|')
    }

    function patchDaysByMonth(prevDaysByMonth, prevMeta, dateKey, counts, revision, updatedAt) {
      const monthKey = dateKey.slice(0, 7)
      const existingList = prevDaysByMonth[monthKey]
      const total = counts?.total ?? 0
      let nextDaysByMonth = prevDaysByMonth
      let nextMeta = prevMeta

      if (Array.isArray(existingList)) {
        const idx = existingList.findIndex(entry => entry.dateKey === dateKey)
        const existed = idx >= 0
        if (total <= 0) {
          if (existed) {
            const nextList = existingList.filter(entry => entry.dateKey !== dateKey)
            nextDaysByMonth = { ...prevDaysByMonth, [monthKey]: nextList }
            nextMeta = { ...prevMeta, totalDays: Math.max(0, (prevMeta.totalDays ?? 0) - 1) }
          }
        } else {
          const nextEntry = {
            dateKey,
            revision: revision ?? (existed ? existingList[idx].revision : 0),
            updatedAt: updatedAt ?? (existed ? existingList[idx].updatedAt : new Date().toISOString()),
            total,
            open: counts?.open ?? 0,
            done: counts?.done ?? 0,
            highPriorityOpen: counts?.highPriorityOpen ?? 0,
          }
          const nextList = existed
            ? existingList.map((e, i) => (i === idx ? nextEntry : e))
            : [...existingList, nextEntry].sort((a, b) => (a.dateKey < b.dateKey ? -1 : 1))
          nextDaysByMonth = { ...prevDaysByMonth, [monthKey]: nextList }
          if (!existed) {
            const oldest = !prevMeta.oldestDateKey || dateKey < prevMeta.oldestDateKey ? dateKey : prevMeta.oldestDateKey
            const newest = !prevMeta.newestDateKey || dateKey > prevMeta.newestDateKey ? dateKey : prevMeta.newestDateKey
            nextMeta = {
              ...prevMeta,
              totalDays: (prevMeta.totalDays ?? 0) + 1,
              oldestDateKey: oldest,
              newestDateKey: newest,
            }
          }
        }
      }
      return { daysByMonth: nextDaysByMonth, historyMeta: nextMeta }
    }

    class DailyTasksStore {
      constructor(options = {}) {
        const today = localTodayKey()
        this.t = options.t ?? (key => key)
        this.fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null)
        this.nowImpl = options.nowImpl ?? (() => new Date())
        this.listeners = new Set()
        this.stopFollowing = null
        this.generation = 0
        this.settingsVersion = 0
        this.lastDayRead = 0
        this.lastMonthRead = 0
        this.inFlightMonths = new Map()
        this.dirtyMonths = new Set()
        this.midnightTimer = null
        this.toastTimer = null
        this.disposed = false
        this.historyVisible = false
        this.lastFocusRefreshAt = 0
        this.inFlightDays = new Map()
        this.loadSeqByDate = new Map()
        this.mutationQueueByDate = new Map()
        this.pendingMutationsByDate = new Map()
        this.pendingRevision = new Map()
        this.pendingRefresh = new Set()
        this.searchAbortController = null
        this.searchRequestId = 0
        this.recentClientCopyIds = new Set()

        this.state = {
          today,
          selectedDate: today,
          monthKey: today.slice(0, 7),
          dayByDate: {},
          daysByMonth: {},
          historyMeta: { totalDays: 0, oldestDateKey: null, newestDateKey: null, tags: [] },
          settings: {
            defaultCopyFormat: 'bullets',
            defaultCopyStyle: 'unicode',
            completedPlacement: 'keep',
            obsidianVaultPath: '',
            obsidianFolder: 'Daily Tasks',
            obsidianFilenameTemplate: '{date}.md',
            defaultSlotDurationMin: 45,
            defaultDayStartTime: '10:00',
            dismissedRollover: null,
          },
          search: {
            query: '',
            status: 'all',
            tag: '',
            loading: false,
            total: 0,
            items: [],
            error: null,
          },
          popover: {
            open: false,
            rect: null,
            sessionId: null,
          },
          sessionNav: {
            canStartSession: false,
            sessionsSnap: null,
            workspacesSnap: null,
          },
          toast: null,
          streamConnected: false,
          loading: false,
          error: null,
        }
      }

      getSnapshot() {
        return this.state
      }

      subscribe(listener) {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
      }

      emit() {
        for (const listener of [...this.listeners]) {
          try { listener() } catch {}
        }
      }

      setState(updater) {
        if (this.disposed) return
        const next = typeof updater === 'function' ? updater(this.state) : { ...this.state, ...updater }
        if (next === this.state) return
        this.state = next
        this.emit()
      }

      #bumpLoadSeq(dateKey) {
        const next = (this.loadSeqByDate.get(dateKey) ?? 0) + 1
        this.loadSeqByDate.set(dateKey, next)
        return next
      }

      setHistoryVisible(visible) {
        this.historyVisible = Boolean(visible)
        if (this.historyVisible && this.generation && !this.disposed) {
          void this.loadMonth(this.state.monthKey)
        }
      }

      showToast(kind, message, extra = {}) {
        if (this.disposed) return
        if (this.toastTimer) clearTimeout(this.toastTimer)
        const id = Date.now() + Math.random()
        this.setState(prev => ({
          ...prev,
          toast: { id, kind, message, ...extra },
        }))
        const durationMs = kind === 'undo' ? 7000 : 3800
        this.toastTimer = setTimeout(() => {
          this.setState(prev => (prev.toast?.id === id ? { ...prev, toast: null } : prev))
        }, durationMs)
      }

      dismissToast() {
        if (this.toastTimer) clearTimeout(this.toastTimer)
        this.setState(prev => ({ ...prev, toast: null }))
      }

      async requestJson(url, init = {}) {
        if (!this.fetchImpl) throw new Error('fetch is unavailable')
        const res = await this.fetchImpl(url, {
          cache: 'no-store',
          ...init,
          headers: {
            ...(init.body ? { 'content-type': 'application/json' } : {}),
            ...(init.headers || {}),
          },
        })
        const json = await res.json().catch(() => null)
        if (!res.ok || !json || json.ok === false) {
          const message = json?.error?.message || `HTTP ${res.status}`
          const err = new Error(message)
          err.status = res.status
          err.code = json?.error?.code
          throw err
        }
        return json
      }

      scheduleMidnightRollover() {
        if (this.disposed) return
        if (this.midnightTimer) clearTimeout(this.midnightTimer)
        const now = this.nowImpl()
        const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1, 0)
        const delayMs = Math.max(1000, nextMidnight.getTime() - now.getTime())
        this.midnightTimer = setTimeout(() => {
          this.midnightTimer = null
          if (this.disposed) return
          const currentToday = localTodayKey(this.nowImpl())
          if (currentToday !== this.state.today) {
            const wasOnToday = this.state.selectedDate === this.state.today
            this.setState(prev => ({
              ...prev,
              today: currentToday,
              selectedDate: wasOnToday ? currentToday : prev.selectedDate,
              monthKey: wasOnToday ? currentToday.slice(0, 7) : prev.monthKey,
            }))
            void this.loadDay(currentToday, { silent: true, force: true })
            if (this.historyVisible) void this.loadMonth(currentToday.slice(0, 7))
          }
          this.scheduleMidnightRollover()
        }, delayMs)
        this.midnightTimer?.unref?.()
      }

      start(follow) {
        if (this.disposed || this.stopFollowing) return
        this.stopFollowing = follow({
          baseline: frame => this.acceptBaseline(frame.payload),
          update: frame => this.acceptUpdate(frame),
          failed: () => {
            if (this.disposed) return
            this.setState({ streamConnected: false })
            this.showToast('error', this.t('toast.offline'))
            if (!this.generation) {
              void this.loadDay(this.state.today)
              if (this.historyVisible) void this.loadMonth()
            }
          },
        })
        this.scheduleMidnightRollover()

        if (typeof window !== 'undefined') {
          this._onFocus = () => {
            if (this.disposed) return
            const nowMs = Date.now()
            const currentToday = localTodayKey(this.nowImpl())
            const dateChanged = currentToday !== this.state.today
            if (!dateChanged && (this.state.streamConnected || nowMs - this.lastFocusRefreshAt < 5000)) return
            this.lastFocusRefreshAt = nowMs
            if (dateChanged) {
              const wasOnToday = this.state.selectedDate === this.state.today
              this.setState(prev => ({
                ...prev,
                today: currentToday,
                selectedDate: wasOnToday ? currentToday : prev.selectedDate,
                monthKey: wasOnToday ? currentToday.slice(0, 7) : prev.monthKey,
              }))
              this.scheduleMidnightRollover()
            }
            void this.loadDay(this.state.selectedDate, { silent: true, force: dateChanged })
            if (this.state.selectedDate !== currentToday) {
              void this.loadDay(currentToday, { silent: true, force: dateChanged })
            }
          }
          window.addEventListener('focus', this._onFocus)
        }
      }

      dispose() {
        if (this.disposed) return
        this.disposed = true
        if (this.toastTimer) clearTimeout(this.toastTimer)
        if (this.midnightTimer) clearTimeout(this.midnightTimer)
        if (this.searchAbortController) {
          try { this.searchAbortController.abort() } catch {}
          this.searchAbortController = null
        }
        if (typeof window !== 'undefined' && this._onFocus) {
          window.removeEventListener('focus', this._onFocus)
        }
        this.listeners.clear()
        this.recentClientCopyIds.clear()
        return this.stopFollowing?.()
      }

      // Each Remote generation supplies a new Host date. Only hydrate the two
      // visible days and the open history panel, even after long disconnects.
      acceptBaseline({ today }) {
        if (this.disposed) return
        this.generation++
        this.settingsVersion++
        this.pendingRevision.clear()
        // A POST already in flight belongs to the old generation. Wait for its
        // queue to drain, then fetch the current value even for a hidden day.
        this.pendingRefresh = new Set(this.pendingMutationsByDate.keys())
        this.dirtyMonths.clear()
        this.inFlightMonths.clear()
        this.inFlightDays.clear()
        const selectedDate = this.state.selectedDate === this.state.today ? today : this.state.selectedDate
        const visible = new Set([selectedDate, today])
        const monthKey = this.state.selectedDate === this.state.today ? today.slice(0, 7) : this.state.monthKey
        this.setState({
          today, selectedDate, monthKey, streamConnected: true,
          dayByDate: Object.fromEntries(Object.entries(this.state.dayByDate)
            .filter(([date]) => visible.has(date) || this.pendingMutationsByDate.has(date))),
          daysByMonth: {},
        })
        for (const date of visible) {
          if (!this.pendingMutationsByDate.has(date)) void this.loadDay(date, { silent: date !== selectedDate })
        }
        if (this.historyVisible) void this.loadMonth(monthKey)
      }

      acceptUpdate({ type, payload }) {
        if (this.disposed) return
        if (type === 'settings.updated') {
          this.settingsVersion++
          this.setState({ settings: payload.settings })
          return
        }
        if (type === 'clipboard.copied') {
          if (!payload.itemCount || this.recentClientCopyIds.delete(payload.clientCopyId)) return
          this.showToast('info', this.t('export.copied', {
            count: payload.itemCount,
            format: payload.format ?? 'bullets',
            style: payload.strikeStyle ?? 'unicode',
          }))
          return
        }
        if (type !== 'day.updated') return
        const { dateKey, counts, revision, updatedAt, reason, deleted } = payload
        const month = dateKey.slice(0, 7)
        if (this.inFlightMonths.has(month)) this.dirtyMonths.add(month)
        if (counts && this.state.daysByMonth[month]) {
          this.setState(patchDaysByMonth(this.state.daysByMonth, this.state.historyMeta,
            dateKey, counts, revision, updatedAt))
        }

        const cached = this.state.dayByDate[dateKey]
        const force = deleted || reason === 'rollover-dismiss'
        // The global tag index cannot be inferred from day counts. Without
        // a visible day snapshot, refresh the open index only for tag edits.
        const hasDetails = cached && (dateKey === this.state.selectedDate || dateKey === this.state.today)
        if (this.historyVisible && !hasDetails && !this.pendingMutationsByDate.has(dateKey)
            && !['status', 'toggle', 'reorder', 'rollover-dismiss', 'rollover-copy'].includes(reason)) {
          if (this.inFlightMonths.has(this.state.monthKey)) this.dirtyMonths.add(this.state.monthKey)
          else void this.loadMonth()
        }
        if (this.pendingMutationsByDate.has(dateKey) || this.inFlightDays.has(dateKey)) {
          // A burst during a snapshot or local write needs at most one follow-up GET.
          if (force) this.pendingRefresh.add(dateKey)
          this.pendingRevision.set(dateKey, Math.max(revision, this.pendingRevision.get(dateKey) ?? -1))
          return
        }
        if (!force && cached && cached.revision >= revision) return
        if (dateKey === this.state.selectedDate || dateKey === this.state.today) {
          void this.loadDay(dateKey, { silent: true })
        } else if (cached) {
          const dayByDate = { ...this.state.dayByDate }
          delete dayByDate[dateKey]
          this.setState({ dayByDate })
        }
      }

      #flushUpdates(dateKey) {
        if (this.disposed || this.pendingMutationsByDate.has(dateKey) || this.inFlightDays.has(dateKey)) return
        const force = this.pendingRefresh.delete(dateKey)
        const revision = this.pendingRevision.get(dateKey)
        this.pendingRevision.delete(dateKey)
        if (force || revision > (this.state.dayByDate[dateKey]?.revision ?? -1)) {
          void this.loadDay(dateKey, { silent: true })
        }
      }

      selectDate(dateKey) {
        if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return
        const nextMonth = dateKey.slice(0, 7)
        this.setState(prev => ({
          ...prev,
          selectedDate: dateKey,
          monthKey: nextMonth,
          error: null,
        }))
        void this.loadDay(dateKey)
        if (this.historyVisible && !this.state.daysByMonth[nextMonth]) {
          void this.loadMonth(nextMonth)
        }
      }

      setMonth(monthKey) {
        if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return
        this.setState(prev => ({ ...prev, monthKey }))
        void this.loadMonth(monthKey)
      }

      async loadDay(dateKey = this.state.selectedDate, { silent = false, force = false } = {}) {
        if (this.disposed) return null
        if (this.pendingMutationsByDate.has(dateKey)) {
          if (force) this.pendingRefresh.add(dateKey)
          return this.state.dayByDate[dateKey] ?? null
        }
        if (!force && this.inFlightDays.has(dateKey)) return this.inFlightDays.get(dateKey)
        const generation = this.generation
        const settingsVersion = this.settingsVersion
        const readId = ++this.lastDayRead
        if (!silent && !this.state.dayByDate[dateKey]) {
          this.setState(prev => ({ ...prev, loading: true, error: null }))
        }
        const seq = this.#bumpLoadSeq(dateKey)
        const promise = this.requestJson(`${API.TASKS}?date=${encodeURIComponent(dateKey)}`)
          .then((res) => {
            if (this.disposed) return null
            // Monotonic sequence guard: discard stale GETs superseded by newer mutations or forced reloads.
            if (generation !== this.generation || this.loadSeqByDate.get(dateKey) !== seq) {
              return this.state.dayByDate[dateKey] ?? null
            }
            if (this.pendingRefresh.has(dateKey) || this.pendingRevision.get(dateKey) > res.day.revision) {
              return this.state.dayByDate[dateKey] ?? null
            }
            const prevDay = this.state.dayByDate[dateKey]
            const prevTagSig = computeTagCountsSignature(prevDay?.items)
            const nextTagSig = computeTagCountsSignature(res.day?.items)
            const hostToday = readId === this.lastDayRead ? res.day?.today : null
            const prevToday = this.state.today
            const hostTodayChanged = Boolean(hostToday && hostToday !== prevToday)
            this.setState((prev) => {
              const patched = patchDaysByMonth(
                prev.daysByMonth,
                prev.historyMeta,
                dateKey,
                res.day?.counts,
                res.day?.revision,
                res.day?.updatedAt,
              )
              const followToday = hostTodayChanged && prev.selectedDate === prev.today
              return {
                ...prev,
                today: hostToday || prev.today,
                selectedDate: followToday ? hostToday : prev.selectedDate,
                monthKey: followToday ? hostToday.slice(0, 7) : prev.monthKey,
                loading: dateKey === prev.selectedDate ? false : prev.loading,
                error: dateKey === prev.selectedDate ? null : prev.error,
                settings: readId === this.lastDayRead && settingsVersion === this.settingsVersion
                  ? (res.settings ?? prev.settings) : prev.settings,
                dayByDate: { ...prev.dayByDate, [dateKey]: res.day },
                ...patched,
              }
            })
            if (hostTodayChanged && hostToday !== dateKey && !this.state.dayByDate[hostToday]) {
              void this.loadDay(hostToday, { silent: true })
            }
            if (this.historyVisible && prevDay && prevTagSig !== nextTagSig) {
              void this.loadMonth(dateKey.slice(0, 7))
            }
            return res.day
          })
          .catch((error) => {
            if (generation === this.generation && this.loadSeqByDate.get(dateKey) === seq && dateKey === this.state.selectedDate) {
              this.setState(prev => ({ ...prev, loading: false, error: error.message }))
            }
            return null
          })
          .finally(() => {
            if (this.inFlightDays.get(dateKey) === promise) {
              this.inFlightDays.delete(dateKey)
              this.#flushUpdates(dateKey)
            }
          })
        this.inFlightDays.set(dateKey, promise)
        return promise
      }

      loadMonth(monthKey = this.state.monthKey) {
        if (this.disposed) return Promise.resolve(null)
        const active = this.inFlightMonths.get(monthKey)
        if (active) return active
        const promise = this.#readMonth(monthKey, this.generation, ++this.lastMonthRead).finally(() => {
          if (this.inFlightMonths.get(monthKey) !== promise) return
          this.inFlightMonths.delete(monthKey)
          if (this.dirtyMonths.delete(monthKey)) void this.loadMonth(monthKey)
        })
        this.inFlightMonths.set(monthKey, promise)
        return promise
      }

      async #readMonth(monthKey, generation, readId) {
        try {
          const res = await this.requestJson(`${API.DAYS}?month=${encodeURIComponent(monthKey)}&order=asc&limit=40`)
          if (this.disposed || generation !== this.generation || this.dirtyMonths.has(monthKey)) return null
          this.setState(prev => ({
            ...prev,
            daysByMonth: { ...prev.daysByMonth, [monthKey]: res.days || [] },
            historyMeta: readId !== this.lastMonthRead ? prev.historyMeta : {
              totalDays: res.totalDays ?? prev.historyMeta.totalDays,
              oldestDateKey: res.oldestDateKey ?? prev.historyMeta.oldestDateKey,
              newestDateKey: res.newestDateKey ?? prev.historyMeta.newestDateKey,
              tags: Array.isArray(res.tags) ? res.tags : prev.historyMeta.tags,
            },
          }))
          return res
        } catch {
          return null
        }
      }

      async runSearch(patch = {}) {
        const nextQuery = patch.query !== undefined ? patch.query : this.state.search.query
        const nextStatus = patch.status !== undefined ? patch.status : this.state.search.status
        const nextTag = patch.tag !== undefined ? patch.tag : this.state.search.tag

        if (this.searchAbortController) {
          try { this.searchAbortController.abort() } catch {}
          this.searchAbortController = null
        }
        const reqId = ++this.searchRequestId

        this.setState(prev => ({
          ...prev,
          search: {
            ...prev.search,
            query: nextQuery,
            status: nextStatus,
            tag: nextTag,
            loading: Boolean(nextQuery.trim() || nextTag),
            error: null,
          },
        }))

        if (!nextQuery.trim() && !nextTag) {
          this.setState(prev => ({
            ...prev,
            search: { ...prev.search, loading: false, total: 0, items: [] },
          }))
          return
        }

        const controller = typeof AbortController === 'function' ? new AbortController() : null
        this.searchAbortController = controller

        try {
          const params = new URLSearchParams()
          if (nextQuery.trim()) params.set('q', nextQuery.trim())
          if (nextStatus && nextStatus !== 'all') params.set('status', nextStatus)
          if (nextTag) params.set('tag', nextTag)
          params.set('limit', '60')
          const res = await this.requestJson(
            `${API.SEARCH}?${params.toString()}`,
            controller ? { signal: controller.signal } : {},
          )
          if (this.disposed || reqId !== this.searchRequestId) return
          this.setState(prev => ({
            ...prev,
            search: {
              ...prev.search,
              loading: false,
              total: res.total ?? 0,
              items: res.items ?? [],
              error: null,
            },
          }))
        } catch (error) {
          if (this.disposed || reqId !== this.searchRequestId || error?.name === 'AbortError') return
          this.setState(prev => ({
            ...prev,
            search: { ...prev.search, loading: false, error: error.message },
          }))
        } finally {
          if (this.searchAbortController === controller) {
            this.searchAbortController = null
          }
        }
      }

      /**
       * Serialize per-day mutations in strict FIFO order and track in-flight count
       * synchronously so rapid clicks never clobber optimistic edits or trigger redundant reads.
       */
      #enqueueMutation(key, fn) {
        // Reserve both days of a move atomically. Waiting on the previous
        // tails only avoids cycles when moves overlap in opposite directions.
        const dates = Array.isArray(key) ? [...new Set(key)] : [key]
        const tails = []
        for (const date of dates) {
          this.#bumpLoadSeq(date)
          this.inFlightDays.delete(date)
          this.pendingMutationsByDate.set(date, (this.pendingMutationsByDate.get(date) ?? 0) + 1)
          const tail = this.mutationQueueByDate.get(date)
          if (tail) tails.push(tail)
        }
        const run = async () => {
          try {
            return await fn((date = dates[0]) => this.pendingMutationsByDate.get(date) === 1)
          } finally {
            for (const date of dates) {
              const remaining = this.pendingMutationsByDate.get(date) - 1
              if (remaining > 0) this.pendingMutationsByDate.set(date, remaining)
              else {
                this.pendingMutationsByDate.delete(date)
                this.#flushUpdates(date)
              }
            }
          }
        }
        const next = Promise.all(tails).then(run)
        const tail = next.then(() => {}, () => {})
        for (const date of dates) this.mutationQueueByDate.set(date, tail)
        tail.finally(() => {
          for (const date of dates) {
            if (this.mutationQueueByDate.get(date) === tail) this.mutationQueueByDate.delete(date)
          }
        })
        return next
      }

      applyDayResponse(day, { intermediate = false } = {}) {
        if (!day?.dateKey || this.disposed) return
        const dateKey = day.dateKey
        // A newer change or replacement baseline may precede the HTTP reply.
        // Leave the optimistic view intact until #flushUpdates reconciles it.
        if (this.pendingRefresh.has(dateKey) || this.pendingRevision.get(dateKey) > day.revision) {
          this.pendingRefresh.add(dateKey)
          return
        }
        if (this.inFlightMonths.has(dateKey.slice(0, 7))) this.dirtyMonths.add(dateKey.slice(0, 7))
        const prevDay = this.state.dayByDate[dateKey]
        this.#bumpLoadSeq(dateKey)

        if (intermediate && prevDay) {
          // Intermediate queued mutation completed while newer optimistic edits are still pending:
          // advance revision & calendar counts without clobbering optimistic item state!
          this.setState((prev) => {
            const cur = prev.dayByDate[dateKey]
            const patched = patchDaysByMonth(
              prev.daysByMonth,
              prev.historyMeta,
              dateKey,
              cur?.counts ?? day.counts,
              day.revision,
              day.updatedAt,
            )
            return {
              ...prev,
              today: day.today || prev.today,
              error: null,
              dayByDate: cur
                ? { ...prev.dayByDate, [dateKey]: { ...cur, revision: day.revision, updatedAt: day.updatedAt } }
                : prev.dayByDate,
              ...patched,
            }
          })
          return
        }

        const prevTagSig = computeTagCountsSignature(prevDay?.items)
        const nextTagSig = computeTagCountsSignature(day.items)

        this.setState((prev) => {
          const patched = patchDaysByMonth(
            prev.daysByMonth,
            prev.historyMeta,
            dateKey,
            day.counts,
            day.revision,
            day.updatedAt,
          )
          return {
            ...prev,
            today: day.today || prev.today,
            error: null,
            dayByDate: { ...prev.dayByDate, [dateKey]: day },
            ...patched,
          }
        })

        // Refresh /days ONLY when HistorySidebar is visible AND tag frequency counts actually changed.
        if (this.historyVisible && prevTagSig !== nextTagSig) {
          void this.loadMonth(dateKey.slice(0, 7))
        }
      }

      async addFromText(dateKey, text, sessionId = null) {
        const clean = String(text ?? '').trim()
        if (!clean) return null
        return this.#enqueueMutation(dateKey, async (isLast) => {
          try {
            const res = await this.requestJson(API.TASKS, {
              method: 'POST',
              body: JSON.stringify({
                action: 'addText',
                date: dateKey,
                text: clean,
                linkedSessionId: sessionId,
              }),
            })
            this.applyDayResponse(res.day, { intermediate: !isLast() })
            return res
          } catch (error) {
            this.showToast('error', error.message || this.t('error.generic'))
            return null
          }
        })
      }

      async toggleTask(dateKey, item) {
        // Read live status from current store state (immune to stale React props on rapid double-clicks).
        const currentDay = this.state.dayByDate[dateKey]
        const liveItem = currentDay?.items?.find(candidate => candidate.id === item.id) ?? item
        const prevStatus = liveItem.status === 'done' ? 'done' : 'open'
        const nextStatus = prevStatus === 'done' ? 'open' : 'done'

        // Targeted optimistic update affecting ONLY `item.id` (never snapshotting/clobbering sibling tasks).
        if (currentDay) {
          this.setState((prev) => {
            const day = prev.dayByDate[dateKey]
            if (!day) return prev
            const nextItems = day.items.map(candidate => (
              candidate.id === item.id
                ? { ...candidate, status: nextStatus, completedAt: nextStatus === 'done' ? new Date().toISOString() : null }
                : candidate
            ))
            const doneCount = nextItems.filter(i => i.status === 'done').length
            const highPriorityOpen = nextItems.filter(i => i.status !== 'done' && i.priority === 'high').length
            return {
              ...prev,
              dayByDate: {
                ...prev.dayByDate,
                [dateKey]: {
                  ...day,
                  counts: {
                    ...day.counts,
                    total: nextItems.length,
                    done: doneCount,
                    open: nextItems.length - doneCount,
                    highPriorityOpen,
                  },
                  items: nextItems,
                },
              },
            }
          })
        }

        return this.#enqueueMutation(dateKey, async (isLast) => {
          try {
            // Use idempotent `setStatus` rather than blind `toggle` so concurrent edits/retries never flip backward.
            const res = await this.requestJson(API.TASKS, {
              method: 'POST',
              body: JSON.stringify({
                action: 'setStatus',
                date: dateKey,
                targets: [item.id],
                status: nextStatus,
              }),
            })
            this.applyDayResponse(res.day, { intermediate: !isLast() })
            return res
          } catch (error) {
            // Targeted rollback of ONLY `item.id` so other queued toggles remain intact.
            this.setState((prev) => {
              const day = prev.dayByDate[dateKey]
              if (!day) return prev
              const nextItems = day.items.map(candidate => (
                candidate.id === item.id
                  ? { ...candidate, status: prevStatus, completedAt: prevStatus === 'done' ? (liveItem.completedAt ?? null) : null }
                  : candidate
              ))
              const doneCount = nextItems.filter(i => i.status === 'done').length
              const highPriorityOpen = nextItems.filter(i => i.status !== 'done' && i.priority === 'high').length
              return {
                ...prev,
                dayByDate: {
                  ...prev.dayByDate,
                  [dateKey]: {
                    ...day,
                    counts: {
                      ...day.counts,
                      total: nextItems.length,
                      done: doneCount,
                      open: nextItems.length - doneCount,
                      highPriorityOpen,
                    },
                    items: nextItems,
                  },
                },
              }
            })
            if (isLast()) {
              void this.loadDay(dateKey, { silent: true, force: true })
            }
            this.showToast('error', error.message || this.t('error.generic'))
            return null
          }
        })
      }

      async editTask(dateKey, itemId, patch) {
        return this.#enqueueMutation(dateKey, async (isLast) => {
          try {
            const res = await this.requestJson(API.TASKS, {
              method: 'POST',
              body: JSON.stringify({
                action: 'edit',
                date: dateKey,
                target: itemId,
                patch,
              }),
            })
            this.applyDayResponse(res.day, { intermediate: !isLast() })
            return res
          } catch (error) {
            this.showToast('error', error.message || this.t('error.generic'))
            return null
          }
        })
      }

      async deleteTask(dateKey, item) {
        return this.#enqueueMutation(dateKey, async (isLast) => {
          try {
            const res = await this.requestJson(API.TASKS, {
              method: 'POST',
              body: JSON.stringify({
                action: 'delete',
                date: dateKey,
                targets: [item.id],
              }),
            })
            this.applyDayResponse(res.day, { intermediate: !isLast() })
            const deletedRecord = res.deleted?.[0] ?? item
            this.showToast('undo', this.t('toast.deleted', { title: deletedRecord.title }), {
              undoPayload: { dateKey, record: deletedRecord, order: deletedRecord.order ?? null },
            })
            return res
          } catch (error) {
            this.showToast('error', error.message || this.t('error.generic'))
            return null
          }
        })
      }

      async undoDelete() {
        const payload = this.state.toast?.undoPayload
        if (!payload) return
        this.dismissToast()
        return this.#enqueueMutation(payload.dateKey, async (isLast) => {
          try {
            const res = await this.requestJson(API.TASKS, {
              method: 'POST',
              body: JSON.stringify({
                action: 'restore',
                date: payload.dateKey,
                record: payload.record,
                order: payload.order,
              }),
            })
            this.applyDayResponse(res.day, { intermediate: !isLast() })
            this.showToast('info', this.t('toast.restored', { title: payload.record.title }))
            return res
          } catch (error) {
            this.showToast('error', error.message || this.t('error.generic'))
            return null
          }
        })
      }

      async reorderTasks(dateKey, orderedIds) {
        const currentDay = this.state.dayByDate[dateKey]
        if (currentDay) {
          const byId = new Map(currentDay.items.map(i => [i.id, i]))
          const reordered = orderedIds.map(id => byId.get(id)).filter(Boolean).map((it, idx) => ({
            ...it,
            order: idx,
            index: idx + 1,
          }))
          this.setState(prev => ({
            ...prev,
            dayByDate: {
              ...prev.dayByDate,
              [dateKey]: { ...currentDay, items: reordered },
            },
          }))
        }
        return this.#enqueueMutation(dateKey, async (isLast) => {
          try {
            const res = await this.requestJson(API.TASKS, {
              method: 'POST',
              body: JSON.stringify({
                action: 'reorder',
                date: dateKey,
                orderedTargets: orderedIds,
              }),
            })
            this.applyDayResponse(res.day, { intermediate: !isLast() })
            return res
          } catch (error) {
            if (isLast()) void this.loadDay(dateKey, { silent: true, force: true })
            this.showToast('error', error.message || this.t('error.generic'))
            return null
          }
        })
      }

      async rollover(fromDate, toDate, mode = 'move') {
        const targetDate = toDate || this.state.selectedDate
        return this.#enqueueMutation(targetDate, async (isLast) => {
          try {
            const body = { toDate: targetDate, mode }
            if (fromDate) body.fromDate = fromDate
            const res = await this.requestJson(API.ROLLOVER, {
              method: 'POST',
              body: JSON.stringify(body),
            })
            this.applyDayResponse(res.day, { intermediate: !isLast() })
            const affectedDates = Array.isArray(res.fromDates) && res.fromDates.length > 0
              ? res.fromDates
              : (res.fromDate ? [res.fromDate] : [])
            for (const srcDate of affectedDates) {
              if (this.state.dayByDate[srcDate]) {
                void this.loadDay(srcDate, { silent: true, force: true })
              }
            }
            if (this.historyVisible && affectedDates.length > 0) {
              const months = new Set(affectedDates.map(d => d.slice(0, 7)))
              months.add(targetDate.slice(0, 7))
              for (const m of months) {
                if (this.state.daysByMonth[m]) void this.loadMonth(m)
              }
            }
            const count = res.rolledOver?.length ?? 0
            if (affectedDates.length > 1) {
              this.showToast('info', this.t('rollover.doneMulti', { count, days: affectedDates.length }))
            } else {
              this.showToast('info', this.t('rollover.done', { count, date: res.fromDate || fromDate || '' }))
            }
            return res
          } catch (error) {
            this.showToast('error', error.message || this.t('error.generic'))
            return null
          }
        })
      }

      async dismissRollover(dateKey = this.state.selectedDate) {
        return this.#enqueueMutation(dateKey, async (isLast) => {
          try {
            const res = await this.requestJson(API.ROLLOVER, {
              method: 'POST',
              body: JSON.stringify({ action: 'dismiss', date: dateKey }),
            })
            this.applyDayResponse(res.day, { intermediate: !isLast() })
            return res
          } catch (error) {
            this.showToast('error', error.message || this.t('error.generic'))
            return null
          }
        })
      }

      async copyOrMoveToDate(fromDate, toDate, item, copyOnly = true) {
        return this.#enqueueMutation(copyOnly ? toDate : [fromDate, toDate], async isLast => {
          try {
            const res = await this.requestJson(API.TASKS, {
              method: 'POST',
              body: JSON.stringify({
                action: copyOnly ? 'copy' : 'move',
                fromDate,
                toDate,
                targets: [item.id],
                copyOnly,
              }),
            })
            // A copy does not change the source. Never replace that independent day's edits.
            if (!copyOnly) this.applyDayResponse(res.sourceDay, { intermediate: !isLast(fromDate) })
            this.applyDayResponse(res.targetDay, { intermediate: !isLast(toDate) })
            this.showToast('info', this.t('history.revived', { title: item.title }))
            return res
          } catch (error) {
            this.showToast('error', error.message || this.t('error.generic'))
            return null
          }
        })
      }

      async exportTasks(params) {
        const res = await this.requestJson(API.EXPORT, {
          method: 'POST',
          body: JSON.stringify(params),
        })
        return res.export
      }

      async copyListToClipboard(params) {
        const clientCopyId = `dt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        this.recentClientCopyIds.add(clientCopyId)
        // Echoes normally remove their own IDs. Bound missed echoes without per-copy timers.
        if (this.recentClientCopyIds.size > 64) {
          this.recentClientCopyIds.delete(this.recentClientCopyIds.values().next().value)
        }

        const preferBrowser = !isDesktopApp()
        if (preferBrowser) {
          try {
            const exp = await this.exportTasks({ ...params, copyToClipboard: false })
            if ((exp.itemCount ?? 0) === 0) {
              this.recentClientCopyIds.delete(clientCopyId)
              this.showToast('info', this.t('export.copyEmpty'))
              return exp
            }
            const copied = await writeBrowserClipboard(exp.plain || '', exp.html || null)
            if (copied) {
              this.recentClientCopyIds.delete(clientCopyId)
              this.showToast('info', this.t('export.copied', {
                count: exp.itemCount ?? 0,
                format: exp.format,
                style: exp.strikeStyle ?? 'plain',
              }))
              return { ...exp, clipboard: { copied: true, backend: 'browser-clipboard' } }
            }
          } catch {
            // Fall through to Host OS clipboard bridge fallback.
          }
        }

        try {
          const exp = await this.exportTasks({ ...params, copyToClipboard: true, clientCopyId })
          if ((exp.itemCount ?? 0) === 0) {
            this.recentClientCopyIds.delete(clientCopyId)
            this.showToast('info', this.t('export.copyEmpty'))
            return exp
          }
          // Only fall back to browser clipboard when Host OS pasteboard copy did not succeed;
          // NEVER overwrite native macOS JXA dual-MIME pasteboard on Desktop!
          if (!exp.clipboard?.copied) {
            await writeBrowserClipboard(exp.plain || '', exp.html || null)
          }
          this.showToast('info', this.t('export.copied', {
            count: exp.itemCount ?? 0,
            format: exp.format,
            style: exp.strikeStyle ?? 'plain',
          }))
          return exp
        } catch (error) {
          this.recentClientCopyIds.delete(clientCopyId)
          // If Host clipboard failed (e.g. headless remote host), still try browser clipboard!
          try {
            const fallback = await this.exportTasks({ ...params, copyToClipboard: false })
            if ((fallback.itemCount ?? 0) === 0) {
              this.showToast('info', this.t('export.copyEmpty'))
              return fallback
            }
            const copied = await writeBrowserClipboard(fallback.plain || '', fallback.html || null)
            if (copied) {
              this.showToast('info', this.t('export.copied', {
                count: fallback.itemCount ?? 0,
                format: fallback.format,
                style: fallback.strikeStyle ?? 'plain',
              }))
              return fallback
            }
          } catch {}
          this.showToast('error', error.message || this.t('error.generic'))
          return null
        }
      }

      async downloadMarkdown(dateKey, filter = 'all', tag = '') {
        try {
          const exp = await this.exportTasks({
            format: 'obsidian',
            date: dateKey,
            filter,
            ...(tag ? { tag } : {}),
          })
          triggerDownload(exp.filename || `${dateKey}.md`, exp.content, exp.mimeType)
          return exp
        } catch (error) {
          this.showToast('error', error.message || this.t('error.generic'))
          return null
        }
      }

      async saveToObsidian(dateKey, filter = 'all', writeMode = 'append', tag = '') {
        try {
          const exp = await this.exportTasks({
            format: 'obsidian',
            date: dateKey,
            filter,
            saveToObsidian: true,
            writeMode,
            ...(tag ? { tag } : {}),
          })
          this.showToast('info', this.t('export.obsidianSaved', {
            file: exp.obsidianSave?.filename || exp.filename,
          }))
          return exp
        } catch (error) {
          this.showToast('error', error.message || this.t('error.generic'))
          return null
        }
      }

      async downloadIcs(dateKey, { mode = 'vevent', filter = 'all', autoSchedule = false, tag = '' } = {}) {
        try {
          const tz = resolveBrowserTimeZone()
          const exp = await this.exportTasks({
            format: 'ics',
            date: dateKey,
            icsMode: mode,
            filter,
            autoSchedule,
            ...(tag ? { tag } : {}),
            ...(tz ? { timeZone: tz } : {}),
          })
          triggerDownload(exp.filename || `daily-tasks-${dateKey}.ics`, exp.content, exp.mimeType)
          return exp
        } catch (error) {
          this.showToast('error', error.message || this.t('error.generic'))
          return null
        }
      }

      async updateSettings(patch) {
        const settingsVersion = ++this.settingsVersion
        try {
          const res = await this.requestJson(API.SETTINGS, {
            method: 'POST',
            body: JSON.stringify({ settings: patch }),
          })
          if (settingsVersion === this.settingsVersion) {
            this.settingsVersion++
            this.setState({ settings: res.settings })
          }
          this.showToast('info', this.t('settings.saved'))
          return res.settings
        } catch (error) {
          this.showToast('error', error.message || this.t('error.generic'))
          return null
        }
      }

      togglePopover(button, sessionId) {
        const cur = this.state.popover
        if (cur.open) {
          this.closePopover()
          return
        }
        const rect = button?.getBoundingClientRect ? button.getBoundingClientRect() : null
        this.setState(prev => ({
          ...prev,
          popover: { open: true, rect, sessionId: sessionId ?? null },
        }))
        if (!this.state.streamConnected || !this.state.dayByDate[this.state.today]) void this.loadDay(this.state.today, { silent: true })
      }

      closePopover() {
        if (!this.state.popover.open) return
        this.setState(prev => ({
          ...prev,
          popover: { open: false, rect: null, sessionId: null },
        }))
      }
    }

    function useDailyTasksStore(store) {
      const [snap, setSnap] = useState(() => store.getSnapshot())
      useEffect(() => {
        setSnap(store.getSnapshot())
        return store.subscribe(() => setSnap(store.getSnapshot()))
      }, [store])
      return snap
    }

    function pathBasename(rawPath) {
      if (typeof rawPath !== 'string') return ''
      const trimmed = rawPath.replace(/[\\/]+$/, '')
      const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
      return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
    }

    /**
     * Resolve the best target DSH Workspace for delegating a task to a new chat:
     *  1. Explicit `item.linkedWorkspace` (exact path, title, or directory basename).
     *  2. Originating `item.linkedSessionId` (workspace membership or session `cwd`).
     *  3. `null` -> DSH `uiWorkspace.startSession(undefined, ...)` inherits the current or most recent workspace.
     */
    function resolveTargetWorkspace(item, sessionNav) {
      const workspaces = Array.isArray(sessionNav?.workspacesSnap?.items)
        ? sessionNav.workspacesSnap.items
        : []
      if (workspaces.length === 0) return null

      const label = typeof item?.linkedWorkspace === 'string' ? item.linkedWorkspace.trim() : ''
      if (label) {
        const lower = label.toLowerCase()
        const byExactPath = workspaces.find(ws => typeof ws.path === 'string' && ws.path === label)
        if (byExactPath) return byExactPath
        const byTitle = workspaces.find(ws => typeof ws.title === 'string' && ws.title.trim().toLowerCase() === lower)
        if (byTitle) return byTitle
        const byBase = workspaces.find(ws => pathBasename(ws.path).toLowerCase() === lower)
        if (byBase) return byBase
      }

      const sid = typeof item?.linkedSessionId === 'string' ? item.linkedSessionId.trim() : ''
      if (sid) {
        const bySession = workspaces.find(ws => Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sid))
        if (bySession) return bySession
        const sessCwd = sessionNav?.sessionsSnap?.byId?.[sid]?.cwd
        if (typeof sessCwd === 'string' && sessCwd.trim()) {
          const byCwd = workspaces.find(ws => ws.path === sessCwd)
          if (byCwd) return byCwd
        }
      }

      return null
    }

    /**
     * Build a localized (EN/RU) delegation pre-prompt that gives the agent
     * immediate access to task title/notes plus exact Daily Plan coordinates
     * so it can inspect surrounding context and mark the task done automatically.
     */
    function buildDelegationPrompt(dateKey, item, t) {
      const translate = typeof t === 'function' ? t : (key => key)
      const lines = [translate('delegate.prompt.intro', { title: item.title })]
      const notes = typeof item.notes === 'string' ? item.notes.trim() : ''
      if (notes) {
        lines.push(translate('delegate.prompt.notes', { notes }))
      }

      const meta = [translate('delegate.prompt.date', { date: dateKey })]
      if (item.index !== undefined && item.index !== null) meta.push(`#${item.index}`)
      if (item.id) meta.push(`id: ${item.id}`)
      if (item.priority === 'high') meta.push(translate('delegate.prompt.priorityHigh'))
      else if (item.priority === 'low') meta.push(translate('delegate.prompt.priorityLow'))
      if (Array.isArray(item.tags) && item.tags.length > 0) {
        meta.push(translate('delegate.prompt.tags', { tags: item.tags.map(tag => `#${tag}`).join(' ') }))
      }
      if (item.schedule?.startTime) {
        const timeStr = item.schedule.durationMin
          ? `${item.schedule.startTime} (${item.schedule.durationMin}m)`
          : item.schedule.startTime
        meta.push(translate('delegate.prompt.time', { time: timeStr }))
      }
      if (item.linkedWorkspace) {
        meta.push(translate('delegate.prompt.workspace', { workspace: item.linkedWorkspace }))
      }

      lines.push(translate('delegate.prompt.context', { meta: meta.join(', ') }))
      lines.push('')
      lines.push(translate('delegate.prompt.footer', { date: dateKey, id: item.id }))
      return lines.join('\n')
    }

