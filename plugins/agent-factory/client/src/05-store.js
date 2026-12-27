    class FactoryClientStore {
      constructor({ fetchImpl, onAutoOpenRightbar, t } = {}) {
        this.fetchImpl = fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
        this.onAutoOpenRightbar = onAutoOpenRightbar;
        this.t = typeof t === 'function' ? t : (k => ru[k] ?? en[k] ?? k);
        this.listeners = new Set();
        this.stopEvents = null;
        this.graphBases = new Map();
        this._pendingGraphBase = new Map();
        this._runStructRev = new Map();
        this.generation = 0;
        this.loadingFrames = null;
        this.costUpdates = new Map();
        this.quotaRequests = new Map();
        this._artifactsInFlight = new Map();
        this._artifactContentInFlight = new Map();
        this.costFrame = null;
        this.toastTimer = null;
        this.disposed = false;
        this.activeSessionId = null;

        // Single-flight debounced run reload coordination (prevents N+1 fetch storms)
        this._runReloadTimers = new Map();
        this._runReloadInFlight = new Map();
        this._runReloadDirty = new Set();

        this.state = {
          loading: true,
          streamConnected: false,
          settings: null,
          sessionModes: {},
          catalog: { defaultSelection: null, quotaConnected: false, quotaProviders: [], providers: [], models: [] },
          runsById: {},
          activeRunBySession: {},
          recentRuns: [],
          activeRunId: null,
          blueprints: [],
          configuredMcpServers: [],
          artifactsByRunId: {},
          artifactContentCache: {},
          events: [],
          lastFailoverNotice: null,
          popover: { open: false, anchor: null, rect: null, sessionId: null },
          toast: null,
        };
      }

      _bumpRunRev(runId) {
        if (!runId) return 0;
        const next = (this._runStructRev.get(runId) ?? 0) + 1;
        this._runStructRev.set(runId, next);
        return next;
      }

      _trimLruObj(obj, maxEntries, keepKeys = []) {
        const keys = Object.keys(obj ?? {});
        if (keys.length <= maxEntries) return obj;
        const keep = new Set(keepKeys.filter(Boolean));
        const next = { ...obj };
        for (const k of keys) {
          if (Object.keys(next).length <= maxEntries) break;
          if (!keep.has(k)) delete next[k];
        }
        return next;
      }

      dismissFailoverNotice() {
        this.setState(prev => (prev.lastFailoverNotice ? { ...prev, lastFailoverNotice: null } : prev));
      }

      subscribe = (fn) => {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      };

      getSnapshot = () => this.state;

      setState(updater) {
        if (this.disposed) return;
        const next = typeof updater === 'function' ? updater(this.state) : { ...this.state, ...updater };
        if (next === this.state) return;
        this.state = next;
        for (const fn of [...this.listeners]) {
          try { fn(); } catch {}
        }
      }

      showToast(message, tone = 'info') {
        clearTimeout(this.toastTimer);
        const id = Date.now() + Math.random();
        this.setState(prev => ({ ...prev, toast: { id, message: String(message ?? ''), tone } }));
        this.toastTimer = setTimeout(() => {
          this.setState(prev => (prev.toast?.id === id ? { ...prev, toast: null } : prev));
        }, tone === 'error' ? 5200 : 3200);
      }

      dismissToast() {
        clearTimeout(this.toastTimer);
        this.setState(prev => ({ ...prev, toast: null }));
      }

      async api(path, options = {}) {
        if (!this.fetchImpl) return null;
        const res = await this.fetchImpl(path, {
          headers: options.body ? { 'content-type': 'application/json' } : undefined,
          ...options,
          body: options.body ? JSON.stringify(options.body) : undefined,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || data?.ok === false) {
          throw new Error(data?.error?.message || `HTTP ${res.status}`);
        }
        return data;
      }

      async loadState(sessionId = this.activeSessionId) {
        if (sessionId) this.activeSessionId = sessionId;
        const generation = this.generation;
        const before = this.state;
        try {
          const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
          const data = await this.api(`${API.STATE}${qs}`);
          if (!data || this.disposed || generation !== this.generation) return;
          this.setState((prev) => {
            const runsById = { ...prev.runsById };
            const activeRunBySession = { ...prev.activeRunBySession };
            const id = data.activeRun?.id;
            if (id && before.runsById[id] === prev.runsById[id]) {
              runsById[data.activeRun.id] = data.activeRun;
              if (data.activeRun.sessionId) {
                activeRunBySession[data.activeRun.sessionId] = data.activeRun.id;
              }
            }
            const sessionModes = { ...prev.sessionModes };
            const key = sessionId || '__default__';
            if (before.sessionModes[key] === prev.sessionModes[key]) sessionModes[key] = data.sessionMode;
            return {
              ...prev,
              loading: false,
              settings: before.settings === prev.settings ? data.settings ?? prev.settings : prev.settings,
              sessionModes,
              catalog: before.catalog === prev.catalog ? data.catalog ?? prev.catalog : prev.catalog,
              runsById,
              activeRunBySession,
              recentRuns: before.recentRuns === prev.recentRuns ? data.recentRuns ?? prev.recentRuns : prev.recentRuns,
              activeRunId: before.activeRunId === prev.activeRunId && this.activeSessionId === sessionId
                ? id ?? prev.activeRunId : prev.activeRunId,
              blueprints: before.blueprints === prev.blueprints ? data.blueprints ?? prev.blueprints : prev.blueprints,
              configuredMcpServers: Array.isArray(data.configuredMcpServers) ? data.configuredMcpServers : prev.configuredMcpServers,
            };
          });
          return data;
        } catch {
          if (generation === this.generation) this.setState(prev => ({ ...prev, loading: false }));
        }
      }

      async loadRun(runId, selectGlobal = true) {
        if (!runId) return null;
        const generation = this.generation;
        const before = this.state.runsById[runId];
        const data = await this.api(`${API.RUNS}?runId=${encodeURIComponent(runId)}`);
        if (data?.run && !this.disposed && generation === this.generation) {
          const current = this.state.runsById[runId];
          if (before === current || data.run.updatedAt > current?.updatedAt) this.upsertRun(data.run, selectGlobal);
          else if (selectGlobal) this.setState({ activeRunId: runId });
        }
        return data?.run ?? null;
      }

      scheduleLoadRun(runId) {
        if (!runId || this.disposed) return;
        if (this._runReloadInFlight.has(runId)) {
          this._runReloadDirty.add(runId);
          return;
        }
        if (this._runReloadTimers.has(runId)) return;
        const timer = setTimeout(() => {
          this._runReloadTimers.delete(runId);
          if (this.disposed) return;
          const p = this.loadRun(runId, false)
            .catch(() => {})
            .finally(() => {
              this._runReloadInFlight.delete(runId);
              if (this._runReloadDirty.delete(runId) && !this.disposed) {
                this.scheduleLoadRun(runId);
              }
            });
          this._runReloadInFlight.set(runId, p);
        }, 120);
        this._runReloadTimers.set(runId, timer);
      }

      async updateSessionMode(sessionId, patch) {
        const data = await this.api(API.SESSION_MODE, {
          method: 'POST',
          body: { sessionId: sessionId || null, patch },
        });
        if (data?.mode) {
          this.setState(prev => ({
            ...prev,
            sessionModes: { ...prev.sessionModes, [sessionId || '__default__']: data.mode },
          }));
        }
        return data?.mode;
      }

      refreshQuotas(runId = null) {
        if (!this.quotaRequests.has(runId)) {
          const pending = this.fetchQuotas(runId).finally(() => this.quotaRequests.delete(runId));
          this.quotaRequests.set(runId, pending);
        }
        return this.quotaRequests.get(runId);
      }

      async fetchQuotas(runId) {
        const generation = this.generation;
        const before = this.state.runsById[runId];
        const beforeRev = runId ? (this._runStructRev.get(runId) ?? 0) : 0;
        try {
          const data = await this.api(API.RUNS, {
            method: 'POST',
            body: { action: 'refresh_quotas', runId },
          });
          if (!data || this.disposed || generation !== this.generation) return null;
          this.setState((prev) => ({
            ...prev,
            catalog: data.catalog ?? (Array.isArray(data.quotaProviders) ? { ...prev.catalog, quotaProviders: data.quotaProviders } : prev.catalog),
          }));
          // A quota response may contain a snapshot captured before a newer Remote completion event.
          // Compare structural revision (ignoring RAF `cost:tick` paints!) instead of fragile object reference equality.
          const current = runId ? this.state.runsById[runId] : null;
          const currentRev = runId ? (this._runStructRev.get(runId) ?? 0) : 0;
          if (before && current && data.run?.id === runId && data.run.telemetry && currentRev === beforeRev) {
            this.upsertRun({ ...current, telemetry: data.run.telemetry }, false);
          }
          return data;
        } catch {
          return null;
        }
      }

      async runAction(body) {
        const generation = this.generation;
        const before = this.state;
        const targetId = body?.runId ?? null;
        const beforeRev = targetId ? (this._runStructRev.get(targetId) ?? 0) : 0;
        const { run } = await this.api(API.RUNS, { method: 'POST', body }) ?? {};
        if (!run?.id || this.disposed || generation !== this.generation) return null;
        const current = this.state.runsById[run.id];
        const currentRev = this._runStructRev.get(run.id) ?? 0;
        const revChanged = targetId ? currentRev !== beforeRev : (current !== before.runsById[run.id]);
        if (revChanged && current && !(run.updatedAt > current.updatedAt)) return current;
        this.upsertRun(run, before.activeRunId === this.state.activeRunId);
        return run;
      }

      async swapNodeRoute(runId, nodeId, route, { target = 'worker', applyMode = 'in-place' } = {}) {
        return await this.runAction({
          action: 'swap_node_route',
          runId,
          nodeId,
          route,
          target,
          applyMode,
        });
      }

      async batchSwapRoutes(runId, swaps) {
        return await this.runAction({
          action: 'batch_swap_routes',
          runId,
          updates: swaps,
        });
      }

      async retryCriticOnly(runId, nodeId, { criticRoute = null } = {}) {
        return await this.runAction({
          action: 'retry_critic_only',
          runId,
          nodeId,
          ...(criticRoute ? { criticRoute } : {}),
        });
      }

      async saveRunAsBlueprint(runId, name, description = '') {
        const data = await this.api(API.BLUEPRINTS, {
          method: 'POST',
          body: { action: 'save_from_run', runId, name, description },
        });
        if (data?.blueprint) {
          this.setState(prev => ({
            ...prev,
            blueprints: [...prev.blueprints.filter(b => b.id !== data.blueprint.id), data.blueprint],
          }));
        }
        return data?.blueprint;
      }

      async deleteBlueprint(id) {
        await this.api(API.BLUEPRINTS, { method: 'POST', body: { action: 'delete', id } });
        this.setState(prev => ({ ...prev, blueprints: prev.blueprints.filter(b => b.id !== id) }));
      }

      async saveSettings(patch) {
        const data = await this.api(API.SETTINGS, { method: 'POST', body: { settings: patch } });
        if (data?.settings) {
          this.setState(prev => ({ ...prev, settings: data.settings }));
        }
        return data?.settings;
      }

      async startIntake(body) {
        const data = await this.api(API.INTAKE, { method: 'POST', body: { action: 'start', ...body } });
        return data?.intake ?? null;
      }

      async replyIntake(body) {
        const data = await this.api(API.INTAKE, { method: 'POST', body: { action: 'reply', ...body } });
        return data?.intake ?? null;
      }

      async finalizeIntake(body) {
        const data = await this.api(API.INTAKE, { method: 'POST', body: { action: 'finalize', ...body } });
        return {
          intakeId: data?.intakeId ?? body?.intakeId ?? null,
          contract: data?.contract ?? data?.intakeContract ?? null,
          intake: data?.intake ?? null,
        };
      }

      invalidateRunArtifacts(runId) {
        if (!runId) return;
        this.setState((prev) => {
          const nextMap = { ...prev.artifactsByRunId };
          let changed = false;
          for (const k of Object.keys(nextMap)) {
            if (k === runId || k.startsWith(`${runId}::`)) {
              nextMap[k] = { ...nextMap[k], stale: true };
              changed = true;
            }
          }
          return changed ? { ...prev, artifactsByRunId: nextMap } : prev;
        });
      }

      async loadRunArtifacts(runId, { force = false, scope = 'run' } = {}) {
        if (!runId) return null;
        const cacheKey = scope && scope !== 'run' ? `${runId}::${scope}` : runId;
        const cached = this.state.artifactsByRunId[cacheKey];
        if (!force && cached?.data && !cached.loading && !cached.stale) return cached.data;
        if (!force && this._artifactsInFlight.has(cacheKey)) {
          return await this._artifactsInFlight.get(cacheKey);
        }
        this.setState(prev => ({
          ...prev,
          artifactsByRunId: {
            ...prev.artifactsByRunId,
            [cacheKey]: { loading: true, error: null, stale: false, data: prev.artifactsByRunId[cacheKey]?.data ?? null },
          },
        }));
        const req = (async () => {
          try {
            const scopeQs = scope && scope !== 'run' ? `&scope=${encodeURIComponent(scope)}` : '';
            const raw = await this.api(`${API.ARTIFACTS}?runId=${encodeURIComponent(runId)}${scopeQs}`);
            const listing = raw?.artifacts && typeof raw.artifacts === 'object' ? raw.artifacts : raw;
            if (!this.disposed) {
              this.setState(prev => ({
                ...prev,
                artifactsByRunId: this._trimLruObj({
                  ...prev.artifactsByRunId,
                  [cacheKey]: { loading: false, error: null, stale: false, data: listing ?? null },
                }, 40, [cacheKey, prev.activeRunId]),
              }));
            }
            return listing ?? null;
          } catch (err) {
            const msg = err?.message || String(err);
            if (!this.disposed) {
              this.setState(prev => ({
                ...prev,
                artifactsByRunId: {
                  ...prev.artifactsByRunId,
                  [cacheKey]: { loading: false, error: msg, stale: false, data: prev.artifactsByRunId[cacheKey]?.data ?? null },
                },
              }));
            }
            return null;
          } finally {
            this._artifactsInFlight.delete(cacheKey);
          }
        })();
        this._artifactsInFlight.set(cacheKey, req);
        return await req;
      }

      async loadArtifactContent(runId, relPath, { maxBytes = 262_144, force = false, scope = 'run' } = {}) {
        if (!runId || !relPath) return null;
        const key = scope && scope !== 'run' ? `${runId}::${scope}::${relPath}` : `${runId}::${relPath}`;
        const cached = this.state.artifactContentCache[key];
        if (!force && cached?.file && !cached.loading) return cached.file;
        if (!force && this._artifactContentInFlight.has(key)) {
          return await this._artifactContentInFlight.get(key);
        }
        this.setState(prev => ({
          ...prev,
          artifactContentCache: {
            ...prev.artifactContentCache,
            [key]: { loading: true, error: null, file: prev.artifactContentCache[key]?.file ?? null },
          },
        }));
        const req = (async () => {
          try {
            const scopeQs = scope && scope !== 'run' ? `&scope=${encodeURIComponent(scope)}` : '';
            const qs = `runId=${encodeURIComponent(runId)}&path=${encodeURIComponent(relPath)}&maxBytes=${encodeURIComponent(maxBytes)}${scopeQs}`;
            const raw = await this.api(`${API.ARTIFACT_CONTENT}?${qs}`);
            const file = raw?.artifact ?? raw?.file ?? raw;
            if (!this.disposed) {
              this.setState(prev => ({
                ...prev,
                artifactContentCache: this._trimLruObj({
                  ...prev.artifactContentCache,
                  [key]: { loading: false, error: null, file: file ?? null },
                }, 60, [key]),
              }));
            }
            return file ?? null;
          } catch (err) {
            const msg = err?.message || String(err);
            if (!this.disposed) {
              this.setState(prev => ({
                ...prev,
                artifactContentCache: {
                  ...prev.artifactContentCache,
                  [key]: { loading: false, error: msg, file: prev.artifactContentCache[key]?.file ?? null },
                },
              }));
            }
            return null;
          } finally {
            this._artifactContentInFlight.delete(key);
          }
        })();
        this._artifactContentInFlight.set(key, req);
        return await req;
      }

      upsertRun(run, selectIfActive = true) {
        if (!run?.id) return;
        this._bumpRunRev(run.id);
        // Restore graphBases after HTTP reload / eviction when waiting on a missed delta base (stops 120ms reload loops!)
        if (run.graph?.nodes && !['completed', 'failed', 'stopped', 'cancelled'].includes(run.status)) {
          const pendingBaseId = this._pendingGraphBase.get(run.id);
          if (pendingBaseId !== undefined) {
            this._pendingGraphBase.delete(run.id);
            this.graphBases.delete(run.id);
            this.graphBases.set(run.id, { id: pendingBaseId, graph: run.graph });
            if (this.graphBases.size > 32) this.graphBases.delete(this.graphBases.keys().next().value);
          }
        }
        this.setState((prev) => {
          const prevRun = prev.runsById[run.id];
          // Never allow an older HTTP poll snapshot to roll back fresher live telemetry!
          let mergedRun = run;
          if (prevRun?.telemetry && run.telemetry) {
            const prevTok = prevRun.telemetry?.buckets?.totalTokens ?? 0;
            const nextTok = run.telemetry?.buckets?.totalTokens ?? 0;
            const prevUpd = prevRun.telemetry?.updatedAt ?? 0;
            const nextUpd = run.telemetry?.updatedAt ?? 0;
            const sameStatusLive = run.status === 'running' && prevRun.status === 'running';
            if (sameStatusLive && (prevTok > nextTok || (prevUpd > nextUpd && prevTok === nextTok))) {
              mergedRun = { ...run, telemetry: prevRun.telemetry };
            }
          } else if (prevRun?.telemetry && !run.telemetry && run.status === 'running') {
            mergedRun = { ...run, telemetry: prevRun.telemetry };
          }

          const runsById = this._trimLruObj(
            { ...prev.runsById, [mergedRun.id]: mergedRun },
            60,
            [mergedRun.id, prev.activeRunId, ...Object.values(prev.activeRunBySession ?? {})],
          );
          const activeRunBySession = { ...prev.activeRunBySession };
          if (mergedRun.sessionId) activeRunBySession[mergedRun.sessionId] = mergedRun.id;

          const existingSummary = prev.recentRuns.find(r => r.id === mergedRun.id) ?? {};
          const nodes = mergedRun.graph?.nodes ?? [];
          const completedNodes = nodes.filter(n => n.status === 'completed' && n.role !== 'orchestrator');
          const allArtifacts = [...new Set([
            ...(Array.isArray(mergedRun.digest?.primaryDeliverables) ? mergedRun.digest.primaryDeliverables : []),
            ...(Array.isArray(mergedRun.memory?.producedArtifacts) ? mergedRun.memory.producedArtifacts : []),
            ...completedNodes.flatMap(n => [
              ...(Array.isArray(n.outputData?.actualArtifacts) ? n.outputData.actualArtifacts : []),
              ...(Array.isArray(n.outputData?.artifacts) ? n.outputData.artifacts : []),
            ]),
          ].map(a => String(a ?? '').trim()).filter(Boolean))];
          const modelsSet = new Set();
          for (const rt of Object.values(mergedRun.telemetry?.byRoute ?? {})) {
            if (rt?.provider && rt?.model) modelsSet.add(`${rt.provider}/${rt.model}`);
          }
          if (modelsSet.size === 0) {
            for (const n of nodes) {
              if (n.route?.provider && n.route?.model) modelsSet.add(`${n.route.provider}/${n.route.model}`);
            }
          }
          const endRef = mergedRun.endedAt ?? mergedRun.updatedAt ?? Date.now();
          const durationMs = mergedRun.startedAt ? Math.max(0, endRef - mergedRun.startedAt) : (existingSummary.durationMs ?? 0);

          const summary = {
            ...existingSummary,
            id: mergedRun.id,
            sessionId: mergedRun.sessionId,
            shortTitle: mergedRun.shortTitle || mergedRun.graph?.title || mergedRun.objective?.slice(0, 80) || mergedRun.id,
            title: mergedRun.graph?.title || mergedRun.objective?.slice(0, 80) || mergedRun.id,
            objective: mergedRun.objective,
            status: mergedRun.status,
            qualityPreset: mergedRun.qualityPreset,
            ambitionMode: mergedRun.ambitionMode ?? existingSummary.ambitionMode ?? 'auto',
            approvalMode: mergedRun.approvalMode,
            limitMode: mergedRun.limitMode ?? 'none',
            blueprintId: mergedRun.blueprintId ?? existingSummary.blueprintId ?? null,
            workspaceKind: mergedRun.graph?.workspaceKind ?? 'git',
            nodeCount: nodes.length,
            completedNodes: nodes.filter(n => n.status === 'completed').length,
            totalUsd: mergedRun.telemetry?.totalUsd ?? 0,
            totalTokens: mergedRun.telemetry?.buckets?.totalTokens ?? 0,
            cacheHitRatio: mergedRun.telemetry?.cacheHitRatio ?? existingSummary.cacheHitRatio ?? 0,
            durationMs,
            modelsUsed: modelsSet.size > 0 ? [...modelsSet] : (existingSummary.modelsUsed ?? []),
            defectsCaught: mergedRun.scorecard?.defectsCaughtByCritic ?? 0,
            respawns: mergedRun.scorecard?.totalRespawns ?? 0,
            digestHeadline: mergedRun.digest?.headline ?? existingSummary.digestHeadline ?? null,
            primaryArtifactPath: allArtifacts[0] ?? existingSummary.primaryArtifactPath ?? null,
            artifactCount: allArtifacts.length > 0 ? allArtifacts.length : (existingSummary.artifactCount ?? 0),
            reusableAssetCount: existingSummary.reusableAssetCount ?? 0,
            artifactsDir: mergedRun.artifactsDir ?? existingSummary.artifactsDir ?? null,
            progress: mergedRun.progress ?? null,
            planProgress: mergedRun.planProgress ?? null,
            planMeta: mergedRun.planMeta ?? null,
            createdAt: mergedRun.createdAt,
            updatedAt: mergedRun.updatedAt,
            endedAt: mergedRun.endedAt,
          };
          const recentRuns = [summary, ...prev.recentRuns.filter(r => r.id !== mergedRun.id)].slice(0, 40);
          return {
            ...prev,
            runsById,
            activeRunBySession,
            recentRuns,
            activeRunId: selectIfActive ? mergedRun.id : (prev.activeRunId ?? mergedRun.id),
          };
        });
      }

      pushLogEvent(type, payload) {
        this.setState(prev => ({
          ...prev,
          events: [{ id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, type, at: payload.at ?? Date.now(), payload }, ...prev.events].slice(0, 150),
        }));
      }

      start(subscribe) {
        if (this.disposed || this.stopEvents) return;
        this.stopEvents = subscribe({
          baseline: () => { void this.replaceBaseline(); },
          update: frame => {
            if (this.disposed) return;
            if (frame.type === 'state:invalidated') {
              void this.replaceBaseline();
              return;
            }
            if (this.loadingFrames) {
              this.loadingFrames.push(frame);
              if (this.loadingFrames.length >= 128) {
                this.flushFrames();
                // Local buffering overflow did not restart the Host stream.
                void this.replaceBaseline(false);
              }
            } else this.onEvent(frame);
          },
          failed: () => {
            this.flushFrames();
            this.setState({ streamConnected: false, loading: false });
          },
        });
      }

      async replaceBaseline(resetGraphs = true) {
        if (this.disposed) return;
        const generation = ++this.generation;
        if (resetGraphs) this.graphBases.clear();
        this.clearCostUpdates();
        // DSH starts delivering deltas immediately. Replay these only once
        // the HTTP snapshot has arrived, so a late read cannot undo a write.
        this.loadingFrames = [];
        this.setState({ streamConnected: true });
        const data = await this.loadState();
        if (this.disposed || generation !== this.generation) return;
        this.flushFrames();
        if (!data) this.setState({ streamConnected: false, loading: false });
        else {
          // Other tabs may have missed completion while disconnected.
          for (const [id, run] of Object.entries(this.state.runsById)) {
            if (id !== data.activeRun?.id && ['running', 'planning', 'blocked', 'paused', 'awaiting-approval', 'waiting-user'].includes(run.status)) {
              this.scheduleLoadRun(id);
            }
          }
        }
      }

      flushFrames() {
        const pending = this.loadingFrames;
        this.loadingFrames = null;
        if (pending) for (const frame of pending) this.onEvent(frame);
      }

      onRunFrame({ id, type, payload }) {
        let { run, graphDelta } = payload;
        if (!run?.id) return;
        if (graphDelta) {
          const previous = this.graphBases.get(run.id);
          if (!previous || previous.id !== graphDelta.base) {
            this._pendingGraphBase.set(run.id, id);
            this.scheduleLoadRun(run.id);
            return;
          }
          const nodes = previous.graph.nodes.slice();
          for (const [i, node] of graphDelta.changed) nodes[i] = node;
          run = { ...run, graph: { ...previous.graph, nodes } };
        }
        // Keep the exact wire base independent of optimistic UI or HTTP edits.
        this._pendingGraphBase.delete(run.id);
        this.graphBases.delete(run.id);
        if (run.graph?.nodes && !['completed', 'failed', 'stopped', 'cancelled'].includes(run.status)) {
          this.graphBases.set(run.id, { id, graph: run.graph });
          if (this.graphBases.size > 32) this.graphBases.delete(this.graphBases.keys().next().value);
        }
        this.costUpdates.delete(run.id);
        const prevCompletedCount = (this.state.runsById[run.id]?.graph?.nodes ?? []).filter(n => n.status === 'completed').length;
        const nextCompletedCount = (run.graph?.nodes ?? []).filter(n => n.status === 'completed').length;
        const opening = type === 'run:created' || type === 'run:planned';
        this.upsertRun(run, opening || !this.state.activeRunId || this.state.activeRunId === run.id);
        if (nextCompletedCount > prevCompletedCount || ['completed', 'partial'].includes(run.status)) {
          this.invalidateRunArtifacts(run.id);
        }
        this.pushLogEvent(type, { runId: run.id, status: run.status, at: run.updatedAt });
        if (opening && payload.autoOpenRightbar) this.onAutoOpenRightbar?.(run.sessionId ?? this.activeSessionId);
      }

      clearCostUpdates() {
        if (this.costFrame !== null) cancelAnimationFrame(this.costFrame);
        this.costFrame = null;
        this.costUpdates.clear();
      }

      queueCost(data) {
        if (!data.runId || !this.state.runsById[data.runId]) return;
        this.costUpdates.set(data.runId, data);
        if (this.costFrame !== null) return;
        const flush = () => {
          this.costFrame = null;
          if (!this.costUpdates.size || this.disposed) return;
          const runsById = { ...this.state.runsById };
          for (const [id, telemetry] of this.costUpdates) {
            runsById[id] = { ...runsById[id], telemetry };
          }
          this.costUpdates.clear();
          this.setState({ runsById });
        };
        if (typeof requestAnimationFrame === 'function') this.costFrame = requestAnimationFrame(flush);
        else flush();
      }

      onEvent(frame) {
        const { type, payload: data } = frame;
        switch (type) {
          case 'run:created':
          case 'run:planned':
          case 'run:updated':
            this.onRunFrame(frame);
            break;
          case 'cost:tick':
            this.queueCost(data);
            break;
          case 'blueprint:updated':
            if (data.blueprint?.id) this.setState(prev => ({
              ...prev, blueprints: [...prev.blueprints.filter(b => b.id !== data.blueprint.id), data.blueprint],
            }));
            break;
          case 'blueprint:deleted':
            this.setState(prev => ({ ...prev, blueprints: prev.blueprints.filter(b => b.id !== data.id) }));
            break;
          case 'plan:progress': {
            if (!data?.runId) return;
            this.setState((prev) => {
              const existing = prev.runsById[data.runId];
              if (!existing) return prev;
              const nextPlanProgress = {
                ...(existing.planProgress ?? {}),
                stage: data.stage ?? existing.planProgress?.stage,
                percent: data.percent ?? existing.planProgress?.percent,
                message: data.message ?? existing.planProgress?.message,
                startedAt: data.startedAt ?? existing.planProgress?.startedAt ?? existing.createdAt,
                updatedAt: data.updatedAt ?? Date.now(),
                plannerRoute: data.plannerRoute ?? existing.planProgress?.plannerRoute ?? null,
                taskDomain: data.taskDomain ?? existing.planProgress?.taskDomain ?? null,
              };
              return {
                ...prev,
                runsById: {
                  ...prev.runsById,
                  [data.runId]: {
                    ...existing,
                    planProgress: nextPlanProgress,
                    updatedAt: nextPlanProgress.updatedAt,
                  },
                },
              };
            });
            break;
          }
          case 'node:updated': {
            if (!data?.runId || !data?.nodeId) return;
            this._bumpRunRev(data.runId);
            this.setState((prev) => {
              const existing = prev.runsById[data.runId];
              if (!existing?.graph?.nodes) return prev;
              let changed = false;
              const nextNodes = existing.graph.nodes.map((n) => {
                if (n.id !== data.nodeId) return n;
                changed = true;
                return {
                  ...n,
                  status: data.status ?? n.status,
                  currentPhase: data.currentPhase !== undefined ? data.currentPhase : n.currentPhase,
                  humanSummary: data.humanSummary !== undefined ? data.humanSummary : n.humanSummary,
                };
              });
              if (!changed) return prev;
              return {
                ...prev,
                runsById: {
                  ...prev.runsById,
                  [data.runId]: {
                    ...existing,
                    graph: { ...existing.graph, nodes: nextNodes },
                    updatedAt: data.at ?? Date.now(),
                  },
                },
              };
            });
            if (data.status === 'completed') this.invalidateRunArtifacts(data.runId);
            break;
          }
          case 'route:failover': {
            this.pushLogEvent('route:failover', data);
            const fromName = data?.from?.model || data?.from?.provider || '?';
            const toName = data?.to?.model || data?.to?.provider || '?';
            this.setState(prev => ({
              ...prev,
              lastFailoverNotice: {
                id: `fo-${Date.now()}`,
                runId: data?.runId ?? null,
                nodeId: data?.nodeId ?? null,
                target: data?.target ?? 'worker',
                kind: data?.kind ?? 'quota-exhausted',
                from: data?.from ?? null,
                to: data?.to ?? null,
                qualityGap: data?.qualityGap ?? null,
                effortCompensation: data?.effortCompensation ?? null,
                checkpointPath: data?.checkpointPath ?? null,
                at: data?.at ?? Date.now(),
              },
            }));
            this.showToast(tpl(this.t('toast.routeFailover'), { from: fromName, to: toName }), 'info');
            if (data.runId) this.scheduleLoadRun(data.runId);
            break;
          }
          case 'observer:checkpoint': {
            this.pushLogEvent('observer:checkpoint', data);
            const cp = data?.checkpoint ?? data;
            if (data?.runId && cp && typeof cp === 'object') {
              this.setState((prev) => {
                const existing = prev.runsById[data.runId];
                if (!existing) return prev;
                const prevList = Array.isArray(existing.observerCheckpoints) ? existing.observerCheckpoints : [];
                const nextList = [...prevList.filter(x => !cp.id || x.id !== cp.id), cp].slice(-50);
                return {
                  ...prev,
                  runsById: {
                    ...prev.runsById,
                    [data.runId]: { ...existing, observerCheckpoints: nextList, updatedAt: data.at ?? Date.now() },
                  },
                };
              });
              if (cp.action === 'insert_stage') {
                this.scheduleLoadRun(data.runId);
              }
            }
            break;
          }
          case 'narrator:updated': {
            this.pushLogEvent('narrator:updated', data);
            if (!data?.runId) return;
            this._bumpRunRev(data.runId);
            this.setState((prev) => {
              const existing = prev.runsById[data.runId];
              if (!existing) return prev;
              let nextGraph = existing.graph;
              if (data.nodeId && data.humanSummary && existing.graph?.nodes) {
                nextGraph = {
                  ...existing.graph,
                  nodes: existing.graph.nodes.map(n => (n.id === data.nodeId ? { ...n, humanSummary: data.humanSummary } : n)),
                };
              }
              return {
                ...prev,
                runsById: {
                  ...prev.runsById,
                  [data.runId]: {
                    ...existing,
                    graph: nextGraph,
                    digest: data.digest ?? existing.digest,
                    memory: data.memory ?? existing.memory,
                    shortTitle: data.shortTitle ?? existing.shortTitle,
                    updatedAt: data.at ?? Date.now(),
                  },
                },
              };
            });
            this.invalidateRunArtifacts(data.runId);
            break;
          }
          case 'session-mode:updated': {
            if (data.mode) {
              this.setState(prev => ({
                ...prev,
                sessionModes: { ...prev.sessionModes, [data.sessionId || '__default__']: data.mode },
              }));
            }
            break;
          }
          case 'settings:updated': {
            if (data.settings) this.setState(prev => ({ ...prev, settings: data.settings }));
            break;
          }
          default:
            if (!['graph:mutated', 'node:attempt', 'edge:transfer', 'blocker:escalated', 'intervention', 'incident', 'hitl:question', 'integration:delivered'].includes(type)) return;
            this.pushLogEvent(type, data);
            if (type === 'node:attempt' && data.runId) {
              this.invalidateRunArtifacts(data.runId);
            }
            if (type === 'graph:mutated' && data.runId && data.graph) {
              this._bumpRunRev(data.runId);
              this.setState(prev => {
                const existing = prev.runsById[data.runId];
                if (!existing) return prev;
                return { ...prev, runsById: { ...prev.runsById, [data.runId]: { ...existing, graph: data.graph, updatedAt: data.at ?? Date.now() } } };
              });
            } else if (data.runId) this.scheduleLoadRun(data.runId);
        }
      }

      dispose() {
        if (this.disposed) return;
        this.disposed = true;
        this.loadingFrames = null;
        this.graphBases.clear();
        this._pendingGraphBase.clear();
        this._runStructRev.clear();
        this._artifactsInFlight.clear();
        this._artifactContentInFlight.clear();
        this.clearCostUpdates();
        clearTimeout(this.toastTimer);
        for (const t of this._runReloadTimers.values()) clearTimeout(t);
        this._runReloadTimers.clear();
        this._runReloadInFlight.clear();
        this._runReloadDirty.clear();
        this.state = {
          ...this.state,
          runsById: {},
          artifactsByRunId: {},
          artifactContentCache: {},
        };
        this.listeners.clear();
        return this.stopEvents?.();
      }
    }

    function useStore(store) {
      return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    }

    function ensureStyles() {
      if (typeof document === 'undefined') return;
      const existing = document.getElementById(STYLE_ID);
      if (existing) {
        if (existing.textContent !== CSS) existing.textContent = CSS;
        return;
      }
      const el = document.createElement('style');
      el.id = STYLE_ID;
      el.setAttribute('data-plugin', PKG_NAME);
      el.textContent = CSS;
      document.head.appendChild(el);
    }

    function removeStyles() {
      if (typeof document === 'undefined') return;
      const existing = document.getElementById(STYLE_ID);
      if (existing) existing.remove();
    }
